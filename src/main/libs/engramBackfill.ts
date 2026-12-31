/**
 * One-shot idempotent cold-start backfill for existing MetaBots.
 *
 * When a user upgrades an existing IDBots install that already holds
 * `user_memories`, `metabot_daily_summaries`, `metabot_chain_writes`, and
 * `metabot_chain_reads`, the Engram graph starts empty until the next nightly
 * dream. This strictly-local SQLite pass seeds the bot's initial synaptic graph
 * on boot (0 network calls, 0 chain broadcasts, skips any bot that already has
 * Engram nodes) so `engram_trace` and spreading activation work from Day 1.
 */

import type { SqliteDatabase as Database } from '../sqliteTypes';
import type { EngramMemoryLayer, EngramNode, EngramNodeKind, EngramStore } from '../engramStore';
import { extractChainRefs } from './chainEvidence';
import { stripLoneSurrogates } from './llmSafeText';

export interface EngramBackfillBotStats {
  metabotId: number;
  dailyNodes: number;
  memoryNodes: number;
  chainWriteNodes: number;
  chainReadNodes: number;
  edgesCreated: number;
}

const MAX_BACKFILL_DAYS = 90;
const MAX_BACKFILL_MEMORIES = 200;
const MAX_BACKFILL_CHAIN_WRITES = 100;
const MAX_BACKFILL_CHAIN_READS = 100;
const MAX_LINKS_PER_NODE = 3;

function queryRows(db: Database, sql: string, params: unknown[] = []): Array<Record<string, unknown>> {
  try {
    const res = params.length > 0 ? db.exec(sql, params) : db.exec(sql);
    if (!res.length) return [];
    const { columns, values } = res[0];
    return values.map((vals) => {
      const obj: Record<string, unknown> = {};
      for (let i = 0; i < columns.length; i += 1) obj[columns[i]] = vals[i];
      return obj;
    });
  } catch {
    return [];
  }
}

function tableExists(db: Database, tableName: string): boolean {
  const rows = queryRows(
    db,
    `SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name = ? LIMIT 1`,
    [tableName],
  );
  return rows.length > 0;
}

function toMs(value: unknown, fallback: number): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return n < 10_000_000_000 ? n * 1000 : Math.floor(n);
}

function tokenize(text: string): Set<string> {
  const tokens = new Set<string>();
  const lower = stripLoneSurrogates(text).toLowerCase();
  for (const m of lower.matchAll(/[a-z0-9_]{3,}/g)) tokens.add(m[0]);
  for (const run of lower.matchAll(/[\u4e00-\u9fff]+/g)) {
    const s = run[0];
    for (let i = 0; i + 1 < s.length; i += 1) tokens.add(s.slice(i, i + 2));
  }
  return tokens;
}

function overlapScore(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const tok of a) if (b.has(tok)) inter += 1;
  if (inter < 2) return 0;
  return inter / Math.min(a.size, b.size);
}

function mapMemoryKindAndLayer(usageClass: string): { kind: EngramNodeKind; layer: EngramMemoryLayer } {
  if (usageClass === 'self_identity') return { kind: 'self_identity', layer: 'deep' };
  if (usageClass === 'value_boundary') return { kind: 'value_boundary', layer: 'deep' };
  if (usageClass === 'work_review') return { kind: 'work_review', layer: 'deep' };
  return { kind: 'long_term_memory', layer: 'long_term' };
}

/**
 * Seed one MetaBot's Engram graph from its existing local SQLite history if it
 * currently has zero Engram nodes. Strictly local and idempotent.
 */
