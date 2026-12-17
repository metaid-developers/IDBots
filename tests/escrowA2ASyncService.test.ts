/**
 * G2 cross-machine escrow sync — unit tests over the PURE merge core of
 * escrowA2ASyncService (wire codec, eventId idempotency, forged-actor
 * refusal, out-of-order buffering, forward-only state, snapshot fork →
 * dispute, timeout/dispute consistency on two independent projections).
 *
 * Pins what the G2 acceptance asks for:
 *   1. the three wire types encode/parse round-trip; non-escrow chat text is
 *      rejected cheaply (never parsed as a protocol),
 *   2. stateVersion + canonical hash are DERIVED (not stored): machine-local
 *      fields (creatorMetabotId, party metabotId/name, wire eventId stamps)
 *      hash EQUAL across machines, real divergence does not,
 *   3. merge rules: bootstrap adoption for a cold peer, duplicate eventId
 *      no-op, forged actor refused + negative record, superseded stale events
 *      dropped, forward gap buffered and replayed in `at` order,
 *   4. state only moves forward — no wire event can rewind the projection,
 *   5. version-equal hash fork routes the machine's OWN dispute_open (never a
 *      hand-written state write) with a state_fork negative record,
 *   6. two honest machines applying the same event stream converge
 *      byte-identically on every state-bearing field — including the T3
 *      timeout and dispute branches — and stay inside the five machine
 *      invariants (zero funds flow included) throughout.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  ESCROW_ACK_V1_TYPE,
  ESCROW_EVENT_V1_TYPE,
  ESCROW_SNAPSHOT_V1_TYPE,
  EscrowA2ASyncService,
  applyIncomingEscrowEvent,
  encodeEscrowWireMessage,
  escrowOrderJsonHashOf,
  escrowStateVersionOf,
  evaluateIncomingEscrowSnapshot,
  parseEscrowWireMessage,
  wireAnchorFieldsOf,
  type EscrowEventWireV1,
  type EscrowSnapshotWireV1,
  type EscrowWireMessageV1,
} from '../src/main/services/escrowA2ASyncService';
import { convertToGlobalMetaId } from '../src/main/services/globalMetaid';
import {
  applyEscrowReminder,
  applyEscrowTransition,
  assertEscrowInvariants,
  assertZeroFundsFlow,
  createEscrowOrder,
  escrowActiveTimerOf,
  type EscrowOrder,
  type EscrowTimelineEntry,
} from '../src/main/libs/escrowOrderStateMachine';

// ---------------------------------------------------------------------------
// Fixtures (base58-safe addresses: no 0 O I l; digital kind = hash proofs, so
// the whole suite stays mock/projection — no funds or goods leg anywhere)
// ---------------------------------------------------------------------------

const T0 = 1_793_640_000_000;
const HASH = (ch: string) => ch.repeat(64);

// Deterministic VALID P2PKH addresses (base58check, version 0x00) — the
// globalMetaId round-trip needs real address formats, but nothing here ever
// touches a wallet or the chain.
const B58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const makeAddress = (seed: string): string => {
  const payload = createHash('sha256').update(seed).digest().subarray(0, 20);
  const body = Buffer.concat([Buffer.from([0x00]), payload]);
  const checksum = createHash('sha256').update(createHash('sha256').update(body).digest()).digest().subarray(0, 4);
  const bytes = Buffer.concat([body, checksum]);
  let num = BigInt(`0x${bytes.toString('hex')}`);
  let encoded = '';
  while (num > 0n) {
    encoded = B58_ALPHABET[Number(num % 58n)] + encoded;
    num /= 58n;
  }
  for (const byte of bytes) {
    if (byte === 0x00) encoded = '1' + encoded; else break;
  }
  return encoded;
};

const ADDR_SELLER = makeAddress('g2-seller');
const ADDR_BUYER = makeAddress('g2-buyer');
const ADDR_AGENT = makeAddress('g2-agent');
const GLOBAL_SELLER = convertToGlobalMetaId(ADDR_SELLER);
const GLOBAL_BUYER = convertToGlobalMetaId(ADDR_BUYER);

const makeDoc = (now = T0): EscrowOrder => ({
  ...createEscrowOrder({
    orderId: 'esc-g2-001',
    goodsKind: 'digital',
    amountCents: 9900,
    roles: { seller: ADDR_SELLER, buyer: ADDR_BUYER, escrowAgent: ADDR_AGENT },
    title: 'G2 sync drill',
    now,
  }),
  creatorMetabotId: 2,
  terms: 'mock digital deliverable',
  parties: {
    seller: { metabotId: 2, address: ADDR_SELLER, globalMetaId: GLOBAL_SELLER, name: 'sellerBot' },
    buyer: { metabotId: 3, address: ADDR_BUYER, globalMetaId: GLOBAL_BUYER, name: 'buyerBot' },
    escrowAgent: { metabotId: 1, address: ADDR_AGENT, name: 'agentBot' },
  },
} as EscrowOrder);

let eventSeq = 0;
const nextEventId = (): string => `evt-test-${(eventSeq += 1).toString(36).padStart(6, '0')}`;

/** Build the wire event exactly as notifyLocalTransition does for a doc whose
 *  last timeline entry is `entry` (the sender's copy carries NO eventId). */
const wireEventFrom = (doc: EscrowOrder, entry: EscrowTimelineEntry, eventId = nextEventId()): EscrowEventWireV1 => ({
  type: ESCROW_EVENT_V1_TYPE,
  orderId: doc.orderId,
  eventId,
  actor: entry.actor,
  action: entry.action,
  prevState: entry.from,
  nextState: entry.to,
  stateVersion: escrowStateVersionOf({ ...doc, timeline: [...doc.timeline.slice(0, -1), { ...entry, eventId }] }),
  at: entry.at,
  ...(entry.proof ? { proof: entry.proof } : {}),
  ...(entry.basis ? { basis: entry.basis } : {}),
  ...wireAnchorFieldsOf(entry.basis),
  ...((entry.action === 'upload_payment_evidence' || entry.action === 'confirm_received')
    ? { basisMemo: wireAnchorFieldsOf(entry.basis).basisMemo ?? doc.orderId }
    : {}),
  ...(entry.action === 'confirm_received'
    ? { basisAmountCents: wireAnchorFieldsOf(entry.basis).basisAmountCents ?? doc.amountCents }
    : {}),
  ...(entry.note ? { note: entry.note } : {}),
  bootstrap: { ...doc, timeline: [...doc.timeline.slice(0, -1), { ...entry, eventId }] },
});

