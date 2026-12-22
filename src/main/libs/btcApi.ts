/**
 * BTC network API: fetch UTXOs, balance, raw tx, and broadcast.
 * Uses Metalet first, then falls back to mempool.space when the public BTC
 * provider is slow or returning transient backend errors.
 */

import { freshGetUrlAndInit } from '../services/freshFetch';
import {
  getBtcOutpointKey,
  hasProtectedBtcAssetMetadata,
  isBtcSpendableSats,
  isSafePlainBtcUtxo,
} from '../services/btcSpendPolicy';
import { assertChainWriteAllowed } from './runtimeDataPaths';
import { fetchGatewayJson } from './metaletGateway';

const METALET_HOST = 'https://www.metalet.space';
const MEMPOOL_HOST = 'https://mempool.space';
const NET = 'livenet';
const DEFAULT_METALET_TIMEOUT_MS = 1_500;

export interface BtcUTXO {
  txId: string;
  outputIndex: number;
  satoshis: number;
  address: string;
  rawTx?: string;
  confirmed?: boolean;
}

export interface BtcBalanceSnapshot {
  totalSatoshis: number;
  confirmedSatoshis: number;
  unconfirmedSatoshis: number;
}

export interface BtcApiOptions {
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  preferMempool?: boolean;
  protectedOutpoints?: ReadonlySet<string>;
}

export interface BtcUtxoInventory {
  spendableUtxos: BtcUTXO[];
  protectedUtxos: BtcUTXO[];
  preferMempool: boolean;
}

export interface ProtectedMrc20OutpointsResult {
  outpoints: Set<string>;
  verified: boolean;
  mrc20TickCount: number;
}

function debugLog(msg: string): void {
  try {
    process.stderr.write(`[btc-api] ${msg}\n`);
  } catch { /* noop */ }
}

function getErrorMessage(error: unknown): string {
  if (error != null && typeof error === 'object' && 'message' in error && typeof (error as Error).message === 'string') {
    return (error as Error).message;
  }
  return String(error ?? '');
}

function isRetryableBtcProviderError(error: unknown): boolean {
  const normalized = getErrorMessage(error).toLowerCase();
  return (
    normalized.includes('higun request error')
    || normalized.includes('rpc error')
    || normalized.includes('timeout')
    || normalized.includes('timed out')
    || normalized.includes('fetch failed')
    || normalized.includes('failed to fetch')
    || normalized.includes('network error')
    || normalized.includes('networkerror')
  );
}

