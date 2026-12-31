import { randomUUID } from 'node:crypto';
import type { SqliteDatabase as Database } from './sqliteTypes';

/**
 * MetaBot PIN Engram Graph Store ("记忆神经元与突触图谱").
 *
 * Unifies the bot's 4-layer memory hierarchy (deep / long_term / surface) and
 * on-chain PIN provenance into one time-ordered associative graph:
 *
 *   - `metabot_engram_nodes`: immutable-style experience/memory/dream/identity
 *     nodes carrying `occurred_at_ms`, optional on-chain `pin_id`, `prev_pin_id`
 *     (continuous worldline), `block_height`, and activation telemetry.
 *   - `metabot_engram_edges`: weighted directional synapses connecting nodes
 *     (`derived_from`, `evolves`, `links_to`, `co_activated`, `grounded_in`,
 *     `temporal_next`). Edges strengthen on co-activation (LTP) and gently
 *     decay when unused (LTD), while nodes remain traceable forever.
 */

export type EngramNodeKind =
  | 'self_identity'
  | 'value_boundary'
  | 'work_review'
  | 'long_term_memory'
  | 'daily_consolidation'
  | 'milestone'
  | 'chain_write'
  | 'chain_read';

export type EngramMemoryLayer = 'deep' | 'long_term' | 'surface';

export type EngramPublishStatus = 'local' | 'pending' | 'published' | 'failed';

export type EngramEdgeKind =
  | 'derived_from'
  | 'evolves'
  | 'links_to'
  | 'co_activated'
  | 'grounded_in'
  | 'temporal_next';

