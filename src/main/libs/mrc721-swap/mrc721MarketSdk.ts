import {
  mvc,
  buildContractClass,
  buildTypeClasses,
  getPreimage,
  toHex,
  SigHashPreimage,
  signTx,
  PubKey,
  Sig,
  Bytes,
  Ripemd160,
  Sha256,
} from 'mvc-scrypt'
import * as Common from './mrc721Common'
import * as TokenProto from './tokenProto'
import * as Mrc721SellSpaceProto from './mrc721SellSpaceProto'
import * as Mrc721SellFtProto from './mrc721SellFtProto'
import * as TokenBuyMrc721Proto from './tokenBuyMrc721Proto'
import {
  MRC721_SELL_SPACE_SCRIPT_CODE_HASH,
  MRC721_SELL_FT_SCRIPT_CODE_HASH,
  MRC721_SELL_SPACE_CODE_HEX,
  MRC721_SELL_FT_CODE_HEX,
  MRC721_SELL_FOR_SPACE_DESC,
  MRC721_SELL_FOR_TOKEN_DESC,
  TOKEN_BUY_FOR_MRC721_DESC,
} from './mrc721Artifacts'

/**
 * Portable, zero-fs, zero-compiler TypeScript SDK for frontends (metaid.market)
 * and AI Agents (IDBots) integrating MVC MRC-721 atomic swaps with SPACE and MetaContract FT.
 *
 * Uses bundled ContractDescription artifacts embedded in tslib/mrc721Artifacts.ts so Browser
 * bundlers (Webpack/Umi/Vite), Electron, and Node 18/20/22/24/26 never need scryptc, fs, or out/*.json.
 */

export const MRC721_SELL_SPACE_CODE_HASH = MRC721_SELL_SPACE_SCRIPT_CODE_HASH
export const MRC721_SELL_FT_CODE_HASH = MRC721_SELL_FT_SCRIPT_CODE_HASH
export { MRC721_SELL_SPACE_CODE_HEX, MRC721_SELL_FT_CODE_HEX }

export const TX_VERSION = Common.TX_VERSION
export const SIG_HASH_ALL = Common.SIG_HASH_ALL
export const DUST_LIMIT = Common.DUST_LIMIT
export const MAX_SPACE_SATS = Mrc721SellSpaceProto.MAX_SPACE_SATS
export const MAX_SPACE_INPUTS = 8
export const MAX_FT_INPUTS = 6

// Re-export pure common helpers so consumers only need a single SDK import.
export {
  getPreimageAutoOcs,
  attachMetaletP2PKHSig,
  estimateTxSizeNormalized,
  signP2PKHInput,
  addTxInput,
  addTxOutput,
  getTxOutputProof,
  getTxInputProof,
  getEmptyTxOutputProof,
} from './mrc721Common'

// Production MVC mainnet MetaContract TokenUnlockContractCheck codeHashes (slot 0 = 2to5, slot 1 = 4to8).
export const MAINNET_UNLOCK_CHECK_2TO5_CODE_HASH = '1849eb9ae201d34383c415448da74b8419f13f0c'
export const MAINNET_UNLOCK_CHECK_4TO8_CODE_HASH = '3922016ca5d3be2ad6df76aee0eed1c58487543f'
export const MAINNET_UNLOCK_CHECK_CODE_HASHES = [
  Buffer.from(MAINNET_UNLOCK_CHECK_2TO5_CODE_HASH, 'hex'),
  Buffer.from(MAINNET_UNLOCK_CHECK_4TO8_CODE_HASH, 'hex'),
]

// Hardened MCP02 FT v3 TokenUnlockContractCheck codeHashes (slot 0 = 2to5, slot 1 = 4to8).
export const MAINNET_UNLOCK_CHECK_2TO5_CODE_HASH_V3 = 'ee6ff71d4769682d8f75e993e0bccb67aae30097'
export const MAINNET_UNLOCK_CHECK_4TO8_CODE_HASH_V3 = '88ba55653c7ae124d0e97d9d0bace80113aa4eed'
export const MAINNET_UNLOCK_CHECK_CODE_HASHES_V3 = [
  Buffer.from(MAINNET_UNLOCK_CHECK_2TO5_CODE_HASH_V3, 'hex'),
  Buffer.from(MAINNET_UNLOCK_CHECK_4TO8_CODE_HASH_V3, 'hex'),
]

export const MAINNET_TOKEN_V3_CODE_HASH = 'f3bf58064d4a814149df16fea71d3f69c30460ee'
export const MAINNET_TOKEN_V2_CODE_HASH = 'c9cc7bbd1010b44873959a8b1a2bcedeb62302b7'

// Official MVC mainnet MetaContract FT scriptCodeHashes (hardened v3 + legacy v2/v1 variants).
export const MAINNET_TOKEN_CODE_HASHES = [
  MAINNET_TOKEN_V3_CODE_HASH,
  MAINNET_TOKEN_V2_CODE_HASH,
  'a2421f1e90c6048c36745edd44fad682e8644693',
  '57344f46cc0d0c8dfea7af3300b1b3a0f4216c04',
  'e205939ad9956673ce7da9fbd40514b30f66dc35',
]

// Standard 11-byte 0-sat unspendable padding output: 0000000000000000 02 006a (OP_FALSE OP_RETURN).
export const OP_FALSE_OP_RETURN_SCRIPT_BUF = Buffer.from('006a', 'hex')
export const OP_FALSE_OP_RETURN_OUTPUT_BUF = Common.buildOutput(OP_FALSE_OP_RETURN_SCRIPT_BUF, 0)

export type ContractLoadMode = 'bundled' | 'desc' | 'compile'

/**
 * Load the three MRC-721 swap contract classes.
 * Defaults to 'bundled' (zero-compiler, zero-fs artifacts embedded in tslib/mrc721Artifacts.ts).
 * Pass a customLoader only when running repo-internal comparison tests against out/*.json.
 */
export function loadMrc721ContractClasses(
  mode: ContractLoadMode | boolean = 'bundled',
  customLoader?: (relPath: string, useDesc: boolean) => any
) {
  if (mode === 'bundled') {
    return {
      Mrc721SellForSpace: buildContractClass(MRC721_SELL_FOR_SPACE_DESC as any),
      Mrc721SellForToken: buildContractClass(MRC721_SELL_FOR_TOKEN_DESC as any),
      TokenBuyForMrc721: buildContractClass(TOKEN_BUY_FOR_MRC721_DESC as any),
    }
  }
  if (!customLoader) {
    throw new Error(
      `loadMrc721ContractClasses('${String(mode)}') requires a customLoader; use default 'bundled' mode for zero-fs portable execution`
    )
  }
  const useDesc = mode === true || mode === 'desc'
  return {
    Mrc721SellForSpace: customLoader('mrc721/mrc721SellForSpace', useDesc),
    Mrc721SellForToken: customLoader('mrc721/mrc721SellForToken', useDesc),
    TokenBuyForMrc721: customLoader('mrc721/tokenBuyForMrc721', useDesc),
  }
}

/**
 * Serialize tx.inputs prevouts into the exact 36*N byte buffer hashed by SigHash.hashPrevouts.
 */
export function getPrevoutsBuf(tx: mvc.Transaction): Buffer {
  const parts: Buffer[] = []
  for (const input of tx.inputs) {
    const txidWire = Buffer.from(input.prevTxId).reverse()
    const voutBuf = Common.getUInt32Buf(input.outputIndex)
    parts.push(txidWire, voutBuf)
  }
  return Buffer.concat(parts)
}

/**
 * Serialize tx.outputs[startIndex..] into concatenated raw wire-format outputs.
 */
export function serializeOutputs(tx: mvc.Transaction, startIndex = 0): Buffer {
  const parts: Buffer[] = []
  for (let i = startIndex; i < tx.outputs.length; i++) {
    const out = tx.outputs[i]
    parts.push(Common.buildOutput(out.script.toBuffer(), out.satoshis))
  }
  return Buffer.concat(parts)
}

/**
 * Guard against fee-stuffing phishing listings (Audit H-3 / B-03): verifies that
 * price + fee does not exceed the buyer's explicit maxTotalSpend ceiling.
 */
export function assertMaxTotalSpend(
  price: bigint,
  fee: bigint,
  maxTotalSpend: bigint,
  label = 'totalSpend'
): bigint {
  if (price < BigInt(0) || fee < BigInt(0)) {
    throw new Error(`${label}: negative price or fee`)
  }
  const total = price + fee
  if (total > maxTotalSpend) {
    throw new Error(
      `${label} ${total.toString()} (price=${price.toString()} + fee=${fee.toString()}) exceeds buyer maxTotalSpend=${maxTotalSpend.toString()}`
    )
  }
  return total
}

// ============================================================================
// Fee Estimators (Gap 4: exact sizing for SPACE BuyTx and ~50-60 KB FT SettleTx)
// ============================================================================

/**
 * Estimate miner fee in satoshis for SPACE BuyTx (measured real size: ~5,060 B for 2-input
 * buy w/ fee + change -> ~5,950 sats @ 1 sat/B with ~15% safety headroom).
 */
export function estimateSpaceBuyFeeSats(params: {
  nInputs: number
  hasFee?: boolean
  hasChange?: boolean
  feerateSatsPerByte?: number
}): number {
  const feerate = params.feerateSatsPerByte ?? 1
  const nP2pkhInputs = Math.max(1, params.nInputs - 1)
  // Listing input unlock (~4.8 KB full lockingScript preimage + prevouts + padding) + P2PKH inputs + outputs
  const baseBytes = 4900 + nP2pkhInputs * 148 + (params.hasFee ? 34 : 0) + (params.hasChange ? 34 : 0)
  return Math.max(500, Math.ceil(baseBytes * feerate * 1.15))
}

/**
 * Estimate miner fee in satoshis for FT PrepTx (measured real size: ~15,149 B for 4to8,
 * ~12,300 B for 2to5 -> ~17,800 / ~14,500 sats @ 1 sat/B with ~15% safety headroom).
 */
