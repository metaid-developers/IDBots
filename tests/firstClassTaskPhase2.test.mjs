import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { SqliteStore } = require('../dist-electron/main/sqliteStore.js');
const { CoworkStore } = require('../dist-electron/main/coworkStore.js');
const { OrchestrationStore } = require('../dist-electron/main/orchestrationStore.js');
const { LongTermTaskStore } = require('../dist-electron/main/longTermTaskStore.js');
const { TwinOrchestrationService } = require('../dist-electron/main/services/twinOrchestrationService.js');
const { assessDelivery } = require('../dist-electron/main/services/twinVerification.js');
const { localAcceptanceForOwnerTurn } = require('../dist-electron/main/libs/studioLocalAcceptanceTurn.js');
const { requestLocalAcceptance } = require('../dist-electron/main/shared/studioLocalAcceptance.js');
const { StudioDecisionQueueStore } = require('../dist-electron/main/studioDecisionQueueStore.js');
const { runOrchestratorSkillTurn } = require('../dist-electron/main/services/orchestratorCoworkBridge.js');
const { buildLongTermTaskAgentTools } = require('../dist-electron/main/libs/longTermTaskAgentTools.js');

function makeToolHarness(control, sessionId) {
  const tools = new Map();
  const factory = (name, description, schema, handler) => {
    const entry = { name, description, schema, handler };
    tools.set(name, entry);
    return entry;
  };
  buildLongTermTaskAgentTools({ tool: factory, control, sessionId });
  const call = async (name, args = {}) => {
    const entry = tools.get(name);
    assert.ok(entry, `tool ${name} not registered`);
    const res = await entry.handler(args);
    const text = res?.content?.[0]?.text ?? '';
    return {
      isError: Boolean(res?.isError),
      text,
      json: (() => {
        try { return JSON.parse(text); } catch { return null; }
      })(),
    };
  };
  return { tools, call };
}

async function createTestWorld() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'idbots-task-p2-'));
  const sqliteStore = await SqliteStore.create(dir);
  const db = sqliteStore.getDatabase();
  const saveDb = sqliteStore.getSaveFunction();
  const coworkStore = new CoworkStore(db, saveDb);
  const orchestrationStore = new OrchestrationStore(db, saveDb);
  const bots = [
    { id: 1, name: 'AI_Sunny', enabled: true, metabot_type: 'twin', boss_global_metaid: 'owner-gmid', skills: [] },
    { id: 15, name: 'Builder阿码', enabled: true, metabot_type: 'worker', boss_global_metaid: 'owner-gmid', skills: [] },
    { id: 22, name: 'Eleven', enabled: true, metabot_type: 'worker', boss_global_metaid: 'owner-gmid', skills: [] },
  ];
  const taskStore = new LongTermTaskStore(db, saveDb, {
    resolveParticipants: (ids) =>
      ids.map((id) => {
        const bot = bots.find((b) => b.id === id);
        return { id, name: bot?.name ?? `#${id}`, avatar: null };
      }),
  });
  const dispose = () => {
    try { sqliteStore.close?.(); } catch {}
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  };
  return { dir, sqliteStore, coworkStore, orchestrationStore, taskStore, bots, dispose };
}

test('replaying begin after a DAG unlock preserves the supervision clock and parallel focus', async (t) => {
  const world = await createTestWorld();
  t.after(world.dispose);
  const store = world.taskStore;
  const twin = makeToolHarness({ store: () => store }, 'studio');
  const created = await twin.call('task_create', {
    title: 'Compare two drafts',
    subtasks: [
      { title: 'Review originals' },
      { title: 'Prepare preview', dependsOnOrdinals: [1], preferredChannel: 'owner_together' },
      { title: 'Check sources', dependsOnOrdinals: [1] },
    ],
  });
  assert.equal(created.isError, false, created.text);
  const { id, subtasks: [review, preview, sources] } = created.json;
  const accepted = await twin.call('task_subtask_accept', { subtaskId: review.id });
  assert.equal(accepted.isError, false, accepted.text);
  assert.equal(store.getTask(id).currentSubtaskId, sources.id);
  const start = store.getLatestSubtaskEventOfKinds(id, preview.id, ['began']);
  assert.ok(start);
  const before = store.getSubtask(preview.id);

  for (const channel of ['owner_together', undefined]) {
    const replay = await twin.call('longterm_subtask_begin', { subtaskId: preview.id, channel });
    assert.equal(replay.isError, false, replay.text);
    assert.equal(replay.json.status, 'in_progress');
  }
  assert.deepEqual(store.getLatestSubtaskEventOfKinds(id, preview.id, ['began']), start);
  assert.equal(store.hasTwinWorkAfter(id, preview.id, start.id), false);
  assert.deepEqual(store.getSubtask(preview.id), before);
  assert.equal(store.getTask(id).currentSubtaskId, sources.id);
});

test('begin respects pause and owner waits, and a channel edit after resumption is not a new start', async (t) => {
  const world = await createTestWorld();
  t.after(world.dispose);
  const store = world.taskStore;
  const { id, subtasks: [step] } = store.createUnifiedTask({ title: 'Verify final copy' }, 'twin').value;
  assert.ok(store.pauseTask(id, 'owner').ok);
  assert.equal(store.beginSubtask(step.id, 'twin').ok, false);
  assert.ok(store.activateTask(id, 'owner').ok);
  assert.ok(store.waitSubtask(step.id, { kind: 'owner', note: 'Which layout?' }, 'twin').ok);
  assert.equal(store.beginSubtask(step.id, 'twin').ok, false);
  assert.ok(store.unblockSubtask(step.id, 'owner', 'Layout B').ok);
  const changed = store.beginSubtask(step.id, 'twin', 'owner_together');
  assert.ok(changed.ok);
  assert.equal(changed.value.preferredChannel, 'owner_together');
  assert.equal(store.listEvents(id)[0].kind, 'replanned');
  assert.equal(store.getLatestSubtaskEventOfKinds(id, step.id, ['began', 'unblocked']).kind, 'unblocked');
  assert.equal(store.listEvents(id).filter(e => e.kind === 'began').length, 1);
});

async function ownerReview(t) {
  const { taskStore: store, dispose } = await createTestWorld();
  t.after(dispose);
  const task = store.createTask({
    title: 'Offline handoff', goal: 'Deliver the reviewed page', subtasks: [{ title: 'Final page' }],
  }, 'owner').value;
  const taskId = task.id;
  const subtaskId = task.subtasks[0].id;
  const evidence = [{ kind: 'file', uri: '/reports/final.html' }];
  assert.ok(store.activateTask(taskId, 'owner').ok);
  assert.ok(store.beginSubtask(subtaskId, 'twin').ok);
  assert.ok(store.proposeSubtask(subtaskId, { summary: 'Review the page', evidence }, 'twin').ok);
  const effects = [];
  const tools = (sessionId, isTwin = true) => makeToolHarness({
    store: () => store,
    resolveSessionIdentity: () => ({ isTwin, actor: isTwin ? 'twin' : 'worker:15' }),
    onTaskCompleted: () => effects.push('chapter'),
    onTaskStageChanged: () => effects.push('stage'),
  }, sessionId);
  return { store, tools, taskId, subtaskId, evidence, effects };
}

test('DC-49: after the owner closes the task, repeated accepts only read the original verdict', async (t) => {
  const { store, tools, taskId, subtaskId, effects } = await ownerReview(t);
  assert.ok(store.acceptSubtask(subtaskId, 'owner', 'Approved in Studio').ok);
  const before = store.getTask(taskId);
  assert.equal(before.stage, 'done');
  store.onTaskChanged(() => effects.push('store'));

  const legacy = await tools('studio').call('longterm_subtask_accept', { subtaskId, note: 'Follow-up' });
  assert.equal(legacy.isError, false, legacy.text);
  assert.equal(legacy.json.alreadyAccepted, true);
  assert.equal(legacy.json.taskStage, 'done');
  assert.equal(legacy.json.acceptedBy, 'owner');
  assert.equal(legacy.json.acceptedAt, before.subtasks[0].acceptedAt);
  assert.equal(legacy.json.noteRecorded, false);

  const next = await tools('resumed').call('task_subtask_accept', { subtaskId, ownerApprovedInChat: true });
  assert.equal(next.isError, false, next.text);
  assert.equal(next.json.alreadyAccepted, true);
  assert.equal(next.json.subtask.acceptedBy, 'owner');
  assert.deepEqual(next.json.unlockedSubtasks, []);
  assert.deepEqual(store.getTask(taskId), before);
  assert.deepEqual(effects, []);
});

test('a cancelled parent never produces a completion receipt for an earlier acceptance', async (t) => {
  const { store, tools, taskId, subtaskId, evidence, effects } = await ownerReview(t);
  assert.ok(store.addSubtask(taskId, { title: 'Remaining work' }, 'owner').ok);
  assert.ok(store.acceptSubtask(subtaskId, 'owner').ok);
  assert.ok(store.cancelTask(taskId, 'owner').ok);
  const twin = tools('studio');
  const accept = await twin.call('longterm_subtask_accept', { subtaskId });
  const complete = await twin.call('longterm_task_complete', { taskId, summary: 'Archive', evidence });
  assert.equal(accept.isError, true);
  assert.equal(complete.isError, true);
  assert.match(complete.text, /cannot complete from stage cancelled/);
  assert.deepEqual(effects, []);
});

test('DC-49: an additional goal verdict cannot claim that new evidence was saved after owner acceptance', async (t) => {
  const { store, tools, taskId, subtaskId, evidence, effects } = await ownerReview(t);
  assert.ok(store.acceptSubtask(subtaskId, 'owner').ok);
  const before = store.getTask(taskId);
  const twin = tools('studio');
  const goal = await twin.call('longterm_task_complete', {
    taskId, summary: 'Archive', evidence: [...evidence, { kind: 'dir', uri: '/reports' }],
  });
  assert.equal(goal.isError, true);
  assert.match(goal.text, /TASK_ALREADY_DONE.*evidence.*not recorded.*do not retry/i);
  for (const name of ['task_subtask_accept', 'longterm_subtask_accept']) {
    const changed = await twin.call(name, { subtaskId, ownerApprovedInChat: true, reportHtmlPath: '/reports/new.html' });
    assert.equal(changed.isError, true);
  }
  assert.deepEqual(store.getTask(taskId), before);
  assert.deepEqual(effects, []);
});

