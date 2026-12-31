// Studio chapter auto-close triggers (Phase 1 slice 3, owner ruling 三者叠
// 加: budget + task boundary + manual): the turn-end decision is a pure
// function (unit-tested here) fed by the runner with real measured usage;
// the task-boundary flag comes from task_subtask_accept completing a whole
// task. Wiring is pinned with static checks (house style for this area).

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { requestLocalAcceptance } from '../src/main/shared/studioLocalAcceptance';
import {
  delegationChapterBoundary,
  resolveStudioChapterAutoClose,
  studioChapterBudgetThreshold,
  STUDIO_CHAPTER_BUDGET_TOKENS,
  STUDIO_CHAPTER_BUDGET_WINDOW_RATIO,
  STUDIO_CHAPTER_AUTOCLOSE_MIN_INTERVAL_MS,
} from '../src/main/libs/studioChapterTriggers';

const here = dirname(fileURLToPath(import.meta.url));
const readSource = (relative: string): string => readFileSync(join(here, relative), 'utf8');
const runnerSource = readSource('../src/main/libs/coworkRunner.ts');
const taskToolsSource = readSource('../src/main/libs/longTermTaskAgentTools.ts');
const mainSource = readSource('../src/main/main.ts');
const assistantModeSource = readSource('../src/main/libs/assistantModePrompt.ts');

const baseInput = {
  isStudioOwnerSession: true,
  usage: null,
  pendingTaskBoundary: false,
  chapterMessageCount: 0,
  lastAutoCloseAt: null,
  now: 1_000_000,
};

test('studioChapterBudgetThreshold is the smaller of the cap and the window ratio', () => {
  assert.equal(studioChapterBudgetThreshold(1_048_576), STUDIO_CHAPTER_BUDGET_TOKENS, '1M windows take the fixed cap');
  assert.equal(studioChapterBudgetThreshold(128_000), Math.floor(128_000 * STUDIO_CHAPTER_BUDGET_WINDOW_RATIO));
  assert.equal(studioChapterBudgetThreshold(48_000), Math.floor(48_000 * STUDIO_CHAPTER_BUDGET_WINDOW_RATIO));
  assert.equal(studioChapterBudgetThreshold(40_000), null, 'windows too small to chapter are excluded');
  assert.equal(studioChapterBudgetThreshold(null), null);
  assert.equal(studioChapterBudgetThreshold(undefined), null);
});

test('non-studio sessions and rate-limited sessions never auto-close', () => {
  assert.equal(resolveStudioChapterAutoClose({
    ...baseInput,
    isStudioOwnerSession: false,
    pendingTaskBoundary: true,
    chapterMessageCount: 50,
    usage: { usedTokens: 900_000, contextWindow: 1_048_576, isRealUsage: true },
  }), null);

  const closeAt = baseInput.now - 1_000;
  assert.equal(resolveStudioChapterAutoClose({
    ...baseInput,
    lastAutoCloseAt: closeAt,
    pendingTaskBoundary: true,
    chapterMessageCount: 50,
    usage: { usedTokens: 900_000, contextWindow: 1_048_576, isRealUsage: true },
  }), null, 'inside the min interval nothing fires, even with both triggers');

  const staleAt = baseInput.now - STUDIO_CHAPTER_AUTOCLOSE_MIN_INTERVAL_MS - 1;
  assert.ok(resolveStudioChapterAutoClose({
    ...baseInput,
    lastAutoCloseAt: staleAt,
    usage: { usedTokens: 900_000, contextWindow: 1_048_576, isRealUsage: true },
  }), 'past the interval the budget fires again');
});

test('task completion alone does not split a Studio conversation', () => {
  const result = resolveStudioChapterAutoClose({
    ...baseInput,
    pendingTaskBoundary: true,
    chapterMessageCount: 50,
    usage: { usedTokens: 100_000, contextWindow: 1_048_576, isRealUsage: true },
  });
  assert.equal(result, null, 'completed tasks do not imply the conversation context is obsolete');
});

