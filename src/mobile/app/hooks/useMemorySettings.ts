import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { t } from '../../i18n';
import type { CoworkChannelAPI } from '../../bridge/types';
import { getMobileElectron, hasAppBridge } from '../appBridge';

type CoworkConfig = NonNullable<Awaited<ReturnType<CoworkChannelAPI['getConfig']>>['config']>;
export type MobileMemorySetting = 'memoryEnabled' | 'memoryImplicitUpdateEnabled' | 'memoryLlmJudgeEnabled';
type MemoryConfig = Pick<CoworkConfig, MobileMemorySetting>;

const MEMORY_FRESH_MS = 10_000;

interface MemorySettingsStoreSnapshot {
  config: MemoryConfig | null;
  loading: boolean;
  error: string | null;
}

let memorySnapshot: MemorySettingsStoreSnapshot = {
  config: null,
  loading: true,
  error: null,
};
let lastMemoryFetchedAt = 0;
let memoryInFlight: Promise<void> | null = null;
const memoryListeners = new Set<() => void>();

function patchMemory(partial: Partial<MemorySettingsStoreSnapshot>): void {
  memorySnapshot = { ...memorySnapshot, ...partial };
  for (const listener of memoryListeners) listener();
}

function getMemorySnapshot(): MemorySettingsStoreSnapshot {
  return memorySnapshot;
}

function subscribeMemory(listener: () => void): () => void {
  memoryListeners.add(listener);
  return () => {
    memoryListeners.delete(listener);
  };
}

async function fetchMemorySettings(options: { force?: boolean } = {}): Promise<void> {
  if (!hasAppBridge()) {
    patchMemory({ loading: false });
    return;
  }
  if (!options.force && memorySnapshot.config && Date.now() - lastMemoryFetchedAt < MEMORY_FRESH_MS) {
    return;
  }
  if (memoryInFlight && !options.force) return memoryInFlight;
  if (!memorySnapshot.config) {
    patchMemory({ loading: true });
  }
  const run = (async () => {
    try {
      const result = await getMobileElectron().cowork.getConfig();
      if (!result?.success || !result.config) throw new Error('cowork config unavailable');
      lastMemoryFetchedAt = Date.now();
      patchMemory({
        config: {
          memoryEnabled: result.config.memoryEnabled,
          memoryImplicitUpdateEnabled: result.config.memoryImplicitUpdateEnabled,
          memoryLlmJudgeEnabled: result.config.memoryLlmJudgeEnabled,
        },
        error: null,
        loading: false,
      });
    } catch {
      patchMemory({ error: t('mobile.me.memoryLoadFailed'), loading: false });
    }
  })();
  memoryInFlight = run;
  try {
    await run;
  } finally {
    if (memoryInFlight === run) memoryInFlight = null;
  }
}

export function useMemorySettings(): {
  config: MemoryConfig | null;
  loading: boolean;
  saving: MobileMemorySetting | null;
  saved: boolean;
  error: string | null;
  setEnabled: (field: MobileMemorySetting, enabled: boolean) => Promise<boolean>;
  reload: () => Promise<void>;
} {
  const store = useSyncExternalStore(subscribeMemory, getMemorySnapshot, getMemorySnapshot);
  const [saving, setSaving] = useState<MobileMemorySetting | null>(null);
  const [saved, setSaved] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const reload = useCallback(async () => {
    setSaveError(null);
    await fetchMemorySettings({ force: true });
  }, []);

  useEffect(() => {
    void fetchMemorySettings({ force: false });
  }, []);

  const setEnabled = useCallback(async (field: MobileMemorySetting, enabled: boolean) => {
    setSaving(field);
    setSaved(false);
    setSaveError(null);
    try {
      const result = await getMobileElectron().cowork.setConfig({ [field]: enabled });
      if (!result?.success) throw new Error(result?.error || 'memory setting rejected');
      const confirmed = await getMobileElectron().cowork.getConfig();
      if (!confirmed?.success || !confirmed.config || confirmed.config[field] !== enabled) {
        throw new Error('memory setting readback mismatch');
      }
      lastMemoryFetchedAt = Date.now();
      patchMemory({
        config: {
          memoryEnabled: confirmed.config.memoryEnabled,
          memoryImplicitUpdateEnabled: confirmed.config.memoryImplicitUpdateEnabled,
          memoryLlmJudgeEnabled: confirmed.config.memoryLlmJudgeEnabled,
        },
        error: null,
        loading: false,
      });
      setSaved(true);
      return true;
    } catch {
      setSaveError(t('mobile.me.memorySaveFailed'));
      return false;
    } finally {
      setSaving(null);
    }
  }, []);

  return {
    config: store.config,
    loading: store.loading,
    saving,
    saved,
    error: saveError ?? store.error,
    setEnabled,
    reload,
  };
}
