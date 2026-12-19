/**
 * MetaFS uploader request signing (2026-12-19 uploader security hardening).
 *
 * Every write request to POST /api/v1/files/* must carry:
 *   X-MetaID-Address / X-MetaID-PublicKey / X-MetaID-Timestamp /
 *   X-MetaID-Nonce / X-MetaID-Signature
 * where the signature is a low-S secp256k1 ECDSA DER signature over
 * SHA256(canonical) and canonical is:
 *   METHOD + "\n" + PATH_WITH_QUERY + "\n" + TIMESTAMP + "\n" + NONCE + "\n" + HEX(SHA256(RAW_BODY))
 *
 * PATH_WITH_QUERY is the uploader-facing request URI: the public gateway
 * (e.g. https://file.metaid.io/metafile-uploader) strips its deployment prefix
 * before forwarding, so the uploader sees /api/v1/... and that is what must be
 * signed. RAW_BODY is the exact bytes sent on the wire, and each request
 * (including every multipart part) uses a fresh timestamp + nonce.
 */

import { createHash, randomBytes } from 'crypto';
import { mvc } from 'meta-contract';
import { getMvcWalletFromPath } from './metabotWalletService';

const DEFAULT_MVC_WALLET_PATH = "m/44'/10001'/0'/0/0";
const METAFS_API_PATH_PREFIX = '/api/v1/';
const AUTH_NONCE_BYTES = 16;
const VISIBLE_ASCII_NONCE_RE = /^[\x21-\x7e]{8,128}$/;

/** storageKey from a completed multipart session must be used within 1 hour; guard with a 5-minute margin. */
export const METAFS_STORAGE_KEY_MAX_AGE_MS = 55 * 60 * 1000;

export const EMPTY_BODY_SHA256 =
  'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

export const METAFS_AUTH_HEADER_NAMES = [
  'X-MetaID-Address',
  'X-MetaID-PublicKey',
  'X-MetaID-Timestamp',
  'X-MetaID-Nonce',
  'X-MetaID-Signature',
] as const;

export interface MetaFsJsonEnvelope<T> {
  code?: number;
  message?: string;
  data?: T;
}

export interface MetaFsRequestSignRequest {
  method: string;
  url: string;
  body?: Buffer | Uint8Array | string | null;
  timestamp?: number;
  nonce?: string;
}

export interface MetaFsRequestSigner {
  /** MVC P2PKH address derived from the signing key. */
  address: string;
  /** 33-byte compressed secp256k1 public key hex. */
  publicKey: string;
  signRequest(input: MetaFsRequestSignRequest): Record<string, string>;
}

export interface CreateMetaFsRequestSignerInput {
  mnemonic: string;
  walletPath?: string | null;
  /** Expected MVC address; the signer refuses to sign when the wallet derives a different address. */
  address: string;
}

export function sha256Hex(data: Buffer | Uint8Array | string): string {
  const bytes = typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data);
  return createHash('sha256').update(bytes).digest('hex');
}

export function createMetaFsRequestNonce(): string {
  return randomBytes(AUTH_NONCE_BYTES).toString('hex');
}

export function extractMetaFsPathWithQuery(url: string): string {
  const parsed = new URL(String(url || ''), 'http://localhost');
  const pathname = parsed.pathname || '/';
  // Gateways (nginx /metafile-uploader/) strip their deployment prefix before
  // forwarding; the uploader verifies the relative API path it actually sees.
  const apiIndex = pathname.indexOf(METAFS_API_PATH_PREFIX);
  const signedPathname = apiIndex >= 0 ? pathname.slice(apiIndex) : pathname;
  return `${signedPathname}${parsed.search}`;
}

export function buildMetaFsCanonicalString(input: {
  method: string;
  pathWithQuery: string;
  timestamp: number;
  nonce: string;
  bodyHashHex: string;
}): string {
  return [
    String(input.method || '').trim().toUpperCase(),
    input.pathWithQuery,
    String(input.timestamp),
    input.nonce,
    input.bodyHashHex,
  ].join('\n');
}

/**
 * Derive the MVC signing key from the bot wallet mnemonic + path (honoring the
 * 236 coin segment for legacy-NFT identities) and make sure it matches the
 * address that will be sent in the X-MetaID-Address header / request body.
 */
