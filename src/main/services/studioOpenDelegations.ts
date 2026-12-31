/**
 * Open cross-session delegations for one Studio session, derived from the
 * orchestration store. Pure module: every store/session lookup arrives through
 * `deps` so main.ts and tests can inject the real implementations.
 *
 * "Open" means the attempt is still queued or running — including the real
 * case where the attempt watchdog timed out but the worker session itself is
 * still running (the worker keeps working after its attempt row went stale).
 */
import { isWorkerWrappingUp } from './workerWrapUp';
import { type StudioReviewStage, withoutAssigneePrefix } from '../../shared/studioHandoff';

export type StudioOpenDelegationAttempt = {
  id: string;
  stepId: string;
  workerMetabotId: number;
  workerSessionId: string | null;
  status: string;
  queuedAt: string;
  startedAt: string | null;
};

export type StudioOpenDelegationStep = {
  id: string;
  title: string;
};

export type StudioOpenDelegationTask = {
  status: string;
  ownerIntent: string;
  longtermTaskId?: string | null;
  longtermSubtaskId?: string | null;
};

export type StudioOpenDelegationSession = {
  status?: string;
};

export type StudioOpenDelegationMetabot = {
  name?: string | null;
  avatar?: string | null;
  avatar_fallback?: string | null;
};

export type StudioOpenDelegationsDeps = {
  listAttemptsForSourceSessions(sessionIds: string[]): StudioOpenDelegationAttempt[];
  getStep(stepId: string): StudioOpenDelegationStep | null;
  getTaskForStep(stepId: string): StudioOpenDelegationTask | null;
  getSubtask?(id: string): { taskId: string; title: string; assigneeMetabotId?: number | null } | null;
  getSession(sessionId: string): StudioOpenDelegationSession | null;
  getMetabotById(metabotId: number): StudioOpenDelegationMetabot | null;
  resolveAvatar?(avatar: unknown): string | undefined;
};

export type StudioOpenDelegation = {
  attemptId: string;
  workerMetabotId: number;
  workerName?: string;
  workerAvatar?: string;
  workerAvatarRef?: string;
  workerSessionId?: string;
  title: string;
  workerStatus?: 'wrapping_up' | 'recovering';
  /** Optional stage phase ('worker_running' default; 'back_office_verifying' during Twin supervision). */
  phase?: 'worker_queued' | 'worker_running' | 'back_office_verifying';
  reviewStage?: StudioReviewStage;
  /** Epoch ms; `startedAt` when known, otherwise `queuedAt`. */
  startedAt: number;
};

// Read presentation from the actual attempt. Time since dispatch tells us
// neither whether a queue has drained nor when a Worker started executing.
export function studioWorkerDirection(entry: Pick<StudioOpenDelegation, 'phase' | 'reviewStage'>): 'dispatch' | 'working' | 'verifying' | StudioReviewStage {
  if (entry.phase === 'back_office_verifying') return entry.reviewStage ?? 'verifying';
  return entry.phase === 'worker_queued' ? 'dispatch' : 'working';
}

export function studioReviewStage(
  attempt: { status: string; error?: string | null } | null,
  task?: { stage: string; finalAcceptance?: string; subtasks: { status: string; assigneeMetabotId?: number | null }[] } | null,
): StudioReviewStage | undefined {
  // A private review can continue after it has retried and signed off all inputs.
  if (task?.stage === 'active' && task.finalAcceptance === 'twin_local' && task.subtasks.length > 1) {
    const pending = task.subtasks.filter(s => s.status !== 'accepted');
    if (pending.length === 1 && pending[0].status === 'in_progress' && !pending[0].assigneeMetabotId) {
      return 'consolidating';
    }
  }
  if (attempt?.status !== 'failed') return undefined;
  const error = attempt.error ?? '';
  return error === 'WORKER_SESSION_STOPPED: app shutdown' || /^RECOVERED_AFTER_RESTART\b/.test(error) ? 'resuming' : 'investigating';
}

export function studioAssignmentTitle(
  deps: Pick<StudioOpenDelegationsDeps, 'getSubtask'>,
  task: StudioOpenDelegationTask | null,
  workerId: number, name?: string, fallback?: string,
): string {
  if (task?.longtermTaskId && task.longtermSubtaskId) {
    const sub = deps.getSubtask?.(task.longtermSubtaskId);
    if (sub && sub.taskId === task.longtermTaskId && (!sub.assigneeMetabotId || sub.assigneeMetabotId === workerId)) {
      const title = clipTitle(withoutAssigneePrefix(sub.title, name));
      if (title) return title;
    }
  }
  return clipTitle(task?.ownerIntent) || clipTitle(fallback);
}

