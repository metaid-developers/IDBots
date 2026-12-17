/**
 * Local MVC input signer for POST /api/idbots/wallet/mvc/sign-inputs (WO-06A).
 *
 * Signs unsigned MVC transaction inputs using BIP143 + SIGHASH_FORKID via
 * `meta-contract`'s `mvc.Transaction.Sighash.sign`, producing signatures
 * byte-for-byte compatible with `meta-contract` / `mvc-scrypt` / Metalet's
 * `signOrderbookInputWithMetalet`.
 *
 * Security invariants:
 * - Never returns, logs, or embeds mnemonics, WIFs, or raw private keys in
 *   responses or error messages.
 * - Strictly enforces address ownership when `address` is provided.
 * - Strictly requires valid MVC `sigtype` values that include `SIGHASH_FORKID`
 *   (0x40), defaulting to `0x41` (`SIGHASH_ALL | SIGHASH_FORKID`).
 * - Validates all items atomically before signing any input.
 */

import { mvc } from 'meta-contract';
import type { MetabotStore } from '../metabotStore';
import { getMvcWalletFromPath } from './metabotWalletService';
import { assertChainWriteAllowed } from '../libs/runtimeDataPaths';

const DEFAULT_MVC_DERIVATION_PATH = "m/44'/10001'/0'/0/0";
const HEX_PATTERN = /^[0-9a-fA-F]+$/;

export const MVC_SIGHASH_FORKID = mvc.crypto.Signature.SIGHASH_FORKID; // 0x40
export const DEFAULT_MVC_SIGTYPE =
  mvc.crypto.Signature.SIGHASH_ALL | mvc.crypto.Signature.SIGHASH_FORKID; // 0x41 (65)

/**
 * Valid 1-byte MVC sighash types: base in {ALL(1), NONE(2), SINGLE(3)},
 * mandatory FORKID(0x40), optional ANYONECANPAY(0x80), and no undefined bits.
 */
export const VALID_MVC_SIGTYPES = new Set<number>([
  mvc.crypto.Signature.SIGHASH_ALL | MVC_SIGHASH_FORKID, // 0x41 (65)
  mvc.crypto.Signature.SIGHASH_NONE | MVC_SIGHASH_FORKID, // 0x42 (66)
  mvc.crypto.Signature.SIGHASH_SINGLE | MVC_SIGHASH_FORKID, // 0x43 (67)
  mvc.crypto.Signature.SIGHASH_ALL | MVC_SIGHASH_FORKID | mvc.crypto.Signature.SIGHASH_ANYONECANPAY, // 0xc1 (193)
  mvc.crypto.Signature.SIGHASH_NONE | MVC_SIGHASH_FORKID | mvc.crypto.Signature.SIGHASH_ANYONECANPAY, // 0xc2 (194)
  mvc.crypto.Signature.SIGHASH_SINGLE | MVC_SIGHASH_FORKID | mvc.crypto.Signature.SIGHASH_ANYONECANPAY, // 0xc3 (195)
]);

export const MAX_MVC_SIGN_REQUESTS = 256;

const DEFAULT_MVC_SIGN_FLAGS =
  (mvc.Script as unknown as { Interpreter?: { SCRIPT_ENABLE_SIGHASH_FORKID?: number } })
    .Interpreter?.SCRIPT_ENABLE_SIGHASH_FORKID ?? 0x10000;

export interface MvcSignInputRequestItem {
  txIndex?: number;
  inputIndex: number;
  txHex: string;
  scriptHex: string;
  satoshis: number;
  sigtype?: number;
  address?: string;
  kind?: string;
  message?: string;
}

export interface MvcSignInputSignature {
  txIndex: number;
  inputIndex: number;
  sig: string;
  publicKey: string;
}

export interface SignMvcInputsResult {
  address: string;
  publicKey: string;
  signatures: MvcSignInputSignature[];
}

interface NormalizedSignRequest {
  txIndex: number;
  inputIndex: number;
  tx: mvc.Transaction;
  subscript: mvc.Script;
  satoshisBN: mvc.crypto.BN;
  sigtype: number;
}

