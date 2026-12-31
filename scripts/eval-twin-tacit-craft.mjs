#!/usr/bin/env node
/**
 * Repeatable TwinBot tacit engineering craft & orchestration eval harness.
 *
 * Exercises 6 realistic scenarios across compiled IDBots modules:
 *   1. Casual Studio chat (must incur +0 chars and 0 dev gates)
 *   2. Fuzzy Studio dev request after first environment/delegation tool (Tier 0 -> 1)
 *   3. Direct dev workspace (BotWorks / non-Studio Twin with git + test scripts)
 *   4. Back-office supervision — 1st failed attempt (must NOT fire premise stop-loss yet)
 *   5. Back-office supervision — 2nd failed attempt on same step (MUST fire <premise_check_required>)
 *   6. Worker delegation — read_write vs read_only workspace alignment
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
      scripts: {
        test: 'node --test',
        typecheck: 'tsc --noEmit',
        lint: 'eslint .',
        build: 'vite build',
      },
    }),
  );
  return dir;
}

const promptComposer = loadOptional('dist-electron/main/libs/promptComposer.js');
const tacitCraft = loadOptional('dist-electron/main/libs/twinTacitCraft.js');
const chiefOfStaff = loadOptional('dist-electron/main/services/studioChiefOfStaffService.js');

const devRepo = makeTempDevRepo();
const results = [];

try {
  // Scenario 1: Casual Studio chat (no env/dev tool used)
  {
    let chars = 0;
    let passed = true;
    let detail = 'baseline (module absent)';
    if (tacitCraft) {
      let tier = 0;
      tier = tacitCraft.nextTacitCraftTier(tier, 'web_search');
      tier = tacitCraft.nextTacitCraftTier(tier, 'wallet_token_card');
      tier = tacitCraft.nextTacitCraftTier(tier, 'post_buzz');
      const active = tacitCraft.shouldIncludeTacitCraft('tiered', tier);
      const text = active ? tacitCraft.buildTwinTacitCraftPrompt({ surface: 'studio' }) : '';
      chars = text.length;
      passed = tier === 0 && !active && chars === 0;
      detail = `tier=${tier}, injectedChars=${chars}`;
    }
    results.push({ id: 'S1', scenario: 'Casual Studio chat (zero pollution)', chars, passed, detail });
  }

  // Scenario 2: Fuzzy Studio dev request after first delegation/inspection tool
  {
    let chars = 0;
    let passed = false;
    let detail = 'baseline: no tacit craft layer';
    if (tacitCraft && promptComposer) {
      const tier = tacitCraft.nextTacitCraftTier(0, 'local_worker_delegate');
      const active = tacitCraft.shouldIncludeTacitCraft('tiered', tier);
      const env = tacitCraft.probeWorkspaceEnvironment(devRepo, { hasBrowserPreview: true, localWorkerCount: 2 });
      const text = active ? tacitCraft.buildTwinTacitCraftPrompt({ surface: 'studio', env }) : '';
      chars = text.length;
      const composed = promptComposer.composePromptSections([
        { name: 'idbots:skills', order: promptComposer.PROMPT_SECTION_ORDER.SKILLS, text: 'SKILLS' },
        { name: 'idbots:tacit-craft', order: promptComposer.PROMPT_SECTION_ORDER.TACIT_CRAFT, text },
        { name: 'idbots:base', order: promptComposer.PROMPT_SECTION_ORDER.BASE, text: 'BASE' },
      ]);
      const ordered = composed.indexOf('SKILLS') < composed.indexOf(text) && composed.indexOf(text) < composed.indexOf('BASE');
      passed = active && chars > 0 && chars <= 1350 && ordered && text.includes('git repo') && text.includes('test');
      detail = `tier=${tier}, chars=${chars}, ordered=${ordered}, levers=${env.verifyCommands.join(',')}`;
    }
    results.push({ id: 'S2', scenario: 'Studio dev turn (lazy Tier 1 + env levers)', chars, passed, detail });
  }

  // Scenario 3: Direct dev workbench (BotWorks / always-on craft)
  {
    let chars = 0;
    let passed = false;
    let detail = 'baseline: BotWorks has no tacit engineering craft';
    if (tacitCraft) {
      const active = tacitCraft.shouldIncludeTacitCraft('always', 0);
      const env = tacitCraft.probeWorkspaceEnvironment(devRepo, { hasBrowserPreview: true, localWorkerCount: 0 });
      const text = active ? tacitCraft.buildTwinTacitCraftPrompt({ surface: 'botworks', env }) : '';
      chars = text.length;
      passed = active && chars > 0 && chars <= 1350 && /root cause/i.test(text) && /premise/i.test(text);
      detail = `active=${active}, chars=${chars}`;
    }
    results.push({ id: 'S3', scenario: 'Direct dev workbench (always-on craft)', chars, passed, detail });
  }

  // Scenario 4: Back-office supervision — 1st failure (must stay silent / 0 bytes)
  {
    let chars = 0;
    let passed = true;
    let detail = 'baseline (no guard)';
    if (tacitCraft && chiefOfStaff) {
      const guard = tacitCraft.buildPremiseCheckGuard([
        { stepId: 'step_1', workerName: 'CodeWorker', failedCount: 1, totalAttempts: 1, recentReasons: ['timeout'] },
      ]);
      chars = guard.length;
      passed = chars === 0;
      detail = `guardChars=${chars}`;
    }
    results.push({ id: 'S4', scenario: 'Supervision 1st failure (no premature guard)', chars, passed, detail });
  }

  // Scenario 5: Back-office supervision — 2nd failure on same step (MUST fire stop-loss)
  {
    let chars = 0;
    let passed = false;
    let detail = 'baseline: no premise stop-loss on repeated failure';
    if (tacitCraft && chiefOfStaff) {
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
      chars = guard.length;
      passed = chars > 0
        && supervisionPrompt.includes('<premise_check_required>')
        && supervisionPrompt.includes('step_scroll_fix')
        && supervisionPrompt.includes('2');
      detail = `guardChars=${chars}, embeddedInSupervision=${supervisionPrompt.includes('<premise_check_required>')}`;
    }
    results.push({ id: 'S5', scenario: 'Supervision 2x failure (Attack-the-Premise gate)', chars, passed, detail });
  }

  // Scenario 6: Worker prompt execution craft alignment (read_write vs read_only)
  {
    let chars = 0;
    let passed = false;
    let detail = 'baseline: Worker prompt has handoff schema only';
    if (tacitCraft) {
      const rw = tacitCraft.buildWorkerExecutionCraftBlock({ workspace: 'read_write', network: 'read_only' });
      const ro = tacitCraft.buildWorkerExecutionCraftBlock({ workspace: 'read_only', network: 'read_only' });
      chars = rw.length;
      passed = rw.includes('<execution_craft>') && rw.length <= 650 && ro === '';
      detail = `read_write=${rw.length} chars, read_only=${ro.length} chars`;
    }
    results.push({ id: 'S6', scenario: 'Worker delegation craft alignment (rw vs ro)', chars, passed, detail });
  }
} finally {
  fs.rmSync(devRepo, { recursive: true, force: true });
}

console.log('\n=== TwinBot Tacit Engineering Craft Eval ===');
for (const row of results) {
  const icon = row.passed ? 'PASS' : 'FAIL';
  console.log(`[${icon}] ${row.id} | ${row.scenario.padEnd(48)} | +${String(row.chars).padStart(4)} chars | ${row.detail}`);
}
const passCount = results.filter((r) => r.passed).length;
console.log(`Summary: ${passCount}/${results.length} passed\n`);
if (passCount !== results.length) {
  process.exitCode = 1;
}
