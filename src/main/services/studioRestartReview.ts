import type { LongTermTaskStore } from '../longTermTaskStore';
import type { OrchestrationStore } from '../orchestrationStore';
import type { SqliteDatabase } from '../sqliteTypes';
import { hasOpenTaskDecision } from './taskDecisionLinks';
import type { StudioWorkerSettlementEvent } from './studioChiefOfStaffService';

// Quitting can interrupt a Worker, the settlement debounce, or the Twin
// checking an already submitted file. Restore only a silent review, never
// replay a Worker command, announce delivery, or infer a new grant.
export const HOST_SHUTDOWN = 'WORKER_SESSION_STOPPED: app shutdown';

interface RestartStores {
  db: SqliteDatabase;
  tasks: LongTermTaskStore;
  jobs: OrchestrationStore;
}

export function interruptedStudioTasks({ db }: RestartStores, twinId: number): string[] {
  const rows = db.exec(`
    SELECT DISTINCT t.id FROM long_term_local_grants g
      JOIN long_term_tasks t ON t.id=g.task_id AND t.origin_message_id=g.origin_message_id
      JOIN orchestration_tasks j ON j.longterm_task_id=t.id
      JOIN orchestration_steps s ON s.task_id=j.id
      JOIN orchestration_attempts a ON a.id=s.active_attempt_id AND a.step_id=s.id
    WHERE g.revoked_at IS NULL AND g.twin_metabot_id=? AND t.stage='active'
      AND t.acceptance_delegate=1 AND t.origin_channel='studio' AND t.parent_task_id IS NULL
      AND j.origin='twin_delegate' AND j.twin_metabot_id=g.twin_metabot_id
      AND ((j.status='failed' AND s.status='failed' AND a.status='failed' AND a.error=?)
        OR (j.status IN ('review','completed') AND s.status='completed' AND a.status='completed'))
    ORDER BY t.id`, [twinId, HOST_SHUTDOWN])[0];
  return (rows?.values ?? []).map(row => String(row[0]));
}

// Older builds could start a queued settlement *after* the runner aborted.
// Only a native app-shutdown marker at the tail of this exact private review
// qualifies. Idle, a manual stop, a model failure or user prose never does.
function reviewerStoppedAtQuit(db: SqliteDatabase, id: string, studioId: string): boolean {
  const rows = db.exec(`
    SELECT m.type, m.metadata
    FROM cowork_messages m JOIN cowork_sessions s ON s.id=m.session_id
    WHERE m.session_id=? AND s.status='idle' AND s.hidden_from_session_list=1
    ORDER BY m.rowid DESC LIMIT 2`, [id])[0]?.values ?? [];
  try {
    for (const [kind, raw] of rows) {
      if (typeof raw !== 'string') return false;
      const meta = JSON.parse(raw);
      if (kind === 'system') return meta?.turnAborted === true && meta?.stopReason === 'app shutdown';
      if (kind !== 'user' || meta?.origin !== 'studio_supervision' || meta.isDelegationInternal !== true
          || meta.originStudioSessionId !== studioId) return false;
    }
  } catch { /* An unreadable marker cannot authorize a restart. */ }
  return false;
}

