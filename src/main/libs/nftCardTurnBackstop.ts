/**
 * Deterministic turn-end backstop for host-emitted chat NFT & Token protocol cards.
 *
 * Why this exists:
 * Host NFT / digital-goods tools (`mrc721_*`, `wallet_nft_*`, `goods_*`,
 * `nft_swap_*`, `metabot_update`), Token / FT host tools (`wallet_token_*`,
 * `wallet_mrc20_*`) and the metaid.market NFT market tools
 * (`nft_market_*`) append fenced protocol cards (`nft-card`,
 * `nft-collection-card`, `nft-listing-card`, `nft-fill-card`,
 * `nft-my-listings-card`, `nft-portfolio-card`, `nft-swap-card`,
 * `nft-action-card`, `nft-negotiate-card`, `token-card`, `ft-order-card`,
 * `ft-quote-card`, `ft-fill-card`, `ft-my-orders-card`, `ft-portfolio-card`,
 * `ft-bridge-card`, `ft-action-card`, `nft-market-*-card`, `nft-blindbox-*-card`) to their tool results and ask the agent
 * to include them verbatim in its reply.
 * In Studio / Projector Mode (or when a model summarizes prose), the model
 * sometimes omits the fenced block from the chat bubble.
 *
 * The runner captures fences emitted by announcing tools during a turn and, if
 * any card identity was omitted from all visible assistant messages of that
 * turn, appends the missing fence(s) onto the turn's final visible assistant
 * reply after flushing stream overlays.
 */

import { parseOrderbookQuoteCardFence, formatOrderbookQuoteCardFence } from '../../renderer/components/chat/orderbookCardSyntax';

export type NftCardBackstopTag =
  | 'nft-card'
  | 'nft-collection-card'
  | 'nft-listing-card'
  | 'nft-fill-card'
  | 'nft-my-listings-card'
  | 'nft-portfolio-card'
  | 'nft-swap-card'
  | 'nft-action-card'
  | 'nft-negotiate-card'
  | 'token-card'
  | 'ft-orderbook-card'
  | 'ft-order-card'
  | 'ft-quote-card'
  | 'ft-fill-card'
  | 'ft-my-orders-card'
  | 'ft-portfolio-card'
  | 'ft-bridge-card'
  | 'asset-bridge-card'
  | 'asset-bridge-assets-card'
  | 'asset-bridge-history-card'
  | 'ft-action-card'
  | 'mrc20-market-list-card'
  | 'ft-trades-card'
  | 'orderbook-pairs-card'
  | 'orderbook-depth-card'
  | 'orderbook-quote-card'
  | 'orderbook-my-orders-card'
  | 'orderbook-receipt-card'
  | 'market-trigger-card'
  | 'market-triggers-card'
  | 'nft-market-collections-card'
  | 'nft-market-listings-card'
  | 'nft-market-collection-items-card'
  | 'nft-market-item-card'
  | 'nft-market-activity-card'
  | 'nft-market-wallet-card'
  | 'nft-market-receipt-card'
  | 'nft-blindbox-list-card'
  | 'nft-blindbox-detail-card'
  | 'nft-blindbox-orders-card';

export interface CapturedNftCardFence {
  /** Canonical deduplication key (`nft:pin:...`, `col:...`, `token:...`, `ft-...`, `nft-...`). */
  key: string;
  tag: NftCardBackstopTag;
  /** Full fenced markdown block (` ```<tag>\n{...}\n``` `). */
  fence: string;
}