export function estimateFtPrepFeeSats(params?: {
  nFundingInputs?: number
  unlockCheckIndex?: 0 | 1
  feerateSatsPerByte?: number
}): number {
  const feerate = params?.feerateSatsPerByte ?? 1
  const nFunding = params?.nFundingInputs ?? 1
  const checkLockBytes = (params?.unlockCheckIndex ?? 1) === 0 ? 5500 : 8300
  const buyEscrowLockBytes = 7000
  const estBytes = 120 + nFunding * 148 + buyEscrowLockBytes + checkLockBytes + 34
  return Math.max(500, Math.ceil(estBytes * feerate * 1.15))
}

/**
 * Estimate miner fee in satoshis for FT SettleTx (measured against real mainnet MetaContract
 * Token v2 c9cc7bbd (~2,535 B) + TokenUnlockContractCheck_2to5 (~5.4 KB) / 4to8 (~8.2 KB)).
 *
 * Measured mainnet SettleTx sizes:
 *   - 4-input, 4to8, 3 FT outputs (seller + fee + change): ~56,101 B -> est ~63,400 sats (@ 1 sat/B)
 *   - 4-input, 2to5, 1 FT output  (seller only):           ~44,500 B -> est ~50,600 sats (@ 1 sat/B)
 *
 * In 4-input 0-sig self-funded mode, fund PrepTx outputs[0] (TokenBuyForMrc721) with at least
 * `estimateFtSettleFeeSats(...) + nFtOutputs * DUST_LIMIT` so SettleTx requires ZERO additional
 * buyer SPACE inputs or signatures.
 */
export function estimateFtSettleFeeSats(params?: {
  nInputs?: number
  unlockCheckIndex?: 0 | 1
  hasFee?: boolean
  hasTokenChange?: boolean
  hasSpaceChange?: boolean
  isFtV3?: boolean
  feerateSatsPerByte?: number
}): number {
  const feerate = params?.feerateSatsPerByte ?? 1
  const nInputs = params?.nInputs ?? 4
  const unlockCheckIndex = params?.unlockCheckIndex ?? 1
  const checkExtra = unlockCheckIndex === 1 ? 6200 : 0
  const nFtOuts = 1 + (params?.hasFee ? 1 : 0) + (params?.hasTokenChange ? 1 : 0)
  const extraP2pkh = Math.max(0, nInputs - 4) * 148
  // FT v3 OP_UNLOCK_FROM_CONTRACT pushes full TokenBuyForMrc721 contractScript (~7 KB) + slightly larger FT v3 outputs
  const v3Extra = params?.isFtV3 ? 7400 + nFtOuts * 200 : 0
  // Calibrated to real mainnet sizes with ~12% safety headroom (also covers slightly larger FT scripts)
  const estBytes = 42500 + checkExtra + nFtOuts * 2650 + extraP2pkh + v3Extra + (params?.hasSpaceChange ? 34 : 0)
  return Math.max(10000, Math.ceil(estBytes * feerate * 1.12))
}

/**
 * Estimate miner fee in satoshis for FT RefundTx (measured real mainnet size: ~18,526 B for 3-input
 * 2to5 refund with 1 FT output -> est ~22,000 sats @ 1 sat/B with ~18% safety headroom).
 */
export function estimateFtRefundFeeSats(params?: {
  nInputs?: number
  isFtV3?: boolean
  feerateSatsPerByte?: number
}): number {
  const feerate = params?.feerateSatsPerByte ?? 1
  const nInputs = params?.nInputs ?? 3
  // FT v3 OP_UNLOCK_FROM_CONTRACT pushes full TokenBuyForMrc721 contractScript (~7 KB) in Token.unlock
  const v3Extra = params?.isFtV3 ? 7600 : 0
  const estBytes = 19000 + v3Extra + Math.max(0, nInputs - 3) * 148
  return Math.max(10000, Math.ceil(estBytes * feerate * 1.15))
}

/**
 * Build exactly (nInputs - 1) serialized padding outputs placed at outputs[1..nInputs-1] so that
 * seller payment sits at outputs[nInputs] (strictly >= nInputs, mathematically immune to
 * cross-protocol SIGHASH_SINGLE output double-satisfaction).
 *
 * Callers can pass up to (nInputs - 1) real buyer outputs (e.g. SPACE change); any remaining slots
 * are filled with standard 11-byte 0-sat OP_FALSE OP_RETURN outputs.
 */
export function buildPaddingOutputs(
  nInputs: number,
  leadingOutputs: Array<{ script: Buffer; satoshis: number }> = []
) {
  const requiredCount = nInputs - 1
  if (requiredCount < 1) {
    throw new Error(`nInputs must be >= 2, got ${nInputs}`)
  }
  if (leadingOutputs.length > requiredCount) {
    throw new Error(
      `leadingOutputs length (${leadingOutputs.length}) exceeds padding slots (${requiredCount})`
    )
  }
  const outputs: Array<{ script: mvc.Script; satoshis: number }> = []
  const rawBuffers: Buffer[] = []

  for (const o of leadingOutputs) {
    outputs.push({ script: mvc.Script.fromBuffer(o.script), satoshis: o.satoshis })
    rawBuffers.push(Common.buildOutput(o.script, o.satoshis))
  }
  while (outputs.length < requiredCount) {
    outputs.push({ script: mvc.Script.fromBuffer(OP_FALSE_OP_RETURN_SCRIPT_BUF), satoshis: 0 })
    rawBuffers.push(OP_FALSE_OP_RETURN_OUTPUT_BUF)
  }

  return {
    outputs,
    rawBuffers,
    paddingOutputsBuf: Buffer.concat(rawBuffers),
  }
}

export function createMrc721SellSpaceInstance(
  Mrc721SellForSpaceClass: any,
  data: Mrc721SellSpaceProto.Mrc721SellSpaceData
) {
  const inst = new Mrc721SellForSpaceClass()
  const dataPart = Mrc721SellSpaceProto.buildMrc721SellSpaceDataPart(data)
  inst.setDataPart(dataPart.toString('hex'))
  const scriptBuf: Buffer = inst.lockingScript.toBuffer()
  return {
    instance: inst,
    lockingScript: inst.lockingScript,
    lockingScriptHex: scriptBuf.toString('hex'),
    scriptHash: mvc.crypto.Hash.sha256ripemd160(scriptBuf).toString('hex'),
    codeHash: Mrc721SellSpaceProto.getScriptCodeHash(scriptBuf).toString('hex'),
    contractAddress: Mrc721SellSpaceProto.getContractAddress(scriptBuf),
  }
}

export function createMrc721SellFtInstance(
  Mrc721SellForTokenClass: any,
  data: Mrc721SellFtProto.Mrc721SellFtData
) {
  const inst = new Mrc721SellForTokenClass()
  const dataPart = Mrc721SellFtProto.buildMrc721SellFtDataPart(data)
  inst.setDataPart(dataPart.toString('hex'))
  const scriptBuf: Buffer = inst.lockingScript.toBuffer()
  return {
    instance: inst,
    lockingScript: inst.lockingScript,
    lockingScriptHex: scriptBuf.toString('hex'),
    scriptHash: mvc.crypto.Hash.sha256ripemd160(scriptBuf).toString('hex'),
    codeHash: Mrc721SellFtProto.getScriptCodeHash(scriptBuf).toString('hex'),
    contractAddress: Mrc721SellFtProto.getContractAddress(scriptBuf),
  }
}

export interface SpaceBuyOutputsSpec {
  nInputs: number            // total tx inputs (2 <= nInputs <= 8); listing is inputs[0]
  buyerAddr: Buffer          // 20-byte hash160
  sellerAddr: Buffer         // 20-byte hash160
  feeAddr: Buffer            // 20-byte hash160 (NULL_ADDRESS iff feeAmount == 0n)
  itemSats: number           // exact listing UTXO satoshis (>= 546)
  priceSats: bigint          // >= 546n
  feeAmount: bigint          // 0n or >= 546n
  buyerSpaceChangeSats: number
  maxTotalSpend: bigint      // mandatory buyer safety cap against fee-stuffing (priceSats + feeAmount <= maxTotalSpend)
}

/**
 * Deterministically builds the exact hardened output list for buying an Mrc721SellForSpace listing:
 *   [0]        = P2PKH(buyerAddr, itemSats)                 -- MRC-721 delivery
 *   [1..N-1]   = paddingOutputs (buyer SPACE change if >= 546 + 0-sat OP_FALSE OP_RETURN)
 *   [N]        = P2PKH(sellerAddr, priceSats)               -- seller SPACE payment (>= nInputs)
 *   [N+1]      = P2PKH(feeAddr, feeAmount)                  -- optional fee SPACE
 */
