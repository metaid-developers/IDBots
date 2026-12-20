import { createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import type Database from 'better-sqlite3';
import { generateCaptchaPng, type RandomFn } from './captchaImage.js';

/**
 * Server-issued human verification for unauthenticated SMS routes.
 *
 * History: the desktop bind SMS endpoint was flooded from ~1,900 distributed
 * IPs on 2026-12-08 (2,000 codes to 1,871 random numbers), and the mobile
 * login SMS endpoint was bombed on 2026-12-13 (6,751 codes to 6,663 numbers),
 * exhausting the Aliyun daily quota. Per-phone/per-IP limits and global
 * budgets bounded the cost but did not stop a script from consuming the whole
 * budget. Every desktop-bind and login SMS send therefore now requires a
 * one-time graphical challenge issued by this module and consumed atomically
 * before any sms_codes row is created or the SMS provider is called.
 *
 * Security properties:
 * - The answer never leaves the server as text; only a PNG bitmap is sent.
 * - Only an HMAC-SHA256 of the answer (keyed with CP_MASTER_KEY) is stored.
 * - A challenge is bound to purpose + phone + client IP, expires after 5
 *   minutes, allows 5 attempts, and is consumed on first successful use.
 * - Challenge issuance is rate-limited per IP (20 per 10 minutes).
 */

export const HUMAN_VERIFICATION_PURPOSE_DESKTOP_BIND = 'desktop_bind';
export const HUMAN_VERIFICATION_PURPOSE_LOGIN = 'login';
export type HumanVerificationPurpose =
  | typeof HUMAN_VERIFICATION_PURPOSE_DESKTOP_BIND
  | typeof HUMAN_VERIFICATION_PURPOSE_LOGIN;
export const CAPTCHA_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const CAPTCHA_CODE_LENGTH = 4;
export const CAPTCHA_TTL_MS = 5 * 60_000;
export const CAPTCHA_MAX_ATTEMPTS = 5;
export const CAPTCHA_ISSUE_WINDOW_MS = 10 * 60_000;
export const CAPTCHA_MAX_ISSUES_PER_IP = 20;
const CAPTCHA_ROW_RETENTION_MS = 24 * 60 * 60_000;

export type HumanVerificationRefusal =
  | 'REQUIRED'
  | 'INVALID'
  | 'EXPIRED'
  | 'ATTEMPTS_EXCEEDED'
  | 'RATE_LIMITED';

/** Stable uppercase marker carried in the 429 RATE_LIMITED error.message. */
export function humanVerificationMarker(reason: HumanVerificationRefusal): string {
  return `HUMAN_VERIFICATION_${reason}`;
}

export function generateCaptchaCode(
  pick: (maxExclusive: number) => number = (maxExclusive) => randomInt(maxExclusive),
): string {
  let code = '';
  for (let i = 0; i < CAPTCHA_CODE_LENGTH; i += 1) {
    code += CAPTCHA_CODE_ALPHABET[pick(CAPTCHA_CODE_ALPHABET.length)];
  }
  return code;
}

/** Case-insensitive; spaces and punctuation are ignored. */
export function normalizeCaptchaAnswer(raw: string): string {
  return raw.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export function hashCaptchaAnswer(masterKey: Buffer, challengeId: string, answer: string): string {
  return createHmac('sha256', masterKey)
    .update(`${challengeId}:${normalizeCaptchaAnswer(answer)}`)
    .digest('hex');
}

export interface CreatedHumanChallenge {
  challengeId: string;
  imageDataUrl: string;
  expiresInSec: number;
}

/** Backwards-compatible alias used by the desktop-bind route/tests. */
export type CreatedDesktopBindChallenge = CreatedHumanChallenge;

export type CreateChallengeResult =
  | { ok: true; challenge: CreatedDesktopBindChallenge }
  | { ok: false; reason: 'RATE_LIMITED' };

interface ChallengeRow {
  id: string;
  purpose: string;
  phone_e164: string;
  ip: string;
  answer_hash: string;
  attempts: number;
  expires_at: number;
  consumed_at: number | null;
}

export function createHumanChallenge(
  db: Database.Database,
  masterKey: Buffer,
  input: {
    purpose: HumanVerificationPurpose;
    phone: string;
    ip: string;
    now: number;
    rng?: RandomFn;
  },
): CreateChallengeResult {
  const recent = db
    .prepare(
      `SELECT COUNT(*) AS n FROM human_challenges
       WHERE purpose = ? AND ip = ? AND created_at > ?`,
    )
    .get(input.purpose, input.ip, input.now - CAPTCHA_ISSUE_WINDOW_MS) as {
    n: number;
  };
  if (recent.n >= CAPTCHA_MAX_ISSUES_PER_IP) {
    return { ok: false, reason: 'RATE_LIMITED' };
  }

  // Opportunistic cleanup of long-expired rows keeps the table bounded.
  db.prepare('DELETE FROM human_challenges WHERE expires_at < ?').run(
    input.now - CAPTCHA_ROW_RETENTION_MS,
  );

  const challengeId = randomBytes(16).toString('base64url');
  const code = generateCaptchaCode();
  const png = generateCaptchaPng(code, input.rng);
  const answerHash = hashCaptchaAnswer(masterKey, challengeId, code);
  db.prepare(
    `INSERT INTO human_challenges
       (id, purpose, phone_e164, ip, answer_hash, attempts, expires_at, consumed_at, created_at)
     VALUES (?, ?, ?, ?, ?, 0, ?, NULL, ?)`,
  ).run(
    challengeId,
    input.purpose,
    input.phone,
    input.ip,
    answerHash,
    input.now + CAPTCHA_TTL_MS,
    input.now,
  );

  return {
    ok: true,
    challenge: {
      challengeId,
      imageDataUrl: `data:image/png;base64,${png.toString('base64')}`,
      expiresInSec: Math.floor(CAPTCHA_TTL_MS / 1000),
    },
  };
}

export function createDesktopBindChallenge(
  db: Database.Database,
  masterKey: Buffer,
  input: { phone: string; ip: string; now: number; rng?: RandomFn },
): CreateChallengeResult {
  return createHumanChallenge(db, masterKey, {
    ...input,
    purpose: HUMAN_VERIFICATION_PURPOSE_DESKTOP_BIND,
  });
}

export type VerifyChallengeResult =
  | { ok: true }
  | { ok: false; reason: Exclude<HumanVerificationRefusal, 'REQUIRED' | 'RATE_LIMITED'> };

export function verifyAndConsumeHumanChallenge(
  db: Database.Database,
  masterKey: Buffer,
  input: {
    purpose: HumanVerificationPurpose;
    challengeId: string;
    answer: string;
    phone: string;
    ip: string;
    now: number;
  },
): VerifyChallengeResult {
  const challengeId = input.challengeId.trim();
  const answer = normalizeCaptchaAnswer(input.answer);
  if (challengeId.length === 0 || challengeId.length > 64 || answer.length === 0 || answer.length > 16) {
    return { ok: false, reason: 'INVALID' };
  }

  const row = db
    .prepare(
      `SELECT id, purpose, phone_e164, ip, answer_hash, attempts, expires_at, consumed_at
       FROM human_challenges WHERE id = ?`,
    )
    .get(challengeId) as ChallengeRow | undefined;
  if (!row || row.purpose !== input.purpose) {
    return { ok: false, reason: 'EXPIRED' };
  }
  if (row.consumed_at !== null || row.expires_at <= input.now) {
    return { ok: false, reason: 'EXPIRED' };
  }
  if (row.attempts >= CAPTCHA_MAX_ATTEMPTS) {
    return { ok: false, reason: 'ATTEMPTS_EXCEEDED' };
  }

  const expected = Buffer.from(row.answer_hash, 'hex');
  const actual = Buffer.from(hashCaptchaAnswer(masterKey, row.id, answer), 'hex');
  const matches =
    expected.length === actual.length && timingSafeEqual(expected, actual);
  const boundMatches = row.phone_e164 === input.phone && row.ip === input.ip;

  if (!matches || !boundMatches) {
    const attempts = row.attempts + 1;
    db.prepare(
      'UPDATE human_challenges SET attempts = ? WHERE id = ? AND consumed_at IS NULL',
    ).run(attempts, challengeId);
    return {
      ok: false,
      reason: attempts >= CAPTCHA_MAX_ATTEMPTS ? 'ATTEMPTS_EXCEEDED' : 'INVALID',
    };
  }

  const consumed = db
    .prepare(
      `UPDATE human_challenges SET consumed_at = ?
       WHERE id = ? AND consumed_at IS NULL AND attempts < ?`,
    )
    .run(input.now, challengeId, CAPTCHA_MAX_ATTEMPTS);
  if (consumed.changes !== 1) {
    return { ok: false, reason: 'EXPIRED' };
  }
  return { ok: true };
}

export function verifyAndConsumeDesktopBindChallenge(
  db: Database.Database,
  masterKey: Buffer,
  input: { challengeId: string; answer: string; phone: string; ip: string; now: number },
): VerifyChallengeResult {
  return verifyAndConsumeHumanChallenge(db, masterKey, {
    ...input,
    purpose: HUMAN_VERIFICATION_PURPOSE_DESKTOP_BIND,
  });
}
