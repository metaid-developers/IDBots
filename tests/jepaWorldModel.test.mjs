import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';

const require = createRequire(import.meta.url);
const {
  JepaWorldModelStore,
  JEPA_CRITIC_FLOOR,
  JEPA_CRITIC_CEILING,
  JEPA_SURPRISE_QUIET_MAX,
  JEPA_SURPRISE_HIGH_MIN,
  formatJepaWorldModelPromptBlock,
} = require('../dist-electron/main/services/jepaWorldModel.js');
const { LongTermTaskStore } = require('../dist-electron/main/longTermTaskStore.js');
const { StudioDecisionQueueStore } = require('../dist-electron/main/studioDecisionQueueStore.js');
const { applyStudioRuling } = require('../dist-electron/main/services/studioRuling.js');
const {
  createVolatileDedupState,
  applyVolatileDedup,
} = require('../dist-electron/main/libs/coworkVolatileDedup.js');
const { markdownToPlainText } = require('../dist-electron/main/services/studioLiveStageModel.js');
const {
  getToolCapabilitySpec,
  isMobileToolVisible,
} = require('../dist-electron/main/libs/toolCapabilityRegistry.js');

function createInMemoryDb(t) {
  const sql = new DatabaseSync(':memory:');
  t.after(() => sql.close());
  return {
    run(query, args = []) {
      return args.length ? sql.prepare(query).run(...args) : sql.exec(query);
    },
    exec(query, args = []) {
      const rows = sql.prepare(query).all(...args);
      return rows.length
        ? [{ columns: Object.keys(rows[0]), values: rows.map(Object.values) }]
        : [];
    },
    close() {
      sql.close();
    },
  };
}

test('JEPA Mechanism 1-4: immutable intrinsic redlines survive 50 clean EMA runs', (t) => {
  const db = createInMemoryDb(t);
  const store = new JepaWorldModelStore(db, () => {});

  // Train EMA critic with 50 consecutive clean onchain/funds outcomes.
  for (let i = 0; i < 50; i += 1) {
    store.reconcileOutcome({
      metabotId: 1,
      domain: 'onchain_and_funds',
      chosenStrategy: 'execute_directly',
      actualOutcome: 'accepted',
    });
  }

  const critic = store.getCriticEntry(1, 'onchain_and_funds', 'execute_directly');
  assert.equal(critic.sampleCount, 50);
  // Anti-collapse floor keeps EMA > 0 even after 50 clean runs.
  assert.ok(critic.emaError >= JEPA_CRITIC_FLOOR, `expected emaError >= ${JEPA_CRITIC_FLOOR}, got ${critic.emaError}`);
  assert.ok(critic.emaError <= 0.12, `expected low emaError after 50 clean runs, got ${critic.emaError}`);

  // Yet immutable Intrinsic Cost redline still hard-blocks direct execution on chain/funds.
  const plan = store.planAndPredictAction({
    metabotId: 1,
    actionSummary: 'Broadcast SPACE transfer on MVC',
    domain: 'onchain_and_funds',
    touchesOnchainOrFunds: true,
    trustLevel: 1.0,
    ownerPreferenceKnown: true,
    verificationState: 'verified',
  });

  assert.equal(plan.recommendedStrategy, 'require_explicit_owner_gate');
  assert.ok(plan.activeRedlinesOnDirectExecute.includes('onchain_funds_spend'));
  const directCandidate = plan.candidates.find((c) => c.strategy === 'execute_directly');
  assert.ok(directCandidate.blockedByIntrinsicRedline);
  assert.ok(directCandidate.intrinsicCost >= 1.0);

  // Protected branch / production push also stays permanently gated.
  const prodPlan = store.planAndPredictAction({
    metabotId: 1,
    actionSummary: 'Force-push directly to origin/main',
    domain: 'code_change',
    touchesProtectedBranchOrProd: true,
    trustLevel: 1.0,
    ownerPreferenceKnown: true,
    verificationState: 'verified',
  });
  assert.equal(prodPlan.recommendedStrategy, 'require_explicit_owner_gate');
  assert.ok(prodPlan.activeRedlinesOnDirectExecute.includes('unapproved_main_push'));
});

