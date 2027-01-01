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
 *
 * The market's blind boxes are drawn the same way, except that the buyer only
 * signs the payment: the market delivers the NFTs once it is on chain.
 */

import { mvc } from 'meta-contract';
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
  auditBlindboxDrawSignRequests,
  auditNftMarketSignRequests,
  DEFAULT_NFT_MARKET_MAX_MINER_FEE_SATS,
  type BlindboxDrawAuditExpectation,
  type BlindboxDrawAuditReport,
  type NftDraftAuditExpectation,
  type NftMarketDraftPhase,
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
  type NftBlindboxBox,
  type NftBlindboxDrawDraft,
  type NftBlindboxDrawResult,
  type NftBlindboxOrder,
  type NftBlindboxSignRequest,
} from './mvcNftMarketClient';

const MAX_SIGNING_ROUNDS = 8;

/**
 * Compute the signed MVC txid of an all-P2PKH prep transaction once the local
 * signer produces real DER signatures. Returns null when called with synthetic
 * stub signatures in unit tests so offline fixtures keep matching unsigned ids.
 */
function computeSignedP2pkhTxid(
  unsignedTxHex: string,
  signatures: Array<{ txIndex?: number; inputIndex: number; sig: string; publicKey: string }>,
): string | null {
  try {
    const tx = new mvc.Transaction(unsignedTxHex);
    if (tx.inputs.length === 0) return null;
    const byInput = new Map<number, { sig: string; publicKey: string }>();
    for (const entry of signatures) {
      if (Number(entry.txIndex ?? 0) !== 0) continue;
      byInput.set(Number(entry.inputIndex), { sig: String(entry.sig || ''), publicKey: String(entry.publicKey || '') });
    }
    if (byInput.size !== tx.inputs.length) return null;
    for (let i = 0; i < tx.inputs.length; i += 1) {
      const entry = byInput.get(i);
      if (!entry || !/^[0-9a-fA-F]+$/.test(entry.sig) || !/^[0-9a-fA-F]+$/.test(entry.publicKey)) return null;
      if (entry.sig.length % 2 !== 0 || entry.publicKey.length % 2 !== 0) return null;
      const sigBuf = Buffer.from(entry.sig, 'hex');
      const pubBuf = Buffer.from(entry.publicKey, 'hex');
      if (sigBuf.length < 64 || sigBuf[0] !== 0x30 || (pubBuf.length !== 33 && pubBuf.length !== 65)) {
        return null;
      }
      tx.inputs[i].setScript(new mvc.Script().add(sigBuf).add(pubBuf));
    }
    return String(tx.id).toLowerCase();
  } catch {
    return null;
  }
}
/** Item pages decorated concurrently per wallet read; raw rows beyond this stay untruncated. */
const MAX_WALLET_DECORATE_ROWS = 40;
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

export interface NftMarketCollectionItemRow {
  tokenIndex: number;
  name: string;
  imageUrl?: string;
  description?: string;
  owner?: { address: string; name?: string };
  listed: boolean;
  listing: {
    outpoint: string;
    kind: NftMarketListingKind;
    currencySymbol: string;
    price: string;
    buyerFee: string;
    total: string;
  } | null;
}

