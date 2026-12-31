import type { LongTermTaskDetail } from '@/types/longTermTask';

type Target = Readonly<{ taskId: string; expectedVersion: string }>;
export type TaskDecision = Target & (
  | { kind: 'complete' }
  | { kind: 'accept'; subtaskId: string }
  | { kind: 'reject'; subtaskId: string; feedback: string }
  | { kind: 'skip'; subtaskId: string; reason: string }
);

export type DecisionSheet = Target & (
  | { kind: 'complete' }
  | { kind: 'reject' | 'skip'; subtaskId: string }
);

export function decisionTarget(detail: LongTermTaskDetail): Target | null {
  if (detail.stage === 'done' || detail.stage === 'cancelled') return null;
  const expectedVersion = detail.decisionVersion;
  return typeof expectedVersion === 'string' && expectedVersion.trim()
    ? { taskId: detail.id, expectedVersion }
    : null;
}

export function matchesDecision(
  detail: LongTermTaskDetail | null,
  target: Target & { subtaskId?: string },
  selectedSubtaskId?: string | null,
): boolean {
  if (!detail || detail.id !== target.taskId || !decisionTarget(detail)
    || detail.decisionVersion !== target.expectedVersion) return false;
  if (target.subtaskId === undefined) {
    return !detail.studioDecisions?.length && (detail.stage === 'active' || detail.stage === 'paused');
  }
  return (selectedSubtaskId === undefined || target.subtaskId === selectedSubtaskId)
    && !detail.studioDecisions?.some(item => item.stepId === target.subtaskId)
    && detail.subtasks.some((step) => step.id === target.subtaskId && step.status !== 'accepted' && step.status !== 'skipped');
}

export function isStaleDecision(value: unknown): boolean {
  const stale = (text: unknown) => typeof text === 'string' && /\bSTALE_DECISION\b/.test(text);
  if (!value || typeof value !== 'object') return stale(value);
  return ('code' in value && stale(value.code)) || ('error' in value && stale(value.error))
    || ('message' in value && stale(value.message));
}

// A refresh can invalidate a pending decision. Only the displayed snapshot can authorize one.
export async function submitTaskDecision(
  api: Pick<Window['electron']['longtermTask'], 'complete' | 'accept' | 'reject' | 'subtaskSkip'>,
  current: LongTermTaskDetail | null,
  decision: TaskDecision,
) {
  if (!matchesDecision(current, decision)) return { ok: false, error: 'STALE_DECISION' };
  const { expectedVersion } = decision;
  switch (decision.kind) {
    case 'complete': return api.complete({ taskId: decision.taskId, expectedVersion });
    case 'accept': return api.accept({ subtaskId: decision.subtaskId, expectedVersion });
    case 'reject': return api.reject({ subtaskId: decision.subtaskId, expectedVersion, feedback: decision.feedback });
    case 'skip': return api.subtaskSkip({ subtaskId: decision.subtaskId, expectedVersion, reason: decision.reason });
  }
}
