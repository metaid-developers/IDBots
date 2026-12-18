import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPanelDelegationStatusCopy } from '../src/renderer/features/botBrowser/panelDelegationStatus';

test('prefer recovery over wrap-up, and stop warning when the worker leaves the open list', () => {
  const worker = { workerMetabotId: 1, attemptId: 'a', title: 'Draft', workerName: 'A', startedAt: 1 };
  const finishing = { ...worker, workerStatus: 'wrapping_up' as const };
  const late = { ...worker, workerMetabotId: 2, attemptId: 'b', workerName: 'B', workerStatus: 'recovering' as const };
  assert.match(buildPanelDelegationStatusCopy([finishing, late], 'Twin', 'zh', 100)?.line1 ?? '', /B 已超时/);
  assert.match(buildPanelDelegationStatusCopy([finishing], 'Twin', 'en', 100)?.line1 ?? '', /wrap up/);
  assert.equal(buildPanelDelegationStatusCopy([], 'Twin', 'en', 100), null);
});
