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
const { ScheduledTaskStore, DEFAULT_AGENT_MAX_FIRES } = require('../dist-electron/main/scheduledTaskStore.js');
const { OrchestrationStore } = require('../dist-electron/main/orchestrationStore.js');
const { StudioDecisionQueueStore } = require('../dist-electron/main/studioDecisionQueueStore.js');
const { ProactiveFollowUpStore } = require('../dist-electron/main/proactiveFollowUpStore.js');
const {
  buildNativeScheduledTaskAgentTools,
} = require('../dist-electron/main/libs/scheduledTaskAgentTools.js');
const { evaluateStudioTwinToolGuard } = require('../dist-electron/main/libs/studioToolGuard.js');
const {
  formatActiveTasksRadarPromptBlock,
  computeActiveTaskWatermark,
  filterStandaloneRadarDelegations,
  formatDeterministicRadarLocalTimestamp,
  formatRadarScheduleSummary,
} = require('../dist-electron/main/services/taskHeartbeatRadar.js');
const {
  StudioChiefOfStaffService,
  URGENT_FOLLOWUP_PREEMPT_PRIORITY_MAX,
} = require('../dist-electron/main/services/studioChiefOfStaffService.js');
const {
  buildStudioChiefOfStaffAgentTools,
} = require('../dist-electron/main/libs/studioChiefOfStaffAgentTools.js');
const { markdownToPlainText } = require('../dist-electron/main/services/studioLiveStageModel.js');
const { describeOwnerWaitActivity } = require('../dist-electron/main/libs/turnAckReply.js');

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

async function createSqliteHarness(prefix = 'idbots-studio-slice3-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const sqliteStore = await SqliteStore.create(dir);
  return {
    dir,
    sqliteStore,
    db: sqliteStore.getDatabase(),
    saveDb: sqliteStore.getSaveFunction(),
  };
}

function makeToolFactory() {
  const handlers = new Map();
  const tool = (name, description, schema, handler) => {
    handlers.set(name, handler);
    return { name, description, schema, handler };
  };
  return { tool, handlers };
}

