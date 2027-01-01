/**
 * Pre-signature audit for metaid.market NFT market drafts.
 *
 * The market builds every transaction of a trade (list / buy / cancel /
 * refund) and asks the wallet to sign the inputs it owns. A buggy or hostile
 * service could hand back a transaction that pays out more than the owner
 * approved, so before any input is signed the host re-reads the UNSIGNED
 * transactions and checks them against facts it gathered itself:
 *
 *   - only inputs the wallet owns are ever signed (its P2PKH utxos, or an NFT
 *     / FT it holds);
 *   - every output is the wallet's own change, an OP_RETURN, a fixed 546-sat
 *     contract output of the action, or one of the few value transfers the
 *     action consists of — with the exact expected amount and recipient;
 *   - the NFT is the one the owner named, and the listing facts (seller, ask,
 *     fee) are the ones read from the on-chain listing script.
 *
 * Pure: takes the draft's sign requests plus the expectations and throws on
 * the first violation. Nothing here touches the network.
 */

import { FROZEN_FT_V3_CODEHASHES, FROZEN_NFT_V3_CODEHASHES, NftMarketV2Sdk, TokenBuyNftV2Proto, mvc } from 'meta-contract';
import {
  getNftID,
  getNftQueryGenesis,
  getNftScriptCodeHash,
  hash160FromAddress,
  isNftScript,
  parseMarketV2ListingScript,
  parseNftDataPart,
  sha256ripemd160,
  type MarketV2Listing,
} from '../libs/mvc-nft-market-v2';
import { isMvcFtV3CodeHash } from '../libs/mvcFtV3';
import type {
  NftMarketAction,
  NftMarketListingKind,
  NftMarketSignRequestItem,
  NftBlindboxSignRequest,
} from './mvcNftMarketClient';

// The SDK's token proto module is the one every other FT reader in the host uses.
const ftProto = require('meta-contract/dist/mcp02/contract-proto/token.proto.js');

const SIG_HASH_ALL_FORKID = 0x41;
const DUST = 546n;
const TOKEN_BUY_CODE_HASH = String(NftMarketV2Sdk.TOKEN_BUY_NFT_V2_CODE_HASH).toLowerCase();
const FT_V3_TRANSFER_CHECK_CODE_HASHES = new Set(
  (FROZEN_FT_V3_CODEHASHES.transferCheckCodeHashArray || []).map((hash) => String(hash).toLowerCase()),
);
const KNOWN_HELPER_CONTRACT_CODE_HASHES = new Set<string>([
  ...(FROZEN_NFT_V3_CODEHASHES.unlockContractCodeHashArray || []).map((hash) => String(hash).toLowerCase()),
  ...FT_V3_TRANSFER_CHECK_CODE_HASHES,
  ...(FROZEN_FT_V3_CODEHASHES.unlockContractCodeHashArray || []).map((hash) => String(hash).toLowerCase()),
]);

export type NftMarketDraftPhase =
  | 'list_fund'
  | 'list_transfer'
  | 'prep'
  | 'space_buy'
  | 'ft_deposit'
  | 'ft_settle'
  | 'cancel'
  | 'refund';
/**
 * Upper bound for the fixed 546-sat contract inputs an unsigned tx spends on
 * top of what the wallet signs (listing, checks, escrow, NFT top-up).
 */
const CONTRACT_INPUT_ALLOWANCE = 546n * 5n;
export const DEFAULT_NFT_MARKET_MAX_MINER_FEE_SATS = 2_000_000n;

export interface NftDraftAuditNftIdentity {
  /** NFT v3 collection codehash (40 hex). */
  codeHash: string;
  /** Collection genesis — the indexer form or the raw on-chain genesisHash. */
  genesis: string;
  tokenIndex: bigint;
}

export interface NftDraftAuditCurrency {
  codeHash: string;
  tokenId: string;
}

export interface NftDraftAuditExpectation {
  action: NftMarketAction;
  walletAddress: string;
  /** Ceiling on what one transaction may burn as miner fee. */
  maxMinerFeeSats: bigint;
  /** list: the NFT the owner is listing, and the listing the fund tx must create. */
  nft?: NftDraftAuditNftIdentity;
  newListing?: {
    kind: NftMarketListingKind;
    price: bigint;
    /**
     * Platform fee address the listing must bake in. null = no fee at all;
     * undefined = the address could not be verified, so any non-null address is
     * accepted as long as the fee amount is exact.
     */
    feeAddress: string | null | undefined;
    feeAmount: bigint;
    currency: NftDraftAuditCurrency | null;
  };
  /** list, second signing round: hash160 of the listing script the first round created. */
  knownListingContractHash?: string;
  /** list, second signing round: NFT identity baked into the listing script the first round created. */
  knownListingNftID?: string;
  knownListingNftGenesis?: string;
  /** buy, second signing round of an FT purchase: hash160 of the escrow the prep tx created. */
  knownEscrowHash?: string;
  /** buy (FT prep): optional exact locked NFT outpoint the escrow must bind to. */
  expectedNftOutpoint?: { txid: string; vout: number };
  /** buy (FT prep): optional exact 32-byte settle output hash the escrow must lock to. */
  expectedEscrowHashOutputs?: string;
  /** buy (FT settle): 36-byte wire nftOutpoint hex carried from the audited prep escrow. */
  knownEscrowNftOutpoint?: string;
  /** buy (FT settle): 32-byte expectedHashOutputs hex carried from the audited prep escrow. */
  knownEscrowExpectedHashOutputs?: string;
  /** Phases already audited in earlier rounds of this draft (prevents replay / out-of-order loops). */
  seenPhases?: ReadonlySet<NftMarketDraftPhase>;
  /** Cumulative miner fee already bounded in earlier rounds of this draft. */
  priorMinerFeeSats?: bigint;
  /** buy / cancel: the on-chain listing, read by the host itself. */
  listing?: MarketV2Listing;
  listingOutpoint?: { txid: string; vout: number };
  /** refund: the FT deposit that must come back. */
  deposit?: {
    contractTxid: string;
    contractVout: number;
    tokenTxid: string;
    tokenVout: number;
    currency: NftDraftAuditCurrency;
    amount: bigint | null;
  };
}

export interface NftDraftAuditReport {
  transactions: number;
  signedInputs: number;
  /** Phases audited in this round, in order. */
  phases: NftMarketDraftPhase[];
  /** Sum of bounded per-tx miner fees audited in this round. */
  minerFeeSats: bigint;
  /** list: hash160 of the listing script this round created (for the next round). */
  listingContractHash?: string;
  /** list: NFT identity baked into the listing script this round created (for the transfer round). */
  listingNftID?: string;
  listingNftGenesis?: string;
  /** FT buy: hash160 of the escrow contract this round created (for the deposit round). */
  escrowHash?: string;
  /** FT buy: 36-byte wire nftOutpoint hex locked into the audited prep escrow. */
  escrowNftOutpoint?: string;
  /** FT buy: 32-byte expectedHashOutputs hex locked into the audited prep escrow. */
  escrowExpectedHashOutputs?: string;
}

type ScriptClass =
  | { kind: 'op_return' }
  | { kind: 'p2pkh'; hash160: Buffer }
  | {
      kind: 'nft';
      owner: Buffer;
      codeHash: string;
      nftID: string;
      genesisHash: string;
      queryGenesis: string;
      tokenIndex: bigint;
    }
  | { kind: 'listing'; parsed: Omit<MarketV2Listing, 'txId' | 'outputIndex' | 'satoshis'> }
  | { kind: 'token'; codeHash: string; tokenId: string; owner: Buffer; amount: bigint }
  | { kind: 'escrow'; contractHash: string; data: ReturnType<typeof TokenBuyNftV2Proto.parseTokenBuyNftV2Script> }
  | { kind: 'contract' }
  | { kind: 'unknown' };

interface ClassifiedOutput {
  index: number;
  satoshis: bigint;
  cls: ScriptClass;
}

type ClassOf<K extends ScriptClass['kind']> = Extract<ScriptClass, { kind: K }>;

function isClass<K extends ScriptClass['kind']>(output: ClassifiedOutput, kind: K): output is ClassifiedOutput & { cls: ClassOf<K> } {
  return output.cls.kind === kind;
}

