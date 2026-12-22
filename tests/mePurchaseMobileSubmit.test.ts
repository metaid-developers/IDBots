// S9-A subscription order — mobile client slice.
//
// The endpoint is not deployed yet (2026-11-05 07:xx /v1/me/subscription*
// still answers 404), so these tests pin the CLIENT contract:
//
//   1. the 订阅 branch builds a submitSubscriptionOrder request
//      ({planId, period, channel:'mobile', ...}) — never a packageId;
//   2. the 充值 branch still builds submitTopupOrder ({packageId, ...}) —
//      never a planId (before this slice the screen sent a planId to
//      submitTopupOrder, which is why a free tier could never subscribe);
//   3. success order ids come from the matching response envelope only
//      (subscriptionOrder.orderId vs submission.order.orderId);
//   4. a 404 featureUnavailable surfaces on the FIRST answer — one IPC call,
//      no retry into a duplicate order;
//   5. the screen itself routes through the helper (source-level guard);
//   6. a server-declined payment-return target (optional on the wire) is
//      retried once without it — same idempotency key — so it can never
//      block the checkout; every other failure is still a single call.
//
// Run: node --test tests/mePurchaseMobileSubmit.test.ts

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  buildMePurchaseOrderRequest,
  submitMePurchaseOrder,
  type MePurchaseSubmitApi,
} from '../src/mobile/app/me/purchaseSubmit.ts';
import { buildMePaymentReturnContext } from '../src/renderer/components/me/mePayment.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const SCREEN_SOURCE = readFileSync(
  path.join(here, '..', 'src/mobile/app/screens/MePurchaseScreen.tsx'),
  'utf8',
);

interface RecordedCall {
  method: 'submitSubscriptionOrder' | 'submitTopupOrder';
  input: Record<string, unknown>;
}

function fakeApi(answers: {
  subscription?: Record<string, unknown>;
  topup?: Record<string, unknown>;
}): MePurchaseSubmitApi & { calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  return {
    calls,
    submitSubscriptionOrder: async (input) => {
      calls.push({ method: 'submitSubscriptionOrder', input: input as unknown as Record<string, unknown> });
      return (answers.subscription ?? { success: true, subscriptionOrder: { orderId: 'sub-1' } }) as never;
    },
    submitTopupOrder: async (input) => {
      calls.push({ method: 'submitTopupOrder', input: input as unknown as Record<string, unknown> });
      return (answers.topup ?? { success: true, submission: { order: { orderId: 'top-1' } } }) as never;
    },
  };
}

/**
 * API whose answers are consumed in call order per method (the last one
 * repeats) — for flows whose second answer must differ from the first.
 */
function scriptedApi(script: {
  subscription?: Array<Record<string, unknown>>;
  topup?: Array<Record<string, unknown>>;
}): MePurchaseSubmitApi & { calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const answer = (
    method: RecordedCall['method'],
    input: Record<string, unknown>,
    queue: Array<Record<string, unknown>>,
  ) => {
    calls.push({ method, input });
    return (queue.length > 1 ? queue.shift() : queue[0]) as never;
  };
  return {
    calls,
    submitSubscriptionOrder: async (input) => answer(
      'submitSubscriptionOrder',
      input as unknown as Record<string, unknown>,
      script.subscription ?? [{ success: true, subscriptionOrder: { orderId: 'sub-1' } }],
    ),
    submitTopupOrder: async (input) => answer(
      'submitTopupOrder',
      input as unknown as Record<string, unknown>,
      script.topup ?? [{ success: true, submission: { order: { orderId: 'top-1' } } }],
    ),
  };
}

// The 2026-12-13 iOS web report, verbatim: the server declined the optional
// payment-return target because its per-environment allow-list was empty.
const RETURN_TO_DECLINED = {
  success: false,
  error: 'payment return target is not allowed: no PWA return origins are configured for this environment',
  errorCode: 'RETURN_TO_NOT_ALLOWED',
};

