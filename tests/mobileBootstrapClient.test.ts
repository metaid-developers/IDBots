import assert from 'node:assert/strict';
import test from 'node:test';
import { createMobileMockBridge } from '../src/mobile/bridge/mockBridge.ts';
import { setAppBridge } from '../src/mobile/app/appBridge.ts';
import {
  consumeBootstrapChatPreload,
  resetBootstrapSnapshotForTests,
  startMobileBootstrapSnapshot,
} from '../src/mobile/app/services/bootstrapSnapshot.ts';
import { applyThemeMode, getThemeMode, loadSettings } from '../src/mobile/app/services/settings.ts';
import { fetchMetabotsState, resetMetabotsCacheForTests } from '../src/mobile/app/hooks/useMetabots.ts';
import { getCachedSkills, loadSkillsCached, resetSkillsCacheForTests } from '../src/mobile/app/hooks/useSkills.ts';
import { getMetabotRoster, setMetabotRoster } from '../src/mobile/app/metabotRosterStore.ts';
import { CoworkSessionController } from '../src/renderer/services/coworkSessionController.ts';
import { mobileI18n } from '../src/mobile/i18n.ts';

function setupEnv(t: test.TestContext) {
  const bridge = createMobileMockBridge({ systemLocale: 'en-US' });
  const prevWindow = (globalThis as { window?: unknown }).window;
  const prevDocument = (globalThis as { document?: unknown }).document;
  const storageMap = new Map<string, string>();
  (globalThis as { window?: unknown }).window = {
    electron: bridge.electron,
    location: { search: '' },
    localStorage: {
      getItem: (k: string) => storageMap.get(k) ?? null,
      setItem: (k: string, v: string) => { storageMap.set(k, v); },
    },
    matchMedia: () => ({ matches: false, addEventListener: () => undefined }),
  };
  (globalThis as { document?: unknown }).document = {
    documentElement: { classList: { toggle: () => undefined } },
  };
  setAppBridge({ electron: bridge.electron, connection: bridge.connection, mock: bridge.control });
  resetBootstrapSnapshotForTests();
  resetMetabotsCacheForTests();
  resetSkillsCacheForTests();
  setMetabotRoster([]);
  applyThemeMode('system');
  mobileI18n.setLanguage('en');

  t.after(() => {
    bridge.destroy();
    resetBootstrapSnapshotForTests();
    resetMetabotsCacheForTests();
    resetSkillsCacheForTests();
    setMetabotRoster([]);
    setAppBridge(null);
    if (prevWindow === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window?: unknown }).window = prevWindow;
    if (prevDocument === undefined) delete (globalThis as { document?: unknown }).document;
    else (globalThis as { document?: unknown }).document = prevDocument;
  });
  return { bridge, storageMap };
}