interface BufferReaderWithFinished {
  finished(): boolean;
}

interface TransactionWithFromBufferReader {
  fromBufferReader(reader: mvc.encoding.BufferReader): mvc.Transaction;
}

export function isValidMvcSigtype(value: unknown): value is number {
  return (
    typeof value === 'number'
    && Number.isInteger(value)
    && VALID_MVC_SIGTYPES.has(value)
  );
}

function normalizePositiveMetabotId(value: unknown): number {
  if (typeof value === 'boolean' || value === null || value === undefined || value === '') {
    throw new Error('metabot_id must be a positive integer');
  }
  const numeric = typeof value === 'number'
    ? value
    : typeof value === 'string' && /^\d+$/.test(value.trim())
      ? Number(value.trim())
      : NaN;
  if (!Number.isInteger(numeric) || numeric <= 0) {
    throw new Error('metabot_id must be a positive integer');
  }
  return numeric;
}

function assertEvenHex(value: unknown, fieldLabel: string): string {
  if (typeof value !== 'string') {
    throw new Error(`${fieldLabel} must be a non-empty hex string`);
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.length % 2 !== 0 || !HEX_PATTERN.test(trimmed)) {
    throw new Error(`${fieldLabel} must be a non-empty even-length hex string`);
  }
  return trimmed;
}

function parseStrictMvcTransaction(txHex: string, fieldLabel: string): mvc.Transaction {
  const txBuf = Buffer.from(txHex, 'hex');
  try {
    const reader = new mvc.encoding.BufferReader(txBuf);
    const tx = new mvc.Transaction();
    (tx as unknown as TransactionWithFromBufferReader).fromBufferReader(reader);
    if (!(reader as unknown as BufferReaderWithFinished).finished()) {
      throw new Error('unexpected trailing bytes after transaction');
    }
    if (!Array.isArray(tx.inputs) || tx.inputs.length === 0) {
      throw new Error('transaction has no inputs');
    }
    return tx;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`${fieldLabel} is not a valid MVC transaction: ${detail}`);
  }
}

function parseStrictMvcScript(scriptHex: string, fieldLabel: string): mvc.Script {
  const scriptBuf = Buffer.from(scriptHex, 'hex');
  try {
    const script = mvc.Script.fromBuffer(scriptBuf);
    if (!script.toBuffer().equals(scriptBuf)) {
      throw new Error('script buffer roundtrip mismatch');
    }
    return script;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`${fieldLabel} is not a valid MVC script: ${detail}`);
  }
}

function validateAndNormalizeSigtype(raw: unknown, fieldLabel: string): number {
  if (raw === undefined) {
    return DEFAULT_MVC_SIGTYPE;
  }
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0 || raw > 0xff) {
    throw new Error(`${fieldLabel} must be an integer byte containing SIGHASH_FORKID (0x40)`);
  }
  if ((raw & MVC_SIGHASH_FORKID) !== MVC_SIGHASH_FORKID) {
    throw new Error(`${fieldLabel} (${raw}) must include SIGHASH_FORKID (0x40)`);
  }
  if (!VALID_MVC_SIGTYPES.has(raw)) {
    throw new Error(`${fieldLabel} (${raw}) is not a supported MVC sighash type`);
  }
  return raw;
}

function validateExpectedAddress(
  rawAddress: unknown,
  walletAddress: string,
  fieldLabel: string,
  metabotId?: number,
): void {
  if (rawAddress === undefined) {
    return;
  }
  if (typeof rawAddress !== 'string' || !rawAddress.trim()) {
    throw new Error(`${fieldLabel} must be a non-empty MVC address string when provided`);
  }
  const normalized = rawAddress.trim();
  if (normalized !== walletAddress) {
    const ownerLabel = metabotId != null ? `metabot_id ${metabotId}` : 'this wallet';
    throw new Error(`${fieldLabel} (${normalized}) does not match ${ownerLabel} MVC address (${walletAddress})`);
  }
}

