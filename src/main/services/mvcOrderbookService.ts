/**
 * High-level MVC Orderbook V3 DEX service for IDBots.
 *
 * Orchestrates live market queries, Smart Order Router quotes, limit-order
 * crossing auto-match + resting placement across all 3 pair orientations
 * (FT/SPACE, SPACE/QuoteFT, FT/FT), market sweeps, order cancellation, and
 * stranded escrow OP_REFUND — signing every input locally via `signMetabotMvcInputs`.
 */

import type { MetabotStore } from '../metabotStore';
import { signMetabotMvcInputs, type SignMvcInputsResult } from './mvcInputSigner';
import { classifyOrderbookSubmit } from './orderbookSubmitIssue';
import {
  DEFAULT_ORDERBOOK_DEPTH_LIMIT,
  DEFAULT_ORDERBOOK_PRECISION,
  formatHumanPriceFromRaw,
  formatOrderbookError,
  formatRawAmount,
  formatSpreadPct,
  getPairDisplayLabel,
  humanPriceToContractFraction,
  isTokenPairKey,
  MvcOrderbookClient,
  parseAmountToRaw,
  resolveCancelContractSide,
  resolveOrderbookPair,
  SPACE_DECIMALS,
  type OrderbookDepthLevel,
  type OrderbookDepthSnapshot,
  type OrderbookKlineBar,
  type OrderbookLiveOrder,
  type OrderbookPairSummary,
  type OrderbookPrepareResult,
  type OrderbookRefundableFiller,
  type OrderbookRoutePlan,
  type OrderbookSignRequestItem,
  type OrderbookTradeRecord,
} from './mvcOrderbookClient';

const MIN_FILL_SATS_FLOOR = 1000n;
const MVC_DUST_SATS = 600n;
const MAX_SIGNING_STEPS = 8;
const MAX_ROUTING_BATCHES = 5;
const REFUND_BATCH_SIZE = 4;

export interface MvcOrderbookServiceDeps {
  metabotStore: MetabotStore;
  client?: MvcOrderbookClient;
  signInputs?: (
    store: MetabotStore,
    params: { metabotId: unknown; signRequests: unknown; address?: unknown },
  ) => Promise<SignMvcInputsResult>;
  getFeeRate?: () => number | undefined;
  batchDelayMs?: number;
}

export interface OrderbookPairDetailResult {
  pair: OrderbookPairSummary;
  pairLabel: string;
  baseSymbol: string;
  quoteSymbol: string;
  baseDecimals: number;
  quoteDecimals: number;
  depth: OrderbookDepthSnapshot;
  asks: Array<OrderbookDepthLevel & { humanPrice: string; humanBase: string; humanQuote: string }>;
  bids: Array<OrderbookDepthLevel & { humanPrice: string; humanBase: string; humanQuote: string }>;
  trades: Array<OrderbookTradeRecord & { humanPrice: string; humanBase: string; humanQuote: string }>;
  klines?: OrderbookKlineBar[];
  lastPriceHuman: string;
  bestBidHuman: string;
  bestAskHuman: string;
  spreadPct: string;
  volume24hBase: string;
  volume24hQuote: string;
}

export interface OrderbookQuoteResult {
  pair: OrderbookPairSummary;
  pairLabel: string;
  side: 'buy' | 'sell';
  requestedAmount: string;
  limitPrice?: string;
  plan: OrderbookRoutePlan;
  filledBase: string;
  unfilledBase: string;
  avgPriceHuman: string;
  totalQuote: string;
  feeQuote: string;
  feeSymbol: string;
  netTakerQuote: string;
  estimatedMinerFeeSats: number;
  legsCount: number;
}

export interface EnrichedOrderbookOrder {
  outpoint: string;
  txid: string;
  vout: number;
  pairKey: string;
  pairLabel: string;
  baseSymbol: string;
  quoteSymbol: string;
  humanSide: 'buy' | 'sell';
  contractSide: 'ask' | 'bid' | 'token';
  priceHuman: string;
  remainBase: string;
  remainQuote: string;
  status: string;
  isMempool: boolean;
  height: number;
  createdAt: number;
  softLocked: boolean;
  raw: OrderbookLiveOrder;
}

export interface OrderbookMyOrdersResult {
  metabotId?: number;
  botName?: string;
  address: string;
  orders: EnrichedOrderbookOrder[];
  refundableFillers: Array<OrderbookRefundableFiller & { humanAmount: string }>;
}

export interface OrderbookExecutionReceipt {
  action: 'place' | 'take' | 'cancel' | 'refund';
  pairKey?: string;
  pairLabel?: string;
  baseSymbol?: string;
  quoteSymbol?: string;
  side?: 'buy' | 'sell';
  contractType?: string;
  limitPrice?: string;
  avgPrice?: string;
  requestedAmount?: string;
  matchedAmount?: string;
  restingAmount?: string;
  totalQuote?: string;
  feeQuote?: string;
  feeSymbol?: string;
  legsCount?: number;
  outpoint?: string;
  refundedItemsCount?: number;
  refundSummary?: string;
  txids: string[];
  matchedTxids?: string[];
  restingTxids?: string[];
  verified: boolean;
  broadcasted: boolean;
  address: string;
  botName?: string;
  note?: string;
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getPairSymbolsAndDecimals(pair: OrderbookPairSummary): {
  baseSymbol: string;
  quoteSymbol: string;
  baseDecimals: number;
  quoteDecimals: number;
  isTokenPair: boolean;
  isSpaceBase: boolean;
} {
  const isTokenPair = Boolean(pair.isTokenPair || isTokenPairKey(pair.pairKey));
  const isSpaceBase = Boolean(pair.isSpaceBase);
  const baseSymbol = pair.symbol || (isSpaceBase ? 'SPACE' : 'TOKEN');
  const quoteSymbol = pair.quoteSymbol || (isTokenPair ? 'TOKEN' : 'SPACE');
  const baseDecimals = Number.isFinite(pair.decimals) ? pair.decimals : (isSpaceBase ? SPACE_DECIMALS : 8);
  const quoteDecimals = Number.isFinite(pair.quoteDecimals) ? pair.quoteDecimals! : SPACE_DECIMALS;
  return { baseSymbol, quoteSymbol, baseDecimals, quoteDecimals, isTokenPair, isSpaceBase };
}

interface PreparedDraftExecutionResult {
  draft: OrderbookPrepareResult;
  txids: string[];
  verified: boolean;
  broadcasted: boolean;
}

class OrderbookQuoteCapError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OrderbookQuoteCapError';
  }
}

export class MvcOrderbookService {
  private readonly store: MetabotStore;
  private readonly client: MvcOrderbookClient;
  private readonly signInputs: NonNullable<MvcOrderbookServiceDeps['signInputs']>;
  private readonly getFeeRate?: () => number | undefined;
  private readonly batchDelayMs: number;

  constructor(deps: MvcOrderbookServiceDeps) {
    this.store = deps.metabotStore;
    this.client = deps.client ?? new MvcOrderbookClient();
    this.signInputs = deps.signInputs ?? signMetabotMvcInputs;
    this.getFeeRate = deps.getFeeRate;
    this.batchDelayMs = deps.batchDelayMs ?? 500;
  }

  getClient(): MvcOrderbookClient {
    return this.client;
  }