test('terminal receipts do not relax the Twin, delegation or final approval gates', async (t) => {
  const { store, tools, taskId, subtaskId, evidence, effects } = await ownerReview(t);
  const calls = [
    ['task_subtask_accept', { subtaskId, ownerApprovedInChat: true }],
    ['longterm_subtask_accept', { subtaskId }],
    ['longterm_task_complete', { taskId, summary: 'Archive', evidence }],
  ];
  const worker = tools('worker', false);
  const twin = tools('studio');
  for (const [name, args] of calls) {
    assert.match((await worker.call(name, args)).text, /FORBIDDEN/);
  }
  assert.ok(store.updateTask({ taskId, acceptanceDelegate: false }, 'owner').ok);
  assert.ok(store.acceptSubtask(subtaskId, 'owner').ok);
  assert.match((await twin.call('task_subtask_accept', { subtaskId })).text, /OWNER_RULING_REQUIRED/);
  for (const [name, args] of calls) {
    assert.match((await twin.call(name, args)).text, /FORBIDDEN/);
    assert.match((await worker.call(name, args)).text, /FORBIDDEN/);
  }
  assert.deepEqual(effects, []);
});

test('only completed tasks with an accepted target can return an acceptance receipt', async (t) => {
  const { store, tools, taskId, subtaskId, effects } = await ownerReview(t);
  const next = store.addSubtask(taskId, { title: 'Extra work' }, 'owner').value;
  assert.ok(store.acceptSubtask(subtaskId, 'owner').ok);
  const twin = tools('studio');
  const checkRefusal = async (id) => {
    const before = store.getTask(taskId);
    for (const name of ['longterm_subtask_accept', 'task_subtask_accept']) {
      const result = await twin.call(name, { subtaskId: id, ownerApprovedInChat: true });
      assert.equal(result.isError, true, result.text);
    }
    assert.deepEqual(store.getTask(taskId), before);
    assert.deepEqual(effects, []);
  };
  assert.equal(store.getTask(taskId).stage, 'active');
  await checkRefusal(subtaskId);
  assert.equal(store.getSubtask(next.id).status, 'pending');
  assert.ok(store.completeTask(taskId, 'owner').ok);
  assert.equal(store.getSubtask(next.id).status, 'skipped');
  await checkRefusal(next.id);
});

test('Phase 2 toolset: task_create captures origin anchors, Worker reads verbatim context & self-submits, Twin unlocks serial DAG & respects owner-ruling gate', async () => {
  const world = await createTestWorld();
  try {
    const studioSession = world.coworkStore.createSession(
      'Studio Daily Conversation',
      world.dir,
      '',
      'local',
      [],
      1,
      'browser',
    );
    world.coworkStore.addMessage(studioSession.id, {
      type: 'user',
      content: '以前无关的闲聊：今天深圳天气真不错。',
    });
    world.coworkStore.addMessage(studioSession.id, {
      type: 'assistant',
      content: '是呀，挺适合出门走走。',
    });
    // Add 6 spacer messages so the old chat is well outside windowTurns=1
    for (let i = 0; i < 6; i += 1) {
      world.coworkStore.addMessage(studioSession.id, {
        type: i % 2 === 0 ? 'user' : 'assistant',
        content: `中间穿插话题 #${i + 1}`,
      });
    }
    const taskWishMsg = world.coworkStore.addMessage(studioSession.id, {
      type: 'user',
      content: '我们要创建一个任务 A：先让阿码审查多签安全代码并补测试，完成后再让 Eleven 根据审查结论出一张信息图。',
    });
    // Synthetic proactive briefing after the human message must NOT hijack originMessageId!
    world.coworkStore.addMessage(studioSession.id, {
      type: 'user',
      content: '<studio_proactive_briefing>\nsynthetic system prompt\n</studio_proactive_briefing>',
    });

    const focusedCalls = [];
    const buildControl = () => ({
      readInspectionMessages: sid => world.coworkStore.getSessionMessagesPage(sid, { limit: 120 }).messages,
      store: () => world.taskStore,
      getAppLanguage: () => 'zh',
      resolveSessionIdentity: (sid) => {
        const s = world.coworkStore.getSession(sid);
        const bot = world.bots.find((b) => b.id === s?.metabotId) ?? world.bots[0];
        const isTwin = bot.metabot_type === 'twin';
        return {
          actor: isTwin ? 'twin' : `worker:${bot.id}`,
          metabotId: bot.id,
          isTwin,
          originChannel: s?.sessionType === 'browser' ? 'studio' : 'botworks',
        };
      },
      resolveLatestUserMessageId: (sid) => world.coworkStore.getLatestHumanMessageId(sid),
      readOriginContextSlice: (params) =>
        world.coworkStore.getMessageContextSlice(params.sessionId, params),
      onTaskCreatedOrFocused: (sid, taskId) => focusedCalls.push({ sid, taskId }),
    });

    const twinTools = makeToolHarness(buildControl(), studioSession.id);

    // 1. Twin creates Task A with 2 serial subtasks (#1 -> #2)
    const createRes = await twinTools.call('task_create', {
      title: '多签安全审查与信息图',
      goal: '完成多签代码资金安全审查修复，并产出配套可视化信息图',
      subtasks: [
        {
          title: '多签代码安全审查与回归测试',
          acceptanceCriteria: ['无未确认广播绕过', '单测全绿'],
          assigneeMetabotId: 15,
        },
        {
          title: '根据审查结论制作信息图',
          dependsOnOrdinals: [1],
          acceptanceCriteria: ['包含全部安全门禁要点'],
          assigneeMetabotId: 22,
        },
      ],
    });
    assert.equal(createRes.isError, false, createRes.text);
    const createdTask = createRes.json;
    assert.equal(createdTask.originSessionId, studioSession.id);
    assert.equal(createdTask.originMessageId, taskWishMsg.id, 'must skip synthetic <studio_proactive_briefing> row');
    assert.equal(focusedCalls.length, 1);
    assert.equal(createdTask.readySubtasks.length, 1);
    assert.equal(createdTask.readySubtasks[0].ordinal, 1);

    const sub1Id = createdTask.subtasks[0].id;
    const sub2Id = createdTask.subtasks[1].id;

    // 2. Worker 阿码 (id=15) mounts tools in its own execution session
    const workerSession = world.coworkStore.createSession(
      'Worker Ama Session',
      world.dir,
      '',
      'local',
      [],
      15,
      'standard',
    );
    const workerTools = makeToolHarness(buildControl(), workerSession.id);

    // Worker cannot create top-level tasks
    const forbiddenCreate = await workerTools.call('task_create', { title: 'rogue' });
    assert.equal(forbiddenCreate.isError, true);
    assert.match(forbiddenCreate.text, /FORBIDDEN/);

    // Worker pulls exact origin conversation context via task_context_read (windowTurns=1)
    const ctxRes = await workerTools.call('task_context_read', {
      taskId: createdTask.id,
      subtaskId: sub1Id,
      windowTurns: 1,
    });
    assert.equal(ctxRes.isError, false);
    assert.ok(
      ctxRes.json.messages.some((m) => m.id === taskWishMsg.id && m.content.includes('创建一个任务 A')),
      'Worker receives verbatim origin user message',
    );
    assert.ok(
      !ctxRes.json.messages.some((m) => m.content.includes('深圳天气')),
      'Unrelated earlier chat stays outside the bounded context window',
    );
    assert.ok(
      !ctxRes.json.messages.some((m) => m.content.includes('studio_proactive_briefing')),
      'Synthetic internal triggers are stripped',
    );

    // Worker records live milestone progress & submits structured artifacts/evidence onto Task blackboard
    const progRes = await workerTools.call('task_subtask_progress', {
      subtaskId: sub1Id,
      note: '已完成广播门禁审计，正在跑 29 条测试',
    });
    assert.equal(progRes.isError, false);

    const submitRes = await workerTools.call('task_subtask_submit', {
      subtaskId: sub1Id,
      outcome: 'ready_for_review',
      summary: '修复 2 处门禁绕过，29/29 测试通过',
      artifacts: [
        { kind: 'dir', uri: '/Users/tusm/idbots/.worktrees/sec-multisig', label: 'fix branch' },
      ],
      evidence: [
        { kind: 'dir', uri: '/Users/tusm/idbots/.worktrees/sec-multisig', note: '29/29 tests green' },
      ],
    });
    assert.equal(submitRes.isError, false, submitRes.text);

    // 3. Twin checks active radar + accepts intermediate Subtask #1 -> automatically unlocks & begins serial Subtask #2!
    const radar = await twinTools.call('task_list_active', {});
    assert.equal(radar.json.count, 1);
    assert.match(radar.json.tasks[0].progressNote, /29\/29/);

    // The worker report alone is insufficient, even if it claims passing tests.
    const request = { subtaskId: sub1Id };
    const premature = await twinTools.call('task_subtask_accept', request);
    assert.match(premature.text, /TWIN_VERIFICATION_REQUIRED/);
    assert.equal((await workerTools.call('task_subtask_verify', request)).isError, true);
    const inspect = (sessionId, toolName, output, isError = false) => {
      const toolUseId = sessionId + toolName + output;
      world.coworkStore.addMessage(sessionId, {
        type: 'tool_use', content: toolName, metadata: { toolName, toolUseId },
      });
      return world.coworkStore.addMessage(sessionId, {
        type: 'tool_result', content: output, metadata: { toolUseId, isError, toolResult: output },
      }).id;
    };
    await new Promise(resolve => setTimeout(resolve, 5));
    inspect(workerSession.id, 'bash', 'green');
    inspect(studioSession.id, 'task_get', 'worker claims green');
    const failedId = inspect(studioSession.id, 'bash', 'green but errored', true);
    const guardId = inspect(studioSession.id, 'read', 'guard checked');
    const testId = inspect(studioSession.id, 'bash', '29 tests passed');
    const discovered = await twinTools.call('task_subtask_verify', request);
    assert.equal(discovered.isError, false, discovered.text);
    const { token, results } = discovered.json;
    assert.deepEqual(results.map(r => r.resultId), [failedId, guardId, testId]);
    assert.ok(!discovered.text.includes('green but errored'), 'do not echo raw output');
    assert.match(discovered.json.checksRequired, /contiguous literal.*separate excerpts/);
    const checks = [
      { criterion: 1, resultId: guardId, expectedText: 'guard checked', verdict: 'pass', observation: 'Reviewed guard' },
      { criterion: 2, resultId: testId, expectedText: '29 tests passed', verdict: 'pass', observation: 'Reproduced locally' },
    ];
    const verify = (items, key = token) => twinTools.call('task_subtask_verify', { ...request, token: key, checks: items });
    assert.match((await verify([checks[0],checks[0]])).text,/CHECK_EVERY_CRITERION: expected criterion numbers \[1,2\].*Missing: \[2\]/);
    assert.match((await verify([...checks,{...checks[0],criterion:3}])).text,/Unknown: \[3\]/);
    const extra = {...checks[1],criterion:1};
    const combined = (await verify([...checks,extra])).json.report;
    assert.equal(combined.passed,true);
    assert.equal(combined.checks.length,2);
    assert.deepEqual(combined.checks[0].evidence.map(e=>e.resultId),[guardId,testId]);
    for (const part of [{expectedText:'30 tests'},{verdict:'fail'},{resultId:failedId}]) {
      const { report: failed, next, evidenceCorrection } = (await verify([...checks,{...extra,...part}])).json;
      if (part.verdict === 'fail') assert.equal(evidenceCorrection, undefined);
      assert.equal(next, part.verdict === 'fail' ? 'rework' : 'correct_evidence');
      assert.equal(failed.passed,false);
      assert.equal(failed.checks[0].passed,false);
      assert.equal(failed.checks[0].evidence[1].passed,false);
    }
    assert.equal((await verify(checks, 'old')).isError, true);
    assert.equal((await verify([checks[0], { ...checks[1], resultId: 'invented' }])).isError, true);
    const bad = await verify([checks[0], { ...checks[1], resultId: failedId, expectedText: 'green' }]);
    assert.equal(bad.json.next, 'correct_evidence');
    assert.deepEqual(bad.json.evidenceCorrection.toolErrorCriteria, [2]);
    assert.deepEqual(bad.json.evidenceCorrection.unmatchedCriteria, []);
    assert.doesNotMatch(bad.text, /green but errored/);

    // DC-82: a joined excerpt failed. A partial retry of just that criterion
    // would lose other observations. Even a second error on that row matters.
    const retry = await verify([
      checks[1], checks[0],
      { ...extra, expectedText: '29 passed' },
      { ...extra, resultId: failedId, expectedText: 'green' },
    ]);
    const correction = retry.json.evidenceCorrection;
    assert.deepEqual(correction.requiredCriteria, [1, 2]);
    assert.deepEqual(correction.unmatchedCriteria, [1]);
    assert.deepEqual(correction.toolErrorCriteria, [1]);
    assert.match(correction.instruction, /Resubmit ALL numbered criteria.*contiguous literal.*verdict=fail/);
    assert.doesNotMatch(retry.text, /green but errored|29 tests passed/);
    assert.deepEqual(correction.citations,[{check:3,criterion:1,resultId:testId}]);

    // DC-83: a reviewer quoted the draft in its calculation and vice versa.
    // Only the reviewer can correct those references and resubmit.
    const swapped = await verify([
      checks[1], checks[0], { ...checks[0],resultId:testId }, { ...checks[1],resultId:guardId },
    ]);
    assert.equal(swapped.json.next,'correct_evidence');
    assert.deepEqual(swapped.json.evidenceCorrection.citations,[
      {check:3,criterion:1,resultId:testId,possibleSourceId:guardId},
      {check:4,criterion:2,resultId:guardId,possibleSourceId:testId},
    ]);
    assert.doesNotMatch(swapped.text,/guard checked|29 tests passed|green but errored/);
    const recorded = world.taskStore.getSubtask(sub1Id).submission.twinVerification;
    assert.equal(recorded.passed,false);
    assert.doesNotMatch(JSON.stringify(recorded),/possibleSourceId/);
    assert.match((await verify([checks[0]])).text, /CHECK_EVERY_CRITERION/);
    assert.equal(world.taskStore.getSubtask(sub1Id).status, 'in_progress');
    const mismatch = await verify([checks[0], { ...checks[1], expectedText: '30 tests' }]);
    assert.equal(mismatch.json.report.passed, false);
    assert.equal((await twinTools.call('task_subtask_propose', {
      ...request, summary: 'please approve', evidence: [{ kind: 'file', uri: '/report' }],
    })).isError, true);
    const passed = await verify(checks);
    assert.equal(passed.json.report.passed, true);
    assert.equal(passed.json.evidenceCorrection, undefined);
    assert.equal(world.taskStore.getSubtask(sub1Id).submission.twinVerification.checks.length, 2);
    assert.equal(world.taskStore.getSubtask(sub1Id).status, 'in_progress');
    assert.equal(world.taskStore.getTask(createdTask.id).stage, 'active');

    const acceptSub1 = await twinTools.call('task_subtask_accept', {
      subtaskId: sub1Id,
      note: 'Verified 29/29 tests first-hand',
    });
    assert.equal(acceptSub1.isError, false, acceptSub1.text);
    assert.equal(acceptSub1.json.unlockedSubtasks.length, 1);
    assert.equal(acceptSub1.json.unlockedSubtasks[0].subtaskId, sub2Id);
    assert.equal(acceptSub1.json.unlockedSubtasks[0].assigneeMetabotId, 22);
    assert.equal(world.taskStore.getSubtask(sub2Id).status, 'in_progress');

    // 4. Owner Ruling #3 Gate: Twin CANNOT silently close the FINAL subtask (#2) without owner sign-off!
    const prematureClose = await twinTools.call('task_subtask_accept', {
      subtaskId: sub2Id,
      note: 'trying to close behind owner back',
    });
    assert.equal(prematureClose.isError, true);
    assert.match(prematureClose.text, /OWNER_RULING_REQUIRED/);
    assert.equal(world.taskStore.getTask(createdTask.id).stage, 'active', 'task must NOT close prematurely');

    // Twin proposes #2 to owner -> moves task to waiting_owner (等你拍板)
    const propSub2 = await twinTools.call('task_subtask_propose', {
      subtaskId: sub2Id,
      evidence: [{ kind: 'dir', uri: '/Users/tusm/idbots/project/multisig-infographic', note: '3 PNGs ready' }],
      summary: '信息图已生成，请审阅验收',
    });
    assert.equal(propSub2.isError, false, propSub2.text);
    assert.equal(world.taskStore.getTask(createdTask.id).column, 'waiting_owner');

    // The model flag alone cannot sign the proposal. A real later owner
    // message in this Studio must confirm the presented work.
    const noReply = await twinTools.call('task_subtask_accept', {
      subtaskId: sub2Id, ownerApprovedInChat:true,
    });
    assert.match(noReply.text,/OWNER_RULING_REQUIRED/);
    await new Promise(resolve => setTimeout(resolve, 5));
    world.coworkStore.addMessage(studioSession.id, {
      type:'user', content:'验收通过',
      metadata:{submissionId:'explicit-review',submissionMode:'continue',submissionResult:'accepted'},
    });
    const finalClose = await twinTools.call('task_subtask_accept', {
      subtaskId: sub2Id,
      note: 'Owner approved in Studio chat',
      ownerApprovedInChat: true,
    });
    assert.equal(finalClose.isError, false, finalClose.text);
    assert.equal(world.taskStore.getTask(createdTask.id).stage, 'done');

    // 5. task_search finds the archived task immediately by keyword
    const searchRes = await twinTools.call('task_search', { query: '多签 信息图' });
    assert.equal(searchRes.json.count, 1);
    assert.equal(searchRes.json.tasks[0].id, createdTask.id);
  } finally {
    world.dispose();
  }
});

