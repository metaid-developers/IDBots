import { randomBytes } from 'node:crypto';
import { fetchFromLocalOrFallback, fetchJsonWithFallbackOnMiss } from './localIndexerProxy';
import { resolveCreatePinFeeRate } from './feeRateStore';
import { resolveBroadcastTxResult } from '../libs/mvcSpend';
import { recordMvcSpentOutpoints } from './mvcSpendSessionState';
import type { MetabotStore } from '../metabotStore';
import { assertChainWriteAllowed } from '../libs/runtimeDataPaths';

/**
 * MRC-721 (pin-based MetaID NFT) service — the read/write layer behind the
 * `mrc721_*` agent tools. Distinct from the MetaContract (contract-based) NFT
 * stack in mvcNftService.ts: MRC-721 items are identified by pinid paths under
 * /nft/mrc721/{collectionName}/..., not genesis/codehash/tokenIndex.
 *
 * Protocol semantics (MetaSo MRC-721 issuer-only revision, 2026-11-07, see
 * metaso-p2p docs/mrc721-protocol-revision-issuer-only.md):
 *   - A collection_desc pin registers the album keyed by the
 *     (collectionName, issuer address) pair; its pinId is the collectionid —
 *     the album's identity. Collection names are NOT unique: two issuers'
 *     same-name albums are independent (like two ERC-721 contracts sharing a
 *     display name), and a duplicate desc by the same issuer is ignored.
 *   - Minting is issuer-only: a create pin under
 *     /nft/mrc721/{collectionName}/{itemPath} is indexed only into the
 *     same-name album whose collection_desc author minted it (supply-checked
 *     by the indexer); pins by anyone else are never collected.
 *   - item_desc pins backfill name/desc/cover/metadata per field (first
 *     write wins, issuer-gated to the item's album issuer).
 *   - Transfer is a PLAIN spend of the item pin's UTXO: the indexer keys new
 *     ownership on the FIRST tx input and takes the new owner from output 0 —
 *     so the transfer tx must spend the item outpoint as input 0 and pay the
 *     item value to the recipient at output 0.
 *
 * Reads follow the standard remote-first path: fetchFromLocalOrFallback —
 * local sqlite/P2P override (IDBOTS_MAN_P2P_LOCAL_BASE) when set, then the
 * MetaSo-P2P base (getMetasoApiBase, production https://so.metaid.io).
 * MetaSo has served the manapi byte-compatible /api/mrc721/* read surface
 * since 2026-11-05 (release 41eeebc; see metaso-p2p
 * docs/mrc721-nft-downstream-guide.md). Rollback = point the base back at
 * https://manapi.metaid.io.
 *
 * metaid value convention (the ONE deliberate divergence from manapi):
 * metaid/createMetaId/ownerMetaId carry GLOBAL metaids (IDAddress `id...`
 * format), not man-p2p's legacy sha256-hex. Never compare these fields
 * across the two bases or against persisted legacy values — key identities
 * by address or pinId (both unchanged and authoritative); treat legacy
 * metaids in old cached rows as display history only.
 */

export const MRC721_PATH_ROOT = '/nft/mrc721';
const MRC721_RESERVED_SEGMENTS = new Set(['collection_desc', 'item_desc']);

/** MVC/SPACE livenet addresses are base58 (start with 1, 20+ chars). */
export function isMvcAddress(value: string): boolean {
  return /^[1-9A-HJ-NP-Za-km-z]{20,}$/.test(value);
}

/** pinId convention: `<64-hex txid>i<output index>`, e.g. `abc…i0`. */
export function isMrc721PinId(value: string): boolean {
  return /^[0-9a-f]{64}i\d+$/.test(value);
}

// ---------------------------------------------------------------------------
// Content builders + validators (pure; shared by the service and the tools)
// ---------------------------------------------------------------------------

export const MRC721_FIELD_LIMITS = {
  collectionName: 64,
  itemPath: 64,
  name: 256,
  desc: 4096,
  website: 512,
  cover: 256,
  metadataSerialized: 16_384,
} as const;

/**
 * collectionName rules: `[a-z0-9-]`, must start alphanumeric, no `/`
 * (paths split on '/'), never the reserved op segments.
 */
export function validateMrc721CollectionName(rawName: unknown): string {
  const name = String(rawName ?? '').trim();
  if (!name) throw new Error('collection_name is required');
  if (name.length > MRC721_FIELD_LIMITS.collectionName) {
    throw new Error(`collection_name must be at most ${MRC721_FIELD_LIMITS.collectionName} characters`);
  }
  if (MRC721_RESERVED_SEGMENTS.has(name)) {
    throw new Error(`collection_name "${name}" is a reserved protocol segment`);
  }
  if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) {
    throw new Error('collection_name must be lowercase [a-z0-9-] and start with a letter or digit');
  }
  return name;
}

/**
 * itemPath rules: lowercase `[a-z0-9._-]`, starts alphanumeric, and its
 * lowercase form must never collide with collection_desc/item_desc — the
 * indexer dispatches the 4th path segment by lowercased name, so a reserved
 * itemPath would silently NOT mint.
 */
export function validateMrc721ItemPath(rawPath: unknown): string {
  const itemPath = String(rawPath ?? '').trim();
  if (!itemPath) throw new Error('item_path is required');
  if (itemPath.length > MRC721_FIELD_LIMITS.itemPath) {
    throw new Error(`item_path must be at most ${MRC721_FIELD_LIMITS.itemPath} characters`);
  }
  if (!/^[a-z0-9][a-z0-9._-]*$/.test(itemPath)) {
    throw new Error('item_path must be lowercase [a-z0-9._-] and start with a letter or digit');
  }
  if (MRC721_RESERVED_SEGMENTS.has(itemPath)) {
    throw new Error(`item_path "${itemPath}" is reserved (collection_desc/item_desc); pick another path`);
  }
  return itemPath;
}

export function validateMrc721TotalSupply(raw: unknown): number {
  const value = Number(raw);
  if (raw == null || raw === '') return -1;
  if (!Number.isInteger(value) || value < -1 || value > 1_000_000_000_000) {
    throw new Error('total_supply must be an integer in [-1, 1e12] (-1 = unlimited)');
  }
  return value;
}

export function validateMrc721RoyaltyRate(raw: unknown): number {
  const value = Number(raw);
  if (raw == null || raw === '') return 0;
  if (!Number.isInteger(value) || value < 0 || value > 20) {
    throw new Error('royalty_rate must be an integer percentage in [0, 20]');
  }
  return value;
}

function validateMrc721TextField(raw: unknown, field: string, limit: number): string | undefined {
  if (raw == null) return undefined;
  const text = typeof raw === 'string' ? raw.trim() : String(raw);
  if (!text) return undefined;
  if (text.length > limit) {
    throw new Error(`${field} must be at most ${limit} characters`);
  }
  return text;
}

/**
 * A metafile reference: a bare pinid gets the metafile:// prefix; anything
 * else (metafile://, https://) passes through unchanged.
 */
export function normalizeMrc721CoverUri(raw: unknown, field = 'cover'): string | undefined {
  const text = validateMrc721TextField(raw, field, MRC721_FIELD_LIMITS.cover);
  if (!text) return undefined;
  if (/^[0-9a-f]{64}i\d+$/.test(text)) return `metafile://${text}`;
  return text;
}

/**
 * Metadata wire form: always a JSON *string*. The protocol example writes
 * `"metadata": "<any data>"` and indexers type the item field as a string —
 * on MetaSo-P2P a JSON object in ONE item_desc ref fails the whole decode and
 * drops every ref of the pin (requirement R-F-11). Strings pass verbatim
 * (trimmed, never re-parsed); any other JSON value is serialized to its
 * compact JSON text. Absent or blank → undefined (the field is omitted).
 */
export function serializeMrc721Metadata(raw: unknown, field = 'metadata'): string | undefined {
  if (raw == null) return undefined;
  const serialized = typeof raw === 'string' ? raw.trim() : JSON.stringify(raw);
  if (!serialized) return undefined;
  if (serialized.length > MRC721_FIELD_LIMITS.metadataSerialized) {
    throw new Error(`${field} must serialize to at most ${MRC721_FIELD_LIMITS.metadataSerialized} characters`);
  }
  return serialized;
}

/**
 * collection_desc pin content. Fields absent from the input are omitted so
 * the indexer defaults apply (totalSupply -1 = unlimited, royaltyRate 0).
 */
export function buildMrc721CollectionDescContent(input: {
  name?: string;
  totalSupply?: number;
  royaltyRate?: number;
  desc?: string;
  website?: string;
  cover?: string;
  metadata?: unknown;
}): Record<string, unknown> {
  const content: Record<string, unknown> = {};
  const name = typeof input.name === 'string' ? input.name.trim() : input.name;
  const desc = typeof input.desc === 'string' ? input.desc.trim() : input.desc;
  const website = typeof input.website === 'string' ? input.website.trim() : input.website;
  const cover = typeof input.cover === 'string' ? input.cover.trim() : input.cover;
  if (name) content.name = name;
  if (input.totalSupply != null) content.totalSupply = input.totalSupply;
  if (input.royaltyRate != null) content.royaltyRate = input.royaltyRate;
  if (desc) content.desc = desc;
  if (website) content.website = website;
  if (cover) content.cover = cover;
  if (input.metadata != null) {
    const serialized = serializeMrc721Metadata(input.metadata);
    if (!serialized) throw new Error('metadata must not be empty when provided');
    content.metadata = serialized;
  }
  return content;
}

/** item_desc pin content: per-field first-write-wins backfill for item pins. */
export function buildMrc721ItemDescContent(items: Array<{
  pinid: string;
  name?: string;
  desc?: string;
  cover?: string;
  metadata?: unknown;
}>): { items: Array<Record<string, unknown>> } {
  if (!Array.isArray(items) || items.length === 0) {
    throw new Error('item_desc requires at least one item reference');
  }
  const refs = items.map((item) => {
    const ref: Record<string, unknown> = { pinid: String(item.pinid || '') };
    if (!ref.pinid) throw new Error('item_desc entries need a pinid');
    if (item.name) ref.name = item.name;
    if (item.desc) ref.desc = item.desc;
    if (item.cover) ref.cover = item.cover;
    const metadata = serializeMrc721Metadata(item.metadata);
    if (metadata) ref.metadata = metadata;
    return ref;
  });
  return { items: refs };
}

// ---------------------------------------------------------------------------
// Indexer read layer (8 endpoints, requirements §2)
// ---------------------------------------------------------------------------

interface ManapiEnvelope<T> {
  code?: number;
  data?: T;
  message?: string;
}

