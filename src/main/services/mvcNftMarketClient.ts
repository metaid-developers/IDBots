/**
 * HTTP client for the MetaID Market NFT market (`metaid.market/nft`).
 *
 * The market is an NFT v3 + Market V2 venue: every listing is an on-chain
 * `NftSellForSpaceV2` / `NftSellForFtV2` (proto 107 / 108) contract utxo and the
 * service indexes them (HIGUN indexer + on-chain re-verification). Trades are a
 * draft protocol — the service builds the transactions, the wallet signs the
 * inputs it owns (nothing else ever leaves the wallet), and the service
 * verifies and broadcasts the whole batch at the final step:
 *
 *   POST /{list|buy|cancel|refund}/prepare  -> { draftId, signRequests, ... }
 *   POST /finalize { draftId, signatures }  -> next step's signRequests, or the result
 *
 * Pure Node/TypeScript with zero Electron dependencies so unit tests and
 * headless services can import and verify it directly.
 */

import { solveHumanPoWSync } from './mvcOrderbookClient';
import { isMvcFtV3CodeHash } from '../libs/mvcFtV3';
import { NFT_V3_CODE_HASH } from '../libs/mvc-nft-market-v2';

export const DEFAULT_MVC_NFT_MARKET_API_BASE = 'https://api.metaid.market/api-market/api/v1/nft';
export const HUMAN_VERIFY_REQUIRED_CODE = 4031;

/** Only NFT v3 collections trade on Market V2; the legacy contracts are retired. */
export const MVC_NFT_V3_CODE_HASH = NFT_V3_CODE_HASH;
/** The pre-v3 canary collection the market keeps out of every listing surface. */
export const ABANDONED_MVC_NFT_CANARY_GENESIS = 'f1bb5ab2882ea5874c616798faee7906917e4f0f';
/** SPACE listings cannot be priced below the dust limit (contract rule). */
export const NFT_MARKET_SPACE_MIN_PRICE_SATS = 546n;

export type NftMarketListingSort = 'newest' | 'price_asc' | 'price_desc' | 'token_asc' | 'token_desc';
export type NftMarketAction = 'list' | 'buy' | 'cancel' | 'refund';
export type NftMarketListingKind = 'space' | 'ft';

export interface NftMarketCurrency {
  id?: number;
  key: string;
  symbol: string;
  kind?: 'space' | 'ft';
  codeHash?: string;
  tokenId?: string;
  decimals: number;
  iconUrl?: string;
  enabled?: number | boolean;
  sortOrder?: number;
}

/** Buyer platform fee rule: `ceil(price * feeBps / 10000)`, floored at `feeMinUnits` (display units). */
export interface NftMarketConfig {
  feeBps: number;
  feeMinUnits: string;
}

export interface NftMarketCollectionStats {
  listedCount?: number;
  floors?: Record<string, string>;
  supply?: number;
  volume24h?: Record<string, string>;
  sales24h?: Record<string, number>;
}

export interface NftMarketCollection {
  id?: number;
  codeHash: string;
  genesis: string;
  name: string;
  description?: string;
  avatarUrl?: string;
  bannerUrl?: string;
  bannerMobileUrl?: string;
  sortOrder?: number;
  visible?: number | boolean;
  allowedCurrencies?: string | string[];
  supplyOverride?: number;
  previewImages?: string[];
  stats?: NftMarketCollectionStats;
}

export interface NftMarketBanner {
  id?: number;
  title?: string;
  subtitle?: string;
  imageUrl?: string;
  mobileImageUrl?: string;
  linkUrl?: string;
  sortOrder?: number;
  visible?: number | boolean;
  startAt?: number;
  endAt?: number;
}

/** A live on-chain listing. All amounts are raw integer strings in the listing currency. */
export interface NftMarketListing {
  outpoint: string;
  txid: string;
  vout: number;
  kind: NftMarketListingKind;
  codeHash: string;
  genesis: string;
  tokenIndex: number;
  seller: string;
  contractAddress: string;
  currency: NftMarketCurrency;
  /** Ask, in raw units of `currency`. */
  price: string;
  /** Platform fee the buyer pays on top of the ask. */
  buyerFee: string;
  /** `price + buyerFee` — what the buyer spends, before miner fees. */
  total: string;
  name?: string;
  imageUrl?: string;
  confirmed?: boolean;
  locked?: boolean;
  height?: number;
  listedAt?: number;
}

