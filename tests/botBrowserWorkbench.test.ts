import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { browserFailure, browserSuccess } from '@openagentinternet/agent-browser-host-contract';
import { buildBrowserPageDefinition } from '@openagentinternet/agent-browser-ui/browser';
import { createBrowserEndpointShim } from '../src/renderer/features/botBrowser/browserEndpointShim';
import { buildBrowserIframeBridgeScript, injectBrowserIframeBridge } from '../src/renderer/features/botBrowser/browserIframeBridge';
import { workbenchFrameName } from '../src/renderer/features/botBrowser/browserWorkbench';
import { createIdbotsBrowserHostAdapter } from '../src/renderer/features/botBrowser/idbotsBrowserHostAdapter';
import { registerBrowserCaptureTarget } from '../src/renderer/features/botBrowser/useBotBrowserCapture';
import type { Metabot } from '../src/renderer/types/metabot';

const workbench = { sessionId: 'a', metabotId: 2 };
const other = { sessionId: 'b', metabotId: 2 };
const actorId = 'idbots-metabot-2';
const tick = () => new Promise(resolve => setImmediate(resolve));

function host() {
  const worker = { id: 2, name: 'Worker', metabot_type: 'worker', enabled: true, globalmetaid: 'idq1worker' } as Metabot;
  const twin = { ...worker, id: 1, name: 'Twin', metabot_type: 'twin', globalmetaid: 'idq1twin' } as Metabot;
  const bots = [twin, worker, { ...worker, id: 3 }];
  const writes: Array<{ actorId?: string; sessionId?: string }> = [];
  const resolves: Array<{ actorId?: string; uri: string }> = [];
  const adapter = createIdbotsBrowserHostAdapter({
    workbench,
    listMetabots: async () => bots,
    getHumanIdentity: async () => ({ label: 'Account', globalMetaId: 'idq1worker', signingAvailable: true }),
    listMetaApps: async () => [],
    resolveMetaAppUrl: async () => '',
    resolveBrowserResource: async input => {
      resolves.push(input);
      return browserFailure('not_found', 'stub');
    },
    openConversation: async () => {},
    writeMetaIdPin: async input => {
      writes.push(input);
      return browserSuccess({});
    },
  });
  return { worker, bots, writes, resolves, adapter, shim: createBrowserEndpointShim(adapter) };
}

const action = {
  method: 'POST',
  url: '/api/browser/actions',
  body: { kind: 'metaid-pin-write', resourceUri: 'metaapp://app', sessionId: 'studio' },
};

test('bootstrap and refresh only expose the enabled worker, even with a same-identity human', async () => {
  const { worker, bots, adapter } = host();
  const runtime = await adapter.getRuntime();
  assert.ok(runtime.ok);
  assert.deepEqual(runtime.data.actors.map(actor => actor.id), [actorId]);
  assert.equal(runtime.data.defaultActor?.id, actorId);
  assert.equal(runtime.data.defaultUri, null);
  worker.enabled = false;
  assert.equal((await adapter.getRuntime()).ok, false);
  worker.enabled = true;
  worker.metabot_type = 'welcome';
  assert.equal((await adapter.getRuntime()).ok, false);
  bots.splice(1, 1);
  assert.equal((await adapter.getRuntime()).ok, false);
});

test('a local Twin has its own frame actor, with no human, Studio or worker fallback', async () => {
  const { worker: twin, adapter, shim, writes } = host();
  twin.metabot_type = 'twin';
  twin.name = 'Twin';
  const runtime = await adapter.getRuntime();
  assert.ok(runtime.ok);
  assert.deepEqual(runtime.data.actors.map(actor => actor.id), [actorId]);
  assert.equal(runtime.data.defaultActor?.id, actorId);
  assert.equal(runtime.data.defaultUri, null);
  assert.ok((await shim(action)).body.ok);
  assert.equal(writes[0].actorId, actorId);
  assert.notEqual(writes[0].sessionId, 'studio');
  twin.enabled = false;
  assert.equal((await shim(action)).body.ok, false);
  assert.equal(writes.length, 1);
  twin.enabled = true;
  twin.globalmetaid = null;
  const local = await adapter.getRuntime();
  assert.ok(local.ok);
  assert.deepEqual(local.data.defaultActor?.capabilities, []);
  assert.equal((await shim(action)).body.ok, false);
});

