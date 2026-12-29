/**
 * metaid.market NFT market for the host.
 *
 * Market reads (collections, listings, item detail, activity, the bot's own
 * listings and refundable FT deposits) plus the four trade actions run as
 * market drafts: the service builds every transaction, the host audits the
 * UNSIGNED transactions against facts it read itself (see
 * mvcNftMarketDraftAudit), signs only the wallet's own inputs locally via
 * `signMetabotMvcInputs`, and the service verifies and broadcasts the batch at
 * the final step. Nothing is signed before the audit passes.
 */

import type { MetabotStore } from '../metabotStore';
import { signMetabotMvcInputs, type SignMvcInputsResult } from './mvcInputSigner';
import { createLockedNftLocator, createMarketV2ChainReader } from '../libs/mvcNftMarketV2Resolver';
import {
  addressFromHash160,
  hash160FromAddress,
  readMarketV2Listing,
  type LockedNftLocator,
  type MarketV2Listing,
} from '../libs/mvc-nft-market-v2';
import {
  auditNftMarketSignRequests,
  DEFAULT_NFT_MARKET_MAX_MINER_FEE_SATS,
  type NftDraftAuditExpectation,
} from './mvcNftMarketDraftAudit';
import {
  calcNftMarketBuyerFee,
  displayUnitsToRaw,
  formatNftMarketAmount,
  isAllowedNftCurrencyKey,
  MvcNftMarketApiError,
  MvcNftMarketClient,
  NFT_MARKET_SPACE_MIN_PRICE_SATS,
  type NftMarketCollection,
  type NftMarketCurrency,
  type NftMarketDeposit,
  type NftMarketDraftResult,
  type NftMarketItemDetail,
  type NftMarketListing,
  type NftMarketListingKind,
  type NftMarketConfig,
  type NftMarketListingSort,
  type NftMarketOwnedItem,
  type NftMarketSignRequestItem,
  type NftMarketTrade,
} from './mvcNftMarketClient';

const MAX_SIGNING_ROUNDS = 8;
/** Rows per section returned for a wallet, and item pages read at once to decorate them. */
const MAX_WALLET_ROWS = 30;
const ITEM_LOOKUPS_AT_ONCE = 6;
const FEE_ADDRESS_CACHE_MS = 10 * 60_000;
const OUTPOINT_RE = /^([0-9a-f]{64}):(\d+)$/;

export interface MvcNftMarketServiceDeps {
  metabotStore: MetabotStore;
  client?: MvcNftMarketClient;
  signInputs?: (
    store: MetabotStore,
    params: { metabotId: unknown; signRequests: unknown; address?: unknown },
  ) => Promise<SignMvcInputsResult>;
  /** Reads and parses a listing's on-chain script. */
  readChainListing?: (outpoint: { txId: string; outputIndex: number }) => Promise<MarketV2Listing>;
  /** Finds the NFT locked inside a listing contract. */
  locateLockedNft?: LockedNftLocator;
  /** Miner-fee ceiling per transaction accepted by the pre-signature audit. */
  maxMinerFeeSats?: bigint;
}

export interface NftMarketCollectionView {
  genesis: string;
  name: string;
  codeHash: string;
  description?: string;
  avatarUrl?: string;
  bannerUrl?: string;
  previewImages?: string[];
  listedCount: number;
  supply: number;
  floors: Array<{ currency: NftMarketCurrency; raw: string; amount: string }>;
  volume24h: Array<{ currency: NftMarketCurrency; raw: string; amount: string }>;
  sales24h: number;
  allowedCurrencies: string[];
}

export interface NftMarketListingRow {
  outpoint: string;
  txid: string;
  vout: number;
  tokenIndex: number;
  kind: NftMarketListingKind;
  seller: string;
  name: string;
  imageUrl?: string;
  currency: NftMarketCurrency;
  priceRaw: string;
  buyerFeeRaw: string;
  totalRaw: string;
  price: string;
  buyerFee: string;
  total: string;
  confirmed: boolean;
  locked: boolean;
  listedAt?: number;
}

export interface NftMarketActivityRow {
  kind: 'sale' | 'cancel';
  tokenIndex: number;
  collectionGenesis: string;
  collectionName?: string;
  nftName?: string;
  imageUrl?: string;
  currencySymbol: string;
  currencyDecimals: number;
  priceRaw: string;
  feeRaw: string;
  price: string;
  fee: string;
  seller: string;
  buyer?: string;
  txid?: string;
  outpoint?: string;
  createdAt?: number;
}

export interface NftMarketWalletOwnedRow extends NftMarketOwnedItem {
  collectionName: string;
  name: string;
}

export interface NftMarketWalletListingRow {
  outpoint: string;
  genesis: string;
  collectionName: string;
  tokenIndex: number;
  kind: NftMarketListingKind;
  name: string;
  imageUrl?: string;
  currency: NftMarketCurrency;
  /** Ask, in raw units of `currency`. */
  priceRaw: string;
  price: string;
}

/** An FT buy deposit; only `refundable` ones can be reclaimed. */
export interface NftMarketDepositRow extends NftMarketDeposit {
  currency: NftMarketCurrency;
  /** Deposit in display units of `currency`. */
  amountDisplay?: string;
  refundable: boolean;
}

export interface NftMarketMyWalletResult {
  address: string;
  botName?: string;
  collection?: NftMarketCollection;
  owned: NftMarketWalletOwnedRow[];
  listings: NftMarketWalletListingRow[];
  deposits: NftMarketDepositRow[];
  refundableCount: number;
}

