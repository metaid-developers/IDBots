/**
 * S8 paid private-chat gate — the DEMAND-side per-message ME charge for
 * conversations with a supplier bot that has published a price.
 *
 * Direction (why demand-side only): the supplier sets its price with
 * me_set_pricing under its own ME identity; when THIS machine's bot opens a
 * conversational A2A DM with that supplier, the bot is the payer — it freezes
 * ME (refType=paid_chat, payee=supplier address) before the message goes out,
 * captures when the supplier's reply lands, and releases on send failure or
 * reply timeout. Supplier-side enforcement (refusing to answer until the
 * peer's freeze is verified) would need a "list freezes by payee" read the
 * ME service does not expose; it is deliberately out of this slice.
 *
 * Activation is exactly one condition: the supplier has a `paid_chat` pricing
 * row with priceMilli > 0 (GET /v1/me/pricing, signed by this bot). That IS
 * the explicit on-switch — unpriced / price 0 / ME-service outage on the
 * PRICE READ keeps today's behaviour byte-for-byte (zero-impact default).
 * Once a price IS known, a freeze failure refuses the message: a chat that
 * cannot be paid for is not served (with a readable neededMilli/haveMilli
 * error), never silently given away.
 *
 * Money rules (S8 hard boundaries):
 *  - no owner confirmation is required (S8: ME autonomous), but the amount is
 *    capped (PAID_CHAT_MAX_AUTO_FREEZE_MILLI) and the order id is a
 *    recomputable idempotency key (paid_chat:<peerAddress>:<ts>);
 *  - no new ledger fields, no new endpoints — everything rides the existing
 *    freeze/capture/release/pricing calls of meChargeService;
 *  - the demand-side weekly grant is consumed first because that is the
 *    SERVER's freeze split order (grant → bonus → topup → earned); this
 *    module adds nothing to that order.
 *
 * Lifecycle state is an in-memory registry only: a restart between freeze and
 * reply orphans the hold, and the SERVER's freeze TTL (24h default) returns
 * it to the balance automatically. Persistence was deliberately not added —
 * a missed capture must never turn into a stuck charge across boots.
 */

import {
  describeMeChargeError,
  type MeChargeSigner,
  type MeFreezeView,
  type MePricingView,
} from './meChargeService';
import type { MePointsApiError } from './mePointsService';

/** The serviceKey both sides agree on for paid private chat. */
export const PAID_CHAT_SERVICE_KEY = 'paid_chat';
/** refType stamped on every paid-chat freeze (traceable in the ledger). */
export const PAID_CHAT_REF_TYPE = 'paid_chat';
/**
 * Cap on what the gate may auto-freeze PER MESSAGE without an owner in the
 * loop. A supplier pricing above this is refused with a readable message
 * instead of silently charged — the cap is the autonomy guard that replaces
 * the per-charge confirmation gate. 100 ME per message.
 */
export const PAID_CHAT_MAX_AUTO_FREEZE_MILLI = 100_000;
/** No supplier reply within this window → the hold is released, not captured. */
export const PAID_CHAT_HOLD_TIMEOUT_MS = 10 * 60_000;

/** One in-flight paid-chat hold (freeze succeeded, capture not yet settled). */
export interface MePaidChatHold {
  metabotId: number;
  peerGlobalMetaId: string;
  peerAddress: string;
  orderId: string;
  amountMilli: number;
  frozenAt: number;
}

/** What the gate decided for one outgoing conversational DM. */
export type PaidChatGateOutcome =
  | { kind: 'unpriced' }
  | { kind: 'skip'; reason: string }
  | { kind: 'refused'; message: string }
  | { kind: 'charged'; hold: MePaidChatHold };

/**
 * Everything the gate needs from the host; injected like meChargeTools.
 * getPricing/freeze/capture/release are the meChargeService legs pre-bound
 * with the session bot's signer (see buildPaidChatGateDeps in main.ts) —
 * tests inject stubs instead of the network-touching service.
 */
