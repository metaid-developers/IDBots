# Delivery Note — Mobile login SMS: human verification + refined login UI

- **Branch:** `feat/mobile-login-sms-human-verification`
- **Scope:** control-plane login SMS routes, mobile login API/UI, Aliyun ESA edge configuration
- **Contract impact:** additive only. Frozen `01-interface-contracts.md` / `02-ipc-allowlist-v1.md` are untouched. `POST /api/v1/auth/sms/send` keeps its success shape (`200 { resendAfterSec }`) and `429 RATE_LIMITED` error code; new `HUMAN_VERIFICATION_*` markers travel in `error.message`, exactly like the desktop-bind flow.

## 1. Control-plane change

- `src/humanVerification.ts` was generalized from desktop-bind-only to a purpose-aware module: `createHumanChallenge` / `verifyAndConsumeHumanChallenge` take `purpose: 'desktop_bind' | 'login'`; the existing desktop-bind exports remain as wrappers. No schema migration is needed — migration 13's `human_challenges` table already has a free-form `purpose` column.
- New **`POST /api/v1/auth/sms/captcha`**:
  - Body `{ phone }`; same `+86...` validation as send.
  - `200 { challengeId, imageDataUrl (PNG data URL), expiresInSec: 300 }`, `Cache-Control: no-store`.
  - Per-IP issuance limit: 20 challenges / 10 minutes (same constants as desktop bind); refusal is `429 RATE_LIMITED` with marker `HUMAN_VERIFICATION_RATE_LIMITED`.
- **`POST /api/v1/auth/sms/send`** (purpose `login`):
  - After syntax validation and **before** any user lookup, disabled-account check, invite precheck/partner call, desktop anti-enumeration branch, or SMS budget/insert/provider call, it requires `captchaId` + `captchaAnswer`.
  - Missing → `429 RATE_LIMITED` `sms send refused: HUMAN_VERIFICATION_REQUIRED`; wrong → `HUMAN_VERIFICATION_INVALID` (5 attempts then `HUMAN_VERIFICATION_ATTEMPTS_EXCEEDED`); expired/unknown/replayed → `HUMAN_VERIFICATION_EXPIRED`. A valid challenge is consumed atomically before any SMS row is written.
  - Anti-enumeration is preserved: in `mode: 'desktop'`, bound and unbound numbers get the identical `HUMAN_VERIFICATION_REQUIRED` refusal without a valid challenge, and an unknown number with a valid challenge still returns `200 { resendAfterSec: 60 }` without creating an SMS row.
  - All existing gates stay in place (kill switch, global budgets, per-phone 60 s / daily, per-IP daily, phone network-churn guard).

## 2. Mobile login change

- `src/mobile/login/loginApi.ts`: new `requestSmsCaptcha(phone)` (`POST /api/v1/auth/sms/captcha`) and optional `captcha: { captchaId, captchaAnswer }` on `sendCode`; mock mode returns a demo SVG challenge. Logs never include the phone, captcha answer, SMS code, or invite code.
- `src/mobile/login/main.tsx`:
  - Tap “获取验证码” → fetches the challenge and reveals an inline verification panel directly under the code field; the existing send button shows “待验证” while the panel is open.
  - Panel design: soft gold-tinted inset card with shield badge, title, “大小写不限 / Any case” hint, “换一张 / New image” action with spinner, close button, and a single control row: **captcha input + captcha image + “验证并发送 / Verify & Send”** (image sits immediately beside the send button, in an inseparable action group). At 390 px the row is one line; at 360 px the input takes its own full-width line and the image + send button stay adjacent on the next line. No horizontal overflow; light/dark palettes and zh/en copy included.
  - Wrong/expired/attempt-limited challenge answers keep the localized error visible while automatically loading a fresh image; phone edits, tab switches, close, and success reset the panel. Refreshing via the image, refresh action, or input Enter is supported.
- `loginCopy.ts` adds 15 zh/en keys (parity asserted); `loginStyles.ts` adds palette-aware styles + `loginCaptchaIn`/spinner keyframes + reduced-motion handling.

