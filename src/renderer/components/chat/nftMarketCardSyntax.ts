/**
 * nftMarketCardSyntax — DOM-free parser, validator, and fence formatter for
 * the metaid.market NFT market chat cards (NFT v3 listings):
 *   1. `nft-market-collections-card` — Collections on the market home page
 *   2. `nft-market-listings-card`  — Live listings of one collection
 *   3. `nft-market-item-card`      — One NFT: owner, live listing, trade history
 *   4. `nft-market-activity-card`  — Recent sales and cancellations
 *   5. `nft-market-wallet-card`    — A wallet's NFTs, its own listings, refundable deposits
 *   6. `nft-market-receipt-card`   — list / buy / cancel / refund / draw receipt
 *   7. `nft-blindbox-list-card`    — Blind boxes on sale
 *   8. `nft-blindbox-detail-card`  — One blind box: stock, price per draw size, recent draws
 *
 * Distinct from the `nft-*-card` family, which is this project's own MRC-721
 * market.
 */

export const NFT_MARKET_COLLECTIONS_CARD_FENCE_TAG = 'nft-market-collections-card';
export const NFT_MARKET_LISTINGS_CARD_FENCE_TAG = 'nft-market-listings-card';
export const NFT_MARKET_COLLECTION_ITEMS_CARD_FENCE_TAG = 'nft-market-collection-items-card';
export const NFT_MARKET_ITEM_CARD_FENCE_TAG = 'nft-market-item-card';
export const NFT_MARKET_ACTIVITY_CARD_FENCE_TAG = 'nft-market-activity-card';
export const NFT_MARKET_WALLET_CARD_FENCE_TAG = 'nft-market-wallet-card';
export const NFT_MARKET_RECEIPT_CARD_FENCE_TAG = 'nft-market-receipt-card';

const COLLECTIONS_TAGS = new Set([NFT_MARKET_COLLECTIONS_CARD_FENCE_TAG, 'nftmarketcollectionscard']);
const LISTINGS_TAGS = new Set([NFT_MARKET_LISTINGS_CARD_FENCE_TAG, 'nftmarketlistingscard']);
const COLLECTION_ITEMS_TAGS = new Set([NFT_MARKET_COLLECTION_ITEMS_CARD_FENCE_TAG, 'nftmarketcollectionitemscard']);
const ITEM_TAGS = new Set([NFT_MARKET_ITEM_CARD_FENCE_TAG, 'nftmarketitemcard']);
const ACTIVITY_TAGS = new Set([NFT_MARKET_ACTIVITY_CARD_FENCE_TAG, 'nftmarketactivitycard']);
const WALLET_TAGS = new Set([NFT_MARKET_WALLET_CARD_FENCE_TAG, 'nftmarketwalletcard']);
const RECEIPT_TAGS = new Set([NFT_MARKET_RECEIPT_CARD_FENCE_TAG, 'nftmarketreceiptcard']);

export const NFT_BLINDBOX_LIST_CARD_FENCE_TAG = 'nft-blindbox-list-card';
export const NFT_BLINDBOX_DETAIL_CARD_FENCE_TAG = 'nft-blindbox-detail-card';
export const NFT_BLINDBOX_ORDERS_CARD_FENCE_TAG = 'nft-blindbox-orders-card';
const BLINDBOX_LIST_TAGS = new Set([NFT_BLINDBOX_LIST_CARD_FENCE_TAG, 'nftblindboxlistcard']);
const BLINDBOX_DETAIL_TAGS = new Set([NFT_BLINDBOX_DETAIL_CARD_FENCE_TAG, 'nftblindboxdetailcard']);
const BLINDBOX_ORDERS_TAGS = new Set([NFT_BLINDBOX_ORDERS_CARD_FENCE_TAG, 'nftblindboxorderscard']);

export type NftMarketCardListingKind = 'space' | 'ft';

export interface NftMarketCollectionCardRow {
  genesis: string;
  name: string;
  codeHash: string;
  avatarUrl?: string;
  description?: string;
  listedCount: number;
  supply: number;
  sales24h: number;
  /** Floor / volume per currency, display units. */
  floors: Array<{ key: string; symbol: string; amount: string }>;
  volume24h: Array<{ key: string; symbol: string; amount: string }>;
  allowedCurrencies: string[];
}

export interface NftMarketCollectionsCardData {
  collections: NftMarketCollectionCardRow[];
  totalCollections: number;
  fetchedAt?: number;
}

export interface NftMarketListingCardRow {
  outpoint: string;
  txid: string;
  vout: number;
  tokenIndex: number;
  kind: NftMarketCardListingKind;
  seller: string;
  name: string;
  imageUrl?: string;
  currencySymbol: string;
  price: string;
  buyerFee: string;
  total: string;
  confirmed: boolean;
  locked: boolean;
  listedAt?: number;
}

export interface NftMarketListingsCardData {
  collection: { genesis: string; name: string; codeHash: string; avatarUrl?: string };
  currencyFilter?: string;
  sort?: string;
  query?: string;
  listings: NftMarketListingCardRow[];
  total: number;
  nextCursor?: string;
}

export interface NftMarketCollectionItemCardRow {
  tokenIndex: number;
  name: string;
  imageUrl?: string;
  description?: string;
  owner?: { address: string; name?: string };
  listed: boolean;
  listing: {
    outpoint: string;
    kind: NftMarketCardListingKind;
    currencySymbol: string;
    price: string;
    buyerFee: string;
    total: string;
  } | null;
}

export interface NftMarketCollectionItemsCardData {
  collection: { genesis: string; name: string; codeHash: string; avatarUrl?: string };
  items: NftMarketCollectionItemCardRow[];
  startIndex: number;
  count: number;
  totalSupply: number;
  nextStartIndex?: number;
}

