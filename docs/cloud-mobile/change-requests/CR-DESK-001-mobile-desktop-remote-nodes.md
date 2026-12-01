# CR-DESK-001: Mobile-to-Desktop Remote Connection & Multi-Node Account Routing

- **Status**: Proposed (owner product decisions confirmed 2026-12-01; pending implementation)
- **Affected frozen contracts**:
  - `docs/cloud-mobile/01-interface-contracts.md` (C2 Gateway Protocol, C3 Control-Plane Public API, plus new section C5 Desktop Reverse Tunnel Protocol)
  - `docs/cloud-mobile/02-ipc-allowlist-v1.md` (no breaking changes; capability-gated behavior for desktop nodes)
- **Companion plan**: `docs/cloud-mobile/73-desktop-remote-connection-plan.md`
- **Author**: Architecture / WS-A / WS-B / WS-E
- **Date**: 2026-12-01
- **Compatibility**: Backward compatible with contract `1.0.0` (proposed minor bump to `1.2.0` once implemented)

---

## 1. Motivation & Owner Decisions

Today, the mobile client (`src/mobile/`, `mobile-shell/`) connects exclusively to a user's managed cloud tenant container (`users 1 : 1 tenants`). Users who run Desktop IDBots on their own macOS, Windows, or Linux computers also want to connect their Mobile app directly to their own Desktop IDBots (for access to local files, local models, local skills, and personal environments) while retaining the ability to connect to their cloud tenant when desired.

Because home and office computers sit behind NAT, CGNAT, and firewalls without public IP addresses, Desktop IDBots connects outward to the IDBots control plane / relay over a persistent TLS WebSocket tunnel.

### Signed Owner Product Decisions (2026-12-01)

1. **No invite code for desktop-only users**: Binding a phone number on Desktop and signing in on Mobile with "Connect to Desktop" does **not** require an invite code and does **not** provision a cloud tenant container. Invite codes and cloud capacity limits apply only when activating a managed cloud tenant.
2. **Multi-desktop (`1 : N`) from day one**: One phone account may bind zero, one, or multiple Desktop IDBots installations (e.g., home Mac + office PC, aligning with multi-machine OAC workflows) alongside an optional cloud tenant.
3. **Desktop filesystem confinement**: Remote mobile requests against a Desktop node continue to pass through `allowlist.ts`, `restrictions.ts`, and `dshSensitiveAccessGuard` (blocking sensitive paths such as `~/.ssh`, credentials, and system keystores). Allowed `R-cwd` / `R-path` roots default to the Desktop default workspace plus directories of existing cowork sessions, and users may explicitly add or remove allowed directories in Desktop settings.
4. **Strict node isolation & offline semantics**: Desktop nodes and Cloud tenants remain independent runtimes with separate SQLite databases, MetaID identities, sessions, and workspaces (binding links login ownership, not state sync). When a Desktop node is offline, Mobile displays a clear offline state ("Desktop is offline, waiting for computer to come online") with no cloud-side caching of desktop chat history in Phase 1.

---

## 2. Account & Node Data Model (Control Plane)

Generalize the control-plane target model from `users (1) -> tenants (1)` to `users (1) -> nodes (0..N)`:

- `tenants` remains `0..1` per user (`id` prefix `t_`). Existing rows and columns are untouched.
- Add `desktop_nodes` (`0..N` per user, `id` prefix `d_`):

```sql
CREATE TABLE desktop_nodes (
  id                  TEXT PRIMARY KEY,          -- 'd_' + 20 base32 chars
  user_id             TEXT NOT NULL REFERENCES users(id),
  device_name         TEXT NOT NULL,             -- default OS hostname, editable
  platform            TEXT NOT NULL              -- 'darwin' | 'win32' | 'linux'
                      CHECK (platform IN ('darwin', 'win32', 'linux')),
  device_token_hash   TEXT NOT NULL UNIQUE,      -- SHA-256 hex of 32-byte base64url token
  gateway_secret_enc  TEXT NOT NULL,             -- encrypted with control-plane masterKey
  status              TEXT NOT NULL DEFAULT 'active'
                      CHECK (status IN ('active', 'revoked')),
  app_version         TEXT,
  contract_version    TEXT,
  capabilities_json   TEXT,                      -- JSON snapshot reported at tunnel hello
  created_at          INTEGER NOT NULL,
  last_seen_at        INTEGER,
  revoked_at          INTEGER
);
CREATE INDEX idx_desktop_nodes_user_id ON desktop_nodes(user_id);
```

- **Live online state** is ephemeral in the relay hub (never persisted as an authoritative boolean in SQLite), eliminating stale "ghost online" states after control-plane restarts.
- **SMS purpose migration**: Expand `sms_codes.purpose` CHECK constraint via an idempotent SQLite table migration to allow `'login' | 'reverify' | 'desktop_bind'` without dropping or rewriting existing rows.

