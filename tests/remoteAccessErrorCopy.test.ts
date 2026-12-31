import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  describeRemoteAccessError,
  sanitizeCaptchaAnswer,
} from '../src/renderer/components/settings/remoteAccessErrors';

/**
 * Desktop Remote Access failure copy + Mobile "My Desktop" binding guidance.
 *
 * Guards the user-reported failure mode: the raw control-plane sentence
 * ("sms send refused: SMS_DESKTOP_BIND_DISABLED") must never be the only thing
 * the user sees, and every mapped i18n key must exist in BOTH languages.
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const rendererI18n = readFileSync(path.join(repoRoot, 'src/renderer/services/i18n.ts'), 'utf8');
const settingsSource = readFileSync(
  path.join(repoRoot, 'src/renderer/components/settings/RemoteAccessSettings.tsx'),
  'utf8',
);
const loginCopy = readFileSync(path.join(repoRoot, 'src/mobile/login/loginCopy.ts'), 'utf8');
const loginMain = readFileSync(path.join(repoRoot, 'src/mobile/login/main.tsx'), 'utf8');
const loginApi = readFileSync(path.join(repoRoot, 'src/mobile/login/loginApi.ts'), 'utf8');

/** Counts `key:` declarations in the renderer dictionary (zh + en blocks). */
function rendererKeyCount(key: string): number {
  const pattern = new RegExp(`^\\s{4}${key}:`, 'gm');
  return (rendererI18n.match(pattern) ?? []).length;
}

test('kill switch refusal maps to actionable copy, never the raw sentence', () => {
  const copy = describeRemoteAccessError(
    'send',
    'RATE_LIMITED',
    'sms send refused: SMS_DESKTOP_BIND_DISABLED',
  );
  assert.equal(copy.key, 'remoteAccessErrSmsDisabled');
  assert.notEqual(copy.key, copy.detail);
  assert.equal(copy.detail, 'sms send refused: SMS_DESKTOP_BIND_DISABLED');
});

test('every rate-limit sub-reason of the bind send maps to its own key', () => {
  const cases: Array<[string, string]> = [
    ['HUMAN_VERIFICATION_REQUIRED', 'remoteAccessErrHumanVerificationRequired'],
    ['HUMAN_VERIFICATION_INVALID', 'remoteAccessErrHumanVerificationInvalid'],
    ['HUMAN_VERIFICATION_EXPIRED', 'remoteAccessErrHumanVerificationExpired'],
    ['HUMAN_VERIFICATION_ATTEMPTS_EXCEEDED', 'remoteAccessErrHumanVerificationAttempts'],
    ['HUMAN_VERIFICATION_RATE_LIMITED', 'remoteAccessErrHumanVerificationRateLimited'],
    ['SMS_DESKTOP_BIND_DISABLED', 'remoteAccessErrSmsDisabled'],
    ['SMS_GLOBAL_BUDGET', 'remoteAccessErrSmsBudget'],
    ['PHONE_LOCKED', 'remoteAccessErrPhoneLocked'],
    ['SMS_TOO_FREQUENT', 'remoteAccessErrSmsTooFrequent'],
    ['SMS_DAILY_LIMIT_PHONE', 'remoteAccessErrSmsDailyPhone'],
    ['SMS_DAILY_LIMIT_IP', 'remoteAccessErrSmsDailyIp'],
  ];
  for (const [marker, expectedKey] of cases) {
    const copy = describeRemoteAccessError('send', 'RATE_LIMITED', `sms send refused: ${marker}`);
    assert.equal(copy.key, expectedKey, marker);
  }
  // Unknown 429 sub-reason still gets rate-limit copy instead of a raw dump.
  assert.equal(
    describeRemoteAccessError('send', 'RATE_LIMITED', 'sms send refused: SOMETHING_NEW').key,
    'remoteAccessErrRateLimited',
  );
});

