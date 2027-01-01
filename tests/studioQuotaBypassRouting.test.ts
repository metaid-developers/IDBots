// Quota-exhaustion routing memory (2026-11-18 Studio long-session
// post-mortem, owner ruling 2026-11-19: prompt for recharge, then auto-switch
// to an owned payable provider — automatic + visible, low friction).
//
// The incident session re-attempted the free relay on EVERY turn for nine
// hours: each turn paid a doomed 429 attempt + an auto-continue + a switch
// notice (16 in total) while the ME balance could not have paid for a single
// request. The fix remembers the exhausted provider (account-wide) and routes
// subsequent turns straight to a payable alternative, with ONE bypass notice
// per exhaustion period per session and a 30-minute re-probe so a recharge
// recovers the primary route without a restart. 2026-12-24: the memory is
// persisted to kv across restarts, and the bypass route is resolved BEFORE
// prewarm so prewarm targets the route the turn actually runs on instead of
// disposing the healthy slot every turn.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import {
  PROVIDER_QUOTA_REPROBE_AFTER_MS,
  PROVIDER_QUOTA_STATE_KV_KEY,
  parseProviderQuotaExhaustionState,
  serializeProviderQuotaExhaustionState,
} from '../src/main/libs/providerQuotaMemory.ts';

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, '../src/main/libs/coworkRunner.ts'), 'utf8').replace(/\r\n/g, '\n');

test('the runner keeps an account-wide provider quota-exhaustion memory with a bounded re-probe window', () => {
  assert.equal(PROVIDER_QUOTA_REPROBE_AFTER_MS, 30 * 60 * 1000, 're-probe window is 30 minutes');
  assert.ok(
    source.includes('private readonly providerQuotaExhausted'),
    'coworkRunner: the quota-exhaustion registry must exist',
  );
  assert.ok(
    source.includes('private static readonly PROVIDER_QUOTA_REPROBE_AFTER_MS = QUOTA_REPROBE_WINDOW_MS;'),
    'coworkRunner: the re-probe window must come from the shared providerQuotaMemory module',
  );
});

test('quota exhaustion state persists across restarts for the bounded window and drops stale/corrupt rows', () => {
  const now = 1_800_000_000_000;
  const serialized = serializeProviderQuotaExhaustionState(new Map([
    ['deepseek', { sinceMs: now - 60_000, lastProbeAt: now - 30_000 }],
  ]));
  assert.ok(serialized, 'non-empty state serializes');
  const restored = parseProviderQuotaExhaustionState(serialized, now);
  assert.deepEqual(restored.get('deepseek'), { sinceMs: now - 60_000, lastProbeAt: now - 30_000 });

  // Inside the 30-minute window a restart still bypasses the dead primary…
  assert.equal(parseProviderQuotaExhaustionState(serialized, now + 29 * 60_000).has('deepseek'), true);
  // …and once the window lapses the entry is dropped so the next turn re-probes.
  assert.equal(parseProviderQuotaExhaustionState(serialized, now + 30 * 60_000).has('deepseek'), false);

  assert.equal(parseProviderQuotaExhaustionState('not json', now).size, 0, 'corrupt JSON is ignored');
  assert.equal(
    parseProviderQuotaExhaustionState(JSON.stringify({ deepseek: { sinceMs: 'x', lastProbeAt: now } }), now).size,
    0,
    'malformed entries are ignored',
  );
  assert.equal(serializeProviderQuotaExhaustionState(new Map()), null, 'empty state removes the kv row');
  assert.equal(PROVIDER_QUOTA_STATE_KV_KEY, 'cowork.providerQuotaExhausted.v1');
});

