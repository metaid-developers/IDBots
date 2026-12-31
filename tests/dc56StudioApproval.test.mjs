import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';

const require = createRequire(import.meta.url);
const { LongTermTaskStore } = require('../dist-electron/main/longTermTaskStore.js');
const { StudioDecisionQueueStore } = require('../dist-electron/main/studioDecisionQueueStore.js');
const { applyStudioRuling } = require('../dist-electron/main/services/studioRuling.js');
const { acceptJointDecision, bindJointOptions } = require('../dist-electron/main/services/studioJointAcceptance.js');
const { isExplicitOwnerApproval } = require('../dist-electron/main/services/studioApproval.js');

function setup(t, kind = 'acceptance', joint = false, { label = 'Accept both', recommended = false, other = 'Rework', legacy = false } = {}) {
  const sql = new DatabaseSync(':memory:');
  t.after(() => sql.close());
  const db = {
    run(query, args = []) { return args.length ? sql.prepare(query).run(...args) : sql.exec(query); },
    exec(query, args = []) {
      const rows = sql.prepare(query).all(...args);
      return rows.length ? [{ columns: Object.keys(rows[0]), values: rows.map(Object.values) }] : [];
    },
  };
  db.run(`CREATE TABLE cowork_sessions (id TEXT, metabot_id INTEGER, session_type TEXT, auto_origin TEXT, archived_at INTEGER);
    INSERT INTO cowork_sessions VALUES ('studio',1,'browser',NULL,NULL);
    CREATE TABLE cowork_messages (id TEXT, session_id TEXT, type TEXT, content TEXT, metadata TEXT, created_at INTEGER, sequence INTEGER);`);
  const save = () => {};
  const tasks = new LongTermTaskStore(db, save);
  const queue = new StudioDecisionQueueStore(db, save);
  const task = tasks.createUnifiedTask({
    title: 'DC-56', originChannel: 'studio', subtasks: joint ? [{title:'配送稿'},{title:'取件稿'}] : [{title:'Atlas'}],
  }, 'twin').value;
  const steps = task.subtasks.map(s => s.id);
  if (joint) db.run(`UPDATE long_term_subtasks SET submission_json='{"outcome":"ready_for_review","submittedAt":"v1"}'`);
  assert.ok(tasks.waitSubtask(steps[0], {kind:'owner',note:'Choose'}, 'twin').ok);
  const card = {
    kind, twinMetabotId: 1, longtermTaskId: task.id, longtermSubtaskId: steps[0],
    title: 'Delivery', question: 'Choose', options: joint
      ? [{label,recommended,acceptSubtaskIds:steps},{label:other}] : [{label:'确认验收'},{label:'Rework'}],
  };
  // Pre-upgrade cards bound revision keys without validating their label.
  const options = legacy ? bindJointOptions(tasks, { ...card, options: [
    { ...card.options[0], label: 'Accept both' }, card.options[1],
  ] }) : bindJointOptions(tasks, card);
  if (legacy) options[0].label = label;
  const {item} = queue.enqueue({...card, options});
  queue.claimNextForPresentation(1, 'studio');
  const at = Date.parse(queue.getById(item.id).presentedAt);
  const owner = {
    sessionId:'studio', twinId:1,
    message:{id:'new',type:'user',content:'验收通过',timestamp:at+1,metadata:{submissionId:'new',submissionMode:'continue'}},
  };
  const resolve = (content, overrides={}, action='accept') => {
    const { message, ...identity } = { ...owner, message:{ ...owner.message, content }, ...overrides };
    db.run('DELETE FROM cowork_messages');
    if (message) db.run('INSERT INTO cowork_messages VALUES (?,?,?,?,?,?,1)',
      [message.id,'studio',message.type,message.content,JSON.stringify(message.metadata),message.timestamp]);
    const studioOwner = overrides ? { ...identity, messageId: owner.message.id } : undefined;
    if (joint) return acceptJointDecision({
      db, save, queue, tasks, studioOwner, jobs:{listTasksForLongTermSubtask:()=>[]},
    }, {sid:'studio',twin:1,id:item.id,note:'Approved',label});
    return applyStudioRuling(db, save, queue, tasks, item.id, 'Approved', action, 'studio', at+1, studioOwner);
  };
  return { db, queue, card, resolve, owner, steps, tasks, current:()=>queue.getById(item.id), at, id:item.id };
}

