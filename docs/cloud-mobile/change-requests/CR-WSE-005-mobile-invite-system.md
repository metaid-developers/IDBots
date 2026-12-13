# CR-WSE-005: Mobile Invite-Only Registration, Trial Grant & Weekly Refill Channels

- **Status**: Proposed (implemented on `feat/mobile-invite`)
- **Affected frozen contracts**:
  - `docs/cloud-mobile/01-interface-contracts.md` (C3 Control Plane Auth + internal `/api/v1/tenant/*` routes)
  - `docs/cloud-mobile/02-ipc-allowlist-v1.md` (C2 Gateway Invoke Allowlist)
- **Author**: WS-E / WS-C / WS-A
- **Date**: 2026-04-20

## Motivation

Mobile users run on dedicated cloud tenant containers (`2304 MB` RAM per tenant). To protect server capacity while enabling controlled viral growth, mobile onboarding requires:
1. Invite-only signup for new phone numbers with a configurable daily capacity cap and real Alibaba Cloud SMS delivery.
2. Automatic first-boot activation of a configurable ME subscription trial (`ID.Student · 30 days` by default, `sourceType = 'invite_trial'`) inside the tenant container using the user's locally generated MetaID identity.
3. A mobile-only Invite Center (`Me -> Invite Friends`) where eligible users (active veterans or paid subscribers) can generate their invite code, share dual-theme posters, and claim earned "Immediate Weekly Quota Refill" rewards when invited friends activate their cloud bots.
4. Post-trial container hibernation (`> 7` days after trial expiry without a paid subscription) preserving `/data` and waking transparently on login or traffic.

## Additive Contract Changes

### 1. C3 Control Plane Public & Tenant Endpoints (Additive)

- `GET /api/v1/auth/invite/preview?code=<CODE>` (unauthenticated, rate-limited):
  - Previews invite validity, daily capacity status, and granted trial plan/duration (`valid`, `reasonCode`, `code`, `planId`, `planName`, `planNameEn`, `periodDays`, `dailyCapFull`).
- `POST /api/v1/auth/sms/send` (backward-compatible optional field):
  - Accepts optional `inviteCode?: string`. For existing phones, sends login SMS directly. For new phones when ABS invite partner config is enabled, pre-validates `inviteCode` and daily cap before sending SMS so invalid codes or full daily caps never burn SMS quota or invite uses. Surfaces real delivery errors (`502 SMS_SEND_FAILED`) and rolls back rate-limit counters on provider failure.
- `GET /api/v1/tenant/invite-grant/pending` & `POST /api/v1/tenant/invite-grant/claimed`:
  - Internal tenant-authenticated (`Authorization: Bearer <IDBOTS_GATEWAY_SECRET>` + `X-Tenant-Id`) endpoints modeled on `/api/v1/tenant/credit/*`, blocked at the public Caddy edge (`@tenantCredit path /api/v1/tenant/*`).

### 2. C2 Gateway Invoke Allowlist (Additive P1 Channels)

All signing uses the main-process local user identity (`me:<action>:<tsSeconds>`); mnemonics never cross IPC or the mobile gateway:

| Channel | Tier | Restrictions | Purpose |
| --- | --- | --- | --- |
| `me:getInviteStatus` | `P1` | — | Read invite eligibility progress, issued invite codes, invitee activation status, and available weekly refill count. |
| `me:generateInviteCode` | `P1` | — | Issue a single-use invite code for an eligible identity. |
| `me:claimInviteRefill` | `P1` | — | Redeem one earned weekly quota refill opportunity to restore current-cycle `remainingMilli` to `amountMilli`. |

### 3. Invite Unlock, Progressive 5-Slot Accrual & Stackable Manual Refill Semantics (2026-04-21 Update)

- **First Invite Code Unlock**:
  - Track 1 (Active Veteran): `activeDays >= 3` (distinct UTC+8 / CST calendar days with positive ME spend `> 0` milliME) AND `totalSpentMilli >= 1_500_000` (`1,500 ME`).
  - Track 2 (Paid Subscriber): Active real paid subscription (`sourceType != "invite_trial"`) unlocks the first invite code immediately.
- **Progressive Daily Bonus Codes (Up to 5 User Slots)**:
  - Each CST calendar day strictly after `firstUnlockedOn` (`cstDay > firstUnlockedOn`) with daily ME spend `>= 1_000_000` (`1,000 ME`) grants `+1` additional invite code slot, capped at `maxUserQuota = 5` standard user-earned slots (admin `extra_code_quota` continues to stack above 5).
  - `me:getInviteStatus` (`progress`) carries additive fields: `activeDays`, `requiredActiveDays`, `maxUserQuota`, `earnedUserQuota`, `dailyBonusEarned`, `extraDailySpentTargetMilli`, `todaySpentMilli`, `todayBonusEarned`, `unlockedToday`, and `firstUnlockedOn` while keeping `accountAgeDays` / `requiredAgeDays` populated for older clients.
- **Stackable, User-Triggered Weekly Quota Reset**:
  - Each invited friend who activates (`claim-grant`) increments `refill.earnedTotal` by `+1` without auto-consuming.
  - Credits stack indefinitely (`availableCount = earnedTotal - usedTotal`) and are consumed one at a time only when the user explicitly confirms `me:claimInviteRefill` from either `Me -> Invite Friends` or `Me -> Usage & Credits`.

### 4. Trial Duration: 30 Days by Default (2026-12-10 Update)

- The default invite trial is `30 days` (was `14 days`).
- **ABS stays the source of truth for the granted period.** The live value is the ABS hot config `invite_default_period_days` (admin console: Mobile Invites & Trial Gate -> Default Trial Days), set to `30` in production on 2026-12-10 and read from the database on every call, so no IDBots release is needed for new signups to receive 30 days. Per-code `periodDays` overrides still win.
- **IDBots only carries fallbacks**: the value used when ABS omits `periodDays` (local invite mode), the `signup` default, and what the signup preview, the invite centre and the mobile mocks show when no value is present. All of them read `30`, so they never disagree with ABS.
- **Grants reserved before the switch keep their recorded period** — a hot-config change does not rewrite them. The migration recorded in `assist-base-service` `sql/update.sql` (2026-12-13, "invite trial: existing 14-day grants -> 30-day window") moves those grants onto the same footing: the trial is 30 days from activation, expired users inside that window are re-activated, and grants already past 30 days stay expired.
- **Control Plane needs no change for existing users.** `invite_grants.trial_ends_at` is a copy that the hibernation sweep re-syncs from ABS (`subscriptionActive` / `periodEnd`), and the mobile expiry gate reads the ABS subscription view, so both follow the ABS data as soon as it is corrected.

## Security & Compatibility Notes

- Existing `sendCode(phone, purpose)` callers without `inviteCode` remain wire-identical.
- `SERVER_BOOTSTRAP_ONBOARDING_STEP_IDS` in C1 `/readyz` is untouched; `inviteGrantPullService` runs alongside `creditPullService` in server mode and triggers immediately once `serverBootstrapRun.finished` resolves.
- `invite_trial` subscriptions carry `isTrial: true` and `sourceType: "invite_trial"` from ABS so they never unlock paid-subscriber invite privileges or cash upgrade proration credits.
