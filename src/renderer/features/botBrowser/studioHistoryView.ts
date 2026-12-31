import type { StudioChatHistoryPage } from '../../../shared/studioChatHistory';
import { localDayKey } from './panelHistoryDateFilter';

/** Show the match even in a long Twin reply. Keep the original for quoting. */
export function historySnippet(content: string, keyword: string, width = 100): string {
  const normalized = content.replace(/\s+/gu, ' ').trim();
  const find = keyword.trim().replace(/\s+/gu, ' ').toLowerCase();
  const plain = normalized.replace(/!?\[([^\]]+)\]\([^)]+\)/gu, '$1')
    .replace(/(\*\*|~~|^\s*#{1,6} |\x60+)/gu, '');
  const text = !find || plain.toLowerCase().includes(find) ? plain : normalized;
  const index = find ? text.toLowerCase().indexOf(find) : 0;
  const left = Math.max(0, Array.from(text.slice(0, Math.max(index, 0))).length - 14);
  const chars = Array.from(text);
  const end = left + Math.max(width, Array.from(find).length + 14);
  return (left ? '…' : '') + chars.slice(left, end).join('') + (end < chars.length ? '…' : '');
}

export function historyDayLabel(timestamp: number, zh: boolean, nowMs: number = Date.now()): string {
  const date = new Date(timestamp);
  const today = new Date(nowMs);
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
  const key = localDayKey(timestamp);
  const prefix = key === localDayKey(nowMs) ? (zh ? '今天' : 'Today')
    : key === localDayKey(yesterday.getTime()) ? (zh ? '昨天' : 'Yesterday') : '';
  const formatted = date.toLocaleDateString(zh ? 'zh-CN' : 'en-US', {
    month: 'short', day: 'numeric',
    ...(today.getFullYear() !== date.getFullYear() ? {year:'numeric'} : {}),
    ...(!prefix ? {weekday:'short'} : {}),
  });
  return prefix ? prefix + ' · ' + formatted : formatted;
}

/** Storage and search both use descending order. Only the context view
 * reverses that order. Appending cannot invalidate the opposite cursor. */
export function extendHistory(page: StudioChatHistoryPage, more: StudioChatHistoryPage, direction: 'before' | 'after'): StudioChatHistoryPage {
  const ids = new Set(page.messages.map(message => message.id));
  const extra = more.messages.filter(message => !ids.has(message.id));
  return direction === 'before'
    ? { ...page, messages: [...page.messages, ...extra], hasOlder: more.hasOlder && extra.length > 0 }
    : { ...page, messages: [...extra, ...page.messages], hasNewer: more.hasNewer && extra.length > 0 };
}
