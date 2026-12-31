import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { UnifiedTasksSection } from '../src/mobile/app/components/unifiedTasks/UnifiedTasksSection.tsx';
import { UnifiedTaskDetail } from '../src/mobile/app/components/unifiedTasks/UnifiedTaskDetail.tsx';
import {
  decisionTarget,
  isStaleDecision,
  matchesDecision,
  submitTaskDecision,
  type DecisionSheet,
} from '../src/mobile/app/unifiedTaskDecision.ts';
import { UnifiedTaskCard } from '../src/mobile/app/components/unifiedTasks/UnifiedTaskCard.tsx';
import type { UnifiedTaskScreen } from '../src/mobile/app/hooks/useUnifiedTasks.ts';
import {
  filterUnifiedTaskCards,
  liveTaskCounts,
  resolveSubtaskSession,
  unifiedTaskNextAction,
} from '../src/mobile/app/unifiedTaskPresentation.ts';
import {
  createActiveLongTermFixture,
  createLongTermFixture,
} from '../src/mobile/bridge/backgroundFixtures.ts';
import { createMobileMockBridge } from '../src/mobile/bridge/mockBridge.ts';
import { mobileI18n } from '../src/mobile/i18n.ts';

function screenFixture(): UnifiedTaskScreen {
  const cards = [createActiveLongTermFixture('active-session'), createLongTermFixture('review-session')];
  return {
    board: null,
    cards,
    detail: null,
    selectedTaskId: null,
    loading: false,
    detailLoading: false,
    pending: false,
    error: null,
    actionError: null,
    decisionChanged: false,
    reload: async () => true,
    openDetail: () => undefined,
    closeDetail: () => undefined,
    openTaskChat: async () => true,
    updateTask: async () => true,
    setStage: async () => true,
    decide: async () => true,
    unblockSubtask: async () => true,
    beginSubtask: async () => true,
    moveSubtask: async () => true,
  } as UnifiedTaskScreen;
}

test('unified task list defaults to active work and keeps the selected B+A presentation', () => {
  mobileI18n.setLanguage('en');
  const html = renderToStaticMarkup(<UnifiedTasksSection screen={screenFixture()} />);
  assert.match(html, /twin-unified-card-featured/);
  assert.ok(html.includes('Launch the mobile task center'));
  assert.ok(html.includes('Current step'));
  assert.ok(!html.includes('Long-term document'));
  assert.ok(!html.includes('Long-Term'));
  assert.ok(!html.includes('Standard'));
});

test('unified task filtering, live counts and next action match the desktop columns', () => {
  mobileI18n.setLanguage('en');
  const active = createActiveLongTermFixture('active-session');
  const waiting = createLongTermFixture('review-session');
  assert.deepEqual(filterUnifiedTaskCards([waiting, active], 'in_progress', '').map((card) => card.id), [active.id]);
  assert.deepEqual(filterUnifiedTaskCards([waiting, active], 'all', 'Native Library').map((card) => card.id), [active.id]);
  assert.deepEqual(liveTaskCounts([active, waiting]), { in_progress: 1, waiting_owner: 1, waiting_external: 0 });
  assert.equal(unifiedTaskNextAction(waiting), 'Waiting for your decision: Owner review required');
  assert.equal(resolveSubtaskSession(waiting, waiting.subtasks[1]), 'review-session');
});

test('unified task card copy switches between Chinese and English', () => {
  const card = createActiveLongTermFixture('active-session');
  mobileI18n.setLanguage('zh');
  const zh = renderToStaticMarkup(
    <UnifiedTaskCard card={card} featured indented={false} busy={false} onOpenDetails={() => undefined} onOpenChat={() => undefined} />,
  );
  assert.ok(zh.includes('当前步骤'));
  assert.ok(zh.includes('打开聊天'));
  mobileI18n.setLanguage('en');
  const en = renderToStaticMarkup(
    <UnifiedTaskCard card={card} featured indented={false} busy={false} onOpenDetails={() => undefined} onOpenChat={() => undefined} />,
  );
  assert.ok(en.includes('Current step'));
  assert.ok(en.includes('Open chat'));
});

