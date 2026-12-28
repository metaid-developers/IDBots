import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loginEnTranslations, loginZhTranslations } from '../src/mobile/login/loginCopy';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel: string) => readFileSync(path.join(repoRoot, rel), 'utf8');
const mainSrc = read('src/mobile/login/main.tsx');
const apiSrc = read('src/mobile/login/loginApi.ts');
const stylesSrc = read('src/mobile/login/loginStyles.ts');

test('mobile login zh/en dictionaries keep key parity and include captcha copy', () => {
  assert.deepEqual(
    Object.keys(loginZhTranslations).sort(),
    Object.keys(loginEnTranslations).sort(),
  );
  const keys = [
    'mobile.login.captchaTitle',
    'mobile.login.captchaHint',
    'mobile.login.captchaGuide',
    'mobile.login.captchaImageHint',
    'mobile.login.captchaInputPlaceholder',
    'mobile.login.captchaInputLabel',
    'mobile.login.captchaImageAlt',
    'mobile.login.captchaRefresh',
    'mobile.login.captchaRefreshing',
    'mobile.login.captchaSubmit',
    'mobile.login.captchaCancel',
    'mobile.login.captchaPending',
    'mobile.login.humanVerificationRequired',
    'mobile.login.humanVerificationInvalid',
    'mobile.login.humanVerificationExpired',
    'mobile.login.humanVerificationAttempts',
    'mobile.login.humanVerificationRateLimited',
  ];
  for (const key of keys) {
    assert.ok((loginZhTranslations[key] ?? '').trim(), `missing zh ${key}`);
    assert.ok((loginEnTranslations[key] ?? '').trim(), `missing en ${key}`);
  }
});

test('mobile login requests the challenge before send and maps captcha errors', () => {
  assert.match(apiSrc, /export async function requestSmsCaptcha\(/);
  assert.match(apiSrc, /jsonBody\.captchaId = captcha\.captchaId/);
  assert.match(apiSrc, /jsonBody\.captchaAnswer = captcha\.captchaAnswer/);
  assert.match(mainSrc, /requestSmsCaptcha\(phoneValue\)/);
  assert.match(
    mainSrc,
    /captcha: \{\s*captchaId: captchaChallenge\.challengeId,\s*captchaAnswer: trimmedAnswer,?\s*\}/,
  );
  for (const marker of [
    'HUMAN_VERIFICATION_REQUIRED',
    'HUMAN_VERIFICATION_INVALID',
    'HUMAN_VERIFICATION_EXPIRED',
    'HUMAN_VERIFICATION_ATTEMPTS_EXCEEDED',
    'HUMAN_VERIFICATION_RATE_LIMITED',
  ]) {
    assert.ok(mainSrc.includes(marker), `main.tsx must classify ${marker}`);
  }
});

test('captcha renders as a top-aligned modal with enlarged image, autofocus, and IME-safe input', () => {
  assert.match(mainSrc, /data-testid="login-captcha-backdrop"/);
  assert.match(mainSrc, /data-testid="login-captcha-panel"/);
  assert.match(mainSrc, /role="dialog"/);
  assert.match(mainSrc, /aria-modal="true"/);
  const panelStart = mainSrc.indexOf('data-testid="login-captcha-panel"');
  assert.ok(panelStart > 0);
  const imagePos = mainSrc.indexOf('data-testid="login-captcha-image"', panelStart);
  const submitPos = mainSrc.indexOf('data-testid="login-captcha-submit"', panelStart);
  assert.ok(
    imagePos > panelStart && submitPos > imagePos,
    'captcha image should appear before the submit button inside the modal',
  );
  assert.match(mainSrc, /captchaInputRef\.current\?\.focus\(/);
  assert.match(mainSrc, /codeInputRef\.current\?\.focus\(/);
  assert.match(mainSrc, /onCompositionStart=/);
  assert.match(mainSrc, /onCompositionEnd=/);
  assert.match(mainSrc, /data-testid="login-code-sent-notice"/);
  assert.match(stylesSrc, /captchaBackdrop: \{[\s\S]*?position: 'fixed'[\s\S]*?alignItems: 'flex-start'/);
  assert.match(stylesSrc, /captchaPanel: \{/);
  assert.match(stylesSrc, /captchaImageButton: \{[\s\S]*?height: 62,[\s\S]*?width: 186,/);
  assert.match(stylesSrc, /captchaSubmit: \{/);
  assert.match(stylesSrc, /@keyframes loginCaptchaIn/);
});