test('the runner hydrates and persists the quota-exhaustion registry through the kv store', () => {
  assert.ok(
    source.includes('parseProviderQuotaExhaustionState(raw, Date.now())'),
    'hydration must use the shared parser',
  );
  assert.ok(
    source.includes('serializeProviderQuotaExhaustionState(this.providerQuotaExhausted)'),
    'persistence must use the shared serializer',
  );
  assert.ok(source.includes('kv.getKvString?.(PROVIDER_QUOTA_STATE_KV_KEY)'), 'reads the persisted kv row');
  assert.ok(source.includes('kv.setKvString?.(PROVIDER_QUOTA_STATE_KV_KEY, serialized)'), 'writes the kv row');
  assert.ok(source.includes('kv.deleteKvKey?.(PROVIDER_QUOTA_STATE_KV_KEY)'), 'deletes the kv row when empty');
  const loadCalls = source.match(/this\.loadPersistedProviderQuotaExhaustion\(\);/g) ?? [];
  assert.equal(loadCalls.length, 3, 'hydrate runs from bypass lookup, mark, and clear');
  const persistCalls = source.match(/this\.persistProviderQuotaExhaustion\(\);/g) ?? [];
  assert.equal(persistCalls.length, 2, 'persist runs from mark and clear');
});

test('the quota pre-gate runs before the turn and bypasses the dead route on every in-turn attempt', () => {
  // The gate consults the registry before the FIRST attempt…
  assert.ok(
    source.includes('const quotaBypassEntry = this.quotaExhaustedBypassEntry(route.provider);'),
    'coworkRunner: the pre-gate must consult the exhaustion registry before the turn runs',
  );
  // …and every resume/continue attempt of the same turn stays on the bypass
  // route instead of wandering back to the dead primary.
  const uses = source.match(/quotaBypassOverride/g) ?? [];
  assert.ok(
    uses.length >= 7,
    `coworkRunner: the bypass override must reach the initial attempt AND every in-turn resume site (found ${uses.length} uses, need ≥7: declaration + 6 call sites)`,
  );
});

test('prewarm targets the early quota-bypass route instead of booting the dead primary slot', () => {
  assert.ok(
    source.includes('if (this.quotaExhaustedBypassEntry(route.provider)) {')
      && source.includes('earlyQuotaBypassRoute = this.resolveQuotaBypassDshRoute(sessionId, route)?.route ?? null;'),
    'the early bypass route is resolved before prewarm',
  );
  assert.ok(
    source.includes('const prewarmTurnRoute = earlyQuotaBypassRoute ?? route;'),
    'prewarm falls back to the normal route when no bypass applies',
  );
  const prewarmUses = source.match(/provider: this\.dshTurnProviderFromRoute\(prewarmTurnRoute\),/g) ?? [];
  assert.equal(prewarmUses.length, 2, 'both prewarmTurnSlot and prewarmTurnAgent receive the bypass route');
  assert.ok(
    source.indexOf('const prewarmTurnRoute = earlyQuotaBypassRoute ?? route;')
      < source.indexOf('provider: this.dshTurnProviderFromRoute(prewarmTurnRoute),'),
    'the prewarm route is resolved before either prewarm call',
  );
});

