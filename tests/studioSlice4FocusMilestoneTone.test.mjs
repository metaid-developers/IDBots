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
const { StudioDecisionQueueStore } = require('../dist-electron/main/studioDecisionQueueStore.js');
const { ProactiveFollowUpStore } = require('../dist-electron/main/proactiveFollowUpStore.js');
const {
  StudioChiefOfStaffService,
  buildConversationFocusAnchorBlock,
  buildProactiveBriefingPrompt,
  buildProactiveFollowUpBriefingPrompt,
} = require('../dist-electron/main/services/studioChiefOfStaffService.js');
const {
  createVolatileDedupState,
  applyVolatileDedup,
} = require('../dist-electron/main/libs/coworkVolatileDedup.js');
const { markdownToPlainText } = require('../dist-electron/main/services/studioLiveStageModel.js');
const {
  maxLlmEffortLevel,
  effortForAnthropicWire,
  resolveStudioContextualEffortFloor,
} = require('../dist-electron/main/libs/llmEffort.js');
const {
  buildStudioWaitReassuranceMessages,
  shouldSuppressContextualTurnAck,
} = require('../dist-electron/main/libs/turnAckReply.js');
const {
  buildAssistantModePrompt,
} = require('../dist-electron/main/libs/assistantModePrompt.js');
const {
  buildMobileModePrompt,
} = require('../dist-electron/main/libs/mobileModePrompt.js');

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

async function createSqliteHarness(prefix = 'idbots-studio-slice4-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const sqliteStore = await SqliteStore.create(dir);
  return {
    dir,
    sqliteStore,
    db: sqliteStore.getDatabase(),
    saveDb: sqliteStore.getSaveFunction(),
  };
}

function createInMemoryCoworkStore(initialSessions = []) {
  const sessions = new Map();
  for (const s of initialSessions) {
    sessions.set(s.id, {
      messages: [],
      status: 'completed',
      updatedAt: Date.now(),
      ...s,
    });
  }
  let seq = 1;
  return {
    getSession(id) {
      return sessions.get(id) ?? null;
    },
    listSessions() {
      return [...sessions.values()];
    },
    updateSession(id, patch) {
      const cur = sessions.get(id);
      if (!cur) return;
      Object.assign(cur, patch);
    },
    addMessage(id, msg) {
      const cur = sessions.get(id);
      if (!cur) throw new Error(`Unknown session: ${id}`);
      const full = {
        id: `msg-${seq++}`,
        timestamp: Date.now(),
        ...msg,
      };
      cur.messages.push(full);
      return full;
    },
  };
}

