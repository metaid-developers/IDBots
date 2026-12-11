/**
 * Offline (network-free, Electron-free) transaction assembly & local sCrypt
 * verification layer for MRC-721 V2.1 on-chain atomic swap contracts:
 *   - Proto 104: Mrc721SellForSpace (list / buy / cancel)
 *   - Proto 105: Mrc721SellForToken (list / cancel)
 *   - Proto 106: TokenBuyForMrc721  (FT prep / 0-sig settle / crash-safe refund)
 *
 * Runs inside the ELECTRON_RUN_AS_NODE worker subprocess in production and
 * directly in Node unit tests for deterministic script verification.
 */

import { randomBytes } from 'crypto';
import { mvc } from 'mvc-scrypt';
import * as TokenProto from './mrc721-swap/tokenProto';
import * as Mrc721SellSpaceProto from './mrc721-swap/mrc721SellSpaceProto';
import * as Mrc721SellFtProto from './mrc721-swap/mrc721SellFtProto';
import * as TokenBuyMrc721Proto from './mrc721-swap/tokenBuyMrc721Proto';
import * as Sdk from './mrc721-swap/mrc721MarketSdk';

// Load MetaContract FT runtime factories (CommonJS dist modules in meta-contract@0.4.16)
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { ContractUtil } = require('meta-contract/dist/mcp02/contractUtil');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { TokenFactory } = require('meta-contract/dist/mcp02/contract-factory/token');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const {
  TokenUnlockContractCheckFactory,
  TOKEN_UNLOCK_TYPE,
} = require('meta-contract/dist/mcp02/contract-factory/tokenUnlockContractCheck');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const txUtilDesc = require('meta-contract/dist/mcp02/contract-desc/txUtil_desc.json');

let contractUtilInitialized = false;
let cachedMrc721Classes: ReturnType<typeof Sdk.loadMrc721ContractClasses> | null = null;

export function ensureContractSwapRuntime() {
  if (!contractUtilInitialized) {
    ContractUtil.init();
    contractUtilInitialized = true;
  }
  if (!cachedMrc721Classes) {
    cachedMrc721Classes = Sdk.loadMrc721ContractClasses('bundled');
  }
  return cachedMrc721Classes;
}

export interface SwapSpaceUtxo {
  txId: string;
  outputIndex: number;
  satoshis: number;
  lockingScriptHex?: string;
  height?: number;
}

export interface SwapChangeUtxo {
  txId: string;
  outputIndex: number;
  satoshis: number;
  address: string;
  height: number;
}

function normalizePrivKey(privKeyOrWif: mvc.PrivateKey | string): mvc.PrivateKey {
  if (typeof privKeyOrWif === 'string') {
    return mvc.PrivateKey.fromWIF(privKeyOrWif.trim());
  }
  return privKeyOrWif;
}

function normalizeAddress(addr: mvc.Address | string): mvc.Address {
  if (typeof addr === 'string') {
    return new mvc.Address(addr.trim(), 'livenet');
  }
  return addr;
}

function randomSalt8(): Buffer {
  return randomBytes(8);
}

function formatOutpoint(txId: string, outputIndex: number): string {
  return `${txId.trim().toLowerCase()}:${outputIndex}`;
}

export function extractTxSpentOutpoints(tx: mvc.Transaction): string[] {
  return tx.inputs.map((inp: any) => {
    const prevHex = Buffer.isBuffer(inp.prevTxId)
      ? inp.prevTxId.toString('hex')
      : String(inp.prevTxId || '');
    return formatOutpoint(prevHex, Number(inp.outputIndex));
  });
}

/**
 * Reconstruct a mainnet MetaContract Token contract instance from an on-chain FT output script.
 * Uses TokenProto.getDataPart (exact 170-byte RAW_DATA_LEN tail without OP_PUSHDATA1 prefix)
 * and verifies that the reconstructed lockingScript matches byte-for-byte when standard v2/v1.
 */
function getTransferCheckHashesForVersion(version: number) {
  if (version === 3 && typeof ContractUtil.getTransferCheckCodeHashArray !== 'function') {
    throw new Error('MCP02 FT v3 requires meta-contract >= 0.4.17');
  }
  return typeof ContractUtil.getTransferCheckCodeHashArray === 'function'
    ? ContractUtil.getTransferCheckCodeHashArray(version)
    : ContractUtil.transferCheckCodeHashArray;
}

function getUnlockCheckHashesForVersion(version: number) {
  if (version === 3 && typeof ContractUtil.getUnlockContractCodeHashArray !== 'function') {
    throw new Error('MCP02 FT v3 requires meta-contract >= 0.4.17');
  }
  return typeof ContractUtil.getUnlockContractCodeHashArray === 'function'
    ? ContractUtil.getUnlockContractCodeHashArray(version)
    : ContractUtil.unlockContractCodeHashArray;
}

export function instantiateMainnetTokenFromScript(tokenScriptBuf: Buffer): any {
  ensureContractSwapRuntime();
  const codeHashHex = TokenProto.getScriptCodeHash(tokenScriptBuf).toString('hex').toLowerCase();
  const isV3 = codeHashHex === Sdk.MAINNET_TOKEN_V3_CODE_HASH;
  const preferredVersion = isV3 ? 3 : codeHashHex === Sdk.MAINNET_TOKEN_V2_CODE_HASH ? 2 : 1;
  const dataPartHex = TokenProto.getDataPart(tokenScriptBuf).toString('hex');
  const versionsToTry = preferredVersion === 3 ? [3] : preferredVersion === 2 ? [2, 1] : [1, 2];

  for (const version of versionsToTry) {
    const tok = TokenFactory.createContract(
      getTransferCheckHashesForVersion(version),
      getUnlockCheckHashesForVersion(version),
      version,
    );
    tok.setDataPart(dataPartHex);
    if (tok.lockingScript.toBuffer().equals(tokenScriptBuf)) {
      return tok;
    }
  }

  // Fallback for legacy v1 script code variants
  const fallbackTok = TokenFactory.createContract(
    getTransferCheckHashesForVersion(preferredVersion),
    getUnlockCheckHashesForVersion(preferredVersion),
    preferredVersion,
  );
  fallbackTok.setDataPart(dataPartHex);
  return fallbackTok;
}

/**
 * Select the smallest count of largest SPACE UTXOs covering `targetSats` + per-input fee growth,
 * respecting contract input bounds (e.g. <= 7 funding inputs for SPACE BuyTx where MAX_INPUTS=8).
 */
export function selectSpaceFundingUtxos(
  candidates: SwapSpaceUtxo[],
  params: {
    baseTargetSats: number;
    perInputFeeSats?: number;
    maxInputs?: number;
    label?: string;
  },
): { picked: SwapSpaceUtxo[]; remaining: SwapSpaceUtxo[]; totalPickedSats: number } {
  const perInputFeeSats = params.perInputFeeSats ?? 160;
  const maxInputs = params.maxInputs ?? 32;
  const label = params.label ?? 'MRC-721 contract transaction';

  const valid = candidates.filter(
    (u) =>
      /^[0-9a-f]{64}$/i.test(String(u.txId || '').trim())
      && Number.isInteger(u.outputIndex)
      && u.outputIndex >= 0
      && Number.isFinite(u.satoshis)
      && u.satoshis >= Sdk.DUST_LIMIT,
  );
  const sorted = [...valid].sort((a, b) => b.satoshis - a.satoshis);

  const picked: SwapSpaceUtxo[] = [];
  let totalPickedSats = 0;
  for (const utxo of sorted) {
    if (picked.length >= maxInputs) break;
    picked.push(utxo);
    totalPickedSats += utxo.satoshis;
    const needed = params.baseTargetSats + picked.length * perInputFeeSats;
    if (totalPickedSats >= needed) {
      const pickedKeys = new Set(picked.map((p) => formatOutpoint(p.txId, p.outputIndex)));
      const remaining = sorted.filter((u) => !pickedKeys.has(formatOutpoint(u.txId, u.outputIndex)));
      return { picked, remaining, totalPickedSats };
    }
  }

  const totalAvailable = valid.reduce((sum, u) => sum + u.satoshis, 0);
  const neededEst = params.baseTargetSats + Math.max(1, picked.length) * perInputFeeSats;
  if (valid.length > maxInputs && totalAvailable >= neededEst) {
    throw new Error(
      `${label}: SPACE UTXOs are too fragmented (${valid.length} small UTXOs, contract allows at most ${maxInputs} funding inputs; top ${maxInputs} sum to ${totalPickedSats} sats < ${neededEst} sats needed). Consolidate SPACE UTXOs first.`,
    );
  }
  throw new Error(
    `Insufficient SPACE balance for ${label}: have ${totalAvailable} spendable sats, need at least ${neededEst} sats`,
  );
}

