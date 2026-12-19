import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { SqliteStore } = require('../dist-electron/main/sqliteStore.js');
const { LongTermTaskStore } = require('../dist-electron/main/longTermTaskStore.js');

async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'idbots-task-'));
  const sqlite = await SqliteStore.create(dir);
  t.after(() => {
    sqlite.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  const db = sqlite.getDatabase();
  const store = new LongTermTaskStore(db, sqlite.getSaveFunction());
  const task = store.createTask({ title: 'Study', goal: 'Compare', subtasks: [
    { title: 'Review', acceptanceCriteria: ['Report'] },
  ] }, 'owner').value;
  store.activateTask(task.id, 'owner');
  store.beginSubtask(task.subtasks[0].id, 'twin');
  return { db, store, id: task.id, step: task.subtasks[0].id };
}

const { annotateTaskBlockage } = require('../dist-electron/main/services/taskBlockage.js');
const { OrchestrationStore } = require('../dist-electron/main/orchestrationStore.js');
const { CoworkStore } = require('../dist-electron/main/coworkStore.js');

test('require a failed current attempt followed by failed supervision, then clear on retry', async t => {
  const { db, store, id, step } = await fixture(t);
  new CoworkStore(db, () => {}, { deferHeavyStartupMaintenance: true });
  new OrchestrationStore(db, () => {});
  db.run("INSERT INTO cowork_sessions(id,title,cwd,created_at,updated_at,status,last_turn_failed_at_ms) VALUES ('sup','Review','',1,2,'error',5)");
  db.run('INSERT INTO kv(key,value,updated_at) VALUES (?,?,1)', ['studio_supervision_session:ltt:' + id, JSON.stringify('sup')]);
  db.run("INSERT INTO orchestration_tasks(id,owner_intent,twin_metabot_id,owner_global_meta_id,longterm_task_id,longterm_subtask_id,created_at,updated_at) VALUES ('o','Verify',1,'local',?,?,1,2)", [id, step]);
  db.run("INSERT INTO orchestration_steps(id,task_id,ordinal,title,objective,created_at,updated_at) VALUES ('s','o',1,'Verify','Review',1,2)");
  db.run("INSERT INTO orchestration_attempts(id,step_id,idempotency_key,worker_metabot_id,prompt,queued_at,finished_at,status,error) VALUES ('a','s','a',2,'Draft',1,'1970-01-01T00:00:00.010Z','failed','ME_ADMISSION_MISMATCH')");
  const read = () => {
    const { cards } = store.listBoard();
    annotateTaskBlockage(db, cards);
    return cards[0].blockage;
  };
  assert.equal(read(), undefined);
  db.run('UPDATE cowork_sessions SET last_turn_failed_at_ms=12');
  assert.equal(read(), 'model_quota');
  assert.equal(store.getTask(id).currentSubtaskStatus, 'in_progress');
  db.run("UPDATE cowork_sessions SET status='running'");
  assert.equal(read(), undefined);
  db.run("UPDATE cowork_sessions SET status='error'");
  db.run("INSERT INTO orchestration_attempts(id,step_id,idempotency_key,worker_metabot_id,prompt,queued_at,status) VALUES ('b','s','b',2,'Retry',13,'running')");
  assert.equal(read(), undefined);
  db.run("UPDATE orchestration_attempts SET status='completed' WHERE id='b'");
  assert.equal(read(), undefined);
});
