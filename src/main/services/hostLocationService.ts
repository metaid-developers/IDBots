/**
 * Host geolocation resolution for the get_host_location inline tool.
 *
 * Keyless providers (field-tested 2026-09-28, see
 * docs/design/2026-09-28-bot-location-evaluation.md):
 * - BigDataCloud reverse-geocode-client: HTTPS, district-level on good CN
 *   data, doubles as the reverse geocoder for OS / mobile (WGS-84) fixes.
 * - ip-api.com: HTTP-only on the free tier, city-level; fallback for desktop
 *   coarse lookup and primary for explicit mobile client IP lookup.
 * - ipwho.is: keyless HTTPS fallback for explicit client IP lookup.
 *
 * Fetch is injectable so tests never touch the network; the main process's
 * global fetch already honors the system proxy (applySystemProxyWithLoopbackBypass).
 */

import * as net from 'node:net';

export type SystemFix = {
  latitude: number;
  longitude: number;
  /** OS-reported horizontal accuracy in meters, when provided. */
  accuracyMeters?: number | null;
};

type HostLocationBase = {
  granularity: 'coarse' | 'precise';
  source: 'ip' | 'system';
  /** Present when sourced from a mobile client rather than desktop host. */
  deviceSource?: 'mobile-native' | 'mobile-web';
  provider: string;
  country: string;
  region: string;
  city: string;
  district?: string;
  latitude: number;
  longitude: number;
  timezone?: string;
  accuracyMeters?: number;
  /** ISO timestamp of when the device captured the fix, when distinct from fetchedAt. */
  capturedAt?: string;
  /** Human/model-readable trust note; always relay it when using the result. */
  accuracyNote: string;
  /** ISO timestamp of the successful provider call. */
  fetchedAt: string;
};

export type CoarseLocation = HostLocationBase & {
  granularity: 'coarse';
  source: 'ip' | 'system';
};

export type PreciseLocation = HostLocationBase & {
  granularity: 'precise';
  source: 'system';
  accuracyMeters?: number;
};

const COARSE_ACCURACY_NOTE =
  'City-level estimate based on the host\'s public IP address (the IP\'s registered point, not the device\'s actual position). Do not use or present it as a delivery/shipping address.';

const MOBILE_CLIENT_IP_ACCURACY_NOTE =
  'City-level estimate based on the mobile client\'s public IP address (may reflect mobile carrier exit or VPN rather than the phone\'s physical position). Do not use or present it as a delivery/shipping address.';

const DEFAULT_TIMEOUT_MS = 8_000;
const DEFAULT_COARSE_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const DEFAULT_REVERSE_GEOCODE_CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_IP_COARSE_CACHE_ENTRIES = 32;

export type HostLocationServiceOptions = {
  fetchImpl?: typeof fetch;
  /** Millisecond clock (Date.now by default); tests inject a controllable one. */
  now?: () => number;
  timeoutMs?: number;
  coarseCacheTtlMs?: number;
  reverseGeocodeCacheTtlMs?: number;
  /** App language ('zh' / 'en'); drives provider response localization. */
  getLanguage?: () => string;
};

type BigDataCloudAdminEntry = { name?: string; order?: number; adminLevel?: number };
type BigDataCloudResponse = {
  latitude?: number;
  longitude?: number;
  countryName?: string;
  principalSubdivision?: string;
  city?: string;
  locality?: string;
  localityInfo?: {
    administrative?: BigDataCloudAdminEntry[];
    informative?: Array<{ name?: string; order?: number }>;
  };
};

type IpApiResponse = {
  status?: string;
  message?: string;
  country?: string;
  regionName?: string;
  city?: string;
  district?: string;
  lat?: number;
  lon?: number;
  timezone?: string;
  query?: string;
};

