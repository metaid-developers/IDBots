import { createHash } from 'node:crypto';
import { studioFileRevisions } from './services/studioHtmlCheck';
import { decisionAwareSave, deferDecisionEvent, writeDecision } from './decisionWrite';
import { readPracticeTaskEvidence, type PracticeTaskScope } from './libs/practiceTaskEvidence';
import { statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { v4 as uuidv4 } from 'uuid';
import type { SqliteDatabase as Database } from './sqliteTypes';
import { eligibleLocalStep, localWorkerEvidenceError, reviewTwinLocalReport, type LocalGrant, type TwinCaller } from './services/twinLocalAcceptance';
import { hasOpenTaskDecision } from './services/taskDecisionLinks';
import { reviewBlocker } from './services/twinVerification';
import { isExplicitOwnerApproval, studioOwnerReply } from './services/studioApproval';
import type { TwinVerification } from '../renderer/types/longTermTask';
import type {
  LongTermActor,
  LongTermBadgeThresholds,
  LongTermBoard,
  LongTermColumn,
  LongTermEvent,
  LongTermEventKind,
  LongTermEvidence,
  LongTermManagedState,
  LongTermParticipant,
  LongTermPreferredChannel,
  LongTermProgress,
  LongTermQuickTaskCreateInput,
  LongTermReason,
  LongTermResult,
  LongTermSubtask,
  LongTermSubtaskDraft,
  LongTermSubtaskStatus,
  LongTermSubtaskUpdateInput,
  LongTermTaskCreateInput,
  LongTermTaskDetail,
  LongTermTaskKind,
  LongTermTaskStage,
  LongTermTaskSummary,
  LongTermTaskUpdateInput,
  TaskActiveRadarEntry,
  TaskDeliverableArtifact,
  TaskOriginChannel,
  TaskSearchOptions,
  TaskSessionLink,
  TaskSessionLinkRole,
  TaskWorkerSubmission,
  TaskWorkerSubmissionOutcome,
  UnifiedTaskCreateInput,
} from '../renderer/types/longTermTask';
import { LONG_TERM_COLUMN_ORDER } from '../renderer/types/longTermTask';

/** A task that reached a terminal stage, as consumed by the dream-brief reconciliation block. */
export interface LongTermResolvedTaskRef {
  id: string;
  title: string;
  stage: 'done' | 'cancelled';
  resolvedAtIso: string;
}

/**
 * Long-term task board — first-class store (redesign, owner-ruled 2026-09-22).
 *
 * A long-term task is a persistent decomposition of a fuzzy goal into ordered
 * sub-projects with acceptance criteria; the TwinBot drives it over days/weeks
 * and the owner decides at blocking points. This store is the single authority:
 *
 *  - Tables are created idempotently in the constructor (same pattern as
 *    OrchestrationStore.ensureTables) — additive, upgrade-safe, no DDL on
 *    existing tables. The ledger (`orchestration_tasks`) is NOT reused: group
 *    tasks / delegations never appear here.
 *  - Facts only on disk: stage, per-subtask status, evidence, journal events.
 *    Column / progress / current-subtask are derived at read time by pure
 *    functions (`deriveColumn` / `deriveProgress` / `deriveCurrentSubtask`).
 *  - Every mutation writes a `long_term_events` row — the journal is the
 *    TwinBot's restart-proof memory of "where this task is and why".
 *  - Acceptance authority: `acceptSubtask` with actor 'twin' is refused unless
 *    the task carries acceptance_delegate = 1. The delegate switch defaults to
 *    ON at creation (owner's call, 2026-10-22) and can be switched off per
 *    task from the detail panel; existing tasks keep their stored value.
 */

type Row = Record<string, unknown>;

const SUBTASK_STATUSES: LongTermSubtaskStatus[] = [
  'pending',
  'in_progress',
  'waiting_owner',
  'waiting_external',
  'accepted',
  'rejected',
  'skipped',
];

/** kv key of the per-task heartbeat nudge throttle map (advance service). */
export const LONGTERM_NUDGE_STATE_KV_KEY = 'longterm_nudge_state';

/** Throttle state for one task's heartbeat escalations. */
export interface LongTermNudgeState {
  lastNudgeAtMs: number;
  /** Event-journal id at the last nudge — anything newer counts as "changed". */
  lastEventId: number;
  /**
   * Newest owner message observed across the task's related sessions (advance
   * service). Owner chat activity is engagement evidence that never becomes a
   * journal event: owner-facing reminders measure quiet from this anchor too,
   * so a reminder cannot fire minutes after an active discussion ended.
   */
  lastOwnerActivityAtMs?: number;
}

/** kv key of the per-task supervision re-arm map (advance service, P1). */
export const LONGTERM_SUPERVISE_STATE_KV_KEY = 'longterm_supervise_state';

/** Supervision re-arm state for one task's supervise escalations. */
export interface LongTermSuperviseState {
  lastSuperviseAtMs: number;
  /**
   * Signature of the failure-streak signal already supervised (a NEW failure
   * changes the signature and fires again). Kept separate from duration
   * turns, which re-arm purely by lastSuperviseAtMs — one shared slot let a
   * duration turn reset the failure dedup and cause spurious paired
   * supervision turns per budget window (review P1-A).
   */
  lastFailureSignal?: string;
  /** Last orchestration attention that completed an advancing action. */
  lastAttentionKey?: string;
  lastAttentionResolution?: 'actioned' | 'resolved' | 'escalated';
  lastAttentionActionAtMs?: number;
  nextAttentionRetryAtMs?: number;
  attentionActionCount?: number;
  /** Timestamps of recent stale-wait convergence escalations (churn breaker). */
  convergenceAtMs?: number[];
  /**
   * Attention-driven escalation count for one subtask (resets when a
   * different subtask becomes current or the owner engages). Caps the
   * twin-re-dispatch retry cycle — a fresh failed attempt always produces a
   * new attention key, so without this counter the advance sweep could keep
   * buying supervision turns for a step that keeps failing.
   */
  attentionEscalation?: { subtaskId: string; count: number };
}

const CHANNELS: LongTermPreferredChannel[] = ['delegate_bot', 'group_task', 'owner_external', 'owner_together'];

/**
 * One subtask status transition, emitted to `onSubtaskStatusChange` listeners.
 * The owner-facing surfaces (sidebar badge, board) use it to refresh in real
 * time instead of waiting for the 30s board poll.
 */
export interface LongTermSubtaskStatusChange {
  taskId: string;
  subtaskId: string;
  status: LongTermSubtaskStatus;
  /** null when the subtask was just created (no previous status). */
  previousStatus: LongTermSubtaskStatus | null;
  /** Short machine reason, e.g. 'began' | 'waiting' | 'proposed' | 'accepted'. */
  reason: string;
  /** Durable submission identity used to distinguish resubmission from replay. */
  proposalEventId?: number;
}

export type LongTermSubtaskStatusListener = (change: LongTermSubtaskStatusChange) => void;

/**
 * One task-ledger mutation, emitted to `onTaskChanged` listeners.
 *
 * Broader than `onSubtaskStatusChange` on purpose: a Worker's
 * `ready_for_review` submission, a progress checkpoint, a task edit or a
 * stage move all change what the board / Live Stage HUD must show WITHOUT
 * flipping a subtask status. Subscribers therefore refresh on the ledger,
 * not on the next chat message that happens to persist.
 */
export interface LongTermTaskChange {
  taskId: string;
  /** null when the changed row is the task itself (create/update/stage). */
  subtaskId: string | null;
  entity: 'task' | 'subtask';
  /** Short machine reason, e.g. 'task_created' | 'subtask_submitted'. */
  reason: string;
}

export type LongTermTaskChangeListener = (change: LongTermTaskChange) => void;

/** Longest owner decision brief kept in `wait_note` on the proposal path. */
const WAIT_NOTE_MAX_CHARS = 4000;

/** Allowed evidence kinds (LongTermEvidence.kind) — anything else bypasses
 *  the per-kind URI shape checks and is refused. `dir` and `file` are local
 *  absolute paths; `file` names ONE produced file so it is recorded truthfully
 *  instead of being mislabelled `other`. */
const EVIDENCE_KINDS = ['dir', 'file', 'metaapp', 'metafile', 'pin', 'url', 'other'];

const ORIGIN_CHANNELS: readonly TaskOriginChannel[] = [
  'studio',
  'botworks',
  'mobile',
  'telegram',
  'im',
  'a2a',
  'schedule',
  'other',
];

const SESSION_LINK_ROLES: readonly TaskSessionLinkRole[] = [
  'origin',
  'discussion',
  'worker_exec',
  'supervision',
  'channel_bridge',
];

const SUBMISSION_OUTCOMES: readonly TaskWorkerSubmissionOutcome[] = [
  'ready_for_review',
  'blocked',
  'waiting_external',
  'failed',
];

/**
 * Configurable thresholds for the automatic `[长期]` (`isLongTerm`) badge:
 * 1) participating bots >= 3 (> 2 bots);
 * 2) total/max expected duration >= 1440 min (1 day);
 * 3) active open lifecycle span > 24h;
 * 4) multi-stage task tree with >= 4 non-skipped subtasks.
 */
export const DEFAULT_LONG_TERM_BADGE_THRESHOLDS: LongTermBadgeThresholds = {
  minParticipants: 3,
  minExpectedMinutes: 1440,
  minActiveAgeMs: 24 * 3_600_000,
  minMultiStageSubtasks: 4,
};

/**
 * waitUntil must be a full ISO timestamp WITH an explicit timezone designator
 * (Z or ±HH:MM). Naive local times parse as local, date-only strings parse as
 * UTC midnight (≈a day off for UTC+8 owners), and unparseable values yield
 * NaN — silently disabling the quiet-window math. Enforced at every entry
 * (twin tool, IPC), not just in prompt guidance.
 */
export const WAIT_UNTIL_STRICT_ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}:\d{2})$/;

function nowIso(): string {
  return new Date().toISOString();
}

function asText(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/** Normalize an expected-duration input: positive integer minutes or null. */
function asExpectedMinutes(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : null;
}

function parseJsonArray<T>(raw: unknown): T[] {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

function parseJsonObject<T>(raw: unknown): T | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as T) : null;
  } catch {
    return null;
  }
}

function asNullableInt(value: unknown): number | null {
  const num = typeof value === 'number' ? value : Number(value);
  return Number.isInteger(num) && num > 0 ? num : null;
}

/**
 * Pure: compute whether a task carries the `[长期]` (`isLongTerm`) badge and why.
 * An explicit `override` (`true` / `false`) takes precedence over auto heuristics.
 */
export function deriveIsLongTerm(params: {
  override: boolean | null;
  participantCount: number;
  subtasks: LongTermSubtask[];
  stage: LongTermTaskStage;
  createdAtIso: string;
  doneAtIso?: string | null;
  nowMs?: number;
  thresholds?: LongTermBadgeThresholds;
}): { isLongTerm: boolean; reasons: LongTermReason[] } {
  const {
    override,
    participantCount,
    subtasks,
    stage,
    createdAtIso,
    doneAtIso,
    nowMs = Date.now(),
    thresholds = DEFAULT_LONG_TERM_BADGE_THRESHOLDS,
  } = params;

  if (override === true) {
    return { isLongTerm: true, reasons: ['manual'] };
  }
  if (override === false) {
    return { isLongTerm: false, reasons: [] };
  }

  const reasons: LongTermReason[] = [];
  if (participantCount >= thresholds.minParticipants) {
    reasons.push('participants');
  }

  const liveSubtasks = subtasks.filter((s) => s.status !== 'skipped');
  const summedExpected = liveSubtasks.reduce((sum, s) => sum + (s.expectedMinutes ?? 0), 0);
  if (summedExpected >= thresholds.minExpectedMinutes) {
    reasons.push('expected_duration');
  }

  const createdMs = Date.parse(createdAtIso);
  const endMs = stage === 'done' && doneAtIso ? Date.parse(doneAtIso) : nowMs;
  if (
    stage !== 'cancelled'
    && Number.isFinite(createdMs)
    && Number.isFinite(endMs)
    && endMs - createdMs >= thresholds.minActiveAgeMs
  ) {
    reasons.push('elapsed_span');
  }

  if (liveSubtasks.length >= thresholds.minMultiStageSubtasks) {
    reasons.push('multi_stage');
  }

  return { isLongTerm: reasons.length > 0, reasons };
}

/** Pure: the kanban column of a task, from its stage + current sub-task. */
export function deriveColumn(
  stage: LongTermTaskStage,
  currentSubtaskStatus: LongTermSubtaskStatus | null,
): LongTermColumn | null {
  if (stage === 'defining') return 'defining';
  if (stage === 'paused') return 'paused';
  if (stage === 'done') return 'done';
  if (stage === 'cancelled') return null; // cancelled tasks stay in the data, off the board
  if (currentSubtaskStatus === 'waiting_owner') return 'waiting_owner';
  if (currentSubtaskStatus === 'waiting_external') return 'waiting_external';
  return 'in_progress';
}

/**
 * Pure: canonical 3-state live status exposed in Studio Chief-of-Staff mode.
 * Every open task maps strictly to `in_progress`, `waiting_external`, or
 * `waiting_owner`; terminal tasks (`done` / `cancelled`) map to `null`.
 */
export function deriveManagedState(
  stage: LongTermTaskStage,
  currentSubtaskStatus: LongTermSubtaskStatus | null,
): LongTermManagedState | null {
  if (stage === 'done' || stage === 'cancelled') return null;
  if (stage === 'defining' || stage === 'paused') return 'waiting_owner';
  if (currentSubtaskStatus === 'waiting_owner') return 'waiting_owner';
  if (currentSubtaskStatus === 'waiting_external') return 'waiting_external';
  return 'in_progress';
}

/** Pure: progress over non-skipped sub-tasks. */
export function deriveProgress(subtasks: LongTermSubtask[]): LongTermProgress {
  const live = subtasks.filter((s) => s.status !== 'skipped');
  const accepted = live.filter((s) => s.status === 'accepted').length;
  const total = live.length;
  return { accepted, total, percent: total === 0 ? 0 : Math.round((accepted / total) * 100) };
}

/**
 * Pure: the sub-task the board/heartbeat should focus on. An explicit pin
 * (tasks.current_subtask_id) wins while it is still open; otherwise the
 * lowest-ordinal open sub-task whose dependencies are all accepted, falling
 * back to the lowest-ordinal open one (dependency-blocked) so the card never
 * shows a blank "current".
 */
export function deriveCurrentSubtask<T extends Pick<LongTermSubtask, 'id' | 'status' | 'ordinal' | 'dependsOn'>>(
  pinnedId: string | null,
  subtasks: T[],
): T | null {
  const open = subtasks
    .filter((s) => s.status !== 'accepted' && s.status !== 'skipped')
    .sort((a, b) => a.ordinal - b.ordinal);
  if (open.length === 0) return null;
  if (pinnedId) {
    const pinned = open.find((s) => s.id === pinnedId);
    if (pinned) return pinned;
  }
  const acceptedIds = new Set(subtasks.filter((s) => s.status === 'accepted').map((s) => s.id));
  return open.find((s) => s.dependsOn.every((dep) => acceptedIds.has(dep))) ?? open[0];
}

type TaskDecision = {
  kind: 'complete'; taskId: string; expectedVersion: string; note?: string; evidence?: LongTermEvidence[];
};
type StepDecision = { subtaskId: string; expectedVersion: string } & (
  | { kind: 'accept'; note?: string }
  | { kind: 'reject'; feedback: string }
  | { kind: 'skip'; reason?: string }
);

interface TaskRow {
  id: string;
  title: string;
  goal: string;
  stage: LongTermTaskStage;
  task_kind?: string | null;
  is_long_term_override?: number | null;
  acceptance_delegate: number;
  current_subtask_id: string | null;
  parent_task_id?: string | null;
  definition_session_id: string | null;
  origin_session_id?: string | null;
  origin_message_id?: string | null;
  anchor_message_ids_json?: string | null;
  origin_channel?: string | null;
  intent_score_json?: string | null;
  plan_artifact_uri: string | null;
  created_at: string;
  updated_at: string;
  done_at: string | null;
}

interface SubtaskRow {
  id: string;
  task_id: string;
  ordinal: number;
  title: string;
  description: string;
  acceptance_criteria_json: string;
  status: LongTermSubtaskStatus;
  depends_on_json: string;
  preferred_channel: string | null;
  evidence_json: string;
  session_id: string | null;
  session_history_json: string;
  wait_note: string;
  wait_until: string | null;
  notes: string;
  expected_minutes: number | null;
  metatask_root: string | null;
  assignee_metabot_id?: number | null;
  lease_attempt_id?: string | null;
  lease_claimed_at?: string | null;
  last_activity_at?: string | null;
  progress_note?: string | null;
  submission_json?: string | null;
  delivery_revision?: number;
  origin_session_id?: string | null;
  origin_message_id?: string | null;
  accepted_by: string | null;
  created_at: string;
  updated_at: string;
  accepted_at: string | null;
}

interface SessionLinkRow {
  task_id: string;
  session_id: string;
  subtask_id: string | null;
  role: string;
  channel: string | null;
  anchor_message_id: string | null;
  created_at: string;
  updated_at: string;
}

interface EventRow {
  id: number;
  task_id: string;
  subtask_id: string | null;
  kind: LongTermEventKind;
  actor: LongTermActor;
  detail: string;
  created_at: string;
}

export class LongTermTaskStore {
  private readonly db: Database;
  private readonly studioWorkspace?: (sid: string) => string | undefined;
  private readonly saveDb: () => void;
  /** Resolves metabot ids to display rows (name + avatar) for participant chips. */
  private readonly resolveParticipants: (ids: number[]) => LongTermParticipant[];
  private readonly badgeThresholds: LongTermBadgeThresholds;
  /** Status-transition subscribers (main wires the push broadcast here). */
  private readonly statusListeners = new Set<LongTermSubtaskStatusListener>();
  /** Ledger-change subscribers (main wires the Live Stage refresh here). */
  private readonly taskChangeListeners = new Set<LongTermTaskChangeListener>();

  private parentAllowsDelegation(id?: string | null): boolean {
    const seen = new Set<string>();
    while (id) {
      if (seen.has(id)) return false;
      seen.add(id);
      const parent = this.getTaskRow(id);
      if (!parent || parent.acceptance_delegate !== 1) return false;
      id = parent.parent_task_id;
    }
    return true;
  }

  private allowsDelegation(row: TaskRow): boolean {
    return row.acceptance_delegate === 1
      && (row.origin_channel !== 'studio' || this.parentAllowsDelegation(row.parent_task_id));
  }

  constructor(
    db: Database,
    saveDb: () => void,
    options?: {
      studioWorkspace?: (sid: string) => string | undefined;
      resolveParticipants?: (ids: number[]) => LongTermParticipant[];
      badgeThresholds?: Partial<LongTermBadgeThresholds>;
    },
  ) {
    this.db = db;
    this.studioWorkspace = options?.studioWorkspace;
    this.saveDb = decisionAwareSave(db, saveDb);
    this.resolveParticipants = options?.resolveParticipants ?? ((ids) => ids.map((id) => ({ id, name: `#${id}`, avatar: null })));
    this.badgeThresholds = {
      ...DEFAULT_LONG_TERM_BADGE_THRESHOLDS,
      ...(options?.badgeThresholds ?? {}),
    };
    this.ensureTables();
  }

