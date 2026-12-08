# MRC-721 Contract Swap — metaso-p2p Indexer Enhancement Requirements

Handoff from IDBots (v2.1 on-chain MRC-721 atomic swap integration) to the
`metaso-p2p` backend team. Source contract/API reference:
`mvcswap-core/docs/MRC721-CONTRACT-SWAP-INTEGRATION.md` (Protos 104/105/106,
`/api/mrc721/contract/*`). Everything IDBots shipped depends on the indexed
REST surface staying exactly as specified there; the requirements below are
additions and formalizations, not renegotiations.

## 1. What IDBots now runs on this surface

- **Host tools**: `mrc721_sell` / `mrc721_buy` / `mrc721_cancel` /
  `mrc721_refund_ft` (on-chain smart-contract atomic swap, the default rail),
  `mrc721_sell_orders` (seller contract book bundle),
  `mrc721_contract_listings` (market-wide discovery).
- **Signing**: subprocess worker with the zero-compiler portable 8-file SDK
  (`mvcswap-core/tslib`), never in the Electron main process.
- **Chat UI**: `nft-card` / `nft-listing-card` / `nft-fill-card` render
  contract listings; the personal MetaApp shop
  (`METAAPPs/personal-goods-shop`) fetches
  `GET /api/mrc721/contract/listings?seller=<globalMetaId>&size=50&active=true`
  directly from its webview and renders the SPACE/FT ask verbatim.
- **Fail-closed drift checks**: before broadcasting a buy, IDBots re-fetches
  `GET /api/mrc721/contract/listing/info?itemPinId=...` and aborts on any of:
  listing gone/inactive, `listingOutpoint` changed, price rail changed
  (`totalPriceSats` for SPACE, `tokenCodeHash`+`tokenId`+`totalTokenAmount`
  for FT), or `highFee` without explicit user opt-in.
- **Recovery**: a local SQLite checkpoint table tracks FT
  PrepTx/DepositTx/SettleTx legs; `mrc721_refund_ft` builds the refund from a
  stored checkpoint.

## 2. Guarantees already relied on — please freeze

1. **Envelope and field names** of `ContractListingDTO` (§3.2 of the
   integration guide), including `totalPriceSats` / `totalTokenAmount` as
   decimal strings and FT amounts parsed with `BigInt` only.
2. **0-conf overlay reconciliation**: a spent listing outpoint must flip the
   row to `active:false` / drop it from `active=true` pages promptly,
   mempool-included. IDBots treats a stale `active:true` row as buy-side
   drift and fails closed, so false-actives translate directly into refused
   purchases.
3. **`highFee` rule frozen**: `fee > price || fee > 20%`, hidden by default
   (`includeHighFee=false`), always included by
   `/api/mrc721/contract/listing/info`.
4. **Ownership projection**: `/api/mrc721/item/info` reports
   `ownerAddress: "contract:<hash160>"` plus `activeContractListing` while
   escrowed; collection summaries dedupe contract-listed items into
   `listedCount` / `listedItemCount`.
5. **Trade attribution**: only selector `0x00` `sell()` settlements write
   `market/trades` rows with `verifiedSource: "contract_swap"`; cancels,
   contract-to-contract moves, and burns never do.
6. **Personal-shop CORS**: the MetaApp webview fetches
   `/api/mrc721/contract/listings` cross-origin; keep this endpoint open to
   `metaapp://`/bundled-shop origins with sane rate limits (current behavior
   works; do not introduce an auth requirement).

## 3. Enhancement requirements

### R-1 — Seller-scoped contract order history (P1)

`mrc721_sell_orders` must render sold/cancelled/refunded history, but
`/api/mrc721/contract/listings` only answers active rows and
`/api/mrc721/market/trades` is buyer/seller-agnostic with no listing linkage.

