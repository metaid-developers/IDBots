import test from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import path from 'node:path';
import { resolveMetaAppUrl } from '../src/main/services/metaAppOpenService';

function loadRunner() {
  const loader = Module as any;
  const original = loader._load;
  loader._load = function (request: string, ...args: unknown[]) {
    if (request === 'electron') {
      return { app: { isPackaged: false, getAppPath: process.cwd, getPath: process.cwd } };
    }
    return original.call(this, request, ...args);
  };
  try {
    return Module.createRequire(import.meta.url)('../src/main/libs/coworkRunner.ts').CoworkRunner;
  } finally {
    loader._load = original;
  }
}

const CoworkRunner = loadRunner();
const scope = { sessionId: 'chat-one', metabotId: 7 };
const spoof = { actorId: 'bot-99', actor_id: 'bot-99', sessionId: 'studio', role: 'stage',
  workbench: { sessionId: 'chat-two', metabotId: 99 } };

function fixture() {
  const session = { id: scope.sessionId, sessionType: 'standard', metabotId: 7, permissionMode: 'bypassPermissions',
    messages: [{ type: 'user', content: 'Open metatask-viz' }] };
  const bot = { id: 7, enabled: true, metabot_type: 'worker' };
  const origin = { sourceChannel: 'cowork_ui' };
  const store = {
    getSession: () => session,
    getSessionWithoutMessages: () => session,
    getConversationSourceContextBySession: () => origin,
    getMemoryBackend: () => ({ getEffectiveMemoryPolicyForSession: () => ({ memoryEnabled: false }) }),
  };
  const calls: any[] = [];
  const tab = { id: 12, isActive: true, uri: 'metaid://alice', title: 'Alice' };
  const host = {
    async execute(command: any) {
      calls.push(command);
      return { action: command.action, tabs: [tab], activeTab: tab };
    },
    async openUri(input: any) { calls.push({ global: true, ...input }); },
    async screenshot(input: any) {
      calls.push(input);
      return { data: 'data', mimeType: 'image/png', width: 1, height: 1 };
    },
    async act(input: any) { calls.push(input); return { text: 'sample' }; },
    isBackgroundSession: () => true,
    projectReport: assert.fail,
    forkMetaApp: assert.fail,
    publishMetaApp: assert.fail,
  };
  const runner = new CoworkRunner(store, {
    localTurnStallTimeoutMs: 0,
    controlBotBrowser: host,
    openMetaApp: async () => { calls.push('external'); return { success: true }; },
    resolveMetaAppUrl: (input: { appId: string; targetPath?: string; workbenchPreview?: boolean }) =>
      resolveMetaAppUrl({
        ...input,
        manager: { listMetaApps: () => [{
          id: 'metatask-viz', name: 'Tasks', entry: '/metatask-viz/index.html',
          appRoot: path.resolve('METAAPPs/metatask-viz'),
        }] },
        ensureServerReady: async () => { calls.push('server'); return { baseUrl: 'http://127.0.0.1:4040' }; },
      }),
    getMetabotById: (id: number) => id === bot.id ? bot : null,
  });
  const active = { autoApprove: false, permissionMode: session.permissionMode };
  runner.activeSessions.set(session.id, active);
  const tools = () => Object.fromEntries(runner.buildDshHostTools(session.id)
    .filter((item: any) => /browser|metaapp/.test(item.name))
    .map((item: any) => [item.name, item]));
  return { calls, tools, active, session, origin, bot, host, runner };
}

test('the actual DSH catalog scopes every browser_open action and ignores actor and session overrides', async () => {
  const { tools, calls } = fixture();
  const open = tools().browser_open;
  assert.equal(open.parameters.properties.actor_id, undefined);
  for (const action of ['open', 'open_tab', 'list_tabs', 'get_active_tab', 'switch_tab', 'close_tab']) {
    const result = await open.execute({ action, target: 'alice.eth', tab_id: 12, ...spoof });
    assert.equal(result.isError, undefined);
  }
  assert.deepEqual(calls, [
    { action: 'navigate-tab', uri: 'metaid://alice.eth', activate: true, workbench: scope },
    { action: 'open-tab', uri: 'metaid://alice.eth', dedupe: false, workbench: scope },
    { action: 'get-tabs', background: true, workbench: scope },
    { action: 'get-active-tab', background: true, workbench: scope },
    { action: 'switch-tab', tabId: 12, workbench: scope },
    { action: 'close-tab', tabId: 12, workbench: scope },
  ]);
});

