import { randomBytes } from 'crypto';
import { API_NET, NftMarketV2Sdk, mvc } from 'meta-contract';
import {
  instantiateMarketV2Listing,
  isNullAddress,
  readMarketV2Listing,
  type MarketV2Listing,
  type MarketV2ListingKind,
} from './listing';
import { NFT_OP_TRANSFER, NFT_OP_UNLOCK_FROM_CONTRACT, getNewNftScript } from './nftProto';
import {
  assertNftIdentity,
  loadNftV3UtxoState,
  type MarketV2ChainReader,
  type NftIdentityExpectation,
  type NftV3UtxoState,
} from './nftState';
import {
  DUST_LIMIT,
  MarketV2InsufficientBalanceError,
  OP_FALSE_OP_RETURN_SCRIPT_BUF,
  addContractInput,
  addP2pkhInput,
  addTxOutput,
  addressFromHash160,
  finalizeTxFee,
  hash160FromAddress,
  newMarketV2Tx,
  p2pkhScriptFromAddress,
  p2pkhScriptFromHash160,
  sha256ripemd160,
  signP2pkhInputs,
  spentOutpointsOf,
  sumInputSatoshis,
  sumOutputSatoshis,
  txSizeBytes,
  verifyEveryInput,
} from './tx';

/**
 * Offline builders for the three NFT trade actions on NFT v3 + Market V2
 * (SIGHASH_ALL), ported from the production market service flows. Every
 * builder returns TWO chained transactions and never broadcasts:
 *
 *   sell (list)   stage 1 funds the NftSellForSpaceV2 contract (the listing
 *                 UTXO is `fundingTx` vout 0); stage 2 transfers the NFT into
 *                 hash160(listing script). NOTE: this is NOT the contract's
 *                 `sell()` — that is what a buyer calls.
 *   buy           stage 1 mints a dust NftUnlockContractCheckV3 UTXO; stage 2
 *                 calls `NftSellForSpaceV2.sell()` and delivers the NFT.
 *   cancelSell    stage 1 mints the check UTXO; stage 2 calls `cancel()` and
 *                 returns the NFT to the seller (SPACE and FT listings alike).
 *
 * Inputs of a stage-2 tx are outputs of its stage-1 tx, and MVC v10 txids
 * commit to input scripts, so stage 1 is fully signed before stage 2 is built.
 * Every input of both txs is verified with the full script interpreter before
 * the builder returns.
 */

const NFT_V3_CODE_HASH_BUFFER = Buffer.from(String(NftMarketV2Sdk.NFT_V3_CODE_HASH), 'hex');
/** `NftSellForSpaceV2.sell()` takes 4..8 inputs; the first three are the listing, the NFT and the check UTXO. */
const MAX_BUYER_P2PKH_INPUTS = NftMarketV2Sdk.MAX_SPACE_INPUTS - 3;
const MAX_FUNDING_INPUTS = 20;

export interface MarketV2FundingUtxo {
  txId: string;
  outputIndex: number;
  satoshis: number;
  /** P2PKH address that owns the UTXO (must be the signing wallet). */
  address: string;
  /** `false` for 0-conf UTXOs; they are only spent after confirmed ones. */
  confirmed?: boolean;
}

export interface MarketV2TxPair {
  /** Stage-1 tx: broadcast first. */
  fundingTx: mvc.Transaction;
  /** Stage-2 tx: spends stage-1 outputs and carries the final state. */
  tx: mvc.Transaction;
  /** Wallet P2PKH inputs consumed by the stage-1 tx (safe to exclude on a rebuild). */
  fundingSpentOutpoints: string[];
  /** Every input of both txs. */
  spentOutpoints: string[];
}

/** A listing contract loaded from chain: parsed data, raw tx and rebuilt instance. */
export interface MarketV2ListingState {
  listing: MarketV2Listing;
  tx: mvc.Transaction;
  instance: any;
}

/** Finds the UTXO of one NFT while it is locked inside a listing contract. */
export type LockedNftLocator = (target: {
  contractAddress: string;
  contractHash: Buffer;
  codehash: string;
  /** Raw on-chain collection genesisHash (listings do not carry the indexer genesis). */
  genesisHash: string;
  /** Indexer ("canonical") collection genesis when the caller supplied it in that form, else ''. */
  queryGenesis: string;
  tokenIndex: string;
}) => Promise<{ txId: string; outputIndex: number } | null>;

