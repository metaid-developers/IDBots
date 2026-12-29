# CR-GAP2-001: Mobile Mnemonic Backup Entry (GAP-2 / P3) — Findings & Conservative Resolution

- **Status**: Implemented (conservative case); aggressive option PARKED for owner decision
- **Date**: 2026-12-30
- **Author**: Builder阿码 (bot#15), under delegation lts_39dde68f (task ltt_c7cc99f1)
- **Scope**: `src/mobile` guidance copy only — **no gateway channel change, no allowlist tier change, no new reveal path**

---

## 1. Finding: GAP-2 (mobile mnemonic backup entry) is already implemented on main

The 2026-12-25 evidence pack (`idbots-mobile-bug-lyra-20261225.md`) recorded GAP-2 as
"手机端无助记词备份/导出入口，仅桌面端有". Investigation against main @ `67944e6cc`
shows the entry has existed since **2026-12-01** and is fully wired end to end:

| Layer | Implementation | Evidence |
| --- | --- | --- |
| Mobile entry (cloud nodes) | Me → UserCard → Profile「备份助记词」card (`profile-backup-mnemonic-btn`) + per-bot card in BotEditorForm Advanced tab (`bot-backup-mnemonic-btn`) | `src/mobile/app/screens/me/ProfilePage.tsx`, `src/mobile/app/components/BotEditorForm.tsx` |
| Reveal flow | `MnemonicBackupSheet`: SMS re-verification → reveal, privacy shield, 60 s auto-hide, background conceal, transient memory only (REQ-E-17) | `src/mobile/app/components/MnemonicBackupSheet.tsx` |
| API seam | C3 control plane `POST /api/v1/reverify/send` → `/reverify/verify` → `/api/v1/sensitive/reveal-mnemonic`; single-use `reverifyId`; never logged/persisted | `src/mobile/app/services/sensitiveApi.ts` |
| Control plane | Routes registered (`cloud/control-plane/src/routes/sensitive.ts`), reveal proxied to the tenant gateway where keys live | same file, lines ~173/218-220 |
| Tenant gateway | `/gateway/v1/sensitive/reveal-mnemonic` handler with expectedPurpose `reveal-mnemonic` | `src/main/gateway/server.ts`, `core.ts` |
| Wiring | MobileApp `useActiveNode().canRevealMnemonic` → MeScreen → ProfilePage/BotEditorForm/ChainBackupSection | `src/mobile/app/MobileApp.tsx`, `hooks/useActiveNode.ts` |
| Tests | 10 cases incl. REQ-E-17 security invariants, registered in `test:mobile` | `tests/mobileMnemonicChainBackup.test.tsx` |

Commits: `39dcbea68` (feat, 12-01), `bb6318d58`, `dddeee615` (12-08 SMS-failure copy).

**Why the 12-25 pack saw a gap (most likely)**: (a) the installed mobile build on the
reporter's device predated 2026-12-01, or (b) the phone was connected to a **Desktop
node**, where remote reveal is deliberately hidden (see §2). Neither is a source-level
defect on main. Ops follow-up: confirm the reporter's app build ≥ the 12-01 release and
which node type the phone connects to.

## 2. Desktop-node stance reaffirmed (signed decision, not a bug)

- CR-DESK-001 (owner-signed product decisions, 2026-12-01) keeps desktop-node remote
  mnemonic export disabled: the entry card stays **discoverable** but shows guidance
  instead of a reveal action.
- Allowlist `02-ipc-allowlist-v1`: `idbots:getMetaBotMnemonic` and
  `userIdentity:revealMnemonic` are tier **H** — "C2 sensitive route only, never over
  the WebSocket" — so the secret can never cross the user-facing gateway socket. This is
  the same H-tier family CR-WSE-008 §34 cites; this CR does **not** touch it.
- Desktop local reveal remains direct IPC for the owner physically at the machine
  (`userIdentity:revealMnemonic` handler returns the mnemonic to the local renderer;
  `idbots:getMetaBotMnemonic` for MetaBots).

## 3. Conservative change implemented (this CR)

The one real usability gap in the current design: on Desktop-node connections the
shared guidance copy (`mobile.me.mnemonic.desktopDisabled`, used by ProfilePage,
BotEditorForm, and ChainBackupSection) pointed vaguely at "电脑端 IDBots 应用内" without
saying **where**. Upgraded zh/en copy to name the concrete desktop locations:

- 账号助记词 → 电脑端 设置的「用户身份」区域「备份助记词」
- MetaBot 助记词 → 该 MetaBot 的设置中的「备份助记词」

No key added/removed (zh/en parity preserved), no component logic changed, no new
reveal surface. Tests: new case in `tests/mobileMnemonicChainBackup.test.tsx` pins the
desktop-disabled variants (entry card discoverable, reveal buttons absent, precise
guidance present, sheet never mounted).

## 4. Aggressive option (PARKED — owner decision required, do not implement without sign-off)

Allow the phone to reveal **Desktop-node** mnemonics remotely via an SMS-reverified
proxied flow (mirroring the cloud C3 semantics):

- Requires: control-plane → desktop-node sensitive proxy route over the tunnel-internal
  (non-user-facing) channel; a capability flag surfaced in the welcome serverInfo; an
  allowlist tier decision with explicit CR; SMS re-verification against the account
  phone; single-use reverifyId.
- Risks: breaks the current "keys never leave the Desktop" expectation; expands the
  remote-attack surface of a home/office machine; conflicts with CR-DESK-001's signed
  stance unless the owner re-decides.
- **Recommendation**: keep PARKED. The desktop itself remains the correct backup
  location for desktop-held keys; the conservative guidance change already routes users
  there precisely. Revisit only if owners of desktop-only setups report the desktop
  backup path itself is impractical.
