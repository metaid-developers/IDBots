import React, { useEffect, useState } from 'react';
import { ArrowPathIcon } from '@heroicons/react/24/outline';
import type { MarketTriggersCardData, MarketTriggerView } from './marketTriggerCardSyntax';
import {
  SuiteTokenAvatar,
  TK_BTN_SECONDARY,
  TK_CARD_SHELL,
  TK_INSET_BOX,
} from './tokenSuiteUi';
import { ct } from '../commerce/commerceTradeI18n';

export interface MarketTriggersCardProps {
  data: MarketTriggersCardData;
  /** Disable 1-click IPC pause/resume/cancel/refresh mutations on untrusted surfaces. */
  disableDirectActions?: boolean;
}

const PAGE_SIZE = 5;

function statusPillClass(status: MarketTriggerView['status']): string {
  if (status === 'active' || status === 'executed') {
    return 'bg-[#0f9d68]/[0.12] text-[#0f9d68] dark:bg-[#34d399]/[0.14] dark:text-[#34d399]';
  }
  if (status === 'paused') {
    return 'bg-amber-500/[0.15] text-[#b45309] dark:bg-amber-400/[0.16] dark:text-[#fbbf24]';
  }
  if (status === 'failed') {
    return 'bg-[#dc2626]/[0.12] text-[#dc2626] dark:bg-[#f87171]/[0.15] dark:text-[#f87171]';
  }
  return 'bg-slate-900/[0.06] text-[#5b6472] dark:bg-white/[0.08] dark:text-[#9aa3b2]';
}

