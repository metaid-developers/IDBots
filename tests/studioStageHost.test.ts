import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createStudioStageHost, isStudioStageUri, stageReportAllowed, readStageMessage, visibleStageSession, isStudioBrowserVisible,
} from '../src/renderer/features/botBrowser/studioStageHost';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { closeCatalog, openCatalog, StudioCatalogContext, type CatalogTab } from '../src/renderer/features/botBrowser/studioCatalog';
import MetaAppsManager from '../src/renderer/components/metaapps/MetaAppsManager';
import { getCommunityMetaAppsEmptyState } from '../src/renderer/components/metaapps/metaAppPresentation.js';
import { i18nService } from '../src/renderer/services/i18n';

const stage = 'preview-metaapp://localhost/app/live-stage/default-123/stage.html';
const genesis = 'preview-metaapp://localhost/app/reports/genesis-abc.html';
const legacy = 'preview-metaapp://localhost/app/reports/live-stage-turn.html';
const page = 'preview-metaapp://localhost/app/reports/result.html';
const url = 'http://127.0.0.1:1234/browser-cache/metaapp-preview/local-preview-123/stage.html';
const show = { select: true, activate: true };
const background = { select: false, activate: false };
const owner = { botId: 7, sessionId: 'studio-a' };

test('Studio only attaches page marks from a visible browser at submit time', () => {
  const host = createStudioStageHost();
  const visible = (pane = true) => isStudioBrowserVisible(host.getSnapshot(), pane);
  assert.equal(visible(), false);
  host.showBrowser();
  assert.equal(visible(), true);
  assert.equal(visible(false), false, 'another workspace pane covers the browser');
  host.showStage();
  assert.equal(host.getSnapshot().browserOpen, true);
  assert.equal(visible(), false, 'a background tab stays mounted');
  host.showBrowser();
  host.closeBrowser();
  assert.equal(visible(), false, 'a collapsed browser can still have marks');
  host.showBrowser();
  assert.equal(visible(), true);
  host.setEnabled(false);
  assert.equal(visible(), true, 'the browser remains usable with Live Stage disabled');
});

test('the Studio header opens each directory once and keeps separate local browsing positions', () => {
  const apps = openCatalog([], 'metaapps');
  apps[0].position.query = 'reader';
  apps[0].position.scrollTop = 150;
  const both = openCatalog(apps, 'myBots');
  assert.deepEqual(both.map(tab => tab.id), ['metaapps', 'myBots']);
  assert.deepEqual(both[1].position, {});
  assert.equal(openCatalog(both, 'metaapps'), both);
  assert.equal(openCatalog(both, 'browser'), both);
  assert.equal(openCatalog(both, 'tasks'), both);
  assert.deepEqual(both[0].position, { query: 'reader', scrollTop: 150 });
});

test('Meta Apps starts on chain community, restores My Apps across visits and resets on close', () => {
  const render = (tab: CatalogTab | null) => renderToStaticMarkup(
    createElement(StudioCatalogContext.Provider, { value: tab }, createElement(MetaAppsManager)),
  );
  const community = getCommunityMetaAppsEmptyState(i18nService.getLanguage()).title;
  const apps = openCatalog([], 'metaapps');
  assert.ok(render(null).includes(community));
  assert.ok(render(apps[0]).includes(community));

  apps[0].position.section = 'myApps';
  const both = openCatalog(apps, 'myBots');
  const restored = render(openCatalog(both, 'metaapps')[0]);
  assert.ok(restored.includes(i18nService.t('myAppsPublish')));
  assert.ok(!restored.includes(community));

  const closed = closeCatalog(both, 'metaapps', 'metaapps');
  assert.ok(render(openCatalog(closed.tabs, 'metaapps')[1]).includes(community));
});

test('closing a directory selects its neighbour, preserves a background view, and forgets closed state', () => {
  const both = openCatalog(openCatalog([], 'metaapps'), 'myBots');
  both[1].position.query = 'example';
  assert.equal(closeCatalog(both, 'browser', 'myBots').pane, 'browser');
  assert.equal(closeCatalog(both, 'myBots', 'metaapps').pane, 'myBots');
  assert.equal(closeCatalog(both, 'metaapps', 'metaapps').pane, 'myBots');
  const left = closeCatalog(both, 'myBots', 'myBots');
  assert.equal(left.pane, 'metaapps');
  assert.equal(closeCatalog(left.tabs, left.pane, 'myBots').tabs, left.tabs);
  assert.deepEqual(openCatalog(left.tabs, 'myBots')[1].position, {});
  assert.deepEqual(closeCatalog(left.tabs, left.pane, 'metaapps'), { tabs: [], pane: 'browser' });
});

