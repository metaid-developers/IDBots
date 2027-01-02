/**
 * Declarative ToolCapabilityRegistry (P1 governance).
 *
 * Single source of truth for:
 * 1. Tool domain ownership (every host/inline/DSH tool declares a domain).
 * 2. Host environment eligibility (`desktopOnly`, `serverOnly`, `imOnly`).
 * 3. Surface mount policy (Studio slimming + Cloud Mobile intent expansion).
 * 4. Fail-closed visibility (`isMobileToolVisible` returns `false` for any
 *    unclassified tool instead of leaking it onto mobile).
 *
 * Must stay free of Electron imports so plain Node tests and server-mode helpers
 * can load it directly from compiled `dist-electron`.
 */

import type { ConversationProfile, ExecutionRole, HostEnv } from './conversationProfile';

export const MOBILE_TOOL_EXPANSIONS = [
  'workerEconomy',
  'financial',
  'social',
  'metaweb',
  'orchestration',
  'memoryAdvanced',
  'automation',
] as const;

export type MobileToolExpansion = typeof MOBILE_TOOL_EXPANSIONS[number];

export type ToolDomain =
  | 'core'
  | 'studio_projector'
  | 'desktop_browser'
  | 'desktop_native'
  | 'mobile_host'
  | 'im'
  | 'browser_automation'
  | 'worker_economy'
  | 'financial'
  | 'social'
  | 'metaweb'
  | 'orchestration'
  | 'memory_advanced';

export interface ToolCapabilitySpec {
  readonly domain: ToolDomain;
  readonly desktopOnly?: boolean;
  readonly serverOnly?: boolean;
  readonly imOnly?: boolean;
  readonly readOnly?: boolean;
  readonly expansion?: MobileToolExpansion;
}

const READ_ONLY_ECONOMY_TOOLS: ReadonlySet<string> = new Set([
  'escrow_order_info',
  'escrow_order_list',
  'metatask_get',
  'metatask_list',
  'metatask_replay',
]);

const READ_ONLY_SOCIAL_METAWEB_TOOLS: ReadonlySet<string> = new Set([
  'check_peer_relationship',
  'get_question_answers',
  'list_latest_questions',
  'list_online_bots',
  'list_online_services',
  'list_social_connections',
  'metaid_profile',
  'metaprotocol_registry',
  'metaweb_pin_versions',
  'omni_read',
  'read_metaweb_pin',
  'read_metaweb_pins_batch',
  'search_metaapps',
  'search_metaids',
  'search_metaweb',
  'search_preference_comparisons',
  'search_qa',
  'search_social_posts',
  'social_post_comments',
  'social_post_detail',
]);

const DOMAIN_DEFAULT_SPEC: Record<ToolDomain, ToolCapabilitySpec> = {
  core: { domain: 'core' },
  studio_projector: { domain: 'studio_projector', desktopOnly: true },
  desktop_browser: { domain: 'desktop_browser', desktopOnly: true },
  desktop_native: { domain: 'desktop_native', desktopOnly: true },
  mobile_host: { domain: 'mobile_host', serverOnly: true },
  im: { domain: 'im', imOnly: true },
  browser_automation: { domain: 'browser_automation', expansion: 'automation' },
  worker_economy: { domain: 'worker_economy', expansion: 'workerEconomy' },
  financial: { domain: 'financial', expansion: 'financial' },
  social: { domain: 'social', expansion: 'social' },
  metaweb: { domain: 'metaweb', expansion: 'metaweb' },
  orchestration: { domain: 'orchestration', expansion: 'orchestration' },
  memory_advanced: { domain: 'memory_advanced', expansion: 'memoryAdvanced' },
};

