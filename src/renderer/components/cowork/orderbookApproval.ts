import type { CoworkPermissionRequest, CoworkPermissionResult } from '../../types/cowork';
import { ct } from '../commerce/commerceTradeI18n';
import { parseExplicitApproval, parseSafetyContext } from './CoworkPermissionPanel';

export const REVIEW_ORDERBOOK_APPROVAL = 'cowork:reviewOrderbookApproval';

/** A navigation request can select an existing prompt, never supply or approve one. */
export function openOrderbookApproval(requestId: string): void {
  window.dispatchEvent(new CustomEvent(REVIEW_ORDERBOOK_APPROVAL, { detail: { requestId } }));
}

const orderbookActions = new Set(['orderbook_take', 'orderbook_place', 'orderbook_cancel', 'orderbook_cancel_all', 'orderbook_refund']);

export function isOrderbookApproval(permission: CoworkPermissionRequest): boolean {
  const context = permission.toolInput?.context as { requestedToolName?: string } | undefined;
  // Recognize even a damaged payload: it must never fall through to a generic one-click allow.
  return permission.toolName === 'AskUserQuestion' && orderbookActions.has(context?.requestedToolName);
}

export function studioOrderbookApproval(
  permissions: readonly CoworkPermissionRequest[],
  visibleSessionId: string | null,
  historyOpen: boolean,
): CoworkPermissionRequest | undefined {
  if (!visibleSessionId || historyOpen) return undefined;
  return permissions.find((permission) => (
    permission.sessionId === visibleSessionId && isOrderbookApproval(permission)
  ));
}

function displayValue(value: unknown): string {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return typeof value === 'string' && !value.includes('[truncated') ? value.trim() : '';
}

