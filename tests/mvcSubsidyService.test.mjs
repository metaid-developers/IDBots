import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';

const require = createRequire(import.meta.url);
const { mvc } = require('meta-contract');
const {
  __resetMvcSubsidyStateForTests,
  isMvcSubsidyGranted,
  requestMvcGasSubsidy,
  resolveMvcGasSubsidyBaseUrl,
} = require('../dist-electron/main/services/mvcSubsidyService.js');

const FIXTURE_MNEMONIC = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const FIXTURE_PATH = "m/44'/10001'/0'/0/0";
const FIXTURE_ADDRESS = '15Lofqw6Kpa6P8WnTYXKvmPyw3UZvvQWrB';
const TEST_BASE = 'https://subsidy.test/assist-open-api';

function withEnv(overrides, fn) {
  const previous = new Map();
  for (const key of Object.keys(overrides)) {
    previous.set(key, process.env[key]);
    const value = overrides[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });
}

function jsonResponse(body, init = {}) {
  return {
    ok: init.ok ?? true,
    status: init.status ?? 200,
    statusText: init.statusText ?? 'OK',
    json: async () => body,
  };
}

test('requestMvcGasSubsidy completes the init-only flow when mnemonic is omitted', async () => {
  __resetMvcSubsidyStateForTests();
  const calls = [];
  const originalFetch = global.fetch;
  global.fetch = async (url, options) => {
    calls.push({ url, options });
    return jsonResponse({ code: 0, message: 'success', data: { stage: 'init' } });
  };
  try {
    const result = await requestMvcGasSubsidy({
      mvcAddress: FIXTURE_ADDRESS,
      baseUrl: TEST_BASE,
    });
    assert.equal(result.status, 'granted');
    assert.equal(result.success, true);
    assert.equal(isMvcSubsidyGranted(result), true);
    assert.deepEqual(result.step1, { code: 0, message: 'success', data: { stage: 'init' } });
    assert.equal(calls.length, 1);
    assert.equal(String(calls[0].url), `${TEST_BASE}/v1/assist/gas/mvc/address-init`);
    assert.equal(calls[0].options.headers['X-Signature'], undefined);
    assert.equal(calls[0].options.headers['X-Public-Key'], undefined);
    assert.equal(calls[0].options.headers['X-Timestamp'], undefined);
  } finally {
    global.fetch = originalFetch;
    __resetMvcSubsidyStateForTests();
  }
});

