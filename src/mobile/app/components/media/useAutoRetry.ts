import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * Auto-retry-once wrapper state shared by image/video/audio tiles: the first
 * element error re-signs the URL (a rotated/expired token is the common
 * failure); only the second failure shows the error tile.
 */
export function useAutoRetry(
  retry: () => void,
  resetKey: string,
): { failed: boolean; onMediaError: () => void; manualRetry: () => void } {
  const retried = useRef(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    retried.current = false;
    setFailed(false);
  }, [resetKey]);

  const onMediaError = useCallback(() => {
    if (!retried.current) {
      retried.current = true;
      retry();
      return;
    }
    setFailed(true);
  }, [retry]);

  const manualRetry = useCallback(() => {
    retried.current = false;
    setFailed(false);
    retry();
  }, [retry]);

  return { failed, onMediaError, manualRetry };
}
