/**
 * High-level MVC Orderbook V3 DEX service for IDBots.
 *
 * Orchestrates live market queries, Smart Order Router quotes, limit-order
 * crossing auto-match + resting placement across all 3 pair orientations
 * (FT/SPACE, SPACE/QuoteFT, FT/FT), market sweeps, order cancellation, and
 * stranded escrow OP_REFUND — signing every input locally via `signMetabotMvcInputs`.
 */

import { mvc, FROZEN_FT_V3_CODEHASHES } from 'meta-contract';
import type { MetabotStore } from '../metabotStore';
import { assertChainWriteAllowed } from '../libs/runtimeDataPaths';
import { signMetabotMvcInputs, type SignMvcInputsResult } from './mvcInputSigner';
// eslint-disable-next-line @typescript-eslint/no-var-requires
const mcp02TokenProto = require('meta-contract/dist/mcp02/contract-proto/token.proto.js') as {
  getContractCodeHash: (scriptBuf: Buffer) => string;
  getTokenAddress: (scriptBuf: Buffer) => string;
};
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
const MAX_ORDERBOOK_DRAFT_TXS = 12;
const MAX_ORDERBOOK_MINER_FEE_ALLOWANCE_SATS = 5_000_000n; // 0.05 SPACE cumulative miner-fee ceiling across a draft
const ORDERBOOK_ALLOWED_SIGTYPES = new Set<number>([
  0x41, // SIGHASH_ALL | SIGHASH_FORKID
  0xc1, // SIGHASH_ALL | SIGHASH_FORKID | SIGHASH_ANYONECANPAY
]);
const OB_OFFICIAL_FT_V3_CODEHASH = String(FROZEN_FT_V3_CODEHASHES.tokenCodeHash || '').toLowerCase();
const OB_OFFICIAL_FT_HELPER_CODEHASHES = new Set<string>([
  ...FROZEN_FT_V3_CODEHASHES.transferCheckCodeHashArray.map((h: string) => h.toLowerCase()),
  ...FROZEN_FT_V3_CODEHASHES.unlockContractCodeHashArray.map((h: string) => h.toLowerCase()),
]);

function isObOpReturn(scriptBuf: Buffer): boolean {
  return (
    (scriptBuf.length > 0 && scriptBuf[0] === 0x6a)
    || (scriptBuf.length > 1 && scriptBuf[0] === 0x00 && scriptBuf[1] === 0x6a)
  );
}

function findObCodeOpReturnOffset(scriptBuf: Buffer): number {
  let pos = 0;
  while (pos < scriptBuf.length) {
    const op = scriptBuf[pos];
    if (op === 0x6a) return pos;
    if (op >= 0x01 && op <= 0x4b) pos += 1 + op;
    else if (op === 0x4c) {
      if (pos + 2 > scriptBuf.length) return -1;
      pos += 2 + scriptBuf[pos + 1];
    } else if (op === 0x4d) {
      if (pos + 3 > scriptBuf.length) return -1;
      pos += 3 + scriptBuf.readUInt16LE(pos + 1);
    } else if (op === 0x4e) {
      if (pos + 5 > scriptBuf.length) return -1;
      pos += 5 + scriptBuf.readUInt32LE(pos + 1);
    } else {
      pos += 1;
    }
  }
  return -1;
}

function isObDirectExternalScript(
  scriptBuf: Buffer,
  ownP2pkh: Buffer,
  ownHash160: Buffer,
  ownHash160Hex: string,
  batchContractHashes: Set<string>,
): boolean {
  if (scriptBuf.equals(ownP2pkh)) return false;
  if (scriptBuf.length === 0) return true;
  const firstOp = scriptBuf[0];
  const lastOp = scriptBuf[scriptBuf.length - 1];
  if (
    (scriptBuf.length === 25 && scriptBuf[0] === 0x76 && scriptBuf[1] === 0xa9 && scriptBuf[2] === 0x14 && scriptBuf[23] === 0x88 && scriptBuf[24] === 0xac)
    || (scriptBuf.length === 23 && scriptBuf[0] === 0xa9 && scriptBuf[1] === 0x14 && scriptBuf[22] === 0x87)
    || (scriptBuf.length === 35 && scriptBuf[0] === 0x21 && scriptBuf[34] === 0xac)
    || (scriptBuf.length === 67 && scriptBuf[0] === 0x41 && scriptBuf[66] === 0xac)
    || lastOp === 0xae
    || lastOp === 0xaf
    || firstOp === 0x61
    || firstOp === 0xb0
    || (firstOp >= 0xb3 && firstOp <= 0xb9)
    || firstOp === 0x51
    || firstOp === 0x4f
  ) {
    return true;
  }
  try {
    const codeHash = String(mcp02TokenProto.getContractCodeHash(scriptBuf) || '').toLowerCase();
    if (codeHash === OB_OFFICIAL_FT_V3_CODEHASH) {
      const tokenAddr = String(mcp02TokenProto.getTokenAddress(scriptBuf) || '').toLowerCase();
      return !(tokenAddr === ownHash160Hex || batchContractHashes.has(tokenAddr));
    }
  } catch {
    // Non-FT script
  }
  const opReturnPos = findObCodeOpReturnOffset(scriptBuf);
  if (scriptBuf.length < 80 || opReturnPos < 20) return true;
  const codeHash = mvc.crypto.Hash.sha256ripemd160(scriptBuf.subarray(0, opReturnPos)).toString('hex').toLowerCase();
  if (OB_OFFICIAL_FT_HELPER_CODEHASHES.has(codeHash)) return false;
  return !scriptBuf.includes(ownHash160);
}

