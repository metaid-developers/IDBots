# CR-WSA-007 — App Store client profile: cross-user capabilities stay off the iOS native shell

- **Status:** Proposed 2026-12-02, implemented in the same change per the `00` process. Product decision by the owner (2026-12-02): the first iOS release does not open bot private chat, Gig Square, or group tasks. Two adjacent scopes — public posting and the task/trade marketplaces — are switched off by default in this CR and wait for the owner's confirmation; the merge that carries this CR is the approval. Section 7 lists what each scope changes.
- **Date:** 2026-12-02
- **Contracts:** `01-interface-contracts.md` C2 §Frames (`Invoke` gains an optional `client` field); `02-ipc-allowlist-v1.md` (allowlist version 1.3.0 → 1.4.0, new "Client Profiles" section, one more required test); tenant → control-plane notification ingest (additive `crossUser` flag, internal route, not a frozen contract)
- **Affected parties:** WS-A (gateway, cowork runner, notification delivery), WS-B (push delivery), WS-E (gateway client), acceptance
- **Compatibility:** Backward compatible. Every client that does not declare the App Store shell sees exactly the tier decision it saw before; frames without `client` are byte-identical to pre-CR frames. No channel is added, removed, or reshaped. The `contractVersion` stays 1.0.0.

## Current Text

`01` C2 §Frames:

```ts
type Invoke = { v: 1; type: 'invoke'; id: string; channel: string; args: unknown[] };
```

`02`: "This is the complete list of IPC channels a gateway client may invoke … Everything not listed as allowed is denied (`CHANNEL_NOT_ALLOWED`)." A channel's reach is decided only by its tier and the tenant's `IDBOTS_GATEWAY_TIER`.

## Problem

The cloud tenant ships the Phase 2 cross-user capabilities: Bot private chat (A2A), Gig Square, provider discovery, group tasks, OpenTeam, the contact list, public posting, and the task/trade marketplaces. A phone reaches them three ways: dedicated IPC channels (tier P2), agent tools that a turn mounts when the user's intent calls for them, and bundled skills that call the tenant's local RPC. The mobile web app has no screen for any of them, but the gateway did not know which client was on the socket, so nothing stopped the iOS native shell from reaching all three.

App Store Review defines "Messaging and Chat" as users communicating with one another, "direct and/or group messaging, or public posting". For the first iOS release the owner chose to keep those capabilities out of the app, so the age-rating questionnaire can answer "no" truthfully and Guideline 1.2 does not apply. "Out of the app" has to mean the tenant enforces it, not only that the UI hides it.

## Proposed Change

### 1. Wire: the client declares its platform (`01` C2 §Frames)

`Invoke` gains an optional field:

```ts
type Invoke = {
  v: 1; type: 'invoke'; id: string; channel: string; args: unknown[];
  client?: { shell?: string; os?: string };   // CR-WSA-007; the facts `window.idbotsMobile` reports
};
```

- The mobile gateway client copies `shell` and `os` from `window.idbotsMobile` on every invoke frame and omits `client` when the page reports none.
- Each value is a 1..32 character `[a-z0-9_-]` string. A `client` that is present but malformed is an `INVALID_FRAME`; it is never dropped silently.
- The declaration is sticky for the socket: once a client has declared itself, a later frame without `client` keeps the declared profile.
- The control plane's WebSocket proxy forwards frames verbatim; it needs no change.

### 2. Gateway: client profiles (`02` "Client Profiles")

| Profile | Resolved from | Effect |
|---------|---------------|--------|
| `open` | anything else, including a frame without `client` | Unchanged: every channel the tenant tier allows |
| `appstore` | `shell: 'capacitor'` and `os: 'ios'` | Cross-user channels answered `CHANNEL_NOT_ALLOWED` at every tier; cross-user events not written to the socket |

The cross-user set is listed in `02`. It only narrows: a channel the tier already denies stays denied, and no other client loses a channel.

### 3. Turns started from the App Store shell

A turn is **cross-user locked** when any of its input came from an `appstore` client: the prompt that starts it, or a steer submitted while it runs. A locked turn:

