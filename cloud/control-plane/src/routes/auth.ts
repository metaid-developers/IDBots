import { timingSafeEqual } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { AppContext } from '../context.js';
import { dayStartMs } from '../services/asr/usage.js';
import {
  HttpError,
  optionalStringField,
  requireStringField,
  writeJson,
  type RequestCtx,
  type Route,
  type SessionUser,
} from '../http.js';
import { maskPhone, sha256Hex } from '../crypto.js';
import {
  checkPhoneLock,
  checkPhoneNetworkChurn,
  checkSmsSend,
  checkUnregisteredLoginSmsBudget,
  incrementCodeAttempts,
} from '../rateLimit.js';
import { maybeAlertNetworkChurn } from '../networkChurnAlert.js';
import { generateSmsCode, hashSmsCode, type SmsPurpose } from '../sms.js';
import {
  createHumanChallenge,
  humanVerificationMarker,
  verifyAndConsumeHumanChallenge,
  HUMAN_VERIFICATION_PURPOSE_LOGIN,
  type HumanVerificationRefusal,
} from '../humanVerification.js';
import { countSignupsToday, isDailySignupCapReached, signup } from '../services/signup.js';
import { listActiveDesktopNodes, listUserNodes } from '../services/nodes.js';
import {
  consumePartnerInvite,
  fetchInvitePublicPreview,
  mapInviteReasonToHttpError,
  normalizeInviteCodeInput,
  precheckPartnerInvite,
} from '../services/invitePartnerClient.js';
import {
  isHibernatedTrialTenant,
  triggerWakeHibernatedTenant,
} from '../services/hibernation.js';
import {
  isRecoverableProvisionFailure,
  markFailed,
  provisionTenant,
  triggerRetryFailedProvisioning,
} from '../services/provisioning.js';
import { sendAlert } from '../alerts.js';
import { maybeAlertSmsBudgetExhausted } from '../smsBudgetAlert.js';
import { newSessionToken, newTenantId, newUserId } from '../ids.js';
import {
  SESSION_TTL_MS,
  clearSessionCookie,
  serializeSessionCookie,
  sessionTokenFromCookieHeader,
} from '../cookies.js';

/**
 * C3 auth endpoints (REQ-B-6, REQ-B-7): sms/send, sms/verify, me, logout, plus
 * additive invite preview (`GET /api/v1/auth/invite/preview`).
 * Error codes and shapes follow contract C3; the session cookie is the C3
 * idb_session (30-day sliding expiry, sha256 in the database).
 */

const PHONE_RE = /^\+861\d{10}$/;
const MAX_DISPLAY_NAME = 24;
const SMS_CODE_TTL_MS = 5 * 60 * 1000;
const LOGIN_PURPOSE = 'login';

// Tracks in-flight cloud signups per DB and Asia/Shanghai calendar day so
// concurrent partner-invite requests cannot race past dailySignupCap and burn
// an irreversible upstream ABS invite seat before the local transaction runs.
const inFlightSignupsByDb = new WeakMap<Database.Database, Map<number, number>>();

function getInFlightSignupCount(db: Database.Database, dayStart: number): number {
  return inFlightSignupsByDb.get(db)?.get(dayStart) ?? 0;
}

function isEffectiveDailySignupCapReached(
  db: Database.Database,
  cap: number | null | undefined,
  now = Date.now(),
): boolean {
  if (cap === null || cap === undefined) {
    return false;
  }
  return countSignupsToday(db, now) + getInFlightSignupCount(db, dayStartMs(now)) >= cap;
}

function tryReserveDailySignupSlot(
  db: Database.Database,
  cap: number | null | undefined,
  now: number,
): { ok: true; release: () => void } | { ok: false } {
  const dayStart = dayStartMs(now);
  if (cap !== null && cap !== undefined) {
    const committed = countSignupsToday(db, now);
    const pending = getInFlightSignupCount(db, dayStart);
    if (committed + pending >= cap) {
      return { ok: false };
    }
  }
  let perDay = inFlightSignupsByDb.get(db);
  if (!perDay) {
    perDay = new Map();
    inFlightSignupsByDb.set(db, perDay);
  }
  perDay.set(dayStart, (perDay.get(dayStart) ?? 0) + 1);
  let released = false;
  return {
    ok: true,
    release: () => {
      if (released) return;
      released = true;
      const current = perDay.get(dayStart) ?? 0;
      if (current <= 1) {
        perDay.delete(dayStart);
      } else {
        perDay.set(dayStart, current - 1);
      }
    },
  };
}