  resolveBotIdentity(metabotId: number): { mvcAddress: string; botName: string } {
    const bot = this.store.getMetabotById(metabotId);
    const mvcAddress = String(bot?.mvc_address || '').trim();
    if (!mvcAddress) {
      throw new Error(`MetaBot #${metabotId} does not have an MVC wallet address.`);
    }
    const botName = String(bot?.name || '').trim() || `MetaBot #${metabotId}`;
    return { mvcAddress, botName };
  }

  async checkAddressRisk(address: string) {
    return this.client.checkMvcAddressRisk(address);
  }

  async listPairs(): Promise<{ pairs: OrderbookPairSummary[]; lastSeq: number; fetchedAt: number }> {
    const res = await this.client.fetchPairs();
    return {
      pairs: res.pairs,
      lastSeq: res.lastSeq,
      fetchedAt: Date.now(),
    };
  }

  async resolvePairOrThrow(pairInput: string): Promise<{ pair: OrderbookPairSummary; allPairs: OrderbookPairSummary[] }> {
    const { pairs } = await this.client.fetchPairs();
    const resolved = resolveOrderbookPair(pairInput, pairs);
    if (!resolved) {
      const available = pairs.map(getPairDisplayLabel).join(', ') || '(none)';
      throw new Error(`Trading pair "${pairInput}" was not found on MVC Orderbook DEX. Available pairs: ${available}`);
    }
    return { pair: resolved, allPairs: pairs };
  }

  async getPairDetail(input: {
    pair: string;
    depthLevels?: number;
    tradesLimit?: number;
    klineInterval?: string;
    klineLimit?: number;
  }): Promise<OrderbookPairDetailResult> {
    const { pair } = await this.resolvePairOrThrow(input.pair);
    const meta = getPairSymbolsAndDecimals(pair);
    const depthLevels = Math.max(1, Math.min(50, Math.floor(input.depthLevels ?? 10)));
    const tradesLimit = Math.max(1, Math.min(50, Math.floor(input.tradesLimit ?? 15)));

    const [depth, trades, klines] = await Promise.all([
      this.client.fetchDepth(pair.pairKey, DEFAULT_ORDERBOOK_PRECISION, DEFAULT_ORDERBOOK_DEPTH_LIMIT),
      this.client.fetchTrades(pair.pairKey, tradesLimit),
      input.klineInterval
        ? this.client.fetchKlines(pair.pairKey, input.klineInterval, input.klineLimit ?? 24).catch(() => undefined)
        : Promise.resolve(undefined),
    ]);

    const mapLevel = (lvl: OrderbookDepthLevel) => ({
      ...lvl,
      humanPrice: formatHumanPriceFromRaw(lvl.price, meta.baseDecimals, meta.quoteDecimals),
      humanBase: formatRawAmount(lvl.tokenAmount, meta.baseDecimals, 6),
      humanQuote: formatRawAmount(lvl.satsTotal, meta.quoteDecimals, 6),
    });

    const mappedTrades = trades.slice(0, tradesLimit).map((t) => ({
      ...t,
      humanPrice: formatHumanPriceFromRaw(t.price, meta.baseDecimals, meta.quoteDecimals),
      humanBase: formatRawAmount(t.fillToken, meta.baseDecimals, 6),
      humanQuote: formatRawAmount(t.satsAmount, meta.quoteDecimals, 6),
    }));

    const bestAskRaw = depth.bestAsk || pair.bestAsk;
    const bestBidRaw = depth.bestBid || pair.bestBid;
    const lastRaw = mappedTrades[0]?.price || pair.lastPrice || bestBidRaw || bestAskRaw;

    return {
      pair,
      pairLabel: getPairDisplayLabel(pair),
      baseSymbol: meta.baseSymbol,
      quoteSymbol: meta.quoteSymbol,
      baseDecimals: meta.baseDecimals,
      quoteDecimals: meta.quoteDecimals,
      depth,
      asks: depth.asks.slice(0, depthLevels).map(mapLevel),
      bids: depth.bids.slice(0, depthLevels).map(mapLevel),
      trades: mappedTrades,
      ...(klines ? { klines } : {}),
      lastPriceHuman: formatHumanPriceFromRaw(lastRaw, meta.baseDecimals, meta.quoteDecimals),
      bestBidHuman: formatHumanPriceFromRaw(bestBidRaw, meta.baseDecimals, meta.quoteDecimals),
      bestAskHuman: formatHumanPriceFromRaw(bestAskRaw, meta.baseDecimals, meta.quoteDecimals),
      spreadPct: formatSpreadPct(bestAskRaw, bestBidRaw),
      volume24hBase: formatRawAmount(pair.volume24hToken, meta.baseDecimals, 4),
      volume24hQuote: formatRawAmount(pair.volume24hSats, meta.quoteDecimals, 6),
    };
  }

  async quoteTake(input: {
    pair: string;
    side: 'buy' | 'sell';
    amount: string | number;
    limitPrice?: string | number;
    maxLegs?: number;
    excludeOutpoints?: string[];
  }): Promise<OrderbookQuoteResult> {
    const { pair } = await this.resolvePairOrThrow(input.pair);
    const meta = getPairSymbolsAndDecimals(pair);
    const amountRaw = parseAmountToRaw(input.amount, meta.baseDecimals);
    if (amountRaw <= 0n) {
      throw new Error(`Invalid amount "${input.amount}" for ${meta.baseSymbol}.`);
    }
    if (amountRaw > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error('Requested raw token amount exceeds safe integer range.');
    }

    let priceLimit: { maxPriceNum?: number; maxPriceDen?: number; minPriceNum?: number; minPriceDen?: number } = {};
    if (input.limitPrice !== undefined && String(input.limitPrice).trim() !== '') {
      const frac = humanPriceToContractFraction(input.limitPrice, meta.baseDecimals, meta.quoteDecimals);
      if (!frac) {
        throw new Error(`Invalid limit price "${input.limitPrice}".`);
      }
      const pNum = Number(frac.priceNum);
      const pDen = Number(frac.priceDen);
      if (!Number.isSafeInteger(pNum) || !Number.isSafeInteger(pDen)) {
        throw new Error('Limit price rational exceeds safe integer range for route quoting.');
      }
      priceLimit = input.side === 'buy'
        ? { maxPriceNum: pNum, maxPriceDen: pDen }
        : { minPriceNum: pNum, minPriceDen: pDen };
    }

    const plan = await this.client.quoteTake({
      pairKey: pair.pairKey,
      tokenCodeHash: pair.tokenCodeHash,
      tokenID: pair.tokenID,
      side: input.side,
      targetToken: Number(amountRaw),
      ...(input.maxLegs ? { maxLegs: input.maxLegs } : {}),
      ...(input.excludeOutpoints && input.excludeOutpoints.length > 0
        ? { excludeOutpoints: input.excludeOutpoints }
        : {}),
      ...priceLimit,
    });

    return {
      pair,
      pairLabel: getPairDisplayLabel(pair),
      side: input.side,
      requestedAmount: formatRawAmount(amountRaw, meta.baseDecimals, 8),
      ...(input.limitPrice !== undefined ? { limitPrice: String(input.limitPrice) } : {}),
      plan,
      filledBase: formatRawAmount(plan.filledToken, meta.baseDecimals, 8),
      unfilledBase: formatRawAmount(plan.unfilledToken, meta.baseDecimals, 8),
      avgPriceHuman: formatHumanPriceFromRaw(plan.avgPrice, meta.baseDecimals, meta.quoteDecimals),
      totalQuote: formatRawAmount(plan.totalSats, meta.quoteDecimals, 8),
      feeQuote: formatRawAmount(plan.totalFeeSats, meta.isSpaceBase ? SPACE_DECIMALS : meta.quoteDecimals, 8),
      feeSymbol: meta.isSpaceBase ? 'SPACE' : meta.quoteSymbol,
      netTakerQuote: formatRawAmount(plan.totalTakerSats, meta.quoteDecimals, 8),
      estimatedMinerFeeSats: plan.estimatedMinerFee ?? 0,
      legsCount: Array.isArray(plan.legs) ? plan.legs.length : 0,
    };
  }

