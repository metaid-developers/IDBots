/**
 * Invite poster save/share pipeline for mobile Web, PWA, and native Capacitor shells.
 *
 * Chain:
 *  1. Native shell with `saveMedia`: publish the rendered PNG blob via `/upload`
 *     + `gateway:file:sign` to a same-origin `/files/{token}` URL and hand it to
 *     `adapter.saveMedia` (writes straight to Android Gallery / iOS Photos on all
 *     shipped shells without requiring a native rebuild). If publishing fails
 *     (e.g. tenant stopped/offline) and native `share` is available, fall back
 *     to sharing the invite URL so the user still gets a working native action.
 *  2. Web / PWA `navigator.share` with image file (trying full payload first,
 *     then `{ files }` alone for browsers that reject combining files + text).
 *     An `AbortError` resolves cleanly as `'cancelled'`.
 *  3. Old native shell without `saveMedia`: prefer native `shareArtifact` for
 *     the invite URL, otherwise throw `UPDATE_REQUIRED` instead of clicking a
 *     dead `data:` anchor in WebView.
 *  4. Plain browser: stream download through an Object URL `<a download>`.
 */

import { toBrowserFileUrl } from '../../../../renderer/services/localFileUrl';
import { DEFAULT_UPLOAD_URL, uploadFile } from '../../../bridge/upload';
import { getMobileElectron } from '../../appBridge';
import { buildNodeUploadUrl, getActiveNodeId } from '../../nodeContext';
import type { MobileNativeHapticStyle } from '../../../native/idbotsNative';

export type InvitePosterSaveOutcome = 'saved' | 'shared' | 'downloaded' | 'link-shared' | 'cancelled';

export interface InvitePosterSaveError extends Error {
  code?: string;
}

export interface InvitePosterSaveAdapter {
  isNative: boolean;
  getCapabilities(): { saveMedia?: boolean; share?: boolean };
  saveMedia(input: { url: string; filename: string; mime: string; kind: 'image' }): Promise<'saved' | 'shared' | 'cancelled'>;
  shareArtifact(input: { url: string; filename: string }): Promise<'shared' | 'cancelled'>;
  triggerHaptic(style?: MobileNativeHapticStyle): void;
}

export interface InvitePosterSharePayload {
  files: File[];
  title?: string;
  text?: string;
}

export interface InvitePosterSaveDeps {
  adapter: InvitePosterSaveAdapter;
  locationOrigin: string;
  publishPosterFile(blob: Blob, filename: string): Promise<string>;
  canShare(data: InvitePosterSharePayload): boolean;
  share(data: InvitePosterSharePayload): Promise<void>;
  downloadBlob(blob: Blob, filename: string): void;
}

