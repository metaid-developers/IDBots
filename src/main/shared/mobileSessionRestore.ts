/**
 * Shared default-session selection for the mobile client (cold-start bootstrap,
 * CoworkSessionController.restore, and the mock bridge).
 *
 * Desktop IDBots keeps the owner's primary conversations in Studio: rows with
 * `sessionType: 'browser'` and `assistantMode: true` (see
 * `renderer/services/browserCowork.ts`, `main.ts cowork:session:createGreeting`
 * `surface: 'studio'`, and `studioChiefOfStaffService.resolveActiveStudioSessionId`).
 * Mobile previously treated only `standard` rows as restorable, so the first
 * time a phone connected to a bound Desktop node it found no candidate and fell
 * through to `createGreeting` — creating a fresh "Welcome" session and running
 * the first-run onboarding greeting on the Desktop instead of opening the
 * owner's latest Studio conversation.
 *
 * Selection mirrors Desktop's `resolvePrimaryTwinOwnerSession` ordering:
 *   1. The most recently active Studio owner session (`browser` +
 *      `assistantMode: true`);
 *   2. Otherwise the existing standard-owner fallback (running first, then
 *      updatedAt desc).
 * Autonomous (`autoOrigin`), hidden, archived, A2A/group, and explicit
 * non-assistant browser (unattended Bot Browser) rows are never selected.
 */

export interface MobileRestorableSessionSummary {
  id?: unknown;
  metabotId?: unknown;
  sessionType?: unknown;
  assistantMode?: unknown;
  autoOrigin?: unknown;
  hiddenFromSessionList?: unknown;
  archivedAt?: unknown;
  status?: unknown;
  updatedAt?: unknown;
}

function isOwnerCandidate(session: MobileRestorableSessionSummary): boolean {
  if (!session || typeof session !== 'object') return false;
  if (session.autoOrigin) return false;
  if (session.hiddenFromSessionList === true) return false;
  if (session.archivedAt != null) return false;
  return true;
}

/**
 * Desktop Studio owner conversation: `browser` projector session running
 * assistant mode. `!== false` mirrors `resolveActiveStudioSessionId`'s list
 * filter and keeps summaries from older Desktop nodes that predate the
 * `assistantMode` field restorable; explicit `false` is an unattended Bot
 * Browser row and is excluded.
 */
export function isStudioOwnerSessionSummary(session: MobileRestorableSessionSummary): boolean {
  return isOwnerCandidate(session)
    && session.sessionType === 'browser'
    && session.assistantMode !== false;
}

/** Standard human↔MetaBot owner conversation (legacy rows may omit sessionType). */
export function isStandardOwnerSessionSummary(session: MobileRestorableSessionSummary): boolean {
  if (!isOwnerCandidate(session)) return false;
  return !session.sessionType || session.sessionType === 'standard';
}

function updatedAtOf(session: MobileRestorableSessionSummary): number {
  const value = session.updatedAt;
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/**
 * Picks the session id the mobile client should open by default for
 * `metabotId` on the active node. Returns null only when the node has no
 * restorable owner conversation at all (the caller may then create a greeting).
 */
export function pickMobileRestoreSessionId(
  sessions: ReadonlyArray<MobileRestorableSessionSummary>,
  metabotId: number | null | undefined,
): string | null {
  if (typeof metabotId !== 'number' || !Number.isFinite(metabotId)) return null;
  const candidates = (Array.isArray(sessions) ? sessions : []).filter((entry) => (
    entry != null
    && typeof entry === 'object'
    && entry.metabotId === metabotId
    && typeof entry.id === 'string'
    && entry.id.length > 0
  ));

  // 1. Studio owner session: latest activity wins (Desktop Studio resolves its
  //    current conversation by updatedAt, not running-first).
  let studioId: string | null = null;
  let studioUpdatedAt = Number.NEGATIVE_INFINITY;
  for (const entry of candidates) {
    if (!isStudioOwnerSessionSummary(entry)) continue;
    const updatedAt = updatedAtOf(entry);
    if (studioId === null || updatedAt > studioUpdatedAt) {
      studioId = entry.id as string;
      studioUpdatedAt = updatedAt;
    }
  }
  if (studioId) return studioId;

  // 2. Standard owner fallback: preserve the existing mobile restore contract
  //    (running first, then updatedAt desc; stable on ties).
  let standardId: string | null = null;
  let standardRunning = false;
  let standardUpdatedAt = Number.NEGATIVE_INFINITY;
  for (const entry of candidates) {
    if (!isStandardOwnerSessionSummary(entry)) continue;
    const running = entry.status === 'running';
    const updatedAt = updatedAtOf(entry);
    if (
      standardId === null
      || (running && !standardRunning)
      || (running === standardRunning && updatedAt > standardUpdatedAt)
    ) {
      standardId = entry.id as string;
      standardRunning = running;
      standardUpdatedAt = updatedAt;
    }
  }
  return standardId;
}