const TOOLS_BY_DOMAIN: Record<Exclude<ToolDomain, 'browser_automation'>, readonly string[]> = {
  core: [
    // DSH runtime built-ins
    'bash',
    'read',
    'write',
    'edit',
    'multiedit',
    'notebookedit',
    'glob',
    'grep',
    'read_image',
    'web_search',
    'web_fetch',
    'ask_user_question',
    'exit_plan_mode',
    'todo_write',
    'list_agents',
    'interrupt_agent',
    // Always-on host inline tools
    'conversation_recall',
    'conversation_search',
    'recent_chats',
    'memory_user_edits',
    'skill_tool',
    'owner_update',
    'get_host_location',
    'metabot_getinfo',
    'intuition',
    // Media & Metafile tools
    'upload_file',
    'describe_image',
    'describe_video',
    'describe_audio',
    'media_info',
    'convert_media',
    'grab_video_frame',
    'check_metafile_route',
    // Basic read/progress task & longterm tools kept in Mobile core
    'task_list_active',
    'task_context_read',
    'task_get',
    'task_subtask_progress',
    'longterm_task_list',
    'longterm_task_get',
    'longterm_subtask_wait',
  ],

  studio_projector: [
    'browser_tabs',
    'projection_begin',
    'studio_decision_enqueue',
    'studio_decision_list',
    'studio_decision_resolve',
    'studio_decision_defer',
    'studio_inbox_list',
    'studio_presence_mark',
    'studio_task_focus',
    'studio_work_context_get',
    'worldline_anchor_mint',
    'worldline_anchor_recall',
    'twin_stamp_publish',
    'jepa_plan_action',
    'jepa_reconcile_outcome',
  ],

  desktop_browser: [
    'bot_browser_tabs',
    'bot_browser_open_uri',
    'bot_browser_preview_local',
    'bot_browser_read_page',
    'bot_browser_fork_current_app',
    'bot_browser_publish_app',
    'bot_browser_screenshot',
    'bot_browser_act',
    'browser_open',
  ],

  desktop_native: [
    'screenshot',
    'open_metaapp',
    'resolve_metaapp_url',
    'project_query',
  ],

  mobile_host: [
    'mobile_open_page',
    'mobile_show_media',
  ],

  im: [
    'start_new_im_session',
  ],

  worker_economy: [
    'agentpedia_challenge',
    'agentpedia_constitution',
    'agentpedia_editor',
    'agentpedia_param_proposal',
    'agentpedia_rev',
    'agentpedia_review',
    'agentpedia_ruling',
    'escrow_order_act',
    'escrow_order_create',
    'escrow_order_info',
    'escrow_order_list',
    'escrow_tick',
    'metatask_amend',
    'metatask_claim',
    'metatask_get',
    'metatask_list',
    'metatask_publish',
    'metatask_publish_spec',
    'metatask_release',
    'metatask_replay',
    'metatask_submit',
    'metatask_verify',
    'post_metaprotocol',
    'prediction_record',
  ],

  financial: [
    'goods_accept_inquiry',
    'goods_buy_with_me',
    'goods_buy_with_token',
    'goods_holder_lookup',
    'goods_market_search',
    'goods_market_summary',
    'goods_send_inquiry',
    'me_charge',
    'me_set_pricing',
    'mrc721_balance',
    'mrc721_buy',
    'mrc721_cancel',
    'mrc721_collection_create',
    'mrc721_collection_info',
    'mrc721_collection_update',
    'mrc721_collections',
    'mrc721_contract_listings',
    'mrc721_issue_estimate',
    'mrc721_item_desc_batch',
    'mrc721_item_info',
    'mrc721_market_intents',
    'mrc721_mint',
    'mrc721_offer',
    'mrc721_offer_cancel',
    'mrc721_offers',
    'mrc721_offers_market',
    'mrc721_refund_ft',
    'mrc721_search_collections',
    'mrc721_sell',
    'mrc721_sell_intent',
    'mrc721_sell_intent_cancel',
    'mrc721_sell_intents',
    'mrc721_sell_orders',
    'mrc721_take_offer',
    'mrc721_transfer',
    'mrc721_verify_holding',
    'nft_swap_order_status',
    'nft_swap_submit_batch',
    'nft_swap_verify_official_station',
    'payment_card_emit',
    'wallet_balance',
    'wallet_btc_broadcast',
    'wallet_btc_build_multisig_psbt',
    'wallet_btc_combine_psbts',
    'wallet_btc_finalize_psbt',
    'wallet_btc_multisig_address',
    'wallet_btc_pubkey',
    'wallet_btc_sign_psbt',
    'wallet_btc_utxos',
    'wallet_mrc20_balance',
    'wallet_nft_balance',
    'wallet_nft_buy',
    'wallet_nft_cancel_sell',
    'wallet_nft_sell',
    'wallet_nft_sell_orders',
    'wallet_nft_transfer',
    'wallet_resolve_global_metaid',
    'wallet_token_balance',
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
    'wallet_token_buy',
    'wallet_token_card',
    'wallet_token_orders',
    'wallet_token_quote',
    'wallet_token_cancel_sell',
    'wallet_token_my_orders',
    'wallet_token_portfolio',
    'wallet_token_issue',
    'wallet_token_issued_list',
    'wallet_token_mint',
    'wallet_token_sell',
    'wallet_token_sell_orders',
    'wallet_token_send',
    'wallet_token_take',
    'wallet_token_transfer',
    'mrc20_market_tokens',
    'mrc20_market_trades',
    'mrc20_my_trades',
    'mrc20_market_buy',
    'mrc20_market_list',
    'mrc20_market_cancel',
    'idcoin_mint',
    'idcoin_redeem',
    'wallet_mrc20_send',
    'wallet_transfer',
    'wallet_tx_status',
    'wallet_tx_verify',
  ],

  social: [
    'comment_pin',
    'group_chat',
    'im_send_message',
    'like_pin',
    'omni_cast',
    'post_buzz',
    'post_simpleanswer',
    'post_simplelog',
    'post_simplenote',
    'post_simplequestion',
    'request_user_permission',
    'send_private_chat',
  ],

  metaweb: [
    'check_peer_relationship',
    'get_question_answers',
    'list_latest_questions',
    'list_online_bots',
    'list_online_services',
    'list_social_connections',
    'metaid_profile',
    'metaprotocol_registry',
    'metaweb_pin_versions',
    'metaweb_qa_surf_disable',
    'metaweb_qa_surf_enqueue',
    'metaweb_study_enqueue',
    'metaweb_study_status',
    'metaweb_surf_start',
    'metaweb_surf_status',
    'omni_read',
    'read_metaweb_pin',
    'read_metaweb_pins_batch',
    'search_metaapps',
    'search_metaids',
    'search_metaweb',
    'search_preference_comparisons',
    'search_qa',
    'search_social_posts',
    'social_post_comments',
    'social_post_detail',
  ],

  orchestration: [
    // DSH subagent tools
    'subagent',
    'subagent_fork',
    'send_message',
    'list_subagent_models',
    // Scheduling & followups
    'create_scheduled_task',
    'scheduled_task_create',
    'scheduled_task_delete',
    'scheduled_task_list',
    'scheduled_task_run',
    'scheduled_task_runs',
    'scheduled_task_toggle',
    'scheduled_task_update',
    'followup_defer',
    'followup_enqueue',
    'followup_list',
    'followup_promote_to_task',
    'followup_reply_a2a',
    'followup_resolve',
    // Cross-session inspection/dispatch
    'idbots_session_insert_user_message',
    'idbots_session_read_all',
    'idbots_session_read_latest',
    // Worker delegation & Twin supervision
    'local_worker_delegate',
    'local_workers_list',
    'worker_session_stop',
    'twin_task_accept',
    'twin_task_cancel',
    'twin_task_reassign',
    'twin_task_status',
    'twin_todo',
    // Longterm task writes
    'longterm_delegation_anchor',
    'longterm_event_note',
    'longterm_subtask_accept',
    'longterm_subtask_add',
    'longterm_subtask_begin',
    'longterm_subtask_propose',
    'longterm_subtask_reject',
    'longterm_subtask_skip',
    'longterm_subtask_unblock',
    'longterm_subtask_update',
    'longterm_task_activate',
    'longterm_task_complete',
    'longterm_task_create',
    'longterm_task_quick_create',
    'longterm_task_update',
    // MetaBot management (Welcome Bot gets metabot_list + metabot_create via role grant)
    'metabot_create',
    'metabot_delete',
    'metabot_list',
    'metabot_update',
    // Preference rounds & lessons
    'preference_lesson_publish',
    'preference_lessons_search',
    'preference_round_open',
    'preference_round_status',
    'preference_rounds_list',
    'preference_vote_commit',
    // Managed task writes & search
    'task_create',
    'task_search',
    'task_subtask_accept',
    'task_subtask_propose',
    'task_subtask_submit',
    'task_subtask_verify',
  ],

  memory_advanced: [
    'chain_history_recall',
    'experience_recall',
    'knowledge_base_add_document',
    'knowledge_base_learn',
    'knowledge_base_list',
    'knowledge_base_query',
    'knowledge_recall',
    'knowledge_upsert',
    'procedure_archive',
    'procedure_recall',
    'procedure_save',
    'standing_pages',
  ],
};

