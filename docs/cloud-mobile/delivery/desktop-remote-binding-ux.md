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
  action on `CODE_INVALID` / `CODE_EXPIRED`.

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
| `tests/remoteAccessErrorCopy.test.ts` (new) | 7/7 pass |
| `pnpm test:mobile` | 598 + 18 + 104 pass, 0 fail |
| `pnpm build:mobile` | pass, budgets within limits |
| `npx tsc --noEmit` | clean |
| eslint (changed files) | clean |

Full `cloud/control-plane` suite: 2 failures that move between runs
(`docker-client`, `auth-flow`, `credit` all pass in isolation) plus the known
pre-existing red `invite-partner-hibernation` (asserts terms page `v2.1`, page
is `v2.2`). No control-plane source file was modified by this branch.
