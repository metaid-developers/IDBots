import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

// Exercise the actual main-process adapter without starting Electron.
const source = fs.readFileSync(new URL('../dist-electron/main/main.js', import.meta.url), 'utf8');
const adapter = source.match(/delegateLocalWorker: async [\s\S]*?(?=\s*twinTaskStatus:)/)?.[0];
assert.ok(adapter);

for (const [mode, expected] of [
  ['owner', 'studio_delegation_dispatched'],
  ['supervision', 'studio_supervision_redelegated'],
  ['other', 'delegation_dispatched'],
]) {
  test(mode + ' dispatch and replay refresh progress without answering parallel decisions', async () => {
    const updates = [];
    const mutations = [];
    const result = { task: { longtermTaskId: 'task', longtermSubtaskId: 'C' } };
    const { delegateLocalWorker } = vm.runInNewContext('({' + adapter + '})', {
      getTwinOrchestrationService: () => ({ delegateLocalWorker: async () => result }),
      getStudioChiefOfStaffService: () => ({
        isStudioOwnerSession: () => mode === 'owner',
        getOriginStudioSessionForSupervision: () => mode === 'supervision' ? 'studio' : null,
        getFocusedTaskId: () => 'task',
      }),
      getMetabotStore: () => ({ listMetabots: () => [{ id: 1, metabot_type: 'twin', enabled: true }] }),
      getStudioDecisionQueueStore: () => ({
        listOpen: () => [{ id: 'A', status: 'presenting', presentedSessionId: 'studio' }],
        resolve: id => mutations.push(id),
      }),
      getLongTermTaskStore: () => ({
        getTask: () => ({ subtasks: ['A', 'B'].map(id => ({ id, status: 'waiting_owner' })) }),
        unblockSubtask: id => mutations.push(id),
      }),
      broadcastLongTermTaskUpdate: (ids, reason) => updates.push([Array.from(ids), reason]),
    });
    for (let i = 0; i < 2; i++) {
      assert.equal(await delegateLocalWorker('studio', { subtaskId: 'C' }), result);
    }
    assert.deepEqual(mutations, []);
    assert.deepEqual(updates, Array(2).fill([mode === 'other' ? ['task'] : [], expected]));
  });
}