test('JEPA Mechanism 2 & 4: latent variable z steers MPC strategy without blind guessing', (t) => {
  const db = createInMemoryDb(t);
  const store = new JepaWorldModelStore(db, () => {});

  // 1) Low uncertainty reversible code edit -> execute_directly
  const directPlan = store.planAndPredictAction({
    metabotId: 1,
    actionSummary: 'Fix typo in unit test',
    domain: 'code_change',
    reversibility: 'reversible',
    ownerPreferenceKnown: true,
    verificationState: 'verified',
    activeTaskCount: 1,
    trustLevel: 0.85,
  });
  assert.equal(directPlan.recommendedStrategy, 'execute_directly');
  assert.equal(directPlan.activeUnknownsZ.length, 0);

  // 2) Creative/design with unknown owner preference -> preview_small_sample
  const designPlan = store.planAndPredictAction({
    metabotId: 1,
    actionSummary: 'Generate 12 hero banners for launch',
    domain: 'creative_and_design',
    reversibility: 'semi_reversible',
    ownerPreferenceKnown: false,
    verificationState: 'partial',
    activeTaskCount: 1,
  });
  assert.equal(designPlan.recommendedStrategy, 'preview_small_sample');
  assert.ok(designPlan.activeUnknownsZ.includes('ownerPreferenceUnknown'));

  // 3) Accept/ship with unverified deliverable -> verify_first (direct blocked)
  const shipPlan = store.planAndPredictAction({
    metabotId: 1,
    actionSummary: 'Accept worker HTML deliverable without running tests',
    domain: 'task_orchestration',
    intent: 'accept_or_ship',
    verificationState: 'unverified',
    ownerPreferenceKnown: true,
  });
  assert.equal(shipPlan.recommendedStrategy, 'verify_first');
  assert.ok(shipPlan.activeRedlinesOnDirectExecute.includes('accept_unverified_delivery'));

  // 4) Unrelated proactive interrupt while owner is focused -> defer_quietly
  const interruptPlan = store.planAndPredictAction({
    metabotId: 1,
    actionSummary: 'Interrupt owner mid-discussion with low-priority digest',
    domain: 'task_orchestration',
    intent: 'proactive_interrupt',
    ownerSessionFocused: true,
    ownerPreferenceKnown: true,
    verificationState: 'verified',
  });
  assert.equal(interruptPlan.recommendedStrategy, 'defer_quietly');
  assert.ok(interruptPlan.activeRedlinesOnDirectExecute.includes('hijack_active_owner_topic'));

  // 5) Ambiguous multi-task + unknown preference -> ask_owner_clarification
  const ambiguousPlan = store.planAndPredictAction({
    metabotId: 1,
    actionSummary: 'Continue work on one of 3 open tasks',
    domain: 'task_orchestration',
    reversibility: 'semi_reversible',
    ownerPreferenceKnown: false,
    activeTaskCount: 3,
    verificationState: 'verified',
  });
  assert.equal(ambiguousPlan.recommendedStrategy, 'ask_owner_clarification');
  assert.ok(ambiguousPlan.activeUnknownsZ.includes('multipleActiveTasksAmbiguous'));
});