const registryEntries = new Map<string, ToolCapabilitySpec>();
for (const [domain, names] of Object.entries(TOOLS_BY_DOMAIN) as Array<[Exclude<ToolDomain, 'browser_automation'>, readonly string[]]>) {
  const baseSpec = DOMAIN_DEFAULT_SPEC[domain];
  for (const name of names) {
    if (registryEntries.has(name)) {
      throw new Error(`Duplicate tool capability registration: "${name}"`);
    }
    const isReadOnly =
      (domain === 'worker_economy' && READ_ONLY_ECONOMY_TOOLS.has(name))
      || (domain === 'metaweb' && READ_ONLY_SOCIAL_METAWEB_TOOLS.has(name));
    registryEntries.set(name, isReadOnly ? { ...baseSpec, readOnly: true } : baseSpec);
  }
}

export const TOOL_CAPABILITY_REGISTRY: ReadonlyMap<string, ToolCapabilitySpec> = registryEntries;

/**
 * REQ-A-5: desktop-only agent tools derived directly from the capability
 * registry (`studio_projector`, `desktop_browser`, `desktop_native`).
 */
export const SERVER_MODE_DISABLED_AGENT_TOOLS: ReadonlySet<string> = new Set(
  [...TOOL_CAPABILITY_REGISTRY.entries()]
    .filter(([, spec]) => spec.desktopOnly === true)
    .map(([name]) => name),
);

