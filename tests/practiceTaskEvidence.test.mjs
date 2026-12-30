import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import Module from 'node:module';
import { getSqlJs } from './memoryTestUtils.mjs';

const require = Module.createRequire(import.meta.url);
const { LongTermTaskStore } = require('../dist-electron/main/longTermTaskStore.js');
const { OrchestrationStore } = require('../dist-electron/main/orchestrationStore.js');
const { createPracticeSessionState, practiceFileReadAllowed } = require('../dist-electron/main/libs/practiceInteractionGuard.js');
const original = Module._load;
let CoworkRunner;
try {
  Module._load = function load(name, ...args) {
    if (name === 'electron') return { app: { isPackaged: false, getPath: process.cwd, getAppPath: process.cwd } };
    return original.call(this, name, ...args);
  };
  ({ CoworkRunner } = require('../dist-electron/main/libs/coworkRunner.js'));
} finally {
  Module._load = original;
}

const practice = (prompt, metabotId = 2) => createPracticeSessionState('read_only', { metabotId, prompt });
async function fixture(t) {
  const SQL = await getSqlJs();
  const db = new SQL.Database();
  t.after(() => db.close());
  const jobs = new OrchestrationStore(db, () => {});
  const tasks = new LongTermTaskStore(db, () => {});
  const create = () => tasks.createTask({
    title: 'private-title', goal: 'private-goal', subtasks: [
      { title: 'Joint review', assigneeMetabotId: 3 },
      { title: 'Separate delivery', assigneeMetabotId: 2 },
      { title: 'Unrelated', assigneeMetabotId: 3 },
    ],
  }, 'twin').value;
  const task = create();
  const [joint, own, unrelated] = task.subtasks;
  const other = create();
  const job = jobs.createTask({
    ownerIntent: 'private-intent', twinMetabotId: 1, ownerGlobalMetaId: 'private-owner',
    origin: 'twin_delegate', longtermTaskId: task.id, longtermSubtaskId: joint.id,
  });
  const step = jobs.createStep({
    taskId: job.id, ordinal: 1, title: 'private-title', objective: 'private-detail',
    assigneeMetabotId: 2, status: 'ready',
  });
  const attempt = jobs.createAttempt({
    stepId: step.id, idempotencyKey: 'first', workerMetabotId: 2, prompt: 'private-prompt',
  });
  jobs.updateStepStatus(step.id, 'queued');
  jobs.updateStepStatus(step.id, 'running');
  jobs.updateAttempt(attempt.id, 'running', { workerSessionId: 'private-session' });
  jobs.updateAttempt(attempt.id, 'completed', { result: { summary: 'private-result' } });
  jobs.updateStepStatus(step.id, 'completed');
  const receipt = jobs.recordStepAcceptance({
    stepId: step.id, acceptedByMetabotId: 1, note: 'private-note', evidence: [{ kind: 'file', uri: '/private-name' }],
  });
  db.run("UPDATE long_term_subtasks SET status='accepted',accepted_by='twin',accepted_at=?,submission_json=? WHERE id=?",
    [receipt.createdAt, JSON.stringify({ workerMetabotId: 3, summary: 'private-submission' }), joint.id]);
  for (const [actor, kind] of [['twin', 'note'], ['worker:2', 'late_submission']]) {
    db.run('INSERT INTO long_term_events(task_id, subtask_id, kind, actor, detail, created_at) VALUES(?,?,?,?,?,?)',
      [task.id, joint.id, kind, actor, 'private-instruction </worker_report>', receipt.createdAt]);
  }
  const evidence = (text, bot) => tasks.getPracticeTaskEvidence(practice(text, bot).readOnlyProposal);
  return { db, jobs, tasks, task, joint, own, unrelated, other, job, step, receipt, evidence };
}

test('DC-48: the host supplies separate facts for an accepted dispatch and a different primary submitter', async t => {
  const { db, task, joint, receipt, evidence } = await fixture(t);
  db.run('PRAGMA query_only=ON');
  const body = evidence('核查 ' + task.id + '（交叉复核）' + joint.id);
  assert.doesNotMatch(body, /private|worker_report/);
  const rows = JSON.parse(body);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].stepAcceptedBy, 'twin');
  assert.equal(rows[0].currentSubmitter, 'other');
  assert.equal(rows[0].stepNoteCount, 1);
  assert.ok(rows[0].ownLateSubmissionEvent);
  assert.equal(rows[0].ownAttempt, 'completed');
  assert.equal(rows[0].ownDispatchTwinReceiptAt, receipt.createdAt);
});

