/**
 * TokenOrderWatcher (`REQ-1-03`)
 *
 * Background 45s poller for pure on-chain open FT listings (`btc-psbt` MRC-20
 * and `mvc-tokensell` MetaContract FT) stored in SQLite `ft_active_orders`:
 * - Distinguishes external buyer fills (`take` / market `sold`) from seller
 *   self-cancels (`cancel` returning tokens to seller's own address or already
 *   marked `canceled` locally).
 * - Updates lot status + batch progress (`filledLots / totalLots`), broadcasts
 *   `ftTrade:orderFilled` to live renderers, and records a durable notification
 *   via `NotificationService.record(...)` (desktop Notification Center +
 *   server/cloud mobile FCM push).
 */

import { mvc } from 'meta-contract';
import type { SqliteDatabase } from '../sqliteTypes';
import type { AgentNotificationInput } from '../../renderer/types/notification';
import {
  ensureFtOrderTables,
  getFtBatchOrderProgress,
  listFtActiveOrders,
  updateFtOrderStatus,
  type FtActiveOrderRecord,
} from './ftOrderStore';
import { parseRawTx } from '../libs/mvcTokenSellCore';
import { formatFtFillCardFence } from '../../renderer/components/chat/ftCardSyntax';

export const TOKEN_ORDER_WATCHER_INTERVAL_MS = 45_000;

const METALET_HOST = 'https://www.metalet.space';
const METAID_MARKET_HOST = 'https://api.metaid.market';
const MEMPOOL_HOST = 'https://mempool.space';
const SATOSHI_PER_COIN = 100_000_000;

export type OutpointSpendResolution =
  | { state: 'unspent' }
  | { state: 'filled'; filledTxId: string; buyerAddress?: string }
  | { state: 'self_canceled'; cancelTxId?: string };

export interface FtOrderFilledEvent {
  listingKey: string;
  batchGroupId: string;
  metabotId: number;
  assetKey: string;
  symbol: string;
  rail: 'btc-psbt' | 'mvc-tokensell' | 'me-escrow';
  amountDisplay: string;
  priceSats?: number;
  priceMeMilli?: number;
  filledTxId: string;
  filledLots: number;
  totalLots: number;
  settledAt: number;
}

export interface TokenOrderWatcherDeps {
  emitToRenderer?: (channel: string, payload: unknown) => void;
  recordNotification?: (input: AgentNotificationInput) => void;
  onOrderFilledPassive?: (
    event: FtOrderFilledEvent,
    order: FtActiveOrderRecord,
    meta: { buyerAddress?: string },
  ) => { sessionId?: string | null } | void;
  checkMvcTokenSellOrder?: (order: FtActiveOrderRecord) => Promise<OutpointSpendResolution>;
  checkBtcPsbtOrder?: (order: FtActiveOrderRecord) => Promise<OutpointSpendResolution>;
  /** Optional authenticated lookup (Auth v2 `X-Session`) for `/api/v1/market/mrc20/order/detail`. */
  getAuthenticatedBtcOrderDetail?: (
    metabotId: number,
    orderId: string,
  ) => Promise<{
    orderState?: number;
    status?: string;
    dealTxId?: string;
    txId?: string;
    buyerAddress?: string;
  } | null>;
  fetchImpl?: typeof fetch;
  emitLog?: (msg: string) => void;
  now?: () => number;
}

function truncateMiddle(raw: string, head = 6, tail = 4): string {
  const s = raw.trim();
  if (s.length <= head + tail + 3) return s;
  return `${s.slice(0, head)}...${s.slice(-tail)}`;
}

function formatTrimmedDecimal(value: number, maxDecimals: number): string {
  if (!Number.isFinite(value)) return '0';
  return value.toFixed(maxDecimals).replace(/\.?0+$/, '') || '0';
}

export interface PassiveSellFillCardParams {
  assetKey: string;
  symbol: string;
  caVerified?: boolean;
  rail: 'btc-psbt' | 'mvc-tokensell' | 'me-escrow';
  chain: 'btc' | 'mvc';
  amountDisplay: string;
  priceSats?: number;
  priceMeMilli?: number;
  filledTxId: string;
  buyerAddress?: string;
  filledLots?: number;
  totalLots?: number;
}

