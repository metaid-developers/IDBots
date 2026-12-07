import {
  DEFAULT_UPSTREAM_RETRY_DELAY_MS,
  DEFAULT_UPSTREAM_TIMEOUT_MS,
  METALET_WALLET_API_HOST,
  MVC_OPEN_API_HOST,
  MVC_WALLET_API_NET,
  fetchMvcFundingUtxos,
  fetchMvcRawTxHex,
  fetchTextWithTimeoutAndRetry,
  isRetryableMvcUpstreamError,
  type MvcNftUpstreamOptions,
} from './mvcNftWorkerApi';

export {
  DEFAULT_UPSTREAM_RETRY_DELAY_MS,
  DEFAULT_UPSTREAM_TIMEOUT_MS,
  METALET_WALLET_API_HOST,
  MVC_OPEN_API_HOST,
  MVC_WALLET_API_NET,
  fetchMvcFundingUtxos,
  fetchMvcRawTxHex,
  isRetryableMvcUpstreamError,
};

/**
 * open-api-mvc is currently the only HTTP source for MVC FT UTXO lists
 * (metalet-service does not expose a /v4/mvc/address/contract/ft/utxo-list
 * route yet), so give FT UTXO fetches 3 bounded attempts per worker run to
 * absorb transient TCP/TLS resets (ECONNRESET / socket hang up) cleanly.
 */
export const DEFAULT_FT_UTXO_MAX_ATTEMPTS = 3;

export type MvcFtUpstreamOptions = MvcNftUpstreamOptions;

export interface MvcFtUnspentDetail {
  txId: string;
  outputIndex: number;
  tokenAddress: string;
  tokenAmount: string;
}

interface RawOpenApiFtUtxoRow {
  txid?: string;
  txId?: string;
  txIndex?: number | string;
  outputIndex?: number | string;
  outIndex?: number | string;
  address?: string;
  valueString?: string | number;
  tokenAmount?: string | number;
  value?: string | number;
}

function extractFtUtxoRows(payload: unknown): RawOpenApiFtUtxoRow[] | null {
  if (Array.isArray(payload)) {
    return payload as RawOpenApiFtUtxoRow[];
  }
  if (payload && typeof payload === 'object') {
    const obj = payload as { list?: unknown; data?: unknown };
    if (Array.isArray(obj.list)) {
      return obj.list as RawOpenApiFtUtxoRow[];
    }
    if (Array.isArray(obj.data)) {
      return obj.data as RawOpenApiFtUtxoRow[];
    }
    if (obj.data && typeof obj.data === 'object' && Array.isArray((obj.data as { list?: unknown }).list)) {
      return (obj.data as { list: RawOpenApiFtUtxoRow[] }).list;
    }
  }
  return null;
}

export async function fetchFtUnspentsViaOpenApi(
  target: { codehash: string; genesis: string; address: string; size?: number },
  options: MvcFtUpstreamOptions = {},
): Promise<MvcFtUnspentDetail[]> {
  const openApiHost = (options.openApiHost ?? MVC_OPEN_API_HOST).replace(/\/+$/, '');
  const codehash = String(target.codehash || '').trim();
  const genesis = String(target.genesis || '').trim();
  const address = String(target.address || '').trim();
  if (!codehash || !genesis || !address) {
    throw new Error('codehash, genesis, and address are required for FT UTXO lookup');
  }

  const url =
    `${openApiHost}/contract/ft/address/${encodeURIComponent(address)}/utxo` +
    `?codeHash=${encodeURIComponent(codehash)}&genesis=${encodeURIComponent(genesis)}`;

  const bodyText = await fetchTextWithTimeoutAndRetry(url, undefined, {
    ...options,
    maxAttempts: options.maxAttempts ?? DEFAULT_FT_UTXO_MAX_ATTEMPTS,
  });

  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`open-api-mvc FT UTXO response is not valid JSON (${url}): ${msg}`);
  }

  const rows = extractFtUtxoRows(parsed);
  if (!rows) {
    throw new Error(`open-api-mvc FT UTXO response had unexpected shape (${url})`);
  }

  const normalized: MvcFtUnspentDetail[] = [];
  for (const row of rows) {
    const txId = String(row.txid ?? row.txId ?? '').trim();
    const outputIndex = Number(row.txIndex ?? row.outputIndex ?? row.outIndex);
    const tokenAmount = String(row.valueString ?? row.tokenAmount ?? row.value ?? '').trim();
    const tokenAddress = String(row.address ?? address).trim() || address;
    if (
      !/^[0-9a-f]{64}$/i.test(txId)
      || !Number.isInteger(outputIndex)
      || outputIndex < 0
      || !/^\d+$/.test(tokenAmount)
    ) {
      continue;
    }
    normalized.push({
      txId,
      outputIndex,
      tokenAddress,
      tokenAmount,
    });
  }

  return normalized;
}

export function createResilientMvcFtApiMethods(config: MvcFtUpstreamOptions = {}) {
  const rawTxCache = new Map<string, string>();
  const ftUnspentsCache = new Map<string, MvcFtUnspentDetail[]>();

  const getRawTxData = async (txid: string): Promise<string> => {
    return await fetchMvcRawTxHex(txid, {
      ...config,
      cache: rawTxCache,
    });
  };

  const getFungibleTokenUnspents = async (
    codehash: string,
    genesis: string,
    address: string,
    size?: number,
  ): Promise<MvcFtUnspentDetail[]> => {
    const cacheKey = `${String(codehash || '').trim().toLowerCase()}:${String(genesis || '').trim().toLowerCase()}:${String(address || '').trim()}`;
    const cached = ftUnspentsCache.get(cacheKey);
    if (cached) {
      return cached.map((item) => ({ ...item }));
    }

    const utxos = await fetchFtUnspentsViaOpenApi(
      { codehash, genesis, address, size },
      config,
    );
    config.logStep?.('Resolved MVC FT UTXOs via resilient open-api-mvc', {
      codehash,
      genesis,
      address,
      count: utxos.length,
    });
    ftUnspentsCache.set(cacheKey, utxos);
    return utxos.map((item) => ({ ...item }));
  };

  return {
    rawTxCache,
    ftUnspentsCache,
    getRawTxData,
    getFungibleTokenUnspents,
  };
}

export function attachResilientMvcFtApi(
  ftManager: { api?: object },
  config: MvcFtUpstreamOptions = {},
) {
  const methods = createResilientMvcFtApiMethods(config);
  if (ftManager && ftManager.api && typeof ftManager.api === 'object') {
    const apiTarget = ftManager.api as Record<string, unknown>;
    apiTarget.getRawTxData = methods.getRawTxData;
    apiTarget.getFungibleTokenUnspents = methods.getFungibleTokenUnspents;
  }
  return methods;
}
