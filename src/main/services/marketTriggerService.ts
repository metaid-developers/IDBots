/**
 * MarketTriggerService — Real-time MVC Orderbook V3 price monitoring, alerts,
 * and single-shot conditional auto-execution engine.
 *
 * Security invariants:
 * - Price alerts (`mode: 'alert'`) require no signing mandate.
 * - Conditional executions (`orderbook_take` / `orderbook_place`) REQUIRE an
 *   upfront owner-approved bounded persistent `FtMandateGate` mandate (locked
 *   pair, single lot, bounded spend cap, <= 24h TTL, default DENY on timeout).
 * - Atomic `claimForExecution` guarantees a trigger fires AT MOST ONCE across
 *   concurrent WebSocket ticks and polling fallbacks.
 * - Before signing any conditional trade, a 4-gate check verifies:
 *   (1) chain writes allowed + mandate valid/unrevoked/unexpired,
 *   (2) MVC Risk Sentinel address verdict is not TAINTED,
 *   (3) live price bound & max quote spend cap enforced,
 *   (4) MvcOrderbookService pre-sign address binding & execution.
 */

import crypto from 'crypto';
import Decimal from 'decimal.js';
import type { SqliteDatabase } from '../sqliteTypes';
import { isChainWriteAllowed } from '../libs/runtimeDataPaths';
import {
  formatHumanPriceFromRaw,
  humanPriceToContractFraction,
  parseAmountToRaw,
  SPACE_DECIMALS,
} from './mvcOrderbookClient';
import type { MvcOrderbookService, OrderbookExecutionReceipt } from './mvcOrderbookService';
import {
  defaultFtMandateGate,
  MAX_ORDERBOOK_MANDATE_TTL_MS,
  MIN_ORDERBOOK_MANDATE_TTL_MS,
  type FtMandateGate,
} from './ftMandateGateService';
import {
  MarketTriggerStore,
  type MarketTriggerDirection,
  type MarketTriggerMetric,
  type MarketTriggerMode,
  type MarketTriggerRecord,
  type MarketTriggerStatus,
} from './marketTriggerStore';
import {
  OrderbookWsClient,
  type OrderbookWsOrderEvent,
  type OrderbookWsPriceTick,
} from './orderbookWsClient';
import type { MarketTriggerView } from '../../renderer/components/chat/marketTriggerCardSyntax';

const DEFAULT_POLL_INTERVAL_MS = 15_000;
const DEFAULT_ALERT_TTL_HOURS = 72;
const MAX_ALERT_TTL_HOURS = 168;
const DEFAULT_CONDITIONAL_TTL_HOURS = 24;
const MAX_CONDITIONAL_TTL_HOURS = 24;
const DEFAULT_SLIPPAGE_BPS = 300;
const MIN_SLIPPAGE_BPS = 50;
const MAX_SLIPPAGE_BPS = 1000;
const MVC_GAS_HEADROOM_SATS = 50_000n;

export interface CreateMarketTriggerInput {
  metabotId: number;
  sessionId: string;
  pair: string;
  mode: MarketTriggerMode;
  side?: 'buy' | 'sell';
  metric?: MarketTriggerMetric;
  direction: MarketTriggerDirection;
  targetPrice: string | number;
  amount?: string | number;
  limitPrice?: string | number;
  maxSlippageBps?: number;
  ttlHours?: number;
  note?: string;
}

export interface MarketTriggerServiceDeps {
  db: SqliteDatabase;
  saveDb?: () => void;
  orderbookService: MvcOrderbookService;
  mandateGate?: FtMandateGate;
  wsClient?: OrderbookWsClient | null;
  enableNetworkWatchers?: boolean;
  pollIntervalMs?: number;
  withWriteBudget?: <T>(label: string, fn: () => Promise<T>) => Promise<T>;
  emitTriggerUpdated?: (view: MarketTriggerView) => void;
  emitOrderFilled?: (payload: Record<string, unknown>) => void;
  onTriggerSettled?: (event: {
    trigger: MarketTriggerView;
    receipt?: OrderbookExecutionReceipt;
  }) => void | Promise<void>;
}

export function buildOrderbookMandateAssetKey(pairLabel: string): string {
  const slug = String(pairLabel || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9/_-]+/g, '_')
    .replace(/^[^a-z0-9]+/, '')
    .slice(0, 64);
  return `mvc-orderbook:${slug || 'pair'}`;
}