/**
 * Build an assistant chat message containing a localized passive-sale summary
 * plus a verbatim ```ft-fill-card (`side: 'sell'`, symmetric S-1 receipt).
 */
export function buildPassiveSellFillCardMessage(params: PassiveSellFillCardParams): string {
  const symbol = String(params.symbol || 'TOKEN').trim().replace(/^\$+/, '').toUpperCase();
  const qtyNum = Number(String(params.amountDisplay || '0').replace(/,/g, ''));
  let totalPaidLabel = 'Settled';
  let avgUnitPriceLabel: string | undefined;

  if (params.rail === 'me-escrow' && params.priceMeMilli != null && params.priceMeMilli > 0) {
    const lotMe = params.priceMeMilli / 1000;
    totalPaidLabel = `${formatTrimmedDecimal(lotMe, 3)} ME`;
    if (qtyNum > 0) {
      avgUnitPriceLabel = `${formatTrimmedDecimal(lotMe / qtyNum, 4)} ME`;
    }
  } else if (params.priceSats != null && params.priceSats > 0) {
    if (params.chain === 'btc' || params.rail === 'btc-psbt') {
      const btcStr = formatTrimmedDecimal(params.priceSats / SATOSHI_PER_COIN, 8);
      totalPaidLabel = `${btcStr} BTC (${Math.round(params.priceSats).toLocaleString('en-US')} sats)`;
      if (qtyNum > 0) {
        const unitSats = params.priceSats / qtyNum;
        const unitSatsText =
          unitSats >= 10
            ? Math.round(unitSats).toLocaleString('en-US')
            : formatTrimmedDecimal(unitSats, 4);
        avgUnitPriceLabel = `${unitSatsText} sats`;
      }
    } else {
      const spaceStr = formatTrimmedDecimal(params.priceSats / SATOSHI_PER_COIN, 6);
      totalPaidLabel = `${spaceStr} SPACE`;
      if (qtyNum > 0) {
        avgUnitPriceLabel = `${formatTrimmedDecimal(params.priceSats / SATOSHI_PER_COIN / qtyNum, 6)} SPACE`;
      }
    }
  }

  const buyerShort = params.buyerAddress?.trim()
    ? truncateMiddle(params.buyerAddress.trim(), 6, 4)
    : '';
  const counterpartyName = buyerShort ? `买家 ${buyerShort}` : undefined;
  const lotBadge =
    params.totalLots && params.totalLots > 1
      ? `（本批进度 ${params.filledLots ?? 1}/${params.totalLots} 单）`
      : '';

  const fence = formatFtFillCardFence({
    side: 'sell',
    assetKey: params.assetKey,
    symbol,
    caVerified: params.caVerified,
    rail: params.rail,
    chain: params.chain,
    totalTokenDisplay: String(params.amountDisplay),
    filledOrderCount: 1,
    totalPaidLabel,
    ...(avgUnitPriceLabel ? { avgUnitPriceLabel } : {}),
    ...(counterpartyName ? { counterpartyName } : {}),
    txids: [params.filledTxId],
    nextActions: [],
  });

  return `你的 **$${symbol}** 挂单已被买家成交（售出 ${params.amountDisplay} ${symbol}，入账 ${totalPaidLabel}）${lotBadge}：\n\n${fence}`;
}

function parseOutpointTuple(outpoint: string): { txid: string; vout: number } | null {
  const match = /^([0-9a-fA-F]{64}):(\d+)$/.exec(String(outpoint || '').trim());
  if (!match) return null;
  return { txid: match[1].toLowerCase(), vout: Number(match[2]) };
}

function sellerHash160HexFromAddress(address?: string): string | null {
  const trimmed = String(address || '').trim();
  if (!trimmed) return null;
  try {
    const parsed = new mvc.Address(trimmed);
    return parsed.hashBuffer ? parsed.hashBuffer.toString('hex').toLowerCase() : null;
  } catch {
    return null;
  }
}

/**
 * Inspect an MVC spending rawTx to determine whether a TokenSell contract UTXO
 * was taken by an external buyer (`filled`) or reclaimed by the seller (`self_canceled`).
 *
 * Rule:
 * - Every FT output in the spending tx carries a 20-byte receiver address hash160
 *   in its MCP02 token dataPart (`ftProto.parseDataPart(scriptPubKey).tokenAddress`).
 * - If all FT token outputs with positive `tokenAmount` return to `sellerAddress`'s
 *   hash160, the seller canceled their own order (`self_canceled`).
 * - If at least one FT token output goes to a non-seller hash160 (or seller
 *   received an explicit P2PKH payout output >= `priceSats` alongside a foreign
 *   FT receiver), it is an external buyer fill (`filled`).
 */