/** What the caller believes about a listing; every given field is cross-checked against the script. */
export interface ListingExpectation extends NftIdentityExpectation {
  sellerAddress?: string;
  priceSats?: bigint | number | string;
}

/** Platform fee baked into a listing: ceil(price * bps / 10000), never below `minSats`. */
export function computePlatformFee(price: bigint, bps: number, minSats: bigint): bigint {
  const fee = (price * BigInt(bps) + 9999n) / 10000n;
  return fee > minSats ? fee : minSats;
}

export function toBigInt(value: bigint | number | string, label: string): bigint {
  if (typeof value === 'number' && !Number.isSafeInteger(value)) {
    throw new Error(`${label} must be an integer; pass a string for large values`);
  }
  const parsed = BigInt(value);
  if (parsed < 0n) throw new Error(`${label} must not be negative`);
  return parsed;
}

/** Satoshi amounts are safe as JS numbers well below MAX_SAFE_INTEGER. */
function toSatoshiNumber(value: bigint, label: string): number {
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error(`${label} exceeds the safe integer range`);
  return Number(value);
}

function assertFeeRate(feeRate: number): void {
  if (!Number.isFinite(feeRate) || feeRate <= 0) throw new Error('feeRate must be a positive number');
}

function assertFeeRatePaid(tx: mvc.Transaction, feeRate: number, label: string): void {
  const size = txSizeBytes(tx);
  const fee = sumInputSatoshis(tx) - sumOutputSatoshis(tx);
  if (fee < Math.ceil(size * feeRate)) {
    throw new Error(`${label}: fee rate ${fee / size} is below the requested ${feeRate} sat/byte`);
  }
}

function assertKeyOwnsAddress(key: mvc.PrivateKey, address: string, label: string): void {
  if (!hash160FromAddress(key.toAddress(API_NET.MAIN).toString()).equals(hash160FromAddress(address))) {
    throw new Error(`${label} private key does not match ${address}`);
  }
}

const utxoKey = (utxo: { txId: string; outputIndex: number }) => `${utxo.txId.toLowerCase()}:${utxo.outputIndex}`;

function txPair(fundingTx: mvc.Transaction, tx: mvc.Transaction): MarketV2TxPair {
  const fundingSpentOutpoints = spentOutpointsOf(fundingTx);
  return {
    fundingTx,
    tx,
    fundingSpentOutpoints,
    spentOutpoints: Array.from(new Set([...fundingSpentOutpoints, ...spentOutpointsOf(tx)])),
  };
}

interface AssembledTx {
  tx: mvc.Transaction;
  changeOutputIndex: number;
  reapplyUnlocking: () => void;
  /** Neutralize/remove the change output and return the new change index (-1 when none). */
  dropChangeOutput?: () => number;
}

/**
 * Pick wallet UTXOs and size the fee from the real serialized tx. Starts with
 * the fewest inputs and adds one whenever the picked set cannot cover the
 * outputs plus the measured fee, so the estimate is never off.
 */
function buildFundedTx(params: {
  pool: MarketV2FundingUtxo[];
  exclude?: Set<string>;
  feeRate: number;
  minChange: number;
  maxInputs: number;
  assemble: (picked: MarketV2FundingUtxo[]) => AssembledTx;
}): { tx: mvc.Transaction; picked: MarketV2FundingUtxo[] } {
  const pool = params.pool.filter((utxo) => !params.exclude?.has(utxoKey(utxo))).slice(0, params.maxInputs);
  if (!pool.length) {
    throw new MarketV2InsufficientBalanceError('No spendable MVC UTXOs after exclusions');
  }
  let lastError: unknown = null;
  for (let count = 1; count <= pool.length; count += 1) {
    const picked = pool.slice(0, count);
    const assembled = params.assemble(picked);
    assembled.reapplyUnlocking();
    const inputTotal = sumInputSatoshis(assembled.tx);
    const nonChangeTotal = sumOutputSatoshis(assembled.tx) - Number(assembled.tx.outputs[assembled.changeOutputIndex]?.satoshis ?? 0);
    const required = nonChangeTotal + Math.ceil(txSizeBytes(assembled.tx) * params.feeRate) + params.minChange;
    if (inputTotal < required && count < pool.length) continue;
    try {
      finalizeTxFee({
        tx: assembled.tx,
        changeOutputIndex: assembled.changeOutputIndex,
        feeRate: params.feeRate,
        minChange: params.minChange,
        reapplyUnlocking: assembled.reapplyUnlocking,
        dropChangeOutput: assembled.dropChangeOutput,
      });
      return { tx: assembled.tx, picked };
    } catch (error) {
      lastError = error;
      if (!(error instanceof MarketV2InsufficientBalanceError) || count >= pool.length) throw error;
    }
  }
  throw lastError instanceof Error ? lastError : new MarketV2InsufficientBalanceError('Insufficient balance');
}

