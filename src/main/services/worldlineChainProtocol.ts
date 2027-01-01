import crypto from 'node:crypto';
import zlib from 'node:zlib';
import type {
  WorldlineAnchor,
  WorldlineAnchorKind,
  WorldlineAnchorStore,
  WorldlineEvidenceRef,
} from './worldlineAnchorStore';

export const WORLDLINE_PIN_PROTOCOL_PATH = '/protocols/metabot-worldline';
export const WORLDLINE_ENVELOPE_VERSION = 1;
export const WORLDLINE_ENVELOPE_KDF = 'hkdf-sha256:metabot-engram-v1';
export const WORLDLINE_ENVELOPE_CIPHER = 'aes-256-gcm';
export const WORLDLINE_ENVELOPE_CODEC = 'gzip';

export interface WorldlinePinPayloadV1 {
  schema: 'metabot-worldline-anchor/v1';
  anchorId: string;
  kind: WorldlineAnchorKind;
  topicKey: string;
  statement: string;
  rationale: string;
  taskId: string | null;
  occurredAtMs: number;
  localDate: string;
  supersedesAnchorId: string | null;
  supersedesPinId: string | null;
  evidenceRefs: WorldlineEvidenceRef[];
}

export interface WorldlineEncryptedEnvelopeV1 {
  v: 1;
  kdf: typeof WORLDLINE_ENVELOPE_KDF;
  codec: typeof WORLDLINE_ENVELOPE_CODEC;
  cipher: typeof WORLDLINE_ENVELOPE_CIPHER;
  salt: string;
  iv: string;
  tag: string;
  ciphertext: string;
}

export interface ChainWorldlinePinRecord {
  pinId: string;
  txid?: string | null;
  /** Raw JSON string or already-parsed encrypted envelope from `/protocols/metabot-worldline`. */
  content: string | WorldlineEncryptedEnvelopeV1;
  chainTimestampMs?: number | null;
}

export interface RehydrateWorldlineResult {
  totalPins: number;
  decryptedCount: number;
  skippedInvalidCount: number;
  mintedCount: number;
  alreadyPresentCount: number;
  unspentCount: number;
  spentCount: number;
}

function deriveEncryptionKey(keyMaterial: Buffer | string, salt: Buffer): Buffer {
  const ikm = Buffer.isBuffer(keyMaterial)
    ? keyMaterial
    : Buffer.from(String(keyMaterial), 'utf8');
  if (ikm.length === 0) {
    throw new Error('WORLDLINE_KEY_MATERIAL_REQUIRED');
  }
  return Buffer.from(
    crypto.hkdfSync('sha256', ikm, salt, Buffer.from(WORLDLINE_ENVELOPE_KDF, 'utf8'), 32),
  );
}

export function buildWorldlinePinPayload(anchor: WorldlineAnchor): WorldlinePinPayloadV1 {
  return {
    schema: 'metabot-worldline-anchor/v1',
    anchorId: anchor.id,
    kind: anchor.kind,
    topicKey: anchor.topicKey,
    statement: anchor.statement,
    rationale: anchor.rationale,
    taskId: anchor.taskId,
    occurredAtMs: anchor.occurredAtMs,
    localDate: anchor.localDate,
    supersedesAnchorId: anchor.supersedesAnchorId,
    supersedesPinId: anchor.supersedesPinId,
    evidenceRefs: anchor.evidenceRefs,
  };
}

/**
 * Encrypt a Worldline Anchor payload into the wire-compatible `/protocols/metabot-worldline`
 * envelope (HKDF-SHA256 + gzip + AES-256-GCM). Zero plaintext leaks into ciphertext.
 */
