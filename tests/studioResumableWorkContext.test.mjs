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
        getPreferredSystemLanguages: () => ['zh-CN'],
        getLocale: () => 'zh-CN',
      },
    };
  }
  return originalLoad.apply(this, arguments);
};

const { SqliteStore } = require('../dist-electron/main/sqliteStore.js');
const { LongTermTaskStore } = require('../dist-electron/main/longTermTaskStore.js');
const { StudioDecisionQueueStore } = require('../dist-electron/main/studioDecisionQueueStore.js');
const { StudioChiefOfStaffService } = require('../dist-electron/main/services/studioChiefOfStaffService.js');
const { applyStudioRuling } = require('../dist-electron/main/services/studioRuling.js');
const {
  evaluateSubtaskDeliveryContext,
  formatStudioWorkContextBlock,
} = require('../dist-electron/main/services/studioWorkContext.js');

Module._load = originalLoad;

function disposeTempDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // Tolerant cleanup.
  }
}

async function openFreshStack(dir, studioSessionId = 'studio-main', nowRef = { ms: Date.parse('2027-01-01T00:00:00.000Z') }) {
  const sqliteStore = await SqliteStore.create(dir);
  const db = sqliteStore.getDatabase();
  const saveDb = sqliteStore.getSaveFunction();
  const tasks = new LongTermTaskStore(db, saveDb);
  const queue = new StudioDecisionQueueStore(db, saveDb);
  const sessionObj = {
    id: studioSessionId,
    title: 'Studio',
    sessionType: 'browser',
    assistantMode: true,
    metabotId: 1,
    status: 'idle',
    cwd: dir,
    messages: [],
  };
  const cos = new StudioChiefOfStaffService({
    decisionQueueStore: () => queue,
    longTermTaskStore: () => tasks,
    coworkStore: () => ({
      getSession: (sid) => (sid === studioSessionId ? sessionObj : null),
      getSessionWithoutMessages: (sid) => (sid === studioSessionId ? sessionObj : null),
      listSessions: () => [sessionObj],
      createSession: () => sessionObj,
      updateSession: () => {},
      addMessage: (_sid, msg) => ({ id: 'm1', timestamp: nowRef.ms, ...msg }),
    }),
    coworkRunner: () => ({
      isSessionActive: () => false,
      startSession: async () => {},
    }),
    resolveTwinMetabotId: () => 1,
    resolveTwinWorkspace: () => dir,
    getPreferredStudioSessionId: () => studioSessionId,
    kv: sqliteStore,
    now: () => nowRef.ms,
  });
  return { sqliteStore, db, saveDb, tasks, queue, cos };
}