test('mock stage, delegation and completion actions update the unified projection', async (t) => {
  const bridge = createMobileMockBridge({ scheduledRunDelayMs: 60_000 });
  t.after(() => bridge.destroy());
  const api = bridge.electron;
  const taskId = 'lt-mobile-task-center';
  assert.equal((await api.longtermTask.get({ taskId })).detail.column, 'in_progress');
  await api.longtermTask.setStage({ taskId, action: 'pause' });
  assert.equal((await api.longtermTask.get({ taskId })).detail.column, 'paused');
  await api.longtermTask.setStage({ taskId, action: 'resume' });
  assert.equal((await api.longtermTask.get({ taskId })).detail.column, 'in_progress');
  await api.longtermTask.update({ taskId, acceptanceDelegate: false });
  const reviewed = (await api.longtermTask.get({ taskId })).detail;
  assert.equal(reviewed.acceptanceDelegate, false);
  assert.ok(reviewed.decisionVersion);
  assert.equal((await api.longtermTask.complete({ taskId, expectedVersion: reviewed.decisionVersion })).ok, true);
  const completed = (await api.longtermTask.get({ taskId })).detail;
  assert.equal(completed.stage, 'done');
  assert.equal(completed.column, 'done');
  assert.equal(completed.progress.percent, 100);
  assert.ok(completed.subtasks.every((subtask) => subtask.status === 'accepted' || subtask.status === 'skipped'));
});

test('mock owner acceptance advances the current subtask and progress', async (t) => {
  const bridge = createMobileMockBridge({ scheduledRunDelayMs: 60_000 });
  t.after(() => bridge.destroy());
  const reviewed = (await bridge.electron.longtermTask.get({ taskId: 'lt-document' })).detail;
  assert.ok(reviewed.decisionVersion);
  const accepted = await bridge.electron.longtermTask.accept({ expectedVersion: reviewed.decisionVersion, subtaskId: 'lt-sub-document' });
  assert.equal(accepted.ok, true);
  const detail = (await bridge.electron.longtermTask.get({ taskId: 'lt-document' })).detail;
  assert.equal(detail.subtasks[1].status, 'accepted');
  assert.equal(detail.currentSubtaskId, 'lt-sub-review');
  assert.equal(detail.column, 'in_progress');
  assert.equal(detail.progress.accepted, 2);
  assert.equal(detail.progress.percent, 67);
  assert.equal(detail.events[0].kind, 'accepted');
});

test('mock rejection returns the waiting subtask to active work with feedback', async (t) => {
  const bridge = createMobileMockBridge({ scheduledRunDelayMs: 60_000 });
  t.after(() => bridge.destroy());
  const reviewed = (await bridge.electron.longtermTask.get({ taskId: 'lt-document' })).detail;
  assert.ok(reviewed.decisionVersion);
  const rejected = await bridge.electron.longtermTask.reject({ expectedVersion: reviewed.decisionVersion, subtaskId: 'lt-sub-document', feedback: 'Revise the summary' });
  assert.equal(rejected.ok, true);
  const detail = (await bridge.electron.longtermTask.get({ taskId: 'lt-document' })).detail;
  assert.equal(detail.currentSubtaskStatus, 'in_progress');
  assert.equal(detail.currentWaitNote, 'Revise the summary');
  assert.equal(detail.column, 'in_progress');
  assert.equal(detail.events[0].kind, 'rejected');
});

