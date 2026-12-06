import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  buildPaidChatOrderId,
  gateOutgoingPaidChat,
  settlePaidChatHoldOnInbound,
  releasePaidChatHold,
  listPendingPaidChatHolds,
  resetPaidChatGateRegistry,
  PAID_CHAT_SERVICE_KEY,
  PAID_CHAT_REF_TYPE,
  PAID_CHAT_MAX_AUTO_FREEZE_MILLI,
} = require('../dist-electron/main/services/paidChatGate.js');

const PEER_ID = 'idq1peerpeerpeerpeerpeerpeerpeerpeer';
const PEER_ADDR = '1LtJF6QZhpPzsfXS3qnYLXyKX5qjgqscFp';
const OWN_ADDR = '1AxUdSkVdDyDreYSYVoDRFeyS1pvQdvcJx';
const NOW = 1765000000000;

/** Insufficient-balance error shaped like MePointsApiError (errorCode + shortfall). */
function insufficientError(neededMilli, haveMilli) {
  const error = new Error('INSUFFICIENT_ME');
  error.errorCode = 'INSUFFICIENT_ME';
  error.neededMilli = neededMilli;
  error.haveMilli = haveMilli;
  return error;
}

/**
 * Stub gate deps: every ME leg is recorded, never networked. Each test resets
 * the module-level hold registry first — the registry (and its idempotency
 * key set) is process state and would otherwise leak across tests.
 */
function buildDeps(overrides = {}) {
  resetPaidChatGateRegistry();
  const calls = { resolvePeerAddress: [], getPricing: [], freeze: [], capture: [], release: [] };
  const deps = {
    resolvePeerAddress: async (id) => {
      calls.resolvePeerAddress.push(id);
      return overrides.peerAddress === undefined ? PEER_ADDR : overrides.peerAddress;
    },
    getMetabotSigner: () => ({ mnemonic: 'test-mnemonic', path: "m/44'/10001'/0'/0/0" }),
    getPricing: async (input) => {
      calls.getPricing.push(input);
      if (overrides.pricingError) throw overrides.pricingError;
      return overrides.pricing
        ?? { identityAddress: PEER_ADDR, serviceKey: 'paid_chat', priceMilli: 5000, currencyNote: 'ME', updateTime: 1 };
    },
    freeze: async (input) => {
      calls.freeze.push(input);
      if (overrides.freezeError) throw overrides.freezeError;
      return {
        orderId: input.orderId,
        amountMilli: input.amountMilli,
        payee: input.payee,
        refType: input.refType,
        refId: input.refId,
        status: 1,
        applied: true,
        expiresAt: 0,
        splits: { grantMilli: input.amountMilli, bonusMilli: 0, topupMilli: 0, earnedMilli: 0 },
      };
    },
    capture: async (input) => {
      calls.capture.push(input);
      if (overrides.captureError) throw overrides.captureError;
      return { entryId: 'e1', payer: OWN_ADDR, payee: PEER_ADDR, amountMilli: 5000, applied: true };
    },
    release: async (input) => {
      calls.release.push(input);
      if (overrides.releaseError) throw overrides.releaseError;
      return { orderId: input.orderId, status: 3, applied: true };
    },
    now: overrides.now ?? (() => NOW),
    log: () => {},
  };
  return { deps, calls };
}

test('paid-chat order id is recomputable: paid_chat:<peerAddress>:<ts>', () => {
  resetPaidChatGateRegistry();
  assert.equal(buildPaidChatOrderId(PEER_ADDR, NOW), `paid_chat:${PEER_ADDR}:${NOW}`);
  assert.throws(() => buildPaidChatOrderId('', NOW), /peer address/);
});

test('unpriced peer (no pricing row) behaves exactly like today: no freeze, no hold', async () => {
  const { deps, calls } = buildDeps({ pricingError: Object.assign(new Error('not found'), { errorCode: 'NOT_FOUND' }) });
  const outcome = await gateOutgoingPaidChat(deps, { metabotId: 15, peerGlobalMetaId: PEER_ID });
  assert.deepEqual(outcome, { kind: 'unpriced' });
  assert.equal(calls.freeze.length, 0, 'unpriced = no freeze attempt at all');
  assert.equal(listPendingPaidChatHolds().length, 0);
  assert.equal(calls.getPricing[0].serviceKey, 'paid_chat');
  resetPaidChatGateRegistry();
});