export function toMarketTriggerView(record: MarketTriggerRecord): MarketTriggerView {
  return {
    id: record.id,
    metabotId: record.metabotId,
    pairKey: record.pairKey,
    pairLabel: record.pairLabel,
    baseSymbol: record.baseSymbol,
    quoteSymbol: record.quoteSymbol,
    mode: record.mode,
    ...(record.side ? { side: record.side } : {}),
    metric: record.metric,
    direction: record.direction,
    targetPrice: record.targetPrice,
    ...(record.amount ? { amount: record.amount } : {}),
    ...(record.limitPrice ? { limitPrice: record.limitPrice } : {}),
    maxSlippageBps: record.maxSlippageBps,
    status: record.status,
    expiresAt: record.expiresAt,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    ...(record.triggeredAt != null ? { triggeredAt: record.triggeredAt } : {}),
    ...(record.lastObservedPrice ? { lastObservedPrice: record.lastObservedPrice } : {}),
    ...(record.resultTxids.length > 0 ? { resultTxids: record.resultTxids } : {}),
    ...(record.errorMessage ? { errorMessage: record.errorMessage } : {}),
    ...(record.note ? { note: record.note } : {}),
  };
}

export function matchesPriceCondition(
  observedPrice: string,
  targetPrice: string,
  direction: MarketTriggerDirection,
): boolean {
  try {
    const obs = new Decimal(String(observedPrice || '').trim());
    const tgt = new Decimal(String(targetPrice || '').trim());
    if (!obs.isFinite() || !tgt.isFinite() || obs.lte(0) || tgt.lte(0)) return false;
    return direction === 'lte' ? obs.lte(tgt) : obs.gte(tgt);
  } catch {
    return false;
  }
}

function parsePositiveDecimalString(value: string | number, label: string): string {
  const raw = String(value ?? '').trim().replace(/,/g, '');
  let dec: Decimal;
  try {
    dec = new Decimal(raw);
  } catch {
    throw new Error(`Invalid ${label}: "${value}"`);
  }
  if (!dec.isFinite() || dec.lte(0)) {
    throw new Error(`${label} must be a positive number.`);
  }
  return dec.toFixed();
}

export class MarketTriggerService {
  readonly store: MarketTriggerStore;
  private readonly orderbookService: MvcOrderbookService;
  private readonly mandateGate: FtMandateGate;
  private readonly wsClient: OrderbookWsClient | null;
  private readonly enableNetworkWatchers: boolean;
  private readonly pollIntervalMs: number;
  private readonly withWriteBudget: <T>(label: string, fn: () => Promise<T>) => Promise<T>;
  private readonly emitTriggerUpdated?: (view: MarketTriggerView) => void;
  private readonly emitOrderFilled?: (payload: Record<string, unknown>) => void;
  private readonly onTriggerSettled?: (event: {
    trigger: MarketTriggerView;
    receipt?: OrderbookExecutionReceipt;
  }) => void | Promise<void>;

  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private pollingInFlight = false;
  private readonly watchedAddresses = new Set<string>();
  private readonly pairMetaCache = new Map<string, { baseDecimals: number; quoteDecimals: number }>();
  private readonly lastObservedPersistAt = new Map<string, number>();

  constructor(deps: MarketTriggerServiceDeps) {
    this.store = new MarketTriggerStore(deps.db, deps.saveDb);
    this.orderbookService = deps.orderbookService;
    this.mandateGate = deps.mandateGate ?? defaultFtMandateGate;
    this.enableNetworkWatchers = deps.enableNetworkWatchers ?? true;
    this.pollIntervalMs = deps.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.withWriteBudget = deps.withWriteBudget ?? (async (_label, fn) => fn());
    this.emitTriggerUpdated = deps.emitTriggerUpdated;
    this.emitOrderFilled = deps.emitOrderFilled;
    this.onTriggerSettled = deps.onTriggerSettled;

    if (deps.wsClient !== undefined) {
      this.wsClient = deps.wsClient;
    } else if (this.enableNetworkWatchers) {
      this.wsClient = new OrderbookWsClient({
        onPriceTick: (tick) => {
          void this.handleWsPriceTick(tick).catch((err) => {
            console.warn('[MarketTrigger] WS price tick handling failed:', err instanceof Error ? err.message : String(err));
          });
        },
        onOrderEvent: (ev) => {
          this.handleWsOrderEvent(ev);
        },
        onError: () => {
          // Silent fallback to periodic REST polling when WS is interrupted.
        },
      });
    } else {
      this.wsClient = null;
    }
  }