test('workbench tabs, local previews and page reads do not consult Studio or expose publication', async () => {
  const { tools, calls } = fixture();
  const catalog = tools();
  assert.equal(catalog.bot_browser_publish_app, undefined);
  assert.equal(catalog.bot_browser_fork_current_app, undefined);
  const preview = catalog.bot_browser_preview_local;
  assert.equal(preview.parameters.properties.projection, undefined);
  const file = path.resolve('AGENTS.md');
  assert.equal((await preview.execute({ path: file, projection: true })).isError, true);
  assert.equal(calls.length, 0);
  assert.equal((await preview.execute({ path: file, ...spoof })).isError, undefined);
  assert.equal((await preview.execute({ path: process.cwd(), newTab: true })).isError, undefined);
  assert.match(calls[0].uri, /^preview-file:\/\/localhost.*AGENTS\.md$/);
  assert.match(calls[1].uri, /^preview-metaapp:\/\/localhost/);
  await catalog.bot_browser_open_uri.execute({ uri: 'metaid://bob', ...spoof });
  for (const action of ['list', 'open', 'close', 'switch']) {
    await catalog.bot_browser_tabs.execute({ action, uri: 'metaid://alice', tabId: 12, ...spoof });
  }
  await catalog.bot_browser_read_page.execute(spoof);
  assert.deepEqual(calls.map(c => c.action), ['navigate-tab', 'open-tab', 'navigate-tab', 'get-tabs',
    'open-tab', 'close-tab', 'switch-tab', 'get-content', 'get-tab-info']);
  for (const command of calls) {
    assert.deepEqual(command.workbench, scope);
    assert.equal(command.role, undefined);
    assert.equal(command.sessionId, undefined);
    assert.equal(command.actorId, undefined);
  }
});

test('screenshots and actions retain their owner and capture only the requested active tab', async () => {
  const { tools, calls } = fixture();
  const catalog = tools();
  for (const args of [{}, { tabId: 12 }, { uri: 'metaid://alice' }, { uri: 'metaid://alice', newTab: true }]) {
    const shot = await catalog.bot_browser_screenshot.execute({ ...args, ...spoof, waitMs: 0 });
    assert.equal(shot.content[0].type, 'image');
    assert.deepEqual(calls.at(-1).workbench, scope);
    assert.equal(calls.at(-1).tabId, 12);
  }
  const badShot = await catalog.bot_browser_screenshot.execute({ tabId: 13, waitMs: 0 });
  assert.equal(badShot.isError, true);
  await catalog.bot_browser_act.execute({ action: 'read', ...spoof });
  assert.deepEqual(calls.map(c => c.action ?? 'capture'), ['get-active-tab', 'capture', 'switch-tab', 'capture',
    'navigate-tab', 'capture', 'open-tab', 'capture', 'switch-tab', 'read']);
  for (const call of calls) assert.deepEqual(call.workbench, scope);
});

test('an unavailable session returns an error without broadcasting or redirecting to Studio', async () => {
  const { tools, host, calls } = fixture();
  host.execute = async () => { throw new Error('unmounted'); };
  const result = await tools().browser_open.execute({ target: 'alice.eth' });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /unmounted/);
  assert.doesNotMatch(result.content[0].text, /switch to Bot Browser mode/);
  assert.deepEqual(calls, []);
});

test('same Twin uses direct BotWorks tools and leaves the Studio projector and identity picker separate', async () => {
  const { session, bot, calls, tools, runner } = fixture();
  bot.metabot_type = 'twin';
  const local = tools();
  assert.ok(local.bot_browser_preview_local);
  assert.equal(local.bot_browser_preview_local.parameters.properties.projection, undefined);
  assert.equal(local.browser_open.parameters.properties.actor_id, undefined);
  assert.equal(local.bot_browser_publish_app, undefined);
  assert.equal((await local.bot_browser_preview_local.execute({ path: path.resolve('AGENTS.md'), ...spoof })).isError, undefined);
  assert.equal((await local.browser_open.execute({ target: 'alice.eth', ...spoof })).isError, undefined);
  await local.bot_browser_screenshot.execute({ waitMs: 0 });
  await local.bot_browser_act.execute({ action: 'read' });
  assert.deepEqual(calls.map(c => c.action ?? 'capture'), ['navigate-tab', 'navigate-tab', 'get-active-tab', 'capture', 'read']);
  for (const call of calls) {
    assert.deepEqual(call.workbench, scope);
    assert.equal(call.global, undefined);
    assert.equal(call.sessionId, undefined);
  }
  const localRole = runner.buildTwinOrchestrationPrompt(session.id);
  assert.match(localRole, /BotWorks/);
  assert.match(localRole, /bot_browser_preview_local/);
  assert.match(localRole, /Do not disclose private owner memory/);
  assert.match(localRole, /Do not broaden authority for payments/);
  assert.doesNotMatch(localRole, /right projector|Do not personally perform specialist/);
  bot.enabled = false;
  assert.equal((await local.browser_open.execute({ target:'alice.eth' })).isError, true);
  assert.equal(calls.length, 5);
  bot.enabled = true;
  session.sessionType = 'browser';
  const studio = tools();
  assert.ok(studio.bot_browser_preview_local.parameters.properties.projection);
  assert.ok(studio.browser_open.parameters.properties.actor_id);
  assert.match(runner.buildTwinOrchestrationPrompt(session.id), /right projector/);
});

