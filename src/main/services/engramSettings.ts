/**
 * Per-MetaBot PIN Engram on-chain memory policy settings.
 *
 * Persisted via metabot_settings and whitelisted in metabotSettingsService so
 * users can tune how densely each MetaBot anchors its memories onto the chain:
 *
 *   - 'off':        Local-only Engram synaptic graph & temporal existence anchor.
 *                   No automatic /protocols/metabot-engram PIN broadcasts.
 *   - 'standard':   (Default) Balanced / restrained mode — nightly dream
 *                   consolidation, self-identity/boundary evolutions, and
 *                   explicit milestones publish encrypted Engram PINs.
 *   - 'continuous': High-density continuous persistence — everything in
 *                   'standard' plus durable long-term memory consolidations
 *                   (throttled + daily capped so chat bursts never spam UTXOs).
 */

import type { MetabotStore } from '../metabotStore';

export interface EngramSettingsReader {
  getMetabotSetting(metabotId: number, key: string): string | null;
}

export type EngramChainPolicy = 'off' | 'standard' | 'continuous';

export const ENGRAM_CHAIN_POLICY_KEY = 'engram.chainPolicy';
export const DEFAULT_ENGRAM_CHAIN_POLICY: EngramChainPolicy = 'standard';

/** Safety caps for 'continuous' mode so rapid chats never flood UTXOs or fees. */
export const ENGRAM_CONTINUOUS_DAILY_CAP = 24;
export const ENGRAM_CONTINUOUS_MIN_INTERVAL_MS = 10 * 60 * 1000;
/** Daily cap for 'standard' mode (dream + identity evolution + milestones). */
export const ENGRAM_STANDARD_DAILY_CAP = 6;

const VALID_POLICIES: ReadonlySet<string> = new Set(['off', 'standard', 'continuous']);

export function normalizeEngramChainPolicyValue(value: unknown): EngramChainPolicy | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toLowerCase();
  if (!VALID_POLICIES.has(normalized)) return null;
  return normalized as EngramChainPolicy;
}

export function resolveEngramChainPolicy(
  reader: EngramSettingsReader,
  metabotId: number,
): EngramChainPolicy {
  const raw = reader.getMetabotSetting(metabotId, ENGRAM_CHAIN_POLICY_KEY);
  return normalizeEngramChainPolicyValue(raw) ?? DEFAULT_ENGRAM_CHAIN_POLICY;
}

/** Compile-time check that MetabotStore satisfies the reader contract. */
export const __metabotStoreIsEngramSettingsReader = (
  store: MetabotStore,
): EngramSettingsReader => store;
