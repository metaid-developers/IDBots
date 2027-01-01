/**
 * HTTP client and contract math helpers for the MetaID Market MVC Orderbook V3 DEX
 * (`https://api.metaid.market/api-market/api/v1/orderbook`).
 *
 * Pure Node/TypeScript with zero Electron dependencies so unit tests and headless
 * services can import and verify it directly.
 */

import crypto from 'node:crypto';
import Decimal from 'decimal.js';
import { isMvcFtV3CodeHash, MVC_FT_V3_TOKEN_CODEHASH as MVC_FT_V3_CODEHASH } from '../libs/mvcFtV3';

export const DEFAULT_MVC_ORDERBOOK_API_BASE =
  'https://api.metaid.market/api-market/api/v1/orderbook';
export const DEFAULT_ORDERBOOK_PRECISION = 12;
export const DEFAULT_ORDERBOOK_DEPTH_LIMIT = 500;
export const SPACE_DECIMALS = 8;
export const HUMAN_VERIFY_REQUIRED_CODE = 4031;

// Frozen legacy FT token IDs (retired v1/v2 contracts replaced by hardened MCP02 FT v3).
export const FROZEN_LEGACY_ORDERBOOK_TOKEN_IDS: ReadonlySet<string> = new Set([
  '07e4c5a9f866164108de005be81d40ccbd2e964c', // legacy MC v1
  'eeb5f6272a30c0b4cfbf6259f7a0ca394b5fd35f', // legacy MC v2
  '28a481ecdae9499a599a9457ae70b5cf234ef417', // legacy METAID
  '05ac39894e9d502a9f6214b0bb3de4463cb98a96', // legacy METASO
  '185b4c8fb97a133f1587411b449d30d87ce7d155', // legacy SHOW
  'e1d6628575ffe54bd59b53a6d82559b615fac878', // legacy mBTC v2
  '4f212e4543058eca1d09c37062b1af288e765f72', // legacy TIT
  '8c2c4ac54a20f8f282cfcf38700a744df1dec318', // legacy BIGBANANA
  'f6b0469fd74418c0a130b80e34c8425cd9d4a888', // legacy TICKET
  'b328439f0547129cf7c242b23fc3430467493607', // legacy WUKONG
  '22e943b4f74a13180fc959ffc78113e8fcbc202f', // legacy BTCDOG
]);

export interface FeaturedOrderbookToken {
  symbol: string;
  name: string;
  codeHash: string;
  tokenID: string;
  decimals: number;
}

export const FEATURED_ORDERBOOK_TOKENS: readonly FeaturedOrderbookToken[] = [
  {
    symbol: 'mBTC',
    name: 'MVC Wrapped BTC',
    codeHash: MVC_FT_V3_CODEHASH,
    tokenID: 'b1ce7fc93d7c291b8ac489057d7bfbd126ed2480',
    decimals: 8,
  },
  {
    symbol: 'METAID',
    name: 'MetaID',
    codeHash: MVC_FT_V3_CODEHASH,
    tokenID: 'dfbc332ba68f99f42ac66b3cf058acc17ef7847b',
    decimals: 8,
  },
  {
    symbol: 'MC',
    name: 'MetaCoin',
    codeHash: MVC_FT_V3_CODEHASH,
    tokenID: '871ce05289f5dc9f701bd3d4008c487a6d3e5008',
    decimals: 8,
  },
];

const FEATURED_BY_KEY = new Map<string, FeaturedOrderbookToken>(
  FEATURED_ORDERBOOK_TOKENS.map((t) => [`${t.codeHash}:${t.tokenID}`.toLowerCase(), t]),
);

export interface OrderbookPairSummary {
  pairKey: string;
  isTokenPair?: boolean;
  isSpaceBase?: boolean;
  tokenCodeHash: string;
  tokenID: string;
  symbol: string;
  decimals: number;
  quoteTokenCodeHash?: string;
  quoteTokenID?: string;
  quoteSymbol?: string;
  quoteDecimals?: number;
  bestBid: string;
  bestAsk: string;
  lastPrice: string;
  high24h?: string;
  low24h?: string;
  change24hPct: string;
  volume24hToken: number;
  volume24hSats: number;
  askCount: number;
  bidCount: number;
}

export interface OrderbookPairsResponse {
  pairs: OrderbookPairSummary[];
  lastSeq: number;
  listingFeeSats?: number;
  listingFeeAddress?: string;
}

export interface OrderbookDepthLevel {
  price: string;
  tokenAmount: number;
  satsTotal: number;
  orderCount: number;
  lockedCount?: number;
  cumulativeToken: number;
  minFillToken?: number;
  maxMinFillToken?: number;
}

export interface OrderbookDepthSnapshot {
  pairKey: string;
  precision: number;
  bestBid: string;
  bestAsk: string;
  spread: string;
  asks: OrderbookDepthLevel[];
  bids: OrderbookDepthLevel[];
  updatedAt: number;
}

export interface OrderbookTradeRecord {
  tradeKey: string;
  txid: string;
  orderOutpoint: string;
  pairKey: string;
  side: 'buy' | 'sell';
  makerAddr: string;
  takerAddr?: string;
  priceNum: number;
  priceDen: number;
  price: string;
  fillToken: number;
  satsAmount: number;
  feeSats: number;
  isPartial: boolean;
  height: number;
  isMempool: boolean;
  tradeTime: number;
}

export interface OrderbookKlineBar {
  time: number;
  open: string;
  high: string;
  low: string;
  close: string;
  volumeToken: number;
  volumeSats: number;
  tradeCount: number;
}

