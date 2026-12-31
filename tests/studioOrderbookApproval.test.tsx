import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Provider } from 'react-redux';
import { configureStore } from '@reduxjs/toolkit';
import cowork, { enqueuePendingPermission } from '../src/renderer/store/slices/coworkSlice';
import { i18nService } from '../src/renderer/services/i18n';
import type { CoworkPermissionRequest } from '../src/renderer/types/cowork';
import CoworkPermissionOverlay, { permissionsForOverlay } from '../src/renderer/components/cowork/CoworkPermissionOverlay';
import { OrderbookApprovalCard, OrderbookApprovalProvider, useStudioOrderbookApproval } from '../src/renderer/components/cowork/OrderbookApprovalCard';
import {
  isOrderbookApproval, orderbookApprovalResult, studioOrderbookApproval,
} from '../src/renderer/components/cowork/orderbookApproval';

const question = 'Confirm buying 1 MC on MC/SPACE? Original host question.';

const buy = {
  side: 'buy', pair: 'MC/SPACE', requestedAmount: '1 MC', estimatedFill: '1 MC', approvedAmount: '1 MC',
  avgPrice: '0.0095 SPACE/MC', totalQuote: '0.0095 SPACE', maxTotalQuote: '0.009785 SPACE',
  priceGuard: 'slippage ±3%', protocolFee: '0.0000095 SPACE', legs: 2,
  estimatedNetworkFee: '0.000003 SPACE (300 sats)',
};

function request(
  details: Record<string, unknown> = buy,
  tool = 'orderbook_take',
): CoworkPermissionRequest {
  return {
    requestId: 'trade-1', sessionId: 'studio-a', toolName: 'AskUserQuestion',
    expiresAt: Date.now() + 60_000, timeoutDefault: 'deny',
    toolInput: {
      questions: [{ question, options: [{ label: 'Allow this operation' }, { label: 'Deny this operation' }] }],
      context: { requestedToolName: tool, requestedToolInput: details },
      answers: {},
    },
  };
}

function card(permission: CoworkPermissionRequest) {
  return renderToStaticMarkup(<OrderbookApprovalCard permission={permission} />);
}

test('1 MC review shows exact quote strings, separate fees and limits, including optional live terms', () => {
  const previous = i18nService.getLanguage();
  try {
    i18nService.setLanguage('zh', { persist: false });
    const permission = request({ ...buy, liveNotice: '实盘模式 · 真实资产', maxDebit: '0.0097975 SPACE' });
    const markup = card(permission);
    for (const detail of [
      '最多买入 1 MC', buy.pair, buy.avgPrice, buy.totalQuote, buy.maxTotalQuote, '±3%', buy.protocolFee,
      buy.estimatedNetworkFee, '预估协议费', '预估网络费', '本金上限（不含费用）', '扣款上限（含费用）',
      '0.0097975 SPACE', '实盘模式 · 真实资产', '超时不下单', '取消', '确认买入', question,
    ]) assert.ok(markup.includes(detail), detail);
    assert.match(markup, /剩余 \d+ 秒/);
    assert.doesNotMatch(markup, /line-clamp|truncate|允许一次|disabled=/);
    assert.deepEqual(orderbookApprovalResult(permission), {
      behavior: 'allow',
      updatedInput: { ...permission.toolInput, answers: { [question]: 'Allow this operation' } },
    });
    i18nService.setLanguage('en', { persist: false });
    const partial = card(request({ ...buy, requestedAmount: '2.1 MC', unsubmittedAmount: '1.1 MC' }));
    for (const detail of ['Buy up to 1 MC', 'Requested', '2.1 MC', 'Not submitted', '1.1 MC', 'Confirm buy']) {
      assert.ok(partial.includes(detail), detail);
    }
    const legacy = card(request({ ...buy, approvedAmount: undefined, estimatedNetworkFee: undefined }));
    assert.match(legacy, /Buy · est. 1 MC/);
    assert.match(legacy, /Not quoted/);
    assert.doesNotMatch(legacy, /disabled=|Max debit/);
  } finally {
    i18nService.setLanguage(previous, { persist: false });
  }
});