test('mock decisions reject stale or foreign versions without mutating the task, then allow a reviewed skip', async t => {
  const bridge = createMobileMockBridge({ scheduledRunDelayMs: 60_000 });
  t.after(() => bridge.destroy());
  const api = bridge.electron.longtermTask;
  const taskId = 'lt-document';
  const subtaskId = 'lt-sub-document';
  const read = async () => (await api.get({ taskId })).detail;
  const first = await read();
  const other = (await api.get({ taskId: 'lt-mobile-task-center' })).detail;
  assert.ok(first.decisionVersion && other.decisionVersion);
  assert.ok((await api.note({ taskId: other.id, text: 'Unrelated' })).ok);
  assert.equal((await read()).decisionVersion, first.decisionVersion);
  assert.ok((await api.note({ taskId, text: 'Review the new version' })).ok);
  const current = await read();
  assert.ok(current.decisionVersion);
  assert.notEqual(current.decisionVersion, first.decisionVersion);
  for (const expectedVersion of [first.decisionVersion, other.decisionVersion, '']) {
    assert.ok(isStaleDecision(await api.accept({ subtaskId, expectedVersion })));
    assert.ok(isStaleDecision(await api.reject({ subtaskId, expectedVersion, feedback: 'Revise' })));
    assert.ok(isStaleDecision(await api.subtaskSkip({ subtaskId, expectedVersion })));
    assert.ok(isStaleDecision(await api.complete({ taskId, expectedVersion })));
  }
  assert.deepEqual(await read(), current);
  const skip = { subtaskId, expectedVersion: current.decisionVersion, reason: 'Not required' };
  assert.ok((await api.subtaskSkip(skip)).ok);
  assert.ok(isStaleDecision(await api.subtaskSkip(skip)));
  const after = await read();
  assert.equal(after.subtasks[1].status, 'skipped');
  assert.notEqual(after.decisionVersion, current.decisionVersion);
  assert.equal(after.events.length, current.events.length + 1);
});

test('task details require a reviewed version and offer no batch decision even with two pending steps', () => {
  const fixture = createLongTermFixture('review-session');
  const detail = {
    ...fixture,
    subtasks: fixture.subtasks.map((step) => ({ ...step, status: 'waiting_owner' as const })),
  };
  const render = (decisionVersion?: string, decisionChanged = false) => renderToStaticMarkup(
    <UnifiedTaskDetail
      screen={{ ...screenFixture(), decisionChanged, detail: { ...detail, decisionVersion }, selectedTaskId: detail.id }}
      onOpenDraft={() => undefined}
      onOpenUri={() => undefined}
    />,
  );
  mobileI18n.setLanguage('zh');
  assert.match(render('v2', true), /本次操作未执行/);
  assert.match(render('  '), /无法确认当前任务版本/);
  assert.doesNotMatch(render('v1'), /全部验收/);
  mobileI18n.setLanguage('en');
  const missing = render();
  const ready = render('v1');
  assert.match(missing, /Refresh details/);
  assert.doesNotMatch(ready, /Refresh details|Accept all/);
  for (const label of ['Accept', 'Send back', 'Skip', 'Complete']) {
    assert.match(missing, new RegExp('<button[^>]*disabled[^>]*>' + label + '</button>'));
    assert.match(ready, new RegExp('<button(?![^>]*disabled)[^>]*>' + label + '</button>'));
  }
});

test('each mobile decision sends exactly the task or step and version displayed to the reviewer', async () => {
  const detail = { ...createLongTermFixture('review-session'), decisionVersion: 'reviewed-v1' };
  const target = decisionTarget(detail)!;
  const subtaskId = detail.subtasks[1].id;
  const calls: unknown[] = [];
  const record = (method: string) => async (input: unknown) => {
    calls.push([method, input]);
    return { ok: true };
  };
  const api = {
    complete: record('complete'), accept: record('accept'), reject: record('reject'), subtaskSkip: record('subtaskSkip'),
  };
  await submitTaskDecision(api, detail, { ...target, kind: 'accept', subtaskId });
  await submitTaskDecision(api, detail, { ...target, kind: 'reject', subtaskId, feedback: 'Revise' });
  await submitTaskDecision(api, detail, { ...target, kind: 'skip', subtaskId, reason: 'Out of scope' });
  await submitTaskDecision(api, detail, { ...target, kind: 'complete' });
  assert.deepEqual(calls, [
    ['accept', { expectedVersion: 'reviewed-v1', subtaskId }],
    ['reject', { expectedVersion: 'reviewed-v1', subtaskId, feedback: 'Revise' }],
    ['subtaskSkip', { expectedVersion: 'reviewed-v1', subtaskId, reason: 'Out of scope' }],
    ['complete', { expectedVersion: 'reviewed-v1', taskId: detail.id }],
  ]);
});

