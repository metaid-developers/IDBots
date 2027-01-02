import { decisionAwareSave, deferDecisionEvent } from './decisionWrite';
import { hasUnboundJointOffer, ownerBody, studioOwnerReply, type StudioApproval } from './services/studioApproval';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { v4 as uuidv4 } from 'uuid';
import type { SqliteDatabase as Database } from './sqliteTypes';
import type { LongTermTaskStore } from './longTermTaskStore';
import type { DeliveryIssue } from '../shared/deliveryIssue';

export type StudioDecisionKind =
  | 'decision'
  | 'acceptance'
  | 'hiring'
  | 'stamp_publish'
  | 'blocker';

export type StudioDecisionStatus =
  | 'queued'
  | 'presenting'
  | 'resolved'
  | 'cancelled';

export interface StudioDecisionOption {
  acceptSubtaskIds?: string[];
  /** Host-generated snapshot. Never accepted from the agent tool schema. */
  submissionKeys?: string[];
  label: string;
  description?: string;
  recommended?: boolean;
}

export interface StudioDecisionEvidence {
  /** Single consolidated HTML offered for approval, separate from the decision brief. */
  primaryDeliverable?: boolean;
  /** Set by the queue, never by the tool caller. */
  deliverySha256?: string;
  /** `dir` / `file` are local absolute paths (directory / single file). */
  kind: 'dir' | 'file' | 'metaapp' | 'pin' | 'url' | 'other';
  uri: string;
  note?: string;
}

