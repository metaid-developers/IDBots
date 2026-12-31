import assert from 'node:assert/strict';
import test from 'node:test';
import {
  isBotWorksConversation,
  scheduledSessionRoute,
  sourceForHomeView,
} from '../src/renderer/components/sidebar/taskRoutes';

test('only retired BotWorks panes have a replacement editor on upgrade', () => {
  assert.equal(sourceForHomeView('groupTasks'), 'local');
  assert.equal(sourceForHomeView('scheduledTasks'), 'schedule');
  for (const pane of ['cowork', 'metabots', 'skills', undefined, 'constructor']) {
    assert.equal(sourceForHomeView(pane), undefined);
  }
});

test('sessions and global search retain human conversations and live questions, without publishing daemon turns', () => {
  for (const row of [{ autoOrigin: 'schedule' }, { sessionType: 'group_task' }, { autoOrigin: 'orchestration' }] as const) {
    assert.equal(isBotWorksConversation(row), false);
    assert.equal(isBotWorksConversation({ ...row, followUpState: 'pending', followUpSource: 'cerebellum' }), false);
    assert.equal(isBotWorksConversation({ ...row, foldOverride: 'out' }), true);
    assert.equal(isBotWorksConversation({ ...row, followUpState: 'pending', followUpSource: 'ask_user' }), true);
    assert.equal(isBotWorksConversation({ ...row, followUpState: 'pending', followUpSource: 'manual' }), true);
  }
  assert.equal(isBotWorksConversation({ sessionType: 'browser' }), false);
  assert.equal(isBotWorksConversation({sessionType:'standard',autoOrigin:'orchestration',
    hiddenFromSessionList:true,followUpState:'pending',followUpSource:'ask_user'}), false);
  assert.equal(isBotWorksConversation({ sessionType: 'standard' }), true);
  assert.equal(isBotWorksConversation({ sessionType: 'a2a' }), true);
  assert.equal(isBotWorksConversation({ sessionType: 'a2a', imChannel: 'im:qq:group' }), true);
});

const series = { id: 'series', seriesSessionId: 's1', targetSessionId: null };
const bound = { id: 'bound', seriesSessionId: null, targetSessionId: 's2' };
const run = { sessionId: 's3', taskId: 'fresh' };
const state = { tasks: [series, bound], allRuns: [run], runs: { fresh: [run] } };

test('an explicitly bound human conversation can open, a run goes to its task, and ambiguous links stay in the editor', () => {
  assert.deepEqual(scheduledSessionRoute('s2', [{ id: 's2' }], state), { kind: 'conversation' });
  assert.deepEqual(scheduledSessionRoute('s1', [], state), { kind: 'task', key: 'schedule:series' });
  assert.deepEqual(scheduledSessionRoute('s3', [], state), { kind: 'task', key: 'schedule:fresh' });
  const ambiguous = { ...state, allRuns: [{ ...run, taskId: 'another' }] };
  assert.deepEqual(scheduledSessionRoute('s3', [], ambiguous), { kind: 'schedule' });
  assert.deepEqual(scheduledSessionRoute('missing', [], state), { kind: 'schedule' });
  for (const row of [{ autoOrigin: 'schedule' }, { archivedAt: 12 }, { sessionType: 'browser' }, { sessionType: 'group_task' }] as const) {
    assert.deepEqual(scheduledSessionRoute('s2', [{ id: 's2', ...row }], state), { kind: 'schedule' });
  }
});
