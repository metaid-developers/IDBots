import { NftMarketV2Sdk, NftSellFtV2Proto, NftSellSpaceV2Proto, mvc } from 'meta-contract';
import type { MarketV2ChainReader } from './nftState';
import { addressFromHash160, normalizeTxid, sha256ripemd160 } from './tx';

/**
 * Market V2 listing contracts (pure, no network):
 *   Proto-107 `NftSellForSpaceV2` — NFT sold for SPACE
 *   Proto-108 `NftSellForTokenV2` — NFT sold for an MCP02 FT v3
 * A listing script is self-describing: every field below is read from the
 * script itself, so a listing outpoint (`txid:vout`) is the only input the
 * signer needs and no API has to be trusted for seller / price / fee.
 */

export type MarketV2ListingKind = 'space' | 'ft';

export interface MarketV2Listing {
  kind: MarketV2ListingKind;
  /** Listing contract UTXO (the outpoint buyers and cancels spend). */
  txId: string;
  outputIndex: number;
  satoshis: number;
  lockingScript: Buffer;
  /** hash160 of the locking script; the locked NFT is owned by this hash. */
  contractHash: Buffer;
  contractAddress: string;
  /** 8-byte listing nonce; only needed to rebuild the contract instance. */
  salt: Buffer;
  sellerAddr: Buffer;
  /** Baked-in platform fee: NULL_ADDRESS + 0 for fee-less (off-site) listings. */
  feeAddr: Buffer;
  feeAmount: bigint;
  nftCodeHash: Buffer;
  nftID: Buffer;
  /** Raw 20-byte collection genesisHash (NOT the indexer "genesis"). */
  nftGenesis: Buffer;
  tokenIndex: bigint;
  /** SPACE ask paid to the seller (SPACE listings only). */
  priceSats?: bigint;
  /** FT raw units paid to the seller (FT listings only). */
  tokenAmount?: bigint;
  tokenCodeHash?: Buffer;
  tokenID?: Buffer;
}

const NULL_ADDRESS = Buffer.alloc(20, 0);
const SPACE_CODE_HASH = String(NftMarketV2Sdk.NFT_SELL_SPACE_V2_CODE_HASH).toLowerCase();
const FT_CODE_HASH = String(NftMarketV2Sdk.NFT_SELL_FT_V2_CODE_HASH).toLowerCase();

/** True when `address` is the zero address. */
export function isNullAddress(address: Buffer): boolean {
  return address.equals(NULL_ADDRESS);
}

/** Buyer cost in the listing currency: ask + baked-in platform fee. */
export function listingBuyerTotal(listing: MarketV2Listing): bigint {
  const ask = listing.kind === 'space' ? (listing.priceSats ?? BigInt(0)) : (listing.tokenAmount ?? BigInt(0));
  return ask + listing.feeAmount;
}

function scriptCodeHashOf(script: Buffer, proto: { getScriptCodeHash(script: Buffer): Buffer }): string {
  return Buffer.from(proto.getScriptCodeHash(script)).toString('hex');
}

/** Parse the data part of a Proto-107 / Proto-108 script; null when it is neither. */
export function parseMarketV2ListingScript(script: Buffer): Omit<MarketV2Listing, 'txId' | 'outputIndex' | 'satoshis'> | null {
  const codeHash = scriptCodeHashOf(script, NftSellSpaceV2Proto) === SPACE_CODE_HASH
    ? SPACE_CODE_HASH
    : scriptCodeHashOf(script, NftSellFtV2Proto) === FT_CODE_HASH
      ? FT_CODE_HASH
      : null;
  if (!codeHash) return null;

  const contractHash = sha256ripemd160(script);
  const base = {
    lockingScript: Buffer.from(script),
    contractHash,
    contractAddress: addressFromHash160(contractHash),
  };
  if (codeHash === SPACE_CODE_HASH) {
    const data = NftSellSpaceV2Proto.parseNftSellSpaceV2Script(script);
    return {
      ...base,
      kind: 'space',
      salt: Buffer.from(data.salt),
      sellerAddr: Buffer.from(data.sellerAddr),
      feeAddr: Buffer.from(data.feeAddr),
      feeAmount: data.feeAmount,
      nftCodeHash: Buffer.from(data.nftCodeHash),
      nftID: Buffer.from(data.nftID),
      nftGenesis: Buffer.from(data.nftGenesis),
      tokenIndex: data.tokenIndex,
      priceSats: data.priceSats,
    };
  }
  const data = NftSellFtV2Proto.parseNftSellFtV2Script(script);
  return {
    ...base,
    kind: 'ft',
    salt: Buffer.from(data.salt),
    sellerAddr: Buffer.from(data.sellerAddr),
    feeAddr: Buffer.from(data.feeAddr),
    feeAmount: data.feeAmount,
    nftCodeHash: Buffer.from(data.nftCodeHash),
    nftID: Buffer.from(data.nftID),
    nftGenesis: Buffer.from(data.nftGenesis),
    tokenIndex: data.tokenIndex,
    tokenAmount: data.tokenAmount,
    tokenCodeHash: Buffer.from(data.tokenCodeHash),
    tokenID: Buffer.from(data.tokenID),
  };
}