function allOf<K extends ScriptClass['kind']>(outputs: ClassifiedOutput[], kind: K): Array<ClassifiedOutput & { cls: ClassOf<K> }> {
  return outputs.filter((output): output is ClassifiedOutput & { cls: ClassOf<K> } => output.cls.kind === kind);
}

interface AuditedTx {
  txIndex: number;
  tx: mvc.Transaction;
  requests: NftMarketSignRequestItem[];
}

interface AuditContext {
  walletHash160: Buffer;
  listingContractHash: string | null;
  listingNftID: string | null;
  listingNftGenesis: string | null;
  seenPhases: Set<NftMarketDraftPhase>;
}

const hex = (buf: Buffer | Uint8Array): string => Buffer.from(buf).toString('hex');
const sameBytes = (a: Buffer | Uint8Array, b: Buffer | Uint8Array): boolean => Buffer.from(a).equals(Buffer.from(b));
const isNullHash = (buf: Buffer): boolean => buf.length === 20 && buf.every((byte) => byte === 0);
const addressOrNone = (buf: Buffer): string => (isNullHash(buf) ? 'none' : hex(buf));

function fail(message: string): never {
  throw new Error(`NFT market draft audit refused to sign: ${message}`);
}

/**
 * Extract the sCrypt code part (up to and including the final OP_RETURN) from
 * a stateful helper contract script whose data part is a single pushdata chunk
 * trailing that OP_RETURN. Returns null for arbitrary or malformed scripts.
 */
function extractScryptCodePart(script: Buffer): Buffer | null {
  let offset = 0;
  let lastOpReturnEnd = -1;
  let opReturnChunkIndex = -1;
  let chunkCount = 0;
  let lastChunkWasDataPush = false;
  while (offset < script.length) {
    const op = script[offset];
    let next: number;
    let isDataPush = false;
    if (op === 0x6a) {
      next = offset + 1;
      lastOpReturnEnd = next;
      opReturnChunkIndex = chunkCount;
    } else if (op >= 0x01 && op <= 0x4b) {
      next = offset + 1 + op;
      isDataPush = true;
    } else if (op === 0x4c) {
      if (offset + 2 > script.length) return null;
      next = offset + 2 + script[offset + 1];
      isDataPush = true;
    } else if (op === 0x4d) {
      if (offset + 3 > script.length) return null;
      next = offset + 3 + script.readUInt16LE(offset + 1);
      isDataPush = true;
    } else if (op === 0x4e) {
      if (offset + 5 > script.length) return null;
      next = offset + 5 + script.readUInt32LE(offset + 1);
      isDataPush = true;
    } else {
      next = offset + 1;
    }
    if (next > script.length) return null;
    offset = next;
    chunkCount += 1;
    lastChunkWasDataPush = isDataPush;
  }
  if (lastOpReturnEnd <= 1 || !lastChunkWasDataPush || chunkCount - 1 - opReturnChunkIndex !== 1) {
    return null;
  }
  return script.subarray(0, lastOpReturnEnd);
}

function helperContractCodeHash(script: Buffer): string | null {
  const codePart = extractScryptCodePart(script);
  return codePart ? hex(sha256ripemd160(codePart)) : null;
}

function classifyScript(script: Buffer): ScriptClass {
  // Bare OP_RETURN and the Market V2 `00 6a` (OP_FALSE OP_RETURN) padding output.
  if (script.length > 0 && script[0] === 0x6a) return { kind: 'op_return' };
  if (script.length > 1 && script[0] === 0x00 && script[1] === 0x6a) return { kind: 'op_return' };
  if (
    script.length === 25
    && script[0] === 0x76 && script[1] === 0xa9 && script[2] === 0x14
    && script[23] === 0x88 && script[24] === 0xac
  ) {
    return { kind: 'p2pkh', hash160: Buffer.from(script.subarray(3, 23)) };
  }
  const listing = parseMarketV2ListingScript(script);
  if (listing) return { kind: 'listing', parsed: listing };
  if (isNftScript(script)) {
    const data = parseNftDataPart(script);
    return {
      kind: 'nft',
      owner: Buffer.from(data.nftAddress),
      codeHash: hex(getNftScriptCodeHash(script)),
      nftID: hex(getNftID(script)),
      genesisHash: hex(data.genesisHash),
      queryGenesis: getNftQueryGenesis(script),
      tokenIndex: data.tokenIndex,
    };
  }
  if (hex(Buffer.from(TokenBuyNftV2Proto.getScriptCodeHash(script))) === TOKEN_BUY_CODE_HASH) {
    return { kind: 'escrow', contractHash: hex(sha256ripemd160(script)), data: TokenBuyNftV2Proto.parseTokenBuyNftV2Script(script) };
  }
  try {
    const codeHash = hex(Buffer.from(ftProto.getContractCodeHash(script)));
    if (isMvcFtV3CodeHash(codeHash)) {
      const dataPart = ftProto.parseDataPart(script);
      return {
        kind: 'token',
        codeHash,
        tokenId: hex(Buffer.from(ftProto.getTokenID(script))),
        owner: Buffer.from(String(dataPart.tokenAddress || ''), 'hex'),
        amount: BigInt(String(dataPart.tokenAmount)),
      };
    }
  } catch {
    // not a token script
  }
  const helperCodeHash = helperContractCodeHash(script);
  if (helperCodeHash && KNOWN_HELPER_CONTRACT_CODE_HASHES.has(helperCodeHash)) {
    return { kind: 'contract' };
  }
  return { kind: 'unknown' };
}

function classifyOutputs(tx: mvc.Transaction): ClassifiedOutput[] {
  return tx.outputs.map((output, index) => ({
    index,
    satoshis: BigInt(String(output.satoshis)),
    cls: classifyScript(output.script.toBuffer()),
  }));
}

function outpointOfInput(tx: mvc.Transaction, index: number): string {
  const input = tx.inputs[index];
  return `${hex(Buffer.from(input.prevTxId))}:${Number(input.outputIndex)}`;
}

function groupTransactions(signRequests: NftMarketSignRequestItem[]): AuditedTx[] {
  const byIndex = new Map<number, AuditedTx>();
  for (const request of signRequests) {
    const txIndex = Number(request.txIndex ?? 0);
    const existing = byIndex.get(txIndex);
    if (existing) {
      if (existing.requests[0].txHex !== request.txHex) {
        fail(`sign requests for txIndex ${txIndex} carry two different transactions`);
      }
      existing.requests.push(request);
      continue;
    }
    let tx: mvc.Transaction;
    try {
      tx = new mvc.Transaction(request.txHex);
    } catch {
      fail(`sign request for txIndex ${txIndex} is not a transaction`);
    }
    byIndex.set(txIndex, { txIndex, tx, requests: [request] });
  }
  return [...byIndex.values()].sort((a, b) => a.txIndex - b.txIndex);
}

function nftMatches(nft: Extract<ScriptClass, { kind: 'nft' }>, expected: NftDraftAuditNftIdentity): boolean {
  if (nft.codeHash !== expected.codeHash || nft.tokenIndex !== expected.tokenIndex) return false;
  return nft.queryGenesis === expected.genesis || nft.genesisHash === expected.genesis;
}

function sameListingNft(nft: Extract<ScriptClass, { kind: 'nft' }>, listing: MarketV2Listing): boolean {
  return sameBytes(Buffer.from(nft.nftID, 'hex'), listing.nftID)
    && nft.codeHash === hex(listing.nftCodeHash)
    && sameBytes(Buffer.from(nft.genesisHash, 'hex'), listing.nftGenesis)
    && nft.tokenIndex === listing.tokenIndex;
}

function requireListing(exp: NftDraftAuditExpectation): MarketV2Listing {
  if (!exp.listing || !exp.listingOutpoint) fail('listing expectations are missing');
  return exp.listing;
}

function listingOutpointString(exp: NftDraftAuditExpectation): string {
  return `${exp.listingOutpoint!.txid.toLowerCase()}:${exp.listingOutpoint!.vout}`;
}

interface SignedInputs {
  /** SPACE the wallet signs into this tx. */
  signed: bigint;
  /** FT the wallet signs into this tx (deposit only). */
  tokenIn: { codeHash: string; tokenId: string; amount: bigint }[];
}