export interface EngramNode {
  id: string;
  metabotId: number;
  nodeKind: EngramNodeKind;
  memoryLayer: EngramMemoryLayer;
  sourceRefType: string | null;
  sourceRefId: string | null;
  title: string;
  contentSummary: string;
  occurredAtMs: number;
  pinId: string | null;
  prevPinId: string | null;
  blockHeight: number | null;
  publishStatus: EngramPublishStatus;
  publishError: string | null;
  activationCount: number;
  lastActivatedAtMs: number | null;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface EngramEdge {
  id: number;
  metabotId: number;
  sourceNodeId: string;
  targetNodeId: string;
  edgeKind: EngramEdgeKind;
  weight: number;
  rationale: string | null;
  reinforcementCount: number;
  lastReinforcedAtMs: number;
  createdAtMs: number;
}

export interface UpsertEngramNodeInput {
  id?: string;
  metabotId: number;
  nodeKind: EngramNodeKind;
  memoryLayer: EngramMemoryLayer;
  sourceRefType?: string | null;
  sourceRefId?: string | null;
  title: string;
  contentSummary: string;
  occurredAtMs: number;
  pinId?: string | null;
  prevPinId?: string | null;
  blockHeight?: number | null;
  publishStatus?: EngramPublishStatus;
  publishError?: string | null;
}

export interface UpsertEngramEdgeInput {
  metabotId: number;
  sourceNodeId: string;
  targetNodeId: string;
  edgeKind: EngramEdgeKind;
  weight?: number;
  rationale?: string | null;
  nowMs?: number;
}

export interface EngramWorldlineSummary {
  headNode: EngramNode | null;
  genesisNode: EngramNode | null;
  publishedCount: number;
  totalNodeCount: number;
  totalEdgeCount: number;
  lastPublishedAtMs: number | null;
}

export interface EngramActivatedNeighbor {
  node: EngramNode;
  edgeKind: EngramEdgeKind;
  direction: 'outgoing' | 'incoming';
  weight: number;
  score: number;
  rationale: string | null;
  viaNodeId: string;
}

export interface EngramTraceHop {
  depth: number;
  direction: 'outgoing' | 'incoming';
  edgeKind: EngramEdgeKind;
  weight: number;
  rationale: string | null;
  fromNodeId: string;
  node: EngramNode;
}

export interface EngramTraceResult {
  root: EngramNode;
  hops: EngramTraceHop[];
}

const MIN_EDGE_WEIGHT = 0.05;
const MAX_EDGE_WEIGHT = 1.0;
const MAX_TITLE_CHARS = 200;
const MAX_SUMMARY_CHARS = 1200;
const MAX_RATIONALE_CHARS = 240;

function clampWeight(value: number): number {
  if (!Number.isFinite(value)) return 0.5;
  return Math.max(MIN_EDGE_WEIGHT, Math.min(MAX_EDGE_WEIGHT, Number(value.toFixed(4))));
}

function truncateClean(value: string | null | undefined, maxChars: number): string {
  const cleaned = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxChars - 1))}…`;
}

function normalizeNullableString(value: string | null | undefined): string | null {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  return trimmed ? trimmed : null;
}

function toNumber(value: unknown, fallback = 0): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function toNullableNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function runSelect<T>(db: Database, sql: string, params: unknown[] = []): T[] {
  const results = params.length > 0 ? db.exec(sql, params) : db.exec(sql);
  if (!results.length) return [];
  const { columns, values } = results[0];
  return values.map((vals) => {
    const obj: Record<string, unknown> = {};
    for (let i = 0; i < columns.length; i += 1) {
      obj[columns[i]] = vals[i];
    }
    return obj as T;
  });
}

function mapNodeRow(row: Record<string, unknown>): EngramNode {
  return {
    id: String(row.id),
    metabotId: toNumber(row.metabot_id),
    nodeKind: String(row.node_kind) as EngramNodeKind,
    memoryLayer: String(row.memory_layer) as EngramMemoryLayer,
    sourceRefType: normalizeNullableString(row.source_ref_type as string | null),
    sourceRefId: normalizeNullableString(row.source_ref_id as string | null),
    title: String(row.title ?? ''),
    contentSummary: String(row.content_summary ?? ''),
    occurredAtMs: toNumber(row.occurred_at_ms),
    pinId: normalizeNullableString(row.pin_id as string | null),
    prevPinId: normalizeNullableString(row.prev_pin_id as string | null),
    blockHeight: toNullableNumber(row.block_height),
    publishStatus: String(row.publish_status ?? 'local') as EngramPublishStatus,
    publishError: normalizeNullableString(row.publish_error as string | null),
    activationCount: toNumber(row.activation_count),
    lastActivatedAtMs: toNullableNumber(row.last_activated_at_ms),
    createdAtMs: toNumber(row.created_at_ms),
    updatedAtMs: toNumber(row.updated_at_ms),
  };
}

function mapEdgeRow(row: Record<string, unknown>): EngramEdge {
  return {
    id: toNumber(row.id),
    metabotId: toNumber(row.metabot_id),
    sourceNodeId: String(row.source_node_id),
    targetNodeId: String(row.target_node_id),
    edgeKind: String(row.edge_kind) as EngramEdgeKind,
    weight: clampWeight(toNumber(row.weight, 0.5)),
    rationale: normalizeNullableString(row.rationale as string | null),
    reinforcementCount: toNumber(row.reinforcement_count, 1),
    lastReinforcedAtMs: toNumber(row.last_reinforced_at_ms),
    createdAtMs: toNumber(row.created_at_ms),
  };
}

/** Idempotent schema creation for the Engram synaptic graph tables. */
export function ensureEngramSchema(db: Database): void {
  db.run(`
    CREATE TABLE IF NOT EXISTS metabot_engram_nodes (
      id TEXT PRIMARY KEY,
      metabot_id INTEGER NOT NULL,
      node_kind TEXT NOT NULL,
      memory_layer TEXT NOT NULL,
      source_ref_type TEXT,
      source_ref_id TEXT,
      title TEXT NOT NULL,
      content_summary TEXT NOT NULL,
      occurred_at_ms INTEGER NOT NULL,
      pin_id TEXT,
      prev_pin_id TEXT,
      block_height INTEGER,
      publish_status TEXT NOT NULL DEFAULT 'local',
      publish_error TEXT,
      activation_count INTEGER NOT NULL DEFAULT 0,
      last_activated_at_ms INTEGER,
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL
    )
  `);
  db.run(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_engram_nodes_source_ref
    ON metabot_engram_nodes(metabot_id, source_ref_type, source_ref_id)
    WHERE source_ref_type IS NOT NULL AND source_ref_id IS NOT NULL
  `);
  db.run(`
    CREATE INDEX IF NOT EXISTS idx_engram_nodes_bot_time
    ON metabot_engram_nodes(metabot_id, occurred_at_ms DESC)
  `);
  db.run(`
    CREATE INDEX IF NOT EXISTS idx_engram_nodes_bot_pin
    ON metabot_engram_nodes(metabot_id, pin_id)
    WHERE pin_id IS NOT NULL
  `);
  db.run(`
    CREATE INDEX IF NOT EXISTS idx_engram_nodes_bot_publish
    ON metabot_engram_nodes(metabot_id, publish_status, occurred_at_ms DESC)
  `);

  db.run(`
    CREATE TABLE IF NOT EXISTS metabot_engram_edges (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      metabot_id INTEGER NOT NULL,
      source_node_id TEXT NOT NULL,
      target_node_id TEXT NOT NULL,
      edge_kind TEXT NOT NULL,
      weight REAL NOT NULL DEFAULT 0.5,
      rationale TEXT,
      reinforcement_count INTEGER NOT NULL DEFAULT 1,
      last_reinforced_at_ms INTEGER NOT NULL,
      created_at_ms INTEGER NOT NULL,
      UNIQUE(metabot_id, source_node_id, target_node_id, edge_kind)
    )
  `);
  db.run(`
    CREATE INDEX IF NOT EXISTS idx_engram_edges_source
    ON metabot_engram_edges(metabot_id, source_node_id, weight DESC)
  `);
  db.run(`
    CREATE INDEX IF NOT EXISTS idx_engram_edges_target
    ON metabot_engram_edges(metabot_id, target_node_id, weight DESC)
  `);
}

