/**
 * Single-tap Mandate Confirmation Gate for FT Broker multi-step operations.
 *
 * Implements Contract C4.1 (`POST /api/idbots/commerce/ft-mandate-confirm`):
 * - Short-lived (default 5-minute TTL) in-memory mandateToken bound to a
 *   specific { metabotId, action, assetKey, rail, maxSpendAmount, lotCount }.
 * - Strict BigInt ceiling accounting so sweeping 5 lots or splitting/listing 10
 *   lots only prompts the owner once while blocking overspend, cross-asset
 *   privilege escalation, cross-bot reuse, and expired mandates.
 * - Defaults strictly to DENY on prompt timeout, user cancel, or missing UI.
 */

import crypto from 'crypto';

export type FtMandateAction =
  | 'buy-sweep'
  | 'list-lots'
  | 'cancel'
  | 'orderbook-maker'
  | 'orderbook-taker';
export type FtCommerceOrderRail = 'btc-psbt' | 'mvc-tokensell' | 'me-escrow';
export type FtMandateRail = FtCommerceOrderRail | 'mvc-orderbook-v3';

export interface FtMandateDraft {
  metabotId: number;
  action: FtMandateAction;
  assetKey: string;
  symbol: string;
  decimals?: number;
  rail: FtMandateRail;
  totalTokenDisplay: string;
  lotCount: number;
  maxSpendDisplay: string;
  /**
   * Exact non-negative integer string in the rail's settlement unit:
   * - `btc-psbt` / `mvc-tokensell` (`buy-sweep`): satoshis
   * - `mvc-orderbook-v3` (`orderbook-maker` / `orderbook-taker`): max non-self SPACE outflow in satoshis
   * - `me-escrow` (`buy-sweep`): milli-ME
   * - `list-lots` / `cancel`: base token units being listed/canceled (or `'0'`)
   */
  maxSpendAmount: string;
  estimatedGasDisplay: string;
  caVerified?: boolean;
  sessionId?: string;
  /** Requested mandate TTL in milliseconds (used by `mvc-orderbook-v3`, capped at 24h). */
  ttlMs?: number;
  /** Human-readable market pair label (for `mvc-orderbook-v3` it is derived host-side from `assetKey`). */
  pairDisplay?: string;
  /** Human-readable strategy/action summary (for `mvc-orderbook-v3` it is derived host-side from `action`). */
  strategySummary?: string;
  /** Derived host-side invariant: true only for `orderbook-taker` (never trusted from raw client). */
  allowExternalP2pkh?: boolean;
}

export interface FtMandatePromptEvent {
  requestId: string;
  draft: FtMandateDraft;
  expiresAt: number;
  timeoutMs: number;
}

export interface FtMandateRecord {
  mandateToken: string;
  metabotId: number;
  action: FtMandateAction;
  assetKey: string;
  symbol: string;
  rail: FtMandateRail;
  maxSpendAmount: bigint;
  spentAmount: bigint;
  maxLots: number;
  usedLots: number;
  allowExternalP2pkh: boolean;
  pairDisplay?: string;
  strategySummary?: string;
  createdAt: number;
  expiresAt: number;
  revoked: boolean;
}

export type PersistedFtMandateRecord = Omit<FtMandateRecord, 'maxSpendAmount' | 'spentAmount'> & {
  maxSpendAmount: string;
  spentAmount: string;
};

export interface FtMandatePersistenceSnapshot {
  version: 1;
  records: PersistedFtMandateRecord[];
}

export interface FtMandatePersistence {
  load(): unknown;
  save(snapshot: FtMandatePersistenceSnapshot): void;
}

export interface ConsumeOrderbookSignMandateParams {
  mandateToken: string;
  metabotId: number;
  nonSelfOutflowSats: string | number | bigint;
  txCount: number;
  hasExternalP2pkh: boolean;
  assetKey?: string;
  nowMs?: number;
}

export interface FtMandateConfirmResult {
  confirmed: boolean;
  mandateToken?: string;
  expiresAt?: number;
  reason?: string;
}

export interface ConsumeFtMandateParams {
  mandateToken: string;
  metabotId: number;
  action: FtMandateAction | FtMandateAction[];
  assetKey: string;
  rail?: FtMandateRail;
  spendAmount?: string | number | bigint;
  lots?: number;
  nowMs?: number;
}

export interface ConsumeFtMandateResult {
  mandateToken: string;
  remainingSpendAmount: string;
  remainingLots: number;
  expiresAt: number;
}

export type FtMandatePromptHandler = (
  prompt: FtMandatePromptEvent,
) => Promise<{ approved: boolean; reason?: string }> | void;

export const DEFAULT_FT_MANDATE_TTL_MS = 5 * 60 * 1000;
export const DEFAULT_FT_PROMPT_TIMEOUT_MS = 120 * 1000;
export const DEFAULT_ORDERBOOK_MANDATE_TTL_MS = 24 * 60 * 60 * 1000;
export const MIN_ORDERBOOK_MANDATE_TTL_MS = 60 * 1000;
export const MAX_ORDERBOOK_MANDATE_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_ORDERBOOK_MANDATE_LOTS = 10_000;

const VALID_ACTIONS = new Set<FtMandateAction>([
  'buy-sweep',
  'list-lots',
  'cancel',
  'orderbook-maker',
  'orderbook-taker',
]);
const VALID_RAILS = new Set<FtMandateRail>([
  'btc-psbt',
  'mvc-tokensell',
  'me-escrow',
  'mvc-orderbook-v3',
]);
const ORDERBOOK_ACTIONS = new Set<FtMandateAction>(['orderbook-maker', 'orderbook-taker']);
const ORDERBOOK_PAIR_KEY_PATTERN = /^[a-z0-9][a-z0-9_/-]{0,79}$/;

export class FtMandateError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'FtMandateError';
    this.code = code;
  }
}