function resolveTimeoutMs(timeoutMs?: number): number {
  return Number.isFinite(timeoutMs) && Number(timeoutMs) > 0
    ? Math.floor(Number(timeoutMs))
    : DEFAULT_METALET_TIMEOUT_MS;
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  options: Pick<BtcApiOptions, 'timeoutMs' | 'fetchImpl'> = {},
): Promise<Response> {
  const controller = new AbortController();
  const timeoutMs = resolveTimeoutMs(options.timeoutMs);
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  const fetchImpl = options.fetchImpl ?? fetch;
  const freshRequest = freshGetUrlAndInit(url, init);
  try {
    return await fetchImpl(freshRequest.url, {
      ...freshRequest.init,
      signal: controller.signal,
    });
  } catch (error) {
    if (controller.signal.aborted) {
      throw new Error(`request timeout after ${timeoutMs}ms`);
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

async function metaletV3Get<T>(
  path: string,
  params: Record<string, string>,
  options: Pick<BtcApiOptions, 'timeoutMs' | 'fetchImpl'> = {},
): Promise<T> {
  const search = new URLSearchParams({ ...params, net: NET });
  const url = `${METALET_HOST}/wallet-api/v3${path}?${search}`;
  const json = await fetchGatewayJson<{ code?: number; message?: string; data?: T }>({
    provider: 'Metalet',
    url,
    attempts: 1,
    timeoutMs: Math.max(resolveTimeoutMs(options.timeoutMs), 3_000),
    fetchImpl: ((requestUrl: string, init?: RequestInit) =>
      fetchWithTimeout(requestUrl, init ?? {}, options)) as typeof fetch,
  });
  if (json?.code !== 0 && json?.code != null) {
    throw new Error(json?.message || 'Metalet API error');
  }
  return (json?.data ?? json) as T;
}

async function metaletV3Post<T>(path: string, body: Record<string, unknown>): Promise<T> {
  const url = `${METALET_HOST}/wallet-api/v3${path}`;
  const json = await fetchGatewayJson<{ code?: number; message?: string; data?: T }>({
    provider: 'Metalet',
    url,
    // Broadcasts are not idempotent at the response level: a retry after an
    // ambiguous timeout could resubmit an already-accepted tx and surface an
    // "already known" error. Submit once and let the caller reconcile.
    attempts: 1,
    init: {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...body, net: NET }),
    },
  });
  if (json?.code !== 0 && json?.code != null) {
    throw new Error(json?.message || `Broadcast failed (code=${json?.code})`);
  }
  return (json?.data ?? json) as T;
}

async function mempoolGetJson<T>(path: string, fetchImpl: typeof fetch = fetch): Promise<T> {
  const url = `${MEMPOOL_HOST}/api${path}`;
  const freshRequest = freshGetUrlAndInit(url);
  const res = await fetchImpl(freshRequest.url, freshRequest.init);
  if (!res.ok) {
    throw new Error(`mempool request failed (${res.status})`);
  }
  return await res.json() as T;
}

async function mempoolGetText(path: string, fetchImpl: typeof fetch = fetch): Promise<string> {
  const url = `${MEMPOOL_HOST}/api${path}`;
  const freshRequest = freshGetUrlAndInit(url);
  const res = await fetchImpl(freshRequest.url, freshRequest.init);
  if (!res.ok) {
    throw new Error(`mempool request failed (${res.status})`);
  }
  return await res.text();
}

type RawBtcUtxoRecord = {
  txId?: string;
  txid?: string;
  outputIndex?: number;
  vout?: number;
  satoshis?: number;
  value?: number;
  address?: string;
  confirmed?: boolean;
  status?: { confirmed?: boolean };
  [key: string]: unknown;
};

function unwrapUtxoList(raw: unknown): RawBtcUtxoRecord[] {
  if (Array.isArray(raw)) return raw as RawBtcUtxoRecord[];
  if (raw && typeof raw === 'object' && Array.isArray((raw as { list?: unknown }).list)) {
    return (raw as { list: RawBtcUtxoRecord[] }).list;
  }
  return [];
}

function partitionBtcUtxos(
  rawList: unknown,
  address: string,
  protectedOutpoints?: ReadonlySet<string>,
): { spendableUtxos: BtcUTXO[]; protectedUtxos: BtcUTXO[] } {
  const safeAll: BtcUTXO[] = [];
  const protectedUtxos: BtcUTXO[] = [];

  for (const raw of unwrapUtxoList(rawList)) {
    const txId = String(raw?.txId || raw?.txid || '').trim();
    const outputIndex = Number.isInteger(raw?.outputIndex) ? Number(raw.outputIndex) : Number(raw?.vout);
    const satoshis = Number(raw?.satoshis ?? raw?.value ?? 0);
    if (!/^[0-9a-f]{64}$/i.test(txId) || !Number.isInteger(outputIndex) || outputIndex < 0) {
      continue;
    }
    const normalized: BtcUTXO = {
      txId,
      outputIndex,
      satoshis,
      address: String(raw?.address || address),
      confirmed: typeof raw?.confirmed === 'boolean'
        ? raw.confirmed
        : typeof raw?.status?.confirmed === 'boolean'
          ? raw.status.confirmed
          : undefined,
    };

    // Metalet e266b9c + explicit protected-asset defense:
    // Exclude <1000 sat carriers (MRC20 / BRC20 / Pin), inline inscription
    // markers, and explicitly identified protected outpoints (e.g. MRC20 UTXOs).
    const isProtected =
      !isBtcSpendableSats(satoshis)
      || hasProtectedBtcAssetMetadata(raw)
      || !isSafePlainBtcUtxo(normalized, protectedOutpoints);

    if (isProtected) {
      if (Number.isFinite(satoshis) && satoshis > 0) {
        protectedUtxos.push(normalized);
      }
      continue;
    }

    safeAll.push(normalized);
  }

  const confirmed = safeAll.filter((utxo) => utxo.confirmed !== false);
  return {
    spendableUtxos: confirmed.length > 0 ? confirmed : safeAll,
    protectedUtxos,
  };
}

function normalizeBtcUtxos(
  list: RawBtcUtxoRecord[],
  address: string,
  protectedOutpoints?: ReadonlySet<string>,
): BtcUTXO[] {
  return partitionBtcUtxos(list, address, protectedOutpoints).spendableUtxos;
}

function hasPositiveAmountText(raw: unknown): boolean {
  const num = Number(String(raw ?? '').trim());
  return Number.isFinite(num) && num > 0;
}

function isNoDataFoundError(error: unknown): boolean {
  return getErrorMessage(error).toLowerCase().includes('no data found');
}

/**
 * Query Metalet's MRC20 endpoints to collect every outpoint (`txid:vout`)
 * carrying MRC20 assets on `address`, so plain BTC max-estimation and sends
 * never spend an MRC20 UTXO even if it holds >= 1000 satoshis.
 *
 * Fail-closed when `balance-list` confirms the address holds MRC20 tokens and
 * fetching any tick's UTXOs fails. Soft-falls back to the <1000 sat carrier
 * floor when `balance-list` itself is unavailable (e.g. Metalet outage).
 */
export async function fetchProtectedMrc20Outpoints(
  address: string,
  options: Pick<BtcApiOptions, 'timeoutMs' | 'fetchImpl'> = {},
): Promise<ProtectedMrc20OutpointsResult> {
  const trimmed = String(address || '').trim();
  if (!trimmed) {
    return { outpoints: new Set(), verified: true, mrc20TickCount: 0 };
  }

  const requestOptions: Pick<BtcApiOptions, 'timeoutMs' | 'fetchImpl'> = {
    ...options,
    timeoutMs: options.timeoutMs ?? 2_500,
  };

  let rawBalanceRows: Array<{
    mrc20Id?: string;
    balance?: string;
    unsafeBalance?: string;
    pendingInBalance?: string;
    pendingOutBalance?: string;
  }> = [];

  try {
    const res = await metaletV3Get<{ list?: typeof rawBalanceRows } | typeof rawBalanceRows>(
      '/mrc20/address/balance-list',
      {
        address: trimmed,
        cursor: '0',
        size: '1000',
        source: 'mrc20-v2',
      },
      requestOptions,
    );
    rawBalanceRows = Array.isArray(res) ? res : Array.isArray(res?.list) ? res.list : [];
  } catch (error) {
    if (isNoDataFoundError(error)) {
      return { outpoints: new Set(), verified: true, mrc20TickCount: 0 };
    }
    debugLog(`MRC20 balance-list unavailable for ${trimmed}, relying on 1000-sat carrier floor: ${getErrorMessage(error)}`);
    return { outpoints: new Set(), verified: false, mrc20TickCount: 0 };
  }

  const tickIds = Array.from(new Set(
    rawBalanceRows
      .filter((row) => {
        const id = String(row?.mrc20Id || '').trim();
        if (!id) return false;
        const hasAnyBalanceField =
          row?.balance !== undefined
          || row?.unsafeBalance !== undefined
          || row?.pendingInBalance !== undefined;
        if (!hasAnyBalanceField) return true;
        return (
          hasPositiveAmountText(row?.balance)
          || hasPositiveAmountText(row?.unsafeBalance)
          || hasPositiveAmountText(row?.pendingInBalance)
        );
      })
      .map((row) => String(row.mrc20Id || '').trim()),
  ));

  if (tickIds.length === 0) {
    return { outpoints: new Set(), verified: true, mrc20TickCount: 0 };
  }

  const outpoints = new Set<string>();
  const batchSize = 4;
  for (let i = 0; i < tickIds.length; i += batchSize) {
    const batch = tickIds.slice(i, i + batchSize);
    const results = await Promise.all(
      batch.map(async (tickId) => {
        try {
          const res = await metaletV3Get<{ list?: RawBtcUtxoRecord[] } | RawBtcUtxoRecord[]>(
            '/mrc20/address/utxo',
            {
              address: trimmed,
              tickId,
              source: 'mrc20-v2',
            },
            requestOptions,
          );
          return unwrapUtxoList(res);
        } catch (error) {
          if (isNoDataFoundError(error)) {
            return [] as RawBtcUtxoRecord[];
          }
          throw new Error(
            `Failed to verify protected MRC20 UTXOs for tick ${tickId}; refusing plain BTC transfer to protect MRC20 assets (${getErrorMessage(error)})`,
          );
        }
      }),
    );

    for (const utxos of results) {
      for (const utxo of utxos) {
        const txId = String(utxo?.txId || utxo?.txid || '').trim();
        const outputIndex = Number.isInteger(utxo?.outputIndex) ? Number(utxo.outputIndex) : Number(utxo?.vout);
        if (/^[0-9a-f]{64}$/i.test(txId) && Number.isInteger(outputIndex) && outputIndex >= 0) {
          outpoints.add(getBtcOutpointKey(txId, outputIndex));
        }
      }
    }
  }

  return {
    outpoints,
    verified: true,
    mrc20TickCount: tickIds.length,
  };
}

export async function fetchBtcBalance(
  address: string,
  options: Pick<BtcApiOptions, 'timeoutMs' | 'fetchImpl'> = {},
): Promise<BtcBalanceSnapshot> {
  try {
    const data = await metaletV3Get<{
      balance?: number;
      safeBalance?: number;
      pendingBalance?: number;
    }>('/address/btc-balance', { address }, options);
    return {
      totalSatoshis: Math.max(0, Math.round(Number(data?.balance || 0) * 1e8)),
      confirmedSatoshis: Math.max(0, Math.round(Number(data?.safeBalance ?? data?.balance ?? 0) * 1e8)),
      unconfirmedSatoshis: Math.round(Number(data?.pendingBalance || 0) * 1e8),
    };
  } catch (error) {
    if (!isRetryableBtcProviderError(error)) {
      throw error;
    }
    debugLog(`falling back to mempool balance for ${address}: ${getErrorMessage(error)}`);
    const utxos = await mempoolGetJson<Array<{
      value: number;
      status?: { confirmed?: boolean };
    }>>(`/address/${address}/utxo`, options.fetchImpl ?? fetch);
    const confirmedSatoshis = (Array.isArray(utxos) ? utxos : [])
      .filter((utxo) => utxo?.status?.confirmed !== false)
      .reduce((sum, utxo) => sum + Number(utxo?.value || 0), 0);
    const unconfirmedSatoshis = (Array.isArray(utxos) ? utxos : [])
      .filter((utxo) => utxo?.status?.confirmed === false)
      .reduce((sum, utxo) => sum + Number(utxo?.value || 0), 0);
    return {
      totalSatoshis: Math.max(0, confirmedSatoshis + unconfirmedSatoshis),
      confirmedSatoshis,
      unconfirmedSatoshis,
    };
  }
}

export async function fetchBtcUtxoInventory(
  address: string,
  options: BtcApiOptions = {},
): Promise<BtcUtxoInventory> {
  let rawList: unknown;
  let preferMempool = Boolean(options.preferMempool);

  if (preferMempool) {
    rawList = await mempoolGetJson<RawBtcUtxoRecord[]>(
      `/address/${address}/utxo`,
      options.fetchImpl ?? fetch,
    );
  } else {
    try {
      rawList = await metaletV3Get<RawBtcUtxoRecord[] | { list?: RawBtcUtxoRecord[] }>(
        '/address/btc-utxo',
        { address, unconfirmed: '1' },
        options,
      );
    } catch (error) {
      if (!isRetryableBtcProviderError(error)) {
        throw error;
      }
      preferMempool = true;
      debugLog(`falling back to mempool utxos for ${address}: ${getErrorMessage(error)}`);
      rawList = await mempoolGetJson<RawBtcUtxoRecord[]>(
        `/address/${address}/utxo`,
        options.fetchImpl ?? fetch,
      );
    }
  }

  const { spendableUtxos, protectedUtxos } = partitionBtcUtxos(
    rawList,
    address,
    options.protectedOutpoints,
  );
  return {
    spendableUtxos,
    protectedUtxos,
    preferMempool,
  };
}

export async function fetchBtcUtxos(
  address: string,
  needRawTx = false,
  options: BtcApiOptions = {},
): Promise<BtcUTXO[]> {
  const { spendableUtxos, preferMempool } = await fetchBtcUtxoInventory(address, options);

  if (needRawTx) {
    for (const utxo of spendableUtxos) {
      utxo.rawTx = await fetchBtcTxHex(utxo.txId, {
        ...options,
        preferMempool,
      });
    }
  }

  return spendableUtxos;
}

export async function fetchBtcTxHex(
  txId: string,
  options: BtcApiOptions = {},
): Promise<string> {
  if (!options.preferMempool) {
    try {
      const res = await metaletV3Get<{ rawTx?: string; hex?: string }>(
        '/tx/raw',
        {
          txId,
          chain: 'btc',
        },
        options,
      );
      return res?.rawTx ?? res?.hex ?? '';
    } catch (error) {
      if (!isRetryableBtcProviderError(error)) {
        throw error;
      }
      debugLog(`falling back to mempool raw tx for ${txId}: ${getErrorMessage(error)}`);
    }
  }

  return await mempoolGetText(`/tx/${txId}/hex`, options.fetchImpl ?? fetch);
}

export async function broadcastBtcTx(rawTx: string): Promise<string> {
  assertChainWriteAllowed();
  const txId = await metaletV3Post<string>('/tx/broadcast', {
    chain: 'btc',
    rawTx,
  });
  if (!txId || typeof txId !== 'string') {
    throw new Error(`BTC broadcast returned invalid txId: ${JSON.stringify(txId)}`);
  }
  debugLog(`broadcast txId=${txId}`);
  return txId;
}
