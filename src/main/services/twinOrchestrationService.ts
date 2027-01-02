import { reviewBlocker } from './twinVerification';
import {
  runOrchestratorSkillTurn,
  SkillTurnTimeoutError,
  type RunOrchestratorSkillTurnParams,
} from './orchestratorCoworkBridge';
import { clearWorkerWrapUp, markWorkerWrapUp } from './workerWrapUp';
import { isNonAnswerAssistantReply } from '../libs/coworkAssistantReply';
import {
  collectWorkspaceCommits,
  formatWorkerEmptyHandoffError,
  hasSubstantiveActivity,
  summarizeSessionActivity,
  WORKER_EMPTY_HANDOFF,
  type CoworkSessionActivityMessage,
} from '../libs/coworkSessionActivity';
import type { CoworkRunner } from '../libs/coworkRunner';
import { buildOrchNotifyCompleted, buildOrchNotifyFailed, buildOrchNotifyHandoff } from '../libs/groupTaskCopy';
import type { CoworkStore } from '../coworkStore';
import {
  authorizeTwinSession,
  type TwinWorkerDirectoryDeps,
} from './twinWorkerDirectoryService';
import {
  OrchestrationStore,
  normalizeAcceptanceEvidence,
  StepAcceptanceRefusal,
  type OrchestrationAttempt,
  type OrchestrationStepAcceptance,
  type OrchestrationTask,
  type OrchestrationStep,
} from '../orchestrationStore';
import type { CoworkCrossSessionInsertResult } from './coworkCrossSession';
import { CROSS_SESSION_INSERT_MAX_CHARS } from './coworkCrossSession';
import type { Metabot } from '../types/metabot';
import type { LongTermTaskStore } from '../longTermTaskStore';
import { buildDelegationAnchorBlock, LONGTERM_ANCHOR_MARKER } from '../libs/longTermDelegationAnchor';
import { getPersistedAppLanguage } from '../libs/appLanguage';
import { buildWorkerExecutionCraftBlock } from '../libs/twinTacitCraft';
import {
  deriveOrchestrationAttention,
  parseWorkerHandoff,
  type OrchestrationAttention,
  type WorkerHandoff,
} from './orchestrationProgress';

/**
 * Round-4 r6: cross-session notify seam. Defaults to the host CoworkRunner's
 * insertCrossSessionMessageAndQueue (insert + queue-to-continue); tests
 * inject a recording implementation.
 */
export type TwinOrchestrationInsertCrossSessionMessageFn = (input: {
  sourceSessionId: string;
  targetSessionId: string;
  message: string;
  deliveryId?: string;
}) => CoworkCrossSessionInsertResult;

/** Minimal kv surface for the terminal-state notify guard (SqliteStore in main.ts). */
export interface TwinOrchestrationKvStore {
  get<T = unknown>(key: string): T | undefined;
  set<T = unknown>(key: string, value: T): void;
  delete(key: string): void;
}

export interface DelegateLocalWorkerInput {
  workerMetabotId: number;
  objective: string;
  acceptanceCriteria?: unknown[];
  context?: string | null;
  permissionScope?: Record<string, unknown>;
  taskId?: string | null;
  stepId?: string | null;
  taskIntent?: string | null;
  idempotencyKey?: string | null;
  longtermTaskId?: string | null;
  longtermSubtaskId?: string | null;
  /** Exact intermediate delivery to revise within an active local report. */
  reviseAcceptedRevision?: number;
  /** Optional parent Task id (`ltt_...`) when this delegation creates a rework/companion child task under an existing task. */
  parentTaskId?: string | null;
  /**
   * When false/omitted in Studio mode, re-delegating to the SAME Worker on the
   * SAME managed subtask automatically cancels & stops that Worker's obsolete
   * in-flight attempt so mid-flight direction updates never spawn colliding
   * parallel runs. Set true ONLY when the same Worker must genuinely execute
   * two independent parallel tasks simultaneously.
   */
  parallelSameWorker?: boolean;
}

export interface DelegateLocalWorkerResult {
  task: OrchestrationTask;
  step: OrchestrationStep;
  attempt: OrchestrationAttempt;
  replyText: string | null;
  reused: boolean;
}

export interface TwinTaskStatusResult {
  task: OrchestrationTask;
  attention: OrchestrationAttention;
  /**
   * Each step carries the Worker's claim (status / acceptedResult) AND the
   * Twin's acceptance rows, so a reader sees both statements side by side.
   */
  steps: Array<OrchestrationStep & { attempts: OrchestrationAttempt[]; acceptances: OrchestrationStepAcceptance[] }>;
}

export interface TwinStepAcceptanceInput {
  /** Optional; when present it must match the task the step belongs to. */
  taskId?: string | null;
  stepId: string;
  evidence: unknown;
  note?: string | null;
  /** Explicitly append a fresh review after a delegated card has closed. */
  recheck?: boolean;
}

export interface TwinStepAcceptanceResult {
  /** A verified delegation may still need acceptance on its parent task. */
  next?: { tool: 'task_subtask_accept'; subtaskId: string; guidance: string };
  task: OrchestrationTask;
  step: OrchestrationStep;
  /** True for a replay. The supplied evidence has not been appended. */
  alreadyAccepted?: true;
  /** The newly recorded acceptance or the previous one on replay. */
  acceptance: OrchestrationStepAcceptance;
  /** All acceptance rows for the step, oldest first. */
  acceptances: OrchestrationStepAcceptance[];
  /** Present when this acceptance was the last one and the twin_delegate card auto-completed. */
  taskAutoCompleted?: true;
}

export interface TwinOrchestrationServiceDeps {
  orchestrationStore: OrchestrationStore;
  coworkStore: CoworkStore;
  coworkRunner: CoworkRunner;
  directory: TwinWorkerDirectoryDeps;
  getMetabotById(id: number): Metabot | null;
  getWorkerWorkspace(metabotId: number): string;
  /**
   * Long-term delegation anchor (hard gate): when set, a delegation whose
   * source session is bound to a long-term sub-project always has the
   * <longterm_anchor> block prepended if the Twin forgot it (skill discipline
   * is advisory; this service makes it structural).
   */
  longTermTaskStore?: () => LongTermTaskStore;
  /** True when the delegating session is the owner's Studio conversation (auto-ledgers unlinked delegations as quick task cards). */
  isStudioSourceSession?: (sessionId: string) => boolean;
  /** Active focused Managed Task id for a Studio session, reused across iterative revision rounds. */
  getFocusedTaskForSession?: (sessionId: string) => string | null;
  /** Task id whose owner decision/acceptance was just resolved in this Studio turn (auto-parents rework/companion delegations). */
  getRecentDecisionTaskForSession?: (sessionId: string) => string | null;
  /** Fired when a Studio session dispatches a Worker delegation (releases requirement-shaping hold and focuses the task). */
  onStudioWorkerDispatched?: (sessionId: string, longtermTaskId: string | null) => void;
  /** Display refresh only, after the queued attempt acquires a Worker session. */
  onWorkerStarted?: (task: OrchestrationTask, attemptId: string) => void;
  runWorkerTurn?: (params: RunOrchestratorSkillTurnParams) => Promise<string>;
  /**
   * Round-4 r6: worker-completion notification to the Twin. Defaults to the
   * host CoworkRunner's insertCrossSessionMessageAndQueue seam — the same
   * path the MCP idbots_session_insert_user_message tool takes — so the
   * inserted ORCH-NOTIFY message also queues the target Twin session to
   * continue (activate). The activation itself lives in the host process
   * (CoworkRunner's cross-session continuation drain → continueSession);
   * this service only calls into it. Tests inject a recording
   * implementation. Returns the insert result (never throws).
   */
  insertCrossSessionUserMessage?: TwinOrchestrationInsertCrossSessionMessageFn;
  /**
   * Studio Chief-of-Staff intercept: when the delegating source session is the
   * owner's Studio conversation, route Worker terminal settlements into silent
   * back-office supervision instead of injecting raw [ORCH-NOTIFY] messages
   * into the owner's chat stream. Returning true suppresses front-office
   * cross-session injection while keeping the notification claim/kv guard set.
   */
  onStudioWorkerTerminalState?: (event: {
    task: OrchestrationTask;
    attempt: OrchestrationAttempt;
    workerName: string;
    outcome: 'completed' | 'failed';
    detail?: string | null;
    notifySummaryText: string;
  }) => boolean;
  /**
   * World-perception intercept for Worker delegations spawned from an A2A
   * conversation (`task.sourceSessionId` is an `'a2a'` session). Prevents the
   * `WRITE_NOT_ALLOWED_FOR_A2A` cross-session black hole and routes Worker
   * findings/owner-ruling requests into the Twin Follow-Up pipeline.
   */
  onA2AWorkerTerminalState?: (event: {
    task: OrchestrationTask;
    attempt: OrchestrationAttempt;
    workerName: string;
    outcome: 'completed' | 'failed';
    detail?: string | null;
    notifySummaryText: string;
  }) => boolean;
  /**
   * Owner push for reviewable work or failure after winning the
   * (attempt_id, outcome) claim row — at-most-once per
   * terminal state, ahead of every downstream routing decision. Deliberately
   * fired BEFORE the studio back-office / A2A intercepts: those intercepts
   * intentionally keep the settlement out of the front-office chat stream,
   * which is precisely how four re-verified-green deliveries sat silently in
   * the decision queue on 2026-11-22 — this owner-visible push restores the
   * visibility the silent capture removes. main.ts wires it to
   * NotificationService.recordOrchestrationAttempt + the desktop completion
   * notifier; tests inject a recording spy.
   */
  notifyOwnerCompletion?: (event: {
    taskId: string;
    stepId: string;
    attemptId: string;
    outcome: 'completed' | 'failed';
    workerName: string;
    detail?: string | null;
    sourceSessionId?: string | null;
  }) => void;
  /**
   * Round-4 r6: secondary, fast-path terminal-notification marker (kv key
   * `orch_notify:<taskId>:<attemptId>:<status>`). The durable arbiter is the
   * `orchestration_notifications` row claimed by
   * `orchestrationStore.claimNotification`; this kv marker is kept in sync so
   * older code paths and operators see the same signal. The key is per
   * attempt — not per task — so a retried attempt that fails again still
   * notifies the Twin (清单 #3: the old per-task key swallowed the ORCH-NOTIFY
   * of every attempt after the first failure of the same task).
   */
  kv?: TwinOrchestrationKvStore;
}

function jsonBlock(value: unknown): string {
  try { return JSON.stringify(value ?? {}, null, 2); } catch { return '{}'; }
}

function isSkillTurnTimeoutError(error: unknown): error is { sessionId: string; timeoutMs: number } {
  if (error instanceof SkillTurnTimeoutError) return true;
  return typeof error === 'object'
    && error !== null
    && (error as { name?: unknown }).name === 'SkillTurnTimeoutError'
    && typeof (error as { sessionId?: unknown }).sessionId === 'string';
}

/**
 * Skill-turn budget for one delegated Twin→Worker step.
 *
 * The bridge default (SKILL_TURN_TIMEOUT_MS = 5 min) is calibrated for a short
 * inline turn, not for a delegation that must first read repository context
 * before it writes anything: a first real delegation burned its whole 300s
 * budget on reconnaissance and landed an empty worktree. Group-task, A2A,
 * metaweb-study and surf all pass an explicit budget for exactly this reason
 * (30/30/30/60 min); the Twin delegation path was the one caller that never
 * named one and so silently inherited the 5-minute default.
 *
 * 30 min matches the group-task and A2A budgets. The value is a CAP, not a
 * wait — `runSkillTurnInExistingSession` resolves on the session's `complete`
 * event and only fires this timer when the turn is still running, so a fast
 * step still returns as soon as it finishes. The late-completion window
 * (SKILL_TURN_LATE_COMPLETION_WINDOW_MS, 10 min) is unchanged and stays inside
 * the 45-min daemon watchdog the bridge documents.
 */