test('buy review leads with the paying Bot and the host fee-inclusive estimate, distinct from either limit', () => {
  const previous = i18nService.getLanguage();
  const paymentBot = '示例付款机器人 · 1abc…xyz9';
  const estimatedDebit = '0.00951250 SPACE';
  try {
    i18nService.setLanguage('zh', { persist: false });
    const markup = card(request({ ...buy, paymentBot, estimatedDebit, maxDebit: '0.0097975 SPACE' }));
    const details = [
      '最多买入 1 MC', '付款 Bot', paymentBot, '预计扣款（含费用）', estimatedDebit,
      '预估本金', buy.totalQuote, '本金上限（不含费用）', buy.maxTotalQuote,
      '扣款上限（含费用）', '0.0097975 SPACE',
    ];
    let offset = 0;
    for (const detail of details) {
      const index = markup.indexOf(detail, offset);
      assert.ok(index >= offset, detail);
      offset = index + detail.length;
    }
    assert.doesNotMatch(markup, /line-clamp|truncate|disabled=/);

    i18nService.setLanguage('en', { persist: false });
    const estimated = card(request({ ...buy, paymentBot, estimatedDebit }));
    assert.match(estimated, /Paying Bot/);
    assert.match(estimated, /Est. debit incl. fees/);
    assert.doesNotMatch(estimated, /Max debit/);
    const payerOnly = card(request({ ...buy, paymentBot }));
    assert.ok(payerOnly.includes(paymentBot));
    assert.doesNotMatch(payerOnly, /Est. debit|Max debit|disabled=/);
    for (const missing of [
      request(),
      request({ ...buy, paymentBot: ' ', estimatedDebit: '—' }),
      request({ ...buy, paymentBot, estimatedDebit, side: 'sell' }),
      request({ ...buy, paymentBot, estimatedDebit }, 'orderbook_place'),
    ]) {
      assert.doesNotMatch(card(missing), /Paying Bot|Est. debit/);
    }
  } finally {
    i18nService.setLanguage(previous, { persist: false });
  }
});

test('switching, collapsing and covering Studio only free the exact inline trade, never a sibling prompt', () => {
  const ordinary = { ...request({}, 'transfer'), requestId: 'ordinary' };
  const first = request();
  const next = { ...first, requestId: 'trade-2' };
  const other = { ...first, requestId: 'other', sessionId: 'studio-b' };
  const queue = [ordinary, first, next, other];
  function shown(session: string | null, historyOpen = false, dialogId: string | null = null) {
    const inline = studioOrderbookApproval(queue, session, historyOpen);
    // Even an obsolete stage-presented mirror must not swallow these owner-only trades.
    const overlay = permissionsForOverlay(
      queue, null, new Map(), null, 'studio-a', new Set([first.requestId, next.requestId]),
      inline?.requestId ?? null, dialogId,
    );
    return overlay.map(({ requestId }) => requestId);
  }
  assert.deepEqual(shown('studio-a'), ['ordinary', 'trade-2', 'other']);
  assert.deepEqual(shown('studio-b'), ['ordinary', 'trade-1', 'trade-2']);
  assert.deepEqual(shown(null), ['ordinary', 'trade-1', 'trade-2', 'other']);
  assert.deepEqual(shown('studio-a', true), shown(null));
  assert.deepEqual(shown('studio-a', false, 'trade-2'), ['ordinary', 'other']);
  assert.deepEqual(shown('studio-a', false, 'resolved'), shown('studio-a'));
  assert.equal(studioOrderbookApproval(queue.slice(2), 'studio-a', false), next);
  assert.equal(isOrderbookApproval(ordinary), false);
  assert.equal(isOrderbookApproval(request({}, 'orderbook_quote')), false);
});

test('a background trade has a single review entry, never a one-click grant or a Home jump', () => {
  const store = configureStore({ reducer: { cowork } });
  store.dispatch(enqueuePendingPermission(request()));
  store.dispatch(enqueuePendingPermission(request()));
  const markup = renderToStaticMarkup(
    <Provider store={store}>
      <CoworkPermissionOverlay inlineSessionId="home" />
    </Provider>,
  );
  assert.equal(markup.match(/data-cowork-permission-card="trade-1"/g)?.length, 1);
  assert.equal(markup.match(/<button/g)?.length, 1);
  assert.match(markup, /View trade details|查看交易详情/);
  assert.doesNotMatch(markup, /line-clamp|Allow once|允许一次|Confirm buy|确认买入/);
  assert.ok(!markup.includes(i18nService.t('coworkGlobalPermissionOpenSession')));
});

test('approval checks actual click time and fails closed on missing or truncated trade terms', () => {
  const valid = request();
  assert.ok(orderbookApprovalResult(valid, valid.expiresAt - 1));
  assert.equal(orderbookApprovalResult(valid, valid.expiresAt), null);
  for (const broken of [
    { ...valid, expiresAt: Date.now() - 1 },
    { ...valid, timeoutDefault: 'allow' as const },
    { ...valid, expiresAt: null },
    request({ ...buy, maxTotalQuote: undefined }),
    request({ ...buy, protocolFee: '[truncated-depth]' }),
    { ...valid, toolInput: { ...valid.toolInput, questions: [] } },
    { ...valid, toolInput: { ...valid.toolInput, context: { requestedToolName: 'orderbook_take' } } },
  ]) {
    assert.equal(isOrderbookApproval(broken), true);
    assert.equal(orderbookApprovalResult(broken), null);
    assert.equal(card(broken).match(/disabled=""/g)?.length, 1, 'approval disabled, explicit denial still available');
  }
});