test('workbench pins endpoints and isolates ABC write grants across mounts', async () => {
  const { shim, adapter, worker, writes } = host();
  assert.equal((await shim({ ...action, url: action.url + '?actorId=idbots-account-1' })).body.ok, false);
  assert.equal(writes.length, 0);
  assert.ok((await shim(action)).body.ok);
  assert.ok((await shim(action)).body.ok);
  assert.ok((await createBrowserEndpointShim(adapter)(action)).body.ok);
  assert.equal(writes[0].actorId, actorId);
  assert.notEqual(writes[0].sessionId, 'studio');
  assert.equal(writes[0].sessionId, writes[1].sessionId);
  assert.notEqual(writes[0].sessionId, writes[2].sessionId);
  worker.enabled = false;
  assert.equal((await shim(action)).body.ok, false);
  assert.equal(writes.length, 3);
});

test('pending registration permits local preview only, never signing or a default actor', async () => {
  const { worker, adapter, shim, resolves, writes } = host();
  worker.globalmetaid = null;
  const runtime = await adapter.getRuntime();
  assert.ok(runtime.ok);
  assert.equal(runtime.data.defaultActor?.id, actorId);
  assert.deepEqual(runtime.data.defaultActor?.capabilities, []);
  assert.equal((await shim(action)).body.ok, false);
  assert.deepEqual(writes, []);
  for (const uri of ['preview-file:///project/a.md', 'preview-metaapp://localhost/a', 'preview-file://remote/a', 'metaid://idq1twin']) {
    await shim({ url: '/api/browser/resolve?uri=' + encodeURIComponent(uri) });
  }
  assert.deepEqual(resolves, [
    { uri: 'preview-file:///project/a.md', actorId },
    { uri: 'preview-metaapp://localhost/a', actorId },
  ]);
});

test('packaged ABC storage keys are isolated from Studio, other sessions and other Bots', () => {
  const page = buildBrowserPageDefinition();
  const scopes = [undefined, workbench, other, { ...workbench, metabotId: 3 }];
  assert.equal(workbenchFrameName(workbench), 'idbots-workbench-2-a');
  const keys = scopes.flatMap(scope => {
    const { script } = injectBrowserIframeBridge(page, scope);
    const matches: string[] = [];
    const frame = vm.createContext({
      URL, URLSearchParams, Promise, setTimeout, clearTimeout, addEventListener() {},
      document: { readyState: 'loading', addEventListener() {} },
      localStorage: { setItem: (key: string) => matches.push(key) },
    });
    frame.window = frame;
    vm.runInContext(script, frame);
    frame.saveBookmarks();
    frame.saveHistory();
    frame.saveIdentityGrants();
    frame.saveTabOrder([]);
    assert.equal(matches.length, 4);
    for (const key of ['bookmarks', 'history', 'tab-order', 'identity-grants']) {
      assert.ok(matches.includes('agent-browser:' + (scope ? workbenchFrameName(scope) + ':' : '') + key));
    }
    return matches;
  });
  assert.equal(new Set(keys).size, 16);
  const hostile = injectBrowserIframeBridge(page, { ...workbench, sessionId: "'</script>" });
  assert.ok(!hostile.script.includes("'</script>"));
  assert.doesNotThrow(() => new Function(hostile.script));
});

