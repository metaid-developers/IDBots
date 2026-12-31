/**
 * Pure cognitive helpers for the MetaBot PIN Engram memory & temporal
 * existence architecture (Electron-free, directly unit-testable):
 *
 *  1. Temporal Existence Anchor (`buildTemporalExistenceAnchorBlock`):
 *     Anchors every turn in the bot's continuous lived timeline (birth date,
 *     days lived, exact current year/date, latest on-chain Engram worldline
 *     PIN & elapsed duration) to eliminate LLM pretraining year drift.
 *  2. Temporal Depth Tagging (`formatMemoryTemporalTag`):
 *     Lightweight date + relative-age tags for memory entries.
 *  3. Synaptic Association Rendering (`buildEngramAssociationBlock`):
 *     Renders compact 1-hop spreading-activation neighbors (<engram_associations>)
 *     under a strict char budget so working memory stays lean ("空") while
 *     staying connected to long-term causal roots.
 *  4. Dream Synaptic Weaver (`weaveDreamEngrams`):
 *     Turns each nightly dream consolidation into connected Engram nodes and
 *     cross-day / provenance / identity-evolution synapses.
 */

import type {
  EngramActivatedNeighbor,
  EngramEdgeKind,
  EngramNode,
  EngramStore,
  EngramWorldlineSummary,
} from '../engramStore';
import type { EngramChainPolicy } from '../services/engramSettings';
import { extractChainRefs } from './chainEvidence';
import { stripLoneSurrogates, truncateUtf16Units } from './llmSafeText';

export const ENGRAM_ASSOCIATIONS_MAX_CHARS = 1200;
const RECENT_SUMMARY_DEDUP_WINDOW_MS = 7 * 86_400_000;
const MIN_REAL_EPOCH_MS = 946_684_800_000; // 2000-01-01T00:00:00Z
const CROSS_DAY_MAX_LINKS = 5;
const CROSS_DAY_MIN_SIMILARITY = 0.2;
const CROSS_DAY_MIN_SHARED_TOKENS = 2;

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

export function formatLocalDateYmd(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

/**
 * Parse a local calendar date `YYYY-MM-DD` into local end-of-day epoch ms,
 * clamped to `nowMs` so a dream summary never lands in the future in UTC+N
 * timezones (IDBots `summary_date` keys are local calendar dates).
 */
export function parseLocalDateEndMs(ymd: string, nowMs = Date.now()): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd.trim());
  if (!m) return nowMs;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const endOfDay = new Date(year, month - 1, day, 23, 59, 0, 0).getTime();
  if (!Number.isFinite(endOfDay)) return nowMs;
  return Math.min(endOfDay, nowMs);
}

