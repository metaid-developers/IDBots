# CR-MARKET-001 — MetaID.Market Deep Integration & iOS TestFlight Mobile Parity

- **Status:** Approved by owner (2027-01-01 owner ruling on 5 integration decisions)
- **Date:** 2027-01-01
- **Contract:** `docs/cloud-mobile/02-ipc-allowlist-v1.md` (`1.5.0` → `1.6.0`) and `CR-WSA-007` iOS tool visibility boundary for MetaID.Market self-custody trading
- **Affected parties:** WS-A (gateway allowlist & tool registry), WS-E (mobile client), security review
- **Compatibility:** Backward-compatible minor expansion. Desktop behavior is unchanged. No new unconfirmed spend path is opened over IPC: all new direct-action card channels are read-only, self-reclaim (cancel/refund back to own wallet), or mandate/trigger lifecycle controls for already-approved commitments.

## 1. Owner Ruling: iOS TestFlight Full Market Parity (Amendment to CR-WSA-007)

Under the 2027-01-01 owner ruling, the iOS native shell targets TestFlight parity with Android for all self-custody `metaid.market` and wallet capabilities (MRC-20 / ID-Coin trading, MVC Orderbook V3 trading, cross-chain Asset Bridge, NFT Market V3 + Blindbox, and price-monitoring conditional orders).

- `src/main/libs/toolCapabilityRegistry.ts` introduces `IOS_SELF_CUSTODY_MARKET_TOOLS` and exempts those self-custody trading, bridging, conditional-trigger, and wallet tools from `isCrossUserTool()` while keeping non-market social/UGC/A2A/Gig-Square gates (`social`, `worker_economy`, `goods_*`, `me_charge`, `me_set_pricing`, `CROSS_USER_INVOKE_CHANNELS`) intact.

## 2. Allowlist Changes (`1.5.0` → `1.6.0`)

### 2.1 Reconcile Existing Market Channels Into `02-ipc-allowlist-v1.md`

Documents previously implemented channels in `src/main/gateway/allowlist.ts` so `02` and `allowlist.ts` stay strictly aligned:
- Invoke: `ftTrade:mandateRespond` (P1), `ftTrade:getBatchProgress` (P1), `ftTrade:cancelBatchOrders` (P1), `goodsTrade:getBuyerBalance` (P1), `goodsTrade:getContractBuyerPreview` (P1), `goodsTrade:buyWithMe` (N), `goodsTrade:buyWithContract` (N), `paybuzz:getItem` (P1), `paybuzz:getUnlocked` (P1), `paybuzz:unlock` (P1), `paybuzz:publish` (N).
- Events: `ftTrade:mandatePrompt` (P1), `ftTrade:orderFilled` (P1), `goodsTrade:purchaseSettled` (P1), `goodsTrade:autoSold` (P1), `goodsTrade:orderRejected` (P1), `nftSwap:orderCompleted` (P1), `paybuzz:unlocked` (P1), `paybuzz:unlockRejected` (P1), `paybuzz:royaltyEarned` (P1).

### 2.2 New P1 Channels for MetaID.Market Card Interactivity & Resync

| Channel | Kind | Tier | Purpose & Security Basis |
|---|---|---|---|
| `ftTrade:listPendingMandates` | invoke | **P1** | Read-only resync of active unexpired FT mandate prompts after mobile reconnect (mirrors `mobile:permission:listPending`). |
| `assetBridge:list` | invoke | **P1** | Read-only list of recent bridge jobs for the owner's MetaBot (powers `asset-bridge-history-card`). |
| `marketTrigger:list` | invoke | **P1** | Read-only list of price-monitor alerts and conditional orders. |
| `marketTrigger:get` | invoke | **P1** | Read-only lookup of a single price-monitor/conditional trigger. |
| `marketTrigger:cancel` | invoke | **P1** | Owner cancels an active trigger and revokes its bound mandate; prevents funds movement. |
| `marketTrigger:pause` | invoke | **P1** | Owner pauses an active trigger; prevents funds movement. |
| `marketTrigger:resume` | invoke | **P1** | Owner resumes a paused trigger only while its pre-approved mandate remains valid and unexpired. |
| `marketTrigger:updated` | event | **P1** | Live trigger status updates (watching → triggered → completed / paused / cancelled / expired). |
| `orderbook:getDepth` | invoke | **P1** | Read-only live refresh of pair depth, recent trades, and K-lines for `OrderbookDepthCard`. |
| `orderbook:getMyOrders` | invoke | **P1** | Read-only live refresh of own open orders and refundable escrows for `OrderbookMyOrdersCard`. |
| `orderbook:cancelOrder` | invoke | **P1** | Owner clicks Cancel on an existing own open order; returns locked funds solely to own wallet (zero external payout). |
| `orderbook:refundFillers` | invoke | **P1** | Owner clicks Reclaim OP_REFUND; reclaims stranded contract funds solely to own wallet. |
| `orderbook:orderFilled` | event | **P1** | Passive order-fill push notification from Orderbook V3 WS/watcher. |
| `nftMarket:getListings` | invoke | **P1** | Read-only in-card pagination, sorting, currency filtering, and search on `NftMarketListingsCard`. |
| `nftMarket:getCollectionItems` | invoke | **P1** | Read-only paginated full-collection item/avatar browse (including unlisted token indices). |
| `nftMarket:cancelListing` | invoke | **P1** | Owner clicks Cancel on an existing own NFT listing; returns own NFT solely to own wallet. |
| `nftMarket:refundDeposit` | invoke | **P1** | Owner clicks Refund on a stranded FT buy deposit; returns own FT solely to own wallet. |

## 3. Security Boundary

- **No new spend initiation over raw IPC**: creating new trades, new bridge quotes, new listings, or new conditional-order mandates stays inside owner-confirmed agent tools (`confirmAssetAction`, `OrderbookApprovalCard`, `FtMandateConfirmModal`, `AssetBridgeCard`).
- **Preload / Contract Sync**: each new preload method is added together with its main-process handler and `node scripts/generate-ipc-contract.mjs` regeneration.
