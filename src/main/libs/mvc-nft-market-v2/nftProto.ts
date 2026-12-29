import { mvc } from 'meta-contract';

/**
 * Byte-level helpers for MCP01 NFT v3 locking scripts (pure, no network).
 *
 * The offsets mirror meta-contract's own `dist/mcp01/market-v2/nftProto`,
 * which the Market V2 SDK uses internally but does not re-export. Nothing
 * here is trusted on its own: every code path that acts on a parsed data
 * part rebuilds the contract instance through
 * `NftMarketV2Sdk.createNftV3Instance` and asserts byte equality with the
 * chain script (see `instantiateNftV3FromScript`), so an offset drift fails
 * closed instead of producing a wrong transaction.
 */

/** `protoType` of an NFT v3 script. */
export const NFT_V3_PROTO_TYPE = 3;

/** `NftV3.unlock` operation: transfer signed by the current P2PKH owner. */
export const NFT_OP_TRANSFER = 1;
/** `NftV3.unlock` operation: spend the NFT out of a contract (e.g. a listing). */
export const NFT_OP_UNLOCK_FROM_CONTRACT = 2;

// Data part layout, measured from the END of the script and excluding the
// 5-byte `buildScriptData` trailer (<len u32><0xff>):
//   header 20 | sensibleID 36 | genesisHash 20 | tokenIndex 8 | totalSupply 8
//   | nftAddress 20 | metaidOutpoint 36
const HEADER_LEN = 20; // version(4) + type(4) + 'metacontract'(12)
const DATA_VERSION_LEN = 5; // <len u32><0xff> appended by buildScriptData
const SENSIBLE_ID_LEN = 36;
const HASH_LEN = 20;
const AMOUNT_LEN = 8;
const ADDRESS_LEN = 20;
const METAID_OUTPOINT_LEN = 36;
const PROTO_FLAG = Buffer.from('metacontract');

// Distance from the END of the trailer-stripped script to the START of each field.
const SENSIBLE_ID_OFFSET = HEADER_LEN + SENSIBLE_ID_LEN; // 56
const GENESIS_HASH_OFFSET = SENSIBLE_ID_OFFSET + HASH_LEN; // 76
const TOKEN_INDEX_OFFSET = GENESIS_HASH_OFFSET + AMOUNT_LEN; // 84
const TOTAL_SUPPLY_OFFSET = TOKEN_INDEX_OFFSET + AMOUNT_LEN; // 92
const NFT_ADDRESS_OFFSET = TOTAL_SUPPLY_OFFSET + ADDRESS_LEN; // 112
const METAID_OUTPOINT_OFFSET = NFT_ADDRESS_OFFSET + METAID_OUTPOINT_LEN; // 148

export interface NftV3DataPart {
  metaidOutpoint: Buffer;
  /** 20-byte current owner: a P2PKH hash160 or a contract script hash. */
  nftAddress: Buffer;
  totalSupply: bigint;
  tokenIndex: bigint;
  /** Raw 20-byte collection genesisHash as stored on chain. */
  genesisHash: Buffer;
  /** 36-byte outpoint (32-byte txid + 4-byte vout) of the collection genesis. */
  sensibleID: Buffer;
  protoVersion: number;
  protoType: number;
}

function headerStartOf(script: Buffer): number {
  return script.length - DATA_VERSION_LEN - HEADER_LEN;
}

/** True when the script ends with an NFT (proto type 3) `metacontract` data part. */
export function isNftScript(script: Buffer): boolean {
  if (script.length <= METAID_OUTPOINT_OFFSET + DATA_VERSION_LEN) return false;
  const headerStart = headerStartOf(script);
  if (script[script.length - 1] !== 0xff) return false;
  if (!script.subarray(headerStart + 8, headerStart + HEADER_LEN).equals(PROTO_FLAG)) return false;
  return script.readUInt32LE(headerStart + 4) === NFT_V3_PROTO_TYPE;
}

