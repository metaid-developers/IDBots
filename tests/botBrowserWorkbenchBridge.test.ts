import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { createBotBrowserTabBridge, type BotBrowserTabCommand } from '../src/main/services/botBrowserTabBridge';
import { createBotBrowserCaptureBridge } from '../src/main/services/botBrowserCaptureBridge';
import { executeBotBrowserPreviewAct, type ActFrameShape } from '../src/main/services/botBrowserPreviewAct';

const workbench = { sessionId: 'one', metabotId: 42 };
const url = 'http://127.0.0.1:4080/index.html';

test('opening a conversation tab does not raise its window and hidden capture fails closed', async () => {
  let visible = true;
  let sent: any;
  const fail = () => assert.fail('unexpected focus or visibility change');
  const webContents = {
    isDestroyed: () => false,
    send: (_channel: string, payload: unknown) => { sent = payload; },
  };
  const getWindows = (scope?: typeof workbench) => {
    assert.deepEqual(scope, workbench);
    return [{ isDestroyed: () => false, isMinimized: () => !visible, isVisible: () => visible,
      restore: fail, show: fail, focus: fail, webContents }];
  };
  const tabs = createBotBrowserTabBridge({ getWindows });
  const pending = tabs.execute({ action: 'navigate-tab', workbench, uri: 'metaid://alice' });
  assert.deepEqual(sent.command.workbench, workbench);
  assert.equal(sent.command.background, false);
  tabs.handleResponse(webContents, { requestId: sent.requestId, success: true,
    result: { action: 'navigate-tab', tabs: [], activeTab: null } });
  await pending;
  tabs.dispose();

  const capture = createBotBrowserCaptureBridge({ getWindows });
  const shot = capture.capture({ workbench, tabId: 7 });
  assert.deepEqual(sent.workbench, workbench);
  assert.equal(sent.tabId, 7);
  capture.handleResponse(webContents, { requestId: sent.requestId, success: true,
    result: { width: 1, height: 1, data: 'x', mimeType: 'image/png' } });
  await shot;
  visible = false;
  await assert.rejects(capture.capture({ workbench }), /visible/);
  capture.dispose();
});

function previewFixture() {
  const calls: BotBrowserTabCommand[] = [];
  const acted: string[] = [];
  const preview = (label: string): ActFrameShape => ({
    url, frames: [],
    async executeJavaScript() { acted.push(label); return { ok: true, text: label }; },
  });
  const shell = (name: string, frames: ActFrameShape[]): ActFrameShape => ({
    name, url: 'about:srcdoc', frames,
    async executeJavaScript(code) {
      return runInNewContext(code, {
        AgentBrowserTabs: { getActiveTab: () => ({ id: 7 }) },
        currentBrowserHtmlFrameWindow: () => frames.at(-1),
        window: { frames },
      });
    },
  });
  const mine = shell('idbots-workbench-42-one', [preview('inactive'), preview('mine')]);
  const shells = [
    shell('idbots-workbench-42-two', [preview('other session')]),
    shell('idbots-workbench-99-one', [preview('other bot')]),
    shell('', [preview('studio')]),
    mine,
  ];
  const tab = { id: 7, title: 'Demo', uri: 'metaapp://demo', isActive: true };
  const deps = {
    getWindows: () => [{ isDestroyed: () => false, webContents: {
      isDestroyed: () => false, mainFrame: { ...preview('root'), url: 'app://idbots', frames: shells },
    } }],
    async executeTabCommand(command: BotBrowserTabCommand) {
      calls.push(command);
      return { action: command.action, activeTab: tab, tabs: [tab],
        info: { ...tab, current: { renderer: { type: 'html-iframe', url } } } };
    },
  };
  return { calls, acted, mine, shells, deps };
}

test('act isolates identical URLs across Studio, bots, sessions and inactive tabs', async () => {
  const { calls, acted, deps } = previewFixture();
  await executeBotBrowserPreviewAct(deps, { action: 'read', workbench });
  assert.deepEqual(calls, [
    { action: 'get-active-tab', workbench },
    { action: 'get-tab-info', tabId: 7, workbench },
  ]);
  await executeBotBrowserPreviewAct(deps, { action: 'read' });
  assert.deepEqual(acted, ['mine', 'studio']);
});

test('act never falls back on ambiguous, inactive, stale or missing WorkBot frames', async () => {
  const { mine, shells, deps, acted } = previewFixture();
  const act = (tabId = 7) => executeBotBrowserPreviewAct(deps, { action: 'state', tabId, workbench });
  await assert.rejects(act(9), /Switch/);
  mine.frames[1].url = url + '.wrong';
  await assert.rejects(act(), /no longer matches/);
  shells.push(mine);
  await assert.rejects(act(), /unique browser frame/);
  shells.splice(-2);
  await assert.rejects(act(), /unique browser frame/);
  assert.deepEqual(acted, []);
});
