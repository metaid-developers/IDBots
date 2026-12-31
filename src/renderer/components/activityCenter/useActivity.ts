import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from 'react';
import { useSelector } from 'react-redux';
import type { RootState } from '../../store';
import type { CoworkPermissionRequest } from '../../types/cowork';
import { describeOrderbookApproval, isOrderbookApproval } from '../cowork/orderbookApproval';
import type { ActivityRow } from './model';
import type { ActivitySnapshot, CenterMode } from '../../types/activityCenter';
import { workerTarget, type ProcessTarget } from './processLedger';

type TaskSource = {
  scope: 'schedule' | 'local' | 'host' | 'guest' | 'meta';
  id?: string;
  action?: 'create';
  request: number;
};

/** No historical notifications, transcript text, wallet addresses or approval payloads. */
export function liveTradeReviews(pending: readonly CoworkPermissionRequest[], now = Date.now()) {
  const links = new Map<string, NonNullable<ActivityRow['approval']>>();
  for (const permission of pending) {
    const { requestId, expiresAt } = permission;
    if (!requestId || !isOrderbookApproval(permission) || permission.timeoutDefault !== 'deny'
      || !Number.isFinite(expiresAt) || expiresAt <= now || links.has(requestId)) continue;
    const { heading, pair } = describeOrderbookApproval(permission);
    links.set(requestId, { requestId, expiresAt, title:[heading,pair].filter(Boolean).join(' · ') });
  }
  return [...links.values()].sort((a,b) => a.expiresAt - b.expiresAt);
}

function useTradeReviews(enabled: boolean) {
  const pending = useSelector((s: RootState) => s.cowork.pendingPermissions);
  const [revision, expire] = useReducer((n: number) => n + 1, 0);
  const reviews = useMemo(() => enabled ? liveTradeReviews(pending) : [], [enabled, pending, revision]);
  const deadline = reviews[0]?.expiresAt;
  useEffect(() => {
    if (deadline == null) return;
    // Drop the badge on deadline even if the renderer missed a resolution event.
    const timer = setTimeout(expire, Math.min(60_000, Math.max(0, deadline - Date.now())));
    window.addEventListener('focus', expire);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('focus', expire);
    };
  }, [deadline, revision]);
  return reviews;
}