  /**
   * Subscribe to subtask status transitions; returns the unsubscribe function.
   * Twin-side mutations (agent tools, heartbeat) go through this store with no
   * IPC reply, so listeners are the only way the renderer learns of a new
   * `waiting_owner` without waiting out the board poll.
   */
  onSubtaskStatusChange(listener: LongTermSubtaskStatusListener): () => void {
    this.statusListeners.add(listener);
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  /**
   * Subscribe to EVERY ledger mutation that changes what the owner can see on
   * the board / Live Stage HUD — task create/update/stage moves, subtask
   * submit (all four outcomes), progress checkpoints, accepts and every other
   * status transition. Returns the unsubscribe function.
   *
   * `onSubtaskStatusChange` deliberately stays silent when a write leaves the
   * status alone (a `ready_for_review` submission keeps the subtask
   * `in_progress`); that silence is exactly the staleness this outlet fixes.
   */
  onTaskChanged(listener: LongTermTaskChangeListener): () => void {
    this.taskChangeListeners.add(listener);
    return () => {
      this.taskChangeListeners.delete(listener);
    };
  }

  /**
   * Fire the transition listeners. Transitions that leave the status untouched
   * (re-recording a note on an already-waiting sub-project, rebinding a
   * session) stay silent — a push per keystroke would be noise, not news.
   * A throwing listener never breaks the mutation it was notified about.
   */
  private emitStatusChange(
    previous: LongTermSubtask | null,
    updated: LongTermSubtask | null,
    reason: string,
  ): void {
    if (!updated) return;
    if (deferDecisionEvent(this.db, () => this.emitStatusChange(previous, updated, reason))) return;
    const previousStatus = previous?.status ?? null;
    if (previousStatus === updated.status) return;
    const change: LongTermSubtaskStatusChange = {
      taskId: updated.taskId,
      subtaskId: updated.id,
      status: updated.status,
      previousStatus,
      reason,
    };
    if (reason === 'proposed') {
      const event = this.getLatestSubtaskEventOfKinds(updated.taskId, updated.id, ['proposed']);
      if (event) change.proposalEventId = event.id;
    }
    for (const listener of [...this.statusListeners]) {
      try {
        listener(change);
      } catch {
        // A subscriber must never break the store mutation it rides on.
      }
    }
    this.emitTaskChanged(updated.taskId, updated.id, 'subtask', `subtask_${reason}`);
  }

  /**
   * Fire ledger-change listeners. Called by every mutation that changes what
   * the owner can see — including writes that leave the status alone
   * (submission, progress note, field edits, stage moves). A throwing
   * listener never breaks the mutation it was notified about.
   */
  private emitTaskChanged(taskId: string, subtaskId: string | null, entity: 'task' | 'subtask', reason: string): void {
    if (!taskId) return;
    if (deferDecisionEvent(this.db, () => this.emitTaskChanged(taskId, subtaskId, entity, reason))) return;
    const change: LongTermTaskChange = { taskId, subtaskId, entity, reason };
    for (const listener of [...this.taskChangeListeners]) {
      try {
        listener(change);
      } catch {
        // A subscriber must never break the store mutation it rides on.
      }
    }
  }

  private ensureTables(): void {
    this.db.run(`
      CREATE TABLE IF NOT EXISTS long_term_tasks (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        goal TEXT NOT NULL,
        stage TEXT NOT NULL DEFAULT 'defining'
          CHECK(stage IN ('defining','active','paused','done','cancelled')),
        acceptance_delegate INTEGER NOT NULL DEFAULT 1,
        current_subtask_id TEXT,
        definition_session_id TEXT,
        plan_artifact_uri TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        done_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_long_term_tasks_stage
        ON long_term_tasks(stage, updated_at DESC);
      CREATE TABLE IF NOT EXISTS long_term_local_grants (
        task_id TEXT PRIMARY KEY REFERENCES long_term_tasks(id) ON DELETE CASCADE,
        origin_message_id TEXT NOT NULL UNIQUE,
        twin_metabot_id INTEGER NOT NULL,
        final_subtask_id TEXT NOT NULL,
        revoked_at TEXT
      );
      CREATE TABLE IF NOT EXISTS long_term_subtasks (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        ordinal INTEGER NOT NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        acceptance_criteria_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'pending'
          CHECK(status IN ('pending','in_progress','waiting_owner','waiting_external','accepted','rejected','skipped')),
        depends_on_json TEXT NOT NULL DEFAULT '[]',
        preferred_channel TEXT,
        evidence_json TEXT NOT NULL DEFAULT '[]',
        session_id TEXT,
        session_history_json TEXT NOT NULL DEFAULT '[]',
        wait_note TEXT NOT NULL DEFAULT '',
        wait_until TEXT,
        notes TEXT NOT NULL DEFAULT '',
        expected_minutes INTEGER,
        accepted_by TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        accepted_at TEXT,
        UNIQUE(task_id, ordinal),
        FOREIGN KEY(task_id) REFERENCES long_term_tasks(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_long_term_subtasks_task
        ON long_term_subtasks(task_id, ordinal);
      CREATE TABLE IF NOT EXISTS long_term_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id TEXT NOT NULL,
        subtask_id TEXT,
        kind TEXT NOT NULL,
        actor TEXT NOT NULL,
        detail TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_long_term_events_task
        ON long_term_events(task_id, id DESC);
    `);
    // P1: additive columns — CREATE TABLE IF NOT EXISTS cannot extend an
    // existing table, so databases created before these columns get them via
    // guarded ALTERs (idempotent first-run migration, rows intact).
    const taskColumns = this.getAll<{ name: unknown }>('PRAGMA table_info(long_term_tasks)').map((row) => String(row.name));
    // Plan-page traceability (feat/ltt-creation-flow): the visual plan page the
    // owner confirmed before `longterm_task_create` — local .html path or pin://.
    if (!taskColumns.includes('plan_artifact_uri')) {
      this.db.run('ALTER TABLE long_term_tasks ADD COLUMN plan_artifact_uri TEXT');
    }
    if (!taskColumns.includes('task_kind')) {
      this.db.run("ALTER TABLE long_term_tasks ADD COLUMN task_kind TEXT NOT NULL DEFAULT 'project'");
    }
    if (!taskColumns.includes('is_long_term_override')) {
      this.db.run('ALTER TABLE long_term_tasks ADD COLUMN is_long_term_override INTEGER');
    }
    if (!taskColumns.includes('origin_session_id')) {
      this.db.run('ALTER TABLE long_term_tasks ADD COLUMN origin_session_id TEXT');
    }
    if (!taskColumns.includes('origin_message_id')) {
      this.db.run('ALTER TABLE long_term_tasks ADD COLUMN origin_message_id TEXT');
    }
    if (!taskColumns.includes('anchor_message_ids_json')) {
      this.db.run("ALTER TABLE long_term_tasks ADD COLUMN anchor_message_ids_json TEXT NOT NULL DEFAULT '[]'");
    }
    if (!taskColumns.includes('origin_channel')) {
      this.db.run('ALTER TABLE long_term_tasks ADD COLUMN origin_channel TEXT');
    }
    if (!taskColumns.includes('intent_score_json')) {
      this.db.run('ALTER TABLE long_term_tasks ADD COLUMN intent_score_json TEXT');
    }
    if (!taskColumns.includes('parent_task_id')) {
      this.db.run('ALTER TABLE long_term_tasks ADD COLUMN parent_task_id TEXT');
    }
    this.db.run('CREATE INDEX IF NOT EXISTS idx_long_term_tasks_parent ON long_term_tasks(parent_task_id)');
    const subtaskColumns = this.getAll<{ name: unknown }>('PRAGMA table_info(long_term_subtasks)').map((row) => String(row.name));
    if (!subtaskColumns.includes('expected_minutes')) {
      this.db.run('ALTER TABLE long_term_subtasks ADD COLUMN expected_minutes INTEGER');
    }
    if (!subtaskColumns.includes('session_history_json')) {
      this.db.run("ALTER TABLE long_term_subtasks ADD COLUMN session_history_json TEXT NOT NULL DEFAULT '[]'");
    }
    // P2 MetaTask interop: structured link from a sub-project to its on-chain
    // MetaTask execution channel (referenced, not mixed in).
    if (!subtaskColumns.includes('metatask_root')) {
      this.db.run('ALTER TABLE long_term_subtasks ADD COLUMN metatask_root TEXT');
    }
    if (!subtaskColumns.includes('assignee_metabot_id')) {
      this.db.run('ALTER TABLE long_term_subtasks ADD COLUMN assignee_metabot_id INTEGER');
    }
    if (!subtaskColumns.includes('lease_attempt_id')) {
      this.db.run('ALTER TABLE long_term_subtasks ADD COLUMN lease_attempt_id TEXT');
    }
    if (!subtaskColumns.includes('lease_claimed_at')) {
      this.db.run('ALTER TABLE long_term_subtasks ADD COLUMN lease_claimed_at TEXT');
    }
    if (!subtaskColumns.includes('last_activity_at')) {
      this.db.run('ALTER TABLE long_term_subtasks ADD COLUMN last_activity_at TEXT');
    }
    if (!subtaskColumns.includes('progress_note')) {
      this.db.run("ALTER TABLE long_term_subtasks ADD COLUMN progress_note TEXT NOT NULL DEFAULT ''");
    }
    if (!subtaskColumns.includes('submission_json')) {
      this.db.run('ALTER TABLE long_term_subtasks ADD COLUMN submission_json TEXT');
    }
    // Existing installations have only the latest submission. Treat it as
    // revision one and retain it atomically on the first replacement.
    if (!subtaskColumns.includes('delivery_revision')) {
      this.db.run('ALTER TABLE long_term_subtasks ADD COLUMN delivery_revision INTEGER NOT NULL DEFAULT 1');
    }
    this.db.run(`
      CREATE TABLE IF NOT EXISTS long_term_delivery_history (
        subtask_id TEXT NOT NULL REFERENCES long_term_subtasks(id) ON DELETE CASCADE,
        revision INTEGER NOT NULL,
        submission_json TEXT NOT NULL,
        PRIMARY KEY (subtask_id, revision)
      );
      CREATE TRIGGER IF NOT EXISTS archive_long_term_delivery
      BEFORE UPDATE OF delivery_revision ON long_term_subtasks
      WHEN OLD.submission_json IS NOT NULL AND NEW.delivery_revision > OLD.delivery_revision
      BEGIN
        INSERT INTO long_term_delivery_history (subtask_id, revision, submission_json)
        VALUES (OLD.id, OLD.delivery_revision, OLD.submission_json);
      END;
      CREATE TABLE IF NOT EXISTS long_term_delivery_verifications (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        subtask_id TEXT NOT NULL,
        delivery_id TEXT NOT NULL,
        delivery_revision INTEGER,
        metabot_id INTEGER NOT NULL,
        passed INTEGER NOT NULL,
        evidence_ids_json TEXT NOT NULL DEFAULT '[]',
        note TEXT,
        reviewed_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_long_term_delivery_verifications_subtask
        ON long_term_delivery_verifications(subtask_id, reviewed_at DESC);
      CREATE INDEX IF NOT EXISTS idx_long_term_delivery_verifications_delivery
        ON long_term_delivery_verifications(subtask_id, delivery_id);
    `);
    if (!subtaskColumns.includes('origin_session_id')) {
      this.db.run('ALTER TABLE long_term_subtasks ADD COLUMN origin_session_id TEXT');
    }
    if (!subtaskColumns.includes('origin_message_id')) {
      this.db.run('ALTER TABLE long_term_subtasks ADD COLUMN origin_message_id TEXT');
    }
    this.db.run(`
      CREATE TABLE IF NOT EXISTS task_session_links (
        task_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        subtask_id TEXT,
        role TEXT NOT NULL DEFAULT 'discussion',
        channel TEXT,
        anchor_message_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (task_id, session_id)
      );
      CREATE INDEX IF NOT EXISTS idx_task_session_links_session
        ON task_session_links(session_id, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_task_session_links_task
        ON task_session_links(task_id, updated_at DESC);
    `);
    this.backfillStudioDecisionParentHierarchy();
    this.saveDb();
  }

  /**
   * Resolve the root parent task id (`ltt_...`) for `candidateParentId` (cycle-guarded,
   * flattened to 1-level parent-child depth so grandchild revisions like v3
   * spawned from v2 stay indented cleanly under the original root task).
   */
  resolveRootParentTaskId(candidateParentId: string | null | undefined, selfTaskId?: string | null): string | null {
    let cur = asText(candidateParentId ?? '').trim();
    if (!cur || (selfTaskId && cur === selfTaskId)) return null;
    const seen = new Set<string>(selfTaskId ? [selfTaskId] : []);
    for (let depth = 0; depth < 8; depth += 1) {
      if (seen.has(cur)) return null;
      seen.add(cur);
      const row = this.getOne<{ id: string; parent_task_id?: string | null }>(
        'SELECT id, parent_task_id FROM long_term_tasks WHERE id = ?',
        [cur],
      );
      if (!row) return null;
      const next = asText(row.parent_task_id ?? '').trim();
      if (!next || seen.has(next)) {
        return row.id;
      }
      cur = next;
    }
    return cur || null;
  }

  // Resolve the current scope at presentation and again inside the verdict
  // transaction. A sibling added meanwhile cannot inherit an earlier answer.
  listOpenFamilySteps(rootTaskId: string): Array<{ id: string; taskId: string; title: string }> {
    return this.getAll<{ id: string; taskId: string; title: string }>(`
      WITH RECURSIVE family(id) AS (
        SELECT id FROM long_term_tasks WHERE id = ?
        UNION SELECT child.id FROM long_term_tasks child JOIN family ON child.parent_task_id = family.id
      )
      SELECT s.id, s.task_id AS taskId, s.title FROM long_term_subtasks s
        JOIN long_term_tasks t ON t.id = s.task_id JOIN family ON family.id = t.id
        WHERE t.stage NOT IN ('done','cancelled') AND s.status NOT IN ('accepted','skipped')
    `, [rootTaskId]);
  }

  setTaskParent(taskId: string, parentTaskId: string | null): boolean {
    const tid = asText(taskId).trim();
    if (!tid) return false;
    const rootParent = parentTaskId ? this.resolveRootParentTaskId(parentTaskId, tid) : null;
    this.db.run(
      'UPDATE long_term_tasks SET parent_task_id = ?, updated_at = ? WHERE id = ?',
      [rootParent, nowIso(), tid],
    );
    const modified = (this.db as unknown as { getRowsModified?: () => number }).getRowsModified?.() ?? 1;
    if (modified > 0) {
      this.saveDb();
      this.emitTaskChanged(tid, null, 'task', 'task_reparented');
    }
    return modified > 0;
  }

  /**
   * When a new follow-up/rework child task (e.g. v3) is created for `workerMetabotId`
   * under `parentTaskId`, settle any older active 1-subtask `quick` sibling child
   * assigned to the SAME Worker whose work was already submitted (e.g. v2) so
   * superseded intermediate revisions never linger as zombie active cards.
   */
  supersedeCompletedWorkerSiblingChildren(params: {
    parentTaskId: string;
    newChildTaskId: string;
    reviewedChildId?: string | null;
    workerMetabotId: number;
    hasActiveAttemptForTask?: (taskId: string) => boolean;
  }): string[] {
    const { parentTaskId, newChildTaskId, workerMetabotId, hasActiveAttemptForTask } = params;
    if (!parentTaskId || !newChildTaskId) return [];
    const siblings = this.getAll<TaskRow>(
      "SELECT * FROM long_term_tasks WHERE parent_task_id = ? AND id != ? AND task_kind = 'quick' AND stage = 'active'",
      [parentTaskId, newChildTaskId],
    );
    const closed: string[] = [];
    const now = nowIso();
    for (const sib of siblings) {
      if (hasActiveAttemptForTask?.(sib.id)) continue;
      const subs = this.listSubtaskRows(sib.id);
      if (subs.length !== 1) continue;
      const sub = subs[0];
      if (asNullableInt(sub.assignee_metabot_id) !== workerMetabotId) continue;
      // Only supersede if the prior Worker run already submitted or finished
      const hasSubmission = Boolean((sub.submission_json ?? '').trim() || (sub.progress_note ?? '').startsWith('submitted'));
      if (!hasSubmission) continue;
      if (sib.origin_channel === 'studio') {
        // Same worker and parent alone are not proof of a revision. Never
        // sign a superseded draft, including during historical backfill.
        if (params.reviewedChildId !== sib.id || sub.status !== 'in_progress'
            || !this.allowsDelegation(sib) || this.localGrant(sib.id)) continue;
        this.db.run("UPDATE long_term_subtasks SET status = 'skipped', updated_at = ? WHERE id = ?", [now, sub.id]);
      } else {
        this.db.run(
          "UPDATE long_term_subtasks SET status = 'accepted', accepted_by = 'twin', accepted_at = ?, updated_at = ? WHERE id = ?",
          [now, now, sub.id],
        );
      }
      this.db.run(
        "UPDATE long_term_tasks SET stage = 'done', done_at = ?, current_subtask_id = NULL, updated_at = ? WHERE id = ?",
        [now, now, sib.id],
      );
      this.addEvent(sib.id, sub.id, 'completed', 'twin', `Superseded by follow-up child task ${newChildTaskId}`);
      closed.push(sib.id);
    }
    if (closed.length > 0) this.saveDb();
    for (const closedTaskId of closed) {
      this.emitTaskChanged(closedTaskId, null, 'task', 'task_superseded');
    }
    return closed;
  }

  /**
   * Idempotent one-time backfill (`task_parent_hierarchy_backfill_v1`): links
   * existing unparented Studio `quick` tasks created immediately (<= 3 min)
   * after resolving a `studio_decision_queue` item back to that item's root
   * `longterm_task_id`, and settles superseded intermediate revisions.
   */
  private backfillStudioDecisionParentHierarchy(): void {
    try {
      const hasKv = this.getAll<{ name: unknown }>("SELECT name FROM sqlite_master WHERE type='table' AND name='kv'").length > 0;
      const hasQueue = this.getAll<{ name: unknown }>("SELECT name FROM sqlite_master WHERE type='table' AND name='studio_decision_queue'").length > 0;
      if (!hasKv || !hasQueue) return;
      const migKey = 'task_parent_hierarchy_backfill_v1';
      const done = this.getOne<{ value?: string }>('SELECT value FROM kv WHERE key = ? LIMIT 1', [migKey]);
      if (done?.value === '1') return;

      const resolvedItems = this.getAll<{ longterm_task_id?: string | null; updated_at?: string | null }>(
        "SELECT longterm_task_id, updated_at FROM studio_decision_queue WHERE status = 'resolved' AND longterm_task_id IS NOT NULL ORDER BY updated_at ASC",
      );
      const quickTasks = this.getAll<TaskRow>(
        "SELECT * FROM long_term_tasks WHERE task_kind = 'quick' AND (parent_task_id IS NULL OR parent_task_id = '') ORDER BY created_at ASC",
      );

      for (const qt of quickTasks) {
        const createdMs = Date.parse(qt.created_at);
        if (!Number.isFinite(createdMs)) continue;
        let matchedParent: string | null = null;
        for (const item of resolvedItems) {
          const ltId = asText(item.longterm_task_id ?? '').trim();
          const resolvedMs = Date.parse(asText(item.updated_at ?? ''));
          if (!ltId || ltId === qt.id || !Number.isFinite(resolvedMs)) continue;
          const delta = createdMs - resolvedMs;
          if (delta >= -2_000 && delta <= 3 * 60_000) {
            matchedParent = this.resolveRootParentTaskId(ltId, qt.id);
          }
        }
        if (matchedParent) {
          this.db.run('UPDATE long_term_tasks SET parent_task_id = ? WHERE id = ?', [matchedParent, qt.id]);
          const subs = this.listSubtaskRows(qt.id);
          const workerId = subs.length === 1 ? asNullableInt(subs[0].assignee_metabot_id) : null;
          if (workerId != null && qt.stage === 'active') {
            this.supersedeCompletedWorkerSiblingChildren({
              parentTaskId: matchedParent,
              newChildTaskId: qt.id,
              workerMetabotId: workerId,
            });
          }
        }
      }

      this.db.run(
        'INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
        [migKey, '1', Date.now()],
      );
    } catch {
      // Best-effort backfill; never block store boot.
    }
  }

  // ── row mapping ──────────────────────────────────────────────────────────

  private getOne<T extends object>(sql: string, params: unknown[] = []): T | null {
    const result = this.db.exec(sql, params);
    if (!result[0]?.values?.[0]) return null;
    const row: Row = {};
    result[0].columns.forEach((column, index) => {
      row[column] = result[0].values[0][index];
    });
    return row as T;
  }

  private getAll<T extends object>(sql: string, params: unknown[] = []): T[] {
    const result = this.db.exec(sql, params);
    return (result[0]?.values ?? []).map((values) => {
      const row: Row = {};
      result[0].columns.forEach((column, index) => {
        row[column] = values[index];
      });
      return row as T;
    });
  }

  private mapTask(row: TaskRow) {
    const taskKind: LongTermTaskKind = row.task_kind === 'quick' ? 'quick' : 'project';
    const isLongTermOverride =
      row.is_long_term_override === 1 ? true : row.is_long_term_override === 0 ? false : null;
    const originChannel = ORIGIN_CHANNELS.includes(row.origin_channel as TaskOriginChannel)
      ? (row.origin_channel as TaskOriginChannel)
      : null;
    const definitionSessionId = row.definition_session_id ?? null;
    const parentTaskId = (row.parent_task_id ?? '').trim() || null;
    const originSessionId = (row.origin_session_id ?? '').trim() || definitionSessionId;
    const originMessageId = (row.origin_message_id ?? '').trim() || null;
    const anchorMessageIds = (() => {
      const list = parseJsonArray<string>(row.anchor_message_ids_json);
      if (originMessageId && !list.includes(originMessageId)) {
        return [originMessageId, ...list];
      }
      return list;
    })();
    return {
      id: row.id,
      title: row.title,
      goal: row.goal,
      stage: row.stage,
      taskKind,
      isLongTermOverride,
      acceptanceDelegate: this.allowsDelegation(row),
      currentSubtaskIdPinned: row.current_subtask_id ?? null,
      parentTaskId: parentTaskId && parentTaskId !== row.id ? parentTaskId : null,
      definitionSessionId,
      originSessionId,
      originMessageId,
      anchorMessageIds,
      originChannel,
      planArtifactUri: row.plan_artifact_uri ?? null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      doneAt: row.done_at ?? null,
    };
  }

  private mapSubtask(row: SubtaskRow): LongTermSubtask {
    const assigneeMetabotId = asNullableInt(row.assignee_metabot_id);
    const submission = parseJsonObject<TaskWorkerSubmission>(row.submission_json);
    return {
      id: row.id,
      taskId: row.task_id,
      ordinal: row.ordinal,
      title: row.title,
      description: row.description ?? '',
      acceptanceCriteria: parseJsonArray<string>(row.acceptance_criteria_json),
      status: row.status,
      dependsOn: parseJsonArray<string>(row.depends_on_json),
      preferredChannel: CHANNELS.includes(row.preferred_channel as LongTermPreferredChannel)
        ? (row.preferred_channel as LongTermPreferredChannel)
        : null,
      evidence: parseJsonArray<LongTermEvidence>(row.evidence_json),
      sessionId: row.session_id ?? null,
      // Read-time union: a session bound before the column existed still
      // shows up, so supervision telemetry never misses the pre-upgrade session.
      sessionHistory: (() => {
        const history = parseJsonArray<string>(row.session_history_json);
        const currentSession = row.session_id ?? null;
        return currentSession && !history.includes(currentSession) ? [...history, currentSession] : history;
      })(),
      waitNote: row.wait_note ?? '',
      waitUntil: row.wait_until ?? null,
      notes: row.notes ?? '',
      expectedMinutes: row.expected_minutes ?? null,
      metataskRoot: row.metatask_root ?? null,
      assigneeMetabotId,
      leaseAttemptId: (row.lease_attempt_id ?? '').trim() || null,
      leaseClaimedAt: (row.lease_claimed_at ?? '').trim() || null,
      lastActivityAt: (row.last_activity_at ?? '').trim() || null,
      progressNote: row.progress_note ?? '',
      submission: submission ? { ...submission, revision: row.delivery_revision ?? 1 } : null,
      originSessionId: (row.origin_session_id ?? '').trim() || null,
      originMessageId: (row.origin_message_id ?? '').trim() || null,
      acceptedBy: row.accepted_by === 'owner' || row.accepted_by === 'twin' ? row.accepted_by : null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      acceptedAt: row.accepted_at ?? null,
    };
  }

  private mapSessionLink(row: SessionLinkRow): TaskSessionLink {
    const role: TaskSessionLinkRole = SESSION_LINK_ROLES.includes(row.role as TaskSessionLinkRole)
      ? (row.role as TaskSessionLinkRole)
      : 'discussion';
    const channel: TaskOriginChannel | null = ORIGIN_CHANNELS.includes(row.channel as TaskOriginChannel)
      ? (row.channel as TaskOriginChannel)
      : null;
    return {
      taskId: row.task_id,
      sessionId: row.session_id,
      subtaskId: row.subtask_id ?? null,
      role,
      channel,
      anchorMessageId: row.anchor_message_id ?? null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  private mapEvent(row: EventRow): LongTermEvent {
    return {
      id: row.id,
      taskId: row.task_id,
      subtaskId: row.subtask_id ?? null,
      kind: row.kind,
      actor: row.actor,
      detail: row.detail ?? '',
      createdAt: row.created_at,
    };
  }

  private getTaskRow(taskId: string): TaskRow | null {
    return this.getOne<TaskRow>('SELECT * FROM long_term_tasks WHERE id = ?', [taskId]);
  }

  hasLocalReview(taskId: string): boolean {
    return Boolean(this.localGrant(taskId));
  }

  hasActiveLocalReview(taskId: string): boolean {
    return this.localGrant(taskId)?.revoked_at === null;
  }

  // The final report is authored and signed by the Twin. A Worker replacing
  // its own delivery has to claim the original input, never this slot.
  isReservedLocalFinal(sub: LongTermSubtask): boolean {
    const grant = this.localGrant(sub.taskId);
    return grant?.final_subtask_id === sub.id && !grant.revoked_at;
  }

  localRevisionInputs(task: LongTermTaskDetail, workerId?: number) {
    if (task.finalAcceptance !== 'twin_local' || task.stage !== 'active') return [];
    return task.subtasks.flatMap(s => s.status === 'accepted' && s.acceptedBy === 'twin'
      && s.submission?.revision && s.assigneeMetabotId === s.submission.workerMetabotId
      && (workerId === undefined || workerId === s.assigneeMetabotId)
      ? [{ longtermTaskId:task.id, longtermSubtaskId:s.id, workerMetabotId:s.assigneeMetabotId,
        reviseAcceptedRevision:s.submission.revision }] : []);
  }

  // A review can otherwise be circular: the Worker and the reviewer both
  // follow the Twin's paraphrase, even when it differs from the new request.
  // Return one bound user message only, never adjacent turns or old rulings.
  localReviewRequest(taskId: string, caller: TwinCaller) {
    if (!caller.metabotId || !caller.sessionId) return;
    const grant = this.localGrant(taskId);
    if (grant && (grant.revoked_at || grant.twin_metabot_id !== caller.metabotId)) return;
    const task = this.getTaskRow(taskId);
    if (!task || task.stage !== 'active' || task.origin_channel !== 'studio' || task.parent_task_id
        || !task.origin_session_id || !task.origin_message_id
        || (grant && (!task.acceptance_delegate || task.origin_message_id !== grant.origin_message_id))
        || task.definition_session_id !== task.origin_session_id
        || (caller.sessionId !== task.origin_session_id && this.supervisedTaskId(caller.sessionId) !== taskId)) return;
    const source = this.getOne<{content:string}>(`SELECT substr(m.content,1,6001) AS content
      FROM cowork_messages m JOIN cowork_sessions s ON s.id=m.session_id
      WHERE m.id=? AND m.session_id=? AND m.type='user' AND s.metabot_id=?
        AND s.session_type='browser' AND s.auto_origin IS NULL AND s.archived_at IS NULL`,
    [task.origin_message_id,task.origin_session_id,caller.metabotId]);
    if (!source?.content) return;
    if (source.content.length > 6000) return {messageId:task.origin_message_id,readFullRequestWith:'task_context_read'};
    return {messageId:task.origin_message_id,content:source.content};
  }

  isTaskActive(taskId: string): boolean {
    return Boolean(this.getOne("SELECT 1 FROM long_term_tasks WHERE id=? AND stage='active'", [taskId]));
  }

  // Only the parent delivery is a successful notification. Child
  // attempts and routine session completions remain in the process log.
  isQuietLocalTask(taskId?: string | null): boolean {
    if (!taskId) return false;
    return Boolean(this.getOne(`SELECT 1 FROM long_term_local_grants g
      JOIN long_term_tasks t ON t.id=g.task_id AND t.origin_message_id=g.origin_message_id
      WHERE t.id=? AND g.revoked_at IS NULL AND t.acceptance_delegate=1
        AND t.origin_channel='studio' AND t.stage IN ('active','done')
        AND NOT EXISTS (SELECT 1 FROM long_term_subtasks s WHERE s.task_id=t.id
          AND s.status IN ('waiting_owner','waiting_external','rejected'))`, [taskId]));
  }

  isQuietLocalSession(sessionId: string, latestOwnerMessage: () => string | null): boolean {
    if (!sessionId) return false;
    const supervisor = this.supervisedTaskId(sessionId);
    if (supervisor) return this.isQuietLocalTask(supervisor) || Boolean(this.getOne(
      `SELECT 1 FROM long_term_local_grants g JOIN long_term_subtasks s ON s.task_id=g.task_id
        WHERE g.task_id=? AND g.revoked_at IS NULL AND s.status='waiting_owner' LIMIT 1`, [supervisor],
    ));
    const links = this.getAll<{ task_id: string; role: string; anchor_message_id: string | null }>(
      "SELECT task_id, role, anchor_message_id FROM task_session_links WHERE session_id=? AND role IN ('origin','worker_exec')",
      [sessionId],
    );
    if (links.length === 1 && links[0].role === 'worker_exec') {
      return this.isQuietLocalTask(links[0].task_id);
    }
    if (!links.some(l => l.role === 'origin')) return false;
    // An owner can use the same Studio session for unrelated later work.
    const messageId = latestOwnerMessage();
    if (!messageId) return false;
    const matching = links.filter(l => l.role === 'origin' && l.anchor_message_id === messageId);
    if (matching.length === 1 && this.isQuietLocalTask(matching[0].task_id)) return true;
    // A later Studio turn may explicitly hand the work to its owner. The
    // wait already emits an action notice. Do not follow it with a false
    // "task completed" notice just because this conversation turn ended.
    return Boolean(this.getOne(`SELECT 1 FROM cowork_messages m
      JOIN cowork_messages call ON call.session_id=m.session_id AND call.created_at>=m.created_at
      JOIN long_term_subtasks s ON s.id=CASE WHEN json_valid(call.metadata)
        THEN json_extract(call.metadata,'$.toolInput.subtaskId') END
      JOIN long_term_tasks t ON t.id=s.task_id AND t.origin_session_id=m.session_id
      JOIN long_term_local_grants g ON g.task_id=t.id AND g.revoked_at IS NULL
      WHERE m.id=? AND m.session_id=? AND m.type='user' AND call.type='tool_use'
        AND CASE WHEN json_valid(call.metadata) THEN json_extract(call.metadata,'$.toolName') END='longterm_subtask_wait'
        AND CASE WHEN json_valid(call.metadata) THEN json_extract(call.metadata,'$.toolInput.kind') END='owner'
        AND t.stage='active' AND s.status='waiting_owner' LIMIT 1`, [messageId,sessionId]));
  }

  private localGrant(taskId: string): LocalGrant | null {
    return this.getOne<LocalGrant>('SELECT * FROM long_term_local_grants WHERE task_id=?', [taskId]);
  }

  // A chat claim is a lookup request, never evidence. A native queued review
  // is handled by its own ruling transaction. Only one unambiguous proposal
  // in this Studio can be accepted by a bare human confirmation.
  private approvedStudioProposal(
    task: TaskRow, step: LongTermSubtask, caller?: TwinCaller & { ownerMessageId?: string | null },
    report?: string,
  ): boolean {
    if (step.status !== 'waiting_owner' || !caller?.metabotId || !caller.ownerMessageId
      || !task.origin_session_id || caller.sessionId !== task.origin_session_id
      || !step.evidence.length) return false;
    const proposed = this.getOne<{ created_at: string; kind:string }>(
      'SELECT created_at,kind FROM long_term_events WHERE task_id=? AND subtask_id=? ORDER BY id DESC LIMIT 1',
      [task.id,step.id]);
    const at = Date.parse(proposed?.created_at ?? '');
    if (proposed?.kind !== 'proposed' || !Number.isFinite(at)) return false;
    if (this.getOne(`SELECT 1 FROM long_term_tasks t JOIN long_term_subtasks s ON s.task_id=t.id
      WHERE t.origin_session_id=? AND t.stage='active' AND s.status='waiting_owner' AND s.id<>? LIMIT 1`,
    [caller.sessionId,step.id])) return false;
    try {
      const msg = studioOwnerReply(this.db, {
        sessionId:caller.sessionId,twinId:caller.metabotId,messageId:caller.ownerMessageId,
      },at);
      if (!msg || !isExplicitOwnerApproval(msg.content)) return false;
      // An answer to a presented card stays with that card, including
      // after the Twin resolves or defers it earlier in this very turn.
      const replyAt = new Date(msg.createdAt).toISOString();
      if (this.getOne("SELECT 1 FROM sqlite_master WHERE type='table' AND name='studio_decision_queue'")
          && this.getOne(`SELECT 1 FROM studio_decision_queue WHERE presented_session_id=?
            AND (status='presenting' OR (presented_at<=? AND COALESCE(resolved_at,updated_at)>=?)) LIMIT 1`,
          [caller.sessionId,replyAt,replyAt])) return false;
      if (this.getOne(`SELECT 1 FROM long_term_events e JOIN long_term_tasks t ON t.id=e.task_id
          WHERE t.origin_session_id=? AND e.actor='owner' AND e.created_at>=?
            AND e.kind IN ('accepted','completed') LIMIT 1`, [caller.sessionId,replyAt])) return false;
      // A new report path or a file replaced after proposal needs fresh review.
      if (report && !step.evidence.some(e => e.kind === 'file' && e.uri === report)) return false;
      for (const e of step.evidence) {
        if (e.kind !== 'file') continue;
        if (!isAbsolute(e.uri) || /^[\\/]{2}/.test(e.uri)) return false;
        const info = statSync(e.uri);
        if (!info.isFile() || Math.floor(Math.max(info.mtimeMs,info.ctimeMs)) > at) return false;
      }
      return true;
    } catch { return false; }
  }

  // Catch repairable omissions before either creation path writes any rows or
  // starts a Worker. A different delivery scope still needs owner review.
  private localPlanIssue(
    input: UnifiedTaskCreateInput, actor: LongTermActor, caller?: TwinCaller,
  ): LongTermResult<LongTermTaskDetail> | null {
    const steps = input.subtasks;
    if (!caller?.metabotId || actor !== 'twin' || input.parentTaskId || input.originChannel !== 'studio'
        || !input.originMessageId || (input.originSessionId ?? input.definitionSessionId) !== caller.sessionId
        || (input.definitionSessionId ?? input.originSessionId) !== caller.sessionId) return null;
    if (this.getOne('SELECT 1 FROM long_term_local_grants WHERE origin_message_id=?', [input.originMessageId])) return null;
    // The default quick-step fallback would save an unusable task and make
    // Twin cancel and recreate it just to attach the requested delegation.
    // An explicit single step or owner/external work still gets owner review.
    if (!steps?.length) {
      if (input.preferredChannel && input.preferredChannel !== 'delegate_bot') return null;
      return {
        ok: false, code: 'VALIDATION',
        error: 'LOCAL_PLAN_NOT_CREATED: no task was saved. Retry task_create in this turn with explicit subtasks. Give each Worker a step and add an unassigned Twin HTML step with dependsOnOrdinals covering every Worker (e.g. [1,2] for two). Give each step checkable acceptanceCriteria. For genuinely solo work, specify a single step for owner review.',
      };
    }
    if (steps.length === 1) return null;
    const workers = steps.slice(0, -1);
    const final = steps[steps.length - 1];
    if (final.assigneeMetabotId || workers.some(s => s.preferredChannel && s.preferredChannel !== 'delegate_bot')
        || (final.preferredChannel && !['delegate_bot', 'owner_together'].includes(final.preferredChannel))) return null;

    const fixes: string[] = [];
    const dependencies = workers.map((_, i) => i + 1);
    if (!dependencies.every(i => final.dependsOnOrdinals?.includes(i))) {
      fixes.push(`Set dependsOnOrdinals:${JSON.stringify(dependencies)} on step ${steps.length} to wait for all Worker reviews.`);
    }
    if (final.preferredChannel !== 'owner_together') {
      const incomplete = steps.flatMap((s, i) => eligibleLocalStep({
        preferredChannel: s.preferredChannel ?? null, acceptanceCriteria: s.acceptanceCriteria ?? [],
      }) ? [] : [`#${i + 1}`]);
      if (incomplete.length) {
        fixes.push(`Supply a non-empty acceptanceCriteria array of checkable, non-blank strings on steps ${incomplete.join(', ')}. Cover the original request including the final report constraints.`);
      }
    }
    return fixes.length ? {
      ok: false, code: 'VALIDATION',
      error: `LOCAL_PLAN_NOT_CREATED: no task was saved. ${fixes.join(' ')} Retry creation in this turn before dispatch. For a Twin-authored local HTML omit the final assigneeMetabotId and preferredChannel. Use studio_decision_enqueue for a preference. Keep genuine owner work under owner review.`,
    } : null;
  }

  // Never deserialize this authority from a model-supplied task draft. The
  // host binds the current Studio turn; its message can fund one grant only.
  private registerLocalGrant(taskId: string, actor: LongTermActor, caller?: TwinCaller): void {
    if (!caller?.metabotId || actor !== 'twin') return;
    const task = this.getTaskRow(taskId);
    if (!task?.origin_message_id || task.origin_channel !== 'studio' || task.parent_task_id
        || task.origin_session_id !== caller.sessionId || task.definition_session_id !== caller.sessionId) return;
    const steps = this.listSubtaskRows(taskId).map(row => this.mapSubtask(row));
    const final = steps[steps.length - 1];
    if (steps.length < 2 || final.assigneeMetabotId || !steps.every(eligibleLocalStep)
        || !steps.slice(0,-1).every(step => final.dependsOn.includes(step.id))) return;
    this.db.run(`INSERT INTO long_term_local_grants(task_id,origin_message_id,twin_metabot_id,final_subtask_id)
      VALUES (?,?,?,?) ON CONFLICT(origin_message_id) DO NOTHING`,
    [taskId, task.origin_message_id, caller.metabotId, steps[steps.length - 1].id]);
    if (this.localGrant(taskId)) this.addEvent(taskId, null, 'note', 'owner',
      'Studio authorized one local static HTML report for Twin acceptance after independent checks. No external actions.');
  }

  private listSubtaskRows(taskId: string): SubtaskRow[] {
    return this.getAll<SubtaskRow>('SELECT * FROM long_term_subtasks WHERE task_id = ? ORDER BY ordinal ASC', [taskId]);
  }

  private addEvent(taskId: string, subtaskId: string | null, kind: LongTermEventKind, actor: LongTermActor, detail: string): void {
    this.db.run('INSERT INTO long_term_events (task_id, subtask_id, kind, actor, detail, created_at) VALUES (?, ?, ?, ?, ?, ?)', [
      taskId,
      subtaskId,
      kind,
      actor,
      detail.slice(0, 2000),
      nowIso(),
    ]);
  }

  private touch(taskId: string): void {
    this.db.run('UPDATE long_term_tasks SET updated_at = ? WHERE id = ?', [nowIso(), taskId]);
  }

  // ── derivation ───────────────────────────────────────────────────────────

  private toSummary(taskRow: TaskRow, subtasks: LongTermSubtask[]): LongTermTaskSummary {
    const task = this.mapTask(taskRow);
    const current = deriveCurrentSubtask(task.currentSubtaskIdPinned, subtasks);
    const column = deriveColumn(task.stage, current?.status ?? null);
    const managedState = deriveManagedState(task.stage, current?.status ?? null);
    const counts = Object.fromEntries(SUBTASK_STATUSES.map((s) => [s, 0])) as Record<LongTermSubtaskStatus, number>;
    for (const subtask of subtasks) counts[subtask.status] += 1;
    const participantIds = this.listParticipantIds(taskRow, subtasks);
    const participants = this.resolveParticipants(participantIds);
    const badge = deriveIsLongTerm({
      override: task.isLongTermOverride,
      participantCount: participants.length,
      subtasks,
      stage: task.stage,
      createdAtIso: task.createdAt,
      doneAtIso: task.doneAt,
      thresholds: this.badgeThresholds,
    });
    const parentRow = task.parentTaskId
      ? this.getOne<{ id: string; title: string }>('SELECT id, title FROM long_term_tasks WHERE id = ?', [task.parentTaskId])
      : null;
    const decisionSessionIds = task.stage === 'done' || task.stage === 'cancelled' ? [] :
      [...new Set(subtasks.flatMap(sub =>
        sub.status === 'waiting_owner' && sub.sessionId ? [sub.sessionId] : []))];
    const { sessionCount, primarySessionId } = this.summarizeTaskSessions(taskRow, subtasks, current, decisionSessionIds);
    return {
      id: task.id,
      title: task.title,
      goal: task.goal,
      stage: task.stage,
      column: column ?? 'done',
      taskKind: task.taskKind,
      isLongTerm: badge.isLongTerm,
      longTermReasons: badge.reasons,
      isLongTermOverride: task.isLongTermOverride,
      managedState,
      acceptanceDelegate: task.acceptanceDelegate,
      planArtifactUri: task.planArtifactUri,
      parentTaskId: parentRow?.id ?? null,
      parentTaskTitle: parentRow?.title ?? null,
      originSessionId: task.originSessionId,
      originMessageId: task.originMessageId,
      anchorMessageIds: task.anchorMessageIds,
      originChannel: task.originChannel,
      currentSubtaskId: current?.id ?? null,
      currentSubtaskTitle: current?.title ?? null,
      currentSubtaskStatus: current?.status ?? null,
      currentAssigneeMetabotId: current?.assigneeMetabotId ?? null,
      currentProgressNote: current && current.progressNote ? current.progressNote : null,
      currentLastActivityAt: current?.lastActivityAt ?? null,
      currentWaitNote: current && current.waitNote ? current.waitNote : null,
      currentExpectedMinutes: current?.expectedMinutes ?? null,
      progress: deriveProgress(subtasks),
      counts,
      // Sessions currently owed an owner verdict (every waiting_owner
      // sub-project's bound session). The sidebar lifts these OUT of the
      // collapsed autonomous fold: a decision the owner must make belongs on
      // the main timeline, derived live — folds back automatically the moment
      // the verdict lands.
      decisionSessionIds,
      participants,
      sessionCount,
      primarySessionId,
      createdAt: task.createdAt,
      updatedAt: task.updatedAt,
      doneAt: task.doneAt,
    };
  }

  private lookupSessionMeta(sessionId: string, columns: Set<string>): {
    title: string | null; metabotId: number | null; status: string | null; surface?: TaskSessionLink['sessionSurface'];
  } | null {
    const sid = asText(sessionId).trim();
    if (!sid || !columns.size) return null;
    try {
      // The task store can be initialized before the Cowork migrations.
      const optional = ['metabot_id', 'auto_origin', 'session_type'].filter(name => columns.has(name));
      const row = this.getOne<{ title?: string | null; metabot_id?: number | null; status?: string | null;
        auto_origin?: string | null; session_type?: string }>(
        `SELECT ${['title','status',...optional].join(',')} FROM cowork_sessions WHERE id = ?`,
        [sid],
      );
      if (!row) return null;
      return {
        title: (row.title ?? '').trim() || null,
        metabotId: typeof row.metabot_id === 'number' && Number.isFinite(row.metabot_id) ? row.metabot_id : null,
        surface: row.auto_origin || row.session_type === 'longterm' ? 'process'
          : row.session_type === 'browser' ? 'studio' : row.session_type ? 'botworks' : undefined,
        status: (row.status ?? '').trim() || null,
      };
    } catch {
      return null;
    }
  }

  private summarizeTaskSessions(
    taskRow: TaskRow,
    subtasks: LongTermSubtask[],
    current: LongTermSubtask | null,
    decisionSessionIds: string[],
  ): { sessionCount: number; primarySessionId: string | null } {
    const seen = new Set<string>();
    const linkedRows = this.getAll<{ session_id: string }>(
      'SELECT session_id FROM task_session_links WHERE task_id = ? ORDER BY updated_at DESC',
      [taskRow.id],
    );
    for (const r of linkedRows) {
      const sid = (r.session_id ?? '').trim();
      if (sid) seen.add(sid);
    }
    const originSid = (taskRow.origin_session_id ?? '').trim();
    if (originSid) seen.add(originSid);
    const defSid = (taskRow.definition_session_id ?? '').trim();
    if (defSid) seen.add(defSid);
    for (const sub of subtasks) {
      if (sub.sessionId && sub.sessionId.trim()) seen.add(sub.sessionId.trim());
      for (const h of sub.sessionHistory ?? []) {
        if (h && h.trim()) seen.add(h.trim());
      }
    }
    const primarySessionId =
      decisionSessionIds[0]
      ?? (current?.sessionId?.trim() || null)
      ?? (linkedRows[0]?.session_id?.trim() || null)
      ?? (originSid || null)
      ?? (defSid || null)
      ?? null;
    return { sessionCount: seen.size, primarySessionId };
  }

  private enrichSessionLinks(taskRow: TaskRow, subtasks: LongTermSubtask[]): TaskSessionLink[] {
    const rawLinks = this.getAll<SessionLinkRow>(
      'SELECT * FROM task_session_links WHERE task_id = ? ORDER BY updated_at DESC',
      [taskRow.id],
    ).map((r) => this.mapSessionLink(r));
    const bySession = new Map<string, TaskSessionLink>();
    for (const link of rawLinks) {
      if (!link.sessionId || bySession.has(link.sessionId)) continue;
      bySession.set(link.sessionId, link);
    }
    const addFallback = (
      sessionId: string | null | undefined,
      role: TaskSessionLinkRole,
      subtaskId: string | null,
      createdAt: string,
      updatedAt: string,
    ) => {
      const sid = (sessionId ?? '').trim();
      if (!sid || bySession.has(sid)) return;
      bySession.set(sid, {
        taskId: taskRow.id,
        sessionId: sid,
        subtaskId,
        role,
        channel: ORIGIN_CHANNELS.includes((taskRow.origin_channel ?? '') as TaskOriginChannel)
          ? (taskRow.origin_channel as TaskOriginChannel)
          : null,
        anchorMessageId: role === 'origin' ? (taskRow.origin_message_id ?? null) : null,
        createdAt,
        updatedAt,
      });
    };
    for (const sub of subtasks) {
      if (sub.sessionId) {
        addFallback(
          sub.sessionId,
          sub.assigneeMetabotId ? 'worker_exec' : 'discussion',
          sub.id,
          sub.createdAt,
          sub.updatedAt,
        );
      }
      for (const histSid of sub.sessionHistory ?? []) {
        addFallback(histSid, 'discussion', sub.id, sub.createdAt, sub.updatedAt);
      }
    }
    addFallback(taskRow.origin_session_id, 'origin', null, taskRow.created_at, taskRow.updated_at);
    addFallback(taskRow.definition_session_id, 'origin', null, taskRow.created_at, taskRow.updated_at);

    if (!bySession.size) return [];
    const columns = new Set(this.getAll<{name: string}>('PRAGMA table_info(cowork_sessions)').map(row => row.name));
    return Array.from(bySession.values())
      .map((link) => {
        const meta = this.lookupSessionMeta(link.sessionId, columns);
        return {
          ...link,
          sessionTitle: meta?.title ?? null,
          sessionMetabotId: meta?.metabotId ?? null,
          sessionStatus: meta?.status ?? null,
          sessionSurface: meta?.surface,
        };
      })
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  /**
   * Participating bots, derived read-time from the task's sessions + explicit
   * subtask assignees: the bot that ran each bound/linked session ∪ explicit
   * subtask assignees ∪ workers delegated from those sessions ∪ group-task members.
   */
  private listParticipantIds(taskRow: TaskRow, subtasks: LongTermSubtask[]): number[] {
    const ids = new Set<number>();
    for (const sub of subtasks) {
      if (typeof sub.assigneeMetabotId === 'number' && Number.isFinite(sub.assigneeMetabotId)) {
        ids.add(sub.assigneeMetabotId);
      }
      if (sub.submission && Number.isFinite(sub.submission.workerMetabotId) && sub.submission.workerMetabotId > 0) {
        ids.add(sub.submission.workerMetabotId);
      }
    }
    let hasLongTermLinkageCol = false;
    let linkedOrchAssignees: Array<{ id: unknown }> = [];
    try {
      const cols = this.getAll<{ name: unknown }>('PRAGMA table_info(orchestration_tasks)');
      hasLongTermLinkageCol = cols.some((col) => String(col.name) === 'longterm_task_id');
      if (hasLongTermLinkageCol) {
        linkedOrchAssignees = this.getAll<{ id: unknown }>(
          `SELECT DISTINCT s.assignee_metabot_id AS id
             FROM orchestration_steps s
             JOIN orchestration_tasks t ON t.id = s.task_id
            WHERE t.longterm_task_id = ? AND s.assignee_metabot_id IS NOT NULL`,
          [taskRow.id],
        );
        for (const row of linkedOrchAssignees) {
          const id = Number(row.id);
          if (Number.isFinite(id)) ids.add(id);
        }
      }
    } catch {
      hasLongTermLinkageCol = false;
    }
    const linkedSessionIds = this.getAll<{ session_id: unknown }>(
      'SELECT session_id FROM task_session_links WHERE task_id = ?',
      [taskRow.id],
    )
      .map((r) => asText(r.session_id).trim())
      .filter(Boolean);
    const sessionIds = [
      ...new Set(
        [
          taskRow.definition_session_id,
          taskRow.origin_session_id,
          ...subtasks.map((sub) => sub.sessionId),
          ...linkedSessionIds,
        ].filter((id): id is string => Boolean(id)),
      ),
    ];
    if (sessionIds.length === 0) return [...ids].sort((a, b) => a - b);
    const placeholders = sessionIds.map(() => '?').join(',');
    const collect = (sql: string) => {
      for (const row of this.getAll<{ id: unknown }>(sql, sessionIds)) {
        const id = Number(row.id);
        if (Number.isFinite(id)) ids.add(id);
      }
    };
    collect(`SELECT DISTINCT metabot_id AS id FROM cowork_sessions WHERE id IN (${placeholders}) AND metabot_id IS NOT NULL`);
    if (!hasLongTermLinkageCol) {
      collect(`SELECT DISTINCT s.assignee_metabot_id AS id FROM orchestration_steps s
               JOIN orchestration_tasks t ON t.id = s.task_id
               WHERE t.source_session_id IN (${placeholders}) AND s.assignee_metabot_id IS NOT NULL`);
    } else if (linkedOrchAssignees.length === 0) {
      collect(`SELECT DISTINCT s.assignee_metabot_id AS id FROM orchestration_steps s
               JOIN orchestration_tasks t ON t.id = s.task_id
               WHERE t.longterm_task_id IS NULL AND t.source_session_id IN (${placeholders}) AND s.assignee_metabot_id IS NOT NULL`);
    }
    collect(`SELECT DISTINCT m.metabot_id AS id FROM group_task_members m
             JOIN group_tasks g ON g.id = m.task_id
             WHERE g.source_session_id IN (${placeholders}) AND m.metabot_id IS NOT NULL`);
    return [...ids].sort((a, b) => a - b);
  }

  // ── task lifecycle ───────────────────────────────────────────────────────

  /**
   * Create a task in `defining` (draft) with its sub-projects. Nothing is
   * pushed forward until `activateTask` — creation is the grilling skill's
   * output, activation is the owner's sign-off.
   */
  createTask(input: LongTermTaskCreateInput, actor: LongTermActor, localCaller?: TwinCaller): LongTermResult<LongTermTaskDetail> {
    const title = asText(input.title).trim();
    const goal = asText(input.goal).trim();
    if (!title || !goal) return { ok: false, code: 'VALIDATION', error: 'title and goal are required' };
    const drafts = input.subtasks ?? [];
    if (drafts.length === 0) return { ok: false, code: 'VALIDATION', error: 'at least one sub-project is required' };
    const taskId = `ltt_${uuidv4()}`;
    const now = nowIso();
    const subtaskIds = drafts.map(() => `lts_${uuidv4()}`);
    for (let index = 0; index < drafts.length; index += 1) {
      const draft = drafts[index];
      if (!asText(draft.title).trim()) {
        return { ok: false, code: 'VALIDATION', error: `sub-project #${index + 1} has no title` };
      }
      for (const ordinal of draft.dependsOnOrdinals ?? []) {
        if (!Number.isInteger(ordinal) || ordinal < 1 || ordinal > drafts.length || ordinal === index + 1) {
          return { ok: false, code: 'VALIDATION', error: `sub-project #${index + 1} has an invalid dependsOn ordinal ${ordinal}` };
        }
      }
      void subtaskIds;
    }
    const issue = this.localPlanIssue(input, actor, localCaller);
    if (issue) return issue;
    const taskKind: LongTermTaskKind = input.taskKind === 'quick' ? 'quick' : 'project';
    const originSessionId = asText(input.originSessionId ?? input.definitionSessionId ?? '').trim() || null;
    const definitionSessionId = asText(input.definitionSessionId ?? originSessionId ?? '').trim() || null;
    const originMessageId = asText(input.originMessageId ?? '').trim() || null;
    const anchorIds = Array.from(
      new Set([
        ...(originMessageId ? [originMessageId] : []),
        ...(input.anchorMessageIds ?? []).map((m) => asText(m).trim()).filter(Boolean),
      ]),
    );
    const originChannel = ORIGIN_CHANNELS.includes(input.originChannel as TaskOriginChannel)
      ? (input.originChannel as TaskOriginChannel)
      : null;
    const isLongTermOverride =
      input.isLongTerm === true ? 1 : input.isLongTerm === false ? 0 : null;
    const intentScoreJson =
      input.intentScore !== undefined && input.intentScore !== null
        ? JSON.stringify(input.intentScore)
        : null;
    this.db.run(
      `INSERT INTO long_term_tasks (id, title, goal, stage, task_kind, is_long_term_override, acceptance_delegate, definition_session_id, origin_session_id, origin_message_id, anchor_message_ids_json, origin_channel, intent_score_json, plan_artifact_uri, created_at, updated_at)
       VALUES (?, ?, ?, 'defining', ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        taskId,
        title,
        goal,
        taskKind,
        isLongTermOverride,
        definitionSessionId,
        originSessionId,
        originMessageId,
        JSON.stringify(anchorIds),
        originChannel,
        intentScoreJson,
        asText(input.planArtifactUri ?? '').trim() || null,
        now,
        now,
      ],
    );
    drafts.forEach((draft, index) => {
      const dependsOn = (draft.dependsOnOrdinals ?? []).map((ordinal) => subtaskIds[ordinal - 1]);
      this.db.run(
        `INSERT INTO long_term_subtasks
         (id, task_id, ordinal, title, description, acceptance_criteria_json, status, depends_on_json, preferred_channel, notes, expected_minutes, assignee_metabot_id, origin_session_id, origin_message_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          subtaskIds[index],
          taskId,
          index + 1,
          asText(draft.title).trim(),
          asText(draft.description ?? ''),
          JSON.stringify(draft.acceptanceCriteria ?? []),
          JSON.stringify(dependsOn),
          draft.preferredChannel && CHANNELS.includes(draft.preferredChannel) ? draft.preferredChannel : null,
          asText(draft.notes ?? ''),
          asExpectedMinutes(draft.expectedMinutes),
          asNullableInt(draft.assigneeMetabotId),
          originSessionId,
          originMessageId,
          now,
          now,
        ],
      );
    });
    if (originSessionId) {
      this.upsertSessionLinkRow(taskId, originSessionId, {
        role: 'origin',
        channel: originChannel,
        anchorMessageId: originMessageId,
      }, now);
    }
    if (definitionSessionId && definitionSessionId !== originSessionId) {
      this.upsertSessionLinkRow(taskId, definitionSessionId, {
        role: 'discussion',
        channel: originChannel,
      }, now);
    }
    this.registerLocalGrant(taskId, actor, localCaller);
    this.addEvent(taskId, null, 'created', actor, `created as draft with ${drafts.length} sub-project(s): ${title}`);
    this.saveDb();
    this.emitTaskChanged(taskId, null, 'task', 'task_created');
    const detail = this.getTask(taskId);
    return detail ? { ok: true, value: detail } : { ok: false, code: 'NOT_FOUND', error: 'creation failed' };
  }

  /**
   * Create a lightweight single-step active task (`task_kind = 'quick'`) whose
   * sole subtask begins immediately (`in_progress`). Used in Studio mode so
   * clear, bounded 1-step deliverables enter the same unified Managed Task Tree
   * without multi-round interrogation overhead.
   */
  createQuickTask(
    input: LongTermQuickTaskCreateInput,
    actor: LongTermActor,
  ): LongTermResult<LongTermTaskDetail> {
    return this.createUnifiedTask(
      {
        title: input.title,
        goal: input.goal,
        acceptanceCriteria: input.acceptanceCriteria,
        preferredChannel: input.preferredChannel,
        expectedMinutes: input.expectedMinutes,
        subtasks: [
          {
            title: input.title,
            description: input.goal ?? input.title,
            acceptanceCriteria: input.acceptanceCriteria ?? [],
            preferredChannel: input.preferredChannel ?? 'delegate_bot',
            expectedMinutes: input.expectedMinutes,
            assigneeMetabotId: input.assigneeMetabotId ?? null,
          },
        ],
        activateImmediately: true,
        isLongTerm: input.isLongTerm,
        parentTaskId: input.parentTaskId ?? null,
        definitionSessionId: input.definitionSessionId,
        originSessionId: input.originSessionId ?? input.definitionSessionId,
        originMessageId: input.originMessageId,
        anchorMessageIds: input.anchorMessageIds,
        originChannel: input.originChannel,
        intentScore: input.intentScore,
      },
      actor,
      'quick',
    );
  }

  /**
   * Unified first-class Task creator: handles both 1-step deliverables and
   * multi-subtask serial/parallel DAG decompositions in a single model.
   * When `activateImmediately` is true (default), the task enters `active`
   * immediately and begins all dependency-free subtasks (`dependsOn.length === 0`)
   * so the Studio bottom-right HUD mounts the task right away.
   */
  createUnifiedTask(
    input: UnifiedTaskCreateInput,
    actor: LongTermActor,
    explicitKind?: LongTermTaskKind,
    localCaller?: TwinCaller,
  ): LongTermResult<LongTermTaskDetail> {
    const title = asText(input.title).trim();
    const goal = asText(input.goal ?? input.title).trim();
    if (!title) {
      return { ok: false, code: 'VALIDATION', error: 'title is required' };
    }
    const defaultChannel: LongTermPreferredChannel =
      input.preferredChannel && CHANNELS.includes(input.preferredChannel)
        ? input.preferredChannel
        : 'delegate_bot';
    const drafts: LongTermSubtaskDraft[] =
      Array.isArray(input.subtasks) && input.subtasks.length > 0
        ? input.subtasks
        : [
            {
              title,
              description: goal,
              acceptanceCriteria: input.acceptanceCriteria ?? [],
              preferredChannel: defaultChannel,
              expectedMinutes: input.expectedMinutes,
            },
          ];

    for (let index = 0; index < drafts.length; index += 1) {
      const draft = drafts[index];
      if (!asText(draft.title).trim()) {
        return { ok: false, code: 'VALIDATION', error: `subtask #${index + 1} has no title` };
      }
      for (const ordinal of draft.dependsOnOrdinals ?? []) {
        if (!Number.isInteger(ordinal) || ordinal < 1 || ordinal > drafts.length || ordinal === index + 1) {
          return { ok: false, code: 'VALIDATION', error: `subtask #${index + 1} has an invalid dependsOn ordinal ${ordinal}` };
        }
      }
    }

    const issue = this.localPlanIssue(input, actor, localCaller);
    if (issue) return issue;
    const activateImmediately = input.activateImmediately !== false;
    const taskId = `ltt_${uuidv4()}`;
    const subtaskIds = drafts.map(() => `lts_${uuidv4()}`);
    // Cycle check across the draft DAG before inserting.
    const depMap = new Map<string, string[]>();
    drafts.forEach((draft, idx) => {
      depMap.set(
        subtaskIds[idx],
        (draft.dependsOnOrdinals ?? []).map((ord) => subtaskIds[ord - 1]),
      );
    });
    const visiting = new Set<string>();
    const visited = new Set<string>();
    const hasCycle = (nodeId: string): boolean => {
      if (visited.has(nodeId)) return false;
      if (visiting.has(nodeId)) return true;
      visiting.add(nodeId);
      for (const dep of depMap.get(nodeId) ?? []) {
        if (hasCycle(dep)) return true;
      }
      visiting.delete(nodeId);
      visited.add(nodeId);
      return false;
    };
    for (const id of subtaskIds) {
      if (hasCycle(id)) {
        return { ok: false, code: 'VALIDATION', error: 'dependency cycle detected in subtasks' };
      }
    }

    const now = nowIso();
    const taskKind: LongTermTaskKind =
      explicitKind ?? (drafts.length === 1 && activateImmediately ? 'quick' : 'project');
    const stage: LongTermTaskStage = activateImmediately ? 'active' : 'defining';
    const originSessionId = asText(input.originSessionId ?? input.definitionSessionId ?? '').trim() || null;
    const definitionSessionId = asText(input.definitionSessionId ?? originSessionId ?? '').trim() || null;
    const originMessageId = asText(input.originMessageId ?? '').trim() || null;
    const anchorIds = Array.from(
      new Set([
        ...(originMessageId ? [originMessageId] : []),
        ...(input.anchorMessageIds ?? []).map((m) => asText(m).trim()).filter(Boolean),
      ]),
    );
    const originChannel = ORIGIN_CHANNELS.includes(input.originChannel as TaskOriginChannel)
      ? (input.originChannel as TaskOriginChannel)
      : null;
    const isLongTermOverride =
      input.isLongTerm === true ? 1 : input.isLongTerm === false ? 0 : null;
    const parentTaskId = this.resolveRootParentTaskId(input.parentTaskId ?? null);
    // A single-report grant excludes every child, including cancelled ones.
    // Guard both direct task_create and automatic quick cards before insertion.
    const parent = actor === 'twin' && parentTaskId ? this.getTaskRow(parentTaskId) : null;
    if (parent?.acceptance_delegate === 1 && parent.stage !== 'done' && parent.stage !== 'cancelled'
        && this.localGrant(parent.id)?.revoked_at === null) {
      return { ok: false, code: 'CONFLICT', error:
        'LOCAL_REVISION_REQUIRED: do not create a separate child. For an unaccepted draft use twin_task_reassign with the original stepId from task_subtask_verify. For an accepted intermediate use local_worker_delegate with the original longtermTaskId, longtermSubtaskId and reviseAcceptedRevision (current submission.revision), without parentTaskId.' };
    }
    const intentScoreJson =
      input.intentScore !== undefined && input.intentScore !== null
        ? JSON.stringify(input.intentScore)
        : null;

    const initialBegunIds: string[] = [];
    if (activateImmediately) {
      drafts.forEach((draft, idx) => {
        if ((draft.dependsOnOrdinals ?? []).length === 0) {
          initialBegunIds.push(subtaskIds[idx]);
        }
      });
    }
    const pinnedSubtaskId = initialBegunIds[0] ?? null;

    this.db.run(
      `INSERT INTO long_term_tasks (id, title, goal, stage, task_kind, is_long_term_override, acceptance_delegate, current_subtask_id, parent_task_id, definition_session_id, origin_session_id, origin_message_id, anchor_message_ids_json, origin_channel, intent_score_json, plan_artifact_uri, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        taskId,
        title,
        goal,
        stage,
        taskKind,
        isLongTermOverride,
        pinnedSubtaskId,
        parentTaskId,
        definitionSessionId,
        originSessionId,
        originMessageId,
        JSON.stringify(anchorIds),
        originChannel,
        intentScoreJson,
        asText(input.planArtifactUri ?? '').trim() || null,
        now,
        now,
      ],
    );

    const begunSet = new Set(initialBegunIds);
    drafts.forEach((draft, index) => {
      const subId = subtaskIds[index];
      const dependsOn = depMap.get(subId) ?? [];
      const isBegun = begunSet.has(subId);
      const channel =
        draft.preferredChannel && CHANNELS.includes(draft.preferredChannel)
          ? draft.preferredChannel
          : drafts.length === 1
            ? defaultChannel
            : null;
      this.db.run(
        `INSERT INTO long_term_subtasks
         (id, task_id, ordinal, title, description, acceptance_criteria_json, status, depends_on_json, preferred_channel, notes, expected_minutes, assignee_metabot_id, last_activity_at, origin_session_id, origin_message_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          subId,
          taskId,
          index + 1,
          asText(draft.title).trim(),
          asText(draft.description ?? (drafts.length === 1 ? goal : '')),
          JSON.stringify(draft.acceptanceCriteria ?? (drafts.length === 1 ? input.acceptanceCriteria ?? [] : [])),
          isBegun ? 'in_progress' : 'pending',
          JSON.stringify(dependsOn),
          channel,
          asText(draft.notes ?? ''),
          asExpectedMinutes(draft.expectedMinutes ?? (drafts.length === 1 ? input.expectedMinutes : undefined)),
          asNullableInt(draft.assigneeMetabotId),
          isBegun ? now : null,
          originSessionId,
          originMessageId,
          now,
          now,
        ],
      );
    });

    if (originSessionId) {
      this.upsertSessionLinkRow(taskId, originSessionId, {
        role: 'origin',
        channel: originChannel,
        anchorMessageId: originMessageId,
      }, now);
    }
    if (definitionSessionId && definitionSessionId !== originSessionId) {
      this.upsertSessionLinkRow(taskId, definitionSessionId, {
        role: 'discussion',
        channel: originChannel,
      }, now);
    }

    this.addEvent(
      taskId,
      initialBegunIds.length === 1 ? initialBegunIds[0] : null,
      'created',
      actor,
      activateImmediately
        ? `${taskKind === 'quick' ? 'quick ' : ''}task created and activated (${drafts.length} subtask(s)): ${title}`
        : `created as draft with ${drafts.length} sub-project(s): ${title}`,
    );
    this.registerLocalGrant(taskId, actor, localCaller);
    for (const begunId of initialBegunIds) {
      const begunSub = this.getSubtask(begunId);
      this.addEvent(
        taskId,
        begunId,
        'began',
        actor,
        `began subtask #${begunSub?.ordinal ?? 1} on channel ${begunSub?.preferredChannel ?? 'undecided'}`,
      );
    }
    this.saveDb();
    for (const begunId of initialBegunIds) {
      this.emitStatusChange(null, this.getSubtask(begunId), 'began');
    }
    this.emitTaskChanged(taskId, null, 'task', 'task_created');
    const detail = this.getTask(taskId);
    return detail ? { ok: true, value: detail } : { ok: false, code: 'NOT_FOUND', error: 'creation failed' };
  }

