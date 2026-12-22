import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { AppContext } from '../context.js';
import { writeError, type RequestCtx, type Route } from '../http.js';
import { resolveSession } from '../routes/auth.js';
import { triggerWakeHibernatedTenant } from './hibernation.js';
import { resolveTenantForUser, type TenantLookupResult } from './tenantLookup.js';
import {
  extractTokenTargetNodeId,
  findOwnedActiveDesktopNode,
  listActiveDesktopNodes,
} from './nodes.js';

/**
 * HTTP proxy routes (REQ-B-14 + CR-DESK-001 §4.3), all streamed:
 *
 * - `GET /files/{token}` (cookie) → self-routes via unverified payload `t`
 *   (`d_...` to DesktopRelayHub after ownership check, else cloud tenant).
 * - `POST /upload?name=&node=...` (cookie + Origin) → routes `d_...` over
 *   DesktopRelayHub or cloud tenant HTTP, enforcing the 25 MB cap at the proxy.
 * - `GET /app/*` (cookie) → serves static `mobileAppBundleDir` directly from
 *   the control plane for Desktop nodes (and users without a cloud tenant) so
 *   static assets never traverse residential upload links; cloud-only requests
 *   continue proxying to the tenant container.
 * - `GET /pages/*` (cookie) → self-routes via the page token's `t` claim
 *   (`d_...` to DesktopRelayHub after ownership check, else cloud tenant).
 */

export const UPLOAD_LIMIT_BYTES = 25 * 1024 * 1024;

const PASS_HEADERS = [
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
  // Gateway /files and /pages answers carry `Access-Control-Allow-Origin: *`
  // so a sandboxed, opaque-origin document (the in-app Browser's MetaApp
  // iframe) can fetch its own assets — e.g. data/videos.json. Dropping the
  // header here makes that fetch fail CORS while the same URL works when
  // opened directly (same-origin) or on the web preview host.
  'access-control-allow-origin',
  'access-control-expose-headers',
  'vary',
];

const STATIC_APP_CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
};

function tenantNotReadyOrError(lookup: TenantLookupResult, reqCtx: RequestCtx): void {
  if (!lookup.ok) {
    if (lookup.code === 'NOT_READY') {
      writeError(reqCtx.res, 503, 'TENANT_NOT_READY', lookup.message);
    } else if (lookup.code === 'NO_TENANT') {
      writeError(reqCtx.res, 404, 'NOT_FOUND', lookup.message);
    } else {
      writeError(reqCtx.res, 502, 'UPSTREAM_ERROR', 'tenant unavailable');
    }
  }
}

/** Stream an upstream response into the client response; resolves when done. */
async function streamToRes(
  reqCtx: RequestCtx,
  target: string,
  method: string,
  headers: Record<string, string>,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (err?: unknown): void => {
      if (settled) return;
      settled = true;
      if (err !== undefined) reject(err);
      else resolve();
    };
    const upstreamReq = http.request(target, { method, headers }, (upstreamRes) => {
      const out: Record<string, string> = {};
      for (const name of PASS_HEADERS) {
        const value = upstreamRes.headers[name];
        if (typeof value === 'string') {
          out[name] = value;
        }
      }
      reqCtx.res.writeHead(upstreamRes.statusCode ?? 502, out);
      if (reqCtx.method === 'HEAD') {
        reqCtx.res.end();
        upstreamRes.resume();
        upstreamRes.destroy();
        finish();
        return;
      }
      upstreamRes.pipe(reqCtx.res);
      upstreamRes.on('end', () => finish());
      upstreamRes.on('error', (err) => finish(err));
    });
    upstreamReq.on('error', (err) => {
      if (settled) return;
      if (!reqCtx.res.headersSent) {
        writeError(reqCtx.res, 502, 'UPSTREAM_ERROR', 'tenant connection failed');
      } else {
        reqCtx.res.end();
      }
      finish(err);
    });
    upstreamReq.end();
  });
}

