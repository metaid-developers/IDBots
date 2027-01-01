import assert from 'node:assert/strict';
import test from 'node:test';
import postcss from 'postcss';
import { buildBrowserPageDefinition, renderBrowserPageHtml } from '@openagentinternet/agent-browser-ui/browser';

import * as bridgeModule from '../src/renderer/features/botBrowser/browserIframeBridge.ts';

const { buildBrowserIframeBridgeScript } = bridgeModule;

test('embedded browser starts with real page tabs and keeps native controls in both themes', async () => {
  const original = buildBrowserPageDefinition();
  const embedded = bridgeModule.injectBrowserIframeBridge(original);
  assert.doesNotMatch(original.contentHtml, /data-idbots-embedded-tabs/);
  for (const theme of ['dark', 'light']) {
    const html = await renderBrowserPageHtml(embedded, 'en', { theme });
    const [style] = html.match(/<style data-idbots-embedded-tabs>[\s\S]*?<\/style>/g) ?? [];
    assert.ok(style && html.indexOf(style) < html.indexOf('<section class="browser-shell"'));
    assert.match(style, /\.browser-tabstrip-brand \{ display: none; \}/);
    assert.match(html, /data-browser-tabs-panel role="menu"/);
    assert.match(html, /data-browser-tabstrip[^>]*>\s*<div class="browser-tabstrip-brand">/);
    assert.match(html, /data-browser-tabs-container>\s*<div class="browser-tab is-active"[^>]*role="tab"/);
    assert.match(html, /data-browser-topbar/);
  }
});

test('wide and compact tabs share selection styling without changing the native layout or drag motion', () => {
  const { contentHtml } = bridgeModule.injectBrowserIframeBridge(buildBrowserPageDefinition());
  const css = contentHtml.match(/<style data-idbots-embedded-tabs>([\s\S]*?)<\/style>/)?.[1];
  const root = postcss.parse(css);
  const shared = root.nodes.find(rule => rule.selector?.includes('.browser-tab.is-active')
    && rule.selector.includes('.browser-tab-row.is-active'));
  assert.ok(shared, 'keep the narrow tab list and the full browser strip in sync');
  assert.equal(shared.nodes.find(node => node.prop === 'background')?.value, 'var(--tab-selected)');
  root.walkRules(rule => {
    if (rule.parent.type !== 'rule') {
      for (const selector of rule.selectors) assert.ok(selector.includes('[data-browser-shell]'), selector);
    }
  });
  root.walkDecls(decl => {
    if (decl.prop === 'grid-template-rows') {
      assert.equal(decl.parent.parent.params, '(min-width: 769px)', 'leave the native narrow tab menu intact');
      assert.equal(decl.value, '36px auto auto minmax(0, 1fr) 32px');
    }
    assert.ok(!['transition', 'animation'].includes(decl.prop));
    if (decl.prop === 'transform') assert.match(decl.parent.selector, /::(before|after)/);
    if (decl.prop === 'display') assert.match(decl.parent.selector, /\.browser-tabstrip-brand$/);
  });
});

test('the embedded document is flush and gives the address, actor and navigation a common control height', () => {
  const { contentHtml } = bridgeModule.injectBrowserIframeBridge(buildBrowserPageDefinition());
  const css = contentHtml.match(/<style data-idbots-embedded-tabs>([\s\S]*?)<\/style>/)?.[1];
  const root = postcss.parse(css);
  const has = (target, prop, value) => root.nodes.some(rule => rule.selector?.includes(target)
    && rule.nodes.some(node => node.prop === prop && node.value === value));
  assert.ok(has('body:has(> [data-browser-shell])', 'margin', '0'));
  assert.ok(has('[data-browser-tabstrip].browser-tabstrip', 'background', 'var(--workbench)'));
  assert.ok(has('[data-browser-topbar].browser-topbar', 'background', 'var(--workbench)'));
  for (const target of ['.browser-icon-button', '.browser-address-form', '.browser-using-chip']) {
    assert.ok(has(target, 'height', '32px'), target);
  }
  assert.ok(has('.browser-address-form:focus-within', 'border-color', 'var(--browser-accent)'));
});