  /** Owner confirmed the plan in chat → the task goes active. */
  activateTask(taskId: string, actor: LongTermActor): LongTermResult<LongTermTaskDetail> {
    const row = this.getTaskRow(taskId);
    if (!row) return { ok: false, code: 'NOT_FOUND', error: 'task not found' };
    if (row.stage !== 'defining' && row.stage !== 'paused') {
      return { ok: false, code: 'VALIDATION', error: `cannot activate from stage ${row.stage}` };
    }
    this.db.run("UPDATE long_term_tasks SET stage = 'active', updated_at = ? WHERE id = ?", [nowIso(), taskId]);
    this.addEvent(taskId, null, row.stage === 'paused' ? 'resumed' : 'created', actor,
      row.stage === 'paused' ? 'resumed' : 'plan confirmed, task activated');
    this.saveDb();
    this.emitTaskChanged(taskId, null, 'task', 'task_activated');
    const detail = this.getTask(taskId);
    return detail ? { ok: true, value: detail } : { ok: false, code: 'NOT_FOUND', error: 'task not found' };
  }

  pauseTask(taskId: string, actor: LongTermActor, note = ''): LongTermResult<LongTermTaskDetail> {
    const row = this.getTaskRow(taskId);
    if (!row) return { ok: false, code: 'NOT_FOUND', error: 'task not found' };
    if (row.stage !== 'active') return { ok: false, code: 'VALIDATION', error: `cannot pause from stage ${row.stage}` };
    this.db.run("UPDATE long_term_tasks SET stage = 'paused', updated_at = ? WHERE id = ?", [nowIso(), taskId]);
    this.addEvent(taskId, null, 'paused', actor, note || 'paused');
    this.saveDb();
    this.emitTaskChanged(taskId, null, 'task', 'task_paused');
    const detail = this.getTask(taskId);
    return detail ? { ok: true, value: detail } : { ok: false, code: 'NOT_FOUND', error: 'task not found' };
  }

