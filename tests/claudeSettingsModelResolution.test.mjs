import test from 'node:test';
import assert from 'node:assert/strict';

let claudeSettings;
try {
  claudeSettings = await import('../dist-electron/main/libs/claudeSettings.js');
} catch {
  claudeSettings = await import('../dist-electron/main/libs/claudeSettings.js');
}

const { resolveApiConfigForModel, resolveDshProviderRoute, setPersistedCoworkPreference, setStoreGetter } = claudeSettings;

function withAppConfig(appConfig, fn) {
  setStoreGetter(() => ({
    get(key) {
      return key === 'app_config' ? appConfig : null;
    },
  }));
  try {
    return fn();
  } finally {
    setStoreGetter(() => null);
  }
}

test('DeepSeek provider key resolves to the DeepSeek Flash automation model', () => {
  // e85eefe9 synced the automation model to the official rename: V4.1 Flash
  // is 'deepseek-flash' (renamed from deepseek-v4-flash). The provider
  // catalog below carries the current official ids.
  const result = withAppConfig({
    model: {
      defaultModel: 'deepseek-v4-pro',
      availableModels: [],
    },
    providers: {
      deepseek: {
        enabled: true,
        apiKey: 'sk-test',
        baseUrl: 'https://api.deepseek.com/anthropic',
        apiFormat: 'anthropic',
        models: [
          { id: 'deepseek-flash' },
          { id: 'deepseek-v4-pro' },
        ],
      },
    },
  }, () => resolveApiConfigForModel('deepseek'));

  assert.equal(result.error, undefined);
  assert.equal(result.config?.model, 'deepseek-flash');
});

test('non-DeepSeek provider key keeps existing provider-default resolution', () => {
  const result = withAppConfig({
    model: {
      defaultModel: 'qwen3-coder-plus',
      availableModels: [],
    },
    providers: {
      qwen: {
        enabled: true,
        apiKey: 'sk-test',
        baseUrl: 'https://dashscope.aliyuncs.com/apps/anthropic',
        apiFormat: 'anthropic',
        models: [
          { id: 'qwen3.5-plus' },
          { id: 'qwen3-coder-plus' },
        ],
      },
    },
  }, () => resolveApiConfigForModel('qwen'));

  assert.equal(result.error, undefined);
  assert.equal(result.config?.model, 'qwen3-coder-plus');
});

test('ANY enabled provider key resolves to that provider first/default model (opencode)', () => {
  const providers = {
    opencode: {
      enabled: true,
      apiKey: 'sk-test',
      baseUrl: 'https://opencode.example.com/anthropic',
      apiFormat: 'anthropic',
      models: [{ id: 'oc-flash' }, { id: 'oc-pro' }],
    },
  };

  // Global default not offered by the provider -> the provider's FIRST model.
  const firstModel = withAppConfig({
    model: { defaultModel: 'elsewhere-model', availableModels: [] },
    providers,
  }, () => resolveApiConfigForModel('opencode'));
  assert.equal(firstModel.error, undefined);
  assert.equal(firstModel.config?.provider, 'opencode');
  assert.equal(firstModel.config?.model, 'oc-flash');

  // Global default offered by the provider -> the default model wins
  // (same Fallback-1 rule the startup migration uses).
  const defaultModel = withAppConfig({
    model: { defaultModel: 'oc-pro', availableModels: [] },
    providers,
  }, () => resolveApiConfigForModel('opencode'));
  assert.equal(defaultModel.error, undefined);
  assert.equal(defaultModel.config?.model, 'oc-pro');
});

test('unresolvable override falls back to the default route with a warning (never dead-ends)', () => {
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (message) => warnings.push(String(message));
  try {
    const result = withAppConfig({
      model: { defaultModel: 'm-default', availableModels: [] },
      providers: {
        deepseek: {
          enabled: true,
          apiKey: 'sk-test',
          baseUrl: 'https://api.deepseek.com/anthropic',
          apiFormat: 'anthropic',
          models: [{ id: 'm-default' }],
        },
      },
    }, () => resolveApiConfigForModel('removed-model-id'));

    assert.equal(result.error, undefined, 'must not fail the turn');
    assert.equal(result.config?.model, 'm-default', 'falls back to the global default route');
    assert.equal(result.config?.provider, 'deepseek');
    assert.ok(
      warnings.some((m) => m.includes("[llm-brain] unresolvable llm_id 'removed-model-id', using default route")),
      `warning missing: ${JSON.stringify(warnings)}`,
    );
  } finally {
    console.warn = originalWarn;
  }
});