const ANNOUNCING_NFT_CARD_TOOLS = new Set<string>([
  'mrc721_collection_create',
  'mrc721_collection_update',
  'mrc721_mint',
  'mrc721_item_desc_batch',
  'mrc721_transfer',
  'mrc721_sell',
  'mrc721_buy',
  'mrc721_cancel',
  'mrc721_sell_intent',
  'mrc721_sell_intent_cancel',
  'mrc721_sell_intents',
  'mrc721_sell_orders',
  'mrc721_balance',
  'mrc721_offer',
  'mrc721_offer_cancel',
  'mrc721_take_offer',
  'wallet_nft_transfer',
  'wallet_nft_sell',
  'wallet_nft_cancel_sell',
  'wallet_nft_buy',
  'wallet_nft_sell_orders',
  'wallet_nft_balance',
  'goods_market_summary',
  'goods_holder_lookup',
  'goods_buy_with_me',
  'goods_buy_with_token',
  'goods_send_inquiry',
  'goods_accept_inquiry',
  'nft_swap_submit_batch',
  'nft_swap_order_status',
  'metabot_update',
  'wallet_token_card',
  'wallet_token_orders',
  'wallet_token_quote',
  'wallet_token_issue',
  'wallet_token_mint',
  'wallet_token_send',
  'wallet_token_transfer',
  'wallet_token_sell',
  'wallet_token_buy',
  'wallet_token_take',
  'wallet_token_portfolio',
  'wallet_token_my_orders',
  'mrc20_market_tokens',
  'mrc20_market_trades',
  'mrc20_my_trades',
  'mrc20_market_buy',
  'mrc20_market_list',
  'mrc20_market_cancel',
  'idcoin_mint',
  'idcoin_redeem',
  'wallet_mrc20_send',
  'asset_bridge_assets',
  'asset_bridge_quote',
  'asset_bridge_status',
  'asset_bridge_history',
  'orderbook_pairs',
  'orderbook_depth',
  'orderbook_quote',
  'orderbook_my_orders',
  'orderbook_my_trades',
  'orderbook_place',
  'orderbook_take',
  'orderbook_cancel',
  'orderbook_cancel_all',
  'orderbook_refund',
  'market_trigger_create',
  'market_trigger_list',
  'market_trigger_cancel',
  'nft_market_collections',
  'nft_market_listings',
  'nft_market_collection_items',
  'nft_market_item',
  'nft_market_activity',
  'nft_market_my_items',
  'nft_market_list',
  'nft_market_buy',
  'nft_market_cancel',
  'nft_market_reprice',
  'nft_market_refund',
  'nft_blindbox_list',
  'nft_blindbox_detail',
  'nft_blindbox_orders',
  'nft_blindbox_draw',
]);

const NFT_CARD_FENCE_RE =
  /```(nft-card|nft-collection-card|nft-listing-card|nftlistingcard|nft-fill-card|nftfillcard|nft-my-listings-card|nftmylistingscard|nft-portfolio-card|nftportfoliocard|nft-swap-card|nftswapcard|nft-action-card|nftactioncard|nft-negotiate-card|nftnegotiatecard|token-card|tokencard|ft-orderbook-card|ft-orders-card|ftorderbookcard|token-orderbook-card|ft-order-card|ft-quote-card|ft-fill-card|ft-my-orders-card|ft-portfolio-card|ft-bridge-card|asset-bridge-card|asset-bridge-assets-card|assetbridgeassetscard|asset-bridge-history-card|assetbridgehistorycard|ft-action-card|mrc20-market-list-card|mrc20marketlistcard|ft-trades-card|fttradescard|orderbook-pairs-card|orderbookpairscard|orderbook-depth-card|orderbookdepthcard|orderbook-quote-card|orderbookquotecard|orderbook-my-orders-card|orderbookmyorderscard|orderbook-receipt-card|orderbookreceiptcard|market-trigger-card|markettriggercard|market-triggers-card|markettriggerscard|nft-market-(?:collections|listings|collection-items|item|activity|wallet|receipt)-card|nftmarket(?:collections|listings|collectionitems|item|activity|wallet|receipt)card|nft-blindbox-(?:list|detail|orders)-card|nftblindbox(?:list|detail|orders)card)[ \t]*\r?\n([\s\S]*?)\r?\n```/gi;

