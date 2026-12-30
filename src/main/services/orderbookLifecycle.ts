import type { CoworkMessage } from '../coworkStore';
import type { LongTermTaskSummary } from '../../renderer/types/longTermTask';
import { startsTurn, isOrderbookWriteTool, orderbookTurnCopy, type OrderbookTurn } from './orderbookTurn';

// A session, a title or a focused task alone cannot identify a purchase. Use
// the current owner message or the subtask returned by a successful progress
// update in this turn. Never reassign an earlier or parallel task by recency.
export function orderbookTask(
  messages: readonly CoworkMessage[], cards: LongTermTaskSummary[], sessionId: string,
): LongTermTaskSummary | undefined {
  let i = messages.length - 1;
  while (i >= 0 && !startsTurn(messages[i])) i--;
  if (i < 0) return;
  const current = messages.slice(i + 1);
  const calls = current.filter(m => m.type === 'tool_use' && isOrderbookWriteTool(m.metadata?.toolName));
  if (calls.length !== 1) return;
  const subIds = new Map<string, string>();
  for (const m of current) {
    if (m.type !== 'tool_use' || !/^(?:task|longterm)_subtask_progress$/.test(m.metadata?.toolName ?? '')) continue;
    const id = m.metadata?.toolInput?.subtaskId;
    const op = m.metadata?.toolUseId;
    if (typeof id !== 'string' || !op) continue;
    const result = current.find(r => r.type === 'tool_result' && r.metadata?.toolUseId === op);
    if (!result || result.metadata?.isError) continue;
    try {
      const echo = JSON.parse(result.content);
      if (echo?.id === id && echo?.sessionId === sessionId && typeof echo.taskId === 'string') subIds.set(id, echo.taskId);
    } catch { /* no authoritative reference */ }
  }
  const candidates = cards.filter(c => c.taskKind === 'quick' && c.stage === 'active'
    && c.originSessionId === sessionId && c.currentSubtaskId
    && (subIds.get(c.currentSubtaskId) === c.id || c.originMessageId === messages[i].id));
  return candidates.length === 1 && subIds.size <= 1 ? candidates[0] : undefined;
}

export function orderbookHold(turn: OrderbookTurn, lang: 'zh' | 'en'): string | null {
  if (turn.status === 'verified' || turn.status === 'executing' || turn.status === 'waiting_owner') return null;
  const copy = orderbookTurnCopy(turn, lang);
  const uncertain = ['unknown','partial','execution_error'].includes(turn.status);
  return copy.headline + (lang === 'zh' ? '。' : '. ') + (uncertain ? copy.caption
    : lang === 'zh' ? '本次未下单。如需继续，请重新核价并授权。' : 'No order submitted. Obtain a fresh quote and approval to continue.');
}

export function pendingTradeCards(
  cards: LongTermTaskSummary[], taskId: string | undefined, lang: 'zh' | 'en',
): LongTermTaskSummary[] {
  if (!taskId) return cards;
  return cards.map(card => card.id !== taskId ? card : {
    ...card,
    managedState: 'waiting_owner',
    currentSubtaskStatus: 'waiting_owner',
    currentProgressNote: null,
    currentWaitNote: lang === 'zh' ? '请在交易卡核对并确认' : 'Review the order on the approval card',
  });
}