---

## 3. Additive Changes to C2 (Gateway Protocol)

All additions are backward-compatible with C2 `1.0.0` clients and servers.

### 3.1 `Welcome` Frame Additions

```ts
type Welcome = {
  v: 1;
  type: 'welcome';
  contractVersion: string;          // '1.2.0' when desktop node support is present
  appVersion: string;
  tenantId: string;                 // 't_...' for cloud, 'd_...' for desktop
  serverTime: number;
  ready: boolean;
  phase: string;
  // Additive optional fields (CR-DESK-001):
  nodeType?: 'cloud' | 'desktop';   // defaults to 'cloud' when omitted
  capabilities?: {
    revealMnemonic?: boolean;       // false on desktop nodes by default
    cloudBilling?: boolean;         // false on desktop nodes
    mobilePages?: boolean;          // true when /pages/* hosting is supported
    pushNotify?: boolean;           // true when node emits push signals
  };
};
```

### 3.2 New Close Code

| Code | Meaning | Emitter | Client Behavior |
|------|---------|---------|-----------------|
| `4014` | `DESKTOP_OFFLINE` — target desktop node is not connected to the relay (or disconnected mid-session) | Control plane / Relay | Show the dedicated "Desktop Offline" screen with online-status polling and node switcher; do not misreport as cloud outage (`4013`). |

### 3.3 Sensitive Route Policy on Desktop Nodes

- `POST /gateway/v1/sensitive/reveal-mnemonic` MUST be rejected with `403 MNEMONIC_REMOTE_DISABLED` on Desktop nodes by default. Users view Desktop mnemonics directly in the local Desktop UI; this prevents SIM-swap attacks from extracting local desktop wallet keys over the relay.

---

## 4. Additive Changes to C3 (Control-Plane Public API)

### 4.1 Desktop Binding & Lifecycle Endpoints

Desktop clients are native processes, not browser origins. These routes opt out of browser CSRF `Origin` checks (`skipOriginCheck: true`) and never set or accept `idb_session` cookies.

| Method and path | Auth | Request | Success | Errors |
|---|---|---|---|---|
| `POST /api/v1/desktop/bind/sms/send` | none | `{ phone }` | `200 { resendAfterSec: 60 }` | `400 INVALID_PHONE`, `429 RATE_LIMITED`, `502 SMS_SEND_FAILED` |
| `POST /api/v1/desktop/bind/sms/verify` | none | `{ phone, code, deviceName, platform, appVersion, contractVersion }` | `200 { nodeId, deviceToken, gatewaySecret, user }` | `400 CODE_INVALID`, `400 CODE_EXPIRED`, `400 INVALID_ARGS`, `403 USER_DISABLED`, `429 TOO_MANY_ATTEMPTS` |
| `POST /api/v1/desktop/tunnel-ticket` | `Bearer <deviceToken>` | `{ appVersion?, contractVersion?, deviceName? }` | `200 { relayUrl, ticket, expiresAt }` | `401 UNAUTHORIZED`, `403 NODE_REVOKED`, `403 USER_DISABLED` |
| `POST /api/v1/desktop/unbind` | `Bearer <deviceToken>` | `{}` | `204` | `401 UNAUTHORIZED` |

Rules:
- `desktop/bind/sms/verify` never requires an invite code. If `phone` does not yet exist in `users`, the control plane creates an active user row (with no `tenants` row). If `phone` already exists, it links the new `desktop_nodes` row to that existing `users.id`.
- `deviceToken` is 32 random bytes (`base64url`), returned once at bind time, stored only as `sha256Hex` in `desktop_nodes.device_token_hash`, and stored on Desktop using OS-backed `safeStorage`.
- `gatewaySecret` is 32 random bytes (`base64url`), stored encrypted in `desktop_nodes.gateway_secret_enc`, used identically to C1/C2 for HMAC signing of `/files/{token}` and `/pages/{token}`.
- `tunnel-ticket` mints a short-lived (60 s), single-use, node-bound opaque ticket plus `relayUrl` (Phase 1: `wss://<publicOrigin>/api/v1/desktop/tunnel`; Phase 2: regional edge relay URL without changing the desktop protocol).

### 4.2 Mobile Auth & Node Discovery Extensions

1. **`POST /api/v1/auth/sms/send`**
   - Optional additive field `mode?: 'cloud' | 'desktop'` (defaults to `'cloud'`).
   - When `mode === 'desktop'`, invite precheck and daily cloud signup cap checks are skipped. If the phone has no active account or no active bound desktop node, the server may still either allow verification to return `NO_DESKTOP_BOUND` or short-circuit early per anti-enumeration policy (recommended: allow SMS send with standard rate limits and return `404 NO_DESKTOP_BOUND` on verify, avoiding phone-existence probing before SMS verification).

