import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { fetchMePaymentCheckout, mergeMePaymentCheckout, resolveMePaymentUrl } from '../src/mobile/app/me/meCheckout.ts';
import {
  clearMeCheckoutRecovery,
  loadMeCheckoutRecovery,
  saveMeCheckoutRecovery,
} from '../src/mobile/app/me/meCheckoutRecovery.ts';

function installStorage(): Storage {
  const values = new Map<string, string>();
  return {
    get length() { return values.size; },
    clear: () => values.clear(),
    getItem: (key) => values.get(key) ?? null,
    key: (index) => [...values.keys()][index] ?? null,
    removeItem: (key) => { values.delete(key); },
    setItem: (key, value) => { values.set(key, String(value)); },
  };
}

test('checkout recovery stores only order routing fields and clears the matching order', () => {
  const host = globalThis as unknown as { window?: { localStorage: Storage } };
  const previous = host.window;
  host.window = { localStorage: installStorage() };
  try {
    saveMeCheckoutRecovery({
      section: 'subscribe',
      orderId: 'sub-1',
      planId: 'me_pro',
      period: 'quarter',
      gateway: 'paypal',
      createdAt: 123,
    });
    assert.deepEqual(loadMeCheckoutRecovery(), {
      section: 'subscribe',
      orderId: 'sub-1',
      planId: 'me_pro',
      period: 'quarter',
      gateway: 'paypal',
      createdAt: 123,
    });
    clearMeCheckoutRecovery('another-order');
    assert.equal(loadMeCheckoutRecovery()?.orderId, 'sub-1');
    clearMeCheckoutRecovery('sub-1');
    assert.equal(loadMeCheckoutRecovery(), null);
  } finally {
    if (previous) host.window = previous;
    else delete host.window;
  }
});

test('a missing order clears stale cross-account recovery instead of showing an error', () => {
  const source = fs.readFileSync(new URL('../src/mobile/app/screens/MePurchaseScreen.tsx', import.meta.url), 'utf8');
  assert.match(source, /if \(!next\) \{\s*clearMeCheckoutRecovery\(recovery\.orderId\);\s*setPhase\('form'\);\s*return;\s*\}/);
  const missingBranch = source.slice(source.indexOf('if (!next)'), source.indexOf('if (!next)') + 180);
  assert.ok(!missingBranch.includes('setSubmitError'), 'missing orders silently reset to a fresh checkout');
});

test('subscription status checks read the authoritative order and preserve the payment handoff', async () => {
  const checkout = await fetchMePaymentCheckout({
    api: {
      getSubscriptionOrder: async () => ({
        success: true,
        subscriptionOrder: {
          orderId: 'sub-2',
          status: 'confirmed',
          payAmount: 199,
          gatewayParams: { approvalUrl: 'https://pay.example/sub-2' },
        },
      }),
    } as never,
    section: 'subscribe',
    orderId: 'sub-2',
  });
  assert.equal(checkout?.status, 'confirmed');
  assert.equal(checkout?.approvalUrl, 'https://pay.example/sub-2');
  const merged = mergeMePaymentCheckout(checkout, {
    ...checkout!,
    approvalUrl: '',
    qrCode: '',
  });
  assert.equal(merged.approvalUrl, 'https://pay.example/sub-2');
});

test('top-up status checks select the requested order rather than a stale previous QR', async () => {
  const checkout = await fetchMePaymentCheckout({
    api: {
      getTopupOrders: async () => ({
        success: true,
        orders: [
          { orderId: 'old', status: 'submitted', gatewayParams: { qrCode: 'old-qr' } },
          { orderId: 'new', status: 'submitted', payAmount: 90, gatewayParams: { qrCode: 'new-qr' } },
        ],
      }),
    } as never,
    section: 'topup',
    orderId: 'new',
  });
  assert.equal(checkout?.orderId, 'new');
  assert.equal(checkout?.qrCode, 'new-qr');
  assert.equal(checkout?.payAmount, 90);
});

test('status checks and checkout summary keep PayPal USD currency formatting', async () => {
  const checkout = await fetchMePaymentCheckout({
    api: {
      getSubscriptionOrder: async () => ({
        success: true,
        subscriptionOrder: {
          orderId: 'sub-paypal-1',
          status: 'submitted',
          payAmount: 9,
          gatewayParams: { approvalUrl: 'https://paypal.example/checkout' },
        },
      }),
    } as never,
    section: 'subscribe',
    orderId: 'sub-paypal-1',
    fallbackAmount: 9,
    fallbackCurrency: 'USD',
  });
  assert.equal(checkout?.payAmount, 9);
  assert.equal(checkout?.payCurrency, 'USD');

  const source = fs.readFileSync(new URL('../src/mobile/app/screens/MePurchaseScreen.tsx', import.meta.url), 'utf8');
  assert.match(source, /const gatewayCharge = amountDue == null \? null : meGatewayCharge\(gateway, amountDue\);/);
  assert.match(source, /formatMeMoney\(gatewayCharge\.amount, gatewayCharge\.currency\)/);
});

test('resolveMePaymentUrl supports approvalUrl and HTTPS qrCode URLs and ignores non-HTTP QR strings', () => {
  assert.equal(
    resolveMePaymentUrl({ approvalUrl: 'https://paypal.example/pay', qrCode: 'https://qr.alipay.com/abc' }),
    'https://paypal.example/pay',
  );
  assert.equal(
    resolveMePaymentUrl({ approvalUrl: '', qrCode: 'https://qr.alipay.com/bax000' }),
    'https://qr.alipay.com/bax000',
  );
  assert.equal(
    resolveMePaymentUrl({ approvalUrl: '', qrCode: 'alipay-raw-token' }),
    '',
  );
  assert.equal(resolveMePaymentUrl(null), '');
});

test('MePurchaseScreen exposes gateway selector for topup and auto-opens resolved payment URLs', () => {
  const source = fs.readFileSync(new URL('../src/mobile/app/screens/MePurchaseScreen.tsx', import.meta.url), 'utf8');
  // Gateway section renders after the topup packages section (not gated on section === 'subscribe').
  const topupIdx = source.indexOf('data-testid="me-topup-packages"');
  const gatewayIdx = source.indexOf('data-testid="me-gateway-section"');
  const summaryIdx = source.indexOf('data-testid="me-checkout-summary"');
  assert.ok(topupIdx > 0 && gatewayIdx > topupIdx && summaryIdx > gatewayIdx);
  // Submit auto-opens resolveMePaymentUrl(result.checkout) so Alipay HTTPS qrCode URLs open immediately.
  assert.match(source, /const autoOpenUrl = resolveMePaymentUrl\(result\.checkout\);/);
  assert.match(source, /openExternal\(autoOpenUrl\)/);
});