export interface NftMarketTrade {
  id?: number;
  outpoint?: string;
  kind: 'sale' | 'cancel';
  codeHash?: string;
  genesis?: string;
  tokenIndex: number;
  currencyKey?: string;
  currency?: NftMarketCurrency;
  price: string;
  fee?: string;
  seller?: string;
  buyer?: string;
  txid?: string;
  source?: string;
  createdAt?: number;
  name?: string;
  imageUrl?: string;
}

export interface NftMarketOwnedItem {
  codeHash: string;
  genesis: string;
  tokenIndex: number;
  name?: string;
  imageUrl?: string;
  txid?: string;
  vout?: number;
  address?: string;
}

/** `/wallet` listing rows are slimmer than `/listings` rows. */
export interface NftMarketWalletListing {
  outpoint: string;
  genesis: string;
  tokenIndex: number;
  kind: NftMarketListingKind;
  currencyKey?: string;
  price: string;
  codeHash?: string;
  seller?: string;
  contractAddress?: string;
}

export type NftMarketDepositStatus = 'pending' | 'settled' | 'refundable' | 'refunded';

/** An FT buy deposit whose settle never happened; `refundable` ones can be reclaimed. */
export interface NftMarketDeposit {
  buyer?: string;
  listingOutpoint?: string;
  contractTxid: string;
  contractVout: number;
  tokenTxid: string;
  tokenVout: number;
  currencyKey?: string;
  amount?: string;
  status?: NftMarketDepositStatus | string;
  settleTxid?: string;
  refundTxid?: string;
}

export interface NftMarketProfile {
  address: string;
  name?: string;
  avatar?: string;
  metaid?: string;
}

export interface NftMarketItemDetail {
  genesis?: string;
  codeHash?: string;
  tokenIndex?: number;
  name?: string;
  imageUrl?: string;
  icon?: string;
  description?: string;
  website?: string;
  issuerName?: string;
  nftId?: string;
  metaOutputIndex?: number;
  sensibleId?: string;
  tokenSupply?: number;
  chain?: string;
  format?: string;
  owner?: NftMarketProfile | null;
  issuer?: NftMarketProfile | null;
  listing?: NftMarketListing | null;
  trades?: NftMarketTrade[];
}

export interface NftMarketSignRequestItem {
  txIndex: number;
  inputIndex: number;
  txHex: string;
  scriptHex: string;
  satoshis: number;
  /** Always SIGHASH_ALL | FORKID (0x41) for this market. */
  sigtype?: number;
  address?: string;
  /** `p2pkh` for wallet inputs; `nft_transfer` / `token_transfer` for contract inputs. */
  kind?: string;
  message?: string;
}

export interface NftMarketUserSignatureInput {
  txIndex: number;
  inputIndex: number;
  sig: string;
  publicKey: string;
}

export interface NftMarketDraftResult {
  draftId: string;
  action?: string;
  status: 'awaiting_signature' | 'completed' | 'failed';
  step?: number;
  totalSteps?: number;
  txids?: string[];
  txHexes?: string[];
  verified?: boolean;
  broadcasted?: boolean;
  error?: string;
  result?: Record<string, unknown>;
  signRequests?: NftMarketSignRequestItem[];
  reservationId?: string;
}

export interface NftMarketListingsPage {
  items: NftMarketListing[];
  total: number;
  nextCursor?: string;
}

export interface NftMarketWalletView {
  owned: NftMarketOwnedItem[];
  listings: NftMarketWalletListing[];
  deposits: NftMarketDeposit[];
}

export interface NftMarketCurrencies {
  currencies: NftMarketCurrency[];
  feeBps: number;
  feeMinUnits: string;
}

export class MvcNftMarketApiError extends Error {
  readonly code?: number;
  readonly httpStatus?: number;
  /** `{ need, have, limit? }` when a draft cannot be funded. */
  readonly fundingShortfall?: { need?: string | number; have?: string | number; limit?: number | string };

  constructor(
    message: string,
    opts?: {
      code?: number;
      httpStatus?: number;
      fundingShortfall?: { need?: string | number; have?: string | number; limit?: number | string };
    },
  ) {
    super(message);
    this.name = 'MvcNftMarketApiError';
    this.code = opts?.code;
    this.httpStatus = opts?.httpStatus;
    this.fundingShortfall = opts?.fundingShortfall;
  }
}

interface NftMarketApiEnvelope<T> {
  code: number;
  message?: string;
  error_code?: string;
  data?: T;
  fundingShortfall?: { need?: string | number; have?: string | number; limit?: number | string };
}

interface HumanChallengePayload {
  provider?: string;
  challenge: string;
  difficulty: number;
  expiresAt?: number;
}