function absolutize(url: string, origin: string): string {
  if (/^https?:\/\//i.test(url)) return url;
  if (url.startsWith('/')) return `${origin}${url}`;
  return `${origin}/${url}`;
}

function makeCodedError(code: string, message: string): InvitePosterSaveError {
  const error = new Error(message) as InvitePosterSaveError;
  error.code = code;
  return error;
}

function decodeDataUrlToBlob(dataUrl: string): Blob | null {
  const comma = dataUrl.indexOf(',');
  if (comma < 0) return null;
  const header = dataUrl.slice(0, comma);
  const body = dataUrl.slice(comma + 1);
  if (!/;base64$/i.test(header)) return null;
  const mimeMatch = /^data:([^;]+);base64$/i.exec(header);
  const mime = mimeMatch?.[1] || 'image/png';
  try {
    const binary = atob(body);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return new Blob([bytes], { type: mime });
  } catch {
    return null;
  }
}

/**
 * Convert an HTMLCanvasElement to a PNG Blob, falling back to decoding
 * `toDataURL('image/png')` on WebViews where `toBlob` returns `null`.
 */
export async function canvasToPngBlob(canvas: HTMLCanvasElement): Promise<Blob | null> {
  if (typeof canvas.toBlob === 'function') {
    const blob = await new Promise<Blob | null>((resolve) => {
      try {
        canvas.toBlob((result) => resolve(result), 'image/png');
      } catch {
        resolve(null);
      }
    });
    if (blob && blob.size > 0) return blob;
  }
  if (typeof canvas.toDataURL === 'function') {
    try {
      return decodeDataUrlToBlob(canvas.toDataURL('image/png'));
    } catch {
      return null;
    }
  }
  return null;
}

export async function saveAndShareInvitePoster(
  blob: Blob,
  options: { filename: string; shareUrl: string; title?: string },
  deps: InvitePosterSaveDeps,
): Promise<InvitePosterSaveOutcome> {
  const capabilities = deps.adapter.getCapabilities();

  // (1) Native shell with saveMedia: upload + sign to a same-origin /files/ URL
  // so already-shipped Android & iOS shells save directly to the photo gallery.
  if (capabilities.saveMedia === true) {
    let signedUrl: string;
    try {
      signedUrl = await deps.publishPosterFile(blob, options.filename);
    } catch (publishError) {
      if (capabilities.share === true) {
        const shareOutcome = await deps.adapter.shareArtifact({
          url: options.shareUrl,
          filename: options.filename,
        });
        return shareOutcome === 'cancelled' ? 'cancelled' : 'link-shared';
      }
      throw publishError;
    }
    const url = absolutize(signedUrl, deps.locationOrigin);
    return deps.adapter.saveMedia({
      url,
      filename: options.filename,
      mime: 'image/png',
      kind: 'image',
    });
  }

  // (2) Web / PWA share sheet with image file.
  if (typeof File !== 'undefined') {
    const file = new File([blob], options.filename, { type: 'image/png' });
    const fullPayload: InvitePosterSharePayload = {
      files: [file],
      title: options.title ?? 'IDBots',
      text: options.shareUrl,
    };
    const fileOnlyPayload: InvitePosterSharePayload = { files: [file] };
    const payload = deps.canShare(fullPayload)
      ? fullPayload
      : deps.canShare(fileOnlyPayload)
        ? fileOnlyPayload
        : null;
    if (payload) {
      try {
        await deps.share(payload);
        return 'shared';
      } catch (error) {
        const candidate = error as { name?: unknown } | null;
        if (candidate?.name === 'AbortError') return 'cancelled';
        // NotAllowedError or other share failure: fall through.
      }
    }
  }

  // (3) Old native shell without saveMedia: never click a dead data:/blob: link.
  if (deps.adapter.isNative) {
    if (capabilities.share === true) {
      const shareOutcome = await deps.adapter.shareArtifact({
        url: options.shareUrl,
        filename: options.filename,
      });
      return shareOutcome === 'cancelled' ? 'cancelled' : 'link-shared';
    }
    throw makeCodedError('UPDATE_REQUIRED', 'This app version cannot save media; please update.');
  }

  // (4) Plain browser: object-URL anchor download.
  deps.downloadBlob(blob, options.filename);
  return 'downloaded';
}

export function feedbackKeyForInvitePosterError(error: unknown): string {
  const code = (error as InvitePosterSaveError | null)?.code;
  if (code === 'PERMISSION_DENIED') return 'mobile.media.save.permissionDenied';
  if (code === 'UPDATE_REQUIRED' || code === 'UNAVAILABLE') return 'mobile.media.save.unsupported';
  return 'mobile.me.invite.posterSaveFailed';
}

/** Production deps wiring — tests inject fakes. */
export function createInvitePosterSaveDeps(adapter: InvitePosterSaveAdapter): InvitePosterSaveDeps {
  return {
    adapter,
    locationOrigin: typeof window !== 'undefined' ? window.location.origin : '',
    publishPosterFile: async (blob, filename) => {
      const uploadUrl = buildNodeUploadUrl(DEFAULT_UPLOAD_URL, getActiveNodeId());
      const uploaded = await uploadFile(blob, { name: filename, url: uploadUrl });
      const signed = await getMobileElectron().gateway.fileSign({
        path: uploaded.path,
        disposition: 'attachment',
      });
      if (!signed || !('url' in signed) || typeof signed.url !== 'string' || !signed.url) {
        const detail = signed && 'error' in signed && typeof signed.error === 'string'
          ? signed.error
          : 'Failed to sign invite poster file';
        throw makeCodedError('POSTER_SAVE_FAILED', detail);
      }
      return toBrowserFileUrl(signed.url);
    },
    canShare: (data) => {
      const nav = typeof navigator !== 'undefined'
        ? (navigator as { canShare?: (input: InvitePosterSharePayload) => boolean })
        : undefined;
      if (typeof nav?.canShare !== 'function') return false;
      try {
        return nav.canShare(data) === true;
      } catch {
        return false;
      }
    },
    share: async (data) => {
      const nav = navigator as { share?: (input: InvitePosterSharePayload) => Promise<void> };
      if (typeof nav.share !== 'function') throw new Error('share unavailable');
      await nav.share(data);
    },
    downloadBlob: (blob, filename) => {
      const hasObjectUrl = typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function';
      if (hasObjectUrl) {
        const objectUrl = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = objectUrl;
        link.download = filename;
        link.rel = 'noopener';
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
        setTimeout(() => {
          try {
            URL.revokeObjectURL(objectUrl);
          } catch {
            // Ignore revoke failures on older WebViews.
          }
        }, 10_000);
        return;
      }
      const reader = new FileReader();
      reader.onload = () => {
        if (typeof reader.result !== 'string') return;
        const link = document.createElement('a');
        link.href = reader.result;
        link.download = filename;
        link.rel = 'noopener';
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
      };
      reader.readAsDataURL(blob);
    },
  };
}
