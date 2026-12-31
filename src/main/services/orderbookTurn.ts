import type { CoworkMessage } from '../coworkStore';

export type OrderbookTurn = {
  status: 'executing' | 'waiting_owner' | 'not_submitted' | 'denied' | 'expired'
    | 'execution_error' | 'partial' | 'unknown' | 'verified';
  toolName: string;
  toolUseId: string;
  txids: string[];
  /** True only when every requested action has a complete, verified receipt. */
  verified: boolean;
  requestedAmount?: string;
  matchedAmount?: string;
};

type Attempt = OrderbookTurn & { side?: string };
type ProjectionOptions = { finished?: boolean; pending?: unknown };

const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

type OrderbookWriteTool = 'orderbook_take' | 'orderbook_place' | 'orderbook_cancel' | 'orderbook_cancel_all' | 'orderbook_refund';

export function isOrderbookWriteTool(name: unknown): name is OrderbookWriteTool {
  return typeof name === 'string' && /^orderbook_(take|place|cancel|cancel_all|refund)$/.test(name);
}

export function orderbookApprovalTool(request: unknown): string | null {
  const candidate = record(request);
  const tool = candidate?.toolName === 'AskUserQuestion'
    ? record(record(candidate.toolInput)?.context)?.requestedToolName
    : candidate?.toolName;
  return isOrderbookWriteTool(tool) ? tool : null;
}

export function isOrderbookApproval(request: unknown): boolean {
  return orderbookApprovalTool(request) !== null;
}

/** Decimal comparisons must not round a partial fill up to the requested quantity. */
function amount(value: unknown): string | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') return;
  const raw = String(value).trim();
  if (raw.length > 64 || !/^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,18})?$/.test(raw)) return;
  return raw.replace(/,/g, '');
}

function units(value: string): bigint {
  const [whole, fraction = ''] = value.split('.');
  return BigInt(whole + fraction.padEnd(18, '0'));
}

function start(toolName: string, toolUseId: string, input?: Record<string, unknown>): Attempt {
  const requestedAmount = amount(input?.amount);
  return {
    toolName, toolUseId, status: 'executing', txids: [], verified: false,
    ...(requestedAmount ? { requestedAmount } : {}),
    ...(typeof input?.side === 'string' ? { side: input.side } : {}),
  };
}

// The DSH mapper concatenates the text blocks without a newline. The tool's
// inline "Include the ... block" instruction is not itself a receipt fence.
function receiptFromResult(content: string): Record<string, unknown> | undefined {
  const fences = [...content.matchAll(/```orderbook-receipt-card[ \t]*\r?\n([\s\S]*?)\r?\n```/g)];
  if (fences.length !== 1) return;
  try {
    return record(JSON.parse(fences[0][1]));
  } catch {
    return;
  }
}

function readReceipt(call: Attempt, receipt: Record<string, unknown>): Attempt {
  const unknown: Attempt = { ...call, status: 'unknown' };
  const action = receipt.action;
  const expectedAction = call.toolName === 'orderbook_cancel_all'
    ? 'cancel'
    : call.toolName.slice('orderbook_'.length);
  if (action !== expectedAction
    || (call.side && receipt.side != null && receipt.side !== call.side)
    || !Array.isArray(receipt.txids) || !receipt.txids.length
    || !receipt.txids.every(id => typeof id === 'string' && /^[\da-f]{64}$/i.test(id))) return unknown;

  const txids = receipt.txids.map(id => id.toLowerCase());
  if (new Set(txids).size !== txids.length) return unknown;
  if (receipt.broadcasted !== true || receipt.verified !== true) return { ...unknown, txids };
  const verified: Attempt = { ...call, txids, status: 'verified', verified: true };
  if (action !== 'take' && action !== 'place') return verified;

  // A capped quote can send only the approved subset to executeMarketOrder.
  // Its own "requestedAmount" then excludes the unsubmitted remainder.
  const approved = amount(receipt.requestedAmount);
  const requestedAmount = call.requestedAmount ?? approved;
  const matchedAmount = amount(receipt.matchedAmount);
  if (!approved || !requestedAmount || !matchedAmount) return { ...unknown, txids };
  const requested = units(requestedAmount);
  const matched = units(matchedAmount);
  if (requested <= 0n || units(approved) > requested || matched > units(approved)) return { ...unknown, txids };
  const result = { ...verified, requestedAmount, matchedAmount };
  if (action === 'place') {
    const resting = amount(receipt.restingAmount);
    if (resting && matched + units(resting) > requested) return { ...unknown, txids };
    // A resting limit order verifies placement only, never a fill.
    if (matched === 0n && resting && units(resting) === requested) return result;
  }
  if (matched === 0n) return { ...unknown, txids };
  if (matched < requested || /Partially filled\b|will not be submitted\b/i.test(String(receipt.note ?? ''))) {
    return { ...result, status: 'partial', verified: false };
  }
  return result;
}

