/**
 * Host agent tools for the MetaID Market MVC Orderbook V3 DEX (`metaid.market/book`).
 *
 * Exposes 4 read-only tools (pairs list, pair depth/trades/klines, route quote,
 * my open orders & refundable escrows) and 4 owner-confirmed write tools
 * (place limit order with crossing auto-match, execute market/capped take,
 * cancel open order, refund stranded escrow fillers via OP_REFUND).
 *
 * Every visual tool appends a validated protocol card fence (`orderbook-pairs-card`,
 * `orderbook-depth-card`, `orderbook-quote-card`, `orderbook-my-orders-card`, `orderbook-receipt-card`)
 * captured by `nftCardTurnBackstop` so rich cards always reach chat cleanly.
 */

import { z } from 'zod';
import { isChainWriteAllowed } from './runtimeDataPaths';
import {
  applyRawPriceSlippage,
  formatHumanPriceFromRaw,
  formatRawAmount,
  getPairDisplayLabel,
  humanPriceToContractFraction,
  isTokenPairKey,
  parseAmountToRaw,
  SPACE_DECIMALS,
  type OrderbookPairSummary,
} from '../services/mvcOrderbookClient';
import type {
  OrderbookExecutionReceipt,
  OrderbookMyOrdersResult,
  OrderbookPairDetailResult,
  OrderbookQuoteResult,
} from '../services/mvcOrderbookService';
import {
  formatOrderbookDepthCardFence,
  formatOrderbookMyOrdersCardFence,
  formatOrderbookPairsCardFence,
  formatOrderbookQuoteCardFence,
  formatOrderbookReceiptCardFence,
  normalizeOrderbookQuote,
  type OrderbookDepthCardData,
  type OrderbookMyOrdersCardData,
  type OrderbookPairsCardData,
  type OrderbookReceiptCardData,
} from '../../renderer/components/chat/orderbookCardSyntax';
import { formatFtTradesCardFence } from '../../renderer/components/chat/ftCardSyntax';

const ORDERBOOK_TAKE_SLIPPAGE_BPS = 300; // ±3% host-enforced price bound on market/taker sweeps

type SdkToolFactory = (
  name: string,
  description: string,
  schema: Record<string, unknown>,
  handler: (args: any) => Promise<unknown>,
) => unknown;

export interface OrderbookAssetActionConfirmationInfo {
  toolName: 'orderbook_place' | 'orderbook_take' | 'orderbook_cancel' | 'orderbook_cancel_all' | 'orderbook_refund';
  summaryZh: string;
  summaryEn: string;
  details: Record<string, unknown>;
}

export interface MvcOrderbookToolsControl {
  resolveBotIdentity?(metabotId: number): { botName: string; mvcAddress: string };
  listPairs(): Promise<{ pairs: OrderbookPairSummary[]; lastSeq: number; fetchedAt: number }>;
  getPairDetail(input: {
    pair: string;
    depthLevels?: number;
    tradesLimit?: number;
    klineInterval?: string;
    klineLimit?: number;
  }): Promise<OrderbookPairDetailResult>;
  quoteTake(input: {
    pair: string;
    side: 'buy' | 'sell';
    amount: string | number;
    limitPrice?: string | number;
    maxLegs?: number;
  }): Promise<OrderbookQuoteResult>;
  getMyOrders(input: {
    metabotId?: number;
    address?: string;
    pair?: string;
    side?: 'ask' | 'bid';
    status?: 'open' | 'all';
    includeRefunds?: boolean;
  }): Promise<OrderbookMyOrdersResult>;
  placeLimitOrder(input: {
    metabotId: number;
    pair: string;
    side: 'buy' | 'sell';
    price: string | number;
    amount: string | number;
    autoMatch?: boolean;
  }): Promise<OrderbookExecutionReceipt>;
  executeMarketOrder(input: {
    metabotId: number;
    pair: string;
    side: 'buy' | 'sell';
    amount: string | number;
    limitPrice?: string | number;
    maxLegs?: number;
    priceBoundRaw?: { kind: 'max' | 'min'; priceNum: string; priceDen: string };
    maxTotalQuoteRaw?: string;
  }): Promise<OrderbookExecutionReceipt>;
  cancelOrder(input: {
    metabotId: number;
    outpoint?: string;
    orderTxid?: string;
    orderVout?: number;
  }): Promise<OrderbookExecutionReceipt>;
  cancelAllOrders?(input: {
    metabotId: number;
    pair?: string;
  }): Promise<{
    address: string;
    botName: string;
    canceledCount: number;
    txids: string[];
    errors: string[];
    pairLabel?: string;
  }>;
  getMyTrades?(input: {
    metabotId: number;
    pair: string;
    limit?: number;
  }): Promise<{
    pair: OrderbookPairSummary;
    pairLabel: string;
    baseSymbol: string;
    quoteSymbol: string;
    address: string;
    trades: Array<{
      txid: string;
      mySide: 'buy' | 'sell';
      humanPrice: string;
      humanBase: string;
      humanQuote: string;
      tradeTime: number;
    }>;
    totalBaseVolume: string;
    totalQuoteVolume: string;
  }>;
  refundFillers(input: {
    metabotId: number;
    fillerOutpoints?: string[];
  }): Promise<OrderbookExecutionReceipt>;
}

function textResult(text: string, isError = false) {
  return { content: [{ type: 'text' as const, text }], ...(isError ? { isError: true } : {}) };
}

function readOnlyResult() {
  return textResult('This instance is read-only. No orderbook transaction was submitted. Use orderbook_quote for a dry-run quote.', true);
}

// Search also accepts reversed pairs. Directional actions must never silently
// treat a requested buy of the quote asset as a buy of the base asset.
function checkPairDirection(input: string, pair: OrderbookPairSummary): void {
  const text = String(input).trim().toLowerCase();
  if (text === pair.pairKey.toLowerCase()) return;
  const normalize = (symbol: string) => symbol.toLowerCase().replace(/^\$+/, '').replace(/^wbtc$/, 'mbtc');
  const parts = text.split(/[/_\s-]+/).map(normalize).filter(Boolean);
  const base = normalize(pair.symbol || 'BASE');
  const quote = normalize(pair.quoteSymbol || 'SPACE');
  if (parts.length === 2 && parts[0] === base && parts[1] === quote) return;
  if (parts.length === 1 && (parts[0] === base || (!pair.isSpaceBase && parts[0] === pair.tokenID?.toLowerCase()))) return;
  throw new Error(`Check the pair direction. Use ${getPairDisplayLabel(pair)} with amount in ${pair.symbol} and confirm the side again.`);
}

function exactRequestRaw(amount: string | number, decimals: number): bigint {
  const text = String(amount).trim();
  const raw = parseAmountToRaw(text, decimals);
  if (raw <= 0n || (text.includes(',') && !/^\d{1,3}(,\d{3})+(\.\d+)?$/.test(text))
    || /[1-9]/.test(text.split('.')[1]?.slice(decimals) ?? '')) {
    throw new Error('Invalid amount or unsupported token precision.');
  }
  return raw;
}

function fillableRaw(q: OrderbookQuoteResult, side: 'buy' | 'sell', request: bigint): bigint {
  const plan = q.plan;
  if (!plan || q.side !== side || (plan.side !== undefined && plan.side !== side)
    || (plan.pairKey !== undefined && plan.pairKey !== q.pair.pairKey)
    || (plan.requestedToken !== undefined && (!Number.isSafeInteger(plan.requestedToken) || BigInt(plan.requestedToken) !== request))
    || !Number.isSafeInteger(plan.filledToken) || plan.filledToken <= 0 || BigInt(plan.filledToken) > request
    || !Number.isSafeInteger(q.legsCount) || q.legsCount <= 0) {
    throw new Error('No valid fillable quantity for this request. Obtain a fresh quote.');
  }
  return BigInt(plan.filledToken);
}

