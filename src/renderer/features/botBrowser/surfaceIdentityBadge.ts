/** The live roster owns the Twin identity. Use stored details while it loads. */

export interface SurfaceIdentityRosterEntry {
  id: number;
  name: string;
  avatar: string | null;
  metabot_type: string;
}

export interface SurfaceIdentityCandidate {
  /** The open session's owning MetaBot id; null for unattributed sessions. */
  id: number | null;
  /** Summary-row display name fallback (may be null). */
  name: string | null;
  /** Summary-row avatar fallback (may be null). */
  avatar: string | null;
}

export interface ResolvedSurfaceIdentity {
  name: string;
  avatar: string | null;
  isTwin: boolean;
}

/**
 * Resolve the badge identity: the roster hit wins for every field (name,
 * avatar, twin-ness); the summary-row fallback fills the gaps only where the
 * roster has no hit. No resolvable name resolves to null — the badge renders
 * nothing rather than an empty control.
 */
export function resolveSurfaceIdentityBadge(
  roster: readonly SurfaceIdentityRosterEntry[],
  candidate: SurfaceIdentityCandidate,
): ResolvedSurfaceIdentity | null {
  const rosterHit = candidate.id != null
    ? roster.find((entry) => entry.id === candidate.id) ?? null
    : null;
  const name = (rosterHit?.name ?? candidate.name ?? '').trim();
  if (!name) return null;
  return {
    name,
    // The roster is authoritative even when it carries a null avatar: a null
    // there means the bot row really has no avatar right now (fresh read),
    // not "unknown".
    avatar: rosterHit ? (rosterHit.avatar ?? null) : (candidate.avatar ?? null),
    isTwin: rosterHit?.metabot_type === 'twin',
  };
}
