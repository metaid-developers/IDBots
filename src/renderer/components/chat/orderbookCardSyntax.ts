/**
 * orderbookCardSyntax — DOM-free parser, validator, and fence formatter for the
 * 4 MVC Orderbook V3 DEX chat cards:
 *   1. `orderbook-pairs-card`      — All listed DEX trading pairs & 24h market stats
 *   2. `orderbook-depth-card`      — Single pair live depth (asks/bids), spread & recent trades
 *   3. `orderbook-my-orders-card`  — Bot's open/historical orders & refundable stranded escrows
 *   4. `orderbook-receipt-card`    — Non-custodial execution receipt (place / take / cancel / refund)
 */

export const ORDERBOOK_PAIRS_CARD_FENCE_TAG = 'orderbook-pairs-card';
export const ORDERBOOK_DEPTH_CARD_FENCE_TAG = 'orderbook-depth-card';
export const ORDERBOOK_MY_ORDERS_CARD_FENCE_TAG = 'orderbook-my-orders-card';
export const ORDERBOOK_RECEIPT_CARD_FENCE_TAG = 'orderbook-receipt-card';

const ORDERBOOK_PAIRS_TAGS = new Set(['orderbook-pairs-card', 'orderbookpairscard']);
const ORDERBOOK_DEPTH_TAGS = new Set(['orderbook-depth-card', 'orderbookdepthcard']);
const ORDERBOOK_MY_ORDERS_TAGS = new Set(['orderbook-my-orders-card', 'orderbookmyorderscard']);
const ORDERBOOK_RECEIPT_TAGS = new Set(['orderbook-receipt-card', 'orderbookreceiptcard']);

export interface OrderbookPairsCardRow {
  pairKey: string;
  pairLabel: string;
  baseSymbol: string;
  quoteSymbol: string;
  lastPrice: string;
  bestBid: string;
  bestAsk: string;
  change24hPct: string;
  changeDir: 'up' | 'down' | 'flat';
  volume24hBase: string;
  volume24hQuote: string;
  askCount: number;
  bidCount: number;
  isSpaceBase?: boolean;
  isTokenPair?: boolean;
}

export interface OrderbookPairsCardData {
  pairs: OrderbookPairsCardRow[];
  totalPairs: number;
  fetchedAt?: number;
}

export interface OrderbookDepthRowData {
  price: string;
  baseAmount: string;
  quoteTotal: string;
  orderCount: number;
  depthPct: number;
}

export interface OrderbookRecentTradeRowData {
  txid: string;
  side: 'buy' | 'sell';
  price: string;
  baseAmount: string;
  quoteAmount: string;
  tradeTime: number;
  isMempool?: boolean;
}

export interface OrderbookDepthCardData {
  pairKey: string;
  pairLabel: string;
  baseSymbol: string;
  quoteSymbol: string;
  lastPrice: string;
  bestBid: string;
  bestAsk: string;
  spreadPct: string;
  change24hPct: string;
  changeDir: 'up' | 'down' | 'flat';
  high24h?: string;
  low24h?: string;
  volume24hBase?: string;
  volume24hQuote?: string;
  askCount: number;
  bidCount: number;
  asks: OrderbookDepthRowData[];
  bids: OrderbookDepthRowData[];
  trades: OrderbookRecentTradeRowData[];
  updatedAt?: number;
}

export interface OrderbookMyOrderRowData {
  outpoint: string;
  txid: string;
  vout: number;
  pairKey: string;
  pairLabel: string;
  baseSymbol: string;
  quoteSymbol: string;
  side: 'buy' | 'sell';
  contractSide: 'ask' | 'bid' | 'token';
  price: string;
  remainBase: string;
  remainQuote: string;
  status: string;
  isMempool?: boolean;
  softLocked?: boolean;
  createdAt?: number;
}