export function isMvcNftV3CodeHash(codeHash?: string | null): boolean {
  return String(codeHash || '').trim().toLowerCase() === MVC_NFT_V3_CODE_HASH;
}

export function isAbandonedNftGenesis(genesis?: string | null): boolean {
  return String(genesis || '').trim().toLowerCase() === ABANDONED_MVC_NFT_CANARY_GENESIS;
}

/** Currency keys are `SPACE` or `<ft v3 codeHash>:<ft tokenID>`. */
export function isAllowedNftCurrencyKey(key?: string | null): boolean {
  const k = String(key || '').trim();
  if (!k) return false;
  if (k.toUpperCase() === 'SPACE') return true;
  const idx = k.indexOf(':');
  if (idx <= 0) return false;
  return isMvcFtV3CodeHash(k.slice(0, idx).trim()) && k.slice(idx + 1).trim().length > 0;
}

export function isAllowedNftCurrency(
  currency?: Partial<NftMarketCurrency> | null,
  kind?: string,
): boolean {
  if (!currency) return kind !== 'ft';
  const key = String(currency.key || '').trim();
  const isFt = kind === 'ft' || currency.kind === 'ft' || Boolean(key && key.includes(':'));
  if (!isFt) {
    return !key
      || key.toUpperCase() === 'SPACE'
      || String(currency.symbol || '').trim().toUpperCase() === 'SPACE';
  }
  const codeHash = currency.codeHash || (key.includes(':') ? key.split(':')[0] : '');
  return isMvcFtV3CodeHash(codeHash);
}

export function isAllowedNftCollection(collection?: Partial<NftMarketCollection> | null): boolean {
  if (!collection) return false;
  return isMvcNftV3CodeHash(collection.codeHash) && !isAbandonedNftGenesis(collection.genesis);
}

export function isAllowedNftListing(listing?: Partial<NftMarketListing> | null): boolean {
  if (!listing) return false;
  if (!isMvcNftV3CodeHash(listing.codeHash)) return false;
  if (isAbandonedNftGenesis(listing.genesis)) return false;
  return isAllowedNftCurrency(listing.currency, listing.kind);
}

/**
 * Buyer platform fee in raw units — the market rule the service applies at
 * list time: `ceil(price * feeBps / 10000)`, never below `feeMinRaw`.
 */
export function calcNftMarketBuyerFee(price: bigint, feeBps: number, feeMinRaw: bigint): bigint {
  const fee = (price * BigInt(Math.max(0, Math.floor(feeBps || 0))) + 9999n) / 10000n;
  return fee > feeMinRaw ? fee : feeMinRaw;
}

/**
 * Convert a display-unit amount (`"0.00002"`) to raw units with `decimals`,
 * rounding up when the value is more precise than the currency allows (same
 * rule as the service's `DecimalUnitsToRaw`).
 */
export function displayUnitsToRaw(units: string, decimals: number): bigint {
  const trimmed = String(units || '').trim();
  if (!trimmed || trimmed.startsWith('-') || decimals < 0) return 1n;
  const [wholeRaw = '', fracRaw = ''] = trimmed.split('.', 2) as [string?, string?];
  if (!/^\d*$/.test(wholeRaw) || !/^\d*$/.test(fracRaw) || (wholeRaw === '' && fracRaw === '')) return 1n;
  const whole = wholeRaw || '0';
  let frac = fracRaw.slice(0, decimals);
  while (frac.length < decimals) frac += '0';
  let raw = BigInt((whole + frac).replace(/^0+/, '') || '0');
  if (fracRaw.length > decimals && /[1-9]/.test(fracRaw.slice(decimals))) raw += 1n;
  if (raw === 0n && /[1-9]/.test(whole + fracRaw)) raw = 1n;
  return raw;
}

/** Raw units -> display string with exactly `decimals` fractional digits, untrimmed. */
export function rawToDisplayUnits(raw: bigint | string | number, decimals: number): string {
  const value = BigInt(raw);
  const base = 10n ** BigInt(Math.max(0, decimals));
  const whole = value / base;
  const frac = (value % base).toString().padStart(decimals, '0');
  return decimals > 0 ? `${whole}.${frac}` : whole.toString();
}

/** Raw units -> short display string (trailing zeros trimmed). */
export function formatNftMarketAmount(raw: bigint | string | number | undefined | null, decimals = 8): string {
  if (raw == null || raw === '') return '0';
  let text: string;
  try {
    text = rawToDisplayUnits(BigInt(raw), decimals);
  } catch {
    return '0';
  }
  if (text.includes('.')) text = text.replace(/0+$/, '').replace(/\.$/, '');
  return text || '0';
}

// ---------- blind boxes ----------

