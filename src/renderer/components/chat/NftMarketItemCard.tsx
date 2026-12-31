import React from 'react';
import type { NftMarketItemCardData } from './nftMarketCardSyntax';
import { CopyShortHashButton, dispatchSuiteComposerDraft, TK_BTN_PRIMARY, TK_CARD_SHELL, TK_CHIP_BTN, TK_INSET_BOX } from './tokenSuiteUi';
import { ct } from '../commerce/commerceTradeI18n';
import { NftMarketBadge, NftMarketThumb, nftMarketTime } from './nftMarketCardUi';

export interface NftMarketItemCardProps {
  data: NftMarketItemCardData;
}

const MAX_TRADES = 8;

const NftMarketItemCard: React.FC<NftMarketItemCardProps> = ({ data }) => {
  const { listing } = data;
  const trades = (data.trades ?? []).slice(0, MAX_TRADES);
  const symbol = listing?.currencySymbol || trades.find((trade) => trade.kind === 'sale')?.currencySymbol || '';

  const buyPrompt = ct(
    `Buy ${data.collection.name} #${data.tokenIndex} on the NFT market at the listed price.`,
    `按挂单价在 NFT 市场购买 ${data.collection.name} #${data.tokenIndex}。`,
  );

  return (
    <div data-nft-market-card="item" data-nft-market-listed={listing ? 'true' : 'false'} className={TK_CARD_SHELL}>
      {/* Media + identity */}
      <div className="flex items-start gap-2.5">
        <NftMarketThumb imageUrl={data.imageUrl} name={data.name} zoomable className="h-[76px] w-[76px] rounded-[14px] text-[24px]" />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="truncate text-[14.5px] font-bold tracking-[-0.02em]">
              {data.name === `#${data.tokenIndex}` ? data.name : `#${data.tokenIndex} ${data.name}`}
            </span>
          </div>
          <div className="mt-[2px] flex flex-wrap items-center gap-1.5">
            <span className="truncate text-[11.5px] text-[#5b6472] dark:text-[#9aa3b2]">{data.collection.name}</span>
            <NftMarketBadge extra="NFT" />
          </div>
          {data.description && (
            <div className="mt-[4px] line-clamp-2 text-[11px] leading-[1.4] text-[#5b6472] dark:text-[#9aa3b2]">{data.description}</div>
          )}
          <div className="mt-[5px] flex items-center gap-1 text-[10.5px] text-[#5b6472] dark:text-[#9aa3b2]">
            <span>{ct('Owner', '持有人')}</span>
            {data.owner ? <CopyShortHashButton value={data.owner.address} /> : <span>{ct('unknown', '未知')}</span>}
          </div>
        </div>
      </div>

      {/* Live listing */}
      {listing ? (
        <>
          <div className={`mt-[10px] grid grid-cols-3 gap-[6px] [font-variant-numeric:tabular-nums] ${TK_INSET_BOX}`}>
            <div>
              <div className="text-[10px] font-semibold text-[#8a94a6] dark:text-[#6f7887]">{ct('Ask', '要价')}</div>
              <div className="mt-[2px] truncate font-mono text-[12.5px] font-bold text-[#1f2329] dark:text-[#f4f5f8]">
                {listing.price}
              </div>
              <div className="text-[9.5px] text-[#5b6472] dark:text-[#9aa3b2]">{listing.currencySymbol}</div>
            </div>
            <div>
              <div className="text-[10px] font-semibold text-[#8a94a6] dark:text-[#6f7887]">{ct('Platform fee', '平台费')}</div>
              <div className="mt-[2px] truncate font-mono text-[12.5px] font-bold text-[#1f2329] dark:text-[#f4f5f8]">
                {listing.buyerFee}
              </div>
              <div className="text-[9.5px] text-[#5b6472] dark:text-[#9aa3b2]">{listing.currencySymbol}</div>
            </div>
            <div>
              <div className="text-[10px] font-semibold text-[#8a94a6] dark:text-[#6f7887]">{ct('You pay', '合计')}</div>
              <div className="mt-[2px] truncate font-mono text-[12.5px] font-bold text-[#0f9d68] dark:text-[#34d399]">
                {listing.total}
              </div>
              <div className="text-[9.5px] text-[#5b6472] dark:text-[#9aa3b2]">{listing.currencySymbol}</div>
            </div>
          </div>
          <div className="mt-[6px] flex items-center justify-between gap-2 text-[10.5px] text-[#5b6472] dark:text-[#9aa3b2]">
            <span className="inline-flex items-center gap-1">
              {ct('Seller', '卖家')} <CopyShortHashButton value={listing.seller} />
            </span>
            {listing.listedAt ? <span>{nftMarketTime(listing.listedAt)}</span> : null}
          </div>
          <div className="mt-[8px] flex gap-[6px]">
            <button type="button" className={TK_BTN_PRIMARY} onClick={() => dispatchSuiteComposerDraft(buyPrompt)}>
              {ct(`Buy for ${listing.total} ${listing.currencySymbol}`, `以 ${listing.total} ${listing.currencySymbol} 购买`)}
            </button>
          </div>
          <div className="mt-[5px] text-[10px] leading-[1.4] text-[#8a94a6] dark:text-[#6f7887]">
            {ct('Ask + platform fee; miner fees extra. You confirm before anything is signed.', '要价 + 平台费，矿工费另计；签名前会先请你确认。')}
          </div>
        </>
      ) : (
        <div className="mt-[10px] rounded-[11px] bg-[#f2f4f7] px-3 py-2.5 text-center text-[12px] text-[#5b6472] dark:bg-white/[0.045] dark:text-[#9aa3b2]">
          {ct('Not listed for sale right now.', '当前没有挂单出售。')}
        </div>
      )}

      {/* History */}
      {trades.length > 0 && (
        <div className="mt-[10px]">
          <div className="text-[10.5px] font-semibold text-[#8a94a6] dark:text-[#6f7887]">
            {ct(`History (${data.trades.length})`, `历史记录 (${data.trades.length})`)}
          </div>
          <div className="mt-[4px] space-y-[4px] [font-variant-numeric:tabular-nums]">
            {trades.map((trade, index) => (
              <div
                key={`${trade.txid || 't'}-${index}`}
                className="flex items-center justify-between gap-2 rounded-[9px] px-[8px] py-[5px] text-[11px]"
              >
                <span className="min-w-0 truncate text-[#5b6472] dark:text-[#9aa3b2]">
                  <span className={trade.kind === 'sale' ? 'font-semibold text-[#0f9d68] dark:text-[#34d399]' : 'font-semibold text-[#5b6472] dark:text-[#9aa3b2]'}>
                    {trade.kind === 'sale' ? ct('Sale', '成交') : ct('Listing cancelled', '撤单')}
                  </span>
                  {trade.kind === 'sale' && trade.seller ? (
                    <>
                      {' · '}
                      <CopyShortHashButton value={trade.seller} />
                      {trade.buyer ? ` → ${trade.buyer.slice(0, 6)}…${trade.buyer.slice(-4)}` : ''}
                    </>
                  ) : null}
                </span>
                <span className="shrink-0 font-mono text-[#1f2329] dark:text-[#f4f5f8]">
                  {trade.kind === 'sale' ? `${trade.price} ${trade.currencySymbol || symbol}` : ''}
                  {trade.createdAt ? (
                    <span className="ml-1.5 font-sans text-[10px] text-[#8a94a6] dark:text-[#6f7887]">{nftMarketTime(trade.createdAt)}</span>
                  ) : null}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Quick actions */}
      <div className="mt-[10px] flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          className={TK_CHIP_BTN}
          onClick={() =>
            dispatchSuiteComposerDraft(
              ct(`Show all live listings of ${data.collection.name}.`, `查看 ${data.collection.name} 的全部挂单。`),
            )
          }
        >
          {ct('Collection listings', '合集挂单')}
        </button>
        <button
          type="button"
          className={TK_CHIP_BTN}
          onClick={() =>
            dispatchSuiteComposerDraft(
              ct(`Browse all avatars/NFTs in ${data.collection.name}.`, `浏览合集 ${data.collection.name} 的全部头像/NFT。`),
            )
          }
        >
          {ct('All items', '合集全集')}
        </button>
        <button
          type="button"
          className={TK_CHIP_BTN}
          onClick={() =>
            dispatchSuiteComposerDraft(
              ct(`Show recent sales in ${data.collection.name}.`, `查看 ${data.collection.name} 的最新成交。`),
            )
          }
        >
          {ct('Sales', '成交记录')}
        </button>
      </div>
    </div>
  );
};

export default NftMarketItemCard;
