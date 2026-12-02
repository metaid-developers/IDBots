import { getNativeAdapter, type MobileNativeAdapter } from '../../native/nativeAdapter';
import type { MobileNativeLocationPermission } from '../../native/idbotsNative';
import { getMobileElectron, hasAppBridge } from '../appBridge';
import type {
  MobileLocationPublicStatus,
  MobileLocationRequestPayload,
  MobileLocationResponsePayload,
  MobileLocationUpdatePayload,
} from '../../bridge/types';

export type MobileLocationFixSource = 'native' | 'web' | 'none';

export interface MobileLocationUiSnapshot {
  enabled: boolean;
  permission: MobileNativeLocationPermission;
  source: 'native' | 'web' | 'ip' | 'none';
  hasDeviceFix: boolean;
  hasIpFallback: boolean;
  resolvedPlace: MobileLocationPublicStatus['resolvedPlace'];
  timeZone: string | null;
  capturedAt: number | null;
  updatedAt: number | null;
  canOpenSettings: boolean;
  busy: boolean;
  errorCode: 'denied' | 'unavailable' | 'timeout' | null;
}

interface AcquireFixSuccess {
  ok: true;
  source: 'native' | 'web';
  permission: 'granted';
  latitude: number;
  longitude: number;
  accuracyMeters?: number;
  capturedAt: number;
}

interface AcquireFixFailure {
  ok: false;
  reason: 'denied' | 'unavailable' | 'timeout' | 'error';
  permission: MobileNativeLocationPermission;
}

type AcquireFixResult = AcquireFixSuccess | AcquireFixFailure;

function isFixSuccess(result: AcquireFixResult): result is AcquireFixSuccess {
  return result.ok === true;
}

export interface MobileLocationCoordinatorDeps {
  adapter?: Pick<
    MobileNativeAdapter,
    'isNative' | 'getCapabilities' | 'getLocationPermission' | 'getCurrentLocation' | 'openLocationSettings' | 'onAppStateChange'
  >;
  getElectron?: () => {
    mobile?: {
      updateLocation?: (input: MobileLocationUpdatePayload) => Promise<{ success?: boolean; status?: MobileLocationPublicStatus }>;
      getLocationStatus?: () => Promise<{ success?: boolean; status?: MobileLocationPublicStatus }>;
      respondLocationRequest?: (input: MobileLocationResponsePayload) => Promise<{ success?: boolean; status?: MobileLocationPublicStatus }>;
      onLocationRequest?: (cb: (req: MobileLocationRequestPayload) => void) => () => void;
    };
  } | null;
  geolocation?: Pick<Geolocation, 'getCurrentPosition'> | null;
  queryWebPermission?: () => Promise<MobileNativeLocationPermission>;
  getTimeZone?: () => string | undefined;
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null;
  now?: () => number;
  silentRefreshIntervalMs?: number;
}

const ENABLED_STORAGE_KEY = 'idbots.mobile.location.enabled.v1';
const DEFAULT_SILENT_REFRESH_INTERVAL_MS = 15 * 60 * 1000;

function readBrowserTimeZone(): string | undefined {
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return typeof zone === 'string' && zone.trim().length > 0 ? zone.trim() : undefined;
  } catch {
    return undefined;
  }
}

function defaultStorage(): Pick<Storage, 'getItem' | 'setItem'> | null {
  try {
    return typeof window !== 'undefined' && window.localStorage ? window.localStorage : null;
  } catch {
    return null;
  }
}

function defaultGeolocation(): Pick<Geolocation, 'getCurrentPosition'> | null {
  try {
    return typeof navigator !== 'undefined' && navigator.geolocation ? navigator.geolocation : null;
  } catch {
    return null;
  }
}

async function defaultQueryWebPermission(): Promise<MobileNativeLocationPermission> {
  try {
    if (typeof navigator === 'undefined' || !navigator.geolocation) return 'unavailable';
    const perms = (navigator as { permissions?: { query?: (q: { name: string }) => Promise<{ state?: string }> } }).permissions;
    if (typeof perms?.query !== 'function') return 'prompt';
    const result = await perms.query({ name: 'geolocation' });
    if (result?.state === 'granted' || result?.state === 'denied' || result?.state === 'prompt') {
      return result.state;
    }
    return 'prompt';
  } catch {
    return typeof navigator !== 'undefined' && navigator.geolocation ? 'prompt' : 'unavailable';
  }
}