/** Every signed input must belong to the wallet; returns what it signs in. */
function auditSignedInputs(item: AuditedTx, ctx: AuditContext, exp: NftDraftAuditExpectation): SignedInputs {
  let signed = 0n;
  const tokenIn: SignedInputs['tokenIn'] = [];
  const seen = new Set<number>();
  for (const request of item.requests) {
    const inputIndex = Number(request.inputIndex);
    if (!Number.isInteger(inputIndex) || inputIndex < 0 || inputIndex >= item.tx.inputs.length) {
      fail(`txIndex ${item.txIndex}: input ${inputIndex} is out of range`);
    }
    if (seen.has(inputIndex)) fail(`txIndex ${item.txIndex}: input ${inputIndex} is listed twice`);
    seen.add(inputIndex);
    if (String(request.address || '').trim() !== exp.walletAddress) {
      fail(`txIndex ${item.txIndex}: asked to sign input ${inputIndex} for another address`);
    }
    if (Number(request.sigtype ?? SIG_HASH_ALL_FORKID) !== SIG_HASH_ALL_FORKID) {
      fail(`txIndex ${item.txIndex}: input ${inputIndex} uses a sighash type other than SIGHASH_ALL`);
    }
    const script = classifyScript(Buffer.from(String(request.scriptHex || ''), 'hex'));
    const kind = String(request.kind || 'p2pkh');
    if (kind === 'p2pkh') {
      if (script.kind !== 'p2pkh' || !sameBytes(script.hash160, ctx.walletHash160)) {
        fail(`txIndex ${item.txIndex}: input ${inputIndex} is not a P2PKH utxo of the wallet`);
      }
      const satoshis = BigInt(Math.floor(Number(request.satoshis)));
      if (satoshis <= 0n) fail(`txIndex ${item.txIndex}: input ${inputIndex} has no satoshis`);
      signed += satoshis;
    } else if (kind === 'nft_transfer') {
      if (script.kind !== 'nft' || !sameBytes(script.owner, ctx.walletHash160)) {
        fail(`txIndex ${item.txIndex}: input ${inputIndex} is not an NFT held by the wallet`);
      }
      if (!exp.nft || !nftMatches(script, exp.nft)) {
        fail(`txIndex ${item.txIndex}: input ${inputIndex} is not the NFT the owner is listing`);
      }
    } else if (kind === 'token_transfer') {
      if (script.kind !== 'token' || !sameBytes(script.owner, ctx.walletHash160)) {
        fail(`txIndex ${item.txIndex}: input ${inputIndex} is not an FT held by the wallet`);
      }
      tokenIn.push({ codeHash: script.codeHash, tokenId: script.tokenId, amount: script.amount });
    } else if (kind === 'sell_cancel') {
      if (script.kind !== 'listing' || exp.action !== 'cancel' || !exp.listing
        || !sameBytes(script.parsed.lockingScript, exp.listing.lockingScript)) {
        fail(`txIndex ${item.txIndex}: input ${inputIndex} is not the listing being cancelled`);
      }
    } else if (kind === 'deposit_refund') {
      if (script.kind !== 'escrow' || exp.action !== 'refund' || !exp.deposit
        || outpointOfInput(item.tx, inputIndex) !== `${exp.deposit.contractTxid.toLowerCase()}:${exp.deposit.contractVout}`
        || !sameBytes(script.data.buyerAddr, ctx.walletHash160)) {
        fail(`txIndex ${item.txIndex}: input ${inputIndex} is not the wallet's own deposit escrow`);
      }
    } else {
      fail(`txIndex ${item.txIndex}: unsupported signing kind "${kind}"`);
    }
  }
  return { signed, tokenIn };
}

/** Miner fee bound: what the wallet signs in, minus what comes back to it. */
function assertMinerFee(label: string, signed: bigint, keptByWallet: bigint, exp: NftDraftAuditExpectation, allowance: bigint): bigint {
  const feeLike = signed - keptByWallet + allowance;
  if (feeLike > exp.maxMinerFeeSats) {
    fail(`${label} burns up to ${feeLike} sats as miner fee, above the ${exp.maxMinerFeeSats} ceiling`);
  }
  return feeLike > 0n ? feeLike : 0n;
}

function recordPhase(
  ctx: AuditContext,
  report: NftDraftAuditReport,
  phase: NftMarketDraftPhase,
  exp: NftDraftAuditExpectation,
): void {
  if (ctx.seenPhases.has(phase)) {
    fail(`${exp.action} draft repeats phase "${phase}"`);
  }
  if (phase === 'prep') {
    if (ctx.seenPhases.has('space_buy') || ctx.seenPhases.has('ft_deposit') || ctx.seenPhases.has('ft_settle')
      || ctx.seenPhases.has('cancel') || ctx.seenPhases.has('refund')) {
      fail(`${exp.action} draft returned an out-of-order prep phase after execution`);
    }
  } else if (phase === 'ft_deposit') {
    if (ctx.seenPhases.has('ft_settle')) {
      fail('buy draft returned an FT deposit tx after settlement');
    }
  }
  ctx.seenPhases.add(phase);
  report.phases.push(phase);
}

function sumOwnChange(outputs: ClassifiedOutput[], ctx: AuditContext, label: string, skip: (o: ClassifiedOutput) => boolean): bigint {
  let change = 0n;
  for (const output of outputs) {
    if (skip(output)) continue;
    if (output.cls.kind === 'op_return') continue;
    if (output.cls.kind === 'p2pkh' && sameBytes(output.cls.hash160, ctx.walletHash160)) {
      change += output.satoshis;
      continue;
    }
    fail(`${label} pays output ${output.index} to someone other than the wallet`);
  }
  return change;
}

function auditListTx(item: AuditedTx, exp: NftDraftAuditExpectation, ctx: AuditContext, report: NftDraftAuditReport): bigint {
  if (!exp.nft || !exp.newListing) fail('list expectations are missing');
  const { signed } = auditSignedInputs(item, ctx, exp);
  const outputs = classifyOutputs(item.tx);
  const listingOutputs = allOf(outputs, 'listing');

  if (listingOutputs.length > 0) {
    recordPhase(ctx, report, 'list_fund', exp);
    // fund tx: the listing itself, plus change
    if (listingOutputs.length !== 1 || listingOutputs[0].index !== 0) fail('list fund tx must carry exactly one listing output at index 0');
    if (listingOutputs[0].satoshis !== DUST) fail('list fund tx must fund the listing with exactly 546 sats');
    const want = exp.newListing;
    const got = listingOutputs[0].cls.parsed;
    if (got.kind !== want.kind) fail(`listing is ${got.kind}-priced, expected ${want.kind}`);
    if (got.kind === 'space') {
      if (got.priceSats !== want.price) fail(`listing asks ${got.priceSats} sats, expected ${want.price}`);
    } else {
      const currency = want.currency;
      if (!currency || got.tokenAmount !== want.price
        || hex(got.tokenCodeHash) !== currency.codeHash || hex(got.tokenID) !== currency.tokenId) {
        fail('FT listing does not match the requested price / currency');
      }
    }
    if (!sameBytes(got.sellerAddr, ctx.walletHash160)) fail('listing seller is not the wallet');
    if (got.tokenIndex !== exp.nft.tokenIndex || hex(got.nftCodeHash) !== exp.nft.codeHash) {
      fail('listing is for another NFT than the one the owner named');
    }
    let expectedFeeHash: string | null = null;
    if (want.feeAddress != null) {
      try {
        expectedFeeHash = hex(hash160FromAddress(want.feeAddress));
      } catch {
        fail('the expected platform fee address is not a valid MVC address');
      }
    }
    const feeMatches = want.feeAmount === 0n
      ? isNullHash(got.feeAddr) && got.feeAmount === 0n
      : want.feeAddress == null
        ? !isNullHash(got.feeAddr) && got.feeAmount === want.feeAmount
        : hex(got.feeAddr) === expectedFeeHash && got.feeAmount === want.feeAmount;
    if (!feeMatches) {
      fail(`listing bakes a platform fee of ${got.feeAmount} to ${addressOrNone(got.feeAddr)}, expected ${want.feeAmount} to ${want.feeAddress ?? 'none'}`);
    }
    ctx.listingContractHash = hex(got.contractHash);
    ctx.listingNftID = hex(got.nftID);
    ctx.listingNftGenesis = hex(got.nftGenesis);
    report.listingContractHash = ctx.listingContractHash;
    report.listingNftID = ctx.listingNftID;
    report.listingNftGenesis = ctx.listingNftGenesis;
    const change = sumOwnChange(outputs, ctx, 'list fund tx', (o) => isClass(o, 'listing'));
    return assertMinerFee('list fund tx', signed, change + DUST, exp, 0n);
  }

  // NFT transfer tx: the NFT moves under hash160(listing script).
  if (!item.requests.some((r) => r.kind === 'nft_transfer')) {
    fail('list draft contains a tx that neither creates the listing nor moves the NFT');
  }
  const contractHash = ctx.listingContractHash ?? exp.knownListingContractHash ?? null;
  if (!contractHash) fail('list transfer tx arrived without the listing it locks into');
  const expectedListingNftID = ctx.listingNftID ?? exp.knownListingNftID ?? null;
  const expectedListingNftGenesis = ctx.listingNftGenesis ?? exp.knownListingNftGenesis ?? null;
  if (!expectedListingNftID || !expectedListingNftGenesis) {
    fail('list transfer tx arrived without the listing NFT identity it locks into');
  }
  recordPhase(ctx, report, 'list_transfer', exp);
  const nftOutputs = allOf(outputs, 'nft');
  if (nftOutputs.length !== 1 || nftOutputs[0].index !== 0) fail('list transfer tx must move the NFT at output 0');
  if (hex(nftOutputs[0].cls.owner) !== contractHash) fail('list transfer tx sends the NFT somewhere other than the listing contract');
  if (!nftMatches(nftOutputs[0].cls, exp.nft)) fail('list transfer tx moves another NFT than the one the owner named');
  if (nftOutputs[0].cls.nftID !== expectedListingNftID || nftOutputs[0].cls.genesisHash !== expectedListingNftGenesis) {
    fail('list transfer tx moves an NFT whose genesis / nftID does not match the listing contract');
  }
  const change = sumOwnChange(outputs, ctx, 'list transfer tx', (o) => isClass(o, 'nft'));
  return assertMinerFee('list transfer tx', signed, change, exp, DUST);
}

