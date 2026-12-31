import React, { useState } from 'react';
import { inferFtChainAndStandard, type FtTradesCardData } from './ftCardSyntax';
import {
  ChainStandardBadge,
  CopyShortHashButton,
  RailVenueBadge,
  SuiteTokenAvatar,
  TK_CARD_SHELL,
  TK_INSET_BOX,
} from './tokenSuiteUi';
import { ct } from '../commerce/commerceTradeI18n';

export interface FtTradesCardProps {
  data: FtTradesCardData;
}

const PAGE_SIZE = 6;

function formatTradeTime(ts?: number): string {
  if (!ts || !Number.isFinite(ts)) return '';
  const ms = ts > 1e12 ? ts : ts * 1000;
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '';
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  return `${mm}-${dd} ${hh}:${mi}`;
}

const FtTradesCard: React.FC<FtTradesCardProps> = ({ data }) => {
  const [page, setPage] = useState(0);
  const { chain, standard } = inferFtChainAndStandard(data.assetKey, undefined, undefined, data.rail);
  const totalPages = Math.max(1, Math.ceil(data.trades.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages - 1);
  const slice = data.trades.slice(safePage * PAGE_SIZE, safePage * PAGE_SIZE + PAGE_SIZE);

  return (
    <div
      data-ft-card="trades"
      data-scope={data.scope}
      className={TK_CARD_SHELL}
    >
      {/* Header */}
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2.5">
          <SuiteTokenAvatar symbol={data.symbol} chain={chain} />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[14.5px] font-bold tracking-[-0.02em]">
                ${data.symbol} · {data.scope === 'mine' ? ct('My Trades', '我的成交') : ct('Recent Trades', '近期成交')}
              </span>
            </div>
            <div className="mt-[2px] flex flex-wrap items-center gap-1.5 text-[11px] text-[#5b6472] dark:text-[#9aa3b2]">
              {data.rail ? (
                <RailVenueBadge rail={data.rail} compact />
              ) : (
                <ChainStandardBadge chain={chain} standard={standard} compact />
              )}
              <span>· {data.total} {ct('trade(s)', '笔成交')}</span>
            </div>
          </div>
        </div>
      </div>

      {/* Trade Rows */}
      {slice.length === 0 ? (
        <div className={`mt-[10px] text-center text-[12px] text-[#5b6472] dark:text-[#9aa3b2] ${TK_INSET_BOX}`}>
          {data.scope === 'mine'
            ? ct('No executed trades yet for this wallet.', '当前钱包暂无该代币成交记录。')
            : ct('No recent trades recorded yet.', '暂无近期成交记录。')}
        </div>
      ) : (
        <div className="mt-[10px] flex flex-col gap-[6px] [font-variant-numeric:tabular-nums]">
          {slice.map((row, idx) => {
            const timeText = formatTradeTime(row.timestamp);
            const key = row.txid || row.orderId || `${safePage}-${idx}`;
            return (
              <div
                key={key}
                className="rounded-[11px] bg-[#f2f4f7] px-[10px] py-[8px] dark:bg-white/[0.045]"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-1.5">
                    {row.side && (
                      <span
                        className={`rounded-[5px] px-1.5 py-[1px] text-[9.5px] font-bold ${
                          row.side === 'buy'
                            ? 'bg-[#0f9d68]/[0.13] text-[#0f9d68] dark:text-[#34d399]'
                            : 'bg-[#dc3545]/[0.12] text-[#dc3545] dark:text-[#fb7185]'
                        }`}
                      >
                        {row.side === 'buy' ? ct('BUY', '买入') : ct('SELL', '卖出')}
                      </span>
                    )}
                    <span className="truncate font-mono text-[12.5px] font-bold text-[#1f2329] dark:text-[#f4f5f8]">
                      {row.amountDisplay} {data.symbol}
                    </span>
                  </div>
                  <span className="shrink-0 font-mono text-[12px] font-bold text-[#1f2329] dark:text-[#f4f5f8]">
                    {row.totalPriceLabel}
                  </span>
                </div>

                <div className="mt-[4px] flex items-center justify-between gap-2 text-[10.5px] text-[#5b6472] dark:text-[#9aa3b2]">
                  <span className="truncate font-mono">
                    {row.unitPriceLabel}
                    {timeText ? ` · ${timeText}` : ''}
                  </span>
                  {row.txid && <CopyShortHashButton value={row.txid} />}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Pagination */}
      {totalPages > 1 && (
        <div className="mt-[9px] flex items-center justify-between text-[11px] text-[#5b6472] dark:text-[#9aa3b2]">
          <button
            type="button"
            disabled={safePage === 0}
            onClick={() => setPage((p) => Math.max(0, p - 1))}
            className="rounded-[7px] border border-slate-900/[0.09] px-2 py-0.5 font-semibold disabled:opacity-40 dark:border-white/[0.1]"
          >
            ‹ {ct('Prev', '上一页')}
          </button>
          <span className="font-mono font-semibold">
            {safePage + 1}/{totalPages}
          </span>
          <button
            type="button"
            disabled={safePage >= totalPages - 1}
            onClick={() => setPage((p) => Math.min(totalPages - 1, p + 1))}
            className="rounded-[7px] border border-slate-900/[0.09] px-2 py-0.5 font-semibold disabled:opacity-40 dark:border-white/[0.1]"
          >
            {ct('Next', '下一页')} ›
          </button>
        </div>
      )}
    </div>
  );
};

export default FtTradesCard;