export interface StudioDecisionQueueItem {
  id: string;
  dedupeKey: string;
  twinMetabotId: number;
  originStudioSessionId: string | null;
  orchestrationTaskId: string | null;
  longtermTaskId: string | null;
  longtermSubtaskId: string | null;
  boundDeliveryId: string | null;
  boundDeliveryRevision: number | null;
  kind: StudioDecisionKind;
  priority: number;
  title: string;
  backgroundSummary: string;
  progressSummary: string;
  question: string;
  options: StudioDecisionOption[];
  recommendation: string;
  nextStep: string;
  reportHtmlPath: string | null;
  evidence: StudioDecisionEvidence[];
  status: StudioDecisionStatus;
  presentedSessionId: string | null;
  presentedAt: string | null;
  deferredAt: string | null;
  deferUntil: string | null;
  resolvedAt: string | null;
  resolutionNote: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * Default cooldown applied when an owner-topic switch or explicit Twin deferral
 * parks an active Studio decision card back into the Notification Center.
 */
export const DEFAULT_STUDIO_DECISION_DEFER_COOLDOWN_MS = 30 * 60_000;

export interface EnqueueStudioDecisionInput {
  dedupeKey?: string | null;
  twinMetabotId: number;
  originStudioSessionId?: string | null;
  orchestrationTaskId?: string | null;
  longtermTaskId?: string | null;
  longtermSubtaskId?: string | null;
  boundDeliveryId?: string | null;
  boundDeliveryRevision?: number | null;
  kind: StudioDecisionKind;
  priority?: number;
  title: string;
  backgroundSummary: string;
  progressSummary: string;
  question: string;
  options?: StudioDecisionOption[];
  recommendation: string;
  nextStep: string;
  reportHtmlPath?: string | null;
  evidence?: StudioDecisionEvidence[];
}

export type StudioDecisionQueueListener = (event: {
  twinMetabotId: number;
  reason: string;
  itemId: string;
}) => void;

// Preserve the existing error codes for queue callers. The centers only
// need the reason, not the filesystem exception or any of the evidence.
export class StudioDeliveryError extends Error {
  readonly issue: DeliveryIssue;
  constructor(message: string, issue: DeliveryIssue) {
    super(message);
    this.issue = issue;
  }
}

/** Missing markers on legacy cards are intentional. Never infer a delivery from filenames or order. */
function inspectDelivery(item: Pick<EnqueueStudioDecisionInput,
  'kind' | 'longtermTaskId' | 'longtermSubtaskId' | 'evidence' | 'reportHtmlPath'>) {
  const choices = Array.isArray(item.evidence) ? item.evidence.filter(e => e?.primaryDeliverable === true) : [];
  if (!choices.length) return;
  if (choices.length !== 1 || !asString(item.longtermTaskId) || !asString(item.longtermSubtaskId)
      || (item.kind !== 'decision' && item.kind !== 'acceptance')) {
    throw new StudioDeliveryError('STUDIO_DELIVERY_REQUIRES_ONE_FILE_AND_TARGET', 'evidence');
  }
  const uri = asString(choices[0].uri);
  if (choices[0].kind === 'file' && isAbsolute(uri) && !/^[\\/]{2}/.test(uri) && /\.html?$/i.test(uri)
      && (!item.reportHtmlPath || resolve(uri) !== resolve(item.reportHtmlPath))) {
    try {
      const stat = lstatSync(uri);
      // Bound synchronous work on the main process. Larger files can still be ordinary evidence.
      if (stat.isFile() && stat.size <= 16 * 1024 * 1024) {
        const bytes = readFileSync(uri);
        return { uri, bytes, sha256: createHash('sha256').update(bytes).digest('hex') };
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      throw new StudioDeliveryError('STUDIO_DELIVERY_REQUIRES_LOCAL_HTML_DISTINCT_FROM_BRIEF',
        code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : 'unreadable');
    }
  }
  throw new StudioDeliveryError('STUDIO_DELIVERY_REQUIRES_LOCAL_HTML_DISTINCT_FROM_BRIEF', 'unreadable');
}

// A reader that needs the content must use the very bytes checked here.
export function verifiedStudioDelivery(item: Parameters<typeof inspectDelivery>[0]) {
  const file = inspectDelivery(item);
  if (!file) return;
  if (file.sha256 !== item.evidence?.find(e => e?.primaryDeliverable === true)?.deliverySha256) {
    throw new Error('STUDIO_DELIVERY_CHANGED_REVIEW_AGAIN');
  }
  return file;
}

export function studioDeliveryPath(item: Parameters<typeof inspectDelivery>[0]): string | undefined {
  return verifiedStudioDelivery(item)?.uri;
}

// A rework request must still be possible after the proposed file disappears.
export function reviewStudioDelivery(
  item: StudioDecisionQueueItem, sid: string, action: 'accept' | 'rework' | 'continue' | 'cancel' | undefined,
  tasks: Pick<LongTermTaskStore, 'getTask'>,
): string | undefined {
  if (item.status !== 'presenting' || item.presentedSessionId !== sid) {
    throw new Error('STUDIO_DELIVERY_NOT_PRESENTED');
  }
  if (!action) throw new Error('STUDIO_DELIVERY_EXPLICIT_ACTION_REQUIRED');
  if (action !== 'accept') return;
  const task = tasks.getTask(item.longtermTaskId ?? '');
  const target = task?.subtasks.find(step => step.id === item.longtermSubtaskId);
  if (task?.stage !== 'active' || target?.status !== 'waiting_owner') {
    throw new Error('STUDIO_DELIVERY_TARGET_NOT_WAITING');
  }
  return studioDeliveryPath(item);
}

// A legacy approval can remain open for correction without holding the
// Studio presentation lock. Keep listOpen intact for transactional guards.
export function isStudioDecisionPresentable(item: StudioDecisionQueueItem) {
  return !(item.kind === 'acceptance' || item.evidence?.some(e => e?.primaryDeliverable))
    || item.options?.some(o => o?.acceptSubtaskIds?.length >= 2)
    || !hasUnboundJointOffer(item);
}

export interface StudioPresentationFocus {
  onlyMatchingOriginSession?: boolean;
  chapterStartedAt?: number;
  ownerTurnAt?: number;
  /** Current wall-clock timestamp (ms) used to evaluate explicit defer cooldowns. */
  nowMs?: number;
  /** Keep bare auto-fallback cards (`ltt_wait_owner:` / `lt_status:`) queued while back-office supervision is still building its richer briefing. */
  deferAutoFallback?: boolean;
}

// The inbox and transactional guards still see every open item. Only the
// unsolicited Studio presentation is scoped to the current conversation.
export function inStudioFocus(item: StudioDecisionQueueItem, sessionId: string, focus?: StudioPresentationFocus) {
  if (!focus) return true;
  if (item.status === 'queued') {
    if (item.deferUntil) {
      const untilMs = Date.parse(item.deferUntil);
      const nowMs = Number.isFinite(focus.nowMs) ? focus.nowMs! : Date.now();
      if (Number.isFinite(untilMs) && nowMs < untilMs) return false;
    }
    if (item.presentedSessionId === sessionId) {
      if (item.deferredAt) return false;
      if ((item.kind === 'acceptance' || item.kind === 'decision')
          && Date.parse(item.presentedAt ?? '') < (focus.ownerTurnAt ?? 0)) {
        return false;
      }
    }
  }
  if (item.kind !== 'acceptance' && item.kind !== 'decision') return true;
  if (item.originStudioSessionId && item.originStudioSessionId !== sessionId) return true;
  if (item.kind === 'acceptance' && Date.parse(item.createdAt) < (focus.chapterStartedAt ?? 0)) return false;
  return true;
}

const VALID_KINDS = new Set<StudioDecisionKind>([
  'decision',
  'acceptance',
  'hiring',
  'stamp_publish',
  'blocker',
]);

function nowIso(): string {
  return new Date().toISOString();
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function asNullableString(value: unknown): string | null {
  const trimmed = asString(value);
  return trimmed ? trimmed : null;
}

/**
 * Auto-generated fallback decision cards emitted by long-term task status
 * listeners (`lt_status:` / `ltt_wait_owner:`). Superseded automatically
 * when a richer briefing card is enqueued or when a ruling resolves the task.
 */
export function isStudioDecisionAutoFallbackDedupeKey(dedupeKey: string | null | undefined): boolean {
  const key = asString(dedupeKey);
  return key.startsWith('lt_status:') || key.startsWith('ltt_wait_owner:');
}

// Task changes are delivered after writeDecision commits. At that point the
// cancellation ruling itself is already resolved. Retire only obsolete gates.
export function observeCancelledTaskReviews(
  tasks: Pick<LongTermTaskStore, 'onTaskChanged' | 'getTask'>,
  getQueue: () => StudioDecisionQueueStore,
): () => void {
  return tasks.onTaskChanged(({ taskId, reason }) => {
    if (reason !== 'task_cancelled') return;
    const task = tasks.getTask(taskId);
    if (task?.stage !== 'cancelled') return;
    const steps = new Set(task.subtasks.map(s => s.id));
    const queue = getQueue();
    for (const item of queue.listOpen()) {
      if (item.kind !== 'acceptance' && item.kind !== 'decision') continue;
      const review = item.kind === 'acceptance' || item.evidence.some(e => e?.primaryDeliverable);
      const joint = item.options.some(o => Array.isArray(o?.acceptSubtaskIds)
        && o.acceptSubtaskIds.some(id => steps.has(id)));
      const local = item.longtermTaskId === taskId && (review || isStudioDecisionAutoFallbackDedupeKey(item.dedupeKey));
      if (local || joint) queue.cancel(item.id, 'Review withdrawn after task cancellation');
    }
  });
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

export class StudioDecisionQueueStore {
  private readonly listeners = new Set<StudioDecisionQueueListener>();

  constructor(
    private readonly db: Database,
    private readonly saveDb: () => void,
  ) {
    this.saveDb = decisionAwareSave(db, saveDb);
    this.ensureTables();
  }

  private ensureTables(): void {
    this.db.run(`
      CREATE TABLE IF NOT EXISTS studio_decision_queue (
        id TEXT PRIMARY KEY,
        dedupe_key TEXT NOT NULL,
        twin_metabot_id INTEGER NOT NULL,
        origin_studio_session_id TEXT,
        orchestration_task_id TEXT,
        longterm_task_id TEXT,
        longterm_subtask_id TEXT,
        bound_delivery_id TEXT,
        bound_delivery_revision INTEGER,
        kind TEXT NOT NULL DEFAULT 'decision',
        priority INTEGER NOT NULL DEFAULT 100,
        title TEXT NOT NULL,
        background_summary TEXT NOT NULL DEFAULT '',
        progress_summary TEXT NOT NULL DEFAULT '',
        question TEXT NOT NULL DEFAULT '',
        options_json TEXT NOT NULL DEFAULT '[]',
        recommendation TEXT NOT NULL DEFAULT '',
        next_step TEXT NOT NULL DEFAULT '',
        report_html_path TEXT,
        evidence_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'queued',
        presented_session_id TEXT,
        presented_at TEXT,
        deferred_at TEXT,
        defer_until TEXT,
        resolved_at TEXT,
        resolution_note TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
    const existingColumns = new Set(
      this.queryAll('PRAGMA table_info(studio_decision_queue)').map((col) => String(col.name ?? '')),
    );
    if (!existingColumns.has('deferred_at')) {
      this.db.run('ALTER TABLE studio_decision_queue ADD COLUMN deferred_at TEXT');
    }
    if (!existingColumns.has('defer_until')) {
      this.db.run('ALTER TABLE studio_decision_queue ADD COLUMN defer_until TEXT');
    }
    this.db.run(`
      CREATE INDEX IF NOT EXISTS idx_studio_decision_queue_twin_status
        ON studio_decision_queue(twin_metabot_id, status, priority, created_at);
    `);
    this.db.run(`
      CREATE INDEX IF NOT EXISTS idx_studio_decision_queue_dedupe
        ON studio_decision_queue(twin_metabot_id, dedupe_key, status);
    `);
    if (!existingColumns.has('bound_delivery_id')) {
      this.db.run('ALTER TABLE studio_decision_queue ADD COLUMN bound_delivery_id TEXT');
    }
    if (!existingColumns.has('bound_delivery_revision')) {
      this.db.run('ALTER TABLE studio_decision_queue ADD COLUMN bound_delivery_revision INTEGER');
    }
  }

  onChange(listener: StudioDecisionQueueListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emitChange(twinMetabotId: number, reason: string, itemId: string): void {
    if (deferDecisionEvent(this.db, () => this.emitChange(twinMetabotId, reason, itemId))) return;
    for (const listener of this.listeners) {
      try {
        listener({ twinMetabotId, reason, itemId });
      } catch {
        // Listener errors must never interrupt queue persistence.
      }
    }
  }

  private queryAll(sql: string, params: unknown[] = []): Record<string, unknown>[] {
    const result = this.db.exec(sql, params);
    if (!result[0]) return [];
    const { columns, values } = result[0];
    return values.map((row) => {
      const record: Record<string, unknown> = {};
      columns.forEach((col, index) => {
        record[col] = row[index];
      });
      return record;
    });
  }

  private mapRow(row: Record<string, unknown>): StudioDecisionQueueItem {
    const rawKind = asString(row.kind) as StudioDecisionKind;
    const kind: StudioDecisionKind = VALID_KINDS.has(rawKind) ? rawKind : 'decision';
    return {
      id: String(row.id ?? ''),
      dedupeKey: String(row.dedupe_key ?? ''),
      twinMetabotId: Number(row.twin_metabot_id ?? 0),
      originStudioSessionId: asNullableString(row.origin_studio_session_id),
      orchestrationTaskId: asNullableString(row.orchestration_task_id),
      longtermTaskId: asNullableString(row.longterm_task_id),
      longtermSubtaskId: asNullableString(row.longterm_subtask_id),
      boundDeliveryId: asNullableString(row.bound_delivery_id),
      boundDeliveryRevision:
        typeof row.bound_delivery_revision === 'number' && Number.isFinite(row.bound_delivery_revision)
          ? Math.trunc(row.bound_delivery_revision)
          : (typeof row.bound_delivery_revision === 'string' && row.bound_delivery_revision.trim() && Number.isFinite(Number(row.bound_delivery_revision))
              ? Math.trunc(Number(row.bound_delivery_revision))
              : null),
      kind,
      priority: Number.isFinite(Number(row.priority)) ? Math.trunc(Number(row.priority)) : 100,
      title: String(row.title ?? ''),
      backgroundSummary: String(row.background_summary ?? ''),
      progressSummary: String(row.progress_summary ?? ''),
      question: String(row.question ?? ''),
      options: parseJsonArray<StudioDecisionOption>(row.options_json),
      recommendation: String(row.recommendation ?? ''),
      nextStep: String(row.next_step ?? ''),
      reportHtmlPath: asNullableString(row.report_html_path),
      evidence: parseJsonArray<StudioDecisionEvidence>(row.evidence_json),
      status: (asString(row.status) || 'queued') as StudioDecisionStatus,
      presentedSessionId: asNullableString(row.presented_session_id),
      presentedAt: asNullableString(row.presented_at),
      deferredAt: asNullableString(row.deferred_at),
      deferUntil: asNullableString(row.defer_until),
      resolvedAt: asNullableString(row.resolved_at),
      resolutionNote: asNullableString(row.resolution_note),
      createdAt: String(row.created_at ?? ''),
      updatedAt: String(row.updated_at ?? ''),
    };
  }

  getById(id: string): StudioDecisionQueueItem | null {
    const trimmed = asString(id);
    if (!trimmed) return null;
    const rows = this.queryAll('SELECT * FROM studio_decision_queue WHERE id = ? LIMIT 1', [trimmed]);
    return rows[0] ? this.mapRow(rows[0]) : null;
  }

  getPresenting(twinMetabotId: number): StudioDecisionQueueItem | null {
    const rows = this.queryAll(
      `SELECT * FROM studio_decision_queue
        WHERE twin_metabot_id = ? AND status = 'presenting'
        ORDER BY updated_at DESC, created_at ASC
        LIMIT 1`,
      [twinMetabotId],
    );
    return rows[0] ? this.mapRow(rows[0]) : null;
  }

  listOpen(twinMetabotId?: number | null): StudioDecisionQueueItem[] {
    const hasTwin = typeof twinMetabotId === 'number' && Number.isInteger(twinMetabotId) && twinMetabotId > 0;
    const rows = hasTwin
      ? this.queryAll(
          `SELECT * FROM studio_decision_queue
            WHERE twin_metabot_id = ? AND status IN ('presenting', 'queued')
            ORDER BY CASE WHEN status = 'presenting' THEN 0 ELSE 1 END ASC,
                     priority ASC,
                     created_at ASC`,
          [twinMetabotId],
        )
      : this.queryAll(
          `SELECT * FROM studio_decision_queue
            WHERE status IN ('presenting', 'queued')
            ORDER BY CASE WHEN status = 'presenting' THEN 0 ELSE 1 END ASC,
                     priority ASC,
                     created_at ASC`,
        );
    return rows.map((row) => this.mapRow(row));
  }

  /**
   * True when an item for `longtermTaskId` is already open (`queued` / `presenting`)
   * OR was created/updated within `recentWindowMs` — prevents store status
   * listeners from auto-enqueuing redundant fallback duplicates right after the
   * Twin already enqueued or resolved a richer briefing for the same task.
   */
  hasRecentOrOpenForTask(
    twinMetabotId: number,
    longtermTaskId: string,
    recentWindowMs: number = 30 * 60_000,
    nowMs: number = Date.now(),
  ): boolean {
    const taskId = asString(longtermTaskId);
    if (!taskId) return false;
    const cutoffIso = new Date(nowMs - Math.max(0, recentWindowMs)).toISOString();
    const rows = this.queryAll(
      `SELECT id FROM studio_decision_queue
        WHERE twin_metabot_id = ?
          AND longterm_task_id = ?
          AND (status IN ('queued', 'presenting') OR updated_at >= ?)
        LIMIT 1`,
      [twinMetabotId, taskId, cutoffIso],
    );
    return rows.length > 0;
  }

  cancelSiblingQueuedForTask(
    twinMetabotId: number,
    longtermTaskId: string | null,
    exceptId: string,
    reason: string = 'superseded by owner ruling',
    atIso: string = nowIso(),
  ): number {
    const taskId = asString(longtermTaskId);
    if (!taskId) return 0;
    const resolvedItem = this.getById(exceptId);
    // Only auto-cancel redundant status-listener fallback cards (`lt_status:...`
    // and `ltt_wait_owner:...`) or identical-dedupeKey duplicates — NEVER wipe
    // an independent sibling decision enqueued by back-office supervision on
    // the same task (e.g. a security-review merge ruling queued behind a
    // cover-image pick).
    const siblings = this.queryAll(
      `SELECT id, dedupe_key, longterm_subtask_id FROM studio_decision_queue
        WHERE twin_metabot_id = ?
          AND longterm_task_id = ?
          AND id != ?
          AND status = 'queued'`,
      [twinMetabotId, taskId, asString(exceptId)],
    );
    let cancelled = 0;
    for (const row of siblings) {
      // A fallback for a different parallel step is still actionable.
      const siblingSubtask = asString(row.longterm_subtask_id);
      if (siblingSubtask && siblingSubtask !== resolvedItem?.longtermSubtaskId) continue;
      const siblingDedupe = asString(row.dedupe_key);
      const isAutoFallback = isStudioDecisionAutoFallbackDedupeKey(siblingDedupe);
      const isSameDedupe = Boolean(resolvedItem?.dedupeKey && siblingDedupe === resolvedItem.dedupeKey);
      if (!isAutoFallback && !isSameDedupe) continue;
      this.cancel(String(row.id ?? ''), reason, atIso);
      cancelled += 1;
    }
    return cancelled;
  }

  // A notification quote identifies the exact review to correct even when
  // the revised question changes its default dedupe key. Never return the
  // original question to another task. This is routing only, not approval.
  quotedRepairKey(input: Omit<EnqueueStudioDecisionInput, 'twinMetabotId'>, owner: StudioApproval) {
    if (!owner.twinId || !owner.messageId || !input.longtermTaskId || !input.longtermSubtaskId) return;
    const held = this.listOpen(owner.twinId).filter(item => item.status === 'queued'
      && item.longtermTaskId === input.longtermTaskId && item.longtermSubtaskId === input.longtermSubtaskId
      && item.kind === input.kind && !isStudioDecisionPresentable(item));
    if (!held.length) return;
    const reply = studioOwnerReply(this.db, owner, 0);
    if (!reply?.content.trim().startsWith('>')) return;
    return held.find(item => reply.createdAt > Date.parse(item.createdAt)
      && ownerBody(reply.content, item.id))?.dedupeKey;
  }

  enqueue(input: EnqueueStudioDecisionInput, atIso: string = nowIso()): {
    item: StudioDecisionQueueItem;
    reused: boolean;
  } {
    const title = asString(input.title) || 'Owner decision needed';
    const question = asString(input.question) || title;
    const kind: StudioDecisionKind = VALID_KINDS.has(input.kind) ? input.kind : 'decision';
    const defaultDedupe = [
      input.twinMetabotId,
      kind,
      asString(input.longtermTaskId) || asString(input.orchestrationTaskId) || 'adhoc',
      asString(input.longtermSubtaskId) || 'root',
      question.slice(0, 120),
    ].join(':');
    const dedupeKey = asString(input.dedupeKey) || defaultDedupe;
    const existingRows = this.queryAll(
      `SELECT * FROM studio_decision_queue
        WHERE twin_metabot_id = ? AND dedupe_key = ? AND status IN ('queued', 'presenting')
        ORDER BY created_at DESC
        LIMIT 1`,
      [input.twinMetabotId, dedupeKey],
    );
    const existing = existingRows[0] ? this.mapRow(existingRows[0]) : null;
    const delivery = inspectDelivery({
      ...input, reportHtmlPath: asNullableString(input.reportHtmlPath) ?? existing?.reportHtmlPath,
    });
    if (delivery && input.options?.some(o => o.acceptSubtaskIds)) throw new Error('STUDIO_DELIVERY_SINGLE_TARGET_ONLY');
    if ((kind === 'acceptance' || delivery) && !input.options?.some(o => o.acceptSubtaskIds) && hasUnboundJointOffer(input)) {
      throw new Error('STUDIO_UNBOUND_JOINT_OFFER');
    }
    const optionsJson = JSON.stringify(Array.isArray(input.options) ? input.options : []);
    const evidenceJson = JSON.stringify(Array.isArray(input.evidence) ? input.evidence.map(e =>
      delivery && e?.primaryDeliverable === true ? { ...e, uri: delivery.uri, deliverySha256: delivery.sha256 } : e) : []);
    const priority = Number.isFinite(input.priority) ? Math.trunc(input.priority!) : 100;

    if (existing) {
      const prior = existing.evidence.find(e => e?.primaryDeliverable === true);
      if (!isStudioDecisionPresentable(existing) && (existing.kind !== kind
          || existing.longtermTaskId !== asNullableString(input.longtermTaskId)
          || existing.longtermSubtaskId !== asNullableString(input.longtermSubtaskId)
          || existing.orchestrationTaskId !== asNullableString(input.orchestrationTaskId)
          || (prior && !delivery))) throw new Error('STUDIO_DELIVERY_TARGET_CHANGED');
      if (delivery || prior) {
        if (existing.longtermTaskId !== asString(input.longtermTaskId)
            || existing.longtermSubtaskId !== asString(input.longtermSubtaskId) || existing.kind !== kind
            || (existing.status === 'presenting'
              && (prior?.uri !== delivery?.uri || prior?.deliverySha256 !== delivery?.sha256))) {
          throw new Error('STUDIO_DELIVERY_TARGET_CHANGED');
        }
      }
      const joint = existing.options.some(o => o.acceptSubtaskIds) || input.options?.some(o => o.acceptSubtaskIds);
      if (existing.status === 'presenting' && (existing.kind === 'acceptance' || kind === 'acceptance'
          || prior || delivery || joint)) {
        // Owner replies are bound to this card ID and presentation time. A
        // dedupe retry must not change what a reply already in flight approves.
        // Compare the persisted shapes, preserving option order but ignoring
        // object key order and omitted optional fields such as the brief path.
        if (existing.kind !== kind || existing.longtermTaskId !== asNullableString(input.longtermTaskId)
            || existing.longtermSubtaskId !== asNullableString(input.longtermSubtaskId)
            || existing.orchestrationTaskId !== asNullableString(input.orchestrationTaskId)
            || existing.title !== title || existing.question !== question
            || existing.backgroundSummary !== asString(input.backgroundSummary)
            || existing.progressSummary !== asString(input.progressSummary)
            || existing.recommendation !== asString(input.recommendation)
            || existing.nextStep !== asString(input.nextStep)
            || existing.reportHtmlPath !== (asNullableString(input.reportHtmlPath) ?? existing.reportHtmlPath)
            || !isDeepStrictEqual(existing.options, JSON.parse(optionsJson))
            || !isDeepStrictEqual(existing.evidence, JSON.parse(evidenceJson))) {
          throw new Error(joint ? 'JOINT_ACCEPTANCE_SCOPE_CHANGED' : 'STUDIO_PRESENTED_REVIEW_CHANGED');
        }
        return { item: existing, reused: true };
      }
      if (joint) {
        // A retry must not silently substitute different work under the same card.
        if (optionsJson !== JSON.stringify(existing.options) || existing.longtermTaskId !== input.longtermTaskId
          || existing.longtermSubtaskId !== input.longtermSubtaskId || existing.question !== question) {
          throw new Error('JOINT_ACCEPTANCE_SCOPE_CHANGED');
        }
        return { item: existing, reused: true };
      }
      const nextReportPath = asNullableString(input.reportHtmlPath) ?? existing.reportHtmlPath;
      const contentChanged =
        existing.title !== title
        || existing.backgroundSummary !== asString(input.backgroundSummary)
        || existing.progressSummary !== asString(input.progressSummary)
        || existing.question !== question
        || existing.recommendation !== asString(input.recommendation)
        || existing.nextStep !== asString(input.nextStep)
        || existing.reportHtmlPath !== nextReportPath
        || !isDeepStrictEqual(existing.options, JSON.parse(optionsJson))
        || !isDeepStrictEqual(existing.evidence, JSON.parse(evidenceJson));
      const resetDeferral = existing.status === 'queued' && contentChanged;
      const boundDeliveryId = asNullableString(input.boundDeliveryId);
      const boundDeliveryRevision =
        typeof input.boundDeliveryRevision === 'number' && Number.isSafeInteger(input.boundDeliveryRevision) && input.boundDeliveryRevision > 0
          ? input.boundDeliveryRevision
          : null;
      this.db.run(
        `UPDATE studio_decision_queue
            SET title = ?,
                background_summary = ?,
                progress_summary = ?,
                question = ?,
                options_json = ?,
                recommendation = ?,
                next_step = ?,
                report_html_path = COALESCE(?, report_html_path),
                evidence_json = ?,
                presented_session_id = CASE WHEN ? = 1 THEN NULL ELSE presented_session_id END,
                presented_at = CASE WHEN ? = 1 THEN NULL ELSE presented_at END,
                deferred_at = CASE WHEN ? = 1 THEN NULL ELSE deferred_at END,
                defer_until = CASE WHEN ? = 1 THEN NULL ELSE defer_until END,
                bound_delivery_id = COALESCE(?, bound_delivery_id),
                bound_delivery_revision = COALESCE(?, bound_delivery_revision),
                updated_at = ?
          WHERE id = ?`,
        [
          title,
          asString(input.backgroundSummary),
          asString(input.progressSummary),
          question,
          optionsJson,
          asString(input.recommendation),
          asString(input.nextStep),
          asNullableString(input.reportHtmlPath),
          evidenceJson,
          resetDeferral ? 1 : 0,
          resetDeferral ? 1 : 0,
          resetDeferral ? 1 : 0,
          resetDeferral ? 1 : 0,
          boundDeliveryId,
          boundDeliveryRevision,
          atIso,
          existing.id,
        ],
      );
      this.saveDb();
      const updated = this.getById(existing.id) ?? existing;
      if (!isStudioDecisionAutoFallbackDedupeKey(dedupeKey) && asString(input.longtermTaskId)) {
        this.cancelQueuedAutoFallbacksForTask(
          input.twinMetabotId,
          asString(input.longtermTaskId),
          updated.id,
          'superseded by richer Studio decision briefing',
          atIso,
        );
      }
      this.emitChange(input.twinMetabotId, 'updated', updated.id);
      return { item: updated, reused: true };
    }

    const id = `sdq_${uuidv4()}`;
    const boundDeliveryId = asNullableString(input.boundDeliveryId);
    const boundDeliveryRevision =
      typeof input.boundDeliveryRevision === 'number' && Number.isSafeInteger(input.boundDeliveryRevision) && input.boundDeliveryRevision > 0
        ? input.boundDeliveryRevision
        : null;
    this.db.run(
      `INSERT INTO studio_decision_queue (
        id, dedupe_key, twin_metabot_id, origin_studio_session_id,
        orchestration_task_id, longterm_task_id, longterm_subtask_id,
        bound_delivery_id, bound_delivery_revision,
        kind, priority, title, background_summary, progress_summary,
        question, options_json, recommendation, next_step,
        report_html_path, evidence_json, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?)`,
      [
        id,
        dedupeKey,
        input.twinMetabotId,
        asNullableString(input.originStudioSessionId),
        asNullableString(input.orchestrationTaskId),
        asNullableString(input.longtermTaskId),
        asNullableString(input.longtermSubtaskId),
        boundDeliveryId,
        boundDeliveryRevision,
        kind,
        priority,
        title,
        asString(input.backgroundSummary),
        asString(input.progressSummary),
        question,
        optionsJson,
        asString(input.recommendation),
        asString(input.nextStep),
        asNullableString(input.reportHtmlPath),
        evidenceJson,
        atIso,
        atIso,
      ],
    );
    this.saveDb();
    const created = this.getById(id)!;
    if (!isStudioDecisionAutoFallbackDedupeKey(dedupeKey) && asString(input.longtermTaskId)) {
      this.cancelQueuedAutoFallbacksForTask(
        input.twinMetabotId,
        asString(input.longtermTaskId),
        created.id,
        'superseded by richer Studio decision briefing',
        atIso,
      );
    }
    this.emitChange(input.twinMetabotId, 'enqueued', created.id);
    return { item: created, reused: false };
  }

  private cancelQueuedAutoFallbacksForTask(
    twinMetabotId: number,
    longtermTaskId: string,
    exceptId: string,
    reason: string,
    atIso: string,
  ): number {
    const taskId = asString(longtermTaskId);
    if (!taskId) return 0;
    const replacement = this.getById(exceptId);
    // Only an option bound to the reviewed revisions can cover a sibling.
    // A waiting step with its own question remains independently actionable.
    const covered = new Set(replacement?.options.flatMap(option =>
      option.acceptSubtaskIds?.includes(replacement.longtermSubtaskId ?? '')
        && option.submissionKeys?.length === option.acceptSubtaskIds.length ? option.acceptSubtaskIds : []) ?? []);
    const rows = this.queryAll(
      `SELECT id, dedupe_key, longterm_task_id, longterm_subtask_id FROM studio_decision_queue
        WHERE twin_metabot_id = ?
          AND id != ?
          AND status = 'queued'`,
      [twinMetabotId, asString(exceptId)],
    );
    let cancelled = 0;
    for (const row of rows) {
      const target = asString(row.longterm_subtask_id);
      if (!covered.has(target) && (row.longterm_task_id !== taskId || (target && target !== replacement?.longtermSubtaskId))) continue;
      if (!isStudioDecisionAutoFallbackDedupeKey(asString(row.dedupe_key))) continue;
      this.cancel(String(row.id ?? ''), reason, atIso);
      cancelled += 1;
    }
    return cancelled;
  }

  private queryNextQueuedCandidate(
    twinMetabotId: number,
    targetSessionId: string,
    options?: StudioPresentationFocus,
  ): StudioDecisionQueueItem | null {
    // Preserve origin affinity and priority ordering, but skip a held legacy
    // review before choosing the head. Filtering after LIMIT 1 starves work.
    if (!Number.isSafeInteger(twinMetabotId) || twinMetabotId <= 0) return null;
    const candidates = this.listOpen(twinMetabotId).filter(item =>
      item.status === 'queued'
      && isStudioDecisionPresentable(item)
      && inStudioFocus(item, targetSessionId, options)
      && (!options?.deferAutoFallback || !isStudioDecisionAutoFallbackDedupeKey(item.dedupeKey)));
    if (targetSessionId) {
      const local = candidates.find(item => item.originStudioSessionId === targetSessionId);
      if (local) return local;
      if (options?.onlyMatchingOriginSession) return candidates.find(item => !item.originStudioSessionId) ?? null;
    }
    return candidates[0] ?? null;
  }

  peekNextForPresentation(
    twinMetabotId: number,
    presentedSessionId: string,
    options?: StudioPresentationFocus,
  ): StudioDecisionQueueItem | null {
    const targetSessionId = asString(presentedSessionId);
    const activePresenting = this.getPresenting(twinMetabotId);
    if (activePresenting && isStudioDecisionPresentable(activePresenting) && inStudioFocus(activePresenting, targetSessionId, options)) {
      const presentedInSession = asString(activePresenting.presentedSessionId);
      if (!targetSessionId || !presentedInSession || presentedInSession === targetSessionId) {
        return null;
      }
      if (
        !options?.onlyMatchingOriginSession
        || !activePresenting.originStudioSessionId
        || activePresenting.originStudioSessionId === targetSessionId
      ) {
        return activePresenting;
      }
    }
    return this.queryNextQueuedCandidate(twinMetabotId, targetSessionId, options);
  }

  claimNextForPresentation(
    twinMetabotId: number,
    presentedSessionId: string,
    atIso: string = nowIso(),
    options?: StudioPresentationFocus,
  ): StudioDecisionQueueItem | null {
    const targetSessionId = asString(presentedSessionId);
    const activePresenting = this.getPresenting(twinMetabotId);
    if (activePresenting) {
      const presentedInSession = asString(activePresenting.presentedSessionId);
      if (isStudioDecisionPresentable(activePresenting) && inStudioFocus(activePresenting, targetSessionId, options)
          && (!targetSessionId || !presentedInSession || presentedInSession === targetSessionId)) {
        return null;
      }
      // Defer stale locks, including held reviews in the same session.
      this.deferPresenting(activePresenting.id, atIso);
    }
    const next = this.queryNextQueuedCandidate(twinMetabotId, targetSessionId, options);
    if (!next) return null;
    this.db.run(
      `UPDATE studio_decision_queue
          SET status = 'presenting',
              presented_session_id = ?,
              presented_at = ?,
              deferred_at = NULL,
              defer_until = NULL,
              updated_at = ?
        WHERE id = ? AND status = 'queued'`,
      [asString(presentedSessionId), atIso, atIso, next.id],
    );
    this.saveDb();
    const claimed = this.getById(next.id);
    if (claimed && claimed.status === 'presenting') {
      this.emitChange(twinMetabotId, 'presenting', claimed.id);
      return claimed;
    }
    return null;
  }

  /**
   * Return a presenting item back to `queued`.
   * - Default (`toBack: false` / owner preemption): boost priority to the front
   *   (`MIN(priority, 0)`) so the Twin enters 'shaping' cleanly and re-presents first.
   * - `toBack: true` (same-session abandonment / explicit topic-switch defer):
   *   rotate behind any currently queued items (`MAX(priority) + 1`) so newer
   *   decisions are never starved.
   * - `cooldownMs`: suppress automatic re-presentation until `atIso + cooldownMs`
   *   (while keeping the item visible in `listOpen` / Notification Center).
   * - `parked: true`: keep the unchanged card parked in the deferred session
   *   until substantive new content arrives via `enqueue()`.
   */
  deferPresenting(
    idOrTwinMetabotId: string | number,
    atIso: string = nowIso(),
    options?: {
      toBack?: boolean;
      cooldownMs?: number;
      parked?: boolean;
      deferredSessionId?: string | null;
    },
  ): StudioDecisionQueueItem | null {
    const target = typeof idOrTwinMetabotId === 'number'
      ? this.getPresenting(idOrTwinMetabotId)
      : this.getById(idOrTwinMetabotId);
    if (!target || target.status !== 'presenting') return null;
    let nextPriority: number;
    if (options?.toBack) {
      const maxRows = this.queryAll(
        `SELECT MAX(priority) AS max_priority
           FROM studio_decision_queue
          WHERE twin_metabot_id = ?
            AND status = 'queued'`,
        [target.twinMetabotId],
      );
      const rawMax = maxRows[0]?.max_priority;
      const maxQueued = typeof rawMax === 'number' && Number.isFinite(rawMax)
        ? rawMax
        : target.priority;
      nextPriority = Math.max(target.priority, maxQueued) + 1;
    } else {
      nextPriority = Math.min(target.priority, 0);
    }
    const parsedAtMs = Date.parse(atIso);
    const safeAtMs = Number.isFinite(parsedAtMs) ? parsedAtMs : Date.now();
    const cooldownMs =
      typeof options?.cooldownMs === 'number'
      && Number.isFinite(options.cooldownMs)
      && options.cooldownMs > 0
        ? Math.trunc(options.cooldownMs)
        : 0;
    const deferredAt = options?.parked ? atIso : null;
    const deferUntil = cooldownMs > 0 ? new Date(safeAtMs + cooldownMs).toISOString() : null;
    const nextPresentedSessionId = asNullableString(options?.deferredSessionId) ?? target.presentedSessionId;
    this.db.run(
      `UPDATE studio_decision_queue
          SET status = 'queued',
              priority = ?,
              presented_session_id = ?,
              deferred_at = ?,
              defer_until = ?,
              updated_at = ?
        WHERE id = ?`,
      [nextPriority, nextPresentedSessionId, deferredAt, deferUntil, atIso, target.id],
    );
    this.saveDb();
    const deferred = this.getById(target.id);
    if (deferred) {
      this.emitChange(deferred.twinMetabotId, 'deferred', deferred.id);
    }
    return deferred;
  }

  resolve(
    id: string,
    resolutionNote: string,
    atIso: string = nowIso(),
  ): StudioDecisionQueueItem | null {
    const existing = this.getById(id);
    if (!existing) return null;
    if (existing.status === 'resolved' || existing.status === 'cancelled') {
      return existing;
    }
    this.db.run(
      `UPDATE studio_decision_queue
          SET status = 'resolved',
              resolved_at = ?,
              resolution_note = ?,
              updated_at = ?
        WHERE id = ?`,
      [atIso, asString(resolutionNote), atIso, existing.id],
    );
    this.saveDb();
    const resolved = this.getById(existing.id);
    if (resolved) {
      this.emitChange(resolved.twinMetabotId, 'resolved', resolved.id);
    }
    return resolved;
  }

  cancel(
    id: string,
    reason: string = 'cancelled',
    atIso: string = nowIso(),
  ): StudioDecisionQueueItem | null {
    const existing = this.getById(id);
    if (!existing) return null;
    if (existing.status === 'resolved' || existing.status === 'cancelled') {
      return existing;
    }
    this.db.run(
      `UPDATE studio_decision_queue
          SET status = 'cancelled',
              resolved_at = ?,
              resolution_note = ?,
              updated_at = ?
        WHERE id = ?`,
      [atIso, asString(reason), atIso, existing.id],
    );
    this.saveDb();
    const cancelled = this.getById(existing.id);
    if (cancelled) {
      this.emitChange(cancelled.twinMetabotId, 'cancelled', cancelled.id);
    }
    return cancelled;
  }
}
