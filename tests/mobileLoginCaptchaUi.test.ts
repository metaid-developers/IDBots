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

test('captcha panel places the image beside the verify-and-send button with styled layout', () => {
  assert.match(mainSrc, /data-testid="login-captcha-panel"/);
  const panelStart = mainSrc.indexOf('data-testid="login-captcha-panel"');
  assert.ok(panelStart > 0);
  const imagePos = mainSrc.indexOf('data-testid="login-captcha-image"', panelStart);
  const submitPos = mainSrc.indexOf('data-testid="login-captcha-submit"', panelStart);
  assert.ok(
    imagePos > panelStart && submitPos > imagePos,
    'captcha image should sit before the submit button in the same row',
  );
  assert.match(stylesSrc, /captchaPanel: \{/);
  assert.match(stylesSrc, /captchaImageButton: \{/);
  assert.match(stylesSrc, /captchaSubmit: \{/);
  assert.match(stylesSrc, /@keyframes loginCaptchaIn/);
});