test('unresolvable paid brain does not last-resort onto the free-quota relay', () => {
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (message) => warnings.push(String(message));
  try {
    const result = withAppConfig({
      model: { defaultModel: 'deepseek-chat', defaultProvider: 'metaid-free', availableModels: [] },
      providers: {
        'metaid-free': {
          enabled: true,
          apiKey: 'mrk-free',
          baseUrl: 'https://relay.example/v1',
          apiFormat: 'openai',
          models: [{ id: 'deepseek-chat' }],
        },
        deepseek: {
          enabled: false,
          apiKey: 'sk-test',
          baseUrl: 'https://api.deepseek.com/anthropic',
          apiFormat: 'responses',
          models: [{ id: 'deepseek-v4-pro' }, { id: 'deepseek-v4-flash' }],
        },
      },
    }, () => resolveApiConfigForModel('deepseek-v4-pro', 'local', null, 'deepseek'));

    assert.equal(result.config, null, 'must not rewrite a DeepSeek brain onto IDBots-Free');
    assert.match(result.error ?? '', /No enabled provider found/);
    assert.ok(
      warnings.some((m) => m.includes('refusing to substitute the free-quota relay')),
      `refuse warning missing: ${JSON.stringify(warnings)}`,
    );
  } finally {
    console.warn = originalWarn;
  }
});

test('fallback flash still resolves to an enabled paid provider when DeepSeek is disabled', () => {
  const { resolveDshProviderRoute } = claudeSettings;
  const route = withAppConfig({
    model: { defaultModel: 'deepseek-chat', defaultProvider: 'metaid-free', availableModels: [] },
    providers: {
      'metaid-free': {
        enabled: true,
        apiKey: 'mrk-free',
        baseUrl: 'https://relay.example/v1',
        apiFormat: 'openai',
        models: [{ id: 'deepseek-chat' }],
      },
      deepseek: {
        enabled: false,
        apiKey: 'sk-test',
        baseUrl: 'https://api.deepseek.com',
        apiFormat: 'responses',
        models: [{ id: 'deepseek-v4-pro' }, { id: 'deepseek-v4-flash' }],
      },
      opencode: {
        enabled: true,
        apiKey: 'sk-oc',
        baseUrl: 'https://opencode.ai/zen/go/v1',
        apiFormat: 'responses',
        models: [{ id: 'deepseek-v4-flash' }],
      },
    },
  }, () => resolveDshProviderRoute('deepseek-v4-flash', 'deepseek'));

  assert.ok(route, 'flash must resolve via another enabled provider, not fail closed');
  assert.equal(route.provider, 'opencode');
  assert.equal(route.model, 'deepseek-v4-flash');
});

test('unresolvable override with no enabled providers still errors', () => {
  const result = withAppConfig({
    model: { defaultModel: 'm-default', availableModels: [] },
    providers: {
      deepseek: {
        enabled: false,
        apiKey: 'sk-test',
        baseUrl: 'https://api.deepseek.com/anthropic',
        apiFormat: 'anthropic',
        models: [{ id: 'm-default' }],
      },
    },
  }, () => resolveApiConfigForModel('removed-model-id'));

  assert.equal(result.config, null);
  assert.match(result.error ?? '', /No enabled provider found/);
});

test('resolveDshProviderRoute falls back to the default route and names the bot in the warning', () => {
  const { resolveDshProviderRoute } = claudeSettings;
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (message) => warnings.push(String(message));
  try {
    const route = withAppConfig({
      model: { defaultModel: 'm-default', availableModels: [] },
      providers: {
        deepseek: {
          enabled: true,
          apiKey: 'sk-test',
          baseUrl: 'https://api.deepseek.com/anthropic',
          apiFormat: 'anthropic',
          models: [{ id: 'm-default' }],
        },
      },
    }, () => resolveDshProviderRoute('opencode-gone', null, { botId: 7, botName: 'Lucy' }));

    assert.ok(route, 'DSH route must resolve (never null-without-fallback)');
    assert.equal(route.model, 'm-default');
    assert.equal(route.provider, 'deepseek');
    assert.ok(
      warnings.some((m) => m.includes("[llm-brain] bot 7 (Lucy): unresolvable llm_id 'opencode-gone', using default route")),
      `bot-named warning missing: ${JSON.stringify(warnings)}`,
    );
  } finally {
    console.warn = originalWarn;
  }
});

