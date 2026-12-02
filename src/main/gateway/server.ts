/**
 * C2 gateway server — the runnable WebSocket + HTTP front end of the mobile
 * gateway (REQ-A-15..REQ-A-22). Composes the transport-agnostic `GatewayCore`
 * (`core.ts`) with `ws` and `node:http`.
 *
 * Every platform dependency is injected through GatewayOptions, so this
 * module never imports electron and is fully testable from plain node
 * (tests/gatewayServer.test.mjs starts it with fake deps on an ephemeral
 * port). Electron-facing assembly lives in wiring.ts.
 *
 * Contract: docs/cloud-mobile/01-interface-contracts.md, C2 (and the C1
 * "HTTP Endpoints" table for /healthz, /readyz, and the HTTP routes).
 */

import * as http from 'node:http';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { timingSafeEqual } from 'node:crypto';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  CLOSE_SERVER_SHUTDOWN,
  GatewayCore,
  decodePathSegment,
  makeWeakEtag,
  matchesIfNoneMatch,
  type GatewayCoreOptions,
} from './core';
import { mimeForPath } from './fileSign';
import { buildReadinessResponse } from './readiness';
import { MOBILE_PAGE_ROUTE_PATH_PREFIX } from './mobilePages';
import { extractPublicClientIp } from '../services/hostLocationService';

/**
 * ws hard-closes a socket whose frame exceeds `maxPayload`, which conflicts
 * with the C2 rule "larger → PAYLOAD_TOO_LARGE, socket stays open". ws offers
 * no per-frame intercept hook, so the socket-level ceiling is set above the
 * C2 limit and the exact 1 MiB check is enforced in `GatewayCore`.
 */
const WS_MAX_PAYLOAD_BYTES = 4 * 1024 * 1024;

export const GATEWAY_WS_PATH = '/gateway/v1/ws';
export const GATEWAY_FILES_PATH_PREFIX = '/gateway/v1/files';
export const GATEWAY_UPLOAD_PATH = '/gateway/v1/upload';
export const GATEWAY_SENSITIVE_REVEAL_MNEMONIC_PATH = '/gateway/v1/sensitive/reveal-mnemonic';
export const APP_BUNDLE_PATH_PREFIX = '/app';

export interface GatewayOptions extends GatewayCoreOptions {
  host: string;
  port: number;
  /** dist-mobile directory; absent → /app/* answers 404. */
  staticBundleDir?: string;
}

export interface GatewayHandle {
  /** The actual bound port (differs from options.port when port 0 was given). */
  port: number;
  close: (opts?: { code?: number; reason?: string }) => Promise<void>;
}

/** Constant-time header comparison; never throws on malformed input. */
function secretMatches(expected: string, provided: string | undefined): boolean {
  if (typeof provided !== 'string' || provided.length === 0) return false;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(provided, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function readRequestSecret(req: http.IncomingMessage): string | undefined {
  const value = req.headers['x-idbots-gateway-secret'];
  return Array.isArray(value) ? value[0] : value;
}

function sendJson(res: http.ServerResponse, status: number, body: unknown, headers?: Record<string, string>): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    ...headers,
  });
  res.end(payload);
}

function sendEmpty(res: http.ServerResponse, status: number, headers?: Record<string, string>): void {
  res.writeHead(status, headers);
  res.end();
}