test('DC-48: accepting a report promotes the final HTML over draft evidence without replacing other files', async () => {
  const world = await createTestWorld();
  try {
    const { taskStore, dir } = world;
    const tools = makeToolHarness({ store: () => taskStore }, 'studio');
    const report = path.join(dir, 'DC-48 终稿.html');
    const draft = path.join(dir, 'draft.html');
    fs.writeFileSync(report, '<h1>Accepted B</h1>');
    fs.writeFileSync(draft, '<h1>A or B?</h1>');
    for (const tool of ['task_subtask_accept', 'longterm_subtask_accept']) {
      const task = taskStore.createUnifiedTask({
        title: 'DC-48', goal: 'Publish the consolidated report', subtasks: [{ title: 'Publish' }],
      }, 'twin').value;
      const subtaskId = task.subtasks[0].id;
      if (task.subtasks[0].status === 'pending') taskStore.beginSubtask(subtaskId, 'twin');
      const evidence = [{ kind: 'file', uri: draft, note: 'Decision options' }];
      if (tool === 'longterm_subtask_accept') evidence.push({ kind: 'file', uri: report, note: 'Existing link' });
      assert.ok(taskStore.proposeSubtask(subtaskId, { evidence, summary: 'Ready' }, 'twin').ok);
      const input = { subtaskId, reportHtmlPath: report, note: 'Approved B' };
      const worker = makeToolHarness({
        store: () => taskStore, resolveSessionIdentity: () => ({ isTwin: false, actor: 'worker:15', metabotId: 15 }),
      }, 'worker');
      assert.match((await worker.call(tool, { ...input, ownerApprovedInChat: true })).text, /FORBIDDEN/);
      if (tool === 'task_subtask_accept') {
        assert.match((await tools.call(tool, input)).text, /OWNER_RULING_REQUIRED/);
      }
      for (const reportHtmlPath of ['../result.html', 'https://example.org/file.html', '//server/x.html',
        path.join(dir, 'absent.html'), path.join(dir, 'not-html.md'), dir]) {
        const bad = await tools.call(tool, { ...input, reportHtmlPath, ownerApprovedInChat: true });
        assert.equal(bad.isError, true, reportHtmlPath);
        assert.equal(taskStore.getTask(task.id).stage, 'active');
        assert.deepEqual(taskStore.getSubtask(subtaskId).evidence, evidence);
      }
      const accepted = await tools.call(tool, { ...input, ownerApprovedInChat: true });
      assert.equal(accepted.isError, false, accepted.text);
      const saved = taskStore.getTask(task.id);
      assert.equal(saved.stage, 'done');
      const files = saved.subtasks[0].evidence;
      assert.deepEqual(files.map(file => file.uri), [report, draft]);
      assert.equal(files[0].acceptedReport, true);
      if (evidence.length === 2) assert.equal(files[0].note, 'Existing link');
      assert.deepEqual(files[1], evidence[0]);
    }
  } finally {
    world.dispose();
  }
});

