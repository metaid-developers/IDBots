import test from 'node:test';
import assert from 'node:assert/strict';
import { createSqliteStore } from './memoryTestUtils.mjs';
import { ScheduledTaskStore, type ScheduledTaskInput } from '../src/main/scheduledTaskStore';
import { Scheduler } from '../src/main/libs/scheduler';
import { buildScheduleFromFormState, manualRunAction, parseScheduleToFormState } from '../src/renderer/components/scheduledTasks/taskFormSchedule';
import type { ScheduledTask } from '../src/renderer/types/scheduledTask';
import reducer, { setTasks, updateTaskState } from '../src/renderer/store/slices/scheduledTaskSlice';

const reminder = { messageId: 'request-1', text: 'Time to leave for the airport.' };

function input(remind = false): ScheduledTaskInput {
  return {
    name: 'Airport', description: '', prompt: 'Time to leave', workingDirectory: '',
    systemPrompt: '', executionMode: 'local', metabotId: 1, notifyPlatforms: [],
    enabled: true, expiresAt: null, origin: 'agent', originContext: 'studio',
    originSessionId: 'studio', maxFires: 1,
    schedule: { type: 'at', datetime: new Date(Date.now() + 60000).toISOString(), ...(remind && { reminder }) },
  };
}

test('running a future one-shot now leaves exactly one scheduled fire, even after repeated failures', async () => {
  const { db, cleanup } = await createSqliteStore();
  try {
    const store = new ScheduledTaskStore(db, () => {});
    const task = store.createTask(input());
    const due = task.state.nextRunAtMs!;
    let calls = 0;
    let reports = 0;
    const scheduler = new Scheduler({
      scheduledTaskStore: store, coworkStore: {} as never,
      getCoworkRunner: () => ({
        insertCrossSessionMessageAndQueue() {
          reports++;
          return { insert: { ok: true }, runQueued: true };
        },
      } as never),
    });
    Object.assign(scheduler, {
      emitTaskStatusUpdate() {}, emitRunUpdate() {}, reschedule() {},
      async startCoworkSession() {
        if (++calls <= 5) throw new Error('Manual test failure');
        return 'local-run';
      },
    });
    for (let count = 1; count <= 6; count++) {
      await scheduler.runManually(task.id);
      const latest = store.getTask(task.id)!;
      assert.equal(latest.enabled, true);
      assert.equal(latest.fireCount, 0);
      assert.equal(latest.state.runningAtMs, null);
      assert.equal(latest.state.lastStatus, count <= 5 ? 'error' : 'success');
      assert.equal(latest.state.consecutiveErrors, 0);
      assert.equal(latest.state.nextRunAtMs, due);
      assert.equal(store.getDueTasks(due - 1).length, 0);
      assert.equal(store.getDueTasks(due).length, 1);
    }
    assert.equal(store.listRuns(task.id).filter(run => run.trigger === 'manual').length, 6);
    assert.equal(reports, 0, 'early runs must not wake up Studio');
    Object.assign(scheduler, { running: true });
    await scheduler.executeTask(store.getDueTasks(due)[0], 'scheduled');
    const completed = store.getTask(task.id)!;
    assert.equal(completed.enabled, false);
    assert.equal(completed.fireCount, 1);
    assert.equal(completed.state.nextRunAtMs, null);
    assert.equal(store.getDueTasks(due).length, 0);
    assert.equal(calls, 7);
  } finally {
    cleanup();
  }
});

test('a reminder preview cannot reactivate a disabled alarm or consume its fire budget', async () => {
  const { db, cleanup } = await createSqliteStore();
  try {
    const store = new ScheduledTaskStore(db, () => {});
    const task = store.createTask({ ...input(true), enabled: false });
    const delivered: string[] = [];
    const scheduler = new Scheduler({
      scheduledTaskStore: store, coworkStore: {} as never, desktopCenter: true,
      getCoworkRunner: () => { throw new Error('Unexpected model call'); },
      deliverReminder: (_task, run, text) => { delivered.push(run.trigger + ' ' + text); },
    });
    Object.assign(scheduler, { emitTaskStatusUpdate() {}, emitRunUpdate() {} });
    await scheduler.runManually(task.id);
    assert.deepEqual(delivered, ['manual ' + reminder.text]);
    assert.equal(store.getTask(task.id)?.enabled, false);
    assert.equal(store.getTask(task.id)?.fireCount, 0);
    assert.equal(store.getTask(task.id)?.state.nextRunAtMs, null);
    assert.equal(store.listRuns(task.id)[0].status, 'completed');
  } finally {
    cleanup();
  }
});