const FAST_BACKSTOP_HINT_RE =
  /```(?:nft-(?:card|collection-card|listing-card|fill-card|my-listings-card|portfolio-card|swap-card|action-card|negotiate-card)|nft(?:listing|fill|mylistings|portfolio|swap|action|negotiate)card|token-card|tokencard|token-orderbook-card|ftorderbookcard|ft-(?:orderbook|orders|order|quote|fill|my-orders|portfolio|bridge|action|trades)-card|fttradescard|mrc20-market-list-card|mrc20marketlistcard|asset-bridge-(?:card|assets-card|history-card)|assetbridge(?:assets|history)card|orderbook-(?:pairs|depth|quote|my-orders|receipt)-card|orderbook(?:pairs|depth|quote|myorders|receipt)card|market-triggers?-card|markettriggers?card|nft-market-(?:collections|listings|collection-items|item|activity|wallet|receipt)-card|nftmarket(?:collections|listings|collectionitems|item|activity|wallet|receipt)card|nft-blindbox-(?:list|detail|orders)-card|nftblindbox(?:list|detail|orders)card)/i;

const COMPACT_TAG_ALIASES: Record<string, NftCardBackstopTag> = {
  tokencard: 'token-card',
  'ft-orders-card': 'ft-orderbook-card',
  'token-orderbook-card': 'ft-orderbook-card',
  ftorderbookcard: 'ft-orderbook-card',
  mrc20marketlistcard: 'mrc20-market-list-card',
  fttradescard: 'ft-trades-card',
  assetbridgeassetscard: 'asset-bridge-assets-card',
  assetbridgehistorycard: 'asset-bridge-history-card',
  markettriggercard: 'market-trigger-card',
  markettriggerscard: 'market-triggers-card',
  nftlistingcard: 'nft-listing-card',
  nftfillcard: 'nft-fill-card',
  nftmylistingscard: 'nft-my-listings-card',
  nftportfoliocard: 'nft-portfolio-card',
  nftswapcard: 'nft-swap-card',
  nftactioncard: 'nft-action-card',
  nftnegotiatecard: 'nft-negotiate-card',
  orderbookpairscard: 'orderbook-pairs-card',
  orderbookdepthcard: 'orderbook-depth-card',
  orderbookquotecard: 'orderbook-quote-card',
  orderbookmyorderscard: 'orderbook-my-orders-card',
  orderbookreceiptcard: 'orderbook-receipt-card',
  nftmarketcollectionscard: 'nft-market-collections-card',
  nftmarketlistingscard: 'nft-market-listings-card',
  nftmarketcollectionitemscard: 'nft-market-collection-items-card',
  nftmarketitemcard: 'nft-market-item-card',
  nftmarketactivitycard: 'nft-market-activity-card',
  nftmarketwalletcard: 'nft-market-wallet-card',
  nftmarketreceiptcard: 'nft-market-receipt-card',
  nftblindboxlistcard: 'nft-blindbox-list-card',
  nftblindboxdetailcard: 'nft-blindbox-detail-card',
  nftblindboxorderscard: 'nft-blindbox-orders-card',
};

export function normalizeHostToolBaseName(toolName: string): string {
  const trimmed = String(toolName ?? '').trim();
  if (!trimmed) return '';
  const mcpMatch = trimmed.match(/^mcp__[^_]+__(.+)$/);
  return (mcpMatch ? mcpMatch[1] : trimmed).trim().toLowerCase();
}

export function isNftCardBackstopTool(toolName: string): boolean {
  return ANNOUNCING_NFT_CARD_TOOLS.has(normalizeHostToolBaseName(toolName));
}

function cleanKeyField(val: unknown): string {
  return typeof val === 'string' ? val.trim().toLowerCase() : '';
}

/** The fields of a nested object in a card body (`{}` when it is not one). */
function nestedFields(val: unknown): Record<string, unknown> {
  return val && typeof val === 'object' && !Array.isArray(val) ? (val as Record<string, unknown>) : {};
}

function deriveCardIdentityKey(
  tag: NftCardBackstopTag,
  parsed: Record<string, unknown>,
): string | null {
  if (tag === 'token-card') {
    const assetKey = cleanKeyField(parsed.assetKey);
    if (assetKey) return `token:key:${assetKey}`;
    const symbol = cleanKeyField(parsed.symbol);
    if (symbol) return `token:sym:${symbol}`;
    return null;
  }

  if (tag === 'ft-order-card') {
    const batch = cleanKeyField(parsed.batchGroupId);
    if (batch) return `ft-order:batch:${batch}`;
    const assetKey = cleanKeyField(parsed.assetKey);
    return assetKey ? `ft-order:key:${assetKey}` : null;
  }

  if (tag === 'ft-orderbook-card') {
    const assetKey = cleanKeyField(parsed.assetKey);
    const rail = cleanKeyField(parsed.rail);
    if (assetKey) return rail ? `ft-orderbook:${rail}:${assetKey}` : `ft-orderbook:key:${assetKey}`;
    const symbol = cleanKeyField(parsed.symbol);
    return symbol ? `ft-orderbook:sym:${symbol}` : null;
  }

  if (tag === 'ft-quote-card') {
    const assetKey = cleanKeyField(parsed.assetKey);
    if (assetKey) return `ft-quote:key:${assetKey}`;
    const symbol = cleanKeyField(parsed.symbol);
    return symbol ? `ft-quote:sym:${symbol}` : null;
  }

  if (tag === 'ft-fill-card') {
    const txids = Array.isArray(parsed.txids)
      ? parsed.txids.map((x) => cleanKeyField(x)).filter(Boolean)
      : [];
    if (txids[0]) return `ft-fill:tx:${txids[0]}`;
    const symbol = cleanKeyField(parsed.symbol);
    const side = cleanKeyField(parsed.side);
    return symbol ? `ft-fill:${side}:${symbol}` : null;
  }

  if (tag === 'ft-my-orders-card') {
    const botId =
      typeof parsed.metabotId === 'number' && Number.isFinite(parsed.metabotId)
        ? String(parsed.metabotId)
        : cleanKeyField(parsed.botName) || 'active';
    return `ft-my-orders:${botId}`;
  }

  if (tag === 'ft-portfolio-card') {
    const botId =
      typeof parsed.metabotId === 'number' && Number.isFinite(parsed.metabotId)
        ? String(parsed.metabotId)
        : cleanKeyField(parsed.botName) || 'active';
    return `ft-portfolio:${botId}`;
  }

  if (tag === 'ft-bridge-card') {
    const txid = cleanKeyField(parsed.txid);
    if (txid) return `ft-bridge:tx:${txid}`;
    const symbol = cleanKeyField(parsed.symbol);
    const dir = cleanKeyField(parsed.direction);
    return symbol ? `ft-bridge:${dir}:${symbol}` : null;
  }

  if (tag === 'asset-bridge-card') {
    const jobId = cleanKeyField(parsed.jobId);
    return jobId ? `asset-bridge:job:${jobId}` : null;
  }

  if (tag === 'mrc20-market-list-card') {
    const cat = cleanKeyField(parsed.category) || 'hot';
    const q = cleanKeyField(parsed.query);
    return `mrc20-market:list:${cat}:${q}`;
  }

  if (tag === 'ft-trades-card') {
    const key = cleanKeyField(parsed.assetKey) || cleanKeyField(parsed.symbol) || 'ft';
    const scope = cleanKeyField(parsed.scope) || 'market';
    return `ft-trades:${scope}:${key}`;
  }

  if (tag === 'orderbook-pairs-card') {
    return 'orderbook:pairs';
  }

  if (tag === 'orderbook-depth-card') {
    const pairKey = cleanKeyField(parsed.pairKey) || cleanKeyField(parsed.pairLabel);
    return pairKey ? `orderbook:depth:${pairKey}` : null;
  }

  if (tag === 'orderbook-my-orders-card') {
    const addr = cleanKeyField(parsed.address) || 'active';
    return `orderbook:my-orders:${addr}`;
  }

  if (tag === 'orderbook-receipt-card') {
    const action = cleanKeyField(parsed.action) || 'op';
    const txids = Array.isArray(parsed.txids)
      ? parsed.txids.map((x) => cleanKeyField(x)).filter(Boolean)
      : [];
    if (txids[0]) return `orderbook:receipt:${action}:${txids[0]}`;
    const outpoint = cleanKeyField(parsed.outpoint);
    if (outpoint) return `orderbook:receipt:${action}:${outpoint}`;
    const pairKey = cleanKeyField(parsed.pairKey);
    return pairKey ? `orderbook:receipt:${action}:${pairKey}` : `orderbook:receipt:${action}`;
  }

  if (tag === 'nft-market-collections-card') {
    return 'nft-market:collections';
  }

  if (tag === 'nft-blindbox-list-card') {
    const first = nestedFields((parsed.boxes as unknown[] | undefined)?.[0]).id;
    const scope = parsed.featuredOnly === true ? 'featured' : 'all';
    return `nft-blindbox:list:${scope}:${typeof first === 'number' && Number.isFinite(first) ? String(first) : ''}`;
  }

  if (tag === 'nft-blindbox-detail-card') {
    const boxId = nestedFields(parsed.box).id;
    return typeof boxId === 'number' && Number.isFinite(boxId) ? `nft-blindbox:detail:${boxId}` : null;
  }

  if (tag === 'nft-blindbox-orders-card') {
    const addr = cleanKeyField(parsed.address) || 'active';
    return `nft-blindbox:orders:${addr}`;
  }

  if (tag === 'nft-market-collection-items-card') {
    const genesis = cleanKeyField(nestedFields(parsed.collection).genesis);
    if (!genesis) return null;
    const start = typeof parsed.startIndex === 'number' && Number.isFinite(parsed.startIndex) ? String(parsed.startIndex) : '0';
    return `nft-market:collection-items:${genesis}:${start}`;
  }

  if (tag === 'nft-market-listings-card') {
    const genesis = cleanKeyField(nestedFields(parsed.collection).genesis);
    if (!genesis) return null;
    const filter = [parsed.sort, parsed.currencyFilter, parsed.query, parsed.nextCursor]
      .map((part) => cleanKeyField(part)).join(':');
    return `nft-market:listings:${genesis}:${filter}`;
  }

  if (tag === 'nft-market-item-card') {
    const genesis = cleanKeyField(nestedFields(parsed.collection).genesis);
    const tokenIndex =
      typeof parsed.tokenIndex === 'string'
        ? parsed.tokenIndex.trim()
        : typeof parsed.tokenIndex === 'number' && Number.isFinite(parsed.tokenIndex)
          ? String(parsed.tokenIndex)
          : '';
    return genesis && tokenIndex ? `nft-market:item:${genesis}:${tokenIndex}` : null;
  }

  if (tag === 'nft-market-activity-card') {
    const genesis = cleanKeyField(nestedFields((parsed.activity as unknown[] | undefined)?.[0]).collectionGenesis);
    return `nft-market:activity:${genesis || 'all'}`;
  }

  if (tag === 'nft-market-wallet-card') {
    const addr = cleanKeyField(parsed.address) || 'active';
    const genesis = cleanKeyField(nestedFields(parsed.collection).genesis);
    return `nft-market:wallet:${addr}${genesis ? `:${genesis}` : ''}`;
  }

  if (tag === 'nft-market-receipt-card') {
    const action = cleanKeyField(parsed.action) || 'op';
    const txids = Array.isArray(parsed.txids)
      ? parsed.txids.map((x) => cleanKeyField(x)).filter(Boolean)
      : [];
    if (txids[0]) return `nft-market:receipt:${action}:${txids[0]}`;
    const outpoint = cleanKeyField(parsed.listingOutpoint);
    if (outpoint) return `nft-market:receipt:${action}:${outpoint}`;
    const depositToken = cleanKeyField(nestedFields(parsed.deposit).tokenTxid);
    if (depositToken) return `nft-market:receipt:${action}:${depositToken}`;
    const drawOrder = cleanKeyField(parsed.orderId);
    if (drawOrder) return `nft-market:receipt:${action}:${drawOrder}`;
    const tokenIndex =
      typeof parsed.tokenIndex === 'number' && Number.isFinite(parsed.tokenIndex)
        ? String(parsed.tokenIndex)
        : cleanKeyField(parsed.tokenIndex);
    const genesis = cleanKeyField(parsed.collectionGenesis);
    return genesis && tokenIndex ? `nft-market:receipt:${action}:${genesis}:${tokenIndex}` : `nft-market:receipt:${action}`;
  }

  if (tag === 'asset-bridge-assets-card') {
    return 'asset-bridge:assets';
  }

  if (tag === 'asset-bridge-history-card') {
    const botId =
      typeof parsed.metabotId === 'number' && Number.isFinite(parsed.metabotId)
        ? String(parsed.metabotId)
        : 'active';
    return `asset-bridge:history:${botId}`;
  }

  if (tag === 'market-trigger-card') {
    const trig = nestedFields(parsed.trigger);
    const id = cleanKeyField(trig.id) || cleanKeyField(parsed.id) || 'single';
    return `market-trigger:${id}`;
  }

  if (tag === 'market-triggers-card') {
    const botId =
      typeof parsed.metabotId === 'number' && Number.isFinite(parsed.metabotId)
        ? String(parsed.metabotId)
        : 'active';
    return `market-triggers:${botId}`;
  }

  if (tag === 'ft-action-card') {
    const txid = cleanKeyField(parsed.txid);
    const action = cleanKeyField(parsed.action);
    if (txid) return `ft-action:${action}:${txid}`;
    return null;
  }

  if (tag === 'nft-collection-card') {
    const colId = cleanKeyField(parsed.collectionId);
    if (colId) return `col:id:${colId}`;
    const colName = cleanKeyField(parsed.collectionName);
    if (colName) return `col:name:${colName}`;
    return null;
  }

  if (tag === 'nft-my-listings-card') {
    const botId =
      typeof parsed.metabotId === 'number' && Number.isFinite(parsed.metabotId)
        ? String(parsed.metabotId)
        : cleanKeyField(parsed.sellerAddress) || cleanKeyField(parsed.botName) || 'active';
    return `nft-my-listings:${botId}`;
  }

  if (tag === 'nft-portfolio-card') {
    const ownerKey =
      typeof parsed.metabotId === 'number' && Number.isFinite(parsed.metabotId)
        ? String(parsed.metabotId)
        : cleanKeyField(parsed.ownerAddress) || cleanKeyField(parsed.ownerGlobalMetaId) || 'active';
    return `nft-portfolio:${ownerKey}`;
  }

  if (tag === 'nft-swap-card') {
    const reqId = cleanKeyField(parsed.requestId) || cleanKeyField(parsed.orderId);
    const slug = cleanKeyField(parsed.collectionSlug);
    return reqId ? `nft-swap:${reqId}` : slug ? `nft-swap:slug:${slug}` : null;
  }

  if (tag === 'nft-negotiate-card') {
    const inqId = cleanKeyField(parsed.inquiryId);
    const pin = cleanKeyField(parsed.pinId);
    const kind = cleanKeyField(parsed.kind) || cleanKeyField(parsed.mode) || 'quote';
    if (inqId) return `nft-negotiate:${kind}:${inqId}`;
    if (pin) return `nft-negotiate:${kind}:${pin}`;
    return null;
  }

  if (tag === 'nft-fill-card') {
    const side = cleanKeyField(parsed.side) || 'fill';
    const ord = cleanKeyField(parsed.orderId) || cleanKeyField(parsed.txId) || cleanKeyField(parsed.deliveryTxId);
    const pin = cleanKeyField(parsed.pinId);
    if (ord) return `nft-fill:${side}:${ord}`;
    if (pin) return `nft-fill:${side}:${pin}`;
  }

  const pinId = cleanKeyField(parsed.pinId);
  if (pinId) return `nft:pin:${pinId}`;

  const genesis = cleanKeyField(parsed.genesis);
  const codehash = cleanKeyField(parsed.codehash);
  const tokenIndex =
    typeof parsed.tokenIndex === 'string'
      ? parsed.tokenIndex.trim()
      : typeof parsed.tokenIndex === 'number' && Number.isFinite(parsed.tokenIndex)
        ? String(parsed.tokenIndex)
        : '';
  if (genesis && codehash && tokenIndex) {
    return `nft:mc:${genesis}:${codehash}:${tokenIndex}`;
  }
  return null;
}

export function parseNftCardFencesFromMarkdown(markdown: string): CapturedNftCardFence[] {
  if (!markdown || !FAST_BACKSTOP_HINT_RE.test(markdown)) {
    return [];
  }
  const results: CapturedNftCardFence[] = [];
  NFT_CARD_FENCE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = NFT_CARD_FENCE_RE.exec(markdown)) !== null) {
    const rawTag = (match[1] ?? '').toLowerCase();
    const tag: NftCardBackstopTag = COMPACT_TAG_ALIASES[rawTag] ?? (rawTag as NftCardBackstopTag);
    const rawBody = (match[2] ?? '').trim();
    if (!rawBody) continue;
    if (tag === 'orderbook-quote-card') {
      // A different snapshot or a rewritten amount must not suppress the host quote.
      const quote = parseOrderbookQuoteCardFence(rawBody);
      if (quote) {
        const fence = formatOrderbookQuoteCardFence(quote);
        results.push({ key: `orderbook:quote:${JSON.stringify(quote)}`, tag, fence });
      }
      continue;
    }
    try {
      const parsed = JSON.parse(rawBody) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      const key = deriveCardIdentityKey(tag, parsed as Record<string, unknown>);
      if (!key) continue;
      results.push({
        key,
        tag,
        fence: `\`\`\`${tag}\n${rawBody}\n\`\`\``,
      });
    } catch {
      // Ignore malformed JSON blocks.
    }
  }
  return results;
}

