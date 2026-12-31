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
 * - Session-scoped calls additionally accept only `SIGHASH_ALL` variants
 *   (`0x41`, `0xc1`): `SIGHASH_NONE` / `SIGHASH_SINGLE` do not commit all
 *   outputs, so a caller could rewrite the inspected outputs after signing and
 *   bypass the self-output guard and the owner-approved mandate budget.
 * - Validates all items atomically before signing any input.
 */

import { mvc, FROZEN_FT_V3_CODEHASHES } from 'meta-contract';
// eslint-disable-next-line @typescript-eslint/no-var-requires
const mcp02TokenProto = require('meta-contract/dist/mcp02/contract-proto/token.proto.js') as {
  getContractCodeHash: (scriptBuf: Buffer) => string;
  getTokenAddress: (scriptBuf: Buffer) => string;
};
import type { MetabotStore } from '../metabotStore';
import { getMvcWalletFromPath } from './metabotWalletService';
import { assertChainWriteAllowed } from '../libs/runtimeDataPaths';
import {
  defaultFtMandateGate,
  type ConsumeFtMandateResult,
  type FtMandateGate,
} from './ftMandateGateService';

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
  mandate?: ConsumeFtMandateResult;
}

export interface SessionScopedMvcOutputInspection {
  hasNonSelfOutputs: boolean;
  hasExternalP2pkh: boolean;
  nonSelfOutflowSats: bigint;
  nonSelfTxCount: number;
  firstBlockedDetail?: {
    prefix: string;
    outputIndex: number;
    isExternalP2pkh: boolean;
  };
}

export class SessionScopedMandateRequiredError extends Error {
  readonly code = 'MANDATE_REQUIRED';

  constructor(message: string) {
    super(message);
    this.name = 'SessionScopedMandateRequiredError';
  }
}

