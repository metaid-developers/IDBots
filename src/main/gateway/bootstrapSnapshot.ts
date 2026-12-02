/**
 * Read-only single-RTT mobile cold-start bootstrap aggregator (`mobile:bootstrap:snapshot`).
 *
 * Composes the existing read-only IPC handlers (redacted `app_config`, metabot
 * roster, skills, cowork config, session list, active session transcript,
 * pending permissions, and unread notification count) into a single WebSocket
 * response frame so the mobile app hydrates in 1 RTT instead of 3 serial RTTs.
 *
 * Pure Node module: no Electron imports, loadable from gateway tests and the
 * gateway E2E fixture as well as `src/main/main.ts`.
 */

import { redactAppConfig } from './restrictions';
import { sanitizeIpcPayload } from '../ipc/sanitize';

export const DEFAULT_BOOTSTRAP_MESSAGE_LIMIT = 200;
export const MAX_BOOTSTRAP_MESSAGE_LIMIT = 200;
/** Keep snapshot frames safely under C2 OUTBOUND_FRAME_MAX_BYTES (8 MiB). */
export const MAX_BOOTSTRAP_SNAPSHOT_BYTES = 4 * 1024 * 1024;

export interface MobileBootstrapSnapshotRequest {
  openSessionId?: string | null;
  explicitNew?: boolean;
  messageLimit?: number;
}

export interface MobileBootstrapSnapshotResponse {
  success: true;
  appConfig: Record<string, unknown> | null;
  metabots: unknown[] | null;
  skills: unknown[] | null;
  coworkConfig: Record<string, unknown> | null;
  sessions: unknown[] | null;
  session: Record<string, unknown> | null;
  pendingPermissions: unknown[] | null;
  unreadNotificationCount: number | null;
  sessionOmitted?: boolean;
}

export type BootstrapInvokeHandler = (
  channel: string,
  clientId: string,
  args: unknown[],
) => Promise<unknown>;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function normalizeMessageLimit(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return DEFAULT_BOOTSTRAP_MESSAGE_LIMIT;
  const rounded = Math.floor(raw);
  if (rounded < 1) return 1;
  if (rounded > MAX_BOOTSTRAP_MESSAGE_LIMIT) return MAX_BOOTSTRAP_MESSAGE_LIMIT;
  return rounded;
}

function resolveDefaultMetabotIdFromList(metabots: unknown[]): number | null {
  let firstId: number | null = null;
  for (const entry of metabots) {
    if (!isPlainRecord(entry) || typeof entry.id !== 'number') continue;
    if (firstId === null) firstId = entry.id;
    if (entry.metabot_type === 'twin') return entry.id;
  }
  return firstId;
}

/**
 * Mirrors `CoworkSessionController.restore` default-session selection:
 * pick the default metabot (twin first, else first bot), then pick its
 * highest-priority standard non-auto session (running first, then updatedAt desc).
 */
export function pickBootstrapSessionId(sessions: unknown[], metabots: unknown[]): string | null {
  const metabotId = resolveDefaultMetabotIdFromList(metabots);
  if (metabotId === null) return null;
  let bestId: string | null = null;
  let bestRunning = false;
  let bestUpdatedAt = -Infinity;
  for (const entry of sessions) {
    if (!isPlainRecord(entry)) continue;
    if (entry.metabotId !== metabotId) continue;
    if (entry.sessionType && entry.sessionType !== 'standard') continue;
    if (entry.autoOrigin) continue;
    if (typeof entry.id !== 'string' || !entry.id) continue;
    const isRunning = entry.status === 'running';
    const updatedAt = typeof entry.updatedAt === 'number' ? entry.updatedAt : 0;
    if (
      bestId === null
      || (isRunning && !bestRunning)
      || (isRunning === bestRunning && updatedAt > bestUpdatedAt)
    ) {
      bestId = entry.id;
      bestRunning = isRunning;
      bestUpdatedAt = updatedAt;
    }
  }
  return bestId;
}

function extractSession(raw: unknown): Record<string, unknown> | null {
  if (!isPlainRecord(raw) || raw.success !== true || !isPlainRecord(raw.session)) return null;
  return raw.session;
}