export function buildSpaceBuyOutputs(spec: SpaceBuyOutputsSpec) {
  if (spec.nInputs < 2 || spec.nInputs > MAX_SPACE_INPUTS) {
    throw new Error(`SPACE buy nInputs must be in [2, ${MAX_SPACE_INPUTS}], got ${spec.nInputs}`)
  }
  const isZeroFeeAddr = spec.feeAddr.equals(Mrc721SellSpaceProto.NULL_ADDRESS)
  if (isZeroFeeAddr && spec.feeAmount !== BigInt(0)) {
    throw new Error('SPACE buy: feeAddr is NULL_ADDRESS but feeAmount != 0')
  }
  if (!isZeroFeeAddr && spec.feeAmount < BigInt(DUST_LIMIT)) {
    throw new Error(`SPACE buy: non-zero feeAddr requires feeAmount >= ${DUST_LIMIT}`)
  }
  const hasFee = !isZeroFeeAddr
  const effectiveFee = hasFee ? spec.feeAmount : BigInt(0)
  const totalSpendSats = assertMaxTotalSpend(spec.priceSats, effectiveFee, spec.maxTotalSpend, 'SPACE buy')

  const buyerP2pkh = mvc.Script.buildPublicKeyHashOut(
    mvc.Address.fromPublicKeyHash(spec.buyerAddr)
  ).toBuffer()
  const sellerP2pkh = mvc.Script.buildPublicKeyHashOut(
    mvc.Address.fromPublicKeyHash(spec.sellerAddr)
  ).toBuffer()

  const outputs: Array<{ script: mvc.Script; satoshis: number }> = []
  const rawBuffers: Buffer[] = []
  const pushOut = (scriptBuf: Buffer, satoshis: number) => {
    outputs.push({ script: mvc.Script.fromBuffer(scriptBuf), satoshis })
    rawBuffers.push(Common.buildOutput(scriptBuf, satoshis))
  }

  // [0] Buyer NFT delivery
  pushOut(buyerP2pkh, spec.itemSats)

  // [1..nInputs-1] Padding outputs (place buyer SPACE change at outputs[1] if >= dust)
  const leading: Array<{ script: Buffer; satoshis: number }> = []
  if (spec.buyerSpaceChangeSats >= DUST_LIMIT) {
    leading.push({ script: buyerP2pkh, satoshis: spec.buyerSpaceChangeSats })
  }
  const pad = buildPaddingOutputs(spec.nInputs, leading)
  for (let i = 0; i < pad.outputs.length; i++) {
    outputs.push(pad.outputs[i])
    rawBuffers.push(pad.rawBuffers[i])
  }

  // [nInputs] Seller SPACE payment
  pushOut(sellerP2pkh, Number(spec.priceSats))

  // [nInputs+1] Optional fee SPACE payment
  if (hasFee) {
    const feeP2pkh = mvc.Script.buildPublicKeyHashOut(
      mvc.Address.fromPublicKeyHash(spec.feeAddr)
    ).toBuffer()
    pushOut(feeP2pkh, Number(spec.feeAmount))
  }

  return {
    outputs,
    paddingOutputs: pad.paddingOutputsBuf,
    restOutputs: Buffer.alloc(0),
    totalSpendSats,
    sellerOutputIndex: spec.nInputs,
  }
}

export interface FtSettleOutputsSpec {
  nInputs?: number            // total SettleTx inputs: 4 (self-funded) or 5 (with 1 fee P2PKH). Defaults to 4.
  buyerAddr: Buffer
  sellerAddr: Buffer
  feeAddr: Buffer
  itemSats: number
  tokenScriptTemplate: Buffer // locking script of the buyer's deposited FT UTXO
  tokenOutputSatoshis: number
  sellerTokenAmount: bigint
  feeTokenAmount: bigint
  buyerTokenChangeAmount: bigint
  buyerSpaceChangeSats: number
  maxTotalFtSpend?: bigint    // optional buyer safety cap against fee-stuffing (sellerTokenAmount + feeTokenAmount <= maxTotalFtSpend)
}

/**
 * Deterministically builds the exact hardened SettleTx output layout and its hash256
 * (expectedHashOutputs) for Mrc721SellForToken + TokenBuyForMrc721.
 *
 * Hardened output order (N = nInputs, 4 or 5):
 *   [0]        = P2PKH(buyerAddr, itemSats)                   -- MRC-721 delivery
 *   [1..N-1]   = paddingOutputs (buyer SPACE change at [1] if >= 546, rest 0-sat OP_FALSE OP_RETURN)
 *   [N]        = FT(sellerAddr, sellerTokenAmount)            -- seller FT payment (index == N >= nInputs)
 *   [N+1]      = FT(feeAddr, feeTokenAmount)                  -- optional fee FT (only if feeAddr != 0 && feeTokenAmount > 0)
 *   [next]     = FT(buyerAddr, buyerTokenChangeAmount)        -- optional buyer FT change (in restAfterSellerAndFee)
 *
 * Total outputs is always <= 7 (for 4-input) or <= 8 (for 5-input), fitting TokenUnlockContractCheck_4to8.
 */
export function buildFtSettleOutputs(spec: FtSettleOutputsSpec) {
  const nInputs = spec.nInputs ?? 4
  if (nInputs < 2 || nInputs > MAX_FT_INPUTS) {
    throw new Error(`FT settle nInputs must be in [2, ${MAX_FT_INPUTS}], got ${nInputs}`)
  }

  // Normalize effectiveFeeAddr (Audit H-2): never treat feeAddr as active when feeTokenAmount == 0.
  const hasFee = !spec.feeAddr.equals(Mrc721SellFtProto.NULL_ADDRESS) && spec.feeTokenAmount > BigInt(0)
  const effectiveFeeAddr = hasFee ? spec.feeAddr : Mrc721SellFtProto.NULL_ADDRESS
  const effectiveFeeAmount = hasFee ? spec.feeTokenAmount : BigInt(0)

  if (spec.maxTotalFtSpend !== undefined) {
    assertMaxTotalSpend(spec.sellerTokenAmount, effectiveFeeAmount, spec.maxTotalFtSpend, 'FT settle')
  }

  const outputs: Array<{ script: mvc.Script; satoshis: number }> = []
  const rawBuffers: Buffer[] = []
  const tokenOutputIndexes: number[] = []
  const receiverAddresses: Buffer[] = []
  const receiverAmounts: bigint[] = []

  const pushOut = (scriptBuf: Buffer, satoshis: number) => {
    outputs.push({ script: mvc.Script.fromBuffer(scriptBuf), satoshis })
    rawBuffers.push(Common.buildOutput(scriptBuf, satoshis))
  }

  // [0] Buyer MRC-721 P2PKH delivery
  const buyerP2pkh = mvc.Script.buildPublicKeyHashOut(
    mvc.Address.fromPublicKeyHash(spec.buyerAddr)
  ).toBuffer()
  pushOut(buyerP2pkh, spec.itemSats)

  // [1..nInputs-1] Padding outputs (buyer SPACE change goes into slot [1] if >= dust)
  const leading: Array<{ script: Buffer; satoshis: number }> = []
  if (spec.buyerSpaceChangeSats >= DUST_LIMIT) {
    leading.push({ script: buyerP2pkh, satoshis: spec.buyerSpaceChangeSats })
  }
  const pad = buildPaddingOutputs(nInputs, leading)
  for (let i = 0; i < pad.outputs.length; i++) {
    outputs.push(pad.outputs[i])
    rawBuffers.push(pad.rawBuffers[i])
  }

  // [nInputs] Seller FT payment
  const sellerOutputIndex = outputs.length
  tokenOutputIndexes.push(sellerOutputIndex)
  receiverAddresses.push(spec.sellerAddr)
  receiverAmounts.push(spec.sellerTokenAmount)
  const sellerFtScript = TokenProto.getNewTokenScript(
    spec.tokenScriptTemplate,
    spec.sellerAddr,
    spec.sellerTokenAmount
  )
  pushOut(sellerFtScript, spec.tokenOutputSatoshis)

  // [nInputs+1] Optional fee FT output
  if (hasFee) {
    tokenOutputIndexes.push(outputs.length)
    receiverAddresses.push(effectiveFeeAddr)
    receiverAmounts.push(effectiveFeeAmount)
    const feeFtScript = TokenProto.getNewTokenScript(
      spec.tokenScriptTemplate,
      effectiveFeeAddr,
      effectiveFeeAmount
    )
    pushOut(feeFtScript, spec.tokenOutputSatoshis)
  }

  const mandatoryCount = outputs.length

  // Optional buyer FT change (goes into Mrc721SellForToken.sell restOutputs)
  if (spec.buyerTokenChangeAmount > BigInt(0)) {
    tokenOutputIndexes.push(outputs.length)
    receiverAddresses.push(spec.buyerAddr)
    receiverAmounts.push(spec.buyerTokenChangeAmount)
    const changeFtScript = TokenProto.getNewTokenScript(
      spec.tokenScriptTemplate,
      spec.buyerAddr,
      spec.buyerTokenChangeAmount
    )
    pushOut(changeFtScript, spec.tokenOutputSatoshis)
  }

  if (outputs.length > 8) {
    throw new Error(`SettleTx output count ${outputs.length} exceeds TokenUnlockContractCheck_4to8 MAX_OUTPUT=8`)
  }

  const allOutputsBuf = Buffer.concat(rawBuffers)
  const expectedHashOutputs = mvc.crypto.Hash.sha256sha256(allOutputsBuf)
  const restAfterNftDelivery = Buffer.concat(rawBuffers.slice(1))
  const restAfterSellerAndFee = Buffer.concat(rawBuffers.slice(mandatoryCount))
  const recommendedUnlockCheckIndex: 0 | 1 = outputs.length <= 5 ? 0 : 1

  return {
    outputs,
    nInputs,
    sellerOutputIndex,
    paddingOutputs: pad.paddingOutputsBuf,
    tokenOutputIndexes,
    receiverAddresses,
    receiverAmounts,
    expectedHashOutputs,
    restAfterNftDelivery,
    restAfterSellerAndFee,
    effectiveFeeAddr,
    recommendedUnlockCheckIndex,
  }
}

export function createTokenBuyForMrc721Instance(
  TokenBuyForMrc721Class: any,
  params: {
    buyerAddr: Buffer
    sellerAddr: Buffer
    feeAddr: Buffer
    feeTokenAmount?: bigint // if explicitly 0n, normalizes feeAddr to NULL_ADDRESS (Audit H-2)
    tokenCodeHash: Buffer
    tokenID: Buffer
    listingTxid: string // display hex txid (big-endian)
    listingVout: number
    itemSats: number
    expectedHashOutputs: Buffer
    unlockCheckCodeHashes: Buffer[]
    salt: Buffer
    attachProtoTail?: boolean
  }
) {
  const effectiveFeeAddr =
    params.feeTokenAmount !== undefined && params.feeTokenAmount === BigInt(0)
      ? Mrc721SellFtProto.NULL_ADDRESS
      : params.feeAddr
  const listingTxidWire = Common.getTxIdBuf(params.listingTxid)
  const listingOutpoint = Buffer.concat([listingTxidWire, Common.getUInt32Buf(params.listingVout)])
  const inst = new TokenBuyForMrc721Class(
    new Ripemd160(params.buyerAddr.toString('hex')),
    new Bytes(listingOutpoint.toString('hex')),
    new Bytes(params.tokenID.toString('hex')),
    new Bytes(params.tokenCodeHash.toString('hex')),
    new Ripemd160(params.sellerAddr.toString('hex')),
    new Ripemd160(effectiveFeeAddr.toString('hex')),
    BigInt(params.itemSats),
    new Sha256(params.expectedHashOutputs.toString('hex')),
    params.unlockCheckCodeHashes.map((h) => new Bytes(h.toString('hex'))),
    new Bytes(params.salt.toString('hex'))
  )
  if (params.attachProtoTail !== false) {
    const tail = TokenBuyMrc721Proto.buildTokenBuyMrc721DataPart({
      salt: params.salt,
      buyerAddr: params.buyerAddr,
      sellerAddr: params.sellerAddr,
      feeAddr: effectiveFeeAddr,
      tokenCodeHash: params.tokenCodeHash,
      tokenID: params.tokenID,
      listingTxid: listingTxidWire,
      listingVout: params.listingVout,
      itemSats: BigInt(params.itemSats),
      expectedHashOutputs: params.expectedHashOutputs,
    })
    inst.setDataPart(tail.toString('hex'))
  }
  const scriptBuf: Buffer = inst.lockingScript.toBuffer()
  const depositTokenAddress = mvc.crypto.Hash.sha256ripemd160(scriptBuf)
  return {
    instance: inst,
    lockingScript: inst.lockingScript,
    lockingScriptHex: scriptBuf.toString('hex'),
    depositTokenAddress,
    depositTokenAddressHex: depositTokenAddress.toString('hex'),
    effectiveFeeAddr,
  }
}