function readResult(call: Attempt, message: CoworkMessage): Attempt {
  const meta = message.metadata;
  const content = [meta?.toolResult, message.content, meta?.error]
    .find((value): value is string => typeof value === 'string' && !!value.trim())?.trim() ?? '';
  const reason = content.replace(/^Error:\s*/i, '').replace(/^orderbook_(?:take|place|cancel_all|cancel|refund) failed:\s*/i, '');
  const outcome = meta?.orderbookOutcome;
  const result = (status: OrderbookTurn['status']): Attempt => ({ ...call, status });
  if (outcome === 'unknown' || outcome === 'denied' || outcome === 'expired'
    || outcome === 'not_submitted' || outcome === 'execution_error') return result(outcome);
  if (/^Orderbook approval (?:timed out\b|expired\b)/i.test(reason)) return result('expired');
  if (/^(?:Orderbook approval was denied by the owner|(?:Market order execution|Order placement|Order cancellation|Batch order cancellation|Escrow OP_REFUND) was (?:cancelled|declined) by the owner)\b/i.test(reason)) {
    return result('denied');
  }
  if (/^(?:Real chain write refused:|This instance is read-only\. No orderbook transaction was submitted\.|Orderbook approval (?:was aborted because the session ended|request failed)\.|Owner confirmation is unavailable in this session|No active MetaBot wallet is bound to this session|No refundable stranded escrow fillers found)/i.test(reason)) {
    return result('not_submitted');
  }
  if (meta?.isError || meta?.error || /^(?:Error:|orderbook_\w+ failed:)/i.test(content)) {
    // A transport failure may follow a broadcast. Never infer non-submission.
    return result(/\b(?:broadcast|unconfirmed|timeout|timed out|ECONNRESET|ETIMEDOUT)\b/i.test(reason)
      ? 'unknown' : 'execution_error');
  }
  const receipt = record(meta?.orderbookReceipt) ?? receiptFromResult(content);
  return receipt ? readReceipt(call, receipt) : result('unknown');
}

export function startsTurn(message: CoworkMessage): boolean {
  const meta = message.metadata;
  return message.type === 'user' && !meta?.liveStageAskAnswer && meta?.interactionKind !== 'steer'
    && !meta?.isDelegationInternal && meta?.origin !== 'cross_session' && meta?.sourceChannel !== 'idbots_cross_session';
}

/** Host-only accumulator shared by transcript replay and the live event stream.
 * Keeps minimal evidence, never tool payloads, approval questions or wallet details. */
export class OrderbookTurnTracker {
  private readonly calls = new Map<string, Attempt>();

  observe(message: CoworkMessage): boolean {
    if (startsTurn(message)) {
      const changed = this.calls.size > 0;
      this.calls.clear();
      return changed;
    }
    const meta = message.metadata;
    const id = typeof meta?.toolUseId === 'string' ? meta.toolUseId.trim() : '';
    if (message.type === 'tool_use' && isOrderbookWriteTool(meta?.toolName)) {
      const call = start(meta.toolName, id, meta.toolInput);
      if (!id || this.calls.has(id)) call.status = 'unknown';
      this.calls.set(id, call);
      return true;
    }
    if (!id || message.type !== 'tool_result') return false;
    const call = this.calls.get(id);
    if (!call || (meta?.toolName && meta.toolName !== call.toolName)) return false;
    // Duplicate/conflicting results cannot upgrade an ambiguous or failed call.
    if (call.status !== 'executing') {
      this.calls.set(id, { ...call, status: 'unknown', verified: false });
    } else {
      this.calls.set(id, readResult(call, message));
    }
    return true;
  }

