import React from 'react';
import type { NftBlindboxDetailCardData } from './nftMarketCardSyntax';
import { CopyShortHashButton, dispatchSuiteComposerDraft, TK_BENTO_CELL, TK_BTN_PRIMARY, TK_CARD_SHELL, TK_CHIP_BTN } from './tokenSuiteUi';
import { ct } from '../commerce/commerceTradeI18n';
import { NftMarketBadge, NftMarketThumb, nftMarketTime } from './nftMarketCardUi';

export interface NftBlindboxDetailCardProps {
  data: NftBlindboxDetailCardData;
}

const MAX_ACTIVITY = 6;

const NftBlindboxDetailCard: React.FC<NftBlindboxDetailCardProps> = ({ data }) => {
  const box = data.box;
  const prices = (data.prices ?? []).filter((price) => price.draws > 0);
  const activity = (data.activity ?? []).slice(0, MAX_ACTIVITY);
  const drawPrompt = (draws: number): string =>
    ct(`Draw ${draws} from the NFT market blind box "${box.title}" (id ${box.id}).`, `在 NFT 市场盲盒「${box.title}」（编号 ${box.id}）抽 ${draws} 次。`);
  const canDraw = (draws: number): boolean => box.open && (draws === 1 || box.multiDraw) && box.availableCount >= draws;

  return (
    <div data-nft-market-card="blindbox-detail" data-nft-market-open={box.open ? 'true' : 'false'} className={TK_CARD_SHELL}>
      <div className="flex items-start gap-2.5">
        <NftMarketThumb imageUrl={box.imageUrl} name={box.title} className="h-[76px] w-[76px] rounded-[14px] text-[24px]" />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="truncate text-[14.5px] font-bold tracking-[-0.02em]">{box.title}</span>
          </div>
          <div className="mt-[2px] flex flex-wrap items-center gap-1.5">
            <NftMarketBadge extra={ct('Blind box', '盲盒')} />
            <span className="text-[10.5px] text-[#5b6472] dark:text-[#9aa3b2]">{box.collectionName || `#${box.id}`}</span>
          </div>
          {box.description && (
            <div className="mt-[4px] line-clamp-2 text-[11px] leading-[1.4] text-[#5b6472] dark:text-[#9aa3b2]">{box.description}</div>
          )}
          <div className="mt-[5px] flex items-center gap-1 text-[10.5px] text-[#5b6472] dark:text-[#9aa3b2]">
            <span>{ct('Creator', '创建者')}</span>
            {box.creatorName ? <span className="truncate">{box.creatorName} ·</span> : null}
            <CopyShortHashButton value={box.creatorAddress} />
          </div>
        </div>
        <span
          className={`shrink-0 rounded-full px-2.5 py-0.5 text-[10.5px] font-semibold ${
            box.open
              ? 'bg-[#0f9d68]/[0.12] text-[#0f9d68] dark:bg-[#34d399]/[0.14] dark:text-[#34d399]'
              : 'bg-slate-900/[0.06] text-[#5b6472] dark:bg-white/[0.08] dark:text-[#9aa3b2]'
          }`}
        >
          {box.open ? ct('Open', '在售') : ct('Closed', '已停')}
        </span>
      </div>

      {/* Stock + fee */}
      <div className={`mt-[10px] grid grid-cols-3 gap-[6px] [font-variant-numeric:tabular-nums] ${'rounded-[11px] bg-[#f2f4f7] px-[10px] py-[8px] dark:bg-white/[0.045]'}`}>
        <div>
          <div className="text-[10px] font-semibold text-[#8a94a6] dark:text-[#6f7887]">{ct('Left', '剩余')}</div>
          <div className="mt-[2px] truncate font-mono text-[12.5px] font-bold text-[#1f2329] dark:text-[#f4f5f8]">{box.availableCount}</div>
        </div>
        <div>
          <div className="text-[10px] font-semibold text-[#8a94a6] dark:text-[#6f7887]">{ct('Sold', '已售')}</div>
          <div className="mt-[2px] truncate font-mono text-[12.5px] font-bold text-[#1f2329] dark:text-[#f4f5f8]">
            {box.soldCount}
            {box.totalSupply > 0 ? ` / ${box.totalSupply}` : ''}
          </div>
        </div>
        <div>
          <div className="text-[10px] font-semibold text-[#8a94a6] dark:text-[#6f7887]">{ct('Market fee', '平台费')}</div>
          <div className="mt-[2px] truncate font-mono text-[12.5px] font-bold text-[#1f2329] dark:text-[#f4f5f8]">{(box.saleFeeBps / 100).toFixed(box.saleFeeBps % 100 === 0 ? 0 : 1)}%</div>
          <div className="text-[9.5px] text-[#5b6472] dark:text-[#9aa3b2]">{ct('inside the price', '含在价内')}</div>
        </div>
      </div>

      {/* Draw sizes */}
      <div className="mt-[10px] grid grid-cols-3 gap-[6px] [font-variant-numeric:tabular-nums]">
        {prices.map((price) => (
          <div key={price.draws} className={TK_BENTO_CELL}>
            <div className="text-[10px] font-semibold text-[#8a94a6] dark:text-[#6f7887]">
              {ct(`${price.draws} draw${price.draws > 1 ? 's' : ''}`, `${price.draws} 抽`)}
            </div>
            <div className="mt-[2px] truncate font-mono text-[12.5px] font-bold text-[#1f2329] dark:text-[#f4f5f8]">
              {price.total} <span className="text-[9.5px] font-semibold text-[#5b6472] dark:text-[#9aa3b2]">{box.currencySymbol}</span>
            </div>
            <button
              type="button"
              disabled={!canDraw(price.draws)}
              onClick={() => dispatchSuiteComposerDraft(drawPrompt(price.draws))}
              className={`${TK_BTN_PRIMARY} mt-[6px] w-full`}
            >
              {ct('Draw', '抽取')}
            </button>
          </div>
        ))}
      </div>
      <div className="mt-[6px] text-[10px] leading-[1.4] text-[#8a94a6] dark:text-[#6f7887]">
        {box.open
          ? ct('What you win is drawn at random and delivered by the market after the payment is on chain. You confirm the price before anything is signed.', '开出什么由市场随机决定，付款上链后由市场交付；签名前会先请你确认价格。')
          : ct('This box is not selling draws right now.', '这个盲盒当前不出售。')}
        {box.open && !box.multiDraw ? ` ${ct('One draw at a time.', '每次只能抽 1 次。')}` : ''}
        {box.open && box.maxPerWallet > 0 ? ` ${ct(`At most ${box.maxPerWallet} draws per wallet.`, `每个钱包最多 ${box.maxPerWallet} 抽。`)}` : ''}
      </div>

      {/* Recent draws */}
      {activity.length > 0 && (
        <div className="mt-[10px]">
          <div className="text-[10.5px] font-semibold text-[#8a94a6] dark:text-[#6f7887]">{ct('Recent draws', '最近抽取')}</div>
          <div className="mt-[4px] space-y-[4px] [font-variant-numeric:tabular-nums]">
            {activity.map((order, index) => (
              <div key={`${order.orderId || 'd'}-${index}`} className="flex items-center justify-between gap-2 rounded-[9px] px-[8px] py-[5px] text-[11px]">
                <span className="min-w-0 truncate text-[#5b6472] dark:text-[#9aa3b2]">
                  <CopyShortHashButton value={order.buyerAddress} />
                  {ct(` drew ${order.drawCount}`, ` 抽了 ${order.drawCount} 次`)}
                </span>
                <span className="shrink-0 font-mono text-[#1f2329] dark:text-[#f4f5f8]">
                  {order.total} {order.currencySymbol}
                  {order.createdAt ? <span className="ml-1.5 font-sans text-[10px] text-[#8a94a6] dark:text-[#6f7887]">{nftMarketTime(order.createdAt)}</span> : null}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      <div className="mt-[10px] flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          className={TK_CHIP_BTN}
          onClick={() => dispatchSuiteComposerDraft(ct('Show the NFT market blind boxes.', '查看 NFT 市场的盲盒。'))}
        >
          {ct('All blind boxes', '全部盲盒')}
        </button>
        <button
          type="button"
          className={TK_CHIP_BTN}
          onClick={() => dispatchSuiteComposerDraft(ct('Show my NFT market blind box orders.', '查看我的盲盒抽取记录。'))}
        >
          {ct('My draws', '我的抽取')}
        </button>
        <span className="inline-flex min-w-0 items-center font-mono text-[10px] text-[#8a94a6] dark:text-[#6f7887]">
          {ct('payout ', '收款 ')}
          <CopyShortHashButton value={box.payoutAddress || box.creatorAddress} />
        </span>
      </div>
    </div>
  );
};

export default NftBlindboxDetailCard;
