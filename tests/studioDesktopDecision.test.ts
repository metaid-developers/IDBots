import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { runInNewContext } from 'node:vm';
import * as taskDecisionLinks from '../src/main/services/taskDecisionLinks';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { RegisteredIpcHandler, SyntheticGatewayInvokeEvent } from '../src/main/ipc/registry';
import { LongTermTaskStore } from '../src/main/longTermTaskStore';
import { createNativeSqliteDatabase } from '../src/main/nativeSqliteDatabase';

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

test('a returned proposal cannot sign, reject, skip or close its replacement at the same URI', t => {
  const { store, id, first, view, propose, stale } = fixture(t);
  const events: string[] = [];
  store.onSubtaskStatusChange(event => events.push(event.status));
  const original = propose();
  assert.match(original, /^[a-f0-9]{64}$/);
  assert.equal(original, view().decisionVersion);
  assert.equal(store.getTask(id)?.decisionVersion, undefined, 'internal task reads have no UI decision version');
  stale(undefined as unknown as string);
  stale('');
  assert.ok(store.applyOwnerDecision({ kind: 'reject', subtaskId: first, feedback: 'Fix total', expectedVersion: original }).ok);
  stale(original);
  const replacement = propose();
  assert.notEqual(replacement, original);
  stale(original);
  assert.ok(store.applyOwnerDecision({ kind: 'accept', subtaskId: first, expectedVersion: replacement }).ok);
  assert.equal(view().stage, 'done');
  assert.equal(view().subtasks[0].acceptedBy, 'owner');
  stale(replacement);
  assert.deepEqual(events, ['waiting_owner', 'in_progress', 'waiting_owner', 'accepted']);
});

test('a direct verdict requires waiting_owner even with a freshly issued version', t => {
  const { store, view, first } = fixture(t);
  const step = { subtaskId: first, expectedVersion: view().decisionVersion };
  assert.equal(view().subtasks[0].status, 'in_progress');
  assert.match(store.applyOwnerDecision({ kind: 'accept', ...step }).error ?? '', /^STALE_DECISION/);
  assert.match(store.applyOwnerDecision({ kind: 'reject', ...step, feedback: 'Fix' }).error ?? '', /^STALE_DECISION/);
  assert.ok(store.acceptSubtask(first, 'owner').ok, 'an independent internal owner ruling retains its own policy');
});

test('the event ID disambiguates identical same-millisecond resubmissions and survives history truncation', t => {
  const { db, store, view, id, first, propose, stale } = fixture(t);
  const v1 = propose();
  const before = view();
  assert.ok(store.rejectSubtask(first, 'owner', 'Revise').ok);
  propose();
  db.run('UPDATE long_term_subtasks SET updated_at = ? WHERE id = ?', [before.subtasks[0].updatedAt, first]);
  db.run('UPDATE long_term_tasks SET updated_at = ? WHERE id = ?', [before.updatedAt, id]);
  assert.deepEqual(view().subtasks, before.subtasks);
  stale(v1);
  const v2 = view().decisionVersion;
  for (let i = 0; i < 204; i++) assert.ok(store.addNote(id, null, 'New information ' + i, 'owner').ok);
  assert.ok(!view().events.some(event => event.kind === 'proposed'));
  stale(v2);
  const latest = view().decisionVersion;
  assert.ok(store.applyOwnerDecision({ kind: 'accept', subtaskId: first, expectedVersion: latest }).ok);
});

test('the whole task is bound, including sibling criteria and evidence independent of timestamps', t => {
  const { db, store, id, first, subtasks, propose, stale, view } = fixture(t, 2);
  const original = propose();
  assert.ok(store.updateSubtask({ subtaskId: subtasks[1].id, acceptanceCriteria: ['different'] }, 'owner').ok);
  stale(original);
  const revised = view().decisionVersion;
  db.run('UPDATE long_term_subtasks SET evidence_json = ? WHERE id = ?', [JSON.stringify([{ kind: 'file', uri: '/tmp/other.csv' }]), first]);
  stale(revised);
  const version = view().decisionVersion;
  assert.ok(store.applyOwnerDecision({ kind: 'skip', subtaskId: first, expectedVersion: version }).ok);
  stale(version);
  assert.ok(store.applyOwnerDecision({ kind: 'complete', taskId: id, expectedVersion: view().decisionVersion }).ok);
  assert.equal(view().stage, 'done');
});