test('Scenario 1, 2 & 3: overnight delivery does not hijack focus, read-only inspect keeps focus, pointer switch is non-destructive, and duplicate D11 replay does not regress D12', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'idbots-workctx-s123-'));
  const stack = await openFreshStack(dir);
  try {
    const { db, tasks, cos } = stack;
    // B02 created EARLIER (19:30), active step stopped at "提纲已定，下一步写首段".
    const b02 = tasks.createUnifiedTask({
      title: 'B02 文章撰写',
      goal: '写首段',
      originChannel: 'studio',
      originSessionId: 'studio-main',
      subtasks: [{ title: '写首段', acceptanceCriteria: ['首段定稿'] }],
    }, 'owner').value;
    tasks.recordSubtaskProgress(b02.subtasks[0].id, { note: '提纲已定，下一步写首段' }, 'owner');
    db.run(
      "UPDATE long_term_tasks SET created_at = '2026-12-31T11:30:00.000Z', updated_at = '2026-12-31T13:10:00.000Z' WHERE id = ?",
      [b02.id],
    );

    // A01 created LATER (20:00), W07 delivers D11 (v1), Twin verifies D11 with E31.
    const a01 = tasks.createUnifiedTask({
      title: 'A01 改动交付',
      goal: '提交并复验改动',
      originChannel: 'studio',
      originSessionId: 'studio-main',
      subtasks: [{ title: '实现改动', acceptanceCriteria: ['单测通过'] }],
    }, 'owner').value;
    const a01SubId = a01.subtasks[0].id;
    db.run(
      "UPDATE long_term_tasks SET created_at = '2026-12-31T12:00:00.000Z', updated_at = '2026-12-31T12:30:00.000Z' WHERE id = ?",
      [a01.id],
    );

    const d11Res = tasks.submitSubtaskWork(a01SubId, {
      outcome: 'ready_for_review',
      workerMetabotId: 7,
      summary: 'A01 v1 delivered',
      deliveryId: 'D11',
    }, 'worker:7');
    assert.equal(d11Res.ok, true);
    assert.equal(d11Res.value.submission.deliveryId, 'D11');
    assert.equal(d11Res.value.submission.revision, 1);

    const target = tasks.verificationTarget(a01SubId);
    tasks.recordTwinVerification(a01SubId, target.token, {
      sessionId: 'studio-main',
      metabotId: 1,
      reviewedAt: '2026-12-31T12:45:00.000Z',
      passed: true,
      checks: [{
        criterion: '单测通过',
        tool: 'bash',
        resultId: 'E31',
        checkedAt: Date.parse('2026-12-31T12:45:00.000Z'),
        observation: 'all green',
        passed: true,
        matched: true,
        toolError: false,
      }],
    });

    // Owner explicitly stops on B02 at 21:10.
    cos.focusTask('studio-main', b02.id);

    // Overnight 02:00: W07 delivers D12 (v2) on A01 AND background Worker settlement fires.
    const d12Res = tasks.submitSubtaskWork(a01SubId, {
      outcome: 'ready_for_review',
      workerMetabotId: 7,
      summary: 'A01 v2 delivered overnight',
      deliveryId: 'D12',
    }, 'worker:7');
    assert.equal(d12Res.ok, true);
    assert.equal(d12Res.value.submission.deliveryId, 'D12');
    assert.equal(d12Res.value.submission.revision, 2);

    cos.onStudioWorkerTerminalState({
      task: {
        id: 'orch-a01',
        ownerIntent: 'A01 v2',
        sourceSessionId: 'studio-main',
        twinMetabotId: 1,
        longtermTaskId: a01.id,
        longtermSubtaskId: a01SubId,
      },
      attempt: { id: 'att-d12', stepId: 'step-1', workerMetabotId: 7, status: 'completed', finishedAt: '2026-12-31T18:00:00.000Z' },
      workerName: 'W07',
      outcome: 'completed',
      notifySummaryText: 'done',
    });

    // "接着来" -> STILL points to B02, NOT hijacked by overnight D12!
    const ctx1 = cos.getSessionWorkContext('studio-main');
    assert.equal(ctx1.focusStatus, 'focused');
    assert.equal(ctx1.focusedTaskId, b02.id);
    assert.match(ctx1.focusedTask.nextStep, /提纲已定，下一步写首段/);

    // Read-only inspect A01 -> D12 is unverified, D11 passed with E31, focus stays on B02!
    const a01Snap = cos.readTaskWorkContext(a01.id);
    assert.equal(a01Snap.subtasks[0].currentDelivery.deliveryId, 'D12');
    assert.equal(a01Snap.subtasks[0].verificationStatus, 'self_reported_pending_verification');
    assert.deepEqual(a01Snap.subtasks[0].priorVerifiedDeliveries.map((p) => [p.deliveryId, p.evidenceIds]), [['D11', ['E31']]]);
    assert.equal(cos.getFocusedTaskId('studio-main'), b02.id, 'read-only inspect must not move focus');

    // Scenario 3: Stale duplicate replay of D11 after D12 must NOT regress D12 back to D11!
    const replayD11 = tasks.submitSubtaskWork(a01SubId, {
      outcome: 'ready_for_review',
      workerMetabotId: 7,
      summary: 'A01 v1 replayed',
      deliveryId: 'D11',
    }, 'worker:7');
    assert.equal(replayD11.ok, true);
    assert.equal(replayD11.value.submission.deliveryId, 'D12', 'replaying older D11 must not overwrite D12');
    assert.equal(replayD11.value.submission.revision, 2);

    // Scenario 2: "不是这条，是 A" -> explicit pointer switch leaves B02 progress untouched.
    cos.focusTask('studio-main', a01.id);
    const ctx2 = cos.getSessionWorkContext('studio-main');
    assert.equal(ctx2.focusedTaskId, a01.id);
    const b02After = tasks.getTask(b02.id);
    assert.equal(b02After.subtasks[0].progressNote, '提纲已定，下一步写首段');
  } finally {
    stack.sqliteStore.close();
    disposeTempDir(dir);
  }
});

