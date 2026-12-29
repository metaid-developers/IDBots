/**
 * Wallet Query Service (R1)
 *
 * UTXO-sum balance snapshots for MetaBot wallet addresses, per the wallet
 * tools requirement: MVC/DOGE walk the Metalet `wallet-api/v4/<chain>/address
 * /utxo-list` pages (flag pagination) and sum `value` (height <= 0 is mempool
 * / unconfirmed); BTC uses `wallet-api/v3/address/btc-utxo?unconfirmed=1`
 * (item `confirmed !== false` is confirmed). Snapshot = confirmed /
 * unconfirmed / total in satoshis.
 *
 * MVC truth layer (2026-11-21 余额读数线): a balance number is only as
 * trustworthy as the indexer behind it. The MVC headline now comes from the
 * SAME aggregate Metalet displays (`balance-info` confirmed + unconfirmed) and
 * is cross-checked against the UTXO-list walk; suspicious reads (sources
 * disagree, wallet looks empty, `deep` requested) escalate to a bounded
 * transaction-history walk (Σ(income − outcome) over `tx-list` pages — the
 * tx-level ground truth) and the snapshot carries a verdict: `ok` or
 * `degraded` with a reason + fixed guidance. A degraded read must never be
 * reported as "wallet is empty / funds are spent" — that claim class caused
 * the 2026-11-20 incident where a lost indexer row made a funded wallet read
 * as 0 (session c3171c2c forensics).
 *
 * Also owns the R3 helper `appendMvcBalanceHint`: when a chain-write error
 * looks like a funding failure, append the bot's current MVC balance so the
 * chair can diagnose the root cause from one message.
 */

import type { MetabotStore } from '../metabotStore';
import { getMetabotAccountSummary } from './metabotAccountService';
import { freshGetUrlAndInit } from './freshFetch';
import { BTC_MIN_SPENDABLE_SATS } from './btcSpendPolicy';
import { btcSameKeyAddressForms } from './globalMetaid';

const METALET_HOST = 'https://www.metalet.space';
const NET = 'livenet';
const SATOSHI_PER_UNIT = 100_000_000;
const DEFAULT_FETCH_TIMEOUT_MS = 10_000;
// Bounded retries for one wallet-api read. The public wallet API is reached
// over the open internet and a measurable share of requests time out or reset
// mid-body; with a single attempt every such hiccup killed a whole source, and
// the multi-page walks (utxo-list, tx-list) then degraded the entire read.
// Only transport failures and 5xx are retried — a 4xx or a provider
// `code !== 0` is a contract answer and must surface immediately.
const DEFAULT_FETCH_MAX_ATTEMPTS = 3;
// Linear backoff, kept short on purpose: `getMetabotWalletBalances` fans out
// 18 bots × 3 chains at concurrency 8, and every retried URL adds its backoff
// to the batch wall clock. At 300 ms the all-requests-fail case measured
// 10.8 s and broke the AC7 budget (<10 s); at 150 ms it measures ~5.4 s. The
// dominant retry cost is the per-attempt timeout, not this delay.
const DEFAULT_FETCH_RETRY_DELAY_MS = 150;
// Guard against a provider pagination loop; 250 pages × 100 UTXOs is far
// beyond any wallet this app manages.
const MAX_UTXO_PAGES = 250;
// Polite concurrency for batch queries (AC7: 18 bots × 3 chains < 10s).
const BATCH_CONCURRENCY = 8;
// Cross-source tolerance: the UTXO list endpoint filters sub-600-sat dust
// (the spend-path floor; MetaID sponsored pins leave one 1-sat carrier each,
// so long-lived bot wallets accumulate thousands of them) while the balance
// endpoint counts every UTXO. Each list-missing row is therefore AT MOST
// ~600 sats of dust — tolerance scales with the missing-row count, so dust
// accumulation never reads as a source disagreement, while a genuinely
// missing large UTXO still overshoots and flags (the 2026-11-20 542M-sat
// row loss was 542,838,717 sats against 62 missing rows: 36 orders beyond).
const TRUTH_TOLERANCE_BASE_SATS = 1_000;
// Per-missing-row ceiling: a row the list filtered out is sub-600-sat dust.
const DUST_SATS_PER_LIST_MISSING_UTXO = 600;
// Fallback per-LISTED-row slack when the balance endpoint's utxoCount is
// unavailable and the missing-row count cannot be computed.
const TRUTH_TOLERANCE_PER_LISTED_UTXO_SATS = 600;
// tx-list pages are fixed at 10 rows server-side; the history walk stops at
// 300 pages (~3000 txs) or the tx bound below, whichever comes first.
const MAX_TX_HISTORY_PAGES = 300;
const MAX_TX_HISTORY_TXS = 3_000;
// Cheap probe for the "index says the wallet is empty" case: one page tells
// us whether the address has ANY transaction history (tx-list `total`).
const TX_EMPTY_PROBE_TXS = 10;

export type WalletQueryChain = 'mvc' | 'btc' | 'doge';

export const WALLET_QUERY_CHAINS: WalletQueryChain[] = ['mvc', 'btc', 'doge'];

export function normalizeWalletQueryChain(value: unknown): WalletQueryChain | null {
  const raw = String(value ?? '').trim().toLowerCase();
  if (raw === 'space') return 'mvc';
  return (WALLET_QUERY_CHAINS as string[]).includes(raw) ? (raw as WalletQueryChain) : null;
}

