import { hasLocalAcceptanceMarker } from '../shared/studioLocalAcceptance';
import fs from 'node:fs';
import path from 'node:path';
import { attachOrderbookActivity } from './orderbookActivity';
import { orderFillActivity } from './orderFillActivity';
import { attachCollaborations, collaborationOwnerCount, collaborationMirrors } from './activityCollaborations';
import { taskResponsibility } from './taskResponsibility';
import { decisionReplyState } from './studioDecisionReply';
import { hasUnboundJointOffer } from './studioApproval';
import { legacyStudioDelivery } from './legacyStudioDelivery';
import { readScheduleContexts, readScheduledReply, historicalRequest, excerpt } from './scheduleContext';
import { AUTONOMOUS_SCHEDULE_LIMIT, liveSchedule } from './autonomousSchedule';
import { StudioDeliveryError, verifiedStudioDelivery, type StudioDecisionEvidence } from '../studioDecisionQueueStore';
import type { DeliveryIssue } from '../../shared/deliveryIssue';
import { deliveryOutcome } from './deliveryOutcome';
import { localFilesystemPathFromArtifactRef } from '../libs/localPreviewUri';
import type { TaskWorkerSubmission, LongTermEvidence } from '../../renderer/types/longTermTask';
import type { SqliteDatabase } from '../sqliteTypes';
import type { ActivityDecision, ActivityReminder, ActivitySnapshot, ActivityProcess, ActivityKind, ActivityDigest, ActivityLog, ActivityRun } from '../../renderer/types/activityCenter';

type Row = Record<string, string>;
const rows = (db: SqliteDatabase, sql: string, args: unknown[] = []): Row[] => {
  const block = db.exec(sql, args)[0];
  return block?.values.map(values => Object.fromEntries(
    block.columns.map((key, index) => [key, String(values[index] ?? '')]),
  )) ?? [];
};
const ms = (value: string) => Number(value) || Date.parse(value) || 0;
function runTime(raw: string) {
  const n = /^\d+$/.test(raw) ? Number(raw) : Date.parse(raw);
  return n > 0 && Number.isSafeInteger(n) && Number.isFinite(new Date(n).getTime()) ? n : undefined;
}

// Session pointers are only useful when the ledger actually owns the turn.
// Never expose an injected conversation, another bot's session or overlapping
// windows on a standing seat as the log of a specific attempt.
function runLedger(sessions: Row[]) {
  const bySession = new Map(sessions.map(s => [s.id,s]));
  const claims = new Map<string,ActivityRun[]>();
  function add(p: ActivityProcess, run: ActivityRun, sid?: string, uncertain = false) {
    (p.runs ??= []).push(run);
    if (!sid || run.state === 'skipped') return;
    const s = bySession.get(sid);
    if (!s || s.session_type !== 'standard' || !s.metabot_id) return;
    const list = claims.get(sid) ?? [];
    list.push(run);
    claims.set(sid,list);
    if (!uncertain && String(run.botId) === s.metabot_id &&
        s.auto_origin === (run.kind === 'schedule' ? 'schedule' : 'orchestration')) {
      run.sessionId = sid;
    }
  }
  function resolve() {
    for (const list of claims.values()) {
      if (list.length < 2) continue;
      list.sort((a,b) => (a.startedAt ?? 0) - (b.startedAt ?? 0));
      let through = 0;
      for (const [i,run] of list.entries()) {
        const from = run.startedAt ?? 0;
        const to = run.endedAt && run.endedAt >= from ? run.endedAt : Infinity;
        const next = list[i+1];
        if (from <= through || (next && (next.startedAt ?? 0) <= to)) delete run.sessionId;
        through = Math.max(through,to);
      }
    }
  }
  return {add,resolve};
}
const dayOf = (at: number) => {
  const date = new Date(at);
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()].map(n => String(n).padStart(2, '0')).join('-');
};

// Inspect the entire attachment list before considering HTML support. An
// accompanying help page is not a substitute for a PDF or a second file.
function soleStepFile(json: string) {
  try {
    const list = JSON.parse(json);
    if (!Array.isArray(list) || list.length !== 1 || list[0]?.kind !== 'file'
      || typeof list[0].uri !== 'string') return;
    return localFilesystemPathFromArtifactRef(list[0].uri);
  } catch { return; }
}

function evidencePaths(json: string): string[] {
  try {
    const list = JSON.parse(json);
    return Array.isArray(list) ? list.map(e => typeof e === 'string' ? e : e?.uri)
      .filter(uri => typeof uri === 'string' && /\.html?$/i.test(uri)) : [];
  } catch { return []; }
}

// Older receipts omitted formatted summaries. Cache just the parse result,
// never the file buffer. For repeated 2.5s–12s Activity Center refreshes,
// avoid re-reading and SHA-256 hashing up to 16 MB per historical deliverable
// on the main thread by validating nanosecond lstatSync metadata first. Any
// freshly written file (<2s old), symlink, size/inode/mtime/ctime change, or
// deletion always falls through to a full byte-level re-verification.
const DELIVERY_STAT_FRESHNESS_GUARD_MS = 2_000;
const DELIVERY_CACHE_MAX = 256;
const MAX_VERIFIED_DELIVERY_BYTES = 16n * 1024n * 1024n;

interface CachedVerifiedDelivery {
  fingerprint: string;
  uri: string;
  outcome?: string;
}

const verifiedDeliveryCache = new Map<string, CachedVerifiedDelivery>();
const legacyDeliveryCacheByDb = new WeakMap<SqliteDatabase, Map<string, { file: string; fingerprint: string }>>();

function statDeliveryFingerprint(uri: string): { fingerprint: string; mtimeMs: number } | null {
  try {
    const stat = fs.lstatSync(uri, { bigint: true });
    if (!stat.isFile() || stat.size > MAX_VERIFIED_DELIVERY_BYTES) return null;
    return {
      fingerprint: `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`,
      mtimeMs: Number(stat.mtimeNs / 1_000_000n),
    };
  } catch {
    return null;
  }
}

function setBoundedCache<K, V>(cache: Map<K, V>, key: K, value: V, limit = DELIVERY_CACHE_MAX): void {
  if (cache.has(key)) cache.delete(key);
  else if (cache.size >= limit) cache.delete(cache.keys().next().value!);
  cache.set(key, value);
}

function verifiedStudioDeliveryCached(
  input: Parameters<typeof verifiedStudioDelivery>[0],
  options?: { needOutcome?: boolean; existingOutcome?: string },
): { uri: string; outcome?: string } | undefined {
  const choices = Array.isArray(input.evidence) ? input.evidence.filter((e) => e?.primaryDeliverable === true) : [];
  const primary = choices.length === 1 ? choices[0] : undefined;
  const expectedSha = typeof primary?.deliverySha256 === 'string' && /^[a-f0-9]{64}$/.test(primary.deliverySha256)
    ? primary.deliverySha256
    : '';
  const uri = typeof primary?.uri === 'string' ? primary.uri.trim() : '';
  const canUseCache = Boolean(
    primary
    && primary.kind === 'file'
    && uri
    && expectedSha
    && input.longtermTaskId
    && input.longtermSubtaskId
    && (input.kind === 'decision' || input.kind === 'acceptance')
    && (!input.reportHtmlPath || path.resolve(uri) !== path.resolve(input.reportHtmlPath)),
  );
  const cacheKey = canUseCache
    ? `${input.kind}\0${input.longtermTaskId}\0${input.longtermSubtaskId}\0${uri}\0${expectedSha}\0${input.reportHtmlPath ?? ''}`
    : '';
  const statInfo = canUseCache ? statDeliveryFingerprint(uri) : null;
  const nowMs = Date.now();
  if (cacheKey && statInfo && nowMs - statInfo.mtimeMs > DELIVERY_STAT_FRESHNESS_GUARD_MS) {
    const cached = verifiedDeliveryCache.get(cacheKey);
    if (cached && cached.fingerprint === statInfo.fingerprint) {
      const outcome = options?.existingOutcome?.trim() || cached.outcome;
      if (!options?.needOutcome || outcome !== undefined || cached.outcome === undefined) {
        return { uri: cached.uri, outcome };
      }
    }
  }
  const checked = verifiedStudioDelivery(input);
  if (!checked) {
    if (cacheKey) verifiedDeliveryCache.delete(cacheKey);
    return undefined;
  }
  const outcome = options?.existingOutcome?.trim()
    || (options?.needOutcome ? recoveredOutcome(checked) : undefined);
  if (cacheKey && statInfo) {
    setBoundedCache(verifiedDeliveryCache, cacheKey, {
      fingerprint: statInfo.fingerprint,
      uri: checked.uri,
      outcome,
    });
  }
  return { uri: checked.uri, outcome };
}

function legacyStudioDeliveryCached(db: SqliteDatabase, taskId: string, decisionId: string): string | undefined {
  let cache = legacyDeliveryCacheByDb.get(db);
  if (!cache) {
    cache = new Map();
    legacyDeliveryCacheByDb.set(db, cache);
  }
  const key = `${taskId}\0${decisionId}`;
  const cached = cache.get(key);
  if (cached) {
    const statInfo = statDeliveryFingerprint(cached.file);
    if (statInfo && statInfo.fingerprint === cached.fingerprint && Date.now() - statInfo.mtimeMs > DELIVERY_STAT_FRESHNESS_GUARD_MS) {
      return cached.file;
    }
    cache.delete(key);
  }
  const recovered = legacyStudioDelivery(db, taskId, decisionId);
  if (recovered) {
    const statInfo = statDeliveryFingerprint(recovered);
    if (statInfo) {
      setBoundedCache(cache, key, { file: recovered, fingerprint: statInfo.fingerprint });
    }
  }
  return recovered;
}

const recoveredOutcomes = new Map<string, string | undefined>();
function recoveredOutcome({ sha256, bytes }: { sha256: string; bytes: Buffer }) {
  if (!recoveredOutcomes.has(sha256)) {
    if (recoveredOutcomes.size >= 256) recoveredOutcomes.delete(recoveredOutcomes.keys().next().value!);
    recoveredOutcomes.set(sha256, deliveryOutcome(bytes));
  }
  return recoveredOutcomes.get(sha256);
}

function deliveryFailure(error: unknown, expected: unknown): DeliveryIssue {
  if (error instanceof StudioDeliveryError) return error.issue;
  // The queue also rejects a missing digest with this code. Only a valid
  // prior digest can establish that the reviewed bytes actually changed.
  return error instanceof Error && error.message === 'STUDIO_DELIVERY_CHANGED_REVIEW_AGAIN'
    && typeof expected === 'string' && /^[a-f0-9]{64}$/.test(expected) ? 'changed' : 'evidence';
}

function flagDelivery(p: ActivityProcess, issue: DeliveryIssue) {
  p.deliveryUnavailable = true;
  p.deliveryIssue = p.deliveryIssue && p.deliveryIssue !== issue ? 'multiple' : issue;
}

// Keep preview session IDs and verification digests out of the UI. Only the
// original reviewed bytes may appear as a Twin-accepted file.
function verifiedLocalFile(file: LongTermEvidence, taskId: string, stepId: string): NonNullable<ActivityProcess['twinAcceptance']> | DeliveryIssue {
  const r = file.twinLocalReceipt;
  if (!r?.previewSessionId || !r.previewResultId || file.acceptedDecisionId
      || !Number.isSafeInteger(r.verifiedSubtasks) || r.verifiedSubtasks < 1
      || !Number.isSafeInteger(r.verifiedCriteria) || r.verifiedCriteria < r.verifiedSubtasks) return 'evidence';
  try {
    const checked = verifiedStudioDeliveryCached(
      {
        kind: 'acceptance',
        longtermTaskId: taskId,
        longtermSubtaskId: stepId,
        evidence: [{ kind: 'file', uri: file.uri, primaryDeliverable: true, deliverySha256: r.sha256 }],
      },
      { needOutcome: true, existingOutcome: typeof r.outcome === 'string' ? r.outcome : undefined },
    );
    if (!checked) return 'evidence';
    const outcome = (typeof r.outcome === 'string' && r.outcome.trim()) || checked.outcome;
    return { path: checked.uri, ...(outcome && { outcome }),
      verifiedSubtasks: r.verifiedSubtasks, verifiedCriteria: r.verifiedCriteria };
  } catch (error) { return deliveryFailure(error, r.sha256); }
}