test('verify failures and shared codes map to dedicated keys', () => {
  assert.equal(describeRemoteAccessError('verify', 'CODE_INVALID', 'wrong code').key, 'remoteAccessErrCodeInvalid');
  assert.equal(describeRemoteAccessError('verify', 'CODE_EXPIRED', 'the code has expired').key, 'remoteAccessErrCodeExpired');
  assert.equal(describeRemoteAccessError('verify', 'TOO_MANY_ATTEMPTS', 'locked').key, 'remoteAccessErrTooManyAttempts');
  assert.equal(describeRemoteAccessError('send', 'INVALID_PHONE', 'expected +86...').key, 'remoteAccessErrInvalidPhone');
  assert.equal(describeRemoteAccessError('send', 'SMS_SEND_FAILED', 'failed to send').key, 'remoteAccessErrSmsSendFailed');
  assert.equal(describeRemoteAccessError('send', 'NETWORK_ERROR', 'Unable to reach control plane').key, 'remoteAccessErrNetwork');
  assert.equal(describeRemoteAccessError('verify', 'USER_DISABLED', 'this account is disabled').key, 'remoteAccessErrUserDisabled');
  // Unknown / missing codes fall back to the existing generic sentences.
  assert.equal(describeRemoteAccessError('send', undefined, '').key, 'remoteAccessSmsSendFailed');
  assert.equal(describeRemoteAccessError('verify', 'HTTP_500', '').key, 'remoteAccessBindFailed');
  assert.equal(describeRemoteAccessError('action', 'HTTP_500', '').key, 'remoteAccessActionFailed');
  assert.equal(describeRemoteAccessError('action', 'HTTP_500', '').detail, null);
});

test('every mapped key exists in both renderer languages', () => {
  const keys = [
    'remoteAccessErrSmsDisabled',
    'remoteAccessErrSmsBudget',
    'remoteAccessErrPhoneLocked',
    'remoteAccessErrSmsTooFrequent',
    'remoteAccessErrSmsDailyPhone',
    'remoteAccessErrSmsDailyIp',
    'remoteAccessErrRateLimited',
    'remoteAccessErrHumanVerificationRequired',
    'remoteAccessErrHumanVerificationInvalid',
    'remoteAccessErrHumanVerificationExpired',
    'remoteAccessErrHumanVerificationAttempts',
    'remoteAccessErrHumanVerificationRateLimited',
    'remoteAccessCaptchaTitle',
    'remoteAccessCaptchaHint',
    'remoteAccessCaptchaCaseHint',
    'remoteAccessCaptchaImageHint',
    'remoteAccessCaptchaPlaceholder',
    'remoteAccessCaptchaConfirm',
    'remoteAccessCaptchaRefresh',
    'remoteAccessCaptchaCancel',
    'remoteAccessCaptchaLoading',
    'remoteAccessCaptchaFetching',
    'remoteAccessCaptchaPending',
    'remoteAccessErrInvalidPhone',
    'remoteAccessErrSmsSendFailed',
    'remoteAccessErrNetwork',
    'remoteAccessErrUserDisabled',
    'remoteAccessErrInvalidArgs',
    'remoteAccessErrTooManyAttempts',
    'remoteAccessErrCodeInvalid',
    'remoteAccessErrCodeExpired',
    'remoteAccessErrDetailLabel',
    'remoteAccessSmsSendFailed',
    'remoteAccessBindFailed',
    'remoteAccessActionFailed',
  ];
  for (const key of keys) {
    assert.equal(rendererKeyCount(key), 2, `${key} must be declared in zh and en`);
  }
});