type IpWhoIsResponse = {
  success?: boolean;
  message?: string;
  country?: string;
  region?: string;
  city?: string;
  latitude?: number;
  longitude?: number;
  timezone?: { id?: string } | string;
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** IANA timezone names look like "Asia/Shanghai"; other informative entries do not. */
const TIMEZONE_NAME_RE = /^[A-Za-z_]+\/[A-Za-z_]+(?:\/[A-Za-z_]+)?$/;

function stripIpToken(raw: string): string {
  let token = raw.trim();
  if (!token) return '';
  // Remove surrounding quotes if a proxy included them.
  if (token.startsWith('"') && token.endsWith('"') && token.length >= 2) {
    token = token.slice(1, -1).trim();
  }
  // Bracketed IPv6 with optional port: [2001:db8::1]:443
  if (token.startsWith('[')) {
    const end = token.indexOf(']');
    if (end > 1) token = token.slice(1, end);
  } else {
    // IPv4 with port: 1.2.3.4:56789 (only one colon)
    const firstColon = token.indexOf(':');
    const lastColon = token.lastIndexOf(':');
    if (firstColon > 0 && firstColon === lastColon) {
      token = token.slice(0, firstColon);
    }
  }
  // Strip IPv6 zone ID (%eth0) if present.
  const zoneIdx = token.indexOf('%');
  if (zoneIdx !== -1) token = token.slice(0, zoneIdx);
  // Unwrap IPv4-mapped IPv6 addresses (::ffff:1.2.3.4).
  if (/^::ffff:/i.test(token)) {
    const mapped = token.slice(7);
    if (net.isIPv4(mapped)) return mapped;
  }
  return token;
}

function isPublicIpv4(ip: string): boolean {
  const parts = ip.split('.').map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false;
  }
  const [a, b] = parts;
  if (a === 0) return false; // 0.0.0.0/8
  if (a === 10) return false; // RFC1918
  if (a === 100 && b >= 64 && b <= 127) return false; // CGNAT 100.64.0.0/10
  if (a === 127) return false; // Loopback
  if (a === 169 && b === 254) return false; // Link-local
  if (a === 172 && b >= 16 && b <= 31) return false; // RFC1918
  if (a === 192 && b === 0 && parts[2] === 0) return false; // IETF protocol
  if (a === 192 && b === 0 && parts[2] === 2) return false; // TEST-NET-1
  if (a === 192 && b === 168) return false; // RFC1918
  if (a === 198 && (b === 18 || b === 19)) return false; // Benchmarking
  if (a === 198 && b === 51 && parts[2] === 100) return false; // TEST-NET-2
  if (a === 203 && b === 0 && parts[2] === 113) return false; // TEST-NET-3
  if (a >= 224) return false; // Multicast & reserved
  return true;
}

function isPublicIpv6(ip: string): boolean {
  const lower = ip.toLowerCase();
  if (lower === '::' || lower === '::1') return false;
  // Unwrap IPv4-mapped if somehow passed directly.
  if (lower.startsWith('::ffff:')) {
    const mapped = lower.slice(7);
    return net.isIPv4(mapped) ? isPublicIpv4(mapped) : false;
  }
  const firstGroup = lower.split(':')[0] || '0';
  const head = parseInt(firstGroup, 16);
  if (!Number.isFinite(head)) return false;
  if ((head & 0xfe00) === 0xfc00) return false; // ULA fc00::/7
  if ((head & 0xffc0) === 0xfe80) return false; // Link-local fe80::/10
  if ((head & 0xff00) === 0xff00) return false; // Multicast ff00::/8
  if (lower.startsWith('2001:db8:') || lower.startsWith('2001:0db8:')) return false; // Documentation
  return true;
}

/**
 * Returns true only for syntactically valid, globally routable public IPs.
 * Rejects loopback, RFC1918, CGNAT, link-local, ULA, and malformed tokens.
 */
export function isPublicIpAddress(raw: string): boolean {
  const ip = stripIpToken(raw);
  const family = net.isIP(ip);
  if (family === 4) return isPublicIpv4(ip);
  if (family === 6) return isPublicIpv6(ip);
  return false;
}

/**
 * Extract the leftmost globally routable client IP from an X-Forwarded-For
 * header (or remoteAddress string). Returns null if no public IP is present.
 */
