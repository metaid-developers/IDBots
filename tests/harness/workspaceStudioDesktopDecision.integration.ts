// Cross-feature contract. Run pnpm run test:studio-integration on the combined desktop checkout.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { LongTermTaskStore } from '../../src/main/longTermTaskStore';
import { createNativeSqliteDatabase } from '../../src/main/nativeSqliteDatabase';

function fixture(t: TestContext, count = 1, workspace?: string) {
  const db = createNativeSqliteDatabase(':memory:')!;
  t.after(() => db.close());
  db.run(`
    CREATE TABLE cowork_sessions(id TEXT, metabot_id INTEGER);
    CREATE TABLE orchestration_tasks(id TEXT, source_session_id TEXT, longterm_task_id TEXT);
    CREATE TABLE orchestration_steps(task_id TEXT, assignee_metabot_id INTEGER);
    CREATE TABLE group_tasks(id INTEGER, source_session_id TEXT);
    CREATE TABLE group_task_members(task_id INTEGER, metabot_id INTEGER);
  `);
  let saves = 0;
  const store = new LongTermTaskStore(db, () => { saves++; }, { studioWorkspace: () => workspace });
  const task = store.createUnifiedTask({
    title: 'Delivery', goal: 'Weekly report', originChannel: 'studio',
    originSessionId: 'studio', originMessageId: 'owner-request',
    subtasks: Array.from({ length: count }, (_, i) => ({ title: 'Step ' + i, acceptanceCriteria: ['42'] })),
  }, 'twin');
  assert.ok(task.ok);
  const { id, subtasks } = task.value;
  const first = subtasks[0].id;
  const view = () => store.getTaskForDecision(id)!;
  const propose = (subtaskId = first) => {
    const proposal = store.proposeSubtask(subtaskId, {
      summary: 'Report', evidence: [{ kind: 'file', uri: workspace ? join(workspace, 'report.html') : '/tmp/report.csv' }],
    }, 'twin');
    assert.ok(proposal.ok);
    return view().decisionVersion;
  };
  const stale = (expectedVersion: string) => {
    const before = view();
    const saved = saves;
    const step = { expectedVersion, subtaskId: first };
    for (const response of [
      store.applyOwnerDecision({ ...step, kind: 'accept' }),
      store.applyOwnerDecision({ ...step, kind: 'reject', feedback: 'Try again' }),
      store.applyOwnerDecision({ ...step, kind: 'skip' }),
      store.applyOwnerDecision({ kind: 'complete', taskId: id, expectedVersion }),
    ]) {
      assert.equal(response.ok, false);
      assert.equal(response.code, 'VALIDATION');
      assert.match(response.error ?? '', /^STALE_DECISION/);
    }
    assert.equal(saves, saved, 'stale commands do not persist or change the ledger');
    assert.deepEqual(view(), before);
  };
  return { db, store, id, subtasks, first, view, propose, stale };
}

test('opening a later Studio revision never signs the original, and ancestor revocation applies', t => {
  const { db, store, id, first, propose, view } = fixture(t);
  const parent = store.createUnifiedTask({
    title:'Original',goal:'Report',originChannel:'studio',originSessionId:'studio',
    subtasks:[{title:'Deliver'}],
  }, 'twin');
  assert.ok(parent.ok);
  const parentTaskId = parent.value.id;
  db.run("UPDATE long_term_tasks SET parent_task_id=?, task_kind='quick' WHERE id=?", [parentTaskId,id]);
  db.run("UPDATE long_term_subtasks SET assignee_metabot_id=2, progress_note='submitted' WHERE id=?", [first]);
  propose();
  assert.deepEqual(store.supersedeCompletedWorkerSiblingChildren({parentTaskId, newChildTaskId:'next', workerMetabotId:2}), []);
  assert.equal(view().subtasks[0].status, 'waiting_owner');
  assert.ok(store.updateTask({taskId:parentTaskId,acceptanceDelegate:false},'owner').ok);
  assert.equal(view().acceptanceDelegate, false);
  assert.equal(store.acceptSubtask(first, 'twin').ok,false);
});
