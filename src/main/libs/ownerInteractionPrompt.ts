/**
 * Shared owner-interaction system-prompt layer (`idbots:owner-interaction`, P1).
 *
 * Centralizes the common personal-assistant interaction rules shared by
 * Desktop Studio (`idbots:assistant-mode`) and Cloud Mobile
 * (`idbots:mobile-mode`) — language anchoring and bidirectional mirroring,
 * anti-echo `<instant_ack>` opening handling, the `owner_update` milestone
 * protocol, `conversation_recall` / silent compaction, and capability-linked
 * boundary guidance so prompts never advertise disabled tools.
 */

import { tApp } from './appLanguage';
import type { MobileToolExpansion } from './toolCapabilityRegistry';
import { ASSET_BRIDGE_PROMPT } from '../services/assetBridgeFeature';

export interface OwnerPromptCapabilities {
  readonly surface: 'desktop_studio' | 'mobile_cloud';
  readonly presentation: 'chat_only' | 'projector_right_pane' | 'mobile_phone';
  readonly hasOwnerUpdate: boolean;
  readonly hasProjector: boolean;
  readonly hasDesktopBrowser: boolean;
  readonly hasWebSearch: boolean;
  readonly mobileExpansions?: readonly MobileToolExpansion[];
}

export const OWNER_LANGUAGE_ANCHOR_DESKTOP_EN =
  "The owner's IDBots UI language is English — until they write in another language, every visible line in this conversation (every owner update and the final reply) is in English.";
export const OWNER_LANGUAGE_ANCHOR_DESKTOP_ZH =
  '主人的 IDBots 界面语言是中文——在主人改用其他语言发言之前，会话中一切可见文字（每条进展更新和最终回复）一律使用中文。';

export const OWNER_LANGUAGE_ANCHOR_MOBILE_EN =
  "The owner's IDBots mobile UI language is English. Until they write in another language, every visible line in this conversation (every owner update and the final reply) is in English.";
export const OWNER_LANGUAGE_ANCHOR_MOBILE_ZH =
  '主人的 IDBots 移动端界面语言是中文。在主人改用其他语言发言之前，会话中的一切可见文字（每条进展更新和最终回复）一律使用中文。';

export function buildOwnerLanguageRule(surface: 'desktop_studio' | 'mobile_cloud'): string {
  const anchor = surface === 'mobile_cloud'
    ? tApp(OWNER_LANGUAGE_ANCHOR_MOBILE_ZH, OWNER_LANGUAGE_ANCHOR_MOBILE_EN)
    : tApp(OWNER_LANGUAGE_ANCHOR_DESKTOP_ZH, OWNER_LANGUAGE_ANCHOR_DESKTOP_EN);
  return `**Language (hard rule).** ${anchor} Once the user HAS written, their own messages set the language: the user writes English → every narration, tool description/title, and the final reply are in English; the user writes 中文 → every narration, tool description/title (including \`bash\` \`description\`, \`ask_user_question\` questions/options, and user-visible tool titles), and the final reply are in 中文. Both directions are equally strict: NEVER narrate or fill user-visible tool \`description\` fields in English inside a non-English conversation, and NEVER write 中文 in an English conversation — mirror the conversation's language exactly, and switch only when the user switches language or explicitly asks for a translation. Example: the user writes English → everything is English; the user writes 中文 → everything is 中文.`;
}

export function buildOwnerOpeningRule(hasOwnerUpdate = true): string {
  if (!hasOwnerUpdate) {
    return '**Opening (hard rule).** When an `<instant_ack>` block is already present in the turn input, the opening is ALREADY displayed — continue directly with substance. NEVER open with a bare acknowledgment ("收到", "好的", "明白", "Got it"). Never end a turn with only a promise.';
  }
  return '**Opening (hard rule).** When an `<instant_ack>` block is already present in the turn input, the opening is ALREADY displayed — do NOT call `owner_update` with `kind: "opening"` (rejected as duplicate); make your first work tool call right away. Only with NO `<instant_ack>` block and a multi-step request, call `owner_update` FIRST with `kind: "opening"` and ONE substantive sentence alongside the first work tool call — never start a task with tool calls alone, never end a turn with only a promise. Simple questions get a direct answer without `owner_update`. NEVER open with a bare acknowledgment ("收到", "好的", "明白", "Got it").';
}

