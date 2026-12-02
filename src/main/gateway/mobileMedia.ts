/**
 * Server-mode mobile media validation (`mobile_show_media`).
 *
 * A bot session hands this module absolute local paths to images / videos /
 * audio files. The module validates each against the safety envelope —
 * realpath confinement inside the workspace root, the extension table of
 * src/main/shared/mobileMediaCard.ts, regular file, per-kind byte cap — and
 * returns the realpath plus (for png/jpeg/gif/webp) the pixel dimensions
 * parsed from the file header.
 *
 * Unlike `mobilePages.ts` there is no token minting here: the phone resolves
 * each returned path through the existing `gateway:file:sign` channel.
 *
 * Pure module: node:fs / node:path plus sibling gateway modules — no electron
 * imports, loadable from plain node.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { isPathInside, resolveConfinementPath, workspaceRootList, type GatewayPaths } from './restrictions';
import { makeError, type GatewayError } from './protocol';
import {
  MOBILE_MEDIA_MAX_BYTES_BY_KIND,
  MOBILE_MEDIA_TYPE_BY_EXTENSION,
  type MobileMediaItem,
} from '../shared/mobileMediaCard';

/** Header bytes read for the dimension probe (JPEG SOF can sit deep). */
const IMAGE_HEADER_PROBE_BYTES = 256 * 1024;

function readUInt24LE(buffer: Buffer, offset: number): number {
  return buffer.readUInt8(offset) + buffer.readUInt8(offset + 1) * 256 + buffer.readUInt8(offset + 2) * 65536;
}

function parsePngDimensions(buffer: Buffer): { width: number; height: number } | null {
  // Signature (8) + IHDR length/type (8) then width/height as big-endian u32.
  if (buffer.length < 24) return null;
  if (buffer.readUInt32BE(0) !== 0x89504e47) return null;
  if (buffer.toString('ascii', 12, 16) !== 'IHDR') return null;
  const width = buffer.readUInt32BE(16);
  const height = buffer.readUInt32BE(20);
  return width > 0 && height > 0 ? { width, height } : null;
}

function parseGifDimensions(buffer: Buffer): { width: number; height: number } | null {
  // 'GIF87a/89a' + logical screen width/height as little-endian u16.
  if (buffer.length < 10) return null;
  const header = buffer.toString('ascii', 0, 6);
  if (header !== 'GIF87a' && header !== 'GIF89a') return null;
  const width = buffer.readUInt16LE(6);
  const height = buffer.readUInt16LE(8);
  return width > 0 && height > 0 ? { width, height } : null;
}

function parseJpegDimensions(buffer: Buffer): { width: number; height: number } | null {
  if (buffer.length < 4 || buffer.readUInt8(0) !== 0xff || buffer.readUInt8(1) !== 0xd8) return null;
  let offset = 2;
  while (offset + 9 < buffer.length) {
    if (buffer.readUInt8(offset) !== 0xff) {
      offset += 1;
      continue;
    }
    const marker = buffer.readUInt8(offset + 1);
    // Standalone markers without a length field.
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2;
      continue;
    }
    if (offset + 4 > buffer.length) return null;
    const segmentLength = buffer.readUInt16BE(offset + 2);
    if (segmentLength < 2) return null;
    // SOF0–SOF15 carry the frame dimensions, EXCLUDING DHT (0xc4), JPG (0xc8)
    // and DAC (0xcc) which share the numeric range but are not frame headers.
    const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isSof) {
      if (offset + 9 > buffer.length) return null;
      const height = buffer.readUInt16BE(offset + 5);
      const width = buffer.readUInt16BE(offset + 7);
      return width > 0 && height > 0 ? { width, height } : null;
    }
    offset += 2 + segmentLength;
  }
  return null;
}