export function extractPublicClientIp(rawHeader: string | string[] | undefined): string | null {
  if (!rawHeader) return null;
  const joined = Array.isArray(rawHeader) ? rawHeader.join(',') : rawHeader;
  for (const part of joined.split(',')) {
    const ip = stripIpToken(part);
    if (!ip) continue;
    if (isPublicIpAddress(ip)) {
      return ip;
    }
  }
  return null;
}

export class HostLocationService {
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly coarseCacheTtlMs: number;
  private readonly reverseGeocodeCacheTtlMs: number;
  private readonly getLanguage?: () => string;

  private coarseCache: { value: CoarseLocation; expiresAt: number } | null = null;
  private ipCoarseCache = new Map<string, { value: CoarseLocation; expiresAt: number }>();
  private reverseGeocodeCache = new Map<string, { value: PreciseLocation; expiresAt: number }>();

  constructor(options: HostLocationServiceOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? (() => Date.now());
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.coarseCacheTtlMs = options.coarseCacheTtlMs ?? DEFAULT_COARSE_CACHE_TTL_MS;
    this.reverseGeocodeCacheTtlMs = options.reverseGeocodeCacheTtlMs ?? DEFAULT_REVERSE_GEOCODE_CACHE_TTL_MS;
    this.getLanguage = options.getLanguage;
  }

  /**
   * IP-based coarse lookup: BigDataCloud first, ip-api.com on any failure.
   * The successful result is cached in memory for coarseCacheTtlMs (6h default).
   */
  async getCoarseLocation(): Promise<CoarseLocation> {
    if (this.coarseCache && this.coarseCache.expiresAt > this.now()) {
      return this.coarseCache.value;
    }
    let primaryError: unknown;
    try {
      const value = await this.fetchBigDataCloudCoarse();
      this.coarseCache = { value, expiresAt: this.now() + this.coarseCacheTtlMs };
      return value;
    } catch (error) {
      primaryError = error;
    }
    try {
      const value = await this.fetchIpApiCoarse();
      this.coarseCache = { value, expiresAt: this.now() + this.coarseCacheTtlMs };
      return value;
    } catch (fallbackError) {
      throw new Error(
        `IP-based location lookup failed — BigDataCloud: ${errorMessage(primaryError)}; ip-api.com: ${errorMessage(fallbackError)}`,
      );
    }
  }

  /**
   * IP-based coarse lookup for a specific remote client's public IP (used in
   * server mode for the connected phone's X-Forwarded-For address instead of
   * the cloud container's own egress IP). Cached per (ip, language).
   */
  async getCoarseLocationForIp(rawClientIp: string): Promise<CoarseLocation> {
    const clientIp = stripIpToken(rawClientIp);
    if (!isPublicIpAddress(clientIp)) {
      throw new Error(`Invalid or non-public client IP address: ${rawClientIp}`);
    }
    const lang = this.language();
    const cacheKey = `${clientIp}|${lang}`;
    const cached = this.ipCoarseCache.get(cacheKey);
    if (cached && cached.expiresAt > this.now()) {
      return cached.value;
    }

    let primaryError: unknown;
    try {
      const value = await this.fetchIpApiCoarse(clientIp, MOBILE_CLIENT_IP_ACCURACY_NOTE);
      this.setIpCoarseCache(cacheKey, value);
      return value;
    } catch (error) {
      primaryError = error;
    }

    try {
      const value = await this.fetchIpWhoIsCoarse(clientIp, MOBILE_CLIENT_IP_ACCURACY_NOTE);
      this.setIpCoarseCache(cacheKey, value);
      return value;
    } catch (fallbackError) {
      throw new Error(
        `Client IP location lookup failed — ip-api.com: ${errorMessage(primaryError)}; ipwho.is: ${errorMessage(fallbackError)}`,
      );
    }
  }

