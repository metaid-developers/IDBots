import type http from 'node:http';

/**
 * Client IP resolution with an explicit trusted-proxy hop count.
 *
 * The public edge (Caddy) APPENDS the address it observed to
 * `X-Forwarded-For`; every entry to the left of that one is whatever the
 * caller chose to send. Taking the FIRST entry (the historical behavior) let
 * any client forge a fresh IP per request and walk straight through the
 * per-IP SMS limits — and it would have made the per-phone network-churn guard
 * meaningless. With `trustedProxyHops = 1` (the default: exactly one trusted
 * reverse proxy in front of the control plane) we take the LAST entry, i.e.
 * the one the trusted edge appended.
 *
 * Deployments with an extra hop in front of Caddy (CDN / WAF) must set
 * `CP_TRUSTED_PROXY_HOPS` to the number of proxies they control; a value that
 * is too HIGH trusts a client-supplied entry, a value that is too LOW collapses
 * every caller onto the proxy address.
 */

export const DEFAULT_TRUSTED_PROXY_HOPS = 1;
export const MAX_TRUSTED_PROXY_HOPS = 8;

const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const IPV6_CHARS_RE = /^[0-9a-fA-F:.]+$/;

/** Parses `CP_TRUSTED_PROXY_HOPS`: 0 (ignore XFF entirely) .. MAX. */
export function parseTrustedProxyHops(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') {
    return DEFAULT_TRUSTED_PROXY_HOPS;
  }
  const value = Number(raw.trim());
  if (!Number.isInteger(value) || value < 0 || value > MAX_TRUSTED_PROXY_HOPS) {
    // Deliberately a plain Error: this module stays free of config imports so
    // config.ts can depend on it without an import cycle. loadConfig rewraps
    // it as a ConfigError.
    throw new Error(
      `CP_TRUSTED_PROXY_HOPS must be an integer between 0 and ${MAX_TRUSTED_PROXY_HOPS}, got "${raw}"`,
    );
  }
  return value;
}

/**
 * Normalizes one XFF entry to a bare address, or null when it is not an
 * address at all (garbage entries are dropped, never trusted).
 */
export function normalizeIpEntry(raw: string): string | null {
  let value = raw.trim();
  if (value.length === 0 || value.length > 64) {
    return null;
  }
  if (value.startsWith('[')) {
    const end = value.indexOf(']');
    if (end === -1) {
      return null;
    }
    value = value.slice(1, end);
  } else if (value.indexOf(':') === value.lastIndexOf(':') && value.includes(':')) {
    // Exactly one colon: "host:port" (an IPv4 address with a port).
    value = value.slice(0, value.indexOf(':'));
  }
  if (value.startsWith('::ffff:')) {
    return normalizeIpEntry(value.slice('::ffff:'.length));
  }
  const v4 = IPV4_RE.exec(value);
  if (v4) {
    for (let i = 1; i <= 4; i += 1) {
      const group = v4[i];
      if (group.length > 1 && group.startsWith('0')) {
        return null;
      }
      if (Number(group) > 255) {
        return null;
      }
    }
    return value;
  }
  if (value.includes(':') && IPV6_CHARS_RE.test(value)) {
    return value.toLowerCase();
  }
  return null;
}

function socketAddress(req: http.IncomingMessage): string {
  const remote = req.socket.remoteAddress ?? 'unknown';
  if (remote === '::1') {
    return '127.0.0.1';
  }
  return remote.replace(/^::ffff:/, '');
}

/**
 * The address to attribute a request to. `trustedProxyHops = 0` ignores
 * `X-Forwarded-For` completely (direct exposure, no proxy). Otherwise the
 * hop count is applied from the RIGHT (the trusted side); when the header
 * carries fewer entries than configured, the leftmost entry is used, matching
 * the usual "first untrusted hop" semantics.
 */
export function resolveClientIp(
  req: http.IncomingMessage,
  trustedProxyHops: number = DEFAULT_TRUSTED_PROXY_HOPS,
): string {
  const direct = socketAddress(req);
  if (!Number.isInteger(trustedProxyHops) || trustedProxyHops <= 0) {
    return direct;
  }
  const header = req.headers['x-forwarded-for'];
  const raw = Array.isArray(header) ? header.join(',') : header;
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    return direct;
  }
  const entries: string[] = [];
  for (const part of raw.split(',')) {
    const normalized = normalizeIpEntry(part);
    if (normalized !== null) {
      entries.push(normalized);
    }
  }
  if (entries.length === 0) {
    return direct;
  }
  const index = entries.length - trustedProxyHops;
  return entries[index < 0 ? 0 : index];
}