function parseWebpDimensions(buffer: Buffer): { width: number; height: number } | null {
  // 'RIFF' + size + 'WEBP' + chunk fourcc.
  if (buffer.length < 30) return null;
  if (buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WEBP') return null;
  const fourcc = buffer.toString('ascii', 12, 16);
  if (fourcc === 'VP8 ') {
    // Lossy: frame tag at 20..22, start code 0x9d012a at 23..25, dims at 26..29.
    if (buffer.length < 30) return null;
    if (buffer.readUInt8(23) !== 0x9d || buffer.readUInt8(24) !== 0x01 || buffer.readUInt8(25) !== 0x2a) return null;
    const width = buffer.readUInt16LE(26) & 0x3fff;
    const height = buffer.readUInt16LE(28) & 0x3fff;
    return width > 0 && height > 0 ? { width, height } : null;
  }
  if (fourcc === 'VP8L') {
    // Lossless: signature byte 0x2f at 20, then 28 bits of packed dims.
    if (buffer.length < 25 || buffer.readUInt8(20) !== 0x2f) return null;
    const bits = buffer.readUInt32LE(21);
    const width = (bits & 0x3fff) + 1;
    const height = ((bits >>> 14) & 0x3fff) + 1;
    return width > 0 && height > 0 ? { width, height } : null;
  }
  if (fourcc === 'VP8X') {
    // Extended: canvas width/height minus one, 24-bit little-endian at 24..29.
    if (buffer.length < 30) return null;
    const width = readUInt24LE(buffer, 24) + 1;
    const height = readUInt24LE(buffer, 27) + 1;
    return width > 0 && height > 0 ? { width, height } : null;
  }
  return null;
}

/**
 * Pixel dimensions of a png/jpeg/gif/webp image from its header, or null.
 * Reads at most 256 KiB; any parse failure returns null, never throws.
 */
export function readImageDimensions(filePath: string): { width: number; height: number } | null {
  try {
    const fd = fs.openSync(filePath, 'r');
    try {
      const buffer = Buffer.alloc(IMAGE_HEADER_PROBE_BYTES);
      const read = fs.readSync(fd, buffer, 0, IMAGE_HEADER_PROBE_BYTES, 0);
      const head = buffer.subarray(0, read);
      const extension = path.extname(filePath).toLowerCase();
      if (extension === '.png') return parsePngDimensions(head);
      if (extension === '.gif') return parseGifDimensions(head);
      if (extension === '.jpg' || extension === '.jpeg') return parseJpegDimensions(head);
      if (extension === '.webp') return parseWebpDimensions(head);
      return null;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

export interface ResolveMobileMediaDeps {
  paths: GatewayPaths;
  /** Injected for testability; fs.realpathSync in production. */
  realpathSync: (target: string) => string;
}

export interface ResolveMobileMediaInput {
  path: string;
  caption?: string;
}

const SUPPORTED_EXTENSIONS = Object.keys(MOBILE_MEDIA_TYPE_BY_EXTENSION).join(' ');

/**
 * Validate one media path into a card item. Returns a GatewayError instead
 * of throwing so the tool can name the offending item index.
 */
export function resolveMobileMediaItem(
  deps: ResolveMobileMediaDeps,
  input: ResolveMobileMediaInput,
): MobileMediaItem | GatewayError {
  const raw = typeof input?.path === 'string' ? input.path.trim() : '';
  if (!raw) {
    return makeError('INVALID_ARGS', 'media path must be a non-empty absolute path');
  }
  if (raw.includes('\0')) {
    return makeError('INVALID_ARGS', 'media path contains a NUL byte');
  }
  if (!path.isAbsolute(raw)) {
    return makeError('INVALID_ARGS', 'media path must be absolute');
  }

  let real: string;
  try {
    real = deps.realpathSync(raw);
  } catch {
    return makeError('INVALID_ARGS', `media path is not readable: ${raw}`);
  }

  const workspaceRoots = workspaceRootList(deps.paths).map((root) => resolveConfinementPath(root));
  if (!workspaceRoots.some((root) => isPathInside(real, root))) {
    return makeError('ARG_RESTRICTED', 'media must live inside the workspace');
  }

  let stat: fs.Stats;
  try {
    stat = fs.statSync(real);
  } catch {
    return makeError('INVALID_ARGS', `media path is not readable: ${raw}`);
  }
  if (!stat.isFile()) {
    return makeError('INVALID_ARGS', 'media path must be a regular file');
  }

  const extension = path.extname(real).toLowerCase();
  const type = MOBILE_MEDIA_TYPE_BY_EXTENSION[extension];
  if (!type) {
    return makeError(
      'INVALID_ARGS',
      `unsupported media type "${extension || '(none)'}" — supported: ${SUPPORTED_EXTENSIONS}`,
    );
  }
  if (stat.size <= 0) {
    return makeError('INVALID_ARGS', 'media file is empty');
  }
  const cap = MOBILE_MEDIA_MAX_BYTES_BY_KIND[type.kind];
  if (stat.size > cap) {
    return makeError(
      'INVALID_ARGS',
      `${type.kind} exceeds the ${Math.round(cap / (1024 * 1024))} MiB cap (${stat.size} bytes)`,
    );
  }

  const item: MobileMediaItem = {
    kind: type.kind,
    path: real,
    name: path.basename(real),
    mime: type.mime,
    size: stat.size,
  };
  if (type.kind === 'image') {
    const dimensions = readImageDimensions(real);
    if (dimensions) {
      item.width = dimensions.width;
      item.height = dimensions.height;
    }
  }
  if (typeof input.caption === 'string' && input.caption.trim()) {
    item.caption = input.caption.replace(/\s+/g, ' ').trim().slice(0, 200);
  }
  return item;
}