/** The dust-only tx that mints the check / escrow utxos an action needs. */
function auditPrepTx(
  item: AuditedTx,
  exp: NftDraftAuditExpectation,
  ctx: AuditContext,
  report: NftDraftAuditReport,
  label: string,
  rule: { contractOutputs: number; escrow: 'none' | 'required' },
): bigint {
  recordPhase(ctx, report, 'prep', exp);
  const { signed } = auditSignedInputs(item, ctx, exp);
  const outputs = classifyOutputs(item.tx);
  let contractOutputs = 0;
  let escrowOutputs = 0;
  let change = 0n;
  for (const output of outputs) {
    switch (output.cls.kind) {
      case 'op_return':
        break;
      case 'p2pkh':
        if (!sameBytes(output.cls.hash160, ctx.walletHash160)) {
          fail(`${label} pays output ${output.index} to someone other than the wallet`);
        }
        change += output.satoshis;
        break;
      case 'contract':
        if (output.satoshis !== DUST) fail(`${label} output ${output.index} is a contract output with ${output.satoshis} sats`);
        contractOutputs += 1;
        break;
      case 'escrow': {
        if (output.satoshis !== DUST) fail(`${label} escrow output ${output.index} holds ${output.satoshis} sats`);
        const listing = requireListing(exp);
        const escrow = output.cls.data;
        if (!sameBytes(escrow.buyerAddr, ctx.walletHash160)) fail(`${label} escrow belongs to another buyer`);
        if (listing.kind !== 'ft' || !listing.tokenID || !listing.tokenCodeHash) fail('an FT escrow needs an FT-priced listing');
        // Same four fields the SDK's assertEscrowMatchesListing compares.
        if (!sameBytes(escrow.sellerAddr, listing.sellerAddr) || !sameBytes(escrow.feeAddr, listing.feeAddr)
          || !sameBytes(escrow.tokenID, listing.tokenID) || !sameBytes(escrow.tokenCodeHash, listing.tokenCodeHash)) {
          fail(`${label} escrow does not match the listing's seller / platform fee / currency`);
        }
        if (hex(escrow.listingOutpoint) !== listingOutpointBufferHex(exp)) {
          fail(`${label} escrow is tied to another listing`);
        }
        const escrowNftOutpointHex = hex(escrow.nftOutpoint);
        if (escrow.nftOutpoint.length !== 36 || escrow.nftOutpoint.every((b) => b === 0)) {
          fail(`${label} escrow has an empty or invalid nftOutpoint`);
        }
        if (exp.expectedNftOutpoint && escrowNftOutpointHex !== outpointBufferHex(exp.expectedNftOutpoint)) {
          fail(`${label} escrow nftOutpoint does not match the locked NFT`);
        }
        const escrowExpectedHashHex = hex(escrow.expectedHashOutputs);
        if (escrow.expectedHashOutputs.length !== 32 || escrow.expectedHashOutputs.every((b) => b === 0)) {
          fail(`${label} escrow has an empty or invalid expectedHashOutputs`);
        }
        if (exp.expectedEscrowHashOutputs && escrowExpectedHashHex !== exp.expectedEscrowHashOutputs.trim().toLowerCase()) {
          fail(`${label} escrow expectedHashOutputs does not match the expected settlement outputs`);
        }
        report.escrowHash = output.cls.contractHash;
        report.escrowNftOutpoint = escrowNftOutpointHex;
        report.escrowExpectedHashOutputs = escrowExpectedHashHex;
        escrowOutputs += 1;
        break;
      }
      default:
        fail(`${label} carries an unexpected ${output.cls.kind} output at ${output.index}`);
    }
  }
  if (contractOutputs !== rule.contractOutputs) {
    fail(`${label} creates ${contractOutputs} contract outputs, expected ${rule.contractOutputs}`);
  }
  if (rule.escrow === 'required' && escrowOutputs !== 1) fail(`${label} must create exactly one FT escrow contract`);
  if (rule.escrow === 'none' && escrowOutputs !== 0) fail(`${label} must not create an FT escrow contract`);
  return assertMinerFee(label, signed, change, exp, 0n);
}

/** 36-byte outpoint buffer (32-byte little-endian txid + LE vout), as hex. */
function outpointBufferHex(outpoint: { txid: string; vout: number }): string {
  const txid = outpoint.txid.toLowerCase();
  const vout = Number(outpoint.vout);
  const buf = Buffer.alloc(36);
  Buffer.from(txid, 'hex').reverse().copy(buf, 0);
  buf.writeUInt32LE(vout, 32);
  return hex(buf);
}

/** 36-byte outpoint buffer of the listing (32-byte little-endian txid + LE vout), as hex. */
function listingOutpointBufferHex(exp: NftDraftAuditExpectation): string {
  return outpointBufferHex(exp.listingOutpoint!);
}

/** Double-SHA256 hash of all serialized outputs of an MVC transaction (matches `Common.hash256` / `expectedHashOutputs`). */
function hashTransactionOutputsHex(tx: mvc.Transaction): string {
  const chunks: Buffer[] = [];
  for (const output of tx.outputs) {
    const scriptBuf = output.script.toBuffer();
    const valueBuf = Buffer.alloc(8);
    valueBuf.writeBigUInt64LE(BigInt(String(output.satoshis)), 0);
    const len = scriptBuf.length;
    let varint: Buffer;
    if (len < 0xfd) {
      varint = Buffer.from([len]);
    } else if (len <= 0xffff) {
      varint = Buffer.alloc(3);
      varint[0] = 0xfd;
      varint.writeUInt16LE(len, 1);
    } else {
      varint = Buffer.alloc(5);
      varint[0] = 0xfe;
      varint.writeUInt32LE(len, 1);
    }
    chunks.push(valueBuf, varint, scriptBuf);
  }
  return hex(mvc.crypto.Hash.sha256sha256(Buffer.concat(chunks)));
}