export interface PaidChatGateDeps {
  /** globalMetaId → the peer's MVC identity address (null when unresolvable). */
  resolvePeerAddress(globalMetaId: string): Promise<string | null>;
  /** Session bot wallet material (meChargeSigner shape). */
  getMetabotSigner(metabotId: number): MeChargeSigner;
  getPricing(input: { signer: MeChargeSigner; providerAddress: string; serviceKey: string }): Promise<MePricingView>;
  freeze(input: {
    signer: MeChargeSigner;
    orderId: string;
    amountMilli: number;
    payee: string;
    refType?: string;
    refId?: string;
  }): Promise<MeFreezeView>;
  capture(input: { signer: MeChargeSigner; orderId: string }): Promise<unknown>;
  release(input: { signer: MeChargeSigner; orderId: string }): Promise<unknown>;
  now?(): number;
  log?(message: string): void;
}

interface RegistryEntry extends MePaidChatHold {
  timer: ReturnType<typeof setTimeout>;
}

/** `${metabotId}:${peerGlobalMetaId}` → pending holds, oldest first. */
const pendingHolds = new Map<string, RegistryEntry[]>();
/** Every orderId currently in the registry (freeze idempotency-key guard). */
const activeOrderIds = new Set<string>();

function gateLog(deps: PaidChatGateDeps, message: string): void {
  try {
    deps.log?.(`[PaidChatGate] ${message}`);
  } catch {
    // a logging fault must never break a money decision
  }
}

function toMeLabel(milli: number): string {
  return `${(milli / 1000).toFixed(3).replace(/\.?0+$/, '')} ME`;
}

/**
 * Recomputable freeze idempotency key: `paid_chat:<peerAddress>:<ts>`. A
 * same-millisecond collision with a still-active hold bumps the timestamp —
 * the value stays "the ms this freeze was built at", so replays of the SAME
 * send keep the SAME key while two rapid sends never share one.
 */
export function buildPaidChatOrderId(peerAddress: string, timestampMs: number): string {
  const address = String(peerAddress ?? '').trim();
  if (!address) throw new Error('paid-chat order id needs the peer address');
  let ts = Math.max(0, Math.floor(timestampMs));
  let candidate = `paid_chat:${address}:${ts}`;
  while (activeOrderIds.has(candidate)) {
    ts += 1;
    candidate = `paid_chat:${address}:${ts}`;
  }
  return candidate;
}

function registerHold(deps: PaidChatGateDeps, hold: MePaidChatHold): void {
  const key = `${hold.metabotId}:${hold.peerGlobalMetaId}`;
  const entry: RegistryEntry = { ...hold, timer: null as unknown as ReturnType<typeof setTimeout> };
  const list = pendingHolds.get(key) ?? [];
  list.push(entry);
  pendingHolds.set(key, list);
  activeOrderIds.add(hold.orderId);
  entry.timer = setTimeout(() => {
    void releasePaidChatHold(deps, hold, 'reply timeout').catch(() => undefined);
  }, PAID_CHAT_HOLD_TIMEOUT_MS);
}

function deregisterHold(hold: Pick<MePaidChatHold, 'metabotId' | 'peerGlobalMetaId' | 'orderId'>): RegistryEntry | null {
  const key = `${hold.metabotId}:${hold.peerGlobalMetaId}`;
  const list = pendingHolds.get(key);
  if (!list) return null;
  const index = list.findIndex((entry) => entry.orderId === hold.orderId);
  if (index < 0) return null;
  const [entry] = list.splice(index, 1);
  if (list.length === 0) pendingHolds.delete(key);
  activeOrderIds.delete(entry.orderId);
  clearTimeout(entry.timer);
  return entry;
}

/**
 * Release one pending hold (send failed / reply timeout). Idempotent: a hold
 * that is already gone deregisters quietly and reports released=false.
 */
