/**
 * BTC Transfer Planner & Signer
 *
 * Provides exact Bitcoin transaction virtual-size (vsize) estimation, miner fee
 * calculation, safe maximum-transferable BTC sweep estimation, UTXO selection,
 * and PSBT signing for plain BTC transfers.
 *
 * Key invariants:
 * - Only spends safe plain-BTC UTXOs (caller excludes <1000 sat carriers,
 *   inline inscription/BRC20/Runes UTXOs, and explicit MRC20 outpoints).
 * - Never creates any output below BTC_MIN_SPENDABLE_SATS (1000 sats).
 * - Supports exact 1-output (no-change) sweeps so clicking "Max" transfers the
 *   true theoretical maximum without SDK force-change rejection or stranded dust.
 * - Preserves refusal of 546..999 sat stranded change outputs on non-sweep sends.
 */

import * as bitcoin from 'bitcoinjs-lib';
import Decimal from 'decimal.js';
import type { BtcWallet } from '@metalet/utxo-wallet-service';
import { SignType } from '@metalet/utxo-wallet-service';
import type { BtcUTXO } from '../libs/btcApi';
import {
  BTC_DUST_SATS,
  BTC_MIN_SPENDABLE_SATS,
  isBtcSpendableSats,
} from './btcSpendPolicy';

const SATOSHI_PER_BTC = 100_000_000;
/** Conservative standard output byte size (P2TR / P2WSH = 43 bytes) when recipient is unknown. */
export const BTC_CONSERVATIVE_OUTPUT_BYTES = 43;
/** P2PKH legacy input size ceiling (32 txid + 4 vout + 1 varint + 107 max low-S scriptSig + 4 seq = 148). */
const P2PKH_INPUT_VBYTES = 148;
const P2SH_P2WPKH_INPUT_VBYTES = 91;
const P2WPKH_INPUT_VBYTES = 68;
const P2TR_INPUT_VBYTES = 58;

let eccInitialized = false;

/**
 * Initialize bitcoinjs-lib ECC backend once so Taproot (bc1p...) addresses can
 * be decoded and included as PSBT outputs.
 */
export function ensureBtcEccInitialized(): void {
  if (eccInitialized) return;
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const eccModule = require('@bitcoinerlab/secp256k1');
    const ecc = eccModule?.default ?? eccModule;
    if (ecc && typeof bitcoin.initEccLib === 'function') {
      bitcoin.initEccLib(ecc);
    }
    eccInitialized = true;
  } catch (error) {
    // Do not latch eccInitialized=true if loading failed so a retry can succeed.
    console.warn('[btcTransferPlanner] Failed to initialize ECC library:', error);
  }
}

export function formatSatsToBtc(sats: number): string {
  const safe = Number.isFinite(sats) && sats > 0 ? Math.floor(sats) : 0;
  return new Decimal(safe).div(SATOSHI_PER_BTC).toFixed(8);
}

function varIntByteLength(n: number): number {
  if (n < 0xfd) return 1;
  if (n <= 0xffff) return 3;
  if (n <= 0xffffffff) return 5;
  return 9;
}

/**
 * Estimate virtual bytes (vB) per input for the wallet's input script type.
 * MetaBot BTC wallets use AddressType.SameAsMvc -> P2PKH (148 vB/input).
 */
export function estimateBtcInputVbytes(inputScriptType = 'P2PKH'): number {
  const normalized = String(inputScriptType || 'P2PKH').toUpperCase().replace(/_/g, '-');
  if (normalized === 'P2WPKH') return P2WPKH_INPUT_VBYTES;
  if (normalized === 'P2TR') return P2TR_INPUT_VBYTES;
  if (normalized === 'P2SH-P2WPKH') return P2SH_P2WPKH_INPUT_VBYTES;
  return P2PKH_INPUT_VBYTES;
}

/**
 * Exact serialized output byte size (`8 + varint(scriptLen) + scriptLen`) for a
 * valid Bitcoin address. Throws if the address is invalid for the network.
 */