test('tab sizes depend only on available space, pinned count and page count, never title width', () => {
  const { contentHtml } = bridgeModule.injectBrowserIframeBridge(buildBrowserPageDefinition());
  const css = contentHtml.match(/<style data-idbots-embedded-tabs>([\s\S]*?)<\/style>/)?.[1];
  const root = postcss.parse(css);
  const properties = selector => Object.fromEntries(root.nodes
    .filter(node => node.selector === '[data-browser-shell] [data-browser-tabs-container] ' + selector)
    .flatMap(rule => rule.nodes.map(node => [node.prop, node.value])));
  const tab = properties('.browser-tab');
  assert.equal(tab.flex, '1 1 0px');
  assert.equal(tab['min-width'], '76px');
  assert.equal(tab['max-width'], '224px');
  assert.equal(properties('.browser-tab.is-pinned').flex, '0 0 80px');
  assert.equal(properties('.browser-tab-new').flex, 'none');
  assert.equal(properties('.browser-tab-title')['text-overflow'], 'ellipsis');
  root.walkRules(rule => {
    if (rule.selector.includes('.browser-tab.is-active')) {
      assert.ok(rule.nodes.every(node => !/^(flex|width|min-width|max-width|padding|margin)/.test(node.prop)));
    }
  });
});

test('bridge gates browser-ready on runtime readiness without DOM timer readiness', () => {
  const script = buildBrowserIframeBridgeScript();

  assert.match(script, /function ensureRuntimeReady\(options\)/);
  assert.match(script, /await globalThis\.loadRuntime\(\);[\s\S]*postReady\(\);/);
  assert.doesNotMatch(script, /setTimeout\(postReady,\s*0\)/);
});

test('bridge waits for runtime readiness before actor selection and navigation', () => {
  const script = buildBrowserIframeBridgeScript();

  assert.match(
    script,
    /async function handleOpenUri\(input\) \{[\s\S]*await ensureRuntimeReady\(\);[\s\S]*await globalThis\.selectUsingIdentity\(actorId\);[\s\S]*await globalThis\.navigateTo\(uri\);[\s\S]*\}/,
  );
});

