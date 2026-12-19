import type { LongTermEvent } from '../types/longTermTask';

// Input is newest first. Keep the latest copy, without changing the audit log.
export function visibleTaskEvents(events: readonly LongTermEvent[]): LongTermEvent[] {
  const latest = new Map<string, number>();
  return events.filter(event => {
    if (event.kind !== 'submitted' || !event.detail || !event.subtaskId) return true;
    const at = Date.parse(event.createdAt);
    if (!Number.isFinite(at)) return true;
    const key = JSON.stringify([event.taskId, event.subtaskId, event.actor, event.detail]);
    const previous = latest.get(key);
    if (previous !== undefined && Math.abs(previous - at) < 60_000) return false;
    latest.set(key, at);
    return true;
  });
}
