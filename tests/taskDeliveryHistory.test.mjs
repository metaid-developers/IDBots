import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { SqliteStore } = require('../dist-electron/main/sqliteStore.js');
const { LongTermTaskStore } = require('../dist-electron/main/longTermTaskStore.js');

async function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-history-'));
  let sqlite = await SqliteStore.create(dir);
  t.after(() => {
    try { sqlite.close(); } catch {}
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  });
  const open = () => new LongTermTaskStore(sqlite.getDatabase(), sqlite.getSaveFunction());
  const tasks = open();
  const task = tasks.createUnifiedTask({ title: 'Reports', goal: 'Review', subtasks: [{ title: 'A' }, { title: 'B' }] }, 'twin').value;
  const [a, b] = task.subtasks.map(s => s.id);
  const reopen = async () => {
    sqlite.close();
    sqlite = await SqliteStore.create(dir);
    return open();
  };
  return { tasks, a, b, task, db: sqlite.getDatabase(), open, reopen };
}
function deliver(tasks, id, n) {
  const result = tasks.submitSubtaskWork(id, {
    workerMetabotId: n, workerSessionId: 'w' + n, summary: 'report ' + n, outcome: 'ready_for_review',
    evidence: [{ kind: 'file', uri: '/report.html', note: 'check ' + n }],
    artifacts: [{ kind: 'file', uri: '/report.html', sha256: String(n).padStart(64, '0') }],
  }, 'worker:' + n);
  assert.ok(result.ok, JSON.stringify(result));
  return result.value.submission;
}

test('revision paging survives new submissions, restart and same-path replacement without mixing siblings', async t => {
  const { tasks, a, b, reopen } = await setup(t);
  for (let i = 1; i <= 13; i++) assert.equal(deliver(tasks, a, i).revision, i);
  assert.equal(deliver(tasks, b, 25).revision, 1);
  const first = tasks.deliveryHistory(a, 13);
  assert.deepEqual(first.revisions.map(s => s.revision), [12,11,10,9,8,7,6,5,4,3]);
  assert.equal(first.hasMore, true);
  deliver(tasks, a, 14);
  const fresh = await reopen();
  const second = fresh.deliveryHistory(a, 3);
  assert.deepEqual(second.revisions.map(s => s.revision), [2,1]);
  assert.equal(second.hasMore, false);
  assert.equal(second.revisions[1].workerSessionId, 'w1');
  assert.equal(second.revisions[1].evidence[0].note, 'check 1');
  assert.equal(second.revisions[1].artifacts[0].sha256, '1'.padStart(64,'0'));
  assert.equal(fresh.getSubtask(a).submission.revision, 14);
  assert.deepEqual(fresh.deliveryHistory(b, 1).revisions, []);
  assert.throws(() => fresh.deliveryHistory(a, -1));
});

test('pre-upgrade submissions start at v1 and a failed archive cannot overwrite the current version', async t => {
  const { tasks, a, db, open } = await setup(t);
  const original = deliver(tasks, a, 1);
  db.run('DROP TRIGGER archive_long_term_delivery');
  db.run('DROP TABLE long_term_delivery_history');
  db.run('ALTER TABLE long_term_subtasks DROP COLUMN delivery_revision');
  open();
  const upgraded = open();
  assert.deepEqual(upgraded.getSubtask(a).submission, original);
  db.run("CREATE TRIGGER refuse_history BEFORE INSERT ON long_term_delivery_history BEGIN SELECT RAISE(ABORT,'blocked'); END");
  assert.throws(() => deliver(upgraded, a, 2), /blocked/);
  assert.deepEqual(upgraded.getSubtask(a).submission, original);
  db.run('DROP TRIGGER refuse_history');
  assert.equal(deliver(upgraded, a, 2).revision, 2);
  assert.deepEqual(upgraded.deliveryHistory(a, 2).revisions, [original]);
});
