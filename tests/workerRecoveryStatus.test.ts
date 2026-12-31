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

test('DC-51: the attempt that woke supervision does not stand in for every returned worker', () => {
  const item = {workerMetabotId:2,attemptId:'verify:first',title:'Draft',workerName:'Nova',
    phase:'back_office_verifying' as const,workerSessionId:'nova',startedAt:100};
  const zh = buildPanelDelegationStatusCopy([item], 'Atlas','zh',1100);
  assert.equal(zh?.line1,'Atlas 正在核验协作成果');
  assert.match(zh?.line2 ?? '', /进程中心/);
  assert.equal(zh?.primary.workerSessionId,'nova');
  assert.match(buildPanelDelegationStatusCopy([item],'Atlas','en',121000)?.line1 ?? '',/Atlas .*2m/);
  const mixed = buildPanelDelegationStatusCopy([item,{...item,attemptId:'echo',phase:'worker_running',
    workerMetabotId:3,workerName:'Echo'}], 'Atlas','zh',1100);
  assert.equal(mixed?.line1,'Echo 正在执行');
  assert.equal(mixed?.line2,'Atlas 正在核验 Nova 的交付');
});
