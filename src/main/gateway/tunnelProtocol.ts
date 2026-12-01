/**
 * C5 Desktop Reverse Tunnel Protocol codec (CR-DESK-001 §5).
 *
 * Pure module: no electron imports, loadable from plain Node.
 * Runs over a single outbound WSS connection initiated by Desktop IDBots
 * toward the control-plane relay hub (`/api/v1/desktop/tunnel?ticket=...`).
 *
 * Frame layout:
 * - Text frames: UTF-8 JSON carrying tunnel control, C2 WS stream multiplexing
 *   (`ws_open`, `ws_frame`, `ws_close`), and HTTP proxy control (`http_req`,
 *   `http_res_head`, `http_credit`, `http_end`, `http_abort`).
 * - Binary frames: raw HTTP body chunks with zero base64 overhead:
 *     [reqIdLen: uint8][reqId: UTF-8 bytes][payload: raw bytes]
 */

import type { GatewayCapabilities } from './protocol';

export const TUNNEL_PROTOCOL_VERSION = 1 as const;
export const DESKTOP_TUNNEL_WS_PATH = '/api/v1/desktop/tunnel';
export const CLOSE_DESKTOP_OFFLINE = 4014;
export const CLOSE_TUNNEL_REPLACED = 4000;

export const TUNNEL_HTTP_CHUNK_BYTES = 64 * 1024;
export const TUNNEL_HTTP_INITIAL_CREDIT_BYTES = 512 * 1024;
export const TUNNEL_MAX_CONCURRENT_WS = 3;
export const TUNNEL_MAX_CONCURRENT_HTTP = 16;
export const TUNNEL_MAX_TEXT_FRAME_BYTES = 8 * 1024 * 1024 + 64 * 1024;

export type DesktopPlatform = 'darwin' | 'win32' | 'linux';

export type TunnelHello = {
  v: 1;
  op: 'hello';
  nodeId: string;
  appVersion: string;
  contractVersion: string;
  platform: DesktopPlatform;
  capabilities: GatewayCapabilities;
};

export type TunnelHelloAck = {
  v: 1;
  op: 'hello_ack';
  serverTime: number;
};

export type TunnelShutdown = {
  v: 1;
  op: 'shutdown';
  reason: string;
};

export type TunnelWsOpen = {
  v: 1;
  op: 'ws_open';
  streamId: string;
  clientId: string;
};

export type TunnelWsFrame = {
  v: 1;
  op: 'ws_frame';
  streamId: string;
  payload: string;
};

export type TunnelWsClose = {
  v: 1;
  op: 'ws_close';
  streamId: string;
  code: number;
  reason?: string;
};

export type TunnelHttpReq = {
  v: 1;
  op: 'http_req';
  reqId: string;
  method: 'GET' | 'POST';
  path: string;
  headers: Record<string, string>;
  hasBody: boolean;
};

export type TunnelHttpResHead = {
  v: 1;
  op: 'http_res_head';
  reqId: string;
  status: number;
  headers: Record<string, string>;
  hasBody: boolean;
};

export type TunnelHttpCredit = {
  v: 1;
  op: 'http_credit';
  reqId: string;
  bytes: number;
};

export type TunnelHttpEnd = {
  v: 1;
  op: 'http_end';
  reqId: string;
};

export type TunnelHttpAbort = {
  v: 1;
  op: 'http_abort';
  reqId: string;
  reason?: string;
};

export type TunnelTextFrame =
  | TunnelHello
  | TunnelHelloAck
  | TunnelShutdown
  | TunnelWsOpen
  | TunnelWsFrame
  | TunnelWsClose
  | TunnelHttpReq
  | TunnelHttpResHead
  | TunnelHttpCredit
  | TunnelHttpEnd
  | TunnelHttpAbort;