function estimateMinerFee(q: OrderbookQuoteResult): string {
  const { networkSats, networkFeeSpace } = quotePresentation(q);
  return networkSats !== undefined
    ? `${networkFeeSpace} SPACE (${networkSats} sats)`
    : '—';
}

async function approveFreshOrder(
  confirm: (info: OrderbookAssetActionConfirmationInfo) => Promise<boolean>,
  info: OrderbookAssetActionConfirmationInfo,
): Promise<boolean> {
  const deadline = Date.now() + 60_000;
  const approved = await confirm(info);
  if (approved && Date.now() >= deadline) {
    throw new Error('Orderbook approval expired. No transaction was submitted. Request a fresh quote and approval.');
  }
  return approved;
}

function cardResult(text: string, fence: string, isError = false) {
  return {
    content: [
      { type: 'text' as const, text },
      { type: 'text' as const, text: fence },
    ],
    ...(isError ? { isError: true } : {}),
  };
}

function quotePresentation(q: OrderbookQuoteResult) {
  // Older service results format missing router fees as zero. Only an
  // explicit non-negative raw fee (including zero) supports a debit estimate.
  const { totalFeeSats, estimatedMinerFee } = q.plan;
  const networkSats = Number.isSafeInteger(estimatedMinerFee) && estimatedMinerFee >= 0
    ? estimatedMinerFee : undefined;
  const networkFeeSpace = networkSats === undefined ? undefined : formatRawAmount(networkSats, SPACE_DECIMALS);
  const feeDecimals = q.pair.isSpaceBase ? SPACE_DECIMALS : q.pair.quoteDecimals ?? SPACE_DECIMALS;
  const feeQuote = Number.isSafeInteger(totalFeeSats) && totalFeeSats >= 0
    ? formatRawAmount(totalFeeSats, feeDecimals, feeDecimals) : undefined;
  const protocolFee = feeQuote !== undefined && q.feeSymbol ? `${feeQuote} ${q.feeSymbol}` : undefined;
  const baseSymbol = q.pair.symbol;
  const quoteSymbol = q.pair.quoteSymbol || 'SPACE';
  // A token's ticker alone cannot identify the native SPACE asset.
  const ambiguousSpace = quoteSymbol === 'SPACE' && (
    q.pair.isSpaceBase || q.pair.isTokenPair || q.plan.isSpaceBase || q.plan.isTokenPair || isTokenPairKey(q.pair.pairKey)
    || q.pair.quoteTokenCodeHash || q.pair.quoteTokenID || feeDecimals !== SPACE_DECIMALS
    || !Number.isSafeInteger(q.plan.totalSats) || q.totalQuote !== formatRawAmount(q.plan.totalSats, SPACE_DECIMALS)
  );
  const card = feeQuote === undefined || ambiguousSpace ? null : normalizeOrderbookQuote({
    pairLabel: q.pairLabel, baseSymbol, quoteSymbol, side: q.side,
    requestedAmount: q.requestedAmount, filledBase: q.filledBase, unfilledBase: q.unfilledBase,
    avgPrice: q.avgPriceHuman, totalQuote: q.totalQuote, feeQuote, feeSymbol: q.feeSymbol,
    networkFeeSpace, limitPrice: q.limitPrice, legsCount: q.legsCount, fetchedAt: Date.now(),
  });
  return { card, protocolFee, networkSats, networkFeeSpace };
}

function paymentBotLabel(control: MvcOrderbookToolsControl, metabotId: number): string | undefined {
  const identity = control.resolveBotIdentity?.(metabotId);
  if (!identity) return undefined;
  const clean = (value: string) => value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '').trim();
  const name = Array.from(clean(identity.botName)).slice(0, 64).join('') || `MetaBot #${metabotId}`;
  const address = clean(identity.mvcAddress);
  return /^[A-Za-z0-9]{11,}$/.test(address) ? `${name} (${address.slice(0, 6)}…${address.slice(-4)})` : name;
}

function formatSignedChange(pctStr: string | undefined): {
  text: string;
  dir: 'up' | 'down' | 'flat';
} {
  const n = Number(pctStr ?? '0');
  if (!Number.isFinite(n) || Math.abs(n) < 0.005) {
    return { text: '0.00%', dir: 'flat' };
  }
  return {
    text: `${n > 0 ? '+' : ''}${n.toFixed(2)}%`,
    dir: n > 0 ? 'up' : 'down',
  };
}

function buildPairsCardData(
  pairs: OrderbookPairSummary[],
  fetchedAt: number,
): OrderbookPairsCardData {
  const rows = pairs.map((p) => {
    const baseDecimals = Number.isFinite(p.decimals) ? p.decimals : (p.isSpaceBase ? SPACE_DECIMALS : 8);
    const quoteDecimals = Number.isFinite(p.quoteDecimals) ? p.quoteDecimals! : SPACE_DECIMALS;
    const chg = formatSignedChange(p.change24hPct);
    const baseSymbol = p.symbol || (p.isSpaceBase ? 'SPACE' : 'TOKEN');
    const quoteSymbol = p.quoteSymbol || 'SPACE';
    return {
      pairKey: p.pairKey,
      pairLabel: getPairDisplayLabel(p),
      baseSymbol,
      quoteSymbol,
      lastPrice: formatHumanPriceFromRaw(p.lastPrice, baseDecimals, quoteDecimals),
      bestBid: formatHumanPriceFromRaw(p.bestBid, baseDecimals, quoteDecimals),
      bestAsk: formatHumanPriceFromRaw(p.bestAsk, baseDecimals, quoteDecimals),
      change24hPct: chg.text,
      changeDir: chg.dir,
      volume24hBase: formatRawAmount(p.volume24hToken, baseDecimals, 2),
      volume24hQuote: formatRawAmount(p.volume24hSats, quoteDecimals, 4),
      askCount: p.askCount ?? 0,
      bidCount: p.bidCount ?? 0,
      ...(p.isSpaceBase ? { isSpaceBase: true } : {}),
      ...(p.isTokenPair ? { isTokenPair: true } : {}),
    };
  });
  return {
    pairs: rows,
    totalPairs: rows.length,
    fetchedAt,
  };
}

