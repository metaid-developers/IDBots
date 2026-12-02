/**
 * Tenant-side mobile location coordinator for IDBots cloud / server mode.
 *
 * Bridges the phone's geolocation (native CoreLocation/LocationManager or Web
 * Geolocation) and the gateway's X-Forwarded-For public client IP to the
 * `get_host_location` agent tool and Settings > General status panel.
 *
 * Design invariants:
 * - Zero Electron imports: fully testable under plain `node --test`.
 * - Never falls back to the cloud container's own public IP (prevents reporting
 *   a Hong Kong / cloud datacenter city as the user's location).
 * - Persists the latest valid mobile location & IANA timezone via injected KV
 *   hooks so unattended scheduled tasks (e.g., morning weather briefings while
 *   the phone is asleep) still know the owner's last reported city.
 * - Supports context-triggered on-demand live pulls (`mobile:location:request`)
 *   when an interactive chat invokes `get_host_location` and no fresh device fix
 *   is cached yet.
 */

import { randomUUID } from 'node:crypto';
import type { CoarseLocation, HostLocationService, PreciseLocation } from './hostLocationService';
import { isPublicIpAddress } from './hostLocationService';
import { normalizeCanonicalTimeZone } from '../libs/dshKernel/clientTimeZone';

export type MobileLocationPermission = 'granted' | 'denied' | 'prompt' | 'unavailable';
export type MobileLocationDeviceSource = 'native' | 'web' | 'none';

export interface MobileLocationUpdateInput {
  latitude?: number;
  longitude?: number;
  accuracyMeters?: number | null;
  capturedAt?: number;
  source?: MobileLocationDeviceSource;
  permission?: MobileLocationPermission;
  enabled?: boolean;
  timeZone?: string;
}

export interface MobileLocationRequestEvent {
  requestId: string;
  granularity: 'coarse' | 'precise';
  reason: 'agent_tool';
}

export interface MobileLocationResponseInput {
  requestId: string;
  ok: boolean;
  reason?: 'denied' | 'unavailable' | 'timeout' | 'disabled' | 'error';
  latitude?: number;
  longitude?: number;
  accuracyMeters?: number | null;
  capturedAt?: number;
  source?: MobileLocationDeviceSource;
  permission?: MobileLocationPermission;
  timeZone?: string;
}

export interface MobileLocationResolvedPlace {
  country: string;
  region: string;
  city: string;
  district?: string;
  latitude: number;
  longitude: number;
  timezone?: string;
  provider: string;
  accuracyMeters?: number;
}

export interface MobileLocationDeviceFix {
  latitude: number;
  longitude: number;
  accuracyMeters?: number;
  capturedAt: number;
  source: 'native' | 'web';
}

export interface PersistedMobileLocationState {
  version: 1;
  enabled: boolean;
  permission: MobileLocationPermission;
  fix: MobileLocationDeviceFix | null;
  resolvedPlace: MobileLocationResolvedPlace | null;
  clientIp: string | null;
  clientIpUpdatedAt: number | null;
  timeZone: string | null;
  updatedAt: number | null;
}

export interface MobileLocationPublicStatus {
  enabled: boolean;
  permission: MobileLocationPermission;
  source: 'native' | 'web' | 'ip' | 'none';
  hasDeviceFix: boolean;
  hasIpFallback: boolean;
  resolvedPlace: MobileLocationResolvedPlace | null;
  timeZone: string | null;
  capturedAt: number | null;
  updatedAt: number | null;
}

export interface MobileLocationServiceOptions {
  hostLocationService: Pick<HostLocationService, 'reverseGeocode' | 'getCoarseLocationForIp'>;
  readPersisted?: () => unknown;
  writePersisted?: (state: PersistedMobileLocationState) => void;
  broadcastLocationRequest?: (request: MobileLocationRequestEvent) => void;
  onTimeZoneChange?: (timeZone: string | undefined) => void;
  now?: () => number;
  /** Freshness window for cached device fix when granularity="coarse". Default 30m. */
  coarseFreshTtlMs?: number;
  /** Freshness window for cached device fix when granularity="precise". Default 5m. */
  preciseFreshTtlMs?: number;
  /** Maximum age for a persisted device fix used as fallback (e.g. overnight scheduled task). Default 7d. */
  maxPersistedFixAgeMs?: number;
  /** Timeout for on-demand live pull from a connected phone. Default 20s (allows user to tap OS prompt). */
  livePullTimeoutMs?: number;
}

