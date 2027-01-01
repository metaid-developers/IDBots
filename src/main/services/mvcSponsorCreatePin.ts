/**
 * Sponsored (traffic-mode) MVC createPin orchestration.
 * Runs the generic sponsor v2 protocol (mvcSponsorClient) for any MetaID pin:
 * unsigned worker draft -> quota preflight -> challenge -> pre -> sign user
 * inputs -> commit, then maintains the MVC spend session state exactly like
 * the broadcast path. Fallback semantics for the createPin main path
 * (2026-09-08 owner rule: a sponsor outage or error must never block the
 * write — auto-switch to the bot's own wallet with an explicit trace):
 * ANY sponsor failure — service_unavailable / no_user_utxo /
 * insufficient_quota / insufficient_traffic / insufficient_me /
 * pre_rejected / commit_failed — falls back to the regular self-paid
 * broadcast (fallbackPolicy 'selfpay', tagged with feeAssist metadata) or
 * throws a TrafficInsufficientError ('strict'). Commit-stage failures
 * reconcile the sponsor order first: an
 * order that actually broadcast resolves as sponsored success, a
 * terminal-dead order falls back safely, and an order still reconciling past
 * the bounded wait budget falls back too (WARN log + feeAssist carry the
 * orderId and order outcome; the residual duplicate-ping risk of a late
 * sponsor recovery is accepted and traceable).
 *
 * Billing currency (2026-11-09 requirements v1.0): when address/info
 * advertises me.trafficBilling the traffic-account order is requested in ME
 * credits (insufficient_me when the credits cannot cover it); otherwise it
 * bills traffic bytes as before.
 */

import {
  createMvcSponsorV2Client,
  getErrorMessage,
  getMvcSponsorCommitMessage,
  isMvcInsufficientSelfPayError,
  isNoUserUtxoDraftError,
  meBillingOf,
  reconcileSponsorOrderAfterCommitFailure,
  signMvcAddressMessage,
  signMvcPreparedUserInputs,
  trafficBalanceBytesOf,
  type MvcSponsorAddressInfo,
  type MvcSponsorTrafficAccount,
  type MvcSponsorV2Client,
  type SponsorBilling,
} from './mvcSponsorClient';
import { appendMetaidLog } from './metaidLog';
import { extractBroadcastDiagnostics } from '../libs/metaletGateway';
import { sponsorErrorLogFields } from './mvcSponsorErrorDiagnostics';
import { isPinRefGuardError } from '../libs/chainPinRefGuard';
import { assertChainWriteAllowed } from '../libs/runtimeDataPaths';
import { noteMeTrafficBillingLive, recordLocalTrafficSpend, sponsorBilledBy } from './trafficAccountService';
import {
  isSponsorBroadcastFailureError,
  isSponsorCircuitOpen,
  recordSponsorBroadcastFailure,
  recordSponsorSuccess,
  sponsorCircuitRecentFailures,
  sponsorCircuitRetryAfterMs,
  SPONSOR_BREAKER_COOLDOWN_MS,
} from './mvcSponsorCircuitBreaker';
import type {
  MvcSponsorFeeAssistMetadata,
  MvcSponsorFeeAssistReason,
  MvcSponsorFeeAssistStage,
} from './mvcSponsorUpload';
import type { CreatePinWorkerSuccess } from './metaidCore';
import type { MvcCachedFundingUtxo } from './mvcSpendSessionState';
import type { TrafficFallbackPolicy } from './trafficSettings';

type SponsorChallenge = Awaited<ReturnType<MvcSponsorV2Client['getChallenge']>>;
type SponsorPreResult = Awaited<ReturnType<MvcSponsorV2Client['preSponsor']>>;
type SponsorCommitResult = Awaited<ReturnType<MvcSponsorV2Client['commitSponsor']>>;

/**
 * Reasons that route a sponsored createPin to the self-paid fallback. Every
 * sponsor failure qualifies (2026-09-08 owner rule: sponsor outage or error
 * auto-switches to the bot's own wallet); commit_failed additionally
 * reconciles the order first so an already-broadcast tx never double-writes.
 */
export type MvcSponsorCreatePinFallbackReason = MvcSponsorFeeAssistReason;

