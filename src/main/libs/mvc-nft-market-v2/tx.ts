import { API_NET, MarketV2Common, NftMarketV2Sdk, mvc } from 'meta-contract';

/**
 * Transaction assembly + local verification helpers shared by every Market V2
 * flow. Everything here is pure (no network); all transactions are MVC v10
 * (`MarketV2Common.TX_VERSION`) and signed SIGHASH_ALL like the SDK.
 */

/** Protocol dust limit used by the Market V2 SDK. */
export const DUST_LIMIT: number = MarketV2Common.DUST_LIMIT;
/** Standard P2PKH input size used for fee estimates before signing. */
export const P2PKH_INPUT_SIZE = 148;

export const OP_FALSE_OP_RETURN_SCRIPT_BUF: Buffer = NftMarketV2Sdk.OP_FALSE_OP_RETURN_SCRIPT_BUF;

export class MarketV2InsufficientBalanceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MarketV2InsufficientBalanceError';
  }
}

export function newMarketV2Tx(): mvc.Transaction {
  const tx = new mvc.Transaction();
  tx.version = MarketV2Common.TX_VERSION;
  return tx;
}

export function p2pkhScriptFromHash160(hash160: Buffer): mvc.Script {
  if (hash160.length !== 20) throw new Error('hash160 must be 20 bytes');
  return mvc.Script.buildPublicKeyHashOut(mvc.Address.fromPublicKeyHash(hash160, API_NET.MAIN));
}

export function p2pkhScriptFromAddress(address: string): mvc.Script {
  return mvc.Script.buildPublicKeyHashOut(mvc.Address.fromString(address, API_NET.MAIN));
}

export function addressFromHash160(hash160: Buffer): string {
  if (hash160.length !== 20) throw new Error('hash160 must be 20 bytes');
  return new mvc.Address(hash160, API_NET.MAIN).toString();
}

export function hash160FromAddress(address: string): Buffer {
  return Buffer.from(mvc.Address.fromString(address, API_NET.MAIN).hashBuffer);
}

export function sha256ripemd160(buffer: Buffer): Buffer {
  return Buffer.from(mvc.crypto.Hash.sha256ripemd160(buffer));
}

export function addP2pkhInput(
  tx: mvc.Transaction,
  utxo: { txId: string; outputIndex: number; satoshis: number; address: string },
): number {
  return MarketV2Common.addTxInput(tx, utxo.txId, utxo.outputIndex, p2pkhScriptFromAddress(utxo.address), utxo.satoshis, true);
}

export function addContractInput(
  tx: mvc.Transaction,
  utxo: { txId: string; outputIndex: number; satoshis: number; lockingScript: Buffer },
): number {
  return MarketV2Common.addTxInput(tx, utxo.txId, utxo.outputIndex, mvc.Script.fromBuffer(utxo.lockingScript), utxo.satoshis, false);
}

export function addTxOutput(tx: mvc.Transaction, lockingScript: Buffer, satoshis: number): number {
  return MarketV2Common.addTxOutput(tx, mvc.Script.fromBuffer(lockingScript), satoshis);
}

export function signP2pkhInputs(tx: mvc.Transaction, inputIndexes: number[], privateKey: mvc.PrivateKey): void {
  for (const inputIndex of inputIndexes) {
    MarketV2Common.signP2PKHInput(tx, privateKey, inputIndex, MarketV2Common.SIG_HASH_ALL);
  }
}

export function sumInputSatoshis(tx: mvc.Transaction): number {
  return tx.inputs.reduce((total, input) => total + Number(input.output.satoshis), 0);
}

export function sumOutputSatoshis(tx: mvc.Transaction): number {
  return tx.outputs.reduce((total, output) => total + Number(output.satoshis), 0);
}

/** Serialized byte length; all unlocking scripts must already be in place. */
export function txSizeBytes(tx: mvc.Transaction): number {
  return tx.uncheckedSerialize().length / 2;
}

export function serializeTx(tx: mvc.Transaction): string {
  return tx.uncheckedSerialize();
}

