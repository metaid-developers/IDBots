import { useCallback, useEffect, useRef, useState } from 'react';
import { signLocalFileUrlUncached } from '@/services/localFileUrl';

/**
 * Pinned inline media URLs.
 *
 * Unlike `useLocalFileUrl` these never enter the shared signed-URL cache:
 * the cache's refresh timer would keep re-signing every media path in the
 * chat forever, and a rotated src would re-download every visible image and
 * restart playing video/audio. Instead a module-level pinned map holds one
 * inline URL per path for the document lifetime — opening the viewer on an
 * image the grid already loaded reuses the exact same URL, so the browser's
 * own image cache serves it with no second download, no spinner and NO new
 * `gateway:file:sign` call. When a media element errors (an expired token is
 * the common cause), `retry()` re-signs uncached and replaces the map entry.
 */

/** path → pinned inline URL, shared by every card and the viewer. */
const pinnedUrls = new Map<string, string>();
/** path → in-flight first sign, so concurrent mounts sign only once. */
const inflightSigns = new Map<string, Promise<string>>();

function signAndPin(path: string): Promise<string> {
  const inflight = inflightSigns.get(path);
  if (inflight) return inflight;
  const promise = signLocalFileUrlUncached(path, { disposition: 'inline' })
    .then((url) => {
      pinnedUrls.set(path, url);
      return url;
    })
    .finally(() => {
      inflightSigns.delete(path);
    });
  inflightSigns.set(path, promise);
  return promise;
}

/** First use: reuse the pinned URL when one exists, otherwise sign once. */
function ensurePinnedUrl(path: string): Promise<string> {
  const pinned = pinnedUrls.get(path);
  if (pinned) return Promise.resolve(pinned);
  return signAndPin(path);
}

/** Retry: always a fresh sign (the pinned URL proved broken), replacing the entry. */
function resignPinnedUrl(path: string): Promise<string> {
  return signAndPin(path);
}

/** Read a previously pinned inline URL without triggering a new sign. */
export function getPinnedMediaUrl(path: string): string | null {
  return pinnedUrls.get(path) ?? null;
}

/** Test hook: drop every pinned URL. */
export function clearPinnedMediaUrls(): void {
  pinnedUrls.clear();
}

/** Test hook: seed a pinned URL so structure tests reach the loaded markup. */
export function pinMediaUrlForTests(path: string, url: string): void {
  pinnedUrls.set(path, url);
}

export function usePinnedMediaUrl(path: string): {
  url: string | null;
  error: boolean;
  retry: () => void;
} {
  const [url, setUrl] = useState<string | null>(() => pinnedUrls.get(path) ?? null);
  const [error, setError] = useState(false);
  const generation = useRef(0);

  useEffect(() => {
    let cancelled = false;
    const ticket = ++generation.current;
    const pinned = pinnedUrls.get(path);
    if (pinned) {
      setUrl(pinned);
      setError(false);
      return () => {
        cancelled = true;
      };
    }
    setUrl(null);
    setError(false);
    ensurePinnedUrl(path)
      .then((resolved) => {
        if (!cancelled && generation.current === ticket) setUrl(resolved);
      })
      .catch(() => {
        if (!cancelled && generation.current === ticket) setError(true);
      });
    return () => {
      cancelled = true;
    };
  }, [path]);

  const retry = useCallback(() => {
    const ticket = ++generation.current;
    setError(false);
    resignPinnedUrl(path)
      .then((resolved) => {
        if (generation.current === ticket) setUrl(resolved);
      })
      .catch(() => {
        if (generation.current === ticket) setError(true);
      });
  }, [path]);

  return { url, error, retry };
}