test('refreshing, switching steps or losing the version invalidates a sheet without signing a replacement', async () => {
  const detail = { ...createLongTermFixture('review-session'), decisionVersion: 'v1' };
  const target = decisionTarget(detail)!;
  const subtaskId = detail.subtasks[1].id;
  const sheet: DecisionSheet = { ...target, kind: 'reject', subtaskId };
  assert.ok(matchesDecision(detail, sheet, subtaskId));
  assert.equal(matchesDecision(detail, sheet, detail.subtasks[0].id), false);
  const forbidden = async () => assert.fail('stale confirmation must not reach IPC');
  const api = { accept: forbidden, complete: forbidden, reject: forbidden, subtaskSkip: forbidden };
  for (const current of [
    null, { ...detail, id: 'different' }, { ...detail, decisionVersion: undefined },
    { ...detail, decisionVersion: 'v2' }, { ...detail, subtasks: [] },
  ]) {
    assert.equal(matchesDecision(current, sheet, subtaskId), false);
    const result = await submitTaskDecision(api, current, { ...sheet, kind: 'reject', feedback: 'Revise' });
    assert.ok(isStaleDecision(result));
  }
  assert.equal(decisionTarget({ ...detail, decisionVersion: '  ' }), null);
  assert.ok(isStaleDecision(await submitTaskDecision(api, { ...detail, decisionVersion: 'v2' }, { ...target, kind: 'complete' })));
});

test('a stale response from the host is recognized and never retried with a fresh version', async () => {
  const detail = { ...createLongTermFixture('review-session'), decisionVersion: 'v1' };
  let calls = 0;
  const stale = async () => {
    calls += 1;
    return { ok: false, code: 'VALIDATION' as const, error: 'STALE_DECISION: reload the task' };
  };
  const result = await submitTaskDecision(
    { accept: stale, complete: stale, subtaskSkip: stale, reject: stale }, detail,
    { ...decisionTarget(detail)!, kind: 'accept', subtaskId: detail.subtasks[1].id },
  );
  assert.ok(isStaleDecision(result));
  assert.equal(calls, 1);
  assert.ok(isStaleDecision(new Error('Remote method failed: STALE_DECISION: reload the task')));
  assert.ok(isStaleDecision({ code: 'STALE_DECISION' }));
  assert.equal(isStaleDecision({ code: 'CONFLICT', error: 'unavailable' }), false);
});

test('Studio owns linked mobile decisions even if the task version has not changed', async () => {
  mobileI18n.setLanguage('en');
  const detail = { ...createLongTermFixture('review-session'), decisionVersion: 'v1' };
  const target = decisionTarget(detail)!;
  const subtaskId = detail.subtasks[1].id;
  const linked = { ...detail, studioDecisions: [{ id: 'decision', stepId: subtaskId }] };
  const html = renderToStaticMarkup(
    <UnifiedTaskDetail screen={{ ...screenFixture(), detail: linked, selectedTaskId: linked.id }}
      onOpenDraft={() => undefined} onOpenUri={() => undefined} />,
  );
  assert.match(html, /Studio is handling this decision/);
  assert.doesNotMatch(html, />(Accept|Send back|Skip|Complete|Unblock)<\/button>/);
  const forbidden = async () => assert.fail('a linked decision must not reach direct task IPC');
  const api = { accept: forbidden, complete: forbidden, reject: forbidden, subtaskSkip: forbidden };
  assert.ok(isStaleDecision(await submitTaskDecision(api, linked, { ...target, kind: 'accept', subtaskId })));
  assert.ok(isStaleDecision(await submitTaskDecision(api, linked, { ...target, kind: 'complete' })));
  assert.equal(matchesDecision({ ...detail, stage: 'done' }, target), false);
  assert.equal(matchesDecision({ ...detail, studioDecisions: [{ id: 'other', stepId: 'another' }] },
    { ...target, subtaskId }), true);
});
