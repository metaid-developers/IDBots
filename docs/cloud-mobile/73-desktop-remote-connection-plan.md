# 73 — Mobile-to-Desktop Remote Connection Implementation Plan

- **Contract basis**: [`change-requests/CR-DESK-001-mobile-desktop-remote-nodes.md`](change-requests/CR-DESK-001-mobile-desktop-remote-nodes.md)
- **Frozen baseline**: [`01-interface-contracts.md`](01-interface-contracts.md) (1.0.0), [`02-ipc-allowlist-v1.md`](02-ipc-allowlist-v1.md) (1.0.0)
- **Status**: Approved direction (2026-12-01), ready for M1–M3 execution
- **Audience**: WS-A (Desktop & Gateway), WS-B (Control Plane & Relay), WS-C (Deploy / Static Bundle), WS-E (Mobile PWA & Native Shell), Acceptance

---

## 1. Architecture Overview

IDBots Desktop and IDBots Cloud Tenant share the same Electron main-process codebase and C2 Gateway engine (`src/main/gateway/`). Extending Mobile to connect to a user's personal Desktop therefore reuses the entire C2 protocol (`invoke`, `result`, `event`, allowlist, path confinement, signed file downloads, uploads, tool permission approvals) and introduces only two new layers:

1. **Multi-node account routing** in `cloud/control-plane/` (`users 1 : 0..1 tenants` + `users 1 : 0..N desktop_nodes`).
2. **Outbound reverse WSS tunnel (C5)** initiated by Desktop to the control-plane relay hub, feeding frames directly into an in-process `GatewayCore` without opening any local listening port.

```mermaid
flowchart LR
  Phone["Mobile App / PWA"] -->|"HTTPS + WSS (C3/C2)"| Edge["Caddy TLS"]
  Edge --> CP["Control Plane + RelayHub"]
  CP -->|"Docker C2 HTTP/WS"| Cloud["Cloud Tenant (t_...)"]
  CP -->|"Static /app/*"| Static["dist-mobile Bundle"]
  Desktop["Home Desktop (d_...)"] -->|"Outbound WSS (C5)"| Edge
  Desktop -->|"In-process"| GW["GatewayCore (no port)"]
```

### Key Non-Goals (Phase 1)

- **No cross-node data sync**: Desktop and Cloud maintain independent SQLite databases, MetaID identities, MetaBots, sessions, and workspaces.
- **No cloud-side offline cache of desktop history**: When a Desktop node is offline, Mobile displays a clean offline screen and lets the user switch to another online node.
- **No remote mnemonic extraction from Desktop**: Disabled by default to prevent SIM-swap compromise of local desktop wallets.

---

## 2. End-to-End Flows

### 2.1 Desktop Phone Binding (No Invite Code)

```mermaid
sequenceDiagram
  participant D as Desktop App
  participant CP as Control Plane
  participant SMS as SMS Provider

  D->>CP: POST /api/v1/desktop/bind/sms/send {phone}
  CP->>SMS: Send desktop_bind code
  CP-->>D: 200 {resendAfterSec: 60}
  D->>CP: POST /api/v1/desktop/bind/sms/verify {phone, code, deviceName...}
  CP-->>D: 200 {nodeId, deviceToken, gatewaySecret, user}
  Note over D: Persist credentials via Electron safeStorage
  D->>CP: POST /api/v1/desktop/tunnel-ticket (Bearer deviceToken)
  CP-->>D: 200 {relayUrl, ticket, expiresAt}
  D->>CP: WSS connect relayUrl?ticket=...
  D->>CP: C5 hello {nodeId, appVersion, contractVersion, capabilities}
  CP-->>D: C5 hello_ack {serverTime}
```

### 2.2 Mobile Sign-In & Node Selection

