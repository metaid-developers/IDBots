import React, { useState } from 'react';
import type { NftMarketCollectionItemsCardData, NftMarketCollectionItemCardRow } from './nftMarketCardSyntax';
import { CopyShortHashButton, dispatchSuiteComposerDraft, TK_BTN_PRIMARY, TK_CARD_SHELL, TK_CHIP_BTN } from './tokenSuiteUi';
import { ct } from '../commerce/commerceTradeI18n';
import { NftMarketBadge, NftMarketThumb } from './nftMarketCardUi';

export interface NftMarketCollectionItemsCardProps {
  data: NftMarketCollectionItemsCardData;
}

const NftMarketCollectionItemsCard: React.FC<NftMarketCollectionItemsCardProps> = ({ data }) => {
  const [page, setPage] = useState<NftMarketCollectionItemsCardData>(data);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const collection = page.collection;
  const items = page.items ?? [];
  const listedCount = items.filter((item) => item.listed).length;

  const loadRange = async (nextStart: number) => {
    const api = window.electron?.nftMarket?.getCollectionItems;
    if (!api) {
      dispatchSuiteComposerDraft(
        ct(
          `Browse ${collection.name} NFTs starting from index ${nextStart} (count ${page.count}).`,
          `浏览合集 ${collection.name} 从编号 #${nextStart} 开始的 ${page.count} 个 NFT/头像。`,
        ),
      );
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const res = await api({
        collection: collection.genesis,
        startIndex: Math.max(0, nextStart),
        count: page.count || 12,
      });
      if (res.ok && res.data) {
        setPage(res.data);
      } else {
        setError(res.error || ct('Failed to load collection items.', '加载合集列表失败。'));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  const inspectPrompt = (row: NftMarketCollectionItemCardRow): string =>
    ct(`Show NFT market details for ${collection.name} #${row.tokenIndex}.`, `查看 NFT 市场 ${collection.name} #${row.tokenIndex} 的详情。`);

  const buyPrompt = (row: NftMarketCollectionItemCardRow): string =>
    ct(
      `Buy ${collection.name} #${row.tokenIndex} on the NFT market at the listed price.`,
      `按挂单价在 NFT 市场购买 ${collection.name} #${row.tokenIndex}。`,
    );

  const canPrev = page.startIndex > 0;
  const canNext = page.nextStartIndex != null;

  return (
    <div data-nft-market-card="collection-items" className={TK_CARD_SHELL}>
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2.5">
          <NftMarketThumb imageUrl={collection.avatarUrl} name={collection.name} />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="truncate text-[14.5px] font-bold tracking-[-0.02em]">{collection.name}</span>
              <NftMarketBadge extra={ct('Gallery', '全集浏览')} />
            </div>
            <div className="mt-[2px] text-[10.5px] text-[#5b6472] dark:text-[#9aa3b2] [font-variant-numeric:tabular-nums]">
              {ct(
                `#${page.startIndex}–#${page.startIndex + Math.max(page.count - 1, 0)} · ${listedCount} listed here`,
                `编号 #${page.startIndex}–#${page.startIndex + Math.max(page.count - 1, 0)} · 当前页 ${listedCount} 件在售`,
              )}
            </div>
          </div>
        </div>
        <span className="shrink-0 rounded-full bg-[#f2f4f7] px-2 py-0.5 font-mono text-[10.5px] font-semibold text-[#5b6472] dark:bg-white/[0.06] dark:text-[#9aa3b2] [font-variant-numeric:tabular-nums]">
          {page.totalSupply > 0
            ? ct(`${items.length} / ${page.totalSupply}`, `${items.length} / 共 ${page.totalSupply}`)
            : ct(`${items.length} items`, `${items.length} 件`)}
        </span>
      </div>

      {error && (
        <div className="mt-[8px] rounded-[9px] bg-rose-500/10 px-2.5 py-1.5 text-[11px] text-rose-600 dark:text-rose-400">
          {error}
        </div>
      )}

      {items.length === 0 ? (
        <div className="mt-[10px] rounded-[11px] bg-[#f2f4f7] px-3 py-4 text-center text-[12px] text-[#5b6472] dark:bg-white/[0.045] dark:text-[#9aa3b2]">
          {ct('No NFTs found in this index range.', '当前编号区间内没有找到 NFT。')}
        </div>
      ) : (
        <div className="mt-[10px] grid grid-cols-2 gap-[8px] sm:grid-cols-3 [font-variant-numeric:tabular-nums]">
          {items.map((item) => (
            <div
              key={item.tokenIndex}
              data-nft-gallery-item={item.tokenIndex}
              className="flex min-w-0 flex-col overflow-hidden rounded-[11px] border border-slate-900/[0.06] bg-[#f2f4f7] p-[6px] dark:border-white/[0.07] dark:bg-white/[0.045]"
            >
              <div className="relative">
                <NftMarketThumb
                  imageUrl={item.imageUrl}
                  name={item.name}
                  zoomable
                  className="aspect-square w-full rounded-[9px] text-[20px]"
                />
                <span className="pointer-events-none absolute left-1.5 top-1.5 rounded-[5px] bg-slate-900/75 px-1.5 py-[1px] font-mono text-[9.5px] font-bold text-white backdrop-blur-sm">
                  #{item.tokenIndex}
                </span>
                {item.listing ? (
                  <span className="pointer-events-none absolute bottom-1.5 right-1.5 rounded-[5px] bg-[#0f9d68]/90 px-1.5 py-[1px] font-mono text-[9.5px] font-bold text-white backdrop-blur-sm">
                    {item.listing.price} {item.listing.currencySymbol}
                  </span>
                ) : (
                  <span className="pointer-events-none absolute bottom-1.5 right-1.5 rounded-[5px] bg-slate-900/65 px-1.5 py-[1px] text-[9px] font-semibold text-slate-200 backdrop-blur-sm">
                    {ct('Unlisted', '未挂单')}
                  </span>
                )}
              </div>

              <div className="mt-[6px] truncate text-[11.5px] font-bold text-[#1f2329] dark:text-[#f4f5f8]">
                {item.name}
              </div>

              {item.listing ? (
                <div className="mt-[1px] truncate font-mono text-[9.5px] text-[#5b6472] dark:text-[#9aa3b2]">
                  {ct('Total', '合计')} {item.listing.total} {item.listing.currencySymbol}
                </div>
              ) : (
                <div className="mt-[1px] flex items-center gap-1 truncate text-[9.5px] text-[#5b6472] dark:text-[#9aa3b2]">
                  {item.owner?.address ? (
                    <CopyShortHashButton value={item.owner.address} />
                  ) : (
                    <span>{ct('Owner unknown', '持有人未知')}</span>
                  )}
                </div>
              )}

              <div className="mt-[6px] flex items-center gap-1">
                {item.listing ? (
                  <button
                    type="button"
                    onClick={() => dispatchSuiteComposerDraft(buyPrompt(item))}
                    className={`${TK_BTN_PRIMARY} flex-1 !py-[4px] !text-[10.5px]`}
                  >
                    {ct('Buy', '购买')}
                  </button>
                ) : null}
                <button
                  type="button"
                  onClick={() => dispatchSuiteComposerDraft(inspectPrompt(item))}
                  className={`${TK_CHIP_BTN} ${item.listing ? '' : 'flex-1 justify-center'} !py-[4px] !text-[10.5px]`}
                >
                  {ct('Inspect', '详情')}
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      <div className="mt-[10px] flex flex-wrap items-center justify-between gap-1.5">
        <div className="flex flex-wrap items-center gap-1.5">
          {canPrev && (
            <button
              type="button"
              disabled={loading}
              className={TK_CHIP_BTN}
              onClick={() => void loadRange(Math.max(0, page.startIndex - (page.count || 12)))}
            >
              {loading ? ct('Loading…', '加载中…') : ct('← Prev', '← 上一页')}
            </button>
          )}
          {canNext && (
            <button
              type="button"
              disabled={loading}
              className={TK_CHIP_BTN}
              onClick={() => void loadRange(page.nextStartIndex!)}
            >
              {loading ? ct('Loading…', '加载中…') : ct('Next →', '下一页 →')}
            </button>
          )}
        </div>
        <button
          type="button"
          className={TK_CHIP_BTN}
          onClick={() => dispatchSuiteComposerDraft(ct(`Show the live listings of ${collection.name}.`, `只看合集 ${collection.name} 当前在售的挂单。`))}
        >
          {ct('Live listings', '只看在售')}
        </button>
      </div>
    </div>
  );
};

export default NftMarketCollectionItemsCard;