interface SessionRow {
  token_hash: string;
  user_id: string;
  expires_at: number;
}

interface UserRow {
  id: string;
  phone_e164: string;
  display_name: string;
  locale: string;
  status: string;
  created_at: number;
}

interface TenantRow {
  id: string;
  status: string;
  phase: string | null;
  app_version: string | null;
  contract_version: string | null;
  last_error: string | null;
}

interface LocalInvitePreviewRow {
  code: string;
  max_uses: number;
  used_count: number;
  expires_at: number | null;
  disabled: number;
}

/**
 * Resolves the idb_session cookie to the session user (sliding the expiry),
 * returning the raw session token too — the WS proxy derives the stable
 * C2 client id from it. Null when absent/expired/invalid.
 */
export function resolveSession(
  app: AppContext,
  cookieHeader: string | undefined,
): { user: SessionUser; token: string } | null {
  const token = sessionTokenFromCookieHeader(cookieHeader);
  if (!token) {
    return null;
  }
  const tokenHash = sha256Hex(token);
  const now = Date.now();
  const session = app.db
    .prepare('SELECT token_hash, user_id, expires_at FROM sessions WHERE token_hash = ?')
    .get(tokenHash) as SessionRow | undefined;
  if (!session || session.expires_at <= now) {
    if (session) {
      app.db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
    }
    return null;
  }
  const user = app.db.prepare('SELECT * FROM users WHERE id = ?').get(session.user_id) as
    | SessionUser
    | undefined;
  if (!user || user.status !== 'active') {
    return null;
  }
  app.db
    .prepare('UPDATE sessions SET last_seen_at = ?, expires_at = ? WHERE token_hash = ?')
    .run(now, now + SESSION_TTL_MS, tokenHash);
  return { user, token };
}

/** Loads the session user from the idb_session cookie; slides the expiry. */
export function requireUser(app: AppContext, reqCtx: RequestCtx): void {
  const resolved = resolveSession(app, reqCtx.cookieHeader);
  if (!resolved) {
    throw new HttpError(401, 'UNAUTHORIZED', 'no session cookie');
  }
  reqCtx.user = resolved.user;
  reqCtx.tokenHash = sha256Hex(resolved.token);
}

export function publicUser(user: Pick<UserRow, 'id' | 'phone_e164' | 'created_at' | 'locale'>): {
  id: string;
  phoneMasked: string;
  createdAt: number;
  locale: string;
} {
  return {
    id: user.id,
    phoneMasked: maskPhone(user.phone_e164),
    createdAt: user.created_at,
    locale: user.locale,
  };
}

export function tenantShape(tenant: TenantRow | null | undefined): {
  status: string;
  phase: string | null;
  appVersion: string | null;
  contractVersion: string | null;
  error: string | null;
} | null {
  if (!tenant) {
    return null;
  }
  const booting = tenant.status === 'booting' || tenant.status === 'onboarding';
  return {
    status: tenant.status,
    phase: booting ? tenant.phase : null,
    appVersion: tenant.app_version,
    contractVersion: tenant.contract_version,
    error: tenant.status === 'failed' ? tenant.last_error : null,
  };
}

function getTenantByUserId(app: AppContext, userId: string): TenantRow | undefined {
  return app.db.prepare('SELECT * FROM tenants WHERE user_id = ?').get(userId) as TenantRow | undefined;
}

/**
 * Shared SMS-code issuance (REQ-B-6/B-16): rate-limit gate, 6-digit code
 * (fixed 246810 for fake-listed numbers), hashed row with a 5-minute TTL.
 * In `fake` mode, unlisted numbers only log a warning (anti-enumeration /
 * test fixture design). In real provider modes (`aliyun`), delivery failures
 * roll back the unverified SMS row so the 60 s cooldown does not trap the user
 * and surface `502 SMS_SEND_FAILED`.
 *
 * Fake-listed numbers under a REAL provider (aliyun) are the App Review demo
 * accounts: they get the fixed 246810 code and never touch the real provider
 * (the number cannot receive SMS). CP_FAKE_SMS_NUMBERS on a production host
 * must therefore only ever contain dedicated demo numbers — anyone who knows
 * such a number can sign into that account (tenant isolation caps the blast
 * radius at that demo tenant).
 */
