import React, { useEffect, useState } from 'react';
import type { MarketTriggerCardData, MarketTriggerView } from './marketTriggerCardSyntax';
import {
  CopyShortHashButton,
  SuiteTokenAvatar,
  TK_BENTO_CELL,
  TK_BTN_SECONDARY,
  TK_CARD_SHELL,
  TK_INSET_BOX,
} from './tokenSuiteUi';
import { ct } from '../commerce/commerceTradeI18n';

export interface MarketTriggerCardProps {
  data: MarketTriggerCardData;
  /** Disable 1-click IPC pause/resume/cancel mutations on untrusted surfaces. */
  disableDirectActions?: boolean;
}

function statusMeta(status: MarketTriggerView['status']): { label: string; badgeClass: string } {
  switch (status) {
    case 'active':
      return {
        label: ct('Armed', '监控中'),
        badgeClass: 'bg-[#0f9d68]/[0.12] text-[#0f9d68] dark:bg-[#34d399]/[0.15] dark:text-[#34d399]',
      };
    case 'paused':
      return {
        label: ct('Paused', '已暂停'),
        badgeClass: 'bg-amber-500/[0.15] text-[#b45309] dark:bg-amber-400/[0.16] dark:text-[#fbbf24]',
      };
    case 'triggered':
      return {
        label: ct('Executing…', '触发执行中…'),
        badgeClass: 'bg-sky-500/[0.14] text-sky-700 dark:bg-sky-400/[0.18] dark:text-sky-300',
      };
    case 'executed':
      return {
        label: ct('Triggered', '已触发'),
        badgeClass: 'bg-[#0f9d68]/[0.14] text-[#0f9d68] dark:bg-[#34d399]/[0.16] dark:text-[#34d399]',
      };
    case 'failed':
      return {
        label: ct('Failed', '执行失败'),
        badgeClass: 'bg-[#dc2626]/[0.12] text-[#dc2626] dark:bg-[#f87171]/[0.15] dark:text-[#f87171]',
      };
    case 'expired':
      return {
        label: ct('Expired', '已过期'),
        badgeClass: 'bg-slate-900/[0.07] text-[#5b6472] dark:bg-white/[0.08] dark:text-[#9aa3b2]',
      };
    default:
      return {
        label: ct('Cancelled', '已取消'),
        badgeClass: 'bg-slate-900/[0.07] text-[#5b6472] dark:bg-white/[0.08] dark:text-[#9aa3b2]',
      };
  }
}

function metricLabel(metric: MarketTriggerView['metric']): string {
  if (metric === 'best_bid') return ct('Best Bid', '买一价');
  if (metric === 'best_ask') return ct('Best Ask', '卖一价');
  return ct('Last Price', '最新价');
}