test('wireAnchorFieldsOf re-derives the machine gate anchors from the composed basis text', () => {
  assert.deepEqual(
    wireAnchorFieldsOf('amount=9900 cents | memo: 订单 esc-g2-001 已扫码支付 | 卖方补充说明'),
    { basisAmountCents: 9900, basisMemo: '订单 esc-g2-001 已扫码支付' },
  );
  assert.deepEqual(wireAnchorFieldsOf('amount=none cents | memo: (none)'), {});
  assert.deepEqual(wireAnchorFieldsOf('卖方申诉：未收到款项'), {}, 'non-anchor basis carries no wire fields');
  assert.deepEqual(wireAnchorFieldsOf(undefined), {});
});

/** Apply one local action on a machine and return [newDoc, lastEntry]. */
const actLocally = (
  doc: EscrowOrder,
  event: Parameters<typeof applyEscrowTransition>[1],
): [EscrowOrder, EscrowTimelineEntry] => {
  const applied = applyEscrowTransition(doc, event);
  if (applied.ok === false) throw new Error(`fixture act failed: ${applied.reason}`);
  return [applied.order, applied.order.timeline[applied.order.timeline.length - 1]];
};

const deliveryFields = (msg: EscrowEventWireV1): Partial<EscrowEventWireV1> => ({
  actor: msg.actor,
  action: msg.action,
  proof: msg.proof,
  basis: msg.basis,
  basisAmountCents: msg.basisAmountCents,
  basisMemo: msg.basisMemo,
  mutualConfirmed: msg.mutualConfirmed,
  note: msg.note,
});

/** Receiver-side projection compare: every state-bearing field must agree. */
const assertProjectionsAgree = (a: EscrowOrder, b: EscrowOrder): void => {
  assert.equal(b.state, a.state, 'state must agree');
  assert.equal(b.stateEnteredAt, a.stateEnteredAt, 'stateEnteredAt must agree');
  assert.equal(b.disputesByParty.seller, a.disputesByParty.seller, 'seller dispute counter must agree');
  assert.equal(b.disputesByParty.buyer, a.disputesByParty.buyer, 'buyer dispute counter must agree');
  assert.equal(escrowStateVersionOf(b), escrowStateVersionOf(a), 'stateVersion must agree');
  assert.equal(escrowOrderJsonHashOf(b), escrowOrderJsonHashOf(a), 'canonical hash must agree');
  const timerA = escrowActiveTimerOf(a);
  const timerB = escrowActiveTimerOf(b);
  assert.equal(timerB?.deadlineAt ?? null, timerA?.deadlineAt ?? null, 'derived deadline must agree');
  assert.equal(assertEscrowInvariants(b), true, 'receiver projection must stay inside the five invariants');
};

// ---------------------------------------------------------------------------
// 1. Wire codec
// ---------------------------------------------------------------------------

test('wire codec: all three types round-trip through encode/parse', () => {
  const doc = makeDoc();
  const [doc2, entry] = actLocally(doc, { actor: 'seller', action: 'escrow_goods', proof: HASH('a'), at: T0 + 1000 });
  const event = wireEventFrom(doc2, entry);
  const parsedEvent = parseEscrowWireMessage(encodeEscrowWireMessage(event));
  assert.ok(parsedEvent && parsedEvent.type === ESCROW_EVENT_V1_TYPE);
  assert.equal((parsedEvent as EscrowEventWireV1).eventId, event.eventId);
  assert.equal((parsedEvent as EscrowEventWireV1).stateVersion, event.stateVersion);
  assert.ok((parsedEvent as EscrowEventWireV1).bootstrap);

  const ack = {
    type: ESCROW_ACK_V1_TYPE, orderId: doc.orderId, eventId: 'evt-x', applied: true,
    appliedState: 'ITEM_ESCROWED' as const, stateVersion: 1, at: T0,
  };
  const parsedAck = parseEscrowWireMessage(encodeEscrowWireMessage(ack));
  assert.ok(parsedAck && parsedAck.type === ESCROW_ACK_V1_TYPE);
  assert.equal((parsedAck as Extract<EscrowWireMessageV1, { type: typeof ESCROW_ACK_V1_TYPE }>).appliedState, 'ITEM_ESCROWED');

  const snapshot: EscrowSnapshotWireV1 = {
    type: ESCROW_SNAPSHOT_V1_TYPE, orderId: doc.orderId,
    stateVersion: 1, orderJsonHash: HASH('b'), at: T0,
  };
  const parsedSnapshot = parseEscrowWireMessage(encodeEscrowWireMessage(snapshot));
  assert.ok(parsedSnapshot && parsedSnapshot.type === ESCROW_SNAPSHOT_V1_TYPE);
});

test('wire codec: ordinary chat text and malformed payloads are rejected, never protocol-consumed', () => {
  assert.equal(parseEscrowWireMessage('你好，这个 NFT 多少钱？'), null);
  assert.equal(parseEscrowWireMessage('{"type":"SWAP_CLAIM_V1","requestId":"x"}'), null);
  assert.equal(parseEscrowWireMessage('{"type":"ESCROW_EVENT_V1"'), null); // broken JSON
  assert.equal(parseEscrowWireMessage('{"type":"ESCROW_EVENT_V1","orderId":"esc-1"}'), null); // missing required fields
  assert.equal(parseEscrowWireMessage('{"type":"ESCROW_SNAPSHOT_V1","orderId":"esc-1","stateVersion":1,"orderJsonHash":"nothex","at":1}'), null);
  assert.equal(parseEscrowWireMessage(''), null);
  assert.equal(parseEscrowWireMessage(null), null);
});