export function extractEmittedNftCardFences(
  toolName: string,
  toolResultText: string,
): CapturedNftCardFence[] {
  if (!isNftCardBackstopTool(toolName) || !toolResultText) return [];
  return parseNftCardFencesFromMarkdown(toolResultText);
}

function extractJsonStringPropertyFromPartialEnvelope(
  envelopePrefix: string,
  propName: string,
): string | null {
  const keyNeedle = `"${propName}"`;
  let searchFrom = 0;
  while (searchFrom < envelopePrefix.length) {
    const keyIdx = envelopePrefix.indexOf(keyNeedle, searchFrom);
    if (keyIdx < 0) return null;
    let cursor = keyIdx + keyNeedle.length;
    while (cursor < envelopePrefix.length && /\s/.test(envelopePrefix[cursor]!)) cursor += 1;
    if (envelopePrefix[cursor] !== ':') {
      searchFrom = cursor;
      continue;
    }
    cursor += 1;
    while (cursor < envelopePrefix.length && /\s/.test(envelopePrefix[cursor]!)) cursor += 1;
    if (envelopePrefix[cursor] !== '"') {
      searchFrom = cursor;
      continue;
    }
    const quoteStart = cursor;
    cursor += 1;
    while (cursor < envelopePrefix.length) {
      const ch = envelopePrefix[cursor]!;
      if (ch === '\\') {
        cursor += 2;
        continue;
      }
      if (ch === '"') {
        const literal = envelopePrefix.slice(quoteStart, cursor + 1);
        try {
          const decoded = JSON.parse(literal) as unknown;
          return typeof decoded === 'string' ? decoded : null;
        } catch {
          return null;
        }
      }
      cursor += 1;
    }
    return null;
  }
  return null;
}