/**
 * Reconstruct an Mrc721SellForSpace or Mrc721SellForToken contract instance from an on-chain
 * locking script hex returned by metaso-p2p (GET /api/mrc721/contract/listings).
 * Dispatches cleanly by trailing 5-byte DATA_TAIL without masking parser errors (Audit M-3).
 */
export function instantiateListingFromHex(
  lockingScriptHex: string,
  classes: { Mrc721SellForSpace: any; Mrc721SellForToken: any }
) {
  const buf = Buffer.from(lockingScriptHex, 'hex')
  if (buf.length < 5) {
    throw new Error('lockingScriptHex too short to identify MRC-721 contract protocol tail')
  }
  const tail = buf.subarray(buf.length - 5)
  if (tail.equals(Mrc721SellSpaceProto.DATA_TAIL)) {
    const parsed = Mrc721SellSpaceProto.verifyMrc721SellSpaceScript(buf)
    const inst = new classes.Mrc721SellForSpace()
    inst.setDataPart(Mrc721SellSpaceProto.buildMrc721SellSpaceDataPart(parsed).toString('hex'))
    return { kind: 'space' as const, instance: inst, data: parsed }
  }
  if (tail.equals(Mrc721SellFtProto.DATA_TAIL)) {
    const parsed = Mrc721SellFtProto.verifyMrc721SellFtScript(buf)
    const inst = new classes.Mrc721SellForToken()
    inst.setDataPart(Mrc721SellFtProto.buildMrc721SellFtDataPart(parsed).toString('hex'))
    return { kind: 'token' as const, instance: inst, data: parsed }
  }
  throw new Error(`unrecognized MRC-721 contract DATA_TAIL: ${tail.toString('hex')}`)
}

// ============================================================================
// Metalet Signing Adapters (Gap 3)
// ============================================================================

export interface ExternalSigParams {
  pubKeyHex: string // 33-byte compressed pubkey hex
  sigHex: string    // DER signature + sighash flag byte (0x41) hex
}

/**
 * Exact return shape of `window.metaidwallet.signTransaction(...)` in Metalet Extension
 * (verified against metalet-extension-next/src/lib/crypto.ts).
 * Note: `signature.sig` ALREADY includes the trailing sighash flag byte (`41` for SIGHASH_ALL|FORKID).
 */
export interface MetaletSignTransactionResult {
  signature: {
    publicKey: string
    sig: string
    r?: string
    s?: string
    sigtype?: number
    txid?: string
  }
}

export function buildMetaletSignInputRequest(
  tx: mvc.Transaction,
  inputIndex: number,
  sigtype: number = SIG_HASH_ALL
) {
  const input = tx.inputs[inputIndex]
  if (!input || !input.output) {
    throw new Error(`buildMetaletSignInputRequest: missing output info on input ${inputIndex}`)
  }
  return {
    transaction: {
      txHex: tx.serialize(true),
      scriptHex: input.output.script.toBuffer().toString('hex'),
      inputIndex,
      satoshis: input.output.satoshis,
      sigtype,
    },
  }
}

/**
 * Convert a Metalet `signTransaction()` response into `ExternalSigParams` for contract cancel/refund calls.
 * Does NOT append an extra sighash byte because Metalet's `signature.sig` already ends with `sigtype` (e.g. `41`).
 */
export function metaletResultToExternalSig(res: MetaletSignTransactionResult): ExternalSigParams {
  const sigObj = res && res.signature
  if (!sigObj || !sigObj.publicKey || !sigObj.sig) {
    throw new Error('metaletResultToExternalSig: missing signature.publicKey or signature.sig')
  }
  const sigHex = sigObj.sig.toLowerCase()
  if (!sigHex.endsWith('41')) {
    throw new Error(`metaletResultToExternalSig: expected SIGHASH_ALL|FORKID (0x41) suffix, got ...${sigHex.slice(-4)}`)
  }
  return {
    pubKeyHex: sigObj.publicKey,
    sigHex: sigObj.sig,
  }
}

function resolvePubKeyAndSig(
  tx: mvc.Transaction,
  lockingScript: mvc.Script,
  sats: number,
  inputIndex: number,
  privKey?: mvc.PrivateKey,
  external?: ExternalSigParams
): { pubKey: PubKey; sig: Sig } {
  if (external) {
    return {
      pubKey: new PubKey(external.pubKeyHex),
      sig: new Sig(external.sigHex),
    }
  }
  if (!privKey) {
    throw new Error('either privKey or { pubKeyHex, sigHex } must be provided')
  }
  return {
    pubKey: new PubKey(toHex(privKey.publicKey)),
    sig: new Sig(toHex(signTx(tx, privKey, lockingScript, sats, inputIndex, Common.SIG_HASH_ALL))),
  }
}

function extractUnlockingScript(call: any): mvc.Script {
  if (call && typeof call.toScript === 'function') {
    return call.toScript()
  }
  return call.unlockingScript
}

// ============================================================================
// Core MRC-721 Contract Call Builders
// ============================================================================

export function buildMrc721SellSpaceSellCall(
  contract: any,
  tx: mvc.Transaction,
  inputIndex: number,
  params: {
    prevouts?: Buffer
    buyerAddr: Buffer
    paddingOutputs: Buffer
    restOutputs?: Buffer
  }
) {
  const sats = (<mvc.Transaction.Output>tx.inputs[inputIndex].output).satoshis
  const preimage = getPreimage(tx, contract.lockingScript, sats, inputIndex, Common.SIG_HASH_ALL)
  const prevouts = params.prevouts || getPrevoutsBuf(tx)
  return contract.sell(
    new SigHashPreimage(toHex(preimage)),
    new Bytes(prevouts.toString('hex')),
    new Ripemd160(params.buyerAddr.toString('hex')),
    new Bytes(params.paddingOutputs.toString('hex')),
    new Bytes((params.restOutputs || Buffer.alloc(0)).toString('hex'))
  )
}

export function buildMrc721SellSpaceCancelCall(
  contract: any,
  tx: mvc.Transaction,
  inputIndex: number,
  params: {
    prevouts?: Buffer
    restOutputs?: Buffer
    sellerPrivKey?: mvc.PrivateKey
    externalSig?: ExternalSigParams
  }
) {
  const sats = (<mvc.Transaction.Output>tx.inputs[inputIndex].output).satoshis
  const preimage = getPreimage(tx, contract.lockingScript, sats, inputIndex, Common.SIG_HASH_ALL)
  const prevouts = params.prevouts || getPrevoutsBuf(tx)
  const { pubKey, sig } = resolvePubKeyAndSig(
    tx,
    contract.lockingScript,
    sats,
    inputIndex,
    params.sellerPrivKey,
    params.externalSig
  )
  const restOutputs = params.restOutputs !== undefined ? params.restOutputs : serializeOutputs(tx, 1)
  return contract.cancel(
    new SigHashPreimage(toHex(preimage)),
    new Bytes(prevouts.toString('hex')),
    new Bytes(restOutputs.toString('hex')),
    pubKey,
    sig
  )
}

export function buildMrc721SellFtSellCall(
  contract: any,
  tx: mvc.Transaction,
  inputIndex: number,
  params: {
    prevouts?: Buffer
    tokenInputIndex: number
    tokenTx: mvc.Transaction
    tokenVout: number
    buyerAddr: Buffer
    tokenOutputSatoshis?: number
    paddingOutputs: Buffer
    restOutputs?: Buffer
  }
) {
  const sats = (<mvc.Transaction.Output>tx.inputs[inputIndex].output).satoshis
  const preimage = getPreimage(tx, contract.lockingScript, sats, inputIndex, Common.SIG_HASH_ALL)
  const prevouts = params.prevouts || getPrevoutsBuf(tx)
  const tokenScriptBuf = params.tokenTx.outputs[params.tokenVout].script.toBuffer()
  const tokenProof = Common.getTxOutputProof(params.tokenTx, params.tokenVout)

  return contract.sell(
    new SigHashPreimage(toHex(preimage)),
    new Bytes(prevouts.toString('hex')),
    params.tokenInputIndex,
    new Bytes(tokenScriptBuf.toString('hex')),
    tokenProof.txHeader,
    tokenProof.hashProof,
    tokenProof.satoshiBytes,
    new Ripemd160(params.buyerAddr.toString('hex')),
    params.tokenOutputSatoshis ?? DUST_LIMIT,
    new Bytes(params.paddingOutputs.toString('hex')),
    new Bytes((params.restOutputs || Buffer.alloc(0)).toString('hex'))
  )
}