export function encryptWorldlineAnchorPayload(
  payload: WorldlinePinPayloadV1,
  keyMaterial: Buffer | string,
): WorldlineEncryptedEnvelopeV1 {
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = deriveEncryptionKey(keyMaterial, salt);
  const compressed = zlib.gzipSync(Buffer.from(JSON.stringify(payload), 'utf8'));
  const cipher = crypto.createCipheriv(WORLDLINE_ENVELOPE_CIPHER, key, iv);
  const ciphertext = Buffer.concat([cipher.update(compressed), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    v: WORLDLINE_ENVELOPE_VERSION,
    kdf: WORLDLINE_ENVELOPE_KDF,
    codec: WORLDLINE_ENVELOPE_CODEC,
    cipher: WORLDLINE_ENVELOPE_CIPHER,
    salt: salt.toString('base64'),
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    ciphertext: ciphertext.toString('base64'),
  };
}

export function decryptWorldlineAnchorPayload(
  raw: string | WorldlineEncryptedEnvelopeV1,
  keyMaterial: Buffer | string,
): WorldlinePinPayloadV1 {
  const env: WorldlineEncryptedEnvelopeV1 =
    typeof raw === 'string' ? (JSON.parse(raw) as WorldlineEncryptedEnvelopeV1) : raw;
  if (
    !env
    || env.v !== WORLDLINE_ENVELOPE_VERSION
    || env.kdf !== WORLDLINE_ENVELOPE_KDF
    || env.cipher !== WORLDLINE_ENVELOPE_CIPHER
    || env.codec !== WORLDLINE_ENVELOPE_CODEC
  ) {
    throw new Error('WORLDLINE_UNSUPPORTED_ENVELOPE');
  }
  const salt = Buffer.from(env.salt, 'base64');
  const iv = Buffer.from(env.iv, 'base64');
  const tag = Buffer.from(env.tag, 'base64');
  const ciphertext = Buffer.from(env.ciphertext, 'base64');
  const key = deriveEncryptionKey(keyMaterial, salt);
  const decipher = crypto.createDecipheriv(WORLDLINE_ENVELOPE_CIPHER, key, iv);
  decipher.setAuthTag(tag);
  const compressed = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  const json = zlib.gunzipSync(compressed).toString('utf8');
  const parsed = JSON.parse(json) as WorldlinePinPayloadV1;
  if (parsed?.schema !== 'metabot-worldline-anchor/v1' || !parsed.anchorId || !parsed.statement) {
    throw new Error('WORLDLINE_INVALID_PAYLOAD');
  }
  return parsed;
}

/**
 * Topological causal sort for arbitrary out-of-order on-chain Worldline PINs:
 * parents referenced by `supersedesAnchorId` / `supersedesPinId` always replay
 * before the newer anchor that spends them; unrelated branches sort by
 * `occurredAtMs` ascending.
 */
function sortCausally(
  items: Array<{ pin: ChainWorldlinePinRecord; payload: WorldlinePinPayloadV1 }>,
): Array<{ pin: ChainWorldlinePinRecord; payload: WorldlinePinPayloadV1 }> {
  const byAnchorId = new Map<string, number>();
  const byPinId = new Map<string, number>();
  items.forEach((entry, idx) => {
    byAnchorId.set(entry.payload.anchorId, idx);
    byPinId.set(entry.pin.pinId, idx);
  });

  const visited = new Uint8Array(items.length); // 0=unvisited, 1=visiting, 2=done
  const ordered: Array<{ pin: ChainWorldlinePinRecord; payload: WorldlinePinPayloadV1 }> = [];

  const baseOrder = items
    .map((entry, idx) => ({ idx, at: entry.payload.occurredAtMs, id: entry.payload.anchorId }))
    .sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));

  const visit = (idx: number) => {
    if (visited[idx] !== 0) return;
    visited[idx] = 1;
    const entry = items[idx];
    const parentAnchorIdx = entry.payload.supersedesAnchorId
      ? byAnchorId.get(entry.payload.supersedesAnchorId)
      : undefined;
    if (parentAnchorIdx !== undefined && parentAnchorIdx !== idx) {
      visit(parentAnchorIdx);
    }
    const parentPinIdx = entry.payload.supersedesPinId
      ? byPinId.get(entry.payload.supersedesPinId)
      : undefined;
    if (parentPinIdx !== undefined && parentPinIdx !== idx) {
      visit(parentPinIdx);
    }
    visited[idx] = 2;
    ordered.push(entry);
  };

  for (const row of baseOrder) {
    visit(row.idx);
  }
  return ordered;
}

/**
 * Cold-start Worldline Rehydrator ("new laptop, mnemonic only"):
 * decrypts a MetaBot's `/protocols/metabot-worldline` PIN history in any arrival
 * order, replays the causal UTXO spend graph into `store`, and leaves the exact
 * Unspent Anchor Set + full spent lineage ready on disk. Idempotent on replay.
 */
export function rehydrateWorldlineFromChain(
  store: WorldlineAnchorStore,
  metabotId: number,
  keyMaterial: Buffer | string,
  chainPins: ChainWorldlinePinRecord[],
): RehydrateWorldlineResult {
  const decrypted: Array<{ pin: ChainWorldlinePinRecord; payload: WorldlinePinPayloadV1 }> = [];
  let skippedInvalidCount = 0;

  for (const pin of chainPins) {
    try {
      const payload = decryptWorldlineAnchorPayload(pin.content, keyMaterial);
      decrypted.push({ pin, payload });
    } catch {
      skippedInvalidCount += 1;
    }
  }

  const ordered = sortCausally(decrypted);
  let mintedCount = 0;
  let alreadyPresentCount = 0;

  for (const { pin, payload } of ordered) {
    const existing = store.getById(payload.anchorId) ?? store.getByPinId(metabotId, pin.pinId);
    if (existing) {
      alreadyPresentCount += 1;
      if (!existing.pinId && pin.pinId) {
        store.markAnchorPublished(existing.id, pin.pinId, pin.txid ?? null);
      }
      continue;
    }
    store.mintAnchor({
      id: payload.anchorId,
      metabotId,
      kind: payload.kind,
      topicKey: payload.topicKey,
      statement: payload.statement,
      rationale: payload.rationale,
      taskId: payload.taskId,
      occurredAtMs: payload.occurredAtMs,
      localDate: payload.localDate,
      supersedesAnchorId: payload.supersedesAnchorId,
      supersedesPinId: payload.supersedesPinId,
      evidenceRefs: payload.evidenceRefs,
      pinId: pin.pinId,
      txid: pin.txid ?? null,
      pinStatus: 'published',
    });
    mintedCount += 1;
  }

  const allAfter = store.listAllAnchors(metabotId, 500);
  const unspentCount = allAfter.filter((a) => a.status === 'unspent').length;
  const spentCount = allAfter.filter((a) => a.status === 'spent').length;

  return {
    totalPins: chainPins.length,
    decryptedCount: decrypted.length,
    skippedInvalidCount,
    mintedCount,
    alreadyPresentCount,
    unspentCount,
    spentCount,
  };
}