test('the budget trigger needs REAL usage at or above the threshold', () => {
  const over = resolveStudioChapterAutoClose({
    ...baseInput,
    usage: { usedTokens: STUDIO_CHAPTER_BUDGET_TOKENS, contextWindow: 1_048_576, isRealUsage: true },
  });
  assert.ok(over && over.reason === 'budget', 'at-threshold fires');
  assert.equal(over && over.reason === 'budget' ? over.threshold : null, STUDIO_CHAPTER_BUDGET_TOKENS);

  assert.equal(resolveStudioChapterAutoClose({
    ...baseInput,
    usage: { usedTokens: STUDIO_CHAPTER_BUDGET_TOKENS - 1, contextWindow: 1_048_576, isRealUsage: true },
  }), null, 'below threshold does not fire');

  assert.equal(resolveStudioChapterAutoClose({
    ...baseInput,
    usage: { usedTokens: 900_000, contextWindow: 1_048_576, isRealUsage: false },
  }), null, 'estimator usage is not trusted for auto-closes');

  assert.equal(resolveStudioChapterAutoClose({
    ...baseInput,
    usage: { usedTokens: 900_000, contextWindow: 32_000, isRealUsage: true },
  }), null, 'an un-chapterable window never budget-fires');
});

test('Studio prompt prioritizes continuous conversation and the live focus after compaction', () => {
  assert.ok(assistantModeSource.includes('continuing conversation'));
  assert.ok(assistantModeSource.includes('does not by itself mean the conversation chapter should change'));
  assert.ok(assistantModeSource.includes('After context compaction, continue naturally from the latest exchange and the chapter handoff'));
});

test('semantic shadow context includes the active task radar without changing task execution', () => {
  assert.ok(runnerSource.includes('activeTasksSummary = this.getActiveTasksRadarPrompt?.(sessionId) ??'));
  assert.ok(runnerSource.includes('activeTasksSummary ? { activeTasksSummary }'));
});

test('the runner evaluates at turn end, keeps flags while busy, and rate-limits only real attempts', () => {
  assert.ok(
    runnerSource.includes('this.maybeAutoCloseStudioChapter(sessionId);'),
    'coworkRunner: the evaluation runs after usage settles',
  );
  const evaluate = runnerSource.slice(runnerSource.indexOf('private maybeAutoCloseStudioChapter('));
  assert.ok(
    evaluate.indexOf('localTurnState') < evaluate.indexOf('this.lastStudioChapterAutoCloseBySession.set'),
    'busy sessions return BEFORE the rate-limit stamp — a rejected close must not strand the boundary',
  );
  assert.ok(
    evaluate.includes('void this.closeSessionChapter(sessionId, {')
      && evaluate.includes('closeReason: decision.reason'),
    'non-budget semantic boundaries still drive closeSessionChapter',
  );
  assert.ok(
    evaluate.includes('void this.requestManualCompaction(sessionId)')
      && evaluate.includes('without closing the conversational chapter'),
    'budget pressure compacts the working set without creating a user-visible chapter',
  );
  assert.ok(
    evaluate.includes("if (decision.reason === 'compaction')")
      && evaluate.includes('pendingStudioKernelCompactionBySession.delete(sessionId)'),
    'kernel compaction sync does not create a user-visible chapter',
  );
  assert.ok(evaluate.includes('boundaryBeforeSequence: pendingSemanticBoundary.beforeSequence'));
  assert.ok(evaluate.includes('newChapterStartedAt: pendingSemanticBoundary.newChapterStartedAt'));
  assert.ok(
    runnerSource.includes('noteStudioTaskBoundary(sessionId: string'),
    'coworkRunner: the boundary flag setter exists',
  );
});