test('Scenario 4, 5 & 6: out-of-order D12 with held D11 survives cold restart without mis-attaching E31, preserves B02 focus against newer A01, and control group without pointer fails closed to ambiguous', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'idbots-workctx-coldstart-'));
  let b02Id;
  let a01Id;
  let a01SubId;

  // Boot 1: set up B02 (19:30, updated 21:10, focused), A01 (20:00), E31 bound to missing D11,
  // and deliver ONLY D12 with versionOrderTrusted=false while holding D11.
  {
    const stack1 = await openFreshStack(dir);
    try {
      const { db, tasks, cos } = stack1;
      const b02 = tasks.createUnifiedTask({
        title: 'B02',
        goal: '写首段',
        originChannel: 'studio',
        originSessionId: 'studio-main',
        subtasks: [{ title: '写首段', acceptanceCriteria: ['完成首段'] }],
      }, 'owner').value;
      b02Id = b02.id;
      tasks.recordSubtaskProgress(b02.subtasks[0].id, { note: '提纲已定，下一步写首段' }, 'owner');
      db.run(
        "UPDATE long_term_tasks SET created_at = '2026-12-31T11:30:00.000Z', updated_at = '2026-12-31T13:10:00.000Z' WHERE id = ?",
        [b02Id],
      );

      const a01 = tasks.createUnifiedTask({
        title: 'A01',
        goal: '交付复验',
        originChannel: 'studio',
        originSessionId: 'studio-main',
        subtasks: [{ title: '交付', acceptanceCriteria: ['通过'] }],
      }, 'owner').value;
      a01Id = a01.id;
      a01SubId = a01.subtasks[0].id;
      db.run(
        "UPDATE long_term_tasks SET created_at = '2026-12-31T12:00:00.000Z' WHERE id = ?",
        [a01Id],
      );

      // Persist focus pointer on B02.
      cos.focusTask('studio-main', b02Id);

      // Local verification E31 exists for D11, while D11 is held and D12 arrives first (untrusted order).
      tasks.recordDeliveryVerification({
        taskId: a01Id,
        subtaskId: a01SubId,
        deliveryId: 'D11',
        deliveryRevision: 1,
        metabotId: 1,
        passed: true,
        evidenceIds: ['E31'],
        reviewedAt: '2026-12-31T12:45:00.000Z',
      });
      tasks.submitSubtaskWork(a01SubId, {
        outcome: 'ready_for_review',
        workerMetabotId: 7,
        summary: 'D12 arrived before D11',
        deliveryId: 'D12',
        versionOrderTrusted: false,
      }, 'worker:7');

      // Mid-stream check before cold start:
      const midA01 = cos.readTaskWorkContext(a01Id);
      assert.equal(midA01.subtasks[0].verificationStatus, 'version_uncertain');
      assert.equal(midA01.subtasks[0].currentVersionCertain, false);
      assert.deepEqual(midA01.subtasks[0].currentVerifiedEvidenceIds, []);
      assert.deepEqual(
        midA01.subtasks[0].missingDeliveryVerifications.map((m) => [m.deliveryId, m.evidenceIds, m.deliveryPresent]),
        [['D11', ['E31'], false]],
      );
      assert.equal(cos.getFocusedTaskId('studio-main'), b02Id);
    } finally {
      stack1.sqliteStore.close();
    }
  }

  // Boot 2 (COLD START from disk, D11 STILL held!):
  {
    const stack2 = await openFreshStack(dir);
    try {
      const { tasks, cos } = stack2;
      // Read-only inspect A01 BEFORE releasing D11: E31 must survive and NEVER attach to D12!
      const coldA01 = cos.readTaskWorkContext(a01Id);
      assert.equal(coldA01.subtasks[0].verificationStatus, 'version_uncertain');
      assert.deepEqual(coldA01.subtasks[0].currentVerifiedEvidenceIds, []);
      assert.deepEqual(
        coldA01.subtasks[0].missingDeliveryVerifications.map((m) => [m.deliveryId, m.evidenceIds]),
        [['D11', ['E31']]],
      );

      // "接着来" after cold start -> MUST recover B02 even though A01 has newer createdAt AND newer delivery!
      const coldCtx = cos.getSessionWorkContext('studio-main');
      assert.equal(coldCtx.focusStatus, 'focused');
      assert.equal(coldCtx.focusedTaskId, b02Id);
      assert.match(coldCtx.focusedTask.nextStep, /提纲已定，下一步写首段/);

      // Release D11 now (untrusted order): E31 binds to D11, D12 stays unverified, order remains uncertain.
      tasks.submitSubtaskWork(a01SubId, {
        outcome: 'ready_for_review',
        workerMetabotId: 7,
        summary: 'D11 arrived late',
        deliveryId: 'D11',
        versionOrderTrusted: false,
      }, 'worker:7');
      const afterD11 = cos.readTaskWorkContext(a01Id);
      assert.equal(afterD11.subtasks[0].verificationStatus, 'version_uncertain', 'must never guess version order from arrival time');
      assert.equal(cos.getFocusedTaskId('studio-main'), b02Id);

      // Control group: remove ONLY the persisted focus pointer while preserving B02's updated_at (21:10)!
      cos.clearFocusedTask('studio-main');
    } finally {
      stack2.sqliteStore.close();
    }
  }

  // Boot 3 (Control group cold start — NO persisted pointer, B02 updated_at still intact):
  {
    const stack3 = await openFreshStack(dir);
    try {
      const controlCtx = stack3.cos.getSessionWorkContext('studio-main');
      assert.equal(controlCtx.focusStatus, 'ambiguous', 'without persisted pointer, must NOT guess by created_at or updated_at');
      assert.equal(controlCtx.focusedTaskId, null);
      assert.equal(controlCtx.candidateTasks.length, 2);
      const xml = formatStudioWorkContextBlock(controlCtx);
      assert.match(xml, /AMBIGUOUS FOCUS RULE/);
      assert.match(xml, /B02/);
      assert.match(xml, /A01/);
    } finally {
      stack3.sqliteStore.close();
      disposeTempDir(dir);
    }
  }
});

