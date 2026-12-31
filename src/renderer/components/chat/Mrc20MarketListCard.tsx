import React, { useState } from 'react';
import { type Mrc20MarketListCardData } from './ftCardSyntax';
import {
  ChainStandardBadge,
  dispatchSuiteComposerDraft,
  SuiteTokenAvatar,
  TK_CARD_SHELL,
  TK_INSET_BOX,
} from './tokenSuiteUi';
import { ct } from '../commerce/commerceTradeI18n';

export interface Mrc20MarketListCardProps {
  data: Mrc20MarketListCardData;
}

const PAGE_SIZE = 6;

const CATEGORY_TITLE: Record<Mrc20MarketListCardData['category'], [string, string]> = {
  hot: ['Hot MRC-20 Tokens', '热门 MRC-20 代币'],
  newest: ['Newest MRC-20 Tokens', '最新上架 MRC-20'],
  idcoin: ['ID-Coins Directory', 'ID-Coin 市场榜单'],
  all: ['MRC-20 Market Directory', 'MRC-20 市场列表'],
};

const Mrc20MarketListCard: React.FC<Mrc20MarketListCardProps> = ({ data }) => {
  const [page, setPage] = useState(0);
  const totalPages = Math.max(1, Math.ceil(data.items.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages - 1);
  const slice = data.items.slice(safePage * PAGE_SIZE, safePage * PAGE_SIZE + PAGE_SIZE);
  const [titleEn, titleZh] = CATEGORY_TITLE[data.category] ?? CATEGORY_TITLE.hot;

  const inspectToken = (tick: string, mrc20Id: string) => {
    dispatchSuiteComposerDraft(
      ct(
        `Check $${tick} (${mrc20Id}) market details and open sell orders.`,
        `查看 $${tick}（${mrc20Id}）的行情详情和当前挂单列表。`,
      ),
    );
  };

  const mintIdCoin = (tick: string) => {
    dispatchSuiteComposerDraft(
      ct(
        `Mint ID-Coin $${tick} on metaid.market.`,
        `帮我在 metaid.market 上 mint ID-Coin $${tick}。`,
      ),
    );
  };

  return (
    <div
      data-ft-card="mrc20-market-list"
      data-category={data.category}
      className={TK_CARD_SHELL}
    >
      {/* Header */}
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2.5">
          <SuiteTokenAvatar symbol={data.category === 'idcoin' ? 'ID' : 'M'} chain="btc" />
          <div className="min-w-0">
            <div className="truncate text-[14.5px] font-bold tracking-[-0.02em]">
              {ct(titleEn, titleZh)}
            </div>
            <div className="mt-[2px] truncate text-[11px] text-[#5b6472] dark:text-[#9aa3b2]">
              {data.query
                ? ct(`Search "${data.query}" · ${data.total} found`, `搜索 "${data.query}" · 共 ${data.total} 个`)
                : ct(`metaid.market · ${data.total} token(s)`, `metaid.market · 共 ${data.total} 个代币`)}
            </div>
          </div>
        </div>
        <ChainStandardBadge
          chain="btc"
          standard={data.category === 'idcoin' ? 'idcoin' : 'mrc20'}
          compact
        />
      </div>

      {/* Rows */}
      {slice.length === 0 ? (
        <div className={`mt-[10px] text-center text-[12px] text-[#5b6472] dark:text-[#9aa3b2] ${TK_INSET_BOX}`}>
          {ct('No matching tokens found.', '未找到匹配的代币。')}
        </div>
      ) : (
        <div className="mt-[10px] flex flex-col gap-[6px] [font-variant-numeric:tabular-nums]">
          {slice.map((item) => {
            const isUp = item.change24h?.startsWith('+');
            const isDown = item.change24h?.startsWith('-');
            return (
              <div
                key={`${item.mrc20Id}-${item.tick}`}
                className="flex items-center justify-between gap-2 rounded-[11px] bg-[#f2f4f7] px-[10px] py-[8px] dark:bg-white/[0.045]"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="truncate text-[13px] font-bold">${item.tick}</span>
                    {item.kind === 'idcoin' && (
                      <span className="rounded-[5px] bg-[#f7931a]/[0.15] px-1.5 py-[1px] text-[9.5px] font-bold text-[#c26200] dark:text-[#fb923c]">
                        ID-Coin
                      </span>
                    )}
                    {item.mintable && (
                      <span className="rounded-[5px] bg-[#0f9d68]/[0.13] px-1.5 py-[1px] text-[9.5px] font-bold text-[#0f9d68] dark:text-[#34d399]">
                        {ct('Mintable', '可铸造')}
                      </span>
                    )}
                  </div>
                  <div className="mt-[2px] flex flex-wrap items-center gap-2 text-[10.5px] text-[#5b6472] dark:text-[#9aa3b2]">
                    {item.priceSats ? (
                      <span className="font-mono font-semibold text-[#1f2329] dark:text-[#f4f5f8]">
                        {item.priceSats}
                      </span>
                    ) : item.floorSats ? (
                      <span className="font-mono">
                        {ct('Floor', '地板')} {item.floorSats}
                      </span>
                    ) : (
                      <span>{ct('No price yet', '暂无报价')}</span>
                    )}
                    {item.change24h && (
                      <span
                        className={`font-mono font-semibold ${
                          isUp
                            ? 'text-[#0f9d68] dark:text-[#34d399]'
                            : isDown
                              ? 'text-[#dc3545] dark:text-[#fb7185]'
                              : 'text-[#5b6472] dark:text-[#9aa3b2]'
                        }`}
                      >
                        {item.change24h}
                      </span>
                    )}
                    {item.holders !== undefined && (
                      <span>
                        {item.holders.toLocaleString('en-US')} {ct('holders', '持仓')}
                      </span>
                    )}
                  </div>
                </div>

                <div className="flex shrink-0 items-center gap-1.5">
                  {item.kind === 'idcoin' && item.mintable && (
                    <button
                      type="button"
                      onClick={() => mintIdCoin(item.tick)}
                      className="rounded-[7px] bg-[#ffdc51] px-2 py-1 text-[10.5px] font-bold text-[#24210c] transition hover:bg-[#ffe474] active:scale-[0.97]"
                    >
                      {ct('Mint', '铸造')}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => inspectToken(item.tick, item.mrc20Id)}
                    className="rounded-[7px] border border-slate-900/[0.1] bg-white px-2 py-1 text-[10.5px] font-semibold text-[#1f2329] transition hover:border-[#b48a00]/45 dark:border-white/[0.12] dark:bg-[#232529] dark:text-[#f4f5f8]"
                  >
                    {ct('Orders', '挂单')}
                  </button>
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

export default Mrc20MarketListCard;