test('DC-58: a quoted correction may replace only the held review of the same task and step', t => {
  const { db, queue, id, owner, card, current, tasks, steps } = setup(t);
  db.run("UPDATE studio_decision_queue SET recommendation='一并验收' WHERE id=?", [id]);
  queue.deferPresenting(id);
  const identity = { sessionId:'studio', twinId:1, messageId:owner.message.id };
  const corrected = { ...card, question:'Review this page only?' };
  const key = () => queue.quotedRepairKey(corrected, identity);
  const prefix = '> [decision:' + id + ']\n\n';
  const reply = (content, meta = {}) => {
    db.run('DELETE FROM cowork_messages');
    db.run("INSERT INTO cowork_messages VALUES (?,'studio','user',?,?,?,1)",
      [owner.message.id, content, JSON.stringify({ ...owner.message.metadata, ...meta }), owner.message.timestamp]);
  };
  for (const text of ['Reissue', prefix, '> [decision:other]\n\nReissue', '> [decision:other]\n' + prefix + 'Reissue']) {
    reply(text);
    assert.equal(key(), undefined);
  }
  reply(prefix + 'Reissue', {isDelegationInternal:true});
  assert.equal(key(), undefined);
  reply(prefix + 'Reissue');
  assert.equal(queue.quotedRepairKey(corrected, {...identity,twinId:2}), undefined);
  assert.equal(queue.quotedRepairKey(corrected, {...identity,sessionId:'elsewhere'}), undefined);
  for (const patch of [{ longtermTaskId:'another' }, { longtermSubtaskId:'another' }]) {
    assert.equal(queue.quotedRepairKey({ ...corrected, ...patch }, identity), undefined);
    assert.throws(() => queue.enqueue({ ...corrected, ...patch, dedupeKey:current().dedupeKey }), /TARGET_CHANGED/);
  }
  assert.equal(key(), current().dedupeKey);
  assert.equal(queue.enqueue({ ...corrected, dedupeKey:key() }).item.id, id);
  assert.equal(current().status, 'queued');
  assert.equal(queue.listOpen(1).length, 1);
  assert.equal(key(), undefined);
  assert.equal(tasks.getSubtask(steps[0]).status, 'waiting_owner');
});

test('DC-57: an unbound joint promise never reaches the owner or signs off only the parent', t => {
  const { db, queue, card, id, resolve, current, tasks, steps } = setup(t);
  const options = [{ label: 'A · 一并验收（推荐）', recommended: true }, { label: '退回修改' }];
  for (const patch of [
    { options }, { question: '是否一并验收《报告》与《Echo 修订稿》？' },
    { title: '终稿页＋交接单定稿 v2（一并拍板）' },
    { options: [{ label:'A · 验收通过（推荐）',description:'终稿页＋交接单定稿 v2 一并确认' }] },
    { options: [{ label: 'A · 验收通过《报告》和《修订稿》' }] },
    { options: [{ label: 'A · Approve both' }] }, { nextStep: 'Accept all deliveries' },
    { options: [{ label: 'A · 验收通过', description: '两份都验收通过' }] },
  ]) assert.throws(() => queue.enqueue({ ...card, dedupeKey: 'replacement', ...patch }), /UNBOUND_JOINT/);
  assert.deepEqual(queue.listOpen().map(item => item.id), [id]);
  // An existing, already presented offer may predate the enqueue guard.
  db.run('UPDATE studio_decision_queue SET options_json=? WHERE id=?', [JSON.stringify(options), id]);
  for (const answer of ['A','A · 一并验收','验收通过']) {
    assert.throws(() => resolve(answer), /UNBOUND_JOINT/);
  }
  assert.equal(current().status, 'presenting');
  assert.equal(tasks.getSubtask(steps[0]).status, 'waiting_owner');
  resolve('请重新提交验收范围', {}, 'rework');
  assert.equal(current().status, 'resolved');
  assert.equal(tasks.getSubtask(steps[0]).status, 'in_progress');
});

test('DC-57: a complete recommended single verdict is actionable, a letter or ambiguous alias is not', t => {
  const { db, id, resolve, current } = setup(t);
  const shown = 'A · 验收通过';
  const option = { label: shown + '（推荐）', recommended: true };
  const setOptions = options => db.run('UPDATE studio_decision_queue SET options_json=? WHERE id=?', [JSON.stringify(options), id]);
  setOptions([option, { label: shown }]);
  assert.throws(() => resolve(shown), /STUDIO_EXPLICIT_OWNER/);
  setOptions([option, { label: 'B · 修改' }]);
  assert.throws(() => resolve('A'), /STUDIO_EXPLICIT_OWNER/);
  resolve(shown);
  assert.equal(current().status, 'resolved');
});

test('DC-56: a delegation, a quoted verdict, and a product choice do not sign off delivery',()=>{
  for (const text of ['A','选 B','是','不验收通过','我不同意验收','先别验收','验收通过吗？',
    '请自主验收','请你确认验收','> 验收通过','accepted?','I do not approve','approve after edits','approved but revise']) {
    assert.equal(isExplicitOwnerApproval(text),false,text);
  }
  for (const text of ['我同意验收。','验收通过','确认验收通过！','I approve','Accepted.']) {
    assert.equal(isExplicitOwnerApproval(text),true,text);
  }
});