```mermaid
sequenceDiagram
  participant M as Mobile Client
  participant CP as Control Plane
  participant D as Desktop Tunnel

  M->>CP: POST /api/v1/auth/sms/verify {phone, code, mode: "desktop"}
  CP-->>M: 200 {user, tenant, nodes[]} + idb_session cookie
  Note over M: 1 cloud only -> enter cloud; multi-node -> Node Picker
  M->>CP: GET /app/?node=d_xxx
  CP-->>M: Static dist-mobile bundle (never via desktop)
  M->>CP: WSS /ws?node=d_xxx
  CP->>D: C5 ws_open {streamId, clientId}
  D-->>CP: C5 ws_frame {streamId, welcome(nodeType:"desktop")}
  CP-->>M: C2 welcome
  M->>CP: C2 invoke (cowork:session:start)
  CP->>D: C5 ws_frame {streamId, invoke}
  D-->>CP: C5 ws_frame {streamId, result / events}
  CP-->>M: C2 result / events
```

---

## 3. Milestone Breakdown & Branch Plan

Every milestone lands as one focused branch + worktree branched directly from `main`, verified locally and then merged to `main` via `--no-ff` per `AGENTS.md`.

### Milestone M0 — Contract CR & Design Spec (`docs/desktop-remote-cr`)
- Deliverable: `CR-DESK-001` + this plan (`73-desktop-remote-connection-plan.md`) + `docs/cloud-mobile/README.md` index update.
- Exit gate: Owner approval of C2/C3/C5 contract additions and security boundaries.

### Milestone M1 — Gateway Core Decoupling + Control-Plane Relay Hub (`feat/desktop-relay-core`)

#### WS-A (`src/main/gateway/`)
1. **Extract transport-agnostic `GatewayCore`** (`src/main/gateway/core.ts`):
   - Move C2 client state machine (`ClientSocketState`, `onSocketMessage`, `onInvoke`, token bucket, 32 in-flight cap, `store:set` merge queue, broadcast fan-out, readiness gate) out of `src/main/gateway/server.ts` into a pure `GatewayCore` class accepting a minimal `GatewayClientTransport` (`sendText`, `close`, `onText`, `onClose`).
   - Extract pure HTTP handlers for `/gateway/v1/files/:token`, `/gateway/v1/pages/:token/*`, and `/gateway/v1/upload` so both `node:http` (`server.ts`) and C5 tunnel streams (`DesktopTunnelClient`) share the exact same validation, Range streaming, MIME mapping, and 25 MB upload limit.
   - Support dynamic `GatewayPaths` resolver (`getPaths: () => GatewayPaths`) so Desktop can refresh allowed workspace roots (existing cowork sessions + user-configured folders) without restarting the gateway.
   - Keep `startGateway` (`server.ts`) 100% wire-compatible for Server Mode and dev mode (`tests/gatewayServer.test.mjs` and conformance kit stay green unchanged).

2. **Shared C5 tunnel frame codec** (`src/main/gateway/tunnelProtocol.ts` + mirrored or shared types in `cloud/control-plane/src/services/desktopTunnelProtocol.ts`):
   - Encode/decode JSON control/WS/HTTP frames and binary chunk framing (`[len:1][reqId][payload]`), frame size caps, and credit accounting.

#### WS-B (`cloud/control-plane/`)
1. **SQLite Migration** (`cloud/control-plane/src/db/migrations.ts`):
   - Idempotent migration adding `desktop_nodes` table and expanding `sms_codes.purpose` CHECK constraint to include `'desktop_bind'`.
2. **Desktop Auth & Node Routes** (`cloud/control-plane/src/routes/desktop.ts` & `routes/nodes.ts`):
   - `POST /api/v1/desktop/bind/sms/send` & `verify` (no invite code, reuses rate-limiter & SMS provider).
   - `POST /api/v1/desktop/tunnel-ticket` (short-lived single-use in-memory ticket store with 60 s TTL).
   - `POST /api/v1/desktop/unbind`, `PATCH /api/v1/nodes/:nodeId`, `DELETE /api/v1/nodes/:nodeId`.