// ---------------------------------------------------------------------------
// 2. Derived version + canonical hash (machine-local fields excluded)
// ---------------------------------------------------------------------------

test('stateVersion ignores reminder entries (machine-local noise)', () => {
  let doc = makeDoc();
  [doc] = actLocally(doc, { actor: 'seller', action: 'escrow_goods', proof: HASH('a'), at: T0 + 1000 });
  const before = escrowStateVersionOf(doc);
  doc = applyEscrowReminder(doc, 't2', '50%', T0 + 2000);
  assert.equal(escrowStateVersionOf(doc), before);
});

test('canonical hash: machine-local differences never fork the hash, real divergence does', () => {
  const sender = makeDoc();
  const [senderAfter, entry] = actLocally(sender, { actor: 'seller', action: 'escrow_goods', proof: HASH('a'), at: T0 + 1000 });
  // Receiver's copy: adopted from bootstrap — re-bound creator, re-resolved
  // party refs, cleared display names, eventId stamped onto the entry.
  const receiver = {
    ...JSON.parse(JSON.stringify(senderAfter)),
    creatorMetabotId: 33,
    parties: {
      seller: { metabotId: 7, address: ADDR_SELLER, globalMetaId: GLOBAL_SELLER },
      buyer: { metabotId: 8, address: ADDR_BUYER, globalMetaId: GLOBAL_BUYER },
      escrowAgent: { metabotId: 9, address: ADDR_AGENT },
    },
    timeline: [{ ...entry, eventId: 'evt-from-wire' }],
  } as EscrowOrder;
  assert.equal(escrowOrderJsonHashOf(receiver), escrowOrderJsonHashOf(senderAfter));
  // A genuinely different projection diverges.
  const diverged = { ...senderAfter, state: 'PAID_EVIDENCE_UPLOADED' as const };
  assert.notEqual(escrowOrderJsonHashOf(diverged), escrowOrderJsonHashOf(senderAfter));
});

// ---------------------------------------------------------------------------
// 3. Merge rules
// ---------------------------------------------------------------------------

test('cold peer adopts the bootstrap document as its first projection', () => {
  const sender = makeDoc();
  const [senderAfter, entry] = actLocally(sender, { actor: 'seller', action: 'escrow_goods', proof: HASH('a'), at: T0 + 1000 });
  const event = wireEventFrom(senderAfter, entry);
  const outcome = applyIncomingEscrowEvent(null, event, { senderAddress: ADDR_SELLER });
  assert.equal(outcome.outcome, 'bootstrap');
  if (outcome.outcome !== 'bootstrap') return;
  assert.equal(outcome.ack.applied, true);
  assert.equal(outcome.order.state, 'ITEM_ESCROWED');
  // the adopted timeline entry carries the wire eventId (dedup anchor)
  assert.equal(outcome.order.timeline[outcome.order.timeline.length - 1].eventId, event.eventId);
  assertProjectionsAgree(senderAfter, outcome.order);
});

test('cold peer without a bootstrap document is refused (cannot guess the order base)', () => {
  const doc = makeDoc();
  const [doc2, entry] = actLocally(doc, { actor: 'seller', action: 'escrow_goods', proof: HASH('a'), at: T0 + 1000 });
  const event = wireEventFrom(doc2, entry);
  delete event.bootstrap;
  const outcome = applyIncomingEscrowEvent(null, event, { senderAddress: ADDR_SELLER });
  assert.equal(outcome.outcome, 'refused');
  assert.match(outcome.ack.error ?? '', /bootstrap/);
});

test('duplicate eventId is a no-op with an idempotent applied ack', () => {
  const sender = makeDoc();
  const [senderAfter, entry] = actLocally(sender, { actor: 'seller', action: 'escrow_goods', proof: HASH('a'), at: T0 + 1000 });
  const event = wireEventFrom(senderAfter, entry, 'evt-same-1');
  const adopted = applyIncomingEscrowEvent(null, event, { senderAddress: ADDR_SELLER });
  assert.equal(adopted.outcome, 'bootstrap');
  if (adopted.outcome !== 'bootstrap') return;
  const replay = applyIncomingEscrowEvent(adopted.order, event, { senderAddress: ADDR_SELLER });
  assert.equal(replay.outcome, 'duplicate');
  if (replay.outcome !== 'duplicate') return;
  assert.equal(replay.ack.applied, true, 'duplicate still acks applied so the sender does not retry-storm');
  assert.equal(replay.order.timeline.length, adopted.order.timeline.length, 'no second timeline entry');
});

test('forged actor (transport sender ≠ claimed role) is refused with a negative record', () => {
  const sender = makeDoc();
  const [senderAfter, entry] = actLocally(sender, { actor: 'seller', action: 'escrow_goods', proof: HASH('a'), at: T0 + 1000 });
  const event = wireEventFrom(senderAfter, entry);
  // The BUYER's address ships an event claiming the SELLER acted.
  const outcome = applyIncomingEscrowEvent(senderAfter, event, { senderAddress: ADDR_BUYER });
  assert.equal(outcome.outcome, 'refused');
  if (outcome.outcome !== 'refused') return;
  assert.equal(outcome.ack.applied, false);
  assert.equal(outcome.order.state, senderAfter.state, 'forgery must not move state');
  const records = (outcome.order.negativeRecords ?? []);
  assert.equal(records.length, senderAfter.negativeRecords.length + 1, 'exactly one negative record appended');
  assert.equal(records[records.length - 1].kind, 'a2a_actor_forgery');
});