export interface WalletBalanceAddressForm {
  address: string;
  confirmed_sats: number;
  unconfirmed_sats: number;
  total_sats: number;
  utxo_count: number;
  /** BTC only: sats locked in sub-1000-sat carrier UTXOs on this form. */
  carrier_locked_sats?: number;
  /**
   * Set when this same-key form's read failed: the merged snapshot continues
   * with the other form(s) and this entry documents the missing leg instead
   * of losing the whole read.
   */
  error?: string;
}

export interface WalletBalanceSnapshot {
  chain: WalletQueryChain;
  address: string;
  unit: 'SPACE' | 'BTC' | 'DOGE';
  confirmed_sats: number;
  unconfirmed_sats: number;
  total_sats: number;
  utxo_count: number;
  /**
   * BTC only: sats locked in sub-1000-sat UTXOs (MRC20 / Pin inscription
   * carriers per btcSpendPolicy). These are counted in total_sats but are
   * NOT plain-spendable — the send-side carrier floor refuses them as
   * inputs. Absent on MVC/DOGE snapshots.
   */
  carrier_locked_sats?: number;
  /**
   * BTC only: per-form breakdown of the same-key address forms (P2PKH
   * `1...` + P2WPKH `bc1q...`) merged into this snapshot (BUG-1). Present
   * only when the read merged more than one form; single-form reads keep
   * the pre-BUG-1 shape exactly.
   */
  address_forms?: WalletBalanceAddressForm[];
  /**
   * MVC only: the truth layer's verdict over this read (sources, divergence,
   * history verification). Absent on BTC/DOGE snapshots.
   */
  mvc_truth?: MvcBalanceTruth;
}

export type MvcBalanceVerdict = 'ok' | 'degraded';

export interface MvcBalanceTruth {
  verdict: MvcBalanceVerdict;
  /** Set when degraded: one English sentence explaining what looks wrong. */
  reason?: string;
  /** What Metalet displays: balance-info confirmed + unconfirmed. */
  index_total_sats: number;
  index_confirmed_sats: number;
  index_unconfirmed_sats: number;
  /** Server-reported UTXO count (carriers included) from the balance endpoint. */
  index_utxo_count?: number;
  /** The UTXO list's own view: rows the list actually returned. */
  utxo_listed_sum_sats: number;
  utxo_listed_count: number;
  /**
   * Set when the index-vs-list gap is attributable to list-filtered dust
   * (sub-600-sat carriers etc.): rows missing from the list and their
   * observed sat sum. That dust is counted in total_sats but is NOT
   * plain-spendable (the spend path floors at 600 sats) — the tool renders
   * it as a dust-locked line, mirroring BTC's carrier-locked line.
   */
  dust_missing_utxos?: number;
  dust_locked_sats_estimate?: number;
  /**
   * Σ(income − outcome) over the tx history walk, reported only when the walk
   * completed AND netted non-negative. Absent when the walk was bounded or
   * netted negative — an impossible-on-chain figure that must not be rendered
   * as a balance; the `reason` sentence carries that inconsistency instead.
   * The walk reads the same index rows as `index_*`, so it is diagnostic
   * coverage, never an arbiter.
   */
  history_total_sats?: number;
  history_confirmed_sats?: number;
  history_unconfirmed_sats?: number;
  history_tx_count?: number;
  /** False when the history walk stopped at the bounded bound instead of exhausting. */
  history_complete?: boolean;
  /** Fixed owner-facing instruction the tool renders when degraded. */
  guidance?: string;
}

export interface WalletQueryOptions {
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  /**
   * MVC only: force the deep transaction-history verification even when the
   * cheap sources agree. Answers "is this number REALLY right?" — the tool
   * exposes it when a balance is disputed or a chain write just failed.
   */
  deep?: boolean;
}

export interface MetabotWalletBalanceEntry {
  metabot_id: number;
  name: string;
  addresses: { mvc: string; btc: string; doge: string };
  balances: Partial<Record<WalletQueryChain, WalletBalanceSnapshot>>;
  errors: Partial<Record<WalletQueryChain, string>>;
}

export interface WalletBalanceQueryResult {
  entries: MetabotWalletBalanceEntry[];
  queried_at: string;
}

function walletFetchImpl(options: WalletQueryOptions): typeof fetch {
  return options.fetchImpl ?? fetch;
}

function isRetryableWalletFetchError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  const normalized = message.toLowerCase();
  if (!normalized) return false;
  return normalized.includes('timeout')
    || normalized.includes('timed out')
    || normalized.includes('abort')
    || normalized.includes('etimedout')
    || normalized.includes('econnreset')
    || normalized.includes('econnaborted')
    || normalized.includes('econnrefused')
    || normalized.includes('eai_again')
    || normalized.includes('enotfound')
    || normalized.includes('epipe')
    || normalized.includes('ehostunreach')
    || normalized.includes('enetunreach')
    || normalized.includes('fetch failed')
    || normalized.includes('network error')
    || normalized.includes('networkerror')
    || normalized.includes('socket hang up')
    || normalized.includes('other side closed')
    || normalized.includes('und_err')
    || normalized.includes('connection reset')
    || normalized.includes('socket disconnected')
    || normalized.includes('unexpected eof');
}

async function sleep(ms: number): Promise<void> {
  if (ms <= 0) return;
  await new Promise((resolve) => setTimeout(resolve, ms));
}

// A plain optional-field shape, NOT a boolean-discriminant union: this
// project compiles without `strict`, where narrowing under `outcome.ok` does
// not fire (same constraint as the nullable source locals below).
interface WalletFetchOutcome<T> {
  ok: boolean;
  json?: { code: number; message?: string; data: T };
  error?: unknown;
  retryable?: boolean;
}

