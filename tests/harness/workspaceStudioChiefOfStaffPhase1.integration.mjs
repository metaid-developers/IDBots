// Cross-feature contract. Run pnpm run test:studio-integration on the combined desktop checkout.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Module from 'node:module';

const require = Module.createRequire(import.meta.url);
const originalLoad = Module._load;
Module._load = function patchedLoad(request, parent, isMain) {
  if (request === 'electron') {
    return {
      app: {
        isPackaged: false,
        getAppPath: () => process.cwd(),
        getPath: () => process.cwd(),
      },
    };
  }
  return originalLoad.apply(this, arguments);
};
const { SqliteStore } = require('../../dist-electron/main/sqliteStore.js');
const { OrchestrationStore } = require('../../dist-electron/main/orchestrationStore.js');
const { TwinOrchestrationService } = require('../../dist-electron/main/services/twinOrchestrationService.js');
const { StudioDecisionQueueStore } = require('../../dist-electron/main/studioDecisionQueueStore.js');
const {
  deriveStudioPresenceState,
  StudioPresenceTracker,
} = require('../../dist-electron/main/services/studioPresenceState.js');
const { evaluateStudioTwinToolGuard } = require('../../dist-electron/main/libs/studioToolGuard.js');
const { StudioChiefOfStaffService } = require('../../dist-electron/main/services/studioChiefOfStaffService.js');
const { activityDecisionCount } = require('../../dist-electron/main/services/activityCenter.js');
const { CoworkStore } = require('../../dist-electron/main/coworkStore.js');
const { LongTermTaskStore } = require('../../dist-electron/main/longTermTaskStore.js');
const { ProactiveFollowUpStore } = require('../../dist-electron/main/proactiveFollowUpStore.js');
const { hasOpenTaskDecision } = require('../../dist-electron/main/services/taskDecisionLinks.js');
Module._load = originalLoad;

function disposeTempStore(sqliteStore, dir) {
  try {
    sqliteStore?.close?.();
  } catch {
    // Ignore close errors.
  }
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // Tolerant Windows CI cleanup (AGENTS.md §Test Discipline).
  }
}

async function createSqliteHarness() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'idbots-studio-cos-p1-'));
  const sqliteStore = await SqliteStore.create(dir);
  return { dir, sqliteStore, db: sqliteStore.getDatabase(), saveDb: sqliteStore.getSaveFunction() };
}

