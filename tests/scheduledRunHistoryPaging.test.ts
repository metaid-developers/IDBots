import test from 'node:test';
import assert from 'node:assert/strict';
import reducer, { setRuns, addOrUpdateRun, removeTask } from '../src/renderer/store/slices/scheduledTaskSlice';
import type { ScheduledTaskRun } from '../src/renderer/types/scheduledTask';

const run = (id: string, taskId = 'a'): ScheduledTaskRun => ({
  id, taskId, sessionId: null, status: 'running', startedAt: '2026-01-01T00:00:00Z',
  finishedAt: null, durationMs: null, error: null, trigger: 'manual', skipReason: null,
});

test('additional pages keep the first page, skip overlaps and preserve live updates', () => {
  const first = reducer(undefined, setRuns({ taskId: 'a', runs: [run('3'), run('2')], offset: 0, limit: 2 }));
  const live = reducer(first, addOrUpdateRun({ ...run('2'), status: 'completed' }));
  const next = setRuns({ taskId: 'a', runs: [run('2'), run('1')], offset: 2, limit: 2 });
  const state = reducer(reducer(live, next), next);
  assert.deepEqual(state.runs.a.map(r => r.id), ['3', '2', '1']);
  assert.equal(state.runs.a[1].status, 'completed');
});

test('lookahead controls Load more, including exact multiples, per task', () => {
  const first = reducer(undefined, setRuns({
    taskId: 'a', runs: [run('4'), run('3'), run('2')], offset: 0, limit: 2,
  }));
  assert.deepEqual(first.runs.a.map(r => r.id), ['4', '3']);
  assert.equal(first.hasMoreRuns.a, true);
  const other = reducer(first, setRuns({ taskId: 'b', runs: [run('b1', 'b')], offset: 0, limit: 2 }));
  assert.equal(other.hasMoreRuns.b, false);
  const last = reducer(other, setRuns({ taskId: 'a', runs: [run('2'), run('1')], offset: 2, limit: 2 }));
  assert.deepEqual(last.runs.a.map(r => r.id), ['4', '3', '2', '1']);
  assert.equal(last.hasMoreRuns.a, false);
  const refreshed = reducer(last, setRuns({ taskId: 'a', runs: [run('5')], offset: 0, limit: 2 }));
  assert.deepEqual(refreshed.runs.a.map(r => r.id), ['5']);
  assert.deepEqual(refreshed.runs.b.map(r => r.id), ['b1']);
  assert.equal(reducer(refreshed, removeTask('a')).hasMoreRuns.a, undefined);
});

test('an empty last page keeps the list and late pages cannot recreate deleted history', () => {
  const first = reducer(undefined, setRuns({ taskId: 'a', runs: [run('2'), run('1')], offset: 0, limit: 1 }));
  const empty = reducer(first, setRuns({ taskId: 'a', runs: [], offset: 1, limit: 1 }));
  assert.deepEqual(empty.runs.a.map(r => r.id), ['2']);
  assert.equal(empty.hasMoreRuns.a, false);
  const removed = reducer(first, removeTask('a'));
  const late = reducer(removed, setRuns({ taskId: 'a', runs: [run('1')], offset: 1, limit: 1 }));
  assert.equal(late.runs.a, undefined);
  assert.equal(late.hasMoreRuns.a, undefined);
});
