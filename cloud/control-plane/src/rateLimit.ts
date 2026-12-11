import type Database from 'better-sqlite3';

/**
 * C3 rate-limit rules, implemented as small query helpers over the
 * `sms_codes` table. Every function takes `now` (ms since epoch) explicitly
 * so tests stay deterministic. All multiplicities are inclusive at the limit
 * (the 10th send of the day succeeds, the 11th is refused) unless noted.
 */

export const SMS_RESEND_WINDOW_MS = 60_000; // 1 send per 60 s per phone
export const SMS_PER_DAY_PER_PHONE = 10;
export const SMS_PER_DAY_PER_IP = 30;
export const MAX_ATTEMPTS_PER_CODE = 5;
export const FAILED_VERIFY_LOCK_THRESHOLD = 20;
export const PHONE_LOCK_MS = 86_400_000; // 24 h

export const DAY_MS = 86_400_000;
export const HOUR_MS = 3_600_000;
export const SMS_BUDGET_ALERT_THROTTLE_MS = HOUR_MS;

/**
 * Per-phone network-churn guard (staging fake-account incident): one phone
 * number reaching the control plane from many distinct addresses/networks in
 * a short window is the signature of a residential-proxy pool, not of a real
 * user switching between home Wi-Fi and mobile data. Inclusive at the limit:
 * the 4th distinct IP in the window still passes, the 5th is refused.
 */
export const PHONE_CHURN_WINDOW_MS = 10 * 60_000;
export const PHONE_CHURN_MAX_DISTINCT_IPS = 4;
export const PHONE_CHURN_MAX_DISTINCT_NETWORKS = 3;

/** Start of the current UTC day, used for the per-day counters. */
export function utcDayStart(now: number): number {
  return now - (now % DAY_MS);
}

export type SmsSendRefusal =
  | 'PHONE_LOCKED'
  | 'SMS_TOO_FREQUENT' // 1 per 60 s per phone
  | 'SMS_DAILY_LIMIT_PHONE' // 10 per day per phone
  | 'SMS_DAILY_LIMIT_IP'; // 30 per day per IP

export interface SmsSendCheck {
  allowed: boolean;
  reason: SmsSendRefusal | null;
  /** Seconds until the refusal clears, when computable. */
  retryAfterSec: number | null;
  phoneLock: PhoneLockStatus;
}

export interface PhoneLockStatus {
  locked: boolean;
  failedCount: number;
  /** ms timestamp when the current lock lifts; null when not locked. */
  lockedUntil: number | null;
}

function countSmsSince(db: Database.Database, phone: string, since: number): number {
  const row = db
    .prepare('SELECT COUNT(*) AS n FROM sms_codes WHERE phone_e164 = ? AND created_at > ?')
    .get(phone, since) as { n: number };
  return row.n;
}

function countSmsOnDay(db: Database.Database, phone: string, dayStart: number, now: number): number {
  const row = db
    .prepare(
      'SELECT COUNT(*) AS n FROM sms_codes WHERE phone_e164 = ? AND created_at >= ? AND created_at <= ?',
    )
    .get(phone, dayStart, now) as { n: number };
  return row.n;
}

function countSmsOnDayByIp(db: Database.Database, ip: string, dayStart: number, now: number): number {
  const row = db
    .prepare('SELECT COUNT(*) AS n FROM sms_codes WHERE ip = ? AND created_at >= ? AND created_at <= ?')
    .get(ip, dayStart, now) as { n: number };
  return row.n;
}


export interface SmsPurposeBudgetCheck {
  allowed: boolean;
  hourlyCount: number;
  dailyCount: number;
}

/** Rolling delivered-send budget for one SMS purpose, across all phones and IPs. */
export function checkSmsPurposeBudget(
  db: Database.Database,
  input: { purpose: string; hourlyCap: number; dailyCap: number; now: number },
): SmsPurposeBudgetCheck {
  const { purpose, hourlyCap, dailyCap, now } = input;
  const row = db
    .prepare(
      `SELECT
         SUM(CASE WHEN created_at > ? THEN 1 ELSE 0 END) AS hourly_count,
         COUNT(*) AS daily_count
       FROM sms_codes
       WHERE purpose = ? AND created_at > ?`,
    )
    .get(now - HOUR_MS, purpose, now - DAY_MS) as {
    hourly_count: number | null;
    daily_count: number;
  };
  const hourlyCount = row.hourly_count ?? 0;
  const dailyCount = row.daily_count;
  return {
    allowed: hourlyCount < hourlyCap && dailyCount < dailyCap,
    hourlyCount,
    dailyCount,
  };
}

/**
 * Rolling signup-send budget for phones that never converted into users rows.
 * Legitimate signups drop out of the count as soon as verification creates
 * their user row; pumped arbitrary numbers never do.
 */