test('a whole-task completion reaches the chapter trigger through the accept tool and main wiring', () => {
  assert.ok(taskToolsSource.includes('onTaskCompleted?: (sessionId: string, taskId: string) => void;'));
  const acceptAt = taskToolsSource.indexOf("'task_subtask_accept'");
  const acceptBody = taskToolsSource.slice(acceptAt, taskToolsSource.indexOf('return [', acceptAt));
  assert.ok(
    acceptBody.includes("detailAfter?.stage === 'done'") && acceptBody.includes('control.onTaskCompleted?.(mountedSessionId, target.taskId)'),
    'the accept handler fires the hook only when the WHOLE task reaches done',
  );
  assert.ok(
    mainSource.includes('onTaskCompleted: (sid, taskId) => getCoworkRunner().noteStudioTaskBoundary(sid, taskId)'),
    'main.ts wires the hook to the runner boundary setter',
  );
});

test('DSH turn settlement and kernel idle edges re-evaluate Studio auto-chaptering once locks clear', () => {
  const settledStart = runnerSource.indexOf('private markCrossSessionTurnSettled(');
  assert.ok(settledStart > 0, 'markCrossSessionTurnSettled exists');
  const settledBody = runnerSource.slice(settledStart, runnerSource.indexOf('\n  }\n', settledStart));
  assert.ok(
    settledBody.includes('this.crossSessionRunningTurns.delete(sessionId);'),
    'cross-session lock is cleared first',
  );
  assert.ok(
    settledBody.indexOf('this.crossSessionRunningTurns.delete(sessionId);')
      < settledBody.indexOf('this.maybeAutoCloseStudioChapter(sessionId);'),
    'maybeAutoCloseStudioChapter runs AFTER crossSessionRunningTurns is cleared (not only during busy settleDshUsageStats)',
  );
  assert.ok(
    settledBody.includes('!this.hasQueuedCrossSessionWork(sessionId)'),
    'auto-chaptering yields when a cross-session continuation is already queued',
  );

  const idleStart = runnerSource.indexOf('onSessionStatusChange: (coworkSessionId, status) => {');
  assert.ok(idleStart > 0, 'DSH kernel onSessionStatusChange callback exists');
  const idleBody = runnerSource.slice(idleStart, idleStart + 900);
  assert.ok(
    idleBody.includes('this.maybeAutoCloseStudioChapter(coworkSessionId);'),
    'DSH kernel idle transition also triggers maybeAutoCloseStudioChapter when idle',
  );
});

test('pendingKernelCompaction forces a chapter-card sync even inside the cooldown interval', () => {
  const recentClose = baseInput.now - 60_000;
  const syncDecision = resolveStudioChapterAutoClose({
    ...baseInput,
    lastAutoCloseAt: recentClose,
    pendingKernelCompaction: true,
    chapterMessageCount: 3,
    usage: { usedTokens: 45_000, contextWindow: 1_048_576, isRealUsage: true },
  });
  assert.deepEqual(syncDecision, { reason: 'compaction' });

  const syncWithTaskBoundary = resolveStudioChapterAutoClose({
    ...baseInput,
    lastAutoCloseAt: recentClose,
    pendingKernelCompaction: true,
    pendingTaskBoundary: true,
    chapterMessageCount: 8,
    usage: { usedTokens: 45_000, contextWindow: 1_048_576, isRealUsage: true },
  });
  assert.deepEqual(syncWithTaskBoundary, { reason: 'compaction' }, 'kernel compaction sync takes precedence over task completion');

  const emptyAfterCompaction = resolveStudioChapterAutoClose({
    ...baseInput,
    lastAutoCloseAt: recentClose,
    pendingKernelCompaction: true,
    chapterMessageCount: 1,
  });
  assert.equal(emptyAfterCompaction, null);
});

