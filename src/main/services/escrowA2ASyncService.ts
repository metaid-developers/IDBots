/**
 * escrowA2ASyncService — G2 cross-machine escrow order sync (the WS-F Phase 2
 * REQ-F-01 minimal two-party slice: buyer × seller, no guarantor daemon).
 *
 * Problem: escrow orders live only in the LOCAL escrow_orders SQLite table —
 * the two parties on different machines cannot advance the same order. This
 * service syncs every state move between the parties over the EXISTING
 * /protocols/simplemsg encrypted private-chat channel (privateChatDaemon),
 * keeping each machine's escrow_orders row as a PROJECTION of the same
 * order document (docs/nft-commerce-loop/60-ws-f-fiat-escrow-phase2.md §二).
 *
 * Wire minimal set (three message types, JSON over simplemsg plaintext):
 *   ESCROW_EVENT_V1    one applied state move (machine actor + action + proof),
 *                      carrying the sender's stamped order document as
 *                      `bootstrap` so a peer that has never seen the order can
 *                      adopt the projection directly;
 *   ESCROW_ACK_V1      the receiver's per-event receipt (applied / refused +
 *                      resulting state), idempotent for duplicate events;
 *   ESCROW_SNAPSHOT_V1 reconciliation digest {stateVersion, orderJsonHash} —
 *                      never drives state; a version-equal hash mismatch is a
 *                      FORK and drives the machine's own dispute_open.
 *
 * Merge rules (all derived from the order document itself — no extra ledger,
 * restart-safe, both machines converge byte-identically on every state-bearing
 * field):
 *   - eventId idempotency: a wire eventId is stamped onto the applied timeline
 *     entry; a replay of the same eventId is a no-op + idempotent ack;
 *   - state only moves forward: an event whose prevState no longer matches the
 *     local state and whose stateVersion ≤ the local version is superseded —
 *     dropped with a refused ack (except machine-legit re-entry like
 *     record_note, which the machine itself gates);
 *   - out-of-order buffering: a forward event arriving before its predecessor
 *     is buffered per order and replayed in `at` order once the gap closes;
 *   - actor authenticity: the transport sender address (offline-derived from
 *     the simplemsg fromGlobalMetaId) must equal the claimed actor's role
 *     address — a mismatch is a forgery attempt, refused with a negative
 *     record, state untouched;
 *   - fork → dispute: equal stateVersion with different canonical hashes means
 *     the two projections genuinely diverged — the receiver applies the
 *     machine's own dispute_open (never a hand-written state write) and
 *     records a state_fork negative record.
 *
 * Zero-funds-flow red line preserved: this service moves NO money and NO
 * goods. It only replicates state-machine events (the machine's own gates
 * re-run on every side), and the wire hash canonicalization is pure. Chain
 * cost = the simplemsg pins themselves (routed through the host's
 * chain-write budget by the main-process wiring).
 *
 * DOM-free, no electron imports: the merge core is exported as pure
 * functions for tsx unit tests; the side-effectful wrapper (store + sends)
 * is the EscrowA2ASyncService class wired in main.ts.
 */

import { createHash, randomBytes } from 'node:crypto';
import {
  ESCROW_ACTIONS,
  ESCROW_ACTORS,
  ESCROW_STATES,
  applyEscrowTransition,
  escrowActiveTimerOf,
  type EscrowAction,
  type EscrowActor,
  type EscrowOrder,
  type EscrowState,
  type EscrowTimelineEntry,
} from '../libs/escrowOrderStateMachine';
import type { EscrowOrderDocument, EscrowPartyRef } from '../libs/escrowAgentTools';
import type { EscrowOrderRow } from './escrowOrderStore';
import { convertGlobalMetaIdToAddresses } from './globalMetaid';

// ---------------------------------------------------------------------------
// Wire message minimal set (v1)
// ---------------------------------------------------------------------------

export const ESCROW_EVENT_V1_TYPE = 'ESCROW_EVENT_V1';
export const ESCROW_ACK_V1_TYPE = 'ESCROW_ACK_V1';
export const ESCROW_SNAPSHOT_V1_TYPE = 'ESCROW_SNAPSHOT_V1';
const ESCROW_WIRE_TYPES = new Set([ESCROW_EVENT_V1_TYPE, ESCROW_ACK_V1_TYPE, ESCROW_SNAPSHOT_V1_TYPE]);

/** One applied state move, broadcast to the counterparty/parties. */
export interface EscrowEventWireV1 {
  type: typeof ESCROW_EVENT_V1_TYPE;
  orderId: string;
  /** Unique per state move; stamped onto the applied timeline entry for dedup. */
  eventId: string;
  actor: EscrowActor;
  action: EscrowAction;
  /** Sender's state before the move — the out-of-order gate on the receiver. */
  prevState: EscrowState;
  /** Sender's state after the move — cross-checked against the machine result. */
  nextState: EscrowState;
  /** Sender's escrowStateVersionOf AFTER the move. */
  stateVersion: number;
  at: number;
  proof?: string;
  basis?: string;
  basisAmountCents?: number;
  basisMemo?: string;
  mutualConfirmed?: boolean;
  note?: string;
  /**
   * The sender's full stamped order document AS OF this event (last entry
   * carries eventId) — a peer without a local row adopts it as its first
   * projection instead of guessing the order base (kind/amount/roles/timers).
   */
  bootstrap?: EscrowOrder;
}

/** Per-event receipt. applied=false + error tells the sender it was refused. */
export interface EscrowAckWireV1 {
  type: typeof ESCROW_ACK_V1_TYPE;
  orderId: string;
  eventId: string;
  applied: boolean;
  appliedState: EscrowState | null;
  stateVersion: number | null;
  at: number;
  error?: string;
}

/** Reconciliation digest only — never drives state (design doc §4). */
export interface EscrowSnapshotWireV1 {
  type: typeof ESCROW_SNAPSHOT_V1_TYPE;
  orderId: string;
  stateVersion: number;
  orderJsonHash: string;
  at: number;
}

export type EscrowWireMessageV1 = EscrowEventWireV1 | EscrowAckWireV1 | EscrowSnapshotWireV1;

const isNonEmptyString = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;

/**
 * Parse one inbound plaintext as an escrow wire message. Returns null for
 * anything that is not one of the three escrow types (ordinary chat text,
 * other protocols) — the privateChatDaemon interceptor calls this first and
 * falls through to the chat pipeline on null.
 */