export interface OrderbookRefundableRowData {
  kind: 'bid_filler' | 'token_filler';
  fillerOutpoint: string;
  tokenSymbol: string;
  humanAmount: string;
  time?: number;
}

export interface OrderbookMyOrdersCardData {
  botName?: string;
  address: string;
  orders: OrderbookMyOrderRowData[];
  refundableFillers: OrderbookRefundableRowData[];
  totalOpenCount: number;
  totalRefundableCount: number;
}

export interface OrderbookReceiptCardData {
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
  verified?: boolean;
  broadcasted?: boolean;
  address: string;
  botName?: string;
  note?: string;
}

function cleanStr(val: unknown, maxLen = 200): string {
  if (typeof val !== 'string') return '';
  return val.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, maxLen);
}

function cleanNum(val: unknown, fallback = 0): number {
  const n = typeof val === 'number' ? val : Number(val);
  return Number.isFinite(n) ? n : fallback;
}

function cleanDir(val: unknown): 'up' | 'down' | 'flat' {
  return val === 'up' || val === 'down' || val === 'flat' ? val : 'flat';
}

export function isOrderbookPairsCardFenceLanguage(lang: string | undefined | null): boolean {
  return ORDERBOOK_PAIRS_TAGS.has(String(lang ?? '').trim().toLowerCase());
}

export function isOrderbookDepthCardFenceLanguage(lang: string | undefined | null): boolean {
  return ORDERBOOK_DEPTH_TAGS.has(String(lang ?? '').trim().toLowerCase());
}

export function isOrderbookMyOrdersCardFenceLanguage(lang: string | undefined | null): boolean {
  return ORDERBOOK_MY_ORDERS_TAGS.has(String(lang ?? '').trim().toLowerCase());
}

export function isOrderbookReceiptCardFenceLanguage(lang: string | undefined | null): boolean {
  return ORDERBOOK_RECEIPT_TAGS.has(String(lang ?? '').trim().toLowerCase());
}

export function isAnyOrderbookSuiteFenceLanguage(lang: string | undefined | null): boolean {
  return (
    isOrderbookPairsCardFenceLanguage(lang)
    || isOrderbookDepthCardFenceLanguage(lang)
    || isOrderbookMyOrdersCardFenceLanguage(lang)
    || isOrderbookReceiptCardFenceLanguage(lang)
  );
}

export function parseOrderbookPairsCardFence(rawBody: string): OrderbookPairsCardData | null {
  try {
    const parsed = JSON.parse(rawBody) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    if (!Array.isArray(parsed.pairs)) return null;
    const pairs: OrderbookPairsCardRow[] = parsed.pairs
      .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object' && !Array.isArray(item)))
      .map((item) => ({
        pairKey: cleanStr(item.pairKey, 200),
        pairLabel: cleanStr(item.pairLabel, 48),
        baseSymbol: cleanStr(item.baseSymbol, 24),
        quoteSymbol: cleanStr(item.quoteSymbol, 24),
        lastPrice: cleanStr(item.lastPrice, 48) || '—',
        bestBid: cleanStr(item.bestBid, 48) || '—',
        bestAsk: cleanStr(item.bestAsk, 48) || '—',
        change24hPct: cleanStr(item.change24hPct, 24) || '0.00%',
        changeDir: cleanDir(item.changeDir),
        volume24hBase: cleanStr(item.volume24hBase, 48) || '0',
        volume24hQuote: cleanStr(item.volume24hQuote, 48) || '0',
        askCount: Math.max(0, Math.floor(cleanNum(item.askCount))),
        bidCount: Math.max(0, Math.floor(cleanNum(item.bidCount))),
        ...(item.isSpaceBase === true ? { isSpaceBase: true } : {}),
        ...(item.isTokenPair === true ? { isTokenPair: true } : {}),
      }))
      .filter((row) => Boolean(row.pairKey && row.pairLabel));
    return {
      pairs,
      totalPairs: Math.max(pairs.length, Math.floor(cleanNum(parsed.totalPairs, pairs.length))),
      ...(typeof parsed.fetchedAt === 'number' && Number.isFinite(parsed.fetchedAt)
        ? { fetchedAt: parsed.fetchedAt }
        : {}),
    };
  } catch {
    return null;
  }
}