export async function issueSmsCode(
  app: AppContext,
  reqCtx: RequestCtx,
  phone: string,
  purpose: SmsPurpose,
): Promise<boolean> {
  const now = Date.now();
  const check = checkSmsSend(app.db, { phone, ip: reqCtx.ip, now });
  if (!check.allowed) {
    reqCtx.log('info', 'sms send refused by rate limit', {
      phone: maskPhone(phone),
      reason: check.reason ?? undefined,
    });
    throw new HttpError(429, 'RATE_LIMITED', `sms send refused: ${check.reason ?? 'rate limited'}`);
  }
  // One phone number seen from many addresses/networks inside the rolling
  // window is a proxy pool, not a user switching networks (staging incident).
  // Enforced for every purpose: login, desktop_bind, and reverify.
  const churn = checkPhoneNetworkChurn(app.db, {
    phone,
    ip: reqCtx.ip,
    now,
    windowMs: app.config.networkChurn.windowMs,
    maxDistinctIps: app.config.networkChurn.maxDistinctIps,
    maxDistinctNetworks: app.config.networkChurn.maxDistinctNetworks,
  });
  if (!churn.allowed) {
    reqCtx.log('warn', 'sms send refused by network churn guard', {
      phone: maskPhone(phone),
      purpose,
      reason: churn.reason ?? undefined,
      distinctIps: churn.distinctIps,
      distinctNetworks: churn.distinctNetworks,
    });
    app.db
      .prepare(
        'INSERT INTO audit_log (at, actor, action, target, detail_json) VALUES (?, ?, ?, ?, ?)',
      )
      .run(
        now,
        'system',
        'security.network_churn.refused',
        maskPhone(phone),
        JSON.stringify({
          surface: 'sms',
          purpose,
          reason: churn.reason,
          distinctIps: churn.distinctIps,
          distinctNetworks: churn.distinctNetworks,
          ip: reqCtx.ip,
        }),
      );
    void maybeAlertNetworkChurn(app, { phone, surface: 'sms', purpose, check: churn, ip: reqCtx.ip });
    throw new HttpError(429, 'RATE_LIMITED', `sms send refused: ${churn.reason}`);
  }
  const fakeListed = app.config.fakeSmsNumbers.includes(phone);
  const code = fakeListed ? '246810' : generateSmsCode();
  const inserted = app.db
    .prepare(
      `INSERT INTO sms_codes (phone_e164, purpose, code_hash, attempts, expires_at, consumed_at, ip, created_at)
       VALUES (?, ?, ?, 0, ?, NULL, ?, ?)`,
    )
    .run(phone, purpose, hashSmsCode(phone, purpose, code), now + SMS_CODE_TTL_MS, reqCtx.ip, now);
  const smsRowId = Number(inserted.lastInsertRowid);
  if (fakeListed && app.sms.mode !== 'fake') {
    // Demo number on a real provider: no external send, the fixed code row above is enough.
    reqCtx.log('info', 'fixed demo code issued without external SMS send', {
      phone: maskPhone(phone),
    });
    app.metrics.smsSend(purpose, true);
    return true;
  }
  let delivered = true;
  try {
    await app.sms.send(phone, purpose, code);
  } catch (err) {
    delivered = false;
    reqCtx.log('warn', 'sms delivery failed', {
      phone: maskPhone(phone),
      error: err instanceof Error ? err.message : String(err),
    });
    if (app.sms.mode !== 'fake') {
      app.db.prepare('DELETE FROM sms_codes WHERE id = ?').run(smsRowId);
      app.metrics.smsSend(purpose, false);
      throw new HttpError(
        502,
        'SMS_SEND_FAILED',
        'failed to send SMS verification code; please retry shortly',
      );
    }
  }
  app.metrics.smsSend(purpose, delivered);
  return delivered;
}

const phoneVerifyQueues = new Map<string, Promise<void>>();

async function withPhoneVerifyLock<T>(phone: string, fn: () => Promise<T>): Promise<T> {
  const previous = phoneVerifyQueues.get(phone) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = previous.then(() => current);
  phoneVerifyQueues.set(phone, chained);
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (phoneVerifyQueues.get(phone) === chained) {
      phoneVerifyQueues.delete(phone);
    }
  }
}

function safeEqualHash(a: string, b: string): boolean {
  const aBuf = Buffer.from(a, 'utf8');
  const bBuf = Buffer.from(b, 'utf8');
  return aBuf.length === bBuf.length && timingSafeEqual(aBuf, bBuf);
}