export function buildMrc721SellFtCancelCall(
  contract: any,
  tx: mvc.Transaction,
  inputIndex: number,
  params: {
    prevouts?: Buffer
    restOutputs?: Buffer
    sellerPrivKey?: mvc.PrivateKey
    externalSig?: ExternalSigParams
  }
) {
  const sats = (<mvc.Transaction.Output>tx.inputs[inputIndex].output).satoshis
  const preimage = getPreimage(tx, contract.lockingScript, sats, inputIndex, Common.SIG_HASH_ALL)
  const prevouts = params.prevouts || getPrevoutsBuf(tx)
  const { pubKey, sig } = resolvePubKeyAndSig(
    tx,
    contract.lockingScript,
    sats,
    inputIndex,
    params.sellerPrivKey,
    params.externalSig
  )
  const restOutputs = params.restOutputs !== undefined ? params.restOutputs : serializeOutputs(tx, 1)
  return contract.cancel(
    new SigHashPreimage(toHex(preimage)),
    new Bytes(prevouts.toString('hex')),
    new Bytes(restOutputs.toString('hex')),
    pubKey,
    sig
  )
}

export function buildTokenBuyForMrc721SettleCall(
  contract: any,
  tx: mvc.Transaction,
  inputIndex: number,
  params: {
    prevouts?: Buffer
    tokenTx: mvc.Transaction
    tokenVout: number
    unlockCheckHashIndex: number
    checkTx: mvc.Transaction
    checkVout: number
    restOutputs?: Buffer
  }
) {
  const sats = (<mvc.Transaction.Output>tx.inputs[inputIndex].output).satoshis
  const preimage = getPreimage(tx, contract.lockingScript, sats, inputIndex, Common.SIG_HASH_ALL)
  const prevouts = params.prevouts || getPrevoutsBuf(tx)

  const tokenScriptBuf = params.tokenTx.outputs[params.tokenVout].script.toBuffer()
  const tokenProof = Common.getTxOutputProof(params.tokenTx, params.tokenVout)

  const checkScriptBuf = params.checkTx.outputs[params.checkVout].script.toBuffer()
  const checkProof = Common.getTxOutputProof(params.checkTx, params.checkVout)

  return contract.settle(
    new SigHashPreimage(toHex(preimage)),
    new Bytes(prevouts.toString('hex')),
    new Bytes(tokenScriptBuf.toString('hex')),
    tokenProof.txHeader,
    tokenProof.hashProof,
    tokenProof.satoshiBytes,
    params.unlockCheckHashIndex,
    new Bytes(checkScriptBuf.toString('hex')),
    checkProof.txHeader,
    checkProof.hashProof,
    checkProof.satoshiBytes,
    new Bytes((params.restOutputs !== undefined ? params.restOutputs : serializeOutputs(tx, 1)).toString('hex'))
  )
}

export function buildTokenBuyForMrc721RefundCall(
  contract: any,
  tx: mvc.Transaction,
  inputIndex: number,
  params: {
    buyerPrivKey?: mvc.PrivateKey
    externalSig?: ExternalSigParams
  }
) {
  const sats = (<mvc.Transaction.Output>tx.inputs[inputIndex].output).satoshis
  const preimage = getPreimage(tx, contract.lockingScript, sats, inputIndex, Common.SIG_HASH_ALL)
  const { pubKey, sig } = resolvePubKeyAndSig(
    tx,
    contract.lockingScript,
    sats,
    inputIndex,
    params.buyerPrivKey,
    params.externalSig
  )
  return contract.refund(new SigHashPreimage(toHex(preimage)), pubKey, sig)
}

// ============================================================================
// Gap 2: Full MetaContract FT Wiring (TokenUnlockContractCheck + Token OP=2 +
//        PrepTx / SettleTx / RefundTx Builders)
// ============================================================================

/**
 * Build the exact OP_RETURN dataPart for mainnet TokenUnlockContractCheck_2to5 (1849eb9a...)
 * and TokenUnlockContractCheck_4to8 (3922016c...).
 *
 * IMPORTANT: Always set this via `checkContract.setDataPart(buf.toString('hex'))` instead of
 * `meta-contract`'s `TokenUnlockContractCheck.setFormatedDataPart(...)`!
 * Upstream `meta-contract`'s `tokenUnlockContractCheck.proto.js` omits `receiverTokenAmountArray`,
 * which causes `SCRIPT_ERR_INVALID_SPLIT_RANGE` whenever `nReceivers > 0`.
 */
export function buildTokenUnlockCheckDataPart(params: {
  inputTokenIndexArray: number[]
  receiverAmounts: bigint[]
  receiverAddresses: Buffer[]
  tokenCodeHash: Buffer
  tokenID: Buffer
}): Buffer {
  if (params.receiverAmounts.length !== params.receiverAddresses.length) {
    throw new Error('buildTokenUnlockCheckDataPart: receiverAmounts and receiverAddresses length mismatch')
  }
  if (params.tokenCodeHash.length !== 20 || params.tokenID.length !== 20) {
    throw new Error('buildTokenUnlockCheckDataPart: tokenCodeHash and tokenID must be 20 bytes')
  }
  for (const addr of params.receiverAddresses) {
    if (addr.length !== 20) {
      throw new Error('buildTokenUnlockCheckDataPart: each receiverAddress must be 20 bytes')
    }
  }
  return Common.buildScriptData(
    Buffer.concat([
      Buffer.concat(params.inputTokenIndexArray.map((idx) => Common.getUInt32Buf(idx))),
      Common.getUInt32Buf(params.inputTokenIndexArray.length),
      Buffer.concat(params.receiverAmounts.map((amt) => Common.getUInt64Buf(amt))),
      Buffer.concat(params.receiverAddresses),
      Common.getUInt32Buf(params.receiverAmounts.length),
      params.tokenCodeHash,
      params.tokenID,
    ])
  )
}

/**
 * Encode all non-token outputs in `tx` as `u32le(rawOutput.length) || rawOutput` for
 * TokenUnlockContractCheck.unlock(..., otherOutputArray).
 */
export function encodeUnlockCheckOtherOutputs(
  tx: mvc.Transaction,
  tokenOutputIndexes: number[]
): Buffer {
  const tokenIdxSet = new Set(tokenOutputIndexes)
  const parts: Buffer[] = []
  for (let i = 0; i < tx.outputs.length; i++) {
    if (tokenIdxSet.has(i)) continue
    const out = tx.outputs[i]
    const rawOut = Common.buildOutput(out.script.toBuffer(), out.satoshis)
    parts.push(Common.getUInt32Buf(rawOut.length), rawOut)
  }
  return Buffer.concat(parts)
}

/**
 * Build the unlocking call for TokenUnlockContractCheck (2to5 or 4to8).
 * Works seamlessly with BOTH:
 *   - `meta-contract` `TokenUnlockContractCheckFactory.createContract(...)` (with OP_CODESEPARATOR & object-arg unlock)
 *   - raw sCrypt `TokenUnlockContractCheck` contracts (positional unlock)
 */
export function buildTokenUnlockCheckCall(
  checkContract: any,
  tx: mvc.Transaction,
  checkInputIndex: number,
  params: {
    prevouts?: Buffer
    tokenTx: mvc.Transaction
    tokenVout: number
    tokenOutputIndexes: number[]
    tokenOutputSatoshis?: number
  }
) {
  const input = tx.inputs[checkInputIndex]
  const sats = (<mvc.Transaction.Output>input.output).satoshis
  const lockingScript: mvc.Script = checkContract.lockingScript || input.output.script
  const preimage = Common.getPreimageAutoOcs(tx, lockingScript, sats, checkInputIndex, Common.SIG_HASH_ALL)
  const prevouts = params.prevouts || getPrevoutsBuf(tx)

  const tokenScriptBuf = params.tokenTx.outputs[params.tokenVout].script.toBuffer()
  const tokenProof = Common.getTxOutputProof(params.tokenTx, params.tokenVout)
  // NOTE: sCrypt Bytes.toHex() includes the script push-length prefix! Always read .value for raw hex.
  const tokenHeaderBuf = Buffer.from(String(tokenProof.txHeader.value), 'hex')
  const tokenHashProofBuf = Buffer.from(String(tokenProof.hashProof.value), 'hex')
  const tokenSatoshiBuf = Buffer.from(String(tokenProof.satoshiBytes.value), 'hex')

  const tokenAddressBuf = TokenProto.getTokenAddress(tokenScriptBuf)
  const tokenAmount = TokenProto.getTokenAmount(tokenScriptBuf)
  const tokenOutputIndexBuf = Buffer.concat(params.tokenOutputIndexes.map((i) => Common.getUInt32Buf(i)))
  const otherOutputBuf = encodeUnlockCheckOtherOutputs(tx, params.tokenOutputIndexes)

  const args = {
    txPreimage: new SigHashPreimage(toHex(preimage)),
    prevouts: new Bytes(prevouts.toString('hex')),
    tokenScript: new Bytes(tokenScriptBuf.toString('hex')),
    tokenTxHeaderArray: new Bytes(tokenHeaderBuf.toString('hex')),
    tokenTxHashProofArray: new Bytes(
      Buffer.concat([Common.getUInt32Buf(tokenHashProofBuf.length), tokenHashProofBuf]).toString('hex')
    ),
    tokenSatoshiBytesArray: new Bytes(tokenSatoshiBuf.toString('hex')),
    inputTokenAddressArray: new Bytes(tokenAddressBuf.toString('hex')),
    inputTokenAmountArray: new Bytes(Common.getUInt64Buf(tokenAmount).toString('hex')),
    nOutputs: tx.outputs.length,
    tokenOutputIndexArray: new Bytes(tokenOutputIndexBuf.toString('hex')),
    tokenOutputSatoshis: params.tokenOutputSatoshis ?? DUST_LIMIT,
    otherOutputArray: new Bytes(otherOutputBuf.toString('hex')),
  }

  const isMetaContractAdapter =
    typeof checkContract.getFormatedDataPart === 'function' || !!checkContract._contract
  if (isMetaContractAdapter) {
    return checkContract.unlock(args)
  }
  return checkContract.unlock(
    args.txPreimage,
    args.prevouts,
    args.tokenScript,
    args.tokenTxHeaderArray,
    args.tokenTxHashProofArray,
    args.tokenSatoshiBytesArray,
    args.inputTokenAddressArray,
    args.inputTokenAmountArray,
    args.nOutputs,
    args.tokenOutputIndexArray,
    args.tokenOutputSatoshis,
    args.otherOutputArray
  )
}

