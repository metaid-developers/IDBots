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
const { LongTermTaskStore } = require('../dist-electron/main/longTermTaskStore.js');
const { OrchestrationStore } = require('../dist-electron/main/orchestrationStore.js');
const { TwinOrchestrationService } = require('../dist-electron/main/services/twinOrchestrationService.js');
Module._load = originalLoad;

function disposeTempStore(sqliteStore, dir) {
  try { sqliteStore?.close?.(); } catch { /* ignore */ }
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
}

async function createSqliteHarness() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'idbots-quick-card-cancel-'));
  const sqliteStore = await SqliteStore.create(dir);
  return { dir, sqliteStore, db: sqliteStore.getDatabase(), saveDb: sqliteStore.getSaveFunction() };
}

async function makeHarness() {
  const { dir, sqliteStore, db, saveDb } = await createSqliteHarness();
  const metabots = [
    { id: 1, name: 'AI_Sunny', metabot_type: 'twin', enabled: true, boss_global_metaid: 'idq1owner', skills: [] },
    { id: 22, name: 'Eleven', metabot_type: 'worker', enabled: true, boss_global_metaid: 'idq1owner', skills: [] },
  ];
  const ltStore = new LongTermTaskStore(db, saveDb);
  const orchStore = new OrchestrationStore(db, saveDb);
  const stoppedSessions = [];
  const pendingResolvers = new Map();
  const sessions = new Map([
    ['studio-main', { id: 'studio-main', sessionType: 'browser', assistantMode: true, metabotId: 1, status: 'idle' }],
  ]);
  let seq = 0;
  const orchService = new TwinOrchestrationService({
    orchestrationStore: orchStore,
    coworkStore: {
      getSession: (id) => sessions.get(id) ?? null,
      updateSession: (id, u) => {
        const s = sessions.get(id);
        if (s) Object.assign(s, u);
      },
      getLatestHumanMessageId: () => null,
    },
    coworkRunner: {
      stopSession: (sid) => {
        stoppedSessions.push(sid);
        const s = sessions.get(sid);
        if (s) s.status = 'idle';
        pendingResolvers.get(sid)?.('');
      },
      insertCrossSessionMessageAndQueue: () => ({ insert: { ok: true, message: {} }, runQueued: true }),
    },
    longTermTaskStore: () => ltStore,
    isStudioSourceSession: (sid) => sid === 'studio-main',
    getFocusedTaskForSession: () => null,
    onStudioWorkerTerminalState: () => true,
    directory: {
      getSession: (id) => sessions.get(id) ?? null,
      listMetabots: () => metabots,
      getOwnerGlobalMetaId: () => 'idq1owner',
    },
    getMetabotById: (id) => metabots.find((b) => b.id === id) ?? null,
    getWorkerWorkspace: () => dir,
    runWorkerTurn: async (params) => {
      seq += 1;
      const wsId = `ws-${params.metabotId}-${seq}`;
      sessions.set(wsId, { id: wsId, sessionType: 'standard', metabotId: params.metabotId, status: 'running' });
      await params.onSessionCreated(wsId);
      return await new Promise((resolve) => {
        pendingResolvers.set(wsId, resolve);
      });
    },
  });
  const settle = async () => {
    for (const resolve of pendingResolvers.values()) resolve('done');
    await new Promise((r) => setTimeout(r, 30));
  };
  return { dir, sqliteStore, ltStore, orchStore, orchService, stoppedSessions, settle };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('WTL3-H3: abandoning a delegation via twin_task_cancel finalizes its auto-generated quick card', async () => {
  const h = await makeHarness();
  try {
    const run1 = await h.orchService.delegateLocalWorker('studio-main', {
      workerMetabotId: 22,
      objective: 'Draft mobile design v1',
      idempotencyKey: 'h3-abandon-1',
    });
    await sleep(20);
    const cardId = run1.task.longtermTaskId;
    assert.ok(cardId, 'delegation created its quick card');
    assert.equal(h.ltStore.getTask(cardId).stage, 'active');

    // The Twin's `twin_task_cancel` tool is the abandon-intent path: the card
    // must be finalized together with the orchestration task.
    const cancelled = h.orchService.cancelTask('studio-main', run1.task.id, { supersedeQuickCard: true });
    assert.equal(cancelled.status, 'cancelled');
    assert.ok(h.stoppedSessions.length >= 1, 'live worker session stopped');

    const card = h.ltStore.getTask(cardId);
    assert.equal(card.stage, 'cancelled', 'quick card finalized (was orphaned active before WTL3-H3)');
    assert.equal(card.taskKind, 'quick');
    assert.ok(
      JSON.stringify(card.events).includes('随单收口快卡'),
      'card journal records the abandon-intent close',
    );

    // Idempotent: cancelling again must not throw and must keep the card
    // cancelled (the store refuses already-terminal cards).
    const again = h.orchService.cancelTask('studio-main', run1.task.id, { supersedeQuickCard: true });
    assert.equal(again.status, 'cancelled');
    assert.equal(h.ltStore.getTask(cardId).stage, 'cancelled');
  } finally {
    await h.settle();
    disposeTempStore(h.sqliteStore, h.dir);
  }
});

test('WTL3-H3: cancelTask without the flag keeps the quick card reusable (mid-flight supersede contract)', async () => {
  const h = await makeHarness();
  try {
    const run1 = await h.orchService.delegateLocalWorker('studio-main', {
      workerMetabotId: 22,
      objective: 'Generate 2 badge candidates',
      idempotencyKey: 'h3-noflag-1',
    });
    await sleep(20);
    const cardId = run1.task.longtermTaskId;
    assert.ok(cardId);

    // Default (no options): legacy behavior — the card stays active. The
    // mid-flight supersede loop cancels an orchestration run of a card it
    // then REUSES in place, so it must never pass the flag.
    h.orchService.cancelTask('studio-main', run1.task.id);
    assert.equal(h.orchStore.getTask(run1.task.id).status, 'cancelled');

    const card = h.ltStore.getTask(cardId);
    assert.equal(card.stage, 'active', 'quick card NOT closed without the flag');
    assert.equal(card.subtasks[0].status, 'in_progress');
  } finally {
    await h.settle();
    disposeTempStore(h.sqliteStore, h.dir);
  }
});

test('WTL3-H3: the flag never touches non-quick (project) cards', async () => {
  const h = await makeHarness();
  try {
    const projectCreated = h.ltStore.createUnifiedTask(
      {
        title: 'WTL3 project parent',
        goal: 'multi-step project card that must never be auto-closed',
        subtasks: [
          { title: 'step one', description: 'bound to the delegation', assigneeMetabotId: 22 },
        ],
        activateImmediately: true,
      },
      'twin',
      'project',
    );
    assert.ok(projectCreated.ok, JSON.stringify(projectCreated));
    const projectId = projectCreated.value.id;
    const projectSubId = projectCreated.value.subtasks[0].id;

    // Delegate explicitly onto the project card.
    const run1 = await h.orchService.delegateLocalWorker('studio-main', {
      workerMetabotId: 22,
      objective: 'Execute project step one',
      idempotencyKey: 'h3-project-1',
      longtermTaskId: projectId,
      longtermSubtaskId: projectSubId,
    });
    await sleep(20);
    assert.equal(run1.task.longtermTaskId, projectId, 'orchestration task bound to the project card');

    h.orchService.cancelTask('studio-main', run1.task.id, { supersedeQuickCard: true });
    assert.equal(h.orchStore.getTask(run1.task.id).status, 'cancelled');

    const projectCard = h.ltStore.getTask(projectId);
    assert.equal(projectCard.stage, 'active', 'project card untouched');
    assert.equal(projectCard.taskKind, 'project');
    assert.equal(
      JSON.stringify(projectCard.events).includes('随单收口快卡'),
      false,
      'no card-close journal entry on project cards',
    );
  } finally {
    await h.settle();
    disposeTempStore(h.sqliteStore, h.dir);
  }
});

test('WTL3-H3 follow-up: a stale cancel must not close a card another live run still owns', async () => {
  const h = await makeHarness();
  try {
    const run1 = await h.orchService.delegateLocalWorker('studio-main', {
      workerMetabotId: 22,
      objective: 'First run on the quick card',
      idempotencyKey: 'h3-stale-1',
    });
    await sleep(20);
    const cardId = run1.task.longtermTaskId;
    const card0 = h.ltStore.getTask(cardId);
    assert.equal(card0.stage, 'active');

    // Mid-flight supersede contract: the old run is cancelled WITHOUT the flag
    // and the card stays reusable in place.
    h.orchService.cancelTask('studio-main', run1.task.id);
    assert.equal(h.orchStore.getTask(run1.task.id).status, 'cancelled');

    // A newer delegation binds a LIVE run onto the same card + subtask.
    const run2 = await h.orchService.delegateLocalWorker('studio-main', {
      workerMetabotId: 22,
      objective: 'Second run reusing the same card',
      idempotencyKey: 'h3-stale-2',
      longtermTaskId: cardId,
      longtermSubtaskId: card0.subtasks[0].id,
    });
    await sleep(20);
    assert.equal(run2.task.longtermTaskId, cardId, 'second run bound to the same card');
    assert.ok(
      ['planning', 'running', 'review'].includes(h.orchStore.getTask(run2.task.id).status),
      'second run is live',
    );

    // The stale abandon-intent cancel of the already-terminal first run must
    // NOT finalize a card the live second run still owns.
    h.orchService.cancelTask('studio-main', run1.task.id, { supersedeQuickCard: true });
    const card = h.ltStore.getTask(cardId);
    assert.equal(card.stage, 'active', 'card still owned by the live second run');
    assert.equal(
      JSON.stringify(card.events).includes('随单收口快卡'),
      false,
      'no card-close journal entry from the stale cancel',
    );
  } finally {
    await h.settle();
    disposeTempStore(h.sqliteStore, h.dir);
  }
});

test('invalid Studio steps neither create quick cards nor supersede running work', async () => {
  const h = await makeHarness();
  try {
    const dispatch = input => h.orchService.delegateLocalWorker('studio-main', {
      workerMetabotId: 22, objective: 'Draft', ...input,
    });
    await assert.rejects(dispatch({ stepId: 'missing' }), /ORCHESTRATION_STEP_NOT_FOUND/);
    assert.equal(h.ltStore.listBoard().cards.length, 0);
    const first = await dispatch({ idempotencyKey: 'original' });
    await assert.rejects(dispatch({ stepId: 'missing' }), /ORCHESTRATION_STEP_NOT_FOUND/);
    await assert.rejects(dispatch({ taskId: first.task.id, stepId: 'missing' }), /ORCHESTRATION_STEP_NOT_FOUND/);
    const replay = await dispatch({ idempotencyKey: 'original' });
    assert.equal(replay.attempt.id, first.attempt.id);
    assert.equal(h.ltStore.listBoard().cards.length, 1);
    assert.deepEqual(h.stoppedSessions, []);
  } finally {
    await h.settle();
    disposeTempStore(h.sqliteStore, h.dir);
  }
});