export function normalizeFtAssetKey(assetKey: unknown): string {
  const raw = typeof assetKey === 'string' ? assetKey.trim().toLowerCase() : '';
  if (!raw) {
    throw new FtMandateError('INVALID_ASSET_KEY', 'assetKey is required');
  }
  if (raw.startsWith('mrc20:')) {
    const mrc20Id = raw.slice('mrc20:'.length).trim();
    if (!mrc20Id || /\s/.test(mrc20Id)) {
      throw new FtMandateError('INVALID_ASSET_KEY', `Invalid MRC-20 assetKey: ${raw}`);
    }
    return `mrc20:${mrc20Id}`;
  }
  if (raw.startsWith('mvc-ft:')) {
    const rest = raw.slice('mvc-ft:'.length);
    const parts = rest.split(':');
    if (parts.length !== 2 || !parts[0]?.trim() || !parts[1]?.trim() || /\s/.test(rest)) {
      throw new FtMandateError(
        'INVALID_ASSET_KEY',
        `Invalid MVC FT assetKey (expected mvc-ft:<codehash>:<genesis>): ${raw}`,
      );
    }
    return `mvc-ft:${parts[0].trim()}:${parts[1].trim()}`;
  }
  if (raw.startsWith('mvc-orderbook:')) {
    const pairKey = raw.slice('mvc-orderbook:'.length).trim();
    if (!ORDERBOOK_PAIR_KEY_PATTERN.test(pairKey)) {
      throw new FtMandateError(
        'INVALID_ASSET_KEY',
        `Invalid MVC Orderbook V3 assetKey (expected mvc-orderbook:<pairKey>): ${raw}`,
      );
    }
    return `mvc-orderbook:${pairKey}`;
  }
  throw new FtMandateError(
    'INVALID_ASSET_KEY',
    `Unsupported assetKey prefix (expected mrc20:, mvc-ft:, or mvc-orderbook:): ${raw}`,
  );
}

function parseNonNegativeBigInt(value: unknown, fieldName: string): bigint {
  if (typeof value === 'bigint') {
    if (value < 0n) {
      throw new FtMandateError('INVALID_AMOUNT', `${fieldName} must be non-negative`);
    }
    return value;
  }
  const text = String(value ?? '0').trim();
  if (!/^\d+$/.test(text)) {
    throw new FtMandateError('INVALID_AMOUNT', `${fieldName} must be a non-negative integer string`);
  }
  return BigInt(text);
}

function formatSatsAmount(sats: bigint, unit: 'SPACE' | 'BTC'): string {
  const whole = sats / 100_000_000n;
  const frac = (sats % 100_000_000n).toString().padStart(8, '0').replace(/0+$/, '');
  return `${frac ? `${whole}.${frac}` : whole.toString()} ${unit} (${sats.toString()} sats)`;
}

function formatMeMilliAmount(milli: bigint): string {
  const whole = milli / 1000n;
  const frac = (milli % 1000n).toString().padStart(3, '0').replace(/0+$/, '');
  return `${frac ? `${whole}.${frac}` : whole.toString()} ME (${milli.toString()} milli-ME)`;
}