/** A blind box on the market's NFT section: NFTs a creator deposited, drawn at random for a fixed unit price. */
export interface NftBlindboxBox {
  id: number;
  assetStandard?: string;
  collectionPinId?: string;
  collectionName?: string;
  codeHash?: string;
  genesis?: string;
  title: string;
  subtitle?: string;
  description?: string;
  coverUrl?: string;
  bannerUrl?: string;
  creatorAddress?: string;
  creatorName?: string;
  /** Where the creator's share of a draw is paid. */
  payoutAddress?: string;
  currencyKey: string;
  currencySymbol: string;
  currencyKind: 'space' | 'ft';
  currencyDecimals: number;
  ftCodeHash?: string;
  ftTokenId?: string;
  /** Raw units of the currency. */
  unitPrice: string;
  /** Market fee in basis points, taken out of the price. */
  saleFeeBps: number;
  totalSupply?: number;
  soldCount?: number;
  maxPerWallet?: number;
  allowMultiDraw?: number | boolean;
  startAt?: number;
  endAt?: number;
  status: string;
  salePhase?: string;
  remainingCount?: number;
  availableCount?: number;
  featured?: number;
  createdAt?: number;
}

export interface NftBlindboxWonItem {
  itemId?: number;
  itemIndex?: number;
  pinId?: string;
  tokenIndex?: number;
  name?: string;
  imageUrl?: string;
  deliveryVout?: number;
}

/** One draw order of a wallet: what it paid and what it won. */
export interface NftBlindboxOrder {
  orderId: string;
  boxId: number;
  buyerAddress?: string;
  drawCount: number;
  currencyKey?: string;
  currencySymbol?: string;
  currencyDecimals?: number;
  totalAmount: string;
  creatorAmount?: string;
  feeAmount?: string;
  payTxid?: string;
  deliveryTxid?: string;
  status: string;
  wonItems?: NftBlindboxWonItem[];
  createdAt?: number;
}

/** The market's fee / switch settings for blind boxes. */
export interface NftBlindboxConfig {
  enabled?: boolean;
  saleFeeBps?: number;
  platformFeeAddress?: string;
  listingFeeEnabled?: boolean;
  listingFeeAmount?: string;
  orderLeaseTtlSec?: number;
}

/** A sign request in the blind box vault's shape (note `sighashType`). */
export interface NftBlindboxSignRequest {
  txIndex?: number;
  txHex: string;
  inputIndex: number;
  scriptHex: string;
  satoshis: number;
  address?: string;
  sighashType?: number;
  kind?: string;
  description?: string;
}

/** What `draw/prepare` returns: the payment draft the buyer is asked to sign. */
export interface NftBlindboxDrawDraft {
  orderId: string;
  boxId: number;
  drawCount: number;
  currencyKey: string;
  currencyKind: 'space' | 'ft';
  currencySymbol: string;
  currencyDecimals: number;
  unitPrice: string;
  totalAmount: string;
  creatorAmount: string;
  feeAmount: string;
  saleFeeBps: number;
  draftId: string;
  step: number;
  totalSteps: number;
  signRequests?: NftBlindboxSignRequest[];
  leaseUntil?: number;
}

export interface NftBlindboxDrawResult {
  orderId: string;
  boxId: number;
  status: 'awaiting_signature' | 'delivered' | 'delivery_pending' | string;
  step?: number;
  totalSteps?: number;
  draftId?: string;
  signRequests?: NftBlindboxSignRequest[];
  payTxid?: string;
  deliveryTxid?: string;
  wonItems?: NftBlindboxWonItem[];
  errorMsg?: string;
}

export interface NftBlindboxUserSignature {
  txIndex: number;
  inputIndex: number;
  sigHex: string;
  pubKeyHex: string;
}