3. **Update Auth Routes** (`cloud/control-plane/src/routes/auth.ts`):
   - Support `mode: 'desktop'` in `sms/send` and `sms/verify` (no invite code; returns `404 NO_DESKTOP_BOUND` when no desktop is bound).
   - Support desktop-only user upgrading to Cloud via `mode: 'cloud'` + valid invite code.
   - Fix `tenantShape(null)` to return `null` when user has no `tenants` row, and populate `nodes: NodeSummary[]` in `GET /api/v1/me` and `sms/verify`.
4. **Relay Hub & Unified Target Lookup** (`cloud/control-plane/src/services/desktopRelayHub.ts`, `targetLookup.ts`):
   - Attach `/api/v1/desktop/tunnel` WebSocket upgrade listener alongside `/ws` and `/asr`.
   - Multiplex up to 3 mobile sockets per desktop node, bridge C2 frames unchanged, handle 25 s ping / 60 s pong timeout, emit `4014 DESKTOP_OFFLINE` on disconnect, and handle tunnel replacement cleanly.
   - Bridge `GET /files/:token`, `GET /pages/:token/*`, and `POST /upload` over C5 HTTP streams with backpressure (`512 KiB` window, `64 KiB` chunks) and 25 MB upload enforcement at the proxy.
   - Decode unverified `t` claim from file/page tokens to route to either `tenants` (`t_...`) or `desktop_nodes` (`d_...`) after verifying `user_id` ownership.
5. **Control-Plane Static Mobile Bundle Hosting** (`cloud/control-plane/src/services/httpProxy.ts` + `config.ts`):
   - Add `MOBILE_APP_BUNDLE_DIR` config option in `cloud/control-plane` so `GET /app/*` serves `dist-mobile/` directly from the control plane for desktop nodes (and optionally as default), avoiding residential upload bottlenecks.

#### M1 Verification Gate
- Existing `tests/gatewayServer.test.mjs` and all `cloud/control-plane` tests pass with zero regression (`NO_COLOR=1 FORCE_COLOR=0`).
- New integration test suite: fake Desktop connecting over real local WSS tunnel -> real Mobile WebSocket client -> `welcome` (`nodeType: 'desktop'`), `invoke`/`result`, broadcast `event`, signed file download with `Range`, 25 MB upload rejection (`413`), 4th socket rejection (`4009`), desktop disconnect (`4014`), cross-user isolation (`4013`/`404`), desktop-only login without invite code, and Windows-safe temp-dir cleanup.

---

### Milestone M2 — Desktop Binding, Outbound Tunnel Agent & Settings UI (`feat/desktop-remote-agent`)

#### WS-A (`src/main/remote/` & `src/main/main.ts`)
1. **Credential & Config Store** (`src/main/remote/desktopRemoteStore.ts`):
   - Encrypt `deviceToken` and `gatewaySecret` using Electron `safeStorage.encryptString` (fail-closed if OS keychain unavailable with clear user message).
   - Persist non-secret metadata (`enabled`, `nodeId`, `deviceName`, `phoneMasked`, `controlPlaneOrigin`, `preventSleep`, `allowedDirs[]`) in local SQLite `kv` store.
2. **Dynamic Workspace Allowlist** (`src/main/remote/desktopPathPolicy.ts`):
   - Compute allowed `dataRoots` / `workspaceRoots` dynamically:
     - `app.getPath('userData')` (for uploads/attachments metadata, still blocking sensitive files via `dshSensitiveAccessGuard`).
     - Default cowork working directory (`getCoworkStore().getConfig().workingDirectory`).
     - Working directories of existing cowork sessions stored in `coworkStore`.
     - Explicit user-added directories from Desktop Remote Access settings.
   - Never allow sensitive paths (`.ssh`, `.aws`, `.gnupg`, OS keychains, browser cookie stores, etc.).