test('Slice 4 Part A: <conversation_focus_anchor> modes, volatile sub-block dedup, Live Stage stripping, and Twin session signals', async () => {
  const harness = await createSqliteHarness('idbots-s4-focus-');
  try {
    const decisionStore = new StudioDecisionQueueStore(harness.db, harness.saveDb);
    const followUpStore = new ProactiveFollowUpStore(harness.db, harness.saveDb);

    // 1. Fresh empty session emits no anchor.
    assert.equal(buildConversationFocusAnchorBlock({ messages: [] }), null);

    // 2. ongoing_exchange ignores turnAckReply / waitingReassurance / thinking noise
    //    and extracts the real preceding owner + assistant exchange & options.
    const ongoingBlock = buildConversationFocusAnchorBlock({
      messages: [
        { type: 'user', content: '帮我起两个新品发布标题方案' },
        { type: 'assistant', content: '好，我马上想一下。', metadata: { turnAckReply: true } },
        {
          type: 'assistant',
          content: [
            '给你拟了两版风格不同的标题：',
            'A. 超级助理时代：一个窗口调度整支 AI 团队（推荐）',
            'B. 告别多窗口切换：IDBots Studio 全新进化',
            '你更倾向用哪一版？',
          ].join('\n'),
        },
        { type: 'assistant', content: '阿力那边还在后台跑配图。', metadata: { waitingReassurance: true } },
      ],
    });
    assert.ok(ongoingBlock);
    assert.match(ongoingBlock, /<conversation_focus_anchor mode="ongoing_exchange">/);
    assert.match(ongoingBlock, /帮我起两个新品发布标题方案/);
    assert.match(ongoingBlock, /超级助理时代/);
    assert.doesNotMatch(ongoingBlock, /阿力那边还在后台跑配图/);

    // Live Stage plain-text sanitizer strips <conversation_focus_anchor> cleanly.
    const plain = markdownToPlainText(`${ongoingBlock}\n\n我们用 A 版，副标题再短一点。`);
    assert.equal(plain, '我们用 A 版，副标题再短一点。');

    // 3. Studio + Primary Twin volatile turn context, focus signals, and sub-block dedup.
    const studioSessionId = 'studio-s4-main';
    const mobileTwinSessionId = 'twin-standard-s4';
    const coworkStore = createInMemoryCoworkStore([
      {
        id: studioSessionId,
        sessionType: 'browser',
        assistantMode: true,
        metabotId: 1,
        messages: [
          { type: 'user', content: '让阿力做两版深色海报' },
          { type: 'assistant', content: '已交给阿力并行出两版初稿，跑完我核验后发你选。' },
        ],
      },
      {
        id: mobileTwinSessionId,
        sessionType: 'standard',
        assistantMode: false,
        metabotId: 1,
        messages: [
          { type: 'user', content: '今晚定时巡检有异常吗？' },
          { type: 'assistant', content: '发现节点 B 延迟偏高，是否切到备用节点？' },
        ],
      },
    ]);

    let openDelegations = [
      {
        attemptId: 'att-ali-1',
        workerMetabotId: 11,
        workerName: '画师阿力',
        title: '两版深色海报初稿',
        startedAt: 1_000,
        longtermTaskId: 'ltt_poster_1',
      },
    ];

    const service = new StudioChiefOfStaffService({
      coworkStore: () => coworkStore,
      coworkRunner: () => ({ isSessionActive: () => false, startSession: async () => {} }),
      decisionQueueStore: () => decisionStore,
      followUpStore: () => followUpStore,
      resolveTwinMetabotId: () => 1,
      getPreferredStudioSessionId: () => studioSessionId,
      listOpenSiblingDelegations: (sid) => (sid === studioSessionId ? openDelegations : []),
      getStudioContinuity: () => ({
        dreamDate: '2026-12-01',
        activeWorkstreams: ['新品发布会视觉与宣发主线'],
        standingRulings: ['所有对外发布必须先看本地预览再上链'],
        collaborationPlaybook: ['海报统一 16:9 高对比'],
      }),
      listPendingTwinTodos: () => [{
        id: 'td-1',
        metabotId: 1,
        title: '核对发布会主视觉字号',
        status: 'pending',
        taskId: null,
        sessionId: studioSessionId,
        projectKey: null,
        note: null,
        createdAt: '2026-12-01T10:00:00Z',
        updatedAt: '2026-12-01T10:00:00Z',
        completedAt: null,
      }],
    });

    assert.equal(service.hasActiveBackgroundWorkersForSession(studioSessionId), true);
    assert.equal(service.hasPresentingBriefingForSession(studioSessionId), false);

    const turn1Volatile = service.buildVolatileTurnContext(studioSessionId);
    assert.match(turn1Volatile, /<studio_continuity_brief\b/);
    assert.match(turn1Volatile, /<twin_pending_todos\b/);
    assert.match(turn1Volatile, /<conversation_focus_anchor mode="worker_steering">/);
    assert.match(turn1Volatile, /画师阿力/);

    // Sub-block volatile dedup: when Turn 2 advances conversation history while
    // continuity + todos stay static, ONLY <conversation_focus_anchor> re-injects;
    // when an <active_studio_briefing> is presenting, it ALWAYS stays injected!
    const dedupState = createVolatileDedupState('sdk-gen-1');
    const injected1 = applyVolatileDedup(
      [{ key: 'studio-chief-of-staff', text: turn1Volatile }],
      dedupState,
    );
    assert.equal(injected1.length, 1);
    assert.match(injected1[0], /<studio_continuity_brief\b/);

    openDelegations = [];
    const decision = decisionStore.enqueue({
      twinMetabotId: 1,
      originStudioSessionId: studioSessionId,
      kind: 'decision',
      priority: 80,
      title: '两版深色海报定稿拍板',
      backgroundSummary: '新品海报初稿已完成',
      progressSummary: 'A/B 两版均通过分辨率核验',
      question: '定哪一版作为发布会主海报？',
      options: [
        { id: 'A', label: '方案 A：极简暗金光束', description: '层次更稳', recommended: true },
        { id: 'B', label: '方案 B：冷蓝霓虹网格', description: '科技感更强', recommended: false },
      ],
      recommendation: '推荐方案 A，标题留白更清晰',
      nextStep: '选定后让阿力导出三尺寸套装',
    });
    const decisionId = decision.item ? decision.item.id : decision.id;
    const claimed = decisionStore.claimNextForPresentation(1, studioSessionId);
    assert.equal(claimed?.id, decisionId);
    assert.equal(service.hasPresentingBriefingForSession(studioSessionId), true);

    coworkStore.addMessage(studioSessionId, {
      type: 'assistant',
      content: '阿力把两版海报跑出来了，推荐方案 A（极简暗金光束），也可以选方案 B（冷蓝霓虹网格），你定哪版？',
    });

    const turn2Volatile = service.buildVolatileTurnContext(studioSessionId);
    assert.match(turn2Volatile, /<conversation_focus_anchor mode="briefing_ruling">/);
    assert.match(turn2Volatile, /<active_studio_briefing>/);

    const injected2 = applyVolatileDedup(
      [{ key: 'studio-chief-of-staff', text: turn2Volatile }],
      dedupState,
    );
    assert.equal(injected2.length, 1);
    assert.doesNotMatch(injected2[0], /<studio_continuity_brief\b/, 'static continuity brief must be deduped on turn 2');
    assert.doesNotMatch(injected2[0], /<twin_pending_todos\b/, 'static todos must be deduped on turn 2');
    assert.match(injected2[0], /<conversation_focus_anchor mode="briefing_ruling">/, 'changed focus anchor must inject');
    assert.match(injected2[0], /<active_studio_briefing>/, 'live presenting briefing must inject');

    // Even if Turn 3 has identical bytes while the briefing is STILL presenting,
    // <active_studio_briefing> is never deduped away.
    const injected3 = applyVolatileDedup(
      [{ key: 'studio-chief-of-staff', text: turn2Volatile }],
      dedupState,
    );
    assert.equal(injected3.length, 1);
    assert.match(injected3[0], /<active_studio_briefing>/, 'active presenting briefing stays fresh across consecutive turns');
    assert.doesNotMatch(injected3[0], /<conversation_focus_anchor/, 'unchanged focus anchor dedups cleanly');

    // Primary non-Studio Twin session (`standard`) also gets focus anchor + presenting FollowUp signal,
    // while passive `inform` follow-ups never count as blocking presenting briefings.
    const informItem = followUpStore.enqueue({
      twinMetabotId: 1,
      sourceDomain: 'scheduled_task',
      dedupeKey: 'cron:inform:s4',
      tier: 'inform',
      informOutcome: 'handled',
      priority: 40,
      title: '每日行情快照已归档',
      summary: '已完成归档',
    });
    const informId = informItem.item ? informItem.item.id : informItem.id;
    followUpStore.claimNextForPresentation(1, mobileTwinSessionId);
    assert.equal(service.hasPresentingBriefingForSession(mobileTwinSessionId), false, 'passive inform does not trigger briefing ruling floor');
    followUpStore.markDelivered(informId, 'delivered');

    const actionableFollowUp = followUpStore.enqueue({
      twinMetabotId: 1,
      sourceDomain: 'scheduled_task',
      dedupeKey: 'cron:decision:s4',
      tier: 'light_decision',
      priority: 75,
      title: '主用 RPC 节点延迟告警',
      summary: '节点 B 连续超时',
      question: '是否切换到备用节点 C？',
      recommendation: '立即切换到节点 C',
    });
    const actionableId = actionableFollowUp.item ? actionableFollowUp.item.id : actionableFollowUp.id;
    followUpStore.claimNextForPresentation(1, mobileTwinSessionId);
    assert.equal(service.hasPresentingBriefingForSession(mobileTwinSessionId), true);
    const mobileVolatile = service.buildVolatileTurnContext(mobileTwinSessionId);
    assert.match(mobileVolatile, /<conversation_focus_anchor mode="briefing_ruling">/);
    assert.match(mobileVolatile, new RegExp(actionableId));
  } finally {
    disposeTempStore(harness.sqliteStore, harness.dir);
  }
});