function resolveStaticMobileAppAssetPath(app: AppContext, rest: string): string | null {
  const bundleDir = app.config.mobileAppBundleDir;
  if (!bundleDir) return null;
  const cleaned = rest.replace(/^\/+/, '');
  if (!cleaned) return null;
  const ext = path.extname(cleaned).toLowerCase();
  // Only match concrete non-HTML static assets (hashed JS/CSS, icons, fonts,
  // manifest). Never intercept the SPA entrypoint or extensionless deep links.
  if (!ext || ext === '.html') return null;
  const base = path.resolve(bundleDir);
  const file = path.normalize(path.join(base, cleaned));
  if (!file.startsWith(base + path.sep)) return null;
  try {
    return fs.statSync(file).isFile() ? file : null;
  } catch {
    return null;
  }
}

function weakEtag(size: number, mtimeMs: number): string {
  return `W/"${size}-${Math.trunc(mtimeMs)}"`;
}

function ifNoneMatchMatches(header: string | string[] | undefined, etag: string): boolean {
  const raw = Array.isArray(header) ? header.join(',') : header;
  if (!raw) return false;
  const target = etag.replace(/^W\//, '');
  return raw.split(',').some((part) => {
    const token = part.trim();
    return token === '*' || token.replace(/^W\//, '') === target;
  });
}

function conditionalHeaders(reqCtx: RequestCtx): Record<string, string> {
  const out: Record<string, string> = {};
  const inm = reqCtx.req?.headers['if-none-match'];
  if (typeof inm === 'string' && inm.length > 0) {
    out['If-None-Match'] = inm;
  }
  const ims = reqCtx.req?.headers['if-modified-since'];
  if (typeof ims === 'string' && ims.length > 0) {
    out['If-Modified-Since'] = ims;
  }
  return out;
}

function isImmutableStaticAppAsset(relPath: string, filePath: string): boolean {
  return relPath.startsWith('assets/') || /[.-][0-9a-zA-Z_-]{8,}\.[a-z0-9]+$/i.test(path.basename(filePath));
}

function serveStaticMobileAppBundle(app: AppContext, reqCtx: RequestCtx, rest: string): void {
  const bundleDir = app.config.mobileAppBundleDir;
  if (!bundleDir || !fs.existsSync(bundleDir)) {
    writeError(reqCtx.res, 503, 'BUNDLE_UNAVAILABLE', 'static mobile app bundle is not configured');
    return;
  }
  const base = path.resolve(bundleDir);
  const cleaned = rest.replace(/^\/+/, '');
  const candidateRel = cleaned.length === 0 ? 'index.html' : cleaned;
  let file = path.normalize(path.join(base, candidateRel));
  if (!file.startsWith(base + path.sep) && file !== base) {
    writeError(reqCtx.res, 404, 'NOT_FOUND', 'not found');
    return;
  }
  let stat: fs.Stats | null = null;
  try {
    const candidate = fs.statSync(file);
    if (candidate.isFile()) stat = candidate;
  } catch {
    stat = null;
  }
  if (!stat) {
    // SPA fallback for extensionless routes inside /app/*
    if (!path.extname(candidateRel)) {
      file = path.join(base, 'index.html');
      try {
        const candidate = fs.statSync(file);
        if (candidate.isFile()) stat = candidate;
      } catch {
        stat = null;
      }
    }
    if (!stat) {
      writeError(reqCtx.res, 404, 'NOT_FOUND', 'not found');
      return;
    }
  }
  const ext = path.extname(file).toLowerCase();
  const isHtml = ext === '.html';
  const cacheControl = isHtml
    ? 'no-cache'
    : isImmutableStaticAppAsset(candidateRel, file)
      ? 'public, max-age=31536000, immutable'
      : 'public, max-age=86400';
  const etag = weakEtag(stat.size, stat.mtimeMs);
  if (ifNoneMatchMatches(reqCtx.req?.headers['if-none-match'], etag)) {
    reqCtx.res.writeHead(304, {
      'Cache-Control': cacheControl,
      ETag: etag,
    });
    reqCtx.res.end();
    return;
  }
  reqCtx.res.writeHead(200, {
    'Content-Type': STATIC_APP_CONTENT_TYPES[ext] ?? 'application/octet-stream',
    'Content-Length': String(stat.size),
    'Cache-Control': cacheControl,
    ETag: etag,
  });
  if (reqCtx.method === 'HEAD') {
    reqCtx.res.end();
    return;
  }
  fs.createReadStream(file).pipe(reqCtx.res);
}

async function proxyFile(
  app: AppContext,
  reqCtx: RequestCtx,
  _body: unknown,
  params: Record<string, string>,
): Promise<void> {
  const rawToken = params.token;
  const targetNodeId = extractTokenTargetNodeId(rawToken);
  const range = reqCtx.req?.headers.range;
  const cond = conditionalHeaders(reqCtx);

  if (targetNodeId && targetNodeId.startsWith('d_')) {
    const owned = findOwnedActiveDesktopNode(app, reqCtx.user!.id, targetNodeId);
    if (!owned) {
      writeError(reqCtx.res, 404, 'NOT_FOUND', 'file not found');
      return;
    }
    if (!app.desktopRelay) {
      writeError(reqCtx.res, 503, 'NODE_OFFLINE', 'desktop relay is unavailable');
      return;
    }
    await app.desktopRelay.proxyHttpGet(
      owned.id,
      reqCtx,
      `/gateway/v1/files/${encodeURIComponent(rawToken)}`,
      {
        ...cond,
        ...(typeof range === 'string' ? { Range: range } : {}),
      },
    );
    return;
  }

  const lookup = await resolveTenantForUser(app, reqCtx.user!.id);
  if (!lookup.ok) {
    tenantNotReadyOrError(lookup, reqCtx);
    return;
  }
  const headers: Record<string, string> = {
    'X-IDBots-Gateway-Secret': lookup.resolved.secret,
    ...cond,
  };
  if (typeof range === 'string') {
    headers.Range = range;
  }
  await streamToRes(
    reqCtx,
    `${lookup.resolved.baseUrl}/gateway/v1/files/${encodeURIComponent(rawToken)}`,
    'GET',
    headers,
  );
}

export interface UploadBridgeSource {
  on(event: 'data', listener: (chunk: Buffer) => void): unknown;
  on(event: 'end', listener: () => void): unknown;
  on(event: 'error', listener: (err: Error) => void): unknown;
  pause(): unknown;
  resume(): unknown;
}

export interface UploadBridgeTarget {
  write(chunk: Buffer): boolean;
  end(): unknown;
  destroy(): unknown;
  once(event: 'drain', listener: () => void): unknown;
}

/**
 * Forward an upload stream with an exact byte cap and write backpressure so a
 * slow tenant container cannot force the control plane to buffer up to 25 MB
 * per concurrent upload in heap memory.
 */
export function attachUploadStreamBridge(
  source: UploadBridgeSource,
  target: UploadBridgeTarget,
  options: {
    limitBytes: number;
    isSettled: () => boolean;
    onLimitExceeded: () => void;
    onClientError: () => void;
  },
): { abort: () => void } {
  let count = 0;
  let stopped = false;
  let pausedForDrain = false;

  const abort = () => {
    if (stopped) return;
    stopped = true;
    pausedForDrain = false;
    source.resume();
  };

  source.on('data', (chunk: Buffer) => {
    if (stopped) return;
    count += chunk.length;
    if (count > options.limitBytes) {
      stopped = true;
      pausedForDrain = false;
      target.destroy();
      options.onLimitExceeded();
      source.resume(); // drain remaining client bytes without forwarding
      return;
    }
    if (!target.write(chunk) && !pausedForDrain) {
      pausedForDrain = true;
      source.pause();
      target.once('drain', () => {
        pausedForDrain = false;
        if (!stopped && !options.isSettled()) {
          source.resume();
        }
      });
    }
  });

  source.on('end', () => {
    if (!stopped) {
      target.end();
    }
  });

  source.on('error', () => {
    if (stopped) return;
    stopped = true;
    pausedForDrain = false;
    target.destroy();
    options.onClientError();
  });

  return { abort };
}

async function proxyUpload(app: AppContext, reqCtx: RequestCtx): Promise<void> {
  const req = reqCtx.req!;
  const original = new URL(req.url ?? '/upload', 'http://localhost');
  const requestedNode = original.searchParams.get('node')?.trim() || null;

  if (requestedNode && requestedNode.startsWith('d_')) {
    const owned = findOwnedActiveDesktopNode(app, reqCtx.user!.id, requestedNode);
    if (!owned) {
      writeError(reqCtx.res, 404, 'NOT_FOUND', 'desktop node not found');
      req.resume();
      return;
    }
    if (!app.desktopRelay) {
      writeError(reqCtx.res, 503, 'NODE_OFFLINE', 'desktop relay is unavailable');
      req.resume();
      return;
    }
    const forwardParams = new URLSearchParams(original.searchParams);
    forwardParams.delete('node');
    const query = forwardParams.toString();
    await app.desktopRelay.proxyHttpUpload(
      owned.id,
      reqCtx,
      `/gateway/v1/upload${query ? `?${query}` : ''}`,
      UPLOAD_LIMIT_BYTES,
    );
    return;
  }

  if (requestedNode && !requestedNode.startsWith('t_')) {
    writeError(reqCtx.res, 404, 'NOT_FOUND', 'invalid node selector');
    req.resume();
    return;
  }

  const lookup = await resolveTenantForUser(app, reqCtx.user!.id);
  if (!lookup.ok) {
    tenantNotReadyOrError(lookup, reqCtx);
    req.resume();
    return;
  }
  if (requestedNode && lookup.resolved.tenant.id !== requestedNode) {
    writeError(reqCtx.res, 404, 'NOT_FOUND', 'tenant not found');
    req.resume();
    return;
  }
  const target = `${lookup.resolved.baseUrl}/gateway/v1/upload${original.search}`;

  await new Promise<void>((resolve) => {
    let settled = false;
    const done = (): void => {
      if (!settled) {
        settled = true;
        resolve();
      }
    };
    const upstreamReq = http.request(
      target,
      {
        method: 'POST',
        headers: {
          'X-IDBots-Gateway-Secret': lookup.resolved.secret,
          ...(typeof req.headers['content-type'] === 'string'
            ? { 'Content-Type': req.headers['content-type'] }
            : {}),
        },
      },
      (upstreamRes) => {
        const out: Record<string, string> = {};
        for (const name of PASS_HEADERS) {
          const value = upstreamRes.headers[name];
          if (typeof value === 'string') {
            out[name] = value;
          }
        }
        reqCtx.res.writeHead(upstreamRes.statusCode ?? 502, out);
        upstreamRes.pipe(reqCtx.res);
        upstreamRes.on('end', done);
        upstreamRes.on('error', done);
      },
    );
    const bridge = attachUploadStreamBridge(req, upstreamReq, {
      limitBytes: UPLOAD_LIMIT_BYTES,
      isSettled: () => settled,
      onLimitExceeded: () => {
        if (!reqCtx.res.headersSent) {
          writeError(reqCtx.res, 413, 'PAYLOAD_TOO_LARGE', 'upload over the 25 MB limit');
        }
        done();
      },
      onClientError: () => {
        if (!reqCtx.res.headersSent) {
          writeError(reqCtx.res, 502, 'UPSTREAM_ERROR', 'client upload interrupted');
        }
        done();
      },
    });
    upstreamReq.on('error', () => {
      bridge.abort();
      if (!reqCtx.res.headersSent) {
        writeError(reqCtx.res, 502, 'UPSTREAM_ERROR', 'tenant connection failed');
      } else {
        reqCtx.res.end();
      }
      done();
    });
  });
}

function redirectToLogin(reqCtx: RequestCtx): void {
  const original = reqCtx.req?.url ?? '/app/';
  const returnTo = original.startsWith('/app/') ? original : '/app/';
  reqCtx.res.writeHead(302, { Location: `/login?returnTo=${encodeURIComponent(returnTo)}` });
  reqCtx.res.end();
}

async function proxyApp(
  app: AppContext,
  reqCtx: RequestCtx,
  _body: unknown,
  params: Record<string, string>,
): Promise<void> {
  const session = resolveSession(app, reqCtx.cookieHeader);
  if (!session) {
    redirectToLogin(reqCtx);
    return;
  }
  const original = new URL(reqCtx.req?.url ?? '/app/', 'http://localhost');
  const requestedNode = original.searchParams.get('node')?.trim() || null;
  const rest = params['*'] ?? '';

  // Static /app/* for Desktop nodes (never proxied over residential upload links).
  if (requestedNode && requestedNode.startsWith('d_')) {
    const owned = findOwnedActiveDesktopNode(app, session.user.id, requestedNode);
    if (!owned) {
      redirectToLogin(reqCtx);
      return;
    }
    serveStaticMobileAppBundle(app, reqCtx, rest);
    return;
  }

  // Sub-resources referenced by /app/?node=d_... (e.g. /app/assets/index-<hash>.js)
  // do not carry ?node= in their URL. Serve concrete non-HTML static assets directly
  // from mobileAppBundleDir for users with an active bound desktop so a hibernated
  // or version-skewed cloud tenant cannot 302/404 break the desktop PWA load.
  if (
    resolveStaticMobileAppAssetPath(app, rest) !== null &&
    listActiveDesktopNodes(app, session.user.id).length > 0
  ) {
    serveStaticMobileAppBundle(app, reqCtx, rest);
    return;
  }

  const lookup = await resolveTenantForUser(app, session.user.id);
  if (!lookup.ok) {
    // Desktop-only users (no cloud tenant row) also load the static app bundle
    // directly from the control plane when they have at least one bound desktop.
    if (lookup.code === 'NO_TENANT' && listActiveDesktopNodes(app, session.user.id).length > 0) {
      serveStaticMobileAppBundle(app, reqCtx, rest);
      return;
    }
    triggerWakeHibernatedTenant(app, session.user.id);
    // Not ready/degraded (or anything else): the client polls /me and returns.
    redirectToLogin(reqCtx);
    return;
  }
  const target = `${lookup.resolved.baseUrl}/app/${rest}${original.search}`;
  await streamToRes(reqCtx, target, 'GET', {
    'X-IDBots-Gateway-Secret': lookup.resolved.secret,
    ...conditionalHeaders(reqCtx),
  });
}

async function proxyPages(
  app: AppContext,
  reqCtx: RequestCtx,
  _body: unknown,
  params: Record<string, string>,
): Promise<void> {
  const session = resolveSession(app, reqCtx.cookieHeader);
  if (!session) {
    redirectToLogin(reqCtx);
    return;
  }
  const original = new URL(reqCtx.req?.url ?? '/pages/', 'http://localhost');
  const rest = params['*'] ?? '';
  const firstSlash = rest.indexOf('/');
  const rawToken = firstSlash === -1 ? rest : rest.slice(0, firstSlash);
  const targetNodeId = extractTokenTargetNodeId(rawToken);
  const range = reqCtx.req?.headers.range;
  const cond = conditionalHeaders(reqCtx);

  if (targetNodeId && targetNodeId.startsWith('d_')) {
    const owned = findOwnedActiveDesktopNode(app, session.user.id, targetNodeId);
    if (!owned) {
      writeError(reqCtx.res, 404, 'NOT_FOUND', 'page not found');
      return;
    }
    if (!app.desktopRelay) {
      writeError(reqCtx.res, 503, 'NODE_OFFLINE', 'desktop relay is unavailable');
      return;
    }
    await app.desktopRelay.proxyHttpGet(
      owned.id,
      reqCtx,
      `/gateway/v1/pages/${rest}${original.search}`,
      {
        ...cond,
        ...(typeof range === 'string' ? { Range: range } : {}),
      },
    );
    return;
  }

  const lookup = await resolveTenantForUser(app, session.user.id);
  if (!lookup.ok) {
    tenantNotReadyOrError(lookup, reqCtx);
    return;
  }
  const headers: Record<string, string> = {
    'X-IDBots-Gateway-Secret': lookup.resolved.secret,
    ...cond,
  };
  if (typeof range === 'string') {
    headers.Range = range;
  }
  await streamToRes(
    reqCtx,
    `${lookup.resolved.baseUrl}/gateway/v1/pages/${rest}${original.search}`,
    'GET',
    headers,
  );
}

export const proxyRoutes: Route[] = [
  { method: 'GET', path: '/files/:token', auth: true, handler: proxyFile },
  { method: 'POST', path: '/upload', auth: true, raw: true, handler: proxyUpload },
  { method: 'GET', path: '/app/*', handler: proxyApp },
  { method: 'HEAD', path: '/app/*', handler: proxyApp },
  { method: 'GET', path: '/pages/*', handler: proxyPages },
];