test('bridge opens user-clicked URIs in a new tab and keeps agent opens in place', () => {
  const script = buildBrowserIframeBridgeScript();
  const openUriBody = script.slice(
    script.indexOf('async function handleOpenUri(input)'),
    script.indexOf('async function handleOpenNewTab()'),
  );

  // newTab opens ride AgentBrowserTabs.openTab(uri, target?) — the runtime
  // creates + activates the tab and seeds the actor (or, since the projection
  // protocol, a { label, actorId? } options object) onto it directly — and
  // must return before the selectUsingIdentity/navigateTo fallback.
  assert.match(openUriBody, /var newTab = Boolean\(input && input\.newTab\);/);
  assert.match(
    openUriBody,
    /if \(newTab && typeof globalThis\.AgentBrowserTabs\.openTab === 'function'\) \{[\s\S]*globalThis\.AgentBrowserTabs\.openTab\(uri[\s\S]*return;\s*\}/,
  );
  assert.match(openUriBody, /var openLabel = textValue\(input && input\.label\);/);
  assert.match(
    openUriBody,
    /Object\.assign\(\{ label: openLabel \}, actorId \? \{ actorId: actorId \} : \{\}\)/,
  );
  assert.ok(
    openUriBody.indexOf('AgentBrowserTabs.openTab(uri') < openUriBody.indexOf('await globalThis.selectUsingIdentity(actorId)'),
    'the new-tab branch must run before the navigate-in-place fallback',
  );
});

test('bridge relays mobile package-page link lookups only from the active MetaApp frame', () => {
  const script = buildBrowserIframeBridgeScript();
  assert.match(script, /idbots-mobile-package-link-request/);
  assert.match(script, /\/api\/browser\/mobile-package-file\?pinId=/);
  assert.match(script, /if \(!sourceWindow \|\| event\.source !== sourceWindow\) return;/);
  assert.match(script, /idbots-mobile-package-link-response/);
});

test('final report navigation keeps the projector active while background updates restore the previous tab', () => {
  const script = buildBrowserIframeBridgeScript();
  const navigateBody = script.slice(
    script.indexOf("} else if (action === 'navigate-tab')"),
    script.indexOf("} else if (action === 'close-tab')"),
  );
  assert.match(navigateBody, /var activateTarget = input\.activate === true;/);
  assert.match(navigateBody, /if \(!activateTarget && previousActive && previousActive\.id !== navTabId\)/);
  assert.match(navigateBody, /await navigation;/);
});

test('bridge clears failed runtime readiness state so later intents can retry', () => {
  const script = buildBrowserIframeBridgeScript();

  assert.match(script, /if \(!forceReload && runtimeReadyPromise\) \{\s*return runtimeReadyPromise;\s*\}/);
  assert.match(script, /runtimeReadyPromise = null;/);
  assert.match(script, /\.catch\(function \(error\) \{[\s\S]*runtimeReadyPromise = null;[\s\S]*throw error;[\s\S]*\}\)/);
});

test('bridge refresh-runtime forceReload bypasses cached runtimeReadyPromise', () => {
  const script = buildBrowserIframeBridgeScript();

  assert.match(
    script,
    /function ensureRuntimeReady\(options\) \{[\s\S]*var forceReload = Boolean\(options && options\.forceReload\);[\s\S]*if \(!forceReload && runtimeReadyPromise\) \{\s*return runtimeReadyPromise;\s*\}[\s\S]*await globalThis\.loadRuntime\(\);/,
  );
});

// The MetaApp iframe sandbox is decided upstream by ABC's htmlFrameSandbox(url)
// and concatenated into the served page at runtime. A client-side string
// rewrite of the rendered HTML (the retired relaxMetaAppIframeSandbox) could
// never reach that attribute and re-adding allow-same-origin to a same-origin
// frame reverses the upstream "same-origin frames stay opaque" contract. The
// module must therefore not expose such a helper; allow-forms is added at the
// source via patches/@openagentinternet+agent-browser-ui+0.7.0.patch.
const SANDBOX_RELAXATION_EXPORT = 'relaxMetaAppIframeSandbox';

function exposesSandboxRelaxation(module) {
  return typeof module[SANDBOX_RELAXATION_EXPORT] === 'function';
}

test('bridge module no longer exposes a MetaApp sandbox relaxation helper', () => {
  assert.equal(exposesSandboxRelaxation(bridgeModule), false);
});

test('negative control: the sandbox-relaxation guard flags a module that still exposes it', () => {
  const legacyModule = { [SANDBOX_RELAXATION_EXPORT]: (html) => html };
  assert.equal(
    exposesSandboxRelaxation(legacyModule),
    true,
    'the guard must have teeth: it has to detect the retired helper when present',
  );
});

test('only the active Stage frame can open its own final report via openTab', async () => {
  const { default: vm } = await import('node:vm');
  const listeners = [];
  const opened = [];
  const navigated = [];
  const frame = {};
  const legacyStageUri = 'preview-metaapp://localhost/work/reports/live-stage-turn-1.html';
  const persistentStageUri = 'preview-metaapp://localhost/userData/live-stage/studio-live-stage-official-1234567890ab/stage.html';
  let activeStageUri = legacyStageUri;
  const reportUri = 'preview-metaapp://localhost/work/reports/final-report.html';
  const context = {
    URL,
    Promise,
    setTimeout,
    clearTimeout,
    document: { readyState: 'complete', addEventListener: () => {} },
    parent: { postMessage: () => {} },
    addEventListener: (type, listener) => listeners.push({ type, listener }),
    AgentBrowserTabs: {
      openTab: (uri) => {
        opened.push(uri);
        return 1;
      },
      closeTab: () => {},
      switchTab: () => {},
      getTabs: () => [{ id: 1, uri: activeStageUri, isActive: true }],
      getActiveTab: () => ({ id: 1, uri: activeStageUri, isActive: true }),
    },
    currentBrowserHtmlFrameWindow: () => frame,
    loadRuntime: async () => ({}),
    selectUsingIdentity: async () => {},
    navigateTo: (uri) => {
      navigated.push(uri);
      return Promise.resolve();
    },
  };
  context.window = context;
  vm.runInNewContext(buildBrowserIframeBridgeScript(), context);
  // The composed script registers SEVERAL window message listeners: the
  // commerce/social relay claims agent-browser:request first (capture phase,
  // injected ahead of the rest), and the bridge's own listener handles
  // open-report / open-uri / tab-command after it. A real 'message' event
  // reaches every listener, so dispatch to all of them instead of grabbing
  // whichever one registered first.
  const messageListeners = listeners
    .filter((entry) => entry.type === 'message')
    .map((entry) => entry.listener);
  assert.ok(messageListeners.length >= 2, 'the bridge must register its own message listener besides the commerce relay');
  const send = (data, source = frame) => {
    for (const listener of messageListeners) listener({ source, data });
  };
  const action = (overrides = {}) => ({
    source: 'idbots-live-stage',
    type: 'open-report',
    turnId: 'turn-1',
    uri: reportUri,
    ...overrides,
  });

  send(action());
  send(action(), {});
  send(action({ turnId: 'turn-2' }));
  send(action({ uri: 'preview-metaapp://localhost/work/other/final-report.html' }));
  send(action({ uri: 'https://example.com/report' }));
  send(action({ uri: 'preview-metaapp://localhost/work/reports/../secret.html' }));

  // Persistent Live Stage entry allows any clean local report URI (not a stage
  // file or traversal), while a non-stage active tab is always refused.
  activeStageUri = persistentStageUri;
  send(action({ turnId: '', uri: 'preview-metaapp://localhost/C:/work/other/final-report.html' }));
  send(action({ turnId: '', uri: persistentStageUri }));
  send(action({ turnId: '', uri: 'preview-metaapp://localhost/work/reports/%2e%2e/secret.html' }));

  activeStageUri = 'preview-metaapp://localhost/work/arbitrary-metaapp/index.html';
  send(action({ turnId: '', uri: reportUri }));

  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.deepEqual(navigated, []);
  assert.deepEqual(opened, [
    reportUri,
    'preview-metaapp://localhost/C:/work/other/final-report.html',
  ]);
});

test('P0-C1: bridgeToken authenticates parent/iframe traffic and rejects spoofed or untokenized commands', async () => {
  const vm = await import('node:vm');
  const token = bridgeModule.createBrowserBridgeToken();
  assert.match(token, /^[0-9a-f]{48}$/);
  const listeners = [];
  const posted = [];
  const opened = [];
  const parentWin = { postMessage: (msg, origin) => posted.push({ msg, origin }) };
  const context = {
    URL,
    Promise,
    setTimeout,
    clearTimeout,
    location: { origin: 'https://app.idbots.local' },
    document: { readyState: 'complete', addEventListener: () => {} },
    parent: parentWin,
    addEventListener: (type, listener) => listeners.push({ type, listener }),
    AgentBrowserTabs: {
      openTab: (uri) => { opened.push(uri); return 1; },
      closeTab: () => {},
      switchTab: () => {},
      getTabs: () => [],
      getActiveTab: () => null,
    },
    loadRuntime: async () => ({}),
    selectUsingIdentity: async () => {},
    navigateTo: async () => true,
  };
  context.window = context;
  vm.runInNewContext(buildBrowserIframeBridgeScript(undefined, token), context);
  await new Promise((resolve) => setTimeout(resolve, 10));

  const readyMsg = posted.find((entry) => entry.msg?.type === 'browser-ready');
  assert.ok(readyMsg, 'bridge emits browser-ready');
  assert.equal(readyMsg.msg.bridgeToken, token, 'outgoing bridge message carries the per-mount bridgeToken');
  assert.equal(readyMsg.origin, 'https://app.idbots.local', 'outgoing bridge message pins non-null origin');

  const messageListeners = listeners.filter((e) => e.type === 'message').map((e) => e.listener);
  // Command without token or with wrong token must be ignored.
  for (const listener of messageListeners) {
    listener({ source: parentWin, data: { source: 'idbots-browser-surface', type: 'open-uri', input: { uri: 'pin://wrong1', newTab: true } } });
    listener({ source: parentWin, data: { source: 'idbots-browser-surface', bridgeToken: 'wrong', type: 'open-uri', input: { uri: 'pin://wrong2', newTab: true } } });
  }
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(opened, [], 'unauthenticated commands from parent must not execute');

  // Command with exact bridgeToken succeeds.
  for (const listener of messageListeners) {
    listener({ source: parentWin, data: { source: 'idbots-browser-surface', bridgeToken: token, type: 'open-uri', input: { uri: 'pin://ok1', newTab: true } } });
  }
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(opened, ['pin://ok1']);
});

test('P0-C1: main process installs will-frame-navigate guard blocking srcdoc shell escape', async () => {
  const { readFileSync } = await import('node:fs');
  const mainSrc = readFileSync(new URL('../src/main/main.ts', import.meta.url), 'utf8');
  assert.match(mainSrc, /win\.webContents\.on\('will-frame-navigate'/);
  assert.match(mainSrc, /currentFrameUrl === 'about:srcdoc'/);
});