export function getBtcOutputBytesForAddress(
  address: string,
  network: bitcoin.Network = bitcoin.networks.bitcoin,
): number {
  const trimmed = String(address || '').trim();
  if (!trimmed) {
    throw new Error('Recipient BTC address is required');
  }
  ensureBtcEccInitialized();
  try {
    const script = bitcoin.address.toOutputScript(trimmed, network);
    return 8 + varIntByteLength(script.length) + script.length;
  } catch {
    throw new Error(`Invalid BTC address: ${trimmed}`);
  }
}

/**
 * Best-effort output byte size for optional recipient address (e.g. while typing
 * or before a recipient is entered). Falls back to conservative 43 bytes (P2TR/P2WSH)
 * so any valid standard address pasted later remains coverable.
 */
export function resolveOptionalBtcOutputBytes(
  address?: string,
  network: bitcoin.Network = bitcoin.networks.bitcoin,
): number {
  const trimmed = String(address || '').trim();
  if (!trimmed) {
    return BTC_CONSERVATIVE_OUTPUT_BYTES;
  }
  try {
    return getBtcOutputBytesForAddress(trimmed, network);
  } catch {
    return BTC_CONSERVATIVE_OUTPUT_BYTES;
  }
}

/**
 * Estimate transaction virtual size (vB) for `inputCount` homogeneous inputs
 * and outputs with the given serialized byte sizes.
 */
export function estimateBtcTxVsize(
  inputCount: number,
  outputByteSizes: number[],
  inputScriptType = 'P2PKH',
): number {
  if (!Number.isInteger(inputCount) || inputCount <= 0) {
    return 0;
  }
  const outputCount = outputByteSizes.length;
  const headerBytes = 4 + varIntByteLength(inputCount) + varIntByteLength(outputCount) + 4;
  const normalizedType = String(inputScriptType || 'P2PKH').toUpperCase().replace(/_/g, '-');
  const segwitOverheadVbytes = normalizedType === 'P2PKH' ? 0 : 1;
  const inputsVbytes = inputCount * estimateBtcInputVbytes(normalizedType);
  const outputsBytes = outputByteSizes.reduce((sum, bytes) => sum + bytes, 0);
  return headerBytes + segwitOverheadVbytes + inputsVbytes + outputsBytes;
}

/**
 * Compute required miner fee in satoshis, rounding up so actual feeRate >= target.
 */
export function estimateBtcFeeSats(vsize: number, feeRate: number): number {
  if (!Number.isFinite(feeRate) || feeRate <= 0) {
    throw new Error('Invalid BTC fee rate');
  }
  if (!Number.isFinite(vsize) || vsize <= 0) {
    return 0;
  }
  return Math.ceil(vsize * feeRate);
}

/** Deterministic descending sort by satoshi value so larger UTXOs are spent first. */
export function sortBtcUtxosDescending<T extends BtcUTXO>(utxos: T[]): T[] {
  return [...utxos].sort((a, b) => {
    if (b.satoshis !== a.satoshis) return b.satoshis - a.satoshis;
    if (a.txId !== b.txId) return a.txId < b.txId ? -1 : 1;
    return a.outputIndex - b.outputIndex;
  });
}

export interface MaxBtcTransferEstimate {
  address: string;
  feeRate: number;
  canSend: boolean;
  maxTransferableSats: number;
  maxTransferableBtc: string;
  spendableBalanceSats: number;
  spendableBalanceBtc: string;
  protectedBalanceSats: number;
  protectedBalanceBtc: string;
  protectedUtxoCount: number;
  selectedUtxoCount: number;
  uneconomicalUtxoCount: number;
  estimatedFeeSats: number;
  estimatedFeeBtc: string;
  estimatedVsize: number;
  mrc20ProtectionVerified: boolean;
}

/**
 * Compute the theoretical maximum safe BTC transferable in a single 1-output
 * sweep transaction at `feeRate`, excluding:
 * - all protected UTXOs (<1000 sats, MRC20, BRC20, inscriptions)
 * - any safe UTXOs whose value is <= the marginal input fee at `feeRate`
 */