/** Indexer list page: `{items, cursor}` (cursor absent = end of list). */
export interface Mrc721Page<T> {
  items: T[];
  cursor?: string;
}

export interface Mrc721CollectionSummary {
  collectionName: string;
  name?: string;
  totalSupply?: number;
  royaltyRate?: number;
  desc?: string;
  website?: string;
  cover?: string;
  metadata?: string;
  /** collectionid = the collection_desc pin id. */
  pinid?: string;
  createAddress?: string;
  createMetaId?: string;
  createTime?: number;
  genesisChainName?: string;
  genesisHeight?: number;
  genesisTx?: string;
  /** Authoritative minted count (MetaSo rows; falls back to totalnum). */
  mintedCount?: number;
  totalnum?: number;
}

export interface Mrc721OwnerProfile {
  globalMetaId?: string;
  name?: string;
  avatar?: string;
  isOnline?: boolean;
  hasChatPubkey?: boolean;
}

export interface Mrc721MarketPriceMe {
  amountMilli: number;
}

export interface Mrc721MarketPriceFiat {
  currency: 'CNY' | string;
  amountCents: number;
}

export interface Mrc721MarketPriceToken {
  assetKey: string;
  chain: 'btc' | 'mvc';
  standard: 'mrc20' | 'metacontract-ft';
  mrc20Id?: string;
  codehash?: string;
  genesis?: string;
  symbol: string;
  decimals: number;
  amountBase: string;
  amountDisplay: string;
  sellerReceiveAddress: string;
}

export interface Mrc721MarketPrices {
  me?: Mrc721MarketPriceMe;
  fiat?: Mrc721MarketPriceFiat;
  tokens?: Mrc721MarketPriceToken[];
}

export interface Mrc721SellerProfile {
  address: string;
  globalMetaId?: string;
  name?: string;
  avatar?: string;
  hasChatPubkey?: boolean;
  isOnline?: boolean;
  lastSeenAgoSeconds?: number;
}

export interface Mrc721MarketListing {
  intentPinId: string;
  itemPinId: string;
  collectionPinId?: string;
  collectionName?: string;
  caVerified?: boolean;
  itemName?: string;
  cover?: string;
  metadata?: string;
  prices?: Mrc721MarketPrices;
  priceHintSats?: number;
  autoFulfillMe?: boolean;
  autoFulfillTokens?: boolean;
  negotiable?: boolean;
  acceptedCurrencies: string[];
  settlement: string[];
  note?: string;
  shopMetaAppPinId?: string;
  seller: Mrc721SellerProfile;
  listedAt?: number;
  expiresAt?: number;
  confirmed?: boolean;
}

export interface Mrc721ItemSummary {
  itemPinId: string;
  collectionName?: string;
  collectionPinId?: string;
  number?: number;
  name?: string;
  desc?: string;
  cover?: string;
  metadata?: string;
  ownerAddress?: string;
  ownerMetaId?: string;
  creatorMinted?: boolean;
  burned?: boolean;
  contentType?: string;
  contentSummary?: string;
  genesisChainName?: string;
  genesisHeight?: number;
  genesisTx?: string;
  genesisFee?: number;
  /** Current UTXO ("txid:vout") — the transfer/trade spend target. */
  output?: string;
  outputValue?: number;
  createTime?: number;
  transferCount?: number;
  /** C3 item/info enrichments (present on upgraded MetaSo-P2P indexers). */
  caVerified?: boolean;
  ownerProfile?: Mrc721OwnerProfile | null;
  activeListing?: Mrc721MarketListing | null;
}

export interface Mrc721ItemTransferRecord {
  itemPinId?: string;
  fromAddress?: string;
  toAddress?: string;
  chainName?: string;
  height?: number;
  txId?: string;
  /** Epoch SECONDS (manapi contract, frozen) — not ms; multiply by 1000 for Date. */
  time?: number;
}

/**
 * Verify facts (item/verify): index-inclusion status, collectionid, genesis,
 * creatorMinted, transferCount — the issuer-only minting basis. Under the
 * revised protocol every indexed item is issuer-minted (creatorMinted true by
 * construction; a false value means the row predates the revision or comes
 * from an upstream source the indexer does not collect).
 * Keys stay permissive until man-p2p P2 freezes the response shape.
 */
export interface Mrc721VerifyInfo {
  collected?: boolean;
  collectionid?: string;
  collectionPinId?: string;
  creatorMinted?: boolean;
  transferCount?: number;
  burned?: boolean;
  genesisChainName?: string;
  genesisHeight?: number;
  genesisTx?: string;
  itemPinId?: string;
}

function buildMrc721Url(localPath: string, query: Record<string, string | number | undefined>): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value == null || value === '') continue;
    params.set(key, String(value));
  }
  const qs = params.toString();
  return `${getMetasoApiBase()}${localPath}${qs ? `?${qs}` : ''}`;
}

/**
 * One indexer read through the standard remote-first path. Transport errors
 * propagate; a server-answered failure is a structured miss (single) or an
 * error (list) depending on the caller.
 */
async function fetchMrc721Json(localPath: string, query: Record<string, string | number | undefined>): Promise<unknown> {
  const response = await fetchFromLocalOrFallback(localPath, buildMrc721Url(localPath, query));
  let json: ManapiEnvelope<unknown> | null = null;
  try {
    json = (await response.json()) as ManapiEnvelope<unknown>;
  } catch {
    json = null;
  }
  if (!response.ok) {
    throw Object.assign(new Error(`mrc721 index read failed (HTTP ${response.status}): ${localPath}`), {
      mrc721Status: response.status,
    });
  }
  if (json?.code !== 1) {
    throw Object.assign(new Error(`mrc721 index read failed: ${json?.message || `code ${json?.code}`}`), {
      mrc721Code: json?.code,
    });
  }
  return json.data;
}

function normalizeMrc721List<T>(payload: unknown): Mrc721Page<T> {
  const data = payload as { list?: unknown; cursor?: unknown } | unknown[] | null;
  const items = Array.isArray(data) ? data : ((data?.list as T[] | undefined) ?? []);
  const cursor = !Array.isArray(data) && typeof data?.cursor === 'string' ? data.cursor : undefined;
  return { items: (items ?? []) as T[], cursor: cursor || undefined };
}

/** Single-object read: a server-answered miss (404 / code!==1) returns null. */
async function fetchMrc721Single<T>(
  localPath: string,
  query: Record<string, string | number | undefined>,
): Promise<T | null> {
  try {
    const data = await fetchMrc721Json(localPath, query);
    return (data ?? null) as T | null;
  } catch (error) {
    const status = (error as { mrc721Status?: number }).mrc721Status;
    if (status === 404) return null;
    const code = (error as { mrc721Code?: unknown }).mrc721Code;
    if (code !== undefined) return null;
    throw error;
  }
}

async function fetchMrc721List<T>(
  localPath: string,
  query: Record<string, string | number | undefined>,
): Promise<Mrc721Page<T>> {
  return normalizeMrc721List<T>(await fetchMrc721Json(localPath, query));
}

/** 市场广场页:专辑分页列表 (requirements R5). */
export async function fetchMrc721CollectionPageList(params?: {
  cursor?: string | number;
  size?: number;
}): Promise<Mrc721Page<Mrc721CollectionSummary>> {
  return fetchMrc721List<Mrc721CollectionSummary>('/api/mrc721/collection/pageList', {
    cursor: params?.cursor,
    size: params?.size,
  });
}

/** 专辑详情 (发行预检/确认轮询; miss = 尚未收录). */
export async function fetchMrc721CollectionInfo(params: {
  name?: string;
  pinId?: string;
}): Promise<Mrc721CollectionSummary | null> {
  return fetchMrc721Single<Mrc721CollectionSummary>('/api/mrc721/collection/info', {
    name: params.name,
    pinId: params.pinId,
  });
}

/** 专辑内条目分页. */
export async function fetchMrc721CollectionItems(params: {
  pinid: string;
  cursor?: string | number;
  size?: number;
}): Promise<Mrc721Page<Mrc721ItemSummary>> {
  return fetchMrc721List<Mrc721ItemSummary>('/api/mrc721/collection/items/pageList', {
    pinid: params.pinid,
    cursor: params.cursor,
    size: params.size,
  });
}

/** 地址持有的专辑 ("我发行的/我持有的专辑" 持有人视图). */
export async function fetchMrc721AddressCollections(params: {
  address?: string;
  globalMetaId?: string;
}): Promise<Mrc721CollectionSummary[]> {
  const page = await fetchMrc721List<Mrc721CollectionSummary>('/api/mrc721/address/collection', {
    address: params.address,
    globalMetaId: params.globalMetaId,
  });
  return page.items;
}

/** 地址持有的 NFT (转移/交易前的持仓源; 可按专辑过滤). */
export async function fetchMrc721AddressItems(params: {
  address?: string;
  globalMetaId?: string;
  pinId?: string;
}): Promise<Mrc721ItemSummary[]> {
  const page = await fetchMrc721List<Mrc721ItemSummary>('/api/mrc721/address/item', {
    address: params.address,
    globalMetaId: params.globalMetaId,
    pinId: params.pinId,
  });
  return page.items;
}

/** 地址持有的 NFT 原始分页形态 (cursor + size; NFT 钱包聚合端翻页拉全量用). */
export async function fetchMrc721AddressItemsPage(params: {
  address: string;
  pinId?: string;
  cursor?: string | number;
  size?: number;
  requireValidPage?: boolean;
}): Promise<Mrc721Page<Mrc721ItemSummary>> {
  const data = await fetchMrc721Json('/api/mrc721/address/item', {
    address: params.address,
    pinId: params.pinId,
    cursor: params.cursor,
    size: params.size,
  });
  // Display reads tolerate missing fields. Funding needs an explicit list
  // and a valid continuation before normalization can discard those fields.
  if (params.requireValidPage && !Array.isArray(data)) {
    if (!data || typeof data !== 'object' || !('list' in data) || !Array.isArray(data.list)
        || ('cursor' in data && data.cursor != null && typeof data.cursor !== 'string')) {
      throw new Error('Invalid MRC-721 holdings page. Retry before selecting transaction funding.');
    }
  }
  return normalizeMrc721List<Mrc721ItemSummary>(data);
}

/** NFT 详情 (output/outputValue 为当前 UTXO,转移与交易构建直接使用). */
export async function fetchMrc721ItemInfo(params: {
  pinId: string;
}): Promise<Mrc721ItemSummary | null> {
  return fetchMrc721Single<Mrc721ItemSummary>('/api/mrc721/item/info', {
    pinId: params.pinId,
  });
}

