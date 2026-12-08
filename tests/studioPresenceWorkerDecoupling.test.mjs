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

const { SqliteStore } = require('../dist-electron/main/sqliteStore.js');
const { CoworkStore } = require('../dist-electron/main/coworkStore.js');
const { StudioDecisionQueueStore } = require('../dist-electron/main/studioDecisionQueueStore.js');
const { ProactiveFollowUpStore } = require('../dist-electron/main/proactiveFollowUpStore.js');
const { StudioChiefOfStaffService } = require('../dist-electron/main/services/studioChiefOfStaffService.js');
const {
  DEFAULT_SHAPING_HOLD_TTL_MS,
  DEFAULT_DEFINING_DRAFT_HOLD_TTL_MS,
} = require('../dist-electron/main/services/studioPresenceState.js');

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

async function createHarness() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'idbots-studio-presence-p0b-'));
  const sqliteStore = await SqliteStore.create(dir);
  const db = sqliteStore.getDatabase();
  const saveDb = sqliteStore.getSaveFunction();
  const coworkStore = new CoworkStore(db, saveDb);
  const decisionStore = new StudioDecisionQueueStore(db, saveDb);
  const followUpStore = new ProactiveFollowUpStore(db, saveDb);
  return { dir, sqliteStore, coworkStore, decisionStore, followUpStore };
}

test('background Worker execution never mutes foreground Studio idle presence or urgent/due proactive briefings', async () => {
  const { dir, sqliteStore, coworkStore, decisionStore, followUpStore } = await createHarness();
  try {
    let clockMs = 1_000_000;
    const twinId = 1;
    const studioSession = coworkStore.createSession(
      '工作室',
      dir,
      '',
      'local',
      [],
      twinId,
      'browser',
      null,
      null,
      null,
      undefined,
      null,
      null,
      null,
      null,
      null,
      null,
      true,
    );
    // Simulate a prior owner+assistant exchange that ended 30 seconds ago
    coworkStore.addMessage(studioSession.id, {
      type: 'user',
      content: '帮我让阿力去跑深度报告',
      metadata: {},
    });
    coworkStore.addMessage(studioSession.id, {
      type: 'assistant',
      content: '好嘞，已经交代阿力在后台跑深度报告了。',
      metadata: {},
    });

    let openDelegations = [
      {
        attemptId: 'att-worker-running-1',
        workerMetabotId: 2,
        workerName: '阿力',
        taskTitle: '深度行业报告',
        startedAtMs: clockMs - 4 * 60_000, // 4 minutes in-flight (eligible for wait reassurance!)
      },
    ];
    let ownerTurnActive = false;
    const startedBriefings = [];

    const chief = new StudioChiefOfStaffService({
      decisionQueueStore: () => decisionStore,
      followUpStore: () => followUpStore,
      coworkStore: () => coworkStore,
      coworkRunner: () => ({
        isSessionActive: (sid) => sid === studioSession.id && ownerTurnActive,
        startSession: async (sid, prompt, opts) => {
          startedBriefings.push({ sid, prompt, opts });
          coworkStore.addMessage(sid, {
            type: 'assistant',
            content: `【主动汇报】${prompt.slice(0, 60)}`,
            metadata: { studioProactiveBriefing: true },
          });
        },
        continueSession: async (sid, prompt, opts) => {
          startedBriefings.push({ sid, prompt, opts });
          coworkStore.addMessage(sid, {
            type: 'assistant',
            content: `【主动汇报】${prompt.slice(0, 60)}`,
            metadata: { studioProactiveBriefing: true },
          });
        },
      }),
      resolveTwinMetabotId: () => twinId,
      resolveTwinWorkspace: () => dir,
      getPreferredStudioSessionId: () => studioSession.id,
      listOpenSiblingDelegations: () => openDelegations,
      idleDebounceMs: 8_000,
      now: () => clockMs,
    });

    // 1. Even with a background Worker running for 4 minutes, foreground Studio presence MUST be `idle`
    // while still reporting `backgroundWorkerActive: true` for telemetry/HUDs.
    const snapIdle = chief.getPresenceSnapshot(clockMs);
    assert.equal(snapIdle.mode, 'idle');
    assert.equal(snapIdle.backgroundWorkerActive, true);
    assert.equal(snapIdle.backgroundWorkerCount, 1);

    // 2. While an actual foreground owner turn streams, `mode` MUST still be `shaping` (no rude interruption).
    ownerTurnActive = true;
    const snapOwnerTurn = chief.getPresenceSnapshot(clockMs);
    assert.equal(snapOwnerTurn.mode, 'shaping');
    ownerTurnActive = false;

    // 3. Enqueue an urgent `light_decision` follow-up while Worker is STILL running (and eligible for wait reassurance!).
    // `runHeartbeatTick` must deliver the real `light_decision` briefing FIRST instead of being muted OR preempted by wait reassurance!
    const enq = followUpStore.enqueue({
      canonicalKey: 'a2a_session:ext-peer-1',
      twinMetabotId: twinId,
      tier: 'light_decision',
      sourceDomain: 'a2a_chat',
      localMetabotId: 3,
      localMetabotName: '小桃',
      peerGlobalMetaId: 'idq1externalpeer',
      peerName: 'ExternalPartner',
      sourceSessionId: 'sess-a2a-ext-1',
      title: '外部伙伴询问定制合作报价',
      summary: 'ExternalPartner 询问咱们定制报告服务的报价区间。',
      question: '要不要给对方报标准区间（50-100 SPACE）？',
      sourceMarker: 'pin-ext-1',
    }, { nowMs: clockMs });

    const tick1 = await chief.runHeartbeatTick();
    assert.equal(tick1.presentedFollowUpId, enq.item.id);
    assert.equal(tick1.reassuranceMessageId, undefined);
    assert.equal(startedBriefings.length, 1);

    // 4. While `light_decision` is `presenting` (`mode === 'briefing'`), subsequent heartbeat ticks MUST NOT
    // emit synthetic background-Worker waiting reassurance bubbles on top of the unanswered owner question!
    clockMs += 5 * 60_000;
    const snapBriefing = chief.getPresenceSnapshot(clockMs);
    assert.equal(snapBriefing.mode, 'briefing');
    const tickWhilePresenting = await chief.runHeartbeatTick();
    assert.equal(tickWhilePresenting.reassuranceMessageId, undefined);

    // 5. Resolve the follow-up; enqueue a due `inform` follow-up AND a parallel task's `StudioDecisionQueue` item
    // while the first Worker is still running in the background -> `StudioDecisionQueue` delivers immediately,
    // and once resolved, due `inform` also delivers while Worker is still running!
    followUpStore.resolve(enq.item.id, 'steered_a2a', { nowMs: clockMs });
    clockMs += 10_000;

    const decisionItem = decisionStore.enqueue({
      dedupeKey: 'parallel_task:checkpoint_1',
      twinMetabotId: twinId,
      originStudioSessionId: studioSession.id,
      kind: 'decision',
      priority: 20,
      title: '并行任务 B 需要确认部署环境',
      backgroundSummary: '小昆已完成构建，询问先发 staging 还是直接上 prod。',
      progressSummary: '构建产物已就绪',
      question: '先发 staging 还是直接 prod？',
      recommendation: '先发 staging',
      nextStep: '部署并验证',
    }).item;

    followUpStore.enqueue({
      canonicalKey: 'commerce:order-fill-1',
      twinMetabotId: twinId,
      tier: 'inform',
      informOutcome: 'handled',
      sourceDomain: 'commerce',
      title: '被动售出一笔 Token 订单',
      summary: '小金库的挂单刚刚成交 120 SPACE。',
      sourceMarker: 'tx-fill-1',
    }, { nowMs: clockMs });

    const tickDecision = await chief.runHeartbeatTick();
    assert.equal(tickDecision.presentedItemId, decisionItem.id);
    assert.equal(startedBriefings.length, 2);

    decisionStore.resolve(decisionItem.id, '先发 staging', clockMs);
    clockMs += 10_000;

    const tickInform = await chief.runHeartbeatTick();
    assert.ok(tickInform.presentedFollowUpId);
    assert.equal(startedBriefings.length, 3);
    assert.equal(openDelegations.length, 1, 'Worker #1 remained running throughout all briefings');
  } finally {
    disposeTempStore(sqliteStore, dir);
  }
});

