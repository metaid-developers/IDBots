import type { BotBrowserTabCommand, BotBrowserTabCommandResult, BotBrowserTabInfo } from './types';

/**
 * Studio owns the stage. The existing main-process projector still expects a
 * numeric frame handle and a renderer envelope. Neither is an ABC tab: browser
 * lists, selection, navigation, history and close never see these handles.
 */
type StageOwner = { botId?: number | null; sessionId?: string | null };
type StageFrame = { id: number; key: string; uri: string; url: string; ready: boolean };
type StudioState = {
  mode: 'stage' | 'browser';
  // Whether the user has a Browser workspace open, independent of which
  // view is active or which ABC page is selected behind the scenes.
  browserOpen: boolean;
  enabled: boolean;
  frames: readonly StageFrame[];
  selectedId: number | null;
  sessionId: string | null;
  error: boolean;
};

const ownerKey = (owner: StageOwner): string =>
  owner.botId != null && Number.isInteger(owner.botId) && owner.botId > 0
    ? 'bot:' + owner.botId
    : owner.sessionId ? 'session:' + owner.sessionId : 'draft';

function previewPath(uri: string): string {
  if (!/^preview-metaapp:\/\/(?:localhost)?\//.test(uri) || /[?#\\]/.test(uri)) return '';
  try {
    const path = decodeURIComponent(uri.replace(/^preview-metaapp:\/\/(?:localhost)?/, ''));
    if (/[\\\x00-\x1f]/.test(path) || path.split('/').includes('..')) return '';
    return path;
  } catch {
    return '';
  }
}

const persistent = (path: string) => /\/live-stage\/[^/]+\/stage\.html$/.test(path);
const legacy = (path: string) => /\/reports\/live-stage-[^/]+\.html$/.test(path);
const genesis = (path: string) => /\/reports\/genesis-[^/]+\.html$/.test(path);

export function isStudioStageUri(uri: string): boolean {
  const path = previewPath(uri);
  return persistent(path) || legacy(path) || genesis(path);
}

export function stageReportAllowed(stageUri: string, uri: string, turnId: unknown): boolean {
  const path = previewPath(stageUri);
  const report = previewPath(uri);
  if (!report || report === path || isStudioStageUri(uri)) return false;
  if (persistent(path)) return true;
  return legacy(path) && typeof turnId === 'string' && !!turnId && !turnId.includes('/')
    && path.endsWith('/live-stage-' + turnId + '.html')
    && report.startsWith(path.slice(0, path.lastIndexOf('/') + 1));
}

type StageMessage =
  | { type: 'open-report'; uri: string }
  | { type: 'stage-interaction'; entry: { requestId: string; token: string; behavior: 'allow' | 'deny'; answers?: unknown; skip?: unknown } };

export function readStageMessage(data: unknown, stageUri: string): StageMessage | null {
  if (!data || typeof data !== 'object') return null;
  const message = data as Record<string, unknown>;
  if (message.source !== 'idbots-live-stage') return null;
  if (message.type === 'open-report' && typeof message.uri === 'string'
    && stageReportAllowed(stageUri, message.uri, message.turnId)) {
    return { type: 'open-report', uri: message.uri };
  }
  if (message.type !== 'stage-interaction' || !message.entry || typeof message.entry !== 'object') return null;
  const { requestId, token, behavior, answers, skip } = message.entry as Record<string, unknown>;
  if (typeof requestId !== 'string' || !requestId || typeof token !== 'string' || !token
    || (behavior !== 'allow' && behavior !== 'deny')) return null;
  return { type: 'stage-interaction', entry: { requestId, token, behavior, answers, skip } };
}

async function resolveStage(uri: string): Promise<string> {
  const result = await window.electron.botBrowser.resolveResource({ uri });
  const renderer = result.ok && result.data.renderer;
  if (!renderer || renderer.type !== 'html-iframe' || !renderer.url) {
    throw new Error('Studio could not resolve its Live Stage.');
  }
  return renderer.url;
}

function localFrameUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(parsed.hostname)
      && !parsed.username && !parsed.password && !parsed.search && !parsed.hash
      && /^\/browser-cache\/metaapp-preview\/local-preview-[\w-]+\//.test(parsed.pathname);
  } catch {
    return false;
  }
}