export async function createMetaFsRequestSigner(
  input: CreateMetaFsRequestSignerInput,
): Promise<MetaFsRequestSigner> {
  const mnemonic = String(input?.mnemonic || '').trim();
  if (!mnemonic) {
    throw new Error('MetaFS request signing requires the wallet mnemonic');
  }
  const expectedAddress = String(input?.address || '').trim();
  if (!expectedAddress) {
    throw new Error('MetaFS request signing requires the signer address');
  }
  const walletPath = String(input?.walletPath || '').trim() || DEFAULT_MVC_WALLET_PATH;
  const wallet = await getMvcWalletFromPath(mnemonic, walletPath);
  const derivedAddress = String(wallet.getAddress() || '').trim();
  if (!derivedAddress || derivedAddress !== expectedAddress) {
    throw new Error(
      `MetaFS signer address mismatch: wallet derives ${derivedAddress || '<empty>'} but the upload addresses ${expectedAddress}`,
    );
  }
  const privateKey = mvc.PrivateKey.fromWIF(wallet.getPrivateKey());
  const publicKey = Buffer.from(privateKey.toPublicKey().toBuffer()).toString('hex');
  const walletPublicKey = Buffer.from(wallet.getPublicKey()).toString('hex');
  if (publicKey !== walletPublicKey) {
    throw new Error('MetaFS signer public key does not match the derived wallet key');
  }

  return {
    address: derivedAddress,
    publicKey,
    signRequest(signInput: MetaFsRequestSignRequest): Record<string, string> {
      const method = String(signInput?.method || '').trim().toUpperCase();
      if (!method) {
        throw new Error('MetaFS request signing requires an HTTP method');
      }
      const url = String(signInput?.url || '').trim();
      if (!url) {
        throw new Error('MetaFS request signing requires a request URL');
      }
      const pathWithQuery = extractMetaFsPathWithQuery(url);
      const bodyBytes = signInput.body == null
        ? Buffer.alloc(0)
        : typeof signInput.body === 'string'
          ? Buffer.from(signInput.body, 'utf8')
          : Buffer.from(signInput.body);
      const timestamp = Number.isFinite(signInput.timestamp)
        ? Math.trunc(Number(signInput.timestamp))
        : Math.floor(Date.now() / 1000);
      const nonceValue = String(signInput.nonce || '').trim();
      if (nonceValue && !VISIBLE_ASCII_NONCE_RE.test(nonceValue)) {
        throw new Error('MetaFS request signing nonce must be 8-128 visible ASCII characters');
      }
      const nonce = nonceValue || createMetaFsRequestNonce();
      const canonical = buildMetaFsCanonicalString({
        method,
        pathWithQuery,
        timestamp,
        nonce,
        bodyHashHex: sha256Hex(bodyBytes),
      });
      const digest = createHash('sha256').update(Buffer.from(canonical, 'utf8')).digest();
      const signatureHex = mvc.crypto.ECDSA.sign(digest, privateKey).toDER().toString('hex');
      return {
        'X-MetaID-Address': derivedAddress,
        'X-MetaID-PublicKey': publicKey,
        'X-MetaID-Timestamp': String(timestamp),
        'X-MetaID-Nonce': nonce,
        'X-MetaID-Signature': signatureHex,
      };
    },
  };
}

export async function readMetaFsJsonEnvelope<T>(
  fetchImpl: typeof fetch,
  url: string,
  init?: RequestInit,
): Promise<T> {
  const response = await fetchImpl(url, init);
  const text = await response.text();
  let parsed: MetaFsJsonEnvelope<T> | null = null;
  if (text.trim()) {
    try {
      parsed = JSON.parse(text) as MetaFsJsonEnvelope<T>;
    } catch {
      parsed = null;
    }
  }
  if (!response.ok) {
    throw new Error(parsed?.message || text || `HTTP ${response.status}`);
  }
  if (parsed?.code != null && parsed.code !== 0) {
    throw new Error(parsed.message || 'MetaFS uploader request failed');
  }
  return (parsed?.data ?? (parsed as unknown)) as T;
}

/**
 * POST a JSON request to MetaFS with a fresh signature over the exact body
 * string that is handed to fetch.
 */
export async function postMetaFsJsonRequest<T>(input: {
  signer: MetaFsRequestSigner;
  url: string;
  payload: unknown;
  fetchImpl?: typeof fetch;
}): Promise<T> {
  const fetchImpl = input.fetchImpl ?? fetch;
  const body = JSON.stringify(input.payload);
  const headers = {
    'Content-Type': 'application/json',
    ...input.signer.signRequest({ method: 'POST', url: input.url, body }),
  };
  return readMetaFsJsonEnvelope<T>(fetchImpl, input.url, {
    method: 'POST',
    headers,
    body,
  });
}

/**
 * Guard against reusing a storageKey after the uploader's one-hour
 * multipart-complete window. Undefined completedAt (older callers / tests)
 * is treated as unguarded.
 */
export function assertMetaFsStorageKeyFresh(completedAt?: number, nowMs: number = Date.now()): void {
  if (completedAt == null) return;
  const completed = Number(completedAt);
  if (!Number.isFinite(completed) || completed <= 0) return;
  if (nowMs - completed > METAFS_STORAGE_KEY_MAX_AGE_MS) {
    throw new Error(
      'MetaFS storageKey expired: the multipart session completed more than 55 minutes ago; upload the file again',
    );
  }
}