/** Confirmed UTXOs largest-first, then the stage-1 change, then unconfirmed ones. */
function orderPool(walletUtxos: MarketV2FundingUtxo[], chainedChange?: MarketV2FundingUtxo | null): MarketV2FundingUtxo[] {
  const byValue = (a: MarketV2FundingUtxo, b: MarketV2FundingUtxo) => b.satoshis - a.satoshis;
  const confirmed = walletUtxos.filter((utxo) => utxo.confirmed !== false).sort(byValue);
  const unconfirmed = walletUtxos.filter((utxo) => utxo.confirmed === false).sort(byValue);
  return chainedChange ? [...confirmed, chainedChange, ...unconfirmed] : [...confirmed, ...unconfirmed];
}

function changeUtxoOf(tx: mvc.Transaction, outputIndex: number, address: string): MarketV2FundingUtxo | null {
  const output = tx.outputs[outputIndex];
  if (!output) return null;
  return { txId: tx.id, outputIndex, satoshis: Number(output.satoshis), address, confirmed: false };
}

/** Stage-1 tx with fixed contract outputs + a P2PKH change (sell funding, buy/cancel prep). */
function buildContractOutputTx(params: {
  pool: MarketV2FundingUtxo[];
  feeRate: number;
  ownerKey: mvc.PrivateKey;
  ownerAddress: string;
  outputs: Array<{ script: Buffer; satoshis: number }>;
}): { tx: mvc.Transaction; picked: MarketV2FundingUtxo[] } {
  return buildFundedTx({
    pool: params.pool,
    feeRate: params.feeRate,
    // Below the dust limit the change output is dropped and the remainder goes to the fee.
    minChange: DUST_LIMIT,
    maxInputs: MAX_FUNDING_INPUTS,
    assemble: (picked) => {
      const tx = newMarketV2Tx();
      const walletInputIndexes = picked.map((utxo) => addP2pkhInput(tx, utxo));
      for (const output of params.outputs) addTxOutput(tx, output.script, output.satoshis);
      const changeOutputIndex = tx.outputs.length;
      addTxOutput(tx, p2pkhScriptFromAddress(params.ownerAddress).toBuffer(), 0);
      return {
        tx,
        changeOutputIndex,
        reapplyUnlocking: () => signP2pkhInputs(tx, walletInputIndexes, params.ownerKey),
        dropChangeOutput: () => {
          tx.outputs.splice(changeOutputIndex, 1);
          return -1;
        },
      };
    },
  });
}

export async function loadMarketV2Listing(
  reader: MarketV2ChainReader,
  outpoint: { txId: string; outputIndex: number },
): Promise<MarketV2ListingState> {
  const { listing, tx } = await readMarketV2Listing(reader, outpoint);
  return { listing, tx, instance: instantiateMarketV2Listing(listing) };
}

function assertListingExpectations(listing: MarketV2Listing, expected: ListingExpectation | undefined): void {
  const expectedSeller = String(expected?.sellerAddress || '').trim();
  if (expectedSeller && !listing.sellerAddr.equals(hash160FromAddress(expectedSeller))) {
    throw new Error(`Listing seller mismatch (expected ${expectedSeller}, on-chain listing is ${addressFromHash160(listing.sellerAddr)})`);
  }
  if (expected?.priceSats != null && listing.kind === 'space') {
    const expectedPrice = toBigInt(expected.priceSats, 'expectedPriceSats');
    if (expectedPrice !== listing.priceSats) {
      throw new Error(`Listing price mismatch (expected ${expectedPrice} satoshis, on-chain ask is ${listing.priceSats})`);
    }
  }
}

