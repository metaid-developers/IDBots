import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createNativeSqliteDatabase } = require('../dist-electron/main/nativeSqliteDatabase.js');
const { LongTermTaskStore } = require('../dist-electron/main/longTermTaskStore.js');
const { StudioDecisionQueueStore } = require('../dist-electron/main/studioDecisionQueueStore.js');
const { applyStudioRuling } = require('../dist-electron/main/services/studioRuling.js');
const { readActivity } = require('../dist-electron/main/services/activityCenter.js');

function setup(t) {
  const db = createNativeSqliteDatabase(':memory:');
  t.after(() => db.close());
  const tasks = new LongTermTaskStore(db, () => {});
  const queue = new StudioDecisionQueueStore(db, () => {});
  const { id, subtasks: [step, other] } = tasks.createUnifiedTask({
    title: 'DC-53', subtasks: [{ title: 'Choose a rule' }, { title: 'Verify the result' }],
  }, 'twin').value;
  const read = () => readActivity(db, '', true).processes.find(p => p.id === 'task:' + id);
  const event = (note, at, sid = step.id, actor = 'owner', kind = 'unblocked') =>
    db.run('INSERT INTO long_term_events(task_id,subtask_id,actor,kind,detail,created_at) VALUES (?,?,?,?,?,?)',
      [id, sid, actor, kind, note, new Date(at).toISOString()]);
  const ruling = (title, note, at, sid = step.id) => {
    const { item } = queue.enqueue({
      kind: 'decision', twinMetabotId: 1, title, question: title, longtermTaskId: id, longtermSubtaskId: sid,
    });
    queue.resolve(item.id, note, new Date(at).toISOString());
  };
  return { db, tasks, queue, id, step, other, read, event, ruling };
}

test('DC-54: one Studio answer appears once in history and leaves both source records intact', t => {
  const { db, tasks, queue, id, step, read } = setup(t);
  const note = 'Use rule two';
  assert.ok(tasks.waitSubtask(step.id, { kind: 'owner', note: 'Which rule?' }, 'twin').ok);
  const { item } = queue.enqueue({
    kind: 'decision', twinMetabotId: 1, title: 'Pick a rule', question: 'Which rule?',
    longtermTaskId: id, longtermSubtaskId: step.id,
  });
  assert.equal(read().decisions.length, 1);
  applyStudioRuling(db, () => {}, queue, tasks, item.id, note, 'continue');
  const process = read();
  assert.equal(process.decisions.length, 0);
  assert.deepEqual(process.rulings.map(r => r.note), [note]);
  assert.equal(process.logs.filter(e => e.text === note).length, 0);
  assert.equal(queue.getById(item.id).resolutionNote, note);
  assert.deepEqual(db.exec("SELECT actor,detail FROM long_term_events WHERE kind='unblocked'")[0].values,
    [['owner', note]]);
});

test('DC-54: equal answers in separate rounds retain their titles and newest-first order', t => {
  const { read, event, ruling } = setup(t);
  const at = Date.now() + 10_000;
  for (const [title, when] of [['Initial rule', at - 5000], ['Final rule', at]]) {
    event('B', when - 1);
    ruling(title, 'B', when);
  }
  const process = read();
  assert.equal(process.at, at);
  assert.deepEqual(process.rulings.map(r => [r.title, r.note]), [['Final rule', 'B'], ['Initial rule', 'B']]);
  assert.equal(process.logs.filter(e => e.text === 'B').length, 0);
});

test('DC-54: match the full note, step, actor, kind and time, preserving ambiguous events', t => {
  const { read, event, ruling, other, step } = setup(t);
  const at = Date.now();
  const prefix = 'x'.repeat(700);
  event(prefix + 'B', at - 1);
  event(prefix + 'A', at - 1);
  event(prefix + 'B', at - 1, other.id);
  event(prefix + 'B', at - 1, step.id, 'twin');
  event(prefix + 'B', at - 1, step.id, 'owner', 'skipped');
  event(prefix + 'B', at - 3000);
  event(prefix + 'B', at + 1);
  ruling('Choose a rule', prefix + 'B', at);
  event('Ambiguous', at - 2);
  event('Ambiguous', at - 1);
  ruling('Another decision', 'Ambiguous', at);
  event('Unbound', at - 1);
  ruling('No step', 'Unbound', at, null);
  const { logs } = read();
  assert.equal(logs.filter(e => e.text === prefix).length, 6);
  assert.equal(logs.filter(e => e.text === 'Ambiguous').length, 2);
  assert.equal(logs.filter(e => e.text === 'Unbound' && e.actor === 'owner').length, 1);
});