/** Validates a submitted SMS code (REQ-B-6/B-16 shared rules). */
function verifySmsCode(
  app: AppContext,
  phone: string,
  purpose: SmsPurpose,
  code: string,
  consume: boolean,
): void {
  const now = Date.now();
  const lock = checkPhoneLock(app.db, phone, now);
  if (lock.locked) {
    throw new HttpError(429, 'TOO_MANY_ATTEMPTS', 'too many failed verification attempts for this phone');
  }
  const codeRow = app.db
    .prepare(
      `SELECT * FROM sms_codes
       WHERE phone_e164 = ? AND purpose = ? AND consumed_at IS NULL
       ORDER BY created_at DESC LIMIT 1`,
    )
    .get(phone, purpose) as { id: number; code_hash: string; attempts: number; expires_at: number } | undefined;
  if (!codeRow) {
    throw new HttpError(400, 'CODE_INVALID', 'no active code for this phone');
  }
  if (codeRow.attempts >= 5) {
    throw new HttpError(429, 'TOO_MANY_ATTEMPTS', 'this code has no attempts left');
  }
  if (codeRow.expires_at <= now) {
    throw new HttpError(400, 'CODE_EXPIRED', 'the code has expired');
  }
  if (!safeEqualHash(hashSmsCode(phone, purpose, code), codeRow.code_hash)) {
    incrementCodeAttempts(app.db, codeRow.id);
    throw new HttpError(400, 'CODE_INVALID', 'wrong code');
  }
  if (consume) {
    const res = app.db
      .prepare('UPDATE sms_codes SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL')
      .run(now, codeRow.id);
    if (res.changes !== 1) {
      throw new HttpError(400, 'CODE_INVALID', 'no active code for this phone');
    }
  }
}

export function validateSmsCode(
  app: AppContext,
  phone: string,
  purpose: SmsPurpose,
  code: string,
): void {
  verifySmsCode(app, phone, purpose, code, false);
}

export function consumeSmsCode(
  app: AppContext,
  phone: string,
  purpose: SmsPurpose,
  code: string,
): void {
  verifySmsCode(app, phone, purpose, code, true);
}

function previewLocalInvite(app: AppContext, rawCode: string, dailyCapFull: boolean) {
  const normalized = normalizeInviteCodeInput(rawCode);
  const now = Date.now();
  const row = (app.db.prepare('SELECT * FROM invites WHERE code = ?').get(normalized) ??
    app.db.prepare('SELECT * FROM invites WHERE code = ?').get(rawCode.trim())) as
    | LocalInvitePreviewRow
    | undefined;
  if (!row || row.disabled === 1) {
    return {
      valid: false,
      reasonCode: 'INVITE_INVALID_CODE',
      code: normalized,
      planId: 'me_pro',
      planName: 'ID.Student',
      planNameEn: 'ID.Student',
      periodDays: 30,
      dailyCapFull,
    };
  }
  if (row.expires_at !== null && row.expires_at <= now) {
    return {
      valid: false,
      reasonCode: 'INVITE_CODE_EXPIRED',
      code: row.code,
      planId: 'me_pro',
      planName: 'ID.Student',
      planNameEn: 'ID.Student',
      periodDays: 30,
      dailyCapFull,
    };
  }
  if (row.used_count >= row.max_uses) {
    return {
      valid: false,
      reasonCode: 'INVITE_CODE_EXHAUSTED',
      code: row.code,
      planId: 'me_pro',
      planName: 'ID.Student',
      planNameEn: 'ID.Student',
      periodDays: 30,
      dailyCapFull,
    };
  }
  return {
    valid: true,
    code: row.code,
    planId: 'me_pro',
    planName: 'ID.Student',
    planNameEn: 'ID.Student',
    periodDays: 30,
    dailyCapFull,
  };
}

async function invitePreview(app: AppContext, reqCtx: RequestCtx): Promise<void> {
  const url = new URL(reqCtx.req?.url ?? '/', 'http://localhost');
  const rawCode = (url.searchParams.get('code') ?? '').trim();
  if (!rawCode || rawCode.length > 32) {
    throw new HttpError(400, 'INVALID_INVITE_CODE', 'code query parameter is required');
  }
  const localCapFull = isDailySignupCapReached(app.db, app.config.dailySignupCap);
  if (app.config.inviteService.baseUrl) {
    const preview = await fetchInvitePublicPreview(app.config, rawCode);
    writeJson(reqCtx.res, 200, {
      ...preview,
      dailyCapFull: Boolean(preview.dailyCapFull) || localCapFull,
    });
    return;
  }
  writeJson(reqCtx.res, 200, previewLocalInvite(app, rawCode, localCapFull));
}

