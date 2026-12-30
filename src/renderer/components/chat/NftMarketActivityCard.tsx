import React from 'react';
import type { NftMarketActivityCardData, NftMarketActivityCardRow } from './nftMarketCardSyntax';
import { dispatchSuiteComposerDraft, TK_CARD_SHELL, TK_CHIP_BTN } from './tokenSuiteUi';
import { ct } from '../commerce/commerceTradeI18n';
import { NftMarketBadge, NftMarketThumb, nftMarketTime } from './nftMarketCardUi';

export interface NftMarketActivityCardProps {
  data: NftMarketActivityCardData;
}

const MAX_ROWS = 14;

const shortAddress = (address: string): string =>
  address.length > 14 ? `${address.slice(0, 6)}…${address.slice(-4)}` : address;

const NftMarketActivityCard: React.FC<NftMarketActivityCardProps> = ({ data }) => {
  const activity = (data.activity ?? []).slice(0, MAX_ROWS);

  const inspectPrompt = (row: NftMarketActivityCardRow): string =>
    ct(`Show NFT market details for ${row.collectionName} #${row.tokenIndex}.`, `查看 NFT 市场 ${row.collectionName} #${row.tokenIndex} 的详情。`);

  return (
    <div data-nft-market-card="activity" className={TK_CARD_SHELL}>
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2.5">
          <NftMarketThumb name="NFT" />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[14.5px] font-bold tracking-[-0.02em]">{ct('NFT Market Activity', 'NFT 市场动态')}</span>
              <NftMarketBadge />
            </div>
            <div className="mt-[2px] text-[10.5px] text-[#5b6472] dark:text-[#9aa3b2]">
              {ct('metaid.market/nft · latest sales and cancelled listings', 'metaid.market/nft · 最新成交与撤单')}
            </div>
          </div>
        </div>
        <span className="shrink-0 rounded-full bg-[#f2f4f7] px-2 py-0.5 font-mono text-[10.5px] font-semibold text-[#5b6472] dark:bg-white/[0.06] dark:text-[#9aa3b2] [font-variant-numeric:tabular-nums]">
          {ct(`${data.total} events`, `共 ${data.total} 条`)}
        </span>
      </div>

      {activity.length === 0 ? (
        <div className="mt-[10px] rounded-[11px] bg-[#f2f4f7] px-3 py-4 text-center text-[12px] text-[#5b6472] dark:bg-white/[0.045] dark:text-[#9aa3b2]">
          {ct('No market activity yet.', '暂无市场动态。')}
        </div>
      ) : (
        <div className="mt-[10px] space-y-[4px] [font-variant-numeric:tabular-nums]">
          {activity.map((row, index) => (
            <button
              key={`${row.collectionGenesis}:${row.tokenIndex}:${row.txid || index}`}
              type="button"
              onClick={() => dispatchSuiteComposerDraft(inspectPrompt(row))}
              className="flex w-full items-center justify-between gap-2 rounded-[10px] px-[6px] py-[5px] text-left transition hover:bg-[#f2f4f7] active:scale-[0.995] dark:hover:bg-white/[0.05]"
            >
              <div className="flex min-w-0 items-center gap-2">
                <NftMarketThumb imageUrl={row.imageUrl} name={row.nftName} className="h-[30px] w-[30px] rounded-[8px]" />
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5">
                    <span
                      className={`shrink-0 rounded-[5px] px-[5px] py-[1px] text-[9.5px] font-bold ${
                        row.kind === 'sale'
                          ? 'bg-[#0f9d68]/[0.12] text-[#0f9d68] dark:bg-[#34d399]/[0.14] dark:text-[#34d399]'
                          : 'bg-slate-900/[0.06] text-[#5b6472] dark:bg-white/[0.08] dark:text-[#9aa3b2]'
                      }`}
                    >
                      {row.kind === 'sale' ? ct('SALE', '成交') : ct('CANCEL', '撤单')}
                    </span>
                    <span className="truncate text-[12px] font-semibold text-[#1f2329] dark:text-[#f4f5f8]">
                      {row.collectionName} #{row.tokenIndex}
                      {row.nftName && row.nftName !== `#${row.tokenIndex}` ? (
                        <span className="font-normal text-[#5b6472] dark:text-[#9aa3b2]"> {row.nftName}</span>
                      ) : null}
                    </span>
                  </div>
                  <div className="mt-[1px] font-mono text-[10px] text-[#8a94a6] dark:text-[#6f7887]">
                    {row.seller ? shortAddress(row.seller) : ''}
                    {row.kind === 'sale' && row.buyer ? ` → ${shortAddress(row.buyer)}` : ''}
                  </div>
                </div>
              </div>
              <div className="shrink-0 text-right">
                {row.kind === 'sale' ? (
                  <div className="font-mono text-[12px] font-bold text-[#1f2329] dark:text-[#f4f5f8]">
                    {row.price} <span className="text-[9.5px] font-semibold text-[#5b6472] dark:text-[#9aa3b2]">{row.currencySymbol}</span>
                  </div>
                ) : null}
                {row.createdAt ? (
                  <div className="text-[9.5px] text-[#8a94a6] dark:text-[#6f7887]">{nftMarketTime(row.createdAt)}</div>
                ) : null}
              </div>
            </button>
          ))}
        </div>
      )}

      <div className="mt-[10px] flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          className={TK_CHIP_BTN}
          onClick={() => dispatchSuiteComposerDraft(ct('Refresh recent NFT market activity.', '刷新 NFT 市场最新动态。'))}
        >
          {ct('Refresh', '刷新')}
        </button>
        <button
          type="button"
          className={TK_CHIP_BTN}
          onClick={() => dispatchSuiteComposerDraft(ct('Show the NFT market collections.', '查看 NFT 市场的合集。'))}
        >
          {ct('Collections', '合集')}
        </button>
      </div>
    </div>
  );
};

export default NftMarketActivityCard;