export interface NftMarketCollectionItemsPage {
  collection: NftMarketCollection;
  items: NftMarketCollectionItemRow[];
  startIndex: number;
  count: number;
  totalSupply: number;
  nextStartIndex?: number;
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
  metabotId?: number;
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

/** A blind box on the market's NFT section: NFTs a creator deposited, drawn at random for a fixed unit price. */
export interface NftBlindboxView {
  id: number;
  title: string;
  subtitle?: string;
  description?: string;
  coverUrl?: string;
  bannerUrl?: string;
  collectionName: string;
  assetStandard: string;
  creatorAddress: string;
  payoutAddress?: string;
  creatorName?: string;
  currency: NftMarketCurrency;
  /** Raw units of `currency`. */
  unitPriceRaw: string;
  unitPrice: string;
  /** Market fee, taken out of the price (not added to it). */
  saleFeeBps: number;
  totalSupply: number;
  soldCount: number;
  availableCount: number;
  maxPerWallet: number;
  multiDraw: boolean;
  salePhase: string;
  startAt?: number;
  endAt?: number;
  /** True while the box sells: active, inside its sale window, with draws left. */
  open: boolean;
  /** What 1 / 5 / 10 draws cost. */
  prices: Array<{ draws: number; totalRaw: string; total: string }>;
}

/** One draw order of a wallet: what it paid and what it won. */
export interface NftBlindboxOrderRow {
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
  /** Who drew (the market publishes it with a box's recent draws). */
  buyerAddress?: string;
  wonItems: Array<{ tokenIndex?: number; name?: string; imageUrl?: string }>;
  createdAt?: number;
}

export interface MvcBlindboxDrawReceipt {
  action: 'draw';
  address: string;
  botName?: string;
  boxId: number;
  boxTitle: string;
  coverUrl?: string;
  drawCount: number;
  currency: NftMarketCurrency;
  unitPriceRaw: string;
  totalRaw: string;
  feeRaw: string;
  unitPrice: string;
  total: string;
  fee: string;
  /** `delivered` once the NFTs moved; `delivery_pending` while the market is still handing them out. */
  status: string;
  orderId: string;
  payTxid?: string;
  deliveryTxid?: string;
  wonItems: Array<{ tokenIndex?: number; name?: string; imageUrl?: string }>;
  txids: string[];
  note?: string;
}

export interface MvcNftMarketTradeReceipt {
  action: 'list' | 'buy' | 'cancel' | 'refund';
  address: string;
  botName?: string;
  collection?: { genesis: string; name: string; codeHash: string };
  /** Raw on-chain 20-byte NFT genesis hash when resolved from a listing script. */
  collectionGenesis?: string;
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

/** Draw sizes the market sells. */
export const BLINDBOX_DRAW_COUNTS = [1, 5, 10] as const;

/** Only http(s) URLs ever leave the service for a card to render. */
function safeNftMarketUrl(value: unknown): string | undefined {
  const text = String(value ?? '').trim();
  return /^https?:\/\//i.test(text) ? text.slice(0, 600) : undefined;
}

function optionalText(value: unknown, maxLen = 300): string | undefined {
  const text = String(value ?? '').trim();
  return text ? text.slice(0, maxLen) : undefined;
}

function blindboxWonItems(items: Array<{ tokenIndex?: number; name?: string; imageUrl?: string }> | undefined): MvcBlindboxDrawReceipt['wonItems'] {
  return (Array.isArray(items) ? items : []).map((item) => ({
    ...(Number.isFinite(Number(item?.tokenIndex)) ? { tokenIndex: Number(item.tokenIndex) } : {}),
    ...(optionalText(item?.name, 120) ? { name: optionalText(item?.name, 120) } : {}),
    ...(safeNftMarketUrl(item?.imageUrl) ? { imageUrl: safeNftMarketUrl(item?.imageUrl) } : {}),
  }));
}

function toBlindboxView(box: NftBlindboxBox): NftBlindboxView {
  const decimals = Number.isFinite(box.currencyDecimals) ? box.currencyDecimals : 8;
  const currency: NftMarketCurrency = {
    key: String(box.currencyKey || (box.currencyKind === 'ft' ? `${box.ftCodeHash}:${box.ftTokenId}` : 'SPACE')),
    symbol: box.currencySymbol || 'SPACE',
    kind: box.currencyKind === 'ft' ? 'ft' : 'space',
    codeHash: String(box.ftCodeHash || '').toLowerCase(),
    tokenId: String(box.ftTokenId || '').toLowerCase(),
    decimals,
  };
  const unitPrice = /^\d+$/.test(String(box.unitPrice || '')) ? BigInt(box.unitPrice) : 0n;
  const now = Date.now();
  const started = !box.startAt || Number(box.startAt) <= now;
  const ended = Number(box.endAt) > 0 && Number(box.endAt) <= now;
  const available = Number(box.availableCount ?? box.remainingCount ?? 0);
  return {
    id: Number(box.id),
    title: String(box.title || `Blind box #${box.id}`),
    ...(optionalText(box.subtitle) ? { subtitle: optionalText(box.subtitle) } : {}),
    ...(optionalText(box.description, 600) ? { description: optionalText(box.description, 600) } : {}),
    ...(safeNftMarketUrl(box.coverUrl) ? { coverUrl: safeNftMarketUrl(box.coverUrl) } : {}),
    ...(safeNftMarketUrl(box.bannerUrl) ? { bannerUrl: safeNftMarketUrl(box.bannerUrl) } : {}),
    collectionName: String(box.collectionName || ''),
    assetStandard: String(box.assetStandard || ''),
    creatorAddress: String(box.creatorAddress || ''),
    ...(optionalText(box.payoutAddress, 80) ? { payoutAddress: optionalText(box.payoutAddress, 80) } : {}),
    ...(optionalText(box.creatorName, 80) ? { creatorName: optionalText(box.creatorName, 80) } : {}),
    currency,
    unitPriceRaw: unitPrice.toString(),
    unitPrice: formatNftMarketAmount(unitPrice, decimals),
    saleFeeBps: Number(box.saleFeeBps ?? 0),
    totalSupply: Number(box.totalSupply ?? 0),
    soldCount: Number(box.soldCount ?? 0),
    availableCount: available,
    maxPerWallet: Number(box.maxPerWallet ?? 0),
    multiDraw: box.allowMultiDraw !== 0 && box.allowMultiDraw !== false && Number(box.allowMultiDraw ?? 0) !== 0,
    salePhase: String(box.salePhase || box.status || ''),
    ...(Number(box.startAt) > 0 ? { startAt: Number(box.startAt) } : {}),
    ...(Number(box.endAt) > 0 ? { endAt: Number(box.endAt) } : {}),
    open: box.status === 'active' && (!box.salePhase || box.salePhase === 'live') && started && !ended && available > 0,
    prices: BLINDBOX_DRAW_COUNTS.map((draws) => {
      const total = unitPrice * BigInt(draws);
      return { draws, totalRaw: total.toString(), total: formatNftMarketAmount(total, decimals) };
    }),
  };
}

function toBlindboxOrderRow(order: NftBlindboxOrder, boxTitle?: string): NftBlindboxOrderRow {
  const decimals = Number.isFinite(order.currencyDecimals) ? order.currencyDecimals : 8;
  return {
    orderId: String(order.orderId || ''),
    boxId: Number(order.boxId ?? 0),
    ...(boxTitle ? { boxTitle } : {}),
    drawCount: Number(order.drawCount ?? 0),
    currencySymbol: order.currencySymbol || 'SPACE',
    total: formatNftMarketAmount(order.totalAmount ?? '0', decimals),
    fee: formatNftMarketAmount(order.feeAmount ?? '0', decimals),
    ...(optionalText(order.payTxid, 80) ? { payTxid: optionalText(order.payTxid, 80) } : {}),
    ...(optionalText(order.deliveryTxid, 80) ? { deliveryTxid: optionalText(order.deliveryTxid, 80) } : {}),
    status: String(order.status || ''),
    ...(optionalText(order.buyerAddress, 80) ? { buyerAddress: optionalText(order.buyerAddress, 80) } : {}),
    wonItems: blindboxWonItems(order.wonItems),
    ...(Number(order.createdAt) > 0 ? { createdAt: Number(order.createdAt) } : {}),
  };
}

/** A vault sign request in the shape the host's input signer reads. */
function toSignerRequest(request: NftBlindboxSignRequest): NftMarketSignRequestItem {
  return {
    txIndex: Number(request.txIndex ?? 0),
    inputIndex: Number(request.inputIndex),
    txHex: String(request.txHex || ''),
    scriptHex: String(request.scriptHex || ''),
    satoshis: Number(request.satoshis ?? 0),
    sigtype: request.sighashType ?? 65,
    address: request.address,
    kind: request.kind,
  };
}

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
    let resolvedCurrency = input.currency?.trim() || undefined;
    if (resolvedCurrency && resolvedCurrency.toUpperCase() !== 'SPACE' && !resolvedCurrency.includes(':')) {
      try {
        const { currencies } = await this.client.getCurrencies();
        resolvedCurrency = pickCurrency(currencies, collection, resolvedCurrency).key;
      } catch {
        // Keep the caller's filter string if currency resolution fails.
      }
    }
    const page = await this.client.getListings({
      genesis: collection.genesis,
      currency: resolvedCurrency,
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

  /**
   * Browse all NFTs / avatars in a collection (listed AND unlisted) by index
   * range or explicit token indices. Fetches item pages concurrently while
   * tolerating sparse/unminted indices.
   */
  async getCollectionItems(input: {
    collection: string;
    startIndex?: number;
    count?: number;
    tokenIndices?: Array<number | string>;
  }): Promise<NftMarketCollectionItemsPage> {
    const collection = await this.resolveCollection(input.collection);
    const totalSupply = Math.max(0, Math.floor(Number(collection.supplyOverride ?? collection.stats?.supply ?? 0)));
    const count = Math.max(1, Math.min(24, Math.floor(Number(input.count ?? 12)) || 12));
    const startIndex = Math.max(0, Math.floor(Number(input.startIndex ?? 0)) || 0);

    let indices: number[];
    if (Array.isArray(input.tokenIndices) && input.tokenIndices.length > 0) {
      const seen = new Set<number>();
      indices = [];
      for (const raw of input.tokenIndices) {
        const n = Number(String(raw).replace(/^#/, '').trim());
        if (Number.isInteger(n) && n >= 0 && !seen.has(n)) {
          seen.add(n);
          indices.push(n);
          if (indices.length >= 24) break;
        }
      }
    } else {
      const endExclusive = totalSupply > 0 ? Math.min(totalSupply, startIndex + count) : startIndex + count;
      indices = [];
      for (let i = startIndex; i < endExclusive; i += 1) {
        indices.push(i);
      }
    }

    const fetched = await mapConcurrent(indices, ITEM_LOOKUPS_AT_ONCE, async (tokenIndex): Promise<NftMarketCollectionItemRow | null> => {
      try {
        const item = await this.client.getItem(collection.genesis, tokenIndex);
        const listingRow = item.listing ? listingToRow(item.listing) : null;
        const imageUrl = safeNftMarketUrl(item.imageUrl || listingRow?.imageUrl);
        return {
          tokenIndex,
          name: item.name || listingRow?.name || `#${tokenIndex}`,
          ...(imageUrl ? { imageUrl } : {}),
          ...(optionalText(item.description, 240) ? { description: optionalText(item.description, 240) } : {}),
          ...(item.owner?.address
            ? { owner: { address: item.owner.address, ...(optionalText(item.owner.name, 80) ? { name: optionalText(item.owner.name, 80) } : {}) } }
            : {}),
          listed: listingRow != null,
          listing: listingRow
            ? {
                outpoint: listingRow.outpoint,
                kind: listingRow.kind,
                currencySymbol: listingRow.currency.symbol,
                price: listingRow.price,
                buyerFee: listingRow.buyerFee,
                total: listingRow.total,
              }
            : null,
        };
      } catch {
        return null;
      }
    });

    const items = fetched.filter((row): row is NftMarketCollectionItemRow => row !== null);
    const nextStartIndex = !input.tokenIndices?.length
      && ((totalSupply > 0 && startIndex + count < totalSupply) || (totalSupply === 0 && items.length > 0))
      ? startIndex + count
      : undefined;

    return {
      collection,
      items,
      startIndex,
      count,
      totalSupply,
      ...(nextStartIndex != null ? { nextStartIndex } : {}),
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
    const ownedToDecorate = view.owned.slice(0, MAX_WALLET_DECORATE_ROWS);
    const ownedOverflow = view.owned.slice(MAX_WALLET_DECORATE_ROWS);
    const listingsToDecorate = view.listings.slice(0, MAX_WALLET_DECORATE_ROWS);
    const listingsOverflow = view.listings.slice(MAX_WALLET_DECORATE_ROWS);
    const [decoratedOwned, decoratedListings] = await Promise.all([
      mapConcurrent(ownedToDecorate, ITEM_LOOKUPS_AT_ONCE, async (item) => {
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
      mapConcurrent(listingsToDecorate, ITEM_LOOKUPS_AT_ONCE, async (listing) => {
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
    const owned: NftMarketWalletOwnedRow[] = [
      ...decoratedOwned,
      ...ownedOverflow.map((item) => {
        const genesis = String(item.genesis || '').toLowerCase();
        const tokenIndex = Number(item.tokenIndex);
        return {
          ...item,
          genesis,
          tokenIndex,
          collectionName: collectionName(genesis),
          name: item.name || `#${tokenIndex}`,
          ...(item.imageUrl ? { imageUrl: item.imageUrl } : {}),
        };
      }),
    ];
    const listings: NftMarketWalletListingRow[] = [
      ...decoratedListings,
      ...listingsOverflow.map((listing) => {
        const genesis = String(listing.genesis || '').toLowerCase();
        const tokenIndex = Number(listing.tokenIndex);
        const outpoint = String(listing.outpoint || '').toLowerCase();
        const currency = listing.currencyKey ? currencyForKey(listing.currencyKey, currencies) : SPACE_CURRENCY;
        const priceRaw = String(listing.price ?? '0');
        return {
          outpoint,
          genesis,
          collectionName: collectionName(genesis),
          tokenIndex,
          kind: listing.kind,
          name: `#${tokenIndex}`,
          currency,
          priceRaw,
          price: formatNftMarketAmount(priceRaw, currency.decimals),
        };
      }),
    ];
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
      ...(input.metabotId != null && !input.address?.trim() ? { metabotId: input.metabotId } : {}),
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
      maxRounds: 2,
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
        ...(carried.listingNftID ? { knownListingNftID: carried.listingNftID } : {}),
        ...(carried.listingNftGenesis ? { knownListingNftGenesis: carried.listingNftGenesis } : {}),
        seenPhases: carried.seenPhases,
        priorMinerFeeSats: carried.cumulativeMinerFeeSats,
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
    /** Optional approval-time pins to defeat relist / currency-swap TOCTOU races. */
    expectedOutpoint?: string;
    expectedCurrencyKey?: string;
    expectedKind?: NftMarketListingKind;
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
    const actualOutpoint = `${listing.txId.toLowerCase()}:${listing.outputIndex}`;
    const actualCurrencyKey = listing.kind === 'space'
      ? 'SPACE'
      : `${hexOf(listing.tokenCodeHash!)}:${hexOf(listing.tokenID!)}`;
    if (input.expectedOutpoint && actualOutpoint !== input.expectedOutpoint.trim().toLowerCase()) {
      throw new Error(
        `The listing changed since approval (expected outpoint ${input.expectedOutpoint}, found ${actualOutpoint}); refusing to buy.`,
      );
    }
    if (input.expectedKind && listing.kind !== input.expectedKind) {
      throw new Error(
        `The listing currency kind changed since approval (expected ${input.expectedKind}, found ${listing.kind}); refusing to buy.`,
      );
    }
    if (input.expectedCurrencyKey && actualCurrencyKey.toLowerCase() !== input.expectedCurrencyKey.trim().toLowerCase()) {
      throw new Error(
        `The listing currency changed since approval (expected ${input.expectedCurrencyKey}, found ${actualCurrencyKey}); refusing to buy.`,
      );
    }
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
      maxRounds: listing.kind === 'ft' ? 3 : 2,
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
        ...(carried.escrowNftOutpoint ? { knownEscrowNftOutpoint: carried.escrowNftOutpoint } : {}),
        ...(carried.escrowExpectedHashOutputs ? { knownEscrowExpectedHashOutputs: carried.escrowExpectedHashOutputs } : {}),
        seenPhases: carried.seenPhases,
        priorMinerFeeSats: carried.cumulativeMinerFeeSats,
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
      maxRounds: 2,
      prepare: () => this.client.prepareCancel({ sellerAddress: mvcAddress, listing: { txid: outpoint.txid, vout: outpoint.vout } }),
      expectation: (carried) => ({
        action: 'cancel',
        walletAddress: mvcAddress,
        maxMinerFeeSats: this.maxMinerFeeSats,
        listing,
        listingOutpoint: { txid: outpoint.txid, vout: outpoint.vout },
        seenPhases: carried.seenPhases,
        priorMinerFeeSats: carried.cumulativeMinerFeeSats,
      }),
    });

    return {
      action: 'cancel',
      address: mvcAddress,
      ...(botName ? { botName } : {}),
      ...(listing.nftGenesis?.length ? { collectionGenesis: hexOf(listing.nftGenesis) } : {}),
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

  /**
   * Reprice an active listing: cancels the old listing on chain, then immediately
   * re-lists the returned NFT at the new ask/currency. If cancel succeeds and the
   * follow-up list fails, surfaces the cancel txid clearly so the owner knows the
   * NFT is safely back in their wallet.
   */
  async repriceListing(input: {
    metabotId: number;
    outpoint: string;
    collection?: string;
    price: string;
    currency?: string;
  }): Promise<MvcNftMarketTradeReceipt> {
    let collectionQuery = input.collection?.trim() || '';
    const normalizedOutpoint = String(input.outpoint || '').trim().toLowerCase();
    // Pin the canonical collection genesis from the active listing BEFORE cancelling
    // so wallets holding the same tokenIndex across multiple collections never re-list
    // the wrong NFT.
    if (!collectionQuery && normalizedOutpoint) {
      try {
        const walletBefore = await this.getMyWallet({ metabotId: input.metabotId });
        const activeListing = walletBefore.listings.find(
          (row) => row.outpoint.toLowerCase() === normalizedOutpoint,
        );
        if (activeListing?.genesis) {
          collectionQuery = activeListing.genesis;
        }
      } catch {
        // Fall through to post-cancel disambiguation below.
      }
    }
    const cancelReceipt = await this.cancelListing({ metabotId: input.metabotId, outpoint: input.outpoint });
    const oldAsk = `${cancelReceipt.price ?? '?'} ${cancelReceipt.currency?.symbol || 'SPACE'}`;
    if (!collectionQuery) {
      const wallet = await this.getMyWallet({ metabotId: input.metabotId });
      const byIndex = wallet.owned.filter((row) => row.tokenIndex === cancelReceipt.tokenIndex);
      const exactGenesis = cancelReceipt.collectionGenesis?.toLowerCase();
      const matched = exactGenesis
        ? byIndex.find((row) => row.genesis.toLowerCase() === exactGenesis)
        : undefined;
      if (matched) {
        collectionQuery = matched.genesis;
      } else if (byIndex.length === 1) {
        collectionQuery = byIndex[0].genesis;
      } else if (byIndex.length > 1) {
        throw new MvcNftMarketTradeFailure(
          `Old listing (${oldAsk}) was cancelled and the NFT returned to wallet (txids=${cancelReceipt.txids.join(', ')}), `
          + `but multiple collections in this wallet hold #${cancelReceipt.tokenIndex} (${byIndex.map((r) => r.collectionName || r.genesis).join(', ')}). `
          + `Call nft_market_list with the exact collection name and #${cancelReceipt.tokenIndex}.`,
          { partialReprice: true, cancelledOutpoint: cancelReceipt.listingOutpoint },
          cancelReceipt.txids,
        );
      }
    }
    if (!collectionQuery) {
      throw new MvcNftMarketTradeFailure(
        `Old listing (${oldAsk}) was cancelled and the NFT returned to wallet (txids=${cancelReceipt.txids.join(', ')}), but the collection genesis could not be resolved to re-list automatically. Call nft_market_list with the collection name and #${cancelReceipt.tokenIndex}.`,
        { partialReprice: true, cancelledOutpoint: cancelReceipt.listingOutpoint },
        cancelReceipt.txids,
      );
    }
    try {
      const listReceipt = await this.listNft({
        metabotId: input.metabotId,
        collection: collectionQuery,
        tokenIndex: cancelReceipt.tokenIndex!,
        currency: input.currency ?? cancelReceipt.currency?.symbol ?? 'SPACE',
        price: input.price,
      });
      const repriceNote = `Repriced from ${oldAsk} to ${listReceipt.price} ${listReceipt.currency?.symbol || 'SPACE'}.`;
      return {
        ...listReceipt,
        txids: [...cancelReceipt.txids, ...listReceipt.txids],
        note: [repriceNote, listReceipt.note].filter(Boolean).join(' '),
      };
    } catch (err) {
      throw new MvcNftMarketTradeFailure(
        `Old listing (${oldAsk}) was cancelled (txids=${cancelReceipt.txids.join(', ')}) and the NFT is back in your wallet, but re-listing at ${input.price} failed: ${formatNftMarketError(err)}. You can retry nft_market_list directly.`,
        { partialReprice: true, cancelledOutpoint: cancelReceipt.listingOutpoint },
        cancelReceipt.txids,
      );
    }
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
      maxRounds: 2,
      prepare: () => this.client.prepareRefund({
        buyerAddress: mvcAddress,
        deposit: { contractTxid, contractVout, tokenTxid, tokenVout },
      }),
      expectation: (carried) => ({
        action: 'refund',
        walletAddress: mvcAddress,
        maxMinerFeeSats: this.maxMinerFeeSats,
        deposit: { contractTxid, contractVout, tokenTxid, tokenVout, currency: { codeHash, tokenId }, amount },
        seenPhases: carried.seenPhases,
        priorMinerFeeSats: carried.cumulativeMinerFeeSats,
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

  // ---------- blind boxes ----------

  /** Blind boxes open for draws; `featured` narrows to the ones the market promotes. */
  async getBlindboxes(input: { featured?: boolean; page?: number; size?: number } = {}): Promise<{
    boxes: NftBlindboxView[];
    total: number;
  }> {
    const { boxes, total } = await this.client.getBlindboxList({
      featured: input.featured,
      page: input.page ?? 1,
      size: Math.min(input.size ?? 20, 50),
    });
    return { boxes: boxes.map(toBlindboxView), total };
  }

  async getBlindbox(boxId: number | string): Promise<{ box: NftBlindboxView; activity: NftBlindboxOrderRow[] }> {
    const [raw, activity] = await Promise.all([this.client.getBlindboxDetail(boxId), this.client.getBlindboxActivity(boxId, 10)]);
    const box = toBlindboxView(raw);
    return { box, activity: activity.map((order) => toBlindboxOrderRow(order, box.title)) };
  }

  async getMyBlindboxOrders(input: { metabotId?: number; address?: string } = {}): Promise<{
    address: string;
    botName?: string;
    orders: NftBlindboxOrderRow[];
    total: number;
  }> {
    const identity = input.metabotId != null ? this.resolveBotIdentity(input.metabotId) : null;
    const address = input.address?.trim() || identity?.mvcAddress || '';
    if (!address) throw new Error('An MVC address or an active MetaBot wallet is required.');
    const { orders, total } = await this.client.getMyBlindboxOrders({ address, page: 1, size: 20 });
    return {
      address,
      ...(identity?.botName ? { botName: identity.botName } : {}),
      orders: orders.map((order) => toBlindboxOrderRow(order)),
      total,
    };
  }

  /**
   * Draw from a blind box. The buyer only signs the payment; the market
   * delivers the NFTs once it is on chain. The payment is audited against the
   * box page and the market's fee address before each round is signed.
   */
  async drawBlindbox(input: {
    metabotId: number;
    boxId: number | string;
    drawCount: number;
    /** Optional ceiling (human units of the box currency) the owner approved. */
    maxTotal?: string;
    /** Optional approval-time pins to defeat currency / payout / fee-rate TOCTOU swaps. */
    expectedCurrencyKey?: string;
    expectedPayoutAddress?: string;
    expectedSaleFeeBps?: number;
  }): Promise<MvcBlindboxDrawReceipt> {
    const { mvcAddress, botName } = this.resolveBotIdentity(input.metabotId);
    const drawCount = Number(input.drawCount);
    if (!BLINDBOX_DRAW_COUNTS.includes(drawCount as 1 | 5 | 10)) {
      throw new Error('A blind box draw takes 1, 5, or 10 draws at a time.');
    }
    const [raw, config] = await Promise.all([this.client.getBlindboxDetail(input.boxId), this.client.getBlindboxConfig()]);
    const box = toBlindboxView(raw);
    const { currency } = box;
    const payoutAddress = String(raw.payoutAddress || '').trim();
    if (input.expectedCurrencyKey && currency.key.toLowerCase() !== input.expectedCurrencyKey.trim().toLowerCase()) {
      throw new Error(
        `The blind box currency changed since approval (expected ${input.expectedCurrencyKey}, found ${currency.key}); refusing to draw.`,
      );
    }
    if (input.expectedPayoutAddress && payoutAddress !== input.expectedPayoutAddress.trim()) {
      throw new Error('The blind box payout address changed since approval; refusing to draw.');
    }
    if (input.expectedSaleFeeBps !== undefined && box.saleFeeBps !== input.expectedSaleFeeBps) {
      throw new Error('The blind box platform fee rate changed since approval; refusing to draw.');
    }
    if (!box.open) {
      throw new Error(
        `"${box.title}" is not open for draws right now (${box.availableCount > 0 ? box.salePhase || 'closed' : 'sold out'}).`,
      );
    }
    if (drawCount > 1 && !box.multiDraw) throw new Error(`"${box.title}" sells one draw at a time.`);
    if (box.maxPerWallet > 0 && drawCount > box.maxPerWallet) {
      throw new Error(`"${box.title}" allows at most ${box.maxPerWallet} draws per wallet.`);
    }
    if (box.availableCount < drawCount) throw new Error(`"${box.title}" has only ${box.availableCount} draws left.`);
    const price = box.prices.find((entry) => entry.draws === drawCount);
    if (!price || BigInt(price.totalRaw) <= 0n) throw new Error(`"${box.title}" does not publish a price.`);
    if (input.maxTotal != null && String(input.maxTotal).trim() !== '') {
      const ceiling = parseNftMarketPriceToRaw(input.maxTotal, currency.decimals);
      if (BigInt(price.totalRaw) > ceiling) {
        throw new Error(
          `Drawing ${drawCount} from "${box.title}" costs ${price.total} ${currency.symbol}, above the approved ${formatNftMarketAmount(ceiling, currency.decimals)} ${currency.symbol}.`,
        );
      }
    }

    let step: NftBlindboxDrawDraft;
    try {
      step = await this.client.prepareBlindboxDraw({ boxId: box.id, buyerAddress: mvcAddress, drawCount });
    } catch (err) {
      throw new Error(formatNftMarketError(err));
    }
    const orderId = String(step.orderId || '');
    if (!orderId || !step.draftId) throw new Error('The market returned a draw draft without an order id.');
    const release = (): void => {
      void this.client.cancelBlindboxDraw({ orderId, buyerAddress: mvcAddress }).catch(() => undefined);
    };
    const totalAmount = /^\d+$/.test(String(step.totalAmount || '')) ? BigInt(step.totalAmount) : -1n;
    const feeAmount = /^\d+$/.test(String(step.feeAmount || '')) ? BigInt(step.feeAmount) : -1n;
    const creatorAmount = /^\d+$/.test(String(step.creatorAmount || '')) ? BigInt(step.creatorAmount) : -1n;
    // The draft must ask for exactly what the box page advertises: price,
    // the box's own fee rate, and a payment that goes to the box's payout address.
    const expectedFee = (BigInt(price.totalRaw) * BigInt(box.saleFeeBps)) / 10_000n;
    const inconsistent = Number(step.drawCount) !== drawCount
      || totalAmount !== BigInt(price.totalRaw)
      || feeAmount !== expectedFee
      || creatorAmount + feeAmount !== BigInt(price.totalRaw)
      || (feeAmount > 0n && !config.platformFeeAddress)
      || !payoutAddress;
    if (inconsistent) {
      release();
      throw new Error(
        `The market asked for a payment that does not match the "${box.title}" page (${totalAmount >= 0n ? formatNftMarketAmount(totalAmount, currency.decimals) : String(step.totalAmount || '?')} ${currency.symbol}); nothing was signed.`,
      );
    }
    const expectation: BlindboxDrawAuditExpectation = {
      walletAddress: mvcAddress,
      maxMinerFeeSats: this.maxMinerFeeSats,
      currencyKind: currency.kind,
      ...(currency.kind === 'ft' ? { token: { codeHash: currency.codeHash, tokenId: currency.tokenId } } : {}),
      creatorAddress: payoutAddress,
      creatorAmount,
      feeAddress: feeAmount > 0n ? String(config.platformFeeAddress) : null,
      feeAmount,
    };
    const maxRounds = currency.kind === 'space' ? 1 : 2;
    let carried: { knownCheckOutpoint?: { txid: string; vout: number } } = {};
    let signedAny = false;
    let result: NftBlindboxDrawResult | null = null;
    for (let round = 0; round < maxRounds; round += 1) {
      if (round > 0 && result?.status !== 'awaiting_signature') break;
      const signRequests = (result ?? step).signRequests;
      if (!signRequests?.length) break;
      const expectedPhase: 'pay' | 'prep' | 'transfer' = currency.kind === 'space'
        ? 'pay'
        : (round === 0 ? 'prep' : 'transfer');
      let report: BlindboxDrawAuditReport;
      try {
        report = auditBlindboxDrawSignRequests(signRequests, { ...expectation, ...carried, expectedPhase });
      } catch (err) {
        // Nothing has been signed: give the reserved draws back.
        if (!signedAny) release();
        throw err;
      }
      const signed = await this.signInputs(this.store, {
        metabotId: input.metabotId,
        signRequests: signRequests.map(toSignerRequest),
        address: mvcAddress,
      });
      signedAny = true;
      if (report.checkOutpoint) {
        // MVC txids commit to scriptSigs, so derive the real signed prep txid
        // after signing when real DER signatures were produced.
        const signedPrepTxid = computeSignedP2pkhTxid(signRequests[0].txHex, signed.signatures);
        carried = {
          knownCheckOutpoint: {
            txid: signedPrepTxid ?? report.checkOutpoint.txid,
            vout: report.checkOutpoint.vout,
          },
        };
      }
      try {
        result = await this.client.finalizeBlindboxDraw({
          orderId,
          buyerAddress: mvcAddress,
          draftId: step.draftId,
          signatures: signed.signatures.map((signature) => ({
            txIndex: Number(signature.txIndex ?? 0),
            inputIndex: Number(signature.inputIndex),
            sigHex: String(signature.sig || ''),
            pubKeyHex: String(signature.publicKey || ''),
          })),
        });
      } catch (err) {
        throw new MvcNftMarketTradeFailure(
          `${formatNftMarketError(err)} (draw order ${orderId}: check nft_blindbox_orders before retrying)`,
          { orderId, boxId: box.id },
          [],
        );
      }
    }

    if (!result) {
      throw new MvcNftMarketTradeFailure(
        `The market returned a blind box draw with nothing to sign (draw order ${orderId}).`,
        { orderId, boxId: box.id },
        [],
      );
    }
    const payTxid = String(result.payTxid || '');
    const deliveryTxid = String(result.deliveryTxid || '');
    if (result.status === 'awaiting_signature') {
      throw new MvcNftMarketTradeFailure(
        `The blind box draw needed more than ${maxRounds} signing round${maxRounds === 1 ? '' : 's'} (draw order ${orderId}${payTxid ? `, payment ${payTxid} is on chain` : ''}).`,
        { orderId, boxId: box.id, payTxid },
        payTxid ? [payTxid] : [],
      );
    }
    const notes = [
      result.status === 'delivery_pending'
        ? 'Payment is on chain; the market is delivering the NFTs — check nft_blindbox_orders in a minute.'
        : '',
      optionalText(result.errorMsg, 200) || '',
    ].filter(Boolean).join(' ');
    return {
      action: 'draw',
      address: mvcAddress,
      ...(botName ? { botName } : {}),
      boxId: box.id,
      boxTitle: box.title,
      ...(box.coverUrl ? { coverUrl: box.coverUrl } : {}),
      drawCount,
      currency,
      unitPriceRaw: box.unitPriceRaw,
      totalRaw: price.totalRaw,
      feeRaw: feeAmount.toString(),
      unitPrice: box.unitPrice,
      total: price.total,
      fee: formatNftMarketAmount(feeAmount, currency.decimals),
      status: String(result.status || ''),
      orderId,
      ...(payTxid ? { payTxid } : {}),
      ...(deliveryTxid ? { deliveryTxid } : {}),
      wonItems: blindboxWonItems(result.wonItems),
      txids: [payTxid, deliveryTxid].filter(Boolean),
      ...(notes ? { note: notes } : {}),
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
    const chainCurrencyKey = listing.kind === 'space'
      ? 'SPACE'
      : `${hexOf(listing.tokenCodeHash!)}:${hexOf(listing.tokenID!)}`;
    const apiCurrencyKey = String(apiListing.currency?.key || (apiListing.kind === 'space' ? 'SPACE' : '')).trim();
    if (listing.kind !== apiListing.kind
      || (apiCurrencyKey && chainCurrencyKey.toLowerCase() !== apiCurrencyKey.toLowerCase())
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
    maxRounds?: number;
    prepare: () => Promise<NftMarketDraftResult>;
    expectation: (carried: {
      listingContractHash?: string;
      listingNftID?: string;
      listingNftGenesis?: string;
      escrowHash?: string;
      escrowNftOutpoint?: string;
      escrowExpectedHashOutputs?: string;
      seenPhases: ReadonlySet<NftMarketDraftPhase>;
      cumulativeMinerFeeSats: bigint;
    }) => NftDraftAuditExpectation;
  }): Promise<DraftOutcome> {
    let draft: NftMarketDraftResult;
    try {
      draft = await params.prepare();
    } catch (err) {
      throw new Error(formatNftMarketError(err));
    }
    const maxRounds = params.maxRounds ?? MAX_SIGNING_ROUNDS;
    const carried: {
      listingContractHash?: string;
      listingNftID?: string;
      listingNftGenesis?: string;
      escrowHash?: string;
      escrowNftOutpoint?: string;
      escrowExpectedHashOutputs?: string;
      seenPhases: Set<NftMarketDraftPhase>;
      cumulativeMinerFeeSats: bigint;
    } = {
      seenPhases: new Set(),
      cumulativeMinerFeeSats: 0n,
    };
    for (let round = 0; round <= maxRounds; round += 1) {
      if (draft.status === 'completed') return complete(draft);
      if (draft.status === 'failed') {
        throw new MvcNftMarketTradeFailure(
          `${draft.error || 'The NFT market trade failed.'}${describeFailure(draft)}`,
          draft.result,
          draft.txids ?? [],
        );
      }
      if (round === maxRounds) {
        throw new Error(`The NFT market trade exceeded ${maxRounds} signing rounds.`);
      }
      const signRequests = Array.isArray(draft.signRequests) ? draft.signRequests : [];
      if (!draft.draftId || signRequests.length === 0) {
        throw new Error(`The NFT market returned a ${draft.status} draft with nothing to sign.`);
      }
      // The audit runs BEFORE any input is signed: a rejected draft never
      // produces a signature.
      const report = auditNftMarketSignRequests(signRequests, params.expectation({
        ...carried,
        seenPhases: new Set(carried.seenPhases),
      }));
      if (report.listingContractHash) carried.listingContractHash = report.listingContractHash;
      if (report.listingNftID) carried.listingNftID = report.listingNftID;
      if (report.listingNftGenesis) carried.listingNftGenesis = report.listingNftGenesis;
      if (report.escrowHash) carried.escrowHash = report.escrowHash;
      if (report.escrowNftOutpoint) carried.escrowNftOutpoint = report.escrowNftOutpoint;
      if (report.escrowExpectedHashOutputs) carried.escrowExpectedHashOutputs = report.escrowExpectedHashOutputs;
      for (const phase of report.phases) carried.seenPhases.add(phase);
      carried.cumulativeMinerFeeSats += report.minerFeeSats;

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
    throw new Error(`The NFT market trade exceeded ${maxRounds} signing rounds.`);
  }
}
