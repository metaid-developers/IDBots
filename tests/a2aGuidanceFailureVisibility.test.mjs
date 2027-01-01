import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

/**
 * Source-anchor regression tests for the 2026-09-14 A2A stall post-mortem
 * (session 4e0f46b2, bot brain still pointed at a credit-exhausted provider):
 *
 * 1. A guided-restart failure surfaced ONLY as a small red status line — no
 *    transcript message, no cowork.log entry — so the operator read the click
 *    as "no reaction" and concluded the conversation was unrecoverable.
 * 2. The turn error itself was the raw provider JSON body; it named no
 *    provider or model, so "what do I top up / switch?" was unanswerable
 *    from the transcript.
 *
 * main.ts and coworkRunner.ts are Electron-coupled and cannot be imported
 * under node:test, so their wiring is anchored statically here (the same
 * pattern as coworkRunnerSurfWiringStatic.test.mjs).
 */

const mainSource = readFileSync(
  new URL('../src/main/main.ts', import.meta.url),
  'utf8',
).replace(/\r\n/g, '\n');
const runnerSource = readFileSync(
  new URL('../src/main/libs/coworkRunner.ts', import.meta.url),
  'utf8',
).replace(/\r\n/g, '\n');

test('guided-restart failure lands in the transcript with the preserved-guidance notice', () => {
  const catchStart = mainSource.indexOf('catch (restartError)');
  assert.ok(catchStart !== -1, 'guided-restart catch block must exist');
  const catchSlice = mainSource.slice(catchStart, catchStart + 4500);
  assert.match(
    catchSlice,
    /a2aGuidanceFailed: true/,
    'the failure notice must be identifiable in the transcript (a2aGuidanceFailed metadata)',
  );
  assert.match(
    catchSlice,
    /coworkStoreInst\.addMessage\(sessionId,\s*\{\s*type: 'system'/,
    'a failed guided restart must append a system message to the session transcript',
  );
  assert.match(
    catchSlice,
    /error: guidanceFailureNotice/,
    'metadata.error must carry the full notice — the A2A error banner reads metadata.error first',
  );
  assert.match(
    catchSlice,
    /a2aGuidanceQueue\.queue\(\{ sessionId, metabotId: session\.metabotId, guidance \}\)/,
    'the guidance must stay queued for the next local turn after a failed restart',
  );
});

test('guided-restart failure and success are logged to cowork.log', () => {
  const catchStart = mainSource.indexOf('catch (restartError)');
  const catchSlice = mainSource.slice(catchStart, catchStart + 4500);
  assert.match(
    catchSlice,
    /coworkLog\('ERROR', 'A2A Guidance', 'Guided restart failed/,
    'restart failure must be diagnosable from cowork.log',
  );
  assert.match(
    mainSource,
    /coworkLog\('INFO', 'A2A Guidance', 'Guided restart delivered'/,
    'restart success must be diagnosable from cowork.log',
  );
});

test('quota-dead DSH turns name the provider and model in the transcript error', () => {
  // Scope the attribution check to the quota notice itself. Other notices
  // can also name a model and can be inserted anywhere in the final chain.
  const notice = /const quotaNotice =([\s\S]*?)\n\s*: '';/.exec(runnerSource);
  assert.ok(notice, 'a single-route error must have a quota notice');
  assert.match(notice[1], /isQuotaDshTurnError\(outcome\)/);
  assert.match(notice[1], /lastAttemptRoute\.provider/);
  assert.match(notice[1], /lastAttemptRoute\.model/);

  // Check the actual single-route fallback and the sink, allowing the
  // gateway timeout notice to sit between the ladder and quota details.
  const chain = /const legacyFailureMessage = `DSH turn failed: ([^`]+)`;/.exec(runnerSource);
  assert.ok(chain, 'the transcript needs a single-route error');
  assert.match(chain[1], /^\$\{ladderSemantics\}/);
  assert.match(chain[1], /\$\{gatewayRequestTimeoutNotice\}/);
  assert.match(chain[1], /\$\{quotaNotice\}/);
  assert.match(
    runnerSource.slice(chain.index),
    /const settledErrorMessage = routeChainNotice\s*\?[^;]+:\s*legacyFailureMessage;\s*this\.handleError\(\s*sessionId,\s*settledErrorMessage,/,
  );
});

test('the quota notice names the route that actually ran the last attempt', () => {
  const fallbackLoopMatch = /let lastAttemptRoute = (?:quotaBypassRoute \?\? )?route;/.exec(runnerSource);
  assert.ok(fallbackLoopMatch, 'fallback loop must initialize lastAttemptRoute from the effective route');
  const fallbackLoop = fallbackLoopMatch.index;
  const fallbackSwitch = runnerSource.indexOf('lastAttemptRoute = fallbackRoute;');
  assert.ok(fallbackSwitch !== -1, 'fallback-route resumes must update the notice route');
  assert.ok(fallbackSwitch > fallbackLoop);
});

test('guided restart routes tool-capable bots through executeA2AGuidanceRestart + runSkillTurnInExistingSession', () => {
  const fnStart = mainSource.indexOf('const dispatchA2AGuidanceInMain =');
  assert.ok(fnStart !== -1, 'dispatchA2AGuidanceInMain must exist');
  const catchStart = mainSource.indexOf('catch (restartError)', fnStart);
  assert.ok(catchStart > fnStart, 'dispatchA2AGuidanceInMain catch block must follow function start');
  const fnSlice = mainSource.slice(fnStart, catchStart);
  assert.match(fnSlice, /executeA2AGuidanceRestart\(/);
  assert.match(fnSlice, /runSkillTurnInExistingSession\(/);
  assert.match(fnSlice, /existingAssistantMessage\?\.type === 'assistant'/);
});