/** Resolve the NFT locked in `listing` and prove it is the listed token. */
async function loadLockedNft(
  reader: MarketV2ChainReader,
  locateLockedNft: LockedNftLocator,
  listing: MarketV2Listing,
  expected: NftIdentityExpectation,
): Promise<NftV3UtxoState> {
  const expectedGenesis = String(expected.genesis || '').trim().toLowerCase();
  const outpoint = await locateLockedNft({
    contractAddress: listing.contractAddress,
    contractHash: listing.contractHash,
    codehash: listing.nftCodeHash.toString('hex'),
    genesisHash: listing.nftGenesis.toString('hex'),
    queryGenesis: expectedGenesis && expectedGenesis !== listing.nftGenesis.toString('hex') ? expectedGenesis : '',
    tokenIndex: listing.tokenIndex.toString(),
  });
  const nft = outpoint ? await loadNftV3UtxoState(reader, outpoint) : null;
  if (!nft || !nft.ownerHash.equals(listing.contractHash)) {
    throw new Error('NFT is not inside the listing contract (the listing is not ready yet, or already sold/cancelled)');
  }
  assertNftIdentity(nft, { ...expected, tokenIndex: listing.tokenIndex.toString() }, 'Listing');
  if (!nft.nftID.equals(listing.nftID) || !nft.genesisHash.equals(listing.nftGenesis) || nft.tokenIndex !== listing.tokenIndex) {
    throw new Error('NFT identity mismatch with the listing script');
  }
  return nft;
}

/**
 * Unlock the NFT input of a listing spend (index 1) and the check input
 * behind it: `OP_UNLOCK_FROM_CONTRACT` bound to the listing UTXO at input 0
 * and to the NftUnlockContractCheckV3 UTXO minted by the stage-1 tx.
 */
function applyListingSpendUnlocks(
  tx: mvc.Transaction,
  params: {
    nft: NftV3UtxoState;
    listingTx: mvc.Transaction;
    checkInst: any;
    checkVariantIndex: number;
    amountCheckTx: mvc.Transaction;
  },
): void {
  tx.inputs[1].setScript(
    NftMarketV2Sdk.buildNftV3UnlockCall({
      tx,
      inputIndex: 1,
      nftInst: params.nft.instance,
      nftTx: params.nft.nftTx,
      prevNftInputIndex: params.nft.backtrace.prevNftInputIndex,
      prevNftTx: params.nft.backtrace.prevNftTx,
      operation: NFT_OP_UNLOCK_FROM_CONTRACT,
      contractInputIndex: 0,
      contractTx: params.listingTx,
      amountCheckHashIndex: params.checkVariantIndex,
      amountCheckInputIndex: 2,
      amountCheckTx: params.amountCheckTx,
    }).unlockingScript,
  );
  tx.inputs[2].setScript(
    NftMarketV2Sdk.buildNftUnlockCheckV3Call({
      tx,
      inputIndex: 2,
      checkInst: params.checkInst,
      nftInputIndex: 1,
      nftTx: params.nft.nftTx,
      txNftOutputIndex: 0,
    }).unlockingScript,
  );
}

// ---------------------------------------------------------------------------
// sell (create a SPACE listing)
// ---------------------------------------------------------------------------

export interface BuildMarketV2ListParams {
  reader: MarketV2ChainReader;
  sellerKey: mvc.PrivateKey;
  sellerAddress: string;
  /** Current UTXO of the NFT to list (must be owned by `sellerKey`). */
  nftUtxo: { txId: string; outputIndex: number };
  /** SPACE ask in satoshis (>= 546). */
  priceSats: bigint | number | string;
  feeRate: number;
  fundingUtxos: MarketV2FundingUtxo[];
  /** Identity of the token the caller meant; every given field is cross-checked. */
  expected?: NftIdentityExpectation;
  /** Optional platform fee baked into the listing. Omit for a fee-less listing. */
  platformFee?: { address: string; bps: number; minSats?: bigint | number | string };
  /** 8-byte listing nonce; random when omitted. */
  salt?: Buffer;
}

export interface MarketV2ListResult extends MarketV2TxPair {
  /** The listing just created: its UTXO is `fundingTx` vout 0. */
  listing: MarketV2Listing;
  priceSats: bigint;
  feeSats: bigint;
}

