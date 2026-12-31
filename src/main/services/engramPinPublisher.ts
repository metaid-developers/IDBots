/**
 * On-chain MetaBot PIN Engram Publisher.
 *
 * Bridges local Engram nodes (`EngramStore`) onto the MVC blockchain under
 * `/protocols/metabot-engram` according to the bot's configured granularity
 * policy (`off` | `standard` | `continuous`):
 *
 *   - Never throws into chat or dream callers: network or funding failures
 *     record `publish_status = 'failed'` so later ticks can retry cleanly.
 *   - Enforces per-policy daily caps and `continuous`-mode minimum spacing so
 *     rapid conversations consolidate cleanly instead of spamming UTXOs.
 *   - Encrypts the cognitive body with AES-256-GCM (owner mnemonic preferred;
 *     bot wallet mnemonic fallback for watch-only user identities).
 *   - Links each new Engram PIN to `prevPinId` (worldline head) and up to 16
 *     related synapse `pinId`s (`refs`), forming an immutable blockchain
 *     worldline with verifiable temporal order.
 */

import type { EngramNode, EngramNodeKind, EngramStore } from '../engramStore';
import type { MetabotStore } from '../metabotStore';
import type { UserIdentityStore } from '../userIdentityStore';
import { createPin, type CreatePinOptions, type CreatePinResult, type MetaidDataPayload } from './metaidCore';
import { getRate as getGlobalFeeRate } from './feeRateStore';
import {
  buildEncryptedEngramEnvelope,
  deriveEngramKey,
  ENGRAM_PIN_PATH,
} from './engramPinProtocol';
import {
  ENGRAM_CONTINUOUS_DAILY_CAP,
  ENGRAM_CONTINUOUS_MIN_INTERVAL_MS,
  ENGRAM_STANDARD_DAILY_CAP,
  resolveEngramChainPolicy,
  type EngramChainPolicy,
} from './engramSettings';

export type EngramCreatePinFn = (
  metabotStore: MetabotStore,
  metabotId: number,
  metaidData: MetaidDataPayload,
  options?: CreatePinOptions,
) => Promise<CreatePinResult>;

export interface EngramPinPublisherDeps {
  engramStore: EngramStore;
  metabotStore: MetabotStore;
  userStore?: Pick<UserIdentityStore, 'get'> | null;
  createPinImpl?: EngramCreatePinFn;
  getFeeRateImpl?: (chain: 'mvc') => number;
  nowImpl?: () => number;
}

export interface PublishEngramResult {
  status: 'published' | 'skipped' | 'throttled' | 'failed';
  pinId?: string;
  prevPinId?: string | null;
  reason?: string;
}

const STANDARD_PUBLISH_KINDS: ReadonlySet<EngramNodeKind> = new Set([
  'daily_consolidation',
  'self_identity',
  'milestone',
]);

const CONTINUOUS_PUBLISH_KINDS: ReadonlySet<EngramNodeKind> = new Set([
  'daily_consolidation',
  'self_identity',
  'milestone',
  'value_boundary',
  'work_review',
  'long_term_memory',
]);

export function shouldPublishNodeForPolicy(
  policy: EngramChainPolicy,
  nodeKind: EngramNodeKind,
): boolean {
  if (policy === 'off') return false;
  if (policy === 'standard') return STANDARD_PUBLISH_KINDS.has(nodeKind);
  return CONTINUOUS_PUBLISH_KINDS.has(nodeKind);
}

export class EngramPinPublisher {
  private readonly createPinFn: EngramCreatePinFn;
  private readonly getFeeRateFn: (chain: 'mvc') => number;
  private readonly nowFn: () => number;

  constructor(private readonly deps: EngramPinPublisherDeps) {
    this.createPinFn = deps.createPinImpl ?? createPin;
    this.getFeeRateFn = deps.getFeeRateImpl ?? ((chain) => getGlobalFeeRate(chain));
    this.nowFn = deps.nowImpl ?? (() => Date.now());
  }