test('requestMvcGasSubsidy completes the reward flow when mnemonic is present', async () => {
  __resetMvcSubsidyStateForTests();
  const calls = [];
  const originalFetch = global.fetch;
  const originalSetTimeout = global.setTimeout;
  global.fetch = async (url, options) => {
    calls.push({ url, options });
    return jsonResponse({ code: 0, message: 'success', data: { stage: calls.length === 1 ? 'init' : 'reward' } });
  };
  global.setTimeout = (callback, _ms, ...args) => {
    callback(...args);
    return 0;
  };
  try {
    const result = await requestMvcGasSubsidy({
      mvcAddress: FIXTURE_ADDRESS,
      mnemonic: FIXTURE_MNEMONIC,
      path: FIXTURE_PATH,
      baseUrl: TEST_BASE,
    });
    assert.equal(result.status, 'granted');
    assert.equal(result.success, true);
    assert.deepEqual(result.step1, { code: 0, message: 'success', data: { stage: 'init' } });
    assert.deepEqual(result.step2, { code: 0, message: 'success', data: { stage: 'reward' } });
    assert.equal(calls.length, 2);
    assert.match(String(calls[0].url), /address-init$/);
    assert.match(String(calls[1].url), /address-reward$/);
    // address-init now carries the same credential as address-reward
    assert.equal(typeof calls[0].options.headers['X-Signature'], 'string');
    assert.equal(typeof calls[0].options.headers['X-Public-Key'], 'string');
    assert.equal(typeof calls[1].options.headers['X-Signature'], 'string');
    assert.equal(typeof calls[1].options.headers['X-Public-Key'], 'string');
    assert.equal(calls[0].options.headers['X-Signature'], calls[1].options.headers['X-Signature']);
    assert.equal(calls[0].options.headers['X-Public-Key'], calls[1].options.headers['X-Public-Key']);
    assert.equal(calls[0].options.headers['X-Timestamp'], calls[1].options.headers['X-Timestamp']);
    const rewardTimestamp = Number(calls[1].options.headers['X-Timestamp']);
    assert.ok(Number.isInteger(rewardTimestamp) && rewardTimestamp > 0, 'X-Timestamp must carry unix seconds');
    assert.ok(
      Math.abs(Math.floor(Date.now() / 1000) - rewardTimestamp) <= 5,
      'X-Timestamp must be fresh (the server allows a 300s skew)',
    );
    // The credential must be signed over the TIMESTAMPED message: it verifies
    // for "metaso.network:<ts>" and must NOT verify for the static message a
    // captured signature used to replay forever.
    assert.equal(
      mvc.Message(`metaso.network:${rewardTimestamp}`).verify(FIXTURE_ADDRESS, calls[1].options.headers['X-Signature']),
      true,
    );
    assert.equal(
      mvc.Message('metaso.network').verify(FIXTURE_ADDRESS, calls[1].options.headers['X-Signature']),
      false,
    );
  } finally {
    global.fetch = originalFetch;
    global.setTimeout = originalSetTimeout;
    __resetMvcSubsidyStateForTests();
  }
});

test('requestMvcGasSubsidy rejects a missing mvcAddress without any network call', async () => {
  __resetMvcSubsidyStateForTests();
  const originalFetch = global.fetch;
  let called = false;
  global.fetch = async () => {
    called = true;
    return jsonResponse({ code: 0 });
  };
  try {
    const result = await requestMvcGasSubsidy({ mvcAddress: '' });
    assert.equal(result.status, 'failed');
    assert.equal(result.success, false);
    assert.match(result.error, /mvcAddress is required/);
    assert.equal(called, false, 'should fail fast before any fetch');
  } finally {
    global.fetch = originalFetch;
  }
});

test('HTTP 200 with code:1 already-init is reported as already and memoized without further requests', async () => {
  __resetMvcSubsidyStateForTests();
  const originalFetch = global.fetch;
  let fetchCalls = 0;
  global.fetch = async () => {
    fetchCalls += 1;
    return jsonResponse({ code: 1, message: 'address already init' });
  };
  try {
    const first = await requestMvcGasSubsidy({
      mvcAddress: '1AlreadyInitMemoAddress1111111111',
      baseUrl: TEST_BASE,
    });
    assert.equal(first.status, 'already');
    assert.equal(first.success, false);
    assert.equal(fetchCalls, 1);
    assert.match(first.error, /already/i);

    const second = await requestMvcGasSubsidy({
      mvcAddress: '1AlreadyInitMemoAddress1111111111',
      baseUrl: TEST_BASE,
    });
    assert.equal(second.status, 'already');
    assert.equal(second.success, false);
    assert.equal(fetchCalls, 1, 'already addresses must not issue another address-init/address-reward request');
  } finally {
    global.fetch = originalFetch;
    __resetMvcSubsidyStateForTests();
  }
});

test('HTTP 200 with code:1 already-rewarded reward step is reported as already', async () => {
  __resetMvcSubsidyStateForTests();
  const originalFetch = global.fetch;
  const originalSetTimeout = global.setTimeout;
  let fetchCalls = 0;
  global.fetch = async () => {
    fetchCalls += 1;
    if (fetchCalls === 1) {
      return jsonResponse({ code: 0, message: 'success' });
    }
    return jsonResponse({ code: 1, message: 'address already rewarded' });
  };
  global.setTimeout = (callback, _ms, ...args) => {
    callback(...args);
    return 0;
  };
  try {
    const result = await requestMvcGasSubsidy({
      mvcAddress: '1AlreadyRewardedMemoAddress11111111',
      mnemonic: FIXTURE_MNEMONIC,
      path: FIXTURE_PATH,
      baseUrl: TEST_BASE,
    });
    assert.equal(result.status, 'already');
    assert.equal(result.success, false);
    assert.equal(fetchCalls, 2);
    assert.match(result.error, /address already rewarded/i);
  } finally {
    global.fetch = originalFetch;
    global.setTimeout = originalSetTimeout;
    __resetMvcSubsidyStateForTests();
  }
});

