import { createHash } from 'node:crypto';
import { isStudioDecisionAutoFallbackDedupeKey } from '../studioDecisionQueueStore';
import { writeDecision } from '../decisionWrite';
import type { LongTermTaskStore } from '../longTermTaskStore';
import type { OrchestrationStore } from '../orchestrationStore';
import type { SqliteDatabase } from '../sqliteTypes';
import type { EnqueueStudioDecisionInput, StudioDecisionQueueStore } from '../studioDecisionQueueStore';

type Scope = Pick<EnqueueStudioDecisionInput, 'kind' | 'longtermTaskId' | 'longtermSubtaskId' | 'options'>;

function targets(tasks: LongTermTaskStore, card: Scope, ids: string[]) {
  const root = tasks.resolveRootParentTaskId(card.longtermTaskId);
  if (!root || card.kind !== 'acceptance' || !card.longtermSubtaskId
    || !ids.includes(card.longtermSubtaskId) || ids.length < 2 || ids.length > 12
    || new Set(ids).size !== ids.length) throw new Error('INVALID_JOINT_SCOPE');
  return ids.map(id => {
    const sub = tasks.getSubtask(id);
    if (!sub || (id === card.longtermSubtaskId && sub.taskId !== card.longtermTaskId)
      || tasks.resolveRootParentTaskId(sub.taskId) !== root
      || tasks.getTask(sub.taskId)?.stage !== 'active'
      || !['waiting_owner', 'in_progress'].includes(sub.status)
      || sub.submission?.outcome !== 'ready_for_review' || sub.submission.blockers?.length) {
      throw new Error('INELIGIBLE_JOINT_SUBTASK: ' + id);
    }
    const key = createHash('sha256').update(JSON.stringify([sub.taskId, id, sub.submission])).digest('hex');
    return { id, taskId: sub.taskId, key };
  });
}

export function bindJointOptions(tasks: LongTermTaskStore, card: Scope) {
  const options = card.options ?? [];
  if (new Set(options.map(o => o.label.trim())).size !== options.length) throw new Error('AMBIGUOUS_OPTION');
  return options.map(option => option.acceptSubtaskIds ? {
    ...option, submissionKeys: targets(tasks, card, option.acceptSubtaskIds).map(t => t.key),
  } : option);
}

interface Stores {
  db: SqliteDatabase;
  save: () => void;
  tasks: LongTermTaskStore;
  jobs: OrchestrationStore;
  queue: StudioDecisionQueueStore;
}

export function acceptJointDecision(
  { db, save, tasks, jobs, queue }: Stores,
  { sid, twin, id, label, note, delivery }: { sid: string; twin: number; id: string; label: string; note: string; delivery?: string },
) {
  return writeDecision(db, save, () => {
    const card = queue.getById(id);
    const option = card?.options.find(o => o.label === label);
    if (!card || card.status !== 'presenting' || card.presentedSessionId !== sid
      || card.twinMetabotId !== twin || !option?.acceptSubtaskIds) throw new Error('JOINT_OPTION_NOT_PRESENTED');
    const members = targets(tasks, card, option.acceptSubtaskIds);
    const otherCards = queue.listOpen().filter(c => c.id !== id);
    for (const [index, member] of members.entries()) {
      if (member.key !== option.submissionKeys?.[index]) throw new Error('STALE_JOINT_DELIVERY');
      const related = jobs.listTasksForLongTermSubtask(member.taskId, member.id);
      for (const other of otherCards) {
        if (other.longtermSubtaskId === member.id && other.longtermTaskId === member.taskId
          && other.twinMetabotId === twin && other.status === 'queued'
          && isStudioDecisionAutoFallbackDedupeKey(other.dedupeKey)) {
          queue.cancel(other.id, 'Covered by joint ruling ' + id);
        } else if (other.longtermSubtaskId === member.id
          || (!other.longtermSubtaskId && other.longtermTaskId === member.taskId)
          || related.some(job => job.id === other.orchestrationTaskId)) {
          throw new Error('OTHER_DECISION_PENDING');
        }
      }
      for (const job of related) {
        if (job.twinMetabotId !== twin) throw new Error('WRONG_TWIN');
        if (job.status === 'cancelled') continue;
        if (job.status !== 'completed' && (job.origin !== 'twin_delegate' || job.status !== 'review')) {
          throw new Error('UNFINISHED_DELEGATION');
        }
        for (const step of jobs.listSteps(job.id)) {
          if (jobs.listAttempts(step.id).some(a => ['queued', 'running', 'timed_out'].includes(a.status))) {
            throw new Error('LIVE_ATTEMPT');
          }
          if (step.status === 'completed') continue;
          if (job.status !== 'review' || step.status !== 'waiting_input') throw new Error('UNFINISHED_STEP');
          jobs.updateStepStatus(step.id, 'completed', { activeAttemptId: null });
        }
        if (job.status === 'review') {
          jobs.updateTaskStatus(job.id, 'completed');
          jobs.recordClosure(job.id, { by: 'owner', conclusion: note, selfProcessed: { by: 'twin', hash: null } });
        }
      }
      const accepted = tasks.acceptSubtask(member.id, 'owner', note,
        member.id === card.longtermSubtaskId ? delivery : undefined);
      if (!accepted.ok) throw new Error(accepted.error);
    }
    const item = queue.resolve(id, note);
    if (item?.status !== 'resolved') throw new Error('JOINT_RESOLUTION_FAILED');
    return { item, acceptedTaskIds: [...new Set(members.map(m => m.taskId))] };
  });
}