test('system events skip the role check but still pass the machine gates', () => {
  // PAID_EVIDENCE_UPLOADED → T3 expiry (system actor) applied on the receiver.
  let doc = makeDoc();
  [doc] = actLocally(doc, { actor: 'seller', action: 'escrow_goods', proof: HASH('a'), at: T0 + 1000 });
  [doc] = actLocally(doc, { actor: 'buyer', action: 'upload_payment_evidence', proof: 'receipt://mock-1', basisMemo: `memo esc-g2-001`, at: T0 + 2000 });
  const entry: EscrowTimelineEntry = { from: 'PAID_EVIDENCE_UPLOADED', to: 'DISPUTED', actor: 'system', action: 'timeout_t3_dispute', proof: 'system:timeout:t3:esc-g2-001', at: T0 + 900_000_000 };
  const event = wireEventFrom({ ...doc, timeline: [...doc.timeline, entry], state: 'DISPUTED', stateEnteredAt: entry.at }, entry);
  const outcome = applyIncomingEscrowEvent(doc, event, { senderAddress: ADDR_BUYER });
  assert.equal(outcome.outcome, 'applied');
  if (outcome.outcome !== 'applied') return;
  assert.equal(outcome.order.state, 'DISPUTED');
});

test('superseded: stale event with a prevState the machine already left is dropped', () => {
  let doc = makeDoc();
  [doc] = actLocally(doc, { actor: 'seller', action: 'escrow_goods', proof: HASH('a'), at: T0 + 1000 });
  const entryGoods = doc.timeline[doc.timeline.length - 1];
  [doc] = actLocally(doc, { actor: 'buyer', action: 'upload_payment_evidence', proof: 'receipt://mock-1', basisMemo: 'memo esc-g2-001', at: T0 + 2000 });
  // The OLD goods event (v1) replayed after the receiver already sits at v2.
  const event = wireEventFrom({ ...doc, timeline: [entryGoods], state: 'ITEM_ESCROWED', stateEnteredAt: entryGoods.at }, entryGoods);
  const outcome = applyIncomingEscrowEvent(doc, event, { senderAddress: ADDR_SELLER });
  assert.equal(outcome.outcome, 'superseded');
  if (outcome.outcome !== 'superseded') return;
  assert.equal(outcome.ack.applied, false);
  assert.equal(escrowStateVersionOf(outcome.order), escrowStateVersionOf(doc));
});

test('forward gap is buffered until the predecessor closes it', () => {
  let doc = makeDoc();
  [doc] = actLocally(doc, { actor: 'seller', action: 'escrow_goods', proof: HASH('a'), at: T0 + 1000 });
  const afterGoods = doc;
  const [afterPaid, entryPaid] = actLocally(afterGoods, { actor: 'buyer', action: 'upload_payment_evidence', proof: 'receipt://mock-1', basisMemo: 'memo esc-g2-001', at: T0 + 2000 });
  const [afterConfirmed, entryConfirmed] = actLocally(afterPaid, { actor: 'seller', action: 'confirm_received', proof: 'ref://mock-check', basisAmountCents: 9900, basisMemo: 'esc-g2-001', basis: 'amount=9900 cents | memo: esc-g2-001', at: T0 + 3000 });

  // Receiver holds v1; the v3 confirm event arrives FIRST (gap v2 missing).
  const adopted = applyIncomingEscrowEvent(null, wireEventFrom(afterGoods, afterGoods.timeline[afterGoods.timeline.length - 1]), { senderAddress: ADDR_SELLER });
  assert.equal(adopted.outcome, 'bootstrap');
  if (adopted.outcome !== 'bootstrap') return;
  const buffered = applyIncomingEscrowEvent(adopted.order, wireEventFrom(afterConfirmed, entryConfirmed), { senderAddress: ADDR_SELLER });
  assert.equal(buffered.outcome, 'buffered', 'v3 cannot apply over v1 — held for replay');

  // v2 arrives → applies, and the buffered v3 replays to completion.
  const appliedPaid = applyIncomingEscrowEvent(adopted.order, wireEventFrom(afterPaid, entryPaid), { senderAddress: ADDR_BUYER });
  assert.equal(appliedPaid.outcome, 'applied');
  if (appliedPaid.outcome !== 'applied') return;
  const replayed = applyIncomingEscrowEvent(appliedPaid.order, wireEventFrom(afterConfirmed, entryConfirmed), { senderAddress: ADDR_SELLER });
  assert.equal(replayed.outcome, 'applied');
  if (replayed.outcome !== 'applied') return;
  assertProjectionsAgree(afterConfirmed, replayed.order);
});

test('forward-only: a matching prev state with a stale version cannot rewind', () => {
  let doc = makeDoc();
  [doc] = actLocally(doc, { actor: 'seller', action: 'escrow_goods', proof: HASH('a'), at: T0 + 1000 });
  [doc] = actLocally(doc, { actor: 'buyer', action: 'upload_payment_evidence', proof: 'receipt://mock-1', basisMemo: 'memo esc-g2-001', at: T0 + 2000 });
  [doc] = actLocally(doc, { actor: 'seller', action: 'record_note', note: '调证：等待买方补充凭证', at: T0 + 3000 });
  // An OLD record_note (version 1 behind) replayed from a rogue relay.
  const stale: EscrowEventWireV1 = {
    type: ESCROW_EVENT_V1_TYPE, orderId: doc.orderId, eventId: 'evt-stale-note',
    actor: 'seller', action: 'record_note', prevState: 'PAID_EVIDENCE_UPLOADED', nextState: 'PAID_EVIDENCE_UPLOADED',
    stateVersion: escrowStateVersionOf(doc) - 1, at: T0 + 2500, note: '旧回放',
  };
  const outcome = applyIncomingEscrowEvent(doc, stale, { senderAddress: ADDR_SELLER });
  assert.equal(outcome.outcome, 'superseded', 'a rewind replay must be dropped even when prev matches');
});

