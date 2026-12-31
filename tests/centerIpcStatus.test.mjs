import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../src/main/main.ts', import.meta.url), 'utf8');
function register(channel, context) {
  let handler;
  const start = source.indexOf("registerIpcHandler('" + channel + "'");
  const end = source.indexOf('\n  });', start);
  assert.ok(start >= 0 && end > start);
  runInNewContext(stripTypeScriptTypes(source.slice(start, end + 6)), {
    registerIpcHandler: (name, fn) => { assert.equal(name, channel); handler = fn; },
    getStore: () => ({ getDatabase: () => ({}) }),
    ...context,
  });
  return handler;
}

test('the active Studio reply stays scoped to its presenting session and optional visibility policy', async () => {
  const studioDecisions = {};
  const items = [
    { id: 'other', status: 'presenting', presentedSessionId: 'elsewhere' },
    { id: 'this', status: 'presenting', presentedSessionId: 'studio' },
  ];
  const invoke = register('longtermTask:studioStatus', {
    studioDecisions,
    getStudioChiefOfStaffService: () => ({
      getPresenceSnapshot: () => ({ activeStudioSessionId: 'studio' }),
      isSupervisionBusy: () => false,
    }),
    getMetabotStore: () => ({ listMetabots: () => [{ id: 1, metabot_type: 'twin', enabled: true }] }),
    getStudioDecisionQueueStore: () => ({ listOpen: () => items }),
    getCoworkRunner: () => ({ isSessionActive: () => false }),
    listOpenStudioDelegations: () => [],
    decisionReplyState: (_, item) => item.id === 'this' ? 'processing' : 'unresolved',
  });
  assert.equal((await invoke()).decisionReplyState, 'processing');
  studioDecisions.isStudioDecisionPresentable = item => item.id !== 'this';
  const filtered = await invoke();
  assert.equal(filtered.success, true);
  assert.equal(filtered.decisionReplyState, undefined);
  assert.equal(filtered.openDecisions.length, 1);
  assert.equal(items.length, 2);
});

test('activity snapshots use a pending chapter when available without requiring the runner to start', async () => {
  const sender = { mainFrame: {} };
  const read = async coworkRunner => {
    const invoke = register('activityCenter:read', {
      mainWindow: { webContents: sender }, coworkRunner,
      getStudioDecisionQueueStore() {}, getProactiveFollowUpStore() {}, getLongTermTaskStore() {},
      getOrchestrationStore() {}, getCoworkStore() {}, getScheduledTaskStore() {},
      getPersistedAppLanguage: () => 'en', app: { getPath: () => '' },
      readActivity: (_db, _dir, _zh, _active, pending) => pending?.('studio') ?? null,
    });
    const result = await invoke({ sender, senderFrame: sender.mainFrame }, { kind: 'snapshot' });
    assert.equal(result.success, true);
    return result.data;
  };
  assert.equal(await read(null), null);
  assert.equal(await read({}), null);
  assert.equal(await read({ since: 120, pendingStudioChapterStart(id) { return id === 'studio' ? this.since : null; } }), 120);
});

test('desktop task evidence and process logs do not inherit remote task access', async () => {
  const { lookupInvokeChannelWithSource } = await import('../dist-electron/main/gateway/allowlist.js');
  for (const channel of ['longtermTask:deliveryHistory', 'longtermTask:eventPage', 'activityCenter:read']) {
    const lookup = lookupInvokeChannelWithSource(channel);
    assert.equal(lookup.matched, 'exact', channel);
    assert.equal(lookup.entry.tier, 'N', channel);
  }
  assert.equal(lookupInvokeChannelWithSource('longtermTask:board').entry.tier, 'P1');
});