export function parseEscrowWireMessage(plaintext: string | null | undefined): EscrowWireMessageV1 | null {
  // cheap prefilter before the JSON.parse: our encoder always leads with the
  // quoted type string, so a plain chat sentence can never pay the parse cost.
  if (!plaintext || !plaintext.includes('"ESCROW_')) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(plaintext);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  if (typeof obj.type !== 'string' || !ESCROW_WIRE_TYPES.has(obj.type)) return null;
  if (!isNonEmptyString(obj.orderId)) return null;
  const at = typeof obj.at === 'number' && Number.isFinite(obj.at) ? obj.at : null;
  if (at == null) return null;
  const base = { type: obj.type as EscrowWireMessageV1['type'], orderId: obj.orderId, at };
  if (obj.type === ESCROW_ACK_V1_TYPE) {
    if (!isNonEmptyString(obj.eventId) || typeof obj.applied !== 'boolean') return null;
    return {
      ...base,
      type: ESCROW_ACK_V1_TYPE,
      eventId: obj.eventId,
      applied: obj.applied,
      appliedState: isNonEmptyString(obj.appliedState) ? (obj.appliedState as EscrowState) : null,
      stateVersion: typeof obj.stateVersion === 'number' && Number.isFinite(obj.stateVersion) ? obj.stateVersion : null,
      ...(isNonEmptyString(obj.error) ? { error: obj.error } : {}),
    } as EscrowAckWireV1;
  }
  if (obj.type === ESCROW_SNAPSHOT_V1_TYPE) {
    if (typeof obj.stateVersion !== 'number' || !Number.isInteger(obj.stateVersion) || obj.stateVersion < 0) return null;
    if (!isNonEmptyString(obj.orderJsonHash) || !/^[0-9a-f]{64}$/.test(obj.orderJsonHash)) return null;
    return { ...base, type: ESCROW_SNAPSHOT_V1_TYPE, stateVersion: obj.stateVersion, orderJsonHash: obj.orderJsonHash } as EscrowSnapshotWireV1;
  }
  // ESCROW_EVENT_V1
  if (!isNonEmptyString(obj.eventId)) return null;
  if (!isNonEmptyString(obj.actor) || !isNonEmptyString(obj.action)) return null;
  if (!isNonEmptyString(obj.prevState) || !isNonEmptyString(obj.nextState)) return null;
  if (typeof obj.stateVersion !== 'number' || !Number.isInteger(obj.stateVersion) || obj.stateVersion < 0) return null;
  return {
    type: ESCROW_EVENT_V1_TYPE,
    orderId: obj.orderId,
    eventId: obj.eventId,
    actor: obj.actor as EscrowActor,
    action: obj.action as EscrowAction,
    prevState: obj.prevState as EscrowState,
    nextState: obj.nextState as EscrowState,
    stateVersion: obj.stateVersion,
    at,
    ...(isNonEmptyString(obj.proof) ? { proof: obj.proof } : {}),
    ...(isNonEmptyString(obj.basis) ? { basis: obj.basis } : {}),
    ...(typeof obj.basisAmountCents === 'number' ? { basisAmountCents: obj.basisAmountCents } : {}),
    ...(isNonEmptyString(obj.basisMemo) ? { basisMemo: obj.basisMemo } : {}),
    ...(obj.mutualConfirmed === true ? { mutualConfirmed: true } : {}),
    ...(isNonEmptyString(obj.note) ? { note: obj.note } : {}),
    ...(obj.bootstrap && typeof obj.bootstrap === 'object' && !Array.isArray(obj.bootstrap)
      ? { bootstrap: obj.bootstrap as EscrowOrder }
      : {}),
  };
}

export const encodeEscrowWireMessage = (msg: EscrowWireMessageV1): string => JSON.stringify(msg);

// ---------------------------------------------------------------------------
// Version + canonical hash (both sides derive them independently)
// ---------------------------------------------------------------------------

/**
 * The sync version of an order: the number of NON-reminder timeline entries.
 * Every applied event appends exactly one, reminders are machine-local noise,
 * so two honest projections always agree — derivable, never stored, never
 * drifted.
 */
export const escrowStateVersionOf = (order: EscrowOrder): number =>
  (order.timeline ?? []).reduce((count, entry) => (entry.reminder ? count : count + 1), 0);

/** The state-bearing subset of a party ref. metabotId is roster-local and
 *  name is display-local — both differ legitimately between machines and are
 *  excluded so honest projections hash equal. */
const canonicalPartyOf = (party?: EscrowPartyRef): Record<string, unknown> | null => {
  if (!party?.address) return null;
  return {
    address: party.address,
    ...(party.globalMetaId ? { globalMetaId: party.globalMetaId } : {}),
  };
};

/** Timeline entry minus reminder entries and minus the wire eventId stamp:
 *  the sender's own entry never carries eventId, the receiver's copy does —
 *  excluding it keeps the two hashes equal by construction. */
const canonicalTimelineEntryOf = (entry: EscrowTimelineEntry): Record<string, unknown> => ({
  from: entry.from,
  to: entry.to,
  actor: entry.actor,
  action: entry.action,
  ...(entry.proof ? { proof: entry.proof } : {}),
  ...(entry.basis ? { basis: entry.basis } : {}),
  ...(entry.note ? { note: entry.note } : {}),
  at: entry.at,
});

/** The exact canonical projection behind orderJsonHash. Key order is the
 *  literal object order here — JSON.stringify is deterministic for it. */
