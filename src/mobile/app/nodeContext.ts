import { buildNodeAppUrl, writeLastSelectedNodeId } from '../login/sessionRecovery';

/**
 * Active node context & strict per-node cache isolation helpers (CR-DESK-001).
 *
 * Cloud and Desktop runtimes are strictly isolated: separate SQLite DBs,
 * separate MetaID identities, separate cowork sessions and drafts. To keep
 * client-side state equally clean:
 *   - Every `/app/*` navigation preserves `?node=<nodeId>` when active.
 *   - `/ws` and `/upload` forward `?node=<nodeId>` so the control plane routes
 *     frames to the right node.
 *   - Per-session localStorage caches (openSessionId, sessionDrafts, etc.) are
 *     namespaced under `node:<nodeId>:` for Desktop nodes while keeping legacy
 *     unprefixed keys intact for the Cloud tenant.
 *   - Switching nodes performs a full page navigation so in-memory stores
 *     (`mePointsStore`, `useChat`, `useMetabots`, `useIdentity`) start fresh.
 */

const VALID_NODE_ID_RE = /^[A-Za-z0-9_-]{1,80}$/;

/** Reads and validates the `?node=<nodeId>` query parameter. */
export function getActiveNodeId(search?: string): string | null {
  try {
    const rawSearch = search !== undefined
      ? search
      : (typeof window !== 'undefined' ? window.location.search : '');
    const candidate = new URLSearchParams(rawSearch).get('node')?.trim() ?? '';
    return VALID_NODE_ID_RE.test(candidate) ? candidate : null;
  } catch {
    return null;
  }
}

/** Control plane Desktop node IDs carry the `d_` prefix (CR-DESK-001). */
export function isDesktopNodeId(nodeId: string | null | undefined): boolean {
  return typeof nodeId === 'string' && nodeId.startsWith('d_');
}

/** Control plane accepts `t_` (cloud tenant) and `d_` (desktop) in `?node=`; omit for default cloud. */
export function isRoutableNodeId(nodeId: string | null | undefined): nodeId is string {
  return typeof nodeId === 'string' && (nodeId.startsWith('t_') || nodeId.startsWith('d_'));
}

/**
 * Appends `?node=<nodeId>` to an in-app route (e.g. `/app/`, `/app/notifications`)
 * without disturbing existing query parameters. When `nodeId` is null, returns
 * `path` verbatim so single-cloud routes stay unchanged.
 */
export function buildMobileAppPath(path = '/app/', nodeId?: string | null): string {
  const resolved = nodeId !== undefined ? nodeId : getActiveNodeId();
  if (!resolved) return path;
  try {
    const parsed = new URL(path, 'https://idbots.local');
    parsed.searchParams.set('node', resolved);
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    const sep = path.includes('?') ? '&' : '?';
    return `${path}${sep}node=${encodeURIComponent(resolved)}`;
  }
}

/** Builds the C2 gateway WebSocket URL, forwarding `?node=` when present. */
export function buildNodeGatewayWsUrl(locationLike: {
  protocol: string;
  host: string;
  search?: string;
}): string {
  const protocol = locationLike.protocol === 'https:' ? 'wss' : 'ws';
  const nodeId = getActiveNodeId(locationLike.search ?? '');
  const query = nodeId ? `?node=${encodeURIComponent(nodeId)}` : '';
  return `${protocol}://${locationLike.host}/ws${query}`;
}

/** Builds the upload endpoint URL, forwarding `?node=` when present. */
export function buildNodeUploadUrl(baseUrl: string, nodeId?: string | null): string {
  const resolved = nodeId !== undefined ? nodeId : getActiveNodeId();
  if (!resolved) return baseUrl;
  const sep = baseUrl.includes('?') ? '&' : '?';
  return `${baseUrl}${sep}node=${encodeURIComponent(resolved)}`;
}

/**
 * Returns a `Storage` facade isolated to `nodeId`.
 *
 * - For Desktop nodes (`d_...`): all keys are prefixed with `node:<nodeId>:`.
 * - For the Cloud tenant (null or non-`d_` id): passes through unprefixed keys
 *   so existing cloud sessions and drafts remain intact across upgrades.
 */
export function createNodeScopedStorage(
  baseStorage: Storage | null,
  nodeId: string | null,
): Storage | null {
  if (!baseStorage) return null;
  if (!isDesktopNodeId(nodeId)) {
    return baseStorage;
  }
  const prefix = `node:${nodeId}:`;
  return {
    get length(): number {
      let count = 0;
      for (let i = 0; i < baseStorage.length; i += 1) {
        const key = baseStorage.key(i);
        if (key && key.startsWith(prefix)) count += 1;
      }
      return count;
    },
    clear(): void {
      const toRemove: string[] = [];
      for (let i = 0; i < baseStorage.length; i += 1) {
        const key = baseStorage.key(i);
        if (key && key.startsWith(prefix)) toRemove.push(key);
      }
      for (const key of toRemove) {
        baseStorage.removeItem(key);
      }
    },
    getItem(key: string): string | null {
      return baseStorage.getItem(`${prefix}${key}`);
    },
    key(index: number): string | null {
      let seen = 0;
      for (let i = 0; i < baseStorage.length; i += 1) {
        const k = baseStorage.key(i);
        if (k && k.startsWith(prefix)) {
          if (seen === index) return k.slice(prefix.length);
          seen += 1;
        }
      }
      return null;
    },
    removeItem(key: string): void {
      baseStorage.removeItem(`${prefix}${key}`);
    },
    setItem(key: string, value: string): void {
      baseStorage.setItem(`${prefix}${key}`, value);
    },
  };
}

/**
 * Switches to another node via a full navigation so the WebSocket, gateway
 * shim, and all in-memory React/module stores re-initialize cleanly for that
 * node.
 */
export function switchToNode(
  nodeId: string | null,
  options?: { navigate?: (url: string) => void; storage?: Storage | null },
): void {
  const routable = isRoutableNodeId(nodeId) ? nodeId : null;
  writeLastSelectedNodeId(routable, options?.storage);
  const targetUrl = buildNodeAppUrl(routable);
  if (options?.navigate) {
    options.navigate(targetUrl);
    return;
  }
  if (typeof window !== 'undefined') {
    window.location.assign(targetUrl);
  }
}
