import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { LongTermTaskStore } = require('../dist-electron/main/longTermTaskStore.js');
const { StudioDecisionQueueStore } = require('../dist-electron/main/studioDecisionQueueStore.js');
const { bindJointOptions, acceptJointDecision } = require('../dist-electron/main/services/studioJointAcceptance.js');
const { applyStudioRuling } = require('../dist-electron/main/services/studioRuling.js');

function setup(t) {
  const sql = new DatabaseSync(':memory:');
  t.after(() => sql.close());
  const db = {
    run(query, args = []) { return args.length ? sql.prepare(query).run(...args) : sql.exec(query); },
    exec(query, args = []) {
      const rows = sql.prepare(query).all(...args);
      return rows.length ? [{ columns: Object.keys(rows[0]), values: rows.map(Object.values) }] : [];
    },
  };
  const save = () => {};
  const tasks = new LongTermTaskStore(db, save);
  const queue = new StudioDecisionQueueStore(db, save);
  const jobs = { listTasksForLongTermSubtask: () => [] };
  db.run(`
    CREATE TABLE cowork_sessions (id, metabot_id, session_type, auto_origin, archived_at);
    INSERT INTO cowork_sessions VALUES ('studio',1,'browser',NULL,NULL);
    CREATE TABLE cowork_messages (id, session_id, type, content, metadata, created_at, sequence);
    INSERT INTO long_term_tasks(id,title,goal,stage,parent_task_id,created_at,updated_at)
      VALUES ('root','Delivery','Demo','active',NULL,'a','a'),
        ('other','Unrelated','Separate','active',NULL,'a','a');
    INSERT INTO long_term_subtasks(id,task_id,ordinal,title,status,submission_json,created_at,updated_at)
      VALUES ('a','root',1,'Roster','waiting_owner','{"outcome":"ready_for_review"}','a','a'),
        ('b','root',2,'Notes','in_progress','{"outcome":"ready_for_review"}','a','a'),
        ('c','root',3,'Report','pending',NULL,'a','a'),
        ('d','other',1,'Other','pending',NULL,'a','a');
  `);
  const card = { kind:'acceptance', twinMetabotId:1, longtermTaskId:'root', longtermSubtaskId:'a',
    title:'Review', question:'Which deliveries?', options:[{ label:'Accept all', acceptSubtaskIds:['a','b'] }, { label:'Rework' }] };
  const bind = (input = card) => bindJointOptions(tasks, input);
  const present = () => {
    queue.enqueue({ ...card, options: bind() });
    return queue.claimNextForPresentation(1, 'studio');
  };
  const reply = (item, content) => {
    const time = Date.parse(item.presentedAt) + 1;
    db.run('INSERT INTO cowork_messages VALUES (?,?,?,?,?,?,1)',
      [content, 'studio', 'user', content, JSON.stringify({submissionId:'reply',submissionMode:'continue'}), time]);
    const studioOwner = { sessionId:'studio', twinId:1, messageId:content };
    if (content === 'Rework') return applyStudioRuling(db, save, queue, tasks, item.id, content, 'rework', 'studio', time, studioOwner);
    return acceptJointDecision({ db, save, tasks, jobs, queue, studioOwner },
      { sid:'studio', twin:1, id:item.id, label:content, note:content });
  };
  return { db, tasks, queue, card, bind, present, reply };
}

test('a single primary HTML cannot stand for a three-delivery acceptance', t => {
  const { card, queue } = setup(t);
  const review = {
    ...card, question:'请主人验收本次编排演示的三个成果（Atlas 的花名册 CSV、Iris 的要点 MD、Twin 的汇总报告）：是否全部验收？',
    options:[{ label:'全部验收（推荐）' }],
    evidence:[{ kind:'file', uri:fileURLToPath(new URL('../index.html', import.meta.url)), primaryDeliverable:true }],
  };
  for (const change of [{}, { options:[{ label:'Accept' }] }, { question:'Review?', options:[{ label:'A · 全部通过' }] }]) {
    assert.throws(() => queue.enqueue({ ...review, ...change }), /STUDIO_UNBOUND_JOINT_OFFER/);
  }
  assert.deepEqual(queue.listOpen(), []);
  const single = queue.enqueue({ ...review, question:'Accept the report only?', options:[{ label:'Accept' }] });
  assert.equal(single.item.status, 'queued');
});

test('"all" must include every open step, even a pending consolidation or a third reviewed submission', t => {
  const { db, card, bind, tasks, present, reply } = setup(t);
  for (const label of ['Accept all','A · 全部验收（推荐）','B · 全部通过 （推荐）','验收全部']) {
    assert.throws(() => bind({ ...card, options:[{ label, acceptSubtaskIds:['a','b'] }] }), /INVALID_JOINT_SCOPE/);
  }
  const pair = { label:'Accept both', acceptSubtaskIds:['a','b'] };
  assert.throws(() => bind({ ...card, question:'是否全部验收？', options:[pair] }), /INVALID_JOINT_SCOPE/);
  assert.throws(() => bind({ ...card, options:[{ ...pair, description:'Approve all deliveries' }] }), /INVALID_JOINT_SCOPE/);
  db.run(`UPDATE long_term_subtasks SET status='in_progress',submission_json='{"outcome":"ready_for_review"}' WHERE id='c'`);
  assert.throws(() => bind(), /INVALID_JOINT_SCOPE/);
  card.question = 'Accept all?';
  card.options = [{ label:'Accept all', acceptSubtaskIds:['a','b','c'] }, pair];
  const item = present();
  assert.deepEqual(item.options.map(o => o.submissionKeys.length), [3,2]);
  assert.equal(reply(item, 'Accept all').item.status, 'resolved');
  assert.equal(tasks.getTask('root').stage, 'done');
  assert.equal(tasks.getSubtask('d').status, 'pending');
});

test('a later child invalidates "all" before any acceptance, while the owner may still request rework', t => {
  const { db, tasks, queue, present, reply } = setup(t);
  db.run("UPDATE long_term_subtasks SET status='skipped' WHERE id='c'");
  const item = present();
  db.run("UPDATE long_term_tasks SET parent_task_id='root',stage='paused' WHERE id='other'");
  assert.throws(() => reply(item, 'Accept all'), /INVALID_JOINT_SCOPE/);
  assert.equal(queue.getById(item.id).status, 'presenting');
  assert.deepEqual(['a','b','d'].map(id => tasks.getSubtask(id).status), ['waiting_owner','in_progress','pending']);
  assert.equal(reply(item, 'Rework').item.status, 'resolved');
  assert.equal(tasks.getSubtask('a').status, 'in_progress');
});

test('a precisely scoped pair can be accepted without granting approval to the pending report', t => {
  for (const label of ['Accept both','验收两份','A · 验收通过《Roster》和《Notes》']) {
    const { card, tasks, present, reply } = setup(t);
    card.options[0].label = label;
    const item = present();
    assert.equal(reply(item, label).item.status, 'resolved');
    assert.deepEqual(['a','b','c'].map(id => tasks.getSubtask(id).status), ['accepted','accepted','pending']);
    assert.equal(tasks.getTask('root').stage, 'active');
  }
});