/** `txid:vout` for every input; `prevTxId` is already in display byte order. */
export function spentOutpointsOf(tx: mvc.Transaction): string[] {
  return tx.inputs.map(
    (input) => `${Buffer.from(input.prevTxId).toString('hex')}:${Number(input.outputIndex)}`,
  );
}

export function outpointOf(txId: string, outputIndex: number): string {
  return `${String(txId).toLowerCase()}:${outputIndex}`;
}

export function normalizeTxid(txid: string): string {
  const text = String(txid).trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(text)) throw new Error(`Invalid txid: ${txid}`);
  return text;
}

const INTERPRETER_FLAGS = (() => {
  const Interpreter = mvc.Script.Interpreter;
  return (
    Interpreter.SCRIPT_VERIFY_STRICTENC
    | Interpreter.SCRIPT_VERIFY_DERSIG
    | Interpreter.SCRIPT_VERIFY_LOW_S
    | Interpreter.SCRIPT_VERIFY_NULLDUMMY
    | Interpreter.SCRIPT_VERIFY_NULLFAIL
    | Interpreter.SCRIPT_VERIFY_MINIMALDATA
    | Interpreter.SCRIPT_VERIFY_DISCOURAGE_UPGRADABLE_NOPS
    | Interpreter.SCRIPT_VERIFY_CHECKLOCKTIMEVERIFY
    | Interpreter.SCRIPT_VERIFY_CHECKSEQUENCEVERIFY
    // Present at runtime; missing from the mvc-lib typings.
    | (Interpreter as unknown as { SCRIPT_VERIFY_CLEANSTACK: number }).SCRIPT_VERIFY_CLEANSTACK
    | Interpreter.SCRIPT_ENABLE_SIGHASH_FORKID
    | Interpreter.SCRIPT_ENABLE_MAGNETIC_OPCODES
    | Interpreter.SCRIPT_ENABLE_MONOLITH_OPCODES
  );
})();

/**
 * Run the full script interpreter over EVERY input of a finished transaction
 * (same flags as the production market service). There is no testnet, so
 * this is the last line of defence before a raw tx leaves the process: any
 * contract call or signature that would be rejected by a node is rejected
 * here. Throws on the first failing input.
 */
export function verifyEveryInput(tx: mvc.Transaction, label: string): void {
  const Interpreter = mvc.Script.Interpreter;
  // The preimage pushes inside contract unlocking scripts exceed the default limits.
  Interpreter.MAX_SCRIPT_ELEMENT_SIZE = Number.MAX_SAFE_INTEGER;
  Interpreter.MAXIMUM_ELEMENT_SIZE = Number.MAX_SAFE_INTEGER;
  tx.inputs.forEach((input, inputIndex) => {
    const interpreter = new Interpreter();
    const ok = interpreter.verify(
      input.script,
      input.output.script,
      tx,
      inputIndex,
      INTERPRETER_FLAGS,
      new mvc.crypto.BN(input.output.satoshis),
    );
    if (!ok) {
      throw new Error(`${label}: input ${inputIndex} failed local script verification (${interpreter.errstr || 'script returned false'})`);
    }
  });
}

export interface FinalizeTxFeeParams {
  tx: mvc.Transaction;
  /** Index of the P2PKH change output, or -1 when the tx has no change output. */
  changeOutputIndex: number;
  /** satoshis per byte */
  feeRate: number;
  /** Smallest change worth keeping (default 1). */
  minChange?: number;
  /** Minimum final fee rate (sat/byte) the tx must reach, checked last (optional). */
  minFeeRate?: number;
  /**
   * Re-applies EVERY unlocking script (contract calls + P2PKH signatures).
   * Must be called after any output change because every signature is
   * SIGHASH_ALL over the outputs.
   */
  reapplyUnlocking: () => void;
  /**
   * Called once when the change would fall below `minChange`. It must remove
   * (or neutralize) the change output and return the new change output index
   * (-1 when there is none). Omit to fail instead of dropping the change.
   */
  dropChangeOutput?: () => number;
}