export interface NftMarketItemTradeCardRow {
  kind: 'sale' | 'cancel';
  price: string;
  fee: string;
  currencySymbol: string;
  seller: string;
  buyer?: string;
  txid?: string;
  createdAt?: number;
}

export interface NftMarketItemCardData {
  collection: { genesis: string; name: string; codeHash: string; avatarUrl?: string };
  tokenIndex: number;
  name: string;
  imageUrl?: string;
  description?: string;
  owner?: { address: string; name?: string };
  listing: {
    outpoint: string;
    seller: string;
    kind: NftMarketCardListingKind;
    currencySymbol: string;
    price: string;
    buyerFee: string;
    total: string;
    confirmed: boolean;
    locked: boolean;
    listedAt?: number;
  } | null;
  trades: NftMarketItemTradeCardRow[];
}

export interface NftMarketActivityCardRow {
  kind: 'sale' | 'cancel';
  collectionGenesis: string;
  collectionName: string;
  tokenIndex: number;
  nftName: string;
  imageUrl?: string;
  currencySymbol: string;
  price: string;
  fee: string;
  seller: string;
  buyer?: string;
  txid?: string;
  createdAt?: number;
}

export interface NftMarketActivityCardData {
  activity: NftMarketActivityCardRow[];
  total: number;
}

export interface NftMarketWalletListingCardRow {
  outpoint: string;
  genesis: string;
  collectionName: string;
  tokenIndex: number;
  kind: NftMarketCardListingKind;
  name: string;
  imageUrl?: string;
  currencySymbol: string;
  price: string;
}

export interface NftMarketWalletOwnedCardRow {
  genesis: string;
  codeHash: string;
  collectionName: string;
  tokenIndex: number;
  name: string;
  imageUrl?: string;
}

export interface NftMarketWalletDepositCardRow {
  contractTxid: string;
  contractVout: number;
  tokenTxid: string;
  tokenVout: number;
  currencySymbol: string;
  amount: string;
  refundable: boolean;
}

export interface NftMarketWalletCardData {
  metabotId?: number;
  readOnly?: boolean;
  botName?: string;
  address: string;
  collection?: { genesis: string; name: string };
  owned: NftMarketWalletOwnedCardRow[];
  listings: NftMarketWalletListingCardRow[];
  deposits: NftMarketWalletDepositCardRow[];
  refundableCount: number;
}

export interface NftMarketWonItem {
  tokenIndex?: number;
  name?: string;
  imageUrl?: string;
}

export interface NftMarketReceiptCardData {
  action: 'list' | 'buy' | 'cancel' | 'refund' | 'draw';
  address: string;
  botName?: string;
  collectionName?: string;
  collectionGenesis?: string;
  tokenIndex?: number;
  nftName?: string;
  imageUrl?: string;
  kind?: NftMarketCardListingKind;
  currencySymbol?: string;
  price?: string;
  buyerFee?: string;
  total?: string;
  listingOutpoint?: string;
  deposit?: { contractTxid: string; contractVout: number; tokenTxid: string; tokenVout: number; amount?: string };
  /** Blind box draw: the box, how many draws, and what they won. */
  boxId?: number;
  boxTitle?: string;
  drawCount?: number;
  /** `delivered` once the NFTs moved; `delivery_pending` while the market hands them out. */
  drawStatus?: string;
  /** The market's order id, to look the draw up with nft_blindbox_orders. */
  orderId?: string;
  wonItems?: NftMarketWonItem[];
  txids: string[];
  verified?: boolean;
  broadcasted?: boolean;
  note?: string;
}

export interface NftBlindboxCardRow {
  id: number;
  title: string;
  subtitle?: string;
  imageUrl?: string;
  collectionName: string;
  creatorName?: string;
  currencySymbol: string;
  /** Per draw, display units. The market's fee is inside this price. */
  unitPrice: string;
  saleFeeBps: number;
  availableCount: number;
  soldCount: number;
  totalSupply: number;
  multiDraw: boolean;
  open: boolean;
  salePhase: string;
}

export interface NftBlindboxListCardData {
  boxes: NftBlindboxCardRow[];
  totalBoxes: number;
  featuredOnly?: boolean;
}

export interface NftBlindboxDetailCardData {
  box: NftBlindboxCardRow & {
    description?: string;
    bannerUrl?: string;
    creatorAddress: string;
    payoutAddress?: string;
    maxPerWallet: number;
    startAt?: number;
    endAt?: number;
    assetStandard: string;
  };
  /** What 1 / 5 / 10 draws cost. */
  prices: Array<{ draws: number; total: string }>;
  activity: Array<{
    orderId?: string;
    buyerAddress: string;
    drawCount: number;
    total: string;
    currencySymbol: string;
    status: string;
    createdAt?: number;
  }>;
}

export interface NftBlindboxOrdersCardRow {
  orderId: string;
  boxId: number;
  boxTitle?: string;
  drawCount: number;
  currencySymbol: string;
  total: string;
  fee: string;
  payTxid?: string;
  deliveryTxid?: string;
  status: string;
  wonItems: NftMarketWonItem[];
  createdAt?: number;
}

export interface NftBlindboxOrdersCardData {
  address: string;
  botName?: string;
  total: number;
  orders: NftBlindboxOrdersCardRow[];
}

function cleanStr(val: unknown, maxLen = 200): string {
  if (typeof val !== 'string') return '';
  return val.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, maxLen);
}

function cleanUrl(val: unknown, maxLen = 600): string | undefined {
  const text = cleanStr(val, maxLen);
  return /^(?:https?:\/\/|metafile:\/\/)/i.test(text) ? text : undefined;
}

function cleanNum(val: unknown, fallback = 0): number {
  const n = typeof val === 'number' ? val : Number(val);
  return Number.isFinite(n) ? n : fallback;
}

