import type { LongTermTaskStore } from '../longTermTaskStore';
import type { StudioDecisionQueueStore } from '../studioDecisionQueueStore';
import type { SqliteDatabase } from '../sqliteTypes';
import { writeDecision } from '../decisionWrite';
import { classifyStudioDecisionResolutionIntent } from './studioChiefOfStaffService';

export function applyStudioRuling(
  db: SqliteDatabase, save: () => void, queue: StudioDecisionQueueStore,
  tasks: LongTermTaskStore, id: string, note: string,
  action?: 'accept' | 'rework' | 'continue' | 'cancel',
  delivery?: string,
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

  return writeDecision(db, save, () => {
    const task = item.longtermTaskId ? tasks.getTask(item.longtermTaskId) : null;
    if (item.longtermTaskId && !task) throw new Error('LINKED_TASK_NOT_FOUND');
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
        const result = tasks.acceptSubtask(sub.id, 'owner', note, delivery);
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
}