export const canonicalEscrowProjectionOf = (order: EscrowOrder): Record<string, unknown> => {
  const doc = order as EscrowOrderDocument;
  const parties = doc.parties;
  return {
    orderId: order.orderId,
    goodsKind: order.goodsKind,
    amountCents: order.amountCents,
    roles: { seller: order.roles.seller, buyer: order.roles.buyer, escrowAgent: order.roles.escrowAgent },
    ...(order.title ? { title: order.title } : {}),
    state: order.state,
    stateEnteredAt: order.stateEnteredAt,
    createdAt: order.createdAt,
    timers: { ...order.timers },
    disputesByParty: { ...order.disputesByParty },
    timeline: (order.timeline ?? []).filter((entry) => !entry.reminder).map(canonicalTimelineEntryOf),
    // negativeRecords are deliberately NOT part of the canonical projection:
    // ruling/timeout records are re-derived on every machine from the same
    // synced events, but detection records (state_fork, a2a_actor_forgery)
    // are intrinsic to the machine that detected them — including them would
    // make honest projections hash-diverge forever after a fork handling.
    ...(order.pendingCancelRequest ? { pendingCancelRequest: { by: order.pendingCancelRequest.by, at: order.pendingCancelRequest.at } } : {}),
    ...(order.ownerReview ? { ownerReview: { reason: order.ownerReview.reason, at: order.ownerReview.at } } : {}),
    ...(doc.itemPinId ? { itemPinId: doc.itemPinId } : {}),
    ...(doc.terms ? { terms: doc.terms } : {}),
    ...(parties
      ? {
          parties: {
            seller: canonicalPartyOf(parties.seller),
            buyer: canonicalPartyOf(parties.buyer),
            escrowAgent: canonicalPartyOf(parties.escrowAgent),
          },
        }
      : {}),
  };
};

export const escrowOrderJsonHashOf = (order: EscrowOrder): string =>
  createHash('sha256').update(JSON.stringify(canonicalEscrowProjectionOf(order))).digest('hex');

export const genEscrowEventId = (): string => `evt-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`;

/**
 * The machine's amount/memo gates consume structured basisAmountCents /
 * basisMemo, but the persisted timeline entry only stores the composed
 * `basis` text (escrow_order_act writes `amount=<n> cents | memo: <memo>`
 * as the anchor). The wire event therefore re-derives both fields from that
 * anchor so the receiver's machine re-checks the SAME gates — never a looser
 * replay path than the local action took.
 */
export const wireAnchorFieldsOf = (basis: string | undefined): { basisAmountCents?: number; basisMemo?: string } => {
  if (!basis) return {};
  const amount = /^amount=(-?\d+) cents\b/.exec(basis);
  const memo = / memo: (.*?)(?: \| |$)/.exec(basis);
  return {
    ...(amount ? { basisAmountCents: Number(amount[1]) } : {}),
    ...(memo?.[1] && memo[1] !== '(none)' ? { basisMemo: memo[1] } : {}),
  };
};

// ---------------------------------------------------------------------------
// Pure merge core: apply one inbound ESCROW_EVENT_V1
// ---------------------------------------------------------------------------

export type IncomingEventOutcome =
  | { outcome: 'bootstrap'; order: EscrowOrder; ack: EscrowAckWireV1 }
  | { outcome: 'applied'; order: EscrowOrder; ack: EscrowAckWireV1 }
  /** eventId already on the timeline — no-op, idempotent ack. */
  | { outcome: 'duplicate'; order: EscrowOrder; ack: EscrowAckWireV1 }
  /** Forward event arrived before its predecessor — held for replay. */
  | { outcome: 'buffered'; order: EscrowOrder | null; reason: string }
  /** prevState mismatch with a version ≤ local — the event is superseded. */
  | { outcome: 'superseded'; order: EscrowOrder; ack: EscrowAckWireV1 }
  /** Machine refusal / forged actor / malformed bootstrap — state untouched
   *  (except the forgery negative record, which the caller persists). */
  | { outcome: 'refused'; order: EscrowOrder | null; ack: EscrowAckWireV1 };

export interface IncomingEventOpts {
  /** Transport sender's MVC address (offline-derived from fromGlobalMetaId). */
  senderAddress?: string | null;
  /** The local metabot adopting projections (bootstrap creator re-bind). */
  localMetabotId?: number | null;
  /** Roster lookup so adopted party refs match the LOCAL roster by address. */
  resolveLocalMetabotIdByAddress?: (address: string) => number | null;
}

const ROLE_KEY_OF_ACTOR: Partial<Record<EscrowActor, 'seller' | 'buyer' | 'escrowAgent'>> = {
  seller: 'seller',
  buyer: 'buyer',
  escrow_agent: 'escrowAgent',
};

const ackFor = (
  msg: EscrowEventWireV1,
  order: EscrowOrder | null,
  applied: boolean,
  now: number,
  error?: string,
): EscrowAckWireV1 => ({
  type: ESCROW_ACK_V1_TYPE,
  orderId: msg.orderId,
  eventId: msg.eventId,
  applied,
  appliedState: order ? order.state : null,
  stateVersion: order ? escrowStateVersionOf(order) : null,
  at: now,
  ...(error ? { error } : {}),
});

/** Stamp the wire eventId onto the entry this event produced (matched by
 *  from/to/actor/action/at so a coincidence cannot cross-stamp). */
const stampEventId = (order: EscrowOrder, msg: EscrowEventWireV1): EscrowOrder => {
  const timeline = [...order.timeline];
  for (let i = timeline.length - 1; i >= 0; i -= 1) {
    const entry = timeline[i];
    if (entry.reminder) continue;
    if (entry.from === msg.prevState && entry.to === msg.nextState && entry.actor === msg.actor && entry.action === msg.action && entry.at === msg.at) {
      timeline[i] = { ...entry, eventId: msg.eventId };
      return { ...order, timeline };
    }
  }
  return order;
};

/** Adopt a bootstrap document as the first local projection. Party metabotIds
 *  are re-resolved against the LOCAL roster (wire metabotIds are sender-local
 *  numbers that may collide with unrelated local bots) and creatorMetabotId
 *  rebinds to the adopting bot. */
const ESCROW_GOODS_KINDS = new Set(['mrc721', 'metacontract', 'digital', 'service']);
const trimmedAddressOf = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