// ============================================================================
// 1. Seller Lists MRC-721 for SPACE (Proto 104: Mrc721SellForSpace)
// ============================================================================

export function assembleMrc721SpaceListTx(params: {
  sellerWif: mvc.PrivateKey | string;
  sellerAddress?: mvc.Address | string;
  nftUtxo: SwapSpaceUtxo;
  sellerFeeUtxos: SwapSpaceUtxo[];
  priceSats: bigint | number;
  feeAddress?: mvc.Address | string | null;
  feeAmount?: bigint | number;
  feerateSatsPerByte?: number;
  salt?: Buffer;
}) {
  const classes = ensureContractSwapRuntime();
  const sellerPrivKey = normalizePrivKey(params.sellerWif);
  const sellerAddr = params.sellerAddress
    ? normalizeAddress(params.sellerAddress)
    : sellerPrivKey.toAddress('livenet');
  const sellerP2pkh = mvc.Script.buildPublicKeyHashOut(sellerAddr);

  const priceSats = BigInt(params.priceSats);
  if (priceSats < BigInt(Sdk.DUST_LIMIT)) {
    throw new Error(`SPACE listing priceSats must be >= ${Sdk.DUST_LIMIT}`);
  }
  if (!Number.isInteger(params.nftUtxo.satoshis) || params.nftUtxo.satoshis <= 0) {
    throw new Error('nftUtxo.satoshis must be a positive integer');
  }

  const rawFeeAmt = params.feeAmount !== undefined ? BigInt(params.feeAmount) : 0n;
  const hasFee = Boolean(params.feeAddress) && rawFeeAmt > 0n;
  const feeAddrBuf = hasFee
    ? normalizeAddress(params.feeAddress!).hashBuffer
    : Mrc721SellSpaceProto.NULL_ADDRESS;
  const effectiveFeeAmount = hasFee ? rawFeeAmt : 0n;

  const listing = Sdk.createMrc721SellSpaceInstance(classes.Mrc721SellForSpace, {
    salt: params.salt ?? randomSalt8(),
    sellerAddr: sellerAddr.hashBuffer,
    priceSats,
    feeAddr: feeAddrBuf,
    feeAmount: effectiveFeeAmount,
  });

  // Auto-upgrade 1-sat newly minted MRC-721 pins to 546 sats in the single ListTx!
  const listingOutSats = Math.max(params.nftUtxo.satoshis, Sdk.DUST_LIMIT);
  const upgradeDeltaSats = Math.max(0, listingOutSats - params.nftUtxo.satoshis);
  const feerate = Math.max(0.5, params.feerateSatsPerByte ?? 1);
  const prelimScriptBytes = listing.lockingScript.toBuffer().length;
  const baseFeeEst = Math.ceil((120 + 148 + prelimScriptBytes + 34) * feerate);

  const nftOutpointKey = formatOutpoint(params.nftUtxo.txId, params.nftUtxo.outputIndex);
  const filteredFeeUtxos = params.sellerFeeUtxos.filter(
    (u) => formatOutpoint(u.txId, u.outputIndex) !== nftOutpointKey,
  );
  const { picked } = selectSpaceFundingUtxos(filteredFeeUtxos, {
    baseTargetSats: upgradeDeltaSats + baseFeeEst,
    perInputFeeSats: Math.ceil(148 * feerate),
    label: 'MRC-721 SPACE listing',
  });

  const tx = new mvc.Transaction();
  tx.version = Sdk.TX_VERSION;

  const nftLock = params.nftUtxo.lockingScriptHex
    ? mvc.Script.fromHex(params.nftUtxo.lockingScriptHex)
    : sellerP2pkh;
  Sdk.addTxInput(tx, params.nftUtxo.txId, params.nftUtxo.outputIndex, nftLock, params.nftUtxo.satoshis, true);

  let totalInSats = params.nftUtxo.satoshis;
  for (const u of picked) {
    const lock = u.lockingScriptHex ? mvc.Script.fromHex(u.lockingScriptHex) : sellerP2pkh;
    Sdk.addTxInput(tx, u.txId, u.outputIndex, lock, u.satoshis, true);
    totalInSats += u.satoshis;
  }

  // outputs[0]: Mrc721SellForSpace contract locking the MRC-721 UTXO
  Sdk.addTxOutput(tx, listing.lockingScript, listingOutSats);

  const exactFee = Math.ceil((Sdk.estimateTxSizeNormalized(tx) + 34) * feerate);
  const changeSats = totalInSats - listingOutSats - exactFee;
  if (changeSats < 0) {
    throw new Error(
      `Insufficient SPACE for listing miner fee: totalIn=${totalInSats}, needed=${listingOutSats + exactFee}`,
    );
  }
  let changeVout: number | null = null;
  if (changeSats >= Sdk.DUST_LIMIT) {
    changeVout = Sdk.addTxOutput(tx, sellerP2pkh, changeSats);
  }

  for (let i = 0; i < tx.inputs.length; i++) {
    Sdk.signP2PKHInput(tx, sellerPrivKey, i);
  }

  const txHex = tx.serialize(true);
  const txid = tx.id;
  const feeSats = totalInSats - tx.outputs.reduce((s, o) => s + o.satoshis, 0);
  const changeOutpoint = changeVout !== null ? `${txid}:${changeVout}` : null;
  const changeUtxo: SwapChangeUtxo | null =
    changeVout !== null
      ? {
          txId: txid,
          outputIndex: changeVout,
          satoshis: changeSats,
          address: sellerAddr.toString(),
          height: -1,
        }
      : null;

  return {
    tx,
    txHex,
    txid,
    listingOutpoint: `${txid}:0`,
    contractAddress: listing.contractAddress,
    lockingScriptHex: listing.lockingScriptHex,
    scriptHash: listing.scriptHash,
    codeHash: listing.codeHash,
    itemSats: listingOutSats,
    priceSats: priceSats.toString(),
    feeAmount: effectiveFeeAmount.toString(),
    sellerAddress: sellerAddr.toString(),
    spentOutpoints: extractTxSpentOutpoints(tx),
    changeOutpoint,
    changeUtxo,
    feeSats,
  };
}

// ============================================================================
// 2. Seller Lists MRC-721 for MetaContract FT (Proto 105: Mrc721SellForToken)
// ============================================================================