/** Load one output of a raw tx as a Market V2 listing. Throws unless it is a valid Proto-107/108 script. */
export function parseMarketV2ListingOutput(tx: mvc.Transaction, outputIndex: number, txId: string): MarketV2Listing {
  const output = tx.outputs[outputIndex];
  if (!output) throw new Error(`Listing output ${txId}:${outputIndex} is out of range`);
  const script = output.script.toBuffer();
  const parsed = parseMarketV2ListingScript(script);
  if (!parsed) {
    throw new Error(`Listing output ${txId}:${outputIndex} is neither a NftSellForSpaceV2 (proto 107) nor a NftSellForTokenV2 (proto 108) script`);
  }
  const nftCodeHash = parsed.nftCodeHash.toString('hex');
  if (nftCodeHash !== String(NftMarketV2Sdk.NFT_V3_CODE_HASH).toLowerCase()) {
    throw new Error(`Unsupported NFT codehash ${nftCodeHash}; Market V2 requires NFT v3 (${NftMarketV2Sdk.NFT_V3_CODE_HASH})`);
  }
  return { ...parsed, txId: normalizeTxid(txId), outputIndex, satoshis: Number(output.satoshis) };
}

/**
 * Read the listing at `outpoint` from chain data: the parsed fields plus the
 * tx that carries it. No contract instance is rebuilt, so read-only callers
 * (price checks) can use it without any signing machinery.
 */
export async function readMarketV2Listing(
  reader: MarketV2ChainReader,
  outpoint: { txId: string; outputIndex: number },
): Promise<{ listing: MarketV2Listing; tx: mvc.Transaction }> {
  const txId = normalizeTxid(String(outpoint.txId).trim());
  if (!Number.isInteger(outpoint.outputIndex) || outpoint.outputIndex < 0) {
    throw new Error('Listing output index must be a non-negative integer');
  }
  const tx = new mvc.Transaction(await reader.getRawTxHex(txId));
  return { listing: parseMarketV2ListingOutput(tx, outpoint.outputIndex, txId), tx };
}

/**
 * Rebuild the contract instance from the parsed data part and assert byte
 * equality with the chain script. A mismatch means the script uses a layout
 * this SDK does not reproduce exactly, so it must not be spent.
 */
export function instantiateMarketV2Listing(listing: MarketV2Listing): any {
  const nftGenesis = Buffer.from(listing.nftGenesis);
  const instance = listing.kind === 'space'
    ? NftMarketV2Sdk.createNftSellForSpaceV2Instance({
      salt: Buffer.from(listing.salt),
      feeAmount: listing.feeAmount,
      feeAddr: Buffer.from(listing.feeAddr),
      priceSats: listing.priceSats as bigint,
      sellerAddr: Buffer.from(listing.sellerAddr),
      tokenIndex: listing.tokenIndex,
      nftGenesis,
      nftID: Buffer.from(listing.nftID),
      nftCodeHash: Buffer.from(listing.nftCodeHash),
    })
    : NftMarketV2Sdk.createNftSellForTokenV2Instance({
      salt: Buffer.from(listing.salt),
      feeAmount: listing.feeAmount,
      feeAddr: Buffer.from(listing.feeAddr),
      tokenAmount: listing.tokenAmount as bigint,
      tokenID: Buffer.from(listing.tokenID as Buffer),
      tokenCodeHash: Buffer.from(listing.tokenCodeHash as Buffer),
      sellerAddr: Buffer.from(listing.sellerAddr),
      tokenIndex: listing.tokenIndex,
      nftGenesis,
      nftID: Buffer.from(listing.nftID),
      nftCodeHash: Buffer.from(listing.nftCodeHash),
    });
  if (!instance.lockingScript.toBuffer().equals(listing.lockingScript)) {
    throw new Error(`Listing script rebuild mismatch for ${listing.txId}:${listing.outputIndex}; cannot safely spend this listing`);
  }
  return instance;
}