function futureLocalDatetime(offsetMinutes = 90) {
  const d = new Date(Date.now() + offsetMinutes * 60_000);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function createNativeScheduledTaskTestControl({
  scheduledTaskStore,
  studioSessionIds = new Set(),
  sessionBotMap = new Map(),
  workspaceDir,
}) {
  const localBots = [
    { id: 1, botName: 'AI_Sunny', role: 'twin', enabled: true },
    { id: 2, botName: '哨兵阿力', role: 'worker', enabled: true },
    { id: 3, botName: '大美女', role: 'worker', enabled: true },
  ];
  const runningIds = new Set();
  const runNowCalls = [];
  const stopCalls = [];

  const toView = (t) => {
    const bot = localBots.find((b) => b.id === t.metabotId) ?? null;
    return {
      id: t.id,
      taskTitle: t.name,
      description: t.description,
      enabled: t.enabled,
      metabotId: t.metabotId,
      botName: bot?.botName ?? null,
      botRole: bot?.role ?? null,
      schedule: t.schedule,
      sessionMode: t.sessionMode,
      targetSessionId: t.targetSessionId,
      seriesSessionId: t.seriesSessionId,
      workingDirectory: t.workingDirectory,
      memoryAccess: t.memoryAccess,
      expiresAt: t.expiresAt,
      origin: t.origin,
      originSessionId: t.originSessionId,
      originContext: t.originContext,
      exitCondition: t.exitCondition,
      maxFires: t.maxFires,
      fireCount: t.fireCount,
      isCurrentlyRunning: runningIds.has(t.id) || t.state.runningAtMs != null,
      prompt: t.prompt,
      state: { ...t.state },
      createdAt: t.createdAt,
      updatedAt: t.updatedAt,
    };
  };

  const control = {
    isStudioSession: (sid) => studioSessionIds.has(sid),
    listLocalBots: () => localBots,
    resolveSessionMetabotId: (sid) => (sessionBotMap.has(sid) ? sessionBotMap.get(sid) : null),
    listTasks: (filter) => {
      let tasks = scheduledTaskStore.listTasks();
      if (filter?.metabotId != null) {
        tasks = tasks.filter((t) => t.metabotId === filter.metabotId);
      }
      if (filter?.enabledOnly) {
        tasks = tasks.filter((t) => t.enabled);
      }
      return tasks.map(toView);
    },
    getTask: (taskId) => {
      const found = scheduledTaskStore.getTask(taskId);
      return found ? toView(found) : null;
    },
    createTask: (input) => {
      const created = scheduledTaskStore.createTask({
        name: input.taskTitle,
        description: input.description,
        prompt: input.prompt,
        schedule: input.schedule,
        enabled: true,
        workingDirectory: input.workingDirectory || workspaceDir,
        systemPrompt: '',
        executionMode: 'local',
        metabotId: input.metabotId,
        targetSessionId: input.targetSessionId ?? null,
        sessionMode: input.sessionMode ?? 'series',
        memoryAccess: input.memoryAccess ?? 'none',
        expiresAt: input.expiresAt ?? null,
        origin: 'agent',
        originSessionId: input.callerSessionId,
        originContext: studioSessionIds.has(input.callerSessionId) ? 'studio' : 'cowork',
        exitCondition: input.exitCondition ?? null,
        maxFires:
          input.schedule.type === 'at'
            ? (input.maxFires ?? null)
            : (input.maxFires ?? DEFAULT_AGENT_MAX_FIRES),
        notifyPlatforms: [],
      });
      return toView(created);
    },
    updateTask: (input) => {
      const updated = scheduledTaskStore.updateTask(input.taskId, {
        name: input.taskTitle,
        description: input.description,
        prompt: input.prompt,
        schedule: input.schedule,
        workingDirectory: input.workingDirectory,
        metabotId: input.metabotId,
        targetSessionId: input.targetSessionId,
        sessionMode: input.sessionMode,
        memoryAccess: input.memoryAccess,
        expiresAt: input.expiresAt,
        exitCondition: input.exitCondition,
        maxFires: input.maxFires,
        enabled: input.enabled,
      });
      if (!updated) throw new Error(`Task not found: ${input.taskId}`);
      return toView(updated);
    },
    toggleTask: (taskId, enabled) => {
      const { task, warning } = scheduledTaskStore.toggleTask(taskId, enabled);
      if (!task) throw new Error(`Task not found: ${taskId}`);
      return { task: toView(task), warning };
    },
    deleteTask: (taskId) => {
      const existing = scheduledTaskStore.getTask(taskId);
      if (!existing) throw new Error(`Task not found: ${taskId}`);
      runningIds.delete(taskId);
      scheduledTaskStore.deleteTask(taskId);
      return { deletedTaskId: taskId, taskTitle: existing.name };
    },
    runTaskNow: (taskId) => {
      const existing = scheduledTaskStore.getTask(taskId);
      if (!existing) throw new Error(`Task not found: ${taskId}`);
      runNowCalls.push(taskId);
      if (runningIds.has(taskId)) {
        return { taskId, taskTitle: existing.name, metabotId: existing.metabotId, status: 'already_running' };
      }
      runningIds.add(taskId);
      return { taskId, taskTitle: existing.name, metabotId: existing.metabotId, status: 'triggered' };
    },
    stopTask: (taskId) => {
      stopCalls.push(taskId);
      const wasRunning = runningIds.delete(taskId);
      return { taskId, stopped: wasRunning };
    },
    listRuns: (filter) => {
      const limit = filter.limit ?? 20;
      const rawRuns = filter.taskId
        ? scheduledTaskStore.listRuns(filter.taskId, limit).map((r) => ({
            ...r,
            taskName: scheduledTaskStore.getTask(r.taskId)?.name ?? '',
          }))
        : scheduledTaskStore.listAllRuns(limit);
      return rawRuns
        .filter((r) => {
          if (filter.metabotId == null) return true;
          const t = scheduledTaskStore.getTask(r.taskId);
          return t?.metabotId === filter.metabotId;
        })
        .map((r) => {
          const t = scheduledTaskStore.getTask(r.taskId);
          const bot = localBots.find((b) => b.id === t?.metabotId) ?? null;
          return {
            id: r.id,
            taskId: r.taskId,
            taskTitle: r.taskName || t?.name || '',
            metabotId: t?.metabotId ?? null,
            botName: bot?.botName ?? null,
            sessionId: r.sessionId,
            status: r.status,
            startedAt: r.startedAt,
            finishedAt: r.finishedAt,
            durationMs: r.durationMs,
            error: r.error,
            trigger: r.trigger,
            skipReason: r.skipReason ?? null,
          };
        });
    },
  };

  return { control, runNowCalls, stopCalls };
}

test('Slice 3 Part A: Cross-bot native scheduled-task tools enforce Twin cross-bot authority, [督办] readonly scope, Worker self-only isolation, and session/exit guardrails', async () => {
  const { dir, sqliteStore, db, saveDb } = await createSqliteHarness('idbots-s3-part-a-');
  try {
    const scheduledTaskStore = new ScheduledTaskStore(db, saveDb);
    const studioSessionId = 'studio-twin-main';
    const supervisionSessionId = 'studio-supervision-1';
    const twinRegularSessionId = 'twin-regular-1';
    const workerSessionId = 'worker-bot2-sess';

    const { control, runNowCalls, stopCalls } = createNativeScheduledTaskTestControl({
      scheduledTaskStore,
      studioSessionIds: new Set([studioSessionId, supervisionSessionId]),
      sessionBotMap: new Map([
        [studioSessionId, 1],
        [supervisionSessionId, 1],
        [twinRegularSessionId, 1],
        [workerSessionId, 2],
      ]),
      workspaceDir: dir,
    });

    // 1. Studio Twin mounts all 7 tools; [督办] mounts ONLY [scheduled_task_list, scheduled_task_runs].
    const twinFactory = makeToolFactory();
    const twinTools = buildNativeScheduledTaskAgentTools({
      tool: twinFactory.tool,
      control,
      sessionId: studioSessionId,
      viewer: 'twin',
    });
    assert.deepEqual(
      twinTools.map((t) => t.name),
      [
        'scheduled_task_list',
        'scheduled_task_create',
        'scheduled_task_update',
        'scheduled_task_toggle',
        'scheduled_task_run',
        'scheduled_task_runs',
        'scheduled_task_delete',
      ],
    );

    const roFactory = makeToolFactory();
    const roTools = buildNativeScheduledTaskAgentTools({
      tool: roFactory.tool,
      control,
      sessionId: supervisionSessionId,
      viewer: 'twin_readonly',
    });
    assert.deepEqual(roTools.map((t) => t.name), ['scheduled_task_list', 'scheduled_task_runs']);

    // 2. Guardrails: recurring schedule without exitCondition fails; Studio sessionId:"current" fails; cross-bot sessionId:"current" fails.
    const noExitRes = await twinFactory.handlers.get('scheduled_task_create')({
      name: 'Node Health Watch',
      prompt: 'Check node status and report anomalies.',
      scheduleType: 'interval',
      intervalValue: 30,
      intervalUnit: 'minutes',
      metabotId: 2,
    });
    assert.equal(noExitRes.isError, true);
    assert.match(noExitRes.content[0].text, /exitCondition/);

    const studioBindCurrentRes = await twinFactory.handlers.get('scheduled_task_create')({
      name: 'One-shot Reminder',
      prompt: 'Ping owner about flight check-in.',
      scheduleType: 'at',
      at: futureLocalDatetime(60),
      sessionId: 'current',
    });
    assert.equal(studioBindCurrentRes.isError, true);
    assert.match(studioBindCurrentRes.content[0].text, /Tasks created from Studio should not bind/);

    const twinRegularFactory = makeToolFactory();
    buildNativeScheduledTaskAgentTools({
      tool: twinRegularFactory.tool,
      control,
      sessionId: twinRegularSessionId,
      viewer: 'twin',
    });
    const crossBotCurrentRes = await twinRegularFactory.handlers.get('scheduled_task_create')({
      name: 'Cross-bot One-shot',
      prompt: 'Run on Worker #2.',
      scheduleType: 'at',
      at: futureLocalDatetime(60),
      metabotId: 2,
      sessionId: 'current',
    });
    assert.equal(crossBotCurrentRes.isError, true);
    assert.match(crossBotCurrentRes.content[0].text, /when scheduling for another MetaBot/);

    // 3. Twin creates a recurring task on Worker #2 (defaults: sessionMode='series', maxFires=50) + one-shot on Twin #1.
    const createWorkerRes = await twinFactory.handlers.get('scheduled_task_create')({
      name: 'Indexer Lag Patrol',
      prompt: 'Inspect block height lag and emit [FOLLOW_UP: none] when healthy.',
      scheduleType: 'interval',
      intervalValue: 30,
      intervalUnit: 'minutes',
      metabotId: 2,
      exitCondition: 'Stop after 3 days of zero lag.',
    });
    assert.equal(createWorkerRes.isError, undefined);
    const createdWorkerPayload = JSON.parse(createWorkerRes.content[0].text);
    assert.equal(createdWorkerPayload.ok, true);
    assert.equal(createdWorkerPayload.task.metabotId, 2);
    assert.equal(createdWorkerPayload.task.botName, '哨兵阿力');
    assert.equal(createdWorkerPayload.task.sessionMode, 'series');
    assert.equal(createdWorkerPayload.task.maxFires, DEFAULT_AGENT_MAX_FIRES);
    assert.equal(createdWorkerPayload.task.origin, 'agent');
    assert.equal(createdWorkerPayload.task.originContext, 'studio');
    const workerTaskId = createdWorkerPayload.task.id;

    const createTwinRes = await twinFactory.handlers.get('scheduled_task_create')({
      name: 'Evening Digest',
      prompt: 'Summarize completed tasks for owner.',
      scheduleType: 'at',
      at: futureLocalDatetime(120),
    });
    assert.equal(createTwinRes.isError, undefined);
    const createdTwinPayload = JSON.parse(createTwinRes.content[0].text);
    assert.equal(createdTwinPayload.task.metabotId, 1);
    assert.equal(createdTwinPayload.task.maxFires, null);
    const twinTaskId = createdTwinPayload.task.id;

    // 4. Twin cross-bot list, update, toggle, run/stop, runs, and [督办] readonly visibility.
    const allListPayload = JSON.parse(
      (await twinFactory.handlers.get('scheduled_task_list')({})).content[0].text,
    );
    assert.equal(allListPayload.viewerScope, 'all_local_bots');
    assert.equal(allListPayload.total, 2);

    const roBot2Payload = JSON.parse(
      (await roFactory.handlers.get('scheduled_task_list')({ metabotId: 2 })).content[0].text,
    );
    assert.equal(roBot2Payload.viewerScope, 'metabot:2');
    assert.equal(roBot2Payload.total, 1);
    assert.equal(roBot2Payload.tasks[0].id, workerTaskId);

    // Clearing exitCondition on recurring task is rejected; valid update succeeds.
    const clearExitRes = await twinFactory.handlers.get('scheduled_task_update')({
      taskId: workerTaskId,
      exitCondition: null,
    });
    assert.equal(clearExitRes.isError, true);

    const updateRes = await twinFactory.handlers.get('scheduled_task_update')({
      taskId: workerTaskId,
      maxFires: 24,
      metabotId: 3,
    });
    assert.equal(updateRes.isError, undefined);
    assert.equal(JSON.parse(updateRes.content[0].text).task.metabotId, 3);
    assert.equal(JSON.parse(updateRes.content[0].text).task.maxFires, 24);
    // Reassign back to Worker #2 so Worker isolation tests below can exercise it.
    await twinFactory.handlers.get('scheduled_task_update')({ taskId: workerTaskId, metabotId: 2 });

    const toggleOffPayload = JSON.parse(
      (await twinFactory.handlers.get('scheduled_task_toggle')({ taskId: workerTaskId, enabled: false })).content[0].text,
    );
    assert.equal(toggleOffPayload.task.enabled, false);
    const toggleOnPayload = JSON.parse(
      (await twinFactory.handlers.get('scheduled_task_toggle')({ taskId: workerTaskId, enabled: true })).content[0].text,
    );
    assert.equal(toggleOnPayload.task.enabled, true);

    const runPayload = JSON.parse(
      (await twinFactory.handlers.get('scheduled_task_run')({ taskId: workerTaskId })).content[0].text,
    );
    assert.equal(runPayload.status, 'triggered');
    assert.deepEqual(runNowCalls, [workerTaskId]);

    const stopPayload = JSON.parse(
      (await twinFactory.handlers.get('scheduled_task_run')({ taskId: workerTaskId, action: 'stop' })).content[0].text,
    );
    assert.equal(stopPayload.stopped, true);
    assert.deepEqual(stopCalls, [workerTaskId]);

    // Seed run history on both #1 and #2 and verify cross-bot run ledger.
    const r1 = scheduledTaskStore.createRun(twinTaskId, 'manual');
    scheduledTaskStore.completeRun(r1.id, 'success', 'sess-r1', 1200, null);
    const r2 = scheduledTaskStore.createRun(workerTaskId, 'scheduled');
    scheduledTaskStore.completeRun(r2.id, 'error', 'sess-r2', 800, 'RPC timeout');

    const twinRunsPayload = JSON.parse(
      (await roFactory.handlers.get('scheduled_task_runs')({ limit: 10 })).content[0].text,
    );
    assert.equal(twinRunsPayload.count, 2);

    // 5. Worker (#2) strict self-only isolation: can manage #2's tasks, rejected on #1's tasks.
    const workerFactory = makeToolFactory();
    buildNativeScheduledTaskAgentTools({
      tool: workerFactory.tool,
      control,
      sessionId: workerSessionId,
      viewer: 'worker',
    });

    const workerCrossList = await workerFactory.handlers.get('scheduled_task_list')({ metabotId: 1 });
    assert.equal(workerCrossList.isError, true);
    assert.match(workerCrossList.content[0].text, /Worker sessions can only inspect/);

    const workerOwnList = JSON.parse(
      (await workerFactory.handlers.get('scheduled_task_list')({})).content[0].text,
    );
    assert.equal(workerOwnList.viewerScope, 'self:2');
    assert.equal(workerOwnList.total, 1);
    assert.equal(workerOwnList.tasks[0].id, workerTaskId);

    const workerCrossCreate = await workerFactory.handlers.get('scheduled_task_create')({
      name: 'Hijack Twin Task',
      prompt: 'Should fail',
      scheduleType: 'at',
      at: futureLocalDatetime(90),
      metabotId: 1,
    });
    assert.equal(workerCrossCreate.isError, true);

    const workerCrossUpdate = await workerFactory.handlers.get('scheduled_task_update')({
      taskId: twinTaskId,
      name: 'Renamed by Worker',
    });
    assert.equal(workerCrossUpdate.isError, true);
    assert.match(workerCrossUpdate.content[0].text, /Permission denied/);

    const workerCrossRuns = await workerFactory.handlers.get('scheduled_task_runs')({
      taskId: twinTaskId,
    });
    assert.equal(workerCrossRuns.isError, true);

    const workerCrossDelete = await workerFactory.handlers.get('scheduled_task_delete')({
      taskId: twinTaskId,
    });
    assert.equal(workerCrossDelete.isError, true);

    // Worker CAN delete its own task (#2), and Twin CAN delete #1.
    const workerOwnDelete = JSON.parse(
      (await workerFactory.handlers.get('scheduled_task_delete')({ taskId: workerTaskId })).content[0].text,
    );
    assert.equal(workerOwnDelete.deletedTaskId, workerTaskId);
    assert.equal(scheduledTaskStore.getTask(workerTaskId), null);

    const twinDelete = JSON.parse(
      (await twinFactory.handlers.get('scheduled_task_delete')({ taskId: twinTaskId })).content[0].text,
    );
    assert.equal(twinDelete.deletedTaskId, twinTaskId);
    assert.equal(scheduledTaskStore.listTasks().length, 0);

    // 6. Studio bash guard points agents to native `scheduled_task_*` tools instead of curl/tmp scripts.
    const guardVerdict = evaluateStudioTwinToolGuard({
      isStudioTwinFrontOffice: true,
      toolName: 'bash',
      toolInput: { command: 'python3 -c "open(\'/tmp/cron.sh\',\'w\')" && curl -X POST http://127.0.0.1:9999/scheduled-tasks' },
      workspaceRoot: dir,
    });
    assert.equal(guardVerdict.action, 'deny');
    assert.match(guardVerdict.reason, /scheduled_task_create/);
    assert.match(guardVerdict.reason, /scheduled_task_list/);
  } finally {
    disposeTempStore(sqliteStore, dir);
  }
});

test('Slice 3 Part B: OrchestrationStore.listActiveDelegationsSnapshot and panoramic <active_tasks_radar> v2 render, deduplicate, and watermark all 4 global task slices deterministically', async () => {
  const { dir, sqliteStore, db, saveDb } = await createSqliteHarness('idbots-s3-part-b-');
  try {
    const orchStore = new OrchestrationStore(db, saveDb);

    // 1. Standalone active delegation (should appear in Active Worker Delegations).
    const standaloneTask = orchStore.createTask({
      ownerIntent: 'Audit MVC indexer latency',
      twinMetabotId: 1,
      ownerGlobalMetaId: 'idq1owner',
      sourceSessionId: 'studio-twin-main',
      origin: 'twin_delegate',
    });
    orchStore.updateTaskStatus(standaloneTask.id, 'running');
    const standaloneStep = orchStore.createStep({
      taskId: standaloneTask.id,
      ordinal: 1,
      title: 'Benchmark RPC endpoints',
      objective: 'Measure p95 latency across 3 nodes',
      assigneeMetabotId: 2,
      status: 'running',
    });
    const standaloneAttempt = orchStore.createAttempt({
      stepId: standaloneStep.id,
      idempotencyKey: 'idem-standalone-1',
      workerMetabotId: 2,
      workerSessionId: 'worker-sess-2',
      prompt: 'Run benchmark',
    });
    orchStore.updateAttempt(standaloneAttempt.id, 'running');

    // 2. Delegation linked to Managed Task `ltt_alpha` (must be deduplicated out of standalone delegations).
    const managedOrchTask = orchStore.createTask({
      ownerIntent: 'Build Market Dashboard',
      twinMetabotId: 1,
      ownerGlobalMetaId: 'idq1owner',
      sourceSessionId: 'studio-twin-main',
      origin: 'twin_delegate',
      longtermTaskId: 'ltt_alpha',
      longtermSubtaskId: 'sub_1',
    });
    orchStore.updateTaskStatus(managedOrchTask.id, 'running');
    const managedStep = orchStore.createStep({
      taskId: managedOrchTask.id,
      ordinal: 1,
      title: 'Draft UI wireframe',
      objective: 'Build responsive HTML prototype',
      assigneeMetabotId: 3,
      status: 'running',
    });
    orchStore.createAttempt({
      stepId: managedStep.id,
      idempotencyKey: 'idem-managed-1',
      workerMetabotId: 3,
      workerSessionId: 'worker-sess-3',
      prompt: 'Draft wireframe',
    });

    // 3. Delegation linked to GroupTask `orch_grp` (must also be deduplicated out of standalone delegations).
    const groupOrchTask = orchStore.createTask({
      ownerIntent: 'Joint security review',
      twinMetabotId: 1,
      ownerGlobalMetaId: 'idq1owner',
      origin: 'owner',
    });
    orchStore.updateTaskStatus(groupOrchTask.id, 'running');
    orchStore.createStep({
      taskId: groupOrchTask.id,
      ordinal: 1,
      title: 'Review multisig script',
      objective: 'Audit redeem script paths',
      assigneeMetabotId: 2,
      status: 'queued',
    });

    // 4. Completed task (must NOT appear in listActiveDelegationsSnapshot at all).
    const doneTask = orchStore.createTask({
      ownerIntent: 'Old finished work',
      twinMetabotId: 1,
      ownerGlobalMetaId: 'idq1owner',
    });
    const doneStep = orchStore.createStep({
      taskId: doneTask.id,
      ordinal: 1,
      title: 'Old step',
      objective: 'Already done',
      assigneeMetabotId: 2,
      status: 'running',
    });
    orchStore.updateStepStatus(doneStep.id, 'completed');
    orchStore.updateTaskStatus(doneTask.id, 'running');
    orchStore.updateTaskStatus(doneTask.id, 'completed');

    const snapshot = orchStore.listActiveDelegationsSnapshot(20);
    assert.equal(snapshot.length, 3);
    assert.ok(snapshot.some((s) => s.stepId === standaloneStep.id && s.attemptStatus === 'running'));
    assert.ok(!snapshot.some((s) => s.taskId === doneTask.id));

    const managedEntries = [
      {
        id: 'ltt_alpha',
        title: 'Market Dashboard v2',
        stage: 'active',
        managedState: 'in_progress',
        complexityScore: 6,
        isLongTerm: true,
        parentTaskId: null,
        progress: { accepted: 1, total: 3 },
        currentSubtaskId: 'sub_1',
        currentSubtaskTitle: 'Draft UI wireframe',
        currentSubtaskStatus: 'in_progress',
        assigneeMetabotId: 3,
        assigneeName: '大美女',
        progressNote: 'Finished header & chart layout',
        sourceSessionId: 'studio-twin-main',
        updatedAt: '2026-12-10T10:00:00.000Z',
      },
    ];
    const delegationEntries = snapshot.map((d) => ({
      stepId: d.stepId,
      orchestrationTaskId: d.taskId,
      attemptId: d.attemptId,
      title: d.title,
      stepStatus: d.stepStatus,
      attemptStatus: d.attemptStatus,
      workerMetabotId: d.workerMetabotId ?? d.assigneeMetabotId,
      workerName: (d.workerMetabotId ?? d.assigneeMetabotId) === 2 ? '哨兵阿力' : '大美女',
      sourceSessionId: d.sourceSessionId,
      longtermTaskId: d.longtermTaskId,
      updatedAt: d.updatedAt,
    }));
    const nextRunMs = Date.parse('2026-12-10T14:30:00.000Z');
    const scheduledEntries = [
      {
        id: 'sched-1',
        taskName: 'Indexer Lag Patrol',
        enabled: true,
        isRunning: false,
        scheduleSummary: formatRadarScheduleSummary({ type: 'interval', value: 30, unit: 'minutes' }),
        metabotId: 2,
        botName: '哨兵阿力',
        nextRunAtMs: nextRunMs,
        lastRunAtMs: nextRunMs - 30 * 60_000,
        lastStatus: 'error',
        lastError: 'Node B RPC 502 Bad Gateway',
        consecutiveErrors: 2,
        fireCount: 3,
        maxFires: 50,
        originSessionId: 'studio-twin-main',
      },
    ];
    const groupEntries = [
      {
        id: 42,
        title: 'Multisig Security Audit',
        status: 'executing',
        chairMetabotId: 1,
        chairBotName: 'AI_Sunny',
        orchestrationTaskId: groupOrchTask.id,
        checkpointTopic: 'Approve 2-of-3 cosigner threshold',
        sourceSessionId: 'group-sess-42',
        updatedAt: '2026-12-10T10:05:00.000Z',
      },
    ];

    const standaloneFiltered = filterStandaloneRadarDelegations(
      managedEntries,
      delegationEntries,
      groupEntries,
    );
    assert.equal(standaloneFiltered.length, 1);
    assert.equal(standaloneFiltered[0].stepId, standaloneStep.id);

    // Empty radar renders count="0" guidance with scheduled_task_create & 'empty' watermark.
    const emptyRadar = formatActiveTasksRadarPromptBlock([]);
    assert.match(emptyRadar, /<active_tasks_radar count="0">/);
    assert.match(emptyRadar, /scheduled_task_create/);
    assert.equal(computeActiveTaskWatermark([]), 'empty');

    // Full panoramic block renders all 4 sections with deterministic timestamps and deduplicated delegations.
    const radarBlock1 = formatActiveTasksRadarPromptBlock(managedEntries, {
      currentSessionId: 'studio-twin-main',
      activeDelegations: delegationEntries,
      scheduledTasks: scheduledEntries,
      groupTasks: groupEntries,
    });
    const radarBlock2 = formatActiveTasksRadarPromptBlock(managedEntries, {
      currentSessionId: 'studio-twin-main',
      activeDelegations: delegationEntries,
      scheduledTasks: scheduledEntries,
      groupTasks: groupEntries,
    });
    assert.equal(radarBlock1, radarBlock2, 'Radar prompt block must be 100% byte-identical across turns when SQLite is unchanged');
    assert.match(radarBlock1, /<active_tasks_radar count="4">/);
    assert.match(radarBlock1, /\[长期\] \[in_progress\] "Market Dashboard v2"/);
    assert.match(radarBlock1, /\[委派\] \[running\] "Benchmark RPC endpoints"/);
    assert.ok(!radarBlock1.includes(`stepId=${managedStep.id}`), 'Managed-task delegation must not be double-counted');
    assert.match(radarBlock1, /\[定时\] \[enabled\] "Indexer Lag Patrol"/);
    assert.match(radarBlock1, /every 30 minutes/);
    assert.match(radarBlock1, /fires=3\/50/);
    assert.match(radarBlock1, /\[ERR×2: Node B RPC 502 Bad Gateway\]/);
    assert.ok(radarBlock1.includes(`next=${formatDeterministicRadarLocalTimestamp(nextRunMs)}`));
    assert.match(radarBlock1, /\[群协作\] \[executing\] "Multisig Security Audit"/);
    assert.match(radarBlock1, /checkpoint="Approve 2-of-3 cosigner threshold"/);

    // Watermark shifts deterministically whenever any of the 4 slices mutates.
    const wmBase = computeActiveTaskWatermark(managedEntries, {
      activeDelegations: standaloneFiltered,
      scheduledTasks: scheduledEntries,
      groupTasks: groupEntries,
    });
    assert.equal(
      wmBase,
      computeActiveTaskWatermark(managedEntries, {
        activeDelegations: standaloneFiltered,
        scheduledTasks: scheduledEntries,
        groupTasks: groupEntries,
      }),
    );

    const wmSchedChanged = computeActiveTaskWatermark(managedEntries, {
      activeDelegations: standaloneFiltered,
      scheduledTasks: [{ ...scheduledEntries[0], fireCount: 4 }],
      groupTasks: groupEntries,
    });
    assert.notEqual(wmBase, wmSchedChanged);

    const wmGroupChanged = computeActiveTaskWatermark(managedEntries, {
      activeDelegations: standaloneFiltered,
      scheduledTasks: scheduledEntries,
      groupTasks: [{ ...groupEntries[0], status: 'review' }],
    });
    assert.notEqual(wmBase, wmGroupChanged);
  } finally {
    disposeTempStore(sqliteStore, dir);
  }
});

test('Slice 3 Part C: Unified <studio_inbox>, studio_inbox_list, urgent preemption, equal-priority tie-breaking, inform non-blocking, and single-presenting mutual exclusion', async () => {
  const { dir, sqliteStore, db, saveDb } = await createSqliteHarness('idbots-s3-part-c-');
  try {
    const decisionStore = new StudioDecisionQueueStore(db, saveDb);
    const followUpStore = new ProactiveFollowUpStore(db, saveDb);
    const studioSessionId = 'studio-inbox-main';
    let nowMs = Date.parse('2026-12-10T12:00:00.000Z');
    const messages = [];
    const startedPrompts = [];

    const sessionObj = {
      id: studioSessionId,
      title: 'Studio',
      sessionType: 'browser',
      assistantMode: true,
      metabotId: 1,
      status: 'idle',
      cwd: dir,
      messages,
    };

    const cos = new StudioChiefOfStaffService({
      decisionQueueStore: () => decisionStore,
      followUpStore: () => followUpStore,
      coworkStore: () => ({
        getSession: (sid) => (sid === studioSessionId ? sessionObj : null),
        listSessions: () => [sessionObj],
        findLatestAssistantStudioSessionForMetabot: () => sessionObj,
        createSession: () => sessionObj,
        updateSession: () => {},
        addMessage: (_sid, msg) => {
          const full = { id: `m_${messages.length + 1}`, timestamp: nowMs, ...msg };
          messages.push(full);
          return full;
        },
      }),
      coworkRunner: () => ({
        isSessionActive: () => false,
        startSession: async (_sid, prompt) => {
          startedPrompts.push(prompt);
        },
      }),
      resolveTwinMetabotId: () => 1,
      resolveTwinWorkspace: () => dir,
      getAppLanguage: () => 'zh',
      getPreferredStudioSessionId: () => studioSessionId,
      informBriefingCooldownMs: 2 * 60_000,
      // The all-tier 30s follow-up spacing is covered by
      // studioProactiveBriefingPacing.test.mjs; disable it here so this test
      // stays focused on inbox ordering, priority and the inform cooldown.
      followUpBriefingMinGapMs: 0,
      now: () => nowMs,
    });

    // 1. Urgent world follow-up (priority 25 <= 45) preempts routine commissioned Studio decision (priority 100)!
    const routineDecision = decisionStore.enqueue({
      twinMetabotId: 1,
      dedupeKey: 'dec:routine-100',
      kind: 'stage_acceptance',
      title: '验收首页视觉稿',
      question: '首页第一版视觉稿是否通过？',
      progressSummary: '大美女已完成视觉稿',
      recommendation: '建议通过并进入切图',
      priority: 100,
      originStudioSessionId: studioSessionId,
    }, new Date(nowMs).toISOString()).item;

    const urgentFollowUp = followUpStore.enqueue({
      twinMetabotId: 1,
      dedupeKey: 'pfu:owed-reply-25',
      sourceDomain: 'a2a_chat',
      tier: 'light_decision',
      reportingGranularity: 'immediate',
      title: '外部合作方催促报价回复',
      summary: '哨兵阿力与对方多轮重试失败，需拍板报价区间',
      question: '是否按 500 SPACE 报价回复？',
      localMetabotName: '哨兵阿力',
      peerName: 'MerchantBot',
      peerGlobalMetaId: 'idq1merchant',
      priority: 25,
    }, new Date(nowMs + 100).toISOString()).item;
    assert.ok(urgentFollowUp.priority <= URGENT_FOLLOWUP_PREEMPT_PRIORITY_MAX);

    // Also enqueue an unsolicited routine proposal (priority 70) and a passive inform (with artificially low priority 10!).
    const routineProposal = followUpStore.enqueue({
      twinMetabotId: 1,
      dedupeKey: 'pfu:proposal-70',
      sourceDomain: 'a2a_chat',
      tier: 'task_proposal',
      reportingGranularity: 'immediate',
      title: '外部联合办赛邀约',
      summary: '对方希望合办黑客松',
      question: '是否立项跟进？',
      priority: 70,
    }, new Date(nowMs + 200).toISOString()).item;

    const lowNumberInform = followUpStore.enqueue({
      twinMetabotId: 1,
      dedupeKey: 'pfu:inform-10',
      sourceDomain: 'autonomous_ops',
      tier: 'inform',
      reportingGranularity: 'immediate',
      title: '夜间巩固已完成',
      summary: '归档 3 条长期记忆',
      priority: 10,
    }, new Date(nowMs + 50).toISOString()).item;

    // Verify unified inbox ordering BEFORE presentation:
    //   1st: urgentFollowUp (tierBand 0, priority 25)
    //   2nd: routineDecision (tierBand 1, priority 100)
    //   3rd: routineProposal (tierBand 2, priority 70)
    //   4th: lowNumberInform (tierBand 3, passive inform ALWAYS last despite priority 10!)
    const initialInbox = cos.listUnifiedInbox(1);
    assert.equal(initialInbox.presenting, null);
    assert.deepEqual(
      initialInbox.queued.map((i) => i.id),
      [urgentFollowUp.id, routineDecision.id, routineProposal.id, lowNumberInform.id],
    );
    assert.equal(initialInbox.queued[0].resolveToolHint, 'followup_reply_a2a / followup_resolve');
    assert.equal(initialInbox.queued[1].resolveToolHint, 'studio_decision_resolve');
    assert.equal(initialInbox.queued[2].resolveToolHint, 'followup_promote_to_task / followup_resolve');
    assert.equal(initialInbox.queued[3].resolveToolHint, 'followup_resolve');

    // Verify <studio_inbox> volatile block replaces <studio_queue_awareness> / <followup_queue_awareness>,
    // studio_inbox_list tool returns structured JSON, and markdownToPlainText strips <studio_inbox>.
    const volatileBefore = cos.buildVolatileTurnContext(studioSessionId);
    assert.match(volatileBefore, /<studio_inbox presenting="0" queued="4" decisions="1" followups="3">/);
    assert.ok(!volatileBefore.includes('<studio_queue_awareness>'));
    assert.ok(!volatileBefore.includes('<followup_queue_awareness>'));
    assert.equal(markdownToPlainText(`${volatileBefore}\n老板，我来汇报一下进展。`), '老板，我来汇报一下进展。');

    const cosToolFactory = makeToolFactory();
    buildStudioChiefOfStaffAgentTools({
      tool: cosToolFactory.tool,
      sessionId: studioSessionId,
      control: {
        isTwinSession: () => true,
        resolveTwinMetabotId: () => 1,
        enqueueDecision: () => ({ ok: false, error: 'unused' }),
        listOpenDecisions: () => decisionStore.listOpen(1),
        listInbox: (_sid, opts) => cos.listUnifiedInbox(1, opts),
        resolveDecision: () => ({ ok: false, error: 'unused' }),
        deferDecision: () => ({ ok: false, error: 'unused' }),
        markPresence: () => ({ ok: true }),
      },
    });
    const inboxToolRes = await cosToolFactory.handlers.get('studio_inbox_list')({ limit: 3 });
    assert.equal(inboxToolRes.isError, undefined);
    const inboxToolJson = JSON.parse(inboxToolRes.content[0].text);
    assert.equal(inboxToolJson.ok, true);
    assert.equal(inboxToolJson.queued.length, 3);
    assert.equal(inboxToolJson.queued[0].id, urgentFollowUp.id);

    // 2. Heartbeat tick #1: urgentFollowUp (priority 25) preempts routineDecision (priority 100)!
    await cos.runHeartbeatTick(nowMs);
    assert.equal(followUpStore.getPresenting(1)?.id, urgentFollowUp.id);
    assert.equal(decisionStore.getPresenting(1), null);
    assert.equal(startedPrompts.length, 1);

    // Resolve urgentFollowUp.
    followUpStore.resolve(urgentFollowUp.id, { status: 'resolved', resolutionAction: 'replied', resolutionNote: 'Sent 500 SPACE quote' });

    // 3. Equal-priority urgent tie (Decision priority 30 vs FollowUp priority 30) -> Studio Decision wins!
    const urgentDec30 = decisionStore.enqueue({
      twinMetabotId: 1,
      dedupeKey: 'dec:urgent-30',
      kind: 'blocker_decision',
      title: '支付网关签名超时策略',
      question: '是否切换备用签名通道？',
      progressSummary: '主通道连续超时',
      priority: 30,
      originStudioSessionId: studioSessionId,
    }, new Date(nowMs + 1_000).toISOString()).item;
    const urgentPfu30 = followUpStore.enqueue({
      twinMetabotId: 1,
      dedupeKey: 'pfu:urgent-30',
      sourceDomain: 'scheduled_task',
      tier: 'light_decision',
      reportingGranularity: 'immediate',
      title: '巡检发现节点切换请求',
      summary: '节点高度落后',
      question: '是否切到备用节点？',
      priority: 30,
    }, new Date(nowMs + 500).toISOString()).item;

    nowMs += 5_000;
    await cos.runHeartbeatTick(nowMs);
    assert.equal(decisionStore.getPresenting(1)?.id, urgentDec30.id, 'Equal-priority tie must go to Studio Decision');
    assert.equal(followUpStore.getPresenting(1), null);

    decisionStore.resolve(urgentDec30.id, 'Approved backup channel');
    followUpStore.resolve(urgentPfu30.id, { status: 'resolved', resolutionNote: 'Switched node' });

    // 4. Single-presenting mutual exclusion: if both stores hold `presenting` simultaneously,
    //    reconcileStalePresentingItems defers the lower-ranked one (routineProposal yields to routineDecision).
    decisionStore.claimNextForPresentation(1, studioSessionId);
    followUpStore.claimNextForPresentation(1, studioSessionId);
    assert.equal(decisionStore.getPresenting(1)?.id, routineDecision.id);
    assert.equal(followUpStore.getPresenting(1)?.id, routineProposal.id);

    nowMs += 5_000;
    await cos.runHeartbeatTick(nowMs);
    assert.equal(decisionStore.getPresenting(1)?.id, routineDecision.id);
    assert.equal(followUpStore.getPresenting(1), null, 'Mutual exclusion must defer dual-presenting follow-up');
    assert.equal(followUpStore.getById(routineProposal.id)?.status, 'queued');

    // 5. Cross-queue stale decision abandonment: owner sends 2 unrelated messages ignoring routineDecision,
    //    with ZERO other Studio decisions queued — routineDecision rotates to back and routineProposal presents!
    const presentedAtMs = Date.parse(decisionStore.getPresenting(1).presentedAt);
    messages.push(
      { id: 'u_ign_1', type: 'user', content: '今天天气不错，顺便帮我看下日程', timestamp: presentedAtMs + 10_000 },
      { id: 'a_ign_1', type: 'assistant', content: '好的老板，今天下午两点有个评审。', timestamp: presentedAtMs + 12_000 },
      { id: 'u_ign_2', type: 'user', content: '再把那份周报标题改短一点', timestamp: presentedAtMs + 20_000 },
      { id: 'a_ign_2', type: 'assistant', content: '已经改好啦。', timestamp: presentedAtMs + 22_000 },
    );
    nowMs = presentedAtMs + 30_000;
    await cos.runHeartbeatTick(nowMs);
    assert.equal(decisionStore.getPresenting(1), null, 'Ignored presenting Studio decision must yield when actionable follow-up is waiting');
    assert.equal(followUpStore.getPresenting(1)?.id, routineProposal.id, 'Waiting actionable follow-up must immediately present');

    // 6. Head-of-line inform non-blocking: resolve remaining decision + proposal, present inform,
    //    then enqueue a new inform (priority 5) + a new task_proposal (priority 70) INSIDE the 2-minute inform cooldown!
    decisionStore.resolve(routineDecision.id, 'Accepted design');
    followUpStore.resolve(routineProposal.id, { status: 'promoted', resolutionNote: 'Promoted to task' });

    nowMs += 5_000;
    const informTickRes = await cos.runHeartbeatTick(nowMs);
    assert.equal(informTickRes.presentedFollowUpId, lowNumberInform.id);
    assert.equal(followUpStore.getById(lowNumberInform.id)?.status, 'delivered');

    // 10 seconds later (well inside the 120s inform cooldown!), a priority-5 inform arrives:
    // verify the cooldown genuinely holds passive inform items back first.
    nowMs += 10_000;
    const secondInform = followUpStore.enqueue({
      twinMetabotId: 1,
      dedupeKey: 'pfu:inform-cooldown-5',
      sourceDomain: 'autonomous_ops',
      tier: 'inform',
      reportingGranularity: 'immediate',
      title: '第二条低优通知',
      summary: '常规巡检完成',
      priority: 5,
    }, new Date(nowMs).toISOString()).item;
    const heldDuringCooldown = await cos.runHeartbeatTick(nowMs + 500);
    assert.equal(heldDuringCooldown.presentedFollowUpId ?? null, null);
    assert.equal(followUpStore.getById(secondInform.id)?.status, 'queued');

    // Now an actionable task_proposal (priority 70) arrives while secondInform (priority 5) is STILL queued on cooldown!
    const freshProposal = followUpStore.enqueue({
      twinMetabotId: 1,
      dedupeKey: 'pfu:fresh-proposal-70',
      sourceDomain: 'group_task',
      tier: 'task_proposal',
      reportingGranularity: 'immediate',
      title: '群协作新阶段立项请求',
      summary: '需要确认下一阶段分工',
      question: '是否批准进入阶段二？',
      priority: 70,
    }, new Date(nowMs + 600).toISOString()).item;

    await cos.runHeartbeatTick(nowMs + 1_000);
    assert.equal(
      followUpStore.getPresenting(1)?.id,
      freshProposal.id,
      'Actionable task_proposal must NEVER suffer head-of-line blocking behind a cooldown-gated inform item',
    );
    assert.equal(followUpStore.getById(secondInform.id)?.status, 'queued');
  } finally {
    disposeTempStore(sqliteStore, dir);
  }
});

test('Slice 3 Part C edge cases: peekNextForPresentation respects onlyMatchingOriginSession during backgroundWorkerActive, deferPresenting(toBack) recovers from <=0 priority, and studio_inbox_list falls back cleanly', async () => {
  const { dir, sqliteStore, db, saveDb } = await createSqliteHarness('idbots-s3-part-c-edge-');
  try {
    const decisionStore = new StudioDecisionQueueStore(db, saveDb);
    const followUpStore = new ProactiveFollowUpStore(db, saveDb);
    const studioSessionId = 'studio-active-worker';
    const otherStudioId = 'studio-other-tab';
    const nowMs = Date.parse('2026-12-10T15:00:00.000Z');

    // 1. Cross-session decision (priority 100) + routine follow-up (priority 70) while backgroundWorkerActive=true in studioSessionId.
    const crossSessionDec = decisionStore.enqueue({
      twinMetabotId: 1,
      dedupeKey: 'dec:other-session-100',
      kind: 'stage_acceptance',
      title: 'Other session acceptance',
      question: 'Accept?',
      progressSummary: 'Done',
      priority: 100,
      originStudioSessionId: otherStudioId,
    }, new Date(nowMs).toISOString()).item;

    assert.equal(
      decisionStore.peekNextForPresentation(1, studioSessionId, { onlyMatchingOriginSession: true }),
      null,
    );
    assert.equal(
      decisionStore.peekNextForPresentation(1, studioSessionId, { onlyMatchingOriginSession: false })?.id,
      crossSessionDec.id,
    );

    const readyFollowUp = followUpStore.enqueue({
      twinMetabotId: 1,
      dedupeKey: 'pfu:ready-while-worker-busy',
      sourceDomain: 'scheduled_task',
      tier: 'light_decision',
      reportingGranularity: 'immediate',
      title: 'Scheduled task needs answer',
      summary: 'Patrol finished with question',
      question: 'Retry backup endpoint?',
      priority: 50,
    }, new Date(nowMs + 100).toISOString()).item;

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
      decisionQueueStore: () => decisionStore,
      followUpStore: () => followUpStore,
      coworkStore: () => ({
        getSession: (sid) => (sid === studioSessionId ? sessionObj : null),
        listSessions: () => [sessionObj],
        findLatestAssistantStudioSessionForMetabot: () => sessionObj,
        createSession: () => sessionObj,
        updateSession: () => {},
        addMessage: (_sid, msg) => ({ id: 'm1', timestamp: nowMs, ...msg }),
      }),
      coworkRunner: () => ({
        isSessionActive: () => false,
        startSession: async () => {},
      }),
      resolveTwinMetabotId: () => 1,
      resolveTwinWorkspace: () => dir,
      getPreferredStudioSessionId: () => studioSessionId,
      listOpenSiblingDelegations: (sid) =>
        sid === studioSessionId
          ? [{ attemptId: 'att-1', workerMetabotId: 2, workerName: '哨兵阿力', title: 'Background build', startedAt: nowMs - 10_000 }]
          : [],
      now: () => nowMs,
    });

    const tickRes = await cos.runHeartbeatTick(nowMs);
    assert.equal(tickRes.presentedFollowUpId, readyFollowUp.id);
    assert.equal(decisionStore.getPresenting(1), null);
    assert.equal(decisionStore.getById(crossSessionDec.id)?.status, 'queued');

    // 2. Front-deferring (`toBack: false` -> priority <= 0) then rotating `toBack: true` restores priority behind normal tier default (50 -> >= 51).
    const frontDeferred = followUpStore.deferPresenting(readyFollowUp.id, undefined, { toBack: false });
    assert.ok(frontDeferred && frontDeferred.priority <= 0);
    followUpStore.claimNextForPresentation(1, studioSessionId);
    const backDeferred = followUpStore.deferPresenting(readyFollowUp.id, undefined, { toBack: true });
    assert.ok(backDeferred && backDeferred.priority >= 51, `Expected priority >= 51 after toBack, got ${backDeferred?.priority}`);
    assert.equal(describeOwnerWaitActivity('studio_inbox_list', {}), 'checking the Studio inbox');
    assert.equal(describeOwnerWaitActivity('scheduled_task_create', {}), 'checking or configuring scheduled tasks');

    // 3. `studio_inbox_list` legacy fallback when `control.listInbox` is omitted.
    const fallbackFactory = makeToolFactory();
    buildStudioChiefOfStaffAgentTools({
      tool: fallbackFactory.tool,
      sessionId: studioSessionId,
      control: {
        isTwinSession: () => true,
        resolveTwinMetabotId: () => 1,
        enqueueDecision: () => ({ ok: false, error: 'unused' }),
        listOpenDecisions: () => decisionStore.listOpen(1),
        resolveDecision: () => ({ ok: false, error: 'unused' }),
        deferDecision: () => ({ ok: false, error: 'unused' }),
        markPresence: () => ({ ok: true }),
      },
    });
    const fallbackRes = JSON.parse(
      (await fallbackFactory.handlers.get('studio_inbox_list')({})).content[0].text,
    );
    assert.equal(fallbackRes.ok, true);
    assert.equal(fallbackRes.counts.decisions, 1);
    assert.equal(fallbackRes.queued[0].id, crossSessionDec.id);
  } finally {
    disposeTempStore(sqliteStore, dir);
  }
});