test('DC-56: only the fresh Studio owner response, excluding quoted content, can accept',t=>{
  const { resolve, owner, steps, tasks, current, at, id } = setup(t);
  const quote = '> [decision:' + id + ']\n> 验收通过\n\n';
  for (const text of ['A','确认验收但请修改',quote,quote+'不要验收',quote+'A','> [decision:other]\n\n验收通过']) {
    assert.throws(()=>resolve(text),/STUDIO_EXPLICIT_OWNER/);
  }
  for (const overrides of [{sessionId:'other'},{twinId:2},{message:null},
    {message:{...owner.message,timestamp:at}},{message:{...owner.message,type:'assistant'}},
    {message:{...owner.message,id:'newer'}},
    ...[{isDelegationInternal:true},{origin:'studio_briefing'},{sourceChannel:'orchestrator'},{submissionResult:'failed'}]
      .map(flags=>({message:{...owner.message,metadata:{...owner.message.metadata,...flags}}})),
  ]) assert.throws(()=>resolve('验收通过',overrides),/STUDIO_EXPLICIT_OWNER/);
  assert.throws(()=>resolve('验收通过',null),/STUDIO_EXPLICIT_OWNER/);
  assert.equal(current().status,'presenting');
  assert.equal(tasks.getSubtask(steps[0]).status,'waiting_owner');
  resolve(quote+'验收通过');
  assert.equal(current().status,'resolved');
  assert.equal(tasks.getSubtask(steps[0]).acceptedBy,'owner');
  assert.equal(resolve('A').replay,true);
});

test('DC-56: product ruling can resume the final step but cannot accept it',t=>{
  const { resolve, tasks, steps, current } = setup(t,'decision');
  assert.throws(()=>resolve('验收通过'),/CHOICE_IS_NOT_DELIVERY/);
  assert.equal(current().status,'presenting');
  resolve('A',{},'continue');
  assert.equal(tasks.getSubtask(steps[0]).status,'in_progress');
  assert.equal(current().status,'resolved');
});

test('DC-56: joint sign-off binds the exact accepted option and cannot borrow an unrelated answer',t=>{
  const { resolve, tasks, steps, current } = setup(t,'acceptance',true);
  for (const text of ['A','Accepted','Rework','Do not accept both','> Accept both']) {
    assert.throws(()=>resolve(text),/STUDIO_EXPLICIT_OWNER/);
    assert.equal(current().status,'presenting');
  }
  assert.throws(()=>resolve('Accept both',null),/STUDIO_EXPLICIT_OWNER/);
  resolve('Accept both');
  assert.equal(current().status,'resolved');
  for (const id of steps) assert.equal(tasks.getSubtask(id).acceptedBy,'owner');
});

test('DC-56: joint approval accepts the complete named option after a matching notification quote', t => {
  const label = 'A · 验收通过《配送稿》和《取件稿》';
  const { resolve, current, id } = setup(t, 'acceptance', true, { label });
  const quote = '> 引用\n>\n> [task:t]\n> [decision:' + id + ']\n> ' + label + '\n\n';
  for (const reply of ['', 'A', '我选 A', '验收通过', '不' + label, label + '，但要修改',
    'A · 验收通过《配送稿》', 'A · 验收通过《取件稿》和《配送稿》']) {
    assert.throws(() => resolve(quote + reply), /STUDIO_EXPLICIT_OWNER/);
  }
  assert.throws(() => resolve(quote.replace(id, 'another') + label), /STUDIO_EXPLICIT_OWNER/);
  assert.equal(current().status, 'presenting');
  resolve(quote + '我选 ' + label);
  assert.equal(current().status, 'resolved');
});

test('DC-58: joint names must identify the exact submissions at binding and owner review', t => {
  const label = 'A · 验收通过《配送稿》和《取件稿》';
  const { db, card, resolve, tasks, steps, current } = setup(t, 'acceptance', true, { label });
  const bind = label => bindJointOptions(tasks, {
    ...card, options: [{ ...card.options[0], label }],
  });
  assert.throws(() => bind('A · 验收通过《报告》和《第三稿》'), /JOINT_DELIVERY_NAME_MISMATCH/);
  assert.throws(() => bind('A · 验收通过《配送稿》和《报告》'), /JOINT_DELIVERY_NAME_MISMATCH/);
  assert.ok(bind('A · 验收通过《取件稿》和《配送稿》')[0].submissionKeys);
  // A renamed target or a pre-upgrade card must never approve unrelated work.
  db.run("UPDATE long_term_subtasks SET title='第三稿' WHERE id=?", [steps[1]]);
  assert.throws(() => resolve(label), /JOINT_DELIVERY_NAME_MISMATCH/);
  assert.equal(current().status, 'presenting');
  for (const id of steps) assert.equal(tasks.getSubtask(id).acceptedBy, null);
});