const OPEN_ATTEMPT_STATUSES = new Set(['queued', 'running']);
const TERMINAL_TASK_STATUSES = new Set(['completed', 'failed', 'cancelled']);
const MAX_ATTEMPT_AGE_MS = 24 * 60 * 60 * 1000;
const SAFE_AVATAR_PATTERN = /^(?:data:image\/|https?:\/\/)/i;

const firstLine = (value: string | null | undefined, max: number): string => {
  const line = String(value ?? '').split('\n', 1)[0].replace(/\s+/g, ' ').trim();
  return line.length > max ? `${line.slice(0, Math.max(0, max - 1))}…` : line;
};

const clipTitle = (value: string | null | undefined): string => firstLine(value, 40);

export type StudioOpenDelegationsOptions = {
  /**
   * Projection-gate mode (2026-11-12 owner ruling): count ONLY attempts whose
   * own status is queued/running. The timed_out-with-running-worker-session
   * heuristic stays OFF here — twinOrchestrationService marks the attempt
   * completed before it notifies the Twin, and a timed-out attempt can still
   * recover, so neither should hold a projection hostage. Live Stage and the
   * panel keep the default (heuristic included).
   */
  activeAttemptsOnly?: boolean;
};

export function listStudioOpenDelegations(
  deps: StudioOpenDelegationsDeps,
  sessionId: string,
  now: number = Date.now(),
  options?: StudioOpenDelegationsOptions,
): StudioOpenDelegation[] {
  const activeAttemptsOnly = options?.activeAttemptsOnly === true;
  const attempts = deps.listAttemptsForSourceSessions([sessionId]) ?? [];
  const entries: StudioOpenDelegation[] = [];
  for (const attempt of attempts) {
    const queuedMs = Date.parse(attempt.queuedAt);
    if (!Number.isFinite(queuedMs) || queuedMs > now + 60_000 || now - queuedMs > MAX_ATTEMPT_AGE_MS) continue;
    const status = String(attempt.status ?? '');
    let open = OPEN_ATTEMPT_STATUSES.has(status);
    if (!open && !activeAttemptsOnly && status === 'timed_out') {
      const workerSession = attempt.workerSessionId ? deps.getSession(attempt.workerSessionId) : null;
      open = workerSession?.status === 'running';
    }
    if (!open) continue;
    const task = deps.getTaskForStep(attempt.stepId);
    if (task && TERMINAL_TASK_STATUSES.has(String(task.status ?? ''))) continue;
    const step = deps.getStep(attempt.stepId);
    const metabot = deps.getMetabotById(attempt.workerMetabotId);
    const name = typeof metabot?.name === 'string' ? metabot.name.trim().slice(0, 80) : '';
    const pickSafeAvatar = (candidate: unknown): string | undefined => {
      if (typeof candidate !== 'string' || !candidate) return undefined;
      if (SAFE_AVATAR_PATTERN.test(candidate)) return candidate;
      const resolved = deps.resolveAvatar?.(candidate);
      return typeof resolved === 'string' && SAFE_AVATAR_PATTERN.test(resolved) ? resolved : undefined;
    };
    const avatar = pickSafeAvatar(metabot?.avatar) ?? pickSafeAvatar(metabot?.avatar_fallback);
    const unresolvedRef = typeof metabot?.avatar === 'string' && /^(?:metafile|nft):\/\//i.test(metabot.avatar.trim())
      ? metabot.avatar.trim()
      : undefined;
    const startedMs = Date.parse(attempt.startedAt ?? '') || queuedMs;
    entries.push({
      attemptId: attempt.id,
      ...(status === 'queued' ? { phase: 'worker_queued' as const } : {}),
      ...(status === 'timed_out' ? { workerStatus: 'recovering' as const }
        : isWorkerWrappingUp(attempt.id) ? { workerStatus: 'wrapping_up' as const } : {}),
      workerMetabotId: attempt.workerMetabotId,
      ...(name ? { workerName: name } : {}),
      ...(avatar ? { workerAvatar: avatar } : {}),
      ...(unresolvedRef ? { workerAvatarRef: unresolvedRef } : {}),
      ...(attempt.workerSessionId ? { workerSessionId: attempt.workerSessionId } : {}),
      title: studioAssignmentTitle(deps, task, attempt.workerMetabotId, name, step?.title),
      startedAt: startedMs,
    });
  }
  entries.sort((a, b) => a.startedAt - b.startedAt);
  const seen = new Set<string>();
  const deduped: StudioOpenDelegation[] = [];
  for (const entry of entries) {
    const key = entry.workerSessionId ?? entry.attemptId;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(entry);
  }
  return deduped;
}