/**
 * Session-scoped RPC tokens are available to any shell/skill command in an
 * agent session. To keep this signer from becoming an owner-confirmation
 * bypass for outbound value transfers, a session-scoped call may only sign
 * transactions whose outputs return to the bound MetaBot's own P2PKH address
 * (change) or are OP_RETURN data outputs. Moving value to any other output is
 * an external transfer and requires the interactive owner-confirmation path.
 * The master token (host-owned) keeps full contract-signing capability.
 */
function assertSessionScopedOutputsAllowed(
  tx: mvc.Transaction,
  walletAddress: string,
  prefix: string,
): void {
  if (!Array.isArray(tx.outputs) || tx.outputs.length === 0) {
    throw new Error(`${prefix}.txHex has no outputs; session-scoped signing is refused`);
  }
  const ownP2pkh = mvc.Script.buildPublicKeyHashOut(walletAddress).toBuffer();
  for (let i = 0; i < tx.outputs.length; i += 1) {
    const scriptBuf = tx.outputs[i]?.script?.toBuffer?.();
    if (!scriptBuf) {
      throw new Error(`${prefix}.txHex output ${i} has an unreadable script; session-scoped signing is refused`);
    }
    const isOpReturn = scriptBuf.length > 0 && scriptBuf[0] === 0x6a;
    if (isOpReturn || scriptBuf.equals(ownP2pkh)) continue;
    throw new Error(
      `${prefix}.txHex output ${i} does not return to the bound MetaBot address: ` +
      'session-scoped sign-inputs may only sign transactions paying the bound address (or OP_RETURN data). ' +
      'External transfers require interactive owner confirmation via the wallet_transfer tool.',
    );
  }
}

function normalizeSignRequests(
  rawRequests: unknown,
  walletAddress: string,
  expectedAddress?: unknown,
  metabotId?: number,
  sessionScoped = false,
): NormalizedSignRequest[] {
  validateExpectedAddress(expectedAddress, walletAddress, 'address', metabotId);

  if (!Array.isArray(rawRequests) || rawRequests.length === 0) {
    throw new Error('sign_requests must be a non-empty array');
  }
  if (rawRequests.length > MAX_MVC_SIGN_REQUESTS) {
    throw new Error(`sign_requests exceeds maximum batch size of ${MAX_MVC_SIGN_REQUESTS}`);
  }

  return rawRequests.map((entry, idx) => {
    const prefix = `sign_requests[${idx}]`;
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`${prefix} must be a JSON object`);
    }
    const item = entry as Record<string, unknown>;

    let txIndex = 0;
    if (item.txIndex !== undefined) {
      if (typeof item.txIndex !== 'number' || !Number.isInteger(item.txIndex) || item.txIndex < 0) {
        throw new Error(`${prefix}.txIndex must be a non-negative integer`);
      }
      txIndex = item.txIndex;
    }

    if (
      typeof item.inputIndex !== 'number'
      || !Number.isInteger(item.inputIndex)
      || item.inputIndex < 0
    ) {
      throw new Error(`${prefix}.inputIndex must be a non-negative integer`);
    }
    const inputIndex = item.inputIndex;

    const txHex = assertEvenHex(item.txHex, `${prefix}.txHex`);
    const tx = parseStrictMvcTransaction(txHex, `${prefix}.txHex`);
    if (inputIndex >= tx.inputs.length) {
      throw new Error(
        `${prefix}.inputIndex (${inputIndex}) is out of bounds for transaction with ${tx.inputs.length} input(s)`,
      );
    }

    const scriptHex = assertEvenHex(item.scriptHex, `${prefix}.scriptHex`);
    const subscript = parseStrictMvcScript(scriptHex, `${prefix}.scriptHex`);

    if (
      typeof item.satoshis !== 'number'
      || !Number.isSafeInteger(item.satoshis)
      || item.satoshis <= 0
    ) {
      throw new Error(`${prefix}.satoshis must be a positive safe integer`);
    }
    const satoshisBN = new mvc.crypto.BN(String(item.satoshis), 10);

    const sigtype = validateAndNormalizeSigtype(item.sigtype, `${prefix}.sigtype`);

    validateExpectedAddress(item.address, walletAddress, `${prefix}.address`, metabotId);

    if (sessionScoped) {
      assertSessionScopedOutputsAllowed(tx, walletAddress, prefix);
    }

    if (item.kind !== undefined && item.kind !== null) {
      if (typeof item.kind !== 'string' || !item.kind.trim()) {
        throw new Error(`${prefix}.kind must be a non-empty string when provided`);
      }
    }

    if (item.message !== undefined && item.message !== null && typeof item.message !== 'string') {
      throw new Error(`${prefix}.message must be a string when provided`);
    }

    return {
      txIndex,
      inputIndex,
      tx,
      subscript,
      satoshisBN,
      sigtype,
    };
  });
}