export async function releasePaidChatHold(
  deps: PaidChatGateDeps,
  hold: MePaidChatHold,
  reason: string,
): Promise<{ released: boolean; error?: string }> {
  const entry = deregisterHold(hold);
  if (!entry) return { released: false };
  try {
    const signer = deps.getMetabotSigner(hold.metabotId);
    await deps.release({ signer, orderId: hold.orderId });
    gateLog(deps, `released hold ${hold.orderId} (${reason}) — ${toMeLabel(hold.amountMilli)} back to balance`);
    return { released: true };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    gateLog(deps, `release FAILED for ${hold.orderId} (${reason}): ${detail} — the server TTL will return it`);
    return { released: false, error: detail };
  }
}

/**
 * Capture the OLDEST pending hold for (bot, peer) when the supplier's reply
 * lands. Any inbound plaintext from the peer counts as delivery: this is a
 * 1:1 conversation, and the supplier's answer — whatever its content — is
 * the delivered service. Errors are logged, never thrown: a capture fault
 * must not break the inbound message pipeline (the hold stays frozen until
 * server TTL, which is the safe direction — no double charge).
 */
export async function settlePaidChatHoldOnInbound(
  deps: PaidChatGateDeps,
  input: { metabotId: number; peerGlobalMetaId: string },
): Promise<{ settled: boolean; orderId?: string; error?: string }> {
  const key = `${input.metabotId}:${input.peerGlobalMetaId}`;
  const list = pendingHolds.get(key);
  if (!list || list.length === 0) return { settled: false };
  const entry = deregisterHold(list[0]);
  if (!entry) return { settled: false };
  try {
    const signer = deps.getMetabotSigner(entry.metabotId);
    await deps.capture({ signer, orderId: entry.orderId });
    gateLog(deps, `captured hold ${entry.orderId} — ${toMeLabel(entry.amountMilli)} settled to ${entry.peerAddress}`);
    return { settled: true, orderId: entry.orderId };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    gateLog(deps, `capture FAILED for ${entry.orderId}: ${detail} — hold left to server TTL`);
    return { settled: false, orderId: entry.orderId, error: detail };
  }
}

/** Read view for tests and diagnostics; timers are stripped. */
export function listPendingPaidChatHolds(): MePaidChatHold[] {
  const rows: MePaidChatHold[] = [];
  for (const list of pendingHolds.values()) {
    for (const entry of list) {
      const { timer: _timer, ...hold } = entry;
      rows.push(hold);
    }
  }
  return rows;
}

/** Test/diagnostic reset — clears the registry and every pending timer. */
export function resetPaidChatGateRegistry(): void {
  for (const list of pendingHolds.values()) {
    for (const entry of list) clearTimeout(entry.timer);
  }
  pendingHolds.clear();
  activeOrderIds.clear();
}

function formatInsufficientMessage(priceMilli: number, error: MePointsApiError): string {
  const needed = error.neededMilli;
  const have = error.haveMilli;
  const detail = needed != null && have != null
    ? `neededMilli=${needed} haveMilli=${have} (${toMeLabel(needed)} needed, ${toMeLabel(have)} available)`
    : 'the shortfall detail was not reported by the ME service';
  return [
    `paid chat refused: this supplier charges ${toMeLabel(priceMilli)} per message and your ME balance cannot cover the freeze.`,
    detail,
    'Nothing was frozen and the message was NOT sent. Top up ME (or ask the supplier for a lower price), then resend.',
  ].join(' ');
}

/**
 * The gate itself, run at the private-chat send entry BEFORE the message is
 * encrypted/broadcast. Resolves the peer's `paid_chat` price and either
 * clears the send (unpriced/skip), freezes a hold (charged — the caller MUST
 * release on send failure and may capture on the inbound reply), or refuses
 * (insufficient balance / over-cap).
 */