function auditSpaceBuyTx(item: AuditedTx, exp: NftDraftAuditExpectation, ctx: AuditContext, report: NftDraftAuditReport): bigint {
  recordPhase(ctx, report, 'space_buy', exp);
  const listing = requireListing(exp);
  if (listing.kind !== 'space' || listing.priceSats == null) fail('expected a SPACE-priced listing');
  const { signed } = auditSignedInputs(item, ctx, exp);
  if (outpointOfInput(item.tx, 0) !== listingOutpointString(exp)) fail('buy tx does not spend the listing');
  const outputs = classifyOutputs(item.tx);
  let paid = 0n;
  let change = 0n;
  let nftToWallet = 0;
  for (const output of outputs) {
    switch (output.cls.kind) {
      case 'op_return':
        break;
      case 'nft':
        if (!sameBytes(output.cls.owner, ctx.walletHash160) || !sameListingNft(output.cls, listing)) {
          fail('buy tx sends the NFT somewhere other than the buyer, or another NFT');
        }
        nftToWallet += 1;
        break;
      case 'p2pkh':
        if (sameBytes(output.cls.hash160, ctx.walletHash160)) {
          change += output.satoshis;
        } else if (sameBytes(output.cls.hash160, listing.sellerAddr) && output.satoshis === listing.priceSats) {
          paid += output.satoshis;
        } else if (sameBytes(output.cls.hash160, listing.feeAddr) && listing.feeAmount > 0n && output.satoshis === listing.feeAmount) {
          paid += output.satoshis;
        } else {
          fail(`buy tx pays ${output.satoshis} sats to an address that is neither the seller nor the platform`);
        }
        break;
      default:
        fail(`buy tx carries an unexpected ${output.cls.kind} output at ${output.index}`);
    }
  }
  if (nftToWallet !== 1) fail('buy tx must deliver exactly one NFT to the buyer');
  if (paid !== listing.priceSats + listing.feeAmount) {
    fail(`buy tx pays out ${paid} sats, expected ask + platform fee = ${listing.priceSats + listing.feeAmount}`);
  }
  // The ask and the fee leave the wallet on purpose; only the rest may be miner fee.
  return assertMinerFee('buy tx', signed, change + paid, exp, CONTRACT_INPUT_ALLOWANCE);
}

function auditFtDepositTx(item: AuditedTx, exp: NftDraftAuditExpectation, ctx: AuditContext, report: NftDraftAuditReport): bigint {
  const listing = requireListing(exp);
  if (listing.kind !== 'ft' || listing.tokenAmount == null) fail('expected an FT-priced listing');
  const escrowHash = exp.knownEscrowHash ?? null;
  if (!escrowHash) fail('FT deposit tx arrived without the escrow its prep tx created');
  recordPhase(ctx, report, 'ft_deposit', exp);
  const { signed, tokenIn } = auditSignedInputs(item, ctx, exp);
  const tokenCodeHash = hex(listing.tokenCodeHash);
  const tokenId = hex(listing.tokenID);
  const depositAmount = listing.tokenAmount + listing.feeAmount;
  let tokenInTotal = 0n;
  for (const token of tokenIn) {
    if (token.codeHash !== tokenCodeHash || token.tokenId !== tokenId) fail('deposit tx spends an FT other than the listing currency');
    tokenInTotal += token.amount;
  }
  let escrowOut = 0;
  let change = 0n;
  let tokenChange = 0n;
  for (const output of classifyOutputs(item.tx)) {
    switch (output.cls.kind) {
      case 'op_return':
        break;
      case 'p2pkh':
        if (!sameBytes(output.cls.hash160, ctx.walletHash160)) fail('deposit tx pays SPACE to someone other than the buyer');
        change += output.satoshis;
        break;
      case 'token':
        if (output.cls.codeHash !== tokenCodeHash || output.cls.tokenId !== tokenId) fail('deposit tx outputs an FT other than the listing currency');
        if (sameBytes(output.cls.owner, ctx.walletHash160)) {
          tokenChange += output.cls.amount;
          change += output.satoshis;
        } else if (hex(output.cls.owner) === escrowHash && output.cls.amount === depositAmount && escrowOut === 0) {
          escrowOut += 1;
        } else {
          fail('deposit tx sends FT somewhere other than the escrow contract or the buyer');
        }
        break;
      default:
        fail(`deposit tx carries an unexpected ${output.cls.kind} output at ${output.index}`);
    }
  }
  if (escrowOut !== 1) fail('deposit tx must escrow exactly ask + platform fee');
  if (tokenInTotal - depositAmount !== tokenChange) {
    fail(`deposit tx does not return the FT change: in ${tokenInTotal}, escrow ${depositAmount}, change ${tokenChange}`);
  }
  return assertMinerFee('deposit tx', signed, change, exp, CONTRACT_INPUT_ALLOWANCE);
}

function auditFtSettleTx(item: AuditedTx, exp: NftDraftAuditExpectation, ctx: AuditContext, report: NftDraftAuditReport): bigint {
  recordPhase(ctx, report, 'ft_settle', exp);
  const listing = requireListing(exp);
  if (listing.kind !== 'ft' || listing.tokenAmount == null) fail('expected an FT-priced listing');
  const { signed } = auditSignedInputs(item, ctx, exp);
  if (item.requests.length !== 1 || item.requests[0].kind !== 'p2pkh') {
    fail('settle tx must ask the buyer to sign exactly one fee input');
  }
  if (outpointOfInput(item.tx, 0) !== listingOutpointString(exp)) fail('settle tx does not spend the listing');
  if (exp.knownEscrowNftOutpoint) {
    const lockedNftInput = item.tx.inputs[1];
    if (!lockedNftInput) fail('settle tx is missing the locked NFT input');
    const actualNftOutpointHex = outpointBufferHex({
      txid: Buffer.from(lockedNftInput.prevTxId).toString('hex'),
      vout: Number(lockedNftInput.outputIndex),
    });
    if (actualNftOutpointHex !== exp.knownEscrowNftOutpoint.toLowerCase()) {
      fail('settle tx locked NFT input does not match the escrow nftOutpoint');
    }
  }
  if (exp.knownEscrowExpectedHashOutputs) {
    const actualOutputsHash = hashTransactionOutputsHex(item.tx);
    if (actualOutputsHash !== exp.knownEscrowExpectedHashOutputs.toLowerCase()) {
      fail('settle tx outputs hash does not match the escrow expectedHashOutputs');
    }
  }
  const tokenCodeHash = hex(listing.tokenCodeHash);
  const tokenId = hex(listing.tokenID);
  let nftToWallet = 0;
  let toSeller = 0n;
  let toFee = 0n;
  for (const output of classifyOutputs(item.tx)) {
    switch (output.cls.kind) {
      case 'op_return':
        break;
      case 'nft':
        if (!sameBytes(output.cls.owner, ctx.walletHash160) || !sameListingNft(output.cls, listing)) {
          fail('settle tx sends the NFT somewhere other than the buyer, or another NFT');
        }
        nftToWallet += 1;
        break;
      case 'token':
        if (output.cls.codeHash !== tokenCodeHash || output.cls.tokenId !== tokenId) {
          fail('settle tx outputs an FT other than the listing currency');
        }
        if (sameBytes(output.cls.owner, listing.sellerAddr) && output.cls.amount === listing.tokenAmount) {
          toSeller += output.cls.amount;
        } else if (sameBytes(output.cls.owner, listing.feeAddr) && listing.feeAmount > 0n && output.cls.amount === listing.feeAmount) {
          toFee += output.cls.amount;
        } else {
          fail('settle tx sends FT somewhere other than the seller or the platform');
        }
        break;
      default:
        fail(`settle tx carries an unexpected ${output.cls.kind} output at ${output.index}`);
    }
  }
  if (nftToWallet !== 1) fail('settle tx must deliver exactly one NFT to the buyer');
  if (toSeller !== listing.tokenAmount || toFee !== listing.feeAmount) {
    fail(`settle tx pays the seller ${toSeller} and the platform ${toFee}, expected ${listing.tokenAmount} + ${listing.feeAmount}`);
  }
  // Everything the fee input holds is burned: no SPACE output comes back.
  return assertMinerFee('settle tx', signed, 0n, exp, CONTRACT_INPUT_ALLOWANCE);
}

