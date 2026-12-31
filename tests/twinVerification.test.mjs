import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const require = createRequire(import.meta.url);
const { SqliteStore } = require('../dist-electron/main/sqliteStore.js');
const { LongTermTaskStore } = require('../dist-electron/main/longTermTaskStore.js');
const { inspectionResults, assessDelivery, reviewBlocker, reviewSummary, evidenceCorrection } =
  require('../dist-electron/main/services/twinVerification.js');

function pair(name, time, key) {
  return [
    { type: 'tool_use', id: key + 'use', timestamp: time, metadata: { toolUseId: key, toolName: name } },
    { type: 'tool_result', id: key, timestamp: time + 1, content: 'expected title PRIVATE', metadata: { toolUseId: key, isError: false } },
  ];
}
const receipts = inspectionResults(pair('bot_browser_read_page', 30, 'result'), 20);
const checks = [{ criterion: 1, resultId: 'result', expectedText: 'expected title', observation: 'Title present', verdict: 'pass' }];
const twin = { sessionId: 'review', metabotId: 1 };

test('DC-83: evidence repair never silently substitutes a failed, uncited or ambiguous source',()=>{
  const item={acceptanceCriteria:['Show work'],submission:{workerSessionId:'worker',workerMetabotId:2}};
  const receipts=['target','draft','copy','short','bad','uncited'].map((resultId,i)=>({
    resultId, checkedAt:20+i, tool:'read', error:resultId==='bad', output:[
      'private result', 'a unique value; duplicated; broken�byte', 'duplicated', 'brief', 'failed receipt', 'other session detail',
    ][i],
  }));
  const check=(id,quote)=>({...checks[0],resultId:id,expectedText:quote});
  const inputs=[check('draft','a unique value'),check('copy','duplicated'),check('short','brief'),check('bad','failed receipt'),
    ...['a unique value','duplicated','brief','failed receipt','other session detail','broken�byte'].map(x=>check('target',x))];
  const report=assessDelivery(item,twin,receipts,inputs);
  const hint=evidenceCorrection(report,inputs,receipts);
  assert.equal(hint.citations.length,6);
  assert.deepEqual(hint.citations.filter(c=>c.possibleSourceId),[
    {check:5,criterion:1,resultId:'target',possibleSourceId:'draft'},
  ]);
  assert.doesNotMatch(JSON.stringify(hint),/a unique value|duplicated|private result|other session detail|broken�byte/);
  assert.equal(report.passed,false);
});

test('inspection is paired, strictly after delivery and excludes copied messages and incomplete calls', () => {
  const rows = inspectionResults([
    ...pair('bash', 19, 'old'), ...pair('read', 20, 'same-ms'), ...pair('task_get', 24, 'claim'),
    pair('bash', 25, 'orphan')[1], ...pair('bot_browser_read_page', 30, 'result'),
    pair('read', 35, 'incomplete')[0],
  ], 20);
  assert.deepEqual(rows, receipts);
  assert.equal(rows.length, 1);
});