async function attemptWalletFetch<T>(
  url: string,
  impl: typeof fetch,
  timeoutMs: number,
): Promise<WalletFetchOutcome<T>> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('timeout')), timeoutMs);
  try {
    const fresh = freshGetUrlAndInit(url, { signal: controller.signal });
    const res = await impl(fresh.url, fresh.init);
    if (!res.ok) {
      return {
        ok: false,
        error: new Error(`metalet api http ${res.status} for ${url}`),
        // 5xx is transient; 4xx is a contract answer, never retried.
        retryable: res.status >= 500,
      };
    }
    try {
      return { ok: true, json: (await res.json()) as { code: number; message?: string; data: T } };
    } catch (parseError) {
      // A body that fails to parse is usually a truncated response.
      return { ok: false, error: parseError, retryable: true };
    }
  } catch (error) {
    return { ok: false, error, retryable: isRetryableWalletFetchError(error) };
  } finally {
    clearTimeout(timer);
  }
}

async function fetchMetaletJson<T>(
  url: string,
  options: WalletQueryOptions,
): Promise<{ code: number; message?: string; data: T }> {
  const timeoutMs = options.timeoutMs && options.timeoutMs > 0 ? options.timeoutMs : DEFAULT_FETCH_TIMEOUT_MS;
  const impl = walletFetchImpl(options);
  let lastError: unknown = null;
  for (let attempt = 1; attempt <= DEFAULT_FETCH_MAX_ATTEMPTS; attempt += 1) {
    const outcome = await attemptWalletFetch<T>(url, impl, timeoutMs);
    if (outcome.ok && outcome.json) return outcome.json;
    lastError = outcome.error;
    if (!outcome.retryable || attempt >= DEFAULT_FETCH_MAX_ATTEMPTS) break;
    await sleep(DEFAULT_FETCH_RETRY_DELAY_MS * attempt);
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError ?? 'metalet api request failed'));
}

interface V4UtxoItem {
  txid?: string;
  outIndex?: number;
  value?: number;
  height?: number;
  flag?: string;
}

/** MVC/DOGE: walk utxo-list pages (flag pagination) and sum `value`. */
async function fetchV4UtxoBalanceSum(
  chain: 'mvc' | 'doge',
  address: string,
  options: WalletQueryOptions,
): Promise<Omit<WalletBalanceSnapshot, 'chain' | 'address' | 'unit'>> {
  let flag: string | undefined;
  let confirmed = 0;
  let unconfirmed = 0;
  let utxoCount = 0;
  const seenOutpoints = new Set<string>();
  for (let page = 0; page < MAX_UTXO_PAGES; page++) {
    const params = new URLSearchParams({ address, net: NET });
    if (flag) params.set('flag', flag);
    const url = `${METALET_HOST}/wallet-api/v4/${chain}/address/utxo-list?${params}`;
    const json = await fetchMetaletJson<{ list?: V4UtxoItem[] }>(url, options);
    if (json.code !== 0) {
      throw new Error(json.message || `${chain} utxo-list failed`);
    }
    const list = json.data?.list ?? [];
    if (list.length === 0) break;
    for (const utxo of list) {
      const txid = String(utxo?.txid ?? '').trim().toLowerCase();
      const outIndex = utxo?.outIndex;
      if (txid && outIndex != null && Number.isInteger(Number(outIndex))) {
        const outpointKey = `${txid}:${Number(outIndex)}`;
        if (seenOutpoints.has(outpointKey)) continue;
        seenOutpoints.add(outpointKey);
      }
      const value = Number(utxo?.value ?? 0);
      if (!Number.isFinite(value) || value <= 0) continue;
      // height <= 0 (typically -1) means the UTXO is still in mempool.
      if (Number(utxo?.height) > 0) confirmed += value;
      else unconfirmed += value;
      utxoCount++;
    }
    const nextFlag = typeof list[list.length - 1]?.flag === 'string'
      ? list[list.length - 1]!.flag!.trim()
      : '';
    if (!nextFlag || nextFlag === '0' || nextFlag === flag) break;
    flag = nextFlag;
  }
  return {
    confirmed_sats: confirmed,
    unconfirmed_sats: unconfirmed,
    total_sats: confirmed + unconfirmed,
    utxo_count: utxoCount,
  };
}

// ── MVC truth layer ──────────────────────────────────────────────────────

interface BalanceInfoPayload {
  address?: string;
  confirmed?: number;
  unconfirmed?: number;
  utxoCount?: number;
}

/** Metalet's aggregate view — the exact number the Metalet wallet UI displays. */
async function fetchMvcBalanceInfo(
  address: string,
  options: WalletQueryOptions,
): Promise<BalanceInfoPayload> {
  const url = `${METALET_HOST}/wallet-api/v4/mvc/address/balance-info?net=${NET}&address=${encodeURIComponent(address)}`;
  const json = await fetchMetaletJson<BalanceInfoPayload>(url, options);
  if (json.code !== 0) {
    throw new Error(json.message || 'mvc balance-info failed');
  }
  return json.data;
}

interface V4TxItem {
  txid?: string;
  income?: number;
  outcome?: number;
  height?: number;
  flag?: string;
}

interface MvcHistorySum {
  total: number;
  confirmed: number;
  unconfirmed: number;
  txCount: number;
  /** False when the walk stopped at the bound instead of exhausting history. */
  complete: boolean;
  /** Server-reported total tx count for the address (when the API provides it). */
  serverTotal?: number;
}