export interface NftMarketListingQuote {
  collection: NftMarketCollection;
  currency: NftMarketCurrency;
  kind: NftMarketListingKind;
  /** Ask and platform fee in raw units of `currency`. */
  priceRaw: string;
  buyerFeeRaw: string;
  totalRaw: string;
  price: string;
  buyerFee: string;
  total: string;
}

export interface MvcNftMarketTradeReceipt {
  action: 'list' | 'buy' | 'cancel' | 'refund';
  address: string;
  botName?: string;
  collection?: { genesis: string; name: string; codeHash: string };
  tokenIndex?: number;
  nftName?: string;
  imageUrl?: string;
  kind?: NftMarketListingKind;
  currency?: NftMarketCurrency;
  /** Raw amounts in the listing currency. */
  priceRaw?: string;
  buyerFeeRaw?: string;
  totalRaw?: string;
  /** Display amounts in the listing currency. */
  price?: string;
  buyerFee?: string;
  total?: string;
  listingOutpoint?: string;
  deposit?: NftMarketDeposit;
  txids: string[];
  verified: boolean;
  broadcasted: boolean;
  note?: string;
}

/** A draft that failed after the service accepted signatures; `result` carries what the service reported. */
export class MvcNftMarketTradeFailure extends Error {
  readonly result?: Record<string, unknown>;
  readonly txids: string[];

  constructor(message: string, result?: Record<string, unknown>, txids: string[] = []) {
    super(message);
    this.name = 'MvcNftMarketTradeFailure';
    this.result = result;
    this.txids = txids;
  }
}

const hexOf = (buf: Buffer | Uint8Array): string => Buffer.from(buf).toString('hex');

/** `fn` over every item, at most `limit` in flight; keeps the input order. */
async function mapConcurrent<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await fn(items[index]);
    }
  }));
  return results;
}
const isNullHash = (buf: Buffer): boolean => buf.length === 20 && buf.every((byte) => byte === 0);

const SPACE_CURRENCY: NftMarketCurrency = {
  key: 'SPACE', symbol: 'SPACE', kind: 'space', codeHash: '', tokenId: '', decimals: 8,
};

/** Strict decimal `"12.5"` -> raw units; throws on anything but a plain non-negative decimal. */
export function parseNftMarketPriceToRaw(input: string | number, decimals: number): bigint {
  const text = String(input ?? '').trim().replace(/,/g, '');
  if (!/^(\d+(\.\d+)?|\.\d+)$/.test(text)) {
    throw new Error(`"${input}" is not a plain decimal amount`);
  }
  const [, frac = ''] = text.split('.');
  if (frac.length > decimals) {
    throw new Error(`"${input}" is more precise than this currency's ${decimals} decimals`);
  }
  return displayUnitsToRaw(text, decimals);
}

export function parseNftMarketOutpoint(value: string): { txid: string; vout: number } | null {
  const match = OUTPOINT_RE.exec(String(value || '').trim().toLowerCase());
  if (!match) return null;
  return { txid: match[1], vout: Number(match[2]) };
}

export function formatNftMarketError(err: unknown): string {
  if (err instanceof MvcNftMarketTradeFailure) return err.message;
  if (err instanceof MvcNftMarketApiError) {
    const message = err.message || 'NFT market request failed';
    if (err.fundingShortfall) {
      const { need, have, limit } = err.fundingShortfall;
      return `Insufficient funds for this NFT market trade (need ${need}, have ${have}${limit != null ? `; at most ${limit} token UTXOs per purchase` : ''}).`;
    }
    if (err.httpStatus === 404 || err.code === 404) {
      return `${message} The collection is not registered on the metaid.market NFT market, or the item is not listed there.`;
    }
    if (err.httpStatus === 409 || err.code === 409) {
      return `${message} Someone else is buying it right now; try again in a minute.`;
    }
    if (err.httpStatus === 429 || err.code === 429) {
      return `${message} Wait a minute before retrying.`;
    }
    if (err.httpStatus === 503 || err.code === 503) {
      return `${message} The NFT market cannot run this trade right now; try again later.`;
    }
    return message;
  }
  return err instanceof Error ? err.message : String(err);
}

function allowedCurrencyKeys(collection: NftMarketCollection): string[] {
  const raw = collection.allowedCurrencies;
  if (raw == null) return [];
  const list = Array.isArray(raw) ? raw : String(raw).split(',');
  return list.map((item) => String(item).trim()).filter((item) => isAllowedNftCurrencyKey(item));
}

function collectionAllowsCurrency(collection: NftMarketCollection, currency: NftMarketCurrency): boolean {
  const allowed = allowedCurrencyKeys(collection);
  if (allowed.length === 0) return true;
  return allowed.includes(currency.key) || allowed.includes(currency.symbol.toUpperCase());
}

function pickCurrency(currencies: NftMarketCurrency[], collection: NftMarketCollection, query: string): NftMarketCurrency {
  const needle = String(query || '').trim();
  const upper = needle.toUpperCase();
  const match = currencies.find((cur) => cur.key === needle)
    ?? currencies.find((cur) => cur.symbol.toUpperCase() === upper)
    ?? currencies.find((cur) => cur.key.toUpperCase() === upper);
  if (!match) {
    throw new Error(`"${query}" is not a currency the metaid.market NFT market trades in (${currencies.map((cur) => cur.symbol).join(', ')}).`);
  }
  if (!collectionAllowsCurrency(collection, match)) {
    throw new Error(`${collection.name} is not traded in ${match.symbol} on the NFT market.`);
  }
  return match;
}

function currencyForKey(key: string, currencies: NftMarketCurrency[]): NftMarketCurrency {
  return currencies.find((cur) => cur.key === key)
    ?? {
        key,
        symbol: key === 'SPACE' ? 'SPACE' : key.split(':')[1].slice(0, 6).toUpperCase(),
        ...(key === 'SPACE' ? { kind: 'space' as const } : { kind: 'ft' as const }),
        decimals: 8,
      };
}

