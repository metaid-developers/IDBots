import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildScheduleFromFormState,
  parseScheduleToFormState,
} from '../src/renderer/components/scheduledTasks/taskFormSchedule';

test('parses every-N-minutes cron tasks as editable interval schedules', () => {
  const parsed = parseScheduleToFormState({ type: 'cron', expression: '*/10 * * * *' });

  assert.equal(parsed.mode, 'interval');
  assert.equal(parsed.intervalUnit, 'minutes');
  assert.equal(parsed.intervalValue, 10);
  assert.equal(parsed.time, '09:00');

  const updated = buildScheduleFromFormState({
    ...parsed,
    intervalValue: 15,
  });

  assert.deepEqual(updated, {
    type: 'interval',
    intervalMs: 15 * 60 * 1000,
    unit: 'minutes',
    value: 15,
  });
});

test('preserves arbitrary cron expressions in cron edit mode instead of producing NaN time', () => {
  const parsed = parseScheduleToFormState({ type: 'cron', expression: '5 9-17 * * 1-5' });

  assert.equal(parsed.mode, 'cron');
  assert.equal(parsed.cronExpression, '5 9-17 * * 1-5');
  assert.equal(parsed.time, '09:00');

  assert.deepEqual(buildScheduleFromFormState(parsed), {
    type: 'cron',
    expression: '5 9-17 * * 1-5',
  });
});

test('keeps standard daily cron schedules editable as fixed daily times', () => {
  const parsed = parseScheduleToFormState({ type: 'cron', expression: '0 9 * * *' });

  assert.equal(parsed.mode, 'daily');
  assert.equal(parsed.time, '09:00');

  assert.deepEqual(buildScheduleFromFormState(parsed), {
    type: 'cron',
    expression: '0 9 * * *',
  });
});

test('editing a task keeps cron constraints the presets cannot express', () => {
  for (const expression of [
    '0 9 * * 1-5', '0 9 * * 1,3,5', '0 9 * * MON', '0 9 * * 7',
    '0 9 1,15 * *', '0 9 1 1 *', '0 9 * 6 *', '0 9 1 * 1',
  ]) {
    const schedule = { type: 'cron' as const, expression };
    const parsed = parseScheduleToFormState(schedule);
    assert.equal(parsed.mode, 'cron', expression);
    assert.deepEqual(buildScheduleFromFormState(parsed), schedule);
  }
});

test('simple weekly and monthly schedules stay editable at the range boundaries', () => {
  for (const [expression, mode] of [
    ['5 0 * * 0', 'weekly'], ['59 23 * * 6', 'weekly'],
    ['0 9 1 * *', 'monthly'], ['30 12 31 * *', 'monthly'],
  ]) {
    const schedule = { type: 'cron' as const, expression };
    const parsed = parseScheduleToFormState(schedule);
    assert.equal(parsed.mode, mode, expression);
    assert.deepEqual(buildScheduleFromFormState(parsed), schedule);
  }
});

test('leaving a cron step untouched does not turn it into an elapsed interval', () => {
  for (const expression of ['*/7 * * * *', '0 */5 * * *']) {
    const schedule = { type: 'cron' as const, expression };
    const parsed = parseScheduleToFormState(schedule);
    assert.deepEqual(buildScheduleFromFormState(parsed, schedule), schedule);
    assert.equal(buildScheduleFromFormState({ ...parsed, intervalUnit: 'days' }, schedule).type, 'interval');
    assert.equal(buildScheduleFromFormState({ ...parsed, intervalValue: 3 }, schedule).type, 'interval');
  }
});