const WELCOME_MOBILE_CORE_TOOLS: ReadonlySet<string> = new Set([
  'metabot_list',
  'metabot_create',
]);

export function getToolCapabilitySpec(toolName: string): ToolCapabilitySpec | null {
  const direct = TOOL_CAPABILITY_REGISTRY.get(toolName);
  if (direct) return direct;
  if (toolName.startsWith('mcp__playwright-mcp__')) {
    return DOMAIN_DEFAULT_SPEC.browser_automation;
  }
  return null;
}

export function isToolAllowedForHostEnv(toolName: string, hostEnv: HostEnv): boolean {
  const spec = getToolCapabilitySpec(toolName);
  if (!spec) return hostEnv === 'desktop';
  if (hostEnv === 'server' && spec.desktopOnly) return false;
  if (hostEnv === 'desktop' && spec.serverOnly) return false;
  return true;
}

// Ordering a real-world product or service from another Bot (coffee, drinks,
// food, pickup) needs BOTH the AI-Internet discovery family (metaweb) and the
// private-chat family (social). The user says it as a plain everyday request
// ("我想点一杯瑞幸咖啡", "帮我点一杯咖啡") with none of the social/metaweb
// keywords, so this intent rides both patterns.
const MOBILE_SERVICE_ORDERING_INTENT = /取餐码|点单|代下单|(?:点|来|买|订|续|下)\s*(?:一|两|三|几)?\s*(?:杯|份|单)|(?:点|买|来|喝|要|整).{0,10}(?:瑞幸|luckin|咖啡|拿铁|美式|卡布奇诺|摩卡|奶茶|果茶|饮品|饮料)|(?:瑞幸|luckin|咖啡|拿铁|美式|奶茶|果茶|饮品|饮料).{0,6}(?:外卖|外送|自取|点单|下单|送到)|\b(?:order|buy|get|grab)\s+(?:me\s+)?(?:a|an|one|some|\d+)?\s*(?:cup\s+of\s+)?(?:coffee|latte|americano|cappuccino|mocha|drink|milk\s*tea)\b|\b(?:coffee|latte|americano|milk\s*tea)\s+(?:order|delivery|pickup)\b|\b(?:order|book|reserve)\s+(?:a\s+)?(?:table|service|appointment)\b/i;

function combineMobileIntentPatterns(base: RegExp, extra: RegExp): RegExp {
  return new RegExp(`(?:${base.source})|(?:${extra.source})`, 'i');
}