3. **Outbound Tunnel Agent** (`src/main/remote/desktopTunnelClient.ts`):
   - Requests ticket via `POST /api/v1/desktop/tunnel-ticket`, connects outbound `WSS`, sends `hello`, wires `ws_open`/`ws_frame`/`http_req` directly into in-process `GatewayCore`.
   - Reconnects with exponential backoff (1, 2, 4, 8, 16, 30 s + jitter) and immediately on `powerMonitor` `'resume'` / `'unlock-screen'` or network online events.
   - Clean `shutdown` frame on app quit (`before-quit`).
   - Optional `powerSaveBlocker` (`prevent-app-suspension`) while remote mobile streams or active cowork turns are running.
   - Disables remote `revealMnemonic` (`capabilities.revealMnemonic = false`).
4. **Desktop IPC & Tray / Settings UI** (`src/renderer/components/settings/`):
   - Settings -> **Remote Access (Mobile Connection)**:
     - Bind / unbind phone number (SMS flow, no invite code).
     - Enable / disable remote access toggle.
     - Editable device name (synced to control plane).
     - Live status badge (`Online · 1 phone connected` / `Connecting` / `Offline` / `Paused`).
     - Manage allowed directories list (add/remove folders beyond default workspace and existing sessions).
     - Toggle: "Prevent system sleep while mobile is connected or running tasks".
   - System tray / menu bar status indicator + one-click pause/disconnect.
   - Bilingual copy (English default + Chinese).

#### M2 Verification Gate
- Unit + integration tests for `DesktopTunnelClient` reconnect, `safeStorage` wrapper, dynamic path policy (including symlink escape & `.ssh` block tests), and remote mnemonic rejection.
- `pnpm run lint`, `pnpm run compile:electron`, `pnpm run build:skills`, and targeted node tests pass.

---

### Milestone M3 — Mobile Login Split, Multi-Node Switcher & Offline UX (`feat/mobile-node-switcher`)

#### WS-E (`src/mobile/` & `mobile-shell/`)
1. **Login Page (`src/mobile/login/`)**:
   - Add target selector tabs/segmented control on login: **Cloud Computer** vs **My Desktop**.
   - **My Desktop** mode: phone + SMS code only (no invite code input). If `NO_DESKTOP_BOUND` is returned, show clear guidance ("Open IDBots on your computer -> Settings -> Remote Access -> Bind this phone number") plus a quick action to switch to Cloud signup.
   - Update `sessionRecovery.ts` to inspect `nodes[]`:
     - Only 1 cloud tenant (no desktop): auto-enter `/app/` (zero regression for existing cloud users).
     - Multiple nodes (or desktop-only): route to the Node Picker (or auto-enter remembered last-used node if online, with immediate fallback to picker/offline screen if offline).
2. **Node Picker & In-App Switcher (`src/mobile/app/`)**:
   - Node Picker screen showing Cloud Computer + all bound Desktop nodes with live online/offline indicator, platform icon, device name, and last-seen time.
   - Top-bar / Settings switcher allowing instant switch between nodes without logging out.
   - **Strict cache isolation on switch**: disconnect current `GatewayClient`, namespace persisted client caches (drafts, last-opened session, UI state) by `nodeId`, and navigate/reload cleanly into `/app/?node=<nodeId>`.
3. **Gateway Client & Bridge Updates (`src/mobile/bridge/`)**:
   - Pass `?node=<nodeId>` on WebSocket `/ws` and upload `/upload` URLs.
   - Handle close code `4014` (`desktop-offline` state) distinctly from `4013` (`tenant-unavailable`).
   - Expose `welcome.nodeType` and `welcome.capabilities` to the mobile app layer.
4. **Desktop-Mode UI Adaptation & Offline Screen**:
   - When `nodeType === 'desktop'`: hide cloud-only UI (cloud subscription/bundle purchase, cloud hibernation status, cloud account deletion, remote mnemonic export), and show a subtle node badge (e.g., `MacBook Pro · Desktop`) so the user always knows which computer they are controlling.
   - Dedicated **Desktop Offline** screen with automatic status polling (`GET /api/v1/me` every 5 s while visible), manual refresh, troubleshooting checklist, and one-tap switch to another node.
   - Rename / unbind desktop nodes in Mobile Settings -> Devices.
