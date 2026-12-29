import { mvc } from 'meta-contract';
import {
  fetchMvcRawTxHex,
  fetchNftSellOutpointViaOpenApi,
  fetchNftUtxoDetailViaOpenApi,
  findHeldNftUtxoViaMetalet,
  type MvcNftUpstreamOptions,
} from './mvcNftWorkerApi';
import { getNftQueryGenesis, isNftScript, parseNftDataPart } from './mvc-nft-market-v2/nftProto';
import { normalizeTxid } from './mvc-nft-market-v2/tx';
import type { LockedNftLocator, MarketV2ChainReader } from './mvc-nft-market-v2';

/**
 * Chain reads for the Market V2 builders, on the MVC hosts IDBots already
 * uses (Metalet wallet-api v4 with open-api-mvc as fallback). Only raw txs,
 * NFT UTXO locations and listing outpoints are fetched here; every fact that
 * goes into a transaction (seller, ask, platform fee, NFT identity) is parsed
 * from the on-chain script by the builder.
 */

export interface MarketV2NftTarget {
  codehash: string;
  /**
   * Collection genesis in either form: the indexer genesis
   * (hash160(genesisHash || sensibleID), what NFT holdings rows carry) or the
   * raw on-chain genesisHash (what Metalet sell rows and listing scripts
   * carry). Both are accepted everywhere and proven against the chain script.
   */
  genesis: string;
  tokenIndex: string;
}

function logError(options: MvcNftUpstreamOptions, message: string, error: unknown): void {
  const detail = error && typeof error === 'object' && 'message' in error ? String((error as Error).message) : String(error);
  options.logStep?.(message, { error: detail });
}

/** Raw-tx reader over Metalet tx/raw with the open-api-mvc fallback, cached per instance. */
export function createMarketV2ChainReader(options: MvcNftUpstreamOptions = {}): MarketV2ChainReader {
  const cache = new Map<string, string>();
  return {
    getRawTxHex: async (txid: string) => {
      const key = normalizeTxid(txid);
      return await fetchMvcRawTxHex(key, { ...options, cache });
    },
  };
}

/**
 * Where does one NFT currently sit? Metalet v4 at `holderAddress` first when
 * the holder is known, then the token-scoped open-api-mvc endpoint (which only
 * knows the indexer genesis form).
 */
export async function locateNftV3Utxo(
  options: MvcNftUpstreamOptions,
  target: MarketV2NftTarget,
  holderAddress?: string,
): Promise<{ txId: string; outputIndex: number } | null> {
  const holder = String(holderAddress || '').trim();
  if (holder) {
    try {
      const found = await findHeldNftUtxoViaMetalet(holder, target, options);
      if (found) return { txId: found.txId, outputIndex: found.outputIndex };
    } catch (error) {
      logError(options, 'Metalet v4 NFT UTXO lookup failed; trying open-api-mvc', error);
    }
  }
  const detail = await fetchNftUtxoDetailViaOpenApi(target, options);
  return detail ? { txId: detail.txId, outputIndex: detail.outputIndex } : null;
}

export interface ResolvedMarketV2Listing {
  listing: { txId: string; outputIndex: number };
  /** Raw on-chain genesisHash the listing is keyed by (read from an NFT script). */
  rawGenesisHash: string;
}

/**
 * Find the live listing of a token from codehash + genesis + tokenIndex alone.
 * The sell-utxo endpoint is keyed by the RAW on-chain genesisHash, so:
 *  1. a genesis already in that form (Metalet sell rows carry it) is tried
 *     directly — no NFT lookup needed;
 *  2. otherwise it is the indexer form: the NFT is located, its script is read
 *     and the raw genesisHash comes from there.
 * Returns null when the token has no listing. The builder still has to prove
 * the NFT is locked inside this listing.
 */
export async function resolveMarketV2ListingForToken(
  options: MvcNftUpstreamOptions,
  target: MarketV2NftTarget,
): Promise<ResolvedMarketV2Listing | null> {
  const codehash = String(target.codehash || '').trim().toLowerCase();
  const genesis = String(target.genesis || '').trim().toLowerCase();
  const tokenIndex = String(target.tokenIndex || '').trim();

  const direct = genesis
    ? await fetchNftSellOutpointViaOpenApi({ codehash, genesisHash: genesis, tokenIndex }, options)
    : null;
  if (direct) {
    return { listing: { txId: direct.txId, outputIndex: direct.outputIndex }, rawGenesisHash: genesis };
  }

  const nftUtxo = await locateNftV3Utxo(options, { codehash, genesis, tokenIndex });
  if (!nftUtxo) return null;

  const nftTx = new mvc.Transaction(await createMarketV2ChainReader(options).getRawTxHex(nftUtxo.txId));
  const script = nftTx.outputs[nftUtxo.outputIndex]?.script.toBuffer();
  if (!script || !isNftScript(script)) {
    throw new Error(`Unsupported NFT codehash ${codehash}; Market V2 requires NFT v3`);
  }
  const data = parseNftDataPart(script);
  const genesisHash = data.genesisHash.toString('hex');
  // The indexer may answer with another token of the same codehash; never
  // resolve a listing on a token that is not the one asked for.
  if (data.tokenIndex !== BigInt(tokenIndex)) {
    throw new Error(`NFT token index mismatch (expected ${tokenIndex}, on-chain token is ${data.tokenIndex})`);
  }
  if (genesis && genesis !== getNftQueryGenesis(script) && genesis !== genesisHash) {
    throw new Error(`NFT genesis mismatch (expected ${genesis}, on-chain token is ${getNftQueryGenesis(script)})`);
  }

  const sell = await fetchNftSellOutpointViaOpenApi({ codehash, genesisHash, tokenIndex }, options);
  if (!sell) return null;
  return { listing: { txId: sell.txId, outputIndex: sell.outputIndex }, rawGenesisHash: genesisHash };
}

/**
 * Production `LockedNftLocator`: the NFT locked in a listing is looked up at
 * the listing contract address (Metalet v4), then by token (open-api-mvc,
 * indexer genesis only). A failed Metalet request with no fallback possible
 * is reported as an error, not as "not found". The builder verifies the
 * identity of whatever comes back.
 */
export function createLockedNftLocator(options: MvcNftUpstreamOptions): LockedNftLocator {
  return async (target) => {
    const codehash = String(target.codehash || '').trim().toLowerCase();
    const tokenIndex = String(target.tokenIndex || '').trim();
    const queryGenesis = String(target.queryGenesis || '').trim().toLowerCase();
    // Metalet rows carry the indexer genesis; either form matches.
    const metaletGenesis = queryGenesis || String(target.genesisHash || '').trim().toLowerCase();
    let metaletError: unknown = null;
    try {
      const found = await findHeldNftUtxoViaMetalet(target.contractAddress, { codehash, genesis: metaletGenesis, tokenIndex }, options);
      if (found) return { txId: found.txId, outputIndex: found.outputIndex };
    } catch (error) {
      metaletError = error;
      logError(options, 'Metalet v4 lookup at the listing contract address failed; trying open-api-mvc', error);
    }
    if (!queryGenesis) {
      if (metaletError) throw metaletError;
      return null;
    }
    const detail = await fetchNftUtxoDetailViaOpenApi({ codehash, genesis: queryGenesis, tokenIndex }, options);
    return detail ? { txId: detail.txId, outputIndex: detail.outputIndex } : null;
  };
}