const MarketTriggersCard: React.FC<MarketTriggersCardProps> = ({
  data,
  disableDirectActions = false,
}) => {
  const [triggers, setTriggers] = useState<MarketTriggerView[]>(data.triggers ?? []);
  const [page, setPage] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  useEffect(() => {
    setTriggers(data.triggers ?? []);
  }, [data.triggers]);

  useEffect(() => {
    if (disableDirectActions) return;
    const api = typeof window !== 'undefined' ? window.electron?.marketTrigger : undefined;
    if (!api?.onUpdated) return;
    return api.onUpdated((updated) => {
      if (!updated?.id) return;
      setTriggers((prev) => {
        const idx = prev.findIndex((item) => item.id === updated.id);
        if (idx === -1) return prev;
        const copy = [...prev];
        copy[idx] = updated;
        return copy;
      });
    });
  }, [disableDirectActions]);

  const activeCount = triggers.filter((t) => t.status === 'active').length;
  const totalPages = Math.max(1, Math.ceil(triggers.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages - 1);
  const slice = triggers.slice(safePage * PAGE_SIZE, (safePage + 1) * PAGE_SIZE);
  const api = disableDirectActions ? undefined : (typeof window !== 'undefined' ? window.electron?.marketTrigger : undefined);

  const handleRefresh = async () => {
    if (disableDirectActions || !api?.list || refreshing) return;
    setRefreshing(true);
    setActionError(null);
    try {
      const res = await api.list({ metabotId: data.metabotId, status: 'all', limit: 30 });
      if (res.ok && Array.isArray(res.triggers)) {
        setTriggers(res.triggers);
      } else if (res.error) {
        setActionError(res.error);
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setRefreshing(false);
    }
  };

  const handleRowAction = async (id: string, action: 'pause' | 'resume' | 'cancel') => {
    if (!api || busyId) return;
    setBusyId(id);
    setActionError(null);
    try {
      const res =
        action === 'pause'
          ? await api.pause({ triggerId: id })
          : action === 'resume'
            ? await api.resume({ triggerId: id })
            : await api.cancel({ triggerId: id });
      if (res.ok && res.trigger) {
        setTriggers((prev) => prev.map((t) => (t.id === id ? res.trigger! : t)));
      } else if (res.error) {
        setActionError(res.error);
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div data-market-trigger-card="list" className={TK_CARD_SHELL}>
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2.5">
          <SuiteTokenAvatar symbol="TRG" chain="mvc" glyphOverride="⚡" />
          <div className="min-w-0">
            <div className="truncate text-[14.5px] font-bold tracking-[-0.02em]">
              {ct('Price Monitors & Conditional Orders', '价格监控与条件单')}
            </div>
            <div className="mt-[2px] text-[10.5px] text-[#5b6472] dark:text-[#9aa3b2] [font-variant-numeric:tabular-nums]">
              {ct(`${activeCount} armed · ${triggers.length} total`, `${activeCount} 个监控中 · 共 ${triggers.length} 个`)}
            </div>
          </div>
        </div>
        {api?.list && (
          <button
            type="button"
            disabled={refreshing}
            onClick={() => void handleRefresh()}
            title={ct('Refresh triggers', '刷新监控列表')}
            className="grid h-6 w-6 place-items-center rounded-[7px] border border-slate-900/[0.08] bg-white text-[#5b6472] transition hover:text-[#1f2329] disabled:opacity-50 dark:border-white/[0.1] dark:bg-white/[0.06] dark:text-[#9aa3b2]"
          >
            <ArrowPathIcon className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin' : ''}`} />
          </button>
        )}
      </div>

      {actionError && (
        <div className="mt-[8px] rounded-[9px] bg-rose-500/10 px-2.5 py-1.5 text-[11px] font-medium text-rose-600 dark:text-rose-400">
          {actionError}
        </div>
      )}

      {slice.length === 0 ? (
        <div className={`mt-[10px] text-center text-[12px] text-[#5b6472] dark:text-[#9aa3b2] ${TK_INSET_BOX}`}>
          {ct('No price alerts or conditional orders configured yet.', '暂未设置任何价格提醒或条件单。')}
        </div>
      ) : (
        <div className="mt-[10px] space-y-[6px] [font-variant-numeric:tabular-nums]">
          {slice.map((t) => {
            const isActive = t.status === 'active';
            const isPaused = t.status === 'paused';
            const op = t.direction === 'lte' ? '≤' : '≥';
            return (
              <div
                key={t.id}
                className="rounded-[11px] border border-slate-900/[0.06] bg-[#f2f4f7] px-[10px] py-[8px] dark:border-white/[0.07] dark:bg-white/[0.045]"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span className="truncate text-[12.5px] font-bold text-[#1f2329] dark:text-[#f4f5f8]">
                      {t.pairLabel}
                    </span>
                    <span className={`rounded-full px-1.5 py-[1px] text-[9.5px] font-semibold uppercase ${statusPillClass(t.status)}`}>
                      {t.status}
                    </span>
                  </div>
                  {api && (isActive || isPaused) && (
                    <div className="flex shrink-0 items-center gap-1">
                      <button
                        type="button"
                        disabled={busyId === t.id}
                        onClick={() => void handleRowAction(t.id, isActive ? 'pause' : 'resume')}
                        className="rounded-[6px] border border-slate-900/[0.1] bg-white px-1.5 py-[2px] text-[10px] font-semibold text-[#5b6472] dark:border-white/[0.12] dark:bg-white/[0.06] dark:text-[#d1d5db]"
                      >
                        {isActive ? ct('Pause', '暂停') : ct('Resume', '恢复')}
                      </button>
                      <button
                        type="button"
                        disabled={busyId === t.id}
                        onClick={() => void handleRowAction(t.id, 'cancel')}
                        className="rounded-[6px] border border-[#dc2626]/30 bg-[#dc2626]/[0.08] px-1.5 py-[2px] text-[10px] font-semibold text-[#dc2626] dark:border-[#f87171]/30 dark:text-[#f87171]"
                      >
                        {ct('Cancel', '取消')}
                      </button>
                    </div>
                  )}
                </div>
                <div className="mt-[4px] flex flex-wrap items-center justify-between gap-1 font-mono text-[11px] text-[#5b6472] dark:text-[#9aa3b2]">
                  <span>
                    {t.metric} {op} <strong className="text-[#1f2329] dark:text-[#f4f5f8]">{t.targetPrice}</strong> {t.quoteSymbol}
                  </span>
                  <span>
                    {t.mode === 'alert'
                      ? ct('Alert', '提醒')
                      : `${t.side?.toUpperCase()} ${t.amount} ${t.baseSymbol}`}
                  </span>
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
              <span className="font-mono">{safePage + 1} / {totalPages}</span>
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
    </div>
  );
};

export default MarketTriggersCard;
