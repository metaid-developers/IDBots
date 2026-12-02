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
    const result = await getMobileElectron().notification.markRead([eventId]);
    if (!result?.success) return false;
    const readAt = Date.now();
    patchNotif({
      items: notifSnapshot.items.map((item) => item.eventId === eventId ? { ...item, readAt } : item),
      unreadCount: Math.max(0, notifSnapshot.unreadCount - 1),
    });
    return true;
  }, []);

  const markAllRead = useCallback(async (): Promise<boolean> => {
    const category = filter === 'all' || filter === 'unread' ? undefined : filter;
    const result = await getMobileElectron().notification.markAllRead(category);
    if (!result?.success) return false;
    await reload();
    return true;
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

export function useNotificationUnreadCount(resyncCounter = 0): number {
  const store = useSyncExternalStore(subscribeNotif, getNotifSnapshot, getNotifSnapshot);
  useEffect(() => {
    if (!hasAppBridge()) return undefined;
    let active = true;
    const reload = async (allowBootstrap: boolean) => {
      if (allowBootstrap && resyncCounter === 0 && hasPendingOrFreshBootstrapSnapshot()) {
        const bootstrap = await awaitInitialBootstrapSnapshot();
        if (!active) return;
        if (typeof bootstrap?.unreadNotificationCount === 'number') {
          patchNotif({ unreadCount: bootstrap.unreadNotificationCount });
          return;
        }
      }
      const result = await getMobileElectron().notification.getUnreadCount();
      if (active && result?.success && typeof result.count === 'number') {
        patchNotif({ unreadCount: result.count });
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

export function useNotificationReadThrough(sessionId: string | null, active: boolean): void {
  useEffect(() => {
    if (!sessionId || !active || !hasAppBridge()) return undefined;
    const reconcile = async () => {
      const result = await getMobileElectron().notification.list({ category: 'work', unreadOnly: true, limit: 100 });
      if (!result?.success || !Array.isArray(result.items)) return;
      const eventIds = result.items
        .filter((item) => item.target.kind === 'session' && item.target.sessionId === sessionId)
        .map((item) => item.eventId);
      if (eventIds.length > 0) await getMobileElectron().notification.markRead(eventIds);
    };
    void reconcile();
    const off = getMobileElectron().notification.onChanged(() => void reconcile());
    return off;
  }, [sessionId, active]);
}

export type NotificationsController = ReturnType<typeof useNotifications>;