/** feeAssist metadata attached to sponsored/fallback createPin results. */
export interface CreatePinFeeAssistMetadata extends MvcSponsorFeeAssistMetadata {
  txSize?: number;
  /**
   * Sponsor traffic-account byte balance observed when the gate judged
   * `insufficient_traffic` (H7, 2026-12-13). The refusal copy and receipts
   * surface it as `balance_bytes=N` so bots can reconcile the refusal
   * against a balance they can actually see.
   */
  balanceBytes?: number;
  /**
   * Legacy sponsor quota still available when the gate judged
   * `insufficient_quota` (H7, 2026-12-13). Surfaced as `available_amount=N`.
   */
  availableAmount?: number;
}

export interface MvcSponsorCreatePinResult extends CreatePinWorkerSuccess {
  feeAssist: CreatePinFeeAssistMetadata;
}

/**
 * Strict-refusal headers keyed by the account the gate actually judged
 * (H7, 2026-12-13): the one-size "points payment failed" header made bots
 * reconcile a byte-balance refusal against their ME/wallet balance. Reasons
 * without a dedicated account judgment keep the generic header. The
 * structured keys (`reason=`/`stage=`/`order=`) stay byte-identical —
 * downstream receipt parsers depend on them. Wording deliberately avoids
 * the substrings runtime classifiers match on (余额不足 / 额度不足 /
 * 配额不足 — wallet-rescue and quota fingerprints): a sponsor-gate refusal
 * must never be reclassified as a bot-wallet or provider-quota failure.
 */
const TRAFFIC_STRICT_REFUSAL_HEADERS: Partial<Record<MvcSponsorCreatePinFallbackReason, string>> = {
  insufficient_traffic: '赞助字节不够，请检查赞助字节余额或稍后重试',
  insufficient_quota: '赞助配额不够，请检查赞助配额或稍后重试',
  insufficient_me: '积分不够，请检查积分余额或稍后重试',
};

export function formatTrafficStrictFailureMessage(input: {
  reason: MvcSponsorCreatePinFallbackReason;
  stage: MvcSponsorFeeAssistStage;
  orderId?: string;
  detail?: string;
  feeAssist?: Partial<CreatePinFeeAssistMetadata>;
}): string {
  const parts = [`reason=${input.reason}`, `stage=${input.stage}`];
  if (input.orderId) parts.push(`order=${input.orderId}`);
  const fa = input.feeAssist;
  if (fa?.serviceErrorCode) parts.push(`code=${fa.serviceErrorCode}`);
  if (fa?.billedBy) parts.push(`billing=${fa.billedBy}`);
  if (typeof fa?.requiredMilli === 'number' && Number.isFinite(fa.requiredMilli)) {
    parts.push(`required_milli=${fa.requiredMilli}`);
  }
  if (typeof fa?.spendableMilli === 'number' && Number.isFinite(fa.spendableMilli)) {
    parts.push(`spendable_milli=${fa.spendableMilli}`);
  }
  if (typeof fa?.limitMilli === 'number' && Number.isFinite(fa.limitMilli)) {
    parts.push(`limit_milli=${fa.limitMilli}`);
  }
  if (typeof fa?.balanceBytes === 'number' && Number.isFinite(fa.balanceBytes)) {
    parts.push(`balance_bytes=${fa.balanceBytes}`);
  }
  if (typeof fa?.availableAmount === 'number' && Number.isFinite(fa.availableAmount)) {
    parts.push(`available_amount=${fa.availableAmount}`);
  }
  if (typeof fa?.txSize === 'number' && Number.isFinite(fa.txSize) && fa.txSize > 0) {
    parts.push(`txSize=${fa.txSize}`);
  }
  const detailText = input.detail || fa?.detail;
  const detailPart = detailText ? `: ${detailText}` : '';
  const header = TRAFFIC_STRICT_REFUSAL_HEADERS[input.reason] ?? '积分支付失败，请检查积分余额或稍后重试';
  return `${header} (${parts.join(', ')})${detailPart}`;
}

export class TrafficInsufficientError extends Error {
  readonly code = 'mvc_traffic_insufficient';
  readonly reason: MvcSponsorCreatePinFallbackReason;
  readonly stage: MvcSponsorFeeAssistStage;
  readonly orderId?: string;
  readonly feeAssist: CreatePinFeeAssistMetadata;
  readonly data: { feeAssist: CreatePinFeeAssistMetadata };

