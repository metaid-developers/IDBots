/**
 * mediaSave — save-to-phone flow for media card items.
 *
 * Chain (owner decision): fresh attachment-signed URL → native saveMedia
 * capability → web share-sheet with files (≤ 50 MiB) → anchor download. An
 * old native shell with neither capability nor share support gets a typed
 * UPDATE_REQUIRED error instead of a silent dead end.
 *
 * The logic is pure/injectable for tests: every browser or adapter touch
 * goes through MediaSaveDeps.
 */

import { resolveLocalFileUrl } from '@/services/localFileUrl';
import type { MobileMediaItem } from '../../../../main/shared/mobileMediaCard';
import { getPinnedMediaUrl } from './usePinnedMediaUrl';

export type MediaSaveOutcome = 'saved' | 'shared' | 'downloaded' | 'cancelled';

/** Share-sheet blob cap: larger files skip the File round-trip. */
export const MEDIA_SAVE_SHARE_MAX_BYTES = 50 * 1024 * 1024;

export interface MediaSaveAdapter {
  isNative: boolean;
  getCapabilities(): { saveMedia?: boolean };
  saveMedia(input: { url: string; filename: string; mime: string; kind: 'image' | 'video' | 'audio' }): Promise<'saved' | 'shared' | 'cancelled'>;
  triggerHaptic(style?: 'prepare' | 'ready' | 'light' | 'medium' | 'heavy'): void;
}

export interface MediaSaveDeps {
  resolveUrl(path: string, options: { disposition: 'attachment' }): Promise<string>;
  /** Optional already-pinned inline URL for fast browser-cache hits on the web share path. */
  getCachedInlineUrl?(path: string): string | null;
  adapter: MediaSaveAdapter;
  locationOrigin: string;
  fetchBlob(url: string): Promise<Blob>;
  canShareFiles(file: File): boolean;
  shareFiles(file: File): Promise<void>;
  download(url: string, filename: string): void;
  now?(): number;
}

export interface MediaSaveError extends Error {
  code?: string;
}

function absolutize(url: string, origin: string): string {
  if (/^https?:\/\//i.test(url)) return url;
  if (url.startsWith('/')) return `${origin}${url}`;
  return `${origin}/${url}`;
}

function makeCodedError(code: string, message: string): MediaSaveError {
  const error = new Error(message) as MediaSaveError;
  error.code = code;
  return error;
}

export async function saveMediaItem(item: MobileMediaItem, deps: MediaSaveDeps): Promise<MediaSaveOutcome> {
  let attachmentUrlPromise: Promise<string> | null = null;
  const resolveAttachmentUrl = (): Promise<string> => {
    if (!attachmentUrlPromise) {
      attachmentUrlPromise = deps
        .resolveUrl(item.path, { disposition: 'attachment' })
        .then((signed) => absolutize(signed, deps.locationOrigin));
    }
    return attachmentUrlPromise;
  };

  // (2) Native shell with a saveMedia bridge: the OS owns the gallery hand-off.
  if (deps.adapter.getCapabilities().saveMedia === true) {
    const url = await resolveAttachmentUrl();
    const outcome = await deps.adapter.saveMedia({ url, filename: item.name, mime: item.mime, kind: item.kind });
    return outcome;
  }

  // (3) Web share sheet with files — bounded so a huge video never round-trips.
  // Prefer an already-pinned inline URL so the browser serves the bytes from
  // its HTTP cache before the transient user gesture expires.
  const sizeKnown = typeof item.size === 'number' && item.size >= 0;
  if (!sizeKnown || (item.size as number) <= MEDIA_SAVE_SHARE_MAX_BYTES) {
    let shared: MediaSaveOutcome | null = null;
    try {
      const cachedInline = deps.getCachedInlineUrl?.(item.path);
      let blob: Blob;
      if (cachedInline) {
        try {
          blob = await deps.fetchBlob(absolutize(cachedInline, deps.locationOrigin));
        } catch {
          blob = await deps.fetchBlob(await resolveAttachmentUrl());
        }
      } else {
        blob = await deps.fetchBlob(await resolveAttachmentUrl());
      }
      const file = new File([blob], item.name, { type: item.mime });
      if (deps.canShareFiles(file)) {
        try {
          await deps.shareFiles(file);
          shared = 'shared';
        } catch (error) {
          const candidate = error as { name?: unknown } | null;
          if (candidate?.name === 'AbortError') return 'cancelled';
          // NotAllowedError or any other share failure: fall through to download.
        }
      }
    } catch {
      // A fetch failure falls through to the anchor download, which streams.
    }
    if (shared) return shared;
  }

  // (4) Old native shells have neither a download handler nor file share.
  if (deps.adapter.isNative) {
    throw makeCodedError('UPDATE_REQUIRED', 'This app version cannot save media; please update.');
  }

  // (5) Plain browser: the anchor download streams without a blob round-trip.
  const url = await resolveAttachmentUrl();
  deps.download(url, item.name);
  return 'downloaded';
}

/** Production deps wiring — everything else injects fakes. */
export function createMediaSaveDeps(adapter: MediaSaveAdapter): MediaSaveDeps {
  return {
    resolveUrl: (path, options) => resolveLocalFileUrl(path, options),
    getCachedInlineUrl: (path) => getPinnedMediaUrl(path),
    adapter,
    locationOrigin: typeof window !== 'undefined' ? window.location.origin : '',
    fetchBlob: async (url) => {
      const response = await fetch(url, { credentials: 'include' });
      if (!response.ok) throw new Error(`fetch failed: ${response.status}`);
      return response.blob();
    },
    canShareFiles: (file) => {
      const nav = typeof navigator !== 'undefined'
        ? (navigator as { canShare?: (data: { files: File[] }) => boolean })
        : undefined;
      return typeof nav?.canShare === 'function' && nav.canShare({ files: [file] }) === true;
    },
    shareFiles: async (file) => {
      const nav = navigator as { share?: (data: { files: File[] }) => Promise<void> };
      if (typeof nav.share !== 'function') throw new Error('share unavailable');
      await nav.share({ files: [file] });
    },
    download: (url, filename) => {
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = filename;
      anchor.rel = 'noopener';
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
    },
  };
}