export function assembleMrc721FtListTx(params: {
  sellerWif: mvc.PrivateKey | string;
  sellerAddress?: mvc.Address | string;
  nftUtxo: SwapSpaceUtxo;
  sellerFeeUtxos: SwapSpaceUtxo[];
  tokenCodeHashHex: string;
  tokenIdHex: string;
  tokenAmount: bigint | string | number;
  allowedTokenCodeHashes?: string[];
  feeAddress?: mvc.Address | string | null;
  feeTokenAmount?: bigint | string | number;
  feerateSatsPerByte?: number;
  salt?: Buffer;
}) {
  const classes = ensureContractSwapRuntime();
  const sellerPrivKey = normalizePrivKey(params.sellerWif);
  const sellerAddr = params.sellerAddress
    ? normalizeAddress(params.sellerAddress)
    : sellerPrivKey.toAddress('livenet');
  const sellerP2pkh = mvc.Script.buildPublicKeyHashOut(sellerAddr);

  const normalizedCodeHash = String(params.tokenCodeHashHex || '').trim().toLowerCase();
  const normalizedTokenId = String(params.tokenIdHex || '').trim().toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(normalizedCodeHash)) {
    throw new Error('tokenCodeHashHex must be a 40-hex hash160');
  }
  if (!/^[0-9a-f]{40}$/.test(normalizedTokenId)) {
    throw new Error('tokenIdHex must be a 40-hex FT genesis/tokenID hash');
  }
  const whitelist = (params.allowedTokenCodeHashes?.length
    ? params.allowedTokenCodeHashes
    : Sdk.MAINNET_TOKEN_CODE_HASHES
  ).map((h) => h.toLowerCase());
  if (!whitelist.includes(normalizedCodeHash)) {
    throw new Error(`tokenCodeHash ${normalizedCodeHash} is not in official MVC FT whitelist`);
  }

  const tokenAmount = BigInt(params.tokenAmount);
  if (tokenAmount <= 0n) {
    throw new Error('tokenAmount must be > 0');
  }
  if (!Number.isInteger(params.nftUtxo.satoshis) || params.nftUtxo.satoshis <= 0) {
    throw new Error('nftUtxo.satoshis must be a positive integer');
  }

  const rawFeeAmt = params.feeTokenAmount !== undefined ? BigInt(params.feeTokenAmount) : 0n;
  const hasFee = Boolean(params.feeAddress) && rawFeeAmt > 0n;
  const feeAddrBuf = hasFee
    ? normalizeAddress(params.feeAddress!).hashBuffer
    : Mrc721SellFtProto.NULL_ADDRESS;
  const effectiveFeeAmount = hasFee ? rawFeeAmt : 0n;

  const listing = Sdk.createMrc721SellFtInstance(classes.Mrc721SellForToken, {
    salt: params.salt ?? randomSalt8(),
    sellerAddr: sellerAddr.hashBuffer,
    tokenCodeHash: Buffer.from(normalizedCodeHash, 'hex'),
    tokenID: Buffer.from(normalizedTokenId, 'hex'),
    tokenAmount,
    feeAddr: feeAddrBuf,
    feeAmount: effectiveFeeAmount,
  });

  // Auto-upgrade 1-sat newly minted MRC-721 pins to 546 sats in the single ListTx!
  const listingOutSats = Math.max(params.nftUtxo.satoshis, Sdk.DUST_LIMIT);
  const upgradeDeltaSats = Math.max(0, listingOutSats - params.nftUtxo.satoshis);
  const feerate = Math.max(0.5, params.feerateSatsPerByte ?? 1);
  const prelimScriptBytes = listing.lockingScript.toBuffer().length;
  const baseFeeEst = Math.ceil((120 + 148 + prelimScriptBytes + 34) * feerate);

  const nftOutpointKey = formatOutpoint(params.nftUtxo.txId, params.nftUtxo.outputIndex);
  const filteredFeeUtxos = params.sellerFeeUtxos.filter(
    (u) => formatOutpoint(u.txId, u.outputIndex) !== nftOutpointKey,
  );
  const { picked } = selectSpaceFundingUtxos(filteredFeeUtxos, {
    baseTargetSats: upgradeDeltaSats + baseFeeEst,
    perInputFeeSats: Math.ceil(148 * feerate),
    label: 'MRC-721 FT listing',
  });

  const tx = new mvc.Transaction();
  tx.version = Sdk.TX_VERSION;

  const nftLock = params.nftUtxo.lockingScriptHex
    ? mvc.Script.fromHex(params.nftUtxo.lockingScriptHex)
    : sellerP2pkh;
  Sdk.addTxInput(tx, params.nftUtxo.txId, params.nftUtxo.outputIndex, nftLock, params.nftUtxo.satoshis, true);

  let totalInSats = params.nftUtxo.satoshis;
  for (const u of picked) {
    const lock = u.lockingScriptHex ? mvc.Script.fromHex(u.lockingScriptHex) : sellerP2pkh;
    Sdk.addTxInput(tx, u.txId, u.outputIndex, lock, u.satoshis, true);
    totalInSats += u.satoshis;
  }

  Sdk.addTxOutput(tx, listing.lockingScript, listingOutSats);

  const exactFee = Math.ceil((Sdk.estimateTxSizeNormalized(tx) + 34) * feerate);
  const changeSats = totalInSats - listingOutSats - exactFee;
  if (changeSats < 0) {
    throw new Error(
      `Insufficient SPACE for FT listing miner fee: totalIn=${totalInSats}, needed=${listingOutSats + exactFee}`,
    );
  }
  let changeVout: number | null = null;
  if (changeSats >= Sdk.DUST_LIMIT) {
    changeVout = Sdk.addTxOutput(tx, sellerP2pkh, changeSats);
  }

  for (let i = 0; i < tx.inputs.length; i++) {
    Sdk.signP2PKHInput(tx, sellerPrivKey, i);
  }

  const txHex = tx.serialize(true);
  const txid = tx.id;
  const feeSats = totalInSats - tx.outputs.reduce((s, o) => s + o.satoshis, 0);
  const changeOutpoint = changeVout !== null ? `${txid}:${changeVout}` : null;
  const changeUtxo: SwapChangeUtxo | null =
    changeVout !== null
      ? {
          txId: txid,
          outputIndex: changeVout,
          satoshis: changeSats,
          address: sellerAddr.toString(),
          height: -1,
        }
      : null;

  return {
    tx,
    txHex,
    txid,
    listingOutpoint: `${txid}:0`,
    contractAddress: listing.contractAddress,
    lockingScriptHex: listing.lockingScriptHex,
    scriptHash: listing.scriptHash,
    codeHash: listing.codeHash,
    itemSats: listingOutSats,
    tokenCodeHash: normalizedCodeHash,
    tokenId: normalizedTokenId,
    tokenAmount: tokenAmount.toString(),
    feeAmount: effectiveFeeAmount.toString(),
    sellerAddress: sellerAddr.toString(),
    spentOutpoints: extractTxSpentOutpoints(tx),
    changeOutpoint,
    changeUtxo,
    feeSats,
  };
}

// ============================================================================
// 3. Buyer Settles a SPACE Listing in 1 Transaction (Proto 104 OP_0)
// ============================================================================