export function validateFtMandateDraft(raw: Partial<FtMandateDraft> | null | undefined): FtMandateDraft {
  if (!raw || typeof raw !== 'object') {
    throw new FtMandateError('INVALID_DRAFT', 'Mandate draft must be an object');
  }
  const metabotId = Number(raw.metabotId);
  if (!Number.isInteger(metabotId) || metabotId <= 0) {
    throw new FtMandateError('INVALID_DRAFT', 'metabotId must be a positive integer');
  }
  const action = String(raw.action ?? '').trim() as FtMandateAction;
  if (!VALID_ACTIONS.has(action)) {
    throw new FtMandateError('INVALID_DRAFT', `Invalid mandate action: ${String(raw.action)}`);
  }
  const rail = String(raw.rail ?? '').trim() as FtMandateRail;
  if (!VALID_RAILS.has(rail)) {
    throw new FtMandateError('INVALID_DRAFT', `Invalid mandate rail: ${String(raw.rail)}`);
  }
  const isOrderbookRail = rail === 'mvc-orderbook-v3';
  const isOrderbookAction = ORDERBOOK_ACTIONS.has(action);
  if (isOrderbookRail !== isOrderbookAction) {
    throw new FtMandateError(
      'INVALID_DRAFT',
      'rail "mvc-orderbook-v3" must be paired exclusively with action "orderbook-maker" or "orderbook-taker"',
    );
  }
  const assetKey = normalizeFtAssetKey(raw.assetKey);
  if (isOrderbookRail && !assetKey.startsWith('mvc-orderbook:')) {
    throw new FtMandateError(
      'INVALID_DRAFT',
      'rail "mvc-orderbook-v3" requires an mvc-orderbook:<pairKey> assetKey',
    );
  }
  if (!isOrderbookRail && assetKey.startsWith('mvc-orderbook:')) {
    throw new FtMandateError(
      'INVALID_DRAFT',
      `assetKey "${assetKey}" is only valid for rail "mvc-orderbook-v3"`,
    );
  }

  const symbol =
    String(raw.symbol ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 24) || 'TOKEN';
  const lotCount = Number(raw.lotCount);
  const maxAllowedLots = isOrderbookRail ? MAX_ORDERBOOK_MANDATE_LOTS : 100;
  if (!Number.isInteger(lotCount) || lotCount <= 0 || lotCount > maxAllowedLots) {
    throw new FtMandateError(
      'INVALID_DRAFT',
      `lotCount must be an integer between 1 and ${maxAllowedLots}`,
    );
  }
  const maxSpendBigInt = parseNonNegativeBigInt(raw.maxSpendAmount ?? '0', 'maxSpendAmount');
  if ((action === 'buy-sweep' || action === 'orderbook-taker') && maxSpendBigInt <= 0n) {
    throw new FtMandateError('INVALID_DRAFT', `maxSpendAmount must be > 0 for ${action}`);
  }

  let resolvedTtlMs: number | undefined;
  if (isOrderbookRail) {
    if (raw.ttlMs === undefined || raw.ttlMs === null) {
      resolvedTtlMs = DEFAULT_ORDERBOOK_MANDATE_TTL_MS;
    } else {
      const requestedTtl = Number(raw.ttlMs);
      if (
        !Number.isInteger(requestedTtl) ||
        requestedTtl < MIN_ORDERBOOK_MANDATE_TTL_MS ||
        requestedTtl > MAX_ORDERBOOK_MANDATE_TTL_MS
      ) {
        throw new FtMandateError(
          'INVALID_DRAFT',
          `ttlMs for mvc-orderbook-v3 must be an integer between ${MIN_ORDERBOOK_MANDATE_TTL_MS} and ${MAX_ORDERBOOK_MANDATE_TTL_MS}`,
        );
      }
      resolvedTtlMs = requestedTtl;
    }
  }

  // The owner's click on the confirmation modal is the security boundary for a
  // signing mandate, so every owner-visible field describing the mandate scope
  // is derived host-side from the enforced draft fields (assetKey, action,
  // rail, lotCount, maxSpendAmount, ttlMs). Client-supplied display hints are
  // never trusted: an agent could otherwise show a tiny ceiling, a different
  // asset/symbol, or a green "Verified" badge while requesting a much broader
  // mandate.
  const orderbookPairKey = isOrderbookRail ? assetKey.slice('mvc-orderbook:'.length) : '';
  const pairDisplay = isOrderbookRail
    ? (orderbookPairKey === 'all'
      ? 'All Orderbook V3 pairs'
      : orderbookPairKey.replace(/_/g, '/').toUpperCase())
    : (typeof raw.pairDisplay === 'string'
      ? raw.pairDisplay.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 120)
      : '');
  const strategySummary = isOrderbookRail
    ? (action === 'orderbook-maker'
      ? 'Orderbook V3 maker orders (place / cancel contracts)'
      : 'Orderbook V3 taker trades (settle against resting orders)')
    : (typeof raw.strategySummary === 'string'
      ? raw.strategySummary.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 200)
      : '');
  const resolvedSymbol = isOrderbookRail ? pairDisplay : symbol;
  const derivedMaxSpendDisplay = (() => {
    if (isOrderbookRail) return formatSatsAmount(maxSpendBigInt, 'SPACE');
    if (action === 'buy-sweep') {
      if (rail === 'btc-psbt') return formatSatsAmount(maxSpendBigInt, 'BTC');
      if (rail === 'mvc-tokensell') return formatSatsAmount(maxSpendBigInt, 'SPACE');
      if (rail === 'me-escrow') return formatMeMilliAmount(maxSpendBigInt);
    }
    return `${maxSpendBigInt.toString()} ${symbol} base units`;
  })();

  return {
    metabotId,
    action,
    assetKey,
    symbol: resolvedSymbol,
    ...(raw.decimals !== undefined && Number.isInteger(Number(raw.decimals))
      ? { decimals: Number(raw.decimals) }
      : {}),
    rail,
    totalTokenDisplay: isOrderbookRail ? `${lotCount} tx(s)` : `${lotCount} lot(s)`,
    lotCount,
    maxSpendDisplay: derivedMaxSpendDisplay,
    maxSpendAmount: maxSpendBigInt.toString(),
    // The fee estimate is informational but still spoofable, so the gate does
    // not relay agent-provided fee text to the owner confirmation modal.
    estimatedGasDisplay: '-',
    // Never trust the requester's "verified" claim; the modal always shows the
    // asset-ID badge derived from assetKey instead.
    caVerified: false,
    ...(typeof raw.sessionId === 'string' && raw.sessionId.trim()
      ? { sessionId: raw.sessionId.trim() }
      : {}),
    ...(resolvedTtlMs !== undefined ? { ttlMs: resolvedTtlMs } : {}),
    ...(pairDisplay ? { pairDisplay } : {}),
    ...(strategySummary ? { strategySummary } : {}),
    ...(isOrderbookRail ? { allowExternalP2pkh: action === 'orderbook-taker' } : {}),
  };
}

const PERSISTED_ORDERBOOK_KEYS = new Set([
  'mandateToken',
  'metabotId',
  'action',
  'assetKey',
  'symbol',
  'rail',
  'maxSpendAmount',
  'spentAmount',
  'maxLots',
  'usedLots',
  'allowExternalP2pkh',
  'pairDisplay',
  'strategySummary',
  'createdAt',
  'expiresAt',
  'revoked',
]);

function parsePersistedAmount(value: unknown, fieldName: string): bigint {
  if (typeof value !== 'string' || !/^(0|[1-9]\d*)$/.test(value)) {
    throw new FtMandateError('INVALID_PERSISTED_MANDATE', `${fieldName} must be a canonical integer string`);
  }
  return BigInt(value);
}

