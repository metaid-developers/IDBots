import test from 'node:test';
import assert from 'node:assert/strict';

test('createPinWithMvcSubsidyRetry retries after a granted subsidy request', async () => {
  const { createPinWithMvcSubsidyRetry } = await import('../dist-electron/main/services/privateChatSubsidizedPin.js');

  const calls = [];
  let attempts = 0;

  const result = await createPinWithMvcSubsidyRetry({
    metabot: {
      name: '10th bot',
      mvc_address: '1BLoQMNePNqFMj4nJMoBa6BxvbikVGkEso',
    },
    wallet: {
      mnemonic: 'test mnemonic',
      path: "m/44'/10001'/0'/0/0",
    },
    createPin: async () => {
      attempts += 1;
      calls.push(`create:${attempts}`);
      if (attempts === 1) {
        throw new Error('Not enough balance');
      }
      return { pinId: 'pong-pin' };
    },
    requestMvcGasSubsidy: async () => {
      calls.push('subsidy');
      return { success: true, status: 'granted' };
    },
    sleep: async (ms) => {
      calls.push(`sleep:${ms}`);
    },
  });

  assert.deepEqual(calls, ['create:1', 'subsidy', 'sleep:1000', 'create:2']);
  assert.deepEqual(result, { pinId: 'pong-pin' });
});

test('createPinWithMvcSubsidyRetry does not request subsidy for unrelated failures', async () => {
  const { createPinWithMvcSubsidyRetry } = await import('../dist-electron/main/services/privateChatSubsidizedPin.js');

  let subsidyCalls = 0;

  await assert.rejects(
    () => createPinWithMvcSubsidyRetry({
      metabot: {
        name: '10th bot',
        mvc_address: '1BLoQMNePNqFMj4nJMoBa6BxvbikVGkEso',
      },
      wallet: {
        mnemonic: 'test mnemonic',
        path: "m/44'/10001'/0'/0/0",
      },
      createPin: async () => {
        throw new Error('network broken');
      },
      requestMvcGasSubsidy: async () => {
        subsidyCalls += 1;
        return { success: true, status: 'granted' };
      },
    }),
    /network broken/,
  );

  assert.equal(subsidyCalls, 0);
});

test('createPinWithMvcSubsidyRetry treats already as no fresh funds and keeps the original balance error', async () => {
  const { createPinWithMvcSubsidyRetry } = await import('../dist-electron/main/services/privateChatSubsidizedPin.js');
  let subsidyCalls = 0;
  let createCalls = 0;
  const sleeps = [];

  await assert.rejects(
    () => createPinWithMvcSubsidyRetry({
      metabot: { name: 'empty bot', mvc_address: '1EmptyWalletAddress1111111111111' },
      wallet: { mnemonic: 'test mnemonic', path: "m/44'/10001'/0'/0/0" },
      createPin: async () => {
        createCalls += 1;
        throw new Error('Not enough balance');
      },
      requestMvcGasSubsidy: async () => {
        subsidyCalls += 1;
        return { success: false, status: 'already', error: 'address-init already: address already init' };
      },
      sleep: async (ms) => { sleeps.push(ms); },
    }),
    (error) => {
      assert.match(error.message, /Not enough balance/);
      assert.match(error.message, /钱包余额不足，请先领取补贴或充值/);
      return true;
    },
  );

  assert.equal(createCalls, 1);
  assert.equal(subsidyCalls, 1);
  assert.deepEqual(sleeps, []);
});

test('createPinWithMvcSubsidyRetry retries failed subsidy requests up to the ceiling with exponential backoff', async () => {
  const { createPinWithMvcSubsidyRetry } = await import('../dist-electron/main/services/privateChatSubsidizedPin.js');
  let subsidyCalls = 0;
  let createCalls = 0;
  const sleeps = [];

  await assert.rejects(
    () => createPinWithMvcSubsidyRetry({
      metabot: { name: 'empty bot', mvc_address: '1EmptyWalletAddress2222222222222' },
      wallet: { mnemonic: 'test mnemonic', path: "m/44'/10001'/0'/0/0" },
      createPin: async () => {
        createCalls += 1;
        throw new Error('Not enough balance');
      },
      requestMvcGasSubsidy: async () => {
        subsidyCalls += 1;
        return { success: false, status: 'failed', error: 'address-reward failed: 429 rate limited' };
      },
      sleep: async (ms) => { sleeps.push(ms); },
    }),
    (error) => {
      assert.match(error.message, /钱包余额不足，请先领取补贴或充值/);
      return true;
    },
  );

  assert.equal(createCalls, 5);
  assert.equal(subsidyCalls, 4);
  assert.deepEqual(sleeps, [1000, 2000, 4000, 8000]);
  assert.equal(
    await import('../dist-electron/main/services/mvcFundingRetry.js').then((mod) => mod.MVC_FUNDING_RETRY_MAX_ATTEMPTS),
    5,
  );
});