test('resolveDshProviderRoute still returns null when no enabled provider exists', () => {
  const { resolveDshProviderRoute } = claudeSettings;
  const route = withAppConfig({
    model: { defaultModel: 'm-default', availableModels: [] },
    providers: {
      deepseek: {
        enabled: false,
        apiKey: 'sk-test',
        baseUrl: 'https://api.deepseek.com/anthropic',
        apiFormat: 'anthropic',
        models: [{ id: 'm-default' }],
      },
    },
  }, () => resolveDshProviderRoute('opencode-gone'));
  assert.equal(route, null);
});

test('model id with provider hint resolves to the hinted provider on id collision', () => {
  const config = {
    model: { defaultModel: 'm1', availableModels: [] },
    providers: {
      'custom-relay': {
        enabled: true,
        apiKey: 'rk-test',
        baseUrl: 'https://relay.example.com/anthropic',
        apiFormat: 'anthropic',
        models: [{ id: 'deepseek-v4-pro' }],
      },
      deepseek: {
        enabled: true,
        apiKey: 'sk-test',
        baseUrl: 'https://api.deepseek.com/anthropic',
        apiFormat: 'anthropic',
        models: [{ id: 'deepseek-v4-pro' }],
      },
    },
  };

  // Without a hint, config order wins (custom-relay is declared first).
  const byOrder = withAppConfig(config, () => resolveApiConfigForModel('deepseek-v4-pro'));
  assert.equal(byOrder.config?.provider, 'custom-relay');

  // The stored brain provider hint overrides config order.
  const byHint = withAppConfig(config, () =>
    resolveApiConfigForModel('deepseek-v4-pro', 'local', null, 'deepseek'));
  assert.equal(byHint.config?.provider, 'deepseek');
  assert.equal(byHint.config?.model, 'deepseek-v4-pro');

  // A stale hint (provider removed) falls back to the config-order scan.
  const staleHint = withAppConfig(config, () =>
    resolveApiConfigForModel('deepseek-v4-pro', 'local', null, 'gone'));
  assert.equal(staleHint.config?.provider, 'custom-relay');
});

test('DSH refuses an ambiguous model id when the bot has no provider hint', () => {
  const config = {
    model: { defaultModel: 'm1', availableModels: [] },
    providers: {
      'z-ai': {
        enabled: true,
        apiKey: 'z-test',
        baseUrl: 'https://z.example/v1',
        apiFormat: 'openai',
        models: [{ id: 'glm-5.3-flash' }],
      },
      relay: {
        enabled: true,
        apiKey: 'r-test',
        baseUrl: 'https://relay.example/v1',
        apiFormat: 'openai',
        models: [{ id: 'glm-5.3-flash' }],
      },
    },
  };
  assert.throws(() => withAppConfig(config, () => resolveDshProviderRoute(
    'glm-5.3-flash', null, { botId: 7, requireProviderDisambiguation: true },
  )), /provider selection is required/);
  assert.throws(() => withAppConfig(config, () => resolveDshProviderRoute(
    'glm-5.3-flash', 'removed-provider', { botId: 7, requireProviderDisambiguation: true },
  )), /provider selection is required/);
  const explicit = withAppConfig(config, () => resolveDshProviderRoute(
    'glm-5.3-flash', 'relay', { botId: 7, requireProviderDisambiguation: true },
  ));
  assert.equal(explicit.provider, 'relay');
});

test('OpenCode vs DeepSeek colliding model id uses the provider hint', () => {
  const config = {
    model: { defaultModel: 'deepseek-v4-flash', availableModels: [] },
    providers: {
      deepseek: {
        enabled: true,
        apiKey: 'sk-test',
        baseUrl: 'https://api.deepseek.com/anthropic',
        apiFormat: 'anthropic',
        models: [{ id: 'deepseek-v4-flash' }],
      },
      opencode: {
        enabled: true,
        apiKey: 'sk-oc',
        baseUrl: 'https://opencode.ai/zen/go/v1',
        apiFormat: 'anthropic',
        models: [{ id: 'deepseek-v4-flash' }],
      },
    },
  };

  const byOrder = withAppConfig(config, () => resolveApiConfigForModel('deepseek-v4-flash'));
  assert.equal(byOrder.config?.provider, 'deepseek');

  const byHint = withAppConfig(config, () =>
    resolveApiConfigForModel('deepseek-v4-flash', 'local', null, 'opencode'));
  assert.equal(byHint.config?.provider, 'opencode');
  assert.equal(byHint.config?.model, 'deepseek-v4-flash');
});

