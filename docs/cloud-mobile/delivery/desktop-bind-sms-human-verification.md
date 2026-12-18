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
  - On the `main` feature branch all existing gates stay in place: kill switch,
    global rolling budget (20/h, 100/day by default), per-phone 60 s / 10 per
    day / lock, per-IP 30 per day, and the main-only phone network-churn guard.
    The production hotfix is built on `c0a390f`, which already has the kill
    switch, global budget, and per-phone/per-IP limits but predates the
    main-only network-churn guard and trusted-proxy client-IP resolution (its
    `X-Forwarded-For` handling takes the first entry). The one-time
    server-verified graphical challenge is the primary anti-automation control
    on the hotfix, and the global + per-phone + per-IP budgets still cap cost.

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

## 6. Production rollout record (2026-12-18)

- **Artifact:** minimal hotfix built on production baseline commit `c0a390fa6`
  (branch `fix/desktop-bind-sms-captcha-hotfix`, commit `7e500045f`), image
  tag `0.1.0-7e50004`. It contains only the desktop-bind human-verification
  code, migration 13, and the matching tests; main-only invite-gate,
  trusted-proxy, network-churn and 30-day-trial changes were NOT included.
- **Production config delta:** only two lines changed relative to the backup:
  `CP_DESKTOP_BIND_SMS_ENABLED=0 -> 1` in the production control-plane env,
  and `CP_IMAGE_TAG=0.1.0-c0a390f -> 0.1.0-7e50004` in the production
  deploy env. Only the production control-plane container was recreated;
  staging and Caddy were untouched.
- **Pre-switch backup on the production host:** env files, compose file,
  container inspect/logs, online SQLite backup, and a backup tag of the
  previous image. Rollback = restore the two env files (old image tag and
  switch `0`) and recreate the control-plane container.
- **Verification evidence:**
  - Isolated canary on the same image (fresh temp volume, fake SMS provider,
    loopback origin): migration 13 applied; captcha endpoint returned a
    168x56 PNG; missing/wrong answers returned 429
    `HUMAN_VERIFICATION_REQUIRED`/`HUMAN_VERIFICATION_INVALID`; a solved
    captcha returned 200 on send, 200 on verify (nodeId/deviceToken/
    gatewaySecret), replaying the same challenge returned
    `HUMAN_VERIFICATION_EXPIRED`, DB had exactly one `sms_codes` row and
    one `desktop_nodes` row; zero panic/fatal logs.
  - Production public endpoint: `/health` 200; captcha issue 200 with PNG;
    send without captcha 429 `HUMAN_VERIFICATION_REQUIRED`; send with wrong
    answer 429 `HUMAN_VERIFICATION_INVALID` with zero `sms_codes` rows
    created; probe challenge row cleaned up.
  - Real-SMS verification on production: solved captcha, SMS send 200; the
    SMS code verified 200 and created a desktop node; the test node was then
    unbound (204) and is recorded as `revoked`, leaving zero active desktop
    nodes for the test phone. No panic/fatal logs after switch.
- **Known follow-up:** installed Desktop builds older than this change still
  send `{ phone }` without a challenge and will receive
  `HUMAN_VERIFICATION_REQUIRED`; a Desktop release containing the settings
  captcha UI from `feat/desktop-bind-sms-verification` is required before
  end users can bind from the app. The feature branch (based on `main`) is
  still awaiting merge to `main`; the production image is the explicitly
  requested minimal hotfix on `c0a390f`.
