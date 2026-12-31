// Cross-feature contract. Run pnpm run test:studio-integration on the combined desktop checkout.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const require = createRequire(import.meta.url);
const { SqliteStore } = require('../../dist-electron/main/sqliteStore.js');
const { LongTermTaskStore } = require('../../dist-electron/main/longTermTaskStore.js');
const { inspectionResults, assessDelivery, reviewBlocker, reviewSummary, evidenceCorrection } =
  require('../../dist-electron/main/services/twinVerification.js');

function pair(name, time, key) {
  return [
    { type: 'tool_use', id: key + 'use', timestamp: time, metadata: { toolUseId: key, toolName: name } },
    { type: 'tool_result', id: key, timestamp: time + 1, content: 'expected title PRIVATE', metadata: { toolUseId: key, isError: false } },
  ];
}
const receipts = inspectionResults(pair('bot_browser_read_page', 30, 'result'), 20);
const checks = [{ criterion: 1, resultId: 'result', expectedText: 'expected title', observation: 'Title present', verdict: 'pass' }];
const twin = { sessionId: 'review', metabotId: 1 };

test('DC-83B: a partial shell calculation cannot pass on the strength of its first row', () => {
  const item = { acceptanceCriteria: ['Show work'], submission: { workerSessionId: 'worker', workerMetabotId: 2 } };
  const early = 'expected title';
  const shell = (marker, tool = 'bash') => {
    const pair0 = pair(tool, 30, 'result');
    pair0[1].metadata.toolResult = early + '\n' + marker;
    return inspectionResults(pair0, 20);
  };
  for (const marker of [
    '[stderr]\nTraceback (most recent call last):\nKeyError: option\n[exit code: 1]',
    '[exit code: 137]\r\n', '[exit code: -2]', '[killed by signal: SIGTERM]',
    '[timed out after 2000ms]', '[stopped: aborted]',
    '[still running after 100ms; moved to background job job-1]',
    '[sandbox: file access denied under workspace mode]',
  ]) {
    const receipts = shell(marker);
    const report = assessDelivery(item, twin, receipts, checks);
    assert.equal(report.passed, false, marker);
    assert.equal(report.failure, 'correct_evidence');
    assert.equal(report.checks[0].toolError, true);
    assert.equal(report.checks[0].matched, true);
    assert.deepEqual(evidenceCorrection(report, checks, receipts).toolErrorCriteria, [1]);
  }
  assert.equal(shell('[exit code: 1]', 'read')[0].error, false);
  for (const value of ['[exit code: 0]', 'Example [exit code: 2]', '[exit code: 1]\nnext example', '[stderr]\nwarning']) {
    assert.equal(assessDelivery(item, twin, shell(value, 'Bash'), checks).passed, true);
  }
});
