/**
 * `mobile-media-card` fence payload (v1) — shared grammar between the
 * server-mode `mobile_show_media` tool (main process emits it) and the phone
 * chat (src/mobile/app renders it as a standalone media bubble).
 *
 * Media sources are LOCAL workspace files only: the bot downloads remote
 * media first and hands absolute paths. The phone resolves each path to a
 * signed `/files/{token}` URL through the existing `gateway:file:sign`
 * channel — no new gateway route, no new IPC.
 *
 * Deliberately NO svg: an SVG opened same-origin can run script.
 *
 * Dependency-free: loadable from plain node, the electron main bundle, the
 * renderer and the mobile bundle alike.
 */

export const MOBILE_MEDIA_CARD_FENCE_TAG = 'mobile-media-card';
export const MOBILE_MEDIA_MAX_ITEMS = 9;
export const MOBILE_MEDIA_TITLE_MAX_CHARS = 80;
export const MOBILE_MEDIA_CAPTION_MAX_CHARS = 200;
export const MOBILE_MEDIA_NAME_MAX_CHARS = 120;

export type MobileMediaKind = 'image' | 'video' | 'audio';

/** Per-kind byte caps enforced both at validation time and by the tool. */
export const MOBILE_MEDIA_MAX_BYTES_BY_KIND: Readonly<Record<MobileMediaKind, number>> = {
  image: 20 * 1024 * 1024,
  audio: 50 * 1024 * 1024,
  video: 200 * 1024 * 1024,
};

/** Extension → kind + mime table. svg is deliberately absent. */
export const MOBILE_MEDIA_TYPE_BY_EXTENSION: Readonly<Record<string, { kind: MobileMediaKind; mime: string }>> = {
  '.png': { kind: 'image', mime: 'image/png' },
  '.jpg': { kind: 'image', mime: 'image/jpeg' },
  '.jpeg': { kind: 'image', mime: 'image/jpeg' },
  '.gif': { kind: 'image', mime: 'image/gif' },
  '.webp': { kind: 'image', mime: 'image/webp' },
  '.avif': { kind: 'image', mime: 'image/avif' },
  '.mp4': { kind: 'video', mime: 'video/mp4' },
  '.m4v': { kind: 'video', mime: 'video/mp4' },
  '.mov': { kind: 'video', mime: 'video/quicktime' },
  '.webm': { kind: 'video', mime: 'video/webm' },
  '.mp3': { kind: 'audio', mime: 'audio/mpeg' },
  '.m4a': { kind: 'audio', mime: 'audio/mp4' },
  '.aac': { kind: 'audio', mime: 'audio/aac' },
  '.wav': { kind: 'audio', mime: 'audio/wav' },
};

export interface MobileMediaItem {
  kind: MobileMediaKind;
  /** Absolute local path (realpath) inside the workspace. */
  path: string;
  name: string;
  mime: string;
  size?: number;
  /** Both present or both absent. */
  width?: number;
  height?: number;
  caption?: string;
}

export interface MobileMediaCardData {
  v: 1;
  title?: string;
  items: MobileMediaItem[];
}

function clipText(value: string, maxUnits: number): string {
  const trimmed = value.replace(/\s+/g, ' ').trim();
  return trimmed.length <= maxUnits ? trimmed : trimmed.slice(0, maxUnits);
}

function extensionOf(filePath: string): string {
  const base = filePath.replace(/\\/g, '/').split('/').pop() ?? '';
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot).toLowerCase() : '';
}

function basenameOf(filePath: string): string {
  return filePath.replace(/\\/g, '/').split('/').pop() ?? '';
}

/** True when the path is a plausible confined absolute POSIX or Windows drive path. */
function isValidMediaPath(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0) return false;
  if (value.includes('\0')) return false;
  const isPosixAbsolute = value.startsWith('/') && !value.includes('\\');
  const isWindowsDriveAbsolute = /^[A-Za-z]:[\\/]/.test(value);
  if (!isPosixAbsolute && !isWindowsDriveAbsolute) return false;
  return !value.split(/[\\/]/).some((segment) => segment === '..');
}

function parseItem(raw: unknown): MobileMediaItem | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const kind = record.kind;
  if (kind !== 'image' && kind !== 'video' && kind !== 'audio') return null;
  if (!isValidMediaPath(record.path)) return null;
  const type = MOBILE_MEDIA_TYPE_BY_EXTENSION[extensionOf(record.path)];
  // The extension must map to the SAME kind the item claims — a .mp4 never
  // rides the image pipeline and vice versa.
  if (!type || type.kind !== kind) return null;

  const name = typeof record.name === 'string' && record.name.trim()
    ? clipText(record.name, MOBILE_MEDIA_NAME_MAX_CHARS)
    : clipText(basenameOf(record.path), MOBILE_MEDIA_NAME_MAX_CHARS);
  const mime = typeof record.mime === 'string' && record.mime.trim() ? record.mime.trim() : type.mime;

  const item: MobileMediaItem = { kind, path: record.path, name, mime };

  if (typeof record.size === 'number' && Number.isFinite(record.size) && record.size >= 0) {
    item.size = record.size;
  }
  const width = record.width;
  const height = record.height;
  const validWidth = typeof width === 'number' && Number.isInteger(width) && width > 0;
  const validHeight = typeof height === 'number' && Number.isInteger(height) && height > 0;
  // Both or neither — a lone dimension would mis-shape the tile box.
  if (validWidth && validHeight) {
    item.width = width as number;
    item.height = height as number;
  }
  if (typeof record.caption === 'string' && record.caption.trim()) {
    item.caption = clipText(record.caption, MOBILE_MEDIA_CAPTION_MAX_CHARS);
  }
  return item;
}

/**
 * Parse the fence body into card data. Invalid items are dropped, extras
 * beyond MOBILE_MEDIA_MAX_ITEMS dropped; zero valid items → null (the fence
 * then degrades to a plain code block like the other cards).
 */
export function parseMobileMediaCardFence(body: string): MobileMediaCardData | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse((body ?? '').trim());
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  if (!Array.isArray(record.items)) return null;
  const items: MobileMediaItem[] = [];
  for (const rawItem of record.items) {
    const item = parseItem(rawItem);
    if (item) items.push(item);
    if (items.length >= MOBILE_MEDIA_MAX_ITEMS) break;
  }
  if (items.length === 0) return null;
  const data: MobileMediaCardData = { v: 1, items };
  if (typeof record.title === 'string' && record.title.trim()) {
    data.title = clipText(record.title, MOBILE_MEDIA_TITLE_MAX_CHARS);
  }
  return data;
}

/** Serialize the card payload into the fenced block the chat consumes. */
export function buildMobileMediaCardFence(payload: MobileMediaCardData): string {
  const body = JSON.stringify({
    v: 1,
    ...(payload.title ? { title: payload.title } : {}),
    items: payload.items.map((item) => ({
      kind: item.kind,
      path: item.path,
      name: item.name,
      mime: item.mime,
      ...(typeof item.size === 'number' ? { size: item.size } : {}),
      ...(typeof item.width === 'number' && typeof item.height === 'number'
        ? { width: item.width, height: item.height }
        : {}),
      ...(item.caption ? { caption: item.caption } : {}),
    })),
  });
  return ['```' + MOBILE_MEDIA_CARD_FENCE_TAG, body, '```'].join('\n');
}
