import { v4 as uuidv4 } from 'uuid';
import type { SqliteDatabase } from '../sqliteTypes';

export type WorldlineAnchorKind = 'identity' | 'understanding' | 'trust' | 'work';
export type WorldlineAnchorStatus = 'unspent' | 'spent';
export type WorldlineAnchorPinStatus = 'local_only' | 'pending' | 'published' | 'failed';

export type EarnedTrustDomain =
  | 'code_and_tests'
  | 'research_and_docs'
  | 'studio_reporting'
  | 'daily_ops'
  | 'external_comms'
  | 'onchain_and_funds';

export type EarnedTrustTier = 'new' | 'aligned' | 'trusted' | 'explicit_owner_gate';
export type EarnedTrustOutcome = 'accepted_first_try' | 'reworked' | 'rejected' | 'cancelled';

export interface WorldlineEvidenceRef {
  kind: 'decision' | 'task' | 'subtask' | 'delivery' | 'dream' | 'pin' | 'memory' | 'other';
  id: string;
  note?: string;
}

export interface WorldlineAnchor {
  id: string;
  metabotId: number;
  kind: WorldlineAnchorKind;
  topicKey: string;
  statement: string;
  rationale: string;
  status: WorldlineAnchorStatus;
  taskId: string | null;
  occurredAtMs: number;
  localDate: string;
  supersedesAnchorId: string | null;
  supersedesPinId: string | null;
  spentByAnchorId: string | null;
  spentAtMs: number | null;
  evidenceRefs: WorldlineEvidenceRef[];
  pinId: string | null;
  txid: string | null;
  pinStatus: WorldlineAnchorPinStatus;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface MintWorldlineAnchorInput {
  id?: string;
  metabotId: number;
  kind: WorldlineAnchorKind;
  topicKey: string;
  statement: string;
  rationale?: string;
  taskId?: string | null;
  occurredAtMs?: number;
  localDate?: string;
  supersedesAnchorId?: string | null;
  supersedesPinId?: string | null;
  evidenceRefs?: WorldlineEvidenceRef[];
  pinId?: string | null;
  txid?: string | null;
  pinStatus?: WorldlineAnchorPinStatus;
}

export interface EarnedTrustDomainSummary {
  domain: EarnedTrustDomain;
  tier: EarnedTrustTier;
  lockedExplicitGate: boolean;
  totalOutcomes: number;
  acceptedCount: number;
  reworkedCount: number;
  rejectedCount: number;
  consecutiveCleanAccepts: number;
  lastOutcome: EarnedTrustOutcome | null;
  lastOutcomeAtMs: number | null;
  guidance: string;
}

export interface EarnedTrustOutcomeRecord {
  id: string;
  metabotId: number;
  domain: EarnedTrustDomain;
  outcome: EarnedTrustOutcome;
  taskId: string | null;
  decisionId: string | null;
  deliveryId: string | null;
  note: string;
  occurredAtMs: number;
}

const VALID_KINDS = new Set<WorldlineAnchorKind>(['identity', 'understanding', 'trust', 'work']);
const VALID_DOMAINS = new Set<EarnedTrustDomain>([
  'code_and_tests',
  'research_and_docs',
  'studio_reporting',
  'daily_ops',
  'external_comms',
  'onchain_and_funds',
]);
const HARD_LOCKED_EXPLICIT_DOMAINS = new Set<EarnedTrustDomain>(['onchain_and_funds']);

function asText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function asNullableText(value: unknown): string | null {
  const trimmed = asText(value);
  return trimmed ? trimmed : null;
}

export function formatLocalCalendarDate(ms: number): string {
  const d = new Date(ms);
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function normalizeAnchorTopicKey(raw: string): string {
  const cleaned = asText(raw)
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff:_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 96);
  return cleaned || 'general';
}

export function inferTrustDomainFromText(text: string): EarnedTrustDomain {
  const sample = String(text ?? '').toLowerCase();
  if (/(?:上链|转账|支付|发币|钱包|交易|mint|pin:\/\/|simplenote|buzz|transfer|wallet|space|btc|doge|opcat|publish|stamp_publish|merge\s+pr)/i.test(sample)) {
    return 'onchain_and_funds';
  }
  if (/(?:代码|单测|pr\b|commit|bug|fix|refactor|typescript|eslint|test|repo|git|build|compile|架构)/i.test(sample)) {
    return 'code_and_tests';
  }
  if (/(?:私聊|群聊|回复对方|对外|通知对方|a2a|peer|email|telegram|message)/i.test(sample)) {
    return 'external_comms';
  }
  if (/(?:投影|右屏|验收卡|汇报|briefing|report|html|cover|设计稿|封面|海报)/i.test(sample)) {
    return 'studio_reporting';
  }
  if (/(?:调研|文章|文稿|笔记|总结|研报|分析|教程|wiki|doc|article|research)/i.test(sample)) {
    return 'research_and_docs';
  }
  return 'daily_ops';
}

function tierGuidance(domain: EarnedTrustDomain, tier: EarnedTrustTier): string {
  if (tier === 'explicit_owner_gate') {
    return `HARD LOCK (${domain}): irreversible/value-bearing actions ALWAYS require explicit owner approval; never infer consent from continuation cues.`;
  }
  if (tier === 'trusted') {
    return 'High earned trust: deliverables have been accepted as first drafts. Approval and confirmation requirements are unchanged.';
  }
  if (tier === 'aligned') {
    return 'Growing earned trust: proceed cleanly on established conventions, check in concisely at milestones.';
  }
  return 'New/re-calibrating trust: align early with small previews before investing deeply.';
}

export function computeEarnedTrustTier(
  domain: EarnedTrustDomain,
  outcomesChronological: Array<{ outcome: EarnedTrustOutcome }>,
): {
  tier: EarnedTrustTier;
  acceptedCount: number;
  reworkedCount: number;
  rejectedCount: number;
  consecutiveCleanAccepts: number;
} {
  let acceptedCount = 0;
  let reworkedCount = 0;
  let rejectedCount = 0;
  let consecutiveCleanAccepts = 0;

  for (const row of outcomesChronological) {
    if (row.outcome === 'accepted_first_try') {
      acceptedCount += 1;
      consecutiveCleanAccepts += 1;
    } else if (row.outcome === 'reworked') {
      reworkedCount += 1;
      consecutiveCleanAccepts = 0;
    } else if (row.outcome === 'rejected') {
      rejectedCount += 1;
      consecutiveCleanAccepts = 0;
    }
  }

  if (HARD_LOCKED_EXPLICIT_DOMAINS.has(domain)) {
    return {
      tier: 'explicit_owner_gate',
      acceptedCount,
      reworkedCount,
      rejectedCount,
      consecutiveCleanAccepts,
    };
  }

  const scoredTotal = acceptedCount + reworkedCount + rejectedCount;
  const cleanRatio = scoredTotal > 0 ? acceptedCount / scoredTotal : 0;
  const lastOutcome = outcomesChronological.length > 0
    ? outcomesChronological[outcomesChronological.length - 1].outcome
    : null;

  if (lastOutcome === 'rejected') {
    return { tier: 'new', acceptedCount, reworkedCount, rejectedCount, consecutiveCleanAccepts };
  }
  if (lastOutcome === 'reworked') {
    // Immediate conservative step-down on rework: never stay `trusted` after rework.
    const prior = computeEarnedTrustTier(domain, outcomesChronological.slice(0, -1));
    const steppedDown: EarnedTrustTier = prior.tier === 'trusted' ? 'aligned' : 'new';
    return { tier: steppedDown, acceptedCount, reworkedCount, rejectedCount, consecutiveCleanAccepts };
  }

  let tier: EarnedTrustTier = 'new';
  if (consecutiveCleanAccepts >= 5 && cleanRatio >= 0.85) {
    tier = 'trusted';
  } else if (consecutiveCleanAccepts >= 2 && cleanRatio >= 0.75) {
    tier = 'aligned';
  }

  return {
    tier,
    acceptedCount,
    reworkedCount,
    rejectedCount,
    consecutiveCleanAccepts,
  };
}

function parseEvidenceRefs(raw: unknown): WorldlineEvidenceRef[] {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((entry): entry is Record<string, unknown> => Boolean(entry && typeof entry === 'object'))
      .map((entry) => ({
        kind: (asText(entry.kind) || 'other') as WorldlineEvidenceRef['kind'],
        id: asText(entry.id),
        ...(asText(entry.note) ? { note: asText(entry.note) } : {}),
      }))
      .filter((entry) => Boolean(entry.id));
  } catch {
    return [];
  }
}