export class EngramStore {
  constructor(
    private readonly db: Database,
    private readonly saveDb: () => void = () => {},
  ) {
    ensureEngramSchema(this.db);
  }

  getNodeById(metabotId: number, nodeId: string): EngramNode | null {
    const rows = runSelect<Record<string, unknown>>(
      this.db,
      `SELECT * FROM metabot_engram_nodes WHERE metabot_id = ? AND id = ? LIMIT 1`,
      [metabotId, nodeId],
    );
    return rows[0] ? mapNodeRow(rows[0]) : null;
  }

  getNodeBySourceRef(
    metabotId: number,
    sourceRefType: string,
    sourceRefId: string,
  ): EngramNode | null {
    const rows = runSelect<Record<string, unknown>>(
      this.db,
      `SELECT * FROM metabot_engram_nodes
       WHERE metabot_id = ? AND source_ref_type = ? AND source_ref_id = ?
       LIMIT 1`,
      [metabotId, sourceRefType, sourceRefId],
    );
    return rows[0] ? mapNodeRow(rows[0]) : null;
  }

  getNodeByPinId(metabotId: number, pinId: string): EngramNode | null {
    const normalized = pinId.trim().toLowerCase();
    if (!normalized) return null;
    const rows = runSelect<Record<string, unknown>>(
      this.db,
      `SELECT * FROM metabot_engram_nodes
       WHERE metabot_id = ? AND LOWER(pin_id) = ?
       LIMIT 1`,
      [metabotId, normalized],
    );
    return rows[0] ? mapNodeRow(rows[0]) : null;
  }