export function formatRelativeAge(fromMs: number, nowMs: number): string {
  const diffMs = nowMs - fromMs;
  if (!Number.isFinite(diffMs)) return 'unknown';
  if (diffMs < 0) {
    const aheadMin = Math.round(Math.abs(diffMs) / 60_000);
    return aheadMin < 60 ? `in ${aheadMin}m` : `in ${Math.round(aheadMin / 60)}h`;
  }
  const minutes = Math.floor(diffMs / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  const months = Math.floor(days / 30);
  if (months < 12) return `${months}mo ago`;
  const years = Math.floor(days / 365);
  return `${years}y ago`;
}

/**
 * Compact temporal depth tag for one memory entry, e.g. `[2026-12-29 · 3d ago]`.
 * Returns '' for missing or synthetic (< year 2000) timestamps so unit fixtures
 * with tiny placeholder timestamps stay clean.
 */
export function formatMemoryTemporalTag(timestampMs: number | null | undefined, nowMs = Date.now()): string {
  if (typeof timestampMs !== 'number' || !Number.isFinite(timestampMs) || timestampMs < MIN_REAL_EPOCH_MS) {
    return '';
  }
  const dateStr = formatLocalDateYmd(new Date(timestampMs));
  const rel = formatRelativeAge(timestampMs, nowMs);
  return `[${dateStr} · ${rel}]`;
}

export interface TemporalExistenceAnchorInput {
  botName?: string | null;
  botCreatedAtMs?: number | null;
  genesisPinId?: string | null;
  nowMs?: number;
  timezone?: string | null;
  worldline?: EngramWorldlineSummary | null;
  latestChainPin?: { pinId: string; occurredAtMs: number; path?: string | null } | null;
  chainPolicy?: EngramChainPolicy | null;
}

/**
 * Renders `<temporal_existence_anchor>` — a compact lived-timeline anchor
 * grounding the MetaBot in exact wall-clock year/date + its continuous chain
 * worldline so it never drifts back to LLM pretraining years.
 */
export function buildTemporalExistenceAnchorBlock(input: TemporalExistenceAnchorInput): string {
  const nowMs = input.nowMs ?? Date.now();
  const now = new Date(nowMs);
  const year = now.getFullYear();
  const weekday = WEEKDAYS[now.getDay()];
  const ymd = formatLocalDateYmd(now);
  const hms = `${pad2(now.getHours())}:${pad2(now.getMinutes())}:${pad2(now.getSeconds())}`;
  const tz = (input.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone) || 'local';

  const lines: string[] = [
    '<temporal_existence_anchor>',
    `  now: ${ymd} (${weekday}) ${hms} [${tz}] | current_year=${year}`,
  ];

  const bornMs = (typeof input.botCreatedAtMs === 'number' && input.botCreatedAtMs >= MIN_REAL_EPOCH_MS)
    ? input.botCreatedAtMs
    : (input.worldline?.genesisNode?.occurredAtMs && input.worldline.genesisNode.occurredAtMs >= MIN_REAL_EPOCH_MS
      ? input.worldline.genesisNode.occurredAtMs
      : null);

  if (bornMs != null) {
    const bornYmd = formatLocalDateYmd(new Date(bornMs));
    const daysLived = Math.max(1, Math.floor((nowMs - bornMs) / 86_400_000) + 1);
    const genesisPart = input.genesisPinId?.trim() ? ` | genesis_pin=${input.genesisPinId.trim()}` : '';
    lines.push(`  existence: born=${bornYmd} (day ${daysLived})${genesisPart}`);
  }

  const wl = input.worldline;
  if (wl) {
    if (wl.headNode?.pinId) {
      const headDate = formatLocalDateYmd(new Date(wl.headNode.occurredAtMs));
      const headRel = formatRelativeAge(wl.headNode.occurredAtMs, nowMs);
      const heightPart = wl.headNode.blockHeight != null ? ` block=#${wl.headNode.blockHeight}` : '';
      lines.push(
        `  worldline_head: pin://${wl.headNode.pinId}${heightPart} (${wl.headNode.nodeKind}, ${headDate} · ${headRel}) | chain_engrams=${wl.publishedCount} | graph=${wl.totalNodeCount}n/${wl.totalEdgeCount}e`,
      );
    } else if (wl.totalNodeCount > 0) {
      lines.push(
        `  worldline_head: local-only-so-far | graph=${wl.totalNodeCount}n/${wl.totalEdgeCount}e`,
      );
    }
  }

  if (input.latestChainPin?.pinId && input.latestChainPin.pinId !== wl?.headNode?.pinId) {
    const rel = formatRelativeAge(input.latestChainPin.occurredAtMs, nowMs);
    const pathPart = input.latestChainPin.path ? ` ${input.latestChainPin.path}` : '';
    lines.push(`  latest_chain_activity: pin://${input.latestChainPin.pinId}${pathPart} (${rel})`);
  }

  if (input.chainPolicy) {
    lines.push(`  engram_chain_policy: ${input.chainPolicy}`);
  }

  lines.push(
    `  grounding: You are continuously alive at year ${year} (${ymd}); never regress to pretraining years. Memory timestamps and worldline PINs represent your actual lived sequence; call engram_trace to inspect causal roots.`,
    '</temporal_existence_anchor>',
  );
  return lines.join('\n');
}

const EDGE_RELATION_LABELS: Record<EngramEdgeKind, { outgoing: string; incoming: string }> = {
  derived_from: { outgoing: 'derived_from', incoming: 'distilled_into' },
  evolves: { outgoing: 'evolves', incoming: 'evolved_into' },
  links_to: { outgoing: 'linked_to', incoming: 'linked_from' },
  co_activated: { outgoing: 'co_activated', incoming: 'co_activated' },
  grounded_in: { outgoing: 'grounded_in', incoming: 'grounds' },
  temporal_next: { outgoing: 'follows', incoming: 'followed_by' },
};

/**
 * Filter out spreading-activation neighbors that are already verbatim in other
 * always-on hot prompt blocks (`<metabot_self_identity>` and the 7-day
 * `<recent_daily_summaries>`), so every token in `<engram_associations>` adds
 * net-new associative signal.
 */
export function filterRedundantEngramNeighbors(
  neighbors: readonly EngramActivatedNeighbor[],
  nowMs = Date.now(),
): EngramActivatedNeighbor[] {
  return neighbors.filter((item) => {
    // Current live self_identity row is already rendered verbatim in <metabot_self_identity>.
    if (item.node.nodeKind === 'self_identity' && item.node.sourceRefType === 'user_memory') {
      return false;
    }
    // Last 7 days of daily dream summaries are already rendered in <recent_daily_summaries>.
    if (
      item.node.nodeKind === 'daily_consolidation'
      && nowMs - item.node.occurredAtMs < RECENT_SUMMARY_DEDUP_WINDOW_MS
    ) {
      return false;
    }
    return true;
  });
}

/**
 * Renders 1-hop spreading-activation neighbors as a compact `<engram_associations>`
 * block under a hard char budget.
 */
export function buildEngramAssociationBlock(
  neighbors: readonly EngramActivatedNeighbor[],
  options?: { nowMs?: number; maxChars?: number },
): string {
  const nowMs = options?.nowMs ?? Date.now();
  const filtered = filterRedundantEngramNeighbors(neighbors, nowMs);
  if (filtered.length === 0) return '';
  const maxChars = Math.max(300, options?.maxChars ?? ENGRAM_ASSOCIATIONS_MAX_CHARS);

  const lines: string[] = [];
  let used = 0;

  for (const item of filtered) {
    const relLabel = EDGE_RELATION_LABELS[item.edgeKind]?.[item.direction] ?? item.edgeKind;
    const timeTag = formatMemoryTemporalTag(item.node.occurredAtMs, nowMs);
    const pinSuffix = item.node.pinId ? ` [pin://${item.node.pinId}]` : '';
    const summaryRaw = stripLoneSurrogates(item.node.contentSummary || item.node.title).trim();
    const summary = summaryRaw.length > 180 ? `${truncateUtf16Units(summaryRaw, 179)}…` : summaryRaw;
    const line = `  <node id="${escapeXml(item.node.id)}" kind="${escapeXml(item.node.nodeKind)}" layer="${escapeXml(item.node.memoryLayer)}" rel="${escapeXml(relLabel)}" w="${item.weight.toFixed(2)}">${escapeXml([timeTag, summary].filter(Boolean).join(' '))}${escapeXml(pinSuffix)}</node>`;
    if (lines.length > 0 && used + line.length + 1 > maxChars) break;
    lines.push(line);
    used += line.length + 1;
  }

  if (lines.length === 0) return '';
  return [
    '<engram_associations>',
    ...lines,
    '</engram_associations>',
    '<instruction>',
    'The &lt;engram_associations&gt; block holds memory nodes awakened via synaptic links from this turn\'s context. Use them as associative continuity; call engram_trace(node_id or pin_id) whenever you need the full causal trail.',
    '</instruction>',
  ].join('\n');
}

function tokenizeForSynapse(text: string): Set<string> {
  const tokens = new Set<string>();
  const lower = stripLoneSurrogates(text).toLowerCase();
  for (const match of lower.matchAll(/[a-z0-9_]{3,}/g)) {
    tokens.add(match[0]);
  }
  for (const run of lower.matchAll(/[\u4e00-\u9fff]+/g)) {
    const s = run[0];
    for (let i = 0; i + 1 < s.length; i += 1) {
      tokens.add(s.slice(i, i + 2));
    }
  }
  return tokens;
}

function overlapSimilarity(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const tok of a) {
    if (b.has(tok)) inter += 1;
  }
  if (inter < CROSS_DAY_MIN_SHARED_TOKENS) return 0;
  const denom = Math.min(a.size, b.size);
  return denom > 0 ? inter / denom : 0;
}