test('the Studio frame has a private renderer handle and never appears in the browser list', async () => {
  const host = createStudioStageHost(async () => url);
  const frame = await host.ensure(owner, stage, show);
  const result = host.result(owner, 'open-tab');
  assert.equal(result.openedTabId, frame.id);
  assert.equal(result.activeTab?.id, frame.id);
  assert.deepEqual(result.tabs, []);
  const lookup = { action: 'get-tab-info', tabId: frame.id, role: 'stage', background: true } as const;
  let delivered = false;
  const firstPatch = host.frameInfo(lookup).then(result => { delivered = true; return result; });
  await Promise.resolve();
  assert.equal(delivered, false);
  host.ready(frame.id);
  assert.deepEqual((await firstPatch).info?.current, { renderer: { type: 'html-iframe', url } });
  await assert.rejects(host.frameInfo({ ...lookup, background: false }));
  await assert.rejects(host.frameInfo({ ...lookup, action: 'close-tab' }));
  await assert.rejects(host.frameInfo({ ...lookup, role: 'showcase' }));
  assert.equal((await host.frameInfo({ ...lookup, tabId: 1 })).info, null);
});

test('only a replacement document of the selected Twin asks for redelivery, without stealing focus', async () => {
  const host = createStudioStageHost(async () => url);
  const draft = await host.ensure({ botId: owner.botId }, stage, show);
  assert.equal(host.ready(draft.id), null);
  assert.equal(host.ready(draft.id), null);
  const current = await host.ensure(owner, stage, show);
  host.showBrowser();
  assert.equal(host.ready(current.id), owner.sessionId);
  assert.equal(host.getSnapshot().mode, 'browser');
  const other = await host.ensure({ botId: 8, sessionId: 'other' }, stage, background);
  assert.equal(host.ready(other.id), null);
  assert.equal(host.ready(other.id), null);
  host.setEnabled(false);
  assert.equal(host.ready(current.id), null);
  const welcome = await host.ensure(owner, genesis, show);
  host.setEnabled(true);
  assert.equal(host.ready(welcome.id), null);
  assert.equal(host.ready(welcome.id), null);
  assert.equal(host.ready(current.id), null);
});

test('a draft and chapters of one Twin share exactly one frame, different Twins do not', async () => {
  let resolutions = 0;
  const host = createStudioStageHost(async () => { resolutions++; return url; });
  const [draft, live] = await Promise.all([
    host.ensure({ botId: owner.botId }, stage, show), host.ensure(owner, stage, show),
  ]);
  assert.equal(resolutions, 1);
  assert.equal(live.id, draft.id);
  const second = await host.ensure({ ...owner, sessionId: 'chapter-2' }, stage, show);
  const other = await host.ensure({ botId: 12, sessionId: 'b' }, stage, background);
  assert.equal(second.id, live.id);
  assert.notEqual(other.id, second.id);
  assert.equal(host.getSnapshot().selectedId, second.id);
  assert.equal(host.getSnapshot().sessionId, 'chapter-2');
  assert.equal(host.result(owner, 'get-tabs').activeTab, null);
  assert.equal(host.result({ ...owner, sessionId: 'chapter-2' }, 'get-tabs').activeTab?.id, second.id);
  assert.equal(host.getSnapshot().frames.length, 2);
});

test('a foreign background chapter cannot replace the selected Twin stage', async () => {
  const host = createStudioStageHost(async () => url);
  const selected = await host.ensure(owner, stage, show);
  const replacement = stage.replace('default-123', 'default-456');
  await assert.rejects(
    host.ensure({ ...owner, sessionId: 'studio-b' }, replacement, background),
    /cannot replace another session/,
  );
  const retained = host.getSnapshot();
  assert.equal(retained.selectedId, selected.id);
  assert.equal(retained.sessionId, owner.sessionId);
  assert.equal(retained.frames.find(frame => frame.id === selected.id)?.uri, stage);

  const ownReplacement = await host.ensure(owner, replacement, background);
  assert.equal(host.getSnapshot().selectedId, ownReplacement.id);
  assert.equal(host.getSnapshot().sessionId, owner.sessionId);
});

test('card dedup requires a visible, ready frame for the foreground session', async () => {
  const host = createStudioStageHost(async () => url);
  const frame = await host.ensure(owner, stage, show);
  const active = (present = true, id = owner.sessionId) => visibleStageSession(host.getSnapshot(), present, id);
  assert.equal(active(), null);
  host.ready(frame.id);
  assert.equal(active(), owner.sessionId);
  assert.equal(active(false), null);
  assert.equal(active(true, 'old-session'), null);
  host.showBrowser();
  assert.equal(active(), null);
  assert.equal(host.result(owner, 'get-tabs').activeTab, null);
  host.showStage();
  assert.equal(active(), owner.sessionId);
  host.failed(frame.id);
  assert.equal(active(), null);
  const replacement = await host.ensure(owner, stage, show);
  assert.notEqual(replacement.id, frame.id);
  host.ready(frame.id);
  assert.equal(active(), null);
});