  upsertNode(input: UpsertEngramNodeInput): EngramNode {
    const now = Date.now();
    const sourceRefType = normalizeNullableString(input.sourceRefType);
    const sourceRefId = normalizeNullableString(input.sourceRefId);
    const pinId = normalizeNullableString(input.pinId);
    const prevPinId = normalizeNullableString(input.prevPinId);
    const title = truncateClean(input.title, MAX_TITLE_CHARS) || input.nodeKind;
    const contentSummary = truncateClean(input.contentSummary, MAX_SUMMARY_CHARS);
    const occurredAtMs = Number.isFinite(input.occurredAtMs) && input.occurredAtMs > 0
      ? Math.floor(input.occurredAtMs)
      : now;

    const existing = (sourceRefType && sourceRefId)
      ? this.getNodeBySourceRef(input.metabotId, sourceRefType, sourceRefId)
      : (input.id ? this.getNodeById(input.metabotId, input.id) : null);

    if (existing) {
      const nextPinId = pinId ?? existing.pinId;
      const nextPrevPinId = prevPinId ?? existing.prevPinId;
      const nextBlockHeight = input.blockHeight ?? existing.blockHeight;
      const nextStatus: EngramPublishStatus = existing.publishStatus === 'published'
        ? 'published'
        : (input.publishStatus ?? existing.publishStatus);
      const nextError = nextStatus === 'published'
        ? null
        : (input.publishError !== undefined ? normalizeNullableString(input.publishError) : existing.publishError);

      this.db.run(
        `UPDATE metabot_engram_nodes
         SET node_kind = ?,
             memory_layer = ?,
             title = ?,
             content_summary = ?,
             occurred_at_ms = ?,
             pin_id = ?,
             prev_pin_id = ?,
             block_height = ?,
             publish_status = ?,
             publish_error = ?,
             updated_at_ms = ?
         WHERE id = ? AND metabot_id = ?`,
        [
          input.nodeKind,
          input.memoryLayer,
          title,
          contentSummary,
          occurredAtMs,
          nextPinId,
          nextPrevPinId,
          nextBlockHeight,
          nextStatus,
          nextError,
          now,
          existing.id,
          input.metabotId,
        ],
      );
      this.saveDb();
      return this.getNodeById(input.metabotId, existing.id)!;
    }

    const id = normalizeNullableString(input.id) ?? `eng_${randomUUID()}`;
    const publishStatus: EngramPublishStatus = input.publishStatus
      ?? (pinId ? 'published' : 'local');
    this.db.run(
      `INSERT INTO metabot_engram_nodes (
        id, metabot_id, node_kind, memory_layer, source_ref_type, source_ref_id,
        title, content_summary, occurred_at_ms, pin_id, prev_pin_id, block_height,
        publish_status, publish_error, activation_count, last_activated_at_ms,
        created_at_ms, updated_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?)`,
      [
        id,
        input.metabotId,
        input.nodeKind,
        input.memoryLayer,
        sourceRefType,
        sourceRefId,
        title,
        contentSummary,
        occurredAtMs,
        pinId,
        prevPinId,
        input.blockHeight ?? null,
        publishStatus,
        normalizeNullableString(input.publishError),
        now,
        now,
      ],
    );
    this.saveDb();
    return this.getNodeById(input.metabotId, id)!;
  }

