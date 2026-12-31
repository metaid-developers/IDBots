import { useEffect, useMemo, useReducer, useState } from 'react';

type Page<T> = { rows: T[]; total: number };
type Read<T> = () => Promise<Page<T>>;

// IPC may already be in flight when another Bot, query or section is picked.
// Cancellation must cover the response (including errors), not only the timer.
export function watchArchivePage<T>(
  read: Read<T>, receive: (page: Page<T> | null) => void, delay = 0,
) {
  let current = true;
  const start = async () => {
    let page: Page<T> | null;
    try {
      page = await read();
    } catch {
      page = null;
    }
    if (current) receive(page);
  };
  const timer = delay ? setTimeout(start, delay) : undefined;
  if (!timer) void start();
  return () => {
    current = false;
    if (timer) clearTimeout(timer);
  };
}

export function archivePageIndex(total: number, pageSize: number, index: number) {
  return Math.max(0, Math.min(index, Math.ceil(total / pageSize) - 1));
}

export function useArchivePage<T>(
  active: boolean, read: Read<T>, index: number, setIndex: (index: number) => void, pageSize: number, delay = 0,
) {
  const [revision, refresh] = useReducer((value: number) => value + 1, 0);
  const key = useMemo(() => ({ read, revision }), [read, revision]);
  const [result, setResult] = useState<{ key: typeof key; page: Page<T> | null } | null>(null);
  useEffect(() => {
    if (!active) {
      setResult(null);
      return;
    }
    return watchArchivePage(key.read, page => {
      // A restore can remove the last row of the last page. Use the new
      // count, not the page or filter that initiated the restore.
      const resolved = page && archivePageIndex(page.total, pageSize, index);
      if (resolved !== null && resolved !== index) setIndex(resolved);
      else setResult({ key, page });
    }, delay);
  }, [active, delay, index, key, pageSize, setIndex]);

  // Hide the previous list during debounce, before the effect runs.
  const page = result?.key === key ? result.page : undefined;
  return { rows: page?.rows ?? [], total: page?.total ?? 0, loading: page === undefined,
    error: page === null, refresh };
}
