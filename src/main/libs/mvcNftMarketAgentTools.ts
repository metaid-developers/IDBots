/**
 * Host agent tools for the metaid.market NFT market (metaid.market/nft — MVC
 * NFT v3 listings).
 *
 * 5 read tools (collections on the market home page, a collection's live
 * listings, one NFT with its listing and trade history, recent market
 * activity, a wallet's own NFTs / listings / refundable FT deposits) and 4
 * owner-confirmed write tools (list an owned NFT, buy a listed NFT, cancel
 * own listing, reclaim a stranded FT buy deposit).
 *
 * Every tool but the trades appends a validated protocol card fence
 * (`nft-market-collections-card`, `nft-market-listings-card`,
 * `nft-market-item-card`, `nft-market-activity-card`,
 * `nft-market-wallet-card`, `nft-market-receipt-card`) captured by
 * `nftCardTurnBackstop` so rich cards always reach chat cleanly.
 *
 * The transactions themselves are built by the market, audited and signed by
 * the host (see mvcNftMarketService); these tools only gate them on the
 * owner's approval of concrete numbers.
 */

import { z } from 'zod';
import { formatNftMarketAmount, type NftMarketDeposit, type NftMarketListingSort } from '../services/mvcNftMarketClient';
import type {
  MvcBlindboxDrawReceipt,
  MvcNftMarketService,
  MvcNftMarketTradeReceipt,
  NftMarketActivityRow,
  NftMarketCollectionItemsPage,
  NftMarketCollectionView,
  NftMarketListingQuote,
  NftMarketMyWalletResult,
  NftBlindboxOrderRow,
  NftBlindboxView,
} from '../services/mvcNftMarketService';
import { formatNftMarketError, parseNftMarketPriceToRaw } from '../services/mvcNftMarketService';
import {
  formatNftMarketActivityCardFence,
  formatNftBlindboxDetailCardFence,
  formatNftBlindboxListCardFence,
  formatNftBlindboxOrdersCardFence,
  formatNftMarketCollectionItemsCardFence,
  formatNftMarketCollectionsCardFence,
  formatNftMarketItemCardFence,
  formatNftMarketListingsCardFence,
  formatNftMarketReceiptCardFence,
  formatNftMarketWalletCardFence,
  type NftMarketActivityCardData,
  type NftBlindboxDetailCardData,
  type NftBlindboxListCardData,
  type NftBlindboxOrdersCardData,
  type NftMarketCollectionItemsCardData,
  type NftMarketCollectionsCardData,
  type NftMarketItemCardData,
  type NftMarketListingsCardData,
  type NftMarketReceiptCardData,
  type NftMarketWalletCardData,
} from '../../renderer/components/chat/nftMarketCardSyntax';

type SdkToolFactory = (
  name: string,
  description: string,
  schema: Record<string, unknown>,
  handler: (args: any) => Promise<unknown>,
) => unknown;

type ListingsPage = Awaited<ReturnType<MvcNftMarketService['getListings']>>;
type ItemView = Awaited<ReturnType<MvcNftMarketService['getItem']>>;

export interface NftMarketAssetActionConfirmationInfo {
  toolName:
    | 'nft_market_list'
    | 'nft_market_buy'
    | 'nft_market_cancel'
    | 'nft_market_reprice'
    | 'nft_market_refund'
    | 'nft_blindbox_draw';
  summaryZh: string;
  summaryEn: string;
  details: Record<string, unknown>;
}

export interface MvcNftMarketToolsControl {
  getHome(): Promise<{ collections: NftMarketCollectionView[]; fetchedAt: number }>;
  getListings(input: {
    collection: string;
    currency?: string;
    sort?: NftMarketListingSort;
    q?: string;
    cursor?: number | string;
    size?: number;
  }): Promise<ListingsPage>;
  getCollectionItems?(input: {
    collection: string;
    startIndex?: number;
    count?: number;
    tokenIndices?: Array<number | string>;
  }): Promise<NftMarketCollectionItemsPage>;
  getItem(collection: string, tokenIndex: number | string): Promise<ItemView>;
  getActivity(input: { collection?: string; size?: number }): Promise<NftMarketActivityRow[]>;
  getMyWallet(input?: { metabotId?: number; address?: string; collection?: string }): Promise<NftMarketMyWalletResult>;
  quoteListing(input: { collection: string; currency?: string; price: string | number }): Promise<NftMarketListingQuote>;
  listNft(input: {
    metabotId: number;
    collection: string;
    tokenIndex: number | string;
    currency?: string;
    price: string;
  }): Promise<MvcNftMarketTradeReceipt>;
  buyNft(input: {
    metabotId: number;
    collection: string;
    tokenIndex: number | string;
    maxTotal?: string;
    expectedOutpoint?: string;
    expectedCurrencyKey?: string;
    expectedKind?: 'space' | 'ft';
  }): Promise<MvcNftMarketTradeReceipt>;
  cancelListing(input: { metabotId: number; outpoint: string }): Promise<MvcNftMarketTradeReceipt>;
  repriceListing?(input: {
    metabotId: number;
    outpoint: string;
    collection?: string;
    price: string;
    currency?: string;
  }): Promise<MvcNftMarketTradeReceipt>;
  refundDeposit(input: { metabotId: number; deposit: NftMarketDeposit }): Promise<MvcNftMarketTradeReceipt>;
  getBlindboxes(input?: { featured?: boolean; page?: number; size?: number }): Promise<{ boxes: NftBlindboxView[]; total: number }>;
  getBlindbox(boxId: number | string): Promise<{ box: NftBlindboxView; activity: NftBlindboxOrderRow[] }>;
  getMyBlindboxOrders(input?: { metabotId?: number; address?: string }): Promise<{
    address: string;
    botName?: string;
    orders: NftBlindboxOrderRow[];
    total: number;
  }>;
  drawBlindbox(input: {
    metabotId: number;
    boxId: number | string;
    drawCount: number;
    maxTotal?: string;
    expectedCurrencyKey?: string;
    expectedPayoutAddress?: string;
    expectedSaleFeeBps?: number;
  }): Promise<MvcBlindboxDrawReceipt>;
}

const MAX_LISTING_ROWS = 60;
const MAX_ACTIVITY_ROWS = 40;

function textResult(text: string, isError = false) {
  return { content: [{ type: 'text' as const, text }], ...(isError ? { isError: true } : {}) };
}

function cardResult(text: string, fence: string) {
  return {
    content: [
      { type: 'text' as const, text },
      { type: 'text' as const, text: fence },
    ],
  };
}

function fail(tool: string, err: unknown) {
  return textResult(`${tool} failed: ${formatNftMarketError(err)}`, true);
}