test('packaged ABC keeps the worker when creating and switching native tabs', async () => {
  const frame = vm.createContext({
    URL, URLSearchParams, Promise, setTimeout, clearTimeout, addEventListener() {},
    document: { readyState: 'loading', addEventListener() {} },
    parent: { postMessage() {} },
  });
  frame.window = frame;
  vm.runInContext(injectBrowserIframeBridge(buildBrowserPageDefinition(), workbench).script, frame);
  const { adapter } = host();
  frame.api = async () => {
    const runtime = await adapter.getRuntime();
    assert.ok(runtime.ok);
    return runtime.data;
  };
  await frame.loadRuntime();
  const tabs = frame.AgentBrowserTabs;
  const first = tabs.openTab();
  tabs.openTab();
  assert.equal(tabs.getTabs().length, 2);
  await frame.selectUsingIdentity('idbots-account-1');
  assert.equal(tabs.getActiveTab().actorId, actorId);
  tabs.switchTab(first);
  assert.equal(tabs.getActiveTab().actorId, actorId);
});

test('workbench iframe pins opens, navigates its active tab and ignores Studio Stage events', async () => {
  const messages: Array<{ type: string; success?: boolean }> = [];
  const listeners: Array<(event: unknown) => void> = [];
  const parent = { postMessage: (data: { type: string }) => messages.push(data) };
  const frame = {};
  const opened: string[] = [];
  const navigated: string[] = [];
  const selected: string[] = [];
  let currentActor = actorId;
  const tab = { id: 9, uri: 'preview-metaapp://localhost/live-stage/test/stage.html' };
  const context = {
    URL, Promise, setTimeout, clearTimeout, parent, window: {} as unknown,
    document: { readyState: 'complete', addEventListener() {} },
    addEventListener(type: string, listener: (event: unknown) => void) {
      if (type === 'message') listeners.push(listener);
    },
    AgentBrowserTabs: {
      openTab: (_uri: string, options: { actorId: string }) => opened.push(options.actorId),
      getTabs: () => [tab], getActiveTab: () => tab,
      switchTab: (id: number) => assert.equal(id, tab.id), closeTab() {},
    },
    loadRuntime: async () => ({ actors: [{ id: currentActor }], defaultActor: { id: currentActor } }),
    selectUsingIdentity: async (id: string) => selected.push(id),
    currentBrowserHtmlFrameWindow: () => frame,
    navigateTo: async (uri: string) => navigated.push(uri),
  };
  context.window = context;
  vm.runInNewContext(buildBrowserIframeBridgeScript(workbench), context);
  await tick();
  assert.equal(messages[0].type, 'browser-ready');
  const send = (data: object, source: object = parent) => {
    for (const listener of listeners) listener({ source, data: { source: 'idbots-browser-surface', ...data } });
  };
  send({ type: 'tab-command', id: 'one', command: { action: 'open-tab', uri: 'home' } });
  send({ type: 'tab-command', id: 'two', command: { action: 'navigate-tab', uri: 'preview' } });
  send({ type: 'open-uri', input: { actorId: 'idbots-account-1', uri: 'report' } });
  send({ source: 'idbots-live-stage', type: 'open-report', uri: 'preview-metaapp://localhost/report.html' }, frame);
  send({ source: 'idbots-live-stage', type: 'stage-interaction', entry: { requestId: 'r', token: 't', behavior: 'allow' } }, frame);
  await tick();
  assert.deepEqual(opened, [actorId]);
  assert.deepEqual(navigated, ['preview', 'report']);
  assert.deepEqual(selected, [actorId]);
  assert.equal(messages.filter(message => message.success).length, 2);
  assert.ok(!messages.some(message => message.type === 'stage-interaction'));
  currentActor = 'idbots-account-1';
  send({ type: 'refresh-runtime' });
  await tick();
  assert.equal(messages.at(-1)?.type, 'browser-runtime-error');
});