test('sell, placement, cancellation and refund each present the corresponding action and full terms', () => {
  const sell = card(request({ ...buy, side: 'sell', priceGuard: 'limit 0.009', limitPrice: '0.009', maxTotalQuote: undefined }));
  assert.match(sell, /Confirm sell|确认卖出/);
  assert.match(sell, /Min price|价格下限/);
  const place = card(request({
    ...buy, amount: '2 MC', price: '0.0095 SPACE/MC', estimatedTotal: '0.019 SPACE', autoMatch: true,
    estimatedResting: '1 MC', estimatedMatchingNetworkFee: '0.000003 SPACE',
  }, 'orderbook_place'));
  assert.match(place, /Confirm limit buy|确认限价买入/);
  assert.match(place, /0\.019 SPACE/);
  const outpoint = 'a'.repeat(64) + ':1';
  const cancel = card(request({ ...buy, price: '0.0095 SPACE', remaining: '1 MC', outpoint }, 'orderbook_cancel'));
  assert.match(cancel, /Confirm cancellation|确认撤单/);
  assert.ok(cancel.includes(outpoint));
  const refund = card(request({ escrowCount: 1, reclaimSummary: '1 MC', walletAddress: 'mock-wallet' }, 'orderbook_refund'));
  assert.match(refund, /Confirm refund|确认取回/);
  assert.match(refund, /mock-wallet/);
  for (const markup of [sell, place, cancel, refund]) assert.doesNotMatch(markup, /disabled=/);
});

test('Studio only receives a trade while its mounted session is visible and history is closed', () => {
  const store = configureStore({ reducer: { cowork } });
  const permission = request();
  store.dispatch(enqueuePendingPermission(permission));
  function Seat({ history }: { history: boolean }) {
    const trade = useStudioOrderbookApproval(permission.sessionId, history);
    return trade ? <OrderbookApprovalCard permission={trade} /> : null;
  }
  function seat(visible: string | null, history = false) {
    return renderToStaticMarkup(
      <Provider store={store}>
        <OrderbookApprovalProvider studioSessionId={visible}>
          <Seat history={history} />
        </OrderbookApprovalProvider>
      </Provider>,
    );
  }
  assert.match(seat(permission.sessionId), /data-orderbook-approval="trade-1"/);
  assert.equal(seat(null), '');
  assert.equal(seat('other-session'), '');
  assert.equal(seat(permission.sessionId, true), '');
});

const hostOptions = [{ label: 'Allow this operation' }, { label: 'Deny this operation' }];
const hostQuestion = { question, options: hostOptions };
for (const [defect, questions] of [
  ['an extra malformed question', [hostQuestion, null]],
  ['an extra malformed option', [{ question, options: [...hostOptions, {}] }]],
  ['an invalid selection mode', [{ ...hostQuestion, multi_select: 'true' }]],
] as const) {
  test(`a trade with ${defect} disables confirmation but keeps cancellation available`, () => {
    const permission = request();
    permission.toolInput.questions = questions;
    assert.equal(orderbookApprovalResult(permission), null);
    const markup = card(permission);
    assert.match(markup, /role="alert"/);
    assert.match(markup, /<button(?![^>]* disabled=)[^>]*>(Cancel|取消)<\/button>/);
    assert.match(markup, /<button[^>]*disabled=""[^>]*>(Confirm buy|确认买入)<\/button>/);
  });
}

test('the trade response echoes only a named owner choice from a single explicit confirmation', () => {
  const original = request();
  const withInput = (input: Record<string, unknown>) => ({
    ...original, toolInput: { ...original.toolInput, ...input },
  });
  for (const [allow, deny] of [['允许本次操作', '拒绝本次操作'], ['Allow this operation', 'Deny this operation']]) {
    const gate = { question, options: [{ label: deny }, { label: allow }] };
    const approval = withInput({ questions: [gate] });
    assert.deepEqual(orderbookApprovalResult(approval), {
      behavior: 'allow',
      updatedInput: { ...approval.toolInput, answers: { [question]: allow } },
    });
    for (const malformed of [
      { questions: [{ ...gate, options: [allow, allow] }] },
      { questions: [{ ...gate, options: ['continue', 'stop'] }] },
      { questions: [{ ...gate, multiSelect: true }] },
      { questions: [gate, { ...gate, question: 'Another request' }] },
      { autoAnswered: true },
      { skippedQuestions: [question] },
    ]) {
      const damaged = withInput(malformed);
      assert.equal(orderbookApprovalResult(damaged), null);
      assert.equal(card(damaged).match(/disabled=""/g)?.length, 1, 'still possible to deny');
    }
  }
});
