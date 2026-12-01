# CR-WSE-006 — Mobile on-chain backup and restore

- **Status:** Approved
- **Date:** 2026-11-26
- **Contract:** `chainBackup:*` invoke and event channel tiers in `02-ipc-allowlist-v1.md`; target allowlist version `1.3.0` after CR-WSE-003 (`1.2.0`)
- **Affected parties:** WS-A, WS-E, security review, acceptance
- **Compatibility:** Backward-compatible expansion. Desktop behavior and `H`-tier mnemonic reveal channels (`userIdentity:revealMnemonic`, `idbots:getMetaBotMnemonic`) remain unchanged.

## Current text before this CR

- `chainBackup:getState` is `P2`.
- `chainBackup:backup` is `P2` (`timeoutMs: 900_000`).
- `chainBackup:restore` is `N`.
- `chainBackup:progress` (event) is `P2`.
- `chainBackup:restoreProgress` (event) is `N`.

Cloud tenants run at gateway tier `P1`, which prevents mobile users from triggering incremental encrypted on-chain backups or restoring existing on-chain backups into their tenant database from the mobile User Profile screen.

## Approved change

1. Promote `chainBackup:getState`, `chainBackup:backup` (`timeoutMs: 900_000`), and `chainBackup:restore` (`timeoutMs: 900_000`) to tier `P1`.
2. Promote `chainBackup:progress` and `chainBackup:restoreProgress` events to tier `P1`.
3. Bump `ALLOWLIST_VERSION` from `1.2.0` to `1.3.0` and regenerate `src/mobile/generated/ipc-contract.json`.
4. Keep `userIdentity:revealMnemonic` and `idbots:getMetaBotMnemonic` strictly at tier `H` (never over WebSocket; mobile mnemonic backup uses the C3 SMS re-verification + `/api/v1/sensitive/reveal-mnemonic` flow).

## Reason

Mobile users manage their identity and MetaBots on cloud tenants and need the same incremental encrypted on-chain backup and restore capabilities available on desktop, together with offline mnemonic backup so backups remain recoverable across devices.

## Security and acceptance

- `chainBackup:restore` pulls encrypted backups belonging to the tenant's own existing identity and merges missing records without exposing mnemonics over WebSocket.
- Both `chainBackup:backup` and `chainBackup:restore` retain the `900_000` ms timeout override matching `DEFAULT_CHANNEL_TIMEOUTS` in the mobile gateway client.
- `tests/ipcContract.test.mjs` and `tests/gatewayServer.test.mjs` verify all five `chainBackup:*` channels/events are permitted at tier `P1` while `userIdentity:revealMnemonic` and `idbots:getMetaBotMnemonic` stay blocked over WebSocket.
