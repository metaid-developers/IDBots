// dshHostToolDeferral: host-side defer_loading policy for the native
// DeepSeek Messages route (ds1214).
//
// Official contract under test (api-docs.deepseek.com/zh-cn/guides/
// anthropic_api + /zh-cn/guides/tool_calls, fetched 2026-12-14):
//   - a tool declared `defer_loading: true` is withheld from the prompt until
//     a tool_reference block loads it;
//   - at least one tool in the request must NOT carry defer_loading;
//   - deferred loading cannot co-exist with the deepseek_web_search /
//     deepseek_read_url server tools;
//   - only the native adapter serializes the flag (chat-completions does not
//     support deferred loading at all).
//
// Requires: npm run compile:electron (imports the compiled pure module; no
// Electron stub needed — the module is Electron-import-free by contract).

import assert from 'node:assert/strict'
import test from 'node:test'
import {
  DEFER_LOADING_ELIGIBLE_DOMAINS,
  isDeferLoadingCandidate,
  isDeferLoadingRouteEligible,
  planDeferredHostTools,
} from '../dist-electron/main/libs/dshHostToolDeferral.js'

const ELIGIBLE = { officialNativeDeepSeek: true, serverWebSearchMounted: false }

const hostSurface = () => [
  // Interaction-critical host tools (never defer).
  { name: 'conversation_recall', description: 'recall', parameters: { type: 'object' } },
  { name: 'owner_update', description: 'progress', parameters: { type: 'object' } },
  { name: 'ask_user_question', description: 'ask', parameters: { type: 'object' } },
  // financial domain (registry-declared, the biggest mountable family).
  { name: 'wallet_balance', description: 'balance', parameters: { type: 'object' } },
  { name: 'mrc721_transfer', description: 'transfer', parameters: { type: 'object' } },
  { name: 'wallet_transfer', description: 'transfer space', parameters: { type: 'object' } },
  // worker_economy domain.
  { name: 'metatask_get', description: 'task detail', parameters: { type: 'object' } },
  { name: 'escrow_order_info', description: 'order detail', parameters: { type: 'object' } },
  // Registry-known but NOT in an eligible domain (social).
  { name: 'post_buzz', description: 'buzz', parameters: { type: 'object' } },
  // Registry-unknown name (not classified → never marked, fail-closed).
  { name: 'totally_unknown_tool', description: 'x', parameters: { type: 'object' } },
]

test('route eligibility encodes the two official constraints', () => {
  assert.equal(isDeferLoadingRouteEligible(ELIGIBLE), true, 'native deepseek route without server web tools is eligible');
  assert.equal(
    isDeferLoadingRouteEligible({ ...ELIGIBLE, serverWebSearchMounted: true }),
    false,
    'deferred loading cannot co-exist with the deepseek_web_search/deepseek_read_url server tools',
  );
  assert.equal(
    isDeferLoadingRouteEligible({ ...ELIGIBLE, officialNativeDeepSeek: false }),
    false,
    'only the first-party adapter serializes defer_loading — chat-completions/pi-ai wires drop the flag',
  );
})

test('disabled or route-ineligible marking is a pure no-op (default OFF)', () => {
  const surface = hostSurface();
  const snapshot = JSON.stringify(surface);
  for (const options of [
    { enabled: false, routeEligible: true },
    { enabled: true, routeEligible: false },
    { enabled: false, routeEligible: false },
  ]) {
    const planned = planDeferredHostTools(surface, options);
    assert.equal(planned.length, surface.length);
    assert.ok(planned.every((tool) => tool.deferLoading !== true), `no marking under ${JSON.stringify(options)}`);
  }
  assert.equal(JSON.stringify(surface), snapshot, 'the input surface is never mutated');
})

test('enabled + eligible marks only the registry-classified long tail', () => {
  const planned = planDeferredHostTools(hostSurface(), { enabled: true, routeEligible: true });
  const byName = new Map(planned.map((tool) => [tool.name, tool]));
  // financial + worker_economy carry the flag.
  for (const name of ['wallet_balance', 'mrc721_transfer', 'wallet_transfer', 'metatask_get', 'escrow_order_info']) {
    assert.equal(byName.get(name)?.deferLoading, true, `${name} is registry-classified into an eligible domain`);
  }
  // Interaction-critical / other-domain / unknown names stay eager.
  for (const name of ['conversation_recall', 'owner_update', 'ask_user_question', 'post_buzz', 'totally_unknown_tool']) {
    assert.equal(byName.get(name)?.deferLoading, undefined, `${name} must stay eager`);
  }
  // The request-level floor: at least one tool without defer_loading — here
  // the whole eager slice of the host surface.
  assert.ok(planned.filter((tool) => tool.deferLoading !== true).length >= 1);
})

test('eagerOverrides keep a flipped-back family reachable (the loading seam)', () => {
  const planned = planDeferredHostTools(hostSurface(), {
    enabled: true,
    routeEligible: true,
    eagerOverrides: new Set(['wallet_balance']),
  });
  const byName = new Map(planned.map((tool) => [tool.name, tool]));
  assert.equal(byName.get('wallet_balance')?.deferLoading, undefined, 'override forces the tool back to eager');
  assert.equal(byName.get('mrc721_transfer')?.deferLoading, true, 'non-overridden long tail stays deferred');
})

test('the host-slice floor refuses to mark an all-eligible surface', () => {
  // A surface made ONLY of markable long-tail tools: marking everything
  // would leave zero eager HOST tools — the official at-least-one-eager
  // constraint defended at the host slice.
  const longTailOnly = [
    { name: 'wallet_balance', description: 'b', parameters: { type: 'object' } },
    { name: 'metatask_get', description: 'm', parameters: { type: 'object' } },
  ];
  const planned = planDeferredHostTools(longTailOnly, { enabled: true, routeEligible: true });
  assert.ok(planned.every((tool) => tool.deferLoading !== true), 'marking skipped when the floor would break');
})

test('candidate predicate agrees with the planner (fail-closed on unknown names)', () => {
  assert.equal(isDeferLoadingCandidate('wallet_balance'), true);
  assert.equal(isDeferLoadingCandidate('metatask_get'), true);
  assert.equal(isDeferLoadingCandidate('post_buzz'), false, 'social domain is not eligible');
  assert.equal(isDeferLoadingCandidate('todo_write'), false, 'eager names never defer');
  assert.equal(isDeferLoadingCandidate('bash'), false, 'runtime-native tool, not in the registry as eligible');
  assert.equal(isDeferLoadingCandidate('no_such_tool'), false, 'unclassified names never defer');
})

test('eligible domains are exactly the mountable long tail', () => {
  assert.deepEqual([...DEFER_LOADING_ELIGIBLE_DOMAINS].sort(), ['financial', 'worker_economy']);
})
