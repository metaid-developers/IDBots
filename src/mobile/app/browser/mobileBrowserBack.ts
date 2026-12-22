/**
 * Android system-Back routing for the mobile Browser tab.
 *
 * The Browser runs in a same-origin srcDoc iframe hosting the Agent Browser UI.
 * Its own surface stack (open overlays, tab history, start page) must be popped
 * before the app-level root Back leaves the Browser tab. Without this, opening
 * a MetaApp and pressing system Back jumped straight to Chat while the MetaApp
 * stayed open in the Browser tab, so the MetaApp could never be exited.
 */

export type MobileBrowserBackAction = 'close-overlay' | 'go-back' | 'show-welcome' | 'leave-browser';

export interface MobileBrowserBackSnapshot {
  /** A menu, panel, drawer or modal inside the Browser UI is open. */
  overlayOpen: boolean;
  /** The active browser tab has an earlier entry in its own history stack. */
  canGoBack: boolean;
  /** The active tab is showing a resource (or a resolve error), not the start page. */
  hasResource: boolean;
}

export function resolveMobileBrowserBack(snapshot: MobileBrowserBackSnapshot): MobileBrowserBackAction {
  if (snapshot.overlayOpen) return 'close-overlay';
  if (snapshot.canGoBack) return 'go-back';
  if (snapshot.hasResource) return 'show-welcome';
  return 'leave-browser';
}

/** The subset of the same-origin Browser shell window this module reads/calls. */
export interface MobileBrowserShellWindow {
  state?: {
    tabsPanelOpen?: boolean;
    menuOpen?: boolean;
    ownerPanelOpen?: boolean;
    actorPanelOpen?: boolean;
    appPanelOpen?: boolean;
    drawerOpen?: boolean;
    inspectorOpen?: boolean;
    reloadPopoverOpen?: boolean;
    tabContextMenuTabId?: number | string | null;
    historyIndex?: number;
    current?: unknown;
    status?: string;
  };
  closeTabsPanel?: () => void;
  closeBrowserMenu?: () => void;
  closeOwnerPanel?: () => void;
  closeStandaloneActorPanel?: () => void;
  closeAppPanel?: () => void;
  closeDrawer?: () => void;
  closeInspector?: () => void;
  closeReloadPopover?: () => void;
  closeTabContextMenu?: () => void;
  closeModal?: () => void;
  goBack?: () => unknown;
  navigateTo?: (uri: string) => unknown;
  document?: {
    querySelector?: (selector: string) => unknown;
  };
}

function callQuietly(fn: (() => void) | undefined): void {
  try {
    if (typeof fn === 'function') fn();
  } catch {
    // Best-effort overlay dismissal; Back is consumed either way.
  }
}

export function readMobileBrowserBackSnapshot(shell: MobileBrowserShellWindow): MobileBrowserBackSnapshot {
  const state = shell.state ?? {};
  const modalOpen = Boolean(shell.document?.querySelector?.('[data-browser-modal-root]:not([hidden])'));
  const reloadPopoverOpen = Boolean(shell.document?.querySelector?.('[data-browser-reload-popover]:not([hidden])'));
  const overlayOpen = Boolean(
    state.tabsPanelOpen
      || state.menuOpen
      || state.ownerPanelOpen
      || state.actorPanelOpen
      || state.appPanelOpen
      || state.drawerOpen
      || state.inspectorOpen
      || state.reloadPopoverOpen
      || reloadPopoverOpen
      || state.tabContextMenuTabId
      || modalOpen,
  );
  const historyIndex = typeof state.historyIndex === 'number' ? state.historyIndex : 0;
  const hasResource = state.current != null || state.status === 'error' || state.status === 'loading';
  return {
    overlayOpen,
    canGoBack: historyIndex > 0,
    hasResource,
  };
}

/**
 * Handle one Android Back press inside the Browser tab.
 * Returns true when the Browser consumed it; false lets the root handler move
 * to Chat (the Browser is already on its start page with nothing open).
 */
export function applyMobileBrowserBack(shell: MobileBrowserShellWindow): boolean {
  const action = resolveMobileBrowserBack(readMobileBrowserBackSnapshot(shell));
  if (action === 'leave-browser') return false;
  if (action === 'close-overlay') {
    callQuietly(shell.closeTabsPanel);
    callQuietly(shell.closeBrowserMenu);
    callQuietly(shell.closeOwnerPanel);
    callQuietly(shell.closeStandaloneActorPanel);
    callQuietly(shell.closeAppPanel);
    callQuietly(shell.closeDrawer);
    callQuietly(shell.closeInspector);
    callQuietly(shell.closeReloadPopover);
    callQuietly(shell.closeTabContextMenu);
    callQuietly(shell.closeModal);
    return true;
  }
  if (action === 'go-back') {
    if (typeof shell.goBack !== 'function') return false;
    try {
      shell.goBack();
    } catch {
      return false;
    }
    return true;
  }
  if (typeof shell.navigateTo !== 'function') return false;
  try {
    // Empty URI resolves to the Welcome start page (see resolveUri).
    shell.navigateTo('');
  } catch {
    return false;
  }
  return true;
}