/** Parse the fixed-width data part of an NFT script. Throws unless `isNftScript`. */
export function parseNftDataPart(script: Buffer): NftV3DataPart {
  if (!isNftScript(script)) {
    throw new Error('Not an NFT (proto type 3) locking script');
  }
  const body = script.subarray(0, script.length - DATA_VERSION_LEN);
  const len = body.length;
  const slice = (offset: number, size: number) => Buffer.from(body.subarray(len - offset, len - offset + size));
  return {
    metaidOutpoint: slice(METAID_OUTPOINT_OFFSET, METAID_OUTPOINT_LEN),
    nftAddress: slice(NFT_ADDRESS_OFFSET, 20),
    totalSupply: body.readBigUInt64LE(len - TOTAL_SUPPLY_OFFSET),
    tokenIndex: body.readBigUInt64LE(len - TOKEN_INDEX_OFFSET),
    genesisHash: slice(GENESIS_HASH_OFFSET, HASH_LEN),
    sensibleID: slice(SENSIBLE_ID_OFFSET, SENSIBLE_ID_LEN),
    protoVersion: body.readUInt32LE(len - HEADER_LEN),
    protoType: body.readUInt32LE(len - HEADER_LEN + 4),
  };
}

/**
 * The "genesis" that indexers (Metalet wallet-api, open-api-mvc) expose for
 * an NFT v3 collection: hash160(genesisHash || sensibleID). Scripts store the
 * raw `genesisHash` instead, and the Market V2 sell-utxo endpoint is keyed by
 * the raw form, so both representations are needed when crossing between the
 * two worlds.
 */
export function getNftQueryGenesis(script: Buffer): string {
  const start = script.length - DATA_VERSION_LEN - GENESIS_HASH_OFFSET;
  return mvc.crypto.Hash.sha256ripemd160(script.subarray(start, start + HASH_LEN + SENSIBLE_ID_LEN)).toString('hex');
}

/** 20-byte NFT ID: hash160(tokenIndex || genesisHash || sensibleID). */
export function getNftID(script: Buffer): Buffer {
  const start = script.length - DATA_VERSION_LEN - TOKEN_INDEX_OFFSET;
  return mvc.crypto.Hash.sha256ripemd160(script.subarray(start, start + AMOUNT_LEN + HASH_LEN + SENSIBLE_ID_LEN));
}

/** genesisHash candidate derived from a previous-hop script (sensibleID + zero tokenIndex). */
export function deriveNftGenesisHash(script: Buffer, sensibleID: Buffer): string {
  const rewritten = Buffer.from(script);
  const len = rewritten.length - DATA_VERSION_LEN;
  sensibleID.copy(rewritten, len - SENSIBLE_ID_OFFSET);
  rewritten.writeBigUInt64LE(BigInt(0), len - TOKEN_INDEX_OFFSET);
  return mvc.crypto.Hash.sha256ripemd160(rewritten.subarray(0, len)).toString('hex');
}

// OP_PUSHDATA1 + 1 length byte precede the 148-byte data part.
const OP_PUSH_LEN = 2;

/** hash160 of the script code (everything before the pushed data part). */
export function getNftScriptCodeHash(script: Buffer): Buffer {
  const code = script.subarray(0, script.length - DATA_VERSION_LEN - OP_PUSH_LEN - METAID_OUTPOINT_OFFSET);
  return mvc.crypto.Hash.sha256ripemd160(code);
}

/** Same NFT, new owner: only the 20-byte owner field of the data part changes. */
export function getNewNftScript(script: Buffer, ownerHash: Buffer): Buffer {
  if (ownerHash.length !== 20) throw new Error('ownerHash must be 20 bytes');
  const out = Buffer.from(script);
  const offset = out.length - DATA_VERSION_LEN - NFT_ADDRESS_OFFSET;
  ownerHash.copy(out, offset);
  return out;
}

/** Output index (vout) of the collection genesis, read from the 36-byte sensibleID. */
export function getGenesisOutputIndex(sensibleID: Buffer): number {
  if (sensibleID.length !== SENSIBLE_ID_LEN) throw new Error('sensibleID must be 36 bytes');
  return sensibleID.readUInt32LE(32);
}