export function checkUnregisteredLoginSmsBudget(
  db: Database.Database,
  input: { hourlyCap: number; dailyCap: number; now: number },
): SmsPurposeBudgetCheck {
  const { hourlyCap, dailyCap, now } = input;
  const row = db
    .prepare(
      `SELECT
         SUM(CASE WHEN sms_codes.created_at > ? THEN 1 ELSE 0 END) AS hourly_count,
         COUNT(*) AS daily_count
       FROM sms_codes
       WHERE sms_codes.purpose = 'login'
         AND sms_codes.created_at > ?
         AND NOT EXISTS (SELECT 1 FROM users u WHERE u.phone_e164 = sms_codes.phone_e164)`,
    )
    .get(now - HOUR_MS, now - DAY_MS) as {
    hourly_count: number | null;
    daily_count: number;
  };
  const hourlyCount = row.hourly_count ?? 0;
  const dailyCount = row.daily_count;
  return {
    allowed: hourlyCount < hourlyCap && dailyCount < dailyCap,
    hourlyCount,
    dailyCount,
  };
}

/** In-memory operator-alert throttle: one alert per purpose per rolling hour. */
export function shouldSendSmsBudgetAlert(lastSentAt: number | null, now: number): boolean {
  return lastSentAt === null || now - lastSentAt >= SMS_BUDGET_ALERT_THROTTLE_MS;
}

/**
 * 20 failed verifies per phone per day lock the phone for 24 h. A failed
 * verify is an `sms_codes` row with at least one spent attempt that was never
 * consumed. The lock lifts 24 h after the most recent failed verify.
 */
export function checkPhoneLock(db: Database.Database, phone: string, now: number): PhoneLockStatus {
  const row = db
    .prepare(
      `SELECT COALESCE(SUM(attempts), 0) AS failed_count, MAX(created_at) AS last_fail_at
       FROM sms_codes
       WHERE phone_e164 = ? AND consumed_at IS NULL AND attempts > 0 AND created_at >= ?`,
    )
    .get(phone, now - PHONE_LOCK_MS) as { failed_count: number; last_fail_at: number | null };
  const lockedUntil =
    row.failed_count >= FAILED_VERIFY_LOCK_THRESHOLD && row.last_fail_at !== null
      ? row.last_fail_at + PHONE_LOCK_MS
      : null;
  const locked = lockedUntil !== null && now < lockedUntil;
  return {
    locked,
    failedCount: row.failed_count,
    lockedUntil: locked ? lockedUntil : null,
  };
}

/** Full pre-send gate: phone lock first, then per-minute, then daily counters. */
export function checkSmsSend(
  db: Database.Database,
  input: { phone: string; ip: string; now: number },
): SmsSendCheck {
  const { phone, ip, now } = input;
  const phoneLock = checkPhoneLock(db, phone, now);

  if (phoneLock.locked) {
    return {
      allowed: false,
      reason: 'PHONE_LOCKED',
      retryAfterSec: phoneLock.lockedUntil === null ? null : Math.ceil((phoneLock.lockedUntil - now) / 1000),
      phoneLock,
    };
  }
  if (countSmsSince(db, phone, now - SMS_RESEND_WINDOW_MS) >= 1) {
    return { allowed: false, reason: 'SMS_TOO_FREQUENT', retryAfterSec: 60, phoneLock };
  }
  const dayStart = utcDayStart(now);
  if (countSmsOnDay(db, phone, dayStart, now) >= SMS_PER_DAY_PER_PHONE) {
    return { allowed: false, reason: 'SMS_DAILY_LIMIT_PHONE', retryAfterSec: null, phoneLock };
  }
  if (countSmsOnDayByIp(db, ip, dayStart, now) >= SMS_PER_DAY_PER_IP) {
    return { allowed: false, reason: 'SMS_DAILY_LIMIT_IP', retryAfterSec: null, phoneLock };
  }
  return { allowed: true, reason: null, retryAfterSec: null, phoneLock };
}

const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

/**
 * Groups an address into the network bucket used for churn counting: /24 for
 * IPv4, /48 for IPv6. Anything unparsable becomes its own bucket (it is then
 * counted as a separate network rather than merged with real ones).
 */