function listingToRow(listing: NftMarketListing): NftMarketListingRow {
  const decimals = Number.isFinite(listing.currency?.decimals) ? listing.currency.decimals : 8;
  return {
    outpoint: listing.outpoint,
    txid: listing.txid,
    vout: listing.vout,
    tokenIndex: listing.tokenIndex,
    kind: listing.kind,
    seller: listing.seller,
    name: listing.name || `#${listing.tokenIndex}`,
    imageUrl: listing.imageUrl,
    currency: listing.currency,
    priceRaw: listing.price,
    buyerFeeRaw: listing.buyerFee,
    totalRaw: listing.total,
    price: formatNftMarketAmount(listing.price, decimals),
    buyerFee: formatNftMarketAmount(listing.buyerFee, decimals),
    total: formatNftMarketAmount(listing.total, decimals),
    confirmed: listing.confirmed !== false,
    locked: listing.locked === true,
    ...(listing.listedAt ? { listedAt: listing.listedAt } : {}),
  };
}

function tradeToRow(trade: NftMarketTrade, collection: NftMarketCollection | undefined, currencies: NftMarketCurrency[]): NftMarketActivityRow {
  const currency = trade.currency ?? currencyForKey(trade.currencyKey || 'SPACE', currencies);
  return {
    kind: trade.kind,
    tokenIndex: Number(trade.tokenIndex),
    collectionGenesis: String(trade.genesis || collection?.genesis || '').toLowerCase(),
    ...(collection ? { collectionName: collection.name } : {}),
    ...(trade.name ? { nftName: trade.name } : {}),
    ...(trade.imageUrl ? { imageUrl: trade.imageUrl } : {}),
    currencySymbol: currency.symbol,
    currencyDecimals: currency.decimals,
    priceRaw: trade.price,
    feeRaw: trade.fee ?? '0',
    price: formatNftMarketAmount(trade.price, currency.decimals),
    fee: formatNftMarketAmount(trade.fee ?? '0', currency.decimals),
    seller: trade.seller || '',
    ...(trade.buyer ? { buyer: trade.buyer } : {}),
    ...(trade.txid ? { txid: trade.txid } : {}),
    ...(trade.outpoint ? { outpoint: trade.outpoint } : {}),
    ...(trade.createdAt ? { createdAt: trade.createdAt } : {}),
  };
}

function toCollectionView(collection: NftMarketCollection, currencies: NftMarketCurrency[]): NftMarketCollectionView {
  const mapStats = (source: Record<string, string> | undefined) => Object.entries(source || {})
    .filter(([key]) => isAllowedNftCurrencyKey(key))
    .map(([key, raw]) => {
      const currency = currencyForKey(key, currencies);
      return { currency, raw, amount: formatNftMarketAmount(raw, currency.decimals) };
    });
  return {
    genesis: collection.genesis,
    name: collection.name,
    codeHash: collection.codeHash,
    ...(collection.description ? { description: collection.description } : {}),
    ...(collection.avatarUrl ? { avatarUrl: collection.avatarUrl } : {}),
    ...(collection.bannerUrl ? { bannerUrl: collection.bannerUrl } : {}),
    ...(collection.previewImages?.length ? { previewImages: collection.previewImages.slice(0, 6) } : {}),
    listedCount: Number(collection.stats?.listedCount ?? 0),
    supply: Number(collection.supplyOverride ?? collection.stats?.supply ?? 0),
    floors: mapStats(collection.stats?.floors),
    volume24h: mapStats(collection.stats?.volume24h),
    sales24h: Object.values(collection.stats?.sales24h || {}).reduce((sum, count) => sum + Number(count || 0), 0),
    allowedCurrencies: allowedCurrencyKeys(collection),
  };
}

interface DraftOutcome {
  txids: string[];
  verified: boolean;
  broadcasted: boolean;
  result?: Record<string, unknown>;
  deposit?: NftMarketDeposit;
  note?: string;
}

function describeFailure(draft: NftMarketDraftResult): string {
  const result = draft.result || {};
  const parts: string[] = [];
  if (result.refundable === true) parts.push('The FT deposit is refundable: run the deposit refund to get it back.');
  if (result.orphanListing) parts.push('The listing contract was created but the NFT was not moved into it.');
  if (Array.isArray(draft.txids) && draft.txids.length > 0) parts.push(`Broadcast: ${draft.txids.join(', ')}.`);
  return parts.length ? ` ${parts.join(' ')}` : '';
}

function complete(draft: NftMarketDraftResult): DraftOutcome {
  const result = draft.result || {};
  const deposit = result.deposit && typeof result.deposit === 'object' ? (result.deposit as NftMarketDeposit) : undefined;
  return {
    txids: Array.isArray(draft.txids) ? draft.txids.filter((txid): txid is string => typeof txid === 'string') : [],
    verified: draft.verified === true,
    broadcasted: draft.broadcasted === true,
    ...(Object.keys(result).length ? { result } : {}),
    ...(deposit ? { deposit } : {}),
    ...(draft.broadcasted !== true ? { note: 'The transactions were verified but not broadcast; nothing moved on chain.' } : {}),
  };
}

export class MvcNftMarketService {
  private readonly store: MetabotStore;
  private readonly client: MvcNftMarketClient;
  private readonly signInputs: NonNullable<MvcNftMarketServiceDeps['signInputs']>;
  private readonly readChainListing: NonNullable<MvcNftMarketServiceDeps['readChainListing']>;
  private readonly locateLockedNft: LockedNftLocator;
  private readonly maxMinerFeeSats: bigint;
  private platformFeeAddressCache: { address: string | null; expiresAt: number } | null = null;