test('machine-refused event surfaces the machine reason and changes nothing', () => {
  let doc = makeDoc();
  [doc] = actLocally(doc, { actor: 'seller', action: 'escrow_goods', proof: HASH('a'), at: T0 + 1000 });
  const bad: EscrowEventWireV1 = {
    type: ESCROW_EVENT_V1_TYPE, orderId: doc.orderId, eventId: 'evt-bad-1',
    actor: 'buyer', action: 'upload_payment_evidence', prevState: 'ITEM_ESCROWED', nextState: 'PAID_EVIDENCE_UPLOADED',
    stateVersion: escrowStateVersionOf(doc) + 1, at: T0 + 2000,
    // missing basisMemo → the machine's memo gate refuses
  };
  const outcome = applyIncomingEscrowEvent(doc, bad, { senderAddress: ADDR_BUYER });
  assert.equal(outcome.outcome, 'refused');
  if (outcome.outcome !== 'refused') return;
  assert.match(outcome.ack.error ?? '', /machine refused/);
  assert.equal(outcome.order, doc, 'state untouched');
});

test('wire/derived nextState mismatch is refused (fabricated destination)', () => {
  let doc = makeDoc();
  [doc] = actLocally(doc, { actor: 'seller', action: 'escrow_goods', proof: HASH('a'), at: T0 + 1000 });
  const forged: EscrowEventWireV1 = {
    type: ESCROW_EVENT_V1_TYPE, orderId: doc.orderId, eventId: 'evt-forged-dest',
    actor: 'buyer', action: 'upload_payment_evidence', prevState: 'ITEM_ESCROWED',
    nextState: 'RELEASED', // the machine derives PAID_EVIDENCE_UPLOADED — mismatch
    stateVersion: escrowStateVersionOf(doc) + 1, at: T0 + 2000,
    proof: 'receipt://mock-1', basisMemo: 'memo esc-g2-001',
  };
  const outcome = applyIncomingEscrowEvent(doc, forged, { senderAddress: ADDR_BUYER });
  assert.equal(outcome.outcome, 'refused');
  if (outcome.outcome !== 'refused') return;
  assert.match(outcome.ack.error ?? '', /wire\/derived mismatch/);
  assert.equal(outcome.order, doc);
});

// ---------------------------------------------------------------------------
// 4. Snapshot reconciliation
// ---------------------------------------------------------------------------

test('snapshot verdicts: match / peer_stale / local_stale / fork', () => {
  let doc = makeDoc();
  [doc] = actLocally(doc, { actor: 'seller', action: 'escrow_goods', proof: HASH('a'), at: T0 + 1000 });
  const snapshotOf = (order: EscrowOrder): EscrowSnapshotWireV1 => ({
    type: ESCROW_SNAPSHOT_V1_TYPE, orderId: order.orderId,
    stateVersion: escrowStateVersionOf(order), orderJsonHash: escrowOrderJsonHashOf(order), at: T0 + 5000,
  });
  assert.equal(evaluateIncomingEscrowSnapshot(doc, snapshotOf(doc))?.verdict, 'match');
  assert.equal(evaluateIncomingEscrowSnapshot(doc, { ...snapshotOf(doc), stateVersion: 0, orderJsonHash: HASH('c') })?.verdict, 'peer_stale');
  assert.equal(evaluateIncomingEscrowSnapshot(doc, { ...snapshotOf(doc), stateVersion: 9, orderJsonHash: HASH('c') })?.verdict, 'local_stale');
  assert.equal(evaluateIncomingEscrowSnapshot(doc, { ...snapshotOf(doc), orderJsonHash: HASH('d') })?.verdict, 'fork');
  assert.equal(evaluateIncomingEscrowSnapshot(null, snapshotOf(doc)), null, 'unknown order ignores snapshots');
});

// ---------------------------------------------------------------------------
// 5. Two-machine convergence incl. timeout + dispute branches
// ---------------------------------------------------------------------------

test('two honest machines converge on every branch, including T3 timeout and dispute', () => {
  // Machine A (seller bot) is the ledger of record; machine B applies every
  // event A ships. B never sees A's local machine and vice versa.
  let a = makeDoc();
  let b: EscrowOrder | null = null;

  const deliver = (msg: EscrowEventWireV1, senderAddress: string): void => {
    const outcome = applyIncomingEscrowEvent(b, msg, { senderAddress });
    assert.notEqual(outcome.outcome, 'refused', `delivery must not be refused: ${outcome.outcome}`);
    assert.notEqual(outcome.outcome, 'buffered', 'single-threaded delivery must never buffer');
    if (outcome.outcome === 'bootstrap' || outcome.outcome === 'applied') b = outcome.order;
    // 'superseded' is the legitimate no-op (both machines derived the same
    // timeout independently — see step 3).
  };

  // 1) escrow_goods (seller, hash proof — mock goods, no chain leg)
  [a] = actLocally(a, { actor: 'seller', action: 'escrow_goods', proof: HASH('a'), at: T0 + 1000 });
  deliver(wireEventFrom(a, a.timeline[a.timeline.length - 1]), ADDR_SELLER);
  assertProjectionsAgree(a, b as EscrowOrder);

  // 2) upload_payment_evidence (buyer; memo embeds orderId)
  [a] = actLocally(a, { actor: 'buyer', action: 'upload_payment_evidence', proof: 'receipt://mock-1', basisMemo: '订单 esc-g2-001 已扫码支付', at: T0 + 2000 });
  deliver(wireEventFrom(a, a.timeline[a.timeline.length - 1]), ADDR_BUYER);
  assertProjectionsAgree(a, b as EscrowOrder);

  // 3) T3 timeout on machine B first (B's escrow_tick fires before A's) —
  //    B derives it locally, A receives the SYSTEM event.
  const bBeforeTimeout = b as EscrowOrder;
  [b] = actLocally(bBeforeTimeout, { actor: 'system', action: 'timeout_t3_dispute', proof: 'system:timeout:t3:esc-g2-001', note: 'T3 到期：卖方未确认 → 转仲裁', at: T0 + 900_000_000 });
  [a] = actLocally(a, { actor: 'system', action: 'timeout_t3_dispute', proof: 'system:timeout:t3:esc-g2-001', note: 'T3 到期：卖方未确认 → 转仲裁', at: T0 + 900_000_000 });
  deliver(wireEventFrom(b as EscrowOrder, (b as EscrowOrder).timeline[(b as EscrowOrder).timeline.length - 1]), ADDR_BUYER);
  assertProjectionsAgree(a, b as EscrowOrder);

  // 4) dispute_open by the seller on A — synced to B; dispute counters agree.
  [a] = actLocally(a, { actor: 'seller', action: 'dispute_open', basis: '卖方申诉：未收到款项', note: '申诉证据 #1', at: T0 + 901_000_000 });
  deliver(wireEventFrom(a, a.timeline[a.timeline.length - 1]), ADDR_SELLER);
  assertProjectionsAgree(a, b as EscrowOrder);
  assert.equal((b as EscrowOrder).disputesByParty.seller, 1);
  assert.equal(a.state, 'DISPUTED');

  // 5) ruling_rollback (escrow_agent, mock return hash) — both converge to
  //    the terminal REFUND_ROLLED_BACK; negative records agree.
  [a] = actLocally(a, { actor: 'escrow_agent', action: 'ruling_rollback', proof: HASH('e'), basis: '调证：买方付款未到账，货退卖方', at: T0 + 902_000_000 });
  deliver(wireEventFrom(a, a.timeline[a.timeline.length - 1]), ADDR_AGENT);
  assertProjectionsAgree(a, b as EscrowOrder);
  assert.equal((b as EscrowOrder).state, 'REFUND_ROLLED_BACK');
  assert.equal((b as EscrowOrder).negativeRecords.length, a.negativeRecords.length);

  // 6) zero funds flow on BOTH projections, end to end.
  assert.equal(assertZeroFundsFlow(a), true);
  assert.equal(assertZeroFundsFlow(b as EscrowOrder), true);
});

