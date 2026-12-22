export interface QueuedMobileBrowserRequest {
  nonce: number;
  uri: string;
  actorId?: string;
  label?: string;
  newTab?: boolean;
}

export interface MobileBrowserRequestQueue<T extends QueuedMobileBrowserRequest> {
  isReady(): boolean;
  setReady(ready: boolean): void;
  submit(request: T, send: (request: T) => boolean): { duplicate: boolean; dispatched: boolean };
  flush(send: (request: T) => boolean): number;
  pendingCount(): number;
}

/**
 * Coordinates open-uri requests with the Browser srcDoc iframe lifecycle.
 * The iframe element exposes contentWindow as soon as it mounts, before its
 * inline script registers its message listener and sends browser-ready.
 * Gating sends on readiness prevents early open-uri messages from being
 * posted into an uninitialized iframe and silently lost.
 */
export function createMobileBrowserRequestQueue<T extends QueuedMobileBrowserRequest>(): MobileBrowserRequestQueue<T> {
  let ready = false;
  let lastNonce = 0;
  const pending: T[] = [];

  return {
    isReady() {
      return ready;
    },
    setReady(nextReady: boolean) {
      ready = nextReady;
    },
    submit(request: T, send: (request: T) => boolean) {
      if (request.nonce === lastNonce) {
        return { duplicate: true, dispatched: false };
      }
      lastNonce = request.nonce;
      if (!ready) {
        pending.push(request);
        return { duplicate: false, dispatched: false };
      }
      if (!send(request)) {
        ready = false;
        pending.push(request);
        return { duplicate: false, dispatched: false };
      }
      return { duplicate: false, dispatched: true };
    },
    flush(send: (request: T) => boolean) {
      if (!ready || pending.length === 0) return 0;
      const batch = pending.splice(0);
      let sent = 0;
      for (let index = 0; index < batch.length; index += 1) {
        if (!send(batch[index])) {
          ready = false;
          pending.unshift(...batch.slice(index));
          break;
        }
        sent += 1;
      }
      return sent;
    },
    pendingCount() {
      return pending.length;
    },
  };
}