test('review is scoped to a delivery, independent reviewer and plan, with no automatic sign-off', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'twin-verify-'));
  const sqlite = await SqliteStore.create(dir);
  t.after(() => {
    try { sqlite.close(); } catch {}
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  });
  const open = () => new LongTermTaskStore(sqlite.getDatabase(), sqlite.getSaveFunction());
  const store = open();
  const task = store.createUnifiedTask({ title: 'Page', goal: 'Verify', subtasks: [
    { title: 'Title', acceptanceCriteria: ['Title shows'] },
  ] }, 'twin').value;
  const id = task.subtasks[0].id;
  const read = () => store.getSubtask(id);
  const deliver = () => store.submitSubtaskWork(id, {
    workerMetabotId: 2, workerSessionId: 'worker', outcome: 'ready_for_review',
    summary: 'claims ready', artifacts: [{ kind: 'file', uri: '/same.html' }],
  }, 'worker:2');
  assert.equal(reviewBlocker(read()), null);
  assert.ok(deliver().ok);
  assert.throws(() => assessDelivery(read(), { ...twin, metabotId: 2 }, receipts, checks), /INDEPENDENT/);
  assert.throws(() => assessDelivery(read(), { ...twin, sessionId: 'worker' }, receipts, checks), /INDEPENDENT/);
  // The same bad citation can coexist with a real defect. The latter takes
  // precedence. Both attempts must still block approval after reopening.
  for (const [verdict,failure] of [['pass','correct_evidence'],['fail','rework']]) {
    const result=assessDelivery(read(),twin,receipts,[...checks,{...checks[0],verdict,expectedText:'not in receipt'}]);
    assert.equal(result.passed,false);
    store.recordTwinVerification(id,store.verificationTarget(id).token,result);
    assert.equal(open().getSubtask(id).submission.twinVerification.failure,failure);
    assert.match(reviewBlocker(read()), /VERIFICATION_REQUIRED/);
    const reviews=store.listEvents(task.id).filter(e=>e.detail?.startsWith('Twin review '));
    assert.ok(reviews.some(e=>e.detail.includes(': '+failure+' · ')));
    if(verdict==='pass') assert.ok(reviews.every(e=>!e.detail.includes(': rework')));
  }
  const token = store.verificationTarget(id).token;
  const report = assessDelivery(read(), twin, receipts, checks);
  assert.equal(report.failure,undefined);
  store.recordTwinVerification(id, token, report);
  assert.equal(reviewBlocker(open().getSubtask(id)), null);
  assert.match(reviewSummary(read(), 'done'), /Title shows.*bot_browser_read_page.*Title present/);
  assert.doesNotMatch(JSON.stringify(read()), /PRIVATE/);
  assert.equal(read().status, 'in_progress');
  assert.ok(store.updateSubtask({ subtaskId: id, acceptanceCriteria: ['Title and date'] }, 'twin').ok);
  assert.match(reviewBlocker(read()), /VERIFICATION_REQUIRED/);
  assert.equal(reviewSummary(read(), 'unverified'), 'unverified');
  assert.throws(() => store.recordTwinVerification(id, token, report), /STALE_DELIVERY/);
  const planToken = store.verificationTarget(id).token;
  assert.ok(deliver().ok);
  assert.equal(read().submission.twinVerification, undefined);
  assert.throws(() => store.recordTwinVerification(id, planToken, report), /STALE_DELIVERY/);
  const fresh = store.verificationTarget(id);
  store.recordTwinVerification(id, fresh.token, assessDelivery(read(), twin, receipts, checks));
  assert.ok(store.proposeSubtask(id, { evidence: [{ kind: 'file', uri: '/same.html' }], summary: 'review' }, 'twin').ok);
  assert.ok(store.rejectSubtask(id, 'owner', 'revise').ok);
  assert.ok(read().submission.twinVerification.invalidatedAt);
  assert.throws(() => store.verificationTarget(id), /FRESH_DELIVERY/);
  assert.ok(deliver().ok);
  assert.ok(store.acceptSubtask(id, 'owner').ok, 'explicit owner override remains available');
});

test('a new local dispatch needs explicit criteria while retries can inherit an existing plan', () => {
  const { missingDispatchCriteria } = require('../dist-electron/main/services/twinVerification.js');
  for (const acceptanceCriteria of [undefined, [], ['  '], [{}]]) {
    assert.equal(missingDispatchCriteria({ acceptanceCriteria }), true);
  }
  assert.equal(missingDispatchCriteria({ acceptanceCriteria: ['Exit code is zero'] }), false);
  assert.equal(missingDispatchCriteria({ longtermTaskId: 'existing' }), false);
});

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
    assert.equal(report.checks[0].toolError, true);
    assert.equal(report.checks[0].matched, true);
  }
  assert.equal(shell('[exit code: 1]', 'read')[0].error, false);
  for (const value of ['[exit code: 0]', 'Example [exit code: 2]', '[exit code: 1]\nnext example', '[stderr]\nwarning']) {
    assert.equal(assessDelivery(item, twin, shell(value, 'Bash'), checks).passed, true);
  }
});

test('DC-59: a failed inner Python invocation cannot substantiate earlier stdout', () => {
  const rows = pair('bash',30,'result');
  rows[1].content += '\n---- python exit: 1 ----\n[stderr]\nTraceback (most recent call last):';
  assert.equal(inspectionResults(rows,20)[0].error,true);
  rows[1].content = 'expected title\n---- python exit: 0 ----';
  assert.equal(inspectionResults(rows,20)[0].error,false);
});