export function createMobileBootstrapSnapshotHandler(
  invokeHandler: BootstrapInvokeHandler,
  options: { maxSnapshotBytes?: number } = {},
) {
  const maxBytes = options.maxSnapshotBytes ?? MAX_BOOTSTRAP_SNAPSHOT_BYTES;

  return async (
    event: unknown,
    rawRequest?: MobileBootstrapSnapshotRequest,
  ): Promise<MobileBootstrapSnapshotResponse> => {
    const gwEvent = isPlainRecord(event) && isPlainRecord(event.gateway) ? event.gateway : null;
    const clientId = typeof gwEvent?.clientId === 'string' && gwEvent.clientId
      ? gwEvent.clientId
      : 'bootstrap-snapshot';
    const request = isPlainRecord(rawRequest) ? rawRequest : {};
    const explicitNew = request.explicitNew === true;
    const openSessionId = !explicitNew && typeof request.openSessionId === 'string' && request.openSessionId.trim().length > 0
      ? request.openSessionId.trim()
      : null;
    const messageLimit = normalizeMessageLimit(request.messageLimit);

    const safeInvoke = async (channel: string, args: unknown[]): Promise<unknown> => {
      try {
        return await invokeHandler(channel, clientId, args);
      } catch {
        return null;
      }
    };

    const [
      rawAppConfig,
      rawMetabots,
      rawSkills,
      rawCoworkConfig,
      rawSessions,
      rawPending,
      rawUnread,
      rawRequestedSession,
    ] = await Promise.all([
      safeInvoke('store:get', ['app_config']),
      safeInvoke('metabot:list', []),
      safeInvoke('skills:list', []),
      safeInvoke('cowork:config:get', []),
      safeInvoke('cowork:session:list', []),
      safeInvoke('mobile:permission:listPending', []),
      safeInvoke('notification:getUnreadCount', []),
      openSessionId
        ? safeInvoke('cowork:session:get', [openSessionId, { messageLimit }])
        : Promise.resolve(null),
    ]);

    const appConfig = isPlainRecord(rawAppConfig)
      ? (redactAppConfig(sanitizeIpcPayload(rawAppConfig)) as Record<string, unknown>)
      : null;
    const metabots = isPlainRecord(rawMetabots) && rawMetabots.success === true && Array.isArray(rawMetabots.list)
      ? rawMetabots.list
      : null;
    const skills = isPlainRecord(rawSkills) && rawSkills.success === true && Array.isArray(rawSkills.skills)
      ? rawSkills.skills
      : null;
    const coworkConfig = isPlainRecord(rawCoworkConfig) && rawCoworkConfig.success === true && isPlainRecord(rawCoworkConfig.config)
      ? rawCoworkConfig.config
      : null;
    const sessions = isPlainRecord(rawSessions) && rawSessions.success === true && Array.isArray(rawSessions.sessions)
      ? rawSessions.sessions
      : null;
    const pendingPermissions = Array.isArray(rawPending) ? rawPending : null;
    const unreadNotificationCount = isPlainRecord(rawUnread) && rawUnread.success === true && typeof rawUnread.count === 'number'
      ? rawUnread.count
      : null;

    let session = extractSession(rawRequestedSession);
    if (!explicitNew && !session && metabots && sessions) {
      const fallbackSessionId = pickBootstrapSessionId(sessions, metabots);
      if (fallbackSessionId && fallbackSessionId !== openSessionId) {
        const rawFallback = await safeInvoke('cowork:session:get', [fallbackSessionId, { messageLimit }]);
        session = extractSession(rawFallback);
      }
    }

    const payload: MobileBootstrapSnapshotResponse = sanitizeIpcPayload({
      success: true,
      appConfig,
      metabots,
      skills,
      coworkConfig,
      sessions,
      session,
      pendingPermissions,
      unreadNotificationCount,
    }) as MobileBootstrapSnapshotResponse;

    if (payload.session !== null) {
      const byteLength = Buffer.byteLength(JSON.stringify(payload), 'utf8');
      if (byteLength > maxBytes) {
        payload.session = null;
        payload.sessionOmitted = true;
      }
    }

    return payload;
  };
}