/** 转移路径 (溯源时间线). */
export async function fetchMrc721ItemTransfers(params: {
  pinId: string;
  cursor?: string | number;
  size?: number;
}): Promise<Mrc721Page<Mrc721ItemTransferRecord>> {
  return fetchMrc721List<Mrc721ItemTransferRecord>('/api/mrc721/item/transfers', {
    pinId: params.pinId,
    cursor: params.cursor,
    size: params.size,
  });
}

/** 真伪查验 (已收录 + creatorMinted + collectionid). */
export async function fetchMrc721ItemVerify(params: {
  pinId: string;
}): Promise<Mrc721VerifyInfo | null> {
  return fetchMrc721Single<Mrc721VerifyInfo>('/api/mrc721/item/verify', {
    pinId: params.pinId,
  });
}

/**
 * MetaSo-P2P production base (owner indexing architecture, 2026-11-05): all
 * NFT business indexes — the full manapi-compatible MRC-721 read surface
 * (this file's reads), sell-intent queries, collection search, issuer views —
 * are served by MetaSo, which builds on man-p2p's raw pin index. The
 * production base is BUILT IN (same posture as the old MANAPI_BASE constant).
 * `IDBOTS_MRC721_INDEXER_API_BASE` overrides it for staging/local testing and
 * doubles as the rollback lever (point it back at https://manapi.metaid.io to
 * revert reads without a rebuild). `IDBOTS_METASO_API_BASE` belongs to the
 * assist-open-api traffic service, not this chain indexer.
 */
export const METASO_API_BASE_DEFAULT = 'https://so.metaid.io';

/** man-p2p raw pin index (serves mempool pins with genesisHeight -1). */
export const MRC721_RAW_PIN_BASE = 'https://manapi.metaid.io';

/** One raw pin as the chain carries it — the zero-confirmation fallback view. */
export interface Mrc721RawPin {
  pinId: string;
  path: string;
  operation: string;
  address: string;
  /** -1 = in the mempool, not yet in a block. */
  genesisHeight: number;
  confirmed: boolean;
  /** Decoded pin body (utf-8); empty when undecodable. */
  content: string;
  /** Unix seconds the indexer first saw the pin. */
  seenTime?: number;
}

/**
 * Raw pin read for MRC-721 zero-confirmation fallbacks: the MetaSo NFT
 * aggregate only folds confirmed pins (requirement R-F), while man-p2p's raw
 * pin endpoint already serves mempool pins. Returns null on a miss or any
 * failure — callers use it for DISPLAY only ("on-chain, pending block"), never
 * as a trade precondition.
 */
export async function fetchMrc721RawPin(pinId: string): Promise<Mrc721RawPin | null> {
  const id = String(pinId ?? '').trim().toLowerCase();
  if (!isMrc721PinId(id)) return null;
  try {
    const response = await fetchFromLocalOrFallback(
      `/api/pin/${encodeURIComponent(id)}`,
      `${MRC721_RAW_PIN_BASE}/api/pin/${encodeURIComponent(id)}`,
    );
    if (!response.ok) return null;
    const json = await response.json() as { code?: number; data?: Record<string, unknown> | null };
    const row = json?.code === 1 && json.data && typeof json.data === 'object' ? json.data : null;
    if (!row) return null;
    const rawHeight = Number(row.genesisHeight);
    const genesisHeight = Number.isFinite(rawHeight) ? rawHeight : -1;
    let content = '';
    const body = typeof row.contentBody === 'string' ? row.contentBody : '';
    if (body) {
      try {
        content = Buffer.from(body, 'base64').toString('utf8');
      } catch {
        content = '';
      }
    }
    return {
      pinId: typeof row.id === 'string' ? row.id : id,
      path: typeof row.path === 'string' ? row.path : '',
      operation: typeof row.operation === 'string' ? row.operation : '',
      address: typeof row.address === 'string' ? row.address : '',
      genesisHeight,
      confirmed: genesisHeight > 0,
      content,
      seenTime: Number.isFinite(Number(row.seenTime)) ? Number(row.seenTime) : undefined,
    };
  } catch {
    return null;
  }
}

export function getMetasoApiBase(env: NodeJS.ProcessEnv = process.env): string {
  const override = (env.IDBOTS_MRC721_INDEXER_API_BASE ?? '').trim().replace(/\/+$/, '');
  if (override) return override;
  const legacy = (env.IDBOTS_METASO_API_BASE ?? '').trim().replace(/\/+$/, '');
  if (legacy && !/(?:^|\/)assist-open-api(?:\/|$)/i.test(legacy)) return legacy;
  return METASO_API_BASE_DEFAULT;
}

/**
 * One MetaSo read through the same envelope contract as the manapi reads
 * (identical error markers so callers degrade uniformly: HTTP status →
 * mrc721Status, envelope miss → mrc721Code).
 */
export async function fetchMetasoJson(
  localPath: string,
  query: Record<string, string | number | undefined>,
): Promise<unknown> {
  const base = getMetasoApiBase();
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value == null || value === '') continue;
    params.set(key, String(value));
  }
  const qs = params.toString();
  const response = await fetch(`${base}${localPath}${qs ? `?${qs}` : ''}`, {
    signal: AbortSignal.timeout(10_000),
  });
  let json: ManapiEnvelope<unknown> | null = null;
  try {
    json = (await response.json()) as ManapiEnvelope<unknown>;
  } catch {
    json = null;
  }
  if (!response.ok) {
    throw Object.assign(new Error(`metaso mrc721 read failed (HTTP ${response.status}): ${localPath}`), {
      mrc721Status: response.status,
    });
  }
  if (json?.code !== 1) {
    throw Object.assign(new Error(`metaso mrc721 read failed: ${json?.message || `code ${json?.code}`}`), {
      mrc721Code: json?.code,
    });
  }
  return json.data;
}

// ---------------------------------------------------------------------------
// Holder gate + collection search (P0: mrc721_verify_holding / search tools)
// ---------------------------------------------------------------------------

/**
 * MetaID (64-hex global metaid) → holder address, through the same
 * metafile-indexer user-info route the metaid:getUserInfo IPC uses
 * (local-first, then file.metaid.io). Returns null when the MetaID is unknown.
 */
export async function fetchMrc721AddressByMetaId(params: {
  metaId: string;
}): Promise<string | null> {
  const metaId = typeof params.metaId === 'string' ? params.metaId.trim() : '';
  if (!metaId) return null;
  const localPath = `/api/v1/users/info/metaid/${encodeURIComponent(metaId)}`;
  const fallbackUrl = `https://file.metaid.io/metafile-indexer/api/v1/info/metaid/${encodeURIComponent(metaId)}`;
  // A payload without a usable holder address counts as a semantic miss so
  // the fallback (and only the fallback) answers with a real record.
  const isMiss = (payload: unknown): boolean => {
    const data = (payload as { data?: { address?: unknown } } | null)?.data;
    return !data || typeof data.address !== 'string' || !data.address;
  };
  const response = await fetchJsonWithFallbackOnMiss(localPath, fallbackUrl, isMiss);
  const payload = (await response.json().catch(() => null)) as {
    data?: { address?: unknown };
  } | null;
  const address = payload?.data?.address;
  return typeof address === 'string' && address ? address : null;
}

function mrc721CollectionMatchesKeyword(row: Mrc721CollectionSummary, keyword: string): boolean {
  const haystacks = [row.name, row.collectionName, row.desc, row.pinid, row.createMetaId];
  return haystacks.some(
    (value) => typeof value === 'string' && value.toLowerCase().includes(keyword),
  );
}

export interface Mrc721CollectionSupplyState {
  totalSupply?: number;
  mintedCount: number;
  /** true = supply exhausted; false = slots left; null = unlimited or the count scan hit its page cap. */
  complete: boolean | null;
}

export interface Mrc721CollectionSearchResult {
  items: Mrc721CollectionSummary[];
  /** Total collection rows scanned from the indexer page list. */
  scanned: number;
  /** true = the page cap stopped the scan before the indexer list was exhausted. */
  truncated: boolean;
  /** When requested: minted-count state keyed by collectionid (pinid). */
  supplyState?: Record<string, Mrc721CollectionSupplyState>;
}

const MRC721_SEARCH_MAX_PAGES_DEFAULT = 20;
const MRC721_SEARCH_SUPPLY_STATE_CAP = 20;
const MRC721_SEARCH_SUPPLY_STATE_PAGE_CAP = 50;

/**
 * Collection search by keyword (name / namespace / description) and/or issuer
 * address. The indexer does not expose a keyword/issuer query yet
 * (docs/nft-indexer-requirements.md R-A/R-B), so filtering runs client-side
 * over the registered-collection page list — fine at today's scale, swapped
 * for server-side search when man-p2p ships it.
 */
