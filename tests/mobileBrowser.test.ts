import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import JSZip from 'jszip';
import { parseMapUri, parsePinUri, parsePreviewFileUri } from '@openagentinternet/agent-browser-core';
import { createMobileBrowserHost, handleMobilePackageFileRequest } from '../src/mobile/app/browser/mobileBrowserHost.ts';
import {
  applyMobileBrowserBack,
  readMobileBrowserBackSnapshot,
  resolveMobileBrowserBack,
  type MobileBrowserShellWindow,
} from '../src/mobile/app/browser/mobileBrowserBack.ts';
import { createMobileBrowserRequestQueue } from '../src/mobile/app/browser/mobileBrowserRequestQueue.ts';
import { clearLocalFileUrlCache } from '../src/renderer/services/localFileUrl.ts';
import {
  buildLegacyWebViewUrlCompatibilityScript,
  injectLegacyWebViewUrlCompatibilityHtml,
  installLegacyWebViewUrlCompatibility,
} from '../src/renderer/features/botBrowser/legacyWebViewUrl.ts';
import {
  buildMobileMetaAppPageLinksScript,
  buildMobileMetaAppResourceScripts,
  createMobileMetaAppPreviewSession,
  extractMobileMetaAppImportMaps,
  rewriteMobileMetaAppHtml,
  rewriteMobileMetaAppJavaScript,
  rewriteMobileMetaAppMarkdown,
} from '../src/mobile/app/browser/mobileMetaAppPreview.ts';

const previewInput = (contentReference: string, contentType = 'application/zip') => ({
  pinId: `${'a'.repeat(64)}i0`,
  contentReference,
  contentType,
  indexFile: 'index.html',
  protocol: {},
  pinRecord: {},
});
const previewPublisher = async (file: { name: string }): Promise<string> => `https://preview.test/${file.name}`;

test('MetaApp HTML resource rewriting preserves internal URIs and resolves package assets', () => {
  const urls = new Map([
    ['assets/app.js', 'https://preview.test/app.js'],
    ['assets/cover.png', 'https://preview.test/cover.png'],
  ]);
  const html = rewriteMobileMetaAppHtml(
    '<script src="./assets/app.js"></script><script type="module" src="./assets/app.js"></script><img srcset="assets/cover.png 2x"><a href="pin://abc">Open</a><a href="https://example.com">Web</a>',
    'index.html',
    urls,
  );
  assert.ok(html.includes('src="https://preview.test/app.js"'));
  assert.ok(html.includes('type="module" src="https://preview.test/app.js"'));
  assert.ok(html.includes('srcset="https://preview.test/cover.png 2x"'));
  assert.ok(html.includes('href="pin://abc"'));
  assert.ok(html.includes('href="https://example.com"'));
});

test('Markdown images resolve against the HTML document rather than the Markdown directory', () => {
  const markdown = rewriteMobileMetaAppMarkdown(
    '![Cover](assets/cover.png)<img src="/assets/other.png">',
    'index.html',
    new Map([
      ['assets/cover.png', '/files/opaque-cover-token'],
      ['assets/other.png', '/files/opaque-other-token'],
    ]),
  );
  assert.ok(markdown.includes('![Cover](/files/opaque-cover-token)'));
  assert.ok(markdown.includes('src="/files/opaque-other-token"'));
});

test('JavaScript rewrites modules, document fetches and dynamic resources without guessing signed URLs', () => {
  const source = rewriteMobileMetaAppJavaScript(
    'import { chapters } from "./content.js"; import "./particles.js"; const panel = import("./original.js"); fetch("../originals/01.md"); fetch(`originals/${chapter.source}`);',
    'js/app.js',
    new Map([
      ['js/content.js', 'https://preview.test/content.js'],
      ['js/particles.js', 'https://preview.test/particles.js'],
      ['js/original.js', 'https://preview.test/original.js'],
      ['originals/01.md', 'https://preview.test/01.md'],
    ]),
  );
  assert.ok(source.includes('from "https://metaapp.local/js/content.js"'));
  assert.ok(source.includes('import "https://metaapp.local/js/particles.js"'));
  assert.ok(source.includes('import("https://metaapp.local/js/original.js")'));
  assert.ok(source.includes('fetch(__idbotsMobileMetaAppResolveUrl("../originals/01.md", "index.html", false))'));
  assert.ok(source.includes('fetch(__idbotsMobileMetaAppResolveUrl(`originals/${chapter.source}`, "index.html", false))'));
  assert.ok(source.includes('globalThis.__idbotsMobileMetaAppResourcesV1'));
  const resourceScripts = buildMobileMetaAppResourceScripts(new Map([['js/content.js', 'data:text/javascript,export%20default%201']]));
  assert.ok(resourceScripts.includes('"https://metaapp.local/js/content.js":"data:text/javascript,export%20default%201"'));
});