const TWIN_DELEGATION_SKILL_TURN_TIMEOUT_MS = 30 * 60 * 1000;

/**
 * ACTIVE wrap-up at budget exhaustion (2026-10-21 real case: a worker burned
 * its whole 30-min budget mid-investigation and was killed silently — the
 * passive window never told it it was in overtime, so its findings died with
 * the turn). With these values the wrap-up sequences stay inside the bridge's
 * 45-min daemon cap (arithmetic proven in libs/skillTurnWrapUpState.ts):
 *
 *   no extension:  30 (budget) + 5 (grace)                = 35 ≤ 45
 *   with extension: 30 + min(0.5×30, 45−30−5) + 5 (final) = 45 ≤ 45
 *                                 └── 10 min ──┘
 */
const TWIN_DELEGATION_WRAP_UP_GRACE_MS = 5 * 60_000;
const TWIN_DELEGATION_WRAP_UP_EXTENSION_RATIO = 0.5;

function buildWorkerPrompt(input: DelegateLocalWorkerInput, task: OrchestrationTask, step: OrchestrationStep, localReview: boolean): string {
  return [
    '<twin_delegation>',
    `  <task_id>${task.id}</task_id>`,
    `  <step_id>${step.id}</step_id>`,
    task.longtermTaskId ? `  <longterm_task_id>${task.longtermTaskId}</longterm_task_id>` : null,
    task.longtermSubtaskId ? `  <longterm_subtask_id>${task.longtermSubtaskId}</longterm_subtask_id>` : null,
    '  <objective>',
    input.objective.trim(),
    '  </objective>',
    '  <acceptance_criteria>',
    jsonBlock(input.acceptanceCriteria ?? []),
    '  </acceptance_criteria>',
    input.context?.trim() ? `  <verified_context>\n${input.context.trim()}\n  </verified_context>` : null,
    '  <permission_scope>',
    jsonBlock(input.permissionScope ?? { workspace: 'read_write', network: 'read_only' }),
    '  </permission_scope>',
    buildWorkerExecutionCraftBlock(input.permissionScope) || null,
    '  <handoff_contract>',
    localReview ? 'For local review, call task_subtask_submit with kind=file and the absolute draft path in artifacts. Optional checks go in evidence[].note with the same file URI, not in artifacts. No folders or invented URIs. Fix validation errors before handoff. Once recorded, do not resubmit. Return the handoff and leave the final report to the Twin.' : null,
    'Return a concise structured handoff with summary, deliverables, verification evidence, and blockers. Do not claim an external action succeeded without evidence.',
    task.longtermTaskId
      ? `For task_get, longterm_task_get and task_context_read, use <longterm_task_id> as taskId (e.g. task_get(${JSON.stringify({ taskId: task.longtermTaskId })})). <task_id> identifies only the orchestration.`
      : null,
    task.longtermSubtaskId
      ? 'When calling task_subtask_* or longterm_subtask_* tools (such as task_subtask_submit or task_subtask_progress), ALWAYS pass <longterm_subtask_id> as subtaskId — never <step_id> (which is the orchestration step ID).'
      : null,
    'Close with exactly one <worker_handoff> JSON block after a short plain-text summary. Schema: {"state":"ready|progress|blocked|waiting_external|failed|dropped","summary":"...","deliverables":[],"verificationEvidence":[],"blockers":[],"humanAction":null}. Use humanAction only for one concrete decision the owner must make; otherwise keep it null. Use waiting_external only when an external event or condition is the actual blocker.',
    'Even when a step failed or the last tool call errored, return state=failed with what was done, evidence, and blockers in that JSON block. Never end with an empty reply, a bare tool error, a reasoning placeholder, or an unclosed worker_handoff tag.',
    '  </handoff_contract>',
    '</twin_delegation>',
  ].filter((line): line is string => line != null).join('\n');
}

export class TwinOrchestrationService {
  private readonly runWorkerTurn: (params: RunOrchestratorSkillTurnParams) => Promise<string>;
  private readonly insertCrossSession: TwinOrchestrationInsertCrossSessionMessageFn;

  constructor(private readonly deps: TwinOrchestrationServiceDeps) {
    this.runWorkerTurn = deps.runWorkerTurn ?? ((params) => runOrchestratorSkillTurn(deps.coworkRunner, deps.coworkStore, params));
    this.insertCrossSession = deps.insertCrossSessionUserMessage
      // P1-5b: the default path goes through the host CoworkRunner's
      // insertCrossSessionMessageAndQueue — the same seam the MCP
      // idbots_session_insert_user_message tool uses — so the ORCH-NOTIFY
      // insert also queues the target Twin session to continue (drained via
      // continueSession once the target is not mid-turn). A bare
      // CoworkCrossSessionService.insertUserMessage (the old default) only
      // wrote the message into the store and never woke the Twin session up.
      // We return only the insert half; the queue outcome is best-effort and
      // intentionally does not affect the idempotency guard semantics.
      ?? ((input) => deps.coworkRunner.insertCrossSessionMessageAndQueue(input).insert);
  }

  /**
   * Round-4 r6: one short [ORCH-NOTIFY] status message into the Twin session
   * that delegated the task (task.sourceSessionId). At most one notification
   * per (attempt, terminal state): the DATABASE row written by
   * `orchestrationStore.claimNotification` is the arbiter, and the kv key
   * `orch_notify:<taskId>:<attemptId>:<completed|failed>` is kept as a
   * secondary mirror. The old design made the kv write the guard, so a process
   * death after the notification but before the kv set re-notified the same
   * terminal state; the claim row lands before the insert and survives that
   * crash. The attempt-scoped key (清单 #3) keeps retried attempts notifiable:
   * with the old task-scoped key, the second failure of the same task was
   * silently swallowed by the first failure's guard.
   * Never throws into the orchestration flow: any failure (missing session,
   * A2A target, kv absence) is logged and skipped.
   *
   * 方案 A: when the orchestration task is linked to a long-term sub-project,
   * ALSO notify the long-term task's definition session (the owner-facing
   * conversation about the task), so progress is visible where the owner expects
   * it rather than buried in a Worker session.
   */
  /**
   * Keep an ORCH-NOTIFY body under the cross-session insert cap: the
   * notification header line rides at the front, the oversized tail is cut,
   * and the truncation is stated so the Twin knows to pull the full worker
   * session via idbots_session_read_all.
   */
  private trimOrchNotifyText(text: string): string {
    const budget = CROSS_SESSION_INSERT_MAX_CHARS - 200; // room for the notice + frame
    if (text.length <= budget) return text;
    const notice = `\n\n（通知正文超出跨会话投递上限，已截断；完整内容请用 idbots_session_read_all 读取 worker 会话）`;
    return text.slice(0, budget) + notice;
  }

