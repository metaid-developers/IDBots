import { NftMarketV2Sdk, mvc } from 'meta-contract';
import {
  deriveNftGenesisHash,
  getNftID,
  getNftQueryGenesis,
  getNftScriptCodeHash,
  isNftScript,
  parseNftDataPart,
  type NftV3DataPart,
} from './nftProto';
import { normalizeTxid } from './tx';

/**
 * NFT v3 UTXO state + ownership backtrace (pure, reads raw txs through the
 * injected `MarketV2ChainReader`). `NftV3.unlock` proves the token's lineage
 * with proofs from the two previous hops, so every spend needs the tx that
 * created the current UTXO and the tx that created the UTXO before it — the
 * same walk meta-contract's `NftManager.pretreatNftUtxo` performs.
 */

export interface MarketV2ChainReader {
  getRawTxHex(txid: string): Promise<string>;
}

export interface NftV3Backtrace {
  /** Index of the NFT-carrying input inside `nftTx`. */
  prevNftInputIndex: number;
  /** Tx that created the UTXO spent by that input. */
  prevNftTx: mvc.Transaction;
  prevOutputIndex: number;
  prevLockingScript: Buffer;
}

export interface NftV3UtxoState {
  txId: string;
  outputIndex: number;
  satoshis: number;
  lockingScript: Buffer;
  data: NftV3DataPart;
  /** `NftV3` contract instance rebuilt from the chain script (byte-verified). */
  instance: any;
  /** Tx that created this UTXO. */
  nftTx: mvc.Transaction;
  codeHash: string;
  nftID: Buffer;
  /** Collection genesis as indexers expose it (hash160(genesisHash || sensibleID)). */
  queryGenesis: string;
  /** Raw 20-byte genesisHash stored in the script (what listings are keyed by). */
  genesisHash: Buffer;
  tokenIndex: bigint;
  /** 20-byte current owner: a P2PKH hash160 or a contract script hash. */
  ownerHash: Buffer;
  backtrace: NftV3Backtrace;
}

export const NFT_V3_CODE_HASH: string = String(NftMarketV2Sdk.NFT_V3_CODE_HASH).toLowerCase();

/**
 * Rebuild the `NftV3` instance from the parsed data part and assert byte
 * equality with the chain script. Throws for anything that is not an NFT v3
 * script the SDK can reproduce exactly (v1/v2 tokens, other contract types).
 */
export function instantiateNftV3FromScript(script: Buffer): any {
  const data = parseNftDataPart(script);
  const instance = NftMarketV2Sdk.createNftV3Instance({
    metaOutpoint: data.metaidOutpoint,
    address: data.nftAddress,
    totalSupply: data.totalSupply,
    tokenIndex: data.tokenIndex,
    genesisHash: data.genesisHash,
    sensibleID: data.sensibleID,
  });
  if (!instance.lockingScript.toBuffer().equals(script)) {
    throw new Error('NFT v3 script rebuild mismatch; only MCP01 NFT v3 tokens are supported');
  }
  return instance;
}

/**
 * Extract the locking script embedded in a sighash preimage. Preimage layout:
 * nVersion(4) hashPrevouts(32) hashSequence(32) outpoint(36) scriptCode(varint + bytes) ...
 */
function lockingScriptFromPreimage(preimage: Buffer): Buffer | null {
  const scriptCodeOffset = 4 + 32 + 32 + 36;
  if (preimage.length <= scriptCodeOffset) return null;
  const prefix = preimage[scriptCodeOffset];
  let scriptLength: number;
  let headerLength: number;
  if (prefix < 0xfd) {
    scriptLength = prefix;
    headerLength = 1;
  } else if (prefix === 0xfd) {
    if (preimage.length < scriptCodeOffset + 3) return null;
    scriptLength = preimage.readUInt16LE(scriptCodeOffset + 1);
    headerLength = 3;
  } else if (prefix === 0xfe) {
    if (preimage.length < scriptCodeOffset + 5) return null;
    scriptLength = preimage.readUInt32LE(scriptCodeOffset + 1);
    headerLength = 5;
  } else {
    return null;
  }
  const start = scriptCodeOffset + headerLength;
  if (scriptLength <= 0 || start + scriptLength > preimage.length) return null;
  return preimage.subarray(start, start + scriptLength);
}

/**
 * Find which input of `nftTx` carried this NFT and load the tx that created
 * that input's UTXO. Matching follows meta-contract plus the production
 * market service: by indexer genesis, by raw genesisHash, or by the derived
 * genesisHash of the previous hop.
 */