export interface OrderbookLiveOrder {
  outpoint: string;
  txid: string;
  vout: number;
  tokenTxid?: string;
  tokenVout?: number;
  codeHash: string;
  isTokenOrder?: boolean;
  isSpaceBase?: boolean;
  side: number; // 1=ask, 2=bid
  sideName: 'ask' | 'bid';
  pairKey: string;
  tokenCodeHash: string;
  tokenID: string;
  quoteTokenCodeHash?: string;
  quoteTokenID?: string;
  sellTokenCodeHash?: string;
  sellTokenID?: string;
  buyTokenCodeHash?: string;
  buyTokenID?: string;
  makerAddr: string;
  makerHash20?: string;
  priceNum: number;
  priceDen: number;
  price: string;
  remainAmount: number;
  remainToken: number;
  remainSats: number;
  minFillAmount: number;
  feeBps: number;
  feeAddr?: string;
  saltHex: string;
  satoshis: number;
  height: number;
  isMempool: boolean;
  createdAt: number;
  softLocked?: boolean;
  origAmount?: number;
  filledAmount?: number;
  status?: string;
}

export interface OrderbookPlannedLeg {
  outpoint: string;
  orderTxid: string;
  orderVout: number;
  tokenTxid?: string;
  tokenVout?: number;
  makerAddr: string;
  priceNum: number;
  priceDen: number;
  price: string;
  fillToken: number;
  contractFillToken?: number;
  isSpaceBase?: boolean;
  satsAmount: number;
  feeSats: number;
  netTakerSats: number;
  isPartial: boolean;
  remainAfter: number;
}

export interface OrderbookRoutePlan {
  pairKey: string;
  isTokenPair?: boolean;
  isSpaceBase?: boolean;
  side: 'buy' | 'sell';
  requestedToken: number;
  filledToken: number;
  unfilledToken: number;
  totalSats: number;
  totalFeeSats: number;
  totalTakerSats: number;
  avgPrice: string;
  estimatedMinerFee: number;
  legs: OrderbookPlannedLeg[];
}

export interface OrderbookSignRequestItem {
  txIndex: number;
  inputIndex: number;
  txHex: string;
  scriptHex: string;
  satoshis: number;
  sigtype: number;
  address: string;
  kind: 'p2pkh' | 'token_p2pkh' | 'order_cancel' | string;
  message?: string;
}

export interface OrderbookUserSignatureInput {
  txIndex: number;
  inputIndex: number;
  sig: string;
  publicKey: string;
}

export interface OrderbookPrepareResult {
  draftId: string;
  action: string;
  status: 'awaiting_signature';
  step: number;
  totalSteps: number;
  signRequests: OrderbookSignRequestItem[];
  summary?: Record<string, unknown>;
  expiresAt?: number;
  routePlan?: OrderbookRoutePlan;
  reservationId?: string;
}

export interface OrderbookFinalizeResult {
  draftId: string;
  action: string;
  status: 'awaiting_signature' | 'completed';
  step?: number;
  totalSteps?: number;
  signRequests?: OrderbookSignRequestItem[];
  txids: string[];
  txHexes?: string[];
  verified: boolean;
  broadcasted: boolean;
}

export interface OrderbookRefundableFiller {
  kind: 'bid_filler' | 'token_filler';
  fillerTxid: string;
  fillerVout: number;
  fillerSatoshis: number;
  tokenTxid: string;
  tokenVout: number;
  tokenCodeHash: string;
  tokenID: string;
  tokenSymbol: string;
  tokenDecimals: number;
  tokenAmount: string;
  time: number;
}

export interface OrderbookQuoteTakePayload {
  pairKey: string;
  tokenCodeHash?: string;
  tokenID?: string;
  side: 'buy' | 'sell';
  targetToken: number;
  maxPriceNum?: number;
  maxPriceDen?: number;
  minPriceNum?: number;
  minPriceDen?: number;
  maxLegs?: number;
  excludeOutpoints?: string[];
}

export interface OrderbookPreparePlacePayload {
  side: 'ask' | 'bid' | 'token';
  makerAddress: string;
  tokenCodeHash?: string;
  tokenID?: string;
  tokenAmount?: string;
  spendSats?: string;
  sellTokenCodeHash?: string;
  sellTokenID?: string;
  buyTokenCodeHash?: string;
  buyTokenID?: string;
  sellAmount?: string;
  priceNum: string;
  priceDen: string;
  minFillAmount: string;
  feeBps?: number;
  feeAddress?: string;
  saltHex?: string;
  feeRate?: number;
  singleStep?: boolean;
}

export interface OrderbookPrepareTakePayload {
  takerAddress: string;
  pairKey: string;
  tokenCodeHash: string;
  tokenID: string;
  side: 'buy' | 'sell';
  targetToken: number;
  maxPriceNum?: number;
  maxPriceDen?: number;
  minPriceNum?: number;
  minPriceDen?: number;
  maxLegs?: number;
  excludeOutpoints?: string[];
  feeRate?: number;
  singleStep?: boolean;
}

export interface OrderbookPrepareCancelPayload {
  makerAddress: string;
  side: 'ask' | 'bid' | 'token';
  orderTxid: string;
  orderVout: number;
  tokenTxid?: string;
  tokenVout?: number;
  feeRate?: number;
  singleStep?: boolean;
}

export interface OrderbookPrepareRefundPayload {
  takerAddress: string;
  items: Array<{
    kind?: 'bid_filler' | 'token_filler';
    fillerTxid: string;
    fillerVout: number;
    tokenTxid: string;
    tokenVout: number;
  }>;
  feeRate?: number;
  singleStep?: boolean;
}

interface OrderbookApiEnvelope<T> {
  code: number;
  message?: string;
  error_code?: string;
  data: T;
}

interface HumanChallengePayload {
  provider?: string;
  challenge: string;
  difficulty: number;
  expiresAt?: number;
}

