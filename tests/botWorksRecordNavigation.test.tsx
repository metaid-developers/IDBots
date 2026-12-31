import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Provider } from 'react-redux';
import { store } from '../src/renderer/store';
import {
  a2aDraftKey, editA2ADraft, prefillNewTask, restoreOnlineTab, setA2ADraftStatus,
  activeRecordTab, addMessage, browseTaskRecords, clearCurrentSession, deleteSession,
  setCurrentSession, setNewTaskDraft, setNewTaskOrigin, setSessionDraft, setSessions,
} from '../src/renderer/store/slices/coworkSlice';
import { setBrowserSession } from '../src/renderer/store/slices/browserCoworkSlice';
import { coworkService } from '../src/renderer/services/cowork';
import { i18nService } from '../src/renderer/services/i18n';
import CoworkView from '../src/renderer/components/cowork/CoworkView';
import type { CoworkSession } from '../src/renderer/types/cowork';

const session = (id: string, sessionType: CoworkSession['sessionType']): CoworkSession => ({
  id, title: id, sessionType, status: 'running', pinned: false, cwd: '', systemPrompt: '',
  executionMode: 'local', claudeSessionId: null, messages: [], activeSkillIds: [], createdAt: 1, updatedAt: 1,
});
const local = session('local', 'standard');
const online = session('online', 'a2a');
const studio = session('studio', 'browser');
const state = () => store.getState().cowork;
const receive = () => store.dispatch(addMessage({
  sessionId: online.id, message: { id: 'unread', type: 'assistant', content: 'hi', timestamp: 2 },
}));

function fixture(t: import('node:test').TestContext, selectLocal = true) {
  const previous = globalThis.window;
  const opens: string[] = [];
  const api = {
    getSession: async (id: string) => {
      opens.push(id);
      return { success: true, session: id === local.id ? local : online };
    },
  };
  globalThis.window = {
    electron: { platform: 'darwin', cowork: api },
    localStorage: { getItem: () => null },
  } as unknown as Window & typeof globalThis;
  store.dispatch(setSessions([local, online]));
  if (selectLocal) store.dispatch(setCurrentSession(local));
  t.after(() => {
    store.dispatch(deleteSession(local.id));
    store.dispatch(deleteSession(online.id));
    store.dispatch(setBrowserSession(null));
    store.dispatch(clearCurrentSession());
    store.dispatch(setNewTaskDraft({ value: '', attachments: [] }));
    store.dispatch(setNewTaskOrigin('local'));
    globalThis.window = previous;
  });
  return { opens };
}

test('an explicit first jump from Studio wins over the remembered online tab during IPC', async t => {
  fixture(t, false);
  assert.equal(state().navigationRevision, 0);
  const opening = coworkService.loadSession(local.id);
  store.dispatch(restoreOnlineTab());
  assert.equal((await opening)?.id, local.id);
  assert.equal(activeRecordTab(state()), 'local');
  assert.equal(state().currentSessionId, local.id);
});

test('a late stop receipt cannot turn off a different running conversation', async t => {
  fixture(t);
  let finish!: () => void;
  const receipt = new Promise<void>(resolve => { finish = resolve; });
  Object.assign(window.electron.cowork, {
    stopSession: async () => { await receipt; return { success: true }; },
  });
  await coworkService.loadSession(online.id);
  await coworkService.switchRecordTab('local', [local]);
  const stopping = coworkService.stopSession(local.id);
  await coworkService.switchRecordTab('a2a', [online]);
  finish();
  await stopping;
  assert.equal(state().sessions.find(row => row.id === local.id)?.status, 'idle');
  assert.equal(state().currentSessionId, online.id);
  assert.equal(state().isStreaming, true);
  await coworkService.stopSession(online.id);
  assert.equal(state().isStreaming, false);
});

test('delivery and refund receipts refresh their original row without reopening a chat left meanwhile', async t => {
  const { opens } = fixture(t);
  const refreshed: string[] = [];
  t.mock.method(coworkService, 'refreshSessionSummaryOrReload', async (id: string) => { refreshed.push(id); });
  for (const action of ['redelivery', 'refund', 'refund-with-session']) {
    store.dispatch(setCurrentSession(online));
    let finish!: () => void;
    const receipt = new Promise<void>(resolve => { finish = resolve; });
    Object.assign(window.electron.cowork, {
      resendA2ADeliveryArtifact: async () => { await receipt; return { success: true, deliveryPinId: 'sent' }; },
      processServiceRefund: async () => {
        await receipt;
        return { success: true, session: action === 'refund-with-session' ? online : undefined };
      },
    });
    const pending = action === 'redelivery'
      ? coworkService.resendA2ADeliveryArtifact(online.id)
      : coworkService.processServiceRefund(online.id);
    store.dispatch(setCurrentSession(local));
    const revision = state().navigationRevision;
    finish();
    assert.equal((await pending).success, true);
    assert.equal(state().currentSessionId, local.id, action);
    assert.equal(state().navigationRevision, revision, action);
  }
  assert.deepEqual(opens, []);
  assert.deepEqual(refreshed, [online.id, online.id, online.id]);
});