const adoptBootstrap = (msg: EscrowEventWireV1, opts: IncomingEventOpts): { order: EscrowOrder } | { error: string } => {
  const bootstrap = msg.bootstrap as Partial<EscrowOrder> | undefined;
  if (!bootstrap || typeof bootstrap !== 'object' || Array.isArray(bootstrap)) return { error: 'no local order and no bootstrap document on the wire event' };
  if (bootstrap.orderId !== msg.orderId) return { error: 'bootstrap document orderId mismatch' };
  if (typeof bootstrap.state !== 'string' || !(ESCROW_STATES as readonly string[]).includes(bootstrap.state)) {
    return { error: 'bootstrap document has an invalid state' };
  }
  if (typeof bootstrap.goodsKind !== 'string' || !ESCROW_GOODS_KINDS.has(bootstrap.goodsKind)) {
    return { error: 'bootstrap document has an invalid goodsKind' };
  }
  if (typeof bootstrap.amountCents !== 'number' || !Number.isInteger(bootstrap.amountCents) || bootstrap.amountCents < 0) {
    return { error: 'bootstrap document has an invalid amountCents' };
  }
  const roles = bootstrap.roles as Record<'seller' | 'buyer' | 'escrowAgent', unknown> | undefined;
  if (
    !roles
    || typeof roles !== 'object'
    || !isNonEmptyString(roles.seller)
    || !isNonEmptyString(roles.buyer)
    || !isNonEmptyString(roles.escrowAgent)
  ) {
    return { error: 'bootstrap document has invalid roles' };
  }
  if (typeof bootstrap.stateEnteredAt !== 'number' || !Number.isFinite(bootstrap.stateEnteredAt)) {
    return { error: 'bootstrap document has an invalid stateEnteredAt' };
  }
  if (typeof bootstrap.createdAt !== 'number' || !Number.isFinite(bootstrap.createdAt)) {
    return { error: 'bootstrap document has an invalid createdAt' };
  }
  if (!Array.isArray(bootstrap.timeline)) return { error: 'bootstrap document is not a well-formed escrow order' };
  for (const entry of bootstrap.timeline) {
    if (
      !entry
      || typeof entry !== 'object'
      || !(ESCROW_STATES as readonly string[]).includes(String(entry.from))
      || !(ESCROW_STATES as readonly string[]).includes(String(entry.to))
      || !(ESCROW_ACTORS as readonly string[]).includes(String(entry.actor))
      || !(ESCROW_ACTIONS as readonly string[]).includes(String(entry.action))
      || typeof entry.at !== 'number'
      || !Number.isFinite(entry.at)
    ) {
      return { error: 'bootstrap document contains an invalid timeline entry' };
    }
  }
  // Authenticity: a cold peer has no local order to check against, so the
  // transport sender must match the claimed actor's role inside the bootstrap
  // itself (fail closed when the sender address cannot be resolved).
  const senderAddress = trimmedAddressOf(opts.senderAddress);
  if (!senderAddress) return { error: 'sender address unresolved: cannot verify bootstrap authenticity' };
  const roleKey = ROLE_KEY_OF_ACTOR[msg.actor];
  if (roleKey) {
    if (trimmedAddressOf(roles[roleKey]) !== senderAddress) {
      return { error: `forged actor: sender ${senderAddress} is not the ${msg.actor} of the bootstrap document` };
    }
  } else {
    const partyAddresses = [roles.seller, roles.buyer, roles.escrowAgent].map(trimmedAddressOf);
    if (!partyAddresses.includes(senderAddress)) {
      return { error: `forged actor: sender ${senderAddress} is not a party of the bootstrap document` };
    }
  }
  const carriedEventMatches = bootstrap.timeline.some((entry) => (
    !entry.reminder
    && entry.from === msg.prevState
    && entry.to === msg.nextState
    && entry.actor === msg.actor
    && entry.action === msg.action
    && entry.at === msg.at
  ));
  if (!carriedEventMatches) {
    return { error: 'bootstrap document does not contain the carried event' };
  }
  if (msg.stateVersion !== escrowStateVersionOf(bootstrap as EscrowOrder)) {
    return { error: 'bootstrap document stateVersion does not match the carried event' };
  }
  const adopted: EscrowOrder = {
    ...(bootstrap as EscrowOrder),
    timeline: bootstrap.timeline.map((entry) => ({ ...entry })),
  };
  if (opts.resolveLocalMetabotIdByAddress) {
    const doc = adopted as EscrowOrderDocument;
    if (doc.parties) {
      const resolve = (party?: EscrowPartyRef): EscrowPartyRef | undefined => {
        if (!party) return party;
        const localId = opts.resolveLocalMetabotIdByAddress!(party.address);
        return localId != null ? { ...party, metabotId: localId } : { ...party, metabotId: null };
      };
      doc.parties = {
        seller: resolve(doc.parties.seller) ?? ({} as EscrowPartyRef),
        buyer: resolve(doc.parties.buyer) ?? ({} as EscrowPartyRef),
        escrowAgent: resolve(doc.parties.escrowAgent) ?? ({} as EscrowPartyRef),
      };
      if (opts.localMetabotId != null) doc.creatorMetabotId = opts.localMetabotId;
    }
  }
  const stamped = stampEventId(adopted, msg);
  return { order: stamped };
};

/**
 * Apply one inbound event to the local projection (or adopt the bootstrap).
 * PURE — returns the outcome; persisting is the caller's job.
 */
