import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { AgentNotification, AgentNotificationCategory } from '@/types/notification';
import { getMobileElectron, hasAppBridge } from '../appBridge';
import {
  awaitInitialBootstrapSnapshot,
  hasPendingOrFreshBootstrapSnapshot,
} from '../services/bootstrapSnapshot';
import { t } from '../../i18n';

export type NotificationFilter = 'unread' | 'all' | AgentNotificationCategory;

interface NotificationStoreSnapshot {
  items: AgentNotification[];
  unreadCount: number;
  hasLoaded: boolean;
}

let notifSnapshot: NotificationStoreSnapshot = {
  items: [],
  unreadCount: 0,
  hasLoaded: false,
};
const notifListeners = new Set<() => void>();

function patchNotif(partial: Partial<NotificationStoreSnapshot>): void {
  notifSnapshot = { ...notifSnapshot, ...partial };
  for (const listener of notifListeners) listener();
}

function getNotifSnapshot(): NotificationStoreSnapshot {
  return notifSnapshot;
}

function subscribeNotif(listener: () => void): () => void {
  notifListeners.add(listener);
  return () => {
    notifListeners.delete(listener);
  };
}

export function useNotifications(resyncCounter = 0) {
  const store = useSyncExternalStore(subscribeNotif, getNotifSnapshot, getNotifSnapshot);
  const [filter, setFilter] = useState<NotificationFilter>('unread');
  const [loading, setLoading] = useState(() => !notifSnapshot.hasLoaded);
  const [error, setError] = useState<string | null>(null);
  const requestRef = useRef(0);

  const reload = useCallback(async () => {
    if (!hasAppBridge()) {
      setLoading(false);
      return;
    }
    const request = ++requestRef.current;
    setError(null);
    try {
      const api = getMobileElectron().notification;
      const [listResult, countResult] = await Promise.all([
        api.list({ limit: 100 }),
        api.getUnreadCount(),
      ]);
      if (request !== requestRef.current) return;
      if (!listResult?.success || !Array.isArray(listResult.items)) throw new Error(listResult?.error ?? t('mobile.notifications.loadFailed'));
      if (!countResult?.success || typeof countResult.count !== 'number') throw new Error(countResult?.error ?? t('mobile.notifications.loadFailed'));
      patchNotif({
        items: listResult.items,
        unreadCount: countResult.count,
        hasLoaded: true,
      });
    } catch (cause) {
      if (request === requestRef.current) setError(cause instanceof Error ? cause.message : t('mobile.notifications.loadFailed'));
    } finally {
      if (request === requestRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void reload();
    if (!hasAppBridge()) return undefined;
    const off = getMobileElectron().notification.onChanged(() => void reload());
    return () => {
      requestRef.current += 1;
      off();
    };
  }, [reload, resyncCounter]);

  const markRead = useCallback(async (eventId: string): Promise<boolean> => {
    if (!hasAppBridge()) return false;
    try {
      const result = await getMobileElectron().notification.markRead([eventId]);
      if (!result?.success) return false;
      const readAt = Date.now();
      const wasUnread = notifSnapshot.items.some((item) => item.eventId === eventId && item.readAt === null);
      patchNotif({
        items: notifSnapshot.items.map((item) => item.eventId === eventId ? { ...item, readAt } : item),
        unreadCount: wasUnread ? Math.max(0, notifSnapshot.unreadCount - 1) : notifSnapshot.unreadCount,
      });
      return true;
    } catch {
      return false;
    }
  }, []);

  const markAllRead = useCallback(async (): Promise<boolean> => {
    if (!hasAppBridge()) return false;
    const category = filter === 'all' || filter === 'unread' ? undefined : filter;
    try {
      const result = await getMobileElectron().notification.markAllRead(category);
      if (!result?.success) {
        setError(result?.error ?? t('mobile.notifications.loadFailed'));
        return false;
      }
      await reload();
      return true;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('mobile.notifications.loadFailed'));
      return false;
    }
  }, [filter, reload]);

  const visibleItems = useMemo(() => store.items.filter((item) => {
    if (filter === 'unread') return item.readAt === null;
    if (filter === 'all') return true;
    return item.category === filter;
  }), [filter, store.items]);

  return {
    items: store.items,
    visibleItems,
    unreadCount: store.unreadCount,
    filter,
    setFilter,
    loading,
    error,
    reload,
    markRead,
    markAllRead,
  };
}

export async function safeFetchUnreadNotificationCount(deps: {
  allowBootstrap: boolean;
  hasBootstrapSnapshot: () => boolean;
  awaitBootstrapSnapshot: () => Promise<{ unreadNotificationCount?: number } | null | undefined>;
  getUnreadCount: () => Promise<{ success?: boolean; count?: number } | null | undefined>;
}): Promise<number | null> {
  try {
    if (deps.allowBootstrap && deps.hasBootstrapSnapshot()) {
      const bootstrap = await deps.awaitBootstrapSnapshot();
      if (typeof bootstrap?.unreadNotificationCount === 'number') {
        return bootstrap.unreadNotificationCount;
      }
    }
    const result = await deps.getUnreadCount();
    if (result?.success && typeof result.count === 'number') {
      return result.count;
    }
  } catch {
    // Transient gateway disconnect; next resync or change event will refresh the badge.
  }
  return null;
}

export async function safeReconcileSessionNotifications(
  sessionId: string,
  api: {
    list: (input: { category: 'work'; unreadOnly: true; limit: number }) => Promise<{ success?: boolean; items?: AgentNotification[] } | null | undefined>;
    markRead: (eventIds: string[]) => Promise<unknown>;
  },
): Promise<number> {
  try {
    const result = await api.list({ category: 'work', unreadOnly: true, limit: 100 });
    if (!result?.success || !Array.isArray(result.items)) return 0;
    const eventIds = result.items
      .filter((item) => item.target.kind === 'session' && item.target.sessionId === sessionId)
      .map((item) => item.eventId);
    if (eventIds.length === 0) return 0;
    await api.markRead(eventIds);
    return eventIds.length;
  } catch {
    // Best-effort read-through; retries on reconnect or next notification change.
    return 0;
  }
}

export function useNotificationUnreadCount(resyncCounter = 0): number {
  const store = useSyncExternalStore(subscribeNotif, getNotifSnapshot, getNotifSnapshot);
  useEffect(() => {
    if (!hasAppBridge()) return undefined;
    let active = true;
    const reload = async (allowBootstrap: boolean) => {
      const count = await safeFetchUnreadNotificationCount({
        allowBootstrap: allowBootstrap && resyncCounter === 0,
        hasBootstrapSnapshot: hasPendingOrFreshBootstrapSnapshot,
        awaitBootstrapSnapshot: awaitInitialBootstrapSnapshot,
        getUnreadCount: () => getMobileElectron().notification.getUnreadCount(),
      });
      if (active && count !== null) {
        patchNotif({ unreadCount: count });
      }
    };
    void reload(true);
    const off = getMobileElectron().notification.onChanged(() => void reload(false));
    return () => {
      active = false;
      off();
    };
  }, [resyncCounter]);
  return store.unreadCount;
}

export function useNotificationReadThrough(sessionId: string | null, active: boolean, resyncCounter = 0): void {
  useEffect(() => {
    if (!sessionId || !active || !hasAppBridge()) return undefined;
    let mounted = true;
    const reconcile = async () => {
      if (!mounted) return;
      await safeReconcileSessionNotifications(sessionId, getMobileElectron().notification);
    };
    void reconcile();
    const off = getMobileElectron().notification.onChanged(() => void reconcile());
    return () => {
      mounted = false;
      off();
    };
  }, [sessionId, active, resyncCounter]);
}

export type NotificationsController = ReturnType<typeof useNotifications>;
