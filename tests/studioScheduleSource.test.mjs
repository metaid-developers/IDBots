import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { SqliteStore } = require('../dist-electron/main/sqliteStore.js');
const { readActivity } = require('../dist-electron/main/services/activityCenter.js');

async function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'idbots-schedule-source-'));
  const store = await SqliteStore.create(directory);
  t.after(() => {
    store.close();
    try { fs.rmSync(directory, { recursive:true, force:true, maxRetries:5, retryDelay:100 }); }
    catch { /* Windows may still hold the file. */ }
  });
  const db = store.getDatabase();
  for (const name of ['CoworkStore', 'ScheduledTaskStore', 'StudioDecisionQueueStore', 'OrchestrationStore', 'LongTermTaskStore', 'ProactiveFollowUpStore']) {
    const module = name[0].toLowerCase() + name.slice(1);
    const Store = require('../dist-electron/main/' + module + '.js')[name];
    new Store(db, () => {}, { deferHeavyStartupMaintenance: true });
  }
  db.run(`INSERT INTO cowork_sessions(id,title,cwd,metabot_id,session_type,assistant_mode,created_at,updated_at)
    VALUES ('studio','Studio','',1,'browser',1,1,2)`);
  const task = id => db.run(`INSERT INTO long_term_tasks
    (id,title,goal,stage,origin_channel,origin_session_id,definition_session_id,created_at,updated_at)
    VALUES (?,?,'Check','done','studio','studio','studio',1,2)`,[id,id]);
  const schedule = (id, session, context) => db.run(`INSERT INTO scheduled_tasks
    (id,name,schedule_json,prompt,origin,origin_session_id,origin_context,created_at,updated_at)
    VALUES (?,?,'{"type":"at"}','Reminder','agent',?,?,3,4)`,[id,id,session,context]);
  const read = id => readActivity(db, directory, false).processes.find(p => p.id === 'schedule:' + id);
  return { db, task, schedule, read };
}

test('a Studio reminder cannot inherit DC-63 or any other task in the same conversation', async t => {
  const { db, task, schedule, read } = await fixture(t);
  task('DC-63');
  schedule('reminder','studio','studio');
  schedule('legacy','studio',null);
  for (const next of [null,'another']) {
    if (next) task(next);
    for (const scan of ['OFF','ON']) {
      db.run('PRAGMA reverse_unordered_selects = ' + scan);
      assert.equal(read('reminder').origin, 'Studio');
      assert.equal(read('reminder').sourceId, undefined);
      assert.equal(read('legacy').sourceId, undefined);
    }
  }
});

test('schedules retain genuine Studio and dedicated worker sources', async t => {
  const { db, task, schedule, read } = await fixture(t);
  schedule('reminder','studio','studio');
  assert.equal(read('reminder').sourceId, 'studio:session:studio');
  task('owner');
  db.run(`INSERT INTO task_session_links(task_id,session_id,role,created_at,updated_at)
    VALUES ('owner','worker','worker_exec',1,2)`);
  schedule('check','worker','cowork');
  assert.equal(read('check').sourceId, 'task:owner');
});
