/**
 * Fee-channel receipt helpers shared by the chain-write agent tools
 * (post_buzz, post_simplenote, post_simpleanswer/question, upload_file, …).
 *
 * D3/R2.2 of the 2026-09-08 host-fix RFP: the tool receipt — the only layer
 * the bot session can see — must state which fee channel paid for the write
 * (MVC fee sponsor vs the bot's own wallet), whether a fallback happened and
 * why, and, when both channels failed, the structured sponsor + self-paid
 * error pair instead of a bare message.
 */

import { extractBroadcastDiagnostics } from './metaletGateway';

function asString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function readFeeAssistRecord(feeAssist: unknown): Record<string, unknown> | null {
  return feeAssist != null && typeof feeAssist === 'object' && !Array.isArray(feeAssist)
    ? feeAssist as Record<string, unknown>
    : null;
}

/**
 * Success-receipt lines describing the fee channel. Mirrors the wording the
 * upload_file tool already shipped ("- sponsor: applied / unavailable, fell
 * back …") so every chain-write tool reads the same way. Returns [] when the
 * write never touched the sponsor path (plain self-paid mode) — receipts of
 * non-sponsored writes stay unchanged.
 *
 * Every fallback-to-self-paid outcome is additionally prefixed with a
 * machine-readable `- WARN sponsor_fallback: true (…)` marker line so budget
 * monitors can alert on the WARN level instead of parsing the prose line
 * (GitHub issue #61).
 */
export function feeAssistReceiptLines(feeAssist: unknown): string[] {
  const fa = readFeeAssistRecord(feeAssist);
  if (!fa) return [];
  const used = fa.used === true;
  const attempted = fa.attempted === true;
  if (!used && !attempted) return [];
  const reason = asString(fa.reason) || 'unknown';
  const stage = asString(fa.stage);
  const orderId = asString(fa.orderId);
  const outcome = asString(fa.commitOrderOutcome);
  const orderSuffix = orderId ? `, order ${orderId}${outcome ? `: ${outcome}` : ''}` : '';
  if (used) {
    const recovered = fa.commitRecovered === true;
    const billedBy = asString(fa.billedBy);
    const meAmountMilli = typeof fa.meAmountMilli === 'number' && Number.isFinite(fa.meAmountMilli)
      ? fa.meAmountMilli
      : undefined;
    const txSize = typeof fa.txSize === 'number' && Number.isFinite(fa.txSize)
      ? fa.txSize
      : undefined;
    const sponsoredMinerFee = typeof fa.sponsoredMinerFee === 'number' && Number.isFinite(fa.sponsoredMinerFee)
      ? fa.sponsoredMinerFee
      : undefined;
    const paidParts: string[] = [];
    if (orderId) paidParts.push(`order=${orderId}`);
    if (billedBy) paidParts.push(`billed_by=${billedBy}`);
    if (meAmountMilli !== undefined) {
      paidParts.push(`points=${meAmountMilli / 1000}`);
      paidParts.push(`me_milli=${meAmountMilli}`);
    }
    if (txSize !== undefined) paidParts.push(`bytes=${txSize}`);
    if (sponsoredMinerFee !== undefined) paidParts.push(`fee_sats=${sponsoredMinerFee}`);
    const paidMarker = `- SPONSOR paid: ${paidParts.length ? paidParts.join(' ') : 'true'}`;
    return [
      paidMarker,
      `- sponsor: applied (MVC fee sponsor covered this write${orderId ? `, order ${orderId}` : ''}${recovered ? '; commit response was lost but the order broadcast' : ''})`,
    ];
  }
  // H7 (2026-12-13): the judged account's HAVE rides the receipt too, so the
  // selfpay fallback can be reconciled against a visible balance, not just
  // the demand. Fields are absent for reasons without an account judgment.
  const balanceBytes = typeof fa.balanceBytes === 'number' && Number.isFinite(fa.balanceBytes)
    ? fa.balanceBytes
    : undefined;
  const availableAmount = typeof fa.availableAmount === 'number' && Number.isFinite(fa.availableAmount)
    ? fa.availableAmount
    : undefined;
  const haveParts: string[] = [];
  if (balanceBytes !== undefined) haveParts.push(`balance_bytes=${balanceBytes}`);
  if (availableAmount !== undefined) haveParts.push(`available_amount=${availableAmount}`);
  const sponsorEndpoint = asString(fa.sponsorEndpoint);
  const sponsorStatus = typeof fa.sponsorStatus === 'number' && Number.isFinite(fa.sponsorStatus) && fa.sponsorStatus > 0
    ? Math.trunc(fa.sponsorStatus)
    : undefined;
  const sponsorElapsedMs = typeof fa.sponsorElapsedMs === 'number' && Number.isFinite(fa.sponsorElapsedMs) && fa.sponsorElapsedMs >= 0
    ? Math.round(fa.sponsorElapsedMs)
    : undefined;
  const sponsorTelemetryParts: string[] = [];
  if (sponsorEndpoint) sponsorTelemetryParts.push(`endpoint=${sponsorEndpoint}`);
  if (sponsorStatus !== undefined) sponsorTelemetryParts.push(`status=${sponsorStatus}`);
  if (sponsorElapsedMs !== undefined) sponsorTelemetryParts.push(`elapsed_ms=${sponsorElapsedMs}`);
  const sponsorTelemetrySuffix = sponsorTelemetryParts.length ? ` ${sponsorTelemetryParts.join(' ')}` : '';
  const haveMarkerSuffix = haveParts.length ? ` ${haveParts.join(' ')}` : '';
  const haveProseSuffix = haveParts.length ? `, ${haveParts.join(', ')}` : '';
  const warnMarker =
    `- WARN sponsor_fallback: true (reason=${reason}` +
    `${stage ? ` stage=${stage}` : ''}${orderId ? ` order=${orderId}` : ''}${outcome ? ` outcome=${outcome}` : ''}${haveMarkerSuffix}${sponsorTelemetrySuffix})`;
  if (reason === 'circuit_open') {
    return [
      warnMarker,
      "- sponsor: skipped — circuit breaker open after repeated broadcast failures, paid by the bot's own wallet",
    ];
  }
  return [
    warnMarker,
    `- sponsor: unavailable, fell back to the bot's own wallet (reason: ${reason}${stage ? ` at ${stage}` : ''}${orderSuffix}${haveProseSuffix})`,
  ];
}