test('subscribe builds a subscription request carrying planId + period + channel=mobile', () => {
  const request = buildMePurchaseOrderRequest({
    section: 'subscribe',
    planId: 'plan-pro',
    packageId: 'pkg-99',
    period: 'quarter',
    voucherUrl: 'https://gateway/voucher.png',
    voucherRemark: '订阅 Pro / 季度',
    now: 1793835740777,
  });
  assert.ok(request);
  assert.equal(request.kind, 'subscribe');
  assert.deepEqual(request.input, {
    planId: 'plan-pro',
    period: 'quarter',
    channel: 'mobile',
    gateway: 'alipay',
    voucherUrl: 'https://gateway/voucher.png',
    voucherRemark: '订阅 Pro / 季度',
    // R2.2-stable key: UTC day-stamp, subject + period — abandoned
    // checkouts resume instead of stacking payable duplicates.
    idempotencyKey: 'mobile-subscribe-plan-pro-quarter-alipay-2026-11-04',
  });
  // The充值 subject must never leak into the subscription request.
  assert.equal('packageId' in request.input, false);
  assert.equal('periodDays' in request.input, false);
});

test('idempotency keys are stable within a UTC day and differ across subjects/periods/days', () => {
  const sameDayLater = buildMePurchaseOrderRequest({
    section: 'subscribe', planId: 'plan-pro', period: 'quarter', now: 1793835740777 + 600_000,
  });
  assert.equal(
    sameDayLater && sameDayLater.kind === 'subscribe' ? sameDayLater.input.idempotencyKey : '',
    'mobile-subscribe-plan-pro-quarter-alipay-2026-11-04',
    'same subject+period on the same UTC day must reuse the SAME key (server dedup)',
  );
  const twoDaysLater = buildMePurchaseOrderRequest({
    section: 'subscribe', planId: 'plan-pro', period: 'quarter', now: 1793835740777 + 2 * 86_400_000,
  });
  assert.equal(
    twoDaysLater && twoDaysLater.kind === 'subscribe' ? twoDaysLater.input.idempotencyKey : '',
    'mobile-subscribe-plan-pro-quarter-alipay-2026-11-06',
  );
  const otherPeriod = buildMePurchaseOrderRequest({
    section: 'subscribe', planId: 'plan-pro', period: 'year', now: 1793835740777,
  });
  assert.notEqual(
    otherPeriod && otherPeriod.kind === 'subscribe' ? otherPeriod.input.idempotencyKey : '',
    'mobile-subscribe-plan-pro-quarter-alipay-2026-11-04',
    'a different period is a different product, never the same order',
  );
});

test('topup keeps the package channel and never forwards a planId', () => {
  const request = buildMePurchaseOrderRequest({
    section: 'topup',
    planId: 'plan-pro',
    packageId: 'pkg-99',
    period: 'month',
    voucherRemark: '充值 99',
    now: 42,
  });
  assert.ok(request);
  assert.equal(request.kind, 'topup');
  assert.equal(request.input.packageId, 'pkg-99');
  assert.equal(request.input.periodDays, undefined);
  assert.equal(request.input.gateway, 'alipay');
  assert.equal(request.input.voucherRemark, '充值 99');
  assert.equal(request.input.idempotencyKey, 'mobile-topup-pkg-99-alipay-1970-01-01');
  assert.equal('planId' in request.input, false);
  assert.equal('channel' in request.input, false);
});

test('no selected subject yields no request (both sections)', () => {
  assert.equal(buildMePurchaseOrderRequest({
    section: 'subscribe', planId: '', packageId: 'pkg-99', period: 'month',
  }), null);
  assert.equal(buildMePurchaseOrderRequest({
    section: 'topup', planId: 'plan-pro', packageId: '', period: 'month',
  }), null);
});

test('subscribe success reads subscriptionOrder.orderId, not the topup envelope', async () => {
  const api = fakeApi({
    subscription: { success: true, subscriptionOrder: { orderId: 'sub-77' }, submission: { order: { orderId: 'wrong' } } },
  });
  const request = buildMePurchaseOrderRequest({ section: 'subscribe', planId: 'plan-pro', period: 'year', now: 1 });
  assert.ok(request);
  const result = await submitMePurchaseOrder(api, request);
  assert.deepEqual(result, { ok: true, orderId: 'sub-77' });
  assert.equal(api.calls.length, 1);
  assert.equal(api.calls[0].method, 'submitSubscriptionOrder');
  assert.equal(api.calls[0].input.channel, 'mobile');
});

test('topup success still reads submission.order.orderId from submitTopupOrder', async () => {
  const api = fakeApi({
    topup: { success: true, submission: { order: { orderId: 'top-88' } }, subscriptionOrder: { orderId: 'wrong' } },
  });
  const request = buildMePurchaseOrderRequest({ section: 'topup', packageId: 'pkg-9', period: 'month', now: 1 });
  assert.ok(request);
  const result = await submitMePurchaseOrder(api, request);
  assert.deepEqual(result, { ok: true, orderId: 'top-88' });
  assert.deepEqual(api.calls.map((call) => call.method), ['submitTopupOrder']);
});

