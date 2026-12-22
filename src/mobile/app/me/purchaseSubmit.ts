import {
  buildMeOrderIdempotencyKey,
  isMeReturnToRejected,
  normalizeMePaymentCheckout,
  type MePaymentCheckout,
} from '../../../renderer/components/me/mePayment.ts';
import type { MePeriod } from './mePointsStore';

export type MePurchaseSubmitSection = 'subscribe' | 'topup';
export type MePaymentGateway = 'alipay' | 'paypal';

export interface MeSubscriptionOrderInput {
  planId: string;
  period: MePeriod;
  channel: 'mobile';
  gateway?: MePaymentGateway;
  voucherUrl?: string;
  voucherRemark?: string;
  idempotencyKey: string;
  clientForm?: 'pwa' | 'native';
  returnTo?: string;
}

export interface MeTopupOrderInput {
  packageId: string;
  periodDays?: number;
  gateway?: MePaymentGateway;
  voucherUrl?: string;
  voucherRemark?: string;
  idempotencyKey: string;
  clientForm?: 'pwa' | 'native';
  returnTo?: string;
}

export type MePurchaseOrderRequest =
  | { kind: 'subscribe'; input: MeSubscriptionOrderInput }
  | { kind: 'topup'; input: MeTopupOrderInput };

export interface MePurchaseOrderResponse {
  success: boolean;
  error?: string;
  errorCode?: string;
  featureUnavailable?: boolean;
}

export interface MePaymentOrder {
  orderId: string;
  status?: string;
  packageId?: string;
  planId?: string;
  period?: string;
  channel?: string;
  createdAt?: number;
  meMilli?: number;
  priceCny?: number;
  amountCny?: number;
  payAmount?: number;
  payCurrency?: string;
  gatewayParams?: unknown;
  rejectReason?: string;
  breakdown?: Record<string, unknown>;
}

export interface MeSubscriptionOrderResponse extends MePurchaseOrderResponse {
  subscriptionOrder?: MePaymentOrder;
}

export interface MeTopupOrderResponse extends MePurchaseOrderResponse {
  submission?: { order?: MePaymentOrder | null };
}

export interface MePurchaseSubmitApi {
  submitSubscriptionOrder: (input: MeSubscriptionOrderInput) => Promise<MeSubscriptionOrderResponse>;
  submitTopupOrder: (input: MeTopupOrderInput) => Promise<MeTopupOrderResponse>;
}

export interface MePurchaseSubmitResult {
  ok: boolean;
  orderId: string;
  payAmount?: number;
  orderCreatedAt?: number;
  checkout?: MePaymentCheckout;
  error?: string;
  errorCode?: string;
}

export function buildMePurchaseOrderRequest(args: {
  section: MePurchaseSubmitSection;
  planId?: string | null;
  packageId?: string | null;
  period: MePeriod;
  periodDays?: number;
  gateway?: MePaymentGateway;
  voucherUrl?: string;
  voucherRemark?: string;
  generation?: number;
  now?: number;
  clientForm?: 'pwa' | 'native';
  returnTo?: string;
}): MePurchaseOrderRequest | null {
  const subjectId = args.section === 'subscribe' ? args.planId : args.packageId;
  if (!subjectId) return null;
  const gateway = args.gateway ?? 'alipay';
  const idempotencyKey = buildMeOrderIdempotencyKey({
    scope: 'mobile',
    section: args.section,
    subjectId,
    period: args.period,
    gateway,
    generation: args.generation,
    now: args.now,
  });
  const common = {
    gateway,
    voucherUrl: args.voucherUrl,
    voucherRemark: args.voucherRemark,
    idempotencyKey,
    ...(args.clientForm ? { clientForm: args.clientForm } : {}),
    ...(args.returnTo ? { returnTo: args.returnTo } : {}),
  };
  if (args.section === 'subscribe') {
    return {
      kind: 'subscribe',
      input: { planId: subjectId, period: args.period, channel: 'mobile', ...common },
    };
  }
  return { kind: 'topup', input: { packageId: subjectId, periodDays: args.periodDays, ...common } };
}

function successResult(
  order: MePaymentOrder | null | undefined,
  gateway?: MePaymentGateway,
): MePurchaseSubmitResult {
  const orderId = order?.orderId ?? '';
  const fallbackCurrency = gateway === 'paypal' ? 'USD' : 'CNY';
  const checkout = normalizeMePaymentCheckout(order, 0, fallbackCurrency);
  return {
    ok: true,
    orderId,
    ...(typeof order?.payAmount === 'number' && Number.isFinite(order.payAmount)
      ? { payAmount: order.payAmount }
      : {}),
    ...(typeof order?.createdAt === 'number' && Number.isFinite(order.createdAt)
      ? { orderCreatedAt: order.createdAt }
      : {}),
    ...(checkout && (checkout.approvalUrl || checkout.qrCode) ? { checkout } : {}),
  };
}

async function submitOnce(
  api: MePurchaseSubmitApi,
  request: MePurchaseOrderRequest,
): Promise<MePurchaseSubmitResult> {
  if (request.kind === 'subscribe') {
    const res = await api.submitSubscriptionOrder(request.input);
    return res.success
      ? successResult(res.subscriptionOrder, request.input.gateway)
      : { ok: false, orderId: '', error: res.error, errorCode: res.errorCode };
  }
  const res = await api.submitTopupOrder(request.input);
  return res.success
    ? successResult(res.submission?.order, request.input.gateway)
    : { ok: false, orderId: '', error: res.error, errorCode: res.errorCode };
}

function withoutReturnToField<T extends { returnTo?: string }>(input: T): T {
  const copy = { ...input };
  delete copy.returnTo;
  return copy;
}

/**
 * The same purchase request minus its payment-return target. The client form
 * stays — the server accepts a form without a target and still resolves the
 * return page from the order.
 */
function withoutReturnTo(request: MePurchaseOrderRequest): MePurchaseOrderRequest {
  return request.kind === 'subscribe'
    ? { kind: 'subscribe', input: withoutReturnToField(request.input) }
    : { kind: 'topup', input: withoutReturnToField(request.input) };
}

export async function submitMePurchaseOrder(
  api: MePurchaseSubmitApi,
  request: MePurchaseOrderRequest,
): Promise<MePurchaseSubmitResult> {
  const first = await submitOnce(api, request);
  // The return target is an optional checkout extra (the "Return to IDBots"
  // entrance on the gateway return page). A server whose allow-list is missing
  // or does not cover this origin declines it, and that must not block the
  // payment: the same checkout goes out once more without the target. The
  // declined call validated the pair before persisting anything and the retry
  // keeps the idempotency key, so it can never double-submit.
  if (
    first.ok
    || !request.input.returnTo
    || !request.input.idempotencyKey
    || !isMeReturnToRejected(first.errorCode ?? '', first.error ?? '')
  ) {
    return first;
  }
  return submitOnce(api, withoutReturnTo(request));
}
