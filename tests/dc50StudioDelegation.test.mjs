import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { SqliteStore } = require('../dist-electron/main/sqliteStore.js');
const { CoworkStore } = require('../dist-electron/main/coworkStore.js');
const { OrchestrationStore } = require('../dist-electron/main/orchestrationStore.js');
const { LongTermTaskStore } = require('../dist-electron/main/longTermTaskStore.js');
const { buildLongTermTaskAgentTools } = require('../dist-electron/main/libs/longTermTaskAgentTools.js');
const { localAcceptanceForOwnerTurn } = require('../dist-electron/main/libs/studioLocalAcceptanceTurn.js');
const { requestLocalAcceptance } = require('../dist-electron/main/shared/studioLocalAcceptance.js');

const plan = {
  title: 'Local handoff report',
  goal: 'Summarize the sample timeline in one static HTML file.',
  subtasks: [
    { title: 'Timeline', acceptanceCriteria: ['List three events'], assigneeMetabotId: 2 },
    { title: 'Counts', acceptanceCriteria: ['Count two resolutions'], assigneeMetabotId: 3 },
    { title: 'Consolidate HTML', acceptanceCriteria: ['Match both sources'], dependsOnOrdinals: [1, 2] },
  ],
};

async function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dc50-local-'));
  let sqlite;
  t.after(() => {
    try { sqlite?.close(); } catch {}
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  });
  sqlite = await SqliteStore.create(dir);
  const db = sqlite.getDatabase();
  const save = sqlite.getSaveFunction();
  const cowork = new CoworkStore(db, save);
  new OrchestrationStore(db, save);
  const open = () => new LongTermTaskStore(db, save);
  const store = open();
  const effects = [];
  function caller({ sessionId = 'studio', message = 'm1', authorized = () => message, identity } = {}) {
    const tools = new Map();
    buildLongTermTaskAgentTools({
      sessionId,
      localAcceptanceMessageId: authorized,
      tool(name, _, schema, handler) { tools.set(name, handler); },
      control: {
        store: () => store,
        resolveSessionIdentity: () => ({ actor: 'twin', metabotId: 1, isTwin: true, originChannel: 'studio', ...identity }),
        resolveLatestUserMessageId: () => message,
        onTaskCompleted: (...args) => effects.push(args),
        onTaskStageChanged: (...args) => effects.push(args),
      },
    });
    return async (name, args, refusal) => {
      assert.ok(tools.has(name), name);
      const result = await tools.get(name)(args);
      const text = result.content[0].text;
      if (refusal) {
        assert.equal(result.isError, true, text);
        assert.match(text, refusal);
        return;
      }
      assert.ok(!result.isError, text);
      return JSON.parse(text);
    };
  }
  return { store, caller, open, effects, cowork, dir, db, save };
}

test('DC-50: one Studio message binds exactly one task and persists across supervision and reload', async t => {
  const { store, caller, open, cowork, dir } = await setup(t);
  // Memory ingestion needs a live Electron app and is unrelated to turn provenance.
  t.mock.method(cowork, 'enqueueExplicitMemoryUpdate', () => {});
  const { id: sessionId } = cowork.createSession('Studio', dir, '', 'local', [], 1, 'browser',
    null, null, null, undefined, null, null, null, null, null, null, true);
  const content = requestLocalAcceptance(plan.goal, 'zh');
  const message = cowork.addMessage(sessionId, { type: 'user', content });
  const authorized = () => localAcceptanceForOwnerTurn(cowork, { sessionId, acknowledgeOwner: true }, content);
  const twin = caller({ sessionId, message: message.id, authorized });
  const created = await twin('task_create', plan);
  assert.equal(created.originSessionId, sessionId);
  assert.equal(created.originMessageId, message.id);
  assert.equal(created.finalAcceptance, 'twin_local');
  const replay = await twin('task_create', plan);
  assert.notEqual(replay.id, created.id);
  assert.equal(replay.finalAcceptance, undefined);
  assert.equal(store.getTask(replay.id).finalAcceptance, undefined);
  const supervisor = caller({ sessionId: 'supervisor', authorized: () => null, identity: { originChannel: 'botworks' } });
  const view = await supervisor('task_get', { taskId: created.id });
  assert.equal(view.finalAcceptance, 'twin_local');
  assert.equal(open().getTask(created.id).finalAcceptance, 'twin_local');
  const next = cowork.addMessage(sessionId, { type: 'user', content });
  const newTurn = caller({ sessionId, message: next.id, authorized });
  assert.equal((await newTurn('task_create', plan)).finalAcceptance, 'twin_local');
});