export function assembleMrc721SpaceBuyTx(params: {
  buyerWif: mvc.PrivateKey | string;
  buyerAddress?: mvc.Address | string;
  listingOutpoint: string;
  lockingScriptHex: string;
  itemSats: number;
  buyerFundingUtxos: SwapSpaceUtxo[];
  maxTotalSpendSats: bigint | string | number;
  feerateSatsPerByte?: number;
  verifyLocally?: boolean;
}) {
  const classes = ensureContractSwapRuntime();
  const buyerPrivKey = normalizePrivKey(params.buyerWif);
  const buyerAddr = params.buyerAddress
    ? normalizeAddress(params.buyerAddress)
    : buyerPrivKey.toAddress('livenet');
  const buyerP2pkh = mvc.Script.buildPublicKeyHashOut(buyerAddr);

  const outMatch = /^([0-9a-fA-F]{64}):(\d+)$/.exec(String(params.listingOutpoint || '').trim());
  if (!outMatch) {
    throw new Error(`Invalid listingOutpoint: ${params.listingOutpoint}`);
  }
  const listTxId = outMatch[1].toLowerCase();
  const listVout = Number(outMatch[2]);
  if (params.itemSats < Sdk.DUST_LIMIT) {
    throw new Error(`SPACE listing itemSats (${params.itemSats}) must be >= ${Sdk.DUST_LIMIT}`);
  }

  const decoded = Sdk.instantiateListingFromHex(params.lockingScriptHex, classes);
  if (decoded.kind !== 'space') {
    throw new Error('Expected Mrc721SellForSpace (Proto 104) listing script');
  }
  const { instance: sellContract, data } = decoded;
  const maxTotalSpend = BigInt(params.maxTotalSpendSats);
  const hasFee = !data.feeAddr.equals(Mrc721SellSpaceProto.NULL_ADDRESS) && data.feeAmount > 0n;
  const effectiveFee = hasFee ? data.feeAmount : 0n;
  const totalPriceAndFee = Sdk.assertMaxTotalSpend(data.priceSats, effectiveFee, maxTotalSpend, 'SPACE buy');

  const feerate = Math.max(0.5, params.feerateSatsPerByte ?? 1);
  const prelimMinerFee = Sdk.estimateSpaceBuyFeeSats({
    nInputs: 2,
    hasFee,
    hasChange: true,
    feerateSatsPerByte: feerate,
  });

  // MAX_SPACE_INPUTS = 8 -> at most 7 buyer funding inputs
  const { picked, totalPickedSats } = selectSpaceFundingUtxos(params.buyerFundingUtxos, {
    baseTargetSats: Number(totalPriceAndFee) + prelimMinerFee,
    perInputFeeSats: Math.ceil(160 * feerate),
    maxInputs: Sdk.MAX_SPACE_INPUTS - 1,
    label: 'MRC-721 SPACE buy',
  });

  const nInputs = 1 + picked.length;
  const minerFeeSats = Sdk.estimateSpaceBuyFeeSats({
    nInputs,
    hasFee,
    hasChange: true,
    feerateSatsPerByte: feerate,
  });
  const rawChange = totalPickedSats - Number(totalPriceAndFee) - minerFeeSats;
  if (rawChange < 0) {
    throw new Error(
      `Insufficient SPACE for buy + miner fee: have=${totalPickedSats}, need=${Number(totalPriceAndFee) + minerFeeSats}`,
    );
  }
  const buyerSpaceChangeSats = rawChange >= Sdk.DUST_LIMIT ? rawChange : 0;

  const plan = Sdk.buildSpaceBuyOutputs({
    nInputs,
    buyerAddr: buyerAddr.hashBuffer,
    sellerAddr: data.sellerAddr,
    feeAddr: data.feeAddr,
    itemSats: params.itemSats,
    priceSats: data.priceSats,
    feeAmount: effectiveFee,
    buyerSpaceChangeSats,
    maxTotalSpend,
  });

  const tx = new mvc.Transaction();
  tx.version = Sdk.TX_VERSION;
  Sdk.addTxInput(tx, listTxId, listVout, sellContract.lockingScript, params.itemSats, false);
  for (const u of picked) {
    const lock = u.lockingScriptHex ? mvc.Script.fromHex(u.lockingScriptHex) : buyerP2pkh;
    Sdk.addTxInput(tx, u.txId, u.outputIndex, lock, u.satoshis, true);
  }
  for (const out of plan.outputs) {
    Sdk.addTxOutput(tx, out.script, out.satoshis);
  }

  const sellCall = Sdk.buildMrc721SellSpaceSellCall(sellContract, tx, 0, {
    prevouts: Sdk.getPrevoutsBuf(tx),
    buyerAddr: buyerAddr.hashBuffer,
    paddingOutputs: plan.paddingOutputs,
    restOutputs: plan.restOutputs,
  });
  tx.inputs[0].setScript(sellCall.toScript());

  if (params.verifyLocally !== false) {
    const vr = sellCall.verify({ tx, inputIndex: 0, inputSatoshis: params.itemSats });
    if (!vr.success) {
      throw new Error(`Local Mrc721SellForSpace.sell verify failed: ${vr.error}`);
    }
  }

  for (let i = 1; i < tx.inputs.length; i++) {
    Sdk.signP2PKHInput(tx, buyerPrivKey, i);
  }

  const txHex = tx.serialize(true);
  const txid = tx.id;
  const totalInSats = params.itemSats + totalPickedSats;
  const feeSats = totalInSats - tx.outputs.reduce((s, o) => s + o.satoshis, 0);
  const sellerAddress = mvc.Address.fromPublicKeyHash(data.sellerAddr, 'livenet').toString();

  // When buyerSpaceChangeSats >= DUST_LIMIT, buildSpaceBuyOutputs places buyer change at outputs[1]
  const hasChangeOut = buyerSpaceChangeSats >= Sdk.DUST_LIMIT;
  const changeOutpoint = hasChangeOut ? `${txid}:1` : null;
  const changeUtxo: SwapChangeUtxo | null = hasChangeOut
    ? {
        txId: txid,
        outputIndex: 1,
        satoshis: buyerSpaceChangeSats,
        address: buyerAddr.toString(),
        height: -1,
      }
    : null;

  return {
    tx,
    txHex,
    txid,
    buyerAddress: buyerAddr.toString(),
    sellerAddress,
    priceSats: data.priceSats.toString(),
    feeAmount: effectiveFee.toString(),
    totalSpendSats: plan.totalSpendSats.toString(),
    sellerOutputIndex: plan.sellerOutputIndex,
    spentOutpoints: extractTxSpentOutpoints(tx),
    changeOutpoint,
    changeUtxo,
    feeSats,
  };
}

// ============================================================================
// 4. Seller Cancels Active SPACE or FT Listing (Proto 104 / 105 OP_1)
// ============================================================================

