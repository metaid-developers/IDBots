import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createSqliteStore, getCompiledStores } from './memoryTestUtils.mjs';

const require = createRequire(import.meta.url);
const { CoworkStore } = getCompiledStores();
const { StudioChiefOfStaffService } = require('../dist-electron/main/services/studioChiefOfStaffService.js');
const { OrchestrationStore } = require('../dist-electron/main/orchestrationStore.js');
const { ScheduledTaskStore } = require('../dist-electron/main/scheduledTaskStore.js');

async function fixture(t) {
  const { db, store:kv, userDataPath, cleanup } = await createSqliteStore();
  t.after(cleanup);
  const cowork = new CoworkStore(db, () => {}, {deferHeavyStartupMaintenance:true});
  const studio = cowork.createSession('Studio',userDataPath,'','local',[],1,'browser');
  db.run('UPDATE cowork_sessions SET assistant_mode = 1 WHERE id = ?', [studio.id]);

  // Each settlement starts a fresh service. Reuse must work from the durable
  // binding alone, with the real store's allow-listed update methods.
  async function settle(taskId = null) {
    const calls = [];
    const service = new StudioChiefOfStaffService({
      coworkStore: () => cowork, kv, supervisionCoalesceMs:0,
      resolveTwinMetabotId: () => 1,
      resolveTwinWorkspace: () => userDataPath,
      coworkRunner: () => ({startSession: async id => { calls.push(id); }}),
    });
    assert.equal(service.onStudioWorkerTerminalState({
      task: {id:'order', sourceSessionId:studio.id, twinMetabotId:1, longtermTaskId:taskId, ownerIntent:'Check both sources'},
      attempt: {id:'attempt', stepId:'step', workerMetabotId:2},
      workerName:'Nova', outcome:'completed', notifySummaryText:'Ready',
    }),true);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls.length,1);
    return calls[0];
  }
  const scope = 'studio_supervision_session:studio:' + studio.id;
  return {db,kv,studio,cowork,userDataPath,scope,settle};
}

test('DC-56: a real supervisor runs off-list', async t => {
  const {db,kv,studio,cowork,userDataPath,scope,settle} = await fixture(t);
  new OrchestrationStore(db, () => {});
  new ScheduledTaskStore(db, () => {});
  const id = await settle();
  assert.equal(kv.get(scope),id);
  assert.equal(kv.get('studio_supervision_origin:'+id),studio.id);
  assert.equal(cowork.getSessionWithoutMessages(id).autoOrigin,'orchestration');
  assert.equal(cowork.isSessionHiddenFromList(id),true);
  assert.equal(cowork.listSessions().some(s => s.id === id),false);
  assert.equal(cowork.isSessionHiddenFromList(studio.id),false);
  assert.equal(await settle(),id);
});

test('DC-56: a long-term binding with the old missing hidden bit repairs only its own session on reuse', async t => {
  const {kv,cowork,settle} = await fixture(t);
  const first = await settle('first');
  const second = await settle('second');
  assert.notEqual(first,second);
  cowork.setSessionHiddenFromList(first,false);
  cowork.setSessionHiddenFromList(second,false);
  assert.equal(await settle('first'),first);
  assert.equal(kv.get('studio_supervision_session:ltt:first'),first);
  assert.equal(cowork.isSessionHiddenFromList(first),true);
  assert.equal(cowork.isSessionHiddenFromList(second),false);
});

test('DC-56: stale bindings never hide or inject review messages into an unrelated conversation', async t => {
  const {kv,studio,cowork,userDataPath,scope,settle} = await fixture(t);
  for (const [title,bot,type,origin,source,archived] of [
    ['[督办] Personal',1,'standard',null,studio.id],
    ['[督办] Different bot',2,'standard','orchestration',studio.id],
    ['[督办] Browser',1,'browser','orchestration',studio.id],
    ['[督办] Schedule',1,'standard','schedule',studio.id],
    ['Worker',1,'standard','orchestration',studio.id],
    ['[督办] Other Studio',1,'standard','orchestration','elsewhere'],
    ['[督办] Archived',1,'standard','orchestration',studio.id,true],
  ]) {
    const {id} = cowork.createSession(title,userDataPath,'','local',[],bot,type);
    if (origin) cowork.setSessionAutoOrigin(id,origin);
    if (archived) cowork.archiveSession(id);
    kv.set(scope,id);
    kv.set('studio_supervision_origin:'+id,source);
    const replacement = await settle();
    assert.notEqual(replacement,id,title);
    assert.equal(kv.get(scope),replacement);
    assert.equal(kv.get('studio_supervision_origin:'+id),source);
    assert.equal(cowork.isSessionHiddenFromList(replacement),true);
    assert.equal(cowork.isSessionHiddenFromList(id),false,title);
    assert.equal(cowork.getSession(id).messages.length,0,title);
  }
});

test('DC-59: queued review remains visible during supervisor handoff',async t=>{
  const {kv,cowork,studio,userDataPath}=await fixture(t);
  let release;
  const seen=[];
  const service=new StudioChiefOfStaffService({
    coworkStore:()=>cowork,kv,supervisionCoalesceMs:0,resolveTwinMetabotId:()=>1,
    resolveTwinWorkspace:()=>userDataPath,
    coworkRunner:()=>({startSession:async()=>{if(!release) await new Promise(r=>{release=r;});}}),
    onStateChanged:reason=>{
      if(reason==='supervision_completed') seen.push(service.getActiveSupervisionForSession(studio.id)?.attemptId);
    },
  });
  const send=id=>service.onStudioWorkerTerminalState({
    task:{id,sourceSessionId:studio.id,twinMetabotId:1,longtermTaskId:'one',ownerIntent:'Verify'},
    attempt:{id,stepId:id,workerMetabotId:2},workerName:'Nova',outcome:'completed',notifySummaryText:'Ready',
  });
  send('first'); await new Promise(r=>setImmediate(r));
  send('second'); release(); await new Promise(r=>setImmediate(r));
  assert.deepEqual(seen,['second',undefined]);
});