test('DC-62: a scoped Studio request missing its parallel plan retries without leaving a cancelled duplicate', async t => {
  const { store, caller, db, cowork, dir } = await setup(t);
  t.mock.method(cowork, 'enqueueExplicitMemoryUpdate', () => {});
  const { id: sessionId } = cowork.createSession('Studio', dir, '', 'local', [], 1, 'browser',
    null, null, null, undefined, null, null, null, null, null, null, true);
  const goal = 'Atlas counts seats, Iris counts attendees, Twin checks both and delivers HTML.';
  const content = requestLocalAcceptance(goal, 'zh');
  const message = cowork.addMessage(sessionId, { type: 'user', content });
  const authorized = () => localAcceptanceForOwnerTurn(cowork, { sessionId, acknowledgeOwner: true }, content);
  const twin = caller({ sessionId, message: message.id, authorized });
  const draft = { title: 'DC-62', goal, acceptanceCriteria: ['Show capacity and spare seats'], activateImmediately: true };
  const changes = [];
  store.onTaskChanged(change => changes.push(change));
  const count = name => db.exec('SELECT count(*) FROM ' + name)[0].values[0][0];
  for (const input of [draft, { ...draft, subtasks: [] }]) {
    await twin('task_create', input, /LOCAL_PLAN_NOT_CREATED.*subtasks.*dependsOnOrdinals.*acceptanceCriteria/);
    for (const name of ['long_term_tasks','long_term_subtasks','long_term_events','task_session_links','long_term_local_grants']) {
      assert.equal(count(name), 0, name);
    }
    assert.deepEqual(changes, []);
  }
  const corrected = await twin('task_create', { ...draft, subtasks: plan.subtasks });
  assert.equal(corrected.originMessageId, message.id);
  assert.equal(corrected.finalAcceptance, 'twin_local');
  assert.equal(corrected.readySubtasks.length, 2);
  assert.equal(count('long_term_tasks'), 1);
  assert.equal(count('long_term_local_grants'), 1);
  assert.equal((await twin('task_create', draft)).finalAcceptance, undefined);
  assert.equal((await caller({authorized: () => null})('task_create', draft)).finalAcceptance, undefined);
  assert.equal((await caller()('task_create', {...draft, preferredChannel:'owner_external'})).finalAcceptance, undefined);
});

test('DC-56R: verification compares with the exact grant turn, never an earlier example or a later ruling', async t => {
  const {store,caller,cowork,dir,db} = await setup(t);
  t.mock.method(cowork,'enqueueExplicitMemoryUpdate',()=>{});
  const {id:sessionId} = cowork.createSession('Studio',dir,'','local',[],1,'browser');
  cowork.addMessage(sessionId,{type:'user',content:'Earlier task with six events'});
  const content = requestLocalAcceptance('New task with five events','en');
  const msg = cowork.addMessage(sessionId,{type:'user',content});
  const task = await caller({sessionId,message:msg.id})('task_create',plan);
  cowork.addMessage(sessionId,{type:'user',content:'B'});
  const request = (sessionId,metabotId=1) => store.localReviewRequest(task.id,{sessionId,metabotId});
  assert.deepEqual(request(sessionId),{messageId:msg.id,content});
  assert.equal(request(sessionId,2),undefined);
  assert.equal(request('unrelated'),undefined);
  db.run('INSERT INTO kv(key,value,updated_at) VALUES (?,?,1)',['studio_supervision_session:ltt:'+task.id,JSON.stringify('sup')]);
  assert.deepEqual(request('sup'),{messageId:msg.id,content});
  db.run("UPDATE long_term_local_grants SET revoked_at='1' WHERE task_id=?",[task.id]);
  assert.equal(request('sup'),undefined);
});

