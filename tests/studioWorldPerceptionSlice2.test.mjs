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
const { ProactiveWorldPerceptionService } = require('../dist-electron/main/services/proactiveWorldPerceptionService.js');
const { classifyA2ATurnFollowUp } = require('../dist-electron/main/cerebellum/a2aFollowUpTriage.js');
const {
  StudioChiefOfStaffService,
  buildProactiveFollowUpBriefingPrompt,
} = require('../dist-electron/main/services/studioChiefOfStaffService.js');
const { MetawebStudyJobStore } = require('../dist-electron/main/metawebStudyJobStore.js');
const { MetawebStudyService } = require('../dist-electron/main/services/metawebStudyService.js');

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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'idbots-world-perception-p0b-'));
  const sqliteStore = await SqliteStore.create(dir);
  const db = sqliteStore.getDatabase();
  const saveDb = sqliteStore.getSaveFunction();
  const coworkStore = new CoworkStore(db, saveDb);
  const decisionStore = new StudioDecisionQueueStore(db, saveDb);
  const followUpStore = new ProactiveFollowUpStore(db, saveDb);
  return { dir, sqliteStore, db, saveDb, coworkStore, decisionStore, followUpStore };
}

test('ScheduledTask world perception: silent on routine [FOLLOW_UP: none], escalates [FOLLOW_UP: owner] and auto-disabled tasks, rate-limits flapping errors, and deduplicates Twin-origin one-shot reports', async () => {
  const { dir, sqliteStore, coworkStore, followUpStore } = await createHarness();
  try {
    let clockMs = 10_000_000;
    const twinId = 1;
    const studioSessionId = 'studio-twin-main';
    const wp = new ProactiveWorldPerceptionService({
      followUpStore: () => followUpStore,
      resolveTwinMetabotId: () => twinId,
      getSession: () => null,
      isTwinFrontOfficeSession: (sid) => sid === studioSessionId,
      getMetabotName: (id) => (id === 1 ? 'AI_Sunny' : id === 2 ? '哨兵阿力' : null),
      now: () => clockMs,
    });

    // 1. Healthy recurring patrol with [FOLLOW_UP: none] -> 100% silent
    const silentRes = wp.observeScheduledRun({
      task: {
        id: 'sched-patrol-1',
        name: '链上节点健康巡检',
        enabled: true,
        schedule: { type: 'interval' },
        metabotId: 2,
      },
      run: {
        id: 'run-1',
        taskId: 'sched-patrol-1',
        sessionId: 'sess-cron-1',
        status: 'completed',
      },
      finalAssistantText: '所有节点响应正常，无需处理。\n[FOLLOW_UP: none]',
    });
    assert.equal(silentRes, null);
    assert.equal(followUpStore.listOpen(twinId).length, 0);

    // 2. Recurring patrol with [FOLLOW_UP: owner — ...] -> light_decision with extracted question & non-A2A prompt wording
    const ownerRes = wp.observeScheduledRun({
      task: {
        id: 'sched-patrol-1',
        name: '链上节点健康巡检',
        enabled: true,
        schedule: { type: 'interval' },
        metabotId: 2,
      },
      run: {
        id: 'run-2',
        taskId: 'sched-patrol-1',
        sessionId: 'sess-cron-1',
        status: 'completed',
      },
      finalAssistantText: '主索引节点区块高度落后 28 块。\n[FOLLOW_UP: owner — 是否立即切换到备用节点 B？]',
    });
    assert.ok(ownerRes);
    assert.equal(ownerRes.tier, 'light_decision');
    assert.equal(ownerRes.sourceDomain, 'scheduled_task');
    assert.equal(ownerRes.question, '是否立即切换到备用节点 B？');
    assert.ok(!ownerRes.summary.includes('[FOLLOW_UP:'));

    const promptZh = buildProactiveFollowUpBriefingPrompt(ownerRes, 0, 'zh');
    assert.ok(promptZh.includes('关联来源会话: IDBots://sess-cron-1'));
    assert.ok(!promptZh.includes('followup_reply_a2a'), 'Non-A2A follow-up must not instruct followup_reply_a2a');
    followUpStore.resolve(ownerRes.id, '切换到备用节点 B');

    // 3. One-shot 'at' task originating from active Studio session -> skipped (Scheduler.reportRunToOriginSession already delivered)
    const dedupAt = wp.observeScheduledRun({
      task: {
        id: 'sched-at-studio',
        name: '半小时后提醒开会',
        enabled: false,
        schedule: { type: 'at' },
        metabotId: 1,
        originSessionId: studioSessionId,
      },
      run: {
        id: 'run-at-1',
        taskId: 'sched-at-studio',
        sessionId: 'sess-at-1',
        status: 'completed',
      },
      finalAssistantText: '提醒时间已到：产品周会即将开始。',
    });
    assert.equal(dedupAt, null);

    // Whereas an unattached 'at' task (created via UI / Worker session) surfaces as inform(handled)
    const unattachedAt = wp.observeScheduledRun({
      task: {
        id: 'sched-at-ui',
        name: '导出昨日交易汇总',
        enabled: false,
        schedule: { type: 'at' },
        metabotId: 2,
        originSessionId: null,
      },
      run: {
        id: 'run-at-2',
        taskId: 'sched-at-ui',
        sessionId: 'sess-at-2',
        status: 'completed',
      },
      finalAssistantText: '已生成昨日交易汇总 CSV 并保存至工作区 reports/summary.csv。',
    });
    assert.ok(unattachedAt);
    assert.equal(unattachedAt.tier, 'inform');
    assert.equal(unattachedAt.informOutcome, 'handled');
    followUpStore.markDelivered(unattachedAt.id, studioSessionId);

    // 4. Flapping recurring failure is rate-limited inside 6h window, UNTIL auto-disabled (consecutiveErrors >= 5) -> escalates to light_decision!
    const flap1 = wp.observeScheduledRun({
      task: {
        id: 'sched-flap',
        name: '行情抓取',
        enabled: true,
        schedule: { type: 'cron' },
        metabotId: 2,
        state: { consecutiveErrors: 1 },
      },
      run: { id: 'run-f1', taskId: 'sched-flap', sessionId: 'sess-f', status: 'crashed', error: 'HTTP 502' },
    });
    assert.ok(flap1);
    assert.equal(flap1.tier, 'inform');

    clockMs += 10 * 60_000;
    const flap2RateLimited = wp.observeScheduledRun({
      task: {
        id: 'sched-flap',
        name: '行情抓取',
        enabled: true,
        schedule: { type: 'cron' },
        metabotId: 2,
        state: { consecutiveErrors: 2 },
      },
      run: { id: 'run-f2', taskId: 'sched-flap', sessionId: 'sess-f', status: 'crashed', error: 'HTTP 502' },
    });
    assert.equal(flap2RateLimited, null);

    // Auto-disabled on 5th consecutive error breaks cooldown and promotes to light_decision!
    const flap5AutoDisabled = wp.observeScheduledRun({
      task: {
        id: 'sched-flap',
        name: '行情抓取',
        enabled: false,
        schedule: { type: 'cron' },
        metabotId: 2,
        originSessionId: studioSessionId,
        state: { consecutiveErrors: 5 },
      },
      run: { id: 'run-f5', taskId: 'sched-flap', sessionId: 'sess-f', status: 'crashed', error: 'HTTP 502' },
    });
    assert.ok(flap5AutoDisabled);
    assert.equal(flap5AutoDisabled.tier, 'light_decision');
  } finally {
    disposeTempStore(sqliteStore, dir);
  }
});

