/**
 * Desktop-side C5 tunnel adapter (CR-DESK-001 §5).
 *
 * Bridges an outbound `WebSocket` tunnel connected to the control-plane relay
 * directly into an in-process `GatewayCore` — zero local TCP ports opened.
 *
 * Pure Node module (no electron imports) so both M1 integration tests and the
 * M2 Desktop Electron remote agent share the exact same implementation.
 */

import type * as fs from 'node:fs';
import type { WebSocket } from 'ws';
import {
  GatewayCore,
  type GatewayClientHandle,
  type GatewayJsonResponse,
  type GatewayStreamResponse,
  type GatewayUploadSession,
} from './core';
import {
  GATEWAY_FILES_PATH_PREFIX,
  GATEWAY_SENSITIVE_REVEAL_MNEMONIC_PATH,
  GATEWAY_UPLOAD_PATH,
} from './server';
import { MOBILE_PAGE_ROUTE_PATH_PREFIX } from './mobilePages';
import {
  TUNNEL_HTTP_CHUNK_BYTES,
  TUNNEL_HTTP_INITIAL_CREDIT_BYTES,
  TUNNEL_MAX_CONCURRENT_HTTP,
  decodeTunnelBinaryChunk,
  encodeTunnelBinaryChunk,
  encodeTunnelTextFrame,
  parseTunnelTextFrame,
  type DesktopPlatform,
  type TunnelHttpReq,
  type TunnelTextFrame,
} from './tunnelProtocol';
import type { GatewayCapabilities } from './protocol';

export interface DesktopTunnelHelloInfo {
  nodeId: string;
  appVersion: string;
  contractVersion: string;
  platform: DesktopPlatform;
  capabilities: GatewayCapabilities;
}

export interface DesktopTunnelSessionHandle {
  ready: Promise<{ serverTime: number }>;
  shutdown: (reason?: string) => void;
  activeStreamCount: () => number;
}

interface OutboundHttpStream {
  stream: fs.ReadStream;
  credit: number;
  ended: boolean;
  aborted: boolean;
  pendingChunks: Buffer[];
  flush: () => void;
  abort: () => void;
}

interface InboundHttpUpload {
  session: GatewayUploadSession;
  aborted: boolean;
  pendingCredit: number;
  drainRegistered: boolean;
}

interface InboundBufferedJsonReq {
  chunks: Buffer[];
  bytes: number;
  aborted: boolean;
  onComplete: (bodyText: string) => void;
}

const MAX_TUNNEL_SMALL_BODY_BYTES = 8 * 1024;

function headerValue(headers: Record<string, string>, name: string): string | undefined {
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return v;
  }
  return undefined;
}

export interface DesktopTunnelAdapterHooks {
  onStreamCountChange?: (count: number) => void;
}

