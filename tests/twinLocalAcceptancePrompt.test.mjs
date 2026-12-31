import test from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';

const require = Module.createRequire(import.meta.url);
const originalLoad = Module._load;
Module._load = function (request) {
  if (request === 'electron') {
    return { app: { isPackaged: false, getAppPath: process.cwd, getPath: process.cwd } };
  }
  return originalLoad.apply(this, arguments);
};
const { CoworkRunner } = require('../dist-electron/main/libs/coworkRunner.js');
const { buildSupervisionPrompt } = require('../dist-electron/main/services/studioChiefOfStaffService.js');
const { evaluateTaskIntentScores, formatTaskIntentPromptHint } = require('../dist-electron/main/cerebellum/taskIntentRubric.js');
Module._load = originalLoad;

const supervision = (overrides) => buildSupervisionPrompt({
  originStudioSessionId: 'studio-1',
  longtermTaskId: 'linked-task',
  longtermSubtaskId: 'worker-step',
  reportsDir: '/workspace/reports',
  language: 'en',
  events: [],
  openSiblings: [],
  ...overrides,
});

function assertFinalReportReview(prompt) {
  assert.match(prompt, /Read back the final HTML.*delivery-summary.*originalRequest.*resolved owner decisions.*source material/);
  assert.match(prompt, /every final constraint across the whole file/);
  assert.match(prompt, /Independently recompute quantities from source inputs.*unit conversions, totals and rounding.*including the summary/);
  assert.match(prompt, /Correct discrepancies with write.*Repeat the checks and preview after every edit.*Do not accept unresolved discrepancies/);
  assert.match(prompt, /Worker checks and the preview hash cannot establish the accuracy of the final report/);
}

test('Studio intent and Twin planning use a host task grant, never an intent score for final acceptance', () => {
  const assessment = evaluateTaskIntentScores({ f1: 2, f2: 2, f3: 1, f4: 2, f5: 1 });
  assert.equal(assessment.verdict, 'create_task');
  const hint = formatTaskIntentPromptHint(assessment);
  assert.match(hint, /waiting_owner.*unless .*task_get.*finalAcceptance="twin_local"/);

  const runner = new CoworkRunner({
    getSession: () => ({ metabotId: 1 }),
    getConversationSourceContextBySession: () => ({ sourceChannel: 'cowork_ui' }),
    getMemoryBackend: () => ({ resolveMetabotIdForMemory: () => 1 }),
  }, { getMetabotById: () => ({ id: 1, enabled: true, metabot_type: 'twin' }) });
  const prompt = runner.buildTwinOrchestrationPrompt('studio-1');
  assertFinalReportReview(prompt);
  assert.match(prompt, /By default.*waiting_owner/);
  assert.match(prompt, /Twin consolidation.*task_get.*top-level finalAcceptance="twin_local"/);
  assert.match(prompt, /bot_browser_screenshot.*omit fullSurface, clip and tabId.*Local HTML SHA-256/);
  assert.match(prompt, /task_subtask_accept.*reportHtmlPath.*Omit ownerApprovedInChat/);
});

test('linked supervision checks actual submissions and the final local report before silent completion', () => {
  const prompt = supervision();
  assertFinalReportReview(prompt);
  assert.match(prompt, /task_get.*top-level finalAcceptance="twin_local".*no publishing, payments/);
  assert.match(prompt, /formally submitted.*task_subtask_verify.*accepted at both levels/);
  assert.match(prompt, /Twin consolidation.*reports\/\*\.html.*no scripts, network or forms.*bot_browser_screenshot.*preview-metaapp:\/\/localhost/);
  assert.match(prompt, /bot_browser_screenshot.*omit fullSurface, clip and tabId.*Local HTML SHA-256/);
  assert.match(prompt, /task_subtask_accept.*subtaskId.*absolute reportHtmlPath.*checks.*Omit ownerApprovedInChat.*Confirm done.*Do not propose, enqueue/);
  assert.match(prompt, /No open owner decision may be bypassed/);
  assert.match(prompt, /check all occurrences.*without repeating protected values/);
  assert.match(prompt, /counterexample fails the whole criterion.*recheck the replacement/);
  assert.match(prompt, /By default NEVER accept.*waiting_owner/);
  assert.doesNotMatch(prompt, /CRITICAL OWNER-RULING GATE: NEVER call/);
});

test('unlinked work stays owner-gated and pending siblings prevent premature closure', () => {
  const prompt = supervision({ longtermTaskId: null, longtermSubtaskId: null });
  assert.doesNotMatch(prompt, /twin_local/);
  assert.match(prompt, /waiting_owner.*owner approves/);
  const parallel = supervision({ openSiblings: [{ workerName: 'Reviewer', title: 'Check', status: 'running', attemptId: 'att' }] });
  assert.match(parallel, /Reviewer: "Check"/);
  assert.match(parallel, /While any sibling Worker is running.*Do not finalize or enqueue/);
});
