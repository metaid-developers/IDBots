/**
 * Serializes peer-relay turns into a mobile owner chat session.
 *
 * Peer replies can land while the owner-facing Bot is still streaming its own
 * turn (or while an earlier relay turn is running). continueSession throws on
 * an active local turn, so relay prompts are queued per session and retried
 * until the session becomes idle. In-memory only: a restart drops pending
 * relay prompts rather than duplicating chain actions (the peer message stays
 * durable on chain for a follow-up).
 */

export const DEFAULT_MOBILE_PEER_RELAY_MAX_PER_SESSION = 8;
export const DEFAULT_MOBILE_PEER_RELAY_MAX_TOTAL = 64;

export interface MobilePeerRelayTurnQueueDeps {
  getSession(sessionId: string): { status?: string | null; archivedAt?: number | null } | null | undefined;
  continueSession(sessionId: string, prompt: string): Promise<void>;
  retryDelayMs?: number;
  maxWaitMs?: number;
  /** Maximum queued prompts retained per owner session (default 8). */
  maxPerSession?: number;
  /** Maximum queued prompts retained across all sessions globally (default 64). */
  maxTotal?: number;
  now?: () => number;
  setTimeoutFn?: (callback: () => void, ms: number) => unknown;
  clearTimeoutFn?: (handle: unknown) => void;
  log?: (message: string, error?: unknown) => void;
}

export interface MobilePeerRelayTurnQueue {
  enqueue(sessionId: string, prompt: string): void;
  pendingCount(sessionId?: string): number;
  dispose(): void;
}

const BUSY_TURN_RE = /active local turn|cannot continue session|already running|turn is still running|session is running/i;

export function createMobilePeerRelayTurnQueue(deps: MobilePeerRelayTurnQueueDeps): MobilePeerRelayTurnQueue {
  const retryDelayMs = Math.max(1, deps.retryDelayMs ?? 2_000);
  const maxWaitMs = Math.max(retryDelayMs, deps.maxWaitMs ?? 5 * 60_000);
  const maxPerSession = Math.max(1, Math.floor(deps.maxPerSession ?? DEFAULT_MOBILE_PEER_RELAY_MAX_PER_SESSION));
  const maxTotal = Math.max(maxPerSession, Math.floor(deps.maxTotal ?? DEFAULT_MOBILE_PEER_RELAY_MAX_TOTAL));
  const now = deps.now ?? (() => Date.now());
  const schedule = deps.setTimeoutFn ?? ((cb: () => void, ms: number) => {
    const handle = setTimeout(cb, ms);
    (handle as { unref?: () => void }).unref?.();
    return handle;
  });
  const unschedule = deps.clearTimeoutFn ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));

  const queues = new Map<string, string[]>();
  const draining = new Set<string>();
  const deadlines = new Map<string, number>();
  const timers = new Map<string, unknown>();
  let disposed = false;

  const dropSession = (sessionId: string) => {
    queues.delete(sessionId);
    deadlines.delete(sessionId);
    const timer = timers.get(sessionId);
    if (timer !== undefined) {
      unschedule(timer);
      timers.delete(sessionId);
    }
  };

  const scheduleRetry = (sessionId: string) => {
    if (disposed) return;
    if (timers.has(sessionId)) return;
    const deadline = deadlines.get(sessionId) ?? now() + maxWaitMs;
    deadlines.set(sessionId, deadline);
    if (now() >= deadline) {
      deps.log?.(`[MobileRelay] Dropped relay prompt for busy session ${sessionId} after max wait`);
      dropSession(sessionId);
      return;
    }
    const handle = schedule(() => {
      timers.delete(sessionId);
      void drain(sessionId);
    }, retryDelayMs);
    timers.set(sessionId, handle);
  };

  const finish = (sessionId: string) => {
    draining.delete(sessionId);
    const queue = queues.get(sessionId);
    if (!queue || queue.length === 0) {
      queues.delete(sessionId);
      deadlines.delete(sessionId);
      return;
    }
    void drain(sessionId);
  };

  const drain = async (sessionId: string): Promise<void> => {
    if (disposed || draining.has(sessionId)) return;
    const queue = queues.get(sessionId);
    if (!queue || queue.length === 0) {
      queues.delete(sessionId);
      return;
    }
    const session = deps.getSession(sessionId);
    if (!session) {
      deps.log?.(`[MobileRelay] Session ${sessionId} disappeared; dropping ${queue.length} relay prompt(s)`);
      dropSession(sessionId);
      return;
    }
    if (typeof session.archivedAt === 'number' && session.archivedAt > 0) {
      dropSession(sessionId);
      return;
    }
    if (session.status === 'running') {
      scheduleRetry(sessionId);
      return;
    }
    const prompt = queue.shift()!;
    if (queue.length === 0) queues.delete(sessionId);
    draining.add(sessionId);
    deadlines.delete(sessionId);
    try {
      await deps.continueSession(sessionId, prompt);
      finish(sessionId);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (BUSY_TURN_RE.test(message)) {
        // Put the prompt back at the head and retry when the turn settles.
        const current = queues.get(sessionId) ?? [];
        current.unshift(prompt);
        queues.set(sessionId, current);
        draining.delete(sessionId);
        scheduleRetry(sessionId);
        return;
      }
      deps.log?.(`[MobileRelay] Relay turn failed for session ${sessionId}: ${message}`, error);
      finish(sessionId);
    }
  };

  const totalPending = (): number => {
    let total = 0;
    for (const queue of queues.values()) total += queue.length;
    return total;
  };

  return {
    enqueue(sessionId: string, prompt: string) {
      if (disposed || !sessionId.trim() || !prompt.trim()) return;
      const current = queues.get(sessionId) ?? [];
      if (current.length >= maxPerSession) {
        deps.log?.(`[MobileRelay] Session queue cap (${maxPerSession}) reached for ${sessionId}; dropping excess relay prompt.`);
        return;
      }
      if (totalPending() >= maxTotal) {
        deps.log?.(`[MobileRelay] Global queue cap (${maxTotal}) reached; dropping excess relay prompt for ${sessionId}.`);
        return;
      }
      current.push(prompt);
      queues.set(sessionId, current);
      void drain(sessionId);
    },
    pendingCount(sessionId?: string) {
      if (sessionId) return queues.get(sessionId)?.length ?? 0;
      return totalPending();
    },
    dispose() {
      disposed = true;
      for (const timer of timers.values()) unschedule(timer);
      timers.clear();
      queues.clear();
      deadlines.clear();
      draining.clear();
    },
  };
}