/**
 * Locate the exact input index inside `tokenTx` (e.g. DepositTx) that spends `prevTokenTx`
 * for MetaContract Token backtrace lineage proof (`prevTokenInputIndex`, `prevTokenVout`).
 */
export function findPrevTokenInputInTx(
  tokenTx: mvc.Transaction,
  prevTokenTx: mvc.Transaction
): {
  tokenTxInputIndex: number
  prevTokenVout: number
  prevTokenAddress: Buffer
  prevTokenAmount: bigint
} {
  const targetTxid = prevTokenTx.id
  for (let i = 0; i < tokenTx.inputs.length; i++) {
    const inp = tokenTx.inputs[i]
    const prevIdHex = Buffer.isBuffer(inp.prevTxId)
      ? inp.prevTxId.toString('hex')
      : String(inp.prevTxId)
    const prevIdRevHex = Buffer.isBuffer(inp.prevTxId)
      ? Buffer.from(inp.prevTxId).reverse().toString('hex')
      : ''
    if (prevIdHex === targetTxid || prevIdRevHex === targetTxid) {
      const prevVout = inp.outputIndex
      const prevScriptBuf = prevTokenTx.outputs[prevVout].script.toBuffer()
      return {
        tokenTxInputIndex: i,
        prevTokenVout: prevVout,
        prevTokenAddress: TokenProto.getTokenAddress(prevScriptBuf),
        prevTokenAmount: TokenProto.getTokenAmount(prevScriptBuf),
      }
    }
  }
  throw new Error(
    `findPrevTokenInputInTx: no input in tokenTx ${tokenTx.id} references direct parent prevTokenTx ${targetTxid}`
  )
}

/**
 * Build the MetaContract Token.unlock(..., OP_UNLOCK_FROM_CONTRACT) call for unlocking an FT UTXO
 * controlled by TokenBuyForMrc721 (used in both SettleTx and RefundTx).
 *
 * Works seamlessly with BOTH:
 *   - `meta-contract` `TokenFactory.createContract(...)` (object-arg `.unlock({...})`)
 *   - raw sCrypt `Token` contracts (positional `.unlock(...)`)
 *
 * Note: For OP_UNLOCK_FROM_CONTRACT, `tokenInputIndexInCheck` is the index inside
 * TokenUnlockContractCheck's `inputTokenIndexArray` (always `0` when unlocking a single FT UTXO),
 * NOT the transaction input index!
 */
export function buildTokenUnlockFromContractCall(
  tokenContract: any,
  tx: mvc.Transaction,
  tokenInputIndex: number,
  params: {
    prevouts?: Buffer
    tokenInputIndexInCheck?: number // defaults to 0 (first entry in inputTokenIndexArray)
    amountCheckHashIndex: number    // 0 = 2to5, 1 = 4to8
    amountCheckInputIndex: number
    amountCheckTx: mvc.Transaction
    amountCheckVout: number
    tokenTx: mvc.Transaction
    tokenTxInputIndexForProof?: number // auto-detected via findPrevTokenInputInTx if omitted
    prevTokenTx: mvc.Transaction
    prevTokenVoutInPrevTx?: number
    prevTokenAddress?: Buffer
    prevTokenAmount?: bigint
    contractInputIndex: number
    contractTx: mvc.Transaction
    contractVout: number
    txUtilDesc?: any                // optional txUtil_desc.json (builds TxInputProof/TxOutputProof automatically)
    txInputProofClass?: any
    txOutputProofClass?: any
  }
) {
  let TxInputProofClass = params.txInputProofClass
  let TxOutputProofClass = params.txOutputProofClass
  if ((!TxInputProofClass || !TxOutputProofClass) && params.txUtilDesc) {
    const types = buildTypeClasses(params.txUtilDesc) as any
    TxInputProofClass = TxInputProofClass || types.TxInputProof
    TxOutputProofClass = TxOutputProofClass || types.TxOutputProof
  }
  if (!TxInputProofClass || !TxOutputProofClass) {
    throw new Error(
      'buildTokenUnlockFromContractCall: pass txUtilDesc (e.g. meta-contract txUtil_desc.json) or { txInputProofClass, txOutputProofClass }'
    )
  }

  let tokenTxInputIndex = params.tokenTxInputIndexForProof
  let prevTokenVout = params.prevTokenVoutInPrevTx
  let prevTokenAddress = params.prevTokenAddress
  let prevTokenAmount = params.prevTokenAmount

  if (
    tokenTxInputIndex === undefined ||
    prevTokenVout === undefined ||
    !prevTokenAddress ||
    prevTokenAmount === undefined
  ) {
    const lineage = findPrevTokenInputInTx(params.tokenTx, params.prevTokenTx)
    tokenTxInputIndex = tokenTxInputIndex ?? lineage.tokenTxInputIndex
    prevTokenVout = prevTokenVout ?? lineage.prevTokenVout
    prevTokenAddress = prevTokenAddress || lineage.prevTokenAddress
    prevTokenAmount = prevTokenAmount ?? lineage.prevTokenAmount
  }

  const input = tx.inputs[tokenInputIndex]
  const sats = (<mvc.Transaction.Output>input.output).satoshis
  const lockingScript: mvc.Script = tokenContract.lockingScript || input.output.script
  const preimage = Common.getPreimageAutoOcs(tx, lockingScript, sats, tokenInputIndex, Common.SIG_HASH_ALL)
  const prevouts = params.prevouts || getPrevoutsBuf(tx)

  const [inProofRaw, tokenTxHeader] = Common.getTxInputProof(params.tokenTx, tokenTxInputIndex)
  const tokenTxInputProof = new TxInputProofClass(inProofRaw)
  const prevTokenTxOutputProof = new TxOutputProofClass(
    Common.getTxOutputProof(params.prevTokenTx, prevTokenVout)
  )
  const amountCheckTxOutputProofInfo = new TxOutputProofClass(
    Common.getTxOutputProof(params.amountCheckTx, params.amountCheckVout)
  )
  const contractTxOutputProof = new TxOutputProofClass(
    Common.getTxOutputProof(params.contractTx, params.contractVout)
  )
  const amountCheckScriptBuf = params.amountCheckTx.outputs[params.amountCheckVout].script.toBuffer()
  const contractScriptBuf = params.contractTx.outputs[params.contractVout].script.toBuffer()
  const contractScriptBytes = new Bytes(contractScriptBuf.toString('hex'))

  const tokenInputIdxInCheck = params.tokenInputIndexInCheck ?? 0
  const placeholderPubKey = new PubKey('00')
  const placeholderSig = new Sig('00')

  const isMetaContractAdapter =
    typeof tokenContract.getFormatedDataPart === 'function' || !!tokenContract._contract
  if (isMetaContractAdapter) {
    return tokenContract.unlock({
      txPreimage: new SigHashPreimage(toHex(preimage)),
      prevouts: new Bytes(prevouts.toString('hex')),
      tokenInputIndex: tokenInputIdxInCheck,
      amountCheckHashIndex: params.amountCheckHashIndex,
      amountCheckInputIndex: params.amountCheckInputIndex,
      amountCheckTxOutputProofInfo,
      amountCheckScript: new Bytes(amountCheckScriptBuf.toString('hex')),
      prevTokenInputIndex: tokenTxInputIndex,
      prevTokenAddress: new Bytes(prevTokenAddress.toString('hex')),
      prevTokenAmount,
      tokenTxHeader,
      tokenTxInputProof,
      prevTokenTxOutputProof,
      senderPubKey: placeholderPubKey,
      senderSig: placeholderSig,
      contractInputIndex: params.contractInputIndex,
      contractTxOutputProof,
      contractScript: contractScriptBytes,
      operation: TokenProto.OP_UNLOCK_FROM_CONTRACT,
    })
  }

  if (tokenContract.version === 3) {
    return tokenContract.unlock(
      new SigHashPreimage(toHex(preimage)),
      new Bytes(prevouts.toString('hex')),
      tokenInputIdxInCheck,
      params.amountCheckHashIndex,
      params.amountCheckInputIndex,
      amountCheckTxOutputProofInfo,
      new Bytes(amountCheckScriptBuf.toString('hex')),
      tokenTxInputIndex,
      new Bytes(prevTokenAddress.toString('hex')),
      prevTokenAmount,
      tokenTxHeader,
      tokenTxInputProof,
      prevTokenTxOutputProof,
      placeholderPubKey,
      placeholderSig,
      params.contractInputIndex,
      contractTxOutputProof,
      contractScriptBytes,
      TokenProto.OP_UNLOCK_FROM_CONTRACT
    )
  }

  return tokenContract.unlock(
    new SigHashPreimage(toHex(preimage)),
    new Bytes(prevouts.toString('hex')),
    tokenInputIdxInCheck,
    params.amountCheckHashIndex,
    params.amountCheckInputIndex,
    amountCheckTxOutputProofInfo,
    new Bytes(amountCheckScriptBuf.toString('hex')),
    tokenTxInputIndex,
    new Bytes(prevTokenAddress.toString('hex')),
    prevTokenAmount,
    tokenTxHeader,
    tokenTxInputProof,
    prevTokenTxOutputProof,
    placeholderPubKey,
    placeholderSig,
    params.contractInputIndex,
    contractTxOutputProof,
    TokenProto.OP_UNLOCK_FROM_CONTRACT
  )
}

export interface SpaceFundingUtxo {
  txId: string
  outputIndex: number
  satoshis: number
  lockingScriptHex?: string // defaults to P2PKH(changeAddr)
}

/**
 * Build PrepTx (tx.version = 10) for an MRC-721 FT atomic swap:
 *   outputs[0] = TokenBuyForMrc721 (funded with `escrowSats` — set to `estimateFtSettleFeeSats(...)`
 *                for 4-input 0-sig self-funded SettleTx, or `DUST_LIMIT` for 5-input SettleTx)
 *   outputs[1] = TokenUnlockContractCheck (2to5 or 4to8 matching `settlePlan.recommendedUnlockCheckIndex`)
 *   outputs[2] = optional buyer SPACE change (P2PKH)
 *
 * Pass `buyerPrivKey` to sign immediately (IDBots / backend), or omit `buyerPrivKey` to get an
 * unsigned draft ready for `window.metaidwallet.signTransaction()` + `attachMetaletP2PKHSig()` (metaid.market).
 */
