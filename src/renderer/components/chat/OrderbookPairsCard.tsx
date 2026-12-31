import React from 'react';
import type { OrderbookPairsCardData, OrderbookPairsCardRow } from './orderbookCardSyntax';
import {
  SuiteTokenAvatar,
  TK_CARD_SHELL,
  TK_CHIP_BTN,
} from './tokenSuiteUi';
import { dispatchOrderbookDraft, orderbookSnapshotLabel } from './orderbookDraft';
import { ct } from '../commerce/commerceTradeI18n';

export interface OrderbookPairsCardProps {
  data: OrderbookPairsCardData;
}

function formatPairKindBadge(row: OrderbookPairsCardRow): string {
  if (row.isSpaceBase) return 'SPACE Base';
  if (row.isTokenPair) return 'FT / FT';
  return 'FT / SPACE';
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

function buildInspectPairPrompt(row: OrderbookPairsCardRow): string {
  return ct(
    `Show live MVC Orderbook depth and recent trades for ${row.pairLabel}.`,
    `查看 ${row.pairLabel} 的 MVC 订单簿深度和最新成交。`,
  );
}

const OrderbookPairsCard: React.FC<OrderbookPairsCardProps> = ({ data }) => {
  const pairs = data.pairs ?? [];

  return (
    <div data-orderbook-card="pairs" className={TK_CARD_SHELL}>
      {/* Header */}
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2.5">
          <SuiteTokenAvatar symbol="OB" chain="mvc" glyphOverride="⇄" />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[14.5px] font-bold tracking-[-0.02em]">
                {ct('MVC Orderbook DEX', 'MVC 订单簿 DEX')}
              </span>
              <span className="inline-flex items-center whitespace-nowrap rounded-[6px] border border-[#0ea5e9]/30 bg-[#0ea5e9]/[0.12] px-[6px] py-[1.5px] text-[10px] font-semibold text-[#0369a1] dark:border-[#38bdf8]/30 dark:bg-[#38bdf8]/[0.14] dark:text-[#38bdf8]">
                MVC · V3
              </span>
            </div>
            <div className="mt-[2px] text-[10.5px] text-[#5b6472] dark:text-[#9aa3b2]">
              metaid.market/book · {ct('Non-custodial on-chain CLOB', '非托管链上订单簿')}
            </div>
          </div>
        </div>

        <span className="shrink-0 rounded-full bg-[#f2f4f7] px-2 py-0.5 font-mono text-[10.5px] font-semibold text-[#5b6472] dark:bg-white/[0.06] dark:text-[#9aa3b2] [font-variant-numeric:tabular-nums]">
          {ct(`${data.totalPairs} pairs`, `共 ${data.totalPairs} 对`)}
        </span>
      </div>

      <div className="mt-1 text-[10.5px] text-[#5b6472] dark:text-[#9aa3b2] [font-variant-numeric:tabular-nums]">
        {orderbookSnapshotLabel(data.fetchedAt)}
      </div>

      {/* Pair rows */}
      {pairs.length === 0 ? (
        <div className="mt-[10px] rounded-[11px] bg-[#f2f4f7] px-3 py-4 text-center text-[12px] text-[#5b6472] dark:bg-white/[0.045] dark:text-[#9aa3b2]">
          {ct('No active pairs in this snapshot.', '这份快照中没有活跃交易对。')}
        </div>
      ) : (
        <div className="mt-[10px] space-y-[6px] [font-variant-numeric:tabular-nums]">
          {pairs.map((row) => (
            <button
              key={row.pairKey}
              type="button"
              onClick={() => dispatchOrderbookDraft(buildInspectPairPrompt(row))}
              className="group flex w-full items-center justify-between gap-2 rounded-[11px] border border-slate-900/[0.06] bg-[#f2f4f7] px-[10px] py-[8px] text-left transition hover:border-[#0ea5e9]/40 hover:bg-[#eaeef4] active:scale-[0.99] dark:border-white/[0.07] dark:bg-white/[0.045] dark:hover:border-[#38bdf8]/40 dark:hover:bg-white/[0.075]"
            >
              <div className="flex min-w-0 items-center gap-2">
                <SuiteTokenAvatar symbol={row.baseSymbol} chain="mvc" size="sm" />
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5">
                    <span className="truncate text-[13px] font-bold tracking-[-0.015em] text-[#1f2329] dark:text-[#f4f5f8]">
                      {row.pairLabel}
                    </span>
                    <span className="shrink-0 rounded-[5px] bg-slate-900/[0.06] px-[5px] py-[1px] text-[9.5px] font-semibold text-[#5b6472] dark:bg-white/[0.08] dark:text-[#9aa3b2]">
                      {formatPairKindBadge(row)}
                    </span>
                  </div>
                  <div className="mt-[2px] flex items-center gap-1.5 text-[10.5px] text-[#5b6472] dark:text-[#9aa3b2]">
                    <span>
                      {ct('Vol', '24h量')} {row.volume24hBase} {row.baseSymbol}
                    </span>
                    <span>·</span>
                    <span>
                      {row.askCount}A/{row.bidCount}B
                    </span>
                  </div>
                </div>
              </div>

              <div className="shrink-0 text-right">
                <div className="font-mono text-[12.5px] font-bold text-[#1f2329] dark:text-[#f4f5f8]">
                  {row.lastPrice}{' '}
                  <span className="text-[10px] font-semibold text-[#5b6472] dark:text-[#9aa3b2]">
                    {row.quoteSymbol}
                  </span>
                </div>
                <div className="mt-[2px] flex items-center justify-end gap-1">
                  <span
                    className={`inline-flex items-center rounded-[5px] px-[5px] py-[1px] font-mono text-[10px] font-semibold ${changePillClass(row.changeDir)}`}
                  >
                    {row.change24hPct}
                  </span>
                </div>
              </div>
            </button>
          ))}
        </div>
      )}

      <p className="mt-2 text-[10.5px] text-[#5b6472] dark:text-[#9aa3b2]">
        {ct('Tap a pair or action to draft a message. Send to fetch fresh data.', '点击交易对或按钮只填入草稿，发送后查询最新数据。')}
      </p>
      {/* Footer quick actions */}
      <div className="mt-[10px] flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          className={TK_CHIP_BTN}
          onClick={() =>
            dispatchOrderbookDraft(
              ct('Show my open MVC Orderbook orders and any refundable escrows.', '查看我在 MVC 订单簿的当前挂单和可退回托管资金。'),
            )
          }
        >
          {ct('My Orders', '我的挂单')}
        </button>
        <button
          type="button"
          className={TK_CHIP_BTN}
          onClick={() =>
            dispatchOrderbookDraft(
              ct('Refresh MVC Orderbook DEX listed pairs.', '刷新 MVC 订单簿 DEX 交易对行情。'),
            )
          }
        >
          {ct('Request update', '查询最新行情')}
        </button>
      </div>
    </div>
  );
};

export default OrderbookPairsCard;
