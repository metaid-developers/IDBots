import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { getSqlJs } from './memoryTestUtils.mjs';

const require = createRequire(import.meta.url);
const { readActivity } = require('../dist-electron/main/services/activityCenter.js');

async function fixture(t) {
  const SQL = await getSqlJs();
  const db = new SQL.Database();
  t.after(() => db.close());
  db.run(`
    CREATE TABLE metabots(id INTEGER PRIMARY KEY,name,metabot_type);
    INSERT INTO metabots VALUES (1,'Atlas','twin'), (2,'Nova','worker'), (3,'Other','twin');
    CREATE TABLE cowork_sessions(
      id TEXT PRIMARY KEY,title DEFAULT 'private older title',metabot_id,session_type DEFAULT 'browser',
      status DEFAULT 'completed',assistant_mode DEFAULT 1,hidden_from_session_list DEFAULT 0,
      auto_origin,archived_at,updated_at DEFAULT 42);
    INSERT INTO cowork_sessions(id,metabot_id) VALUES ('studio',1);
  `);
  return { db, read: active => readActivity(db, '', false, active) };
}

test('DC-56: a live Studio turn is visible before task creation and clears independently of persisted status', async t => {
  const { db, read } = await fixture(t);
  const baseline = read();
  assert.ok(!('activeStudio' in baseline));
  const { activeStudio, ...activity } = read(id => id === 'studio');
  assert.deepEqual(activeStudio, [{botId:1, actor:'Atlas'}]);
  assert.deepEqual(activity,baseline);
  db.run("UPDATE cowork_sessions SET status='running'");
  assert.deepEqual(read(() => false).activeStudio, []);
});

test('DC-56: repeated turns and a shared Studio session cannot claim an unrelated task or expose its title', async t => {
  const { db, read } = await fixture(t);
  db.run(`
    INSERT INTO cowork_sessions(id,metabot_id) VALUES ('second',1),('other',3);
    CREATE TABLE long_term_tasks(id,title,goal,stage,parent_task_id,updated_at,definition_session_id,plan_artifact_uri);
    INSERT INTO long_term_tasks VALUES ('old','Older goal','Private goal','done',NULL,40,'studio',NULL);
  `);
  const snapshot = read(() => true);
  assert.deepEqual(snapshot.activeStudio,[{botId:1, actor:'Atlas'}, {botId:3, actor:'Other'}]);
  assert.deepEqual(snapshot.processes, read().processes);
  assert.equal(snapshot.processes.find(p => p.id === 'task:old').runs, undefined);
});

test('DC-56: only visible, human-facing Studio sessions belonging to known Twins can signal presence', async t => {
  const { db, read } = await fixture(t);
  db.run(`
    INSERT INTO cowork_sessions(id,metabot_id) VALUES ('worker',2),('unknown',99),('orphan',NULL);
    INSERT INTO cowork_sessions(id,metabot_id,assistant_mode) VALUES ('plain-browser',1,0);
    INSERT INTO cowork_sessions(id,metabot_id,hidden_from_session_list) VALUES ('hidden',1,1);
    INSERT INTO cowork_sessions(id,metabot_id,archived_at) VALUES ('archived',1,145);
    INSERT INTO cowork_sessions(id,metabot_id,session_type) VALUES ('botworks',1,'standard');
    INSERT INTO cowork_sessions(id,metabot_id,auto_origin) VALUES ('autonomous',1,'schedule');
  `);
  const checked = [];
  const snapshot = read(id => {
    checked.push(id);
    return id !== 'studio';
  });
  assert.deepEqual(checked, ['studio']);
  assert.deepEqual(snapshot.activeStudio, []);
});

test('DC-56: a visible legacy supervisor needs a matching task, Studio, reverse binding and Twin', async t => {
  const { db, read } = await fixture(t);
  db.run(`
    CREATE TABLE long_term_tasks(id,title,goal,stage,parent_task_id,updated_at,definition_session_id,plan_artifact_uri);
    INSERT INTO long_term_tasks VALUES ('live','New goal','Check','active',NULL,41,'studio',NULL);
    INSERT INTO cowork_sessions(id,metabot_id) VALUES ('another',1);
    INSERT INTO cowork_sessions(id,title,metabot_id,session_type,auto_origin,status)
      VALUES ('review','[督办] Verify',1,'standard','orchestration','running');
    CREATE TABLE kv(key PRIMARY KEY,value);
    INSERT INTO kv VALUES ('studio_supervision_session:ltt:live','"review"'), ('studio_supervision_origin:review','"studio"');
  `);
  const runs = active => read(active).processes.flatMap(p => p.runs ?? []);
  const [review] = runs(id => id === 'review');
  assert.equal(review.taskId,'live');
  assert.equal(review.kind,'supervision');
  assert.equal(review.state,'running');
  assert.equal(review.startedAt,undefined);
  assert.equal(review.endedAt,undefined);
  assert.equal(runs(() => false)[0].state,'idle');
  assert.equal(db.exec("SELECT hidden_from_session_list FROM cowork_sessions WHERE id='review'")[0].values[0][0],0);
  for (const sql of [
    "UPDATE cowork_sessions SET title='Worker' WHERE id='review'",
    "UPDATE cowork_sessions SET metabot_id=3 WHERE id='review'",
    "UPDATE cowork_sessions SET archived_at=1 WHERE id='review'",
    "UPDATE cowork_sessions SET auto_origin=NULL WHERE id='review'",
    "UPDATE cowork_sessions SET assistant_mode=0 WHERE id='studio'",
    "UPDATE metabots SET metabot_type='worker' WHERE id=1",
    "DELETE FROM kv WHERE key='studio_supervision_origin:review'",
    "UPDATE kv SET value=json_quote('another') WHERE key='studio_supervision_origin:review'",
    "INSERT INTO kv VALUES ('studio_supervision_session:ltt:other',json_quote('review'))",
  ]) {
    db.run('SAVEPOINT invalid');
    db.run(sql);
    assert.deepEqual(runs(),[],sql);
    db.run('ROLLBACK TO invalid; RELEASE invalid');
  }
});