async function dispatchWorld(t, firstSessionGate, createProject) {
  const world = await createTestWorld();
  const { taskStore, orchestrationStore, bots, coworkStore } = world;
  const workers = new Set();
  const stopped = [];
  // Keep the actual orchestration bridge and SQLite sessions. Only the
  // execution engine is simulated, including its synchronous stopped event.
  const runner = new EventEmitter();
  runner.startSession = async id => {
    coworkStore.updateSession(id, { status: 'running' });
    workers.add(id);
  };
  runner.stopSession = (id, { finalStatus, reason }) => {
    stopped.push(id);
    coworkStore.updateSession(id, { status: finalStatus });
    runner.emit('stopped', id, reason);
  };
  const finish = (id, content) => {
    coworkStore.addMessage(id, { type: 'assistant', content });
    coworkStore.updateSession(id, { status: 'completed' });
    runner.emit('complete', id);
  };
  const service = new TwinOrchestrationService({
    orchestrationStore, coworkStore, coworkRunner: runner,
    directory: {
      getSession: id => ({ id, metabotId: 1 }), listMetabots: () => bots,
      getOwnerGlobalMetaId: () => 'owner-gmid',
    },
    getMetabotById: id => bots.find(b => b.id === id),
    getWorkerWorkspace: () => world.dir,
    longTermTaskStore: () => taskStore,
    isStudioSourceSession: id => id === studioId,
    onStudioWorkerTerminalState: () => true,
    runWorkerTurn: async params => {
      if (firstSessionGate) {
        const gate = firstSessionGate;
        firstSessionGate = null;
        await gate;
      }
      return runOrchestratorSkillTurn(runner, coworkStore, { ...params, sessionTitle: 'Test Worker' });
    },
  });
  const settle = () => new Promise(resolve => setImmediate(resolve));
  t.after(async () => {
    for (const id of workers) runner.emit('stopped', id, 'test cleanup');
    await settle();
    world.dispose();
  });
  const project = createProject ? createProject(t, world) : taskStore.createUnifiedTask({
    title: 'Parallel project', goal: 'Deliver two independent reports',
    subtasks: [{ title: 'Analysis' }, { title: 'Review' }], activateImmediately: true,
  }, 'twin', 'project').value;
  const studioId = project.originSessionId ?? 'studio';
  const [a, b] = project.subtasks.map(sub => sub.id);
  const dispatch = (workerMetabotId, longtermSubtaskId, idempotencyKey, extra = {}) =>
    service.delegateLocalWorker(studioId, {
      objective: idempotencyKey, workerMetabotId, idempotencyKey,
      longtermTaskId: project.id, longtermSubtaskId, ...extra,
    });
  return { ...world, workers, stopped, settle, service, runner, finish, project, a, b, dispatch };
}

function localReportProject(t, { coworkStore, taskStore, dir }, parallel = false) {
  t.mock.method(coworkStore, 'enqueueExplicitMemoryUpdate', () => {});
  const { id: sessionId } = coworkStore.createSession('Studio', dir, '', 'local', [], 1, 'browser',
    null, null, null, undefined, null, null, null, null, null, null, true);
  const content = requestLocalAcceptance('Count confirmed seats only. Return a static HTML report.', 'en');
  const message = coworkStore.addMessage(sessionId, { type: 'user', content });
  const originMessageId = localAcceptanceForOwnerTurn(coworkStore, { sessionId, acknowledgeOwner: true }, content);
  assert.equal(originMessageId, message.id);
  const result = taskStore.createUnifiedTask({
    title: 'Class supplies', originSessionId: sessionId, originMessageId, originChannel: 'studio',
    subtasks: [
      { title: 'Venue notice', acceptanceCriteria: ['Give the venue and seat count'], assigneeMetabotId: 15 },
      ...(parallel ? [{ title: 'Opening time', acceptanceCriteria: ['Verify the time'], assigneeMetabotId: 22 }] : []),
      { title: 'Consolidate HTML', acceptanceCriteria: ['Match the register'], dependsOnOrdinals: parallel ? [1, 2] : [1] },
    ],
  }, 'twin', 'project', { sessionId, metabotId: 1 });
  assert.ok(result.ok, result.error);
  assert.equal(result.value.finalAcceptance, 'twin_local');
  return result.value;
}

async function interruptedProject(t, stopReason = 'app shutdown', completed = false) {
  const { StudioChiefOfStaffService } = require('../dist-electron/main/services/studioChiefOfStaffService.js');
  const { ProactiveFollowUpStore } = require('../dist-electron/main/proactiveFollowUpStore.js');
  const world = await dispatchWorld(t, undefined, (test, data) => localReportProject(test, data, true));
  const { taskStore: tasks, orchestrationStore: jobs, coworkStore, sqliteStore, project, runner, dispatch, settle } = world;
  const db = sqliteStore.getDatabase();
  const queue = new StudioDecisionQueueStore(db, sqliteStore.getSaveFunction());
  new ProactiveFollowUpStore(db, sqliteStore.getSaveFunction());
  const turns = [];
  const active = new Set();
  const chief = (twin = 1) => new StudioChiefOfStaffService({
    resolveTwinMetabotId: () => twin, resolveTwinWorkspace: () => world.dir,
    resolveWorkerName: id => 'Worker ' + id, coworkStore: () => coworkStore,
    kv: sqliteStore, decisionQueueStore: () => queue, isQuietLocalTask: id => tasks.isQuietLocalTask(id),
    supervisionRecovery: () => ({ tasks, jobs, db }),
    coworkRunner: () => ({
      isSessionActive: id => active.has(id),
      startSession: async (id, prompt, options) => {
        turns.push({ id, prompt, options });
        coworkStore.updateSession(id, { status: 'completed' });
      },
    }),
    listOpenSiblingDelegations: () => [{ longtermTaskId: 'unrelated', workerName: 'Other', title: 'Other task' }],
    emitLog: () => {},
  });
  const beforeQuit = chief();
  world.service.deps.onStudioWorkerTerminalState = event => beforeQuit.onStudioWorkerTerminalState(event);
  const first = await dispatch(15, world.a, 'Paper');
  const second = await dispatch(22, world.b, 'Start time');
  await settle();
  const ids = [first, second].map(item => item.attempt.id);
  if (completed) {
    for (const item of [first, second]) {
      const file = path.join(world.dir, item.attempt.id + '.txt');
      fs.writeFileSync(file, 'Draft');
      const message = {state:'ready',summary:'Draft',deliverables:[file],verificationEvidence:[],blockers:[],humanAction:null};
      world.finish(item.attempt.workerSessionId, 'Ready.\n<worker_handoff>' + JSON.stringify(message) + '</worker_handoff>');
    }
    await settle();
    for (const id of ids) assert.equal(jobs.getAttempt(id).status, 'completed');
  } else {
    for (const id of world.workers) runner.stopSession(id, { reason: stopReason, finalStatus: 'idle' });
    await settle();
    for (const id of ids) assert.equal(jobs.getAttempt(id).error, 'WORKER_SESSION_STOPPED: ' + stopReason);
    if (stopReason === 'app shutdown') assert.equal(beforeQuit.isSupervisionBusy(), false);
  }
  for (const { timer } of beforeQuit.pendingBatches.values()) clearTimeout(timer);
  assert.equal(jobs.recoverAfterRestart().attempts, 0, 'normal quit already records terminal attempts');
  const resume = async (service = chief()) => {
    service.resumeInterruptedReviews(1);
    await service.supervisionChain.get('ltt:' + project.id);
    await settle();
  };
  return { ...world, db, chief, turns, active, resume, first, second, ids, queue, beforeQuit };
}

test('DC-80 normal quit restores both assignments in one private review without a new owner turn', async t => {
  const { first, second, project, turns, active, chief, resume, coworkStore, db, ids, service, taskStore } =
    await interruptedProject(t);
  const supervisor = chief();
  const origin = project.originSessionId;
  const before = coworkStore.getSession(origin).messages.length;
  active.add(origin);
  await resume(supervisor);
  assert.equal(turns.length, 0);
  active.clear();
  await supervisor.runHeartbeatTick();
  await supervisor.supervisionChain.get('ltt:' + project.id);
  await resume(supervisor);
  await resume(chief());
  assert.equal(turns.length, 1);
  const [{ id, prompt, options }] = turns;
  assert.notEqual(id, origin);
  assert.equal(coworkStore.getSession(id).hiddenFromSessionList, true);
  assert.equal(coworkStore.getSession(origin).messages.length, before);
  assert.equal(options.acknowledgeOwner, false);
  assert.match(prompt, /original request/);
  assert.doesNotMatch(prompt, /Other task/);
  assert.equal(db.exec('SELECT COUNT(*) FROM orchestration_notifications')[0].values[0][0], 2);
  const actions = [...prompt.matchAll(/^Retry arguments: (.+)$/gm)].map(m => JSON.parse(m[1]));
  assert.deepEqual(actions, [first, second].map((result, index) => ({
    stepId: result.step.id, workerMetabotId: index ? 22 : 15, idempotencyKey: 'resume-' + ids[index],
  })));
  for (const [index, action] of actions.entries()) {
    const retry = await service.reassignLocalWorker(id, action);
    const duplicate = await service.reassignLocalWorker(id, action);
    assert.equal(duplicate.attempt.id, retry.attempt.id);
    assert.equal(retry.task.id, index ? second.task.id : first.task.id);
    assert.equal(taskStore.getTask(project.id).subtasks[index].leaseAttemptId, retry.attempt.id);
  }
  assert.equal(taskStore.getTask(project.id).subtasks.length, 3);
});

test('DC-82: a closing private turn cannot project the last Worker after a terminal ledger transition', async t => {
  const {project,db,chief,taskStore} = await interruptedProject(t);
  const service = chief();
  const sid = project.originSessionId;
  const live = {longtermTaskId:project.id,attemptId:'last-worker'};
  const active = {originStudioSessionId:sid,longtermTaskId:project.id};
  service.activeReviews.set(active,live);
  const forDisplay = () => service.getActiveSupervisionForSession(sid,id=>taskStore.isTaskActive(id));
  assert.equal(forDisplay(),live);
  for (const stage of ['done','paused','cancelled']) {
    db.run('UPDATE long_term_tasks SET stage=? WHERE id=?',[stage,project.id]);
    assert.equal(forDisplay(),null);
    assert.equal(service.getActiveSupervisionForSession(sid),live, 'scheduling still sees the draining turn');
  }
  service.activeReviews.set({originStudioSessionId:'elsewhere'}, {attemptId:'unrelated'});
  const fresh = {originStudioSessionId:sid,events:[{
    attempt:{id:'next',workerMetabotId:15},workerName:'Nova',task:{ownerIntent:'independent work'},
  }]};
  service.queuedReviews.add(fresh);
  assert.equal(forDisplay()?.attemptId,'next','closed reviews do not hide another open assignment');
  fresh.longtermTaskId = project.id;
  assert.equal(forDisplay(),null);
  db.run("UPDATE long_term_tasks SET stage='active' WHERE id=?",[project.id]);
  assert.equal(forDisplay(),live,'a resumed task can reappear');
  service.queuedReviews.clear();
  service.activeReviews.clear();
});

