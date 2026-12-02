import { useCallback, useEffect, useRef, useState } from 'react';
import type { ScheduledTask, ScheduledTaskInput, ScheduledTaskRun, Schedule } from '../../bridge/types';
import { getMobileElectron } from '../appBridge';
import { t } from '../../i18n';
import type { OpenWorkSession } from './useWorkActivity';

export interface ScheduledTaskDraft {
  name: string;
  prompt: string;
  schedule: Schedule;
}

export function buildScheduledTaskCreateInput(
  draft: ScheduledTaskDraft,
  twinMetabotId: number | null,
  workingDirectory: string,
): ScheduledTaskInput | null {
  if (twinMetabotId === null || !Number.isInteger(twinMetabotId) || twinMetabotId <= 0) return null;
  return {
    name: draft.name,
    description: '',
    prompt: draft.prompt,
    schedule: draft.schedule,
    workingDirectory: workingDirectory.trim(),
    systemPrompt: '',
    executionMode: 'auto',
    metabotId: twinMetabotId,
    memoryAccess: 'none',
    expiresAt: null,
    notifyPlatforms: [],
    enabled: true,
  };
}

type ScheduledRunWithName = ScheduledTaskRun & { taskName?: string };
type TaskAction = 'save' | 'toggle' | 'run' | 'stop' | 'delete';
type TaskResult = {
  success?: boolean;
  error?: string;
  task?: ScheduledTask;
  result?: boolean;
};

interface ScheduledTasksOptions {
  twinMetabotId: number | null;
  onOpenSession: OpenWorkSession;
  resyncCounter?: number;
  onChanged?: () => void;
  /** Defer fetching global run history until the History view or a run deep link needs it. */
  loadHistory?: boolean;
}

let cachedScheduledTasks: ScheduledTask[] = [];
let hasLoadedScheduledTasks = false;
let cachedAllScheduledRuns: ScheduledRunWithName[] = [];
let hasLoadedAllScheduledRuns = false;
let cachedRunsByTask: Record<string, ScheduledTaskRun[]> = {};