/**
 * Tx-level ground truth: Σ(income − outcome) over the address's tx-list pages.
 * Rows carry per-tx income/outcome aggregates, so no raw decoding is needed.
 * Pages are fixed at 10 rows server-side and paged with the page `flag`
 * (every row echoes its page's flag; passing it back returns the next-older
 * page). `maxTransactions` bounds the walk — when the bound is hit,
 * `complete` stays false and the caller must not treat the sum as absolute.
 */
async function fetchMvcHistoryBalanceSum(
  address: string,
  options: WalletQueryOptions,
  maxTransactions: number,
): Promise<MvcHistorySum> {
  let flag: string | undefined;
  let total = 0;
  let confirmed = 0;
  let unconfirmed = 0;
  let txCount = 0;
  let serverTotal: number | undefined;
  const seenTxids = new Set<string>();
  for (let page = 0; page < MAX_TX_HISTORY_PAGES; page++) {
    const params = new URLSearchParams({ address, net: NET });
    if (flag) params.set('flag', flag);
    const url = `${METALET_HOST}/wallet-api/v4/mvc/address/tx-list?${params}`;
    const json = await fetchMetaletJson<{ list?: V4TxItem[]; total?: number }>(url, options);
    if (json.code !== 0) {
      throw new Error(json.message || 'mvc tx-list failed');
    }
    const list = json.data?.list ?? [];
    if (typeof json.data?.total === 'number') serverTotal = json.data.total;
    if (list.length === 0) {
      return { total, confirmed, unconfirmed, txCount, complete: true, serverTotal };
    }
    for (const item of list) {
      const txid = String(item?.txid ?? '').trim().toLowerCase();
      if (!/^[0-9a-f]{64}$/.test(txid) || seenTxids.has(txid)) continue;
      seenTxids.add(txid);
      const income = Number(item?.income ?? 0);
      const outcome = Number(item?.outcome ?? 0);
      const net = (Number.isFinite(income) ? income : 0) - (Number.isFinite(outcome) ? outcome : 0);
      total += net;
      if (Number(item?.height) > 0) confirmed += net;
      else unconfirmed += net;
      txCount += 1;
      if (txCount >= maxTransactions) break;
    }
    if (txCount >= maxTransactions) {
      return { total, confirmed, unconfirmed, txCount, complete: false, serverTotal };
    }
    const nextFlag = String(list[0]?.flag ?? '').trim();
    if (!nextFlag || nextFlag === flag) {
      return { total, confirmed, unconfirmed, txCount, complete: true, serverTotal };
    }
    flag = nextFlag;
  }
  return { total, confirmed, unconfirmed, txCount, complete: false, serverTotal };
}

/**
 * Index-vs-list tolerance. With the balance endpoint's utxoCount available,
 * each list-missing row is at most ~600 sats of dust (the list's filter
 * floor), so the tolerance scales with the MISSING-row count — dust/carrier
 * accumulation reconciles, a missing large UTXO overshoots. Without the
 * count, fall back to a per-listed-row slack.
 */
function truthToleranceSats(utxoCount: number | undefined, listedCount: number | undefined): number {
  if (utxoCount != null && listedCount != null) {
    return TRUTH_TOLERANCE_BASE_SATS + DUST_SATS_PER_LIST_MISSING_UTXO * Math.max(0, utxoCount - listedCount);
  }
  return TRUTH_TOLERANCE_BASE_SATS + TRUTH_TOLERANCE_PER_LISTED_UTXO_SATS * Math.max(0, listedCount ?? 0);
}

const MVC_DEGRADED_GUIDANCE =
  'Do NOT report this wallet as spent-out, empty, or zero: the read path looks unreliable. ' +
  'When the sources disagree the reported figures are the node-validated UTXO list (the spendable ' +
  'set) — the indexer aggregate is suspect and must NOT be treated as spendable. ' +
  'Cross-check Metalet / an on-chain explorer, tell the owner the indexer reading is suspect, ' +
  'and expect chain writes to fail until the index heals.';

/**
 * One MVC address through the truth layer. Headline = balance-info aggregate
 * (Metalet parity) while the UTXO-list walk agrees within the dust allowance;
 * beyond it the headline switches to the node-validated UTXO list (the
 * actually spendable set) and the index aggregate is flagged as suspect. The
 * bounded history walk is never an arbiter — it sums the same index rows the
 * balance endpoint aggregates — so it can only degrade the verdict, never
 * move the headline.
 */