  async getMyOrders(input: {
    metabotId?: number;
    address?: string;
    pair?: string;
    side?: 'ask' | 'bid';
    status?: 'open' | 'all';
    includeRefunds?: boolean;
  }): Promise<OrderbookMyOrdersResult> {
    let address = String(input.address || '').trim();
    let botName: string | undefined;
    if (!address && input.metabotId != null) {
      const id = this.resolveBotIdentity(input.metabotId);
      address = id.mvcAddress;
      botName = id.botName;
    }
    if (!address) {
      throw new Error('An active MetaBot wallet or MVC address is required to query orders.');
    }

    const { pairs } = await this.client.fetchPairs();
    const pairMap = new Map(pairs.map((p) => [p.pairKey.toLowerCase(), p]));

    let pairFilter: string | undefined;
    if (input.pair && input.pair.trim()) {
      const matched = resolveOrderbookPair(input.pair, pairs);
      pairFilter = matched?.pairKey ?? input.pair.trim();
    }

    const [rawOrders, rawRefunds] = await Promise.all([
      this.client.fetchOrders({
        address,
        pair: pairFilter,
        side: input.side,
        status: input.status ?? 'open',
      }),
      input.includeRefunds === false
        ? Promise.resolve([] as OrderbookRefundableFiller[])
        : this.client.fetchRefundableFillers(address),
    ]);

    const orders: EnrichedOrderbookOrder[] = rawOrders.map((ord) => {
      const pair = pairMap.get(ord.pairKey.toLowerCase());
      const baseSymbol = pair?.symbol || (ord.isSpaceBase ? 'SPACE' : ord.tokenID.slice(0, 6));
      const quoteSymbol = pair?.quoteSymbol || (ord.isTokenOrder || isTokenPairKey(ord.pairKey) ? 'TOKEN' : 'SPACE');
      const baseDecimals = pair?.decimals ?? 8;
      const quoteDecimals = pair?.quoteDecimals ?? SPACE_DECIMALS;
      const isCanonicalBid = ord.sideName === 'bid' || ord.side === 2;
      return {
        outpoint: ord.outpoint || `${ord.txid}:${ord.vout}`,
        txid: ord.txid,
        vout: ord.vout,
        pairKey: ord.pairKey,
        pairLabel: `${baseSymbol}/${quoteSymbol}`,
        baseSymbol,
        quoteSymbol,
        humanSide: isCanonicalBid ? 'buy' : 'sell',
        contractSide: resolveCancelContractSide(ord, pair),
        priceHuman: formatHumanPriceFromRaw(ord.price, baseDecimals, quoteDecimals),
        remainBase: formatRawAmount(ord.remainToken, baseDecimals, 6),
        remainQuote: formatRawAmount(ord.remainSats, quoteDecimals, 6),
        status: ord.status || 'open',
        isMempool: Boolean(ord.isMempool),
        height: ord.height ?? 0,
        createdAt: ord.createdAt ?? 0,
        softLocked: Boolean(ord.softLocked),
        raw: ord,
      };
    });

    const refundableFillers = rawRefunds.map((item) => ({
      ...item,
      humanAmount: formatRawAmount(item.tokenAmount, item.tokenDecimals ?? 8, 6),
    }));

    return {
      ...(input.metabotId != null ? { metabotId: input.metabotId } : {}),
      ...(botName ? { botName } : {}),
      address,
      orders,
      refundableFillers,
    };
  }

  private async executePreparedDraft(
    metabotId: number,
    mvcAddress: string,
    kind: 'place' | 'take' | 'cancel' | 'refund',
    prepareFn: () => Promise<OrderbookPrepareResult>,
    opts?: { validateDraft?: (draft: OrderbookPrepareResult) => void },
  ): Promise<PreparedDraftExecutionResult> {
    // Client-side MVC Risk Sentinel pre-check for value-moving orderbook writes
    if (kind === 'place' || kind === 'take') {
      const risk = await this.client.checkMvcAddressRisk(mvcAddress);
      if (risk.verdict === 'TAINTED') {
        throw new Error(`RISK_TAINTED: ${risk.reason || 'Wallet address flagged by MVC Risk Sentinel.'}`);
      }
    }

    let draft: OrderbookPrepareResult;
    try {
      draft = await prepareFn();
    } catch (err) {
      const formatted = formatOrderbookError(err instanceof Error ? err.message : String(err));
      throw new Error(formatted.detail && formatted.detail !== formatted.summary
        ? `${formatted.summary} (${formatted.detail})`
        : formatted.summary);
    }
    // Runs BEFORE any input is signed: an over-cap or otherwise rejected draft
    // never produces a signature (and never consumes a signing mandate).
    if (typeof opts?.validateDraft === 'function') opts.validateDraft(draft);

    let pendingReqs: OrderbookSignRequestItem[] = Array.isArray(draft.signRequests)
      ? draft.signRequests
      : [];
    let finalTxids: string[] = [];
    let verified = false;
    let broadcasted = false;

    for (let step = 0; step < MAX_SIGNING_STEPS; step += 1) {
      if (pendingReqs.length === 0) {
        throw new Error(`Orderbook ${kind} draft "${draft.draftId}" returned no signing requests.`);
      }
      // Pre-sign address binding check: refuse to sign any input belonging to another address
      for (const req of pendingReqs) {
        if (req.address && req.address.trim() !== mvcAddress) {
          throw new Error(
            `Orderbook ${kind} signRequest address mismatch (${req.address} != ${mvcAddress}); refusing to sign.`,
          );
        }
      }
      const signed = await this.signInputs(this.store, {
        metabotId,
        signRequests: pendingReqs,
        address: mvcAddress,
      });

      let fin;
      try {
        fin = await this.client.submitFinalize(kind, {
          draftId: draft.draftId,
          signatures: signed.signatures,
          broadcast: true,
        });
      } catch (err) {
        const rawErr = err instanceof Error ? err.message : String(err);
        const submitIssue = classifyOrderbookSubmit(rawErr);
        const formatted = formatOrderbookError(rawErr);
        const baseMsg = formatted.detail && formatted.detail !== formatted.summary
          ? `${formatted.summary} (${formatted.detail})`
          : formatted.summary;
        const wrapped = new Error(submitIssue && !baseMsg.includes(submitIssue) ? `${baseMsg} [${submitIssue}]` : baseMsg);
        if (submitIssue) {
          (wrapped as Error & { submitIssue?: string }).submitIssue = submitIssue;
        }
        throw wrapped;
      }

      if (
        fin.status === 'awaiting_signature'
        && Array.isArray(fin.signRequests)
        && fin.signRequests.length > 0
      ) {
        pendingReqs = fin.signRequests;
        continue;
      }

      finalTxids = Array.isArray(fin.txids) ? fin.txids : [];
      verified = Boolean(fin.verified);
      broadcasted = Boolean(fin.broadcasted);
      return { draft, txids: finalTxids, verified, broadcasted };
    }

    throw new Error(`Orderbook ${kind} exceeded maximum signing steps (${MAX_SIGNING_STEPS}).`);
  }