export interface MvcNftMarketClientOptions {
  baseUrl?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export class MvcNftMarketClient {
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  /** Set once the gateway has asked for a human-verification header set. */
  private powSeen = false;

  constructor(options: MvcNftMarketClientOptions = {}) {
    const envBase = (
      options.baseUrl
      || process.env.IDBOTS_NFT_MARKET_API_BASE
      || DEFAULT_MVC_NFT_MARKET_API_BASE
    ).trim().replace(/\/+$/, '');
    this.baseUrl = envBase.endsWith('/api/v1/nft') ? envBase : `${envBase}/api/v1/nft`;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  getBaseUrl(): string {
    return this.baseUrl;
  }

  getHumanChallengeUrl(): string {
    if (this.baseUrl.endsWith('/api/v1/nft')) {
      return `${this.baseUrl.slice(0, -'/api/v1/nft'.length)}/api/v1/auth/human-challenge`;
    }
    return `${this.baseUrl.replace(/\/+$/, '')}/auth/human-challenge`;
  }

  private async fetchRawJson(
    url: string,
    init: RequestInit,
    timeoutMs = this.timeoutMs,
  ): Promise<{ status: number; body: NftMarketApiEnvelope<unknown> }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await this.fetchImpl(url, { ...init, signal: controller.signal });
      const text = await res.text();
      let parsed: NftMarketApiEnvelope<unknown>;
      try {
        parsed = JSON.parse(text) as NftMarketApiEnvelope<unknown>;
      } catch {
        throw new MvcNftMarketApiError(
          `NFT market API returned non-JSON response (HTTP ${res.status}): ${text.slice(0, 200)}`,
          { httpStatus: res.status },
        );
      }
      return { status: res.status, body: parsed };
    } catch (err) {
      if (err instanceof MvcNftMarketApiError) throw err;
      if (err instanceof Error && err.name === 'AbortError') {
        throw new MvcNftMarketApiError(`NFT market API request timed out after ${timeoutMs}ms`);
      }
      throw new MvcNftMarketApiError(err instanceof Error ? err.message : String(err));
    } finally {
      clearTimeout(timer);
    }
  }

  private unwrapEnvelope<T>(status: number, body: NftMarketApiEnvelope<T> | null): T {
    if (!body || typeof body.code !== 'number') {
      throw new MvcNftMarketApiError(`Invalid NFT market API response (HTTP ${status})`, {
        httpStatus: status,
      });
    }
    if (body.code !== 0) {
      const rawMsg = typeof body.message === 'string' && body.message.trim()
        ? body.message.trim()
        : `NFT market API error (code ${body.code})`;
      const errCode = typeof body.error_code === 'string' ? body.error_code.trim() : '';
      throw new MvcNftMarketApiError(
        errCode && !rawMsg.includes(errCode) ? `[${errCode}] ${rawMsg}` : rawMsg,
        {
          code: body.code,
          httpStatus: status,
          ...(body.fundingShortfall ? { fundingShortfall: body.fundingShortfall } : {}),
        },
      );
    }
    return (body.data ?? ({} as T)) as T;
  }

