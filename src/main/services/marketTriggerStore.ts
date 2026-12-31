/**
 * SQLite persistence for MVC Orderbook V3 price alerts and single-shot
 * conditional orders (`market_price_triggers`).
 */

import type { SqliteDatabase } from '../sqliteTypes';

export type MarketTriggerMode = 'alert' | 'orderbook_take' | 'orderbook_place';
export type MarketTriggerMetric = 'last' | 'best_bid' | 'best_ask';
export type MarketTriggerDirection = 'lte' | 'gte';
export type MarketTriggerStatus =
  | 'active'
  | 'paused'
  | 'triggered'
  | 'executed'
  | 'failed'
  | 'expired'
  | 'cancelled';

export interface MarketTriggerRecord {
  id: string;
  metabotId: number;
  sessionId: string;
  pairKey: string;
  pairLabel: string;
  baseSymbol: string;
  quoteSymbol: string;
  baseDecimals: number;
  quoteDecimals: number;
  mode: MarketTriggerMode;
  side: 'buy' | 'sell' | null;
  metric: MarketTriggerMetric;
  direction: MarketTriggerDirection;
  targetPrice: string;
  amount: string | null;
  limitPrice: string | null;
  maxSlippageBps: number;
  maxSpendRaw: string | null;
  mandateToken: string | null;
  status: MarketTriggerStatus;
  expiresAt: number;
  createdAt: number;
  updatedAt: number;
  triggeredAt: number | null;
  lastObservedPrice: string | null;
  resultTxids: string[];
  errorMessage: string | null;
  note: string | null;
}

export function ensureMarketTriggerSchema(db: SqliteDatabase): void {
  db.run(`
    CREATE TABLE IF NOT EXISTS market_price_triggers (
      id TEXT PRIMARY KEY,
      metabot_id INTEGER NOT NULL,
      session_id TEXT NOT NULL,
      pair_key TEXT NOT NULL,
      pair_label TEXT NOT NULL,
      base_symbol TEXT NOT NULL,
      quote_symbol TEXT NOT NULL,
      base_decimals INTEGER NOT NULL DEFAULT 8,
      quote_decimals INTEGER NOT NULL DEFAULT 8,
      mode TEXT NOT NULL,
      side TEXT,
      metric TEXT NOT NULL DEFAULT 'last',
      direction TEXT NOT NULL,
      target_price TEXT NOT NULL,
      amount TEXT,
      limit_price TEXT,
      max_slippage_bps INTEGER NOT NULL DEFAULT 300,
      max_spend_raw TEXT,
      mandate_token TEXT,
      status TEXT NOT NULL DEFAULT 'active',
      expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      triggered_at INTEGER,
      last_observed_price TEXT,
      result_txids_json TEXT,
      error_message TEXT,
      note TEXT
    );
  `);
  db.run('CREATE INDEX IF NOT EXISTS idx_market_price_triggers_status ON market_price_triggers(status, pair_key);');
  db.run('CREATE INDEX IF NOT EXISTS idx_market_price_triggers_metabot ON market_price_triggers(metabot_id, created_at DESC);');
}

function queryRows(db: SqliteDatabase, sql: string, params: unknown[] = []): Array<Record<string, unknown>> {
  const result = db.exec(sql, params)[0];
  if (!result) return [];
  return result.values.map((values) =>
    Object.fromEntries(result.columns.map((column, index) => [column, values[index]])),
  );
}

function parseTxids(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string' && Boolean(x.trim())) : [];
  } catch {
    return [];
  }
}

function rowToRecord(row: Record<string, unknown>): MarketTriggerRecord {
  const sideRaw = String(row.side ?? '').trim().toLowerCase();
  return {
    id: String(row.id ?? ''),
    metabotId: Number(row.metabot_id ?? 0),
    sessionId: String(row.session_id ?? ''),
    pairKey: String(row.pair_key ?? ''),
    pairLabel: String(row.pair_label ?? ''),
    baseSymbol: String(row.base_symbol ?? ''),
    quoteSymbol: String(row.quote_symbol ?? ''),
    baseDecimals: Number(row.base_decimals ?? 8),
    quoteDecimals: Number(row.quote_decimals ?? 8),
    mode: (row.mode === 'orderbook_take' || row.mode === 'orderbook_place' ? row.mode : 'alert') as MarketTriggerMode,
    side: sideRaw === 'buy' || sideRaw === 'sell' ? sideRaw : null,
    metric: (row.metric === 'best_bid' || row.metric === 'best_ask' ? row.metric : 'last') as MarketTriggerMetric,
    direction: (row.direction === 'gte' ? 'gte' : 'lte') as MarketTriggerDirection,
    targetPrice: String(row.target_price ?? ''),
    amount: row.amount == null ? null : String(row.amount),
    limitPrice: row.limit_price == null ? null : String(row.limit_price),
    maxSlippageBps: Number(row.max_slippage_bps ?? 300),
    maxSpendRaw: row.max_spend_raw == null ? null : String(row.max_spend_raw),
    mandateToken: row.mandate_token == null ? null : String(row.mandate_token),
    status: String(row.status ?? 'active') as MarketTriggerStatus,
    expiresAt: Number(row.expires_at ?? 0),
    createdAt: Number(row.created_at ?? 0),
    updatedAt: Number(row.updated_at ?? 0),
    triggeredAt: row.triggered_at == null ? null : Number(row.triggered_at),
    lastObservedPrice: row.last_observed_price == null ? null : String(row.last_observed_price),
    resultTxids: parseTxids(row.result_txids_json),
    errorMessage: row.error_message == null ? null : String(row.error_message),
    note: row.note == null ? null : String(row.note),
  };
}

