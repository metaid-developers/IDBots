/**
 * CR-WSA-007 — sessions that belong to a cross-user capability.
 *
 * The App Store iOS shell lists and opens none of them: a private chat between
 * two accounts' Bots, or a group task several accounts' Bots work on, is
 * user-to-user traffic whatever surface it renders on. IM sessions (the
 * owner's own Bot on Feishu, DingTalk, Weixin, or QQ) are stored with
 * `sessionType: 'a2a'` as well but carry an `imChannel`; they are the owner
 * talking to their own Bot and keep their existing behavior.
 *
 * Pure module: no electron or service imports.
 */

export interface CrossUserSessionFacts {
  sessionType?: string | null;
  imChannel?: string | null;
}

export function isCrossUserSession(
  session: CrossUserSessionFacts | null | undefined,
): boolean {
  if (!session) return false;
  if (session.sessionType === 'group_task') return true;
  return session.sessionType === 'a2a' && !session.imChannel;
}

/** What an App Store client is told when it asks for a cross-user session by id. */
export const CROSS_USER_SESSION_MESSAGE = 'This conversation is not available in the iOS app.';