  constructor(deps: MvcNftMarketServiceDeps) {
    this.store = deps.metabotStore;
    this.client = deps.client ?? new MvcNftMarketClient();
    this.signInputs = deps.signInputs ?? signMetabotMvcInputs;
    this.maxMinerFeeSats = deps.maxMinerFeeSats ?? DEFAULT_NFT_MARKET_MAX_MINER_FEE_SATS;
    if (deps.readChainListing) {
      this.readChainListing = deps.readChainListing;
    } else {
      const reader = createMarketV2ChainReader();
      this.readChainListing = (outpoint) => readMarketV2Listing(reader, outpoint).then((result) => result.listing);
    }
    this.locateLockedNft = deps.locateLockedNft ?? createLockedNftLocator({});
  }

  getClient(): MvcNftMarketClient {
    return this.client;
  }

  resolveBotIdentity(metabotId: number): { mvcAddress: string; botName: string } {
    const bot = this.store.getMetabotById(metabotId);
    const mvcAddress = String(bot?.mvc_address || '').trim();
    if (!mvcAddress) {
      throw new Error(`MetaBot #${metabotId} does not have an MVC wallet address.`);
    }
    const botName = String(bot?.name || '').trim() || `MetaBot #${metabotId}`;
    return { mvcAddress, botName };
  }

  // ---------- reads ----------

  async getHome(): Promise<{ collections: NftMarketCollectionView[]; fetchedAt: number }> {
    const [{ collections }, { currencies }] = await Promise.all([this.client.getHome(), this.client.getCurrencies()]);
    return { collections: collections.map((collection) => toCollectionView(collection, currencies)), fetchedAt: Date.now() };
  }

  /** Accepts a collection genesis or (case-insensitive) name. */
  async resolveCollection(query: string): Promise<NftMarketCollection> {
    const text = String(query || '').trim();
    if (!text) throw new Error('A collection (genesis or name) is required.');
    if (/^[0-9a-f]{40}$/i.test(text)) return this.client.getCollection(text);
    const { collections } = await this.client.getHome();
    const needle = text.toLowerCase();
    const exact = collections.filter((collection) => collection.name.toLowerCase() === needle);
    // A partial name is only followed when it names exactly one collection.
    const partial = exact.length > 0 ? exact : collections.filter((collection) => collection.name.toLowerCase().includes(needle));
    if (partial.length === 0) {
      throw new Error(`No NFT collection named "${query}" is listed on the metaid.market NFT market.`);
    }
    if (partial.length > 1) {
      throw new Error(`"${query}" matches ${partial.length} NFT collections (${partial.map((collection) => collection.name).join(', ')}); name one exactly.`);
    }
    return this.client.getCollection(partial[0].genesis);
  }

  async getCollectionView(query: string): Promise<{ collection: NftMarketCollectionView; currencies: NftMarketCurrency[] }> {
    const [collection, { currencies }] = await Promise.all([this.resolveCollection(query), this.client.getCurrencies()]);
    return { collection: toCollectionView(collection, currencies), currencies };
  }

  async getListings(input: {
    collection: string;
    currency?: string;
    sort?: NftMarketListingSort;
    q?: string;
    cursor?: number | string;
    size?: number;
  }): Promise<{ collection: NftMarketCollection; listings: NftMarketListingRow[]; total: number; nextCursor?: string }> {
    const collection = await this.resolveCollection(input.collection);
    const page = await this.client.getListings({
      genesis: collection.genesis,
      currency: input.currency,
      sort: input.sort,
      q: input.q,
      cursor: input.cursor,
      size: input.size,
    });
    return {
      collection,
      listings: page.items.map(listingToRow),
      total: page.total,
      ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
    };
  }

  async getItem(collectionQuery: string, tokenIndex: number | string): Promise<{
    collection: NftMarketCollection;
    item: NftMarketItemDetail;
    listing: NftMarketListingRow | null;
    trades: NftMarketActivityRow[];
  }> {
    const collection = await this.resolveCollection(collectionQuery);
    const [item, { currencies }] = await Promise.all([
      this.client.getItem(collection.genesis, tokenIndex),
      this.client.getCurrencies(),
    ]);
    return {
      collection,
      item,
      listing: item.listing ? listingToRow(item.listing) : null,
      trades: item.trades ? item.trades.map((trade) => tradeToRow(trade, collection, currencies)) : [],
    };
  }

  async getActivity(input: { collection?: string; size?: number } = {}): Promise<NftMarketActivityRow[]> {
    const collection = input.collection ? await this.resolveCollection(input.collection) : undefined;
    const [trades, { collections }, { currencies }] = await Promise.all([
      this.client.getActivity({ genesis: collection?.genesis, size: input.size }),
      this.client.getHome(),
      this.client.getCurrencies(),
    ]);
    return trades.map((trade) => {
      const genesis = String(trade.genesis || '').toLowerCase();
      const owner = collection && collection.genesis === genesis
        ? collection
        : collections.find((col) => col.genesis === genesis);
      return tradeToRow(trade, owner, currencies);
    });
  }