export function parseOrderbookDepthCardFence(rawBody: string): OrderbookDepthCardData | null {
  try {
    const parsed = JSON.parse(rawBody) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const pairKey = cleanStr(parsed.pairKey, 200);
    const pairLabel = cleanStr(parsed.pairLabel, 48);
    if (!pairKey || !pairLabel) return null;

    const parseLevels = (arr: unknown): OrderbookDepthRowData[] => {
      if (!Array.isArray(arr)) return [];
      return arr
        .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object' && !Array.isArray(x)))
        .map((x) => ({
          price: cleanStr(x.price, 48) || '—',
          baseAmount: cleanStr(x.baseAmount, 48) || '0',
          quoteTotal: cleanStr(x.quoteTotal, 48) || '0',
          orderCount: Math.max(1, Math.floor(cleanNum(x.orderCount, 1))),
          depthPct: Math.max(0, Math.min(100, cleanNum(x.depthPct, 0))),
        }));
    };

    const trades: OrderbookRecentTradeRowData[] = Array.isArray(parsed.trades)
      ? parsed.trades
          .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object' && !Array.isArray(x)))
          .map((x) => ({
            txid: cleanStr(x.txid, 80),
            side: x.side === 'sell' ? 'sell' as const : 'buy' as const,
            price: cleanStr(x.price, 48) || '—',
            baseAmount: cleanStr(x.baseAmount, 48) || '0',
            quoteAmount: cleanStr(x.quoteAmount, 48) || '0',
            tradeTime: cleanNum(x.tradeTime, 0),
            ...(x.isMempool === true ? { isMempool: true } : {}),
          }))
      : [];

    return {
      pairKey,
      pairLabel,
      baseSymbol: cleanStr(parsed.baseSymbol, 24) || pairLabel.split('/')[0] || 'BASE',
      quoteSymbol: cleanStr(parsed.quoteSymbol, 24) || pairLabel.split('/')[1] || 'SPACE',
      lastPrice: cleanStr(parsed.lastPrice, 48) || '—',
      bestBid: cleanStr(parsed.bestBid, 48) || '—',
      bestAsk: cleanStr(parsed.bestAsk, 48) || '—',
      spreadPct: cleanStr(parsed.spreadPct, 24) || '—',
      change24hPct: cleanStr(parsed.change24hPct, 24) || '0.00%',
      changeDir: cleanDir(parsed.changeDir),
      ...(cleanStr(parsed.high24h, 48) ? { high24h: cleanStr(parsed.high24h, 48) } : {}),
      ...(cleanStr(parsed.low24h, 48) ? { low24h: cleanStr(parsed.low24h, 48) } : {}),
      ...(cleanStr(parsed.volume24hBase, 48) ? { volume24hBase: cleanStr(parsed.volume24hBase, 48) } : {}),
      ...(cleanStr(parsed.volume24hQuote, 48) ? { volume24hQuote: cleanStr(parsed.volume24hQuote, 48) } : {}),
      askCount: Math.max(0, Math.floor(cleanNum(parsed.askCount))),
      bidCount: Math.max(0, Math.floor(cleanNum(parsed.bidCount))),
      asks: parseLevels(parsed.asks),
      bids: parseLevels(parsed.bids),
      trades,
      ...(typeof parsed.updatedAt === 'number' && Number.isFinite(parsed.updatedAt)
        ? { updatedAt: parsed.updatedAt }
        : {}),
    };
  } catch {
    return null;
  }
}

