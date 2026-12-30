import type { LongTermTaskSummary } from '../../renderer/types/longTermTask';
import type { SqliteDatabase } from '../sqliteTypes';
import { decisionReplyState } from './studioDecisionReply';

// A joint option includes the anchor step and may also cover sibling tasks.
// Never infer a target from the current focus, a wait note or an option label.
function jointSteps(raw: unknown, anchor: string): string[] {
  let options;
  try { options = JSON.parse(String(raw)); } catch { return []; }
  if (!Array.isArray(options)) return [];
  const ids = new Set<string>();
  for (const option of options) {
    const steps = option?.acceptSubtaskIds;
    if (!Array.isArray(steps) || !steps.includes(anchor)) continue;
    for (const id of steps) if (typeof id === 'string' && id && id !== anchor) ids.add(id);
  }
  return [...ids];
}

// Both the board and owner IPC use live queue bindings. The board snapshot
// alone cannot authorize a verdict, since a new decision may have arrived.
function* openDecisions(db: SqliteDatabase) {
  const tables = new Set(db.exec(`SELECT name FROM sqlite_master WHERE type='table'
    AND name IN ('studio_decision_queue','cowork_sessions','cowork_messages')`)[0]?.values.map(row => row[0]));
  if (!tables.has('studio_decision_queue')) return;
  const rows = db.exec(`SELECT q.id,q.kind,q.options_json,s.task_id,s.id AS step_id,q.status,
      q.twin_metabot_id,q.presented_session_id,q.presented_at,COALESCE(t.parent_task_id,t.id) AS root
    FROM studio_decision_queue q
    JOIN long_term_subtasks s ON s.id=q.longterm_subtask_id AND s.task_id=q.longterm_task_id
    JOIN long_term_tasks t ON t.id=s.task_id
    WHERE q.status IN ('queued','presenting')
    ORDER BY q.status='presenting' DESC,q.priority,q.created_at,q.id`)[0];
  for (const [rawId, kind, options, task, step, status, twin, session, at, root] of rows?.values ?? []) {
    const id = String(rawId);
    const targets = [{ taskId: String(task), stepId: String(step) }];
    const joint = kind === 'acceptance' ? jointSteps(options, String(step)) : [];
    if (joint.length) {
      const siblings = db.exec(`SELECT s.task_id,s.id FROM long_term_subtasks s
        JOIN long_term_tasks t ON t.id=s.task_id
        WHERE COALESCE(t.parent_task_id,t.id)=? AND s.id IN (${joint.map(() => '?').join(',')})`,
      [root, ...joint])[0];
      for (const [taskId, stepId] of siblings?.values ?? []) {
        targets.push({ taskId: String(taskId), stepId: String(stepId) });
      }
    }
    const presented = status === 'presenting' && tables.has('cowork_sessions') && tables.has('cowork_messages')
      ? { id, twinMetabotId: Number(twin), presentedSessionId: String(session ?? ''), presentedAt: String(at ?? '') }
      : undefined;
    yield { id, targets, presented };
  }
}

export function annotateTaskDecisions(db: SqliteDatabase, cards: LongTermTaskSummary[]): void {
  if (!cards.length) return;
  const byId = new Map(cards.map(card => [card.id, card]));
  for (const card of cards) delete card.studioDecisions;
  for (const { id, targets, presented } of openDecisions(db)) {
    if (!targets.some(target => byId.has(target.taskId))) continue;
    const replyState = presented && decisionReplyState(db, presented);
    for (const { taskId, stepId } of targets) {
      const card = byId.get(taskId);
      if (card) (card.studioDecisions ??= []).push({ id, stepId, ...(replyState ? { replyState } : {}) });
    }
  }
}

export function hasOpenTaskDecision(db: SqliteDatabase, stepId: string): boolean {
  for (const { targets } of openDecisions(db)) {
    if (targets.some(target => target.stepId === stepId)) return true;
  }
  return false;
}