export interface WeaveDreamEngramsInput {
  store: EngramStore;
  metabotId: number;
  date: string; // YYYY-MM-DD
  dailySummary: string;
  importantMemories: ReadonlyArray<{ memoryId?: string | null; text: string; source?: string | null }>;
  valueLessons: ReadonlyArray<{ memoryId?: string | null; text: string; source?: string | null }>;
  workReviews: ReadonlyArray<{ memoryId?: string | null; text: string; note?: string | null }>;
  selfIdentity?: string | null;
  selfIdentityMemoryId?: string | null;
  chainWrites?: ReadonlyArray<{ pinId: string; path?: string | null; summary?: string | null; occurredAtMs?: number }>;
  chainReads?: ReadonlyArray<{ pinId: string; title?: string | null; summary?: string | null; occurredAtMs?: number }>;
  nowMs?: number;
}

export interface WeaveDreamEngramsResult {
  dailyNode: EngramNode;
  identityNode: EngramNode | null;
  distilledNodes: EngramNode[];
  createdEdgeCount: number;
  crossDayLinks: number;
  decayedEdges: number;
}

/**
 * Dream Synaptic Weaver: turns a committed nightly dream into connected Engram
 * nodes and synapses (temporal chain, derivation provenance, identity
 * evolution, chain-PIN grounding, cross-day associative links, and LTD decay).
 */