  get(id: string): MarketTriggerView | null {
    const rec = this.store.get(id);
    return rec ? toMarketTriggerView(rec) : null;
  }

  listByMetabot(
    metabotId: number,
    options?: { status?: MarketTriggerStatus | 'all'; limit?: number },
  ): MarketTriggerView[] {
    return this.store.listByMetabot(metabotId, options).map(toMarketTriggerView);
  }

  async createTrigger(input: CreateMarketTriggerInput): Promise<MarketTriggerView> {
    const mode: MarketTriggerMode = input.mode;
    const metric: MarketTriggerMetric = input.metric ?? 'last';
    const direction: MarketTriggerDirection = input.direction;
    const targetPrice = parsePositiveDecimalString(input.targetPrice, 'target_price');

    const detail = await this.orderbookService.getPairDetail({
      pair: input.pair,
      depthLevels: 3,
      tradesLimit: 3,
    });
    const pairKey = detail.pair.pairKey;
    const pairLabel = detail.pairLabel;
    const { baseSymbol, quoteSymbol, baseDecimals, quoteDecimals } = detail;
    this.pairMetaCache.set(pairKey.toLowerCase(), { baseDecimals, quoteDecimals });

    let side: 'buy' | 'sell' | null = null;
    let amountStr: string | null = null;
    let limitPriceStr: string | null = null;
    let maxSpendRaw: string | null = null;
    let mandateToken: string | null = null;
    const maxSlippageBps = Math.max(
      MIN_SLIPPAGE_BPS,
      Math.min(MAX_SLIPPAGE_BPS, Math.floor(Number(input.maxSlippageBps ?? DEFAULT_SLIPPAGE_BPS) || DEFAULT_SLIPPAGE_BPS)),
    );

    const now = Date.now();
    let expiresAt: number;

    if (mode === 'alert') {
      const ttlHours = Math.max(
        1,
        Math.min(MAX_ALERT_TTL_HOURS, Math.round(Number(input.ttlHours ?? DEFAULT_ALERT_TTL_HOURS) || DEFAULT_ALERT_TTL_HOURS)),
      );
      expiresAt = now + ttlHours * 3600_000;
    } else {
      if (!isChainWriteAllowed()) {
        throw new Error('This instance is read-only. Conditional execution triggers cannot be created.');
      }
      if (input.side !== 'buy' && input.side !== 'sell') {
        throw new Error('Conditional order triggers require side ("buy" or "sell").');
      }
      side = input.side;
      amountStr = parsePositiveDecimalString(input.amount ?? '', 'amount');
      const amountRaw = parseAmountToRaw(amountStr, baseDecimals);
      if (amountRaw <= 0n) {
        throw new Error(`Amount "${amountStr}" is below minimum precision for ${baseSymbol}.`);
      }

      if (input.limitPrice !== undefined && String(input.limitPrice).trim() !== '') {
        limitPriceStr = parsePositiveDecimalString(input.limitPrice, 'limit_price');
      } else if (mode === 'orderbook_place') {
        limitPriceStr = targetPrice;
      }

      const capPriceHuman = limitPriceStr
        ? limitPriceStr
        : side === 'buy'
          ? new Decimal(targetPrice).mul(10_000 + maxSlippageBps).div(10_000).toFixed()
          : new Decimal(targetPrice).mul(10_000 - maxSlippageBps).div(10_000).toFixed();
      const capFrac = humanPriceToContractFraction(capPriceHuman, baseDecimals, quoteDecimals);
      if (!capFrac) {
        throw new Error('Could not compute contract price cap for conditional order.');
      }
      const pNum = BigInt(capFrac.priceNum);
      const pDen = BigInt(capFrac.priceDen);
      const quoteCapRaw = (amountRaw * pNum + pDen - 1n) / pDen;
      maxSpendRaw = (quoteCapRaw > 0n ? quoteCapRaw : 1n).toString();

      const ttlHours = Math.max(
        1,
        Math.min(
          MAX_CONDITIONAL_TTL_HOURS,
          Math.round(Number(input.ttlHours ?? DEFAULT_CONDITIONAL_TTL_HOURS) || DEFAULT_CONDITIONAL_TTL_HOURS),
        ),
      );
      const ttlMs = Math.max(
        MIN_ORDERBOOK_MANDATE_TTL_MS,
        Math.min(MAX_ORDERBOOK_MANDATE_TTL_MS, ttlHours * 3600_000),
      );

      // Compute SPACE satoshi mandate ceiling for FtMandateGate
      let mandateSpaceCeiling: bigint;
      if (quoteSymbol.toUpperCase() === 'SPACE' && side === 'buy') {
        mandateSpaceCeiling = quoteCapRaw + MVC_GAS_HEADROOM_SATS;
      } else if (baseSymbol.toUpperCase() === 'SPACE' && side === 'sell') {
        mandateSpaceCeiling = parseAmountToRaw(amountStr, SPACE_DECIMALS) + MVC_GAS_HEADROOM_SATS;
      } else {
        mandateSpaceCeiling = 200_000n; // 0.002 SPACE network/protocol fee headroom for FT-quoted leg
      }

      const mandateAction = mode === 'orderbook_take' ? 'orderbook-taker' : 'orderbook-maker';
      const mandateAssetKey = buildOrderbookMandateAssetKey(pairLabel);
      const quoteCapDisplay = `${new Decimal(quoteCapRaw.toString()).div(new Decimal(10).pow(quoteDecimals)).toFixed()} ${quoteSymbol}`;
      const spaceCeilingDisplay = `${new Decimal(mandateSpaceCeiling.toString()).div(new Decimal(10).pow(SPACE_DECIMALS)).toFixed()} SPACE`;
      const condDirOp = direction === 'lte' ? '<=' : '>=';
      const condModeLabel = mode === 'orderbook_take' ? 'Auto Market' : 'Auto Limit (resting)';
      const condSlipLabel = limitPriceStr
        ? `limit ${limitPriceStr} ${quoteSymbol}`
        : `max slippage ${(maxSlippageBps / 100).toFixed(2)}%`;
      const confirmRes = await this.mandateGate.requestMandate(
        {
          metabotId: input.metabotId,
          action: mandateAction,
          assetKey: mandateAssetKey,
          symbol: pairLabel,
          rail: 'mvc-orderbook-v3',
          totalTokenDisplay: `${amountStr} ${baseSymbol}`,
          lotCount: 1,
          maxSpendAmount: mandateSpaceCeiling.toString(),
          maxSpendDisplay: quoteCapDisplay,
          estimatedGasDisplay: '~1,500 sats SPACE',
          sessionId: input.sessionId,
          ttlMs,
        },
        {
          trustedHostSummary: {
            strategySummary: `Conditional ${condModeLabel} ${side.toUpperCase()} ${amountStr} ${baseSymbol} on ${pairLabel} when ${metric} ${condDirOp} ${targetPrice} ${quoteSymbol} (${condSlipLabel})`,
            totalTokenDisplay: `${side.toUpperCase()} ${amountStr} ${baseSymbol} (1 shot)`,
            maxSpendDisplay: quoteSymbol.toUpperCase() === 'SPACE'
              ? spaceCeilingDisplay
              : `${quoteCapDisplay} (SPACE cap ${spaceCeilingDisplay})`,
          },
        },
      );

      if (!confirmRes.confirmed || !confirmRes.mandateToken) {
        throw new Error(
          confirmRes.reason === 'timeout_denied'
            ? 'Conditional order authorization timed out (denied by default). No trigger was created.'
            : 'Conditional order authorization was declined by the owner. No trigger was created.',
        );
      }

      mandateToken = confirmRes.mandateToken;
      expiresAt = Math.min(now + ttlMs, confirmRes.expiresAt ?? now + ttlMs);
    }

    const observed =
      metric === 'best_bid'
        ? detail.bestBidHuman
        : metric === 'best_ask'
          ? detail.bestAskHuman
          : detail.lastPriceHuman;

    const record: MarketTriggerRecord = {
      id: `trg_${crypto.randomBytes(8).toString('hex')}`,
      metabotId: input.metabotId,
      sessionId: input.sessionId,
      pairKey,
      pairLabel,
      baseSymbol,
      quoteSymbol,
      baseDecimals,
      quoteDecimals,
      mode,
      side,
      metric,
      direction,
      targetPrice,
      amount: amountStr,
      limitPrice: limitPriceStr,
      maxSlippageBps,
      maxSpendRaw,
      mandateToken,
      status: 'active',
      expiresAt,
      createdAt: now,
      updatedAt: now,
      triggeredAt: null,
      lastObservedPrice: observed && observed !== '—' ? observed : null,
      resultTxids: [],
      errorMessage: null,
      note: input.note ? String(input.note).trim().slice(0, 240) : null,
    };

    this.store.insert(record);
    const view = toMarketTriggerView(record);
    this.emitTriggerUpdated?.(view);
    this.syncWatchers();
    return view;
  }