function parseLoginMode(raw: string | null): 'cloud' | 'desktop' {
  if (raw === null || raw === '' || raw === 'cloud') {
    return 'cloud';
  }
  if (raw === 'desktop') {
    return 'desktop';
  }
  throw new HttpError(400, 'INVALID_ARGS', 'mode must be "cloud" or "desktop"');
}

function loginHumanVerificationRefusal(reason: HumanVerificationRefusal): HttpError {
  return new HttpError(429, 'RATE_LIMITED', `sms send refused: ${humanVerificationMarker(reason)}`);
}

async function smsCaptcha(app: AppContext, reqCtx: RequestCtx, body: unknown): Promise<void> {
  const phone = requireStringField(body, 'phone');
  if (!PHONE_RE.test(phone)) {
    throw new HttpError(400, 'INVALID_PHONE', `expected a mainland China number like +861xxxxxxxxxx`);
  }
  const result = createHumanChallenge(app.db, app.config.masterKey, {
    purpose: HUMAN_VERIFICATION_PURPOSE_LOGIN,
    phone,
    ip: reqCtx.ip,
    now: Date.now(),
  });
  if (!result.ok) {
    reqCtx.log('warn', 'login captcha rate limited', { phone: maskPhone(phone) });
    throw new HttpError(
      429,
      'RATE_LIMITED',
      `human verification refused: ${humanVerificationMarker(result.reason)}`,
    );
  }
  reqCtx.res.setHeader('Cache-Control', 'no-store');
  writeJson(reqCtx.res, 200, result.challenge);
}

async function smsSend(app: AppContext, reqCtx: RequestCtx, body: unknown): Promise<void> {
  const phone = requireStringField(body, 'phone');
  const purpose = requireStringField(body, 'purpose');
  const inviteCode = optionalStringField(body, 'inviteCode');
  const mode = parseLoginMode(optionalStringField(body, 'mode'));
  if (purpose !== LOGIN_PURPOSE) {
    throw new HttpError(400, 'INVALID_PURPOSE', `purpose must be "${LOGIN_PURPOSE}"`);
  }
  if (!PHONE_RE.test(phone)) {
    throw new HttpError(400, 'INVALID_PHONE', `expected a mainland China number like +861xxxxxxxxxx`);
  }

  // Require the one-time graphical challenge before any account lookup,
  // invite precheck or SMS attempt, so no unauthenticated caller can send
  // login SMS (or probe bound/disabled accounts) without solving it.
  const captchaId = optionalStringField(body, 'captchaId');
  const captchaAnswer = optionalStringField(body, 'captchaAnswer');
  if (!captchaId || !captchaAnswer || captchaId.trim().length === 0 || captchaAnswer.trim().length === 0) {
    reqCtx.log('info', 'login sms refused without human verification', { phone: maskPhone(phone) });
    throw loginHumanVerificationRefusal('REQUIRED');
  }
  const verification = verifyAndConsumeHumanChallenge(app.db, app.config.masterKey, {
    purpose: HUMAN_VERIFICATION_PURPOSE_LOGIN,
    challengeId: captchaId,
    answer: captchaAnswer,
    phone,
    ip: reqCtx.ip,
    now: Date.now(),
  });
  if (!verification.ok) {
    reqCtx.log('info', 'login sms refused by human verification', {
      phone: maskPhone(phone),
      reason: verification.reason,
    });
    throw loginHumanVerificationRefusal(verification.reason);
  }

  const existing = app.db.prepare('SELECT id, status FROM users WHERE phone_e164 = ?').get(phone) as
    | { id: string; status: string }
    | undefined;
  if (existing?.status === 'disabled') {
    throw new HttpError(403, 'USER_DISABLED', 'this account is disabled');
  }

  // Desktop-only login never requires an invite code or counts toward cloud
  // capacity limits (CR-DESK-001 §4.2).
  if (mode === 'cloud') {
    const existingTenant = existing ? getTenantByUserId(app, existing.id) : undefined;
    // Pre-validate invite + daily cap BEFORE sending SMS for unknown phones or
    // desktop-only accounts activating a cloud tenant for the first time.
    if (!existing || !existingTenant) {
      if (isEffectiveDailySignupCapReached(app.db, app.config.dailySignupCap)) {
        throw mapInviteReasonToHttpError('INVITE_DAILY_CAP_FULL');
      }
      if (app.config.inviteService.baseUrl) {
        if (!inviteCode?.trim()) {
          throw new HttpError(403, 'INVITE_REQUIRED', 'an invite code is required to sign up');
        }
        const precheck = await precheckPartnerInvite(app.config, inviteCode);
        if (!precheck.allowed) {
          throw mapInviteReasonToHttpError(precheck.reasonCode);
        }
      } else if (inviteCode !== null) {
        // Standalone local-invite mode keeps inviteCode optional on /sms/send for
        // C3 backward compatibility, while pre-validating any code that IS sent.
        if (!inviteCode.trim()) {
          throw new HttpError(403, 'INVITE_REQUIRED', 'an invite code is required to sign up');
        }
        const localPreview = previewLocalInvite(app, inviteCode, false);
        if (!localPreview.valid) {
          throw mapInviteReasonToHttpError(localPreview.reasonCode);
        }
      }
    }
  }

  if (mode === 'desktop' && !existing) {
    reqCtx.log('info', 'desktop-mode sms send skipped for unknown phone', { phone: maskPhone(phone) });
    writeJson(reqCtx.res, 200, { resendAfterSec: 60 });
    return;
  }

  if (mode === 'cloud' && !existing) {
    if (!app.config.signupSms.enabled) {
      reqCtx.log('warn', 'signup sms disabled by operator switch', { purpose: 'login_signup' });
      throw new HttpError(429, 'RATE_LIMITED', 'sms send refused: SMS_SIGNUP_DISABLED');
    }
    const now = Date.now();
    const budget = checkUnregisteredLoginSmsBudget(app.db, {
      hourlyCap: app.config.signupSms.hourlyCap,
      dailyCap: app.config.signupSms.dailyCap,
      now,
    });
    if (!budget.allowed) {
      reqCtx.log('warn', 'sms global budget exhausted', { purpose: 'login_signup' });
      await maybeAlertSmsBudgetExhausted(app, 'login_signup', now);
      throw new HttpError(429, 'RATE_LIMITED', 'sms send refused: SMS_GLOBAL_BUDGET');
    }
  }

  await issueSmsCode(app, reqCtx, phone, LOGIN_PURPOSE);
  writeJson(reqCtx.res, 200, { resendAfterSec: 60 });
}

