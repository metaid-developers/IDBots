import React, { useState } from 'react';
import type {
  NftMarketCollectionItemsCardData,
  NftMarketListingsCardData,
  NftMarketListingCardRow,
} from './nftMarketCardSyntax';
import { CopyShortHashButton, dispatchSuiteComposerDraft, TK_CARD_SHELL, TK_CHIP_BTN } from './tokenSuiteUi';
import { ct } from '../commerce/commerceTradeI18n';
import { NftMarketBadge, NftMarketThumb, nftMarketSortLabel } from './nftMarketCardUi';
import NftMarketCollectionItemsCard from './NftMarketCollectionItemsCard';

export interface NftMarketListingsCardProps {
  data: NftMarketListingsCardData;
}

const PAGE_SIZE = 12;

const NftMarketListingsCard: React.FC<NftMarketListingsCardProps> = ({ data }) => {
  const [allListings, setAllListings] = useState<NftMarketListingCardRow[]>(data.listings ?? []);
  const [total, setTotal] = useState<number>(data.total);
  const [nextCursor, setNextCursor] = useState<string | undefined>(data.nextCursor);
  const [pageIndex, setPageIndex] = useState<number>(0);
  const [loadingMore, setLoadingMore] = useState<boolean>(false);
  const [galleryData, setGalleryData] = useState<NftMarketCollectionItemsCardData | null>(null);
  const [loadingGallery, setLoadingGallery] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);

  const collection = data.collection;
  const sortLabel = nftMarketSortLabel(data.sort);

  const filterParts = [
    sortLabel,
    data.currencyFilter ? `${ct('in', '币种')} ${data.currencyFilter}` : '',
    data.query ? `"${data.query}"` : '',
  ].filter(Boolean);

  const inspectPrompt = (row: NftMarketListingCardRow): string =>
    ct(`Show NFT market details for ${collection.name} #${row.tokenIndex}.`, `查看 NFT 市场 ${collection.name} #${row.tokenIndex} 的详情。`);

  const totalPages = Math.max(1, Math.ceil(allListings.length / PAGE_SIZE));
  const safePage = Math.min(pageIndex, totalPages - 1);
  const visibleListings = allListings.slice(safePage * PAGE_SIZE, (safePage + 1) * PAGE_SIZE);

  const handleLoadMore = async () => {
    const api = window.electron?.nftMarket?.getListings;
    if (!api || !nextCursor) {
      dispatchSuiteComposerDraft(ct(`Show the next page of ${collection.name} listings.`, `查看 ${collection.name} 挂单的下一页。`));
      return;
    }
    setLoadingMore(true);
    setError(null);
    try {
      const res = await api({
        collection: collection.genesis,
        currency: data.currencyFilter,
        sort: data.sort as 'newest' | 'price_asc' | 'price_desc' | 'token_asc' | 'token_desc' | undefined,
        q: data.query,
        cursor: nextCursor,
        size: 20,
      });
      if (res.ok && res.data) {
        const seen = new Set(allListings.map((r) => r.outpoint));
        const appended = res.data.listings.filter((r) => !seen.has(r.outpoint));
        const merged = [...allListings, ...appended];
        setAllListings(merged);
        setTotal(Math.max(total, res.data.total));
        setNextCursor(res.data.nextCursor);
        if (appended.length > 0) {
          setPageIndex(Math.floor(allListings.length / PAGE_SIZE));
        }
      } else {
        setError(res.error || ct('Failed to load more listings.', '加载更多挂单失败。'));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingMore(false);
    }
  };

  const handleBrowseAll = async () => {
    if (galleryData) {
      setGalleryData(null);
      return;
    }
    const api = window.electron?.nftMarket?.getCollectionItems;
    if (!api) {
      dispatchSuiteComposerDraft(
        ct(`Browse all avatars/NFTs in ${collection.name}.`, `浏览合集 ${collection.name} 的全部头像/NFT。`),
      );
      return;
    }
    setLoadingGallery(true);
    setError(null);
    try {
      const res = await api({ collection: collection.genesis, startIndex: 0, count: 12 });
      if (res.ok && res.data) {
        setGalleryData(res.data);
      } else {
        setError(res.error || ct('Failed to load collection gallery.', '加载合集全部头像失败。'));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingGallery(false);
    }
  };

  if (galleryData) {
    return (
      <div className="space-y-1.5">
        <div className="flex justify-end">
          <button type="button" className={TK_CHIP_BTN} onClick={() => setGalleryData(null)}>
            {ct('← Back to live listings', '← 返回在售挂单')}
          </button>
        </div>
        <NftMarketCollectionItemsCard data={galleryData} />
      </div>
    );
  }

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
          {ct(`${total} listed`, `共 ${total} 条挂单`)}
        </span>
      </div>

      {error && (
        <div className="mt-[8px] rounded-[9px] bg-rose-500/10 px-2.5 py-1.5 text-[11px] text-rose-600 dark:text-rose-400">
          {error}
        </div>
      )}

      {visibleListings.length === 0 ? (
        <div className="mt-[10px] rounded-[11px] bg-[#f2f4f7] px-3 py-4 text-center text-[12px] text-[#5b6472] dark:bg-white/[0.045] dark:text-[#9aa3b2]">
          {ct('No live listing matches.', '没有符合条件的挂单。')}
        </div>
      ) : (
        <div className="mt-[10px] space-y-[6px] [font-variant-numeric:tabular-nums]">
          {visibleListings.map((row) => (
            <div
              key={row.outpoint}
              role="button"
              tabIndex={0}
              onClick={(e) => {
                const interactive = (e.target as HTMLElement | null)?.closest('button, a, input, [role="button"]');
                if (interactive && interactive !== e.currentTarget) return;
                dispatchSuiteComposerDraft(inspectPrompt(row));
              }}
              onKeyDown={(e) => {
                if (e.target !== e.currentTarget) return;
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  dispatchSuiteComposerDraft(inspectPrompt(row));
                }
              }}
              className="group flex w-full cursor-pointer items-center justify-between gap-2 rounded-[11px] border border-slate-900/[0.06] bg-[#f2f4f7] px-[10px] py-[8px] text-left transition hover:border-[#8b5cf6]/40 hover:bg-[#eaeef4] active:scale-[0.99] dark:border-white/[0.07] dark:bg-white/[0.045] dark:hover:border-[#a78bfa]/40 dark:hover:bg-white/[0.075]"
            >
              <div className="flex min-w-0 items-center gap-2">
                <NftMarketThumb imageUrl={row.imageUrl} name={row.name} zoomable className="h-[36px] w-[36px] rounded-[10px]" />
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
            </div>
          ))}
        </div>
      )}

      {totalPages > 1 && (
        <div className="mt-[8px] flex items-center justify-between text-[10.5px] text-[#5b6472] dark:text-[#9aa3b2]">
          <button
            type="button"
            disabled={safePage <= 0}
            className={`${TK_CHIP_BTN} disabled:opacity-40`}
            onClick={() => setPageIndex((p) => Math.max(0, p - 1))}
          >
            {ct('← Prev', '← 上一页')}
          </button>
          <span className="font-mono [font-variant-numeric:tabular-nums]">
            {safePage + 1} / {totalPages}
          </span>
          <button
            type="button"
            disabled={safePage >= totalPages - 1}
            className={`${TK_CHIP_BTN} disabled:opacity-40`}
            onClick={() => setPageIndex((p) => Math.min(totalPages - 1, p + 1))}
          >
            {ct('Next →', '下一页 →')}
          </button>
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
        <button
          type="button"
          disabled={loadingGallery}
          className={TK_CHIP_BTN}
          onClick={() => void handleBrowseAll()}
        >
          {loadingGallery ? ct('Loading…', '加载中…') : ct('All items', '浏览全部头像')}
        </button>
        {nextCursor ? (
          <button
            type="button"
            disabled={loadingMore}
            className={TK_CHIP_BTN}
            onClick={() => void handleLoadMore()}
          >
            {loadingMore ? ct('Loading…', '加载中…') : ct('More listings', '更多挂单')}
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