  cancelTrigger(
    id: string,
    opts?: { metabotId?: number },
  ): { ok: boolean; trigger?: MarketTriggerView; error?: string } {
    const rec = this.store.get(id);
    if (!rec) return { ok: false, error: `Trigger "${id}" not found.` };
    if (opts?.metabotId != null && rec.metabotId !== opts.metabotId) {
      return { ok: false, error: `Trigger "${id}" belongs to a different MetaBot wallet.` };
    }
    if (rec.status !== 'active' && rec.status !== 'paused') {
      return { ok: false, error: `Trigger "${id}" is already ${rec.status}.`, trigger: toMarketTriggerView(rec) };
    }
    if (rec.mandateToken) {
      this.mandateGate.revokeMandate(rec.mandateToken);
    }
    const updated = this.store.update(id, {
      status: 'cancelled',
      note: 'Cancelled by owner.',
    })!;
    this.lastObservedPersistAt.delete(id);
    const view = toMarketTriggerView(updated);
    this.emitTriggerUpdated?.(view);
    this.syncWatchers();
    return { ok: true, trigger: view };
  }

  pauseTrigger(
    id: string,
    opts?: { metabotId?: number },
  ): { ok: boolean; trigger?: MarketTriggerView; error?: string } {
    const rec = this.store.get(id);
    if (!rec) return { ok: false, error: `Trigger "${id}" not found.` };
    if (opts?.metabotId != null && rec.metabotId !== opts.metabotId) {
      return { ok: false, error: `Trigger "${id}" belongs to a different MetaBot wallet.` };
    }
    if (rec.status !== 'active') {
      return { ok: false, error: `Only active triggers can be paused (currently ${rec.status}).`, trigger: toMarketTriggerView(rec) };
    }
    const updated = this.store.update(id, { status: 'paused' })!;
    const view = toMarketTriggerView(updated);
    this.emitTriggerUpdated?.(view);
    this.syncWatchers();
    return { ok: true, trigger: view };
  }