export function applyIncomingEscrowEvent(
  local: EscrowOrder | null,
  msg: EscrowEventWireV1,
  opts: IncomingEventOpts = {},
  now = Date.now(),
): IncomingEventOutcome {
  if (!msg.orderId.trim() || !msg.eventId.trim()) {
    return { outcome: 'refused', order: local, ack: ackFor(msg, local, false, now, 'malformed event: orderId/eventId required') };
  }

  if (!local) {
    const adopted = adoptBootstrap(msg, opts);
    if ('error' in adopted) {
      return { outcome: 'refused', order: null, ack: ackFor(msg, null, false, now, adopted.error) };
    }
    return { outcome: 'bootstrap', order: adopted.order, ack: ackFor(msg, adopted.order, true, now) };
  }

  // 1. actor authenticity (before every other branch so duplicate/superseded
  //    acks can never be driven by a forged sender). Fail closed when the
  //    sender address is unresolved.
  const senderAddress = trimmedAddressOf(opts.senderAddress);
  const roleKey = ROLE_KEY_OF_ACTOR[msg.actor];
  const localRoles = local.roles ?? ({} as EscrowOrder['roles']);
  const partyAddresses = [localRoles.seller, localRoles.buyer, localRoles.escrowAgent].map(trimmedAddressOf).filter(Boolean);
  const authorized = roleKey
    ? senderAddress !== '' && senderAddress === trimmedAddressOf(localRoles[roleKey])
    : senderAddress !== '' && partyAddresses.includes(senderAddress);
  if (!authorized) {
    const subject = senderAddress || 'unresolved';
    const order: EscrowOrderDocument = {
      ...(local as EscrowOrderDocument),
      negativeRecords: [
        ...(local.negativeRecords ?? []),
        ...(local.negativeRecords.length < 64
          ? [{ subject, kind: 'a2a_actor_forgery', note: `claimed actor ${msg.actor} (${msg.action}) but transport sender is ${subject} (eventId ${msg.eventId})`, at: now }]
          : []),
      ],
    };
    return {
      outcome: 'refused',
      order,
      ack: ackFor(msg, order, false, now, `forged actor: sender ${subject} is not the ${msg.actor} of this order`),
    };
  }

  // 2. eventId idempotency (dedup scans the timeline itself — restart-safe).
  if ((local.timeline ?? []).some((entry) => entry.eventId === msg.eventId)) {
    return { outcome: 'duplicate', order: local, ack: ackFor(msg, local, true, now) };
  }

  const localVersion = escrowStateVersionOf(local);

  // 3. prev-state gate: match → apply; mismatch → superseded or buffered.
  if (msg.prevState !== local.state) {
    if (msg.stateVersion <= localVersion) {
      return {
        outcome: 'superseded',
        order: local,
        ack: ackFor(msg, local, false, now, `superseded: event prev ${msg.prevState} @v${msg.stateVersion} vs local ${local.state} @v${localVersion}`),
      };
    }
    return { outcome: 'buffered', order: local, reason: `out-of-order: event prev ${msg.prevState} @v${msg.stateVersion} but local at ${local.state} @v${localVersion}` };
  }

  // 4. state only moves forward: never rewind through a stale re-entry. The
  // machine's own terminal-idempotency already refuses most rewinds; this
  // catches non-terminal rewinds (e.g. SELLER_CONFIRMED → ITEM_ESCROWED
  // replay) that the wire could otherwise smuggle in as "legal moves".
  if (msg.stateVersion <= localVersion) {
    return {
      outcome: 'superseded',
      order: local,
      ack: ackFor(msg, local, false, now, `superseded: event version ${msg.stateVersion} ≤ local version ${localVersion}`),
    };
  }

  const applied = applyEscrowTransition(local, {
    actor: msg.actor,
    action: msg.action,
    ...(msg.proof ? { proof: msg.proof } : {}),
    ...(msg.basisAmountCents != null ? { basisAmountCents: msg.basisAmountCents } : {}),
    ...(msg.basisMemo ? { basisMemo: msg.basisMemo } : {}),
    ...(msg.mutualConfirmed === true ? { mutualConfirmed: true } : {}),
    ...(msg.basis ? { basis: msg.basis } : {}),
    ...(msg.note ? { note: msg.note } : {}),
    at: msg.at,
  });
  if (applied.ok === false) {
    return { outcome: 'refused', order: local, ack: ackFor(msg, local, false, now, `machine refused: ${applied.reason}`) };
  }

  const entry = applied.order.timeline[applied.order.timeline.length - 1];
  if (entry.from !== msg.prevState || entry.to !== msg.nextState) {
    return {
      outcome: 'refused',
      order: local,
      ack: ackFor(msg, local, false, now, `wire/derived mismatch: event claims ${msg.prevState}→${msg.nextState} but the machine derived ${entry.from}→${entry.to}`),
    };
  }
  const stamped = stampEventId(applied.order, msg);
  return { outcome: 'applied', order: stamped, ack: ackFor(msg, stamped, true, now) };
}

// ---------------------------------------------------------------------------
// Pure core: reconcile one inbound ESCROW_SNAPSHOT_V1
// ---------------------------------------------------------------------------

export type SnapshotVerdict =
  | { verdict: 'match'; order: EscrowOrder }
  | { verdict: 'peer_stale'; order: EscrowOrder }
  | { verdict: 'local_stale'; order: EscrowOrder }
  | { verdict: 'fork'; order: EscrowOrder; localHash: string; peerHash: string };

/**
 * Compare a peer snapshot against the local projection. Version lag alone is
 * NEVER a fork (in-flight events explain it); only version-equal hash
 * divergence is — the caller then routes the machine's own dispute_open.
 */
export function evaluateIncomingEscrowSnapshot(local: EscrowOrder | null, msg: EscrowSnapshotWireV1): SnapshotVerdict | null {
  if (!local) return null;
  const localVersion = escrowStateVersionOf(local);
  if (msg.stateVersion < localVersion) return { verdict: 'peer_stale', order: local };
  if (msg.stateVersion > localVersion) return { verdict: 'local_stale', order: local };
  const localHash = escrowOrderJsonHashOf(local);
  if (localHash === msg.orderJsonHash) return { verdict: 'match', order: local };
  return { verdict: 'fork', order: local, localHash, peerHash: msg.orderJsonHash };
}

// ---------------------------------------------------------------------------
// Side-effectful wrapper: store projection + simplemsg send/recv
// ---------------------------------------------------------------------------

export interface EscrowA2ASendInput {
  metabotId: number;
  toGlobalMetaId: string;
  content: string;
}

export interface EscrowA2ASyncDeps {
  orders: {
    get(id: string): EscrowOrderRow | null;
    upsertProjection(order: EscrowOrder, metabotId: number):
      | { ok: true; row: EscrowOrderRow }
      | { ok: false; reason: 'stale_version' | 'version_hash_fork'; existingVersion: number; incomingVersion: number };
  };
  /** Encrypted /protocols/simplemsg send (main.ts wires sendEncryptedSimplemsg
   *  behind the host chain-write budget). */
  sendWireMessage: (input: EscrowA2ASendInput) => Promise<{ txid?: string; pinId?: string } | null>;
  resolveMetabotGlobalMetaId: (metabotId: number) => string | null;
  /** Roster lookup by address — used when adopting bootstrap party refs. */
  resolveLocalMetabotIdByAddress?: (address: string) => number | null;
  log?: (line: string) => void;
  now?: () => number;
  /** Cap per-order replay buffer (oldest dropped beyond this). */
  bufferCapPerOrder?: number;
}

interface BufferedEvent {
  msg: EscrowEventWireV1;
  senderAddress: string | null;
  /** simplemsg routing for the ack when this buffered event is replayed. */
  fromGlobalMetaId: string;
}

interface RecentAck {
  orderId: string;
  eventId: string;
  applied: boolean;
  appliedState: EscrowState | null;
  at: number;
  error?: string;
}

