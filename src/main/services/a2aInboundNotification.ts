import type { NotificationService } from './notificationService';

export interface A2AInboundNotificationEvent {
  sessionId: string;
  localMetabotId: number;
  localMetabotName: string;
  peerGlobalMetaId: string;
  peerName: string | null;
  peerMessageText: string;
  autoReplied: boolean;
}

export function isOwnLocalMetabotPeer(peerGlobalMetaId: string, ownGlobalMetaIds: readonly string[]): boolean {
  const peer = peerGlobalMetaId.trim().toLowerCase();
  return Boolean(peer) && ownGlobalMetaIds.some((id) => id.trim().toLowerCase() === peer);
}

export function shouldRecordA2AInboundNotification(
  event: Pick<A2AInboundNotificationEvent, 'peerGlobalMetaId' | 'peerMessageText'>,
  ownGlobalMetaIds: readonly string[],
): boolean {
  return Boolean(event.peerMessageText.trim())
    && Boolean(event.peerGlobalMetaId.trim())
    && !isOwnLocalMetabotPeer(event.peerGlobalMetaId, ownGlobalMetaIds);
}

/** Best-effort owner-notification bridge: a store fault never enters the chat pipeline. */
export function recordA2AInboundOwnerNotification(
  service: Pick<NotificationService, 'recordPrivateChatInbound'>,
  event: A2AInboundNotificationEvent,
  input: {
    ownGlobalMetaIds: readonly string[];
    language?: string;
    now?: number;
    log?: (message: string, error: unknown) => void;
  },
): boolean {
  if (!shouldRecordA2AInboundNotification(event, input.ownGlobalMetaIds)) return false;
  try {
    return service.recordPrivateChatInbound({
      sessionId: event.sessionId,
      metabotId: event.localMetabotId,
      botName: event.localMetabotName,
      peerName: event.peerName,
      autoReplied: event.autoReplied,
      now: input.now ?? Date.now(),
      language: input.language,
    });
  } catch (error) {
    input.log?.('[Notification] Failed to record inbound A2A message:', error);
    return false;
  }
}