export function calculateMaxTransferableBtc(params: {
  address: string;
  spendableUtxos: BtcUTXO[];
  protectedUtxos?: BtcUTXO[];
  feeRate: number;
  toAddress?: string;
  inputScriptType?: string;
  mrc20ProtectionVerified?: boolean;
  network?: bitcoin.Network;
}): MaxBtcTransferEstimate {
  const {
    address,
    feeRate,
    toAddress,
    inputScriptType = 'P2PKH',
    mrc20ProtectionVerified = true,
    network = bitcoin.networks.bitcoin,
  } = params;

  if (!Number.isFinite(feeRate) || feeRate <= 0) {
    throw new Error('Invalid BTC fee rate');
  }

  const protectedList = Array.isArray(params.protectedUtxos) ? params.protectedUtxos : [];
  const safeSorted = sortBtcUtxosDescending(
    (Array.isArray(params.spendableUtxos) ? params.spendableUtxos : []).filter((u) => isBtcSpendableSats(u.satoshis)),
  );

  const spendableBalanceSats = safeSorted.reduce((sum, u) => sum + Math.floor(u.satoshis), 0);
  const protectedBalanceSats = protectedList.reduce((sum, u) => sum + Math.max(0, Math.floor(u.satoshis)), 0);
  const recipientOutputBytes = resolveOptionalBtcOutputBytes(toAddress, network);

  const selected: BtcUTXO[] = [];
  let selectedTotalSats = 0;
  let uneconomicalUtxoCount = 0;

  for (const utxo of safeSorted) {
    if (selected.length === 0) {
      selected.push(utxo);
      selectedTotalSats += Math.floor(utxo.satoshis);
      continue;
    }

    const vsizeBefore = estimateBtcTxVsize(selected.length, [recipientOutputBytes], inputScriptType);
    const feeBefore = estimateBtcFeeSats(vsizeBefore, feeRate);
    const netBefore = selectedTotalSats - feeBefore;

    const vsizeAfter = estimateBtcTxVsize(selected.length + 1, [recipientOutputBytes], inputScriptType);
    const feeAfter = estimateBtcFeeSats(vsizeAfter, feeRate);
    const netAfter = (selectedTotalSats + Math.floor(utxo.satoshis)) - feeAfter;

    if (netAfter > netBefore) {
      selected.push(utxo);
      selectedTotalSats += Math.floor(utxo.satoshis);
    } else {
      uneconomicalUtxoCount += 1;
    }
  }

  const estimatedVsize = selected.length > 0
    ? estimateBtcTxVsize(selected.length, [recipientOutputBytes], inputScriptType)
    : 0;
  const estimatedFeeSats = selected.length > 0
    ? estimateBtcFeeSats(estimatedVsize, feeRate)
    : 0;
  const rawMaxSats = selectedTotalSats - estimatedFeeSats;
  const canSend = selected.length > 0 && isBtcSpendableSats(rawMaxSats);
  const maxTransferableSats = canSend ? rawMaxSats : 0;

  return {
    address,
    feeRate,
    canSend,
    maxTransferableSats,
    maxTransferableBtc: formatSatsToBtc(maxTransferableSats),
    spendableBalanceSats,
    spendableBalanceBtc: formatSatsToBtc(spendableBalanceSats),
    protectedBalanceSats,
    protectedBalanceBtc: formatSatsToBtc(protectedBalanceSats),
    protectedUtxoCount: protectedList.length,
    selectedUtxoCount: canSend ? selected.length : 0,
    uneconomicalUtxoCount,
    estimatedFeeSats,
    estimatedFeeBtc: formatSatsToBtc(estimatedFeeSats),
    estimatedVsize,
    mrc20ProtectionVerified,
  };
}

export interface BtcTransferPlanOutput {
  address: string;
  satoshis: number;
}