function formatExpiry(ts: number): string {
  if (!ts || !Number.isFinite(ts)) return '—';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '—';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

const MarketTriggerCard: React.FC<MarketTriggerCardProps> = ({
  data,
  disableDirectActions = false,
}) => {
  const [trigger, setTrigger] = useState<MarketTriggerView>(data.trigger);
  const [busy, setBusy] = useState(false);
  const [errMsg, setErrMsg] = useState<string | null>(null);

  useEffect(() => {
    setTrigger(data.trigger);
  }, [data.trigger]);

  useEffect(() => {
    if (disableDirectActions) return;
    const api = typeof window !== 'undefined' ? window.electron?.marketTrigger : undefined;
    if (!api?.onUpdated) return;
    return api.onUpdated((updated) => {
      if (updated && updated.id === trigger.id) {
        setTrigger(updated);
      }
    });
  }, [disableDirectActions, trigger.id]);

  const badge = statusMeta(trigger.status);
  const isConditional = trigger.mode !== 'alert';
  const opSymbol = trigger.direction === 'lte' ? '≤' : '≥';
  const api = typeof window !== 'undefined' ? window.electron?.marketTrigger : undefined;
  const canControl = !disableDirectActions && Boolean(api && (trigger.status === 'active' || trigger.status === 'paused'));

  const runAction = async (kind: 'pause' | 'resume' | 'cancel') => {
    if (disableDirectActions || !api || busy) return;
    setBusy(true);
    setErrMsg(null);
    try {
      const res =
        kind === 'pause'
          ? await api.pause({ triggerId: trigger.id })
          : kind === 'resume'
            ? await api.resume({ triggerId: trigger.id })
            : await api.cancel({ triggerId: trigger.id });
      if (res.trigger) setTrigger(res.trigger);
      if (!res.ok && res.error) setErrMsg(res.error);
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const actionTitle = !isConditional
    ? ct('Price Alert', '到价提醒')
    : trigger.mode === 'orderbook_take'
      ? trigger.side === 'buy'
        ? ct(`Auto Market Buy · ${trigger.amount} ${trigger.baseSymbol}`, `自动市价买入 · ${trigger.amount} ${trigger.baseSymbol}`)
        : ct(`Auto Market Sell · ${trigger.amount} ${trigger.baseSymbol}`, `自动市价卖出 · ${trigger.amount} ${trigger.baseSymbol}`)
      : trigger.side === 'buy'
        ? ct(`Auto Limit Buy · ${trigger.amount} ${trigger.baseSymbol}`, `自动限价买入 · ${trigger.amount} ${trigger.baseSymbol}`)
        : ct(`Auto Limit Sell · ${trigger.amount} ${trigger.baseSymbol}`, `自动限价卖出 · ${trigger.amount} ${trigger.baseSymbol}`);

  return (
    <div
      data-market-trigger-card="single"
      data-trigger-id={trigger.id}
      data-trigger-status={trigger.status}
      className={TK_CARD_SHELL}
    >
      {/* Header */}
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2.5">
          <SuiteTokenAvatar symbol={trigger.baseSymbol} chain="mvc" glyphOverride={isConditional ? '⚡' : '🔔'} />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[14px] font-bold tracking-[-0.02em]">{trigger.pairLabel}</span>
              <span className="inline-flex items-center whitespace-nowrap rounded-[6px] border border-[#0ea5e9]/30 bg-[#0ea5e9]/[0.12] px-[5.5px] py-[1px] text-[9.5px] font-semibold text-[#0369a1] dark:border-[#38bdf8]/30 dark:bg-[#38bdf8]/[0.14] dark:text-[#38bdf8]">
                {isConditional ? ct('Conditional V3', '条件单 V3') : ct('Price Watch', '价格监控')}
              </span>
            </div>
            <div className="mt-[2px] truncate text-[11px] font-semibold text-[#5b6472] dark:text-[#9aa3b2]">
              {actionTitle}
            </div>
          </div>
        </div>
        <span className={`shrink-0 rounded-full px-2 py-0.5 text-[10.5px] font-semibold ${badge.badgeClass}`}>
          {badge.label}
        </span>
      </div>

      {/* Condition Bento */}
      <div className="mt-[10px] grid grid-cols-2 gap-[6px] [font-variant-numeric:tabular-nums]">
        <div className={TK_BENTO_CELL}>
          <div className="text-[10px] font-semibold text-[#8a94a6] dark:text-[#6f7887]">
            {ct('Trigger Condition', '触发条件')}
          </div>
          <div className="mt-[2px] truncate font-mono text-[12px] font-bold text-[#1f2329] dark:text-[#f4f5f8]">
            {metricLabel(trigger.metric)} {opSymbol} {trigger.targetPrice} {trigger.quoteSymbol}
          </div>
        </div>

        <div className={TK_BENTO_CELL}>
          <div className="text-[10px] font-semibold text-[#8a94a6] dark:text-[#6f7887]">
            {trigger.lastObservedPrice ? ct('Latest Observed', '最近观测价') : ct('Expires At', '有效期至')}
          </div>
          <div className="mt-[2px] truncate font-mono text-[12px] font-bold text-[#1f2329] dark:text-[#f4f5f8]">
            {trigger.lastObservedPrice ? `${trigger.lastObservedPrice} ${trigger.quoteSymbol}` : formatExpiry(trigger.expiresAt)}
          </div>
        </div>

        {isConditional && (
          <div className={TK_BENTO_CELL}>
            <div className="text-[10px] font-semibold text-[#8a94a6] dark:text-[#6f7887]">
              {trigger.limitPrice ? ct('Limit Guard', '限价保护') : ct('Slippage Cap', '滑点上限')}
            </div>
            <div className="mt-[2px] truncate font-mono text-[12px] font-bold text-[#1f2329] dark:text-[#f4f5f8]">
              {trigger.limitPrice
                ? `${trigger.limitPrice} ${trigger.quoteSymbol}`
                : `±${((trigger.maxSlippageBps ?? 300) / 100).toFixed(1)}%`}
            </div>
          </div>
        )}

        <div className={TK_BENTO_CELL}>
          <div className="text-[10px] font-semibold text-[#8a94a6] dark:text-[#6f7887]">
            {ct('Expires At', '有效期至')}
          </div>
          <div className="mt-[2px] truncate font-mono text-[12px] font-bold text-[#1f2329] dark:text-[#f4f5f8]">
            {formatExpiry(trigger.expiresAt)}
          </div>
        </div>
      </div>

      {/* Metadata / Txids / Error */}
      {(trigger.resultTxids?.length || trigger.note || trigger.errorMessage) && (
        <div className={`mt-[8px] space-y-1 text-[11px] ${TK_INSET_BOX}`}>
          {trigger.resultTxids && trigger.resultTxids.length > 0 && (
            <div className="flex items-center justify-between gap-2">
              <span className="text-[#5b6472] dark:text-[#9aa3b2]">{ct('Execution TxID', '成交交易哈希')}</span>
              <CopyShortHashButton value={trigger.resultTxids[0]} />
            </div>
          )}
          {trigger.note && (
            <div className="text-[#5b6472] dark:text-[#9aa3b2]">{trigger.note}</div>
          )}
          {trigger.errorMessage && (
            <div className="text-[#dc2626] dark:text-[#f87171]">{trigger.errorMessage}</div>
          )}
        </div>
      )}

      {errMsg && (
        <div className="mt-2 rounded-[8px] bg-[#dc2626]/[0.1] px-2.5 py-1 text-[11px] text-[#dc2626] dark:text-[#f87171]">
          {errMsg}
        </div>
      )}

      {/* Footer Controls */}
      <div className="mt-[9px] flex items-center justify-between gap-2">
        <span className="font-mono text-[10px] text-[#8a94a6]">{trigger.id}</span>
        {canControl && (
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              disabled={busy}
              onClick={() => void runAction(trigger.status === 'active' ? 'pause' : 'resume')}
              className={TK_BTN_SECONDARY}
            >
              {trigger.status === 'active' ? ct('Pause', '暂停') : ct('Resume', '恢复')}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void runAction('cancel')}
              className="rounded-[8px] border border-[#dc2626]/30 bg-[#dc2626]/[0.08] px-2.5 py-[5px] text-[11px] font-semibold text-[#dc2626] transition hover:bg-[#dc2626]/[0.15] disabled:opacity-50 dark:border-[#f87171]/30 dark:text-[#f87171]"
            >
              {ct('Cancel', '取消')}
            </button>
          </div>
        )}
      </div>
    </div>
  );
};

export default MarketTriggerCard;
