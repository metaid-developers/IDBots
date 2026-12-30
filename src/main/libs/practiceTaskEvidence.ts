import type { SqliteDatabase } from '../sqliteTypes';

export interface PracticeTaskScope {
  metabotId: number;
  taskIds: string[];
  subtaskIds: string[];
}

const reference = /\b(?:ltt|lts)_[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}(?![\w-])/gi;
const maxSteps = 6;

// Take references from the stored proposal before any runtime prompt additions.
// A subtask id alone cannot select a parent. A malformed subtask reference
// cannot turn a request for one step into a request for the whole task.
export function practiceTaskScope({ metabotId, prompt = '' }: { metabotId: number; prompt: string }): PracticeTaskScope {
  const ids = [...new Set(prompt.toLowerCase().match(reference))];
  const subtaskIds = ids.filter(id => id.startsWith('lts_')).slice(0, maxSteps);
  const taskIds = /\blts_/i.test(prompt) && !subtaskIds.length
    ? [] : ids.filter(id => id.startsWith('ltt_')).slice(0, 2);
  return { metabotId, taskIds, subtaskIds };
}

// Keep the long-term ledger and the WorkBot's dispatch receipt distinct. Two
// workers can have accepted dispatches even though only one owns the current
// submission. No task prose, filenames, messages, or tool output enter context.
export function readPracticeTaskEvidence(db: SqliteDatabase, scope: PracticeTaskScope): string {
  const { metabotId, taskIds, subtaskIds } = scope;
  if (!Number.isSafeInteger(metabotId) || metabotId <= 0 || !taskIds.length) return '';
  const result = db.exec(`
    WITH mine AS (
      SELECT o.longterm_task_id parent, o.longterm_subtask_id subtask,
        a.finished_at, a.status,
        (SELECT max(v.created_at) FROM orchestration_step_acceptances v
          WHERE v.task_id=o.id AND v.step_id=s.id AND v.accepted_by_metabot_id=o.twin_metabot_id
            AND s.assignee_metabot_id=a.worker_metabot_id AND s.active_attempt_id=a.id
            AND s.status='completed' AND a.status='completed'
            AND julianday(v.created_at)>=julianday(a.finished_at)) AS receipt
      FROM orchestration_tasks o
      JOIN orchestration_steps s ON s.task_id=o.id
      JOIN orchestration_attempts a ON a.step_id=s.id
      WHERE o.longterm_task_id IN (SELECT value FROM json_each(?))
        AND o.origin='twin_delegate' AND a.worker_metabot_id=?
    )
    SELECT t.id AS task, l.id AS subtask,
      CASE WHEN l.status IN ('pending','in_progress','waiting_owner','waiting_external','accepted','rejected','skipped')
        THEN l.status END AS stepStatus,
      CASE WHEN l.status='accepted' AND l.accepted_by IN ('owner','twin') THEN l.accepted_by END AS stepAcceptedBy,
      CASE WHEN l.status='accepted' THEN strftime('%Y-%m-%dT%H:%M:%fZ',l.accepted_at) END AS stepAcceptedAt,
      CASE WHEN json_valid(l.submission_json) THEN
        CASE WHEN json_type(l.submission_json,'$.workerMetabotId') IS NOT 'integer' THEN NULL
          WHEN json_extract(l.submission_json,'$.workerMetabotId')=? THEN 'self'
          WHEN json_extract(l.submission_json,'$.workerMetabotId')>0 THEN 'other' END
      END AS currentSubmitter,
      (SELECT max(e.id) FROM long_term_events e WHERE e.task_id=t.id AND e.subtask_id=l.id
        AND e.kind='late_submission' AND e.actor=?) AS ownLateSubmissionEvent,
      (SELECT count(*) FROM long_term_events e WHERE e.task_id=t.id AND e.subtask_id=l.id
        AND e.kind='note') AS stepNoteCount,
      CASE WHEN m.status IN ('queued','running','completed','failed','timed_out','cancelled')
        THEN m.status END AS ownAttempt,
      strftime('%Y-%m-%dT%H:%M:%fZ',m.finished_at) AS ownFinishedAt,
      strftime('%Y-%m-%dT%H:%M:%fZ',m.receipt) AS ownDispatchTwinReceiptAt
    FROM long_term_tasks t JOIN long_term_subtasks l ON l.task_id=t.id
    LEFT JOIN mine m ON m.parent=t.id AND m.subtask=l.id
    WHERE t.id IN (SELECT value FROM json_each(?))
      AND (?=0 OR l.id IN (SELECT value FROM json_each(?)))
      AND (l.assignee_metabot_id=? OR m.subtask IS NOT NULL)
    ORDER BY t.id, l.ordinal, m.finished_at DESC LIMIT ?`,
    [JSON.stringify(taskIds), metabotId, metabotId, 'worker:' + metabotId,
      JSON.stringify(taskIds), subtaskIds.length, JSON.stringify(subtaskIds), metabotId, maxSteps])[0];
  if (!result) return '';
  const rows = result.values.filter(([, id]) =>
    typeof id === 'string' && id.startsWith('lts_') && id.match(reference)?.[0] === id,
  ).map(row => Object.fromEntries(result.columns.map((key, i) => [key, row[i]])));
  return rows.length ? JSON.stringify(rows) : '';
}