export async function resolveMvcBalanceTruth(
  address: string,
  options: WalletQueryOptions = {},
): Promise<WalletBalanceSnapshot> {
  // Plain nullable locals — NOT `{ok} | {error}` unions: this project
  // compiles without `strict`, where boolean-discriminant narrowing under
  // `!x.ok` does not fire (verified: TS 5.9 non-strict). Each source may
  // fail independently; null means "this source did not answer".
  let balanceInfo: BalanceInfoPayload | null = null;
  let balanceInfoError: unknown = null;
  let utxoSum: Omit<WalletBalanceSnapshot, 'chain' | 'address' | 'unit'> | null = null;
  let utxoError: unknown = null;
  try {
    const payload = await fetchMvcBalanceInfo(address, options);
    // A code:0 envelope with missing/non-numeric fields is MALFORMED, not a
    // zero balance: treating it as zero would fabricate an empty wallet
    // (2026-11-20 incident class). Only finite confirmed/unconfirmed count.
    if (Number.isFinite(Number(payload?.confirmed)) && Number.isFinite(Number(payload?.unconfirmed))) {
      balanceInfo = payload;
    } else {
      balanceInfoError = new Error('balance-info response malformed (missing confirmed/unconfirmed)');
    }
  } catch (error) {
    balanceInfoError = error;
  }
  try {
    utxoSum = await fetchV4UtxoBalanceSum('mvc', address, options);
  } catch (error) {
    utxoError = error;
  }

  if (balanceInfo == null && utxoSum == null) {
    const fmt = (error: unknown) => (error instanceof Error ? error.message : String(error));
    throw new Error(`mvc balance unavailable: balance-info ${fmt(balanceInfoError)}; utxo-list ${fmt(utxoError)}`);
  }

  // balance-info `unconfirmed` can be negative while a mempool transaction spends
  // confirmed UTXOs (just like Electrum/addressBalanceService: total = confirmed
  // + unconfirmed). Clamping `unconfirmed` to >= 0 before summing inflated the
  // index headline and fabricated a fake disagreement against `utxo-list`.
  const indexConfirmed = balanceInfo != null ? Math.max(0, Number(balanceInfo.confirmed ?? 0)) : null;
  const rawIndexUnconfirmed = balanceInfo != null ? Number(balanceInfo.unconfirmed ?? 0) : null;
  const indexTotal = indexConfirmed != null && rawIndexUnconfirmed != null
    ? Math.max(0, indexConfirmed + rawIndexUnconfirmed)
    : null;
  const indexUnconfirmed = indexConfirmed != null && rawIndexUnconfirmed != null
    ? Math.max(-indexConfirmed, rawIndexUnconfirmed)
    : null;
  const indexUtxoCount = balanceInfo != null && Number.isFinite(Number(balanceInfo.utxoCount))
    ? Math.max(0, Math.trunc(Number(balanceInfo.utxoCount)))
    : undefined;

  // Headline baseline: the balance endpoint when alive (Metalet parity), the
  // UTXO walk otherwise.
  let confirmed: number;
  let unconfirmed: number;
  let total: number;
  let verdict: MvcBalanceVerdict = 'ok';
  let reason: string | undefined;
  if (balanceInfo != null) {
    confirmed = indexConfirmed!;
    unconfirmed = indexUnconfirmed!;
    total = indexTotal!;
  } else {
    confirmed = utxoSum != null ? utxoSum.confirmed_sats : 0;
    unconfirmed = utxoSum != null ? utxoSum.unconfirmed_sats : 0;
    total = utxoSum != null ? utxoSum.total_sats : 0;
    verdict = 'degraded';
    const fmt = (error: unknown) => (error instanceof Error ? error.message : String(error));
    reason = `balance endpoint unavailable (${fmt(balanceInfoError)}); figures come from the UTXO list walk`;
  }

  // Cross-source comparison: the UTXO list walk is node-validated (every row
  // is checked against the chain), the balance endpoint is an index aggregate.
  const listedSum = utxoSum != null ? utxoSum.total_sats : null;
  const listedCount = utxoSum != null ? utxoSum.utxo_count : null;
  const tolerance = truthToleranceSats(indexUtxoCount ?? undefined, listedCount ?? undefined);
  // When both sources answered, the index-vs-list gap is attributable to the
  // list's dust filter: missing rows × their observed sat sum (each row is
  // sub-600-sat by the filter's own floor). Attributed gaps reconcile — the
  // dust stays in the headline (Metalet parity) and is surfaced separately
  // as NOT plain-spendable (the spend path floors at 600 sats).
  const missingUtxos = indexUtxoCount != null && listedCount != null
    ? Math.max(0, indexUtxoCount - listedCount)
    : null;
  const indexListGap = balanceInfo != null && utxoSum != null ? indexTotal! - utxoSum.total_sats : null;
  const dustAttributed = missingUtxos != null && indexListGap != null
    && indexListGap > 0
    && indexListGap <= tolerance;
  const zeroWallet = balanceInfo != null && indexTotal === 0 && indexConfirmed === 0 && (indexUtxoCount ?? 0) === 0
    && (utxoSum == null || (utxoSum.total_sats === 0 && utxoSum.utxo_count === 0));
  const sourcesDisagree = balanceInfo != null && utxoSum != null
    && !dustAttributed
    && Math.abs(indexListGap!) > tolerance;
  // The history walk is NOT a disagreement arbiter: it sums the same index
  // rows the balance endpoint aggregates, so it can never adjudicate between
  // them (2026-12-08 incident: it "confirmed" a 206M-sat phantom balance
  // because the phantom income rows sat in its own ledger too). It runs only
  // for an explicit `deep` question and for the "index says empty" probe.
  const needDeep = options.deep === true || zeroWallet
    || (balanceInfo == null && utxoSum != null && utxoSum.total_sats === 0);
  const probeTxs = options.deep === true ? MAX_TX_HISTORY_TXS : TX_EMPTY_PROBE_TXS;

  // Disagreement beyond the dust allowance: the node-validated UTXO list is
  // the authority for what is actually spendable (every row is checked
  // against the chain), so the headline switches to the list and the index
  // aggregate is flagged as suspect instead of being reported as the balance.
  const disagreementReason = sourcesDisagree
    ? `balance endpoint and UTXO list disagree beyond the dust allowance ` +
      `(index ${indexTotal} vs list ${listedSum} sats) — the reported figures are the node-validated ` +
      `UTXO list (the spendable set); the index aggregate ` +
      `${indexListGap! > 0 ? `over-reports by ${indexListGap} sats` : `under-reports by ${Math.abs(indexListGap!)} sats`} ` +
      'and must NOT be treated as spendable'
    : undefined;
  if (sourcesDisagree) {
    confirmed = utxoSum!.confirmed_sats;
    unconfirmed = utxoSum!.unconfirmed_sats;
    total = utxoSum!.total_sats;
    verdict = 'degraded';
    reason = disagreementReason;
  }

  let history: MvcHistorySum | null = null;
  if (needDeep) {
    try {
      history = await fetchMvcHistoryBalanceSum(address, options, probeTxs);
    } catch {
      history = null;
    }
  }

  if (history) {
    const anyHistoryRows = (history.serverTotal ?? history.txCount) > 0;
    // The history sum never sets the headline — it can only degrade the
    // verdict and say why.
    const note = (text: string) => (disagreementReason ? `${disagreementReason}; ${text}` : text);
    if (options.deep === true && !history.complete) {
      // An explicit deep question on a too-large history: report what the
      // walk covered, never claim full verification.
      verdict = 'degraded';
      reason = note(
        `transaction history walk stopped at the ${history.txCount}-tx bound ` +
        `(address has ${history.serverTotal ?? history.txCount}+ txs) — the balance could not be fully verified from history`,
      );
    } else if (history.complete && history.total < 0) {
      // Σ(income − outcome) cannot be negative on chain: the index rows carry
      // an income without its matching spend (or the reverse). Report the
      // inconsistency as a sentence, never as a number the UI could render.
      verdict = 'degraded';
      reason = note(
        'transaction history nets negative for this address, which is impossible on chain — ' +
        'the index rows are inconsistent, so no history sum is reported',
      );
    } else if (history.complete && Math.abs(history.total - total) > tolerance) {
      // Same-index rows disagreeing with the reported figures: worth flagging,
      // but the walk cannot arbitrate — it reads the very index it would judge.
      verdict = 'degraded';
      reason = note(
        `transaction history (${history.total} sats over ${history.txCount} txs) disagrees with the reported ` +
        'figures — the history rows come from the same index and cannot arbitrate; ' +
        'cross-check Metalet or an explorer before acting on this number',
      );
    } else if (zeroWallet && anyHistoryRows) {
      verdict = 'degraded';
      reason = 'index reports an empty wallet but the address has transaction history ' +
        `(${history.serverTotal ?? history.txCount}+ txs) — the index may be under-reporting; ` +
        'verify before claiming the wallet is empty';
    } else if (zeroWallet) {
      // History agrees the wallet is empty (no history at all): a genuine zero.
      verdict = 'ok';
      reason = undefined;
    }
  }

  const truth: MvcBalanceTruth = {
    verdict,
    ...(reason ? { reason } : {}),
    index_total_sats: indexTotal ?? listedSum ?? 0,
    index_confirmed_sats: indexConfirmed ?? 0,
    index_unconfirmed_sats: indexUnconfirmed ?? 0,
    ...(indexUtxoCount != null ? { index_utxo_count: indexUtxoCount } : {}),
    utxo_listed_sum_sats: listedSum ?? 0,
    utxo_listed_count: listedCount ?? 0,
    ...(dustAttributed && missingUtxos != null && indexListGap != null && indexListGap > 0 ? {
      dust_missing_utxos: missingUtxos,
      dust_locked_sats_estimate: indexListGap,
    } : {}),
    ...(history ? {
      // A negative Σ(income − outcome) is an index inconsistency, not a
      // balance: exposing it as a number would let the UI render a negative
      // "history sum" beside a real balance. The `reason` sentence carries it.
      ...(history.complete && history.total >= 0 ? {
        history_total_sats: history.total,
        history_confirmed_sats: history.confirmed,
        history_unconfirmed_sats: history.unconfirmed,
      } : {}),
      history_tx_count: history.txCount,
      history_complete: history.complete,
    } : {}),
    ...(verdict === 'degraded' ? { guidance: MVC_DEGRADED_GUIDANCE } : {}),
  };

  return {
    chain: 'mvc',
    address,
    unit: 'SPACE',
    confirmed_sats: confirmed,
    unconfirmed_sats: unconfirmed,
    total_sats: total,
    utxo_count: listedCount ?? 0,
    mvc_truth: truth,
  };
}