export function buildDepthCardData(detail: OrderbookPairDetailResult, klineInterval?: string): OrderbookDepthCardData {
  const chg = formatSignedChange(detail.pair.change24hPct);
  const maxAskCum = Math.max(1, ...detail.asks.map((a) => Number(a.cumulativeToken || a.tokenAmount || 0)));
  const maxBidCum = Math.max(1, ...detail.bids.map((b) => Number(b.cumulativeToken || b.tokenAmount || 0)));
  const klines = Array.isArray(detail.klines) && detail.klines.length > 0
    ? detail.klines.slice(-36).map((bar) => ({
        time: bar.time,
        open: formatHumanPriceFromRaw(bar.open, detail.baseDecimals, detail.quoteDecimals),
        high: formatHumanPriceFromRaw(bar.high, detail.baseDecimals, detail.quoteDecimals),
        low: formatHumanPriceFromRaw(bar.low, detail.baseDecimals, detail.quoteDecimals),
        close: formatHumanPriceFromRaw(bar.close, detail.baseDecimals, detail.quoteDecimals),
        volumeBase: formatRawAmount(bar.volumeToken, detail.baseDecimals, 4),
        tradeCount: bar.tradeCount,
      }))
    : undefined;

  return {
    pairKey: detail.pair.pairKey,
    pairLabel: detail.pairLabel,
    baseSymbol: detail.baseSymbol,
    quoteSymbol: detail.quoteSymbol,
    lastPrice: detail.lastPriceHuman,
    bestBid: detail.bestBidHuman,
    bestAsk: detail.bestAskHuman,
    spreadPct: detail.spreadPct,
    change24hPct: chg.text,
    changeDir: chg.dir,
    ...(detail.pair.high24h
      ? { high24h: formatHumanPriceFromRaw(detail.pair.high24h, detail.baseDecimals, detail.quoteDecimals) }
      : {}),
    ...(detail.pair.low24h
      ? { low24h: formatHumanPriceFromRaw(detail.pair.low24h, detail.baseDecimals, detail.quoteDecimals) }
      : {}),
    volume24hBase: detail.volume24hBase,
    volume24hQuote: detail.volume24hQuote,
    askCount: detail.pair.askCount ?? detail.asks.length,
    bidCount: detail.pair.bidCount ?? detail.bids.length,
    asks: detail.asks.slice(0, 8).map((a) => ({
      price: a.humanPrice,
      baseAmount: a.humanBase,
      quoteTotal: a.humanQuote,
      orderCount: a.orderCount ?? 1,
      depthPct: Math.min(100, Math.round((Number(a.cumulativeToken || a.tokenAmount || 0) / maxAskCum) * 100)),
    })),
    bids: detail.bids.slice(0, 8).map((b) => ({
      price: b.humanPrice,
      baseAmount: b.humanBase,
      quoteTotal: b.humanQuote,
      orderCount: b.orderCount ?? 1,
      depthPct: Math.min(100, Math.round((Number(b.cumulativeToken || b.tokenAmount || 0) / maxBidCum) * 100)),
    })),
    trades: detail.trades.slice(0, 12).map((t) => ({
      txid: t.txid,
      side: t.side,
      price: t.humanPrice,
      baseAmount: t.humanBase,
      quoteAmount: t.humanQuote,
      tradeTime: t.tradeTime,
      ...(t.isMempool ? { isMempool: true } : {}),
    })),
    ...(klines ? { klines } : {}),
    ...(klineInterval ? { klineInterval } : {}),
    updatedAt: detail.depth.updatedAt,
  };
}

export function buildMyOrdersCardData(res: OrderbookMyOrdersResult): OrderbookMyOrdersCardData {
  return {
    ...(res.metabotId != null ? { metabotId: res.metabotId } : {}),
    ...(res.botName ? { botName: res.botName } : {}),
    address: res.address,
    orders: res.orders.slice(0, 30).map((o) => ({
      outpoint: o.outpoint,
      txid: o.txid,
      vout: o.vout,
      pairKey: o.pairKey,
      pairLabel: o.pairLabel,
      baseSymbol: o.baseSymbol,
      quoteSymbol: o.quoteSymbol,
      side: o.humanSide,
      contractSide: o.contractSide,
      price: o.priceHuman,
      remainBase: o.remainBase,
      remainQuote: o.remainQuote,
      status: o.status,
      ...(o.isMempool ? { isMempool: true } : {}),
      ...(o.softLocked ? { softLocked: true } : {}),
      ...(o.createdAt ? { createdAt: o.createdAt } : {}),
    })),
    refundableFillers: res.refundableFillers.slice(0, 20).map((f) => ({
      kind: f.kind,
      fillerOutpoint: `${f.fillerTxid}:${f.fillerVout}`,
      tokenSymbol: f.tokenSymbol || 'TOKEN',
      humanAmount: f.humanAmount,
      ...(f.time ? { time: f.time } : {}),
    })),
    totalOpenCount: res.orders.length,
    totalRefundableCount: res.refundableFillers.length,
  };
}

function buildReceiptCardData(receipt: OrderbookExecutionReceipt): OrderbookReceiptCardData {
  return {
    action: receipt.action,
    ...(receipt.pairKey ? { pairKey: receipt.pairKey } : {}),
    ...(receipt.pairLabel ? { pairLabel: receipt.pairLabel } : {}),
    ...(receipt.baseSymbol ? { baseSymbol: receipt.baseSymbol } : {}),
    ...(receipt.quoteSymbol ? { quoteSymbol: receipt.quoteSymbol } : {}),
    ...(receipt.side ? { side: receipt.side } : {}),
    ...(receipt.contractType ? { contractType: receipt.contractType } : {}),
    ...(receipt.limitPrice ? { limitPrice: receipt.limitPrice } : {}),
    ...(receipt.avgPrice ? { avgPrice: receipt.avgPrice } : {}),
    ...(receipt.requestedAmount ? { requestedAmount: receipt.requestedAmount } : {}),
    ...(receipt.matchedAmount ? { matchedAmount: receipt.matchedAmount } : {}),
    ...(receipt.restingAmount ? { restingAmount: receipt.restingAmount } : {}),
    ...(receipt.totalQuote ? { totalQuote: receipt.totalQuote } : {}),
    ...(receipt.feeQuote ? { feeQuote: receipt.feeQuote } : {}),
    ...(receipt.feeSymbol ? { feeSymbol: receipt.feeSymbol } : {}),
    ...(receipt.legsCount !== undefined ? { legsCount: receipt.legsCount } : {}),
    ...(receipt.outpoint ? { outpoint: receipt.outpoint } : {}),
    ...(receipt.refundedItemsCount !== undefined ? { refundedItemsCount: receipt.refundedItemsCount } : {}),
    ...(receipt.refundSummary ? { refundSummary: receipt.refundSummary } : {}),
    txids: receipt.txids,
    verified: receipt.verified,
    broadcasted: receipt.broadcasted,
    address: receipt.address,
    ...(receipt.botName ? { botName: receipt.botName } : {}),
    ...(receipt.note ? { note: receipt.note } : {}),
  };
}