test('a current decision version does not replace the independent on-disk HTML check', t => {
  const root = mkdtempSync(join(tmpdir(), 'studio-verdict-'));
  t.after(() => {
    try { rmSync(root, { recursive: true, force: true }); } catch { /* Best effort on Windows. */ }
  });
  const { store, first, propose, view } = fixture(t, 1, root);
  const write = (value: string) => writeFileSync(join(root, 'report.html'), '<html><body>' + value + '</body></html>');
  write('original');
  const version = propose();
  assert.equal(view().decisionVersion, version);
  write('replaced');
  const result = store.applyOwnerDecision({ kind: 'accept', subtaskId: first, expectedVersion: version });
  assert.match(result.error ?? '', /^STALE_DECISION/);
  assert.equal(view().subtasks[0].status, 'waiting_owner');
  const revised = view().decisionVersion;
  assert.notEqual(revised, version);
  assert.ok(store.applyOwnerDecision({ kind: 'accept', subtaskId: first, expectedVersion: revised }).ok);
});

test('unavailable Studio reports cannot be signed even after refresh, but can be returned', t => {
  const root = mkdtempSync(join(tmpdir(), 'studio-missing-'));
  t.after(() => {
    try { rmSync(root, { recursive: true, force: true }); } catch { /* Best effort on Windows. */ }
  });
  const { store, first, propose } = fixture(t, 1, root);
  const step = { subtaskId: first, expectedVersion: propose() };
  assert.match(store.applyOwnerDecision({ kind: 'accept', ...step }).error ?? '', /^STALE_DECISION/);
  assert.ok(store.applyOwnerDecision({ kind: 'reject', feedback: 'Restore report', ...step }).ok);
});

test('gateway decisions cannot omit or reuse the reviewed version on any owner channel', async t => {
  const { db, store, id, first, propose, view } = fixture(t);
  const previous = propose();
  assert.ok(store.addNote(id, null, 'New context', 'owner').ok);
  const current = view();
  const updates: string[] = [];
  // Run the actual IPC registrations with the gateway event shape, without booting Electron.
  const source = readFileSync('src/main/main.ts', 'utf8');
  const registrations = source.match(/const decisionRequired = [\s\S]*?(?=registerIpcHandler\('longtermTask:unblock')/)?.[0];
  assert.ok(registrations);
  const handlers = new Map<string, RegisteredIpcHandler>();
  runInNewContext(stripTypeScriptTypes(registrations), {
    registerIpcHandler: (channel: string, handler: RegisteredIpcHandler) => handlers.set(channel, handler),
    getLongTermTaskStore: () => store,
    getStore: () => ({ getDatabase: () => db }),
    taskDecisionLinks,
    broadcastLongTermTaskUpdate: (_ids: string[], reason: string) => updates.push(reason),
    getCoworkRunner: () => ({ noteStudioTaskBoundary() {} }),
    getStudioChiefOfStaffService: () => ({ resumeOwnerHandoff() {} }),
  });
  const event: SyntheticGatewayInvokeEvent = { sender: null, senderFrame: null, gateway: { clientId: 'mobile' } };
  const commands = {
    accept: { subtaskId: first }, reject: { subtaskId: first, feedback: 'Revise' },
    subtaskSkip: { subtaskId: first }, complete: { taskId: id },
  };
  for (const [name, input] of Object.entries(commands)) {
    const invoke = handlers.get('longtermTask:' + name);
    assert.ok(invoke);
    for (const payload of [input, { ...input, expectedVersion: '' }, { ...input, expectedVersion: previous }]) {
      const response = await invoke(event, payload);
      assert.equal(response.ok, false, name);
      assert.match(response.error, /^STALE_DECISION/, name);
    }
  }
  assert.deepEqual(view(), current);
  assert.deepEqual(updates, []);
  const accept = handlers.get('longtermTask:accept');
  assert.ok(accept);
  const reviewed = { subtaskId: first, expectedVersion: current.decisionVersion };
  assert.equal((await accept(event, reviewed)).ok, true);
  assert.match((await accept(event, reviewed)).error, /^STALE_DECISION/);
  assert.deepEqual(updates, ['subtask_accepted']);
});
