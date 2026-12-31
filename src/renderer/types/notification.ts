export type AgentNotificationCategory = 'work' | 'action' | 'report' | 'system';
export type AgentNotificationPriority = 'normal' | 'high';

export type AgentNotificationTarget =
  // `crossUser` (CR-WSA-007) marks a notification about a cross-user conversation
  // (Bot private chat, group task). It rides the target JSON to the control
  // plane, which does not deliver such a notification to iOS devices. Renderers
  // ignore it.
  | { kind: 'session'; sessionId: string; crossUser?: boolean }
  | { kind: 'task'; taskId: string }
  | { kind: 'scheduled_run'; taskId: string; runId: string; sessionId: string | null }
  | { kind: 'bot_automation'; metabotId: number; section: 'surf' | 'daily_report'; runId?: string };

export interface AgentNotification {
  eventId: string;
  type: string;
  category: AgentNotificationCategory;
  createdAt: number;
  metabotId: number | null;
  sessionId: string | null;
  taskId: string | null;
  runId: string | null;
  title: string;
  body: string;
  priority: AgentNotificationPriority;
  target: AgentNotificationTarget;
  readAt: number | null;
}

export interface AgentNotificationInput extends Omit<AgentNotification, 'createdAt' | 'readAt'> {
  createdAt?: number;
}

export interface AgentNotificationCursor {
  createdAt: number;
  eventId: string;
}

export interface AgentNotificationListOptions {
  category?: AgentNotificationCategory;
  unreadOnly?: boolean;
  limit?: number;
  before?: AgentNotificationCursor | null;
}

export interface AgentNotificationListResult {
  items: AgentNotification[];
  nextCursor: AgentNotificationCursor | null;
}

export interface AgentNotificationChangedEvent {
  eventId: string;
  /** Only present on a fresh insert, never a read or resolution. */
  insertedType?: string;
}
