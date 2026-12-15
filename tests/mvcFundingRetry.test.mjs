import test from 'node:test';
import assert from 'node:assert/strict';

const {
  MVC_FUNDING_RETRY_MAX_ATTEMPTS,
  MVC_FUNDING_USER_MESSAGE_ZH,
  attachMvcFundingUserMessage,
  mvcFundingRetryDelayMs,
  resolveMvcFundingMaxAttempts,
} = await import('../dist-electron/main/services/mvcFundingRetry.js');

test('funding retry policy is bounded to five attempts and backs off exponentially', () => {
  assert.equal(MVC_FUNDING_RETRY_MAX_ATTEMPTS, 5);
  assert.equal(resolveMvcFundingMaxAttempts(undefined), 5);
  assert.equal(resolveMvcFundingMaxAttempts(0), 5);
  assert.equal(resolveMvcFundingMaxAttempts(2), 2);
  assert.deepEqual(
    [1, 2, 3, 4].map((attempt) => mvcFundingRetryDelayMs(attempt)),
    [1000, 2000, 4000, 8000],
  );
  assert.equal(mvcFundingRetryDelayMs(20), 30_000, 'delay is capped');
});

test('exhausted funding errors keep the original cause and add the wallet hint', () => {
  const original = Object.assign(new Error('Not enough balance'), { staleOutpoints: ['tx:0'] });
  const wrapped = attachMvcFundingUserMessage(original, 5);
  assert.match(wrapped.message, /Not enough balance/);
  assert.match(wrapped.message, new RegExp(MVC_FUNDING_USER_MESSAGE_ZH));
  assert.match(wrapped.message, /attempts 5/);
  assert.deepEqual(wrapped.staleOutpoints, ['tx:0']);
  assert.equal(wrapped.cause, original);
});