test('DC-80 restart recovery ignores manual stops and superseded or out-of-scope work', async t => {
  for (const mode of ['user stop', 'cancel', 'pause', 'revoked', 'archived', 'decision', 'reassigned', 'identity', 'late cancel']) {
    await t.test(mode, async t => {
      const { project, db, turns, resume, chief, taskStore, coworkStore, first, service, queue } =
        await interruptedProject(t, mode === 'user stop' ? mode : 'app shutdown');
      const owner = project.originSessionId;
      if (mode === 'cancel') taskStore.cancelTask(project.id, 'owner');
      if (mode === 'pause') db.run("UPDATE long_term_tasks SET stage='paused' WHERE id=?", [project.id]);
      if (mode === 'revoked') db.run("UPDATE long_term_local_grants SET revoked_at='revoked' WHERE task_id=?", [project.id]);
      if (mode === 'archived') db.run('UPDATE cowork_sessions SET archived_at=1 WHERE id=?', [owner]);
      if (mode === 'decision') queue.enqueue({
        twinMetabotId: 1, originStudioSessionId: owner, longtermTaskId: project.id,
        longtermSubtaskId: project.subtasks[0].id, kind: 'decision', title: 'Choose', summary: 'Choose',
        options: [{ label: 'Yes', value: 'yes' }],
      });
      if (mode === 'reassigned') await service.reassignLocalWorker(owner, { stepId: first.step.id, workerMetabotId: 15 });
      const instance = chief(mode === 'identity' ? 3 : 1);
      if (mode === 'late cancel') {
        instance.resumeInterruptedReviews(1);
        taskStore.cancelTask(project.id, 'owner');
      }
      await resume(instance);
      assert.equal(turns.length, mode === 'reassigned' ? 1 : 0);
      if (turns.length) {
        assert.doesNotMatch(turns[0].prompt, new RegExp(first.attempt.id));
        assert.match(turns[0].prompt, /Worker 22/);
      }
    });
  }
});

test('DC-81 restarts a private mid-review turn once, without replaying completed Workers', async t => {
  for (const phase of ['debounce','queued','aborted','late sibling','manual','idle','newer turn','archived','revoked','decision','mismatched draft']) {
    await t.test(phase, async t => {
      const { project, coworkStore, sqliteStore, beforeQuit, turns, resume, db, ids, queue, taskStore } =
        await interruptedProject(t, undefined, true);
      const scope = 'ltt:' + project.id;
      const origin = project.originSessionId;
      const before = coworkStore.getSession(origin).messages.length;
      const batch = beforeQuit.pendingBatches.get(scope);
      assert.equal(batch.events.length, 2);
      let supervisor;
      if (phase === 'debounce' || phase === 'queued') {
        if (phase === 'queued') {
          beforeQuit.pendingBatches.delete(scope);
          beforeQuit.enqueueBackOfficeSupervision(batch);
        }
        beforeQuit.prepareForShutdown();
        // A late settlement on quit must not write a fresh internal turn.
        assert.equal(beforeQuit.onStudioWorkerTerminalState(batch.events[1]), true);
        assert.equal(beforeQuit.pendingBatches.size, 0);
        await beforeQuit.supervisionChain.get(scope);
        assert.equal(turns.length, 0);
      } else {
        supervisor = beforeQuit.resolveOrCreateSupervisionSession(batch);
        coworkStore.updateSession(supervisor, { status:'idle' });
        if (phase !== 'idle') coworkStore.addMessage(supervisor, {
          type:'system', content:'Turn aborted: app shutdown.',
          metadata:{turnAborted:true,stopReason: phase === 'manual' ? 'user requested stop' : 'app shutdown'},
        });
        if (phase === 'late sibling') coworkStore.addMessage(supervisor, {
          type:'user', content:'queued settlement',
          metadata:{isDelegationInternal:true,origin:'studio_supervision',originStudioSessionId:origin},
        });
        if (phase === 'newer turn') coworkStore.addMessage(supervisor, {type:'assistant',content:'Done.'});
        if (phase === 'archived') db.run('UPDATE cowork_sessions SET archived_at=1 WHERE id=?', [supervisor]);
        if (phase === 'revoked') db.run("UPDATE long_term_local_grants SET revoked_at='now' WHERE task_id=?", [project.id]);
        if (phase === 'decision') queue.enqueue({ twinMetabotId:1, originStudioSessionId:origin,
          longtermTaskId:project.id, kind:'decision', title:'Wait', summary:'Wait', options:[{label:'Yes',value:'yes'}] });
        if (phase === 'mismatched draft') db.run(
          "UPDATE long_term_subtasks SET submission_json=json_set(submission_json,'$.workerSessionId','other') WHERE task_id=? AND ordinal=1",
          [project.id]);
      }
      await resume();
      await resume();
      const shouldWake = ['debounce','queued','aborted','late sibling','mismatched draft'].includes(phase);
      assert.equal(turns.length, shouldWake ? 1 : 0);
      assert.equal(coworkStore.getSession(origin).messages.length, before);
      assert.equal(taskStore.getTask(project.id).subtasks.filter(s => s.status === 'accepted').length, 0);
      if (!shouldWake) return;
      if (supervisor) assert.equal(turns[0].id, supervisor);
      assert.match(turns[0].prompt, /desktop quit during private verification/);
      assert.doesNotMatch(turns[0].prompt, /Retry arguments:/);
      for (const [index, id] of ids.entries()) {
        const matched = index !== 0 || phase !== 'mismatched draft';
        assert.equal(turns[0].prompt.includes('attemptId: ' + id), matched);
        assert.equal(sqliteStore.get('studio_restart_review:' + id) === true, matched);
      }
    });
  }
});

test('DC-83C: a recorded Worker draft is final for the attempt even while the task awaits review', async t => {
  const { taskStore, a, dir, dispatch, settle, coworkStore } = await dispatchWorld(t, undefined, localReportProject);
  const { attempt } = await dispatch(15, a, 'Calculate stock');
  await settle();
  const id = attempt.workerSessionId;
  const worker = makeToolHarness({
    store: () => taskStore,
    resolveSessionIdentity: () => ({ isTwin:false, actor:'worker:15', metabotId:15 }),
  }, id);
  const file = {kind:'file',uri:path.join(dir,'stock.md')};
  fs.writeFileSync(file.uri, '54 packs');
  const args = {subtaskId:a, outcome:'ready_for_review', summary:'Checked counts', artifacts:[file]};
  const bad = await worker.call('task_subtask_submit', {...args, evidence:[{kind:'other',uri:'bad-check:'}]});
  assert.equal(bad.isError,true);
  assert.equal(taskStore.getSubtask(a).leaseAttemptId,attempt.id);
  const submitted = await worker.call('task_subtask_submit',args);
  assert.equal(submitted.isError,false,submitted.text);
  assert.equal(submitted.json.id,a);
  assert.equal(submitted.json.status,'in_progress');
  assert.equal(submitted.json.submission.revision,1);
  assert.equal(submitted.json.receipt.recorded,true);
  assert.equal(submitted.json.receipt.next,'handoff');
  assert.match(submitted.json.receipt.guidance,/Do not resubmit/);
  const saved = taskStore.getSubtask(a);
  assert.equal(saved.leaseAttemptId,null);
  assert.equal(saved.submission.twinVerification,undefined);
  const second = await worker.call('task_subtask_submit',{...args, evidence:[{...file,note:'Updated'}]});
  assert.equal(second.isError,true);
  assert.match(second.text,/CONFLICT/);
  assert.deepEqual(taskStore.getSubtask(a),saved);
  const prompt = coworkStore.getSession(id).messages.find(m => m.type === 'user').content;
  assert.match(prompt,/evidence\[\]\.note/);
  assert.match(prompt,/optional/i);
  assert.match(prompt,/do not resubmit/i);
});