  getPolicy(metabotId: number): EngramChainPolicy {
    return resolveEngramChainPolicy(this.deps.metabotStore, metabotId);
  }

  getBotTemporalMeta(metabotId: number): {
    createdAtMs: number | null;
    genesisPinId: string | null;
    policy: EngramChainPolicy;
  } {
    const bot = this.deps.metabotStore.getMetabotById(metabotId);
    const createdAtMs = typeof bot?.created_at === 'number' && Number.isFinite(bot.created_at)
      ? (bot.created_at < 10_000_000_000 ? bot.created_at * 1000 : bot.created_at)
      : null;
    const genesisPinId = (bot?.owner_binding_pinid || bot?.metabot_info_pinid || '').trim() || null;
    return {
      createdAtMs,
      genesisPinId,
      policy: this.getPolicy(metabotId),
    };
  }

  private resolveEncryptionKey(metabotId: number): { key: Buffer; keyScope: 'owner' | 'bot' } | null {
    const user = this.deps.userStore?.get();
    if (user?.mnemonic?.trim() && user.globalmetaid?.trim()) {
      return {
        key: deriveEngramKey(user.mnemonic, user.globalmetaid.trim()),
        keyScope: 'owner',
      };
    }
    const wallet = this.deps.metabotStore.getMetabotWalletByMetabotId(metabotId);
    const bot = this.deps.metabotStore.getMetabotById(metabotId);
    const botGid = (bot?.globalmetaid || bot?.metaid || '').trim();
    if (wallet?.mnemonic?.trim() && botGid) {
      return {
        key: deriveEngramKey(wallet.mnemonic, botGid),
        keyScope: 'bot',
      };
    }
    return null;
  }

