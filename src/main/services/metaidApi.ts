/**
 * MetaID API helpers for main process: fetch MVC UTXOs and broadcast transactions.
 * Uses Metalet public API (no credential required for these endpoints).
 */
import { assertChainWriteAllowed } from '../libs/runtimeDataPaths';
import {
  fetchGatewayJson,
  resolveBroadcastRetryConfig,
  resolveBroadcastTimeoutMs,
} from '../libs/metaletGateway';
import { resolveBroadcastTxResult } from '../libs/mvcSpend';
import { fetchMvcUtxosResilient } from '../libs/mvcUtxoProvider';


const METALET_HOST = 'https://www.metalet.space';
const NET = 'livenet';

export type MvcUtxo = {
  flag?: string;
  address: string;
  txid: string;
  outIndex: number;
  value: number;
  height: number;
};

interface MetaletV4Response<T> {
  code: number;
  message?: string;
  data: T;
}

/**
 * Fetch MVC UTXOs for an address (paginated).
 */
export async function fetchMVCUtxos(
  address: string,
  useUnconfirmed = true
): Promise<MvcUtxo[]> {
  const normalizedAddress = String(address || '').trim();
  if (!normalizedAddress) return [];
  const utxos = await fetchMvcUtxosResilient({ address: normalizedAddress, net: NET });
  return utxos
    .filter((utxo) => utxo.satoshis >= 600 && (useUnconfirmed || utxo.height > 0))
    .map((utxo) => ({
      ...(utxo.flag ? { flag: utxo.flag } : {}),
      address: normalizedAddress,
      txid: utxo.txId,
      outIndex: utxo.outputIndex,
      value: utxo.satoshis,
      height: utxo.height,
    }));
}

/**
 * Broadcast a raw transaction to the MVC chain.
 */
export async function broadcastTx(rawTx: string): Promise<string> {
  assertChainWriteAllowed();
  const url = `${METALET_HOST}/wallet-api/v3/tx/broadcast`;
  const body = JSON.stringify({ chain: 'mvc', net: NET, rawTx });
  const timeoutMs = resolveBroadcastTimeoutMs(Buffer.byteLength(body, 'utf8'));
  const retryConfig = resolveBroadcastRetryConfig();
  const json = await fetchGatewayJson<MetaletV4Response<string>>({
    provider: 'Metalet',
    url,
    timeoutMs,
    attempts: retryConfig.attempts,
    retryDelaysMs: retryConfig.retryDelaysMs,
    init: {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
    },
  });
  return resolveBroadcastTxResult(rawTx, json);
}