test('a manual completion cannot undo a concurrent cancellation or reschedule', async () => {
  const { db, cleanup } = await createSqliteStore();
  try {
    const store = new ScheduledTaskStore(db, () => {});
    const task = store.createTask(input(true));
    store.markTaskRunning(task.id, Date.now());
    store.toggleTask(task.id, false);
    store.markTaskCompleted(task.id, true, 1, null, task.schedule, true);
    assert.equal(store.getTask(task.id)?.enabled, false);
    assert.equal(store.getTask(task.id)?.state.nextRunAtMs, null);
    assert.equal(store.getTask(task.id)?.fireCount, 0);

    store.toggleTask(task.id, true);
    store.markTaskRunning(task.id, Date.now());
    const later = new Date(Date.now() + 300000).toISOString();
    const edited = store.updateTask(task.id, { schedule: { type: 'at', datetime: later } })!;
    assert.deepEqual(edited.schedule.reminder, reminder);
    store.markTaskCompleted(task.id, false, 1, 'interrupted', task.schedule, true);
    assert.equal(store.getTask(task.id)?.state.nextRunAtMs, Date.parse(later));
    assert.equal(store.getTask(task.id)?.fireCount, 0);
    assert.equal(store.updateTask(task.id, { prompt: 'Write a report' })?.schedule.reminder, undefined);
    assert.equal(store.updateTask(task.id, { schedule: task.schedule })?.schedule.reminder, undefined);
  } finally {
    cleanup();
  }
});

test('the editor preserves a short reminder deadline and distinguishes previews from real work', () => {
  const schedule = { type: 'at' as const, datetime: '2035-01-01T17:46:30.234Z', reminder };
  const parsed = parseScheduleToFormState(schedule);
  const time = new Date(schedule.datetime);
  assert.equal(parsed.time, time.toTimeString().slice(0, 5));
  assert.deepEqual(buildScheduleFromFormState(parsed, schedule), schedule);
  const task = { schedule, enabled: true, state: { nextRunAtMs: time.getTime() } } as ScheduledTask;
  assert.equal(manualRunAction(task, 0).label, 'scheduledTasksPreviewReminder');
  task.schedule = { type: 'at', datetime: schedule.datetime };
  assert.equal(manualRunAction(task, 0).hint, 'scheduledTasksRunExtraHint');
  assert.equal(manualRunAction(task, time.getTime()).hint, 'scheduledTasksRun');
});

test('the run action warns that a future one-shot will run again', () => {
  const task = { schedule: { type: 'at' }, enabled: true, state: { nextRunAtMs: 1000 } } as ScheduledTask;
  assert.equal(manualRunAction(task, 999).hint, 'scheduledTasksRunExtraHint');
  assert.equal(manualRunAction(task, 1000).hint, 'scheduledTasksRun');
});

test('finishing a tick after rescheduling does not orphan a duplicate timer', () => {
  const scheduler = new Scheduler({
    scheduledTaskStore: { getNextDueTimeMs: () => null } as ScheduledTaskStore,
    coworkStore: {} as never, getCoworkRunner: () => { throw new Error('Unexpected model call'); },
  });
  const internal = scheduler as unknown as { running: boolean; scheduleNext(): void; timer: NodeJS.Timeout };
  internal.running = true;
  scheduler.reschedule();
  const first = internal.timer;
  try {
    internal.scheduleNext();
    assert.equal(internal.timer, first);
  } finally {
    clearTimeout(first);
    scheduler.stop();
  }
});

test('live completion updates enabled and fire count, including zero, while legacy broadcasts keep them', () => {
  const initial = reducer(undefined, setTasks([{ id: 'r', enabled: true, fireCount: 0 } as ScheduledTask]));
  const event = { taskId: 'r', state: { nextRunAtMs: null } as ScheduledTask['state'] };
  const completed = reducer(initial, updateTaskState({ ...event, enabled: false, fireCount: 1 }));
  assert.equal(completed.tasks[0].enabled, false);
  assert.equal(completed.tasks[0].fireCount, 1);
  assert.equal(reducer(completed, updateTaskState(event)).tasks[0].fireCount, 1);
  const renewed = reducer(completed, updateTaskState({ ...event, enabled: true, fireCount: 0 }));
  assert.equal(renewed.tasks[0].fireCount, 0);
});