function auditCancelTx(item: AuditedTx, exp: NftDraftAuditExpectation, ctx: AuditContext, report: NftDraftAuditReport): bigint {
  recordPhase(ctx, report, 'cancel', exp);
  const listing = requireListing(exp);
  if (!sameBytes(listing.sellerAddr, ctx.walletHash160)) fail('only the seller can cancel a listing');
  const { signed } = auditSignedInputs(item, ctx, exp);
  if (outpointOfInput(item.tx, 0) !== listingOutpointString(exp)) fail('cancel tx does not spend the listing');
  const outputs = classifyOutputs(item.tx);
  const nftToWallet = outputs.filter(
    (o) => o.cls.kind === 'nft' && sameBytes(o.cls.owner, ctx.walletHash160) && sameListingNft(o.cls, listing),
  ).length;
  if (nftToWallet !== 1 || outputs.filter((o) => o.cls.kind === 'nft').length !== 1) {
    fail('cancel tx must return exactly the listed NFT to the seller');
  }
  const change = sumOwnChange(outputs, ctx, 'cancel tx', (o) => isClass(o, 'nft'));
  return assertMinerFee('cancel tx', signed, change, exp, CONTRACT_INPUT_ALLOWANCE);
}

function auditRefundTx(item: AuditedTx, exp: NftDraftAuditExpectation, ctx: AuditContext, report: NftDraftAuditReport): bigint {
  recordPhase(ctx, report, 'refund', exp);
  if (!exp.deposit) fail('refund expectations are missing');
  const { signed } = auditSignedInputs(item, ctx, exp);
  const spendsDeposit = item.tx.inputs.some((_, index) => outpointOfInput(item.tx, index) === `${exp.deposit!.tokenTxid.toLowerCase()}:${exp.deposit!.tokenVout}`);
  if (!spendsDeposit) fail('refund tx does not spend the FT deposit');
  let refunded = 0n;
  let refundOutputs = 0;
  for (const output of classifyOutputs(item.tx)) {
    if (output.cls.kind !== 'token') continue;
    if (output.cls.codeHash !== exp.deposit.currency.codeHash || output.cls.tokenId !== exp.deposit.currency.tokenId) {
      fail('refund tx outputs an FT other than the deposited one');
    }
    if (!sameBytes(output.cls.owner, ctx.walletHash160)) fail('refund tx sends the FT to someone other than the depositor');
    refunded += output.cls.amount;
    refundOutputs += 1;
  }
  if (refundOutputs !== 1) fail('refund tx must return exactly one FT output to the depositor');
  if (exp.deposit.amount != null && refunded !== exp.deposit.amount) {
    fail(`refund tx returns ${refunded} FT units, expected ${exp.deposit.amount}`);
  }
  const change = sumOwnChange(classifyOutputs(item.tx), ctx, 'refund tx', (o) => isClass(o, 'token'));
  return assertMinerFee('refund tx', signed, change, exp, CONTRACT_INPUT_ALLOWANCE);
}

/** A dust-only prep tx: every signed input is P2PKH and no NFT / FT / payment moves. */
function isPrepOnly(item: AuditedTx): boolean {
  return item.requests.every((r) => r.kind === 'p2pkh')
    && classifyOutputs(item.tx).every((o) => o.cls.kind === 'p2pkh' || o.cls.kind === 'op_return' || o.cls.kind === 'contract' || o.cls.kind === 'escrow');
}

/**
 * Audit one signing round of a draft. Multi-step drafts call this once per
 * round, carrying `knownListingContractHash` / `knownEscrowHash` from the
 * previous round's report.
 */
export function auditNftMarketSignRequests(
  signRequests: NftMarketSignRequestItem[],
  exp: NftDraftAuditExpectation,
): NftDraftAuditReport {
  const walletAddress = String(exp.walletAddress || '').trim();
  if (!walletAddress) fail('wallet address is missing');
  if (!Array.isArray(signRequests) || signRequests.length === 0) fail('the draft carries no sign requests');
  const ctx: AuditContext = {
    walletHash160: hash160FromAddress(walletAddress),
    listingContractHash: exp.knownListingContractHash ?? null,
    listingNftID: exp.knownListingNftID ?? null,
    listingNftGenesis: exp.knownListingNftGenesis ?? null,
    seenPhases: new Set(exp.seenPhases ?? []),
  };
  const report: NftDraftAuditReport = { transactions: 0, signedInputs: 0, phases: [], minerFeeSats: 0n };

  for (const item of groupTransactions(signRequests)) {
    const kinds = new Set(item.requests.map((r) => String(r.kind || 'p2pkh')));
    const outputKinds = new Set(classifyOutputs(item.tx).map((o) => o.cls.kind));
    const spendsListing = exp.listingOutpoint != null && outpointOfInput(item.tx, 0) === listingOutpointString(exp);
    let txFee = 0n;

    switch (exp.action) {
      case 'list':
        txFee = auditListTx(item, exp, ctx, report);
        break;
      case 'buy':
        if (kinds.has('token_transfer')) {
          txFee = auditFtDepositTx(item, exp, ctx, report);
        } else if (spendsListing) {
          if (outputKinds.has('token')) txFee = auditFtSettleTx(item, exp, ctx, report);
          else txFee = auditSpaceBuyTx(item, exp, ctx, report);
        } else if (isPrepOnly(item)) {
          txFee = auditPrepTx(item, exp, ctx, report, 'buy prep tx', exp.listing?.kind === 'ft'
            ? { contractOutputs: 3, escrow: 'required' }
            : { contractOutputs: 1, escrow: 'none' });
        } else {
          fail('buy draft contains a tx that is neither the prep, the purchase nor the settle');
        }
        break;
      case 'cancel':
        if (kinds.has('sell_cancel')) txFee = auditCancelTx(item, exp, ctx, report);
        else if (isPrepOnly(item)) txFee = auditPrepTx(item, exp, ctx, report, 'cancel prep tx', { contractOutputs: 1, escrow: 'none' });
        else fail('cancel draft contains a tx that is neither the prep nor the cancellation');
        break;
      case 'refund':
        if (kinds.has('deposit_refund')) txFee = auditRefundTx(item, exp, ctx, report);
        else if (isPrepOnly(item)) txFee = auditPrepTx(item, exp, ctx, report, 'refund prep tx', { contractOutputs: 1, escrow: 'none' });
        else fail('refund draft contains a tx that is neither the prep nor the refund');
        break;
    }
    report.minerFeeSats += txFee;
    const cumulativeFee = (exp.priorMinerFeeSats ?? 0n) + report.minerFeeSats;
    if (cumulativeFee > exp.maxMinerFeeSats) {
      fail(`${exp.action} draft burns up to ${cumulativeFee} sats cumulatively as miner fee, above the ${exp.maxMinerFeeSats} ceiling`);
    }
    report.transactions += 1;
    report.signedInputs += item.requests.length;
  }

  if (exp.action === 'list' && ctx.listingContractHash) report.listingContractHash = ctx.listingContractHash;
  if (exp.action === 'list' && ctx.listingNftID) report.listingNftID = ctx.listingNftID;
  if (exp.action === 'list' && ctx.listingNftGenesis) report.listingNftGenesis = ctx.listingNftGenesis;
  return report;
}

// ---------------------------------------------------------------------------
// Blind box draws (metaid.market/nft blind boxes)
// ---------------------------------------------------------------------------

/** What a blind box draw is allowed to cost the wallet, as read from the box page and the market's fee config. */
export interface BlindboxDrawAuditExpectation {
  walletAddress: string;
  maxMinerFeeSats: bigint;
  currencyKind: 'space' | 'ft';
  /** The FT v3 the box is priced in (FT payments only). */
  token?: { codeHash: string; tokenId: string };
  creatorAddress: string;
  creatorAmount: bigint;
  /** Platform fee address; null when the draw carries no fee. */
  feeAddress: string | null;
  feeAmount: bigint;
  /** Second round of an FT payment: the transfer check the first round created. */
  knownCheckOutpoint?: { txid: string; vout: number };
  /** Expected signing phase for this round (prevents cross-round replay). */
  expectedPhase?: 'pay' | 'prep' | 'transfer';
}

