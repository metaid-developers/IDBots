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