export function selectedGenesisUri(state: StudioState): string | undefined {
  const selected = state.frames.find(frame => frame.id === state.selectedId);
  return selected && genesis(previewPath(selected.uri)) ? selected.uri : undefined;
}

export function canShowStage(state: StudioState): boolean {
  return state.enabled || !!selectedGenesisUri(state);
}

export function isStudioBrowserVisible(state: StudioState, paneVisible: boolean): boolean {
  return paneVisible && state.mode === 'browser';
}

export function visibleStageSession(state: StudioState, visible: boolean, sessionId: string | null) {
  return visible && state.mode === 'stage' && !state.error && state.sessionId === sessionId
    && state.frames.some(frame => frame.id === state.selectedId && frame.ready) ? sessionId : null;
}

export function createStudioStageHost(resolve: (uri: string) => Promise<string> = resolveStage) {
  let state: StudioState = {
    mode: 'stage', browserOpen: false, enabled: true, frames: [], selectedId: null, sessionId: null, error: false,
  };
  const listeners = new Set<() => void>();
  const pending = new Map<string, Promise<StageFrame>>();
  // Dedicated handles travel on role:'stage' IPC only.
  let nextId = Number.MAX_SAFE_INTEGER;
  let selection = 0;
  let viewRevision = 0;
  const update = (change: Partial<StudioState>) => {
    state = { ...state, ...change };
    listeners.forEach(listener => listener());
  };
  const find = (key: string) => state.frames.find(frame => frame.key === key);
  const info = (frame: StageFrame): BotBrowserTabInfo => ({
    id: frame.id, uri: frame.uri, title: 'Live Stage',
    isActive: state.mode === 'stage' && frame.id === state.selectedId && !state.error,
  });

  const materialize = async (key: string, uri: string) => {
    if (!isStudioStageUri(uri)) throw new Error('Invalid Studio stage entry.');
    const url = await resolve(uri);
    if (!localFrameUrl(url)) throw new Error('Invalid local stage renderer.');
    return { key, id: nextId--, uri, url, ready: false };
  };

  const ensure = async (
    owner: StageOwner, uri: string, options: { select: boolean; activate: boolean },
  ): Promise<BotBrowserTabInfo> => {
    const key = ownerKey(owner);
    const revision = options.select ? ++selection : selection;
    const view = viewRevision;
    const old = find(key);
    let frame = old;
    // A foreign background chapter cannot retarget the selected frame while
    // leaving its session owner attached to another conversation's document.
    if (!options.select && old && old.id === state.selectedId && old.uri !== uri
      && owner.sessionId !== state.sessionId) {
      throw new Error("A background session cannot replace another session's selected Studio Stage.");
    }
    if (!frame || frame.uri !== uri) {
      const requestKey = JSON.stringify([key, uri]);
      const request = pending.get(requestKey) ?? materialize(key, uri);
      pending.set(requestKey, request);
      try {
        frame = await request;
      } catch (error) {
        if (options.select && selection === revision) update({ error: true, selectedId: null, sessionId: null });
        throw error;
      } finally {
        if (pending.get(requestKey) === request) pending.delete(requestKey);
      }
      if (find(key) !== old && find(key)?.id !== frame.id) throw new Error('Stage entry changed.');
    }
    const select = options.select && selection === revision;
    const replaceSelected = !!old && old.id === state.selectedId && frame !== old;
    if (frame !== find(key) || select) {
      // A not-yet-identified draft has no durable owner. Once a concrete
      // Twin takes over, release that temporary canvas and its GPU resources.
      const frames = [...state.frames.filter(entry => entry.key !== key
        && !(select && key !== 'draft' && entry.key === 'draft')), frame];
      // Keep the visible Twin warm even when several background Bots project.
      if (frames.length > 8) frames.splice(frames.findIndex(entry => entry.id !== state.selectedId), 1);
      update({
        frames,
        ...(select || replaceSelected ? { selectedId: frame.id, error: false } : {}),
        ...(select ? { sessionId: owner.sessionId ?? null } : {}),
        ...(select && !state.enabled && !genesis(previewPath(uri)) ? { mode: 'browser' }
          : select && options.activate && view === viewRevision ? { mode: 'stage' } : {}),
      });
    }
    return info(frame);
  };

  const result = (owner: StageOwner, action: BotBrowserTabCommand['action']): BotBrowserTabCommandResult => {
    const frame = find(ownerKey(owner));
    const sessionTab = frame ? info(frame) : null;
    // Chapters can reuse one Twin's frame. A background chapter does not
    // own the visible scene and must not report its result as announced.
    if (sessionTab && owner.sessionId && owner.sessionId !== state.sessionId) sessionTab.isActive = false;
    return {
      action, tabs: [], sessionTab, activeTab: sessionTab?.isActive ? sessionTab : null,
      ...(frame && (action === 'open-tab' || action === 'navigate-tab') ? { openedTabId: frame.id } : {}),
    };
  };

  return {
    getSnapshot: () => state,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    ensure,
    result,
    setEnabled: (enabled: boolean) => {
      if (state.enabled === enabled) return;
      update({ enabled, mode: canShowStage({ ...state, enabled }) ? 'stage' : 'browser' });
    },
    showBrowser: () => {
      viewRevision++;
      if (state.mode !== 'browser' || !state.browserOpen) update({ mode: 'browser', browserOpen: true });
    },
    closeBrowser: () => {
      if (!canShowStage(state)) return;
      viewRevision++;
      update({ mode: 'stage', browserOpen: false });
    },
    showStage: () => {
      viewRevision++;
      if (state.mode !== 'stage' && canShowStage(state)) update({ mode: 'stage' });
    },
    // React can remount the iframe while this store survives. The old
    // document consumed its patch, the new one only has the template.
    // Request redelivery only for the selected Twin's persistent document.
    ready: (id: number): string | null => {
      const frame = state.frames.find(entry => entry.id === id);
      if (!frame) return null;
      if (!frame.ready) {
        update({ frames: state.frames.map(entry => entry.id === id ? { ...entry, ready: true } : entry) });
        return null;
      }
      return state.enabled && id === state.selectedId && persistent(previewPath(frame.uri))
        ? state.sessionId : null;
    },
    failed: (id: number) => {
      update({
        frames: state.frames.filter(frame => frame.id !== id),
        ...(id === state.selectedId ? { error: true, selectedId: null, sessionId: null } : {}),
      });
    },
    frameInfo: async (command: BotBrowserTabCommand): Promise<BotBrowserTabCommandResult> => {
      if (command.action !== 'get-tab-info' || !command.background || command.role !== 'stage') {
        throw new Error('Only background frame lookup is available for Studio.');
      }
      // React may not have mounted the iframe when main delivers the first
      // patch. Wait for its load (or removal) without blocking the tab queue.
      // Main's bounded recovery still applies if the document never loads.
      const lookup = () => state.frames.find(entry => entry.id === command.tabId);
      if (lookup()?.ready === false) {
        await new Promise<void>(resolve => {
          const finish = () => {
            clearTimeout(timeout);
            listeners.delete(check);
            resolve();
          };
          const check = () => { if (lookup()?.ready !== false) finish(); };
          const timeout = setTimeout(finish, 1500);
          listeners.add(check);
        });
      }
      const frame = lookup();
      return {
        action: command.action, tabs: [], activeTab: null,
        info: frame ? { ...info(frame), current: { renderer: { type: 'html-iframe', url: frame.url } } } : null,
      };
    },
  };
}

export type StudioStageHost = ReturnType<typeof createStudioStageHost>;
export const studioStageHost = createStudioStageHost();