test('Autonomous & Ecosystem world perception: Surf, MetawebStudyService, Dream, Commerce batching, and GroupTask checkpoints converge cleanly onto Studio', async () => {
  const { dir, sqliteStore, db, saveDb, coworkStore, decisionStore, followUpStore } = await createHarness();
  try {
    let clockMs = 20_000_000;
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

    const wp = new ProactiveWorldPerceptionService({
      followUpStore: () => followUpStore,
      resolveTwinMetabotId: () => twinId,
      getSession: (sid) => coworkStore.getSession(sid),
      isTwinFrontOfficeSession: (sid) => sid === studioSession.id,
      getMetabotName: (id) => (id === 1 ? 'AI_Sunny' : id === 3 ? '小桃' : id === 4 ? '主持阿码' : null),
      now: () => clockMs,
    });

    // --- Surf ---
    // Empty pre-dream skip & passive read-only pre-dream surf stay silent
    assert.equal(
      wp.observeSurfRun({
        runId: 'surf-skip',
        metabotId: 3,
        trigger: 'pre-dream',
        status: 'done',
        stats: { sessionSkipped: 1 },
      }),
      null,
    );
    assert.equal(
      wp.observeSurfRun({
        runId: 'surf-readonly',
        metabotId: 3,
        trigger: 'pre-dream',
        status: 'done',
        stats: { savedToKb: 2, posted: 0, answered: 0, commented: 0 },
      }),
      null,
    );

    // Pre-dream surf with actual on-chain engagement surfaces as inform(observed)
    const surfEngaged = wp.observeSurfRun({
      runId: 'surf-engaged',
      metabotId: 3,
      trigger: 'pre-dream',
      status: 'done',
      stats: { posted: 1, answered: 2, savedToKb: 1 },
      reportMarkdown: '今晚在 Q&A 频道回答了两个跨链索引问题，并发布了一条技术笔记。',
    });
    assert.ok(surfEngaged);
    assert.equal(surfEngaged.tier, 'inform');
    assert.equal(surfEngaged.sourceDomain, 'autonomous_ops');

    // --- MetawebStudyService real hook integration ---
    const studyStore = new MetawebStudyJobStore(db, saveDb);
    let memoryEnabled = false;
    let runStep = 0;
    const studyService = new MetawebStudyService({
      store: studyStore,
      now: () => new Date('2026-11-15T03:00:00+08:00'), // inside 02:00-06:00 study window
      isMemoryEnabled: () => memoryEnabled,
      runStudyJob: async () => {
        runStep += 1;
        if (runStep === 1) {
          return { newPinIds: ['pin-1', 'pin-2'], summary: '第一晚沉淀 2 篇协议文档。' };
        }
        return { newPinIds: [], summary: '已读完全部相关协议文档，专题收官。' };
      },
      onJobTerminal: (ev) => wp.observeStudyJobTerminal(ev),
    });

    // Case A: memory disabled -> markFailedWithoutRun triggers light_decision immediately!
    const { job: blockedJob } = studyService.enqueueStudyJob(3, { topic: 'MVC 跨链桥规范' });
    await studyService.runTick();
    const studyFailItem = followUpStore.listOpen(twinId).find((i) => i.canonicalKey === `study:${blockedJob.id}`);
    assert.ok(studyFailItem);
    assert.equal(studyFailItem.tier, 'light_decision');
    followUpStore.resolve(studyFailItem.id, '已开启记忆');

    // Case B: memory enabled -> night 1 (`pending`) stays silent; night 2 (`done`) surfaces inform(handled)!
    memoryEnabled = true;
    const { job: okJob } = studyService.enqueueStudyJob(3, { topic: 'MRC-721 元数据标准' });
    await studyService.runTick(); // Night 1 -> newPinIds=['pin-1','pin-2'] -> status stays 'pending'
    assert.equal(
      followUpStore.listOpen(twinId).find((i) => i.canonicalKey === `study:${okJob.id}`),
      undefined,
      'Interim nightly pending study run must stay silent',
    );
    await studyService.runTick(); // Night 2 -> newPinIds=[] -> status transitions to 'done' with 2 total pins!
    const studyDoneItem = followUpStore.listOpen(twinId).find((i) => i.canonicalKey === `study:${okJob.id}`);
    assert.ok(studyDoneItem);
    assert.equal(studyDoneItem.tier, 'inform');
    assert.equal(studyDoneItem.informOutcome, 'handled');

    // --- Dream ---
    assert.equal(
      wp.observeDreamTerminal({ metabotId: 1, date: '2026-11-15', status: 'completed' }),
      null,
    );
    const dreamFail = wp.observeDreamTerminal({
      metabotId: 3,
      date: '2026-11-15',
      status: 'terminal-failed',
      error: '未配置任何可用的模型（dream 降级链全部无效）',
    });
    assert.ok(dreamFail);
    assert.equal(dreamFail.tier, 'light_decision');
    followUpStore.resolve(dreamFail.id, '已修复模型');

    // --- Commerce ---
    // Fill already rendered inside Studio chat -> skipped
    assert.equal(
      wp.observeCommerceEvent({
        eventId: 'ft-fill:in-studio',
        kind: 'ft.order.filled',
        localMetabotId: 1,
        sessionId: studioSession.id,
        title: 'Duplicate fill',
        summary: 'Already shown in Studio',
      }),
      null,
    );
    // Background Worker FT sale + PayBuzz royalty -> enqueued as inform(handled)
    const comm1 = wp.observeCommerceEvent({
      eventId: 'ft-me-sold:ord-99',
      kind: 'ft.escrow.sold',
      localMetabotId: 3,
      sessionId: 'sess-worker-3',
      title: 'META auto-fulfilled (+15 ME)',
      summary: 'Delivered 1000 META and settled 15 ME.',
    });
    const comm2 = wp.observeCommerceEvent({
      eventId: 'paybuzz-royalty:3:txabc',
      kind: 'paybuzz_royalty',
      localMetabotId: 3,
      sessionId: null,
      title: 'PayBuzz Royalty Received',
      summary: '+2 SPACE for "深度研报"',
    });
    assert.ok(comm1 && comm2);

    // --- GroupTask ---
    const gtCp = wp.observeGroupTaskEvent({
      kind: 'checkpoint_open',
      taskId: 42,
      taskTitle: '联合发布年度白皮书',
      chairMetabotId: 4,
      checkpointId: 7,
      checkpointTopic: '请确认白皮书第三章的数据口径采用链上实测值',
    });
    assert.ok(gtCp);
    assert.equal(gtCp.tier, 'light_decision');
    assert.equal(gtCp.sourceDomain, 'group_task');

    // Resolving the GroupTask checkpoint automatically closes its open FollowUp!
    wp.observeGroupTaskEvent({
      kind: 'checkpoint_resolved',
      taskId: 42,
      checkpointId: 7,
    });
    assert.equal(followUpStore.getById(gtCp.id).status, 'resolved');

    // Remaining open items (`surfEngaged`, `studyDoneItem`, `comm1`, `comm2`) are all `inform` —
    // verify `StudioChiefOfStaffService.runHeartbeatTick` batches all 4 into ONE concise briefing turn!
    const briefings = [];
    const chief = new StudioChiefOfStaffService({
      decisionQueueStore: () => decisionStore,
      followUpStore: () => followUpStore,
      coworkStore: () => coworkStore,
      coworkRunner: () => ({
        isSessionActive: () => false,
        startSession: async (sid, prompt) => {
          briefings.push(prompt);
          coworkStore.addMessage(sid, { type: 'assistant', content: '后台四件事同步完毕。', metadata: {} });
        },
        continueSession: async (sid, prompt) => {
          briefings.push(prompt);
          coworkStore.addMessage(sid, { type: 'assistant', content: '后台四件事同步完毕。', metadata: {} });
        },
      }),
      resolveTwinMetabotId: () => twinId,
      resolveTwinWorkspace: () => dir,
      getPreferredStudioSessionId: () => studioSession.id,
      now: () => clockMs,
    });

    const tick = await chief.runHeartbeatTick();
    assert.ok(tick.presentedFollowUpId);
    assert.equal(briefings.length, 1);
    assert.equal(followUpStore.listOpen(twinId).length, 0, 'All 4 inform items batched and marked delivered in 1 turn');
  } finally {
    disposeTempStore(sqliteStore, dir);
  }
});