export function assembleMrc721CancelTx(params: {
  sellerWif: mvc.PrivateKey | string;
  sellerAddress?: mvc.Address | string;
  listingOutpoint: string;
  lockingScriptHex: string;
  itemSats: number;
  sellerFeeUtxos: SwapSpaceUtxo[];
  feerateSatsPerByte?: number;
  verifyLocally?: boolean;
}) {
  const classes = ensureContractSwapRuntime();
  const sellerPrivKey = normalizePrivKey(params.sellerWif);
  const sellerAddr = params.sellerAddress
    ? normalizeAddress(params.sellerAddress)
    : sellerPrivKey.toAddress('livenet');
  const sellerP2pkh = mvc.Script.buildPublicKeyHashOut(sellerAddr);

  const outMatch = /^([0-9a-fA-F]{64}):(\d+)$/.exec(String(params.listingOutpoint || '').trim());
  if (!outMatch) {
    throw new Error(`Invalid listingOutpoint: ${params.listingOutpoint}`);
  }
  const listTxId = outMatch[1].toLowerCase();
  const listVout = Number(outMatch[2]);

  const decoded = Sdk.instantiateListingFromHex(params.lockingScriptHex, classes);
  const { instance: sellContract, data, kind } = decoded;
  if (!data.sellerAddr.equals(sellerAddr.hashBuffer)) {
    const listingSeller = mvc.Address.fromPublicKeyHash(data.sellerAddr, 'livenet').toString();
    throw new Error(
      `Only the listing seller (${listingSeller}) can cancel this contract listing (current wallet: ${sellerAddr.toString()})`,
    );
  }

  const cancelOutSats = Math.max(params.itemSats, Sdk.DUST_LIMIT);
  const upgradeDelta = Math.max(0, cancelOutSats - params.itemSats);
  const feerate = Math.max(0.5, params.feerateSatsPerByte ?? 1);
  // CancelTx carries full lockingScript preimage (~5.1 KB) -> ~6000 sats @ 1 sat/B
  const baseMinerFee = Math.max(600, Math.ceil(5400 * feerate * 1.15));
  const maxFundingInputs = (kind === 'space' ? Sdk.MAX_SPACE_INPUTS : Sdk.MAX_FT_INPUTS) - 1;

  const { picked, totalPickedSats } = selectSpaceFundingUtxos(params.sellerFeeUtxos, {
    baseTargetSats: upgradeDelta + baseMinerFee,
    perInputFeeSats: Math.ceil(160 * feerate),
    maxInputs: maxFundingInputs,
    label: 'MRC-721 listing cancel',
  });

  const minerFeeSats = Math.max(
    600,
    Math.ceil((5250 + picked.length * 150 + 34) * feerate * 1.15),
  );
  const totalInSats = params.itemSats + totalPickedSats;
  const changeSats = totalInSats - cancelOutSats - minerFeeSats;
  if (changeSats < 0) {
    throw new Error(
      `Insufficient SPACE for cancel miner fee: totalIn=${totalInSats}, needed=${cancelOutSats + minerFeeSats}`,
    );
  }

  const tx = new mvc.Transaction();
  tx.version = Sdk.TX_VERSION;
  Sdk.addTxInput(tx, listTxId, listVout, sellContract.lockingScript, params.itemSats, false);
  for (const u of picked) {
    const lock = u.lockingScriptHex ? mvc.Script.fromHex(u.lockingScriptHex) : sellerP2pkh;
    Sdk.addTxInput(tx, u.txId, u.outputIndex, lock, u.satoshis, true);
  }

  // [0] Mandatory return of MRC-721 item to sellerAddr
  Sdk.addTxOutput(tx, sellerP2pkh, cancelOutSats);
  let changeVout: number | null = null;
  if (changeSats >= Sdk.DUST_LIMIT) {
    changeVout = Sdk.addTxOutput(tx, sellerP2pkh, changeSats);
  }

  const cancelCall =
    kind === 'space'
      ? Sdk.buildMrc721SellSpaceCancelCall(sellContract, tx, 0, {
          prevouts: Sdk.getPrevoutsBuf(tx),
          restOutputs: Sdk.serializeOutputs(tx, 1),
          sellerPrivKey,
        })
      : Sdk.buildMrc721SellFtCancelCall(sellContract, tx, 0, {
          prevouts: Sdk.getPrevoutsBuf(tx),
          restOutputs: Sdk.serializeOutputs(tx, 1),
          sellerPrivKey,
        });
  tx.inputs[0].setScript(cancelCall.toScript());

  if (params.verifyLocally !== false) {
    const vr = cancelCall.verify({ tx, inputIndex: 0, inputSatoshis: params.itemSats });
    if (!vr.success) {
      throw new Error(`Local Mrc721 cancel verify failed: ${vr.error}`);
    }
  }

  for (let i = 1; i < tx.inputs.length; i++) {
    Sdk.signP2PKHInput(tx, sellerPrivKey, i);
  }

  const txHex = tx.serialize(true);
  const txid = tx.id;
  const feeSats = totalInSats - tx.outputs.reduce((s, o) => s + o.satoshis, 0);
  const changeOutpoint = changeVout !== null ? `${txid}:${changeVout}` : null;
  const changeUtxo: SwapChangeUtxo | null =
    changeVout !== null
      ? {
          txId: txid,
          outputIndex: changeVout,
          satoshis: changeSats,
          address: sellerAddr.toString(),
          height: -1,
        }
      : null;

  return {
    tx,
    txHex,
    txid,
    kind,
    sellerAddress: sellerAddr.toString(),
    returnedItemOutpoint: `${txid}:0`,
    returnedItemSats: cancelOutSats,
    spentOutpoints: extractTxSpentOutpoints(tx),
    changeOutpoint,
    changeUtxo,
    feeSats,
  };
}

// ============================================================================
// 5. Buyer FT Swap Plan + PrepTx + 0-Sig SettleTx (Proto 105 + Proto 106)
// ============================================================================

