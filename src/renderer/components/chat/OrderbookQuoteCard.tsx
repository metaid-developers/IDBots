import React from 'react';
import { ct } from '../commerce/commerceTradeI18n';
import { normalizeOrderbookQuote, type OrderbookQuoteCardData } from './orderbookCardSyntax';
import { SuiteTokenAvatar, TK_CARD_COMPACT_SHELL, TK_INSET_BOX } from './tokenSuiteUi';

const muted = 'text-[#5b6472] dark:text-[#a8b0be]';

function QuoteRow({ label, value, highlight = false }: { label: string; value: string; highlight?: boolean }) {
  return (
    <div className="flex flex-wrap items-baseline justify-between gap-x-2 text-[12px] leading-[19px]">
      <dt className={highlight ? 'font-semibold text-amber-800 dark:text-amber-300' : muted}>{label}</dt>
      <dd className={`ml-auto min-w-0 text-right font-medium ${highlight ? 'text-amber-800 dark:text-amber-300' : ''}`}>
        {value}
      </dd>
    </div>
  );
}

const OrderbookQuoteCard: React.FC<{ data: OrderbookQuoteCardData }> = ({ data }) => {
  const quote = normalizeOrderbookQuote(data);
  if (!quote) return null;
  const { baseSymbol, quoteSymbol, filledBase, unfilledBase, estimatedDebit, networkFeeSpace } = quote;
  const buy = quote.side === 'buy';
  const time = new Date(quote.fetchedAt);
  const stamp = time.toLocaleString(ct('en-US', 'zh-CN'), {
    year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  });
  const principal = quote.totalQuote + ' ' + quoteSymbol;
  return (
    <section
      data-orderbook-card="quote"
      aria-label={ct('Read-only order book quote', '订单簿只读询价')}
      className={`${TK_CARD_COMPACT_SHELL} min-w-0 [overflow-wrap:anywhere] [font-variant-numeric:tabular-nums]`}
    >
      <div className="flex flex-wrap items-center gap-2">
        <SuiteTokenAvatar chain="mvc" symbol={baseSymbol} size="sm" />
        <div className="min-w-0 flex-1">
          <div className="text-[14px] font-bold leading-5">{quote.pairLabel}</div>
          <div className={`text-[11px] leading-4 ${muted}`}>
            {buy ? ct('Buy quote', '买入询价') : ct('Sell quote', '卖出询价')}
            {' · '}{ct('Read-only snapshot', '只读快照')}
          </div>
        </div>
        <span className="rounded-full bg-sky-50 px-2 py-1 text-[11px] font-semibold text-sky-800 dark:bg-sky-400/10 dark:text-sky-300">
          {ct('No order placed', '未下单')}
        </span>
      </div>
      <dl className="mt-3 space-y-0.5">
        <QuoteRow label={ct('Requested', '询价数量')} value={quote.requestedAmount + ' ' + baseSymbol} />
        <QuoteRow label={ct('Est. fill', '预计可成交')} value={filledBase + ' ' + baseSymbol} />
        {/[1-9]/.test(unfilledBase) && (
          <QuoteRow label={ct('Est. unfilled', '预计未成交')} value={unfilledBase + ' ' + baseSymbol} highlight />
        )}
        <QuoteRow label={ct('Est. average price', '预计均价')} value={quote.legsCount ? quote.avgPrice + ' ' + quoteSymbol : '—'} />
        {quote.limitPrice && (
          <QuoteRow label={buy ? ct('Max price', '价格上限') : ct('Min price', '价格下限')} value={quote.limitPrice + ' ' + quoteSymbol} />
        )}
      </dl>
      <dl className={`mt-2 space-y-0.5 ${TK_INSET_BOX}`}>
        <div className="mb-1.5 flex flex-wrap items-baseline justify-between gap-x-2 border-b border-slate-900/10 pb-1.5 dark:border-white/10">
          <dt className="text-[12px] font-semibold">
            {estimatedDebit ? ct('Est. total incl. fees', '预计合计（含费）') : ct('Value before fees', '预计成交额（不含费）')}
          </dt>
          <dd className="ml-auto min-w-0 text-right text-[16px] font-bold">{estimatedDebit ?? principal}</dd>
        </div>
        {estimatedDebit && <QuoteRow label={ct('Principal', '本金')} value={principal} />}
        <QuoteRow label={ct('Protocol fee', '协议费')} value={quote.feeQuote + ' ' + quote.feeSymbol} />
        <QuoteRow label={ct('Est. network fee', '预计网络费')} value={networkFeeSpace === undefined
          ? ct('Unavailable', '暂无估算') : networkFeeSpace + ' SPACE'} />
      </dl>
      <div className={`mt-2 flex flex-wrap justify-between gap-x-2 text-[10.5px] leading-4 ${muted}`}>
        <time dateTime={time.toISOString()}>{stamp}</time>
        <span>{ct('Est. matches ' + quote.legsCount, '预计撮合 ' + quote.legsCount + ' 笔')}</span>
      </div>
    </section>
  );
};

export default OrderbookQuoteCard;