export interface BlindboxDrawAuditReport {
  transactions: number;
  signedInputs: number;
  /** First round of an FT payment: the transfer-check outpoint it creates. */
  checkOutpoint?: { txid: string; vout: number };
}

interface TransferCheckData {
  receivers: Array<{ hash160: Buffer; amount: bigint }>;
  tokenCodeHash: string;
  tokenId: string;
}

const BLINDBOX_LABEL = 'blind box draw payment';
/** `data_len(4) ‖ version(1)` that follows every mcp02 data part. */
const TRANSFER_CHECK_TRAILER = 5;

/**
 * The recipients, amounts and token a TokenTransferCheck locking script
 * pins, or null when the script is not one. Its data part is
 * `OP_RETURN OP_PUSHDATA1 <len>` ‖ nSenders(4) ‖ amounts(8 × n) ‖
 * hash160s(20 × n) ‖ nReceivers(4) ‖ codeHash(20) ‖ tokenID(20) ‖ trailer(5).
 */
function parseTransferCheck(script: Buffer): TransferCheckData | null {
  const codeHash = helperContractCodeHash(script);
  if (!codeHash || !FT_V3_TRANSFER_CHECK_CODE_HASHES.has(codeHash)) return null;
  for (let start = script.length - TRANSFER_CHECK_TRAILER - 53; start >= 0; start -= 1) {
    if (script[start] !== 0x6a || script[start + 1] !== 0x4c) continue;
    const len = script[start + 2];
    if (start + 3 + len !== script.length) continue;
    const data = script.subarray(start + 3);
    const n = (len - 4 - 4 - 40 - TRANSFER_CHECK_TRAILER) / 28;
    if (!Number.isInteger(n) || n < 1 || n > 100) return null;
    const nSenders = data.readUInt32LE(0);
    const nReceivers = data.readUInt32LE(4 + n * 28);
    if (nReceivers !== n || nSenders < 1 || nSenders > 20) return null;
    const receivers: TransferCheckData['receivers'] = [];
    for (let r = 0; r < n; r += 1) {
      receivers.push({
        amount: data.readBigUInt64LE(4 + r * 8),
        hash160: Buffer.from(data.subarray(4 + n * 8 + r * 20, 4 + n * 8 + r * 20 + 20)),
      });
    }
    return {
      receivers,
      tokenCodeHash: hex(data.subarray(len - 45, len - 25)),
      tokenId: hex(data.subarray(len - 25, len - 5)),
    };
  }
  return null;
}

function toNftMarketSignRequest(request: NftBlindboxSignRequest): NftMarketSignRequestItem {
  return {
    txIndex: Number(request?.txIndex ?? 0),
    inputIndex: Number(request?.inputIndex),
    txHex: String(request?.txHex || ''),
    scriptHex: String(request?.scriptHex || ''),
    satoshis: Number(request?.satoshis ?? 0),
    sigtype: request?.sighashType,
    address: request?.address,
    kind: request?.kind,
    message: request?.description,
  };
}

/**
 * Audit one signing round of a blind box draw. A draw is a payment: the
 * buyer signs a transaction that pays the creator and the market's fee, and
 * the market delivers the NFTs afterwards.
 *
 *   - SPACE: one transaction — creator and platform paid exactly once, the
 *     rest is the wallet's own change.
 *   - FT: round 1 creates a 546-sat TokenTransferCheck whose pinned
 *     recipients / amounts / token must be the approved split; round 2 spends
 *     that check and the wallet's own FT, pays the same split, and returns
 *     the FT change to the wallet (what is signed in must equal what is paid
 *     out plus that change).
 *
 * Only the wallet's own inputs are ever signed, always SIGHASH_ALL.
 */