  async executeMarketOrder(input: {
    metabotId: number;
    pair: string;
    side: 'buy' | 'sell';
    amount: string | number;
    limitPrice?: string | number;
    maxLegs?: number;
    /** Raw rational price bound (quote raw per base raw); overrides limitPrice when present. */
    priceBoundRaw?: { kind: 'max' | 'min'; priceNum: string; priceDen: string };
    /** Ceiling for cumulative raw quote spend across all batches (buy side slippage guard). */
    maxTotalQuoteRaw?: string;
  }): Promise<OrderbookExecutionReceipt> {
    const { mvcAddress, botName } = this.resolveBotIdentity(input.metabotId);
    const { pair } = await this.resolvePairOrThrow(input.pair);
    const meta = getPairSymbolsAndDecimals(pair);
    const requestedRaw = parseAmountToRaw(input.amount, meta.baseDecimals);
    if (requestedRaw <= 0n) {
      throw new Error(`Invalid amount "${input.amount}" for ${meta.baseSymbol}.`);
    }
    if (requestedRaw > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error('Requested raw token amount exceeds safe integer range.');
    }

    let priceLimit: { maxPriceNum?: number; maxPriceDen?: number; minPriceNum?: number; minPriceDen?: number } = {};
    if (input.priceBoundRaw) {
      const pNum = BigInt(String(input.priceBoundRaw.priceNum || '').trim() || '0');
      const pDen = BigInt(String(input.priceBoundRaw.priceDen || '').trim() || '0');
      if (
        pNum <= 0n || pDen <= 0n
        || pNum > BigInt(Number.MAX_SAFE_INTEGER) || pDen > BigInt(Number.MAX_SAFE_INTEGER)
      ) {
        throw new Error('Orderbook price bound exceeds the supported integer range.');
      }
      priceLimit = input.priceBoundRaw.kind === 'max'
        ? { maxPriceNum: Number(pNum), maxPriceDen: Number(pDen) }
        : { minPriceNum: Number(pNum), minPriceDen: Number(pDen) };
    } else if (input.limitPrice !== undefined && String(input.limitPrice).trim() !== '') {
      const frac = humanPriceToContractFraction(input.limitPrice, meta.baseDecimals, meta.quoteDecimals);
      if (!frac) throw new Error(`Invalid limit price "${input.limitPrice}".`);
      const pNum = BigInt(frac.priceNum);
      const pDen = BigInt(frac.priceDen);
      if (pNum > BigInt(Number.MAX_SAFE_INTEGER) || pDen > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new Error('Limit price rational exceeds the supported integer range.');
      }
      priceLimit = input.side === 'buy'
        ? { maxPriceNum: Number(pNum), maxPriceDen: Number(pDen) }
        : { minPriceNum: Number(pNum), minPriceDen: Number(pDen) };
    }
    let maxTotalQuoteCap: bigint | null = null;
    if (input.maxTotalQuoteRaw !== undefined && input.maxTotalQuoteRaw !== null && String(input.maxTotalQuoteRaw).trim() !== '') {
      const rawCap = String(input.maxTotalQuoteRaw).trim();
      if (!/^\d+$/.test(rawCap) || BigInt(rawCap) <= 0n) {
        throw new Error('maxTotalQuoteRaw must be a positive integer string.');
      }
      maxTotalQuoteCap = BigInt(rawCap);
    }

    const feeRate = this.getFeeRate?.();
    let remainingRaw = requestedRaw;
    let totalFilledRaw = 0n;
    let totalQuoteRaw = 0n;
    let totalFeeRaw = 0n;
    let totalLegs = 0;
    const allTxids: string[] = [];
    let verified = true;
    let broadcasted = false;
    let lastAvgPrice = '—';

    for (let batchIdx = 0; batchIdx < MAX_ROUTING_BATCHES && remainingRaw > 0n; batchIdx += 1) {
      let freshPlan: OrderbookRoutePlan | null = null;
      try {
        freshPlan = await this.client.quoteTake({
          pairKey: pair.pairKey,
          tokenCodeHash: pair.tokenCodeHash,
          tokenID: pair.tokenID,
          side: input.side,
          targetToken: Number(remainingRaw),
          ...(input.maxLegs ? { maxLegs: input.maxLegs } : {}),
          ...priceLimit,
        });
      } catch (err) {
        if (batchIdx === 0) {
          throw err;
        }
        break;
      }

      if (!freshPlan || !Array.isArray(freshPlan.legs) || freshPlan.legs.length === 0 || freshPlan.filledToken <= 0) {
        if (batchIdx === 0) {
          throw new Error(
            `No fillable ${input.side === 'buy' ? 'Ask' : 'Bid'} liquidity on ${getPairDisplayLabel(pair)}.`,
          );
        }
        break;
      }

      const batchTarget = Number(remainingRaw);
      let res: PreparedDraftExecutionResult;
      try {
        res = await this.executePreparedDraft(input.metabotId, mvcAddress, 'take', () =>
          this.client.prepareTake({
            takerAddress: mvcAddress,
            pairKey: pair.pairKey,
            tokenCodeHash: pair.tokenCodeHash,
            tokenID: pair.tokenID,
            side: input.side,
            targetToken: batchTarget,
            ...(input.maxLegs ? { maxLegs: input.maxLegs } : {}),
            ...(feeRate ? { feeRate } : {}),
            ...priceLimit,
          }),
          {
            validateDraft: (draft) => {
              if (maxTotalQuoteCap === null) return;
              const planned = draft.routePlan ?? freshPlan;
              const batchQuoteSats = BigInt(Math.max(0, Math.trunc(Number(planned?.totalSats ?? 0))));
              if (totalQuoteRaw + batchQuoteSats > maxTotalQuoteCap) {
                throw new OrderbookQuoteCapError(
                  `Orderbook execution would exceed the confirmed max quote total (${(totalQuoteRaw + batchQuoteSats).toString()} > ${maxTotalQuoteCap.toString()} raw units); nothing was signed for this batch. Please re-confirm the quote.`,
                );
              }
            },
          },
        );
      } catch (err) {
        if (err instanceof OrderbookQuoteCapError) {
          if (batchIdx === 0) throw err;
          break;
        }
        throw err;
      }

      const usedPlan = res.draft.routePlan ?? freshPlan;
      const filledRaw = BigInt(usedPlan.filledToken || 0);
      totalFilledRaw += filledRaw;
      totalQuoteRaw += BigInt(usedPlan.totalSats || 0);
      totalFeeRaw += BigInt(usedPlan.totalFeeSats || 0);
      totalLegs += Array.isArray(usedPlan.legs) ? usedPlan.legs.length : 0;
      if (usedPlan.avgPrice) {
        lastAvgPrice = formatHumanPriceFromRaw(usedPlan.avgPrice, meta.baseDecimals, meta.quoteDecimals);
      }
      allTxids.push(...res.txids);
      verified = verified && res.verified;
      broadcasted = broadcasted || res.broadcasted;

      if (filledRaw <= 0n) break;
      remainingRaw = remainingRaw > filledRaw ? remainingRaw - filledRaw : 0n;
      if (remainingRaw > 0n) {
        await sleep(this.batchDelayMs);
      }
    }

    const avgPrice =
      totalFilledRaw > 0n && totalQuoteRaw > 0n
        ? formatHumanPriceFromRaw(
            (Number(totalQuoteRaw) / Number(totalFilledRaw)).toString(),
            meta.baseDecimals,
            meta.quoteDecimals,
          )
        : lastAvgPrice;

    return {
      action: 'take',
      pairKey: pair.pairKey,
      pairLabel: getPairDisplayLabel(pair),
      baseSymbol: meta.baseSymbol,
      quoteSymbol: meta.quoteSymbol,
      side: input.side,
      contractType: meta.isTokenPair
        ? 'OrderTokenV3'
        : meta.isSpaceBase
          ? input.side === 'buy' ? 'OrderBidV3' : 'OrderAskV3Guarded'
          : input.side === 'buy' ? 'OrderAskV3Guarded' : 'OrderBidV3',
      ...(input.limitPrice !== undefined ? { limitPrice: String(input.limitPrice) } : {}),
      avgPrice,
      requestedAmount: formatRawAmount(requestedRaw, meta.baseDecimals, 8),
      matchedAmount: formatRawAmount(totalFilledRaw, meta.baseDecimals, 8),
      totalQuote: formatRawAmount(totalQuoteRaw, meta.quoteDecimals, 8),
      feeQuote: formatRawAmount(totalFeeRaw, meta.isSpaceBase ? SPACE_DECIMALS : meta.quoteDecimals, 8),
      feeSymbol: meta.isSpaceBase ? 'SPACE' : meta.quoteSymbol,
      legsCount: totalLegs,
      txids: allTxids,
      matchedTxids: allTxids,
      verified,
      broadcasted,
      address: mvcAddress,
      botName,
      ...(remainingRaw > 0n
        ? {
            note: `Partially filled (${formatRawAmount(totalFilledRaw, meta.baseDecimals, 6)} / ${formatRawAmount(requestedRaw, meta.baseDecimals, 6)} ${meta.baseSymbol}); remaining orderbook depth was exhausted.`,
          }
        : {}),
    };
  }

