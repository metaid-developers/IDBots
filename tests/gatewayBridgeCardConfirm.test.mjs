// CR-WSE-008 — mobile asset-bridge card confirmation channel (GAP-1).
//
// Pins the tier decisions the CR approved (docs/cloud-mobile/change-requests/
// CR-WSE-008-asset-bridge-card-mobile-confirmation.md):
//   1. The four card-operation invoke channels are exact P1 rows — a P1
//      tenant (and therefore every tenant) may call them from the phone.
//   2. `assetBridge:setFocusedSession` stays N as an EXPLICIT row so the
//      generator's coverage stays exact and unknown `assetBridge:*` channels
//      fall through to the default deny (the `assetBridge:` deny-prefix is
//      gone).
//   3. The `assetBridge:jobUpdated` event is P1 (prompt half of the same
//      owner-confirmation family as `ftTrade:mandatePrompt`).
//   4. The generated mobile IPC contract still exposes the six preload
//      methods, so the shim builds `window.electron.assetBridge` and the
//      chat card's confirm/cancel/refresh UI goes live once the tier gate
//      opens — mobile plumbing was already in place before this CR.
//   5. Tier-gate semantics: P1 entries pass at both tenant tiers; the
//      remaining N row never passes (desktop parity is structural — desktop
//      IPC never traverses this gate).
//
// Like tests/gatewayCore.test.mjs, this file reads the compiled allowlist
// data module; run it through `pnpm run test:gateway-allowlist`, which
// compiles electron first.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const allowlist = require('../dist-electron/main/gateway/allowlist.js');
const contract = JSON.parse(
  fs.readFileSync(path.join(repoRoot, 'src', 'mobile', 'generated', 'ipc-contract.json'), 'utf8'),
);

test('CR-WSE-008: the four card-operation channels are exact P1 rows', () => {
  for (const channel of ['assetBridge:get', 'assetBridge:confirm', 'assetBridge:cancel', 'assetBridge:refreshQuote']) {
    const lookup = allowlist.lookupInvokeChannelWithSource(channel);
    assert.equal(lookup.entry.tier, 'P1', `${channel} must be P1`);
    assert.equal(lookup.matched, 'exact', `${channel} must resolve to an exact row (no prefix)`);
    assert.match(lookup.entry.note ?? '', /CR-WSE-008/, `${channel} note must cite CR-WSE-008`);
  }
});

test('CR-WSE-008: setFocusedSession stays explicitly denied and unknown assetBridge:* default-denies', () => {
  const focused = allowlist.lookupInvokeChannelWithSource('assetBridge:setFocusedSession');
  assert.equal(focused.entry.tier, 'N');
  assert.equal(focused.matched, 'exact', 'setFocusedSession must be an explicit N row (exact coverage, not default)');

  // The `assetBridge:` deny-prefix is gone; a future channel that never got a
  // tier falls to the default deny.
  assert.equal(
    allowlist.INVOKE_ALLOWLIST_PREFIXES.some((row) => row.prefix === 'assetBridge:'),
    false,
    'the assetBridge: deny-prefix must be removed',
  );
  const unknown = allowlist.lookupInvokeChannelWithSource('assetBridge:createQuote');
  assert.equal(unknown.matched, 'default');
  assert.equal(unknown.entry.tier, 'N');
});

test('CR-WSE-008: jobUpdated event is P1 and confirms stay inside the mandate-prompt family', () => {
  const event = allowlist.lookupEventChannelWithSource('assetBridge:jobUpdated');
  assert.equal(event.entry.tier, 'P1');
  assert.equal(event.matched, 'exact');
  // Family sanity: the CR's tier basis — same shape as the FT trade card.
  assert.equal(allowlist.lookupEventChannel('ftTrade:mandatePrompt').tier, 'P1');
  assert.equal(allowlist.lookupInvokeChannel('ftTrade:mandateRespond').tier, 'P1');
});

test('CR-WSE-008: mobile IPC contract still exposes the six preload methods', () => {
  const expected = {
    'assetBridge.get': 'assetBridge:get',
    'assetBridge.confirm': 'assetBridge:confirm',
    'assetBridge.cancel': 'assetBridge:cancel',
    'assetBridge.refreshQuote': 'assetBridge:refreshQuote',
    'assetBridge.setFocusedSession': 'assetBridge:setFocusedSession',
    'assetBridge.onJobUpdated': 'assetBridge:jobUpdated',
  };
  const byPath = new Map(contract.methods.map((method) => [method.path, method]));
  for (const [contractPath, channel] of Object.entries(expected)) {
    const method = byPath.get(contractPath);
    assert.ok(method, `${contractPath} must exist in the generated contract`);
    assert.equal(method.channel, channel);
  }
  assert.equal(contract.allowlistVersion, allowlist.ALLOWLIST_VERSION, 'contract must ride the same allowlist version');
});

test('CR-WSE-008: tier-gate decision matrix for the new rows', () => {
  // Same predicate as GatewayCore.isTierAllowed (src/main/gateway/core.ts):
  // P1 entries pass at both tenant tiers; N never passes.
  const isTierAllowed = (entry, tenantTier) =>
    entry.tier === 'P1' || (entry.tier === 'P2' && tenantTier === 'P2');

  for (const tenantTier of ['P1', 'P2']) {
    for (const channel of ['assetBridge:get', 'assetBridge:confirm', 'assetBridge:cancel', 'assetBridge:refreshQuote']) {
      assert.equal(isTierAllowed(allowlist.lookupInvokeChannel(channel), tenantTier), true,
        `${channel} must pass at tenant tier ${tenantTier}`);
    }
    assert.equal(isTierAllowed(allowlist.lookupInvokeChannel('assetBridge:setFocusedSession'), tenantTier), false,
      `setFocusedSession must stay denied at tenant tier ${tenantTier}`);
    assert.equal(isTierAllowed(allowlist.lookupEventChannel('assetBridge:jobUpdated'), tenantTier), true,
      `jobUpdated event must be forwarded at tenant tier ${tenantTier}`);
  }
});