  /**
   * Publish one Engram node to `/protocols/metabot-engram` if allowed by the
   * bot's policy, rate limit, and daily budget. Never throws.
   */
  async publishNode(
    metabotId: number,
    nodeId: string,
    options?: { bypassThrottle?: boolean },
  ): Promise<PublishEngramResult> {
    try {
      const node = this.deps.engramStore.getNodeById(metabotId, nodeId);
      if (!node) {
        return { status: 'skipped', reason: 'node_not_found' };
      }
      if (node.publishStatus === 'published' && node.pinId) {
        return { status: 'skipped', pinId: node.pinId, reason: 'already_published' };
      }

      const policy = resolveEngramChainPolicy(this.deps.metabotStore, metabotId);
      if (!shouldPublishNodeForPolicy(policy, node.nodeKind)) {
        return { status: 'skipped', reason: `policy_${policy}_excludes_${node.nodeKind}` };
      }

      const nowMs = this.nowFn();
      const dayStartMs = nowMs - 86_400_000;
      const publishedLast24h = this.deps.engramStore.countPublishedSince(metabotId, dayStartMs);
      const dailyCap = policy === 'continuous' ? ENGRAM_CONTINUOUS_DAILY_CAP : ENGRAM_STANDARD_DAILY_CAP;
      if (publishedLast24h >= dailyCap) {
        this.deps.engramStore.markNodePendingPublish(metabotId, node.id, nowMs);
        return { status: 'throttled', reason: `daily_cap_reached:${publishedLast24h}/${dailyCap}` };
      }

      const worldline = this.deps.engramStore.getWorldlineSummary(metabotId);
      // Throttle only high-frequency continuous kinds; nightly dream & identity evolution never wait on debounce.
      const isHighFreqKind = !STANDARD_PUBLISH_KINDS.has(node.nodeKind);
      if (
        !options?.bypassThrottle
        && isHighFreqKind
        && worldline.lastPublishedAtMs != null
        && nowMs - worldline.lastPublishedAtMs < ENGRAM_CONTINUOUS_MIN_INTERVAL_MS
      ) {
        this.deps.engramStore.markNodePendingPublish(metabotId, node.id, nowMs);
        return { status: 'throttled', reason: 'continuous_min_interval' };
      }

      const resolvedKey = this.resolveEncryptionKey(metabotId);
      if (!resolvedKey) {
        const reason = 'encryption_key_unavailable';
        this.deps.engramStore.markNodePublishFailed(metabotId, node.id, reason, nowMs);
        return { status: 'failed', reason };
      }

      const edges = this.deps.engramStore.listEdgesForNode(metabotId, node.id);
      const synapses: Array<{
        targetNodeId: string;
        targetPinId: string | null;
        edgeKind: string;
        weight: number;
        rationale: string | null;
      }> = [];
      const refPinIds: string[] = [];

      for (const edge of edges.slice(0, 20)) {
        const neighborId = edge.sourceNodeId === node.id ? edge.targetNodeId : edge.sourceNodeId;
        const neighbor = this.deps.engramStore.getNodeById(metabotId, neighborId);
        if (!neighbor) continue;
        synapses.push({
          targetNodeId: neighbor.id,
          targetPinId: neighbor.pinId,
          edgeKind: edge.edgeKind,
          weight: edge.weight,
          rationale: edge.rationale,
        });
        if (neighbor.pinId) {
          refPinIds.push(neighbor.pinId);
        }
      }

      const prevPinId = worldline.headNode?.pinId ?? null;
      const envelope = buildEncryptedEngramEnvelope({
        key: resolvedKey.key,
        keyScope: resolvedKey.keyScope,
        kind: node.nodeKind,
        layer: node.memoryLayer,
        prevPinId,
        refs: refPinIds,
        occurredAt: node.occurredAtMs,
        body: {
          nodeId: node.id,
          title: node.title,
          summary: node.contentSummary,
          synapses,
        },
      });

      const feeRate = this.getFeeRateFn('mvc');
      const result = await this.createPinFn(
        this.deps.metabotStore,
        metabotId,
        {
          operation: 'create',
          path: ENGRAM_PIN_PATH,
          encryption: '0',
          version: '1.0.0',
          contentType: 'application/json',
          payload: JSON.stringify(envelope),
        },
        {
          network: 'mvc',
          feeRate,
          origin: 'internal:engram-pin',
        },
      );

      const pinId = String(result?.pinId ?? '').trim();
      if (!pinId || result?.draft) {
        const reason = 'create_pin_no_pinid';
        this.deps.engramStore.markNodePublishFailed(metabotId, node.id, reason, nowMs);
        return { status: 'failed', reason };
      }

      this.deps.engramStore.markNodePublished(metabotId, node.id, {
        pinId,
        prevPinId,
        nowMs,
      });

      return { status: 'published', pinId, prevPinId };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      try {
        this.deps.engramStore.markNodePublishFailed(metabotId, nodeId, reason, this.nowFn());
      } catch {
        // best-effort status recording
      }
      console.warn(`[EngramPinPublisher] Failed to publish engram ${nodeId} for metabot ${metabotId}:`, reason);
      return { status: 'failed', reason };
    }
  }

  /**
   * Publish a batch of candidate nodes sequentially so `prevPinId` forms a
   * strict, deterministic linear worldline without race conditions.
   */
  async publishNodesInOrder(
    metabotId: number,
    nodes: readonly EngramNode[],
    options?: { bypassThrottle?: boolean },
  ): Promise<PublishEngramResult[]> {
    const results: PublishEngramResult[] = [];
    for (const node of nodes) {
      if (!node?.id) continue;
      results.push(await this.publishNode(metabotId, node.id, options));
    }
    return results;
  }

  /** Drain queued pending/failed Engram nodes (e.g. after network recovery). */
  async flushPending(metabotId: number, limit = 3): Promise<PublishEngramResult[]> {
    const pending = this.deps.engramStore.listPendingPublishNodes(metabotId, limit);
    return this.publishNodesInOrder(metabotId, pending);
  }
}
