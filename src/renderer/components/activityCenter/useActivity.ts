import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useSelector } from 'react-redux';
import type { RootState } from '../../store';
import type { ActivitySnapshot, CenterMode } from '../../types/activityCenter';
import { workerTarget, type ProcessTarget } from './processLedger';

type TaskSource = {
  scope: 'schedule' | 'local' | 'host' | 'guest' | 'meta';
  id?: string;
  action?: 'create';
  request: number;
};

export function useActivity(enabled: boolean) {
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
  useEffect(() => {
    if (!enabled || !window.electron.activityCenter) return;
    let timer: ReturnType<typeof setTimeout>;
    const invalidate = () => {
      clearTimeout(timer);
      timer = setTimeout(refresh, 250);
    };
    void refresh();
    const offTasks = window.electron.longtermTask.onUpdate(invalidate);
    const offEvents = window.electron.notification.onChanged(event => {
      invalidate();
      const { eventId } = event;
      if (mode === 'notification' || !eventId.startsWith('scheduled:') || !document.hasFocus()) return;
      // Only announce a fresh foreground delivery. Do not steal focus,
      // mark the notice read, or insert anything into the Studio transcript.
      void window.electron.notification.get(eventId).then(({item}) => {
        if (item?.type !== 'scheduled.reminder' || item.readAt != null || !document.hasFocus()) return;
        window.dispatchEvent(new CustomEvent('app:showToast', {detail:item.title + ' · ' + item.body}));
      }).catch(() => { /* The persistent card remains available. */ });
    });
    const offHost = window.electron.groupTask?.onStatusChanged?.(invalidate);
    const offCheckpoints = window.electron.groupTask?.onCheckpointChanged?.(invalidate);
    const offMeta = mode && window.electron.metatask?.onUpdate?.(invalidate);
    const offSchedules = mode && window.electron.scheduledTasks?.onStatusUpdate?.(invalidate);
    const offRuns = mode && window.electron.scheduledTasks?.onRunUpdate?.(invalidate);
    const cowork = window.electron.cowork;
    const offReply = (mode || hasPending)
      ? cowork?.onStreamMessage?.(({message}) => { if (message.type === 'user') invalidate(); })
      : undefined;
    // A running Twin can temporarily suppress the last recovery reminder.
    // Refresh on turn end even when the badge reached zero mid-turn.
    const offComplete = cowork?.onStreamComplete?.(invalidate);
    const offError = cowork?.onStreamError?.(invalidate);
    const poll = setInterval(() => { if (!document.hidden) void refresh(); },
      processing ? 2500 : mode === 'process' ? 5000 : mode ? 12000 : 60000);
    window.addEventListener('focus', invalidate);
    return () => {
      request.current++;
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
      clearInterval(poll);
      window.removeEventListener('focus', invalidate);
    };
  }, [enabled, mode, processing, hasPending, refresh, taskTarget, processTarget]);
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
    mode, setMode, toggle, snapshot, count, processingCount, reminderCount, error, refresh };
}