export async function searchMrc721Collections(params: {
  keyword?: string;
  issuerAddress?: string;
  includeSupplyState?: boolean;
  maxPages?: number;
  pageSize?: number;
}): Promise<Mrc721CollectionSearchResult> {
  const keyword = (params.keyword ?? '').trim().toLowerCase();
  const issuerAddress = (params.issuerAddress ?? '').trim();
  if (!keyword && !issuerAddress) {
    throw new Error('collection search requires a keyword or an issuerAddress');
  }
  const maxPages = Math.min(Math.max(1, params.maxPages ?? MRC721_SEARCH_MAX_PAGES_DEFAULT), 50);
  const pageSize = Math.min(Math.max(1, params.pageSize ?? 100), 100);
  const items: Mrc721CollectionSummary[] = [];
  let scanned = 0;
  let truncated = false;
  let cursor: string | number | undefined;
  // MetaSo fast path (indexer requirements R-A): when a MetaSo base is
  // configured the server filters for us; on any transport/envelope error we
  // reset the accumulators and degrade to the client-side pageList scan.
  let serverSearch = true;
  for (let page = 0; page < maxPages; page++) {
    if (serverSearch) {
      try {
        const data = await fetchMetasoJson('/api/mrc721/collection/search', {
          keyword: keyword || undefined,
          issuer: issuerAddress || undefined,
          cursor,
          size: pageSize,
        }) as { list?: unknown; total?: unknown; cursor?: unknown } | null;
        const rows = Array.isArray(data?.list) ? (data.list as Mrc721CollectionSummary[]) : [];
        scanned = Number.isFinite(Number(data?.total)) ? Number(data?.total) : scanned + rows.length;
        items.push(...rows);
        const nextCursor = typeof data?.cursor === 'string' && data.cursor ? data.cursor : undefined;
        if (!nextCursor) break;
        cursor = nextCursor;
        if (page === maxPages - 1) truncated = true;
        continue;
      } catch {
        serverSearch = false;
        cursor = undefined;
        scanned = 0;
        items.length = 0;
        truncated = false;
      }
    }
    const result = await fetchMrc721CollectionPageList({ cursor, size: pageSize });
    const rows = result.items ?? [];
    scanned += rows.length;
    for (const row of rows) {
      if (issuerAddress && (row.createAddress ?? '') !== issuerAddress) continue;
      if (keyword && !mrc721CollectionMatchesKeyword(row, keyword)) continue;
      items.push(row);
    }
    if (!result.cursor) break;
    cursor = result.cursor;
    if (page === maxPages - 1) truncated = true;
  }

  const result: Mrc721CollectionSearchResult = { items, scanned, truncated };
  if (params.includeSupplyState) {
    const supplyState: Record<string, Mrc721CollectionSupplyState> = {};
    for (const row of items.slice(0, MRC721_SEARCH_SUPPLY_STATE_CAP)) {
      if (!row.pinid) continue;
      // MetaSo fast path: the server rows already carry the authoritative
      // minted count (mintedCount, falling back to totalnum) — no per-
      // collection item paging needed.
      const servedMinted = Number.isFinite(Number(row.mintedCount))
        ? Number(row.mintedCount)
        : Number.isFinite(Number(row.totalnum))
          ? Number(row.totalnum)
          : undefined;
      if (serverSearch && servedMinted != null) {
        supplyState[row.pinid] = {
          totalSupply: row.totalSupply,
          mintedCount: servedMinted,
          complete: row.totalSupply != null && row.totalSupply >= 0
            ? servedMinted >= row.totalSupply
            : null,
        };
        continue;
      }
      let mintedCount = 0;
      let exhausted = false;
      let itemCursor: string | number | undefined;
      for (let pages = 0; pages < MRC721_SEARCH_SUPPLY_STATE_PAGE_CAP; pages++) {
        const itemPage = await fetchMrc721CollectionItems({ pinid: row.pinid, cursor: itemCursor, size: 100 });
        mintedCount += itemPage.items.length;
        if (!itemPage.cursor) {
          exhausted = true;
          break;
        }
        itemCursor = itemPage.cursor;
      }
      supplyState[row.pinid] = {
        totalSupply: row.totalSupply,
        mintedCount,
        complete: exhausted && row.totalSupply != null && row.totalSupply >= 0
          ? mintedCount >= row.totalSupply
          : null,
      };
    }
    result.supplyState = supplyState;
  }
  return result;
}

export interface Mrc721IssuerNameScan {
  /**
   * The issuer's own album row under the exact collection name (null when
   * the issuer has not registered one under that name).
   */
  own: Mrc721CollectionSummary | null;
  /**
   * Same-name albums issued by OTHER addresses — independent albums under the
   * issuer-only revision (names are not unique; collectionid is the identity).
   */
  foreign: Mrc721CollectionSummary[];
}

/**
 * Issuer-scoped same-name album resolution (issuer-only protocol revision,
 * 2026-11-07): an album is identified by its collectionid, and the
 * human-level key is the (collectionName, issuer address) pair — collection
 * names are NOT unique and confer no ownership. Builds the R1/R2 prechecks
 * for the agent tools:
 *
 * 1. A conjunctive `collection/search` (issuer + keyword) finds the issuer's
 *    own row — a (collection_name, issuer) pair registers once, so an own row
 *    means "already issued by this MetaBot".
 * 2. When no own row exists, a keyword-only search surfaces foreign same-name
 *    albums (minting into those never collects — fee-guard refusals).
 *
 * `keyword` is a case-insensitive substring on the server, so rows are
 * exact-matched client-side on `collectionName`; `createAddress` is compared
 * exactly (base58 is case-sensitive). Throws when the search surface is
 * unavailable — callers own the proceed-with-warning posture.
 */
export async function scanMrc721CollectionNameForIssuer(params: {
  issuerAddress: string;
  collectionName: string;
}): Promise<Mrc721IssuerNameScan> {
  const issuerAddress = (params.issuerAddress ?? '').trim();
  const collectionName = (params.collectionName ?? '').trim();
  if (!issuerAddress) {
    throw new Error('scanMrc721CollectionNameForIssuer requires issuerAddress');
  }
  if (!collectionName) {
    throw new Error('scanMrc721CollectionNameForIssuer requires collectionName');
  }
  const exactName = (row: Mrc721CollectionSummary) => (row.collectionName ?? '') === collectionName;
  const byOwnAddress = (row: Mrc721CollectionSummary) => (row.createAddress ?? '') === issuerAddress;

  const scoped = await searchMrc721Collections({ keyword: collectionName, issuerAddress });
  const own = scoped.items.filter((row) => exactName(row) && byOwnAddress(row))[0] ?? null;
  if (own) return { own, foreign: [] };

  // No own album under the name: a keyword-only search (no issuer filter) is
  // the only way to see foreign same-name albums.
  const all = await searchMrc721Collections({ keyword: collectionName });
  return {
    own: null,
    foreign: all.items.filter((row) => exactName(row) && !byOwnAddress(row)),
  };
}

export interface Mrc721HoldingVerdict {
  holderAddress: string;
  collectionName?: string;
  collectionPinId?: string;
  holds: boolean;
  count: number;
  /** Live (non-burned) holdings of the collection, holder-view order. */
  items: Mrc721ItemSummary[];
}

/**
 * Hard holder gate (requirement S4): does this address currently hold at
 * least one live item of the given MRC-721 collection? Backs the
 * `mrc721_verify_holding` agent tool and is directly callable by host
 * internals (badge-gated replies, access checks). Read-only indexer lookups;
 * a moved-on item flips the verdict because the holder view is live.
 */
export async function verifyMrc721Holding(params: {
  holderAddress: string;
  collectionName?: string;
  collectionPinId?: string;
}): Promise<Mrc721HoldingVerdict> {
  const holderAddress = (params.holderAddress ?? '').trim();
  if (!holderAddress) throw new Error('verifyMrc721Holding requires holderAddress');
  const collectionName = (params.collectionName ?? '').trim() || undefined;
  let collectionPinId = (params.collectionPinId ?? '').trim() || undefined;
  if (!collectionPinId && !collectionName) {
    throw new Error('verifyMrc721Holding requires collectionName or collectionPinId');
  }
  if (!collectionPinId && collectionName) {
    // Issuer-only revision: names are not unique, and a name resolve hits the
    // earliest-created album under the name. When several albums share the
    // exact name, refuse with the candidate collectionids instead of silently
    // verifying against someone else's album; a single match (or an explicit
    // collectionPinId) verifies exactly.
    const scan = await searchMrc721Collections({ keyword: collectionName });
    const candidates = scan.items
      .filter((row) => (row.collectionName ?? '') === collectionName && row.pinid)
      .map((row) => row.pinid as string);
    const distinct = [...new Set(candidates)];
    if (distinct.length > 1) {
      throw new Error(
        `collection name "${collectionName}" is ambiguous — ${distinct.length} distinct albums share it `
        + `(${distinct.slice(0, 5).join(', ')}${distinct.length > 5 ? ' …' : ''}). `
        + 'Pass collectionPinId (the collection_desc pinId) to verify against a specific album.',
      );
    }
    if (distinct.length === 1) {
      collectionPinId = distinct[0];
    } else {
      // No search row under the exact name: keep the deterministic
      // collection/info resolve (and its "not indexed" teaching error).
      const collection = await fetchMrc721CollectionInfo({ name: collectionName });
      collectionPinId = collection?.pinid || undefined;
      if (!collectionPinId) {
        throw new Error(`collection "${collectionName}" is not indexed (yet) — holdings cannot be verified against an unindexed collection`);
      }
    }
  }
  const items = await fetchMrc721AddressItems({ address: holderAddress, pinId: collectionPinId });
  const live = (items ?? []).filter((item) => !item.burned);
  return {
    holderAddress,
    collectionName,
    collectionPinId,
    holds: live.length > 0,
    count: live.length,
    items: live,
  };
}

// ---------------------------------------------------------------------------
// Confirmation polling (indexing latency = pin confirmation latency)
// ---------------------------------------------------------------------------

const MRC721_POLL_INTERVAL_MS_DEFAULT = 5_000;
const MRC721_POLL_TIMEOUT_MS_DEFAULT = 45_000;