export function classifyMvcTokenSellSpendingTx(
  spendingRawHex: string,
  sellerAddress?: string,
  expectedPriceSats?: number,
): 'filled' | 'self_canceled' {
  const sellerHash160 = sellerHash160HexFromAddress(sellerAddress);
  if (!sellerHash160) return 'filled';

  try {
    const parsed = parseRawTx(spendingRawHex);
    const ftProto = require('meta-contract/dist/mcp02/contract-proto/token.proto.js');
    const tokenRecipientHashes: string[] = [];

    for (const out of parsed.outputs) {
      try {
        const dp = ftProto.parseDataPart(out.scriptPubKey);
        if (dp && BigInt(String(dp.tokenAmount ?? '0')) > 0n && dp.tokenAddress) {
          const addrHex = Buffer.isBuffer(dp.tokenAddress)
            ? dp.tokenAddress.toString('hex').toLowerCase()
            : String(dp.tokenAddress).toLowerCase();
          if (addrHex) tokenRecipientHashes.push(addrHex);
        }
      } catch {
        // Non-FT output (e.g. SPACE payment or change)
      }
    }

    if (tokenRecipientHashes.length > 0) {
      const hasExternalBuyer = tokenRecipientHashes.some((h) => h !== sellerHash160);
      return hasExternalBuyer ? 'filled' : 'self_canceled';
    }

    // Fallback if FT dataPart could not be decoded: check if seller received P2PKH payout >= priceSats
    // while another P2PKH/contract output exists.
    if (expectedPriceSats && expectedPriceSats > 0) {
      const sellerP2pkhScript = `76a914${sellerHash160}88ac`;
      const paidSeller = parsed.outputs.some(
        (o) =>
          (Buffer.isBuffer(o.scriptPubKey)
            ? o.scriptPubKey.toString('hex').toLowerCase()
            : String(o.scriptPubKey).toLowerCase()) === sellerP2pkhScript &&
          Number(o.satoshis) >= expectedPriceSats,
      );
      if (paidSeller) return 'filled';
    }
  } catch {
    // Fall through to conservative default
  }
  return 'filled';
}

async function defaultCheckMvcTokenSellOrder(
  order: FtActiveOrderRecord,
  fetchFn: typeof fetch,
): Promise<OutpointSpendResolution> {
  const tuple = parseOutpointTuple(order.utxoOutpoint);
  if (!tuple) return { state: 'unspent' };

  const res = await fetchFn(
    `${METALET_HOST}/wallet-api/v4/mvc/tx/outpoint?txId=${tuple.txid}&outputIndex=${tuple.vout}&net=livenet`,
  );
  if (!res.ok) return { state: 'unspent' };
  const json = (await res.json()) as {
    code?: number;
    data?: {
      spent?: boolean;
      spendTxId?: string;
      txId?: string;
      spendingTxId?: string;
    };
  };
  const data = json?.data;
  const spendTxId = String(
    data?.spendTxId ?? data?.spendingTxId ?? '',
  ).trim().toLowerCase();
  const isSpent = Boolean(data?.spent || /^[0-9a-f]{64}$/.test(spendTxId));
  if (!isSpent || !/^[0-9a-f]{64}$/.test(spendTxId)) {
    return { state: 'unspent' };
  }

  // Fetch spending rawTx to distinguish buyer `take` vs seller `cancel`
  try {
    const rawRes = await fetchFn(
      `${METALET_HOST}/wallet-api/v4/mvc/tx/raw?txId=${spendTxId}&net=livenet`,
    );
    if (rawRes.ok) {
      const rawJson = (await rawRes.json()) as { data?: { hex?: string } };
      if (rawJson?.data?.hex) {
        const kind = classifyMvcTokenSellSpendingTx(
          rawJson.data.hex,
          order.sellerAddress,
          order.priceSats,
        );
        if (kind === 'self_canceled') {
          return { state: 'self_canceled', cancelTxId: spendTxId };
        }
      }
    }
  } catch {
    // Proceed with filled if outpoint is confirmed spent and not locally canceled
  }

  return { state: 'filled', filledTxId: spendTxId };
}