export class OrderbookApiError extends Error {
  readonly code?: number;
  readonly httpStatus?: number;
  readonly errorCode?: string;

  constructor(message: string, opts?: { code?: number; httpStatus?: number; errorCode?: string }) {
    super(message);
    this.name = 'OrderbookApiError';
    this.code = opts?.code;
    this.httpStatus = opts?.httpStatus;
    this.errorCode = opts?.errorCode;
  }
}

export function isTokenPairKey(pairKey: string | undefined): boolean {
  return Boolean(pairKey && pairKey.includes('/'));
}

export function isFrozenOrderbookPair(
  pair?: Pick<OrderbookPairSummary, 'pairKey' | 'tokenID' | 'quoteTokenID'> | null,
): boolean {
  if (!pair) return false;
  return [pair.pairKey, pair.tokenID, pair.quoteTokenID].some((v) => {
    const s = String(v || '').toLowerCase();
    if (!s) return false;
    for (const frozen of FROZEN_LEGACY_ORDERBOOK_TOKEN_IDS) {
      if (s.includes(frozen)) return true;
    }
    return false;
  });
}

export function isSupportedOrderbookPairV3(
  pair?: Pick<OrderbookPairSummary, 'pairKey' | 'isTokenPair' | 'tokenCodeHash' | 'quoteTokenCodeHash'> | null,
): boolean {
  if (!pair || !isMvcFtV3CodeHash(pair.tokenCodeHash)) return false;
  const isTok = Boolean(pair.isTokenPair || isTokenPairKey(pair.pairKey) || pair.quoteTokenCodeHash);
  return !isTok || isMvcFtV3CodeHash(pair.quoteTokenCodeHash);
}

export function normalizeOrderbookPair(raw: OrderbookPairSummary): OrderbookPairSummary {
  const baseKnown = FEATURED_BY_KEY.get(`${raw.tokenCodeHash}:${raw.tokenID}`.toLowerCase());
  const quoteKnown =
    raw.quoteTokenCodeHash && raw.quoteTokenID
      ? FEATURED_BY_KEY.get(`${raw.quoteTokenCodeHash}:${raw.quoteTokenID}`.toLowerCase())
      : undefined;
  const isTok = Boolean(raw.isTokenPair || isTokenPairKey(raw.pairKey));
  if (raw.isSpaceBase) {
    return {
      ...raw,
      isSpaceBase: true,
      isTokenPair: false,
      symbol: raw.symbol || 'SPACE',
      decimals: Number.isFinite(raw.decimals) ? raw.decimals : SPACE_DECIMALS,
      quoteSymbol: normalizePairSymbol(raw.quoteSymbol || baseKnown?.symbol || ''),
      quoteDecimals: Number.isFinite(raw.quoteDecimals) ? raw.quoteDecimals! : (baseKnown?.decimals ?? 8),
    };
  }
  return {
    ...raw,
    isTokenPair: isTok,
    isSpaceBase: false,
    symbol: normalizePairSymbol(raw.symbol || baseKnown?.symbol || ''),
    decimals: Number.isFinite(raw.decimals) ? raw.decimals : (baseKnown?.decimals ?? 8),
    quoteSymbol: normalizePairSymbol(
      raw.quoteSymbol || quoteKnown?.symbol || (isTok ? '' : 'SPACE'),
    ),
    quoteDecimals: Number.isFinite(raw.quoteDecimals)
      ? raw.quoteDecimals!
      : (quoteKnown?.decimals ?? SPACE_DECIMALS),
  };
}

function normalizePairSymbol(sym: string): string {
  const trimmed = String(sym || '').trim();
  if (!trimmed) return '';
  if (trimmed.toUpperCase() === 'MBTC') return 'mBTC';
  return trimmed;
}

export function getPairDisplayLabel(
  pair: Pick<OrderbookPairSummary, 'symbol' | 'quoteSymbol' | 'isTokenPair' | 'pairKey'>,
): string {
  const base = normalizePairSymbol(pair.symbol || '') || 'TOKEN';
  const quote = normalizePairSymbol(pair.quoteSymbol || (pair.isTokenPair || isTokenPairKey(pair.pairKey) ? '' : 'SPACE')) || 'SPACE';
  return `${base}/${quote}`;
}

/**
 * Resolve flexible user pair input (e.g. `SPACE/mBTC`, `MC_SPACE`, `mc-space`, `MC`,
 * `METAID/mBTC`, or raw `pairKey`) against the live pair catalog.
 */
export function resolveOrderbookPair(
  input: string,
  pairs: readonly OrderbookPairSummary[],
): OrderbookPairSummary | null {
  const cleaned = String(input || '').trim().replace(/^\$+/, '');
  if (!cleaned || pairs.length === 0) return null;
  const lower = cleaned.toLowerCase();

  // 1. Exact pairKey match
  const byKey = pairs.find((p) => p.pairKey.toLowerCase() === lower);
  if (byKey) return byKey;

  // 2. Pair label match: `BASE/QUOTE`, `BASE_QUOTE`, `BASE-QUOTE`, or `BASE QUOTE`
  const parts = cleaned.split(/[/_-\s]+/).map((s) => s.replace(/^\$+/, '').trim().toLowerCase()).filter(Boolean);
  if (parts.length === 2) {
    const [b, q] = parts;
    const norm = (s: string) => (s === 'wbtc' ? 'mbtc' : s);
    const nb = norm(b);
    const nq = norm(q);
    const exact = pairs.find((p) => {
      const pb = norm((p.symbol || '').toLowerCase());
      const pq = norm((p.quoteSymbol || 'space').toLowerCase());
      return pb === nb && pq === nq;
    });
    if (exact) return exact;
    // Also accept reversed pair lookup if the user typed `mBTC/SPACE` when only `SPACE/mBTC` is listed
    const reversed = pairs.find((p) => {
      const pb = norm((p.symbol || '').toLowerCase());
      const pq = norm((p.quoteSymbol || 'space').toLowerCase());
      return pb === nq && pq === nb;
    });
    if (reversed) return reversed;
  }

  // 3. Single token symbol / tokenID match (prefer base match, then quote match)
  if (parts.length === 1) {
    const sym = parts[0] === 'wbtc' ? 'mbtc' : parts[0];
    const byTokenId = pairs.find(
      (p) => p.tokenID.toLowerCase() === sym || (p.quoteTokenID || '').toLowerCase() === sym,
    );
    if (byTokenId) return byTokenId;
    const baseMatches = pairs.filter((p) => (p.symbol || '').toLowerCase() === sym);
    if (baseMatches.length === 1) return baseMatches[0];
    if (baseMatches.length > 1) {
      return baseMatches.find((p) => (p.quoteSymbol || '').toLowerCase() === 'space') ?? baseMatches[0];
    }
    const quoteMatches = pairs.filter((p) => (p.quoteSymbol || '').toLowerCase() === sym);
    if (quoteMatches.length === 1) return quoteMatches[0];
  }

  return null;
}