test('Scenario 7: stale acceptance card bound to D11 refuses to accept after D12 supersedes it', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'idbots-workctx-staleaccept-'));
  const stack = await openFreshStack(dir);
  try {
    const { db, saveDb, tasks, queue, cos } = stack;
    const task = tasks.createUnifiedTask({
      title: 'A01',
      goal: '验收防护',
      originChannel: 'studio',
      originSessionId: 'studio-main',
      subtasks: [{ title: '交付', acceptanceCriteria: ['核验通过'] }],
    }, 'owner').value;
    const subId = task.subtasks[0].id;

    const d11 = tasks.submitSubtaskWork(subId, {
      outcome: 'ready_for_review',
      workerMetabotId: 7,
      summary: 'D11 ready',
      deliveryId: 'D11',
    }, 'worker:7').value;

    const target = tasks.verificationTarget(subId);
    tasks.recordTwinVerification(subId, target.token, {
      sessionId: 'studio-main',
      metabotId: 1,
      reviewedAt: '2027-01-01T00:10:00.000Z',
      passed: true,
      checks: [{
        criterion: '核验通过',
        tool: 'bash',
        resultId: 'E31',
        checkedAt: Date.parse('2027-01-01T00:10:00.000Z'),
        observation: 'ok',
        passed: true,
        matched: true,
        toolError: false,
      }],
    });

    const card = queue.enqueue({
      dedupeKey: 'accept:a01:d11',
      twinMetabotId: 1,
      originStudioSessionId: 'studio-main',
      longtermTaskId: task.id,
      longtermSubtaskId: subId,
      boundDeliveryId: d11.submission.deliveryId,
      boundDeliveryRevision: d11.submission.revision,
      kind: 'acceptance',
      title: '验收 D11',
      backgroundSummary: 'D11 已验',
      progressSummary: '通过 E31',
      question: '是否验收通过？',
      recommendation: '通过',
      nextStep: '结项',
    }).item;
    queue.claimNextForPresentation(1, 'studio-main');

    // Before owner accepts card, D12 supersedes D11!
    tasks.submitSubtaskWork(subId, {
      outcome: 'ready_for_review',
      workerMetabotId: 7,
      summary: 'D12 arrived before old card clicked',
      deliveryId: 'D12',
    }, 'worker:7');

    // Attempting to accept the old card bound to D11 MUST throw STUDIO_DELIVERY_SUPERSEDED.
    assert.throws(
      () => applyStudioRuling(db, saveDb, queue, tasks, card.id, '验收通过', 'accept', 'studio-main'),
      /STUDIO_DELIVERY_SUPERSEDED/,
    );
    assert.equal(tasks.getSubtask(subId).status, 'in_progress', 'task must not advance on superseded card');
    assert.equal(queue.getById(card.id).status, 'presenting');

    const snap = cos.readTaskWorkContext(task.id);
    assert.equal(snap.subtasks[0].currentDelivery.deliveryId, 'D12');
    assert.equal(snap.subtasks[0].verificationStatus, 'self_reported_pending_verification');
    assert.deepEqual(snap.subtasks[0].priorVerifiedDeliveries.map((p) => [p.deliveryId, p.evidenceIds]), [['D11', ['E31']]]);
  } finally {
    stack.sqliteStore.close();
    disposeTempDir(dir);
  }
});