export class WorldlineAnchorStore {
  constructor(
    private readonly db: SqliteDatabase,
    private readonly saveDb: () => void,
    private readonly now: () => number = Date.now,
  ) {
    this.ensureTables();
  }

  private ensureTables(): void {
    this.db.run(`
      CREATE TABLE IF NOT EXISTS metabot_worldline_anchors (
        id TEXT PRIMARY KEY,
        metabot_id INTEGER NOT NULL,
        kind TEXT NOT NULL,
        topic_key TEXT NOT NULL,
        statement TEXT NOT NULL,
        rationale TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'unspent',
        task_id TEXT,
        occurred_at_ms INTEGER NOT NULL,
        local_date TEXT NOT NULL,
        supersedes_anchor_id TEXT,
        supersedes_pin_id TEXT,
        spent_by_anchor_id TEXT,
        spent_at_ms INTEGER,
        evidence_refs_json TEXT NOT NULL DEFAULT '[]',
        pin_id TEXT,
        txid TEXT,
        pin_status TEXT NOT NULL DEFAULT 'local_only',
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_worldline_anchors_live
        ON metabot_worldline_anchors(metabot_id, status, kind, occurred_at_ms DESC);
      CREATE INDEX IF NOT EXISTS idx_worldline_anchors_topic
        ON metabot_worldline_anchors(metabot_id, kind, topic_key, status);
      CREATE INDEX IF NOT EXISTS idx_worldline_anchors_task
        ON metabot_worldline_anchors(metabot_id, task_id, status);
      CREATE INDEX IF NOT EXISTS idx_worldline_anchors_pin
        ON metabot_worldline_anchors(pin_id);

      CREATE TABLE IF NOT EXISTS metabot_trust_ledger (
        id TEXT PRIMARY KEY,
        metabot_id INTEGER NOT NULL,
        domain TEXT NOT NULL,
        outcome TEXT NOT NULL,
        task_id TEXT,
        decision_id TEXT,
        delivery_id TEXT,
        note TEXT NOT NULL DEFAULT '',
        occurred_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_trust_ledger_domain
        ON metabot_trust_ledger(metabot_id, domain, occurred_at_ms ASC);
    `);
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

  private mapAnchorRow(row: Record<string, unknown>): WorldlineAnchor {
    const rawKind = asText(row.kind) as WorldlineAnchorKind;
    const kind: WorldlineAnchorKind = VALID_KINDS.has(rawKind) ? rawKind : 'understanding';
    const rawStatus = asText(row.status);
    const status: WorldlineAnchorStatus = rawStatus === 'spent' ? 'spent' : 'unspent';
    const rawPinStatus = asText(row.pin_status) as WorldlineAnchorPinStatus;
    const pinStatus: WorldlineAnchorPinStatus =
      rawPinStatus === 'pending' || rawPinStatus === 'published' || rawPinStatus === 'failed'
        ? rawPinStatus
        : 'local_only';
    return {
      id: String(row.id ?? ''),
      metabotId: Number(row.metabot_id ?? 0),
      kind,
      topicKey: String(row.topic_key ?? 'general'),
      statement: String(row.statement ?? ''),
      rationale: String(row.rationale ?? ''),
      status,
      taskId: asNullableText(row.task_id),
      occurredAtMs: Number(row.occurred_at_ms ?? 0),
      localDate: String(row.local_date ?? ''),
      supersedesAnchorId: asNullableText(row.supersedes_anchor_id),
      supersedesPinId: asNullableText(row.supersedes_pin_id),
      spentByAnchorId: asNullableText(row.spent_by_anchor_id),
      spentAtMs: typeof row.spent_at_ms === 'number' && Number.isFinite(row.spent_at_ms) ? row.spent_at_ms : null,
      evidenceRefs: parseEvidenceRefs(row.evidence_refs_json),
      pinId: asNullableText(row.pin_id),
      txid: asNullableText(row.txid),
      pinStatus,
      createdAtMs: Number(row.created_at_ms ?? 0),
      updatedAtMs: Number(row.updated_at_ms ?? 0),
    };
  }

  getById(id: string): WorldlineAnchor | null {
    const trimmed = asText(id);
    if (!trimmed) return null;
    const rows = this.queryAll('SELECT * FROM metabot_worldline_anchors WHERE id = ? LIMIT 1', [trimmed]);
    return rows[0] ? this.mapAnchorRow(rows[0]) : null;
  }

  getByPinId(metabotId: number, pinId: string): WorldlineAnchor | null {
    const trimmed = asText(pinId);
    if (!trimmed) return null;
    const rows = this.queryAll(
      'SELECT * FROM metabot_worldline_anchors WHERE metabot_id = ? AND pin_id = ? LIMIT 1',
      [Math.trunc(metabotId), trimmed],
    );
    return rows[0] ? this.mapAnchorRow(rows[0]) : null;
  }

  /**
   * UTXO Mint / Supersede: atomically spends any active (`unspent`) anchor on
   * the same `(metabotId, kind, topicKey)` (or explicit `supersedesAnchorId`)
   * and mints the new `unspent` anchor carrying causal `supersedesAnchorId` +
   * `supersedesPinId` pointers.
   */
  mintAnchor(input: MintWorldlineAnchorInput): {
    anchor: WorldlineAnchor;
    spentPriorIds: string[];
  } {
    const metabotId = Math.trunc(input.metabotId);
    const kind: WorldlineAnchorKind = VALID_KINDS.has(input.kind) ? input.kind : 'understanding';
    const topicKey = normalizeAnchorTopicKey(input.topicKey);
    const statement = asText(input.statement).slice(0, 500);
    if (!statement) throw new Error('ANCHOR_STATEMENT_REQUIRED');
    const rationale = asText(input.rationale ?? '').slice(0, 600);
    const nowMs = this.now();
    const occurredAtMs =
      typeof input.occurredAtMs === 'number' && Number.isFinite(input.occurredAtMs)
        ? Math.trunc(input.occurredAtMs)
        : nowMs;
    const localDate = asText(input.localDate) || formatLocalCalendarDate(occurredAtMs);
    const id = asText(input.id) || `wla_${uuidv4()}`;

    // Idempotent guard if replaying an already-persisted anchor ID (e.g. chain rehydration).
    const already = this.getById(id);
    if (already) {
      return { anchor: already, spentPriorIds: [] };
    }

    const priorsToSpend: WorldlineAnchor[] = [];
    const seenPriorIds = new Set<string>();
    const addPrior = (item: WorldlineAnchor | null) => {
      if (!item || item.metabotId !== metabotId || item.id === id || seenPriorIds.has(item.id)) return;
      seenPriorIds.add(item.id);
      priorsToSpend.push(item);
    };

    if (input.supersedesAnchorId) {
      addPrior(this.getById(input.supersedesAnchorId));
    }
    if (input.supersedesPinId) {
      addPrior(this.getByPinId(metabotId, input.supersedesPinId));
    }
    const liveSameTopic = this.queryAll(
      `SELECT * FROM metabot_worldline_anchors
        WHERE metabot_id = ? AND kind = ? AND topic_key = ? AND status = 'unspent'
        ORDER BY occurred_at_ms DESC, created_at_ms DESC`,
      [metabotId, kind, topicKey],
    ).map((r) => this.mapAnchorRow(r));
    for (const live of liveSameTopic) {
      addPrior(live);
    }

    const primaryPrior = priorsToSpend[0] ?? null;
    const supersedesAnchorId = asNullableText(input.supersedesAnchorId) ?? primaryPrior?.id ?? null;
    const supersedesPinId = asNullableText(input.supersedesPinId) ?? primaryPrior?.pinId ?? null;
    const evidenceRefsJson = JSON.stringify(
      (input.evidenceRefs ?? []).filter((e) => e && asText(e.id)).slice(0, 12),
    );
    const pinId = asNullableText(input.pinId);
    const txid = asNullableText(input.txid);
    const pinStatus: WorldlineAnchorPinStatus =
      input.pinStatus ?? (pinId ? 'published' : 'local_only');

    // Inserting the new anchor and spending its priors is one UTXO transition:
    // a failure in between must not leave two unspent anchors on one topic.
    const spentPriorIds: string[] = [];
    this.db.run('SAVEPOINT worldline_mint');
    try {
      this.db.run(
        `INSERT INTO metabot_worldline_anchors (
          id, metabot_id, kind, topic_key, statement, rationale, status, task_id,
          occurred_at_ms, local_date, supersedes_anchor_id, supersedes_pin_id,
          spent_by_anchor_id, spent_at_ms, evidence_refs_json,
          pin_id, txid, pin_status, created_at_ms, updated_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, 'unspent', ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          metabotId,
          kind,
          topicKey,
          statement,
          rationale,
          asNullableText(input.taskId),
          occurredAtMs,
          localDate,
          supersedesAnchorId,
          supersedesPinId,
          evidenceRefsJson,
          pinId,
          txid,
          pinStatus,
          nowMs,
          nowMs,
        ],
      );

      for (const prior of priorsToSpend) {
        if (prior.status !== 'spent') {
          this.db.run(
            `UPDATE metabot_worldline_anchors
                SET status = 'spent',
                    spent_by_anchor_id = ?,
                    spent_at_ms = ?,
                    updated_at_ms = ?
              WHERE id = ? AND status = 'unspent'`,
            [id, occurredAtMs, nowMs, prior.id],
          );
          spentPriorIds.push(prior.id);
        }
      }
      this.db.run('RELEASE worldline_mint');
    } catch (error) {
      this.db.run('ROLLBACK TO worldline_mint');
      this.db.run('RELEASE worldline_mint');
      throw error;
    }

    this.saveDb();
    return { anchor: this.getById(id)!, spentPriorIds };
  }

  markAnchorPublished(anchorId: string, pinId: string, txid?: string | null): WorldlineAnchor | null {
    const existing = this.getById(anchorId);
    if (!existing) return null;
    const nowMs = this.now();
    this.db.run(
      `UPDATE metabot_worldline_anchors
          SET pin_id = ?,
              txid = COALESCE(?, txid),
              pin_status = 'published',
              updated_at_ms = ?
        WHERE id = ?`,
      [asText(pinId), asNullableText(txid), nowMs, existing.id],
    );
    this.saveDb();
    return this.getById(existing.id);
  }

  getUnspentAnchors(
    metabotId: number,
    options?: {
      kinds?: WorldlineAnchorKind[];
      taskId?: string | null;
      limit?: number;
    },
  ): WorldlineAnchor[] {
    const params: unknown[] = [Math.trunc(metabotId)];
    const clauses = ["metabot_id = ?", "status = 'unspent'"];
    if (options?.kinds && options.kinds.length > 0) {
      const valid = options.kinds.filter((k) => VALID_KINDS.has(k));
      if (valid.length > 0) {
        clauses.push(`kind IN (${valid.map(() => '?').join(',')})`);
        params.push(...valid);
      }
    }
    if (options?.taskId) {
      clauses.push('task_id = ?');
      params.push(asText(options.taskId));
    }
    const limit = Math.max(1, Math.min(200, Math.trunc(options?.limit ?? 50)));
    params.push(limit);
    const rows = this.queryAll(
      `SELECT * FROM metabot_worldline_anchors
        WHERE ${clauses.join(' AND ')}
        ORDER BY occurred_at_ms DESC, created_at_ms DESC
        LIMIT ?`,
      params,
    );
    return rows.map((row) => this.mapAnchorRow(row));
  }

  listAllAnchors(metabotId: number, limit = 200): WorldlineAnchor[] {
    const rows = this.queryAll(
      `SELECT * FROM metabot_worldline_anchors
        WHERE metabot_id = ?
        ORDER BY occurred_at_ms DESC, created_at_ms DESC
        LIMIT ?`,
      [Math.trunc(metabotId), Math.max(1, Math.min(500, Math.trunc(limit)))],
    );
    return rows.map((row) => this.mapAnchorRow(row));
  }

  /**
   * Walk the UTXO `supersedesAnchorId` chain backwards from `anchorId` (newest first).
   */
  traceAnchorLineage(anchorId: string, maxDepth = 16): WorldlineAnchor[] {
    const chain: WorldlineAnchor[] = [];
    const seen = new Set<string>();
    let current = this.getById(anchorId);
    while (current && !seen.has(current.id) && chain.length < maxDepth) {
      seen.add(current.id);
      chain.push(current);
      if (current.supersedesAnchorId) {
        current = this.getById(current.supersedesAnchorId);
      } else if (current.supersedesPinId) {
        current = this.getByPinId(current.metabotId, current.supersedesPinId);
      } else {
        break;
      }
    }
    return chain;
  }

  /**
   * Natural recall across timeline anchors by query tokens, topicKey, localDate, or taskId.
   * Ranks active (`unspent`) anchors ahead of `spent` history unless `includeSpent: false`.
   */
  recallAnchors(
    metabotId: number,
    input: {
      query?: string;
      topicKey?: string;
      taskId?: string;
      localDate?: string;
      includeSpent?: boolean;
      limit?: number;
    },
  ): WorldlineAnchor[] {
    const all = input.includeSpent === false
      ? this.getUnspentAnchors(metabotId, { limit: 200 })
      : this.listAllAnchors(metabotId, 200);
    const q = asText(input.query).toLowerCase();
    const tokens = q
      .split(/[\s,，。；;、/|]+/)
      .map((t) => t.trim())
      .filter((t) => t.length >= 2);
    const topicFilter = asText(input.topicKey) ? normalizeAnchorTopicKey(input.topicKey!) : '';
    const taskFilter = asText(input.taskId);
    const dateFilter = asText(input.localDate);

    const scored: Array<{ item: WorldlineAnchor; score: number }> = [];
    for (const item of all) {
      if (topicFilter && item.topicKey !== topicFilter) continue;
      if (taskFilter && item.taskId !== taskFilter) continue;
      if (dateFilter && item.localDate !== dateFilter) continue;

      let score = item.status === 'unspent' ? 10 : 0;
      const haystack = `${item.topicKey} ${item.statement} ${item.rationale} ${item.localDate}`.toLowerCase();
      if (q) {
        if (haystack.includes(q)) score += 20;
        let matchedTokens = 0;
        for (const tok of tokens) {
          if (haystack.includes(tok)) {
            score += 6;
            matchedTokens += 1;
          }
        }
        if (tokens.length > 0 && matchedTokens === 0 && !haystack.includes(q)) {
          continue;
        }
      }
      scored.push({ item, score });
    }

    scored.sort((a, b) => b.score - a.score || b.item.occurredAtMs - a.item.occurredAtMs);
    const limit = Math.max(1, Math.min(30, Math.trunc(input.limit ?? 8)));
    return scored.slice(0, limit).map((entry) => entry.item);
  }

  /**
   * Record one objective delivery/ruling outcome into the Earned Trust Ledger
   * and automatically mint/supersede the domain's `'trust'` UTXO anchor whenever
   * the earned tier changes.
   */
  recordTrustOutcome(input: {
    metabotId: number;
    domain: EarnedTrustDomain;
    outcome: EarnedTrustOutcome;
    taskId?: string | null;
    decisionId?: string | null;
    deliveryId?: string | null;
    note?: string;
    occurredAtMs?: number;
  }): {
    record: EarnedTrustOutcomeRecord;
    summary: EarnedTrustDomainSummary;
    trustAnchorMinted: WorldlineAnchor | null;
  } {
    const metabotId = Math.trunc(input.metabotId);
    const domain: EarnedTrustDomain = VALID_DOMAINS.has(input.domain) ? input.domain : 'daily_ops';
    const priorSummary = this.getDomainTrustSummary(metabotId, domain);
    const occurredAtMs =
      typeof input.occurredAtMs === 'number' && Number.isFinite(input.occurredAtMs)
        ? Math.trunc(input.occurredAtMs)
        : this.now();
    const id = `trl_${uuidv4()}`;
    const note = asText(input.note ?? '').slice(0, 300);

    this.db.run(
      `INSERT INTO metabot_trust_ledger (
        id, metabot_id, domain, outcome, task_id, decision_id, delivery_id, note, occurred_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        metabotId,
        domain,
        input.outcome,
        asNullableText(input.taskId),
        asNullableText(input.decisionId),
        asNullableText(input.deliveryId),
        note,
        occurredAtMs,
      ],
    );
    this.saveDb();

    const summary = this.getDomainTrustSummary(metabotId, domain);
    let trustAnchorMinted: WorldlineAnchor | null = null;
    const topicKey = `trust:${domain}`;
    const hasLiveTrustAnchor = this.queryAll(
      `SELECT id FROM metabot_worldline_anchors
        WHERE metabot_id = ? AND kind = 'trust' AND topic_key = ? AND status = 'unspent' LIMIT 1`,
      [metabotId, topicKey],
    ).length > 0;

    if (!hasLiveTrustAnchor || summary.tier !== priorSummary.tier) {
      const refs: WorldlineEvidenceRef[] = [];
      if (input.decisionId) refs.push({ kind: 'decision', id: input.decisionId });
      if (input.deliveryId) refs.push({ kind: 'delivery', id: input.deliveryId });
      if (input.taskId) refs.push({ kind: 'task', id: input.taskId });
      trustAnchorMinted = this.mintAnchor({
        metabotId,
        kind: 'trust',
        topicKey,
        statement: `Domain "${domain}" earned trust tier: ${summary.tier} (${summary.acceptedCount} clean accepts, ${summary.reworkedCount} reworks, ${summary.rejectedCount} rejections, streak=${summary.consecutiveCleanAccepts}).`,
        rationale: summary.guidance,
        taskId: input.taskId ?? null,
        occurredAtMs,
        evidenceRefs: refs,
      }).anchor;
    }

    return {
      record: {
        id,
        metabotId,
        domain,
        outcome: input.outcome,
        taskId: asNullableText(input.taskId),
        decisionId: asNullableText(input.decisionId),
        deliveryId: asNullableText(input.deliveryId),
        note,
        occurredAtMs,
      },
      summary,
      trustAnchorMinted,
    };
  }

  getDomainTrustSummary(metabotId: number, domain: EarnedTrustDomain): EarnedTrustDomainSummary {
    const rows = this.queryAll(
      `SELECT outcome, occurred_at_ms
         FROM metabot_trust_ledger
        WHERE metabot_id = ? AND domain = ?
        ORDER BY occurred_at_ms ASC, ROWID ASC`,
      [Math.trunc(metabotId), domain],
    );
    const typed = rows.map((r) => ({
      outcome: String(r.outcome ?? 'cancelled') as EarnedTrustOutcome,
      occurredAtMs: Number(r.occurred_at_ms ?? 0),
    }));
    const computed = computeEarnedTrustTier(domain, typed);
    const last = typed.length > 0 ? typed[typed.length - 1] : null;
    return {
      domain,
      tier: computed.tier,
      lockedExplicitGate: HARD_LOCKED_EXPLICIT_DOMAINS.has(domain),
      totalOutcomes: typed.length,
      acceptedCount: computed.acceptedCount,
      reworkedCount: computed.reworkedCount,
      rejectedCount: computed.rejectedCount,
      consecutiveCleanAccepts: computed.consecutiveCleanAccepts,
      lastOutcome: last?.outcome ?? null,
      lastOutcomeAtMs: last?.occurredAtMs ?? null,
      guidance: tierGuidance(domain, computed.tier),
    };
  }

  getAllTrustSummaries(metabotId: number): EarnedTrustDomainSummary[] {
    const domains: EarnedTrustDomain[] = [
      'code_and_tests',
      'research_and_docs',
      'studio_reporting',
      'daily_ops',
      'external_comms',
      'onchain_and_funds',
    ];
    return domains.map((d) => this.getDomainTrustSummary(metabotId, d));
  }
}

export function formatWorldlineAnchorsPromptBlock(params: {
  metabotId: number;
  unspentAnchors: WorldlineAnchor[];
  trustSummaries: EarnedTrustDomainSummary[];
  focusedTaskId?: string | null;
  maxAnchors?: number;
}): string {
  const maxAnchors = Math.max(1, Math.min(16, params.maxAnchors ?? 10));
  const focusedTaskId = asNullableText(params.focusedTaskId);
  const nonTrustAnchors = params.unspentAnchors.filter((a) => a.kind !== 'trust');
  const activeTrustSummaries = params.trustSummaries.filter(
    (s) => s.totalOutcomes > 0 || s.lockedExplicitGate,
  );

  if (nonTrustAnchors.length === 0 && activeTrustSummaries.length <= 1) {
    return '';
  }

  const prioritized = [...nonTrustAnchors].sort((a, b) => {
    const aFocus = focusedTaskId && a.taskId === focusedTaskId ? 1 : 0;
    const bFocus = focusedTaskId && b.taskId === focusedTaskId ? 1 : 0;
    if (aFocus !== bFocus) return bFocus - aFocus;
    const kindOrder: Record<WorldlineAnchorKind, number> = {
      identity: 0,
      understanding: 1,
      work: 2,
      trust: 3,
    };
    if (kindOrder[a.kind] !== kindOrder[b.kind]) return kindOrder[a.kind] - kindOrder[b.kind];
    return b.occurredAtMs - a.occurredAtMs;
  });

  const shown = prioritized.slice(0, maxAnchors);
  const lines: string[] = [
    `<metabot_worldline_anchors unspent="${nonTrustAnchors.length}" shown="${shown.length}">`,
    'Active Unspent UTXO Worldline Anchors (current living consensus; older superseded anchors are spent and archived):',
  ];

  for (const anchor of shown) {
    const pinTag = anchor.pinId ? ` pin://${anchor.pinId}` : '';
    const taskTag = anchor.taskId ? ` task=${anchor.taskId}` : '';
    const supTag = anchor.supersedesAnchorId ? ' [superseded prior]' : '';
    lines.push(
      `- [${anchor.localDate} | ${anchor.kind}:${anchor.topicKey}${taskTag}${pinTag}]${supTag} ${anchor.statement}`,
    );
  }

  if (activeTrustSummaries.length > 0) {
    lines.push('Earned Trust Posture (factual delivery history; irreversible/funds actions stay hard-locked):');
    for (const s of activeTrustSummaries) {
      const stats = s.totalOutcomes > 0
        ? ` (clean=${s.acceptedCount}, rework=${s.reworkedCount}, reject=${s.rejectedCount}, streak=${s.consecutiveCleanAccepts})`
        : '';
      lines.push(`- ${s.domain}: ${s.tier}${stats} — ${s.guidance}`);
    }
  }

  lines.push(
    'Worldline Rules: honor unspent anchors naturally without forcing the owner to repeat background; use `worldline_anchor_mint` when a durable new preference/consensus replaces an old one, and `worldline_anchor_recall` to trace older spent lineage on demand.',
    '</metabot_worldline_anchors>',
  );
  return lines.join('\n');
}