// Read only structured acceptance scopes, never infer sibling approval from labels.
function jointSteps(json: string): string[] {
  try {
    const options = JSON.parse(json);
    return [...new Set<string>(options.flatMap((o: { acceptSubtaskIds?: string[] }) =>
      Array.isArray(o.acceptSubtaskIds) ? o.acceptSubtaskIds.filter(id => typeof id === 'string') : []))];
  } catch { return []; }
}

function openJointSteps(db: SqliteDatabase) {
  return new Set(rows(db, "SELECT options_json FROM studio_decision_queue WHERE status IN ('queued','presenting') AND kind='acceptance'")
    .flatMap(row => jointSteps(row.options_json)));
}

// Match the task radar. A queued briefing supersedes its task's fallback.
function awaitingBrief(db: SqliteDatabase) {
  const covered = openJointSteps(db);
  // Focus can move to an active sibling while an earlier step still
  // needs its owner. Surface one uncovered wait per task, focus first.
  const seen = new Set<string>();
  return rows(db, `SELECT t.id,t.title,t.goal,t.stage,t.updated_at,s.id AS sub_id,s.title AS sub_title,
      s.wait_note,s.evidence_json,s.updated_at AS sub_at
    FROM long_term_tasks t LEFT JOIN long_term_subtasks s
      ON s.task_id=t.id AND ((t.stage='active' AND s.status='waiting_owner')
        OR (t.stage='defining' AND s.id=t.current_subtask_id))
    WHERE (t.stage='defining' OR (t.stage='active' AND s.id IS NOT NULL))
      AND NOT EXISTS (SELECT 1 FROM studio_decision_queue q WHERE q.status IN ('queued','presenting')
        AND (q.longterm_task_id=t.id OR q.orchestration_task_id IN
          (SELECT id FROM orchestration_tasks WHERE longterm_task_id=t.id)))
      AND NOT EXISTS (SELECT 1 FROM proactive_follow_ups f WHERE f.status IN ('queued','presenting')
        AND f.tier!='inform' AND f.promoted_task_id=t.id)
    ORDER BY t.id, CASE WHEN s.id=t.current_subtask_id THEN 0 ELSE 1 END, s.updated_at, s.id`
  ).filter(r => {
    if (covered.has(r.sub_id) || seen.has(r.id)) return false;
    seen.add(r.id);
    return true;
  });
}

// A retry can move a managed step to a new orchestration task. Check the
// latest attempt across all its dispatches before looking for a receipt.
function reviewHandoff(db: SqliteDatabase, task: Row, sub: TaskWorkerSubmission) {
  const [run, prior] = rows(db, `SELECT o.id AS job,o.origin,o.status AS job_status,o.twin_metabot_id,
      st.id AS step,st.status AS step_status,st.active_attempt_id,
      a.id,a.status,a.worker_metabot_id,a.worker_session_id,a.queued_at,a.started_at,a.finished_at
    FROM orchestration_tasks o JOIN orchestration_steps st ON st.task_id=o.id
    JOIN orchestration_attempts a ON a.step_id=st.id
    WHERE o.longterm_task_id=? AND o.longterm_subtask_id=?
    ORDER BY a.queued_at DESC,a.rowid DESC LIMIT 2`, [task.id,task.sub_id]);
  if (run?.status !== 'completed') return false;
  if (run.job_status === 'review') return true;

  // twin_task_accept can close the delegation before the owner sees the
  // managed step. Its append-only receipt names a step, not an attempt.
  const review = sub.twinVerification;
  if (run.job_status !== 'completed' || run.origin !== 'twin_delegate' || run.step_status !== 'completed'
      || (run.active_attempt_id && run.active_attempt_id !== run.id) || prior?.queued_at === run.queued_at
      || !sub.workerSessionId || run.worker_session_id !== sub.workerSessionId
      || Number(run.worker_metabot_id) !== sub.workerMetabotId || !review
      || Number(run.twin_metabot_id) !== review.metabotId || review.metabotId === sub.workerMetabotId) return false;
  const start = runTime(run.started_at || run.queued_at);
  const submitted = runTime(sub.submittedAt);
  const finish = runTime(run.finished_at);
  const checked = runTime(review.reviewedAt);
  if (!start || !submitted || !finish || !checked || start > submitted || submitted > finish || checked < submitted) return false;
  const [receipt] = rows(db, `SELECT created_at FROM orchestration_step_acceptances
    WHERE task_id=? AND step_id=? AND accepted_by_metabot_id=? ORDER BY created_at DESC LIMIT 1`,
  [run.job,run.step,review.metabotId]);
  return !!receipt && (runTime(receipt.created_at) ?? 0) >= finish;
}

// Legacy Studio could settle a single Worker review and leave its verified
// sibling without a handoff. The previous ruling never covers that sibling.
function ownerReviewGaps(db: SqliteDatabase) {
  const candidates = rows(db, `SELECT t.id,s.id AS sub_id,s.title,s.updated_at,s.submission_json,
      (SELECT MAX(COALESCE(q.resolved_at,q.updated_at)) FROM studio_decision_queue q
        JOIN long_term_subtasks prior ON prior.task_id=q.longterm_task_id AND prior.id=q.longterm_subtask_id
        WHERE q.longterm_task_id=t.id AND q.kind='acceptance' AND q.status='resolved'
          AND prior.status='accepted' AND prior.accepted_by='owner') AS ruled_at
    FROM long_term_tasks t
    JOIN long_term_subtasks s ON s.task_id=t.id AND s.status='in_progress'
    WHERE t.stage='active' AND t.origin_channel='studio' AND t.acceptance_delegate=0
      AND s.submission_json IS NOT NULL AND s.lease_attempt_id IS NULL
      AND EXISTS (SELECT 1 FROM long_term_subtasks f WHERE f.task_id=t.id
        AND f.status='pending' AND f.preferred_channel='owner_together')
      AND NOT EXISTS (SELECT 1 FROM long_term_subtasks other WHERE other.task_id=t.id AND other.id<>s.id
        AND other.status IN ('in_progress','waiting_owner','waiting_external','rejected'))
      AND NOT EXISTS (SELECT 1 FROM orchestration_tasks o LEFT JOIN orchestration_steps st ON st.task_id=o.id
        LEFT JOIN orchestration_attempts a ON a.step_id=st.id LEFT JOIN cowork_sessions w ON w.id=a.worker_session_id
        WHERE o.longterm_task_id=t.id AND (o.status='running' OR st.status IN ('queued','running')
          OR a.status IN ('queued','running','timed_out') OR w.status='running'))
      AND NOT EXISTS (SELECT 1 FROM cowork_sessions c WHERE c.status='running' AND c.id IN
        (t.definition_session_id,t.origin_session_id,(SELECT CASE WHEN json_valid(value) THEN json_extract(value,'$') END
          FROM kv WHERE key='studio_supervision_session:ltt:'||t.id)))
      AND NOT EXISTS (SELECT 1 FROM studio_decision_queue d WHERE d.status IN ('queued','presenting')
        AND (d.longterm_task_id=t.id OR d.longterm_subtask_id=s.id OR d.orchestration_task_id IN
          (SELECT id FROM orchestration_tasks WHERE longterm_task_id=t.id)))
      AND NOT EXISTS (SELECT 1 FROM proactive_follow_ups f WHERE f.status IN ('queued','presenting')
        AND f.tier!='inform' AND (f.promoted_task_id=t.id OR f.orchestration_task_id IN
          (SELECT id FROM orchestration_tasks WHERE longterm_task_id=t.id)))`);
  if (!candidates.length) return [];
  const covered = openJointSteps(db);
  return candidates.filter(r => {
    if (!r.ruled_at || covered.has(r.sub_id)) return false;
    try {
      const sub: TaskWorkerSubmission = JSON.parse(r.submission_json);
      return sub.outcome === 'ready_for_review' && !sub.blockers?.length
        && sub.twinVerification?.passed === true && !sub.twinVerification.invalidatedAt
        && reviewHandoff(db,r,sub);
    } catch { return false; }
  });
}

// Only interrupt the owner after both the current delegation and its
// task-specific supervisor failed. Never persist a synthetic owner decision.
function blockedTasks(db: SqliteDatabase) {
  return rows(db, `WITH attempts AS (
    SELECT t.id, sub.id AS sub_id, sub.title, a.status, a.error, a.finished_at,
      c.status AS worker_state, sup.last_turn_failed_at_ms AS failed_at,
      ROW_NUMBER() OVER (PARTITION BY t.id ORDER BY a.queued_at DESC,a.rowid DESC) AS position,
      MAX(CASE WHEN a.status IN ('running','queued') OR c.status='running' THEN 1 ELSE 0 END)
        OVER (PARTITION BY t.id) AS busy
    FROM long_term_tasks t
    JOIN long_term_subtasks sub ON sub.id=t.current_subtask_id AND sub.task_id=t.id
    JOIN kv k ON k.key='studio_supervision_session:ltt:'||t.id
    JOIN cowork_sessions sup ON sup.id=CASE WHEN json_valid(k.value) THEN json_extract(k.value,'$') END
    JOIN orchestration_tasks o ON o.longterm_task_id=t.id AND o.longterm_subtask_id=sub.id
    JOIN orchestration_steps st ON st.task_id=o.id
    JOIN orchestration_attempts a ON a.step_id=st.id
    LEFT JOIN cowork_sessions c ON c.id=a.worker_session_id
    WHERE t.stage='active' AND sub.status='in_progress' AND sup.status='error'
      AND NOT EXISTS (SELECT 1 FROM studio_decision_queue q WHERE q.status IN ('queued','presenting')
        AND (q.longterm_task_id=t.id OR q.orchestration_task_id IN
          (SELECT id FROM orchestration_tasks WHERE longterm_task_id=t.id)))
      AND NOT EXISTS (SELECT 1 FROM proactive_follow_ups f WHERE f.status IN ('queued','presenting')
        AND f.tier!='inform' AND f.promoted_task_id=t.id)
  ) SELECT * FROM attempts WHERE position=1 AND busy=0 AND status='failed'`)
    .filter(r => ms(r.finished_at) > 0 && ms(r.failed_at) >= ms(r.finished_at));
}

// A reminder is a delivery, never an owner decision. The event survives
// subsequent edits to the rule, including deletion of the run history.
function hasReminderEventsTable(db: SqliteDatabase): boolean {
  const columns = new Set(rows(db, 'PRAGMA table_info(notification_events)').map(r => r.name));
  return ['event_id','task_id','type','body','created_at','read_at'].every(k => columns.has(k));
}

function reminderEvents(db: SqliteDatabase) {
  if (!hasReminderEventsTable(db)) return [];
  return rows(db, `SELECT event_id,task_id,type,body,created_at,read_at FROM notification_events
    WHERE type IN ('scheduled.reminder','scheduled.reminder_preview')
    ORDER BY created_at DESC,event_id DESC LIMIT 200`);
}

export function unreadReminderCount(db: SqliteDatabase) {
  if (!hasReminderEventsTable(db)) return 0;
  const row = rows(db, `SELECT COUNT(*) AS count FROM notification_events
    WHERE type='scheduled.reminder' AND (read_at IS NULL OR read_at='' OR read_at=0)`)[0];
  return Number(row?.count ?? 0);
}

function readReminders(db: SqliteDatabase, processes: Map<string,ActivityProcess>,
  latest: Map<ActivityProcess,{id:string}>, zh: boolean): ActivityReminder[] {
  const notices: ActivityReminder[] = reminderEvents(db).map(e => ({
    eventId:e.event_id, taskId:e.task_id, at:ms(e.created_at), text:e.body,
    preview:e.type === 'scheduled.reminder_preview', unread:!e.read_at && e.type === 'scheduled.reminder',
  }));
  // Legacy one-shot reminders wrote the final words into a hidden session.
  // Recover only the bounded result of a recorded, automatic Studio fire.
  // Never rerun it, mark it unread, or reinterpret an arbitrary task prompt.
  const columns = new Set(rows(db, 'PRAGMA table_info(scheduled_task_runs)').map(r => r.name));
  if (!['id','task_id','finished_at','trigger_type','status','session_id'].every(k => columns.has(k))) return notices;
  for (const run of rows(db, `SELECT id,task_id,finished_at FROM scheduled_task_runs
      WHERE trigger_type='scheduled' AND status IN ('completed','success') AND session_id IS NOT NULL
      ORDER BY finished_at DESC LIMIT 200`)) {
    const p = processes.get('schedule:' + run.task_id);
    const s = p?.schedule;
    if (!p || latest.get(p)?.id !== run.id || s?.source !== 'studio' || !s.oneShot || !s.result || !s.lastAt ||
        s.lastAt !== ms(run.finished_at) || !/提醒|\bremind(?:er)?\b/i.test(p.title) ||
        !/^(?:⏰|🔔)/u.test(s.result) || notices.some(n => n.eventId === 'scheduled:' + run.id)) continue;
    notices.push({eventId:'scheduled:' + run.id,taskId:run.task_id,at:s.lastAt,
      preview:false, unread:false, text:excerpt(s.result,zh)});
  }
  return notices;
}