interface BtcUtxoItem {
  txId?: string;
  txid?: string;
  outputIndex?: number;
  vout?: number;
  satoshis?: number;
  value?: number;
  confirmed?: boolean;
}

/** BTC: v3/address/btc-utxo with unconfirmed=1; `confirmed !== false` is confirmed. */
async function fetchBtcUtxoBalanceSum(
  address: string,
  options: WalletQueryOptions,
): Promise<Omit<WalletBalanceSnapshot, 'chain' | 'address' | 'unit'>> {
  const url =
    `${METALET_HOST}/wallet-api/v3/address/btc-utxo?net=${NET}` +
    `&address=${encodeURIComponent(address)}&unconfirmed=1`;
  const json = await fetchMetaletJson<BtcUtxoItem[] | { list?: BtcUtxoItem[] }>(url, options);
  if (json.code !== 0) {
    throw new Error(json.message || 'btc utxo-list failed');
  }
  const raw = json.data;
  const list = Array.isArray(raw) ? raw : raw?.list ?? [];
  let confirmed = 0;
  let unconfirmed = 0;
  let carrierLocked = 0;
  let utxoCount = 0;
  for (const utxo of list) {
    const value = Number(utxo?.satoshis ?? utxo?.value ?? 0);
    if (!Number.isFinite(value) || value <= 0) continue;
    if (utxo?.confirmed !== false) confirmed += value;
    else unconfirmed += value;
    // Carrier protection mirrors the send side (btcSpendPolicy): sub-1000-sat
    // UTXOs may carry MRC20 / Pin inscriptions and are not plain-spendable.
    // Reporting them separately keeps the agent's spendable math honest —
    // the raw total alone overstates what a transfer can actually move.
    if (value < BTC_MIN_SPENDABLE_SATS) carrierLocked += value;
    utxoCount++;
  }
  return {
    confirmed_sats: confirmed,
    unconfirmed_sats: unconfirmed,
    total_sats: confirmed + unconfirmed,
    utxo_count: utxoCount,
    carrier_locked_sats: carrierLocked,
  };
}