/** `"#802"`, `802`, `"802"` -> 802; anything else -> null. */
export function parseNftMarketTokenIndex(value: unknown): number | null {
  const text = String(value ?? '').trim().replace(/^#/, '');
  if (!/^\d+$/.test(text)) return null;
  const parsed = Number(text);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function formatTime(ms?: number): string {
  if (!ms || !Number.isFinite(ms)) return '';
  return new Date(ms).toISOString().replace('T', ' ').slice(0, 16);
}

function currencyStat(rows: NftMarketCollectionView['floors']): Array<{ key: string; symbol: string; amount: string }> {
  return rows.map((row) => ({ key: row.currency.key, symbol: row.currency.symbol, amount: row.amount }));
}

/** "Collection #12 Name" — the name is dropped when it is only a restatement of the index. */
function listingHead(row: { collectionName: string; tokenIndex: number; name?: string; nftName?: string }): string {
  const name = row.name || row.nftName || '';
  return `${row.collectionName} #${row.tokenIndex}${name && name !== `#${row.tokenIndex}` ? ` ${name}` : ''}`;
}

export function buildNftMarketCollectionsCardData(
  collections: NftMarketCollectionView[],
  fetchedAt: number,
): NftMarketCollectionsCardData {
  const rows = collections.slice(0, 30).map((collection) => ({
    genesis: collection.genesis,
    name: collection.name,
    codeHash: collection.codeHash,
    ...(collection.avatarUrl ? { avatarUrl: collection.avatarUrl } : {}),
    ...(collection.description ? { description: collection.description.slice(0, 300) } : {}),
    listedCount: collection.listedCount,
    supply: collection.supply,
    sales24h: collection.sales24h,
    floors: currencyStat(collection.floors),
    volume24h: currencyStat(collection.volume24h),
    allowedCurrencies: collection.allowedCurrencies,
  }));
  return { collections: rows, totalCollections: collections.length, fetchedAt };
}

export function buildNftMarketListingsCardData(
  page: ListingsPage,
  filter: { currency?: string; sort?: string; q?: string } = {},
): NftMarketListingsCardData {
  const listings = page.listings.slice(0, MAX_LISTING_ROWS).map((row) => ({
    outpoint: row.outpoint,
    txid: row.txid,
    vout: row.vout,
    tokenIndex: row.tokenIndex,
    kind: row.kind,
    seller: row.seller,
    name: row.name,
    ...(row.imageUrl ? { imageUrl: row.imageUrl } : {}),
    currencySymbol: row.currency.symbol,
    price: row.price,
    buyerFee: row.buyerFee,
    total: row.total,
    confirmed: row.confirmed,
    locked: row.locked,
    ...(row.listedAt ? { listedAt: row.listedAt } : {}),
  }));
  return {
    collection: {
      genesis: page.collection.genesis,
      name: page.collection.name,
      codeHash: page.collection.codeHash,
      ...(page.collection.avatarUrl ? { avatarUrl: page.collection.avatarUrl } : {}),
    },
    ...(filter.currency ? { currencyFilter: filter.currency } : {}),
    ...(filter.sort ? { sort: filter.sort } : {}),
    ...(filter.q ? { query: filter.q } : {}),
    listings,
    total: page.total,
    ...(page.nextCursor ? { nextCursor: String(page.nextCursor) } : {}),
  };
}

export function buildNftMarketCollectionItemsCardData(
  page: NftMarketCollectionItemsPage,
): NftMarketCollectionItemsCardData {
  return {
    collection: {
      genesis: page.collection.genesis,
      name: page.collection.name,
      codeHash: page.collection.codeHash,
      ...(page.collection.avatarUrl ? { avatarUrl: page.collection.avatarUrl } : {}),
    },
    items: page.items.map((item) => ({
      tokenIndex: item.tokenIndex,
      name: item.name,
      ...(item.imageUrl ? { imageUrl: item.imageUrl } : {}),
      ...(item.description ? { description: item.description } : {}),
      ...(item.owner ? { owner: item.owner } : {}),
      listed: item.listed,
      listing: item.listing,
    })),
    startIndex: page.startIndex,
    count: page.count,
    totalSupply: page.totalSupply,
    ...(page.nextStartIndex != null ? { nextStartIndex: page.nextStartIndex } : {}),
  };
}

function buildNftMarketItemCardData(view: ItemView): NftMarketItemCardData {
  const { item, listing } = view;
  const imageUrl = item.imageUrl || listing?.imageUrl;
  return {
    collection: {
      genesis: view.collection.genesis,
      name: view.collection.name,
      codeHash: view.collection.codeHash,
      ...(view.collection.avatarUrl ? { avatarUrl: view.collection.avatarUrl } : {}),
    },
    tokenIndex: listing?.tokenIndex ?? Number(item.tokenIndex ?? 0),
    name: item.name || listing?.name || `#${listing?.tokenIndex ?? item.tokenIndex ?? ''}`,
    ...(imageUrl ? { imageUrl } : {}),
    ...(item.description ? { description: item.description.slice(0, 400) } : {}),
    ...(item.owner?.address
      ? { owner: { address: item.owner.address, ...(item.owner.name ? { name: item.owner.name } : {}) } }
      : {}),
    listing: listing
      ? {
          outpoint: listing.outpoint,
          seller: listing.seller,
          kind: listing.kind,
          currencySymbol: listing.currency.symbol,
          price: listing.price,
          buyerFee: listing.buyerFee,
          total: listing.total,
          confirmed: listing.confirmed,
          locked: listing.locked,
          ...(listing.listedAt ? { listedAt: listing.listedAt } : {}),
        }
      : null,
    trades: view.trades.slice(0, 20).map((trade) => ({
      kind: trade.kind,
      price: trade.price,
      fee: trade.fee,
      currencySymbol: trade.currencySymbol,
      seller: trade.seller,
      ...(trade.buyer ? { buyer: trade.buyer } : {}),
      ...(trade.txid ? { txid: trade.txid } : {}),
      ...(trade.createdAt ? { createdAt: trade.createdAt } : {}),
    })),
  };
}

function buildNftMarketActivityCardData(rows: NftMarketActivityRow[]): NftMarketActivityCardData {
  return {
    activity: rows.slice(0, MAX_ACTIVITY_ROWS).map((row) => ({
      kind: row.kind,
      collectionGenesis: row.collectionGenesis,
      collectionName: row.collectionName || row.collectionGenesis.slice(0, 12),
      tokenIndex: row.tokenIndex,
      nftName: row.nftName || `#${row.tokenIndex}`,
      ...(row.imageUrl ? { imageUrl: row.imageUrl } : {}),
      currencySymbol: row.currencySymbol,
      price: row.price,
      fee: row.fee,
      seller: row.seller,
      ...(row.buyer ? { buyer: row.buyer } : {}),
      ...(row.txid ? { txid: row.txid } : {}),
      ...(row.createdAt ? { createdAt: row.createdAt } : {}),
    })),
    total: rows.length,
  };
}

export function buildNftMarketWalletCardData(
  view: NftMarketMyWalletResult,
  options?: { metabotId?: number; readOnly?: boolean },
): NftMarketWalletCardData {
  const deposits = view.deposits.slice(0, 20).map((deposit) => ({
    contractTxid: deposit.contractTxid,
    contractVout: deposit.contractVout,
    tokenTxid: deposit.tokenTxid,
    tokenVout: deposit.tokenVout,
    currencySymbol: deposit.currency.symbol,
    amount: deposit.amountDisplay ?? deposit.amount ?? '0',
    refundable: deposit.refundable,
  }));
  const resolvedMetabotId = options?.readOnly
    ? undefined
    : (options?.metabotId ?? view.metabotId);
  return {
    ...(resolvedMetabotId != null && Number.isSafeInteger(resolvedMetabotId) && resolvedMetabotId > 0
      ? { metabotId: resolvedMetabotId }
      : {}),
    ...(options?.readOnly ? { readOnly: true } : {}),
    ...(view.botName ? { botName: view.botName } : {}),
    address: view.address,
    ...(view.collection ? { collection: { genesis: view.collection.genesis, name: view.collection.name } } : {}),
    owned: view.owned.map((item) => ({
      genesis: item.genesis,
      codeHash: item.codeHash,
      collectionName: item.collectionName,
      tokenIndex: item.tokenIndex,
      name: item.name,
      ...(item.imageUrl ? { imageUrl: item.imageUrl } : {}),
    })),
    listings: view.listings.map((row) => ({
      outpoint: row.outpoint,
      genesis: row.genesis,
      collectionName: row.collectionName,
      tokenIndex: row.tokenIndex,
      kind: row.kind,
      name: row.name,
      ...(row.imageUrl ? { imageUrl: row.imageUrl } : {}),
      currencySymbol: row.currency.symbol,
      price: row.price,
    })),
    deposits,
    refundableCount: view.refundableCount,
  };
}

function buildNftBlindboxListCardData(
  listed: { boxes: NftBlindboxView[]; total: number },
  featuredOnly: boolean,
): NftBlindboxListCardData {
  return {
    boxes: listed.boxes.slice(0, 12).map((box) => ({
      id: box.id,
      title: box.title,
      ...(box.subtitle ? { subtitle: box.subtitle } : {}),
      ...(box.coverUrl ? { imageUrl: box.coverUrl } : {}),
      collectionName: box.collectionName,
      ...(box.creatorName ? { creatorName: box.creatorName } : {}),
      currencySymbol: box.currency.symbol,
      unitPrice: box.unitPrice,
      saleFeeBps: box.saleFeeBps,
      availableCount: box.availableCount,
      soldCount: box.soldCount,
      totalSupply: box.totalSupply,
      multiDraw: box.multiDraw,
      open: box.open,
      salePhase: box.salePhase,
    })),
    totalBoxes: listed.total,
    ...(featuredOnly ? { featuredOnly: true } : {}),
  };
}

function buildNftBlindboxDetailCardData(detail: { box: NftBlindboxView; activity: NftBlindboxOrderRow[] }): NftBlindboxDetailCardData {
  const { box } = detail;
  const listRow = buildNftBlindboxListCardData({ boxes: [box], total: 1 }, false).boxes[0];
  return {
    box: {
      ...listRow,
      ...(box.description ? { description: box.description } : {}),
      ...(box.bannerUrl ? { bannerUrl: box.bannerUrl } : {}),
      creatorAddress: box.creatorAddress,
      ...(box.payoutAddress ? { payoutAddress: box.payoutAddress } : {}),
      maxPerWallet: box.maxPerWallet,
      ...(box.startAt ? { startAt: box.startAt } : {}),
      ...(box.endAt ? { endAt: box.endAt } : {}),
      assetStandard: box.assetStandard,
    },
    prices: box.prices.map((price) => ({ draws: price.draws, total: price.total })),
    activity: detail.activity.slice(0, 8).map((order) => ({
      ...(order.orderId ? { orderId: order.orderId } : {}),
      buyerAddress: order.buyerAddress || '',
      drawCount: order.drawCount,
      total: order.total,
      currencySymbol: order.currencySymbol,
      status: order.status,
      ...(order.createdAt ? { createdAt: order.createdAt } : {}),
    })),
  };
}

function buildNftBlindboxOrdersCardData(mine: {
  address: string;
  botName?: string;
  orders: NftBlindboxOrderRow[];
  total: number;
}): NftBlindboxOrdersCardData {
  return {
    address: mine.address,
    ...(mine.botName ? { botName: mine.botName } : {}),
    total: mine.total,
    orders: mine.orders.slice(0, 20).map((order) => ({
      orderId: order.orderId,
      boxId: order.boxId,
      ...(order.boxTitle ? { boxTitle: order.boxTitle } : {}),
      drawCount: order.drawCount,
      currencySymbol: order.currencySymbol,
      total: order.total,
      fee: order.fee,
      ...(order.payTxid ? { payTxid: order.payTxid } : {}),
      ...(order.deliveryTxid ? { deliveryTxid: order.deliveryTxid } : {}),
      status: order.status,
      wonItems: order.wonItems.map((item) => ({
        ...(item.tokenIndex !== undefined ? { tokenIndex: item.tokenIndex } : {}),
        ...(item.name ? { name: item.name } : {}),
        ...(item.imageUrl ? { imageUrl: item.imageUrl } : {}),
      })),
      ...(order.createdAt ? { createdAt: order.createdAt } : {}),
    })),
  };
}

function buildBlindboxDrawReceiptCardData(receipt: MvcBlindboxDrawReceipt): NftMarketReceiptCardData {
  return {
    action: 'draw',
    address: receipt.address,
    ...(receipt.botName ? { botName: receipt.botName } : {}),
    boxId: receipt.boxId,
    boxTitle: receipt.boxTitle,
    imageUrl: receipt.coverUrl,
    drawCount: receipt.drawCount,
    currencySymbol: receipt.currency.symbol,
    price: receipt.unitPrice,
    buyerFee: receipt.fee,
    total: receipt.total,
    drawStatus: receipt.status,
    orderId: receipt.orderId,
    wonItems: receipt.wonItems.map((item) => ({
      ...(item.tokenIndex !== undefined ? { tokenIndex: item.tokenIndex } : {}),
      ...(item.name ? { name: item.name } : {}),
      ...(item.imageUrl ? { imageUrl: item.imageUrl } : {}),
    })),
    txids: receipt.txids,
    verified: receipt.status === 'delivered',
    broadcasted: receipt.txids.length > 0,
    ...(receipt.note ? { note: receipt.note } : {}),
  };
}

function buildNftMarketReceiptCardData(receipt: MvcNftMarketTradeReceipt): NftMarketReceiptCardData {
  return {
    action: receipt.action,
    address: receipt.address,
    ...(receipt.botName ? { botName: receipt.botName } : {}),
    ...(receipt.collection ? { collectionName: receipt.collection.name, collectionGenesis: receipt.collection.genesis } : {}),
    ...(receipt.tokenIndex !== undefined ? { tokenIndex: receipt.tokenIndex } : {}),
    ...(receipt.nftName ? { nftName: receipt.nftName } : {}),
    ...(receipt.imageUrl ? { imageUrl: receipt.imageUrl } : {}),
    ...(receipt.kind ? { kind: receipt.kind } : {}),
    ...(receipt.currency ? { currencySymbol: receipt.currency.symbol } : {}),
    ...(receipt.price !== undefined ? { price: receipt.price } : {}),
    ...(receipt.buyerFee !== undefined ? { buyerFee: receipt.buyerFee } : {}),
    ...(receipt.total !== undefined ? { total: receipt.total } : {}),
    ...(receipt.listingOutpoint ? { listingOutpoint: receipt.listingOutpoint } : {}),
    ...(receipt.deposit
      ? {
          deposit: {
            contractTxid: receipt.deposit.contractTxid,
            contractVout: receipt.deposit.contractVout,
            tokenTxid: receipt.deposit.tokenTxid,
            tokenVout: receipt.deposit.tokenVout,
            ...(receipt.price !== undefined ? { amount: receipt.price } : {}),
          },
        }
      : {}),
    txids: receipt.txids,
    verified: receipt.verified,
    broadcasted: receipt.broadcasted,
    ...(receipt.note ? { note: receipt.note } : {}),
  };
}

function receiptResult(head: string, receipt: MvcNftMarketTradeReceipt) {
  const lines = [`${head} · txids=${receipt.txids.join(', ') || '(none)'}`];
  if (receipt.note) lines.push(receipt.note);
  if (!receipt.broadcasted) lines.push('Nothing was broadcast: the transactions were built but did not reach the chain.');
  lines.push('Include the ```nft-market-receipt-card block verbatim in your reply.');
  return cardResult(lines.join('\n'), formatNftMarketReceiptCardFence(buildNftMarketReceiptCardData(receipt)));
}

export function buildMvcNftMarketAgentTools(deps: {
  tool: SdkToolFactory;
  control: MvcNftMarketToolsControl;
  sessionId: string;
  resolveMetabotId: (sessionId: string) => number | undefined;
  confirmAssetAction?: (info: NftMarketAssetActionConfirmationInfo) => Promise<boolean>;
}): unknown[] {
  const { tool, control, sessionId, resolveMetabotId, confirmAssetAction } = deps;
  const collectionArg = z.string().min(1).describe('NFT collection: its name exactly as the market lists it (e.g. "MetaBot Avatar") or its 40-hex genesis.');
  const tokenIndexArg = z
    .union([z.number().int().min(0), z.string()])
    .describe('NFT token index inside the collection (e.g. 802).');

  return [
    tool(
      'nft_market_collections',
      'List the NFT collections on the metaid.market NFT market home page (MVC NFT v3): floor price, listed count, supply, 24h volume and sales per collection. Use it to discover collections and their exact names before nft_market_listings / nft_market_item. Emits an ```nft-market-collections-card block — preserve it verbatim in your reply.',
      {},
      async () => {
        try {
          const home = await control.getHome();
          const card = buildNftMarketCollectionsCardData(home.collections, home.fetchedAt);
          const floorOf = (row: (typeof card.collections)[number]): string =>
            row.floors.map((floor) => `${floor.amount} ${floor.symbol}`).join(' / ') || '—';
          const text = [
            `NFT collections on the metaid.market NFT market (${card.totalCollections}):`,
            ...card.collections.map(
              (row) =>
                `- ${row.name}: floor ${floorOf(row)}, ${row.listedCount} listed${row.supply ? ` / ${row.supply}` : ''}, 24h vol ${row.volume24h.map((v) => `${v.amount} ${v.symbol}`).join(' / ') || '0'}, 24h sales ${row.sales24h}`,
            ),
            `Include the \`\`\`nft-market-collections-card block verbatim in your reply without repeating the list in prose.`,
          ].join('\n');
          return cardResult(text, formatNftMarketCollectionsCardFence(card));
        } catch (err) {
          return fail('nft_market_collections', err);
        }
      },
    ),

    tool(
      'nft_market_listings',
      'Show the live listings of one NFT collection on the metaid.market NFT market: token, seller, ask, the platform fee the buyer adds, and the total. Sort by newest or price, filter by currency, or search by token index / name. Emits an ```nft-market-listings-card block — preserve it verbatim in your reply.',
      {
        collection: collectionArg,
        currency: z.string().optional().describe('Only listings priced in this currency (e.g. "SPACE", "mBTC"). Omit for all.'),
        sort: z.enum(['newest', 'price_asc', 'price_desc', 'token_asc', 'token_desc']).optional().describe('Listing order (default newest; price_asc = cheapest first).'),
        q: z.string().optional().describe('Search by token index or NFT name.'),
        cursor: z.union([z.string(), z.number()]).optional().describe('Cursor from the previous page to see more listings.'),
        size: z.number().int().min(1).max(60).optional().describe('Listings per page (default 20, max 60).'),
      },
      async (args) => {
        try {
          const filter = {
            ...(args.currency ? { currency: String(args.currency) } : {}),
            ...(args.sort ? { sort: String(args.sort) } : {}),
            ...(args.q ? { q: String(args.q) } : {}),
          };
          const page = await control.getListings({
            collection: String(args.collection),
            currency: filter.currency,
            sort: args.sort,
            q: args.q,
            cursor: args.cursor,
            size: args.size ?? 20,
          });
          const card = buildNftMarketListingsCardData(page, filter);
          const text = [
            `${page.collection.name} listings on the metaid.market NFT market — ${card.listings.length} of ${card.total}${card.sort ? ` (sort ${card.sort})` : ''}${card.currencyFilter ? ` in ${card.currencyFilter}` : ''}${card.query ? ` matching "${card.query}"` : ''}:`,
            ...card.listings.slice(0, 20).map(
              (row) =>
                `- #${row.tokenIndex} ${row.name}: ${row.price} ${row.currencySymbol} + ${row.buyerFee} ${row.currencySymbol} platform fee = ${row.total} ${row.currencySymbol} · seller ${row.seller} · outpoint ${row.outpoint}`,
            ),
            ...(card.nextCursor ? [`More listings: call again with cursor ${card.nextCursor}.`] : []),
            `Include the \`\`\`nft-market-listings-card block verbatim in your reply without repeating the rows in prose.`,
          ].join('\n');
          return cardResult(text, formatNftMarketListingsCardFence(card));
        } catch (err) {
          return fail('nft_market_listings', err);
        }
      },
    ),

    tool(
      'nft_market_collection_items',
      'Browse ALL avatars / NFTs in a metaid.market NFT collection (both listed AND unlisted) by index range (start_index + count) or specific token_indices. Shows each item\'s artwork, owner, and live listing price when listed. Emits an ```nft-market-collection-items-card block — preserve it verbatim in your reply.',
      {
        collection: collectionArg,
        start_index: z.number().int().min(0).optional().describe('Starting token index for gallery pagination (default 0).'),
        count: z.number().int().min(1).max(24).optional().describe('How many consecutive indices to inspect (default 12, max 24).'),
        token_indices: z.array(tokenIndexArg).max(24).optional().describe('Specific token indices to inspect (e.g. [1, 10, 4697]). Overrides start_index/count.'),
      },
      async (args) => {
        try {
          if (!control.getCollectionItems) {
            return textResult('Collection gallery lookup is not configured.', true);
          }
          const page = await control.getCollectionItems({
            collection: String(args.collection),
            startIndex: args.start_index,
            count: args.count ?? 12,
            tokenIndices: args.token_indices,
          });
          const card = buildNftMarketCollectionItemsCardData(page);
          const listedCount = card.items.filter((i) => i.listed).length;
          const text = [
            `${card.collection.name} gallery — ${card.items.length} item(s) loaded (${listedCount} listed${card.totalSupply ? `, supply ${card.totalSupply}` : ''}):`,
            ...card.items.map(
              (item) =>
                `- #${item.tokenIndex} ${item.name}: ${item.listing ? `LISTED @ ${item.listing.price} ${item.listing.currencySymbol} (total ${item.listing.total})` : `unlisted${item.owner?.address ? ` · owner ${item.owner.address}` : ''}`}`,
            ),
            ...(card.nextStartIndex != null ? [`Next page: call again with start_index ${card.nextStartIndex}.`] : []),
            'Include the ```nft-market-collection-items-card block verbatim in your reply without repeating the grid in prose.',
          ].join('\n');
          return cardResult(text, formatNftMarketCollectionItemsCardFence(card));
        } catch (err) {
          return fail('nft_market_collection_items', err);
        }
      },
    ),

    tool(
      'nft_market_item',
      'Inspect one NFT on the metaid.market NFT market: its owner, live listing (ask, platform fee, buyer total, seller) and recent sale / cancel history. Call it before nft_market_buy to quote the exact total. Emits an ```nft-market-item-card block — preserve it verbatim in your reply.',
      {
        collection: collectionArg,
        token_index: tokenIndexArg,
      },
      async (args) => {
        try {
          const tokenIndex = parseNftMarketTokenIndex(args.token_index);
          if (tokenIndex == null) return textResult(`token_index "${args.token_index}" is not a non-negative integer.`, true);
          const view = await control.getItem(String(args.collection), tokenIndex);
          const card = buildNftMarketItemCardData(view);
          const lines = [`${card.collection.name} #${card.tokenIndex} ${card.name}`];
          lines.push(`- Owner: ${card.owner?.address || 'unknown'}`);
          if (card.listing) {
            const l = card.listing;
            lines.push(
              `- Listed: ${l.price} ${l.currencySymbol} + platform fee ${l.buyerFee} ${l.currencySymbol} = ${l.total} ${l.currencySymbol} · seller ${l.seller} · outpoint ${l.outpoint}`,
            );
          } else {
            lines.push('- Not listed right now.');
          }
          const lastSale = card.trades.find((trade) => trade.kind === 'sale');
          lines.push(
            `- History: ${card.trades.length} event(s)${lastSale ? `; last sale ${lastSale.price} ${lastSale.currencySymbol}${lastSale.createdAt ? ` on ${formatTime(lastSale.createdAt)} UTC` : ''}` : ''}`,
          );
          lines.push('Include the ```nft-market-item-card block verbatim in your reply.');
          return cardResult(lines.join('\n'), formatNftMarketItemCardFence(card));
        } catch (err) {
          return fail('nft_market_item', err);
        }
      },
    ),

    tool(
      'nft_market_activity',
      'Show recent NFT market activity on the metaid.market NFT market — sales and cancellations, for the whole market or one collection. Emits an ```nft-market-activity-card block — preserve it verbatim in your reply.',
      {
        collection: z.string().optional().describe('Only activity of this collection (name or genesis). Omit for the whole market.'),
        limit: z.number().int().min(1).max(50).optional().describe('Events to return (default 20, max 50).'),
      },
      async (args) => {
        try {
          const rows = await control.getActivity({
            ...(args.collection ? { collection: String(args.collection) } : {}),
            size: args.limit ?? 20,
          });
          const card = buildNftMarketActivityCardData(rows);
          const text = [
            `Recent metaid.market NFT market activity (${card.activity.length}):`,
            ...card.activity.map(
              (row) =>
                `- ${row.kind === 'sale' ? 'SALE' : 'CANCEL'} ${listingHead(row)}${row.kind === 'sale' ? ` for ${row.price} ${row.currencySymbol} (fee ${row.fee})` : ''} · seller ${row.seller}${row.buyer ? ` → ${row.buyer}` : ''}${row.createdAt ? ` · ${formatTime(row.createdAt)} UTC` : ''}`,
            ),
            'Include the ```nft-market-activity-card block verbatim in your reply without repeating the rows in prose.',
          ].join('\n');
          return cardResult(text, formatNftMarketActivityCardFence(card));
        } catch (err) {
          return fail('nft_market_activity', err);
        }
      },
    ),

    tool(
      'nft_market_my_items',
      "Show a wallet's page on the metaid.market NFT market: the NFTs it holds, its own live listings (with the outpoint nft_market_cancel needs) and its FT buy deposits (refundable ones can be reclaimed with nft_market_refund). Defaults to the active session MetaBot wallet. Emits an ```nft-market-wallet-card block — preserve it verbatim in your reply.",
      {
        address: z.string().optional().describe('Optional MVC address; defaults to the active session MetaBot MVC wallet.'),
        collection: z.string().optional().describe('Only this collection (name or genesis). Omit for all.'),
      },
      async (args) => {
        try {
          const metabotId = resolveMetabotId(sessionId);
          if (!args.address && metabotId == null) {
            return textResult('No active MetaBot wallet is bound to this session.', true);
          }
          const explicitAddress = args.address ? String(args.address).trim() : '';
          const view = await control.getMyWallet({
            ...(explicitAddress ? { address: explicitAddress } : { metabotId }),
            ...(args.collection ? { collection: String(args.collection) } : {}),
          });
          const card = buildNftMarketWalletCardData(
            view,
            explicitAddress ? { readOnly: true } : { metabotId },
          );
          const text = [
            `NFT market wallet of ${card.botName || card.address} (${card.address}):`,
            `- NFTs held: ${card.owned.length}`,
            ...card.owned.slice(0, 15).map((item) => `  • ${listingHead(item)}`),
            `- Live listings: ${card.listings.length}`,
            ...card.listings.slice(0, 15).map(
              (row) => `  • ${listingHead(row)} @ ${row.price} ${row.currencySymbol} · outpoint ${row.outpoint}`,
            ),
            `- FT buy deposits: ${card.deposits.length} (${card.refundableCount} refundable)`,
            ...card.deposits.slice(0, 5).map(
              (row) => `  • ${row.amount} ${row.currencySymbol} · ${row.refundable ? 'REFUNDABLE' : 'not refundable'} · contract ${row.contractTxid}:${row.contractVout} · token ${row.tokenTxid}:${row.tokenVout}`,
            ),
            'Include the ```nft-market-wallet-card block verbatim in your reply.',
          ].join('\n');
          return cardResult(text, formatNftMarketWalletCardFence(card));
        } catch (err) {
          return fail('nft_market_my_items', err);
        }
      },
    ),

    tool(
      'nft_market_list',
      'List an NFT the MetaBot wallet holds for sale on the metaid.market NFT market. The NFT locks into its on-chain listing until it sells or is cancelled; the market adds its platform fee on top of the ask for the buyer. Requires owner confirmation. Emits an ```nft-market-receipt-card block.',
      {
        collection: collectionArg,
        token_index: tokenIndexArg.describe('Token index of the NFT to list (it must be held by the wallet — see nft_market_my_items).'),
        price: z.union([z.string(), z.number()]).describe('Ask in human units of the currency, e.g. "10" for 10 SPACE (a SPACE ask must be at least 0.00000546).'),
        currency: z.string().optional().describe('Ask currency: "SPACE" (default), "mBTC" or "METAID" — one the collection allows.'),
      },
      async (args) => {
        const metabotId = resolveMetabotId(sessionId);
        if (metabotId == null) {
          return textResult('No active MetaBot wallet is bound to this session.', true);
        }
        if (!confirmAssetAction) {
          return textResult('Owner confirmation is unavailable in this session; refusing to list an NFT.', true);
        }
        try {
          const tokenIndex = parseNftMarketTokenIndex(args.token_index);
          if (tokenIndex == null) return textResult(`token_index "${args.token_index}" is not a non-negative integer.`, true);
          const [mine, quote] = await Promise.all([
            control.getMyWallet({ metabotId, collection: String(args.collection) }),
            control.quoteListing({
              collection: String(args.collection),
              ...(args.currency ? { currency: String(args.currency) } : {}),
              price: args.price,
            }),
          ]);
          const held = mine.owned.find(
            (item) => item.genesis === quote.collection.genesis && item.tokenIndex === tokenIndex,
          );
          if (!held) {
            const heldList = mine.owned.length
              ? `This wallet holds: ${mine.owned.slice(0, 12).map((item) => `${item.collectionName} #${item.tokenIndex}`).join(', ')}.`
              : 'The market does not show any NFT held by this wallet.';
            return textResult(
              `${quote.collection.name} #${tokenIndex} is not held by ${mine.address} according to the metaid.market NFT market, so it cannot be listed there. ${heldList}`,
              true,
            );
          }
          const { currency } = quote;
          const alreadyListed = mine.listings.some(
            (row) => row.genesis === quote.collection.genesis && row.tokenIndex === tokenIndex,
          );
          if (alreadyListed) {
            return textResult(`${quote.collection.name} #${tokenIndex} already has a live listing; cancel it first with nft_market_cancel.`, true);
          }

          const approved = await confirmAssetAction({
            toolName: 'nft_market_list',
            summaryZh: `确认在 metaid.market NFT 市场挂单出售 ${quote.collection.name} #${tokenIndex} ${held.name}：要价 ${quote.price} ${currency.symbol}（买家另付平台费 ${quote.buyerFee} ${currency.symbol}）？NFT 将锁入挂单合约，成交或撤销挂单前无法转出。`,
            summaryEn: `Confirm listing ${quote.collection.name} #${tokenIndex} ${held.name} on the metaid.market NFT market for ${quote.price} ${currency.symbol} (the buyer pays a ${quote.buyerFee} ${currency.symbol} platform fee on top)? The NFT stays locked in its listing until it sells or you cancel.`,
            details: {
              market: 'metaid.market/nft',
              collection: quote.collection.name,
              tokenIndex,
              nftName: held.name,
              ask: `${quote.price} ${currency.symbol}`,
              buyerPlatformFee: `${quote.buyerFee} ${currency.symbol}`,
              buyerTotal: `${quote.total} ${currency.symbol}`,
            },
          });
          if (!approved) {
            return textResult('The listing was cancelled by the owner (no transaction signed or broadcast).');
          }

          const receipt = await control.listNft({
            metabotId,
            collection: quote.collection.genesis,
            tokenIndex,
            currency: currency.key,
            price: quote.price,
          });
          return receiptResult(
            `Listed ${quote.collection.name} #${tokenIndex} at ${receipt.price} ${currency.symbol} (buyer fee ${receipt.buyerFee} ${currency.symbol}) · listing ${receipt.listingOutpoint || '(pending)'}`,
            receipt,
          );
        } catch (err) {
          return fail('nft_market_list', err);
        }
      },
    ),

    tool(
      'nft_market_buy',
      'Buy a listed NFT on the metaid.market NFT market at its ask plus the platform fee; the NFT moves to the MetaBot wallet on chain. Quotes the exact total first and requires owner confirmation. Emits an ```nft-market-receipt-card block.',
      {
        collection: collectionArg,
        token_index: tokenIndexArg.describe('Token index of the listed NFT.'),
        max_total: z.union([z.string(), z.number()]).optional().describe('Optional ceiling in the listing currency (human units) for ask + platform fee; the purchase is refused without asking if it costs more.'),
      },
      async (args) => {
        const metabotId = resolveMetabotId(sessionId);
        if (metabotId == null) {
          return textResult('No active MetaBot wallet is bound to this session.', true);
        }
        if (!confirmAssetAction) {
          return textResult('Owner confirmation is unavailable in this session; refusing to buy an NFT.', true);
        }
        try {
          const tokenIndex = parseNftMarketTokenIndex(args.token_index);
          if (tokenIndex == null) return textResult(`token_index "${args.token_index}" is not a non-negative integer.`, true);
          const view = await control.getItem(String(args.collection), tokenIndex);
          const listing = view.listing;
          if (!listing) {
            return textResult(`${view.collection.name} #${tokenIndex} is not listed on the metaid.market NFT market right now.`, true);
          }
          const { currency } = listing;
          if (args.max_total !== undefined && String(args.max_total).trim() !== '') {
            let ceiling: bigint;
            try {
              ceiling = parseNftMarketPriceToRaw(args.max_total, currency.decimals);
            } catch (err) {
              return textResult(`max_total: ${formatNftMarketError(err)}`, true);
            }
            if (BigInt(listing.totalRaw) > ceiling) {
              return textResult(
                `Buying ${view.collection.name} #${tokenIndex} costs ${listing.total} ${currency.symbol} (ask ${listing.price} + platform fee ${listing.buyerFee}), above the max_total of ${formatNftMarketAmount(ceiling, currency.decimals)} ${currency.symbol}.`,
                true,
              );
            }
          }

          const approved = await confirmAssetAction({
            toolName: 'nft_market_buy',
            summaryZh: `确认在 metaid.market NFT 市场购买 ${view.collection.name} #${tokenIndex} ${view.item.name || ''}：要价 ${listing.price} + 平台费 ${listing.buyerFee} = 合计 ${listing.total} ${currency.symbol}（矿工费另计）？`,
            summaryEn: `Confirm buying ${view.collection.name} #${tokenIndex} ${view.item.name || ''} on the metaid.market NFT market for ${listing.price} ${currency.symbol} + platform fee ${listing.buyerFee} ${currency.symbol} = ${listing.total} ${currency.symbol} (miner fees extra)?`,
            details: {
              market: 'metaid.market/nft',
              collection: view.collection.name,
              tokenIndex,
              nftName: view.item.name || `#${tokenIndex}`,
              ask: `${listing.price} ${currency.symbol}`,
              platformFee: `${listing.buyerFee} ${currency.symbol}`,
              total: `${listing.total} ${currency.symbol}`,
              seller: listing.seller,
              listingOutpoint: listing.outpoint,
              ...(listing.kind === 'ft'
                ? { note: 'FT purchases sign in three rounds; if the last round fails the FT deposit is refundable with nft_market_refund.' }
                : {}),
            },
          });
          if (!approved) {
            return textResult('The purchase was cancelled by the owner (no transaction signed or broadcast).');
          }

          // Pin the exact listing outpoint, currency, kind and total the owner
          // just approved so a relist / currency swap in between is refused.
          const receipt = await control.buyNft({
            metabotId,
            collection: view.collection.genesis,
            tokenIndex,
            maxTotal: listing.total,
            expectedOutpoint: listing.outpoint,
            expectedCurrencyKey: currency.key,
            expectedKind: listing.kind,
          });
          return receiptResult(
            `Bought ${view.collection.name} #${tokenIndex} for ${receipt.total} ${currency.symbol} (ask ${receipt.price} + platform fee ${receipt.buyerFee})`,
            receipt,
          );
        } catch (err) {
          return fail('nft_market_buy', err);
        }
      },
    ),

    tool(
      'nft_market_cancel',
      'Cancel a live listing owned by the MetaBot wallet on the metaid.market NFT market and get the NFT back. Requires owner confirmation. Emits an ```nft-market-receipt-card block.',
      {
        outpoint: z.string().min(1).describe('Listing outpoint "<txid>:<vout>" from nft_market_my_items (a bare txid works when it names one listing).'),
      },
      async (args) => {
        const metabotId = resolveMetabotId(sessionId);
        if (metabotId == null) {
          return textResult('No active MetaBot wallet is bound to this session.', true);
        }
        if (!confirmAssetAction) {
          return textResult('Owner confirmation is unavailable in this session; refusing to cancel a listing.', true);
        }
        try {
          const mine = await control.getMyWallet({ metabotId });
          const wanted = String(args.outpoint).trim().toLowerCase();
          const txidOnly = wanted.includes(':') ? null : wanted;
          const matches = mine.listings.filter((row) =>
            txidOnly ? row.outpoint.split(':')[0] === txidOnly : row.outpoint === wanted,
          );
          if (matches.length !== 1) {
            const open = mine.listings.length
              ? `Open listings of this wallet: ${mine.listings.slice(0, 10).map((row) => `${listingHead(row)} @ ${row.price} ${row.currency.symbol} (${row.outpoint})`).join('; ')}.`
              : 'This wallet has no live listing on the market.';
            return textResult(
              matches.length === 0
                ? `"${args.outpoint}" is not a live listing of ${mine.address}. ${open}`
                : `"${args.outpoint}" matches ${matches.length} listings; pass the full outpoint. ${open}`,
              true,
            );
          }
          const target = matches[0];

          const approved = await confirmAssetAction({
            toolName: 'nft_market_cancel',
            summaryZh: `确认撤销 metaid.market NFT 市场挂单 ${listingHead(target)}（要价 ${target.price} ${target.currency.symbol}，outpoint ${target.outpoint}）？NFT 将退回钱包。`,
            summaryEn: `Confirm cancelling the metaid.market NFT market listing of ${listingHead(target)} at ${target.price} ${target.currency.symbol} (outpoint ${target.outpoint})? The NFT returns to the wallet.`,
            details: {
              market: 'metaid.market/nft',
              collection: target.collectionName,
              tokenIndex: target.tokenIndex,
              nftName: target.name,
              ask: `${target.price} ${target.currency.symbol}`,
              outpoint: target.outpoint,
            },
          });
          if (!approved) {
            return textResult('The cancellation was declined by the owner.');
          }

          const receipt = await control.cancelListing({ metabotId, outpoint: target.outpoint });
          return receiptResult(`Cancelled listing ${receipt.listingOutpoint} of #${receipt.tokenIndex} (ask ${receipt.price} ${receipt.currency?.symbol || target.currency.symbol})`, receipt);
        } catch (err) {
          return fail('nft_market_cancel', err);
        }
      },
    ),

    tool(
      'nft_market_refund',
      'Reclaim an FT buy deposit stranded on the metaid.market NFT market (an FT purchase whose last step never happened) back into the MetaBot wallet. Requires owner confirmation. Emits an ```nft-market-receipt-card block.',
      {
        contract_txid: z.string().optional().describe('Optional deposit contract txid, when the wallet has several refundable deposits.'),
        token_txid: z.string().optional().describe('Optional deposited-token output txid, as an alternative to contract_txid.'),
      },
      async (args) => {
        const metabotId = resolveMetabotId(sessionId);
        if (metabotId == null) {
          return textResult('No active MetaBot wallet is bound to this session.', true);
        }
        if (!confirmAssetAction) {
          return textResult('Owner confirmation is unavailable in this session; refusing to refund a deposit.', true);
        }
        try {
          const mine = await control.getMyWallet({ metabotId });
          const contract = String(args.contract_txid || '').trim().toLowerCase();
          const token = String(args.token_txid || '').trim().toLowerCase();
          const describe = (row: (typeof mine.deposits)[number]): string =>
            `${row.amountDisplay ?? row.amount ?? '?'} ${row.currency.symbol} · contract ${row.contractTxid}:${row.contractVout} · token ${row.tokenTxid}:${row.tokenVout} · ${row.status || 'unknown'}`;
          let selected = mine.deposits.filter((row) => row.refundable);
          if (contract || token) {
            selected = selected.filter(
              (row) =>
                (!contract || row.contractTxid.toLowerCase() === contract)
                && (!token || row.tokenTxid.toLowerCase() === token),
            );
          }
          if (selected.length === 0) {
            const deposits = mine.deposits.length
              ? `Deposits of this wallet: ${mine.deposits.slice(0, 8).map(describe).join('; ')}.`
              : 'This wallet has no FT buy deposit on the market.';
            return textResult(
              contract || token
                ? `No refundable deposit of ${mine.address} matches "${args.contract_txid || args.token_txid}". ${deposits}`
                : `${mine.botName || mine.address} has no refundable FT deposit on the metaid.market NFT market. ${deposits}`,
              true,
            );
          }
          if (selected.length > 1) {
            return textResult(
              `${mine.address} has ${selected.length} refundable deposits; name one with contract_txid. ${selected.slice(0, 8).map(describe).join('; ')}.`,
              true,
            );
          }
          const deposit = selected[0];
          const amount = `${deposit.amountDisplay ?? deposit.amount ?? '?'} ${deposit.currency.symbol}`;

          const approved = await confirmAssetAction({
            toolName: 'nft_market_refund',
            summaryZh: `确认取回滞留在 metaid.market NFT 市场的 FT 托管存款 ${amount}（合约 ${deposit.contractTxid}:${deposit.contractVout}）并退回钱包 ${mine.address}？`,
            summaryEn: `Confirm reclaiming the stranded FT deposit of ${amount} on the metaid.market NFT market (contract ${deposit.contractTxid}:${deposit.contractVout}) back into wallet ${mine.address}?`,
            details: {
              market: 'metaid.market/nft',
              amount,
              contractOutpoint: `${deposit.contractTxid}:${deposit.contractVout}`,
              tokenOutpoint: `${deposit.tokenTxid}:${deposit.tokenVout}`,
              walletAddress: mine.address,
            },
          });
          if (!approved) {
            return textResult('The refund was cancelled by the owner.');
          }

          const receipt = await control.refundDeposit({ metabotId, deposit });
          return receiptResult(`Reclaimed the FT deposit of ${receipt.price} ${receipt.currency?.symbol || deposit.currency.symbol}`, receipt);
        } catch (err) {
          return fail('nft_market_refund', err);
        }
      },
    ),

    tool(
      'nft_market_reprice',
      'Reprice one of the active MetaBot wallet\'s live NFT listings on metaid.market/nft by cancelling the existing listing and immediately re-listing at the new ask/currency. Shows old price -> new ask + platform fee for owner confirmation first. Emits an ```nft-market-receipt-card block.',
      {
        outpoint: z.string().min(1).describe('Current listing outpoint (`<txid>:<vout>`) from nft_market_my_items.'),
        price: z.union([z.string(), z.number()]).describe('New seller ask in human units of currency (e.g. "8.5").'),
        currency: z.string().optional().describe('Optional new currency symbol (e.g. "SPACE", "mBTC"). Defaults to the listing\'s current currency.'),
      },
      async (args) => {
        const metabotId = resolveMetabotId(sessionId);
        if (metabotId == null) {
          return textResult('No active MetaBot wallet is bound to this session.', true);
        }
        if (!confirmAssetAction) {
          return textResult('Owner confirmation is unavailable in this session; refusing to reprice an NFT listing.', true);
        }
        if (!control.repriceListing) {
          return textResult('NFT listing reprice is not configured.', true);
        }
        try {
          const wanted = String(args.outpoint || '').trim().toLowerCase();
          const mine = await control.getMyWallet({ metabotId });
          const target = mine.listings.find((row) => row.outpoint === wanted || row.outpoint.startsWith(`${wanted}:`));
          if (!target) {
            return textResult(
              `"${args.outpoint}" is not a live listing of ${mine.address}. Open listings of this wallet: ${mine.listings.slice(0, 8).map((row) => `${listingHead(row)} @ ${row.price} ${row.currency.symbol} (${row.outpoint})`).join(', ') || 'none'}.`,
              true,
            );
          }
          const nextCurrency = args.currency?.trim() || target.currency.symbol;
          const quote = await control.quoteListing({
            collection: target.genesis,
            currency: nextCurrency,
            price: args.price,
          });
          const itemLabel = listingHead(target);
          const oldAsk = `${target.price} ${target.currency.symbol}`;
          const newAsk = `${quote.price} ${quote.currency.symbol}`;
          const approved = await confirmAssetAction({
            toolName: 'nft_market_reprice',
            summaryZh: `确认在 metaid.market NFT 市场修改 ${itemLabel} 的挂单价格：由 ${oldAsk} 改为 ${newAsk}（买家另付平台费 ${quote.buyerFee} ${quote.currency.symbol}，合计 ${quote.total} ${quote.currency.symbol}）？将先撤销原挂单再立即以新价格重新上架。`,
            summaryEn: `Confirm repricing ${itemLabel} on metaid.market NFT market from ${oldAsk} to ${newAsk} (buyer adds platform fee ${quote.buyerFee} ${quote.currency.symbol}, total ${quote.total} ${quote.currency.symbol})? This cancels the old listing and immediately re-lists at the new price.`,
            details: {
              market: 'metaid.market/nft',
              collection: target.collectionName,
              tokenIndex: target.tokenIndex,
              outpoint: target.outpoint,
              oldAsk,
              newAsk,
              buyerPlatformFee: `${quote.buyerFee} ${quote.currency.symbol}`,
              buyerTotal: `${quote.total} ${quote.currency.symbol}`,
            },
          });
          if (!approved) {
            return textResult('The reprice was cancelled by the owner (no transaction signed or broadcast).');
          }
          const receipt = await control.repriceListing({
            metabotId,
            outpoint: target.outpoint,
            collection: target.genesis,
            price: quote.price,
            currency: quote.currency.symbol,
          });
          return receiptResult(
            `Repriced ${itemLabel} from ${oldAsk} to ${receipt.price} ${receipt.currency?.symbol || quote.currency.symbol}${receipt.listingOutpoint ? ` · new listing ${receipt.listingOutpoint}` : ''}`,
            receipt,
          );
        } catch (err) {
          return fail('nft_market_reprice', err);
        }
      },
    ),
    tool(
      'nft_blindbox_list',
      'List the blind boxes on sale on the metaid.market NFT market: title, collection, price per draw, how many are left and whether draws are open. Emits an ```nft-blindbox-list-card block — preserve it verbatim in your reply.',
      {
        featured: z.boolean().optional().describe('Only the boxes the market promotes.'),
        page: z.number().int().min(1).optional().describe('Page number (default 1).'),
        size: z.number().int().min(1).max(50).optional().describe('Boxes per page (default 20, max 50).'),
      },
      async (args) => {
        try {
          const listed = await control.getBlindboxes({ featured: args.featured, page: args.page, size: args.size ?? 20 });
          const card = buildNftBlindboxListCardData(listed, args.featured === true);
          const text = [
            `Blind boxes on the metaid.market NFT market (${card.totalBoxes}):`,
            ...card.boxes.map(
              (row) =>
                `- ${row.title} (id ${row.id}): ${row.unitPrice} ${row.currencySymbol} per draw, ${row.availableCount} left${row.soldCount ? `, ${row.soldCount} sold` : ''} · ${row.open ? 'open' : `closed (${row.salePhase || 'n/a'})`}${row.multiDraw ? '' : ' · single draws only'}`,
            ),
            'Include the ```nft-blindbox-list-card block verbatim in your reply without repeating the rows in prose.',
          ].join('\n');
          return cardResult(text, formatNftBlindboxListCardFence(card));
        } catch (err) {
          return fail('nft_blindbox_list', err);
        }
      },
    ),

    tool(
      'nft_blindbox_detail',
      'Inspect one blind box on the metaid.market NFT market: stock, the market fee, what 1 / 5 / 10 draws cost, whether it is open, and its recent draws. Call it before nft_blindbox_draw to quote the exact price. Emits an ```nft-blindbox-detail-card block — preserve it verbatim in your reply.',
      {
        box_id: z.union([z.number().int().min(1), z.string()]).describe('Blind box id from nft_blindbox_list.'),
      },
      async (args) => {
        try {
          const boxId = parseNftMarketTokenIndex(String(args.box_id).replace(/^#/, ''));
          if (boxId == null || boxId < 1) return textResult(`box_id "${args.box_id}" is not a blind box id.`, true);
          const detail = await control.getBlindbox(boxId);
          const card = buildNftBlindboxDetailCardData(detail);
          const feePct = `${Math.round(card.box.saleFeeBps / 10) / 10}%`;
          const last = card.activity[0];
          const text = [
            `${card.box.title} (blind box #${card.box.id}) · ${card.box.open ? 'open' : `closed (${card.box.salePhase || 'n/a'})`} · ${card.box.availableCount} left, ${card.box.soldCount} sold`,
            `- Per draw: ${card.box.unitPrice} ${card.box.currencySymbol} (market fee ${feePct} inside the price)`,
            `- Prices: ${card.prices.map((price) => `${price.draws} draw${price.draws > 1 ? 's' : ''} = ${price.total} ${card.box.currencySymbol}`).join(' · ')}`,
            `- Draw sizes: ${card.box.multiDraw ? '1, 5 or 10' : '1 only (multi-draw disabled)'}${card.box.maxPerWallet > 0 ? ` · at most ${card.box.maxPerWallet} per wallet` : ''}`,
            `- Recent draws: ${card.activity.length}${last ? ` (last: ${last.buyerAddress.slice(0, 8)}… drew ${last.drawCount} for ${last.total} ${last.currencySymbol})` : ''}`,
            'Include the ```nft-blindbox-detail-card block verbatim in your reply.',
          ].join('\n');
          return cardResult(text, formatNftBlindboxDetailCardFence(card));
        } catch (err) {
          return fail('nft_blindbox_detail', err);
        }
      },
    ),

    tool(
      'nft_blindbox_orders',
      'Show the blind box draws of the active MetaBot wallet on the metaid.market NFT market: what each order paid, whether the NFTs were delivered, and what it won. Call it when nft_blindbox_draw reports delivery pending. Emits an ```nft-blindbox-orders-card block — preserve it verbatim in your reply.',
      {},
      async () => {
        try {
          const metabotId = resolveMetabotId(sessionId);
          if (metabotId == null) {
            return textResult('No active MetaBot wallet is bound to this session.', true);
          }
          const mine = await control.getMyBlindboxOrders({ metabotId });
          const card = buildNftBlindboxOrdersCardData(mine);
          const text = mine.orders.length === 0
            ? `${mine.botName || mine.address} has not drawn from any blind box on the metaid.market NFT market.\nInclude the \`\`\`nft-blindbox-orders-card block verbatim in your reply.`
            : [
                `Blind box draws of ${mine.botName || mine.address} (${mine.address}) — ${mine.total}:`,
                ...mine.orders.slice(0, 15).map(
                  (order) =>
                    `- ${order.boxTitle || `box #${order.boxId}`} · ${order.drawCount} draw${order.drawCount > 1 ? 's' : ''} for ${order.total} ${order.currencySymbol} · ${order.status}${order.payTxid ? ` · pay ${order.payTxid}` : ''}${order.deliveryTxid ? ` · delivery ${order.deliveryTxid}` : ''}${order.wonItems.length ? ` · won: ${order.wonItems.map((item) => item.name || `#${item.tokenIndex ?? '?'}`).join(', ')}` : ''}`,
                ),
                'Include the ```nft-blindbox-orders-card block verbatim in your reply without repeating the rows in prose.',
              ].join('\n');
          return cardResult(text, formatNftBlindboxOrdersCardFence(card));
        } catch (err) {
          return fail('nft_blindbox_orders', err);
        }
      },
    ),

    tool(
      'nft_blindbox_draw',
      'Draw 1, 5 or 10 NFTs at random from a blind box on the metaid.market NFT market. The price per draw is fixed and already includes the market fee; the NFTs are delivered by the market once the payment is on chain. Quotes the exact total first and requires owner confirmation. Emits an ```nft-market-receipt-card block.',
      {
        box_id: z.union([z.number().int().min(1), z.string()]).describe('Blind box id from nft_blindbox_list / nft_blindbox_detail.'),
        draw_count: z.number().int().describe('Draws to buy: 1, 5 or 10 (more than one only when the box allows it).'),
        max_total: z.union([z.string(), z.number()]).optional().describe('Optional ceiling in the box currency (human units); the draw is refused without asking if it costs more.'),
      },
      async (args) => {
        const metabotId = resolveMetabotId(sessionId);
        if (metabotId == null) {
          return textResult('No active MetaBot wallet is bound to this session.', true);
        }
        if (!confirmAssetAction) {
          return textResult('Owner confirmation is unavailable in this session; refusing to draw from a blind box.', true);
        }
        try {
          const boxId = parseNftMarketTokenIndex(String(args.box_id).replace(/^#/, ''));
          if (boxId == null || boxId < 1) return textResult(`box_id "${args.box_id}" is not a blind box id.`, true);
          const drawCount = Number(args.draw_count);
          if (drawCount !== 1 && drawCount !== 5 && drawCount !== 10) {
            return textResult('A blind box draw takes 1, 5, or 10 draws at a time.', true);
          }
          const { box } = await control.getBlindbox(boxId);
          const price = box.prices.find((entry) => entry.draws === drawCount);
          if (!box.open) {
            return textResult(`"${box.title}" is not open for draws right now (${box.availableCount > 0 ? box.salePhase || 'closed' : 'sold out'}).`, true);
          }
          if (drawCount > 1 && !box.multiDraw) return textResult(`"${box.title}" sells one draw at a time.`, true);
          if (box.availableCount < drawCount) return textResult(`"${box.title}" has only ${box.availableCount} draws left.`, true);
          if (!price || BigInt(price.totalRaw) <= 0n) return textResult(`"${box.title}" does not publish a price.`, true);
          const { currency } = box;
          if (args.max_total !== undefined && String(args.max_total).trim() !== '') {
            let ceiling: bigint;
            try {
              ceiling = parseNftMarketPriceToRaw(args.max_total, currency.decimals);
            } catch (err) {
              return textResult(`max_total: ${formatNftMarketError(err)}`, true);
            }
            if (BigInt(price.totalRaw) > ceiling) {
              return textResult(
                `Drawing ${drawCount} from "${box.title}" costs ${price.total} ${currency.symbol}, above the max_total of ${formatNftMarketAmount(ceiling, currency.decimals)} ${currency.symbol}.`,
                true,
              );
            }
          }
          const feePct = `${Math.round(box.saleFeeBps / 10) / 10}%`;

          const approved = await confirmAssetAction({
            toolName: 'nft_blindbox_draw',
            summaryZh: `确认在 metaid.market NFT 市场抽取盲盒「${box.title}」${drawCount} 抽：每抽 ${box.unitPrice} ${currency.symbol}，合计 ${price?.total ?? '?'} ${currency.symbol}（已含 ${feePct} 平台费，矿工费另计）？开出什么由市场随机决定，NFT 在付款上链后由市场交付。`,
            summaryEn: `Confirm drawing ${drawCount} from the blind box "${box.title}" on the metaid.market NFT market: ${box.unitPrice} ${currency.symbol} per draw, ${price?.total ?? '?'} ${currency.symbol} in total (a ${feePct} platform fee is included; miner fees extra)? The NFTs are drawn at random and delivered by the market once the payment is on chain.`,
            details: {
              market: 'metaid.market/nft',
              blindBoxId: box.id,
              blindBoxTitle: box.title,
              drawCount,
              unitPrice: `${box.unitPrice} ${currency.symbol}`,
              platformFeeIncluded: feePct,
              total: `${price?.total ?? '?'} ${currency.symbol}`,
            },
          });
          if (!approved) {
            return textResult('The draw was cancelled by the owner (no transaction signed or broadcast).');
          }

          // Pin the exact currency, payout address, fee rate and total the owner
          // just approved so a server-side swap in between is refused.
          const receipt = await control.drawBlindbox({
            metabotId,
            boxId: box.id,
            drawCount,
            maxTotal: price.total,
            expectedCurrencyKey: currency.key,
            ...(box.payoutAddress ? { expectedPayoutAddress: box.payoutAddress } : {}),
            expectedSaleFeeBps: box.saleFeeBps,
          });
          const won = receipt.wonItems.map((item) => item.name || `#${item.tokenIndex ?? '?'}`).join(', ');
          const lines = [
            `Drew ${receipt.drawCount} from "${receipt.boxTitle}" for ${receipt.total} ${currency.symbol} · ${receipt.status}${won ? ` · won: ${won}` : ''} · txids=${receipt.txids.join(', ') || '(none)'}`,
          ];
          if (receipt.note) lines.push(receipt.note);
          lines.push('Include the ```nft-market-receipt-card block verbatim in your reply.');
          return cardResult(lines.join('\n'), formatNftMarketReceiptCardFence(buildBlindboxDrawReceiptCardData(receipt)));
        } catch (err) {
          return fail('nft_blindbox_draw', err);
        }
      },
    ),
  ];
}