export interface Mrc721PollResult<T> {
  hit: T | null;
  lastError?: string;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Poll a single-object read until it hits or the timeout elapses. */
export async function pollMrc721Read<T>(
  fetchOnce: () => Promise<T | null>,
  opts?: { timeoutMs?: number; intervalMs?: number },
): Promise<Mrc721PollResult<T>> {
  const timeoutMs = Math.max(0, opts?.timeoutMs ?? MRC721_POLL_TIMEOUT_MS_DEFAULT);
  const intervalMs = Math.max(250, opts?.intervalMs ?? MRC721_POLL_INTERVAL_MS_DEFAULT);
  const startedAt = Date.now();
  let lastError: string | undefined;
  while (Date.now() - startedAt < timeoutMs) {
    try {
      const hit = await fetchOnce();
      if (hit != null) return { hit };
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await sleep(Math.min(intervalMs, Math.max(0, timeoutMs - (Date.now() - startedAt))));
  }
  return { hit: null, lastError };
}

/** 轮询 collection/info 直到命中 (R1 确认). */
export function waitForMrc721CollectionInfo(params: {
  name?: string;
  pinId?: string;
  timeoutMs?: number;
  intervalMs?: number;
}): Promise<Mrc721PollResult<Mrc721CollectionSummary>> {
  return pollMrc721Read(
    () => fetchMrc721CollectionInfo({ name: params.name, pinId: params.pinId }),
    { timeoutMs: params.timeoutMs, intervalMs: params.intervalMs },
  );
}

/** 轮询 item/info 直到命中 (R2 确认). */
export function waitForMrc721ItemInfo(params: {
  pinId: string;
  timeoutMs?: number;
  intervalMs?: number;
}): Promise<Mrc721PollResult<Mrc721ItemSummary>> {
  return pollMrc721Read(
    () => fetchMrc721ItemInfo({ pinId: params.pinId }),
    { timeoutMs: params.timeoutMs, intervalMs: params.intervalMs },
  );
}

// ---------------------------------------------------------------------------
// Write orchestration (pin construction + broadcast; transfer = plain spend)
// ---------------------------------------------------------------------------

/** Minimal shape of the host-injected createPin (fee/origin applied by caller). */
export type Mrc721CreatePinFn = (
  metabotId: number,
  metaidData: {
    operation: 'create' | 'modify';
    path: string;
    encryption?: '0' | '1' | '2';
    version?: string;
    contentType: string;
    payload: string;
  },
  options?: { feeRate?: number; network?: 'mvc' | 'btc'; origin?: string },
) => Promise<{ txids: string[]; pinId: string; totalCost: number; feeAssist?: unknown }>;

export interface Mrc721PinWriteResult {
  pinId: string;
  txids: string[];
  totalCost: number;
  feeAssist?: unknown;
}

export async function broadcastMrc721Pin(
  createPin: Mrc721CreatePinFn,
  metabotId: number,
  metaidData: Parameters<Mrc721CreatePinFn>[1],
  options?: { network?: 'mvc' | 'btc'; origin?: string },
): Promise<Mrc721PinWriteResult> {
  const result = await createPin(metabotId, metaidData, options);
  return {
    pinId: result.pinId,
    txids: Array.isArray(result.txids) ? result.txids : [],
    totalCost: result.totalCost,
    feeAssist: result.feeAssist,
  };
}

export interface Mrc721CollectionCreateInput {
  metabotId: number;
  collectionName: string;
  name?: string;
  totalSupply?: number;
  royaltyRate?: number;
  desc?: string;
  website?: string;
  cover?: string;
  metadata?: unknown;
  network?: 'mvc' | 'btc';
  origin?: string;
}

/**
 * R1 发行专辑:collection_desc create pin at
 * /nft/mrc721/{collectionName}/collection_desc — registers the
 * (collectionName, issuer) album; a re-issue by the same issuer is ignored by
 * the indexer (no duplicate album, but the fee is still spent).
 */
export async function createMrc721Collection(
  deps: { createPin: Mrc721CreatePinFn },
  input: Mrc721CollectionCreateInput,
): Promise<Mrc721PinWriteResult & { collectionName: string }> {
  const collectionName = validateMrc721CollectionName(input.collectionName);
  const content = buildMrc721CollectionDescContent({
    name: validateMrc721TextField(input.name, 'name', MRC721_FIELD_LIMITS.name) ?? collectionName,
    totalSupply: validateMrc721TotalSupply(input.totalSupply),
    royaltyRate: validateMrc721RoyaltyRate(input.royaltyRate),
    desc: validateMrc721TextField(input.desc, 'desc', MRC721_FIELD_LIMITS.desc),
    website: validateMrc721TextField(input.website, 'website', MRC721_FIELD_LIMITS.website),
    cover: normalizeMrc721CoverUri(input.cover),
    metadata: input.metadata,
  });
  return {
    collectionName,
    ...(await broadcastMrc721Pin(deps.createPin, input.metabotId, {
      operation: 'create',
      path: `${MRC721_PATH_ROOT}/${collectionName}/collection_desc`,
      encryption: '0',
      version: '1.0.0',
      contentType: 'application/json',
      payload: JSON.stringify(content),
    }, { network: input.network ?? 'mvc', origin: input.origin ?? 'tool:mrc721_collection_create' })),
  };
}

export interface Mrc721CollectionUpdateInput {
  metabotId: number;
  collectionName: string;
  name?: string;
  desc?: string;
  website?: string;
  cover?: string;
  metadata?: unknown;
  network?: 'mvc' | 'btc';
  origin?: string;
  /** Pre-fetched current collection (tests); fetched from the indexer when omitted. */
  current?: Mrc721CollectionSummary | null;
}

export interface Mrc721CollectionUpdateResult extends Mrc721PinWriteResult {
  collectionName: string;
  /** Fields the caller overrode (the rest of the content rides unchanged). */
  updatedFields: string[];
}

/**
 * 收藏级修改:operation=modify pin at the SAME collection_desc path, carrying
 * the FULL latest content (current indexed fields merged with the caller's
 * overrides — a full rewrite, not a diff); the indexer resolves the modify
 * chain's latest version. Issuer-only: the session bot's MVC address must
 * equal the collection_desc creator recorded by the indexer.
 */
export async function updateMrc721Collection(
  deps: { createPin: Mrc721CreatePinFn; store: MetabotStore },
  input: Mrc721CollectionUpdateInput,
): Promise<Mrc721CollectionUpdateResult> {
  const collectionName = validateMrc721CollectionName(input.collectionName);

  const overrides = {
    name: validateMrc721TextField(input.name, 'name', MRC721_FIELD_LIMITS.name),
    desc: validateMrc721TextField(input.desc, 'desc', MRC721_FIELD_LIMITS.desc),
    website: validateMrc721TextField(input.website, 'website', MRC721_FIELD_LIMITS.website),
    cover: normalizeMrc721CoverUri(input.cover),
  };
  const hasMetadataOverride = input.metadata != null
    && (typeof input.metadata !== 'string' || input.metadata.trim() !== '');
  const updatedFields = [
    overrides.name ? 'name' : '',
    overrides.desc ? 'desc' : '',
    overrides.website ? 'website' : '',
    overrides.cover ? 'cover' : '',
    hasMetadataOverride ? 'metadata' : '',
  ].filter(Boolean);
  if (!updatedFields.length) {
    throw new Error('nothing to update — pass at least one of name/desc/website/cover/metadata');
  }

  let current = input.current;
  if (current === undefined) {
    // Issuer-only revision: names are not unique, so collection/info?name=
    // may resolve to the earliest album under the name — possibly someone
    // else's. Resolve the session issuer's OWN album through the issuer-
    // scoped search (mirrors the indexer's issuer-only modify rule).
    const issuerAddress = deps.store.getMetabotById(input.metabotId)?.mvc_address ?? '';
    if (!issuerAddress) {
      throw new Error('the session MetaBot has no MVC address');
    }
    const scan = await scanMrc721CollectionNameForIssuer({ issuerAddress, collectionName });
    if (!scan.own) {
      if (scan.foreign.length) {
        const foreign = scan.foreign[0];
        throw new Error(
          `collection "${collectionName}" is issued by another issuer (${foreign.createMetaId || foreign.createAddress || '?'}) `
          + '— under issuer-only modify rules you can only modify YOUR OWN album under this name, '
          + `and this session bot (${issuerAddress}) has not registered one.`,
        );
      }
      throw new Error(
        `collection "${collectionName}" is not in the index — nothing to modify yet. `
        + 'A collection can only be updated after it is registered and indexed (verify with mrc721_collection_info).',
      );
    }
    current = scan.own;
  }
  if (!current) {
    throw new Error(
      `collection "${collectionName}" is not in the index — nothing to modify yet. `
      + 'A collection can only be updated after it is registered and indexed (verify with mrc721_collection_info).',
    );
  }

  const botAddress = deps.store.getMetabotById(input.metabotId)?.mvc_address ?? '';
  if (!botAddress) {
    throw new Error('the session MetaBot has no MVC address');
  }
  if (!current.createAddress) {
    throw new Error(
      `the indexer did not return the issuer of "${collectionName}" — cannot verify the modify permission; refusing to broadcast.`,
    );
  }
  if (current.createAddress !== botAddress) {
    throw new Error(
      `only the issuing MetaBot can update a collection: "${collectionName}" was issued by `
      + `${current.createAddress}, but this session bot is ${botAddress}.`,
    );
  }

  // Full-content rewrite: latest indexed fields + overrides. totalSupply /
  // royaltyRate ride along unchanged (they are not modifiable in this
  // version); absent index fields stay absent unless overridden.
  const content = buildMrc721CollectionDescContent({
    name: overrides.name ?? current.name ?? collectionName,
    totalSupply: current.totalSupply != null ? validateMrc721TotalSupply(current.totalSupply) : undefined,
    royaltyRate: current.royaltyRate != null ? validateMrc721RoyaltyRate(current.royaltyRate) : undefined,
    desc: overrides.desc ?? current.desc,
    website: overrides.website ?? current.website,
    cover: overrides.cover ?? current.cover,
    // The indexer serves an absent metadata as "" — carry it only when set,
    // so a cover-only update on a metadata-less album never trips the
    // "must not be empty" guard.
    metadata: hasMetadataOverride ? input.metadata : (current.metadata?.trim() ? current.metadata : undefined),
  });

  return {
    collectionName,
    updatedFields,
    ...(await broadcastMrc721Pin(deps.createPin, input.metabotId, {
      operation: 'modify',
      path: `${MRC721_PATH_ROOT}/${collectionName}/collection_desc`,
      encryption: '0',
      version: '1.0.0',
      contentType: 'application/json',
      payload: JSON.stringify(content),
    }, { network: input.network ?? 'mvc', origin: input.origin ?? 'tool:mrc721_collection_update' })),
  };
}

export interface Mrc721MintInput {
  metabotId: number;
  collectionName: string;
  itemPath?: string;
  name?: string;
  desc?: string;
  cover?: string;
  metadata?: unknown;
  network?: 'mvc' | 'btc';
  origin?: string;
  /** Gap between the mint pin and the item_desc pin (UTXO race safety). */
  settleDelayMs?: number;
}

export interface Mrc721MintResult extends Mrc721PinWriteResult {
  collectionName: string;
  itemPath: string;
  itemDescPinId?: string;
}

/**
 * R2 铸造:an item create pin at /nft/mrc721/{collectionName}/{itemPath}
 * (issuer-only attribution — the pin is collected into the same-name album
 * whose collection_desc author is the minter, so callers must only mint into
 * the session bot's own album, or before it registers as the future issuer);
 * display fields (name/desc/cover/metadata) ride a follow-up item_desc pin
 * referencing the mint pinId (the indexer derives display info ONLY from
 * item_desc, per-field first-write-wins).
 */
export async function createMrc721Mint(
  deps: { createPin: Mrc721CreatePinFn },
  input: Mrc721MintInput,
): Promise<Mrc721MintResult> {
  const collectionName = validateMrc721CollectionName(input.collectionName);
  const itemPath = input.itemPath
    ? validateMrc721ItemPath(input.itemPath)
    : `nft-${randomBytes(4).toString('hex')}`;
  const mint = await broadcastMrc721Pin(deps.createPin, input.metabotId, {
    operation: 'create',
    path: `${MRC721_PATH_ROOT}/${collectionName}/${itemPath}`,
    encryption: '0',
    version: '1.0.0',
    contentType: 'application/json',
    payload: JSON.stringify({}),
  }, { network: input.network ?? 'mvc', origin: input.origin ?? 'tool:mrc721_mint' });

  const display = {
    name: validateMrc721TextField(input.name, 'name', MRC721_FIELD_LIMITS.name),
    desc: validateMrc721TextField(input.desc, 'desc', MRC721_FIELD_LIMITS.desc),
    cover: normalizeMrc721CoverUri(input.cover),
  };
  const hasMetadata = input.metadata != null
    && (typeof input.metadata !== 'string' || input.metadata.trim() !== '');
  if (!display.name && !display.desc && !display.cover && !hasMetadata) {
    return { ...mint, collectionName, itemPath };
  }

  // Sequential-pin gap: mirrors syncMetaBotToChain — the wallet-api UTXO list
  // lags behind a just-broadcast tx, so give the spend coordinator snapshot a
  // moment before the next pin re-picks funding.
  const settleDelayMs = Math.max(0, input.settleDelayMs ?? 3_000);
  if (settleDelayMs > 0) await sleep(settleDelayMs);

  let itemDesc: Awaited<ReturnType<typeof broadcastMrc721Pin>>;
  try {
    itemDesc = await broadcastMrc721Pin(deps.createPin, input.metabotId, {
      operation: 'create',
      path: `${MRC721_PATH_ROOT}/${collectionName}/item_desc`,
      encryption: '0',
      version: '1.0.0',
      contentType: 'application/json',
      payload: JSON.stringify(buildMrc721ItemDescContent([{
        pinid: mint.pinId,
        name: display.name,
        desc: display.desc,
        cover: display.cover,
        metadata: hasMetadata ? input.metadata : undefined,
      }])),
    }, { network: input.network ?? 'mvc', origin: input.origin ?? 'tool:mrc721_mint' });
  } catch (error) {
    // The MINT pin is already broadcast and paid for — discarding its receipt
    // would send the agent into a retry that mints a DUPLICATE item (second
    // fee). Fail with the mint receipt embedded so the agent backfills the
    // display info via mrc721_item_desc_batch instead of re-minting.
    const reason = error instanceof Error ? error.message : String(error);
    const mintTxid = mint.txids[0] ?? 'unknown';
    throw new Error(
      `the MINT SUCCEEDED (pin ${mint.pinId}) but the follow-up item_desc broadcast failed (${reason}). `
      + `Do NOT re-run mrc721_mint — that would mint a duplicate item and charge a second fee. `
      + `Backfill the display info with mrc721_item_desc_batch for pinid ${mint.pinId}. `
      + `(mintPinId: ${mint.pinId}, mintTxid: ${mintTxid})`,
    );
  }
  return { ...mint, collectionName, itemPath, itemDescPinId: itemDesc.pinId };
}

// ---------------------------------------------------------------------------
// item_desc batch write (multi-item display info in ONE item_desc pin)
// ---------------------------------------------------------------------------

export const MRC721_ITEM_DESC_BATCH_MAX_ITEMS = 100;

export interface Mrc721ItemDescBatchEntry {
  pinId: string;
  name?: string;
  desc?: string;
  cover?: string;
  metadata?: unknown;
}

export interface Mrc721ItemDescBatchInput {
  metabotId: number;
  collectionName: string;
  items: Mrc721ItemDescBatchEntry[];
  network?: 'mvc' | 'btc';
  origin?: string;
  /** Gap between the preceding pins and this batch write (UTXO race safety). */
  settleDelayMs?: number;
}

/** Validate one batch entry's display fields exactly like the mint path does. */
function validateMrc721BatchEntryDisplay(entry: Mrc721ItemDescBatchEntry, index: number): {
  pinid: string;
  name?: string;
  desc?: string;
  cover?: string;
  metadata?: unknown;
} {
  const label = `items[${index}]`;
  const pinid = String(entry.pinId ?? '').trim().toLowerCase();
  if (!isMrc721PinId(pinid)) {
    throw new Error(`${label}.pin_id must be a valid item pinId (64-hex txid + "i" + output index)`);
  }
  const name = validateMrc721TextField(entry.name, `${label}.name`, MRC721_FIELD_LIMITS.name);
  const desc = validateMrc721TextField(entry.desc, `${label}.desc`, MRC721_FIELD_LIMITS.desc);
  const cover = normalizeMrc721CoverUri(entry.cover, `${label}.cover`);
  const metadata = serializeMrc721Metadata(entry.metadata, `${label}.metadata`);
  return { pinid, name, desc, cover, metadata };
}

/**
 * Batch item_desc write: ONE item_desc pin at
 * /nft/mrc721/{collectionName}/item_desc carrying display info
 * (name/desc/cover/metadata) for up to 100 item pinIds — N mints + 1 batch
 * write instead of N×(mint + item_desc follow-up) pins. Per-field
 * first-write-wins still applies: fields already set by an earlier item_desc
 * pin stay locked; this write only fills missing fields (the indexer applies
 * per pinid, first seen wins).
 */
export async function createMrc721ItemDescBatch(
  deps: { createPin: Mrc721CreatePinFn },
  input: Mrc721ItemDescBatchInput,
): Promise<Mrc721PinWriteResult & { collectionName: string; referencedPinIds: string[] }> {
  const collectionName = validateMrc721CollectionName(input.collectionName);
  if (!Array.isArray(input.items) || input.items.length === 0) {
    throw new Error('item_desc batch requires at least one item entry');
  }
  if (input.items.length > MRC721_ITEM_DESC_BATCH_MAX_ITEMS) {
    throw new Error(`item_desc batch supports at most ${MRC721_ITEM_DESC_BATCH_MAX_ITEMS} items per pin — split into several writes`);
  }
  const seen = new Set<string>();
  const refs = input.items.map((entry, index) => {
    const ref = validateMrc721BatchEntryDisplay(entry, index);
    if (seen.has(ref.pinid)) {
      throw new Error(`duplicate pin_id in item_desc batch: ${ref.pinid} (items[${index}])`);
    }
    seen.add(ref.pinid);
    return ref;
  });
  // Sequential-pin gap: mirrors the mint path — the wallet-api UTXO list lags
  // behind just-broadcast txs, so give the spend coordinator snapshot a moment
  // before this pin re-picks funding.
  const settleDelayMs = Math.max(0, input.settleDelayMs ?? 3_000);
  if (settleDelayMs > 0) await sleep(settleDelayMs);
  const write = await broadcastMrc721Pin(deps.createPin, input.metabotId, {
    operation: 'create',
    path: `${MRC721_PATH_ROOT}/${collectionName}/item_desc`,
    encryption: '0',
    version: '1.0.0',
    contentType: 'application/json',
    payload: JSON.stringify(buildMrc721ItemDescContent(refs)),
  }, { network: input.network ?? 'mvc', origin: input.origin ?? 'tool:mrc721_item_desc_batch' });
  return { ...write, collectionName, referencedPinIds: refs.map((ref) => ref.pinid) };
}

// ---------------------------------------------------------------------------
// Dry-run fee estimate (payload-aware upper bound; no broadcast)
// ---------------------------------------------------------------------------

/**
 * P2PKH input size, mirroring libs/mvcSpend's P2PKH_INPUT_SIZE (148 bytes).
 * A literal instead of an import: mvcSpend pulls in meta-contract, which
 * must stay out of the main process (the createPin worker exists for that).
 */
const MRC721_ESTIMATE_P2PKH_INPUT_SIZE = 148;

/**
 * OP_RETURN script size for one metaid pin, mirroring createPinWorker's
 * buildMvcOpReturn + getOpReturnScriptSize byte math (keep in sync).
 */
function estimateMrc721OpReturnScriptSize(metaidData: {
  operation: string;
  path: string;
  encryption?: string;
  version?: string;
  contentType: string;
  payload: string;
}): number {
  const parts: (string | Buffer)[] = ['metaid', metaidData.operation];
  parts.push((metaidData.path || '').toLowerCase());
  parts.push(metaidData.encryption || '0');
  parts.push(metaidData.version || '1.0');
  parts.push(metaidData.contentType || 'text/plain;utf-8');
  parts.push(Buffer.from(metaidData.payload, 'utf-8'));
  let size = 1; // OP_RETURN
  for (const part of parts) {
    const len = Buffer.isBuffer(part) ? part.length : Buffer.byteLength(part, 'utf8');
    if (len < 76) size += 1 + len;
    else if (len <= 0xff) size += 2 + len;
    else if (len <= 0xffff) size += 3 + len;
    else size += 5 + len; // OP_PUSHDATA4
  }
  return size;
}

/**
 * Upper-bound fee estimate for ONE pin write at the given fee rate (sat/vB):
 * mirrors createPinWorker's size accounting — base tx (62) + OP_RETURN script
 * + 2 P2PKH inputs (1 funding + 1 reserved, matching the draft-mode estimate)
 * + 1 change output. Every fee-facing surface labels this an ESTIMATE; exact
 * costs come from the write receipts.
 */
export function estimateMvcMrc721PinFeeSats(metaidData: {
  operation: string;
  path: string;
  encryption?: string;
  version?: string;
  contentType: string;
  payload: string;
}, feeRate: number): number {
  const scriptSize = estimateMrc721OpReturnScriptSize(metaidData);
  const txSize = 62 + scriptSize + 2 * MRC721_ESTIMATE_P2PKH_INPUT_SIZE + (9 + 43);
  return Math.ceil(txSize * Math.max(0, feeRate));
}

export type Mrc721IssueDisplayMode = 'ride_along' | 'batch_desc' | 'none';

export interface Mrc721IssueEstimateItem {
  name?: string;
  desc?: string;
  cover?: string;
  metadata?: unknown;
}

export interface Mrc721IssueEstimateInput {
  collectionName: string;
  name?: string;
  totalSupply?: number;
  royaltyRate?: number;
  desc?: string;
  website?: string;
  cover?: string;
  metadata?: unknown;
  /** Planned items (display info only; item pin payloads are empty JSON). */
  items?: Mrc721IssueEstimateItem[];
  /** How display info rides: per-mint item_desc, ONE batch item_desc, or none. */
  displayMode?: Mrc721IssueDisplayMode;
  /** false = add-to-existing (no collection_desc write in the plan). */
  registerCollection?: boolean;
  /**
   * Size coverless items' item_desc refs with a placeholder metafile cover
   * (default true): covers usually only exist after the uploads, and the
   * receipts must never exceed this upper bound.
   */
  assumeItemCovers?: boolean;
  /** File bodies to upload first (covers, item files, posters), by size. */
  uploads?: Array<{ label?: string; bytes: number }>;
  /** Fee rate in sat/vB; defaults to the resolved MVC createPin rate. */
  feeRate?: number;
}

export interface Mrc721IssueEstimateWrite {
  kind: 'collection_desc' | 'item_mint' | 'item_desc' | 'upload';
  path: string;
  payloadBytes: number;
  estimatedSats: number;
}

export interface Mrc721IssueEstimate {
  feeRate: number;
  displayMode: Mrc721IssueDisplayMode;
  registerCollection: boolean;
  itemCount: number;
  writes: Mrc721IssueEstimateWrite[];
  /** Protocol pin writes only (collection_desc + mints + item_desc). */
  protocolEstimatedSats: number;
  /** File-body uploads only (0 when no uploads were planned). */
  uploadEstimatedSats: number;
  totalEstimatedSats: number;
}

/** Placeholder item pinId (66 bytes) so batch item_desc payload sizes are realistic pre-mint. */
const MRC721_ESTIMATE_PLACEHOLDER_PINID = `${'0'.repeat(64)}i0`;

/** Placeholder cover URI with an extension — the longest common cover shape. */
const MRC721_ESTIMATE_PLACEHOLDER_COVER = `metafile://${'0'.repeat(64)}i0.jpeg`;

/**
 * Upper-bound fee for uploading one file body on-chain. Calibrated on the
 * 2026-11-08 issue: 5 JPEGs, 3,389,570 bytes in total, cost 3,753,133 sats at
 * 1 sat/vB (1.107 sats/byte, incl. per-tx overhead). 1.15/byte plus 600 per
 * file keeps a margin. Sponsored uploads cost the bot less, never more.
 */
export function estimateMvcFileUploadFeeSats(bytes: number, feeRate: number): number {
  const size = Math.max(0, Math.floor(Number(bytes) || 0));
  return Math.ceil((size * 1.15 + 600) * Math.max(0, feeRate));
}

function estimateMrc721PinWrite(
  kind: Mrc721IssueEstimateWrite['kind'],
  path: string,
  payload: string,
  feeRate: number,
): Mrc721IssueEstimateWrite {
  return {
    kind,
    path,
    payloadBytes: Buffer.byteLength(payload, 'utf8'),
    estimatedSats: estimateMvcMrc721PinFeeSats({
      operation: 'create',
      path,
      encryption: '0',
      version: '1.0.0',
      contentType: 'application/json',
      payload,
    }, feeRate),
  };
}

/**
 * Dry-run plan for an NFT issue (new album, or add-to-existing with
 * registerCollection false): validates every planned field with the SAME
 * builders the write tools use — invalid fields throw here, before any fee
 * is spent — and prices each pin write with the payload-aware upper bound,
 * plus the planned file-body uploads (usually the dominant cost).
 * Pure: no broadcast, no indexer calls, no filesystem. Item pinids do not
 * exist pre-mint, so item_desc payloads are sized with 66-byte placeholder
 * pinids (and placeholder covers unless assumeItemCovers is false).
 */
export function estimateMrc721Issue(input: Mrc721IssueEstimateInput): Mrc721IssueEstimate {
  const collectionName = validateMrc721CollectionName(input.collectionName);
  const feeRate = input.feeRate != null && Number.isFinite(input.feeRate) && input.feeRate > 0
    ? input.feeRate
    : resolveCreatePinFeeRate('mvc');
  const displayMode: Mrc721IssueDisplayMode = input.displayMode ?? 'batch_desc';
  const registerCollection = input.registerCollection !== false;
  const assumeItemCovers = input.assumeItemCovers !== false;
  const items = Array.isArray(input.items) ? input.items : [];
  if (items.length > MRC721_ITEM_DESC_BATCH_MAX_ITEMS) {
    throw new Error(`issue estimate supports at most ${MRC721_ITEM_DESC_BATCH_MAX_ITEMS} items per batch — split the issue`);
  }

  const writes: Mrc721IssueEstimateWrite[] = [];
  const root = `${MRC721_PATH_ROOT}/${collectionName}`;

  if (registerCollection) {
    // Validates name/totalSupply/royaltyRate/desc/website/cover/metadata.
    const content = buildMrc721CollectionDescContent({
      name: validateMrc721TextField(input.name, 'name', MRC721_FIELD_LIMITS.name) ?? collectionName,
      totalSupply: validateMrc721TotalSupply(input.totalSupply),
      royaltyRate: validateMrc721RoyaltyRate(input.royaltyRate),
      desc: validateMrc721TextField(input.desc, 'desc', MRC721_FIELD_LIMITS.desc),
      website: validateMrc721TextField(input.website, 'website', MRC721_FIELD_LIMITS.website),
      cover: normalizeMrc721CoverUri(input.cover),
      metadata: input.metadata,
    });
    writes.push(estimateMrc721PinWrite('collection_desc', `${root}/collection_desc`, JSON.stringify(content), feeRate));
  }

  // Validate item display info exactly like the mint path does.
  const validatedItems = items.map((item, index) => {
    const label = `items[${index}]`;
    const name = validateMrc721TextField(item.name, `${label}.name`, MRC721_FIELD_LIMITS.name);
    const desc = validateMrc721TextField(item.desc, `${label}.desc`, MRC721_FIELD_LIMITS.desc);
    const cover = normalizeMrc721CoverUri(item.cover, `${label}.cover`);
    const metadata = serializeMrc721Metadata(item.metadata, `${label}.metadata`);
    return { name, desc, cover, metadata };
  });
  // Sizing refs: a coverless item gets a placeholder cover unless the caller
  // opted out, so the item_desc estimate stays an upper bound when covers are
  // attached after the uploads.
  const sizingRefs = validatedItems.map((item) => ({
    pinid: MRC721_ESTIMATE_PLACEHOLDER_PINID,
    ...item,
    cover: item.cover ?? (assumeItemCovers ? MRC721_ESTIMATE_PLACEHOLDER_COVER : undefined),
  }));

  // Item mint pins: empty JSON payloads, auto-generated item paths (the
  // estimate uses a same-shape placeholder path for sizing).
  for (let index = 0; index < validatedItems.length; index += 1) {
    writes.push(estimateMrc721PinWrite('item_mint', `${root}/nft-estimate-${index + 1}`, '{}', feeRate));
  }

  if (displayMode === 'batch_desc' && sizingRefs.length > 0) {
    writes.push(estimateMrc721PinWrite('item_desc', `${root}/item_desc`, JSON.stringify(buildMrc721ItemDescContent(sizingRefs)), feeRate));
  } else if (displayMode === 'ride_along') {
    for (const ref of sizingRefs) {
      writes.push(estimateMrc721PinWrite('item_desc', `${root}/item_desc`, JSON.stringify(buildMrc721ItemDescContent([ref])), feeRate));
    }
  }

  const protocolEstimatedSats = writes.reduce((sum, write) => sum + write.estimatedSats, 0);
  const uploads = Array.isArray(input.uploads) ? input.uploads : [];
  for (const [index, upload] of uploads.entries()) {
    const bytes = Math.floor(Number(upload?.bytes));
    if (!Number.isFinite(bytes) || bytes < 0) {
      throw new Error(`uploads[${index}].bytes must be a non-negative integer`);
    }
    writes.push({
      kind: 'upload',
      path: String(upload.label || `upload-${index + 1}`),
      payloadBytes: bytes,
      estimatedSats: estimateMvcFileUploadFeeSats(bytes, feeRate),
    });
  }
  const totalEstimatedSats = writes.reduce((sum, write) => sum + write.estimatedSats, 0);

  return {
    feeRate,
    displayMode,
    registerCollection,
    itemCount: validatedItems.length,
    writes,
    protocolEstimatedSats,
    uploadEstimatedSats: totalEstimatedSats - protocolEstimatedSats,
    totalEstimatedSats,
  };
}

/** Metalet wallet-api host for MVC broadcast (same channel as mvcNftService). */
export const MRC721_METALET_HOST = 'https://www.metalet.space';

/**
 * Broadcast a signed MVC raw tx via the wallet-api v3 endpoint (same channel
 * as the NFT/token backends). Exported so hosts can inject it as
 * transferMrc721Item's broadcastTx dep without re-deriving the contract.
 */
export async function broadcastMvcTx(rawTx: string): Promise<string> {
  assertChainWriteAllowed();
  const response = await fetch(`${MRC721_METALET_HOST}/wallet-api/v3/tx/broadcast`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chain: 'mvc', net: 'livenet', rawTx }),
  });
  const json = await response.json() as { code?: number; message?: string; data?: string };
  return resolveBroadcastTxResult(rawTx, json);
}

