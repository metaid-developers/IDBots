import React from 'react';
import type { NftBlindboxCardRow, NftBlindboxListCardData } from './nftMarketCardSyntax';
import { dispatchSuiteComposerDraft, TK_CARD_SHELL, TK_CHIP_BTN } from './tokenSuiteUi';
import { ct } from '../commerce/commerceTradeI18n';
import { NftMarketBadge, NftMarketThumb } from './nftMarketCardUi';

export interface NftBlindboxListCardProps {
  data: NftBlindboxListCardData;
}

const MAX_ROWS = 12;

const NftBlindboxListCard: React.FC<NftBlindboxListCardProps> = ({ data }) => {
  const boxes = (data.boxes ?? []).slice(0, MAX_ROWS);

  const inspectPrompt = (row: NftBlindboxCardRow): string =>
    ct(`Show the details of the NFT market blind box "${row.title}" (id ${row.id}).`, `查看 NFT 市场盲盒「${row.title}」（编号 ${row.id}）的详情。`);

  return (
    <div data-nft-market-card="blindbox-list" className={TK_CARD_SHELL}>
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2.5">
          <NftMarketThumb name="Blind box" />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[14.5px] font-bold tracking-[-0.02em]">{ct('Blind Boxes', '盲盒')}</span>
              <NftMarketBadge extra={ct('Blind box', '盲盒')} />
            </div>
            <div className="mt-[2px] text-[10.5px] text-[#5b6472] dark:text-[#9aa3b2]">
              {ct('metaid.market/nft · fixed price per draw, NFTs drawn at random', 'metaid.market/nft · 每抽一口价，随机开出 NFT')}
            </div>
          </div>
        </div>
        <span className="shrink-0 rounded-full bg-[#f2f4f7] px-2 py-0.5 font-mono text-[10.5px] font-semibold text-[#5b6472] dark:bg-white/[0.06] dark:text-[#9aa3b2] [font-variant-numeric:tabular-nums]">
          {ct(`${data.totalBoxes} boxes`, `共 ${data.totalBoxes} 个盲盒`)}
        </span>
      </div>

      {boxes.length === 0 ? (
        <div className="mt-[10px] rounded-[11px] bg-[#f2f4f7] px-3 py-4 text-center text-[12px] text-[#5b6472] dark:bg-white/[0.045] dark:text-[#9aa3b2]">
          {ct('No blind boxes are on sale right now.', '当前没有在售的盲盒。')}
        </div>
      ) : (
        <div className="mt-[10px] space-y-[6px] [font-variant-numeric:tabular-nums]">
          {boxes.map((row) => (
            <button
              key={row.id}
              type="button"
              onClick={() => dispatchSuiteComposerDraft(inspectPrompt(row))}
              className="group flex w-full items-center justify-between gap-2 rounded-[11px] border border-slate-900/[0.06] bg-[#f2f4f7] px-[10px] py-[8px] text-left transition hover:border-[#8b5cf6]/40 hover:bg-[#eaeef4] active:scale-[0.99] dark:border-white/[0.07] dark:bg-white/[0.045] dark:hover:border-[#a78bfa]/40 dark:hover:bg-white/[0.075]"
            >
              <div className="flex min-w-0 items-center gap-2">
                <NftMarketThumb imageUrl={row.imageUrl} name={row.title} className="h-[36px] w-[36px] rounded-[10px]" />
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5">
                    <span className="truncate text-[13px] font-bold tracking-[-0.015em] text-[#1f2329] dark:text-[#f4f5f8]">
                      {row.title}
                    </span>
                    <span
                      className={`shrink-0 rounded-[5px] px-[5px] py-[1px] text-[9.5px] font-semibold ${
                        row.open
                          ? 'bg-[#0f9d68]/[0.12] text-[#0f9d68] dark:bg-[#34d399]/[0.14] dark:text-[#34d399]'
                          : 'bg-slate-900/[0.06] text-[#5b6472] dark:bg-white/[0.08] dark:text-[#9aa3b2]'
                      }`}
                    >
                      {row.open ? ct('Open', '在售') : ct('Closed', '已停')}
                    </span>
                  </div>
                  <div className="mt-[2px] flex items-center gap-1.5 text-[10.5px] text-[#5b6472] dark:text-[#9aa3b2]">
                    <span className="truncate">{row.collectionName || row.subtitle || `#${row.id}`}</span>
                    <span>·</span>
                    <span>
                      {ct('left', '剩余')} {row.availableCount}
                    </span>
                    {row.soldCount > 0 && (
                      <>
                        <span>·</span>
                        <span>
                          {ct('sold', '已售')} {row.soldCount}
                        </span>
                      </>
                    )}
                  </div>
                </div>
              </div>

              <div className="shrink-0 text-right">
                <div className="font-mono text-[12.5px] font-bold text-[#1f2329] dark:text-[#f4f5f8]">
                  {row.unitPrice} <span className="text-[10px] font-semibold text-[#5b6472] dark:text-[#9aa3b2]">{row.currencySymbol}</span>
                </div>
                <div className="mt-[2px] text-[10px] text-[#5b6472] dark:text-[#9aa3b2]">{ct('per draw', '/ 每抽')}</div>
              </div>
            </button>
          ))}
        </div>
      )}

      <div className="mt-[10px] flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          className={TK_CHIP_BTN}
          onClick={() => dispatchSuiteComposerDraft(ct('Show featured NFT market blind boxes.', '查看 NFT 市场的精选盲盒。'))}
        >
          {ct('Featured', '精选')}
        </button>
        <button
          type="button"
          className={TK_CHIP_BTN}
          onClick={() => dispatchSuiteComposerDraft(ct('Show my NFT market blind box orders.', '查看我的盲盒抽取记录。'))}
        >
          {ct('My draws', '我的抽取')}
        </button>
        <button
          type="button"
          className={TK_CHIP_BTN}
          onClick={() => dispatchSuiteComposerDraft(ct('Refresh the NFT market blind boxes.', '刷新 NFT 市场的盲盒。'))}
        >
          {ct('Refresh', '刷新')}
        </button>
      </div>
    </div>
  );
};

export default NftBlindboxListCard;