  resumeTrigger(
    id: string,
    nowMs = Date.now(),
    opts?: { metabotId?: number },
  ): { ok: boolean; trigger?: MarketTriggerView; error?: string } {
    const rec = this.store.get(id);
    if (!rec) return { ok: false, error: `Trigger "${id}" not found.` };
    if (opts?.metabotId != null && rec.metabotId !== opts.metabotId) {
      return { ok: false, error: `Trigger "${id}" belongs to a different MetaBot wallet.` };
    }
    if (rec.status !== 'paused') {
      return { ok: false, error: `Only paused triggers can be resumed (currently ${rec.status}).`, trigger: toMarketTriggerView(rec) };
    }
    if (nowMs >= rec.expiresAt) {
      const expired = this.expireTrigger(rec, 'Trigger expired before resume.');
      return { ok: false, error: 'Trigger has expired.', trigger: expired };
    }
    if (rec.mode !== 'alert') {
      try {
        this.verifyTriggerMandate(rec, nowMs);
      } catch (err) {
        const expired = this.expireTrigger(rec, err instanceof Error ? err.message : 'Mandate is no longer valid.');
        return { ok: false, error: expired.errorMessage || 'Mandate expired.', trigger: expired };
      }
    }
    const updated = this.store.update(id, { status: 'active' })!;
    const view = toMarketTriggerView(updated);
    this.emitTriggerUpdated?.(view);
    this.syncWatchers();
    return { ok: true, trigger: view };
  }

  watchWalletAddress(address: string): void {
    const clean = String(address || '').trim();
    if (!clean) return;
    if (!this.watchedAddresses.has(clean)) {
      this.watchedAddresses.add(clean);
      this.syncWatchers();
    }
  }