test('explicit shaping hold defaults to 5m TTL and clears immediately when a task is focused/dispatched', async () => {
  assert.equal(DEFAULT_SHAPING_HOLD_TTL_MS, 5 * 60_000);
  assert.equal(DEFAULT_DEFINING_DRAFT_HOLD_TTL_MS, 5 * 60_000);

  const { dir, sqliteStore, coworkStore, decisionStore, followUpStore } = await createHarness();
  try {
    let clockMs = 500_000;
    const twinId = 1;
    const studioSession = coworkStore.createSession(
      '工作室',
      dir,
      '',
      'local',
      [],
      twinId,
      'browser',
      null,
      null,
      null,
      undefined,
      null,
      null,
      null,
      null,
      null,
      null,
      true,
    );
    const chief = new StudioChiefOfStaffService({
      decisionQueueStore: () => decisionStore,
      followUpStore: () => followUpStore,
      coworkStore: () => coworkStore,
      coworkRunner: () => ({ isSessionActive: () => false }),
      resolveTwinMetabotId: () => twinId,
      resolveTwinWorkspace: () => dir,
      getPreferredStudioSessionId: () => studioSession.id,
      now: () => clockMs,
    });

    chief.presenceTracker.markShapingHold(studioSession.id, 'clarifying scope', clockMs);
    assert.equal(chief.getPresenceSnapshot(clockMs).mode, 'shaping');

    // Focusing/activating a task immediately clears the shaping hold without waiting 5 minutes
    chief.focusTask(studioSession.id, 'ltt_quick_1');
    assert.equal(chief.getPresenceSnapshot(clockMs).mode, 'idle');

    // And an un-cleared shaping hold expires automatically after 5 minutes (not 20 minutes)
    chief.presenceTracker.markShapingHold(studioSession.id, 'abandoned question', clockMs);
    assert.equal(chief.getPresenceSnapshot(clockMs + 4 * 60_000).mode, 'shaping');
    assert.equal(chief.getPresenceSnapshot(clockMs + 5 * 60_000 + 1).mode, 'idle');
  } finally {
    disposeTempStore(sqliteStore, dir);
  }
});