  /**
   * A wallet's NFTs, its live listings and its FT buy deposits, with names,
   * images and display amounts filled in. The wallet endpoint returns bare
   * outpoints, so each row is decorated from its item page (best effort: a
   * row the market cannot describe keeps its bare fields).
   */
  async getMyWallet(input: { metabotId?: number; address?: string; collection?: string } = {}): Promise<NftMarketMyWalletResult> {
    const identity = input.metabotId != null ? this.resolveBotIdentity(input.metabotId) : null;
    const address = input.address?.trim() || identity?.mvcAddress || '';
    if (!address) throw new Error('An MVC address or an active MetaBot wallet is required.');
    const collection = input.collection ? await this.resolveCollection(input.collection) : undefined;
    const [view, { currencies }, { collections }] = await Promise.all([
      this.client.getWallet({ address, genesis: collection?.genesis }),
      this.client.getCurrencies(),
      this.client.getHome(),
    ]);
    const collectionName = (genesis: string): string => {
      const owner = collection && collection.genesis === genesis
        ? collection
        : collections.find((col) => col.genesis === genesis);
      return owner?.name || genesis.slice(0, 12);
    };
    const itemOf = async (genesis: string, tokenIndex: number): Promise<NftMarketItemDetail | null> => {
      try {
        return await this.client.getItem(genesis, tokenIndex);
      } catch {
        return null;
      }
    };
    const [owned, listings] = await Promise.all([
      mapConcurrent(view.owned.slice(0, MAX_WALLET_ROWS), ITEM_LOOKUPS_AT_ONCE, async (item) => {
        const genesis = String(item.genesis || '').toLowerCase();
        const tokenIndex = Number(item.tokenIndex);
        const detail = await itemOf(genesis, tokenIndex);
        return {
          ...item,
          genesis,
          tokenIndex,
          collectionName: collectionName(genesis),
          name: item.name || detail?.name || `#${tokenIndex}`,
          ...(item.imageUrl || detail?.imageUrl ? { imageUrl: item.imageUrl || detail?.imageUrl } : {}),
        };
      }),
      mapConcurrent(view.listings.slice(0, MAX_WALLET_ROWS), ITEM_LOOKUPS_AT_ONCE, async (listing) => {
        const genesis = String(listing.genesis || '').toLowerCase();
        const tokenIndex = Number(listing.tokenIndex);
        const detail = await itemOf(genesis, tokenIndex);
        const outpoint = String(listing.outpoint || '').toLowerCase();
        // The item page carries the listing's currency; the wallet row may not.
        const liveCurrency = detail?.listing && detail.listing.outpoint.toLowerCase() === outpoint
          ? detail.listing.currency
          : undefined;
        const currency = listing.currencyKey ? currencyForKey(listing.currencyKey, currencies) : (liveCurrency ?? SPACE_CURRENCY);
        const priceRaw = String(listing.price ?? detail?.listing?.price ?? '0');
        return {
          outpoint,
          genesis,
          collectionName: collectionName(genesis),
          tokenIndex,
          kind: listing.kind,
          name: detail?.name || `#${tokenIndex}`,
          ...(detail?.imageUrl ? { imageUrl: detail.imageUrl } : {}),
          currency,
          priceRaw,
          price: formatNftMarketAmount(priceRaw, currency.decimals),
        };
      }),
    ]);
    const deposits: NftMarketDepositRow[] = view.deposits.map((deposit) => {
      const currency = currencyForKey(deposit.currencyKey || 'SPACE', currencies);
      return {
        ...deposit,
        currency,
        ...(deposit.amount ? { amountDisplay: formatNftMarketAmount(deposit.amount, currency.decimals) } : {}),
        refundable: deposit.status === 'refundable',
      };
    });
    return {
      address,
      ...(identity?.botName ? { botName: identity.botName } : {}),
      ...(collection ? { collection } : {}),
      owned,
      listings,
      deposits,
      refundableCount: deposits.filter((deposit) => deposit.refundable).length,
    };
  }

  // ---------- trades ----------

  /** What a listing will ask and cost its buyer — the numbers shown for owner approval. */
  async quoteListing(input: { collection: string; currency?: string; price: string | number }): Promise<NftMarketListingQuote> {
    const [collection, { currencies }, config] = await Promise.all([
      this.resolveCollection(input.collection),
      this.client.getCurrencies(),
      this.client.getConfig(),
    ]);
    const { currency, kind, price, feeAmount } = this.resolveListingTerms(collection, currencies, config, input.currency, input.price);
    return {
      collection,
      currency,
      kind,
      priceRaw: price.toString(),
      buyerFeeRaw: feeAmount.toString(),
      totalRaw: (price + feeAmount).toString(),
      price: formatNftMarketAmount(price, currency.decimals),
      buyerFee: formatNftMarketAmount(feeAmount, currency.decimals),
      total: formatNftMarketAmount(price + feeAmount, currency.decimals),
    };
  }