  constructor(input: {
    message?: string;
    reason: MvcSponsorCreatePinFallbackReason;
    stage: MvcSponsorFeeAssistStage;
    orderId?: string;
    detail?: string;
    feeAssist: CreatePinFeeAssistMetadata;
  }) {
    super(input.message || formatTrafficStrictFailureMessage(input));
    this.name = 'TrafficInsufficientError';
    this.reason = input.reason;
    this.stage = input.stage;
    if (input.orderId !== undefined) this.orderId = input.orderId;
    this.feeAssist = input.feeAssist;
    this.data = { feeAssist: input.feeAssist };
  }
}

export interface MvcSponsorCreatePinInput {
  metabotId: number;
  mnemonic: string;
  walletPath: string;
  mvcAddress: string;
  feeRate: number;
  fallbackPolicy: TrafficFallbackPolicy;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  /** Explicit trafficAccount block (pre-resolved callers / tests); skips resolveTrafficAccount. */
  trafficAccount?: MvcSponsorTrafficAccount;
  /** MetaID pin path (e.g. /protocols/simplemsg), journaled as the spend kind. */
  journalKind?: string;
  /** Order-reconciliation timing after a failed commit (tests override; defaults 5s/30s). */
  commitReconcilePollIntervalMs?: number;
  commitReconcileMaxWaitMs?: number;
}

export interface MvcSponsorCreatePinDeps {
  /** Draft-mode worker run; the caller wraps it with the standard stale-funding session recovery. */
  runDraftWorker: () => Promise<CreatePinWorkerSuccess>;
  /** Regular self-paid broadcast path, used by the 'selfpay' fallback policy. */
  runBroadcastWorker: () => Promise<CreatePinWorkerSuccess>;
  recordSpentOutpoints: (outpoints: string[]) => void;
  replacePendingFundingUtxos: (utxo: MvcCachedFundingUtxo | null) => void;
  /**
   * Optional trafficAccount resolver invoked between challenge and pre
   * (wired to trafficAccountService in production). When it returns
   * undefined — or is not provided — the pre goes out without a
   * trafficAccount and stays on the legacy quota path. billing is the
   * currency the sponsor offers for this address ('me' when address/info
   * advertises me.trafficBilling); the resolver may downgrade it to bytes.
   */
  resolveTrafficAccount?: (ctx: {
    challengeId: string;
    billing: SponsorBilling;
  }) => Promise<MvcSponsorTrafficAccount | undefined>;
}

function normalizeSponsorReason(value: unknown, fallback: MvcSponsorFeeAssistReason): MvcSponsorFeeAssistReason {
  return value === 'insufficient_quota'
    || value === 'insufficient_traffic'
    || value === 'insufficient_me'
    || value === 'service_unavailable'
    || value === 'commit_failed'
    || value === 'pre_rejected'
    || value === 'no_user_utxo'
    || value === 'circuit_open'
    ? value
    : fallback;
}

function isNoUserUtxoDraftFailure(error: unknown): boolean {
  return isMvcInsufficientSelfPayError(error);
}

/** Count one sponsor broadcast failure toward the per-address circuit breaker. */
function noteSponsorBroadcastFailure(metabotId: number, mvcAddress: string, context: string): void {
  if (!mvcAddress) return;
  const { failures, tripped } = recordSponsorBroadcastFailure(mvcAddress);
  if (tripped) {
    appendMetaidLog('WARN', 'Sponsor broadcast-failure circuit breaker tripped — going self-paid for the cooldown', {
      metabotId,
      mvcAddress,
      context,
      failures,
      cooldownMs: SPONSOR_BREAKER_COOLDOWN_MS,
    });
  }
}

function extractSponsorDiagnosticFields(params: {
  error?: unknown;
  quotaBefore?: MvcSponsorAddressInfo;
  trafficAccount?: MvcSponsorTrafficAccount;
  txSize?: number;
}): Pick<
  CreatePinFeeAssistMetadata,
  | 'detail'
  | 'serviceErrorCode'
  | 'sponsorEndpoint'
  | 'sponsorStatus'
  | 'sponsorElapsedMs'
  | 'billedBy'
  | 'requiredMilli'
  | 'spendableMilli'
  | 'limitMilli'
  | 'txSize'