2. **`POST /api/v1/auth/sms/verify`**
   - Optional additive field `mode?: 'cloud' | 'desktop'` (defaults to `'cloud'`).
   - When `mode === 'desktop'`:
     - No `inviteCode` is required and no cloud tenant is provisioned.
     - If the phone belongs to an active user with at least one active `desktop_nodes` row, issues the `idb_session` cookie and returns `200 { user, tenant, nodes }`.
     - If the phone has no bound desktop nodes (whether the user row exists or not), returns `404 { error: { code: "NO_DESKTOP_BOUND", message: "..." } }` without issuing a session cookie.
   - When `mode === 'cloud'` (or omitted):
     - Exact existing behavior for new users (invite required, daily cap enforced, tenant provisioned).
     - **Desktop-to-Cloud upgrade path**: If the phone already has a `users` row created via Desktop binding (`tenants` row is absent), `mode === 'cloud'` requires a valid `inviteCode` and provisions the cloud tenant on that existing `users.id` without duplicating the user.

3. **`GET /api/v1/me`**
   - Keeps `user` and `tenant` for backward compatibility (`tenant` is `null` when the user has not activated a cloud tenant).
   - Adds `nodes: NodeSummary[]`:

```ts
type NodeSummary = {
  id: string;                     // 't_...' or 'd_...'
  kind: 'cloud' | 'desktop';
  name: string;                   // 'Cloud Computer' or desktop device_name
  online: boolean;                // cloud: ready|degraded; desktop: live tunnel connected
  status: string;                 // cloud: Tenant.status; desktop: 'online' | 'offline'
  platform?: 'darwin' | 'win32' | 'linux';
  appVersion: string | null;
  contractVersion: string | null;
  lastSeenAt: number | null;
};
```

4. **Mobile Node Management (Cookie + Origin)**
   - `PATCH /api/v1/nodes/:nodeId`: `{ deviceName }` -> `200 { node }` (rename a bound desktop owned by the authenticated user).
   - `DELETE /api/v1/nodes/:nodeId`: `204` -> revokes a desktop node owned by the user and immediately terminates its active relay tunnel and any mobile streams attached to it.

### 4.3 Multi-Node Proxy Routing (`wsProxy` & `httpProxy`)

All proxy routes continue to enforce ownership strictly against `session.user.id`: a client-supplied `node` parameter is only a selector among nodes owned by the authenticated session user.

| Route | Routing Rule | Offline / Missing Behavior |
|---|---|---|
| `GET /ws?node=<nodeId>` | If `node` omitted or `t_...`: route to user's cloud tenant (existing behavior). If `d_...`: verify `desktop_nodes.user_id === session.user.id && status === 'active'`, then bridge to live tunnel in `DesktopRelayHub`. | Unknown/unowned node or inactive cloud: `4013`. Owned desktop not connected: `4014 DESKTOP_OFFLINE`. |
| `POST /upload?node=<nodeId>&name=...` | Same node ownership check. Cloud streams to container HTTP; Desktop streams over C5 tunnel HTTP frames (enforcing the same 25 MB cap at the proxy). | Desktop offline: `503 NODE_OFFLINE`. |
| `GET /files/:token` | Decode unverified base64url payload `t` field to determine target node ID (`t_...` vs `d_...`), verify `node.user_id === session.user.id`, and forward to that node (which performs full HMAC-SHA256 verification against its own `gatewaySecret`). | Invalid token format, unowned node, or node-side rejection: `404`. Desktop offline: `503 NODE_OFFLINE`. |
| `GET /pages/:token/*` | Same `t`-based self-routing and ownership verification as `/files/:token`. | Same as `/files/:token`. |
| `GET /app/*` | If `node` query param is `d_...` (or user has no cloud tenant), serve the pre-built static `dist-mobile` bundle hosted directly by the control plane / edge CDN. Never proxy `/app/*` over a user's residential upload link. Cloud-only requests may continue serving from the tenant container or migrate to control-plane static hosting. | Missing cookie: `302 /login`. |

---

## 5. New Section C5 — Desktop Reverse Tunnel Protocol

Transport: single outbound `WSS` connection from Desktop to `relayUrl?ticket=<ticket>`.