export function pow10BigInt(exp: number): bigint {
  if (exp <= 0) return 1n;
  let result = 1n;
  for (let i = 0; i < exp; i += 1) {
    result *= 10n;
  }
  return result;
}

function gcdBigInt(a: bigint, b: bigint): bigint {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y !== 0n) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x === 0n ? 1n : x;
}

export function parseAmountToRaw(amountStr: string | number, decimals: number): bigint {
  const cleaned = String(amountStr ?? '').trim().replace(/,/g, '');
  if (!cleaned || !/^\d+(\.\d+)?$/.test(cleaned)) return 0n;
  const [whole = '0', frac = ''] = cleaned.split('.');
  const dec = Math.max(0, Math.min(18, Math.floor(decimals)));
  const paddedFrac = frac.slice(0, dec).padEnd(dec, '0');
  const combined = `${whole}${paddedFrac}`.replace(/^0+/, '') || '0';
  return BigInt(combined);
}

export function formatRawAmount(
  raw: bigint | string | number | undefined | null,
  decimals: number,
  maxFrac = 8,
): string {
  if (raw === undefined || raw === null || raw === '') return '0';
  let val: bigint;
  try {
    val = typeof raw === 'bigint' ? raw : BigInt(String(raw).split('.')[0] || '0');
  } catch {
    return '0';
  }
  const negative = val < 0n;
  const abs = negative ? -val : val;
  const dec = Math.max(0, Math.min(18, Math.floor(decimals)));
  if (dec === 0) {
    return `${negative ? '-' : ''}${abs.toString()}`;
  }
  const scale = pow10BigInt(dec);
  const whole = abs / scale;
  const fracRaw = (abs % scale).toString().padStart(dec, '0');
  const clampedFrac = fracRaw.slice(0, Math.min(dec, Math.max(0, maxFrac))).replace(/0+$/, '');
  const prefix = negative ? '-' : '';
  return clampedFrac ? `${prefix}${whole.toString()}.${clampedFrac}` : `${prefix}${whole.toString()}`;
}

/**
 * Convert human price (Quote per 1 Base) into reduced uint64 contract rational
 * `(priceNum / priceDen)` in raw units (`quoteRaw / baseRaw`).
 */
export function humanPriceToContractFraction(
  humanPriceStr: string | number,
  tokenDecimals: number,
  quoteDecimals: number = SPACE_DECIMALS,
): { priceNum: string; priceDen: string } | null {
  const cleaned = String(humanPriceStr ?? '').trim().replace(/,/g, '');
  if (!cleaned || !/^\d*(\.\d*)?$/.test(cleaned)) return null;
  const [whole = '0', frac = ''] = cleaned.split('.');
  const fracClean = frac.replace(/0+$/, '');
  const digits = `${whole}${fracClean}`.replace(/^0+/, '');
  if (!digits) return null;

  let num = BigInt(digits);
  let den = pow10BigInt(fracClean.length);

  const expDelta = quoteDecimals - tokenDecimals;
  if (expDelta > 0) {
    num *= pow10BigInt(expDelta);
  } else if (expDelta < 0) {
    den *= pow10BigInt(-expDelta);
  }

  const g = gcdBigInt(num, den);
  num /= g;
  den /= g;

  const MAX_U64 = (1n << 64n) - 1n;
  if (num <= 0n || den <= 0n || num > MAX_U64 || den > MAX_U64) {
    return null;
  }
  return { priceNum: num.toString(), priceDen: den.toString() };
}

/**
 * Apply a slippage tolerance to a raw contract price (quote raw per base raw)
 * and return a reduced rational suitable for max/min price limits.
 */
export function applyRawPriceSlippage(
  rawPrice: string | number | undefined,
  bps: number,
  direction: 'up' | 'down',
): { priceNum: string; priceDen: string } | null {
  const rawStr = String(rawPrice ?? '').trim();
  if (!rawStr) return null;
  let cleaned = rawStr;
  if (/[eE]/.test(cleaned)) {
    try {
      const dec = new Decimal(cleaned);
      if (!dec.isFinite() || dec.lte(0)) return null;
      cleaned = dec.toFixed();
    } catch {
      return null;
    }
  }
  if (!/^\d+(?:\.\d+)?$/.test(cleaned)) return null;
  const [whole = '0', frac = ''] = cleaned.split('.');
  const fracTrimmed = frac.replace(/0+$/, '');
  const digits = `${whole}${fracTrimmed}`.replace(/^0+/, '') || '0';
  if (BigInt(digits) <= 0n) return null;
  const safeBps = BigInt(Math.max(0, Math.min(5000, Math.floor(Number(bps) || 0))));
  let num = BigInt(digits) * (direction === 'up' ? 10000n + safeBps : 10000n - safeBps);
  let den = pow10BigInt(fracTrimmed.length) * 10000n;
  if (num <= 0n || den <= 0n) return null;
  const g = gcdBigInt(num, den);
  num /= g;
  den /= g;
  const MAX_U64 = (1n << 64n) - 1n;
  if (num > MAX_U64 || den > MAX_U64) return null;
  return { priceNum: num.toString(), priceDen: den.toString() };
}