> {
  const errObj = params.error as {
    message?: unknown;
    serviceMessage?: unknown;
    serviceErrorCode?: unknown;
    status?: unknown;
    endpoint?: unknown;
    elapsedMs?: unknown;
    neededMilli?: unknown;
    availableMilli?: unknown;
    limitMilli?: unknown;
  } | undefined;
  const rawDetail = typeof errObj?.serviceMessage === 'string' && errObj.serviceMessage.trim()
    ? errObj.serviceMessage.trim()
    : params.error instanceof Error && params.error.message
      ? params.error.message.trim()
      : '';
  const serviceErrorCode = typeof errObj?.serviceErrorCode === 'string' && errObj.serviceErrorCode.trim()
    ? errObj.serviceErrorCode.trim()
    : undefined;
  const sponsorEndpoint = typeof errObj?.endpoint === 'string' && errObj.endpoint.trim()
    ? errObj.endpoint.trim()
    : undefined;
  const sponsorStatus = typeof errObj?.status === 'number' && Number.isFinite(errObj.status) && errObj.status > 0
    ? Math.trunc(errObj.status)
    : undefined;
  const sponsorElapsedMs = typeof errObj?.elapsedMs === 'number' && Number.isFinite(errObj.elapsedMs) && errObj.elapsedMs >= 0
    ? Math.round(errObj.elapsedMs)
    : undefined;
  const requiredMilli = typeof errObj?.neededMilli === 'number' && Number.isFinite(errObj.neededMilli)
    ? errObj.neededMilli
    : undefined;
  const availableFromErr = typeof errObj?.availableMilli === 'number' && Number.isFinite(errObj.availableMilli)
    ? errObj.availableMilli
    : undefined;
  const spendableFromQuota = meBillingOf(params.quotaBefore)?.spendableMilli;
  const spendableMilli = availableFromErr ?? spendableFromQuota;
  const limitMilli = typeof errObj?.limitMilli === 'number' && Number.isFinite(errObj.limitMilli)
    ? errObj.limitMilli
    : undefined;
  const billedBy = params.trafficAccount?.billing === 'me'
    ? 'me'
    : params.trafficAccount
      ? 'traffic'
      : meBillingOf(params.quotaBefore)?.trafficBilling
        ? 'me'
        : params.quotaBefore
          ? 'quota'
          : undefined;
  return {
    ...(rawDetail ? { detail: rawDetail } : {}),
    ...(serviceErrorCode ? { serviceErrorCode } : {}),
    ...(sponsorEndpoint ? { sponsorEndpoint } : {}),
    ...(sponsorStatus !== undefined ? { sponsorStatus } : {}),
    ...(sponsorElapsedMs !== undefined ? { sponsorElapsedMs } : {}),
    ...(billedBy ? { billedBy } : {}),
    ...(requiredMilli !== undefined ? { requiredMilli } : {}),
    ...(spendableMilli !== undefined ? { spendableMilli } : {}),
    ...(limitMilli !== undefined ? { limitMilli } : {}),
    ...(typeof params.txSize === 'number' && Number.isFinite(params.txSize) && params.txSize > 0
      ? { txSize: params.txSize }
      : {}),
  };
}