test('MetaApp import maps merge into exactly one map with package and app entries', () => {
  const resources = new Map([
    ['js/app.js', 'data:text/javascript,export%20default%201'],
    ['assets/vendor.js', 'https://preview.test/vendor.js'],
  ]);
  const html = [
    '<html><head>',
    '<script type="importmap">{"imports":{"three":"https://cdn.jsdelivr.net/npm/three/build/three.module.js"}}</script>',
    '<script type=importmap>{"imports":{"vendor":"./assets/vendor.js"},"scopes":{"./js/":{"localdep":"./js/app.js"}}}</script>',
    '<script type="module" src="./js/app.js"></script>',
    '</head><body></body></html>',
  ].join('');
  const extracted = extractMobileMetaAppImportMaps(html, 'index.html', resources);
  assert.equal((extracted.html.match(/type=["']importmap["']/gi) ?? []).length, 0, 'app importmap tags are removed');
  const scripts = buildMobileMetaAppResourceScripts(resources, extracted.importMap);
  assert.equal((scripts.match(/type="importmap"/g) ?? []).length, 1, 'exactly one merged importmap is emitted');
  const body = /type="importmap">([^<]+)<\/script>/.exec(scripts)?.[1] ?? '';
  const merged = JSON.parse(body);
  assert.equal(merged.imports.three, 'https://cdn.jsdelivr.net/npm/three/build/three.module.js');
  assert.equal(merged.imports.vendor, 'https://preview.test/vendor.js');
  assert.equal(merged.imports['https://metaapp.local/js/app.js'], 'data:text/javascript,export%20default%201');
  assert.equal(merged.scopes['https://metaapp.local/js/'].localdep, 'data:text/javascript,export%20default%201');
  assert.ok(scripts.indexOf('type="importmap"') < scripts.length, 'merged map rides the pre-module resource block');
});

test('single-file MetaApp previews inject the ABC bridge and inline small external scripts', async () => {
  const published: string[] = [];
  const session = createMobileMetaAppPreviewSession(async (url) => new Response(
    String(url).includes('cdn.example')
      ? 'globalThis.library = true;'
      : `<html><head><script src="https://cdn.example/lib.js"></script></head><body><img src="metafile://${'a'.repeat(64)}i0.png"><h1>Preview</h1></body></html>`,
    { status: 200, headers: { 'content-type': 'text/html' } },
  ), async (file) => {
    published.push(file.name);
    return previewPublisher(file);
  });
  try {
    const result = await session.createPreviewSession(previewInput('https://example.com/index.html', 'text/html'));
    assert.ok(result.localPreviewUrl.startsWith('https://preview.test/'));
    assert.ok(!result.localPreviewUrl.startsWith('blob:'));
    assert.ok(!published.some((name) => name.endsWith('external-0.js')));
  } finally {
    session.dispose();
  }
});

test('direct content is preferred and accelerate is only a fallback', async () => {
  const requested: string[] = [];
  const session = createMobileMetaAppPreviewSession(async (url) => {
    requested.push(String(url));
    if (requested.length === 1) throw new TypeError('CORS redirect failed');
    return new Response('<html><body>Fallback works</body></html>', {
      status: 200,
      headers: { 'content-type': 'text/html' },
    });
  }, previewPublisher);
  try {
    await session.createPreviewSession(previewInput(`metafile://${'a'.repeat(64)}i0.zip`, 'text/html'));
    assert.equal(requested.length, 2);
    assert.ok(requested[0].includes('/files/content/'));
    assert.ok(requested[1].includes('/files/accelerate/content/'));
  } finally {
    session.dispose();
  }
});

test('ZIP MetaApp previews inline assets as data URLs so the opaque sandbox frame can read them without cookies', async () => {
  const zip = new JSZip();
  zip.file('index.html', '<html><head><script type="importmap">{"imports":{"three":"https://cdn.jsdelivr.net/npm/three/build/three.module.js"}}</script><link href="assets/app.css" rel="stylesheet"></head><body><script type="module" src="assets/app.js"></script><h1>ZIP app</h1></body></html>');
  zip.file('assets/app.css', 'body { background: url("./cover.png"); }');
  zip.file('assets/app.js', 'console.log("running");');
  zip.file('assets/cover.png', new Uint8Array([137, 80, 78, 71]));
  const bytes = await zip.generateAsync({ type: 'arraybuffer' });
  const published: string[] = [];
  let entryHtml = '';
  const session = createMobileMetaAppPreviewSession(async () => new Response(bytes, {
    status: 200,
    headers: { 'content-type': 'application/zip' },
  }), async (file) => {
    published.push(file.name);
    if (file.name.endsWith('index.html')) entryHtml = new TextDecoder().decode(file.data);
    return previewPublisher(file);
  });
  try {
    const result = await session.createPreviewSession(previewInput('https://example.com/app.zip'));
    assert.ok(result.localPreviewUrl.startsWith('https://preview.test/'));
    assert.ok(!published.some((name) => name.endsWith('assets-app.css')));
    assert.ok(!published.some((name) => name.endsWith('assets-app.js')));
    // Binary assets are inlined too: the preview frame is opaque-origin and its
    // requests to the cookie-gated /files route carry no session cookie (401).
    assert.ok(!published.some((name) => name.endsWith('assets-cover.png')));
    assert.ok(entryHtml.includes('data:image/png;base64,'));
    // Only the HTML entry is published — the frame navigates to it (navigation
    // is same-site and does carry the cookie).
    assert.deepEqual(published.map((name) => name.replace(/^metaapp-[0-9a-f]+-/, '')), ['index.html']);
    assert.equal((entryHtml.match(/type="importmap"/g) ?? []).length, 1, 'published HTML carries exactly one merged importmap');
    assert.ok(entryHtml.includes('cdn.jsdelivr.net/npm/three/build/three.module.js'));
    assert.ok(entryHtml.indexOf('type="importmap"') < entryHtml.indexOf('type="module" src="data:text/javascript'), 'merged importmap precedes the first module script');
    assert.ok(entryHtml.includes('type="module" src="data:text/javascript'));
    assert.ok(entryHtml.includes('globalThis.__idbotsMobileMetaAppResourcesV1'));
  } finally {
    session.dispose();
  }
});

test('ZIP MetaApp previews inline large JSON snapshots instead of publishing them to cookie-gated /files', async () => {
  // MetaReel ships data/videos.json at ~850 KB: over the old 512 KiB inline cap
  // it was published to /files, and the opaque preview frame's fetch() got 401.
  const big = JSON.stringify({ videos: Array.from({ length: 6000 }, (_, i) => ({ pin_id: `${'a'.repeat(64)}i0`, timestamp: i })) });
  assert.ok(big.length > 512 * 1024);
  const zip = new JSZip();
  zip.file('index.html', '<html><body><script src="app.js"></script></body></html>');
  zip.file('app.js', 'fetch("data/videos.json").then(r => r.json());');
  zip.file('data/videos.json', big);
  const bytes = await zip.generateAsync({ type: 'arraybuffer' });
  const published: string[] = [];
  let entryHtml = '';
  const session = createMobileMetaAppPreviewSession(async () => new Response(bytes, {
    status: 200,
    headers: { 'content-type': 'application/zip' },
  }), async (file) => {
    published.push(file.name);
    if (file.name.endsWith('index.html')) entryHtml = new TextDecoder().decode(file.data);
    return previewPublisher(file);
  });
  try {
    await session.createPreviewSession(previewInput('https://example.com/app.zip'));
    assert.deepEqual(published.map((name) => name.replace(/^metaapp-[0-9a-f]+-/, '')), ['index.html']);
    assert.ok(entryHtml.includes('["data/videos.json","data:application/json;charset=utf-8,'), 'large JSON is inlined in the resource map');
  } finally {
    session.dispose();
  }
});

test('multi-page MetaApp previews inject the page-link bridge and resolve sibling files by package path', async () => {
  const zip = new JSZip();
  zip.file('index.html', '<html><head><title>Home</title></head><body><a id="read" href="read.html">Read</a></body></html>');
  zip.file('read.html', '<html><head><title>Read</title></head><body><a id="home" href="index.html">Home</a></body></html>');
  zip.file('assets/app.js', 'console.log(1);');
  const bytes = await zip.generateAsync({ type: 'arraybuffer' });
  const pinId = `${'c'.repeat(64)}i0`;
  let entryHtml = '';
  let readPageHtml = '';
  const session = createMobileMetaAppPreviewSession(async () => new Response(bytes, {
    status: 200,
    headers: { 'content-type': 'application/zip' },
  }), async (file) => {
    const url = `https://preview.test/${file.name}`;
    if (file.name.endsWith('-index.html')) entryHtml = new TextDecoder().decode(file.data);
    if (file.name.endsWith('-read.html')) readPageHtml = new TextDecoder().decode(file.data);
    return url;
  });
  try {
    await session.createPreviewSession({ ...previewInput('https://example.com/multi.zip'), pinId });
    assert.ok(entryHtml.includes('__idbotsMobileMetaAppPageLinksV1'), 'entry page carries the package link bridge');
    assert.ok(entryHtml.includes('idbots-mobile-package-link-request'), 'entry page asks the host for sibling URLs');
    assert.ok(entryHtml.includes('"pagePath":"index.html"'));
    assert.ok(entryHtml.includes('"read.html"'), 'package manifest lists sibling pages');
    assert.ok(readPageHtml.includes('"pagePath":"read.html"'));
    const readUrl = session.resolvePublishedFileUrl(pinId, 'read.html');
    assert.ok(readUrl && readUrl.endsWith('-read.html'));
    assert.equal(session.resolvePublishedFileUrl(pinId, 'missing.html'), undefined);
    assert.equal(session.resolvePublishedFileUrl(`${'d'.repeat(64)}i0`, 'read.html'), undefined);

    const found = handleMobilePackageFileRequest(session, {
      url: `/api/browser/mobile-package-file?pinId=${pinId}&path=read.html`,
    });
    assert.equal(found?.status, 200);
    assert.equal((found?.body as { ok: boolean; data: { url: string } }).data.url, readUrl);
    const missing = handleMobilePackageFileRequest(session, {
      url: `/api/browser/mobile-package-file?pinId=${pinId}&path=missing.html`,
    });
    assert.equal(missing?.status, 404);
    assert.equal((missing?.body as { code: string }).code, 'not_found');
    const wrongMethod = handleMobilePackageFileRequest(session, {
      url: `/api/browser/mobile-package-file?pinId=${pinId}&path=read.html`,
      method: 'POST',
    });
    assert.equal(wrongMethod?.status, 405);
    assert.equal(handleMobilePackageFileRequest(session, { url: '/api/browser/runtime' }), null);
    assert.equal(handleMobilePackageFileRequest(session, { url: '/api/browser/mobile-package-file' })?.status, 404);
    const script = buildMobileMetaAppPageLinksScript({
      pinId,
      pagePath: 'read.html',
      packagePaths: ['index.html', 'read.html'],
    });
    assert.ok(script.includes('__idbotsMobileMetaAppPageLinksV1'));
    assert.ok(script.includes('idbots-mobile-package-link-request'));
  } finally {
    session.dispose();
  }
});

test('mobile Browser system Back pops overlays and tab history before leaving to Chat', () => {
  const calls: string[] = [];
  const state: NonNullable<MobileBrowserShellWindow['state']> = {
    tabsPanelOpen: true,
    menuOpen: true,
    historyIndex: 2,
    current: { uri: 'metaapp://example' },
  };
  const shell: MobileBrowserShellWindow = {
    state,
    closeTabsPanel: () => calls.push('closeTabsPanel'),
    closeBrowserMenu: () => calls.push('closeBrowserMenu'),
    closeOwnerPanel: () => calls.push('closeOwnerPanel'),
    goBack: () => calls.push('goBack'),
    navigateTo: (uri) => calls.push(`navigateTo:${uri}`),
  };

  assert.equal(applyMobileBrowserBack(shell), true);
  assert.deepEqual(calls, ['closeTabsPanel', 'closeBrowserMenu', 'closeOwnerPanel']);

  calls.length = 0;
  state.tabsPanelOpen = false;
  state.menuOpen = false;
  assert.equal(applyMobileBrowserBack(shell), true, 'a tab with history goes back instead of leaving');
  assert.deepEqual(calls, ['goBack']);

  calls.length = 0;
  state.historyIndex = 0;
  assert.equal(applyMobileBrowserBack(shell), true, 'a resource at the history origin exits to the start page');
  assert.deepEqual(calls, ['navigateTo:']);

  calls.length = 0;
  state.current = null;
  assert.equal(applyMobileBrowserBack(shell), false, 'the start page falls through to the app root Back');
  assert.deepEqual(calls, []);

  assert.equal(resolveMobileBrowserBack({ overlayOpen: false, canGoBack: false, hasResource: true }), 'show-welcome');
  assert.equal(resolveMobileBrowserBack({ overlayOpen: false, canGoBack: false, hasResource: false }), 'leave-browser');
  assert.equal(readMobileBrowserBackSnapshot({ state: { status: 'error' } }).hasResource, true);
  assert.equal(readMobileBrowserBackSnapshot({ state: { status: 'loading' } }).hasResource, true);
  assert.equal(readMobileBrowserBackSnapshot({ state: { historyIndex: 1 } }).canGoBack, true);
  assert.equal(readMobileBrowserBackSnapshot({ state: { drawerOpen: true } }).overlayOpen, true);

  // agent-browser-ui toggles [data-browser-reload-popover] hidden directly without a state boolean.
  const reloadCalls: string[] = [];
  const shellWithReloadPopover: MobileBrowserShellWindow = {
    state: { historyIndex: 1, current: { uri: 'metaapp://example' } },
    document: {
      querySelector: (selector: string) => (selector === '[data-browser-reload-popover]:not([hidden])' ? {} : null),
    },
    closeReloadPopover: () => reloadCalls.push('closeReloadPopover'),
    goBack: () => reloadCalls.push('goBack'),
  };
  assert.equal(readMobileBrowserBackSnapshot(shellWithReloadPopover).overlayOpen, true);
  assert.equal(applyMobileBrowserBack(shellWithReloadPopover), true);
  assert.deepEqual(reloadCalls, ['closeReloadPopover']);
});

test('mobile Browser request queue defers open-uri until browser-ready and preserves unsent order', () => {
  const queue = createMobileBrowserRequestQueue();
  const sent: string[] = [];

  // Even when a caller could post to a mounted iframe contentWindow, readiness gates dispatch.
  const early1 = queue.submit({ nonce: 1, uri: 'metaapp://first' }, (req) => {
    sent.push(req.uri);
    return true;
  });
  assert.deepEqual(early1, { duplicate: false, dispatched: false });
  assert.equal(sent.length, 0);
  assert.equal(queue.pendingCount(), 1);

  const dup = queue.submit({ nonce: 1, uri: 'metaapp://first' }, () => true);
  assert.deepEqual(dup, { duplicate: true, dispatched: false });
  assert.equal(queue.pendingCount(), 1);

  queue.submit({ nonce: 2, uri: 'metaapp://second' }, () => true);
  queue.submit({ nonce: 3, uri: 'metaapp://third' }, () => true);
  assert.equal(queue.pendingCount(), 3);

  // Mid-flush transport failure keeps the failing request and everything behind it in FIFO order.
  queue.setReady(true);
  const partialCount = queue.flush((req) => {
    if (req.uri === 'metaapp://second') return false;
    sent.push(req.uri);
    return true;
  });
  assert.equal(partialCount, 1);
  assert.deepEqual(sent, ['metaapp://first']);
  assert.equal(queue.isReady(), false);
  assert.equal(queue.pendingCount(), 2);

  queue.setReady(true);
  const remainingCount = queue.flush((req) => {
    sent.push(req.uri);
    return true;
  });
  assert.equal(remainingCount, 2);
  assert.deepEqual(sent, ['metaapp://first', 'metaapp://second', 'metaapp://third']);
  assert.equal(queue.pendingCount(), 0);

  // Once ready, new requests dispatch immediately.
  const live = queue.submit({ nonce: 4, uri: 'metaapp://fourth' }, (req) => {
    sent.push(req.uri);
    return true;
  });
  assert.deepEqual(live, { duplicate: false, dispatched: true });
  assert.deepEqual(sent, ['metaapp://first', 'metaapp://second', 'metaapp://third', 'metaapp://fourth']);
});

test('mobile Browser advertises read-only features and rejects trusted NFT actions', async () => {
  const host = globalThis as unknown as { window?: unknown };
  const previous = host.window;
  host.window = {
    electron: {
      metabot: { list: async () => ({ success: true, list: [] }) },
      userIdentity: { get: async () => ({ success: true, identity: null }) },
    },
  };
  try {
    const browser = createMobileBrowserHost();
    const runtime = await browser.handle({ url: '/api/browser/runtime' });
    assert.equal(runtime.status, 200);
    const runtimeData = (runtime.body as { data: { features: Record<string, boolean> } }).data;
    assert.equal(runtimeData.features.nftBuy, false);
    assert.equal(runtimeData.features.mrc721Buy, false);
    assert.equal(runtimeData.features.privateChat, false);
    const action = await browser.handle({
      url: '/api/browser/actions',
      method: 'POST',
      body: { kind: 'nft-buy', resourceUri: 'pin://example' },
    });
    assert.equal(action.body.ok, false);
    assert.equal((action.body as { code: string }).code, 'unsupported_method');
    browser.dispose();
  } finally {
    if (previous) host.window = previous;
    else delete host.window;
  }
});


test('mobile Browser resolves tenant HTML artifacts through a signed preview-file URL', async () => {
  const host = globalThis as unknown as { window?: unknown };
  const previous = host.window;
  host.window = {
    idbotsMobile: { isMobile: true },
    electron: {
      gateway: {
        fileSign: async ({ path, disposition }: { path: string; disposition: string }) => ({
          url: `/gateway/v1/files/${path.endsWith('.html') ? 'signed-html' : 'unexpected'}`,
          expiresAt: 0,
          size: 128,
          mime: disposition === 'inline' ? 'text/html' : 'application/octet-stream',
        }),
      },
      metabot: { list: async () => ({ success: true, list: [] }) },
      userIdentity: { get: async () => ({ success: true, identity: null }) },
    },
  };
  try {
    const browser = createMobileBrowserHost();
    const resolved = await browser.handle({
      url: `/api/browser/resolve?uri=${encodeURIComponent('preview-file://localhost/data/workspace/today-inspiration.html')}`,
    });
    assert.equal(resolved.status, 200);
    assert.equal(resolved.body.ok, true);
    const data = resolved.body.data as {
      renderer: { type: string; url: string; contentType: string };
    };
    assert.equal(data.renderer.type, 'html-iframe');
    assert.equal(data.renderer.url, '/files/signed-html');
    assert.equal(data.renderer.contentType, 'text/html; charset=utf-8');
    browser.dispose();
  } finally {
    clearLocalFileUrlCache();
    if (previous) host.window = previous;
    else delete host.window;
  }
});


class LegacyWebViewURL extends URL {
  constructor(input: string | URL, base?: string | URL) {
    super(input, base);
    const match = String(input).match(/^(?:map|metaapp|metafile|metaid|pin|preview-file|preview-metaapp):\/\/(.*)$/i);
    if (!match) return;
    const remainder = match[1].split(/[?#]/, 1)[0];
    for (const [name, value] of Object.entries({
      host: '',
      hostname: '',
      password: '',
      pathname: `//${remainder}`,
      port: '',
      username: '',
    })) {
      Object.defineProperty(this, name, { configurable: true, value, writable: true });
    }
  }
}

test('legacy WebView URL compatibility restores MetaWeb URI parsing end to end', () => {
  const OriginalURL = globalThis.URL;
  const pinId = 'f26e03d04868fa86ec633577e6e8958785b872561d96bb84f0cc9d273ce162f0i0';
  try {
    globalThis.URL = LegacyWebViewURL;
    assert.equal(new URL(`pin://${pinId}`).hostname, '');
    installLegacyWebViewUrlCompatibility();
    assert.equal(parsePinUri(`pin://${pinId}`).pinId, pinId);
    assert.equal(parsePinUri(`pin://${pinId}?version=3`).historyIndex, 3);
    assert.equal(parseMapUri(`map://simplebuzz/pin/${pinId}`).pinId, pinId);
    assert.equal(parsePreviewFileUri('preview-file://localhost/data/report.html').path, '/data/report.html');
    assert.throws(() => parsePinUri(`pin://${pinId}/unexpected`), /path component/u);
    const parsed = new URL(`pin://user:password@${pinId}:99/path`);
    assert.equal(parsed.username, 'user');
    assert.equal(parsed.password, 'password');
    assert.equal(parsed.port, '99');
    assert.equal(parsed.pathname, '/path');
    assert.equal(new URL('https://example.com/a').hostname, 'example.com');
  } finally {
    globalThis.URL = OriginalURL;
  }
});

test('legacy WebView compatibility script is self-contained and injects before app scripts', () => {
  const sandbox = { URL: LegacyWebViewURL } as { URL: typeof URL };
  vm.createContext(sandbox);
  vm.runInContext(buildLegacyWebViewUrlCompatibilityScript(), sandbox);
  const pinId = `${'b'.repeat(64)}i0`;
  const parsed = vm.runInContext(`new URL('metaapp://${pinId}')`, sandbox) as URL;
  assert.equal(parsed.hostname, pinId);
  assert.equal(parsed.pathname, '');
  const html = injectLegacyWebViewUrlCompatibilityHtml('<html><head><script src="app.js"></script></head></html>');
  assert.ok(html.indexOf('__idbotsLegacyWebViewUrlCompatibility') < html.indexOf('src="app.js"'));
  assert.equal(injectLegacyWebViewUrlCompatibilityHtml(html), html);
});


test('dynamic document fetches execute against opaque resource maps from a nested JS directory', async () => {
  const runtime = globalThis as typeof globalThis & { __idbotsMobileMetaAppResourcesV1?: Map<string, string> };
  const previous = runtime.__idbotsMobileMetaAppResourcesV1;
  runtime.__idbotsMobileMetaAppResourcesV1 = new Map([
    ['originals/01.md', `data:text/markdown;charset=utf-8,${encodeURIComponent('# Chapter one')}`],
  ]);
  try {
    const source = rewriteMobileMetaAppJavaScript(
      'export async function load(chapter) { const response = await fetch(`originals/${chapter.source}`); return response.text(); }',
      'js/original.js',
      runtime.__idbotsMobileMetaAppResourcesV1,
    );
    const module = await import(`data:text/javascript;charset=utf-8,${encodeURIComponent(source)}`);
    assert.equal(await module.load({ source: '01.md' }), '# Chapter one');
  } finally {
    if (previous) runtime.__idbotsMobileMetaAppResourcesV1 = previous;
    else delete runtime.__idbotsMobileMetaAppResourcesV1;
  }
});

test('publishing a MetaApp preview on a desktop node scopes the upload to ?node=', async () => {
  // A phone connected to a Desktop IDBots (desktop node) loads /app/?node=d_...
  // The control plane routes POST /upload to the target node only when the
  // request carries ?node=d_...; without it a desktop-only account gets
  // NO_TENANT, so every MetaApp preview page upload fails and the MetaApp
  // cannot open from the phone Browser. Guard that publishMobilePreviewFile
  // forwards the active node on the upload URL.
  const host = globalThis as unknown as {
    window?: unknown;
    location?: unknown;
    XMLHttpRequest?: unknown;
  };
  const previousWindow = host.window;
  const previousLocation = host.location;
  const previousXhr = host.XMLHttpRequest;
  const uploadedUrls: string[] = [];
  host.location = { search: '?node=d_mac001', origin: 'https://app.idbots.world' };
  host.XMLHttpRequest = class {
    upload = { onprogress: null as null | ((event: { lengthComputable: boolean; loaded: number; total: number }) => void) };
    status = 0;
    responseText = '';
    onload: null | (() => void) = null;
    onerror: null | (() => void) = null;
    onabort: null | (() => void) = null;
    open(_method: string, url: string) { uploadedUrls.push(url); }
    setRequestHeader() {}
    send(body: Blob) {
      setTimeout(() => {
        this.status = 200;
        this.responseText = JSON.stringify({ path: '/data/workspace/uploads/2026-12-21/x-index.html', size: body.size, mime: body.type });
        this.onload?.();
      }, 1);
    }
  };
  host.window = {
    location: { search: '?node=d_mac001', origin: 'https://app.idbots.world' },
    idbotsMobile: { isMobile: true },
    electron: {
      gateway: {
        fileSign: async ({ path }: { path: string }) => ({
          url: `/gateway/v1/files/signed-token?path=${encodeURIComponent(path)}`,
          expiresAt: Date.now() + 600_000,
          size: 12,
          mime: 'text/html',
        }),
      },
    },
  };
  try {
    const { publishMobilePreviewFile } = await import('../src/mobile/app/browser/mobilePreviewPublisher.ts');
    const published = await publishMobilePreviewFile(
      {
        name: 'metaapp-index.html',
        data: new TextEncoder().encode('<html>ok</html>'),
        mime: 'text/html',
      },
      { useMockEndpoint: false },
    );
    assert.equal(uploadedUrls.length, 1);
    assert.equal(uploadedUrls[0], '/upload?node=d_mac001&name=metaapp-index.html');
    assert.ok(published.startsWith('/files/'), 'signed preview URL is rewritten to the same-origin /files route');
  } finally {
    if (previousWindow === undefined) delete host.window; else host.window = previousWindow;
    if (previousLocation === undefined) delete host.location; else host.location = previousLocation;
    if (previousXhr === undefined) delete host.XMLHttpRequest; else host.XMLHttpRequest = previousXhr;
  }
});

test('single-file MetaApp previews preserve blocking external script execution order without injecting defer', async () => {
  let publishedHtml = '';
  const session = createMobileMetaAppPreviewSession(async (url) => {
    const target = String(url);
    if (target.endsWith('/sync-lib.js')) {
      return new Response('window.SyncLib = { ready: true };', {
        status: 200,
        headers: { 'content-type': 'application/javascript' },
      });
    }
    if (target.endsWith('/deferred-lib.js')) {
      return new Response('window.DeferredLib = true;', {
        status: 200,
        headers: { 'content-type': 'application/javascript' },
      });
    }
    return new Response(
      '<html><head>'
        + '<script src="https://cdn.example/sync-lib.js"></script>'
        + '<script src="https://cdn.example/deferred-lib.js" defer></script>'
        + '</head><body><script>window.boot(window.SyncLib);</script></body></html>',
      { status: 200, headers: { 'content-type': 'text/html' } },
    );
  }, async (file) => {
    if (file.mime === 'text/html') {
      publishedHtml = new TextDecoder().decode(file.data);
    }
    return previewPublisher(file);
  });
  try {
    await session.createPreviewSession(previewInput('https://example.com/order.html', 'text/html'));
    assert.ok(publishedHtml.length > 0, 'entry HTML must be published');
    assert.ok(!publishedHtml.includes('https://cdn.example/'), 'external scripts must be localized');
    const externalScriptTags = [...publishedHtml.matchAll(/<script\b[^>]*\bsrc\s*=\s*["']data:text\/javascript[^"']*["'][^>]*>/giu)].map((m) => m[0]);
    assert.equal(externalScriptTags.length, 2, 'both localized external script tags must remain present');
    assert.ok(!/\bdefer\b/i.test(externalScriptTags[0]), 'blocking external script must not gain an injected defer attribute');
    assert.ok(/\bdefer\b/i.test(externalScriptTags[1]), 'author-declared defer attribute must be preserved');
    const syncIndex = publishedHtml.indexOf(externalScriptTags[0]);
    const inlineIndex = publishedHtml.indexOf('window.boot(window.SyncLib)');
    assert.ok(syncIndex >= 0 && inlineIndex > syncIndex, 'blocking external script must precede dependent inline script');
  } finally {
    session.dispose();
  }
});

test('MobileBrowserErrorBanner renders localized retry action and MobileBrowserScreen resets srcDoc on retry', async () => {
  const { MobileBrowserErrorBanner } = await import('../src/mobile/app/browser/MobileBrowserScreen.tsx');
  const { mobileI18n } = await import('../src/mobile/i18n.ts');
  const previousLang = mobileI18n.getLanguage();
  try {
    for (const [lang, expectedRetry] of [['en', 'Retry'], ['zh', '重试']] as const) {
      mobileI18n.setLanguage(lang);
      const html = renderToStaticMarkup(
        React.createElement(MobileBrowserErrorBanner, {
          error: 'Browser failed',
          errorReason: 'Browser runtime did not signal readiness within 8 seconds.',
          onRetry: () => {},
        }),
      );
      assert.ok(html.includes('data-testid="mobile-browser-error"'));
      assert.ok(html.includes('data-testid="mobile-browser-error-reason"'));
      assert.ok(html.includes('data-testid="mobile-browser-retry"'));
      assert.ok(html.includes(expectedRetry), `expected ${lang} retry copy ${expectedRetry}`);
    }
  } finally {
    mobileI18n.setLanguage(previousLang);
  }

  const screenSource = readFileSync(new URL('../src/mobile/app/browser/MobileBrowserScreen.tsx', import.meta.url), 'utf8');
  assert.match(screenSource, /const retrySurface = useCallback\([\s\S]*srcDocRef\.current = null;[\s\S]*setSrcDoc\(null\);[\s\S]*setRetryNonce\(/);
  assert.match(screenSource, /<iframe[\s\S]*key=\{retryNonce\}/);
  assert.match(screenSource, /<MobileBrowserErrorBanner[^>]*onRetry=\{retrySurface\}/);
});

test('large raster images are downscaled to WebP before inlining so image-heavy packages stay self-contained', async () => {
  const bigPng = new Uint8Array(600 * 1024);
  bigPng.set([137, 80, 78, 71]);
  const zip = new JSZip();
  zip.file('index.html', '<html><body><img src="assets/fig.png"></body></html>');
  zip.file('assets/fig.png', bigPng);
  const bytes = await zip.generateAsync({ type: 'arraybuffer' });
  const g = globalThis as any;
  const prevBitmap = g.createImageBitmap;
  const prevCanvas = g.OffscreenCanvas;
  const shrunk = new Uint8Array([82, 73, 70, 70]);
  g.createImageBitmap = async () => ({ width: 1536, height: 1024, close() {} });
  g.OffscreenCanvas = class {
    constructor(public width: number, public height: number) {}
    getContext() { return { drawImage() {} }; }
    async convertToBlob() { return { type: 'image/webp', arrayBuffer: async () => shrunk.buffer }; }
  };
  const published: string[] = [];
  let entryHtml = '';
  const session = createMobileMetaAppPreviewSession(async () => new Response(bytes, {
    status: 200,
    headers: { 'content-type': 'application/zip' },
  }), async (file) => {
    published.push(file.name);
    if (file.name.endsWith('index.html')) entryHtml = new TextDecoder().decode(file.data);
    return previewPublisher(file);
  });
  try {
    await session.createPreviewSession(previewInput('https://example.com/app.zip'));
    assert.deepEqual(published.map((name) => name.replace(/^metaapp-[0-9a-f]+-/, '')), ['index.html']);
    assert.ok(entryHtml.includes('data:image/webp;base64,'), 'large figure should be inlined as a shrunk WebP data URL');
    assert.ok(!entryHtml.includes('data:image/png;base64,'), 'the oversized PNG must not be inlined as-is');
  } finally {
    session.dispose();
    if (prevBitmap === undefined) delete g.createImageBitmap; else g.createImageBitmap = prevBitmap;
    if (prevCanvas === undefined) delete g.OffscreenCanvas; else g.OffscreenCanvas = prevCanvas;
  }
});

test('P1-13: mobile MetaApp preview percent-encodes data URL delimiters, scopes external script rewrites, enforces inline budget, and processes .htm files', async () => {
  const zip = new JSZip();
  zip.file(
    'index.htm',
    `<html><head><link rel='stylesheet' href='style.css'><script src='app.js'></script><script src="https://cdn.example/sdk.js"></script></head><body><a href="https://cdn.example/sdk.js">Docs</a><p data-url="https://cdn.example/sdk.js">https://cdn.example/sdk.js</p></body></html>`,
  );
  zip.file('app.js', "const msg = 'hello (world)!*'; console.log(msg);");
  zip.file('style.css', 'body { background: url(icon.svg); }');
  zip.file('icon.svg', '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
  const bytes = await zip.generateAsync({ type: 'arraybuffer' });
  let entryHtml = '';
  const published: string[] = [];
  const session = createMobileMetaAppPreviewSession(async (url) => {
    if (String(url) === 'https://cdn.example/sdk.js') {
      return new Response("window.sdk = 'ok(1)';", { status: 200, headers: { 'content-type': 'text/javascript' } });
    }
    return new Response(bytes, { status: 200, headers: { 'content-type': 'application/zip' } });
  }, async (file) => {
    published.push(file.name);
    if (file.name.endsWith('index.htm')) entryHtml = new TextDecoder().decode(file.data);
    return previewPublisher(file);
  });
  try {
    const res = await session.createPreviewSession({
      ...previewInput('https://example.com/htm-app.zip'),
      indexFile: 'index.htm',
    });
    assert.ok(res.localPreviewUrl.startsWith('https://preview.test/'), '.htm entry must publish cleanly');
    assert.ok(entryHtml.includes('globalThis.__idbotsMobileMetaAppResourcesV1'), '.htm entry must receive resource scripts like .html');
    // Delimiters inside single-quoted `<script src='...'>` must be percent-encoded.
    const appScriptMatch = entryHtml.match(/<script src='(data:text\/javascript;charset=utf-8,[^']*)'><\/script>/);
    assert.ok(appScriptMatch, "single-quoted <script src='data:...'> must stay intact even when JS contains single quotes and parens");
    assert.ok(appScriptMatch[1].includes('%27') && appScriptMatch[1].includes('%28') && appScriptMatch[1].includes('%29'));
    // External script rewrite must ONLY rewrite `<script src="...">`, leaving `<a href>` and text intact!
    assert.ok(entryHtml.includes('<script src="data:text/javascript;charset=utf-8,'), 'external script src should be localized');
    assert.ok(entryHtml.includes('<a href="https://cdn.example/sdk.js">Docs</a>'), 'link href mentioning the same URL must NOT be rewritten');
    assert.ok(entryHtml.includes('>https://cdn.example/sdk.js</p>'), 'prose mentioning the same URL must NOT be rewritten');
  } finally {
    session.dispose();
  }

  // Cumulative inline byte budget: 8 binary files of 1.6 MiB each would exceed 10 MiB once base64-encoded,
  // so overflow files must spill to publish() instead of blowing the 25 MB HTML upload limit.
  const budgetZip = new JSZip();
  budgetZip.file('index.html', '<html><body><p>Big gallery</p></body></html>');
  const chunk = new Uint8Array(1_600_000);
  for (let i = 0; i < 7; i += 1) {
    budgetZip.file(`assets/blob-${i}.bin`, chunk);
  }
  const budgetBytes = await budgetZip.generateAsync({ type: 'arraybuffer', compression: 'DEFLATE' });
  const spilled: string[] = [];
  let budgetEntryBytes = 0;
  const budgetSession = createMobileMetaAppPreviewSession(async () => new Response(budgetBytes, {
    status: 200,
    headers: { 'content-type': 'application/zip' },
  }), async (file) => {
    spilled.push(file.name);
    if (file.name.endsWith('index.html')) budgetEntryBytes = file.data.byteLength;
    return previewPublisher(file);
  });
  try {
    await budgetSession.createPreviewSession(previewInput('https://example.com/budget.zip'));
    assert.ok(
      spilled.some((name) => name.includes('assets-blob-')),
      'assets beyond cumulative inline budget must spill to publish() instead of inflating HTML past 25 MB',
    );
    assert.ok(
      budgetEntryBytes < 24 * 1024 * 1024,
      `entry HTML (${budgetEntryBytes} bytes) must stay comfortably below the 25 MB upload limit`,
    );
  } finally {
    budgetSession.dispose();
  }
});
