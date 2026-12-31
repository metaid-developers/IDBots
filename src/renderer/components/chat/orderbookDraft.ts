import type { OrderbookDepthCardData } from './orderbookCardSyntax';
import { ct, type CommerceLocale } from '../commerce/commerceTradeI18n';
import { dispatchSuiteComposerDraft } from './tokenSuiteUi';

export function orderbookSnapshotLabel(timestamp?: number, locale?: CommerceLocale): string {
  const date = new Date(timestamp && timestamp > 0 ? (timestamp < 1e12 ? timestamp * 1000 : timestamp) : NaN);
  if (!Number.isFinite(date.getTime())) return ct('Snapshot · time unknown', '行情快照 · 时间未知', locale);
  const pad = (n: number) => String(n).padStart(2, '0');
  const day = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  return `${ct('Snapshot', '行情快照', locale)} · ${day} ${time}`;
}

// A level aggregates multiple orders. Its size is never the user's requested quantity.
export function buildOrderbookQuoteDraft(
  pair: Pick<OrderbookDepthCardData, 'pairLabel' | 'baseSymbol' | 'quoteSymbol'>,
  side: 'buy' | 'sell',
  levelPrice?: string,
  locale?: CommerceLocale,
): string {
  const { pairLabel, baseSymbol, quoteSymbol } = pair;
  const price = levelPrice && /^\d+(?:\.\d+)?$/.test(levelPrice) && /[1-9]/.test(levelPrice)
    ? `${levelPrice} ${quoteSymbol}/${baseSymbol}`
    : '';
  const reference = price ? ct(`Snapshot price ${price}. `, `快照参考价 ${price}。`, locale) : '';
  return reference + ct(
    `Refresh the MVC order book for ${pairLabel} and quote the total and fees for ${side === 'buy' ? 'buying' : 'selling'} ${baseSymbol}. Do not place an order. Quantity (${baseSymbol}) `,
    `请刷新 MVC 订单簿，试算在 ${pairLabel} ${side === 'buy' ? '买入' : '卖出'} ${baseSymbol} 的金额和费用。只询价，不下单。数量（${baseSymbol}）`,
    locale,
  );
}

export function dispatchOrderbookDraft(text: string): void {
  dispatchSuiteComposerDraft(text, { onlyIfEmpty: true });
}