test('subscribe success carries the server-priced payAmount through (2026-11-10 P1)', async () => {
  const api = fakeApi({
    subscription: { success: true, subscriptionOrder: { orderId: 'sub-9', payAmount: 267.3 } },
  });
  const request = buildMePurchaseOrderRequest({ section: 'subscribe', planId: 'plan-pro', period: 'quarter', now: 1 });
  assert.ok(request);
  const result = await submitMePurchaseOrder(api, request);
  assert.deepEqual(result, { ok: true, orderId: 'sub-9', payAmount: 267.3 });
});

test('topup success carries the server-priced payAmount through when present', async () => {
  const api = fakeApi({
    topup: { success: true, submission: { order: { orderId: 'top-9', payAmount: 30 } } },
  });
  const request = buildMePurchaseOrderRequest({ section: 'topup', packageId: 'pkg-9', period: 'month', now: 1 });
  assert.ok(request);
  const result = await submitMePurchaseOrder(api, request);
  assert.deepEqual(result, { ok: true, orderId: 'top-9', payAmount: 30 });
});

test('a response without payAmount omits the field (no fabricated amount)', async () => {
  const api = fakeApi({
    subscription: { success: true, subscriptionOrder: { orderId: 'sub-10' } },
  });
  const request = buildMePurchaseOrderRequest({ section: 'subscribe', planId: 'plan-pro', period: 'month', now: 1 });
  assert.ok(request);
  const result = await submitMePurchaseOrder(api, request);
  assert.deepEqual(result, { ok: true, orderId: 'sub-10' });
  assert.equal(result.payAmount, undefined);
});

test('404 featureUnavailable surfaces after exactly one call — no retry', async () => {
  for (const section of ['subscribe', 'topup'] as const) {
    const api = fakeApi({
      subscription: { success: false, error: 'endpoint not found', errorCode: 'FEATURE_UNAVAILABLE', featureUnavailable: true },
      topup: { success: false, error: 'endpoint not found', errorCode: 'FEATURE_UNAVAILABLE', featureUnavailable: true },
    });
    const request = buildMePurchaseOrderRequest(
      section === 'subscribe'
        ? { section, planId: 'plan-pro', period: 'month', now: 1 }
        : { section, packageId: 'pkg-9', period: 'month', now: 1 },
    );
    assert.ok(request);
    const result = await submitMePurchaseOrder(api, request);
    assert.deepEqual(result, { ok: false, orderId: '', error: 'endpoint not found', errorCode: 'FEATURE_UNAVAILABLE' });
    assert.equal(api.calls.length, 1, `${section}: a 404 must not be replayed`);
  }
});

test('server payment handoff and proration survive the mobile submit projection', async () => {
  const api = fakeApi({
    subscription: {
      success: true,
      subscriptionOrder: {
        orderId: 'sub-checkout',
        status: 'submitted',
        payAmount: 450,
        listAmountCny: 500,
        creditCny: 50,
        gatewayParams: { approvalUrl: 'https://pay.example/checkout', qrCode: 'pay-now' },
      },
    },
  });
  const request = buildMePurchaseOrderRequest({ section: 'subscribe', planId: 'plan-pro', period: 'year', now: 1 });
  assert.ok(request);
  const result = await submitMePurchaseOrder(api, request);
  assert.equal(result.checkout?.approvalUrl, 'https://pay.example/checkout');
  assert.equal(result.checkout?.qrCode, 'pay-now');
  assert.equal(result.checkout?.listAmountCny, 500);
  assert.equal(result.checkout?.creditAppliedCny, 50);
});

test('mobile payment return context reaches both purchase request types', () => {
  const subscription = buildMePurchaseOrderRequest({
    section: 'subscribe', planId: 'me_standard', period: 'month', gateway: 'paypal',
    ...buildMePaymentReturnContext({
      idbotsMobile: { isMobile: true, shell: 'pwa' },
      location: { href: 'https://app.idbots.world/app/' },
    })!,
  });
  assert.equal(subscription?.kind, 'subscribe');
  if (subscription?.kind === 'subscribe') {
    assert.equal(subscription.input.clientForm, 'pwa');
    assert.equal(subscription.input.returnTo, 'https://app.idbots.world/app/');
  }
  const topup = buildMePurchaseOrderRequest({
    section: 'topup', packageId: 'pkg-1', period: 'month', gateway: 'alipay',
    ...buildMePaymentReturnContext({ idbotsMobile: { isMobile: true, shell: 'capacitor' } })!,
  });
  assert.equal(topup?.kind, 'topup');
  if (topup?.kind === 'topup') {
    assert.equal(topup.input.clientForm, 'native');
    assert.equal(topup.input.returnTo, 'idbots://app/');
  }
});

