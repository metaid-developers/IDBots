/**
 * Resilient MVC standard-UTXO provider.
 *
 * Metalet wallet-api (/wallet-api/v4/mvc/address/utxo-list) is the primary
 * source; when it fails (HTML challenge/5xx/network), fall back to
 * open-api-mvc (/address/{address}/utxo, the same source meta-contract's
 * APIMVC client uses). Both sources go through fetchGatewayJson so neither can
 * turn an HTML gateway page into a raw JSON SyntaxError, and both requests
 * carry the IDBots User-Agent for provider-side attribution/allowlisting.
 */

import {
  DEFAULT_METALET_HOST,
  DEFAULT_OPEN_API_MVC_HOST,
  GatewayJsonError,
  fetchGatewayJson,
  isGatewayHtmlResponseError,
  normalizeGatewayErrorForUser,
} from './metaletGateway';

export interface MvcUtxoProviderUtxo {
  txId: string;
  outputIndex: number;
  satoshis: number;
  address: string;
  height: number;
  flag?: string;
}

export interface FetchMvcUtxosInput {
  address: string;
  net?: 'livenet';
  fetchImpl?: typeof fetch;
  attempts?: number;
  retryDelaysMs?: readonly number[];
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
  metaletBaseUrl?: string;
  openApiBaseUrl?: string;
  /** Injectable logger for fallback diagnostics; defaults to console.warn. */
  onFallback?: (info: { primaryError: unknown; message: string }) => void;
}

function normalizeBaseUrl(value: unknown, fallback: string): string {
  const text = String(value ?? '').trim();
  return (text || fallback).replace(/\/+$/, '');
}

function textValue(value: unknown): string {
  return typeof value === 'string' ? value.trim() : value == null ? '' : String(value).trim();
}

function normalizeUtxoRow(raw: unknown, fallbackAddress: string): MvcUtxoProviderUtxo | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  const txId = textValue(record.txid ?? record.txId).toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(txId)) return null;
  const outputIndex = Number(record.outIndex ?? record.outputIndex ?? record.vout);
  const satoshis = Number(record.value ?? record.satoshi ?? record.satoshis);
  if (!Number.isInteger(outputIndex) || outputIndex < 0) return null;
  if (!Number.isFinite(satoshis) || satoshis <= 0) return null;
  const rawHeight = Number(record.height);
  const height = Number.isFinite(rawHeight) ? rawHeight : -1;
  const flag = textValue(record.flag);
  return {
    txId,
    outputIndex,
    satoshis,
    address: textValue(record.address) || fallbackAddress,
    height,
    ...(flag ? { flag } : {}),
  };
}

function readApiErrorMessage(json: unknown): string {
  if (!json || typeof json !== 'object') return '';
  const record = json as Record<string, unknown>;
  return textValue(record.message ?? record.msg ?? record.error ?? record.errorMessage);
}

function readEnvelopeCode(json: unknown): number | undefined {
  if (!json || typeof json !== 'object' || Array.isArray(json)) return undefined;
  const value = (json as Record<string, unknown>).code;
  if (value === undefined || value === null || value === '') return undefined;
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : undefined;
}

async function fetchMetaletUtxos(input: FetchMvcUtxosInput, address: string, net: string): Promise<MvcUtxoProviderUtxo[]> {
  const baseUrl = normalizeBaseUrl(input.metaletBaseUrl, process.env.IDBOTS_METALET_API_BASE || DEFAULT_METALET_HOST);
  const all: MvcUtxoProviderUtxo[] = [];
  const seenFlags = new Set<string>();
  let flag: string | undefined;
  while (true) {
    const params = new URLSearchParams({ address, net, ...(flag ? { flag } : {}) });
    const url = `${baseUrl}/wallet-api/v4/mvc/address/utxo-list?${params}`;
    const json = await fetchGatewayJson<unknown>({
      provider: 'Metalet',
      url,
      fetchImpl: input.fetchImpl,
      attempts: input.attempts,
      retryDelaysMs: input.retryDelaysMs,
      sleep: input.sleep,
      timeoutMs: input.timeoutMs,
    });
    const code = readEnvelopeCode(json);
    if (code !== undefined && code !== 0) {
      const message = readApiErrorMessage(json) || `code ${code}`;
      throw new GatewayJsonError({
        code: 'GATEWAY_API_ERROR',
        provider: 'Metalet',
        url,
        retryable: false,
        message: `Metalet API error (code ${code}) for ${new URL(baseUrl).host}/wallet-api/v4/mvc/address/utxo-list: ${message}`,
      });
    }
    const data = json && typeof json === 'object' ? (json as { data?: unknown }).data : undefined;
    const list = data && typeof data === 'object' && Array.isArray((data as { list?: unknown }).list)
      ? (data as { list: unknown[] }).list
      : [];
    if (list.length === 0) break;
    for (const row of list) {
      const normalized = normalizeUtxoRow(row, address);
      if (normalized) all.push(normalized);
    }
    const lastRow = list[list.length - 1];
    const lastFlag = lastRow && typeof lastRow === 'object'
      ? textValue((lastRow as Record<string, unknown>).flag)
      : '';
    if (!lastFlag || lastFlag === '0' || seenFlags.has(lastFlag)) break;
    seenFlags.add(lastFlag);
    flag = lastFlag;
  }
  return all;
}