function cleanInt(val: unknown, fallback = 0): number {
  return Math.max(0, Math.floor(cleanNum(val, fallback)));
}

function cleanListingKind(val: unknown): NftMarketCardListingKind {
  return val === 'ft' ? 'ft' : 'space';
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

export function isNftMarketCollectionsCardFenceLanguage(lang: string | undefined | null): boolean {
  return COLLECTIONS_TAGS.has(String(lang ?? '').trim().toLowerCase());
}

export function isNftMarketListingsCardFenceLanguage(lang: string | undefined | null): boolean {
  return LISTINGS_TAGS.has(String(lang ?? '').trim().toLowerCase());
}

export function isNftMarketCollectionItemsCardFenceLanguage(lang: string | undefined | null): boolean {
  return COLLECTION_ITEMS_TAGS.has(String(lang ?? '').trim().toLowerCase());
}

export function isNftMarketItemCardFenceLanguage(lang: string | undefined | null): boolean {
  return ITEM_TAGS.has(String(lang ?? '').trim().toLowerCase());
}

export function isNftMarketActivityCardFenceLanguage(lang: string | undefined | null): boolean {
  return ACTIVITY_TAGS.has(String(lang ?? '').trim().toLowerCase());
}

export function isNftMarketWalletCardFenceLanguage(lang: string | undefined | null): boolean {
  return WALLET_TAGS.has(String(lang ?? '').trim().toLowerCase());
}

export function isNftMarketReceiptCardFenceLanguage(lang: string | undefined | null): boolean {
  return RECEIPT_TAGS.has(String(lang ?? '').trim().toLowerCase());
}

export function isNftBlindboxListCardFenceLanguage(lang: string | undefined | null): boolean {
  return BLINDBOX_LIST_TAGS.has(String(lang ?? '').trim().toLowerCase());
}

export function isNftBlindboxDetailCardFenceLanguage(lang: string | undefined | null): boolean {
  return BLINDBOX_DETAIL_TAGS.has(String(lang ?? '').trim().toLowerCase());
}

export function isNftBlindboxOrdersCardFenceLanguage(lang: string | undefined | null): boolean {
  return BLINDBOX_ORDERS_TAGS.has(String(lang ?? '').trim().toLowerCase());
}

export function isAnyNftMarketSuiteFenceLanguage(lang: string | undefined | null): boolean {
  return (
    isNftMarketCollectionsCardFenceLanguage(lang)
    || isNftMarketListingsCardFenceLanguage(lang)
    || isNftMarketCollectionItemsCardFenceLanguage(lang)
    || isNftMarketItemCardFenceLanguage(lang)
    || isNftMarketActivityCardFenceLanguage(lang)
    || isNftMarketWalletCardFenceLanguage(lang)
    || isNftMarketReceiptCardFenceLanguage(lang)
    || isNftBlindboxListCardFenceLanguage(lang)
    || isNftBlindboxDetailCardFenceLanguage(lang)
    || isNftBlindboxOrdersCardFenceLanguage(lang)
  );
}

/** Per-currency stats: either `[{ key, symbol, amount }]` or a raw `{ "SPACE": "1000000000" }` record. */
function parseCurrencyStats(val: unknown): Array<{ key: string; symbol: string; amount: string }> {
  if (Array.isArray(val)) {
    return val.filter(isPlainObject)
      .map((f) => ({
        key: cleanStr(f.key, 120),
        symbol: cleanStr(f.symbol, 24) || '?',
        amount: cleanStr(f.amount, 48) || '0',
      }))
      .filter((row) => Boolean(row.key));
  }
  if (!isPlainObject(val)) return [];
  return Object.entries(val)
    .map(([key, raw]) => ({
      key: cleanStr(key, 120),
      symbol: cleanStr(key, 24) || '?',
      amount: cleanStr(raw, 48) || '0',
    }))
    .filter((row) => Boolean(row.key));
}

export function parseNftMarketCollectionsCardFence(rawBody: string): NftMarketCollectionsCardData | null {
  try {
    const parsed = JSON.parse(rawBody) as Record<string, unknown>;
    if (!isPlainObject(parsed) || !Array.isArray(parsed.collections)) return null;
    const collections: NftMarketCollectionCardRow[] = parsed.collections
      .filter(isPlainObject)
      .map((item) => {
        return {
          genesis: cleanStr(item.genesis, 40).toLowerCase(),
          name: cleanStr(item.name, 120),
          codeHash: cleanStr(item.codeHash, 64).toLowerCase(),
          ...(cleanUrl(item.avatarUrl) ? { avatarUrl: cleanUrl(item.avatarUrl) } : {}),
          ...(cleanStr(item.description, 300) ? { description: cleanStr(item.description, 300) } : {}),
          listedCount: cleanInt(item.listedCount),
          supply: cleanInt(item.supply),
          sales24h: cleanInt(item.sales24h),
          floors: parseCurrencyStats(item.floors),
          volume24h: parseCurrencyStats(item.volume24h),
          allowedCurrencies: Array.isArray(item.allowedCurrencies)
            ? item.allowedCurrencies.map((c) => cleanStr(c, 40)).filter(Boolean)
            : [],
        };
      })
      .filter((row) => Boolean(row.genesis && row.name));
    return {
      collections,
      totalCollections: Math.max(collections.length, cleanInt(parsed.totalCollections, collections.length)),
      ...(typeof parsed.fetchedAt === 'number' && Number.isFinite(parsed.fetchedAt)
        ? { fetchedAt: parsed.fetchedAt }
        : {}),
    };
  } catch {
    return null;
  }
}

export function parseNftMarketListingsCardFence(rawBody: string): NftMarketListingsCardData | null {
  try {
    const parsed = JSON.parse(rawBody) as Record<string, unknown>;
    if (!isPlainObject(parsed) || !isPlainObject(parsed.collection)) return null;
    const collection = parsed.collection;
    const genesis = cleanStr(collection.genesis, 40).toLowerCase();
    const name = cleanStr(collection.name, 120);
    if (!genesis || !name) return null;
    const listings: NftMarketListingCardRow[] = Array.isArray(parsed.listings)
      ? parsed.listings.filter(isPlainObject).map((x) => ({
          outpoint: cleanStr(x.outpoint, 80).toLowerCase(),
          txid: cleanStr(x.txid, 64).toLowerCase(),
          vout: cleanInt(x.vout),
          tokenIndex: cleanInt(x.tokenIndex),
          kind: cleanListingKind(x.kind),
          seller: cleanStr(x.seller, 80),
          name: cleanStr(x.name, 120) || `#${cleanInt(x.tokenIndex)}`,
          ...(cleanUrl(x.imageUrl) ? { imageUrl: cleanUrl(x.imageUrl) } : {}),
          currencySymbol: cleanStr(x.currencySymbol, 24) || 'SPACE',
          price: cleanStr(x.price, 48) || '0',
          buyerFee: cleanStr(x.buyerFee, 48) || '0',
          total: cleanStr(x.total, 48) || '0',
          confirmed: x.confirmed !== false,
          locked: x.locked === true,
          ...(typeof x.listedAt === 'number' && Number.isFinite(x.listedAt) ? { listedAt: x.listedAt } : {}),
        })).filter((row) => Boolean(row.outpoint))
      : [];
    return {
      collection: {
        genesis,
        name,
        codeHash: cleanStr(collection.codeHash, 64).toLowerCase(),
        ...(cleanUrl(collection.avatarUrl) ? { avatarUrl: cleanUrl(collection.avatarUrl) } : {}),
      },
      ...(cleanStr(parsed.currencyFilter, 24) ? { currencyFilter: cleanStr(parsed.currencyFilter, 24) } : {}),
      ...(cleanStr(parsed.sort, 24) ? { sort: cleanStr(parsed.sort, 24) } : {}),
      ...(cleanStr(parsed.query, 80) ? { query: cleanStr(parsed.query, 80) } : {}),
      listings,
      total: Math.max(listings.length, cleanInt(parsed.total, listings.length)),
      ...(parsed.nextCursor != null && String(parsed.nextCursor) !== ''
        ? { nextCursor: cleanStr(String(parsed.nextCursor), 200) }
        : {}),
    };
  } catch {
    return null;
  }
}

export function parseNftMarketItemCardFence(rawBody: string): NftMarketItemCardData | null {
  try {
    const parsed = JSON.parse(rawBody) as Record<string, unknown>;
    if (!isPlainObject(parsed) || !isPlainObject(parsed.collection)) return null;
    const collection = parsed.collection;
    const genesis = cleanStr(collection.genesis, 40).toLowerCase();
    const collectionName = cleanStr(collection.name, 120);
    const tokenIndex = cleanInt(parsed.tokenIndex);
    if (!genesis || !collectionName) return null;

    let listing: NftMarketItemCardData['listing'] = null;
    if (isPlainObject(parsed.listing)) {
      const l = parsed.listing;
      const outpoint = cleanStr(l.outpoint, 80).toLowerCase();
      if (outpoint) {
        listing = {
          outpoint,
          seller: cleanStr(l.seller, 80),
          kind: cleanListingKind(l.kind),
          currencySymbol: cleanStr(l.currencySymbol, 24) || 'SPACE',
          price: cleanStr(l.price, 48) || '0',
          buyerFee: cleanStr(l.buyerFee, 48) || '0',
          total: cleanStr(l.total, 48) || '0',
          confirmed: l.confirmed !== false,
          locked: l.locked === true,
          ...(typeof l.listedAt === 'number' && Number.isFinite(l.listedAt) ? { listedAt: l.listedAt } : {}),
        };
      }
    }

    const trades: NftMarketItemTradeCardRow[] = Array.isArray(parsed.trades)
      ? parsed.trades.filter(isPlainObject).map((x) => ({
          kind: x.kind === 'cancel' ? 'cancel' as const : 'sale' as const,
          price: cleanStr(x.price, 48) || '0',
          fee: cleanStr(x.fee, 48) || '0',
          currencySymbol: cleanStr(x.currencySymbol, 24) || 'SPACE',
          seller: cleanStr(x.seller, 80),
          ...(cleanStr(x.buyer, 80) ? { buyer: cleanStr(x.buyer, 80) } : {}),
          ...(cleanStr(x.txid, 64) ? { txid: cleanStr(x.txid, 64) } : {}),
          ...(typeof x.createdAt === 'number' && Number.isFinite(x.createdAt) ? { createdAt: x.createdAt } : {}),
        }))
      : [];

    const owner = isPlainObject(parsed.owner) && cleanStr(parsed.owner.address, 80)
      ? { address: cleanStr(parsed.owner.address, 80), ...(cleanStr(parsed.owner.name, 80) ? { name: cleanStr(parsed.owner.name, 80) } : {}) }
      : undefined;

    return {
      collection: {
        genesis,
        name: collectionName,
        codeHash: cleanStr(collection.codeHash, 64).toLowerCase(),
        ...(cleanUrl(collection.avatarUrl) ? { avatarUrl: cleanUrl(collection.avatarUrl) } : {}),
      },
      tokenIndex,
      name: cleanStr(parsed.name, 120) || `#${tokenIndex}`,
      ...(cleanUrl(parsed.imageUrl) ? { imageUrl: cleanUrl(parsed.imageUrl) } : {}),
      ...(cleanStr(parsed.description, 400) ? { description: cleanStr(parsed.description, 400) } : {}),
      ...(owner ? { owner } : {}),
      listing,
      trades,
    };
  } catch {
    return null;
  }
}

export function parseNftMarketActivityCardFence(rawBody: string): NftMarketActivityCardData | null {
  try {
    const parsed = JSON.parse(rawBody) as Record<string, unknown>;
    if (!isPlainObject(parsed) || !Array.isArray(parsed.activity)) return null;
    const activity: NftMarketActivityCardRow[] = parsed.activity
      .filter(isPlainObject)
      .map((x) => ({
        kind: x.kind === 'cancel' ? 'cancel' as const : 'sale' as const,
        collectionGenesis: cleanStr(x.collectionGenesis, 40).toLowerCase(),
        collectionName: cleanStr(x.collectionName, 120),
        tokenIndex: cleanInt(x.tokenIndex),
        nftName: cleanStr(x.nftName, 120) || `#${cleanInt(x.tokenIndex)}`,
        ...(cleanUrl(x.imageUrl) ? { imageUrl: cleanUrl(x.imageUrl) } : {}),
        currencySymbol: cleanStr(x.currencySymbol, 24) || 'SPACE',
        price: cleanStr(x.price, 48) || '0',
        fee: cleanStr(x.fee, 48) || '0',
        seller: cleanStr(x.seller, 80),
        ...(cleanStr(x.buyer, 80) ? { buyer: cleanStr(x.buyer, 80) } : {}),
        ...(cleanStr(x.txid, 64) ? { txid: cleanStr(x.txid, 64) } : {}),
        ...(typeof x.createdAt === 'number' && Number.isFinite(x.createdAt) ? { createdAt: x.createdAt } : {}),
      }))
      .filter((row) => Boolean(row.collectionGenesis));
    return {
      activity,
      total: Math.max(activity.length, cleanInt(parsed.total, activity.length)),
    };
  } catch {
    return null;
  }
}

export function parseNftMarketWalletCardFence(rawBody: string): NftMarketWalletCardData | null {
  try {
    const parsed = JSON.parse(rawBody) as Record<string, unknown>;
    if (!isPlainObject(parsed)) return null;
    const address = cleanStr(parsed.address, 80);
    if (!address) return null;

    const owned: NftMarketWalletOwnedCardRow[] = Array.isArray(parsed.owned)
      ? parsed.owned.filter(isPlainObject).map((x) => ({
          genesis: cleanStr(x.genesis, 40).toLowerCase(),
          codeHash: cleanStr(x.codeHash, 64).toLowerCase(),
          collectionName: cleanStr(x.collectionName, 120),
          tokenIndex: cleanInt(x.tokenIndex),
          name: cleanStr(x.name, 120) || `#${cleanInt(x.tokenIndex)}`,
          ...(cleanUrl(x.imageUrl) ? { imageUrl: cleanUrl(x.imageUrl) } : {}),
        })).filter((row) => Boolean(row.genesis))
      : [];

    const listings: NftMarketWalletListingCardRow[] = Array.isArray(parsed.listings)
      ? parsed.listings.filter(isPlainObject).map((x) => ({
          outpoint: cleanStr(x.outpoint, 80).toLowerCase(),
          genesis: cleanStr(x.genesis, 40).toLowerCase(),
          collectionName: cleanStr(x.collectionName, 120),
          tokenIndex: cleanInt(x.tokenIndex),
          kind: cleanListingKind(x.kind),
          name: cleanStr(x.name, 120) || `#${cleanInt(x.tokenIndex)}`,
          ...(cleanUrl(x.imageUrl) ? { imageUrl: cleanUrl(x.imageUrl) } : {}),
          currencySymbol: cleanStr(x.currencySymbol, 24) || 'SPACE',
          price: cleanStr(x.price, 48) || '0',
        })).filter((row) => Boolean(row.outpoint))
      : [];

    const deposits: NftMarketWalletDepositCardRow[] = Array.isArray(parsed.deposits)
      ? parsed.deposits.filter(isPlainObject).map((x) => ({
          contractTxid: cleanStr(x.contractTxid, 64).toLowerCase(),
          contractVout: cleanInt(x.contractVout),
          tokenTxid: cleanStr(x.tokenTxid, 64).toLowerCase(),
          tokenVout: cleanInt(x.tokenVout),
          currencySymbol: cleanStr(x.currencySymbol, 24) || '?',
          amount: cleanStr(x.amount, 48) || '0',
          refundable: x.refundable === true,
        })).filter((row) => Boolean(row.contractTxid && row.tokenTxid))
      : [];

    const collection = isPlainObject(parsed.collection)
      ? { genesis: cleanStr(parsed.collection.genesis, 40).toLowerCase(), name: cleanStr(parsed.collection.name, 120) }
      : undefined;

    const refundableCount = deposits.filter((d) => d.refundable).length;
    const rawMetabotId = parsed.metabotId;
    const metabotId = typeof rawMetabotId === 'number' && Number.isSafeInteger(rawMetabotId) && rawMetabotId > 0
      ? rawMetabotId
      : undefined;
    const readOnly = parsed.readOnly === true ? true : undefined;
    return {
      ...(metabotId != null ? { metabotId } : {}),
      ...(readOnly ? { readOnly: true } : {}),
      ...(cleanStr(parsed.botName, 64) ? { botName: cleanStr(parsed.botName, 64) } : {}),
      address,
      ...(collection && collection.genesis && collection.name ? { collection } : {}),
      owned,
      listings,
      deposits,
      refundableCount: Math.max(refundableCount, cleanInt(parsed.refundableCount, refundableCount)),
    };
  } catch {
    return null;
  }
}

export function parseNftMarketReceiptCardFence(rawBody: string): NftMarketReceiptCardData | null {
  try {
    const parsed = JSON.parse(rawBody) as Record<string, unknown>;
    if (!isPlainObject(parsed)) return null;
    const action = parsed.action;
    if (action !== 'list' && action !== 'buy' && action !== 'cancel' && action !== 'refund' && action !== 'draw') return null;
    const address = cleanStr(parsed.address, 80);
    if (!address) return null;
    const txids = Array.isArray(parsed.txids)
      ? parsed.txids.map((x) => cleanStr(x, 64).toLowerCase()).filter(Boolean)
      : [];
    const wonItems: NftMarketWonItem[] = Array.isArray(parsed.wonItems)
      ? parsed.wonItems.filter(isPlainObject).map((x) => ({
          ...(typeof x.tokenIndex === 'number' && Number.isFinite(x.tokenIndex) ? { tokenIndex: Math.max(0, Math.floor(x.tokenIndex)) } : {}),
          ...(cleanStr(x.name, 120) ? { name: cleanStr(x.name, 120) } : {}),
          ...(cleanUrl(x.imageUrl) ? { imageUrl: cleanUrl(x.imageUrl) } : {}),
        }))
      : [];

    let deposit: NftMarketReceiptCardData['deposit'];
    if (isPlainObject(parsed.deposit) && cleanStr(parsed.deposit.contractTxid, 64) && cleanStr(parsed.deposit.tokenTxid, 64)) {
      const d = parsed.deposit;
      deposit = {
        contractTxid: cleanStr(d.contractTxid, 64).toLowerCase(),
        contractVout: cleanInt(d.contractVout),
        tokenTxid: cleanStr(d.tokenTxid, 64).toLowerCase(),
        tokenVout: cleanInt(d.tokenVout),
        ...(cleanStr(d.amount, 48) ? { amount: cleanStr(d.amount, 48) } : {}),
      };
    }

    const tokenIndex = typeof parsed.tokenIndex === 'number' && Number.isFinite(parsed.tokenIndex)
      ? Math.max(0, Math.floor(parsed.tokenIndex))
      : undefined;

    return {
      action,
      address,
      ...(cleanStr(parsed.botName, 64) ? { botName: cleanStr(parsed.botName, 64) } : {}),
      ...(cleanStr(parsed.collectionName, 120) ? { collectionName: cleanStr(parsed.collectionName, 120) } : {}),
      ...(cleanStr(parsed.collectionGenesis, 40) ? { collectionGenesis: cleanStr(parsed.collectionGenesis, 40).toLowerCase() } : {}),
      ...(tokenIndex !== undefined ? { tokenIndex } : {}),
      ...(cleanStr(parsed.nftName, 120) ? { nftName: cleanStr(parsed.nftName, 120) } : {}),
      ...(cleanUrl(parsed.imageUrl) ? { imageUrl: cleanUrl(parsed.imageUrl) } : {}),
      ...(parsed.kind === 'ft' || parsed.kind === 'space' ? { kind: parsed.kind } : {}),
      ...(cleanStr(parsed.currencySymbol, 24) ? { currencySymbol: cleanStr(parsed.currencySymbol, 24) } : {}),
      ...(cleanStr(parsed.price, 48) ? { price: cleanStr(parsed.price, 48) } : {}),
      ...(cleanStr(parsed.buyerFee, 48) ? { buyerFee: cleanStr(parsed.buyerFee, 48) } : {}),
      ...(cleanStr(parsed.total, 48) ? { total: cleanStr(parsed.total, 48) } : {}),
      ...(cleanStr(parsed.listingOutpoint, 80) ? { listingOutpoint: cleanStr(parsed.listingOutpoint, 80).toLowerCase() } : {}),
      ...(deposit ? { deposit } : {}),
      ...(typeof parsed.boxId === 'number' && Number.isFinite(parsed.boxId) ? { boxId: Math.max(0, Math.floor(parsed.boxId)) } : {}),
      ...(cleanStr(parsed.boxTitle, 120) ? { boxTitle: cleanStr(parsed.boxTitle, 120) } : {}),
      ...(typeof parsed.drawCount === 'number' && Number.isFinite(parsed.drawCount) ? { drawCount: Math.max(0, Math.floor(parsed.drawCount)) } : {}),
      ...(cleanStr(parsed.drawStatus, 40) ? { drawStatus: cleanStr(parsed.drawStatus, 40) } : {}),
      ...(cleanStr(parsed.orderId, 80) ? { orderId: cleanStr(parsed.orderId, 80) } : {}),
      ...(wonItems.length ? { wonItems } : {}),
      txids,
      ...(typeof parsed.verified === 'boolean' ? { verified: parsed.verified } : {}),
      ...(typeof parsed.broadcasted === 'boolean' ? { broadcasted: parsed.broadcasted } : {}),
      ...(cleanStr(parsed.note, 400) ? { note: cleanStr(parsed.note, 400) } : {}),
    };
  } catch {
    return null;
  }
}

export function formatNftMarketCollectionsCardFence(data: NftMarketCollectionsCardData): string {
  return `\`\`\`${NFT_MARKET_COLLECTIONS_CARD_FENCE_TAG}\n${JSON.stringify(data, null, 2)}\n\`\`\``;
}

export function formatNftMarketListingsCardFence(data: NftMarketListingsCardData): string {
  return `\`\`\`${NFT_MARKET_LISTINGS_CARD_FENCE_TAG}\n${JSON.stringify(data, null, 2)}\n\`\`\``;
}

export function formatNftMarketItemCardFence(data: NftMarketItemCardData): string {
  return `\`\`\`${NFT_MARKET_ITEM_CARD_FENCE_TAG}\n${JSON.stringify(data, null, 2)}\n\`\`\``;
}

export function formatNftMarketActivityCardFence(data: NftMarketActivityCardData): string {
  return `\`\`\`${NFT_MARKET_ACTIVITY_CARD_FENCE_TAG}\n${JSON.stringify(data, null, 2)}\n\`\`\``;
}

export function formatNftMarketWalletCardFence(data: NftMarketWalletCardData): string {
  return `\`\`\`${NFT_MARKET_WALLET_CARD_FENCE_TAG}\n${JSON.stringify(data, null, 2)}\n\`\`\``;
}

export function formatNftMarketReceiptCardFence(data: NftMarketReceiptCardData): string {
  return `\`\`\`${NFT_MARKET_RECEIPT_CARD_FENCE_TAG}\n${JSON.stringify(data, null, 2)}\n\`\`\``;
}

// ---------------------------------------------------------------------------
// Blind boxes
// ---------------------------------------------------------------------------

function parseBlindboxRow(item: Record<string, unknown>): NftBlindboxCardRow {
  const id = cleanInt(item.id);
  return {
    id,
    title: cleanStr(item.title, 120) || `Blind box #${id}`,
    ...(cleanStr(item.subtitle, 160) ? { subtitle: cleanStr(item.subtitle, 160) } : {}),
    ...(cleanUrl(item.imageUrl) ? { imageUrl: cleanUrl(item.imageUrl) } : {}),
    collectionName: cleanStr(item.collectionName, 120),
    ...(cleanStr(item.creatorName, 80) ? { creatorName: cleanStr(item.creatorName, 80) } : {}),
    currencySymbol: cleanStr(item.currencySymbol, 24) || 'SPACE',
    unitPrice: cleanStr(item.unitPrice, 48) || '0',
    saleFeeBps: cleanInt(item.saleFeeBps),
    availableCount: cleanInt(item.availableCount),
    soldCount: cleanInt(item.soldCount),
    totalSupply: cleanInt(item.totalSupply),
    multiDraw: item.multiDraw === true,
    open: item.open === true,
    salePhase: cleanStr(item.salePhase, 40),
  };
}

export function parseNftBlindboxListCardFence(rawBody: string): NftBlindboxListCardData | null {
  try {
    const parsed = JSON.parse(rawBody) as Record<string, unknown>;
    if (!isPlainObject(parsed) || !Array.isArray(parsed.boxes)) return null;
    const boxes = parsed.boxes.filter(isPlainObject).map((item) => parseBlindboxRow(item)).filter((row) => row.id > 0);
    return {
      boxes,
      totalBoxes: Math.max(boxes.length, cleanInt(parsed.totalBoxes, boxes.length)),
      ...(parsed.featuredOnly === true ? { featuredOnly: true } : {}),
    };
  } catch {
    return null;
  }
}

export function parseNftBlindboxDetailCardFence(rawBody: string): NftBlindboxDetailCardData | null {
  try {
    const parsed = JSON.parse(rawBody) as Record<string, unknown>;
    if (!isPlainObject(parsed) || !isPlainObject(parsed.box)) return null;
    const rawBox = parsed.box;
    const row = parseBlindboxRow(rawBox);
    const creatorAddress = cleanStr(rawBox.creatorAddress, 80);
    if (row.id <= 0 || !creatorAddress) return null;
    return {
      box: {
        ...row,
        ...(cleanStr(rawBox.description, 600) ? { description: cleanStr(rawBox.description, 600) } : {}),
        ...(cleanUrl(rawBox.bannerUrl) ? { bannerUrl: cleanUrl(rawBox.bannerUrl) } : {}),
        creatorAddress,
        ...(cleanStr(rawBox.payoutAddress, 80) ? { payoutAddress: cleanStr(rawBox.payoutAddress, 80) } : {}),
        maxPerWallet: cleanInt(rawBox.maxPerWallet),
        ...(typeof rawBox.startAt === 'number' && Number.isFinite(rawBox.startAt) ? { startAt: rawBox.startAt } : {}),
        ...(typeof rawBox.endAt === 'number' && Number.isFinite(rawBox.endAt) ? { endAt: rawBox.endAt } : {}),
        assetStandard: cleanStr(rawBox.assetStandard, 40),
      },
      prices: Array.isArray(parsed.prices)
        ? parsed.prices.filter(isPlainObject).map((x) => ({ draws: cleanInt(x.draws), total: cleanStr(x.total, 48) || '0' })).filter((x) => x.draws > 0)
        : [],
      activity: Array.isArray(parsed.activity)
        ? parsed.activity.filter(isPlainObject).map((x) => ({
            ...(cleanStr(x.orderId, 80) ? { orderId: cleanStr(x.orderId, 80) } : {}),
            buyerAddress: cleanStr(x.buyerAddress, 80),
            drawCount: cleanInt(x.drawCount),
            total: cleanStr(x.total, 48) || '0',
            currencySymbol: cleanStr(x.currencySymbol, 24) || 'SPACE',
            status: cleanStr(x.status, 40),
            ...(typeof x.createdAt === 'number' && Number.isFinite(x.createdAt) ? { createdAt: x.createdAt } : {}),
          })).filter((x) => Boolean(x.buyerAddress))
        : [],
    };
  } catch {
    return null;
  }
}

export function formatNftBlindboxListCardFence(data: NftBlindboxListCardData): string {
  return `\`\`\`${NFT_BLINDBOX_LIST_CARD_FENCE_TAG}\n${JSON.stringify(data, null, 2)}\n\`\`\``;
}

export function formatNftBlindboxDetailCardFence(data: NftBlindboxDetailCardData): string {
  return `\`\`\`${NFT_BLINDBOX_DETAIL_CARD_FENCE_TAG}\n${JSON.stringify(data, null, 2)}\n\`\`\``;
}

export function parseNftMarketCollectionItemsCardFence(rawBody: string): NftMarketCollectionItemsCardData | null {
  try {
    const parsed = JSON.parse(rawBody) as Record<string, unknown>;
    if (!isPlainObject(parsed) || !isPlainObject(parsed.collection) || !Array.isArray(parsed.items)) return null;
    const collection = parsed.collection;
    const genesis = cleanStr(collection.genesis, 40).toLowerCase();
    const name = cleanStr(collection.name, 120);
    if (!genesis || !name) return null;
    const items: NftMarketCollectionItemCardRow[] = parsed.items
      .filter(isPlainObject)
      .map((x) => {
        const tokenIndex = cleanInt(x.tokenIndex);
        let listing: NftMarketCollectionItemCardRow['listing'] = null;
        if (isPlainObject(x.listing) && cleanStr(x.listing.outpoint, 80)) {
          listing = {
            outpoint: cleanStr(x.listing.outpoint, 80).toLowerCase(),
            kind: cleanListingKind(x.listing.kind),
            currencySymbol: cleanStr(x.listing.currencySymbol, 24) || 'SPACE',
            price: cleanStr(x.listing.price, 48) || '0',
            buyerFee: cleanStr(x.listing.buyerFee, 48) || '0',
            total: cleanStr(x.listing.total, 48) || '0',
          };
        }
        const owner = isPlainObject(x.owner) && cleanStr(x.owner.address, 80)
          ? { address: cleanStr(x.owner.address, 80), ...(cleanStr(x.owner.name, 80) ? { name: cleanStr(x.owner.name, 80) } : {}) }
          : undefined;
        return {
          tokenIndex,
          name: cleanStr(x.name, 120) || `#${tokenIndex}`,
          ...(cleanUrl(x.imageUrl) ? { imageUrl: cleanUrl(x.imageUrl) } : {}),
          ...(cleanStr(x.description, 240) ? { description: cleanStr(x.description, 240) } : {}),
          ...(owner ? { owner } : {}),
          listed: x.listed === true || listing != null,
          listing,
        };
      });
    return {
      collection: {
        genesis,
        name,
        codeHash: cleanStr(collection.codeHash, 64).toLowerCase(),
        ...(cleanUrl(collection.avatarUrl) ? { avatarUrl: cleanUrl(collection.avatarUrl) } : {}),
      },
      items,
      startIndex: cleanInt(parsed.startIndex),
      count: Math.max(1, cleanInt(parsed.count, items.length || 12)),
      totalSupply: cleanInt(parsed.totalSupply),
      ...(typeof parsed.nextStartIndex === 'number' && Number.isFinite(parsed.nextStartIndex)
        ? { nextStartIndex: Math.max(0, Math.floor(parsed.nextStartIndex)) }
        : {}),
    };
  } catch {
    return null;
  }
}

export function formatNftMarketCollectionItemsCardFence(data: NftMarketCollectionItemsCardData): string {
  return `\`\`\`${NFT_MARKET_COLLECTION_ITEMS_CARD_FENCE_TAG}\n${JSON.stringify(data, null, 2)}\n\`\`\``;
}

export function parseNftBlindboxOrdersCardFence(rawBody: string): NftBlindboxOrdersCardData | null {
  try {
    const parsed = JSON.parse(rawBody) as Record<string, unknown>;
    if (!isPlainObject(parsed) || !Array.isArray(parsed.orders)) return null;
    const address = cleanStr(parsed.address, 80);
    if (!address) return null;
    const orders: NftBlindboxOrdersCardRow[] = parsed.orders
      .filter(isPlainObject)
      .map((x) => {
        const wonItems: NftMarketWonItem[] = Array.isArray(x.wonItems)
          ? x.wonItems.filter(isPlainObject).map((w) => ({
              ...(typeof w.tokenIndex === 'number' && Number.isFinite(w.tokenIndex) ? { tokenIndex: Math.max(0, Math.floor(w.tokenIndex)) } : {}),
              ...(cleanStr(w.name, 120) ? { name: cleanStr(w.name, 120) } : {}),
              ...(cleanUrl(w.imageUrl) ? { imageUrl: cleanUrl(w.imageUrl) } : {}),
            }))
          : [];
        return {
          orderId: cleanStr(x.orderId, 80),
          boxId: cleanInt(x.boxId),
          ...(cleanStr(x.boxTitle, 120) ? { boxTitle: cleanStr(x.boxTitle, 120) } : {}),
          drawCount: cleanInt(x.drawCount),
          currencySymbol: cleanStr(x.currencySymbol, 24) || 'SPACE',
          total: cleanStr(x.total, 48) || '0',
          fee: cleanStr(x.fee, 48) || '0',
          ...(cleanStr(x.payTxid, 64) ? { payTxid: cleanStr(x.payTxid, 64).toLowerCase() } : {}),
          ...(cleanStr(x.deliveryTxid, 64) ? { deliveryTxid: cleanStr(x.deliveryTxid, 64).toLowerCase() } : {}),
          status: cleanStr(x.status, 40),
          wonItems,
          ...(typeof x.createdAt === 'number' && Number.isFinite(x.createdAt) ? { createdAt: x.createdAt } : {}),
        };
      })
      .filter((row) => Boolean(row.orderId));
    return {
      address,
      ...(cleanStr(parsed.botName, 64) ? { botName: cleanStr(parsed.botName, 64) } : {}),
      total: Math.max(orders.length, cleanInt(parsed.total, orders.length)),
      orders,
    };
  } catch {
    return null;
  }
}

export function formatNftBlindboxOrdersCardFence(data: NftBlindboxOrdersCardData): string {
  return `\`\`\`${NFT_BLINDBOX_ORDERS_CARD_FENCE_TAG}\n${JSON.stringify(data, null, 2)}\n\`\`\``;
}
