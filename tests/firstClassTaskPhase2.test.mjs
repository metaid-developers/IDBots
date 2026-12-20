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
    const checks = [
      { criterion: 1, resultId: guardId, expectedText: 'guard checked', verdict: 'pass', observation: 'Reviewed guard' },
      { criterion: 2, resultId: testId, expectedText: '29 tests passed', verdict: 'pass', observation: 'Reproduced locally' },
    ];
    const verify = (items, key = token) => twinTools.call('task_subtask_verify', { ...request, token: key, checks: items });
    assert.equal((await verify([checks[0]])).isError, true);
    assert.equal((await verify(checks, 'old')).isError, true);
    assert.equal((await verify([checks[0], { ...checks[1], resultId: 'invented' }])).isError, true);
    const bad = await verify([checks[0], { ...checks[1], resultId: failedId, expectedText: 'green' }]);
    assert.equal(bad.json.next, 'rework');
    assert.equal(world.taskStore.getSubtask(sub1Id).status, 'in_progress');
    const mismatch = await verify([checks[0], { ...checks[1], expectedText: '30 tests' }]);
    assert.equal(mismatch.json.report.passed, false);
    assert.equal((await twinTools.call('task_subtask_propose', {
      ...request, summary: 'please approve', evidence: [{ kind: 'file', uri: '/report' }],
    })).isError, true);
    const passed = await verify(checks);
    assert.equal(passed.json.report.passed, true);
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

    // Once owner approves in chat, Twin passes ownerApprovedInChat: true -> closes cleanly to done!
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

async function dispatchWorld(t, firstSessionGate) {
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
    isStudioSourceSession: id => id === 'studio',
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
  const project = taskStore.createUnifiedTask({
    title: 'Parallel project', goal: 'Deliver two independent reports',
    subtasks: [{ title: 'Analysis' }, { title: 'Review' }], activateImmediately: true,
  }, 'twin', 'project').value;
  const [a, b] = project.subtasks.map(sub => sub.id);
  const dispatch = (workerMetabotId, longtermSubtaskId, idempotencyKey, extra = {}) =>
    service.delegateLocalWorker('studio', {
      objective: idempotencyKey, workerMetabotId, idempotencyKey,
      longtermTaskId: project.id, longtermSubtaskId, ...extra,
    });
  return { ...world, workers, stopped, settle, service, runner, finish, project, a, b, dispatch };
}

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