  private async get<T>(path: string, params?: Record<string, string | number | undefined>): Promise<T> {
    const qs = new URLSearchParams();
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        if (v !== undefined && v !== '') qs.set(k, String(v));
      }
    }
    const query = qs.toString();
    const { status, body } = await this.fetchRawJson(
      `${this.baseUrl}${path}${query ? `?${query}` : ''}`,
      { method: 'GET', headers: { Accept: 'application/json', 'X-Client-Type': 'web' } },
    );
    return this.unwrapEnvelope<T>(status, body as NftMarketApiEnvelope<T>);
  }

  private async post<T>(path: string, payload: unknown, extraHeaders?: Record<string, string>, timeoutMs = this.timeoutMs): Promise<T> {
    const { status, body } = await this.fetchRawJson(
      `${this.baseUrl}${path}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'X-Client-Type': 'web',
          ...extraHeaders,
        },
        body: JSON.stringify(payload),
      },
      timeoutMs,
    );
    return this.unwrapEnvelope<T>(status, body as NftMarketApiEnvelope<T>);
  }

  /** Fetch and solve one single-use HumanVerifyStrict PoW header set. */
  private async acquireHumanPoWHeaders(): Promise<Record<string, string>> {
    const { status, body } = await this.fetchRawJson(this.getHumanChallengeUrl(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Client-Type': 'web' },
    });
    const payload = this.unwrapEnvelope<HumanChallengePayload>(status, body as NftMarketApiEnvelope<HumanChallengePayload>);
    if (!payload?.challenge || typeof payload.difficulty !== 'number') {
      throw new MvcNftMarketApiError('Invalid human-challenge payload from NFT market API');
    }
    return {
      'X-Client-Type': 'web',
      'X-PoW-Challenge': payload.challenge,
      'X-PoW-Nonce': solveHumanPoWSync(payload.challenge, payload.difficulty),
    };
  }

  private isHumanVerifyRequired(err: unknown): boolean {
    return err instanceof MvcNftMarketApiError
      && (err.code === HUMAN_VERIFY_REQUIRED_CODE || err.httpStatus === 403);
  }

  /**
   * POST to a HumanVerifyStrict-protected write route. The gateway only asks
   * for the proof when it enforces, so the first call goes without one and is
   * retried with a solved challenge on a 403 / 4031; later calls attach one
   * up front.
   */
  private async postWithHumanVerify<T>(path: string, payload: unknown, timeoutMs = 45_000): Promise<T> {
    if (this.powSeen) {
      try {
        return await this.post<T>(path, payload, await this.acquireHumanPoWHeaders(), timeoutMs);
      } catch (err) {
        if (!this.isHumanVerifyRequired(err)) throw err;
      }
    }
    try {
      return await this.post<T>(path, payload, undefined, timeoutMs);
    } catch (err) {
      if (!this.isHumanVerifyRequired(err)) throw err;
      this.powSeen = true;
      return this.post<T>(path, payload, await this.acquireHumanPoWHeaders(), timeoutMs);
    }
  }

  async getConfig(): Promise<NftMarketConfig> {
    const data = await this.get<Partial<NftMarketConfig>>('/config');
    return {
      feeBps: Number(data?.feeBps ?? 0),
      feeMinUnits: String(data?.feeMinUnits ?? '0'),
    };
  }

  async getCurrencies(): Promise<NftMarketCurrencies> {
    const data = await this.get<Partial<NftMarketCurrencies> | NftMarketCurrency[]>('/currencies');
    const raw = Array.isArray(data)
      ? data
      : (data && 'currencies' in data && Array.isArray(data.currencies)
          ? data.currencies
          : (data && 'items' in data && Array.isArray(data.items) ? data.items : []));
    const meta = (Array.isArray(data) ? {} : data) as Partial<NftMarketCurrencies>;
    return {
      currencies: raw
        .filter((cur): cur is NftMarketCurrency => isAllowedNftCurrency(cur, cur.kind))
        .map((cur) => ({ ...cur, decimals: Number.isFinite(cur.decimals) ? cur.decimals : 8 })),
      feeBps: Number(meta.feeBps ?? 0),
      feeMinUnits: String(meta.feeMinUnits ?? '0'),
    };
  }

  async getHome(): Promise<{ banners: NftMarketBanner[]; collections: NftMarketCollection[] }> {
    const data = await this.get<{ banners?: NftMarketBanner[]; collections?: NftMarketCollection[] }>('/home');
    return {
      banners: Array.isArray(data?.banners) ? data.banners : [],
      collections: (Array.isArray(data?.collections) ? data.collections : [])
        .filter(isAllowedNftCollection)
        .map((collection) => sanitizeCollectionV3(normalizeCollection(collection))),
    };
  }

  /** 404s for collections the market has not registered (they can still be traded on chain). */
  async getCollection(genesis: string): Promise<NftMarketCollection> {
    const normalized = String(genesis || '').trim().toLowerCase();
    if (isAbandonedNftGenesis(normalized)) {
      throw new MvcNftMarketApiError('This collection is retired; only MCP01 NFT v3 collections trade here.', {
        code: 403,
      });
    }
    const collection = await this.get<NftMarketCollection>(`/collections/${encodeURIComponent(normalized)}`);
    if (!isAllowedNftCollection(collection)) {
      throw new MvcNftMarketApiError('Only MCP01 NFT v3 collections are supported; legacy NFT contracts are disabled.', {
        code: 403,
      });
    }
    return sanitizeCollectionV3(normalizeCollection(collection));
  }

  async getListings(params: {
    genesis: string;
    currency?: string;
    sort?: NftMarketListingSort;
    q?: string;
    cursor?: number | string;
    size?: number;
  }): Promise<NftMarketListingsPage> {
    const data = await this.get<Partial<NftMarketListingsPage>>('/listings', {
      genesis: String(params.genesis || '').trim().toLowerCase(),
      currency: params.currency,
      sort: params.sort ?? 'newest',
      q: params.q,
      cursor: params.cursor,
      size: Math.min(200, Math.max(1, Math.floor(params.size ?? 50))),
    });
    const rawItems = Array.isArray(data?.items) ? data.items : [];
    const items = rawItems
      .filter((item): item is NftMarketListing => isAllowedNftListing(item))
      .map(normalizeListing);
    return {
      items,
      total: Math.max(0, Number(data?.total ?? rawItems.length) - (rawItems.length - items.length)),
      ...(data?.nextCursor ? { nextCursor: String(data.nextCursor) } : {}),
    };
  }

  async getItem(genesis: string, tokenIndex: number | string): Promise<NftMarketItemDetail> {
    const item = await this.get<NftMarketItemDetail>(
      `/items/${encodeURIComponent(String(genesis || '').trim().toLowerCase())}/${encodeURIComponent(String(tokenIndex).trim())}`,
    );
    return {
      ...item,
      listing: item?.listing && isAllowedNftListing(item.listing) ? normalizeListing(item.listing) : null,
      trades: (Array.isArray(item?.trades) ? item.trades : [])
        .filter((trade) => (
          (!trade.codeHash || isMvcNftV3CodeHash(trade.codeHash))
          && !isAbandonedNftGenesis(trade.genesis)
          && (!trade.currencyKey || isAllowedNftCurrencyKey(trade.currencyKey))
          && (!trade.currency || isAllowedNftCurrency(trade.currency))
        )),
    };
  }

  async getWallet(params: { address: string; genesis?: string }): Promise<NftMarketWalletView> {
    const data = await this.get<Partial<NftMarketWalletView>>('/wallet', {
      address: String(params.address || '').trim(),
      genesis: params.genesis ? String(params.genesis).trim().toLowerCase() : undefined,
    });
    return {
      owned: (Array.isArray(data?.owned) ? data.owned : [])
        .filter((o) => isMvcNftV3CodeHash(o.codeHash) && !isAbandonedNftGenesis(o.genesis)),
      listings: (Array.isArray(data?.listings) ? data.listings : [])
        .filter((l) => (
          (!l.codeHash || isMvcNftV3CodeHash(l.codeHash))
          && !isAbandonedNftGenesis(l.genesis)
          && (!l.currencyKey || isAllowedNftCurrencyKey(l.currencyKey))
        )),
      deposits: (Array.isArray(data?.deposits) ? data.deposits : [])
        .filter((d) => !d.currencyKey || isAllowedNftCurrencyKey(d.currencyKey)),
    };
  }

  async getActivity(params: { genesis?: string; size?: number } = {}): Promise<NftMarketTrade[]> {
    const data = await this.get<{ trades?: NftMarketTrade[]; items?: NftMarketTrade[] } | NftMarketTrade[]>('/activity', {
      genesis: params.genesis ? String(params.genesis).trim().toLowerCase() : undefined,
      size: Math.min(200, Math.max(1, Math.floor(params.size ?? 30))),
    });
    const raw = Array.isArray(data) ? data : (data?.trades || data?.items || []);
    return raw.filter((trade) => (
      (!trade.codeHash || isMvcNftV3CodeHash(trade.codeHash))
      && !isAbandonedNftGenesis(trade.genesis)
      && (!trade.currencyKey || isAllowedNftCurrencyKey(trade.currencyKey))
      && (!trade.currency || isAllowedNftCurrency(trade.currency))
    ));
  }

  async prepareList(payload: {
    kind: NftMarketListingKind;
    sellerAddress: string;
    codeHash: string;
    genesis: string;
    tokenIndex: number | string;
    /** Raw units of the listing currency. */
    price: string;
    ftCodeHash?: string;
    ftTokenID?: string;
  }): Promise<NftMarketDraftResult> {
    return this.postWithHumanVerify<NftMarketDraftResult>('/list/prepare', payload);
  }

  async prepareBuy(payload: {
    buyerAddress: string;
    listing: { txid: string; vout: number; genesis?: string };
    /** Ceiling for ask + platform fee; the service refuses above it. */
    maxTotalSpend?: string;
  }): Promise<NftMarketDraftResult> {
    return this.postWithHumanVerify<NftMarketDraftResult>('/buy/prepare', payload);
  }

  async prepareCancel(payload: {
    sellerAddress: string;
    listing: { txid: string; vout: number; genesis?: string };
  }): Promise<NftMarketDraftResult> {
    return this.postWithHumanVerify<NftMarketDraftResult>('/cancel/prepare', payload);
  }

  async prepareRefund(payload: {
    buyerAddress: string;
    deposit: { contractTxid: string; contractVout: number; tokenTxid: string; tokenVout: number };
  }): Promise<NftMarketDraftResult> {
    return this.postWithHumanVerify<NftMarketDraftResult>('/refund/prepare', payload);
  }

  async finalize(payload: {
    draftId: string;
    signatures: NftMarketUserSignatureInput[];
  }): Promise<NftMarketDraftResult> {
    return this.postWithHumanVerify<NftMarketDraftResult>('/finalize', payload, 90_000);
  }

  // ---------- blind boxes ----------

  /** Blind boxes on sale (`active` and `sold_out` unless `status` narrows it). */
  async getBlindboxList(params: { featured?: boolean; page?: number; size?: number } = {}): Promise<{
    boxes: NftBlindboxBox[];
    total: number;
  }> {
    const page = await this.get<{ list?: NftBlindboxBox[]; total?: number }>('/blindbox/list', {
      featured: params.featured ? 'true' : undefined,
      page: params.page,
      size: params.size,
    });
    return { boxes: Array.isArray(page?.list) ? page.list : [], total: Number(page?.total ?? 0) };
  }

  async getBlindboxConfig(): Promise<NftBlindboxConfig> {
    return this.get<NftBlindboxConfig>('/blindbox/config');
  }

  async getBlindboxDetail(boxId: number | string): Promise<NftBlindboxBox> {
    return this.get<NftBlindboxBox>(`/blindbox/${encodeURIComponent(String(boxId))}`);
  }

  /** Recent draws of a box: what others paid and won. */
  async getBlindboxActivity(boxId: number | string, limit = 20): Promise<NftBlindboxOrder[]> {
    const page = await this.get<{ list?: NftBlindboxOrder[] }>(`/blindbox/${encodeURIComponent(String(boxId))}/activity`, {
      limit: Math.max(1, Math.min(50, limit)),
    });
    return Array.isArray(page?.list) ? page.list : [];
  }

  async getMyBlindboxOrders(params: {
    address: string;
    boxId?: number | string;
    page?: number;
    size?: number;
  }): Promise<{ orders: NftBlindboxOrder[]; total: number }> {
    const page = await this.get<{ list?: NftBlindboxOrder[]; total?: number }>('/blindbox/orders/mine', {
      buyerAddress: params.address,
      boxId: params.boxId,
      page: params.page,
      size: params.size,
    });
    return { orders: Array.isArray(page?.list) ? page.list : [], total: Number(page?.total ?? 0) };
  }

  /** Asks the market to reserve `drawCount` draws and build the payment. Reserves stock for ~90 s. */
  async prepareBlindboxDraw(payload: {
    boxId: number | string;
    buyerAddress: string;
    drawCount: number;
  }): Promise<NftBlindboxDrawDraft> {
    return this.postWithHumanVerify<NftBlindboxDrawDraft>(
      `/blindbox/${encodeURIComponent(String(payload.boxId))}/draw/prepare`,
      { buyerAddress: payload.buyerAddress, drawCount: payload.drawCount },
    );
  }

  async finalizeBlindboxDraw(payload: {
    orderId: string;
    buyerAddress: string;
    draftId: string;
    signatures: NftBlindboxUserSignature[];
  }): Promise<NftBlindboxDrawResult> {
    return this.postWithHumanVerify<NftBlindboxDrawResult>('/blindbox/draw/finalize', payload, 90_000);
  }

  /** Gives a reserved-but-unpaid draw back. */
  async cancelBlindboxDraw(payload: { orderId: string; buyerAddress: string }): Promise<{ canceled?: boolean }> {
    return this.postWithHumanVerify<{ canceled?: boolean }>('/blindbox/draw/cancel', payload);
  }
}

/** Drop stat entries quoted in a currency the market no longer trades. */
function filterCurrencyKeyed<T extends string | number>(source: Record<string, T> | undefined): Record<string, T> {
  const out: Record<string, T> = {};
  for (const [k, v] of Object.entries(source || {})) {
    if (isAllowedNftCurrencyKey(k)) out[k] = v;
  }
  return out;
}

/** Collection identity in the lowercase hex every other reader compares against. */
function normalizeCollection(collection: NftMarketCollection): NftMarketCollection {
  return {
    ...collection,
    codeHash: String(collection.codeHash || '').trim().toLowerCase(),
    genesis: String(collection.genesis || '').trim().toLowerCase(),
  };
}

function sanitizeCollectionV3(collection: NftMarketCollection): NftMarketCollection {
  return {
    ...collection,
    stats: collection.stats
      ? {
          ...collection.stats,
          floors: filterCurrencyKeyed(collection.stats.floors),
          volume24h: filterCurrencyKeyed(collection.stats.volume24h),
          sales24h: filterCurrencyKeyed(collection.stats.sales24h),
        }
      : collection.stats,
  };
}

function normalizeListing(listing: NftMarketListing): NftMarketListing {
  const txid = String(listing.txid || '').trim().toLowerCase();
  const vout = Math.max(0, Math.floor(Number(listing.vout ?? 0)));
  return {
    ...listing,
    txid,
    vout,
    outpoint: String(listing.outpoint || `${txid}:${vout}`).toLowerCase(),
    tokenIndex: Number(listing.tokenIndex),
    codeHash: String(listing.codeHash || '').trim().toLowerCase(),
    genesis: String(listing.genesis || '').trim().toLowerCase(),
    price: String(listing.price ?? '0'),
    buyerFee: String(listing.buyerFee ?? '0'),
    total: String(listing.total ?? '0'),
  };
}
