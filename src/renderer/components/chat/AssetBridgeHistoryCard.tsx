import React, { useEffect, useState } from 'react';
import { ArrowPathIcon } from '@heroicons/react/24/outline';
import type { AssetBridgeHistoryCardData, AssetBridgeHistoryRow, AssetBridgeState } from './assetBridgeCardSyntax';
import {
  CopyShortHashButton,
  dispatchSuiteComposerDraft,
  SuiteTokenAvatar,
  TK_BTN_SECONDARY,
  TK_CARD_SHELL,
  TK_INSET_BOX,
} from './tokenSuiteUi';
import { ct } from '../commerce/commerceTradeI18n';

export interface AssetBridgeHistoryCardProps {
  data: AssetBridgeHistoryCardData;
}

const PAGE_SIZE = 5;

function statePill(state: AssetBridgeState): { label: string; cls: string } {
  switch (state) {
    case 'completed':
      return { label: ct('Arrived', '已到账'), cls: 'bg-[#0f9d68]/[0.13] text-[#0f9d68] dark:text-[#34d399]' };
    case 'bridging':
    case 'signing':
      return { label: ct('In Progress', '跨链中'), cls: 'bg-sky-500/[0.14] text-sky-700 dark:text-sky-300' };
    case 'failed':
      return { label: ct('Failed', '失败'), cls: 'bg-[#dc2626]/[0.12] text-[#dc2626] dark:text-[#f87171]' };
    case 'quote':
      return { label: ct('Quote', '待确认'), cls: 'bg-amber-500/[0.14] text-[#b45309] dark:text-[#fbbf24]' };
    case 'expired':
      return { label: ct('Expired', '已过期'), cls: 'bg-slate-900/[0.06] text-[#5b6472] dark:text-[#9aa3b2]' };
    default:
      return { label: ct('Cancelled', '已取消'), cls: 'bg-slate-900/[0.06] text-[#5b6472] dark:text-[#9aa3b2]' };
  }
}

const AssetBridgeHistoryCard: React.FC<AssetBridgeHistoryCardProps> = ({ data }) => {
  const [jobs, setJobs] = useState<AssetBridgeHistoryRow[]>(data.jobs ?? []);
  const [page, setPage] = useState(0);
  const [refreshing, setRefreshing] = useState(false);

  useEffect(() => {
    setJobs(data.jobs ?? []);
  }, [data.jobs]);

  const api = typeof window !== 'undefined' ? window.electron?.assetBridge : undefined;
  const totalPages = Math.max(1, Math.ceil(jobs.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages - 1);
  const slice = jobs.slice(safePage * PAGE_SIZE, (safePage + 1) * PAGE_SIZE);

  const handleRefresh = async () => {
    if (!api?.list || refreshing) return;
    setRefreshing(true);
    try {
      const res = await api.list({ metabotId: data.metabotId, limit: 20 });
      if (res.ok && Array.isArray(res.jobs)) {
        setJobs(
          res.jobs.map((j) => ({
            jobId: j.jobId,
            scenario: j.scenario,
            sourceChain: j.sourceChain,
            targetChain: j.targetChain,
            symbol: j.symbol,
            targetSymbol: j.targetSymbol,
            amountDisplay: j.amountDisplay,
            state: j.state,
            ...(j.sourceTxid ? { sourceTxid: j.sourceTxid } : {}),
            ...(j.targetTxid ? { targetTxid: j.targetTxid } : {}),
            updatedAt: j.updatedAt,
          })),
        );
      }
    } finally {
      setRefreshing(false);
    }
  };

  return (
    <div data-asset-bridge-card="history" className={TK_CARD_SHELL}>
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2.5">
          <SuiteTokenAvatar symbol="HST" chain="mvc" glyphOverride="⇄" />
          <div className="min-w-0">
            <div className="truncate text-[14.5px] font-bold tracking-[-0.02em]">
              {ct('Cross-Chain Bridge History', '跨链桥接记录')}
            </div>
            <div className="mt-[2px] text-[10.5px] text-[#5b6472] dark:text-[#9aa3b2] [font-variant-numeric:tabular-nums]">
              {ct(`${jobs.length} record(s)`, `共 ${jobs.length} 笔记录`)}
            </div>
          </div>
        </div>
        {api?.list && (
          <button
            type="button"
            disabled={refreshing}
            onClick={() => void handleRefresh()}
            title={ct('Refresh bridge history', '刷新桥接记录')}
            className="grid h-6 w-6 place-items-center rounded-[7px] border border-slate-900/[0.08] bg-white text-[#5b6472] transition hover:text-[#1f2329] disabled:opacity-50 dark:border-white/[0.1] dark:bg-white/[0.06] dark:text-[#9aa3b2]"
          >
            <ArrowPathIcon className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin' : ''}`} />
          </button>
        )}
      </div>

      {slice.length === 0 ? (
        <div className={`mt-[10px] text-center text-[12px] text-[#5b6472] dark:text-[#9aa3b2] ${TK_INSET_BOX}`}>
          {ct('No cross-chain bridge transfers yet.', '暂无跨链桥接记录。')}
        </div>
      ) : (
        <div className="mt-[10px] space-y-[6px] [font-variant-numeric:tabular-nums]">
          {slice.map((row) => {
            const pill = statePill(row.state);
            const txToShow = row.targetTxid || row.sourceTxid;
            return (
              <div
                key={row.jobId}
                className="rounded-[11px] border border-slate-900/[0.06] bg-[#f2f4f7] px-[10px] py-[8px] dark:border-white/[0.07] dark:bg-white/[0.045]"
              >
                <div className="flex items-center justify-between gap-2">
                  <button
                    type="button"
                    onClick={() =>
                      dispatchSuiteComposerDraft(
                        ct(`Show status of bridge job ${row.jobId}.`, `查看跨链桥接任务 ${row.jobId} 的详细进度。`),
                        { onlyIfEmpty: true },
                      )
                    }
                    className="min-w-0 truncate text-left font-mono text-[12.5px] font-bold text-[#1f2329] hover:underline dark:text-[#f4f5f8]"
                  >
                    {row.amountDisplay} {row.symbol} → {row.targetSymbol}
                  </button>
                  <span className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold ${pill.cls}`}>
                    {pill.label}
                  </span>
                </div>
                <div className="mt-[4px] flex items-center justify-between gap-2 text-[10.5px] text-[#5b6472] dark:text-[#9aa3b2]">
                  <span>
                    {row.sourceChain.toUpperCase()} → {row.targetChain.toUpperCase()}
                  </span>
                  {txToShow ? <CopyShortHashButton value={txToShow} /> : <span className="font-mono text-[10px]">{row.jobId.slice(0, 12)}…</span>}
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

export default AssetBridgeHistoryCard;