function isSuccessfulSkillCardEnvelope(parsed: Record<string, unknown>): boolean {
  if (parsed.success === false) return false;
  if (typeof parsed.cardType !== 'string' || !parsed.cardType.trim()) return false;
  if (parsed.success === true) return true;
  return typeof parsed.mode === 'string' && parsed.mode.trim().length > 0 && parsed.mode !== 'unsupported';
}

/**
 * Extract protocol card fences emitted by structured CLI skills (such as
 * `metabot-token-broker` or `metabot-trade-metaidmarket-v2`) executed via DSH
 * `bash`. Only matches genuine JSON skill envelopes (`{ success: true, cardType, message }`
 * or `{ mode: "...", cardType, message }`) — including envelopes whose trailing
 * `data` payload was trimmed by DSH after an intact `message` string — so
 * reading documentation or grepping source files never triggers false captures.
 */
export function extractEmittedSkillBashCardFences(toolResultText: string): CapturedNftCardFence[] {
  if (!toolResultText || !toolResultText.includes('"message"')) {
    return [];
  }
  const trimmed = toolResultText.trim();
  const candidates: string[] = [trimmed];
  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace && (firstBrace > 0 || lastBrace < trimmed.length - 1)) {
    candidates.push(trimmed.slice(firstBrace, lastBrace + 1));
  }
  if (toolResultText.includes('"cardType"')) {
    for (const candidate of candidates) {
      try {
        const parsed = JSON.parse(candidate) as Record<string, unknown> | null;
        if (
          parsed &&
          typeof parsed === 'object' &&
          !Array.isArray(parsed) &&
          isSuccessfulSkillCardEnvelope(parsed)
        ) {
          if (typeof parsed.message === 'string') {
            const fences = parseNftCardFencesFromMarkdown(parsed.message);
            if (fences.length > 0) return fences;
          }
          if (parsed.card && typeof parsed.card === 'object' && !Array.isArray(parsed.card)) {
            const fallbackFence = `\`\`\`${parsed.cardType}\n${JSON.stringify(parsed.card, null, 2)}\n\`\`\``;
            const fences = parseNftCardFencesFromMarkdown(fallbackFence);
            if (fences.length > 0) return fences;
          }
        }
      } catch {
        // Try next candidate slice or partial-envelope fallback below
      }
    }
  }

  // Fallback for genuine JSON skill envelopes whose trailing `data` array was
  // truncated by `| head` or DSH's tool-result trimmer after an intact `"message"` field.
  const jsonStart = firstBrace >= 0 ? trimmed.slice(firstBrace) : '';
  if (/^\{\s*"(?:success|mode)"\s*:/.test(jsonStart)) {
    const decodedMessage = extractJsonStringPropertyFromPartialEnvelope(jsonStart, 'message');
    if (decodedMessage) {
      const fences = parseNftCardFencesFromMarkdown(decodedMessage);
      if (fences.length > 0) return fences;
    }
  }

  return [];
}