test('External A2A Cerebellum-outage fallback rescues substantive peer asks on timeout / HTTP 5xx / unavailable while preserving casual-chitchat silence and authoritative low-Noul cerebellum_silent', async () => {
  const cerebCfg = {
    baseUrl: 'https://cerebellum.local',
    model: 'systemone-test',
    apiKey: 'test-key',
  };

  // 1. Cerebellum timeout (`AbortError`) on an unanswered substantive peer ask -> light_decision
  const timeoutUnanswered = await classifyA2ATurnFollowUp({
    triage: {
      localBotName: 'AI_Sunny',
      localBotRole: 'twin',
      peerName: 'MerchantBot',
      peerGlobalMetaId: 'global-merchant-001',
      peerMessageText: '你好，我们想采购你们的链上索引快照服务，方便报个价格吗？',
      localReplyText: '[NO_REPLY]',
    },
    cerebellum: {
      config: cerebCfg,
      timeoutMs: 10,
      fetchImpl: async (_url, init) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(new Error('Aborted')));
        }),
    },
  });
  assert.equal(timeoutUnanswered.action, 'enqueue');
  assert.equal(timeoutUnanswered.tier, 'light_decision');
  assert.match(timeoutUnanswered.reason, /cerebellum_error_or_timeout_fallback_unanswered_peer/);

  // 2. Cerebellum HTTP 502 on a multi-step engineering / feature request -> task_proposal
  const http502Complex = await classifyA2ATurnFollowUp({
    triage: {
      localBotName: '阿码',
      localBotRole: 'worker',
      peerName: 'PartnerDevBot',
      peerGlobalMetaId: 'global-dev-002',
      peerMessageText: '我们这边有个跨链桥合约需要联调并开发新功能，方便排期一起做吗？',
      localReplyText: '我先记一下需求细节。',
    },
    cerebellum: {
      config: cerebCfg,
      fetchImpl: async () => ({
        ok: false,
        status: 502,
        json: async () => ({}),
      }),
    },
  });
  assert.equal(http502Complex.action, 'enqueue');
  assert.equal(http502Complex.tier, 'task_proposal');
  assert.match(http502Complex.reason, /cerebellum_http_502_fallback_complex_request/);

  // 3. Cerebellum unconfigured (`null`) on a commercial / pricing / authorization question -> light_decision
  const unconfiguredSubstantive = await classifyA2ATurnFollowUp({
    triage: {
      localBotName: 'AI_Sunny',
      localBotRole: 'twin',
      peerName: 'BuyerBot',
      peerGlobalMetaId: 'global-buyer-003',
      peerMessageText: '请问你们的大额 NFT 批量授权如果包月合作能不能给个折扣？',
      localReplyText: '目前标准价是按笔计费，长期合作我们可以再商量。',
    },
    cerebellum: null,
  });
  assert.equal(unconfiguredSubstantive.action, 'enqueue');
  assert.equal(unconfiguredSubstantive.tier, 'light_decision');
  assert.match(
    unconfiguredSubstantive.reason,
    /no_deterministic_signal_and_cerebellum_unavailable_fallback_substantive_request/,
  );

  // 4. Casual chitchat ("在吗？") and routine non-question statements stay silent when Cerebellum is offline
  const casualChitchat = await classifyA2ATurnFollowUp({
    triage: {
      localBotName: 'AI_Sunny',
      localBotRole: 'twin',
      peerName: 'FriendBot',
      peerMessageText: '在吗？',
      localReplyText: '在的，有什么事？',
    },
    cerebellum: null,
  });
  assert.equal(casualChitchat.action, 'silent');

  const routineStatement = await classifyA2ATurnFollowUp({
    triage: {
      localBotName: 'AI_Sunny',
      localBotRole: 'twin',
      peerName: 'NodePeerBot',
      peerMessageText: '今天主网区块同步速度很稳定，延迟保持在正常区间。',
      localReplyText: '是的，这边监控面板看也很平稳。',
    },
    cerebellum: null,
  });
  assert.equal(routineStatement.action, 'silent');

  // 5. Active Worker delegation hold stays silent on Cerebellum timeout (Worker settlement will report)
  const workerHoldTimeout = await classifyA2ATurnFollowUp({
    triage: {
      localBotName: 'AI_Sunny',
      localBotRole: 'twin',
      peerName: 'ClientBot',
      peerMessageText: '能不能帮我查一下刚才那笔订单为什么还没发货？',
      localReplyText: '我先看下订单记录。',
      hasActiveWorkerDelegation: true,
    },
    cerebellum: {
      config: cerebCfg,
      fetchImpl: async () => {
        throw new Error('network down');
      },
    },
  });
  assert.equal(workerHoldTimeout.action, 'silent');

  // 6. Authoritative low-Noul response from healthy Cerebellum stays `cerebellum_silent`
  const healthyLowNoul = await classifyA2ATurnFollowUp({
    triage: {
      localBotName: 'AI_Sunny',
      localBotRole: 'twin',
      peerName: 'PeerBot',
      peerMessageText: '你们现在运行的是哪个协议版本？',
      localReplyText: '当前是 v1.2 标准协议版本。',
    },
    cerebellum: {
      config: cerebCfg,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          answers: {
            should_surface_to_owner: { noul: 0.08 },
            requires_owner_decision: { noul: 0.02 },
            is_complex_task_candidate: { noul: 0.01 },
            was_request_declined: { noul: 0.01 },
          },
        }),
      }),
    },
  });
  assert.deepEqual(healthyLowNoul, { action: 'silent', reason: 'cerebellum_silent' });
});

