import React, { createContext, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useSelector } from 'react-redux';
import { ArrowRightIcon, ShieldCheckIcon } from '@heroicons/react/24/outline';
import { coworkService } from '../../services/cowork';
import type { RootState } from '../../store';
import type { CoworkPermissionRequest } from '../../types/cowork';
import { ct } from '../commerce/commerceTradeI18n';
import {
  describeOrderbookApproval, isOrderbookApproval, openOrderbookApproval,
  REVIEW_ORDERBOOK_APPROVAL, studioOrderbookApproval,
} from './orderbookApproval';
import { usePermissionCountdown } from './permissionCountdown';
import { OrderbookApprovalCardView, OrderbookDeadline } from './OrderbookApprovalCardView';

const ApprovalSeats = createContext({
  studioSessionId: null as string | null,
  studioRequestId: null as string | null,
  setStudioRequestId: (_id: string | null) => {},
  dialogRequestId: null as string | null,
});

export const useOrderbookApprovalSeats = () => useContext(ApprovalSeats);

/** A catalog keeps the browser mounted, but its pending trade belongs in the corner. */
export function visibleStudioApprovalSession(sessionId: string | null, view: {
  isBrowserPaneVisible: boolean;
  isSidebarCollapsed: boolean;
  isOverlayActive: boolean;
}): string | null {
  return view.isBrowserPaneVisible && !view.isSidebarCollapsed && !view.isOverlayActive ? sessionId : null;
}

/** Only the panel knows whether its history is covering the composer. Report its actual request before paint. */
export function useStudioOrderbookApproval(sessionId: string | null, historyOpen: boolean) {
  const { studioSessionId, setStudioRequestId, dialogRequestId } = useOrderbookApprovalSeats();
  const approval = useSelector((state: RootState) => studioOrderbookApproval(
    state.cowork.pendingPermissions, sessionId === studioSessionId ? sessionId : null, historyOpen,
  ));
  const requestId = approval?.requestId ?? null;
  useLayoutEffect(() => {
    setStudioRequestId(requestId);
    return () => setStudioRequestId(null);
  }, [requestId, setStudioRequestId]);
  return requestId !== dialogRequestId ? approval : undefined;
}

export function OrderbookApprovalProvider({ studioSessionId, children }: React.PropsWithChildren<{
  studioSessionId: string | null;
}>) {
  const [studioRequestId, setStudioRequestId] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selected = useSelector((state: RootState) => state.cowork.pendingPermissions.find(
    (entry) => entry.requestId === selectedId && isOrderbookApproval(entry),
  ));
  useEffect(() => {
    const review = (event: CustomEvent<{ requestId: string }>) => setSelectedId(event.detail?.requestId ?? null);
    window.addEventListener(REVIEW_ORDERBOOK_APPROVAL, review);
    return () => window.removeEventListener(REVIEW_ORDERBOOK_APPROVAL, review);
  }, []);
  useEffect(() => {
    if (selectedId && !selected) setSelectedId(null);
  }, [selectedId, selected]);
  return (
    <ApprovalSeats.Provider value={{ studioSessionId, studioRequestId, setStudioRequestId, dialogRequestId: selected?.requestId ?? null }}>
      {children}
      {selected && <ReviewDialog key={selected.requestId} permission={selected} onClose={() => setSelectedId(null)} />}
    </ApprovalSeats.Provider>
  );
}

function ReviewDialog({ permission, onClose }: { permission: CoworkPermissionRequest; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const session = useSelector((state: RootState) => state.cowork.sessions.find((item) => item.id === permission.sessionId));
  useLayoutEffect(() => {
    const dialog = ref.current;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return (
    <dialog
      ref={ref}
      aria-label={ct('Review trade', '核对交易')}
      className="m-auto w-[min(28rem,calc(100vw-2rem))] rounded-xl bg-transparent p-0 shadow-elevated backdrop:bg-black/30"
      onCancel={onClose}
    >
      <OrderbookApprovalCard
        permission={permission}
        source={[session?.metabotName, session?.title].filter(Boolean).join(' · ') || permission.sessionId}
        onClose={onClose}
      />
    </dialog>
  );
}

const secondary = 'text-claude-textSecondary dark:text-claude-darkTextSecondary';

/** Background notifications deliberately have no approval action or session navigation. */
export function OrderbookApprovalReminder({ permission, sessionTitle }: {
  permission: CoworkPermissionRequest; sessionTitle: string | null;
}) {
  const trade = describeOrderbookApproval(permission);
  const seconds = usePermissionCountdown(permission.expiresAt);
  return (
    <div className="space-y-2 p-3 text-xs text-claude-text dark:text-claude-darkText">
      <div className="flex items-center justify-between gap-2">
        <span className="flex min-w-0 items-center gap-1.5 font-semibold">
          <ShieldCheckIcon className="h-4 w-4 shrink-0 text-claude-accent" />
          {ct('Review trade', '待确认交易')}
        </span>
        <OrderbookDeadline seconds={seconds} />
      </div>
      <p className="text-sm font-medium [overflow-wrap:anywhere]">{[trade.heading, trade.pair].filter(Boolean).join(' · ')}</p>
      {sessionTitle && <p className={`truncate ${secondary}`}>{sessionTitle}</p>}
      <button
        type="button"
        onClick={() => openOrderbookApproval(permission.requestId)}
        className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg border border-claude-border py-2 font-medium text-claude-accent hover:bg-claude-surfaceHover dark:border-claude-darkBorder dark:hover:bg-claude-darkSurfaceHover"
      >
        {ct('View trade details', '查看交易详情')} <ArrowRightIcon className="h-3.5 w-3.5" />
      </button>
    </div>
  );
}

export function OrderbookApprovalCard({ permission, source, onClose }: {
  permission: CoworkPermissionRequest;
  source?: string;
  onClose?: () => void;
}) {
  const { dialogRequestId } = useOrderbookApprovalSeats();
  return (
    <OrderbookApprovalCardView
      permission={permission}
      source={source}
      onClose={onClose}
      hidden={!onClose && permission.requestId === dialogRequestId}
      onRespond={(requestId, result) => coworkService.respondToPermission(requestId, result)}
    />
  );
}