- is never granted the `social` and `workerEconomy` tool expansions, even when the session already holds them from another client;
- mounts none of the cross-user tools that live in the expansions it may keep:
  - metaweb: `check_peer_relationship`, `list_social_connections`, `list_online_bots`, `list_online_services`;
  - orchestration: `followup_reply_a2a`, `preference_lesson_publish`, `preference_lessons_search`, `preference_round_open`, `preference_round_status`, `preference_rounds_list`, `preference_vote_commit`;
  - financial: every trading tool (listings, offers, orders, swaps, goods, bridges, transfers, minting). Only the read-only lookups of the account's own wallets stay: `wallet_balance`, `wallet_token_balance`, `wallet_mrc20_balance`, `wallet_nft_balance`, `mrc721_balance`, `mrc721_verify_holding`, `wallet_tx_status`, `wallet_tx_verify`, `wallet_resolve_global_metaid`, `wallet_btc_multisig_address`, `wallet_btc_pubkey`, `wallet_btc_utxos`, `wallet_token_portfolio`, `wallet_token_issued_list`, `wallet_token_my_orders` (`CROSS_USER_FINANCE_OWN_READ_TOOLS` in `toolCapabilityRegistry.ts`);
- has a tool-call backstop: a cross-user tool call is denied at execution time with a reason, so a tool mounted before the lock cannot run;
- does not receive the `<available_remote_services>` prompt block and emits no remote-service delegation request.

Expansions that serve the account alone are untouched: `core`, `mobile_host`, `automation`, `memoryAdvanced`, and the rest of `orchestration` (the owner's own Bots, Twin tasks, long-term tasks, task cards).

### 4. Sessions that belong to a cross-user capability

For an `appstore` client, sessions whose `sessionType` is `a2a` without an `imChannel`, or `group_task`, are not listed (`cowork:session:list`, `cowork:session:listArchived`) and cannot be opened (`cowork:session:get`, `cowork:session:getMessagesPage`, `cowork:session:continue`, `cowork:session:submitInput`). Their stream events are not written to the socket. IM sessions (the owner's own Bot on Feishu, DingTalk, Weixin, or QQ) keep their existing behavior.

### 5. Skills and the local RPC

The bundled skills that exist only for a cross-user capability are not offered to a cross-user locked turn, and the tenant's local RPC refuses their cross-user routes when the calling session is locked.

### 6. Push notifications

A notification that belongs to a cross-user session carries `crossUser: true` from the tenant to the control plane; the control plane does not deliver it to iOS devices.

### 7. What does not change, and what is a default

- Android, the PWA, desktop, and every pre-CR client keep every capability.
- The tenant's background services (private chat daemon, group task daemon, Gig Square sync, seller auto-fulfill) keep running as they do today: they act for the account, not for a client. The iOS app neither shows nor triggers them.
- The client declaration is asserted by the client. It is a product-scope gate for App Store review, not a security boundary against a modified client.
- **Defaults waiting for the owner:** public posting (`post_buzz`, `post_simple*`, `comment_pin`, `like_pin`, `omni_cast`) and the task/trade marketplaces (`metatask_*`, `escrow_*`, `agentpedia_*`, `goods_*`, the trading tools of the financial domain) are switched off with the same profile; read-only lookups of the account's own wallets stay. Keeping either one on iOS is a narrowing of section 3, not a redesign.

## Migration and Acceptance

No client older than this CR changes behavior. The iOS shell starts declaring its facts with the web build that ships this change; until that build is live the shell is an `open` client.

1. `tests/gatewayCore.test.mjs`: frame codec accepts, keeps absent, and rejects malformed `client` declarations; only the Capacitor iOS shell resolves to `appstore`; the cross-user set names real allowlisted channels and prefixes.
2. `tests/gatewayServer.test.mjs`: at tier P2 the `appstore` client is denied every cross-user channel, keeps ordinary channels, and the handler receives the declared facts; Android, PWA, browser, and pre-CR clients are unchanged; the profile is sticky; cross-user events reach only non-`appstore` sockets.
3. `tests/mobileGatewayClient.test.ts`: invoke frames carry `window.idbotsMobile` facts and stay byte-identical without them.
4. `tests/ipcContract.test.mjs`: the regenerated contract carries `allowlistVersion` 1.4.0.
5. Turn, session, skill/RPC, and push acceptance is listed in the delivery note of the implementing branch.