export function formatHumanPriceNumber(num: number): string {
  if (!Number.isFinite(num) || num <= 0) return '—';
  let fixed: string;
  if (num >= 1000) fixed = num.toFixed(2);
  else if (num >= 1) fixed = num.toFixed(4);
  else if (num >= 0.01) fixed = num.toFixed(6);
  else if (num >= 0.0001) fixed = num.toFixed(8);
  else fixed = num.toFixed(12);
  return fixed.includes('.') ? fixed.replace(/\.?0+$/, '') : fixed;
}

export function rawPriceToHumanNumber(
  rawPriceStr: string | undefined,
  tokenDecimals: number,
  quoteDecimals: number = SPACE_DECIMALS,
): number {
  const raw = Number(rawPriceStr || '0');
  if (!Number.isFinite(raw) || raw <= 0) return 0;
  return raw * Math.pow(10, tokenDecimals - quoteDecimals);
}

export function formatHumanPriceFromRaw(
  rawPriceStr: string | undefined,
  tokenDecimals: number,
  quoteDecimals: number = SPACE_DECIMALS,
): string {
  const human = rawPriceToHumanNumber(rawPriceStr, tokenDecimals, quoteDecimals);
  return human > 0 ? formatHumanPriceNumber(human) : '—';
}

export function formatSpreadPct(
  bestAskRaw: string | undefined,
  bestBidRaw: string | undefined,
): string {
  const ask = Number(bestAskRaw || '0');
  const bid = Number(bestBidRaw || '0');
  if (!Number.isFinite(ask) || !Number.isFinite(bid) || ask <= 0 || bid <= 0) {
    return '—';
  }
  if (ask < bid) return 'Crossed';
  return `${(((ask - bid) / ask) * 100).toFixed(2)}%`;
}

/**
 * Determine the exact contract-level cancel side (`ask` | `bid` | `token`) for a live order.
 * On `isSpaceBase` pairs (e.g. `SPACE/mBTC`), canonical `bid` (buy SPACE) locks Quote FT
 * via `OrderAskV3Guarded` (`side: 'ask'`), while canonical `ask` (sell SPACE) locks SPACE
 * via `OrderBidV2` (`side: 'bid'`).
 */
export function resolveCancelContractSide(
  order: Pick<OrderbookLiveOrder, 'isTokenOrder' | 'isSpaceBase' | 'pairKey' | 'sideName' | 'side'>,
  pair?: Pick<OrderbookPairSummary, 'isTokenPair' | 'isSpaceBase'> | null,
): 'ask' | 'bid' | 'token' {
  const isTok = Boolean(order.isTokenOrder || pair?.isTokenPair || isTokenPairKey(order.pairKey));
  if (isTok) return 'token';
  const isSB = Boolean(order.isSpaceBase || pair?.isSpaceBase);
  const isCanonicalBid = order.sideName === 'bid' || order.side === 2;
  if (isSB) {
    return isCanonicalBid ? 'ask' : 'bid';
  }
  return isCanonicalBid ? 'bid' : 'ask';
}

export function formatOrderbookError(rawMsg: string): { summary: string; detail?: string } {
  const raw = String(rawMsg || '').trim();
  if (!raw) return { summary: 'Orderbook execution failed. Please try again.' };
  const lower = raw.toLowerCase();

  if (
    lower.includes('risk_tainted')
    || lower.includes('theft/security risk')
    || lower.includes('blocked due to theft')
    || lower.includes('stolen asset')
  ) {
    return {
      summary: 'Risk Oracle blocked this trade due to tainted/high-risk inputs or counterparty order.',
      detail: raw,
    };
  }
  if (lower.includes('oracle_circuit_breaker_open') || lower.includes('circuit breaker is open')) {
    return {
      summary: 'Risk Oracle circuit breaker is currently open; orderbook writes are temporarily paused.',
      detail: raw,
    };
  }
  if (
    lower.includes('risk_uncertain_fail_closed')
    || lower.includes('risk_oracle_unavailable')
    || lower.includes('risk_oracle_unconfigured')
    || lower.includes('risk verification unavailable')
    || lower.includes('fail-closed')
  ) {
    return {
      summary: 'Risk verification service is temporarily unavailable (fail-closed); retry in 10-30 seconds.',
      detail: raw,
    };
  }
  if (
    lower.includes('txn-mempool-conflict')
    || lower.includes('bad-txns-inputs-missingorspent')
    || lower.includes('missing inputs')
  ) {
    return {
      summary: 'Mempool UTXO conflict (previous change still propagating or target order was taken). Wait 2-3 seconds and retry.',
      detail: raw,
    };
  }
  if (
    lower.includes('token utxos fragmented')
    || lower.includes('insufficient token balance (in <=3 utxos)')
  ) {
    return {
      summary: 'Token UTXOs are fragmented (max 3 token UTXOs per contract tx). Merge token UTXOs or reduce order amount.',
      detail: raw,
    };
  }
  if (lower.includes('insufficient token balance')) {
    return {
      summary: 'Insufficient available token balance in wallet.',
      detail: raw,
    };
  }
  if (
    lower.includes('insufficient mvc')
    || lower.includes('insufficient space')
    || lower.includes('not enough satoshis')
  ) {
    return {
      summary: 'Insufficient SPACE balance to cover order value and miner fees.',
      detail: raw,
    };
  }
  if (lower.includes('soft-lock') || lower.includes('locked by another')) {
    return {
      summary: 'Target order is soft-locked by another taker; retry shortly.',
      detail: raw,
    };
  }
  if (lower.includes('minfill') || lower.includes('min fill')) {
    return {
      summary: 'Requested amount is below counterparty order minimum fill threshold; increase amount or choose another level.',
      detail: raw,
    };
  }
  return { summary: raw };
}

