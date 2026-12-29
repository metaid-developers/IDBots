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

import { NftMarketV2Sdk, TokenBuyNftV2Proto, mvc } from 'meta-contract';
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
} from './mvcNftMarketClient';

// The SDK's token proto module is the one every other FT reader in the host uses.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const ftProto = require('meta-contract/dist/mcp02/contract-proto/token.proto.js');

const SIG_HASH_ALL_FORKID = 0x41;
const DUST = 546n;
const TOKEN_BUY_CODE_HASH = String(NftMarketV2Sdk.TOKEN_BUY_NFT_V2_CODE_HASH).toLowerCase();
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
  /** buy, second signing round of an FT purchase: hash160 of the escrow the prep tx created. */
  knownEscrowHash?: string;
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
  /** list: hash160 of the listing script this round created (for the next round). */
  listingContractHash?: string;
  /** FT buy: hash160 of the escrow contract this round created (for the deposit round). */
  escrowHash?: string;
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
  | { kind: 'contract' };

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
}

const hex = (buf: Buffer | Uint8Array): string => Buffer.from(buf).toString('hex');
const sameBytes = (a: Buffer | Uint8Array, b: Buffer | Uint8Array): boolean => Buffer.from(a).equals(Buffer.from(b));
const isNullHash = (buf: Buffer): boolean => buf.length === 20 && buf.every((byte) => byte === 0);
const addressOrNone = (buf: Buffer): string => (isNullHash(buf) ? 'none' : hex(buf));