export function assembleMrc721FtPrepPlan(params: {
  buyerWif: mvc.PrivateKey | string;
  buyerAddress?: mvc.Address | string;
  listingOutpoint: string;
  lockingScriptHex: string;
  itemSats: number;
  buyerFtScriptHex: string;
  buyerDepositFtAmount?: bigint | string | number;
  maxTotalFtSpend: bigint | string | number;
  spaceFundingUtxos: SwapSpaceUtxo[];
  reserveSatsForDeposit?: number;
  feerateSatsPerByte?: number;
  salt?: Buffer;
}) {
  const classes = ensureContractSwapRuntime();
  const buyerPrivKey = normalizePrivKey(params.buyerWif);
  const buyerAddr = params.buyerAddress
    ? normalizeAddress(params.buyerAddress)
    : buyerPrivKey.toAddress('livenet');

  const outMatch = /^([0-9a-fA-F]{64}):(\d+)$/.exec(String(params.listingOutpoint || '').trim());
  if (!outMatch) {
    throw new Error(`Invalid listingOutpoint: ${params.listingOutpoint}`);
  }
  const listingTxId = outMatch[1].toLowerCase();
  const listingVout = Number(outMatch[2]);
  if (params.itemSats < Sdk.DUST_LIMIT) {
    throw new Error(`FT listing itemSats (${params.itemSats}) must be >= ${Sdk.DUST_LIMIT}`);
  }

  const decoded = Sdk.instantiateListingFromHex(params.lockingScriptHex, classes);
  if (decoded.kind !== 'token') {
    throw new Error('Expected Mrc721SellForToken (Proto 105) listing script');
  }
  const { instance: listingContract, data } = decoded;

  const hasFee = !data.feeAddr.equals(Mrc721SellFtProto.NULL_ADDRESS) && data.feeAmount > 0n;
  const effectiveFeeAmount = hasFee ? data.feeAmount : 0n;
  const maxTotalFtSpend = BigInt(params.maxTotalFtSpend);
  const totalRequiredFt = Sdk.assertMaxTotalSpend(
    data.tokenAmount,
    effectiveFeeAmount,
    maxTotalFtSpend,
    'FT settle',
  );

  const buyerDepositFtAmount =
    params.buyerDepositFtAmount !== undefined ? BigInt(params.buyerDepositFtAmount) : totalRequiredFt;
  const buyerFtChange = buyerDepositFtAmount - totalRequiredFt;
  if (buyerFtChange < 0n) {
    throw new Error(
      `Insufficient FT deposit amount: have ${buyerDepositFtAmount.toString()}, need ${totalRequiredFt.toString()}`,
    );
  }

  const tokenScriptTemplate = Buffer.from(params.buyerFtScriptHex, 'hex');
  const templateCodeHash = TokenProto.getScriptCodeHash(tokenScriptTemplate);
  const templateTokenId = TokenProto.getTokenID(tokenScriptTemplate);
  if (!templateCodeHash.equals(data.tokenCodeHash) || !templateTokenId.equals(data.tokenID)) {
    throw new Error(
      `Buyer FT script template (${templateCodeHash.toString('hex')}:${templateTokenId.toString('hex')}) does not match listing FT (${data.tokenCodeHash.toString('hex')}:${data.tokenID.toString('hex')})`,
    );
  }

  const settlePlan = Sdk.buildFtSettleOutputs({
    nInputs: 4, // 4-input 0-sig self-funded SettleTx
    buyerAddr: buyerAddr.hashBuffer,
    sellerAddr: data.sellerAddr,
    feeAddr: data.feeAddr,
    itemSats: params.itemSats,
    tokenScriptTemplate,
    tokenOutputSatoshis: Sdk.DUST_LIMIT,
    sellerTokenAmount: data.tokenAmount,
    feeTokenAmount: effectiveFeeAmount,
    buyerTokenChangeAmount: buyerFtChange,
    buyerSpaceChangeSats: 0,
    maxTotalFtSpend,
  });

  const isFtV3 = data.tokenCodeHash.toString('hex').toLowerCase() === Sdk.MAINNET_TOKEN_V3_CODE_HASH;
  const ftVersion = isFtV3 ? 3 : 2;
  if (isFtV3 && typeof ContractUtil.getUnlockContractCodeHashArray !== 'function') {
    throw new Error('MCP02 FT v3 atomic swap requires meta-contract >= 0.4.17');
  }
  const unlockCheckCodeHashes = isFtV3
    ? Sdk.MAINNET_UNLOCK_CHECK_CODE_HASHES_V3
    : Sdk.MAINNET_UNLOCK_CHECK_CODE_HASHES;

  const buyEscrow = Sdk.createTokenBuyForMrc721Instance(classes.TokenBuyForMrc721, {
    buyerAddr: buyerAddr.hashBuffer,
    sellerAddr: data.sellerAddr,
    feeAddr: settlePlan.effectiveFeeAddr,
    feeTokenAmount: effectiveFeeAmount,
    tokenCodeHash: data.tokenCodeHash,
    tokenID: data.tokenID,
    listingTxid: listingTxId,
    listingVout,
    itemSats: params.itemSats,
    expectedHashOutputs: settlePlan.expectedHashOutputs,
    unlockCheckCodeHashes,
    salt: params.salt ?? randomSalt8(),
    attachProtoTail: true,
  });

  const unlockType =
    settlePlan.recommendedUnlockCheckIndex === 0
      ? TOKEN_UNLOCK_TYPE.IN_2_OUT_5
      : TOKEN_UNLOCK_TYPE.IN_4_OUT_8;
  const unlockCheckContract = TokenUnlockContractCheckFactory.createContract(unlockType, ftVersion);

  const feerate = Math.max(0.5, params.feerateSatsPerByte ?? 1);
  const hasTokenChange = buyerFtChange > 0n;
  const nFtOuts = 1 + (hasFee ? 1 : 0) + (hasTokenChange ? 1 : 0);
  const settleFeeSats = Sdk.estimateFtSettleFeeSats({
    nInputs: 4,
    unlockCheckIndex: settlePlan.recommendedUnlockCheckIndex,
    hasFee,
    hasTokenChange,
    isFtV3,
    feerateSatsPerByte: feerate,
  });
  const escrowSats = settleFeeSats + nFtOuts * Sdk.DUST_LIMIT;
  const estPrepFee = Sdk.estimateFtPrepFeeSats({
    nFundingInputs: 1,
    unlockCheckIndex: settlePlan.recommendedUnlockCheckIndex,
    feerateSatsPerByte: feerate,
  });
  const reserveForDeposit = Math.max(0, Math.floor(params.reserveSatsForDeposit ?? 0));

  // Verify total SPACE covers BOTH PrepTx AND follow-up DepositTx before signing anything
  const totalAvailableSpace = params.spaceFundingUtxos
    .filter((u) => Number.isFinite(u.satoshis) && u.satoshis >= Sdk.DUST_LIMIT)
    .reduce((sum, u) => sum + u.satoshis, 0);
  const minTotalSpaceNeeded = escrowSats + Sdk.DUST_LIMIT + estPrepFee + reserveForDeposit;
  if (totalAvailableSpace < minTotalSpaceNeeded) {
    throw new Error(
      `Insufficient SPACE for FT atomic swap miner fees: have ${totalAvailableSpace} sats, need ~${minTotalSpaceNeeded} sats (PrepTx + DepositTx + self-funded SettleTx)`,
    );
  }

  const { picked, remaining } = selectSpaceFundingUtxos(params.spaceFundingUtxos, {
    baseTargetSats: escrowSats + Sdk.DUST_LIMIT + estPrepFee,
    perInputFeeSats: Math.ceil(160 * feerate),
    label: 'MRC-721 FT PrepTx',
  });

  const prepRes = Sdk.buildFtPrepTx({
    buyEscrowLockingScript: buyEscrow.lockingScript,
    unlockCheckContract,
    settlePlan,
    tokenCodeHash: data.tokenCodeHash,
    tokenID: data.tokenID,
    fundingUtxos: picked,
    buyerChangeAddr: buyerAddr.hashBuffer,
    escrowSats,
    feerateSatsPerByte: feerate,
    buyerPrivKey,
  });

  const depositAddressBase58 = mvc.Address.fromPublicKeyHash(
    buyEscrow.depositTokenAddress,
    'livenet',
  ).toString();

  const prepHasChange = prepRes.tx.outputs.length > 2;
  const prepChangeVout = prepHasChange ? 2 : null;
  const prepChangeUtxo: SwapChangeUtxo | null =
    prepChangeVout !== null
      ? {
          txId: prepRes.txid,
          outputIndex: prepChangeVout,
          satoshis: prepRes.tx.outputs[prepChangeVout].satoshis,
          address: buyerAddr.toString(),
          height: -1,
        }
      : null;

  return {
    buyerAddr,
    listingOutpointInfo: {
      txId: listingTxId,
      outputIndex: listingVout,
      lockingScriptHex: params.lockingScriptHex,
      satoshis: params.itemSats,
    },
    listingContract,
    listingData: data,
    settlePlan,
    buyEscrow,
    prepRes,
    escrowSats,
    depositAddressBase58,
    depositAmount: buyerDepositFtAmount,
    totalRequiredFt,
    prepSpentOutpoints: extractTxSpentOutpoints(prepRes.tx),
    prepChangeOutpoint: prepChangeVout !== null ? `${prepRes.txid}:${prepChangeVout}` : null,
    prepChangeUtxo,
    remainingSpaceUtxos: remaining,
  };
}

export function findDepositedFtOutputIndex(params: {
  depositTx: mvc.Transaction;
  depositTokenAddress: Buffer;
  tokenCodeHash: Buffer;
  tokenID: Buffer;
  expectedAmount?: bigint;
}): number {
  for (let i = 0; i < params.depositTx.outputs.length; i++) {
    const scriptBuf = params.depositTx.outputs[i].script.toBuffer();
    if (scriptBuf.length <= TokenProto.DATA_LEN) continue;
    try {
      const addr = TokenProto.getTokenAddress(scriptBuf);
      if (!addr.equals(params.depositTokenAddress)) continue;
      const codeHash = TokenProto.getScriptCodeHash(scriptBuf);
      const tokenId = TokenProto.getTokenID(scriptBuf);
      if (!codeHash.equals(params.tokenCodeHash) || !tokenId.equals(params.tokenID)) continue;
      if (params.expectedAmount !== undefined) {
        const amt = TokenProto.getTokenAmount(scriptBuf);
        if (amt !== params.expectedAmount) continue;
      }
      return i;
    } catch {
      continue;
    }
  }
  throw new Error(
    `Could not locate deposited FT output in DepositTx ${params.depositTx.id} for escrow ${params.depositTokenAddress.toString('hex')}`,
  );
}