export function buildFtPrepTx(params: {
  buyEscrowLockingScript: mvc.Script
  unlockCheckContract: any // empty TokenUnlockContractCheck instance (2to5 or 4to8)
  settlePlan: ReturnType<typeof buildFtSettleOutputs>
  tokenCodeHash: Buffer
  tokenID: Buffer
  fundingUtxos: SpaceFundingUtxo[]
  buyerChangeAddr: Buffer // 20-byte hash160
  escrowSats: number      // satoshis placed in outputs[0] (TokenBuyForMrc721)
  unlockCheckSats?: number
  feerateSatsPerByte?: number
  buyerPrivKey?: mvc.PrivateKey
}) {
  if (params.fundingUtxos.length === 0) {
    throw new Error('buildFtPrepTx: at least one SPACE funding UTXO is required')
  }
  const checkSats = params.unlockCheckSats ?? DUST_LIMIT
  if (params.escrowSats < DUST_LIMIT || checkSats < DUST_LIMIT) {
    throw new Error(`buildFtPrepTx: escrowSats and unlockCheckSats must be >= ${DUST_LIMIT}`)
  }

  // Populate TokenUnlockContractCheck dataPart with inputTokenIndex = [2] (SettleTx inputs[2])
  const checkDataPart = buildTokenUnlockCheckDataPart({
    inputTokenIndexArray: [2],
    receiverAmounts: params.settlePlan.receiverAmounts,
    receiverAddresses: params.settlePlan.receiverAddresses,
    tokenCodeHash: params.tokenCodeHash,
    tokenID: params.tokenID,
  })
  params.unlockCheckContract.setDataPart(checkDataPart.toString('hex'))

  const buyerP2pkhScript = mvc.Script.buildPublicKeyHashOut(
    mvc.Address.fromPublicKeyHash(params.buyerChangeAddr)
  )

  const tx = new mvc.Transaction()
  tx.version = TX_VERSION
  let totalIn = 0
  for (const u of params.fundingUtxos) {
    const lockScript = u.lockingScriptHex
      ? mvc.Script.fromHex(u.lockingScriptHex)
      : buyerP2pkhScript
    Common.addTxInput(tx, u.txId, u.outputIndex, lockScript, u.satoshis, true)
    totalIn += u.satoshis
  }

  Common.addTxOutput(tx, params.buyEscrowLockingScript, params.escrowSats)
  Common.addTxOutput(tx, params.unlockCheckContract.lockingScript, checkSats)

  const feerate = params.feerateSatsPerByte ?? 1
  const prelimFee = Math.ceil((Common.estimateTxSizeNormalized(tx) + 34) * feerate)
  const changeSats = totalIn - params.escrowSats - checkSats - prelimFee
  if (changeSats < 0) {
    throw new Error(
      `buildFtPrepTx: insufficient SPACE funding (totalIn=${totalIn}, needed=${params.escrowSats + checkSats + prelimFee})`
    )
  }
  if (changeSats >= DUST_LIMIT) {
    Common.addTxOutput(tx, buyerP2pkhScript, changeSats)
  }

  if (params.buyerPrivKey) {
    for (let i = 0; i < params.fundingUtxos.length; i++) {
      Common.signP2PKHInput(tx, params.buyerPrivKey, i)
    }
  }

  const sizeBytes = Common.estimateTxSizeNormalized(tx)
  const feeSats = totalIn - tx.outputs.reduce((s, o) => s + o.satoshis, 0)
  return {
    tx,
    txHex: tx.serialize(true),
    txid: tx.id,
    sizeBytes,
    feeSats,
    buyEscrowVout: 0,
    unlockCheckVout: 1,
    unlockCheckContract: params.unlockCheckContract,
  }
}

/**
 * Build the COMPLETE 4-input (0-sig self-funded!) or 5-input (1 optional SPACE fee P2PKH)
 * SettleTx (tx.version = 10) for buying an Mrc721SellForToken listing:
 *   inputs[0] = Mrc721SellForToken.sell
 *   inputs[1] = TokenBuyForMrc721.settle
 *   inputs[2] = MetaContract Token.unlock(OP_UNLOCK_FROM_CONTRACT)
 *   inputs[3] = TokenUnlockContractCheck.unlock
 *   inputs[4] = optional SPACE fee P2PKH (only when settlePlan.nInputs === 5)
 *
 * Every contract unlockingScript is wired and attached automatically. In 4-input self-funded mode,
 * ZERO wallet signatures are needed — anyone (buyer or relayer) can broadcast `result.txHex`.
 */
export interface ListingOutpointInfo {
  txId: string
  outputIndex: number
  lockingScriptHex: string
  satoshis: number
}

export function buildFtSettleTx(params: {
  listingContract: any
  listingTx?: mvc.Transaction
  listingVout?: number
  listingOutpointInfo?: ListingOutpointInfo
  buyEscrowContract: any
  prepTx: mvc.Transaction
  buyEscrowVout?: number          // default 0
  unlockCheckContract: any
  unlockCheckVout?: number        // default 1
  unlockCheckHashIndex: 0 | 1     // 0 = 2to5, 1 = 4to8
  tokenContract: any              // Token contract matching DepositTx output lockingScript
  depositTx: mvc.Transaction
  depositTokenVout: number
  prevTokenTx: mvc.Transaction    // direct parent FT tx spent by depositTx
  depositTokenInputIndexForProof?: number
  settlePlan: ReturnType<typeof buildFtSettleOutputs>
  buyerAddr: Buffer
  tokenOutputSatoshis?: number
  txUtilDesc?: any
  txInputProofClass?: any
  txOutputProofClass?: any
  // Optional 5th input (only if settlePlan.nInputs === 5)
  feeFundingUtxo?: SpaceFundingUtxo
  feePrivKey?: mvc.PrivateKey
}) {
  const buyEscrowVout = params.buyEscrowVout ?? 0
  const unlockCheckVout = params.unlockCheckVout ?? 1
  const tokenOutputSatoshis = params.tokenOutputSatoshis ?? DUST_LIMIT

  if (params.settlePlan.nInputs === 5 && !params.feeFundingUtxo) {
    throw new Error('buildFtSettleTx: settlePlan.nInputs is 5, so feeFundingUtxo must be provided')
  }
  if (params.settlePlan.nInputs === 4 && params.feeFundingUtxo) {
    throw new Error('buildFtSettleTx: settlePlan.nInputs is 4, do not pass feeFundingUtxo')
  }

  const tx = new mvc.Transaction()
  tx.version = TX_VERSION

  // inputs[0]: Mrc721SellForToken listing UTXO (supports either full listingTx or 0-conf listingOutpointInfo)
  let listingTxId: string
  let listingVout: number
  let listingScript: mvc.Script
  let listingSatoshis: number
  if (params.listingOutpointInfo) {
    listingTxId = params.listingOutpointInfo.txId
    listingVout = params.listingOutpointInfo.outputIndex
    listingScript = mvc.Script.fromHex(params.listingOutpointInfo.lockingScriptHex)
    listingSatoshis = params.listingOutpointInfo.satoshis
  } else if (params.listingTx && params.listingVout !== undefined) {
    const listingOut = params.listingTx.outputs[params.listingVout]
    listingTxId = params.listingTx.id
    listingVout = params.listingVout
    listingScript = listingOut.script
    listingSatoshis = listingOut.satoshis
  } else {
    throw new Error('buildFtSettleTx: provide either (listingTx + listingVout) or listingOutpointInfo')
  }
  const listingOut = { script: listingScript, satoshis: listingSatoshis }
  Common.addTxInput(tx, listingTxId, listingVout, listingOut.script, listingOut.satoshis, false)

  // inputs[1]: TokenBuyForMrc721 escrow UTXO
  const buyEscrowOut = params.prepTx.outputs[buyEscrowVout]
  Common.addTxInput(tx, params.prepTx.id, buyEscrowVout, buyEscrowOut.script, buyEscrowOut.satoshis, false)

  // inputs[2]: Buyer's deposited FT Token UTXO (locked to hash160(buyEscrowScript))
  const tokenOut = params.depositTx.outputs[params.depositTokenVout]
  Common.addTxInput(tx, params.depositTx.id, params.depositTokenVout, tokenOut.script, tokenOut.satoshis, false)

  // inputs[3]: TokenUnlockContractCheck UTXO
  const checkOut = params.prepTx.outputs[unlockCheckVout]
  Common.addTxInput(tx, params.prepTx.id, unlockCheckVout, checkOut.script, checkOut.satoshis, false)

  // inputs[4]: Optional SPACE fee P2PKH
  if (params.feeFundingUtxo) {
    const u = params.feeFundingUtxo
    const lockScript = u.lockingScriptHex
      ? mvc.Script.fromHex(u.lockingScriptHex)
      : mvc.Script.buildPublicKeyHashOut(mvc.Address.fromPublicKeyHash(params.buyerAddr))
    Common.addTxInput(tx, u.txId, u.outputIndex, lockScript, u.satoshis, true)
  }

  // Outputs sealed by settlePlan.expectedHashOutputs
  for (const o of params.settlePlan.outputs) {
    Common.addTxOutput(tx, o.script, o.satoshis)
  }

  const prevouts = getPrevoutsBuf(tx)

  // Unlock inputs[0]: Mrc721SellForToken.sell
  const listingCall = buildMrc721SellFtSellCall(params.listingContract, tx, 0, {
    prevouts,
    tokenInputIndex: 2,
    tokenTx: params.depositTx,
    tokenVout: params.depositTokenVout,
    buyerAddr: params.buyerAddr,
    tokenOutputSatoshis,
    paddingOutputs: params.settlePlan.paddingOutputs,
    restOutputs: params.settlePlan.restAfterSellerAndFee,
  })
  tx.inputs[0].setScript(extractUnlockingScript(listingCall))

  // Unlock inputs[1]: TokenBuyForMrc721.settle
  const buyEscrowCall = buildTokenBuyForMrc721SettleCall(params.buyEscrowContract, tx, 1, {
    prevouts,
    tokenTx: params.depositTx,
    tokenVout: params.depositTokenVout,
    unlockCheckHashIndex: params.unlockCheckHashIndex,
    checkTx: params.prepTx,
    checkVout: unlockCheckVout,
    restOutputs: params.settlePlan.restAfterNftDelivery,
  })
  tx.inputs[1].setScript(extractUnlockingScript(buyEscrowCall))

  // Unlock inputs[2]: MetaContract Token OP_UNLOCK_FROM_CONTRACT
  const tokenCall = buildTokenUnlockFromContractCall(params.tokenContract, tx, 2, {
    prevouts,
    tokenInputIndexInCheck: 0,
    amountCheckHashIndex: params.unlockCheckHashIndex,
    amountCheckInputIndex: 3,
    amountCheckTx: params.prepTx,
    amountCheckVout: unlockCheckVout,
    tokenTx: params.depositTx,
    tokenTxInputIndexForProof: params.depositTokenInputIndexForProof,
    prevTokenTx: params.prevTokenTx,
    contractInputIndex: 1,
    contractTx: params.prepTx,
    contractVout: buyEscrowVout,
    txUtilDesc: params.txUtilDesc,
    txInputProofClass: params.txInputProofClass,
    txOutputProofClass: params.txOutputProofClass,
  })
  tx.inputs[2].setScript(extractUnlockingScript(tokenCall))

  // Unlock inputs[3]: TokenUnlockContractCheck.unlock
  const unlockCheckCall = buildTokenUnlockCheckCall(params.unlockCheckContract, tx, 3, {
    prevouts,
    tokenTx: params.depositTx,
    tokenVout: params.depositTokenVout,
    tokenOutputIndexes: params.settlePlan.tokenOutputIndexes,
    tokenOutputSatoshis,
  })
  tx.inputs[3].setScript(extractUnlockingScript(unlockCheckCall))

  // Optional inputs[4]: P2PKH fee signature
  if (params.feeFundingUtxo && params.feePrivKey) {
    Common.signP2PKHInput(tx, params.feePrivKey, 4)
  }

  const totalIn =
    listingOut.satoshis +
    buyEscrowOut.satoshis +
    tokenOut.satoshis +
    checkOut.satoshis +
    (params.feeFundingUtxo ? params.feeFundingUtxo.satoshis : 0)
  const totalOut = tx.outputs.reduce((s, o) => s + o.satoshis, 0)
  const feeSats = totalIn - totalOut
  const sizeBytes = Common.estimateTxSizeNormalized(tx)

  return {
    tx,
    txHex: tx.serialize(true),
    txid: tx.id,
    sizeBytes,
    feeSats,
    calls: {
      listingCall,
      buyEscrowCall,
      tokenCall,
      unlockCheckCall,
    },
    settlePlan: params.settlePlan,
  }
}