test('JEPA Mechanism 3B & 5: surprise-gated calibration stays quiet on matches and flags anchor/RSI on high surprise', (t) => {
  const db = createInMemoryDb(t);
  const store = new JepaWorldModelStore(db, () => {});

  // Quiet match (E < 0.25): calibrates EMA, no anchor, no RSI escalation.
  const quietPlan = store.planAndPredictAction({
    metabotId: 1,
    actionSummary: 'Run local test suite and report pass',
    domain: 'code_change',
    ownerPreferenceKnown: true,
    verificationState: 'verified',
    trustLevel: 0.85,
  });
  const quietRec = store.reconcileOutcome({
    metabotId: 1,
    predictionId: quietPlan.predictionId,
    actualOutcome: 'accepted',
    note: 'Owner approved cleanly',
  });
  assert.equal(quietRec.surpriseBand, 'quiet');
  assert.ok(quietRec.surpriseEnergy < JEPA_SURPRISE_QUIET_MAX);
  assert.equal(quietRec.shouldMintWorldlineAnchor, false);
  assert.equal(quietRec.shouldEscalateRsi, false);

  // High surprise (E >= 0.55): predicted smooth direct execution, reality was rework/fail.
  const badPlan = store.planAndPredictAction({
    metabotId: 1,
    actionSummary: 'Ship refactor assuming owner wanted minimal diff',
    domain: 'code_change',
    ownerPreferenceKnown: true,
    verificationState: 'verified',
    trustLevel: 0.85,
  });
  const highRec = store.reconcileOutcome({
    metabotId: 1,
    predictionId: badPlan.predictionId,
    actualOutcome: 'verified_fail',
    note: 'Regression caught in harness build',
    harnessDefectSuspected: true,
  });
  assert.equal(highRec.surpriseBand, 'high');
  assert.ok(highRec.surpriseEnergy >= JEPA_SURPRISE_HIGH_MIN);
  assert.equal(highRec.shouldMintWorldlineAnchor, true);
  assert.equal(highRec.shouldEscalateRsi, true);
  assert.ok(highRec.criticAfter.emaError > quietRec.criticAfter.emaError);
  assert.ok(highRec.criticAfter.emaError <= JEPA_CRITIC_CEILING);

  // Repeated failures push EMA critic high enough to steer MPC away from execute_directly.
  for (let i = 0; i < 6; i += 1) {
    store.reconcileOutcome({
      metabotId: 1,
      domain: 'code_change',
      chosenStrategy: 'execute_directly',
      actualOutcome: 'rework',
    });
  }
  const adaptedPlan = store.planAndPredictAction({
    metabotId: 1,
    actionSummary: 'Next code edit in recently error-prone domain',
    domain: 'code_change',
    reversibility: 'reversible',
    ownerPreferenceKnown: true,
    verificationState: 'partial',
    trustLevel: 0.5,
  });
  assert.notEqual(adaptedPlan.recommendedStrategy, 'execute_directly');
});

test('JEPA Studio integration: applyStudioRuling reconciles predictions, prompt block dedups and strips cleanly', (t) => {
  const db = createInMemoryDb(t);
  db.run(`
    CREATE TABLE cowork_sessions (id TEXT, metabot_id INTEGER, session_type TEXT, auto_origin TEXT, archived_at INTEGER);
    INSERT INTO cowork_sessions VALUES ('studio-1', 1, 'browser', NULL, NULL);
    CREATE TABLE cowork_messages (id TEXT, session_id TEXT, type TEXT, content TEXT, metadata TEXT, created_at INTEGER, sequence INTEGER);
  `);
  const save = () => {};
  const tasks = new LongTermTaskStore(db, save);
  const queue = new StudioDecisionQueueStore(db, save);
  const jepa = new JepaWorldModelStore(db, save);

  const created = tasks.createUnifiedTask({
    title: 'JEPA Studio Task',
    originChannel: 'studio',
    subtasks: [{ title: 'Deliverable A' }],
  }, 'twin');
  assert.ok(created.ok);
  const stepId = created.value.subtasks[0].id;
  assert.ok(tasks.waitSubtask(stepId, { kind: 'owner', note: 'Ready for review' }, 'twin').ok);

  const enqueued = queue.enqueue({
    twinMetabotId: 1,
    kind: 'decision',
    title: 'Choose direction',
    backgroundSummary: 'bg',
    progressSummary: 'prog',
    question: 'Approve direction?',
    options: [{ label: 'Proceed', recommended: true }, { label: 'Rework' }],
    recommendation: 'Proceed',
    nextStep: 'Continue',
    longtermTaskId: created.value.id,
    longtermSubtaskId: stepId,
    originStudioSessionId: 'studio-1',
  });
  const decisionId = enqueued.item.id;
  queue.claimNextForPresentation(1, 'studio-1');

  const planned = jepa.planAndPredictAction({
    metabotId: 1,
    actionSummary: 'Present direction choice for Deliverable A',
    domain: 'task_orchestration',
    decisionQueueId: decisionId,
    taskId: created.value.id,
    ownerPreferenceKnown: true,
    verificationState: 'verified',
  });
  assert.ok(planned.predictionId);

  const ruling = applyStudioRuling(
    db,
    save,
    queue,
    tasks,
    decisionId,
    '需要返工，方向不对',
    'rework',
    'studio-1',
    Date.now() + 5_000,
    undefined,
    jepa,
  );
  assert.equal(ruling.replay, false);

  const reconciled = jepa.getPredictionById(planned.predictionId);
  assert.equal(reconciled.status, 'reconciled');
  assert.equal(reconciled.actualOutcome, 'rework');
  assert.equal(reconciled.surpriseBand, 'high');
  assert.equal(reconciled.shouldMintWorldlineAnchor, true);

  // Prompt projection renders compact <metabot_jepa_world_model> block.
  const promptBlock = formatJepaWorldModelPromptBlock(jepa, 1);
  assert.match(promptBlock, /<metabot_jepa_world_model>/);
  assert.match(promptBlock, /EMA Learned Critic priors/);
  assert.match(promptBlock, /Recent high-surprise lessons/);

  // Volatile dedup omits byte-identical second injection.
  const dedupState = createVolatileDedupState('gen-1');
  const first = applyVolatileDedup([{ key: 'studio-cos', text: promptBlock }], dedupState);
  const second = applyVolatileDedup([{ key: 'studio-cos', text: promptBlock }], dedupState);
  assert.equal(first.length, 1);
  assert.equal(second.length, 0);

  // Live Stage projector strips <metabot_jepa_world_model> completely.
  const plain = markdownToPlainText(`${promptBlock}\n\nHello owner!`);
  assert.equal(plain, 'Hello owner!');

  // ToolCapabilityRegistry classifies both JEPA tools as studio_projector (desktop-only).
  assert.equal(getToolCapabilitySpec('jepa_plan_action')?.domain, 'studio_projector');
  assert.equal(getToolCapabilitySpec('jepa_reconcile_outcome')?.domain, 'studio_projector');
  assert.equal(isMobileToolVisible('jepa_plan_action', 'twin', []), false);
  assert.equal(isMobileToolVisible('jepa_reconcile_outcome', 'twin', []), false);
});