const DEFAULT_COARSE_FRESH_TTL_MS = 30 * 60 * 1000;
const DEFAULT_PRECISE_FRESH_TTL_MS = 5 * 60 * 1000;
const DEFAULT_MAX_PERSISTED_FIX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_LIVE_PULL_TIMEOUT_MS = 20_000;

const VALID_PERMISSIONS: ReadonlySet<MobileLocationPermission> = new Set([
  'granted',
  'denied',
  'prompt',
  'unavailable',
]);

function isValidCoordinates(lat: unknown, lon: unknown): boolean {
  return (
    typeof lat === 'number' &&
    typeof lon === 'number' &&
    Number.isFinite(lat) &&
    Number.isFinite(lon) &&
    lat >= -90 &&
    lat <= 90 &&
    lon >= -180 &&
    lon <= 180
  );
}

function sameRoundedCoords(a: { latitude: number; longitude: number }, b: { latitude: number; longitude: number }): boolean {
  // 0.001 deg ~ 110 meters; avoids re-geocoding tiny GPS jitter.
  return Math.abs(a.latitude - b.latitude) < 0.001 && Math.abs(a.longitude - b.longitude) < 0.001;
}

function formatAgeDescription(ageMs: number): string {
  const safeMs = Math.max(0, ageMs);
  const mins = Math.round(safeMs / 60_000);
  if (mins <= 1) return 'just now';
  if (mins < 60) return `${mins} minutes ago`;
  const hours = Math.round(mins / 60);
  if (hours < 48) return `${hours} hours ago`;
  const days = Math.round(hours / 24);
  return `${days} days ago`;
}

function sanitizePersistedState(raw: unknown): PersistedMobileLocationState {
  const empty: PersistedMobileLocationState = {
    version: 1,
    enabled: true,
    permission: 'prompt',
    fix: null,
    resolvedPlace: null,
    clientIp: null,
    clientIpUpdatedAt: null,
    timeZone: null,
    updatedAt: null,
  };
  if (!raw || typeof raw !== 'object') return empty;
  const record = raw as Record<string, unknown>;
  const enabled = typeof record.enabled === 'boolean' ? record.enabled : true;
  const permission = VALID_PERMISSIONS.has(record.permission as MobileLocationPermission)
    ? (record.permission as MobileLocationPermission)
    : 'prompt';

  let fix: MobileLocationDeviceFix | null = null;
  if (record.fix && typeof record.fix === 'object') {
    const f = record.fix as Record<string, unknown>;
    if (
      isValidCoordinates(f.latitude, f.longitude) &&
      typeof f.capturedAt === 'number' &&
      Number.isFinite(f.capturedAt) &&
      (f.source === 'native' || f.source === 'web')
    ) {
      fix = {
        latitude: f.latitude as number,
        longitude: f.longitude as number,
        ...(typeof f.accuracyMeters === 'number' && Number.isFinite(f.accuracyMeters) && f.accuracyMeters >= 0
          ? { accuracyMeters: Math.round(f.accuracyMeters) }
          : {}),
        capturedAt: f.capturedAt,
        source: f.source,
      };
    }
  }

  let resolvedPlace: MobileLocationResolvedPlace | null = null;
  if (record.resolvedPlace && typeof record.resolvedPlace === 'object') {
    const p = record.resolvedPlace as Record<string, unknown>;
    if (isValidCoordinates(p.latitude, p.longitude)) {
      resolvedPlace = {
        country: typeof p.country === 'string' ? p.country : '',
        region: typeof p.region === 'string' ? p.region : '',
        city: typeof p.city === 'string' ? p.city : '',
        ...(typeof p.district === 'string' && p.district ? { district: p.district } : {}),
        latitude: p.latitude as number,
        longitude: p.longitude as number,
        ...(typeof p.timezone === 'string' && p.timezone ? { timezone: p.timezone } : {}),
        provider: typeof p.provider === 'string' && p.provider ? p.provider : 'bigdatacloud',
        ...(typeof p.accuracyMeters === 'number' && Number.isFinite(p.accuracyMeters)
          ? { accuracyMeters: Math.round(p.accuracyMeters) }
          : {}),
      };
    }
  }

  const clientIp =
    typeof record.clientIp === 'string' && isPublicIpAddress(record.clientIp)
      ? record.clientIp
      : null;
  const clientIpUpdatedAt =
    clientIp && typeof record.clientIpUpdatedAt === 'number' && Number.isFinite(record.clientIpUpdatedAt)
      ? record.clientIpUpdatedAt
      : null;
  const timeZone = normalizeCanonicalTimeZone(record.timeZone) ?? null;
  const updatedAt =
    typeof record.updatedAt === 'number' && Number.isFinite(record.updatedAt)
      ? record.updatedAt
      : null;

  return {
    version: 1,
    enabled,
    permission,
    fix: enabled ? fix : null,
    resolvedPlace: enabled ? resolvedPlace : null,
    clientIp,
    clientIpUpdatedAt,
    timeZone,
    updatedAt,
  };
}