export async function runMvcSponsorCreatePin(
  input: MvcSponsorCreatePinInput,
  deps: MvcSponsorCreatePinDeps,
): Promise<MvcSponsorCreatePinResult> {
  const sponsorClient = createMvcSponsorV2Client({ baseUrl: input.baseUrl, fetchImpl: input.fetchImpl });

  const fallbackToSelfPaid = async (params: {
    reason: MvcSponsorCreatePinFallbackReason;
    stage: MvcSponsorFeeAssistStage;
    orderId?: string;
    error?: unknown;
    quotaBefore?: MvcSponsorAddressInfo;
    trafficAccount?: MvcSponsorTrafficAccount;
    txSize?: number;
    advisoryFeeEstimate?: number;
    /** Sponsor-order outcome observed while reconciling a failed commit. */
    commitOrderOutcome?: 'failed' | 'pending' | 'unknown';
  }): Promise<MvcSponsorCreatePinResult> => {
    const diagnostics = extractSponsorDiagnosticFields({
      error: params.error,
      quotaBefore: params.quotaBefore,
      trafficAccount: params.trafficAccount,
      txSize: params.txSize,
    });
    const feeAssist: CreatePinFeeAssistMetadata = {
      attempted: true,
      used: false,
      mode: input.fallbackPolicy === 'strict' ? 'mvc_sponsor_v2' : 'self_paid',
      sponsor: 'mvc_sponsor_v2',
      reason: params.reason,
      stage: params.stage,
      orderId: params.orderId,
      commitOrderOutcome: params.commitOrderOutcome,
      quotaBefore: params.quotaBefore,
      advisoryFeeEstimate: params.advisoryFeeEstimate,
      ...diagnostics,
    };
    // H7 (2026-12-13): attach the judged account's HAVE so strict refusals
    // and selfpay receipts can be reconciled against a balance the bot can
    // actually see ("balance sufficient yet refused" came from the refusal
    // naming only the demand — txSize/required — never the HAVE side).
    if (params.reason === 'insufficient_traffic' && params.quotaBefore) {
      const balanceBytes = trafficBalanceBytesOf(params.quotaBefore);
      if (balanceBytes !== undefined) feeAssist.balanceBytes = balanceBytes;
    } else if (params.reason === 'insufficient_quota' && params.quotaBefore) {
      feeAssist.availableAmount = params.quotaBefore.availableAmount;
    }
    if (input.fallbackPolicy === 'strict') {
      appendMetaidLog('WARN', 'Sponsored MVC createPin failed under strict policy — self-paid fallback blocked', {
        metabotId: input.metabotId,
        mvcAddress: input.mvcAddress,
        reason: params.reason,
        stage: params.stage,
        orderId: params.orderId,
        commitOrderOutcome: params.commitOrderOutcome,
        fallbackPolicy: input.fallbackPolicy,
        ...diagnostics,
      });
      throw new TrafficInsufficientError({
        reason: params.reason,
        stage: params.stage,
        orderId: params.orderId,
        detail: diagnostics.detail,
        feeAssist,
      });
    }
    // Self-pay spends the bot's own wallet — never let that happen silently
    // (the 2026-09-07 outage: exhausted legacy quota forced every traffic-mode
    // pin to self-pay with no trace of why). The WARN log + feeAssist trace
    // keep every fallback visible; the 2026-09-08 hard-fail regression
    // (SPONSOR_BROADCAST_PENDING blocking all writes) is why commit-stage
    // failures now land here too.
    appendMetaidLog('WARN', 'Sponsored MVC createPin falling back to self-paid', {
      metabotId: input.metabotId,
      mvcAddress: input.mvcAddress,
      reason: params.reason,
      stage: params.stage,
      orderId: params.orderId,
      commitOrderOutcome: params.commitOrderOutcome,
      fallbackPolicy: input.fallbackPolicy,
      ...sponsorErrorLogFields(params.error),
    });
    try {
      const broadcastResult = await deps.runBroadcastWorker();
      return { ...broadcastResult, feeAssist };
    } catch (error) {
      // Both channels failed (R1.3/D3): keep the raw self-paid error as the
      // message tail and attach the structured feeAssist so tool receipts can
      // show the sponsor reason AND the self-paid failure side by side. A
      // broke wallet gets the stable INSUFFICIENT_SELFPAY_FUNDS code (D4).
      const rawMessage = getErrorMessage(error, 'unknown error');
      const broadcastDiag = extractBroadcastDiagnostics(error);
      const failedError = error instanceof Error
        ? error as Error & { code?: string; data?: Record<string, unknown> }
        : new Error(rawMessage) as Error & { code?: string; data?: Record<string, unknown> };
      const code = isMvcInsufficientSelfPayError(error)
        ? 'INSUFFICIENT_SELFPAY_FUNDS'
        : typeof failedError.code === 'string' && failedError.code.trim()
          ? failedError.code
          : 'mvc_selfpaid_fallback_failed';
      failedError.code = code;
      failedError.message = `Sponsored MVC createPin fell back to self-paid (sponsor ${params.reason} at ${params.stage}) but the self-paid broadcast failed: ${rawMessage}`;
      const existingData = failedError.data && typeof failedError.data === 'object' ? failedError.data : {};
      failedError.data = {
        ...existingData,
        feeAssist: {
          ...feeAssist,
          ...(broadcastDiag ? {
            selfPaidEndpoint: broadcastDiag.endpoint,
            ...(broadcastDiag.status !== undefined ? { selfPaidStatus: broadcastDiag.status } : {}),
            ...(broadcastDiag.elapsedMs !== undefined ? { selfPaidElapsedMs: broadcastDiag.elapsedMs } : {}),
            ...(broadcastDiag.attempts !== undefined ? { selfPaidAttempts: broadcastDiag.attempts } : {}),
            ...(broadcastDiag.timedOut ? { selfPaidTimedOut: true } : {}),
          } : {}),
          selfPaidError: rawMessage,
        },
      };
      throw failedError;
    }
  };

  if (!input.mvcAddress) {
    return fallbackToSelfPaid({ reason: 'service_unavailable', stage: 'address_info' });
  }

  // R3.2 circuit breaker: after repeated sponsor broadcast failures for this
  // address, skip the sponsor entirely for the cooldown and go self-paid —
  // no doomed orders, no reconcile wait. Sponsored successes reset it.
  if (isSponsorCircuitOpen(input.mvcAddress)) {
    appendMetaidLog('WARN', 'Sponsored MVC createPin skipped — sponsor circuit breaker open, going self-paid', {
      metabotId: input.metabotId,
      mvcAddress: input.mvcAddress,
      recentFailures: sponsorCircuitRecentFailures(input.mvcAddress),
      retryAfterMs: sponsorCircuitRetryAfterMs(input.mvcAddress),
    });
    return fallbackToSelfPaid({ reason: 'circuit_open', stage: 'address_info' });
  }

  let quotaBefore: MvcSponsorAddressInfo;
  try {
    quotaBefore = await sponsorClient.getAddressInfo({ address: input.mvcAddress });
  } catch (error) {
    return fallbackToSelfPaid({ reason: 'service_unavailable', stage: 'address_info', error });
  }

  let draft: NonNullable<CreatePinWorkerSuccess['draft']>;
  let draftSpentOutpoints: string[];
  try {
    const draftResult = await deps.runDraftWorker();
    if (!draftResult.draft || !draftResult.draft.unsignedTxHex) {
      throw new Error('createPin worker did not return an unsigned draft transaction.');
    }
    draft = draftResult.draft;
    draftSpentOutpoints = Array.isArray(draftResult.spentOutpoints)
      ? draftResult.spentOutpoints
      : draft.userInputs.map((utxo) => `${utxo.txId}:${utxo.outputIndex}`);
  } catch (error) {
    // A payload the pin-reference guard blocked is wrong on every channel:
    // falling back to self-paid only re-ran the same block and mislabeled it
    // a sponsor outage ("sponsor service_unavailable at address_info").
    if (isPinRefGuardError(error)) throw error;
    return fallbackToSelfPaid({
      reason: isNoUserUtxoDraftFailure(error) ? 'no_user_utxo' : 'service_unavailable',
      stage: 'address_info',
      error,
      quotaBefore,
    });
  }

  const advisoryFeeEstimate = Math.ceil(draft.estimatedTxSize * input.feeRate);

  let challenge: SponsorChallenge;
  try {
    challenge = await sponsorClient.getChallenge();
  } catch (error) {
    // Every sponsor failure falls back under the 'selfpay' policy (nothing
    // has been broadcast at this stage, so the fallback is always safe).
    const reason = normalizeSponsorReason((error as { reason?: unknown })?.reason, 'service_unavailable');
    return fallbackToSelfPaid({
      reason,
      stage: 'challenge',
      error,
      quotaBefore,
      txSize: draft.estimatedTxSize,
      advisoryFeeEstimate,
    });
  }

  const challengeSignature = await signMvcAddressMessage({
    mnemonic: input.mnemonic,
    path: input.walletPath,
    message: challenge.message,
  });

  const trafficAccount = input.trafficAccount
    ?? await deps.resolveTrafficAccount?.({
      challengeId: challenge.challengeId,
      billing: meBillingOf(quotaBefore)?.trafficBilling ? 'me' : 'bytes',
    });

  // Balance preflight, gated on the billing account the pre will actually use.
  // With a traffic account the pin bills account bytes (or ME credits), so the
  // legacy sponsor quota (availableAmount) is irrelevant — gating on it
  // silently self-paid every traffic-mode pin once a bot's legacy quota ran
  // out (2026-09-07). ME cost stays server-side (secret rate), so the ME
  // preflight only short-circuits an empty balance; pre is authoritative.
  if (trafficAccount?.billing === 'me') {
    const spendableMilli = meBillingOf(quotaBefore)?.spendableMilli;
    if (spendableMilli !== undefined && spendableMilli <= 0) {
      return fallbackToSelfPaid({
        reason: 'insufficient_me',
        stage: 'address_info',
        quotaBefore,
        trafficAccount,
        txSize: draft.estimatedTxSize,
        advisoryFeeEstimate,
      });
    }
  } else if (trafficAccount) {
    const trafficBalanceBytes = trafficBalanceBytesOf(quotaBefore);
    if (trafficBalanceBytes !== undefined && draft.estimatedTxSize > 0 && trafficBalanceBytes < draft.estimatedTxSize) {
      return fallbackToSelfPaid({
        reason: 'insufficient_traffic',
        stage: 'address_info',
        quotaBefore,
        trafficAccount,
        txSize: draft.estimatedTxSize,
        advisoryFeeEstimate,
      });
    }
  } else if (advisoryFeeEstimate > 0 && quotaBefore.availableAmount < advisoryFeeEstimate) {
    return fallbackToSelfPaid({
      reason: 'insufficient_quota',
      stage: 'address_info',
      quotaBefore,
      txSize: draft.estimatedTxSize,
      advisoryFeeEstimate,
    });
  }

  // Isolated-data-dir chain-write gate: preSponsor opens a server-side sponsor
  // order and reserves sponsor UTXOs / ME or traffic credits, and
  // commitSponsor hands ABS a signed tx to broadcast. Fail closed before
  // preSponsor so isolated runs never create orders or freeze balances; draft
  // builds and preflight above stay available.
  assertChainWriteAllowed();

  let pre: SponsorPreResult;
  try {
    pre = await sponsorClient.preSponsor({
      address: input.mvcAddress,
      txHex: draft.unsignedTxHex,
      challengeId: challenge.challengeId,
      publicKey: challengeSignature.publicKey,
      signature: challengeSignature.signature,
      trafficAccount,
    });
  } catch (error) {
    // pre_rejected now falls back too: the sponsor refused the draft but
    // nothing was broadcast, so the bot's own wallet can still deliver.
    // Broadcast-reconciliation rejections here count toward the breaker.
    if (isSponsorBroadcastFailureError(error)) {
      noteSponsorBroadcastFailure(input.metabotId, input.mvcAddress, 'pre');
    }
    const reason = normalizeSponsorReason((error as { reason?: unknown })?.reason, 'pre_rejected');
    return fallbackToSelfPaid({
      reason,
      stage: 'pre',
      error,
      quotaBefore,
      trafficAccount,
      txSize: draft.estimatedTxSize,
      advisoryFeeEstimate,
    });
  }

  let signedTxHex: string;
  try {
    signedTxHex = (await signMvcPreparedUserInputs({
      mnemonic: input.mnemonic,
      walletPath: input.walletPath,
      mvcAddress: input.mvcAddress,
      preparedTxHex: pre.preparedTxHex,
      userInputs: draft.userInputs,
      userInputIndexes: pre.userInputIndexes,
      expectedDraftTxHex: draft.unsignedTxHex,
    })).txHex;
  } catch (error) {
    // Local signing failure: the sponsor never received a signed tx, so the
    // order can never be committed — falling back is double-write-safe.
    appendMetaidLog('WARN', 'Sponsored MVC createPin user-input signing failed — falling back to self-paid', {
      metabotId: input.metabotId,
      orderId: pre.orderId,
      error: getErrorMessage(error, 'user-input signing failed'),
    });
    return fallbackToSelfPaid({
      reason: 'pre_rejected',
      stage: 'commit',
      orderId: pre.orderId,
      error,
      quotaBefore,
      trafficAccount,
      txSize: draft.estimatedTxSize,
      advisoryFeeEstimate,
    });
  }

  const commitMessage = getMvcSponsorCommitMessage({ orderId: pre.orderId, signedTxHex });
  const commitSignature = await signMvcAddressMessage({
    mnemonic: input.mnemonic,
    path: input.walletPath,
    message: commitMessage,
  });

  let commitRecovered = false;
  let commit: SponsorCommitResult;
  try {
    commit = await sponsorClient.commitSponsor({
      orderId: pre.orderId,
      signedTxHex,
      publicKey: commitSignature.publicKey,
      signature: commitSignature.signature,
    });
  } catch (error) {
    // The sponsor already holds our signed tx — reconcile the order before
    // any fallback so a broadcast that merely lost its response resolves as
    // success instead of double-writing. This is the 2026-09-08 outage fix:
    // sponsor-side broadcast failures ([-25]Missing inputs /
    // SPONSOR_BROADCAST_PENDING) used to hard-fail every traffic-mode write.
    const reconciliation = await reconcileSponsorOrderAfterCommitFailure({
      orderId: pre.orderId,
      client: sponsorClient,
      pollIntervalMs: input.commitReconcilePollIntervalMs,
      maxWaitMs: input.commitReconcileMaxWaitMs,
    });
    if (reconciliation.outcome === 'broadcasted' && reconciliation.txId) {
      appendMetaidLog('WARN', 'Sponsored MVC createPin commit failed its response but the order broadcast — resolving as sponsored success', {
        metabotId: input.metabotId,
        orderId: pre.orderId,
        txId: reconciliation.txId,
        commitError: getErrorMessage(error, 'commit failed'),
      });
      // The sponsor did deliver — prove-of-recovery closes the breaker.
      recordSponsorSuccess(input.mvcAddress);
      commit = {
        txId: reconciliation.txId,
        txSize: reconciliation.txSize,
        minerFee: reconciliation.minerFee,
        paySource: reconciliation.paySource,
        meAmountMilli: reconciliation.meAmountMilli,
        raw: { commitRecovered: true },
      };
      commitRecovered = true;
    } else {
      // A still-pending order is abandoned deliberately: the self-paid tx
      // draws from the same address, so the two transactions usually conflict
      // and at most one lands; a duplicate is possible only if the sponsor
      // recovers inside the race window, and the trace below pinpoints it.
      if (isSponsorBroadcastFailureError(error)) {
        noteSponsorBroadcastFailure(input.metabotId, input.mvcAddress, 'commit');
      }
      appendMetaidLog('WARN', 'Sponsored MVC createPin commit failed — falling back to self-paid', {
        metabotId: input.metabotId,
        mvcAddress: input.mvcAddress,
        orderId: pre.orderId,
        commitOrderOutcome: reconciliation.outcome,
        orderStatus: reconciliation.status,
        orderFailureReason: reconciliation.failureReason,
        commitError: getErrorMessage(error, 'commit failed'),
        fallbackPolicy: input.fallbackPolicy,
      });
      return fallbackToSelfPaid({
        reason: 'commit_failed',
        stage: 'commit',
        orderId: pre.orderId,
        error,
        quotaBefore,
        trafficAccount,
        txSize: draft.estimatedTxSize,
        advisoryFeeEstimate,
        commitOrderOutcome: reconciliation.outcome === 'failed' || reconciliation.outcome === 'pending' || reconciliation.outcome === 'unknown'
          ? reconciliation.outcome
          : undefined,
      });
    }
  }

  const sponsoredMinerFee = commit.minerFee ?? pre.minerFee;
  const billedBy = sponsorBilledBy(trafficAccount, commit.paySource ?? pre.paySource);
  const meAmountMilli = billedBy === 'me' ? commit.meAmountMilli ?? pre.meAmountMilli : undefined;
  if (billedBy === 'me') noteMeTrafficBillingLive();
  deps.recordSpentOutpoints(draftSpentOutpoints);
  recordSponsorSuccess(input.mvcAddress);
  // Local spend journal + balance-cache deduction (best-effort, never throws).
  recordLocalTrafficSpend({
    txId: commit.txId,
    botAddress: input.mvcAddress,
    orderId: pre.orderId,
    txSize: commit.txSize,
    sponsoredMinerFee,
    savedFee: sponsoredMinerFee,
    billedBy,
    meAmountMilli,
    kind: input.journalKind,
  });
  const changeUtxo: MvcCachedFundingUtxo | null = draft.changeOutput
    ? {
      txId: commit.txId,
      outputIndex: draft.changeOutput.outputIndex,
      satoshis: draft.changeOutput.satoshis,
      address: input.mvcAddress,
      height: -1,
    }
    : null;
  deps.replacePendingFundingUtxos(changeUtxo);

  let quotaAfter: MvcSponsorAddressInfo | undefined;
  try {
    quotaAfter = await sponsorClient.getAddressInfo({ address: input.mvcAddress });
  } catch {
    quotaAfter = undefined;
  }

  return {
    txids: [commit.txId],
    pinId: `${commit.txId}i0`,
    totalCost: sponsoredMinerFee,
    spentOutpoints: draftSpentOutpoints,
    changeUtxo,
    feeAssist: {
      attempted: true,
      used: true,
      mode: 'mvc_sponsor_v2',
      sponsor: 'mvc_sponsor_v2',
      stage: 'done',
      orderId: pre.orderId,
      commitRecovered: commitRecovered || undefined,
      quotaBefore,
      quotaAfter,
      advisoryFeeEstimate,
      sponsoredMinerFee,
      savedFee: sponsoredMinerFee,
      txSize: commit.txSize,
      billedBy,
      meAmountMilli,
    },
  };
}