  async listNft(input: {
    metabotId: number;
    collection: string;
    tokenIndex: number | string;
    /** Currency symbol ("SPACE", "mBTC") or key; defaults to SPACE. */
    currency?: string;
    /** Ask in human units of the currency (e.g. "10" for 10 SPACE). */
    price: string;
  }): Promise<MvcNftMarketTradeReceipt> {
    const { mvcAddress, botName } = this.resolveBotIdentity(input.metabotId);
    const tokenIndex = Number(input.tokenIndex);
    if (!Number.isInteger(tokenIndex) || tokenIndex < 0) throw new Error('tokenIndex must be a non-negative integer.');
    const [collection, { currencies }, config] = await Promise.all([
      this.resolveCollection(input.collection),
      this.client.getCurrencies(),
      this.client.getConfig(),
    ]);
    const { currency, kind, price, feeAmount } = this.resolveListingTerms(collection, currencies, config, input.currency, input.price);
    // undefined = the fee address could not be verified (no live listing to learn it from).
    const feeAddress = feeAmount === 0n ? null : await this.resolvePlatformFeeAddress() ?? undefined;

    const outcome = await this.runDraft({
      mvcAddress,
      metabotId: input.metabotId,
      prepare: () => this.client.prepareList({
        kind,
        sellerAddress: mvcAddress,
        codeHash: collection.codeHash,
        genesis: collection.genesis,
        tokenIndex,
        price: price.toString(),
        ...(kind === 'ft' ? { ftCodeHash: String(currency.codeHash || ''), ftTokenID: String(currency.tokenId || '') } : {}),
      }),
      expectation: (carried) => ({
        action: 'list',
        walletAddress: mvcAddress,
        maxMinerFeeSats: this.maxMinerFeeSats,
        nft: { codeHash: collection.codeHash, genesis: collection.genesis, tokenIndex: BigInt(tokenIndex) },
        newListing: {
          kind,
          price,
          feeAddress,
          feeAmount,
          currency: kind === 'ft' ? { codeHash: String(currency.codeHash || ''), tokenId: String(currency.tokenId || '') } : null,
        },
        ...(carried.listingContractHash ? { knownListingContractHash: carried.listingContractHash } : {}),
      }),
    });

    const created = outcome.result?.listing && typeof outcome.result.listing === 'object'
      ? (outcome.result.listing as Record<string, unknown>)
      : null;
    const notes = [
      outcome.note,
      feeAddress === undefined ? `The platform fee address could not be verified (no live listing to learn it from); the fee amount was checked.` : '',
    ].filter(Boolean).join(' ');
    return {
      action: 'list',
      address: mvcAddress,
      ...(botName ? { botName } : {}),
      collection: { genesis: collection.genesis, name: collection.name, codeHash: collection.codeHash },
      tokenIndex,
      kind,
      currency,
      priceRaw: price.toString(),
      buyerFeeRaw: feeAmount.toString(),
      totalRaw: (price + feeAmount).toString(),
      price: formatNftMarketAmount(price, currency.decimals),
      buyerFee: formatNftMarketAmount(feeAmount, currency.decimals),
      total: formatNftMarketAmount(price + feeAmount, currency.decimals),
      ...(created ? { listingOutpoint: `${String(created.txid || '').toLowerCase()}:${Number(created.vout ?? 0)}` } : {}),
      txids: outcome.txids,
      verified: outcome.verified,
      broadcasted: outcome.broadcasted,
      ...(notes ? { note: notes } : {}),
    };
  }

  async buyNft(input: {
    metabotId: number;
    collection: string;
    tokenIndex: number | string;
    /** Optional ceiling (human units of the listing currency) the owner approved for ask + fee. */
    maxTotal?: string;
  }): Promise<MvcNftMarketTradeReceipt> {
    const { mvcAddress, botName } = this.resolveBotIdentity(input.metabotId);
    const tokenIndex = Number(input.tokenIndex);
    if (!Number.isInteger(tokenIndex) || tokenIndex < 0) throw new Error('tokenIndex must be a non-negative integer.');
    const collection = await this.resolveCollection(input.collection);
    const detail = await this.client.getItem(collection.genesis, tokenIndex);
    const apiListing = detail.listing;
    if (!apiListing) {
      throw new Error(`#${tokenIndex} of ${collection.name} has no live listing on the metaid.market NFT market.`);
    }
    const listing = await this.loadOnChainListing(collection, apiListing);
    const currency = apiListing.currency;
    const decimals = Number.isFinite(currency?.decimals) ? currency.decimals : 8;
    const price = listing.kind === 'space' ? (listing.priceSats ?? 0n) : (listing.tokenAmount ?? 0n);
    const total = price + listing.feeAmount;
    if (input.maxTotal != null && input.maxTotal !== '') {
      const ceiling = parseNftMarketPriceToRaw(input.maxTotal, decimals);
      if (total > ceiling) {
        throw new Error(
          `This purchase costs ${formatNftMarketAmount(total, decimals)} ${currency?.symbol || ''} (ask + platform fee), above the approved ${formatNftMarketAmount(ceiling, decimals)}.`,
        );
      }
    }

    const outcome = await this.runDraft({
      mvcAddress,
      metabotId: input.metabotId,
      prepare: () => this.client.prepareBuy({
        buyerAddress: mvcAddress,
        listing: { txid: listing.txId, vout: listing.outputIndex, genesis: collection.genesis },
        maxTotalSpend: total.toString(),
      }),
      expectation: (carried) => ({
        action: 'buy',
        walletAddress: mvcAddress,
        maxMinerFeeSats: this.maxMinerFeeSats,
        listing,
        listingOutpoint: { txid: listing.txId, vout: listing.outputIndex },
        ...(carried.escrowHash ? { knownEscrowHash: carried.escrowHash } : {}),
      }),
    });

    return {
      action: 'buy',
      address: mvcAddress,
      ...(botName ? { botName } : {}),
      collection: { genesis: collection.genesis, name: collection.name, codeHash: collection.codeHash },
      tokenIndex,
      nftName: detail.name || apiListing.name || `#${tokenIndex}`,
      imageUrl: detail.imageUrl || apiListing.imageUrl,
      kind: listing.kind,
      currency,
      priceRaw: price.toString(),
      buyerFeeRaw: listing.feeAmount.toString(),
      totalRaw: total.toString(),
      price: formatNftMarketAmount(price, decimals),
      buyerFee: formatNftMarketAmount(listing.feeAmount, decimals),
      total: formatNftMarketAmount(total, decimals),
      listingOutpoint: apiListing.outpoint,
      ...(outcome.deposit ? { deposit: outcome.deposit } : {}),
      txids: outcome.txids,
      verified: outcome.verified,
      broadcasted: outcome.broadcasted,
      ...(outcome.note ? { note: outcome.note } : {}),
    };
  }