## 3. Aliyun ESA edge configuration (applied 2026-12-20 CST)

- Site: `idbots.world` (SiteId `194207949066356`, **Basic plan**), the ESA site hosting `app.idbots.world`.
- Before: WAF custom rules 10/10 used, one rate-limit rule slot used by `SEC-05` which only matched `metaid.io` (no DNS record on this site), smart frequency control `off`, 0 bot instances, 0 slider pages.
- Applied:
  1. Updated rate-limit rule `23907988` (`SEC-05-Anti-Flood-Burst-Limit`): action `js` (JavaScript Challenge), expression now covers `app.idbots.world` plus the original metaid.io hosts (with the original internal-IP exemption), client-IP characteristic, threshold **200 requests / 10 s per IP**, challenge duration **3600 s**.
  2. Enabled automatic frequency control / smart rate limiting: `Enable=on`, `Level=normal`, `ActionType=js`, threshold 200/10 s, punish 86400 s (RuleId `23958248`).
- Backup of pre-change rule/settings/smart-frequency config: production host `/root/esa-idbots-world-security-backup-20261220.json` (rollback = `update-waf-rule` with the saved Config + `set-automatic-frequency-control-config --enable off`).
- Tradeoff: because Basic rate-limit rules cannot match URI paths, the host-wide rule also counts requests to `/api/v1/desktop/bind/sms/*` from the same IP. A normal Desktop binding uses ~2 requests and is far below the 200/10s threshold; only an abusive high-rate IP receives the JS challenge (Electron main-process fetch does not execute JS challenges, so this is a deliberate flood cutoff, not a per-request requirement).
- Verification: from the production host IP, 240 rapid requests produced 29 ESA JS-challenge responses (`200 text/html`, `server: ESA`) after the threshold; a normal request from another IP with the proper Origin reached the origin normally (`400 INVALID_PHONE`, JSON). A first attempt to add URI matching returned `Http.Request.Uri.NotSupport` — Basic rate-limit rules only support client-IP characteristics/expressions, so the edge rule is host-wide per-IP JS challenge; path-specific protection for SMS is enforced by the app-level one-time captcha.
- Basic-plan limitations (not purchased/upgraded without owner approval): slider CAPTCHA (`captcha`) requires Standard (¥375/month); custom-rule quota is already 10/10; advanced Bot Management requires a paid Bot instance. Upgrade path: Standard enables slider CAPTCHA + 50 custom rules + 3 rate-limit rules for exact SMS-path rules.

## 4. Verification evidence

- Control-plane: `npx tsc -p tsconfig.build.json --noEmit` clean; `pnpm build` exit 0; full suite **371 tests / 370 pass / 1 fail** — only the pre-existing `invite-partner-hibernation` legal version assertion (page v2.2 vs expected v2.1). New `test/mobile-login-human-verification.test.ts` covers opaque PNG issue, missing/unknown/flood refusals before insert/send, anti-enumeration equivalence, wrong-answer attempt lock, one-time consumption + replay/expiry refusal, phone/IP binding, per-IP issuance limit, and valid-challenge unknown-desktop behavior. Legacy tests pass through an auto-injected login captcha helper; dedicated tests disable it with `autoCaptcha: false`.
- Mobile/root: `tsc --noEmit` clean; ESLint clean; `mobileLoginApi.test.ts` + `mobileLoginCaptchaUi.test.ts` 25/25; `mobileLoginApiReal.test.ts` + `mobileDesktopNodes.test.tsx` 42/42; `mobileI18nStatic.test.mjs` 3/3.
- Mobile build/budget: login bundle **63.9 KB gzip** (limit 80 KB), app initial JS 156.9 KB gzip (limit 500 KB), no-mock-notice and Twemoji checks pass.
- Visual verification (Playwright, mock login): screenshots at 390 px zh light, 390 px zh dark, 360 px zh light, 390 px en light; measured captcha image and submit button share a row at both widths, no truncated hint, no horizontal scroll; successful mock submission hides the panel and starts the 60 s countdown.