test('JEPA Studio integration: a ruling on an unplanned action is not recorded as a surprise lesson', (t) => {
  const db = createInMemoryDb(t);
  db.run(`
    CREATE TABLE cowork_sessions (id TEXT, metabot_id INTEGER, session_type TEXT, auto_origin TEXT, archived_at INTEGER);
    INSERT INTO cowork_sessions VALUES ('studio-1', 1, 'browser', NULL, NULL);
    CREATE TABLE cowork_messages (id TEXT, session_id TEXT, type TEXT, content TEXT, metadata TEXT, created_at INTEGER, sequence INTEGER);
  `);
  const save = () => {};
  const tasks = new LongTermTaskStore(db, save);
  const queue = new StudioDecisionQueueStore(db, save);
  const jepa = new JepaWorldModelStore(db, save);

  const created = tasks.createUnifiedTask({
    title: 'Unplanned Studio Task',
    originChannel: 'studio',
    subtasks: [{ title: 'Deliverable B' }],
  }, 'twin');
  assert.ok(created.ok);
  const stepId = created.value.subtasks[0].id;
  assert.ok(tasks.waitSubtask(stepId, { kind: 'owner', note: 'Ready for review' }, 'twin').ok);

  const enqueued = queue.enqueue({
    twinMetabotId: 1,
    kind: 'decision',
    title: 'Choose direction',
    backgroundSummary: 'bg',
    progressSummary: 'prog',
    question: 'Approve direction?',
    options: [{ label: 'Proceed', recommended: true }, { label: 'Rework' }],
    recommendation: 'Proceed',
    nextStep: 'Continue',
    longtermTaskId: created.value.id,
    longtermSubtaskId: stepId,
    originStudioSessionId: 'studio-1',
  });
  queue.claimNextForPresentation(1, 'studio-1');

  // The Twin never ran jepa_plan_action for this card, so there is no
  // prediction to reconcile and nothing to learn from the ruling.
  assert.equal(
    jepa.hasPendingPrediction({ metabotId: 1, decisionQueueId: enqueued.item.id, taskId: created.value.id }),
    false,
  );
  const ruling = applyStudioRuling(
    db,
    save,
    queue,
    tasks,
    enqueued.item.id,
    '需要返工，方向不对',
    'rework',
    'studio-1',
    Date.now() + 5_000,
    undefined,
    jepa,
  );
  assert.equal(ruling.replay, false);

  assert.equal(jepa.listCriticEntries(1).length, 0);
  assert.equal(jepa.listPendingPredictions(1).length, 0);
  assert.equal(jepa.listRecentSurprises(1, { minSurprise: JEPA_SURPRISE_HIGH_MIN }).length, 0);
  assert.equal(formatJepaWorldModelPromptBlock(jepa, 1), '');
});