test('DC-57: the reviewing Twin can read the exact Studio request without receiving permission to close it', async t => {
  const {store,caller,cowork,dir} = await setup(t);
  t.mock.method(cowork,'enqueueExplicitMemoryUpdate',()=>{});
  const {id:sessionId} = cowork.createSession('Studio',dir,'','local',[],1,'browser');
  const content = 'Use the final attendance list. Keep the entire note under 180 characters.';
  const message = cowork.addMessage(sessionId,{type:'user',content});
  const twin = caller({sessionId,message:message.id,authorized:()=>null});
  const task = await twin('task_create',plan);
  cowork.addMessage(sessionId,{type:'user',content:'Choose B'});
  const view = await twin('task_get',{taskId:task.id});
  assert.deepEqual(view.originalRequest,{messageId:message.id,content});
  assert.equal(view.finalAcceptance,undefined);
  assert.equal(store.hasLocalReview(task.id),false);
  assert.equal(store.localReviewRequest(task.id,{sessionId,metabotId:2}),undefined);
  assert.equal(store.localReviewRequest(task.id,{sessionId:'other',metabotId:1}),undefined);
  const worker = caller({sessionId,identity:{isTwin:false,metabotId:2,actor:'worker:2'}});
  assert.equal((await worker('task_get',{taskId:task.id})).originalRequest,undefined);
});

test('DC-50: no model field, caller substitution, child task or stale message can grant local review', async t => {
  const { store, caller } = await setup(t);
  const parent = store.createUnifiedTask({ title: 'Prior report' }, 'twin').value;
  const cases = [
    [{ authorized: () => null }, { finalAcceptance: 'twin_local', localAcceptanceMessageId: 'm0' }],
    [{ authorized: () => 'stale' }, {}],
    [{ identity: { metabotId: null } }, {}],
    [{ identity: { originChannel: 'botworks' } }, {}],
    [{}, { definitionSessionId: 'other-studio' }],
    [{}, { parentTaskId: parent.id }],
  ];
  for (const [index, [options, override]] of cases.entries()) {
    const task = await caller({ message: 'm' + index, ...options })('task_create', { ...plan, ...override });
    assert.equal(task.finalAcceptance, undefined, 'case ' + index);
    assert.equal(store.getTask(task.id).finalAcceptance, undefined);
  }
  const worker = caller({ identity: { actor: 'worker:2', metabotId: 2, isTwin: false } });
  await worker('task_create', plan, /FORBIDDEN/);
});

test('DC-50: single-step plans, external work and a Worker-owned final step retain owner review', async t => {
  const { caller } = await setup(t);
  const [worker, , last] = plan.subtasks;
  const final = { ...last, dependsOnOrdinals: [1] };
  const variants = [
    [{ ...final, dependsOnOrdinals: [] }],
    [worker, { ...final, assigneeMetabotId: 3 }],
    [worker, { ...final, preferredChannel: 'owner_together' }],
    [{ ...worker, preferredChannel: 'owner_external' }, final],
    [{ ...worker, preferredChannel: 'group_task' }, final],
  ];
  for (const [index, subtasks] of variants.entries()) {
    const task = await caller({ message: 'm' + index })('task_create', { ...plan, subtasks });
    assert.equal(task.finalAcceptance, undefined, 'plan ' + index);
    assert.match(task.localAcceptanceWarning, /owner review/i);
  }
});

