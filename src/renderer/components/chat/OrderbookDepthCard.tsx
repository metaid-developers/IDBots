import React, { useEffect, useState } from 'react';
import { ArrowPathIcon } from '@heroicons/react/24/outline';
import type { OrderbookDepthCardData, OrderbookKlineRowData } from './orderbookCardSyntax';
import {
  CopyShortHashButton,
  SuiteTokenAvatar,
  TK_BTN_SECONDARY,
  TK_CARD_SHELL,
  TK_INSET_BOX,
} from './tokenSuiteUi';
import { buildOrderbookQuoteDraft, dispatchOrderbookDraft, orderbookSnapshotLabel } from './orderbookDraft';
import { ct } from '../commerce/commerceTradeI18n';

export interface OrderbookDepthCardProps {
  data: OrderbookDepthCardData;
}

const KLINE_INTERVALS = ['5m', '15m', '30m', '1h', '4h', '1d'] as const;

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

function formatCandleTime(ts: number): string {
  if (!ts || !Number.isFinite(ts)) return '';
  const ms = ts > 1e12 ? ts : ts * 1000;
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function renderKlineChart(klines: OrderbookKlineRowData[], quoteSymbol: string) {
  const valid = klines
    .map((k) => ({
      ...k,
      o: Number(k.open),
      h: Number(k.high),
      l: Number(k.low),
      c: Number(k.close),
    }))
    .filter((k) => Number.isFinite(k.o) && Number.isFinite(k.h) && Number.isFinite(k.l) && Number.isFinite(k.c) && k.h > 0);

  if (valid.length === 0) {
    return (
      <div className="rounded-[10px] bg-[#f2f4f7] py-5 text-center text-[11.5px] text-[#5b6472] dark:bg-white/[0.045] dark:text-[#9aa3b2]">
        {ct('No K-line candles available for this interval yet.', '该周期暂无 K 线数据。')}
      </div>
    );
  }

  const minLow = Math.min(...valid.map((k) => k.l));
  const maxHigh = Math.max(...valid.map((k) => k.h));
  const range = maxHigh - minLow || Math.max(maxHigh * 0.02, 1e-12);
  const width = 320;
  const height = 112;
  const padX = 6;
  const padY = 8;
  const innerW = width - padX * 2;
  const innerH = height - padY * 2;
  const step = innerW / Math.max(valid.length, 1);
  const candleW = Math.max(2.5, Math.min(9, step * 0.62));
  const yOf = (price: number) => padY + ((maxHigh - price) / range) * innerH;
  const latest = valid[valid.length - 1];

  return (
    <div className="rounded-[10px] border border-slate-900/[0.06] bg-[#f2f4f7] p-2 dark:border-white/[0.07] dark:bg-white/[0.045]">
      <div className="mb-1 flex flex-wrap items-center justify-between gap-1 font-mono text-[10px] text-[#5b6472] dark:text-[#9aa3b2] [font-variant-numeric:tabular-nums]">
        <span>
          O <strong className="text-[#1f2329] dark:text-[#f4f5f8]">{latest.open}</strong>
          {' '}H <strong className="text-[#0f9d68] dark:text-[#34d399]">{latest.high}</strong>
          {' '}L <strong className="text-[#dc2626] dark:text-[#f87171]">{latest.low}</strong>
          {' '}C <strong className="text-[#1f2329] dark:text-[#f4f5f8]">{latest.close}</strong>
        </span>
        <span>{formatCandleTime(latest.time)}</span>
      </div>
      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="h-[112px] w-full overflow-visible"
        role="img"
        aria-label={ct('Price K-line chart', '价格 K 线图')}
      >
        {/* Horizontal guide lines */}
        <line x1={padX} y1={padY} x2={width - padX} y2={padY} stroke="currentColor" strokeOpacity="0.1" strokeDasharray="2 2" />
        <line x1={padX} y1={height / 2} x2={width - padX} y2={height / 2} stroke="currentColor" strokeOpacity="0.1" strokeDasharray="2 2" />
        <line x1={padX} y1={height - padY} x2={width - padX} y2={height - padY} stroke="currentColor" strokeOpacity="0.1" strokeDasharray="2 2" />
        {valid.map((k, idx) => {
          const cx = padX + step * idx + step / 2;
          const up = k.c >= k.o;
          const color = up ? '#0f9d68' : '#dc2626';
          const yHigh = yOf(k.h);
          const yLow = yOf(k.l);
          const yTop = yOf(Math.max(k.o, k.c));
          const yBot = yOf(Math.min(k.o, k.c));
          const bodyH = Math.max(1.5, yBot - yTop);
          return (
            <g key={`${k.time}-${idx}`}>
              <line x1={cx} y1={yHigh} x2={cx} y2={yLow} stroke={color} strokeWidth="1.2" />
              <rect x={cx - candleW / 2} y={yTop} width={candleW} height={bodyH} rx="0.8" fill={color} />
            </g>
          );
        })}
      </svg>
      <div className="mt-1 flex items-center justify-between font-mono text-[9.5px] text-[#8a94a6] [font-variant-numeric:tabular-nums]">
        <span>{ct('Range Low', '区间低')} {valid.reduce((acc, k) => (k.l < acc.l ? k : acc), valid[0]).low} {quoteSymbol}</span>
        <span>{ct('Range High', '区间高')} {valid.reduce((acc, k) => (k.h > acc.h ? k : acc), valid[0]).high} {quoteSymbol}</span>
      </div>
    </div>
  );
}

const OrderbookDepthCard: React.FC<OrderbookDepthCardProps> = ({ data }) => {
  const [liveData, setLiveData] = useState<OrderbookDepthCardData>(data);
  const [tab, setTab] = useState<'book' | 'trades' | 'kline'>('book');
  const [klineInterval, setKlineInterval] = useState<string>(data.klineInterval || '15m');
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);

  useEffect(() => {
    setLiveData(data);
    if (data.klineInterval) setKlineInterval(data.klineInterval);
  }, [data]);

  const canDirectRefresh = typeof window !== 'undefined' && typeof window.electron?.orderbook?.getDepth === 'function';

  const handleRefresh = async (nextInterval?: string) => {
    const interval = nextInterval || klineInterval;
    if (!canDirectRefresh || refreshing) return;
    setRefreshing(true);
    setRefreshError(null);
    try {
      const res = await window.electron!.orderbook!.getDepth({
        pair: liveData.pairKey,
        depthLevels: 8,
        tradesLimit: 12,
        klineInterval: interval,
        klineLimit: 24,
      });
      if (res.ok && res.data) {
        setLiveData(res.data);
        setKlineInterval(res.data.klineInterval || interval);
      } else if (res.error) {
        setRefreshError(res.error);
      }
    } catch (err) {
      setRefreshError(err instanceof Error ? err.message : String(err));
    } finally {
      setRefreshing(false);
    }
  };

  const asksDisplay = [...(liveData.asks ?? [])].slice(0, 6).reverse();
  const bidsDisplay = (liveData.bids ?? []).slice(0, 6);
  const trades = (liveData.trades ?? []).slice(0, 10);
  const klines = liveData.klines ?? [];

  return (
    <div
      data-orderbook-card="depth"
      data-pair-key={liveData.pairKey}
      className={TK_CARD_SHELL}
    >
      {/* Header */}
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2.5">
          <SuiteTokenAvatar symbol={liveData.baseSymbol} chain="mvc" />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[14.5px] font-bold tracking-[-0.02em]">
                {liveData.pairLabel}
              </span>
              <span className="inline-flex items-center whitespace-nowrap rounded-[6px] border border-[#0ea5e9]/30 bg-[#0ea5e9]/[0.12] px-[6px] py-[1.5px] text-[10px] font-semibold text-[#0369a1] dark:border-[#38bdf8]/30 dark:bg-[#38bdf8]/[0.14] dark:text-[#38bdf8]">
                MVC · V3
              </span>
            </div>
            <div className="mt-[2px] flex flex-wrap items-center gap-x-1.5 text-[10.5px] text-[#5b6472] dark:text-[#9aa3b2] [font-variant-numeric:tabular-nums]">
              <span>
                {ct('Spread', '价差')} <strong className="font-mono text-[#1f2329] dark:text-[#f4f5f8]">{liveData.spreadPct}</strong>
              </span>
              {liveData.volume24hBase && (
                <>
                  <span>·</span>
                  <span>
                    {ct('24h Vol', '24h量')} {liveData.volume24hBase} {liveData.baseSymbol}
                  </span>
                </>
              )}
            </div>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <span
            className={`rounded-full px-2 py-0.5 font-mono text-[10.5px] font-semibold [font-variant-numeric:tabular-nums] ${changePillClass(liveData.changeDir)}`}
          >
            {liveData.change24hPct}
          </span>
          {canDirectRefresh && (
            <button
              type="button"
              onClick={() => void handleRefresh()}
              disabled={refreshing}
              title={ct('Refresh live depth', '刷新实时盘口')}
              className="grid h-6 w-6 place-items-center rounded-[7px] border border-slate-900/[0.08] bg-white text-[#5b6472] transition hover:text-[#1f2329] disabled:opacity-50 dark:border-white/[0.1] dark:bg-white/[0.06] dark:text-[#9aa3b2] dark:hover:text-[#f4f5f8]"
            >
              <ArrowPathIcon className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin' : ''}`} />
            </button>
          )}
        </div>
      </div>

      <div className="mt-1 flex items-center justify-between gap-2 text-[10.5px] text-[#5b6472] dark:text-[#9aa3b2] [font-variant-numeric:tabular-nums]">
        <span>{orderbookSnapshotLabel(liveData.updatedAt)}</span>
        {refreshError && <span className="truncate text-[#dc2626] dark:text-[#f87171]">{refreshError}</span>}
      </div>

      {/* Price Headline Bar */}
      <div className={`mt-[10px] flex items-baseline justify-between gap-2 ${TK_INSET_BOX} [font-variant-numeric:tabular-nums]`}>
        <div>
          <div className="text-[10px] font-semibold text-[#8a94a6] dark:text-[#6f7887]">
            {ct('Reference price', '参考价')}
          </div>
          <div className="mt-[1px] font-mono text-[17px] font-extrabold tracking-[-0.025em] text-[#1f2329] dark:text-[#f4f5f8]">
            {liveData.lastPrice}{' '}
            <span className="text-[11px] font-semibold text-[#5b6472] dark:text-[#9aa3b2]">
              {liveData.quoteSymbol}
            </span>
          </div>
        </div>
        {(liveData.high24h || liveData.low24h) && (
          <div className="text-right font-mono text-[10.5px] text-[#5b6472] dark:text-[#9aa3b2]">
            {liveData.high24h && <div>H {liveData.high24h}</div>}
            {liveData.low24h && <div>L {liveData.low24h}</div>}
          </div>
        )}
      </div>

      {/* Tab Switcher */}
      <div className="mt-[9px] grid grid-cols-3 gap-1 rounded-[10px] bg-[#f2f4f7] p-[3px] dark:bg-white/[0.045]">
        <button
          type="button"
          onClick={() => setTab('book')}
          className={`rounded-[8px] py-[5px] text-[11px] font-semibold transition ${
            tab === 'book'
              ? 'bg-white text-[#1f2329] shadow-sm dark:bg-[#2f3238] dark:text-[#f4f5f8]'
              : 'text-[#5b6472] hover:text-[#1f2329] dark:text-[#9aa3b2] dark:hover:text-[#f4f5f8]'
          }`}
        >
          {ct(`Book (${liveData.askCount}/${liveData.bidCount})`, `盘口 (${liveData.askCount}/${liveData.bidCount})`)}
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
          {ct(`Trades (${trades.length})`, `成交 (${trades.length})`)}
        </button>
        <button
          type="button"
          onClick={() => setTab('kline')}
          className={`rounded-[8px] py-[5px] text-[11px] font-semibold transition ${
            tab === 'kline'
              ? 'bg-white text-[#1f2329] shadow-sm dark:bg-[#2f3238] dark:text-[#f4f5f8]'
              : 'text-[#5b6472] hover:text-[#1f2329] dark:text-[#9aa3b2] dark:hover:text-[#f4f5f8]'
          }`}
        >
          {ct('K-Line', 'K 线')}
        </button>
      </div>

      {/* Tab Body */}
      {tab === 'book' ? (
        <div className="mt-[8px] [font-variant-numeric:tabular-nums]">
          <div className="mb-1 grid grid-cols-3 px-1.5 text-[10px] font-semibold text-[#8a94a6] dark:text-[#6f7887]">
            <span>{ct(`Price (${liveData.quoteSymbol})`, `价格 (${liveData.quoteSymbol})`)}</span>
            <span className="text-right">{ct(`Qty (${liveData.baseSymbol})`, `数量 (${liveData.baseSymbol})`)}</span>
            <span className="text-right">{ct(`Total (${liveData.quoteSymbol})`, `金额 (${liveData.quoteSymbol})`)}</span>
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
                  title={ct('Draft a buy quote at this snapshot level', '按此档参考价填写买入询价草稿')}
                  onClick={() => dispatchOrderbookDraft(buildOrderbookQuoteDraft(liveData, 'buy', row.price))}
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
            <span>Bid {liveData.bestBid}</span>
            <span className="font-semibold text-[#1f2329] dark:text-[#f4f5f8]">
              {ct('Spread', '价差')} {liveData.spreadPct}
            </span>
            <span>Ask {liveData.bestAsk}</span>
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
                  title={ct('Draft a sell quote at this snapshot level', '按此档参考价填写卖出询价草稿')}
                  onClick={() => dispatchOrderbookDraft(buildOrderbookQuoteDraft(liveData, 'sell', row.price))}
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
      ) : tab === 'trades' ? (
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
      ) : (
        <div className="mt-[8px] space-y-2">
          <div className="flex flex-wrap items-center gap-1">
            {KLINE_INTERVALS.map((iv) => (
              <button
                key={iv}
                type="button"
                disabled={refreshing || !canDirectRefresh}
                onClick={() => {
                  if (!canDirectRefresh || refreshing) return;
                  void handleRefresh(iv);
                }}
                className={`rounded-[6px] px-2 py-0.5 font-mono text-[10px] font-semibold transition disabled:opacity-50 ${
                  klineInterval === iv
                    ? 'bg-[#1f2329] text-white dark:bg-[#f4f5f8] dark:text-[#1f2329]'
                    : 'bg-[#f2f4f7] text-[#5b6472] hover:text-[#1f2329] dark:bg-white/[0.06] dark:text-[#9aa3b2]'
                }`}
              >
                {iv}
              </button>
            ))}
          </div>
          {renderKlineChart(klines, liveData.quoteSymbol)}
        </div>
      )}

      <p className="mt-2 text-[10.5px] text-[#5b6472] dark:text-[#9aa3b2]">
        {ct('Tap a level or action to draft a message. Enter your own quantity for a quote.', '点击档位或按钮只填入草稿。询价时请自行填写数量。')}
      </p>
      {/* Action Buttons */}
      <div className="mt-[10px] flex items-center gap-1.5">
        <button
          type="button"
          onClick={() => dispatchOrderbookDraft(buildOrderbookQuoteDraft(liveData, 'buy'))}
          className="min-w-0 flex-1 truncate rounded-[10px] bg-[#0f9d68] px-[10px] py-[8px] text-center text-[12px] font-bold text-white transition hover:bg-[#0c8759] active:scale-[0.97]"
        >
          {ct('Buy quote', '买入询价')}
        </button>
        <button
          type="button"
          onClick={() => dispatchOrderbookDraft(buildOrderbookQuoteDraft(liveData, 'sell'))}
          className="min-w-0 flex-1 truncate rounded-[10px] bg-[#dc2626] px-[10px] py-[8px] text-center text-[12px] font-bold text-white transition hover:bg-[#b91c1c] active:scale-[0.97]"
        >
          {ct('Sell quote', '卖出询价')}
        </button>
        <button
          type="button"
          onClick={() =>
            dispatchOrderbookDraft(
              ct(`Show my open orders on ${liveData.pairLabel}.`, `查看我在 ${liveData.pairLabel} 的挂单。`),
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