test('HTTP 200 with code:1 non-already business error (rate limit) is reported as failed', async () => {
  __resetMvcSubsidyStateForTests();
  const originalFetch = global.fetch;
  const originalSetTimeout = global.setTimeout;
  let fetchCalls = 0;
  global.fetch = async () => {
    fetchCalls += 1;
    if (fetchCalls === 1) {
      return jsonResponse({ code: 0, message: 'success' });
    }
    return jsonResponse({ code: 1, message: 'reward ip rate limit exceeded' });
  };
  global.setTimeout = (callback, _ms, ...args) => {
    callback(...args);
    return 0;
  };
  try {
    const result = await requestMvcGasSubsidy({
      mvcAddress: '1RateLimitedMemoAddress111111111111',
      mnemonic: FIXTURE_MNEMONIC,
      path: FIXTURE_PATH,
      baseUrl: TEST_BASE,
    });
    assert.equal(result.status, 'failed');
    assert.equal(result.success, false);
    assert.equal(fetchCalls, 2);
    assert.match(result.error, /reward ip rate limit exceeded/i);
  } finally {
    global.fetch = originalFetch;
    global.setTimeout = originalSetTimeout;
    __resetMvcSubsidyStateForTests();
  }
});

for (const status of [403, 429]) {
  test(`HTTP ${status} gateway rejection is reported as failed`, async () => {
    __resetMvcSubsidyStateForTests();
    const originalFetch = global.fetch;
    let fetchCalls = 0;
    global.fetch = async () => {
      fetchCalls += 1;
      return jsonResponse({ code: 1, message: `gateway ${status}` }, { ok: false, status });
    };
    try {
      const result = await requestMvcGasSubsidy({
        mvcAddress: `1Gateway${status}Address11111111111111111`,
        baseUrl: TEST_BASE,
      });
      assert.equal(result.status, 'failed');
      assert.equal(result.success, false);
      assert.equal(fetchCalls, 1);
      assert.match(result.error, new RegExp(`HTTP ${status}|gateway ${status}`));
    } finally {
      global.fetch = originalFetch;
      __resetMvcSubsidyStateForTests();
    }
  });
}

test('a timed-out subsidy request is reported as failed', async () => {
  __resetMvcSubsidyStateForTests();
  const originalFetch = global.fetch;
  // Deliberately ignores the abort signal: the service's own timeout must
  // still settle the call even when the transport never does.
  global.fetch = async () => await new Promise(() => {});
  try {
    const result = await requestMvcGasSubsidy({
      mvcAddress: '1TimeoutAddress11111111111111111111111',
      baseUrl: TEST_BASE,
      timeoutMs: 25,
    });
    assert.equal(result.status, 'failed');
    assert.equal(result.success, false);
    assert.match(result.error, /timed out|aborted/i);
  } finally {
    global.fetch = originalFetch;
    __resetMvcSubsidyStateForTests();
  }
});

test('a non-JSON 200 response is reported as failed rather than granted', async () => {
  __resetMvcSubsidyStateForTests();
  const originalFetch = global.fetch;
  global.fetch = async () => ({
    ok: true,
    status: 200,
    statusText: 'OK',
    json: async () => { throw new Error('Unexpected token'); },
    text: async () => '<html>maintenance</html>',
  });
  try {
    const result = await requestMvcGasSubsidy({
      mvcAddress: '1HtmlResponseAddress111111111111111111',
      baseUrl: TEST_BASE,
    });
    assert.equal(result.status, 'failed');
    assert.equal(result.success, false);
    assert.match(result.error, /invalid JSON|maintenance/i);
  } finally {
    global.fetch = originalFetch;
    __resetMvcSubsidyStateForTests();
  }
});