test('semantic boundaries outrank budget pressure and kernel compaction maintenance', () => {
  assert.deepEqual(resolveStudioChapterAutoClose({
    ...baseInput,
    pendingSemanticBoundary: true,
    pendingKernelCompaction: true,
    chapterMessageCount: 12,
    usage: { usedTokens: 900_000, contextWindow: 1_048_576, isRealUsage: true },
  }), { reason: 'semantic_boundary' });
  assert.equal(resolveStudioChapterAutoClose({
    ...baseInput,
    pendingSemanticBoundary: true,
    chapterMessageCount: 5,
  }), null, 'a short chapter resists a brief semantic detour');
});

test('idle DSH compaction sync, rejected-close rollback, and origin-session task boundaries are wired', () => {
  const idleMsgStart = runnerSource.indexOf('onIdleSessionMessage: (coworkSessionId, message) => {');
  assert.ok(idleMsgStart > 0, 'onIdleSessionMessage exists');
  const idleMsgBody = runnerSource.slice(idleMsgStart, idleMsgStart + 420);
  assert.ok(
    idleMsgBody.includes('this.noteDshCompactionMessage(coworkSessionId'),
    'idle/kernel-initiated DSH compaction invalidates volatileDedupBySessionId and flags Studio compaction sync',
  );

  const evaluateStart = runnerSource.indexOf('private maybeAutoCloseStudioChapter(');
  const evaluateBody = runnerSource.slice(evaluateStart, runnerSource.indexOf('async closeSessionChapter(', evaluateStart));
  assert.ok(
    evaluateBody.includes('if (!res.success)') && evaluateBody.includes('this.pendingStudioTaskBoundaryBySession.add(sessionId)'),
    'rejected close rolls back the rate-limit stamp and restores pendingStudioTaskBoundaryBySession',
  );

  const closeStart = runnerSource.indexOf('async closeSessionChapter(');
  const closeBody = runnerSource.slice(closeStart, closeStart + 5200);
  assert.ok(
    closeBody.includes('kernelAlreadyCompacted') && closeBody.includes('tokenWatermark:'),
    'closeSessionChapter records tokenWatermark and skips duplicate manual compaction when kernel already compacted',
  );

  assert.ok(
    runnerSource.includes('if (accepted.taskAutoCompleted)') && runnerSource.includes('this.noteStudioTaskBoundary('),
    'twin_task_accept auto-completion triggers noteStudioTaskBoundary',
  );
  assert.ok(
    mainSource.includes('resolveTaskOriginSession:')
      && mainSource.includes("getCoworkRunner().noteStudioTaskBoundary('', input.taskId)"),
    'main.ts wires origin-session resolution and owner IPC task completion hooks',
  );
});

