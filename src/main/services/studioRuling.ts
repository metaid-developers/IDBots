import type { LongTermTaskStore } from '../longTermTaskStore';
import { reviewStudioDelivery, type StudioDecisionQueueStore } from '../studioDecisionQueueStore';
import type { SqliteDatabase } from '../sqliteTypes';
import { reviewBlocker } from './twinVerification';
import { writeDecision } from '../decisionWrite';
import { classifyStudioDecisionResolutionIntent } from './studioChiefOfStaffService';
import { ownerBody, requireStudioApproval, studioOwnerReply, type StudioApproval } from './studioApproval';
import type { JepaOutcomeKind, JepaWorldModelStore } from './jepaWorldModel';
import { inferTrustDomainFromText, type WorldlineAnchorStore } from './worldlineAnchorStore';

export function applyStudioRuling(
  db: SqliteDatabase, save: () => void, queue: StudioDecisionQueueStore,
  tasks: LongTermTaskStore, id: string, note: string,
  action?: Parameters<typeof classifyStudioDecisionResolutionIntent>[2], sessionId?: string, lastOwnerMessageAt?: number,
  studioOwner?: StudioApproval,
  jepa?: JepaWorldModelStore,
  worldline?: WorldlineAnchorStore,
) {
  const item = queue.getById(id);
  if (!item) throw new Error('QUEUE_ITEM_NOT_FOUND');
  if (item.status === 'cancelled') throw new Error('QUEUE_ITEM_CANCELLED');
  // Replaying an old answer must never apply it to the next waiting step.
  if (item.status === 'resolved') {
    // Retry persistence as well if a previous sql.js export failed after RELEASE.
    save();
    return { item, replay: true, closeReview: null };
  }

  const outcome = writeDecision(db, save, () => {
    if (item.options.some(o => o.acceptSubtaskIds)) {
      // Only the joint transaction can sign. An ordinary "continue" must
      // never dismiss the card and release just its anchor.
      if (action !== 'rework' && action !== 'cancel') throw new Error('JOINT_ACCEPTANCE_REQUIRES_EXPLICIT_OPTION');
      const reply = studioOwner && item.presentedAt && item.status === 'presenting'
        && studioOwner.twinId === item.twinMetabotId && studioOwner.sessionId === sessionId
        && sessionId === item.presentedSessionId && studioOwnerReply(db, studioOwner, Date.parse(item.presentedAt));
      if (!reply || !ownerBody(reply.content, item.id)) throw new Error('STUDIO_EXPLICIT_OWNER_REVIEW_REQUIRED');
    }
    const delivery = item.evidence.some(e => e?.primaryDeliverable === true)
      ? reviewStudioDelivery(item, sessionId ?? '', action, tasks) : undefined;
    const task = item.longtermTaskId ? tasks.getTask(item.longtermTaskId) : null;
    if (item.longtermTaskId && !task) throw new Error('LINKED_TASK_NOT_FOUND');
    // A back-office turn must not dispose of an escalation, including
    // cancellation or resuming work, on the owner's behalf.
    if (task && tasks.hasLocalReview(task.id) && (!action || item.status !== 'presenting'
        || !sessionId || item.presentedSessionId !== sessionId || !item.presentedAt
        || !(lastOwnerMessageAt && lastOwnerMessageAt > Date.parse(item.presentedAt)))) {
      throw new Error('STUDIO_EXPLICIT_OWNER_REVIEW_REQUIRED');
    }
    let closeReview: { taskId: string; subtaskId: string } | null = null;
    if (task && task.stage !== 'done' && task.stage !== 'cancelled') {
      const waiting = task.subtasks.filter(s => s.status === 'waiting_owner');
      const open = task.subtasks.filter(s => s.status !== 'accepted' && s.status !== 'skipped');
      const intent = classifyStudioDecisionResolutionIntent(item.kind, note, action);
      if (!item.longtermSubtaskId && waiting.length > 1 && intent !== 'cancel') {
        throw new Error('AMBIGUOUS_OWNER_DECISION');
      }
      const sub = item.longtermSubtaskId
        ? task.subtasks.find(s => s.id === item.longtermSubtaskId)
        : waiting.length === 1 ? waiting[0] : open.length === 1 ? open[0] : null;
      if (item.longtermSubtaskId && !sub) throw new Error('LINKED_SUBTASK_NOT_FOUND');
      if (intent === 'cancel') {
        const result = tasks.cancelTask(task.id, 'owner', note);
        if (!result.ok) throw new Error(result.error);
        if (sub) closeReview = { taskId: task.id, subtaskId: sub.id };
      } else if (intent === 'accept' && sub && (sub.status === 'waiting_owner'
          || (sub.status === 'in_progress' && (item.kind === 'acceptance' || open.length === 1)))) {
        if (open.length === 1 || item.kind === 'acceptance' || delivery) {
          if (studioOwner && (action !== 'accept' || studioOwner.sessionId !== sessionId)) {
            throw new Error('STUDIO_EXPLICIT_OWNER_REVIEW_REQUIRED');
          }
          requireStudioApproval(db, studioOwner, item);
        }
        const blocker = delivery && reviewBlocker(sub);
        if (blocker) throw new Error(blocker);
        // Stale-delivery acceptance guard: if this card was bound to a specific
        // deliveryId / deliveryRevision when enqueued, refuse acceptance when a
        // newer delivery has superseded it (preserving prior verification history
        // and keeping the newer delivery pending independent verification).
        if (item.boundDeliveryId && sub.submission?.deliveryId !== item.boundDeliveryId) {
          throw new Error('STUDIO_DELIVERY_SUPERSEDED');
        }
        if (
          typeof item.boundDeliveryRevision === 'number'
          && sub.submission?.revision !== item.boundDeliveryRevision
        ) {
          throw new Error('STUDIO_DELIVERY_SUPERSEDED');
        }
        const result = tasks.acceptSubtask(sub.id, 'owner', note, delivery, item.id);
        if (!result.ok) throw new Error(result.error);
        closeReview = { taskId: task.id, subtaskId: sub.id };
      } else if (sub?.status === 'waiting_owner') {
        const result = tasks.unblockSubtask(sub.id, 'owner', note);
        if (!result.ok) throw new Error(result.error);
      }
    }
    const resolved = queue.resolve(id, note);
    if (resolved?.status !== 'resolved') throw new Error('QUEUE_RESOLUTION_FAILED');
    queue.cancelSiblingQueuedForTask(item.twinMetabotId, item.longtermTaskId, id, `superseded by resolution of ${id}`);
    return { item: resolved, replay: false, closeReview };
  });

  if (jepa && !outcome.replay) {
    try {
      // Only a ruling on an action the Twin planned with `jepa_plan_action` is
      // a prediction miss; an unplanned ruling must not be logged as a
      // high-surprise lesson against the Twin.
      const target = {
        metabotId: item.twinMetabotId,
        decisionQueueId: item.id,
        taskId: item.longtermTaskId,
      };
      if (jepa.hasPendingPrediction(target)) {
        const rulingIntent = classifyStudioDecisionResolutionIntent(item.kind, note, action);
        const actualOutcome: JepaOutcomeKind =
          rulingIntent === 'cancel'
            ? 'cancelled'
            : action === 'rework' || rulingIntent === 'reject'
              ? 'rework'
              : 'accepted';
        jepa.reconcileOutcome({
          ...target,
          domain: item.kind === 'stamp_publish' ? 'onchain_and_funds' : 'task_orchestration',
          actualOutcome,
          note,
        });
      }
    } catch {
      // JEPA critic reconciliation is post-commit best-effort; never fail an owner ruling.
    }
  }

  if (worldline && !outcome.replay) {
    try {
      const intent = classifyStudioDecisionResolutionIntent(item.kind, note, action);
      const domain = item.kind === 'stamp_publish'
        ? 'onchain_and_funds'
        : inferTrustDomainFromText(`${item.title} ${item.question} ${item.kind}`);
      const trustOutcome =
        intent === 'accept'
          ? 'accepted_first_try'
          : intent === 'reject'
            ? 'reworked'
            : intent === 'cancel'
              ? 'cancelled'
              : null;
      if (trustOutcome) {
        worldline.recordTrustOutcome({
          metabotId: item.twinMetabotId,
          domain,
          outcome: trustOutcome,
          taskId: item.longtermTaskId,
          decisionId: item.id,
          note: note.slice(0, 240),
        });
      }
      const trimmedNote = String(note ?? '').trim();
      if (trimmedNote.length >= 4) {
        const topicKey = item.longtermTaskId
          ? `ruling:task:${item.longtermTaskId}`
          : `ruling:${item.kind}:${item.title.slice(0, 40)}`;
        worldline.mintAnchor({
          metabotId: item.twinMetabotId,
          kind: item.kind === 'acceptance' ? 'work' : 'understanding',
          topicKey,
          statement: `Owner ruled on "${item.title}": ${trimmedNote}`.slice(0, 480),
          rationale: item.question.slice(0, 300),
          taskId: item.longtermTaskId,
          evidenceRefs: [
            { kind: 'decision', id: item.id },
            ...(item.longtermTaskId ? [{ kind: 'task' as const, id: item.longtermTaskId }] : []),
          ],
        });
      }
    } catch {
      // Worldline anchor & trust ledger telemetry must never roll back a committed ruling.
    }
  }
  return outcome;
}