// ---------------------------------------------------------------------------
// 6. EscrowA2ASyncService class (fake store + captured sends)
// ---------------------------------------------------------------------------

interface FakeStoreState {
  byId: Map<string, { payload: EscrowOrder }>;
  upserts: Array<{ orderId: string; metabotId: number; version: number }>;
}

const makeService = () => {
  const fake: FakeStoreState = { byId: new Map(), upserts: [] };
  const sent: Array<{ metabotId: number; toGlobalMetaId: string; msg: EscrowWireMessageV1 }> = [];
  const store = {
    get: (id: string) => fake.byId.get(id) ?? null,
    upsertProjection: (order: EscrowOrder, metabotId: number) => {
      fake.upserts.push({ orderId: order.orderId, metabotId, version: escrowStateVersionOf(order) });
      fake.byId.set(order.orderId, { payload: order });
      return { ok: true as const, row: { payload: order } as never };
    },
  };
  const service = new EscrowA2ASyncService({
    orders: store as never,
    sendWireMessage: async (input) => {
      sent.push({ ...input, msg: parseEscrowWireMessage(input.content) as EscrowWireMessageV1 });
      return { txid: 'f'.repeat(64) };
    },
    resolveMetabotGlobalMetaId: (metabotId) => (metabotId === 2 ? GLOBAL_SELLER : metabotId === 3 ? GLOBAL_BUYER : null),
    now: () => T0 + 9_000_000,
  });
  return { service, sent, fake };
};

test('notifyLocalTransition ships the event to every RESOLVABLE counterparty with bootstrap + version', async () => {
  const { service, sent } = makeService();
  let doc = makeDoc();
  [doc] = actLocally(doc, { actor: 'seller', action: 'escrow_goods', proof: HASH('a'), at: T0 + 1000 });
  await service.notifyLocalTransition(doc as never, 2);
  // seller announces to buyer (agent's party ref carries no globalMetaId and
  // resolves to none on the fake roster → skipped, never silently dropped to
  // a guessed address)
  assert.equal(sent.length, 1);
  assert.equal(sent[0].metabotId, 2);
  assert.equal(sent[0].toGlobalMetaId, GLOBAL_BUYER);
  assert.equal(sent[0].msg?.type, ESCROW_EVENT_V1_TYPE);
  const event = sent[0].msg as EscrowEventWireV1;
  assert.match(event.eventId, /^evt-/);
  assert.equal(event.actor, 'seller');
  assert.equal(event.prevState, 'CREATED');
  assert.equal(event.nextState, 'ITEM_ESCROWED');
  assert.equal(event.stateVersion, 1);
  assert.ok(event.bootstrap, 'bootstrap rides the event');
  assert.equal(event.bootstrap?.timeline[event.bootstrap.timeline.length - 1].eventId, event.eventId);
});

test('handleIncomingWireMessage: bootstrap + ack + duplicate replay (class level)', async () => {
  const { service, sent, fake } = makeService();
  let doc = makeDoc();
  [doc] = actLocally(doc, { actor: 'seller', action: 'escrow_goods', proof: HASH('a'), at: T0 + 1000 });
  const event = wireEventFrom(doc, doc.timeline[doc.timeline.length - 1]);

  const first = await service.handleIncomingWireMessage({ metabotId: 3, fromGlobalMetaId: GLOBAL_SELLER, plaintext: encodeEscrowWireMessage(event) });
  assert.equal(first.handled, true);
  assert.equal(first.outcome, 'bootstrap');
  assert.equal(fake.byId.get(doc.orderId)?.payload.state, 'ITEM_ESCROWED');
  // ack routed back to the sender's globalMetaId
  const ack = sent.find((send) => send.msg?.type === ESCROW_ACK_V1_TYPE);
  assert.ok(ack);
  assert.equal(ack.toGlobalMetaId, GLOBAL_SELLER);
  assert.equal((ack.msg as Extract<EscrowWireMessageV1, { type: typeof ESCROW_ACK_V1_TYPE }>).eventId, event.eventId);
  assert.equal((ack.msg as Extract<EscrowWireMessageV1, { type: typeof ESCROW_ACK_V1_TYPE }>).applied, true);

  // replay the identical event — duplicate, idempotent, no second entry
  const replay = await service.handleIncomingWireMessage({ metabotId: 3, fromGlobalMetaId: GLOBAL_SELLER, plaintext: encodeEscrowWireMessage(event) });
  assert.equal(replay.outcome, 'duplicate');
  assert.equal(fake.byId.get(doc.orderId)?.payload.timeline.length, 1);
});