test('a declined payment return target never blocks the checkout — subscribe', async () => {
  const api = scriptedApi({
    subscription: [RETURN_TO_DECLINED, { success: true, subscriptionOrder: { orderId: 'sub-rt', payAmount: 49 } }],
  });
  const request = buildMePurchaseOrderRequest({
    section: 'subscribe', planId: 'me_standard', period: 'month', gateway: 'alipay', now: 1,
    clientForm: 'pwa', returnTo: 'https://app.idbots.world/app/',
  });
  assert.ok(request);
  const result = await submitMePurchaseOrder(api, request);
  assert.deepEqual(result, { ok: true, orderId: 'sub-rt', payAmount: 49 });
  assert.deepEqual(api.calls.map((call) => call.method), ['submitSubscriptionOrder', 'submitSubscriptionOrder']);
  const [declined, retried] = api.calls.map((call) => call.input);
  assert.equal(declined.returnTo, 'https://app.idbots.world/app/');
  assert.equal('returnTo' in retried, false, 'the retry carries no return target');
  // Everything else is unchanged — the same key makes the server replay
  // instead of duplicating, and the client form is accepted without a target.
  for (const field of ['planId', 'period', 'channel', 'gateway', 'idempotencyKey', 'clientForm']) {
    assert.equal(retried[field], declined[field], `${field} is unchanged by the retry`);
  }
  assert.equal(retried.clientForm, 'pwa');
});

test('a declined payment return target never blocks the checkout — topup', async () => {
  const api = scriptedApi({
    topup: [RETURN_TO_DECLINED, { success: true, submission: { order: { orderId: 'top-rt', payAmount: 30 } } }],
  });
  const request = buildMePurchaseOrderRequest({
    section: 'topup', packageId: 'pkg-1', period: 'month', gateway: 'alipay', now: 1,
    clientForm: 'pwa', returnTo: 'https://app.idbots.world/app/',
  });
  assert.ok(request);
  const result = await submitMePurchaseOrder(api, request);
  assert.deepEqual(result, { ok: true, orderId: 'top-rt', payAmount: 30 });
  assert.deepEqual(api.calls.map((call) => call.method), ['submitTopupOrder', 'submitTopupOrder']);
  const [declined, retried] = api.calls.map((call) => call.input);
  assert.equal('returnTo' in retried, false);
  for (const field of ['packageId', 'gateway', 'idempotencyKey', 'clientForm']) {
    assert.equal(retried[field], declined[field], `${field} is unchanged by the retry`);
  }
});

test('the decline is recognised with or without the machine errorCode', async () => {
  for (const [variant, orderId] of [
    [{ ...RETURN_TO_DECLINED, errorCode: '' }, 'sub-rt2'],
    [{ success: false, error: 'error', errorCode: 'RETURN_TO_NOT_ALLOWED' }, 'sub-rt3'],
  ] as const) {
    const api = scriptedApi({ subscription: [variant, { success: true, subscriptionOrder: { orderId } }] });
    const request = buildMePurchaseOrderRequest({
      section: 'subscribe', planId: 'me_standard', period: 'month', now: 1,
      clientForm: 'pwa', returnTo: 'https://app.idbots.world/app/',
    });
    assert.ok(request);
    assert.deepEqual(await submitMePurchaseOrder(api, request), { ok: true, orderId });
    assert.equal(api.calls.length, 2);
  }
});