export function parseOrderbookMyOrdersCardFence(rawBody: string): OrderbookMyOrdersCardData | null {
  try {
    const parsed = JSON.parse(rawBody) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const address = cleanStr(parsed.address, 80);
    if (!address) return null;

    const orders: OrderbookMyOrderRowData[] = Array.isArray(parsed.orders)
      ? parsed.orders
          .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object' && !Array.isArray(x)))
          .map((x) => ({
            outpoint: cleanStr(x.outpoint, 80),
            txid: cleanStr(x.txid, 80),
            vout: Math.max(0, Math.floor(cleanNum(x.vout, 0))),
            pairKey: cleanStr(x.pairKey, 200),
            pairLabel: cleanStr(x.pairLabel, 48),
            baseSymbol: cleanStr(x.baseSymbol, 24),
            quoteSymbol: cleanStr(x.quoteSymbol, 24),
            side: x.side === 'sell' ? 'sell' as const : 'buy' as const,
            contractSide: (
              x.contractSide === 'token' || x.contractSide === 'ask' || x.contractSide === 'bid'
                ? x.contractSide
                : 'ask'
            ) as 'ask' | 'bid' | 'token',
            price: cleanStr(x.price, 48) || '—',
            remainBase: cleanStr(x.remainBase, 48) || '0',
            remainQuote: cleanStr(x.remainQuote, 48) || '0',
            status: cleanStr(x.status, 24) || 'open',
            ...(x.isMempool === true ? { isMempool: true } : {}),
            ...(x.softLocked === true ? { softLocked: true } : {}),
            ...(typeof x.createdAt === 'number' && Number.isFinite(x.createdAt) ? { createdAt: x.createdAt } : {}),
          }))
          .filter((o) => Boolean(o.outpoint && o.txid))
      : [];

    const refundableFillers: OrderbookRefundableRowData[] = Array.isArray(parsed.refundableFillers)
      ? parsed.refundableFillers
          .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object' && !Array.isArray(x)))
          .map((x) => ({
            kind: x.kind === 'token_filler' ? 'token_filler' as const : 'bid_filler' as const,
            fillerOutpoint: cleanStr(x.fillerOutpoint, 80),
            tokenSymbol: cleanStr(x.tokenSymbol, 24) || 'TOKEN',
            humanAmount: cleanStr(x.humanAmount, 48) || '0',
            ...(typeof x.time === 'number' && Number.isFinite(x.time) ? { time: x.time } : {}),
          }))
          .filter((f) => Boolean(f.fillerOutpoint))
      : [];

    return {
      ...(cleanStr(parsed.botName, 64) ? { botName: cleanStr(parsed.botName, 64) } : {}),
      address,
      orders,
      refundableFillers,
      totalOpenCount: Math.max(orders.length, Math.floor(cleanNum(parsed.totalOpenCount, orders.length))),
      totalRefundableCount: Math.max(
        refundableFillers.length,
        Math.floor(cleanNum(parsed.totalRefundableCount, refundableFillers.length)),
      ),
    };
  } catch {
    return null;
  }
}