test('delivery and refund receipts still update the visible conversation', async t => {
  const { opens } = fixture(t);
  store.dispatch(setCurrentSession(online));
  t.mock.method(coworkService, 'refreshSessionSummaryOrReload', async () => {});
  Object.assign(window.electron.cowork, {
    resendA2ADeliveryArtifact: async () => ({ success: true }),
    processServiceRefund: async () => ({ success: true, session: { ...online, title: 'Refund received' } }),
  });
  const revision = state().navigationRevision;
  assert.equal((await coworkService.resendA2ADeliveryArtifact(online.id)).success, true);
  assert.deepEqual(opens, [online.id]);
  assert.equal((await coworkService.processServiceRefund(online.id)).success, true);
  assert.equal(state().currentSession?.title, 'Refund received');
  assert.equal(state().navigationRevision, revision);
});

test('local prefill cannot mix a handoff with text or attachments from an earlier draft', t => {
  fixture(t);
  for (const draft of [
    { value: '', attachments: [{ path: '/file', name: 'private' }] },
    { value: 'unfinished', attachments: [] },
  ]) {
    store.dispatch(setNewTaskDraft(draft));
    store.dispatch(browseTaskRecords('a2a'));
    store.dispatch(clearCurrentSession());
    store.dispatch(setNewTaskOrigin('local'));
    store.dispatch(prefillNewTask('different task'));
    assert.equal(state().draftPrompt, draft.value);
    assert.deepEqual(state().draftAttachments, draft.attachments);
  }
  store.dispatch(setNewTaskDraft({ value: '', attachments: [] }));
  store.dispatch(prefillNewTask('different task'));
  assert.equal(state().draftPrompt, 'different task');
  assert.deepEqual(state().draftAttachments, []);
});

test('A2A owner and guidance drafts survive detaching and settle against their original session', async t => {
  fixture(t);
  await coworkService.loadSession(online.id);
  const owner = a2aDraftKey(online.id, 'owner');
  const guidance = a2aDraftKey(online.id, 'guidance');
  store.dispatch(editA2ADraft({ key: owner, text: 'message' }));
  store.dispatch(editA2ADraft({ key: guidance, text: 'private instruction' }));
  await coworkService.switchRecordTab('local', [local]);
  await coworkService.switchRecordTab('a2a', [online]);
  assert.equal(state().a2aDrafts[owner].text, 'message');
  assert.equal(state().a2aDrafts[guidance].text, 'private instruction');
  assert.equal(state().a2aDrafts[a2aDraftKey('other', 'owner')], undefined);
  store.dispatch(setA2ADraftStatus({ key: owner, status: 'sending' }));
  store.dispatch(setA2ADraftStatus({ key: guidance, status: 'sending' }));
  await coworkService.switchRecordTab('local', [local]);
  store.dispatch(setA2ADraftStatus({ key: guidance, status: 'failed' }));
  store.dispatch(setA2ADraftStatus({ key: owner, status: 'sent' }));
  assert.equal(state().a2aDrafts[owner], undefined);
  assert.deepEqual(state().a2aDrafts[guidance], { text: 'private instruction', sending: false });
  assert.equal(state().currentSessionId, local.id);
  store.dispatch(deleteSession(online.id));
  assert.equal(state().a2aDrafts[guidance], undefined);
});