export function activityDecisionCount(db: SqliteDatabase): number {
  const [row] = rows(db, `SELECT (SELECT COUNT(*) FROM studio_decision_queue WHERE status IN ('queued','presenting')) +
    (SELECT COUNT(*) FROM proactive_follow_ups WHERE status IN ('queued','presenting') AND tier IN ('light_decision','task_proposal')) AS n`);
  const waits = awaitingBrief(db);
  const attention = new Set(waits.map(task => task.id));
  for (const task of blockedTasks(db)) attention.add(task.id);
  for (const task of ownerReviewGaps(db)) attention.add(task.id);
  return Number(row.n) + attention.size + collaborationOwnerCount(db) - collaborationMirrors(db).size;
}

// A manual re-run replaces the ledger's session id. Recover prior deliveries
// by provenance, using the generated title only to bound the message lookup.
function dailyDeliveries(db: SqliteDatabase, id?: string) {
  return rows(db, `SELECT session_id,report_date,completed_at,status FROM daily_report_runs
    WHERE session_id IS NOT NULL ${id ? 'AND session_id=?' : ''}
    UNION ALL
    SELECT s.id,substr(s.title,-10),s.created_at,'completed' FROM cowork_sessions s
    WHERE s.title GLOB '每日汇报 ????-??-??' ${id ? 'AND s.id=?' : ''}
      AND NOT EXISTS (SELECT 1 FROM daily_report_runs r WHERE r.session_id=s.id)
      AND EXISTS (SELECT 1 FROM cowork_messages m WHERE m.session_id=s.id
        AND m.type='assistant' AND m.metadata LIKE '%"origin":"daily_report"%')
    ORDER BY completed_at DESC`, id ? [id,id] : []);
}

export function isDailyReportSession(db: SqliteDatabase, id: string) {
  return !!id && dailyDeliveries(db, id).length > 0;
}

export function dailyReportSessionIds(db: SqliteDatabase) {
  return new Set(dailyDeliveries(db).map(r => r.session_id).filter(Boolean));
}

// Older releases kept the final report only in the review receipts. Require
// both a successful preview and a first-hand read cited by this exact review.
// Never interpret prose, filenames, or a session's last HTML tab as approval.
function reviewedReport(db: SqliteDatabase, submission: TaskWorkerSubmission): string | undefined {
  const review = submission.twinVerification;
  if (review?.passed !== true || review.invalidatedAt || !Array.isArray(review.checks)) return;
  const checked = new Set(review.checks.flatMap(c => Array.isArray(c?.evidence) ? c.evidence : [c])
    .filter(c => c?.passed === true && c.matched === true && !c.toolError &&
    typeof c.resultId === 'string' && c.resultId && typeof c.tool === 'string' && c.tool.toLowerCase() === 'read').map(c => c.resultId));
  const from = Date.parse(submission.submittedAt);
  const until = Date.parse(review.reviewedAt);
  if (!checked.size || typeof review.sessionId !== 'string' || !review.sessionId || !Number.isFinite(from) || !Number.isFinite(until) || until < from) return;
  const calls = new Map<string, { tool: string; file: string }>();
  const shown = new Set<string>();
  const verified = new Set<string>();
  // Bound the fallback to a single delivery window and return only tool metadata.
  const events = rows(db, `SELECT id,type,json_extract(metadata,'$.toolUseId') AS call_id,
    json_extract(metadata,'$.toolName') AS name, json_extract(metadata,'$.isError') AS failed,
    COALESCE(json_extract(metadata,'$.toolInput.file_path'), json_extract(metadata,'$.toolInput.path')) AS file
    FROM cowork_messages WHERE session_id=? AND created_at BETWEEN ? AND ?
      AND type IN ('tool_use','tool_result') AND json_valid(metadata)
    ORDER BY created_at DESC, rowid DESC LIMIT 257`, [review.sessionId, from, until]);
  if (events.length > 256) return; // A truncated window cannot prove uniqueness.
  for (const e of events.reverse()) {
    if (!e.call_id) continue;
    if (e.type === 'tool_use') {
      const file = localFilesystemPathFromArtifactRef(e.file);
      if (file && /\.html?$/i.test(file)) calls.set(e.call_id, { tool: e.name.toLowerCase(), file });
      continue;
    }
    const call = calls.get(e.call_id);
    calls.delete(e.call_id);
    if (!call || e.failed !== '0') continue;
    if (call.tool === 'bot_browser_preview_local') shown.add(call.file);
    if (call.tool === 'read' && checked.has(e.id)) verified.add(call.file);
  }
  const matches = [...verified].filter(file => shown.has(file));
  return matches.length === 1 ? matches[0] : undefined;
}

// Compatibility for unbound historical surf logs only. Match the original
// host envelope in both directions and never infer ownership from a title,
// proximity alone, or text elsewhere in a conversation. No history rewrites.
function legacySurfLogs(db: SqliteDatabase) {
  const firstLine = 'You are running an unattended MetaWeb surf session ("AI 冲浪") — the AI-internet equivalent of a human browsing the web after work. No user is watching: never ask questions, never wait for confirmation, and do not install any skills or packages during this session.\n';
  const matches = rows(db, `WITH candidates AS (
    SELECT r.id, s.id AS sid,
      count(*) OVER (PARTITION BY r.id) AS logs,
      count(*) OVER (PARTITION BY s.id) AS owners
    FROM (SELECT id,metabot_id,started_at,finished_at,session_id FROM metaweb_surf_runs
          ORDER BY started_at DESC LIMIT 300) r
    JOIN cowork_sessions s ON s.metabot_id=r.metabot_id AND s.hidden_from_session_list=1
      AND s.auto_origin='orchestration' AND s.created_at BETWEEN
        round((julianday(r.started_at)-2440587.5)*86400000) AND round((julianday(r.finished_at)-2440587.5)*86400000)
    JOIN cowork_messages m ON m.rowid=(
      SELECT rowid FROM cowork_messages WHERE session_id=s.id AND type='user'
      ORDER BY created_at,sequence,rowid LIMIT 1)
    WHERE r.session_id IS NULL AND instr(m.content,?)=1
      AND CASE WHEN json_valid(m.metadata) THEN json_extract(m.metadata,'$.sourceChannel')='orchestrator'
        AND json_extract(m.metadata,'$.externalConversationId') GLOB 'orchestrator:[0-9]*' END
      AND NOT EXISTS(SELECT 1 FROM metaweb_surf_runs x WHERE x.session_id=s.id)
  ) SELECT id,sid FROM candidates WHERE logs=1 AND owners=1`, [firstLine]);
  return new Map(matches.map(m => [m.id, m.sid]));
}