  async cancelListing(input: { metabotId: number; outpoint: string }): Promise<MvcNftMarketTradeReceipt> {
    const { mvcAddress, botName } = this.resolveBotIdentity(input.metabotId);
    const outpoint = parseNftMarketOutpoint(input.outpoint);
    if (!outpoint) throw new Error('The listing outpoint must look like <txid>:<vout>.');
    const listing = await this.readChainListing({ txId: outpoint.txid, outputIndex: outpoint.vout });
    if (hexOf(listing.sellerAddr) !== hexOf(hash160FromAddress(mvcAddress))) {
      throw new Error('Only the seller can cancel this listing; it is not listed by this wallet.');
    }
    const currency = listing.kind === 'space' ? SPACE_CURRENCY : currencyForKey(`${hexOf(listing.tokenCodeHash!)}:${hexOf(listing.tokenID!)}`, (await this.client.getCurrencies()).currencies);
    const price = listing.kind === 'space' ? (listing.priceSats ?? 0n) : (listing.tokenAmount ?? 0n);

    const outcome = await this.runDraft({
      mvcAddress,
      metabotId: input.metabotId,
      prepare: () => this.client.prepareCancel({ sellerAddress: mvcAddress, listing: { txid: outpoint.txid, vout: outpoint.vout } }),
      expectation: () => ({
        action: 'cancel',
        walletAddress: mvcAddress,
        maxMinerFeeSats: this.maxMinerFeeSats,
        listing,
        listingOutpoint: { txid: outpoint.txid, vout: outpoint.vout },
      }),
    });

    return {
      action: 'cancel',
      address: mvcAddress,
      ...(botName ? { botName } : {}),
      tokenIndex: Number(listing.tokenIndex),
      kind: listing.kind,
      currency,
      priceRaw: price.toString(),
      price: formatNftMarketAmount(price, currency.decimals),
      listingOutpoint: `${outpoint.txid}:${outpoint.vout}`,
      txids: outcome.txids,
      verified: outcome.verified,
      broadcasted: outcome.broadcasted,
      ...(outcome.note ? { note: outcome.note } : {}),
    };
  }

  async refundDeposit(input: { metabotId: number; deposit: NftMarketDeposit }): Promise<MvcNftMarketTradeReceipt> {
    const { mvcAddress, botName } = this.resolveBotIdentity(input.metabotId);
    const deposit = input.deposit;
    const contractTxid = String(deposit.contractTxid || '').trim().toLowerCase();
    const tokenTxid = String(deposit.tokenTxid || '').trim().toLowerCase();
    const contractVout = Number(deposit.contractVout);
    const tokenVout = Number(deposit.tokenVout);
    if (!/^[0-9a-f]{64}$/.test(contractTxid) || !/^[0-9a-f]{64}$/.test(tokenTxid)
      || !Number.isInteger(contractVout) || !Number.isInteger(tokenVout)) {
      throw new Error('The deposit is missing its contract / token outpoint.');
    }
    if (deposit.buyer && deposit.buyer !== mvcAddress) {
      throw new Error('This FT deposit belongs to another wallet.');
    }
    const currencyKey = String(deposit.currencyKey || '');
    if (!isAllowedNftCurrencyKey(currencyKey) || currencyKey === 'SPACE') {
      throw new Error('The deposit is not in a supported FT v3 currency.');
    }
    const [codeHash, tokenId] = currencyKey.split(':') as [string, string];
    const amount = /^\d+$/.test(String(deposit.amount || '')) ? BigInt(String(deposit.amount)) : null;
    const { currencies } = await this.client.getCurrencies();
    const currency = currencyForKey(currencyKey, currencies);

    const outcome = await this.runDraft({
      mvcAddress,
      metabotId: input.metabotId,
      prepare: () => this.client.prepareRefund({
        buyerAddress: mvcAddress,
        deposit: { contractTxid, contractVout, tokenTxid, tokenVout },
      }),
      expectation: () => ({
        action: 'refund',
        walletAddress: mvcAddress,
        maxMinerFeeSats: this.maxMinerFeeSats,
        deposit: { contractTxid, contractVout, tokenTxid, tokenVout, currency: { codeHash, tokenId }, amount },
      }),
    });

    return {
      action: 'refund',
      address: mvcAddress,
      ...(botName ? { botName } : {}),
      currency,
      priceRaw: amount?.toString(),
      ...(amount != null ? { price: formatNftMarketAmount(amount, currency.decimals) } : {}),
      deposit,
      txids: outcome.txids,
      verified: outcome.verified,
      broadcasted: outcome.broadcasted,
      ...(outcome.note ? { note: outcome.note } : {}),
    };
  }

  // ---------- internals ----------

  /**
   * The currency, ask and platform fee of a new listing. The market bakes its
   * buyer fee into the listing at list time: `ceil(price * feeBps / 10000)`,
   * floored at the configured minimum (and at dust for SPACE).
   */
  private resolveListingTerms(
    collection: NftMarketCollection,
    currencies: NftMarketCurrency[],
    config: NftMarketConfig,
    currencyQuery: string | undefined,
    priceInput: string | number,
  ): { currency: NftMarketCurrency; kind: NftMarketListingKind; price: bigint; feeAmount: bigint } {
    const currency = pickCurrency(currencies, collection, currencyQuery ?? 'SPACE');
    const price = parseNftMarketPriceToRaw(priceInput, currency.decimals);
    if (currency.kind !== 'ft' && price < NFT_MARKET_SPACE_MIN_PRICE_SATS) {
      throw new Error(`A SPACE listing must be priced at least ${NFT_MARKET_SPACE_MIN_PRICE_SATS} sats (0.00000546 SPACE).`);
    }
    if (price <= 0n) throw new Error('The price must be above zero.');
    const feeMinRaw = displayUnitsToRaw(config.feeMinUnits, currency.decimals);
    let feeAmount = calcNftMarketBuyerFee(price, config.feeBps, feeMinRaw);
    if (currency.kind !== 'ft' && feeAmount > 0n && feeAmount < NFT_MARKET_SPACE_MIN_PRICE_SATS) {
      feeAmount = NFT_MARKET_SPACE_MIN_PRICE_SATS;
    }
    return { currency, kind: currency.kind === 'ft' ? 'ft' : 'space', price, feeAmount };
  }