async function defaultCheckBtcPsbtOrder(
  order: FtActiveOrderRecord,
  fetchFn: typeof fetch,
  getAuthenticatedDetail?: TokenOrderWatcherDeps['getAuthenticatedBtcOrderDetail'],
): Promise<OutpointSpendResolution> {
  // 1. If marketOrderId is recorded, check MetaID.market order detail endpoint first
  // (preferring authenticated Auth v2 X-Session lookup when provided, falling back to public GET).
  let marketReportedSold = false;
  let marketSoldBuyer: string | undefined;

  if (order.marketOrderId) {
    if (getAuthenticatedDetail) {
      try {
        const authDetail = await getAuthenticatedDetail(order.metabotId, order.marketOrderId);
        if (authDetail) {
          const stateNum = Number(authDetail.orderState ?? 0);
          const stateStr = String(authDetail.status ?? '').toLowerCase();
          const dealTxId = String(authDetail.dealTxId ?? authDetail.txId ?? '').trim();
          const buyerAddress = String(authDetail.buyerAddress ?? '').trim() || undefined;
          if (stateNum === 3 || stateStr === 'sold' || stateStr === 'filled') {
            if (dealTxId) return { state: 'filled', filledTxId: dealTxId, buyerAddress };
            marketReportedSold = true;
            marketSoldBuyer = buyerAddress;
          } else if (stateNum === 2 || stateStr === 'canceled' || stateStr === 'cancelled') {
            return { state: 'self_canceled', cancelTxId: dealTxId || undefined };
          } else if (stateNum === 1 || stateStr === 'open' || stateStr === 'listed') {
            // Still listed on market; check outspend below only if already spent on-chain.
          }
        }
      } catch {
        // Fall through to unauthenticated endpoint / direct BTC outspend check
      }
    }

    if (!marketReportedSold) {
      const encodedOrderId = encodeURIComponent(order.marketOrderId);
      const marketEndpoints = [
        `${METAID_MARKET_HOST}/api-market/api/v1/market/mrc20/order/detail?orderId=${encodedOrderId}`,
        `${METAID_MARKET_HOST}/api-market/api/v1/common/mrc20/market/order/info?orderId=${encodedOrderId}`,
      ];
      for (const url of marketEndpoints) {
        try {
          const mktRes = await fetchFn(url);
          if (!mktRes.ok) continue;
          const mktJson = (await mktRes.json()) as {
            code?: number;
            data?: {
              orderState?: number;
              status?: string;
              txId?: string;
              dealTxId?: string;
              buyerAddress?: string;
              buyer?: string;
            };
          };
          if (mktJson?.code !== undefined && mktJson.code !== 0) continue;
          const stateNum = Number(mktJson?.data?.orderState ?? 0);
          const stateStr = String(mktJson?.data?.status ?? '').toLowerCase();
          const dealTxId = String(mktJson?.data?.dealTxId ?? mktJson?.data?.txId ?? '').trim();
          const buyerAddress = String(
            mktJson?.data?.buyerAddress ?? mktJson?.data?.buyer ?? '',
          ).trim() || undefined;
          if (stateNum === 3 || stateStr === 'sold' || stateStr === 'filled') {
            if (dealTxId) return { state: 'filled', filledTxId: dealTxId, buyerAddress };
            marketReportedSold = true;
            marketSoldBuyer = buyerAddress;
            break;
          }
          if (stateNum === 2 || stateStr === 'canceled' || stateStr === 'cancelled') {
            return { state: 'self_canceled', cancelTxId: dealTxId || undefined };
          }
          if (stateNum === 1 || stateStr === 'open' || stateStr === 'listed') {
            break;
          }
        } catch {
          // Try fallback endpoint or direct BTC outspend check
        }
      }
    }
  }

  // 2. Direct BTC outpoint spend check via mempool API
  const tuple = parseOutpointTuple(order.utxoOutpoint);
  if (!tuple) {
    if (marketReportedSold && order.marketOrderId) {
      return {
        state: 'filled',
        filledTxId: `order:${order.marketOrderId}`,
        ...(marketSoldBuyer ? { buyerAddress: marketSoldBuyer } : {}),
      };
    }
    return { state: 'unspent' };
  }

  const outspendRes = await fetchFn(
    `${MEMPOOL_HOST}/api/tx/${tuple.txid}/outspend/${tuple.vout}`,
  );
  if (!outspendRes.ok) {
    if (marketReportedSold && order.marketOrderId) {
      return {
        state: 'filled',
        filledTxId: `order:${order.marketOrderId}`,
        ...(marketSoldBuyer ? { buyerAddress: marketSoldBuyer } : {}),
      };
    }
    return { state: 'unspent' };
  }
  const outspend = (await outspendRes.json()) as { spent?: boolean; txid?: string };
  if (!outspend?.spent || !outspend.txid) {
    if (marketReportedSold && order.marketOrderId) {
      return {
        state: 'filled',
        filledTxId: `order:${order.marketOrderId}`,
        ...(marketSoldBuyer ? { buyerAddress: marketSoldBuyer } : {}),
      };
    }
    return { state: 'unspent' };
  }
  const spendingTxId = String(outspend.txid).trim().toLowerCase();

  // If the market already explicitly confirmed orderState === 3 (sold), trust that fill!
  if (marketReportedSold) {
    return {
      state: 'filled',
      filledTxId: spendingTxId,
      ...(marketSoldBuyer ? { buyerAddress: marketSoldBuyer } : {}),
    };
  }

  // Inspect spending tx outputs on mempool API:
  // - If every output belongs to sellerAddress, it's a self-cancel / UTXO consolidation.
  // - If expected priceSats is known and seller received NO payout >= priceSats
  //   (e.g. a self-cancel inscribe/unlock tx that pays a small reveal/fee address
  //   instead of paying the seller priceSats), classify as self_canceled rather
  //   than falsely firing a buyer-fill alert!
  let detectedBuyerAddress: string | undefined;
  if (order.sellerAddress) {
    try {
      const txRes = await fetchFn(`${MEMPOOL_HOST}/api/tx/${spendingTxId}`);
      if (txRes.ok) {
        const txJson = (await txRes.json()) as {
          vout?: Array<{ value?: number; scriptpubkey_address?: string }>;
        };
        const vouts = Array.isArray(txJson?.vout) ? txJson.vout : [];
        const addresses = vouts
          .map((v) => String(v.scriptpubkey_address || '').trim())
          .filter(Boolean);
        const sellerLower = order.sellerAddress.toLowerCase();
        if (
          addresses.length > 0 &&
          addresses.every((addr) => addr.toLowerCase() === sellerLower)
        ) {
          return { state: 'self_canceled', cancelTxId: spendingTxId };
        }
        if (order.priceSats && order.priceSats > 0 && vouts.length > 0) {
          const sellerReceivedPayout = vouts.some(
            (v) =>
              String(v.scriptpubkey_address || '').trim().toLowerCase() === sellerLower &&
              Number(v.value ?? 0) >= order.priceSats!,
          );
          if (!sellerReceivedPayout) {
            return { state: 'self_canceled', cancelTxId: spendingTxId };
          }
        }
        detectedBuyerAddress = addresses.find(
          (addr) => addr.toLowerCase() !== sellerLower,
        );
      }
    } catch {
      // Non-fatal
    }
  }

  return {
    state: 'filled',
    filledTxId: spendingTxId,
    ...(detectedBuyerAddress ? { buyerAddress: detectedBuyerAddress } : {}),
  };
}