test('alternative resolvers decline providers the memory already wrote off (shared-balance dead fallback)', () => {
  // 2026-11-19 review P2: when the fallback brain draws the SAME exhausted
  // balance as the primary, both the pre-gate bypass and the GT-02 ladder
  // kept re-picking it — one doomed 429 + one switch notice per turn until
  // the re-probe. The candidates must be checked against the memory.
  assert.ok(
    source.includes('private isQuotaDeadAlternative(route: DshProviderRouteInfo | null | undefined): boolean {'),
    'coworkRunner: a quota-dead alternative check must exist',
  );
  // Pre-gate bypass: both alternative resolvers run through the check.
  assert.ok(
    source.includes('if (brainFallback && !this.isQuotaDeadAlternative(brainFallback)) {'),
    'coworkRunner: the bypass brain fallback must be declined when quota-dead',
  );
  assert.ok(
    source.includes('if (rescue.route && !this.isQuotaDeadAlternative(rescue.route)) {'),
    'coworkRunner: the bypass rescue/default route must be declined when quota-dead',
  );
  // GT-02 ladder: the avoidance applies on QUOTA deaths only — a config-hard
  // or boot death must keep the plain fallback behavior.
  assert.ok(
    source.includes('if (fallbackRoute && gateQuota && this.isQuotaDeadAlternative(fallbackRoute)) {'),
    'coworkRunner: the GT-02 brain fallback must be declined when quota-dead on a quota gate',
  );
  // 771ffa1c7 reshaped the rescue pick into a declined set: an already-tried,
  // quota-dead (on a quota hop) or upstream-unavailable rescue route yields null.
  assert.match(
    source,
    /fallbackRoute = rescue\.route\s*&& \(rescueAlreadyTried\s*\|\| \(hopQuota && this\.isQuotaDeadAlternative\(rescue\.route\)\)/,
    'coworkRunner: the GT-02 rescue route must be declined when quota-dead on a quota gate',
  );
});

test('the bypass notice fires once per exhaustion period per session and carries the recharge hint', () => {
  assert.ok(
    source.includes('noticed.sinceMs !== quotaBypassEntry.sinceMs'),
    'coworkRunner: the notice must be keyed to the exhaustion period (a new period re-notifies, the same period stays quiet)',
  );
  assert.ok(
    source.includes('充值积分或在 设置 > 模型 配置自有 Provider'),
    'coworkRunner: the free-relay bypass notice must tell the owner how to recover (top up or configure an own provider)',
  );
  assert.ok(
    source.includes('quotaBypass: true'),
    'coworkRunner: the bypass system message must be machine-identifiable (quotaBypass metadata)',
  );
});

test('quota failures re-mark the dead provider and successful turns clear it', () => {
  assert.ok(
    /if \(isQuotaDshTurnError\(outcome\)\) \{\s*\n\s*this\.markProviderQuotaExhausted\(lastAttemptRoute\.provider\);/.test(source),
    'coworkRunner: a quota outcome must (re)mark the provider that actually served the attempt',
  );
  assert.ok(
    /this\.clearProviderQuotaExhausted\(lastAttemptRoute\.provider\);/.test(source),
    'coworkRunner: a completed turn must clear the memory for the serving provider so a recharge recovers immediately',
  );
  assert.ok(
    source.includes('let lastAttemptRoute = quotaBypassRoute ?? route;'),
    'coworkRunner: the serving-route tracker must seed from the bypass route, or the settlement would blame the dead primary',
  );
});

test('P1-11: backward clock skew drops future quota timestamps, fallback-rescued quota death marks primary, and settings/ME recovery clears memory', () => {
  const now = 1_800_000_000_000;
  const futureSerialized = serializeProviderQuotaExhaustionState(new Map([
    ['deepseek', { sinceMs: now + 60_000, lastProbeAt: now + 60_000 }],
  ]));
  assert.equal(
    parseProviderQuotaExhaustionState(futureSerialized, now).size,
    0,
    'future lastProbeAt from backward clock skew must be dropped immediately instead of locking out provider',
  );
  assert.ok(
    /if \(elapsed < 0 \|\| elapsed >= CoworkRunner\.PROVIDER_QUOTA_REPROBE_AFTER_MS\)/.test(source),
    'coworkRunner: quotaExhaustedBypassEntry must reject negative elapsed time on backward clock skew',
  );
  assert.ok(
    source.includes('this.markProviderQuotaExhausted(gateSourceRoute.provider);'),
    'coworkRunner: primary quota death must be recorded before fallback rescue overwrites lastAttemptRoute',
  );
  assert.ok(
    source.includes('public clearProviderQuotaExhausted('),
    'coworkRunner: clearProviderQuotaExhausted must be public so settings save and ME top-up clear exhaustion immediately',
  );
  const mainSource = readFileSync(join(here, '../src/main/main.ts'), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(
    mainSource.includes("coworkRunner?.clearProviderQuotaExhausted(['idbots', 'metaid-free'])")
    && mainSource.includes('coworkRunner?.clearProviderQuotaExhausted(changedProviders)'),
    'main.ts must clear provider quota exhaustion on ME credit recovery and provider config edits',
  );
});