  async recoverStartup(nowMs = Date.now()): Promise<void> {
    // Reconcile any triggers interrupted mid-execution before a crash/restart:
    // revoke their persisted signing mandate immediately so it cannot linger for 24h.
    const stuckTriggered = this.store.listByStatus('triggered');
    for (const rec of stuckTriggered) {
      if (rec.mandateToken) {
        this.mandateGate.revokeMandate(rec.mandateToken);
      }
      const failed = this.store.update(rec.id, {
        status: 'failed',
        errorMessage: 'Interrupted during execution before restart; mandate revoked. Inspect order history before recreating.',
        updatedAt: nowMs,
      });
      if (failed) {
        this.emitTriggerUpdated?.(toMarketTriggerView(failed));
      }
    }

    const active = this.store.listActive();
    for (const rec of active) {
      this.pairMetaCache.set(rec.pairKey.toLowerCase(), {
        baseDecimals: rec.baseDecimals,
        quoteDecimals: rec.quoteDecimals,
      });
      if (nowMs >= rec.expiresAt) {
        this.expireTrigger(rec, 'Expired while offline.');
        continue;
      }
      if (rec.mode !== 'alert') {
        try {
          this.verifyTriggerMandate(rec, nowMs);
        } catch (err) {
          this.expireTrigger(
            rec,
            `Mandate no longer active on startup: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    }
    this.syncWatchers();
  }

  async pollOnce(nowMs = Date.now()): Promise<void> {
    if (this.pollingInFlight) return;
    this.pollingInFlight = true;
    try {
      const active = this.store.listActive();
      if (active.length === 0) {
        this.syncWatchers();
        return;
      }
      const byPair = new Map<string, MarketTriggerRecord[]>();
      for (const rec of active) {
        if (nowMs >= rec.expiresAt) {
          this.expireTrigger(rec, 'Trigger TTL expired.');
          continue;
        }
        const key = rec.pairKey.toLowerCase();
        const list = byPair.get(key) ?? [];
        list.push(rec);
        byPair.set(key, list);
      }

      for (const [pairKey, list] of byPair.entries()) {
        if (list.length === 0) continue;
        try {
          const detail = await this.orderbookService.getPairDetail({
            pair: list[0].pairKey,
            depthLevels: 1,
            tradesLimit: 1,
          });
          await this.evaluatePriceTick(
            pairKey,
            {
              last: detail.lastPriceHuman !== '—' ? detail.lastPriceHuman : undefined,
              bestBid: detail.bestBidHuman !== '—' ? detail.bestBidHuman : undefined,
              bestAsk: detail.bestAskHuman !== '—' ? detail.bestAskHuman : undefined,
            },
            nowMs,
          );
        } catch {
          // Transient market read errors retry on the next poll/WS tick.
        }
      }
    } finally {
      this.pollingInFlight = false;
    }
  }

  /**
   * Evaluate all active triggers for `pairKey` against observed human prices.
   * Safe to call concurrently from WS ticks and polling loops.
   */
  async evaluatePriceTick(
    pairKey: string,
    prices: { last?: string; bestBid?: string; bestAsk?: string },
    nowMs = Date.now(),
  ): Promise<void> {
    const keyLower = pairKey.toLowerCase();
    const active = this.store.listActive().filter((r) => r.pairKey.toLowerCase() === keyLower);
    for (const rec of active) {
      if (nowMs >= rec.expiresAt) {
        this.expireTrigger(rec, 'Trigger TTL expired.');
        continue;
      }
      const observed =
        rec.metric === 'best_bid'
          ? prices.bestBid
          : rec.metric === 'best_ask'
            ? prices.bestAsk
            : (prices.last ?? prices.bestBid ?? prices.bestAsk);
      if (!observed || observed === '—') continue;

      if (!matchesPriceCondition(observed, rec.targetPrice, rec.direction)) {
        if (rec.lastObservedPrice !== observed) {
          const lastSavedAt = this.lastObservedPersistAt.get(rec.id) ?? 0;
          if (nowMs - lastSavedAt >= 30_000) {
            this.lastObservedPersistAt.set(rec.id, nowMs);
            this.store.update(rec.id, { lastObservedPrice: observed, updatedAt: nowMs });
          }
        }
        continue;
      }

      // Atomic one-shot lock prevents double execution across concurrent ticks
      const claimed = this.store.claimForExecution(rec.id, observed, nowMs);
      if (!claimed) continue;

      await this.executeClaimedTrigger(rec, observed, nowMs);
    }
  }

  private async executeClaimedTrigger(
    rec: MarketTriggerRecord,
    observedPrice: string,
    nowMs: number,
  ): Promise<void> {
    const claimedRec = this.store.get(rec.id) ?? { ...rec, status: 'triggered' as const, triggeredAt: nowMs, lastObservedPrice: observedPrice };
    this.emitTriggerUpdated?.(toMarketTriggerView(claimedRec));

    if (rec.mode === 'alert') {
      const done = this.store.update(rec.id, {
        status: 'executed',
        lastObservedPrice: observedPrice,
        note: `Alert triggered at ${observedPrice} ${rec.quoteSymbol} (target ${rec.direction === 'lte' ? '≤' : '≥'} ${rec.targetPrice}).`,
      })!;
      const view = toMarketTriggerView(done);
      this.emitTriggerUpdated?.(view);
      this.syncWatchers();
      await this.onTriggerSettled?.({ trigger: view });
      return;
    }

    // 4-gate pre-execution check for conditional auto-execution
    try {
      // Gate 1: chain writes allowed + owner mandate valid
      if (!isChainWriteAllowed()) {
        throw new Error('Read-only runtime: conditional trade skipped.');
      }
      const mandateAction = rec.mode === 'orderbook_take' ? 'orderbook-taker' : 'orderbook-maker';
      const mandateAssetKey = buildOrderbookMandateAssetKey(rec.pairLabel);
      this.verifyTriggerMandate(rec, nowMs);

      // Gate 2: MVC Risk Sentinel clean
      const { mvcAddress } = this.orderbookService.resolveBotIdentity(rec.metabotId);
      const risk = await this.orderbookService.checkAddressRisk(mvcAddress);
      if (risk.verdict === 'TAINTED') {
        throw new Error(`RISK_TAINTED: ${risk.reason || 'Wallet flagged by MVC Risk Sentinel.'}`);
      }

      if (!rec.side || !rec.amount) {
        throw new Error('Conditional trigger missing side or amount.');
      }

      // Gate 3 & 4: bounded execution through MvcOrderbookService
      let receipt: OrderbookExecutionReceipt;
      if (rec.mode === 'orderbook_take') {
        const capHuman = rec.limitPrice
          ? rec.limitPrice
          : rec.side === 'buy'
            ? new Decimal(rec.targetPrice).mul(10_000 + rec.maxSlippageBps).div(10_000).toFixed()
            : new Decimal(rec.targetPrice).mul(10_000 - rec.maxSlippageBps).div(10_000).toFixed();
        const capFrac = humanPriceToContractFraction(capHuman, rec.baseDecimals, rec.quoteDecimals);
        if (!capFrac) {
          throw new Error('Could not derive price bound fraction for conditional market order.');
        }
        const priceBoundRaw = rec.side === 'buy'
          ? { kind: 'max' as const, priceNum: capFrac.priceNum, priceDen: capFrac.priceDen }
          : { kind: 'min' as const, priceNum: capFrac.priceNum, priceDen: capFrac.priceDen };

        receipt = await this.withWriteBudget('market_trigger_take', () =>
          this.orderbookService.executeMarketOrder({
            metabotId: rec.metabotId,
            pair: rec.pairKey,
            side: rec.side!,
            amount: rec.amount!,
            ...(rec.limitPrice ? { limitPrice: rec.limitPrice } : {}),
            priceBoundRaw,
            ...(rec.side === 'buy' && rec.maxSpendRaw ? { maxTotalQuoteRaw: rec.maxSpendRaw } : {}),
          }),
        );
      } else {
        const limitPrice = rec.limitPrice || rec.targetPrice;
        // `orderbook_place` is authorized under an `orderbook-maker` mandate
        // (`allowExternalP2pkh: false`); force resting maker placement only so
        // it never crosses as an uncapped taker.
        receipt = await this.withWriteBudget('market_trigger_place', () =>
          this.orderbookService.placeLimitOrder({
            metabotId: rec.metabotId,
            pair: rec.pairKey,
            side: rec.side!,
            price: limitPrice,
            amount: rec.amount!,
            autoMatch: false,
          }),
        );
      }

      // Consume & revoke single-shot mandate so it cannot be reused
      if (rec.mandateToken) {
        try {
          let consumedSpaceSats = 0n;
          if (rec.quoteSymbol.toUpperCase() === 'SPACE' && rec.side === 'buy' && rec.maxSpendRaw && /^\d+$/.test(rec.maxSpendRaw)) {
            consumedSpaceSats = BigInt(rec.maxSpendRaw);
          } else if (rec.baseSymbol.toUpperCase() === 'SPACE' && rec.side === 'sell' && rec.amount) {
            consumedSpaceSats = parseAmountToRaw(rec.amount, SPACE_DECIMALS);
          }
          this.mandateGate.consumeMandate({
            mandateToken: rec.mandateToken,
            metabotId: rec.metabotId,
            action: mandateAction,
            assetKey: mandateAssetKey,
            rail: 'mvc-orderbook-v3',
            spendAmount: consumedSpaceSats,
            lots: 1,
            nowMs,
          });
        } catch {
          // Consume best-effort after confirmed execution; always revoke below.
        }
        this.mandateGate.revokeMandate(rec.mandateToken);
      }

      const done = this.store.update(rec.id, {
        status: 'executed',
        lastObservedPrice: observedPrice,
        resultTxids: receipt.txids,
        note: `Executed at ${observedPrice} ${rec.quoteSymbol} (${receipt.txids.length} tx).`,
      })!;
      const view = toMarketTriggerView(done);
      this.emitTriggerUpdated?.(view);
      this.syncWatchers();
      await this.onTriggerSettled?.({ trigger: view, receipt });
    } catch (err) {
      if (rec.mandateToken) {
        this.mandateGate.revokeMandate(rec.mandateToken);
      }
      const message = err instanceof Error ? err.message : String(err);
      const failed = this.store.update(rec.id, {
        status: 'failed',
        lastObservedPrice: observedPrice,
        errorMessage: message.slice(0, 280),
      })!;
      const view = toMarketTriggerView(failed);
      this.emitTriggerUpdated?.(view);
      this.syncWatchers();
      await this.onTriggerSettled?.({ trigger: view });
    }
  }

  private verifyTriggerMandate(rec: MarketTriggerRecord, nowMs: number): void {
    if (!rec.mandateToken) {
      throw new Error('Missing owner-approved mandate token for conditional order.');
    }
    const action = rec.mode === 'orderbook_take' ? 'orderbook-taker' : 'orderbook-maker';
    this.mandateGate.verifyMandate({
      mandateToken: rec.mandateToken,
      metabotId: rec.metabotId,
      action,
      assetKey: buildOrderbookMandateAssetKey(rec.pairLabel),
      rail: 'mvc-orderbook-v3',
      nowMs,
    });
  }

  private expireTrigger(rec: MarketTriggerRecord, reason: string): MarketTriggerView {
    if (rec.mandateToken) {
      this.mandateGate.revokeMandate(rec.mandateToken);
    }
    const updated = this.store.update(rec.id, {
      status: 'expired',
      errorMessage: reason.slice(0, 280),
    })!;
    const view = toMarketTriggerView(updated);
    this.emitTriggerUpdated?.(view);
    this.syncWatchers();
    return view;
  }

  private async handleWsPriceTick(tick: OrderbookWsPriceTick): Promise<void> {
    const keyLower = tick.pairKey.toLowerCase();
    let meta = this.pairMetaCache.get(keyLower);
    if (!meta) {
      const rec = this.store.listActive().find((r) => r.pairKey.toLowerCase() === keyLower);
      if (!rec) return;
      meta = { baseDecimals: rec.baseDecimals, quoteDecimals: rec.quoteDecimals };
      this.pairMetaCache.set(keyLower, meta);
    }
    const fmt = (raw?: string) => {
      if (!raw) return undefined;
      const h = formatHumanPriceFromRaw(raw, meta!.baseDecimals, meta!.quoteDecimals);
      return h && h !== '—' ? h : undefined;
    };
    await this.evaluatePriceTick(keyLower, {
      last: fmt(tick.lastPriceRaw),
      bestBid: fmt(tick.bestBidRaw),
      bestAsk: fmt(tick.bestAskRaw),
    });
  }

  private handleWsOrderEvent(ev: OrderbookWsOrderEvent): void {
    const eventName = String(ev.event || '').toLowerCase();
    if (
      eventName === 'filled'
      || eventName === 'partial_fill'
      || eventName === 'trade'
      || eventName === 'order_filled'
      || eventName === 'risk_delisted'
    ) {
      this.emitOrderFilled?.({
        event: ev.event,
        address: ev.address,
        pairKey: ev.pairKey,
        outpoint: ev.outpoint,
        txid: ev.txid,
        ts: ev.ts,
        raw: ev.raw,
      });
    }
  }

  private syncWatchers(): void {
    const active = this.store.listActive();
    const pairKeys = new Set(active.map((r) => r.pairKey.toLowerCase()));

    if (this.wsClient) {
      this.wsClient.setSubscriptions({
        pairs: pairKeys,
        addresses: this.watchedAddresses,
      });
    }

    if (this.enableNetworkWatchers && pairKeys.size > 0 && !this.pollTimer) {
      this.pollTimer = setInterval(() => {
        void this.pollOnce().catch((err) => {
          console.warn('[MarketTrigger] Poll tick failed:', err instanceof Error ? err.message : String(err));
        });
      }, this.pollIntervalMs);
      if (typeof (this.pollTimer as NodeJS.Timeout).unref === 'function') {
        (this.pollTimer as NodeJS.Timeout).unref();
      }
    } else if (pairKeys.size === 0 && this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  dispose(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    this.wsClient?.dispose();
  }
}