interface OrderbookDraftAuditState {
  seenTxHex: Set<string>;
  cumulativeNonSelfOutflowSats: bigint;
  cumulativeNetBotSpendSats: bigint;
}

export function auditOrderbookSignStep(params: {
  kind: 'place' | 'take' | 'cancel' | 'refund';
  mvcAddress: string;
  signRequests: OrderbookSignRequestItem[];
  maxNonSelfOutflowSats: bigint;
  allowExternalDirectPayment: boolean;
  state: OrderbookDraftAuditState;
}): void {
  const ownP2pkh = mvc.Script.buildPublicKeyHashOut(params.mvcAddress).toBuffer();
  const ownHash160 = ownP2pkh.subarray(3, 23);
  const ownHash160Hex = ownHash160.toString('hex').toLowerCase();

  const parsedStep: Array<{
    req: OrderbookSignRequestItem;
    canonicalHex: string;
    tx: mvc.Transaction;
  }> = [];

  for (let idx = 0; idx < params.signRequests.length; idx += 1) {
    const req = params.signRequests[idx];
    if (req.address && req.address.trim() !== params.mvcAddress) {
      throw new Error(
        `Orderbook ${params.kind} signRequest address mismatch (${req.address} != ${params.mvcAddress}); refusing to sign.`,
      );
    }
    const sigtype = req.sigtype;
    if (typeof sigtype !== 'number' || !ORDERBOOK_ALLOWED_SIGTYPES.has(sigtype)) {
      throw new Error(
        `Orderbook ${params.kind} signRequest[${idx}] has unsupported or unsafe sigtype (${String(sigtype)}); refusing to sign.`,
      );
    }
    const rawHex = String(req.txHex ?? '').trim();
    if (!rawHex || rawHex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(rawHex)) {
      throw new Error(`Orderbook ${params.kind} signRequest[${idx}] is missing a valid raw txHex; refusing to sign.`);
    }
    let tx: mvc.Transaction;
    try {
      tx = new mvc.Transaction(rawHex);
    } catch {
      throw new Error(`Orderbook ${params.kind} signRequest[${idx}] contains an unparseable MVC transaction; refusing to sign.`);
    }
    const canonicalHex = tx.uncheckedSerialize().toLowerCase();
    if (canonicalHex !== rawHex.toLowerCase()) {
      throw new Error(`Orderbook ${params.kind} signRequest[${idx}] txHex is non-canonical or has trailing bytes; refusing to sign.`);
    }
    if (!Number.isInteger(tx.version) || tx.version < 10) {
      throw new Error(`Orderbook ${params.kind} signRequest[${idx}] has unsupported MVC tx version (${tx.version}); refusing to sign.`);
    }
    if (!Number.isInteger(req.inputIndex) || req.inputIndex < 0 || req.inputIndex >= tx.inputs.length) {
      throw new Error(`Orderbook ${params.kind} signRequest[${idx}] inputIndex (${req.inputIndex}) is out of bounds; refusing to sign.`);
    }
    if (!Array.isArray(tx.outputs) || tx.outputs.length === 0) {
      throw new Error(`Orderbook ${params.kind} signRequest[${idx}] transaction has no outputs; refusing to sign.`);
    }
    parsedStep.push({ req, canonicalHex, tx });
  }

  // Collect verified maker-bound contract hashes across this signing step so
  // legitimate Orderbook FT escrow locks in the same step pass maker audits.
  const batchContractHashes = new Set<string>();
  const stepUniqueTxs = new Map<string, { tx: mvc.Transaction; signedInputSats: bigint; seenInputIndices: Set<number> }>();
  for (const item of parsedStep) {
    let entry = stepUniqueTxs.get(item.canonicalHex);
    if (!entry) {
      entry = { tx: item.tx, signedInputSats: 0n, seenInputIndices: new Set<number>() };
      stepUniqueTxs.set(item.canonicalHex, entry);
      for (const out of item.tx.outputs) {
        const sb = out?.script?.toBuffer?.();
        if (!sb || sb.equals(ownP2pkh) || isObOpReturn(sb)) continue;
        const opRet = findObCodeOpReturnOffset(sb);
        if (sb.length >= 500 && opRet >= 200 && sb.includes(ownHash160)) {
          batchContractHashes.add(mvc.crypto.Hash.sha256ripemd160(sb).toString('hex').toLowerCase());
          batchContractHashes.add(mvc.crypto.Hash.sha256ripemd160(sb.subarray(0, opRet)).toString('hex').toLowerCase());
        }
      }
    }
    if (!entry.seenInputIndices.has(item.req.inputIndex)) {
      entry.seenInputIndices.add(item.req.inputIndex);
      if (typeof item.req.satoshis === 'number' && Number.isSafeInteger(item.req.satoshis) && item.req.satoshis > 0) {
        entry.signedInputSats += BigInt(item.req.satoshis);
      }
    }
  }

  for (const [canonicalHex, entry] of stepUniqueTxs.entries()) {
    if (params.state.seenTxHex.has(canonicalHex)) continue;
    params.state.seenTxHex.add(canonicalHex);
    if (params.state.seenTxHex.size > MAX_ORDERBOOK_DRAFT_TXS) {
      throw new Error(
        `Orderbook ${params.kind} draft exceeds maximum unique transactions (${MAX_ORDERBOOK_DRAFT_TXS}); refusing to sign.`,
      );
    }

    let ownOutputSats = 0n;
    let txNonSelfOutflowSats = 0n;
    for (let outIdx = 0; outIdx < entry.tx.outputs.length; outIdx += 1) {
      const output = entry.tx.outputs[outIdx];
      const scriptBuf = output?.script?.toBuffer?.();
      if (!scriptBuf) {
        throw new Error(`Orderbook ${params.kind} tx output[${outIdx}] has unreadable script; refusing to sign.`);
      }
      const satVal = Number(output.satoshis);
      if (!Number.isSafeInteger(satVal) || satVal < 0) {
        throw new Error(`Orderbook ${params.kind} tx output[${outIdx}] has invalid satoshis; refusing to sign.`);
      }
      const sats = BigInt(satVal);
      if (scriptBuf.equals(ownP2pkh)) {
        ownOutputSats += sats;
        continue;
      }
      if (isObOpReturn(scriptBuf) && sats === 0n) {
        continue;
      }
      txNonSelfOutflowSats += sats;
      if (
        !params.allowExternalDirectPayment
        && isObDirectExternalScript(scriptBuf, ownP2pkh, ownHash160, ownHash160Hex, batchContractHashes)
      ) {
        throw new Error(
          `Orderbook ${params.kind} tx output[${outIdx}] pays an unauthorized external destination (${sats.toString()} sats); refusing to sign.`,
        );
      }
    }

    params.state.cumulativeNonSelfOutflowSats += txNonSelfOutflowSats;
    if (entry.signedInputSats > ownOutputSats) {
      params.state.cumulativeNetBotSpendSats += entry.signedInputSats - ownOutputSats;
    }

    if (params.state.cumulativeNonSelfOutflowSats > params.maxNonSelfOutflowSats) {
      throw new Error(
        `Orderbook ${params.kind} cumulative non-self SPACE outflow (${params.state.cumulativeNonSelfOutflowSats.toString()} sats) exceeds pre-sign safety ceiling (${params.maxNonSelfOutflowSats.toString()} sats); refusing to sign.`,
      );
    }
    const maxNetSpend = params.maxNonSelfOutflowSats + MAX_ORDERBOOK_MINER_FEE_ALLOWANCE_SATS;
    if (params.state.cumulativeNetBotSpendSats > maxNetSpend) {
      throw new Error(
        `Orderbook ${params.kind} cumulative net wallet SPACE spend (${params.state.cumulativeNetBotSpendSats.toString()} sats) exceeds pre-sign ceiling (${maxNetSpend.toString()} sats); refusing to sign.`,
      );
    }
  }
}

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
    opts?: {
      validateDraft?: (draft: OrderbookPrepareResult) => void;
      resolveMaxNonSelfOutflowSats?: (draft: OrderbookPrepareResult) => bigint;
    },
  ): Promise<PreparedDraftExecutionResult> {
    assertChainWriteAllowed();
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

    const maxNonSelfOutflowSats = opts?.resolveMaxNonSelfOutflowSats
      ? opts.resolveMaxNonSelfOutflowSats(draft)
      : kind === 'cancel'
        ? 100_000n
        : kind === 'refund'
          ? 250_000n
          : 500_000n;
    const auditState: OrderbookDraftAuditState = {
      seenTxHex: new Set<string>(),
      cumulativeNonSelfOutflowSats: 0n,
      cumulativeNetBotSpendSats: 0n,
    };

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
      // Pre-sign raw MVC transaction audit: verify v10 canonical tx, safe sigtype,
      // address binding, maker/cancel/refund external-output prohibition, and SPACE ceilings.
      auditOrderbookSignStep({
        kind,
        mvcAddress,
        signRequests: pendingReqs,
        maxNonSelfOutflowSats,
        allowExternalDirectPayment: kind === 'take',
        state: auditState,
      });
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
            resolveMaxNonSelfOutflowSats: (draft) => {
              const planned = draft.routePlan ?? freshPlan;
              const legsCount = BigInt(Math.max(1, Array.isArray(planned?.legs) ? planned.legs.length : 1));
              const feeSats = BigInt(Math.max(0, Math.trunc(Number(planned?.totalFeeSats ?? 0))));
              const minerFee = BigInt(Math.max(0, Math.trunc(Number(planned?.estimatedMinerFee ?? 0))));
              const dustAllowance = 500_000n + legsCount * 20_000n;
              const paysSpace =
                (!meta.isTokenPair && !meta.isSpaceBase && input.side === 'buy')
                || (meta.isSpaceBase && input.side === 'sell');
              if (!paysSpace) {
                return feeSats + minerFee + dustAllowance;
              }
              const plannedSpacePrincipal = meta.isSpaceBase
                ? BigInt(Math.max(0, Math.trunc(Number(planned?.filledToken ?? remainingRaw))))
                : BigInt(Math.max(0, Math.trunc(Number(planned?.totalTakerSats ?? planned?.totalSats ?? 0))));
              const remainingQuoteCap = maxTotalQuoteCap !== null && !meta.isSpaceBase
                ? (maxTotalQuoteCap > totalQuoteRaw ? maxTotalQuoteCap - totalQuoteRaw : 0n)
                : null;
              const boundedPrincipal = remainingQuoteCap !== null && remainingQuoteCap < plannedSpacePrincipal
                ? remainingQuoteCap
                : plannedSpacePrincipal;
              return boundedPrincipal + feeSats + minerFee + dustAllowance;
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
          {
            resolveMaxNonSelfOutflowSats: (draft) => {
              const planned = draft.routePlan ?? crossQuote;
              const legsCount = BigInt(Math.max(1, Array.isArray(planned?.legs) ? planned.legs.length : 1));
              const feeSats = BigInt(Math.max(0, Math.trunc(Number(planned?.totalFeeSats ?? 0))));
              const minerFee = BigInt(Math.max(0, Math.trunc(Number(planned?.estimatedMinerFee ?? 0))));
              const dustAllowance = 500_000n + legsCount * 20_000n;
              const paysSpace =
                (!meta.isTokenPair && !meta.isSpaceBase && input.side === 'buy')
                || (meta.isSpaceBase && input.side === 'sell');
              if (!paysSpace) {
                return feeSats + minerFee + dustAllowance;
              }
              const limitBoundSpace = meta.isSpaceBase
                ? remainingRaw
                : (remainingRaw * BigInt(frac.priceNum) + BigInt(frac.priceDen) - 1n) / BigInt(frac.priceDen);
              const plannedSpace = meta.isSpaceBase
                ? BigInt(Math.max(0, Math.trunc(Number(planned?.filledToken ?? remainingRaw))))
                : BigInt(Math.max(0, Math.trunc(Number(planned?.totalTakerSats ?? planned?.totalSats ?? 0))));
              const boundedPrincipal = plannedSpace <= limitBoundSpace ? plannedSpace : limitBoundSpace;
              return boundedPrincipal + feeSats + minerFee + dustAllowance;
            },
          },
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

    const placeMaxNonSelfOutflowSats =
      placePayload.side === 'bid' && 'spendSats' in placePayload
        ? BigInt(placePayload.spendSats) + 500_000n
        : 500_000n;
    const placeRes = await this.executePreparedDraft(
      input.metabotId,
      mvcAddress,
      'place',
      () => this.client.preparePlace(placePayload!),
      { resolveMaxNonSelfOutflowSats: () => placeMaxNonSelfOutflowSats },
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