async function handoffFixture(t) {
  const {kv,cowork,studio,userDataPath,settle} = await fixture(t);
  const supervisor = await settle('task');
  cowork.updateSession(supervisor, { status:'completed' });
  const handoff = {
    taskId:'task', approvedStepId:'worker-two', finalStepId:'final-summary',
    studioSessionId:studio.id, twinMetabotId:1, title:'Summarize the two sources',
    stamp:JSON.stringify(['final-summary',['worker-one','2026-01-01T00:00:00Z'],['worker-two','2026-01-01T00:01:00Z']]),
  };
  const calls = [];
  const busy = new Set();
  const open = (read = () => handoff) => new StudioChiefOfStaffService({
    coworkStore:() => cowork, kv, supervisionCoalesceMs:0,
    resolveTwinMetabotId:() => 1,
    resolveTwinWorkspace:() => userDataPath,
    readOwnerHandoff:(taskId,stepId) => taskId === handoff.taskId && (!stepId || stepId === handoff.approvedStepId)
      ? read() : null,
    coworkRunner:() => ({
      isSessionActive:id => busy.has(id),
      startSession:async (id,prompt,options) => { calls.push({id,prompt,options}); },
    }),
  });
  return {kv,cowork,studio,supervisor,handoff,calls,busy,open};
}

test('DC-62: owner approval wakes the bound hidden supervisor once, including across service restarts', async t => {
  const {kv,cowork,studio,supervisor,handoff,calls,open} = await handoffFixture(t);
  const service = open();
  const before = cowork.getSession(supervisor).messages.length;
  assert.equal(service.resumeOwnerHandoff(handoff.taskId,handoff.approvedStepId),true);
  service.resumeOwnerHandoff(handoff.taskId,handoff.approvedStepId);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls.map(c => c.id),[supervisor]);
  const {prompt,options} = calls[0];
  assert.equal(options.acknowledgeOwner,false);
  assert.equal(options.skipInitialUserMessage,true);
  assert.equal(options.autoApprove,false);
  assert.ok(prompt.includes('longtermTaskId ' + handoff.taskId));
  assert.ok(prompt.includes('longtermSubtaskId ' + handoff.finalStepId));
  assert.ok(prompt.includes('originStudioSessionId ' + studio.id));
  assert.match(prompt,/summary alone.*owner review.*studio_decision_enqueue/i);
  assert.match(prompt,/primaryDeliverable/);
  assert.match(prompt,/(?:never|do not|must not|cannot) accept the final/i);
  assert.doesNotMatch(prompt,/task_subtask_accept|longterm_task_complete/);
  assert.equal(kv.get('studio_supervision_session:ltt:task'),supervisor);
  assert.equal(cowork.isSessionHiddenFromList(supervisor),true);
  const messages = cowork.getSession(supervisor).messages;
  assert.equal(messages.length,before + 1);
  assert.equal(messages.at(-1).metadata.origin,'studio_supervision');
  assert.equal(messages.at(-1).metadata.originStudioSessionId,studio.id);
  assert.equal(cowork.getSession(studio.id).messages.length,0);

  // No running turn is left to mask a lost deduplication receipt.
  cowork.updateSession(supervisor, { status:'completed' });
  assert.equal(service.resumeOwnerHandoff(handoff.taskId,handoff.approvedStepId),false);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(open().resumeOwnerHandoff(handoff.taskId),false);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length,1);
  assert.equal(cowork.getSession(supervisor).messages.length,before + 1);
});

test('DC-62: a handoff invalidated before its queued turn creates no message or model call', async t => {
  const {cowork,supervisor,handoff,calls,open} = await handoffFixture(t);
  const before = cowork.getSession(supervisor).messages.length;
  let current = handoff;
  const service = open(() => current);
  assert.equal(service.resumeOwnerHandoff(handoff.taskId,handoff.approvedStepId),true);
  current = null;
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls,[]);
  assert.equal(cowork.getSession(supervisor).messages.length,before);
  assert.equal(cowork.getSessionWithoutMessages(supervisor).status,'completed');
  current = handoff;
  assert.equal(service.resumeOwnerHandoff(handoff.taskId),true);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls.map(c => c.id),[supervisor]);
});

for (const reason of ['wrong Twin','wrong Studio','busy supervisor','busy Studio','missing binding']) {
  test('DC-62: no owner handoff for ' + reason, async t => {
    const {kv,cowork,studio,supervisor,handoff,calls,busy,open} = await handoffFixture(t);
    const key = 'studio_supervision_session:ltt:task';
    const before = cowork.getSession(supervisor).messages.length;
    if (reason === 'wrong Twin') handoff.twinMetabotId = 2;
    if (reason === 'wrong Studio') kv.set('studio_supervision_origin:' + supervisor,'unrelated');
    if (reason === 'missing binding') kv.delete(key);
    if (reason === 'busy supervisor') cowork.updateSession(supervisor, { status:'running' });
    if (reason === 'busy Studio') busy.add(studio.id);
    const binding = kv.get(key);
    assert.equal(open().resumeOwnerHandoff(handoff.taskId,handoff.approvedStepId),false);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(calls,[]);
    assert.equal(kv.get(key),binding);
    assert.equal(cowork.getSession(supervisor).messages.length,before);
    assert.equal(cowork.getSession(studio.id).messages.length,0);
  });
}
