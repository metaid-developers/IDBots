import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { isOrderbookApproval, projectOrderbookTurn, orderbookTurnCopy } = require('../dist-electron/main/services/orderbookTurn.js');
const { formatOrderbookReceiptCardFence } = require('../dist-electron/renderer/components/chat/orderbookCardSyntax.js');
const msg = (type, metadata = {}, content = '') => ({ type, metadata, content, timestamp: 1, id: 'row' });
const use = (toolUseId = 'call-1', toolName = 'orderbook_take', amount = '1') =>
  msg('tool_use', { toolUseId, toolName, toolInput: { amount, side: 'buy', pair: 'MC/SPACE' } });
const result = (content, metadata = {}) =>
  msg('tool_result', { toolUseId: 'call-1', toolResult: content, ...metadata }, content);
const txid = 'a'.repeat(64);
const receipt = (changes = {}) => ({
  action: 'take', side: 'buy', pairLabel: 'MC/SPACE', requestedAmount: '1', matchedAmount: '1.00',
  address: 'private address', verified: true, broadcasted: true, txids: [txid], ...changes,
});
const fence = (changes = {}) =>
  'Include the ```orderbook-receipt-card block verbatim in your reply.' + formatOrderbookReceiptCardFence(receipt(changes));
const refusal = 'Error: orderbook_take failed: Real chain write refused: signing and broadcasting are disabled in isolated development.';
const pending = {
  toolName: 'AskUserQuestion', requestId: 'owner-request', ownerOnly: true,
  toolInput: { context: { requestedToolName: 'orderbook_take' }, questions: [{ question: 'secret amount' }] },
};

test('only writes and their own results in the current turn count', () => {
  assert.equal(projectOrderbookTurn([msg('user', {}, refusal), msg('assistant', {}, fence())]), null);
  assert.equal(projectOrderbookTurn([use('call-1', 'orderbook_quote'), result(fence())]), null);
  assert.equal(projectOrderbookTurn([result(fence(), { toolName: 'orderbook_take' })]), null);
  assert.equal(projectOrderbookTurn([use(), msg('user'), result(fence())]), null);
  assert.equal(projectOrderbookTurn([use(), result(refusal), msg('user'), msg('assistant')]), null);
  assert.equal(projectOrderbookTurn([use(), result(fence(), { toolUseId: 'different' })]).status, 'unknown');
  assert.equal(projectOrderbookTurn([use(), result(fence(), { toolName: 'orderbook_quote' })]).status, 'unknown');
  assert.equal(projectOrderbookTurn([use(null), result(fence(), { toolUseId: null })]).status, 'unknown');
  const messages = [
    msg('user'), use(), msg('user', { interactionKind: 'steer' }), msg('user', { liveStageAskAnswer: true }),
    msg('user', { origin: 'cross_session' }), result(refusal, { isError: true }), msg('assistant', {}, fence()),
  ];
  const turn = projectOrderbookTurn(messages);
  assert.equal(turn.status, 'not_submitted');
  assert.equal(turn.verified, false);
  assert.deepEqual(turn.txids, []);
  assert.equal(orderbookTurnCopy(turn, 'zh').headline, '交易未提交');
});

test('safety confirmation is pending only while the host owns a live approval', () => {
  assert.equal(isOrderbookApproval(pending), true);
  assert.equal(isOrderbookApproval({ ...pending, toolInput: { questions: pending.toolInput.questions } }), false);
  assert.equal(isOrderbookApproval({ ...pending, toolInput: { context: { requestedToolName: 'orderbook_quote' } } }), false);
  assert.equal(projectOrderbookTurn([use()], { finished: false }).status, 'executing');
  const turn = projectOrderbookTurn([use()], { pending, finished: false });
  assert.equal(turn.status, 'waiting_owner');
  assert.equal(turn.toolUseId, 'call-1');
  assert.doesNotMatch(JSON.stringify(turn), /secret amount|owner-request/);
  assert.equal(projectOrderbookTurn([use()]).status, 'unknown');
});