export async function buildNftV3Backtrace(
  reader: MarketV2ChainReader,
  nftTx: mvc.Transaction,
  outputIndex: number,
): Promise<NftV3Backtrace> {
  const currentScript = nftTx.outputs[outputIndex].script.toBuffer();
  const current = parseNftDataPart(currentScript);
  const currentQueryGenesis = getNftQueryGenesis(currentScript);
  const currentGenesisHash = current.genesisHash.toString('hex');

  for (let inputIndex = 0; inputIndex < nftTx.inputs.length; inputIndex += 1) {
    const input = nftTx.inputs[inputIndex];
    const chunks = new mvc.Script(input.script).chunks;
    if (!chunks.length || !chunks[0].buf) continue;
    const previousScript = lockingScriptFromPreimage(chunks[0].buf);
    if (!previousScript || !isNftScript(previousScript)) continue;
    const matches =
      getNftQueryGenesis(previousScript) === currentQueryGenesis
      || parseNftDataPart(previousScript).genesisHash.toString('hex') === currentGenesisHash
      || deriveNftGenesisHash(previousScript, current.sensibleID) === currentGenesisHash;
    if (!matches) continue;

    const previousOutputIndex = Number(input.outputIndex);
    const previousTx = new mvc.Transaction(await reader.getRawTxHex(Buffer.from(input.prevTxId).toString('hex')));
    const previousOutput = previousTx.outputs[previousOutputIndex];
    if (!previousOutput) {
      throw new Error(`NFT lineage is broken: output ${previousOutputIndex} of the previous hop is missing`);
    }
    return {
      prevNftInputIndex: inputIndex,
      prevNftTx: previousTx,
      prevOutputIndex: previousOutputIndex,
      prevLockingScript: previousOutput.script.toBuffer(),
    };
  }
  throw new Error('Invalid NFT UTXO: no NFT-carrying input found in the tx that created it');
}

export async function loadNftV3UtxoState(
  reader: MarketV2ChainReader,
  outpoint: { txId: string; outputIndex: number },
): Promise<NftV3UtxoState> {
  const txId = normalizeTxid(outpoint.txId);
  if (!Number.isInteger(outpoint.outputIndex) || outpoint.outputIndex < 0) {
    throw new Error('NFT output index must be a non-negative integer');
  }
  const nftTx = new mvc.Transaction(await reader.getRawTxHex(txId));
  const output = nftTx.outputs[outpoint.outputIndex];
  if (!output) throw new Error(`NFT output ${txId}:${outpoint.outputIndex} is out of range`);

  const lockingScript = output.script.toBuffer();
  const data = parseNftDataPart(lockingScript);
  const instance = instantiateNftV3FromScript(lockingScript);
  const codeHash = getNftScriptCodeHash(lockingScript).toString('hex');
  return {
    txId,
    outputIndex: outpoint.outputIndex,
    satoshis: Number(output.satoshis),
    lockingScript,
    data,
    instance,
    nftTx,
    codeHash,
    nftID: getNftID(lockingScript),
    queryGenesis: getNftQueryGenesis(lockingScript),
    genesisHash: Buffer.from(data.genesisHash),
    tokenIndex: data.tokenIndex,
    ownerHash: Buffer.from(data.nftAddress),
    backtrace: await buildNftV3Backtrace(reader, nftTx, outpoint.outputIndex),
  };
}

export interface NftIdentityExpectation {
  codehash?: string;
  /** Indexer genesis (canonical) or the raw on-chain genesisHash. */
  genesis?: string;
  tokenIndex?: string;
}

/**
 * Fail unless the UTXO is the NFT the caller meant. `codehash` must be the
 * NFT v3 codehash (Market V2 has no v1/v2 support at all).
 */
export function assertNftIdentity(nft: NftV3UtxoState, expected: NftIdentityExpectation, label: string): void {
  const expectedCodehash = String(expected.codehash || '').trim().toLowerCase();
  if (expectedCodehash && expectedCodehash !== NFT_V3_CODE_HASH) {
    throw new Error(`Unsupported NFT codehash ${expectedCodehash}; Market V2 requires NFT v3 (${NFT_V3_CODE_HASH})`);
  }
  if (nft.codeHash !== NFT_V3_CODE_HASH) {
    throw new Error(`Unsupported NFT codehash ${nft.codeHash}; Market V2 requires NFT v3 (${NFT_V3_CODE_HASH})`);
  }
  const expectedGenesis = String(expected.genesis || '').trim().toLowerCase();
  if (expectedGenesis && expectedGenesis !== nft.queryGenesis && expectedGenesis !== nft.genesisHash.toString('hex')) {
    throw new Error(`${label}: NFT genesis mismatch (expected ${expectedGenesis}, on-chain token is ${nft.queryGenesis})`);
  }
  const expectedTokenIndex = String(expected.tokenIndex || '').trim();
  if (expectedTokenIndex && BigInt(expectedTokenIndex) !== nft.tokenIndex) {
    throw new Error(`${label}: token index mismatch (expected ${expectedTokenIndex}, on-chain token is ${nft.tokenIndex})`);
  }
}