test('subsidy base follows IDBOTS_METASO_API_BASE and the feature switch disables requests', async () => {
  __resetMvcSubsidyStateForTests();
  const originalFetch = global.fetch;
  let requestedUrl = null;
  let fetchCalls = 0;
  global.fetch = async (url) => {
    fetchCalls += 1;
    requestedUrl = String(url);
    return jsonResponse({ code: 0, message: 'success' });
  };
  try {
    await withEnv({ IDBOTS_METASO_API_BASE: 'https://staging.example/assist-open-api/' }, async () => {
      assert.equal(
        resolveMvcGasSubsidyBaseUrl(),
        'https://staging.example/assist-open-api',
      );
      const result = await requestMvcGasSubsidy({
        mvcAddress: '1StagingBaseAddress11111111111111111111',
      });
      assert.equal(result.status, 'granted');
      assert.equal(requestedUrl, 'https://staging.example/assist-open-api/v1/assist/gas/mvc/address-init');
      assert.equal(fetchCalls, 1);
    });

    await withEnv({ IDBOTS_MVC_GAS_SUBSIDY_ENABLED: '0' }, async () => {
      const result = await requestMvcGasSubsidy({
        mvcAddress: '1DisabledSwitchAddress111111111111111',
        baseUrl: TEST_BASE,
      });
      assert.equal(result.status, 'failed');
      assert.equal(result.success, false);
      assert.match(result.error, /disabled/i);
      assert.equal(fetchCalls, 1, 'disabled switch must not send any request');
    });
  } finally {
    global.fetch = originalFetch;
    __resetMvcSubsidyStateForTests();
  }
});

test('subsidy base falls back to the desktop traffic.apiBase override', async () => {
  const traffic = require('../dist-electron/main/services/trafficAccountService.js');
  traffic.initTrafficAccountService({
    getStore: () => ({
      get: (key) => (key === 'traffic.apiBase' ? 'https://desktop.override/assist-open-api' : undefined),
    }),
    getMetabotStore: () => ({}),
    getUserIdentityStore: () => ({}),
  });
  try {
    await withEnv({ IDBOTS_METASO_API_BASE: undefined }, async () => {
      assert.equal(
        resolveMvcGasSubsidyBaseUrl(),
        'https://desktop.override/assist-open-api',
      );
    });
  } finally {
    traffic.resetTrafficAccountServiceForTests();
  }
});

test('request identity sends IDBots/<version>/<channel> UA and X-IDBots-Tenant for cloud tenants', async () => {
  __resetMvcSubsidyStateForTests();
  const originalFetch = global.fetch;
  let capturedHeaders = null;
  global.fetch = async (_url, options) => {
    capturedHeaders = options.headers;
    return jsonResponse({ code: 0, message: 'success' });
  };
  try {
    await withEnv({
      IDBOTS_APP_VERSION: '9.9.9',
      IDBOTS_CHANNEL: undefined,
      IDBOTS_SERVER_MODE: '1',
      IDBOTS_TENANT_ID: 't_cloudtenant0000000001',
    }, async () => {
      const result = await requestMvcGasSubsidy({
        mvcAddress: '1CloudTenantAddress111111111111111111',
        baseUrl: TEST_BASE,
      });
      assert.equal(result.status, 'granted');
      assert.equal(capturedHeaders['User-Agent'], 'IDBots/9.9.9/cloud');
      assert.equal(capturedHeaders['X-IDBots-Tenant'], 't_cloudtenant0000000001');
    });
  } finally {
    global.fetch = originalFetch;
    __resetMvcSubsidyStateForTests();
  }
});