/** Minimal raw-tx builder contract (satisfied by walletRawTxService). */
/** Minimal raw-tx builder contract (satisfied by walletRawTxService). */
export interface Mrc721RawTxBuildParams {
  metabotId: number;
  toAddress: string;
  amountSats: number;
  feeRate: number;
  includeOutpoints: Array<{ txid: string; vout: number; satoshis: number }>;
}

export interface Mrc721RawTxBuildResult {
  raw_tx: string;
  txid: string;
  spent_outpoints: string[];
}

export interface Mrc721TransferInput {
  store: MetabotStore;
  metabotId: number;
  pinId: string;
  toAddress: string;
  feeRate: number;
  /** Pre-fetched item info (tests); fetched from the indexer when omitted. */
  itemInfo?: Mrc721ItemSummary | null;
}

export interface Mrc721TransferResult {
  txId: string;
  pinId: string;
  toAddress: string;
  /** The item UTXO consumed (item/info output). */
  spentOutpoint: string;
  outputValue: number;
}

/**
 * R3 转移:spend the item pin's current UTXO as input 0 of a plain transfer
 * tx (no protocol message — the indexer rewrites ownership from the spend).
 * The forced outpoint (include_outpoints) + recipient-at-output-0 shape is
 * what the transfer detection keys on.
 */