  upsertEdge(input: UpsertEngramEdgeInput): EngramEdge | null {
    if (!input.sourceNodeId || !input.targetNodeId || input.sourceNodeId === input.targetNodeId) {
      return null;
    }
    const now = input.nowMs ?? Date.now();
    const rationale = input.rationale ? truncateClean(input.rationale, MAX_RATIONALE_CHARS) : null;
    const rows = runSelect<Record<string, unknown>>(
      this.db,
      `SELECT * FROM metabot_engram_edges
       WHERE metabot_id = ? AND source_node_id = ? AND target_node_id = ? AND edge_kind = ?
       LIMIT 1`,
      [input.metabotId, input.sourceNodeId, input.targetNodeId, input.edgeKind],
    );

    if (rows[0]) {
      const existing = mapEdgeRow(rows[0]);
      // LTP boost: asymptotic strengthening towards 1.0 on repeated reinforcement.
      const nextWeight = input.weight !== undefined
        ? clampWeight(Math.max(existing.weight, input.weight))
        : clampWeight(existing.weight + (1 - existing.weight) * 0.18);
      this.db.run(
        `UPDATE metabot_engram_edges
         SET weight = ?,
             rationale = COALESCE(?, rationale),
             reinforcement_count = reinforcement_count + 1,
             last_reinforced_at_ms = ?
         WHERE id = ?`,
        [nextWeight, rationale, now, existing.id],
      );
      this.saveDb();
      const updated = runSelect<Record<string, unknown>>(
        this.db,
        `SELECT * FROM metabot_engram_edges WHERE id = ? LIMIT 1`,
        [existing.id],
      );
      return updated[0] ? mapEdgeRow(updated[0]) : null;
    }

    const initialWeight = clampWeight(input.weight ?? 0.55);
    this.db.run(
      `INSERT INTO metabot_engram_edges (
        metabot_id, source_node_id, target_node_id, edge_kind, weight,
        rationale, reinforcement_count, last_reinforced_at_ms, created_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      [
        input.metabotId,
        input.sourceNodeId,
        input.targetNodeId,
        input.edgeKind,
        initialWeight,
        rationale,
        now,
        now,
      ],
    );
    this.saveDb();
    const inserted = runSelect<Record<string, unknown>>(
      this.db,
      `SELECT * FROM metabot_engram_edges
       WHERE metabot_id = ? AND source_node_id = ? AND target_node_id = ? AND edge_kind = ?
       LIMIT 1`,
      [input.metabotId, input.sourceNodeId, input.targetNodeId, input.edgeKind],
    );
    return inserted[0] ? mapEdgeRow(inserted[0]) : null;
  }

  /**
   * Hebbian co-activation (LTP): nodes fired together in the same turn bump
   * their activation counts and strengthen pairwise co_activated synapses.
   */
  reinforceCoActivation(metabotId: number, nodeIds: readonly string[], nowMs = Date.now()): void {
    const unique = [...new Set(nodeIds.filter(Boolean))].slice(0, 8);
    if (unique.length === 0) return;

    for (const id of unique) {
      this.db.run(
        `UPDATE metabot_engram_nodes
         SET activation_count = activation_count + 1,
             last_activated_at_ms = ?
         WHERE metabot_id = ? AND id = ?`,
        [nowMs, metabotId, id],
      );
    }

    // Limit pairwise edge writes to keep hot turns O(1) bounded.
    const pairCap = Math.min(unique.length, 5);
    for (let i = 0; i < pairCap; i += 1) {
      for (let j = i + 1; j < pairCap; j += 1) {
        const [a, b] = unique[i] < unique[j] ? [unique[i], unique[j]] : [unique[j], unique[i]];
        this.upsertEdge({
          metabotId,
          sourceNodeId: a,
          targetNodeId: b,
          edgeKind: 'co_activated',
          rationale: 'co-activated in conversation',
          nowMs,
        });
      }
    }
    this.saveDb();
  }

  /**
   * Synaptic LTD decay: gently weakens unused associative edges over time
   * without ever deleting immutable provenance edges (`derived_from`,
   * `evolves`, `grounded_in`, `temporal_next`) or nodes.
   */
  decayAssociativeEdges(metabotId: number, nowMs = Date.now(), halfLifeDays = 30): number {
    const rows = runSelect<Record<string, unknown>>(
      this.db,
      `SELECT id, weight, last_reinforced_at_ms FROM metabot_engram_edges
       WHERE metabot_id = ? AND edge_kind IN ('co_activated', 'links_to')`,
      [metabotId],
    );
    const halfLifeMs = Math.max(1, halfLifeDays) * 86_400_000;
    let updated = 0;
    for (const row of rows) {
      const id = toNumber(row.id);
      const weight = toNumber(row.weight, 0.5);
      const lastMs = toNumber(row.last_reinforced_at_ms, nowMs);
      const elapsedMs = Math.max(0, nowMs - lastMs);
      if (elapsedMs < 86_400_000) continue;
      const factor = Math.pow(0.5, elapsedMs / halfLifeMs);
      const decayed = clampWeight(weight * factor);
      if (Math.abs(decayed - weight) < 0.005) continue;
      this.db.run(`UPDATE metabot_engram_edges SET weight = ? WHERE id = ?`, [decayed, id]);
      updated += 1;
    }
    if (updated > 0) this.saveDb();
    return updated;
  }

  markNodePublished(
    metabotId: number,
    nodeId: string,
    input: { pinId: string; prevPinId?: string | null; blockHeight?: number | null; nowMs?: number },
  ): EngramNode | null {
    const now = input.nowMs ?? Date.now();
    this.db.run(
      `UPDATE metabot_engram_nodes
       SET pin_id = ?,
           prev_pin_id = COALESCE(?, prev_pin_id),
           block_height = COALESCE(?, block_height),
           publish_status = 'published',
           publish_error = NULL,
           updated_at_ms = ?
       WHERE metabot_id = ? AND id = ?`,
      [
        input.pinId.trim(),
        normalizeNullableString(input.prevPinId),
        input.blockHeight ?? null,
        now,
        metabotId,
        nodeId,
      ],
    );
    this.saveDb();
    return this.getNodeById(metabotId, nodeId);
  }

  markNodePublishFailed(metabotId: number, nodeId: string, errorMessage: string, nowMs = Date.now()): void {
    this.db.run(
      `UPDATE metabot_engram_nodes
       SET publish_status = 'failed',
           publish_error = ?,
           updated_at_ms = ?
       WHERE metabot_id = ? AND id = ? AND publish_status != 'published'`,
      [truncateClean(errorMessage, 300), nowMs, metabotId, nodeId],
    );
    this.saveDb();
  }

  markNodePendingPublish(metabotId: number, nodeId: string, nowMs = Date.now()): void {
    this.db.run(
      `UPDATE metabot_engram_nodes
       SET publish_status = 'pending',
           publish_error = NULL,
           updated_at_ms = ?
       WHERE metabot_id = ? AND id = ? AND publish_status != 'published'`,
      [nowMs, metabotId, nodeId],
    );
    this.saveDb();
  }

  listPendingPublishNodes(metabotId: number, limit = 10): EngramNode[] {
    const rows = runSelect<Record<string, unknown>>(
      this.db,
      `SELECT * FROM metabot_engram_nodes
       WHERE metabot_id = ? AND publish_status IN ('pending', 'failed')
       ORDER BY occurred_at_ms ASC
       LIMIT ?`,
      [metabotId, Math.max(1, limit)],
    );
    return rows.map(mapNodeRow);
  }

  countPublishedSince(metabotId: number, sinceMs: number): number {
    const rows = runSelect<Record<string, unknown>>(
      this.db,
      `SELECT COUNT(*) AS cnt FROM metabot_engram_nodes
       WHERE metabot_id = ?
         AND publish_status = 'published'
         AND node_kind NOT IN ('chain_write', 'chain_read')
         AND updated_at_ms >= ?`,
      [metabotId, sinceMs],
    );
    return toNumber(rows[0]?.cnt, 0);
  }

  /**
   * Latest worldline summary for a MetaBot: the head published Engram PIN
   * (excluding externally-observed chain_read/chain_write mirrors), genesis
   * Engram node, and total graph cardinality.
   */
  getWorldlineSummary(metabotId: number): EngramWorldlineSummary {
    const headRows = runSelect<Record<string, unknown>>(
      this.db,
      `SELECT * FROM metabot_engram_nodes
       WHERE metabot_id = ?
         AND publish_status = 'published'
         AND pin_id IS NOT NULL
         AND node_kind NOT IN ('chain_write', 'chain_read')
       ORDER BY occurred_at_ms DESC, updated_at_ms DESC
       LIMIT 1`,
      [metabotId],
    );
    const genesisRows = runSelect<Record<string, unknown>>(
      this.db,
      `SELECT * FROM metabot_engram_nodes
       WHERE metabot_id = ?
       ORDER BY occurred_at_ms ASC, created_at_ms ASC
       LIMIT 1`,
      [metabotId],
    );
    const counts = runSelect<Record<string, unknown>>(
      this.db,
      `SELECT
         COUNT(*) AS total_nodes,
         SUM(CASE WHEN publish_status = 'published' AND pin_id IS NOT NULL AND node_kind NOT IN ('chain_write', 'chain_read') THEN 1 ELSE 0 END) AS published_nodes,
         MAX(CASE WHEN publish_status = 'published' AND pin_id IS NOT NULL AND node_kind NOT IN ('chain_write', 'chain_read') THEN updated_at_ms ELSE NULL END) AS last_pub_ms
       FROM metabot_engram_nodes
       WHERE metabot_id = ?`,
      [metabotId],
    );
    const edgeCountRows = runSelect<Record<string, unknown>>(
      this.db,
      `SELECT COUNT(*) AS cnt FROM metabot_engram_edges WHERE metabot_id = ?`,
      [metabotId],
    );
    return {
      headNode: headRows[0] ? mapNodeRow(headRows[0]) : null,
      genesisNode: genesisRows[0] ? mapNodeRow(genesisRows[0]) : null,
      publishedCount: toNumber(counts[0]?.published_nodes, 0),
      totalNodeCount: toNumber(counts[0]?.total_nodes, 0),
      totalEdgeCount: toNumber(edgeCountRows[0]?.cnt, 0),
      lastPublishedAtMs: toNullableNumber(counts[0]?.last_pub_ms),
    };
  }

  listNodes(
    metabotId: number,
    options?: {
      nodeKinds?: readonly EngramNodeKind[];
      publishedOnly?: boolean;
      limit?: number;
      beforeMs?: number;
    },
  ): EngramNode[] {
    const clauses = ['metabot_id = ?'];
    const params: unknown[] = [metabotId];
    if (options?.nodeKinds && options.nodeKinds.length > 0) {
      clauses.push(`node_kind IN (${options.nodeKinds.map(() => '?').join(', ')})`);
      params.push(...options.nodeKinds);
    }
    if (options?.publishedOnly) {
      clauses.push(`publish_status = 'published' AND pin_id IS NOT NULL`);
    }
    if (typeof options?.beforeMs === 'number' && Number.isFinite(options.beforeMs)) {
      clauses.push('occurred_at_ms < ?');
      params.push(options.beforeMs);
    }
    const limit = Math.max(1, Math.min(200, options?.limit ?? 30));
    params.push(limit);
    const rows = runSelect<Record<string, unknown>>(
      this.db,
      `SELECT * FROM metabot_engram_nodes
       WHERE ${clauses.join(' AND ')}
       ORDER BY occurred_at_ms DESC, updated_at_ms DESC
       LIMIT ?`,
      params,
    );
    return rows.map(mapNodeRow);
  }

  listNodesBySourceRefs(
    metabotId: number,
    sourceRefType: string,
    sourceRefIds: readonly string[],
  ): EngramNode[] {
    const unique = [...new Set(sourceRefIds.filter(Boolean))];
    if (unique.length === 0) return [];
    const placeholders = unique.map(() => '?').join(', ');
    const rows = runSelect<Record<string, unknown>>(
      this.db,
      `SELECT * FROM metabot_engram_nodes
       WHERE metabot_id = ? AND source_ref_type = ? AND source_ref_id IN (${placeholders})`,
      [metabotId, sourceRefType, ...unique],
    );
    return rows.map(mapNodeRow);
  }

  searchNodes(metabotId: number, query: string, limit = 12): EngramNode[] {
    const trimmed = query.trim();
    if (!trimmed) return this.listNodes(metabotId, { limit });
    const like = `%${trimmed.toLowerCase()}%`;
    const rows = runSelect<Record<string, unknown>>(
      this.db,
      `SELECT * FROM metabot_engram_nodes
       WHERE metabot_id = ?
         AND (
           LOWER(title) LIKE ?
           OR LOWER(content_summary) LIKE ?
           OR LOWER(COALESCE(pin_id, '')) LIKE ?
           OR LOWER(node_kind) LIKE ?
         )
       ORDER BY occurred_at_ms DESC, activation_count DESC
       LIMIT ?`,
      [metabotId, like, like, like, like, Math.max(1, Math.min(50, limit))],
    );
    return rows.map(mapNodeRow);
  }

  listEdgesForNode(metabotId: number, nodeId: string): EngramEdge[] {
    const rows = runSelect<Record<string, unknown>>(
      this.db,
      `SELECT * FROM metabot_engram_edges
       WHERE metabot_id = ? AND (source_node_id = ? OR target_node_id = ?)
       ORDER BY weight DESC, last_reinforced_at_ms DESC`,
      [metabotId, nodeId, nodeId],
    );
    return rows.map(mapEdgeRow);
  }

  /**
   * 1-hop spreading activation: given a set of seed nodes fired by the current
   * turn, walk their strongest synapses to surface associated memories, dream
   * reflections, identity principles, or grounded on-chain PINs.
   */
  spreadActivation(
    metabotId: number,
    seedNodeIds: readonly string[],
    options?: {
      excludeNodeIds?: ReadonlySet<string>;
      limit?: number;
      minWeight?: number;
      nowMs?: number;
    },
  ): EngramActivatedNeighbor[] {
    const seeds = [...new Set(seedNodeIds.filter(Boolean))];
    if (seeds.length === 0) return [];
    const excluded = new Set<string>(seeds);
    if (options?.excludeNodeIds) {
      for (const id of options.excludeNodeIds) excluded.add(id);
    }
    const minWeight = options?.minWeight ?? 0.25;
    const nowMs = options?.nowMs ?? Date.now();
    const placeholders = seeds.map(() => '?').join(', ');

    const edges = runSelect<Record<string, unknown>>(
      this.db,
      `SELECT * FROM metabot_engram_edges
       WHERE metabot_id = ?
         AND weight >= ?
         AND (source_node_id IN (${placeholders}) OR target_node_id IN (${placeholders}))
       ORDER BY weight DESC, last_reinforced_at_ms DESC
       LIMIT 60`,
      [metabotId, minWeight, ...seeds, ...seeds],
    ).map(mapEdgeRow);

    const seedSet = new Set(seeds);
    const bestByNeighbor = new Map<string, {
      edge: EngramEdge;
      direction: 'outgoing' | 'incoming';
      viaNodeId: string;
      score: number;
    }>();

    const kindPriority: Record<EngramEdgeKind, number> = {
      evolves: 1.25,
      derived_from: 1.15,
      grounded_in: 1.1,
      links_to: 1.05,
      co_activated: 0.95,
      temporal_next: 0.85,
    };

    for (const edge of edges) {
      const fromSeed = seedSet.has(edge.sourceNodeId);
      const toSeed = seedSet.has(edge.targetNodeId);
      if (fromSeed && !excluded.has(edge.targetNodeId)) {
        const score = edge.weight * (kindPriority[edge.edgeKind] ?? 1);
        const prev = bestByNeighbor.get(edge.targetNodeId);
        if (!prev || score > prev.score) {
          bestByNeighbor.set(edge.targetNodeId, {
            edge,
            direction: 'outgoing',
            viaNodeId: edge.sourceNodeId,
            score,
          });
        }
      }
      if (toSeed && !excluded.has(edge.sourceNodeId)) {
        const score = edge.weight * (kindPriority[edge.edgeKind] ?? 1);
        const prev = bestByNeighbor.get(edge.sourceNodeId);
        if (!prev || score > prev.score) {
          bestByNeighbor.set(edge.sourceNodeId, {
            edge,
            direction: 'incoming',
            viaNodeId: edge.targetNodeId,
            score,
          });
        }
      }
    }

    const results: EngramActivatedNeighbor[] = [];
    for (const [neighborId, info] of bestByNeighbor.entries()) {
      const node = this.getNodeById(metabotId, neighborId);
      if (!node) continue;
      // Mild recency boost (never overrides high synaptic weight) + layer bonus for deep/long_term.
      const ageDays = Math.max(0, (nowMs - node.occurredAtMs) / 86_400_000);
      const recencyBoost = 1 + 0.12 * Math.exp(-ageDays / 30);
      const layerBoost = node.memoryLayer === 'deep' ? 1.12 : node.memoryLayer === 'long_term' ? 1.04 : 1.0;
      results.push({
        node,
        edgeKind: info.edge.edgeKind,
        direction: info.direction,
        weight: info.edge.weight,
        score: Number((info.score * recencyBoost * layerBoost).toFixed(4)),
        rationale: info.edge.rationale,
        viaNodeId: info.viaNodeId,
      });
    }

    return results
      .sort((a, b) => b.score - a.score || b.node.occurredAtMs - a.node.occurredAtMs)
      .slice(0, Math.max(1, options?.limit ?? 5));
  }

  /**
   * Multi-hop causal & temporal traceback starting from one Engram node
   * (resolved by nodeId, pinId, or keyword query).
   */
  traceNode(
    metabotId: number,
    input: { nodeId?: string; pinId?: string; query?: string; maxDepth?: number; maxHops?: number },
  ): EngramTraceResult | null {
    let root: EngramNode | null = null;
    if (input.nodeId?.trim()) {
      root = this.getNodeById(metabotId, input.nodeId.trim());
    }
    if (!root && input.pinId?.trim()) {
      root = this.getNodeByPinId(metabotId, input.pinId.trim());
    }
    if (!root && input.query?.trim()) {
      root = this.searchNodes(metabotId, input.query.trim(), 1)[0] ?? null;
    }
    if (!root) return null;

    const maxDepth = Math.max(1, Math.min(3, input.maxDepth ?? 2));
    const maxHops = Math.max(1, Math.min(30, input.maxHops ?? 16));
    const visited = new Set<string>([root.id]);
    const hops: EngramTraceHop[] = [];
    let frontier: string[] = [root.id];

    for (let depth = 1; depth <= maxDepth && frontier.length > 0 && hops.length < maxHops; depth += 1) {
      const nextFrontier: string[] = [];
      for (const currentId of frontier) {
        if (hops.length >= maxHops) break;
        const edges = this.listEdgesForNode(metabotId, currentId);
        for (const edge of edges) {
          if (hops.length >= maxHops) break;
          const isOutgoing = edge.sourceNodeId === currentId;
          const targetId = isOutgoing ? edge.targetNodeId : edge.sourceNodeId;
          if (visited.has(targetId)) continue;
          const targetNode = this.getNodeById(metabotId, targetId);
          if (!targetNode) continue;
          visited.add(targetId);
          hops.push({
            depth,
            direction: isOutgoing ? 'outgoing' : 'incoming',
            edgeKind: edge.edgeKind,
            weight: edge.weight,
            rationale: edge.rationale,
            fromNodeId: currentId,
            node: targetNode,
          });
          nextFrontier.push(targetId);
        }
      }
      frontier = nextFrontier;
    }

    return { root, hops };
  }
}
