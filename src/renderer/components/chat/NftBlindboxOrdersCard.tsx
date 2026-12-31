import React from 'react';
import type { NftBlindboxOrdersCardData } from './nftMarketCardSyntax';
import { CopyShortHashButton, dispatchSuiteComposerDraft, TK_CARD_SHELL, TK_CHIP_BTN } from './tokenSuiteUi';
import { ct } from '../commerce/commerceTradeI18n';
import { NftMarketBadge, NftMarketThumb, nftMarketTime } from './nftMarketCardUi';

export interface NftBlindboxOrdersCardProps {
  data: NftBlindboxOrdersCardData;
}

function statusPillClass(status: string): string {
  const s = status.toLowerCase();
  if (s === 'delivered' || s === 'completed') {
    return 'bg-[#0f9d68]/[0.12] text-[#0f9d68] dark:bg-[#34d399]/[0.14] dark:text-[#34d399]';
  }
  if (s === 'failed' || s === 'cancelled' || s === 'canceled') {
    return 'bg-rose-500/[0.12] text-rose-600 dark:text-rose-400';
  }
  return 'bg-amber-500/[0.14] text-amber-700 dark:text-amber-300';
}

function statusLabel(status: string): string {
  const s = status.toLowerCase();
  if (s === 'delivered') return ct('Delivered', '已交付');
  if (s === 'delivery_pending') return ct('Delivering', '交付中');
  if (s === 'paid') return ct('Paid', '已付款');
  if (s === 'failed') return ct('Failed', '失败');
  if (s === 'cancelled' || s === 'canceled') return ct('Cancelled', '已取消');
  return status || ct('Pending', '处理中');
}

const NftBlindboxOrdersCard: React.FC<NftBlindboxOrdersCardProps> = ({ data }) => {
  const orders = data.orders ?? [];

  return (
    <div data-nft-market-card="blindbox-orders" className={TK_CARD_SHELL}>
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2.5">
          <NftMarketThumb name="BB" />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[14.5px] font-bold tracking-[-0.02em]">
                {ct('My Blind Box Draws', '我的盲盒抽取记录')}
              </span>
              <NftMarketBadge extra={ct('Blind box', '盲盒')} />
            </div>
            <div className="mt-[2px] flex items-center gap-1 text-[10.5px] text-[#5b6472] dark:text-[#9aa3b2]">
              {data.botName ? <span className="truncate">{data.botName} ·</span> : null}
              <CopyShortHashButton value={data.address} />
            </div>
          </div>
        </div>
        <span className="shrink-0 rounded-full bg-[#f2f4f7] px-2 py-0.5 font-mono text-[10.5px] font-semibold text-[#5b6472] dark:bg-white/[0.06] dark:text-[#9aa3b2] [font-variant-numeric:tabular-nums]">
          {ct(`${data.total} orders`, `共 ${data.total} 笔`)}
        </span>
      </div>

      {orders.length === 0 ? (
        <div className="mt-[10px] rounded-[11px] bg-[#f2f4f7] px-3 py-4 text-center text-[12px] text-[#5b6472] dark:bg-white/[0.045] dark:text-[#9aa3b2]">
          {ct('No blind box draws found for this wallet yet.', '该钱包还没有盲盒抽取记录。')}
        </div>
      ) : (
        <div className="mt-[10px] space-y-[8px] [font-variant-numeric:tabular-nums]">
          {orders.map((order) => (
            <div
              key={order.orderId}
              className="rounded-[11px] border border-slate-900/[0.06] bg-[#f2f4f7] p-[9px] dark:border-white/[0.07] dark:bg-white/[0.045]"
            >
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="truncate text-[12.5px] font-bold text-[#1f2329] dark:text-[#f4f5f8]">
                    {order.boxTitle || ct(`Blind box #${order.boxId}`, `盲盒 #${order.boxId}`)}
                  </div>
                  <div className="mt-[2px] font-mono text-[11px] text-[#5b6472] dark:text-[#9aa3b2]">
                    {ct(`${order.drawCount} draw${order.drawCount > 1 ? 's' : ''}`, `${order.drawCount} 抽`)} · {order.total} {order.currencySymbol}
                    {order.createdAt ? ` · ${nftMarketTime(order.createdAt)}` : ''}
                  </div>
                </div>
                <span className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold ${statusPillClass(order.status)}`}>
                  {statusLabel(order.status)}
                </span>
              </div>

              {order.wonItems.length > 0 && (
                <div className="mt-[7px] flex flex-wrap gap-[6px]">
                  {order.wonItems.slice(0, 8).map((item, idx) => (
                    <div
                      key={`${order.orderId}-${item.tokenIndex ?? idx}`}
                      className="flex items-center gap-1.5 rounded-[8px] bg-white/75 px-1.5 py-1 dark:bg-white/[0.05]"
                    >
                      <NftMarketThumb
                        imageUrl={item.imageUrl}
                        name={item.name || `#${item.tokenIndex ?? '?'}`}
                        zoomable
                        className="h-[26px] w-[26px] rounded-[6px] text-[11px]"
                      />
                      <span className="max-w-[110px] truncate text-[10.5px] font-semibold text-[#1f2329] dark:text-[#f4f5f8]">
                        {item.name || `#${item.tokenIndex ?? '?'}`}
                      </span>
                    </div>
                  ))}
                </div>
              )}

              {(order.payTxid || order.deliveryTxid) && (
                <div className="mt-[6px] flex flex-wrap items-center gap-x-3 gap-y-1 text-[10px] text-[#5b6472] dark:text-[#9aa3b2]">
                  {order.payTxid && (
                    <span className="inline-flex items-center gap-1">
                      {ct('Pay', '付款')} <CopyShortHashButton value={order.payTxid} />
                    </span>
                  )}
                  {order.deliveryTxid && (
                    <span className="inline-flex items-center gap-1">
                      {ct('Delivery', '交付')} <CopyShortHashButton value={order.deliveryTxid} />
                    </span>
                  )}
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      <div className="mt-[10px] flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          className={TK_CHIP_BTN}
          onClick={() => dispatchSuiteComposerDraft(ct('Refresh my NFT market blind box orders.', '刷新我的盲盒抽取记录。'))}
        >
          {ct('Refresh', '刷新')}
        </button>
        <button
          type="button"
          className={TK_CHIP_BTN}
          onClick={() => dispatchSuiteComposerDraft(ct('Show the NFT market blind boxes.', '查看 NFT 市场在售盲盒。'))}
        >
          {ct('Browse blind boxes', '逛盲盒')}
        </button>
      </div>
    </div>
  );
};

export default NftBlindboxOrdersCard;
