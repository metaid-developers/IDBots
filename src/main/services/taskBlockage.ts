import type { SqliteDatabase } from '../sqliteTypes';
import type { LongTermTaskSummary } from '../../renderer/types/longTermTask';

// Desktop projection only. Never change the scheduling state or create an owner decision.
export function annotateTaskBlockage(db: SqliteDatabase, cards: LongTermTaskSummary[]): void {
  const active = cards.filter(c => c.stage === 'active' && c.currentSubtaskStatus === 'in_progress');
  if (!active.length) return;
  const tables = new Set(db.exec("SELECT name FROM sqlite_master WHERE type='table'")[0]?.values.map(row => row[0]));
  if (!['kv', 'cowork_sessions', 'orchestration_tasks', 'orchestration_steps', 'orchestration_attempts']
    .every(name => tables.has(name))) return;

  // Only consider the latest dispatch for the current step. A parallel worker
  // or a still-running recovery session means the step can still make progress.
  const results = db.exec(`
    WITH runs AS (
      SELECT o.longterm_task_id AS task, o.longterm_subtask_id AS step,
        a.status, a.finished_at, sup.last_turn_failed_at_ms,
        instr(a.error, 'ME_ADMISSION_MISMATCH') AS quota,
        row_number() OVER (PARTITION BY o.longterm_task_id, o.longterm_subtask_id
          ORDER BY a.queued_at DESC, a.rowid DESC) AS position,
        max(CASE WHEN a.status IN ('queued','running') OR worker.status='running' THEN 1 ELSE 0 END)
          OVER (PARTITION BY o.longterm_task_id, o.longterm_subtask_id) AS busy
      FROM orchestration_tasks o
      JOIN kv k ON k.key='studio_supervision_session:ltt:' || o.longterm_task_id
      JOIN cowork_sessions sup ON sup.id=CASE WHEN json_valid(k.value) THEN json_extract(k.value,'$') END
      JOIN orchestration_steps s ON s.task_id=o.id
      JOIN orchestration_attempts a ON a.step_id=s.id
      LEFT JOIN cowork_sessions worker ON worker.id=a.worker_session_id
      WHERE sup.status='error' AND o.longterm_subtask_id IS NOT NULL
    )
    SELECT task, step, finished_at, last_turn_failed_at_ms, quota FROM runs
    WHERE position=1 AND busy=0 AND status='failed'
  `)[0];
  const byId = new Map(active.map(card => [card.id, card]));
  for (const [task, step, finished, failed, quota] of results?.values ?? []) {
    const card = byId.get(String(task));
    if (card && card.currentSubtaskId === step && Number(failed) >= Date.parse(String(finished))) {
      card.blockage = quota ? 'model_quota' : 'supervision_failed';
    }
  }
}
