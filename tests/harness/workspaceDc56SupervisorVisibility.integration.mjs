// Cross-feature contract. Run pnpm run test:studio-integration on the combined desktop checkout.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createSqliteStore, getCompiledStores } from '../memoryTestUtils.mjs';

const require = createRequire(import.meta.url);
const { CoworkStore } = getCompiledStores();
const { StudioChiefOfStaffService } = require('../../dist-electron/main/services/studioChiefOfStaffService.js');
const { OrchestrationStore } = require('../../dist-electron/main/orchestrationStore.js');
const { ScheduledTaskStore } = require('../../dist-electron/main/scheduledTaskStore.js');
const { readActivity } = require('../../dist-electron/main/services/activityCenter.js');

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

test('DC-56: a real supervisor runs off-list and appears once in the process ledger', async t => {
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
  const runs = readActivity(db,userDataPath,false).processes.flatMap(p => p.runs ?? []);
  assert.deepEqual(runs.filter(r => r.kind === 'supervision').map(r => r.id),['supervision:'+id]);
});
