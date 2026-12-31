import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

function database(t) {
  const sql = new DatabaseSync(':memory:');
  t.after(() => sql.close());
  return {
    run: (query, args = []) => args.length ? sql.prepare(query).run(...args) : sql.exec(query),
    exec(query, args = []) {
      const rows = sql.prepare(query).all(...args);
      return rows.length ? [{ columns: Object.keys(rows[0]), values: rows.map(Object.values) }] : [];
    },
  };
}

const { LongTermTaskStore } = require('../dist-electron/main/longTermTaskStore.js');
const { OrchestrationStore } = require('../dist-electron/main/orchestrationStore.js');
const { StudioDecisionQueueStore } = require('../dist-electron/main/studioDecisionQueueStore.js');
const { bindJointOptions, acceptJointDecision } = require('../dist-electron/main/services/studioJointAcceptance.js');

function fixture(t) {
  const db = database(t);
  const save = () => {};
  const tasks = new LongTermTaskStore(db, save);
  const jobs = new OrchestrationStore(db, save);
  // The app normally applies these SqliteStore migrations before opening the ledger.
  for (const field of ['conclusion','by','at','pin_id','processed_at','processed_by',
    'processed_hash','receipt','receipt_pin_id']) {
    db.run(`ALTER TABLE orchestration_tasks ADD COLUMN closure_${field} TEXT`);
  }
  const queue = new StudioDecisionQueueStore(db, save);
  db.run(`
    INSERT INTO long_term_tasks(id,title,goal,stage,parent_task_id,created_at,updated_at)
    VALUES ('root','Example','Replay','done',NULL,'a','a'),
      ('tue','Process','Fix','active','root','a','a'), ('fri','Notifications','Fix','active','root','a','a'),
      ('other','Unrelated','Keep','active','root','a','a');
    INSERT INTO long_term_subtasks(id,task_id,ordinal,title,status,submission_json,created_at,updated_at)
    SELECT id||'-v2',id,1,title,CASE WHEN id='fri' THEN 'waiting_owner' ELSE 'in_progress' END,
      '{"outcome":"ready_for_review","submittedAt":"v2"}','a','a' FROM long_term_tasks WHERE id!='root';
    INSERT INTO orchestration_tasks(id,owner_intent,twin_metabot_id,owner_global_meta_id,status,origin,
      longterm_task_id,longterm_subtask_id,created_at,updated_at)
      VALUES ('job','review',1,'owner','review','twin_delegate','tue','tue-v2','a','a');
    INSERT INTO orchestration_steps(id,task_id,ordinal,title,objective,status,created_at,updated_at)
      VALUES ('step','job',1,'Correction','confirm wording','waiting_input','a','a');
  `);
  const card = {
    kind: 'acceptance', twinMetabotId: 1, title: 'Both revisions', question: 'Accept both?',
    longtermTaskId: 'fri', longtermSubtaskId: 'fri-v2',
    options: [{ label: 'Accept both', acceptSubtaskIds: ['tue-v2','fri-v2'] }, { label: 'Revise' }],
  };
  const { item } = queue.enqueue({ ...card, options: bindJointOptions(tasks, card) });
  queue.claimNextForPresentation(1, 'studio');
  const resolve = overrides => acceptJointDecision({ db, save, tasks, jobs, queue }, {
    id: item.id, sid: 'studio', twin: 1, label: 'Accept both', note: 'A', ...overrides,
  });
  return { resolve, db, tasks, jobs, queue, id: item.id, card };
}

test('DC-47: one A closes both submitted revisions and the waiting step only', t => {
  const { resolve, tasks, jobs, queue, id } = fixture(t);
  assert.throws(() => resolve({ sid: 'other' }), /NOT_PRESENTED/);
  assert.throws(() => resolve({ label: 'Revise' }), /NOT_PRESENTED/);
  assert.deepEqual(resolve().acceptedTaskIds, ['tue','fri']);
  for (const task of ['tue','fri']) assert.equal(tasks.getTask(task).stage, 'done');
  assert.equal(tasks.getTask('other').stage, 'active');
  assert.equal(jobs.getTask('job').status, 'completed');
  assert.equal(jobs.listSteps('job')[0].status, 'completed');
  assert.equal(queue.getById(id).status, 'resolved');
  assert.throws(() => resolve(), /NOT_PRESENTED/);
});