test('switching to an unselected tab removes the recipient, composer and preview without touching Studio', async t => {
  const { opens } = fixture(t);
  store.dispatch(setBrowserSession(studio));
  store.dispatch(setSessionDraft({ sessionId: local.id, value: 'local only', attachments: [{ path: '/a', name: 'a' }] }));
  await coworkService.switchRecordTab('a2a', [online]);
  assert.equal(activeRecordTab(state()), 'a2a');
  assert.equal(state().currentSessionId, null);
  assert.equal(state().currentSession, null);
  const html = renderToStaticMarkup(<Provider store={store}><CoworkView /></Provider>);
  assert.match(html, /data-slot="cowork-choose-session"/);
  assert.ok(html.includes(i18nService.t('coworkStartOnline')));
  assert.doesNotMatch(html, /textarea|local only|iframe/);
  assert.deepEqual(opens, []);
  assert.equal(state().sessions.find(row => row.id === local.id)?.status, 'running');
  assert.equal(store.getState().browserCowork.currentSession?.id, studio.id);
  await coworkService.switchRecordTab('local', [local]);
  assert.deepEqual(opens, [local.id]);
  assert.equal(state().currentSessionId, local.id);
  assert.equal(state().isStreaming, true);
  assert.deepEqual(state().sessionDrafts[local.id], { value: 'local only', attachments: [{ path: '/a', name: 'a' }] });
});

test('explicit search or external opens choose the corresponding tab, including local IM-backed A2A', async t => {
  fixture(t);
  await coworkService.loadSession(online.id);
  assert.equal(activeRecordTab(state()), 'a2a');
  store.dispatch(setCurrentSession({ ...online, id: 'im', imChannel: 'im:qq:direct' }));
  assert.equal(activeRecordTab(state()), 'local');
  await coworkService.switchRecordTab('a2a', [online]);
  assert.equal(state().currentSessionId, online.id);
  store.dispatch(deleteSession(online.id));
  assert.equal(state().browsingTab, 'a2a');
  assert.equal(state().lastSessionByTab.a2a, undefined);
});

test('a previously selected online row with a new message remains unread until an explicit open', async t => {
  const { opens } = fixture(t);
  store.dispatch(setCurrentSession(online));
  store.dispatch(setCurrentSession(local));
  receive();
  await coworkService.switchRecordTab('a2a', [online]);
  assert.deepEqual(opens, []);
  assert.equal(state().currentSessionId, null);
  assert.deepEqual(state().unreadSessionIds, [online.id]);
  await coworkService.loadSession(online.id);
  assert.deepEqual(state().unreadSessionIds, []);
});

test('unread or archived while awaiting a restore invalidates the pending selection', async t => {
  fixture(t);
  for (const invalidate of [receive, () => store.dispatch(deleteSession(online.id))]) {
    store.dispatch(setCurrentSession(online));
    store.dispatch(setCurrentSession(local));
    const opening = coworkService.switchRecordTab('a2a', [online]);
    invalidate();
    await opening;
    assert.equal(state().currentSessionId, null);
    assert.equal(state().browsingTab, 'a2a');
  }
});

test('a stale response cannot take over another tab or the generic local new-task composer', async t => {
  fixture(t);
  const old = coworkService.loadSession(online.id);
  store.dispatch(browseTaskRecords('local'));
  assert.equal(await old, null);
  const slow = coworkService.loadSession(online.id);
  const latest = coworkService.loadSession(local.id);
  await Promise.all([slow, latest]);
  assert.equal(state().currentSessionId, local.id);
  store.dispatch(setNewTaskDraft({ value: 'private', attachments: [{ path: '/b', name: 'b' }] }));
  store.dispatch(setSessionDraft({ sessionId: 'new-task:a2a', value: 'online only', attachments: [] }));
  const pending = coworkService.loadSession(online.id);
  store.dispatch(clearCurrentSession());
  store.dispatch(setNewTaskOrigin('local'));
  await pending;
  assert.equal(activeRecordTab(state()), 'local');
  assert.equal(state().currentSessionId, null);
  assert.equal(state().browsingTab, null);
  assert.equal(state().draftPrompt, 'private');
  assert.equal(state().draftAttachments[0].name, 'b');
  assert.equal(state().sessionDrafts['new-task:a2a'].value, 'online only');
});

test('finishing a submitted task startup after navigation never steals focus or stops the task', async t => {
  fixture(t);
  const optimistic = session('temp-original', 'standard');
  store.dispatch(setCurrentSession(optimistic));
  const refreshed: string[] = [];
  t.mock.method(coworkService, 'refreshSessionSummaryOrReload', async (id: string) => { refreshed.push(id); });
  Object.assign(window.electron.cowork, {
    startSession: async () => ({ success: true, session: local }),
  });
  const pending = coworkService.startSession({ prompt: 'fixture' }, optimistic.id);
  await coworkService.switchRecordTab('a2a', [online]);
  assert.equal((await pending)?.id, local.id);
  assert.deepEqual(refreshed, [local.id]);
  assert.equal(state().currentSessionId, null);
  assert.equal(state().browsingTab, 'a2a');
  assert.equal(state().isStreaming, false);
});
