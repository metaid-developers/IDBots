/**
 * Native MRC-20 & ID-Coin Market Agent Tools (`metaid.market/mrc20` & `/idcoin`).
 *
 * All read tools emit structured chat cards (`mrc20-market-list-card`,
 * `ft-trades-card`), and all fund-moving / chain-write tools enforce owner
 * confirmation via `confirmAssetAction` (fail-closed `ownerOnly`, `deny` on
 * timeout) and emit structured receipt cards (`ft-fill-card`, `ft-order-card`,
 * `ft-action-card`).
 */

import { z } from 'zod';
import {
  formatFtActionCardFence,
  formatFtFillCardFence,
  formatFtOrderCardFence,
  formatFtTradesCardFence,
  formatMrc20MarketListCardFence,
  FT_ACTION_CARD_FENCE_TAG,
  FT_FILL_CARD_FENCE_TAG,
  FT_ORDER_CARD_FENCE_TAG,
  FT_TRADES_CARD_FENCE_TAG,
  MRC20_MARKET_LIST_CARD_FENCE_TAG,
} from '../../renderer/components/chat/ftCardSyntax';
import type {
  Mrc20BuyOrderInput,
  Mrc20BuyOrderResult,
  Mrc20CancelOrderInput,
  Mrc20CancelOrderResult,
  Mrc20ListOrderInput,
  Mrc20ListOrderResult,
  Mrc20MintIdCoinResult,
  Mrc20RedeemIdCoinResult,
} from '../services/mrc20MarketService';
import type { Mrc20MarketOrderRow, Mrc20TokenItem } from '../services/mrc20MarketClient';
import { convertGlobalMetaIdToAddresses, extractGlobalMetaIdCandidate } from '../services/globalMetaid';