export function parseOrderbookReceiptCardFence(rawBody: string): OrderbookReceiptCardData | null {
  try {
    const parsed = JSON.parse(rawBody) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const action = parsed.action;
    if (action !== 'place' && action !== 'take' && action !== 'cancel' && action !== 'refund') {
      return null;
    }
    const address = cleanStr(parsed.address, 80);
    if (!address) return null;
    const txids = Array.isArray(parsed.txids)
      ? parsed.txids.map((x) => cleanStr(x, 80)).filter(Boolean)
      : [];

    return {
      action,
      ...(cleanStr(parsed.pairKey, 200) ? { pairKey: cleanStr(parsed.pairKey, 200) } : {}),
      ...(cleanStr(parsed.pairLabel, 48) ? { pairLabel: cleanStr(parsed.pairLabel, 48) } : {}),
      ...(cleanStr(parsed.baseSymbol, 24) ? { baseSymbol: cleanStr(parsed.baseSymbol, 24) } : {}),
      ...(cleanStr(parsed.quoteSymbol, 24) ? { quoteSymbol: cleanStr(parsed.quoteSymbol, 24) } : {}),
      ...(parsed.side === 'buy' || parsed.side === 'sell' ? { side: parsed.side } : {}),
      ...(cleanStr(parsed.contractType, 64) ? { contractType: cleanStr(parsed.contractType, 64) } : {}),
      ...(cleanStr(parsed.limitPrice, 48) ? { limitPrice: cleanStr(parsed.limitPrice, 48) } : {}),
      ...(cleanStr(parsed.avgPrice, 48) ? { avgPrice: cleanStr(parsed.avgPrice, 48) } : {}),
      ...(cleanStr(parsed.requestedAmount, 48) ? { requestedAmount: cleanStr(parsed.requestedAmount, 48) } : {}),
      ...(cleanStr(parsed.matchedAmount, 48) ? { matchedAmount: cleanStr(parsed.matchedAmount, 48) } : {}),
      ...(cleanStr(parsed.restingAmount, 48) ? { restingAmount: cleanStr(parsed.restingAmount, 48) } : {}),
      ...(cleanStr(parsed.totalQuote, 48) ? { totalQuote: cleanStr(parsed.totalQuote, 48) } : {}),
      ...(cleanStr(parsed.feeQuote, 48) ? { feeQuote: cleanStr(parsed.feeQuote, 48) } : {}),
      ...(cleanStr(parsed.feeSymbol, 24) ? { feeSymbol: cleanStr(parsed.feeSymbol, 24) } : {}),
      ...(typeof parsed.legsCount === 'number' && Number.isFinite(parsed.legsCount)
        ? { legsCount: Math.max(0, Math.floor(parsed.legsCount)) }
        : {}),
      ...(cleanStr(parsed.outpoint, 80) ? { outpoint: cleanStr(parsed.outpoint, 80) } : {}),
      ...(typeof parsed.refundedItemsCount === 'number' && Number.isFinite(parsed.refundedItemsCount)
        ? { refundedItemsCount: Math.max(0, Math.floor(parsed.refundedItemsCount)) }
        : {}),
      ...(cleanStr(parsed.refundSummary, 160) ? { refundSummary: cleanStr(parsed.refundSummary, 160) } : {}),
      txids,
      ...(typeof parsed.verified === 'boolean' ? { verified: parsed.verified } : {}),
      ...(typeof parsed.broadcasted === 'boolean' ? { broadcasted: parsed.broadcasted } : {}),
      address,
      ...(cleanStr(parsed.botName, 64) ? { botName: cleanStr(parsed.botName, 64) } : {}),
      ...(cleanStr(parsed.note, 300) ? { note: cleanStr(parsed.note, 300) } : {}),
    };
  } catch {
    return null;
  }
}

export function formatOrderbookPairsCardFence(data: OrderbookPairsCardData): string {
  return `\`\`\`${ORDERBOOK_PAIRS_CARD_FENCE_TAG}\n${JSON.stringify(data, null, 2)}\n\`\`\``;
}

export function formatOrderbookDepthCardFence(data: OrderbookDepthCardData): string {
  return `\`\`\`${ORDERBOOK_DEPTH_CARD_FENCE_TAG}\n${JSON.stringify(data, null, 2)}\n\`\`\``;
}

export function formatOrderbookMyOrdersCardFence(data: OrderbookMyOrdersCardData): string {
  return `\`\`\`${ORDERBOOK_MY_ORDERS_CARD_FENCE_TAG}\n${JSON.stringify(data, null, 2)}\n\`\`\``;
}

export function formatOrderbookReceiptCardFence(data: OrderbookReceiptCardData): string {
  return `\`\`\`${ORDERBOOK_RECEIPT_CARD_FENCE_TAG}\n${JSON.stringify(data, null, 2)}\n\`\`\``;
}