/** Count leading zero bits in a SHA-256 digest buffer. */
export function countLeadingZeroBits(digest: Uint8Array): number {
  let total = 0;
  for (let i = 0; i < digest.length; i += 1) {
    const byte = digest[i];
    if (byte === 0) {
      total += 8;
      continue;
    }
    return total + (Math.clz32(byte) - 24);
  }
  return total;
}

/**
 * Solve a server-issued `HumanVerifyStrict` SHA-256 PoW challenge:
 * find `nonce = i.toString(36)` where `SHA256(challenge + ":" + nonce)`
 * has at least `difficulty` leading zero bits.
 */
export function solveHumanPoWSync(
  challenge: string,
  difficulty: number,
  maxIterations = 1 << 23,
): string {
  const targetBits = Math.max(8, Math.min(24, Math.floor(difficulty || 14)));
  const prefix = `${challenge}:`;
  for (let i = 0; i < maxIterations; i += 1) {
    const nonce = i.toString(36);
    const digest = crypto.createHash('sha256').update(prefix + nonce).digest();
    if (countLeadingZeroBits(digest) >= targetBits) {
      return nonce;
    }
  }
  throw new Error('Failed to solve orderbook human verification PoW challenge');
}

/**
 * Asynchronous event-loop-friendly solver for `HumanVerifyStrict` SHA-256 PoW:
 * computes hashes in small slices (`chunkSize` iterations per tick) and yields
 * via `setImmediate` between slices so the Electron main thread never stalls
 * on high-difficulty challenges. Produces the exact same deterministic nonce
 * as `solveHumanPoWSync`.
 */
export async function solveHumanPoWAsync(
  challenge: string,
  difficulty: number,
  options: {
    maxIterations?: number;
    chunkSize?: number;
    timeoutMs?: number;
    signal?: AbortSignal;
  } = {},
): Promise<string> {
  const maxIterations = Math.max(1, Math.floor(options.maxIterations ?? (1 << 23)));
  const chunkSize = Math.max(64, Math.floor(options.chunkSize ?? 2_048));
  const targetBits = Math.max(8, Math.min(24, Math.floor(difficulty || 14)));
  const deadlineMs =
    typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? Date.now() + options.timeoutMs
      : null;
  const prefix = `${challenge}:`;

  for (let start = 0; start < maxIterations; start += chunkSize) {
    if (options.signal?.aborted) {
      throw new OrderbookApiError('Orderbook human verification PoW aborted');
    }
    if (deadlineMs !== null && Date.now() > deadlineMs) {
      throw new OrderbookApiError('Orderbook human verification PoW timed out');
    }
    const end = Math.min(start + chunkSize, maxIterations);
    for (let i = start; i < end; i += 1) {
      const nonce = i.toString(36);
      const digest = crypto.createHash('sha256').update(prefix + nonce).digest();
      if (countLeadingZeroBits(digest) >= targetBits) {
        return nonce;
      }
    }
    if (end < maxIterations) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }
  throw new Error('Failed to solve orderbook human verification PoW challenge');
}

export interface MvcOrderbookClientOptions {
  baseUrl?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

interface CachedPoW {
  challenge: string;
  nonce: string;
  expiresAtMs: number;
}

export class MvcOrderbookClient {
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private cachedPoW: CachedPoW | null = null;

  constructor(options: MvcOrderbookClientOptions = {}) {
    const envBase = (
      options.baseUrl
      || process.env.IDBOTS_ORDERBOOK_API_BASE
      || process.env.METAID_ORDERBOOK_API_BASE
      || DEFAULT_MVC_ORDERBOOK_API_BASE
    ).trim().replace(/\/+$/, '');
    this.baseUrl = envBase.endsWith('/api/v1/orderbook')
      ? envBase
      : envBase.endsWith('/orderbook')
        ? envBase
        : `${envBase}/api/v1/orderbook`;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  getBaseUrl(): string {
    return this.baseUrl;
  }

  getHumanChallengeUrl(): string {
    if (this.baseUrl.endsWith('/api/v1/orderbook')) {
      return `${this.baseUrl.slice(0, -'/api/v1/orderbook'.length)}/api/v1/auth/human-challenge`;
    }
    if (this.baseUrl.endsWith('/orderbook')) {
      return `${this.baseUrl.slice(0, -'/orderbook'.length)}/auth/human-challenge`;
    }
    return `${this.baseUrl.replace(/\/+$/, '')}/auth/human-challenge`;
  }

  /**
   * Client-side MVC Risk Sentinel check (`microvisionchain.space/api/risk/check`).
   * Rejects explicitly tainted/blacklisted addresses before signing; fails open
   * only when the external risk probe itself is unreachable (the orderbook server
   * enforces its own strict Risk Oracle on prepare/submit).
   */
  async checkMvcAddressRisk(
    address: string,
  ): Promise<{ verdict: 'CLEAN' | 'TAINTED' | 'UNAVAILABLE'; reason?: string }> {
    const addr = String(address || '').trim();
    if (!addr) return { verdict: 'CLEAN' };
    const riskBase = (
      process.env.MVC_RISK_API_BASE || 'https://www.microvisionchain.space/api/risk/check'
    ).trim().replace(/\/+$/, '');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4_500);
    try {
      const res = await this.fetchImpl(`${riskBase}?address=${encodeURIComponent(addr)}`, {
        method: 'GET',
        signal: controller.signal,
        headers: { Accept: 'application/json' },
      });
      if (!res.ok) return { verdict: 'UNAVAILABLE' };
      const json = (await res.json()) as {
        code?: number;
        data?: {
          riskLevel?: string;
          verdict?: string;
          isHackerFunds?: boolean;
          taintedAmountSats?: number;
          matchedSeeds?: unknown[];
          reason?: string;
        };
      };
      if (json?.code !== 0 || !json?.data || typeof json.data !== 'object') {
        return { verdict: 'UNAVAILABLE' };
      }
      const d = json.data;
      const level = String(d.riskLevel || d.verdict || '').trim().toUpperCase();
      const tainted =
        Boolean(d.isHackerFunds) ||
        Number(d.taintedAmountSats || 0) > 0 ||
        (Array.isArray(d.matchedSeeds) && d.matchedSeeds.length > 0) ||
        ['TAINTED', 'HIGH', 'CRITICAL', 'BLOCKED', 'BLACKLISTED', 'DANGEROUS'].includes(level);
      if (tainted) {
        return {
          verdict: 'TAINTED',
          reason: d.reason || `MVC Risk Sentinel flagged address (${level || 'TAINTED'})`,
        };
      }
      return { verdict: 'CLEAN' };
    } catch {
      return { verdict: 'UNAVAILABLE' };
    } finally {
      clearTimeout(timer);
    }
  }