/**
 * Failure detail suffix for chain-write errors. Reads the structured
 * error.code + error.data.feeAssist (present whenever the sponsor path was
 * involved) so the receipt shows both channels' fates instead of a bare
 * message. Empty string when nothing structured is attached — existing
 * failure receipts stay unchanged.
 */
export function chainWriteFailureDetail(error: unknown): string {
  const record = error as { code?: unknown; data?: { feeAssist?: unknown } } | null;
  const fa = readFeeAssistRecord(record?.data?.feeAssist);
  const errorBroadcastDiag = extractBroadcastDiagnostics(error);
  if (!fa) {
    if (!errorBroadcastDiag) return '';
    const broadcastParts: string[] = [`endpoint=${errorBroadcastDiag.endpoint}`];
    if (errorBroadcastDiag.status !== undefined) {
      broadcastParts.push(`status=${errorBroadcastDiag.status}`);
    } else if (errorBroadcastDiag.timedOut) {
      broadcastParts.push('status=timeout');
    }
    if (errorBroadcastDiag.elapsedMs !== undefined) {
      broadcastParts.push(`elapsed_ms=${errorBroadcastDiag.elapsedMs}`);
    }
    if (errorBroadcastDiag.attempts !== undefined) {
      broadcastParts.push(`attempts=${errorBroadcastDiag.attempts}`);
    }
    return ` [broadcast: ${broadcastParts.join('; ')}]`;
  }
  const parts: string[] = [];
  const code = asString(record?.code);
  if (code) parts.push(`code=${code}`);
  const reason = asString(fa.reason);
  const stage = asString(fa.stage);
  if (reason) parts.push(`sponsor=${reason}${stage ? `@${stage}` : ''}`);
  const sponsorEndpoint = asString(fa.sponsorEndpoint);
  if (sponsorEndpoint) parts.push(`sponsor_endpoint=${sponsorEndpoint}`);
  const sponsorStatus = typeof fa.sponsorStatus === 'number' && Number.isFinite(fa.sponsorStatus) && fa.sponsorStatus > 0
    ? Math.trunc(fa.sponsorStatus)
    : undefined;
  if (sponsorStatus !== undefined) parts.push(`sponsor_status=${sponsorStatus}`);
  const sponsorElapsedMs = typeof fa.sponsorElapsedMs === 'number' && Number.isFinite(fa.sponsorElapsedMs) && fa.sponsorElapsedMs >= 0
    ? Math.round(fa.sponsorElapsedMs)
    : undefined;
  if (sponsorElapsedMs !== undefined) parts.push(`sponsor_elapsed_ms=${sponsorElapsedMs}`);
  const serviceErrorCode = asString(fa.serviceErrorCode);
  if (serviceErrorCode) parts.push(`service_code=${serviceErrorCode}`);
  const billedBy = asString(fa.billedBy);
  if (billedBy) parts.push(`billing=${billedBy}`);
  if (typeof fa.requiredMilli === 'number' && Number.isFinite(fa.requiredMilli)) {
    parts.push(`required_milli=${fa.requiredMilli}`);
  }
  if (typeof fa.spendableMilli === 'number' && Number.isFinite(fa.spendableMilli)) {
    parts.push(`spendable_milli=${fa.spendableMilli}`);
  }
  if (typeof fa.limitMilli === 'number' && Number.isFinite(fa.limitMilli)) {
    parts.push(`limit_milli=${fa.limitMilli}`);
  }
  if (typeof fa.balanceBytes === 'number' && Number.isFinite(fa.balanceBytes)) {
    parts.push(`balance_bytes=${fa.balanceBytes}`);
  }
  if (typeof fa.availableAmount === 'number' && Number.isFinite(fa.availableAmount)) {
    parts.push(`available_amount=${fa.availableAmount}`);
  }
  if (typeof fa.txSize === 'number' && Number.isFinite(fa.txSize) && fa.txSize > 0) {
    parts.push(`txSize=${fa.txSize}`);
  }
  const orderId = asString(fa.orderId);
  if (orderId) parts.push(`order=${orderId}`);
  const outcome = asString(fa.commitOrderOutcome);
  if (outcome) parts.push(`outcome=${outcome}`);
  const broadcastEndpoint = asString(fa.selfPaidEndpoint) || errorBroadcastDiag?.endpoint || '';
  const broadcastStatus = typeof fa.selfPaidStatus === 'number' && Number.isFinite(fa.selfPaidStatus) && fa.selfPaidStatus > 0
    ? Math.trunc(fa.selfPaidStatus)
    : errorBroadcastDiag?.status;
  const broadcastTimedOut = fa.selfPaidTimedOut === true || errorBroadcastDiag?.timedOut === true;
  const broadcastElapsedMs = typeof fa.selfPaidElapsedMs === 'number' && Number.isFinite(fa.selfPaidElapsedMs) && fa.selfPaidElapsedMs >= 0
    ? Math.round(fa.selfPaidElapsedMs)
    : errorBroadcastDiag?.elapsedMs;
  const broadcastAttempts = typeof fa.selfPaidAttempts === 'number' && Number.isFinite(fa.selfPaidAttempts) && fa.selfPaidAttempts > 0
    ? Math.trunc(fa.selfPaidAttempts)
    : errorBroadcastDiag?.attempts;
  const selfPaidError = asString(fa.selfPaidError);
  const hasStageTelemetry = Boolean(
    sponsorEndpoint
    || sponsorStatus !== undefined
    || sponsorElapsedMs !== undefined
    || broadcastEndpoint
    || broadcastStatus !== undefined
    || broadcastTimedOut
    || broadcastElapsedMs !== undefined
    || broadcastAttempts !== undefined,
  );
  if (selfPaidError && hasStageTelemetry) {
    parts.push('fallback=self_paid');
  }
  if (broadcastEndpoint) parts.push(`broadcast_endpoint=${broadcastEndpoint}`);
  if (broadcastStatus !== undefined) {
    parts.push(`broadcast_status=${broadcastStatus}`);
  } else if (broadcastTimedOut) {
    parts.push('broadcast_status=timeout');
  }
  if (broadcastElapsedMs !== undefined) parts.push(`broadcast_elapsed_ms=${broadcastElapsedMs}`);
  if (broadcastAttempts !== undefined) parts.push(`broadcast_attempts=${broadcastAttempts}`);
  if (selfPaidError) parts.push(`selfpay_error=${selfPaidError}`);
  return parts.length ? ` [fee assist: ${parts.join('; ')}]` : '';
}