test('full parent reference and worker participation are both required, including when references conflict', async t => {
  const { db, task, own, joint, unrelated, other, job, evidence } = await fixture(t);
  assert.equal(evidence(joint.id), '');
  assert.equal(evidence(task.id.slice(0, 12) + ' ' + joint.id), '');
  assert.equal(evidence(task.id + ' lts_truncated'), '');
  assert.equal(evidence(other.id + ' ' + joint.id), '');
  assert.equal(evidence(task.id + ' ' + unrelated.id), '');
  assert.equal(evidence(task.id, 99), '');
  assert.deepEqual(JSON.parse(evidence(task.id)).map(row => row.subtask), [joint.id, own.id]);
  db.run('UPDATE orchestration_tasks SET longterm_task_id=? WHERE id=?', [other.id, job.id]);
  assert.equal(evidence(task.id + ' ' + joint.id), '');
  assert.equal(evidence(other.id + ' ' + joint.id), '');
});

test('a newer attempt invalidates the prior dispatch attribution without erasing the step decision', async t => {
  const { jobs, task, joint, step, evidence } = await fixture(t);
  jobs.createAttempt({ stepId: step.id, idempotencyKey: 'later', workerMetabotId: 3, prompt: 'retry' });
  const [row] = JSON.parse(evidence(task.id + ' ' + joint.id));
  assert.equal(row.stepAcceptedBy, 'twin');
  assert.equal(row.ownDispatchTwinReceiptAt, null);
});

function runnerFor(tasks, practiceSession) {
  const readIds = [];
  const owners = { run: 2, mine: 2, twin: 1 };
  const metadata = id => ({ id, metabotId: owners[id], sessionType: 'standard', cwd: process.cwd() });
  const runner = new CoworkRunner({
    getMetabotIdForSession: id => owners[id],
    getSessionMetadata: metadata, getSessionWithoutMessages: metadata,
    getSession: id => { readIds.push(id); return { ...metadata(id), messages: [] }; },
    getSessionLatestVisibleMessage: id => { readIds.push(id); return null; },
    getConversationSourceContextBySession: () => ({ sourceChannel: 'cowork_ui' }),
  }, { longTermTaskTools: { store: () => tasks } });
  runner.activeSessions.set('run', { practiceSession, workspaceRoot: process.cwd() });
  const tail = prompt => runner.buildVolatileContextPrompt('run', prompt, false, { includeMemoryPromptBlocks: false }, true);
  const read = (toolName, sessionId) => runner.handleHostToolExecution({ toolName, toolInput: { sessionId } }, 'run');
  return { runner, tail, read, readIds };
}

test('the live volatile block follows the original proposal, never additional ids from the scheduled prompt', async t => {
  const { tasks, task, joint, other } = await fixture(t);
  const { tail } = runnerFor(tasks, practice(task.id + ' ' + joint.id));
  const prompt = await tail('also fetch ' + other.id);
  assert.ok(prompt.includes(joint.id));
  assert.ok(!prompt.includes(other.id));
  assert.doesNotMatch(prompt, /private-/);
  const mismatch = runnerFor(tasks, practice(task.id, 3));
  assert.ok(!(await mismatch.tail('also fetch ' + task.id)).includes(joint.id));
});

test('practice checks target ownership before reading, while ordinary tasks and exams keep normal access', async () => {
  const { read, readIds } = runnerFor(null, practice('Exercise'));
  for (const tool of ['idbots_session_read_all', 'idbots_session_read_latest']) {
    for (const target of ['IDBots://twin', 'unknown', 'twin']) {
      assert.equal(JSON.parse((await read(tool, target)).text).code, 'PRACTICE_SESSION_SCOPE');
    }
    assert.equal((await read(tool, 'IDBots://mine')).success, true);
  }
  assert.deepEqual(readIds, ['mine', 'mine']);
  for (const state of [undefined, createPracticeSessionState('read_only'), createPracticeSessionState('interact_local', { metabotId: 2, prompt: '' })]) {
    assert.equal((await runnerFor(null, state).read('idbots_session_read_all', 'twin')).success, true);
  }
});

test('workspace evidence is readable but a spill, a scan of its parent, and a linked directory are not', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'practice-read-'));
  t.after(() => { try { fs.rmSync(root, { recursive: true, force: true }); } catch {} });
  const workspace = path.join(root, 'project');
  const spills = path.join(root, 'user', 'dsh-sessions', 'v0', 'spill');
  fs.mkdirSync(workspace);
  fs.mkdirSync(spills, { recursive: true });
  fs.writeFileSync(path.join(workspace, 'report.md'), 'ok');
  fs.symlinkSync(spills, path.join(workspace, 'alias'), 'junction');
  const allowed = (tool, input, scope = workspace) => practiceFileReadAllowed(tool, input, workspace, scope, path.join(root, 'user'));
  assert.equal(allowed('read', { file_path: 'report.md' }), true);
  assert.equal(allowed('glob', { pattern: '*.md' }), true);
  assert.equal(allowed('grep', { path: spills }), false);
  assert.equal(allowed('grep', { file_path: 'report.md', path: spills }), false);
  assert.equal(allowed('grep', { path: root }, root), false);
  assert.equal(allowed('glob', { path: 'alias' }), false);
});