  private notifyTwinTerminalState(
    task: OrchestrationTask,
    attempt: OrchestrationAttempt,
    workerName: string,
    outcome: 'completed' | 'failed',
    detail?: string | null,
    handoffNotice?: { message: string; waitingForFollowUp: boolean },
  ): void {
    try {
      const targetSessionId = (task.sourceSessionId ?? '').trim();
      const workerSessionId = (attempt.workerSessionId ?? '').trim();
      if (!targetSessionId) return; // no Twin session to notify
      // Secondary check only — a fast path, never the arbiter.
      // One notify per attempt per terminal state. Per-attempt (not per-task)
      // so a reassigned attempt that fails again still reaches the Twin.
      const guardKey = `orch_notify:${task.id}:${attempt.id}:${outcome}`;
      if (this.deps.kv?.get<string>(guardKey) === '1') return; // one notify per terminal state
      if (!workerSessionId) return; // no worker session identity to attribute the message to
      // PRIMARY arbiter: claim the (attempt, terminal state) row atomically
      // BEFORE the cross-session insert. If the process dies after this claim
      // but before the kv marker write, the row remains and the next caller
      // (normal completion or the recovery path) is skipped instead of
      // notifying the Twin a second time.
      if (!this.deps.orchestrationStore.claimNotification({
        taskId: task.id,
        stepId: attempt.stepId,
        attemptId: attempt.id,
        outcome,
      })) {
        console.log(
          `[TwinOrchestration] notify skipped (already notified): task ${task.id} ` +
          `attempt ${attempt.id} outcome ${outcome}`,
        );
        return;
      }
      // Owner-visible completion push rides the freshly won claim row — before
      // the back-office/A2A intercepts, so a silent capture still leaves one
      // at-most-once trace where the owner actually looks. A throwing sink
      // must never break the settlement flow (the claim already succeeded).
      // A finished attempt may still leave the step waiting for input. Keep
      // the claim and route the precise report to the Twin, without inviting
      // the owner to accept unfinished work.
      if (!handoffNotice?.waitingForFollowUp) {
        try {
          this.deps.notifyOwnerCompletion?.({
            taskId: task.id,
            stepId: attempt.stepId,
            attemptId: attempt.id,
            outcome,
            workerName,
            detail,
            sourceSessionId: task.sourceSessionId ?? null,
          });
        } catch (error) {
          console.warn('[TwinOrchestration] owner completion push failed:', error);
        }
      }
      const text = handoffNotice?.message.trim() || (outcome === 'completed'
        ? buildOrchNotifyCompleted(workerName, task.id)
        : buildOrchNotifyFailed(
          workerName,
          task.id,
          // P1-3 (task #39): a host-initiated session stop is not a worker
          // fault — say so in the notification so the Twin re-dispatches
          // instead of blaming (or replacing) the worker.
          detail != null && detail.trim().startsWith('WORKER_SESSION_STOPPED')
            ? `${detail.trim()} — host-initiated stop, not a worker fault; once the cause clears, re-dispatching should succeed`
            : (detail ?? '').trim() || 'WORKER_ATTEMPT_FAILED',
        ));
      if (this.deps.onStudioWorkerTerminalState?.({
        task,
        attempt,
        workerName,
        outcome,
        detail,
        notifySummaryText: text,
      })) {
        this.deps.kv?.set(guardKey, '1');
        console.log(`[TwinOrchestration] Studio back-office supervision notified (${task.id} → ${outcome})`);
        return;
      }
      if (this.deps.onA2AWorkerTerminalState?.({
        task,
        attempt,
        workerName,
        outcome,
        detail,
        notifySummaryText: text,
      })) {
        this.deps.kv?.set(guardKey, '1');
        console.log(`[TwinOrchestration] A2A world-perception settlement captured (${task.id} → ${outcome})`);
        return;
      }
      const result = this.insertCrossSession({
        sourceSessionId: workerSessionId,
        targetSessionId,
        message: text,
        deliveryId: guardKey,
      });
      let finalResult = result;
      if ('code' in result && result.code === 'MESSAGE_TOO_LONG') {
        // A failed-attempt notification embeds the worker's error report and
        // can exceed the 12k insert cap; dropping it silently here meant the
        // Twin never learned the attempt failed. Trim to the cap (keeping the
        // notification header) and retry once in place — the claim row is
        // already held, so this stays at-most-once.
        const trimmed = this.trimOrchNotifyText(text);
        finalResult = this.insertCrossSession({
          sourceSessionId: workerSessionId,
          targetSessionId,
          message: trimmed,
          deliveryId: guardKey,
        });
      }
      if ('code' in finalResult) {
        // CoworkCrossSessionError (insert failed: missing session, A2A target…)
        // The claim row is deliberately KEPT: this is at-most-once, so a
        // definitively failed delivery is not retried by a duplicate terminal
        // transition. The row is the audit trail of what was attempted.
        console.warn(
          `[TwinOrchestration] Twin notification skipped (${finalResult.code}): ${finalResult.message}`,
        );
        return;
      }
      this.deps.kv?.set(guardKey, '1');
      console.log(`[TwinOrchestration] Twin notified (${task.id} → ${outcome}): ${text}`);

      // 方案 A: secondary notification to the long-term task's definition session.
      // When the orchestration task carries long-term linkage AND the report
      // session differs from the delegation session, send a second notification
      // so the owner/Twin conversation about the long-term task sees the progress.
      if (task.longtermReportSessionId && task.longtermReportSessionId !== targetSessionId) {
        const ltResult = this.insertCrossSession({
          sourceSessionId: workerSessionId,
          targetSessionId: task.longtermReportSessionId,
          message: `📋 长期任务子项进展汇报\n\n${text}\n\n（此汇报来自编排任务 ${task.id}，对应长期任务 ${task.longtermTaskId} 的子项 ${task.longtermSubtaskId}）`,
          deliveryId: `${guardKey}:longterm`,
        });
        if ('code' in ltResult) {
          console.warn(
            `[TwinOrchestration] Long-term report notification failed (${task.id} → ${task.longtermReportSessionId}): ` +
            `${ltResult.code} ${ltResult.message}`
          );
        } else {
          console.log(
            `[TwinOrchestration] Long-term task notified (${task.id} → ${task.longtermReportSessionId}): ` +
            `subtask ${task.longtermSubtaskId} ${outcome}`
          );
        }
      }
    } catch (error) {
      console.warn(
        `[TwinOrchestration] Twin notification failed: ` +
        `${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private workerNameOf(metabotId: number): string {
    return this.deps.getMetabotById(metabotId)?.name?.trim() || `bot-${metabotId}`;
  }

  notifyRestartRecoveredAttempts(attempts: OrchestrationAttempt[]): void {
    for (const attempt of attempts) {
      const task = this.deps.orchestrationStore.getTaskForStep(attempt.stepId);
      if (!task) {
        console.warn(`[TwinOrchestration] Restart recovery notification skipped: no task for attempt ${attempt.id}`);
        continue;
      }
      this.notifyTwinTerminalState(
        task,
        attempt,
        this.workerNameOf(attempt.workerMetabotId),
        'failed',
        'RECOVERED_AFTER_RESTART — host restart interrupted tracking, not a Worker-reported failure; inspect existing artifacts and retry or reassign this step instead of waiting for the old session.',
      );
    }
  }

  /**
   * 清单 #10 P-A: read the worker session's messages for substantive-activity
   * detection. Tolerant by design — a missing store method or a store error
   * yields [] so the EMPTY_HANDOFF judgment degrades to the old behavior.
   */
  private readSessionActivityMessages(sessionId: string | null): CoworkSessionActivityMessage[] {
    if (!sessionId) return [];
    try {
      const reader = this.deps.coworkStore as unknown as {
        getSessionMessagesPage?: (
          sid: string,
          opts?: { limit?: number },
        ) => { messages?: Array<{ type: string; content: string; metadata?: Record<string, unknown> | null }> } | null;
      };
      const page = reader.getSessionMessagesPage?.(sessionId, { limit: 100 });
      return (page?.messages ?? []).map((message) => ({
        type: message.type,
        content: String(message.content ?? ''),
        metadata: message.metadata ?? null,
      }));
    } catch (error) {
      console.warn(
        `[TwinOrchestration] Session activity read failed (${sessionId}): ` +
        `${error instanceof Error ? error.message : String(error)}`,
      );
      return [];
    }
  }

  /**
   * 清单 #10 P-A: build the EMPTY_HANDOFF error for a session whose final
   * reply was empty. When the session shows substantive activity (file edits,
   * commits, test evidence, tool/error counts, tail narration) the error
   * carries the WORKER_EMPTY_HANDOFF_WITH_ACTIVITY summary so the chair can
   * immediately recognize a false failure and reuse the output; a truly bare
   * session keeps the plain WORKER_EMPTY_HANDOFF.
   */
  private async buildEmptyHandoffError(attempt: OrchestrationAttempt, worker: Metabot): Promise<string> {
    // The attempt passed into executeAttempt is a pre-run snapshot (no worker
    // session identity yet); read the fresh record so activity detection and
    // git evidence see the session that actually ran.
    const freshAttempt = this.deps.orchestrationStore.getAttempt(attempt.id) ?? attempt;
    const summary = summarizeSessionActivity(this.readSessionActivityMessages(freshAttempt.workerSessionId));
    if (!hasSubstantiveActivity(summary)) return WORKER_EMPTY_HANDOFF;
    let workspaceCommits: string[] = [];
    try {
      workspaceCommits = await collectWorkspaceCommits(
        this.deps.getWorkerWorkspace(worker.id),
        freshAttempt.startedAt,
      );
    } catch (error) {
      console.warn(
        `[TwinOrchestration] Workspace commit read failed: ` +
        `${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return formatWorkerEmptyHandoffError(summary, workspaceCommits);
  }

  /**
   * Wrap-up signal delivery: inject into the worker session through the same
   * cross-session seam as ORCH-NOTIFY (source = the delegating Twin session,
   * so the transcript keeps "哪里发起哪里结束" attribution and the queued
   * continuation wakes the worker as soon as it is not mid-turn). The worker
   * session id is resolved at CALL time from the attempt record — the wrap-up
   * only ever fires after onSessionCreated recorded it.
   */
  private injectWorkerWrapUpMessage(task: OrchestrationTask, attemptId: string, message: string): void {
    const sourceSessionId = task.sourceSessionId;
    const workerSessionId =
      this.deps.orchestrationStore.getAttempt(attemptId)?.workerSessionId ?? null;
    if (!sourceSessionId || !workerSessionId) {
      console.warn(
        `[TwinOrchestration] Wrap-up injection skipped (attempt ${attemptId}): ` +
        `sourceSessionId=${sourceSessionId ?? 'null'} workerSessionId=${workerSessionId ?? 'null'}`
      );
      return;
    }
    const result = this.insertCrossSession({
      sourceSessionId,
      targetSessionId: workerSessionId,
      message,
    });
    if ('code' in result) {
      // CoworkCrossSessionError (insert failed: missing session, A2A target…)
      console.warn(
        `[TwinOrchestration] Wrap-up injection failed (attempt ${attemptId}, worker session ` +
        `${workerSessionId}): ${result.code} ${result.message}`
      );
      return;
    }
    if (this.deps.orchestrationStore.getAttempt(attemptId)?.status === 'running') {
      markWorkerWrapUp(attemptId);
    }
    console.log(
      `[TwinOrchestration] Wrap-up message delivered to worker session ${workerSessionId} (attempt ${attemptId})`
    );
  }

  private archiveLateReply(task: OrchestrationTask, attempt: OrchestrationAttempt, reply: string): void {
    if (!task.longtermSubtaskId || attempt.status === 'completed' || isNonAnswerAssistantReply(reply)) return;
    try {
      const handoff = parseWorkerHandoff(reply);
      this.deps.longTermTaskStore?.()?.recordLateWorkerResult(task.longtermSubtaskId, {
        attemptId: attempt.id, workerMetabotId: attempt.workerMetabotId,
        workerSessionId: attempt.workerSessionId, summary: handoff.summary || reply,
        artifacts: handoff.deliverables.map(uri => ({ uri: String(uri) })),
      });
    } catch (error) {
      console.warn('[TwinOrchestration] Could not archive late reply', error);
    }
  }

  private settleWorkerHandoff(
    task: OrchestrationTask,
    step: OrchestrationStep,
    attempt: OrchestrationAttempt,
    worker: Metabot,
    replyText: string,
  ): void {
    const store = this.deps.orchestrationStore;
    const handoff = parseWorkerHandoff(replyText);
    const result = { replyText: replyText.trim(), verified: false, handoff };
    const currentTask = store.getTask(task.id);
    if (!currentTask || currentTask.status === 'completed' || currentTask.status === 'cancelled') {
      this.archiveLateReply(task, attempt, replyText);
      return;
    }

    const latestAttemptBeforeSettle = store.getAttempt(attempt.id) ?? attempt;
    const ltStore = this.deps.longTermTaskStore?.();
    // The owner may have cancelled the managed parent directly while the
    // worker was running. Do not route this handoff back into Twin review.
    if (ltStore && currentTask.longtermTaskId && ltStore.getTask(currentTask.longtermTaskId)?.stage === 'cancelled') {
      store.cancelTaskCascade(currentTask.id);
      this.archiveLateReply(currentTask, latestAttemptBeforeSettle, replyText);
      return;
    }
    if (ltStore && currentTask.longtermSubtaskId) {
      try {
        const ltSub = ltStore.getSubtask(currentTask.longtermSubtaskId);
        if (ltSub && (ltSub.status === 'accepted' || ltSub.status === 'skipped'
            || (ltSub.leaseAttemptId && ltSub.leaseAttemptId !== attempt.id))) {
          this.archiveLateReply(currentTask, latestAttemptBeforeSettle, replyText);
        } else if (ltSub) {
          const alreadySelfRegistered = Boolean(
            ltSub.submission
            && latestAttemptBeforeSettle.workerSessionId
            && ltSub.submission.workerSessionId === latestAttemptBeforeSettle.workerSessionId,
          );
          if (!alreadySelfRegistered) {
            const outcome =
              handoff.state === 'failed'
                ? 'failed'
                : handoff.state === 'waiting_external'
                  ? 'waiting_external'
                  : handoff.state === 'blocked'
                    ? 'blocked'
                    : 'ready_for_review';
            const localReview = outcome === 'ready_for_review' && ltStore.hasActiveLocalReview?.(ltSub.taskId);
            const registered = ltStore.submitSubtaskWork(
              ltSub.id,
              {
                outcome,
                workerMetabotId: worker.id,
                workerSessionId: latestAttemptBeforeSettle.workerSessionId ?? null,
                attemptId: attempt.id,
                summary:
                  (handoff.summary || replyText).trim().slice(0, 1200) || `Worker ${worker.name} finished turn`,
                artifacts: (handoff.deliverables ?? []).map((item) => ({
                  kind: localReview && typeof item === 'string' ? 'file' : 'other',
                  uri: String(item ?? '').trim(),
                })).filter((a) => Boolean(a.uri)),
                blockers: handoff.blockers ?? [],
              },
              `worker:${worker.id}`,
            );
            if (localReview && !registered.ok && registered.error.startsWith('LOCAL_FILES_ONLY:')) {
              // A handoff without self-registration cannot retry in its own turn.
              // Release this attempt and tell the Twin, never mark it reviewable.
              ltStore.releaseSubtaskLease(ltSub.id, attempt.id);
              handoff.state = 'failed';
              handoff.blockers = [registered.error];
            }
          } else {
            ltStore.releaseSubtaskLease(ltSub.id, attempt.id);
          }
        }
      } catch (ltErr) {
        console.warn(
          `[TwinOrchestration] Subtask blackboard sync warning (${currentTask.longtermSubtaskId}): ${ltErr instanceof Error ? ltErr.message : String(ltErr)}`,
        );
      }
    }

    if (handoff.state === 'failed') {
      const message = handoff.parseError || handoff.blockers[0] || handoff.summary || 'WORKER_ATTEMPT_FAILED';
      store.updateAttempt(attempt.id, 'failed', { result, error: message });
      store.updateStepStatus(step.id, 'failed');
      if (currentTask.status !== 'failed') store.updateTaskStatus(currentTask.id, 'failed');
      this.notifyTwinTerminalState(
        currentTask,
        store.getAttempt(attempt.id) ?? attempt,
        worker.name,
        'failed',
        message,
      );
      return;
    }

    store.updateAttempt(attempt.id, 'completed', { result, error: null });
    const waitingForFollowUp = Boolean(handoff.humanAction)
      || handoff.state === 'waiting_external'
      || handoff.state === 'blocked'
      || handoff.state === 'progress';
    store.updateStepStatus(step.id, waitingForFollowUp ? 'waiting_input' : 'completed', { acceptedResult: result });

    const hasActiveAttempts = store.listSteps(task.id).some((candidate) =>
      store.listAttempts(candidate.id).some((item) => ['queued', 'running', 'timed_out'].includes(item.status)),
    );
    const desiredStatus: OrchestrationTask['status'] = handoff.state === 'progress' || hasActiveAttempts ? 'running' : 'review';
    if (currentTask.status !== desiredStatus) {
      if (currentTask.status === 'failed' && desiredStatus === 'review') {
        store.updateTaskStatus(currentTask.id, 'running');
      }
      store.updateTaskStatus(currentTask.id, desiredStatus);
    }
    if (desiredStatus === 'review' && currentTask.longtermTaskId && currentTask.longtermSubtaskId
        && ltStore?.getSubtask(currentTask.longtermSubtaskId)?.status === 'skipped') {
      // A late reply can arrive after the parent was closed. A failed
      // reconciliation must not change the result of a finished attempt.
      try {
        if (store.retireSkippedReviews(currentTask.longtermTaskId).includes(currentTask.id)) return;
      } catch (error) {
        console.warn('[Orchestration] Could not reconcile late review', error);
      }
    }

    const latestAttempt = store.getAttempt(attempt.id) ?? attempt;
    this.notifyTwinTerminalState(
      currentTask,
      latestAttempt,
      worker.name,
      'completed',
      null,
      { message: buildOrchNotifyHandoff(worker.name, currentTask.id, handoff), waitingForFollowUp },
    );
  }

  private async executeAttempt(
    task: OrchestrationTask,
    step: OrchestrationStep,
    attempt: OrchestrationAttempt,
    worker: Metabot,
    input: DelegateLocalWorkerInput,
  ): Promise<void> {
    const attemptId = attempt.id;
    try {
      const localReview = Boolean(task.longtermTaskId && this.deps.longTermTaskStore?.()?.hasActiveLocalReview?.(task.longtermTaskId));
      const prompt = buildWorkerPrompt(input, task, step, localReview);
      const replyText = await this.runWorkerTurn({
        systemPrompt: 'You are a persistent Worker Bot executing one delegated step for the owner Twin Bot. Use your own persona, memories, skills, wallet, and permissions. Do not broaden the permission scope or claim unverifiable completion.',
        userMessage: prompt,
        cwd: this.deps.getWorkerWorkspace(worker.id),
        metabotId: worker.id,
        activeSkillIds: worker.skills ?? [],
        disableRemoteServicesPrompt: true,
        autoApprove: false,
        disableMemoryUpdates: false,
        permissionMode: 'acceptEdits',
        sourceChannel: 'orchestrator',
        // Name the budget explicitly instead of inheriting the bridge's
        // short-turn 5-minute default (see TWIN_DELEGATION_SKILL_TURN_TIMEOUT_MS).
        skillTurnTimeoutMs: TWIN_DELEGATION_SKILL_TURN_TIMEOUT_MS,
        // ACTIVE wrap-up (opt-in — only this delegation path passes it): at
        // budget exhaustion the bridge injects a wrap-up signal so the worker
        // writes its handoff instead of being parked silently. group-task,
        // A2A, study and surf callers never set wrapUpSignal and keep the
        // legacy passive watchdog byte-for-byte.
        wrapUpSignal: {
          graceMs: TWIN_DELEGATION_WRAP_UP_GRACE_MS,
          extensionRatio: TWIN_DELEGATION_WRAP_UP_EXTENSION_RATIO,
          injectMessage: (message) => this.injectWorkerWrapUpMessage(task, attemptId, message),
        },
        onSessionCreated: (sessionId) => {
          if (this.deps.orchestrationStore.getAttempt(attempt.id)?.status === 'cancelled') {
            throw new Error('WORKER_ATTEMPT_CANCELLED');
          }
          this.deps.orchestrationStore.updateStepStatus(step.id, 'running', { activeAttemptId: attempt.id });
          this.deps.orchestrationStore.updateAttempt(attempt.id, 'running', { workerSessionId: sessionId });
          if (task.longtermTaskId && task.longtermSubtaskId) {
            try {
              const lt = this.deps.longTermTaskStore?.();
              lt?.linkSession(task.longtermTaskId, sessionId, {
                subtaskId: task.longtermSubtaskId,
                role: 'worker_exec',
              });
              lt?.touchSubtaskActivity(task.longtermSubtaskId);
            } catch {
              // Best-effort worker session link.
            }
          }
          try {
            this.deps.onWorkerStarted?.(task, attempt.id);
          } catch {
            // A failed UI refresh must not turn a running assignment into a failure.
          }
        },
        // Recovery hooks: when the skill-turn watchdog fires at 300s the worker
        // session keeps running inside CoworkRunner. These callbacks align the
        // attempt state with whatever the session eventually delivers — a late
        // completion corrects the attempt to completed; a late error/stop or a
        // silent recovery window settles it to failed.
        onLateCompletion: (late) => {
          void this.applyLateAttemptResult(task, step, attemptId, late.replyText).catch((error) => {
            console.warn(
              `[TwinOrchestration] Late completion settlement failed: ` +
              `${error instanceof Error ? error.message : String(error)}`,
            );
          });
        },
        onLateTermination: (late) => {
          let error: string;
          if (late.reason === 'error') {
            error = late.message?.trim() || 'WORKER_ATTEMPT_FAILED';
          } else {
            // P1-3 (task #39): carry the stop reason so the attempt record and
            // the Twin notification explain WHY the session was stopped.
            const stopDetail = late.message?.trim() ?? '';
            error = stopDetail ? `WORKER_SESSION_STOPPED: ${stopDetail}` : 'WORKER_SESSION_STOPPED';
          }
          this.settleTimedOutAttempt(attemptId, error);
        },
        onRecoveryExpired: () => {
          this.settleTimedOutAttempt(attemptId, 'SKILL_TURN_TIMEOUT_NO_RECOVERY');
        },
      });
      if (isNonAnswerAssistantReply(replyText ?? '')) {
        // 清单 #10 P-A: an empty final reply is only a bare EMPTY_HANDOFF when
        // the session shows no substantive activity; otherwise the error
        // carries the activity summary (commit/files/tests/toolCalls/errors/
        // lastError) so the chair can recognize the false failure and reuse
        // the produced work.
        throw new Error(await this.buildEmptyHandoffError(attempt, worker));
      }
      // Terminal-state guard (mirrors applyLateAttemptResult): a task
      // cancelled while this worker ran must stay cancelled — a late reply
      // never resurrects it, and the step/task must not move either.
      const fresh = this.deps.orchestrationStore.getAttempt(attempt.id);
      if (!fresh || !['queued', 'running', 'timed_out'].includes(fresh.status)) {
        if (fresh) this.archiveLateReply(task, fresh, replyText);
        console.log(
          `[TwinOrchestration] Worker attempt ${attempt.id} reply arrived after terminal state ${fresh?.status ?? 'missing'}; skipped live settlement`,
        );
        return;
      }
      this.settleWorkerHandoff(task, step, attempt, worker, replyText);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const isTimeout = isSkillTurnTimeoutError(error);
      const currentAttempt = this.deps.orchestrationStore.getAttempt(attempt.id);
      // A reassigned attempt can report a late error on its replacement's step.
      if (currentAttempt?.status === 'cancelled') return;
      if (currentAttempt && ['queued', 'running'].includes(currentAttempt.status)) {
        if (isTimeout) {
          // Watchdog fired but the worker session is still alive: park the
          // attempt as timed_out (recoverable) instead of failed, so a late
          // completion can still correct it to completed.
          this.deps.orchestrationStore.updateAttempt(attempt.id, 'timed_out', { error: message });
        } else {
          this.deps.orchestrationStore.updateAttempt(attempt.id, 'failed', { error: message });
          if (task.longtermSubtaskId) {
            try {
              this.deps.longTermTaskStore?.()?.releaseSubtaskLease(task.longtermSubtaskId, attempt.id);
            } catch { /* ignore */ }
          }
          // Round-4 r6: direct-failure terminal state → notify the Twin.
          this.notifyTwinTerminalState(
            task,
            this.deps.orchestrationStore.getAttempt(attempt.id) ?? currentAttempt,
            worker.name,
            'failed',
            message,
          );
        }
      }
      const currentStep = this.deps.orchestrationStore.getStep(step.id);
      if (currentStep && ['queued', 'running', 'waiting_input'].includes(currentStep.status) && !isTimeout) {
        this.deps.orchestrationStore.updateStepStatus(step.id, 'failed');
      }
      const currentTask = this.deps.orchestrationStore.getTask(task.id);
      if (currentTask?.status === 'running' && !isTimeout) {
        this.deps.orchestrationStore.updateTaskStatus(task.id, 'failed');
      }
      if (isTimeout) {
        console.warn(
          `[TwinOrchestration] Worker attempt ${attempt.id} timed out (${message}); session ${error.sessionId} still running — parked as timed_out, awaiting late completion or recovery expiry`
        );
      } else {
        console.warn(`[TwinOrchestration] Worker attempt ${attempt.id} failed: ${message}`);
      }
    } finally {
      clearWorkerWrapUp(attemptId);
    }
  }

  /**
   * Late-completion recovery: the worker session finished after the skill-turn
   * watchdog fired. If the attempt is still awaiting its result and still owns
   * the step, correct the state to completed and move the task to review —
   * the same flow a normal completion takes. Attempts cancelled, reassigned or
   * already completed in the meantime are left untouched.
   */
  private async applyLateAttemptResult(task: OrchestrationTask, step: OrchestrationStep, attemptId: string, replyText: string): Promise<void> {
    const store = this.deps.orchestrationStore;
    const currentAttempt = store.getAttempt(attemptId);
    if (!currentAttempt) return;
    const currentStep = store.getStep(step.id);
    if (!['queued', 'running', 'timed_out'].includes(currentAttempt.status)
        || !currentStep || currentStep.activeAttemptId !== attemptId || !['queued', 'running'].includes(currentStep.status)) {
      this.archiveLateReply(task, currentAttempt, replyText);
      return;
    }
    if (isNonAnswerAssistantReply(replyText ?? '')) {
      // 清单 #10 P-A (late-completion path): same activity-aware judgment as
      // executeAttempt — a late session that worked but ended empty fails with
      // the WITH_ACTIVITY summary instead of an opaque WORKER_EMPTY_HANDOFF.
      const worker = this.deps.getMetabotById(currentAttempt.workerMetabotId);
      const error = worker
        ? await this.buildEmptyHandoffError(currentAttempt, worker)
        : WORKER_EMPTY_HANDOFF;
      this.settleTimedOutAttempt(attemptId, error);
      return;
    }
    const worker = this.deps.getMetabotById(currentAttempt.workerMetabotId);
    if (!worker) {
      this.settleTimedOutAttempt(attemptId, 'WORKER_NOT_FOUND_OR_NOT_SPECIALIST');
      return;
    }
    this.settleWorkerHandoff(task, step, currentAttempt, worker, replyText);
  }

  /**
   * Late-termination / recovery-expiry settlement: the session ended without a
   * usable result (errored, stopped, or silent for the whole recovery window).
   * Only now is the attempt marked failed — matching "only mark failed when the
   * session truly produced no output".
   */
  private settleTimedOutAttempt(attemptId: string, error: string): void {
    const store = this.deps.orchestrationStore;
    const currentAttempt = store.getAttempt(attemptId);
    if (!currentAttempt || !['queued', 'running', 'timed_out'].includes(currentAttempt.status)) return;
    store.updateAttempt(attemptId, 'failed', { error });
    const currentStep = store.getStep(currentAttempt.stepId);
    if (currentStep && ['queued', 'running'].includes(currentStep.status) && currentStep.activeAttemptId === attemptId) {
      store.updateStepStatus(currentStep.id, 'failed');
    }
    const currentTask = store.getTaskForStep(currentAttempt.stepId);
    if (currentTask?.longtermSubtaskId) {
      try {
        this.deps.longTermTaskStore?.()?.releaseSubtaskLease(currentTask.longtermSubtaskId, attemptId);
      } catch { /* ignore */ }
    }
    if (currentTask && currentTask.status === 'running') {
      store.updateTaskStatus(currentTask.id, 'failed');
    }
    // Round-4 r6: late-failure terminal state → notify the Twin with the reason.
    if (currentTask) {
      this.notifyTwinTerminalState(
        currentTask,
        store.getAttempt(attemptId) ?? currentAttempt,
        this.workerNameOf(currentAttempt.workerMetabotId),
        'failed',
        error,
      );
    }
  }

  /**
   * Long-term delegation anchor (hard gate): when the source session is bound
   * to a long-term sub-project and the objective lacks the anchor marker,
   * prepend a freshly built anchor block. The exec skill asks the Twin to
   * include it; this service guarantees the worker always receives it.
   */
  private withLongTermAnchor(
    sourceSessionId: string,
    objective: string,
    explicitContext?: { taskId: string; subtaskId: string } | null,
  ): string {
    if (objective.includes(LONGTERM_ANCHOR_MARKER)) return objective;
    const store = this.deps.longTermTaskStore?.();
    if (!store) return objective;
    if (explicitContext) {
      const detail = store.getTask(explicitContext.taskId);
      const sub = detail?.subtasks.find((item) => item.id === explicitContext.subtaskId) ?? null;
      if (detail && sub) {
        return `${buildDelegationAnchorBlock(detail, sub, getPersistedAppLanguage())}\n\n${objective}`;
      }
    }
    const hit = store.findBySessionId(sourceSessionId);
    if (!hit?.subtask) return objective;
    const detail = store.getTask(hit.task.id);
    if (!detail) return objective;
    return `${buildDelegationAnchorBlock(detail, hit.subtask, getPersistedAppLanguage())}\n\n${objective}`;
  }

  delegateLocalWorker(sourceSessionId: string, input: DelegateLocalWorkerInput): Promise<DelegateLocalWorkerResult> {
    return this.dispatchLocalWorker(sourceSessionId, input, 'delegate');
  }

  private async dispatchLocalWorker(
    sourceSessionId: string,
    input: DelegateLocalWorkerInput,
    mode: 'delegate' | 'reassign',
  ): Promise<DelegateLocalWorkerResult> {
    const { twin, ownerGlobalMetaId } = authorizeTwinSession(sourceSessionId, this.deps.directory);
    const workerMetabotId = Math.trunc(Number(input.workerMetabotId));
    const worker = this.deps.getMetabotById(workerMetabotId);
    if (!worker || worker.metabot_type !== 'worker') {
      throw new Error('WORKER_NOT_FOUND_OR_NOT_SPECIALIST');
    }
    if (!worker.enabled) throw new Error('WORKER_DISABLED');
    const objective = String(input.objective ?? '').trim();
    if (!objective) throw new Error('WORKER_OBJECTIVE_REQUIRED');

    // Resolve Managed Task Tree linkage:
    //  1) explicit longtermTaskId + longtermSubtaskId passed by the Twin;
    //  2) bound session lookup (findBySessionId);
    //  3) Studio zero-orphan auto-ledgering: an unlinked delegation from a
    //     Studio owner session automatically creates a lightweight 'quick' task
    //     card so 100% of Studio deliverables appear on the Managed Task Tree.
    // Auto-coerce Managed Task Tree ids (`ltt_...` / `lts_...`) if the model
    // accidentally passed them in `taskId` / `stepId` instead of
    // `longtermTaskId` / `longtermSubtaskId` (prevents wasted retry turns).
    const rawTaskId = String(input.taskId ?? '').trim();
    const rawStepId = String(input.stepId ?? '').trim();
    const coercedLongtermSubtaskId = String(input.longtermSubtaskId ?? '').trim()
      || (rawStepId.startsWith('lts_') ? rawStepId : '');
    const effectiveOrchTaskId = rawTaskId && !rawTaskId.startsWith('ltt_') ? rawTaskId : null;
    const effectiveOrchStepId = rawStepId && !rawStepId.startsWith('lts_') ? rawStepId : null;
    const localRevision = input.reviseAcceptedRevision === undefined ? undefined : {
      version: input.reviseAcceptedRevision, caller: { sessionId:sourceSessionId, metabotId:twin.id },
    };
    if (localRevision && (mode !== 'delegate' || !input.longtermTaskId?.trim() || !input.longtermSubtaskId?.trim()
        || effectiveOrchTaskId || effectiveOrchStepId || input.parentTaskId || !this.deps.longTermTaskStore?.())) {
      throw new Error('LOCAL_REVISION_REQUIRES_ORIGINAL_TASK_AND_SUBTASK');
    }

    const requestedIdempotencyKey = String(input.idempotencyKey ?? '').trim();
    if (requestedIdempotencyKey) {
      const existingAttempt = this.deps.orchestrationStore.getAttemptByIdempotencyKey(requestedIdempotencyKey);
      if (existingAttempt) {
        const existingStep = this.deps.orchestrationStore.getStep(existingAttempt.stepId);
        const existingTask = existingStep ? this.deps.orchestrationStore.getTask(existingStep.taskId) : null;
        if (!existingStep || !existingTask) throw new Error('ORCHESTRATION_EVIDENCE_CORRUPT');
        if (existingTask.twinMetabotId !== twin.id || existingTask.ownerGlobalMetaId.toLowerCase() !== ownerGlobalMetaId.toLowerCase()) {
          throw new Error('ORCHESTRATION_TASK_OWNER_MISMATCH');
        }
        if (existingAttempt.workerMetabotId !== workerMetabotId) {
          throw new Error('ORCHESTRATION_ATTEMPT_ASSIGNEE_MISMATCH');
        }
        if ((effectiveOrchTaskId && existingTask.id !== effectiveOrchTaskId)
          || (effectiveOrchStepId && existingStep.id !== effectiveOrchStepId)
          || (localRevision && (existingTask.longtermTaskId !== input.longtermTaskId || existingTask.longtermSubtaskId !== input.longtermSubtaskId))) {
          throw new Error('ORCHESTRATION_IDEMPOTENCY_TARGET_MISMATCH');
        }
        const previousResult = existingAttempt.result && typeof existingAttempt.result === 'object'
          ? (existingAttempt.result as { replyText?: unknown }).replyText
          : null;
        return {
          task: existingTask,
          step: existingStep,
          attempt: existingAttempt,
          replyText: typeof previousResult === 'string' ? previousResult : null,
          reused: true,
        };
      }
    }

    // Validate references before Studio creates a quick card or supersedes a live worker.
    const ltStore = this.deps.longTermTaskStore?.();
    const coercedLongtermTaskId = String(input.longtermTaskId ?? '').trim()
      || (rawTaskId.startsWith('ltt_') ? rawTaskId : '')
      || (coercedLongtermSubtaskId ? ltStore?.getSubtask(coercedLongtermSubtaskId)?.taskId : null);
    if (ltStore && coercedLongtermSubtaskId && !coercedLongtermTaskId) {
      throw new Error('ORCHESTRATION_TASK_BINDING_UNAVAILABLE');
    }
    let task = effectiveOrchTaskId ? this.deps.orchestrationStore.getTask(effectiveOrchTaskId) : null;
    if (effectiveOrchTaskId && !task) throw new Error('ORCHESTRATION_TASK_NOT_FOUND');
    if (task && (task.twinMetabotId !== twin.id || task.ownerGlobalMetaId.toLowerCase() !== ownerGlobalMetaId.toLowerCase())) {
      throw new Error('ORCHESTRATION_TASK_OWNER_MISMATCH');
    }
    let step = effectiveOrchStepId ? this.deps.orchestrationStore.getStep(effectiveOrchStepId) : null;
    if (effectiveOrchStepId && (!step || step.taskId !== task?.id)) throw new Error('ORCHESTRATION_STEP_NOT_FOUND');
    if (step && mode !== 'reassign' && step.assigneeMetabotId !== worker.id) {
      throw new Error('ORCHESTRATION_STEP_ASSIGNEE_MISMATCH');
    }
    if (task && ((coercedLongtermTaskId && coercedLongtermTaskId !== task.longtermTaskId)
      || (coercedLongtermSubtaskId && coercedLongtermSubtaskId !== task.longtermSubtaskId))) {
      throw new Error('ORCHESTRATION_TASK_BINDING_MISMATCH');
    }
    if (task?.status === 'cancelled' || task?.status === 'completed') {
      throw new Error('ORCHESTRATION_TASK_CLOSED');
    }

    let longtermContext: { taskId: string; subtaskId: string; reportSessionId: string } | null = null;
    const isStudioSession = Boolean(this.deps.isStudioSourceSession?.(sourceSessionId));
    if (ltStore) {
      // Reassignments reference the orchestration step only. Keep its original
      // managed task binding so the replacement claims the correct lease.
      const explicitTaskId = coercedLongtermTaskId || task?.longtermTaskId;
      const explicitSubtaskId = coercedLongtermSubtaskId
        || (task?.longtermTaskId === explicitTaskId ? task?.longtermSubtaskId : null);
      if (explicitTaskId) {
        const detail = ltStore.getTask(explicitTaskId);
        const sub = detail && detail.stage !== 'done' && detail.stage !== 'cancelled'
          ? (explicitSubtaskId
              ? detail.subtasks.find((item) => item.id === explicitSubtaskId)
              : detail.subtasks.find((item) => item.id === detail.currentSubtaskId) ?? detail.subtasks[0])
          : null;
        if (!sub) throw new Error(localRevision ? 'LOCAL_REVISION_STALE_OR_OUT_OF_SCOPE' : 'ORCHESTRATION_TASK_BINDING_UNAVAILABLE');
        if (detail && sub) {
          // Guard 1 (Studio separate-Worker quick card protection): if the Twin
          // accidentally passed a 1-subtask `quick` card onto an unrelated
          // second Worker while the first Worker holds that quick card (e.g.
          // Eleven cover art passed `ltt_edb45cf8` belonging to 阿码), do NOT
          // hijack the other Worker's quick card — fall through so Studio
          // creates an independent parallel task card for this Worker.
          const activeLeaseAttempt = sub.leaseAttemptId
            ? this.deps.orchestrationStore.getAttempt(sub.leaseAttemptId)
            : null;
          const activeLeaseRunning = Boolean(
            activeLeaseAttempt && ['queued', 'running', 'timed_out'].includes(activeLeaseAttempt.status),
          );
          const hijackingOtherWorkersQuickCard = Boolean(
            isStudioSession
            && detail.taskKind === 'quick'
            && detail.subtasks.length === 1
            && !explicitSubtaskId
            && sub.assigneeMetabotId != null
            && sub.assigneeMetabotId !== workerMetabotId
            && (activeLeaseRunning || sub.submission != null),
          );
          if (!hijackingOtherWorkersQuickCard) {
            longtermContext = {
              taskId: detail.id,
              subtaskId: sub.id,
              reportSessionId: detail.definitionSessionId ?? sourceSessionId,
            };
          }
        }
      }
      // In Studio mode, if re-dispatching the SAME Worker mid-flight (course
      // correction without `parallelSameWorker: true`), reuse that Worker's
      // active quick task card so we update it in place; otherwise, never glue
      // an independent parallel Studio delegation onto another Worker's quick
      // card or onto an already-finished (`done`) card!
      if (!longtermContext && isStudioSession && input.parallelSameWorker !== true && !effectiveOrchTaskId) {
        const priorAttempts = this.deps.orchestrationStore.listAttemptsForSourceSessions([sourceSessionId]) ?? [];
        for (const priorAttempt of priorAttempts) {
          if (priorAttempt.workerMetabotId !== workerMetabotId) continue;
          if (!['queued', 'running', 'timed_out'].includes(priorAttempt.status)) continue;
          const priorTask = this.deps.orchestrationStore.getTaskForStep(priorAttempt.stepId);
          if (!priorTask || !['planning', 'running'].includes(priorTask.status) || !priorTask.longtermTaskId) continue;
          const priorLt = ltStore.getTask(priorTask.longtermTaskId);
          const priorSub = priorLt && priorLt.stage === 'active' && priorLt.taskKind === 'quick'
            ? (priorLt.subtasks.find((s) => s.id === priorTask.longtermSubtaskId) ?? priorLt.subtasks[0])
            : null;
          if (priorLt && priorSub) {
            longtermContext = {
              taskId: priorLt.id,
              subtaskId: priorSub.id,
              reportSessionId: priorLt.definitionSessionId ?? sourceSessionId,
            };
            break;
          }
        }
      }
      if (!longtermContext && !task) {
        const hit = ltStore.findBySessionId(sourceSessionId);
        if (hit?.subtask) {
          const detail = ltStore.getTask(hit.task.id);
          // In Studio single-conversation mode, multiple unrelated tasks share
          // the same Studio session; only bind onto a project card when the
          // Twin explicitly passes `longtermTaskId` (never via implicit session
          // or last-focused-briefing fallback, which swallowed parallel Studio
          // work orders into whichever project card popped last).
          const reusableInSession = Boolean(
            detail
            && detail.stage !== 'done'
            && detail.stage !== 'cancelled'
            && !isStudioSession,
          );
          if (detail && reusableInSession) {
            longtermContext = {
              taskId: hit.task.id,
              subtaskId: hit.subtask.id,
              reportSessionId: detail.definitionSessionId ?? sourceSessionId,
            };
          }
        }
      }
      if (!longtermContext && isStudioSession && !task) {
        const quickTitle = String(input.taskIntent ?? objective).split('\n')[0].trim().slice(0, 80) || objective.slice(0, 80);
        const originMessageId =
          (this.deps.coworkStore as unknown as { getLatestHumanMessageId?: (sid: string) => string | null })
            .getLatestHumanMessageId?.(sourceSessionId) ?? null;

        // Infer parentTaskId when this Studio delegation is a rework, companion
        // asset, or follow-up spawned while reviewing/advancing an existing task:
        //  1) explicit `input.parentTaskId`;
        //  2) task whose decision/acceptance was JUST resolved in this session;
        //  3) focused open task sharing domain keywords + rework/companion cues.
        const recentRulingTask = this.deps.getRecentDecisionTaskForSession?.(sourceSessionId) ?? null;
        const inferParentTaskId = (): string | null => {
          const explicitParent = String(input.parentTaskId ?? '').trim();
          if (explicitParent) {
            return ltStore.resolveRootParentTaskId(explicitParent);
          }
          if (recentRulingTask) {
            return ltStore.resolveRootParentTaskId(recentRulingTask);
          }
          const focusedId = this.deps.getFocusedTaskForSession?.(sourceSessionId) ?? null;
          if (!focusedId) return null;
          const focusedTask = ltStore.getTask(focusedId);
          if (!focusedTask || focusedTask.stage === 'done' || focusedTask.stage === 'cancelled') return null;
          const combined = `${quickTitle} ${objective}`;
          const isReworkOrCompanion = /退回|改写|重写|返工|补写|补充|配套|配图|插画|v2|v3|revision|rework|illustration/i.test(combined);
          if (!isReworkOrCompanion) return null;
          const parentWords = (focusedTask.title.match(/[\u4e00-\u9fa5]{2,}|[a-z0-9]{3,}/gi) ?? [])
            .map((w) => w.toLowerCase());
          const lowerCombined = combined.toLowerCase();
          const hasSharedTopic = parentWords.some((w) => lowerCombined.includes(w));
          return hasSharedTopic ? ltStore.resolveRootParentTaskId(focusedTask.id) : null;
        };

        const resolvedParentId = inferParentTaskId();
        const quickCreated = ltStore.createQuickTask(
          {
            title: quickTitle,
            goal: String(input.taskIntent ?? objective).trim(),
            acceptanceCriteria: (input.acceptanceCriteria ?? []).map((item) => String(item)),
            preferredChannel: 'delegate_bot',
            assigneeMetabotId: worker.id,
            parentTaskId: resolvedParentId,
            definitionSessionId: sourceSessionId,
            originSessionId: sourceSessionId,
            originMessageId,
            originChannel: 'studio',
          },
          'twin',
        );
        if (!quickCreated.ok) throw new Error(quickCreated.error || 'ORCHESTRATION_TASK_BINDING_UNAVAILABLE');
        if (quickCreated.value && quickCreated.value.subtasks[0]) {
          if (resolvedParentId) {
            ltStore.supersedeCompletedWorkerSiblingChildren({
              parentTaskId: resolvedParentId,
              newChildTaskId: quickCreated.value.id,
              reviewedChildId: input.parentTaskId?.trim() || recentRulingTask,
              workerMetabotId: worker.id,
              hasActiveAttemptForTask: (sibTaskId) => {
                const sibSubId = ltStore.getTask(sibTaskId)?.subtasks[0]?.id;
                if (!sibSubId) return false;
                const orchTasks = this.deps.orchestrationStore.listTasksForLongTermSubtask(sibTaskId, sibSubId);
                return orchTasks.some((ot) => ['planning', 'running'].includes(ot.status));
              },
            });
          }
          longtermContext = {
            taskId: quickCreated.value.id,
            subtaskId: quickCreated.value.subtasks[0].id,
            reportSessionId: sourceSessionId,
          };
        }
      }
    }

    const courseCorrection = isStudioSession && input.parallelSameWorker !== true && !effectiveOrchTaskId;
    const store = this.deps.orchestrationStore;
    const supersededTaskIds = new Set<string>();
    let revisionCriteria: string[] | undefined;
    const replaces = (attempt: OrchestrationAttempt) =>
      mode === 'reassign' && attempt.id === step?.activeAttemptId && attempt.stepId === step.id;
    // Resolve all explicit, inherited and session-bound targets before changing
    // the old run. Keep validation, cancellation and the new claim synchronous.
    if (!longtermContext && step && store.listAttempts(step.id).some(attempt =>
      ['queued', 'running', 'timed_out'].includes(attempt.status) && !replaces(attempt))) {
      throw new Error('ORCHESTRATION_STEP_ALREADY_RUNNING: Use a separate step for parallel work or twin_task_reassign to replace the Worker.');
    }
    if (ltStore && longtermContext) {
      const { taskId, subtaskId } = longtermContext;
      const sub = ltStore.getSubtask(subtaskId);
      if (!sub || sub.taskId !== taskId || (!localRevision && sub.status === 'accepted') || sub.status === 'skipped') {
        throw new Error('ORCHESTRATION_TASK_BINDING_UNAVAILABLE');
      }
      // Reject before creating an orchestration task, cancelling another run
      // or claiming a lease. This also covers implicit supervision bindings.
      if (ltStore.isReservedLocalFinal(sub)) {
        const detail = ltStore.getTask(taskId);
        const candidates = detail ? ltStore.localRevisionInputs(detail,worker.id) : [];
        throw new Error('LOCAL_FINAL_NOT_WORKER: the last step is reserved for Twin HTML. '
          + (candidates.length ? 'To revise an accepted input call local_worker_delegate with the matching original binding below, a corrective objective and acceptanceCriteria. No parentTaskId. ' + JSON.stringify(candidates)
            : 'For work under review use twin_task_reassign on the original step. Never create an extra task.'));
      }
      if (localRevision && !ltStore.canReviseLocalInput(sub,worker.id,localRevision.version,localRevision.caller)) {
        throw new Error('LOCAL_REVISION_STALE_OR_OUT_OF_SCOPE');
      }
      if (localRevision || (sub.submission && ltStore.getTask(taskId)?.finalAcceptance === 'twin_local')) {
        // Persist the correction on the same assignment as the new lease.
        // A short replacement brief cannot silently drop an earlier check.
        const additional = (input.acceptanceCriteria ?? []).filter((value): value is string =>
          typeof value === 'string' && Boolean(value.trim())).map(value => value.trim());
        revisionCriteria = [...new Set([...sub.acceptanceCriteria, ...additional])];
        input = { ...input, acceptanceCriteria: [...new Set([...revisionCriteria, ...(step?.acceptanceCriteria ?? [])])] };
      }
      // Accepting or rejecting an outstanding proposal clears its lease. Even
      // an explicit retry must wait until the owner returns the work.
      if (sub.status === 'waiting_owner'
        && ltStore.getLatestSubtaskEventOfKinds(taskId, subtaskId, ['proposed', 'waiting'])?.kind === 'proposed') {
        throw new Error(`SUBTASK_AWAITING_REVIEW: Subtask ${sub.id} is awaiting owner approval. Wait for a decision before retrying. For parallel work, create a separate subtask with longterm_subtask_add.`);
      }
      const guidance = `Call task_get("${taskId}") to inspect the current work. `
        + 'For parallel work, use longterm_subtask_add to create a separate subtask and pass its longtermSubtaskId. '
        + 'To replace a Worker, use twin_task_reassign on the original step.';
      // A Worker can self-submit (releasing its lease) before its turn ends.
      // Inspect the live attempts too, including recoverable timeouts.
      const live = store.listLiveAttemptsForLongTermSubtask(taskId, subtaskId);
      for (const attempt of live) {
        if (replaces(attempt)) continue;
        const owner = store.getTaskForStep(attempt.stepId);
        if (courseCorrection && owner?.sourceSessionId === sourceSessionId
          && attempt.workerMetabotId === workerMetabotId && ['planning', 'running'].includes(owner.status)) {
          supersededTaskIds.add(owner.id);
          continue;
        }
        throw new Error(
          `SUBTASK_ALREADY_LEASED: Subtask "${sub.title}" (${sub.id}) is in use by attempt ${attempt.id} (Worker #${attempt.workerMetabotId}). ${guidance}`,
        );
      }
      // Assignment and rejection both reopen the subtask while preserving the
      // old submission as evidence. A new dispatch must not erase pending work.
      if (!localRevision && sub.submission?.outcome === 'ready_for_review'
        && ltStore.getLatestSubtaskEventOfKinds(taskId, subtaskId, ['submitted', 'assigned', 'rejected'])?.kind === 'submitted') {
        const previous = step?.activeAttemptId ? store.getAttempt(step.activeAttemptId) : null;
        if (!previous || previous.workerSessionId !== sub.submission.workerSessionId
          || previous.workerMetabotId !== sub.submission.workerMetabotId) {
          throw new Error(`SUBTASK_AWAITING_REVIEW: Subtask "${sub.title}" (${sub.id}) has a result awaiting review. ${guidance}`);
        }
      }
      // Recovery after a host restart can leave a failed attempt's lease.
      if (sub.leaseAttemptId && !live.some(attempt => attempt.id === sub.leaseAttemptId)) {
        const lease = store.getAttempt(sub.leaseAttemptId);
        if (!lease || !['completed', 'failed', 'cancelled'].includes(lease.status)) {
          throw new Error(`SUBTASK_ALREADY_LEASED: Subtask ${sub.id} holds an unresolved lease ${sub.leaseAttemptId}. ${guidance}`);
        }
        ltStore.releaseSubtaskLease(subtaskId, lease.id);
      }
    } else if (courseCorrection) {
      // Studio can also run without the managed task store.
      for (const priorAttempt of store.listAttemptsForSourceSessions([sourceSessionId])) {
        if (priorAttempt.workerMetabotId !== workerMetabotId) continue;
        if (!['queued', 'running', 'timed_out'].includes(priorAttempt.status)) continue;
        const priorTask = store.getTaskForStep(priorAttempt.stepId);
        if (!priorTask || !['planning', 'running'].includes(priorTask.status)) continue;
        if (priorTask.longtermSubtaskId) continue;
        supersededTaskIds.add(priorTask.id);
      }
    }
    for (const priorTaskId of supersededTaskIds) {
      this.cancelTask(sourceSessionId, priorTaskId);
      console.log(`[TwinOrchestration] Auto-superseded in-flight task ${priorTaskId} for Worker #${workerMetabotId} on updated Studio instruction`);
    }

    const delegatedObjective = this.withLongTermAnchor(
      sourceSessionId,
      objective,
      longtermContext ? { taskId: longtermContext.taskId, subtaskId: longtermContext.subtaskId } : null,
    );

    if (mode === 'reassign' && step) {
      const activeAttempt = step.activeAttemptId ? store.getAttempt(step.activeAttemptId) : null;
      if (activeAttempt && ['queued', 'running', 'timed_out'].includes(activeAttempt.status)) {
        // stopSession emits 'stopped' synchronously, including for a timed-out
        // turn. Fence the old callbacks before stopping it or moving the lease.
        store.updateAttempt(activeAttempt.id, 'cancelled', { error: 'REASSIGNED_TO_ANOTHER_WORKER' });
        const sessionId = activeAttempt.workerSessionId?.trim();
        if (sessionId && (this.deps.coworkRunner.isSessionActive?.(sessionId)
          || this.deps.coworkStore.getSession?.(sessionId)?.status === 'running')) {
          this.deps.coworkRunner.stopSession(sessionId, {
            finalStatus: 'stopped',
            reason: 'orchestration step reassigned by Twin',
          });
        }
        if (longtermContext) ltStore?.releaseSubtaskLease(longtermContext.subtaskId, activeAttempt.id);
      }
      if (step.status !== 'ready' && step.status !== 'waiting_input') {
        store.updateStepStatus(step.id, 'ready', { activeAttemptId: null });
      }
      step = store.updateStepAssignee(step.id, worker.id);
    }

    if (!task) {
      task = this.deps.orchestrationStore.createTask({
        ownerIntent: String(input.taskIntent ?? objective).trim(),
        enrichedGoal: String(input.taskIntent ?? objective).trim(),
        acceptanceCriteria: input.acceptanceCriteria ?? [],
        sourceSessionId,
        twinMetabotId: twin.id,
        ownerGlobalMetaId,
        // v1.5 (owner ruling 「谁发起，谁验收」): a card the Twin delegated
        // itself is Twin-closable — it never lands in the owner's pending
        // closure queue. Every other createTask path omits origin ('owner').
        origin: 'twin_delegate',
        // 方案 A: wire the long-term task linkage into the orchestration ledger.
        longtermTaskId: longtermContext?.taskId ?? null,
        longtermSubtaskId: longtermContext?.subtaskId ?? null,
        longtermReportSessionId: longtermContext?.reportSessionId ?? null,
      });
    }

    if (!step) {
      const existingSteps = this.deps.orchestrationStore.listSteps(task.id);
      step = this.deps.orchestrationStore.createStep({
        taskId: task.id,
        ordinal: existingSteps.length + 1,
        title: worker.name,
        objective: delegatedObjective,
        acceptanceCriteria: input.acceptanceCriteria ?? [],
        assigneeMetabotId: worker.id,
        permissionScope: input.permissionScope ?? { workspace: 'read_write', network: 'read_only' },
        status: 'ready',
      });
    }

    const idempotencyKey = requestedIdempotencyKey || `${task.id}:${step.id}:${worker.id}:${Date.now()}`;

    if (task.status === 'planning' || task.status === 'review' || task.status === 'failed') {
      task = this.deps.orchestrationStore.updateTaskStatus(task.id, 'running');
    }
    if (step.status === 'failed' || step.status === 'completed') {
      step = this.deps.orchestrationStore.updateStepStatus(step.id, 'ready');
    }
    if (step.status === 'ready') {
      step = this.deps.orchestrationStore.updateStepStatus(step.id, 'queued');
    }
    const attempt = this.deps.orchestrationStore.createAttempt({
      stepId: step.id,
      idempotencyKey,
      workerMetabotId: worker.id,
      prompt: delegatedObjective,
    });
    if (ltStore && longtermContext) {
      const claimed = ltStore.claimSubtaskLease(
        longtermContext.subtaskId,
        {
          assigneeMetabotId: worker.id,
          attemptId: attempt.id,
          ...(localRevision ? { localRevision } : {}),
          revisionCriteria,
        },
        'twin',
      );
      if (!claimed.ok) throw new Error(`SUBTASK_LEASE_FAILED: ${claimed.error}`);
      ltStore.linkSession(longtermContext.taskId, sourceSessionId, {
        subtaskId: longtermContext.subtaskId,
        role: isStudioSession ? 'origin' : 'discussion',
        ...(isStudioSession ? { channel: 'studio' as const } : {}),
      });
    }
    if (isStudioSession) {
      try {
        this.deps.onStudioWorkerDispatched?.(sourceSessionId, longtermContext?.taskId ?? null);
      } catch {
        // non-fatal presence update
      }
    }
    // 清单 #12: a retry supersedes this step's earlier failed attempt — mark
    // its worker session so the UI shows "already retried" instead of a bare
    // error that reads like an abandoned task.
    this.markSupersededAttemptSessions(step.id);
    void this.executeAttempt(task, step, attempt, worker, { ...input, objective: delegatedObjective });
    return {
      task: this.deps.orchestrationStore.getTask(task.id)!,
      step: this.deps.orchestrationStore.getStep(step.id)!,
      attempt: this.deps.orchestrationStore.getAttempt(attempt.id)!,
      replyText: null,
      reused: false,
    };
  }

  /**
   * 清单 #12: mark the cowork sessions of a step's superseded failed attempts
   * as 'error_retried' so the session list can distinguish "attempt failed,
   * already retried" from "task failed and nobody is handling it". Only
   * terminal 'failed' attempts with a worker session still in the plain
   * 'error' state are touched; sessions that later got revived (running/
   * completed) are left alone. Tolerant by design — store access problems are
   * logged and never break the delegation flow.
   */
  private markSupersededAttemptSessions(stepId: string): void {
    try {
      const store = this.deps.coworkStore as unknown as {
        getSession?: (sessionId: string) => { status?: string } | null;
        updateSession?: (sessionId: string, updates: { status: string }) => void;
      };
      for (const previous of this.deps.orchestrationStore.listAttempts(stepId)) {
        const workerSessionId = (previous.workerSessionId ?? '').trim();
        if (!workerSessionId || previous.status !== 'failed') continue;
        const session = store.getSession?.(workerSessionId);
        if (!session || session.status !== 'error') continue;
        store.updateSession?.(workerSessionId, { status: 'error_retried' });
        console.log(
          `[TwinOrchestration] Marked superseded attempt session ${workerSessionId} ` +
          `(attempt ${previous.id}) as error_retried`,
        );
      }
    } catch (error) {
      console.warn(
        `[TwinOrchestration] Superseded-attempt session marking failed: ` +
        `${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  getTaskStatus(sourceSessionId: string, taskId: string): TwinTaskStatusResult {
    const { twin, ownerGlobalMetaId } = authorizeTwinSession(sourceSessionId, this.deps.directory);
    const task = this.deps.orchestrationStore.getTask(taskId);
    if (!task) throw new Error('ORCHESTRATION_TASK_NOT_FOUND');
    if (task.twinMetabotId !== twin.id || task.ownerGlobalMetaId.toLowerCase() !== ownerGlobalMetaId.toLowerCase()) {
      throw new Error('ORCHESTRATION_TASK_OWNER_MISMATCH');
    }
    const steps = this.deps.orchestrationStore.listSteps(task.id).map((step) => ({
      ...step,
      attempts: this.deps.orchestrationStore.listAttempts(step.id),
      acceptances: this.deps.orchestrationStore.listStepAcceptances(step.id),
    }));
    return {
      task,
      attention: deriveOrchestrationAttention(task, steps),
      steps,
    };
  }

  /**
   * Twin-only acceptance of a delegated step. A new verdict writes one row
   * carrying { who, when, evidence[], note }: the step row (the Worker's
   * claim) and any earlier acceptance are left untouched — accepting does not
   * flip `acceptedResult.verified` or move the status.
   *
   * Every refusal happens before the store write and carries a code the tool
   * layer can return verbatim: non-Twin caller (TWIN_TOOL_FORBIDDEN via
   * authorizeTwinSession), unknown step/task, task owned by another Twin, and
   * missing/invalid evidence.
   */
  acceptStep(sourceSessionId: string, input: TwinStepAcceptanceInput): TwinStepAcceptanceResult {
    const { twin, ownerGlobalMetaId } = authorizeTwinSession(sourceSessionId, this.deps.directory);
    const stepId = String(input.stepId ?? '').trim();
    if (!stepId) throw new StepAcceptanceRefusal('ACCEPTANCE_STEP_REQUIRED', 'stepId is required.');
    const step = this.deps.orchestrationStore.getStep(stepId);
    if (!step) throw new StepAcceptanceRefusal('ACCEPTANCE_STEP_NOT_FOUND', `No orchestration step ${stepId}.`);
    const task = this.deps.orchestrationStore.getTask(step.taskId);
    if (!task) throw new StepAcceptanceRefusal('ACCEPTANCE_TASK_NOT_FOUND', `No orchestration task ${step.taskId} for step ${stepId}.`);
    if (task.twinMetabotId !== twin.id || task.ownerGlobalMetaId.toLowerCase() !== ownerGlobalMetaId.toLowerCase()) {
      throw new StepAcceptanceRefusal('ACCEPTANCE_TASK_OWNER_MISMATCH', 'Only the Twin that owns this task may accept its steps.');
    }
    const requestedTaskId = String(input.taskId ?? '').trim();
    if (requestedTaskId && requestedTaskId !== task.id) {
      throw new StepAcceptanceRefusal('ACCEPTANCE_TASK_MISMATCH', `Step ${stepId} belongs to task ${task.id}, not ${requestedTaskId}.`);
    }
    // Studio and its supervisor can finish reviewing the same handoff in
    // either order. A closed delegation cannot receive another attempt.
    // Replay the verdict without firing a second closure or chapter boundary.
    if (task.origin === 'twin_delegate' && task.status === 'completed'
        && step.status === 'completed' && input.recheck !== true) {
      normalizeAcceptanceEvidence(input.evidence);
      const acceptances = this.deps.orchestrationStore.listStepAcceptances(step.id);
      const acceptance = acceptances[acceptances.length - 1];
      if (acceptance) return { task, step, acceptance, acceptances, alreadyAccepted: true };
    }
    let next: TwinStepAcceptanceResult['next'];
    if (task.longtermSubtaskId) {
      const store = this.deps.longTermTaskStore?.();
      const linked = store?.getSubtask(task.longtermSubtaskId);
      const blocker = linked && reviewBlocker(linked);
      if (blocker) throw new StepAcceptanceRefusal('TWIN_REVIEW_REQUIRED', blocker);
      const review = linked?.submission?.twinVerification;
      if (linked?.status === 'in_progress' && linked.taskId === task.longtermTaskId
          && review?.passed && !review.invalidatedAt && review.requestMessageId) {
        const parent = store?.getTask(linked.taskId);
        if (parent?.stage === 'active' && parent.finalAcceptance === 'twin_local'
            && parent.originMessageId === review.requestMessageId && !store?.isReservedLocalFinal(linked)) {
          next = {
            tool: 'task_subtask_accept', subtaskId: linked.id,
            guidance: 'Only the delegation was accepted. If this input meets the original request, accept this parent subtask now. After all inputs are accepted, write and preview the final HTML anew before final acceptance.',
          };
        }
      }
    }
    const acceptance = this.deps.orchestrationStore.recordStepAcceptance({
      stepId: step.id,
      taskId: task.id,
      acceptedByMetabotId: twin.id,
      evidence: input.evidence,
      note: input.note ?? null,
    });
    // A step whose worker set humanAction/blocked/waiting_external landed in
    // 'waiting_input' (or 'failed'). Once the Twin explicitly accepts the step
    // with verified evidence, transition it to 'completed' so the parent
    // twin_delegate card can close instead of staying permanently stuck in
    // 'review'.
    if (step.status === 'waiting_input' || step.status === 'failed') {
      try {
        this.deps.orchestrationStore.updateStepStatus(step.id, 'completed', { activeAttemptId: null });
      } catch (error) {
        console.warn(
          `[TwinOrchestration] Step status transition to completed on acceptance failed (step ${step.id}): ` +
          `${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    // v1.5 completion (owner ruling 「谁发起，谁验收」): a Twin-delegated card
    // whose LAST step just got accepted is done — close it right here. The
    // design made these cards twin-closable (origin='twin_delegate', never
    // queued for the owner), but nothing ever performed the close, so every
    // delegation accumulated as a permanent 'review' row (543 review vs 124
    // completed in the 2026-11-09 store audit). The acceptance IS the
    // verdict; closing the card is bookkeeping. Best-effort and gated:
    // owner-origin cards keep their own closure ceremony.
    let taskAutoCompleted = false;
    try {
      taskAutoCompleted = this.maybeAutoCompleteDelegationTask(task.id);
    } catch (error) {
      console.warn(
        `[TwinOrchestration] Auto-complete after step acceptance failed (task ${task.id}): ` +
        `${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return {
      ...(next && taskAutoCompleted ? { next } : {}),
      task: this.deps.orchestrationStore.getTask(task.id)!,
      step: this.deps.orchestrationStore.getStep(step.id)!,
      acceptance,
      acceptances: this.deps.orchestrationStore.listStepAcceptances(step.id),
      ...(taskAutoCompleted ? { taskAutoCompleted: true } : {}),
    };
  }

  /**
   * Close a twin_delegate task for which every step is now completed AND
   * carries at least one acceptance row, transitioning review → completed
   * with a conclusion-free self-processed closure (conclusion-free closures
   * never enter the pending queue, so no extra processing pass is needed).
   * Returns whether the close happened.
   */
  private maybeAutoCompleteDelegationTask(taskId: string): boolean {
    const task = this.deps.orchestrationStore.getTask(taskId);
    if (!task) return false;
    if (task.origin !== 'twin_delegate') return false;
    if (task.status !== 'review') return false;
    const steps = this.deps.orchestrationStore.listSteps(taskId);
    if (steps.length === 0) return false;
    const allAccepted = steps.every((step) =>
      step.status === 'completed'
      && this.deps.orchestrationStore.listStepAcceptances(step.id).length > 0
    );
    if (!allAccepted) return false;
    this.deps.orchestrationStore.updateTaskStatus(taskId, 'completed');
    this.deps.orchestrationStore.recordClosure(taskId, {
      conclusion: null,
      by: 'twin',
      selfProcessed: { by: 'twin', hash: null },
    });
    console.log(
      `[TwinOrchestration] Task ${taskId} auto-completed: every step accepted by the Twin (谁发起，谁验收).`,
    );
    return true;
  }

  /**
   * Close lingering open 'review' twin_delegate orchestration cards linked to a
   * long-term subtask that has already been accepted or closed, provided no
   * worker attempt is currently active. Prevents stale 'review' orchestration
   * cards from keeping attention alive or re-parking a finished Studio task.
   */
  closeLinkedReviewDelegationsForSubtask(
    longtermTaskId: string,
    longtermSubtaskId: string,
    by: 'twin' | 'owner' = 'twin',
  ): number {
    const ltTaskId = String(longtermTaskId ?? '').trim();
    const ltSubtaskId = String(longtermSubtaskId ?? '').trim();
    if (!ltTaskId || !ltSubtaskId) return 0;
    const linkedTasks = this.deps.orchestrationStore.listTasksForLongTermSubtask(ltTaskId, ltSubtaskId);
    let closedCount = 0;
    for (const task of linkedTasks) {
      if (task.origin !== 'twin_delegate' || task.status !== 'review') continue;
      const steps = this.deps.orchestrationStore.listSteps(task.id);
      const hasLiveAttempt = steps.some((step) =>
        this.deps.orchestrationStore.listAttempts(step.id).some((attempt) =>
          ['queued', 'running', 'timed_out'].includes(attempt.status),
        ),
      );
      if (hasLiveAttempt) continue;
      for (const step of steps) {
        if (step.status === 'waiting_input' || step.status === 'failed') {
          try {
            this.deps.orchestrationStore.updateStepStatus(step.id, 'completed', { activeAttemptId: null });
          } catch {
            // Best-effort step convergence.
          }
        }
      }
      try {
        this.deps.orchestrationStore.updateTaskStatus(task.id, 'completed');
        this.deps.orchestrationStore.recordClosure(task.id, {
          conclusion: null,
          by,
          selfProcessed: { by: 'twin', hash: null },
        });
        closedCount += 1;
      } catch {
        // Best-effort task closure.
      }
    }
    return closedCount;
  }

  cancelTask(
    sourceSessionId: string,
    taskId: string,
    options?: { supersedeQuickCard?: boolean },
  ): OrchestrationTask {
    const status = this.getTaskStatus(sourceSessionId, taskId);
    // Capture the live worker sessions BEFORE the cascade flips their attempt
    // records to 'cancelled' — after the store write they are no longer
    // distinguishable from long-dead ones.
    const liveWorkerSessions = new Set(
      status.steps
        .flatMap((step) => step.attempts)
        .filter((attempt) => ['queued', 'running', 'timed_out'].includes(attempt.status))
        .map((attempt) => (attempt.workerSessionId ?? '').trim())
        .filter((sessionId) => sessionId.length > 0),
    );
    const cancelled = this.deps.orchestrationStore.cancelTaskCascade(status.task.id);
    if (status.task.longtermSubtaskId) {
      try {
        for (const attemptId of status.steps.flatMap((s) => s.attempts.map((a) => a.id))) {
          this.deps.longTermTaskStore?.()?.releaseSubtaskLease(status.task.longtermSubtaskId, attemptId);
        }
      } catch { /* ignore */ }
    }
    // Abandon-intent cancellations (the Twin's `twin_task_cancel` tool) used to
    // orphan the auto-generated quick task card: the orchestration task was
    // cancelled but its card stayed `active` with an `in_progress` subtask
    // forever (the 2026-12-10/12-11 Live Stage zombie cards). When the caller
    // explicitly opts in with `supersedeQuickCard`, finalize the card too.
    // Guardrails: quick cards only, non-terminal stages only, sole subtask not
    // accepted; already-terminal cards are skipped (the store refuses them, so
    // double-cancels stay idempotent and never fail the cancellation itself).
    // The mid-flight supersede loop deliberately does NOT pass this flag — it
    // cancels the old orchestration run of a card it then REUSES in place.
    if (options?.supersedeQuickCard === true && status.task.longtermTaskId) {
      const cardId = status.task.longtermTaskId;
      try {
        const ltStore = this.deps.longTermTaskStore?.();
        const card = ltStore?.getTask(cardId);
        const soleSubtask = card && card.subtasks.length === 1 ? card.subtasks[0] : null;
        // A superseded card is REUSED in place, so the run being cancelled here
        // may already be terminal while a newer run still owns the card. Only a
        // live run may close it, and only when no other live run references it.
        const liveTaskStatuses = ['planning', 'running', 'review'];
        const cancelledRunWasLive = liveTaskStatuses.includes(status.task.status);
        const otherLiveOwner = soleSubtask
          ? this.deps.orchestrationStore
            .listTasksForLongTermSubtask(cardId, soleSubtask.id)
            .some((task) => task.id !== status.task.id && liveTaskStatuses.includes(task.status))
          : false;
        if (
          ltStore
          && card
          && card.taskKind === 'quick'
          && cancelledRunWasLive
          && !otherLiveOwner
          && (card.stage === 'defining' || card.stage === 'active')
          && soleSubtask
          && soleSubtask.status !== 'accepted'
        ) {
          ltStore.cancelTask(cardId, 'twin', 'Twin 手动取消弃用编排任务，随单收口快卡');
          console.log(
            `[TwinOrchestration] Closed superseded quick card ${cardId} along with cancelled task ${status.task.id}`,
          );
        }
      } catch (error) {
        console.warn(
          `[TwinOrchestration] Failed to close quick card ${cardId} of cancelled task ${status.task.id}: ` +
          `${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    // Cancel the attempt records alone used to orphan the live worker
    // sessions: they kept streaming (or sat wedged on a pending permission)
    // while the UI showed them as 'running' forever. Stopping them here
    // aborts the in-flight turn, cancels pending approvals, and settles the
    // session in a deliberate terminal state.
    for (const workerSessionId of liveWorkerSessions) {
      try {
        const session = this.deps.coworkStore.getSession?.(workerSessionId);
        if (!session || session.status !== 'running') continue;
        this.deps.coworkRunner.stopSession(workerSessionId, {
          finalStatus: 'stopped',
          reason: 'orchestration task cancelled by Twin',
        });
        console.log(
          `[TwinOrchestration] Stopped live worker session ${workerSessionId} of cancelled task ${status.task.id}`,
        );
      } catch (error) {
        console.warn(
          `[TwinOrchestration] Failed to stop worker session ${workerSessionId} of cancelled task ${status.task.id}: ` +
          `${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    return cancelled;
  }

  async reassignLocalWorker(sourceSessionId: string, input: {
    stepId: string;
    workerMetabotId: number;
    objective?: string;
    acceptanceCriteria?: unknown[];
    context?: string | null;
    permissionScope?: Record<string, unknown>;
    idempotencyKey?: string | null;
  }): Promise<DelegateLocalWorkerResult> {
    const status = this.getTaskStatus(sourceSessionId, this.deps.orchestrationStore.getTaskForStep(input.stepId)?.id ?? '');
    const step = status.steps.find((candidate) => candidate.id === input.stepId);
    if (!step) throw new Error('ORCHESTRATION_STEP_NOT_FOUND');
    return this.dispatchLocalWorker(sourceSessionId, {
      workerMetabotId: input.workerMetabotId,
      objective: input.objective?.trim() || step.objective,
      acceptanceCriteria: input.acceptanceCriteria ?? step.acceptanceCriteria,
      context: input.context,
      permissionScope: input.permissionScope ?? (step.permissionScope as Record<string, unknown>),
      taskId: step.taskId,
      stepId: step.id,
      idempotencyKey: input.idempotencyKey,
    }, 'reassign');
  }
}
