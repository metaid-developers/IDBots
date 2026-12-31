/**
 * Asset bridge kill switch for MetaID Market Bridge (metaid.market/bridge).
 *
 * When set to `false` (masked):
 *   - MetaBot is given no `asset_bridge_*` tools (buildAssetBridgeAgentTools
 *     returns an empty list).
 *   - No system prompt advertises the tools, the card fence, or the capability
 *     (the ASSET_BRIDGE_PROMPT fragments below collapse to empty strings).
 *   - AssetBridgeService refuses to quote, refresh, confirm, or list assets, so
 *     no path other than the tool mount can start a new bridge either.
 *
 * Tracking of already-broadcast bridges (startup recovery, polling, arrival
 * notices, on_complete wake) stays live regardless of this switch so an
 * owner-confirmed transfer is never silently dropped.
 */
export const ASSET_BRIDGE_ENABLED: boolean = true;

/** Error text returned by every refused entry point while masked. */
export const ASSET_BRIDGE_DISABLED_MESSAGE =
  'The asset bridge is temporarily unavailable while the bridge service is being upgraded.';

/**
 * Prompt fragments for the asset bridge. Every fragment is an empty string
 * while masked, so a prompt never advertises a tool or a card the host does
 * not mount. Each fragment carries its own separator so the surrounding
 * sentence or list stays well-formed in both states.
 */
export const ASSET_BRIDGE_PROMPT = ASSET_BRIDGE_ENABLED
  ? {
      /** "...FT" + suiteTitle + " card suite (...)" */
      suiteTitle: ' & Asset Bridge',
      /** "...`wallet_token_my_orders`, " + toolNames + "`wallet_resolve_global_metaid`)" */
      toolNames: '`asset_bridge_assets`, `asset_bridge_quote`, `asset_bridge_status`, `asset_bridge_history`, ',
      /** "...cancel management; " + usage + "use `wallet_resolve_global_metaid`..." */
      usage:
        'call `asset_bridge_assets` to check supported MetaID Market Bridge pairs/limits (BTC ⇄ mBTC, MRC-20 ⇄ MVC such as MC and METAID), `asset_bridge_quote` only to prepare an owner-confirmed MVC ⇄ BTC / MRC-20 ⇄ MVC bridge quote (it never starts a bridge), `asset_bridge_status` for one bridge job, and `asset_bridge_history` for recent cross-chain bridge records; ',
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