export function signMvcInputsWithPrivateKey(params: {
  privateKeyWif: string;
  walletAddress: string;
  signRequests: unknown;
  expectedAddress?: unknown;
  metabotId?: number;
  sessionScoped?: boolean;
}): SignMvcInputsResult {
  const walletAddress = String(params.walletAddress || '').trim();
  if (!walletAddress) {
    throw new Error('Wallet MVC address is unavailable');
  }

  // Validate all sign requests atomically before touching private key material.
  const normalized = normalizeSignRequests(
    params.signRequests,
    walletAddress,
    params.expectedAddress,
    params.metabotId,
    params.sessionScoped === true,
  );

  let privateKey: mvc.PrivateKey;
  try {
    privateKey = mvc.PrivateKey.fromWIF(params.privateKeyWif);
  } catch {
    throw new Error('Failed to load MVC signing key');
  }

  const derivedAddress = privateKey.toAddress('livenet').toString();
  if (derivedAddress !== walletAddress) {
    throw new Error('Derived MVC signing key does not match wallet address');
  }

  const publicKeyBuf = privateKey.publicKey.toBuffer();
  if (publicKeyBuf.length !== 33) {
    throw new Error('MVC signing public key must be 33-byte compressed format');
  }
  const publicKeyHex = publicKeyBuf.toString('hex');

  const signatures: MvcSignInputSignature[] = normalized.map((req, idx) => {
    try {
      const signature = mvc.Transaction.Sighash.sign(
        req.tx,
        privateKey,
        req.sigtype,
        req.inputIndex,
        req.subscript,
        req.satoshisBN,
        DEFAULT_MVC_SIGN_FLAGS,
      );
      const sigHex = signature.toTxFormat().toString('hex');
      return {
        txIndex: req.txIndex,
        inputIndex: req.inputIndex,
        sig: sigHex,
        publicKey: publicKeyHex,
      };
    } catch {
      throw new Error(`Failed to sign MVC transaction input at sign_requests[${idx}]`);
    }
  });

  return {
    address: walletAddress,
    publicKey: publicKeyHex,
    signatures,
  };
}

export async function signMetabotMvcInputs(
  store: MetabotStore,
  params: {
    metabotId: unknown;
    signRequests: unknown;
    address?: unknown;
    sessionScoped?: boolean;
  },
): Promise<SignMvcInputsResult> {
  // Real signing exit: an isolated data directory must not produce broadcastable
  // signatures unless the operator opted in (same gate as every broadcast site).
  assertChainWriteAllowed();
  const metabotId = normalizePositiveMetabotId(params.metabotId);

  const walletRecord = store.getMetabotWalletByMetabotId(metabotId);
  if (!walletRecord?.mnemonic?.trim()) {
    throw new Error(`MetaBot wallet not found: ${metabotId}`);
  }

  let walletAddress: string;
  let privateKeyWif: string;
  try {
    const mvcWallet = await getMvcWalletFromPath(
      walletRecord.mnemonic,
      walletRecord.path || DEFAULT_MVC_DERIVATION_PATH,
    );
    walletAddress = mvcWallet.getAddress();
    privateKeyWif = mvcWallet.getPrivateKey();
  } catch {
    // Sanitized error: never leak mnemonic, path secrets, or WIF.
    throw new Error(`Failed to derive MVC wallet for metabot_id ${metabotId}`);
  }

  return signMvcInputsWithPrivateKey({
    privateKeyWif,
    walletAddress,
    signRequests: params.signRequests,
    expectedAddress: params.address,
    metabotId,
    sessionScoped: params.sessionScoped === true,
  });
}
