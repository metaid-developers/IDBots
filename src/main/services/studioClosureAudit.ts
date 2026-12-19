import type { SqliteDatabase } from '../sqliteTypes';

export interface ClosureAudit {
  status: 'clear' | 'blocked' | 'unknown';
  blockers: { kind: string; id: string; status: string }[];
  truncated?: boolean;
  reminder?: string;
}

// Read the entire family in one snapshot, including work under an already
// closed parent. UNION bounds traversal even if legacy parent links cycle.
export function auditStudioClosure(db: SqliteDatabase, taskId: string): ClosureAudit {
  const unknown: ClosureAudit = {
    status: 'unknown', blockers: [],
    reminder: 'Could not verify task closure. Do not claim all work is complete.',
  };
  try {
    const rows = db.exec(`
      WITH RECURSIVE ancestors(id, parent) AS (
        SELECT id, parent_task_id FROM long_term_tasks WHERE id = ?
        UNION SELECT t.id, t.parent_task_id FROM long_term_tasks t JOIN ancestors a ON t.id = a.parent
      ), family(id) AS (
        SELECT id FROM ancestors WHERE parent IS NULL OR parent = ''
        UNION SELECT t.id FROM long_term_tasks t JOIN family f ON t.parent_task_id = f.id
      ), jobs AS (
        SELECT id, status FROM orchestration_tasks WHERE longterm_task_id IN family
      ), steps AS (
        SELECT id, status FROM orchestration_steps WHERE task_id IN (SELECT id FROM jobs)
      )
      SELECT 'root', id, 'found' FROM ancestors WHERE parent IS NULL OR parent = ''
      UNION ALL SELECT 'task', id, stage FROM long_term_tasks
        WHERE id IN family AND stage NOT IN ('done','cancelled')
      UNION ALL SELECT 'subtask', s.id, s.status FROM long_term_subtasks s
        JOIN long_term_tasks t ON t.id = s.task_id WHERE t.id IN family
        AND t.stage != 'cancelled' AND s.status NOT IN ('accepted','skipped')
      UNION ALL SELECT 'delegation', id, status FROM jobs WHERE status NOT IN ('completed','cancelled')
      UNION ALL SELECT 'step', id, status FROM steps WHERE status NOT IN ('completed','cancelled')
      UNION ALL SELECT 'attempt', id, status FROM orchestration_attempts
        WHERE step_id IN (SELECT id FROM steps) AND status IN ('queued','running')
      UNION ALL SELECT 'decision', id, status FROM studio_decision_queue
        WHERE status IN ('queued','presenting') AND
          (longterm_task_id IN family OR orchestration_task_id IN (SELECT id FROM jobs))
      LIMIT 34
    `, [taskId])[0]?.values;
    if (!rows || rows[0]?.[0] !== 'root') return unknown;
    const blockers = rows.slice(1, 33).map(([kind, id, status]) => ({
      kind: String(kind), id: String(id), status: String(status),
    }));
    if (!blockers.length) return { status: 'clear', blockers };
    return {
      status: 'blocked', blockers, truncated: rows.length > 33,
      reminder: 'The decision was recorded but related work remains. Inspect blockers before reporting completion. Do not infer approval for siblings.',
    };
  } catch {
    // The decision has already committed. A diagnostic failure must not invite a retry.
    return unknown;
  }
}