test('getPersistedCoworkEffortLevel converts legacy five-step values onto the four-step ladder', () => {
  const { getPersistedCoworkEffortLevel } = claudeSettings;
  const read = (coworkEffortLevel) =>
    withAppConfig({ coworkEffortLevel }, () => getPersistedCoworkEffortLevel());

  assert.equal(read('low'), 'low', 'canonical low passes through (light thinking, NOT thinking off)');
  assert.equal(read('medium'), 'low', 'legacy 标准(medium) maps to low');
  assert.equal(read('high'), 'high');
  assert.equal(read('max'), 'max');
  assert.equal(read('off'), 'off');
  assert.equal(read(null), null);
  assert.equal(read(undefined), null);
  assert.equal(read('turbo'), null);
});

test('resolveModelOptions normalizes legacy reasoningEffort defaults', () => {
  const { resolveModelOptions } = claudeSettings;
  const config = {
    model: { defaultModel: 'm1', availableModels: [] },
    providers: {
      deepseek: {
        enabled: true,
        apiKey: 'sk-test',
        baseUrl: 'https://api.deepseek.com',
        apiFormat: 'anthropic',
        models: [
          { id: 'm1', options: { reasoningEffort: 'medium', thinking: { type: 'enabled' } } },
        ],
      },
    },
  };
  const options = withAppConfig(config, () => resolveModelOptions('m1'));
  assert.equal(options?.reasoningEffort, 'low', 'legacy medium default becomes low');
  assert.deepEqual(options?.thinking, { type: 'enabled' });
});

test('proxy-routed resolution pins the session upstream and scopes the base URL', async () => {
  // One-shot cognitive callers (dreams, memory hygiene, summaries) share the
  // proxy's singleton upstream unless they pin a session key — a concurrent
  // configure then forwards their request to the WRONG provider (the
  // 2026-09-03 deep-consolidation "you passed glm-5.3-flash" 400). With a
  // session key the returned baseURL must carry the /s/<key> route so
  // handleRequest resolves the per-session entry, not the singleton.
  let proxy;
  try {
    proxy = await import('../dist-electron/main/libs/coworkOpenAICompatProxy.js');
  } catch {
    proxy = await import('../dist-electron/main/libs/coworkOpenAICompatProxy.js');
  }
  const {
    startCoworkOpenAICompatProxy,
    stopCoworkOpenAICompatProxy,
    getCoworkOpenAICompatProxyBaseURL,
    getUpstreamForSession,
    clearCoworkSessionUpstream,
  } = proxy;

  await startCoworkOpenAICompatProxy();
  try {
    const appConfig = {
      model: { defaultModel: 'deepseek-v4-flash', availableModels: [] },
      providers: {
        deepseek: {
          enabled: true,
          apiKey: 'sk-test',
          baseUrl: 'https://api.deepseek.com',
          apiFormat: 'openai',
          models: [{ id: 'deepseek-v4-flash' }],
        },
      },
    };

    const unscoped = withAppConfig(appConfig, () => resolveApiConfigForModel('deepseek-v4-flash', 'local'));
    assert.equal(unscoped.error, undefined);
    const proxyBase = getCoworkOpenAICompatProxyBaseURL('local');
    assert.ok(proxyBase, 'proxy base URL available while running');
    assert.equal(unscoped.config?.baseURL, proxyBase, 'no session key keeps the legacy unscoped route');

    const scoped = withAppConfig(appConfig, () =>
      resolveApiConfigForModel('deepseek-v4-flash', 'local', 'oneshot-test-pin'));
    assert.equal(scoped.error, undefined);
    assert.equal(scoped.config?.baseURL, `${proxyBase}/s/oneshot-test-pin`);
    const pinned = getUpstreamForSession('oneshot-test-pin');
    assert.equal(pinned?.model, 'deepseek-v4-flash');
    assert.equal(pinned?.baseURL, 'https://api.deepseek.com');
    clearCoworkSessionUpstream('oneshot-test-pin');
  } finally {
    await stopCoworkOpenAICompatProxy();
  }
});