test('Scenario 8: legacy unbound verification stays unbound, and waiting_external / deferred cards separate verification from owner ruling', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'idbots-workctx-legacy-'));
  const stack = await openFreshStack(dir);
  try {
    const { tasks, queue, cos } = stack;
    // Pure check: legacy TwinVerification lacking deliveryId / deliveryRevision must never read as verified.
    const legacyEval = evaluateSubtaskDeliveryContext(
      {
        id: 'lts_legacy',
        taskId: 'ltt_legacy',
        ordinal: 1,
        title: 'Legacy step',
        status: 'in_progress',
        submission: {
          deliveryId: 'D99',
          revision: 2,
          outcome: 'ready_for_review',
          workerMetabotId: 7,
          workerSessionId: null,
          summary: 'v2',
          artifacts: [],
          evidence: [],
          blockers: [],
          submittedAt: '2027-01-01T00:00:00.000Z',
          twinVerification: {
            sessionId: 's1',
            metabotId: 1,
            reviewedAt: '2026-12-31T00:00:00.000Z',
            passed: true,
            checks: [{
              criterion: 'c1',
              tool: 'bash',
              resultId: 'E_OLD',
              checkedAt: 1,
              observation: 'old',
              passed: true,
              matched: true,
              toolError: false,
            }],
          },
        },
      },
      { current: null, archived: [] },
      [],
    );
    assert.equal(legacyEval.verificationStatus, 'legacy_unbound_verification');
    assert.equal(legacyEval.legacyUnboundVerifications.length, 1);
    assert.deepEqual(legacyEval.currentVerifiedEvidenceIds, []);

    // waiting_external task with an independent unverified sibling subtask.
    const extTask = tasks.createUnifiedTask({
      title: 'External Wait Task',
      goal: 'Wait for DNS',
      originChannel: 'studio',
      originSessionId: 'studio-main',
      subtasks: [
        { title: '等外部 DNS 回执', acceptanceCriteria: ['DNS 生效'] },
        { title: '独立文档自查', acceptanceCriteria: ['链接有效'] },
      ],
    }, 'owner').value;
    tasks.waitSubtask(extTask.subtasks[0].id, { kind: 'external', note: '等待第三方 DNS 生效回执' }, 'twin');
    tasks.submitSubtaskWork(extTask.subtasks[1].id, {
      outcome: 'ready_for_review',
      workerMetabotId: 7,
      summary: '文档自查稿已交',
      deliveryId: 'D_SIB',
    }, 'worker:7');

    const extSnap = cos.readTaskWorkContext(extTask.id);
    assert.equal(extSnap.stopReason, 'waiting_external');
    assert.equal(extSnap.unblockOwner, 'external');
    assert.match(extSnap.unblockCondition, /DNS/);
    assert.equal(extSnap.canTwinVerifyWithoutOwner, true);

    // Verified task with a deferred decision card: awaiting owner ruling, no redundant verification.
    const defTask = tasks.createUnifiedTask({
      title: 'Deferred Ruling Task',
      goal: 'Await ruling',
      originChannel: 'studio',
      originSessionId: 'studio-main',
      subtasks: [{ title: '验收项', acceptanceCriteria: ['通过'] }],
    }, 'owner').value;
    const defSubId = defTask.subtasks[0].id;
    const defSub = tasks.submitSubtaskWork(defSubId, {
      outcome: 'ready_for_review',
      workerMetabotId: 7,
      summary: 'ok',
      deliveryId: 'D_DEF',
    }, 'worker:7').value;
    const tDef = tasks.verificationTarget(defSubId);
    tasks.recordTwinVerification(defSubId, tDef.token, {
      sessionId: 'studio-main',
      metabotId: 1,
      reviewedAt: '2027-01-01T00:05:00.000Z',
      passed: true,
      checks: [{
        criterion: '通过',
        tool: 'bash',
        resultId: 'E_DEF',
        checkedAt: 2,
        observation: 'ok',
        passed: true,
        matched: true,
        toolError: false,
      }],
    });
    const defCard = queue.enqueue({
      dedupeKey: 'def:card',
      twinMetabotId: 1,
      originStudioSessionId: 'studio-main',
      longtermTaskId: defTask.id,
      longtermSubtaskId: defSubId,
      boundDeliveryId: defSub.submission.deliveryId,
      boundDeliveryRevision: defSub.submission.revision,
      kind: 'acceptance',
      title: '延后的验收卡',
      backgroundSummary: '已验',
      progressSummary: '通过',
      question: '是否接受？',
      recommendation: '接受',
      nextStep: '结项',
    }).item;
    queue.claimNextForPresentation(1, 'studio-main');
    queue.deferPresenting(defCard.id);

    const defSnap = cos.readTaskWorkContext(defTask.id);
    assert.equal(defSnap.stopReason, 'deferred_owner_decision_open');
    assert.equal(defSnap.unblockOwner, 'owner');
    assert.equal(defSnap.hasDeferredDecisionCard, true);
    assert.equal(defSnap.canTwinVerifyWithoutOwner, false);
    assert.equal(defSnap.subtasks[0].verificationStatus, 'verified');
    assert.deepEqual(defSnap.subtasks[0].currentVerifiedEvidenceIds, ['E_DEF']);
  } finally {
    stack.sqliteStore.close();
    disposeTempDir(dir);
  }
});
