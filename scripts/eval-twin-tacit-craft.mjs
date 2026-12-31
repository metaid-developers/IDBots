#!/usr/bin/env node
/**
 * Repeatable TwinBot environment-craft, Dream growth & orchestration eval harness.
 *
 * Exercises 8 concrete scenarios across compiled IDBots modules:
 *   1. Casual Studio chat (must incur +0 chars and 0 dev gates)
 *   2. Cold-start Studio dev turn (Tier 0 -> 1, persona-neutral seed + env levers)
 *   3. Mature Bot with Dream-grown craft (cold-start seed fades out; objective levers only)
 *   4. Direct dev workbench (BotWorks always-on objective levers)
 *   5. Back-office supervision — 1st failure (0 bytes, no premature guard)
 *   6. Back-office supervision — 2nd failure on same step (<premise_check_required>)
 *   7. Worker delegation alignment (read_write vs read_only)
 *   8. Nightly Dream reflection (persona-preserving growth on dev day; 0 bytes on casual day)
 *
 * Run: node scripts/eval-twin-tacit-craft.mjs
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Module from 'node:module';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const require = Module.createRequire(import.meta.url);

function loadOptional(relPath) {
  const full = path.join(repoRoot, relPath);
  if (!fs.existsSync(full)) return null;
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

function makeTempDevRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'idbots-tacit-eval-'));
  fs.mkdirSync(path.join(dir, '.git'));
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({
      name: 'sample-app',
      scripts: { test: 'node --test', typecheck: 'tsc --noEmit', lint: 'eslint .', build: 'vite build' },
    }),
  );
  return dir;
}

const promptComposer = loadOptional('dist-electron/main/libs/promptComposer.js');
const tacitCraft = loadOptional('dist-electron/main/libs/twinTacitCraft.js');
const chiefOfStaff = loadOptional('dist-electron/main/services/studioChiefOfStaffService.js');
const dreamPrompt = loadOptional('dist-electron/main/libs/dreamPrompt.js');

const devRepo = makeTempDevRepo();
const results = [];

try {
  // S1: Casual Studio chat
  {
    let tier = 0;
    tier = tacitCraft.nextTacitCraftTier(tier, 'web_search');
    tier = tacitCraft.nextTacitCraftTier(tier, 'wallet_token_card');
    tier = tacitCraft.nextTacitCraftTier(tier, 'post_buzz');
    const active = tacitCraft.shouldIncludeTacitCraft('tiered', tier);
    const text = active ? tacitCraft.buildTwinTacitCraftPrompt({ surface: 'studio' }) : '';
    results.push({
      id: 'S1',
      scenario: 'Casual Studio chat (zero pollution)',
      chars: text.length,
      passed: tier === 0 && !active && text.length === 0,
      detail: `tier=${tier}, injectedChars=${text.length}`,
    });
  }

  // S2: Cold-start Studio dev turn
  {
    const tier = tacitCraft.nextTacitCraftTier(0, 'local_worker_delegate');
    const active = tacitCraft.shouldIncludeTacitCraft('tiered', tier);
    const env = tacitCraft.probeWorkspaceEnvironment(devRepo, { hasBrowserPreview: true, localWorkerCount: 2 });
    const text = active ? tacitCraft.buildTwinTacitCraftPrompt({ surface: 'studio', env, hasDreamGrownCraft: false }) : '';
    const composed = promptComposer.composePromptSections([
      { name: 'idbots:skills', order: promptComposer.PROMPT_SECTION_ORDER.SKILLS, text: 'SKILLS' },
      { name: 'idbots:tacit-craft', order: promptComposer.PROMPT_SECTION_ORDER.TACIT_CRAFT, text },
      { name: 'idbots:base', order: promptComposer.PROMPT_SECTION_ORDER.BASE, text: 'BASE' },
    ]);
    const ordered = composed.indexOf('SKILLS') < composed.indexOf(text) && composed.indexOf(text) < composed.indexOf('BASE');
    const noClone = !/staff engineer/i.test(text);
    results.push({
      id: 'S2',
      scenario: 'Cold-start Studio dev turn (persona-neutral seed)',
      chars: text.length,
      passed: active && text.length > 0 && text.length <= 850 && ordered && noClone,
      detail: `tier=${tier}, chars=${text.length}, noPersonaClone=${noClone}`,
    });
  }

  // S3: Mature Bot with Dream-grown craft (seed fades out automatically)
  {
    const grown = tacitCraft.hasDreamGrownCraftKnowledge([
      { kind: 'principle', category: '工程' },
      { kind: 'pitfall', category: '协作' },
    ]);
    const env = tacitCraft.probeWorkspaceEnvironment(devRepo, { hasBrowserPreview: true, localWorkerCount: 2 });
    const text = tacitCraft.buildTwinTacitCraftPrompt({ surface: 'studio', env, hasDreamGrownCraft: grown });
    results.push({
      id: 'S3',
      scenario: 'Mature Bot (Dream-grown craft -> seed fades out)',
      chars: text.length,
      passed: grown && text.length > 0 && text.length <= 180 && text.includes('Available environment levers:') && !/Reproduce defects/i.test(text),
      detail: `grown=${grown}, leversOnlyChars=${text.length}`,
    });
  }

  // S4: Direct dev workbench
  {
    const active = tacitCraft.shouldIncludeTacitCraft('always', 0);
    const env = tacitCraft.probeWorkspaceEnvironment(devRepo, { hasBrowserPreview: true, localWorkerCount: 0 });
    const text = active ? tacitCraft.buildTwinTacitCraftPrompt({ surface: 'botworks', env, hasDreamGrownCraft: false }) : '';
    results.push({
      id: 'S4',
      scenario: 'Direct dev workbench (always-on env context)',
      chars: text.length,
      passed: active && text.length > 0 && text.length <= 850 && text.includes('git repo'),
      detail: `active=${active}, chars=${text.length}`,
    });
  }

  // S5: Supervision 1st failure
  {
    const guard = tacitCraft.buildPremiseCheckGuard([
      { stepId: 'step_1', workerName: 'CodeWorker', failedCount: 1, totalAttempts: 1, recentReasons: ['timeout'] },
    ]);
    results.push({
      id: 'S5',
      scenario: 'Supervision 1st failure (no premature guard)',
      chars: guard.length,
      passed: guard.length === 0,
      detail: `guardChars=${guard.length}`,
    });
  }

  // S6: Supervision 2x failure
  {
    const guard = tacitCraft.buildPremiseCheckGuard([
      {
        stepId: 'step_scroll_fix',
        workerName: 'CodeWorker',
        failedCount: 2,
        totalAttempts: 2,
        recentReasons: ['scroll still drifts after debounce tweak', 'test failed: drift persisted at 750ms'],
      },
    ]);
    const supervisionPrompt = chiefOfStaff.buildSupervisionPrompt({
      originStudioSessionId: 'studio_1',
      longtermTaskId: 'ltt_1',
      longtermSubtaskId: 'sub_1',
      events: [{
        task: { id: 'orch_1', ownerIntent: 'fix idle scroll drift', longtermTaskId: 'ltt_1', longtermSubtaskId: 'sub_1' },
        attempt: { id: 'att_2', stepId: 'step_scroll_fix', workerMetabotId: 2, workerSessionId: 'ws_2' },
        workerName: 'CodeWorker',
        outcome: 'failed',
        notifySummaryText: 'scroll drift still reproduces',
      }],
      openSiblings: [],
      premiseCheckBlock: guard,
      reportsDir: path.join(devRepo, 'reports'),
      language: 'zh',
    });
    results.push({
      id: 'S6',
      scenario: 'Supervision 2x failure (Attack-the-Premise gate)',
      chars: guard.length,
      passed: guard.length > 0 && supervisionPrompt.includes('<premise_check_required>') && supervisionPrompt.includes('step_scroll_fix'),
      detail: `guardChars=${guard.length}, embedded=${supervisionPrompt.includes('<premise_check_required>')}`,
    });
  }

  // S7: Worker delegation alignment
  {
    const rw = tacitCraft.buildWorkerExecutionCraftBlock({ workspace: 'read_write', network: 'read_only' });
    const ro = tacitCraft.buildWorkerExecutionCraftBlock({ workspace: 'read_only', network: 'read_only' });
    results.push({
      id: 'S7',
      scenario: 'Worker delegation alignment (rw vs ro)',
      chars: rw.length,
      passed: rw.includes('<execution_craft>') && rw.length <= 650 && ro === '',
      detail: `read_write=${rw.length} chars, read_only=${ro.length} chars`,
    });
  }

  // S8: Nightly Dream growth loop (dev day vs casual day)
  {
    const casual = dreamPrompt.buildDreamPrompt({
      botName: 'Mark IV',
      role: '数字伙伴',
      soul: '温暖机灵',
      date: '2026-12-31',
      activity: { date: '2026-12-31', sessions: [], taskRuns: [], orderCount: 0, groupTasks: [], studioDelegations: [] },
    });
    const dev = dreamPrompt.buildDreamPrompt({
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
          ownerIntent: 'fix scroll drift',
          status: 'completed',
          workerNames: ['Mark V'],
          attemptCount: 3,
          completedAttempts: 1,
          failedOrCancelledAttempts: 2,
          maxStepAttempts: 3,
          premiseStopLossTriggered: true,
          recentFailureReasons: ['scroll drift at 750ms'],
          longtermTaskId: 'ltt_1',
          updatedAtMs: Date.now(),
        }],
      },
    });
    const delta = dev.user.length - casual.user.length;
    const passed = !casual.user.includes('关于工程与任务编排的自我生长')
      && dev.user.includes('关于工程与任务编排的自我生长')
      && dev.user.includes('保持你自己的先天人格与判断口吻')
      && dev.user.includes('触发连败止损');
    results.push({
      id: 'S8',
      scenario: 'Nightly Dream growth (persona-preserving reflection)',
      chars: delta,
      passed,
      detail: `casualInjected=false, devDelta=+${delta} chars`,
    });
  }
} finally {
  fs.rmSync(devRepo, { recursive: true, force: true });
}

console.log('\n=== TwinBot Environment Craft & Dream Growth Eval ===');
for (const row of results) {
  const icon = row.passed ? 'PASS' : 'FAIL';
  console.log(`[${icon}] ${row.id} | ${row.scenario.padEnd(52)} | +${String(row.chars).padStart(4)} chars | ${row.detail}`);
}
const passCount = results.filter((r) => r.passed).length;
console.log(`Summary: ${passCount}/${results.length} passed\n`);
if (passCount !== results.length) {
  process.exitCode = 1;
}
