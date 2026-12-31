import { reviewBlocker } from './twinVerification';
import { createHash } from 'node:crypto';
import { isStudioDecisionAutoFallbackDedupeKey } from '../studioDecisionQueueStore';
import { writeDecision } from '../decisionWrite';
import { isAllDeliveriesOffer, requireStudioApproval, type StudioApproval } from './studioApproval';
import type { LongTermTaskStore } from '../longTermTaskStore';
import type { OrchestrationStore } from '../orchestrationStore';
import type { SqliteDatabase } from '../sqliteTypes';
import type { EnqueueStudioDecisionInput, StudioDecisionOption, StudioDecisionQueueStore } from '../studioDecisionQueueStore';

type Scope = Pick<EnqueueStudioDecisionInput, 'kind' | 'longtermTaskId' | 'longtermSubtaskId' | 'options'>
  & Partial<Pick<EnqueueStudioDecisionInput, 'title' | 'question' | 'recommendation' | 'nextStep'>>;

function targets(tasks: LongTermTaskStore, card: Scope, option: StudioDecisionOption) {
  const { acceptSubtaskIds: ids, label } = option;
  const root = tasks.resolveRootParentTaskId(card.longtermTaskId);
  if (!root || card.kind !== 'acceptance' || !card.longtermSubtaskId || !ids
    || !ids.includes(card.longtermSubtaskId) || ids.length < 2 || ids.length > 12
    || new Set(ids).size !== ids.length) throw new Error('INVALID_JOINT_SCOPE');
  // Recheck at sign-off. An open consolidation step or a new sibling makes
  // "all" inaccurate even if the selected submissions haven't changed.
  if (isAllDeliveriesOffer(card, option) && tasks.listOpenFamilySteps(root).some(step => !ids.includes(step.id))) {
    throw new Error('INVALID_JOINT_SCOPE: "Accept all" omits open work. Name the reviewed deliveries or finish the remaining work first.');
  }
  // Names constrain the explicit IDs, never select them. Repeat the check at
  // sign-off for old cards and since a title may change without a new submission.
  const names = Array.from(label.matchAll(/《([^《》\r\n]+)》/gu), match => match[1].trim());
  const matched = new Set<string>();
  const members = ids.map(id => {
    const sub = tasks.getSubtask(id);
    if (!sub || (id === card.longtermSubtaskId && sub.taskId !== card.longtermTaskId)
      || tasks.resolveRootParentTaskId(sub.taskId) !== root
      || tasks.getTask(sub.taskId)?.stage !== 'active'
      || !['waiting_owner', 'in_progress'].includes(sub.status)
      || sub.submission?.outcome !== 'ready_for_review' || sub.submission.blockers?.length) {
      throw new Error('INELIGIBLE_JOINT_SUBTASK: ' + id);
    }
    const blocker = reviewBlocker(sub);
    if (blocker) throw new Error(blocker);
    if (names.length) {
      const aliases = new Set([sub.title.trim()]);
      for (const artifact of sub.submission.artifacts ?? []) {
        if (artifact.label?.trim()) aliases.add(artifact.label.trim());
        if (artifact.kind === 'file' && artifact.uri) aliases.add(artifact.uri.split(/[\\/]/).pop()!);
      }
      const hits = names.filter(name => name && aliases.has(name));
      if (hits.length !== 1 || matched.has(hits[0])) {
        throw new Error('JOINT_DELIVERY_NAME_MISMATCH: use a unique exact step title, artifact label or file name for each selected submission.');
      }
      matched.add(hits[0]);
    }
    const key = createHash('sha256').update(JSON.stringify([sub.taskId, id, sub.submission])).digest('hex');
    return { id, taskId: sub.taskId, key };
  });
  if (matched.size !== names.length) throw new Error('JOINT_DELIVERY_NAME_MISMATCH');
  return members;
}

export function bindJointOptions(tasks: LongTermTaskStore, card: Scope) {
  const options = card.options ?? [];
  if (new Set(options.map(o => o.label.trim())).size !== options.length) throw new Error('AMBIGUOUS_OPTION');
  return options.map(option => option.acceptSubtaskIds ? {
    ...option, submissionKeys: targets(tasks, card, option).map(t => t.key),
  } : option);
}

interface Stores {
  db: SqliteDatabase;
  studioOwner?: StudioApproval;
  save: () => void;
  tasks: LongTermTaskStore;
  jobs: OrchestrationStore;
  queue: StudioDecisionQueueStore;
}

export function acceptJointDecision(
  { db, save, tasks, jobs, queue, studioOwner }: Stores,
  { sid, twin, id, label, note }: { sid: string; twin: number; id: string; label: string; note: string },
) {
  return writeDecision(db, save, () => {
    const card = queue.getById(id);
    if (!card || card.status !== 'presenting' || card.presentedSessionId !== sid
      || card.twinMetabotId !== twin) throw new Error('JOINT_OPTION_NOT_PRESENTED');
    // Only the presenting Twin may learn that this is an ordinary choice.
    if (!card.options.some(o => o.acceptSubtaskIds)) throw new Error('NO_JOINT_OPTIONS');
    const option = card.options.find(o => o.label === label);
    if (!option?.acceptSubtaskIds) throw new Error('JOINT_OPTION_NOT_PRESENTED');
    requireStudioApproval(db, studioOwner, card, option);
    const members = targets(tasks, card, option);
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
      const accepted = tasks.acceptSubtask(member.id, 'owner', note);
      if (!accepted.ok) throw new Error(accepted.error);
    }
    const item = queue.resolve(id, note);
    if (item?.status !== 'resolved') throw new Error('JOINT_RESOLUTION_FAILED');
    return { item, acceptedTaskIds: [...new Set(members.map(m => m.taskId))] };
  });
}