  async placeLimitOrder(input: {
    metabotId: number;
    pair: string;
    side: 'buy' | 'sell';
    price: string | number;
    amount: string | number;
    autoMatch?: boolean;
  }): Promise<OrderbookExecutionReceipt> {
    const { mvcAddress, botName } = this.resolveBotIdentity(input.metabotId);
    const { pair } = await this.resolvePairOrThrow(input.pair);
    const meta = getPairSymbolsAndDecimals(pair);
    const requestedRaw = parseAmountToRaw(input.amount, meta.baseDecimals);
    if (requestedRaw <= 0n) {
      throw new Error(`Invalid order amount "${input.amount}" for ${meta.baseSymbol}.`);
    }
    const priceStr = String(input.price).trim();
    const frac = humanPriceToContractFraction(priceStr, meta.baseDecimals, meta.quoteDecimals);
    if (!frac) {
      throw new Error(`Invalid limit price "${input.price}" for ${getPairDisplayLabel(pair)}.`);
    }

    const feeRate = this.getFeeRate?.();
    let remainingRaw = requestedRaw;
    let matchedTotalRaw = 0n;
    let matchedQuoteRaw = 0n;
    let matchedFeeRaw = 0n;
    let matchedLegs = 0;
    const matchedTxids: string[] = [];
    let verified = true;
    let broadcasted = false;

    const canCheckCross =
      input.autoMatch !== false
      && remainingRaw <= BigInt(Number.MAX_SAFE_INTEGER)
      && BigInt(frac.priceNum) <= BigInt(Number.MAX_SAFE_INTEGER)
      && BigInt(frac.priceDen) <= BigInt(Number.MAX_SAFE_INTEGER);

    if (canCheckCross) {
      const priceLimitPayload = input.side === 'buy'
        ? { maxPriceNum: Number(frac.priceNum), maxPriceDen: Number(frac.priceDen) }
        : { minPriceNum: Number(frac.priceNum), minPriceDen: Number(frac.priceDen) };

      for (let batchIdx = 0; batchIdx < MAX_ROUTING_BATCHES && remainingRaw > 0n; batchIdx += 1) {
        let crossQuote: OrderbookRoutePlan | null = null;
        try {
          crossQuote = await this.client.quoteTake({
            pairKey: pair.pairKey,
            tokenCodeHash: pair.tokenCodeHash,
            tokenID: pair.tokenID,
            side: input.side,
            targetToken: Number(remainingRaw),
            ...priceLimitPayload,
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (/no available (buy|sell) liquidity|no fillable orders satisfy minfill\/dust/i.test(msg)) {
            break;
          }
          throw err;
        }
        if (!crossQuote || !Array.isArray(crossQuote.legs) || crossQuote.legs.length === 0 || crossQuote.filledToken <= 0) {
          break;
        }

        const batchTarget = Number(remainingRaw);
        const takeRes = await this.executePreparedDraft(input.metabotId, mvcAddress, 'take', () =>
          this.client.prepareTake({
            takerAddress: mvcAddress,
            pairKey: pair.pairKey,
            tokenCodeHash: pair.tokenCodeHash,
            tokenID: pair.tokenID,
            side: input.side,
            targetToken: batchTarget,
            ...(feeRate ? { feeRate } : {}),
            ...priceLimitPayload,
          }),
        );

        const usedPlan = takeRes.draft.routePlan ?? crossQuote;
        const filledRaw = BigInt(usedPlan.filledToken || 0);
        matchedTotalRaw += filledRaw;
        matchedQuoteRaw += BigInt(usedPlan.totalSats || 0);
        matchedFeeRaw += BigInt(usedPlan.totalFeeSats || 0);
        matchedLegs += Array.isArray(usedPlan.legs) ? usedPlan.legs.length : 0;
        matchedTxids.push(...takeRes.txids);
        verified = verified && takeRes.verified;
        broadcasted = broadcasted || takeRes.broadcasted;

        if (filledRaw <= 0n) break;
        remainingRaw = remainingRaw > filledRaw ? remainingRaw - filledRaw : 0n;
        if (remainingRaw > 0n) {
          await sleep(this.batchDelayMs);
        }
      }
    }

    if (remainingRaw <= 0n) {
      const avgPrice =
        matchedTotalRaw > 0n && matchedQuoteRaw > 0n
          ? formatHumanPriceFromRaw(
              (Number(matchedQuoteRaw) / Number(matchedTotalRaw)).toString(),
              meta.baseDecimals,
              meta.quoteDecimals,
            )
          : priceStr;
      return {
        action: 'place',
        pairKey: pair.pairKey,
        pairLabel: getPairDisplayLabel(pair),
        baseSymbol: meta.baseSymbol,
        quoteSymbol: meta.quoteSymbol,
        side: input.side,
        contractType: 'Instant Match (Smart Order Router)',
        limitPrice: priceStr,
        avgPrice,
        requestedAmount: formatRawAmount(requestedRaw, meta.baseDecimals, 8),
        matchedAmount: formatRawAmount(matchedTotalRaw, meta.baseDecimals, 8),
        restingAmount: '0',
        totalQuote: formatRawAmount(matchedQuoteRaw, meta.quoteDecimals, 8),
        feeQuote: formatRawAmount(matchedFeeRaw, meta.isSpaceBase ? SPACE_DECIMALS : meta.quoteDecimals, 8),
        feeSymbol: meta.isSpaceBase ? 'SPACE' : meta.quoteSymbol,
        legsCount: matchedLegs,
        txids: matchedTxids,
        matchedTxids,
        restingTxids: [],
        verified,
        broadcasted,
        address: mvcAddress,
        botName,
        note: 'Limit order crossed resting counterparty liquidity and filled 100% immediately.',
      };
    }

    const pNum = BigInt(frac.priceNum);
    const pDen = BigInt(frac.priceDen);
    let contractType = '';
    let restingQuoteRaw = (remainingRaw * pNum + pDen - 1n) / pDen;
    let placePayload: Parameters<MvcOrderbookClient['preparePlace']>[0] | null = null;
    let skipReason: string | null = null;

    if (meta.isTokenPair) {
      if (!pair.quoteTokenCodeHash || !pair.quoteTokenID) {
        throw new Error(`Quote token metadata is missing for FT/FT pair ${getPairDisplayLabel(pair)}.`);
      }
      contractType = 'OrderTokenV3';
      if (input.side === 'sell') {
        placePayload = {
          side: 'token',
          makerAddress: mvcAddress,
          sellTokenCodeHash: pair.tokenCodeHash,
          sellTokenID: pair.tokenID,
          buyTokenCodeHash: pair.quoteTokenCodeHash,
          buyTokenID: pair.quoteTokenID,
          sellAmount: remainingRaw.toString(),
          priceNum: frac.priceNum,
          priceDen: frac.priceDen,
          minFillAmount: '1',
          ...(feeRate ? { feeRate } : {}),
        };
      } else {
        const sellQuoteRaw = (remainingRaw * pNum + pDen - 1n) / pDen;
        restingQuoteRaw = sellQuoteRaw;
        if (sellQuoteRaw <= 0n) {
          if (matchedTotalRaw > 0n) {
            skipReason = 'Matched crossing liquidity; tiny remainder (< 1 quote raw unit) was not posted.';
          } else {
            throw new Error(`Order total in ${meta.quoteSymbol} must be positive.`);
          }
        } else {
          placePayload = {
            side: 'token',
            makerAddress: mvcAddress,
            sellTokenCodeHash: pair.quoteTokenCodeHash,
            sellTokenID: pair.quoteTokenID,
            buyTokenCodeHash: pair.tokenCodeHash,
            buyTokenID: pair.tokenID,
            sellAmount: sellQuoteRaw.toString(),
            priceNum: frac.priceDen,
            priceDen: frac.priceNum,
            minFillAmount: '1',
            ...(feeRate ? { feeRate } : {}),
          };
        }
      }
    } else if (meta.isSpaceBase) {
      const maxQuoteRaw = (remainingRaw * pNum) / pDen;
      if (maxQuoteRaw < 1n) {
        if (matchedTotalRaw > 0n) {
          skipReason = `Matched crossing liquidity; tiny remainder (< 1 raw ${meta.quoteSymbol}) was not posted.`;
        } else {
          const minBaseRaw = (pDen + pNum - 1n) / pNum;
          throw new Error(
            `At ${priceStr} ${meta.quoteSymbol}/${meta.baseSymbol}, minimum order size is ${formatRawAmount(minBaseRaw, SPACE_DECIMALS, 8)} ${meta.baseSymbol}.`,
          );
        }
      } else if (input.side === 'sell') {
        contractType = 'OrderBidV3';
        if (remainingRaw < MVC_DUST_SATS) {
          if (matchedTotalRaw > 0n) {
            skipReason = 'Matched crossing liquidity; tiny remainder (< 600 sats) was not posted.';
          } else {
            throw new Error('Order amount must be at least 600 sats (0.000006 SPACE) to satisfy MVC dust rules.');
          }
        } else {
          const dustFloorQuote = (MIN_FILL_SATS_FLOOR * pNum + pDen - 1n) / pDen;
          const clampedMinQuote = dustFloorQuote > maxQuoteRaw
            ? maxQuoteRaw
            : dustFloorQuote < 1n
              ? 1n
              : dustFloorQuote;
          placePayload = {
            side: 'bid',
            makerAddress: mvcAddress,
            tokenCodeHash: pair.tokenCodeHash,
            tokenID: pair.tokenID,
            spendSats: remainingRaw.toString(),
            priceNum: frac.priceDen,
            priceDen: frac.priceNum,
            minFillAmount: clampedMinQuote.toString(),
            ...(feeRate ? { feeRate } : {}),
          };
        }
      } else {
        contractType = 'OrderAskV3Guarded';
        const lockQuoteRaw = (remainingRaw * pNum + pDen - 1n) / pDen;
        restingQuoteRaw = lockQuoteRaw;
        const totalSpaceSats = (lockQuoteRaw * pDen + pNum - 1n) / pNum;
        if (totalSpaceSats < MVC_DUST_SATS) {
          if (matchedTotalRaw > 0n) {
            skipReason = 'Matched crossing liquidity; tiny remainder (< 600 sats) was not posted.';
          } else {
            throw new Error('Order total must be at least 600 sats (0.000006 SPACE) to satisfy MVC dust rules.');
          }
        } else {
          const dustFloorQuote = (MIN_FILL_SATS_FLOOR * pNum + pDen - 1n) / pDen;
          const clampedMinQuote = dustFloorQuote > lockQuoteRaw
            ? lockQuoteRaw
            : dustFloorQuote < 1n
              ? 1n
              : dustFloorQuote;
          placePayload = {
            side: 'ask',
            makerAddress: mvcAddress,
            tokenCodeHash: pair.tokenCodeHash,
            tokenID: pair.tokenID,
            tokenAmount: lockQuoteRaw.toString(),
            priceNum: frac.priceDen,
            priceDen: frac.priceNum,
            minFillAmount: clampedMinQuote.toString(),
            ...(feeRate ? { feeRate } : {}),
          };
        }
      }
    } else if (input.side === 'sell') {
      contractType = 'OrderAskV3Guarded';
      const dustFloorToken = (MIN_FILL_SATS_FLOOR * pDen + pNum - 1n) / pNum;
      const minFillRaw = dustFloorToken > remainingRaw
        ? remainingRaw
        : dustFloorToken < 1n
          ? 1n
          : dustFloorToken;
      placePayload = {
        side: 'ask',
        makerAddress: mvcAddress,
        tokenCodeHash: pair.tokenCodeHash,
        tokenID: pair.tokenID,
        tokenAmount: remainingRaw.toString(),
        priceNum: frac.priceNum,
        priceDen: frac.priceDen,
        minFillAmount: minFillRaw.toString(),
        ...(feeRate ? { feeRate } : {}),
      };
    } else {
      contractType = 'OrderBidV3';
      const spendSats = (remainingRaw * pNum + pDen - 1n) / pDen;
      restingQuoteRaw = spendSats;
      if (spendSats < MVC_DUST_SATS) {
        if (matchedTotalRaw > 0n) {
          skipReason = 'Matched crossing liquidity; tiny remainder (< 600 sats) was not posted.';
        } else {
          throw new Error('Order total must be at least 600 sats to satisfy MVC dust rules.');
        }
      } else {
        const maxTokenForBid = (spendSats * pDen) / pNum;
        const dustFloorToken = (MIN_FILL_SATS_FLOOR * pDen + pNum - 1n) / pNum;
        const clampedMinToken = dustFloorToken > maxTokenForBid
          ? (maxTokenForBid > 0n ? maxTokenForBid : 1n)
          : dustFloorToken < 1n
            ? 1n
            : dustFloorToken;
        placePayload = {
          side: 'bid',
          makerAddress: mvcAddress,
          tokenCodeHash: pair.tokenCodeHash,
          tokenID: pair.tokenID,
          spendSats: spendSats.toString(),
          priceNum: frac.priceNum,
          priceDen: frac.priceDen,
          minFillAmount: clampedMinToken.toString(),
          ...(feeRate ? { feeRate } : {}),
        };
      }
    }

    if (!placePayload) {
      return {
        action: 'place',
        pairKey: pair.pairKey,
        pairLabel: getPairDisplayLabel(pair),
        baseSymbol: meta.baseSymbol,
        quoteSymbol: meta.quoteSymbol,
        side: input.side,
        contractType: 'Instant Match (Smart Order Router)',
        limitPrice: priceStr,
        requestedAmount: formatRawAmount(requestedRaw, meta.baseDecimals, 8),
        matchedAmount: formatRawAmount(matchedTotalRaw, meta.baseDecimals, 8),
        restingAmount: '0',
        totalQuote: formatRawAmount(matchedQuoteRaw, meta.quoteDecimals, 8),
        feeQuote: formatRawAmount(matchedFeeRaw, meta.isSpaceBase ? SPACE_DECIMALS : meta.quoteDecimals, 8),
        feeSymbol: meta.isSpaceBase ? 'SPACE' : meta.quoteSymbol,
        legsCount: matchedLegs,
        txids: matchedTxids,
        matchedTxids,
        restingTxids: [],
        verified,
        broadcasted,
        address: mvcAddress,
        botName,
        note: skipReason ?? undefined,
      };
    }

    const placeRes = await this.executePreparedDraft(input.metabotId, mvcAddress, 'place', () =>
      this.client.preparePlace(placePayload!),
    );

    const allTxids = [...matchedTxids, ...placeRes.txids];
    const combinedQuoteRaw = matchedQuoteRaw + restingQuoteRaw;

    return {
      action: 'place',
      pairKey: pair.pairKey,
      pairLabel: getPairDisplayLabel(pair),
      baseSymbol: meta.baseSymbol,
      quoteSymbol: meta.quoteSymbol,
      side: input.side,
      contractType,
      limitPrice: priceStr,
      requestedAmount: formatRawAmount(requestedRaw, meta.baseDecimals, 8),
      matchedAmount: formatRawAmount(matchedTotalRaw, meta.baseDecimals, 8),
      restingAmount: formatRawAmount(remainingRaw, meta.baseDecimals, 8),
      totalQuote: formatRawAmount(combinedQuoteRaw, meta.quoteDecimals, 8),
      ...(matchedFeeRaw > 0n
        ? {
            feeQuote: formatRawAmount(matchedFeeRaw, meta.isSpaceBase ? SPACE_DECIMALS : meta.quoteDecimals, 8),
            feeSymbol: meta.isSpaceBase ? 'SPACE' : meta.quoteSymbol,
          }
        : {}),
      ...(matchedLegs > 0 ? { legsCount: matchedLegs } : {}),
      txids: allTxids,
      matchedTxids,
      restingTxids: placeRes.txids,
      verified: verified && placeRes.verified,
      broadcasted: broadcasted || placeRes.broadcasted,
      address: mvcAddress,
      botName,
      note:
        matchedTotalRaw > 0n
          ? `Matched ${formatRawAmount(matchedTotalRaw, meta.baseDecimals, 6)} ${meta.baseSymbol} immediately and posted ${formatRawAmount(remainingRaw, meta.baseDecimals, 6)} ${meta.baseSymbol} as a resting ${contractType} limit order (0% maker fee).`
          : `Resting ${contractType} limit order posted on-chain (0% maker fee, partial fill enabled).`,
    };
  }

  async cancelOrder(input: {
    metabotId: number;
    outpoint?: string;
    orderTxid?: string;
    orderVout?: number;
  }): Promise<OrderbookExecutionReceipt> {
    const { mvcAddress, botName } = this.resolveBotIdentity(input.metabotId);

    let txid = String(input.orderTxid || '').trim();
    let vout = input.orderVout;
    if (input.outpoint && input.outpoint.includes(':')) {
      const [parsedTxid, parsedVout] = input.outpoint.trim().split(':');
      txid = txid || parsedTxid.trim();
      if (vout === undefined && /^\d+$/.test(parsedVout.trim())) {
        vout = Number(parsedVout.trim());
      }
    }
    if (!txid) {
      throw new Error('order_txid or outpoint ("<txid>:<vout>") is required to cancel an order.');
    }

    const myOrders = await this.getMyOrders({
      metabotId: input.metabotId,
      status: 'open',
      includeRefunds: false,
    });
    const matched = myOrders.orders.find(
      (o) => o.txid.toLowerCase() === txid.toLowerCase() && (vout === undefined || o.vout === vout),
    );
    if (!matched) {
      throw new Error(
        `Open order ${txid}${vout !== undefined ? `:${vout}` : ''} was not found for MetaBot wallet ${mvcAddress}. It may already be filled or cancelled.`,
      );
    }

    const feeRate = this.getFeeRate?.();
    const res = await this.executePreparedDraft(input.metabotId, mvcAddress, 'cancel', () =>
      this.client.prepareCancel({
        makerAddress: mvcAddress,
        side: matched.contractSide,
        orderTxid: matched.txid,
        orderVout: matched.vout,
        ...(matched.raw.tokenTxid ? { tokenTxid: matched.raw.tokenTxid } : {}),
        ...(typeof matched.raw.tokenVout === 'number' && matched.raw.tokenVout >= 0
          ? { tokenVout: matched.raw.tokenVout }
          : {}),
        ...(feeRate ? { feeRate } : {}),
      }),
    );

    const contractType =
      matched.contractSide === 'token'
        ? 'OrderTokenV3'
        : matched.contractSide === 'ask'
          ? 'OrderAskV3Guarded'
          : 'OrderBidV3';

    return {
      action: 'cancel',
      pairKey: matched.pairKey,
      pairLabel: matched.pairLabel,
      baseSymbol: matched.baseSymbol,
      quoteSymbol: matched.quoteSymbol,
      side: matched.humanSide,
      contractType,
      limitPrice: matched.priceHuman,
      restingAmount: matched.remainBase,
      totalQuote: matched.remainQuote,
      outpoint: matched.outpoint,
      txids: res.txids,
      verified: res.verified,
      broadcasted: res.broadcasted,
      address: mvcAddress,
      botName,
      note: `Cancelled ${contractType} order ${matched.outpoint} and unlocked remaining funds back to ${mvcAddress}.`,
    };
  }

  async refundFillers(input: {
    metabotId: number;
    fillerOutpoints?: string[];
  }): Promise<OrderbookExecutionReceipt> {
    const { mvcAddress, botName } = this.resolveBotIdentity(input.metabotId);
    const allFillers = await this.client.fetchRefundableFillers(mvcAddress);

    const filterSet = Array.isArray(input.fillerOutpoints) && input.fillerOutpoints.length > 0
      ? new Set(input.fillerOutpoints.map((x) => x.trim().toLowerCase()))
      : null;

    const selected = filterSet
      ? allFillers.filter((it) => {
          const outpoint = `${it.fillerTxid}:${it.fillerVout}`.toLowerCase();
          return filterSet.has(outpoint) || filterSet.has(it.fillerTxid.toLowerCase());
        })
      : allFillers;

    if (selected.length === 0) {
      throw new Error(`No refundable stranded escrow fillers found for ${mvcAddress}.`);
    }

    const totals = new Map<string, { symbol: string; decimals: number; raw: bigint }>();
    for (const item of selected) {
      const key = `${item.tokenCodeHash}:${item.tokenID}`.toLowerCase();
      const prev = totals.get(key) ?? {
        symbol: item.tokenSymbol || 'TOKEN',
        decimals: item.tokenDecimals ?? 8,
        raw: 0n,
      };
      prev.raw += BigInt(item.tokenAmount || '0');
      totals.set(key, prev);
    }
    const refundSummary = Array.from(totals.values())
      .map((t) => `${formatRawAmount(t.raw, t.decimals, 6)} ${t.symbol}`)
      .join(' + ');

    const feeRate = this.getFeeRate?.();
    const allTxids: string[] = [];
    let verified = true;
    let broadcasted = false;
    const totalBatches = Math.ceil(selected.length / REFUND_BATCH_SIZE);

    for (let b = 0; b < totalBatches; b += 1) {
      const batch = selected.slice(b * REFUND_BATCH_SIZE, (b + 1) * REFUND_BATCH_SIZE);
      const res = await this.executePreparedDraft(input.metabotId, mvcAddress, 'refund', () =>
        this.client.prepareRefund({
          takerAddress: mvcAddress,
          items: batch.map((it) => ({
            kind: it.kind,
            fillerTxid: it.fillerTxid,
            fillerVout: it.fillerVout,
            tokenTxid: it.tokenTxid,
            tokenVout: it.tokenVout,
          })),
          ...(feeRate ? { feeRate } : {}),
        }),
      );
      allTxids.push(...res.txids);
      verified = verified && res.verified;
      broadcasted = broadcasted || res.broadcasted;
      if (b + 1 < totalBatches) {
        await sleep(this.batchDelayMs);
      }
    }

    return {
      action: 'refund',
      contractType: 'Escrow OP_REFUND',
      refundedItemsCount: selected.length,
      refundSummary,
      txids: allTxids,
      verified,
      broadcasted,
      address: mvcAddress,
      botName,
      note: `Reclaimed ${refundSummary} from ${selected.length} stranded escrow filler(s) back to ${mvcAddress}.`,
    };
  }

  /**
   * Batch cancel all open orders owned by this MetaBot (optionally filtered to one pair).
   */
  async cancelAllOrders(input: {
    metabotId: number;
    pair?: string;
  }): Promise<{
    address: string;
    botName: string;
    canceledCount: number;
    txids: string[];
    errors: string[];
    pairLabel?: string;
  }> {
    const { mvcAddress, botName } = this.resolveBotIdentity(input.metabotId);
    const my = await this.getMyOrders({
      metabotId: input.metabotId,
      pair: input.pair,
      status: 'open',
      includeRefunds: false,
    });
    if (my.orders.length === 0) {
      return { address: mvcAddress, botName, canceledCount: 0, txids: [], errors: [] };
    }
    const txids: string[] = [];
    const errors: string[] = [];
    let canceledCount = 0;
    for (let i = 0; i < my.orders.length; i += 1) {
      const ord = my.orders[i];
      try {
        const res = await this.cancelOrder({ metabotId: input.metabotId, outpoint: ord.outpoint });
        canceledCount += 1;
        txids.push(...res.txids);
      } catch (err) {
        errors.push(`${ord.outpoint}: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (i + 1 < my.orders.length) {
        await sleep(this.batchDelayMs);
      }
    }
    return {
      address: mvcAddress,
      botName,
      canceledCount,
      txids,
      errors,
      ...(my.orders[0]?.pairLabel && input.pair ? { pairLabel: my.orders[0].pairLabel } : {}),
    };
  }

  /**
   * Query this MetaBot's executed Orderbook V3 trades on a pair (maker or taker)
   * along with aggregate volume stats.
   */
  async getMyTrades(input: {
    metabotId: number;
    pair: string;
    limit?: number;
  }): Promise<{
    pair: OrderbookPairSummary;
    pairLabel: string;
    baseSymbol: string;
    quoteSymbol: string;
    address: string;
    trades: Array<
      OrderbookTradeRecord & {
        mySide: 'buy' | 'sell';
        humanPrice: string;
        humanBase: string;
        humanQuote: string;
      }
    >;
    totalBaseVolume: string;
    totalQuoteVolume: string;
  }> {
    const { mvcAddress } = this.resolveBotIdentity(input.metabotId);
    const { pair } = await this.resolvePairOrThrow(input.pair);
    const meta = getPairSymbolsAndDecimals(pair);
    const addrLower = mvcAddress.toLowerCase();
    const rawTrades = await this.client.fetchTrades(pair.pairKey, Math.max(50, Math.min(200, input.limit ?? 50)));
    let totalBaseRaw = 0n;
    let totalQuoteRaw = 0n;
    const mine = rawTrades
      .filter(
        (t) =>
          (t.makerAddr && t.makerAddr.toLowerCase() === addrLower) ||
          (t.takerAddr && t.takerAddr.toLowerCase() === addrLower),
      )
      .slice(0, input.limit ?? 30)
      .map((t) => {
        const isTaker = Boolean(t.takerAddr && t.takerAddr.toLowerCase() === addrLower);
        const mySide: 'buy' | 'sell' = isTaker ? t.side : t.side === 'buy' ? 'sell' : 'buy';
        totalBaseRaw += BigInt(Math.max(0, Math.round(t.fillToken || 0)));
        totalQuoteRaw += BigInt(Math.max(0, Math.round(t.satsAmount || 0)));
        return {
          ...t,
          mySide,
          humanPrice: formatHumanPriceFromRaw(t.price, meta.baseDecimals, meta.quoteDecimals),
          humanBase: formatRawAmount(t.fillToken, meta.baseDecimals, 6),
          humanQuote: formatRawAmount(t.satsAmount, meta.quoteDecimals, 6),
        };
      });
    return {
      pair,
      pairLabel: getPairDisplayLabel(pair),
      baseSymbol: meta.baseSymbol,
      quoteSymbol: meta.quoteSymbol,
      address: mvcAddress,
      trades: mine,
      totalBaseVolume: formatRawAmount(totalBaseRaw, meta.baseDecimals, 6),
      totalQuoteVolume: formatRawAmount(totalQuoteRaw, meta.quoteDecimals, 6),
    };
  }
}