test('desktop binding requests a graphical human-verification challenge before sending SMS', () => {
  assert.match(settingsSource, /requestBindSmsCaptcha\(/);
  assert.match(settingsSource, /data-testid="remote-access-captcha"/);
  assert.match(settingsSource, /challengeId: captchaChallenge\.challengeId/);
  assert.match(settingsSource, /captchaAnswer: trimmedAnswer/);
  assert.match(settingsSource, /HUMAN_VERIFICATION_ATTEMPTS_EXCEEDED/);
  assert.doesNotMatch(settingsSource, /sendBindSms\(trimmedPhone\)/);
});

test('sanitizeCaptchaAnswer handles lowercase, Pinyin IME apostrophes, full-width characters, and length cap', () => {
  assert.equal(sanitizeCaptchaAnswer('ab7k'), 'AB7K');
  assert.equal(sanitizeCaptchaAnswer("p'r'v'2"), 'PRV2');
  assert.equal(sanitizeCaptchaAnswer('  a b 7 k  '), 'AB7K');
  assert.equal(sanitizeCaptchaAnswer('ａｂ７ｋ'), 'AB7K');
  assert.equal(sanitizeCaptchaAnswer('ＡＢ７Ｋ'), 'AB7K');
  assert.equal(sanitizeCaptchaAnswer('２３４５'), '2345');
  assert.equal(sanitizeCaptchaAnswer('啊b7k2'), 'B7K2');
  assert.equal(sanitizeCaptchaAnswer('abcdef'), 'ABCD');
  assert.equal(sanitizeCaptchaAnswer(''), '');
});

test('desktop captcha renders as a focused modal with distinct loading/pending button states, autofocus, and IME-safe input', () => {
  assert.match(settingsSource, /data-testid="remote-access-captcha-backdrop"/);
  assert.match(settingsSource, /data-testid="remote-access-captcha"/);
  assert.match(settingsSource, /role="dialog"/);
  assert.match(settingsSource, /aria-modal="true"/);
  assert.match(settingsSource, /data-testid="remote-access-captcha-image"/);
  assert.match(settingsSource, /h-\[62px\] w-\[186px\]/);
  assert.match(settingsSource, /data-testid="remote-access-captcha-input"/);
  assert.match(settingsSource, /data-testid="remote-access-captcha-submit"/);
  // Send-code button must not show "Sending..." while fetching only the captcha image,
  // and must show Pending + disable while the captcha modal is open.
  assert.match(settingsSource, /loadingCaptcha[\s\S]*?remoteAccessCaptchaFetching/);
  assert.match(settingsSource, /captchaChallenge[\s\S]*?remoteAccessCaptchaPending/);
  assert.match(settingsSource, /Boolean\(captchaChallenge\)/);
  // Autofocus on captcha open/refresh and on SMS code input after send.
  assert.match(settingsSource, /captchaInputRef\.current\?\.focus\(/);
  assert.match(settingsSource, /smsCodeInputRef\.current\?\.focus\(/);
  // Chinese Pinyin IME composition safety (maxLength >= 16, composition handlers, Enter guard).
  assert.match(settingsSource, /maxLength=\{16\}/);
  assert.match(settingsSource, /onCompositionStart=/);
  assert.match(settingsSource, /onCompositionEnd=/);
  assert.match(settingsSource, /keyCode === 229/);
});

test('settings panel renders friendly copy plus a muted technical detail', () => {
  // Guard against a self-recursive helper (a bulk rename once turned
  // `clearError` into `clearError() { clearError(); }` — a runtime stack
  // overflow that neither tsc nor eslint flags).
  const clearErrorBody = /const clearError = \(\) => \{([\s\S]*?)\};/.exec(settingsSource);
  assert.ok(clearErrorBody, 'clearError helper must exist');
  assert.match(clearErrorBody[1], /setErrorMessage\(null\)/);
  assert.doesNotMatch(clearErrorBody[1], /clearError\(/);

  assert.match(settingsSource, /applyRemoteError\('send', res\.code, res\.error\)/);
  assert.match(settingsSource, /applyRemoteError\('verify', res\.code, res\.error\)/);
  assert.match(settingsSource, /data-testid="remote-access-error-detail"/);
  assert.match(settingsSource, /remoteAccessErrDetailLabel/);
});

test('mobile login classifies 429 RATE_LIMITED by the upstream marker', () => {
  // The contract keeps `429 RATE_LIMITED`; the reason only lives in the message.
  assert.match(loginApi, /if \(detail\) error\.detail = detail/);
  assert.match(loginMain, /function readErrorDetail/);
  assert.match(loginMain, /upper\.includes\('SMS_TOO_FREQUENT'\)/);
  const keys = [
    'mobile.login.rateLimitedFrequent',
    'mobile.login.rateLimitedPhoneDaily',
    'mobile.login.rateLimitedIpDaily',
    'mobile.login.phoneLocked',
    'mobile.login.smsBudget',
  ];
  for (const key of keys) {
    const declarations = (loginCopy.match(new RegExp(`'${key}':`, 'g')) ?? []).length;
    assert.equal(declarations, 2, `${key} must exist in the login zh and en dictionaries`);
    assert.ok(loginMain.includes(key), `${key} must be used by the login page`);
  }
});

test('mobile My Desktop login guides unbound numbers to Desktop binding', () => {
  const zh = (loginCopy.match(/'mobile\.login\.desktopCodeHint':/g) ?? []).length;
  assert.equal(zh, 2, 'desktopCodeHint must exist in login zh and en dictionaries');
  assert.match(loginMain, /mobile\.login\.desktopCodeHint/);
  assert.match(loginMain, /activeTab === 'desktop' && \(errCode === 'CODE_INVALID' \|\| errCode === 'CODE_EXPIRED'\)/);
  assert.match(loginMain, /setNoDesktopAlert\(true\)/);
});
