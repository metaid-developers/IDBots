import { randomUUID } from 'node:crypto';
import type http from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type WebSocket } from 'ws';
import type { AppContext } from '../context.js';
import { writeError, type RequestCtx } from '../http.js';
import { newTunnelTicket } from '../ids.js';
import {
  CLOSE_DESKTOP_OFFLINE,
  CLOSE_TUNNEL_REPLACED,
  DESKTOP_TUNNEL_WS_PATH,
  TUNNEL_HTTP_CHUNK_BYTES,
  TUNNEL_HTTP_INITIAL_CREDIT_BYTES,
  TUNNEL_MAX_CONCURRENT_HTTP,
  TUNNEL_MAX_CONCURRENT_WS,
  TUNNEL_MAX_TEXT_FRAME_BYTES,
  decodeTunnelBinaryChunk,
  encodeTunnelBinaryChunk,
  encodeTunnelTextFrame,
  parseTunnelTextFrame,
  type TunnelHttpResHead,
  type TunnelTextFrame,
} from './desktopTunnelProtocol.js';

/**
 * Control-plane C5 Desktop Reverse Tunnel Hub (CR-DESK-001 §5).
 *
 * Responsibilities:
 * - Mint and verify short-lived (60 s), single-use tunnel tickets.
 * - Accept outbound WSS connections from Desktop IDBots on
 *   `/api/v1/desktop/tunnel?ticket=...`.
 * - Track live connected Desktop tunnels in memory (no persisted online flag).
 * - Multiplex up to 3 concurrent mobile C2 WS streams per desktop node.
 * - Stream HTTP proxy requests (`/files/:token`, `/pages/:token/*`, `/upload`)
 *   with binary chunks and credit-window backpressure.
 */

const INBOUND_C2_LIMIT = 1024 * 1024;
const TICKET_TTL_MS = 60_000;
const MAX_PENDING_TICKETS = 4096;
const MAX_TICKETS_PER_NODE = 4;
const HELLO_TIMEOUT_MS = 10_000;
const DEFAULT_PING_INTERVAL_MS = 25_000;
const DEFAULT_PONG_TIMEOUT_MS = 60_000;
const HTTP_RESPONSE_TIMEOUT_MS = 60_000;

const PASS_HEADERS = new Set([
  'content-type',
  'content-length',
  'content-range',
  'content-disposition',
  'cache-control',
  'etag',
  'accept-ranges',
  'last-modified',
  'x-content-type-options',
  'content-security-policy',
  // See httpProxy.ts PASS_HEADERS: keep the gateway's CORS headers so a
  // sandboxed (opaque-origin) MetaApp iframe can fetch /files assets from a
  // Desktop node through the tunnel.
  'access-control-allow-origin',
  'access-control-expose-headers',
  'vary',
]);

export interface DesktopRelayHubOptions {
  ticketTtlMs?: number;
  helloTimeoutMs?: number;
  pingIntervalMs?: number;
  pongTimeoutMs?: number;
  httpResponseTimeoutMs?: number;
}

interface TicketRecord {
  nodeId: string;
  userId: string;
  expiresAt: number;
}

interface AttachedMobileWs {
  streamId: string;
  phone: WebSocket;
  pingTimer: ReturnType<typeof setInterval>;
  closed: boolean;
  onClosed: () => void;
}

interface ActiveHttpStream {
  reqId: string;
  reqCtx: RequestCtx;
  headersSent: boolean;
  finished: boolean;
  pendingDownloadCredit: number;
  waitingDrain: boolean;
  timeout: ReturnType<typeof setTimeout>;
  onUploadCredit?: (bytes: number) => void;
  onTunnelEnd: () => void;
  onTunnelAbort: (reason?: string) => void;
  onResHead: (head: TunnelHttpResHead) => void;
  onResChunk: (payload: Buffer) => void;
}

interface LiveTunnel {
  nodeId: string;
  userId: string;
  ws: WebSocket;
  ready: boolean;
  closed: boolean;
  lastPongAt: number;
  pingTimer: ReturnType<typeof setInterval>;
  helloTimer: ReturnType<typeof setTimeout>;
  wsStreams: Map<string, AttachedMobileWs>;
  httpStreams: Map<string, ActiveHttpStream>;
}