export function ipNetworkKey(ip: string): string {
  const v4 = IPV4_RE.exec(ip);
  if (v4) {
    return `${v4[1]}.${v4[2]}.${v4[3]}.0/24`;
  }
  if (!ip.includes(':')) {
    return ip;
  }
  const [left, right, ...rest] = ip.split('::');
  if (rest.length > 0) {
    return ip;
  }
  const expand = (part: string | undefined): string[] => {
    if (part === undefined || part === '') {
      return [];
    }
    const groups: string[] = [];
    for (const piece of part.split(':')) {
      if (piece.includes('.')) {
        const tail = IPV4_RE.exec(piece);
        if (!tail) {
          return [];
        }
        groups.push((Number(tail[1]) * 256 + Number(tail[2])).toString(16));
        groups.push((Number(tail[3]) * 256 + Number(tail[4])).toString(16));
        continue;
      }
      groups.push(piece);
    }
    return groups;
  };
  const leftGroups = expand(left);
  const rightGroups = right === undefined ? [] : expand(right);
  if (leftGroups.some((group) => group === '') || rightGroups.some((group) => group === '')) {
    return ip;
  }
  const missing = 8 - leftGroups.length - rightGroups.length;
  if (right === undefined && leftGroups.length !== 8) {
    return ip;
  }
  if (right !== undefined && (missing < 1 || leftGroups.length + rightGroups.length > 7)) {
    return ip;
  }
  const full = [...leftGroups, ...new Array<string>(right === undefined ? 0 : missing).fill('0'), ...rightGroups];
  if (full.length < 3) {
    return ip;
  }
  return `${full.slice(0, 3).map((group) => group.padStart(4, '0').toLowerCase()).join(':')}::/48`;
}

export type PhoneChurnRefusal = 'PHONE_IP_CHURN' | 'PHONE_NETWORK_CHURN';

export interface PhoneNetworkChurnCheck {
  allowed: boolean;
  reason: PhoneChurnRefusal | null;
  distinctIps: number;
  distinctNetworks: number;
}

/**
 * Counts the distinct client addresses (and distinct /24 or /48 networks) one
 * phone number touched inside the rolling window and refuses once either
 * threshold is exceeded. Sources: SMS sends recorded for the phone, plus —
 * for sensitive operations — the user's recently seen session addresses.
 * The current request's address always counts, so a rotating pool trips on
 * the attempt that crosses the line instead of one request later.
 *
 * The caller must pass a TRUSTED client address (see clientIp.ts): a
 * client-controlled value would make this check trivially bypassable.
 */
export function checkPhoneNetworkChurn(
  db: Database.Database,
  input: {
    phone: string;
    ip: string;
    now: number;
    windowMs?: number;
    maxDistinctIps?: number;
    maxDistinctNetworks?: number;
    /** Sensitive surfaces also count the addresses the user's sessions used. */
    userId?: string;
  },
): PhoneNetworkChurnCheck {
  const windowMs = input.windowMs ?? PHONE_CHURN_WINDOW_MS;
  const maxDistinctIps = input.maxDistinctIps ?? PHONE_CHURN_MAX_DISTINCT_IPS;
  const maxDistinctNetworks = input.maxDistinctNetworks ?? PHONE_CHURN_MAX_DISTINCT_NETWORKS;
  const since = input.now - windowMs;

  const ips = new Set<string>();
  const smsRows = db
    .prepare(
      'SELECT DISTINCT ip FROM sms_codes WHERE phone_e164 = ? AND created_at > ? AND ip IS NOT NULL',
    )
    .all(input.phone, since) as Array<{ ip: string }>;
  for (const row of smsRows) {
    ips.add(row.ip);
  }
  if (input.userId) {
    const sessionRows = db
      .prepare(
        'SELECT DISTINCT ip FROM sessions WHERE user_id = ? AND last_seen_at > ? AND ip IS NOT NULL',
      )
      .all(input.userId, since) as Array<{ ip: string }>;
    for (const row of sessionRows) {
      ips.add(row.ip);
    }
  }
  if (input.ip.length > 0) {
    ips.add(input.ip);
  }

  const networks = new Set<string>();
  for (const ip of ips) {
    networks.add(ipNetworkKey(ip));
  }
  const distinctIps = ips.size;
  const distinctNetworks = networks.size;

  if (distinctIps > maxDistinctIps) {
    return { allowed: false, reason: 'PHONE_IP_CHURN', distinctIps, distinctNetworks };
  }
  if (distinctNetworks > maxDistinctNetworks) {
    return { allowed: false, reason: 'PHONE_NETWORK_CHURN', distinctIps, distinctNetworks };
  }
  return { allowed: true, reason: null, distinctIps, distinctNetworks };
}

/** Verify-attempt gate for one code: fresh, unconsumed, under the attempt cap. */
export function canAttemptCode(db: Database.Database, smsCodeId: number, now: number): boolean {
  const row = db
    .prepare(
      'SELECT attempts, expires_at, consumed_at FROM sms_codes WHERE id = ?',
    )
    .get(smsCodeId) as { attempts: number; expires_at: number; consumed_at: number | null } | undefined;
  if (!row) {
    return false;
  }
  return row.consumed_at === null && row.expires_at > now && row.attempts < MAX_ATTEMPTS_PER_CODE;
}

/** Spend one verify attempt (wrong-code or attempt bookkeeping). */
export function incrementCodeAttempts(db: Database.Database, smsCodeId: number): void {
  db.prepare('UPDATE sms_codes SET attempts = attempts + 1 WHERE id = ?').run(smsCodeId);
}