export async function buildMarketV2ListTxs(params: BuildMarketV2ListParams): Promise<MarketV2ListResult> {
  assertFeeRate(params.feeRate);
  assertKeyOwnsAddress(params.sellerKey, params.sellerAddress, 'seller');
  const sellerHash = hash160FromAddress(params.sellerAddress);
  const nft = await loadNftV3UtxoState(params.reader, params.nftUtxo);
  assertNftIdentity(nft, params.expected ?? {}, 'List');
  if (!nft.ownerHash.equals(sellerHash)) {
    throw new Error('Only the current owner can list an NFT; this wallet does not hold the token');
  }

  const priceSats = toBigInt(params.priceSats, 'priceSats');
  if (priceSats < BigInt(DUST_LIMIT)) {
    throw new Error(`SPACE listing price must be at least ${DUST_LIMIT} satoshis`);
  }
  let feeAddr: Buffer = Buffer.alloc(20, 0);
  let feeSats = BigInt(0);
  if (params.platformFee && Number(params.platformFee.bps) > 0) {
    feeSats = computePlatformFee(priceSats, Number(params.platformFee.bps), toBigInt(params.platformFee.minSats ?? 0, 'platformFee.minSats'));
    // The proto rejects a non-zero SPACE fee below the dust limit.
    feeSats = feeSats > BigInt(DUST_LIMIT) ? feeSats : BigInt(DUST_LIMIT);
    feeAddr = hash160FromAddress(params.platformFee.address);
  }
  const salt = Buffer.from(params.salt ?? randomBytes(8));

  const listingInst = NftMarketV2Sdk.createNftSellForSpaceV2Instance({
    salt,
    feeAmount: feeSats,
    feeAddr,
    priceSats,
    sellerAddr: sellerHash,
    tokenIndex: nft.tokenIndex,
    nftGenesis: Buffer.from(nft.genesisHash),
    nftID: Buffer.from(nft.nftID),
    nftCodeHash: Buffer.from(NFT_V3_CODE_HASH_BUFFER),
  });
  const listingScript = listingInst.lockingScript.toBuffer();
  const contractHash = sha256ripemd160(listingScript);

  // Stage 1: create the listing contract UTXO at vout 0.
  const fund = buildContractOutputTx({
    pool: params.fundingUtxos,
    feeRate: params.feeRate,
    ownerKey: params.sellerKey,
    ownerAddress: params.sellerAddress,
    outputs: [{ script: listingScript, satoshis: DUST_LIMIT }],
  });
  verifyEveryInput(fund.tx, 'listing funding tx');
  assertFeeRatePaid(fund.tx, params.feeRate, 'listing funding tx');

  // Stage 2: transfer the NFT into hash160(listing script).
  const nftOutputSatoshis = Math.max(nft.satoshis, DUST_LIMIT);
  const transfer = buildFundedTx({
    pool: orderPool(params.fundingUtxos, changeUtxoOf(fund.tx, 1, params.sellerAddress)),
    exclude: new Set(fund.picked.map(utxoKey)),
    feeRate: params.feeRate,
    minChange: DUST_LIMIT,
    maxInputs: MAX_FUNDING_INPUTS,
    assemble: (picked) => {
      const tx = newMarketV2Tx();
      addContractInput(tx, { txId: nft.txId, outputIndex: nft.outputIndex, satoshis: nft.satoshis, lockingScript: nft.lockingScript });
      const walletInputIndexes = picked.map((utxo) => addP2pkhInput(tx, utxo));
      addTxOutput(tx, getNewNftScript(nft.lockingScript, contractHash), nftOutputSatoshis);
      addTxOutput(tx, p2pkhScriptFromAddress(params.sellerAddress).toBuffer(), 0);
      let changeOutputIndex = 1;
      return {
        tx,
        changeOutputIndex,
        reapplyUnlocking: () => {
          const call = NftMarketV2Sdk.buildNftV3UnlockCall({
            tx,
            inputIndex: 0,
            nftInst: nft.instance,
            nftTx: nft.nftTx,
            prevNftInputIndex: nft.backtrace.prevNftInputIndex,
            prevNftTx: nft.backtrace.prevNftTx,
            operation: NFT_OP_TRANSFER,
            senderPrivKey: params.sellerKey,
            receiverAddr: contractHash,
            nftOutputSatoshis,
            changeAddress: sellerHash,
            changeSatoshis: changeOutputIndex >= 0 ? Number(tx.outputs[changeOutputIndex].satoshis) : 0,
          });
          tx.inputs[0].setScript(call.unlockingScript);
          signP2pkhInputs(tx, walletInputIndexes, params.sellerKey);
        },
        dropChangeOutput: () => {
          if (changeOutputIndex >= 0) {
            tx.outputs.splice(changeOutputIndex, 1);
            changeOutputIndex = -1;
          }
          return -1;
        },
      };
    },
  });
  verifyEveryInput(transfer.tx, 'NFT transfer into listing tx');
  assertFeeRatePaid(transfer.tx, params.feeRate, 'NFT transfer into listing tx');

  return {
    ...txPair(fund.tx, transfer.tx),
    listing: {
      kind: 'space',
      txId: fund.tx.id,
      outputIndex: 0,
      satoshis: DUST_LIMIT,
      lockingScript: listingScript,
      contractHash,
      contractAddress: addressFromHash160(contractHash),
      salt,
      sellerAddr: sellerHash,
      feeAddr,
      feeAmount: feeSats,
      nftCodeHash: NFT_V3_CODE_HASH_BUFFER,
      nftID: nft.nftID,
      nftGenesis: nft.genesisHash,
      tokenIndex: nft.tokenIndex,
      priceSats,
    },
    priceSats,
    feeSats,
  };
}