interface PendingPull {
  requestId: string;
  granularity: 'coarse' | 'precise';
  promise: Promise<{ ok: boolean; reason?: string }>;
  resolve: (value: { ok: boolean; reason?: string }) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class MobileLocationService {
  private readonly hostLocationService: Pick<HostLocationService, 'reverseGeocode' | 'getCoarseLocationForIp'>;
  private readonly writePersisted?: (state: PersistedMobileLocationState) => void;
  private readonly broadcastLocationRequest?: (request: MobileLocationRequestEvent) => void;
  private readonly onTimeZoneChange?: (timeZone: string | undefined) => void;
  private readonly now: () => number;
  private readonly coarseFreshTtlMs: number;
  private readonly preciseFreshTtlMs: number;
  private readonly maxPersistedFixAgeMs: number;
  private readonly livePullTimeoutMs: number;

  private state: PersistedMobileLocationState;
  private connectedClients = new Set<string>();
  private pendingPull: PendingPull | null = null;

  constructor(options: MobileLocationServiceOptions) {
    this.hostLocationService = options.hostLocationService;
    this.writePersisted = options.writePersisted;
    this.broadcastLocationRequest = options.broadcastLocationRequest;
    this.onTimeZoneChange = options.onTimeZoneChange;
    this.now = options.now ?? (() => Date.now());
    this.coarseFreshTtlMs = options.coarseFreshTtlMs ?? DEFAULT_COARSE_FRESH_TTL_MS;
    this.preciseFreshTtlMs = options.preciseFreshTtlMs ?? DEFAULT_PRECISE_FRESH_TTL_MS;
    this.maxPersistedFixAgeMs = options.maxPersistedFixAgeMs ?? DEFAULT_MAX_PERSISTED_FIX_AGE_MS;
    this.livePullTimeoutMs = options.livePullTimeoutMs ?? DEFAULT_LIVE_PULL_TIMEOUT_MS;

    this.state = sanitizePersistedState(options.readPersisted?.());
    if (this.state.timeZone) {
      this.onTimeZoneChange?.(this.state.timeZone);
    }
  }

  recordClientConnect(clientId: string, clientIp: string | null): void {
    const normalizedId = clientId.trim() || 'unknown';
    this.connectedClients.add(normalizedId);
    if (clientIp && isPublicIpAddress(clientIp)) {
      const changed = this.state.clientIp !== clientIp;
      this.state.clientIp = clientIp;
      this.state.clientIpUpdatedAt = this.now();
      if (changed) {
        this.persist();
      }
    }
  }

  recordClientDisconnect(clientId: string): void {
    const normalizedId = clientId.trim() || 'unknown';
    this.connectedClients.delete(normalizedId);
  }

  hasConnectedClient(): boolean {
    return this.connectedClients.size > 0;
  }

  getPublicStatus(): MobileLocationPublicStatus {
    const hasDeviceFix = this.state.enabled && this.state.fix !== null;
    const hasIpFallback = this.state.clientIp !== null;
    const source: MobileLocationPublicStatus['source'] = hasDeviceFix
      ? this.state.fix!.source
      : hasIpFallback
        ? 'ip'
        : 'none';
    return {
      enabled: this.state.enabled,
      permission: this.state.permission,
      source,
      hasDeviceFix,
      hasIpFallback,
      resolvedPlace: hasDeviceFix ? this.state.resolvedPlace : null,
      timeZone: this.state.timeZone,
      capturedAt: hasDeviceFix ? this.state.fix!.capturedAt : null,
      updatedAt: this.state.updatedAt,
    };
  }

  async applyClientUpdate(input: MobileLocationUpdateInput): Promise<MobileLocationPublicStatus> {
    if (!input || typeof input !== 'object') {
      return this.getPublicStatus();
    }

    const nowMs = this.now();
    let dirty = false;

    if (typeof input.enabled === 'boolean' && input.enabled !== this.state.enabled) {
      this.state.enabled = input.enabled;
      if (!input.enabled) {
        // Respect user privacy immediately when device location sharing is turned off.
        this.state.fix = null;
        this.state.resolvedPlace = null;
      }
      dirty = true;
    }

    if (input.permission && VALID_PERMISSIONS.has(input.permission) && input.permission !== this.state.permission) {
      this.state.permission = input.permission;
      dirty = true;
    }

    if (typeof input.timeZone === 'string') {
      const canonical = normalizeCanonicalTimeZone(input.timeZone);
      if (canonical && canonical !== this.state.timeZone) {
        this.state.timeZone = canonical;
        this.onTimeZoneChange?.(canonical);
        dirty = true;
      }
    }

    if (this.state.enabled && isValidCoordinates(input.latitude, input.longitude)) {
      const source: 'native' | 'web' = input.source === 'native' ? 'native' : 'web';
      const rawCaptured =
        typeof input.capturedAt === 'number' && Number.isFinite(input.capturedAt) && input.capturedAt > 0
          ? Math.min(input.capturedAt, nowMs + 60_000)
          : nowMs;
      const accuracyMeters =
        typeof input.accuracyMeters === 'number' && Number.isFinite(input.accuracyMeters) && input.accuracyMeters >= 0
          ? Math.round(input.accuracyMeters)
          : undefined;

      const prevFix = this.state.fix;
      const nextFix: MobileLocationDeviceFix = {
        latitude: input.latitude!,
        longitude: input.longitude!,
        ...(accuracyMeters != null ? { accuracyMeters } : {}),
        capturedAt: rawCaptured,
        source,
      };
      this.state.fix = nextFix;
      this.state.permission = 'granted';
      dirty = true;

      const needsGeocode =
        !this.state.resolvedPlace ||
        !prevFix ||
        !sameRoundedCoords(prevFix, nextFix);
      if (needsGeocode) {
        try {
          const geocoded = await this.hostLocationService.reverseGeocode({
            latitude: nextFix.latitude,
            longitude: nextFix.longitude,
            accuracyMeters: nextFix.accuracyMeters,
          });
          this.state.resolvedPlace = {
            country: geocoded.country,
            region: geocoded.region,
            city: geocoded.city,
            ...(geocoded.district ? { district: geocoded.district } : {}),
            latitude: geocoded.latitude,
            longitude: geocoded.longitude,
            ...(geocoded.timezone ? { timezone: geocoded.timezone } : {}),
            provider: geocoded.provider,
            ...(geocoded.accuracyMeters != null ? { accuracyMeters: geocoded.accuracyMeters } : {}),
          };
          if (!this.state.timeZone && geocoded.timezone) {
            const canonical = normalizeCanonicalTimeZone(geocoded.timezone);
            if (canonical) {
              this.state.timeZone = canonical;
              this.onTimeZoneChange?.(canonical);
            }
          }
        } catch {
          // Keep the valid coordinates even if reverse-geocoding is transiently unreachable.
        }
      }
    }

    if (dirty) {
      this.state.updatedAt = nowMs;
      this.persist();
    }

    return this.getPublicStatus();
  }

  async handleLiveResponse(input: MobileLocationResponseInput): Promise<MobileLocationPublicStatus> {
    const status = await this.applyClientUpdate({
      latitude: input.ok ? input.latitude : undefined,
      longitude: input.ok ? input.longitude : undefined,
      accuracyMeters: input.ok ? input.accuracyMeters : undefined,
      capturedAt: input.ok ? input.capturedAt : undefined,
      source: input.ok ? input.source : undefined,
      permission: input.permission,
      timeZone: input.timeZone,
      ...(input.reason === 'disabled' ? { enabled: false } : {}),
    });

    if (this.pendingPull && typeof input.requestId === 'string' && input.requestId === this.pendingPull.requestId) {
      const pull = this.pendingPull;
      this.pendingPull = null;
      clearTimeout(pull.timer);
      pull.resolve({ ok: input.ok && isValidCoordinates(input.latitude, input.longitude), reason: input.reason });
    }

    return status;
  }

  async getLocationForAgent(
    granularity: 'coarse',
    options?: { interactive?: boolean },
  ): Promise<CoarseLocation>;
  async getLocationForAgent(
    granularity: 'precise',
    options?: { interactive?: boolean },
  ): Promise<PreciseLocation | CoarseLocation>;
  async getLocationForAgent(
    granularity: 'coarse' | 'precise',
    options?: { interactive?: boolean },
  ): Promise<CoarseLocation | PreciseLocation>;
  async getLocationForAgent(
    granularity: 'coarse' | 'precise',
    options: { interactive?: boolean } = {},
  ): Promise<CoarseLocation | PreciseLocation> {
    const interactive = options.interactive !== false;
    const nowMs = this.now();
    const freshTtlMs = granularity === 'precise' ? this.preciseFreshTtlMs : this.coarseFreshTtlMs;

    let livePullNote: string | undefined;

    // 1. Prefer real mobile device location whenever enabled.
    if (this.state.enabled) {
      const currentFix = this.state.fix;
      const isFresh = currentFix !== null && nowMs - currentFix.capturedAt <= freshTtlMs;

      if (isFresh && currentFix) {
        return this.buildDeviceLocationResult(granularity, currentFix, false);
      }

      // 2. Context-triggered live pull from connected phone when missing/stale.
      const canLivePull =
        this.hasConnectedClient() &&
        typeof this.broadcastLocationRequest === 'function' &&
        this.state.permission !== 'denied' &&
        this.state.permission !== 'unavailable' &&
        (this.state.permission === 'granted' || interactive);

      if (canLivePull) {
        const pullOutcome = await this.requestLiveFix(granularity);
        if (pullOutcome.ok && this.state.fix) {
          return this.buildDeviceLocationResult(granularity, this.state.fix, false);
        }
        if (pullOutcome.reason) {
          livePullNote = pullOutcome.reason;
        }
      }

      // 3. Stale persisted device fix fallback (e.g., scheduled morning task while phone is asleep).
      const persistedFix = this.state.fix;
      if (persistedFix && nowMs - persistedFix.capturedAt <= this.maxPersistedFixAgeMs) {
        return this.buildDeviceLocationResult(granularity, persistedFix, true);
      }
    }

    // 4. Zero-permission fallback: phone's real public IP (NEVER the cloud container's own IP).
    if (this.state.clientIp && isPublicIpAddress(this.state.clientIp)) {
      const ipLocation = await this.hostLocationService.getCoarseLocationForIp(this.state.clientIp);
      if (granularity === 'precise') {
        const reason = !this.state.enabled
          ? 'Device location sharing is turned off in Me > General; using the phone\'s public IP estimate instead.'
          : this.state.permission === 'denied'
            ? 'Phone location permission was denied; using the phone\'s public IP estimate instead.'
            : livePullNote
              ? `Live phone geolocation did not return a fix (${livePullNote}); using the phone's public IP estimate instead.`
              : 'No phone device geolocation fix is currently available; using the phone\'s public IP estimate instead.';
        return {
          ...ipLocation,
          accuracyNote: `${reason} ${ipLocation.accuracyNote}`,
        };
      }
      return ipLocation;
    }

    // 5. Fail closed: never guess or return the cloud server's datacenter IP.
    if (!this.state.enabled) {
      throw new Error(
        'Mobile device location sharing is turned off in Me > General, and no mobile public IP is available. Ask the owner which city they are in or suggest enabling Location Access in Me > General.',
      );
    }
    if (this.state.permission === 'denied') {
      throw new Error(
        'Location permission was denied on the owner\'s phone and no mobile public IP is available. Ask the owner which city they are in or suggest enabling location permission for IDBots in phone settings.',
      );
    }
    throw new Error(
      'The owner\'s phone location is not yet available (no device geolocation fix or mobile public IP has been received). Ask the owner which city they are in.',
    );
  }

  private async requestLiveFix(granularity: 'coarse' | 'precise'): Promise<{ ok: boolean; reason?: string }> {
    if (this.pendingPull) {
      return this.pendingPull.promise;
    }
    const requestId = `loc_${randomUUID()}`;
    let resolveFn!: (value: { ok: boolean; reason?: string }) => void;
    const promise = new Promise<{ ok: boolean; reason?: string }>((resolve) => {
      resolveFn = resolve;
    });
    const timer = setTimeout(() => {
      if (this.pendingPull?.requestId === requestId) {
        this.pendingPull = null;
        resolveFn({ ok: false, reason: 'timeout' });
      }
    }, this.livePullTimeoutMs);
    timer.unref?.();

    this.pendingPull = {
      requestId,
      granularity,
      promise,
      resolve: resolveFn,
      timer,
    };

    try {
      this.broadcastLocationRequest?.({
        requestId,
        granularity,
        reason: 'agent_tool',
      });
    } catch {
      clearTimeout(timer);
      this.pendingPull = null;
      return { ok: false, reason: 'error' };
    }

    return promise;
  }

  private async buildDeviceLocationResult(
    granularity: 'coarse' | 'precise',
    fix: MobileLocationDeviceFix,
    isStalePersisted: boolean,
  ): Promise<CoarseLocation | PreciseLocation> {
    const nowMs = this.now();
    let place = this.state.resolvedPlace;
    const coordsMatch = place !== null && sameRoundedCoords(place, fix);
    if (!place || !coordsMatch) {
      try {
        const geocoded = await this.hostLocationService.reverseGeocode({
          latitude: fix.latitude,
          longitude: fix.longitude,
          accuracyMeters: fix.accuracyMeters,
        });
        place = {
          country: geocoded.country,
          region: geocoded.region,
          city: geocoded.city,
          ...(geocoded.district ? { district: geocoded.district } : {}),
          latitude: geocoded.latitude,
          longitude: geocoded.longitude,
          ...(geocoded.timezone ? { timezone: geocoded.timezone } : {}),
          provider: geocoded.provider,
          ...(geocoded.accuracyMeters != null ? { accuracyMeters: geocoded.accuracyMeters } : {}),
        };
        this.state.resolvedPlace = place;
        this.persist();
      } catch (error) {
        if (!place) {
          throw error;
        }
      }
    }

    const sourceLabel = fix.source === 'native' ? 'native mobile OS geolocation' : 'mobile browser geolocation';
    const accuracySuffix = fix.accuracyMeters != null ? ` (±${fix.accuracyMeters} m)` : '';
    const ageLabel = formatAgeDescription(nowMs - fix.capturedAt);
    const freshnessPrefix = isStalePersisted
      ? `Last known phone location captured ${ageLabel} via ${sourceLabel}${accuracySuffix}`
      : `Owner's phone location captured ${ageLabel} via ${sourceLabel}${accuracySuffix}`;
    const accuracyNote = `${freshnessPrefix}, reverse-geocoded by ${place.provider}. This is NOT a confirmed delivery address — confirm the full address with the user before ordering anything.`;
    const timezone = this.state.timeZone ?? place.timezone;
    const capturedAtIso = new Date(fix.capturedAt).toISOString();
    const fetchedAtIso = new Date(nowMs).toISOString();
    const deviceSource = fix.source === 'native' ? 'mobile-native' : 'mobile-web';

    if (granularity === 'precise') {
      return {
        granularity: 'precise',
        source: 'system',
        deviceSource,
        provider: place.provider,
        country: place.country,
        region: place.region,
        city: place.city,
        ...(place.district ? { district: place.district } : {}),
        latitude: fix.latitude,
        longitude: fix.longitude,
        ...(timezone ? { timezone } : {}),
        ...(fix.accuracyMeters != null ? { accuracyMeters: fix.accuracyMeters } : {}),
        capturedAt: capturedAtIso,
        accuracyNote,
        fetchedAt: fetchedAtIso,
      };
    }

    return {
      granularity: 'coarse',
      source: 'system',
      deviceSource,
      provider: place.provider,
      country: place.country,
      region: place.region,
      city: place.city,
      ...(place.district ? { district: place.district } : {}),
      latitude: fix.latitude,
      longitude: fix.longitude,
      ...(timezone ? { timezone } : {}),
      ...(fix.accuracyMeters != null ? { accuracyMeters: fix.accuracyMeters } : {}),
      capturedAt: capturedAtIso,
      accuracyNote,
      fetchedAt: fetchedAtIso,
    };
  }

  private persist(): void {
    try {
      this.writePersisted?.({
        ...this.state,
        fix: this.state.fix ? { ...this.state.fix } : null,
        resolvedPlace: this.state.resolvedPlace ? { ...this.state.resolvedPlace } : null,
      });
    } catch {
      // Never crash callers on persistence failure.
    }
  }
}