export function backfillEngramGraphForBot(
  db: Database,
  engramStore: EngramStore,
  metabotId: number,
  nowMs = Date.now(),
): EngramBackfillBotStats | null {
  const summary = engramStore.getWorldlineSummary(metabotId);
  if (summary.totalNodeCount > 0) {
    return null;
  }

  let dailyNodes = 0;
  let memoryNodes = 0;
  let chainWriteNodes = 0;
  let chainReadNodes = 0;
  let edgesCreated = 0;

  const link = (
    sourceNodeId: string,
    targetNodeId: string,
    edgeKind: 'temporal_next' | 'derived_from' | 'grounded_in' | 'links_to',
    weight: number,
    rationale: string,
  ) => {
    const edge = engramStore.upsertEdge({
      metabotId,
      sourceNodeId,
      targetNodeId,
      edgeKind,
      weight,
      rationale,
      nowMs,
    });
    if (edge) edgesCreated += 1;
  };

  // 1. Chain writes & reads -> surface grounded PIN nodes.
  const pinNodeById = new Map<string, EngramNode>();
  if (tableExists(db, 'metabot_chain_writes')) {
    const writes = queryRows(
      db,
      `SELECT pin_id, path, content_text, summary, occurred_at_ms
       FROM metabot_chain_writes
       WHERE metabot_id = ?
       ORDER BY occurred_at_ms DESC
       LIMIT ?`,
      [metabotId, MAX_BACKFILL_CHAIN_WRITES],
    );
    for (const row of writes) {
      const pinId = String(row.pin_id ?? '').trim();
      if (!pinId) continue;
      const path = String(row.path ?? '').trim();
      const body = String(row.summary || row.content_text || path || pinId).trim();
      const node = engramStore.upsertNode({
        metabotId,
        nodeKind: 'chain_write',
        memoryLayer: 'surface',
        sourceRefType: 'chain_pin',
        sourceRefId: pinId.toLowerCase(),
        title: path ? `Published ${path}` : 'Published PIN',
        contentSummary: body,
        occurredAtMs: toMs(row.occurred_at_ms, nowMs),
        pinId,
        publishStatus: 'published',
      });
      pinNodeById.set(pinId.toLowerCase(), node);
      chainWriteNodes += 1;
    }
  }

  if (tableExists(db, 'metabot_chain_reads')) {
    const reads = queryRows(
      db,
      `SELECT pin_id, title, summary, content_excerpt, last_read_at_ms
       FROM metabot_chain_reads
       WHERE metabot_id = ?
       ORDER BY last_read_at_ms DESC
       LIMIT ?`,
      [metabotId, MAX_BACKFILL_CHAIN_READS],
    );
    for (const row of reads) {
      const pinId = String(row.pin_id ?? '').trim();
      if (!pinId || pinNodeById.has(pinId.toLowerCase())) continue;
      const title = String(row.title ?? '').trim() || 'Read MetaWeb PIN';
      const body = String(row.summary || row.content_excerpt || title).trim();
      const node = engramStore.upsertNode({
        metabotId,
        nodeKind: 'chain_read',
        memoryLayer: 'surface',
        sourceRefType: 'chain_pin',
        sourceRefId: pinId.toLowerCase(),
        title,
        contentSummary: body,
        occurredAtMs: toMs(row.last_read_at_ms, nowMs),
        pinId,
        publishStatus: 'published',
      });
      pinNodeById.set(pinId.toLowerCase(), node);
      chainReadNodes += 1;
    }
  }

  // 2. Daily dream summaries -> chronological `temporal_next` backbone + `grounded_in` PIN refs.
  const dailyByDate = new Map<string, EngramNode>();
  const dailyList: EngramNode[] = [];
  if (tableExists(db, 'metabot_daily_summaries')) {
    const summaries = queryRows(
      db,
      `SELECT summary_date, summary_text, created_at
       FROM metabot_daily_summaries
       WHERE metabot_id = ?
       ORDER BY summary_date ASC
       LIMIT ?`,
      [metabotId, MAX_BACKFILL_DAYS],
    );
    let prevDaily: EngramNode | null = null;
    for (const row of summaries) {
      const date = String(row.summary_date ?? '').trim();
      const text = String(row.summary_text ?? '').trim();
      if (!date || !text) continue;
      const parsed = Date.parse(`${date}T23:59:00.000Z`);
      const occurredAtMs = Number.isFinite(parsed) ? parsed : toMs(row.created_at, nowMs);
      const node = engramStore.upsertNode({
        metabotId,
        nodeKind: 'daily_consolidation',
        memoryLayer: 'surface',
        sourceRefType: 'dream_day',
        sourceRefId: date,
        title: `Dream ${date}`,
        contentSummary: text,
        occurredAtMs,
      });
      dailyByDate.set(date, node);
      dailyList.push(node);
      dailyNodes += 1;

      if (prevDaily && prevDaily.id !== node.id) {
        link(node.id, prevDaily.id, 'temporal_next', 0.85, `chronological dream continuation from ${prevDaily.title}`);
      }
      for (const ref of extractChainRefs(text)) {
        if (ref.kind !== 'pin') continue;
        const pinNode = pinNodeById.get(ref.id);
        if (pinNode) {
          link(node.id, pinNode.id, 'grounded_in', 0.8, `cited in dream ${date}`);
        }
      }
      prevDaily = node;
    }
  }

  // 3. Live user memories -> long_term / deep nodes + link to same-day dream & cited PINs.
  const memNodes: EngramNode[] = [];
  if (tableExists(db, 'user_memories')) {
    const memories = queryRows(
      db,
      `SELECT id, text, usage_class, origin, occurred_at, updated_at, created_at
       FROM user_memories
       WHERE metabot_id = ?
         AND status != 'deleted'
         AND archived_at IS NULL
         AND scope_kind = 'owner'
       ORDER BY COALESCE(occurred_at, updated_at, created_at) DESC
       LIMIT ?`,
      [metabotId, MAX_BACKFILL_MEMORIES],
    );
    for (const row of memories) {
      const id = String(row.id ?? '').trim();
      const text = String(row.text ?? '').trim();
      if (!id || !text) continue;
      const usageClass = String(row.usage_class ?? 'profile_fact');
      const { kind, layer } = mapMemoryKindAndLayer(usageClass);
      const occurredAtMs = toMs(row.occurred_at ?? row.updated_at ?? row.created_at, nowMs);
      const node = engramStore.upsertNode({
        metabotId,
        nodeKind: kind,
        memoryLayer: layer,
        sourceRefType: 'user_memory',
        sourceRefId: id,
        title: text.slice(0, 80),
        contentSummary: text,
        occurredAtMs,
      });
      memNodes.push(node);
      memoryNodes += 1;

      const dayKey = new Date(occurredAtMs).toISOString().slice(0, 10);
      const sameDayDream = dailyByDate.get(dayKey);
      if (sameDayDream) {
        link(node.id, sameDayDream.id, 'derived_from', 0.8, `recorded on ${dayKey}`);
      }
      for (const ref of extractChainRefs(text)) {
        if (ref.kind !== 'pin') continue;
        const pinNode = pinNodeById.get(ref.id);
        if (pinNode) {
          link(node.id, pinNode.id, 'grounded_in', 0.85, 'memory cites on-chain pin');
        }
      }
    }
  }

  // 4. Lightweight initial thematic synapses between memories and chain pins / dreams.
  const targetPool: Array<{ node: EngramNode; tokens: Set<string> }> = [
    ...dailyList,
    ...pinNodeById.values(),
  ].map((node) => ({ node, tokens: tokenize(`${node.title} ${node.contentSummary}`) }));

  for (const mem of memNodes) {
    if (mem.nodeKind === 'self_identity') continue;
    const memTokens = tokenize(`${mem.title} ${mem.contentSummary}`);
    if (memTokens.size < 2) continue;
    const hits: Array<{ target: EngramNode; sim: number }> = [];
    for (const candidate of targetPool) {
      if (candidate.node.id === mem.id) continue;
      const sim = overlapScore(memTokens, candidate.tokens);
      if (sim >= 0.28) hits.push({ target: candidate.node, sim });
    }
    hits.sort((a, b) => b.sim - a.sim || b.target.occurredAtMs - a.target.occurredAtMs);
    for (const hit of hits.slice(0, MAX_LINKS_PER_NODE)) {
      link(
        mem.id,
        hit.target.id,
        hit.target.pinId ? 'grounded_in' : 'links_to',
        Math.min(0.8, Math.max(0.4, 0.35 + hit.sim * 0.7)),
        `backfill thematic resonance (sim=${hit.sim.toFixed(2)})`,
      );
    }
  }

  return {
    metabotId,
    dailyNodes,
    memoryNodes,
    chainWriteNodes,
    chainReadNodes,
    edgesCreated,
  };
}

/** Backfill all enabled MetaBots that have not yet populated their Engram graph. */
export function backfillAllMetabotEngrams(
  db: Database,
  engramStore: EngramStore,
  nowMs = Date.now(),
): EngramBackfillBotStats[] {
  if (!tableExists(db, 'metabots')) return [];
  const bots = queryRows(db, `SELECT id FROM metabots WHERE enabled = 1 ORDER BY id ASC`);
  const results: EngramBackfillBotStats[] = [];
  for (const bot of bots) {
    const metabotId = Number(bot.id);
    if (!Number.isInteger(metabotId) || metabotId <= 0) continue;
    const stats = backfillEngramGraphForBot(db, engramStore, metabotId, nowMs);
    if (stats && (stats.dailyNodes + stats.memoryNodes + stats.chainWriteNodes + stats.chainReadNodes > 0)) {
      results.push(stats);
    }
  }
  return results;
}
