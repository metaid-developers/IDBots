import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createNativeSqliteDatabase } = require('../dist-electron/main/nativeSqliteDatabase.js');
const { LongTermTaskStore } = require('../dist-electron/main/longTermTaskStore.js');
const { StudioDecisionQueueStore } = require('../dist-electron/main/studioDecisionQueueStore.js');
const { annotateTaskDecisions, hasOpenTaskDecision } = require('../dist-electron/main/services/taskDecisionLinks.js');

function fixture(t) {
  const db = createNativeSqliteDatabase(':memory:');
  t.after(() => db.close());
  new LongTermTaskStore(db, () => {});
  db.run(`INSERT INTO long_term_tasks(id,title,goal,stage,parent_task_id,created_at,updated_at)
    VALUES ('root','Root','DC-54','done',NULL,'a','a'),
      ('a','Nova','DC-54','active','root','a','a'), ('b','Echo','DC-54','active','root','a','a'),
      ('c','Unrelated','Other','active',NULL,'a','a');
    INSERT INTO long_term_subtasks(id,task_id,ordinal,title,status,created_at,updated_at)
    VALUES ('rule','a',1,'Choose','waiting_owner','a','a'),
      ('parallel','a',2,'Review','waiting_owner','a','a'),
      ('echo','b',1,'Second review','in_progress','a','a'),
      ('elsewhere','c',1,'Other review','waiting_owner','a','a')`);
  const queue = new StudioDecisionQueueStore(db, () => {});
  const enqueue = overrides => queue.enqueue({
    twinMetabotId: 1, title: 'DC-54', question: 'Which rule?', kind: 'decision',
    longtermTaskId: 'a', longtermSubtaskId: 'rule', ...overrides,
  }).item;
  const cards = [{ id: 'a', currentSubtaskId: 'parallel' }, { id: 'b' }, { id: 'c' }];
  return { db, queue, enqueue, cards };
}

test('Session provenance separates a multi-chapter Studio source from mislabelled worker history', t => {
  const {db} = fixture(t);
  db.run(`CREATE TABLE cowork_sessions(id TEXT PRIMARY KEY, title, metabot_id, status, auto_origin, session_type);
    CREATE TABLE orchestration_tasks(id,source_session_id);
    CREATE TABLE orchestration_steps(task_id,assignee_metabot_id);
    CREATE TABLE group_tasks(id,source_session_id);
    CREATE TABLE group_task_members(task_id,metabot_id);
    INSERT INTO cowork_sessions VALUES ('studio','Older chapter',1,'running',NULL,'browser'),
      ('worker','Review',2,'completed','orchestration','standard'),
      ('user','Consult',2,'completed',NULL,'standard');`);
  const store = new LongTermTaskStore(db, () => {});
  for (const id of ['studio','worker','user']) {
    store.linkSession('a',id,{role:id === 'studio' ? 'origin' : 'discussion',channel:'studio'});
  }
  const {sessionLinks} = store.getTask('a');
  assert.deepEqual(Object.fromEntries(sessionLinks.map(link => [link.sessionId,link.sessionSurface])),
    {studio:'studio',worker:'process',user:'botworks'});
});

test('DC-54: only an exact open step binding replaces ordinary board review', t => {
  const { db, queue, enqueue, cards } = fixture(t);
  enqueue({ longtermSubtaskId: null });
  enqueue({ longtermTaskId: 'b', longtermSubtaskId: 'rule' });
  enqueue({ longtermTaskId: null, longtermSubtaskId: 'parallel' });
  annotateTaskDecisions(db, cards);
  assert.ok(cards.every(card => !card.studioDecisions));
  assert.equal(hasOpenTaskDecision(db, 'rule'), false);
  const { id } = enqueue({ options: [{ label: 'Echo', acceptSubtaskIds: ['rule', 'echo'] }] });
  assert.equal(hasOpenTaskDecision(db, 'rule'), true);
  assert.equal(hasOpenTaskDecision(db, 'parallel'), false);
  assert.equal(hasOpenTaskDecision(db, 'echo'), false);
  annotateTaskDecisions(db, cards);
  assert.deepEqual(cards[0].studioDecisions, [{ id, stepId: 'rule' }]);
  queue.cancel(id, 'Withdrawn');
  assert.equal(hasOpenTaskDecision(db, 'rule'), false);
  annotateTaskDecisions(db, cards);
  assert.equal(cards[0].studioDecisions, undefined);
});