function parsePersistedOrderbookMandate(raw: unknown, nowMs: number): FtMandateRecord | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new FtMandateError('INVALID_PERSISTED_MANDATE', 'Persisted mandate must be an object');
  }
  const value = raw as Record<string, unknown>;
  if (
    Object.keys(value).some(key => !PERSISTED_ORDERBOOK_KEYS.has(key))
    || [...PERSISTED_ORDERBOOK_KEYS].some(key => !Object.prototype.hasOwnProperty.call(value, key))
  ) {
    throw new FtMandateError('INVALID_PERSISTED_MANDATE', 'Persisted mandate has an invalid shape');
  }
  if (value.revoked === true) return null;
  if (value.revoked !== false) {
    throw new FtMandateError('INVALID_PERSISTED_MANDATE', 'Persisted mandate revocation state is invalid');
  }
  if (typeof value.mandateToken !== 'string' || !/^ftm_[0-9a-f]{36}$/.test(value.mandateToken)) {
    throw new FtMandateError('INVALID_PERSISTED_MANDATE', 'Persisted mandate token is invalid');
  }
  if (
    !Number.isSafeInteger(value.createdAt)
    || !Number.isSafeInteger(value.expiresAt)
    || (value.createdAt as number) < 0
    || (value.createdAt as number) > nowMs
    || (value.expiresAt as number) <= (value.createdAt as number)
  ) {
    throw new FtMandateError('INVALID_PERSISTED_MANDATE', 'Persisted mandate timestamps are invalid');
  }
  const createdAt = value.createdAt as number;
  const expiresAt = value.expiresAt as number;
  const ttlMs = expiresAt - createdAt;
  if (ttlMs < MIN_ORDERBOOK_MANDATE_TTL_MS || ttlMs > MAX_ORDERBOOK_MANDATE_TTL_MS) {
    throw new FtMandateError('INVALID_PERSISTED_MANDATE', 'Persisted mandate TTL is outside Orderbook bounds');
  }
  if (nowMs >= expiresAt) return null;

  const maxSpendAmount = parsePersistedAmount(value.maxSpendAmount, 'maxSpendAmount');
  const spentAmount = parsePersistedAmount(value.spentAmount, 'spentAmount');
  if (spentAmount > maxSpendAmount) {
    throw new FtMandateError('INVALID_PERSISTED_MANDATE', 'Persisted spent amount exceeds its ceiling');
  }
  if (!Number.isInteger(value.usedLots) || (value.usedLots as number) < 0) {
    throw new FtMandateError('INVALID_PERSISTED_MANDATE', 'Persisted used lot count is invalid');
  }

  const draft = validateFtMandateDraft({
    metabotId: value.metabotId as number,
    action: value.action as FtMandateAction,
    assetKey: value.assetKey as string,
    symbol: value.symbol as string,
    rail: value.rail as FtMandateRail,
    lotCount: value.maxLots as number,
    maxSpendAmount: value.maxSpendAmount as string,
    ttlMs,
  });
  if (
    draft.rail !== 'mvc-orderbook-v3'
    || value.assetKey !== draft.assetKey
    || value.symbol !== draft.symbol
    || value.pairDisplay !== draft.pairDisplay
    || value.strategySummary !== draft.strategySummary
    || value.allowExternalP2pkh !== (draft.action === 'orderbook-taker')
    || !Number.isInteger(value.usedLots)
    || (value.usedLots as number) > draft.lotCount
  ) {
    throw new FtMandateError('INVALID_PERSISTED_MANDATE', 'Persisted mandate scope is inconsistent');
  }

  return {
    mandateToken: value.mandateToken,
    metabotId: draft.metabotId,
    action: draft.action,
    assetKey: draft.assetKey,
    symbol: draft.symbol,
    rail: draft.rail,
    maxSpendAmount,
    spentAmount,
    maxLots: draft.lotCount,
    usedLots: value.usedLots as number,
    allowExternalP2pkh: draft.action === 'orderbook-taker',
    pairDisplay: draft.pairDisplay,
    strategySummary: draft.strategySummary,
    createdAt,
    expiresAt,
    revoked: false,
  };
}