test('single-RTT bootstrap snapshot hydrates settings, metabots, skills, and chat controller without extra RPCs', async (t) => {
  const { bridge } = setupEnv(t);
  const api = bridge.electron;
  await api.store.set('app_config', { language: 'zh', theme: 'dark' });
  await api.cowork.createGreetingSession({
    title: 'Welcome',
    cwd: '/data/workspace',
    systemPrompt: '',
    fallbackGreeting: 'Hello from twin bot',
    metabotId: 1,
  });

  const counts = {
    snapshot: 0,
    storeGet: 0,
    metabotList: 0,
    skillsList: 0,
    listSessions: 0,
    getSession: 0,
    listPending: 0,
  };

  // Wrap each namespace in a fresh spy object so we observe client RPCs
  // without mutating mockBridge's internal handler objects.
  const spiedApi = {
    ...api,
    mobile: {
      ...api.mobile,
      getBootstrapSnapshot: async (opts?: Parameters<NonNullable<typeof api.mobile.getBootstrapSnapshot>>[0]) => {
        counts.snapshot += 1;
        return api.mobile.getBootstrapSnapshot!(opts);
      },
      listPendingPermissions: async () => {
        counts.listPending += 1;
        return api.mobile.listPendingPermissions();
      },
    },
    store: {
      ...api.store,
      get: async (key: string) => {
        counts.storeGet += 1;
        return api.store.get(key);
      },
    },
    metabot: {
      ...api.metabot,
      list: async () => {
        counts.metabotList += 1;
        return api.metabot.list();
      },
    },
    skills: {
      ...api.skills,
      list: async () => {
        counts.skillsList += 1;
        return api.skills.list();
      },
    },
    cowork: {
      ...api.cowork,
      listSessions: async () => {
        counts.listSessions += 1;
        return api.cowork.listSessions();
      },
      getSession: async (id: string, opts?: { messageLimit?: number }) => {
        counts.getSession += 1;
        return api.cowork.getSession(id, opts);
      },
    },
  } as typeof api;
  (globalThis as { window: { electron: unknown } }).window.electron = spiedApi;
  setAppBridge({ electron: spiedApi, connection: bridge.connection, mock: bridge.control });

  // Start the single cold-start snapshot, then run every cold-start consumer in parallel.
  const snapPromise = startMobileBootstrapSnapshot();
  await Promise.all([
    snapPromise,
    loadSettings(),
    fetchMetabotsState(),
    loadSkillsCached(),
  ]);

  const controller = new CoworkSessionController({ electron: spiedApi });
  t.after(() => controller.destroy());
  const twin = getMetabotRoster().find((b) => b.metabot_type === 'twin') ?? getMetabotRoster()[0];
  assert.ok(twin, 'roster must be hydrated from bootstrap snapshot');
  await controller.restore(twin.id, undefined, consumeBootstrapChatPreload() ?? undefined);

  assert.equal(counts.snapshot, 1, 'exactly one mobile:bootstrap:snapshot RPC fires');
  assert.equal(counts.storeGet, 0, 'settings and metabot catalog reuse snapshot appConfig');
  assert.equal(counts.metabotList, 0, 'metabots reuse snapshot');
  assert.equal(counts.skillsList, 0, 'skills reuse snapshot');
  assert.equal(counts.listSessions, 0, 'sessions list reuses snapshot');
  assert.equal(counts.getSession, 0, 'active session transcript reuses snapshot');
  assert.equal(counts.listPending, 0, 'pending permissions reuse snapshot');

  assert.equal(mobileI18n.getLanguage(), 'zh');
  assert.equal(getThemeMode(), 'dark');
  assert.ok(getCachedSkills().length > 0);
  assert.ok(controller.getSnapshot().currentSessionId, 'active session hydrated in 1 RTT');
  assert.ok(controller.getSnapshot().sessions.length > 0);
});

test('older nodes without mobile:bootstrap:snapshot fall back cleanly to individual RPCs', async (t) => {
  const { bridge } = setupEnv(t);
  const api = bridge.electron;
  await api.store.set('app_config', { language: 'en', theme: 'light' });

  let storeGets = 0;
  let metabotLists = 0;
  let skillsLists = 0;
  const origStoreGet = api.store.get;
  const origMetabotList = api.metabot.list;
  const origSkillsList = api.skills.list;

  api.mobile.getBootstrapSnapshot = async () => {
    const err = new Error('Channel not allowed') as Error & { code?: string };
    err.code = 'CHANNEL_NOT_ALLOWED';
    throw err;
  };
  api.store.get = async (key) => {
    storeGets += 1;
    return origStoreGet(key);
  };
  api.metabot.list = async () => {
    metabotLists += 1;
    return origMetabotList();
  };
  api.skills.list = async () => {
    skillsLists += 1;
    return origSkillsList();
  };

  await Promise.all([
    startMobileBootstrapSnapshot(),
    loadSettings(),
    fetchMetabotsState(),
    loadSkillsCached(),
  ]);

  assert.ok(storeGets >= 1, 'falls back to store.get');
  assert.equal(metabotLists, 1, 'falls back to metabot.list');
  assert.equal(skillsLists, 1, 'falls back to skills.list');
  assert.equal(getThemeMode(), 'light');
  assert.ok(getMetabotRoster().length > 0);
  assert.ok(getCachedSkills().length > 0);
});