// Read the authoritative ledgers only. A transcript, a follow-up classifier and
// an unread event are not proof that a decision is still open.
export function readActivity(db: SqliteDatabase, userData: string, zh: boolean,
  isSessionActive?: (sessionId: string) => boolean,
  pendingChapterStart?: (sessionId: string) => number | undefined): ActivitySnapshot {
  const text = (en: string, cn: string) => zh ? cn : en;
  const tables = new Set(rows(db, "SELECT name FROM sqlite_master WHERE type='table'").map(r => r.name));
  const select = (table: string, fields: string, suffix = '') =>
    tables.has(table) ? rows(db, 'SELECT ' + fields + ' FROM ' + table + ' ' + suffix) : [];
  const responsibility = taskResponsibility(db);
  const actor = (id: string) => responsibility.agents.get(id)?.name || (id ? 'Bot #' + id : '');
  const all = new Map<string, ActivityProcess>();
  const linked = new Map<string, ActivityProcess>();
  const delegated = new Map<string, ActivityProcess>();
  const daily = new Map<string, ActivityDigest>();
  const sessionColumns = new Set(rows(db, 'PRAGMA table_info(cowork_sessions)').map(c => c.name));
  const studioFields = sessionColumns.has('assistant_mode') && sessionColumns.has('archived_at') ? ',assistant_mode,archived_at' : '';
  const activeStudio = new Map<number, { botId: number; actor: string }>();
  const backgroundSessions = select('cowork_sessions', 'id,title,auto_origin,session_type,status,metabot_id,updated_at,hidden_from_session_list' + studioFields,
    "WHERE session_type='browser' OR auto_origin IS NOT NULL");
  const executions = runLedger(backgroundSessions);
  // Keep the finish times locally until the delivered edition is known.
  // A process can run on both sides of the cutoff, even with a single log row.
  const finished = new Map<ActivityDigest['groups'][number], number[]>();
  const make = (kind: ActivityKind, id: string, title: string, at: number, state: string,
    origin = '', reason = '', name = ''): ActivityProcess => {
    const p: ActivityProcess = { id: kind + ':' + id, kind, title, at, state, origin, reason, actor: name,
      sessions: [], decisions: [], reports: [], logs: [] };
    all.set(p.id, p);
    return p;
  };
  function link(p: ActivityProcess, sid: string) {
    if (!sid || p.sessions.includes(sid)) return;
    p.sessions.push(sid);
    linked.set(sid, p);
  }
  function log(p: ActivityProcess, at: number, who: string, body: string, status = '') {
    p.at = Math.max(at, p.at);
    const entry = { at, actor: who, text: body.slice(0, 900), status };
    p.logs.push(entry);
    return entry;
  }
  function report(p: ActivityProcess, file: string, at: number, label: string, source?: ActivityProcess['reports'][number]['source']) {
    file = localFilesystemPathFromArtifactRef(file) ?? '';
    if (!file || !path.isAbsolute(file) || /^[\\/]{2}/.test(file) || !/\.html?$/i.test(file)) return;
    const prior = p.reports.find(r => r.path === file);
    if (!prior) p.reports.push({ path: file, at, label, source });
    else {
      // A reused path keeps the strongest provenance, independent of row order.
      const priority = { accepted: 5, restored: 4, reviewed: 3, decision: 2, pastDecision: 1 };
      if (source && (!prior.source || priority[source] > priority[prior.source] || (source === prior.source && at > prior.at))) {
        Object.assign(prior, { at, label, source });
      }
    }
  }
  function recordRun(p: ActivityProcess, at: number, status: string) {
    if (!at || status === 'running') return;
    const day = dayOf(at);
    const digest: ActivityDigest = daily.get(day) ?? { day, at, groups: [] };
    digest.at = Math.max(digest.at, at);
    let g = digest.groups.find(group => group.id === p.id);
    // Sources are ordered newest first, so the first state is the latest.
    if (!g) {
      g = { id: p.id, runs: 0, failures: 0, latest: status };
      digest.groups.push(g);
      finished.set(g, []);
    }
    g.runs++;
    finished.get(g)?.push(at);
    if (['failed', 'error', 'timed_out', 'crashed', 'timeout'].includes(status)) g.failures++;
    daily.set(day, digest);
  }

  const parents = new Map<string,string>();
  const stepOwners = new Map<string,string>();
  const unfinished = new Set<string>();
  // Match the grant to the original request. The ordinary delegate switch
  // alone does not authorize a Twin to sign off on the final delivery.
  const grants = new Map(select('long_term_local_grants',
    'g.task_id, g.final_subtask_id, (g.revoked_at IS NULL AND t.acceptance_delegate=1) AS enabled',
    'g JOIN long_term_tasks t ON t.id=g.task_id AND t.origin_message_id=g.origin_message_id')
    .map(g => [g.task_id, g]));
  // A single owner session spans chapters. Attribute work at the original
  // request, never at the subsequent handoff, review, or completion time.
  const chapters = new Map<string, number>();
  if (tables.has('cowork_session_chapters') && tables.has('long_term_tasks') && tables.has('cowork_messages')) {
    for (const row of rows(db, `SELECT t.id, m.session_id, m.created_at, c.started_at, MAX(c.chapter_index) AS chapter
      FROM long_term_tasks t
      JOIN cowork_messages m ON m.id=t.origin_message_id AND m.session_id=t.origin_session_id AND m.type='user'
      JOIN cowork_session_chapters c ON c.session_id=m.session_id AND c.started_at <= m.created_at
        AND (c.ended_at IS NULL OR m.created_at < c.ended_at)
      WHERE t.origin_channel='studio' GROUP BY t.id`)) {
      // During card generation the old chapter is still open in SQLite.
      // Withhold only the provisional label, never the live task or older work.
      const pending = pendingChapterStart?.(row.session_id);
      if (pending != null && Number(row.created_at) >= pending && Number(row.started_at) < pending) continue;
      if (Number(row.chapter)>0) chapters.set(row.id, Number(row.chapter));
    }
  }
  const taskStudio = new Map<string,string>();
  for (const t of select('long_term_tasks', 'id,parent_task_id,title,goal,stage,updated_at,definition_session_id,plan_artifact_uri')) {
    if (t.parent_task_id) parents.set(t.id,t.parent_task_id);
    const p = make('task', t.id, t.title, ms(t.updated_at), t.stage, 'Studio', t.goal);
    if (chapters.has(t.id)) p.studioChapter = chapters.get(t.id);
    const grant = grants.get(t.id);
    if (p.state === 'active' && grant) p.localGrant = grant.enabled === '1' ? 'active' : 'revoked';
    link(p, t.definition_session_id);
    if (t.definition_session_id) taskStudio.set(p.id, t.definition_session_id);
    report(p, t.plan_artifact_uri, p.at, t.title);
  }
  for (const t of select('task_session_links', 'task_id,session_id')) {
    const p = all.get('task:' + t.task_id);
    if (p) link(p, t.session_id);
  }
  const submissionsByStep = new Map<string, TaskWorkerSubmission>();
  const stepTitles = new Map<string, string>();
  const previousDeliveries = new Set<string>();
  for (const prior of select('long_term_delivery_history',
    `subtask_id, json_extract(submission_json, '$.workerSessionId') AS session_id,
      json_extract(submission_json, '$.workerMetabotId') AS bot_id`, 'WHERE json_valid(submission_json)')) {
    if (prior.session_id) previousDeliveries.add(JSON.stringify([prior.subtask_id, prior.bot_id, prior.session_id]));
  }
  const late = new Set<string>();
  // Do not let unrelated events age a late submission out of the timeline.
  for (const e of select('long_term_events', 'subtask_id,substr(detail,1,256) AS detail', "WHERE kind='late_submission'")) {
    const source = e.detail.match(/^\[([^\]]+)\]/)?.[1];
    if (source && source !== 'unbound') late.add(JSON.stringify([e.subtask_id,source]));
  }
  const acceptedFiles = new Map<string,string>();
  const bindings = new Map<string, string>();
  const discarded = new Set<string>();
  const waitNotes = new Map<string, { at: number; text: string }>();
  const activeProposals = new Map<string,string>();
  for (const t of select('long_term_subtasks', 'id,task_id,title,session_id,updated_at,wait_note,status,accepted_by,evidence_json,submission_json,'+responsibility.fields)) {
    const p = all.get('task:' + t.task_id);
    if (!p) continue;
    link(p, t.session_id);
    stepOwners.set(t.id, t.task_id);
    responsibility.step(p.id,t);
    const steps = p.steps ??= { total: 0, accepted: 0, skipped: 0 };
    steps.total++;
    if (t.status === 'accepted') steps.accepted++;
    if (t.status === 'skipped') {
      steps.skipped++;
      discarded.add(t.id);
    }
    if (t.wait_note) waitNotes.set(t.id, {at:ms(t.updated_at), text:t.wait_note});
    if (t.status === 'waiting_owner' && t.wait_note?.startsWith('acceptance proposed: ')) {
      activeProposals.set(t.id, t.wait_note.slice('acceptance proposed: '.length));
    }
    if (!['accepted','skipped'].includes(t.status) && p.state !== 'cancelled') unfinished.add(p.id);
    stepTitles.set(t.id, t.title);
    let submission: TaskWorkerSubmission | undefined;
    if (t.submission_json) {
      p.deliveryTaskId = t.task_id;
      try { submission = JSON.parse(t.submission_json); } catch { /* Unreadable legacy submission. */ }
      if (submission) submissionsByStep.set(t.id, submission);
    }
    log(p, ms(t.updated_at), t.title, t.wait_note, t.status);
    let pinned = false;
    if (t.status === 'accepted') {
      try {
        const evidence: LongTermEvidence[] = JSON.parse(t.evidence_json);
        const current = evidence.find(e => e?.acceptedReport === true && e.kind === 'file');
        if (current && 'twinLocalReceipt' in current) {
          // A local receipt is never an owner ruling. Suppress fallback to
          // another file if the authorization or accepted bytes cannot be verified.
          pinned = true;
          const grant = grants.get(t.task_id);
          if (p.state !== 'done' || t.accepted_by !== 'twin') {
            flagDelivery(p, 'evidence');
            continue;
          }
          if (grant?.enabled !== '1' || grant.final_subtask_id !== t.id) {
            flagDelivery(p, 'authorization');
            continue;
          }
          const receipt = verifiedLocalFile(current, t.task_id, t.id);
          if (typeof receipt === 'string') {
            flagDelivery(p, receipt);
            continue;
          }
          p.twinAcceptance = receipt;
          report(p, receipt.path, ms(t.updated_at), t.title, 'accepted');
        } else if (current) {
          // A legacy Twin could pin an accepted report by claiming chat
          // approval. Keep the file, but never attest to an absent receipt.
          if (p.state === 'done' && t.accepted_by === 'twin' && !current.acceptedDecisionId
              && tables.has('cowork_messages')) {
            const request = rows(db, `SELECT substr(m.content,1,128) AS marker FROM long_term_tasks l
              JOIN cowork_messages m ON m.id=l.origin_message_id AND m.session_id=l.definition_session_id
              WHERE l.id=? AND m.type='user'`, [t.task_id])[0];
            if (request && hasLocalAcceptanceMarker(request.marker)) p.unverifiedReport = current.uri;
          }
          if (current.acceptedDecisionId) acceptedFiles.set(current.acceptedDecisionId,current.uri);
          report(p, current.uri, ms(t.updated_at), t.title, 'accepted');
          pinned = true;
        }
      } catch { /* Legacy evidence can contain unstructured entries. */ }
      if (!pinned && submission && p.state === 'done' && tables.has('cowork_messages')) {
        const file = reviewedReport(db, submission);
        if (file) report(p, file, ms(t.updated_at), t.title, 'reviewed');
      }
    }
    for (const file of evidencePaths(t.evidence_json)) report(p, file, ms(t.updated_at), t.title);
  }
  // The supervisor can start before its first task_session_links entry.
  const prefix = 'studio_supervision_session:ltt:';
  const supervisors = new Map<string,ActivityProcess | 'studio' | null>();
  const supervisorOrigins = new Map(select('kv', "key,CASE WHEN json_valid(value) THEN json_extract(value,'$') END AS origin",
    "WHERE key GLOB 'studio_supervision_origin:*'").map(r => [r.key.slice('studio_supervision_origin:'.length),r.origin]));
  const sessionIndex = new Map(backgroundSessions.map(s => [s.id,s]));
  const legacySupervisors = new Set<string>();
  for (const entry of select('kv', 'key,value', "WHERE key GLOB 'studio_supervision_session:ltt:*' OR key GLOB 'studio_supervision_session:studio:*'")) {
    const p = entry.key.startsWith(prefix) ? all.get('task:' + entry.key.slice(prefix.length)) : undefined;
    try {
      const sid: unknown = JSON.parse(entry.value);
      if (typeof sid !== 'string' || !sid) continue;
      // Keep Studio-only supervision independent of unrelated requests in
      // that same Studio. Ambiguous bindings must not assert an owner.
      supervisors.set(sid,supervisors.has(sid) ? null : p ?? (entry.key.startsWith(prefix) ? null : 'studio'));
    } catch { /* Ignore stale settings. */ }
  }
  for (const [sid,owner] of supervisors) {
    if (!owner || owner === 'studio') continue;
    const s = sessionIndex.get(sid);
    if (!s || s.session_type !== 'standard' || s.auto_origin !== 'orchestration') continue;
    if (s.hidden_from_session_list !== '1') {
      // Pre-bot history can have a single task mapping but no actor. Preserve
      // its historical grouping without inventing a verified execution.
      if (!s.metabot_id && !taskStudio.get(owner.id) && !supervisorOrigins.has(sid)) {
        link(owner,sid);
        continue;
      }
      // Older supervisors lacked the hidden flag. Require the reverse binding
      // to the same task's actual Studio and Twin. Never repair on read.
      const origin = supervisorOrigins.get(sid);
      const studio = origin && sessionIndex.get(origin);
      if (!studio || origin !== taskStudio.get(owner.id) || studio.session_type !== 'browser'
        || studio.assistant_mode !== '1' || studio.auto_origin || studio.metabot_id !== s.metabot_id
        || !responsibility.agents.get(s.metabot_id)?.twin || s.archived_at || !s.title.startsWith('[督办] ')) continue;
      if (tables.has('cowork_conversation_mappings') && rows(db,
        "SELECT 1 FROM cowork_conversation_mappings WHERE cowork_session_id=? AND channel LIKE 'im:%' LIMIT 1",[sid]).length) continue;
      legacySupervisors.add(sid);
    }
    link(owner,sid);
  }
  // Collapse only identical retries within a minute, before clipping display text.
  const submissions = new Map<string, number>();
  const revisions = new Map<string, number>();
  const ownerResumes = new Map<string, ActivityLog[]>();
  for (const e of select('long_term_events', "task_id,subtask_id,actor,kind,CASE WHEN kind IN ('submitted','unblocked') THEN detail ELSE substr(detail,1,700) END AS detail,created_at", 'ORDER BY id DESC LIMIT 1500')) {
    const p = all.get('task:' + e.task_id);
    if (!p) continue;
    const at = ms(e.created_at);
    if (e.kind === 'assigned' && e.actor === 'twin') {
      const m = /^revising v(\d+) · assigned to bot #(\d+) \(attempt ([\w-]+)\)$/.exec(e.detail);
      if (m) revisions.set(JSON.stringify([e.subtask_id,m[2],m[3]]),Number(m[1]));
    }
    // The current subtask already contributes its wait note. Preserve any
    // older owner handoff, even when the wording happened to be identical.
    const note = e.kind === 'waiting' && waitNotes.get(e.subtask_id);
    if (note && note.at === at && ['owner: ', 'external: '].some(prefix =>
      (prefix + note.text).slice(0,700) === e.detail)) continue;
    if (e.kind === 'submitted' && e.subtask_id && e.detail && at) {
      const key = JSON.stringify([e.task_id,e.subtask_id,e.actor,e.detail]);
      const last = submissions.get(key);
      if (last && Math.abs(last - at) < 60_000) continue;
      submissions.set(key, at);
    }
    // A session link may move updated_at forward after a proposal. Keep
    // both timestamps, but show the full note only on the waiting step.
    // Events are newest first. Never collapse a previous round of review.
    if (e.kind === 'proposed' && activeProposals.has(e.subtask_id)) {
      const summary = activeProposals.get(e.subtask_id);
      activeProposals.delete(e.subtask_id);
      if (summary && summary === e.detail && e.detail.length < 700) {
        log(p, at, e.actor, text('Submitted for review','已提交验收'));
        continue;
      }
    }
    const entry = log(p, at, e.actor, e.detail.slice(0,700) || e.kind);
    if (e.kind === 'unblocked' && e.actor === 'owner' && e.subtask_id && e.detail && at) {
      const key = JSON.stringify([e.task_id,e.subtask_id,e.detail]);
      if (!ownerResumes.has(key)) ownerResumes.set(key, []);
      ownerResumes.get(key)!.push(entry);
    }
  }
  for (const t of select('orchestration_tasks', 'id,owner_intent,source_session_id,twin_metabot_id,status,origin,updated_at,longterm_task_id,longterm_report_session_id,longterm_subtask_id')) {
    const parent = all.get('task:' + t.longterm_task_id);
    const p = parent ?? make('orchestration', t.id, t.owner_intent, ms(t.updated_at), t.status,
      t.origin === 'twin_delegate' ? 'Twin' : 'Studio', '', actor(t.twin_metabot_id));
    delegated.set(t.id, p);
    responsibility.delegate(p.id,t.twin_metabot_id);
    if (parent) (parent.aliases ??= []).push('orchestration:' + t.id);
    if (stepOwners.get(t.longterm_subtask_id) === t.longterm_task_id) bindings.set(t.id, t.longterm_subtask_id);
    if (parent && ['review','planning','running'].includes(t.status)) unfinished.add(p.id);
    // Retiring a review on restart is bookkeeping. The original skip and
    // the Worker attempt stay in the timeline, without re-dating the result.
    const retired = parent?.state === 'done' && t.origin === 'twin_delegate' && t.status === 'cancelled'
      && discarded.has(bindings.get(t.id) ?? '');
    if (parent && !retired) log(p, ms(t.updated_at), 'Twin', t.owner_intent, t.status);
    link(p, t.source_session_id);
    link(p, t.longterm_report_session_id);
  }
  const interrupted = new Map<string, number>();
  if (tables.has('orchestration_steps') && tables.has('orchestration_attempts')) {
    // The same managed subtask can be dispatched on a fresh orchestration
    // step after review. Group only validated bindings, before folding families.
    const attempts = new Map<string, { run: ActivityRun; queued: number }[]>();
    for (const r of rows(db, 'SELECT s.task_id,s.id AS step_id,s.title,s.status,s.updated_at,a.id AS attempt_id,a.worker_metabot_id,a.worker_session_id,a.status AS run_status,a.error,a.started_at,a.finished_at,a.queued_at FROM orchestration_steps s LEFT JOIN orchestration_attempts a ON a.step_id=s.id')) {
      const p = delegated.get(r.task_id);
      if (!p) continue;
      // Preserve the raw attempt in SQLite. Exiting the host is distinct
      // from both a Worker failure and a cancellation by the owner.
      const exited = r.run_status === 'failed' && (r.error === 'WORKER_SESSION_STOPPED: app shutdown'
        || r.error === 'RECOVERED_AFTER_RESTART');
      const runState = exited ? 'interrupted' : r.run_status;
      const reason = exited ? text('The desktop closed during this run.', '应用退出，本次执行中断。') : r.error;
      log(p, ms(r.finished_at || r.queued_at || r.updated_at), actor(r.worker_metabot_id) || 'Twin',
        [r.title, reason].filter(Boolean).join(' · '), runState || r.status);
      if (r.attempt_id) {
        const startedAt = runTime(r.started_at);
        const endedAt = runTime(r.finished_at);
        const queued = runTime(r.queued_at);
        const step = bindings.get(r.task_id);
        const revisesVersion = revisions.get(JSON.stringify([step,r.worker_metabot_id,r.attempt_id]));
        const run: ActivityRun = {
          revisesVersion,
          id:'worker:' + r.attempt_id, kind:'worker', stepId:r.step_id,
          taskId:p.kind === 'task' ? p.id.slice(5) : undefined,
          state:runState, startedAt, endedAt, at:endedAt ?? startedAt ?? queued ?? 0,
          botId:Number(r.worker_metabot_id) || undefined, actor:actor(r.worker_metabot_id),
          title:revisesVersion
            ? text('Revise v' + revisesVersion, '修订第 ' + revisesVersion + ' 版') + ' · ' + excerpt(p.title,zh)
            : excerpt((step && stepTitles.get(step)) || r.title,zh) || text('Worker execution','Worker 执行'),
          detail:excerpt(reason,zh) || undefined,
        };
        executions.add(p, run, r.worker_session_id);
        if (step) {
          const group = attempts.get(step) ?? [];
          group.push({ run, queued: queued ?? 0 });
          attempts.set(step, group);
        }
      }
      if (p.kind === 'task' && r.worker_metabot_id) {
        const live = ['running','queued'].includes(r.run_status);
        const state = runState !== 'completed' ? runState :
          ['waiting_input','completed','failed','cancelled'].includes(r.status) ? r.status : 'review';
        if (live || state === 'waiting_input') unfinished.add(p.id);
        const step = bindings.get(r.task_id);
        const entry = step && submissionsByStep.get(step);
        const owns = entry && entry.workerSessionId && entry.workerSessionId === r.worker_session_id &&
          String(entry.workerMetabotId) === r.worker_metabot_id;
        const verified = owns && entry.twinVerification?.passed === true && !entry.twinVerification.invalidatedAt;
        const prior = previousDeliveries.has(JSON.stringify([step,r.worker_metabot_id,r.worker_session_id]));
        const delayed = [r.attempt_id, r.worker_session_id].some(id => late.has(JSON.stringify([step,id])));
        const name = actor(r.worker_metabot_id);
        (p.workers ??= []).push({ taskId: p.id.slice(5), name, botId: Number(r.worker_metabot_id),
          submission: !step ? undefined : discarded.has(step) && !live ? 'discarded' : owns ? (verified ? 'verified' : 'submitted')
            : prior ? 'superseded' : delayed ? 'late' : r.run_status === 'completed' ? 'missing' : undefined,
          title: stepTitles.get(step ?? '') || (r.title !== name ? r.title : ''), runState, state, at: ms(r.finished_at || r.queued_at || r.updated_at) });
      }
      link(p, r.worker_session_id);
    }
    // Completion order can differ from dispatch order. Do not guess from
    // the title, display order or a UUID when the timeline is ambiguous.
    for (const [step,group] of attempts) {
      if (group.some(a => !a.queued)) continue;
      group.sort((a,b) => a.queued - b.queued);
      if (group.some((a,i) => i > 0 && a.queued === group[i-1].queued)) continue;
      const last = group[group.length - 1].run;
      if (last.state === 'interrupted' && last.botId) interrupted.set(step, last.botId);
      if (group.length < 2) continue;
      group.forEach(({run},i) => {
        run.attemptNumber = i + 1;
        if (run.state === 'interrupted' && i + 1 < group.length) {
          run.continuedByRunId = group[i + 1].run.id;
          run.detail = text('Desktop closed. Continued in attempt ' + (i + 2) + '.', '应用退出，已在第 ' + (i + 2) + ' 次执行中接续。');
        }
      });
    }
  }

  const studioSessions = new Set(backgroundSessions
    .filter(s => s.session_type === 'browser' && !s.auto_origin).map(s => s.id));
  const hiddenSources = new Map(backgroundSessions
    .filter(s => s.hidden_from_session_list === '1' && s.auto_origin === 'orchestration')
    .map(s => [s.id, s.metabot_id]));
  const surfSessions = new Set<string>();
  const contexts = readScheduleContexts(db, zh);
  const origins = {
    surf: text('Surf', '冲浪'), dream: text('Dream practice', '梦境练习'), studio: 'Studio',
    chat: text('Local conversation', '本地对话'), a2a: text('Online conversation', '线上对话'),
    human: text('Owner scheduled', '用户设定'), other: text('Other source', '其他来源'),
    unknown: text('Unknown origin', '来源未记录'),
  };
  const automatic = new Set<string>();
  const schedules = new Map<string, { process: ActivityProcess; bot: string; target: string }>();
  const sources = new Map<ActivityProcess,string>();
  type Run = { id: string; process: ActivityProcess; start: number; at: number; status: string };
  const runsBySession = new Map<string,Run[]>();
  const latestByTask = new Map<ActivityProcess,Run>();
  const today = new Date().toISOString().slice(0,10);
  for (const t of select('scheduled_tasks', 'id,name,metabot_id,origin,origin_session_id,target_session_id,exit_condition,max_fires,fire_count,enabled,expires_at,next_run_at_ms,running_at_ms,updated_at,last_run_at_ms')) {
    const context = contexts.get(t.id);
    const live = liveSchedule({enabled:Number(t.enabled), expires_at:t.expires_at,
      running_at_ms:Number(t.running_at_ms), next_run_at_ms:Number(t.next_run_at_ms),
      fire_count:Number(t.fire_count), max_fires:t.max_fires ? Number(t.max_fires) : null},today);
    if (context) {
      if (Number(t.metabot_id) > 0) context.botId = Number(t.metabot_id);
      context.live = live;
    }
    const source = context?.source ?? (t.origin === 'human' ? 'human' : 'unknown');
    // Legacy agent-created rows often lack provenance. Keep them in the
    // rollup without labelling an explicit Studio or chat request autonomous.
    if (context?.autonomous || (t.origin === 'agent' && !['studio','chat','human','a2a'].includes(source))) automatic.add(t.id);
    const origin = t.origin === 'agent' && source === 'unknown'
      ? text('Bot created · origin unknown', 'Bot 创建 · 来源未记录') : origins[source];
    const p = make('schedule', t.id, t.name, Math.max(ms(t.updated_at), ms(t.last_run_at_ms)),
      t.running_at_ms ? 'running' : live ? 'scheduled' : 'stopped',
      origin, context?.purpose || text('No purpose recorded', '未记录具体原因'), actor(t.metabot_id));
    p.schedule = context;
    schedules.set(t.id, {process:p, bot:t.metabot_id, target:t.target_session_id});
    if (context?.source === 'surf') {
      // This hidden orchestrator is the surf that spawned the task, not
      // another assignment or the latest surf by this Bot.
      if (t.metabot_id && hiddenSources.get(t.origin_session_id) === t.metabot_id && !linked.has(t.origin_session_id)) {
        surfSessions.add(t.origin_session_id);
        context.sourceSessionId = t.origin_session_id;
      }
    } else if (t.origin_session_id) sources.set(p,t.origin_session_id);
    p.next = live && t.enabled === '1' ? ms(t.next_run_at_ms) : 0;
    p.stop = [t.exit_condition, t.max_fires && (t.fire_count + '/' + t.max_fires + text(' runs', ' 次'))].filter(Boolean).join(' · ');
  }
  const fires = select('scheduled_task_runs', 'id,task_id,session_id,status,started_at,finished_at,error,skip_reason',
    "WHERE status='running' OR rowid IN (SELECT rowid FROM scheduled_task_runs ORDER BY started_at DESC,rowid DESC LIMIT 5000) ORDER BY started_at DESC,rowid DESC");
  // The cap bounds snapshot size, not ownership. A hidden earlier execution
  // on the same seat could overlap one retained in the snapshot.
  const clippedSeats = new Set<string>();
  if (fires.length >= 5000) {
    const counts = new Map<string,number>();
    for (const r of fires) if (r.session_id && r.status !== 'skipped') {
      counts.set(r.session_id,(counts.get(r.session_id) ?? 0) + 1);
    }
    for (const r of rows(db, `SELECT session_id,COUNT(*) AS n FROM scheduled_task_runs
      WHERE session_id IS NOT NULL AND status!='skipped' GROUP BY session_id HAVING COUNT(*)>1`)) {
      if (Number(r.n) > (counts.get(r.session_id) ?? 0)) clippedSeats.add(r.session_id);
    }
  }
  for (const r of fires) {
    const rule = schedules.get(r.task_id);
    if (!rule) continue;
    const p = rule.process;
    const at = ms(r.finished_at || r.started_at);
    executions.add(p, {
      id:'run:' + r.id, kind:'schedule', title:excerpt(p.title,zh) || text('Scheduled run','定时执行'),
      at, state:r.status, startedAt:runTime(r.started_at), endedAt:runTime(r.finished_at),
      actor:p.actor, botId:Number(rule.bot) || undefined, detail:excerpt(r.error || r.skip_reason,zh) || undefined,
    }, r.session_id, r.session_id === rule.target || clippedSeats.has(r.session_id));
    if (p.logs.length < 60) log(p, at, p.actor, r.error || r.skip_reason || p.title, r.status);
    const run = { id:r.id, process:p, start:ms(r.started_at), at, status:r.status };
    if (!latestByTask.has(p)) latestByTask.set(p,run);
    // A schedule can target an existing Studio thread. It never takes
    // ownership of the conversation or of its unrelated transcript.
    if (r.session_id && !studioSessions.has(r.session_id)) {
      link(p, r.session_id);
      const runs = runsBySession.get(r.session_id) ?? [];
      runs.push(run);
      runsBySession.set(r.session_id, runs);
    }
    if (automatic.has(r.task_id)) recordRun(p, at, r.status);
  }
  const surfBinding = tables.has('metaweb_surf_runs')
    && rows(db, 'PRAGMA table_info(metaweb_surf_runs)').some(c => c.name === 'session_id');
  const dreamFields = new Set(tables.has('metabot_dream_runs')
    ? rows(db,'PRAGMA table_info(metabot_dream_runs)').map(c=>c.name) : []);
  const dreamDates = new Set<string>();
  const priorDreams = dreamFields.has('prior_attempts')
    ? `UNION ALL SELECT d.id,d.metabot_id,json_extract(a.value,'$.status'),json_extract(a.value,'$.start'),
         json_extract(a.value,'$.end'),NULL,d.dream_date FROM metabot_dream_runs d,
         json_each(CASE WHEN json_valid(d.prior_attempts) THEN d.prior_attempts ELSE '[]' END) a`
    : '';
  for (const kind of ['dream', 'surf'] as const) {
    const table = kind === 'dream' ? 'metabot_dream_runs' : 'metaweb_surf_runs';
    if (!tables.has(table)) continue;
    const history = kind === 'dream'
      ? `SELECT id,metabot_id,status,started_at,completed_at AS finished_at,error${dreamFields.has('dream_date') ? ',dream_date' : ''}
         FROM metabot_dream_runs ${priorDreams}`
      : `SELECT id,metabot_id,status,started_at,finished_at,error,trigger,substr(briefing_markdown,1,600) AS brief${surfBinding ? ',session_id' : ''}
         FROM metaweb_surf_runs`;
    const runs = rows(db,`SELECT * FROM (
      SELECT *,row_number() OVER (ORDER BY started_at DESC) AS rn FROM (${history})
    ) WHERE rn<=300 OR status='running' ORDER BY rn`);
    const legacy = kind === 'surf' && surfBinding && hiddenSources.size && tables.has('cowork_messages')
      && runs.some(r => !r.session_id && r.finished_at) ? legacySurfLogs(db) : undefined;
    for (const r of runs) {
      const at = ms(r.finished_at || r.started_at);
      const state = r.status;
      if (kind === 'dream' && r.status === 'terminal-failed') r.status = 'failed';
      if (kind === 'dream' && r.dream_date) dreamDates.add(r.metabot_id+'/'+r.dream_date);
      const label = kind === 'dream' ? text('Dream', '梦境') : text('Surf', '冲浪');
      const p = all.get(kind + ':' + r.metabot_id) ?? make(kind, r.metabot_id, actor(r.metabot_id) + ' · ' + label, at, r.status, label, '', actor(r.metabot_id));
      const sid = r.session_id || legacy?.get(r.id);
      const bound = sid && r.metabot_id && hiddenSources.get(sid) === r.metabot_id && !linked.has(sid) ? sid : undefined;
      if (bound) link(p, bound);
      // Dream retries keep the same row ID and archive the prior start time.
      executions.add(p, {
        id:kind === 'dream' ? 'dream:' + r.id + ':' + r.started_at : 'surf:' + r.id,
        kind, state, at, title:label, actor:p.actor, botId:Number(r.metabot_id) || undefined,
        startedAt:runTime(r.started_at), endedAt:runTime(r.finished_at),
        detail:excerpt(r.error || r.trigger || r.dream_date || '',zh) || undefined,
      },bound);
      log(p, at, p.actor, r.error || r.brief || r.trigger || label, r.status);
      recordRun(p, at, r.status);
    }
  }
  // A proposal has no scheduled task until approval. Keep its disposition
  // with the originating dream. Reviews are not additional runs or decisions.
  if (tables.has('twin_activity_reviews')) {
    const items = rows(db,`
      SELECT p.metabot_id AS bot,p.title,p.risk_class AS risk,p.rationale,coalesce(v.reviewed_at,p.created_at) AS at_ms,
        v.disposition,v.twin_id,v.reason,v.conclusion,v.retry_at,'dream:'||p.metabot_id AS process,
        p.created_at AS source_at
      FROM dream_practice_proposals p LEFT JOIN twin_activity_reviews v
        ON v.source='proposal' AND v.source_id=CAST(p.id AS TEXT) AND v.bot_id=p.metabot_id
      WHERE p.scheduled_task_id IS NULL AND p.risk_class IN ('interact_local','chain_write')
        AND ((p.status='pending' AND p.created_at>=?) OR (p.status='rejected' AND v.disposition IN ('guidance','archive')))
      UNION ALL
      SELECT v.bot_id,t.name,'hint','',v.reviewed_at,v.disposition,v.twin_id,v.reason,v.conclusion,
        v.retry_at,'schedule:'||t.id,r.finished_at
      FROM twin_activity_reviews v JOIN scheduled_task_runs r ON v.source='run' AND v.source_id=r.id
        JOIN scheduled_tasks t ON t.id=r.task_id AND v.bot_id=t.metabot_id
      WHERE v.disposition!='retry' OR EXISTS (SELECT 1 FROM cowork_sessions s WHERE s.id=r.session_id
        AND s.follow_up_state='pending' AND s.follow_up_source='cerebellum')
      ORDER BY at_ms DESC LIMIT 300`, [Date.now() - 3*86_400_000]);
    for (const r of items) {
      const p = all.get(r.process);
      if (!p) continue;
      const state = r.disposition === 'retry' ? (r.retry_at ? 'retry' : 'unresolved')
        : r.disposition === 'guidance' || r.disposition === 'archive' ? r.disposition : 'pending';
      const reviewed = state === 'guidance' || state === 'archive';
      const at = ms(r.at_ms);
      (p.reviews ??= []).push({
        at, disposition:state, reviewer:actor(r.twin_id) || 'Twin',
        title:excerpt(r.title,zh) || text('Background review','自主活动复核'),
        risk:r.risk==='hint' ? 'hint' : r.risk==='chain_write' ? 'chain_write' : 'interact_local',
        reason:excerpt(r.reason || r.rationale,zh), conclusion:excerpt(r.conclusion,zh),
      });
      p.at = Math.max(p.at,at);
      const group = daily.get(dayOf(ms(r.source_at)))?.groups.find(g => g.id===p.id);
      if (group && reviewed) group.reviewed = (group.reviewed ?? 0)+1;
    }
  }
  for (const s of backgroundSessions) {
    // Studio sessions are reused across unrelated goals. Report live presence
    // once per Twin, even before task creation, without attributing an old task.
    if (isSessionActive && s.session_type === 'browser' && s.assistant_mode === '1'
      && !s.auto_origin && !s.archived_at && s.hidden_from_session_list !== '1') {
      const bot = responsibility.agents.get(s.metabot_id);
      if (bot?.twin && !activeStudio.has(bot.botId) && isSessionActive(s.id)) {
        activeStudio.set(bot.botId, { botId: bot.botId, actor: bot.name });
      }
    }
    let p = linked.get(s.id);
    if (!p && !surfSessions.has(s.id)) {
      const studio = s.session_type === 'browser' && !s.auto_origin;
      const kind = studio ? 'studio' : s.auto_origin === 'schedule' ? 'schedule' : s.auto_origin === 'orchestration' ? 'orchestration' : 'supervision';
      p = make(kind, 'session:' + s.id, s.title, ms(s.updated_at), s.status, studio ? 'Studio' : text('Run history', '历史执行'), '', actor(s.metabot_id));
      link(p, s.id);
    }
    // A supervisor reuses a dedicated session across turns. Its latest status
    // is observable, but the session lifetime is not a per-turn log window.
    const owner = supervisors.get(s.id);
    if (p && s.metabot_id && (hiddenSources.get(s.id) === s.metabot_id || legacySupervisors.has(s.id)) && s.session_type === 'standard'
      && (owner === p || (owner === 'studio' && p.id === 'orchestration:session:' + s.id))) {
      const state = isSessionActive?.(s.id) ? 'running' : isSessionActive && s.status === 'running' ? 'idle' : s.status;
      executions.add(p, {
        id:'supervision:' + s.id, kind:'supervision', state, at:ms(s.updated_at),
        taskId:p.kind === 'task' ? p.id.slice(5) : undefined,
        title:text('Twin supervision','Twin 督办'), actor:actor(s.metabot_id), botId:Number(s.metabot_id),
      },s.id);
    }
  }

  // A surf must own the hidden log. Dream practice carries a unique
  // same-Bot proposal, which must match a recorded dream date.
  for (const {process:p,bot} of schedules.values()) {
    const s = p.schedule;
    if (s?.source==='surf' && s.sourceSessionId && linked.get(s.sourceSessionId)?.id==='surf:'+bot) {
      p.sourceId = 'surf:'+bot;
    } else if (s?.source==='dream' && s.dreamDate && dreamDates.has(bot+'/'+s.dreamDate) && all.has('dream:'+bot)) {
      p.sourceId = 'dream:'+bot;
    }
  }
  for (const [p,sid] of sources) {
    if (p.sourceId) continue;
    // Studio is a shared conversation, even with just one task so far.
    // A rule can point to Studio itself, never to a task inferred from that seat.
    const source = studioSessions.has(sid) || p.schedule?.source === 'studio'
      ? all.get('studio:session:' + sid)
      : runsBySession.get(sid)?.[0]?.process ?? linked.get(sid);
    if (source && source !== p) p.sourceId = source.id;
  }
  // A schedule's standing conversation can cover many runs. A result is
  // usable only for the same latest, successful run the helper read.
  function runResult(run?: Run): string {
    if (!run || latestByTask.get(run.process) !== run || !['success','completed'].includes(run.status)) return '';
    const context = run.process.schedule;
    return context && context.lastAt === run.at && context.lastStatus === run.status ? context.result : '';
  }
  if (tables.has('cowork_sessions') && tables.has('cowork_messages')) {
    // A stored owner request is already accounted for, including resolved
    // and promoted rows. Never recreate it from a lingering session flag.
    const recorded = new Set(select('proactive_follow_ups','canonical_key,source_marker',
      "WHERE source_domain='scheduled_task' AND tier IN ('light_decision','task_proposal')")
      .map(d => d.canonical_key + '/' + d.source_marker));
    for (const fire of select('proactive_followup_schedule_fires','canonical_key,run_id')) {
      recorded.add(fire.canonical_key + '/sched_owner:' + fire.run_id);
      recorded.add(fire.canonical_key + '/sched_fail:' + fire.run_id);
    }
    for (const s of rows(db, `SELECT s.id,s.auto_origin,s.follow_up_at,s.updated_at,
      CASE WHEN s.auto_origin!='schedule' THEN
        (SELECT substr(m.content,1,360) FROM cowork_messages m WHERE m.session_id=s.id AND m.type='assistant'
          ORDER BY m.created_at DESC,m.sequence DESC LIMIT 1) END AS summary
      FROM cowork_sessions s WHERE s.follow_up_state='pending' AND s.follow_up_source='cerebellum'
        AND s.auto_origin IS NOT NULL AND s.archived_at IS NULL ORDER BY s.follow_up_at DESC`)) {
      // updated_at can change when someone renames a conversation. Only the
      // original marker time can tie this hint to one particular run.
      const markedAt = ms(s.follow_up_at);
      const at = markedAt || ms(s.updated_at);
      const run = runsBySession.get(s.id)?.find(r => r.start && r.start <= markedAt);
      const p = run?.process ?? linked.get(s.id);
      if (!p) continue;
      const summary = p.kind === 'schedule'
        ? runResult(run) || text('No result available for this run', '本次运行暂无可核对的结果')
        : s.summary || p.reason || p.title;
      (p.followUps ??= []).push({ at, summary });
      const group = run && daily.get(dayOf(run.at))?.groups.find(g => g.id === p.id);
      if (group) group.followUps = (group.followUps ?? 0) + 1;
      if (p.schedule && run && latestByTask.get(p) === run && run.at > run.start && s.auto_origin === 'schedule'
        && !['owner','fail'].some(kind=>recorded.has('scheduled_task:' + p.id.slice('schedule:'.length) + '/sched_' + kind + ':' + run.id))) {
        const raw = readScheduledReply(db,{sessionId:s.id,startedAt:String(run.start),finishedAt:String(run.at)});
        const request = historicalRequest(raw,zh);
        if (request) {
          p.schedule.historicalRequest = request;
          if (group) group.historicalRequest = request;
        }
      }
    }
  }

  // Canonical keys survive session rotation. Never guess by title, by the
  // Twin presenting the question, or by whichever run happens to be latest.
  function scheduleFor(d: Row) {
    if (d.source_domain === 'autonomous_ops' && d.local_metabot_id) {
      const bot = d.local_metabot_id;
      if (d.canonical_key === 'dream_fail:' + bot && d.source_marker.startsWith('dream_fail:' + bot + ':')) {
        return all.get('dream:' + bot);
      }
      const surf = /^surf_fail:(.+)$/.exec(d.source_marker);
      if (d.canonical_key === 'surf:' + bot && surf && tables.has('metaweb_surf_runs')
        && rows(db,'SELECT 1 FROM metaweb_surf_runs WHERE id=? AND metabot_id=?',[surf[1],bot]).length) {
        return all.get('surf:' + bot);
      }
    }
    if (d.source_domain !== 'scheduled_task' || !d.canonical_key.startsWith('scheduled_task:')) return;
    const id = d.canonical_key.slice('scheduled_task:'.length);
    const entry = schedules.get(id);
    if (!entry || (entry.bot && d.local_metabot_id && entry.bot !== d.local_metabot_id)) return;
    const marker = /^sched_(?:owner|fail|done):(.+)$/.exec(d.source_marker);
    if (d.source_marker && !marker) return;
    // Query by primary key even outside the recent 5,000-run log window.
    const run = marker && tables.has('scheduled_task_runs')
      ? rows(db, 'SELECT task_id,session_id FROM scheduled_task_runs WHERE id=?', [marker[1]])[0] : null;
    if (run && (run.task_id !== id || (d.source_session_id && run.session_id !== d.source_session_id))) return;
    const known = runsBySession.get(d.source_session_id);
    if (!run && known && !known.some(r => r.process === entry.process)) return;
    return entry.process;
  }

  const decisions = select('studio_decision_queue', 'id,kind,options_json,longterm_subtask_id,title,question,recommendation,background_summary,progress_summary,next_step,origin_studio_session_id,orchestration_task_id,longterm_task_id,report_html_path,evidence_json,resolution_note,status,updated_at,created_at,resolved_at,twin_metabot_id,presented_session_id,presented_at');
  const suggestions = select('proactive_follow_ups', 'id,title,question,recommendation,summary AS progress_summary,next_step,origin_twin_session_id AS origin_studio_session_id,orchestration_task_id,promoted_task_id AS longterm_task_id,evidence_json,status,updated_at,created_at,tier,source_domain,canonical_key,local_metabot_id,source_session_id,source_marker', "WHERE status IN ('queued','presenting') AND tier IN ('light_decision','task_proposal')");
  const mirrored = collaborationMirrors(db);
  for (const d of [...decisions, ...suggestions.filter(d => !mirrored.has(d.id))]) {
    const at = ms(d.updated_at);
    const open = ['queued', 'presenting'].includes(d.status);
    const p = all.get('task:' + d.longterm_task_id) ?? delegated.get(d.orchestration_task_id) ?? scheduleFor(d)
      ?? all.get('studio:session:' + d.origin_studio_session_id)
      ?? make('report', d.id, d.title, at, open ? 'waiting_owner' : d.status, 'Twin');
    if (!['schedule','surf','dream'].includes(p.kind)) link(p, d.origin_studio_session_id);
    const latest = latestByTask.get(p);
    const progress = d.progress_summary || (latest && d.source_marker === 'sched_owner:' + latest.id ? runResult(latest) : '');
    const background = p.kind === 'schedule' ? [p.origin,p.reason].filter(Boolean).join(' · ') : d.background_summary || '';
    let delivery: string | undefined;
    let deliveryIssue: DeliveryIssue | undefined;
    const isBound = !d.tier && p.kind === 'task' && p.id === 'task:' + d.longterm_task_id
      && stepOwners.get(d.longterm_subtask_id) === d.longterm_task_id;
    if (isBound && d.status === 'resolved' && d.resolution_note) {
      // The ruling is already shown in decision history. applyStudioRuling writes
      // an owner unblock immediately before resolving the queue in one transaction.
      // Without a shared event ID, keep ambiguous matches and all other events.
      p.at = Math.max(p.at, at);
      const resolved = ms(d.resolved_at);
      const key = JSON.stringify([d.longterm_task_id,d.longterm_subtask_id,d.resolution_note]);
      const matches = ownerResumes.get(key)?.filter(entry => entry.at <= resolved && resolved - entry.at < 1000);
      if (matches?.length === 1) p.logs = p.logs.filter(entry => entry !== matches[0]);
    } else {
      log(p, at, 'Twin', d.resolution_note || progress || d.title, d.status);
    }
    const settled = isBound && p.state === 'done' && d.status === 'resolved';
    if (isBound && (open || settled) && (d.kind === 'acceptance' || d.kind === 'decision')) {
      let evidence: StudioDecisionEvidence[] = [];
      try {
        const parsed = JSON.parse(d.evidence_json);
        if (Array.isArray(parsed)) evidence = parsed;
      } catch { /* Unstructured evidence cannot identify an approved file. */ }
      const marked = evidence.find(e => e?.primaryDeliverable === true);
      if (marked && (open || acceptedFiles.get(d.id) === marked.uri)) {
        try {
          delivery = verifiedStudioDeliveryCached({ kind:d.kind, longtermTaskId:d.longterm_task_id,
            longtermSubtaskId:d.longterm_subtask_id, evidence, reportHtmlPath:d.report_html_path })?.uri;
        } catch (error) {
          const issue = deliveryFailure(error, marked.deliverySha256);
          if (open) deliveryIssue = issue;
          else flagDelivery(p, issue);
        }
      } else if (!marked && settled && evidence.length
          && tables.has('cowork_messages') && tables.has('kv') && !p.reports.some(f => f.source === 'restored' || f.source === 'accepted')) {
        const recovered = legacyStudioDeliveryCached(db,d.longterm_task_id,d.id);
        if (recovered) report(p,recovered,at,d.title,'restored');
      }
    }
    const source = open ? 'decision' : 'pastDecision';
    report(p, d.report_html_path, ms(d.created_at), d.title, source);
    for (const file of evidencePaths(d.evidence_json)) report(p, file, ms(d.created_at), d.title, source);
    if (d.status === 'resolved' && d.resolution_note) {
      (p.rulings ??= []).push({ at, title:d.title, note: d.resolution_note });
    }
    const targets = d.kind === 'acceptance' ? jointSteps(d.options_json).flatMap(stepId => {
      const taskId = stepOwners.get(stepId);
      return taskId ? [{ taskId, stepId }] : [];
    }) : [];
    const choiceDetails: NonNullable<ActivityDecision['choiceDetails']> = [];
    if (open && d.options_json) {
      try {
        const options = JSON.parse(d.options_json);
        if (Array.isArray(options)) for (const option of options) {
          if (typeof option?.label !== 'string' || !option.label.trim()) continue;
          choiceDetails.push({
            label: option.label.trim(),
            ...(typeof option.description === 'string' && option.description.trim() ? { description: option.description.trim() } : {}),
            ...(option.recommended === true ? { recommended: true } : {}),
          });
        }
      } catch { /* Legacy cards may contain plain text. */ }
    }
    // Do not repeat a legacy card's misleading joint promise in the inbox
    // or its Studio quote. Keep both the original and the uncovered wait.
    if (open && !targets.length && (d.kind === 'acceptance' || delivery || deliveryIssue)
        && hasUnboundJointOffer({ title:d.title, question:d.question, options:choiceDetails,
          recommendation:d.recommendation, nextStep:d.next_step })) {
      choiceDetails.length = 0;
      d.title = text('Review scope needs correction', '验收范围待修正');
      d.question = text('This card covers only one delivery. Joint approval is unavailable.', '此卡只关联一份交付物，无法一并验收。');
      d.recommendation = '';
      d.next_step = text('Ask Twin to resubmit the review with the correct scope.', '请让 Twin 按实际范围重新提请验收。');
    }
    const choices = choiceDetails.map(o => o.label);
    const replyState = d.status === 'presenting' && !d.tier && tables.has('cowork_sessions') && tables.has('cowork_messages')
      ? decisionReplyState(db, {id: d.id, twinMetabotId: Number(d.twin_metabot_id),
        presentedSessionId: d.presented_session_id, presentedAt: d.presented_at}) : undefined;
    if (!targets.length && d.longterm_subtask_id && stepOwners.has(d.longterm_subtask_id)) {
      targets.push({ taskId: stepOwners.get(d.longterm_subtask_id)!, stepId: d.longterm_subtask_id });
    }
    // Keep the full proposal in the disclosure, never as a notification headline.
    const proposal = isBound && d.kind === 'acceptance' && /^acceptance proposed:\s*/i.test(d.question)
      ? d.question.replace(/^acceptance proposed:\s*/i, '').trim() : '';
    const attachments = proposal && !delivery && !deliveryIssue && !d.report_html_path
      ? [...new Set(evidencePaths(d.evidence_json).map(uri => localFilesystemPathFromArtifactRef(uri)).filter(Boolean))] : [];
    const previewOnly = attachments.length === 1 ? attachments[0] : undefined;
    if (open) p.decisions.push({ targets, choices, ...(previewOnly ? {previewOnly} : {}), ...(delivery ? { delivery } : {}),
      ...(deliveryIssue ? { deliveryUnavailable: true, deliveryIssue } : {}), stepId: d.longterm_subtask_id || undefined, id: (d.tier ? 'followup:' : 'decision:') + d.id, title: d.title,
      ...(choiceDetails.length ? { choiceDetails } : {}), ...(replyState ? { replyState } : {}),
      at, question: proposal ? text('Review the submitted work', '请确认是否验收这份交付') : d.question,
      background, progress: proposal ? [progress,proposal].filter(Boolean).join('\n') : progress,
      recommendation: d.recommendation, next: d.next_step, report: localFilesystemPathFromArtifactRef(d.report_html_path) || '' });
  }
  if (['studio_decision_queue','long_term_tasks','orchestration_tasks','proactive_follow_ups'].every(t => tables.has(t))) {
    for (const task of awaitingBrief(db)) {
      const p = all.get('task:' + task.id);
      if (!p || p.decisions.length) continue;
      // The step can request owner acceptance without a queue card. Only
      // its own unambiguous attachment may be offered for preview.
      const reviewRequested = task.stage === 'active' && /^acceptance proposed:/i.test(task.wait_note || '');
      const candidate = reviewRequested && soleStepFile(task.evidence_json);
      const previewOnly = candidate && p.reports.some(f => f.path === candidate && !f.source)
        ? candidate : undefined;
      const question = task.stage === 'defining' ? text('Confirm scope', '确认任务范围') :
        reviewRequested ? text('Review submission', '待你验收') : text('Review progress', '待验收或补充意见');
      p.decisions.push({ targets: task.sub_id ? [{ taskId: task.id, stepId: task.sub_id }] : [], stepId: task.sub_id || undefined, id: 'task-review:' + (task.sub_id || task.id), title: task.title,
        ...(reviewRequested ? {reviewRequested:true} : {}), ...(previewOnly ? {previewOnly} : {}),
        question: question + ' · ' + (task.sub_title || task.title), background: task.goal,
        progress: (task.wait_note || '').replace(/^acceptance proposed:\s*/i, ''),
        at: ms(task.sub_at || task.updated_at), recommendation: '', next: '', report: '' });
    }
  }
  // One immutable delivery per successful desktop attempt. Keep older bodies
  // on disk until requested, even if a later run fails or is skipped.
  if (tables.has('daily_report_deliveries')) {
    for (const r of rows(db, `SELECT d.report_date,d.delivered_at,d.attempt,substr(d.markdown,1,16000) AS body,v.versions
      FROM daily_report_deliveries d JOIN (
        SELECT report_date,MAX(attempt) AS latest,COUNT(*) AS versions FROM daily_report_deliveries GROUP BY report_date
      ) v ON d.report_date=v.report_date AND d.attempt=v.latest`)) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(r.report_date) || !/^[1-9]\d*$/.test(r.attempt)) continue;
      const title = text('Twin daily briefing', 'Twin 每日简报') + ' · ' + r.report_date;
      const p = make('report', 'daily:' + r.report_date, title, ms(r.delivered_at), 'completed', 'Twin');
      p.briefing = { day:r.report_date, markdown:r.body, versions:Number(r.versions), hasReplies:false,
        earlierEditions:Number(r.versions) > 1 };
      report(p,path.join(userData,'daily-reports',r.report_date,'v' + r.attempt,r.report_date + '.html'),p.at,title);
    }
  }
  for (const r of tables.has('daily_report_runs') ? dailyDeliveries(db) : []) {
    if (r.status !== 'completed' || !/^\d{4}-\d{2}-\d{2}$/.test(r.report_date)) continue;
    const title = text('Twin daily briefing', 'Twin 每日简报') + ' · ' + r.report_date;
    const id = 'daily:' + r.report_date;
    const p = all.get('report:' + id) ?? make('report', id, title, ms(r.completed_at), 'completed', 'Twin');
    const [message] = rows(db, `SELECT substr(content,1,16000) AS body,
      EXISTS (SELECT 1 FROM cowork_messages WHERE session_id=? AND type='user') AS replies
      FROM cowork_messages WHERE session_id=? AND type='assistant' AND metadata LIKE '%"origin":"daily_report"%'
      ORDER BY created_at DESC LIMIT 1`, [r.session_id,r.session_id]);
    // Older deterministic editions copied truncated dispatch envelopes into
    // bot bullets. Remove just that generated title field in the reader;
    // the original HTML and on-demand transcript remain unmodified.
    const markdown = (message?.body || '').replace(/\n+\[[^\n]*\]\(<file:.*>\)\s*$/i,'')
      .replace(/^(- \*\*.+?\*\*：)<twin_delegation>[^\n]*? · (?=（\d+)/gm,'$1');
    p.briefing ??= { day:r.report_date, markdown,
      versions:0, hasReplies:false };
    p.briefing.versions++;
    p.briefing.hasReplies ||= message?.replies === '1';
    link(p, r.session_id);
    if (!p.reports.length) report(p, path.join(userData, 'daily-reports', r.report_date + '.html'), p.at, title);
  }
  for (const r of select('daily_report_runs','id,report_date,trigger_kind,status,created_at,completed_at,error,attempt_count')) {
    if (r.status === 'skipped') continue;
    const id = 'daily:' + r.report_date;
    const p = all.get('report:' + id) ?? make('system', id, text('Twin daily briefing', 'Twin 每日简报') + ' · ' + r.report_date,
      ms(r.completed_at || r.created_at),r.status,'Twin');
    const trigger = r.trigger_kind === 'manual' ? text('Manual','手动生成') :
      r.trigger_kind === 'retry' ? text('Retry','重试') : r.trigger_kind === 'catchup' ? text('Catch-up','补发') : text('Scheduled','定时生成');
    const deliveredAt = p.briefing ? p.at : undefined;
    // The run row is overwritten on retry. Historical editions are deliveries,
    // not proof of the intervening attempts, so project only the recorded one.
    executions.add(p, {
      id:'report:' + r.id + ':' + r.attempt_count, kind:'report', state:r.status, actor:'Twin',
      title:p.title, detail:trigger, at:ms(r.completed_at || r.created_at),
      startedAt:runTime(r.created_at), endedAt:runTime(r.completed_at),
    });
    log(p,ms(r.created_at),'Twin',trigger + ' · ' + text('Attempt ', '第 ') + r.attempt_count + text('', ' 次'),'running');
    if (r.completed_at) log(p,ms(r.completed_at),'Twin',r.error || text('Delivered to Notification Center','已送达通知中心'),r.status);
    // A failed rerun is a log entry, not a fresh delivery of the last successful edition.
    if (deliveredAt !== undefined) p.at = deliveredAt;
  }
  if (tables.has('notification_events') && tables.has('ft_active_orders')) {
    for (const order of orderFillActivity(db,zh)) all.set(order.id,order);
  }
  for (const r of select('notification_events', 'event_id,title,body,created_at,type', "WHERE category='system' AND type NOT LIKE 'daily_report.%' ORDER BY created_at DESC LIMIT 200")) {
    make('system', r.event_id, r.title, ms(r.created_at), r.type.endsWith('.failed') ? 'failed' : 'completed', 'IDBots', r.body);
  }
  if (['long_term_tasks','long_term_subtasks','kv','cowork_sessions','orchestration_tasks',
    'orchestration_steps','orchestration_attempts','studio_decision_queue','proactive_follow_ups'].every(t => tables.has(t))) {
    for (const r of ownerReviewGaps(db)) {
      const p = all.get('task:' + r.id);
      if (!p || p.decisions.length) continue;
      const at = Math.max(ms(r.updated_at), ms(r.ruled_at));
      p.state = 'blocked';
      p.at = Math.max(p.at, at);
      p.blocker = {
        kind: 'owner_review_gap', step: r.title, stepId: r.sub_id, at,
        reason: text(`The previous approval did not cover “${r.title}”. Twin has verified it.`, `「${r.title}」已通过 Twin 复验，上次签收未包含这一项。`),
        next: text('Request review in Studio. Twin can consolidate after your approval.', '去 Studio 调出这份提交，验收后 Twin 才能继续汇总。'),
      };
    }
    for (const r of blockedTasks(db)) {
      const p = all.get('task:' + r.id);
      if (!p || p.decisions.length) continue;
      const mismatch = r.error.includes('ME_ADMISSION_MISMATCH');
      p.state = 'blocked';
      p.at = Math.max(p.at, ms(r.failed_at));
      p.blocker = {
        step: r.title, stepId: r.sub_id, at: ms(r.failed_at),
        reason: mismatch ? text('Model quota and ME balance disagree (ME_ADMISSION_MISMATCH).',
          '模型服务配额与 ME 余额状态不一致（ME_ADMISSION_MISMATCH）。')
          : text('Worker execution failed.', 'Worker 执行失败。'),
        next: text('Supervision also failed. Once the issue clears, ask Twin to check existing work and resume this step.',
          'Twin 督办也未成功。恢复后请让 Twin 核对已有文件，从当前步骤继续。'),
      };
    }
  }
  executions.resolve();
  // A revision may live under a closed parent. Keep one navigable process
  // while retaining each deliverable's original task and step identity.
  const families = new Map<ActivityProcess,ActivityProcess[]>();
  for (const p of all.values()) {
    if (p.kind === 'task' || p.kind === 'orchestration') {
      p.responsibility = responsibility.describe(p);
      const focus = p.responsibility.focus;
      if (p.state === 'active' && focus?.status === 'in_progress' && focus.assignee
          && interrupted.get(focus.id) === focus.assignee.botId) focus.interrupted = true;
      if (p.responsibility.coordinator) p.actor = p.responsibility.coordinator.name;
      if (p.kind === 'task') {
        const channels: Record<string,string> = {studio:'Studio', botworks:'BotWorks', mobile:text('Mobile','移动端'),
          im:'IM', telegram:'Telegram', a2a:'A2A', schedule:text('Schedule','定时执行')};
        p.origin = channels[p.responsibility.channel] || text('Local task','本地任务');
      }
    }
    if (p.kind !== 'task') continue;
    let id = p.id.slice(5);
    const seen = new Set<string>();
    while (parents.has(id) && !seen.has(id)) {
      seen.add(id);
      id = parents.get(id)!;
    }
    const root = seen.has(id) ? p : all.get('task:' + id) ?? p;
    if (!families.has(root)) families.set(root, [root]);
    if (root !== p) families.get(root)!.push(p);
  }
  for (const row of select('metabot_todos','task_id,count(*) AS n',"WHERE status='pending' AND task_id IS NOT NULL GROUP BY task_id")) {
    const p = all.get('task:' + row.task_id);
    if (p) p.pendingTodos = Number(row.n);
  }
  const aliases = new Map<string,string>();
  for (const [root, members] of families) {
    // Keep independent recovery actions addressable when multiple steps fail.
    if (members.length > 1 && members.some(m => m.blocker)) continue;
    if (members.length > 1) root.family = members.map(m => ({
      taskId: m.id.slice(5), title: m.title, state: m.state, hasDelivery: !!m.deliveryTaskId,
    }));
    const open = members.some(m => !['done','cancelled'].includes(m.state) || unfinished.has(m.id));
    // A revision can have a different coordinator. Never inherit an acceptance
    // grant or claim the closed parent's receipt verifies another revision.
    const current = members.filter(m => !['done','cancelled'].includes(m.state))
      .sort((a,b) => Number(!!b.decisions.length) - Number(!!a.decisions.length) || b.at - a.at)[0];
    if (current && current !== root) {
      root.responsibility = current.responsibility;
      root.actor = current.actor;
      root.focusTaskId = current.id.slice(5);
      root.localGrant = undefined;
    }
    for (const child of members.slice(1)) {
      if (child.steps) {
        const total = root.steps ??= { total:0, accepted:0, skipped:0 };
        total.total += child.steps.total;
        total.accepted += child.steps.accepted;
        total.skipped += child.steps.skipped;
      }
      if (child.deliveryUnavailable) flagDelivery(root, child.deliveryIssue ?? 'evidence');
      aliases.set(child.id,root.id);
      (root.aliases ??= []).push(child.id,...child.aliases ?? []);
      all.delete(child.id);
      root.at = Math.max(root.at, child.at);
      root.logs.push(...child.logs);
      if (child.runs?.length) (root.runs ??= []).push(...child.runs);
      root.decisions.push(...child.decisions);
      (root.workers ??= []).push(...child.workers ?? []);
      (root.rulings ??= []).push(...child.rulings ?? []);
      root.pendingTodos = (root.pendingTodos ?? 0) + (child.pendingTodos ?? 0);
      for (const sid of child.sessions) link(root,sid);
      for (const f of child.reports) report(root,f.path,f.at,f.label,f.source);
    }
    if (open && (root.state === 'done' || root.state === 'cancelled' && current)) root.state = 'reconciling';
    if (members.length > 1 && root.twinAcceptance) root.twinAcceptance = undefined;
    root.workers?.sort((a,b) => b.at - a.at);
    root.decisions.sort((a,b) => b.at - a.at);
  }
  attachCollaborations(db, all, zh);
  if (tables.has('notification_events') && tables.has('cowork_messages')) attachOrderbookActivity(db,all,zh);
  for (const p of all.values()) {
    if (p.kind === 'task' && p.state === 'done'
      && (p.collaborations ?? (p.collaboration ? [p.collaboration] : [])).some(c =>
        c.target.kind === 'group' && c.role === 'host' && !['done','cancelled','stopped'].includes(c.status))) {
      p.state = 'reconciling';
    }
    // The current edition keeps its time even after an unsuccessful retry.
    // Never roll a late run into the historical text or change its archive key.
    if (p.briefing && p.at > 0) {
      for (const group of daily.get(p.briefing.day)?.groups ?? []) {
        const count = finished.get(group)?.filter(at => at > p.at).length;
        if (count) group.afterBriefing = count;
      }
    }
    if (p.sourceId) p.sourceId = aliases.get(p.sourceId) ?? p.sourceId;
    p.rulings?.sort((a,b) => b.at - a.at);
    p.runs?.sort((a,b) => b.at - a.at || a.id.localeCompare(b.id));
    p.logs.sort((a, b) => b.at - a.at);
    p.logs.length = Math.min(60, p.logs.length);
    const rank = (f: ActivityProcess['reports'][number]) => f.source === 'accepted' ? 4 : f.source === 'restored' ? 3
      : f.source === 'reviewed' ? 2 : f.source === 'pastDecision' ? 0 : 1;
    p.reports.sort((a, b) => rank(b) - rank(a) || b.at - a.at);
  }
  const reminders = readReminders(db, all, latestByTask, zh);
  for (const item of reminders) {
    const owner = all.get('schedule:' + item.taskId);
    if (!owner?.schedule || owner.schedule.result || 'scheduled:' + latestByTask.get(owner)?.id !== item.eventId) continue;
    owner.schedule.result = (item.preview ? text('Preview · ','预览 · ') : '') + item.text;
  }
  return { reminders, processes: Array.from(all.values()).sort((a, b) => b.at - a.at),
    ...(isSessionActive && { activeStudio: [...activeStudio.values()].sort((a,b) => a.botId - b.botId) }),
    digests: [...daily.values()].sort((a,b) => b.at - a.at), autonomousRuleLimit:AUTONOMOUS_SCHEDULE_LIMIT };
}

