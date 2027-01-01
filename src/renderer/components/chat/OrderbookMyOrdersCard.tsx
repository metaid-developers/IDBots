import React, { useEffect, useState } from 'react';
import { ArrowPathIcon } from '@heroicons/react/24/outline';
import type { OrderbookMyOrdersCardData } from './orderbookCardSyntax';
import {
  CopyShortHashButton,
  SuiteTokenAvatar,
  TK_BTN_PRIMARY,
  TK_BTN_SECONDARY,
  TK_CARD_SHELL,
  TK_INSET_BOX,
} from './tokenSuiteUi';
import { dispatchOrderbookDraft } from './orderbookDraft';
import { ct } from '../commerce/commerceTradeI18n';

export interface OrderbookMyOrdersCardProps {
  data: OrderbookMyOrdersCardData;
  /** Disable 1-click IPC / composer mutations on untrusted or read-only surfaces. */
  disableDirectActions?: boolean;
}

const PAGE_SIZE = 5;

const OrderbookMyOrdersCard: React.FC<OrderbookMyOrdersCardProps> = ({
  data,
  disableDirectActions = false,
}) => {
  const [liveData, setLiveData] = useState<OrderbookMyOrdersCardData>(data);
  const [page, setPage] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const [cancellingOutpoint, setCancellingOutpoint] = useState<string | null>(null);
  const [refunding, setRefunding] = useState(false);
  const [statusNotice, setStatusNotice] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  useEffect(() => {
    setLiveData(data);
  }, [data]);

  const orders = liveData.orders ?? [];
  const refundables = liveData.refundableFillers ?? [];
  const totalPages = Math.max(1, Math.ceil(orders.length / PAGE_SIZE));

  useEffect(() => {
    if (page > totalPages - 1) setPage(Math.max(0, totalPages - 1));
  }, [page, totalPages]);

  const safePage = Math.min(page, totalPages - 1);
  const pageOrders = orders.slice(safePage * PAGE_SIZE, (safePage + 1) * PAGE_SIZE);
  const canDirectRefresh = !disableDirectActions && typeof window !== 'undefined' && typeof window.electron?.orderbook?.getMyOrders === 'function';
  const canDirectCancel = !disableDirectActions && typeof window !== 'undefined' && typeof window.electron?.orderbook?.cancelOrder === 'function';
  const canDirectRefund = !disableDirectActions && typeof window !== 'undefined' && typeof window.electron?.orderbook?.refundFillers === 'function';

  const handleRefresh = async () => {
    if (disableDirectActions || !canDirectRefresh || refreshing) return;
    setRefreshing(true);
    try {
      const res = await window.electron!.orderbook!.getMyOrders({
        metabotId: liveData.metabotId,
        address: liveData.metabotId ? undefined : liveData.address,
        status: 'open',
      });
      if (res.ok && res.data) {
        setLiveData(res.data);
      } else if (res.error) {
        setStatusNotice({ kind: 'err', text: res.error });
      }
    } catch (err) {
      setStatusNotice({ kind: 'err', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setRefreshing(false);
    }
  };

  const handleCancelOrder = async (order: OrderbookMyOrdersCardData['orders'][number]) => {
    if (disableDirectActions) return;
    const isBuy = order.side === 'buy';
    if (!canDirectCancel) {
      dispatchOrderbookDraft(
        ct(
          `Cancel my MVC Orderbook order ${order.outpoint} (${order.pairLabel} ${order.side.toUpperCase()} @ ${order.price} ${order.quoteSymbol}).`,
          `撤销我的 MVC 订单簿挂单 ${order.outpoint}（${order.pairLabel} ${isBuy ? '买单' : '卖单'} @ ${order.price} ${order.quoteSymbol}）。`,
        ),
      );
      return;
    }
    if (cancellingOutpoint) return;
    setCancellingOutpoint(order.outpoint);
    setStatusNotice(null);
    try {
      const res = await window.electron!.orderbook!.cancelOrder({
        metabotId: liveData.metabotId,
        outpoint: order.outpoint,
      });
      if (res.ok) {
        const tx = res.receipt?.txids?.[0];
        setStatusNotice({
          kind: 'ok',
          text: tx
            ? ct(`Cancelled ${order.pairLabel} · tx ${tx.slice(0, 10)}…`, `已撤单 ${order.pairLabel} · 哈希 ${tx.slice(0, 10)}…`)
            : ct(`Cancelled ${order.pairLabel}`, `已撤销 ${order.pairLabel} 挂单`),
        });
        setLiveData((prev) => ({
          ...prev,
          orders: prev.orders.filter((o) => o.outpoint !== order.outpoint),
          totalOpenCount: Math.max(0, prev.totalOpenCount - 1),
        }));
        void handleRefresh();
      } else {
        setStatusNotice({ kind: 'err', text: res.error || ct('Cancel failed', '撤单失败') });
      }
    } catch (err) {
      setStatusNotice({ kind: 'err', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setCancellingOutpoint(null);
    }
  };

  const handleRefundAll = async () => {
    if (disableDirectActions) return;
    if (!canDirectRefund) {
      dispatchOrderbookDraft(
        ct(
          'Reclaim all stranded MVC Orderbook escrows back to my wallet via OP_REFUND.',
          '请通过 OP_REFUND 取回我所有滞留的 MVC 订单簿托管资金。',
        ),
      );
      return;
    }
    if (refunding) return;
    setRefunding(true);
    setStatusNotice(null);
    try {
      const res = await window.electron!.orderbook!.refundFillers({
        metabotId: liveData.metabotId,
      });
      if (res.ok) {
        setStatusNotice({
          kind: 'ok',
          text: res.receipt?.refundSummary
            ? ct(`Reclaimed ${res.receipt.refundSummary}`, `已取回 ${res.receipt.refundSummary}`)
            : ct('Reclaimed stranded escrows', '已取回全部滞留资金'),
        });
        setLiveData((prev) => ({ ...prev, refundableFillers: [], totalRefundableCount: 0 }));
        void handleRefresh();
      } else {
        setStatusNotice({ kind: 'err', text: res.error || ct('Refund failed', '取回失败') });
      }
    } catch (err) {
      setStatusNotice({ kind: 'err', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setRefunding(false);
    }
  };

  return (
    <div
      data-orderbook-card="my-orders"
      data-wallet-address={liveData.address}
      className={TK_CARD_SHELL}
    >
      {/* Header */}
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2.5">
          <SuiteTokenAvatar symbol={liveData.botName || 'OB'} chain="mvc" glyphOverride="☰" />
          <div className="min-w-0">
            <div className="truncate text-[14.5px] font-bold tracking-[-0.02em]">
              {liveData.botName
                ? ct(`${liveData.botName} · DEX Orders`, `${liveData.botName} · DEX 挂单`)
                : ct('My MVC Orderbook Orders', '我的 MVC 订单簿挂单')}
            </div>
            <div className="mt-[2px] flex items-center gap-1.5 text-[10.5px] text-[#5b6472] dark:text-[#9aa3b2]">
              <CopyShortHashButton value={liveData.address} />
            </div>
          </div>
        </div>

        <div className="flex shrink-0 items-start gap-1.5">
          <div className="flex flex-col items-end gap-1">
            <span className="rounded-full bg-[#f2f4f7] px-2 py-0.5 font-mono text-[10.5px] font-semibold text-[#5b6472] dark:bg-white/[0.06] dark:text-[#9aa3b2] [font-variant-numeric:tabular-nums]">
              {ct(`${liveData.totalOpenCount} open`, `${liveData.totalOpenCount} 笔挂单`)}
            </span>
            {liveData.totalRefundableCount > 0 && (
              <span className="rounded-full bg-amber-500/[0.15] px-2 py-0.5 font-mono text-[10px] font-semibold text-[#b45309] dark:bg-amber-400/[0.16] dark:text-[#fbbf24]">
                {ct(`${liveData.totalRefundableCount} refundable`, `${liveData.totalRefundableCount} 笔可退`)}
              </span>
            )}
          </div>
          {canDirectRefresh && (
            <button
              type="button"
              onClick={() => void handleRefresh()}
              disabled={refreshing}
              title={ct('Refresh orders', '刷新挂单列表')}
              className="grid h-6 w-6 place-items-center rounded-[7px] border border-slate-900/[0.08] bg-white text-[#5b6472] transition hover:text-[#1f2329] disabled:opacity-50 dark:border-white/[0.1] dark:bg-white/[0.06] dark:text-[#9aa3b2] dark:hover:text-[#f4f5f8]"
            >
              <ArrowPathIcon className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin' : ''}`} />
            </button>
          )}
        </div>
      </div>

      {statusNotice && (
        <div
          className={`mt-2 rounded-[8px] px-2.5 py-1.5 text-[11px] font-medium ${
            statusNotice.kind === 'ok'
              ? 'bg-[#0f9d68]/[0.11] text-[#0f9d68] dark:bg-[#34d399]/[0.14] dark:text-[#34d399]'
              : 'bg-[#dc2626]/[0.1] text-[#dc2626] dark:bg-[#f87171]/[0.14] dark:text-[#f87171]'
          }`}
        >
          {statusNotice.text}
        </div>
      )}

      {/* Open Orders */}
      {orders.length === 0 ? (
        <div className={`mt-[10px] text-center text-[12px] text-[#5b6472] dark:text-[#9aa3b2] ${TK_INSET_BOX}`}>
          {ct('No open MVC Orderbook V3 limit orders for this wallet.', '当前钱包暂无未成交的 MVC Orderbook V3 挂单。')}
        </div>
      ) : (
        <div className="mt-[10px] space-y-[6px] [font-variant-numeric:tabular-nums]">
          {pageOrders.map((order) => {
            const isBuy = order.side === 'buy';
            const isOpen = String(order.status || 'open').toLowerCase() === 'open';
            const isCancelling = cancellingOutpoint === order.outpoint;
            return (
              <div
                key={order.outpoint}
                className="rounded-[11px] border border-slate-900/[0.06] bg-[#f2f4f7] px-[10px] py-[8px] dark:border-white/[0.07] dark:bg-white/[0.045]"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span
                      className={`shrink-0 rounded-[5px] px-[5px] py-[1px] text-[10px] font-bold uppercase ${
                        isBuy
                          ? 'bg-[#0f9d68]/[0.14] text-[#0f9d68] dark:bg-[#34d399]/[0.16] dark:text-[#34d399]'
                          : 'bg-[#dc2626]/[0.13] text-[#dc2626] dark:bg-[#f87171]/[0.16] dark:text-[#f87171]'
                      }`}
                    >
                      {isBuy ? ct('BUY', '买') : ct('SELL', '卖')}
                    </span>
                    <span className="truncate text-[12.5px] font-bold text-[#1f2329] dark:text-[#f4f5f8]">
                      {order.pairLabel}
                    </span>
                    {order.isMempool && (
                      <span className="rounded-[4px] bg-sky-500/15 px-1 py-0.5 text-[9.5px] font-semibold text-sky-700 dark:text-sky-300">
                        mempool
                      </span>
                    )}
                    {order.softLocked && (
                      <span className="rounded-[4px] bg-amber-500/15 px-1 py-0.5 text-[9.5px] font-semibold text-amber-700 dark:text-amber-300">
                        {ct('matching', '撮合中')}
                      </span>
                    )}
                  </div>

                  {isOpen && !disableDirectActions ? (
                    <button
                      type="button"
                      disabled={Boolean(cancellingOutpoint)}
                      onClick={() => void handleCancelOrder(order)}
                      className="shrink-0 rounded-[7px] border border-[#dc2626]/30 bg-[#dc2626]/[0.08] px-2 py-[3px] text-[10.5px] font-semibold text-[#dc2626] transition hover:bg-[#dc2626]/[0.15] active:scale-[0.97] disabled:opacity-50 dark:border-[#f87171]/30 dark:text-[#f87171]"
                    >
                      {isCancelling ? ct('Cancelling…', '撤单中…') : ct('Cancel', '撤单')}
                    </button>
                  ) : (
                    <span className="shrink-0 rounded-[6px] bg-slate-900/[0.06] px-2 py-[2px] font-mono text-[10px] font-semibold uppercase text-[#5b6472] dark:bg-white/[0.08] dark:text-[#9aa3b2]">
                      {order.status}
                    </span>
                  )}
                </div>

                <div className="mt-[5px] flex items-center justify-between gap-2 font-mono text-[11px] text-[#5b6472] dark:text-[#9aa3b2]">
                  <span>
                    @ <strong className="text-[#1f2329] dark:text-[#f4f5f8]">{order.price}</strong> {order.quoteSymbol}
                  </span>
                  <span>
                    {ct('Rem', '剩余')}{' '}
                    <strong className="text-[#1f2329] dark:text-[#f4f5f8]">{order.remainBase}</strong> {order.baseSymbol}
                  </span>
                </div>

                <div className="mt-[4px] flex items-center justify-between text-[10px] text-[#8a94a6]">
                  <span>{ct('Outpoint', '合约输出')}</span>
                  <CopyShortHashButton value={order.outpoint} />
                </div>
              </div>
            );
          })}

          {totalPages > 1 && (
            <div className="flex items-center justify-between pt-1 text-[11px] text-[#5b6472] dark:text-[#9aa3b2]">
              <button
                type="button"
                disabled={safePage === 0}
                onClick={() => setPage((p) => Math.max(0, p - 1))}
                className={TK_BTN_SECONDARY}
              >
                {ct('Prev', '上一页')}
              </button>
              <span className="font-mono">
                {safePage + 1} / {totalPages}
              </span>
              <button
                type="button"
                disabled={safePage >= totalPages - 1}
                onClick={() => setPage((p) => Math.min(totalPages - 1, p + 1))}
                className={TK_BTN_SECONDARY}
              >
                {ct('Next', '下一页')}
              </button>
            </div>
          )}
        </div>
      )}

      {/* Refundable Stranded Escrow Fillers (OP_REFUND) */}
      {refundables.length > 0 && (
        <div className="mt-[10px] rounded-[11px] border border-amber-500/35 bg-amber-500/[0.08] p-[10px] dark:border-amber-400/30 dark:bg-amber-400/[0.08]">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11.5px] font-bold text-[#92400e] dark:text-[#fbbf24]">
              {ct('Stranded Escrow Fillers (OP_REFUND)', '可退回的滞留托管资金 (OP_REFUND)')}
            </span>
            <span className="font-mono text-[10.5px] font-semibold text-[#92400e] dark:text-[#fbbf24]">
              {refundables.length}
            </span>
          </div>
          <div className="mt-[6px] space-y-1 font-mono text-[11px]">
            {refundables.slice(0, 4).map((f) => (
              <div key={f.fillerOutpoint} className="flex items-center justify-between gap-2">
                <span className="truncate font-semibold text-[#1f2329] dark:text-[#f4f5f8]">
                  {f.humanAmount} {f.tokenSymbol}
                </span>
                <CopyShortHashButton value={f.fillerOutpoint} />
              </div>
            ))}
            {refundables.length > 4 && (
              <div className="text-[10.5px] text-[#92400e] dark:text-[#fbbf24]">
                {ct(`+${refundables.length - 4} more escrow(s)`, `另有 ${refundables.length - 4} 笔滞留托管`)}
              </div>
            )}
          </div>
          {!disableDirectActions && (
            <button
              type="button"
              disabled={refunding}
              onClick={() => void handleRefundAll()}
              className={`mt-[8px] w-full disabled:opacity-50 ${TK_BTN_PRIMARY}`}
            >
              {refunding
                ? ct('Reclaiming…', '正在取回…')
                : ct('Reclaim All via OP_REFUND', '一键取回全部滞留资金')}
            </button>
          )}
        </div>
      )}

      {/* Footer when empty */}
      {!disableDirectActions && orders.length === 0 && refundables.length === 0 && (
        <div className="mt-[10px] flex">
          <button
            type="button"
            onClick={() =>
              dispatchOrderbookDraft(
                ct('List all active MVC Orderbook DEX trading pairs.', '查看所有 MVC 订单簿 DEX 交易对行情。'),
              )
            }
            className={TK_BTN_PRIMARY}
          >
            {ct('Browse DEX Pairs', '浏览 DEX 交易对')}
          </button>
        </div>
      )}
    </div>
  );
};

export default OrderbookMyOrdersCard;
