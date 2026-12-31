import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { require as load } from 'tsx/cjs/api';
import { createSqliteStore } from './memoryTestUtils.mjs';

const require = createRequire(import.meta.url);
const { activityDecisionCount, readActivity } = load('../src/main/services/activityCenter.ts', import.meta.url);
const { buildRows, quoteForStudio } = load('../src/renderer/components/activityCenter/model.ts', import.meta.url);

async function fixture(t) {
  const { db, cleanup, userDataPath } = await createSqliteStore();
  t.after(cleanup);
  for (const name of ['CoworkStore','ScheduledTaskStore','StudioDecisionQueueStore','OrchestrationStore','LongTermTaskStore','ProactiveFollowUpStore']) {
    const module = name[0].toLowerCase() + name.slice(1);
    const Store = require('../dist-electron/main/' + module + '.js')[name];
    new Store(db, () => {}, { deferHeavyStartupMaintenance: true });
  }
  db.run(`
    INSERT INTO long_term_tasks(id,title,goal,stage,origin_channel,acceptance_delegate,current_subtask_id,created_at,updated_at)
      VALUES ('t','Draft','Compare','active','studio',0,'first',1,20);
    INSERT INTO long_term_subtasks(id,task_id,ordinal,title,status,accepted_by,preferred_channel,created_at,updated_at)
      VALUES ('first','t',1,'First','accepted','owner','delegate_bot',1,20),
             ('second','t',2,'Second','in_progress',NULL,'delegate_bot',1,10),
             ('final','t',3,'Consolidate','pending',NULL,'owner_together',1,1);
    UPDATE long_term_subtasks SET submission_json='{"outcome":"ready_for_review","twinVerification":{"passed":true}}'
      WHERE id IN ('first','second');
    INSERT INTO studio_decision_queue(id,dedupe_key,twin_metabot_id,longterm_task_id,longterm_subtask_id,kind,status,
      title,resolution_note,report_html_path,created_at,updated_at)
      VALUES ('old','old',1,'t','first','acceptance','resolved','First','Old ruling','/old.html',12,20);
    INSERT INTO orchestration_tasks(id,owner_intent,twin_metabot_id,owner_global_meta_id,longterm_task_id,longterm_subtask_id,status,created_at,updated_at)
      VALUES ('job','Compare',1,'local','t','second','review',1,9);
    INSERT INTO orchestration_steps(id,task_id,ordinal,title,objective,status,created_at,updated_at)
      VALUES ('step','job',1,'Review','Review','waiting_input',1,9);
    INSERT INTO orchestration_attempts(id,step_id,idempotency_key,worker_metabot_id,prompt,queued_at,finished_at,status)
      VALUES ('a','step','a',2,'Draft',1,8,'completed');
  `);
  return { db, read: () => readActivity(db, userDataPath, false) };
}

test('a partial owner ruling leaves one stable recovery link, never a second decision or an approval', async t => {
  const { db, read } = await fixture(t);
  const changes = () => db.exec('SELECT total_changes()')[0].values[0][0];
  const before = changes();
  for (let i=0; i<2; i++) {
    const snapshot = read();
    assert.equal(activityDecisionCount(db), 1);
    const notices = buildRows(snapshot, 'notification');
    assert.deepEqual(notices.map(n => [n.key,n.at]), [['blocked:task:t',20]]);
    const p = notices[0].process;
    assert.equal(p.blocker.kind, 'owner_review_gap');
    assert.equal(p.blocker.stepId, 'second');
    assert.ok(p.blocker.reason.includes(p.blocker.step));
    assert.deepEqual(p.decisions, []);
    assert.equal(p.rulings[0].note, 'Old ruling');
    for (const mode of ['task','process']) assert.equal(buildRows(snapshot, mode)[0].process, p);
    const draft = quoteForStudio(p, undefined, undefined, false);
    assert.match(draft, /\[task:t\].*\[second\].*no approval/s);
    assert.doesNotMatch(draft, /Old ruling|old\.html|\[first\]/);
    assert.match(quoteForStudio(p), /不代表批准/);
  }
  assert.equal(changes(), before);
});