## 5. Production minimal hotfix release (2026-12-20)

- **Released branch:** `fix/mobile-login-sms-captcha-hotfix` @ `b92d227e6` (based on production baseline `7e500045f`; no un-deployed `main` changes were included).
- **Control-plane image:** `crpi-ybsqzapyxlm7tabf.cn-hongkong.personal.cr.aliyuncs.com/idbots/control-plane:0.1.0-b92d227`; `/etc/idbots/deploy-prod.env` has `CP_IMAGE_TAG=0.1.0-b92d227`; container `idbots-prod-control-plane-1` is healthy and internal `/health` returns 200 `{"ok":true,"db":true,"docker":true}`.
- **Login bundle:** Caddy serves `/login` + `/assets/*` from host directory `/opt/idbots/mobile-bundles/current/login`; `current` was switched atomically to `20261220T111725-b92d227e6` (previous `20261209T111800-ddc42dea9`). Public `/login` references `assets/index-TyHM5axJ.js`; the asset returns 200 (54,941 bytes) and contains the captcha panel code. ESA cache was purged for the new/old index assets after the pre-switch probe had cached a 404.
- **Canary (isolated container + temp volume, before the production switch):** `POST /api/v1/auth/sms/captcha` 200 with PNG data URL, TTL 300; missing captcha → 429 `HUMAN_VERIFICATION_REQUIRED`; wrong answer → 429 `HUMAN_VERIFICATION_INVALID`; new login bundle served; canary DB `sms_codes=0`, `human_challenges=1 (purpose=login)`.
- **Public post-deploy verification (with `Origin: https://app.idbots.world`):** `/health` 200; `/login` serves the new bundle; `/api/v1/auth/sms/captcha` 200 with `Cache-Control: no-store`; `/api/v1/auth/sms/send` without captcha → 429 `HUMAN_VERIFICATION_REQUIRED`; with wrong answer → 429 `HUMAN_VERIFICATION_INVALID`; `/api/v1/desktop/bind/sms/captcha` still returns 200 (desktop regression smoke). No `sms_codes` row was created for the probe number; all 3 probe `human_challenges` rows were deleted (`probe_remaining=0`).
- **Backup / rollback:** `/root/idbots-prod-release-backup-20261220111434` holds the previous `deploy-prod.env`, `cp-prod.env`, `compose.yml`, container inspect, logs, online DB backup `cp.sqlite`, and the previous image tagged `backup-20261220111434`; previous host bundle `20261209T111800-ddc42dea9` remains on disk. Rollback: set `CP_IMAGE_TAG=0.1.0-7e50004` in `/etc/idbots/deploy-prod.env` and run `docker compose --env-file /etc/idbots/deploy-prod.env -f /opt/idbots/deploy-prod/compose.yml up -d control-plane`; point `/opt/idbots/mobile-bundles/current` back to `20261209T111800-ddc42dea9`; purge the ESA cache for the affected assets if needed. Schema is unchanged (reuses migration 13's `human_challenges.purpose`).
- **Tests on the hotfix baseline:** control-plane `tsc -p tsconfig.build.json --noEmit`, `pnpm build` and ESLint clean; `mobile-login-human-verification` + `desktop-bind-human-verification` 14/14; auth/credit/login-bundle tests 54/54; the full 330-test run had only pre-existing environment failures (`dist/cli.js` missing before build, root `dist-electron` missing for desktop-relay, and the legal docs v2.2 vs v2.1 assertion). Mobile `tsc --noEmit` and ESLint clean; `mobileLoginApi` + `mobileLoginCaptchaUi` 25/25; `mobileLoginApiReal` + `mobileDesktopNodes` 42/42; `mobileI18nStatic` 3/3; login bundle build 63.4 KB gzip (limit 80 KB).
- **Operator note:** the first public probe before the Caddy bundle switch returned the old login bundle because `/login` is served by host Caddy, not the control-plane container; switching the host bundle and purging the ESA cache resolved it. Login pages already open in a browser before the switch must be refreshed once to load the captcha UI. `assist-base-service` is not involved and was not modified.
