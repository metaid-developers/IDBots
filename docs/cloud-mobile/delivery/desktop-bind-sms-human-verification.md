# Delivery Note — Desktop phone binding: human verification before SMS

- **Branch:** `feat/desktop-bind-sms-verification`
- **Scope:** control plane desktop-bind SMS routes + Desktop renderer/main binding flow
- **Contract impact:** additive only. The frozen `01-interface-contracts.md` and
  `02-ipc-allowlist-v1.md` are unchanged. The desktop-bind send route keeps its
  `200 { resendAfterSec }` success shape and its `429 RATE_LIMITED` error code;
  new sub-reasons travel in the existing `error.message` marker channel, like
  `SMS_DESKTOP_BIND_DISABLED` and `SMS_GLOBAL_BUDGET` already do.

## 1. Why

`CP_DESKTOP_BIND_SMS_ENABLED=0` had been set on the production control plane
after the 2026-12-08 incident: ~1,900 distributed IPs called
`POST /api/v1/desktop/bind/sms/send` 2,000 times for 1,871 random numbers and
exhausted the Aliyun SMS daily quota. Re-enabling the switch with only the
existing per-phone/per-IP/global caps would let a script consume the entire
daily budget again. Every desktop-bind SMS send now requires a server-verified,
one-time graphical challenge in addition to all existing limits.

## 2. Control-plane change

- **New module `src/captchaImage.ts`** — dependency-free PNG renderer: 4
  unambiguous uppercase/digit glyphs from a 5x7 font, per-character
  rotation/jitter, background/foreground wavy noise and speckle, encoded with
  `node:zlib`. The answer never appears in the response as text.
- **New module `src/humanVerification.ts`** — challenge creation, HMAC-SHA256
  answer hashing with `CP_MASTER_KEY`, and atomic one-time consumption. A
  challenge is bound to purpose + phone + client IP, expires after 5 minutes,
  allows 5 attempts, and issuance is limited to 20 challenges per IP per
  10 minutes.
- **Migration 13** adds `human_challenges` (new table only; existing rows are
  untouched; runs automatically via the versioned migration runner at startup).
- **New route `POST /api/v1/desktop/bind/sms/captcha`**
  - Body: `{ phone }` (same E.164 validation as send).
  - `200 { challengeId, imageDataUrl, expiresInSec: 300 }` with
    `Cache-Control: no-store`. `imageDataUrl` is `data:image/png;base64,...`.
  - `429 RATE_LIMITED` with marker `HUMAN_VERIFICATION_RATE_LIMITED` after
    the per-IP issuance cap; the operator kill switch still answers
    `SMS_DESKTOP_BIND_DISABLED`.
- **Changed route `POST /api/v1/desktop/bind/sms/send`**
  - Body: `{ phone, captchaId, captchaAnswer }`.
  - Missing fields → `429 RATE_LIMITED`, message
    `sms send refused: HUMAN_VERIFICATION_REQUIRED`, before any `sms_codes`
    insert or SMS provider call.
  - Wrong answer → `HUMAN_VERIFICATION_INVALID` (increments attempts; the 5th
    wrong answer returns `HUMAN_VERIFICATION_ATTEMPTS_EXCEEDED`).
  - Consumed/unknown/expired challenge → `HUMAN_VERIFICATION_EXPIRED`.
  - A valid challenge is consumed atomically before `issueSmsCode` runs, so
    replay cannot send a second SMS. Failed/abandoned captcha requests never
    touch `sms_codes` and therefore never consume the global SMS budget.
  - All existing gates stay in place: kill switch, global rolling budget
    (20/h, 100/day by default), per-phone 60 s / 10 per day / lock,
    per-IP 30 per day, phone network-churn guard.

## 3. Desktop change

- `src/main/remote/desktopRemoteService.ts`: new
  `requestBindSmsCaptcha(phone)`; `sendBindSms(phone, { challengeId,
  captchaAnswer })` forwards the challenge with the send request.
- `src/main/main.ts` / `src/main/preload.ts`: new
  `remoteAccess:requestBindSmsCaptcha` IPC channel; `remoteAccess:sendBindSms`
  accepts the optional captcha object. `src/mobile/generated/ipc-contract.json`
  was regenerated (both channels stay under the existing Desktop-only
  `remoteAccess:` N-tier prefix; never exposed to mobile clients).
- `src/renderer/components/settings/RemoteAccessSettings.tsx`: clicking
  "Get code" now fetches and shows the challenge image inline; the user enters
  the 4 characters and clicks "Verify & Send". Wrong/expired/attempt-limited
  answers automatically fetch a fresh image while keeping the localized error
  message. Cancelling or editing the phone closes the challenge.
- `remoteAccessErrors.ts` + `i18n.ts`: new markers map to dedicated zh/en
  copy; raw upstream markers remain only in the muted technical detail line.

## 4. Verification

- `cloud/control-plane`: `pnpm build` passes; `npx eslint` on changed files
  passes.
- `cloud/control-plane` full suite: **365 tests, 364 pass, 1 fail** — the one
  failure is the pre-existing `invite-partner-hibernation` assertion expecting
  terms `v2.1` while the page is `v2.2` on `main` (recorded as baseline in
  `desktop-remote-binding-ux.md`). New
  `test/desktop-bind-human-verification.test.ts` covers: opaque PNG issue
  (no answer/code field), kill-switch refusal, missing/unknown/flood refusal
  before any row or provider call, wrong-answer attempt lock, one-time
  consumption + replay refusal, phone/IP binding, expiry, and per-IP issuance
  rate limit. Existing desktop-relay, network-churn, SMS-abuse-budget and real
  DesktopRemoteService→control-plane user-journey tests were updated to pass
  the challenge gate and pass (27/27 across the affected suites).
- Repo root: `npx tsc --noEmit` clean; eslint on changed files clean;
  `tests/remoteAccessErrorCopy.test.ts` 8/8; `tests/desktopRemoteAgent.test.mjs`
  8/8; `tests/ipcContract.test.mjs` 7/7; `tests/mobileShim.test.ts` 20/20.
- Rendered sample captchas were visually inspected for legibility (e.g.
  `AB7K`, `W3M9`, `HX5P`); the generated image is 168x56 RGBA PNG.

## 5. Operator activation (production)

1. Deploy the control-plane image built from this change.
2. In `/etc/idbots/cp-prod.env` set `CP_DESKTOP_BIND_SMS_ENABLED=1` (or remove
   the line; unset means enabled) and recreate only the production
   control-plane container with the existing compose/env-file.
3. Verify the switch-on path without real SMS first:
   `POST /api/v1/desktop/bind/sms/captcha` returns `200` with a PNG data URL;
   `POST /api/v1/desktop/bind/sms/send` with `{ phone }` returns `429`
   `HUMAN_VERIFICATION_REQUIRED`; a wrong answer returns
   `HUMAN_VERIFICATION_INVALID`. Then test the real binding from an updated
   Desktop build.
4. Rollback: restore the previous image tag and set
   `CP_DESKTOP_BIND_SMS_ENABLED=0`, then recreate the container.

> Note: `assist-base-service` is not involved in this flow. SMS sending lives
> in the IDBots control plane (`cloud/control-plane`), routed at
> `app.idbots.world/api/v1/desktop/bind/sms/*`.