test('failed Studio supervision surfaces a current unanswered Worker question once', async (t) => {
  const { dir, sqliteStore, db, saveDb } = await createSqliteHarness();
  t.after(() => disposeTempStore(sqliteStore, dir));
  new CoworkStore(db, saveDb);
  const tasks = new LongTermTaskStore(db, saveDb);
  const jobs = new OrchestrationStore(db, saveDb);
  const queue = new StudioDecisionQueueStore(db, saveDb);
  const followUps = new ProactiveFollowUpStore(db, saveDb);
  const waits = [];
  tasks.onSubtaskStatusChange(change => {
    if (change.status === 'waiting_owner') waits.push(change.subtaskId);
  });
  for (const mode of ['success', 'creation failure', 'turn failure', 'soft failure', 'cancelled',
    'reassigned', 'superseded', 'queued', 'resolved', 'resolved by job', 'follow-up',
    'already waiting', 'no question', 'shutdown']) {
    await t.test(mode, async () => {
      const count = activityDecisionCount(db);
      const task = tasks.createQuickTask({
        title: 'Schedule ' + mode, assigneeMetabotId: 2, definitionSessionId: 'studio', originChannel: 'studio',
      }, 'twin').value;
      const subId = task.currentSubtaskId;
      const job = jobs.createTask({
        ownerIntent: task.title, enrichedGoal: task.title, acceptanceCriteria: [], origin: 'twin_delegate',
        sourceSessionId: 'studio', twinMetabotId: 1, ownerGlobalMetaId: 'owner',
        longtermTaskId: task.id, longtermSubtaskId: subId,
      });
      const step = jobs.createStep({
        taskId: job.id, ordinal: 1, title: 'Schedule', objective: 'Find a date',
        acceptanceCriteria: [], assigneeMetabotId: 2, status: 'ready',
      });
      const attempt = jobs.createAttempt({
        stepId: step.id, idempotencyKey: mode, workerMetabotId: 2, workerSessionId: 'worker-' + mode, prompt: task.title,
      });
      assert.ok(tasks.claimSubtaskLease(subId, { assigneeMetabotId: 2, attemptId: attempt.id }, 'twin').ok);
      jobs.updateTaskStatus(job.id, 'running');
      jobs.updateStepStatus(step.id, 'queued');
      jobs.updateStepStatus(step.id, 'running');
      jobs.updateAttempt(attempt.id, 'running');

      const studio = { id: 'studio', assistantMode: true, sessionType: 'browser', metabotId: 1 };
      const supervisor = { id: 'supervisor' };
      const sessions = {
        getSession: id => id === studio.id ? studio : supervisor,
        createSession: () => {
          if (mode === 'creation failure') throw new Error('Creation failed');
          return supervisor;
        },
        updateSession: (_, updates) => Object.assign(supervisor, updates),
        addMessage: () => ({}),
      };
      let ran = false;
      const startSession = async () => {
        ran = true;
        if (mode === 'success') return;
        if (mode === 'shutdown') throw new Error('DshTurnHub: shutting down');
        if (mode === 'soft failure') { supervisor.status = 'error'; return; }
        if (mode === 'cancelled') tasks.cancelTask(task.id, 'owner');
        if (mode === 'reassigned') tasks.claimSubtaskLease(subId, { assigneeMetabotId: 3, attemptId: 'other' }, 'twin');
        if (mode === 'superseded') jobs.createAttempt({
          stepId: step.id, idempotencyKey: 'new', workerMetabotId: 2, workerSessionId: 'other', prompt: 'Try again',
        });
        if (mode === 'already waiting') tasks.waitSubtask(subId, { kind: 'owner', note: 'Existing question' }, 'twin');
        if (mode === 'queued' || mode.startsWith('resolved')) {
          const { item } = queue.enqueue({
            twinMetabotId: 1, originStudioSessionId: 'studio',
            ...(mode === 'resolved by job' ? { orchestrationTaskId: job.id } : { longtermTaskId: task.id, longtermSubtaskId: subId }),
            kind: 'decision', title: task.title, question: 'Choose date?',
          });
          if (mode.startsWith('resolved')) queue.resolve(item.id, 'Monday');
        }
        if (mode === 'follow-up') followUps.enqueue({
          twinMetabotId: 1, tier: 'light_decision', sourceDomain: 'worker_escalation', orchestrationTaskId: job.id,
          title: task.title, summary: 'Schedule', question: 'Choose date?',
        });
        throw new Error('Turn failed');
      };
      const chief = new StudioChiefOfStaffService({
        supervisionCoalesceMs: 0, resolveTwinMetabotId: () => 1, resolveTwinWorkspace: () => dir,
        coworkStore: () => sessions, coworkRunner: () => ({ startSession }), emitLog: () => {},
        decisionQueueStore: () => queue, followUpStore: () => followUps,
        supervisionRecovery: () => ({ tasks, jobs, db }),
      });
      let settlement;
      const pushes = [];
      const service = new TwinOrchestrationService({
        orchestrationStore: jobs, longTermTaskStore: () => tasks,
        notifyOwnerCompletion: event => pushes.push(event),
        onStudioWorkerTerminalState: event => {
          settlement = event;
          return chief.onStudioWorkerTerminalState(event);
        },
      });
      const humanAction = mode === 'no question' ? null : 'Choose date?';
      const body = JSON.stringify({ state: 'blocked', summary: 'Waiting', humanAction });
      service.settleWorkerHandoff(job, step, attempt, { id: 2, name: 'Worker' }, '<worker_handoff>' + body + '</worker_handoff>');
      await chief.supervisionChain.get('ltt:' + task.id);
      assert.ok(settlement);
      assert.equal(ran, mode !== 'creation failure');
      assert.deepEqual(pushes, []);
      if (mode === 'resolved') assert.equal(queue.listOpen(1).some(item => item.longtermTaskId === task.id), false);
      if (mode === 'cancelled') assert.equal(tasks.getTask(task.id).stage, 'cancelled');
      if (mode === 'reassigned') assert.equal(tasks.getSubtask(subId).assigneeMetabotId, 3);
      const recover = ['creation failure', 'turn failure', 'soft failure'].includes(mode);
      if (recover) {
        assert.equal(tasks.getSubtask(subId).waitNote, humanAction);
        assert.equal(hasOpenTaskDecision(db, subId), false);
        chief.onStudioWorkerTerminalState(settlement);
        await chief.supervisionChain.get('ltt:' + task.id);
      }
      if (mode === 'already waiting') assert.equal(tasks.getSubtask(subId).waitNote, 'Existing question');
      const waiting = recover || mode === 'already waiting';
      assert.equal(waits.filter(id => id === subId).length, waiting ? 1 : 0);
      const visible = waiting || mode === 'queued' || mode === 'follow-up';
      assert.equal(activityDecisionCount(db), count + Number(visible));
    });
  }
});