test('handleIncomingWireMessage: forged actor consumes the message but records the forgery', async () => {
  const { service, sent, fake } = makeService();
  let doc = makeDoc();
  [doc] = actLocally(doc, { actor: 'seller', action: 'escrow_goods', proof: HASH('a'), at: T0 + 1000 });
  const adopted = applyIncomingEscrowEvent(null, wireEventFrom(doc, doc.timeline[doc.timeline.length - 1]), { senderAddress: ADDR_SELLER });
  if (adopted.outcome !== 'bootstrap') throw new Error('fixture adopt failed');
  fake.byId.set(doc.orderId, { payload: adopted.order });

  const [doc2, entry2] = actLocally(adopted.order, { actor: 'buyer', action: 'upload_payment_evidence', proof: 'receipt://mock-1', basisMemo: 'memo esc-g2-001', at: T0 + 2000 });
  void doc2;
  const forged = wireEventFrom(adopted.order, entry2); // claims buyer acted
  // ...but ships from the SELLER's globalMetaId (the roles say buyer is the buyer address)
  const handled = await service.handleIncomingWireMessage({ metabotId: 3, fromGlobalMetaId: GLOBAL_SELLER, plaintext: encodeEscrowWireMessage(forged) });
  assert.equal(handled.handled, true, 'escrow wire messages are protocol consumes even when refused');
  assert.equal(handled.outcome, 'refused');
  const stored = fake.byId.get(doc.orderId)?.payload;
  assert.equal(stored?.state, 'ITEM_ESCROWED', 'state untouched');
  const records = stored?.negativeRecords ?? [];
  assert.equal(records[records.length - 1]?.kind, 'a2a_actor_forgery');
  assert.equal(
    sent.filter((send) => send.msg?.type === ESCROW_ACK_V1_TYPE).length,
    0,
    'refused events must not send an on-chain ACK',
  );
});

test('handleIncomingWireMessage: forged bootstrap from an unauthenticated sender is refused without ACK', async () => {
  const { service, sent, fake } = makeService();
  let doc = makeDoc();
  [doc] = actLocally(doc, { actor: 'seller', action: 'escrow_goods', proof: HASH('a'), at: T0 + 1000 });
  const event = wireEventFrom(doc, doc.timeline[doc.timeline.length - 1]);
  // The buyer's globalMetaId ships a bootstrap claiming the seller acted as seller.
  const handled = await service.handleIncomingWireMessage({ metabotId: 3, fromGlobalMetaId: GLOBAL_BUYER, plaintext: encodeEscrowWireMessage(event) });
  assert.equal(handled.handled, true);
  assert.equal(handled.outcome, 'refused');
  assert.equal(fake.byId.get(doc.orderId), undefined, 'forged bootstrap must not create a projection');
  assert.equal(sent.filter((send) => send.msg?.type === ESCROW_ACK_V1_TYPE).length, 0);
});

test('handleIncomingWireMessage: malformed bootstrap is refused without persisting or throwing', async () => {
  const { service, sent, fake } = makeService();
  let doc = makeDoc();
  [doc] = actLocally(doc, { actor: 'seller', action: 'escrow_goods', proof: HASH('a'), at: T0 + 1000 });
  const event = wireEventFrom(doc, doc.timeline[doc.timeline.length - 1]);
  // Minimal bootstrap missing roles/goodsKind (the old validation accepted this).
  event.bootstrap = { orderId: doc.orderId, timeline: [...doc.timeline], state: doc.state, stateEnteredAt: doc.stateEnteredAt } as never;
  const handled = await service.handleIncomingWireMessage({ metabotId: 3, fromGlobalMetaId: GLOBAL_SELLER, plaintext: encodeEscrowWireMessage(event) });
  assert.equal(handled.handled, true);
  assert.equal(handled.outcome, 'refused');
  assert.equal(fake.byId.get(doc.orderId), undefined);
  assert.equal(sent.filter((send) => send.msg?.type === ESCROW_ACK_V1_TYPE).length, 0);
});

test('handleIncomingWireMessage: snapshot fork from a non-party cannot force DISPUTED', async () => {
  const { service, sent, fake } = makeService();
  let doc = makeDoc();
  [doc] = actLocally(doc, { actor: 'seller', action: 'escrow_goods', proof: HASH('a'), at: T0 + 1000 });
  [doc] = actLocally(doc, { actor: 'buyer', action: 'upload_payment_evidence', proof: 'receipt://mock-1', basisMemo: 'memo esc-g2-001', at: T0 + 2000 });
  const localDoc = {
    ...doc,
    creatorMetabotId: 3,
    parties: { ...doc.parties, buyer: { ...doc.parties.buyer, metabotId: 3 } },
  } as EscrowOrder;
  fake.byId.set(doc.orderId, { payload: localDoc });
  const outsider = makeAddress('g2-outsider');
  const outsiderGlobal = convertToGlobalMetaId(outsider);
  const fork: EscrowSnapshotWireV1 = {
    type: ESCROW_SNAPSHOT_V1_TYPE, orderId: doc.orderId,
    stateVersion: escrowStateVersionOf(localDoc), orderJsonHash: HASH('d'), at: T0 + 3000,
  };
  const handled = await service.handleIncomingWireMessage({ metabotId: 3, fromGlobalMetaId: outsiderGlobal, plaintext: encodeEscrowWireMessage(fork) });
  assert.equal(handled.handled, true);
  assert.equal(handled.outcome, 'snapshot_unauthorized');
  assert.equal(fake.byId.get(doc.orderId)?.payload.state, 'PAID_EVIDENCE_UPLOADED', 'state must not move to DISPUTED');
  assert.equal(sent.filter((send) => send.msg?.type === ESCROW_EVENT_V1_TYPE).length, 0);
});