test('a signed delegation still needs owner review only for the same submission and attempt', async t => {
  const { db, read } = await fixture(t);
  const at = n => new Date(1798000000000 + n).toISOString();
  const submission = { outcome:'ready_for_review', workerSessionId:'seat', workerMetabotId:2, submittedAt:at(6),
    twinVerification:{ passed:true, metabotId:1, reviewedAt:at(9) } };
  db.run("UPDATE long_term_subtasks SET submission_json=? WHERE id='second'", [JSON.stringify(submission)]);
  db.run("UPDATE orchestration_tasks SET origin='twin_delegate',status='completed'");
  db.run("UPDATE orchestration_steps SET status='completed',active_attempt_id=NULL");
  db.run("UPDATE orchestration_attempts SET worker_session_id='seat',queued_at=?,started_at=?,finished_at=?", [at(1),at(2),at(8)]);
  function check(expected) {
    assert.equal(activityDecisionCount(db), expected);
    const notices = buildRows(read(), 'notification');
    assert.equal(notices.length, expected);
    if (expected) {
      assert.equal(notices[0].process.blocker.stepId, 'second');
      assert.deepEqual(notices[0].process.decisions, []);
    }
  }
  const sign = (id, twin, n) => db.run(`INSERT INTO orchestration_step_acceptances
    (id,task_id,step_id,accepted_by_metabot_id,created_at) VALUES (?,'job','step',?,?)`, [id,twin,at(n)]);
  check(0);
  sign('old',1,5);
  sign('wrong-twin',3,10);
  check(0);
  sign('current',1,10);
  check(1);
  for (const [sql, params = []] of [
    ["UPDATE orchestration_tasks SET origin='owner'"],
    ["UPDATE orchestration_steps SET status='waiting_input'"],
    ["UPDATE orchestration_attempts SET worker_session_id='other'"],
    ["UPDATE orchestration_attempts SET worker_metabot_id=3"],
    ["UPDATE long_term_subtasks SET submission_json=json_set(submission_json,'$.submittedAt',?) WHERE id='second'", [at(11)]],
    ["UPDATE long_term_subtasks SET submission_json=json_set(submission_json,'$.twinVerification.metabotId',3) WHERE id='second'"],
    [`INSERT INTO orchestration_attempts(id,step_id,idempotency_key,worker_metabot_id,worker_session_id,prompt,queued_at,finished_at,status)
      VALUES ('b','step','b',2,'seat','Retry',?,?,'completed')`, [at(11),at(15)]],
    ["UPDATE long_term_subtasks SET status='accepted',accepted_by='owner' WHERE id='second'"],
  ]) {
    db.run('SAVEPOINT different');
    db.run(sql, params);
    check(0);
    db.run('ROLLBACK TO different; RELEASE different');
  }
  check(1);
});

test('only a stranded, verified, owner-only Studio step qualifies and a real request takes precedence', async t => {
  const { db, read } = await fixture(t);
  for (const [sql, count = 0] of [
    ["UPDATE long_term_tasks SET stage='done'"],
    ["UPDATE long_term_tasks SET stage='paused'"],
    ["UPDATE long_term_tasks SET acceptance_delegate=1"],
    ["UPDATE long_term_tasks SET origin_channel='other'"],
    ["UPDATE long_term_subtasks SET accepted_by='twin' WHERE id='first'"],
    ["UPDATE studio_decision_queue SET kind='decision'"],
    ["UPDATE studio_decision_queue SET longterm_subtask_id='second'"],
    ["UPDATE long_term_subtasks SET submission_json='bad' WHERE id='second'"],
    ["UPDATE long_term_subtasks SET submission_json=json_set(submission_json,'$.twinVerification.invalidatedAt','later') WHERE id='second'"],
    ["UPDATE long_term_subtasks SET status='accepted' WHERE id='second'"],
    ["UPDATE long_term_subtasks SET lease_attempt_id='new' WHERE id='second'"],
    ["UPDATE long_term_subtasks SET preferred_channel='delegate_bot' WHERE id='final'"],
    ["UPDATE orchestration_tasks SET status='completed'"],
    ["UPDATE orchestration_attempts SET status='failed'"],
    ...['queued','running','timed_out','failed'].map(status => [
      `INSERT INTO orchestration_attempts(id,step_id,idempotency_key,worker_metabot_id,prompt,queued_at,status)
        VALUES ('b','step','b',2,'Retry',${status==='failed' ? 21 : 0},'${status}')`,
    ]),
    [`INSERT INTO cowork_sessions(id,title,cwd,status,created_at,updated_at) VALUES ('sup','Review','','running',1,2);
      INSERT INTO kv(key,value,updated_at) VALUES ('studio_supervision_session:ltt:t','"sup"',1)`],
    ["UPDATE long_term_subtasks SET status='waiting_owner' WHERE id='second'", 1],
    [`INSERT INTO studio_decision_queue(id,dedupe_key,twin_metabot_id,orchestration_task_id,title,created_at,updated_at)
      VALUES ('new','new',1,'job','Review',21,21)`, 1],
    [`INSERT INTO studio_decision_queue(id,dedupe_key,twin_metabot_id,kind,options_json,title,created_at,updated_at)
      VALUES ('joint','joint',1,'acceptance','[{"acceptSubtaskIds":["second","other"]}]','Review',21,21)`, 1],
    [`INSERT INTO proactive_follow_ups(id,canonical_key,twin_metabot_id,tier,promoted_task_id,title,created_at,updated_at)
      VALUES ('new','new',1,'light_decision','t','Review',21,21)`, 1],
  ]) {
    db.run('SAVEPOINT scenario');
    db.run(sql);
    const snapshot = read();
    assert.equal(snapshot.processes.some(p => p.blocker), false, sql);
    assert.equal(activityDecisionCount(db), count, sql);
    assert.equal(buildRows(snapshot, 'notification').length, count, sql);
    db.run('ROLLBACK TO scenario; RELEASE scenario');
  }
});