test('Joint acceptance covers the sibling even when only its detail is visible', t => {
  const { db, queue, enqueue, cards } = fixture(t);
  const { id } = enqueue({ kind: 'acceptance', options: [
    { label: 'Accept both', acceptSubtaskIds: ['rule', 'echo'] },
    { label: 'Repeated target', acceptSubtaskIds: ['echo', 'rule'] },
    { label: 'Invalid scope', acceptSubtaskIds: ['rule', 'elsewhere', 'missing'] },
  ] });
  annotateTaskDecisions(db, [cards[1]]);
  assert.deepEqual(cards[1].studioDecisions, [{ id, stepId: 'echo' }]);
  assert.equal(hasOpenTaskDecision(db, 'echo'), true);
  assert.equal(hasOpenTaskDecision(db, 'elsewhere'), false);
  assert.equal(hasOpenTaskDecision(db, 'missing'), false);
  db.run("UPDATE studio_decision_queue SET options_json='legacy text'");
  assert.equal(hasOpenTaskDecision(db, 'echo'), false);
  assert.equal(hasOpenTaskDecision(db, 'rule'), true);
  queue.resolve(id, 'Done');
  assert.equal(hasOpenTaskDecision(db, 'rule'), false);
});

test('A quoted reply and a failed turn both retain the board guard until the Studio ruling', t => {
  const { db, queue, enqueue, cards } = fixture(t);
  const { id } = enqueue();
  const now = Date.now();
  queue.claimNextForPresentation(1, 'studio', new Date(now).toISOString());
  db.run(`CREATE TABLE cowork_sessions(id,metabot_id,session_type,auto_origin,archived_at,status,
    last_turn_completed_at_ms,last_turn_failed_at_ms);
    INSERT INTO cowork_sessions VALUES ('studio',1,'browser',NULL,NULL,'running',NULL,NULL);
    CREATE TABLE cowork_messages(session_id,type,content,metadata,created_at,sequence)`);
  db.run("INSERT INTO cowork_messages VALUES ('studio','user',?,?,?,1)", [
    '> [decision:' + id + ']\n\nRule two', JSON.stringify({ submissionId: 'reply', submissionMode: 'continue' }), now + 1,
  ]);
  annotateTaskDecisions(db, cards);
  assert.deepEqual(cards[0].studioDecisions, [{ id, stepId: 'rule', replyState: 'processing' }]);
  assert.equal(hasOpenTaskDecision(db, 'rule'), true);
  db.run('UPDATE cowork_sessions SET last_turn_failed_at_ms=?', [now + 2]);
  annotateTaskDecisions(db, cards);
  assert.deepEqual(cards[0].studioDecisions, [{ id, stepId: 'rule', replyState: 'unresolved' }]);
  assert.equal(hasOpenTaskDecision(db, 'rule'), true);
  queue.resolve(id, 'Rule two');
  annotateTaskDecisions(db, cards);
  assert.equal(cards[0].studioDecisions, undefined);
  assert.equal(hasOpenTaskDecision(db, 'rule'), false);
});

test('Owner actions apply only to the reviewed task and version, including after an identical replay', t => {
  const { db } = fixture(t);
  const tasks = new LongTermTaskStore(db, () => {});
  const version = id => tasks.getTaskForDecision(id).decisionVersion;
  const reviewed = version('a');
  db.run("UPDATE long_term_subtasks SET title='Changed after review' WHERE id='rule'");
  const current = version('a');
  assert.notEqual(reviewed, current);
  const accept = expectedVersion => tasks.applyOwnerDecision({
    kind: 'accept', subtaskId: 'rule', expectedVersion,
  });
  for (const stale of ['', reviewed, version('b')]) {
    assert.match(accept(stale).error, /^STALE_DECISION/);
    assert.equal(tasks.getSubtask('rule').status, 'waiting_owner');
  }
  assert.equal(accept(current).ok, true);
  assert.equal(tasks.getSubtask('rule').status, 'accepted');
  assert.match(accept(current).error, /^STALE_DECISION/);
  assert.equal(tasks.getSubtask('parallel').status, 'waiting_owner');
});

test('The desktop activity bridge never opens process logs to gateway clients', () => {
  const { lookupInvokeChannel } = require('../dist-electron/main/gateway/allowlist.js');
  assert.equal(lookupInvokeChannel('activityCenter:read').tier, 'N');
});
