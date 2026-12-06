import { useCallback, useEffect, useState } from 'react';
import { configService } from '../services/config';
import { localStore } from '../services/store';
import { CONFIG_KEYS } from '../config';
import { DEFAULT_COWORK_PERMISSION_MODE, type CoworkPermissionMode } from '../types/cowork';

/** The persisted global conversation permission mode, or the out-of-box default. */
export function readConversationPermissionMode(): CoworkPermissionMode {
  return configService.getConfig().coworkPermissionMode ?? DEFAULT_COWORK_PERMISSION_MODE;
}

/**
 * The global conversation permission mode — the app_config value Settings >
 * General and the home composer chip both show and edit, and every new
 * conversation (UI start, scheduled task, orchestrator turn, IM chat) starts
 * under.
 *
 * The value is re-read on every `store:changed` for app_config, whoever wrote
 * it: this renderer, another window, or a main-side mid-session switch. A
 * mount-time snapshot alone left the two mounted surfaces out of step — a
 * stale composer chip then started the next session in the old mode and
 * `cowork:session:start` wrote that straight back over the user's new choice.
 *
 * Returns `[mode, save, saving]`; `save` updates optimistically, rolls back
 * when the write did not land, and resolves to whether it persisted.
 */
export function useConversationPermissionMode(): [
  CoworkPermissionMode,
  (mode: CoworkPermissionMode) => Promise<boolean>,
  boolean,
] {
  const [mode, setMode] = useState<CoworkPermissionMode>(readConversationPermissionMode);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    const adopt = () => setMode(readConversationPermissionMode());
    // The config may not have finished loading when this surface mounted.
    // init() is the canonical loader — unlike reloadFromStore() it applies the
    // config-shape migrations — so an early snapshot can never skip them and
    // get persisted back by a later write.
    void configService.init().then(adopt).catch(() => undefined);
    // Every writer of app_config (this renderer, another window, a main-side
    // mid-session switch) broadcasts store:changed; App.tsx follows it with the
    // same reload, so both surfaces read the row that is actually stored.
    return localStore.onChanged(({ key }) => {
      if (key !== CONFIG_KEYS.APP_CONFIG) return;
      void configService.reloadFromStore().then(adopt).catch(() => undefined);
    });
  }, []);

  const save = useCallback(async (next: CoworkPermissionMode): Promise<boolean> => {
    const previous = readConversationPermissionMode();
    setMode(next);
    setSaving(true);
    try {
      await configService.updateConfig({ coworkPermissionMode: next });
      // updateConfig drops the write (without throwing) while the stored
      // app_config is unreadable; never show a mode that is not persisted.
      const persisted = configService.getConfig().coworkPermissionMode === next;
      if (!persisted) setMode(previous);
      return persisted;
    } catch (error) {
      setMode(previous);
      throw error;
    } finally {
      setSaving(false);
    }
  }, []);

  return [mode, save, saving];
}