function fail(message: string): never {
  throw new Error(`NFT market draft audit refused to sign: ${message}`);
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
  return { kind: 'contract' };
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
function assertMinerFee(label: string, signed: bigint, keptByWallet: bigint, exp: NftDraftAuditExpectation, allowance: bigint): void {
  const feeLike = signed - keptByWallet + allowance;
  if (feeLike > exp.maxMinerFeeSats) {
    fail(`${label} burns up to ${feeLike} sats as miner fee, above the ${exp.maxMinerFeeSats} ceiling`);
  }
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

function auditListTx(item: AuditedTx, exp: NftDraftAuditExpectation, ctx: AuditContext, report: NftDraftAuditReport): void {
  if (!exp.nft || !exp.newListing) fail('list expectations are missing');
  const { signed } = auditSignedInputs(item, ctx, exp);
  const outputs = classifyOutputs(item.tx);
  const listingOutputs = allOf(outputs, 'listing');

  if (listingOutputs.length > 0) {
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
    report.listingContractHash = ctx.listingContractHash;
    const change = sumOwnChange(outputs, ctx, 'list fund tx', (o) => isClass(o, 'listing'));
    assertMinerFee('list fund tx', signed, change + DUST, exp, 0n);
    return;
  }

  // NFT transfer tx: the NFT moves under hash160(listing script).
  if (!item.requests.some((r) => r.kind === 'nft_transfer')) {
    fail('list draft contains a tx that neither creates the listing nor moves the NFT');
  }
  const contractHash = ctx.listingContractHash ?? exp.knownListingContractHash ?? null;
  if (!contractHash) fail('list transfer tx arrived without the listing it locks into');
  const nftOutputs = allOf(outputs, 'nft');
  if (nftOutputs.length !== 1 || nftOutputs[0].index !== 0) fail('list transfer tx must move the NFT at output 0');
  if (hex(nftOutputs[0].cls.owner) !== contractHash) fail('list transfer tx sends the NFT somewhere other than the listing contract');
  if (!nftMatches(nftOutputs[0].cls, exp.nft)) fail('list transfer tx moves another NFT than the one the owner named');
  const change = sumOwnChange(outputs, ctx, 'list transfer tx', (o) => isClass(o, 'nft'));
  assertMinerFee('list transfer tx', signed, change, exp, DUST);
}

/** The dust-only tx that mints the check / escrow utxos an action needs. */
function auditPrepTx(
  item: AuditedTx,
  exp: NftDraftAuditExpectation,
  ctx: AuditContext,
  report: NftDraftAuditReport,
  label: string,
  rule: { contractOutputs: number; escrow: 'none' | 'required' },
): void {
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
        report.escrowHash = output.cls.contractHash;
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
  assertMinerFee(label, signed, change, exp, 0n);
}

/** 36-byte outpoint buffer of the listing (32-byte little-endian txid + LE vout), as hex. */
function listingOutpointBufferHex(exp: NftDraftAuditExpectation): string {
  const txid = exp.listingOutpoint!.txid.toLowerCase();
  const vout = Number(exp.listingOutpoint!.vout);
  const buf = Buffer.alloc(36);
  Buffer.from(txid, 'hex').reverse().copy(buf, 0);
  buf.writeUInt32LE(vout, 32);
  return hex(buf);
}

function auditSpaceBuyTx(item: AuditedTx, exp: NftDraftAuditExpectation, ctx: AuditContext): void {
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
  assertMinerFee('buy tx', signed, change + paid, exp, CONTRACT_INPUT_ALLOWANCE);
}

function auditFtDepositTx(item: AuditedTx, exp: NftDraftAuditExpectation, ctx: AuditContext): void {
  const listing = requireListing(exp);
  if (listing.kind !== 'ft' || listing.tokenAmount == null) fail('expected an FT-priced listing');
  const escrowHash = exp.knownEscrowHash ?? null;
  if (!escrowHash) fail('FT deposit tx arrived without the escrow its prep tx created');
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
  assertMinerFee('deposit tx', signed, change, exp, CONTRACT_INPUT_ALLOWANCE);
}

function auditFtSettleTx(item: AuditedTx, exp: NftDraftAuditExpectation, ctx: AuditContext): void {
  const listing = requireListing(exp);
  if (listing.kind !== 'ft' || listing.tokenAmount == null) fail('expected an FT-priced listing');
  const { signed } = auditSignedInputs(item, ctx, exp);
  if (item.requests.length !== 1 || item.requests[0].kind !== 'p2pkh') {
    fail('settle tx must ask the buyer to sign exactly one fee input');
  }
  if (outpointOfInput(item.tx, 0) !== listingOutpointString(exp)) fail('settle tx does not spend the listing');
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
  assertMinerFee('settle tx', signed, 0n, exp, CONTRACT_INPUT_ALLOWANCE);
}

function auditCancelTx(item: AuditedTx, exp: NftDraftAuditExpectation, ctx: AuditContext): void {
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
  assertMinerFee('cancel tx', signed, change, exp, CONTRACT_INPUT_ALLOWANCE);
}

function auditRefundTx(item: AuditedTx, exp: NftDraftAuditExpectation, ctx: AuditContext): void {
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
  assertMinerFee('refund tx', signed, change, exp, CONTRACT_INPUT_ALLOWANCE);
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
  };
  const report: NftDraftAuditReport = { transactions: 0, signedInputs: 0 };

  for (const item of groupTransactions(signRequests)) {
    const kinds = new Set(item.requests.map((r) => String(r.kind || 'p2pkh')));
    const outputKinds = new Set(classifyOutputs(item.tx).map((o) => o.cls.kind));
    const spendsListing = exp.listingOutpoint != null && outpointOfInput(item.tx, 0) === listingOutpointString(exp);

    switch (exp.action) {
      case 'list':
        auditListTx(item, exp, ctx, report);
        break;
      case 'buy':
        if (kinds.has('token_transfer')) {
          auditFtDepositTx(item, exp, ctx);
        } else if (spendsListing) {
          if (outputKinds.has('token')) auditFtSettleTx(item, exp, ctx);
          else auditSpaceBuyTx(item, exp, ctx);
        } else if (isPrepOnly(item)) {
          auditPrepTx(item, exp, ctx, report, 'buy prep tx', exp.listing?.kind === 'ft'
            ? { contractOutputs: 3, escrow: 'required' }
            : { contractOutputs: 1, escrow: 'none' });
        } else {
          fail('buy draft contains a tx that is neither the prep, the purchase nor the settle');
        }
        break;
      case 'cancel':
        if (kinds.has('sell_cancel')) auditCancelTx(item, exp, ctx);
        else if (isPrepOnly(item)) auditPrepTx(item, exp, ctx, report, 'cancel prep tx', { contractOutputs: 1, escrow: 'none' });
        else fail('cancel draft contains a tx that is neither the prep nor the cancellation');
        break;
      case 'refund':
        if (kinds.has('deposit_refund')) auditRefundTx(item, exp, ctx);
        else if (isPrepOnly(item)) auditPrepTx(item, exp, ctx, report, 'refund prep tx', { contractOutputs: 1, escrow: 'none' });
        else fail('refund draft contains a tx that is neither the prep nor the refund');
        break;
    }
    report.transactions += 1;
    report.signedInputs += item.requests.length;
  }

  if (exp.action === 'list' && ctx.listingContractHash) report.listingContractHash = ctx.listingContractHash;
  return report;
}