  cancelTask(taskId: string, actor: LongTermActor, note = ''): LongTermResult<null> {
    const row = this.getTaskRow(taskId);
    if (!row) return { ok: false, code: 'NOT_FOUND', error: 'task not found' };
    if (row.stage === 'done' || row.stage === 'cancelled') {
      return { ok: false, code: 'VALIDATION', error: `already ${row.stage}` };
    }
    this.db.run("UPDATE long_term_tasks SET stage = 'cancelled', updated_at = ? WHERE id = ?", [nowIso(), taskId]);
    this.db.run(
      'UPDATE long_term_subtasks SET lease_attempt_id = NULL, lease_claimed_at = NULL WHERE task_id = ? AND lease_attempt_id IS NOT NULL',
      [taskId],
    );
    this.addEvent(taskId, null, 'note', actor, `cancelled${note ? `: ${note}` : ''}`);
    this.saveDb();
    this.emitTaskChanged(taskId, null, 'task', 'task_cancelled');
    return { ok: true, value: null };
  }

  /**
   * Close the whole task as done at the GOAL level ("the outcome is already
   * met, stop driving the plan"). Every remaining open sub-project is skipped
   * — not accepted, closing is not a verdict on work never proposed — the
   * focus pin clears, and the task lands in 'done' with one goal-level
   * 'completed' journal event. This is the one-click exit for the "work
   * finished inside one session while the board still shows N open
   * sub-projects" situation; it is NOT for abandoning a task (use cancel).
   *
   * Actor 'twin' requires the task's acceptance_delegate switch — declaring
   * the goal met carries the same authority as accepting a sub-project, and
   * the optional evidence is validated with the same URI shape rules.
   */
  completeTask(
    taskId: string,
    actor: LongTermActor,
    input: { note?: string; evidence?: LongTermEvidence[] } = {},
  ): LongTermResult<LongTermTaskDetail> {
    const row = this.getTaskRow(taskId);
    if (!row) return { ok: false, code: 'NOT_FOUND', error: 'task not found' };
    if (row.stage !== 'active' && row.stage !== 'paused') {
      return { ok: false, code: 'VALIDATION', error: `cannot complete from stage ${row.stage}` };
    }
    if (actor === 'twin' && this.localGrant(taskId)) {
      return { ok: false, code: 'FORBIDDEN', error: 'LOCAL_REPORT_REQUIRED: use task_subtask_accept after verified delivery or ask for Studio review.' };
    }
    if (actor === 'twin' && row.origin_channel === 'studio') {
      return { ok:false, code:'FORBIDDEN', error:'OWNER_RULING_REQUIRED: task-level completion cannot replace Studio acceptance.' };
    }
    if (actor === 'twin' && row.acceptance_delegate !== 1) {
      return { ok: false, code: 'FORBIDDEN', error: 'task completion is owner-only for this task (delegate switch is off)' };
    }
    const evidence = (input.evidence ?? []).filter((entry) => entry && asText(entry.uri).trim());
    if (evidence.length > 0) {
      const evidenceError = this.validateEvidenceInput(evidence);
      if (evidenceError) return { ok: false, code: 'VALIDATION', error: evidenceError };
    }
    const now = nowIso();
    const open = this.listSubtaskRows(taskId)
      .map((sub) => this.mapSubtask(sub))
      .filter((sub) => sub.status !== 'accepted' && sub.status !== 'skipped');
    for (const sub of open) {
      this.db.run(
        "UPDATE long_term_subtasks SET status = 'skipped', wait_note = '', wait_until = NULL, lease_attempt_id = NULL, lease_claimed_at = NULL, updated_at = ? WHERE id = ?",
        [now, sub.id],
      );
      this.addEvent(taskId, sub.id, 'skipped', actor, `closed with task completion (was ${sub.status})`);
      this.emitStatusChange(sub, this.getSubtask(sub.id), 'skipped');
    }
    this.db.run(
      "UPDATE long_term_tasks SET stage = 'done', done_at = ?, current_subtask_id = NULL, updated_at = ? WHERE id = ?",
      [now, now, taskId],
    );
    const evidenceLines = evidence
      .map((entry) => `${asText(entry.kind).trim()}: ${asText(entry.uri).trim()}${entry.note ? ` (${asText(entry.note)})` : ''}`)
      .join(' | ');
    const note = asText(input.note).trim();
    const detail = [
      `goal closed at task level by ${actor}; ${open.length} open sub-project(s) skipped`,
      note,
      evidenceLines,
    ]
      .filter(Boolean)
      .join(' — ');
    this.addEvent(taskId, null, 'completed', actor, detail);
    this.saveDb();
    this.emitTaskChanged(taskId, null, 'task', 'task_completed');
    const detailTask = this.getTask(taskId);
    return detailTask ? { ok: true, value: detailTask } : { ok: false, code: 'NOT_FOUND', error: 'task not found' };
  }

  updateTask(input: LongTermTaskUpdateInput, actor: LongTermActor): LongTermResult<LongTermTaskDetail> {
    const row = this.getTaskRow(input.taskId);
    if (!row) return { ok: false, code: 'NOT_FOUND', error: 'task not found' };
    if ((row.stage === 'done' || row.stage === 'cancelled')
        && typeof input.acceptanceDelegate === 'boolean' && input.acceptanceDelegate !== (row.acceptance_delegate === 1)) {
      return { ok: false, code: 'VALIDATION', error: 'Acceptance delegation cannot change after task closure.' };
    }
    if (actor !== 'owner' && input.acceptanceDelegate === true && !row.acceptance_delegate) {
      return { ok: false, code: 'FORBIDDEN', error: 'Only the owner can restore acceptance delegation.' };
    }
    const changes: string[] = [];
    if (typeof input.title === 'string' && input.title.trim() && input.title.trim() !== row.title) {
      this.db.run('UPDATE long_term_tasks SET title = ? WHERE id = ?', [input.title.trim(), row.id]);
      changes.push('title');
    }
    if (typeof input.goal === 'string' && input.goal.trim() && input.goal.trim() !== row.goal) {
      this.db.run('UPDATE long_term_tasks SET goal = ? WHERE id = ?', [input.goal.trim(), row.id]);
      changes.push('goal');
    }
    if (typeof input.acceptanceDelegate === 'boolean') {
      const next = input.acceptanceDelegate ? 1 : 0;
      if (next !== row.acceptance_delegate) {
        this.db.run('UPDATE long_term_tasks SET acceptance_delegate = ? WHERE id = ?', [next, row.id]);
        changes.push(`acceptance_delegate=${next === 1 ? 'on' : 'off'}`);
      }
    }
    if (row.stage !== 'done' && (changes.includes('goal') || changes.includes('acceptance_delegate=off'))) {
      this.db.run('UPDATE long_term_local_grants SET revoked_at=? WHERE task_id=? AND revoked_at IS NULL', [nowIso(), row.id]);
    }
    if (input.isLongTerm !== undefined) {
      const nextOverride = input.isLongTerm === true ? 1 : input.isLongTerm === false ? 0 : null;
      const curOverride = row.is_long_term_override ?? null;
      if (nextOverride !== curOverride) {
        this.db.run('UPDATE long_term_tasks SET is_long_term_override = ? WHERE id = ?', [nextOverride, row.id]);
        changes.push(`is_long_term=${nextOverride === 1 ? 'true' : nextOverride === 0 ? 'false' : 'auto'}`);
      }
    }
    if (typeof input.planArtifactUri === 'string') {
      const nextUri = input.planArtifactUri.trim();
      if (nextUri && nextUri !== (row.plan_artifact_uri ?? '')) {
        this.db.run('UPDATE long_term_tasks SET plan_artifact_uri = ? WHERE id = ?', [nextUri, row.id]);
        changes.push('plan_artifact_uri');
      }
    }
    if (changes.length === 0) return { ok: false, code: 'VALIDATION', error: 'nothing to update' };
    this.touch(row.id);
    this.addEvent(row.id, null, 'replanned', actor, `updated: ${changes.join(', ')}`);
    this.saveDb();
    this.emitTaskChanged(row.id, null, 'task', 'task_updated');
    const detail = this.getTask(row.id);
    return detail ? { ok: true, value: detail } : { ok: false, code: 'NOT_FOUND', error: 'task not found' };
  }

  // ── reads ────────────────────────────────────────────────────────────────

  /**
   * Tasks that reached a terminal stage (done/cancelled) after `sinceMs`,
   * newest first. Feeds the Chief-of-Staff dream-brief reconciliation block:
   * the nightly <studio_continuity_brief> is a static distillation and can
   * still list workstreams the machine closed hours later, so the injection
   * layer needs the authoritative "resolved since then" delta.
   */
  listTasksResolvedSince(sinceMs: number, limit = 8): LongTermResolvedTaskRef[] {
    const cap = Math.max(1, Math.min(25, Math.trunc(limit)));
    const sinceIso = new Date(Number.isFinite(sinceMs) ? Math.max(0, Math.trunc(sinceMs)) : 0).toISOString();
    const rows = this.getAll<{ id: string; title: string; stage: string; done_at: string | null; updated_at: string }>(
      "SELECT id, title, stage, done_at, updated_at FROM long_term_tasks WHERE stage IN ('done', 'cancelled') AND COALESCE(done_at, updated_at) > ? ORDER BY COALESCE(done_at, updated_at) DESC LIMIT ?",
      [sinceIso, cap],
    );
    return rows.map((row) => ({
      id: row.id,
      title: row.title,
      stage: row.stage === 'cancelled' ? ('cancelled' as const) : ('done' as const),
      resolvedAtIso: (row.done_at ?? '').trim() || row.updated_at,
    }));
  }

  // Supervision can finish entirely outside the Studio transcript. Only
  // summarize a single origin task, never a neighbouring or mixed request.
  getSoloStudioLocalDelivery(sessionId: string, messageId: string, startedAt: number) {
    const rows = this.getAll<TaskRow>(`SELECT * FROM long_term_tasks
      WHERE origin_session_id=? AND (origin_message_id=? OR created_at>=?) LIMIT 2`,
    [sessionId, messageId, new Date(startedAt).toISOString()]);
    return rows.length === 1 ? this.studioLocalDelivery(rows[0], messageId) : null;
  }