export async function transferMrc721Item(
  deps: {
    buildRawTx: (store: MetabotStore, params: Mrc721RawTxBuildParams) => Promise<Mrc721RawTxBuildResult>;
    broadcastTx: (rawTx: string) => Promise<string>;
  },
  input: Mrc721TransferInput,
): Promise<Mrc721TransferResult> {
  const pinId = String(input.pinId ?? '').trim();
  if (!isMrc721PinId(pinId)) {
    throw new Error('mrc721_transfer requires a valid pin_id (64-hex txid + "i" + output index)');
  }
  const toAddress = String(input.toAddress ?? '').trim();
  if (!isMvcAddress(toAddress)) {
    throw new Error('mrc721_transfer requires a valid MVC address to send to');
  }

  const item = input.itemInfo !== undefined
    ? input.itemInfo
    : await fetchMrc721ItemInfo({ pinId });
  if (!item) {
    throw new Error(
      `MRC-721 item ${pinId} is not in the index yet (wrong pinId, or the pin is not confirmed/indexed). `
      + 'Verify with mrc721_item_info first.',
    );
  }
  if (item.burned) {
    throw new Error(`MRC-721 item ${pinId} is burned (melted down) and can no longer move.`);
  }
  if (item.genesisChainName && item.genesisChainName !== 'mvc') {
    throw new Error(
      `MRC-721 item ${pinId} is on chain "${item.genesisChainName}"; transfers in this version spend MVC UTXOs only `
      + '(BTC-side items are read-only for now).',
    );
  }

  const botAddress = input.store.getMetabotById(input.metabotId)?.mvc_address ?? '';
  if (!botAddress) {
    throw new Error('the session MetaBot has no MVC address');
  }
  if (item.ownerAddress && item.ownerAddress !== botAddress) {
    throw new Error(
      `MRC-721 item ${pinId} is currently owned by ${item.ownerAddress}, not this session bot (${botAddress}). `
      + 'The index may be stale — re-check with mrc721_item_info — or the item belongs to another wallet.',
    );
  }

  const outpoint = String(item.output ?? '').trim();
  const outpointMatch = /^([0-9a-fA-F]{64}):(\d+)$/.exec(outpoint);
  const outputValue = Number(item.outputValue);
  if (!outpointMatch || !Number.isInteger(outputValue) || outputValue <= 0) {
    throw new Error(
      `MRC-721 item ${pinId} has no spendable current UTXO in the index (output=${item.output || 'none'}). `
      + 'The index may be stale — re-check with mrc721_item_info.',
    );
  }

  const built = await deps.buildRawTx(input.store, {
    metabotId: input.metabotId,
    toAddress,
    amountSats: outputValue,
    feeRate: input.feeRate,
    includeOutpoints: [{
      txid: outpointMatch[1].toLowerCase(),
      vout: Number(outpointMatch[2]),
      satoshis: outputValue,
    }],
  });
  const txId = await deps.broadcastTx(built.raw_tx);
  // Record what the transfer spent (item outpoint + fee inputs) so the next
  // coin selection in this session excludes them until the wallet UTXO list
  // catches up (same guard as the directed-swap buy).
  recordMvcSpentOutpoints(input.metabotId, built.spent_outpoints);
  return {
    txId,
    pinId,
    toAddress,
    spentOutpoint: outpoint,
    outputValue,
  };
}