test('Slice 4 Part A: resolveStudioContextualEffortFloor clamps terse stateful turns from off -> low while keeping greetings off', () => {
  // Greetings & casual thanks without an active briefing remain fast ('off' -> null floor).
  for (const casual of ['你好', '早安！', 'GM', 'hello', '谢谢', '辛苦了！', 'thanks']) {
    assert.equal(
      resolveStudioContextualEffortFloor({
        enabled: true,
        userText: casual,
        hasPresentingBriefing: false,
        hasActiveWorkers: false,
        lastAssistantText: '刚才的任务已经全部归档。',
      }),
      null,
      `expected casual input "${casual}" to keep null effort floor`,
    );
  }

  // Disabled profile (e.g. non-Studio background session) never overrides effort.
  assert.equal(
    resolveStudioContextualEffortFloor({
      enabled: false,
      userText: 'B',
      hasPresentingBriefing: true,
    }),
    null,
  );

  // Active presenting briefing clamps even ultra-terse rulings ("B", "好", "关", "谢谢，按推荐走") to 'low'.
  for (const ruling of ['B', '好', '关', '谢谢，按推荐方案走']) {
    const floor = resolveStudioContextualEffortFloor({
      enabled: true,
      userText: ruling,
      hasPresentingBriefing: true,
      hasActiveWorkers: false,
    });
    assert.equal(floor, 'low', `expected presenting briefing reply "${ruling}" to floor at low`);
    assert.equal(maxLlmEffortLevel('off', floor), 'low');
    assert.equal(maxLlmEffortLevel('high', floor), 'high', 'explicit/cerebellum high effort must never be downgraded');
  }

  // Active background Workers clamp mid-flight steering & status check-ins to 'low'.
  assert.equal(
    resolveStudioContextualEffortFloor({
      enabled: true,
      userText: '阿力那边顺便把移动端竖版也出一张',
      hasPresentingBriefing: false,
      hasActiveWorkers: true,
    }),
    'low',
  );

  // Elliptical / deictic follow-ups to an assistant turn with options/questions clamp to 'low'.
  const assistantQuestion = '我整理了两版配色：\n1. 深空灰 + 琥珀金（推荐）\n2. 纯白极简杂志风\n你想用哪一版？';
  for (const reply of ['2', '第二个，标题再短一点', '把刚才那版改成冷色调', '先不发链上']) {
    assert.equal(
      resolveStudioContextualEffortFloor({
        enabled: true,
        userText: reply,
        hasPresentingBriefing: false,
        hasActiveWorkers: false,
        lastAssistantText: assistantQuestion,
      }),
      'low',
      `expected contextual follow-up "${reply}" to floor at low`,
    );
  }

  // Anthropic wire upgrade check + runner thinking.type === 'disabled' override contract.
  assert.deepEqual(effortForAnthropicWire('low'), {
    thinking: { type: 'enabled', budget_tokens: 4000 },
  });
  const runnerSrc = fs.readFileSync(
    path.join(process.cwd(), 'src/main/libs/coworkRunner.ts'),
    'utf8',
  ).replace(/\r\n/g, '\n');
  assert.match(runnerSrc, /resolveStudioContextualEffortFloor\(/);
  assert.match(runnerSrc, /studioContextualEffortFloor != null && !sessionEffortPicked && modelOptions\?\.thinking\?\.type === 'disabled'/);
});

test('Slice 4 Part B: Milestone & anomaly-driven Worker supervision updates fire after cooldown, coalesce bursts, and keep internal retries silent', async () => {
  const harness = await createSqliteHarness('idbots-s4-milestone-');
  try {
    const decisionStore = new StudioDecisionQueueStore(harness.db, harness.saveDb);
    const followUpStore = new ProactiveFollowUpStore(harness.db, harness.saveDb);
    const studioSessionId = 'studio-s4-wait';
    let nowMs = 1_000_000;

    const coworkStore = createInMemoryCoworkStore([
      {
        id: studioSessionId,
        sessionType: 'browser',
        assistantMode: true,
        metabotId: 1,
        messages: [
          { id: 'u-1', type: 'user', content: '让阿力和阿码并行准备发布会海报与落地页', timestamp: nowMs },
          { id: 'a-1', type: 'assistant', content: '已分派给画师阿力与开发阿码并行推进，有关键进展我随时同步你。', timestamp: nowMs },
        ],
      },
    ]);

    const taskSnapshots = new Map([
      [
        'ltt_ali',
        {
          progressNote: '',
          completedSubtasks: 0,
          totalSubtasks: 3,
          currentSubtaskTitle: '主视觉构图',
          currentSubtaskStatus: 'in_progress',
          waitNote: '',
        },
      ],
      [
        'ltt_ama',
        {
          progressNote: '',
          completedSubtasks: 0,
          totalSubtasks: 2,
          currentSubtaskTitle: '搭建响应式骨架',
          currentSubtaskStatus: 'in_progress',
          waitNote: '',
        },
      ],
    ]);

    let openDelegations = [
      {
        attemptId: 'att-ali-1',
        workerMetabotId: 11,
        workerName: '画师阿力',
        title: '发布会主海报',
        startedAt: nowMs,
        longtermTaskId: 'ltt_ali',
      },
      {
        attemptId: 'att-ama-1',
        workerMetabotId: 22,
        workerName: '开发阿码',
        title: '发布会落地页',
        startedAt: nowMs,
        longtermTaskId: 'ltt_ama',
      },
    ];

    const seenReassuranceInputs = [];
    const service = new StudioChiefOfStaffService({
      now: () => nowMs,
      milestoneUpdateCooldownMs: 60_000,
      waitingReassuranceIntervalsMs: [5 * 60_000, 10 * 60_000],
      coworkStore: () => coworkStore,
      coworkRunner: () => ({ isSessionActive: () => false, startSession: async () => {} }),
      decisionQueueStore: () => decisionStore,
      followUpStore: () => followUpStore,
      resolveTwinMetabotId: () => 1,
      getPreferredStudioSessionId: () => studioSessionId,
      listOpenSiblingDelegations: () => openDelegations,
      getTaskMilestoneSnapshot: (tid) => taskSnapshots.get(tid) ?? null,
      generateWaitingReassurance: async (input) => {
        seenReassuranceInputs.push(input);
        if (input.reason === 'milestone') {
          return `阶段同步 #${seenReassuranceInputs.length}：${input.milestoneSummary}`;
        }
        return `常规等待安抚 #${seenReassuranceInputs.length}（已等约 ${input.waitedMinutes} 分钟）`;
      },
    });

    // T+5s: initial baseline tick — no milestone, no bubble.
    nowMs += 5_000;
    let tick = await service.runHeartbeatTick();
    assert.equal(tick.reassuranceMessageId ?? null, null);

    // T+25s & T+40s: rapid consecutive progress_note writes inside the 60s cooldown
    // must coalesce without spamming at T+25s or T+40s.
    nowMs += 20_000; // T+25s
    taskSnapshots.get('ltt_ali').progressNote = '已完成色板与版式草图';
    tick = await service.runHeartbeatTick();
    assert.equal(tick.reassuranceMessageId ?? null, null, 'must hold inside 60s cooldown');

    nowMs += 15_000; // T+40s
    taskSnapshots.get('ltt_ali').progressNote = '已完成 2/3 张高清主海报渲染';
    tick = await service.runHeartbeatTick();
    assert.equal(tick.reassuranceMessageId ?? null, null, 'burst updates coalesce inside cooldown');

    // T+65s (well before the 5m quiet timer!): coalesced milestone surfaces immediately!
    nowMs += 25_000; // T+65s
    tick = await service.runHeartbeatTick();
    assert.ok(tick.reassuranceMessageId, 'milestone check-in must fire once 60s cooldown passes');
    assert.equal(seenReassuranceInputs.length, 1);
    assert.equal(seenReassuranceInputs[0].reason, 'milestone');
    assert.match(seenReassuranceInputs[0].milestoneSummary, /已完成 2\/3 张高清主海报渲染/);
    const lastMsg1 = coworkStore.getSession(studioSessionId).messages.at(-1);
    assert.equal(lastMsg1.metadata.waitingReassurance, true);
    assert.equal(lastMsg1.metadata.waitingMilestone, true);

    // Verify prompt builder frames milestone updates concretely with steps & notes.
    const builtPrompt = buildStudioWaitReassuranceMessages(seenReassuranceInputs[0]);
    assert.match(builtPrompt[0].content, /concrete milestone checkpoint/);
    assert.match(builtPrompt[1].content, /Trigger \(live milestone checkpoint\):/);

    // T+130s: 画师阿力 (#11) finishes its parallel branch while 开发阿码 (#22) is still running ->
    // surfaces a parallel sibling completion milestone!
    nowMs += 65_000; // T+130s
    openDelegations = [openDelegations[1]];
    tick = await service.runHeartbeatTick();
    assert.ok(tick.reassuranceMessageId, 'parallel sibling leg completion should surface after cooldown');
    assert.equal(seenReassuranceInputs.length, 2);
    assert.equal(seenReassuranceInputs[1].reason, 'milestone');
    assert.match(seenReassuranceInputs[1].milestoneSummary, /画师阿力.*并行分支已先交回/);

    // T+200s: 开发阿码 (#22) silently retries internally (att-ama-1 -> att-ama-2, same workerMetabotId=22)
    // with NO new progressNote -> MUST stay 100% silent!
    nowMs += 70_000; // T+200s
    openDelegations = [
      {
        attemptId: 'att-ama-2',
        workerMetabotId: 22,
        workerName: '开发阿码',
        title: '发布会落地页',
        startedAt: nowMs - 5_000,
        longtermTaskId: 'ltt_ama',
      },
    ];
    tick = await service.runHeartbeatTick();
    assert.equal(tick.reassuranceMessageId ?? null, null, 'internal same-worker retry must never emit a false milestone');

    // T+265s: 开发阿码 hits an external wait snag (`waiting_external` + `waitNote`) -> surfaces anomaly checkpoint!
    nowMs += 65_000; // T+265s
    taskSnapshots.get('ltt_ama').currentSubtaskStatus = 'waiting_external';
    taskSnapshots.get('ltt_ama').waitNote = 'CDN 测试域名证书签发排队中，正在自动轮询';
    tick = await service.runHeartbeatTick();
    assert.ok(tick.reassuranceMessageId, 'waiting_external snag should surface as anomaly milestone');
    assert.equal(seenReassuranceInputs.length, 3);
    assert.equal(seenReassuranceInputs[2].reason, 'milestone');
    assert.match(seenReassuranceInputs[2].milestoneSummary, /CDN 测试域名证书签发排队中/);
    assert.equal(seenReassuranceInputs[2].workers[0].anomalyNote, 'CDN 测试域名证书签发排队中，正在自动轮询');
  } finally {
    disposeTempStore(harness.sqliteStore, harness.dir);
  }
});

test('DC-50: routine sibling handoffs and silent supervision do not post duplicate Studio bubbles', async () => {
  const harness = await createSqliteHarness('idbots-dc50-quiet-');
  try {
    const sid = 'studio-quiet';
    const cowork = createInMemoryCoworkStore([{
      id:sid, sessionType:'browser', assistantMode:true, metabotId:1,
      messages:[{ id:'m', type:'user', content:'Prepare a local report', timestamp:1 }],
    }]);
    let now = 1000;
    const workers = ['Nova','Echo'].map((workerName, i) => ({
      workerName, workerMetabotId:i+2, attemptId:'attempt'+i, startedAt:1, title:'Inspect', longtermTaskId:'quiet',
    }));
    const generated = [];
    const service = new StudioChiefOfStaffService({
      now:()=>now, waitingReassuranceIntervalsMs:[60000], milestoneUpdateCooldownMs:60000,
      coworkStore:()=>cowork, coworkRunner:()=>({isSessionActive:()=>false}),
      decisionQueueStore:()=>new StudioDecisionQueueStore(harness.db,harness.saveDb),
      followUpStore:()=>new ProactiveFollowUpStore(harness.db,harness.saveDb),
      resolveTwinMetabotId:()=>1, getPreferredStudioSessionId:()=>sid,
      listOpenSiblingDelegations:()=>workers, isQuietLocalTask:id=>id==='quiet',
      generateWaitingReassurance:async input=>{ generated.push(input); return '正在处理普通任务。'; },
    });
    const tick = async () => { now+=120000; await service.checkProgressiveWaitingReassurance(sid,now); };
    await tick();
    const supervisor = workers.pop();
    await tick();
    service.activeReviews.set({originStudioSessionId:sid},supervisor);
    assert.equal(service.getActiveSupervisionForSession(sid),supervisor);
    const last = workers.pop();
    await tick();
    assert.equal(generated.length,0);
    workers.push(last,{...last,attemptId:'other',workerName:'Other',longtermTaskId:'normal'});
    await tick();
    await tick();
    assert.ok(generated.length>0);
    assert.deepEqual(generated[0].workers.map(w=>w.workerName),['Other']);
  } finally {
    disposeTempStore(harness.sqliteStore,harness.dir);
  }
});

test('Slice 4 Part C: shouldSuppressContextualTurnAck suppresses double-ack stutters while preserving Turn-1 greetings and new tasks, and prompts enforce proportional Chief-of-Staff tone', () => {
  // 1. Turn 1 cold-start greetings and brand-new tasks are NOT suppressed.
  assert.equal(
    shouldSuppressContextualTurnAck({
      userText: '你好！',
      hasAssistantHistory: false,
      isOwnerFrontOfficeChat: true,
    }),
    false,
  );
  assert.equal(
    shouldSuppressContextualTurnAck({
      userText: '帮我调研一下最近一周 MetaWeb 上最活跃的 5 个 AI 服务并整理成对比表',
      hasAssistantHistory: true,
      isOwnerFrontOfficeChat: true,
    }),
    false,
  );

  // 2. Active presenting briefing: concise rulings/revisions suppress pre-turn ack,
  //    while explicit pivots to a brand-new task still allow ack.
  assert.equal(
    shouldSuppressContextualTurnAck({
      userText: '选方案 B，不过把大标题改短一点，先留本地不要上链',
      hasAssistantHistory: true,
      isOwnerFrontOfficeChat: true,
      hasPresentingBriefing: true,
    }),
    true,
  );
  assert.equal(
    shouldSuppressContextualTurnAck({
      userText: '先把这个放一边，另外帮我调研一下竞品最新的会员定价策略并做成报告',
      hasAssistantHistory: true,
      isOwnerFrontOfficeChat: true,
      hasPresentingBriefing: true,
    }),
    false,
  );

  // 3. Ongoing warm thread: pure thanks, closings, and mid-stream greetings suppress double-echo acks.
  for (const reaction of ['谢谢啦！', '辛苦了', '收到，明白', '太棒了！', '早安', 'thanks so much!', 'sounds good']) {
    assert.equal(
      shouldSuppressContextualTurnAck({
        userText: reaction,
        hasAssistantHistory: true,
        isOwnerFrontOfficeChat: true,
      }),
      true,
      `expected warm-thread reaction "${reaction}" to suppress pre-turn ack`,
    );
  }

  // 4. Ongoing Studio chat: option selections, deictic edits, and live-worker progress check-ins suppress contextless acks.
  for (const followUp of [
    '第二个方案更好，字号调大一点',
    '把刚才那张封面图的背景换成深蓝色',
    '改成极简黑白杂志风',
    '先暂停刚才那个任务',
  ]) {
    assert.equal(
      shouldSuppressContextualTurnAck({
        userText: followUp,
        hasAssistantHistory: true,
        isOwnerFrontOfficeChat: true,
      }),
      true,
      `expected contextual Studio follow-up "${followUp}" to suppress pre-turn ack`,
    );
  }
  assert.equal(
    shouldSuppressContextualTurnAck({
      userText: '阿码那边现在跑到哪一步了？',
      hasAssistantHistory: true,
      isOwnerFrontOfficeChat: true,
      hasActiveWorkers: true,
    }),
    true,
  );

  // 4b. Mobile owner front-office parity (2026-12-09 port): the same
  // suppression semantics ride on `isOwnerFrontOfficeChat`, which the runner
  // computes as desktop Studio OR Cloud Mobile owner chat. Non-front-office
  // interactive chats keep full acks for deictic-style text since the turn
  // genuinely lacks the anchored context.
  assert.equal(
    shouldSuppressContextualTurnAck({
      userText: '选方案 B，先把标题改短一点',
      hasAssistantHistory: true,
      isOwnerFrontOfficeChat: true,
      hasPresentingBriefing: true,
    }),
    true,
    'mobile ruling reply to a presenting briefing suppresses the ack',
  );
  assert.equal(
    shouldSuppressContextualTurnAck({
      userText: '第二个，把背景换成深蓝色',
      hasAssistantHistory: true,
      isOwnerFrontOfficeChat: true,
    }),
    true,
    'mobile deictic short follow-up suppresses the ack',
  );
  assert.equal(
    shouldSuppressContextualTurnAck({
      userText: '第二个，把背景换成深蓝色',
      hasAssistantHistory: true,
      isOwnerFrontOfficeChat: false,
    }),
    false,
    'non-front-office chats keep the ack for deictic-style text',
  );

  // Runner wiring pin: isTerseFollowUpRulingPrompt must derive the
  // front-office gate from BOTH desktop Studio and Cloud Mobile profiles.
  const partCRunnerSrc = fs.readFileSync(
    path.join(process.cwd(), 'src/main/libs/coworkRunner.ts'),
    'utf8',
  ).replace(/\r\n/g, '\n');
  const rulingStart = partCRunnerSrc.indexOf('private isTerseFollowUpRulingPrompt(');
  assert.ok(rulingStart > 0, 'isTerseFollowUpRulingPrompt exists in coworkRunner');
  const rulingBody = partCRunnerSrc.slice(rulingStart, partCRunnerSrc.indexOf('private async emitTurnAckReplyBubble(', rulingStart));
  assert.match(rulingBody, /this\.isAssistantModeOwnerChatSession\(sessionId\)\s*\n\s*\|\| this\.isMobileOwnerChatSession\(sessionId\)/);
  assert.match(rulingBody, /isOwnerFrontOfficeChat,/);

  // 5. Chief-of-Staff proportional tone & focus-anchor grounding rules in prompts.
  const studioOverridePrompt = buildAssistantModePrompt(true, { includeSharedOwnerRules: false });
  const fullAssistantPrompt = buildAssistantModePrompt(false, { includeSharedOwnerRules: true });
  for (const promptText of [studioOverridePrompt, fullAssistantPrompt]) {
    assert.match(promptText, /Proportional Chief-of-Staff voice & focus grounding/);
    assert.match(promptText, /<conversation_focus_anchor>/);
    assert.match(promptText, /the final reply MUST include clear short sections for the outcome/);
  }

  // Mobile mode grounds bare option / deictic replies against the live focus
  // anchor too (mobileStyle covers both includeShared branches via the const).
  for (const mobilePrompt of [
    buildMobileModePrompt({ includeSharedOwnerRules: false }),
    buildMobileModePrompt({ includeSharedOwnerRules: true }),
  ]) {
    assert.match(mobilePrompt, /<conversation_focus_anchor>/);
    assert.match(mobilePrompt, /resolve it against the <conversation_focus_anchor> block and any active awaiting-ruling briefing/);
  }

  const sampleDecisionItem = {
    id: 'sdq_tone_1',
    twinMetabotId: 1,
    originStudioSessionId: 's-1',
    status: 'presenting',
    priority: 80,
    kind: 'decision',
    title: '海报定稿',
    backgroundSummary: '背景',
    progressSummary: '已完成核验',
    question: '选 A 还是 B？',
    options: [{ id: 'A', label: 'A', description: '稳重', recommended: true }],
    recommendation: '选 A',
    nextStep: '导出',
    evidence: [],
    reportHtmlPath: null,
    resolutionNote: null,
    createdAt: 1,
    updatedAt: 1,
    presentedAt: 1,
    resolvedAt: null,
  };
  assert.match(buildProactiveBriefingPrompt(sampleDecisionItem, 0, 'zh'), /真人幕僚口吻/);
  assert.match(buildProactiveBriefingPrompt(sampleDecisionItem, 0, 'en'), /Natural human Chief-of-Staff voice/);

  const sampleFollowUp = {
    id: 'pfu_tone_1',
    twinMetabotId: 1,
    status: 'presenting',
    tier: 'inform',
    informOutcome: 'handled',
    reportingGranularity: 'immediate',
    sourceDomain: 'scheduled_task',
    dedupeKey: 'k1',
    priority: 40,
    title: '巡检完成',
    summary: '一切正常',
    options: [],
    coalescedCount: 1,
    createdAt: 1,
    updatedAt: 1,
    presentedAt: 1,
    resolvedAt: null,
  };
  assert.match(buildProactiveFollowUpBriefingPrompt(sampleFollowUp, 0, 'zh'), /禁用「【事项】\/【摘要】」之类公文标签/);
  assert.match(buildProactiveFollowUpBriefingPrompt(sampleFollowUp, 0, 'en'), /without stiff "\[Title\] \/ \[Summary\]" template headers/);
});