export function encodeTunnelTextFrame(frame: TunnelTextFrame): string {
  return JSON.stringify(frame);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isStringRecord(value: unknown): value is Record<string, string> {
  if (!isRecord(value)) return false;
  for (const v of Object.values(value)) {
    if (typeof v !== 'string') return false;
  }
  return true;
}

const HTTP_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const INVALID_HEADER_VALUE_RE = /[\r\n\0]/;

function isSafeHeaderRecord(value: unknown): value is Record<string, string> {
  if (!isStringRecord(value)) return false;
  for (const [k, v] of Object.entries(value)) {
    if (!HTTP_HEADER_NAME_RE.test(k) || INVALID_HEADER_VALUE_RE.test(v)) return false;
  }
  return true;
}

export function parseTunnelTextFrame(raw: string): TunnelTextFrame | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || parsed.v !== 1 || typeof parsed.op !== 'string') {
    return null;
  }
  switch (parsed.op) {
    case 'hello':
      if (
        typeof parsed.nodeId === 'string' &&
        typeof parsed.appVersion === 'string' &&
        typeof parsed.contractVersion === 'string' &&
        (parsed.platform === 'darwin' || parsed.platform === 'win32' || parsed.platform === 'linux') &&
        isRecord(parsed.capabilities)
      ) {
        return parsed as unknown as TunnelHello;
      }
      return null;
    case 'hello_ack':
      if (typeof parsed.serverTime === 'number' && Number.isFinite(parsed.serverTime)) {
        return parsed as unknown as TunnelHelloAck;
      }
      return null;
    case 'shutdown':
      if (typeof parsed.reason === 'string') {
        return parsed as unknown as TunnelShutdown;
      }
      return null;
    case 'ws_open':
      if (typeof parsed.streamId === 'string' && parsed.streamId.length > 0 && typeof parsed.clientId === 'string') {
        return parsed as unknown as TunnelWsOpen;
      }
      return null;
    case 'ws_frame':
      if (typeof parsed.streamId === 'string' && parsed.streamId.length > 0 && typeof parsed.payload === 'string') {
        return parsed as unknown as TunnelWsFrame;
      }
      return null;
    case 'ws_close':
      if (
        typeof parsed.streamId === 'string' &&
        parsed.streamId.length > 0 &&
        typeof parsed.code === 'number' &&
        Number.isInteger(parsed.code)
      ) {
        return parsed as unknown as TunnelWsClose;
      }
      return null;
    case 'http_req':
      if (
        typeof parsed.reqId === 'string' &&
        parsed.reqId.length > 0 &&
        parsed.reqId.length <= 64 &&
        (parsed.method === 'GET' || parsed.method === 'POST') &&
        typeof parsed.path === 'string' &&
        isStringRecord(parsed.headers) &&
        typeof parsed.hasBody === 'boolean'
      ) {
        return parsed as unknown as TunnelHttpReq;
      }
      return null;
    case 'http_res_head':
      if (
        typeof parsed.reqId === 'string' &&
        parsed.reqId.length > 0 &&
        typeof parsed.status === 'number' &&
        Number.isInteger(parsed.status) &&
        parsed.status >= 100 &&
        parsed.status <= 599 &&
        isSafeHeaderRecord(parsed.headers) &&
        typeof parsed.hasBody === 'boolean'
      ) {
        return parsed as unknown as TunnelHttpResHead;
      }
      return null;
    case 'http_credit':
      if (
        typeof parsed.reqId === 'string' &&
        parsed.reqId.length > 0 &&
        typeof parsed.bytes === 'number' &&
        Number.isInteger(parsed.bytes) &&
        parsed.bytes > 0
      ) {
        return parsed as unknown as TunnelHttpCredit;
      }
      return null;
    case 'http_end':
      if (typeof parsed.reqId === 'string' && parsed.reqId.length > 0) {
        return parsed as unknown as TunnelHttpEnd;
      }
      return null;
    case 'http_abort':
      if (typeof parsed.reqId === 'string' && parsed.reqId.length > 0) {
        return parsed as unknown as TunnelHttpAbort;
      }
      return null;
    default:
      return null;
  }
}

/**
 * Encode one binary HTTP body chunk:
 *   byte 0: reqId byte length (1..255)
 *   bytes 1..len: reqId UTF-8
 *   remaining bytes: raw payload chunk
 */
export function encodeTunnelBinaryChunk(reqId: string, payload: Buffer): Buffer {
  const idBytes = Buffer.from(reqId, 'utf8');
  if (idBytes.length === 0 || idBytes.length > 255) {
    throw new Error(`invalid tunnel reqId length: ${idBytes.length}`);
  }
  const header = Buffer.allocUnsafe(1 + idBytes.length);
  header[0] = idBytes.length;
  idBytes.copy(header, 1);
  return Buffer.concat([header, payload]);
}

export function decodeTunnelBinaryChunk(frame: Buffer): { reqId: string; payload: Buffer } | null {
  if (frame.length < 2) return null;
  const idLen = frame[0];
  if (idLen === 0 || 1 + idLen > frame.length) return null;
  const reqId = frame.subarray(1, 1 + idLen).toString('utf8');
  const payload = frame.subarray(1 + idLen);
  return { reqId, payload };
}