const MAX_FEE_ROUNDS = 32;

/**
 * Size the fee from the real serialized tx and park the remainder in the
 * change output.
 *
 * The signature length depends on the sighash, and the sighash includes the
 * change amount itself — so a change value recomputed from a fresh size can
 * produce a longer signature and a tx that is again a byte short. Raising the
 * change back to that recomputed value would re-create the very tx that was
 * short (this looped forever for some key / amount pairs). After the first
 * round the change therefore only ever shrinks: value only moves FROM change
 * TO fee, and each round that is still short strictly lowers the change.
 */
export function finalizeTxFee(params: FinalizeTxFeeParams): { fee: number; size: number } {
  const { tx, feeRate } = params;
  if (!Number.isFinite(feeRate) || feeRate <= 0) throw new Error('feeRate must be a positive number');
  let changeOutputIndex = params.changeOutputIndex;
  const minChange = params.minChange ?? 1;

  for (let round = 0; round < MAX_FEE_ROUNDS; round += 1) {
    params.reapplyUnlocking();
    const size = txSizeBytes(tx);
    const requiredFee = Math.ceil(size * feeRate);
    const inputTotal = sumInputSatoshis(tx);
    const nonChangeTotal = sumOutputSatoshis(tx) - (changeOutputIndex >= 0 ? Number(tx.outputs[changeOutputIndex].satoshis) : 0);
    const availableForChange = inputTotal - nonChangeTotal - requiredFee;

    if (availableForChange < minChange && changeOutputIndex >= 0 && params.dropChangeOutput) {
      changeOutputIndex = params.dropChangeOutput();
      continue;
    }
    const minRemaining = changeOutputIndex >= 0 ? minChange : 0;
    if (availableForChange < minRemaining) {
      throw new MarketV2InsufficientBalanceError(
        `Insufficient balance. The tx takes more than ${nonChangeTotal + requiredFee} satoshis `
        + `(${size} bytes at ${feeRate} sat/byte), but the inputs only provide ${inputTotal}.`,
      );
    }
    if (changeOutputIndex >= 0) {
      const currentChange = Number(tx.outputs[changeOutputIndex].satoshis);
      tx.outputs[changeOutputIndex].satoshis = round === 0 ? availableForChange : Math.min(currentChange, availableForChange);
    }
    params.reapplyUnlocking();

    const finalSize = txSizeBytes(tx);
    const finalRequiredFee = Math.ceil(finalSize * feeRate);
    const actualFee = inputTotal - sumOutputSatoshis(tx);
    if (actualFee >= finalRequiredFee) {
      if (params.minFeeRate != null && actualFee < Math.ceil(finalSize * params.minFeeRate)) {
        throw new MarketV2InsufficientBalanceError(
          `Insufficient balance. The fee rate should not be less than ${params.minFeeRate}, but in the end it is ${actualFee / finalSize}.`,
        );
      }
      return { fee: actualFee, size: finalSize };
    }

    // Short by a byte or two of fee: move only value from change to fee.
    if (changeOutputIndex < 0) {
      throw new MarketV2InsufficientBalanceError(
        `Insufficient balance. The tx takes more than ${nonChangeTotal + finalRequiredFee} satoshis `
        + `(${finalSize} bytes at ${feeRate} sat/byte), but the inputs only provide ${inputTotal}.`,
      );
    }
    const nextChange = Number(tx.outputs[changeOutputIndex].satoshis) - (finalRequiredFee - actualFee) - 1;
    if (nextChange < minChange) {
      if (params.dropChangeOutput) {
        changeOutputIndex = params.dropChangeOutput();
        continue;
      }
      throw new MarketV2InsufficientBalanceError(
        `Insufficient balance. The tx takes more than ${nonChangeTotal + finalRequiredFee} satoshis `
        + `(${finalSize} bytes at ${feeRate} sat/byte), but the inputs only provide ${inputTotal}.`,
      );
    }
    tx.outputs[changeOutputIndex].satoshis = nextChange;
  }
  throw new Error('Fee estimation did not converge');
}