  // An owner can move on before a supervisor finishes. Never borrow a
  // neighbouring session's receipt or a delivery from after the chapter cut.
  listStudioLocalDeliveries(sessionId: string, before = Date.now() + 1) {
    const tasks = this.getAll<TaskRow & { origin_at: number }>(`SELECT t.*, m.created_at AS origin_at
      FROM long_term_tasks t
      JOIN long_term_local_grants g ON g.task_id=t.id AND g.origin_message_id=t.origin_message_id
      JOIN cowork_messages m ON m.id=t.origin_message_id AND m.session_id=t.origin_session_id AND m.type='user'
      WHERE t.origin_session_id=? AND t.origin_channel='studio' AND t.stage='done'
        AND t.acceptance_delegate=1 AND g.revoked_at IS NULL AND t.done_at < ?
      ORDER BY t.done_at DESC LIMIT 8`, [sessionId, new Date(before).toISOString()]);
    return tasks.flatMap(task => {
      const receipt = this.studioLocalDelivery(task, task.origin_message_id);
      return receipt ? [{ ...receipt, originAt: task.origin_at }] : [];
    });
  }

  private studioLocalDelivery(task: TaskRow, messageId?: string | null) {
    if (!messageId || task.origin_message_id !== messageId || task.origin_channel !== 'studio'
        || !task.acceptance_delegate || task.stage !== 'done' || !task.done_at || !Number.isFinite(Date.parse(task.done_at))) return null;
    const grant = this.localGrant(task.id);
    if (!grant || grant.revoked_at || grant.origin_message_id !== messageId) return null;
    const steps = this.listSubtaskRows(task.id);
    const last = steps[steps.length - 1];
    if (!last || last.id !== grant.final_subtask_id || last.accepted_by !== 'twin'
        || !steps.every(s => s.status === 'accepted')) return null;
    const report = this.mapSubtask(last).evidence.find(e => e.kind === 'file' && e.acceptedReport);
    const receipt = report?.twinLocalReceipt;
    if (!receipt || !report?.uri || report.acceptedDecisionId || !receipt.previewResultId
        || receipt.verifiedSubtasks !== steps.length - 1 || receipt.verifiedSubtasks < 1) return null;
    return {
      id: task.id, title: task.title, doneAt: Date.parse(task.done_at), file: report.uri,
      submissions: receipt.verifiedSubtasks, criteria: receipt.verifiedCriteria,
    };
  }

  getTask(taskId: string): LongTermTaskDetail | null {
    const row = this.getTaskRow(taskId);
    if (!row) return null;
    const subtasks = this.listSubtaskRows(taskId).map((sub) => this.mapSubtask(sub));
    const summary = this.toSummary(row, subtasks);
    const events = this.getAll<EventRow>(
      'SELECT * FROM long_term_events WHERE task_id = ? ORDER BY id DESC LIMIT 200',
      [taskId],
    ).map((event) => this.mapEvent(event));
    const sessionLinks = this.enrichSessionLinks(row, subtasks);
    return {
      ...summary,
      ...(summary.acceptanceDelegate && this.localGrant(taskId)?.revoked_at === null ? { finalAcceptance: 'twin_local' as const } : {}),
      subtasks,
      events,
      definitionSessionId: row.definition_session_id ?? null,
      sessionLinks,
    };
  }

  getPracticeTaskEvidence(scope: PracticeTaskScope): string {
    return readPracticeTaskEvidence(this.db, scope);
  }

  // Bind the decision to what the owner saw, before adding transient file
  // checks or display hints. The newest event survives history pagination
  // and distinguishes re-proposals with identical contents and timestamps.
  getTaskForDecision(taskId: string): (LongTermTaskDetail & { decisionVersion: string }) | null {
    return this.readDecisionSnapshot(taskId)?.detail ?? null;
  }

  private readDecisionSnapshot(taskId: string) {
    const detail = this.getTask(taskId);
    if (!detail) return null;
    const files = studioFileRevisions(detail, this.studioWorkspace);
    const decisionVersion = createHash('sha256').update(JSON.stringify([
      detail.id, detail.title, detail.goal, detail.stage, detail.parentTaskId,
      detail.currentSubtaskId, detail.acceptanceDelegate, detail.planArtifactUri,
      detail.createdAt, detail.updatedAt, detail.events[0]?.id ?? 0, detail.subtasks, files,
    ])).digest('hex');
    return { detail: { ...detail, decisionVersion }, files };
  }

  // Direct UI verdicts are bound to a whole-task snapshot. The Twin and
  // conversation-based owner decisions retain their own authorization rules.
  applyOwnerDecision(input: TaskDecision): LongTermResult<LongTermTaskDetail>;
  applyOwnerDecision(input: StepDecision): LongTermResult<LongTermSubtask>;
  applyOwnerDecision(input: TaskDecision | StepDecision): LongTermResult<LongTermTaskDetail | LongTermSubtask> {
    const stale = new Error('STALE_DECISION: reload the task and review the current delivery');
    try {
      return writeDecision(this.db, this.saveDb, () => {
        if (!input.expectedVersion) throw stale;
        const taskId = input.kind === 'complete' ? input.taskId
          : input.subtaskId && this.getSubtask(input.subtaskId)?.taskId;
        if (!taskId) throw stale;
        const snapshot = this.readDecisionSnapshot(taskId);
        if (!snapshot) throw stale;
        const { detail: task, files } = snapshot;
        if (task.decisionVersion !== input.expectedVersion
          || task.stage === 'done' || task.stage === 'cancelled') throw stale;
        if (input.kind === 'complete') {
          if (task.stage !== 'active' && task.stage !== 'paused') throw stale;
          return this.completeTask(task.id, 'owner', { note: input.note, evidence: input.evidence });
        }
        const step = task.subtasks.find(sub => sub.id === input.subtaskId);
        if (!step || step.status === 'accepted' || step.status === 'skipped') throw stale;
        if (input.kind === 'skip') return this.skipSubtask(step.id, 'owner', input.reason);
        if (step.status !== 'waiting_owner') throw stale;
        if (input.kind === 'accept' && files[step.id] === null) throw stale;
        return input.kind === 'accept'
          ? this.acceptSubtask(step.id, 'owner', input.note)
          : this.rejectSubtask(step.id, 'owner', input.feedback);
      });
    } catch (error) {
      if (error === stale) return { ok: false, code: 'VALIDATION', error: stale.message };
      throw error;
    }
  }

  listBoard(): LongTermBoard {
    const taskRows = this.getAll<TaskRow>("SELECT * FROM long_term_tasks WHERE stage != 'cancelled'");
    const cards: LongTermTaskSummary[] = [];
    for (const row of taskRows) {
      const subtasks = this.listSubtaskRows(row.id).map((sub) => this.mapSubtask(sub));
      cards.push(this.toSummary(row, subtasks));
    }
    const columns = LONG_TERM_COLUMN_ORDER.map((column) => ({
      column,
      cardIds: cards
        .filter((card) => card.column === column)
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .map((card) => card.id),
    }));
    return { generatedAtMs: Date.now(), columns, cards };
  }

  // Stable cursor even if a worker appends new events between page requests.
  eventPage(taskId: string, beforeId?: number): { events: LongTermEvent[]; hasMore: boolean } {
    if (beforeId !== undefined && (!Number.isSafeInteger(beforeId) || beforeId < 1)) {
      throw new Error('Invalid task event cursor');
    }
    const page = this.getAll<EventRow>(
      'SELECT * FROM long_term_events WHERE task_id = ?' +
        (beforeId === undefined ? '' : ' AND id < ?') + ' ORDER BY id DESC LIMIT 41',
      beforeId === undefined ? [taskId] : [taskId, beforeId],
    );
    return { events: page.slice(0, 40).map(row => this.mapEvent(row)), hasMore: page.length > 40 };
  }

  listEvents(taskId: string, limit = 200): LongTermEvent[] {
    return this.getAll<EventRow>('SELECT * FROM long_term_events WHERE task_id = ? ORDER BY id DESC LIMIT ?', [
      taskId,
      Math.max(1, Math.min(500, Math.trunc(limit))),
    ]).map((row) => this.mapEvent(row));
  }

  /**
   * Newest event of the given kinds for one sub-project (null when none).
   * Direct query — immune to the capped 200-event detail projection that
   * heartbeat state detection must not depend on.
   */
  getLatestSubtaskEventOfKinds(taskId: string, subtaskId: string, kinds: LongTermEventKind[]): LongTermEvent | null {
    if (kinds.length === 0) return null;
    const placeholders = kinds.map(() => '?').join(',');
    const row = this.getOne<EventRow>(
      `SELECT * FROM long_term_events WHERE task_id = ? AND subtask_id = ? AND kind IN (${placeholders}) ORDER BY id DESC LIMIT 1`,
      [taskId, subtaskId, ...kinds],
    );
    return row ? this.mapEvent(row) : null;
  }

  /**
   * True when the sub-project has REAL work after the given event id: any
   * newer event except heartbeat infrastructure — 'nudged'/'supervised'
   * escalations and system notes (session binds). A system bookkeeping note
   * is not "the Twin worked past the wait"; a twin note, replan, or owner
   * action is.
   */
  hasTwinWorkAfter(taskId: string, subtaskId: string, afterEventId: number): boolean {
    const row = this.getOne<{ one: number }>(
      `SELECT 1 AS one FROM long_term_events
       WHERE task_id = ? AND subtask_id = ? AND id > ?
         AND NOT (kind IN ('nudged','supervised') OR (kind = 'note' AND actor = 'system'))
       LIMIT 1`,
      [taskId, subtaskId, afterEventId],
    );
    return row != null;
  }

  // ── sub-task mutations ───────────────────────────────────────────────────

  addSubtask(taskId: string, draft: LongTermSubtaskDraft, actor: LongTermActor): LongTermResult<LongTermSubtask> {
    const row = this.getTaskRow(taskId);
    if (!row) return { ok: false, code: 'NOT_FOUND', error: 'task not found' };
    const title = asText(draft.title).trim();
    if (!title) return { ok: false, code: 'VALIDATION', error: 'title is required' };
    const existing = this.listSubtaskRows(taskId);
    if (actor === 'twin') {
      const grant = this.localGrant(taskId);
      const final = grant && !grant.revoked_at && existing.find(step => step.id === grant.final_subtask_id);
      if (final && final.status !== 'pending') {
        return { ok: false, code: 'FORBIDDEN', error:
          'LOCAL_FINAL_ALREADY_STARTED: do not append another Worker to bypass final review. Correct the existing work or use longterm_subtask_wait(kind=owner) for a genuine blocker.' };
      }
    }
    const ordinal = existing.reduce((max, sub) => Math.max(max, sub.ordinal), 0) + 1;
    const dependsOn = (draft.dependsOnOrdinals ?? []).map((ordinalRef) => existing.find((sub) => sub.ordinal === ordinalRef)?.id ?? '');
    if (dependsOn.some((id) => !id)) {
      return { ok: false, code: 'VALIDATION', error: 'dependsOnOrdinals must reference existing sub-projects' };
    }
    const id = `lts_${uuidv4()}`;
    const now = nowIso();
    this.db.run(
      `INSERT INTO long_term_subtasks
       (id, task_id, ordinal, title, description, acceptance_criteria_json, status, depends_on_json, preferred_channel, notes, expected_minutes, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?)`,
      [
        id,
        taskId,
        ordinal,
        title,
        asText(draft.description ?? ''),
        JSON.stringify(draft.acceptanceCriteria ?? []),
        JSON.stringify(dependsOn),
        draft.preferredChannel && CHANNELS.includes(draft.preferredChannel) ? draft.preferredChannel : null,
        asText(draft.notes ?? ''),
        asExpectedMinutes(draft.expectedMinutes),
        now,
        now,
      ],
    );
    this.touch(taskId);
    this.addEvent(taskId, id, 'replanned', actor, `sub-project added (#${ordinal}): ${title}`);
    this.saveDb();
    const created = this.getSubtask(id);
    this.emitStatusChange(null, created, 'created');
    return created ? { ok: true, value: created } : { ok: false, code: 'NOT_FOUND', error: 'creation failed' };
  }

  /** Fetch older handoffs only on explicit request. Never inflate board or agent snapshots. */
  deliveryHistory(subtaskId: string, before: number): { revisions: TaskWorkerSubmission[]; hasMore: boolean } {
    if (!Number.isSafeInteger(before) || before < 1) throw new Error('Invalid delivery revision');
    const limit = 10;
    const rows = this.getAll<{ revision: number; submission_json: string }>(
      `SELECT revision, submission_json FROM long_term_delivery_history
       WHERE subtask_id = ? AND revision < ? ORDER BY revision DESC LIMIT ?`,
      [subtaskId, before, limit + 1],
    );
    return {
      revisions: rows.slice(0, limit).map(row => ({
        ...JSON.parse(row.submission_json) as TaskWorkerSubmission, revision: row.revision,
      })),
      hasMore: rows.length > limit,
    };
  }

  /**
   * Read-only view of all recorded delivery revisions for one subtask (current
   * live submission plus archived history rows, newest revision first).
   */
  listSubtaskDeliveries(subtaskId: string): {
    current: TaskWorkerSubmission | null;
    archived: TaskWorkerSubmission[];
  } {
    const sub = this.getSubtask(subtaskId);
    const archivedRows = this.getAll<{ revision: number; submission_json: string }>(
      `SELECT revision, submission_json FROM long_term_delivery_history
       WHERE subtask_id = ? ORDER BY revision DESC`,
      [subtaskId],
    );
    const archived: TaskWorkerSubmission[] = [];
    for (const row of archivedRows) {
      const parsed = parseJsonObject<TaskWorkerSubmission>(row.submission_json);
      if (parsed) {
        archived.push({ ...parsed, revision: row.revision });
      }
    }
    return { current: sub?.submission ?? null, archived };
  }