test('any other failure is returned as-is — never replayed', async () => {
  const failures = [
    { success: false, error: 'too many subscription orders created in a short window, retry later', errorCode: 'LIMIT_EXCEEDED' },
    { success: false, error: 'plan downgrade is not allowed while a subscription is active', errorCode: 'PLAN_DOWNGRADE_NOT_ALLOWED' },
    { success: false, error: 'subscription required', errorCode: 'SUBSCRIPTION_REQUIRED' },
    { success: false, error: 'endpoint not found', errorCode: 'FEATURE_UNAVAILABLE', featureUnavailable: true },
  ];
  for (const failure of failures) {
    const api = scriptedApi({ subscription: [failure] });
    const request = buildMePurchaseOrderRequest({
      section: 'subscribe', planId: 'me_standard', period: 'month', now: 1,
      clientForm: 'pwa', returnTo: 'https://app.idbots.world/app/',
    });
    assert.ok(request);
    assert.deepEqual(
      await submitMePurchaseOrder(api, request),
      { ok: false, orderId: '', error: failure.error, errorCode: failure.errorCode },
    );
    assert.equal(api.calls.length, 1, `${failure.errorCode}: must not be replayed`);
  }
});

test('a checkout that carries no return target is never replayed', async () => {
  const api = scriptedApi({ subscription: [RETURN_TO_DECLINED] });
  const request = buildMePurchaseOrderRequest({
    section: 'subscribe', planId: 'me_standard', period: 'month', now: 1, clientForm: 'pwa',
  });
  assert.ok(request);
  assert.equal('returnTo' in request.input, false);
  const result = await submitMePurchaseOrder(api, request);
  assert.equal(result.ok, false);
  assert.equal(api.calls.length, 1);
});

test('the retry needs the idempotency key — without one there is no retry at all', async () => {
  const api = scriptedApi({ topup: [RETURN_TO_DECLINED] });
  const result = await submitMePurchaseOrder(api, {
    kind: 'topup',
    input: {
      packageId: 'pkg-1', gateway: 'alipay', idempotencyKey: '',
      clientForm: 'pwa', returnTo: 'https://app.idbots.world/app/',
    },
  });
  assert.equal(result.ok, false);
  assert.equal(api.calls.length, 1);
});

test('a retry that is declined again is reported — the fallback never loops', async () => {
  const api = scriptedApi({ subscription: [RETURN_TO_DECLINED, RETURN_TO_DECLINED] });
  const request = buildMePurchaseOrderRequest({
    section: 'subscribe', planId: 'me_standard', period: 'month', now: 1,
    clientForm: 'pwa', returnTo: 'https://app.idbots.world/app/',
  });
  assert.ok(request);
  assert.deepEqual(
    await submitMePurchaseOrder(api, request),
    { ok: false, orderId: '', error: RETURN_TO_DECLINED.error, errorCode: 'RETURN_TO_NOT_ALLOWED' },
  );
  assert.equal(api.calls.length, 2);
});

test('gateway choice is part of the subscription idempotency key', () => {
  const alipay = buildMePurchaseOrderRequest({ section: 'subscribe', planId: 'plan-pro', period: 'month', gateway: 'alipay', now: 1 });
  const paypal = buildMePurchaseOrderRequest({ section: 'subscribe', planId: 'plan-pro', period: 'month', gateway: 'paypal', now: 1 });
  assert.ok(alipay && paypal);
  assert.notEqual(alipay.input.idempotencyKey, paypal.input.idempotencyKey);
});

test('paypal checkout fallback currency stays USD when server omits payCurrency', async () => {
  const api = fakeApi({
    subscription: {
      success: true,
      subscriptionOrder: {
        orderId: 'sub-paypal-usd',
        status: 'submitted',
        payAmount: 9,
        gatewayParams: { approvalUrl: 'https://paypal.example/approve' },
      },
    },
  });
  const request = buildMePurchaseOrderRequest({
    section: 'subscribe', planId: 'me_standard', period: 'month', gateway: 'paypal', now: 1,
  });
  assert.ok(request);
  const result = await submitMePurchaseOrder(api, request);
  assert.equal(result.ok, true);
  assert.equal(result.checkout?.payAmount, 9);
  assert.equal(result.checkout?.payCurrency, 'USD');
});

test('the screen routes both branches through the helper and persists checkout recovery', () => {
  assert.match(SCREEN_SOURCE, /buildMePurchaseOrderRequest\(\{/);
  assert.match(SCREEN_SOURCE, /submitMePurchaseOrder\(window\.electron\.mePoints, request\)/);
  assert.match(SCREEN_SOURCE, /saveMeCheckoutRecovery\(\{/);
  assert.match(SCREEN_SOURCE, /fetchMePaymentCheckout\(\{/);
  assert.equal(SCREEN_SOURCE.includes('submitTopupOrder('), false);
  assert.equal(SCREEN_SOURCE.includes('packageId,\n        periodDays'), false);
});