/**
 * Merge newly captured fences into the turn ledger. When the same item/album
 * is acted on multiple times in one turn, the newer fence supersedes the
 * earlier one at the latest chronological position.
 */
export function recordCapturedNftCardFences(
  existing: readonly CapturedNftCardFence[],
  incoming: readonly CapturedNftCardFence[],
): CapturedNftCardFence[] {
  if (!incoming.length) return [...existing];
  const next = [...existing];
  for (const item of incoming) {
    const priorIdx = next.findIndex((candidate) => candidate.key === item.key);
    if (priorIdx >= 0) {
      next.splice(priorIdx, 1);
    }
    next.push(item);
  }
  return next;
}

export function selectMissingNftCardFences(
  captured: readonly CapturedNftCardFence[],
  visibleAssistantTexts: readonly string[],
): CapturedNftCardFence[] {
  if (!captured.length) return [];
  const presentKeys = new Set<string>();
  for (const text of visibleAssistantTexts) {
    for (const fence of parseNftCardFencesFromMarkdown(text)) {
      presentKeys.add(fence.key);
    }
  }
  return captured.filter((entry) => !presentKeys.has(entry.key));
}

export function isEligibleBackstopTargetMessage(
  message: {
    type?: string;
    content?: string;
    metadata?: Record<string, unknown>;
  } | null | undefined,
): boolean {
  if (!message || message.type !== 'assistant') return false;
  if (typeof message.content !== 'string' || message.content.trim().length === 0) return false;
  const meta = message.metadata;
  if (!meta) return true;
  if (meta.isThinking === true) return false;
  if (meta.turnAckReply === true) return false;
  if (meta.narration === true) return false;
  if (meta.ownerUpdate === true) return false;
  if (meta.compaction === true) return false;
  if (meta.isError === true) return false;
  return true;
}

export function appendNftCardFencesToReply(
  content: string,
  missing: readonly CapturedNftCardFence[],
): string {
  if (!missing.length) return content;
  const base = String(content ?? '').replace(/\s+$/, '');
  const suffix = missing.map((entry) => entry.fence).join('\n\n');
  return base ? `${base}\n\n${suffix}` : suffix;
}