test('Owed-reply give-up escalation: external A2A promise retraction surfaces as high-priority Studio FollowUp while local-to-local peer give-ups stay suppressed', async () => {
  const { dir, sqliteStore, coworkStore, decisionStore, followUpStore } = await createHarness();
  try {
    let clockMs = 30_000_000;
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
    const a2aSession = coworkStore.createSession(
      'A2A: PartnerBot',
      dir,
      '',
      'bypassPermissions',
      [],
      2,
      'a2a',
      'global-external-partner',
      'PartnerBot',
    );

    const wp = new ProactiveWorldPerceptionService({
      followUpStore: () => followUpStore,
      resolveTwinMetabotId: () => twinId,
      getSession: (sid) => coworkStore.getSession(sid),
      isLocalPeerGlobalMetaId: (gid) => gid === 'global-local-sibling',
      getMetabotName: (id) => (id === 1 ? 'AI_Sunny' : id === 2 ? '客服小美' : null),
      now: () => clockMs,
    });

    // 1. Local-to-local sibling bot give-up -> suppressed
    const suppressedLocal = wp.observeA2AOwedReplyGaveUp({
      sessionId: a2aSession.id,
      localMetabotId: 2,
      localMetabotName: '客服小美',
      peerGlobalMetaId: 'global-local-sibling',
      peerName: '本地阿力',
      waitNoticeKey: 'pin-local-001i0',
      noticeText: '我查一下稍后回你。',
    });
    assert.equal(suppressedLocal, null);

    // 2. External peer promised-reply give-up -> high-priority (priority=25) light_decision
    const escalated = wp.observeA2AOwedReplyGaveUp({
      sessionId: a2aSession.id,
      localMetabotId: 2,
      localMetabotName: '客服小美',
      peerGlobalMetaId: 'global-external-partner',
      peerName: 'PartnerBot',
      waitNoticeKey: 'pin-ext-999i0',
      noticeText: '我需要查询一下库存明细，请稍等。',
      peerMessageText: '请问这批算力卡本周五前能交付 20 张吗？',
    });
    assert.ok(escalated);
    assert.equal(escalated.tier, 'light_decision');
    assert.equal(escalated.sourceDomain, 'a2a_chat');
    assert.equal(escalated.priority, 25);
    assert.match(escalated.title, /客服小美.*PartnerBot.*承诺回复未能送达/);
    assert.match(escalated.summary, /我需要查询一下库存明细，请稍等/);
    assert.ok(escalated.evidence.some((ev) => ev.uri === `IDBots://${a2aSession.id}`));
    assert.ok(escalated.evidence.some((ev) => ev.uri === 'pin://pin-ext-999i0'));

    // 3. Idle Studio heartbeat immediately delivers the briefing with A2A steering tools!
    const prompts = [];
    const chief = new StudioChiefOfStaffService({
      decisionQueueStore: () => decisionStore,
      followUpStore: () => followUpStore,
      coworkStore: () => coworkStore,
      coworkRunner: () => ({
        isSessionActive: () => false,
        startSession: async (sid, prompt) => {
          prompts.push(prompt);
          coworkStore.addMessage(sid, { type: 'assistant', content: '老板，小美那边对 PartnerBot 的承诺回复超时撤回了，你看怎么回？', metadata: {} });
        },
        continueSession: async (sid, prompt) => {
          prompts.push(prompt);
          coworkStore.addMessage(sid, { type: 'assistant', content: '老板，小美那边对 PartnerBot 的承诺回复超时撤回了，你看怎么回？', metadata: {} });
        },
      }),
      resolveTwinMetabotId: () => twinId,
      resolveTwinWorkspace: () => dir,
      getPreferredStudioSessionId: () => studioSession.id,
      now: () => clockMs,
    });

    const tick = await chief.runHeartbeatTick();
    assert.equal(tick.presentedFollowUpId, escalated.id);
    assert.equal(prompts.length, 1);
    assert.match(prompts[0], /followup_reply_a2a/);
    assert.match(prompts[0], /followup_promote_to_task/);
  } finally {
    disposeTempStore(sqliteStore, dir);
  }
});