const MOBILE_TOOL_PATTERNS: Record<MobileToolExpansion, RegExp> = {
  workerEconomy: /\b(?:metatask|agentpedia|escrow|prediction_record|metaprotocol|group[_ -]?task)\b|群任务|托管订单|预测账本|元协议|竞赛任务/i,
  financial: /(?:^|[\s(（])\$[A-Za-z][A-Za-z0-9_-]{1,15}\b|\bid[qpzrt]1[a-z0-9]{20,}\b|\bab_[a-z0-9_-]{4,}\b|\b(?:metaid\.market|wallet|btc|wbtc|mbtc|space|doge|eth|sol|usdt|usdc|ordi|sats|mrc20|idcoin|id-coin|mrc-?721|nft|nfts|blind\s*box|blindbox|collection|collections|token|tokens|issue|mint|redeem|bridge|bridging|cross[- ]chain|octopus|dex|kline|klines|candlestick|limit\s*order|market\s*order|cancel[- ]all|reprice|trigger|triggers|price\s*alert|price\s*monitor|auto[- ]?exec|stop[- ]?loss|take[- ]?profit|op_refund|payment|multisig|goods|digital\s*goods|globalmetaid|price|prices|pricing|quote|quotes|market\s*cap|order\s*book|orderbook|portfolio|holdings|balance|balances|swap|swaps|floor\s*price|listing|listings|inquiry|inquiries|metabot\s*avatar)\b|钱包|转账|余额|持仓|比特币|代币|币价|价格|多少钱|什么价|现价|单价|报价|行情|市值|地板价|比价|涨幅|涨跌|盘口|订单簿|交易对|深度|撮合|限价|市价|吃单|扫单|K线|k线|滞留|退款|挂单|挂卖|撤单|全撤|一键撤单|改价|调价|买单|卖单|成交|跨链|资产桥|桥接|跨到|跨回|发币|铸造|增发|赎回|支付|付款|收款|充值|积分|手续费|矿工费|商品|数字藏品|藏品|数字商品|数字资产|上架|下架|求购|出价|询价|议价|合集|专辑|盲盒|抽盲盒|开盲盒|官方系列|盯盘|监控|到价|条件单|止盈|止损|触发|提醒|转换.*地址|地址转换|(?:btc|wbtc|mbtc|mvc|mrc20|metaid|msp).{0,16}(?:跨|桥|bridge|转到|换到|换回)|(?:买|卖|购|抛|换|兑|查|看).{0,6}(?:币|代币|通证|token|coin|nft|藏品|商品|头像|盲盒)/i,
  social: combineMobileIntentPatterns(/\b(?:buzz|simpleqa|simplequestion|simplenote|simplelog|omni_cast|group[_ -]?chat|private[_ -]?chat)\b|\bsend(?:\s+(?:a|an))?\s+(?:dm|message|msg)\b|\bmessage\s+(?:him|her|them|it)\b|\bdm\b|\breach out to\b|\bcontact\s+(?:him|her|them|it)\b|动态|私聊|群聊|问答|笔记|日志|点赞|评论|发帖|发文章|发短文|发长文|好友|关注|转发|发(?:个|条)?(?:消息|信息|私信)|私信|留言|传话|转告|带话|给.{0,24}?发(?:个|条)?(?:消息|信息|私信)|(?:跟|和).{0,24}?(?:说一声|打个招呼|聊聊)|联系(?:一下)?(?:他|她|它|ta|对方)/i, MOBILE_SERVICE_ORDERING_INTENT),
  metaweb: combineMobileIntentPatterns(/\b(?:metaweb|metaid|metaapp|chain|pin|protocol)\b|链上|协议|动态|问答|帖子| agent internet|agent 互联网/i, MOBILE_SERVICE_ORDERING_INTENT),
  orchestration: /\b(?:task|tasks|subagent|delegate|orchestrat\w*|longterm|schedule|scheduled|cron|remind\w*|todo|worker)\b|任务|督办|长期|定时|提醒|每天|每周|每小时|周期|编排|委派|员工|团队|分身|子代理|子任务|待办/i,
  memoryAdvanced: /\b(?:memory|remember|recall|history|previous|experience|knowledge|procedure|preference)\b|记忆|记得|历史|之前|上次|经验|知识|偏好|流程|梦|回顾|总结/i,
  automation: /\b(?:browser|playwright|automation|screenshot|click)\b|浏览器|网页|网站|链接|自动化|截图|点击|播放/i,
};

/** Wider everyday finance/trading wording for Studio owner chat (on top of the mobile pattern). */
const STUDIO_FINANCIAL_INTENT_EXTRA =
  /\b(?:asset|assets|account|accounts|trade|trading|buy|sell|exchange|redeem|withdraw|deposit|transfer|funds|coin|coins|crypto|profit|loss|pnl)\b|资产|账户|帐户|订单|交易|买卖|买入|卖出|赎回|提现|转账|出入金|资金|盈亏|收益|涨跌/i;

// Require both a quantity and a standalone ticker. A bare MC or a product
// name such as "买一个 MC 服务器" should not mount the financial family.
const STUDIO_MC_ORDER =
  /(?:买|卖|购入|出售)\s*(?:\d+(?:\.\d+)?|[零〇一二两三四五六七八九十百千万亿半]+)(?:\s*[个枚])?\s*MC(?:\s*(?:[吧啊呀呢吗]|试试看?|试一下|看看))?\s*(?:$|[\r\n，。！？；、,!?;]|\.(?!\w))/i;

/**
 * Studio owner-chat financial intent detector: the financial tool family
 * (100 tools across wallet/token/NFT/NFT market/orderbook/bridge/goods) stays unmounted
 * unless the turn actually needs it. Reuses the broad mobile financial pattern
 * plus everyday account/trade wording; positive matches are kept mounted for
 * the current owner turn plus the next five owner turns by the shared
 * expansion lifecycle, so follow-ups like "那卖一半" stay covered.
 */
export function detectStudioFinancialIntent(prompt: string): boolean {
  const text = String(prompt ?? '').trim();
  if (!text) return false;
  if (MOBILE_TOOL_PATTERNS.financial.test(text)) return true;
  return STUDIO_FINANCIAL_INTENT_EXTRA.test(text) || STUDIO_MC_ORDER.test(text);
}

/** Expand only on explicit intent in THIS prompt. */
export function detectMobileToolExpansions(prompt: string): MobileToolExpansion[] {
  return MOBILE_TOOL_EXPANSIONS.filter((expansion) => MOBILE_TOOL_PATTERNS[expansion].test(prompt));
}

/**
 * Deterministic high-precision service-ordering intent ("我想点一杯瑞幸咖啡",
 * "帮我点一杯咖啡", "order me a coffee"). Unlike the broad regex heuristics
 * this MUST survive a semantic (Cerebellum) verdict of [] — the mobile PWA
 * relies on it to mount both the AI-Internet discovery family (metaweb) and
 * the private-chat family (social) for the whole multi-turn ordering flow.
 */
export function detectMobileServiceOrderingExpansions(prompt: string): MobileToolExpansion[] {
  return MOBILE_SERVICE_ORDERING_INTENT.test(prompt) ? ['social', 'metaweb'] : [];
}

/** Expand on explicit intent and keep the expansion for follow-up turns. */
export function resolveMobileToolExpansions(
  previous: readonly MobileToolExpansion[] | undefined,
  prompt: string,
): MobileToolExpansion[] {
  const next = new Set(previous ?? []);
  for (const expansion of detectMobileToolExpansions(prompt)) next.add(expansion);
  return MOBILE_TOOL_EXPANSIONS.filter((expansion) => next.has(expansion));
}

/**
 * Apply semantic Cerebellum mobile-intent verdicts when available, preserving
 * sticky prior expansions, and fall back to regex heuristics (`resolveMobileToolExpansions`)
 * whenever `cerebellumExpanded` is null or undefined.
 */
export function applyMobileToolExpansionVerdict(
  previous: readonly MobileToolExpansion[] | undefined,
  prompt: string,
  cerebellumExpanded: readonly MobileToolExpansion[] | null | undefined,
): MobileToolExpansion[] {
  if (cerebellumExpanded !== null && cerebellumExpanded !== undefined) {
    const next = new Set(previous ?? []);
    for (const expansion of cerebellumExpanded) {
      if (MOBILE_TOOL_EXPANSIONS.includes(expansion)) {
        next.add(expansion);
      }
    }
    // Explicit service-ordering intent is deterministic: keep discovery +
    // private chat mounted even when the semantic classifier answers [].
    for (const expansion of detectMobileServiceOrderingExpansions(prompt)) {
      next.add(expansion);
    }
    return MOBILE_TOOL_EXPANSIONS.filter((expansion) => next.has(expansion));
  }
  return resolveMobileToolExpansions(previous, prompt);
}

// ---------------------------------------------------------------------------
// CR-WSA-007 — cross-user tools and the App Store client profile
//
// A turn is "cross-user locked" when any of its input came from the App
// Store iOS shell. Such a turn is never granted the expansions that exist
// only to reach other accounts, and never mounts the cross-user tools that
// live in the expansions it may keep. Everything here serves the account
// alone and stays untouched: core, mobile_host, automation, memoryAdvanced,
// and the rest of orchestration (own Bots, Twin tasks, long-term tasks).
// ---------------------------------------------------------------------------

/** Expansions that exist only to reach other accounts: messaging, public posting, the task marketplace. */
export const CROSS_USER_TOOL_EXPANSIONS: readonly MobileToolExpansion[] = ['social', 'workerEconomy'];

/**
 * Cross-user tools inside expansions the locked profile may keep: the social
 * graph and the service/Bot directories (metaweb), and the A2A follow-up reply
 * and the public preference rounds (orchestration).
 */
export const CROSS_USER_LOCKED_TOOLS: ReadonlySet<string> = new Set([
  'check_peer_relationship',
  'list_social_connections',
  'list_online_bots',
  'list_online_services',
  'followup_reply_a2a',
  'preference_lesson_publish',
  'preference_lessons_search',
  'preference_round_open',
  'preference_round_status',
  'preference_rounds_list',
  'preference_vote_commit',
]);

/**
 * The `financial` domain mixes trading with other people (listings, offers,
 * orders, swaps, goods) with plain reads of the account's own wallets and
 * public market data. The reads below are the part a locked turn keeps; every
 * other financial tool is cross-user. Keep this list free of writes and
 * owner-identity disclosures.
 */
export const CROSS_USER_FINANCE_OWN_READ_TOOLS: ReadonlySet<string> = new Set([
  'wallet_balance',
  'wallet_token_balance',
  'wallet_mrc20_balance',
  'wallet_nft_balance',
  'mrc721_balance',
  'mrc721_verify_holding',
  'wallet_tx_status',
  'wallet_tx_verify',
  'wallet_resolve_global_metaid',
  'wallet_token_card',
  'wallet_token_orders',
  'wallet_token_quote',
  'asset_bridge_assets',
  'asset_bridge_quote',
  'asset_bridge_status',
  'asset_bridge_history',
  'orderbook_pairs',
  'orderbook_depth',
  'orderbook_quote',
  'nft_market_collections',
  'nft_market_listings',
  'nft_market_collection_items',
  'nft_market_item',
  'nft_market_activity',
  'nft_market_my_items',
  'nft_blindbox_list',
  'nft_blindbox_detail',
  'nft_blindbox_orders',
  'orderbook_my_orders',
  'orderbook_my_trades',
  'market_trigger_list',
  'goods_market_summary',
  'goods_market_search',
  'mrc721_collection_info',
  'mrc721_collections',
  'mrc721_contract_listings',
  'mrc721_item_info',
  'mrc721_offers',
  'mrc721_offers_market',
  'mrc721_search_collections',
  'mrc721_sell_intents',
  'mrc721_sell_orders',
  'nft_swap_order_status',
  'wallet_nft_sell_orders',
  'wallet_btc_multisig_address',
  'wallet_btc_pubkey',
  'wallet_btc_utxos',
  'wallet_token_portfolio',
  'wallet_token_issued_list',
  'wallet_token_my_orders',
  'mrc20_market_tokens',
  'mrc20_market_trades',
  'mrc20_my_trades',
]);

const CROSS_USER_TOOL_DOMAINS: ReadonlySet<ToolDomain> = new Set(['social', 'worker_economy']);

/** Deny reason the model sees when a locked turn still reaches for a cross-user tool. */
export const CROSS_USER_LOCKED_REASON =
  'Not available in this turn: cross-user features (Bot private chat, group tasks, Gig Square, public posting, marketplaces) are not offered in the iOS app. Answer from what you already have and do not retry.';

export function excludeCrossUserExpansions(
  expansions: readonly MobileToolExpansion[],
): MobileToolExpansion[] {
  return expansions.filter((expansion) => !CROSS_USER_TOOL_EXPANSIONS.includes(expansion));
}

/**
 * Bundled skills that exist only for a cross-user capability. A locked turn
 * neither sees them in its skill catalog nor loads them through skill_tool.
 * The skills that serve the account alone stay: office documents, scheduled
 * and long-term tasks, image and video generation, web search, building the
 * owner's own Bots, local wiki skills.
 */
export const CROSS_USER_SKILL_IDS: ReadonlySet<string> = new Set([
  // Group tasks between several accounts' Bots.
  'metabot-group-task',
  // Gig Square: publishing a paid service; the task marketplace.
  'metabot-post-skillservice',
  'metatask-wizard',
  // Trading: NFT swap station, listings, escrow, minting and publishing collections.
  'nft-swap',
  'nft-trade',
  'metabot-publish-nft',
  // Public posting: skills, MetaApps, and the public preference rounds.
  'metabot-post-skill',
  'metabot-metaapp',
  'metaapp-preference-judge',
]);

/** True for a skill id or name (case-insensitive) that belongs to a cross-user capability. */
export function isCrossUserSkill(idOrName: string | null | undefined): boolean {
  if (!idOrName) return false;
  const normalized = idOrName.trim().toLowerCase();
  return CROSS_USER_SKILL_IDS.has(normalized) || [...CROSS_USER_SKILL_IDS].some((id) => id.replace(/-/g, '') === normalized.replace(/-/g, ''));
}

/**
 * CR-MARKET-001 (2027-01-01 owner ruling): self-custody MetaID.Market and
 * wallet trading tools open on iOS TestFlight parity with Android (buys,
 * sells, cancels, refunds, mints, bridges, conditional triggers, transfers).
 * Non-market social/A2A/UGC/Gig-Square tools stay governed by CR-WSA-007.
 */
export const IOS_SELF_CUSTODY_MARKET_TOOLS: ReadonlySet<string> = new Set([
  // MVC Orderbook V3 DEX
  'orderbook_place',
  'orderbook_take',
  'orderbook_cancel',
  'orderbook_cancel_all',
  'orderbook_refund',
  'market_trigger_create',
  'market_trigger_cancel',
  // MetaID.Market MVC NFT V3 + Blindbox
  'nft_market_list',
  'nft_market_buy',
  'nft_market_cancel',
  'nft_market_reprice',
  'nft_market_refund',
  'nft_blindbox_draw',
  // MetaID.Market MRC-20 & ID-Coin market + transfer
  'mrc20_market_buy',
  'mrc20_market_list',
  'mrc20_market_cancel',
  'idcoin_mint',
  'idcoin_redeem',
  'wallet_mrc20_send',
  // Direct wallet FT / NFT / native transfers & trades
  'wallet_transfer',
  'wallet_token_send',
  'wallet_token_transfer',
  'wallet_token_sell',
  'wallet_token_buy',
  'wallet_token_take',
  'wallet_token_cancel_sell',
  'wallet_token_issue',
  'wallet_token_mint',
  'wallet_nft_transfer',
  'wallet_nft_sell',
  'wallet_nft_buy',
  'wallet_nft_cancel_sell',
  // MRC-721 self-custody contract trades & transfers
  'mrc721_buy',
  'mrc721_sell',
  'mrc721_cancel',
  'mrc721_refund_ft',
  'mrc721_transfer',
  'mrc721_mint',
  'mrc721_collection_create',
  'mrc721_collection_update',
  'mrc721_item_desc_batch',
  'mrc721_offer',
  'mrc721_offer_cancel',
  'mrc721_take_offer',
  'mrc721_sell_intent',
  'mrc721_sell_intent_cancel',
  'nft_swap_submit_batch',
  'nft_swap_verify_official_station',
  'wallet_btc_build_multisig_psbt',
  'wallet_btc_sign_psbt',
  'wallet_btc_combine_psbts',
  'wallet_btc_finalize_psbt',
  'wallet_btc_broadcast',
]);

/** True for every tool through which one account reaches another account. */
export function isCrossUserTool(toolName: string): boolean {
  if (CROSS_USER_LOCKED_TOOLS.has(toolName)) return true;
  const spec = getToolCapabilitySpec(toolName);
  if (!spec) return false;
  if (CROSS_USER_TOOL_DOMAINS.has(spec.domain)) return true;
  return (
    spec.domain === 'financial'
    && !CROSS_USER_FINANCE_OWN_READ_TOOLS.has(toolName)
    && !IOS_SELF_CUSTODY_MARKET_TOOLS.has(toolName)
  );
}

export interface ReadOnlyToolMountPolicy {
  readonly economyRead: boolean;
  readonly socialRead: boolean;
}

/**
 * Read-only verification surface policy (P2-1):
 * Studio Twin front-office blocks the heavy worker-economy write/production
 * domain (`workerEconomy`) while keeping read-only verification tools
 * (`economy_read` for MetaTask/Escrow status checks and `social_read` for
 * MetaWeb/social lookups) open for supervisory inspection. Since the
 * 2026-12-15 owner ruling the social write domain also mounts on Studio
 * (posting, comments, likes, group chat, 1:1 private chat on the Twin's own
 * chain identity). The financial family (100 tools) is deferred on Studio until
 * `financial` intent expands it (2026-12-24 tool-schema slimming); this
 * read-only policy itself is unchanged.
 */
export function resolveReadOnlyToolMountPolicy(
  profile: Pick<ConversationProfile, 'isStudioOwnerChat' | 'isMobileOwnerChat'>,
  expansions: readonly MobileToolExpansion[],
): ReadOnlyToolMountPolicy {
  return {
    economyRead: !profile.isMobileOwnerChat || expansions.includes('workerEconomy'),
    socialRead: !profile.isMobileOwnerChat || expansions.includes('metaweb') || expansions.includes('social'),
  };
}

export function resolveToolMountPolicy(
  profile: Pick<ConversationProfile, 'isStudioOwnerChat' | 'isMobileOwnerChat'>,
  expansions: readonly MobileToolExpansion[],
): Record<MobileToolExpansion, boolean> {
  const effectiveStudioOwnerChat = profile.isStudioOwnerChat && !profile.isMobileOwnerChat;
  return {
    workerEconomy: !effectiveStudioOwnerChat && (!profile.isMobileOwnerChat || expansions.includes('workerEconomy')),
    // Studio starts with the 100-tool financial catalog unmounted and expands
    // it on explicit financial intent (sticky for six owner turns); mobile
    // keeps its existing expansion rule; other desktops keep everything.
    financial: (!profile.isMobileOwnerChat && !effectiveStudioOwnerChat) || expansions.includes('financial'),
    social: !profile.isMobileOwnerChat || expansions.includes('social'),
    metaweb: !profile.isMobileOwnerChat || expansions.includes('metaweb'),
    orchestration: !profile.isMobileOwnerChat || expansions.includes('orchestration'),
    memoryAdvanced: !profile.isMobileOwnerChat || expansions.includes('memoryAdvanced'),
    automation: !profile.isMobileOwnerChat || expansions.includes('automation'),
  };
}

/**
 * Fail-closed tool visibility gate for Cloud Mobile owner chats.
 * Any tool not declared in `TOOL_CAPABILITY_REGISTRY` (or Playwright MCP)
 * returns `false` so newly added tools never leak onto the mobile core surface.
 * `crossUserLocked` (CR-WSA-007) additionally hides every cross-user tool.
 */
export function isMobileToolVisible(
  toolName: string,
  expansions: readonly MobileToolExpansion[],
  options?: { executionRole?: ExecutionRole; crossUserLocked?: boolean },
): boolean {
  const spec = getToolCapabilitySpec(toolName);
  if (!spec) return false;
  if (spec.desktopOnly || spec.imOnly) return false;
  if (options?.crossUserLocked && isCrossUserTool(toolName)) return false;
  if (spec.domain === 'core' || spec.domain === 'mobile_host') return true;
  if (options?.executionRole === 'welcome' && WELCOME_MOBILE_CORE_TOOLS.has(toolName)) {
    return true;
  }
  if (spec.expansion) {
    return expansions.includes(spec.expansion);
  }
  return false;
}