  /**
   * Reverse-geocode an OS (WGS-84) fix through BigDataCloud — WGS-84-safe, so
   * no GCJ-02 conversion is needed. Short cache keyed by rounded coords.
   */
  async reverseGeocode(fix: SystemFix): Promise<PreciseLocation> {
    const latitude = Number(fix.latitude);
    const longitude = Number(fix.longitude);
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
      throw new Error(`Invalid system fix coordinates: ${fix.latitude}, ${fix.longitude}`);
    }
    const lang = this.language();
    const cacheKey = `${latitude.toFixed(4)},${longitude.toFixed(4)}|${lang}`;
    const cached = this.reverseGeocodeCache.get(cacheKey);
    if (cached && cached.expiresAt > this.now()) {
      return cached.value;
    }
    const url = `https://api.bigdatacloud.net/data/reverse-geocode-client?latitude=${latitude}&longitude=${longitude}&localityLanguage=${lang}`;
    const data = await this.fetchJson<BigDataCloudResponse>(url, 'BigDataCloud');
    const mapped = this.mapBigDataCloud(data);
    const accuracyMeters = typeof fix.accuracyMeters === 'number' && Number.isFinite(fix.accuracyMeters)
      ? Math.round(fix.accuracyMeters)
      : undefined;
    const value: PreciseLocation = {
      granularity: 'precise',
      source: 'system',
      provider: 'bigdatacloud',
      ...mapped,
      ...(accuracyMeters != null ? { accuracyMeters } : {}),
      accuracyNote: accuracyMeters != null
        ? `OS-reported device location (±${accuracyMeters} m), reverse-geocoded by BigDataCloud. This is NOT a confirmed delivery address — confirm the full address with the user before ordering anything.`
        : 'OS-reported device location, reverse-geocoded by BigDataCloud. This is NOT a confirmed delivery address — confirm the full address with the user before ordering anything.',
      fetchedAt: new Date(this.now()).toISOString(),
    };
    this.reverseGeocodeCache.set(cacheKey, { value, expiresAt: this.now() + this.reverseGeocodeCacheTtlMs });
    return value;
  }

  private setIpCoarseCache(cacheKey: string, value: CoarseLocation): void {
    if (this.ipCoarseCache.size >= MAX_IP_COARSE_CACHE_ENTRIES && !this.ipCoarseCache.has(cacheKey)) {
      const oldestKey = this.ipCoarseCache.keys().next().value;
      if (oldestKey !== undefined) this.ipCoarseCache.delete(oldestKey);
    }
    this.ipCoarseCache.set(cacheKey, { value, expiresAt: this.now() + this.coarseCacheTtlMs });
  }

  private language(): 'zh' | 'en' {
    const raw = (this.getLanguage?.() ?? 'en').toLowerCase();
    return raw.startsWith('zh') ? 'zh' : 'en';
  }

  private async fetchJson<T>(url: string, provider: string): Promise<T> {
    const response = await this.fetchImpl(url, {
      signal: AbortSignal.timeout(this.timeoutMs),
      headers: { accept: 'application/json' },
    });
    if (!response.ok) {
      throw new Error(`${provider} returned HTTP ${response.status}`);
    }
    return (await response.json()) as T;
  }

  private async fetchBigDataCloudCoarse(): Promise<CoarseLocation> {
    // Without latitude/longitude params the endpoint does an IP-based lookup.
    const url = `https://api.bigdatacloud.net/data/reverse-geocode-client?localityLanguage=${this.language()}`;
    const data = await this.fetchJson<BigDataCloudResponse>(url, 'BigDataCloud');
    const mapped = this.mapBigDataCloud(data);
    return {
      granularity: 'coarse',
      source: 'ip',
      provider: 'bigdatacloud',
      ...mapped,
      accuracyNote: COARSE_ACCURACY_NOTE,
      fetchedAt: new Date(this.now()).toISOString(),
    };
  }

  private async fetchIpApiCoarse(targetIp?: string, accuracyNote = COARSE_ACCURACY_NOTE): Promise<CoarseLocation> {
    // The free tier is HTTP-only.
    const lang = this.language() === 'zh' ? 'zh-CN' : 'en';
    const ipSegment = targetIp ? encodeURIComponent(targetIp) : '';
    const url = `http://ip-api.com/json/${ipSegment}?lang=${lang}&fields=status,message,country,regionName,city,district,lat,lon,timezone,query`;
    const data = await this.fetchJson<IpApiResponse>(url, 'ip-api.com');
    if (data.status !== 'success') {
      throw new Error(`ip-api.com reported status "${data.status ?? '(missing)'}"${data.message ? `: ${data.message}` : ''}`);
    }
    if (typeof data.lat !== 'number' || typeof data.lon !== 'number'
      || !Number.isFinite(data.lat) || !Number.isFinite(data.lon)) {
      throw new Error('ip-api.com returned no usable coordinates');
    }
    return {
      granularity: 'coarse',
      source: 'ip',
      provider: 'ip-api.com',
      country: data.country ?? '',
      region: data.regionName ?? '',
      city: data.city ?? '',
      ...(data.district ? { district: data.district } : {}),
      latitude: data.lat,
      longitude: data.lon,
      ...(data.timezone ? { timezone: data.timezone } : {}),
      accuracyNote,
      fetchedAt: new Date(this.now()).toISOString(),
    };
  }

  private async fetchIpWhoIsCoarse(targetIp: string, accuracyNote = MOBILE_CLIENT_IP_ACCURACY_NOTE): Promise<CoarseLocation> {
    const lang = this.language() === 'zh' ? 'zh-CN' : 'en';
    const url = `https://ipwho.is/${encodeURIComponent(targetIp)}?lang=${lang}`;
    const data = await this.fetchJson<IpWhoIsResponse>(url, 'ipwho.is');
    if (data.success !== true) {
      throw new Error(`ipwho.is reported failure${data.message ? `: ${data.message}` : ''}`);
    }
    if (typeof data.latitude !== 'number' || typeof data.longitude !== 'number'
      || !Number.isFinite(data.latitude) || !Number.isFinite(data.longitude)) {
      throw new Error('ipwho.is returned no usable coordinates');
    }
    const tz = typeof data.timezone === 'string' ? data.timezone : data.timezone?.id;
    return {
      granularity: 'coarse',
      source: 'ip',
      provider: 'ipwho.is',
      country: data.country ?? '',
      region: data.region ?? '',
      city: data.city ?? '',
      latitude: data.latitude,
      longitude: data.longitude,
      ...(tz && TIMEZONE_NAME_RE.test(tz) ? { timezone: tz } : {}),
      accuracyNote,
      fetchedAt: new Date(this.now()).toISOString(),
    };
  }

  private mapBigDataCloud(data: BigDataCloudResponse): {
    country: string;
    region: string;
    city: string;
    district?: string;
    latitude: number;
    longitude: number;
    timezone?: string;
  } {
    const { latitude, longitude } = data;
    if (typeof latitude !== 'number' || typeof longitude !== 'number'
      || !Number.isFinite(latitude) || !Number.isFinite(longitude)) {
      throw new Error('BigDataCloud returned no usable coordinates');
    }
    const country = data.countryName ?? '';
    const region = data.principalSubdivision ?? '';
    const city = data.city || data.locality || '';

    // The district/subdistrict is the deepest administrative entry whose name
    // differs from the city (e.g. order 8 "东区街道" while the city is order 7).
    // Province/country-level names are excluded so a shallow response does not
    // mislabel the region as the district.
    const administrative = (data.localityInfo?.administrative ?? [])
      .slice()
      .sort((a, b) => (b.order ?? 0) - (a.order ?? 0));
    const districtEntry = administrative.find((entry) => {
      const name = (entry.name ?? '').trim();
      return name !== '' && name !== city && name !== region && name !== country;
    });
    const district = districtEntry?.name?.trim() || undefined;

    const timezone = (data.localityInfo?.informative ?? [])
      .map((entry) => entry.name ?? '')
      .find((name) => TIMEZONE_NAME_RE.test(name)) || undefined;

    return {
      country,
      region,
      city,
      ...(district ? { district } : {}),
      latitude,
      longitude,
      ...(timezone ? { timezone } : {}),
    };
  }
}