const CHAIN_UNITS: Record<WalletQueryChain, 'SPACE' | 'BTC' | 'DOGE'> = {
  mvc: 'SPACE',
  btc: 'BTC',
  doge: 'DOGE',
};

/**
 * BTC: merge the same-key address forms (P2PKH `1...` + P2WPKH `bc1q...`)
 * into one snapshot (BUG-1). Both forms share the identity key's 20-byte
 * hash160, so funds can sit on either one; a single-form read strands the
 * other (Lyra: 52,000 sats parked on bc1qfwa34... while 17uRph... read 0,
 * so wallet_balance(chain=btc) reported 0).
 *
 * Semantics:
 * - No derivable counterpart (P2SH/Taproot/testnet/invalid): exactly the
 *   pre-BUG-1 single-form read, no `address_forms` field.
 * - Counterpart derivable: read both forms in parallel and sum. A failed
 *   leg degrades to an `error` entry on that form instead of losing the
 *   whole read; when BOTH legs fail, the primary error throws (pre-BUG-1
 *   behavior).
 */
async function getBtcBalanceSnapshot(
  address: string,
  options: WalletQueryOptions,
): Promise<WalletBalanceSnapshot> {
  const forms = btcSameKeyAddressForms(address);
  if (!forms || !forms.segwit || !forms.legacy || forms.segwit === forms.legacy) {
    const sum = await fetchBtcUtxoBalanceSum(address, options);
    return { chain: 'btc', address, unit: 'BTC', ...sum };
  }
  const formAddresses = [address, address === forms.legacy ? forms.segwit : forms.legacy];
  const results = await Promise.allSettled(
    formAddresses.map((formAddress) => fetchBtcUtxoBalanceSum(formAddress, options)),
  );
  const addressForms: WalletBalanceAddressForm[] = [];
  let confirmed = 0;
  let unconfirmed = 0;
  let carrierLocked = 0;
  let utxoCount = 0;
  let firstError: unknown = null;
  results.forEach((result, index) => {
    const formAddress = formAddresses[index];
    if (result.status === 'fulfilled') {
      const sum = result.value;
      confirmed += sum.confirmed_sats;
      unconfirmed += sum.unconfirmed_sats;
      utxoCount += sum.utxo_count;
      carrierLocked += sum.carrier_locked_sats ?? 0;
      addressForms.push({
        address: formAddress,
        confirmed_sats: sum.confirmed_sats,
        unconfirmed_sats: sum.unconfirmed_sats,
        total_sats: sum.total_sats,
        utxo_count: sum.utxo_count,
        ...(sum.carrier_locked_sats != null ? { carrier_locked_sats: sum.carrier_locked_sats } : {}),
      });
    } else {
      const message = result.reason instanceof Error ? result.reason.message : String(result.reason);
      if (firstError == null) firstError = result.reason;
      addressForms.push({
        address: formAddress,
        confirmed_sats: 0,
        unconfirmed_sats: 0,
        total_sats: 0,
        utxo_count: 0,
        error: message,
      });
    }
  });
  if (addressForms.every((form) => form.error)) {
    throw firstError instanceof Error ? firstError : new Error(String(firstError));
  }
  return {
    chain: 'btc',
    address,
    unit: 'BTC',
    confirmed_sats: confirmed,
    unconfirmed_sats: unconfirmed,
    total_sats: confirmed + unconfirmed,
    utxo_count: utxoCount,
    carrier_locked_sats: carrierLocked,
    address_forms: addressForms,
  };
}

/** One address, one chain: UTXO-sum snapshot with confirmed/unconfirmed split. */
export async function getWalletBalanceSnapshot(
  chain: WalletQueryChain,
  address: string,
  options: WalletQueryOptions = {},
): Promise<WalletBalanceSnapshot> {
  const trimmed = String(address || '').trim();
  if (!trimmed) throw new Error('address is required');
  if (chain === 'mvc') {
    // Truth layer: balance-info headline (Metalet parity) + UTXO-list
    // cross-check + bounded history arbitration. BTC/DOGE keep the plain walk.
    return resolveMvcBalanceTruth(trimmed, options);
  }
  const sum =
    chain === 'btc'
      ? await getBtcBalanceSnapshot(trimmed, options)
      : await fetchV4UtxoBalanceSum(chain, trimmed, options);
  return { chain, address: trimmed, unit: CHAIN_UNITS[chain], ...sum };
}

/** Simple bounded-concurrency map (keeps AC7 batch queries polite). */
async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await worker(items[index]);
    }
  });
  await Promise.all(runners);
  return results;
}

export interface MetabotBalanceQueryInput {
  metabotIds?: number[];
  chains?: WalletQueryChain[];
  /** Per-request read options (e.g. MVC deep verification) from the tool. */
  options?: WalletQueryOptions;
}

/**
 * Balance entries for a set of local MetaBots. Each entry carries the bot's
 * three addresses and a snapshot per requested chain; per-chain fetch errors
 * land in `errors` instead of failing the whole batch.
 */