  project(options: ProjectionOptions = {}): OrderbookTurn | null {
    const calls = [...this.calls.values()];
    const pending = orderbookApprovalTool(options.pending);
    if (pending) {
      const call = calls.find(item => item.toolName === pending && item.status === 'executing');
      return { ...(call ?? start(pending, '')), status: 'waiting_owner' };
    }
    if (!calls.length) return null;
    const executing = calls.find(call => call.status === 'executing');
    if (executing && options.finished === false) return executing;
    const last = calls[calls.length - 1];
    const txids = calls.flatMap(call => call.txids);
    // No successful call may hide another unresolved write in the same turn.
    const ambiguous = executing ?? calls.find(call => call.status === 'unknown');
    const failed = calls.find(call => call.status === 'execution_error');
    if (ambiguous || txids.length !== new Set(txids).size
      || (txids.length && calls.some(call => !call.txids.length))) {
      return { ...(ambiguous ?? last), txids, status: 'unknown', verified: false };
    }
    return { ...(failed ?? calls.find(call => call.status === 'partial') ?? last), txids };
  }
}

export function projectOrderbookTurn(messages: readonly CoworkMessage[], options: ProjectionOptions = {}): OrderbookTurn | null {
  const tracker = new OrderbookTurnTracker();
  const first = messages.findLastIndex(startsTurn) + 1;
  for (let i = first; i < messages.length; i += 1) tracker.observe(messages[i]);
  return tracker.project(options);
}

/** Fixed owner-facing copy is safe for the stage, task notes and desktop notifications. */
export function orderbookTurnCopy(
  turn: Pick<OrderbookTurn, 'status' | 'toolName'>,
  language: 'zh' | 'en',
): { headline: string; caption: string } {
  const copy = (zh: string, en: string, detailZh: string, detailEn: string) =>
    language === 'zh' ? { headline: zh, caption: detailZh } : { headline: en, caption: detailEn };
  switch (turn.status) {
    case 'waiting_owner':
      return copy('等待你授权交易', 'Waiting for your approval', '请在交易确认卡上核对并决定是否授权。', 'Review the order on the approval card.');
    case 'executing':
      return copy('正在处理交易请求', 'Processing the order', '正在等待交易工具返回结果。', 'Waiting for the orderbook result.');
    case 'not_submitted':
      return copy('交易未提交', 'Order not submitted', '本次请求未提交到链上。', 'This request was stopped before submission.');
    case 'denied':
      return copy('交易授权已拒绝', 'Approval declined', '交易未提交。', 'No transaction was submitted.');
    case 'expired':
      return copy('交易授权已超时', 'Approval expired', '交易未提交。', 'No transaction was submitted.');
    case 'execution_error':
      return copy('交易执行出错', 'Order execution failed', '请先核对订单和钱包记录，避免重复提交。', 'Check your orders and wallet activity before submitting again.');
    case 'unknown':
      return copy('交易结果待核实', 'Order status unconfirmed', '请先核对订单和钱包记录，避免重复提交。', 'Check your orders and wallet activity before submitting again.');
    case 'partial':
      return copy('仅部分成交', 'Partially filled', '请先核对已成交数量和剩余订单，避免重复提交。', 'Check the filled amount and any remaining orders before submitting again.');
    case 'verified': {
      const [zh, en] = turn.toolName === 'orderbook_take' ? ['成交已核实', 'Fill verified']
        : turn.toolName === 'orderbook_place' ? ['限价单提交已核实', 'Limit order placement verified']
          : turn.toolName === 'orderbook_cancel' ? ['撤单已核实', 'Cancellation verified']
            : turn.toolName === 'orderbook_cancel_all' ? ['批量撤单已核实', 'Batch cancellation verified']
              : ['退款已核实', 'Refund verified'];
      return copy(zh, en, '交易回执已核实。', 'The transaction receipt was verified.');
    }
  }
}
