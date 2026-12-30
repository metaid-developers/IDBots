import type { ClosureAudit } from './studioClosureAudit';
import type { LongTermTaskDetail } from '../../renderer/types/longTermTask';

// Select the remaining consolidation step. Acceptance of its inputs never
// authorizes acceptance of the final report or an external action.
export function ownerHandoffCandidate(task: LongTermTaskDetail | null, acceptedStepId?: string): {
  taskId: string; finalStepId: string; approvedStepId: string; studioSessionId: string;
} | null {
  if (!task?.id || task.stage !== 'active' || task.originChannel !== 'studio' || !task.originSessionId?.trim()
      || task.acceptanceDelegate !== false || task.parentTaskId || task.finalAcceptance) return null;
  const open = task.subtasks.filter(s => s.status !== 'accepted' && s.status !== 'skipped');
  const final = open[0];
  if (open.length !== 1 || !final?.id || final.status !== 'pending' || final.preferredChannel !== 'owner_together'
      || final.assigneeMetabotId != null || final.submission || final.leaseAttemptId || final.metataskRoot
      || !Array.isArray(final.dependsOn) || final.dependsOn.length < 2) return null;

  const steps = new Map(task.subtasks.map(s => [s.id, s]));
  const inputs = new Set(final.dependsOn);
  if (steps.size !== task.subtasks.length || task.subtasks.some(s => s.taskId !== task.id)
      || inputs.size !== final.dependsOn.length || (acceptedStepId !== undefined && !inputs.has(acceptedStepId))) return null;

  let latest = -Infinity;
  const last = new Set<string>();
  for (const id of inputs) {
    const step = steps.get(id);
    const sub = step?.submission;
    const review = sub?.twinVerification;
    if (!id || step?.status !== 'accepted' || step.acceptedBy !== 'owner' || step.leaseAttemptId
        || sub?.outcome !== 'ready_for_review' || sub.blockers?.length
        || !Number.isSafeInteger(sub.workerMetabotId) || sub.workerMetabotId <= 0
        || (step.assigneeMetabotId != null && step.assigneeMetabotId !== sub.workerMetabotId)
        || review?.passed !== true || review.invalidatedAt || review.metabotId === sub.workerMetabotId) return null;
    if (acceptedStepId !== undefined) continue;
    const at = Date.parse(step.acceptedAt ?? '');
    if (!Number.isFinite(at)) return null;
    if (at > latest) {
      latest = at;
      last.clear();
    }
    if (at === latest) last.add(id);
  }

  // A joint acceptance can record multiple steps in one millisecond. The
  // task's newest-first ledger breaks ties without guessing from plan order.
  const approvedStepId = acceptedStepId ?? (last.size === 1 ? [...last][0] : task.events.find(e =>
    e.taskId === task.id && e.actor === 'owner' && e.kind === 'accepted' && e.subtaskId && last.has(e.subtaskId))?.subtaskId);
  return approvedStepId ? { taskId: task.id, finalStepId: final.id, approvedStepId, studioSessionId: task.originSessionId } : null;
}

export interface StudioOwnerHandoff {
  taskId: string;
  approvedStepId: string;
  finalStepId: string;
  studioSessionId: string;
  twinMetabotId: number;
  stamp: string;
  title: string;
}

// The board and heartbeat must both observe the same committed approval,
// including the absence of an outstanding ruling or a live delegation.
export function readOwnerHandoff(task: LongTermTaskDetail | null, approvedStepId: string | undefined,
  audit: (taskId: string) => ClosureAudit): StudioOwnerHandoff | null {
  const candidate = ownerHandoffCandidate(task, approvedStepId);
  if (!task || !candidate || !task.originMessageId || task.definitionSessionId !== candidate.studioSessionId) return null;
  const final = task.subtasks.find(step => step.id === candidate.finalStepId)!;
  const sources = task.subtasks.filter(step => final.dependsOn.includes(step.id));
  const twinMetabotId = sources[0]?.submission?.twinVerification?.metabotId;
  if (!twinMetabotId || sources.some(step => !step.acceptedAt
      || step.submission?.twinVerification?.metabotId !== twinMetabotId)) return null;
  const result = audit(task.id);
  if (result.status !== 'blocked' || result.truncated || result.blockers.length !== 2
      || !result.blockers.some(b => b.kind === 'task' && b.id === task.id && b.status === 'active')
      || !result.blockers.some(b => b.kind === 'subtask' && b.id === final.id && b.status === 'pending')) return null;
  const stamp = JSON.stringify([final.id, ...sources.map(s => [s.id, s.acceptedAt])]);
  return { ...candidate, stamp, title: task.title, twinMetabotId };
}