/**
 * Build the COMPLETE RefundTx (tx.version = 10) allowing a buyer to reclaim 100% of their
 * deposited FT from TokenBuyForMrc721 (e.g. if the target listing was bought or cancelled first):
 *   inputs[0] = TokenBuyForMrc721.refund (buyerPrivKey or Metalet externalSig)
 *   inputs[1] = MetaContract Token.unlock(OP_UNLOCK_FROM_CONTRACT)
 *   inputs[2] = fresh TokenUnlockContractCheck_2to5 (inputTokenIndexArray=[1], receiver=buyerAddr)
 *   inputs[3] = optional SPACE fee P2PKH (if buyEscrowOut + checkOut don't cover refund miner fee)
 *   outputs[0] = FT(buyerAddr, depositedAmount)
 *   outputs[1] = optional SPACE change to buyerAddr
 */
export function buildFtRefundTx(params: {
  buyEscrowContract: any
  prepTx: mvc.Transaction
  buyEscrowVout?: number          // default 0
  tokenContract: any
  depositTx: mvc.Transaction
  depositTokenVout: number
  prevTokenTx: mvc.Transaction
  depositTokenInputIndexForProof?: number
  refundCheckContract: any        // TokenUnlockContractCheck_2to5 with inputTokenIndex=[1], receiver=buyerAddr
  refundCheckTx: mvc.Transaction
  refundCheckVout: number
  refundCheckHashIndex?: 0 | 1    // default 0 (2to5)
  buyerAddr: Buffer
  tokenOutputSatoshis?: number
  txUtilDesc?: any
  txInputProofClass?: any
  txOutputProofClass?: any
  feeFundingUtxo?: SpaceFundingUtxo
  buyerSpaceChangeSats?: number
  buyerPrivKey?: mvc.PrivateKey
  buyerExternalSig?: ExternalSigParams
}) {
  const buyEscrowVout = params.buyEscrowVout ?? 0
  const tokenOutputSatoshis = params.tokenOutputSatoshis ?? DUST_LIMIT
  const refundCheckHashIndex = params.refundCheckHashIndex ?? 0

  const buyEscrowOut = params.prepTx.outputs[buyEscrowVout]
  const tokenOut = params.depositTx.outputs[params.depositTokenVout]
  const checkOut = params.refundCheckTx.outputs[params.refundCheckVout]

  const tokenScriptBuf = tokenOut.script.toBuffer()
  const depositAmount = TokenProto.getTokenAmount(tokenScriptBuf)
  const refundedFtScript = TokenProto.getNewTokenScript(tokenScriptBuf, params.buyerAddr, depositAmount)
  const buyerP2pkhScript = mvc.Script.buildPublicKeyHashOut(
    mvc.Address.fromPublicKeyHash(params.buyerAddr)
  )

  const tx = new mvc.Transaction()
  tx.version = TX_VERSION

  // inputs[0]: TokenBuyForMrc721
  Common.addTxInput(tx, params.prepTx.id, buyEscrowVout, buyEscrowOut.script, buyEscrowOut.satoshis, false)
  // inputs[1]: Deposited FT Token
  Common.addTxInput(tx, params.depositTx.id, params.depositTokenVout, tokenOut.script, tokenOut.satoshis, false)
  // inputs[2]: Fresh TokenUnlockContractCheck_2to5
  Common.addTxInput(tx, params.refundCheckTx.id, params.refundCheckVout, checkOut.script, checkOut.satoshis, false)
  // inputs[3]: Optional SPACE fee P2PKH
  if (params.feeFundingUtxo) {
    const u = params.feeFundingUtxo
    const lockScript = u.lockingScriptHex
      ? mvc.Script.fromHex(u.lockingScriptHex)
      : buyerP2pkhScript
    Common.addTxInput(tx, u.txId, u.outputIndex, lockScript, u.satoshis, true)
  }

  // outputs[0]: Refunded FT to buyerAddr
  Common.addTxOutput(tx, mvc.Script.fromBuffer(refundedFtScript), tokenOutputSatoshis)
  // outputs[1]: Optional buyer SPACE change
  if ((params.buyerSpaceChangeSats ?? 0) >= DUST_LIMIT) {
    Common.addTxOutput(tx, buyerP2pkhScript, params.buyerSpaceChangeSats!)
  }

  const prevouts = getPrevoutsBuf(tx)

  // Unlock inputs[1]: MetaContract Token OP_UNLOCK_FROM_CONTRACT
  const tokenCall = buildTokenUnlockFromContractCall(params.tokenContract, tx, 1, {
    prevouts,
    tokenInputIndexInCheck: 0,
    amountCheckHashIndex: refundCheckHashIndex,
    amountCheckInputIndex: 2,
    amountCheckTx: params.refundCheckTx,
    amountCheckVout: params.refundCheckVout,
    tokenTx: params.depositTx,
    tokenTxInputIndexForProof: params.depositTokenInputIndexForProof,
    prevTokenTx: params.prevTokenTx,
    contractInputIndex: 0,
    contractTx: params.prepTx,
    contractVout: buyEscrowVout,
    txUtilDesc: params.txUtilDesc,
    txInputProofClass: params.txInputProofClass,
    txOutputProofClass: params.txOutputProofClass,
  })
  tx.inputs[1].setScript(extractUnlockingScript(tokenCall))

  // Unlock inputs[2]: TokenUnlockContractCheck_2to5
  const unlockCheckCall = buildTokenUnlockCheckCall(params.refundCheckContract, tx, 2, {
    prevouts,
    tokenTx: params.depositTx,
    tokenVout: params.depositTokenVout,
    tokenOutputIndexes: [0],
    tokenOutputSatoshis,
  })
  tx.inputs[2].setScript(extractUnlockingScript(unlockCheckCall))

  // Unlock inputs[0]: TokenBuyForMrc721.refund (if buyerPrivKey or externalSig supplied now;
  // otherwise caller signs inputs[0] via Metalet using buildMetaletSignInputRequest(tx, 0) and attaches it).
  let refundCall: any = null
  if (params.buyerPrivKey || params.buyerExternalSig) {
    refundCall = buildTokenBuyForMrc721RefundCall(params.buyEscrowContract, tx, 0, {
      buyerPrivKey: params.buyerPrivKey,
      externalSig: params.buyerExternalSig,
    })
    tx.inputs[0].setScript(extractUnlockingScript(refundCall))
  }

  if (params.feeFundingUtxo && params.buyerPrivKey) {
    Common.signP2PKHInput(tx, params.buyerPrivKey, 3)
  }

  const totalIn =
    buyEscrowOut.satoshis +
    tokenOut.satoshis +
    checkOut.satoshis +
    (params.feeFundingUtxo ? params.feeFundingUtxo.satoshis : 0)
  const totalOut = tx.outputs.reduce((s, o) => s + o.satoshis, 0)
  const feeSats = totalIn - totalOut
  const sizeBytes = Common.estimateTxSizeNormalized(tx)

  return {
    tx,
    txHex: tx.serialize(true),
    txid: tx.id,
    sizeBytes,
    feeSats,
    calls: {
      refundCall,
      tokenCall,
      unlockCheckCall,
    },
  }
}
