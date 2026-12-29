# CR-WSE-008 — Mobile asset-bridge card confirmation (GAP-1)

- **Status:** Approved for implementation (owner direction 2026-12-29 21:56 「全排」 for the three mobile defect fixes; conservative option implemented, expansion option parked)
- **Date:** 2026-12-29
- **Contract:** `assetBridge:*` invoke/event channel tiers; target allowlist version 1.5.0 after CR-WSA-007 (1.4.0)
- **Affected parties:** WS-A (gateway allowlist), WS-E (mobile client), security review
- **Compatibility:** Backward-compatible expansion. Desktop behavior is unchanged (desktop IPC never passes the gateway tier gate). No new signing or payment path is introduced; the mobile surface can only settle or drop an existing bridge quote.

## Current text before this CR

The whole `assetBridge:` invoke family and the `assetBridge:jobUpdated` event were denied at tier **N** ("Desktop owner-confirmed Octopus bridge card surface; out of mobile v1 scope"). The mobile IPC contract (`src/mobile/generated/ipc-contract.json`) nevertheless already carries the six preload methods (they entered the contract when the Octopus bridge feature landed, `49760de77`), so a current mobile build renders the full confirm/cancel/refresh card UI, but every tap answers `CHANNEL_NOT_ALLOWED` from the gateway and the `jobUpdated` event is dropped at the socket writer. Older mobile builds predate the card bundle entirely and render the `snapshot-missing-api` fallback ("请在桌面端 IDBots 中确认与查看"). Reported as GAP-1 in the 2026-12-25 Lyra mobile defect evidence pack.

## Approved change (conservative option)

Reclassify exactly the channels the confirmation card needs, keeping every other assetBridge channel denied:

| Channel | Before | After | Note |
|---------|--------|-------|------|
| `assetBridge:get` | N | **P1** | Read one bridge job view for the chat card snapshot. |
| `assetBridge:confirm` | N | **P1** | Owner tap confirms an existing quote-state job. |
| `assetBridge:cancel` | N | **P1** | Cancel an unconfirmed quote; prevents funds movement. |
| `assetBridge:refreshQuote` | N | **P1** | Re-price the same job after expiry or fee drift; no funds move. |
| `assetBridge:setFocusedSession` | N | **N (explicit)** | Desktop renderer focus tracking for toasts; meaningless on mobile. Explicit entry so generator coverage stays exact. |
| `assetBridge:jobUpdated` (event) | N | **P1** | Live card updates (quote → signing → bridging → completed). |

The `assetBridge:` deny-prefix entry is removed from `INVOKE_ALLOWLIST_PREFIXES`; the four P1 entries and the explicit N entry are exact rows, so any future `assetBridge:*` channel still falls through to the default deny until this document gives it a tier.

## Tier decision basis (记录)

1. **Surface-family precedent.** The bridge confirm card is the same interaction shape as the WS-1 FT trade flow: a prompt event plus a single-tap confirmation response on an already-priced order (`ftTrade:mandatePrompt` P1, `ftTrade:mandateRespond` P1). It is NOT the shape of `goodsTrade:buyWithMe` / `goodsTrade:buyWithContract` (both N), which are desktop-local purchase modals that *initiate a new purchase commitment from a listing* in the click itself.
2. **No new commitment can be opened from the phone.** There is no IPC channel that creates a bridge quote. Quotes are created only by the desktop-side bot tool `asset_bridge_quote` (owner-confirmed at the tool layer), and the main-process state machine refuses `confirm` unless the job is in `quote` state. A fee drift between quote and confirm returns the job to `quote` with `fundsMoved: false`. The phone therefore extends the "confirm an existing quote" operation surface only — the NEVER signs/pays boundary of the quote tool is untouched (signing stays desktop-side inside the service).
3. **Kill-switch and disable semantics are preserved.** `quote`/`refreshQuote`/`confirm` remain gated by the feature kill-switch (`disabledResult`); read-only lookups and `cancel` are intentionally not gated so an owner-confirmed transfer keeps being followed to arrival.
4. **Auth face unchanged.** The mobile client already authenticates to the tenant gateway with the owner's own secret/token; the confirm tap is the owner's own action on their own bridge job. `assetBridge:*` channels are personal (not cross-user), so the CR-WSA-007 App Store profile does not and should not narrow them.
5. **H tier considered and rejected.** H ("C2 HTTP route after SMS re-verification") exists for secret reveals (`idbots:getMetaBotMnemonic`, `userIdentity:revealMnemonic`). The bridge confirm reveals no secret material; a funds-adjacent confirm-response channel at P1 is the established pattern (point 1).

## Parked expansion option (NOT implemented — owner decision pending)

**Mobile bridge quote creation** (a `assetBridge:createQuote` facade over the phone) would let the phone open a new bridge commitment directly. It expands the signing/payment authorization surface (new spend initiation path, new amount-entry UI on a small screen, no desktop owner confirmation step before pricing) and has no gateway channel today by design. If the owner wants it, it should come back as a new CR with: owner re-verification face for the first N quotes, a per-job amount cap, and a desktop-visible pending-quote review surface. Recommendation: keep parked; the confirm-only surface already covers the Lyra use case (card arrives in chat → confirm from the phone).

## Migration and acceptance

- No data migration; the store keeps desktop-authored jobs. `dist-mobile` and the mobile app pick the new contract up on their next build.
- Desktop renderer and the bot tool flow are byte-for-byte unchanged (desktop IPC does not traverse the gateway tier gate).
- Tests: `tests/gatewayBridgeCardConfirm.test.mjs` pins the six tier decisions (exact-row lookup, P1-tenant allowed, explicit N for `setFocusedSession`, event tier, desktop lookup parity) and is wired into `test:gateway-allowlist`. Existing `gatewayCore` / `ipcContract` suites keep passing with the bumped `ALLOWLIST_VERSION` (1.5.0).