export {
  buyMrc721Listing,
  listMrc721MySellOrders,
  listMrc721SellOrderRecords,
  mrc721SellOrdersFromSqlite,
  recordMrc721Listing,
  sellMrc721Item,
  verifyMrc721Listing,
  MRC721_ATOMIC_SWAP_SIGHASH,
  MRC721_MIN_SELL_PRICE_SATS,
} from './mrc721AtomicSwapService';
export type { Mrc721AtomicSwapListing, Mrc721SellOrderView } from './mrc721AtomicSwapService';

// ---------------------------------------------------------------------------
// C3: MetaSo-P2P Market, Holders, Trades & CA Registry endpoints
// Accepts both code === 0 (C3 standard envelope) and code === 1 (legacy).
// ---------------------------------------------------------------------------

export interface Mrc721MarketFloorSeller {
  globalMetaId?: string;
  address?: string;
  name?: string;
  avatar?: string;
  isOnline?: boolean;
  shopMetaAppPinId?: string;
  itemPinId?: string;
  itemName?: string;
}

export interface Mrc721MarketTradeStats {
  totalTrades?: number;
  trades24h?: number;
  volumeMeMilli24h?: number;
  lastSalePriceMeMilli?: number;
  lastSaleAt?: number;
}

export interface Mrc721MarketCollectionSummary {
  collectionPinId: string;
  collectionName: string;
  displayTitle?: string;
  cover?: string;
  caVerified?: boolean;
  totalSupply?: number;
  mintedCount?: number;
  burnedCount?: number;
  holderCount?: number;
  listedCount?: number;
  listedMeCount?: number;
  listedCnyCount?: number;
  floorPriceMeMilli?: number | null;
  medianPriceMeMilli?: number | null;
  floorPriceCnyCents?: number | null;
  medianPriceCnyCents?: number | null;
  floorSeller?: Mrc721MarketFloorSeller | null;
  tradeStats?: Mrc721MarketTradeStats | null;
}

export interface Mrc721CollectionHolder {
  address: string;
  globalMetaId?: string;
  name?: string;
  avatar?: string;
  isOnline?: boolean;
  hasChatPubkey?: boolean;
  itemCount: number;
  listedItemCount?: number;
}

export interface Mrc721CollectionHoldersPage {
  holderCount: number;
  list: Mrc721CollectionHolder[];
  cursor?: string;
}

export interface Mrc721MarketTradeRecord {
  txId: string;
  itemPinId: string;
  itemName?: string;
  cover?: string;
  collectionPinId?: string;
  sellerAddress?: string;
  sellerMetaId?: string;
  buyerAddress?: string;
  buyerMetaId?: string;
  currency?: string;
  amountMilli?: number;
  amountCents?: number;
  priceSats?: number;
  settledAt?: number;
  verifiedSource?: string;
}

async function fetchMetasoMarketJson(
  localPath: string,
  query: Record<string, string | number | boolean | undefined> = {},
): Promise<unknown> {
  const base = getMetasoApiBase();
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value == null || value === '') continue;
    params.set(key, String(value));
  }
  const qs = params.toString();
  const response = await fetch(`${base}${localPath}${qs ? `?${qs}` : ''}`, {
    signal: AbortSignal.timeout(10_000),
  });
  let json: ManapiEnvelope<unknown> | null = null;
  try {
    json = (await response.json()) as ManapiEnvelope<unknown>;
  } catch {
    json = null;
  }
  if (!response.ok) {
    throw Object.assign(new Error(`metaso market read failed (HTTP ${response.status}): ${localPath}`), {
      mrc721Status: response.status,
    });
  }
  if (json?.code !== 0 && json?.code !== 1) {
    throw Object.assign(new Error(`metaso market read failed: ${json?.message || `code ${json?.code}`}`), {
      mrc721Code: json?.code,
    });
  }
  return json.data;
}

export async function fetchMrc721CaRegistry(): Promise<{
  verified: boolean;
  pinId?: string;
  officialMetaId?: string;
  updatedAt?: number;
  collections: Array<Record<string, unknown>>;
  officialBots: Array<Record<string, unknown>>;
} | null> {
  try {
    const data = await fetchMetasoMarketJson('/api/mrc721/ca/registry');
    if (!data || typeof data !== 'object') return null;
    const record = data as Record<string, unknown>;
    return {
      verified: record.verified === true,
      pinId: typeof record.pinId === 'string' ? record.pinId : undefined,
      officialMetaId: typeof record.officialMetaId === 'string' ? record.officialMetaId : undefined,
      updatedAt: Number.isFinite(Number(record.updatedAt)) ? Number(record.updatedAt) : undefined,
      collections: Array.isArray(record.collections) ? (record.collections as Array<Record<string, unknown>>) : [],
      officialBots: Array.isArray(record.officialBots) ? (record.officialBots as Array<Record<string, unknown>>) : [],
    };
  } catch (error) {
    const status = (error as { mrc721Status?: number }).mrc721Status;
    if (status === 404) return null;
    throw error;
  }
}

export async function fetchMrc721MarketCollections(params?: {
  caOnly?: boolean;
  keyword?: string;
  sort?: 'listed_desc' | 'volume_desc' | 'floor_me_asc' | 'newest';
  cursor?: string | number;
  size?: number;
}): Promise<Mrc721Page<Mrc721MarketCollectionSummary>> {
  const data = await fetchMetasoMarketJson('/api/mrc721/market/collections', {
    caOnly: params?.caOnly,
    keyword: params?.keyword,
    sort: params?.sort,
    cursor: params?.cursor,
    size: params?.size,
  });
  return normalizeMrc721List<Mrc721MarketCollectionSummary>(data);
}

export async function fetchMrc721MarketCollectionSummary(
  collectionPinId: string,
): Promise<Mrc721MarketCollectionSummary | null> {
  const id = String(collectionPinId ?? '').trim().toLowerCase();
  if (!isMrc721PinId(id)) {
    throw new Error('collectionPinId must be a valid pinId (<64hex>i<index>)');
  }
  try {
    const data = await fetchMetasoMarketJson(`/api/mrc721/market/collection/${encodeURIComponent(id)}/summary`);
    return (data && typeof data === 'object' ? data : null) as Mrc721MarketCollectionSummary | null;
  } catch (error) {
    const status = (error as { mrc721Status?: number }).mrc721Status;
    const code = (error as { mrc721Code?: unknown }).mrc721Code;
    if (status === 404 || code !== undefined) return null;
    throw error;
  }
}

export async function fetchMrc721MarketListings(params?: {
  collectionPinId?: string;
  seller?: string;
  itemPinId?: string;
  currency?: 'me' | 'fiat:CNY' | 'any' | `ft:${string}`;
  tokenAssetKey?: string;
  minPrice?: number;
  maxPrice?: number;
  onlineOnly?: boolean;
  caOnly?: boolean;
  keyword?: string;
  sort?: 'price_me_asc' | 'price_me_desc' | 'price_cny_asc' | 'price_cny_desc' | 'newest';
  cursor?: string | number;
  size?: number;
}): Promise<Mrc721Page<Mrc721MarketListing>> {
  const data = await fetchMetasoMarketJson('/api/mrc721/market/listings', {
    collectionPinId: params?.collectionPinId,
    seller: params?.seller,
    itemPinId: params?.itemPinId,
    currency: params?.currency,
    tokenAssetKey: params?.tokenAssetKey,
    minPrice: params?.minPrice,
    maxPrice: params?.maxPrice,
    onlineOnly: params?.onlineOnly,
    caOnly: params?.caOnly,
    keyword: params?.keyword,
    sort: params?.sort,
    cursor: params?.cursor,
    size: params?.size,
  });
  return normalizeMrc721List<Mrc721MarketListing>(data);
}

export async function fetchMrc721CollectionHolders(params: {
  pinId: string;
  cursor?: string | number;
  size?: number;
}): Promise<Mrc721CollectionHoldersPage> {
  const data = await fetchMetasoMarketJson('/api/mrc721/collection/holders', {
    pinId: params.pinId,
    cursor: params.cursor,
    size: params.size,
  }) as Record<string, unknown> | null;
  const list = Array.isArray(data?.list) ? (data.list as Mrc721CollectionHolder[]) : [];
  const holderCount = Number.isFinite(Number(data?.holderCount)) ? Number(data?.holderCount) : list.length;
  const cursor = typeof data?.cursor === 'string' && data.cursor ? data.cursor : undefined;
  return { holderCount, list, cursor };
}

export async function fetchMrc721MarketTrades(params?: {
  collectionPinId?: string;
  itemPinId?: string;
  party?: string;
  cursor?: string | number;
  size?: number;
}): Promise<Mrc721Page<Mrc721MarketTradeRecord>> {
  const data = await fetchMetasoMarketJson('/api/mrc721/market/trades', {
    collectionPinId: params?.collectionPinId,
    itemPinId: params?.itemPinId,
    party: params?.party,
    cursor: params?.cursor,
    size: params?.size,
  });
  return normalizeMrc721List<Mrc721MarketTradeRecord>(data);
}
