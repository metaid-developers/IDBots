import type { EngramNode, EngramStore, EngramTraceResult } from '../engramStore';
import { formatLocalDateYmd, formatRelativeAge } from './engramCognition';

export type EngramTraceMode = 'trace' | 'worldline' | 'recent';

export interface EngramTraceArgs {
  query?: string;
  pin_id?: string;
  node_id?: string;
  mode?: EngramTraceMode;
  limit?: number;
}

function formatNodeLine(node: EngramNode, nowMs: number): string {
  const dateStr = formatLocalDateYmd(new Date(node.occurredAtMs));
  const rel = formatRelativeAge(node.occurredAtMs, nowMs);
  const pinPart = node.pinId ? ` | pin://` + node.pinId : ` | status=${node.publishStatus}`;
  const heightPart = node.blockHeight != null ? ` | block=#${node.blockHeight}` : '';
  return `- [${dateStr} · ${rel}] (${node.memoryLayer}/${node.nodeKind}) id=${node.id}${pinPart}${heightPart}\n  ${node.contentSummary || node.title}`;
}

export function formatEngramTraceResult(result: EngramTraceResult, nowMs = Date.now()): string {
  const lines: string[] = [
    `Engram Trace Root:`,
    formatNodeLine(result.root, nowMs),
  ];
  if (result.root.prevPinId) {
    lines.push(`  prev_worldline_pin: pin://${result.root.prevPinId}`);
  }
  if (result.hops.length === 0) {
    lines.push('Synaptic links: none recorded yet.');
    return lines.join('\n');
  }
  lines.push(`\nConnected Synapses (${result.hops.length}):`);
  for (const hop of result.hops) {
    const arrow = hop.direction === 'outgoing' ? '->' : '<-';
    const dateStr = formatLocalDateYmd(new Date(hop.node.occurredAtMs));
    const rel = formatRelativeAge(hop.node.occurredAtMs, nowMs);
    const pinPart = hop.node.pinId ? ` [pin://${hop.node.pinId}]` : '';
    const reasonPart = hop.rationale ? ` — ${hop.rationale}` : '';
    lines.push(
      `  ${'  '.repeat(hop.depth - 1)}[hop ${hop.depth} ${arrow} ${hop.edgeKind} w=${hop.weight.toFixed(2)}] [${dateStr} · ${rel}] (${hop.node.memoryLayer}/${hop.node.nodeKind}) id=${hop.node.id}${pinPart}${reasonPart}`,
    );
    lines.push(`  ${'  '.repeat(hop.depth - 1)}  ${hop.node.contentSummary || hop.node.title}`);
  }
  return lines.join('\n');
}

export function runEngramTraceQuery(
  store: EngramStore,
  metabotId: number,
  args: EngramTraceArgs,
  nowMs = Date.now(),
): { text: string; isError: boolean } {
  const limit = Math.max(1, Math.min(30, Math.floor(args.limit ?? 12)));
  const hasTarget = Boolean(args.node_id?.trim() || args.pin_id?.trim() || args.query?.trim());
  const mode: EngramTraceMode = args.mode ?? (hasTarget ? 'trace' : 'worldline');

  if (mode === 'worldline') {
    const summary = store.getWorldlineSummary(metabotId);
    const published = store.listNodes(metabotId, { publishedOnly: true, limit });
    const lines: string[] = [
      `MetaBot Engram Worldline (published_engrams=${summary.publishedCount}, total_nodes=${summary.totalNodeCount}, synapses=${summary.totalEdgeCount}):`,
    ];
    if (published.length === 0) {
      const recent = store.listNodes(metabotId, { limit: Math.min(limit, 8) });
      if (recent.length === 0) {
        return { text: 'No Engram memory nodes recorded for this MetaBot yet.', isError: false };
      }
      lines.push('No on-chain Engram PINs published yet. Recent local Engram nodes:');
      for (const node of recent) lines.push(formatNodeLine(node, nowMs));
      return { text: lines.join('\n'), isError: false };
    }
    for (const node of published) {
      lines.push(formatNodeLine(node, nowMs));
    }
    return { text: lines.join('\n'), isError: false };
  }

  if (mode === 'recent') {
    const recent = store.listNodes(metabotId, { limit });
    if (recent.length === 0) {
      return { text: 'No Engram memory nodes recorded yet.', isError: false };
    }
    return {
      text: [`Recent Engram Nodes (${recent.length}):`, ...recent.map((n) => formatNodeLine(n, nowMs))].join('\n'),
      isError: false,
    };
  }

  // mode === 'trace'
  const traced = store.traceNode(metabotId, {
    nodeId: args.node_id,
    pinId: args.pin_id,
    query: args.query,
    maxDepth: 2,
    maxHops: Math.max(8, limit),
  });
  if (!traced) {
    return {
      text: `No Engram node matched the trace query (${args.node_id || args.pin_id || args.query || 'empty'}).`,
      isError: false,
    };
  }
  return { text: formatEngramTraceResult(traced, nowMs), isError: false };
}
