/**
 * Asset bridge kill switch.
 *
 * The built-in Octopus asset bridge is MASKED — not removed — while the bridge
 * backend API is upgraded. While masked:
 *
 *   - MetaBot is given no `asset_bridge_quote` / `asset_bridge_status` tools
 *     (buildAssetBridgeAgentTools returns an empty list).
 *   - No system prompt advertises the tools, the card fence, or the capability
 *     (the ASSET_BRIDGE_PROMPT fragments below collapse to empty strings).
 *   - AssetBridgeService refuses to quote, refresh, or confirm, so no path
 *     other than the tool mount can start a new bridge either.
 *
 * What stays live on purpose: the service code, its IPC surface, the renderer
 * cards, and the tracking of bridges that were already broadcast before the
 * mask (startup recovery, polling, arrival notices, on_complete wake). An
 * owner-confirmed transfer must never be silently dropped.
 *
 * Re-enable: set ASSET_BRIDGE_ENABLED to `true`. Nothing else has to change —
 * the tests are written switch-aware and pass in both states.
 */
export const ASSET_BRIDGE_ENABLED: boolean = false;

/** Error text returned by every refused entry point while masked. */
export const ASSET_BRIDGE_DISABLED_MESSAGE =
  'The asset bridge is temporarily unavailable while the bridge service is being upgraded.';

/**
 * Prompt fragments for the asset bridge. Every fragment is an empty string
 * while masked, so a prompt never advertises a tool or a card the host does
 * not mount. Each fragment carries its own separator so the surrounding
 * sentence or list stays well-formed in both states, and the enabled prompt
 * stays byte-identical to the pre-mask text.
 */
export const ASSET_BRIDGE_PROMPT = ASSET_BRIDGE_ENABLED
  ? {
      /** "...FT" + suiteTitle + " card suite (...)" */
      suiteTitle: ' & Asset Bridge',
      /** "...`wallet_token_my_orders`, " + toolNames + "`wallet_resolve_global_metaid`)" */
      toolNames: '`asset_bridge_quote`, `asset_bridge_status`, ',
      /** "...cancel management; " + usage + "use `wallet_resolve_global_metaid`..." */
      usage:
        'call `asset_bridge_quote` only to prepare an owner-confirmed MVC ⇄ BTC / MRC-20 ⇄ MVC bridge quote (it never starts a bridge) and `asset_bridge_status` for bridge job status; ',
      /** "NFT/digital goods" + mobileWebSearchException + " queries when financial tools are active" */
      mobileWebSearchException: ', and asset bridge',
      /** "NFTs/digital goods" + mobileCardCapability + ")" */
      mobileCardCapability: ', or cross-chain asset bridges',
      /** English card list middle item: "```ft-*-card, " + cardFenceEn + "```nft-*-card" */
      cardFenceEn: '```asset-bridge-card, ',
      /** Chinese card list middle item: "```ft-action-card、" + cardFenceZh + "```paybuzz-card" */
      cardFenceZh: '```asset-bridge-card、',
      /** English card list last item: "```ft-*-card" + cardFenceTail + " fenced block" */
      cardFenceTail: ', and ```asset-bridge-card',
    }
  : {
      suiteTitle: '',
      toolNames: '',
      usage: '',
      mobileWebSearchException: '',
      mobileCardCapability: '',
      cardFenceEn: '',
      cardFenceZh: '',
      cardFenceTail: '',
    };