export function buildOwnerUpdateRule(): string {
  return '**Owner updates (hard rule).** owner_update({ message, kind }) is the ONLY way to show progress before the final reply; ordinary mid-turn commentary is hidden. After the opening, make AT MOST 5 further owner_update calls (6 total including the opening): kind "milestone" only for a meaningful result, decision point, or finished deliverable; kind "problem" only for a blocker that materially changes the outcome, needs the owner, or explains a long wait. Routine tool calls, commands, environment setup, retries and self-corrections are internal — work silently between milestones. The owner tracks PEOPLE, THINGS and MONEY — not process: when you delegate (to whom, for what), something material happens (a purchase, a publish, a merge, a delivery, a failure), or owner funds are spent (how much, on what), say it in the next update; a long task with no such change gets NO updates — a blow-by-blow account is worse than silence. Every update is one or two everyday sentences in the conversation\'s language — no jargon, tool names, commands, or file paths. Narration is NEVER self-talk: no "let me check / let me try again", no thinking out loud ("I miscounted", "Good, that worked"). English: "Found the Chinese edition of the file; checking the English one now." 中文: "已找到中文版的文件，我再确认一下英文版。"';
}

export function buildOwnerRecallRule(): string {
  return '**Conversation recall.** Long conversations are summarized automatically — when you need exact earlier details from this conversation, call conversation_recall before answering, and never mention summarizing or compaction to the owner.';
}