  /**
   * The listing script at the outpoint the market API named, cross-checked
   * against the API row, plus proof that the NFT locked under it belongs to the
   * collection the buyer asked about.
   */
  private async loadOnChainListing(collection: NftMarketCollection, apiListing: NftMarketListing): Promise<MarketV2Listing> {
    const apiOutpoint = parseNftMarketOutpoint(apiListing.outpoint || `${apiListing.txid}:${apiListing.vout}`);
    if (!apiOutpoint) throw new Error('The market returned a listing without a valid outpoint.');
    const listing = await this.readChainListing({ txId: apiOutpoint.txid, outputIndex: apiOutpoint.vout });
    const chainPrice = listing.kind === 'space' ? (listing.priceSats ?? -1n) : (listing.tokenAmount ?? -1n);
    if (listing.kind !== apiListing.kind
      || Number(listing.tokenIndex) !== Number(apiListing.tokenIndex)
      || hexOf(listing.nftCodeHash) !== String(apiListing.codeHash || '').toLowerCase()
      || addressFromHash160(listing.sellerAddr) !== apiListing.seller
      || chainPrice !== BigInt(apiListing.price || '0')
      || listing.feeAmount !== BigInt(apiListing.buyerFee || '0')) {
      throw new Error('The listing changed since the market page was loaded; refresh and try again.');
    }
    const locked = await this.locateLockedNft({
      contractAddress: listing.contractAddress,
      contractHash: listing.contractHash,
      codehash: hexOf(listing.nftCodeHash),
      genesisHash: hexOf(listing.nftGenesis),
      queryGenesis: collection.genesis,
      tokenIndex: String(listing.tokenIndex),
    });
    if (!locked) {
      throw new Error(`The listing does not lock #${listing.tokenIndex} of ${collection.name}; refusing to buy it.`);
    }
    return listing;
  }

  /**
   * The platform fee address the market bakes into its own listings, read from
   * a live listing's on-chain script. Null when the market currently has no
   * listing to learn it from.
   */
  private async resolvePlatformFeeAddress(): Promise<string | null> {
    if (this.platformFeeAddressCache && this.platformFeeAddressCache.expiresAt > Date.now()) {
      return this.platformFeeAddressCache.address;
    }
    let address: string | null = null;
    try {
      const { collections } = await this.client.getHome();
      outer: for (const collection of collections.slice(0, 5)) {
        const page = await this.client.getListings({ genesis: collection.genesis, size: 3 });
        for (const row of page.items) {
          const outpoint = parseNftMarketOutpoint(row.outpoint);
          if (!outpoint) continue;
          const listing = await this.readChainListing({ txId: outpoint.txid, outputIndex: outpoint.vout });
          if (!isNullHash(listing.feeAddr)) {
            address = addressFromHash160(listing.feeAddr);
            break outer;
          }
        }
      }
    } catch {
      address = null;
    }
    this.platformFeeAddressCache = { address, expiresAt: Date.now() + FEE_ADDRESS_CACHE_MS };
    return address;
  }

  /** Run a market draft: audit each round's unsigned txs, then sign the wallet's inputs. */
  private async runDraft(params: {
    mvcAddress: string;
    metabotId: number;
    prepare: () => Promise<NftMarketDraftResult>;
    expectation: (carried: { listingContractHash?: string; escrowHash?: string }) => NftDraftAuditExpectation;
  }): Promise<DraftOutcome> {
    let draft: NftMarketDraftResult;
    try {
      draft = await params.prepare();
    } catch (err) {
      throw new Error(formatNftMarketError(err));
    }
    const carried: { listingContractHash?: string; escrowHash?: string } = {};
    for (let round = 0; round < MAX_SIGNING_ROUNDS; round += 1) {
      if (draft.status === 'completed') return complete(draft);
      if (draft.status === 'failed') {
        throw new MvcNftMarketTradeFailure(
          `${draft.error || 'The NFT market trade failed.'}${describeFailure(draft)}`,
          draft.result,
          draft.txids ?? [],
        );
      }
      const signRequests = Array.isArray(draft.signRequests) ? draft.signRequests : [];
      if (!draft.draftId || signRequests.length === 0) {
        throw new Error(`The NFT market returned a ${draft.status} draft with nothing to sign.`);
      }
      // The audit runs BEFORE any input is signed: a rejected draft never
      // produces a signature.
      const report = auditNftMarketSignRequests(signRequests, params.expectation({ ...carried }));
      if (report.listingContractHash) carried.listingContractHash = report.listingContractHash;
      if (report.escrowHash) carried.escrowHash = report.escrowHash;

      const signed = await this.signInputs(this.store, {
        metabotId: params.metabotId,
        signRequests,
        address: params.mvcAddress,
      });
      try {
        draft = await this.client.finalize({ draftId: draft.draftId, signatures: signed.signatures });
      } catch (err) {
        throw new Error(formatNftMarketError(err));
      }
    }
    throw new Error(`The NFT market trade exceeded ${MAX_SIGNING_ROUNDS} signing rounds.`);
  }
}