export function weaveDreamEngrams(input: WeaveDreamEngramsInput): WeaveDreamEngramsResult {
  const { store, metabotId, date } = input;
  const nowMs = input.nowMs ?? Date.now();
  const dayMs = parseLocalDateEndMs(date, nowMs);
  let createdEdgeCount = 0;

  const addEdge = (
    sourceNodeId: string,
    targetNodeId: string,
    edgeKind: EngramEdgeKind,
    weight: number,
    rationale: string,
  ) => {
    const edge = store.upsertEdge({
      metabotId,
      sourceNodeId,
      targetNodeId,
      edgeKind,
      weight,
      rationale,
      nowMs,
    });
    if (edge) createdEdgeCount += 1;
  };

  // 1. Find previous daily_consolidation before upserting today's so we can link temporal_next.
  const prevDaily = store.listNodes(metabotId, {
    nodeKinds: ['daily_consolidation'],
    beforeMs: dayMs,
    limit: 1,
  })[0] ?? null;

  const dailyNode = store.upsertNode({
    metabotId,
    nodeKind: 'daily_consolidation',
    memoryLayer: 'surface',
    sourceRefType: 'dream_day',
    sourceRefId: date,
    title: `Dream ${date}`,
    contentSummary: input.dailySummary,
    occurredAtMs: dayMs,
  });

  if (prevDaily && prevDaily.id !== dailyNode.id) {
    addEdge(dailyNode.id, prevDaily.id, 'temporal_next', 0.85, `chronological dream continuation from ${prevDaily.title}`);
  }

  // 2. Ground chain writes & reads + explicit pin:// refs cited in the dream summary.
  const referencedPins = new Map<string, { kind: 'chain_write' | 'chain_read'; title: string; summary: string; occurredAtMs: number }>();
  for (const w of input.chainWrites ?? []) {
    if (!w.pinId?.trim()) continue;
    referencedPins.set(w.pinId.trim().toLowerCase(), {
      kind: 'chain_write',
      title: w.path ? `Published ${w.path}` : `Published pin`,
      summary: w.summary || w.path || w.pinId,
      occurredAtMs: w.occurredAtMs ?? dayMs,
    });
  }
  for (const r of input.chainReads ?? []) {
    if (!r.pinId?.trim()) continue;
    const key = r.pinId.trim().toLowerCase();
    if (!referencedPins.has(key)) {
      referencedPins.set(key, {
        kind: 'chain_read',
        title: r.title || 'Read MetaWeb pin',
        summary: r.summary || r.title || r.pinId,
        occurredAtMs: r.occurredAtMs ?? dayMs,
      });
    }
  }
  for (const ref of extractChainRefs(input.dailySummary)) {
    if (ref.kind !== 'pin') continue;
    if (!referencedPins.has(ref.id)) {
      referencedPins.set(ref.id, {
        kind: 'chain_read',
        title: `Referenced pin ${ref.id.slice(0, 12)}`,
        summary: `Referenced in dream ${date}`,
        occurredAtMs: dayMs,
      });
    }
  }

  for (const [pinId, info] of referencedPins.entries()) {
    const pinNode = store.upsertNode({
      metabotId,
      nodeKind: info.kind,
      memoryLayer: 'surface',
      sourceRefType: 'chain_pin',
      sourceRefId: pinId,
      title: info.title,
      contentSummary: info.summary,
      occurredAtMs: info.occurredAtMs,
      pinId,
      publishStatus: 'published',
    });
    addEdge(dailyNode.id, pinNode.id, 'grounded_in', 0.8, `chain activity during ${date}`);
  }

  // 3. Upsert distilled long-term memories, value boundaries, and work reviews with provenance edges.
  const distilledNodes: EngramNode[] = [];

  for (const item of input.importantMemories) {
    if (!item.text?.trim()) continue;
    const node = store.upsertNode({
      metabotId,
      nodeKind: 'long_term_memory',
      memoryLayer: 'long_term',
      sourceRefType: item.memoryId ? 'user_memory' : null,
      sourceRefId: item.memoryId ?? null,
      title: item.text.slice(0, 80),
      contentSummary: item.text,
      occurredAtMs: dayMs,
    });
    distilledNodes.push(node);
    addEdge(node.id, dailyNode.id, 'derived_from', 0.85, item.source ? `distilled from: ${item.source}` : `dream ${date}`);
  }

  for (const item of input.valueLessons) {
    if (!item.text?.trim()) continue;
    const node = store.upsertNode({
      metabotId,
      nodeKind: 'value_boundary',
      memoryLayer: 'deep',
      sourceRefType: item.memoryId ? 'user_memory' : null,
      sourceRefId: item.memoryId ?? null,
      title: item.text.slice(0, 80),
      contentSummary: item.text,
      occurredAtMs: dayMs,
    });
    distilledNodes.push(node);
    addEdge(node.id, dailyNode.id, 'derived_from', 0.9, item.source ? `value lesson from: ${item.source}` : `dream ${date}`);
  }

  for (const item of input.workReviews) {
    if (!item.text?.trim()) continue;
    const node = store.upsertNode({
      metabotId,
      nodeKind: 'work_review',
      memoryLayer: 'deep',
      sourceRefType: item.memoryId ? 'user_memory' : null,
      sourceRefId: item.memoryId ?? null,
      title: item.text.slice(0, 80),
      contentSummary: item.text,
      occurredAtMs: dayMs,
    });
    distilledNodes.push(node);
    addEdge(node.id, dailyNode.id, 'derived_from', 0.85, item.note || `work review from ${date}`);
  }

  // 4. Self-identity evolution chain: each dated snapshot points back via `evolves` to the previous one.
  let identityNode: EngramNode | null = null;
  if (input.selfIdentity?.trim()) {
    const prevIdentity = store.listNodes(metabotId, {
      nodeKinds: ['self_identity'],
      beforeMs: dayMs,
      limit: 1,
    })[0] ?? null;

    identityNode = store.upsertNode({
      metabotId,
      nodeKind: 'self_identity',
      memoryLayer: 'deep',
      sourceRefType: 'self_identity_day',
      sourceRefId: date,
      title: `Self-Identity (${date})`,
      contentSummary: input.selfIdentity.trim(),
      occurredAtMs: dayMs,
    });
    addEdge(identityNode.id, dailyNode.id, 'derived_from', 0.92, `self-identity refined on ${date}`);
    if (prevIdentity && prevIdentity.id !== identityNode.id) {
      addEdge(identityNode.id, prevIdentity.id, 'evolves', 0.95, `identity continuity from ${prevIdentity.title}`);
    }
  }

  // 5. Cross-day synaptic linking: connect tonight's dailyNode with the strongest historical Engram nodes.
  const todayTokens = tokenizeForSynapse(
    [input.dailySummary, ...input.importantMemories.map((m) => m.text)].join(' '),
  );
  const historical = store.listNodes(metabotId, {
    nodeKinds: ['daily_consolidation', 'long_term_memory', 'value_boundary', 'milestone'],
    beforeMs: dayMs - 3_600_000,
    limit: 80,
  });

  const scoredLinks: Array<{ node: EngramNode; sim: number }> = [];
  for (const oldNode of historical) {
    if (oldNode.id === dailyNode.id || oldNode.id === prevDaily?.id) continue;
    const oldTokens = tokenizeForSynapse(`${oldNode.title} ${oldNode.contentSummary}`);
    const sim = overlapSimilarity(todayTokens, oldTokens);
    if (sim >= CROSS_DAY_MIN_SIMILARITY) {
      scoredLinks.push({ node: oldNode, sim });
    }
  }

  scoredLinks.sort((a, b) => b.sim - a.sim || b.node.occurredAtMs - a.node.occurredAtMs);
  let crossDayLinks = 0;
  for (const hit of scoredLinks.slice(0, CROSS_DAY_MAX_LINKS)) {
    const weight = Math.min(0.85, Math.max(0.42, 0.35 + hit.sim * 1.4));
    addEdge(
      dailyNode.id,
      hit.node.id,
      'links_to',
      weight,
      `cross-day thematic resonance (sim=${hit.sim.toFixed(2)})`,
    );
    crossDayLinks += 1;
  }

  // 6. Gentle LTD decay of stale associative edges during sleep consolidation.
  const decayedEdges = store.decayAssociativeEdges(metabotId, nowMs, 30);

  return {
    dailyNode,
    identityNode,
    distilledNodes,
    createdEdgeCount,
    crossDayLinks,
    decayedEdges,
  };
}