export function attachGatewayCoreToTunnelSocket(
  core: GatewayCore,
  ws: WebSocket,
  hello: DesktopTunnelHelloInfo,
  hooks?: DesktopTunnelAdapterHooks,
): DesktopTunnelSessionHandle {
  const wsStreams = new Map<string, GatewayClientHandle>();
  const outboundHttp = new Map<string, OutboundHttpStream>();
  const inboundUploads = new Map<string, InboundHttpUpload>();
  const inboundSmallBodies = new Map<string, InboundBufferedJsonReq>();
  let closed = false;

  const notifyStreamCount = (): void => {
    try {
      hooks?.onStreamCountChange?.(wsStreams.size);
    } catch {
      // Never let UI/metrics hooks break tunnel framing.
    }
  };

  let resolveReady!: (ack: { serverTime: number }) => void;
  let rejectReady!: (err: Error) => void;
  let readySettled = false;
  const ready = new Promise<{ serverTime: number }>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });

  const sendText = (frame: TunnelTextFrame): void => {
    if (closed || ws.readyState !== ws.OPEN) return;
    try {
      ws.send(encodeTunnelTextFrame(frame));
    } catch {
      // Close handler cleans up.
    }
  };

  const sendBinary = (reqId: string, payload: Buffer): void => {
    if (closed || ws.readyState !== ws.OPEN) return;
    try {
      ws.send(encodeTunnelBinaryChunk(reqId, payload), { binary: true });
    } catch {
      // Close handler cleans up.
    }
  };

  const sendJsonHttpResponse = (reqId: string, res: GatewayJsonResponse): void => {
    if (res.body === undefined) {
      sendText({
        v: 1,
        op: 'http_res_head',
        reqId,
        status: res.status,
        headers: res.headers ?? {},
        hasBody: false,
      });
      return;
    }
    const payload = Buffer.from(JSON.stringify(res.body), 'utf8');
    sendText({
      v: 1,
      op: 'http_res_head',
      reqId,
      status: res.status,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': String(payload.byteLength),
        ...(res.headers ?? {}),
      },
      hasBody: true,
    });
    sendBinary(reqId, payload);
    sendText({ v: 1, op: 'http_end', reqId });
  };

  const pumpStreamResponse = (reqId: string, res: GatewayStreamResponse): void => {
    if (!res.stream) {
      sendText({
        v: 1,
        op: 'http_res_head',
        reqId,
        status: res.status,
        headers: res.headers,
        hasBody: false,
      });
      return;
    }

    sendText({
      v: 1,
      op: 'http_res_head',
      reqId,
      status: res.status,
      headers: res.headers,
      hasBody: true,
    });

    const stream = res.stream;
    const state: OutboundHttpStream = {
      stream,
      credit: TUNNEL_HTTP_INITIAL_CREDIT_BYTES,
      ended: false,
      aborted: false,
      pendingChunks: [],
      flush: () => {
        if (state.aborted || closed) return;
        while (state.pendingChunks.length > 0 && state.credit > 0) {
          const next = state.pendingChunks[0];
          const maxSend = Math.min(next.length, TUNNEL_HTTP_CHUNK_BYTES, state.credit);
          if (maxSend < next.length) {
            const slice = next.subarray(0, maxSend);
            state.pendingChunks[0] = next.subarray(maxSend);
            state.credit -= slice.length;
            sendBinary(reqId, slice);
          } else {
            state.pendingChunks.shift();
            state.credit -= next.length;
            sendBinary(reqId, next);
          }
        }
        if (state.pendingChunks.length === 0) {
          if (state.ended) {
            outboundHttp.delete(reqId);
            sendText({ v: 1, op: 'http_end', reqId });
          } else if (state.credit > 0) {
            stream.resume();
          }
        }
      },
      abort: () => {
        if (state.aborted) return;
        state.aborted = true;
        state.pendingChunks.length = 0;
        outboundHttp.delete(reqId);
        if (!stream.destroyed) stream.destroy();
      },
    };
    outboundHttp.set(reqId, state);

    stream.on('data', (chunk: string | Buffer) => {
      if (state.aborted || closed) return;
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      state.pendingChunks.push(buf);
      state.flush();
      if (state.pendingChunks.length > 0 || state.credit <= 0) {
        stream.pause();
      }
    });
    stream.on('end', () => {
      state.ended = true;
      state.flush();
    });
    stream.on('error', () => {
      if (!state.aborted) {
        state.abort();
        sendText({ v: 1, op: 'http_abort', reqId, reason: 'stream read error' });
      }
    });
  };

  const handleHttpReq = (frame: TunnelHttpReq): void => {
    const activeHttpCount = outboundHttp.size + inboundUploads.size + inboundSmallBodies.size;
    if (activeHttpCount >= TUNNEL_MAX_CONCURRENT_HTTP) {
      sendJsonHttpResponse(frame.reqId, {
        status: 503,
        body: {
          error: {
            code: 'NODE_BUSY',
            message: 'too many concurrent HTTP transfers',
          },
        },
      });
      return;
    }

    let url: URL;
    try {
      url = new URL(frame.path, 'http://localhost');
    } catch {
      sendJsonHttpResponse(frame.reqId, { status: 400 });
      return;
    }

    const range = headerValue(frame.headers, 'range');
    const ifNoneMatch = headerValue(frame.headers, 'if-none-match');

    if (frame.method === 'GET' && url.pathname.startsWith(`${GATEWAY_FILES_PATH_PREFIX}/`)) {
      const rawToken = url.pathname.slice(GATEWAY_FILES_PATH_PREFIX.length + 1);
      pumpStreamResponse(frame.reqId, core.handleFileDownload(rawToken, range, ifNoneMatch));
      return;
    }

    if (frame.method === 'GET' && url.pathname.startsWith(`${MOBILE_PAGE_ROUTE_PATH_PREFIX}/`)) {
      const rawRest = url.pathname.slice(MOBILE_PAGE_ROUTE_PATH_PREFIX.length + 1);
      pumpStreamResponse(frame.reqId, core.handleMobilePage(rawRest, range, ifNoneMatch));
      return;
    }

    if (frame.method === 'POST' && url.pathname === GATEWAY_UPLOAD_PATH) {
      const name = url.searchParams.get('name') ?? '';
      const contentType = headerValue(frame.headers, 'content-type') ?? '';
      const started = core.beginUpload(name, contentType);
      if (!('write' in started)) {
        sendJsonHttpResponse(frame.reqId, started);
        return;
      }
      const upload: InboundHttpUpload = {
        session: started,
        aborted: false,
        pendingCredit: 0,
        drainRegistered: false,
      };
      inboundUploads.set(frame.reqId, upload);
      started.done.then((res) => {
        inboundUploads.delete(frame.reqId);
        if (!upload.aborted) {
          sendJsonHttpResponse(frame.reqId, res);
        }
      });
      if (!frame.hasBody) {
        started.end();
      }
      return;
    }

    if (frame.method === 'POST' && url.pathname === GATEWAY_SENSITIVE_REVEAL_MNEMONIC_PATH) {
      const reverify = headerValue(frame.headers, 'x-idbots-reverify') ?? '';
      const clientId = headerValue(frame.headers, 'x-idbots-client-id') ?? 'unknown';
      const dispatch = (bodyText: string): void => {
        void core
          .handleRevealMnemonic(reverify, bodyText, clientId)
          .then((res) => sendJsonHttpResponse(frame.reqId, res));
      };
      if (!frame.hasBody) {
        dispatch('{}');
        return;
      }
      inboundSmallBodies.set(frame.reqId, {
        chunks: [],
        bytes: 0,
        aborted: false,
        onComplete: dispatch,
      });
      return;
    }

    sendJsonHttpResponse(frame.reqId, { status: 404 });
  };

  const cleanupAll = (reason: string): void => {
    if (closed) return;
    closed = true;
    if (!readySettled) {
      readySettled = true;
      rejectReady(new Error(reason));
    }
    const hadStreams = wsStreams.size > 0;
    for (const handle of wsStreams.values()) {
      handle.onClose();
    }
    wsStreams.clear();
    if (hadStreams) notifyStreamCount();
    for (const out of [...outboundHttp.values()]) {
      out.abort();
    }
    outboundHttp.clear();
    for (const up of [...inboundUploads.values()]) {
      up.aborted = true;
      up.session.abort();
    }
    inboundUploads.clear();
    for (const req of [...inboundSmallBodies.values()]) {
      req.aborted = true;
      req.chunks.length = 0;
    }
    inboundSmallBodies.clear();
  };

  const sendHello = (): void => {
    sendText({
      v: 1,
      op: 'hello',
      nodeId: hello.nodeId,
      appVersion: hello.appVersion,
      contractVersion: hello.contractVersion,
      platform: hello.platform,
      capabilities: hello.capabilities,
    });
  };

  if (ws.readyState === ws.OPEN) {
    sendHello();
  } else {
    ws.once('open', sendHello);
  }

  ws.on('message', (data: Buffer, isBinary: boolean) => {
    if (closed) return;
    if (isBinary) {
      const chunk = decodeTunnelBinaryChunk(data);
      if (!chunk) return;
      const smallBody = inboundSmallBodies.get(chunk.reqId);
      if (smallBody && !smallBody.aborted) {
        smallBody.bytes += chunk.payload.length;
        if (smallBody.bytes > MAX_TUNNEL_SMALL_BODY_BYTES) {
          smallBody.aborted = true;
          smallBody.chunks.length = 0;
          inboundSmallBodies.delete(chunk.reqId);
          sendJsonHttpResponse(chunk.reqId, { status: 413 });
          return;
        }
        smallBody.chunks.push(Buffer.from(chunk.payload));
        sendText({ v: 1, op: 'http_credit', reqId: chunk.reqId, bytes: chunk.payload.length });
        return;
      }
      const upload = inboundUploads.get(chunk.reqId);
      if (!upload || upload.aborted) return;
      const ok = upload.session.write(chunk.payload);
      if (ok) {
        sendText({ v: 1, op: 'http_credit', reqId: chunk.reqId, bytes: chunk.payload.length });
      } else {
        upload.pendingCredit += chunk.payload.length;
        if (!upload.drainRegistered) {
          upload.drainRegistered = true;
          upload.session.onDrain(() => {
            upload.drainRegistered = false;
            if (upload.aborted || closed) return;
            const bytes = upload.pendingCredit;
            upload.pendingCredit = 0;
            if (bytes > 0) {
              sendText({ v: 1, op: 'http_credit', reqId: chunk.reqId, bytes });
            }
          });
        }
      }
      return;
    }

    const frame = parseTunnelTextFrame(data.toString('utf8'));
    if (!frame) return;

    switch (frame.op) {
      case 'hello_ack':
        if (!readySettled) {
          readySettled = true;
          resolveReady({ serverTime: frame.serverTime });
        }
        break;
      case 'ws_open': {
        const handle = core.attachClient({
          clientId: frame.clientId,
          sendText: (payload: string) => {
            sendText({ v: 1, op: 'ws_frame', streamId: frame.streamId, payload });
          },
          close: (code: number, reason?: string) => {
            const deleted = wsStreams.delete(frame.streamId);
            if (deleted) notifyStreamCount();
            sendText({ v: 1, op: 'ws_close', streamId: frame.streamId, code, reason });
          },
        });
        if (handle) {
          wsStreams.set(frame.streamId, handle);
          notifyStreamCount();
        }
        break;
      }
      case 'ws_frame': {
        const handle = wsStreams.get(frame.streamId);
        if (handle) {
          handle.onMessage(frame.payload, false);
        }
        break;
      }
      case 'ws_close': {
        const handle = wsStreams.get(frame.streamId);
        if (handle) {
          wsStreams.delete(frame.streamId);
          notifyStreamCount();
          handle.onClose();
        }
        break;
      }
      case 'http_req':
        handleHttpReq(frame);
        break;
      case 'http_credit': {
        const out = outboundHttp.get(frame.reqId);
        if (out && !out.aborted) {
          out.credit += frame.bytes;
          out.flush();
        }
        break;
      }
      case 'http_end': {
        const smallBody = inboundSmallBodies.get(frame.reqId);
        if (smallBody) {
          inboundSmallBodies.delete(frame.reqId);
          if (!smallBody.aborted) {
            const bodyText = Buffer.concat(smallBody.chunks).toString('utf8');
            smallBody.chunks.length = 0;
            smallBody.onComplete(bodyText);
          }
        }
        const upload = inboundUploads.get(frame.reqId);
        if (upload && !upload.aborted) {
          upload.session.end();
        }
        break;
      }
      case 'http_abort': {
        const out = outboundHttp.get(frame.reqId);
        if (out) out.abort();
        const smallBody = inboundSmallBodies.get(frame.reqId);
        if (smallBody) {
          smallBody.aborted = true;
          smallBody.chunks.length = 0;
          inboundSmallBodies.delete(frame.reqId);
        }
        const upload = inboundUploads.get(frame.reqId);
        if (upload) {
          upload.aborted = true;
          inboundUploads.delete(frame.reqId);
          upload.session.abort();
        }
        break;
      }
      default:
        break;
    }
  });

  ws.on('close', () => cleanupAll('tunnel closed'));
  ws.on('error', (err) => cleanupAll(err instanceof Error ? err.message : String(err)));

  return {
    ready,
    shutdown: (reason = 'desktop shutdown') => {
      if (closed) return;
      sendText({ v: 1, op: 'shutdown', reason });
      cleanupAll(reason);
      try {
        if (ws.readyState === ws.OPEN || ws.readyState === ws.CONNECTING) {
          ws.close(1000, reason);
        }
      } catch {
        // Already closing.
      }
    },
    activeStreamCount: () => wsStreams.size,
  };
}