function rejectUpgrade(socket: Duplex, status: number, text: string): void {
  try {
    socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  } catch {
    // ignore
  }
  socket.destroy();
}

function safeCloseWs(ws: WebSocket, code: number, reason: string): void {
  try {
    if (ws.readyState === ws.OPEN) {
      if (code === 1006) {
        ws.terminate();
      } else {
        ws.close(code, reason.slice(0, 120));
      }
    } else if (ws.readyState === ws.CONNECTING) {
      ws.terminate();
    }
  } catch {
    // already closed
  }
}

export class DesktopRelayHub {
  readonly #app: AppContext;
  readonly #ticketTtlMs: number;
  readonly #helloTimeoutMs: number;
  readonly #pingIntervalMs: number;
  readonly #pongTimeoutMs: number;
  readonly #httpResponseTimeoutMs: number;
  readonly #tickets = new Map<string, TicketRecord>();
  readonly #tunnels = new Map<string, LiveTunnel>();
  readonly #wss: WebSocketServer;

  constructor(app: AppContext, opts: DesktopRelayHubOptions = {}) {
    this.#app = app;
    this.#ticketTtlMs = opts.ticketTtlMs ?? TICKET_TTL_MS;
    this.#helloTimeoutMs = opts.helloTimeoutMs ?? HELLO_TIMEOUT_MS;
    this.#pingIntervalMs = opts.pingIntervalMs ?? DEFAULT_PING_INTERVAL_MS;
    this.#pongTimeoutMs = opts.pongTimeoutMs ?? DEFAULT_PONG_TIMEOUT_MS;
    this.#httpResponseTimeoutMs = opts.httpResponseTimeoutMs ?? HTTP_RESPONSE_TIMEOUT_MS;
    this.#wss = new WebSocketServer({
      noServer: true,
      maxPayload: TUNNEL_MAX_TEXT_FRAME_BYTES,
    });
  }

  attach(server: http.Server): void {
    server.on('upgrade', (req, socket: Duplex, head: Buffer) => {
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (url.pathname !== DESKTOP_TUNNEL_WS_PATH) {
        return;
      }
      this.#handleUpgrade(req, socket, head, url);
    });
  }

  issueTicket(nodeId: string, userId: string, now = Date.now()): { ticket: string; expiresAt: number } {
    this.#sweepExpiredTickets(now);
    const nodeTickets: string[] = [];
    for (const [existingTicket, rec] of this.#tickets.entries()) {
      if (rec.nodeId === nodeId) {
        nodeTickets.push(existingTicket);
      }
    }
    while (nodeTickets.length >= MAX_TICKETS_PER_NODE) {
      const oldest = nodeTickets.shift();
      if (oldest) this.#tickets.delete(oldest);
    }
    while (this.#tickets.size >= MAX_PENDING_TICKETS) {
      const oldest = this.#tickets.keys().next().value;
      if (oldest === undefined) break;
      this.#tickets.delete(oldest);
    }
    const ticket = newTunnelTicket();
    const expiresAt = now + this.#ticketTtlMs;
    this.#tickets.set(ticket, { nodeId, userId, expiresAt });
    return { ticket, expiresAt };
  }

  isOnline(nodeId: string): boolean {
    const tunnel = this.#tunnels.get(nodeId);
    return Boolean(tunnel && tunnel.ready && !tunnel.closed && tunnel.ws.readyState === tunnel.ws.OPEN);
  }

  connectedCount(): number {
    let count = 0;
    for (const tunnel of this.#tunnels.values()) {
      if (tunnel.ready && !tunnel.closed && tunnel.ws.readyState === tunnel.ws.OPEN) {
        count += 1;
      }
    }
    return count;
  }

  disconnectNode(nodeId: string, reason = 'node disconnected'): void {
    for (const [ticket, rec] of this.#tickets.entries()) {
      if (rec.nodeId === nodeId) {
        this.#tickets.delete(ticket);
      }
    }
    const tunnel = this.#tunnels.get(nodeId);
    if (tunnel) {
      this.#teardownTunnel(tunnel, 1000, reason);
    }
  }

  async close(): Promise<void> {
    this.#tickets.clear();
    for (const tunnel of [...this.#tunnels.values()]) {
      this.#teardownTunnel(tunnel, 1001, 'server shutting down');
    }
    this.#tunnels.clear();
    await new Promise<void>((resolve) => this.#wss.close(() => resolve()));
  }

  /**
   * Bridge an authenticated mobile WebSocket to a live Desktop tunnel.
   * Returns true if attached; returns false if the desktop node is offline
   * (caller should close phone with 4014).
   */
  bridgeMobileWs(
    nodeId: string,
    phone: WebSocket,
    clientId: string,
    opts: { pingIntervalMs: number; pongTimeoutMs: number; onClosed: () => void },
  ): boolean {
    const tunnel = this.#getReadyTunnel(nodeId);
    if (!tunnel) {
      return false;
    }
    if (tunnel.wsStreams.size >= TUNNEL_MAX_CONCURRENT_WS) {
      safeCloseWs(phone, 4009, 'too many connections');
      opts.onClosed();
      return true;
    }

    const streamId = randomUUID().replace(/-/g, '').slice(0, 16);
    let lastPongAt = Date.now();

    const closeStream = (code: number, reason: string, notifyDesktop: boolean): void => {
      if (entry.closed) return;
      entry.closed = true;
      clearInterval(entry.pingTimer);
      tunnel.wsStreams.delete(streamId);
      if (notifyDesktop && !tunnel.closed && tunnel.ws.readyState === tunnel.ws.OPEN) {
        this.#sendText(tunnel, { v: 1, op: 'ws_close', streamId, code, reason });
      }
      safeCloseWs(phone, code, reason);
      entry.onClosed();
    };

    const pingTimer = setInterval(() => {
      if (entry.closed) return;
      if (Date.now() - lastPongAt > opts.pongTimeoutMs) {
        closeStream(1006, 'pong timeout', true);
        return;
      }
      try {
        phone.ping();
      } catch {
        closeStream(1011, 'phone socket error', true);
      }
    }, opts.pingIntervalMs);
    pingTimer.unref?.();

    const entry: AttachedMobileWs = {
      streamId,
      phone,
      pingTimer,
      closed: false,
      onClosed: opts.onClosed,
    };
    tunnel.wsStreams.set(streamId, entry);

    phone.on('message', (data: Buffer, isBinary: boolean) => {
      if (entry.closed) return;
      if (isBinary) {
        closeStream(4008, 'binary frames are not allowed', true);
        return;
      }
      if (data.byteLength > INBOUND_C2_LIMIT) {
        let frame: { type?: string; id?: unknown } | null = null;
        try {
          frame = JSON.parse(data.toString('utf8'));
        } catch {
          frame = null;
        }
        if (frame && frame.type === 'invoke' && typeof frame.id === 'string') {
          try {
            phone.send(
              JSON.stringify({
                v: 1,
                type: 'result',
                id: frame.id,
                ok: false,
                error: {
                  code: 'PAYLOAD_TOO_LARGE',
                  message: 'inbound frame over the 1 MiB limit',
                  retryable: false,
                },
              }),
            );
          } catch {
            closeStream(1011, 'phone socket error', true);
          }
        } else {
          closeStream(4008, 'frame over the 1 MiB inbound limit', true);
        }
        return;
      }
      this.#sendText(tunnel, {
        v: 1,
        op: 'ws_frame',
        streamId,
        payload: data.toString('utf8'),
      });
    });

    phone.on('pong', () => {
      lastPongAt = Date.now();
    });
    phone.on('close', (code, reason) => {
      closeStream(code || 1000, reason.toString('utf8'), true);
    });
    phone.on('error', () => {
      closeStream(1011, 'phone socket error', true);
    });

    this.#sendText(tunnel, { v: 1, op: 'ws_open', streamId, clientId });
    return true;
  }

  /** Stream a GET request (`/gateway/v1/files/...` or `/gateway/v1/pages/...`) over the tunnel. */
  async proxyHttpGet(
    nodeId: string,
    reqCtx: RequestCtx,
    pathWithQuery: string,
    extraHeaders: Record<string, string> = {},
  ): Promise<void> {
    const tunnel = this.#getReadyTunnel(nodeId);
    if (!tunnel) {
      writeError(reqCtx.res, 503, 'NODE_OFFLINE', 'desktop node is offline');
      return;
    }
    if (tunnel.httpStreams.size >= TUNNEL_MAX_CONCURRENT_HTTP) {
      writeError(reqCtx.res, 503, 'NODE_BUSY', 'desktop node has too many concurrent HTTP transfers');
      return;
    }

    const reqId = randomUUID().replace(/-/g, '').slice(0, 16);
    await new Promise<void>((resolve) => {
      const finish = (): void => {
        if (stream.finished) return;
        stream.finished = true;
        clearTimeout(stream.timeout);
        tunnel.httpStreams.delete(reqId);
        resolve();
      };

      const resetTimer = (): void => {
        clearTimeout(stream.timeout);
        stream.timeout = setTimeout(() => {
          if (stream.finished) return;
          this.#sendText(tunnel, { v: 1, op: 'http_abort', reqId, reason: 'upstream timeout' });
          if (!reqCtx.res.headersSent) {
            writeError(reqCtx.res, 504, 'UPSTREAM_TIMEOUT', 'desktop node timed out');
          } else {
            reqCtx.res.destroy();
          }
          finish();
        }, this.#httpResponseTimeoutMs);
        stream.timeout.unref?.();
      };

      const stream: ActiveHttpStream = {
        reqId,
        reqCtx,
        headersSent: false,
        finished: false,
        pendingDownloadCredit: 0,
        waitingDrain: false,
        timeout: setTimeout(() => {}, this.#httpResponseTimeoutMs),
        onResHead: (head) => {
          if (stream.finished || stream.headersSent) return;
          resetTimer();
          const out: Record<string, string> = {};
          for (const [k, v] of Object.entries(head.headers)) {
            if (PASS_HEADERS.has(k.toLowerCase())) {
              out[k.toLowerCase()] = v;
            }
          }
          try {
            reqCtx.res.writeHead(head.status, out);
            stream.headersSent = true;
          } catch {
            this.#sendText(tunnel, { v: 1, op: 'http_abort', reqId, reason: 'invalid response head' });
            if (!reqCtx.res.headersSent) {
              writeError(reqCtx.res, 502, 'UPSTREAM_ERROR', 'invalid response from desktop');
            } else if (!reqCtx.res.writableEnded) {
              reqCtx.res.destroy();
            }
            finish();
            return;
          }
          if (!head.hasBody) {
            reqCtx.res.end();
            finish();
          }
        },
        onResChunk: (payload) => {
          if (stream.finished) return;
          resetTimer();
          if (!stream.headersSent) return;
          const ok = reqCtx.res.write(payload);
          if (ok) {
            this.#sendText(tunnel, { v: 1, op: 'http_credit', reqId, bytes: payload.length });
          } else {
            stream.pendingDownloadCredit += payload.length;
            if (!stream.waitingDrain) {
              stream.waitingDrain = true;
              reqCtx.res.once('drain', () => {
                stream.waitingDrain = false;
                if (stream.finished) return;
                const bytes = stream.pendingDownloadCredit;
                stream.pendingDownloadCredit = 0;
                if (bytes > 0) {
                  this.#sendText(tunnel, { v: 1, op: 'http_credit', reqId, bytes });
                }
              });
            }
          }
        },
        onTunnelEnd: () => {
          if (stream.finished) return;
          if (!reqCtx.res.writableEnded) {
            reqCtx.res.end();
          }
          finish();
        },
        onTunnelAbort: (reason) => {
          if (stream.finished) return;
          if (!reqCtx.res.headersSent) {
            const isOffline = reason === 'desktop offline';
            writeError(
              reqCtx.res,
              isOffline ? 503 : 502,
              isOffline ? 'NODE_OFFLINE' : 'UPSTREAM_ERROR',
              reason ?? 'desktop transfer aborted',
            );
          } else if (!reqCtx.res.writableEnded) {
            reqCtx.res.destroy();
          }
          finish();
        },
      };

      resetTimer();
      tunnel.httpStreams.set(reqId, stream);

      reqCtx.res.on('close', () => {
        if (!stream.finished && !reqCtx.res.writableEnded) {
          this.#sendText(tunnel, { v: 1, op: 'http_abort', reqId, reason: 'client disconnected' });
          finish();
        }
      });

      this.#sendText(tunnel, {
        v: 1,
        op: 'http_req',
        reqId,
        method: 'GET',
        path: pathWithQuery,
        headers: extraHeaders,
        hasBody: false,
      });
    });
  }

  /** Stream a POST upload (`/gateway/v1/upload?...`) over the tunnel with 25 MB cap + credit window. */
  async proxyHttpUpload(
    nodeId: string,
    reqCtx: RequestCtx,
    pathWithQuery: string,
    uploadLimitBytes: number,
  ): Promise<void> {
    const req = reqCtx.req!;
    const tunnel = this.#getReadyTunnel(nodeId);
    if (!tunnel) {
      writeError(reqCtx.res, 503, 'NODE_OFFLINE', 'desktop node is offline');
      req.resume();
      return;
    }
    if (tunnel.httpStreams.size >= TUNNEL_MAX_CONCURRENT_HTTP) {
      writeError(reqCtx.res, 503, 'NODE_BUSY', 'desktop node has too many concurrent HTTP transfers');
      req.resume();
      return;
    }

    const reqId = randomUUID().replace(/-/g, '').slice(0, 16);
    const headers: Record<string, string> = {};
    if (typeof req.headers['content-type'] === 'string') {
      headers['Content-Type'] = req.headers['content-type'];
    }

    await new Promise<void>((resolve) => {
      let uploadCredit = TUNNEL_HTTP_INITIAL_CREDIT_BYTES;
      let uploadedBytes = 0;
      let overLimit = false;
      let reqEnded = false;
      let uploadEndSent = false;
      const pendingUpload: Buffer[] = [];

      const finish = (): void => {
        if (stream.finished) return;
        stream.finished = true;
        clearTimeout(stream.timeout);
        tunnel.httpStreams.delete(reqId);
        pendingUpload.length = 0;
        resolve();
      };

      const resetTimer = (): void => {
        clearTimeout(stream.timeout);
        stream.timeout = setTimeout(() => {
          if (stream.finished) return;
          this.#sendText(tunnel, { v: 1, op: 'http_abort', reqId, reason: 'upstream timeout' });
          if (!reqCtx.res.headersSent) {
            writeError(reqCtx.res, 504, 'UPSTREAM_TIMEOUT', 'desktop node timed out');
          } else {
            reqCtx.res.destroy();
          }
          finish();
        }, this.#httpResponseTimeoutMs);
        stream.timeout.unref?.();
      };

      const flushUpload = (): void => {
        if (stream.finished || overLimit) return;
        while (pendingUpload.length > 0 && uploadCredit > 0) {
          const next = pendingUpload[0];
          const maxSend = Math.min(next.length, TUNNEL_HTTP_CHUNK_BYTES, uploadCredit);
          if (maxSend < next.length) {
            const slice = next.subarray(0, maxSend);
            pendingUpload[0] = next.subarray(maxSend);
            uploadCredit -= slice.length;
            this.#sendBinary(tunnel, reqId, slice);
          } else {
            pendingUpload.shift();
            uploadCredit -= next.length;
            this.#sendBinary(tunnel, reqId, next);
          }
        }
        if (pendingUpload.length === 0) {
          if (reqEnded && !uploadEndSent) {
            uploadEndSent = true;
            this.#sendText(tunnel, { v: 1, op: 'http_end', reqId });
          } else if (uploadCredit > 0) {
            req.resume();
          }
        }
      };

      const stream: ActiveHttpStream = {
        reqId,
        reqCtx,
        headersSent: false,
        finished: false,
        pendingDownloadCredit: 0,
        waitingDrain: false,
        timeout: setTimeout(() => {}, this.#httpResponseTimeoutMs),
        onUploadCredit: (bytes) => {
          if (stream.finished || overLimit) return;
          resetTimer();
          uploadCredit += bytes;
          flushUpload();
        },
        onResHead: (head) => {
          if (stream.finished || stream.headersSent) return;
          resetTimer();
          const out: Record<string, string> = {};
          for (const [k, v] of Object.entries(head.headers)) {
            if (PASS_HEADERS.has(k.toLowerCase())) {
              out[k.toLowerCase()] = v;
            }
          }
          try {
            reqCtx.res.writeHead(head.status, out);
            stream.headersSent = true;
          } catch {
            this.#sendText(tunnel, { v: 1, op: 'http_abort', reqId, reason: 'invalid response head' });
            if (!reqCtx.res.headersSent) {
              writeError(reqCtx.res, 502, 'UPSTREAM_ERROR', 'invalid response from desktop');
            } else if (!reqCtx.res.writableEnded) {
              reqCtx.res.destroy();
            }
            req.resume();
            finish();
            return;
          }
          if (!head.hasBody) {
            reqCtx.res.end();
            finish();
          }
        },
        onResChunk: (payload) => {
          if (stream.finished || !stream.headersSent) return;
          resetTimer();
          reqCtx.res.write(payload);
        },
        onTunnelEnd: () => {
          if (stream.finished) return;
          if (!reqCtx.res.writableEnded) {
            reqCtx.res.end();
          }
          finish();
        },
        onTunnelAbort: (reason) => {
          if (stream.finished) return;
          if (!reqCtx.res.headersSent) {
            const isOffline = reason === 'desktop offline';
            writeError(
              reqCtx.res,
              isOffline ? 503 : 502,
              isOffline ? 'NODE_OFFLINE' : 'UPSTREAM_ERROR',
              reason ?? 'desktop upload aborted',
            );
          } else if (!reqCtx.res.writableEnded) {
            reqCtx.res.destroy();
          }
          req.resume();
          finish();
        },
      };

      resetTimer();
      tunnel.httpStreams.set(reqId, stream);

      this.#sendText(tunnel, {
        v: 1,
        op: 'http_req',
        reqId,
        method: 'POST',
        path: pathWithQuery,
        headers,
        hasBody: true,
      });

      req.on('data', (chunk: Buffer) => {
        if (overLimit || stream.finished) return;
        resetTimer();
        uploadedBytes += chunk.length;
        if (uploadedBytes > uploadLimitBytes) {
          overLimit = true;
          this.#sendText(tunnel, { v: 1, op: 'http_abort', reqId, reason: 'payload too large' });
          if (!reqCtx.res.headersSent) {
            writeError(reqCtx.res, 413, 'PAYLOAD_TOO_LARGE', 'upload over the 25 MB limit');
          }
          req.resume();
          finish();
          return;
        }
        pendingUpload.push(chunk);
        flushUpload();
        if (pendingUpload.length > 0 || uploadCredit <= 0) {
          req.pause();
        }
      });

      req.on('end', () => {
        reqEnded = true;
        flushUpload();
      });

      const onClientDisconnect = (): void => {
        if (stream.finished || reqCtx.res.writableEnded) return;
        this.#sendText(tunnel, { v: 1, op: 'http_abort', reqId, reason: 'client disconnected' });
        finish();
      };
      req.on('aborted', onClientDisconnect);
      reqCtx.res.on('close', onClientDisconnect);

      req.on('error', () => {
        if (stream.finished) return;
        this.#sendText(tunnel, { v: 1, op: 'http_abort', reqId, reason: 'client upload interrupted' });
        if (!reqCtx.res.headersSent) {
          writeError(reqCtx.res, 502, 'UPSTREAM_ERROR', 'client upload interrupted');
        }
        finish();
      });
    });
  }

  #getReadyTunnel(nodeId: string): LiveTunnel | null {
    const tunnel = this.#tunnels.get(nodeId);
    if (!tunnel || !tunnel.ready || tunnel.closed || tunnel.ws.readyState !== tunnel.ws.OPEN) {
      return null;
    }
    return tunnel;
  }

  #sweepExpiredTickets(now: number): void {
    for (const [ticket, rec] of this.#tickets.entries()) {
      if (rec.expiresAt <= now) {
        this.#tickets.delete(ticket);
      }
    }
  }

  #handleUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer, url: URL): void {
    const now = Date.now();
    this.#sweepExpiredTickets(now);
    const ticket = url.searchParams.get('ticket') ?? '';
    const record = ticket ? this.#tickets.get(ticket) : undefined;
    if (!record || record.expiresAt <= now) {
      if (ticket) this.#tickets.delete(ticket);
      rejectUpgrade(socket, 401, 'Unauthorized');
      return;
    }
    // Single-use ticket consumption.
    this.#tickets.delete(ticket);

    const nodeRow = this.#app.db
      .prepare('SELECT id, user_id, status FROM desktop_nodes WHERE id = ?')
      .get(record.nodeId) as { id: string; user_id: string; status: string } | undefined;
    if (!nodeRow || nodeRow.status !== 'active' || nodeRow.user_id !== record.userId) {
      rejectUpgrade(socket, 403, 'Forbidden');
      return;
    }
    const userRow = this.#app.db
      .prepare('SELECT status FROM users WHERE id = ?')
      .get(record.userId) as { status: string } | undefined;
    if (!userRow || userRow.status !== 'active') {
      rejectUpgrade(socket, 403, 'Forbidden');
      return;
    }

    this.#wss.handleUpgrade(req, socket, head, (ws) => {
      this.#registerTunnelSocket(record.nodeId, record.userId, ws);
    });
  }

  #registerTunnelSocket(nodeId: string, userId: string, ws: WebSocket): void {
    const tunnel: LiveTunnel = {
      nodeId,
      userId,
      ws,
      ready: false,
      closed: false,
      lastPongAt: Date.now(),
      pingTimer: setInterval(() => {
        if (tunnel.closed) return;
        if (Date.now() - tunnel.lastPongAt > this.#pongTimeoutMs) {
          this.#teardownTunnel(tunnel, 1006, 'pong timeout');
          return;
        }
        try {
          ws.ping();
        } catch {
          this.#teardownTunnel(tunnel, 1011, 'ping failed');
        }
      }, this.#pingIntervalMs),
      helloTimer: setTimeout(() => {
        if (!tunnel.ready && !tunnel.closed) {
          this.#teardownTunnel(tunnel, 4008, 'hello timeout');
        }
      }, this.#helloTimeoutMs),
      wsStreams: new Map(),
      httpStreams: new Map(),
    };
    tunnel.pingTimer.unref?.();
    tunnel.helloTimer.unref?.();

    ws.on('pong', () => {
      tunnel.lastPongAt = Date.now();
    });

    ws.on('message', (data: Buffer, isBinary: boolean) => {
      if (tunnel.closed) return;
      tunnel.lastPongAt = Date.now();

      if (isBinary) {
        if (!tunnel.ready) return;
        const decoded = decodeTunnelBinaryChunk(data);
        if (!decoded) return;
        const stream = tunnel.httpStreams.get(decoded.reqId);
        if (stream) {
          stream.onResChunk(decoded.payload);
        }
        return;
      }

      const frame = parseTunnelTextFrame(data.toString('utf8'));
      if (!frame) {
        if (!tunnel.ready) {
          this.#teardownTunnel(tunnel, 4008, 'invalid hello frame');
        }
        return;
      }

      if (!tunnel.ready) {
        if (frame.op !== 'hello' || frame.nodeId !== nodeId) {
          this.#teardownTunnel(tunnel, 4008, 'expected matching hello');
          return;
        }
        clearTimeout(tunnel.helloTimer);
        tunnel.ready = true;
        const now = Date.now();

        // Atomic replacement of any stale half-open tunnel for the same node.
        const previous = this.#tunnels.get(nodeId);
        this.#tunnels.set(nodeId, tunnel);
        if (previous && previous !== tunnel) {
          this.#teardownTunnel(previous, CLOSE_TUNNEL_REPLACED, 'replaced');
        }

        try {
          this.#app.db
            .prepare(
              `UPDATE desktop_nodes
               SET app_version = ?, contract_version = ?, capabilities_json = ?, last_seen_at = ?
               WHERE id = ?`,
            )
            .run(
              frame.appVersion,
              frame.contractVersion,
              JSON.stringify(frame.capabilities),
              now,
              nodeId,
            );
        } catch {
          // Non-fatal metadata update failure (e.g., DB closing during test teardown).
        }

        this.#sendText(tunnel, { v: 1, op: 'hello_ack', serverTime: now });
        return;
      }

      switch (frame.op) {
        case 'shutdown':
          this.#teardownTunnel(tunnel, 1000, frame.reason);
          break;
        case 'ws_frame': {
          const mobile = tunnel.wsStreams.get(frame.streamId);
          if (mobile && !mobile.closed) {
            try {
              mobile.phone.send(frame.payload);
            } catch {
              mobile.closed = true;
              clearInterval(mobile.pingTimer);
              tunnel.wsStreams.delete(frame.streamId);
              this.#sendText(tunnel, { v: 1, op: 'ws_close', streamId: frame.streamId, code: 1011, reason: 'phone send error' });
              mobile.onClosed();
            }
          }
          break;
        }
        case 'ws_close': {
          const mobile = tunnel.wsStreams.get(frame.streamId);
          if (mobile && !mobile.closed) {
            mobile.closed = true;
            clearInterval(mobile.pingTimer);
            tunnel.wsStreams.delete(frame.streamId);
            safeCloseWs(mobile.phone, frame.code, frame.reason ?? '');
            mobile.onClosed();
          }
          break;
        }
        case 'http_res_head': {
          const stream = tunnel.httpStreams.get(frame.reqId);
          if (stream) stream.onResHead(frame);
          break;
        }
        case 'http_credit': {
          const stream = tunnel.httpStreams.get(frame.reqId);
          if (stream && stream.onUploadCredit) {
            stream.onUploadCredit(frame.bytes);
          }
          break;
        }
        case 'http_end': {
          const stream = tunnel.httpStreams.get(frame.reqId);
          if (stream) stream.onTunnelEnd();
          break;
        }
        case 'http_abort': {
          const stream = tunnel.httpStreams.get(frame.reqId);
          if (stream) stream.onTunnelAbort(frame.reason);
          break;
        }
        default:
          break;
      }
    });

    ws.on('close', () => {
      this.#teardownTunnel(tunnel, 1000, 'tunnel closed');
    });
    ws.on('error', () => {
      this.#teardownTunnel(tunnel, 1011, 'tunnel error');
    });
  }

  #teardownTunnel(tunnel: LiveTunnel, tunnelCloseCode: number, reason: string): void {
    if (tunnel.closed) return;
    tunnel.closed = true;
    clearInterval(tunnel.pingTimer);
    clearTimeout(tunnel.helloTimer);

    if (this.#tunnels.get(tunnel.nodeId) === tunnel) {
      this.#tunnels.delete(tunnel.nodeId);
    }

    if (tunnel.ready) {
      try {
        this.#app.db
          .prepare('UPDATE desktop_nodes SET last_seen_at = ? WHERE id = ?')
          .run(Date.now(), tunnel.nodeId);
      } catch {
        // DB may already be closed during shutdown.
      }
    }

    for (const mobile of [...tunnel.wsStreams.values()]) {
      if (mobile.closed) continue;
      mobile.closed = true;
      clearInterval(mobile.pingTimer);
      safeCloseWs(mobile.phone, CLOSE_DESKTOP_OFFLINE, 'desktop offline');
      mobile.onClosed();
    }
    tunnel.wsStreams.clear();

    for (const httpStream of [...tunnel.httpStreams.values()]) {
      httpStream.onTunnelAbort('desktop offline');
    }
    tunnel.httpStreams.clear();

    safeCloseWs(tunnel.ws, tunnelCloseCode, reason);
  }

  #sendText(tunnel: LiveTunnel, frame: TunnelTextFrame): void {
    if (tunnel.closed || tunnel.ws.readyState !== tunnel.ws.OPEN) return;
    try {
      tunnel.ws.send(encodeTunnelTextFrame(frame));
    } catch {
      this.#teardownTunnel(tunnel, 1011, 'send failed');
    }
  }

  #sendBinary(tunnel: LiveTunnel, reqId: string, payload: Buffer): void {
    if (tunnel.closed || tunnel.ws.readyState !== tunnel.ws.OPEN) return;
    try {
      tunnel.ws.send(encodeTunnelBinaryChunk(reqId, payload), { binary: true });
    } catch {
      this.#teardownTunnel(tunnel, 1011, 'binary send failed');
    }
  }
}