async function fetchOpenApiMvcUtxos(input: FetchMvcUtxosInput, address: string): Promise<MvcUtxoProviderUtxo[]> {
  const baseUrl = normalizeBaseUrl(input.openApiBaseUrl, process.env.IDBOTS_OPEN_API_MVC_BASE || DEFAULT_OPEN_API_MVC_HOST);
  const all: MvcUtxoProviderUtxo[] = [];
  const seenOutpoints = new Set<string>();
  const seenFlags = new Set<string>();
  let flag: string | undefined;
  const maxPages = 50;
  for (let page = 0; page < maxPages; page += 1) {
    const query = flag ? `?flag=${encodeURIComponent(flag)}` : '';
    const url = `${baseUrl}/address/${encodeURIComponent(address)}/utxo${query}`;
    const json = await fetchGatewayJson<unknown>({
      provider: 'open-api-mvc',
      url,
      fetchImpl: input.fetchImpl,
      attempts: input.attempts != null ? Math.min(Math.max(1, Math.trunc(Number(input.attempts))), 2) : 2,
      retryDelaysMs: input.retryDelaysMs,
      sleep: input.sleep,
      timeoutMs: input.timeoutMs,
    });
    const code = readEnvelopeCode(json);
    if (code !== undefined && code !== 0) {
      const message = readApiErrorMessage(json) || `code ${code}`;
      throw new GatewayJsonError({
        code: 'GATEWAY_API_ERROR',
        provider: 'open-api-mvc',
        url,
        retryable: false,
        message: `open-api-mvc API error (code ${code}) for ${url.replace(/[?#].*$/, '')}: ${message}`,
      });
    }
    const data = json && typeof json === 'object' ? (json as { data?: unknown }).data : undefined;
    const rows = Array.isArray(json)
      ? json
      : Array.isArray(data)
        ? data
        : data && typeof data === 'object' && Array.isArray((data as { list?: unknown }).list)
          ? (data as { list: unknown[] }).list
          : [];
    for (const row of rows) {
      const normalized = normalizeUtxoRow(row, address);
      if (!normalized) continue;
      const key = `${normalized.txId}:${normalized.outputIndex}`;
      if (seenOutpoints.has(key)) continue;
      seenOutpoints.add(key);
      all.push(normalized);
    }
    const lastRow = rows[rows.length - 1];
    const lastFlag = lastRow && typeof lastRow === 'object'
      ? textValue((lastRow as Record<string, unknown>).flag)
      : '';
    if (!lastFlag || lastFlag === '0' || seenFlags.has(lastFlag)) break;
    seenFlags.add(lastFlag);
    flag = lastFlag;
  }
  return all;
}
export async function fetchMvcUtxosResilient(input: FetchMvcUtxosInput): Promise<MvcUtxoProviderUtxo[]> {
  const address = String(input.address || '').trim();
  if (!address) return [];
  const net = input.net || 'livenet';
  let primaryError: unknown = null;
  try {
    return await fetchMetaletUtxos(input, address, net);
  } catch (error) {
    primaryError = error;
  }

  const primaryMessage = normalizeGatewayErrorForUser(primaryError);
  const logFallback = input.onFallback ?? ((info: { primaryError: unknown; message: string }) => {
    console.warn(`[mvcUtxoProvider] Metalet UTXO lookup failed; falling back to open-api-mvc: ${info.message}`);
  });
  try {
    logFallback({ primaryError, message: primaryMessage });
  } catch {
    // diagnostics must never break the fallback
  }

  try {
    return await fetchOpenApiMvcUtxos(input, address);
  } catch (fallbackError) {
    const fallbackMessage = normalizeGatewayErrorForUser(fallbackError);
    const combined = new Error(
      `MVC UTXO lookup failed on both providers. Metalet: ${primaryMessage} | open-api-mvc: ${fallbackMessage}`,
    ) as Error & {
      code?: string;
      retryable?: boolean;
      primaryError?: unknown;
      fallbackError?: unknown;
      htmlGateway?: boolean;
    };
    combined.code = 'MVC_UTXO_UNAVAILABLE';
    combined.retryable = true;
    combined.primaryError = primaryError;
    combined.fallbackError = fallbackError;
    combined.htmlGateway = isGatewayHtmlResponseError(primaryError) || isGatewayHtmlResponseError(fallbackError);
    throw combined;
  }
}

export const __mvcUtxoProviderTestHooks = {
  normalizeUtxoRow,
  fetchMetaletUtxos,
  fetchOpenApiMvcUtxos,
};
