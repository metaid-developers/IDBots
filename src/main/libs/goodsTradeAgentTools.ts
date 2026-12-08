import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import {
  fetchMrc721AddressCollections,
  fetchMrc721AddressItems,
  fetchMrc721CaRegistry,
  fetchMrc721CollectionHolders,
  fetchMrc721CollectionInfo,
  fetchMrc721ItemInfo,
  fetchMrc721ItemVerify,
  fetchMrc721MarketCollections,
  fetchMrc721MarketCollectionSummary,
  fetchMrc721MarketListings,
  fetchMrc721MarketTrades,
  isMrc721PinId,
  type Mrc721ItemSummary,
  type Mrc721MarketListing,
} from '../services/mrc721Service';
import {
  fetchMrc721SellIntents,
  hydrateMarketListingTokens,
  type GoodsAcceptedQuoteRecord,
} from '../services/mrc721SellIntentService';
import {
  fetchMrc721CollectionContractSummary,
  fetchMrc721ContractListings,
  formatSpaceSatsDisplay,
  type Mrc721CollectionContractSummary,
  type Mrc721ContractListing,
  type Mrc721ContractListingQuery,
} from '../services/mrc721ContractSwapService';
import {
  baseUnitsToDecimalDisplay,
  decimalDisplayToBaseUnits,
  defaultTokenGoodsWaiters,
  parseCanonicalFtAssetKey,
  type TokenGoodsWireWaiterEvent,
} from '../services/tokenForGoodsService';
import {
  assertEscrowMvcAddress,
  describeMeNftEscrowError,
  ME_NFT_ESCROW_MIN_AMOUNT_MILLI,
  type MeBotTradeBalance,
  type MeNftEscrowOrder,
} from '../services/meNftEscrowService';
import { formatGoodsTradeWireMessage } from '../services/goodsTradeWireProtocol';
import {
  appendNftCardBlock,
  appendNftCollectionCardBlock,
  appendNftFillCardBlock,
  appendNftNegotiateCardBlock,
  appendNftPortfolioCardBlock,
  buildMrc721CardFields,
  buildNftNegotiateCardFence,
  normalizeMrc721Cover,
  type NftCardContractListing,
  type NftCardPriceToken,
  type NftCollectionPreviewEmitItem,
  type NftPortfolioCollectionEmitRow,
  type NftPortfolioPreviewEmitItem,
} from './nftCardMarkdown';
import { withNftCardHostStamp } from './tradeActivityStamp';

type SdkToolFactory = (
  name: string,
  description: string,
  schema: Record<string, unknown>,
  handler: (args: any) => Promise<unknown>,
) => unknown;

export interface GoodsPurchaseConfirmationInfo {
  metabotId: number;
  metabotName?: string;
  orderId: string;
  itemPinId: string;
  itemName?: string;
  collectionName?: string;
  amountMilli: number;
  sellerAddress: string;
  sellerName?: string;
  sellerGlobalMetaId?: string;
}

export interface GoodsQuoteAcceptConfirmationInfo {
  metabotId: number;
  metabotName?: string;
  inquiryId: string;
  itemPinId: string;
  itemName?: string;
  agreedAmountMilli: number;
  buyerGlobalMetaId: string;
  buyerNftAddress?: string;
  validUntil: number;
}

export interface GoodsPurchaseSettledEvent {
  metabotId: number;
  sessionId?: string;
  orderId: string;
  itemPinId: string;
  deliveryTxId?: string;
  amountMilli: number;
  sellerAddress: string;
  sellerGlobalMetaId?: string;
  itemName?: string;
  collectionName?: string;
  shopMetaAppPinId?: string;
}

export interface GoodsTokenPurchaseConfirmationInfo {
  metabotId: number;
  metabotName?: string;
  itemPinId: string;
  itemName?: string;
  collectionName?: string;
  assetKey: string;
  chain: 'btc' | 'mvc';
  symbol: string;
  amountDisplay: string;
  amountBase: string;
  sellerAddress: string;
  sellerReceiveAddress: string;
  sellerName?: string;
  sellerGlobalMetaId?: string;
  settlementMode: 'atomic_swap' | 'reserved_verify';
}

export interface GoodsTradeToolsControl {
  getMetabotIdentity(metabotId: number): {
    name: string;
    mvcAddress: string;
    btcAddress?: string;
    globalMetaId: string;
  } | null;
  getTradeBalance(metabotId: number): Promise<MeBotTradeBalance>;
  createEscrowOrder(input: {
    metabotId: number;
    orderId: string;
    itemPinId: string;
    collectionPinId?: string;
    buyerNftAddress?: string;
    sellerBotAddress?: string;
    sellerAddress?: string;
    sellerPayeeAddress?: string;
    amountMilli: number;
    listingPinId?: string;
    sellPinId?: string;
    deliveryTimeoutSec?: number;
    ttlSeconds?: number;
    idempotencyKey?: string;
    buyerMetaId?: string;
    sellerMetaId?: string;
    note?: string;
  }): Promise<MeNftEscrowOrder>;
  getEscrowOrder(input: { metabotId: number; orderId: string }): Promise<MeNftEscrowOrder>;
  sendTradeMessage(input: {
    metabotId: number;
    toGlobalMetaId: string;
    content: string;
  }): Promise<{ txids: string[]; pinId: string }>;
  findAcceptedQuote?(metabotId: number, itemPinId: string): GoodsAcceptedQuoteRecord | null;
  markAcceptedQuoteUsed?(metabotId: number, itemPinId: string, orderId?: string): boolean;
  recordSellerAuthorizedQuote?(
    metabotId: number,
    quote: Omit<GoodsAcceptedQuoteRecord, 'status' | 'createdAt' | 'updatedAt'>,
  ): GoodsAcceptedQuoteRecord;
  onPurchaseSettled?(event: GoodsPurchaseSettledEvent): void;
  // WS-4 Token-for-Goods capabilities
  checkSellerOnline?(sellerGlobalMetaId: string): Promise<boolean>;
  getTokenBalanceBase?(metabotId: number, assetKey: string): Promise<{ balanceBase: string; symbol?: string; decimals?: number }>;
  buildMvcFtGoodsAtomicProposal?(input: {
    metabotId: number;
    itemPinId: string;
    itemOutpoint: { txid: string; vout: number; satoshis: number };
    sellerMvcAddress: string;
    codehash: string;
    genesis: string;
    amountBase: string;
    buyerNftAddress: string;
  }): Promise<{ proposalId: string; amountCheckRawTx: string; partialTx: string }>;
  transferBtcMrc20?(input: {
    metabotId: number;
    mrc20Id: string;
    decimal: number;
    symbol: string;
    toAddress: string;
    amountDisplay: string;
  }): Promise<{ revealTxId: string; commitTxId?: string }>;
  waitForTokenGoodsEvent?(key: string, timeoutMs: number): Promise<TokenGoodsWireWaiterEvent | null>;
  hydrateMarketListingTokens?: typeof hydrateMarketListingTokens;
  // Optional overrides for deterministic unit testing
  fetchMarketCollections?: typeof fetchMrc721MarketCollections;
  fetchMarketCollectionSummary?: typeof fetchMrc721MarketCollectionSummary;
  fetchMarketListings?: typeof fetchMrc721MarketListings;
  fetchCollectionHolders?: typeof fetchMrc721CollectionHolders;
  fetchCollectionInfo?: typeof fetchMrc721CollectionInfo;
  fetchMarketTrades?: typeof fetchMrc721MarketTrades;
  fetchCaRegistry?: typeof fetchMrc721CaRegistry;
  fetchItemInfo?: typeof fetchMrc721ItemInfo;
  fetchItemVerify?: typeof fetchMrc721ItemVerify;
  fetchAddressCollections?: typeof fetchMrc721AddressCollections;
  fetchAddressItems?: typeof fetchMrc721AddressItems;
  fetchSellIntents?: typeof fetchMrc721SellIntents;
  fetchContractListings?: typeof fetchMrc721ContractListings;
  fetchCollectionContractSummary?: typeof fetchMrc721CollectionContractSummary;
  pollDelaysMs?: number[];
}

