import React from 'react';
import type { NftMarketCollectionsCardData, NftMarketCollectionCardRow } from './nftMarketCardSyntax';
import { dispatchSuiteComposerDraft, TK_CARD_SHELL, TK_CHIP_BTN } from './tokenSuiteUi';
import { ct } from '../commerce/commerceTradeI18n';
import { NftMarketBadge, NftMarketThumb } from './nftMarketCardUi';

export interface NftMarketCollectionsCardProps {
  data: NftMarketCollectionsCardData;
}

function floorText(row: NftMarketCollectionCardRow): string {
  return row.floors.map((floor) => `${floor.amount} ${floor.symbol}`).join(' · ');
}

function volumeText(row: NftMarketCollectionCardRow): string {
  return row.volume24h.map((volume) => `${volume.amount} ${volume.symbol}`).join(' · ');
}

const NftMarketCollectionsCard: React.FC<NftMarketCollectionsCardProps> = ({ data }) => {
  const collections = data.collections ?? [];

  return (
    <div data-nft-market-card="collections" className={TK_CARD_SHELL}>
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2.5">
          <NftMarketThumb name="NFT" />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[14.5px] font-bold tracking-[-0.02em]">
                {ct('NFT Market', 'NFT 市场')}
              </span>
              <NftMarketBadge />
            </div>
            <div className="mt-[2px] text-[10.5px] text-[#5b6472] dark:text-[#9aa3b2]">
              {ct('metaid.market/nft · floor, listings and 24h volume per collection', 'metaid.market/nft · 各合集地板价、挂单数与 24h 成交')}
            </div>
          </div>
        </div>
        <span className="shrink-0 rounded-full bg-[#f2f4f7] px-2 py-0.5 font-mono text-[10.5px] font-semibold text-[#5b6472] dark:bg-white/[0.06] dark:text-[#9aa3b2] [font-variant-numeric:tabular-nums]">
          {ct(`${data.totalCollections} collections`, `共 ${data.totalCollections} 个合集`)}
        </span>
      </div>

      {collections.length === 0 ? (
        <div className="mt-[10px] rounded-[11px] bg-[#f2f4f7] px-3 py-4 text-center text-[12px] text-[#5b6472] dark:bg-white/[0.045] dark:text-[#9aa3b2]">
          {ct('No NFT collections are listed on the market right now.', '市场当前没有上架的 NFT 合集。')}
        </div>
      ) : (
        <div className="mt-[10px] space-y-[6px] [font-variant-numeric:tabular-nums]">
          {collections.map((row) => (
            <button
              key={row.genesis}
              type="button"
              onClick={() => dispatchSuiteComposerDraft(ct(`Show the NFT market listings of ${row.name}.`, `查看 NFT 市场合集 ${row.name} 的挂单。`))}
              className="group flex w-full items-center justify-between gap-2 rounded-[11px] border border-slate-900/[0.06] bg-[#f2f4f7] px-[10px] py-[8px] text-left transition hover:border-[#8b5cf6]/40 hover:bg-[#eaeef4] active:scale-[0.99] dark:border-white/[0.07] dark:bg-white/[0.045] dark:hover:border-[#a78bfa]/40 dark:hover:bg-white/[0.075]"
            >
              <div className="flex min-w-0 items-center gap-2">
                <NftMarketThumb imageUrl={row.avatarUrl} name={row.name} className="h-[34px] w-[34px] rounded-[9px]" />
                <div className="min-w-0">
                  <div className="truncate text-[13px] font-bold tracking-[-0.015em] text-[#1f2329] dark:text-[#f4f5f8]">
                    {row.name}
                  </div>
                  <div className="mt-[2px] flex items-center gap-1.5 text-[10.5px] text-[#5b6472] dark:text-[#9aa3b2]">
                    <span>
                      {ct('Listed', '挂单')} {row.listedCount}
                      {row.supply > 0 ? ` / ${row.supply}` : ''}
                    </span>
                    {row.sales24h > 0 && (
                      <>
                        <span>·</span>
                        <span>
                          {ct('24h sales', '24h 成交')} {row.sales24h}
                        </span>
                      </>
                    )}
                  </div>
                </div>
              </div>

              <div className="shrink-0 text-right">
                <div className="font-mono text-[12.5px] font-bold text-[#1f2329] dark:text-[#f4f5f8]">
                  {floorText(row) || '—'}
                </div>
                <div className="mt-[2px] font-mono text-[10px] text-[#5b6472] dark:text-[#9aa3b2]">
                  {ct('floor', '地板价')}
                  {volumeText(row) ? ` · ${ct('vol', '量')} ${volumeText(row)}` : ''}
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
          onClick={() => dispatchSuiteComposerDraft(ct('Show my NFTs, listings and deposits on the NFT market.', '查看我在 NFT 市场持有的 NFT、挂单和托管存款。'))}
        >
          {ct('My NFTs', '我的 NFT')}
        </button>
        <button
          type="button"
          className={TK_CHIP_BTN}
          onClick={() => dispatchSuiteComposerDraft(ct('Show recent NFT market activity.', '查看 NFT 市场最新成交动态。'))}
        >
          {ct('Activity', '成交动态')}
        </button>
        <button
          type="button"
          className={TK_CHIP_BTN}
          onClick={() => dispatchSuiteComposerDraft(ct('Refresh the NFT market collections.', '刷新 NFT 市场合集行情。'))}
        >
          {ct('Refresh', '刷新')}
        </button>
      </div>
    </div>
  );
};

export default NftMarketCollectionsCard;