test('delayed materialization never covers the page selected while it was loading', async () => {
  let done!: (url: string) => void;
  const host = createStudioStageHost(() => new Promise(resolve => { done = resolve; }));
  const creation = host.ensure(owner, stage, show);
  host.showBrowser();
  done(url);
  const frame = await creation;
  assert.equal(host.getSnapshot().mode, 'browser');
  assert.equal(host.getSnapshot().selectedId, frame.id);
  host.showStage();
  assert.equal(host.result(owner, 'get-tabs').activeTab?.id, frame.id);
});

test('only Live Stage is pinned and hiding Browser keeps its host and the same stage ready', async () => {
  const host = createStudioStageHost(async () => url);
  await host.ensure(owner, stage, show);
  const id = host.getSnapshot().selectedId!;
  host.ready(id);
  assert.equal(host.getSnapshot().browserOpen, false);
  host.showBrowser();
  assert.equal(host.getSnapshot().browserOpen, true);
  host.showStage();
  assert.equal(host.getSnapshot().browserOpen, true, 'selecting the stage keeps Browser in the header');
  host.closeBrowser();
  assert.equal(host.getSnapshot().browserOpen, false);
  host.showBrowser();
  host.closeBrowser();
  assert.equal(host.getSnapshot().mode, 'stage');
  assert.equal(host.getSnapshot().selectedId, id);
  assert.equal(visibleStageSession(host.getSnapshot(), true, owner.sessionId), owner.sessionId);
  await host.ensure(owner, stage, background);
  assert.equal(host.getSnapshot().browserOpen, false, 'an activity refresh cannot reopen Browser');
  host.setEnabled(false);
  host.closeBrowser();
  assert.equal(host.getSnapshot().mode, 'browser', 'the last usable surface cannot be dismissed');
  host.setEnabled(true);
  assert.equal(host.getSnapshot().browserOpen, false, 'a temporary fallback is not a manual open');
});

test('turning off the stage keeps the browser usable and releases the unidentified boot frame', async () => {
  const host = createStudioStageHost(async () => url);
  const draft = await host.ensure({}, stage, show);
  const pending = host.frameInfo({ action: 'get-tab-info', role: 'stage', tabId: draft.id, background: true });
  host.setEnabled(false);
  await host.ensure(owner, stage, show);
  assert.equal((await pending).info, null);
  assert.equal(host.getSnapshot().frames.length, 1);
  assert.equal(host.getSnapshot().mode, 'browser');
  host.showStage();
  assert.equal(host.getSnapshot().mode, 'browser');
  host.setEnabled(true);
  assert.equal(host.getSnapshot().mode, 'stage');
  assert.equal(host.getSnapshot().sessionId, owner.sessionId);
});

test('only local materialized, legacy and Genesis entries can become Studio frames', async () => {
  for (const uri of [stage, legacy, genesis]) assert.ok(isStudioStageUri(uri));
  for (const uri of [page, stage + '#a', stage.replace('localhost', 'elsewhere'),
    stage.replace('/app/', '/%2e%2e/'), 'file:///app/live-stage/a/stage.html']) {
    assert.equal(isStudioStageUri(uri), false, uri);
  }
  for (const bad of [url.replace('127.0.0.1', 'example.org'), 'https://localhost/test', 'file:///x']) {
    const host = createStudioStageHost(async () => bad);
    await assert.rejects(host.ensure(owner, stage, show));
    assert.equal(host.getSnapshot().error, true);
    assert.deepEqual(host.getSnapshot().frames, []);
  }
});

test('report relay accepts only local report destinations and never projects a stage into Browser', () => {
  assert.ok(stageReportAllowed(stage, page, null));
  assert.ok(stageReportAllowed(legacy, page, 'turn'));
  assert.equal(stageReportAllowed(legacy, page, 'other'), false);
  assert.equal(stageReportAllowed(legacy, page.replace('reports/', 'else/'), 'turn'), false);
  const event = { source: 'idbots-live-stage', type: 'open-report', uri: page };
  assert.deepEqual(readStageMessage(event, stage), { type: 'open-report', uri: page });
  for (const uri of [stage, genesis, legacy, page + '?q=x', 'https://example.invalid/',
    page.replace('/app/', '/%2e%2e/'), page.replace('/app/', '/%5c/')]) {
    assert.equal(readStageMessage({ ...event, uri }, stage), null);
  }
});

test('interaction relay preserves typed decisions and rejects malformed messages', () => {
  const entry = { requestId: 'r1', token: 'once', behavior: 'allow', answers: { a: 'yes' }, skip: ['b'] };
  const event = { source: 'idbots-live-stage', type: 'stage-interaction', entry };
  assert.deepEqual(readStageMessage(event, stage), { type: 'stage-interaction', entry });
  assert.equal(readStageMessage({ ...event, source: 'browser' }, stage), null);
  for (const item of [null, {}, { ...entry, token: '' }, { ...entry, behavior: 'submit' }, { ...entry, requestId: 2 }]) {
    assert.equal(readStageMessage({ ...event, entry: item }, stage), null);
  }
});