async function smsVerify(app: AppContext, reqCtx: RequestCtx, body: unknown): Promise<void> {
  const phone = requireStringField(body, 'phone');
  const code = requireStringField(body, 'code');
  const inviteCode = optionalStringField(body, 'inviteCode');
  const displayName = optionalStringField(body, 'displayName');
  const mode = parseLoginMode(optionalStringField(body, 'mode'));
  if (!PHONE_RE.test(phone)) {
    throw new HttpError(400, 'INVALID_PHONE', `expected a mainland China number like +861xxxxxxxxxx`);
  }
  if (displayName !== null) {
    const trimmed = displayName.trim();
    if (trimmed.length === 0 || trimmed.length > MAX_DISPLAY_NAME) {
      throw new HttpError(
        400,
        'INVALID_DISPLAY_NAME',
        `displayName must be 1-${MAX_DISPLAY_NAME} characters`,
      );
    }
  }
  await withPhoneVerifyLock(phone, async () => {
    await smsVerifyLocked(app, reqCtx, { phone, code, inviteCode, displayName, mode });
  });
}

async function smsVerifyLocked(
  app: AppContext,
  reqCtx: RequestCtx,
  params: {
    phone: string;
    code: string;
    inviteCode: string | null;
    displayName: string | null;
    mode: 'cloud' | 'desktop';
  },
): Promise<void> {
  const { phone, code, inviteCode, displayName, mode } = params;
  const now = Date.now();

  validateSmsCode(app, phone, LOGIN_PURPOSE, code);

  const existing = app.db.prepare('SELECT * FROM users WHERE phone_e164 = ?').get(phone) as
    | UserRow
    | undefined;
  let user: UserRow;
  let tenant: TenantRow | null | undefined;
  let isNewUser = false;

  if (mode === 'desktop') {
    if (existing && existing.status !== 'active') {
      throw new HttpError(403, 'USER_DISABLED', 'this account is disabled');
    }
    const activeDesktops = existing ? listActiveDesktopNodes(app, existing.id) : [];
    if (!existing || activeDesktops.length === 0) {
      throw new HttpError(
        404,
        'NO_DESKTOP_BOUND',
        'no Desktop IDBots is bound to this phone number; bind your phone on Desktop first',
      );
    }
    user = existing;
    tenant = getTenantByUserId(app, existing.id);
  } else {
    if (existing && existing.status !== 'active') {
      throw new HttpError(403, 'USER_DISABLED', 'this account is disabled');
    }
    const existingTenant = existing ? getTenantByUserId(app, existing.id) : undefined;
    if (existing && existingTenant) {
      user = existing;
      tenant = existingTenant;
      if (isHibernatedTrialTenant(app.db, existing.id, tenant)) {
        triggerWakeHibernatedTenant(app, existing.id, now);
        tenant = getTenantByUserId(app, existing.id);
      } else if (tenant && isRecoverableProvisionFailure(tenant)) {
        triggerRetryFailedProvisioning(app, tenant.id, { source: 'sms_verify', now });
        tenant = getTenantByUserId(app, existing.id);
      }
    } else {
      const host = app.db.prepare('SELECT id FROM hosts ORDER BY rowid LIMIT 1').get() as
        | { id: string }
        | undefined;

      let tenantCreated = false;
      if (app.config.inviteService.baseUrl) {
        if (!inviteCode?.trim()) {
          throw new HttpError(403, 'INVITE_REQUIRED', 'an invite code is required to sign up');
        }
        const reservation = tryReserveDailySignupSlot(app.db, app.config.dailySignupCap, now);
        if (!reservation.ok) {
          throw mapInviteReasonToHttpError('INVITE_DAILY_CAP_FULL');
        }
        try {
          const preUserId = existing ? existing.id : newUserId();
          const preTenantId = newTenantId();
          const consumed = await consumePartnerInvite(app.config, {
            code: inviteCode,
            cpUserId: preUserId,
            cpTenantId: preTenantId,
            phoneMasked: maskPhone(phone),
          });
          if (!consumed.allowed) {
            throw mapInviteReasonToHttpError(consumed.reasonCode);
          }
          const recordOrphanedRedemption = (reason: string) => {
            reqCtx.log('error', 'partner invite consumed but local signup failed', {
              code: consumed.code,
              redemptionId: consumed.redemptionId ?? null,
              cpUserId: preUserId,
              cpTenantId: preTenantId,
              reason,
            });
            try {
              app.db
                .prepare(
                  'INSERT INTO audit_log (at, actor, action, target, detail_json) VALUES (?, ?, ?, ?, ?)',
                )
                .run(
                  Date.now(),
                  'system',
                  'invite.partner.orphaned_redemption',
                  preUserId,
                  JSON.stringify({
                    code: consumed.code,
                    redemptionId: consumed.redemptionId ?? null,
                    cpUserId: preUserId,
                    cpTenantId: preTenantId,
                    phoneMasked: maskPhone(phone),
                    reason,
                  }),
                );
            } catch {
              // Best-effort audit write: do not mask the underlying signup error.
            }
            void sendAlert(
              app.config,
              `[idbots-cp] orphaned partner invite redemption: code=${consumed.code} redemptionId=${consumed.redemptionId ?? 'none'} user=${preUserId} tenant=${preTenantId} reason=${reason}`,
            );
          };
          let result;
          try {
            // The daily cap slot was already reserved before calling ABS, so do
            // not re-reject on dailySignupCap after an irreversible consume.
            result = signup(app.db, {
              phone,
              displayName,
              locale: 'zh',
              inviteCode: consumed.code,
              now,
              tenantDefaults: {
                hostId: host?.id ?? 'host-unknown',
                tenantImage: app.config.tenantImage,
              },
              masterKey: app.config.masterKey,
              dailySignupCap: null,
              externalInviteGrant: {
                userId: preUserId,
                tenantId: preTenantId,
                code: consumed.code,
                redemptionId: consumed.redemptionId ?? null,
                grantTicket: consumed.grantTicket ?? null,
                planId: consumed.planId || 'me_pro',
                planName: consumed.planName ?? null,
                planNameEn: consumed.planNameEn ?? null,
                periodDays: consumed.periodDays || 30,
              },
            });
          } catch (err) {
            recordOrphanedRedemption(err instanceof Error ? err.message : String(err));
            throw err;
          }
          if (!result.ok) {
            recordOrphanedRedemption(`${result.code}: ${result.message}`);
            if (result.code === 'INVITE_DAILY_CAP_FULL') {
              throw mapInviteReasonToHttpError('INVITE_DAILY_CAP_FULL');
            }
            throw new HttpError(403, result.code, result.message);
          }
          user = result.user;
          tenant = result.tenant;
          isNewUser = result.isNewUser;
          tenantCreated = Boolean(result.tenantCreated ?? result.isNewUser);
        } finally {
          reservation.release();
        }
      } else {
        const reservation = tryReserveDailySignupSlot(app.db, app.config.dailySignupCap, now);
        if (!reservation.ok) {
          throw mapInviteReasonToHttpError('INVITE_DAILY_CAP_FULL');
        }
        try {
          const result = signup(app.db, {
            phone,
            displayName,
            locale: 'zh',
            inviteCode,
            now,
            tenantDefaults: {
              hostId: host?.id ?? 'host-unknown',
              tenantImage: app.config.tenantImage,
            },
            masterKey: app.config.masterKey,
            dailySignupCap: app.config.dailySignupCap,
          });
          if (!result.ok) {
            if (result.code === 'INVITE_DAILY_CAP_FULL') {
              throw mapInviteReasonToHttpError('INVITE_DAILY_CAP_FULL');
            }
            throw new HttpError(403, result.code, result.message);
          }
          user = result.user;
          tenant = result.tenant;
          isNewUser = result.isNewUser;
          tenantCreated = Boolean(result.tenantCreated ?? result.isNewUser);
        } finally {
          reservation.release();
        }
      }

      if (tenantCreated && tenant) {
        const createdTenantId = tenant.id;
        void provisionTenant(app, createdTenantId).catch((err: unknown) => {
          const message = `provisioning failed: ${err instanceof Error ? err.message : String(err)}`;
          reqCtx.log('error', 'provisioning failed unexpectedly', { tenantId: createdTenantId, error: message });
          markFailed(app, createdTenantId, message);
          void sendAlert(app.config, `tenant ${createdTenantId}: ${message}`);
        });
      }
    }
  }

  consumeSmsCode(app, phone, LOGIN_PURPOSE, code);

  const token = newSessionToken();
  app.db
    .prepare(
      `INSERT INTO sessions (token_hash, user_id, created_at, last_seen_at, expires_at, user_agent, ip)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      sha256Hex(token),
      user.id,
      now,
      now,
      now + SESSION_TTL_MS,
      reqCtx.userAgent.slice(0, 256),
      reqCtx.ip,
    );
  reqCtx.res.setHeader('Set-Cookie', serializeSessionCookie(token, now));
  reqCtx.log('info', 'login', { userId: user.id, phone: maskPhone(phone), isNewUser, mode });
  writeJson(reqCtx.res, 200, {
    user: publicUser(user),
    tenant: tenantShape(tenant),
    nodes: listUserNodes(app, user.id),
  });
}

async function me(app: AppContext, reqCtx: RequestCtx): Promise<void> {
  const url = new URL(reqCtx.req?.url ?? '/', 'http://localhost');
  const explicitRetry = url.searchParams.get('retry') === '1';
  let tenant = getTenantByUserId(app, reqCtx.user!.id);
  if (isHibernatedTrialTenant(app.db, reqCtx.user!.id, tenant)) {
    triggerWakeHibernatedTenant(app, reqCtx.user!.id);
    tenant = getTenantByUserId(app, reqCtx.user!.id);
  } else if (tenant && isRecoverableProvisionFailure(tenant)) {
    triggerRetryFailedProvisioning(app, tenant.id, {
      source: explicitRetry ? 'retry_param' : 'me_auto',
    });
    tenant = getTenantByUserId(app, reqCtx.user!.id);
  }
  writeJson(reqCtx.res, 200, {
    user: publicUser(reqCtx.user!),
    tenant: tenantShape(tenant),
    nodes: listUserNodes(app, reqCtx.user!.id),
  });
}

async function logout(app: AppContext, reqCtx: RequestCtx): Promise<void> {
  if (reqCtx.tokenHash) {
    app.db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(reqCtx.tokenHash);
  }
  reqCtx.res.setHeader('Set-Cookie', clearSessionCookie(Date.now()));
  reqCtx.res.writeHead(204);
  reqCtx.res.end();
}

export const authRoutes: Route[] = [
  { method: 'GET', path: '/api/v1/auth/invite/preview', handler: invitePreview },
  { method: 'POST', path: '/api/v1/auth/sms/captcha', handler: smsCaptcha },
  { method: 'POST', path: '/api/v1/auth/sms/send', handler: smsSend },
  { method: 'POST', path: '/api/v1/auth/sms/verify', handler: smsVerify },
  { method: 'GET', path: '/api/v1/me', auth: true, handler: me },
  { method: 'POST', path: '/api/v1/auth/logout', auth: true, handler: logout },
];