export interface BtcTransferPlan {
  selectedUtxos: BtcUTXO[];
  outputs: BtcTransferPlanOutput[];
  totalInputSats: number;
  amountSats: number;
  changeSats: number;
  feeSats: number;
  estimatedVsize: number;
  feeRate: number;
  isSweep: boolean;
}

/**
 * Select safe UTXOs and construct the exact output & fee plan for a plain BTC
 * transfer. Used identically by both `buildTransferPreview` and `executeTransfer`
 * so the previewed fee and signed transaction match 1:1.
 */
export function planBtcTransfer(params: {
  spendableUtxos: BtcUTXO[];
  toAddress: string;
  changeAddress: string;
  amountSats: number;
  feeRate: number;
  inputScriptType?: string;
  network?: bitcoin.Network;
}): BtcTransferPlan {
  const {
    toAddress,
    changeAddress,
    amountSats,
    feeRate,
    inputScriptType = 'P2PKH',
    network = bitcoin.networks.bitcoin,
  } = params;

  if (!isBtcSpendableSats(amountSats)) {
    throw new Error(
      `Minimum BTC transfer is ${BTC_MIN_SPENDABLE_SATS} satoshis: smaller outputs are frozen by the inscription-carrier rule`,
    );
  }
  if (!Number.isFinite(feeRate) || feeRate <= 0) {
    throw new Error('Invalid BTC fee rate');
  }

  const trimmedTo = String(toAddress || '').trim();
  const trimmedChange = String(changeAddress || '').trim();
  const toOutputBytes = getBtcOutputBytesForAddress(trimmedTo, network);
  const changeOutputBytes = getBtcOutputBytesForAddress(trimmedChange, network);

  const safeSorted = sortBtcUtxosDescending(
    (Array.isArray(params.spendableUtxos) ? params.spendableUtxos : []).filter((u) => isBtcSpendableSats(u.satoshis)),
  );
  if (safeSorted.length === 0) {
    throw new Error('No BTC UTXOs available');
  }

  const selected: BtcUTXO[] = [];
  let totalInputSats = 0;
  let strandedChangeCandidate: number | null = null;

  for (const utxo of safeSorted) {
    selected.push(utxo);
    totalInputSats += Math.floor(utxo.satoshis);

    const vsize1 = estimateBtcTxVsize(selected.length, [toOutputBytes], inputScriptType);
    const fee1 = estimateBtcFeeSats(vsize1, feeRate);

    const vsize2 = estimateBtcTxVsize(selected.length, [toOutputBytes, changeOutputBytes], inputScriptType);
    const fee2 = estimateBtcFeeSats(vsize2, feeRate);

    // Case 1: Clean 2-output transaction with spendable (>= 1000 sat) change.
    const changeWith2Outputs = totalInputSats - amountSats - fee2;
    if (changeWith2Outputs >= BTC_MIN_SPENDABLE_SATS) {
      return {
        selectedUtxos: [...selected],
        outputs: [
          { address: trimmedTo, satoshis: amountSats },
          { address: trimmedChange, satoshis: changeWith2Outputs },
        ],
        totalInputSats,
        amountSats,
        changeSats: changeWith2Outputs,
        feeSats: fee2,
        estimatedVsize: vsize2,
        feeRate,
        isSweep: false,
      };
    }

    // Case 2: Clean 1-output no-change sweep (exact max or sub-dust remainder < 546 sats).
    // Note: when changeWith2Outputs is in [546, 999], we intentionally do NOT
    // fall into this branch so we never silently donate 546..999 sats to miners;
    // instead we try adding another UTXO or refuse with the carrier-floor message.
    if (totalInputSats >= amountSats + fee1 && changeWith2Outputs < BTC_DUST_SATS) {
      return {
        selectedUtxos: [...selected],
        outputs: [{ address: trimmedTo, satoshis: amountSats }],
        totalInputSats,
        amountSats,
        changeSats: 0,
        feeSats: totalInputSats - amountSats,
        estimatedVsize: vsize1,
        feeRate,
        isSweep: true,
      };
    }

    // Case 3: Remainder with 2 outputs falls in Bitcoin's spendable dust gap [546, 999].
    // Keep iterating in case an additional safe UTXO lifts change >= 1000 sats.
    if (changeWith2Outputs >= BTC_DUST_SATS && changeWith2Outputs < BTC_MIN_SPENDABLE_SATS) {
      strandedChangeCandidate = changeWith2Outputs;
    }
  }

  if (strandedChangeCandidate != null) {
    throw new Error(
      `BTC transfer would create an output of ${strandedChangeCandidate} sats; outputs below ${BTC_MIN_SPENDABLE_SATS} sats cannot be spent under the inscription-carrier rule. Adjust the amount (it changes the change output). Nothing was broadcast.`,
    );
  }

  const maxEst = calculateMaxTransferableBtc({
    address: trimmedChange,
    spendableUtxos: safeSorted,
    feeRate,
    toAddress: trimmedTo,
    inputScriptType,
    network,
  });
  throw new Error(
    `Insufficient funds: safe spendable BTC (${maxEst.spendableBalanceBtc} BTC) cannot cover ${formatSatsToBtc(amountSats)} BTC plus miner fee at ${feeRate} sat/vB (max transferable: ${maxEst.maxTransferableBtc} BTC)`,
  );
}

