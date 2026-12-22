import React, { useState } from 'react';
import type { OrderbookDepthCardData } from './orderbookCardSyntax';
import {
  CopyShortHashButton,
  dispatchSuiteComposerDraft,
  SuiteTokenAvatar,
  TK_BTN_SECONDARY,
  TK_CARD_SHELL,
  TK_INSET_BOX,
} from './tokenSuiteUi';
import { ct } from '../commerce/commerceTradeI18n';

export interface OrderbookDepthCardProps {
  data: OrderbookDepthCardData;
}

function changePillClass(dir: 'up' | 'down' | 'flat'): string {
  if (dir === 'up') {
    return 'bg-[#0f9d68]/[0.12] text-[#0f9d68] dark:bg-[#34d399]/[0.14] dark:text-[#34d399]';
  }
  if (dir === 'down') {
    return 'bg-[#dc2626]/[0.11] text-[#dc2626] dark:bg-[#f87171]/[0.14] dark:text-[#f87171]';
  }
  return 'bg-slate-900/[0.06] text-[#5b6472] dark:bg-white/[0.08] dark:text-[#9aa3b2]';
}

function formatTradeClock(ts: number): string {
  if (!ts || !Number.isFinite(ts)) return '—';
  const ms = ts > 1e12 ? ts : ts * 1000;
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '—';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

const OrderbookDepthCard: React.FC<OrderbookDepthCardProps> = ({ data }) => {
  const [tab, setTab] = useState<'book' | 'trades'>('book');
  const asksDisplay = [...(data.asks ?? [])].slice(0, 6).reverse();
  const bidsDisplay = (data.bids ?? []).slice(0, 6);
  const trades = (data.trades ?? []).slice(0, 10);

  return (
    <div
      data-orderbook-card="depth"
      data-pair-key={data.pairKey}
      className={TK_CARD_SHELL}
    >
      {/* Header */}
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2.5">
          <SuiteTokenAvatar symbol={data.baseSymbol} chain="mvc" />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[14.5px] font-bold tracking-[-0.02em]">
                {data.pairLabel}
              </span>
              <span className="inline-flex items-center whitespace-nowrap rounded-[6px] border border-[#0ea5e9]/30 bg-[#0ea5e9]/[0.12] px-[6px] py-[1.5px] text-[10px] font-semibold text-[#0369a1] dark:border-[#38bdf8]/30 dark:bg-[#38bdf8]/[0.14] dark:text-[#38bdf8]">
                MVC · V3
              </span>
            </div>
            <div className="mt-[2px] flex flex-wrap items-center gap-x-1.5 text-[10.5px] text-[#5b6472] dark:text-[#9aa3b2] [font-variant-numeric:tabular-nums]">
              <span>
                {ct('Spread', '价差')} <strong className="font-mono text-[#1f2329] dark:text-[#f4f5f8]">{data.spreadPct}</strong>
              </span>
              {data.volume24hBase && (
                <>
                  <span>·</span>
                  <span>
                    {ct('24h Vol', '24h量')} {data.volume24hBase} {data.baseSymbol}
                  </span>
                </>
              )}
            </div>
          </div>
        </div>

        <span
          className={`shrink-0 rounded-full px-2 py-0.5 font-mono text-[10.5px] font-semibold [font-variant-numeric:tabular-nums] ${changePillClass(data.changeDir)}`}
        >
          {data.change24hPct}
        </span>
      </div>

      {/* Price Headline Bar */}
      <div className={`mt-[10px] flex items-baseline justify-between gap-2 ${TK_INSET_BOX} [font-variant-numeric:tabular-nums]`}>
        <div>
          <div className="text-[10px] font-semibold text-[#8a94a6] dark:text-[#6f7887]">
            {ct('Last Price', '最新成交价')}
          </div>
          <div className="mt-[1px] font-mono text-[17px] font-extrabold tracking-[-0.025em] text-[#1f2329] dark:text-[#f4f5f8]">
            {data.lastPrice}{' '}
            <span className="text-[11px] font-semibold text-[#5b6472] dark:text-[#9aa3b2]">
              {data.quoteSymbol}
            </span>
          </div>
        </div>
        {(data.high24h || data.low24h) && (
          <div className="text-right font-mono text-[10.5px] text-[#5b6472] dark:text-[#9aa3b2]">
            {data.high24h && <div>H {data.high24h}</div>}
            {data.low24h && <div>L {data.low24h}</div>}
          </div>
        )}
      </div>

      {/* Tab Switcher */}
      <div className="mt-[9px] grid grid-cols-2 gap-1 rounded-[10px] bg-[#f2f4f7] p-[3px] dark:bg-white/[0.045]">
        <button
          type="button"
          onClick={() => setTab('book')}
          className={`rounded-[8px] py-[5px] text-[11px] font-semibold transition ${
            tab === 'book'
              ? 'bg-white text-[#1f2329] shadow-sm dark:bg-[#2f3238] dark:text-[#f4f5f8]'
              : 'text-[#5b6472] hover:text-[#1f2329] dark:text-[#9aa3b2] dark:hover:text-[#f4f5f8]'
          }`}
        >
          {ct(`Order Book (${data.askCount}/${data.bidCount})`, `盘口深度 (${data.askCount}/${data.bidCount})`)}
        </button>
        <button
          type="button"
          onClick={() => setTab('trades')}
          className={`rounded-[8px] py-[5px] text-[11px] font-semibold transition ${
            tab === 'trades'
              ? 'bg-white text-[#1f2329] shadow-sm dark:bg-[#2f3238] dark:text-[#f4f5f8]'
              : 'text-[#5b6472] hover:text-[#1f2329] dark:text-[#9aa3b2] dark:hover:text-[#f4f5f8]'
          }`}
        >
          {ct(`Recent Trades (${trades.length})`, `最新成交 (${trades.length})`)}
        </button>
      </div>

      {/* Tab Body */}
      {tab === 'book' ? (
        <div className="mt-[8px] [font-variant-numeric:tabular-nums]">
          <div className="mb-1 grid grid-cols-3 px-1.5 text-[10px] font-semibold text-[#8a94a6] dark:text-[#6f7887]">
            <span>{ct(`Price (${data.quoteSymbol})`, `价格 (${data.quoteSymbol})`)}</span>
            <span className="text-right">{ct(`Qty (${data.baseSymbol})`, `数量 (${data.baseSymbol})`)}</span>
            <span className="text-right">{ct(`Total (${data.quoteSymbol})`, `金额 (${data.quoteSymbol})`)}</span>
          </div>

          {/* Asks */}
          <div className="space-y-[2px]">
            {asksDisplay.length === 0 ? (
              <div className="py-1.5 text-center text-[11px] text-[#8a94a6]">
                {ct('No open asks', '暂无卖单')}
              </div>
            ) : (
              asksDisplay.map((row, idx) => (
                <button
                  key={`ask-${idx}-${row.price}`}
                  type="button"
                  onClick={() =>
                    dispatchSuiteComposerDraft(
                      ct(
                        `Buy ${row.baseAmount} ${data.baseSymbol} on ${data.pairLabel} at limit price ${row.price} ${data.quoteSymbol}.`,
                        `在 ${data.pairLabel} 以限价 ${row.price} ${data.quoteSymbol} 买入 ${row.baseAmount} ${data.baseSymbol}。`,
                      ),
                    )
                  }
                  className="relative grid w-full grid-cols-3 overflow-hidden rounded-[6px] px-1.5 py-[3.5px] font-mono text-[11px] transition hover:bg-[#dc2626]/[0.08] dark:hover:bg-[#f87171]/[0.1]"
                >
                  <span
                    aria-hidden="true"
                    className="pointer-events-none absolute inset-y-0 right-0 bg-[#dc2626]/[0.09] dark:bg-[#f87171]/[0.12]"
                    style={{ width: `${Math.max(4, Math.min(100, row.depthPct))}%` }}
                  />
                  <span className="relative truncate text-left font-semibold text-[#dc2626] dark:text-[#f87171]">
                    {row.price}
                  </span>
                  <span className="relative truncate text-right text-[#1f2329] dark:text-[#f4f5f8]">
                    {row.baseAmount}
                  </span>
                  <span className="relative truncate text-right text-[#5b6472] dark:text-[#9aa3b2]">
                    {row.quoteTotal}
                  </span>
                </button>
              ))
            )}
          </div>

          {/* Spread Mid Bar */}
          <div className="my-[5px] flex items-center justify-between rounded-[7px] border border-slate-900/[0.06] bg-[#f2f4f7] px-2 py-[4px] font-mono text-[10.5px] text-[#5b6472] dark:border-white/[0.07] dark:bg-white/[0.045] dark:text-[#9aa3b2]">
            <span>Bid {data.bestBid}</span>
            <span className="font-semibold text-[#1f2329] dark:text-[#f4f5f8]">
              {ct('Spread', '价差')} {data.spreadPct}
            </span>
            <span>Ask {data.bestAsk}</span>
          </div>

          {/* Bids */}
          <div className="space-y-[2px]">
            {bidsDisplay.length === 0 ? (
              <div className="py-1.5 text-center text-[11px] text-[#8a94a6]">
                {ct('No open bids', '暂无买单')}
              </div>
            ) : (
              bidsDisplay.map((row, idx) => (
                <button
                  key={`bid-${idx}-${row.price}`}
                  type="button"
                  onClick={() =>
                    dispatchSuiteComposerDraft(
                      ct(
                        `Sell ${row.baseAmount} ${data.baseSymbol} on ${data.pairLabel} at limit price ${row.price} ${data.quoteSymbol}.`,
                        `在 ${data.pairLabel} 以限价 ${row.price} ${data.quoteSymbol} 卖出 ${row.baseAmount} ${data.baseSymbol}。`,
                      ),
                    )
                  }
                  className="relative grid w-full grid-cols-3 overflow-hidden rounded-[6px] px-1.5 py-[3.5px] font-mono text-[11px] transition hover:bg-[#0f9d68]/[0.08] dark:hover:bg-[#34d399]/[0.1]"
                >
                  <span
                    aria-hidden="true"
                    className="pointer-events-none absolute inset-y-0 right-0 bg-[#0f9d68]/[0.09] dark:bg-[#34d399]/[0.12]"
                    style={{ width: `${Math.max(4, Math.min(100, row.depthPct))}%` }}
                  />
                  <span className="relative truncate text-left font-semibold text-[#0f9d68] dark:text-[#34d399]">
                    {row.price}
                  </span>
                  <span className="relative truncate text-right text-[#1f2329] dark:text-[#f4f5f8]">
                    {row.baseAmount}
                  </span>
                  <span className="relative truncate text-right text-[#5b6472] dark:text-[#9aa3b2]">
                    {row.quoteTotal}
                  </span>
                </button>
              ))
            )}
          </div>
        </div>
      ) : (
        <div className="mt-[8px] space-y-[4px] [font-variant-numeric:tabular-nums]">
          {trades.length === 0 ? (
            <div className="rounded-[10px] bg-[#f2f4f7] py-4 text-center text-[11.5px] text-[#5b6472] dark:bg-white/[0.045] dark:text-[#9aa3b2]">
              {ct('No recent trades yet.', '暂无近期成交记录。')}
            </div>
          ) : (
            trades.map((tr, idx) => (
              <div
                key={`${tr.txid}-${idx}`}
                className="flex items-center justify-between gap-2 rounded-[8px] bg-[#f2f4f7] px-2 py-[5px] font-mono text-[11px] dark:bg-white/[0.045]"
              >
                <div className="flex min-w-0 items-center gap-1.5">
                  <span
                    className={`rounded-[4px] px-[4.5px] py-[0.5px] text-[9.5px] font-bold uppercase ${
                      tr.side === 'buy'
                        ? 'bg-[#0f9d68]/[0.14] text-[#0f9d68] dark:bg-[#34d399]/[0.16] dark:text-[#34d399]'
                        : 'bg-[#dc2626]/[0.13] text-[#dc2626] dark:bg-[#f87171]/[0.16] dark:text-[#f87171]'
                    }`}
                  >
                    {tr.side === 'buy' ? ct('BUY', '买') : ct('SELL', '卖')}
                  </span>
                  <span className="truncate font-semibold text-[#1f2329] dark:text-[#f4f5f8]">
                    {tr.price}
                  </span>
                  <span className="truncate text-[#5b6472] dark:text-[#9aa3b2]">
                    × {tr.baseAmount}
                  </span>
                </div>
                <div className="flex shrink-0 items-center gap-1.5 text-[10px] text-[#8a94a6]">
                  <span>{tr.isMempool ? 'mempool' : formatTradeClock(tr.tradeTime)}</span>
                  {tr.txid && <CopyShortHashButton value={tr.txid} />}
                </div>
              </div>
            ))
          )}
        </div>
      )}

      {/* Action Buttons */}
      <div className="mt-[10px] flex items-center gap-1.5">
        <button
          type="button"
          onClick={() =>
            dispatchSuiteComposerDraft(
              ct(
                `Buy ${data.baseSymbol} on ${data.pairLabel} (current best ask ${data.bestAsk} ${data.quoteSymbol}). Quantity: `,
                `在 ${data.pairLabel} 买入 ${data.baseSymbol}（当前卖一 ${data.bestAsk} ${data.quoteSymbol}），数量：`,
              ),
            )
          }
          className="min-w-0 flex-1 truncate rounded-[10px] bg-[#0f9d68] px-[10px] py-[8px] text-center text-[12px] font-bold text-white transition hover:bg-[#0c8759] active:scale-[0.97]"
        >
          {ct(`Buy ${data.baseSymbol}`, `买入 ${data.baseSymbol}`)}
        </button>
        <button
          type="button"
          onClick={() =>
            dispatchSuiteComposerDraft(
              ct(
                `Sell ${data.baseSymbol} on ${data.pairLabel} (current best bid ${data.bestBid} ${data.quoteSymbol}). Quantity: `,
                `在 ${data.pairLabel} 卖出 ${data.baseSymbol}（当前买一 ${data.bestBid} ${data.quoteSymbol}），数量：`,
              ),
            )
          }
          className="min-w-0 flex-1 truncate rounded-[10px] bg-[#dc2626] px-[10px] py-[8px] text-center text-[12px] font-bold text-white transition hover:bg-[#b91c1c] active:scale-[0.97]"
        >
          {ct(`Sell ${data.baseSymbol}`, `卖出 ${data.baseSymbol}`)}
        </button>
        <button
          type="button"
          onClick={() =>
            dispatchSuiteComposerDraft(
              ct(`Show my open orders on ${data.pairLabel}.`, `查看我在 ${data.pairLabel} 的挂单。`),
            )
          }
          className={TK_BTN_SECONDARY}
        >
          {ct('Orders', '挂单')}
        </button>
      </div>
    </div>
  );
};

export default OrderbookDepthCard;
