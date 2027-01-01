/**
 * Provider quota-exhaustion memory persisted across app restarts.
 *
 * The runner keeps the account-wide exhausted-provider registry in memory so
 * subsequent turns bypass a dead primary provider for a bounded re-probe
 * window. Persisting the same registry to the kv table stops an app restart
 * from immediately re-probing the dead route and paying a doomed request plus
 * a fallback switch on the first turn after launch.
 */
export const PROVIDER_QUOTA_STATE_KV_KEY = 'cowork.providerQuotaExhausted.v1';

/**
 * Re-probe window: after this much time one real attempt re-tests the
 * exhausted provider (a recharge must recover service without a restart).
 * Raised from 10 to 30 minutes on 2026-12-24 — the first turn after the
 * window paid the failed request plus fallback switch (45-51s first-token
 * turns on 2026-12-24), so a shorter window taxed nearly every session
 * resumption.
 */
export const PROVIDER_QUOTA_REPROBE_AFTER_MS = 30 * 60 * 1000;

export interface ProviderQuotaExhaustionEntry {
  sinceMs: number;
  lastProbeAt: number;
}

/**
 * Parse a persisted exhaustion map, dropping malformed entries and entries
 * whose re-probe window already lapsed (e.g. while the app was closed).
 * Corrupt JSON behaves like no remembered exhaustion.
 */
export function parseProviderQuotaExhaustionState(
  raw: string | null | undefined,
  nowMs: number = Date.now(),
  reprobeAfterMs: number = PROVIDER_QUOTA_REPROBE_AFTER_MS,
): Map<string, ProviderQuotaExhaustionEntry> {
  const entries = new Map<string, ProviderQuotaExhaustionEntry>();
  if (!raw) return entries;
  try {
    const parsed = JSON.parse(raw) as Record<string, { sinceMs?: unknown; lastProbeAt?: unknown }> | null;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return entries;
    for (const [provider, entry] of Object.entries(parsed)) {
      if (!provider) continue;
      const sinceMs = typeof entry?.sinceMs === 'number' && Number.isFinite(entry.sinceMs) ? entry.sinceMs : null;
      const lastProbeAt = typeof entry?.lastProbeAt === 'number' && Number.isFinite(entry.lastProbeAt) ? entry.lastProbeAt : null;
      if (sinceMs == null || lastProbeAt == null) continue;
      // Guard against backward wall-clock skew (`lastProbeAt > nowMs`) so a
      // future timestamp cannot lock out a provider beyond the re-probe window.
      if (lastProbeAt > nowMs || nowMs - lastProbeAt >= reprobeAfterMs) continue;
      entries.set(provider, { sinceMs, lastProbeAt });
    }
  } catch {
    // Corrupt or missing kv state is ignored.
  }
  return entries;
}

/** Serialize the exhaustion map; an empty map returns null so the kv row is deleted. */
export function serializeProviderQuotaExhaustionState(
  entries: ReadonlyMap<string, ProviderQuotaExhaustionEntry>,
): string | null {
  if (entries.size === 0) return null;
  return JSON.stringify(Object.fromEntries(entries));
}