**Ask**: `GET /api/mrc721/contract/orders?seller=<address|globalMetaId|hash160>`
returning terminal + historical contract rows: `itemPinId`,
`listingOutpoint`, `paymentType`, ask (`priceSats`/`totalPriceSats` or FT
fields), `status` (`active|sold|cancelled|refunded`), settled/cancel txid,
timestamps, and counterparty (buyer globalMetaId when resolved). Support
`status=` and `size`/`cursor` paging. Keep the status vocabulary aligned with
the six IDBots-rendered states above (both `cancelled` and `canceled` spellings
accepted client-side, but pick one canonically server-side).

**Acceptance**: a seller with 3 sold + 2 cancelled + 1 active listing sees all
six rows with correct statuses and txids; `active=true` rows match
`/contract/listings` output for the same seller.

### R-2 — Public FT swap-leg checkpoint status (P1)

FT refund recovery currently lives only in each IDBots install's local SQLite
checkpoint table. A user who switches device/wallet loses the ability to
rebuild a refund.

**Ask**: `GET /api/mrc721/contract/ft/legs?itemPinId=...` (or a
`?seller=`/`?buyer=` scan) exposing per-listing FT leg state derived from the
chain: `prepTxId`, `depositTxId`, `settleTxId`, `refundTxId` (whichever
exist), phase (`prepared|deposited|settled|refunded`), and the timelock
expiry height when in the refundable window. Read-only; no key material.

**Acceptance**: given a mainnet FT listing whose buyer posted a DepositTx but
never settled, the endpoint reports `phase: deposited` + expiry height, and
IDBots `mrc721_refund_ft` can build a valid RefundTx from that response alone
(without a local checkpoint).

### R-3 — Contract event stream for live cards (P2)

Card liveness currently polls `/contract/listing/info` on render/refresh.
A push feed would make sold/cancelled cards update in real time.

**Ask**: WebSocket or SSE channel (e.g. `/api/mrc721/contract/events`)
emitting `listing.created`, `listing.cancelled`, `listing.sold`,
`ft.leg.deposited`, `ft.leg.settled`, `ft.leg.refunded` with the
`ContractListingDTO` (or its itemPinId + delta). Must tolerate reconnects
(last-event-id or from-height replay).

**Acceptance**: a client subscribed before a known mainnet cancel receives
the event within 2s of the mempool sighting and can replay the last 24h of
events after reconnect.

### R-4 — Status-code discipline on `/contract/listing/info` (P2)

IDBots maps `code:40400` to "never listed / listing retired" and any 5xx to
"index unavailable" (fail-closed, no buy). Keep 40400 reserved for
never-listed-or-spent, and keep index-unavailability on 50000-class codes —
do not collapse the two, and never return 200 with an empty body.

**Acceptance**: contract test pins the three outcomes (active row → 200 +
DTO; unknown pin → 40400; index down → 50000) so client fail-closed logic
cannot regress silently.

### R-5 — Rate-limit budget for bot polling (P3)

Bots and MetaApps poll listing info more aggressively than browsers. Reserve
a documented per-IP (or per-globalMetaId) budget for the
`/api/mrc721/contract/*` read endpoints and return `429` with
`retry-after` rather than silent throttling, so clients can back off instead
of misreading a throttle as drift.

**Acceptance**: sustained 10 rps from one origin for 60s yields at most one
429 burst with `retry-after`, never a 50000.

## 4. Non-goals

- No changes to Protos 104/105/106 bytes, selectors, or the frozen mainnet
  constants — the IDBots SDK vendors the zero-compiler artifacts and asserts
  config hashes at startup; any drift bricks the rail by design.
- No server-side custody, matching, or escrow: the smart contract is the
  escrow; the indexer stays read-only over chain + mempool.

## 5. Priority summary

| ID | Ask | Priority |
|---|---|---|
| R-1 | Seller contract order history endpoint | P1 |
| R-2 | Public FT swap-leg checkpoint status | P1 |
| R-3 | Contract event stream (WS/SSE) | P2 |
| R-4 | listing/info status-code discipline | P2 |
| R-5 | Documented polling rate-limit budget | P3 |

Until R-1/R-2 land, IDBots ships with local-SQLite fallbacks (order history
from the local checkpoint table; refund requires a local checkpoint), so the
P1 asks unblock cross-device recovery and seller history, not launch.