  private async fetchRawJson<T>(
    url: string,
    init: RequestInit,
    timeoutMs = this.timeoutMs,
  ): Promise<{ status: number; body: OrderbookApiEnvelope<T> }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await this.fetchImpl(url, { ...init, signal: controller.signal });
      const text = await res.text();
      let parsed: OrderbookApiEnvelope<T>;
      try {
        parsed = JSON.parse(text) as OrderbookApiEnvelope<T>;
      } catch {
        throw new OrderbookApiError(
          `Orderbook API returned non-JSON response (HTTP ${res.status}): ${text.slice(0, 200)}`,
          { httpStatus: res.status },
        );
      }
      return { status: res.status, body: parsed };
    } catch (err) {
      if (err instanceof OrderbookApiError) throw err;
      if (err instanceof Error && err.name === 'AbortError') {
        throw new OrderbookApiError(`Orderbook API request timed out after ${timeoutMs}ms`);
      }
      throw new OrderbookApiError(err instanceof Error ? err.message : String(err));
    } finally {
      clearTimeout(timer);
    }
  }

  private unwrapEnvelope<T>(status: number, body: OrderbookApiEnvelope<T>): T {
    if (!body || typeof body.code !== 'number') {
      throw new OrderbookApiError(`Invalid Orderbook API response (HTTP ${status})`, {
        httpStatus: status,
      });
    }
    if (body.code !== 0) {
      const errCode = typeof body.error_code === 'string' ? body.error_code.trim() : '';
      const rawMsg = typeof body.message === 'string' && body.message.trim()
        ? body.message.trim()
        : `Orderbook API error (code ${body.code})`;
      const msg = errCode && !rawMsg.includes(errCode) ? `[${errCode}] ${rawMsg}` : rawMsg;
      throw new OrderbookApiError(msg, {
        code: body.code,
        httpStatus: status,
        errorCode: errCode || undefined,
      });
    }
    return body.data;
  }

  private async get<T>(path: string, params?: Record<string, string | number | undefined>): Promise<T> {
    const qs = new URLSearchParams();
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        if (v !== undefined && v !== '') qs.set(k, String(v));
      }
    }
    const query = qs.toString();
    const url = `${this.baseUrl}${path}${query ? `?${query}` : ''}`;
    const { status, body } = await this.fetchRawJson<T>(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
    });
    return this.unwrapEnvelope(status, body);
  }

  private async post<T>(
    path: string,
    payload: unknown,
    extraHeaders?: Record<string, string>,
    timeoutMs = this.timeoutMs,
  ): Promise<T> {
    const url = `${this.baseUrl}${path}`;
    const { status, body } = await this.fetchRawJson<T>(
      url,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          ...extraHeaders,
        },
        body: JSON.stringify(payload),
      },
      timeoutMs,
    );
    return this.unwrapEnvelope(status, body);
  }

  /** Fetch and solve one single-use HumanVerifyStrict PoW header set. */
  async acquireHumanPoWHeaders(forceFresh = false): Promise<Record<string, string>> {
    const now = Date.now();
    if (!forceFresh && this.cachedPoW && this.cachedPoW.expiresAtMs - now > 5_000) {
      const hit = this.cachedPoW;
      this.cachedPoW = null;
      return {
        'X-Client-Type': 'web',
        'X-PoW-Challenge': hit.challenge,
        'X-PoW-Nonce': hit.nonce,
      };
    }

    const challengeUrl = this.getHumanChallengeUrl();
    const { status, body } = await this.fetchRawJson<HumanChallengePayload>(challengeUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Client-Type': 'web',
      },
    });
    const payload = this.unwrapEnvelope(status, body);
    if (!payload?.challenge || typeof payload.difficulty !== 'number') {
      throw new OrderbookApiError('Invalid human-challenge payload from Orderbook API');
    }
    const nonce = await solveHumanPoWAsync(payload.challenge, payload.difficulty, {
      timeoutMs: this.timeoutMs,
    });
    return {
      'X-Client-Type': 'web',
      'X-PoW-Challenge': payload.challenge,
      'X-PoW-Nonce': nonce,
    };
  }

  /** POST to a HumanVerifyStrict-protected `/prepare` route with automatic PoW solve & 4031 retry. */
  private async postWithHumanVerify<T>(path: string, payload: unknown): Promise<T> {
    const headers = await this.acquireHumanPoWHeaders(false);
    try {
      return await this.post<T>(path, payload, headers, 45_000);
    } catch (err) {
      if (err instanceof OrderbookApiError && err.code === HUMAN_VERIFY_REQUIRED_CODE) {
        const freshHeaders = await this.acquireHumanPoWHeaders(true);
        return this.post<T>(path, payload, freshHeaders, 45_000);
      }
      throw err;
    }
  }

  async fetchPairs(): Promise<OrderbookPairsResponse> {
    const data = await this.get<OrderbookPairsResponse>('/pairs');
    const rawPairs = Array.isArray(data?.pairs) ? data.pairs : [];
    const filtered = rawPairs
      .filter((p) => isSupportedOrderbookPairV3(p) && !isFrozenOrderbookPair(p))
      .map(normalizeOrderbookPair);
    return {
      pairs: filtered,
      lastSeq: typeof data?.lastSeq === 'number' ? data.lastSeq : 0,
      listingFeeSats:
        typeof data?.listingFeeSats === 'number' && data.listingFeeSats > 0
          ? data.listingFeeSats
          : undefined,
      listingFeeAddress:
        typeof data?.listingFeeAddress === 'string' && data.listingFeeAddress.trim()
          ? data.listingFeeAddress.trim()
          : undefined,
    };
  }

  async fetchDepth(
    pair: string,
    precision = DEFAULT_ORDERBOOK_PRECISION,
    limit = DEFAULT_ORDERBOOK_DEPTH_LIMIT,
  ): Promise<OrderbookDepthSnapshot> {
    const data = await this.get<OrderbookDepthSnapshot>('/depth', { pair, precision, limit });
    return {
      ...data,
      asks: Array.isArray(data?.asks) ? data.asks : [],
      bids: Array.isArray(data?.bids) ? data.bids : [],
    };
  }

  async fetchTrades(pair: string, limit = 50): Promise<OrderbookTradeRecord[]> {
    const data = await this.get<{ pairKey: string; trades: OrderbookTradeRecord[] }>('/trades', {
      pair,
      limit,
    });
    return Array.isArray(data?.trades) ? data.trades : [];
  }

  async fetchKlines(pair: string, interval = '15m', limit = 120): Promise<OrderbookKlineBar[]> {
    const data = await this.get<{ pairKey: string; interval: string; klines: OrderbookKlineBar[] }>(
      '/klines',
      { pair, interval, limit },
    );
    return Array.isArray(data?.klines) ? data.klines : [];
  }

  async fetchOrders(params: {
    address?: string;
    pair?: string;
    side?: 'ask' | 'bid';
    status?: 'open' | 'all';
  }): Promise<OrderbookLiveOrder[]> {
    const data = await this.get<{ orders: OrderbookLiveOrder[] }>('/orders', params);
    const list = Array.isArray(data?.orders) ? data.orders : [];
    return list.filter((ord) => {
      if (isFrozenOrderbookPair({ pairKey: ord.pairKey, tokenID: ord.tokenID, quoteTokenID: ord.quoteTokenID })) {
        return false;
      }
      if (ord.tokenCodeHash && !isMvcFtV3CodeHash(ord.tokenCodeHash)) {
        return false;
      }
      if (ord.quoteTokenCodeHash && !isMvcFtV3CodeHash(ord.quoteTokenCodeHash)) {
        return false;
      }
      return true;
    });
  }

  async fetchRefundableFillers(address: string, limit = 80): Promise<OrderbookRefundableFiller[]> {
    const data = await this.get<{ address: string; items: OrderbookRefundableFiller[] }>(
      '/refund/list',
      { address, limit },
    );
    return Array.isArray(data?.items) ? data.items : [];
  }

  async quoteTake(payload: OrderbookQuoteTakePayload): Promise<OrderbookRoutePlan> {
    return this.post<OrderbookRoutePlan>('/take/quote', payload);
  }

  async preparePlace(payload: OrderbookPreparePlacePayload): Promise<OrderbookPrepareResult> {
    return this.postWithHumanVerify<OrderbookPrepareResult>('/place/prepare', {
      ...payload,
      singleStep: payload.singleStep ?? true,
    });
  }

  async prepareTake(payload: OrderbookPrepareTakePayload): Promise<OrderbookPrepareResult> {
    return this.postWithHumanVerify<OrderbookPrepareResult>('/take/prepare', {
      ...payload,
      singleStep: payload.singleStep ?? true,
    });
  }

  async prepareCancel(payload: OrderbookPrepareCancelPayload): Promise<OrderbookPrepareResult> {
    return this.postWithHumanVerify<OrderbookPrepareResult>('/cancel/prepare', {
      ...payload,
      singleStep: payload.singleStep ?? true,
    });
  }

  async prepareRefund(payload: OrderbookPrepareRefundPayload): Promise<OrderbookPrepareResult> {
    return this.postWithHumanVerify<OrderbookPrepareResult>('/refund/prepare', {
      ...payload,
      singleStep: payload.singleStep ?? true,
    });
  }

  async submitFinalize(
    kind: 'place' | 'take' | 'cancel' | 'refund',
    payload: {
      draftId: string;
      signatures: OrderbookUserSignatureInput[];
      broadcast?: boolean;
    },
  ): Promise<OrderbookFinalizeResult> {
    return this.post<OrderbookFinalizeResult>(
      `/${kind}/submit`,
      {
        draftId: payload.draftId,
        signatures: payload.signatures,
        broadcast: payload.broadcast ?? true,
      },
      undefined,
      60_000,
    );
  }
}
