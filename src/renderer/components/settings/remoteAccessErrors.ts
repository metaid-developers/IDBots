/**
 * Friendly copy for Desktop Remote Access binding failures.
 *
 * The control plane keeps the CR-DESK-001 error-code contract
 * (`POST /api/v1/desktop/bind/sms/send` -> `429 RATE_LIMITED`) and carries the
 * precise sub-reason inside `error.message`, e.g.
 * `sms send refused: SMS_DESKTOP_BIND_DISABLED`. Clients therefore classify on
 * the stable uppercase marker, never on prose, so a raw upstream sentence such
 * as "sms send refused: SMS_DESKTOP_BIND_DISABLED" never reaches the UI as the
 * only thing the user sees.
 *
 * Pure module (no React / Electron imports) so it is unit-testable.
 */

export type RemoteAccessErrorKind = 'send' | 'verify' | 'action';

export const CAPTCHA_ANSWER_LENGTH = 4;

/**
 * Normalizes a graphical-captcha input value: converts full-width ASCII
 * characters (common when Chinese IME full-width mode is enabled) to
 * half-width, uppercases, strips spaces/punctuation/Pinyin separators, and
 * truncates to the 4-character challenge length.
 */
export function sanitizeCaptchaAnswer(raw: string): string {
  const halfWidth = String(raw ?? '').replace(/[\uFF01-\uFF5E]/g, (ch) =>
    String.fromCharCode(ch.charCodeAt(0) - 0xfee0),
  );
  return halfWidth
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, CAPTCHA_ANSWER_LENGTH);
}

export interface RemoteAccessErrorCopy {
  /** i18n key for the sentence shown to the user. */
  key: string;
  /** Raw upstream detail, rendered muted under the sentence (null when absent). */
  detail: string | null;
}

/**
 * `429 RATE_LIMITED` sub-reasons emitted by `issueSmsCode`,
 * `checkSmsPurposeBudget`, and the operator kill switch. Ordered from the most
 * specific operator-level refusal to the ordinary per-phone/per-IP limits.
 */
const SEND_RATE_LIMIT_MARKERS: ReadonlyArray<readonly [string, string]> = [
  ['HUMAN_VERIFICATION_ATTEMPTS_EXCEEDED', 'remoteAccessErrHumanVerificationAttempts'],
  ['HUMAN_VERIFICATION_REQUIRED', 'remoteAccessErrHumanVerificationRequired'],
  ['HUMAN_VERIFICATION_INVALID', 'remoteAccessErrHumanVerificationInvalid'],
  ['HUMAN_VERIFICATION_EXPIRED', 'remoteAccessErrHumanVerificationExpired'],
  ['HUMAN_VERIFICATION_RATE_LIMITED', 'remoteAccessErrHumanVerificationRateLimited'],
  ['SMS_DESKTOP_BIND_DISABLED', 'remoteAccessErrSmsDisabled'],
  ['SMS_GLOBAL_BUDGET', 'remoteAccessErrSmsBudget'],
  ['PHONE_LOCKED', 'remoteAccessErrPhoneLocked'],
  ['SMS_TOO_FREQUENT', 'remoteAccessErrSmsTooFrequent'],
  ['SMS_DAILY_LIMIT_PHONE', 'remoteAccessErrSmsDailyPhone'],
  ['SMS_DAILY_LIMIT_IP', 'remoteAccessErrSmsDailyIp'],
];

/** Codes shared by send / verify / lifecycle actions. */
const SHARED_CODES: Readonly<Record<string, string>> = {
  INVALID_PHONE: 'remoteAccessErrInvalidPhone',
  SMS_SEND_FAILED: 'remoteAccessErrSmsSendFailed',
  NETWORK_ERROR: 'remoteAccessErrNetwork',
  USER_DISABLED: 'remoteAccessErrUserDisabled',
  INVALID_ARGS: 'remoteAccessErrInvalidArgs',
  TOO_MANY_ATTEMPTS: 'remoteAccessErrTooManyAttempts',
  RATE_LIMITED: 'remoteAccessErrRateLimited',
};

/** Codes that only occur while verifying a received code. */
const VERIFY_CODES: Readonly<Record<string, string>> = {
  CODE_INVALID: 'remoteAccessErrCodeInvalid',
  CODE_EXPIRED: 'remoteAccessErrCodeExpired',
};

const FALLBACK_KEYS: Readonly<Record<RemoteAccessErrorKind, string>> = {
  send: 'remoteAccessSmsSendFailed',
  verify: 'remoteAccessBindFailed',
  action: 'remoteAccessActionFailed',
};

function normalize(value: string | null | undefined): string {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * Resolve the user-facing copy for one failed Remote Access operation.
 *
 * `code` is the control-plane `error.code` (or a local `NETWORK_ERROR` /
 * `INVALID_ARGS` code raised by `DesktopRemoteService`); `message` is the raw
 * upstream sentence, preserved as `detail` for support and logs.
 */
export function describeRemoteAccessError(
  kind: RemoteAccessErrorKind,
  code: string | null | undefined,
  message: string | null | undefined,
): RemoteAccessErrorCopy {
  const rawCode = normalize(code).toUpperCase();
  const rawMessage = normalize(message);
  const upperMessage = rawMessage.toUpperCase();

  let key = FALLBACK_KEYS[kind];

  if (kind === 'send' && rawCode === 'RATE_LIMITED') {
    const marker = SEND_RATE_LIMIT_MARKERS.find(([needle]) => upperMessage.includes(needle));
    key = marker ? marker[1] : 'remoteAccessErrRateLimited';
  } else if (SHARED_CODES[rawCode]) {
    key = SHARED_CODES[rawCode]!;
  } else if (kind === 'verify' && VERIFY_CODES[rawCode]) {
    key = VERIFY_CODES[rawCode]!;
  }

  return { key, detail: rawMessage.length > 0 ? rawMessage : null };
}
