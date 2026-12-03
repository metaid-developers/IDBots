# CR-WSE-007 — Chain backup run status channel

- **Status:** Proposed (2026-12-04). The channel shipped in PR #185 (`fix/chain-backup-background-resume`); owner approval is pending and covers the allowlist version bump below.
- **Date:** 2026-12-04
- **Contract:** `02-ipc-allowlist-v1.md` (C2 gateway invoke allowlist); allowlist version 1.3.0 → 1.3.1 after CR-WSE-006 (`1.3.0`)
- **Affected parties:** WS-A (gateway/allowlist), WS-E (mobile client), acceptance
- **Compatibility:** Backward-compatible addition. No existing channel, tier, or payload is removed or narrowed.

## Current text before this CR

CR-WSE-006 tiers the five `chainBackup:*` channels at `P1`: `chainBackup:getState`, `chainBackup:backup`, `chainBackup:restore`, and the `chainBackup:progress` / `chainBackup:restoreProgress` events. `02` carries no channel that reports the state of a backup in flight.

## Why a status channel is needed

PR #185 moves ownership of a backup run out of the renderer and into a main-process runner: `chainBackup:backup` returns an accept receipt immediately instead of awaiting the finished result. A mobile client that comes back mid-run (page closed, app suspended, run auto-resumed at boot) therefore has no way to learn whether a run is active, and nothing keeps it from offering a second start. The finished result still travels on `chainBackup:progress`, but a client that missed that frame cannot recover it.

## Proposed change

1. Add `chainBackup:status` at tier **P1**. It takes no arguments and returns `{ success, status }`, where `status` is a snapshot of the run owner: `running`, `source` (`manual` | `auto-resume` | `null`), `startedAt`, `lastProgress`, `lastResult`, `lastError`. It is read-only: it starts, cancels, and resumes nothing, and it exposes no mnemonic, private key, signing capability, or fund movement.
2. Bump `ALLOWLIST_VERSION` from `1.3.0` to `1.3.1` and regenerate `src/mobile/generated/ipc-contract.json`.
3. Leave the `chainBackup:backup` `timeoutMs: 900_000` override unchanged. The handler is fire-and-forget now, but the override is harmless and mobile clients still carry the matching `DEFAULT_CHANNEL_TIMEOUTS` entry.

## Security and acceptance

- `lastProgress` / `lastResult` carry bot names, MetaIDs, pin IDs, byte counts, and sat costs of the tenant's own backup — the same fields `chainBackup:progress` already fans out at `P1`. No secret material crosses the socket.
- A second start while a run is active is refused by the run owner (`reason: 'already-running'`); `chainBackup:status` is what lets a client show that state instead of a duplicate "Back up" action.
- `tests/gatewayServer.test.mjs` verifies `chainBackup:status` is permitted at `P1` and that the terminal `chainBackup:progress` snapshot reaches a WebSocket client.
- `tests/ipcContract.test.mjs` pins the channel at `P1` and the regenerated contract's `allowlistVersion`.