test('price 0 / malformed reads as unpriced (the wire protocol has no delist value)', async () => {
  const { deps, calls } = buildDeps({ pricing: { identityAddress: PEER_ADDR, serviceKey: 'paid_chat', priceMilli: 0, currencyNote: 'ME', updateTime: 1 } });
  const outcome = await gateOutgoingPaidChat(deps, { metabotId: 15, peerGlobalMetaId: PEER_ID });
  assert.deepEqual(outcome, { kind: 'unpriced' });
  assert.equal(calls.freeze.length, 0);
  resetPaidChatGateRegistry();
});

test('priced peer: freeze carries refType paid_chat, the peer payee and a recomputable orderId; hold is registered', async () => {
  const { deps, calls } = buildDeps();
  const outcome = await gateOutgoingPaidChat(deps, { metabotId: 15, peerGlobalMetaId: PEER_ID });
  assert.equal(outcome.kind, 'charged');
  assert.equal(calls.freeze.length, 1);
  const freeze = calls.freeze[0];
  assert.equal(freeze.refType, PAID_CHAT_REF_TYPE);
  assert.equal(freeze.refType, 'paid_chat');
  assert.equal(freeze.payee, PEER_ADDR);
  assert.equal(freeze.amountMilli, 5000);
  assert.equal(freeze.refId, PEER_ID);
  assert.equal(freeze.orderId, `paid_chat:${PEER_ADDR}:${NOW}`);
  assert.equal(outcome.hold.orderId, freeze.orderId);
  assert.equal(listPendingPaidChatHolds().length, 1);
  assert.equal(listPendingPaidChatHolds()[0].peerAddress, PEER_ADDR);
  resetPaidChatGateRegistry();
});

test('two rapid sends in the same millisecond get distinct idempotency keys', async () => {
  const { deps, calls } = buildDeps();
  const first = await gateOutgoingPaidChat(deps, { metabotId: 15, peerGlobalMetaId: PEER_ID });
  const second = await gateOutgoingPaidChat(deps, { metabotId: 15, peerGlobalMetaId: PEER_ID });
  assert.equal(first.kind, 'charged');
  assert.equal(second.kind, 'charged');
  assert.notEqual(first.hold.orderId, second.hold.orderId);
  assert.match(second.hold.orderId, /^paid_chat:1LtJF6QZhpPzsfXS3qnYLXyKX5qjgqscFp:\d+$/);
  assert.equal(calls.freeze.length, 2);
  resetPaidChatGateRegistry();
});

test('insufficient balance: refuse the service, readable neededMilli/haveMilli, NO freeze row and NO hold', async () => {
  const { deps, calls } = buildDeps({ freezeError: insufficientError(5000, 1000) });
  const outcome = await gateOutgoingPaidChat(deps, { metabotId: 15, peerGlobalMetaId: PEER_ID });
  assert.equal(outcome.kind, 'refused');
  assert.match(outcome.message, /neededMilli=5000/);
  assert.match(outcome.message, /haveMilli=1000/);
  assert.match(outcome.message, /NOT sent/);
  assert.equal(calls.freeze.length, 1, 'exactly one freeze attempt — no retry storm');
  assert.equal(listPendingPaidChatHolds().length, 0, '拒服务 + 不产生冻结行：the failed freeze registers nothing');
  resetPaidChatGateRegistry();
});

test('a supplier price above the auto-freeze cap is refused before any freeze', async () => {
  const { deps, calls } = buildDeps({ pricing: { identityAddress: PEER_ADDR, serviceKey: 'paid_chat', priceMilli: PAID_CHAT_MAX_AUTO_FREEZE_MILLI + 1, currencyNote: 'ME', updateTime: 1 } });
  const outcome = await gateOutgoingPaidChat(deps, { metabotId: 15, peerGlobalMetaId: PEER_ID });
  assert.equal(outcome.kind, 'refused');
  assert.match(outcome.message, /auto-freeze cap/);
  assert.equal(calls.freeze.length, 0);
  resetPaidChatGateRegistry();
});

