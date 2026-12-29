import React from 'react';
import type { NftMarketListingsCardData, NftMarketListingCardRow } from './nftMarketCardSyntax';
import { CopyShortHashButton, dispatchSuiteComposerDraft, TK_CARD_SHELL, TK_CHIP_BTN } from './tokenSuiteUi';
import { ct } from '../commerce/commerceTradeI18n';
import { NftMarketBadge, NftMarketThumb, nftMarketSortLabel } from './nftMarketCardUi';

export interface NftMarketListingsCardProps {
  data: NftMarketListingsCardData;
}

const MAX_ROWS = 12;

const NftMarketListingsCard: React.FC<NftMarketListingsCardProps> = ({ data }) => {
  const listings = (data.listings ?? []).slice(0, MAX_ROWS);
  const collection = data.collection;
  const sortLabel = nftMarketSortLabel(data.sort);

  const filterParts = [
    sortLabel,
    data.currencyFilter ? `${ct('in', '币种')} ${data.currencyFilter}` : '',
    data.query ? `"${data.query}"` : '',
  ].filter(Boolean);

  const inspectPrompt = (row: NftMarketListingCardRow): string =>
    ct(`Show NFT market details for ${collection.name} #${row.tokenIndex}.`, `查看 NFT 市场 ${collection.name} #${row.tokenIndex} 的详情。`);

  return (
    <div data-nft-market-card="listings" className={TK_CARD_SHELL}>
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2.5">
          <NftMarketThumb imageUrl={collection.avatarUrl} name={collection.name} />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="truncate text-[14.5px] font-bold tracking-[-0.02em]">{collection.name}</span>
              <NftMarketBadge extra="NFT" />
            </div>
            <div className="mt-[2px] text-[10.5px] text-[#5b6472] dark:text-[#9aa3b2]">
              {ct('Listings', '挂单')}
              {filterParts.length > 0 ? ` · ${filterParts.join(' · ')}` : ''}
            </div>
          </div>
        </div>
        <span className="shrink-0 rounded-full bg-[#f2f4f7] px-2 py-0.5 font-mono text-[10.5px] font-semibold text-[#5b6472] dark:bg-white/[0.06] dark:text-[#9aa3b2] [font-variant-numeric:tabular-nums]">
          {ct(`${data.total} listed`, `共 ${data.total} 条挂单`)}
        </span>
      </div>

      {listings.length === 0 ? (
        <div className="mt-[10px] rounded-[11px] bg-[#f2f4f7] px-3 py-4 text-center text-[12px] text-[#5b6472] dark:bg-white/[0.045] dark:text-[#9aa3b2]">
          {ct('No live listing matches.', '没有符合条件的挂单。')}
        </div>
      ) : (
        <div className="mt-[10px] space-y-[6px] [font-variant-numeric:tabular-nums]">
          {listings.map((row) => (
            <button
              key={row.outpoint}
              type="button"
              onClick={() => dispatchSuiteComposerDraft(inspectPrompt(row))}
              className="group flex w-full items-center justify-between gap-2 rounded-[11px] border border-slate-900/[0.06] bg-[#f2f4f7] px-[10px] py-[8px] text-left transition hover:border-[#8b5cf6]/40 hover:bg-[#eaeef4] active:scale-[0.99] dark:border-white/[0.07] dark:bg-white/[0.045] dark:hover:border-[#a78bfa]/40 dark:hover:bg-white/[0.075]"
            >
              <div className="flex min-w-0 items-center gap-2">
                <NftMarketThumb imageUrl={row.imageUrl} name={row.name} className="h-[36px] w-[36px] rounded-[10px]" />
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5">
                    <span className="truncate text-[13px] font-bold tracking-[-0.015em] text-[#1f2329] dark:text-[#f4f5f8]">
                      #{row.tokenIndex}
                      {row.name && row.name !== `#${row.tokenIndex}` ? (
                        <span className="font-semibold text-[#5b6472] dark:text-[#9aa3b2]"> {row.name}</span>
                      ) : null}
                    </span>
                    {row.kind === 'ft' && (
                      <span className="shrink-0 rounded-[5px] bg-[#8b5cf6]/[0.12] px-[5px] py-[1px] text-[9.5px] font-semibold text-[#6d28d9] dark:bg-[#a78bfa]/[0.16] dark:text-[#a78bfa]">
                        {ct('FT price', 'FT 计价')}
                      </span>
                    )}
                  </div>
                  <div className="mt-[2px] flex items-center gap-1 text-[10.5px] text-[#5b6472] dark:text-[#9aa3b2]">
                    <span>{ct('seller', '卖家')}</span>
                    <CopyShortHashButton value={row.seller} />
                  </div>
                </div>
              </div>

              <div className="shrink-0 text-right">
                <div className="font-mono text-[13px] font-bold text-[#1f2329] dark:text-[#f4f5f8]">
                  {row.price} <span className="text-[10px] font-semibold text-[#5b6472] dark:text-[#9aa3b2]">{row.currencySymbol}</span>
                </div>
                <div className="mt-[2px] font-mono text-[10px] text-[#5b6472] dark:text-[#9aa3b2]">
                  +{row.buyerFee} {ct('fee', '费')} · {ct('total', '合计')} {row.total}
                </div>
              </div>
            </button>
          ))}
        </div>
      )}

      <div className="mt-[10px] flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          className={TK_CHIP_BTN}
          onClick={() => dispatchSuiteComposerDraft(ct(`Show the cheapest listings of ${collection.name}.`, `按价格从低到高查看 ${collection.name} 的挂单。`))}
        >
          {ct('Cheapest first', '价格最低')}
        </button>
        {data.nextCursor ? (
          <button
            type="button"
            className={TK_CHIP_BTN}
            onClick={() => dispatchSuiteComposerDraft(ct(`Show the next page of ${collection.name} listings.`, `查看 ${collection.name} 挂单的下一页。`))}
          >
            {ct('More listings', '更多挂单')}
          </button>
        ) : null}
        <button
          type="button"
          className={TK_CHIP_BTN}
          onClick={() => dispatchSuiteComposerDraft(ct(`Show recent sales in ${collection.name}.`, `查看 ${collection.name} 的最新成交。`))}
        >
          {ct('Activity', '成交动态')}
        </button>
      </div>
    </div>
  );
};

export default NftMarketListingsCard;