/** Keep the host's decimal strings, units and rounding. Never derive limits from a displayed price. */
export function describeOrderbookApproval(permission: CoworkPermissionRequest) {
  const context = parseSafetyContext(permission);
  const action = context?.requestedToolName;
  const input = context?.requestedToolInput ?? {};
  const value = (key: string) => displayValue(input[key]);
  const isBuy = input.side === 'buy';
  const knownSide = isBuy || input.side === 'sell';
  const side = isBuy ? ct('Buy', '买入') : ct('Sell', '卖出');
  const rows: Array<{ label: string; text: string; primary: boolean }> = [];
  const row = (label: string, text: string, primary = false) => {
    if (text) rows.push({ label, text, primary });
  };
  const unavailable = ct('Not quoted', '未提供估算');
  let heading = ct('Review trade', '核对交易');
  let confirm = ct('Confirm', '确认');
  let complete = false;
  let note = '';
  if (action === 'orderbook_take' && knownSide) {
    const quantity = value('approvedAmount') || value('estimatedFill');
    heading = value('approvedAmount')
      ? ct(`${side} up to ${quantity}`, `最多${side} ${quantity}`)
      : ct(`${side} · est. ${quantity}`, `${side} · 预计成交 ${quantity}`);
    confirm = isBuy ? ct('Confirm buy', '确认买入') : ct('Confirm sell', '确认卖出');
    if (isBuy) {
      // Session identity can differ from the payer, and fees may use different assets.
      const paymentRow = (label: string, field: unknown) => {
        if (typeof field === 'string' && field.trim() !== '—') row(label, displayValue(field), true);
      };
      paymentRow(ct('Paying Bot', '付款 Bot'), input.paymentBot);
      paymentRow(ct('Est. debit incl. fees', '预计扣款（含费用）'), input.estimatedDebit);
    }
    if (value('requestedAmount') !== quantity) row(ct('Requested', '请求数量'), value('requestedAmount'));
    row(ct('Not submitted', '不提交余量'), value('unsubmittedAmount'));
    row(ct('Est. average', '预估均价'), value('avgPrice'));
    row(ct('Est. principal', '预估本金'), value('totalQuote'));
    row(ct('Max principal excl. fees', '本金上限（不含费用）'), value('maxTotalQuote'));
    const guard = value('priceGuard');
    if (value('limitPrice')) {
      row(isBuy ? ct('Max price', '价格上限') : ct('Min price', '价格下限'), value('limitPrice'));
    } else if (guard.startsWith('slippage ')) {
      row(ct('Slippage', '滑点限制'), guard.slice('slippage '.length));
    } else {
      row(ct('Price protection', '价格保护'), guard);
    }
    row(ct('Est. protocol fee', '预估协议费'), value('protocolFee'));
    const fee = value('estimatedNetworkFee');
    row(ct('Est. network fee', '预估网络费'), fee && fee !== '—' ? fee : unavailable);
    row(ct('Orders matched', '预计撮合笔数'), value('legs'));
    complete = Boolean(value('pair') && value('requestedAmount') && quantity && value('avgPrice') && value('totalQuote')
      && value('protocolFee') && guard && (!isBuy || value('maxTotalQuote')));
  } else if (action === 'orderbook_place' && knownSide) {
    heading = ct(`Limit ${side.toLowerCase()} ${value('amount')}`, `限价${side} ${value('amount')}`);
    confirm = isBuy ? ct('Confirm limit buy', '确认限价买入') : ct('Confirm limit sell', '确认限价卖出');
    row(ct('Limit price', '限价'), value('price'));
    row(ct('Total at limit', '按限价计'), value('estimatedTotal'));
    row(ct('Auto-match', '自动撮合'), input.autoMatch ? ct('Yes', '是') : ct('No', '否'));
    row(ct('Est. fill', '预计立即成交'), value('estimatedFill'));
    row(ct('Est. resting', '预计挂单量'), value('estimatedResting'));
    row(ct('Est. protocol fee', '预估协议费'), value('protocolFee'));
    row(ct('Est. matching network fee', '预估撮合网络费'), value('estimatedMatchingNetworkFee'));
    note = ct('Resting orders lock funds. Network fees are separate.', '挂单将锁定资金，网络费另计。');
    complete = Boolean(value('pair') && value('amount') && value('price') && value('estimatedTotal')
      && typeof input.autoMatch === 'boolean');
  } else if (action === 'orderbook_cancel' && knownSide) {
    heading = isBuy ? ct('Cancel buy order', '撤销买单') : ct('Cancel sell order', '撤销卖单');
    confirm = ct('Confirm cancellation', '确认撤单');
    row(ct('Price', '单价'), value('price'));
    row(ct('Remaining', '剩余数量'), value('remaining'));
    row(ct('Order outpoint', '挂单输出点'), value('outpoint'));
    note = ct('Locked funds return to your wallet.', '锁定资金将退回钱包。');
    complete = Boolean(value('pair') && value('price') && value('remaining') && value('outpoint'));
  } else if (action === 'orderbook_cancel_all') {
    heading = ct(`Cancel ${value('orderCount')} open order(s)`, `批量撤销 ${value('orderCount')} 笔挂单`);
    confirm = ct('Confirm cancel all', '确认全部撤单');
    row(ct('Scope', '撤单范围'), value('pair') || ct('All pairs', '全部交易对'));
    row(ct('Open orders', '挂单笔数'), value('orderCount'));
    row(ct('Wallet', '钱包地址'), value('walletAddress'));
    note = ct('All locked funds return to your wallet.', '全部锁定资金将退回钱包。');
    complete = Boolean(value('orderCount') && value('walletAddress'));
  } else if (action === 'orderbook_refund') {
    heading = ct('Reclaim escrow', '取回托管资金');
    confirm = ct('Confirm refund', '确认取回');
    row(ct('Escrows', '托管笔数'), value('escrowCount'));
    row(ct('Refund', '取回资产'), value('reclaimSummary'));
    row(ct('Wallet', '收款钱包'), value('walletAddress'));
    complete = Boolean(value('escrowCount') && value('reclaimSummary') && value('walletAddress'));
  }
  row(ct('Max debit incl. fees', '扣款上限（含费用）'), value('maxDebit'));
  const approval = parseExplicitApproval(permission);
  const valid = complete && Boolean(displayValue(approval?.question))
    && !permission.toolInput.autoAnswered && !permission.toolInput.skippedQuestions
    && permission.timeoutDefault === 'deny' && Number.isFinite(permission.expiresAt)
    && !Object.values(input).some((field) => typeof field === 'string' && field.includes('[truncated'));
  return {
    heading, pair: value('pair'), confirm, rows, note, question: approval?.question, allow: approval?.allow, valid,
    liveNotice: value('liveNotice'), placesOrder: action === 'orderbook_take' || action === 'orderbook_place',
  };
}

/** Check the deadline again at click time, even if a suspended renderer has a stale countdown. */
export function orderbookApprovalResult(
  permission: CoworkPermissionRequest,
  now = Date.now(),
): CoworkPermissionResult | null {
  if (!isOrderbookApproval(permission) || !(permission.expiresAt > now)) return null;
  const { valid, question, allow } = describeOrderbookApproval(permission);
  if (!valid || !question || !allow) return null;
  return {
    behavior: 'allow',
    updatedInput: { ...permission.toolInput, answers: { [question]: allow } },
  };
}
