import { useState } from 'react';
import { ClockIcon, ShieldCheckIcon, XMarkIcon } from '@heroicons/react/24/outline';
import type { CoworkPermissionRequest, CoworkPermissionResult } from '../../types/cowork';
import { ct } from '../commerce/commerceTradeI18n';
import { describeOrderbookApproval, orderbookApprovalResult } from './orderbookApproval';
import { usePermissionCountdown } from './permissionCountdown';

const secondary = 'text-claude-textSecondary dark:text-claude-darkTextSecondary';

export function OrderbookDeadline({ seconds }: { seconds: number | null }) {
  if (seconds === null) return null;
  return (
    <span className="inline-flex shrink-0 items-center gap-1 text-xs font-medium tabular-nums text-amber-700 dark:text-amber-300">
      <ClockIcon className="h-3.5 w-3.5" />
      {seconds ? ct(`${seconds}s left`, `剩余 ${seconds} 秒`) : ct('Expired', '已过期')}
    </span>
  );
}

// The same request can move between Studio, Home, mobile sheet, and a dialog during an IPC round trip.
const inFlight = new Set<string>();

export interface OrderbookApprovalCardViewProps {
  permission: CoworkPermissionRequest;
  source?: string;
  onClose?: () => void;
  onRespond: (requestId: string, result: CoworkPermissionResult) => Promise<boolean>;
  hidden?: boolean;
}

/**
 * Pure, Redux-free Orderbook V3 owner-review card shared by Desktop (Studio /
 * Home / ReviewDialog) and Cloud Mobile (`ChatScreen` `PermissionSheet`).
 * Enforces structured trade-field completeness, click-time expiry check, and
 * explicit allow/deny answer binding.
 */
export function OrderbookApprovalCardView({
  permission,
  source,
  onClose,
  onRespond,
  hidden = false,
}: OrderbookApprovalCardViewProps) {
  const trade = describeOrderbookApproval(permission);
  const [responding, setResponding] = useState(false);
  const [failed, setFailed] = useState(false);
  const seconds = usePermissionCountdown(permission.expiresAt);
  const expired = seconds === 0;
  const { requestId } = permission;
  if (hidden) return null;

  const respond = async (approve: boolean) => {
    if (responding || inFlight.has(requestId)) return;
    const result = approve
      ? orderbookApprovalResult(permission)
      : { behavior: 'deny' as const, message: 'Permission denied' };
    if (!result) return;
    inFlight.add(requestId);
    setResponding(true);
    setFailed(false);
    try {
      if (!(await onRespond(requestId, result))) setFailed(true);
    } catch {
      setFailed(true);
    } finally {
      inFlight.delete(requestId);
      setResponding(false);
    }
  };

  const timeoutHint = expired
    ? ct('Approval expired. Request a new quote.', '确认已过期，请重新获取报价。')
    : trade.placesOrder
      ? ct('No order will be placed on timeout.', '超时不下单。')
      : ct('No action on timeout.', '超时不执行。');

  return (
    <section
      data-orderbook-approval={requestId}
      aria-label={ct('Review trade', '核对交易')}
      className={`shrink-0 overflow-y-auto overscroll-contain rounded-xl border border-claude-border bg-claude-surface text-xs text-claude-text shadow-sm [overflow-wrap:anywhere] dark:border-claude-darkBorder dark:bg-claude-darkSurface dark:text-claude-darkText ${onClose ? 'max-h-[85vh]' : 'max-h-[58vh]'}`}
    >
      <div className="space-y-1 px-3 pb-2 pt-3">
        <div className="flex items-center gap-1.5">
          <ShieldCheckIcon className="h-4 w-4 shrink-0 text-claude-accent" />
          <span className={`min-w-0 flex-1 font-medium ${secondary}`}>
            MVC Orderbook {trade.pair && `· ${trade.pair}`}
          </span>
          <OrderbookDeadline seconds={seconds} />
          {onClose && (
            <button
              type="button"
              onClick={onClose}
              aria-label={ct('Close', '关闭')}
              className="rounded p-1 hover:bg-claude-surfaceHover dark:hover:bg-claude-darkSurfaceHover"
            >
              <XMarkIcon className="h-4 w-4" />
            </button>
          )}
        </div>
        {source && <p className={secondary}>{source}</p>}
        {trade.liveNotice && <p className="font-medium text-amber-700 dark:text-amber-300">{trade.liveNotice}</p>}
        <h3 className="text-base font-semibold tabular-nums">{trade.heading}</h3>
      </div>
      <dl className="space-y-1.5 px-3 pb-2">
        {trade.rows.map(({ label, text, primary }) => (
          <div key={label} className="flex items-baseline justify-between gap-2">
            <dt className={`max-w-[48%] shrink-0 ${primary ? 'font-medium' : secondary}`}>{label}</dt>
            <dd className={`min-w-0 select-text text-right tabular-nums ${primary ? 'font-semibold' : 'font-medium'}`}>{text}</dd>
          </div>
        ))}
      </dl>
      {trade.note && <p className={`px-3 pb-2 ${secondary}`}>{trade.note}</p>}
      {trade.question && (
        <details className={`px-3 pb-2 ${secondary}`}>
          <summary className="cursor-pointer">{ct('Original request', '原始确认内容')}</summary>
          <p className="mt-1 select-text whitespace-pre-wrap leading-5">{trade.question}</p>
        </details>
      )}
      <div className="space-y-2 border-t border-claude-border/70 px-3 py-2.5 dark:border-claude-darkBorder/70">
        {!trade.valid ? (
          <p role="alert">{ct('Incomplete details. Cancel and request a new quote.', '交易信息不完整，请取消并重新获取报价。')}</p>
        ) : (
          <p className={secondary}>{timeoutHint}</p>
        )}
        {failed && <p role="alert" className="text-red-600 dark:text-red-300">{ct('Response failed. Please retry.', '未能提交答复，请重试。')}</p>}
        <div className="flex gap-2">
          <button
            type="button"
            className="flex-1 rounded-lg border border-claude-border px-2 py-2 font-medium hover:bg-claude-surfaceHover disabled:opacity-50 dark:border-claude-darkBorder dark:hover:bg-claude-darkSurfaceHover"
            disabled={responding}
            onClick={() => void respond(false)}
          >
            {ct('Cancel', '取消')}
          </button>
          <button
            type="button"
            className="btn-idchat-primary-filled flex-[1.6] px-2 py-2 text-xs font-semibold disabled:cursor-not-allowed disabled:opacity-50"
            disabled={!trade.valid || expired || responding}
            onClick={() => void respond(true)}
          >
            {responding ? ct('Sending…', '提交中…') : trade.confirm}
          </button>
        </div>
      </div>
    </section>
  );
}