  /**
   * Persist an immutable verification record bound strictly to one deliveryId.
   * Safe even if the referenced delivery has not arrived locally yet (out-of-order
   * delivery streams); never mutates `submission_json` or attaches to another delivery.
   */
  recordDeliveryVerification(input: {
    taskId: string;
    subtaskId: string;
    deliveryId: string;
    deliveryRevision?: number | null;
    metabotId: number;
    passed: boolean;
    evidenceIds: string[];
    note?: string | null;
    reviewedAt?: string;
  }): {
    id: string;
    taskId: string;
    subtaskId: string;
    deliveryId: string;
    deliveryRevision: number | null;
    metabotId: number;
    passed: boolean;
    evidenceIds: string[];
    note: string | null;
    reviewedAt: string;
  } {
    const id = `dlvv_${uuidv4()}`;
    const reviewedAt = (input.reviewedAt ?? nowIso()).trim() || nowIso();
    const deliveryId = asText(input.deliveryId).trim();
    if (!deliveryId) throw new Error('DELIVERY_ID_REQUIRED');
    const deliveryRevision =
      typeof input.deliveryRevision === 'number' && Number.isSafeInteger(input.deliveryRevision) && input.deliveryRevision > 0
        ? input.deliveryRevision
        : null;
    const evidenceIds = [...new Set((input.evidenceIds ?? []).map((e) => asText(e).trim()).filter(Boolean))];
    const note = asText(input.note ?? '').trim() || null;
    this.db.run(
      `INSERT INTO long_term_delivery_verifications
        (id, task_id, subtask_id, delivery_id, delivery_revision, metabot_id, passed, evidence_ids_json, note, reviewed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        input.taskId,
        input.subtaskId,
        deliveryId,
        deliveryRevision,
        Math.trunc(input.metabotId),
        input.passed ? 1 : 0,
        JSON.stringify(evidenceIds),
        note,
        reviewedAt,
      ],
    );
    this.saveDb();
    return {
      id,
      taskId: input.taskId,
      subtaskId: input.subtaskId,
      deliveryId,
      deliveryRevision,
      metabotId: Math.trunc(input.metabotId),
      passed: Boolean(input.passed),
      evidenceIds,
      note,
      reviewedAt,
    };
  }

  listDeliveryVerifications(subtaskId: string): Array<{
    id: string;
    taskId: string;
    subtaskId: string;
    deliveryId: string;
    deliveryRevision: number | null;
    metabotId: number;
    passed: boolean;
    evidenceIds: string[];
    note: string | null;
    reviewedAt: string;
  }> {
    const rows = this.getAll<{
      id: string;
      task_id: string;
      subtask_id: string;
      delivery_id: string;
      delivery_revision: number | null;
      metabot_id: number;
      passed: number;
      evidence_ids_json: string;
      note: string | null;
      reviewed_at: string;
    }>(
      `SELECT id, task_id, subtask_id, delivery_id, delivery_revision, metabot_id, passed, evidence_ids_json, note, reviewed_at
         FROM long_term_delivery_verifications
        WHERE subtask_id = ?
        ORDER BY reviewed_at DESC`,
      [subtaskId],
    );
    return rows.map((row) => ({
      id: String(row.id ?? ''),
      taskId: String(row.task_id ?? ''),
      subtaskId: String(row.subtask_id ?? ''),
      deliveryId: String(row.delivery_id ?? ''),
      deliveryRevision:
        typeof row.delivery_revision === 'number' && Number.isFinite(row.delivery_revision)
          ? Math.trunc(row.delivery_revision)
          : null,
      metabotId: Number(row.metabot_id ?? 0),
      passed: Number(row.passed ?? 0) === 1,
      evidenceIds: parseJsonArray<string>(row.evidence_ids_json),
      note: row.note ?? null,
      reviewedAt: String(row.reviewed_at ?? ''),
    }));
  }

  getSubtask(subtaskId: string): LongTermSubtask | null {
    const row = this.getOne<SubtaskRow>('SELECT * FROM long_term_subtasks WHERE id = ?', [subtaskId]);
    return row ? this.mapSubtask(row) : null;
  }

  /** Owner/Twin may redefine any open sub-project at any time (requirements drift). */
  updateSubtask(input: LongTermSubtaskUpdateInput, actor: LongTermActor): LongTermResult<LongTermSubtask> {
    const current = this.getSubtask(input.subtaskId);
    if (!current) return { ok: false, code: 'NOT_FOUND', error: 'sub-project not found' };
    if (current.status === 'accepted' || current.status === 'skipped') {
      return { ok: false, code: 'VALIDATION', error: `cannot edit a ${current.status} sub-project` };
    }
    if (actor === 'twin' && ((input.preferredChannel !== undefined && input.preferredChannel !== current.preferredChannel)
        || input.assigneeMetabotId != null || input.metataskRoot != null)) {
      const grant = this.localGrant(current.taskId);
      if (grant?.final_subtask_id === current.id && !grant.revoked_at) {
        return { ok: false, code: 'FORBIDDEN', error:
          'LOCAL_FINAL_CHANNEL_LOCKED: keep the local Twin final step unassigned. For a genuine blocker use longterm_subtask_wait(kind=owner).' };
      }
    }
    const changes: string[] = [];
    const set = (column: string, value: unknown, label: string) => {
      this.db.run(`UPDATE long_term_subtasks SET ${column} = ? WHERE id = ?`, [value, current.id]);
      changes.push(label);
    };
    if (typeof input.title === 'string' && input.title.trim() && input.title.trim() !== current.title) {
      set('title', input.title.trim(), 'title');
    }
    if (typeof input.description === 'string' && input.description !== current.description) {
      set('description', input.description, 'description');
    }
    if (Array.isArray(input.acceptanceCriteria)) {
      set('acceptance_criteria_json', JSON.stringify(input.acceptanceCriteria), 'acceptance criteria');
    }
    if (typeof input.notes === 'string' && input.notes !== current.notes) set('notes', input.notes, 'notes');
    if (input.assigneeMetabotId !== undefined) {
      const nextAssignee = input.assigneeMetabotId === null ? null : asNullableInt(input.assigneeMetabotId);
      if ((nextAssignee !== null || input.assigneeMetabotId === null) && nextAssignee !== (current.assigneeMetabotId ?? null)) {
        set('assignee_metabot_id', nextAssignee, 'assignee');
      }
    }
    if (input.expectedMinutes !== undefined) {
      const next = asExpectedMinutes(input.expectedMinutes);
      if ((next !== null || input.expectedMinutes === null) && next !== current.expectedMinutes) {
        set('expected_minutes', next, 'expected duration');
      }
    }
    if (input.preferredChannel === null || CHANNELS.includes(input.preferredChannel as LongTermPreferredChannel)) {
      if (input.preferredChannel !== undefined && input.preferredChannel !== current.preferredChannel) {
        set('preferred_channel', input.preferredChannel, 'preferred channel');
      }
    }
    if (input.metataskRoot !== undefined && input.metataskRoot !== current.metataskRoot) {
      const nextRoot = input.metataskRoot === null ? null : String(input.metataskRoot).trim();
      if (nextRoot !== null && !/^[0-9a-f]{64}i0$/.test(nextRoot)) {
        return { ok: false, code: 'VALIDATION', error: 'metataskRoot must be a full 66-char pinId (64 hex + i0) or null' };
      }
      set('metatask_root', nextRoot, 'metatask link');
    }
    if (typeof input.ordinal === 'number' && Number.isInteger(input.ordinal) && input.ordinal > 0 && input.ordinal !== current.ordinal) {
      const occupied = this.getOne<SubtaskRow>('SELECT * FROM long_term_subtasks WHERE task_id = ? AND ordinal = ? AND id != ?', [
        current.taskId,
        input.ordinal,
        current.id,
      ]);
      if (occupied) return { ok: false, code: 'VALIDATION', error: `ordinal ${input.ordinal} is taken by another sub-project` };
      // An ordinal edit is a manual reorder — dependency-linked rows are
      // reordered by redefining dependencies, never by hand.
      if (this.dependencyLinkedIds(current.taskId).has(current.id)) {
        return { ok: false, code: 'VALIDATION', error: 'dependency-linked sub-projects cannot be reordered manually — redefine the dependencies instead' };
      }
      set('ordinal', input.ordinal, 'order');
    }
    if (Array.isArray(input.dependsOn)) {
      const siblings = new Set(this.listSubtaskRows(current.taskId).map((sub) => sub.id));
      for (const dep of input.dependsOn) {
        if (!siblings.has(dep)) return { ok: false, code: 'VALIDATION', error: `dependency ${dep} is not a sibling sub-project` };
        if (dep === current.id) return { ok: false, code: 'VALIDATION', error: 'a sub-project cannot depend on itself' };
      }
      const next = { ...current, dependsOn: input.dependsOn };
      if (this.hasDependencyCycle(next)) {
        return { ok: false, code: 'VALIDATION', error: 'dependency cycle detected' };
      }
      set('depends_on_json', JSON.stringify(input.dependsOn), 'dependencies');
    }
    if (changes.length === 0) return { ok: false, code: 'VALIDATION', error: 'nothing to update' };
    this.db.run('UPDATE long_term_subtasks SET updated_at = ? WHERE id = ?', [nowIso(), current.id]);
    this.touch(current.taskId);
    this.invalidateTwinReview(current);
    this.addEvent(current.taskId, current.id, 'replanned', actor, `redefined: ${changes.join(', ')}`);
    this.saveDb();
    this.emitTaskChanged(current.taskId, current.id, 'subtask', 'subtask_updated');
    const updated = this.getSubtask(current.id);
    return updated ? { ok: true, value: updated } : { ok: false, code: 'NOT_FOUND', error: 'sub-project not found' };
  }

  private hasDependencyCycle(start: LongTermSubtask): boolean {
    const byId = new Map(
      this.listSubtaskRows(start.taskId).map((row) => {
        const sub = this.mapSubtask(row);
        return [sub.id, sub.id === start.id ? start : sub] as const;
      }),
    );
    const visiting = new Set<string>();
    const done = new Set<string>();
    const visit = (id: string): boolean => {
      if (done.has(id)) return false;
      if (visiting.has(id)) return true;
      visiting.add(id);
      const node = byId.get(id);
      for (const dep of node?.dependsOn ?? []) {
        if (visit(dep)) return true;
      }
      visiting.delete(id);
      done.add(id);
      return false;
    };
    return visit(start.id);
  }

  /** Start pushing a sub-project. Refused while its dependencies are unmet. */
  beginSubtask(subtaskId: string, actor: LongTermActor, channel?: LongTermPreferredChannel | null): LongTermResult<LongTermSubtask> {
    const current = this.getSubtask(subtaskId);
    if (!current) return { ok: false, code: 'NOT_FOUND', error: 'sub-project not found' };
    if (current.status !== 'pending' && current.status !== 'in_progress') {
      return { ok: false, code: 'VALIDATION', error: `cannot begin from status ${current.status}` };
    }
    const siblings = this.listSubtaskRows(current.taskId).map((row) => this.mapSubtask(row));
    const unmet = current.dependsOn.filter((dep) => siblings.find((sub) => sub.id === dep)?.status !== 'accepted');
    if (unmet.length > 0) {
      const titles = unmet.map((dep) => siblings.find((sub) => sub.id === dep)?.title ?? dep);
      return { ok: false, code: 'VALIDATION', error: `dependencies not yet accepted: ${titles.join('; ')}` };
    }
    const task = this.getTaskRow(current.taskId);
    if (task?.stage === 'defining') {
      return { ok: false, code: 'VALIDATION', error: 'activate the task first (owner confirms the plan)' };
    }
    if (task?.stage === 'paused' || task?.stage === 'done' || task?.stage === 'cancelled') {
      return { ok: false, code: 'VALIDATION', error: `task is ${task.stage}` };
    }
    const channelClause = channel && CHANNELS.includes(channel) ? channel : current.preferredChannel;
    if (actor === 'twin' && channelClause !== current.preferredChannel) {
      const grant = this.localGrant(current.taskId);
      if (grant?.final_subtask_id === subtaskId && !grant.revoked_at) {
        // The DAG may already have begun the unassigned Twin consolidation.
        // A duplicate begin is not a new owner instruction or a replan.
        return { ok: false, code: 'VALIDATION', error:
          'LOCAL_FINAL_CHANNEL_LOCKED: keep the existing Twin consolidation channel. Check task_get. If pending, begin without channel. If already in progress, continue it directly. For an actual owner decision use a Studio escalation.' };
      }
    }
    if (current.status === 'in_progress') {
      // DAG unlock can start this step before the Twin explicitly begins it.
      // A retry must not steal focus or reset the supervisor's start time.
      if (channelClause === current.preferredChannel) return { ok: true, value: current };
      return this.updateSubtask({ subtaskId, preferredChannel: channelClause }, actor);
    }
    this.db.run(
      "UPDATE long_term_subtasks SET status = 'in_progress', preferred_channel = ?, wait_note = '', wait_until = NULL, updated_at = ? WHERE id = ?",
      [channelClause, nowIso(), subtaskId],
    );
    // Pin the board focus onto the sub-project being pushed.
    this.db.run('UPDATE long_term_tasks SET current_subtask_id = ?, updated_at = ? WHERE id = ?', [subtaskId, nowIso(), current.taskId]);
    this.addEvent(current.taskId, subtaskId, 'began', actor, `began (channel: ${channelClause ?? 'undecided'})`);
    this.saveDb();
    const updated = this.getSubtask(subtaskId);
    this.emitStatusChange(current, updated, 'began');
    return updated ? { ok: true, value: updated } : { ok: false, code: 'NOT_FOUND', error: 'sub-project not found' };
  }

  /** Park the current sub-project on a blocking point (owner decision / external condition). */
  waitSubtask(
    subtaskId: string,
    input: { kind: 'owner' | 'external'; note: string; waitUntil?: string | null },
    actor: LongTermActor,
  ): LongTermResult<LongTermSubtask> {
    const current = this.getSubtask(subtaskId);
    if (!current) return { ok: false, code: 'NOT_FOUND', error: 'sub-project not found' };
    if (current.status !== 'in_progress' && current.status !== 'waiting_owner' && current.status !== 'waiting_external') {
      return { ok: false, code: 'VALIDATION', error: `cannot wait from status ${current.status}` };
    }
    if (input.waitUntil != null) {
      const waitUntilText = asText(input.waitUntil).trim();
      if (!WAIT_UNTIL_STRICT_ISO.test(waitUntilText) || !Number.isFinite(Date.parse(waitUntilText))) {
        return {
          ok: false,
          code: 'VALIDATION',
          error: 'waitUntil must be a full ISO timestamp WITH timezone offset (Z or ±HH:MM), converted to the owner\'s local timezone — bare local times, date-only strings, and unparseable values are rejected',
        };
      }
    }
    const status: LongTermSubtaskStatus = input.kind === 'owner' ? 'waiting_owner' : 'waiting_external';
    this.db.run('UPDATE long_term_subtasks SET status = ?, wait_note = ?, wait_until = ?, updated_at = ? WHERE id = ?', [
      status,
      asText(input.note),
      input.waitUntil ?? null,
      nowIso(),
      subtaskId,
    ]);
    this.addEvent(current.taskId, subtaskId, 'waiting', actor, `${input.kind}: ${asText(input.note)}`);
    this.saveDb();
    const updated = this.getSubtask(subtaskId);
    this.emitStatusChange(current, updated, input.kind === 'owner' ? 'waiting_owner' : 'waiting_external');
    if (updated && updated.status === current.status) {
      // Re-recording the brief on an already-waiting sub-project keeps the
      // status but changes what the owner reads — still a ledger change.
      this.emitTaskChanged(updated.taskId, updated.id, 'subtask', 'subtask_wait_note');
    }
    return updated ? { ok: true, value: updated } : { ok: false, code: 'NOT_FOUND', error: 'sub-project not found' };
  }

  /**
   * Validate evidence entries (kind gate + per-kind URI shape); null = valid.
   * Shared by every evidence-bearing path (proposal, task-level completion) —
   * the acceptance chain is only as good as its evidence, and a criterion
   * "proven" by a malformed URI was never proven.
   */
  private validateEvidenceInput(evidence: LongTermEvidence[]): string | null {
    if (evidence.length === 0) return 'at least one evidence URI is required';
    const unknownKind = evidence.find((entry) => !EVIDENCE_KINDS.includes(asText(entry.kind).trim()));
    if (unknownKind) {
      return `unknown evidence kind "${asText(unknownKind.kind)}" — allowed: ${EVIDENCE_KINDS.join(' | ')}`;
    }
    const malformed = evidence.filter((entry) => {
      const uri = asText(entry.uri).trim();
      const kind = asText(entry.kind).trim();
      if (kind === 'pin') return !uri.startsWith('pin://');
      if (kind === 'metaapp') return !uri.startsWith('metaapp://');
      if (kind === 'metafile') return !uri.startsWith('metafile://');
      if (kind === 'url') return !/^https?:\/\//.test(uri);
      if (kind === 'dir') return !uri.startsWith('/') && !/^[A-Za-z]:[\\/]/.test(uri);
      if (kind === 'file') return !uri.startsWith('/') && !/^[A-Za-z]:[\\/]/.test(uri);
      return false;
    });
    if (malformed.length > 0) {
      return `malformed evidence URI(s): ${malformed.map((entry) => `${asText(entry.kind) || 'untyped'} ${asText(entry.uri).slice(0, 80)}`).join('; ')}`;
    }
    return null;
  }

  private invalidateTwinReview(sub: LongTermSubtask): void {
    const report = sub.submission?.twinVerification;
    if (!report || report.invalidatedAt) return;
    this.db.run('UPDATE long_term_subtasks SET submission_json = ? WHERE id = ?', [
      JSON.stringify({ ...sub.submission, twinVerification: { ...report, invalidatedAt: nowIso() } }), sub.id,
    ]);
  }

  verificationTarget(subtaskId: string) {
    const sub = this.getSubtask(subtaskId);
    if (!sub?.submission || sub.submission.outcome !== 'ready_for_review' || sub.leaseAttemptId
        || sub.status !== 'in_progress' || this.getTaskRow(sub.taskId)?.stage !== 'active') {
      throw new Error('WORKER_DELIVERY_NOT_READY');
    }
    if (this.hasActiveLocalReview(sub.taskId)) {
      const issue = localWorkerEvidenceError(sub.ordinal, sub.submission, 'review');
      if (issue) throw new Error(issue);
    }
    if (!sub.acceptanceCriteria.length) throw new Error('DEFINE_ACCEPTANCE_CRITERIA_FIRST');
    const event = this.getLatestSubtaskEventOfKinds(sub.taskId, sub.id, ['submitted', 'assigned', 'rejected']);
    if (event?.kind !== 'submitted') throw new Error('FRESH_DELIVERY_REQUIRED');
    const plan = this.getLatestSubtaskEventOfKinds(sub.taskId, sub.id, ['replanned']);
    return { sub, token: `${sub.id}/${event.id}/${plan?.id ?? 0}`, after: Math.max(Date.parse(sub.submission.submittedAt), Date.parse(plan?.createdAt ?? sub.submission.submittedAt)) };
  }

  // A completed attempt is still correctable until the Twin accepts it.
  // Never select a step by name, worker alone or most recent activity.
  revisionTarget(sub: LongTermSubtask, twinId: number) {
    const delivery = sub.submission;
    if (!delivery?.workerSessionId || sub.status !== 'in_progress' || sub.leaseAttemptId) return;
    const row = this.getOne<{ stepId: string }>(`SELECT s.id AS stepId FROM orchestration_tasks t
      JOIN orchestration_steps s ON s.task_id=t.id
      JOIN orchestration_attempts a ON a.id=s.active_attempt_id AND a.step_id=s.id
      WHERE t.longterm_task_id=? AND t.longterm_subtask_id=? AND t.twin_metabot_id=?
        AND t.status='review' AND a.status='completed' AND a.worker_session_id=? AND a.worker_metabot_id=?`,
    [sub.taskId,sub.id,twinId,delivery.workerSessionId,delivery.workerMetabotId]);
    return row ? { tool:'twin_task_reassign', stepId:row.stepId, workerMetabotId:delivery.workerMetabotId } : undefined;
  }

  // An owner choice can require a fresh version of an already checked
  // intermediate file. Only the same Worker may replace a specific revision,
  // while the sole consumer is the still-unpublished Twin report.
  canReviseLocalInput(sub: LongTermSubtask, workerId: number, version: number, caller: TwinCaller): boolean {
    const grant = this.localGrant(sub.taskId);
    if (!grant || grant.revoked_at || grant.final_subtask_id === sub.id || !Number.isSafeInteger(version)
        || sub.status !== 'accepted' || sub.acceptedBy !== 'twin' || sub.leaseAttemptId || sub.metataskRoot
        || sub.submission?.revision !== version || sub.assigneeMetabotId !== workerId
        || sub.submission.workerMetabotId !== workerId || sub.submission.twinVerification?.metabotId !== caller.metabotId
        || reviewBlocker(sub) || !this.localReviewRequest(sub.taskId, caller)) return false;
    const steps = this.listSubtaskRows(sub.taskId).map(row => this.mapSubtask(row));
    const final = steps.find(s => s.id === grant.final_subtask_id);
    return Boolean(final && ['pending','in_progress'].includes(final.status) && !final.submission
      && !final.leaseAttemptId && !final.evidence.length && final.dependsOn.includes(sub.id)
      && !steps.some(s => (s.id !== final.id && s.dependsOn.includes(sub.id)) || s.status === 'waiting_owner')
      && !this.getOne('SELECT 1 FROM long_term_tasks WHERE parent_task_id=? LIMIT 1',[sub.taskId])
      && this.getOne("SELECT 1 FROM sqlite_master WHERE type='table' AND name='studio_decision_queue'")
      && !this.getOne(`SELECT 1 FROM studio_decision_queue WHERE longterm_task_id=? AND status IN ('queued','presenting') LIMIT 1`,[sub.taskId]));
  }

  recordTwinVerification(subtaskId: string, token: string, report: TwinVerification): void {
    const target = this.verificationTarget(subtaskId);
    if (target.token !== token) throw new Error('STALE_DELIVERY');
    const sub = target.sub;
    const grant = this.localGrant(sub.taskId);
    if (grant && !grant.revoked_at && (grant.twin_metabot_id !== report.metabotId
        || report.requestMessageId !== grant.origin_message_id
        || report.checks.length !== sub.acceptanceCriteria.length + 1)) {
      throw new Error('ORIGINAL_REQUEST_CHECK_REQUIRED: read task_subtask_verify with subtaskId alone and verify every numbered criterion.');
    }
    const boundReport: TwinVerification = {
      ...report,
      ...(sub.submission?.deliveryId ? { deliveryId: sub.submission.deliveryId } : {}),
      ...(typeof sub.submission?.revision === 'number' ? { deliveryRevision: sub.submission.revision } : {}),
    };
    const submission = { ...sub.submission!, twinVerification: boundReport };
    this.db.run('UPDATE long_term_subtasks SET submission_json = ?, updated_at = ? WHERE id = ?',
      [JSON.stringify(submission), nowIso(), sub.id]);
    const evidenceIds = [...new Set(boundReport.checks.flatMap(c => c.evidence ?? [c]).map(e => e.resultId).filter(Boolean))];
    if (boundReport.deliveryId) {
      this.db.run(
        `INSERT INTO long_term_delivery_verifications
          (id, task_id, subtask_id, delivery_id, delivery_revision, metabot_id, passed, evidence_ids_json, note, reviewed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          `dlvv_${uuidv4()}`,
          sub.taskId,
          sub.id,
          boundReport.deliveryId,
          boundReport.deliveryRevision ?? null,
          Math.trunc(boundReport.metabotId),
          boundReport.passed ? 1 : 0,
          JSON.stringify(evidenceIds),
          boundReport.passed ? 'passed' : (boundReport.failure ?? 'not_verified'),
          boundReport.reviewedAt || nowIso(),
        ],
      );
    }
    this.addEvent(sub.taskId, sub.id, 'note', 'twin',
      `Twin review ${token}: ${boundReport.passed ? 'passed' : boundReport.failure ?? 'not_verified'} · ${evidenceIds.join(', ')}`);
    this.touch(sub.taskId);
    this.saveDb();
    this.emitTaskChanged(sub.taskId, sub.id, 'subtask', 'twin_verification');
  }

  /** Twin presents evidence against the acceptance criteria and asks the owner to accept. */
  proposeSubtask(subtaskId: string, input: { evidence: LongTermEvidence[]; summary: string }, actor: LongTermActor): LongTermResult<LongTermSubtask> {
    const current = this.getSubtask(subtaskId);
    if (!current) return { ok: false, code: 'NOT_FOUND', error: 'sub-project not found' };
    if (actor === 'twin') {
      const blocker = reviewBlocker(current);
      if (blocker) return { ok: false, code: 'VALIDATION', error: blocker };
    }
    if (current.status !== 'in_progress' && current.status !== 'waiting_external') {
      return { ok: false, code: 'VALIDATION', error: `cannot propose acceptance from status ${current.status}` };
    }
    const evidence = (input.evidence ?? []).filter((entry) => entry && asText(entry.uri).trim());
    const evidenceError = this.validateEvidenceInput(evidence);
    if (evidenceError) return { ok: false, code: 'VALIDATION', error: evidenceError };
    this.db.run(
      "UPDATE long_term_subtasks SET status = 'waiting_owner', evidence_json = ?, wait_note = ?, wait_until = NULL, updated_at = ? WHERE id = ?",
      [
        JSON.stringify(evidence),
        // The proposal note IS the owner's decision brief: keep it whole (an
        // acceptance proposal carries the same background/options/recommendation
        // structure), trimming only against a pathological payload.
        `acceptance proposed: ${asText(input.summary).slice(0, WAIT_NOTE_MAX_CHARS)}`,
        nowIso(),
        subtaskId,
      ],
    );
    this.addEvent(current.taskId, subtaskId, 'proposed', actor, asText(input.summary).slice(0, 1000));
    this.saveDb();
    const updated = this.getSubtask(subtaskId);
    this.emitStatusChange(current, updated, 'proposed');
    return updated ? { ok: true, value: updated } : { ok: false, code: 'NOT_FOUND', error: 'sub-project not found' };
  }

  /**
   * Accept a sub-project. Actor 'twin' requires the task's acceptance_delegate
   * flag (owner granted it once, explicitly); otherwise owner-only. When every
   * live sub-project is accepted the task itself completes.
   */
  acceptSubtask(subtaskId: string, actor: LongTermActor, note = '', reportHtmlPath?: string, decisionId?: string,
    caller?: TwinCaller & { ownerMessageId?: string | null }): LongTermResult<LongTermSubtask> {
    const current = this.getSubtask(subtaskId);
    if (!current) return { ok: false, code: 'NOT_FOUND', error: 'sub-project not found' };
    if (actor === 'twin') {
      const blocker = reviewBlocker(current);
      if (blocker) return { ok: false, code: 'VALIDATION', error: blocker };
    }
    const task = this.getTaskRow(current.taskId);
    if (!task) return { ok: false, code: 'NOT_FOUND', error: 'task not found' };
    if (actor === 'twin' && !this.allowsDelegation(task)) {
      return { ok: false, code: 'FORBIDDEN', error: 'acceptance is owner-only for this task (delegate switch is off)' };
    }
    if (current.status !== 'waiting_owner' && current.status !== 'in_progress') {
      return { ok: false, code: 'VALIDATION', error: `cannot accept from status ${current.status}` };
    }
    // A failed Studio resolution and another tool call may arrive in one turn.
    // Do not let the second call unlock dependants ahead of the owner's ruling.
    // Joint review members can be in progress while only the anchor is
    // waiting_owner. Use the same binding as the task board and owner IPC.
    if (actor === 'twin' && hasOpenTaskDecision(this.db, current.id)) {
      return { ok: false, code: 'VALIDATION',
        error: 'STUDIO_DECISION_PENDING: resolve the linked Studio decision before accepting or starting dependent work.' };
    }
    let receipt: LongTermEvidence['twinLocalReceipt'];
    const grant = actor === 'twin' ? this.localGrant(task.id) : null;
    if (actor === 'twin' && !grant && task.origin_channel === 'studio'
        && this.listSubtaskRows(task.id).every(s => s.id === current.id || s.status === 'accepted' || s.status === 'skipped')) {
      if (!this.approvedStudioProposal(task,current,caller,reportHtmlPath?.trim())) {
        return {ok:false,code:'FORBIDDEN',error:'OWNER_RULING_REQUIRED: no verified approval of this final delivery. A prior A/B choice or ownerApprovedInChat flag cannot approve it. Present the file once for native Studio acceptance and wait.'};
      }
      actor = 'owner';
    }
    if (grant) {
      const steps = this.listSubtaskRows(task.id).map(s => this.mapSubtask(s));
      if (grant.final_subtask_id === current.id || steps.every(s => s.id === current.id || ['accepted','skipped'].includes(s.status))) {
        try {
          receipt = reviewTwinLocalReport(this.db, grant, caller, current, steps, reportHtmlPath?.trim(), note);
        } catch (err) {
          return { ok: false, code: 'FORBIDDEN', error: `LOCAL_REVIEW_BLOCKED: ${err instanceof Error ? err.message : 'missing proof'}. Do not retry unchanged or self-submit as a Worker. Correct the evidence or request explicit Studio acceptance.` };
        }
      } else if (reportHtmlPath !== undefined) {
        return { ok: false, code: 'VALIDATION', error: 'Only the final consolidation step can attach the accepted report.' };
      }
    }
    // Attach the Twin's consolidated report to the same transition as the
    // verdict. Keep proposals and Worker evidence intact for later review.
    let evidenceJson: string | null = null;
    if (reportHtmlPath !== undefined) {
      const uri = asText(reportHtmlPath).trim();
      let valid = false;
      if (isAbsolute(uri) && !/^[\\/]{2}/.test(uri) && /\.html?$/i.test(uri)) {
        try { valid = statSync(uri).isFile(); } catch { /* Missing or unreadable path. */ }
      }
      if (!valid) return { ok: false, code: 'VALIDATION', error: 'reportHtmlPath must point to an existing local HTML file (absolute path)' };
      const existing = current.evidence.find(entry => entry.kind === 'file' && entry.uri === uri);
      const report: LongTermEvidence = { ...existing, kind: 'file', uri, acceptedReport: true };
      delete report.twinLocalReceipt;
      if (receipt) report.twinLocalReceipt = receipt;
      if (decisionId && actor === 'owner') report.acceptedDecisionId = decisionId;
      evidenceJson = JSON.stringify([report, ...current.evidence.filter(entry => entry.kind !== 'file' || entry.uri !== uri)]);
    }
    const now = nowIso();
    this.db.run(
      "UPDATE long_term_subtasks SET status = 'accepted', accepted_by = ?, accepted_at = ?, wait_note = '', wait_until = NULL, lease_attempt_id = NULL, lease_claimed_at = NULL, evidence_json = COALESCE(?, evidence_json), updated_at = ? WHERE id = ?",
      [actor, now, evidenceJson, now, subtaskId],
    );
    // Clear the focus pin when it pointed here so derivation moves on.
    if (task.current_subtask_id === subtaskId) {
      this.db.run('UPDATE long_term_tasks SET current_subtask_id = NULL WHERE id = ?', [task.id]);
    }
    this.addEvent(task.id, subtaskId, 'accepted', actor, note || `accepted by ${actor}`);
    const remaining = this.listSubtaskRows(task.id)
      .map((row) => this.mapSubtask(row))
      .filter((sub) => sub.status !== 'accepted' && sub.status !== 'skipped');
    if (remaining.length === 0 && task.stage === 'active') {
      this.db.run("UPDATE long_term_tasks SET stage = 'done', done_at = ?, updated_at = ? WHERE id = ?", [now, now, task.id]);
      this.addEvent(task.id, null, 'completed', actor, 'all sub-projects accepted — task complete');
    } else {
      this.touch(task.id);
    }
    this.saveDb();
    const updated = this.getSubtask(subtaskId);
    this.emitStatusChange(current, updated, 'accepted');
    return updated ? { ok: true, value: updated } : { ok: false, code: 'NOT_FOUND', error: 'sub-project not found' };
  }

  /**
   * Skip one open sub-project: "this sub-project is no longer needed". The
   * skip is a verdict on the PLAN, not the work — it never fakes acceptance,
   * so progress math stays honest. Twin may skip freely (same replanning
   * authority as updateSubtask), EXCEPT when the skip would close the last
   * open sub-project of an active task — that carries acceptance authority
   * and requires the delegate switch.
   */
  skipSubtask(subtaskId: string, actor: LongTermActor, reason = ''): LongTermResult<LongTermSubtask> {
    const current = this.getSubtask(subtaskId);
    if (!current) return { ok: false, code: 'NOT_FOUND', error: 'sub-project not found' };
    const task = this.getTaskRow(current.taskId);
    if (!task) return { ok: false, code: 'NOT_FOUND', error: 'task not found' };
    if (current.status === 'accepted' || current.status === 'skipped') {
      return { ok: false, code: 'VALIDATION', error: `cannot skip a ${current.status} sub-project` };
    }
    if (task.stage === 'done' || task.stage === 'cancelled') {
      return { ok: false, code: 'VALIDATION', error: `task is ${task.stage}` };
    }
    const remainingAfter = this.listSubtaskRows(task.id)
      .map((row) => this.mapSubtask(row))
      .filter((sub) => sub.id !== subtaskId && sub.status !== 'accepted' && sub.status !== 'skipped');
    const closesTask = remainingAfter.length === 0 && task.stage === 'active';
    const grant = actor === 'twin' ? this.localGrant(task.id) : null;
    if (grant && (closesTask || current.id === grant.final_subtask_id)) {
      return { ok: false, code: 'FORBIDDEN', error: 'LOCAL_REPORT_REQUIRED: skipping cannot stand in for final review.' };
    }
    if (actor === 'twin' && task.origin_channel === 'studio' && !remainingAfter.length) {
      return { ok:false, code:'FORBIDDEN', error:'OWNER_RULING_REQUIRED: skipping cannot replace Studio acceptance.' };
    }
    if (actor === 'twin' && closesTask && !this.allowsDelegation(task)) {
      return {
        ok: false,
        code: 'FORBIDDEN',
        error: 'skipping the last open sub-project completes the task — acceptance is owner-only for this task (delegate switch is off)',
      };
    }
    const now = nowIso();
    this.db.run(
      "UPDATE long_term_subtasks SET status = 'skipped', wait_note = '', wait_until = NULL, lease_attempt_id = NULL, lease_claimed_at = NULL, updated_at = ? WHERE id = ?",
      [now, subtaskId],
    );
    if (task.current_subtask_id === subtaskId) {
      this.db.run('UPDATE long_term_tasks SET current_subtask_id = NULL WHERE id = ?', [task.id]);
    }
    const reasonText = asText(reason).trim().slice(0, 1000);
    this.addEvent(task.id, subtaskId, 'skipped', actor, reasonText || `skipped by ${actor}`);
    if (closesTask) {
      this.db.run("UPDATE long_term_tasks SET stage = 'done', done_at = ?, updated_at = ? WHERE id = ?", [now, now, task.id]);
      this.addEvent(task.id, null, 'completed', actor, 'all sub-projects accepted or skipped — task complete');
    } else {
      this.touch(task.id);
    }
    this.saveDb();
    const updated = this.getSubtask(subtaskId);
    this.emitStatusChange(current, updated, 'skipped');
    return updated ? { ok: true, value: updated } : { ok: false, code: 'NOT_FOUND', error: 'sub-project not found' };
  }

  /** Reject a proposed acceptance: back to in_progress with the owner's feedback. */
  rejectSubtask(subtaskId: string, actor: LongTermActor, feedback: string): LongTermResult<LongTermSubtask> {
    const current = this.getSubtask(subtaskId);
    if (!current) return { ok: false, code: 'NOT_FOUND', error: 'sub-project not found' };
    if (current.status !== 'waiting_owner') {
      return { ok: false, code: 'VALIDATION', error: `cannot reject from status ${current.status}` };
    }
    const text = asText(feedback).trim();
    if (!text) return { ok: false, code: 'VALIDATION', error: 'feedback is required (it steers the next iteration)' };
    this.db.run(
      "UPDATE long_term_subtasks SET status = 'in_progress', lease_attempt_id = NULL, lease_claimed_at = NULL, updated_at = ? WHERE id = ?",
      [nowIso(), subtaskId],
    );
    this.invalidateTwinReview(current);
    this.addEvent(current.taskId, subtaskId, 'rejected', actor, text.slice(0, 1000));
    this.touch(current.taskId);
    this.saveDb();
    const updated = this.getSubtask(subtaskId);
    this.emitStatusChange(current, updated, 'rejected');
    return updated ? { ok: true, value: updated } : { ok: false, code: 'NOT_FOUND', error: 'sub-project not found' };
  }

  /** Leave a waiting state (owner answered / external condition changed). */
  unblockSubtask(subtaskId: string, actor: LongTermActor, note = ''): LongTermResult<LongTermSubtask> {
    const current = this.getSubtask(subtaskId);
    if (!current) return { ok: false, code: 'NOT_FOUND', error: 'sub-project not found' };
    if (current.status !== 'waiting_owner' && current.status !== 'waiting_external') {
      return { ok: false, code: 'VALIDATION', error: `not waiting (status ${current.status})` };
    }
    this.db.run("UPDATE long_term_subtasks SET status = 'in_progress', wait_note = '', wait_until = NULL, updated_at = ? WHERE id = ?", [
      nowIso(),
      subtaskId,
    ]);
    this.addEvent(current.taskId, subtaskId, 'unblocked', actor, note || 'resumed');
    this.touch(current.taskId);
    this.saveDb();
    const updated = this.getSubtask(subtaskId);
    this.emitStatusChange(current, updated, 'unblocked');
    return updated ? { ok: true, value: updated } : { ok: false, code: 'NOT_FOUND', error: 'sub-project not found' };
  }

  /** Bind (or rebind) the cowork session that hosts this sub-project's work.
   *  Rotation-safe: every bind appends to session_history, which the
   *  supervision telemetry spans — a rotation must not blind the detectors. */
  bindSession(subtaskId: string, sessionId: string, actor: LongTermActor): LongTermResult<LongTermSubtask> {
    const current = this.getSubtask(subtaskId);
    if (!current) return { ok: false, code: 'NOT_FOUND', error: 'sub-project not found' };
    const trimmed = asText(sessionId).trim();
    if (!trimmed) return { ok: false, code: 'VALIDATION', error: 'sessionId is required' };
    const history = [...current.sessionHistory];
    if (!history.includes(trimmed)) history.push(trimmed);
    const now = nowIso();
    this.db.run('UPDATE long_term_subtasks SET session_id = ?, session_history_json = ?, updated_at = ? WHERE id = ?', [
      trimmed,
      JSON.stringify(history),
      now,
      subtaskId,
    ]);
    this.upsertSessionLinkRow(current.taskId, trimmed, { subtaskId, role: 'discussion' }, now);
    this.addEvent(current.taskId, subtaskId, 'note', actor, `session bound: ${trimmed}`);
    this.touch(current.taskId);
    this.saveDb();
    this.emitTaskChanged(current.taskId, subtaskId, 'subtask', 'subtask_session_bound');
    const updated = this.getSubtask(subtaskId);
    return updated ? { ok: true, value: updated } : { ok: false, code: 'NOT_FOUND', error: 'sub-project not found' };
  }

  // ── session links, worker blackboard, leases & fast search ───────────────

  private upsertSessionLinkRow(
    taskId: string,
    sessionId: string,
    options: {
      subtaskId?: string | null;
      role?: TaskSessionLinkRole;
      channel?: TaskOriginChannel | null;
      anchorMessageId?: string | null;
    } = {},
    atIso: string = nowIso(),
  ): void {
    const sid = asText(sessionId).trim();
    if (!sid) return;
    const role: TaskSessionLinkRole =
      options.role && SESSION_LINK_ROLES.includes(options.role) ? options.role : 'discussion';
    const channel: TaskOriginChannel | null =
      options.channel && ORIGIN_CHANNELS.includes(options.channel) ? options.channel : null;
    const subtaskId = asText(options.subtaskId ?? '').trim() || null;
    const anchorMessageId = asText(options.anchorMessageId ?? '').trim() || null;
    this.db.run(
      `INSERT INTO task_session_links (task_id, session_id, subtask_id, role, channel, anchor_message_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(task_id, session_id) DO UPDATE SET
         subtask_id = COALESCE(excluded.subtask_id, task_session_links.subtask_id),
         role = CASE WHEN task_session_links.role = 'origin' THEN 'origin' ELSE excluded.role END,
         channel = COALESCE(excluded.channel, task_session_links.channel),
         anchor_message_id = COALESCE(excluded.anchor_message_id, task_session_links.anchor_message_id),
         updated_at = excluded.updated_at`,
      [taskId, sid, subtaskId, role, channel, anchorMessageId, atIso, atIso],
    );
  }

  linkSession(
    taskId: string,
    sessionId: string,
    options: {
      subtaskId?: string | null;
      role?: TaskSessionLinkRole;
      channel?: TaskOriginChannel | null;
      anchorMessageId?: string | null;
    } = {},
  ): LongTermResult<TaskSessionLink> {
    const row = this.getTaskRow(taskId);
    if (!row) return { ok: false, code: 'NOT_FOUND', error: 'task not found' };
    const sid = asText(sessionId).trim();
    if (!sid) return { ok: false, code: 'VALIDATION', error: 'sessionId is required' };
    this.upsertSessionLinkRow(taskId, sid, options);
    this.saveDb();
    this.emitTaskChanged(taskId, options.subtaskId ?? null, 'task', 'task_session_linked');
    const linkRow = this.getOne<SessionLinkRow>(
      'SELECT * FROM task_session_links WHERE task_id = ? AND session_id = ?',
      [taskId, sid],
    );
    return linkRow
      ? { ok: true, value: this.mapSessionLink(linkRow) }
      : { ok: false, code: 'NOT_FOUND', error: 'session link failed' };
  }

  // A dedicated supervision session exists before the first subtask binding.
  // Only the active private supervisor can inspect a local delivery without
  // taking over the owner's tabs. Recheck the same scope after rendering.
  localReviewWorkspace(sessionId: string): string | null {
    const taskId = this.supervisedTaskId(sessionId);
    if (!taskId) return null;
    const row = this.getOne<{ cwd: string }>(`SELECT s.cwd FROM long_term_tasks t
      JOIN long_term_local_grants g ON g.task_id=t.id AND g.origin_message_id=t.origin_message_id
      JOIN cowork_sessions s ON s.metabot_id=g.twin_metabot_id AND s.id=?
      WHERE t.id=? AND t.stage='active' AND t.acceptance_delegate=1 AND g.revoked_at IS NULL
        AND t.origin_channel='studio' AND s.auto_origin='orchestration'`, [sessionId, taskId]);
    return row?.cwd || null;
  }

  // Only the task-scoped mapping establishes ownership, never a title or Studio scope.
  private supervisedTaskId(sessionId: string): string | null {
    if (!this.getOne("SELECT 1 FROM sqlite_master WHERE type='table' AND name='kv'")) return null;
    const prefix = 'studio_supervision_session:ltt:';
    const match = this.getOne<{ key: string }>(
      "SELECT key FROM kv WHERE key GLOB 'studio_supervision_session:ltt:*' AND value = ? LIMIT 1",
      [JSON.stringify(sessionId)],
    );
    return match?.key.slice(prefix.length) || null;
  }

  listSessionLinks(taskId: string): TaskSessionLink[] {
    return this.getAll<SessionLinkRow>(
      'SELECT * FROM task_session_links WHERE task_id = ? ORDER BY updated_at DESC',
      [taskId],
    ).map((r) => this.mapSessionLink(r));
  }

  /**
   * List all tasks associated with `sessionId` (many-to-many: origin, linked
   * discussions, bound subtasks, or session history), open tasks first.
   */
  listTasksForSession(sessionId: string): LongTermTaskSummary[] {
    const sid = asText(sessionId).trim();
    if (!sid) return [];
    const matchedIds = new Set<string>();
    const supervisorTask = this.supervisedTaskId(sid);
    if (supervisorTask) matchedIds.add(supervisorTask);
    for (const r of this.getAll<{ task_id: string }>('SELECT task_id FROM task_session_links WHERE session_id = ?', [sid])) {
      if (r.task_id) matchedIds.add(r.task_id);
    }
    for (const r of this.getAll<{ id: string }>(
      'SELECT id FROM long_term_tasks WHERE definition_session_id = ? OR origin_session_id = ?',
      [sid, sid],
    )) {
      if (r.id) matchedIds.add(r.id);
    }
    for (const r of this.getAll<SubtaskRow>(
      'SELECT * FROM long_term_subtasks WHERE session_id = ? OR instr(session_history_json, ?) > 0',
      [sid, sid],
    )) {
      if (r.session_id === sid || parseJsonArray<string>(r.session_history_json).includes(sid)) {
        matchedIds.add(r.task_id);
      }
    }
    const out: LongTermTaskSummary[] = [];
    for (const id of matchedIds) {
      const row = this.getTaskRow(id);
      if (!row || row.stage === 'cancelled') continue;
      const subtasks = this.listSubtaskRows(row.id).map((s) => this.mapSubtask(s));
      out.push(this.toSummary(row, subtasks));
    }
    return out.sort((a, b) => {
      const aOpen = a.stage === 'done' ? 1 : 0;
      const bOpen = b.stage === 'done' ? 1 : 0;
      if (aOpen !== bOpen) return aOpen - bOpen;
      return b.updatedAt.localeCompare(a.updatedAt);
    });
  }

  /**
   * Claim an exclusive execution lease on an open subtask so two parallel
   * sessions cannot accidentally build conflicting branches for the same item
   * (prevents the 2026-11-17 G1 duplicate-execution merge collision).
   */
  claimSubtaskLease(
    subtaskId: string,
    input: {
      assigneeMetabotId: number;
      attemptId: string;
      workerSessionId?: string | null;
      forceSupersede?: boolean;
      localRevision?: { version: number; caller: TwinCaller };
      revisionCriteria?: string[];
    },
    actor: LongTermActor,
  ): LongTermResult<LongTermSubtask> {
    const current = this.getSubtask(subtaskId);
    if (!current) return { ok: false, code: 'NOT_FOUND', error: 'subtask not found' };
    const revision = input.localRevision;
    if (this.isReservedLocalFinal(current)) {
      return {ok:false,code:'FORBIDDEN',error:'LOCAL_FINAL_NOT_WORKER: only the Twin may consolidate this report.'};
    }
    if (revision && (actor !== 'twin' || !this.canReviseLocalInput(current, input.assigneeMetabotId, revision.version, revision.caller))) {
      return { ok:false, code:'CONFLICT', error:'LOCAL_REVISION_STALE_OR_OUT_OF_SCOPE' };
    }
    if ((!revision && current.status === 'accepted') || current.status === 'skipped') {
      return { ok: false, code: 'VALIDATION', error: `cannot claim lease on ${current.status} subtask` };
    }
    const task = this.getTaskRow(current.taskId);
    if (!task || task.stage === 'done' || task.stage === 'cancelled') {
      return { ok: false, code: 'VALIDATION', error: `task is ${task?.stage ?? 'missing'}` };
    }
    const attemptId = asText(input.attemptId).trim();
    const assigneeId = asNullableInt(input.assigneeMetabotId);
    if (!attemptId || !assigneeId) {
      return { ok: false, code: 'VALIDATION', error: 'assigneeMetabotId and attemptId are required' };
    }
    if (
      current.leaseAttemptId
      && current.leaseAttemptId !== attemptId
      && input.forceSupersede !== true
    ) {
      return {
        ok: false,
        code: 'CONFLICT',
        error: `subtask ${subtaskId} is already claimed by active attempt ${current.leaseAttemptId} (assignee bot #${current.assigneeMetabotId ?? 'unknown'})`,
      };
    }
    const now = nowIso();
    const nextStatus: LongTermSubtaskStatus =
      revision || current.status === 'pending' ? 'in_progress' : current.status;
    const criteria = input.revisionCriteria && current.submission && actor === 'twin'
      ? JSON.stringify([...new Set([...current.acceptanceCriteria, ...input.revisionCriteria])]) : null;
    this.db.run(
      `UPDATE long_term_subtasks
          SET status = ?,
              accepted_by = NULL, accepted_at = NULL,
              acceptance_criteria_json = COALESCE(?, acceptance_criteria_json),
              assignee_metabot_id = ?,
              lease_attempt_id = ?,
              lease_claimed_at = ?,
              last_activity_at = ?,
              updated_at = ?
        WHERE id = ?`,
      [nextStatus, criteria, assigneeId, attemptId, now, now, now, subtaskId],
    );
    if (input.workerSessionId) {
      this.upsertSessionLinkRow(
        current.taskId,
        input.workerSessionId,
        { subtaskId, role: 'worker_exec' },
        now,
      );
    }
    this.invalidateTwinReview(current);
    this.addEvent(
      current.taskId,
      subtaskId,
      'assigned',
      actor,
      (revision ? `revising v${revision.version} · ` : '') + `assigned to bot #${assigneeId} (attempt ${attemptId})`,
    );
    this.touch(current.taskId);
    this.saveDb();
    const updated = this.getSubtask(subtaskId);
    this.emitStatusChange(current, updated, 'assigned');
    if (updated && updated.status === current.status) {
      // Re-assigning a subtask that is already in progress keeps the status
      // but changes the assignee the stage rail shows.
      this.emitTaskChanged(updated.taskId, updated.id, 'subtask', 'subtask_assigned');
    }
    return updated ? { ok: true, value: updated } : { ok: false, code: 'NOT_FOUND', error: 'subtask not found' };
  }

  releaseSubtaskLease(subtaskId: string, attemptId?: string | null): LongTermResult<LongTermSubtask> {
    const current = this.getSubtask(subtaskId);
    if (!current) return { ok: false, code: 'NOT_FOUND', error: 'subtask not found' };
    if (attemptId && current.leaseAttemptId && current.leaseAttemptId !== attemptId) {
      return { ok: true, value: current };
    }
    if (!current.leaseAttemptId) {
      return { ok: true, value: current };
    }
    this.db.run(
      'UPDATE long_term_subtasks SET lease_attempt_id = NULL, lease_claimed_at = NULL, updated_at = ? WHERE id = ?',
      [nowIso(), subtaskId],
    );
    this.touch(current.taskId);
    this.saveDb();
    const updated = this.getSubtask(subtaskId);
    return updated ? { ok: true, value: updated } : { ok: false, code: 'NOT_FOUND', error: 'subtask not found' };
  }

  private isWorkerTargetClosed(sub: LongTermSubtask): boolean {
    if (sub.status === 'accepted' || sub.status === 'skipped') return true;
    const task = this.getTaskRow(sub.taskId);
    return !task || task.stage === 'done' || task.stage === 'cancelled';
  }

  // Historical output is not a submission, evidence for acceptance, or a
  // liveness signal. Keep it out of the current snapshot and owner queue.
  recordLateWorkerResult(subtaskId: string, input: {
    workerMetabotId: number; attemptId?: string | null; workerSessionId?: string | null;
    summary: string; artifacts?: Array<{ uri: string }>;
  }): void {
    const sub = this.getSubtask(subtaskId);
    if (!sub || !input.summary.trim()) return;
    const actor = `worker:${input.workerMetabotId}` as const;
    const source = input.attemptId || input.workerSessionId || 'unbound';
    const uris = (input.artifacts ?? []).map(a => a.uri).filter(Boolean).join(', ');
    const detail = `[${source}] ${input.summary.trim().slice(0, 800)}${uris ? ' — ' + uris : ''}`.slice(0, 2000);
    const duplicate = this.getOne<{ id: number }>(
      "SELECT id FROM long_term_events WHERE task_id = ? AND subtask_id = ? AND kind = 'late_submission' AND actor = ? AND detail = ? LIMIT 1",
      [sub.taskId, subtaskId, actor, detail],
    );
    if (duplicate) return;
    this.addEvent(sub.taskId, subtaskId, 'late_submission', actor, detail);
    this.saveDb();
    this.emitTaskChanged(sub.taskId, subtaskId, 'subtask', 'late_submission');
  }

  /**
   * Zero-token runtime liveness pulse: updates `last_activity_at` (and optional
   * short activity summary) while a Worker or Twin session is actively running.
   */
  touchSubtaskActivity(subtaskId: string, activityAtIso: string = nowIso(), progressNote?: string): boolean {
    const current = this.getSubtask(subtaskId);
    if (!current || this.isWorkerTargetClosed(current)) return false;
    if (typeof progressNote === 'string' && progressNote.trim()) {
      const nextNote = progressNote.trim().slice(0, 280);
      this.db.run(
        'UPDATE long_term_subtasks SET last_activity_at = ?, progress_note = ?, updated_at = ? WHERE id = ?',
        [activityAtIso, nextNote, activityAtIso, subtaskId],
      );
      this.touch(current.taskId);
      this.saveDb();
      if (nextNote !== current.progressNote) {
        this.emitTaskChanged(current.taskId, subtaskId, 'subtask', 'subtask_progress');
      }
      return true;
    }
    this.db.run('UPDATE long_term_subtasks SET last_activity_at = ? WHERE id = ?', [activityAtIso, subtaskId]);
    this.saveDb();
    return true;
  }

  // Runtime settlement carries an attempt ID. Worker tools carry only their
  // host-mounted session, never a model-supplied claim to the current lease.
  private ownsWorkerWrite(
    sub: LongTermSubtask, workerId: number, sessionId?: string | null, attemptId?: string | null,
  ): boolean {
    if (sub.leaseAttemptId && sub.assigneeMetabotId !== workerId) return false;
    if (attemptId) return sub.leaseAttemptId === attemptId;
    if (!sessionId) return !sub.leaseAttemptId;
    // Standalone task boards may not have initialized orchestration yet.
    const installed = this.getOne<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'orchestration_attempts'",
    );
    const attempts = installed ? this.getAll<{ id: string; worker_metabot_id: number; status: string }>(
      'SELECT id, worker_metabot_id, status FROM orchestration_attempts WHERE worker_session_id = ? LIMIT 2',
      [sessionId],
    ) : [];
    if (!attempts.length) return !sub.leaseAttemptId;
    const [attempt] = attempts;
    return attempts.length === 1 && attempt.id === sub.leaseAttemptId
      && attempt.worker_metabot_id === workerId
      && ['queued', 'running', 'timed_out'].includes(attempt.status);
  }

  /**
   * Worker/Bot self-registered step progress checkpoint (journalled + surfaced
   * live on the Studio HUD and Task Board).
   */
  recordSubtaskProgress(
    subtaskId: string,
    input: { note: string; activityAtIso?: string; workerSessionId?: string | null; attemptId?: string | null },
    actor: LongTermActor,
  ): LongTermResult<LongTermSubtask> {
    const current = this.getSubtask(subtaskId);
    if (!current) return { ok: false, code: 'NOT_FOUND', error: 'subtask not found' };
    if (this.isWorkerTargetClosed(current)) {
      return { ok: false, code: 'VALIDATION', error: 'cannot record progress on a closed task or subtask' };
    }
    if (actor.startsWith('worker:') && !this.ownsWorkerWrite(
      current, Number(actor.slice('worker:'.length)), input.workerSessionId, input.attemptId,
    )) {
      return { ok: false, code: 'CONFLICT', error: 'progress is not from the current worker attempt' };
    }
    const note = asText(input.note).trim().slice(0, 280);
    if (!note) return { ok: false, code: 'VALIDATION', error: 'progress note is required' };
    const now = input.activityAtIso || nowIso();
    this.db.run(
      'UPDATE long_term_subtasks SET progress_note = ?, last_activity_at = ?, updated_at = ? WHERE id = ?',
      [note, now, now, subtaskId],
    );
    this.addEvent(current.taskId, subtaskId, 'progress', actor, note);
    this.touch(current.taskId);
    this.saveDb();
    this.emitTaskChanged(current.taskId, subtaskId, 'subtask', 'subtask_progress');
    const updated = this.getSubtask(subtaskId);
    return updated ? { ok: true, value: updated } : { ok: false, code: 'NOT_FOUND', error: 'subtask not found' };
  }

  /**
   * Worker self-registers its completion / blocker submission directly onto the
   * Subtask blackboard (artifacts, evidence, summary, outcome) instead of
   * relying solely on natural-language chat handoff text.
   */
  submitSubtaskWork(
    subtaskId: string,
    input: {
      outcome: TaskWorkerSubmissionOutcome;
      workerMetabotId: number;
      workerSessionId?: string | null;
      summary: string;
      artifacts?: TaskDeliverableArtifact[];
      evidence?: LongTermEvidence[];
      blockers?: string[];
      attemptId?: string | null;
      /** Optional immutable delivery ID (for idempotent replay or external delivery correlation). */
      deliveryId?: string | null;
      /** Set false when external deliveries lack a trusted monotonic version order. */
      versionOrderTrusted?: boolean;
    },
    actor: LongTermActor,
  ): LongTermResult<LongTermSubtask> {
    const current = this.getSubtask(subtaskId);
    if (!current) return { ok: false, code: 'NOT_FOUND', error: 'subtask not found' };
    if (this.isWorkerTargetClosed(current)) {
      this.recordLateWorkerResult(subtaskId, input);
      return { ok: false, code: 'VALIDATION', error: 'cannot submit work on a closed task or subtask' };
    }
    if (this.isReservedLocalFinal(current)) {
      return { ok: false, code: 'FORBIDDEN', error:
        'LOCAL_FINAL_NOT_WORKER: the Twin must not submit or verify its own report as a Worker. Use task_subtask_accept with reportHtmlPath and a review note after independent checks and preview, or escalate in Studio.' };
    }
    if (!SUBMISSION_OUTCOMES.includes(input.outcome)) {
      return { ok: false, code: 'VALIDATION', error: `invalid outcome "${String(input.outcome)}"` };
    }
    const summary = asText(input.summary).trim();
    if (!summary) return { ok: false, code: 'VALIDATION', error: 'submission summary is required' };

    if (!this.ownsWorkerWrite(current, input.workerMetabotId, input.workerSessionId, input.attemptId)) {
      return { ok: false, code: 'CONFLICT', error: 'submission is not from the current worker attempt' };
    }

    const incomingEvidence = (input.evidence ?? []).filter((e) => e && asText(e.uri).trim());
    if (incomingEvidence.length > 0) {
      const evidenceError = this.validateEvidenceInput(incomingEvidence);
      if (evidenceError) return { ok: false, code: 'VALIDATION', error: evidenceError };
    }

    const mergedEvidence = [...current.evidence];
    for (const item of incomingEvidence) {
      if (!mergedEvidence.some((existing) => existing.kind === item.kind && existing.uri === item.uri)) {
        mergedEvidence.push(item);
      }
    }

    const artifacts: TaskDeliverableArtifact[] = (input.artifacts ?? [])
      .filter((a) => a && asText(a.uri).trim())
      .map((a) => ({
        kind: asText(a.kind).trim() || 'other',
        uri: asText(a.uri).trim(),
        ...(a.label ? { label: asText(a.label).trim() } : {}),
        ...(a.sha256 ? { sha256: asText(a.sha256).trim() } : {}),
      }));

    const now = nowIso();
    const explicitDeliveryId = asText(input.deliveryId ?? '').trim();
    if (explicitDeliveryId) {
      if (current.submission?.deliveryId === explicitDeliveryId) {
        return { ok: true, value: current };
      }
      const archivedMatches = this.listSubtaskDeliveries(subtaskId).archived.some(
        (entry) => entry.deliveryId === explicitDeliveryId,
      );
      if (archivedMatches) {
        // Stale replay of an older already-archived delivery must never regress the latest delivery.
        return { ok: true, value: current };
      }
    }
    const nextRevision = current.submission ? (current.submission.revision ?? 1) + 1 : 1;
    const deliveryId = explicitDeliveryId || `dlv_${uuidv4()}`;
    const versionOrderTrusted = input.versionOrderTrusted !== false;
    const submission: TaskWorkerSubmission = {
      deliveryId,
      revision: nextRevision,
      versionOrderTrusted,
      outcome: input.outcome,
      workerMetabotId: asNullableInt(input.workerMetabotId) ?? 0,
      workerSessionId: asText(input.workerSessionId ?? '').trim() || null,
      summary: summary.slice(0, 2000),
      artifacts,
      evidence: incomingEvidence,
      blockers: (input.blockers ?? []).map((b) => asText(b).trim()).filter(Boolean),
      submittedAt: now,
    };

    if (submission.outcome === 'ready_for_review' && this.hasActiveLocalReview(current.taskId)) {
      const error = localWorkerEvidenceError(current.ordinal, submission, 'submission');
      if (error) return { ok: false, code: 'VALIDATION', error };
    }

    const nextStatus: LongTermSubtaskStatus =
      input.outcome === 'waiting_external' ? 'waiting_external' : 'in_progress';
    const nextProgress =
      input.outcome === 'ready_for_review'
        ? `submitted for review: ${summary.slice(0, 180)}`
        : `${input.outcome}: ${(submission.blockers[0] || summary).slice(0, 180)}`;
    this.db.run(
      `UPDATE long_term_subtasks
          SET status = ?,
              evidence_json = ?,
              delivery_revision = CASE WHEN submission_json IS NULL THEN 1 ELSE delivery_revision + 1 END,
              submission_json = ?,
              progress_note = ?,
              last_activity_at = ?,
              lease_attempt_id = NULL,
              lease_claimed_at = NULL,
              wait_note = CASE WHEN ? = 'waiting_external' THEN ? ELSE wait_note END,
              updated_at = ?
        WHERE id = ?`,
      [
        nextStatus,
        JSON.stringify(mergedEvidence),
        JSON.stringify(submission),
        nextProgress,
        now,
        input.outcome,
        (submission.blockers[0] || summary).slice(0, WAIT_NOTE_MAX_CHARS),
        now,
        subtaskId,
      ],
    );
    if (submission.workerSessionId) {
      this.upsertSessionLinkRow(
        current.taskId,
        submission.workerSessionId,
        { subtaskId, role: 'worker_exec' },
        now,
      );
    }
    const artifactSummary =
      artifacts.length > 0 ? ` [${artifacts.map((a) => a.uri).join(', ')}]` : '';
    this.addEvent(
      current.taskId,
      subtaskId,
      'submitted',
      actor,
      `${input.outcome}: ${summary.slice(0, 800)}${artifactSummary}`,
    );
    this.touch(current.taskId);
    this.saveDb();
    const updated = this.getSubtask(subtaskId);
    this.emitStatusChange(current, updated, 'submitted');
    if (updated && updated.status === current.status) {
      // ready_for_review / blocked / failed keep the subtask in_progress, so
      // the status channel stays silent — the submission itself is the news.
      this.emitTaskChanged(updated.taskId, updated.id, 'subtask', 'subtask_submitted');
    }
    return updated ? { ok: true, value: updated } : { ok: false, code: 'NOT_FOUND', error: 'subtask not found' };
  }

  /**
   * Compact radar of all non-terminal tasks on this machine (<2KB typical),
   * prioritized by `waiting_owner` and `in_progress` so Twin Bot has instant
   * awareness of every active task without spilling huge JSON payloads.
   */
  listActiveTasksCompact(limit = 25): TaskActiveRadarEntry[] {
    const cap = Math.max(1, Math.min(100, Math.trunc(limit)));
    const rows = this.getAll<TaskRow>(
      "SELECT * FROM long_term_tasks WHERE stage NOT IN ('done', 'cancelled') ORDER BY updated_at DESC LIMIT ?",
      [cap],
    );
    const entries: TaskActiveRadarEntry[] = [];
    for (const row of rows) {
      const subtasks = this.listSubtaskRows(row.id).map((s) => this.mapSubtask(s));
      const summary = this.toSummary(row, subtasks);
      if (!summary.managedState) continue;
      const assigneeId = summary.currentAssigneeMetabotId ?? null;
      const assigneeParticipant =
        assigneeId != null ? summary.participants.find((p) => p.id === assigneeId) ?? null : null;
      entries.push({
        id: summary.id,
        title: summary.title,
        stage: summary.stage,
        managedState: summary.managedState,
        isLongTerm: Boolean(summary.isLongTerm),
        progress: summary.progress,
        currentSubtaskId: summary.currentSubtaskId,
        currentSubtaskTitle: summary.currentSubtaskTitle,
        currentSubtaskStatus: summary.currentSubtaskStatus,
        assigneeMetabotId: assigneeId,
        assigneeName: assigneeParticipant?.name ?? null,
        progressNote: summary.currentProgressNote ?? null,
        waitNote: summary.currentWaitNote ? summary.currentWaitNote.slice(0, 200) : null,
        originSessionId: summary.originSessionId ?? null,
        parentTaskId: summary.parentTaskId ?? null,
        parentTaskTitle: summary.parentTaskTitle ?? null,
        updatedAt: summary.updatedAt,
      });
    }
    const orderWeight: Record<LongTermManagedState, number> = {
      in_progress: 0,
      waiting_owner: 1,
      waiting_external: 2,
    };
    return entries.sort(
      (a, b) => orderWeight[a.managedState] - orderWeight[b.managedState] || b.updatedAt.localeCompare(a.updatedAt),
    );
  }

  /**
   * Fast full-board search across open and archived/done tasks (matches task
   * title/goal, subtask titles/descriptions/notes/progress/artifacts, and
   * event journal details).
   */
  searchTasks(options: TaskSearchOptions = {}): LongTermTaskSummary[] {
    const includeDone = options.includeDone !== false;
    const limit = Math.max(1, Math.min(100, Math.trunc(options.limit ?? 25)));
    const rawQuery = asText(options.query ?? '').trim().toLowerCase();
    const tokens = rawQuery
      ? rawQuery.split(/\s+/).map((t) => t.trim()).filter(Boolean)
      : [];

    const stageFilter = options.stage
      ? Array.isArray(options.stage)
        ? new Set(options.stage)
        : new Set([options.stage])
      : null;

    const sessionFilterIds = options.sessionId
      ? new Set(this.listTasksForSession(options.sessionId).map((t) => t.id))
      : null;

    const rows = this.getAll<TaskRow>(
      includeDone
        ? "SELECT * FROM long_term_tasks WHERE stage != 'cancelled' ORDER BY updated_at DESC"
        : "SELECT * FROM long_term_tasks WHERE stage NOT IN ('done', 'cancelled') ORDER BY updated_at DESC",
    );

    const scored: Array<{ summary: LongTermTaskSummary; score: number }> = [];
    for (const row of rows) {
      if (stageFilter && !stageFilter.has(row.stage)) continue;
      if (sessionFilterIds && !sessionFilterIds.has(row.id)) continue;

      const subtasks = this.listSubtaskRows(row.id).map((s) => this.mapSubtask(s));
      if (
        typeof options.assigneeMetabotId === 'number'
        && !subtasks.some((s) => s.assigneeMetabotId === options.assigneeMetabotId)
      ) {
        continue;
      }

      const summary = this.toSummary(row, subtasks);
      if (options.managedState && summary.managedState !== options.managedState) continue;
      if (typeof options.isLongTerm === 'boolean' && Boolean(summary.isLongTerm) !== options.isLongTerm) continue;

      if (tokens.length === 0) {
        scored.push({ summary, score: summary.stage === 'done' ? 0 : 10 });
        continue;
      }

      const titleHay = `${summary.title} ${summary.id}`.toLowerCase();
      const bodyHay = [
        summary.goal,
        ...subtasks.map((s) =>
          [
            s.title,
            s.description,
            s.notes,
            s.progressNote ?? '',
            s.waitNote,
            ...s.evidence.map((e) => `${e.uri} ${e.note ?? ''}`),
            ...(s.submission
              ? [
                  s.submission.summary,
                  ...s.submission.artifacts.map((a) => `${a.uri} ${a.label ?? ''}`),
                ]
              : []),
          ].join(' '),
        ),
      ]
        .join(' ')
        .toLowerCase();

      let matchedAll = true;
      let score = summary.stage === 'done' ? 0 : 5;
      for (const tok of tokens) {
        const inTitle = titleHay.includes(tok);
        const inBody = bodyHay.includes(tok);
        if (inTitle) {
          score += 10;
        } else if (inBody) {
          score += 4;
        } else {
          const eventHit = this.getOne<{ one: number }>(
            'SELECT 1 AS one FROM long_term_events WHERE task_id = ? AND lower(detail) LIKE ? LIMIT 1',
            [row.id, `%${tok}%`],
          );
          if (eventHit) {
            score += 2;
          } else {
            matchedAll = false;
            break;
          }
        }
      }
      if (matchedAll) {
        scored.push({ summary, score });
      }
    }

    return scored
      .sort((a, b) => b.score - a.score || b.summary.updatedAt.localeCompare(a.summary.updatedAt))
      .slice(0, limit)
      .map((entry) => entry.summary);
  }

  addNote(taskId: string, subtaskId: string | null, text: string, actor: LongTermActor): LongTermResult<null> {
    const row = this.getTaskRow(taskId);
    if (!row) return { ok: false, code: 'NOT_FOUND', error: 'task not found' };
    const trimmed = asText(text).trim();
    if (!trimmed) return { ok: false, code: 'VALIDATION', error: 'note text is required' };
    this.addEvent(taskId, subtaskId, 'note', actor, trimmed);
    this.touch(taskId);
    this.saveDb();
    this.emitTaskChanged(taskId, subtaskId, 'task', 'task_note');
    return { ok: true, value: null };
  }

  // ── heartbeat nudge support (longTermAdvanceService) ─────────────────────

  /**
   * Journal a heartbeat escalation ('nudged' event, actor 'system'): the
   * advance handler opened/continued a session for this sub-project. The
   * journal is the owner's audit of every proactive move the TwinBot made.
   */
  recordNudge(taskId: string, subtaskId: string, detail: string): void {
    this.addEvent(taskId, subtaskId, 'nudged', 'system', detail);
    this.touch(taskId);
    this.saveDb();
  }

  /**
   * Journal a SUPERVISION escalation (kind 'supervised', actor 'system'): the
   * heartbeat opened a supervision turn (failure streak / duration overrun)
   * on this sub-project. Distinct from 'nudged' so the owner's journal — and
   * future telemetry — can tell routine pushes from interventions.
   */
  recordSupervision(taskId: string, subtaskId: string, detail: string): void {
    this.addEvent(taskId, subtaskId, 'supervised', 'system', detail);
    this.touch(taskId);
    this.saveDb();
  }

  /** Per-task nudge throttle state, one kv JSON map row (`longterm_nudge_state`). */
  getNudgeState(taskId: string): LongTermNudgeState | null {
    const map = this.readNudgeStateMap();
    const entry = map[taskId];
    if (!entry || typeof entry !== 'object') return null;
    const lastNudgeAtMs = Number((entry as LongTermNudgeState).lastNudgeAtMs);
    const lastEventId = Number((entry as LongTermNudgeState).lastEventId);
    if (!Number.isFinite(lastNudgeAtMs)) return null;
    const lastOwnerActivityAtMs = Number((entry as LongTermNudgeState).lastOwnerActivityAtMs);
    return {
      lastNudgeAtMs,
      lastEventId: Number.isFinite(lastEventId) ? lastEventId : 0,
      ...(Number.isFinite(lastOwnerActivityAtMs) && lastOwnerActivityAtMs > 0 ? { lastOwnerActivityAtMs } : {}),
    };
  }

  setNudgeState(taskId: string, state: LongTermNudgeState): void {
    const map = this.readNudgeStateMap();
    // An omitted owner-activity anchor preserves the existing one: an
    // escalation-turn write must not wipe the engagement anchor a sweep wrote.
    const lastOwnerActivityAtMs = state.lastOwnerActivityAtMs ?? map[taskId]?.lastOwnerActivityAtMs;
    map[taskId] = {
      lastNudgeAtMs: Math.trunc(state.lastNudgeAtMs),
      lastEventId: Math.trunc(state.lastEventId),
      ...(typeof lastOwnerActivityAtMs === 'number' && Number.isFinite(lastOwnerActivityAtMs) && lastOwnerActivityAtMs > 0
        ? { lastOwnerActivityAtMs: Math.trunc(lastOwnerActivityAtMs) }
        : {}),
    };
    this.db.run(
      'INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
      [LONGTERM_NUDGE_STATE_KV_KEY, JSON.stringify(map), Date.now()],
    );
    this.saveDb();
  }

  private readNudgeStateMap(): Record<string, LongTermNudgeState> {
    try {
      const row = this.getOne<{ value: string }>('SELECT value FROM kv WHERE key = ?', [LONGTERM_NUDGE_STATE_KV_KEY]);
      const parsed = row?.value ? JSON.parse(row.value) : null;
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, LongTermNudgeState>) : {};
    } catch {
      return {};
    }
  }

  /** Per-task supervision re-arm state (advance service P1): when did the last
   *  supervise escalation run, and which failure signature did it consume. */
  getSuperviseState(taskId: string): LongTermSuperviseState | null {
    const map = this.readSuperviseStateMap();
    const entry = map[taskId];
    if (!entry || typeof entry !== 'object') return null;
    const lastSuperviseAtMs = Number((entry as LongTermSuperviseState).lastSuperviseAtMs);
    if (!Number.isFinite(lastSuperviseAtMs)) return null;
    const convergenceAtMs = Array.isArray((entry as LongTermSuperviseState).convergenceAtMs)
      ? (entry as LongTermSuperviseState).convergenceAtMs.map(Number).filter((value) => Number.isFinite(value))
      : [];
    const lastAttentionKey = String((entry as LongTermSuperviseState).lastAttentionKey ?? '');
    const lastAttentionResolution = (entry as LongTermSuperviseState).lastAttentionResolution
      ?? (lastAttentionKey ? 'actioned' : undefined);
    const attentionActionCount = Number((entry as LongTermSuperviseState).attentionActionCount);
    const rawAttentionEscalation = (entry as LongTermSuperviseState).attentionEscalation;
    const attentionEscalation =
      rawAttentionEscalation
      && typeof rawAttentionEscalation === 'object'
      && typeof (rawAttentionEscalation as { subtaskId?: unknown }).subtaskId === 'string'
      && Number.isFinite(Number((rawAttentionEscalation as { count?: unknown }).count))
        ? { subtaskId: rawAttentionEscalation.subtaskId, count: Math.max(0, Math.trunc(Number(rawAttentionEscalation.count))) }
        : undefined;
    return {
      lastSuperviseAtMs,
      lastFailureSignal: String((entry as LongTermSuperviseState).lastFailureSignal ?? ''),
      lastAttentionKey,
      lastAttentionResolution,
      lastAttentionActionAtMs: Number((entry as LongTermSuperviseState).lastAttentionActionAtMs ?? 0),
      nextAttentionRetryAtMs: Number((entry as LongTermSuperviseState).nextAttentionRetryAtMs ?? 0),
      attentionActionCount: Number.isFinite(attentionActionCount) ? attentionActionCount : (lastAttentionKey ? 1 : 0),
      convergenceAtMs,
      ...(attentionEscalation ? { attentionEscalation } : {}),
    };
  }

  setSuperviseState(taskId: string, state: LongTermSuperviseState): void {
    const map = this.readSuperviseStateMap();
    // Omitted optional fields preserve their existing values: a duration-turn
    // write must not wipe the failure dedup, and a supervision-turn write
    // must not wipe the churn-breaker trail.
    const lastFailureSignal = state.lastFailureSignal ?? map[taskId]?.lastFailureSignal ?? '';
    const lastAttentionKey = state.lastAttentionKey ?? map[taskId]?.lastAttentionKey ?? '';
    const lastAttentionResolution = state.lastAttentionResolution ?? map[taskId]?.lastAttentionResolution;
    const lastAttentionActionAtMs = state.lastAttentionActionAtMs ?? map[taskId]?.lastAttentionActionAtMs ?? 0;
    const nextAttentionRetryAtMs = state.nextAttentionRetryAtMs ?? map[taskId]?.nextAttentionRetryAtMs ?? 0;
    const attentionActionCount = state.attentionActionCount ?? map[taskId]?.attentionActionCount ?? (lastAttentionKey ? 1 : 0);
    const convergenceAtMs = state.convergenceAtMs ?? map[taskId]?.convergenceAtMs ?? [];
    const attentionEscalation = state.attentionEscalation ?? map[taskId]?.attentionEscalation;
    map[taskId] = {
      lastSuperviseAtMs: Math.trunc(state.lastSuperviseAtMs),
      lastFailureSignal,
      lastAttentionKey,
      lastAttentionResolution,
      lastAttentionActionAtMs,
      nextAttentionRetryAtMs,
      attentionActionCount,
      convergenceAtMs: convergenceAtMs.map(Number).filter((value) => Number.isFinite(value)),
      ...(attentionEscalation ? { attentionEscalation } : {}),
    };
    this.db.run(
      'INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
      [LONGTERM_SUPERVISE_STATE_KV_KEY, JSON.stringify(map), Date.now()],
    );
    this.saveDb();
  }

  private readSuperviseStateMap(): Record<string, LongTermSuperviseState> {
    try {
      const row = this.getOne<{ value: string }>('SELECT value FROM kv WHERE key = ?', [LONGTERM_SUPERVISE_STATE_KV_KEY]);
      const parsed = row?.value ? JSON.parse(row.value) : null;
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, LongTermSuperviseState>) : {};
    } catch {
      return {};
    }
  }

  /**
   * Reverse lookup for the session-side origin chip: which task/sub-project
   * owns this session. Precedence: the sub-project currently bound to it, the
   * task born in it, then a sub-project that was bound to it earlier — a
   * session rotated away from (or rebound off) stays visibly linked to its
   * task. Before the history fallback a rotation silently dropped the chip,
   * so the old session's readable history looked unrelated to any task.
   */
  findBySessionId(sessionId: string): { task: LongTermTaskSummary; subtask: LongTermSubtask | null } | null {
    const trimmed = asText(sessionId).trim();
    if (!trimmed) return null;
    const subRow = this.getOne<SubtaskRow>('SELECT * FROM long_term_subtasks WHERE session_id = ?', [trimmed]);
    if (subRow) {
      const taskRow = this.getTaskRow(subRow.task_id);
      if (!taskRow) return null;
      const subtasks = this.listSubtaskRows(taskRow.id).map((row) => this.mapSubtask(row));
      return { task: this.toSummary(taskRow, subtasks), subtask: this.mapSubtask(subRow) };
    }
    const taskRow = this.getOne<TaskRow>(
      'SELECT * FROM long_term_tasks WHERE definition_session_id = ? OR origin_session_id = ? ORDER BY updated_at DESC LIMIT 1',
      [trimmed, trimmed],
    );
    if (taskRow) {
      const subtasks = this.listSubtaskRows(taskRow.id).map((row) => this.mapSubtask(row));
      return { task: this.toSummary(taskRow, subtasks), subtask: null };
    }
    const linkRow = this.getOne<SessionLinkRow>(
      'SELECT * FROM task_session_links WHERE session_id = ? ORDER BY updated_at DESC LIMIT 1',
      [trimmed],
    );
    if (linkRow) {
      const linkedTaskRow = this.getTaskRow(linkRow.task_id);
      if (linkedTaskRow) {
        const subtasks = this.listSubtaskRows(linkedTaskRow.id).map((row) => this.mapSubtask(row));
        const sub = linkRow.subtask_id ? subtasks.find((s) => s.id === linkRow.subtask_id) ?? null : null;
        return { task: this.toSummary(linkedTaskRow, subtasks), subtask: sub };
      }
    }
    // Substring prefilter, then exact membership on the parsed history (a
    // session id that is merely a substring of a recorded one must not match).
    const historyRow = this.getAll<SubtaskRow>(
      'SELECT * FROM long_term_subtasks WHERE instr(session_history_json, ?) > 0 ORDER BY updated_at DESC',
      [trimmed],
    ).find((row) => parseJsonArray<string>(row.session_history_json).includes(trimmed));
    if (!historyRow) {
      const id = this.supervisedTaskId(trimmed);
      const task = id ? this.getTaskRow(id) : null;
      if (!task) return null;
      const subtasks = this.listSubtaskRows(task.id).map(row => this.mapSubtask(row));
      return { task: this.toSummary(task, subtasks), subtask: null };
    }
    const historyTaskRow = this.getTaskRow(historyRow.task_id);
    if (!historyTaskRow) return null;
    const historySubtasks = this.listSubtaskRows(historyTaskRow.id).map((row) => this.mapSubtask(row));
    return { task: this.toSummary(historyTaskRow, historySubtasks), subtask: this.mapSubtask(historyRow) };
  }

  /**
   * Every session this task has ever been discussed in: the definition
   * session plus each sub-project's full session history (binds + rotations).
   * The advance service scans this set for owner engagement — the live
   * conversation about a task can drift away from the currently bound session
   * (the owner keeps talking in the session they are used to), and heartbeat
   * decisions must follow the owner, not the binding alone.
   */
  listRelatedSessionIds(taskId: string): string[] {
    const row = this.getTaskRow(taskId);
    if (!row) return [];
    const ids = new Set<string>();
    if (row.definition_session_id) ids.add(row.definition_session_id);
    if (row.origin_session_id) ids.add(row.origin_session_id);
    for (const link of this.listSessionLinks(taskId)) {
      if (link.sessionId) ids.add(link.sessionId);
    }
    for (const subRow of this.listSubtaskRows(taskId)) {
      for (const id of parseJsonArray<string>(subRow.session_history_json)) {
        if (id) ids.add(id);
      }
      if (subRow.session_id) ids.add(subRow.session_id);
      if (subRow.origin_session_id) ids.add(subRow.origin_session_id);
    }
    return [...ids];
  }

  /** Sub-project ids involved in any dependency edge (has deps OR is depended on). */
  private dependencyLinkedIds(taskId: string): Set<string> {
    const linked = new Set<string>();
    for (const row of this.listSubtaskRows(taskId)) {
      const sub = this.mapSubtask(row);
      if (sub.dependsOn.length > 0) linked.add(sub.id);
      for (const dep of sub.dependsOn) linked.add(dep);
    }
    return linked;
  }

  /**
   * Move a sub-project one slot up/down (swap ordinals with the neighbor).
   * The UNIQUE(task_id, ordinal) pair makes a direct swap impossible, so the
   * current row parks at a temp ordinal mid-flight.
   *
   * Dependency-linked sub-projects (has deps OR is depended on) are NOT
   * manually reorderable — dependencies are the real ordering constraint;
   * ordinal is only the display order among free items. Reorder those by
   * redefining the dependencies instead (owner ruling 2026-09-24).
   */
  moveSubtask(subtaskId: string, direction: 'up' | 'down', actor: LongTermActor): LongTermResult<LongTermSubtask> {
    const current = this.getSubtask(subtaskId);
    if (!current) return { ok: false, code: 'NOT_FOUND', error: 'sub-project not found' };
    if (current.status === 'accepted' || current.status === 'skipped') {
      return { ok: false, code: 'VALIDATION', error: `cannot move a ${current.status} sub-project` };
    }
    const siblings = this.listSubtaskRows(current.taskId)
      .map((row) => this.mapSubtask(row))
      .sort((a, b) => a.ordinal - b.ordinal);
    const index = siblings.findIndex((sub) => sub.id === subtaskId);
    const neighbor = direction === 'up' ? siblings[index - 1] : siblings[index + 1];
    if (!neighbor) {
      return { ok: false, code: 'VALIDATION', error: direction === 'up' ? 'already first' : 'already last' };
    }
    const linked = this.dependencyLinkedIds(current.taskId);
    if (linked.has(current.id) || linked.has(neighbor.id)) {
      return {
        ok: false,
        code: 'VALIDATION',
        error: 'dependency-linked sub-projects cannot be reordered manually — redefine the dependencies instead',
      };
    }
    const now = nowIso();
    const tempOrdinal = siblings.reduce((max, sub) => Math.max(max, sub.ordinal), 0) + 1;
    this.db.run('UPDATE long_term_subtasks SET ordinal = ?, updated_at = ? WHERE id = ?', [tempOrdinal, now, current.id]);
    this.db.run('UPDATE long_term_subtasks SET ordinal = ?, updated_at = ? WHERE id = ?', [current.ordinal, now, neighbor.id]);
    this.db.run('UPDATE long_term_subtasks SET ordinal = ?, updated_at = ? WHERE id = ?', [neighbor.ordinal, now, current.id]);
    this.addEvent(current.taskId, current.id, 'replanned', actor, `moved ${direction} (#${current.ordinal} → #${neighbor.ordinal})`);
    this.touch(current.taskId);
    this.saveDb();
    this.emitTaskChanged(current.taskId, current.id, 'subtask', 'subtask_moved');
    const updated = this.getSubtask(subtaskId);
    return updated ? { ok: true, value: updated } : { ok: false, code: 'NOT_FOUND', error: 'sub-project not found' };
  }
}