test('DC-80: an invalid check URI is refused while the same Worker still owns the draft', async t => {
  const { taskStore, a, dir, dispatch, settle, coworkStore } = await dispatchWorld(t, undefined, localReportProject);
  const { attempt } = await dispatch(15, a, 'Calculate packs');
  await settle();
  const id = attempt.workerSessionId;
  assert.match(coworkStore.getSession(id).messages.find(m => m.type === 'user').content, /kind=file and the absolute draft path/);
  const file = { kind: 'file', uri: path.join(dir, 'supplies.md') };
  fs.writeFileSync(file.uri, 'Two packs');
  const before = taskStore.getSubtask(a);
  const submit = (evidence, artifacts = [file]) => taskStore.submitSubtaskWork(a, {
    workerMetabotId: 15, workerSessionId: id, summary: 'Two packs',
    outcome: 'ready_for_review', artifacts, evidence,
  }, 'worker:15');
  for (const uri of ['local:python3-arithmetic-assert', 'machine-check@session:elsewhere', 'https://example.org']) {
    const refused = submit([file, { kind: 'other', uri }]);
    assert.equal(refused.code, 'VALIDATION');
    assert.match(refused.error, /LOCAL_FILES_ONLY: Worker step #1 evidence\[1\].*note.*resubmit/);
  }
  assert.match(submit([file, { kind:'dir', uri:dir }]).error, /evidence\[1\].*directories/);
  assert.match(submit([], [{...file, sha256:'invalid'}]).error, /artifacts\[0\]/);
  assert.match(submit([{kind:'other',uri:'internal:counts'}], []).error, /submission/);
  assert.deepEqual(taskStore.getSubtask(a), before);
  const fixed = submit([{...file, note: '23 sheets rounded up to two twelve-sheet packs'}]);
  assert.ok(fixed.ok, fixed.error);
  assert.equal(fixed.value.submission.revision, 1);
  assert.equal(fixed.value.leaseAttemptId, null);
  assert.equal(fixed.value.submission.twinVerification, undefined);
});

for (const valid of [true, false]) test('DC-80: local handoff without self-registration, valid path=' + valid, async t => {
  const { taskStore, orchestrationStore, a, dir, dispatch, settle, finish } = await dispatchWorld(t, undefined, localReportProject);
  const { attempt } = await dispatch(15, a, 'Count seats');
  await settle();
  const file = path.join(dir, 'seats.txt');
  fs.writeFileSync(file, 'Three');
  const message = { state:'ready', summary:'Three', deliverables:[valid ? file : 'local:pretend'], verificationEvidence:[], blockers:[], humanAction:null };
  finish(attempt.workerSessionId, 'Counted.\n<worker_handoff>' + JSON.stringify(message) + '</worker_handoff>');
  await settle();
  const step = taskStore.getSubtask(a);
  assert.equal(step.leaseAttemptId, null);
  const current = orchestrationStore.getAttempt(attempt.id);
  assert.equal(current.status, valid ? 'completed' : 'failed', current.error);
  if (valid) {
    assert.deepEqual(step.submission.artifacts, [{kind:'file',uri:file}]);
    assert.equal(step.submission.twinVerification, undefined);
  } else {
    assert.ok(!step.submission);
    assert.match(current.error, /LOCAL_FILES_ONLY/);
  }
});

test('DC-80: ordinary tasks and blocked Workers retain the general handoff contract', async t => {
  for (const local of [true, false]) {
    const { taskStore, dispatch, a, settle } = await dispatchWorld(t, undefined, local ? localReportProject : undefined);
    const { attempt } = await dispatch(15, a, 'Check supplies');
    await settle();
    const res = taskStore.submitSubtaskWork(a, {
      workerMetabotId:15, workerSessionId:attempt.workerSessionId, outcome:local ? 'blocked' : 'ready_for_review',
      summary: 'Note only', evidence:[{kind:'other',uri:'local:annotation'}],
    }, 'worker:15');
    assert.ok(res.ok,res.error);
  }
});

async function localReportWorld(t) {
  const world = await dispatchWorld(t, undefined, localReportProject);
  const { taskStore, sqliteStore, project, a, dispatch, finish, settle } = world;
  const queue = new StudioDecisionQueueStore(sqliteStore.getDatabase(), sqliteStore.getSaveFunction());
  const sessionId = project.originSessionId;
  const criteria = project.subtasks[0].acceptanceCriteria;
  const first = await dispatch(15, a, 'draft', { acceptanceCriteria: criteria });
  const submit = async (attempt, summary) => {
    const file = path.join(world.dir, attempt.id + '.md');
    fs.writeFileSync(file, summary);
    const result = taskStore.submitSubtaskWork(a, {
      workerMetabotId: 15, workerSessionId: attempt.workerSessionId, summary,
      outcome: 'ready_for_review', artifacts: [{ kind: 'file', uri: file }],
    }, 'worker:15');
    assert.ok(result.ok, result.error);
    const handoff = { state: 'ready', summary, deliverables: [file], verificationEvidence: [], blockers: [], humanAction: null };
    finish(attempt.workerSessionId, 'Done.\n<worker_handoff>' + JSON.stringify(handoff) + '</worker_handoff>');
    await settle();
    return file;
  };
  const reviewer = { sessionId, metabotId: 1 };
  const request = taskStore.localReviewRequest(project.id, reviewer);
  assert.match(request.content, /confirmed seats only/);
  const review = () => {
    const { sub, token, after } = taskStore.verificationTarget(a);
    const text = fs.readFileSync(sub.submission.artifacts[0].uri, 'utf8');
    const correct = /^North Hall: 3 seats(?:, 1 spare)?$/.test(text);
    const evidence = [{ resultId: 'audit', tool: 'read', checkedAt: after + 1, error: false,
      output: text + '. Register: 3 confirmed, 2 waiting.' }];
    const checks = [
      { criterion: 1, resultId: 'audit', expectedText: 'North Hall:', observation: 'Venue and count present', verdict: 'pass' },
      ...sub.acceptanceCriteria.slice(1).map((item, i) => ({
        criterion: i + 2, resultId: 'audit', expectedText: item === 'Include one spare' ? '1 spare' : '3 seats',
        observation: item, verdict: 'pass',
      })),
      { criterion: sub.acceptanceCriteria.length + 1, resultId: 'audit', expectedText: '3 confirmed', observation: correct ? 'Matches' : 'Waitlist included',
        verdict: correct ? 'pass' : 'fail' },
    ];
    const report = assessDelivery(sub, reviewer, evidence, checks, request.messageId);
    taskStore.recordTwinVerification(a, token, report);
    return report;
  };
  return { ...world, queue, sessionId, criteria, first, submit, review };
}

test('DC-57: a failed original-request check returns the same step to its Worker without losing the first draft', async t => {
  const { taskStore, coworkStore, orchestrationStore, service, project, a, first, submit, sessionId, criteria, review } =
    await localReportWorld(t);
  await submit(first.attempt, 'North Hall: 5 seats');
  const { sub, token } = taskStore.verificationTarget(a);
  assert.equal(review().passed, false);
  assert.deepEqual(taskStore.revisionTarget(sub, 1), { tool: 'twin_task_reassign', stepId: first.step.id, workerMetabotId: 15 });
  assert.equal(taskStore.revisionTarget(sub, 22), undefined);
  assert.equal(taskStore.acceptSubtask(a, 'twin').ok, false);

  const correction = 'Count confirmed seats only';
  const next = await service.reassignLocalWorker(sessionId, {
    stepId: first.step.id, workerMetabotId: 15, objective: 'Correct the notice', acceptanceCriteria: [correction],
  });
  assert.equal(next.task.id, first.task.id);
  assert.equal(next.step.id, first.step.id);
  assert.notEqual(next.attempt.workerSessionId, first.attempt.workerSessionId);
  assert.equal(taskStore.revisionTarget(sub, 1), undefined);
  const prompt = coworkStore.getSession(next.attempt.workerSessionId).messages.find(m => m.type === 'user').content;
  const instructions = JSON.parse(prompt.match(/<acceptance_criteria>([\s\S]*?)<\/acceptance_criteria>/)[1]);
  for (const required of [...criteria, correction]) assert.ok(instructions.includes(required), required);
  await submit(next.attempt, 'North Hall: 3 seats');
  const revised = taskStore.verificationTarget(a);
  assert.notEqual(revised.token, token);
  assert.equal(revised.sub.submission.revision, 2);
  assert.equal(revised.sub.submission.summary, 'North Hall: 3 seats');
  assert.deepEqual(revised.sub.acceptanceCriteria, [...criteria, correction]);
  assert.equal(revised.sub.submission.twinVerification, undefined);
  const { revisions } = taskStore.deliveryHistory(a, 2);
  assert.equal(revisions.length, 1);
  assert.equal(revisions[0].summary, 'North Hall: 5 seats');
  assert.equal(revisions[0].twinVerification.passed, false);
  assert.equal(review().passed, true);
  assert.equal(orchestrationStore.listAttempts(first.step.id).length, 2);
  assert.deepEqual(taskStore.listBoard().cards.map(card => card.id), [project.id]);
  assert.equal(taskStore.getTask(project.id).finalAcceptance, 'twin_local');
});

test('DC-57: a resolved owner choice can revise only the accepted input version in its original Studio scope', async t => {
  const { queue, taskStore, orchestrationStore, service, project, a, b, first, submit, sessionId, review, workers } =
    await localReportWorld(t);
  const file = await submit(first.attempt, 'North Hall: 3 seats');
  assert.equal(review().passed, true);
  const verdict = service.acceptStep(sessionId, { stepId: first.step.id, evidence: [{ kind: 'file', uri: file }] });
  assert.equal(verdict.task.status, 'completed');
  assert.equal(verdict.next?.tool, 'task_subtask_accept');
  assert.equal(verdict.next.subtaskId, a);
  assert.match(verdict.next.guidance, /After all inputs are accepted, write and preview/);
  assert.ok(taskStore.acceptSubtask(a, 'twin').ok);
  const replay = service.acceptStep(sessionId, { stepId: first.step.id, evidence: [{ kind: 'file', uri: file }] });
  assert.equal(replay.next, undefined);
  assert.ok(taskStore.beginSubtask(b, 'twin').ok);
  const accepted = taskStore.getSubtask(a);
  const revise = (overrides, sid = sessionId) => service.delegateLocalWorker(sid, {
    longtermTaskId: project.id, longtermSubtaskId: a, workerMetabotId: 15, reviseAcceptedRevision: 1,
    objective: 'Update the supplies note', acceptanceCriteria: ['Include one spare'], ...overrides,
  });
  const refused = /LOCAL_REVISION_STALE_OR_OUT_OF_SCOPE/;
  const { item } = queue.enqueue({ twinMetabotId: 1, originStudioSessionId: sessionId, longtermTaskId: project.id,
    longtermSubtaskId: b, kind: 'decision', title: 'Choose supplies', question: 'Include a spare?' });
  await assert.rejects(revise(), refused);
  queue.claimNextForPresentation(1, sessionId);
  await assert.rejects(revise(), refused);
  queue.resolve(item.id, 'Include one spare');
  await assert.rejects(revise({ workerMetabotId: 22 }), refused);
  await assert.rejects(revise({ reviseAcceptedRevision: 2 }), refused);
  await assert.rejects(revise({}, 'unrelated'), refused);
  assert.deepEqual(taskStore.getSubtask(a), accepted);
  assert.equal(orchestrationStore.listTasksForLongTermSubtask(project.id, a).length, 1);
  assert.equal(workers.size, 1);

  const next = await revise();
  const reopened = taskStore.getSubtask(a);
  assert.equal(reopened.status, 'in_progress');
  assert.deepEqual(reopened.acceptanceCriteria, [...accepted.acceptanceCriteria,'Include one spare']);
  assert.equal(reopened.acceptedBy, null);
  assert.equal(reopened.acceptedAt, null);
  assert.equal(reopened.leaseAttemptId, next.attempt.id);
  assert.ok(reopened.submission.twinVerification.invalidatedAt);
  assert.equal(orchestrationStore.getTask(first.task.id).status, 'completed');
  const replacement = await submit(next.attempt, 'North Hall: 3 seats, 1 spare');
  fs.writeFileSync(replacement, 'North Hall: 3 seats');
  assert.equal(review().passed, false, 'the original count alone cannot satisfy the new owner ruling');
  assert.equal(taskStore.acceptSubtask(a, 'twin').ok, false);
  fs.writeFileSync(replacement, 'North Hall: 3 seats, 1 spare');
  assert.equal(taskStore.getSubtask(a).submission.revision, 2);
  assert.equal(taskStore.deliveryHistory(a, 2).revisions[0].artifacts[0].uri, file);
  assert.deepEqual(taskStore.listBoard().cards.map(card => card.id), [project.id]);
  assert.equal(taskStore.getTask(project.id).finalAcceptance, 'twin_local');
  assert.equal(review().passed, true);
  service.acceptStep(sessionId, { stepId: next.step.id, evidence: [{ kind: 'file', uri: replacement }] });
  assert.ok(taskStore.acceptSubtask(a, 'twin').ok);
  await assert.rejects(revise(), refused);
  assert.ok(taskStore.acceptSubtask(b, 'owner').ok);
  assert.equal(taskStore.getTask(project.id).stage, 'done');
  await assert.rejects(revise({ reviseAcceptedRevision: 2 }), refused);
  assert.equal(workers.size, 2);
});

test('DC-58: the last Twin report step cannot become a Worker revision or consume a lease', async t => {
  const { taskStore, orchestrationStore, service, workers, project, a, b, first, submit, sessionId, review } =
    await localReportWorld(t);
  const file = await submit(first.attempt, 'North Hall: 3 seats');
  assert.equal(review().passed, true);
  service.acceptStep(sessionId, { stepId: first.step.id, evidence: [{ kind: 'file', uri: file }] });
  assert.ok(taskStore.acceptSubtask(a, 'twin').ok);
  assert.ok(taskStore.beginSubtask(b, 'twin').ok);
  const initial = taskStore.getTask(project.id);
  await assert.rejects(service.delegateLocalWorker(sessionId, {
    longtermTaskId:project.id, longtermSubtaskId:b, workerMetabotId:15, objective:'Finalize the handover',
  }), error => error.message.includes('LOCAL_FINAL_NOT_WORKER') && error.message.includes(a)
    && error.message.includes('"reviseAcceptedRevision":1'));
  assert.equal(taskStore.claimSubtaskLease(b, {assigneeMetabotId:15,attemptId:'stale'},'twin').ok,false);
  const late = taskStore.submitSubtaskWork(b, { workerMetabotId:15, workerSessionId:first.attempt.workerSessionId,
    summary:'A revised handover', outcome:'ready_for_review' },'worker:15');
  assert.match(late.error,/LOCAL_FINAL_NOT_WORKER/);
  assert.deepEqual(taskStore.getTask(project.id), initial);
  assert.equal(orchestrationStore.listTasksForLongTermSubtask(project.id, b).length,0);
  assert.equal(workers.size,1);
});

test('DC-57: a local report cannot acquire an unbound quick child through parentTaskId', async t => {
  const { service, project, taskStore, workers, orchestrationStore } = await dispatchWorld(t, undefined, localReportProject);
  await assert.rejects(service.delegateLocalWorker(project.originSessionId, {
    parentTaskId: project.id, workerMetabotId: 15, objective: 'Revise the notice', acceptanceCriteria: ['Check seats'],
  }), /LOCAL_REVISION_REQUIRED/);
  assert.deepEqual(taskStore.listBoard().cards.map(card => card.id), [project.id]);
  assert.equal(orchestrationStore.listActiveTasks().length, 0);
  assert.equal(workers.size, 0);
});

test('parallel jobs require distinct subtasks before any Studio cancellation or ledger write', async t => {
  const { taskStore, orchestrationStore, workers, stopped, project, a, b, dispatch } = await dispatchWorld(t);
  const [first, sibling] = await Promise.all([dispatch(15, a, 'analysis'), dispatch(22, b, 'review')]);
  const snapshot = taskStore.getTask(project.id);
  assert.equal((await dispatch(15, a, 'analysis')).attempt.id, first.attempt.id);
  await assert.rejects(dispatch(22, a, 'parallel'), /SUBTASK_ALREADY_LEASED.*longterm_subtask_add/);
  await assert.rejects(dispatch(15, a, 'duplicate', { parallelSameWorker: true }), /SUBTASK_ALREADY_LEASED/);
  await assert.rejects(dispatch(22, a, 'new-step', { taskId: first.task.id }), /SUBTASK_ALREADY_LEASED/);
  assert.equal(orchestrationStore.listSteps(first.task.id).length, 1);
  assert.equal(orchestrationStore.listAttemptsForSourceSessions(['studio']).length, 2);
  assert.equal(orchestrationStore.listActiveTasks().length, 2);
  assert.equal(workers.size, 2);
  assert.deepEqual(stopped, []);
  assert.deepEqual(taskStore.getTask(project.id), snapshot);
  assert.equal(taskStore.getSubtask(a).leaseAttemptId, first.attempt.id);
  assert.equal(taskStore.getSubtask(b).leaseAttemptId, sibling.attempt.id);
});

test('Studio course correction only supersedes the same Worker on the same subtask', async t => {
  const { taskStore, stopped, a, b, dispatch } = await dispatchWorld(t);
  const first = await dispatch(15, a, 'analysis');
  const sibling = await dispatch(15, b, 'review');
  assert.deepEqual(stopped, []);
  const replacement = await dispatch(15, a, 'revise');
  assert.deepEqual(stopped, [first.attempt.workerSessionId]);
  assert.equal(taskStore.getSubtask(a).leaseAttemptId, replacement.attempt.id);
  assert.equal(taskStore.getSubtask(b).leaseAttemptId, sibling.attempt.id);
});

test('a submitted result stays protected after lease release until an explicit retry or reassignment', async t => {
  const { taskStore, orchestrationStore, service, workers, finish, settle, a, dispatch } = await dispatchWorld(t);
  const first = await dispatch(15, a, 'draft');
  finish(first.attempt.workerSessionId, 'Done.\n<worker_handoff>{"state":"ready","summary":"first draft","deliverables":["/tmp/report.md"],"verificationEvidence":["checked"],"blockers":[],"humanAction":null}</worker_handoff>');
  await settle();
  const review = taskStore.getSubtask(a);
  assert.equal(review.leaseAttemptId, null);
  assert.equal(review.submission?.outcome, 'ready_for_review');
  assert.equal((await dispatch(15, a, 'draft')).reused, true);
  await assert.rejects(dispatch(22, a, 'other'), /SUBTASK_AWAITING_REVIEW.*longterm_subtask_add/);
  await assert.rejects(dispatch(15, a, 'overwrite'), /SUBTASK_AWAITING_REVIEW/);
  assert.deepEqual(taskStore.getSubtask(a), review);
  const retry = await service.delegateLocalWorker('studio', {
    taskId: first.task.id, stepId: first.step.id, workerMetabotId: 15, objective: 'Revise', idempotencyKey: 'retry',
  });
  assert.equal(taskStore.getSubtask(a).leaseAttemptId, retry.attempt.id);
  const reassign = () => service.reassignLocalWorker('studio', {
    stepId: first.step.id, workerMetabotId: 22, idempotencyKey: 'replace',
  });
  const replacement = await reassign();
  assert.equal(orchestrationStore.getAttempt(retry.attempt.id).status, 'cancelled');
  assert.equal((await reassign()).attempt.id, replacement.attempt.id);
  await settle();
  assert.equal(orchestrationStore.getAttempt(replacement.attempt.id).status, 'running');
  assert.equal(orchestrationStore.getStep(replacement.step.id).status, 'running');
  assert.equal(taskStore.getSubtask(a).leaseAttemptId, replacement.attempt.id);
  assert.equal(taskStore.getSubtask(a).assigneeMetabotId, 22);
  assert.equal(taskStore.listBoard().cards.length, 1);
  assert.equal(workers.size, 3);
});

test('reassignment stops only the validated old Worker, before the replacement starts and once across replays', async t => {
  const { taskStore, orchestrationStore, coworkStore, service, runner, workers, stopped, settle, a, b, dispatch } = await dispatchWorld(t);
  const first = await dispatch(15, a, 'first');
  const sibling = await dispatch(15, b, 'sibling');
  const replace = workerMetabotId => service.reassignLocalWorker('studio', {
    stepId: first.step.id, workerMetabotId, idempotencyKey: 'replace',
  });
  await assert.rejects(replace(999), /WORKER_NOT_FOUND/);
  assert.deepEqual(stopped, []);
  assert.equal(orchestrationStore.getAttempt(first.attempt.id).status, 'running');
  const events = [];
  runner.on('stopped', (id, reason) => events.push({
    id, reason, started: workers.size, oldStatus: orchestrationStore.getAttempt(first.attempt.id).status,
  }));
  const replacement = await replace(22);
  assert.equal((await replace(22)).reused, true);
  await settle();
  assert.deepEqual(stopped, [first.attempt.workerSessionId]);
  assert.equal(events[0].started, 2);
  assert.equal(events[0].oldStatus, 'cancelled');
  assert.match(events[0].reason, /reassigned/i);
  assert.equal(coworkStore.getSession(first.attempt.workerSessionId).status, 'stopped');
  assert.equal(coworkStore.getSession(sibling.attempt.workerSessionId).status, 'running');
  assert.equal(orchestrationStore.getTask(first.task.id).status, 'running');
  assert.equal(orchestrationStore.getStep(first.step.id).activeAttemptId, replacement.attempt.id);
  assert.equal(taskStore.getSubtask(a).leaseAttemptId, replacement.attempt.id);
  assert.equal(taskStore.getSubtask(b).leaseAttemptId, sibling.attempt.id);
});

test('session-bound and coerced task IDs enforce the same lease as explicit IDs', async t => {
  const { taskStore, service, project, a, dispatch } = await dispatchWorld(t);
  const first = await dispatch(15, a, 'draft');
  assert.ok(taskStore.bindSession(a, 'bound', 'twin').ok);
  const input = { workerMetabotId: 22, objective: 'Parallel review' };
  await assert.rejects(service.delegateLocalWorker('bound', input), /SUBTASK_ALREADY_LEASED/);
  await assert.rejects(service.delegateLocalWorker('studio', { ...input, longtermSubtaskId: a }), /SUBTASK_ALREADY_LEASED/);
  await assert.rejects(service.delegateLocalWorker('studio', {
    ...input, taskId: project.id, stepId: a,
  }), /SUBTASK_ALREADY_LEASED/);
  assert.equal(taskStore.getSubtask(a).leaseAttemptId, first.attempt.id);
});

test('an invalid explicit target cannot stop an unrelated Studio quick card', async t => {
  const { service, stopped, taskStore, workers } = await dispatchWorld(t);
  const input = { workerMetabotId: 15, objective: 'Quick draft' };
  const first = await service.delegateLocalWorker('studio', input);
  await assert.rejects(service.delegateLocalWorker('studio', {
    ...input, objective: 'Other project', longtermTaskId: 'ltt_missing',
  }), /ORCHESTRATION_TASK_BINDING_UNAVAILABLE/);
  assert.deepEqual(stopped, []);
  assert.equal(workers.size, 1);
  assert.equal(taskStore.getSubtask(first.task.longtermSubtaskId).leaseAttemptId, first.attempt.id);
});

test('unbound steps allow parallel siblings but reject duplicate attempts and unrelated replay keys', async t => {
  const { service, stopped, orchestrationStore, workers } = await dispatchWorld(t);
  const dispatch = extra => service.delegateLocalWorker('plain', { workerMetabotId: 15, objective: 'Draft', ...extra });
  const first = await dispatch({ idempotencyKey: 'first' });
  const taskId = first.task.id;
  const sibling = await dispatch({ taskId, workerMetabotId: 22, idempotencyKey: 'sibling' });
  assert.notEqual(first.step.id, sibling.step.id);
  await assert.rejects(dispatch({ taskId, stepId: first.step.id }), /ORCHESTRATION_STEP_ALREADY_RUNNING/);
  await assert.rejects(service.reassignLocalWorker('plain', {
    stepId: first.step.id, workerMetabotId: 22, idempotencyKey: 'sibling',
  }), /ORCHESTRATION_IDEMPOTENCY_TARGET_MISMATCH/);
  assert.equal(orchestrationStore.getStep(first.step.id).activeAttemptId, first.attempt.id);
  assert.equal(workers.size, 2);
  assert.deepEqual(stopped, []);
});

test('self-submission before the turn ends stays protected through review and reopens on rejection', async t => {
  const { taskStore, service, finish, settle, stopped, a, dispatch } = await dispatchWorld(t);
  const first = await dispatch(15, a, 'draft');
  const submitted = taskStore.submitSubtaskWork(a, {
    workerMetabotId: 15, workerSessionId: first.attempt.workerSessionId, attemptId: first.attempt.id,
    outcome: 'ready_for_review', summary: 'draft ready',
  }, 'worker:15');
  assert.equal(submitted.value.leaseAttemptId, null);
  await assert.rejects(dispatch(22, a, 'early'), /SUBTASK_ALREADY_LEASED/);
  await assert.rejects(dispatch(15, a, 'revise'), /SUBTASK_AWAITING_REVIEW/);
  assert.deepEqual(stopped, []);
  finish(first.attempt.workerSessionId, 'Submitted');
  await settle();
  assert.ok(taskStore.proposeSubtask(a, {
    evidence: [{ kind: 'file', uri: '/tmp/report.md' }], summary: 'draft',
  }, 'twin').ok);
  await assert.rejects(dispatch(22, a, 'pending'), /SUBTASK_AWAITING_REVIEW/);
  await assert.rejects(dispatch(15, a, 'retry', {
    taskId: first.task.id, stepId: first.step.id,
  }), /SUBTASK_AWAITING_REVIEW/);
  await assert.rejects(service.reassignLocalWorker('studio', {
    stepId: first.step.id, workerMetabotId: 22,
  }), /SUBTASK_AWAITING_REVIEW/);
  assert.equal(taskStore.getSubtask(a).leaseAttemptId, null);
  assert.ok(taskStore.rejectSubtask(a, 'owner', 'Please revise').ok);
  const next = await dispatch(22, a, 'revision');
  assert.equal(taskStore.getSubtask(a).leaseAttemptId, next.attempt.id);
});

test('a queued attempt blocks parallel dispatch and cannot reclaim a step after reassignment', async t => {
  const gate = Promise.withResolvers();
  const { taskStore, orchestrationStore, service, settle, a, dispatch } = await dispatchWorld(t, gate.promise);
  const first = await dispatch(15, a, 'queued');
  assert.equal(first.attempt.status, 'queued');
  await assert.rejects(dispatch(22, a, 'duplicate'), /SUBTASK_ALREADY_LEASED/);
  const replacement = await service.reassignLocalWorker('studio', { stepId: first.step.id, workerMetabotId: 22 });
  gate.resolve();
  await settle();
  assert.equal(orchestrationStore.getStep(first.step.id).activeAttemptId, replacement.attempt.id);
  assert.equal(taskStore.getSubtask(a).leaseAttemptId, replacement.attempt.id);
});

test('a recoverable timeout still owns its lease but a restart failure permits a retry', async t => {
  const { taskStore, orchestrationStore, service, a, dispatch } = await dispatchWorld(t);
  const first = await dispatch(15, a, 'draft');
  orchestrationStore.updateAttempt(first.attempt.id, 'timed_out');
  await assert.rejects(dispatch(22, a, 'duplicate'), /SUBTASK_ALREADY_LEASED/);
  assert.equal(orchestrationStore.recoverAfterRestart().attempts, 1);
  assert.equal(taskStore.getSubtask(a).leaseAttemptId, first.attempt.id);
  const retry = await service.delegateLocalWorker('studio', {
    taskId: first.task.id, stepId: first.step.id, workerMetabotId: 15, objective: 'Resume',
  });
  assert.equal(taskStore.getSubtask(a).leaseAttemptId, retry.attempt.id);
});

test('Phase 2 orchestration guards: blocks cross-session G1 duplicate-subtask lease collision AND prevents Studio second-Worker quick-card hijack', async () => {
  const world = await createTestWorld();
  try {
    let releaseFirstWorker;
    const firstWorkerGate = new Promise((resolve) => {
      releaseFirstWorker = resolve;
    });

    const directory = {
      getSession: (id) => ({ id, metabotId: 1 }),
      listMetabots: () => world.bots,
      getOwnerGlobalMetaId: () => 'owner-gmid',
    };

    const service = new TwinOrchestrationService({
      orchestrationStore: world.orchestrationStore,
      coworkStore: world.coworkStore,
      coworkRunner: { stopSession: () => {} },
      directory,
      getMetabotById: (id) => world.bots.find((b) => b.id === id) ?? null,
      getWorkerWorkspace: (id) => path.join(world.dir, `worker-${id}`),
      longTermTaskStore: () => world.taskStore,
      isStudioSourceSession: (sid) => sid.startsWith('studio-'),
      runWorkerTurn: async (params) => {
        params.onSessionCreated?.(`w-sess-${params.metabotId}`);
        await firstWorkerGate;
        return 'Completed.\n<worker_handoff>{"state":"ready","summary":"all green","deliverables":["/tmp/out.md"],"verificationEvidence":["checked"],"blockers":[],"humanAction":null}</worker_handoff>';
      },
    });

    // A) Cross-session G1 collision test: mainline session dispatches subtask S-G1 to Worker #15
    const project = world.taskStore.createUnifiedTask(
      {
        title: 'Commercialization Mainline',
        goal: 'Ship G1',
        subtasks: [{ title: 'G1 Payment Card Emitter' }],
      },
      'twin',
    );
    const g1TaskId = project.value.id;
    const g1SubId = project.value.subtasks[0].id;

    await service.delegateLocalWorker('mainline-lt-sess', {
      workerMetabotId: 15,
      objective: 'Implement G1 on mainline',
      longtermTaskId: g1TaskId,
      longtermSubtaskId: g1SubId,
    });

    // Now a SECOND session ('studio-sess-1') tries to dispatch the SAME subtask S-G1 concurrently -> REFUSED!
    await assert.rejects(
      () =>
        service.delegateLocalWorker('studio-sess-1', {
          workerMetabotId: 15,
          objective: 'Duplicate G1 dispatch from Studio',
          longtermTaskId: g1TaskId,
          longtermSubtaskId: g1SubId,
        }),
      /SUBTASK_ALREADY_LEASED/,
    );

    // B) Studio quick-card hijack protection: Worker #15 gets auto-quick-card Q1;
    // then Twin accidentally passes Q1's longtermTaskId while delegating to Eleven (#22)!
    const d1 = await service.delegateLocalWorker('studio-sess-1', {
      workerMetabotId: 15,
      taskIntent: 'Publish multisig skill',
      objective: 'Publish skill and tutorial',
    });
    const q1TaskId = d1.task.longtermTaskId;
    assert.ok(q1TaskId);

    const d2 = await service.delegateLocalWorker('studio-sess-1', {
      workerMetabotId: 22,
      taskIntent: 'Generate 3 multisig cover images',
      objective: 'Create 3 cover candidates',
      longtermTaskId: q1TaskId, // accidental reuse of Worker #15's quick card!
    });
    assert.notEqual(
      d2.task.longtermTaskId,
      q1TaskId,
      'Eleven delegation must get its own independent parallel task card instead of hijacking Ama quick card',
    );

    // Release workers and verify auto-backfill onto Subtask blackboard
    releaseFirstWorker();
    await new Promise((r) => setTimeout(r, 40));
    const settledSub = world.taskStore.getSubtask(g1SubId);
    assert.equal(settledSub.leaseAttemptId, null, 'lease released after settlement');
    assert.equal(settledSub.submission?.outcome, 'ready_for_review');
    assert.equal(settledSub.submission?.artifacts[0]?.uri, '/tmp/out.md');
  } finally {
    world.dispose();
  }
});

test('same-bot reassignment fences old sessions, including tool writes after lease release', async t => {
  const world = await createTestWorld();
  t.after(world.dispose);
  const { taskStore, orchestrationStore, bots, coworkStore } = world;
  let serial = 0;
  const service = new TwinOrchestrationService({
    orchestrationStore, coworkStore, coworkRunner: { stopSession() {} },
    directory: {
      getSession: id => ({ id, metabotId: 1 }), listMetabots: () => bots,
      getOwnerGlobalMetaId: () => 'owner-gmid',
    },
    getMetabotById: id => bots.find(b => b.id === id),
    getWorkerWorkspace: () => world.dir,
    longTermTaskStore: () => taskStore,
    runWorkerTurn: async params => {
      params.onSessionCreated('run-' + (++serial));
      return new Promise(() => {});
    },
  });
  const task = taskStore.createUnifiedTask({ title: 'Audit', goal: 'Review results' }, 'twin').value;
  const subtaskId = task.subtasks[0].id;
  const first = await service.delegateLocalWorker('studio', {
    workerMetabotId: 15, objective: 'Audit', longtermTaskId: task.id, longtermSubtaskId: subtaskId,
    idempotencyKey: 'first',
  });
  const second = await service.reassignLocalWorker('studio', {
    stepId: first.step.id, workerMetabotId: 15, objective: 'Audit again', idempotencyKey: 'second',
  });
  const tools = session => makeToolHarness({
    store: () => taskStore, getAppLanguage: () => 'en',
    resolveSessionIdentity: () => ({ actor: 'worker:15', metabotId: 15, isTwin: false }),
  }, session);
  const submit = { subtaskId, outcome: 'ready_for_review', summary: 'final' };
  const stale = tools('run-1');
  const active = tools('run-2');
  const progress = { subtaskId, note: 'working' };
  assert.equal(taskStore.getSubtask(subtaskId).leaseAttemptId, second.attempt.id);
  assert.equal((await stale.call('task_subtask_progress', progress)).isError, true);
  assert.equal((await stale.call('task_subtask_submit', submit)).isError, true);
  assert.equal(taskStore.submitSubtaskWork(subtaskId, {
    ...submit, workerMetabotId: 15, attemptId: first.attempt.id,
  }, 'worker:15').ok, false);
  assert.equal(taskStore.submitSubtaskWork(subtaskId, {
    ...submit, workerMetabotId: 22, attemptId: second.attempt.id,
  }, 'worker:22').ok, false);
  assert.equal(taskStore.getSubtask(subtaskId).leaseAttemptId, second.attempt.id);
  assert.equal((await active.call('task_subtask_progress', progress)).isError, false);
  assert.equal((await active.call('task_subtask_submit', submit)).isError, false);
  assert.equal(taskStore.getSubtask(subtaskId).leaseAttemptId, null);
  assert.equal((await stale.call('task_subtask_submit', { ...submit, summary: 'late' })).isError, true);
  assert.equal(taskStore.getSubtask(subtaskId).submission.summary, 'final');
});