export function useActivity(enabled: boolean) {
  const tradeReviews = useTradeReviews(enabled);
  // Permission cards need the task label even if no center has been opened
  // yet. Use the existing snapshot only while such a card is outstanding.
  const processPrompt = useSelector((state: RootState) =>
    state.cowork.pendingPermissions.some(item => 'permissionSurface' in item && item.permissionSurface === 'process'));
  const [mode, setMode] = useState<CenterMode | null>(null);
  const [source,setSource] = useState<TaskSource | null>(null);
  const sequence = useRef(0);
  // Global shortcuts and foreground alerts must see the active surface before paint.
  useLayoutEffect(() => {
    if (!mode) return;
    const { dataset } = document.body;
    dataset.activityCenterMode = mode;
    if (mode === 'notification') dataset.notificationCenterOpen = 'true';
    return () => {
      delete dataset.activityCenterMode;
      delete dataset.notificationCenterOpen;
    };
  }, [mode]);
  const [processTarget, setProcessTarget] = useState<ProcessTarget | null>(null);
  const openProcess = useCallback((target: ProcessTarget) => {
    setSource(null);
    setTaskTarget('');
    setProcessTarget(target);
    setMode('process');
  }, []);
  const openWorkerProcess = useCallback((sessionId: string, attemptId?:string) => {
    openProcess(workerTarget(sessionId,attemptId));
  },[openProcess]);
  const [snapshot, setSnapshot] = useState<ActivitySnapshot | null>(null);
  const [taskTarget, setTaskTarget] = useState('');
  const openTaskTarget = useCallback((key: string, center: CenterMode) => {
    if (center === 'process') return openProcess({kind:'parent',key});
    setSource(null);
    setSnapshot(null);
    setProcessTarget(null);
    setTaskTarget(key);
    setMode(center);
  }, [openProcess]);
  const openSource = useCallback((scope:TaskSource['scope'],id?:string,action?:'create') => {
    setTaskTarget('');
    setProcessTarget(null);
    setMode('task');
    setSource({scope,id,action,request:++sequence.current});
  }, []);
  const [count, setCount] = useState(0);
  const [reminderCount,setReminderCount] = useState(0);
  const [processingCount, setProcessingCount] = useState(0);
  const [error, setError] = useState('');
  const request = useRef(0);
  const refresh = useCallback(async () => {
    const api = window.electron.activityCenter;
    if (!enabled || !api) return;
    const token = ++request.current;
    try {
      if (mode || processPrompt) {
        const result = await api.snapshot();
        if (token !== request.current) return;
        if (result.success === false) throw new Error(result.error);
        setSnapshot(result.data);
        setReminderCount(result.data.reminders?.filter(r => r.unread).length ?? 0);
        setProcessingCount(result.data.processes.reduce((sum,p) =>
          sum + p.decisions.filter(d => d.replyState === 'processing').length, 0));
        setCount(result.data.processes.reduce((sum,p) => sum + p.decisions.length + Number(!!p.blocker), 0));
      } else {
        const result = await api.count();
        if (token !== request.current) return;
        if (result.success === false) throw new Error(result.error);
        setCount(result.data);
        setReminderCount(result.reminders ?? 0);
        setProcessingCount(result.processing ?? 0);
      }
      setError('');
    } catch (e) {
      if (token === request.current) setError(e instanceof Error ? e.message : String(e));
    }
  }, [enabled, mode, processPrompt]);

  const processing = processingCount > 0;
  const hasPending = count > 0;
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const hasPendingRef = useRef(hasPending);
  hasPendingRef.current = hasPending;

  // Trigger a refresh only when the surface enablement, active center mode, or
  // process-prompt state actually changes — not when count/processing flips
  // from a completed refresh or when selecting rows inside the center.
  useEffect(() => {
    if (!enabled || !window.electron?.activityCenter) return;
    void refresh();
    return () => {
      request.current++;
    };
  }, [enabled, mode, processPrompt, refresh]);

  // Keep IPC subscriptions stable for the lifetime of `enabled` so count /
  // processing / selection flips never tear down and re-register 10 listeners
  // or trigger duplicate back-to-back snapshot reads.
  useEffect(() => {
    if (!enabled || !window.electron?.activityCenter) return;
    let timer: ReturnType<typeof setTimeout>;
    const invalidate = () => {
      clearTimeout(timer);
      timer = setTimeout(() => { void refreshRef.current(); }, 250);
    };
    const offTasks = window.electron.longtermTask.onUpdate(invalidate);
    const offEvents = window.electron.notification.onChanged(event => {
      invalidate();
      const { eventId } = event;
      if (modeRef.current === 'notification' || !eventId.startsWith('scheduled:') || !document.hasFocus()) return;
      // Only announce a fresh foreground delivery. Do not steal focus,
      // mark the notice read, or insert anything into the Studio transcript.
      void window.electron.notification.get(eventId).then(({item}) => {
        if (item?.type !== 'scheduled.reminder' || item.readAt != null || !document.hasFocus()) return;
        window.dispatchEvent(new CustomEvent('app:showToast', {detail:item.title + ' · ' + item.body}));
      }).catch(() => { /* The persistent card remains available. */ });
    });
    const offHost = window.electron.groupTask?.onStatusChanged?.(invalidate);
    const offCheckpoints = window.electron.groupTask?.onCheckpointChanged?.(invalidate);
    const offMeta = window.electron.metatask?.onUpdate?.(() => { if (modeRef.current) invalidate(); });
    const offSchedules = window.electron.scheduledTasks?.onStatusUpdate?.(() => { if (modeRef.current) invalidate(); });
    const offRuns = window.electron.scheduledTasks?.onRunUpdate?.(() => { if (modeRef.current) invalidate(); });
    const cowork = window.electron.cowork;
    const offReply = cowork?.onStreamMessage?.(({message}) => {
      if ((modeRef.current || hasPendingRef.current) && message.type === 'user') invalidate();
    });
    // A running Twin can temporarily suppress the last recovery reminder.
    // Refresh on turn end even when the badge reached zero mid-turn.
    const offComplete = cowork?.onStreamComplete?.(invalidate);
    const offError = cowork?.onStreamError?.(invalidate);
    window.addEventListener('focus', invalidate);
    return () => {
      offTasks();
      offEvents();
      offHost?.();
      offCheckpoints?.();
      offMeta?.();
      offSchedules?.();
      offRuns?.();
      offReply?.();
      offComplete?.();
      offError?.();
      clearTimeout(timer);
      window.removeEventListener('focus', invalidate);
    };
  }, [enabled]);

  // Adaptive polling interval lives in its own effect so changing cadence does
  // not re-subscribe IPC listeners or fire an extra immediate snapshot.
  const pollIntervalMs = processing ? 2500 : mode === 'process' ? 5000 : mode ? 12000 : 60000;
  useEffect(() => {
    if (!enabled || !window.electron?.activityCenter) return;
    const poll = setInterval(() => {
      if (!document.hidden) void refreshRef.current();
    }, pollIntervalMs);
    return () => clearInterval(poll);
  }, [enabled, pollIntervalMs]);
  const toggle = (target: CenterMode) => {
    setProcessTarget(null);
    setTaskTarget('');
    setSource(null);
    setMode(active => active === target ? null : target);
  };
  useEffect(() => {
    if (mode !== 'process') setProcessTarget(null);
    if (mode !== 'task') setSource(null);
    if (!mode) setTaskTarget('');
  }, [mode]);
  return { openWorkerProcess, processTarget, openProcess, taskTarget, setTaskTarget, openTaskTarget, source, setSource, openSource,
    mode, setMode, toggle, snapshot, tradeReviews, count:count + tradeReviews.length, processingCount, reminderCount, error, refresh };
}