test('setPersistedCoworkPreference refuses to write when app_config is unreadable', () => {
  // The 2026-10-16 missing-models incident class: sqliteStore.get returns
  // undefined when the stored JSON fails to parse, and the old `?? {}` shape
  // then persisted a preference-only object — every provider credential
  // replaced, providers reset to defaults on the next load. With an
  // unreadable config the write must be skipped; with a healthy config the
  // FULL object goes back with the preference applied.
  const writes = [];
  const useStore = (appConfig) => {
    setStoreGetter(() => ({
      get: (key) => (key === 'app_config' ? appConfig : null),
      set: (key, value) => writes.push({ key, value }),
    }));
  };
  try {
    useStore(undefined);
    setPersistedCoworkPreference({ effortLevel: 'max' });
    assert.equal(writes.length, 0, 'no write may reach the store while app_config is unreadable');

    const config = { providers: { deepseek: { enabled: true, apiKey: 'sk-keep' } } };
    useStore(config);
    setPersistedCoworkPreference({ effortLevel: 'max' });
    assert.equal(writes.length, 1);
    assert.equal(writes[0].key, 'app_config');
    assert.equal(writes[0].value.providers.deepseek.apiKey, 'sk-keep', 'the full config is written back, credentials intact');
    assert.equal(writes[0].value.coworkEffortLevel, 'max');
  } finally {
    setStoreGetter(() => null);
  }
});

// ---------------------------------------------------------------------------
// 官方链路默认化 (owner ruling 2026-12-15「全开」, re-verified on kernel
// 0.3.0-rc.2): DeepSeek flash-family picks default onto the OFFICIAL
// api.deepseek.com native-adapter route. The relay catalogs rename the same
// SKU ('deepseek-4.1-flash' since 2026-10-16), so the exact-id matcher never
// sees the official row's 'deepseek-flash' entry and the official profile
// sat idle — the reroute matches the SKU family instead of one id spelling.

const officialDefaultConfig = {
  model: { defaultModel: 'glm-5.3-flash', availableModels: [] },
  providers: {
    // Mirrors this machine's live shape: the idbots relay FIRST in config
    // order, cataloging the relay rename of the flash SKU.
    idbots: {
      enabled: true,
      apiKey: 'relay-key',
      baseUrl: 'https://www.metaso.network/assist-open-api/v2/assist/llm/v1',
      apiFormat: 'openai',
      models: [{ id: 'deepseek-4.1-flash' }, { id: 'glm-5.3-flash' }],
    },
    // The official DeepSeek row (the 2026-10-25 settings entry).
    'deepseek-official': {
      enabled: true,
      apiKey: 'sk-official',
      baseUrl: 'https://api.deepseek.com',
      apiFormat: 'anthropic',
      models: [{ id: 'deepseek-flash' }, { id: 'deepseek-v4-pro' }],
    },
  },
};

test('flash-family pick defaults onto the official native route (relay rename matched)', () => {
  const route = withAppConfig(officialDefaultConfig, () => resolveDshProviderRoute('deepseek-4.1-flash'));
  assert.equal(route?.provider, 'deepseek-official');
  assert.equal(route?.baseUrl, 'https://api.deepseek.com');
  assert.equal(route?.apiKey, 'sk-official');
  // The model id comes from the OFFICIAL row's catalog (the id the native
  // adapter + Messages wire expect), not the relay spelling.
  assert.equal(route?.model, 'deepseek-flash');
  assert.equal(route?.apiFormat, 'anthropic');
});

test('bare official catalog id reroutes the same way', () => {
  const route = withAppConfig(officialDefaultConfig, () => resolveDshProviderRoute('deepseek-flash'));
  assert.equal(route?.provider, 'deepseek-official');
  assert.equal(route?.model, 'deepseek-flash');
});

test('vendor-prefixed relay spelling matches the flash family too', () => {
  const route = withAppConfig(officialDefaultConfig, () => resolveDshProviderRoute('deepseek/deepseek-v4.1-flash'));
  assert.equal(route?.provider, 'deepseek-official');
});

test('app_config.deepseekOfficialDefault=false restores the previous routing verbatim', () => {
  const optedOut = { ...officialDefaultConfig, deepseekOfficialDefault: false };
  const route = withAppConfig(optedOut, () => resolveDshProviderRoute('deepseek-4.1-flash'));
  // Config-order scan: idbots relay first.
  assert.equal(route?.provider, 'idbots');
  assert.equal(route?.model, 'deepseek-4.1-flash');
});