export function buildMvcOrderbookAgentTools(deps: {
  tool: SdkToolFactory;
  control: MvcOrderbookToolsControl;
  sessionId: string;
  resolveMetabotId: (sessionId: string) => number | undefined;
  isStudioOwnerSession?: () => boolean;
  confirmAssetAction?: (info: OrderbookAssetActionConfirmationInfo) => Promise<boolean>;
}): unknown[] {
  const { tool, control, sessionId, resolveMetabotId, confirmAssetAction } = deps;

  return [
    tool(
      'orderbook_pairs',
      'List all active MVC Orderbook V3 DEX trading pairs on metaid.market/book (such as SPACE/mBTC, METAID/mBTC, MC/SPACE) with live last price, best bid/ask, 24h change, 24h volume, and order counts. Emits an ```orderbook-pairs-card block — preserve it verbatim in your reply.',
      {},
      async () => {
        try {
          const { pairs, fetchedAt } = await control.listPairs();
          const card = buildPairsCardData(pairs, fetchedAt);
          const summaryLines = card.pairs.map(
            (p) =>
              `- ${p.pairLabel}: last=${p.lastPrice} ${p.quoteSymbol}, bid=${p.bestBid}, ask=${p.bestAsk}, 24h=${p.change24hPct}, vol24h=${p.volume24hBase} ${p.baseSymbol} (${p.volume24hQuote} ${p.quoteSymbol}), asks=${p.askCount}/bids=${p.bidCount}`,
          );
          const text = [
            `MVC Orderbook V3 DEX listed pairs (${card.totalPairs}):`,
            ...summaryLines,
            'Include the ```orderbook-pairs-card block verbatim in your reply without duplicating the full table in prose.',
          ].join('\n');
          return cardResult(text, formatOrderbookPairsCardFence(card));
        } catch (err) {
          return textResult(`orderbook_pairs failed: ${err instanceof Error ? err.message : String(err)}`, true);
        }
      },
    ),

    tool(
      'orderbook_depth',
      'Inspect a specific MVC Orderbook V3 DEX trading pair (e.g. "SPACE/mBTC", "METAID/mBTC", "MC/SPACE", or pairKey): live aggregated asks/bids depth, best bid/ask, spread, 24h stats, recent trades, and optional klines (great for price monitoring / alerts). Emits an ```orderbook-depth-card block — preserve it verbatim in your reply.',
      {
        pair: z.string().min(1).describe('Trading pair label (e.g. "SPACE/mBTC", "METAID/mBTC", "MC/SPACE") or pairKey.'),
        depth_levels: z.number().int().min(1).max(30).optional().describe('Number of ask and bid price levels to return (default 8).'),
        trades_limit: z.number().int().min(1).max(40).optional().describe('Number of recent trades to return (default 12).'),
        kline_interval: z.enum(['1m', '5m', '15m', '30m', '1h', '4h', '1d']).optional().describe('Optional K-line interval to fetch recent candle stats for the K-line chart or price alerts (default "15m").'),
      },
      async (args) => {
        try {
          const klineInterval = args.kline_interval ?? '15m';
          const detail = await control.getPairDetail({
            pair: String(args.pair),
            depthLevels: args.depth_levels ?? 8,
            tradesLimit: args.trades_limit ?? 12,
            klineInterval,
            klineLimit: 24,
          });
          const card = buildDepthCardData(detail, klineInterval);
          const topAsk = card.asks[0] ? `${card.asks[0].price} (${card.asks[0].baseAmount} ${card.baseSymbol})` : 'none';
          const topBid = card.bids[0] ? `${card.bids[0].price} (${card.bids[0].baseAmount} ${card.baseSymbol})` : 'none';
          const lines = [
            `${card.pairLabel} · last=${card.lastPrice} ${card.quoteSymbol} (${card.change24hPct}) · spread=${card.spreadPct}`,
            `Best Ask: ${topAsk} · Best Bid: ${topBid} · 24h Vol: ${card.volume24hBase || '0'} ${card.baseSymbol} (${card.volume24hQuote || '0'} ${card.quoteSymbol})`,
            `Returned ${card.asks.length} ask levels, ${card.bids.length} bid levels, ${card.trades.length} recent trades.`,
          ];
          if (detail.klines && detail.klines.length > 0) {
            const latest = detail.klines[detail.klines.length - 1];
            lines.push(
              `Latest ${klineInterval} bar: O=${formatHumanPriceFromRaw(latest.open, detail.baseDecimals, detail.quoteDecimals)} H=${formatHumanPriceFromRaw(latest.high, detail.baseDecimals, detail.quoteDecimals)} L=${formatHumanPriceFromRaw(latest.low, detail.baseDecimals, detail.quoteDecimals)} C=${formatHumanPriceFromRaw(latest.close, detail.baseDecimals, detail.quoteDecimals)} (${latest.tradeCount} trades)`,
            );
          }
          lines.push('Include the ```orderbook-depth-card block verbatim in your reply.');
          return cardResult(lines.join('\n'), formatOrderbookDepthCardFence(card));
        } catch (err) {
          return textResult(`orderbook_depth failed: ${err instanceof Error ? err.message : String(err)}`, true);
        }
      },
    ),

    tool(
      'orderbook_quote',
      'Dry-run Smart Order Router quote for buying or selling on MVC Orderbook V3 DEX without signing or spending funds. Returns exact fillable base quantity, weighted average price, quote total, protocol fee, miner fee estimate, and matched UTXO leg count. Preserve any emitted ```orderbook-quote-card block verbatim in your reply.',
      {
        pair: z.string().min(1).describe('Trading pair (e.g. "MC/SPACE", "SPACE/mBTC", "METAID/mBTC").'),
        side: z.enum(['buy', 'sell']).describe('Order direction in canonical pair orientation ("buy" buys base token with quote; "sell" sells base token for quote).'),
        amount: z.union([z.string(), z.number()]).describe('Base token quantity in human units (e.g. "100" for 100 MC or 100 SPACE).'),
        limit_price: z.union([z.string(), z.number()]).optional().describe('Optional limit price cap in Quote per 1 Base (max price for buy, min price for sell).'),
        max_legs: z.number().int().min(1).max(20).optional().describe('Optional max counterparty UTXO legs to match.'),
      },
      async (args) => {
        try {
          const q = await control.quoteTake({
            pair: String(args.pair),
            side: args.side,
            amount: args.amount,
            limitPrice: args.limit_price,
            maxLegs: args.max_legs,
          });
          checkPairDirection(args.pair, q.pair);
          const baseSym = q.pair.symbol || 'BASE';
          const quoteSym = q.pair.quoteSymbol || 'SPACE';
          const { card, protocolFee, networkSats } = quotePresentation(q);
          const lines = [
            `Smart Order Router Quote · ${q.pairLabel} (${q.side.toUpperCase()})`,
            `- Requested: ${q.requestedAmount} ${baseSym}${q.limitPrice ? ` (limit ${q.limitPrice} ${quoteSym})` : ''}`,
            `- Fillable: ${q.filledBase} ${baseSym} (unfilled: ${q.unfilledBase} ${baseSym}) across ${q.legsCount} UTXO leg(s)`,
            `- Avg Price: ${q.avgPriceHuman} ${quoteSym}/${baseSym}`,
            `- Total Quote: ${q.totalQuote} ${quoteSym} · Protocol Fee: ${protocolFee ?? 'unknown'} · Est. Miner Fee: ${networkSats === undefined ? 'unknown' : networkSats + ' sats'}`,
          ];
          const text = lines.join('\n');
          return card ? cardResult(text, formatOrderbookQuoteCardFence(card)) : textResult(text);
        } catch (err) {
          return textResult(`orderbook_quote failed: ${err instanceof Error ? err.message : String(err)}`, true);
        }
      },
    ),

    tool(
      'orderbook_my_orders',
      'List the active MetaBot wallet open (or historical) MVC Orderbook V3 limit orders and any stranded refundable escrow fillers (OP_REFUND). Emits an ```orderbook-my-orders-card block — preserve it verbatim in your reply.',
      {
        pair: z.string().optional().describe('Optional pair filter (e.g. "MC/SPACE", "SPACE/mBTC"). Omit for all pairs.'),
        side: z.enum(['ask', 'bid']).optional().describe('Optional canonical side filter ("ask" or "bid").'),
        status: z.enum(['open', 'all']).optional().describe('Filter by "open" (default) or "all" (open + historical).'),
        address: z.string().optional().describe('Optional MVC address override; defaults to the active session MetaBot MVC wallet.'),
      },
      async (args) => {
        try {
          const metabotId = resolveMetabotId(sessionId);
          if (!args.address && metabotId == null) {
            return textResult('No active MetaBot wallet is bound to this session.', true);
          }
          const res = await control.getMyOrders({
            metabotId,
            address: args.address,
            pair: args.pair,
            side: args.side,
            status: args.status ?? 'open',
            includeRefunds: true,
          });
          const card = buildMyOrdersCardData(res);
          const lines = [
            `MVC Orderbook orders for ${res.botName || res.address} (${res.address}):`,
            `- Open/Listed orders: ${card.totalOpenCount}`,
            `- Refundable stranded escrows (OP_REFUND): ${card.totalRefundableCount}`,
            ...card.orders.slice(0, 10).map(
              (o) => `  • [${o.side.toUpperCase()}] ${o.pairLabel} @ ${o.price} ${o.quoteSymbol} · remain ${o.remainBase} ${o.baseSymbol} · outpoint=${o.outpoint}`,
            ),
            ...card.refundableFillers.slice(0, 5).map(
              (f) => `  • [REFUNDABLE ${f.kind}] ${f.humanAmount} ${f.tokenSymbol} · filler=${f.fillerOutpoint}`,
            ),
            'Include the ```orderbook-my-orders-card block verbatim in your reply.',
          ];
          return cardResult(lines.join('\n'), formatOrderbookMyOrdersCardFence(card));
        } catch (err) {
          return textResult(`orderbook_my_orders failed: ${err instanceof Error ? err.message : String(err)}`, true);
        }
      },
    ),

    tool(
      'orderbook_place',
      'Place a non-custodial limit buy or sell order on MVC Orderbook V3 DEX (metaid.market/book). Automatically matches crossing opposite orders at or better than the limit price first (unless auto_match=false), then posts any remaining quantity as a resting on-chain contract order (0% maker fee, partial fill enabled). Requires owner confirmation. Emits an ```orderbook-receipt-card block.',
      {
        pair: z.string().min(1).describe('Trading pair (e.g. "SPACE/mBTC", "METAID/mBTC", "MC/SPACE").'),
        side: z.enum(['buy', 'sell']).describe('"buy" buys base token using quote; "sell" sells base token for quote.'),
        price: z.union([z.string(), z.number()]).describe('Limit price in Quote per 1 Base (human units, e.g. "0.105").'),
        amount: z.union([z.string(), z.number()]).describe('Base token quantity in human units (e.g. "100").'),
        auto_match: z.boolean().optional().describe('Whether to auto-match crossing liquidity at/better than limit price before resting the remainder (default true).'),
      },
      async (args) => {
        if (!isChainWriteAllowed()) return readOnlyResult();
        const metabotId = resolveMetabotId(sessionId);
        if (metabotId == null) {
          return textResult('No active MetaBot wallet is bound to this session.', true);
        }
        if (!confirmAssetAction) {
          return textResult('Owner confirmation is unavailable in this session; refusing to place an on-chain order.', true);
        }
        try {
          const detail = await control.getPairDetail({ pair: String(args.pair), depthLevels: 1, tradesLimit: 1 });
          checkPairDirection(args.pair, detail.pair);
          const sideLabelEn = args.side === 'buy' ? 'BUY' : 'SELL';
          const sideLabelZh = args.side === 'buy' ? '买入' : '卖出';
          const priceStr = String(args.price).trim();
          const { baseDecimals, quoteDecimals, baseSymbol, quoteSymbol } = detail;
          const amount = exactRequestRaw(args.amount, baseDecimals);
          const amtStr = formatRawAmount(amount, baseDecimals, baseDecimals);
          const price = humanPriceToContractFraction(priceStr, baseDecimals, quoteDecimals);
          if (!price || (priceStr.includes(',') && !/^\d{1,3}(,\d{3})+(\.\d+)?$/.test(priceStr))) {
            return textResult('Invalid limit price.', true);
          }
          const den = BigInt(price.priceDen);
          const principal = (amount * BigInt(price.priceNum) + den - 1n) / den;
          const estTotalStr = formatRawAmount(principal, quoteDecimals, quoteDecimals);
          let crossing: OrderbookQuoteResult | undefined;
          if (args.auto_match !== false) {
            try {
              crossing = await control.quoteTake({
                pair: detail.pair.pairKey,
                side: args.side,
                amount: amtStr,
                limitPrice: priceStr,
              });
            } catch (err) {
              const message = err instanceof Error ? err.message : String(err);
              if (!/no available (buy|sell) liquidity|no fillable orders satisfy minfill\/dust/i.test(message)) throw err;
            }
          }
          if (crossing && crossing.pair.pairKey !== detail.pair.pairKey) {
            throw new Error('Limit preview returned a different trading pair.');
          }
          const matched = crossing && (crossing.legsCount !== 0 || crossing.plan?.filledToken !== 0)
            ? fillableRaw(crossing, args.side, amount) : 0n;
          const fill = formatRawAmount(matched, baseDecimals, baseDecimals);
          const rest = formatRawAmount(amount - matched, baseDecimals, baseDecimals);
          const networkFee = crossing && matched ? estimateMinerFee(crossing) : '—';
          const protocolFee = crossing && matched ? `${crossing.feeQuote} ${crossing.feeSymbol}` : '0';
          const previewZh = args.auto_match === false
            ? '仅挂单，不主动撮合'
            : `预计立即成交 ${fill} ${baseSymbol}，余量 ${rest} ${baseSymbol} 将尝试挂单。预估撮合协议费 ${protocolFee}，撮合网络费 ${networkFee}`;
          const previewEn = args.auto_match === false
            ? 'Resting order only, no automatic matching'
            : `Estimated immediate fill ${fill} ${baseSymbol}, post remaining ${rest} ${baseSymbol} if possible. Estimated matching protocol fee ${protocolFee}, network fee ${networkFee}`;

          const approved = await approveFreshOrder(confirmAssetAction, {
            toolName: 'orderbook_place',
            summaryZh: `确认限价${sideLabelZh} ${amtStr} ${baseSymbol}（${detail.pairLabel}），单价 ${priceStr} ${quoteSymbol}，按限价计 ${estTotalStr} ${quoteSymbol}？${previewZh}。挂单将锁定资金，网络费另计。`,
            summaryEn: `Confirm limit ${sideLabelEn} of ${amtStr} ${baseSymbol} on ${detail.pairLabel} at ${priceStr} ${quoteSymbol} (${estTotalStr} ${quoteSymbol} at limit)? ${previewEn}. Resting orders lock funds and incur a separate network fee.`,
            details: {
              pair: detail.pairLabel,
              side: args.side,
              price: `${priceStr} ${detail.quoteSymbol}/${detail.baseSymbol}`,
              amount: `${amtStr} ${detail.baseSymbol}`,
              estimatedTotal: `${estTotalStr} ${detail.quoteSymbol}`,
              autoMatch: args.auto_match !== false,
              estimatedFill: `${fill} ${baseSymbol}`,
              estimatedResting: `${rest} ${baseSymbol}`,
              ...(crossing && matched ? { protocolFee, estimatedMatchingNetworkFee: networkFee } : {}),
            },
          });
          if (!approved) {
            return textResult('Order placement was cancelled by the owner (no transaction signed or broadcast).');
          }

          if (!isChainWriteAllowed()) return readOnlyResult();
          const receipt = await control.placeLimitOrder({
            metabotId,
            pair: detail.pair.pairKey,
            side: args.side,
            price: priceStr,
            amount: amtStr,
            autoMatch: args.auto_match !== false,
          });
          const card = buildReceiptCardData(receipt);
          const text = [
            `Limit ${sideLabelEn} on ${receipt.pairLabel} · matched ${receipt.matchedAmount ?? '—'} ${receipt.baseSymbol}, resting ${receipt.restingAmount ?? 'unconfirmed'} ${receipt.baseSymbol} · txids=${receipt.txids.join(', ') || '(none)'}`,
            receipt.note || '',
            'Include the ```orderbook-receipt-card block verbatim in your reply.',
          ].filter(Boolean).join('\n');
          return cardResult(text, formatOrderbookReceiptCardFence(card));
        } catch (err) {
          return textResult(`orderbook_place failed: ${err instanceof Error ? err.message : String(err)}`, true);
        }
      },
    ),

    tool(
      'orderbook_take',
      'Execute a non-custodial market buy/sell (or price-capped taker sweep) on MVC Orderbook V3 DEX via the Smart Order Router with 25s soft-lock protection. Quotes live depth first and requires owner confirmation. Approval timeout means this call submitted nothing. A submit error follows approval and does not confirm settlement. Report only this attempt, never infer earlier approval history or repeat a submission. Emits an ```orderbook-receipt-card block.',
      {
        pair: z.string().min(1).describe('Trading pair (e.g. "SPACE/mBTC", "METAID/mBTC", "MC/SPACE").'),
        side: z.enum(['buy', 'sell']).describe('"buy" sweeps lowest asks; "sell" sweeps highest bids.'),
        amount: z.union([z.string(), z.number()]).describe('Base token quantity in human units to buy or sell.'),
        limit_price: z.union([z.string(), z.number()]).optional().describe('Optional slippage/limit price cap in Quote per 1 Base (max price for buy, min price for sell).'),
        max_legs: z.number().int().min(1).max(20).optional().describe('Optional max counterparty UTXO legs per batch.'),
      },
      async (args) => {
        if (!isChainWriteAllowed()) return readOnlyResult();
        const metabotId = resolveMetabotId(sessionId);
        if (metabotId == null) {
          return textResult('No active MetaBot wallet is bound to this session.', true);
        }
        if (!confirmAssetAction) {
          return textResult('Owner confirmation is unavailable in this session; refusing to execute an on-chain trade.', true);
        }
        let approvedForThisCall = false;
        try {
          const quote = await control.quoteTake({
            pair: String(args.pair),
            side: args.side,
            amount: args.amount,
            limitPrice: args.limit_price,
            maxLegs: args.max_legs,
          });
          checkPairDirection(args.pair, quote.pair);
          const baseSym = quote.pair.symbol || 'BASE';
          const quoteSym = quote.pair.quoteSymbol || 'SPACE';
          const sideLabelEn = args.side === 'buy' ? 'MARKET BUY' : 'MARKET SELL';
          const sideLabelZh = args.side === 'buy' ? '市价买入' : '市价卖出';

          // Host-enforced slippage guard: the owner approves a bounded price,
          // not an open-ended market sweep. An explicit limit_price bounds the
          // per-unit price directly; otherwise derive ±3% from the live quote.
          // For buys, also cap cumulative raw quote spend.
          const baseDecimals = Number.isFinite(quote.pair.decimals)
            ? quote.pair.decimals
            : (quote.pair.isSpaceBase ? SPACE_DECIMALS : 8);
          const quoteDecimals = Number.isFinite(quote.pair.quoteDecimals)
            ? Number(quote.pair.quoteDecimals)
            : SPACE_DECIMALS;
          const requested = exactRequestRaw(args.amount, baseDecimals);
          const fill = fillableRaw(quote, args.side, requested);
          const requestedAmount = formatRawAmount(requested, baseDecimals, baseDecimals);
          const approvedAmount = formatRawAmount(fill, baseDecimals, baseDecimals);
          const remainder = formatRawAmount(requested - fill, baseDecimals, baseDecimals);
          const remainderEn = fill < requested
            ? `Requested ${requestedAmount} ${baseSym}. The remaining ${remainder} ${baseSym} will not be submitted.` : '';
          const remainderZh = fill < requested
            ? `原请求 ${requestedAmount} ${baseSym}，剩余 ${remainder} ${baseSym} 不提交。` : '';
          const sideIsBuy = args.side === 'buy';
          const hasExplicitLimit = args.limit_price !== undefined && String(args.limit_price).trim() !== '';
          let priceBoundRaw: { kind: 'max' | 'min'; priceNum: string; priceDen: string };
          let maxTotalQuoteRaw: string | undefined;
          if (hasExplicitLimit) {
            const limit = String(args.limit_price).trim();
            if (limit.includes(',') && !/^\d{1,3}(,\d{3})+(\.\d+)?$/.test(limit)) {
              return textResult('Invalid limit price grouping.', true);
            }
            const frac = humanPriceToContractFraction(limit, baseDecimals, quoteDecimals);
            if (!frac) return textResult(`Invalid limit price "${args.limit_price}".`, true);
            priceBoundRaw = sideIsBuy
              ? { kind: 'max', priceNum: frac.priceNum, priceDen: frac.priceDen }
              : { kind: 'min', priceNum: frac.priceNum, priceDen: frac.priceDen };
          } else {
            const slipped = applyRawPriceSlippage(
              quote.plan.avgPrice,
              ORDERBOOK_TAKE_SLIPPAGE_BPS,
              sideIsBuy ? 'up' : 'down',
            );
            if (!slipped) {
              return textResult('Could not derive a slippage-bounded price from the live quote. Retry or pass limit_price.', true);
            }
            priceBoundRaw = sideIsBuy
              ? { kind: 'max', priceNum: slipped.priceNum, priceDen: slipped.priceDen }
              : { kind: 'min', priceNum: slipped.priceNum, priceDen: slipped.priceDen };
          }
          const pNum = BigInt(priceBoundRaw.priceNum);
          const pDen = BigInt(priceBoundRaw.priceDen);
          if (pNum > BigInt(Number.MAX_SAFE_INTEGER) || pDen > BigInt(Number.MAX_SAFE_INTEGER)) {
            return textResult('Price bound exceeds supported precision. Provide a simpler limit price.', true);
          }
          const priceTotal = sideIsBuy ? (fill * pNum + pDen - 1n) / pDen : fill * pNum / pDen;
          const quotedPrincipal = quote.plan.totalSats;
          if (quotedPrincipal !== undefined && (!Number.isSafeInteger(quotedPrincipal) || quotedPrincipal <= 0
            || (sideIsBuy ? BigInt(quotedPrincipal) > priceTotal : BigInt(quotedPrincipal) < priceTotal))) {
            return textResult('The quoted total is inconsistent with the price bound. Obtain a fresh quote.', true);
          }
          if (sideIsBuy) maxTotalQuoteRaw = priceTotal.toString();
          const priceGuardNoteEn = hasExplicitLimit
            ? `${sideIsBuy ? 'maximum' : 'minimum'} price ${args.limit_price} ${quoteSym}/${baseSym}`
            : `slippage bounded at ${ORDERBOOK_TAKE_SLIPPAGE_BPS / 100}% from the quoted average`;
          const priceGuardNoteZh = hasExplicitLimit
            ? `价格${sideIsBuy ? '上限' : '下限'} ${args.limit_price} ${quoteSym}/${baseSym}`
            : `滑点限制 ${ORDERBOOK_TAKE_SLIPPAGE_BPS / 100}%`;
          const maxPrincipal = maxTotalQuoteRaw
            ? `${formatRawAmount(maxTotalQuoteRaw, quoteDecimals, quoteDecimals)} ${quoteSym}` : '';
          const maxTotalNoteEn = maxPrincipal ? `, max total principal ${maxPrincipal} before fees` : '';
          const maxTotalNoteZh = maxPrincipal ? `，本金上限 ${maxPrincipal}（不含费用）` : '';

          const { card: quoteCard, protocolFee, networkSats, networkFeeSpace } = quotePresentation(quote);
          const networkFee = networkSats === undefined ? '—' : `${networkFeeSpace} SPACE (${networkSats} sats)`;
          const paymentBot = sideIsBuy ? paymentBotLabel(control, metabotId) : undefined;
          const estimatedDebit = sideIsBuy && !hasExplicitLimit ? quoteCard?.estimatedDebit : undefined;
          const approved = await approveFreshOrder(confirmAssetAction, {
            toolName: 'orderbook_take',
            summaryZh: `${remainderZh}确认${sideLabelZh}最多 ${approvedAmount} ${baseSym}（${quote.pairLabel}）？预估均价 ${quote.avgPriceHuman} ${quoteSym}，${priceGuardNoteZh}，预估金额 ${quote.totalQuote} ${quoteSym}${maxTotalNoteZh}。另计预估协议费 ${protocolFee ?? '未知'}，网络费 ${networkFee}。`,
            summaryEn: `Confirm ${sideLabelEn} of up to ${approvedAmount} ${baseSym} on ${quote.pairLabel}? ${remainderEn} Estimated average ${quote.avgPriceHuman} ${quoteSym}, ${priceGuardNoteEn}, principal ${quote.totalQuote} ${quoteSym}${maxTotalNoteEn}. Estimated protocol fee ${protocolFee ?? 'unknown'}, network fee ${networkFee}.`,
            details: {
              ...(paymentBot ? { paymentBot } : {}),
              ...(estimatedDebit ? { estimatedDebit } : {}),
              pair: quote.pairLabel,
              side: args.side,
              requestedAmount: `${requestedAmount} ${baseSym}`,
              estimatedFill: `${approvedAmount} ${baseSym}`,
              approvedAmount: `${approvedAmount} ${baseSym}`,
              ...(fill < requested ? { unsubmittedAmount: `${remainder} ${baseSym}` } : {}),
              estimatedNetworkFee: networkFee,
              avgPrice: `${quote.avgPriceHuman} ${quoteSym}/${baseSym}`,
              totalQuote: `${quote.totalQuote} ${quoteSym}`,
              protocolFee: protocolFee ?? '—',
              legs: quote.legsCount,
              priceGuard: hasExplicitLimit ? `limit ${args.limit_price}` : `slippage ±${ORDERBOOK_TAKE_SLIPPAGE_BPS / 100}%`,
              ...(maxPrincipal ? { maxTotalQuote: maxPrincipal } : {}),
              ...(args.limit_price !== undefined ? { limitPrice: String(args.limit_price) } : {}),
            },
          });
          if (!approved) {
            return textResult('Market order execution was cancelled by the owner (no transaction signed or broadcast).');
          }

          if (!isChainWriteAllowed()) return readOnlyResult();
          approvedForThisCall = true;
          const receipt = await control.executeMarketOrder({
            metabotId,
            pair: quote.pair.pairKey,
            side: args.side,
            amount: approvedAmount,
            limitPrice: args.limit_price,
            maxLegs: args.max_legs,
            priceBoundRaw,
            ...(maxTotalQuoteRaw ? { maxTotalQuoteRaw } : {}),
          });
          const card = buildReceiptCardData(remainderEn
            ? { ...receipt, note: [receipt.note, remainderEn].filter(Boolean).join(' ') }
            : receipt);
          const text = [
            `${sideLabelEn} filled ${receipt.matchedAmount} ${receipt.baseSymbol} on ${receipt.pairLabel} @ avg ${receipt.avgPrice} ${receipt.quoteSymbol} · txids=${receipt.txids.join(', ') || '(none)'}`,
            card.note || '',
            'Include the ```orderbook-receipt-card block verbatim in your reply.',
          ].filter(Boolean).join('\n');
          return cardResult(text, formatOrderbookReceiptCardFence(card));
        } catch (err) {
          // A failed execution is not a failed approval. Keep the machine-readable
          // error prefix intact for the process timeline and the receipt parser.
          const approval = approvedForThisCall
            ? ' The owner approved this call before execution. Approval alone does not establish a fill.'
            : '';
          return textResult(`orderbook_take failed: ${err instanceof Error ? err.message : String(err)}${approval}`, true);
        }
      },
    ),

    tool(
      'orderbook_cancel',
      'Cancel an open MVC Orderbook V3 limit order owned by the active MetaBot wallet and return locked SPACE/FT directly to the wallet. Requires owner confirmation. Emits an ```orderbook-receipt-card block.',
      {
        outpoint: z.string().optional().describe('Order outpoint "<txid>:<vout>" from orderbook_my_orders.'),
        order_txid: z.string().optional().describe('Order transaction ID (can be used instead of outpoint).'),
        order_vout: z.number().int().min(0).optional().describe('Order output index (default matched automatically if unambiguous).'),
      },
      async (args) => {
        if (!isChainWriteAllowed()) return readOnlyResult();
        const metabotId = resolveMetabotId(sessionId);
        if (metabotId == null) {
          return textResult('No active MetaBot wallet is bound to this session.', true);
        }
        if (!confirmAssetAction) {
          return textResult('Owner confirmation is unavailable in this session; refusing to cancel an on-chain order.', true);
        }
        try {
          const myOrders = await control.getMyOrders({ metabotId, status: 'open', includeRefunds: false });
          let targetTxid = String(args.order_txid || '').trim();
          let targetVout: number | undefined = args.order_vout;
          if (args.outpoint && args.outpoint.includes(':')) {
            const [t, v] = args.outpoint.trim().split(':');
            targetTxid = targetTxid || t.trim();
            if (targetVout === undefined && /^\d+$/.test(v.trim())) targetVout = Number(v.trim());
          }
          const matched = myOrders.orders.find(
            (o) => o.txid.toLowerCase() === targetTxid.toLowerCase() && (targetVout === undefined || o.vout === targetVout),
          );
          if (!matched) {
            return textResult(
              `Open order "${args.outpoint || args.order_txid}" was not found for ${myOrders.address}.`,
              true,
            );
          }

          const approved = await approveFreshOrder(confirmAssetAction, {
            toolName: 'orderbook_cancel',
            summaryZh: `确认撤销 MVC Orderbook 挂单：${matched.pairLabel} ${matched.humanSide === 'buy' ? '买单' : '卖单'} @ ${matched.priceHuman} ${matched.quoteSymbol}（剩余 ${matched.remainBase} ${matched.baseSymbol}，outpoint ${matched.outpoint}）？锁仓资金将原路退回钱包。`,
            summaryEn: `Confirm cancelling MVC Orderbook ${matched.humanSide.toUpperCase()} order on ${matched.pairLabel} @ ${matched.priceHuman} ${matched.quoteSymbol} (remaining ${matched.remainBase} ${matched.baseSymbol}, outpoint ${matched.outpoint})? Locked assets return directly to your wallet.`,
            details: {
              pair: matched.pairLabel,
              side: matched.humanSide,
              price: `${matched.priceHuman} ${matched.quoteSymbol}`,
              remaining: `${matched.remainBase} ${matched.baseSymbol}`,
              outpoint: matched.outpoint,
            },
          });
          if (!approved) {
            return textResult('Order cancellation was declined by the owner.');
          }

          if (!isChainWriteAllowed()) return readOnlyResult();
          const receipt = await control.cancelOrder({
            metabotId,
            outpoint: matched.outpoint,
          });
          const card = buildReceiptCardData(receipt);
          const text = [
            `Cancelled ${receipt.pairLabel} order ${receipt.outpoint} · txids=${receipt.txids.join(', ') || '(none)'}`,
            'Include the ```orderbook-receipt-card block verbatim in your reply.',
          ].join('\n');
          return cardResult(text, formatOrderbookReceiptCardFence(card));
        } catch (err) {
          return textResult(`orderbook_cancel failed: ${err instanceof Error ? err.message : String(err)}`, true);
        }
      },
    ),

    tool(
      'orderbook_refund',
      'Reclaim tokens from stranded MVC Orderbook V3 escrow fillers (OrderBidFiller / OrderTokenFiller) directly back to the active MetaBot wallet via non-custodial OP_REFUND. Requires owner confirmation. Emits an ```orderbook-receipt-card block.',
      {
        filler_outpoints: z.array(z.string()).optional().describe('Optional list of specific filler outpoints ("<txid>:<vout>") to reclaim; omit to reclaim all refundable escrows.'),
      },
      async (args) => {
        if (!isChainWriteAllowed()) return readOnlyResult();
        const metabotId = resolveMetabotId(sessionId);
        if (metabotId == null) {
          return textResult('No active MetaBot wallet is bound to this session.', true);
        }
        if (!confirmAssetAction) {
          return textResult('Owner confirmation is unavailable in this session; refusing to execute OP_REFUND.', true);
        }
        try {
          const myOrders = await control.getMyOrders({ metabotId, status: 'open', includeRefunds: true });
          const filterSet = Array.isArray(args.filler_outpoints) && args.filler_outpoints.length > 0
            ? new Set(args.filler_outpoints.map((x: string) => x.trim().toLowerCase()))
            : null;
          const selected = filterSet
            ? myOrders.refundableFillers.filter((f) =>
                filterSet.has(`${f.fillerTxid}:${f.fillerVout}`.toLowerCase())
                || filterSet.has(f.fillerTxid.toLowerCase()),
              )
            : myOrders.refundableFillers;
          if (selected.length === 0) {
            return textResult(`No refundable stranded escrow fillers found for ${myOrders.address}.`);
          }
          const summary = selected.map((f) => `${f.humanAmount} ${f.tokenSymbol}`).join(' + ');

          const approved = await approveFreshOrder(confirmAssetAction, {
            toolName: 'orderbook_refund',
            summaryZh: `确认通过非托管 OP_REFUND 取回 ${selected.length} 笔滞留托管资金（${summary}）直接退回钱包 ${myOrders.address}？`,
            summaryEn: `Confirm non-custodial OP_REFUND to reclaim ${selected.length} stranded escrow(s) (${summary}) directly back to wallet ${myOrders.address}?`,
            details: {
              escrowCount: selected.length,
              reclaimSummary: summary,
              walletAddress: myOrders.address,
            },
          });
          if (!approved) {
            return textResult('Escrow OP_REFUND was cancelled by the owner.');
          }

          if (!isChainWriteAllowed()) return readOnlyResult();
          const receipt = await control.refundFillers({
            metabotId,
            fillerOutpoints: args.filler_outpoints,
          });
          const card = buildReceiptCardData(receipt);
          const text = [
            `Reclaimed ${receipt.refundSummary} from ${receipt.refundedItemsCount} escrow(s) · txids=${receipt.txids.join(', ') || '(none)'}`,
            'Include the ```orderbook-receipt-card block verbatim in your reply.',
          ].join('\n');
          return cardResult(text, formatOrderbookReceiptCardFence(card));
        } catch (err) {
          return textResult(`orderbook_refund failed: ${err instanceof Error ? err.message : String(err)}`, true);
        }
      },
    ),

    tool(
      'orderbook_cancel_all',
      'Batch-cancel all open MVC Orderbook V3 limit orders owned by the active MetaBot wallet (optionally filtered to a single trading pair) and return all locked SPACE/FT back to the wallet. Requires owner confirmation. Emits an ```orderbook-receipt-card block.',
      {
        pair: z.string().optional().describe('Optional pair filter (e.g. "SPACE/mBTC", "MC/SPACE"). Omit to cancel all open orders across every pair.'),
      },
      async (args) => {
        if (!isChainWriteAllowed()) return readOnlyResult();
        const metabotId = resolveMetabotId(sessionId);
        if (metabotId == null) {
          return textResult('No active MetaBot wallet is bound to this session.', true);
        }
        if (!confirmAssetAction) {
          return textResult('Owner confirmation is unavailable in this session; refusing to batch-cancel on-chain orders.', true);
        }
        try {
          const myOrders = await control.getMyOrders({
            metabotId,
            pair: args.pair,
            status: 'open',
            includeRefunds: false,
          });
          if (myOrders.orders.length === 0) {
            return textResult(
              args.pair
                ? `No open MVC Orderbook orders found on ${args.pair} for ${myOrders.address}.`
                : `No open MVC Orderbook orders found for ${myOrders.address}.`,
            );
          }
          const scopeLabel = args.pair ? String(args.pair).trim() : 'All pairs';
          const approved = await approveFreshOrder(confirmAssetAction, {
            toolName: 'orderbook_cancel_all',
            summaryZh: `确认批量撤销 ${myOrders.orders.length} 笔 MVC Orderbook 挂单（范围：${args.pair ? scopeLabel : '全部交易对'}，钱包 ${myOrders.address}）？所有锁定资金将原路退回钱包。`,
            summaryEn: `Confirm batch-cancelling ${myOrders.orders.length} open MVC Orderbook order(s) (scope: ${scopeLabel}, wallet ${myOrders.address})? All locked funds return directly to your wallet.`,
            details: {
              pair: scopeLabel,
              orderCount: myOrders.orders.length,
              walletAddress: myOrders.address,
            },
          });
          if (!approved) {
            return textResult('Batch order cancellation was declined by the owner.');
          }
          if (!isChainWriteAllowed()) return readOnlyResult();

          let address = myOrders.address;
          let botName = myOrders.botName;
          let canceledCount = 0;
          let txids: string[] = [];
          let errors: string[] = [];
          let pairLabel = args.pair ? myOrders.orders[0]?.pairLabel : undefined;

          if (control.cancelAllOrders) {
            const batch = await control.cancelAllOrders({ metabotId, pair: args.pair });
            address = batch.address;
            botName = batch.botName;
            canceledCount = batch.canceledCount;
            txids = batch.txids;
            errors = batch.errors;
            pairLabel = batch.pairLabel ?? pairLabel;
          } else {
            for (const ord of myOrders.orders) {
              try {
                const res = await control.cancelOrder({ metabotId, outpoint: ord.outpoint });
                canceledCount += 1;
                txids.push(...res.txids);
              } catch (err) {
                errors.push(`${ord.outpoint}: ${err instanceof Error ? err.message : String(err)}`);
              }
            }
          }

          const note = errors.length > 0
            ? `Cancelled ${canceledCount}/${myOrders.orders.length} order(s); ${errors.length} failed (${errors.slice(0, 2).join('; ')}).`
            : `Cancelled all ${canceledCount} open order(s) and unlocked assets back to ${address}.`;
          const card: OrderbookReceiptCardData = {
            action: 'cancel',
            ...(pairLabel ? { pairLabel } : {}),
            contractType: 'Batch Cancel V3',
            txids,
            verified: errors.length === 0 && txids.length > 0,
            broadcasted: txids.length > 0,
            address,
            ...(botName ? { botName } : {}),
            note,
          };
          const text = [
            `Batch-cancelled ${canceledCount}/${myOrders.orders.length} MVC Orderbook order(s) · txids=${txids.join(', ') || '(none)'}`,
            note,
            'Include the ```orderbook-receipt-card block verbatim in your reply.',
          ].join('\n');
          return cardResult(text, formatOrderbookReceiptCardFence(card), canceledCount === 0 && errors.length > 0);
        } catch (err) {
          return textResult(`orderbook_cancel_all failed: ${err instanceof Error ? err.message : String(err)}`, true);
        }
      },
    ),

    tool(
      'orderbook_my_trades',
      'List the active MetaBot wallet executed trade fills and cumulative volume on an MVC Orderbook V3 trading pair (maker or taker). Emits an ```ft-trades-card block — preserve it verbatim in your reply.',
      {
        pair: z.string().min(1).describe('Trading pair (e.g. "SPACE/mBTC", "METAID/mBTC", "MC/SPACE").'),
        limit: z.number().int().min(1).max(100).optional().describe('Max trade rows to return (default 20).'),
      },
      async (args) => {
        const metabotId = resolveMetabotId(sessionId);
        if (metabotId == null) {
          return textResult('No active MetaBot wallet is bound to this session.', true);
        }
        if (!control.getMyTrades) {
          return textResult('Orderbook personal trade history is not configured in this runtime.', true);
        }
        try {
          const res = await control.getMyTrades({
            metabotId,
            pair: String(args.pair),
            limit: args.limit ?? 20,
          });
          const fence = formatFtTradesCardFence({
            symbol: res.baseSymbol,
            assetKey: res.pair.pairKey,
            scope: 'mine',
            rail: 'mvc-orderbook-v3',
            address: res.address,
            total: res.trades.length,
            trades: res.trades.map((t) => ({
              txid: t.txid,
              side: t.mySide,
              amountDisplay: t.humanBase,
              unitPriceLabel: `${t.humanPrice} ${res.quoteSymbol}/${res.baseSymbol}`,
              totalPriceLabel: `${t.humanQuote} ${res.quoteSymbol}`,
              timestamp: t.tradeTime,
            })),
          });
          const text = [
            `My MVC Orderbook V3 trades on ${res.pairLabel} (${res.address}): ${res.trades.length} fill(s)`,
            `Total volume: ${res.totalBaseVolume} ${res.baseSymbol} (${res.totalQuoteVolume} ${res.quoteSymbol})`,
            'Include the ```ft-trades-card block verbatim in your reply.',
          ].join('\n');
          return cardResult(text, fence);
        } catch (err) {
          return textResult(`orderbook_my_trades failed: ${err instanceof Error ? err.message : String(err)}`, true);
        }
      },
    ),
  ];
}
