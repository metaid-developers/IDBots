import React from 'react';
import type { NftMarketWalletCardData, NftMarketWalletDepositCardRow, NftMarketWalletListingCardRow } from './nftMarketCardSyntax';
import { CopyShortHashButton, dispatchSuiteComposerDraft, TK_BTN_SECONDARY, TK_CARD_SHELL, TK_CHIP_BTN } from './tokenSuiteUi';
import { ct } from '../commerce/commerceTradeI18n';
import { NftMarketBadge, NftMarketThumb } from './nftMarketCardUi';

export interface NftMarketWalletCardProps {
  data: NftMarketWalletCardData;
}

const MAX_ROWS = 12;
const MAX_DEPOSITS = 6;

function sectionTitle(en: string, zh: string, count: number): React.ReactElement {
  return (
    <div className="flex items-center justify-between gap-2">
      <span className="text-[10.5px] font-semibold text-[#8a94a6] dark:text-[#6f7887]">{ct(en, zh)}</span>
      <span className="font-mono text-[10.5px] font-semibold text-[#5b6472] dark:text-[#9aa3b2] [font-variant-numeric:tabular-nums]">{count}</span>
    </div>
  );
}

const NftMarketWalletCard: React.FC<NftMarketWalletCardProps> = ({ data }) => {
  const owned = (data.owned ?? []).slice(0, MAX_ROWS);
  const listings = (data.listings ?? []).slice(0, MAX_ROWS);
  const deposits = (data.deposits ?? []).slice(0, MAX_DEPOSITS);

  const cancelPrompt = (row: NftMarketWalletListingCardRow): string =>
    ct(`Cancel my NFT market listing of ${row.collectionName} #${row.tokenIndex} (${row.outpoint}).`, `撤销我在 NFT 市场的挂单 ${row.collectionName} #${row.tokenIndex}（${row.outpoint}）。`);
  const refundPrompt = (row: NftMarketWalletDepositCardRow): string =>
    ct(`Refund my stranded NFT market deposit ${row.contractTxid}:${row.contractVout}.`, `取回我滞留在 NFT 市场的托管存款 ${row.contractTxid}:${row.contractVout}。`);

  return (
    <div data-nft-market-card="wallet" className={TK_CARD_SHELL}>
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2.5">
          <NftMarketThumb name="NFT" />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[14.5px] font-bold tracking-[-0.02em]">{ct('My NFT Market', '我的 NFT 市场')}</span>
              <NftMarketBadge />
            </div>
            <div className="mt-[2px] flex items-center gap-1 text-[10.5px] text-[#5b6472] dark:text-[#9aa3b2]">
              {data.botName ? <span className="truncate">{data.botName} ·</span> : null}
              <CopyShortHashButton value={data.address} />
            </div>
          </div>
        </div>
        {data.collection ? (
          <span className="shrink-0 max-w-[120px] truncate rounded-full bg-[#f2f4f7] px-2 py-0.5 text-[10.5px] font-semibold text-[#5b6472] dark:bg-white/[0.06] dark:text-[#9aa3b2]">
            {data.collection.name}
          </span>
        ) : null}
      </div>

      {/* Live listings */}
      <div className="mt-[10px]">
        {sectionTitle('Live listings', '我的挂单', data.listings.length)}
        {listings.length === 0 ? (
          <div className="mt-[4px] rounded-[10px] bg-[#f2f4f7] px-3 py-2 text-center text-[11.5px] text-[#5b6472] dark:bg-white/[0.045] dark:text-[#9aa3b2]">
            {ct('Nothing listed for sale right now.', '当前没有在售挂单。')}
          </div>
        ) : (
          <div className="mt-[4px] space-y-[4px] [font-variant-numeric:tabular-nums]">
            {listings.map((row) => (
              <div
                key={row.outpoint}
                className="flex items-center justify-between gap-2 rounded-[10px] bg-[#f2f4f7] px-[8px] py-[6px] dark:bg-white/[0.045]"
              >
                <div className="flex min-w-0 items-center gap-2">
                  <NftMarketThumb imageUrl={row.imageUrl} name={row.name} className="h-[32px] w-[32px] rounded-[9px]" />
                  <div className="min-w-0">
                    <div className="truncate text-[12px] font-semibold text-[#1f2329] dark:text-[#f4f5f8]">
                      {row.collectionName} #{row.tokenIndex}
                    </div>
                    <div className="font-mono text-[11px] font-bold text-[#1f2329] dark:text-[#f4f5f8]">
                      {row.price} <span className="text-[9.5px] font-semibold text-[#5b6472] dark:text-[#9aa3b2]">{row.currencySymbol}</span>
                    </div>
                  </div>
                </div>
                <button type="button" className={TK_BTN_SECONDARY} onClick={() => dispatchSuiteComposerDraft(cancelPrompt(row))}>
                  {ct('Cancel', '撤单')}
                </button>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Deposits */}
      {deposits.length > 0 && (
        <div className="mt-[10px]">
          {sectionTitle('FT buy deposits', 'FT 托管存款', data.deposits.length)}
          <div className="mt-[4px] space-y-[4px] [font-variant-numeric:tabular-nums]">
            {deposits.map((row) => (
              <div
                key={`${row.contractTxid}:${row.contractVout}`}
                className="flex items-center justify-between gap-2 rounded-[10px] bg-[#f2f4f7] px-[8px] py-[6px] dark:bg-white/[0.045]"
              >
                <div className="min-w-0">
                  <div className="font-mono text-[12px] font-bold text-[#1f2329] dark:text-[#f4f5f8]">
                    {row.amount} <span className="text-[9.5px] font-semibold text-[#5b6472] dark:text-[#9aa3b2]">{row.currencySymbol}</span>
                  </div>
                  <div className="mt-[1px] flex items-center gap-1 text-[10px] text-[#5b6472] dark:text-[#9aa3b2]">
                    <CopyShortHashButton value={`${row.contractTxid}:${row.contractVout}`} />
                    <span
                      className={`rounded-[5px] px-[5px] py-[1px] text-[9.5px] font-semibold ${
                        row.refundable
                          ? 'bg-[#b45309]/[0.12] text-[#b45309] dark:bg-[#fbbf24]/[0.14] dark:text-[#fbbf24]'
                          : 'bg-slate-900/[0.06] text-[#5b6472] dark:bg-white/[0.08] dark:text-[#9aa3b2]'
                      }`}
                    >
                      {row.refundable ? ct('refundable', '可退回') : ct('not refundable', '不可退')}
                    </span>
                  </div>
                </div>
                {row.refundable && (
                  <button type="button" className={TK_BTN_SECONDARY} onClick={() => dispatchSuiteComposerDraft(refundPrompt(row))}>
                    {ct('Refund', '取回')}
                  </button>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {/* NFTs held */}
      <div className="mt-[10px]">
        {sectionTitle('NFTs held', '持有的 NFT', data.owned.length)}
        {owned.length === 0 ? (
          <div className="mt-[4px] rounded-[10px] bg-[#f2f4f7] px-3 py-2 text-center text-[11.5px] text-[#5b6472] dark:bg-white/[0.045] dark:text-[#9aa3b2]">
            {ct('The market does not show any NFT held by this wallet.', '市场未显示该钱包持有的 NFT。')}
          </div>
        ) : (
          <div className="mt-[4px] grid grid-cols-2 gap-[6px] [font-variant-numeric:tabular-nums]">
            {owned.map((item) => (
              <button
                key={`${item.genesis}:${item.tokenIndex}`}
                type="button"
                onClick={() =>
                  dispatchSuiteComposerDraft(
                    ct(`List my ${item.collectionName} #${item.tokenIndex} for sale on the NFT market.`, `把我的 ${item.collectionName} #${item.tokenIndex} 挂到 NFT 市场出售。`),
                  )
                }
                className="group flex min-w-0 items-center gap-2 rounded-[10px] bg-[#f2f4f7] px-[8px] py-[6px] text-left transition hover:bg-[#e8ecf2] active:scale-[0.99] dark:bg-white/[0.045] dark:hover:bg-white/[0.075]"
              >
                <NftMarketThumb imageUrl={item.imageUrl} name={item.name} className="h-[32px] w-[32px] rounded-[9px]" />
                <div className="min-w-0">
                  <div className="truncate text-[10.5px] text-[#5b6472] dark:text-[#9aa3b2]">{item.collectionName}</div>
                  <div className="truncate text-[12px] font-semibold text-[#1f2329] dark:text-[#f4f5f8]">
                    #{item.tokenIndex}
                    {item.name && item.name !== `#${item.tokenIndex}` ? (
                      <span className="font-normal text-[#5b6472] dark:text-[#9aa3b2]"> {item.name}</span>
                    ) : null}
                  </div>
                </div>
              </button>
            ))}
          </div>
        )}
      </div>

      <div className="mt-[10px] flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          className={TK_CHIP_BTN}
          onClick={() => dispatchSuiteComposerDraft(ct('Refresh my NFT market wallet.', '刷新我的 NFT 市场钱包。'))}
        >
          {ct('Refresh', '刷新')}
        </button>
        <button
          type="button"
          className={TK_CHIP_BTN}
          onClick={() => dispatchSuiteComposerDraft(ct('Show the NFT market collections.', '查看 NFT 市场的合集。'))}
        >
          {ct('Browse market', '逛市场')}
        </button>
      </div>
    </div>
  );
};

export default NftMarketWalletCard;