test('capture answers once for the exact visible scope and active tab, rejects stale captures', async () => {
  const responses: Array<{ success: boolean }> = [];
  let request!: (input: object) => Promise<void>;
  let subscriptions = 0;
  let active = 5;
  const rects: unknown[] = [];
  const botBrowser = {
    onCaptureRequest(fn: typeof request) {
      subscriptions++;
      request = fn;
      return () => subscriptions--;
    },
    respondToCaptureRequest: (data: { success: boolean }) => responses.push(data),
    capturePage: async ({ rect }: { rect: unknown }) => {
      rects.push(rect);
      return { success: true, data: 'mock' };
    },
  };
  const stub = globalThis as unknown as { window?: unknown };
  const originalWindow = stub.window;
  stub.window = { electron: { botBrowser } };
  const iframe = {
    getBoundingClientRect: () => ({ left: 7, top: 11, width: 400, height: 300 }),
    contentDocument: { querySelector(selector: string) {
      if (selector === '.browser-tab.is-active') return { getAttribute: () => String(active) };
      if (selector === '[data-tab-pane="5"] iframe.browser-html-frame') {
        return { getBoundingClientRect: () => ({ left: 3, top: 50, width: 300, height: 500 }) };
      }
      return null;
    } },
  } as unknown as HTMLIFrameElement;
  const iframeRef = { current: iframe };
  const release = [
    registerBrowserCaptureTarget({ iframeRef, visible: false }),
    registerBrowserCaptureTarget({ iframeRef, visible: true, workbench }),
    registerBrowserCaptureTarget({ iframeRef, visible: false, workbench: other }),
  ];
  try {
    assert.equal(subscriptions, 1);
    await request({ requestId: 'studio' });
    await request({ requestId: 'hidden', workbench: other });
    await request({ requestId: 'other-bot', workbench: { ...workbench, metabotId: 3 } });
    await request({ requestId: 'wrong-tab', workbench, tabId: 3 });
    assert.equal(rects.length, 0);
    await request({ requestId: 'match', workbench: { ...workbench }, tabId: 5 });
    assert.deepEqual(rects, [{ x: 10, y: 61, width: 300, height: 250 }]);
    const pending = request({ requestId: 'switch', workbench, tabId: 5 });
    active = 6;
    await pending;
    release[1]();
    await request({ requestId: 'closed', workbench });
    assert.deepEqual(responses.map(item => item.success), [false, false, false, false, true, false, false]);
  } finally {
    for (const dispose of release) dispose();
    if (originalWindow === undefined) delete stub.window;
    else stub.window = originalWindow;
  }
  assert.equal(subscriptions, 0);
});

test('Studio capture rejects a surface released while pixels are pending', async () => {
  const responses: Array<{ success: boolean; error?: string }> = [];
  let request!: (input: object) => Promise<void>;
  let finish!: (result: { success: boolean; data: string }) => void;
  const botBrowser = {
    onCaptureRequest(fn: typeof request) { request = fn; return () => {}; },
    respondToCaptureRequest: (data: { success: boolean; error?: string }) => responses.push(data),
    capturePage: () => new Promise<{ success: boolean; data: string }>(resolve => { finish = resolve; }),
  };
  const stub = globalThis as unknown as { window?: unknown };
  const originalWindow = stub.window;
  stub.window = { electron: { botBrowser } };
  const iframe = {
    getBoundingClientRect: () => ({ left: 7, top: 11, width: 400, height: 300 }),
    contentDocument: { querySelector: () => null },
  } as unknown as HTMLIFrameElement;
  const release = registerBrowserCaptureTarget({ iframeRef: { current: iframe }, visible: true });
  try {
    const pending = request({ requestId: 'studio-stale', fullSurface: true });
    release();
    finish({ success: true, data: 'stale-pixels' });
    await pending;
    assert.deepEqual(responses.map(item => item.success), [false]);
    assert.match(responses[0].error ?? '', /changed during capture/);
  } finally {
    release();
    if (originalWindow === undefined) delete stub.window;
    else stub.window = originalWindow;
  }
});
