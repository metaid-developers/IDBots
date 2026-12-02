/**
 * The client's IANA time zone, shared by the DSH runtime config (dsh-time-context
 * fallback zone) and every prompt (`clientTimeZone` on the user message source,
 * which resolves the per-request browser-zone line for the model).
 *
 * On desktop, "the client zone" is the host's system zone — the same zone the
 * user sees in their filesystem and on their clock. In mobile cloud / server
 * mode, the container's OS zone may differ from the owner's phone, so the
 * connected mobile client reports its canonical IANA zone via
 * `setClientTimeZoneOverride`.
 *
 * Canonicalized the way the kernel demands: `UTC` or a canonical IANA
 * `Area/Location` name. Anything else (an abbreviation like `CST`, a stale
 * alias, an engine that reports a different resolved name) resolves to
 * undefined and the caller simply omits the zone — dsh-time-context then
 * reports "unavailable" instead of failing the request assembly, which THROWS
 * on a non-canonical value.
 *
 * Deliberately re-resolved on EVERY call (no cache): the read costs
 * microseconds, and caching would freeze the zone for the process lifetime —
 * a user crossing time zones would keep declaring the stale one until
 * restart. Fresh reads let both consumers self-heal: the per-prompt source
 * line follows on the very next turn, and the changed runtime config trips
 * the hub's restart-on-config-change path, rebooting the slot with the new
 * clock zone once its in-flight turns settle.
 */

let clientTimeZoneOverride: string | undefined;

export function normalizeCanonicalTimeZone(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 64) return undefined;
  try {
    const canonical = new Intl.DateTimeFormat('en-US', { timeZone: trimmed }).resolvedOptions().timeZone;
    if (canonical === trimmed) return trimmed;
  } catch {
    // Invalid or non-canonical IANA zone; reject cleanly.
  }
  return undefined;
}

export function setClientTimeZoneOverride(zone: string | null | undefined): string | undefined {
  if (zone == null || zone === '') {
    clientTimeZoneOverride = undefined;
    return undefined;
  }
  const canonical = normalizeCanonicalTimeZone(zone);
  if (canonical) {
    clientTimeZoneOverride = canonical;
  }
  return canonical;
}

export function getClientTimeZoneOverride(): string | undefined {
  return clientTimeZoneOverride;
}

export function currentClientTimeZone(): string | undefined {
  if (clientTimeZoneOverride) {
    return clientTimeZoneOverride;
  }
  try {
    const zone = new Intl.DateTimeFormat('en-US').resolvedOptions().timeZone;
    return normalizeCanonicalTimeZone(zone);
  } catch {
    // fall through: unresolvable zone reads as "unavailable"
  }
  return undefined;
}
