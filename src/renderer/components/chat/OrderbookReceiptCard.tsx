import React, { useState } from 'react';
import { ChevronDownIcon, ChevronUpIcon } from '@heroicons/react/24/outline';
import type { OrderbookReceiptCardData } from './orderbookCardSyntax';
import {
  CopyShortHashButton,
  TK_BENTO_CELL,
  TK_BTN_SECONDARY,
  TK_CARD_SHELL,
  TK_INSET_BOX,
} from './tokenSuiteUi';
import { dispatchOrderbookDraft } from './orderbookDraft';
import { ct } from '../commerce/commerceTradeI18n';

export interface OrderbookReceiptCardProps {
  data: OrderbookReceiptCardData;
}

function resolveReceiptTitle(data: OrderbookReceiptCardData): string {
  const pairPart = data.pairLabel ? ` · ${data.pairLabel}` : '';
  const sideEn = data.side === 'buy' ? 'BUY' : data.side === 'sell' ? 'SELL' : '';
  const sideZh = data.side === 'buy' ? '买单' : data.side === 'sell' ? '卖单' : '';
  if (data.action === 'place') {
    return ct(`Limit ${sideEn} Submitted${pairPart}`, `限价${sideZh}已提交${pairPart}`);
  }
  if (data.action === 'take') {
    return ct(`Market ${sideEn} Filled${pairPart}`, `市价${sideZh}已成交${pairPart}`);
  }
  if (data.action === 'cancel') {
    return ct(`Order Cancelled${pairPart}`, `挂单已撤销${pairPart}`);
  }
  return ct('Escrow Reclaimed (OP_REFUND)', '滞留资金已退回 (OP_REFUND)');
}

function resolveStatusPill(data: OrderbookReceiptCardData): string {
  if (data.verified) return ct('Verified', '已校验广播');
  if (data.broadcasted !== false && data.txids.length > 0) return ct('Broadcasted', '已广播上链');
  return ct('Completed', '已完成');
}