test('legacy and current denial, read-only, expiry and uncertain execution outputs stay distinct', () => {
  for (const [text, expected] of [
    ['Market order execution was cancelled by the owner (no transaction signed or broadcast).', 'denied'],
    ['This instance is read-only. No orderbook transaction was submitted. Use orderbook_quote for a dry-run quote.', 'not_submitted'],
    ['orderbook_take failed: Orderbook approval was denied by the owner.', 'denied'],
    ['orderbook_take failed: Orderbook approval timed out after 60 seconds.', 'expired'],
    ['orderbook_take failed: Orderbook approval expired. No transaction was submitted.', 'expired'],
    ['orderbook_take failed: Orderbook approval was aborted because the session ended.', 'not_submitted'],
    ['orderbook_take failed: Orderbook approval request failed.', 'not_submitted'],
    ['orderbook_take failed: Route validation failed.', 'execution_error'],
    ['orderbook_take failed: Broadcast status unconfirmed for orderbook take draft "opaque". Do not resubmit.', 'unknown'],
    ['orderbook_take failed: timed out', 'unknown'],
    ['Order completed. txids=' + txid, 'unknown'],
  ]) {
    const turn = projectOrderbookTurn([use(), result(text)]);
    assert.equal(turn.status, expected, text);
    assert.equal(turn.verified, false);
    assert.doesNotMatch(JSON.stringify(orderbookTurnCopy(turn, 'en')), /retrying|completed|opaque|private address/i);
  }
});

test('only a positive matching receipt with valid transaction ids verifies an order', () => {
  const turn = projectOrderbookTurn([use(), result(fence())]);
  assert.equal(turn.status, 'verified');
  assert.equal(turn.verified, true);
  assert.deepEqual(turn.txids, [txid]);
  assert.doesNotMatch(JSON.stringify(turn), /private address/);
  for (const changes of [
    { action: 'place' }, { side: 'sell' }, { txids: [] }, { txids: ['fake'] }, { txids: [txid, txid] },
    { verified: false }, { broadcasted: undefined }, { broadcasted: false }, { matchedAmount: '2' },
    { matchedAmount: '0' }, { matchedAmount: '-' }, { requestedAmount: undefined },
  ]) {
    assert.equal(projectOrderbookTurn([use(), result(fence(changes))]).status, 'unknown', JSON.stringify(changes));
  }
  assert.equal(projectOrderbookTurn([use(), result(fence(), { isError: true })]).status, 'execution_error');
  assert.equal(projectOrderbookTurn([use(), result(fence() + fence())]).status, 'unknown');
  assert.equal(projectOrderbookTurn([use(), result('', { orderbookReceipt: receipt() })]).status, 'verified');
});

test('partial receipts compare exact original amounts, including the narrower buy-flow approval', () => {
  for (const changes of [
    { matchedAmount: '0.999999999999999999' },
    { requestedAmount: '0.5', matchedAmount: '0.5' },
    { matchedAmount: '0.5', note: 'Partially filled. Broadcast status unconfirmed for orderbook take draft "opaque".' },
  ]) {
    const turn = projectOrderbookTurn([use(), result(fence(changes))]);
    assert.equal(turn.status, 'partial');
    assert.equal(turn.verified, false);
    assert.equal(turn.requestedAmount, '1');
    assert.equal(turn.matchedAmount, changes.matchedAmount);
    assert.deepEqual(turn.txids, [txid]);
  }
  const place = use('call-1', 'orderbook_place');
  const resting = projectOrderbookTurn([place, result(fence({ action: 'place', matchedAmount: '0', restingAmount: '1' }))]);
  assert.equal(resting.status, 'verified');
  assert.match(orderbookTurnCopy(resting, 'en').headline, /placement/);
  assert.equal(projectOrderbookTurn([place, result(fence({ action: 'place', matchedAmount: '0.4', restingAmount: '0.6' }))]).status, 'partial');
  for (const action of ['cancel', 'refund']) {
    const turn = projectOrderbookTurn([use('call-1', 'orderbook_' + action), result(fence({ action }))]);
    assert.equal(turn.status, 'verified');
  }
});

test('multiple calls never hide a missing result, mixed outcome or duplicate transaction', () => {
  const first = [use(), result(fence())];
  assert.equal(projectOrderbookTurn([...first, use('call-2')]).status, 'unknown');
  assert.equal(projectOrderbookTurn([...first, result(refusal)]).status, 'unknown');
  assert.equal(projectOrderbookTurn([...first, use('call-2'), result(refusal, { toolUseId: 'call-2' })]).status, 'unknown');
  assert.equal(projectOrderbookTurn([...first, use('call-2'), result(fence(), { toolUseId: 'call-2' })]).status, 'unknown');
  const second = 'b'.repeat(64);
  const both = projectOrderbookTurn([use(), use('call-2'), result(fence({ txids: [second] }), { toolUseId: 'call-2' }), result(fence())]);
  assert.equal(both.status, 'verified');
  assert.deepEqual(both.txids, [txid, second]);
});