export async function startGateway(options: GatewayOptions): Promise<GatewayHandle> {
  const core = new GatewayCore(options);
  const log = core.log;
  let closing = false;

  const clientIdOf = (req: http.IncomingMessage): string => {
    const value = req.headers['x-idbots-client-id'];
    const id = Array.isArray(value) ? value[0] : value;
    return typeof id === 'string' && id.trim().length > 0 ? id : 'unknown';
  };

  const pipeStreamResponse = (res: http.ServerResponse, result: ReturnType<GatewayCore['handleFileDownload']>): void => {
    if (!result.stream) {
      sendEmpty(res, result.status, result.headers);
      return;
    }
    res.writeHead(result.status, result.headers);
    result.stream.pipe(res);
    result.stream.on('error', () => {
      res.destroy();
    });
  };

  const handleUploadRoute = (req: http.IncomingMessage, res: http.ServerResponse, url: URL): void => {
    const name = url.searchParams.get('name') ?? '';
    const mime = typeof req.headers['content-type'] === 'string' ? req.headers['content-type'] : '';
    const started = core.beginUpload(name, mime);
    if (!('write' in started)) {
      sendEmpty(res, started.status, started.headers);
      return;
    }
    let finished = false;
    started.done.then((result) => {
      finished = true;
      req.resume();
      if (result.body !== undefined) {
        sendJson(res, result.status, result.body, result.headers);
      } else {
        sendEmpty(res, result.status, result.headers);
      }
    });
    req.on('data', (chunk: Buffer) => {
      if (finished) return;
      const ok = started.write(chunk);
      if (!ok && !finished) {
        req.pause();
        started.onDrain(() => {
          if (!finished) req.resume();
        });
      }
    });
    req.on('end', () => {
      if (!finished) started.end();
    });
    req.on('error', () => {
      if (!finished) started.abort();
    });
  };

  const handleSensitiveRoute = (req: http.IncomingMessage, res: http.ServerResponse): void => {
    const bodyChunks: Buffer[] = [];
    let bodySize = 0;
    let settled = false;
    req.on('data', (chunk: Buffer) => {
      bodySize += chunk.length;
      if (bodySize > 64 * 1024) {
        if (!settled) {
          settled = true;
          sendEmpty(res, 400);
        }
        req.destroy();
        return;
      }
      bodyChunks.push(chunk);
    });
    req.on('error', () => {
      if (!settled) {
        settled = true;
        sendEmpty(res, 400);
      }
    });
    req.on('end', async () => {
      if (settled) return;
      const reverifyHeader = req.headers['x-idbots-reverify'];
      const reverifyToken = Array.isArray(reverifyHeader) ? reverifyHeader[0] : (reverifyHeader ?? '');
      const result = await core.handleRevealMnemonic(
        reverifyToken,
        Buffer.concat(bodyChunks).toString('utf8'),
        clientIdOf(req),
      );
      if (settled) return;
      settled = true;
      if (result.body !== undefined) {
        sendJson(res, result.status, result.body, result.headers);
      } else {
        sendEmpty(res, result.status, result.headers);
      }
    });
  };

  const handleStaticBundleRoute = (req: http.IncomingMessage, res: http.ServerResponse, url: URL): void => {
    if (!options.staticBundleDir) {
      sendEmpty(res, 404);
      return;
    }
    const routePath = url.pathname.slice(APP_BUNDLE_PATH_PREFIX.length);
    let bundleRoot: string;
    try {
      bundleRoot = fs.realpathSync(options.staticBundleDir);
    } catch {
      sendEmpty(res, 404);
      return;
    }
    const decoded = decodePathSegment(routePath);
    if (decoded === null) {
      sendEmpty(res, 400);
      return;
    }
    const relative = decoded === '' || decoded === '/' ? 'index.html' : decoded.replace(/^\/+/, '');
    const resolved = path.normalize(path.join(bundleRoot, relative));
    if (!isInsideRoot(resolved, bundleRoot)) {
      sendEmpty(res, 404);
      return;
    }
    let filePath = resolved;
    try {
      const stat = fs.statSync(filePath);
      if (stat.isDirectory()) {
        filePath = path.join(filePath, 'index.html');
      }
    } catch {
      if (path.extname(relative) === '') filePath = path.join(bundleRoot, 'index.html');
      else {
        sendEmpty(res, 404);
        return;
      }
    }
    let stat: fs.Stats;
    try {
      stat = fs.statSync(filePath);
    } catch {
      sendEmpty(res, 404);
      return;
    }
    if (!stat.isFile()) {
      sendEmpty(res, 404);
      return;
    }
    const isIndex = path.basename(filePath) === 'index.html';
    const cacheControl = isIndex
      ? 'no-cache'
      : isHashedAsset(filePath)
        ? 'public, max-age=31536000, immutable'
        : isCacheableStaticMedia(filePath)
          ? 'public, max-age=86400'
          : 'no-cache';
    const etag = makeWeakEtag(stat.size, stat.mtimeMs);
    if (matchesIfNoneMatch(req.headers['if-none-match'], etag)) {
      sendEmpty(res, 304, {
        'Cache-Control': cacheControl,
        ETag: etag,
      });
      return;
    }
    res.writeHead(200, {
      'Content-Type': bundleContentType(filePath),
      'Content-Length': stat.size,
      'Cache-Control': cacheControl,
      ETag: etag,
    });
    fs.createReadStream(filePath).pipe(res);
  };

  const handleRequest = (req: http.IncomingMessage, res: http.ServerResponse): void => {
    const method = req.method ?? 'GET';
    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://localhost');
    } catch {
      sendEmpty(res, 404);
      return;
    }

    if (method === 'GET' && url.pathname === '/healthz') {
      sendJson(res, 200, { ok: true });
      return;
    }

    if (!secretMatches(options.secret, readRequestSecret(req))) {
      sendEmpty(res, 401);
      return;
    }

    if (method === 'GET' && url.pathname === '/readyz') {
      const readiness = buildReadinessResponse(options.readiness());
      sendJson(res, readiness.status, readiness.body);
      return;
    }
    if (method === 'GET' && url.pathname.startsWith(`${GATEWAY_FILES_PATH_PREFIX}/`)) {
      const rawToken = url.pathname.slice(GATEWAY_FILES_PATH_PREFIX.length + 1);
      pipeStreamResponse(res, core.handleFileDownload(rawToken, req.headers.range, req.headers['if-none-match']));
      return;
    }
    if (method === 'GET' && url.pathname.startsWith(`${MOBILE_PAGE_ROUTE_PATH_PREFIX}/`)) {
      const rawRest = url.pathname.slice(MOBILE_PAGE_ROUTE_PATH_PREFIX.length + 1);
      pipeStreamResponse(res, core.handleMobilePage(rawRest, req.headers.range, req.headers['if-none-match']));
      return;
    }
    if (method === 'POST' && url.pathname === GATEWAY_UPLOAD_PATH) {
      handleUploadRoute(req, res, url);
      return;
    }
    if (method === 'POST' && url.pathname === GATEWAY_SENSITIVE_REVEAL_MNEMONIC_PATH) {
      handleSensitiveRoute(req, res);
      return;
    }
    if (method === 'GET' && (url.pathname === APP_BUNDLE_PATH_PREFIX || url.pathname.startsWith(`${APP_BUNDLE_PATH_PREFIX}/`))) {
      handleStaticBundleRoute(req, res, url);
      return;
    }
    sendEmpty(res, 404);
  };

  const httpServer = http.createServer(handleRequest);
  const wss = new WebSocketServer({ noServer: true, maxPayload: WS_MAX_PAYLOAD_BYTES });

  httpServer.on('upgrade', (req, socket, head) => {
    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://localhost');
    } catch {
      socket.destroy();
      return;
    }
    if (url.pathname !== GATEWAY_WS_PATH) {
      socket.destroy();
      return;
    }
    if (!secretMatches(options.secret, readRequestSecret(req))) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    if (closing) {
      socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  });

  wss.on('connection', (ws: WebSocket, req: http.IncomingMessage) => {
    const clientIp =
      extractPublicClientIp(req.headers['x-forwarded-for']) ??
      extractPublicClientIp(req.socket?.remoteAddress);
    const handle = core.attachClient({
      clientId: clientIdOf(req),
      clientIp,
      sendText: (text: string) => {
        ws.send(text);
      },
      close: (code: number, reason?: string) => {
        ws.close(code, reason ?? '');
      },
      ping: () => {
        ws.ping();
      },
      terminate: () => {
        if (ws.readyState === ws.OPEN || ws.readyState === ws.CLOSING) {
          ws.terminate();
        }
      },
    });
    if (!handle) return;

    ws.on('pong', () => handle.onPong());
    ws.on('message', (data: Buffer, isBinary: boolean) => handle.onMessage(data, isBinary));
    ws.on('close', () => handle.onClose());
    ws.on('error', () => {
      // The close event follows; cleanup happens there.
    });
  });

  const handle = await new Promise<GatewayHandle>((resolve, reject) => {
    const onError = (error: Error): void => {
      reject(error);
    };
    httpServer.once('error', onError);
    httpServer.listen(options.port, options.host, () => {
      httpServer.removeListener('error', onError);
      const address = httpServer.address();
      const boundPort = typeof address === 'object' && address ? address.port : options.port;
      log('info', 'gateway.server', 'gateway listening', {
        host: options.host,
        port: boundPort,
        tier: options.tier,
        contractVersion: options.contractVersion,
        appVersion: options.appVersion,
      });
      resolve({
        port: boundPort,
        close: (closeOpts?: { code?: number; reason?: string }) =>
          shutdown(closeOpts?.code ?? CLOSE_SERVER_SHUTDOWN, closeOpts?.reason),
      });
    });
  });

  const shutdown = (code: number, reason?: string): Promise<void> =>
    new Promise<void>((resolve) => {
      if (closing) {
        resolve();
        return;
      }
      closing = true;
      core.close(code, reason);
      const terminateTimer = setTimeout(() => {
        core.forceTerminateClients();
      }, 250);
      terminateTimer.unref?.();
      httpServer.close(() => {
        clearTimeout(terminateTimer);
        resolve();
      });
    });

  return handle;
}

function isInsideRoot(resolvedPath: string, root: string): boolean {
  const normalizedRoot = path.normalize(root);
  const normalizedPath = path.normalize(resolvedPath);
  return normalizedPath === normalizedRoot || normalizedPath.startsWith(normalizedRoot + path.sep);
}

function isHashedAsset(filePath: string): boolean {
  return /[.-][0-9a-zA-Z_-]{8,}\.[a-z0-9]+$/i.test(path.basename(filePath));
}

const CACHEABLE_STATIC_MEDIA_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.svg',
  '.ico',
  '.woff',
  '.woff2',
]);

function isCacheableStaticMedia(filePath: string): boolean {
  return CACHEABLE_STATIC_MEDIA_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}



const BUNDLE_CONTENT_TYPE_BY_EXTENSION: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.json': 'application/json',
  '.map': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

function bundleContentType(filePath: string): string {
  const extension = path.extname(filePath).toLowerCase();
  return BUNDLE_CONTENT_TYPE_BY_EXTENSION[extension] ?? mimeForPath(filePath);
}