export class MarketTriggerStore {
  constructor(
    private readonly db: SqliteDatabase,
    private readonly saveDb: () => void = () => {},
  ) {
    ensureMarketTriggerSchema(db);
    this.saveDb();
  }

  insert(record: MarketTriggerRecord): void {
    this.db.run(
      `INSERT INTO market_price_triggers (
        id, metabot_id, session_id, pair_key, pair_label, base_symbol, quote_symbol,
        base_decimals, quote_decimals, mode, side, metric, direction, target_price,
        amount, limit_price, max_slippage_bps, max_spend_raw, mandate_token,
        status, expires_at, created_at, updated_at, triggered_at,
        last_observed_price, result_txids_json, error_message, note
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        record.id,
        record.metabotId,
        record.sessionId,
        record.pairKey,
        record.pairLabel,
        record.baseSymbol,
        record.quoteSymbol,
        record.baseDecimals,
        record.quoteDecimals,
        record.mode,
        record.side,
        record.metric,
        record.direction,
        record.targetPrice,
        record.amount,
        record.limitPrice,
        record.maxSlippageBps,
        record.maxSpendRaw,
        record.mandateToken,
        record.status,
        record.expiresAt,
        record.createdAt,
        record.updatedAt,
        record.triggeredAt,
        record.lastObservedPrice,
        JSON.stringify(record.resultTxids),
        record.errorMessage,
        record.note,
      ],
    );
    this.saveDb();
  }

  get(id: string): MarketTriggerRecord | null {
    const row = queryRows(this.db, 'SELECT * FROM market_price_triggers WHERE id = ? LIMIT 1', [id])[0];
    return row ? rowToRecord(row) : null;
  }

  listByMetabot(metabotId: number, options?: { status?: MarketTriggerStatus | 'all'; limit?: number }): MarketTriggerRecord[] {
    const limit = Math.max(1, Math.min(100, Math.floor(options?.limit ?? 30)));
    if (options?.status && options.status !== 'all') {
      return queryRows(
        this.db,
        'SELECT * FROM market_price_triggers WHERE metabot_id = ? AND status = ? ORDER BY created_at DESC LIMIT ?',
        [metabotId, options.status, limit],
      ).map(rowToRecord);
    }
    return queryRows(
      this.db,
      'SELECT * FROM market_price_triggers WHERE metabot_id = ? ORDER BY created_at DESC LIMIT ?',
      [metabotId, limit],
    ).map(rowToRecord);
  }

  listActive(): MarketTriggerRecord[] {
    return queryRows(
      this.db,
      "SELECT * FROM market_price_triggers WHERE status = 'active' ORDER BY created_at ASC",
    ).map(rowToRecord);
  }

  listByStatus(status: MarketTriggerStatus): MarketTriggerRecord[] {
    return queryRows(
      this.db,
      'SELECT * FROM market_price_triggers WHERE status = ? ORDER BY created_at ASC',
      [status],
    ).map(rowToRecord);
  }

  /**
   * Atomically claim an active trigger for single-shot execution.
   * Returns true ONLY for the single caller that transitions `active -> triggered`,
   * preventing duplicate WS/poll ticks from double-executing.
   */
  claimForExecution(id: string, observedPrice: string, nowMs = Date.now()): boolean {
    const current = this.get(id);
    if (!current || current.status !== 'active') return false;
    this.db.run(
      `UPDATE market_price_triggers
       SET status = 'triggered', triggered_at = ?, last_observed_price = ?, updated_at = ?
       WHERE id = ? AND status = 'active'`,
      [nowMs, observedPrice, nowMs, id],
    );
    const after = this.get(id);
    if (after && after.status === 'triggered' && after.triggeredAt === nowMs) {
      this.saveDb();
      return true;
    }
    return false;
  }

  update(
    id: string,
    patch: Partial<
      Pick<
        MarketTriggerRecord,
        'status' | 'triggeredAt' | 'lastObservedPrice' | 'resultTxids' | 'errorMessage' | 'note' | 'updatedAt'
      >
    >,
  ): MarketTriggerRecord | null {
    const current = this.get(id);
    if (!current) return null;
    const next: MarketTriggerRecord = {
      ...current,
      ...patch,
      updatedAt: patch.updatedAt ?? Date.now(),
    };
    this.db.run(
      `UPDATE market_price_triggers
       SET status = ?, triggered_at = ?, last_observed_price = ?,
           result_txids_json = ?, error_message = ?, note = ?, updated_at = ?
       WHERE id = ?`,
      [
        next.status,
        next.triggeredAt,
        next.lastObservedPrice,
        JSON.stringify(next.resultTxids),
        next.errorMessage,
        next.note,
        next.updatedAt,
        id,
      ],
    );
    this.saveDb();
    return next;
  }
}
