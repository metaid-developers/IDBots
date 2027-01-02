import assert from 'node:assert/strict';
import fs from 'node:fs';
import Module from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const require = Module.createRequire(import.meta.url);

function loadCompiled(relPath) {
  const full = path.join(repoRoot, relPath);
  const origLoad = Module._load;
  Module._load = function patched(request, parent, isMain) {
    if (request === 'electron') {
      return {
        app: {
          getAppPath: () => repoRoot,
          getPath: () => repoRoot,
          getPreferredSystemLanguages: () => ['zh-CN'],
          getLocale: () => 'zh-CN',
        },
      };
    }
    return origLoad.call(this, request, parent, isMain);
  };
  try {
    delete require.cache[require.resolve(full)];
    return require(full);
  } finally {
    Module._load = origLoad;
  }
}

const craft = loadCompiled('dist-electron/main/libs/twinTacitCraft.js');
const composer = loadCompiled('dist-electron/main/libs/promptComposer.js');
const chiefOfStaff = loadCompiled('dist-electron/main/services/studioChiefOfStaffService.js');
const dreamPrompt = loadCompiled('dist-electron/main/libs/dreamPrompt.js');

test('tacit craft tier stays 0 on casual/social/wallet tools and bumps monotonically on dev/delegation tools', () => {
  for (const casual of ['web_search', 'web_fetch', 'wallet_token_card', 'post_buzz', 'owner_update', 'knowledge_recall', '']) {
    assert.equal(craft.nextTacitCraftTier(0, casual), 0, `${casual} must not trigger tacit craft`);
  }
  for (const trigger of ['bash', 'Bash', 'read', 'edit', 'grep', 'local_worker_delegate', 'task_create', 'task_subtask_verify', 'twin_task_reassign']) {
    assert.equal(craft.nextTacitCraftTier(0, trigger), 1, `${trigger} must bump tier to 1`);
  }
  assert.equal(craft.nextTacitCraftTier(1, 'web_search'), 1);
  assert.equal(craft.nextTacitCraftTier(1, 'post_buzz'), 1);
});

test('shouldIncludeTacitCraft honors tiered, always, and off modes', () => {
  assert.equal(craft.shouldIncludeTacitCraft('tiered', 0), false);
  assert.equal(craft.shouldIncludeTacitCraft('tiered', 1), true);
  assert.equal(craft.shouldIncludeTacitCraft('always', 0), true);
  assert.equal(craft.shouldIncludeTacitCraft('always', 1), true);
  assert.equal(craft.shouldIncludeTacitCraft('off', 0), false);
  assert.equal(craft.shouldIncludeTacitCraft('off', 1), false);
});