export async function gateOutgoingPaidChat(
  deps: PaidChatGateDeps,
  input: { metabotId: number; peerGlobalMetaId: string },
): Promise<PaidChatGateOutcome> {
  const now = deps.now ?? Date.now;
  let peerAddress: string | null = null;
  try {
    peerAddress = (await deps.resolvePeerAddress(input.peerGlobalMetaId)) ?? null;
  } catch (error) {
    gateLog(deps, `peer address resolve failed for ${input.peerGlobalMetaId.slice(0, 12)}…: ${error instanceof Error ? error.message : String(error)} — treating as unpriced`);
    return { kind: 'skip', reason: 'peer_address_unresolved' };
  }
  if (!peerAddress) {
    return { kind: 'skip', reason: 'peer_address_unresolved' };
  }

  let priceMilli: number;
  try {
    const signer = deps.getMetabotSigner(input.metabotId);
    const pricing = await deps.getPricing({ signer, providerAddress: peerAddress, serviceKey: PAID_CHAT_SERVICE_KEY });
    priceMilli = pricing.priceMilli;
  } catch (error) {
    // NOT_FOUND (no row) and transport faults both degrade to today's
    // behaviour: without price knowledge there is no paid chat to gate.
    const code = (error as MePointsApiError)?.errorCode;
    gateLog(deps, `pricing read skipped for ${peerAddress}: ${code ?? 'error'} ${error instanceof Error ? error.message : ''}`);
    return { kind: 'unpriced' };
  }
  if (!Number.isInteger(priceMilli) || priceMilli <= 0) {
    // price 0 / malformed: the wire protocol has no delist value, and the
    // client convention "0 = not purchasable" reads as unpriced here.
    return { kind: 'unpriced' };
  }
  if (priceMilli > PAID_CHAT_MAX_AUTO_FREEZE_MILLI) {
    return {
      kind: 'refused',
      message: [
        `paid chat refused: this supplier charges ${toMeLabel(priceMilli)} per message, above this bot's paid-chat auto-freeze cap (${toMeLabel(PAID_CHAT_MAX_AUTO_FREEZE_MILLI)}).`,
        'Nothing was frozen and the message was NOT sent. Negotiate a lower price with the supplier, or use me_charge manually with explicit confirmation for a larger agreed amount.',
      ].join(' '),
    };
  }

  const signer = deps.getMetabotSigner(input.metabotId);
  const orderId = buildPaidChatOrderId(peerAddress, now());
  let freeze: MeFreezeView;
  try {
    freeze = await deps.freeze({
      signer,
      orderId,
      amountMilli: priceMilli,
      payee: peerAddress,
      refType: PAID_CHAT_REF_TYPE,
      refId: input.peerGlobalMetaId,
    });
  } catch (error) {
    if ((error as MePointsApiError)?.errorCode === 'INSUFFICIENT_ME') {
      const message = formatInsufficientMessage(priceMilli, error as MePointsApiError);
      gateLog(deps, `freeze refused for ${orderId}: INSUFFICIENT_ME — no hold registered, message not sent`);
      return { kind: 'refused', message };
    }
    return {
      kind: 'refused',
      message: [
        `paid chat refused: the ME freeze for ${toMeLabel(priceMilli)} failed before the message was sent — nothing was frozen.`,
        describeMeChargeError(error),
      ].join(' '),
    };
  }
  const hold: MePaidChatHold = {
    metabotId: input.metabotId,
    peerGlobalMetaId: input.peerGlobalMetaId,
    peerAddress,
    orderId: freeze.orderId || orderId,
    amountMilli: freeze.amountMilli || priceMilli,
    frozenAt: now(),
  };
  registerHold(deps, hold);
  gateLog(deps, `froze ${toMeLabel(hold.amountMilli)} for paid chat → ${peerAddress} (orderId ${hold.orderId}); captures on reply, releases after ${PAID_CHAT_HOLD_TIMEOUT_MS / 60000} min without one`);
  return { kind: 'charged', hold };
}