- Authentication: single-use `ticket` validated during HTTP upgrade; rejected upgrades receive HTTP `401` / `403`.
- Keepalive: Relay sends WebSocket `ping` every 25 s; if no `pong` arrives within 60 s, Relay terminates the socket, closes all active mobile streams with `4014 DESKTOP_OFFLINE`, and marks the node offline.
- Reconnect replacement: If the same `nodeId` opens a new authenticated tunnel while an old socket is still half-open (e.g., laptop woke from sleep), Relay atomically swaps to the new tunnel and closes the stale socket (`4000 replaced`).
- Limits (enforced at Relay):
  - Max concurrent mobile C2 streams per desktop node: `3` (matching C2 `MAX_CLIENT_SOCKETS`; 4th mobile socket receives `4009`).
  - Max concurrent HTTP proxy streams per desktop node: `16`.
  - Max single JSON control/C2 frame: `8 MiB` outbound (Desktop -> Relay), `1 MiB` inbound C2 payload (Mobile -> Relay -> Desktop).
  - HTTP chunk size: `64 KiB` binary frames with per-stream credit window (`maxInFlightBytes = 512 KiB`) for backpressure.

### 5.1 Frame Framing

Two WebSocket frame kinds run over the tunnel:

1. **Text frames (UTF-8 JSON)** — control, C2 stream lifecycle, C2 payloads, and HTTP headers/flow-control:

```ts
// Desktop → Relay, first frame immediately after socket open.
type TunnelHello = {
  v: 1;
  op: 'hello';
  nodeId: string;
  appVersion: string;
  contractVersion: string;
  platform: 'darwin' | 'win32' | 'linux';
  capabilities: {
    revealMnemonic: boolean;
    cloudBilling: boolean;
    mobilePages: boolean;
    pushNotify: boolean;
  };
};

// Relay → Desktop acknowledgment.
type TunnelHelloAck = {
  v: 1;
  op: 'hello_ack';
  serverTime: number;
};

// Graceful shutdown notice (Desktop → Relay).
type TunnelShutdown = { v: 1; op: 'shutdown'; reason: string };

// C2 WebSocket stream multiplexing (Mobile <-> Relay <-> Desktop).
type WsOpen  = { v: 1; op: 'ws_open';  streamId: string; clientId: string };
type WsFrame = { v: 1; op: 'ws_frame'; streamId: string; payload: string }; // verbatim C2 JSON text
type WsClose = { v: 1; op: 'ws_close'; streamId: string; code: number; reason?: string };

// HTTP proxy stream control (files, pages, uploads).
type HttpReq = {
  v: 1;
  op: 'http_req';
  reqId: string;
  method: 'GET' | 'POST';
  path: string;                 // '/gateway/v1/files/...' | '/gateway/v1/pages/...' | '/gateway/v1/upload?...'
  headers: Record<string, string>;
  hasBody: boolean;
};

type HttpResHead = {
  v: 1;
  op: 'http_res_head';
  reqId: string;
  status: number;
  headers: Record<string, string>;
  hasBody: boolean;
};

// Flow-control credit grant (receiver grants +bytes to sender for reqId).
type HttpCredit = { v: 1; op: 'http_credit'; reqId: string; bytes: number };
type HttpEnd    = { v: 1; op: 'http_end';    reqId: string };
type HttpAbort  = { v: 1; op: 'http_abort';  reqId: string; reason?: string };
```

2. **Binary frames** — raw body chunks for HTTP download/upload (zero base64 overhead):

```text
+----------------------------------+------------------+------------------+
| reqId length (1 byte, uint8)     | reqId (UTF-8)    | payload bytes    |
+----------------------------------+------------------+------------------+
```

- Relay -> Desktop binary frame carries upload request body chunks.
- Desktop -> Relay binary frame carries file/page download response body chunks.
- Sender must not exceed the receiver's remaining byte credit (initial credit `512 KiB` per `reqId`); receiver sends `http_credit` as bytes drain to the downstream socket.

---

## 6. Security & Compatibility Checklist

1. **Zero local listening port on Desktop**: Desktop remote mode feeds `ws_open`/`ws_frame` and `http_req` directly into an in-process `GatewayCore` dispatcher. No TCP socket is bound on `127.0.0.1` or `0.0.0.0`, eliminating local CSRF/DNS-rebinding exposure, port conflicts, and OS firewall popups.
2. **Credential hygiene**: `deviceToken` and `gatewaySecret` are encrypted at rest via Electron `safeStorage` on Desktop and never logged on Desktop or Control Plane.
3. **Path confinement on Desktop**: `GatewayPaths` supports dynamic allowed roots (`defaultWorkspace` + existing cowork session `cwd`s + user-configured allowlist folders) resolved via `realpathSync`, with `dshSensitiveAccessGuard` always enforced so symlinks and sensitive dotfiles cannot escape.
4. **No remote mnemonic export**: Desktop nodes set `capabilities.revealMnemonic = false` and reject `/sensitive/reveal-mnemonic`.
5. **Zero regression for existing cloud users**:
   - Existing C2 `1.0.0` clients omitting `node` and `mode` continue to work identically.
   - `tenants` rows, `/api/v1/tenant/*`, invite trial grants, and hibernation behavior are unchanged.
   - Packaged Desktop builds with remote access disabled run zero tunnel code and make zero network requests to the control plane.