test('DC-58: unique delivered file names and labels work, ambiguous delivery names fail closed', t => {
  const { db, card, tasks, steps } = setup(t, 'acceptance', true);
  const file = (id, filename, label) => db.run('UPDATE long_term_subtasks SET submission_json=? WHERE id=?',
    [JSON.stringify({ outcome:'ready_for_review', artifacts:[{ kind:'file', uri:'/reports/' + filename, label }] }), id]);
  const bind = () => bindJointOptions(tasks, { ...card, options: [
    { label:'A · 验收通过《A.md》和《定稿》', acceptSubtaskIds:steps },
  ] });
  file(steps[0], 'A.md', '草稿');
  file(steps[1], 'B.md', '定稿');
  assert.ok(bind()[0].submissionKeys);
  file(steps[0], 'A.md', '定稿');
  assert.throws(bind, /JOINT_DELIVERY_NAME_MISMATCH/);
});

test('DC-56: joint approval accepts the unique visible recommendation or exact label only', t => {
  const shown = 'A · 两份都验收通过';
  const label = shown + '（推荐）';
  for (const reply of [label, shown]) {
    const { resolve, current } = setup(t, 'acceptance', true, { label, recommended: true });
    resolve(reply);
    assert.equal(current().status, 'resolved');
  }
  for (const params of [{ label }, { label, recommended: true, other: shown }]) {
    const { resolve } = setup(t, 'acceptance', true, params);
    assert.throws(() => resolve(shown), /STUDIO_EXPLICIT_OWNER/);
  }
});

test('DC-56: exact text of a misleading joint option is not itself consent', t => {
  for (const label of ['A', 'A · 验收通过', 'Accept', 'A · 不验收通过《配送稿》和《取件稿》', 'A · 两份都验收通过（先修改）',
    'A · 验收通过《配送稿》和《配送稿》', 'A · 验收通过《配送稿》和《取件稿》和《另一个》']) {
    const { resolve, current } = setup(t, 'acceptance', true, { label, legacy: true });
    assert.throws(() => resolve(label), /STUDIO_EXPLICIT_OWNER/);
    assert.equal(current().status, 'presenting');
  }
});

test('a live joint review protects the unanchored Worker and cannot be silently discharged', t => {
  const { db, queue, id, owner, at, tasks, steps, current } = setup(t, 'acceptance', true);
  const identity = { sessionId: 'studio', twinId: 1, messageId: owner.message.id };
  const rule = action => applyStudioRuling(db, () => {}, queue, tasks, id, 'Continue', action, 'studio', at+1, identity);
  assert.match(tasks.acceptSubtask(steps[1], 'twin').error, /STUDIO_DECISION_PENDING/);
  assert.throws(() => rule('continue'), /JOINT_ACCEPTANCE/);
  assert.throws(() => rule('rework'), /STUDIO_EXPLICIT_OWNER/);
  assert.throws(() => rule('cancel'), /STUDIO_EXPLICIT_OWNER/);
  assert.equal(current().status, 'presenting');
  db.run("INSERT INTO cowork_messages VALUES (?,'studio','user',?,?,?,1)",
    [owner.message.id, 'Rework', JSON.stringify(owner.message.metadata), at+1]);
  assert.equal(rule('rework').item.status, 'resolved');
  for (const step of steps) assert.equal(tasks.getSubtask(step).acceptedBy, null);
});

test('DC-62: only the presented summary option accepts the report, never a generic confirmation', t => {
  const { db, id, resolve, current } = setup(t);
  const quote = '> [decision:' + id + ']\n> 请选择\n\n';
  assert.throws(() => resolve(quote + '验收汇总报告'), /STUDIO_EXPLICIT_OWNER/);
  assert.equal(isExplicitOwnerApproval('验收汇总报告'), false);
  db.run('UPDATE studio_decision_queue SET options_json=? WHERE id=?',
    [JSON.stringify([{label:'验收汇总报告（推荐）',recommended:true},{label:'需要修改'}]),id]);
  for (const text of ['确定','验收','通过','继续','验收汇总报告吗？','不验收汇总报告']) {
    assert.throws(() => resolve(quote + text), /STUDIO_EXPLICIT_OWNER/);
    assert.equal(current().status,'presenting');
  }
  assert.throws(() => resolve('> [decision:other]\n\n验收汇总报告'), /STUDIO_EXPLICIT_OWNER/);
  resolve(quote + '验收汇总报告');
  assert.equal(current().status,'resolved');
});