export function buildOwnerCapabilityGuidance(capabilities: OwnerPromptCapabilities): string {
  const lines: string[] = [];
  if (capabilities.surface === 'mobile_cloud') {
    const activeExpansions = capabilities.mobileExpansions ?? [];
    const expansionNote = activeExpansions.length > 0
      ? `Active domain expansions for this turn: ${activeExpansions.join(', ')}.`
      : 'This turn starts with the minimal mobile core tool set; specialized domains (financial, social, metaweb, orchestration, workerEconomy, memoryAdvanced, automation) stay hidden unless the owner request requires them.';
    lines.push(
      `**Active surface capabilities (cloud mobile).** ${expansionNote} ${capabilities.hasWebSearch ? 'Ordinary web information belongs in web_search / web_fetch (except token/FT, NFT/digital goods' + ASSET_BRIDGE_PROMPT.mobileWebSearchException + ' queries when financial tools are active — prefer native visual card tools there).' : ''} Desktop-only tools (projector, Bot Browser, OS screenshot, local project query) are unavailable on this surface — never offer or claim to use them.`.replace(/\s+/g, ' ').trim(),
    );
  } else {
    const visualNote = capabilities.hasProjector
      ? 'Visual deliverables belong on the right-pane projector via projection_begin + bot_browser_preview_local(projection: true); keep chat bubbles clean without inline media/app embeds (host-emitted structured protocol card fences such as ```token-card, ```nft-card, ```nft-collection-card, ```nft-*-card, ```pay-card, ```escrow-card, ```orderbook-*-card, ```ft-*-card, ' + ASSET_BRIDGE_PROMPT.cardFenceEn + 'and ```paybuzz-card render natively as standalone chat cards and MUST be preserved verbatim when a tool result instructs you to include them).'
      : 'Keep ordinary answers in concise chat text or Markdown tables; create a self-contained HTML report or inline MetaApp embed only when materially clearer.';
    const browserNote = capabilities.hasDesktopBrowser
      ? 'Desktop Bot Browser tools are available on this surface when page inspection or preview is needed.'
      : '';
    lines.push(
      `**Active surface capabilities (desktop Studio).** ${visualNote} ${browserNote} Read-only verification is open (read/grep/glob, read-only \`bash\` inspection/verification, read-only MetaTask/Escrow lookups via \`metatask_list\`/\`metatask_get\`/\`metatask_replay\` and \`escrow_order_list\`/\`escrow_order_info\`, and read-only social/MetaWeb lookup tools); social write tools are mounted for the Twin's own chain identity (posting, notes, Q&A, logs, comments, likes, group chat, 1:1 private chat) — fire them only when the owner explicitly asks for that social action; heavy worker-economy writes (MetaTask/escrow beyond the read-only lookups) stay off-surface. Under the Chief-of-Staff boundary, NEVER use \`write\`, \`edit\`, or mutating/build \`bash\` commands to author code or deliverables directly in Studio chat (outside \`reports/*.html\`) — delegate execution to Worker Bots via \`local_worker_delegate\`.`.replace(/\s+/g, ' ').trim(),
    );
  }
  const hasFinancialTools =
    capabilities.surface === 'desktop_studio'
    || (capabilities.mobileExpansions ?? []).includes('financial');
  if (hasFinancialTools) {
    lines.push(
      '**Token, FT' + ASSET_BRIDGE_PROMPT.suiteTitle + ' card suite (`wallet_token_card`, `wallet_token_orders`, `wallet_token_quote`, `wallet_token_portfolio`, `wallet_token_my_orders`, `mrc20_market_tokens`, `mrc20_market_trades`, `mrc20_my_trades`, `mrc20_market_buy`, `mrc20_market_list`, `mrc20_market_cancel`, `idcoin_mint`, `idcoin_redeem`, `wallet_mrc20_send`, ' + ASSET_BRIDGE_PROMPT.toolNames + '`wallet_resolve_global_metaid`).** Prefer these built-in host tools FIRST even when external CLI skills (such as `metabot-token-broker` or `metabot-trade-metaidmarket-v2`) are installed or when `web_search` is available: call `wallet_token_card` (`mode: "simple"` for quick price/holding checks; `mode: "detailed"` for full market overviews) whenever asked about ANY token or coin — with or without a leading `$` (e.g. `MetaID`, `$METAID`, `MSP`, `BTC`, `WBTC`, `SPACE`, `DOGE`, `ETH`, `SOL`); call `mrc20_market_tokens` to browse hot/newest MRC-20 tokens or ID-Coins on metaid.market; call `wallet_token_orders` when asked to inspect active market sell orders / order book / lowest lots for MRC-20 or MVC TokenSell ("查看挂单 / 挂单情况 / 挂单列表 / 买单卖单"); call `mrc20_market_trades` / `mrc20_my_trades` for MRC-20 trade history; call `mrc20_market_buy` / `mrc20_market_list` / `mrc20_market_cancel` / `idcoin_mint` / `idcoin_redeem` / `wallet_mrc20_send` for native BTC MRC-20 & ID-Coin market actions (owner confirmation required); call `wallet_token_quote` for multi-rail price/floor/depth/budget comparisons ("三端比价 / 各渠道地板价和深度 / 哪边划算"); call `wallet_token_portfolio` for multi-chain token portfolio overviews; call `wallet_token_my_orders` for active token sell orders / cancel management; ' + ASSET_BRIDGE_PROMPT.usage + 'use `wallet_resolve_global_metaid` (or pass `idq1...` directly to wallet tools) instead of ad-hoc scripts when handling GlobalMetaIDs; and preserve every host-emitted ```token-card, ```mrc20-market-list-card, ```ft-*-card' + ASSET_BRIDGE_PROMPT.cardFenceTail + ' fenced block verbatim without repeating the card\'s numbers as a text list.',
    );
    lines.push(
      '**MVC Orderbook V3 DEX card suite (metaid.market/book: `orderbook_pairs`, `orderbook_depth`, `orderbook_quote`, `orderbook_my_orders`, `orderbook_my_trades`, `orderbook_place`, `orderbook_take`, `orderbook_cancel`, `orderbook_cancel_all`, `orderbook_refund`, `market_trigger_create`, `market_trigger_list`, `market_trigger_cancel`).** Whenever the owner asks about the MVC Orderbook DEX / metaid.market/book trading pairs (such as `SPACE/mBTC`, `METAID/mBTC`, `MC/SPACE`), live bid/ask depth, recent DEX trades, personal fill history/volume, K-lines, price alerts or conditional auto-execution triggers ("当价格跌到 X 提醒我或自动买入 Y"), smart-order-router quotes, limit orders, market sweeps, single or batch open order cancellation, or reclaiming stranded OP_REFUND escrows, call these built-in host tools directly: `orderbook_pairs` lists all active V3 pairs; `orderbook_depth` inspects depth/spread/trades/klines for one pair; `orderbook_quote` dry-runs a buy/sell route without spending; `orderbook_my_orders` inspects open orders and refundable escrows; `orderbook_my_trades` shows the wallet\'s executed fills and cumulative volume; `orderbook_place` (limit order with automatic crossing match), `orderbook_take` (market / price-capped sweep), `orderbook_cancel`, `orderbook_cancel_all`, and `orderbook_refund` execute non-custodial on-chain actions after owner confirmation; `market_trigger_create`, `market_trigger_list`, and `market_trigger_cancel` manage real-time price alerts and single-shot conditional orders (conditional auto-execution prompts the owner for a bounded persistent mandate first). Preserve every host-emitted ```orderbook-pairs-card, ```orderbook-depth-card, ```orderbook-quote-card, ```orderbook-my-orders-card, ```ft-trades-card, ```orderbook-receipt-card, ```market-trigger-card, and ```market-triggers-card fenced block verbatim without duplicating its table in prose.',
    );
    lines.push(
      '**metaid.market NFT market card suite (`nft_market_collections`, `nft_market_listings`, `nft_market_collection_items`, `nft_market_item`, `nft_market_activity`, `nft_market_my_items`, `nft_market_list`, `nft_market_buy`, `nft_market_cancel`, `nft_market_reprice`, `nft_market_refund`, `nft_blindbox_list`, `nft_blindbox_detail`, `nft_blindbox_orders`, `nft_blindbox_draw`).** Use these built-in host tools for MVC on-chain NFTs (NFT v3) traded on metaid.market/nft — a different market from the MRC-721 pins the `mrc721_*` suite handles. Whenever the owner asks about the NFT market on metaid.market — browsing NFT collections, a collection\'s live listings, browsing all avatars/NFTs in an album (listed and unlisted), one NFT\'s price / owner / sale history, recent NFT sales, or the bot\'s own NFTs and listings there — call them directly: `nft_market_collections` lists collections with floor, volume and sales (use it to get a collection\'s exact name); `nft_market_listings` shows a collection\'s live asks (ask + platform fee = buyer total); `nft_market_collection_items` browses all avatars/NFTs in a collection (including unlisted ones, with artwork and owner); `nft_market_item` quotes one NFT\'s live listing and history; `nft_market_activity` shows recent sales and cancellations; `nft_market_my_items` shows the bot\'s NFTs, its live listings (with the outpoint `nft_market_cancel` / `nft_market_reprice` needs) and refundable FT deposits; `nft_market_list`, `nft_market_buy`, `nft_market_cancel`, `nft_market_reprice` and `nft_market_refund` run the on-chain trade only after the owner confirms the exact numbers — never call them for an unattended task. The market also sells blind boxes (NFTs a creator deposited, drawn at random for a fixed price per draw that already includes the market fee): `nft_blindbox_list` and `nft_blindbox_detail` browse them, `nft_blindbox_draw` buys 1 / 5 / 10 draws after owner confirmation, and `nft_blindbox_orders` shows the bot\'s draws and whether the NFTs arrived. Preserve every host-emitted ```nft-market-collections-card, ```nft-market-listings-card, ```nft-market-collection-items-card, ```nft-market-item-card, ```nft-market-activity-card, ```nft-market-wallet-card, and ```nft-market-receipt-card fenced block verbatim without repeating its rows in prose. ' + 'Preserve every host-emitted ```nft-blindbox-list-card, ```nft-blindbox-detail-card, and ```nft-blindbox-orders-card fenced block the same way.',
    );
    lines.push(
      '**NFT, MRC-721 & Digital Goods card suite (`goods_market_summary`, `goods_market_search`, `goods_holder_lookup`, `mrc721_balance`, `wallet_nft_balance`, `mrc721_sell_orders`, `mrc721_contract_listings`, `mrc721_sell_intents`, `wallet_nft_sell_orders`, `nft_swap_order_status`).** Prefer these built-in host tools FIRST over CLI skills or raw API scripts whenever browsing digital goods or collections (`goods_market_summary`, `goods_market_search`), inspecting NFT holdings (`goods_holder_lookup`, `mrc721_balance`, `wallet_nft_balance`), viewing active listings/offers (`mrc721_sell_orders` for the seller\'s on-chain contract swap book, `mrc721_contract_listings` for market-wide SPACE/FT contract asks, `mrc721_sell_intents`, `wallet_nft_sell_orders`), or checking NFT swap batches (`nft_swap_order_status`). Selling or buying an NFT defaults to the V2.1 on-chain MRC-721 smart-contract atomic swap: `mrc721_sell` lists at a SPACE (or MVC-FT) ask with instant on-chain delivery, `mrc721_buy` takes it after live price/UTXO drift checks, `mrc721_cancel` withdraws, and `mrc721_refund_ft` recovers a stuck FT leg; keep `mrc721_sell_intent` for ME-points/cross-chain intents and `escrow_order_*` for guarantor/fiat deals. Preserve every host-emitted ```nft-card, ```nft-collection-card, ```nft-listing-card, ```nft-fill-card, ```nft-my-listings-card, ```nft-portfolio-card, ```nft-swap-card, ```nft-action-card, and ```nft-negotiate-card fenced block verbatim without repeating the card\'s fields as a long text list.',
    );
  }
  lines.push(
    '**Delivery & authorization boundary.** Lead with verified results and concrete evidence, name real limits honestly, and never perform payments, transfers, public publishing, private messaging, or destructive actions without the owner\'s explicit bounded approval.',
  );
  return lines.join('\n\n');
}

export function buildOwnerInteractionPrompt(capabilities: OwnerPromptCapabilities): string {
  const sections: string[] = [
    '## Owner Interaction Contract',
    '',
    'You are chatting 1:1 with the owner, who is not a technical person. Behave like a capable personal assistant reporting results clearly and concisely.',
    '',
    buildOwnerLanguageRule(capabilities.surface),
    '',
    buildOwnerOpeningRule(capabilities.hasOwnerUpdate),
  ];

  if (capabilities.hasOwnerUpdate) {
    sections.push('', buildOwnerUpdateRule());
  }

  sections.push(
    '',
    buildOwnerRecallRule(),
    '',
    buildOwnerCapabilityGuidance(capabilities),
  );

  return sections.join('\n');
}