// ---------------------------------------------------------------------------
// buy (take a SPACE listing)
// ---------------------------------------------------------------------------

export interface BuildMarketV2SpaceBuyParams {
  reader: MarketV2ChainReader;
  buyerKey: mvc.PrivateKey;
  buyerAddress: string;
  /** Listing contract UTXO to take. */
  listing: { txId: string; outputIndex: number };
  feeRate: number;
  fundingUtxos: MarketV2FundingUtxo[];
  locateLockedNft: LockedNftLocator;
  expected?: ListingExpectation;
  /** Buyer ceiling for ask + platform fee (`assertMaxTotalSpend`). */
  maxTotalSpendSats?: bigint | number | string;
}

export interface MarketV2BuyResult extends MarketV2TxPair {
  listing: MarketV2Listing;
  priceSats: bigint;
  feeSats: bigint;
  totalSats: bigint;
}

export async function buildMarketV2SpaceBuyTxs(params: BuildMarketV2SpaceBuyParams): Promise<MarketV2BuyResult> {
  assertFeeRate(params.feeRate);
  assertKeyOwnsAddress(params.buyerKey, params.buyerAddress, 'buyer');
  const buyerHash = hash160FromAddress(params.buyerAddress);
  const { listing, tx: listingTx, instance: listingInst } = await loadMarketV2Listing(params.reader, params.listing);
  if (listing.kind !== 'space') {
    throw new Error(
      `Listing ${listing.txId}:${listing.outputIndex} is FT-priced; FT-priced purchases are not supported yet`,
    );
  }
  const priceSats = listing.priceSats as bigint;
  const feeSats = listing.feeAmount;
  assertListingExpectations(listing, params.expected);
  if (params.maxTotalSpendSats != null) {
    NftMarketV2Sdk.assertMaxTotalSpend(priceSats, feeSats, toBigInt(params.maxTotalSpendSats, 'maxTotalSpendSats'));
  }
  const nft = await loadLockedNft(params.reader, params.locateLockedNft, listing, params.expected ?? {});
  const nftOutputSatoshis = Math.max(nft.satoshis, DUST_LIMIT);

  // 4..8 inputs give 5..10 outputs, so the 10-output check variant covers every valid input count.
  const checkVariant = NftMarketV2Sdk.selectNftUnlockCheckVariant(10);
  const checkInst = NftMarketV2Sdk.createNftUnlockCheckV3Instance(Buffer.from(NFT_V3_CODE_HASH_BUFFER), Buffer.from(listing.nftID), checkVariant.index);
  const checkScript = checkInst.lockingScript.toBuffer();

  // Stage 1: mint the dust-only check UTXO (inputs[2] of the buy tx).
  const prep = buildContractOutputTx({
    pool: params.fundingUtxos,
    feeRate: params.feeRate,
    ownerKey: params.buyerKey,
    ownerAddress: params.buyerAddress,
    outputs: [{ script: checkScript, satoshis: DUST_LIMIT }],
  });
  verifyEveryInput(prep.tx, 'buy prep tx');
  assertFeeRatePaid(prep.tx, params.feeRate, 'buy prep tx');

  // Stage 2: [0] listing, [1] NFT, [2] check, [3..] buyer P2PKH (1..5).
  const buy = buildFundedTx({
    pool: orderPool(params.fundingUtxos, changeUtxoOf(prep.tx, 1, params.buyerAddress)),
    exclude: new Set(prep.picked.map(utxoKey)),
    feeRate: params.feeRate,
    minChange: DUST_LIMIT,
    maxInputs: MAX_BUYER_P2PKH_INPUTS,
    assemble: (picked) => {
      const tx = newMarketV2Tx();
      addContractInput(tx, { txId: listing.txId, outputIndex: listing.outputIndex, satoshis: listing.satoshis, lockingScript: listing.lockingScript });
      addContractInput(tx, { txId: nft.txId, outputIndex: nft.outputIndex, satoshis: nft.satoshis, lockingScript: nft.lockingScript });
      addContractInput(tx, { txId: prep.tx.id, outputIndex: 0, satoshis: DUST_LIMIT, lockingScript: checkScript });
      const walletInputIndexes = picked.map((utxo) => addP2pkhInput(tx, utxo));
      const inputCount = tx.inputs.length;
      const unlockParams = { nft, listingTx, checkInst, checkVariantIndex: checkVariant.index, amountCheckTx: prep.tx };

      // outputs[0]: NFT -> buyer
      addTxOutput(tx, getNewNftScript(nft.lockingScript, buyerHash), nftOutputSatoshis);
      // outputs[1..inputCount-1]: the padding group the contract hashes;
      // outputs[1] is the buyer change, the rest are 0-sat OP_RETURN
      const changeOutputIndex = tx.outputs.length;
      addTxOutput(tx, p2pkhScriptFromAddress(params.buyerAddress).toBuffer(), DUST_LIMIT);
      for (let index = 2; index < inputCount; index += 1) {
        addTxOutput(tx, OP_FALSE_OP_RETURN_SCRIPT_BUF, 0);
      }
      // outputs[inputCount]: ask -> seller; outputs[inputCount+1]: platform fee -> fee address
      addTxOutput(tx, p2pkhScriptFromHash160(listing.sellerAddr).toBuffer(), toSatoshiNumber(priceSats, 'priceSats'));
      if (!isNullAddress(listing.feeAddr)) {
        addTxOutput(tx, p2pkhScriptFromHash160(listing.feeAddr).toBuffer(), toSatoshiNumber(feeSats, 'feeAmount'));
      }
      return {
        tx,
        changeOutputIndex,
        reapplyUnlocking: () => {
          tx.inputs[0].setScript(
            NftMarketV2Sdk.buildSpaceSellCall({
              tx,
              listingInst,
              nftTx: nft.nftTx,
              buyerAddr: buyerHash,
              nftOutputSatoshis,
              paddingOutputs: NftMarketV2Sdk.serializeOutputs(tx, 1, inputCount),
            }).unlockingScript,
          );
          applyListingSpendUnlocks(tx, unlockParams);
          signP2pkhInputs(tx, walletInputIndexes, params.buyerKey);
        },
        dropChangeOutput: () => {
          // Exact-balance wallet: the change slot becomes a 0-sat padding output.
          tx.outputs[changeOutputIndex] = new mvc.Transaction.Output({
            script: mvc.Script.fromBuffer(OP_FALSE_OP_RETURN_SCRIPT_BUF),
            satoshis: 0,
          });
          return -1;
        },
      };
    },
  });
  verifyEveryInput(buy.tx, 'NFT buy tx');
  assertFeeRatePaid(buy.tx, params.feeRate, 'NFT buy tx');

  return {
    ...txPair(prep.tx, buy.tx),
    listing,
    priceSats,
    feeSats,
    totalSats: priceSats + feeSats,
  };
}