export async function getMetabotWalletBalances(
  store: MetabotStore,
  input: MetabotBalanceQueryInput,
  options: WalletQueryOptions = {},
): Promise<WalletBalanceQueryResult> {
  const mergedOptions: WalletQueryOptions = { ...input.options, ...options };
  const metabotIds = Array.isArray(input.metabotIds) ? input.metabotIds : [];
  const chains = (Array.isArray(input.chains) && input.chains.length > 0
    ? input.chains
    : WALLET_QUERY_CHAINS
  ).filter((chain) => WALLET_QUERY_CHAINS.includes(chain));

  const summaries = metabotIds.map((metabotId) => getMetabotAccountSummary(store, metabotId));
  const entries = await mapWithConcurrency(summaries, Math.max(1, Math.ceil(BATCH_CONCURRENCY / chains.length)), async (summary) => {
    const entry: MetabotWalletBalanceEntry = {
      metabot_id: summary.metabot_id,
      name: summary.name,
      addresses: {
        mvc: summary.mvc_address,
        btc: summary.btc_address,
        doge: summary.doge_address,
      },
      balances: {},
      errors: {},
    };
    await Promise.all(
      chains.map(async (chain) => {
        try {
          entry.balances[chain] = await getWalletBalanceSnapshot(
            chain,
            chain === 'btc' ? summary.btc_address : chain === 'doge' ? summary.doge_address : summary.mvc_address,
            mergedOptions,
          );
        } catch (error) {
          entry.errors[chain] = error instanceof Error ? error.message : String(error);
        }
      }),
    );
    return entry;
  });

  return { entries, queried_at: new Date().toISOString() };
}

const BALANCE_ERROR_PATTERN = /not enough balance|insufficient balance|余额不足|no utxo/i;

/** True when a chain-write/transfer error message is a funding failure. */
export function isBalanceRelatedError(message: string): boolean {
  return BALANCE_ERROR_PATTERN.test(String(message || ''));
}

/**
 * R3: given a balance-related failure message for a bot, append the bot's
 * current MVC balance (`have X sats`) and a `need ~Y sats` figure when the
 * caller can provide one (exact for transfers, estimated for pins). Never
 * throws: balance lookup failures degrade to the original message.
 */
export async function appendMvcBalanceHint(
  store: MetabotStore,
  metabotId: number,
  message: string,
  options: { needSats?: number; needIsEstimate?: boolean; fetchOptions?: WalletQueryOptions } = {},
): Promise<string> {
  const original = String(message || '');
  if (!isBalanceRelatedError(original)) return original;
  let hint: string;
  try {
    const summary = getMetabotAccountSummary(store, metabotId);
    const snapshot = await getWalletBalanceSnapshot('mvc', summary.mvc_address, options.fetchOptions);
    const have = snapshot.total_sats;
    let havePart = `insufficient balance: have ${have} sats (${(have / SATOSHI_PER_UNIT).toFixed(8)} SPACE)`;
    const needSats = Number(options.needSats);
    if (Number.isFinite(needSats) && needSats > 0) {
      havePart += `, need ${options.needIsEstimate === false ? '' : '~'}${Math.ceil(needSats)} sats`;
    }
    hint =
      `${havePart}; confirmed ${snapshot.confirmed_sats} sats / unconfirmed ${snapshot.unconfirmed_sats} sats at ${summary.mvc_address}`;
    const truth = snapshot.mvc_truth;
    if (truth?.verdict === 'degraded') {
      // The funding error may be the indexer, not an empty wallet: say so, or
      // the bot will report "funds are gone" on a broken read (2026-11-20).
      hint += `; WARNING the balance read is DEGRADED (${truth.reason || 'read path unreliable'}) — ` +
        'the wallet may NOT actually be empty; do not claim funds are spent/gone';
    }
  } catch {
    return original;
  }
  return `${original} [${hint}]`;
}

/**
 * R3 chokepoint wrapper: run a chain-write operation and, when it fails with
 * a funding error on the MVC network, re-throw the SAME error object with the
 * bot's current MVC balance appended to the message (original `error.data`,
 * e.g. feeAssist diagnostics, is preserved). Non-MVC networks and unrelated
 * errors pass through untouched. `estimateNeedSats` is injected by the host
 * (fee-rate aware); without it the hint reports `have` only.
 */
export async function withMvcBalanceHint<T>(
  store: MetabotStore,
  metabotId: number,
  network: string | undefined,
  run: () => Promise<T>,
  options: { estimateNeedSats?: () => number | undefined; fetchOptions?: WalletQueryOptions } = {},
): Promise<T> {
  try {
    return await run();
  } catch (error) {
    const normalizedNetwork = String(network || 'mvc').toLowerCase();
    if (normalizedNetwork !== 'mvc' && normalizedNetwork !== 'space') throw error;
    const message = error instanceof Error ? error.message : String(error);
    if (!isBalanceRelatedError(message)) throw error;
    let needSats: number | undefined;
    try {
      const estimate = options.estimateNeedSats?.();
      if (Number.isFinite(estimate ?? NaN) && (estimate ?? 0) > 0) needSats = estimate;
    } catch {
      needSats = undefined;
    }
    const enhanced = await appendMvcBalanceHint(store, metabotId, message, {
      needSats,
      needIsEstimate: true,
      fetchOptions: options.fetchOptions,
    });
    if (error instanceof Error && enhanced !== message) {
      error.message = enhanced;
    } else if (!(error instanceof Error)) {
      throw new Error(enhanced);
    }
    throw error;
  }
}