export function assembleMrc721FtSettleTx(params: {
  prepared: ReturnType<typeof assembleMrc721FtPrepPlan>;
  depositTxHex: string;
  depositTokenVout?: number;
  prevTokenTxHex: string;
  depositTokenInputIndexForProof?: number;
  verifyLocally?: boolean;
}) {
  ensureContractSwapRuntime();
  const { prepared } = params;
  const depositTx = new mvc.Transaction(params.depositTxHex);
  const prevTokenTx = new mvc.Transaction(params.prevTokenTxHex);

  const depositTokenVout =
    params.depositTokenVout !== undefined
      ? params.depositTokenVout
      : findDepositedFtOutputIndex({
          depositTx,
          depositTokenAddress: prepared.buyEscrow.depositTokenAddress,
          tokenCodeHash: prepared.listingData.tokenCodeHash,
          tokenID: prepared.listingData.tokenID,
          expectedAmount: prepared.depositAmount,
        });

  const depositedTokenScriptBuf = depositTx.outputs[depositTokenVout].script.toBuffer();
  const tokenContract = instantiateMainnetTokenFromScript(depositedTokenScriptBuf);

  const settleRes = Sdk.buildFtSettleTx({
    listingContract: prepared.listingContract,
    listingOutpointInfo: prepared.listingOutpointInfo,
    buyEscrowContract: prepared.buyEscrow.instance,
    prepTx: prepared.prepRes.tx,
    buyEscrowVout: prepared.prepRes.buyEscrowVout,
    unlockCheckContract: prepared.prepRes.unlockCheckContract,
    unlockCheckVout: prepared.prepRes.unlockCheckVout,
    unlockCheckHashIndex: prepared.settlePlan.recommendedUnlockCheckIndex,
    tokenContract,
    depositTx,
    depositTokenVout,
    prevTokenTx,
    depositTokenInputIndexForProof: params.depositTokenInputIndexForProof,
    settlePlan: prepared.settlePlan,
    buyerAddr: prepared.buyerAddr.hashBuffer,
    tokenOutputSatoshis: Sdk.DUST_LIMIT,
    txUtilDesc,
  });

  if (params.verifyLocally !== false) {
    const checks: Array<[string, any, number]> = [
      ['Mrc721SellForToken', settleRes.calls.listingCall, 0],
      ['TokenBuyForMrc721', settleRes.calls.buyEscrowCall, 1],
      ['Token', settleRes.calls.tokenCall, 2],
      ['TokenUnlockContractCheck', settleRes.calls.unlockCheckCall, 3],
    ];
    for (const [name, call, idx] of checks) {
      const sats = settleRes.tx.inputs[idx].output!.satoshis;
      const vr = call.verify({ tx: settleRes.tx, inputIndex: idx, inputSatoshis: sats });
      if (!vr.success) {
        throw new Error(`Local FT SettleTx verify failed on [${idx}] ${name}: ${vr.error}`);
      }
    }
  }

  return {
    ...settleRes,
    depositTokenVout,
    spentOutpoints: extractTxSpentOutpoints(settleRes.tx),
  };
}

// ============================================================================
// 6. Buyer Crash-Safe FT Refund (Proto 106: RefundCheckTx -> RefundTx)
// ============================================================================

export function recoverBuyEscrowFromPrepTx(prepTx: mvc.Transaction, buyEscrowVout = 0) {
  const classes = ensureContractSwapRuntime();
  const escrowBuf = prepTx.outputs[buyEscrowVout].script.toBuffer();
  const parsed = TokenBuyMrc721Proto.parseTokenBuyMrc721Script(escrowBuf);
  const isFtV3 = parsed.tokenCodeHash.toString('hex').toLowerCase() === Sdk.MAINNET_TOKEN_V3_CODE_HASH;
  const unlockCheckCodeHashes = isFtV3
    ? Sdk.MAINNET_UNLOCK_CHECK_CODE_HASHES_V3
    : Sdk.MAINNET_UNLOCK_CHECK_CODE_HASHES;
  const rebuilt = Sdk.createTokenBuyForMrc721Instance(classes.TokenBuyForMrc721, {
    buyerAddr: parsed.buyerAddr,
    sellerAddr: parsed.sellerAddr,
    feeAddr: parsed.feeAddr,
    tokenCodeHash: parsed.tokenCodeHash,
    tokenID: parsed.tokenID,
    listingTxid: Buffer.from(parsed.listingTxid).reverse().toString('hex'),
    listingVout: parsed.listingVout,
    itemSats: Number(parsed.itemSats),
    expectedHashOutputs: parsed.expectedHashOutputs,
    unlockCheckCodeHashes,
    salt: parsed.salt,
    attachProtoTail: true,
  });
  if (!rebuilt.lockingScript.toBuffer().equals(escrowBuf)) {
    throw new Error('recoverBuyEscrowFromPrepTx: rebuilt script did not match PrepTx output');
  }
  return { ...rebuilt, parsed };
}