interface PendingPromptState {
  event: FtMandatePromptEvent;
  resolve: (decision: { approved: boolean; reason?: string }) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class FtMandateGate {
  private readonly mandates = new Map<string, FtMandateRecord>();
  private readonly pendingPrompts = new Map<string, PendingPromptState>();
  private promptEmitter: ((event: FtMandatePromptEvent) => boolean | Promise<boolean>) | null = null;
  private directApprover:
    | ((event: FtMandatePromptEvent) => Promise<{ approved: boolean; reason?: string }>)
    | null = null;
  private persistence: FtMandatePersistence | null = null;

  /**
   * Restore only valid, live Orderbook mandates. Invalid persistence input is
   * ignored fail-closed so a damaged file cannot prevent host startup.
   */
  configurePersistence(persistence: FtMandatePersistence | null, nowMs = Date.now()): void {
    for (const [token, record] of this.mandates.entries()) {
      if (record.rail === 'mvc-orderbook-v3') this.mandates.delete(token);
    }
    this.persistence = persistence;
    if (!persistence) return;

    let snapshot: unknown;
    try {
      snapshot = persistence.load();
    } catch {
      return;
    }
    if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return;
    const candidate = snapshot as Record<string, unknown>;
    if (
      candidate.version !== 1
      || !Array.isArray(candidate.records)
      || Object.keys(candidate).some(key => key !== 'version' && key !== 'records')
    ) {
      return;
    }

    const restoredTokens = new Set<string>();
    for (const raw of candidate.records) {
      try {
        const record = parsePersistedOrderbookMandate(raw, nowMs);
        if (!record || restoredTokens.has(record.mandateToken) || this.mandates.has(record.mandateToken)) {
          continue;
        }
        restoredTokens.add(record.mandateToken);
        this.mandates.set(record.mandateToken, record);
      } catch {
        // Each malformed or overscoped record is denied without affecting startup.
      }
    }
  }

  private persistOrderbookMandates(): void {
    if (!this.persistence) return;
    const records: PersistedFtMandateRecord[] = [];
    for (const record of this.mandates.values()) {
      if (record.rail !== 'mvc-orderbook-v3' || record.revoked) continue;
      records.push({
        ...record,
        maxSpendAmount: record.maxSpendAmount.toString(),
        spentAmount: record.spentAmount.toString(),
      });
    }
    this.persistence.save({ version: 1, records });
  }

  /**
   * Wire a UI broadcast emitter (e.g. BrowserWindow `ftTrade:mandatePrompt`).
   * The emitter returns `true` if at least one active renderer window received
   * the prompt; if `false`, confirmation immediately denies by default.
   */
  setPromptEmitter(
    emitter: ((event: FtMandatePromptEvent) => boolean | Promise<boolean>) | null,
  ): void {
    this.promptEmitter = emitter;
  }

  /**
   * Optional direct approver hook (primarily for deterministic integration tests).
   */
  setDirectApprover(
    approver: ((event: FtMandatePromptEvent) => Promise<{ approved: boolean; reason?: string }>) | null,
  ): void {
    this.directApprover = approver;
  }

  /**
   * Return all live, unexpired pending owner prompts so a reconnecting
   * desktop or mobile client can restore any mandate dialog it missed.
   */
  listPendingPrompts(nowMs = Date.now()): FtMandatePromptEvent[] {
    const active: FtMandatePromptEvent[] = [];
    for (const [requestId, pending] of this.pendingPrompts.entries()) {
      if (nowMs >= pending.event.expiresAt) {
        clearTimeout(pending.timer);
        this.pendingPrompts.delete(requestId);
        pending.resolve({ approved: false, reason: 'timeout_denied' });
        continue;
      }
      active.push(pending.event);
    }
    return active;
  }

  /**
   * Check whether `metabotId` holds an active, unrevoked, unexpired mandate on
   * one of `rails` (either matching an explicit `mandateToken` or any live
   * owner-approved mandate on that rail for session-scoped RPC calls).
   */
  hasActiveMandateForRail(params: {
    metabotId: number;
    rails: readonly FtMandateRail[];
    mandateToken?: string;
    nowMs?: number;
  }): boolean {
    const now = params.nowMs ?? Date.now();
    this.pruneExpired(now);
    const metabotId = Number(params.metabotId);
    const railSet = new Set(params.rails);
    const explicit = String(params.mandateToken ?? '').trim();
    if (explicit) {
      const record = this.mandates.get(explicit);
      return Boolean(
        record
        && !record.revoked
        && now < record.expiresAt
        && record.usedLots < record.maxLots
        && record.metabotId === metabotId
        && railSet.has(record.rail),
      );
    }
    for (const record of this.mandates.values()) {
      if (
        !record.revoked
        && now < record.expiresAt
        && record.usedLots < record.maxLots
        && record.metabotId === metabotId
        && railSet.has(record.rail)
      ) {
        return true;
      }
    }
    return false;
  }

  /**
   * Atomically verify and consume an explicit owner-approved mandate for
   * session-scoped BTC PSBT signing or external MRC-20 transfers.
   * Rejects missing tokens, exhausted lot budgets, wrong action/rail/asset,
   * and spend amounts exceeding the approved ceiling.
   */
  consumeSessionRailMandate(params: {
    mandateToken: string;
    metabotId: number;
    rails: readonly FtMandateRail[];
    actions: readonly FtMandateAction[];
    assetKey?: string;
    spendAmount?: bigint | string | number;
    lots?: number;
    nowMs?: number;
  }): ConsumeFtMandateResult {
    const token = String(params.mandateToken ?? '').trim();
    if (!token) {
      throw new FtMandateError('MANDATE_REQUIRED', 'mandateToken is required');
    }
    const record = this.mandates.get(token);
    if (!record) {
      throw new FtMandateError('MANDATE_NOT_FOUND', 'Unknown or expired mandateToken');
    }
    if (record.revoked) {
      throw new FtMandateError('MANDATE_REVOKED', 'mandateToken has been revoked');
    }
    const now = params.nowMs ?? Date.now();
    if (now >= record.expiresAt) {
      this.mandates.delete(token);
      if (record.rail === 'mvc-orderbook-v3') this.persistOrderbookMandates();
      throw new FtMandateError('MANDATE_EXPIRED', 'mandateToken has expired');
    }
    if (record.metabotId !== Number(params.metabotId)) {
      throw new FtMandateError(
        'MANDATE_METABOT_MISMATCH',
        `mandateToken belongs to metabotId ${record.metabotId}, not ${params.metabotId}`,
      );
    }
    if (!params.rails.includes(record.rail)) {
      throw new FtMandateError(
        'MANDATE_RAIL_MISMATCH',
        `mandateToken rail '${record.rail}' cannot authorize [${params.rails.join(', ')}]`,
      );
    }
    if (!params.actions.includes(record.action)) {
      throw new FtMandateError(
        'MANDATE_ACTION_MISMATCH',
        `mandateToken action '${record.action}' cannot authorize [${params.actions.join(', ')}]`,
      );
    }
    if (params.assetKey !== undefined && params.assetKey.trim() !== '') {
      const requestedAssetKey = normalizeFtAssetKey(params.assetKey);
      if (record.assetKey !== requestedAssetKey) {
        throw new FtMandateError(
          'MANDATE_ASSET_MISMATCH',
          `mandateToken asset '${record.assetKey}' cannot authorize '${requestedAssetKey}'`,
        );
      }
    }
    const spend = parseNonNegativeBigInt(params.spendAmount ?? 0n, 'spendAmount');
    const lots = params.lots === undefined ? 1 : Number(params.lots);
    if (!Number.isInteger(lots) || lots <= 0) {
      throw new FtMandateError('INVALID_LOTS', 'lots must be a positive integer');
    }
    if (record.usedLots + lots > record.maxLots) {
      throw new FtMandateError(
        'MANDATE_LOT_LIMIT_EXCEEDED',
        `Mandate lot limit exceeded (${record.usedLots + lots} > ${record.maxLots})`,
      );
    }
    if (record.spentAmount + spend > record.maxSpendAmount) {
      throw new FtMandateError(
        'MANDATE_BUDGET_EXCEEDED',
        `Mandate spend ceiling exceeded (${(record.spentAmount + spend).toString()} > ${record.maxSpendAmount.toString()})`,
      );
    }

    const previousSpentAmount = record.spentAmount;
    const previousUsedLots = record.usedLots;
    record.spentAmount += spend;
    record.usedLots += lots;
    if (record.rail === 'mvc-orderbook-v3') {
      try {
        this.persistOrderbookMandates();
      } catch (error) {
        record.spentAmount = previousSpentAmount;
        record.usedLots = previousUsedLots;
        throw error;
      }
    }

    return {
      mandateToken: record.mandateToken,
      remainingSpendAmount: (record.maxSpendAmount - record.spentAmount).toString(),
      remainingLots: record.maxLots - record.usedLots,
      expiresAt: record.expiresAt,
    };
  }

  /**
   * Resolve a pending UI prompt from `registerIpcHandler('ftTrade:mandateRespond')`.
   */
  resolvePrompt(requestId: string, approved: boolean, reason?: string): boolean {
    const key = String(requestId || '').trim();
    const pending = this.pendingPrompts.get(key);
    if (!pending) return false;
    clearTimeout(pending.timer);
    this.pendingPrompts.delete(key);
    pending.resolve({ approved: approved === true, reason });
    return true;
  }

  async requestMandate(
    rawDraft: Partial<FtMandateDraft>,
    options?: {
      ttlMs?: number;
      promptTimeoutMs?: number;
      nowMs?: number;
      /**
       * Host-internal display summary computed strictly from validated host
       * state (e.g. MarketTriggerService conditional orders). Never accepted
       * from untrusted HTTP RPC payloads; applied only to the confirmation
       * prompt so the persisted record keeps its canonical schema.
       */
      trustedHostSummary?: {
        strategySummary?: string;
        totalTokenDisplay?: string;
        maxSpendDisplay?: string;
      };
    },
  ): Promise<FtMandateConfirmResult> {
    const draft = validateFtMandateDraft(rawDraft);
    const now = options?.nowMs ?? Date.now();
    const ttlMs =
      options?.ttlMs && options.ttlMs > 0
        ? options.ttlMs
        : draft.ttlMs ?? DEFAULT_FT_MANDATE_TTL_MS;
    const promptTimeoutMs =
      options?.promptTimeoutMs && options.promptTimeoutMs > 0
        ? options.promptTimeoutMs
        : DEFAULT_FT_PROMPT_TIMEOUT_MS;

    this.pruneExpired(now);

    const promptDraft: FtMandateDraft = options?.trustedHostSummary
      ? {
          ...draft,
          ...(options.trustedHostSummary.strategySummary
            ? { strategySummary: options.trustedHostSummary.strategySummary }
            : {}),
          ...(options.trustedHostSummary.totalTokenDisplay
            ? { totalTokenDisplay: options.trustedHostSummary.totalTokenDisplay }
            : {}),
          ...(options.trustedHostSummary.maxSpendDisplay
            ? { maxSpendDisplay: options.trustedHostSummary.maxSpendDisplay }
            : {}),
        }
      : draft;

    const requestId = `ftreq_${crypto.randomBytes(12).toString('hex')}`;
    const promptEvent: FtMandatePromptEvent = {
      requestId,
      draft: promptDraft,
      expiresAt: now + promptTimeoutMs,
      timeoutMs: promptTimeoutMs,
    };

    const decision = await this.awaitOwnerDecision(promptEvent, promptTimeoutMs);
    if (!decision.approved) {
      return {
        confirmed: false,
        reason: decision.reason || 'denied_by_owner',
      };
    }

    const issuedAt = options?.nowMs ?? Date.now();
    const expiresAt = issuedAt + ttlMs;
    const mandateToken = `ftm_${crypto.randomBytes(18).toString('hex')}`;
    const record: FtMandateRecord = {
      mandateToken,
      metabotId: draft.metabotId,
      action: draft.action,
      assetKey: draft.assetKey,
      symbol: draft.symbol,
      rail: draft.rail,
      maxSpendAmount: BigInt(draft.maxSpendAmount),
      spentAmount: 0n,
      maxLots: draft.lotCount,
      usedLots: 0,
      allowExternalP2pkh: draft.action === 'orderbook-taker',
      ...(draft.pairDisplay ? { pairDisplay: draft.pairDisplay } : {}),
      ...(draft.strategySummary ? { strategySummary: draft.strategySummary } : {}),
      createdAt: issuedAt,
      expiresAt,
      revoked: false,
    };
    this.mandates.set(mandateToken, record);
    if (record.rail === 'mvc-orderbook-v3') {
      try {
        this.persistOrderbookMandates();
      } catch (error) {
        this.mandates.delete(mandateToken);
        throw error;
      }
    }

    return {
      confirmed: true,
      mandateToken,
      expiresAt,
    };
  }

  private async awaitOwnerDecision(
    promptEvent: FtMandatePromptEvent,
    timeoutMs: number,
  ): Promise<{ approved: boolean; reason?: string }> {
    if (this.directApprover) {
      let timer: ReturnType<typeof setTimeout> | null = null;
      try {
        const timeoutPromise = new Promise<{ approved: boolean; reason?: string }>((resolve) => {
          timer = setTimeout(() => {
            resolve({ approved: false, reason: 'timeout_denied' });
          }, timeoutMs);
        });
        const res = await Promise.race([this.directApprover(promptEvent), timeoutPromise]);
        return { approved: res?.approved === true, reason: res?.reason };
      } catch {
        return { approved: false, reason: 'approver_error_denied' };
      } finally {
        if (timer) clearTimeout(timer);
      }
    }

    if (!this.promptEmitter) {
      return { approved: false, reason: 'prompt_unavailable_denied' };
    }

    return new Promise<{ approved: boolean; reason?: string }>((resolve) => {
      const timer = setTimeout(() => {
        this.pendingPrompts.delete(promptEvent.requestId);
        resolve({ approved: false, reason: 'timeout_denied' });
      }, timeoutMs);

      this.pendingPrompts.set(promptEvent.requestId, { event: promptEvent, resolve, timer });

      Promise.resolve(this.promptEmitter!(promptEvent))
        .then((delivered) => {
          if (!delivered && this.pendingPrompts.has(promptEvent.requestId)) {
            clearTimeout(timer);
            this.pendingPrompts.delete(promptEvent.requestId);
            resolve({ approved: false, reason: 'no_renderer_window_denied' });
          }
        })
        .catch(() => {
          if (this.pendingPrompts.has(promptEvent.requestId)) {
            clearTimeout(timer);
            this.pendingPrompts.delete(promptEvent.requestId);
            resolve({ approved: false, reason: 'emit_error_denied' });
          }
        });
    });
  }

  /**
   * Validate a mandate without deducting budget (e.g. pre-flight check or
   * multi-step split followed by list-lots where split checks authorization
   * and list-lots consumes lot count).
   */
  verifyMandate(params: Omit<ConsumeFtMandateParams, 'spendAmount' | 'lots'>): FtMandateRecord {
    const token = String(params.mandateToken ?? '').trim();
    if (!token) {
      throw new FtMandateError('MANDATE_REQUIRED', 'mandateToken is required');
    }
    const record = this.mandates.get(token);
    if (!record) {
      throw new FtMandateError('MANDATE_NOT_FOUND', 'Unknown or expired mandateToken');
    }
    if (record.revoked) {
      throw new FtMandateError('MANDATE_REVOKED', 'mandateToken has been revoked');
    }
    const now = params.nowMs ?? Date.now();
    if (now >= record.expiresAt) {
      this.mandates.delete(token);
      if (record.rail === 'mvc-orderbook-v3') this.persistOrderbookMandates();
      throw new FtMandateError('MANDATE_EXPIRED', 'mandateToken has expired');
    }
    if (record.metabotId !== Number(params.metabotId)) {
      throw new FtMandateError(
        'MANDATE_METABOT_MISMATCH',
        `mandateToken belongs to metabotId ${record.metabotId}, not ${params.metabotId}`,
      );
    }
    const allowedActions = Array.isArray(params.action) ? params.action : [params.action];
    if (!allowedActions.includes(record.action)) {
      throw new FtMandateError(
        'MANDATE_ACTION_MISMATCH',
        `mandateToken action '${record.action}' cannot authorize '${allowedActions.join('|')}'`,
      );
    }
    const requestedAssetKey = normalizeFtAssetKey(params.assetKey);
    if (record.assetKey !== requestedAssetKey) {
      throw new FtMandateError(
        'MANDATE_ASSET_MISMATCH',
        `mandateToken asset '${record.assetKey}' cannot authorize '${requestedAssetKey}'`,
      );
    }
    if (params.rail && record.rail !== params.rail) {
      throw new FtMandateError(
        'MANDATE_RAIL_MISMATCH',
        `mandateToken rail '${record.rail}' cannot authorize '${params.rail}'`,
      );
    }
    return record;
  }

  /**
   * Atomically verify mandate scope and deduct spendAmount / lot count.
   */
  consumeMandate(params: ConsumeFtMandateParams): ConsumeFtMandateResult {
    const record = this.verifyMandate(params);
    const spend = parseNonNegativeBigInt(params.spendAmount ?? 0n, 'spendAmount');
    const lots = params.lots === undefined ? 1 : Number(params.lots);
    if (!Number.isInteger(lots) || lots < 0) {
      throw new FtMandateError('INVALID_LOTS', 'lots must be a non-negative integer');
    }

    if (record.usedLots + lots > record.maxLots) {
      throw new FtMandateError(
        'MANDATE_LOT_LIMIT_EXCEEDED',
        `Mandate lot limit exceeded (${record.usedLots + lots} > ${record.maxLots})`,
      );
    }

    if (record.spentAmount + spend > record.maxSpendAmount) {
      throw new FtMandateError(
        'MANDATE_BUDGET_EXCEEDED',
        `Mandate spend ceiling exceeded (${(record.spentAmount + spend).toString()} > ${record.maxSpendAmount.toString()})`,
      );
    }

    const previousSpentAmount = record.spentAmount;
    const previousUsedLots = record.usedLots;
    record.spentAmount += spend;
    record.usedLots += lots;
    if (record.rail === 'mvc-orderbook-v3') {
      try {
        this.persistOrderbookMandates();
      } catch (error) {
        record.spentAmount = previousSpentAmount;
        record.usedLots = previousUsedLots;
        throw error;
      }
    }

    return {
      mandateToken: record.mandateToken,
      remainingSpendAmount: (record.maxSpendAmount - record.spentAmount).toString(),
      remainingLots: record.maxLots - record.usedLots,
      expiresAt: record.expiresAt,
    };
  }

  /**
   * Atomically verify and consume an owner-approved `mvc-orderbook-v3` mandate
   * for session-scoped `POST /api/idbots/wallet/mvc/sign-inputs` calls.
   *
   * Security invariants enforced host-side from parsed raw tx outputs:
   * - Mandate must belong to `metabotId`, rail `mvc-orderbook-v3`, and an
   *   Orderbook V3 action (`orderbook-maker` or `orderbook-taker`).
   * - External direct payment outputs (P2PKH/P2SH/P2PK to non-owner scripts)
   *   are strictly forbidden unless the owner approved `orderbook-taker`.
   * - Cumulative non-self SPACE outflows (satoshis) and signed tx counts are
   *   enforced against the owner-approved BigInt ceiling and lot limit.
   */
  consumeOrderbookSignMandate(params: ConsumeOrderbookSignMandateParams): ConsumeFtMandateResult {
    const token = String(params.mandateToken ?? '').trim();
    if (!token) {
      throw new FtMandateError('MANDATE_REQUIRED', 'mandateToken is required');
    }
    const record = this.mandates.get(token);
    if (!record) {
      throw new FtMandateError('MANDATE_NOT_FOUND', 'Unknown or expired mandateToken');
    }
    if (record.revoked) {
      throw new FtMandateError('MANDATE_REVOKED', 'mandateToken has been revoked');
    }
    const now = params.nowMs ?? Date.now();
    if (now >= record.expiresAt) {
      this.mandates.delete(token);
      if (record.rail === 'mvc-orderbook-v3') this.persistOrderbookMandates();
      throw new FtMandateError('MANDATE_EXPIRED', 'mandateToken has expired');
    }
    if (record.metabotId !== Number(params.metabotId)) {
      throw new FtMandateError(
        'MANDATE_METABOT_MISMATCH',
        `mandateToken belongs to metabotId ${record.metabotId}, not ${params.metabotId}`,
      );
    }
    if (record.rail !== 'mvc-orderbook-v3' || !ORDERBOOK_ACTIONS.has(record.action)) {
      throw new FtMandateError(
        'MANDATE_RAIL_MISMATCH',
        `mandateToken rail '${record.rail}' (${record.action}) cannot authorize MVC Orderbook V3 signing`,
      );
    }
    const rawRequestedAssetKey = params.assetKey === undefined || params.assetKey === null
      ? ''
      : String(params.assetKey).trim();
    if (!rawRequestedAssetKey) {
      throw new FtMandateError(
        'MANDATE_ASSET_REQUIRED',
        'mandate_asset_key is required for MVC Orderbook V3 signing (mvc-orderbook:<pairKey>)',
      );
    }
    const requestedAssetKey = normalizeFtAssetKey(rawRequestedAssetKey);
    if (record.assetKey !== 'mvc-orderbook:all' && record.assetKey !== requestedAssetKey) {
      throw new FtMandateError(
        'MANDATE_ASSET_MISMATCH',
        `mandateToken market '${record.assetKey}' cannot authorize '${requestedAssetKey}'`,
      );
    }
    if (params.hasExternalP2pkh && !record.allowExternalP2pkh) {
      throw new FtMandateError(
        'MANDATE_EXTERNAL_P2PKH_FORBIDDEN',
        `mandateToken action '${record.action}' forbids external direct payment outputs; owner approval for 'orderbook-taker' is required`,
      );
    }

    const spend = parseNonNegativeBigInt(params.nonSelfOutflowSats ?? 0n, 'nonSelfOutflowSats');
    const txCount = Number(params.txCount);
    if (!Number.isInteger(txCount) || txCount < 0) {
      throw new FtMandateError('INVALID_LOTS', 'txCount must be a non-negative integer');
    }
    if (record.usedLots + txCount > record.maxLots) {
      throw new FtMandateError(
        'MANDATE_LOT_LIMIT_EXCEEDED',
        `Orderbook mandate transaction limit exceeded (${record.usedLots + txCount} > ${record.maxLots})`,
      );
    }
    if (record.spentAmount + spend > record.maxSpendAmount) {
      throw new FtMandateError(
        'MANDATE_BUDGET_EXCEEDED',
        `Orderbook mandate spend ceiling exceeded (${(record.spentAmount + spend).toString()} > ${record.maxSpendAmount.toString()} sats)`,
      );
    }

    const previousSpentAmount = record.spentAmount;
    const previousUsedLots = record.usedLots;
    record.spentAmount += spend;
    record.usedLots += txCount;
    try {
      this.persistOrderbookMandates();
    } catch (error) {
      record.spentAmount = previousSpentAmount;
      record.usedLots = previousUsedLots;
      throw error;
    }

    return {
      mandateToken: record.mandateToken,
      remainingSpendAmount: (record.maxSpendAmount - record.spentAmount).toString(),
      remainingLots: record.maxLots - record.usedLots,
      expiresAt: record.expiresAt,
    };
  }

  /**
   * Restore budget/lots if a pre-sign verification or network call aborts
   * before any chain broadcast or escrow lock occurred.
   */
  rollbackMandate(mandateToken: string, spendAmount: string | number | bigint = 0n, lots = 1): void {
    const record = this.mandates.get(String(mandateToken || '').trim());
    if (!record) return;
    const spend = parseNonNegativeBigInt(spendAmount, 'spendAmount');
    const previousSpentAmount = record.spentAmount;
    const previousUsedLots = record.usedLots;
    record.spentAmount = record.spentAmount > spend ? record.spentAmount - spend : 0n;
    if (Number.isInteger(lots) && lots > 0) {
      record.usedLots = Math.max(0, record.usedLots - lots);
    }
    if (record.rail === 'mvc-orderbook-v3') {
      try {
        this.persistOrderbookMandates();
      } catch (error) {
        record.spentAmount = previousSpentAmount;
        record.usedLots = previousUsedLots;
        throw error;
      }
    }
  }

  revokeMandate(mandateToken: string): boolean {
    const record = this.mandates.get(String(mandateToken || '').trim());
    if (!record) return false;
    record.revoked = true;
    this.mandates.delete(record.mandateToken);
    if (record.rail === 'mvc-orderbook-v3') {
      try {
        this.persistOrderbookMandates();
      } catch (error) {
        record.revoked = false;
        this.mandates.set(record.mandateToken, record);
        throw error;
      }
    }
    return true;
  }

  getMandateSnapshot(mandateToken: string): Omit<FtMandateRecord, 'maxSpendAmount' | 'spentAmount'> & {
    maxSpendAmount: string;
    spentAmount: string;
  } | null {
    const record = this.mandates.get(String(mandateToken || '').trim());
    if (!record) return null;
    return {
      ...record,
      maxSpendAmount: record.maxSpendAmount.toString(),
      spentAmount: record.spentAmount.toString(),
    };
  }

  pruneExpired(nowMs = Date.now()): void {
    const removedOrderbookRecords: FtMandateRecord[] = [];
    for (const [token, record] of this.mandates.entries()) {
      if (record.revoked || nowMs >= record.expiresAt) {
        this.mandates.delete(token);
        if (record.rail === 'mvc-orderbook-v3') removedOrderbookRecords.push(record);
      }
    }
    if (removedOrderbookRecords.length > 0) {
      try {
        this.persistOrderbookMandates();
      } catch (error) {
        for (const record of removedOrderbookRecords) this.mandates.set(record.mandateToken, record);
        throw error;
      }
    }
  }

  resetForTesting(): void {
    for (const pending of this.pendingPrompts.values()) {
      clearTimeout(pending.timer);
      pending.resolve({ approved: false, reason: 'reset' });
    }
    this.pendingPrompts.clear();
    this.mandates.clear();
    this.promptEmitter = null;
    this.directApprover = null;
    this.persistOrderbookMandates();
  }
}

export const defaultFtMandateGate = new FtMandateGate();