// Always read the transcript on demand, never send an entire chat database.
export function activityTranscript(db: SqliteDatabase, sessionId: string): ActivityLog[] {
  if (typeof sessionId !== 'string' || !sessionId || sessionId.length > 256) return [];
  const day = /^briefing:(\d{4}-\d{2}-\d{2})$/.exec(sessionId)?.[1];
  if (day) {
    if (!rows(db,"SELECT 1 FROM sqlite_master WHERE type='table' AND name='daily_report_deliveries'").length) return [];
    return rows(db, 'SELECT delivered_at,substr(markdown,1,16000) AS body FROM daily_report_deliveries WHERE report_date=? ORDER BY attempt DESC LIMIT 80 OFFSET 1', [day])
      .map(r => ({ at:ms(r.delivered_at), actor:'Twin', text:r.body }));
  }
  if (isDailyReportSession(db,sessionId)) {
    return rows(db, "SELECT created_at,type,substr(content,1,16000) AS body FROM cowork_messages WHERE session_id=? AND type IN ('user','assistant') ORDER BY created_at DESC,sequence DESC LIMIT 80", [sessionId])
      .map(r => ({ at: ms(r.created_at), actor: r.type, text:r.body }));
  }
  return rows(db, "SELECT m.created_at,m.type,substr(m.content,1,2400) AS body FROM cowork_messages m JOIN cowork_sessions s ON s.id=m.session_id WHERE s.id=? AND (s.session_type='browser' OR s.auto_origin IS NOT NULL) AND m.type IN ('user','assistant','tool_use','tool_result') ORDER BY m.created_at DESC,m.sequence DESC LIMIT 80", [sessionId])
    .map(r => ({ at: ms(r.created_at), actor: r.type, text: r.body }));
}
