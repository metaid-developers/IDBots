import test from 'node:test';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { longTermTaskService } from '../src/renderer/services/longTermTask';
import { i18nService } from '../src/renderer/services/i18n';

test('desktop confirmations use the reviewed version and never accept a batch', () => {
  const ui = (name: string) => readFileSync('src/renderer/components/longTermTasks/' + name + '.tsx', 'utf8');
  const detail = ui('LongTermTaskDetail');
  assert.match(detail, /reviewVersion !== version/);
  assert.match(detail, /acceptSubtask\(detail.id, version, selectedSubtask.id\)/);
  assert.match(detail, /rejectSubtask\(detail.id, reviewVersion, selectedSubtask.id/);
  assert.match(detail, /skipSubtask\(detail.id, reviewVersion, selectedSubtask.id/);
  assert.match(detail, /completeTask\(detail.id, reviewVersion/);
  const peek = ui('LongTermTaskPeekDrawer');
  assert.match(peek, /rejection.version !== version/);
  assert.match(peek, /acceptSubtask\(card.id, version, focusSubtaskId\)/);
  assert.match(peek, /rejectSubtask\(card.id, rejection.version, rejection.stepId/);
  assert.doesNotMatch(detail + peek, /acceptAll/);
});

test('desktop IPC forwards each reviewed version once and reloads after a stale response', async t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'window', previous);
    else Reflect.deleteProperty(globalThis, 'window');
  });
  const calls: unknown[] = [];
  const record = (method: string) => async (input: unknown) => {
    calls.push([method, input]);
    return { ok: false, code: 'VALIDATION', error: 'STALE_DECISION: reload the task' };
  };
  const api = {
    complete: record('complete'), accept: record('accept'), reject: record('reject'), subtaskSkip: record('skip'),
  };
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { electron: { longtermTask: api } } });
  const service = longTermTaskService;
  const reload = t.mock.method(service, 'loadTask', async () => undefined);
  const board = t.mock.method(service, 'loadBoard', async () => undefined);
  const results = await Promise.all([
    service.acceptSubtask('task', 'v1', 'step', 'OK'),
    service.rejectSubtask('task', 'v2', 'step', 'Revise'),
    service.skipSubtask('task', 'v3', 'step', 'Out of scope'),
    service.completeTask('task', 'v4', 'Finished'),
  ]);
  assert.deepEqual(calls, [
    ['accept', { expectedVersion: 'v1', subtaskId: 'step', note: 'OK' }],
    ['reject', { expectedVersion: 'v2', subtaskId: 'step', feedback: 'Revise' }],
    ['skip', { expectedVersion: 'v3', subtaskId: 'step', reason: 'Out of scope' }],
    ['complete', { expectedVersion: 'v4', taskId: 'task', note: 'Finished' }],
  ]);
  assert.equal(reload.mock.callCount(), 4);
  assert.ok(reload.mock.calls.every(call => call.arguments[0] === 'task'));
  assert.equal(board.mock.callCount(), 4);
  assert.ok(results.every(result => result.error === i18nService.t('longTermTask.decisionChanged')));
});