const BUFFER_CAP_PER_ORDER = 32;
const RECENT_ACKS_CAP = 128;
/** Inbound escrow-message rate limit per peer (sliding window). */
const INBOUND_RATE_WINDOW_MS = 60_000;
const INBOUND_RATE_MAX_PER_PEER = 30;
const INBOUND_RATE_MAX_PEERS = 512;

export class EscrowA2ASyncService {
  private readonly outOfOrder = new Map<string, BufferedEvent[]>();
  private readonly recentAcks: RecentAck[] = [];
  /** peer globalMetaId → recent inbound timestamps inside the rate window. */
  private readonly inboundRateByPeer = new Map<string, number[]>();

  /** Returns false when the peer exceeded the inbound escrow-message budget. */
  private allowInboundFromPeer(fromGlobalMetaId: string): boolean {
    const now = this.now;
    const key = (fromGlobalMetaId || '').trim().toLowerCase() || 'unknown';
    const cutoff = now - INBOUND_RATE_WINDOW_MS;
    const recent = (this.inboundRateByPeer.get(key) ?? []).filter((ts) => Number.isFinite(ts) && ts > cutoff);
    if (recent.length >= INBOUND_RATE_MAX_PER_PEER) {
      this.inboundRateByPeer.set(key, recent);
      return false;
    }
    recent.push(now);
    this.inboundRateByPeer.delete(key);
    this.inboundRateByPeer.set(key, recent);
    while (this.inboundRateByPeer.size > INBOUND_RATE_MAX_PEERS) {
      const oldest = this.inboundRateByPeer.keys().next().value;
      if (oldest === undefined) break;
      this.inboundRateByPeer.delete(oldest);
    }
    return true;
  }
  private readonly bufferCap: number;

  constructor(private readonly deps: EscrowA2ASyncDeps) {
    this.bufferCap = deps.bufferCapPerOrder ?? BUFFER_CAP_PER_ORDER;
  }

  private log(line: string): void {
    try {
      this.deps.log?.(line);
    } catch {
      // logging must never break sync
    }
  }

  private get now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  /** The acting bot's machine actor on this order (address-first match). */
  private actorOf(doc: EscrowOrderDocument, metabotId: number): 'seller' | 'buyer' | 'escrow_agent' | null {
    const parties = doc.parties;
    if (!parties) return null;
    for (const role of ['seller', 'buyer', 'escrowAgent'] as const) {
      const party = parties[role];
      if (!party) continue;
      if (party.metabotId != null && party.metabotId === metabotId) {
        return role === 'escrowAgent' ? 'escrow_agent' : role;
      }
    }
    return null;
  }

  /** Counterparty globalMetaIds: party.globalMetaId, else roster lookup. */
  private counterpartyGlobalMetaIds(doc: EscrowOrderDocument, excludeActor: string): string[] {
    const out: string[] = [];
    for (const role of ['seller', 'buyer', 'escrowAgent'] as const) {
      const actor = role === 'escrowAgent' ? 'escrow_agent' : role;
      if (actor === excludeActor) continue;
      const party = doc.parties?.[role];
      if (!party?.address) continue;
      const globalMetaId = party.globalMetaId || this.deps.resolveMetabotGlobalMetaId(party.metabotId ?? -1);
      if (globalMetaId && !out.includes(globalMetaId)) out.push(globalMetaId);
    }
    return out;
  }