export interface SignedPlannedBtcTransfer {
  rawTx: string;
  txId: string;
  feeSats: number;
  virtualSize: number;
}

/**
 * Build and sign a planned plain-BTC transfer PSBT via `btcWallet.signTx(SignType.SIGN_PSBT)`.
 * Supports both 1-output max sweeps and 2-output change transactions for any valid
 * recipient script type (P2PKH, P2SH, P2WPKH, P2WSH, P2TR).
 */
export function signPlannedBtcTransfer(
  btcWallet: BtcWallet,
  plan: BtcTransferPlan,
): SignedPlannedBtcTransfer {
  ensureBtcEccInitialized();
  const network = btcWallet.getNetwork();
  const psbt = new bitcoin.Psbt({ network });

  for (const utxo of plan.selectedUtxos) {
    const rawHex = String(utxo.rawTx || '').trim();
    if (!rawHex) {
      throw new Error(`Missing raw transaction hex for BTC UTXO ${utxo.txId}:${utxo.outputIndex}`);
    }
    psbt.addInput({
      hash: utxo.txId,
      index: utxo.outputIndex,
      nonWitnessUtxo: Buffer.from(rawHex, 'hex'),
    });
  }

  for (const output of plan.outputs) {
    if (!isBtcSpendableSats(output.satoshis)) {
      throw new Error(
        `BTC transfer would create an output of ${output.satoshis} sats; outputs below ${BTC_MIN_SPENDABLE_SATS} sats cannot be spent under the inscription-carrier rule. Adjust the amount (it changes the change output). Nothing was broadcast.`,
      );
    }
    psbt.addOutput({
      address: output.address,
      value: output.satoshis,
    });
  }

  const signed = btcWallet.signTx(SignType.SIGN_PSBT, {
    psbtHex: psbt.toHex(),
    autoFinalized: true,
  }) as { rawTx?: string; txId?: string };

  const rawTx = String(signed?.rawTx || '').trim();
  if (!rawTx) {
    throw new Error('BTC PSBT signing did not return a finalized raw transaction');
  }

  const tx = bitcoin.Transaction.fromHex(rawTx);
  const virtualSize = tx.virtualSize();
  const totalOutputSats = tx.outs.reduce((sum, out) => sum + out.value, 0);
  const feeSats = plan.totalInputSats - totalOutputSats;
  const minRequiredFee = estimateBtcFeeSats(virtualSize, plan.feeRate);
  if (feeSats < minRequiredFee) {
    throw new Error(
      `Signed BTC transaction fee (${feeSats} sats) is below required ${minRequiredFee} sats for ${virtualSize} vB at ${plan.feeRate} sat/vB`,
    );
  }

  return {
    rawTx,
    txId: String(signed?.txId || tx.getId()),
    feeSats,
    virtualSize,
  };
}