test('DC-57: repair incomplete acceptance criteria before saving or dispatching on both creation paths', async t => {
  const { caller, store, db } = await setup(t);
  const [nova, echo, report] = plan.subtasks;
  const { acceptanceCriteria, ...missing } = report;
  const changes = [];
  store.onTaskChanged(change => changes.push(change));
  for (const tool of ['task_create', 'longterm_task_create']) {
    const create = caller({ message: tool });
    const before = changes.length;
    const rows = () => ['long_term_tasks', 'long_term_subtasks', 'long_term_events', 'task_session_links', 'long_term_local_grants']
      .map(table => db.exec('SELECT count(*) FROM ' + table)[0].values[0][0]);
    const counts = rows();
    await create(tool, { ...plan, acceptanceCriteria, subtasks: [nova, echo, missing] },
      /LOCAL_PLAN_NOT_CREATED.*acceptanceCriteria.*#3/);
    await create(tool, { ...plan, subtasks: [
      { ...nova, acceptanceCriteria: [] }, echo, { ...report, acceptanceCriteria: ['OK', '  '] },
    ] }, /LOCAL_PLAN_NOT_CREATED.*acceptanceCriteria.*#1, #3/);
    assert.deepEqual(rows(), counts);
    assert.equal(changes.length, before);
    const repaired = await create(tool, plan);
    assert.equal(repaired.finalAcceptance, 'twin_local');
    assert.equal(repaired.localAcceptanceWarning, undefined);
    assert.deepEqual(repaired.subtasks.at(-1).acceptanceCriteria, acceptanceCriteria);
    const replay = await create(tool, plan);
    assert.equal(replay.finalAcceptance, undefined);
    assert.match(replay.localAcceptanceWarning, /already used/i);
  }
});

test('DC-58: task_create cannot orphan a report grant by adding an internal revision as a child', async t => {
  const { caller, store, db } = await setup(t);
  const parent = await caller()('task_create', plan);
  const later = caller({ message: 'second', authorized: () => null });
  const draft = { title: 'Revise the tally', parentTaskId: parent.id };
  await later('task_create', draft, /LOCAL_REVISION_REQUIRED.*twin_task_reassign.*reviseAcceptedRevision/);
  const direct = store.createUnifiedTask({ ...plan, parentTaskId: parent.id }, 'twin');
  assert.equal(direct.ok, false);
  assert.match(direct.error, /LOCAL_REVISION_REQUIRED/);
  assert.ok(store.pauseTask(parent.id, 'owner').ok);
  await later('task_create', draft, /LOCAL_REVISION_REQUIRED/);
  assert.ok(store.activateTask(parent.id, 'owner').ok);
  assert.equal(db.exec('SELECT count(*) FROM long_term_tasks')[0].values[0][0], 1);
  assert.equal(store.getTask(parent.id).finalAcceptance, 'twin_local');

  assert.ok(store.updateTask({ taskId: parent.id, acceptanceDelegate: false }, 'owner').ok);
  const child = await later('task_create', draft);
  assert.equal(child.parentTaskId, parent.id);
  assert.equal(child.finalAcceptance, undefined);

  const finished = await caller({ message: 'third' })('task_create', plan);
  assert.ok(store.cancelTask(finished.id, 'owner').ok);
  const followUp = await later('task_create', { ...draft, parentTaskId: finished.id });
  assert.equal(followUp.parentTaskId, finished.id);
  assert.equal(followUp.finalAcceptance, undefined);
});

test('DC-57: no grant or a different scope never imposes the local report plan', async t => {
  const { caller } = await setup(t);
  const [worker] = plan.subtasks;
  const loose = { ...plan, subtasks: [worker, { title: 'Owner review' }] };
  for (const tool of ['task_create', 'longterm_task_create']) {
    for (const authorized of [() => null, () => 'stale']) {
      const task = await caller({ authorized })(tool, loose);
      assert.equal(task.finalAcceptance, undefined);
      assert.equal(task.localAcceptanceWarning, undefined);
    }
    const external = await caller()(tool, { ...loose, subtasks: [
      { ...worker, preferredChannel: 'owner_external' }, ...loose.subtasks.slice(1),
    ] });
    assert.equal(external.finalAcceptance, undefined);
    assert.match(external.localAcceptanceWarning, /owner review/i);
  }
});

test('DC-50: a delegated task cannot close by assertion, legacy acceptance, goal completion or skip', async t => {
  const { store, caller, effects } = await setup(t);
  const twin = caller();
  const { id: taskId, subtasks, finalAcceptance } = await twin('task_create', plan);
  assert.equal(finalAcceptance, 'twin_local');
  const subtaskId = subtasks.at(-1).id;
  assert.equal(store.skipSubtask(subtaskId, 'twin', 'Remove the required final step').ok, false);
  // Reach the final step without fabricating any Worker proof or file receipts.
  for (const step of subtasks.slice(0, -1)) assert.ok(store.acceptSubtask(step.id, 'owner').ok);
  assert.ok(store.beginSubtask(subtaskId, 'twin').ok);
  const before = store.getTask(taskId);
  assert.equal(store.getSubtask(subtaskId).status, 'in_progress');
  await twin('task_subtask_accept', { subtaskId, note: 'Looks complete' }, /LOCAL_REVIEW_BLOCKED/);
  await twin('task_subtask_accept', { subtaskId, ownerApprovedInChat: true }, /Refused/);
  await twin('longterm_subtask_accept', { subtaskId }, /LOCAL_REVIEW_BLOCKED/);
  await twin('longterm_task_complete', {
    taskId, summary: 'All work done', evidence: [{ kind: 'file', uri: fileURLToPath(import.meta.url) }],
  }, /LOCAL_REPORT_REQUIRED/);
  await twin('longterm_subtask_skip', { subtaskId, reason: 'No report needed' }, /LOCAL_REPORT_REQUIRED/);
  assert.deepEqual(store.getTask(taskId), before);
  assert.deepEqual(effects, []);
});

test('DC-50: disabling delegation consumes the grant permanently even if the owner restores the switch', async t => {
  const { store, caller, open } = await setup(t);
  const twin = caller();
  const { id: taskId, finalAcceptance } = await twin('task_create', plan);
  assert.equal(finalAcceptance, 'twin_local');
  assert.ok(store.updateTask({ taskId, acceptanceDelegate: false }, 'owner').ok);
  assert.equal((await twin('task_get', { taskId })).finalAcceptance, undefined);
  await twin('longterm_task_update', { taskId, acceptanceDelegate: true }, /FORBIDDEN/);
  assert.ok(store.updateTask({ taskId, acceptanceDelegate: true }, 'owner').ok);
  const restored = open().getTask(taskId);
  assert.equal(restored.acceptanceDelegate, true);
  assert.equal(restored.finalAcceptance, undefined);
  assert.equal((await twin('task_create', plan)).finalAcceptance, undefined);
});

test('DC-50: escalation needs a new human reply in the presenting Studio session', async t => {
  const { StudioDecisionQueueStore } = require('../dist-electron/main/studioDecisionQueueStore.js');
  const { applyStudioRuling } = require('../dist-electron/main/services/studioRuling.js');
  const { store, caller, db, save } = await setup(t);
  const queue = new StudioDecisionQueueStore(db, save);
  const task = await caller()('task_create', plan);
  const final = task.subtasks.at(-1).id;
  for (const s of task.subtasks.slice(0, -1)) assert.ok(store.acceptSubtask(s.id, 'owner').ok);
  assert.ok(store.beginSubtask(final, 'twin').ok);
  assert.ok(store.waitSubtask(final, {kind:'owner',note:'Scope has changed'}, 'twin').ok);
  const {item} = queue.enqueue({
    kind:'acceptance',title:'Review',question:'Accept?',twinMetabotId:1,
    longtermTaskId:task.id,longtermSubtaskId:final,options:[{label:'Accept'}],
  });
  const resolve = (sid, at, action = 'accept') => applyStudioRuling(db, save, queue, store, item.id, 'Signed off', action, sid, at);
  assert.throws(() => resolve('supervisor',Date.now()),/STUDIO_EXPLICIT_OWNER_REVIEW_REQUIRED/);
  queue.claimNextForPresentation(1,'studio');
  const when = Date.parse(queue.getById(item.id).presentedAt);
  for (const action of ['accept', 'continue', 'rework', 'cancel']) {
    assert.throws(() => resolve('studio',when,action),/STUDIO_EXPLICIT_OWNER_REVIEW_REQUIRED/);
    assert.throws(() => resolve('supervisor',when+1,action),/STUDIO_EXPLICIT_OWNER_REVIEW_REQUIRED/);
    assert.equal(store.getSubtask(final).status, 'waiting_owner');
  }
  assert.equal(store.getTask(task.id).stage,'active');
  assert.equal(queue.getById(item.id).status,'presenting');
  assert.equal(resolve('studio',when+1).item.status,'resolved');
  assert.equal(store.getSubtask(final).acceptedBy,'owner');
  assert.equal(store.getTask(task.id).stage,'done');
});

test('DC-51: a second begin or a self-submission cannot strand the Twin on its own final step', async t => {
  const { store, caller } = await setup(t);
  const twin = caller();
  const task = await twin('task_create', plan);
  const subtaskId = task.subtasks.at(-1).id;
  for (const s of task.subtasks.slice(0, -1)) assert.ok(store.acceptSubtask(s.id, 'owner').ok);
  const begin = {subtaskId, channel:'owner_together'};
  await twin('longterm_subtask_begin',begin,/LOCAL_FINAL_CHANNEL_LOCKED/);
  assert.equal(store.getSubtask(subtaskId).status,'pending');
  await twin('longterm_subtask_begin',{subtaskId});
  const before = store.getTask(task.id);
  await twin('longterm_subtask_begin',begin,/LOCAL_FINAL_CHANNEL_LOCKED/);
  await twin('longterm_subtask_begin',{subtaskId});
  await twin('task_subtask_submit',{
    subtaskId, outcome:'ready_for_review', summary:'Twin authored the final report',
    artifacts:[{kind:'file',uri:'/reports/final.html'}],
  },/LOCAL_FINAL_NOT_WORKER/);
  for (const change of [{preferredChannel:'owner_together'}, {assigneeMetabotId:3}]) {
    assert.equal(store.updateSubtask({subtaskId,title:'Do not change', ...change},'twin').ok,false);
  }
  assert.equal(store.addSubtask(task.id, {title:'Extra Worker to replace Twin'}, 'twin').ok,false);
  assert.deepEqual(store.getTask(task.id),before);
  assert.equal(store.getSubtask(subtaskId).submission,null);
  assert.equal(store.getSubtask(subtaskId).preferredChannel,null);
  assert.ok(store.beginSubtask(subtaskId,'owner','owner_together').ok);
  assert.equal(store.getSubtask(subtaskId).preferredChannel,'owner_together');
});

test('DC-56: a preference is not a final step dependency. A rejected draft neither starts work nor spends the grant', async t => {
  const { caller,db } = await setup(t);
  const twin = caller();
  const drafts = plan.subtasks.slice(0,2).map(s => ({...s,preferredChannel:'delegate_bot'}));
  const last = {...plan.subtasks[2],preferredChannel:'owner_together',dependsOnOrdinals:[]};
  for (const deps of [[],[1],[2]]) {
    await twin('task_create',{...plan,subtasks:[...drafts,{...last,dependsOnOrdinals:deps}]},
      /LOCAL_PLAN_NOT_CREATED.*dependsOnOrdinals:\[1,2\]/);
  }
  assert.equal(db.exec('SELECT count(*) FROM long_term_tasks')[0].values[0][0],0);
  const result = await twin('task_create',plan);
  assert.equal(result.finalAcceptance,'twin_local');
  assert.deepEqual(result.readySubtasks.map(s=>s.ordinal),[1,2]);
  assert.equal(result.subtasks[2].status,'pending');
});

test('DC-56: the A/B ruling that unblocked work is not acceptance of a subsequently written file', async t => {
  const { store, caller, cowork, dir,db } = await setup(t);
  t.mock.method(cowork, 'enqueueExplicitMemoryUpdate', () => {});
  const {id:sessionId} = cowork.createSession('Studio',dir,'','local',[],1,'browser');
  const request = cowork.addMessage(sessionId,{type:'user',content:'Create a local report'});
  const steps = [...plan.subtasks.slice(0,2),{...plan.subtasks[2],preferredChannel:'owner_together'}];
  const twin = caller({sessionId,message:request.id});
  const task = await twin('task_create',{...plan,subtasks:steps});
  assert.equal(task.finalAcceptance,undefined);
  const subtaskId = task.subtasks.at(-1).id;
  for (const s of task.subtasks.slice(0,2)) assert.ok(store.acceptSubtask(s.id,'owner').ok);
  assert.ok(store.beginSubtask(subtaskId,'twin').ok);
  assert.ok(store.waitSubtask(subtaskId,{kind:'owner',note:'A or B?'},'twin').ok);
  const respond = (content,meta={}) => {
    const msg = cowork.addMessage(sessionId,{type:'user',content,
      metadata:{submissionId:'turn-'+content,submissionMode:'continue',submissionResult:'accepted',...meta}});
    return caller({sessionId,message:msg.id,authorized:()=>null});
  };
  const afterA = respond('DC-56 选 A，甲站订单 07 改到西门柜今晚取。');
  assert.ok(store.unblockSubtask(subtaskId,'owner','A').ok);
  for (const tool of ['task_subtask_accept','longterm_subtask_accept']) {
    await afterA(tool,{subtaskId,note:'Owner approved in chat',ownerApprovedInChat:true},/OWNER_RULING_REQUIRED/);
  }
  assert.match(store.completeTask(task.id,'twin').error,/OWNER_RULING_REQUIRED/);
  assert.match(store.skipSubtask(subtaskId,'twin').error,/OWNER_RULING_REQUIRED/);
  const premature = respond('验收通过');
  await new Promise(resolve => setTimeout(resolve,5));
  assert.ok(store.proposeSubtask(subtaskId,{evidence:[{kind:'other',uri:'Mock report'}],summary:'Review final'},'twin').ok);
  await premature('task_subtask_accept',{subtaskId,ownerApprovedInChat:true},/OWNER_RULING_REQUIRED/);
  await new Promise(resolve => setTimeout(resolve,5));
  for (const [body,meta] of [['A'],['不予验收通过'],['> 验收通过\n\n选 A'],['请自主验收'],['验收通过',{isDelegationInternal:true}],['验收通过',{submissionResult:'failed'}]]) {
    await respond(body,meta)('task_subtask_accept',{subtaskId,ownerApprovedInChat:true},/OWNER_RULING_REQUIRED/);
  }
  // In this same turn another card received the owner's answer and
  // was already resolved. It cannot authorize this older proposal too.
  const { StudioDecisionQueueStore } = require('../dist-electron/main/studioDecisionQueueStore.js');
  new StudioDecisionQueueStore(db,()=>{});
  const presented = new Date().toISOString();
  const reused = respond('验收通过。');
  const resolved = new Date().toISOString();
  db.run(`INSERT INTO studio_decision_queue
    (id,dedupe_key,twin_metabot_id,title,status,presented_session_id,presented_at,resolved_at,created_at,updated_at)
    VALUES ('prior','prior',1,'Other review','resolved',?,?,?,?,?)`,[sessionId,presented,resolved,presented,resolved]);
  await reused('task_subtask_accept',{subtaskId,ownerApprovedInChat:true},/OWNER_RULING_REQUIRED/);
  await new Promise(resolve => setTimeout(resolve,5));
  const yes = respond('验收通过。');
  await yes('task_subtask_accept',{subtaskId,ownerApprovedInChat:true,reportHtmlPath:'/new-report.html'},/OWNER_RULING_REQUIRED/);
  assert.equal(store.getTask(task.id).stage,'active');
  await yes('task_subtask_accept',{subtaskId,ownerApprovedInChat:true});
  assert.equal(store.getSubtask(subtaskId).acceptedBy,'owner');
  assert.equal(db.exec("SELECT count(*) FROM long_term_events WHERE kind='completed'")[0].values[0][0],1);
});