// ---------------------------------------------------------------------------
// cancelSell (take down a SPACE or FT listing; the NFT returns to the seller)
// ---------------------------------------------------------------------------

export interface BuildMarketV2CancelParams {
  reader: MarketV2ChainReader;
  sellerKey: mvc.PrivateKey;
  sellerAddress: string;
  /** Listing contract UTXO to cancel. */
  listing: { txId: string; outputIndex: number };
  feeRate: number;
  fundingUtxos: MarketV2FundingUtxo[];
  locateLockedNft: LockedNftLocator;
  expected?: ListingExpectation;
}

export interface MarketV2CancelResult extends MarketV2TxPair {
  listing: MarketV2Listing;
  kind: MarketV2ListingKind;
}

export async function buildMarketV2CancelTxs(params: BuildMarketV2CancelParams): Promise<MarketV2CancelResult> {
  assertFeeRate(params.feeRate);
  assertKeyOwnsAddress(params.sellerKey, params.sellerAddress, 'seller');
  const sellerHash = hash160FromAddress(params.sellerAddress);
  const { listing, tx: listingTx, instance: listingInst } = await loadMarketV2Listing(params.reader, params.listing);
  if (!listing.sellerAddr.equals(sellerHash)) {
    throw new Error('Only the listing seller can cancel it; this wallet is not the seller');
  }
  assertListingExpectations(listing, params.expected);
  const nft = await loadLockedNft(params.reader, params.locateLockedNft, listing, params.expected ?? {});
  const nftOutputSatoshis = Math.max(nft.satoshis, DUST_LIMIT);

  // The cancel tx has two outputs (NFT + change): the 3-output check variant.
  const checkVariant = NftMarketV2Sdk.selectNftUnlockCheckVariant(2);
  const checkInst = NftMarketV2Sdk.createNftUnlockCheckV3Instance(Buffer.from(NFT_V3_CODE_HASH_BUFFER), Buffer.from(listing.nftID), checkVariant.index);
  const checkScript = checkInst.lockingScript.toBuffer();

  const prep = buildContractOutputTx({
    pool: params.fundingUtxos,
    feeRate: params.feeRate,
    ownerKey: params.sellerKey,
    ownerAddress: params.sellerAddress,
    outputs: [{ script: checkScript, satoshis: DUST_LIMIT }],
  });
  verifyEveryInput(prep.tx, 'cancel prep tx');
  assertFeeRatePaid(prep.tx, params.feeRate, 'cancel prep tx');

  // inputs: [0] listing, [1] NFT, [2] check, [3..] seller P2PKH.
  const cancel = buildFundedTx({
    pool: orderPool(params.fundingUtxos, changeUtxoOf(prep.tx, 1, params.sellerAddress)),
    exclude: new Set(prep.picked.map(utxoKey)),
    feeRate: params.feeRate,
    minChange: DUST_LIMIT,
    maxInputs: MAX_FUNDING_INPUTS,
    assemble: (picked) => {
      const tx = newMarketV2Tx();
      addContractInput(tx, { txId: listing.txId, outputIndex: listing.outputIndex, satoshis: listing.satoshis, lockingScript: listing.lockingScript });
      addContractInput(tx, { txId: nft.txId, outputIndex: nft.outputIndex, satoshis: nft.satoshis, lockingScript: nft.lockingScript });
      addContractInput(tx, { txId: prep.tx.id, outputIndex: 0, satoshis: DUST_LIMIT, lockingScript: checkScript });
      const walletInputIndexes = picked.map((utxo) => addP2pkhInput(tx, utxo));
      addTxOutput(tx, getNewNftScript(nft.lockingScript, sellerHash), nftOutputSatoshis);
      addTxOutput(tx, p2pkhScriptFromAddress(params.sellerAddress).toBuffer(), 0);
      let changeOutputIndex = 1;
      return {
        tx,
        changeOutputIndex,
        reapplyUnlocking: () => {
          const cancelCallParams = {
            tx,
            listingInst,
            nftTx: nft.nftTx,
            nftOutputSatoshis,
            restOutputs: NftMarketV2Sdk.serializeOutputs(tx, 1),
            sellerPrivKey: params.sellerKey,
          };
          const cancelCall = listing.kind === 'space'
            ? NftMarketV2Sdk.buildSpaceCancelCall(cancelCallParams)
            : NftMarketV2Sdk.buildFtCancelCall(cancelCallParams);
          tx.inputs[0].setScript(cancelCall.unlockingScript);
          applyListingSpendUnlocks(tx, { nft, listingTx, checkInst, checkVariantIndex: checkVariant.index, amountCheckTx: prep.tx });
          signP2pkhInputs(tx, walletInputIndexes, params.sellerKey);
        },
        dropChangeOutput: () => {
          if (changeOutputIndex >= 0) {
            tx.outputs.splice(changeOutputIndex, 1);
            changeOutputIndex = -1;
          }
          return -1;
        },
      };
    },
  });
  verifyEveryInput(cancel.tx, 'NFT cancel tx');
  assertFeeRatePaid(cancel.tx, params.feeRate, 'NFT cancel tx');

  return { ...txPair(prep.tx, cancel.tx), listing, kind: listing.kind };
}
