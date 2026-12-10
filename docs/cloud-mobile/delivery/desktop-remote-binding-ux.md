# Delivery Note — Desktop Remote Access: binding failure copy & journey verification

- **Branch:** `feat/desktop-remote-hardening`
- **Scope:** Desktop (renderer + main), Mobile login, control-plane test suite
- **Contract impact:** none. `01-interface-contracts.md` (1.0.0) and
  `CR-DESK-001` error codes are unchanged; `429 RATE_LIMITED` still carries the
  sub-reason in `error.message` and clients classify on the stable marker.
- **Deployment:** none performed. No production change is made by this branch.

## 1. Why this branch exists

The reported user-visible failure

```
Sms send refused: SMS_DESKTOP_BIND_DISABLED
```

is **not a code defect**. It is the operator kill switch
`CP_DESKTOP_BIND_SMS_ENABLED=0` (added after the 2026-12-08 SMS pumping
incident), surfaced verbatim by the Desktop settings panel because the raw
control-plane sentence was rendered as the only error text.

Two things were therefore needed:

1. A failure path that tells the user what to do instead of dumping the
   upstream sentence.
2. End-to-end evidence that the whole journey (bind on Desktop -> Mobile login
   -> Mobile drives a Desktop turn) actually works, since production has only
   ever had one bound machine.

## 2. What changed

### Desktop (renderer)

- New pure module `src/renderer/components/settings/remoteAccessErrors.ts`
  maps `error.code` + the upstream marker to an actionable i18n key.
- `RemoteAccessSettings.tsx` now shows localized copy as the headline and the
  raw upstream sentence as a muted "Technical detail" line (kept for support).
- Every refusal reason gets its own sentence: operator kill switch, global SMS
  budget, phone locked, 60-second resend cooldown, per-phone/per-IP daily caps,
  invalid phone, SMS provider failure, network failure, wrong/expired code,
  too many attempts, disabled account.
- 16 new i18n keys, zh + en.

### Mobile (login)

- `loginApi.ts` now keeps the upstream `error.message` on the thrown error as
  `detail`; `main.tsx` uses it to tell the `429 RATE_LIMITED` reasons apart
  (previously every 429 showed one vague "too many requests" sentence).
- "My Desktop" tab: an unbound number answers identically to a wrong code
  (anti-enumeration), so the user used to wait for an SMS that was never sent.
  The page now adds binding guidance and the "Use Cloud Computer instead"
  action on `CODE_INVALID` / `CODE_EXPIRED`, joined to the code error with a
  locale-aware sentence separator (full stop for zh, period plus space for en).

### Verification (new)

- `cloud/control-plane/test/desktop-user-journey.test.ts`: drives the **real**
  `DesktopRemoteService` (phone normalization, bind requests, credential
  storage, outbound C5 tunnel, status reporting) against the **real** control
  plane, then logs in as the phone, opens the mobile WebSocket, invokes a real
  Desktop channel, and asserts `4014` when the Desktop quits.
- `tests/remoteAccessErrorCopy.test.ts`: unit tests for the error mapping, zh/en
  key parity, and a guard against a self-recursive helper.

## 3. Operator action required (production)

The kill switch is an environment variable, not code. To let users bind again:

```bash
# on the production host
grep -n CP_DESKTOP_BIND_SMS_ENABLED /etc/idbots/cp-prod.env
# set it to 1 (or delete the line: unset means enabled)
# then restart the control plane so the new env is read
```

Safety net that stays in place with the switch on (all pre-existing):

| Limit | Value |
|---|---|
| Resend cooldown | 1 per 60 s per phone (all purposes) |
| Per phone | 10 per day |
| Per IP | 30 per day |
| Global `desktop_bind` budget | 20 per hour, 100 per day (configurable) |

## 4. Known friction (contract-compliant, not changed here)

Contract 01 fixes "SMS send 1 per 60 s **per phone**", counted across every
purpose. A user who binds on Desktop and immediately opens the phone app is
therefore refused the login code for up to 60 seconds; the new copy now says so
explicitly instead of showing a generic rate-limit error. Changing this would
require a contract change request.

## 5. Verification evidence (this branch)

| Suite | Result |
|---|---|
| `cloud/control-plane` desktop relay + SMS abuse | 12/12 pass |
| `cloud/control-plane` user journey (new) | 1/1 pass |
| `tests/desktopRemoteAgent.test.mjs` + `tests/gatewayTunnel.test.mjs` | 11/11 pass |
| `tests/remoteAccessErrorCopy.test.ts` + `tests/mobileDesktopNodes.test.tsx` | 22/22 pass |
| `pnpm test:mobile` | 598 + 18 + 104 pass, 0 fail |
| `pnpm build:mobile` | pass, budgets within limits |
| `npx tsc --noEmit` | clean |
| eslint (changed files) | clean |

### Full `cloud/control-plane` suite vs. the `main` baseline

| Checkout | Tests | Pass | Fail | Failing test |
|---|---|---|---|---|
| `main` @ `ce4993b51` | 318 | 317 | 1 | `invite-partner-hibernation` (asserts terms page `v2.1`, page is `v2.2`) |
| this branch, run 1 | 319 | 318 | 1 | same |
| this branch, run 2 | 319 | 318 | 1 | same |

The branch adds exactly one control-plane test and modifies no control-plane
source file, so the single red test is the pre-existing one, not a regression.
(An earlier concurrent run showed two extra failures that moved between runs;
they did not reproduce in either run above.)

### Marker compatibility with the deployed control plane

The client-side mapping keys off markers inside `error.message`. All six were
confirmed present in the deployed image commit `ddc42dea9` (an ancestor of
`main`): `SMS_DESKTOP_BIND_DISABLED` and `SMS_GLOBAL_BUDGET` in
`routes/desktop.ts` / `routes/auth.ts`, and `PHONE_LOCKED`, `SMS_TOO_FREQUENT`,
`SMS_DAILY_LIMIT_PHONE`, `SMS_DAILY_LIMIT_IP` in `rateLimit.ts`. No control-plane
change is needed for the new copy to work against production.

### Real-UI check of the mobile error states

The built `dist-mobile-login/` bundle was served locally with the control-plane
endpoints stubbed (`429` carrying each marker, `401 CODE_INVALID` on verify) and
captured in a phone viewport (Chromium, Pixel 7 profile). Result: all three
error states show localized copy, no raw marker leaks into the page, and the
unbound-number path shows the binding guidance plus the "改为使用云端电脑"
action. The same run was repeated with `locale: 'en-US'` to confirm the English
copy and the sentence separator. A fourth capture drives a successful login on a
multi-node account and shows the node picker listing both the Cloud Computer and
the bound Desktop node — the "which machine do I want" choice the feature is
about.

The capture script was a throwaway and is not part of the repository; the
assertions it verified are covered by `tests/remoteAccessErrorCopy.test.ts` and
`tests/mobileDesktopNodes.test.tsx`. iOS (WebKit, the profile
`playwright.config.ts` uses for iPhone 14) was not captured in this round.

The Desktop settings panel itself was not captured as pixels: it is Tailwind
styled inside the Electron renderer, so a standalone render would not be
representative. Its markup and copy are asserted by
`tests/remoteAccessErrorCopy.test.ts`.