const OrderbookReceiptCard: React.FC<OrderbookReceiptCardProps> = ({ data }) => {
  const [showTxids, setShowTxids] = useState(false);
  const txids = data.txids ?? [];
  const baseSym = data.baseSymbol || '';
  const quoteSym = data.quoteSymbol || '';
  const feeSym = data.feeSymbol || quoteSym || 'SPACE';

  const metrics: Array<{ label: string; value: string; accent?: 'emerald' | 'normal' }> = [];
  if (data.action === 'place' || data.action === 'take') {
    if (data.avgPrice) {
      metrics.push({ label: ct('Avg Fill Price', '成交均价'), value: `${data.avgPrice} ${quoteSym}`.trim() });
    } else if (data.limitPrice) {
      metrics.push({ label: ct('Limit Price', '限价'), value: `${data.limitPrice} ${quoteSym}`.trim() });
    }
    if (data.matchedAmount && Number(data.matchedAmount) > 0) {
      metrics.push({
        label: ct('Matched Qty', '即时成交'),
        value: `${data.matchedAmount} ${baseSym}`.trim(),
        accent: 'emerald',
      });
    }
    if (data.restingAmount && Number(data.restingAmount) > 0) {
      metrics.push({
        label: ct('Resting On Book', '挂单排队'),
        value: `${data.restingAmount} ${baseSym}`.trim(),
      });
    } else if (data.requestedAmount && !data.matchedAmount) {
      metrics.push({
        label: ct('Order Qty', '委托数量'),
        value: `${data.requestedAmount} ${baseSym}`.trim(),
      });
    }
    if (data.totalQuote && Number(data.totalQuote) > 0) {
      metrics.push({
        label: ct('Quote Value', '成交额'),
        value: `${data.totalQuote} ${quoteSym}`.trim(),
      });
    }
    if (data.feeQuote && Number(data.feeQuote) > 0) {
      metrics.push({
        label: ct('Protocol Fee', '协议费'),
        value: `${data.feeQuote} ${feeSym}`.trim(),
      });
    }
    if (data.legsCount !== undefined && data.legsCount > 0) {
      metrics.push({
        label: ct('Matched Legs', '撮合笔数'),
        value: `${data.legsCount}`,
      });
    }
  } else if (data.action === 'cancel') {
    if (data.side) {
      metrics.push({
        label: ct('Side', '方向'),
        value: data.side === 'buy' ? ct('BUY', '买单') : ct('SELL', '卖单'),
      });
    }
    if (data.contractType) {
      metrics.push({ label: ct('Contract', '合约类型'), value: data.contractType });
    }
  } else if (data.action === 'refund') {
    if (data.refundSummary) {
      metrics.push({
        label: ct('Reclaimed Assets', '取回资产'),
        value: data.refundSummary,
        accent: 'emerald',
      });
    }
    if (data.refundedItemsCount !== undefined) {
      metrics.push({
        label: ct('Escrows', '取回笔数'),
        value: `${data.refundedItemsCount}`,
      });
    }
  }

  return (
    <div
      data-orderbook-card="receipt"
      data-orderbook-action={data.action}
      className={TK_CARD_SHELL}
    >
      {/* Header */}
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2.5">
          <div className="grid h-[34px] w-[34px] shrink-0 place-items-center rounded-[10px] bg-[#0f9d68]/[0.12] text-[15px] font-extrabold text-[#0f9d68] dark:bg-[#34d399]/[0.15] dark:text-[#34d399]">
            ✓
          </div>
          <div className="min-w-0">
            <div className="truncate text-[14px] font-bold tracking-[-0.02em]">
              {resolveReceiptTitle(data)}
            </div>
            <div className="mt-[2px] flex flex-wrap items-center gap-1.5 text-[10.5px] text-[#5b6472] dark:text-[#9aa3b2]">
              <span className="inline-flex items-center rounded-[5px] border border-[#0ea5e9]/30 bg-[#0ea5e9]/[0.12] px-[5px] py-[0.5px] text-[9.5px] font-semibold text-[#0369a1] dark:border-[#38bdf8]/30 dark:bg-[#38bdf8]/[0.14] dark:text-[#38bdf8]">
                MVC · Orderbook V3
              </span>
              {data.botName && <span className="truncate">· {data.botName}</span>}
            </div>
          </div>
        </div>

        <span className="shrink-0 rounded-full bg-[#0f9d68]/[0.12] px-2.5 py-0.5 text-[10.5px] font-semibold text-[#0f9d68] dark:bg-[#34d399]/[0.14] dark:text-[#34d399]">
          {resolveStatusPill(data)}
        </span>
      </div>

      {/* Metrics Bento */}
      {metrics.length > 0 && (
        <div className="mt-[10px] grid grid-cols-2 gap-[6px] [font-variant-numeric:tabular-nums]">
          {metrics.map((m) => (
            <div key={m.label} className={TK_BENTO_CELL}>
              <div className="text-[10px] font-semibold text-[#8a94a6] dark:text-[#6f7887]">
                {m.label}
              </div>
              <div
                className={`mt-[2px] truncate font-mono text-[12.5px] font-bold ${
                  m.accent === 'emerald'
                    ? 'text-[#0f9d68] dark:text-[#34d399]'
                    : 'text-[#1f2329] dark:text-[#f4f5f8]'
                }`}
              >
                {m.value}
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Outpoint / Wallet / TxIDs */}
      <div
        className={`mt-[8px] divide-y divide-slate-900/[0.06] dark:divide-white/[0.06] ${TK_INSET_BOX} [font-variant-numeric:tabular-nums]`}
      >
        <div className="flex items-center justify-between gap-2 pb-[5px] text-[11px]">
          <span className="text-[#5b6472] dark:text-[#9aa3b2]">{ct('Wallet', '钱包地址')}</span>
          <CopyShortHashButton value={data.address} />
        </div>

        {data.outpoint && (
          <div className="flex items-center justify-between gap-2 py-[5px] text-[11px]">
            <span className="text-[#5b6472] dark:text-[#9aa3b2]">{ct('Outpoint', '合约输出')}</span>
            <CopyShortHashButton value={data.outpoint} />
          </div>
        )}

        {txids.length > 0 && (
          <div className="pt-[5px]">
            <div className="flex items-center justify-between gap-2 text-[11px]">
              <button
                type="button"
                onClick={() => setShowTxids((v) => !v)}
                className="inline-flex items-center gap-1 text-[#5b6472] hover:text-[#1f2329] dark:text-[#9aa3b2] dark:hover:text-[#f4f5f8]"
              >
                {showTxids ? (
                  <ChevronUpIcon className="h-3.5 w-3.5" />
                ) : (
                  <ChevronDownIcon className="h-3.5 w-3.5" />
                )}
                <span>{ct(`On-chain TxID (${txids.length})`, `链上交易哈希 (${txids.length})`)}</span>
              </button>
              <CopyShortHashButton value={txids[0]} />
            </div>

            {showTxids && (
              <ul className="mt-1.5 space-y-1 border-t border-slate-900/[0.06] pt-1.5 font-mono text-[10px] text-[#5b6472] dark:border-white/[0.06] dark:text-[#9aa3b2]">
                {txids.map((txid) => (
                  <li key={txid} className="truncate">
                    {txid}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </div>

      {data.note && (
        <div className="mt-[7px] text-[11px] leading-[1.4] text-[#5b6472] dark:text-[#9aa3b2]">
          {data.note}
        </div>
      )}

      <div className="mt-[9px] flex items-center justify-end">
        <button
          type="button"
          onClick={() =>
            dispatchOrderbookDraft(
              data.pairLabel
                ? ct(`Show my open orders on ${data.pairLabel}.`, `查看我在 ${data.pairLabel} 的挂单。`)
                : ct('Show my open MVC Orderbook orders.', '查看我的 MVC 订单簿挂单。'),
            )
          }
          className={TK_BTN_SECONDARY}
        >
          {ct('View My Orders', '查看我的挂单')}
        </button>
      </div>
    </div>
  );
};

export default OrderbookReceiptCard;