export class TokenOrderWatcher {
  private readonly db: SqliteDatabase;
  private readonly saveDb?: () => void;
  private readonly deps: TokenOrderWatcherDeps;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private pollingInFlight = false;

  constructor(db: SqliteDatabase, saveDb?: () => void, deps: TokenOrderWatcherDeps = {}) {
    this.db = db;
    this.saveDb = saveDb;
    this.deps = deps;
    ensureFtOrderTables(db);
  }

  private nowMs(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  private log(msg: string): void {
    if (this.deps.emitLog) this.deps.emitLog(msg);
    else console.log(msg);
  }

  async pollOnce(): Promise<{ checked: number; filled: number; canceled: number }> {
    if (this.pollingInFlight) {
      return { checked: 0, filled: 0, canceled: 0 };
    }
    this.pollingInFlight = true;
    let checked = 0;
    let filled = 0;
    let canceled = 0;

    try {
      const activeOrders = listFtActiveOrders(this.db, {
        status: 'active',
        rails: ['btc-psbt', 'mvc-tokensell'],
      });
      if (activeOrders.length === 0) {
        return { checked: 0, filled: 0, canceled: 0 };
      }

      const fetchFn = this.deps.fetchImpl ?? fetch;

      for (const order of activeOrders) {
        checked += 1;
        try {
          const resolution =
            order.rail === 'mvc-tokensell'
              ? await (this.deps.checkMvcTokenSellOrder
                  ? this.deps.checkMvcTokenSellOrder(order)
                  : defaultCheckMvcTokenSellOrder(order, fetchFn))
              : await (this.deps.checkBtcPsbtOrder
                  ? this.deps.checkBtcPsbtOrder(order)
                  : defaultCheckBtcPsbtOrder(order, fetchFn, this.deps.getAuthenticatedBtcOrderDetail));

          if (resolution.state === 'unspent') continue;

          if (resolution.state === 'self_canceled') {
            updateFtOrderStatus(
              this.db,
              order.listingKey,
              'canceled',
              { filledTxId: resolution.cancelTxId, nowMs: this.nowMs() },
              this.saveDb,
            );
            canceled += 1;
            continue;
          }

          // External buyer fill!
          const now = this.nowMs();
          updateFtOrderStatus(
            this.db,
            order.listingKey,
            'filled',
            { filledTxId: resolution.filledTxId, nowMs: now },
            this.saveDb,
          );
          filled += 1;

          const progress = getFtBatchOrderProgress(this.db, order.batchGroupId);
          const filledLots = progress?.filledLots ?? 1;
          const totalLots = progress?.totalLots ?? 1;

          const fillEvent: FtOrderFilledEvent = {
            listingKey: order.listingKey,
            batchGroupId: order.batchGroupId,
            metabotId: order.metabotId,
            assetKey: order.assetKey,
            symbol: order.symbol,
            rail: order.rail,
            amountDisplay: order.amountDisplay,
            ...(order.priceSats != null ? { priceSats: order.priceSats } : {}),
            filledTxId: resolution.filledTxId,
            filledLots,
            totalLots,
            settledAt: now,
          };

          this.deps.emitToRenderer?.('ftTrade:orderFilled', fillEvent);

          let resolvedSessionId = order.sessionId ?? null;
          if (this.deps.onOrderFilledPassive) {
            try {
              const pushed = this.deps.onOrderFilledPassive(fillEvent, order, {
                buyerAddress: resolution.buyerAddress,
              });
              if (!resolvedSessionId && pushed && typeof pushed === 'object' && pushed.sessionId) {
                resolvedSessionId = pushed.sessionId;
              }
            } catch (pushErr) {
              this.log(
                `[TokenOrderWatcher] Passive fill card push failed for ${order.listingKey}: ${pushErr instanceof Error ? pushErr.message : String(pushErr)}`,
              );
            }
          }

          const priceBadge =
            order.priceSats != null ? ` for ${order.priceSats.toLocaleString('en-US')} sats` : '';
          this.deps.recordNotification?.({
            eventId: `ft-fill:${order.listingKey}`,
            type: 'ft.order.filled',
            category: 'work',
            metabotId: order.metabotId,
            sessionId: resolvedSessionId,
            taskId: null,
            runId: null,
            title: `${order.symbol} order filled (${filledLots}/${totalLots})`,
            body: `Sold ${order.amountDisplay} ${order.symbol}${priceBadge} on ${order.rail === 'btc-psbt' ? 'BTC PSBT' : 'MVC TokenSell'}.`,
            priority: 'normal',
            target: resolvedSessionId
              ? { kind: 'session', sessionId: resolvedSessionId }
              : { kind: 'bot_automation', metabotId: order.metabotId, section: 'surf' },
          });
        } catch (err) {
          this.log(
            `[TokenOrderWatcher] Check failed for ${order.listingKey}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    } finally {
      this.pollingInFlight = false;
    }

    return { checked, filled, canceled };
  }

  startPolling(intervalMs: number = TOKEN_ORDER_WATCHER_INTERVAL_MS): void {
    this.stopPolling();
    this.pollTimer = setInterval(() => {
      void this.pollOnce().catch((err) => {
        this.log(
          `[TokenOrderWatcher] Poll tick error: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    }, intervalMs);
  }

  stopPolling(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }
}