function errorText(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

export function useScheduledTasks({
  twinMetabotId,
  onOpenSession,
  resyncCounter = 0,
  onChanged,
  loadHistory = true,
}: ScheduledTasksOptions) {
  const [tasks, setTasks] = useState<ScheduledTask[]>(() => cachedScheduledTasks);
  const [loading, setLoading] = useState(() => !hasLoadedScheduledTasks);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [pending, setPending] = useState<Record<string, TaskAction>>({});
  const [runsByTask, setRunsByTask] = useState<Record<string, ScheduledTaskRun[]>>(() => cachedRunsByTask);
  const [allRuns, setAllRuns] = useState<ScheduledRunWithName[]>(() => cachedAllScheduledRuns);
  const [allRunsLoading, setAllRunsLoading] = useState(() => !hasLoadedAllScheduledRuns);
  const [allRunsError, setAllRunsError] = useState<string | null>(null);
  const [historyErrors, setHistoryErrors] = useState<Record<string, string>>({});
  const [historyLoading, setHistoryLoading] = useState<Record<string, boolean>>({});
  const loadedRunsRef = useRef<Set<string>>(new Set(Object.keys(cachedRunsByTask)));
  const requestRef = useRef(0);
  const historyRequestsRef = useRef(new Map<string, number>());
  const allRunsRequestRef = useRef(0);
  const pendingRef = useRef<Record<string, TaskAction>>({});

  const reload = useCallback(async (): Promise<boolean> => {
    const request = ++requestRef.current;
    try {
      const result = await getMobileElectron().scheduledTasks.list();
      if (request !== requestRef.current) return false;
      if (!result?.success || !Array.isArray(result.tasks)) {
        setLoadError(result?.error ?? t('mobile.tasks.loadFailed'));
        return false;
      }
      cachedScheduledTasks = result.tasks;
      hasLoadedScheduledTasks = true;
      setTasks(result.tasks);
      setLoadError(null);
      return true;
    } catch (error) {
      if (request === requestRef.current) {
        setLoadError(errorText(error, t('mobile.tasks.loadFailed')));
      }
      return false;
    } finally {
      if (request === requestRef.current) setLoading(false);
    }
  }, []);

  const loadRuns = useCallback(async (taskId: string): Promise<boolean> => {
    const request = (historyRequestsRef.current.get(taskId) ?? 0) + 1;
    historyRequestsRef.current.set(taskId, request);
    setHistoryLoading((previous) => ({ ...previous, [taskId]: true }));
    try {
      const result = await getMobileElectron().scheduledTasks.listRuns(taskId, 20);
      if (historyRequestsRef.current.get(taskId) !== request) return false;
      if (!result?.success || !Array.isArray(result.runs)) {
        setHistoryErrors((previous) => ({ ...previous, [taskId]: result?.error ?? t('mobile.tasks.historyFailed') }));
        return false;
      }
      loadedRunsRef.current.add(taskId);
      cachedRunsByTask = { ...cachedRunsByTask, [taskId]: result.runs };
      setRunsByTask((previous) => ({ ...previous, [taskId]: result.runs }));
      setHistoryErrors((previous) => {
        const next = { ...previous };
        delete next[taskId];
        return next;
      });
      return true;
    } catch (error) {
      if (historyRequestsRef.current.get(taskId) === request) {
        setHistoryErrors((previous) => ({ ...previous, [taskId]: errorText(error, t('mobile.tasks.historyFailed')) }));
      }
      return false;
    } finally {
      if (historyRequestsRef.current.get(taskId) === request) {
        setHistoryLoading((previous) => ({ ...previous, [taskId]: false }));
      }
    }
  }, []);

  const loadAllRuns = useCallback(async (): Promise<boolean> => {
    const request = ++allRunsRequestRef.current;
    if (!hasLoadedAllScheduledRuns) setAllRunsLoading(true);
    try {
      const result = await getMobileElectron().scheduledTasks.listAllRuns(50, 0);
      if (request !== allRunsRequestRef.current) return false;
      if (!result?.success || !Array.isArray(result.runs)) {
        setAllRunsError(result?.error ?? t('mobile.tasks.historyFailed'));
        return false;
      }
      cachedAllScheduledRuns = result.runs;
      hasLoadedAllScheduledRuns = true;
      setAllRuns(result.runs);
      setAllRunsError(null);
      return true;
    } catch (error) {
      if (request === allRunsRequestRef.current) setAllRunsError(errorText(error, t('mobile.tasks.historyFailed')));
      return false;
    } finally {
      if (request === allRunsRequestRef.current) setAllRunsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!loadHistory) return;
    void loadAllRuns();
  }, [loadAllRuns, loadHistory, resyncCounter]);

  useEffect(() => {
    void reload();
    const api = getMobileElectron().scheduledTasks;
    const offStatus = api.onStatusUpdate(({ taskId, state }: { taskId: string; state: ScheduledTask['state'] }) => {
      setTasks((previous) => previous.map((task) => (task.id === taskId ? { ...task, state: { ...state } } : task)));
    });
    const offRun = api.onRunUpdate(({ run }: { run: ScheduledTaskRun }) => {
      setAllRuns((previous) => {
        const index = previous.findIndex((entry) => entry.id === run.id);
        if (index < 0) return [{ ...run }, ...previous].slice(0, 50);
        return previous.map((entry) => entry.id === run.id ? { ...entry, ...run } : entry);
      });
      setRunsByTask((previous) => {
        if (!loadedRunsRef.current.has(run.taskId)) return previous;
        const runs = previous[run.taskId] ?? [];
        const index = runs.findIndex((entry) => entry.id === run.id);
        const nextRuns = index >= 0
          ? runs.map((entry) => (entry.id === run.id ? { ...run } : entry))
          : [{ ...run }, ...runs];
        return { ...previous, [run.taskId]: nextRuns };
      });
      if (run.status === 'skipped') return;
      // Receipt tiering (desktop 2026-11-18): map terminal tiers onto the
      // coarse task state — normal exit (completed / completed_empty) is
      // success, abnormal exit (crashed / timeout) is error.
      const lastStatus: 'running' | 'success' | 'error'
        = run.status === 'running'
          ? 'running'
          : run.status === 'success' || run.status === 'completed' || run.status === 'completed_empty'
            ? 'success'
            : 'error';
      setTasks((previous) => previous.map((task) => {
        if (task.id !== run.taskId) return task;
        return {
          ...task,
          state: {
            ...task.state,
            lastStatus,
            lastRunAtMs: run.finishedAt ? Date.parse(run.finishedAt) : task.state.lastRunAtMs,
            lastError: run.error,
            runningAtMs: run.status === 'running' ? Date.parse(run.startedAt) : null,
          },
        };
      }));
    });
    return () => {
      requestRef.current += 1;
      offStatus();
      offRun();
    };
  }, [reload, resyncCounter]);

  const perform = useCallback(async (
    key: string,
    action: TaskAction,
    invoke: () => Promise<TaskResult>,
  ): Promise<TaskResult | null> => {
    if (pendingRef.current[key]) return null;
    pendingRef.current = { ...pendingRef.current, [key]: action };
    setPending(pendingRef.current);
    setErrors((previous) => {
      const next = { ...previous };
      delete next[key];
      return next;
    });
    try {
      const result = await invoke();
      if (!result?.success) throw new Error(result?.error || t('mobile.tasks.actionFailed'));
      return result;
    } catch (error) {
      const message = errorText(error, t('mobile.tasks.actionFailed'));
      setErrors((previous) => ({ ...previous, [key]: message }));
      return null;
    } finally {
      const next = { ...pendingRef.current };
      delete next[key];
      pendingRef.current = next;
      setPending(next);
    }
  }, []);

  const createTask = useCallback(async (input: ScheduledTaskDraft): Promise<boolean> => {
    if (twinMetabotId === null) {
      setErrors((previous) => ({ ...previous, create: t('mobile.tasks.twinUnavailable') }));
      return false;
    }
    const api = getMobileElectron();
    const config = await api.cowork.getConfig().catch(() => null);
    const createInput = buildScheduledTaskCreateInput(
      input,
      twinMetabotId,
      config?.success ? config.config?.workingDirectory ?? '' : '',
    );
    if (!createInput) {
      setErrors((previous) => ({ ...previous, create: t('mobile.tasks.twinUnavailable') }));
      return false;
    }
    const created = await perform('create', 'save', () => api.scheduledTasks.create(createInput));
    if (!created?.task) return false;
    await reload();
    onChanged?.();
    return true;
  }, [onChanged, perform, reload, twinMetabotId]);

  const updateTask = useCallback(async (id: string, input: ScheduledTaskDraft): Promise<boolean> => {
    const updated = await perform(id, 'save', () => getMobileElectron().scheduledTasks.update(id, {
      name: input.name,
      prompt: input.prompt,
      schedule: input.schedule,
    }));
    if (!updated?.task) return false;
    cachedScheduledTasks = cachedScheduledTasks.map((task) => (task.id === id ? updated.task! : task));
    setTasks((previous) => previous.map((task) => (task.id === id ? updated.task! : task)));
    onChanged?.();
    return true;
  }, [onChanged, perform]);

  const toggleTask = useCallback(async (id: string, enabled: boolean): Promise<boolean> => {
    const updated = await perform(id, 'toggle', () => getMobileElectron().scheduledTasks.toggle(id, enabled));
    if (!updated?.task) return false;
    cachedScheduledTasks = cachedScheduledTasks.map((task) => (task.id === id ? updated.task! : task));
    setTasks((previous) => previous.map((task) => (task.id === id ? updated.task! : task)));
    onChanged?.();
    return true;
  }, [onChanged, perform]);

  const runTask = useCallback(async (id: string): Promise<boolean> => {
    const started = await perform(id, 'run', () => getMobileElectron().scheduledTasks.runManually(id));
    if (!started) return false;
    await reload();
    onChanged?.();
    return true;
  }, [onChanged, perform, reload]);

  const stopTask = useCallback(async (id: string): Promise<boolean> => {
    const stopped = await perform(id, 'stop', async () => {
      const result = await getMobileElectron().scheduledTasks.stop(id);
      if (result?.success && result.result !== true) {
        return { ...result, success: false, error: t('mobile.tasks.stopNotRunning') };
      }
      return result;
    });
    if (!stopped) return false;
    await Promise.all([reload(), loadedRunsRef.current.has(id) ? loadRuns(id) : Promise.resolve(false)]);
    onChanged?.();
    return true;
  }, [loadRuns, onChanged, perform, reload]);

  const deleteTask = useCallback(async (id: string): Promise<boolean> => {
    const deleted = await perform(id, 'delete', async () => {
      const result = await getMobileElectron().scheduledTasks.delete(id);
      if (result?.success && result.result !== true) {
        return { ...result, success: false, error: t('mobile.tasks.actionFailed') };
      }
      return result;
    });
    if (!deleted) return false;
    loadedRunsRef.current.delete(id);
    historyRequestsRef.current.delete(id);
    const nextCachedRuns = { ...cachedRunsByTask };
    delete nextCachedRuns[id];
    cachedRunsByTask = nextCachedRuns;
    setRunsByTask((previous) => {
      const next = { ...previous };
      delete next[id];
      return next;
    });
    await reload();
    onChanged?.();
    return true;
  }, [onChanged, perform, reload]);

  const openRun = useCallback(async (run: ScheduledTaskRun): Promise<boolean> => {
    try {
      const opened = run.sessionId ? await onOpenSession(run.sessionId) : false;
      if (!opened) {
        setErrors((previous) => ({ ...previous, [run.taskId]: t('mobile.activity.sessionUnavailable') }));
        return false;
      }
      return true;
    } catch (error) {
      setErrors((previous) => ({ ...previous, [run.taskId]: errorText(error, t('mobile.activity.sessionUnavailable')) }));
      return false;
    }
  }, [onOpenSession]);

  return {
    tasks,
    loading,
    loadError,
    creating: pending.create === 'save',
    createError: errors.create ?? null,
    allRuns,
    allRunsLoading,
    allRunsError,
    loadAllRuns,
    errorFor: (id: string) => errors[id] ?? null,
    pendingFor: (id: string) => pending[id] ?? null,
    historyLoadingFor: (id: string) => historyLoading[id] === true,
    historyErrorFor: (id: string) => historyErrors[id] ?? null,
    reload,
    createTask,
    updateTask,
    toggleTask,
    runTask,
    stopTask,
    deleteTask,
    openRun,
    runsFor: (taskId: string) => runsByTask[taskId] ?? [],
    loadRuns,
  };
}