test('handleIncomingWireMessage: inbound event flood from one peer is rate-limited', async () => {
  const { service, sent, fake } = makeService();
  let doc = makeDoc();
  [doc] = actLocally(doc, { actor: 'seller', action: 'escrow_goods', proof: HASH('a'), at: T0 + 1000 });
  const event = wireEventFrom(doc, doc.timeline[doc.timeline.length - 1]);
  const payload = encodeEscrowWireMessage(event);
  let limited = 0;
  for (let i = 0; i < 40; i += 1) {
    const res = await service.handleIncomingWireMessage({ metabotId: 3, fromGlobalMetaId: GLOBAL_SELLER, plaintext: payload });
    if (res.outcome === 'rate_limited') limited += 1;
  }
  assert.ok(limited > 0, 'a peer flooding escrow events must hit the rate limit');
  assert.ok(fake.byId.get(doc.orderId), 'first events still bootstrap the projection');
  assert.ok(sent.length <= 40, 'rate-limited messages never trigger extra sends');
});

test('handleIncomingWireMessage: out-of-order delivery buffers then replays in at-order', async () => {
  const { service, sent, fake } = makeService();
  let doc = makeDoc();
  [doc] = actLocally(doc, { actor: 'seller', action: 'escrow_goods', proof: HASH('a'), at: T0 + 1000 });
  const afterGoods = doc;
  const [afterPaid, entryPaid] = actLocally(afterGoods, { actor: 'buyer', action: 'upload_payment_evidence', proof: 'receipt://mock-1', basisMemo: 'memo esc-g2-001', at: T0 + 2000 });
  const [afterConfirmed, entryConfirmed] = actLocally(afterPaid, { actor: 'seller', action: 'confirm_received', proof: 'ref://mock-check', basisAmountCents: 9900, basisMemo: 'esc-g2-001', basis: 'amount=9900 cents | memo: esc-g2-001', at: T0 + 3000 });

  // v1 adopts the bootstrap; the receiver sits at ITEM_ESCROWED v1.
  const first = await service.handleIncomingWireMessage({ metabotId: 3, fromGlobalMetaId: GLOBAL_SELLER, plaintext: encodeEscrowWireMessage(wireEventFrom(afterGoods, afterGoods.timeline[afterGoods.timeline.length - 1])) });
  assert.equal(first.outcome, 'bootstrap');

  // v3 confirm arrives before v2 payment → buffered (gap), never persisted.
  const third = await service.handleIncomingWireMessage({ metabotId: 3, fromGlobalMetaId: GLOBAL_SELLER, plaintext: encodeEscrowWireMessage(wireEventFrom(afterConfirmed, entryConfirmed)) });
  assert.equal(third.outcome, 'buffered');
  assert.equal(fake.byId.get(doc.orderId)?.payload.state, 'ITEM_ESCROWED', 'buffered events never persist');

  // v2 closes the gap → applied, and the buffered v3 replays to completion.
  const second = await service.handleIncomingWireMessage({ metabotId: 3, fromGlobalMetaId: GLOBAL_BUYER, plaintext: encodeEscrowWireMessage(wireEventFrom(afterPaid, entryPaid)) });
  assert.equal(second.outcome, 'applied');
  const stored = fake.byId.get(doc.orderId)?.payload;
  assert.equal(stored?.state, 'SELLER_CONFIRMED', 'buffered event replayed to completion');
  assert.equal(stored?.timeline.length, 3);
  // acks: one per non-buffered delivery (bootstrap + payment + replayed confirm)
  const acks = sent.filter((send) => send.msg?.type === ESCROW_ACK_V1_TYPE);
  assert.equal(acks.length, 3);
});

test('handleIncomingWireMessage: snapshot fork routes the machine dispute_open (class level)', async () => {
  const { service, sent, fake } = makeService();
  let doc = makeDoc();
  [doc] = actLocally(doc, { actor: 'seller', action: 'escrow_goods', proof: HASH('a'), at: T0 + 1000 });
  [doc] = actLocally(doc, { actor: 'buyer', action: 'upload_payment_evidence', proof: 'receipt://mock-1', basisMemo: 'memo esc-g2-001', at: T0 + 2000 });
  // The local machine (buyer bot id 3) is a party → it may dispute.
  const localDoc = {
    ...doc,
    creatorMetabotId: 3,
    parties: { ...doc.parties, buyer: { ...doc.parties.buyer, metabotId: 3 } },
  } as EscrowOrder;
  fake.byId.set(doc.orderId, { payload: localDoc });
  const fork: EscrowSnapshotWireV1 = {
    type: ESCROW_SNAPSHOT_V1_TYPE, orderId: doc.orderId,
    stateVersion: escrowStateVersionOf(localDoc), orderJsonHash: HASH('d'), at: T0 + 3000,
  };
  const handled = await service.handleIncomingWireMessage({ metabotId: 3, fromGlobalMetaId: GLOBAL_SELLER, plaintext: encodeEscrowWireMessage(fork) });
  assert.equal(handled.outcome, 'fork_disputed');
  const stored = fake.byId.get(doc.orderId)?.payload;
  assert.equal(stored?.state, 'DISPUTED', 'the machine route (dispute_open), not a hand-written write');
  const records = stored?.negativeRecords ?? [];
  assert.equal(records[records.length - 1]?.kind, 'state_fork');
  assert.equal(stored?.disputesByParty.buyer, 1);
  // the dispute itself was announced to the counterparties
  const disputeEvent = sent.find((send) => {
    const msg = send.msg;
    return msg?.type === ESCROW_EVENT_V1_TYPE && (msg as EscrowEventWireV1).action === 'dispute_open';
  });
  assert.ok(disputeEvent, 'the dispute move must sync to the counterparties');
});

test('non-escrow plaintext falls through the interceptor (never consumed)', async () => {
  const { service } = makeService();
  const handled = await service.handleIncomingWireMessage({ metabotId: 3, fromGlobalMetaId: GLOBAL_SELLER, plaintext: '普通聊天文本' });
  assert.equal(handled.handled, false);
});