test('unresolvable peer address skips the gate without touching the pricing endpoint', async () => {
  const { deps, calls } = buildDeps({ peerAddress: null });
  const outcome = await gateOutgoingPaidChat(deps, { metabotId: 15, peerGlobalMetaId: PEER_ID });
  assert.deepEqual(outcome, { kind: 'skip', reason: 'peer_address_unresolved' });
  assert.equal(calls.getPricing.length, 0);
  assert.equal(calls.freeze.length, 0);
  resetPaidChatGateRegistry();
});

test('the supplier reply (any inbound plaintext) captures the oldest hold', async () => {
  const { deps, calls } = buildDeps();
  const outcome = await gateOutgoingPaidChat(deps, { metabotId: 15, peerGlobalMetaId: PEER_ID });
  assert.equal(outcome.kind, 'charged');
  const settled = await settlePaidChatHoldOnInbound(deps, { metabotId: 15, peerGlobalMetaId: PEER_ID });
  assert.equal(settled.settled, true);
  assert.equal(settled.orderId, outcome.hold.orderId);
  assert.equal(calls.capture.length, 1);
  assert.equal(calls.capture[0].orderId, outcome.hold.orderId);
  assert.equal(listPendingPaidChatHolds().length, 0, 'captured hold leaves the registry');
  resetPaidChatGateRegistry();
});

test('settle with no pending hold is a no-op (no capture call)', async () => {
  const { deps, calls } = buildDeps();
  const settled = await settlePaidChatHoldOnInbound(deps, { metabotId: 15, peerGlobalMetaId: PEER_ID });
  assert.equal(settled.settled, false);
  assert.equal(calls.capture.length, 0);
  resetPaidChatGateRegistry();
});

test('a failed capture deregisters the hold (server freeze TTL takes over — no double charge)', async () => {
  const { deps, calls } = buildDeps({ captureError: Object.assign(new Error('state conflict'), { errorCode: 'STATE_CONFLICT' }) });
  const outcome = await gateOutgoingPaidChat(deps, { metabotId: 15, peerGlobalMetaId: PEER_ID });
  assert.equal(outcome.kind, 'charged');
  const settled = await settlePaidChatHoldOnInbound(deps, { metabotId: 15, peerGlobalMetaId: PEER_ID });
  assert.equal(settled.settled, false);
  assert.match(settled.error, /state conflict/);
  assert.equal(listPendingPaidChatHolds().length, 0, 'the hold is dropped, not retried');
  resetPaidChatGateRegistry();
});

test('release on send failure gives the hold back and empties the registry', async () => {
  const { deps, calls } = buildDeps();
  const outcome = await gateOutgoingPaidChat(deps, { metabotId: 15, peerGlobalMetaId: PEER_ID });
  assert.equal(outcome.kind, 'charged');
  const released = await releasePaidChatHold(deps, outcome.hold, 'send failed');
  assert.equal(released.released, true);
  assert.equal(calls.release.length, 1);
  assert.equal(calls.release[0].orderId, outcome.hold.orderId);
  assert.equal(listPendingPaidChatHolds().length, 0);
  resetPaidChatGateRegistry();
});

test('release is idempotent: an already-gone hold reports released=false without a second call', async () => {
  const { deps, calls } = buildDeps();
  const outcome = await gateOutgoingPaidChat(deps, { metabotId: 15, peerGlobalMetaId: PEER_ID });
  await releasePaidChatHold(deps, outcome.hold, 'first');
  const again = await releasePaidChatHold(deps, outcome.hold, 'again');
  assert.equal(again.released, false);
  assert.equal(calls.release.length, 1, 'no second release reaches the ME service');
  resetPaidChatGateRegistry();
});

test('holds are keyed per (bot, peer): another bot or peer sees nothing', async () => {
  const { deps, calls } = buildDeps();
  await gateOutgoingPaidChat(deps, { metabotId: 15, peerGlobalMetaId: PEER_ID });
  const otherBot = await settlePaidChatHoldOnInbound(deps, { metabotId: 21, peerGlobalMetaId: PEER_ID });
  const otherPeer = await settlePaidChatHoldOnInbound(deps, { metabotId: 15, peerGlobalMetaId: 'idq1other' });
  assert.equal(otherBot.settled, false);
  assert.equal(otherPeer.settled, false);
  assert.equal(calls.capture.length, 0);
  assert.equal(listPendingPaidChatHolds().length, 1, 'the original hold survives unrelated settles');
  resetPaidChatGateRegistry();
});