test('stale second revision rolls back the first and leaves the ruling pending', t => {
  const { resolve, tasks, jobs, queue, db, id } = fixture(t);
  db.run("UPDATE long_term_subtasks SET submission_json=replace(submission_json,'v2','v3') WHERE id='fri-v2'");
  assert.throws(() => resolve(), /STALE/);
  assert.equal(tasks.getTask('tue').stage, 'active');
  assert.equal(jobs.listSteps('job')[0].status, 'waiting_input');
  assert.equal(queue.getById(id).status, 'presenting');
});

test('DC-57: a bound joint briefing supersedes only the exact queued owner fallbacks', t => {
  const { db, tasks, queue, card, id } = fixture(t);
  queue.cancel(id, 'Retry with owner brief');
  const reminder = (task, key = 'ltt_wait_owner:' + task, twin = 1) => queue.enqueue({
    twinMetabotId: twin, title: 'Fallback', question: 'Confirm?', kind: 'acceptance',
    longtermTaskId: task, longtermSubtaskId: task + '-v2', dedupeKey: key,
  }).item.id;
  const other = [reminder('other'), reminder('tue','another-question'), reminder('tue','ltt_wait_owner:tue',2)];
  const fallback = reminder('tue');
  assert.equal(queue.getById(fallback).status, 'queued');
  queue.enqueue({ ...card, options: bindJointOptions(tasks, card) });
  assert.equal(queue.getById(fallback).status, 'cancelled');
  for (const key of other) assert.equal(queue.getById(key).status, 'queued');
  for (const key of other) queue.cancel(key, 'Done');
  const { hasOpenTaskDecision } = require('../dist-electron/main/services/taskDecisionLinks.js');
  assert.equal(hasOpenTaskDecision(db, 'tue-v2'), true);
  assert.equal(hasOpenTaskDecision(db, 'other-v2'), false);
});

test('reject live attempts, cross-family work and duplicated ids', t => {
  const { db, resolve, tasks, card } = fixture(t);
  db.run("INSERT INTO orchestration_attempts(id,step_id,idempotency_key,worker_metabot_id,status,prompt,queued_at) VALUES ('run','step','key',3,'running','test','a')");
  assert.throws(() => resolve(), /LIVE_ATTEMPT/);
  db.run("UPDATE long_term_tasks SET parent_task_id=NULL WHERE id='tue'");
  assert.throws(() => resolve(), /INELIGIBLE/);
  card.options[0].acceptSubtaskIds = ['fri-v2','fri-v2'];
  assert.throws(() => bindJointOptions(tasks, card), /INVALID_JOINT_SCOPE/);
});

test('only exact generated fallback reminders are superseded', t => {
  const { resolve, queue } = fixture(t);
  const fallback = queue.enqueue({
    twinMetabotId: 1, title: 'Fallback', question: 'Confirm?', kind: 'acceptance',
    longtermTaskId: 'tue', longtermSubtaskId: 'tue-v2', dedupeKey: 'ltt_wait_owner:tue',
  }).item;
  const separate = queue.enqueue({
    twinMetabotId: 1, title: 'Different ruling', question: 'Publish?', kind: 'decision',
    longtermTaskId: 'fri', longtermSubtaskId: 'fri-v2',
  }).item;
  assert.throws(() => resolve(), /OTHER_DECISION_PENDING/);
  assert.equal(queue.getById(fallback.id).status, 'queued');
  queue.cancel(separate.id, 'Withdrawn');
  resolve();
  assert.equal(queue.getById(fallback.id).status, 'cancelled');
});

test('DC-47: no joint sign-off without independent verification of each covered draft', t => {
  const { db, resolve, queue, id } = fixture(t);
  db.run(`UPDATE long_term_subtasks SET acceptance_criteria_json='["Check wording"]' WHERE id='tue-v2'`);
  assert.throws(() => resolve(), /TWIN_VERIFICATION_REQUIRED/);
  assert.equal(queue.getById(id).status, 'presenting');
});