export function restartReview(
  { db, tasks, jobs }: RestartStores,
  taskId: string,
  twinId: number,
  opts: {
    isStudioOrigin: (id: string) => boolean;
    isSupervisor: (id: string, studioId: string) => boolean;
    supervisorId?: string;
    receipt: (attemptId: string) => unknown;
    workerName: (botId: number) => string;
  },
): { studioId: string; events: StudioWorkerSettlementEvent[] } | null {
  const task = tasks.getTask(taskId);
  const studioId = task?.originSessionId;
  if (!studioId || !task || task.stage !== 'active' || task.finalAcceptance !== 'twin_local'
      || !tasks.isQuietLocalTask(taskId) || !opts.isStudioOrigin(studioId)
      || !tasks.localReviewRequest(taskId, { sessionId: studioId, metabotId: twinId })
      || task.subtasks.some(s => hasOpenTaskDecision(db, s.id))
      || db.exec(`SELECT 1 FROM studio_decision_queue WHERE longterm_task_id=? AND status IN ('queued','presenting')
                  UNION ALL SELECT 1 FROM proactive_follow_ups WHERE promoted_task_id=? AND tier<>'inform'
                    AND status IN ('queued','presenting') LIMIT 1`, [taskId, taskId])[0]?.values.length) return null;

  const { supervisorId } = opts;
  if (supervisorId && !opts.isSupervisor(supervisorId, studioId)) return null;
  const interrupted = supervisorId && reviewerStoppedAtQuit(db, supervisorId, studioId);
  const open = task.subtasks.filter(s => s.status !== 'accepted');
  const consolidating = open.length === 1 && !open[0].assigneeMetabotId
    && (open[0].status === 'pending' || open[0].status === 'in_progress');
  const events: StudioWorkerSettlementEvent[] = [];
  for (const sub of task.subtasks) {
    if ((sub.status !== 'in_progress' && !(consolidating && sub.status === 'accepted'))
        || !sub.assigneeMetabotId || sub.leaseAttemptId
        || jobs.listLiveAttemptsForLongTermSubtask(taskId, sub.id).length) continue;
    const job = jobs.listTasksForLongTermSubtask(taskId, sub.id).at(-1);
    if (!job || job.origin !== 'twin_delegate' || job.twinMetabotId !== twinId
        || !job.sourceSessionId || (job.sourceSessionId !== studioId && !opts.isSupervisor(job.sourceSessionId, studioId))
        || (job.longtermReportSessionId && job.longtermReportSessionId !== studioId)) continue;

    for (const step of jobs.listSteps(job.id)) {
      if (!step.activeAttemptId || step.assigneeMetabotId !== sub.assigneeMetabotId) continue;
      const receipt = opts.receipt(step.activeAttemptId);
      if (receipt === true) continue;
      const attempt = jobs.getAttempt(step.activeAttemptId);
      if (!attempt?.finishedAt || attempt.stepId !== step.id || attempt.workerMetabotId !== sub.assigneeMetabotId) continue;
      const accepted = jobs.listStepAcceptances(step.id).length > 0;
      if (step.status === 'completed' && attempt.status === 'completed') {
        if ((!interrupted && receipt !== 'pending') || (accepted ? job.status !== 'completed' : job.status !== 'review')
            || (sub.status === 'accepted' && !accepted) || !attempt.workerSessionId
            || sub.submission?.outcome !== 'ready_for_review'
            || sub.submission.workerSessionId !== attempt.workerSessionId
            || sub.submission.workerMetabotId !== attempt.workerMetabotId) continue;
        events.push({
          task: job, attempt, workerName: opts.workerName(attempt.workerMetabotId),
          outcome: 'completed',
          notifySummaryText: [
            'The desktop quit during private verification. This Worker already submitted. Resume on this same task.',
            'Read task_get and the original request again, inspect the current files and twin_task_status for each sibling.',
            'Do not repeat accepted steps, recreate the task or reassign because of shutdown. Independently verify only outstanding work.',
            'Reuse any matching final file after checking its contents. Never repeat external actions or broaden the local grant.',
          ].join('\n'),
        });
        continue;
      }
      if (sub.status !== 'in_progress' || accepted || job.status !== 'failed' || step.status !== 'failed'
          || attempt.status !== 'failed' || attempt.error !== HOST_SHUTDOWN) continue;
      events.push({
        task: job, attempt, workerName: opts.workerName(attempt.workerMetabotId),
        outcome: 'failed', detail: HOST_SHUTDOWN,
        notifySummaryText: [
          'The desktop quit while this local Worker was running. This is not a Worker defect.',
          'Read task_get, the original request and twin_task_status. Inspect existing files and submissions before acting.',
          'Resume only interrupted local work. Never repeat external effects, expand permissions, create another task or change the plan.',
          'If the attempt still needs work, call twin_task_reassign once on the SAME step and Worker. Keep the original objective and criteria.',
          'Retry arguments: ' + JSON.stringify({
            stepId: step.id, workerMetabotId: attempt.workerMetabotId, idempotencyKey: 'resume-' + attempt.id,
          }),
          'Check every interrupted sibling in this batch. Once re-dispatched, wait silently for their new settlements.',
        ].join('\n'),
      });
    }
  }
  return events.length ? { studioId, events } : null;
}