interface NormalizedSignRequest {
  txIndex: number;
  inputIndex: number;
  txHex: string;
  prefix: string;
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

function isOpReturnScript(scriptBuf: Buffer): boolean {
  return (
    (scriptBuf.length > 0 && scriptBuf[0] === 0x6a) ||
    (scriptBuf.length > 1 && scriptBuf[0] === 0x00 && scriptBuf[1] === 0x6a)
  );
}

const OFFICIAL_FT_HELPER_CODEHASHES = new Set<string>([
  ...FROZEN_FT_V3_CODEHASHES.transferCheckCodeHashArray.map((h: string) => h.toLowerCase()),
  ...FROZEN_FT_V3_CODEHASHES.unlockContractCodeHashArray.map((h: string) => h.toLowerCase()),
]);
const OFFICIAL_FT_V3_TOKEN_CODEHASH = String(FROZEN_FT_V3_CODEHASHES.tokenCodeHash || '').toLowerCase();

function hash160Hex(buf: Buffer): string {
  return mvc.crypto.Hash.sha256ripemd160(buf).toString('hex').toLowerCase();
}

/**
 * Locate the OP_RETURN (0x6a) separator byte inside a stateful sCrypt locking
 * script using proper Bitcoin Script chunk parsing so 0x6a bytes embedded inside
 * pushdata operands are never mistaken for OP_RETURN.
 */
function findCodeOpReturnOffset(scriptBuf: Buffer): number {
  let pos = 0;
  while (pos < scriptBuf.length) {
    const op = scriptBuf[pos];
    if (op === 0x6a) {
      return pos;
    }
    if (op >= 0x01 && op <= 0x4b) {
      pos += 1 + op;
    } else if (op === 0x4c) {
      if (pos + 2 > scriptBuf.length) return -1;
      pos += 2 + scriptBuf[pos + 1];
    } else if (op === 0x4d) {
      if (pos + 3 > scriptBuf.length) return -1;
      pos += 3 + scriptBuf.readUInt16LE(pos + 1);
    } else if (op === 0x4e) {
      if (pos + 5 > scriptBuf.length) return -1;
      pos += 5 + scriptBuf.readUInt32LE(pos + 1);
    } else {
      pos += 1;
    }
  }
  return -1;
}

function isTrivialOrPaddedDirectPaymentScript(scriptBuf: Buffer): boolean {
  if (scriptBuf.length === 0) return true;
  // Standard P2PKH / P2SH / P2PK
  if (
    (scriptBuf.length === 25 && scriptBuf[0] === 0x76 && scriptBuf[1] === 0xa9 && scriptBuf[2] === 0x14 && scriptBuf[23] === 0x88 && scriptBuf[24] === 0xac)
    || (scriptBuf.length === 23 && scriptBuf[0] === 0xa9 && scriptBuf[1] === 0x14 && scriptBuf[22] === 0x87)
    || (scriptBuf.length === 35 && scriptBuf[0] === 0x21 && scriptBuf[34] === 0xac)
    || (scriptBuf.length === 67 && scriptBuf[0] === 0x41 && scriptBuf[66] === 0xac)
  ) {
    return true;
  }
  // Bare multisig: OP_m <pubkeys...> OP_n OP_CHECKMULTISIG(VERIFY)
  const lastOp = scriptBuf[scriptBuf.length - 1];
  if (lastOp === 0xae || lastOp === 0xaf) {
    return true;
  }
  // Leading OP_NOP / OP_TRUE / OP_1..OP_16 / OP_1NEGATE padding or anyone-can-spend
  const firstOp = scriptBuf[0];
  if (
    firstOp === 0x61 // OP_NOP
    || firstOp === 0xb0 // OP_NOP1
    || (firstOp >= 0xb3 && firstOp <= 0xb9) // OP_NOP4..OP_NOP10
    || firstOp === 0x51 // OP_TRUE / OP_1
    || firstOp === 0x4f // OP_1NEGATE
  ) {
    return true;
  }
  return false;
}

function tryInspectMcp02FtV3Script(scriptBuf: Buffer): { tokenAddressHex: string } | null {
  try {
    const codeHash = String(mcp02TokenProto.getContractCodeHash(scriptBuf) || '').toLowerCase();
    if (codeHash !== OFFICIAL_FT_V3_TOKEN_CODEHASH) {
      return null;
    }
    const tokenAddressHex = String(mcp02TokenProto.getTokenAddress(scriptBuf) || '').toLowerCase();
    if (!/^[0-9a-f]{40}$/.test(tokenAddressHex)) {
      return null;
    }
    return { tokenAddressHex };
  } catch {
    return null;
  }
}

/**
 * Determine whether a non-self output script is an external direct-payment or
 * unauthorized transfer script (forbidden under `orderbook-maker` mandates).
 *
 * Unlike a naive 25-byte P2PKH deny-list, this enforces an allow-list for
 * maker-safe contract outputs so padded P2PKH (`OP_NOP` + P2PKH), bare
 * multisig, `OP_TRUE`, arbitrary attacker scripts, and MCP02 FT v3 transfers
 * paying an external party are all classified as external payments and blocked
 * under `orderbook-maker` (`allowExternalP2pkh: false`).
 */
function isExternalOrUnauthorizedMakerScript(
  scriptBuf: Buffer,
  ownP2pkh: Buffer,
  ownHash160: Buffer,
  ownHash160Hex: string,
  batchContractHashes: Set<string>,
): boolean {
  if (scriptBuf.equals(ownP2pkh)) {
    return false;
  }
  if (isTrivialOrPaddedDirectPaymentScript(scriptBuf)) {
    return true;
  }

  // 1. Official MCP02 FT v3 token outputs: under orderbook-maker, tokens may ONLY
  //    remain owned by this wallet (`ownHash160`) or lock into a verified
  //    maker-bound Orderbook contract output in the same signing batch.
  const ftInfo = tryInspectMcp02FtV3Script(scriptBuf);
  if (ftInfo) {
    if (ftInfo.tokenAddressHex === ownHash160Hex || batchContractHashes.has(ftInfo.tokenAddressHex)) {
      return false;
    }
    return true;
  }

  // 2. Require stateful contract layout: >= 80 bytes with a real OP_RETURN state
  //    separator after >= 20 bytes of executable contract bytecode.
  const opReturnPos = findCodeOpReturnOffset(scriptBuf);
  if (scriptBuf.length < 80 || opReturnPos < 20) {
    return true;
  }

  // 3. Official MetaContract FT transfer/unlock check helper contracts.
  const codePartHash = hash160Hex(scriptBuf.subarray(0, opReturnPos));
  if (OFFICIAL_FT_HELPER_CODEHASHES.has(codePartHash)) {
    return false;
  }

  // 4. Stateful Orderbook / MetaContract escrow outputs must bind the maker's
  //    own 20-byte hash160 inside the script so arbitrary third-party contracts
  //    cannot siphon SPACE or FT under an orderbook-maker mandate.
  if (!scriptBuf.includes(ownHash160)) {
    return true;
  }

  return false;
}

function collectVerifiedMakerContractHashes(
  uniqueTxs: mvc.Transaction[],
  ownP2pkh: Buffer,
  ownHash160: Buffer,
): Set<string> {
  const hashes = new Set<string>();
  for (const tx of uniqueTxs) {
    if (!Array.isArray(tx.outputs)) continue;
    for (const output of tx.outputs) {
      const scriptBuf = output?.script?.toBuffer?.();
      if (!scriptBuf || scriptBuf.equals(ownP2pkh)) continue;
      if (isOpReturnScript(scriptBuf) || isTrivialOrPaddedDirectPaymentScript(scriptBuf)) continue;
      if (tryInspectMcp02FtV3Script(scriptBuf)) continue;
      // Only substantial stateful contracts (>= 500 bytes) that bind ownHash160
      // may serve as contract-owned FT escrow recipients in the same batch.
      const opReturnPos = findCodeOpReturnOffset(scriptBuf);
      if (scriptBuf.length >= 500 && opReturnPos >= 200 && scriptBuf.includes(ownHash160)) {
        hashes.add(hash160Hex(scriptBuf));
        hashes.add(hash160Hex(scriptBuf.subarray(0, opReturnPos)));
      }
    }
  }
  return hashes;
}

function readOutputSatoshisBigInt(output: mvc.Transaction.Output, label: string): bigint {
  const bnVal = (output as unknown as { _satoshisBN?: { toString(base?: number): string } })._satoshisBN;
  if (bnVal && typeof bnVal.toString === 'function') {
    const text = bnVal.toString(10);
    if (!/^\d+$/.test(text)) {
      throw new Error(`${label} has an invalid satoshis value; session-scoped signing is refused`);
    }
    return BigInt(text);
  }
  const num = output.satoshis;
  if (typeof num !== 'number' || !Number.isSafeInteger(num) || num < 0) {
    throw new Error(`${label} has an invalid satoshis value; session-scoped signing is refused`);
  }
  return BigInt(num);
}

/**
 * Inspect all unique transactions in a session-scoped signing batch to measure
 * actual non-self SPACE outflows and detect direct external-address payments.
 *
 * Deduplicating by `txHex` ensures multi-input signing on the same transaction
 * never double-counts its outputs against an owner-approved mandate budget.
 */
export function inspectSessionScopedMvcOutputs(
  requests: Array<{ txHex: string; prefix: string; tx: mvc.Transaction }>,
  walletAddress: string,
): SessionScopedMvcOutputInspection {
  const ownP2pkh = mvc.Script.buildPublicKeyHashOut(walletAddress).toBuffer();
  const ownHash160 = ownP2pkh.subarray(3, 23);
  const ownHash160Hex = ownHash160.toString('hex').toLowerCase();
  const seenTxHex = new Set<string>();
  const uniqueRequests: Array<{ txHex: string; prefix: string; tx: mvc.Transaction }> = [];
  for (const req of requests) {
    const canonicalHex = req.txHex.toLowerCase();
    if (seenTxHex.has(canonicalHex)) continue;
    seenTxHex.add(canonicalHex);
    uniqueRequests.push(req);
  }
  const batchContractHashes = collectVerifiedMakerContractHashes(
    uniqueRequests.map((r) => r.tx),
    ownP2pkh,
    ownHash160,
  );
  let hasNonSelfOutputs = false;
  let hasExternalP2pkh = false;
  let nonSelfOutflowSats = 0n;
  let nonSelfTxCount = 0;
  let firstBlockedDetail: SessionScopedMvcOutputInspection['firstBlockedDetail'];

  for (const req of uniqueRequests) {
    const { tx, prefix } = req;
    if (!Array.isArray(tx.outputs) || tx.outputs.length === 0) {
      throw new Error(`${prefix}.txHex has no outputs; session-scoped signing is refused`);
    }

    let txHasNonSelf = false;
    for (let i = 0; i < tx.outputs.length; i += 1) {
      const output = tx.outputs[i];
      const scriptBuf = output?.script?.toBuffer?.();
      if (!scriptBuf) {
        throw new Error(`${prefix}.txHex output ${i} has an unreadable script; session-scoped signing is refused`);
      }
      const outSats = readOutputSatoshisBigInt(output, `${prefix}.txHex output ${i}`);
      if (scriptBuf.equals(ownP2pkh)) {
        continue;
      }
      if (isOpReturnScript(scriptBuf) && outSats === 0n) {
        continue;
      }

      txHasNonSelf = true;
      hasNonSelfOutputs = true;
      nonSelfOutflowSats += outSats;
      const isExtPay = isExternalOrUnauthorizedMakerScript(
        scriptBuf,
        ownP2pkh,
        ownHash160,
        ownHash160Hex,
        batchContractHashes,
      );
      if (isExtPay) {
        hasExternalP2pkh = true;
      }
      if (!firstBlockedDetail) {
        firstBlockedDetail = { prefix, outputIndex: i, isExternalP2pkh: isExtPay };
      }
    }

    if (txHasNonSelf) {
      nonSelfTxCount += 1;
    }
  }

  return {
    hasNonSelfOutputs,
    hasExternalP2pkh,
    nonSelfOutflowSats,
    nonSelfTxCount,
    ...(firstBlockedDetail ? { firstBlockedDetail } : {}),
  };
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
    // Session-scoped callers are only ever handed signatures they cannot use
    // to mutate the inspected outputs. SIGHASH_NONE/SINGLE leave outputs
    // uncommitted (or only the same-index output committed), so a signed
    // self-return tx could be rewritten post-signing to pay a third party.
    // Restrict session-scoped signing to SIGHASH_ALL (with or without
    // ANYONECANPAY, which still commits the complete output set).
    if (sessionScoped && (sigtype & 0x1f) !== mvc.crypto.Signature.SIGHASH_ALL) {
      throw new Error(
        `${prefix}.sigtype (${sigtype}) is not allowed for session-scoped signing: ` +
        'outputs must be fully committed (use SIGHASH_ALL | SIGHASH_FORKID)',
      );
    }

    validateExpectedAddress(item.address, walletAddress, `${prefix}.address`, metabotId);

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
      txHex,
      prefix,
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
  mandateToken?: string;
  mandateAssetKey?: string;
  mandateGate?: FtMandateGate;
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

  // Enforce session-scoped output boundaries before touching key material.
  let sessionInspection: SessionScopedMvcOutputInspection | null = null;
  const trimmedMandateToken =
    typeof params.mandateToken === 'string' ? params.mandateToken.trim() : '';
  if (params.sessionScoped === true) {
    sessionInspection = inspectSessionScopedMvcOutputs(normalized, walletAddress);
    if (sessionInspection.hasNonSelfOutputs && !trimmedMandateToken) {
      const detail = sessionInspection.firstBlockedDetail;
      const prefix = detail?.prefix ?? 'sign_requests[0]';
      const outputIndex = detail?.outputIndex ?? 0;
      throw new SessionScopedMandateRequiredError(
        `${prefix}.txHex output ${outputIndex} does not return to the bound MetaBot address: ` +
        'session-scoped sign-inputs may only sign transactions paying the bound address (or OP_RETURN data). ' +
        'External transfers require interactive owner confirmation via the wallet_transfer tool ' +
        'or an owner-approved Orderbook V3 mandate_token via POST /api/idbots/commerce/ft-mandate-confirm.',
      );
    }
  }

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

  // Consume mandate budget only after every structural and key check passes,
  // and roll it back if ECDSA signing throws unexpectedly.
  let mandateResult: ConsumeFtMandateResult | undefined;
  const gate = params.mandateGate ?? defaultFtMandateGate;
  if (params.sessionScoped === true && sessionInspection?.hasNonSelfOutputs) {
    if (!Number.isInteger(params.metabotId) || (params.metabotId ?? 0) <= 0) {
      throw new Error('metabot_id must be a positive integer when consuming a signing mandate');
    }
    mandateResult = gate.consumeOrderbookSignMandate({
      mandateToken: trimmedMandateToken,
      metabotId: params.metabotId!,
      nonSelfOutflowSats: sessionInspection.nonSelfOutflowSats,
      txCount: sessionInspection.nonSelfTxCount,
      hasExternalP2pkh: sessionInspection.hasExternalP2pkh,
      ...(params.mandateAssetKey ? { assetKey: params.mandateAssetKey } : {}),
    });
  }

  let signatures: MvcSignInputSignature[];
  try {
    signatures = normalized.map((req, idx) => {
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
  } catch (err) {
    if (mandateResult && sessionInspection) {
      gate.rollbackMandate(
        trimmedMandateToken,
        sessionInspection.nonSelfOutflowSats,
        sessionInspection.nonSelfTxCount,
      );
    }
    throw err;
  }

  return {
    address: walletAddress,
    publicKey: publicKeyHex,
    signatures,
    ...(mandateResult ? { mandate: mandateResult } : {}),
  };
}

export async function signMetabotMvcInputs(
  store: MetabotStore,
  params: {
    metabotId: unknown;
    signRequests: unknown;
    address?: unknown;
    sessionScoped?: boolean;
    mandateToken?: string;
    mandateAssetKey?: string;
    mandateGate?: FtMandateGate;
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
    mandateToken: params.mandateToken,
    mandateAssetKey: params.mandateAssetKey,
    mandateGate: params.mandateGate,
  });
}