5. **Deploy & Packaging Updates (WS-C `deploy/`)**:
   - Ensure the control-plane deployment packages or mounts the latest `dist-mobile/` static bundle (`MOBILE_APP_BUNDLE_DIR`) and Caddy proxies `/api/v1/desktop/tunnel` with WebSocket upgrade support and appropriate timeouts.

#### M3 Verification Gate
- Unit tests for `gatewayClient.ts` (`4014`, `?node=`), `loginApi.ts` (`mode: 'desktop'`, `nodes[]`), `sessionRecovery.ts`, and node-scoped cache isolation.
- End-to-end manual acceptance in real browser + Capacitor mobile shell against local/staging control plane + real Desktop Electron app.

---

## 4. Phase 2 Future Extensions (Enabled by This Architecture)

Because C5 uses ticket-based relay discovery (`relayUrl`) and `nodes[]` is `1 : N` from day one, these enhancements can be added later without breaking changes:

1. **Horizontal / Multi-Region Relay Scaling**: Extract `DesktopRelayHub` into standalone stateless regional Relay Edge services (HK, Mainland, Singapore, US). Control Plane returns the closest healthy `relayUrl` from `POST /api/v1/desktop/tunnel-ticket` and records the active relay address for routing.
2. **QR Code One-Tap Desktop Binding**: Already-signed-in Mobile scans a short-lived QR code displayed by Desktop to bind without sending an SMS.
3. **Desktop -> Mobile Push Notifications**: Desktop sends lightweight `push_notify` frames over C5 when a long-running task finishes or awaits tool approval; Control Plane forwards through existing APNs/FCM `pushDelivery.ts`.
4. **LAN Fast-Path**: When Mobile and Desktop are on the same Wi-Fi, negotiate direct local TLS connection while keeping C5 relay as automatic fallback.
5. **Self-Hosted Server Mode Nodes**: Extend `desktop_nodes` (or generalize to `remote_nodes`) with `kind: 'self_hosted'` for user-managed NAS / Mac mini / VPS deployments.

---

## 5. Acceptance Matrix

| ID | Scenario | Expected Result |
|---|---|---|
| DR-01 | New phone binds on Desktop without invite code | User created without cloud tenant; Desktop connects outbound WSS and reports `online: true`; no local port opened on Desktop. |
| DR-02 | Mobile signs in with "My Desktop" (no invite code) | Login succeeds; sees bound Desktop; enters `/app/?node=d_...`; static assets load from Control Plane, not Desktop. |
| DR-03 | Mobile sends cowork message to Desktop | Desktop executes turn in real time; both Mobile and Desktop UI stream output simultaneously; tool permission prompt resolves on first responder. |
| DR-04 | File upload & signed download on Desktop node | Mobile uploads attachment (<= 25 MB) into Desktop workspace uploads; Desktop signs file inside allowed roots; Mobile previews/downloads with `Range`; > 25 MB returns `413`; symlink/path outside allowed roots or `.ssh` returns `ARG_RESTRICTED` / `404`. |
| DR-05 | Multi-desktop + Cloud coexistence | Same phone binds Desktop A, Desktop B, and has Cloud Tenant; Mobile switches freely among all 3 with zero session/cache cross-contamination; `/files/:token` from Node A never resolves on Node B. |
| DR-06 | Desktop quits / sleeps / loses network | Relay closes mobile socket with `4014 DESKTOP_OFFLINE`; Mobile displays Desktop Offline screen; when Desktop reconnects, Mobile detects online status and reconnects cleanly. |
| DR-07 | Security gates | Remote `reveal-mnemonic` rejected on Desktop (`403`); revoking Desktop from Mobile or unbinding from Desktop immediately drops tunnel and invalidates `deviceToken`; User B cannot access User A's `d_...` node ID. |
| DR-08 | Existing Cloud-only user regression | Cloud-only user login, `/app/`, `/ws`, `/files/`, `/pages/`, `/upload`, invites, hibernation, and `tests/gatewayServer.test.mjs` behave identically to baseline. |