const SATOSHI_PER_BTC = 100_000_000;
const BTC_BASE58_ADDRESS_RE = /^[13mn2][1-9A-HJ-NP-Za-km-z]{25,34}$/;
const BTC_BECH32_ADDRESS_RE = /^(?:bc1|tb1)[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{25,87}$/i;

/**
 * Strict BTC address format predicate so local MetaBot names starting with
 * M/N/1/3 (e.g. "MetaBot", "Maya", "Nova") are never misclassified as raw BTC
 * addresses during `wallet_mrc20_send` recipient resolution.
 */
export function isLikelyBtcAddress(value: string): boolean {
  const trimmed = String(value || '').trim();
  return BTC_BASE58_ADDRESS_RE.test(trimmed) || BTC_BECH32_ADDRESS_RE.test(trimmed);
}

export interface Mrc20MarketAssetActionConfirmationInfo {
  toolName:
    | 'mrc20_market_buy'
    | 'mrc20_market_list'
    | 'mrc20_market_cancel'
    | 'idcoin_mint'
    | 'idcoin_redeem'
    | 'wallet_mrc20_send';
  summaryZh: string;
  summaryEn: string;
  details: Record<string, unknown>;
}

export interface Mrc20MarketToolsControl {
  listMarketTokens(input: {
    category: 'hot' | 'newest' | 'idcoin' | 'all';
    query?: string;
    cursor?: number;
    size?: number;
  }): Promise<{ list: Mrc20TokenItem[]; total: number }>;
  resolveToken(query: string, address?: string): Promise<Mrc20TokenItem>;
  getMarketTrades(input: {
    tickId?: string;
    address?: string;
    cursor?: number;
    size?: number;
  }): Promise<{ list: Mrc20MarketOrderRow[]; total: number }>;
  previewBuyOrder?(input: {
    metabotId: number;
    query: string;
    orderId?: string;
    quantity?: string;
  }): Promise<{ token: Mrc20TokenItem; order: Mrc20MarketOrderRow; buyerAddress: string }>;
  buyOrder(input: Mrc20BuyOrderInput): Promise<Mrc20BuyOrderResult>;
  listOrder(input: Mrc20ListOrderInput): Promise<Mrc20ListOrderResult>;
  cancelOrder(input: Mrc20CancelOrderInput): Promise<Mrc20CancelOrderResult>;
  mintIdCoin(input: { metabotId: number; query: string; feeRate?: number }): Promise<Mrc20MintIdCoinResult>;
  redeemIdCoin(input: { metabotId: number; query: string; amount: string; feeRate?: number }): Promise<Mrc20RedeemIdCoinResult>;
  sendMrc20(input: {
    metabotId: number;
    query: string;
    toAddress: string;
    amount: string;
    feeRate?: number;
  }): Promise<{
    symbol: string;
    mrc20Id: string;
    amount: string;
    toAddress: string;
    commitTxId: string;
    revealTxId: string;
    totalFeeSats: number;
  }>;
  getMetabotBtcAddress(metabotId: number): string | null;
  resolveMetabotBtcAddressByName?(name: string): string | null;
}

type ToolFactory = (
  name: string,
  description: string,
  schema: Record<string, z.ZodTypeAny>,
  handler: (args: any) => Promise<any>,
) => any;

function textResult(text: string, isError = false) {
  return {
    content: [{ type: 'text' as const, text }],
    ...(isError ? { isError: true } : {}),
  };
}

function appendCardFence(summary: string, fence: string, tag: string): string {
  return [
    summary,
    '',
    `IMPORTANT: Include the \`\`\`${tag} fenced block below VERBATIM in your reply so the UI renders the interactive card.`,
    '',
    fence,
  ].join('\n');
}

function formatBtcLabel(sats: number): string {
  if (!Number.isFinite(sats) || sats <= 0) return '0 BTC';
  const btc = (sats / SATOSHI_PER_BTC).toFixed(8).replace(/\.?0+$/, '');
  return `${btc} BTC (${Math.round(sats).toLocaleString('en-US')} sats)`;
}

function formatSatsCompact(sats?: number): string | undefined {
  if (!sats || !Number.isFinite(sats) || sats <= 0) return undefined;
  const rounded = sats >= 100 ? Math.round(sats).toLocaleString('en-US') : sats.toFixed(2).replace(/\.?0+$/, '');
  return `${rounded} sat`;
}

export function buildMrc20MarketAgentTools(deps: {
  tool: ToolFactory;
  control: Mrc20MarketToolsControl;
  sessionId: string;
  resolveMetabotId: (sessionId: string) => number | undefined;
  confirmAssetAction?: (info: Mrc20MarketAssetActionConfirmationInfo) => Promise<boolean>;
}) {
  const { tool, control, sessionId, resolveMetabotId, confirmAssetAction } = deps;

  const mrc20MarketTokens = tool(
    'mrc20_market_tokens',
    [
      'Browse or search MRC-20 tokens and ID-Coins listed on metaid.market (/mrc20 and /idcoin).',
      'Supports categories: "hot" (trending MRC-20), "newest" (newly listed), "idcoin" (ID-Coins directory), or "all" (full catalog / keyword search).',
      'Emits a native interactive ```mrc20-market-list-card with click-to-inspect and Mint buttons.',
    ].join(' '),
    {
      category: z.enum(['hot', 'newest', 'idcoin', 'all']).optional().describe('Market tab: "hot" (default), "newest", "idcoin", or "all".'),
      query: z.string().optional().describe('Optional ticker search keyword (e.g. "METAID", "MC").'),
      limit: z.number().int().min(1).max(50).optional().describe('Max tokens to return (default 20, max 50).'),
      cursor: z.number().int().min(0).optional().describe('Pagination offset (default 0).'),
    },
    async (args: { category?: 'hot' | 'newest' | 'idcoin' | 'all'; query?: string; limit?: number; cursor?: number }) => {
      const category = args.category ?? (args.query?.trim() ? 'all' : 'hot');
      try {
        const res = await control.listMarketTokens({
          category,
          query: args.query?.trim() || undefined,
          cursor: args.cursor ?? 0,
          size: args.limit ?? 20,
        });
        const fence = formatMrc20MarketListCardFence({
          category,
          ...(args.query?.trim() ? { query: args.query.trim() } : {}),
          total: res.total,
          items: res.list.map((t) => ({
            mrc20Id: t.mrc20Id,
            tick: t.tick,
            ...(t.tokenName && t.tokenName !== t.tick ? { name: t.tokenName } : {}),
            kind: t.kind,
            ...(formatSatsCompact(t.marketPriceSats) ? { priceSats: formatSatsCompact(t.marketPriceSats) } : {}),
            ...(formatSatsCompact(t.floorPriceSats) ? { floorSats: formatSatsCompact(t.floorPriceSats) } : {}),
            ...(t.change24h ? { change24h: t.change24h } : {}),
            ...(t.holders !== undefined ? { holders: t.holders } : {}),
            mintable: t.mintable,
            ...(t.icon ? { icon: t.icon } : {}),
          })),
        });
        return textResult(
          appendCardFence(
            `Found ${res.total} token(s) on metaid.market (${category}).`,
            fence,
            MRC20_MARKET_LIST_CARD_FENCE_TAG,
          ),
        );
      } catch (err) {
        return textResult(`mrc20_market_tokens failed: ${err instanceof Error ? err.message : String(err)}`, true);
      }
    },
  );

  const mrc20MarketTrades = tool(
    'mrc20_market_trades',
    'List recent executed trades (orderState=3) for an MRC-20 or ID-Coin on metaid.market and emit a native ```ft-trades-card.',
    {
      token: z.string().min(1).describe('Token ticker (e.g. "METAID", "$MC") or mrc20Id ("<64hex>i0").'),
      limit: z.number().int().min(1).max(50).optional().describe('Number of recent trades (default 20, max 50).'),
    },
    async (args: { token: string; limit?: number }) => {
      try {
        const tok = await control.resolveToken(args.token);
        const res = await control.getMarketTrades({ tickId: tok.mrc20Id, size: args.limit ?? 20 });
        const fence = formatFtTradesCardFence({
          symbol: tok.tick,
          assetKey: `mrc20:${tok.mrc20Id}`,
          scope: 'market',
          rail: 'btc-psbt',
          total: res.total,
          trades: res.list.map((row) => ({
            ...(row.dealTxId || row.txId ? { txid: row.dealTxId || row.txId } : {}),
            ...(row.orderId ? { orderId: row.orderId } : {}),
            amountDisplay: row.amountStr || row.amount,
            unitPriceLabel: formatSatsCompact(row.tokenPriceRate) ?? `${row.tokenPriceRate} sat`,
            totalPriceLabel: formatBtcLabel(row.priceAmount),
            ...(row.dealTime || row.timestamp ? { timestamp: row.dealTime || row.timestamp } : {}),
          })),
        });
        return textResult(
          appendCardFence(
            `Fetched ${res.list.length} recent trade(s) for $${tok.tick} on metaid.market.`,
            fence,
            FT_TRADES_CARD_FENCE_TAG,
          ),
        );
      } catch (err) {
        return textResult(`mrc20_market_trades failed: ${err instanceof Error ? err.message : String(err)}`, true);
      }
    },
  );

  const mrc20MyTrades = tool(
    'mrc20_my_trades',
    'List THIS session MetaBot\'s own executed MRC-20 / ID-Coin trades on metaid.market (buy/sell history) and emit a native ```ft-trades-card.',
    {
      token: z.string().min(1).describe('Token ticker (e.g. "METAID") or mrc20Id.'),
      limit: z.number().int().min(1).max(50).optional().describe('Max trades to return (default 20).'),
    },
    async (args: { token: string; limit?: number }) => {
      const metabotId = resolveMetabotId(sessionId);
      if (metabotId == null) {
        return textResult('mrc20_my_trades could not resolve the active session MetaBot.', true);
      }
      const btcAddress = control.getMetabotBtcAddress(metabotId);
      if (!btcAddress) {
        return textResult(`MetaBot #${metabotId} has no BTC address configured.`, true);
      }
      try {
        const tok = await control.resolveToken(args.token, btcAddress);
        const res = await control.getMarketTrades({
          tickId: tok.mrc20Id,
          address: btcAddress,
          size: args.limit ?? 20,
        });
        const fence = formatFtTradesCardFence({
          symbol: tok.tick,
          assetKey: `mrc20:${tok.mrc20Id}`,
          scope: 'mine',
          rail: 'btc-psbt',
          address: btcAddress,
          total: res.total,
          trades: res.list.map((row) => ({
            ...(row.dealTxId || row.txId ? { txid: row.dealTxId || row.txId } : {}),
            ...(row.orderId ? { orderId: row.orderId } : {}),
            side: row.buyerAddress?.toLowerCase() === btcAddress.toLowerCase() ? 'buy' : 'sell',
            amountDisplay: row.amountStr || row.amount,
            unitPriceLabel: formatSatsCompact(row.tokenPriceRate) ?? `${row.tokenPriceRate} sat`,
            totalPriceLabel: formatBtcLabel(row.priceAmount),
            ...(row.dealTime || row.timestamp ? { timestamp: row.dealTime || row.timestamp } : {}),
          })),
        });
        return textResult(
          appendCardFence(
            `Found ${res.list.length} executed $${tok.tick} trade(s) for ${btcAddress}.`,
            fence,
            FT_TRADES_CARD_FENCE_TAG,
          ),
        );
      } catch (err) {
        return textResult(`mrc20_my_trades failed: ${err instanceof Error ? err.message : String(err)}`, true);
      }
    },
  );

  const mrc20MarketBuy = tool(
    'mrc20_market_buy',
    [
      'Buy (take) an open BTC MRC-20 or ID-Coin sell order on metaid.market using THIS session MetaBot\'s own BTC wallet.',
      'Pass `order_id` for a specific order, `quantity` to match an exact lot size, or omit both to take the lowest-priced open order.',
      'Always enforces pre-sign taker PSBT verification and owner confirmation. Emits ```ft-fill-card on completion.',
    ].join(' '),
    {
      token: z.string().min(1).describe('Token ticker (e.g. "METAID") or mrc20Id.'),
      order_id: z.string().optional().describe('Specific metaid.market orderId to take.'),
      quantity: z.string().optional().describe('Optional exact lot quantity to match.'),
      max_price_sats: z.number().int().positive().optional().describe('Optional hard maximum order total in satoshis.'),
      fee_rate: z.number().positive().optional().describe('Optional BTC fee rate (sat/vB).'),
    },
    async (args: { token: string; order_id?: string; quantity?: string; max_price_sats?: number; fee_rate?: number }) => {
      const metabotId = resolveMetabotId(sessionId);
      if (metabotId == null) {
        return textResult('mrc20_market_buy could not resolve the active session MetaBot.', true);
      }
      if (!confirmAssetAction) {
        return textResult('mrc20_market_buy blocked: owner confirmation handler is unavailable.', true);
      }
      let buyerAddr = control.getMetabotBtcAddress(metabotId) ?? '(unknown)';
      let pinnedOrderId = args.order_id;
      let pinnedMaxPriceSats = args.max_price_sats;
      let previewInfo: { token: Mrc20TokenItem; order: Mrc20MarketOrderRow; buyerAddress: string } | null = null;
      if (control.previewBuyOrder) {
        try {
          previewInfo = await control.previewBuyOrder({
            metabotId,
            query: args.token,
            orderId: args.order_id,
            quantity: args.quantity,
          });
          buyerAddr = previewInfo.buyerAddress || buyerAddr;
          pinnedOrderId = previewInfo.order.orderId || pinnedOrderId;
          const quotedPrice = Math.round(Number(previewInfo.order.priceAmount || 0));
          if (args.max_price_sats !== undefined && quotedPrice > args.max_price_sats) {
            return textResult(
              `mrc20_market_buy aborted: order ${previewInfo.order.orderId} price (${quotedPrice.toLocaleString('en-US')} sats) exceeds max_price_sats (${args.max_price_sats.toLocaleString('en-US')} sats).`,
              true,
            );
          }
          if (quotedPrice > 0) {
            pinnedMaxPriceSats =
              pinnedMaxPriceSats !== undefined ? Math.min(pinnedMaxPriceSats, quotedPrice) : quotedPrice;
          }
        } catch (err) {
          return textResult(`mrc20_market_buy failed: ${err instanceof Error ? err.message : String(err)}`, true);
        }
      }
      const orderQtyLabel = previewInfo ? (previewInfo.order.amountStr || previewInfo.order.amount) : args.quantity;
      const orderPriceLabel = previewInfo ? formatBtcLabel(previewInfo.order.priceAmount) : undefined;
      const approved = await confirmAssetAction({
        toolName: 'mrc20_market_buy',
        summaryZh:
          `准备使用本机 MetaBot BTC 钱包在 metaid.market 购买 MRC-20 / ID-Coin（不可撤销）：\n` +
          `- 代币: ${previewInfo ? `$${previewInfo.token.tick}` : args.token}\n` +
          `- 买家地址: ${buyerAddr}\n` +
          (pinnedOrderId ? `- 指定订单: ${pinnedOrderId}\n` : '') +
          (previewInfo?.order.sellerAddress ? `- 卖家地址: ${previewInfo.order.sellerAddress}\n` : '') +
          (orderQtyLabel ? `- 成交数量: ${orderQtyLabel}\n` : '- 选单策略: 最低单价卖单\n') +
          (orderPriceLabel ? `- 订单总价: ${orderPriceLabel}\n` : '') +
          (pinnedMaxPriceSats ? `- 最高出价上限: ${pinnedMaxPriceSats.toLocaleString('en-US')} sats\n` : '') +
          `是否允许签名并提交买单？`,
        summaryEn:
          `About to buy an MRC-20 / ID-Coin order on metaid.market using this MetaBot's BTC wallet (irreversible):\n` +
          `- token: ${previewInfo ? `$${previewInfo.token.tick}` : args.token}\n` +
          `- buyer BTC address: ${buyerAddr}\n` +
          (pinnedOrderId ? `- order_id: ${pinnedOrderId}\n` : '') +
          (previewInfo?.order.sellerAddress ? `- seller BTC address: ${previewInfo.order.sellerAddress}\n` : '') +
          (orderQtyLabel ? `- lot quantity: ${orderQtyLabel}\n` : '- selection: lowest-priced open order\n') +
          (orderPriceLabel ? `- order total: ${orderPriceLabel}\n` : '') +
          (pinnedMaxPriceSats ? `- max price guard: ${pinnedMaxPriceSats.toLocaleString('en-US')} sats\n` : '') +
          `Allow signing and submitting this BTC PSBT purchase?`,
        details: {
          token: previewInfo ? previewInfo.token.tick : args.token,
          buyer: buyerAddr,
          ...(pinnedOrderId ? { order_id: pinnedOrderId } : {}),
          ...(previewInfo?.order.sellerAddress ? { seller: previewInfo.order.sellerAddress } : {}),
          ...(orderQtyLabel ? { quantity: orderQtyLabel } : {}),
          ...(pinnedMaxPriceSats ? { max_price_sats: pinnedMaxPriceSats } : {}),
        },
      });
      if (!approved) {
        return textResult('mrc20_market_buy cancelled: owner did not confirm.', true);
      }
      try {
        const res = await control.buyOrder({
          metabotId,
          query: args.token,
          orderId: pinnedOrderId,
          quantity: args.quantity,
          maxPriceSats: pinnedMaxPriceSats,
          feeRate: args.fee_rate,
        });
        const fence = formatFtFillCardFence({
          side: 'buy',
          assetKey: `mrc20:${res.token.mrc20Id}`,
          symbol: res.token.tick,
          caVerified: res.token.kind === 'idcoin',
          rail: 'btc-psbt',
          chain: 'btc',
          standard: res.token.kind === 'idcoin' ? 'idcoin' : 'mrc20',
          totalTokenDisplay: res.amountDisplay,
          filledOrderCount: 1,
          totalPaidLabel: formatBtcLabel(res.totalPriceSats),
          ...(formatSatsCompact(res.order.tokenPriceRate) ? { avgUnitPriceLabel: `${formatSatsCompact(res.order.tokenPriceRate)} / ${res.token.tick}` } : {}),
          txids: res.txId ? [res.txId] : [],
          nextActions: [],
        });
        return textResult(
          appendCardFence(
            `Bought ${res.amountDisplay} $${res.token.tick} on metaid.market (order ${res.order.orderId}, txid ${res.txId}).`,
            fence,
            FT_FILL_CARD_FENCE_TAG,
          ),
        );
      } catch (err) {
        return textResult(`mrc20_market_buy failed: ${err instanceof Error ? err.message : String(err)}`, true);
      }
    },
  );

  const mrc20MarketList = tool(
    'mrc20_market_list',
    [
      'List an MRC-20 or ID-Coin lot for sale on metaid.market (BTC PSBT).',
      'Automatically splits an exact-quantity UTXO via self-transfer if needed, signs a SegWit/Legacy maker PSBT, pushes the listing, and registers it with TokenOrderWatcher.',
      'Requires owner confirmation. Emits ```ft-order-card on completion.',
    ].join(' '),
    {
      token: z.string().min(1).describe('Token ticker (e.g. "METAID") or mrc20Id.'),
      quantity: z.string().min(1).describe('Token quantity to list (decimal string, e.g. "100").'),
      unit_price_sats: z.number().positive().optional().describe('Unit price per token in satoshis.'),
      unit_price_btc: z.string().optional().describe('Unit price per token in BTC (decimal string).'),
      total_price_sats: z.number().int().positive().optional().describe('Total ask price for the whole lot in satoshis.'),
      fee_rate: z.number().positive().optional().describe('Optional BTC fee rate (sat/vB).'),
    },
    async (args: {
      token: string;
      quantity: string;
      unit_price_sats?: number;
      unit_price_btc?: string;
      total_price_sats?: number;
      fee_rate?: number;
    }) => {
      const metabotId = resolveMetabotId(sessionId);
      if (metabotId == null) {
        return textResult('mrc20_market_list could not resolve the active session MetaBot.', true);
      }
      const sellerAddr = control.getMetabotBtcAddress(metabotId) ?? '(unknown)';
      const priceSummary = args.total_price_sats
        ? `total ${args.total_price_sats.toLocaleString('en-US')} sats`
        : args.unit_price_sats
          ? `${args.unit_price_sats} sats / token`
          : args.unit_price_btc
            ? `${args.unit_price_btc} BTC / token`
            : '(missing price)';
      if (!confirmAssetAction) {
        return textResult('mrc20_market_list blocked: owner confirmation handler is unavailable.', true);
      }
      const approved = await confirmAssetAction({
        toolName: 'mrc20_market_list',
        summaryZh:
          `准备在 metaid.market 上架挂单卖出 MRC-20 / ID-Coin：\n` +
          `- 代币: ${args.token}\n` +
          `- 挂单数量: ${args.quantity}\n` +
          `- 价格: ${priceSummary}\n` +
          `- 卖家地址: ${sellerAddr}\n` +
          `（若钱包无精确面额 UTXO，将先自转拆分再签名挂单）是否确认？`,
        summaryEn:
          `About to list MRC-20 / ID-Coin for sale on metaid.market:\n` +
          `- token: ${args.token}\n` +
          `- quantity: ${args.quantity}\n` +
          `- ask price: ${priceSummary}\n` +
          `- seller BTC address: ${sellerAddr}\n` +
          `(Will self-transfer to split an exact UTXO if needed.) Confirm listing?`,
        details: {
          token: args.token,
          quantity: args.quantity,
          seller: sellerAddr,
          price: priceSummary,
        },
      });
      if (!approved) {
        return textResult('mrc20_market_list cancelled: owner did not confirm.', true);
      }
      try {
        const res = await control.listOrder({
          metabotId,
          query: args.token,
          quantity: args.quantity,
          unitPriceSats: args.unit_price_sats,
          unitPriceBtc: args.unit_price_btc,
          totalPriceSats: args.total_price_sats,
          feeRate: args.fee_rate,
          sessionId,
        });
        const fence = formatFtOrderCardFence({
          batchGroupId: res.batchGroupId,
          assetKey: `mrc20:${res.token.mrc20Id}`,
          symbol: res.token.tick,
          caVerified: res.token.kind === 'idcoin',
          rail: 'btc-psbt',
          chain: 'btc',
          standard: res.token.kind === 'idcoin' ? 'idcoin' : 'mrc20',
          lotAmountDisplay: res.quantity,
          totalLots: 1,
          filledLots: 0,
          unitPriceLabel: `${formatSatsCompact(res.unitPriceSats) ?? `${Math.round(res.unitPriceSats)} sat`} / ${res.token.tick}`,
          totalValueLabel: formatBtcLabel(res.totalPriceSats),
          autoFulfill: false,
          orderRefs: res.orderId ? [res.orderId] : [],
        });
        return textResult(
          appendCardFence(
            `Listed ${res.quantity} $${res.token.tick} on metaid.market (orderId=${res.orderId}, total=${formatBtcLabel(res.totalPriceSats)}).`,
            fence,
            FT_ORDER_CARD_FENCE_TAG,
          ),
        );
      } catch (err) {
        return textResult(`mrc20_market_list failed: ${err instanceof Error ? err.message : String(err)}`, true);
      }
    },
  );

  const mrc20MarketCancel = tool(
    'mrc20_market_cancel',
    'Cancel one of THIS session MetaBot\'s open MRC-20 / ID-Coin sell orders on metaid.market (and optionally unlock the UTXO via self-transfer). Requires owner confirmation.',
    {
      order_id: z.string().min(1).describe('The metaid.market orderId to cancel.'),
      unlock_utxo: z.boolean().optional().describe('Whether to unlock the order UTXO via self-transfer after cancel (default true).'),
      fee_rate: z.number().positive().optional().describe('Optional BTC fee rate (sat/vB).'),
    },
    async (args: { order_id: string; unlock_utxo?: boolean; fee_rate?: number }) => {
      const metabotId = resolveMetabotId(sessionId);
      if (metabotId == null) {
        return textResult('mrc20_market_cancel could not resolve the active session MetaBot.', true);
      }
      if (!confirmAssetAction) {
        return textResult('mrc20_market_cancel blocked: owner confirmation handler is unavailable.', true);
      }
      const approved = await confirmAssetAction({
        toolName: 'mrc20_market_cancel',
        summaryZh: `准备撤回 metaid.market 上的 MRC-20 挂单 ${args.order_id}（如 UTXO 已锁定，撤单后将自转解锁回本机钱包）。是否确认撤单？`,
        summaryEn: `About to cancel metaid.market MRC-20 order ${args.order_id} (and self-transfer to unlock the UTXO if locked). Confirm cancel?`,
        details: { order_id: args.order_id, unlock_utxo: args.unlock_utxo !== false },
      });
      if (!approved) {
        return textResult('mrc20_market_cancel cancelled: owner did not confirm.', true);
      }
      try {
        const res = await control.cancelOrder({
          metabotId,
          orderId: args.order_id,
          unlockUtxo: args.unlock_utxo,
          feeRate: args.fee_rate,
        });
        const lines = [
          `Canceled metaid.market order ${res.orderId}.`,
          ...(res.unlockResult
            ? [`Unlocked UTXO via self-transfer: commit=${res.unlockResult.commitTxId}, reveal=${res.unlockResult.revealTxId}`]
            : []),
          ...(res.unlockWarning ? [`Note: ${res.unlockWarning}`] : []),
        ];
        if (res.unlockResult?.revealTxId && res.order.tickId) {
          const fence = formatFtActionCardFence({
            action: 'transfer',
            symbol: res.order.tick || 'MRC20',
            chain: 'btc',
            standard: 'mrc20',
            assetKey: `mrc20:${res.order.tickId}`,
            amountDisplay: res.order.amountStr || res.order.amount || '1',
            txid: res.unlockResult.revealTxId,
            receiverLabel: 'Self (Order Unlocked)',
          });
          return textResult(appendCardFence(lines.join('\n'), fence, FT_ACTION_CARD_FENCE_TAG));
        }
        return textResult(lines.join('\n'));
      } catch (err) {
        return textResult(`mrc20_market_cancel failed: ${err instanceof Error ? err.message : String(err)}`, true);
      }
    },
  );

  const idcoinMint = tool(
    'idcoin_mint',
    'Mint a mintable ID-Coin on metaid.market (/idcoin) using THIS session MetaBot\'s BTC wallet. Requires owner confirmation and emits ```ft-action-card.',
    {
      token: z.string().min(1).describe('ID-Coin ticker (e.g. "$SUNNY") or mrc20Id.'),
      fee_rate: z.number().positive().optional().describe('Optional BTC fee rate (sat/vB).'),
    },
    async (args: { token: string; fee_rate?: number }) => {
      const metabotId = resolveMetabotId(sessionId);
      if (metabotId == null) {
        return textResult('idcoin_mint could not resolve the active session MetaBot.', true);
      }
      const addr = control.getMetabotBtcAddress(metabotId) ?? '(unknown)';
      if (!confirmAssetAction) {
        return textResult('idcoin_mint blocked: owner confirmation handler is unavailable.', true);
      }
      const approved = await confirmAssetAction({
        toolName: 'idcoin_mint',
        summaryZh: `准备在 metaid.market 铸造（Mint）ID-Coin ${args.token}（接收地址: ${addr}，将支付 BTC 铸造与矿工费）。是否确认？`,
        summaryEn: `About to mint ID-Coin ${args.token} on metaid.market to ${addr} (spends BTC mint + miner fees). Confirm?`,
        details: { token: args.token, address: addr },
      });
      if (!approved) {
        return textResult('idcoin_mint cancelled: owner did not confirm.', true);
      }
      try {
        const res = await control.mintIdCoin({
          metabotId,
          query: args.token,
          feeRate: args.fee_rate,
        });
        const fence = formatFtActionCardFence({
          action: 'mint',
          symbol: res.token.tick,
          name: res.token.tokenName,
          chain: 'btc',
          standard: 'idcoin',
          assetKey: `mrc20:${res.token.mrc20Id}`,
          caVerified: true,
          amountDisplay: String(res.token.raw?.amtPerMint ?? '1'),
          txid: res.revealMintTxId || res.commitTxId,
          receiverAddress: addr,
        });
        return textResult(
          appendCardFence(
            `Minted ID-Coin $${res.token.tick} (commit=${res.commitTxId}, revealMint=${res.revealMintTxId}).`,
            fence,
            FT_ACTION_CARD_FENCE_TAG,
          ),
        );
      } catch (err) {
        return textResult(`idcoin_mint failed: ${err instanceof Error ? err.message : String(err)}`, true);
      }
    },
  );

  const idcoinRedeem = tool(
    'idcoin_redeem',
    'Preview and redeem an eligible ID-Coin back to BTC on metaid.market. Requires owner confirmation and emits ```ft-fill-card.',
    {
      token: z.string().min(1).describe('ID-Coin ticker or mrc20Id.'),
      amount: z.string().min(1).describe('Token amount to redeem.'),
      fee_rate: z.number().positive().optional().describe('Optional BTC fee rate (sat/vB).'),
    },
    async (args: { token: string; amount: string; fee_rate?: number }) => {
      const metabotId = resolveMetabotId(sessionId);
      if (metabotId == null) {
        return textResult('idcoin_redeem could not resolve the active session MetaBot.', true);
      }
      if (!confirmAssetAction) {
        return textResult('idcoin_redeem blocked: owner confirmation handler is unavailable.', true);
      }
      const approved = await confirmAssetAction({
        toolName: 'idcoin_redeem',
        summaryZh: `准备在 metaid.market 赎回（Redeem）${args.amount} ${args.token} 换回 BTC（不可撤销）。是否确认？`,
        summaryEn: `About to redeem ${args.amount} ${args.token} for BTC on metaid.market (irreversible). Confirm?`,
        details: { token: args.token, amount: args.amount },
      });
      if (!approved) {
        return textResult('idcoin_redeem cancelled: owner did not confirm.', true);
      }
      try {
        const res = await control.redeemIdCoin({
          metabotId,
          query: args.token,
          amount: args.amount,
          feeRate: args.fee_rate,
        });
        const receiveSats = Number(res.preview?.redeemBtcSats ?? res.preview?.btcAmount ?? res.preview?.amount ?? 0);
        const fence = formatFtFillCardFence({
          side: 'sell',
          assetKey: `mrc20:${res.token.mrc20Id}`,
          symbol: res.token.tick,
          caVerified: true,
          rail: 'btc-psbt',
          chain: 'btc',
          standard: 'idcoin',
          totalTokenDisplay: res.amount,
          filledOrderCount: 1,
          totalPaidLabel: receiveSats > 0 ? formatBtcLabel(receiveSats) : 'BTC Redeemed',
          txids: res.txId ? [res.txId] : [],
          nextActions: [],
        });
        return textResult(
          appendCardFence(
            `Redeemed ${res.amount} $${res.token.tick} (orderId=${res.orderId}${res.txId ? `, txid=${res.txId}` : ''}).`,
            fence,
            FT_FILL_CARD_FENCE_TAG,
          ),
        );
      } catch (err) {
        return textResult(`idcoin_redeem failed: ${err instanceof Error ? err.message : String(err)}`, true);
      }
    },
  );

  const walletMrc20Send = tool(
    'wallet_mrc20_send',
    [
      'Send/transfer BTC MRC-20 or ID-Coin tokens from THIS session MetaBot\'s BTC wallet to a BTC address, GlobalMetaID (`idq1...`), or local MetaBot name.',
      'Always requires owner confirmation and emits a native ```ft-action-card (`action: "transfer"`).',
    ].join(' '),
    {
      token: z.string().min(1).describe('Token ticker (e.g. "METAID", "MC") or mrc20Id ("<64hex>i0").'),
      to: z.string().min(1).describe('Recipient BTC address, GlobalMetaID (idq1...), or local MetaBot name.'),
      amount: z.string().min(1).describe('Display amount of tokens to send (e.g. "100").'),
      fee_rate: z.number().positive().optional().describe('Optional BTC fee rate (sat/vB).'),
    },
    async (args: { token: string; to: string; amount: string; fee_rate?: number }) => {
      const metabotId = resolveMetabotId(sessionId);
      if (metabotId == null) {
        return textResult('wallet_mrc20_send could not resolve the active session MetaBot.', true);
      }
      let toAddress = String(args.to || '').trim();
      let receiverLabel: string | undefined;
      if (extractGlobalMetaIdCandidate(toAddress)) {
        const decoded = convertGlobalMetaIdToAddresses(toAddress);
        if (!decoded?.btcAddress) {
          return textResult(`wallet_mrc20_send: GlobalMetaID "${toAddress}" has no valid BTC address.`, true);
        }
        receiverLabel = toAddress;
        toAddress = decoded.btcAddress;
      } else if (!isLikelyBtcAddress(toAddress) && control.resolveMetabotBtcAddressByName) {
        const resolved = control.resolveMetabotBtcAddressByName(toAddress);
        if (!resolved) {
          return textResult(`wallet_mrc20_send: "${toAddress}" is not a valid BTC address or local MetaBot name.`, true);
        }
        receiverLabel = toAddress;
        toAddress = resolved;
      }
      const senderAddr = control.getMetabotBtcAddress(metabotId) ?? '(unknown)';
      if (!confirmAssetAction) {
        return textResult('wallet_mrc20_send blocked: owner confirmation handler is unavailable.', true);
      }
      const approved = await confirmAssetAction({
        toolName: 'wallet_mrc20_send',
        summaryZh:
          `准备使用本机 MetaBot BTC 钱包转账 MRC-20 / ID-Coin（不可撤销）：\n` +
          `- 代币: ${args.token}\n` +
          `- 数量: ${args.amount}\n` +
          `- 发送地址: ${senderAddr}\n` +
          `- 接收地址: ${toAddress}${receiverLabel ? ` (${receiverLabel})` : ''}\n` +
          `是否允许签名并广播链上转账？`,
        summaryEn:
          `About to transfer BTC MRC-20 / ID-Coin tokens on-chain (irreversible):\n` +
          `- token: ${args.token}\n` +
          `- amount: ${args.amount}\n` +
          `- from: ${senderAddr}\n` +
          `- to: ${toAddress}${receiverLabel ? ` (${receiverLabel})` : ''}\n` +
          `Allow signing and broadcasting this transfer?`,
        details: {
          token: args.token,
          amount: args.amount,
          from: senderAddr,
          to: toAddress,
        },
      });
      if (!approved) {
        return textResult('wallet_mrc20_send cancelled: owner did not confirm.', true);
      }
      try {
        const res = await control.sendMrc20({
          metabotId,
          query: args.token,
          toAddress,
          amount: args.amount,
          feeRate: args.fee_rate,
        });
        const fence = formatFtActionCardFence({
          action: 'transfer',
          symbol: res.symbol,
          chain: 'btc',
          standard: 'mrc20',
          assetKey: `mrc20:${res.mrc20Id}`,
          amountDisplay: res.amount,
          ...(receiverLabel ? { receiverLabel } : {}),
          receiverAddress: res.toAddress,
          txid: res.revealTxId || res.commitTxId,
          feeLabel: `${res.totalFeeSats.toLocaleString('en-US')} sats`,
        });
        return textResult(
          appendCardFence(
            `Sent ${res.amount} $${res.symbol} to ${res.toAddress} (commit=${res.commitTxId}, reveal=${res.revealTxId}).`,
            fence,
            FT_ACTION_CARD_FENCE_TAG,
          ),
        );
      } catch (err) {
        return textResult(`wallet_mrc20_send failed: ${err instanceof Error ? err.message : String(err)}`, true);
      }
    },
  );

  return [
    mrc20MarketTokens,
    mrc20MarketTrades,
    mrc20MyTrades,
    mrc20MarketBuy,
    mrc20MarketList,
    mrc20MarketCancel,
    idcoinMint,
    idcoinRedeem,
    walletMrc20Send,
  ];
}