export function assembleMrc721FtRefundTxs(params: {
  buyerWif: mvc.PrivateKey | string;
  buyerAddress?: mvc.Address | string;
  prepTxHex: string;
  buyEscrowVout?: number;
  depositTxHex: string;
  depositTokenVout?: number;
  prevTokenTxHex: string;
  depositTokenInputIndexForProof?: number;
  spaceFundingUtxos: SwapSpaceUtxo[];
  feerateSatsPerByte?: number;
  verifyLocally?: boolean;
}) {
  ensureContractSwapRuntime();
  const buyerPrivKey = normalizePrivKey(params.buyerWif);
  const buyerAddr = params.buyerAddress
    ? normalizeAddress(params.buyerAddress)
    : buyerPrivKey.toAddress('livenet');
  const buyerP2pkh = mvc.Script.buildPublicKeyHashOut(buyerAddr);

  const buyEscrowVout = params.buyEscrowVout ?? 0;
  const prepTx = new mvc.Transaction(params.prepTxHex);
  const depositTx = new mvc.Transaction(params.depositTxHex);
  const prevTokenTx = new mvc.Transaction(params.prevTokenTxHex);

  const recovered = recoverBuyEscrowFromPrepTx(prepTx, buyEscrowVout);
  if (!recovered.parsed.buyerAddr.equals(buyerAddr.hashBuffer)) {
    const escrowBuyer = mvc.Address.fromPublicKeyHash(recovered.parsed.buyerAddr, 'livenet').toString();
    throw new Error(
      `Only the escrow buyer (${escrowBuyer}) can refund this FT deposit (current wallet: ${buyerAddr.toString()})`,
    );
  }

  const depositTokenVout =
    params.depositTokenVout !== undefined
      ? params.depositTokenVout
      : findDepositedFtOutputIndex({
          depositTx,
          depositTokenAddress: recovered.depositTokenAddress,
          tokenCodeHash: recovered.parsed.tokenCodeHash,
          tokenID: recovered.parsed.tokenID,
        });

  const tokenScriptBuf = depositTx.outputs[depositTokenVout].script.toBuffer();
  const depositAmount = TokenProto.getTokenAmount(tokenScriptBuf);
  const tokenCodeHash = TokenProto.getScriptCodeHash(tokenScriptBuf);
  const tokenID = TokenProto.getTokenID(tokenScriptBuf);
  const isFtV3 = tokenCodeHash.toString('hex').toLowerCase() === Sdk.MAINNET_TOKEN_V3_CODE_HASH;
  const ftVersion = isFtV3 ? 3 : 2;
  if (isFtV3 && typeof ContractUtil.getUnlockContractCodeHashArray !== 'function') {
    throw new Error('MCP02 FT v3 refund requires meta-contract >= 0.4.17');
  }

  // Step A: Build RefundCheckTx (TokenUnlockContractCheck_2to5 with inputTokenIndex=[1], receiver=buyerAddr)
  const refundCheckContract = TokenUnlockContractCheckFactory.createContract(
    TOKEN_UNLOCK_TYPE.IN_2_OUT_5,
    ftVersion,
  );
  const checkDataPart = Sdk.buildTokenUnlockCheckDataPart({
    inputTokenIndexArray: [1],
    receiverAmounts: [depositAmount],
    receiverAddresses: [buyerAddr.hashBuffer],
    tokenCodeHash,
    tokenID,
  });
  refundCheckContract.setDataPart(checkDataPart.toString('hex'));

  const feerate = Math.max(0.5, params.feerateSatsPerByte ?? 1);
  const estCheckTxBytes = 120 + 148 + refundCheckContract.lockingScript.toBuffer().length + 34;
  const { picked: checkFundingUtxos, remaining: remainingAfterCheck } = selectSpaceFundingUtxos(
    params.spaceFundingUtxos,
    {
      baseTargetSats: Sdk.DUST_LIMIT + Math.ceil(estCheckTxBytes * feerate),
      perInputFeeSats: Math.ceil(160 * feerate),
      label: 'MRC-721 FT RefundCheckTx',
    },
  );

  const refundCheckTx = new mvc.Transaction();
  refundCheckTx.version = Sdk.TX_VERSION;
  let totalCheckIn = 0;
  for (const u of checkFundingUtxos) {
    const lock = u.lockingScriptHex ? mvc.Script.fromHex(u.lockingScriptHex) : buyerP2pkh;
    Sdk.addTxInput(refundCheckTx, u.txId, u.outputIndex, lock, u.satoshis, true);
    totalCheckIn += u.satoshis;
  }
  Sdk.addTxOutput(refundCheckTx, refundCheckContract.lockingScript, Sdk.DUST_LIMIT); // vout 0

  const checkFee = Math.ceil((Sdk.estimateTxSizeNormalized(refundCheckTx) + 34) * feerate);
  const checkChange = totalCheckIn - Sdk.DUST_LIMIT - checkFee;
  if (checkChange < 0) {
    throw new Error(`Insufficient SPACE for RefundCheckTx: have=${totalCheckIn}, need=${Sdk.DUST_LIMIT + checkFee}`);
  }
  let checkChangeVout: number | null = null;
  if (checkChange >= Sdk.DUST_LIMIT) {
    checkChangeVout = Sdk.addTxOutput(refundCheckTx, buyerP2pkh, checkChange);
  }
  for (let i = 0; i < checkFundingUtxos.length; i++) {
    Sdk.signP2PKHInput(refundCheckTx, buyerPrivKey, i);
  }
  const refundCheckTxHex = refundCheckTx.serialize(true);
  const refundCheckTxId = refundCheckTx.id;

  // Step B: Build RefundTx (inputs[0]=buyEscrow, inputs[1]=deposited FT, inputs[2]=refundCheckContract, optional inputs[3]=SPACE fee)
  const tokenContract = instantiateMainnetTokenFromScript(tokenScriptBuf);
  const baseRefundInSats =
    prepTx.outputs[buyEscrowVout].satoshis
    + depositTx.outputs[depositTokenVout].satoshis
    + refundCheckTx.outputs[0].satoshis;

  const estRefundFee3 = Sdk.estimateFtRefundFeeSats({ nInputs: 3, isFtV3, feerateSatsPerByte: feerate });
  let extraFeeUtxo: SwapSpaceUtxo | undefined;
  if (baseRefundInSats - Sdk.DUST_LIMIT - estRefundFee3 < 0) {
    // Only needed if PrepTx outputs[0] was funded with dust instead of self-funded escrowSats
    const candidatesForExtra: SwapSpaceUtxo[] = [];
    if (checkChangeVout !== null) {
      candidatesForExtra.push({
        txId: refundCheckTxId,
        outputIndex: checkChangeVout,
        satoshis: checkChange,
      });
    }
    candidatesForExtra.push(...remainingAfterCheck);
    const estRefundFee4 = Sdk.estimateFtRefundFeeSats({ nInputs: 4, isFtV3, feerateSatsPerByte: feerate });
    const deficit = Sdk.DUST_LIMIT + estRefundFee4 - baseRefundInSats;
    const { picked: extraPicked } = selectSpaceFundingUtxos(candidatesForExtra, {
      baseTargetSats: Math.max(Sdk.DUST_LIMIT, deficit),
      perInputFeeSats: 0,
      maxInputs: 1,
      label: 'MRC-721 FT RefundTx fee input',
    });
    extraFeeUtxo = extraPicked[0];
  }

  const totalRefundIn = baseRefundInSats + (extraFeeUtxo ? extraFeeUtxo.satoshis : 0);
  const estRefundFee = Sdk.estimateFtRefundFeeSats({
    nInputs: extraFeeUtxo ? 4 : 3,
    isFtV3,
    feerateSatsPerByte: feerate,
  });
  const spaceChange = totalRefundIn - Sdk.DUST_LIMIT - estRefundFee;

  const refundRes = Sdk.buildFtRefundTx({
    buyEscrowContract: recovered.instance,
    prepTx,
    buyEscrowVout,
    tokenContract,
    depositTx,
    depositTokenVout,
    prevTokenTx,
    depositTokenInputIndexForProof: params.depositTokenInputIndexForProof,
    refundCheckContract,
    refundCheckTx,
    refundCheckVout: 0,
    refundCheckHashIndex: 0,
    buyerAddr: buyerAddr.hashBuffer,
    tokenOutputSatoshis: Sdk.DUST_LIMIT,
    buyerSpaceChangeSats: spaceChange >= Sdk.DUST_LIMIT ? spaceChange : 0,
    feeFundingUtxo: extraFeeUtxo,
    txUtilDesc,
    buyerPrivKey,
  });

  if (params.verifyLocally !== false) {
    const checks: Array<[string, any, number]> = [
      ['TokenBuyForMrc721.refund', refundRes.calls.refundCall, 0],
      ['Token.unlock', refundRes.calls.tokenCall, 1],
      ['TokenUnlockContractCheck_2to5.unlock', refundRes.calls.unlockCheckCall, 2],
    ];
    for (const [name, call, idx] of checks) {
      const sats = refundRes.tx.inputs[idx].output!.satoshis;
      const vr = call.verify({ tx: refundRes.tx, inputIndex: idx, inputSatoshis: sats });
      if (!vr.success) {
        throw new Error(`Local FT RefundTx verify failed on [${idx}] ${name}: ${vr.error}`);
      }
    }
  }

  // Final spendable SPACE change for session tracking
  let finalChangeUtxo: SwapChangeUtxo | null = null;
  if (refundRes.tx.outputs.length > 1) {
    finalChangeUtxo = {
      txId: refundRes.txid,
      outputIndex: 1,
      satoshis: refundRes.tx.outputs[1].satoshis,
      address: buyerAddr.toString(),
      height: -1,
    };
  } else if (checkChangeVout !== null && (!extraFeeUtxo || extraFeeUtxo.txId !== refundCheckTxId)) {
    finalChangeUtxo = {
      txId: refundCheckTxId,
      outputIndex: checkChangeVout,
      satoshis: checkChange,
      address: buyerAddr.toString(),
      height: -1,
    };
  }

  return {
    refundCheckTx,
    refundCheckTxHex,
    refundCheckTxId,
    refundTx: refundRes.tx,
    refundTxHex: refundRes.txHex,
    refundTxId: refundRes.txid,
    depositTokenVout,
    refundedTokenAmount: depositAmount.toString(),
    tokenCodeHash: tokenCodeHash.toString('hex'),
    tokenId: tokenID.toString('hex'),
    refundedSpaceChangeSats: refundRes.tx.outputs.length > 1 ? refundRes.tx.outputs[1].satoshis : 0,
    spentOutpoints: [
      ...extractTxSpentOutpoints(refundCheckTx),
      ...extractTxSpentOutpoints(refundRes.tx),
    ],
    changeOutpoint: finalChangeUtxo ? `${finalChangeUtxo.txId}:${finalChangeUtxo.outputIndex}` : null,
    changeUtxo: finalChangeUtxo,
  };
}
