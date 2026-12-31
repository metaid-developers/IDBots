import { createContext, useContext, useLayoutEffect, useRef } from 'react';
import type { BotInternetPane } from './types';

export type CatalogId = Extract<BotInternetPane, 'metaapps' | 'myBots'>;

// Only passive browsing state travels between visits. In particular, leaving
// a directory unmounts all edit/confirmation dialogs and their subscriptions.
export interface CatalogTab {
  id: CatalogId;
  position: {
    scrollTop?: number;
    query?: string;
    filter?: 'all' | 'active' | 'sync';
    section?: 'chainCommunity' | 'myApps' | 'local';
    cursor?: string;
    history?: string[];
    seen?: Map<string, string[]>;
  };
}

export function openCatalog(tabs: CatalogTab[], pane: BotInternetPane): CatalogTab[] {
  if (pane !== 'myBots' && pane !== 'metaapps') return tabs;
  if (tabs.some(tab => tab.id === pane)) return tabs;
  return [...tabs, { id: pane, position: {} }];
}

export function closeCatalog(tabs: CatalogTab[], pane: BotInternetPane, id: CatalogId) {
  const index = tabs.findIndex(tab => tab.id === id);
  if (index < 0) return { tabs, pane };
  const remaining = tabs.filter(tab => tab.id !== id);
  // The browser destination remembers the last selected Stage / Browser view.
  const next: BotInternetPane = pane === id
    ? (remaining[index] ?? remaining[index - 1])?.id ?? 'browser'
    : pane;
  return { tabs: remaining, pane: next };
}

export const StudioCatalogContext = createContext<CatalogTab | null>(null);

export function useCatalogPosition() {
  const position = useContext(StudioCatalogContext)?.position;
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const node = ref.current;
    if (!position || !node) return;
    const top = position.scrollTop ?? 0;
    let observer: ResizeObserver | undefined;
    // The directory may only have a loader when it mounts. Restore when
    // its list arrives, without overriding a subsequent user scroll.
    const stop = () => {
      observer?.disconnect();
      observer = undefined;
    };
    const restore = () => {
      if (node.scrollHeight - node.clientHeight < top) return;
      node.scrollTop = top;
      stop();
    };
    if (top && node.firstElementChild) {
      observer = new ResizeObserver(restore);
      observer.observe(node.firstElementChild);
      restore();
      node.addEventListener('scroll', stop, { once: true });
    }
    return () => {
      if (!observer) position.scrollTop = node.scrollTop;
      stop();
      node.removeEventListener('scroll', stop);
    };
  }, [position]);
  return { ref, embedded: !!position };
}