export interface MobileLocationCoordinator {
  getSnapshot(): MobileLocationUiSnapshot;
  subscribe(listener: (snapshot: MobileLocationUiSnapshot) => void): () => void;
  start(): () => void;
  syncIfNeeded(options?: { force?: boolean }): Promise<MobileLocationUiSnapshot>;
  loadStatus(): Promise<MobileLocationUiSnapshot>;
  setEnabled(enabled: boolean): Promise<MobileLocationUiSnapshot>;
  refreshNow(): Promise<MobileLocationUiSnapshot>;
  openSystemSettings(): Promise<void>;
  handleLocationRequest(request: MobileLocationRequestPayload): Promise<void>;
}

export function createMobileLocationCoordinator(
  deps: MobileLocationCoordinatorDeps = {},
): MobileLocationCoordinator {
  const storage = deps.storage !== undefined ? deps.storage : defaultStorage();
  const now = deps.now ?? (() => Date.now());
  const silentRefreshIntervalMs = deps.silentRefreshIntervalMs ?? DEFAULT_SILENT_REFRESH_INTERVAL_MS;
  const getTimeZone = deps.getTimeZone ?? readBrowserTimeZone;
  const queryWebPermission = deps.queryWebPermission ?? defaultQueryWebPermission;

  const resolveAdapter = () => {
    if (deps.adapter) return deps.adapter;
    if (typeof window === 'undefined') return null;
    try {
      return getNativeAdapter();
    } catch {
      return null;
    }
  };

  const resolveElectron = () => {
    if (deps.getElectron) return deps.getElectron();
    if (!hasAppBridge()) return null;
    try {
      return getMobileElectron();
    } catch {
      return null;
    }
  };

  const resolveGeolocation = () => {
    if (deps.geolocation !== undefined) return deps.geolocation;
    return defaultGeolocation();
  };

  const readStoredEnabled = (): boolean => {
    try {
      const saved = storage?.getItem(ENABLED_STORAGE_KEY);
      if (saved === '0' || saved === 'false') return false;
      return true;
    } catch {
      return true;
    }
  };

  const writeStoredEnabled = (enabled: boolean): void => {
    try {
      storage?.setItem(ENABLED_STORAGE_KEY, enabled ? '1' : '0');
    } catch {
      // Ignore storage quota or private-mode errors.
    }
  };

  const hasNativeLocation = (): boolean => {
    const adapter = resolveAdapter();
    return Boolean(adapter?.getCapabilities().location);
  };

  let snapshot: MobileLocationUiSnapshot = {
    enabled: readStoredEnabled(),
    permission: 'prompt',
    source: 'none',
    hasDeviceFix: false,
    hasIpFallback: false,
    resolvedPlace: null,
    timeZone: getTimeZone() ?? null,
    capturedAt: null,
    updatedAt: null,
    canOpenSettings: hasNativeLocation(),
    busy: false,
    errorCode: null,
  };

  let lastDeviceSyncAt = 0;
  let lastMetaSignature = '';
  let syncInFlight: Promise<MobileLocationUiSnapshot> | null = null;
  const listeners = new Set<(next: MobileLocationUiSnapshot) => void>();

  const emit = (patch: Partial<MobileLocationUiSnapshot>): MobileLocationUiSnapshot => {
    snapshot = {
      ...snapshot,
      ...patch,
      canOpenSettings: hasNativeLocation(),
    };
    for (const listener of listeners) {
      try {
        listener(snapshot);
      } catch {
        // Isolate subscriber errors.
      }
    }
    return snapshot;
  };

  const applyServerStatus = (status?: MobileLocationPublicStatus | null, permissionOverride?: MobileNativeLocationPermission): void => {
    if (!status) return;
    writeStoredEnabled(status.enabled);
    emit({
      enabled: status.enabled,
      permission: permissionOverride ?? status.permission,
      source: status.source,
      hasDeviceFix: status.hasDeviceFix,
      hasIpFallback: status.hasIpFallback,
      resolvedPlace: status.resolvedPlace,
      timeZone: status.timeZone ?? getTimeZone() ?? null,
      capturedAt: status.capturedAt,
      updatedAt: status.updatedAt,
    });
  };

  const checkPermission = async (): Promise<MobileNativeLocationPermission> => {
    const adapter = resolveAdapter();
    if (adapter?.getCapabilities().location) {
      try {
        return await adapter.getLocationPermission();
      } catch {
        return 'unavailable';
      }
    }
    if (resolveGeolocation()) {
      return queryWebPermission();
    }
    return 'unavailable';
  };

  const acquireWebFix = (options: {
    precise: boolean;
    timeoutMs: number;
  }): Promise<AcquireFixResult> => {
    const geo = resolveGeolocation();
    if (!geo) {
      return Promise.resolve({ ok: false, reason: 'unavailable', permission: 'unavailable' });
    }
    return new Promise<AcquireFixResult>((resolve) => {
      let settled = false;
      const done = (result: AcquireFixResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(guard);
        resolve(result);
      };
      const guard = setTimeout(() => {
        done({ ok: false, reason: 'timeout', permission: snapshot.permission });
      }, options.timeoutMs + 2_000);

      try {
        geo.getCurrentPosition(
          (position) => {
            const latitude = Number(position?.coords?.latitude);
            const longitude = Number(position?.coords?.longitude);
            if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
              done({ ok: false, reason: 'unavailable', permission: 'granted' });
              return;
            }
            const acc = Number(position?.coords?.accuracy);
            const ts = Number(position?.timestamp);
            done({
              ok: true,
              source: 'web',
              permission: 'granted',
              latitude,
              longitude,
              ...(Number.isFinite(acc) && acc >= 0 ? { accuracyMeters: acc } : {}),
              capturedAt: Number.isFinite(ts) && ts > 0 ? Math.round(ts) : now(),
            });
          },
          (error) => {
            if (error?.code === 1) {
              done({ ok: false, reason: 'denied', permission: 'denied' });
              return;
            }
            if (error?.code === 3) {
              done({ ok: false, reason: 'timeout', permission: snapshot.permission });
              return;
            }
            done({ ok: false, reason: 'unavailable', permission: snapshot.permission });
          },
          {
            enableHighAccuracy: options.precise,
            timeout: options.timeoutMs,
            maximumAge: options.precise ? 30_000 : 300_000,
          },
        );
      } catch {
        done({ ok: false, reason: 'unavailable', permission: 'unavailable' });
      }
    });
  };

  const acquireDeviceFix = async (options: {
    precise: boolean;
    promptIfNeeded: boolean;
    timeoutMs: number;
  }): Promise<AcquireFixResult> => {
    const adapter = resolveAdapter();
    if (adapter?.getCapabilities().location) {
      try {
        const fix = await adapter.getCurrentLocation({
          precise: options.precise,
          promptIfNeeded: options.promptIfNeeded,
          timeoutMs: options.timeoutMs,
        });
        return {
          ok: true,
          source: 'native',
          permission: 'granted',
          latitude: fix.latitude,
          longitude: fix.longitude,
          ...(fix.accuracyMeters != null ? { accuracyMeters: fix.accuracyMeters } : {}),
          capturedAt: fix.capturedAt || now(),
        };
      } catch (error) {
        const code = typeof (error as { code?: unknown })?.code === 'string'
          ? String((error as { code?: string }).code).toUpperCase()
          : '';
        const perm = await checkPermission();
        if (code === 'PERMISSION_DENIED' || perm === 'denied') {
          return { ok: false, reason: 'denied', permission: perm === 'prompt' ? 'prompt' : 'denied' };
        }
        return { ok: false, reason: 'unavailable', permission: perm };
      }
    }

    if (resolveGeolocation()) {
      const perm = await checkPermission();
      if (!options.promptIfNeeded && perm !== 'granted') {
        return { ok: false, reason: 'denied', permission: perm };
      }
      return acquireWebFix({ precise: options.precise, timeoutMs: options.timeoutMs });
    }

    return { ok: false, reason: 'unavailable', permission: 'unavailable' };
  };

  const pushUpdate = async (payload: MobileLocationUpdatePayload): Promise<void> => {
    const electron = resolveElectron();
    const updateFn = electron?.mobile?.updateLocation;
    if (typeof updateFn !== 'function') return;
    try {
      const result = await updateFn(payload);
      if (result?.success && result.status) {
        applyServerStatus(result.status, payload.permission);
      }
    } catch {
      // Offline or gateway transitioning; next resync retries silently.
    }
  };

  const syncIfNeeded = async (options: { force?: boolean } = {}): Promise<MobileLocationUiSnapshot> => {
    if (syncInFlight) return syncInFlight;
    syncInFlight = (async () => {
      try {
        const enabled = readStoredEnabled();
        const permission = await checkPermission();
        const timeZone = getTimeZone();
        emit({ enabled, permission, timeZone: timeZone ?? snapshot.timeZone });

        const nowMs = now();
        const shouldAcquire =
          enabled &&
          permission === 'granted' &&
          (options.force === true || lastDeviceSyncAt === 0 || nowMs - lastDeviceSyncAt >= silentRefreshIntervalMs);

        if (shouldAcquire) {
          const fix = await acquireDeviceFix({ precise: false, promptIfNeeded: false, timeoutMs: 10_000 });
          if (isFixSuccess(fix)) {
            lastDeviceSyncAt = now();
            lastMetaSignature = `${enabled}|granted|${timeZone ?? ''}`;
            await pushUpdate({
              latitude: fix.latitude,
              longitude: fix.longitude,
              accuracyMeters: fix.accuracyMeters ?? null,
              capturedAt: fix.capturedAt,
              source: fix.source,
              permission: 'granted',
              enabled: true,
              timeZone,
            });
            return snapshot;
          }
        }

        const metaSignature = `${enabled}|${permission}|${timeZone ?? ''}`;
        if (options.force === true || metaSignature !== lastMetaSignature) {
          lastMetaSignature = metaSignature;
          await pushUpdate({
            enabled,
            permission,
            timeZone,
            source: 'none',
          });
        }
        return snapshot;
      } finally {
        syncInFlight = null;
      }
    })();
    return syncInFlight;
  };

  const handleLocationRequest = async (request: MobileLocationRequestPayload): Promise<void> => {
    const requestId = typeof request?.requestId === 'string' ? request.requestId : '';
    if (!requestId) return;
    const electron = resolveElectron();
    const respondFn = electron?.mobile?.respondLocationRequest;
    if (typeof respondFn !== 'function') return;

    const enabled = readStoredEnabled();
    const timeZone = getTimeZone();
    const permission = await checkPermission();

    if (!enabled) {
      try {
        const res = await respondFn({
          requestId,
          ok: false,
          reason: 'disabled',
          permission,
          timeZone,
        });
        if (res?.success && res.status) applyServerStatus(res.status, permission);
      } catch {
        // Ignore transient disconnect while replying.
      }
      return;
    }

    const fix = await acquireDeviceFix({
      precise: request.granularity === 'precise',
      promptIfNeeded: true,
      timeoutMs: 15_000,
    });

    if (isFixSuccess(fix)) {
      lastDeviceSyncAt = now();
      lastMetaSignature = `${enabled}|granted|${timeZone ?? ''}`;
      try {
        const res = await respondFn({
          requestId,
          ok: true,
          latitude: fix.latitude,
          longitude: fix.longitude,
          accuracyMeters: fix.accuracyMeters ?? null,
          capturedAt: fix.capturedAt,
          source: fix.source,
          permission: 'granted',
          timeZone,
        });
        if (res?.success && res.status) applyServerStatus(res.status, 'granted');
      } catch {
        // Ignore transient disconnect while replying.
      }
      return;
    }

    emit({ permission: fix.permission });
    try {
      const res = await respondFn({
        requestId,
        ok: false,
        reason: fix.reason,
        permission: fix.permission,
        timeZone,
      });
      if (res?.success && res.status) applyServerStatus(res.status, fix.permission);
    } catch {
      // Ignore transient disconnect while replying.
    }
  };

  const loadStatus = async (): Promise<MobileLocationUiSnapshot> => {
    emit({ busy: true, errorCode: null });
    try {
      const permission = await checkPermission();
      const timeZone = getTimeZone();
      const electron = resolveElectron();
      const getStatusFn = electron?.mobile?.getLocationStatus;
      if (typeof getStatusFn === 'function') {
        try {
          const res = await getStatusFn();
          if (res?.success && res.status) {
            applyServerStatus(res.status, permission);
            return emit({ busy: false });
          }
        } catch {
          // Fall back to local state when offline.
        }
      }
      return emit({
        enabled: readStoredEnabled(),
        permission,
        timeZone: timeZone ?? snapshot.timeZone,
        busy: false,
      });
    } catch {
      return emit({ busy: false });
    }
  };

  const setEnabled = async (enabled: boolean): Promise<MobileLocationUiSnapshot> => {
    writeStoredEnabled(enabled);
    emit({ enabled, busy: true, errorCode: null });
    const timeZone = getTimeZone();
    try {
      if (!enabled) {
        const permission = await checkPermission();
        lastMetaSignature = `false|${permission}|${timeZone ?? ''}`;
        await pushUpdate({
          enabled: false,
          permission,
          timeZone,
          source: 'none',
        });
        return emit({
          enabled: false,
          hasDeviceFix: false,
          resolvedPlace: null,
          capturedAt: null,
          source: snapshot.hasIpFallback ? 'ip' : 'none',
          busy: false,
        });
      }

      const fix = await acquireDeviceFix({ precise: false, promptIfNeeded: true, timeoutMs: 15_000 });
      if (isFixSuccess(fix)) {
        lastDeviceSyncAt = now();
        lastMetaSignature = `true|granted|${timeZone ?? ''}`;
        await pushUpdate({
          latitude: fix.latitude,
          longitude: fix.longitude,
          accuracyMeters: fix.accuracyMeters ?? null,
          capturedAt: fix.capturedAt,
          source: fix.source,
          permission: 'granted',
          enabled: true,
          timeZone,
        });
        return emit({ busy: false, errorCode: null });
      }

      lastMetaSignature = `true|${fix.permission}|${timeZone ?? ''}`;
      await pushUpdate({
        enabled: true,
        permission: fix.permission,
        timeZone,
        source: 'none',
      });
      return emit({
        enabled: true,
        permission: fix.permission,
        busy: false,
        errorCode: fix.reason === 'denied' ? 'denied' : fix.reason === 'timeout' ? 'timeout' : 'unavailable',
      });
    } finally {
      if (snapshot.busy) emit({ busy: false });
    }
  };

  const refreshNow = async (): Promise<MobileLocationUiSnapshot> => {
    emit({ busy: true, errorCode: null });
    const timeZone = getTimeZone();
    try {
      const fix = await acquireDeviceFix({ precise: true, promptIfNeeded: true, timeoutMs: 15_000 });
      if (isFixSuccess(fix)) {
        writeStoredEnabled(true);
        lastDeviceSyncAt = now();
        lastMetaSignature = `true|granted|${timeZone ?? ''}`;
        await pushUpdate({
          latitude: fix.latitude,
          longitude: fix.longitude,
          accuracyMeters: fix.accuracyMeters ?? null,
          capturedAt: fix.capturedAt,
          source: fix.source,
          permission: 'granted',
          enabled: true,
          timeZone,
        });
        return emit({ busy: false, errorCode: null });
      }
      await pushUpdate({
        enabled: snapshot.enabled,
        permission: fix.permission,
        timeZone,
        source: 'none',
      });
      return emit({
        permission: fix.permission,
        busy: false,
        errorCode: fix.reason === 'denied' ? 'denied' : fix.reason === 'timeout' ? 'timeout' : 'unavailable',
      });
    } finally {
      if (snapshot.busy) emit({ busy: false });
    }
  };

  const openSystemSettings = async (): Promise<void> => {
    const adapter = resolveAdapter();
    if (!adapter?.getCapabilities().location) return;
    try {
      await adapter.openLocationSettings();
    } catch {
      // Ignore if OS settings intent cannot open.
    }
  };

  const start = (): (() => void) => {
    const cleanups: Array<() => void> = [];
    const electron = resolveElectron();
    if (typeof electron?.mobile?.onLocationRequest === 'function') {
      cleanups.push(
        electron.mobile.onLocationRequest((req) => {
          void handleLocationRequest(req);
        }),
      );
    }

    const adapter = resolveAdapter();
    if (adapter) {
      cleanups.push(
        adapter.onAppStateChange((active) => {
          if (active) void syncIfNeeded();
        }),
      );
    }

    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      const onVisibility = () => {
        if (document.visibilityState === 'visible') {
          void syncIfNeeded();
        }
      };
      document.addEventListener('visibilitychange', onVisibility);
      cleanups.push(() => document.removeEventListener('visibilitychange', onVisibility));
    }

    void syncIfNeeded();

    return () => {
      for (const cleanup of cleanups) {
        try {
          cleanup();
        } catch {
          // Ignore teardown errors.
        }
      }
    };
  };

  return {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    start,
    syncIfNeeded,
    loadStatus,
    setEnabled,
    refreshNow,
    openSystemSettings,
    handleLocationRequest,
  };
}

let singleton: MobileLocationCoordinator | null = null;

export function getMobileLocationCoordinator(): MobileLocationCoordinator {
  if (!singleton) {
    singleton = createMobileLocationCoordinator();
  }
  return singleton;
}