test('failed or cancelled budget compaction rolls back the auto-close stamp and in-flight compaction is observable', () => {
  const manualStart = runnerSource.indexOf('async requestManualCompaction(');
  assert.ok(manualStart > 0, 'requestManualCompaction exists');
  const manualBody = runnerSource.slice(manualStart, runnerSource.indexOf('private maybeAutoCloseStudioChapter(', manualStart));
  assert.ok(
    manualBody.includes('this.studioCompactionInFlight.add(sessionId);'),
    'requestManualCompaction marks the session compacting before hub.compact',
  );
  assert.ok(
    manualBody.indexOf('this.studioCompactionInFlight.add(sessionId);') < manualBody.indexOf('await hub.compact(sessionId)'),
    'compacting flag is set before the native compact call',
  );
  assert.ok(
    manualBody.includes('finally {') && manualBody.includes('this.studioCompactionInFlight.delete(sessionId);'),
    'compacting flag is always cleared after hub.compact settles',
  );
  assert.ok(
    runnerSource.includes('isSessionCompacting(sessionId: string): boolean {')
      && runnerSource.includes('return this.studioCompactionInFlight.has(sessionId);'),
    'runner exposes isSessionCompacting for briefing guards',
  );

  const evaluateStart = runnerSource.indexOf('private maybeAutoCloseStudioChapter(');
  const evaluateBody = runnerSource.slice(evaluateStart, runnerSource.indexOf('async closeSessionChapter(', evaluateStart));
  assert.ok(
    evaluateBody.includes('const restoreAutoCloseInterval = () => {')
      && evaluateBody.includes('this.lastStudioChapterAutoCloseBySession.get(sessionId) !== stampedAt')
      && evaluateBody.includes('this.lastStudioChapterAutoCloseBySession.set(sessionId, prevAutoCloseAt)')
      && evaluateBody.includes('this.lastStudioChapterAutoCloseBySession.delete(sessionId)'),
    'rollback restores the previous stamp (or removes it) only if the current attempt stamped it',
  );
  const restores = evaluateBody.match(/restoreAutoCloseInterval\(\);/g) ?? [];
  assert.equal(restores.length, 2, 'both compaction rejection and thrown failure roll the stamp back');
  assert.ok(
    evaluateBody.includes('retrying at next turn end'),
    'failure logs announce the next-turn-end retry',
  );

  const chiefSource = readSource('../src/main/services/studioChiefOfStaffService.ts');
  assert.ok(
    chiefSource.includes('isSessionCompacting?.(studioSessionId)')
      && chiefSource.includes('isSessionCompacting?.(targetSessionId)'),
    'chief-of-staff skips both decision candidates and follow-up briefings while a compaction is in flight',
  );
});

test('DC-51: two closed delegations do not split a chapter before the managed final review', () => {
  for (const id of ['Nova','Echo']) {
    const step = {id, longtermTaskId:'parent', longtermReportSessionId:'studio', sourceSessionId:'other'};
    assert.equal(delegationChapterBoundary(step, 'supervisor'), null);
  }
  assert.equal(delegationChapterBoundary(undefined,'supervisor'),null);
  assert.deepEqual(delegationChapterBoundary({id:'solo',sourceSessionId:'studio'},'caller'),
    {sessionId:'studio',taskId:'solo'});
  assert.deepEqual(delegationChapterBoundary({id:'solo'},'caller'), {sessionId:'caller',taskId:'solo'});
  assert.match(runnerSource,/delegationChapterBoundary\(accepted.task, sessionId\)/);
});

test('DC-61: an explicit fresh topic works without a classifier, never by implication', async () => {
  const { explicitlyStartsStudioTopic } = await import('../src/main/libs/studioChapterTriggers');
  for (const text of ['换个话题。做一张清单','另起一章，做一张清单',requestLocalAcceptance('换个话题。做一张清单','zh'),'New topic: a new plan']) {
    assert.ok(explicitlyStartsStudioTopic(text),text);
  }
  for (const text of ['换个话题吗？','请解释“换个话题”','换个话题。','> 换个话题。测试','换个话题继续这个任务','继续','New topic?']) {
    assert.equal(explicitlyStartsStudioTopic(text),false,text);
  }
});

test('DC-61: a continued Studio turn matches its persisted owner text before topic detection',async()=>{
  const { matchesStudioOwnerPrompt, explicitlyStartsStudioTopic } = await import('../src/main/libs/studioChapterTriggers');
  const { buildOwnerTurnInputPrompt } = await import('../src/main/libs/coworkPromptStrategy');
  const text = requestLocalAcceptance('换个话题。请核对这次排片。','zh');
  assert.ok(matchesStudioOwnerPrompt(text,text));
  const prompt = buildOwnerTurnInputPrompt(text);
  assert.ok(matchesStudioOwnerPrompt(prompt,text));
  assert.ok(explicitlyStartsStudioTopic(text));
  assert.equal(matchesStudioOwnerPrompt('prior tool result '+prompt,text),false);
  assert.equal(matchesStudioOwnerPrompt(prompt,'换个话题。不同消息'),false);
  assert.equal(matchesStudioOwnerPrompt('', ''),false);
});
