// The workspace comes from the conversation, never from a default actor.
// Main and renderer must agree even when a Twin also has Studio open.
interface Conversation {
  id: string;
  metabotId?: number | null;
  sessionType?: string;
  assistantMode?: boolean;
  autoOrigin?: string | null;
  hiddenFromSessionList?: boolean;
  imChannel?: string | null;
  imConversationId?: string | null;
  peerGlobalMetaId?: string | null;
}

export function localWorkbenchScope(session?: Conversation | null) {
  if (!session?.id?.trim() || session.sessionType !== 'standard' || session.assistantMode
    || session.autoOrigin || session.hiddenFromSessionList || session.imChannel
    || session.imConversationId || session.peerGlobalMetaId) return null;
  const { metabotId } = session;
  if (metabotId == null || !Number.isSafeInteger(metabotId) || metabotId <= 0) return null;
  return { sessionId: session.id, metabotId };
}

export function isWorkbenchRole(role?: string | null): role is 'worker' | 'twin' {
  return role === 'worker' || role === 'twin';
}