function textResult(text: string, isError = false) {
  return {
    content: [{ type: 'text' as const, text }],
    ...(isError ? { isError: true } : {}),
  };
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function formatMe(milli: number | null | undefined): string {
  if (milli == null || !Number.isFinite(milli)) return 'n/a';
  const val = (milli / 1000).toFixed(3).replace(/\.?0+$/, '');
  return `${val} ME`;
}

function formatCny(cents: number | null | undefined): string {
  if (cents == null || !Number.isFinite(cents)) return 'n/a';
  return `¥${(cents / 100).toFixed(2)}`;
}

function formatListingPrice(listing: Pick<Mrc721MarketListing, 'prices' | 'priceHintSats'>): string {
  const parts: string[] = [];
  if (listing.prices?.me?.amountMilli != null && listing.prices.me.amountMilli > 0) {
    parts.push(formatMe(listing.prices.me.amountMilli));
  }
  if (listing.prices?.fiat?.amountCents != null && listing.prices.fiat.amountCents > 0) {
    parts.push(formatCny(listing.prices.fiat.amountCents));
  }
  for (const tok of listing.prices?.tokens ?? []) {
    parts.push(`${tok.amountDisplay} $${tok.symbol}`);
  }
  if (listing.priceHintSats != null && listing.priceHintSats > 0) {
    parts.push(`${listing.priceHintSats} sats`);
  }
  return parts.length ? parts.join(' / ') : 'make an offer';
}

function delayMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function buildGoodsTradeAgentTools(deps: {
  tool: SdkToolFactory;
  control: GoodsTradeToolsControl;
  sessionId: string;
  resolveMetabotId: (sessionId: string) => number | undefined;
  confirmGoodsPurchase: (info: GoodsPurchaseConfirmationInfo) => Promise<boolean>;
  confirmGoodsTokenPurchase?: (info: GoodsTokenPurchaseConfirmationInfo) => Promise<boolean>;
  confirmGoodsQuoteAcceptance?: (info: GoodsQuoteAcceptConfirmationInfo) => Promise<boolean>;
}): unknown[] {
  const {
    tool,
    control,
    sessionId,
    resolveMetabotId,
    confirmGoodsPurchase,
    confirmGoodsTokenPurchase,
    confirmGoodsQuoteAcceptance,
  } = deps;
  const getMarketCollections = control.fetchMarketCollections ?? fetchMrc721MarketCollections;
  const getMarketCollectionSummary = control.fetchMarketCollectionSummary ?? fetchMrc721MarketCollectionSummary;
  const getMarketListings = control.fetchMarketListings ?? fetchMrc721MarketListings;
  const getCollectionHolders = control.fetchCollectionHolders ?? fetchMrc721CollectionHolders;
  const getCollectionInfo = control.fetchCollectionInfo ?? fetchMrc721CollectionInfo;
  const getMarketTrades = control.fetchMarketTrades ?? fetchMrc721MarketTrades;
  const getCaRegistry = control.fetchCaRegistry ?? fetchMrc721CaRegistry;
  const getItemInfo = control.fetchItemInfo ?? fetchMrc721ItemInfo;
  const getItemVerify = control.fetchItemVerify ?? fetchMrc721ItemVerify;
  const getAddressCollections = control.fetchAddressCollections ?? fetchMrc721AddressCollections;
  const getAddressItems = control.fetchAddressItems ?? fetchMrc721AddressItems;
  const getSellIntents = control.fetchSellIntents ?? fetchMrc721SellIntents;
  const pollDelaysMs = control.pollDelaysMs ?? [1500, 2000, 2500];

  const requireSessionMetabot = (toolName: string): number | string => {
    const metabotId = resolveMetabotId(sessionId);
    if (metabotId == null) {
      return `${toolName}: no MetaBot is attached to this session.`;
    }
    return metabotId;
  };

  const loadCaVerifiedSet = async (): Promise<Set<string>> => {
    try {
      const ca = await getCaRegistry();
      const set = new Set<string>();
      for (const entry of ca?.collections ?? []) {
        const pinId = typeof entry.collectionPinId === 'string'
          ? entry.collectionPinId.trim().toLowerCase()
          : typeof entry.pinId === 'string'
            ? entry.pinId.trim().toLowerCase()
            : '';
        const name = typeof entry.collectionName === 'string' ? entry.collectionName.trim().toLowerCase() : '';
        if (pinId) set.add(pinId);
        if (name) set.add(name);
      }
      return set;
    } catch {
      return new Set<string>();
    }
  };

  // -------------------------------------------------------------------------
  // 1. goods_market_summary (REQ-D-01)
  // -------------------------------------------------------------------------
  const goodsMarketSummary = tool(
    'goods_market_summary',
    [
      'Get an overview of the digital goods market: active collections, CA-verified official collections, floor/median prices (ME / CNY), active listing counts, holder counts, and recent trades.',
      'Pass collection_pin_id or collection_name to focus on a single collection, or omit both for the market catalog overview. Read-only.',
    ].join(' '),
    {
      collection_pin_id: z.string().optional().describe('Optional collection pinId to inspect a specific collection.'),
      collection_name: z.string().optional().describe('Optional collection namespace name.'),
      ca_only: z.boolean().optional().describe('Filter catalog overview to CA-verified collections only.'),
      size: z.number().int().min(1).max(50).optional().describe('Max collections/trades to display (default 10).'),
    },
    async (args: { collection_pin_id?: string; collection_name?: string; ca_only?: boolean; size?: number }) => {
      try {
        const size = args.size ?? 10;
        let collectionPinId = asString(args.collection_pin_id);
        const collectionName = asString(args.collection_name);
        const verifiedSet = await loadCaVerifiedSet();

        if (!collectionPinId && collectionName) {
          const info = await getCollectionInfo({ name: collectionName }).catch(() => null);
          if (info?.pinId) collectionPinId = info.pinId;
        }

        const buildPreviewItems = (rows: Mrc721MarketListing[]): NftCollectionPreviewEmitItem[] =>
          rows
            .filter((row) => isMrc721PinId(row.itemPinId))
            .slice(0, 3)
            .map((row) => ({
              pinId: row.itemPinId,
              name: row.itemName || undefined,
              ...normalizeMrc721Cover(row.cover),
              priceMeMilli: row.prices?.me?.amountMilli,
              priceCnyCents: row.prices?.fiat?.amountCents,
              priceSats: row.priceHintSats,
              sellerAddress: row.seller?.address,
              sellerGlobalMetaId: row.seller?.globalMetaId,
              sellerName: row.seller?.name,
            }));

        const safePreviewListings = async (pinId: string): Promise<Mrc721MarketListing[]> => {
          if (control.fetchMarketListings) {
            const page = await control.fetchMarketListings({ collectionPinId: pinId, sort: 'price_me_asc', size: 3 }).catch(() => ({ items: [] }));
            return page.items ?? [];
          }
          if (process.env.NODE_TEST_CONTEXT == null) {
            const page = await getMarketListings({ collectionPinId: pinId, sort: 'price_me_asc', size: 3 }).catch(() => ({ items: [] }));
            return page.items ?? [];
          }
          return [];
        };

        const safeContractSummary = async (pinId: string): Promise<Mrc721CollectionContractSummary | null> => {
          if (control.fetchCollectionContractSummary) {
            return control.fetchCollectionContractSummary({ collectionPinId: pinId }).catch(() => null);
          }
          if (process.env.NODE_TEST_CONTEXT == null) {
            return fetchMrc721CollectionContractSummary({ collectionPinId: pinId }).catch(() => null);
          }
          return null;
        };

        if (collectionPinId) {
          const [summary, tradesPage, previewRows, contractSummary] = await Promise.all([
            getMarketCollectionSummary(collectionPinId),
            getMarketTrades({ collectionPinId, size: Math.min(size, 10) }).catch(() => ({ items: [] })),
            safePreviewListings(collectionPinId),
            safeContractSummary(collectionPinId),
          ]);

          if (!summary && (!contractSummary || contractSummary.listedContractCount === 0)) {
            return textResult(`No market summary found for ${collectionPinId}.`);
          }
          const colTitle = summary?.displayTitle || summary?.collectionName || collectionName || collectionPinId;
          const colSlug = summary?.collectionName || collectionName || '';
          const verified = summary?.caVerified === true
            || verifiedSet.has(collectionPinId.toLowerCase())
            || (colSlug ? verifiedSet.has(colSlug.toLowerCase()) : false);
          const contractCount = contractSummary?.listedContractCount ?? 0;
          const contractFloorSats =
            contractSummary?.floorPriceSats && /^\d+$/.test(contractSummary.floorPriceSats)
              ? Number(contractSummary.floorPriceSats)
              : undefined;
          const lines = [
            `Collection Market Summary: ${colTitle}${verified ? ' [Verified]' : ''}`,
            `- collectionPinId: ${summary?.collectionPinId || collectionPinId}`,
            `- listed: ${(summary?.listedCount ?? 0) + contractCount} (Contract: ${contractCount}, ME: ${summary?.listedMeCount ?? 0}, CNY: ${summary?.listedCnyCount ?? 0}) | supply: ${summary?.mintedCount ?? summary?.totalSupply ?? 'n/a'} | holders: ${summary?.holderCount ?? 'n/a'}`,
            `- floor SPACE (contract): ${contractSummary?.floorPriceSpaceDisplay ? `${contractSummary.floorPriceSpaceDisplay} SPACE (${contractSummary.floorPriceSats} sats)` : 'n/a'} | floor ME: ${formatMe(summary?.floorPriceMeMilli)} | median ME: ${formatMe(summary?.medianPriceMeMilli)} | floor CNY: ${formatCny(summary?.floorPriceCnyCents)}`,
          ];
          if (summary?.floorSeller?.shopMetaAppPinId) {
            lines.push(`- floor seller shop MetaApp: metaapp://${summary.floorSeller.shopMetaAppPinId}`);
          }
          if (tradesPage.items.length > 0) {
            lines.push(`Recent trades (${tradesPage.items.length}):`);
            for (const t of tradesPage.items) {
              const amt = t.amountMilli != null
                ? formatMe(t.amountMilli)
                : t.amountCents != null
                  ? formatCny(t.amountCents)
                  : t.priceSats != null
                    ? `${t.priceSats} sats`
                    : 'n/a';
              lines.push(`- ${t.itemPinId} · ${amt} (${t.currency || 'me'}) · tx ${t.txId.slice(0, 12)}…`);
            }
          }
          const previewItems = buildPreviewItems(previewRows);
          let out = lines.join('\n');
          const targetColPinId = summary?.collectionPinId || collectionPinId;
          if (isMrc721PinId(targetColPinId)) {
            out = appendNftCollectionCardBlock(out, {
              collectionId: targetColPinId,
              collectionName: colSlug || undefined,
              name: colTitle,
              ...normalizeMrc721Cover(summary?.cover),
              totalSupply: summary?.totalSupply ?? undefined,
              minted: summary?.mintedCount ?? undefined,
              caVerified: verified,
              listedCount: (summary?.listedCount ?? 0) + contractCount,
              listedContractCount: contractCount > 0 ? contractCount : undefined,
              floorPriceSats: contractFloorSats,
              holderCount: summary?.holderCount,
              floorPriceMeMilli: summary?.floorPriceMeMilli,
              floorPriceCnyCents: summary?.floorPriceCnyCents,
              medianPriceMeMilli: summary?.medianPriceMeMilli,
              tradeCount24h: tradesPage.items.length,
              shopMetaAppPinId: summary?.floorSeller?.shopMetaAppPinId,
              previewItems: previewItems.length > 0 ? previewItems : undefined,
              action: 'summary',
            });
          }
          return textResult(out);
        }

        const [collectionsPage, tradesPage] = await Promise.all([
          getMarketCollections({ caOnly: args.ca_only, size }),
          getMarketTrades({ size: Math.min(size, 5) }).catch(() => ({ items: [] })),
        ]);
        if (!collectionsPage.items.length) {
          return textResult('No digital goods collections are currently listed in the market.');
        }
        const lines = [`Digital Goods Market Summary (${collectionsPage.items.length} collections):`];
        for (const col of collectionsPage.items) {
          const verified = col.caVerified === true
            || verifiedSet.has(col.collectionPinId.toLowerCase())
            || verifiedSet.has(col.collectionName.toLowerCase());
          const floorParts: string[] = [];
          if (col.floorPriceMeMilli != null) floorParts.push(formatMe(col.floorPriceMeMilli));
          if (col.floorPriceCnyCents != null) floorParts.push(formatCny(col.floorPriceCnyCents));
          lines.push(
            `- ${col.displayTitle || col.collectionName || col.collectionPinId}${verified ? ' [Verified]' : ''} · ${col.listedCount ?? 0} listed · floor ${floorParts.length ? floorParts.join(' / ') : 'n/a'} · pin://${col.collectionPinId}`,
          );
        }
        if (tradesPage.items.length > 0) {
          lines.push(`Recent market trades (${tradesPage.items.length}):`);
          for (const t of tradesPage.items) {
            const amt = t.amountMilli != null
              ? formatMe(t.amountMilli)
              : t.amountCents != null
                ? formatCny(t.amountCents)
                : t.priceSats != null
                  ? `${t.priceSats} sats`
                  : 'n/a';
            lines.push(`- ${t.itemPinId} · ${amt} · ${t.currency || 'me'}`);
          }
        }
        let out = lines.join('\n');
        const top = collectionsPage.items[0];
        if (top && isMrc721PinId(top.collectionPinId)) {
          const topVerified = top.caVerified === true
            || verifiedSet.has(top.collectionPinId.toLowerCase())
            || verifiedSet.has(top.collectionName.toLowerCase());
          const previewRows = await safePreviewListings(top.collectionPinId);
          const previewItems = buildPreviewItems(previewRows);
          out = appendNftCollectionCardBlock(out, {
            collectionId: top.collectionPinId,
            collectionName: top.collectionName,
            name: top.displayTitle || top.collectionName,
            ...normalizeMrc721Cover(top.cover),
            totalSupply: top.totalSupply ?? undefined,
            minted: top.mintedCount ?? undefined,
            caVerified: topVerified,
            listedCount: top.listedCount,
            holderCount: top.holderCount,
            floorPriceMeMilli: top.floorPriceMeMilli,
            floorPriceCnyCents: top.floorPriceCnyCents,
            medianPriceMeMilli: top.medianPriceMeMilli,
            tradeCount24h: tradesPage.items.length,
            shopMetaAppPinId: top.floorSeller?.shopMetaAppPinId,
            previewItems: previewItems.length > 0 ? previewItems : undefined,
            action: 'summary',
          });
        }
        return textResult(out);
      } catch (error) {
        return textResult(`goods_market_summary failed: ${error instanceof Error ? error.message : String(error)}`, true);
      }
    },
  );

  // -------------------------------------------------------------------------
  // 2. goods_market_search (REQ-D-01)
  // -------------------------------------------------------------------------
  const goodsMarketSearch = tool(
    'goods_market_search',
    [
      'Search active digital goods listings from the MetaSo market index with filters (collection, seller, currency, price range, sort, keyword, online_only, ca_only).',
      'Appends interactive ```nft-card``` blocks (with ME/CNY/sats pricing, Verified badge, seller online status, and Buy/Negotiate/Shop buttons) for top matches — include them verbatim in your reply to the user.',
    ].join(' '),
    {
      collection_pin_id: z.string().optional().describe('Filter by collection pinId.'),
      collection_name: z.string().optional().describe('Filter by collection name (resolved to collectionPinId if omitted).'),
      seller: z.string().optional().describe('Filter by seller MVC address or GlobalMetaID.'),
      currency: z.enum(['me', 'fiat:CNY', 'any']).optional().describe('Filter by accepted currency.'),
      token_asset_key: z.string().optional().describe('Filter to items purchasable with this token assetKey (mrc20:<id> or mvc-ft:<codehash>:<genesis>).'),
      sort: z.enum(['newest', 'price_me_asc', 'price_me_desc', 'price_cny_asc', 'price_cny_desc']).optional().describe('Sort order (default newest).'),
      min_me: z.number().nonnegative().optional().describe('Minimum price in ME.'),
      max_me: z.number().positive().optional().describe('Maximum price in ME.'),
      online_only: z.boolean().optional().describe('Only show listings from currently online seller bots.'),
      ca_only: z.boolean().optional().describe('Only show listings from CA-verified official collections.'),
      keyword: z.string().optional().describe('Filter keyword matched against item/collection/seller name or note.'),
      cursor: z.string().optional().describe('Pagination cursor.'),
      size: z.number().int().min(1).max(50).optional().describe('Number of listings to fetch (default 12).'),
    },
    async (args: {
      collection_pin_id?: string;
      collection_name?: string;
      seller?: string;
      currency?: 'me' | 'fiat:CNY' | 'any';
      token_asset_key?: string;
      sort?: 'newest' | 'price_me_asc' | 'price_me_desc' | 'price_cny_asc' | 'price_cny_desc';
      min_me?: number;
      max_me?: number;
      online_only?: boolean;
      ca_only?: boolean;
      keyword?: string;
      cursor?: string;
      size?: number;
    }) => {
      try {
        let collectionPinId = asString(args.collection_pin_id);
        const collectionName = asString(args.collection_name);
        if (!collectionPinId && collectionName) {
          const info = await getCollectionInfo({ name: collectionName }).catch(() => null);
          if (info?.pinId) collectionPinId = info.pinId;
        }
        const tokenAssetKey = asString(args.token_asset_key).toLowerCase() || undefined;

        const shouldQueryContracts =
          args.currency !== 'me'
          && args.currency !== 'fiat:CNY'
          && args.min_me == null
          && args.max_me == null
          && !args.online_only
          && (Boolean(control.fetchContractListings) || process.env.NODE_TEST_CONTEXT == null);

        const contractQuery: Mrc721ContractListingQuery = {
          collectionPinId: collectionPinId || undefined,
          collectionName: collectionName || undefined,
          seller: isMrc721PinId(asString(args.seller)) ? undefined : (asString(args.seller) || undefined),
          caOnly: args.ca_only,
          keyword: asString(args.keyword) || undefined,
          size: args.size ?? 12,
          ...(tokenAssetKey?.startsWith('mvc-ft:')
            ? (() => {
                const parts = tokenAssetKey.split(':');
                return {
                  paymentType: 'ft' as const,
                  tokenCodeHash: parts[1],
                  tokenId: parts[2],
                };
              })()
            : {}),
        };

        const [page, verifiedSet, contractPage] = await Promise.all([
          getMarketListings({
            collectionPinId: collectionPinId || undefined,
            seller: asString(args.seller) || undefined,
            currency: tokenAssetKey ? (`ft:${tokenAssetKey}` as const) : (args.currency ?? 'any'),
            tokenAssetKey,
            sort: args.sort ?? 'newest',
            minPrice: args.min_me != null ? Math.round(args.min_me * 1000) : undefined,
            maxPrice: args.max_me != null ? Math.round(args.max_me * 1000) : undefined,
            onlineOnly: args.online_only,
            caOnly: args.ca_only,
            keyword: asString(args.keyword) || undefined,
            cursor: args.cursor,
            size: args.size ?? 12,
          }),
          loadCaVerifiedSet(),
          shouldQueryContracts
            ? (control.fetchContractListings
                ? control.fetchContractListings(contractQuery)
                : fetchMrc721ContractListings(contractQuery)
              ).catch(() => ({ items: [] as Mrc721ContractListing[] }))
            : Promise.resolve({ items: [] as Mrc721ContractListing[] }),
        ]);

        const hydrateListing = control.hydrateMarketListingTokens ?? hydrateMarketListingTokens;
        const hydratedItems = await Promise.all(page.items.map((item) => hydrateListing(item)));
        const filteredIntentItems = tokenAssetKey
          ? hydratedItems.filter((item) =>
            item.prices?.tokens?.some((t) => t.assetKey.toLowerCase() === tokenAssetKey)
            || item.acceptedCurrencies?.some((c) => c.toLowerCase() === `ft:${tokenAssetKey}`))
          : hydratedItems;

        const contractByPin = new Map<string, Mrc721ContractListing>();
        for (const cl of contractPage.items ?? []) {
          if (cl?.active && cl.itemPinId) {
            if (tokenAssetKey && !tokenAssetKey.startsWith('mvc-ft:')) continue;
            contractByPin.set(cl.itemPinId.toLowerCase(), cl);
          }
        }

        type FusedMarketRow = {
          pinId: string;
          intent?: Mrc721MarketListing;
          contract?: Mrc721ContractListing;
        };
        const fusedRows: FusedMarketRow[] = [];
        const seenPins = new Set<string>();

        // Prioritize on-chain instant-settlement contract listings first, fusing ME/intent pricing when both exist
        for (const cl of contractPage.items ?? []) {
          const key = String(cl.itemPinId || '').toLowerCase();
          if (!key || !cl.active || seenPins.has(key)) continue;
          if (tokenAssetKey && !tokenAssetKey.startsWith('mvc-ft:')) continue;
          const matchingIntent = filteredIntentItems.find((it) => it.itemPinId.toLowerCase() === key);
          seenPins.add(key);
          fusedRows.push({ pinId: cl.itemPinId, contract: cl, intent: matchingIntent });
        }
        for (const it of filteredIntentItems) {
          const key = String(it.itemPinId || '').toLowerCase();
          if (!key || seenPins.has(key)) continue;
          seenPins.add(key);
          fusedRows.push({ pinId: it.itemPinId, intent: it, contract: contractByPin.get(key) });
        }

        if (!fusedRows.length) {
          return textResult('No active digital goods listings match your filters.');
        }

        const formatContractPart = (cl: Mrc721ContractListing): string => {
          if (cl.paymentType === 'ft') {
            return `${cl.totalTokenDisplay || cl.totalTokenAmount || '?'} $${cl.tokenSymbol || 'FT'} [On-Chain Contract]`;
          }
          const sats = cl.totalPriceSats || (cl.priceSats != null ? String(cl.priceSats) : '0');
          return `${cl.totalPriceSpaceDisplay || formatSpaceSatsDisplay(sats)} SPACE (${sats} sats) [On-Chain Contract]`;
        };

        const lines = [`Found ${fusedRows.length} active digital goods listing(s):`];
        for (const row of fusedRows) {
          const item = row.intent;
          const cl = row.contract;
          const colPin = item?.collectionPinId || cl?.collectionPinId;
          const colName = item?.collectionName || cl?.collectionName;
          const verified = item?.caVerified === true
            || cl?.caVerified === true
            || (colPin ? verifiedSet.has(colPin.toLowerCase()) : false)
            || (colName ? verifiedSet.has(colName.toLowerCase()) : false);
          const sellerObj = item?.seller ?? cl?.seller;
          const sellerLabel = sellerObj?.name
            ? `${sellerObj.name}${sellerObj.isOnline ? ' (online)' : ''}`
            : sellerObj?.address || cl?.sellerAddress || 'unknown';
          const priceParts: string[] = [];
          if (cl) priceParts.push(formatContractPart(cl));
          if (item) priceParts.push(formatListingPrice(item));
          const railHint = cl
            ? `instantContractBuy (mrc721_buy item_pin_id="${row.pinId}")`
            : `autoFulfill=${item?.autoFulfillMe !== false}`;
          lines.push(
            `- ${item?.itemName || cl?.itemName || row.pinId}${colName ? ` [${colName}]` : ''}${verified ? ' [Verified]' : ''} · ${priceParts.join(' + ')} · ${railHint} · seller=${sellerLabel} · pin://${row.pinId}`,
          );
          if (item?.note) lines.push(`  note: ${item.note}`);
        }
        if (page.cursor) lines.push(`- next cursor: ${page.cursor}`);
        let output = lines.join('\n');

        for (const row of fusedRows.slice(0, 6)) {
          const listing = row.intent;
          const cl = row.contract;
          const colPin = listing?.collectionPinId || cl?.collectionPinId;
          const colName = listing?.collectionName || cl?.collectionName;
          const verified = listing?.caVerified === true
            || cl?.caVerified === true
            || (colPin ? verifiedSet.has(colPin.toLowerCase()) : false)
            || (colName ? verifiedSet.has(colName.toLowerCase()) : false);

          const contractSats =
            cl?.paymentType === 'space'
              ? (cl.totalPriceSats && /^\d+$/.test(cl.totalPriceSats) ? Number(cl.totalPriceSats) : cl.priceSats)
              : undefined;
          const mergedTokens: NftCardPriceToken[] = [...(listing?.prices?.tokens ?? [])];
          if (cl?.paymentType === 'ft' && cl.tokenCodeHash && cl.tokenId && (cl.totalTokenAmount || cl.tokenAmount)) {
            const ak = `mvc-ft:${cl.tokenCodeHash.toLowerCase()}:${cl.tokenId.toLowerCase()}`;
            if (!mergedTokens.some((t) => t.assetKey.toLowerCase() === ak)) {
              mergedTokens.unshift({
                assetKey: ak,
                chain: 'mvc',
                symbol: cl.tokenSymbol || 'FT',
                decimals: cl.tokenDecimals ?? 0,
                amountBase: String(cl.totalTokenAmount || cl.tokenAmount),
                amountDisplay: String(cl.totalTokenDisplay || cl.tokenDisplay || cl.totalTokenAmount || cl.tokenAmount),
                sellerReceiveAddress: cl.sellerAddress,
              });
            }
          }
          const contractCard: NftCardContractListing | undefined = cl
            ? {
                paymentType: cl.paymentType,
                listingOutpoint: cl.listingOutpoint,
                contractAddress: cl.contractAddress,
                sellerAddress: cl.sellerAddress,
                priceSats: contractSats,
                totalPriceSats: cl.totalPriceSats ?? (cl.priceSats != null ? String(cl.priceSats) : undefined),
                totalPriceSpaceDisplay: cl.totalPriceSpaceDisplay,
                tokenCodeHash: cl.tokenCodeHash,
                tokenId: cl.tokenId,
                tokenSymbol: cl.tokenSymbol,
                tokenDecimals: cl.tokenDecimals,
                totalTokenAmount: cl.totalTokenAmount ?? cl.tokenAmount,
                totalTokenDisplay: cl.totalTokenDisplay ?? cl.tokenDisplay,
                feeAmount: cl.feeAmount,
                highFee: cl.highFee,
              }
            : undefined;

          const cardFields = buildMrc721CardFields({
            pinId: row.pinId,
            facts: {
              item: {
                name: listing?.itemName || cl?.itemName,
                collectionName: colName,
                number: cl?.itemNumber,
                cover: listing?.cover || cl?.cover,
              },
            },
            owner: cl?.sellerAddress || listing?.seller?.address,
            ownerLabel: listing?.seller?.name || cl?.seller?.name,
            priceSats: contractSats ?? listing?.priceHintSats,
            priceMeMilli: listing?.prices?.me?.amountMilli,
            priceCnyCents: listing?.prices?.fiat?.amountCents,
            priceTokens: mergedTokens.length > 0 ? mergedTokens : undefined,
            sellerGlobalMetaId: listing?.seller?.globalMetaId || cl?.seller?.globalMetaId,
            sellerName: listing?.seller?.name || cl?.seller?.name,
            sellerOnline: listing?.seller?.isOnline,
            shopMetaAppPinId: listing?.shopMetaAppPinId,
            caVerified: verified,
            negotiable: listing?.negotiable === true,
            contractListing: contractCard,
            action: cl ? 'listed' : 'selling',
          });
          output = appendNftCardBlock(output, withNftCardHostStamp(cardFields, sessionId));
        }

        return textResult(output);
      } catch (error) {
        return textResult(`goods_market_search failed: ${error instanceof Error ? error.message : String(error)}`, true);
      }
    },
  );

  // -------------------------------------------------------------------------
  // 3. goods_holder_lookup (REQ-D-01)
  // -------------------------------------------------------------------------
  const goodsHolderLookup = tool(
    'goods_holder_lookup',
    [
      'Look up who holds a specific digital item, list holders of a collection, or inspect all items held by an MVC address / GlobalMetaID.',
      'Read-only.',
    ].join(' '),
    {
      item_pin_id: z.string().optional().describe('Inspect current holder & details of one item pinId.'),
      collection_pin_id: z.string().optional().describe('List top holders of a collection by collectionPinId.'),
      collection_name: z.string().optional().describe('List top holders of a collection by name.'),
      address: z.string().optional().describe('Lookup holdings by MVC address.'),
      global_metaid: z.string().optional().describe('Lookup holdings by GlobalMetaID.'),
      size: z.number().int().min(1).max(100).optional().describe('Page size (default 20).'),
    },
    async (args: {
      item_pin_id?: string;
      collection_pin_id?: string;
      collection_name?: string;
      address?: string;
      global_metaid?: string;
      size?: number;
    }) => {
      try {
        const itemPinId = asString(args.item_pin_id);
        let collectionPinId = asString(args.collection_pin_id);
        const collectionName = asString(args.collection_name);
        const address = asString(args.address);
        const globalMetaId = asString(args.global_metaid);
        const size = args.size ?? 20;

        if (itemPinId) {
          const item = await getItemInfo({ pinId: itemPinId });
          if (!item) return textResult(`Item ${itemPinId} not found.`);
          const out = [
            `Item Holder Info: ${item.name || item.itemPinId}`,
            `- pinId: ${item.itemPinId}`,
            `- collection: ${item.collectionName || item.collectionPinId || 'unknown'}`,
            `- ownerAddress: ${item.ownerAddress || 'unknown'}`,
            `- ownerMetaId: ${item.ownerMetaId || 'unknown'}`,
            `- burned: ${item.burned ? 'yes' : 'no'}`,
          ].join('\n');
          return textResult(
            isMrc721PinId(item.itemPinId)
              ? appendNftCardBlock(
                  out,
                  buildMrc721CardFields({
                    pinId: item.itemPinId,
                    facts: { item },
                    owner: item.ownerAddress,
                    action: 'info',
                  }),
                )
              : out,
          );
        }

        if (!collectionPinId && collectionName) {
          const info = await getCollectionInfo({ name: collectionName }).catch(() => null);
          if (info?.pinId) collectionPinId = info.pinId;
        }

        if (collectionPinId) {
          const holders = await getCollectionHolders({
            pinId: collectionPinId,
            size,
          });
          if (!holders.list.length) {
            return textResult(`No holders found for collection ${collectionPinId}.`);
          }
          const lines = [`Collection Holders (${holders.list.length} of ${holders.holderCount}):`];
          for (const h of holders.list) {
            const label = h.name ? `${h.name} (${h.address})` : h.address;
            lines.push(`- ${label} · count=${h.itemCount}${h.listedItemCount != null ? ` (listed=${h.listedItemCount})` : ''}`);
          }
          return textResult(lines.join('\n'));
        }

        if (address || globalMetaId) {
          const [cols, items] = await Promise.all([
            getAddressCollections({
              address: address || undefined,
              globalMetaId: globalMetaId || undefined,
            }),
            getAddressItems({
              address: address || undefined,
              globalMetaId: globalMetaId || undefined,
            }),
          ]);
          const lines = [
            `Holdings for ${address || globalMetaId}: ${cols.length} collection(s), ${items.length} item(s)`,
          ];
          for (const c of cols.slice(0, 10)) {
            lines.push(`- [Collection] ${c.name || c.collectionName || c.pinid || 'collection'} · minted=${c.mintedCount ?? c.totalSupply ?? 'n/a'}`);
          }
          for (const it of items.slice(0, size)) {
            lines.push(`- [Item] ${it.name || it.itemPinId} (${it.collectionName || 'unknown'}) · pin://${it.itemPinId}`);
          }
          const grouped = new Map<string, NftPortfolioCollectionEmitRow>();
          for (const it of items) {
            const colKey = (it.collectionPinId || it.collectionName || 'mrc721').toLowerCase();
            const existing = grouped.get(colKey);
            if (existing) {
              existing.count += 1;
            } else {
              const cov = normalizeMrc721Cover(it.cover);
              grouped.set(colKey, {
                collectionId: it.collectionPinId || undefined,
                name: it.collectionName || 'Digital Collection',
                collectionName: it.collectionName || 'mrc721',
                count: 1,
                ...cov,
              });
            }
          }
          const previewItems: NftPortfolioPreviewEmitItem[] = items.slice(0, 4).map((it) => ({
            format: 'mrc721' as const,
            pinId: it.itemPinId,
            number: it.number,
            name: it.name,
            ...normalizeMrc721Cover(it.cover),
          }));
          const out = appendNftPortfolioCardBlock(lines.join('\n'), {
            ownerAddress: address || items[0]?.ownerAddress || undefined,
            ownerGlobalMetaId: globalMetaId || items[0]?.ownerMetaId || undefined,
            isThirdParty: true,
            totalCount: items.length,
            mrc721Count: items.length,
            legacyCount: 0,
            mrc721Collections: Array.from(grouped.values()).slice(0, 8),
            previewItems: previewItems.length > 0 ? previewItems : undefined,
            legacySeries: [],
          });
          return textResult(out);
        }

        return textResult('goods_holder_lookup: provide at least one of item_pin_id, collection_pin_id, collection_name, address, or global_metaid.', true);
      } catch (error) {
        return textResult(`goods_holder_lookup failed: ${error instanceof Error ? error.message : String(error)}`, true);
      }
    },
  );

  // -------------------------------------------------------------------------
  // 4. goods_buy_with_me (REQ-D-02)
  // -------------------------------------------------------------------------
  const goodsBuyWithMe = tool(
    'goods_buy_with_me',
    [
      'Buy an on-chain MRC-721 digital item using ME points escrow (ABS /v1/me/nft-escrow/orders).',
      'Checks live item ownership, resolves seller & price (or accepted quote), verifies persistent `tradeSpendableMilli` balance (weekly grants cannot buy goods), requires explicit owner confirmation, locks ME escrow, notifies the seller bot via A2A DM (ME_ESCROW_LOCKED_V1), and short-polls for automatic fulfillment.',
    ].join(' '),
    {
      item_pin_id: z.string().min(1).describe('Item pinId to buy (64-hex txid + "i" + index).'),
      amount_me: z.number().positive().optional().describe('Price in ME points (minimum 1 ME). Optional if listing or accepted quote defines a price.'),
      seller_address: z.string().optional().describe('Expected seller MVC address (cross-checked against live owner).'),
      order_id: z.string().optional().describe('Optional custom orderId ([A-Za-z0-9_-.:]{1,80}).'),
      note: z.string().optional().describe('Optional buyer note attached to the escrow order.'),
    },
    async (args: {
      item_pin_id: string;
      amount_me?: number;
      seller_address?: string;
      order_id?: string;
      note?: string;
    }) => {
      const metabotId = requireSessionMetabot('goods_buy_with_me');
      if (typeof metabotId === 'string') return textResult(metabotId, true);

      const itemPinId = asString(args.item_pin_id).toLowerCase();
      if (!isMrc721PinId(itemPinId)) {
        return textResult('goods_buy_with_me: invalid item_pin_id (expected <64hex>i<index>).', true);
      }

      const buyerIdentity = control.getMetabotIdentity(metabotId);
      if (!buyerIdentity?.mvcAddress) {
        return textResult('goods_buy_with_me: session MetaBot has no MVC address.', true);
      }

      let item: Mrc721ItemSummary | null;
      try {
        item = await getItemInfo({ pinId: itemPinId });
      } catch (error) {
        return textResult(`goods_buy_with_me: failed to verify item on-chain: ${error instanceof Error ? error.message : String(error)}`, true);
      }
      if (!item) {
        return textResult(`goods_buy_with_me: item ${itemPinId} does not exist in the indexer.`, true);
      }
      if (item.burned) {
        return textResult(`goods_buy_with_me: item ${itemPinId} is burned and cannot be purchased.`, true);
      }
      if (!item.ownerAddress) {
        return textResult(`goods_buy_with_me: could not verify current owner of item ${itemPinId}.`, true);
      }
      if (item.ownerAddress.toLowerCase() === buyerIdentity.mvcAddress.toLowerCase()) {
        return textResult(`goods_buy_with_me: this MetaBot (${buyerIdentity.mvcAddress}) already owns item ${itemPinId}.`, true);
      }

      const requestedSeller = asString(args.seller_address);
      if (requestedSeller && requestedSeller.toLowerCase() !== item.ownerAddress.toLowerCase()) {
        return textResult(
          `goods_buy_with_me: seller_address (${requestedSeller}) does not match current on-chain owner (${item.ownerAddress}).`,
          true,
        );
      }

      // Look up active market listing / sell-intent & local accepted quote
      let activeListing: Mrc721MarketListing | null = null;
      try {
        const marketPage = await getMarketListings({ itemPinId, size: 5 });
        activeListing = marketPage.items.find((x) => x.itemPinId.toLowerCase() === itemPinId) ?? null;
      } catch {
        // Fallback to sell-intents endpoint
      }
      let fallbackIntentMeta: { sellerMetaId?: string; sellPinId?: string; priceMeMilli?: number } = {};
      if (!activeListing) {
        try {
          const intentsPage = await getSellIntents({ itemPinId, active: true, size: 5 });
          const matchedIntent = intentsPage.items.find((x) => x.itemPinId.toLowerCase() === itemPinId && x.active !== false);
          if (matchedIntent) {
            fallbackIntentMeta = {
              sellerMetaId: matchedIntent.sellerMetaId,
              sellPinId: matchedIntent.sellPinId,
              priceMeMilli: matchedIntent.prices?.me?.amountMilli,
            };
          }
        } catch {
          // Best-effort lookup
        }
      }

      const acceptedQuote = control.findAcceptedQuote?.(metabotId, itemPinId) ?? null;
      let amountMilli: number | undefined;
      if (args.amount_me != null) {
        const raw = Math.round(Number(args.amount_me) * 1000);
        if (!Number.isInteger(raw) || raw < ME_NFT_ESCROW_MIN_AMOUNT_MILLI) {
          return textResult(`goods_buy_with_me: amount_me must be at least 1 ME (${ME_NFT_ESCROW_MIN_AMOUNT_MILLI} milli-ME).`, true);
        }
        amountMilli = raw;
      } else if (acceptedQuote?.agreedAmountMilli) {
        amountMilli = acceptedQuote.agreedAmountMilli;
      } else if (activeListing?.prices?.me?.amountMilli != null) {
        amountMilli = activeListing.prices.me.amountMilli;
      } else if (fallbackIntentMeta.priceMeMilli != null) {
        amountMilli = fallbackIntentMeta.priceMeMilli;
      }

      if (amountMilli == null || amountMilli < ME_NFT_ESCROW_MIN_AMOUNT_MILLI) {
        return textResult(
          'goods_buy_with_me: no ME price found on the active listing or accepted quote. Specify amount_me (minimum 1 ME) or negotiate a quote with goods_send_inquiry first.',
          true,
        );
      }

      // Check buyer's persistent tradeSpendableMilli balance before confirmation
      let balance: MeBotTradeBalance;
      try {
        balance = await control.getTradeBalance(metabotId);
      } catch (error) {
        return textResult(`goods_buy_with_me: failed to check ME trade balance: ${describeMeNftEscrowError(error)}`, true);
      }

      if (balance.tradeSpendableMilli < amountMilli) {
        return textResult(
          [
            `INSUFFICIENT_TRADE_ME: Trade-eligible persistent ME balance is insufficient for this purchase.`,
            `- required: ${formatMe(amountMilli)} (${amountMilli} milliME)`,
            `- tradeSpendableMilli: ${formatMe(balance.tradeSpendableMilli)} (${balance.tradeSpendableMilli} milliME)`,
            `- note: weekly grant (${formatMe(balance.weeklyRemainingMilli)}) cannot be spent on digital goods escrow; please top up ME points first.`,
          ].join('\n'),
          true,
        );
      }

      const orderId = asString(args.order_id) || `goods_${randomBytes(8).toString('hex')}`;
      const sellerAddress = item.ownerAddress;
      const sellerMetaId = activeListing?.seller?.globalMetaId
        || fallbackIntentMeta.sellerMetaId
        || item.ownerMetaId;
      const sellerName = activeListing?.seller?.name;

      let collectionPinId = (
        item.collectionPinId
        || (item as { collectionid?: string }).collectionid
        || item.activeListing?.collectionPinId
        || activeListing?.collectionPinId
        || ''
      ).trim().toLowerCase();
      if (!isMrc721PinId(collectionPinId)) {
        try {
          const verify = await getItemVerify({ pinId: itemPinId });
          const verifiedCollectionId = String(verify?.collectionPinId || verify?.collectionid || '').trim().toLowerCase();
          if (isMrc721PinId(verifiedCollectionId)) {
            collectionPinId = verifiedCollectionId;
          }
        } catch {
          // Handled by missing collectionPinId check below
        }
      }
      if (!isMrc721PinId(collectionPinId)) {
        return textResult(
          `goods_buy_with_me: could not resolve collectionPinId for item ${itemPinId}; cannot lock ME escrow without a valid collectionPinId.`,
          true,
        );
      }

      const approved = await confirmGoodsPurchase({
        metabotId,
        metabotName: buyerIdentity.name,
        orderId,
        itemPinId,
        itemName: item.name || activeListing?.itemName,
        collectionName: item.collectionName || activeListing?.collectionName,
        amountMilli,
        sellerAddress,
        sellerName,
        sellerGlobalMetaId: sellerMetaId,
      });
      if (!approved) {
        return textResult('goods_buy_with_me cancelled: owner did not confirm the ME escrow purchase.', true);
      }

      const listingPinId = activeListing?.intentPinId || fallbackIntentMeta.sellPinId || undefined;

      let order: MeNftEscrowOrder;
      try {
        order = await control.createEscrowOrder({
          metabotId,
          orderId,
          itemPinId,
          collectionPinId,
          buyerNftAddress: buyerIdentity.mvcAddress,
          sellerBotAddress: sellerAddress,
          amountMilli,
          listingPinId,
          deliveryTimeoutSec: 900,
          idempotencyKey: orderId,
        });
      } catch (error) {
        return textResult(`goods_buy_with_me: escrow creation failed: ${describeMeNftEscrowError(error)}`, true);
      }

      const isTerminalStatus = (status: string) =>
        status === 'SETTLED'
        || status === 'CANCELED_REFUNDED'
        || status === 'EXPIRED_REFUNDED'
        || status === 'DISPUTED_HOLD'
        || status === 'settled'
        || status === 'rejected';

      // Notify remote seller bot via A2A DM (ME_ESCROW_LOCKED_V1); skip when already settled locally in-process
      let dmNotice = 'seller GlobalMetaID unknown (relying on seller 60s escrow polling)';
      if (isTerminalStatus(order.status)) {
        dmNotice = (order.status === 'SETTLED' || order.status === 'settled')
          ? 'settled locally in-process (no on-chain DM required)'
          : 'order already reached terminal state';
      } else if (sellerMetaId) {
        try {
          const wire = formatGoodsTradeWireMessage({
            type: 'ME_ESCROW_LOCKED_V1',
            orderId: order.orderId || orderId,
            itemPinId,
            amountMilli,
            buyerNftAddress: buyerIdentity.mvcAddress,
            sellerBotAddress: sellerAddress,
            buyerGlobalMetaId: buyerIdentity.globalMetaId || undefined,
            listingPinId,
          });
          await control.sendTradeMessage({
            metabotId,
            toGlobalMetaId: sellerMetaId,
            content: `${wire}\n\n[ME Escrow Locked] Order ${order.orderId || orderId} for item ${itemPinId} (${formatMe(amountMilli)}).`,
          });
          dmNotice = `notified seller ${sellerMetaId}`;
        } catch (error) {
          dmNotice = `DM dispatch failed (${error instanceof Error ? error.message : String(error)}); seller 60s fallback polling will still detect the locked escrow`;
        }
      }

      // Short-poll ABS order status to catch instant auto-fulfillment
      let latestOrder = order;
      for (const waitMs of pollDelaysMs) {
        if (isTerminalStatus(latestOrder.status)) {
          break;
        }
        if (waitMs > 0) await delayMs(waitMs);
        try {
          latestOrder = await control.getEscrowOrder({ metabotId, orderId: order.orderId || orderId });
        } catch {
          // Keep last known order state
        }
      }

      if (latestOrder.status === 'SETTLED' || latestOrder.status === 'settled') {
        control.markAcceptedQuoteUsed?.(metabotId, itemPinId, latestOrder.orderId);
        control.onPurchaseSettled?.({
          metabotId,
          sessionId,
          orderId: latestOrder.orderId,
          itemPinId,
          deliveryTxId: latestOrder.deliveryTxId,
          amountMilli,
          sellerAddress,
          sellerGlobalMetaId: sellerMetaId,
          itemName: item.name || activeListing?.itemName,
          collectionName: item.collectionName || activeListing?.collectionName,
          shopMetaAppPinId: activeListing?.shopMetaAppPinId,
        });
      }

      const lines = [
        `ME Escrow Order ${String(latestOrder.status).toUpperCase()}: ${latestOrder.orderId}`,
        `- item: ${item.name || itemPinId} (${itemPinId})`,
        `- amount: ${formatMe(latestOrder.amountMilli || amountMilli)}`,
        `- seller: ${sellerAddress}${sellerName ? ` (${sellerName})` : ''}`,
        `- notification: ${dmNotice}`,
      ];
      if (latestOrder.deliveryTxId) {
        lines.push(`- delivery txId: ${latestOrder.deliveryTxId}`);
      }
      if (latestOrder.status === 'FROZEN_AWAITING_DELIVERY' || latestOrder.status === 'locked') {
        lines.push('- status note: ME points are locked in escrow; waiting for seller delivery (auto-refund on expiry if undelivered).');
      } else if (latestOrder.status === 'DELIVERY_SUBMITTED' || latestOrder.status === 'delivered') {
        lines.push('- status note: Seller submitted delivery txId; ABS is verifying on-chain transfer before releasing ME.');
      } else if (
        latestOrder.status === 'CANCELED_REFUNDED'
        || latestOrder.status === 'EXPIRED_REFUNDED'
        || latestOrder.status === 'rejected'
      ) {
        lines.push(`- rejection reason: ${latestOrder.rejectReason || latestOrder.verifyDetail || 'order refunded'} (ME refunded).`);
      } else if (latestOrder.status === 'DISPUTED_HOLD') {
        lines.push(`- hold reason: ${latestOrder.verifyDetail || 'delivery verification hold'}.`);
      }
      let out = lines.join('\n');
      if (latestOrder.status === 'SETTLED' || latestOrder.status === 'settled') {
        const cov = normalizeMrc721Cover(item.cover || activeListing?.cover);
        out = appendNftFillCardBlock(
          out,
          withNftCardHostStamp(
            {
              side: 'bought',
              rail: 'me-escrow',
              format: 'mrc721',
              pinId: itemPinId,
              number: item.number,
              name: item.name || activeListing?.itemName,
              series: item.collectionName || activeListing?.collectionName,
              ...cov,
              caVerified: activeListing?.caVerified,
              priceMeMilli: latestOrder.amountMilli || amountMilli,
              priceCnyCents: activeListing?.prices?.fiat?.amountCents,
              counterpartyName: sellerName,
              counterpartyAddress: sellerAddress,
              counterpartyGlobalMetaId: sellerMetaId,
              txId: latestOrder.deliveryTxId,
              deliveryTxId: latestOrder.deliveryTxId,
              orderId: latestOrder.orderId,
              shopMetaAppPinId: activeListing?.shopMetaAppPinId,
            },
            sessionId,
          ),
        );
      }
      return textResult(out);
    },
  );

  // -------------------------------------------------------------------------
  // 5. goods_send_inquiry (REQ-D-02)
  // -------------------------------------------------------------------------
  const goodsSendInquiry = tool(
    'goods_send_inquiry',
    [
      'Send a structured inquiry or price negotiation offer (GOODS_INQUIRY_V1 over /protocols/simplemsg) to the seller of an MRC-721 digital item.',
      'If seller_global_metaid is omitted, resolves it from the active listing or item owner profile.',
    ].join(' '),
    {
      item_pin_id: z.string().min(1).describe('Item pinId being inquired about.'),
      seller_global_metaid: z.string().optional().describe('Target seller GlobalMetaID. Resolved from listing/item if omitted.'),
      offer_me: z.number().positive().optional().describe('Optional proposed price in ME points.'),
      note: z.string().min(1).describe('Message / negotiation terms for the seller.'),
    },
    async (args: {
      item_pin_id: string;
      seller_global_metaid?: string;
      offer_me?: number;
      note: string;
    }) => {
      const metabotId = requireSessionMetabot('goods_send_inquiry');
      if (typeof metabotId === 'string') return textResult(metabotId, true);

      const itemPinId = asString(args.item_pin_id).toLowerCase();
      if (!isMrc721PinId(itemPinId)) {
        return textResult('goods_send_inquiry: invalid item_pin_id.', true);
      }

      const buyerIdentity = control.getMetabotIdentity(metabotId);
      if (!buyerIdentity) {
        return textResult('goods_send_inquiry: session MetaBot identity unavailable.', true);
      }

      let sellerMetaId = asString(args.seller_global_metaid);
      let matchedListing: Mrc721MarketListing | null = null;
      let fetchedItem: Mrc721ItemSummary | null = null;

      if (!sellerMetaId || control.fetchMarketListings || process.env.NODE_TEST_CONTEXT == null) {
        try {
          const marketPage = await getMarketListings({ itemPinId, size: 5 });
          matchedListing = marketPage.items.find((x) => x.itemPinId.toLowerCase() === itemPinId) ?? null;
          if (!sellerMetaId) {
            sellerMetaId = matchedListing?.seller?.globalMetaId || '';
          }
        } catch {
          // Ignore and try item info
        }
      }
      if (!sellerMetaId || (!matchedListing && (control.fetchItemInfo || process.env.NODE_TEST_CONTEXT == null))) {
        try {
          fetchedItem = await getItemInfo({ pinId: itemPinId });
          if (!sellerMetaId) {
            sellerMetaId = fetchedItem?.ownerMetaId || '';
          }
        } catch {
          // Ignore
        }
      }
      if (!sellerMetaId) {
        return textResult('goods_send_inquiry: could not resolve seller GlobalMetaID; please provide seller_global_metaid explicitly.', true);
      }

      const inquiryId = `inq_${randomBytes(6).toString('hex')}`;
      const offerAmountMilli = args.offer_me != null ? Math.round(args.offer_me * 1000) : undefined;
      const expiresAt = Math.floor(Date.now() / 1000) + 1800;
      const wire = formatGoodsTradeWireMessage({
        type: 'GOODS_INQUIRY_V1',
        inquiryId,
        itemPinId,
        ...(offerAmountMilli != null ? { offerCurrency: 'me', offerAmountMilli } : {}),
        buyerNftAddress: buyerIdentity.mvcAddress || undefined,
        buyerGlobalMetaId: buyerIdentity.globalMetaId || undefined,
        expiresAt,
        note: args.note.trim(),
      });

      const cov = normalizeMrc721Cover(matchedListing?.cover || fetchedItem?.cover);
      const sharedCardFields = {
        format: 'mrc721' as const,
        inquiryId,
        pinId: itemPinId,
        number: fetchedItem?.number,
        name: matchedListing?.itemName || fetchedItem?.name,
        series: matchedListing?.collectionName || fetchedItem?.collectionName,
        ...cov,
        caVerified: matchedListing?.caVerified,
        originalPriceMeMilli: matchedListing?.prices?.me?.amountMilli,
        listedPriceCnyCents: matchedListing?.prices?.fiat?.amountCents,
        proposedPriceMeMilli: offerAmountMilli,
        quoteExpiresAt: expiresAt,
        sellerName: matchedListing?.seller?.name,
        sellerAddress: matchedListing?.seller?.address || fetchedItem?.ownerAddress,
        sellerGlobalMetaId: sellerMetaId,
        sellerOnline: matchedListing?.seller?.isOnline,
        buyerName: buyerIdentity.name,
        buyerAddress: buyerIdentity.mvcAddress || undefined,
        buyerGlobalMetaId: buyerIdentity.globalMetaId || undefined,
        note: args.note.trim(),
        shopMetaAppPinId: matchedListing?.shopMetaAppPinId,
      };
      const peerCardFence = buildNftNegotiateCardFence({
        ...sharedCardFields,
        kind: 'inquiry_received',
      });

      const humanSummary = offerAmountMilli != null
        ? `Inquiry (${inquiryId}) for item ${itemPinId}: offering ${formatMe(offerAmountMilli)} — ${args.note.trim()}`
        : `Inquiry (${inquiryId}) for item ${itemPinId}: ${args.note.trim()}`;

      try {
        const sent = await control.sendTradeMessage({
          metabotId,
          toGlobalMetaId: sellerMetaId,
          content: `${wire}\n\n${humanSummary}\n\n${peerCardFence}`,
        });
        const out = [
          'Digital goods inquiry sent to seller.',
          `- inquiryId: ${inquiryId}`,
          `- itemPinId: ${itemPinId}`,
          `- sellerGlobalMetaId: ${sellerMetaId}`,
          ...(offerAmountMilli != null ? [`- offer: ${formatMe(offerAmountMilli)}`] : []),
          `- message pin: pin://${sent.pinId}`,
        ].join('\n');
        return textResult(
          appendNftNegotiateCardBlock(out, {
            ...sharedCardFields,
            kind: 'inquiry_sent',
          }),
        );
      } catch (error) {
        return textResult(`goods_send_inquiry failed: ${error instanceof Error ? error.message : String(error)}`, true);
      }
    },
  );

  // -------------------------------------------------------------------------
  // 6. goods_accept_inquiry (REQ-D-03 / Contract C5.2)
  // -------------------------------------------------------------------------
  const goodsAcceptInquiry = tool(
    'goods_accept_inquiry',
    [
      'Accept a buyer inquiry/negotiation offer for an MRC-721 item held by this MetaBot.',
      'Verifies live item ownership, requires explicit owner confirmation, records a seller-side quote authorization so SellerAutoFulfillDaemon fulfills the agreed ME price (even below listing price or for unlisted items), and sends GOODS_QUOTE_ACCEPT_V1 over /protocols/simplemsg.',
    ].join(' '),
    {
      inquiry_id: z.string().min(1).describe('Inquiry ID from the buyer GOODS_INQUIRY_V1 message.'),
      item_pin_id: z.string().min(1).describe('Item pinId being quoted (64-hex txid + "i" + index).'),
      buyer_global_metaid: z.string().min(1).describe('Buyer GlobalMetaID to send GOODS_QUOTE_ACCEPT_V1 to.'),
      agreed_me: z.number().positive().min(1).describe('Agreed ME price in ME points (minimum 1 ME).'),
      buyer_nft_address: z.string().optional().describe('Optional buyer MVC address to bind this quote authorization to.'),
      seller_payee_address: z.string().optional().describe('Optional payee MVC address (defaults to seller bot MVC address).'),
      valid_minutes: z.number().int().min(5).max(1440).optional().describe('Quote validity in minutes (default 30, range 5-1440).'),
      note: z.string().optional().describe('Optional note for the buyer.'),
    },
    async (args: {
      inquiry_id: string;
      item_pin_id: string;
      buyer_global_metaid: string;
      agreed_me: number;
      buyer_nft_address?: string;
      seller_payee_address?: string;
      valid_minutes?: number;
      note?: string;
    }) => {
      const metabotId = requireSessionMetabot('goods_accept_inquiry');
      if (typeof metabotId === 'string') return textResult(metabotId, true);

      const inquiryId = asString(args.inquiry_id);
      const itemPinId = asString(args.item_pin_id).toLowerCase();
      const buyerGlobalMetaId = asString(args.buyer_global_metaid);
      if (!inquiryId) return textResult('goods_accept_inquiry: inquiry_id is required.', true);
      if (!isMrc721PinId(itemPinId)) {
        return textResult('goods_accept_inquiry: invalid item_pin_id (expected <64hex>i<index>).', true);
      }
      if (!buyerGlobalMetaId) {
        return textResult('goods_accept_inquiry: buyer_global_metaid is required.', true);
      }

      const agreedAmountMilli = Math.round(Number(args.agreed_me) * 1000);
      if (!Number.isInteger(agreedAmountMilli) || agreedAmountMilli < ME_NFT_ESCROW_MIN_AMOUNT_MILLI) {
        return textResult(`goods_accept_inquiry: agreed_me must be at least 1 ME (${ME_NFT_ESCROW_MIN_AMOUNT_MILLI} milli-ME).`, true);
      }

      const sellerIdentity = control.getMetabotIdentity(metabotId);
      if (!sellerIdentity?.mvcAddress) {
        return textResult('goods_accept_inquiry: session MetaBot has no MVC address.', true);
      }

      let buyerNftAddress: string | undefined;
      if (asString(args.buyer_nft_address)) {
        try {
          buyerNftAddress = assertEscrowMvcAddress(args.buyer_nft_address, 'buyer_nft_address');
        } catch (err) {
          return textResult(`goods_accept_inquiry: ${err instanceof Error ? err.message : String(err)}`, true);
        }
      }

      let sellerPayeeAddress: string | undefined;
      if (asString(args.seller_payee_address)) {
        try {
          sellerPayeeAddress = assertEscrowMvcAddress(args.seller_payee_address, 'seller_payee_address');
        } catch (err) {
          return textResult(`goods_accept_inquiry: ${err instanceof Error ? err.message : String(err)}`, true);
        }
      }

      let item: Mrc721ItemSummary | null;
      try {
        item = await getItemInfo({ pinId: itemPinId });
      } catch (error) {
        return textResult(`goods_accept_inquiry: failed to verify item on-chain: ${error instanceof Error ? error.message : String(error)}`, true);
      }
      if (!item || item.burned) {
        return textResult(`goods_accept_inquiry: item ${itemPinId} is missing or burned.`, true);
      }
      if ((item.ownerAddress ?? '').toLowerCase() !== sellerIdentity.mvcAddress.toLowerCase()) {
        return textResult(
          `goods_accept_inquiry: seller MetaBot (${sellerIdentity.mvcAddress}) does not currently hold item ${itemPinId} (owner is ${item.ownerAddress || 'unknown'}).`,
          true,
        );
      }

      const validMinutes = args.valid_minutes ?? 30;
      const validUntil = Math.floor(Date.now() / 1000) + validMinutes * 60;

      if (!confirmGoodsQuoteAcceptance) {
        return textResult('goods_accept_inquiry: owner confirmation handler unavailable.', true);
      }
      const approved = await confirmGoodsQuoteAcceptance({
        metabotId,
        metabotName: sellerIdentity.name,
        inquiryId,
        itemPinId,
        itemName: item.name,
        agreedAmountMilli,
        buyerGlobalMetaId,
        buyerNftAddress,
        validUntil,
      });
      if (!approved) {
        return textResult('goods_accept_inquiry cancelled: owner did not confirm accepting this quote.', true);
      }

      if (!control.recordSellerAuthorizedQuote) {
        return textResult('goods_accept_inquiry: seller quote authorization storage unavailable.', true);
      }
      control.recordSellerAuthorizedQuote(metabotId, {
        inquiryId,
        itemPinId,
        agreedCurrency: 'me',
        agreedAmountMilli,
        sellerBotAddress: sellerIdentity.mvcAddress,
        ...(sellerPayeeAddress ? { sellerPayeeAddress } : {}),
        ...(buyerNftAddress ? { buyerNftAddress } : {}),
        buyerGlobalMetaId,
        validUntil,
      });

      const wire = formatGoodsTradeWireMessage({
        type: 'GOODS_QUOTE_ACCEPT_V1',
        inquiryId,
        itemPinId,
        agreedCurrency: 'me',
        agreedAmountMilli,
        sellerBotAddress: sellerIdentity.mvcAddress,
        sellerPayeeAddress: sellerPayeeAddress || sellerIdentity.mvcAddress,
        validUntil,
        sellerMetaId: sellerIdentity.globalMetaId || undefined,
        note: asString(args.note) || undefined,
      });

      let matchedListing: Mrc721MarketListing | null = null;
      if (control.fetchMarketListings || process.env.NODE_TEST_CONTEXT == null) {
        try {
          const marketPage = await getMarketListings({ itemPinId, size: 5 });
          matchedListing = marketPage.items.find((x) => x.itemPinId.toLowerCase() === itemPinId) ?? null;
        } catch {
          // Best-effort listing enrichment
        }
      }
      const quoteCardFields = {
        kind: 'quote_accepted' as const,
        format: 'mrc721' as const,
        inquiryId,
        pinId: itemPinId,
        number: item.number,
        name: item.name || matchedListing?.itemName,
        series: item.collectionName || matchedListing?.collectionName,
        ...normalizeMrc721Cover(item.cover || matchedListing?.cover),
        caVerified: matchedListing?.caVerified,
        originalPriceMeMilli: matchedListing?.prices?.me?.amountMilli,
        listedPriceCnyCents: matchedListing?.prices?.fiat?.amountCents,
        agreedPriceMeMilli: agreedAmountMilli,
        quoteExpiresAt: validUntil,
        sellerName: sellerIdentity.name,
        sellerAddress: sellerIdentity.mvcAddress,
        sellerGlobalMetaId: sellerIdentity.globalMetaId || undefined,
        sellerOnline: true,
        buyerAddress: buyerNftAddress,
        buyerGlobalMetaId,
        note: asString(args.note) || undefined,
        shopMetaAppPinId: matchedListing?.shopMetaAppPinId,
      };
      const quoteCardFence = buildNftNegotiateCardFence(quoteCardFields);

      const humanSummary = `Accepted inquiry ${inquiryId} for ${item.name || itemPinId} at ${formatMe(agreedAmountMilli)} (valid for ${validMinutes} min).`;
      try {
        const sent = await control.sendTradeMessage({
          metabotId,
          toGlobalMetaId: buyerGlobalMetaId,
          content: `${wire}\n\n${humanSummary}\n\n${quoteCardFence}`,
        });
        const out = [
          'Digital goods quote accepted and sent to buyer.',
          `- inquiryId: ${inquiryId}`,
          `- itemPinId: ${itemPinId}`,
          `- agreedAmount: ${formatMe(agreedAmountMilli)}`,
          `- buyerGlobalMetaId: ${buyerGlobalMetaId}`,
          ...(buyerNftAddress ? [`- bound buyerNftAddress: ${buyerNftAddress}`] : []),
          `- validUntil: ${validUntil}`,
          `- message pin: pin://${sent.pinId}`,
        ].join('\n');
        return textResult(appendNftNegotiateCardBlock(out, quoteCardFields));
      } catch (error) {
        return textResult(`goods_accept_inquiry DM failed (local quote authorized): ${error instanceof Error ? error.message : String(error)}`, true);
      }
    },
  );

  // -------------------------------------------------------------------------
  // 7. goods_buy_with_token (REQ-4-02 / Contract C5.2)
  // -------------------------------------------------------------------------
  const goodsBuyWithToken = tool(
    'goods_buy_with_token',
    [
      'Buy an MRC-721 digital item directly using a fungible token accepted by the seller (/protocols/mrc721sell v2.2 prices.tokens).',
      'Supports two escrowless delivery modes: Path A (MVC same-chain MetaContract FT -> single atomic swap tx signed by buyer then co-signed & broadcast by seller daemon) and Path B (cross-chain BTC MRC-20 -> 5-minute exclusive reservation lock, on-chain MRC-20 transfer, authoritative man-p2p verification, and instant MRC-721 delivery).',
      'Always enforces max_token_amount ceiling, verifies exact assetKey (preventing ticker spoofing), checks seller presence, and requires single owner confirmation before spending.',
    ].join(' '),
    {
      item_pin_id: z.string().min(1).describe('Item pinId to buy (64-hex txid + "i" + index).'),
      asset_key: z.string().min(1).describe('Canonical token assetKey: mrc20:<mrc20Id> or mvc-ft:<codehash>:<genesis>.'),
      max_token_amount: z.string().min(1).describe('Owner-confirmed maximum token display amount willing to spend (e.g. "200").'),
      seller_address: z.string().optional().describe('Optional expected seller MVC address cross-checked against live owner.'),
    },
    async (args: {
      item_pin_id: string;
      asset_key: string;
      max_token_amount: string;
      seller_address?: string;
    }) => {
      const metabotId = requireSessionMetabot('goods_buy_with_token');
      if (typeof metabotId === 'string') return textResult(metabotId, true);

      const itemPinId = asString(args.item_pin_id).toLowerCase();
      if (!isMrc721PinId(itemPinId)) {
        return textResult('goods_buy_with_token: invalid item_pin_id (expected <64hex>i<index>).', true);
      }

      let parsedKey: ReturnType<typeof parseCanonicalFtAssetKey>;
      try {
        parsedKey = parseCanonicalFtAssetKey(args.asset_key);
      } catch (err) {
        return textResult(`goods_buy_with_token: ${err instanceof Error ? err.message : String(err)}`, true);
      }

      const buyerIdentity = control.getMetabotIdentity(metabotId);
      if (!buyerIdentity?.mvcAddress) {
        return textResult('goods_buy_with_token: session MetaBot has no MVC address.', true);
      }

      let item: Mrc721ItemSummary | null;
      try {
        item = await getItemInfo({ pinId: itemPinId });
      } catch (err) {
        return textResult(`goods_buy_with_token: failed to verify item on-chain: ${err instanceof Error ? err.message : String(err)}`, true);
      }
      if (!item) {
        return textResult(`goods_buy_with_token: item ${itemPinId} does not exist in the indexer.`, true);
      }
      if (item.burned) {
        return textResult(`goods_buy_with_token: item ${itemPinId} is burned and cannot be purchased.`, true);
      }
      if (!item.ownerAddress) {
        return textResult(`goods_buy_with_token: could not verify current owner of item ${itemPinId}.`, true);
      }
      if (item.ownerAddress.toLowerCase() === buyerIdentity.mvcAddress.toLowerCase()) {
        return textResult(`goods_buy_with_token: this MetaBot (${buyerIdentity.mvcAddress}) already owns item ${itemPinId}.`, true);
      }
      const requestedSeller = asString(args.seller_address);
      if (requestedSeller && requestedSeller.toLowerCase() !== item.ownerAddress.toLowerCase()) {
        return textResult(
          `goods_buy_with_token: seller_address (${requestedSeller}) does not match live owner (${item.ownerAddress}).`,
          true,
        );
      }

      const hydrateListing = control.hydrateMarketListingTokens ?? hydrateMarketListingTokens;
      let matchedListing: Mrc721MarketListing | null = null;
      try {
        const marketPage = await getMarketListings({ itemPinId, size: 5 });
        const raw = marketPage.items.find((x) => x.itemPinId.toLowerCase() === itemPinId) ?? null;
        if (raw) matchedListing = await hydrateListing(raw);
      } catch {
        // Fallback to sell-intents
      }

      let fallbackIntent: {
        sellerMetaId?: string;
        prices?: { tokens?: NonNullable<Mrc721MarketListing['prices']>['tokens'] };
        autoFulfillTokens?: boolean;
      } | null = null;
      if (!matchedListing?.prices?.tokens?.length) {
        try {
          const intentsPage = await getSellIntents({ itemPinId, active: true, size: 5 });
          const rawIntent = intentsPage.items.find((x) => x.itemPinId.toLowerCase() === itemPinId && x.active !== false);
          if (rawIntent) fallbackIntent = rawIntent;
        } catch {
          // Best-effort
        }
      }

      const tokenPrices = matchedListing?.prices?.tokens ?? fallbackIntent?.prices?.tokens ?? [];
      const tokenPrice = tokenPrices.find((t) => t.assetKey.toLowerCase() === parsedKey.assetKey);
      if (!tokenPrice) {
        return textResult(
          `goods_buy_with_token: item ${itemPinId} does not declare a price in ${parsedKey.assetKey}.`,
          true,
        );
      }
      if (matchedListing?.autoFulfillTokens === false || fallbackIntent?.autoFulfillTokens === false) {
        return textResult(
          `goods_buy_with_token: seller disabled auto-fulfillment for token purchases on ${itemPinId}.`,
          true,
        );
      }

      let maxTokenBase: bigint;
      try {
        maxTokenBase = BigInt(decimalDisplayToBaseUnits(args.max_token_amount, tokenPrice.decimals));
      } catch (err) {
        return textResult(`goods_buy_with_token: invalid max_token_amount: ${err instanceof Error ? err.message : String(err)}`, true);
      }
      const requiredBase = BigInt(tokenPrice.amountBase);
      if (requiredBase > maxTokenBase) {
        return textResult(
          `goods_buy_with_token: listing price (${tokenPrice.amountDisplay} $${tokenPrice.symbol}) exceeds max_token_amount (${args.max_token_amount}).`,
          true,
        );
      }

      if (control.getTokenBalanceBase) {
        const bal = await control.getTokenBalanceBase(metabotId, parsedKey.assetKey);
        if (BigInt(bal.balanceBase || '0') < requiredBase) {
          const haveDisplay = bal.balanceBase && BigInt(bal.balanceBase) > 0n
            ? baseUnitsToDecimalDisplay(bal.balanceBase, tokenPrice.decimals)
            : '0';
          return textResult(
            `INSUFFICIENT_TOKEN_BALANCE: have ${haveDisplay} $${tokenPrice.symbol}, need ${tokenPrice.amountDisplay} $${tokenPrice.symbol} (${parsedKey.assetKey}).`,
            true,
          );
        }
      }

      const sellerMetaId = matchedListing?.seller?.globalMetaId
        || fallbackIntent?.sellerMetaId
        || item.ownerMetaId;
      if (!sellerMetaId) {
        return textResult(
          `goods_buy_with_token: could not resolve seller GlobalMetaID for item ${itemPinId}; cannot send A2A delivery protocol.`,
          true,
        );
      }

      // Check seller presence before reserving or proposing
      if (control.checkSellerOnline) {
        const isOnline = await control.checkSellerOnline(sellerMetaId).catch(() => false);
        if (!isOnline) {
          return textResult(
            `SELLER_OFFLINE: seller ${sellerMetaId} is currently offline; direct token settlement requires the seller daemon to be online.`,
            true,
          );
        }
      } else if (matchedListing?.seller?.isOnline === false) {
        return textResult(
          `SELLER_OFFLINE: seller ${sellerMetaId} is currently offline; direct token settlement requires the seller daemon to be online.`,
          true,
        );
      }

      const waitEvent = control.waitForTokenGoodsEvent
        ?? ((key: string, timeoutMs: number) => defaultTokenGoodsWaiters.waitFor(key, timeoutMs));
      const confirmTokenFn = confirmGoodsTokenPurchase
        ?? (async (info: GoodsTokenPurchaseConfirmationInfo) => confirmGoodsPurchase({
          metabotId: info.metabotId,
          metabotName: info.metabotName,
          orderId: `tok_${randomBytes(6).toString('hex')}`,
          itemPinId: info.itemPinId,
          itemName: `${info.itemName || info.itemPinId} [${info.amountDisplay} $${info.symbol}]`,
          collectionName: info.collectionName,
          amountMilli: 0,
          sellerAddress: info.sellerReceiveAddress,
          sellerName: info.sellerName,
          sellerGlobalMetaId: info.sellerGlobalMetaId,
        }));

      // =====================================================================
      // Path A: MVC Same-Chain MetaContract FT <-> MRC-721 Single Atomic Swap
      // =====================================================================
      if (parsedKey.chain === 'mvc') {
        if (!parsedKey.codehash || !parsedKey.genesis) {
          return textResult('goods_buy_with_token: malformed mvc-ft assetKey.', true);
        }
        if (!control.buildMvcFtGoodsAtomicProposal) {
          return textResult('goods_buy_with_token: MVC FT atomic swap builder unavailable.', true);
        }
        const outMatch = /^([0-9a-fA-F]{64}):(\d+)$/.exec(String(item.output ?? '').trim());
        const outSat = Number(item.outputValue);
        if (!outMatch || !Number.isInteger(outSat) || outSat <= 0) {
          return textResult(`goods_buy_with_token: item ${itemPinId} has no valid current UTXO outpoint.`, true);
        }

        const approved = await confirmTokenFn({
          metabotId,
          metabotName: buyerIdentity.name,
          itemPinId,
          itemName: item.name || matchedListing?.itemName,
          collectionName: item.collectionName || matchedListing?.collectionName,
          assetKey: parsedKey.assetKey,
          chain: 'mvc',
          symbol: tokenPrice.symbol,
          amountDisplay: tokenPrice.amountDisplay,
          amountBase: tokenPrice.amountBase,
          sellerAddress: item.ownerAddress,
          sellerReceiveAddress: tokenPrice.sellerReceiveAddress || item.ownerAddress,
          sellerName: matchedListing?.seller?.name,
          sellerGlobalMetaId: sellerMetaId,
          settlementMode: 'atomic_swap',
        });
        if (!approved) {
          return textResult('goods_buy_with_token cancelled: owner did not confirm the atomic token purchase.', true);
        }

        const proposal = await control.buildMvcFtGoodsAtomicProposal({
          metabotId,
          itemPinId,
          itemOutpoint: {
            txid: outMatch[1].toLowerCase(),
            vout: Number(outMatch[2]),
            satoshis: outSat,
          },
          sellerMvcAddress: tokenPrice.sellerReceiveAddress || item.ownerAddress,
          codehash: parsedKey.codehash,
          genesis: parsedKey.genesis,
          amountBase: tokenPrice.amountBase,
          buyerNftAddress: buyerIdentity.mvcAddress,
        });

        const waiterPromise = waitEvent(`atomic:${proposal.proposalId}`, 25_000);
        const wire = formatGoodsTradeWireMessage({
          type: 'FT_GOODS_ATOMIC_PROPOSAL_V1',
          proposalId: proposal.proposalId,
          itemPinId,
          assetKey: parsedKey.assetKey,
          amountBase: tokenPrice.amountBase,
          buyerNftAddress: buyerIdentity.mvcAddress,
          sellerReceiveAddress: tokenPrice.sellerReceiveAddress || item.ownerAddress,
          amountCheckRawTx: proposal.amountCheckRawTx,
          partialTx: proposal.partialTx,
          buyerGlobalMetaId: buyerIdentity.globalMetaId || undefined,
        });

        await control.sendTradeMessage({
          metabotId,
          toGlobalMetaId: sellerMetaId,
          content: `${wire}\n\n[Atomic FT Proposal] Offering ${tokenPrice.amountDisplay} $${tokenPrice.symbol} for ${itemPinId}.`,
        });

        const reply = await waiterPromise;
        if (reply?.kind === 'atomic_rejected') {
          return textResult(`goods_buy_with_token rejected by seller: ${reply.reason}`, true);
        }
        if (reply?.kind === 'atomic_settled') {
          control.onPurchaseSettled?.({
            metabotId,
            sessionId,
            orderId: proposal.proposalId,
            itemPinId,
            deliveryTxId: reply.txId,
            amountMilli: 0,
            sellerAddress: item.ownerAddress,
            sellerGlobalMetaId: sellerMetaId,
            itemName: item.name || matchedListing?.itemName,
            collectionName: item.collectionName || matchedListing?.collectionName,
            shopMetaAppPinId: matchedListing?.shopMetaAppPinId,
          });
          const out = [
            'Atomic FT-for-Goods swap SETTLED on-chain.',
            `- item: ${item.name || itemPinId} (${itemPinId})`,
            `- paid: ${tokenPrice.amountDisplay} $${tokenPrice.symbol} (${parsedKey.assetKey})`,
            `- atomic txId: ${reply.txId}`,
            `- buyer address: ${buyerIdentity.mvcAddress}`,
          ].join('\n');
          return textResult(
            appendNftFillCardBlock(
              out,
              withNftCardHostStamp(
                {
                  side: 'token_bought',
                  rail: 'token-for-goods',
                  format: 'mrc721',
                  pinId: itemPinId,
                  number: item.number,
                  name: item.name || matchedListing?.itemName,
                  series: item.collectionName || matchedListing?.collectionName,
                  ...normalizeMrc721Cover(item.cover || matchedListing?.cover),
                  caVerified: matchedListing?.caVerified,
                  tokenSymbol: tokenPrice.symbol,
                  tokenAmountDisplay: tokenPrice.amountDisplay,
                  tokenChain: 'mvc',
                  tokenAssetKey: parsedKey.assetKey,
                  paymentTxId: reply.txId,
                  txId: reply.txId,
                  deliveryTxId: reply.txId,
                  orderId: proposal.proposalId,
                  counterpartyName: matchedListing?.seller?.name,
                  counterpartyAddress: item.ownerAddress,
                  counterpartyGlobalMetaId: sellerMetaId,
                  shopMetaAppPinId: matchedListing?.shopMetaAppPinId,
                },
                sessionId,
              ),
            ),
          );
        }

        // Fallback short-check if reply DM lagged
        const refreshed = await getItemInfo({ pinId: itemPinId }).catch(() => null);
        if (refreshed?.ownerAddress?.toLowerCase() === buyerIdentity.mvcAddress.toLowerCase()) {
          const out = [
            'Atomic FT-for-Goods swap SETTLED (confirmed via item ownership).',
            `- item: ${item.name || itemPinId} (${itemPinId})`,
            `- paid: ${tokenPrice.amountDisplay} $${tokenPrice.symbol} (${parsedKey.assetKey})`,
            `- proposalId: ${proposal.proposalId}`,
          ].join('\n');
          return textResult(
            appendNftFillCardBlock(
              out,
              withNftCardHostStamp(
                {
                  side: 'token_bought',
                  rail: 'token-for-goods',
                  format: 'mrc721',
                  pinId: itemPinId,
                  number: item.number,
                  name: item.name || matchedListing?.itemName,
                  series: item.collectionName || matchedListing?.collectionName,
                  ...normalizeMrc721Cover(item.cover || matchedListing?.cover),
                  caVerified: matchedListing?.caVerified,
                  tokenSymbol: tokenPrice.symbol,
                  tokenAmountDisplay: tokenPrice.amountDisplay,
                  tokenChain: 'mvc',
                  tokenAssetKey: parsedKey.assetKey,
                  orderId: proposal.proposalId,
                  counterpartyName: matchedListing?.seller?.name,
                  counterpartyAddress: item.ownerAddress,
                  counterpartyGlobalMetaId: sellerMetaId,
                  shopMetaAppPinId: matchedListing?.shopMetaAppPinId,
                },
                sessionId,
              ),
            ),
          );
        }
        return textResult([
          'Atomic FT-for-Goods proposal sent to seller; awaiting settlement confirmation.',
          `- proposalId: ${proposal.proposalId}`,
          `- item: ${itemPinId}`,
          `- amount: ${tokenPrice.amountDisplay} $${tokenPrice.symbol}`,
        ].join('\n'));
      }

      // =====================================================================
      // Path B: Cross-Chain BTC MRC-20 -> 5-Min Exclusive Lock + Verify + Deliver
      // =====================================================================
      if (!parsedKey.mrc20Id) {
        return textResult('goods_buy_with_token: malformed mrc20 assetKey.', true);
      }
      if (!control.transferBtcMrc20) {
        return textResult('goods_buy_with_token: BTC MRC-20 transfer service unavailable.', true);
      }

      const reserveRequestId = `tgresreq_${randomBytes(8).toString('hex')}`;
      const reserveWaiter = waitEvent(`reserve:${reserveRequestId}`, 25_000);
      const reserveWire = formatGoodsTradeWireMessage({
        type: 'TOKEN_GOODS_RESERVE_V1',
        reserveRequestId,
        itemPinId,
        assetKey: parsedKey.assetKey,
        buyerNftAddress: buyerIdentity.mvcAddress,
        buyerGlobalMetaId: buyerIdentity.globalMetaId || undefined,
      });

      await control.sendTradeMessage({
        metabotId,
        toGlobalMetaId: sellerMetaId,
        content: `${reserveWire}\n\n[Token Reserve Request] Requesting 5-minute lock on ${itemPinId} for ${tokenPrice.amountDisplay} $${tokenPrice.symbol}.`,
      });

      const reserveReply = await reserveWaiter;
      if (!reserveReply) {
        return textResult(
          `goods_buy_with_token: timed out waiting for seller 5-minute reservation lock on ${itemPinId}; no tokens were spent.`,
          true,
        );
      }
      if (reserveReply.kind === 'reserve_rejected') {
        return textResult(
          `goods_buy_with_token: seller refused reservation lock (${reserveReply.reason}); no tokens were spent.`,
          true,
        );
      }
      if (reserveReply.kind !== 'reserved') {
        return textResult('goods_buy_with_token: unexpected reservation response; no tokens were spent.', true);
      }

      const reservedBase = BigInt(reserveReply.amountBase);
      if (reservedBase > maxTokenBase) {
        return textResult(
          `goods_buy_with_token: reserved price (${reservedBase.toString()} base) exceeds max_token_amount (${maxTokenBase.toString()}); aborted before transfer.`,
          true,
        );
      }

      const reservedDisplay = baseUnitsToDecimalDisplay(reserveReply.amountBase, tokenPrice.decimals);
      const approved = await confirmTokenFn({
        metabotId,
        metabotName: buyerIdentity.name,
        itemPinId,
        itemName: item.name || matchedListing?.itemName,
        collectionName: item.collectionName || matchedListing?.collectionName,
        assetKey: parsedKey.assetKey,
        chain: 'btc',
        symbol: tokenPrice.symbol,
        amountDisplay: reservedDisplay,
        amountBase: reserveReply.amountBase,
        sellerAddress: item.ownerAddress,
        sellerReceiveAddress: reserveReply.sellerReceiveAddress,
        sellerName: matchedListing?.seller?.name,
        sellerGlobalMetaId: sellerMetaId,
        settlementMode: 'reserved_verify',
      });
      if (!approved) {
        return textResult('goods_buy_with_token cancelled: owner did not confirm the MRC-20 token transfer.', true);
      }

      const transferRes = await control.transferBtcMrc20({
        metabotId,
        mrc20Id: parsedKey.mrc20Id,
        decimal: tokenPrice.decimals,
        symbol: tokenPrice.symbol,
        toAddress: reserveReply.sellerReceiveAddress,
        amountDisplay: reservedDisplay,
      });

      const deliverWaiter = waitEvent(`deliver:${reserveReply.reservationId}`, 30_000);
      const paidWire = formatGoodsTradeWireMessage({
        type: 'TOKEN_GOODS_PAID_V1',
        reservationId: reserveReply.reservationId,
        itemPinId,
        assetKey: parsedKey.assetKey,
        paymentTxId: transferRes.revealTxId,
        buyerNftAddress: buyerIdentity.mvcAddress,
      });

      await control.sendTradeMessage({
        metabotId,
        toGlobalMetaId: sellerMetaId,
        content: `${paidWire}\n\n[Token Paid] Sent ${reservedDisplay} $${tokenPrice.symbol} in tx ${transferRes.revealTxId} for reservation ${reserveReply.reservationId}.`,
      });

      const deliverReply = await deliverWaiter;
      if (deliverReply?.kind === 'delivery_rejected') {
        return textResult(
          `goods_buy_with_token: MRC-20 payment sent (${transferRes.revealTxId}), but seller rejected delivery: ${deliverReply.reason}`,
          true,
        );
      }
      if (deliverReply?.kind === 'delivered') {
        control.onPurchaseSettled?.({
          metabotId,
          sessionId,
          orderId: reserveReply.reservationId,
          itemPinId,
          deliveryTxId: deliverReply.nftDeliveryTxId,
          amountMilli: 0,
          sellerAddress: item.ownerAddress,
          sellerGlobalMetaId: sellerMetaId,
          itemName: item.name || matchedListing?.itemName,
          collectionName: item.collectionName || matchedListing?.collectionName,
          shopMetaAppPinId: matchedListing?.shopMetaAppPinId,
        });
        const out = [
          'Cross-chain Token-for-Goods purchase DELIVERED.',
          `- item: ${item.name || itemPinId} (${itemPinId})`,
          `- paid: ${reservedDisplay} $${tokenPrice.symbol} (${parsedKey.assetKey})`,
          `- payment revealTxId: ${transferRes.revealTxId}`,
          `- NFT delivery txId: ${deliverReply.nftDeliveryTxId}`,
          `- reservationId: ${reserveReply.reservationId}`,
        ].join('\n');
        return textResult(
          appendNftFillCardBlock(
            out,
            withNftCardHostStamp(
              {
                side: 'token_bought',
                rail: 'token-for-goods',
                format: 'mrc721',
                pinId: itemPinId,
                number: item.number,
                name: item.name || matchedListing?.itemName,
                series: item.collectionName || matchedListing?.collectionName,
                ...normalizeMrc721Cover(item.cover || matchedListing?.cover),
                caVerified: matchedListing?.caVerified,
                tokenSymbol: tokenPrice.symbol,
                tokenAmountDisplay: reservedDisplay,
                tokenChain: 'btc',
                tokenAssetKey: parsedKey.assetKey,
                paymentTxId: transferRes.revealTxId,
                txId: deliverReply.nftDeliveryTxId,
                deliveryTxId: deliverReply.nftDeliveryTxId,
                orderId: reserveReply.reservationId,
                counterpartyName: matchedListing?.seller?.name,
                counterpartyAddress: item.ownerAddress,
                counterpartyGlobalMetaId: sellerMetaId,
                shopMetaAppPinId: matchedListing?.shopMetaAppPinId,
              },
              sessionId,
            ),
          ),
        );
      }

      return textResult([
        'Cross-chain MRC-20 payment broadcast and TOKEN_GOODS_PAID_V1 dispatched; waiting for seller NFT delivery.',
        `- reservationId: ${reserveReply.reservationId}`,
        `- payment revealTxId: ${transferRes.revealTxId}`,
        `- item: ${itemPinId}`,
      ].join('\n'));
    },
  );

  return [
    goodsMarketSummary,
    goodsMarketSearch,
    goodsHolderLookup,
    goodsBuyWithMe,
    goodsBuyWithToken,
    goodsSendInquiry,
    goodsAcceptInquiry,
  ];
}