test('worker tools follow the stored binding and exclude automated, hidden, IM and special sessions', () => {
  const { session, origin, active, bot, tools } = fixture();
  const excluded = () => assert.equal(tools().bot_browser_preview_local, undefined);
  for (const patch of [{ sessionType: 'a2a' }, { sessionType: 'group_task' }, { sessionType: 'longterm' },
    { autoOrigin: 'schedule' }, { hiddenFromSessionList: true }, { peerGlobalMetaId: 'remote' }, { imChannel: 'im:qq:direct' },
    { metabotId: 0 }, { metabotId: 9 }, { assistantMode: true }]) {
    const initial = { ...session };
    Object.assign(session, patch);
    excluded();
    for (const key of Object.keys(patch)) Reflect.deleteProperty(session, key);
    Object.assign(session, initial);
  }
  active.autoApprove = true;
  excluded();
  active.autoApprove = false;
  origin.sourceChannel = 'metaweb_order';
  excluded();
  origin.sourceChannel = 'cowork_ui';
  bot.enabled = false;
  excluded();
  bot.enabled = true;
  for (const type of ['unknown', 'welcome']) {
    bot.metabot_type = type;
    excluded();
  }
  session.sessionType = 'browser';
  const studio = tools();
  assert.ok(studio.bot_browser_preview_local.parameters.properties.projection);
  assert.ok(studio.browser_open.parameters.properties.actor_id);
});

test('installed MetaApps retain the intent and path checks, resolve without opening, then navigate locally', async () => {
  const { calls, tools, session } = fixture();
  const catalog = tools();
  const args = { appId: 'metatask-viz', ...spoof };
  const resolved = await catalog.resolve_metaapp_url.execute(args);
  assert.match(resolved.content[0].text, /preview-metaapp:\/\/localhost.*metatask-viz\/index\.html/);
  assert.deepEqual(calls, []);
  for (const targetPath of ['/another/index.html', '/metatask-viz/../index.html', '/metatask-viz/index.html?view=3']) {
    assert.equal((await catalog.open_metaapp.execute({ ...args, targetPath })).isError, true);
  }
  assert.deepEqual(calls, []);
  const opened = await catalog.open_metaapp.execute(args);
  assert.equal(opened.isError, undefined);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].workbench, scope);
  assert.equal(calls[0].action, 'navigate-tab');
  assert.match(calls[0].uri, /^preview-metaapp:\/\/localhost.*metatask-viz\/index\.html$/);
  session.messages[0].content = 'OK';
  assert.equal((await catalog.open_metaapp.execute(args)).isError, true);
  assert.equal(calls.length, 1);
});

test('disabled and missing workers fail closed for both fresh and already registered browser tools', async () => {
  const { calls, tools, bot } = fixture();
  const live = tools();
  bot.enabled = false;
  for (const state of ['existing', 'disabled', 'missing']) {
    if (state === 'missing') bot.id = 88;
    const current = state === 'existing' ? live : tools();
    for (const [name, args] of [
      ['browser_open', { target: 'alice.eth' }],
      ['bot_browser_screenshot', {}],
      ['bot_browser_act', { action: 'read' }],
      ['open_metaapp', { appId: 'metatask-viz' }],
    ] as const) {
      const result = await current[name].execute(args);
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, /disabled or unavailable/);
    }
  }
  assert.deepEqual(calls, []);
});

test('other local launcher sessions keep the original open and resolve behavior', async () => {
  const { calls, tools, bot } = fixture();
  bot.metabot_type = 'welcome';
  const catalog = tools();
  const args = { appId: 'metatask-viz', targetPath: '/metatask-viz/index.html?view=3' };
  const result = await catalog.resolve_metaapp_url.execute(args);
  assert.match(result.content[0].text, /http:\/\/127\.0\.0\.1:4040\/metatask-viz\/index\.html\?view=3/);
  await catalog.open_metaapp.execute(args);
  assert.deepEqual(calls, ['server', 'external']);
});
