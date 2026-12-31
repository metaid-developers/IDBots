import { useContext, useEffect, useState } from 'react';
import { OpenWorkerProcess } from '../../components/activityCenter/activityNavigation';
import type { PanelOpenDelegation } from './panelDelegationStatus';

export function usePanelDelegations(sessionId: string, live: boolean) {
  const [items, setItems] = useState<PanelOpenDelegation[]>([]);
  const openProcess = useContext(OpenWorkerProcess);
  useEffect(() => watchPanelDelegations(sessionId, live, setItems), [sessionId, live]);
  return { items, openProcess };
}

/** Refresh on dispatch/review events. Poll only visible panels, less often when no work is open. */
export function watchPanelDelegations(
  sessionId: string,
  live: boolean,
  update: (items: PanelOpenDelegation[]) => void,
) {
  const fetchOpen = window.electron?.cowork?.getStudioOpenDelegations;
  if (!fetchOpen) return;
  let stopped = false;
  let loading = false;
  let dirty = false;
  let timer: number | undefined;
  const schedule = (delay: number) => {
    window.clearTimeout(timer);
    if (!stopped && live && !document.hidden) timer = window.setTimeout(load, delay);
  };
  const invalidate = () => {
    if (loading) dirty = true;
    else schedule(250);
  };
  async function load() {
    if (stopped || (live && document.hidden)) return;
    loading = true;
    dirty = false;
    let pollMs = 15_000;
    try {
      const result = await fetchOpen(sessionId);
      if (result?.success && !result.delegations?.length && unsubscribe) pollMs = 60_000;
      if (!stopped) update(result?.success ? result.delegations ?? [] : []);
    } catch {
      if (!stopped) update([]);
    } finally {
      loading = false;
      schedule(dirty ? 250 : pollMs);
    }
  }
  const unsubscribe = live ? window.electron.longtermTask?.onUpdate?.(({ reason }) => {
    if (/^(?:studio_(?:delegation_|supervision_|worker_settled|turn_completed|joint_acceptance)|delegation_dispatched)/.test(reason)
        || /^(?:task_(?:completed|paused|cancelled)|subtask_accepted)$/.test(reason)) invalidate();
  }) : undefined;
  void load();
  if (!live) return () => { stopped = true; };
  document.addEventListener('visibilitychange', invalidate);
  return () => {
    stopped = true;
    unsubscribe?.();
    document.removeEventListener('visibilitychange', invalidate);
    window.clearTimeout(timer);
  };
}
