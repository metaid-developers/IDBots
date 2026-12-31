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

test('tacit craft tier stays 0 on casual/social/wallet tools and bumps monotonically on dev/delegation tools', () => {
  for (const casual of ['web_search', 'web_fetch', 'wallet_token_card', 'post_buzz', 'owner_update', 'knowledge_recall', '']) {
    assert.equal(craft.nextTacitCraftTier(0, casual), 0, `${casual} must not trigger tacit craft`);
  }
  for (const trigger of ['bash', 'Bash', 'read', 'edit', 'grep', 'local_worker_delegate', 'task_create', 'task_subtask_verify', 'twin_task_reassign']) {
    assert.equal(craft.nextTacitCraftTier(0, trigger), 1, `${trigger} must bump tier to 1`);
  }
  // Monotonic: never drops back once active.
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

    // Missing directory degrades cleanly with no throws.
    const missing = craft.probeWorkspaceEnvironment(path.join(dir, 'does-not-exist'));
    assert.equal(missing.isGitRepo, false);
    assert.deepEqual(missing.verifyCommands, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('buildTwinTacitCraftPrompt stays within tight char budget and slots between SKILLS and BASE', () => {
  const env = {
    isGitRepo: true,
    hasPackageJson: true,
    verifyCommands: ['test', 'typecheck', 'lint'],
    hasBrowserPreview: true,
    localWorkerCount: 2,
  };
  for (const surface of ['studio', 'botworks', 'supervision']) {
    const text = craft.buildTwinTacitCraftPrompt({ surface, env });
    assert.ok(text.length > 400 && text.length <= 1350, `${surface} prompt length ${text.length} out of budget`);
    assert.match(text, /## Tacit Engineering Craft/);
    assert.match(text, /root cause/i);
    assert.match(text, /premise/i);
  }
  assert.ok(composer.PROMPT_SECTION_ORDER.SKILLS < composer.PROMPT_SECTION_ORDER.TACIT_CRAFT);
  assert.ok(composer.PROMPT_SECTION_ORDER.TACIT_CRAFT < composer.PROMPT_SECTION_ORDER.BASE);
});

test('buildPremiseCheckGuard stays silent on 1st failure and fires stop-loss on >=2 failures or >=3 attempts', () => {
  // 1st failure: 0 bytes.
  assert.equal(
    craft.buildPremiseCheckGuard([
      { stepId: 'step_a', workerName: 'DevBot', failedCount: 1, totalAttempts: 1, recentReasons: ['boom'] },
    ]),
    '',
  );

  // 2 completed attempts: 0 bytes.
  assert.equal(
    craft.buildPremiseCheckGuard([
      { stepId: 'step_b', workerName: 'DevBot', failedCount: 0, totalAttempts: 2, recentReasons: [] },
    ]),
    '',
  );

  // 2 failed attempts: fires stop-loss with step id and recent reasons.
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
  assert.match(onTwoFails, /same drift after debounce change/);

  // 3 total attempts (e.g. repeated rework loops even with 0 hard crashes): also fires stop-loss.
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

test('compiled runtime modules wire tacit craft, supervision premise guard, and Worker execution craft', () => {
  const runnerSrc = fs.readFileSync(path.join(repoRoot, 'dist-electron/main/libs/coworkRunner.js'), 'utf8');
  assert.match(runnerSrc, /idbots:tacit-craft/);
  assert.match(runnerSrc, /noteToolCallForTacitCraftTier/);
  assert.match(runnerSrc, /buildTacitCraftPromptForSession/);

  const orchSrc = fs.readFileSync(path.join(repoRoot, 'dist-electron/main/services/twinOrchestrationService.js'), 'utf8');
  assert.match(orchSrc, /buildWorkerExecutionCraftBlock/);

  const mainSrc = fs.readFileSync(path.join(repoRoot, 'dist-electron/main/main.js'), 'utf8');
  assert.match(mainSrc, /listStepAttempts/);

  // Supervision prompt embeds premiseCheckBlock cleanly when present and omits it when empty.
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
