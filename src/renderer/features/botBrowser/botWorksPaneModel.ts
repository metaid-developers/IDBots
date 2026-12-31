import { isWorkbenchRole, localWorkbenchScope } from '../../../main/shared/botWorksBrowserScope';
import type { CoworkSession } from '../../types/cowork';
import type { BotBrowserTabCommand, BotBrowserTabCommandResult, BotBrowserTabInfo } from './types';

export interface PaneOwner { sessionId: string; metabotId: number }
export interface LocalActor { id: number; metabot_type: string; enabled: boolean }

export function workbenchOwner(session?: CoworkSession | null, actor?: LocalActor | null): PaneOwner | null {
  const scope = localWorkbenchScope(session);
  return scope && actor?.enabled && actor.id === scope.metabotId && isWorkbenchRole(actor.metabot_type)
    ? scope : null;
}

// Reserve a direct conversation's links while its identity loads or is
// unavailable. Only a confirmed onboarding Bot retains the old link path.
export function ownsWorkbenchLinks(session?: CoworkSession | null, actor?: LocalActor | null): boolean {
  const scope = localWorkbenchScope(session);
  return !!scope && (actor?.id !== scope.metabotId || actor.metabot_type !== 'welcome');
}

export function isWorkbenchUri(uri: string) {
  return /^(?:metaid|metaapp|map|metafile|pin|preview-file|preview-metaapp):\/\/[^\s]+$/i.test(uri);
}

export interface PaneState {
  open: boolean;
  browser: boolean;
  zoom: number;
  tabs: Pick<BotBrowserTabInfo,'uri' | 'title' | 'isActive'>[];
}

export const initialPane = (): PaneState => ({open: false, browser: false, zoom: 100, tabs: []});

// Keep restore points in the renderer, never serialize a private URI into
// settings or the shared Studio tab store. Closed conversations own no frame.
export function createPaneMemory(limit = 24) {
  const cache = new Map<string, PaneState>();
  const key = (owner: PaneOwner) => JSON.stringify([owner.metabotId, owner.sessionId]);
  return {
    get(owner: PaneOwner) { return cache.get(key(owner)) ?? initialPane(); },
    set(owner: PaneOwner, state: PaneState) {
      cache.delete(key(owner));
      cache.set(key(owner), state);
      if (cache.size > limit) cache.delete(cache.keys().next().value!);
    },
  };
}

export function rememberTabs(tabs: BotBrowserTabInfo[]): PaneState['tabs'] {
  return tabs.filter(tab => !!tab.uri && isWorkbenchUri(tab.uri))
    .map(({uri, title, isActive}) => ({uri, title, isActive}));
}

// Rebind by the freshly allocated ids. Never replay an old frame's tab id.
type Control = (command: BotBrowserTabCommand) => Promise<BotBrowserTabCommandResult>;
export async function restoreTabs(tabs: PaneState['tabs'], send: Control) {
  let active: number | undefined;
  let opened = 0;
  for (const tab of tabs) {
    if (!tab.uri || !isWorkbenchUri(tab.uri)) continue;
    // Missing local files and expired sessions must never block a new open.
    const result = await send({ action: opened ? 'open-tab' : 'navigate-tab', uri: tab.uri,
      label: tab.title || undefined, activate: true, dedupe: false }).catch(() => null);
    if (!result) continue;
    opened++;
    if (tab.isActive) active = result.openedTabId ?? result.activeTab?.id;
  }
  if (active != null && opened > 1) await send({ action: 'switch-tab', tabId: active }).catch(() => null);
}

export function commandPresentation(command: BotBrowserTabCommand, shown: boolean) {
  const navigate = ['navigate-tab', 'open-tab', 'switch-tab'].includes(command.action);
  if (navigate && !command.background && command.activate !== false) return 'show';
  if (shown) return 'current';
  if (command.action === 'get-tabs' || command.action === 'get-active-tab') return 'empty';
  return 'unavailable';
}

export function clampSplit(value: number, available: number) {
  const width = Math.max(0, available - 5);
  const min = Math.min(294, width * .43);
  const max = Math.max(min, width - Math.min(340, width * .45));
  return Math.round(Math.min(max, Math.max(min, width * value)));
}
export const splitStorageKey = 'idbots.botworks.preview.width.v1';
export function initialSplit() {
  try {
    const value = Number(window.localStorage.getItem(splitStorageKey));
    if (value >= .15 && value <= .85) return value;
  } catch { /* Storage is optional. */ }
  return .53;
}