test('probeWorkspaceEnvironment detects git and runnable checks across languages and stays fail-safe', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'idbots-probe-'));
  try {
    fs.mkdirSync(path.join(dir, '.git'));
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ scripts: { test: 'node --test', lint: 'eslint .', build: 'vite build', dev: 'vite' } }),
    );
    fs.writeFileSync(path.join(dir, 'Cargo.toml'), '[package]\nname = "x"\n');

    const signals = craft.probeWorkspaceEnvironment(dir, { hasBrowserPreview: true, localWorkerCount: 3 });
    assert.equal(signals.isGitRepo, true);
    assert.equal(signals.hasPackageJson, true);
    assert.deepEqual(signals.verifyCommands, ['test', 'lint', 'build', 'cargo test']);
    assert.equal(signals.hasBrowserPreview, true);
    assert.equal(signals.localWorkerCount, 3);

    const formatted = craft.formatWorkspaceEnvironmentLevers(signals);
    assert.match(formatted, /git repo/);
    assert.match(formatted, /test, lint, build, cargo test/);
    assert.match(formatted, /browser preview/);
    assert.match(formatted, /3 local Workers/);

    const missing = craft.probeWorkspaceEnvironment(path.join(dir, 'does-not-exist'));
    assert.equal(missing.isGitRepo, false);
    assert.deepEqual(missing.verifyCommands, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('buildTwinTacitCraftPrompt preserves Bot personality diversity and fades out seed once Dream-grown craft exists', () => {
  const env = {
    isGitRepo: true,
    hasPackageJson: true,
    verifyCommands: ['test', 'typecheck', 'lint'],
    hasBrowserPreview: true,
    localWorkerCount: 2,
  };
  for (const surface of ['studio', 'botworks', 'supervision']) {
    const cold = craft.buildTwinTacitCraftPrompt({ surface, env, hasDreamGrownCraft: false });
    assert.ok(cold.length > 200 && cold.length <= 850, `${surface} cold-start length ${cold.length} out of budget`);
    assert.match(cold, /## Workspace Environment/);
    assert.doesNotMatch(cold, /staff engineer/i, 'daytime layer must not force one cloned persona');
    assert.match(cold, /keeping your own voice/i);

    // Mature Bot (grown its own principles/pitfalls in Dream): seed fades out, ONLY objective levers remain.
    const mature = craft.buildTwinTacitCraftPrompt({ surface, env, hasDreamGrownCraft: true });
    assert.ok(mature.length > 0 && mature.length <= 180, `${surface} mature levers length ${mature.length} too large`);
    assert.match(mature, /Available environment levers:/);
    assert.doesNotMatch(mature, /Reproduce defects/i, 'cold-start seed must fade out once Dream-grown craft exists');
  }
  // Mature Bot with no detected levers emits 0 bytes.
  assert.equal(craft.buildTwinTacitCraftPrompt({ surface: 'studio', env: null, hasDreamGrownCraft: true }), '');

  assert.ok(composer.PROMPT_SECTION_ORDER.SKILLS < composer.PROMPT_SECTION_ORDER.TACIT_CRAFT);
  assert.ok(composer.PROMPT_SECTION_ORDER.TACIT_CRAFT < composer.PROMPT_SECTION_ORDER.BASE);
});

test('hasDreamGrownCraftKnowledge detects Bot-grown engineering principles/pitfalls without false positives', () => {
  assert.equal(craft.hasDreamGrownCraftKnowledge([]), false);
  assert.equal(craft.hasDreamGrownCraftKnowledge([
    { kind: 'know_how', category: '工程' },
    { kind: 'know_how', category: '协作' },
  ]), false, 'ordinary know_how facts do not trigger seed fade-out');
  assert.equal(craft.hasDreamGrownCraftKnowledge([
    { kind: 'principle', category: '工程' },
    { kind: 'pitfall', category: '协作' },
  ]), true, '2 craft-scoped principles/pitfalls trigger seed fade-out');
  assert.equal(craft.hasDreamGrownCraftKnowledge([], 2), true, '2 validated proven techniques trigger seed fade-out');
});

test('buildPremiseCheckGuard stays silent on 1st failure and fires stop-loss on >=2 failures or >=3 attempts', () => {
  assert.equal(
    craft.buildPremiseCheckGuard([
      { stepId: 'step_a', workerName: 'DevBot', failedCount: 1, totalAttempts: 1, recentReasons: ['boom'] },
    ]),
    '',
  );
  assert.equal(
    craft.buildPremiseCheckGuard([
      { stepId: 'step_b', workerName: 'DevBot', failedCount: 0, totalAttempts: 2, recentReasons: [] },
    ]),
    '',
  );

  const onTwoFails = craft.buildPremiseCheckGuard([
    {
      stepId: 'step_c',
      workerName: 'DevBot',
      failedCount: 2,
      totalAttempts: 2,
      recentReasons: ['assertion failed: expected 0 got 750', 'same drift after debounce change'],
    },
  ]);
  assert.match(onTwoFails, /<premise_check_required>/);
  assert.match(onTwoFails, /step_c/);
  assert.match(onTwoFails, /2 failed \/ 2 total attempts/);

  const onThreeAttempts = craft.buildPremiseCheckGuard([
    { stepId: 'step_d', workerName: 'DevBot', failedCount: 0, totalAttempts: 3, recentReasons: [] },
  ]);
  assert.match(onThreeAttempts, /<premise_check_required>/);
  assert.match(onThreeAttempts, /step_d/);
});

test('summarizeStepFailures aggregates attempt history and deduplicates batch events', () => {
  const attemptsByStep = new Map([
    ['s1', [
      { id: 'a1', stepId: 's1', status: 'failed', error: 'timeout on build' },
      { id: 'a2', stepId: 's1', status: 'failed', error: 'still fails after retry' },
    ]],
  ]);
  const summary = craft.summarizeStepFailures(
    [
      { stepId: 's1', workerName: 'W1', latestOutcome: 'failed', latestDetail: 'err' },
      { stepId: 's1', workerName: 'W1', latestOutcome: 'failed', latestDetail: 'err' },
    ],
    (stepId) => attemptsByStep.get(stepId) ?? [],
  );
  assert.equal(summary.length, 1);
  assert.equal(summary[0].failedCount, 2);
  assert.equal(summary[0].totalAttempts, 2);
  assert.deepEqual(summary[0].recentReasons, ['timeout on build', 'still fails after retry']);
});

test('summarizeStepFailures skips settlements that carry no orchestration step id', () => {
  // A Worker settlement that is not bound to an orchestration step has no
  // step id; summarizing it must not throw or block the supervision turn.
  const summary = craft.summarizeStepFailures(
    [
      { stepId: undefined, workerName: 'W1', latestOutcome: 'completed' },
      { stepId: 's1', workerName: 'W2', latestOutcome: 'failed', latestDetail: 'err' },
    ],
    undefined,
  );
  assert.equal(summary.length, 1);
  assert.equal(summary[0].stepId, 's1');
  assert.equal(summary[0].failedCount, 1);
});

test('buildWorkerExecutionCraftBlock mounts for writable workspaces and stays empty for read-only', () => {
  const rw = craft.buildWorkerExecutionCraftBlock({ workspace: 'read_write', network: 'read_only' });
  const defaulted = craft.buildWorkerExecutionCraftBlock(undefined);
  const ro = craft.buildWorkerExecutionCraftBlock({ workspace: 'read_only', network: 'read_only' });
  const none = craft.buildWorkerExecutionCraftBlock({ workspace: 'none' });

  assert.match(rw, /<execution_craft>/);
  assert.ok(rw.length <= 650, `Worker execution_craft too verbose: ${rw.length} chars`);
  assert.equal(rw, defaulted);
  assert.equal(ro, '');
  assert.equal(none, '');
});

test('Dream prompt feeds engineering stop-loss signals and persona-preserving reflection ONLY when delegations occurred', () => {
  const emptyDay = dreamPrompt.buildDreamPrompt({
    botName: 'Mark IV',
    role: '数字伙伴',
    soul: '温暖机灵',
    date: '2026-12-31',
    activity: {
      date: '2026-12-31',
      sessions: [],
      taskRuns: [],
      orderCount: 0,
      groupTasks: [],
      studioDelegations: [],
    },
  });
  assert.equal(
    emptyDay.user.includes('关于工程与任务编排的自我生长'),
    false,
    'non-delegation dream pays 0 extra engineering reflection prose',
  );

  const devDay = dreamPrompt.buildDreamPrompt({
    botName: 'Mark IV',
    role: '数字伙伴',
    soul: '温暖机灵',
    date: '2026-12-31',
    activity: {
      date: '2026-12-31',
      sessions: [],
      taskRuns: [],
      orderCount: 0,
      groupTasks: [],
      studioDelegations: [{
        taskId: 'orch_1',
        ownerIntent: 'fix scroll drift bug',
        status: 'completed',
        workerNames: ['Mark V'],
        attemptCount: 3,
        completedAttempts: 1,
        failedOrCancelledAttempts: 2,
        maxStepAttempts: 3,
        premiseStopLossTriggered: true,
        recentFailureReasons: ['scroll still drifted at 750ms'],
        longtermTaskId: 'ltt_1',
        updatedAtMs: Date.now(),
      }],
    },
  });
  assert.match(devDay.user, /触发连败止损\(单步最多 3 次尝试\)/);
  assert.match(devDay.user, /scroll still drifted at 750ms/);
  assert.match(devDay.user, /关于工程与任务编排的自我生长/);
  assert.match(devDay.user, /保持你自己的先天人格与判断口吻/);
});

test('compiled runtime modules wire tacit craft, Dream growth signals, supervision premise guard, and Worker execution craft', () => {
  const runnerSrc = fs.readFileSync(path.join(repoRoot, 'dist-electron/main/libs/coworkRunner.js'), 'utf8');
  assert.match(runnerSrc, /idbots:tacit-craft/);
  assert.match(runnerSrc, /noteToolCallForTacitCraftTier/);
  assert.match(runnerSrc, /buildTacitCraftPromptForSession/);
  assert.match(runnerSrc, /hasDreamGrownCraftKnowledge/);

  const dreamStoreSrc = fs.readFileSync(path.join(repoRoot, 'dist-electron/main/dreamStore.js'), 'utf8');
  assert.match(dreamStoreSrc, /premiseStopLossTriggered/);
  assert.match(dreamStoreSrc, /recentFailureReasons/);

  const orchSrc = fs.readFileSync(path.join(repoRoot, 'dist-electron/main/services/twinOrchestrationService.js'), 'utf8');
  assert.match(orchSrc, /buildWorkerExecutionCraftBlock/);

  const mainSrc = fs.readFileSync(path.join(repoRoot, 'dist-electron/main/main.js'), 'utf8');
  assert.match(mainSrc, /listStepAttempts/);

  const baseParams = {
    originStudioSessionId: 'studio_1',
    longtermTaskId: 'ltt_1',
    longtermSubtaskId: 'sub_1',
    events: [{
      task: { id: 'orch_1', ownerIntent: 'fix bug', longtermTaskId: 'ltt_1', longtermSubtaskId: 'sub_1' },
      attempt: { id: 'att_2', stepId: 'step_x', workerMetabotId: 2, workerSessionId: 'ws_2' },
      workerName: 'DevBot',
      outcome: 'failed',
      notifySummaryText: 'failed again',
    }],
    openSiblings: [],
    reportsDir: '/tmp/reports',
    language: 'zh',
  };
  const withoutGuard = chiefOfStaff.buildSupervisionPrompt(baseParams);
  assert.equal(withoutGuard.includes('<premise_check_required>'), false);

  const guard = craft.buildPremiseCheckGuard([
    { stepId: 'step_x', workerName: 'DevBot', failedCount: 2, totalAttempts: 2, recentReasons: ['failed again'] },
  ]);
  const withGuard = chiefOfStaff.buildSupervisionPrompt({ ...baseParams, premiseCheckBlock: guard });
  assert.equal(withGuard.includes('<premise_check_required>'), true);
});
