/**
 * On-chain MetaBot PIN Engram Protocol (`/protocols/metabot-engram`).
 *
 * Each published Engram PIN is an immutable, timestamped neuron in a MetaBot's
 * continuous blockchain worldline:
 *
 *   - Plaintext structural header (safe for indexers & worldline traversal):
 *     `v`, `kind`, `layer`, `prevPinId`, `refs[]`, `occurredAt`, `period`,
 *     `contentHash`, `cipher`, `kdf`, `encoding`
 *   - Authenticated encrypted cognitive body (`payloadEnc`):
 *     `base64(nonce(12) || tag(16) || AES-256-GCM(gzip(canonicalJson(body))))`
 *
 * Key derivation is deterministic from the owner's (or fallback bot's) BIP-39
 * mnemonic + GlobalMetaID via HKDF-SHA256, so any device with the mnemonic can
 * decrypt and reconstruct the full cognitive graph without leaking private
 * thoughts on-chain.
 *
 * Pure module: no Electron imports, directly unit-testable.
 */

import { createHash, hkdfSync } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import { mnemonicToSeedSync } from '@scure/bip39';
import {
  canonicalJson,
  decryptBytes,
  encryptBytes,
} from './chainBackupCrypto';
import type { EngramMemoryLayer, EngramNodeKind } from '../engramStore';

export const ENGRAM_PIN_PATH = '/protocols/metabot-engram';
export const ENGRAM_PIN_VERSION = 1;
export const ENGRAM_PIN_CIPHER = 'aes-256-gcm';
export const ENGRAM_PIN_KDF = 'hkdf-sha256:metabot-engram-v1';
export const ENGRAM_PIN_ENCODING = 'gzip';
export const ENGRAM_PIN_MAX_REFS = 16;

const ENGRAM_KDF_SALT_PREFIX = 'idbots-engram-v1:';
const ENGRAM_KDF_INFO = 'metabot-engram-key';
const ENGRAM_KEY_BYTES = 32;

export interface EngramPinPlaintextBody {
  nodeId: string;
  title: string;
  summary: string;
  synapses: Array<{
    targetNodeId: string;
    targetPinId: string | null;
    edgeKind: string;
    weight: number;
    rationale: string | null;
  }>;
  meta?: Record<string, unknown>;
}

export interface EngramPinEnvelope {
  v: typeof ENGRAM_PIN_VERSION;
  kind: EngramNodeKind;
  layer: EngramMemoryLayer;
  prevPinId: string | null;
  refs: string[];
  occurredAt: number;
  period?: { from: number; to: number };
  contentHash: string;
  cipher: typeof ENGRAM_PIN_CIPHER;
  kdf: typeof ENGRAM_PIN_KDF;
  encoding: typeof ENGRAM_PIN_ENCODING;
  keyScope: 'owner' | 'bot';
  payloadEnc: string;
}

/** Deterministic 32-byte encryption key from BIP-39 mnemonic + GlobalMetaID. */
export function deriveEngramKey(mnemonic: string, globalMetaId: string): Buffer {
  const normalized = mnemonic.trim().toLowerCase().replace(/\s+/g, ' ');
  if (!normalized) {
    throw new Error('deriveEngramKey requires a non-empty mnemonic');
  }
  const seed = mnemonicToSeedSync(normalized);
  const salt = `${ENGRAM_KDF_SALT_PREFIX}${globalMetaId.trim()}`;
  const derived = hkdfSync('sha256', Buffer.from(seed), Buffer.from(salt, 'utf8'), ENGRAM_KDF_INFO, ENGRAM_KEY_BYTES);
  return Buffer.from(derived);
}

/** Build a privacy-preserving on-chain Engram PIN JSON envelope. */
export function buildEncryptedEngramEnvelope(input: {
  key: Buffer;
  keyScope: 'owner' | 'bot';
  kind: EngramNodeKind;
  layer: EngramMemoryLayer;
  prevPinId: string | null;
  refs: readonly string[];
  occurredAt: number;
  period?: { from: number; to: number };
  body: EngramPinPlaintextBody;
}): EngramPinEnvelope {
  const canonicalBody = canonicalJson(input.body);
  const contentHash = createHash('sha256').update(canonicalBody, 'utf8').digest('hex');
  const compressed = gzipSync(Buffer.from(canonicalBody, 'utf8'));
  const encrypted = encryptBytes(input.key, compressed);

  const uniqueRefs = [...new Set(
    input.refs
      .map((ref) => String(ref ?? '').trim())
      .filter((ref) => Boolean(ref) && ref !== input.prevPinId),
  )].slice(0, ENGRAM_PIN_MAX_REFS);

  return {
    v: ENGRAM_PIN_VERSION,
    kind: input.kind,
    layer: input.layer,
    prevPinId: input.prevPinId?.trim() || null,
    refs: uniqueRefs,
    occurredAt: Math.floor(input.occurredAt),
    ...(input.period ? { period: input.period } : {}),
    contentHash,
    cipher: ENGRAM_PIN_CIPHER,
    kdf: ENGRAM_PIN_KDF,
    encoding: ENGRAM_PIN_ENCODING,
    keyScope: input.keyScope,
    payloadEnc: encrypted.toString('base64'),
  };
}

/** Decrypt and verify an on-chain Engram PIN envelope. Throws on wrong key or tamper. */
export function decryptEngramEnvelope(
  key: Buffer,
  envelope: EngramPinEnvelope,
): EngramPinPlaintextBody {
  if (envelope.v !== ENGRAM_PIN_VERSION || envelope.cipher !== ENGRAM_PIN_CIPHER) {
    throw new Error(`Unsupported Engram envelope version/cipher: v=${String(envelope.v)} cipher=${String(envelope.cipher)}`);
  }
  const encrypted = Buffer.from(envelope.payloadEnc, 'base64');
  const compressed = decryptBytes(key, encrypted);
  const jsonText = gunzipSync(compressed).toString('utf8');
  const actualHash = createHash('sha256').update(jsonText, 'utf8').digest('hex');
  if (envelope.contentHash && actualHash !== envelope.contentHash) {
    throw new Error('Engram payload contentHash mismatch');
  }
  return JSON.parse(jsonText) as EngramPinPlaintextBody;
}