export function auditBlindboxDrawSignRequests(
  signRequests: NftBlindboxSignRequest[],
  exp: BlindboxDrawAuditExpectation,
): BlindboxDrawAuditReport {
  const walletAddress = String(exp.walletAddress || '').trim();
  if (!walletAddress) fail('wallet address is missing');
  if (!Array.isArray(signRequests) || signRequests.length === 0) fail('the draw draft carries no sign requests');
  const items = groupTransactions(signRequests.map(toNftMarketSignRequest));
  if (items.length !== 1) fail(`a ${BLINDBOX_LABEL} round carries ${items.length} transactions; expected 1`);
  const item = items[0];
  const ctx: AuditContext = {
    walletHash160: hash160FromAddress(walletAddress),
    listingContractHash: null,
    listingNftID: null,
    listingNftGenesis: null,
    seenPhases: new Set(),
  };
  const bound = { walletAddress, maxMinerFeeSats: exp.maxMinerFeeSats } as NftDraftAuditExpectation;
  const { signed, tokenIn } = auditSignedInputs(item, ctx, bound);
  const outputs = classifyOutputs(item.tx);
  const report: BlindboxDrawAuditReport = { transactions: 1, signedInputs: item.requests.length };
  const creatorHash = hash160FromAddress(exp.creatorAddress);
  const hasFee = exp.feeAmount > 0n;
  if (exp.creatorAmount <= 0n) fail(`${BLINDBOX_LABEL}: must pay the creator`);
  if (hasFee && !exp.feeAddress) fail(`${BLINDBOX_LABEL}: carries a platform fee but its address is unknown`);
  const feeHash = hasFee && exp.feeAddress ? hash160FromAddress(exp.feeAddress) : null;
  const sameCreatorAndFee = Boolean(feeHash && sameBytes(creatorHash, feeHash));
  const isP2pkhOnly = item.requests.every((r) => String(r.kind || 'p2pkh') === 'p2pkh');

  if (exp.currencyKind === 'space') {
    if (exp.expectedPhase && exp.expectedPhase !== 'pay') {
      fail(`${BLINDBOX_LABEL}: unexpected phase "${exp.expectedPhase}" for a SPACE draw`);
    }
    if (!isP2pkhOnly) fail(`${BLINDBOX_LABEL}: a SPACE draw payment only signs the wallet's own utxos`);
    const paid = new Set<number>();
    const payOnce = (who: string, hash: Buffer, amount: bigint): void => {
      const hits = outputs.filter((o) => isClass(o, 'p2pkh') && sameBytes(o.cls.hash160, hash));
      if (hits.length !== 1 || hits[0].satoshis !== amount) {
        fail(
          `${BLINDBOX_LABEL}: must pay the ${who} exactly ${amount} sats once`
          + `${hits.length ? ` (found ${hits.map((h) => `${h.satoshis} at output ${h.index}`).join(', ')})` : ''}`,
        );
      }
      paid.add(hits[0].index);
    };
    if (sameCreatorAndFee) {
      // Self-issued / official blind boxes may share creatorAddress and feeAddress;
      // accept either one merged output (creatorAmount + feeAmount) or two split outputs.
      const hits = outputs.filter((o) => isClass(o, 'p2pkh') && sameBytes(o.cls.hash160, creatorHash));
      const combined = exp.creatorAmount + exp.feeAmount;
      const isMerged = hits.length === 1 && hits[0].satoshis === combined;
      const isSplit = hits.length === 2 && (
        (hits[0].satoshis === exp.creatorAmount && hits[1].satoshis === exp.feeAmount)
        || (hits[0].satoshis === exp.feeAmount && hits[1].satoshis === exp.creatorAmount)
      );
      if (!isMerged && !isSplit) {
        fail(
          `${BLINDBOX_LABEL}: must pay the creator+platform address exactly ${combined} sats`
          + `${hits.length ? ` (found ${hits.map((h) => `${h.satoshis} at output ${h.index}`).join(', ')})` : ''}`,
        );
      }
      for (const hit of hits) paid.add(hit.index);
    } else {
      payOnce('creator', creatorHash, exp.creatorAmount);
      if (feeHash) payOnce('platform', feeHash, exp.feeAmount);
    }
    const change = sumOwnChange(outputs, ctx, BLINDBOX_LABEL, (o) => paid.has(o.index));
    // What leaves for the creator and the platform is the price, not a fee.
    assertMinerFee(BLINDBOX_LABEL, signed, change + exp.creatorAmount + exp.feeAmount, bound, 0n);
    return report;
  }

  // ---- FT payment ----
  if (!exp.token) fail(`${BLINDBOX_LABEL}: the payment currency is unknown`);
  if (exp.expectedPhase === 'pay') {
    fail(`${BLINDBOX_LABEL}: unexpected phase "pay" for an FT draw`);
  }
  for (const input of tokenIn) {
    if (input.codeHash !== exp.token.codeHash || input.tokenId !== exp.token.tokenId) {
      fail(`${BLINDBOX_LABEL}: signs an FT other than the box currency`);
    }
  }
  const tokens = allOf(outputs, 'token');
  const others = outputs.filter((o) => !isClass(o, 'p2pkh') && !isClass(o, 'token') && !isClass(o, 'op_return'));

  if (tokenIn.length === 0) {
    if (exp.expectedPhase === 'transfer') {
      fail(`${BLINDBOX_LABEL}: expected the FT transfer tx in round 2, got a prep tx instead`);
    }
    // Round 1: creates the transfer check at dust; everything else is own change.
    if (!isP2pkhOnly) fail(`${BLINDBOX_LABEL}: the FT prep only signs the wallet's own utxos`);
    const checks = outputs.filter((o) => parseTransferCheck(item.tx.outputs[o.index].script.toBuffer()));
    if (checks.length !== 1 || checks[0].satoshis !== DUST) {
      fail(`${BLINDBOX_LABEL}: the FT prep must create exactly one ${DUST}-sat transfer check`);
    }
    if (tokens.length > 0) fail(`${BLINDBOX_LABEL}: the FT prep must not move FT`);
    const stray = others.filter((o) => o.index !== checks[0].index);
    if (stray.length > 0) {
      fail(`${BLINDBOX_LABEL}: the FT prep carries output ${stray[0].index}, which is neither the transfer check nor the wallet's change`);
    }
    const check = parseTransferCheck(item.tx.outputs[checks[0].index].script.toBuffer()) as TransferCheckData;
    const combinedFt = exp.creatorAmount + exp.feeAmount;
    const mergedFirst = sameCreatorAndFee
      && check.receivers.length >= 1
      && sameBytes(check.receivers[0].hash160, creatorHash)
      && check.receivers[0].amount === combinedFt;
    const expected = mergedFirst
      ? [{ hash160: creatorHash, amount: combinedFt }]
      : [
          { hash160: creatorHash, amount: exp.creatorAmount },
          ...(feeHash ? [{ hash160: feeHash, amount: exp.feeAmount }] : []),
        ];
    if (check.receivers.length < expected.length) {
      fail(`${BLINDBOX_LABEL}: the transfer check has ${check.receivers.length} recipients, expected at least ${expected.length}`);
    }
    check.receivers.forEach((receiver, index) => {
      const want = expected[index];
      if (want) {
        if (!sameBytes(receiver.hash160, want.hash160) || receiver.amount !== want.amount) {
          fail(`${BLINDBOX_LABEL}: the transfer check pays output ${index} to someone other than the approved creator / platform split`);
        }
      } else if (!sameBytes(receiver.hash160, ctx.walletHash160)) {
        fail(`${BLINDBOX_LABEL}: the transfer check pays a third party that is not the wallet`);
      }
    });
    if (check.tokenCodeHash !== exp.token.codeHash || check.tokenId !== exp.token.tokenId) {
      fail(`${BLINDBOX_LABEL}: the transfer check is for another FT`);
    }
    const change = sumOwnChange(outputs, ctx, BLINDBOX_LABEL, (o) => o.index === checks[0].index);
    assertMinerFee(BLINDBOX_LABEL, signed, change, bound, DUST);
    return { ...report, checkOutpoint: { txid: String(item.tx.id).toLowerCase(), vout: checks[0].index } };
  }

  // Round 2: the FT split transfer itself.
  if (exp.expectedPhase === 'prep' && exp.knownCheckOutpoint) {
    fail(`${BLINDBOX_LABEL}: expected the FT prep tx in round 1, got an FT transfer tx instead`);
  }
  if (!exp.knownCheckOutpoint) fail(`${BLINDBOX_LABEL}: the FT transfer round arrived without the transfer check its prep created`);
  const checkOutpoint = `${exp.knownCheckOutpoint.txid.toLowerCase()}:${exp.knownCheckOutpoint.vout}`;
  let checkInput = -1;
  for (let index = 0; index < item.tx.inputs.length; index += 1) {
    if (outpointOfInput(item.tx, index) === checkOutpoint) {
      checkInput = index;
      break;
    }
  }
  if (checkInput < 0) fail(`${BLINDBOX_LABEL}: the FT transfer does not spend the transfer check its prep created`);
  if (item.requests.some((r) => Number(r.inputIndex) === checkInput)) {
    fail(`${BLINDBOX_LABEL}: asked to sign the transfer check itself`);
  }
  if (others.length > 0) {
    fail(`${BLINDBOX_LABEL}: the FT transfer carries output ${others[0].index}, which is neither an FT payment nor the wallet's change`);
  }
  const paidTo = new Set<string>();
  const sameRecipientAmounts: bigint[] = [];
  let ftChange = 0n;
  for (const out of tokens) {
    if (out.cls.codeHash !== exp.token.codeHash || out.cls.tokenId !== exp.token.tokenId) {
      fail(`${BLINDBOX_LABEL}: the FT transfer pays out another FT`);
    }
    if (sameCreatorAndFee && sameBytes(out.cls.owner, creatorHash)) {
      sameRecipientAmounts.push(out.cls.amount);
    } else if (sameBytes(out.cls.owner, creatorHash)) {
      if (paidTo.has('creator') || out.cls.amount !== exp.creatorAmount) {
        fail(`${BLINDBOX_LABEL}: must pay the creator exactly ${exp.creatorAmount} units once`);
      }
      paidTo.add('creator');
    } else if (feeHash && sameBytes(out.cls.owner, feeHash)) {
      if (paidTo.has('platform') || out.cls.amount !== exp.feeAmount) {
        fail(`${BLINDBOX_LABEL}: must pay the platform exactly ${exp.feeAmount} units once`);
      }
      paidTo.add('platform');
    } else if (sameBytes(out.cls.owner, ctx.walletHash160)) {
      ftChange += out.cls.amount;
    } else {
      fail(`${BLINDBOX_LABEL}: the FT transfer pays FT to someone other than the creator, the platform and the wallet`);
    }
  }
  if (sameCreatorAndFee) {
    const combined = exp.creatorAmount + exp.feeAmount;
    const isMerged = sameRecipientAmounts.length === 1 && sameRecipientAmounts[0] === combined;
    const isSplit = sameRecipientAmounts.length === 2 && (
      (sameRecipientAmounts[0] === exp.creatorAmount && sameRecipientAmounts[1] === exp.feeAmount)
      || (sameRecipientAmounts[0] === exp.feeAmount && sameRecipientAmounts[1] === exp.creatorAmount)
    );
    if (!isMerged && !isSplit) {
      fail(`${BLINDBOX_LABEL}: must pay the creator+platform address exactly ${combined} units`);
    }
  } else if (!paidTo.has('creator') || (feeHash && !paidTo.has('platform'))) {
    fail(`${BLINDBOX_LABEL}: the FT transfer must pay the creator${feeHash ? ' and the platform' : ''} once`);
  }
  const signedIn = tokenIn.reduce((sum, input) => sum + input.amount, 0n);
  const paidOut = exp.creatorAmount + exp.feeAmount + ftChange;
  if (signedIn !== paidOut) fail(`${BLINDBOX_LABEL}: the FT transfer signs ${signedIn} units in but pays ${paidOut} out`);
  const spaceChange = sumOwnChange(outputs, ctx, BLINDBOX_LABEL, (o) => o.cls.kind !== 'p2pkh');
  const carried = DUST + item.requests
    .filter((r) => r.kind === 'token_transfer')
    .reduce((sum, r) => sum + BigInt(Math.floor(Number(r.satoshis))), 0n);
  const dustOut = tokens.reduce((sum, out) => sum + out.satoshis, 0n);
  assertMinerFee(BLINDBOX_LABEL, signed + carried, spaceChange + dustOut, bound, 0n);
  return report;
}