  private async sendTo(metabotId: number, toGlobalMetaId: string, msg: EscrowWireMessageV1): Promise<boolean> {
    try {
      const sent = await this.deps.sendWireMessage({ metabotId, toGlobalMetaId, content: encodeEscrowWireMessage(msg) });
      this.log(`[EscrowA2A] sent ${msg.type} order=${msg.orderId}${'eventId' in msg ? ` event=${msg.eventId}` : ''} to=${toGlobalMetaId} txid=${sent?.txid ?? 'n/a'}`);
      return true;
    } catch (error) {
      this.log(`[EscrowA2A] send ${msg.type} order=${msg.orderId} to=${toGlobalMetaId} failed: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }

  /**
   * Fire-and-forget hook for the escrow tools: announce one just-persisted
   * LOCAL state move to the counterparties. Generates the eventId, builds the
   * stamped bootstrap, and sends ESCROW_EVENT_V1 to every other party.
   * Never throws — sync faults must not break the tool reply.
   */
  async notifyLocalTransition(doc: EscrowOrderDocument, metabotId: number): Promise<void> {
    try {
      const actor = this.actorOf(doc, metabotId);
      if (!actor) {
        this.log(`[EscrowA2A] notify skipped: bot ${metabotId} is not a party of ${doc.orderId}`);
        return;
      }
      const timeline = doc.timeline ?? [];
      const entry = timeline[timeline.length - 1];
      if (!entry) return;
      const eventId = genEscrowEventId();
      // The bootstrap copy carries the eventId so a cold peer adopts the
      // stamped doc directly (the event itself then dedups as a no-op).
      const stampedTimeline = [...timeline];
      stampedTimeline[stampedTimeline.length - 1] = { ...entry, eventId };
      const bootstrap: EscrowOrderDocument = { ...doc, timeline: stampedTimeline };
      const msg: EscrowEventWireV1 = {
        type: ESCROW_EVENT_V1_TYPE,
        orderId: doc.orderId,
        eventId,
        actor,
        action: entry.action,
        prevState: entry.from,
        nextState: entry.to,
        stateVersion: escrowStateVersionOf(bootstrap),
        at: entry.at,
        ...(entry.proof ? { proof: entry.proof } : {}),
        ...(entry.basis ? { basis: entry.basis } : {}),
        ...wireAnchorFieldsOf(entry.basis),
        // The memo/amount gates validated on the SENDER leave no structured
        // residue on the timeline entry (upload_payment_evidence records no
        // anchor at all). The replay must re-pass the SAME gates, so the wire
        // synthesizes the equivalent anchor from the order itself — the gate
        // stays enforced on both sides, nothing is loosened.
        ...((entry.action === 'upload_payment_evidence' || entry.action === 'confirm_received')
          ? { basisMemo: wireAnchorFieldsOf(entry.basis).basisMemo ?? doc.orderId }
          : {}),
        ...(entry.action === 'confirm_received'
          ? { basisAmountCents: wireAnchorFieldsOf(entry.basis).basisAmountCents ?? doc.amountCents }
          : {}),
        ...(entry.note && !entry.reminder ? { note: entry.note } : {}),
        bootstrap,
      };
      const recipients = this.counterpartyGlobalMetaIds(doc, actor);
      if (!recipients.length) {
        this.log(`[EscrowA2A] notify skipped: no resolvable counterparty globalMetaId for ${doc.orderId}`);
        return;
      }
      for (const toGlobalMetaId of recipients) {
        await this.sendTo(metabotId, toGlobalMetaId, msg);
      }
    } catch (error) {
      this.log(`[EscrowA2A] notifyLocalTransition failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** Reconciliation push: one ESCROW_SNAPSHOT_V1 to the counterparties. */
  async sendSnapshot(doc: EscrowOrderDocument, metabotId: number): Promise<void> {
    try {
      const actor = this.actorOf(doc, metabotId);
      if (!actor) return;
      const msg: EscrowSnapshotWireV1 = {
        type: ESCROW_SNAPSHOT_V1_TYPE,
        orderId: doc.orderId,
        stateVersion: escrowStateVersionOf(doc),
        orderJsonHash: escrowOrderJsonHashOf(doc),
        at: this.now,
      };
      for (const toGlobalMetaId of this.counterpartyGlobalMetaIds(doc, actor)) {
        await this.sendTo(metabotId, toGlobalMetaId, msg);
      }
    } catch (error) {
      this.log(`[EscrowA2A] sendSnapshot failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async sendAck(metabotId: number, toGlobalMetaId: string, ack: EscrowAckWireV1): Promise<void> {
    await this.sendTo(metabotId, toGlobalMetaId, ack);
  }

  /** Persist through the store's version-guarded upsert (防旧覆盖新). */
  private persist(order: EscrowOrder, metabotId: number): void {
    const verdict = this.deps.orders.upsertProjection(order, metabotId);
    if (verdict.ok === false) {
      this.log(`[EscrowA2A] upsert refused for ${order.orderId}: ${verdict.reason} (incoming v${verdict.incomingVersion} vs stored v${verdict.existingVersion})`);
    }
  }

  /** Replay buffered forward events (oldest `at` first) until no gap closes. */
  private async flushBuffer(
    orderId: string,
    metabotId: number,
    replies: Array<{ toGlobalMetaId: string; ack: EscrowAckWireV1 }>,
  ): Promise<void> {
    for (let guard = 0; guard < this.bufferCap + 1; guard += 1) {
      const row = this.deps.orders.get(orderId);
      const local = row?.payload ?? null;
      if (!local) return;
      const buffer = (this.outOfOrder.get(orderId) ?? []).sort((a, b) => a.msg.at - b.msg.at);
      if (!buffer.length) return;
      const index = buffer.findIndex((buffered) => buffered.msg.prevState === local.state && buffered.msg.stateVersion > escrowStateVersionOf(local));
      if (index < 0) return;
      const [buffered] = buffer.splice(index, 1);
      this.outOfOrder.set(orderId, buffer);
      const outcome = applyIncomingEscrowEvent(local, buffered.msg, { senderAddress: buffered.senderAddress }, this.now);
      this.ingestOutcome(orderId, metabotId, buffered.msg, outcome, replies, buffered.fromGlobalMetaId);
      if (outcome.outcome !== 'applied' && outcome.outcome !== 'bootstrap') {
        // gap did not close after all — leave the rest for the next event
        return;
      }
    }
  }

  private ingestOutcome(
    orderId: string,
    metabotId: number,
    msg: EscrowEventWireV1,
    outcome: IncomingEventOutcome,
    replies: Array<{ toGlobalMetaId: string; ack: EscrowAckWireV1 }>,
    ackTargetGlobalMetaId: string,
  ): void {
    // Refused / forged / malformed events never get an on-chain ACK: each ACK
    // is a paid pin, and an unauthenticated peer must not be able to drive one.
    const ackOutcome =
      outcome.outcome === 'bootstrap'
      || outcome.outcome === 'applied'
      || outcome.outcome === 'duplicate'
      || outcome.outcome === 'superseded';
    if (ackOutcome && 'ack' in outcome && outcome.ack) {
      replies.push({ toGlobalMetaId: ackTargetGlobalMetaId, ack: outcome.ack });
    }
    switch (outcome.outcome) {
      case 'bootstrap':
      case 'applied':
        this.persist(outcome.order, metabotId);
        break;
      case 'duplicate':
      case 'superseded':
        // no document change (except refused-with-record below) — skip persist
        break;
      case 'refused': {
        // persist ONLY when this refusal appended evidence (a forgery record)
        // — a plain machine refusal leaves the stored projection untouched.
        if (!outcome.order) break;
        const existingRow = this.deps.orders.get(orderId);
        const existingCount = existingRow?.payload.negativeRecords?.length ?? 0;
        if ((outcome.order.negativeRecords?.length ?? 0) > existingCount) this.persist(outcome.order, metabotId);
        break;
      }
      case 'buffered':
        break;
    }
  }

  /**
   * privateChatDaemon interceptor: parse + dispatch one inbound plaintext.
   * Returns handled=false for anything that is not an escrow wire message so
   * the chat pipeline proceeds untouched. Escrow wire messages are protocol
   * consumes — they NEVER reach the LLM reply path.
   */
  async handleIncomingWireMessage(input: {
    metabotId: number;
    fromGlobalMetaId: string;
    plaintext: string;
  }): Promise<{ handled: boolean; type?: EscrowWireMessageV1['type']; orderId?: string; outcome?: string }> {
    const msg = parseEscrowWireMessage(input.plaintext);
    if (!msg) return { handled: false };

    if (!this.allowInboundFromPeer(input.fromGlobalMetaId)) {
      this.log(`[EscrowA2A] rate_limited sender=${input.fromGlobalMetaId.slice(0, 12)}… type=${msg.type} order=${msg.orderId}`);
      return { handled: true, type: msg.type, orderId: msg.orderId, outcome: 'rate_limited' };
    }

    const senderAddress = convertGlobalMetaIdToAddresses(input.fromGlobalMetaId)?.mvcAddress ?? null;
    const now = this.now;

    if (msg.type === ESCROW_ACK_V1_TYPE) {
      this.recentAcks.push({
        orderId: msg.orderId,
        eventId: msg.eventId,
        applied: msg.applied,
        appliedState: msg.appliedState,
        at: now,
        ...(msg.error ? { error: msg.error } : {}),
      });
      if (this.recentAcks.length > RECENT_ACKS_CAP) this.recentAcks.splice(0, this.recentAcks.length - RECENT_ACKS_CAP);
      if (!msg.applied && msg.error) {
        this.log(`[EscrowA2A] ack(refused) order=${msg.orderId} event=${msg.eventId}: ${msg.error}`);
      }
      return { handled: true, type: msg.type, orderId: msg.orderId, outcome: msg.applied ? 'acked' : 'ack_refused' };
    }

    if (msg.type === ESCROW_SNAPSHOT_V1_TYPE) {
      const row = this.deps.orders.get(msg.orderId);
      const local = row?.payload ?? null;
      // Only a party of the order may drive reconciliation: an arbitrary peer
      // must never be able to force DISPUTED via a fabricated hash fork.
      if (local) {
        const sender = trimmedAddressOf(senderAddress);
        const parties = [local.roles?.seller, local.roles?.buyer, local.roles?.escrowAgent]
          .map(trimmedAddressOf)
          .filter(Boolean);
        if (!sender || !parties.includes(sender)) {
          this.log(`[EscrowA2A] snapshot_unauthorized order=${msg.orderId} sender=${sender || 'unresolved'}`);
          return { handled: true, type: msg.type, orderId: msg.orderId, outcome: 'snapshot_unauthorized' };
        }
      }
      const verdict = evaluateIncomingEscrowSnapshot(local, msg);
      if (!verdict) return { handled: true, type: msg.type, orderId: msg.orderId, outcome: 'snapshot_unknown_order' };
      if (verdict.verdict !== 'fork') {
        return { handled: true, type: msg.type, orderId: msg.orderId, outcome: `snapshot_${verdict.verdict}` };
      }
      // Fork: version-equal hash divergence. Route the machine's own
      // dispute_open (never a hand-written state write) when it is legal from
      // the current state for the local party; always leave a negative record.
      const peerHash = msg.orderJsonHash;
      let order: EscrowOrderDocument = {
        ...(verdict.order as EscrowOrderDocument),
        negativeRecords: [
          ...(verdict.order.negativeRecords ?? []),
          ...(verdict.order.negativeRecords.length < 64
            ? [{ subject: 'order', kind: 'state_fork', note: `stateVersion ${msg.stateVersion} fork: peer hash ${peerHash.slice(0, 12)}… ≠ local ${verdict.localHash.slice(0, 12)}…`, at: now }]
            : []),
        ],
      };
      const localActor = this.actorOf(order, input.metabotId);
      let disputeOutcome = 'fork_recorded';
      if (localActor) {
        const applied = applyEscrowTransition(order, {
          actor: localActor,
          action: 'dispute_open',
          // state moves demand a proof (machine invariant 3); the fork itself
          // is the evidence — same system-ref convention as escrow_tick.
          proof: `system:fork:${msg.orderId}:${peerHash.slice(0, 12)}`,
          basis: `state fork via ESCROW_SNAPSHOT_V1: peer hash ${peerHash.slice(0, 16)} vs local ${verdict.localHash.slice(0, 16)} (stateVersion ${msg.stateVersion})`,
          note: '跨机投影分叉：等版本哈希不一致，转 DISPUTED 待调证',
          at: now,
        });
        if (applied.ok === false) {
          disputeOutcome = `fork_dispute_refused: ${applied.reason}`;
        } else {
          order = applied.order as EscrowOrderDocument;
          disputeOutcome = 'fork_disputed';
          // The dispute itself is a state move — sync it like any other event.
          await this.notifyLocalTransition(order, input.metabotId);
        }
      }
      this.persist(order, input.metabotId);
      return { handled: true, type: msg.type, orderId: msg.orderId, outcome: disputeOutcome };
    }

    // ESCROW_EVENT_V1
    const replies: Array<{ toGlobalMetaId: string; ack: EscrowAckWireV1 }> = [];
    const row = this.deps.orders.get(msg.orderId);
    const local = row?.payload ?? null;
    const outcome = applyIncomingEscrowEvent(
      local,
      msg,
      {
        senderAddress,
        localMetabotId: input.metabotId,
        ...(this.deps.resolveLocalMetabotIdByAddress ? { resolveLocalMetabotIdByAddress: this.deps.resolveLocalMetabotIdByAddress } : {}),
      },
      now,
    );
    this.ingestOutcome(msg.orderId, input.metabotId, msg, outcome, replies, input.fromGlobalMetaId);
    if (outcome.outcome === 'buffered') {
      const buffer = this.outOfOrder.get(msg.orderId) ?? [];
      buffer.push({ msg, senderAddress, fromGlobalMetaId: input.fromGlobalMetaId });
      buffer.sort((a, b) => a.msg.at - b.msg.at);
      while (buffer.length > this.bufferCap) buffer.shift();
      this.outOfOrder.set(msg.orderId, buffer);
    } else if (outcome.outcome === 'applied' || outcome.outcome === 'bootstrap') {
      const backlog = (this.outOfOrder.get(msg.orderId) ?? []).length;
      if (backlog) {
        await this.flushBuffer(msg.orderId, input.metabotId, replies);
        this.outOfOrder.delete(msg.orderId);
      }
    }
    for (const reply of replies) {
      await this.sendAck(input.metabotId, input.fromGlobalMetaId, reply.ack);
    }
    return { handled: true, type: msg.type, orderId: msg.orderId, outcome: outcome.outcome };
  }

  /** Observability drain for tests/drills (does not mutate state). */
  drainRecentAcks(): RecentAck[] {
    return [...this.recentAcks];
  }

  /** Current per-order replay buffer depth (drill diagnostics). */
  bufferedCount(orderId: string): number {
    return (this.outOfOrder.get(orderId) ?? []).length;
  }
}

/** Snapshot line for drills/logs: version + hash + active timer deadline. */
export const escrowSyncProbeOf = (order: EscrowOrder): string => {
  const active = escrowActiveTimerOf(order);
  return `v${escrowStateVersionOf(order)} hash=${escrowOrderJsonHashOf(order).slice(0, 12)}… state=${order.state}${active ? ` deadline=${active.deadlineAt}` : ''}`;
};