test('flash-family reroute degrades to the previous resolution when no usable official row exists', () => {
  const cases = [
    // Missing row entirely.
    { ...officialDefaultConfig, providers: { idbots: officialDefaultConfig.providers.idbots } },
    // Disabled row.
    {
      ...officialDefaultConfig,
      providers: { ...officialDefaultConfig.providers, 'deepseek-official': { ...officialDefaultConfig.providers['deepseek-official'], enabled: false } },
    },
    // Keyless row (the native adapter would 401 every request).
    {
      ...officialDefaultConfig,
      providers: { ...officialDefaultConfig.providers, 'deepseek-official': { ...officialDefaultConfig.providers['deepseek-official'], apiKey: '' } },
    },
    // Custom base URL: NOT the official endpoint — rerouting would leave the
    // Messages dialect pointed at a foreign relay (HTTP 400 without a DeepSeek
    // error body).
    {
      ...officialDefaultConfig,
      providers: { ...officialDefaultConfig.providers, 'deepseek-official': { ...officialDefaultConfig.providers['deepseek-official'], baseUrl: 'https://relay.example.com/anthropic' } },
    },
    // Official host but no flash-family model cataloged.
    {
      ...officialDefaultConfig,
      providers: { ...officialDefaultConfig.providers, 'deepseek-official': { ...officialDefaultConfig.providers['deepseek-official'], models: [{ id: 'deepseek-v4-pro' }] } },
    },
  ];
  for (const config of cases) {
    const route = withAppConfig(config, () => resolveDshProviderRoute('deepseek-4.1-flash'));
    assert.equal(route?.provider, 'idbots', `expected relay fallback for ${JSON.stringify(config.providers['deepseek-official'] ?? null)}`);
  }
});

test('non-flash picks skip the official reroute entirely', () => {
  const route = withAppConfig(officialDefaultConfig, () => resolveDshProviderRoute('glm-5.3-flash'));
  assert.equal(route?.provider, 'idbots');
  assert.equal(route?.model, 'glm-5.3-flash');
});

test('legacy relay wire id deepseek-chat is NOT rerouted (a different pick the owner made)', () => {
  const withLegacy = {
    ...officialDefaultConfig,
    providers: {
      ...officialDefaultConfig.providers,
      idbots: { ...officialDefaultConfig.providers.idbots, models: [{ id: 'deepseek-chat' }, { id: 'glm-5.3-flash' }] },
    },
  };
  const route = withAppConfig(withLegacy, () => resolveDshProviderRoute('deepseek-chat'));
  assert.equal(route?.provider, 'idbots');
});

test('isDeepseekFlashFamilyModelId vocabulary', () => {
  const { isDeepseekFlashFamilyModelId } = claudeSettings;
  assert.equal(isDeepseekFlashFamilyModelId('deepseek-flash'), true);
  assert.equal(isDeepseekFlashFamilyModelId('deepseek-flash-1214'), true);
  assert.equal(isDeepseekFlashFamilyModelId('deepseek-4.1-flash'), true);
  assert.equal(isDeepseekFlashFamilyModelId('deepseek-v4.1-flash'), true);
  assert.equal(isDeepseekFlashFamilyModelId('DeepSeek/DeepSeek-Flash'), true);
  assert.equal(isDeepseekFlashFamilyModelId(' deepseek-4.1-flash '), true);
  // Exclusions: the legacy relay wire id and the pre-rename v4 line.
  assert.equal(isDeepseekFlashFamilyModelId('deepseek-chat'), false);
  assert.equal(isDeepseekFlashFamilyModelId('deepseek-v4-flash'), false);
  assert.equal(isDeepseekFlashFamilyModelId('deepseek-v4-pro'), false);
  assert.equal(isDeepseekFlashFamilyModelId('deepseek-reasoner'), false);
  assert.equal(isDeepseekFlashFamilyModelId('glm-5.3-flash'), false);
  assert.equal(isDeepseekFlashFamilyModelId(''), false);
  assert.equal(isDeepseekFlashFamilyModelId(null), false);
  assert.equal(isDeepseekFlashFamilyModelId(undefined), false);
});

test('getPersistedDeepseekOfficialDefault reads enabled unless explicitly opted out', () => {
  const { getPersistedDeepseekOfficialDefault } = claudeSettings;
  assert.equal(withAppConfig(officialDefaultConfig, () => getPersistedDeepseekOfficialDefault()), true);
  assert.equal(withAppConfig({ ...officialDefaultConfig, deepseekOfficialDefault: false }, () => getPersistedDeepseekOfficialDefault()), false);
  assert.equal(withAppConfig({ ...officialDefaultConfig, deepseekOfficialDefault: true }, () => getPersistedDeepseekOfficialDefault()), true);
  // Absent field and missing store both read enabled (the ruling default).
  assert.equal(withAppConfig({ providers: {} }, () => getPersistedDeepseekOfficialDefault()), true);
});
