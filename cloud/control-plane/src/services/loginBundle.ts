import fs from 'node:fs';
import path from 'node:path';
import type { AppContext } from '../context.js';
import { writeError, type RequestCtx, type Route } from '../http.js';
import { resolveSession } from '../routes/auth.js';

/**
 * Mobile login bundle at `/` and `/login` (REQ-B-19), plus static fallback
 * serving for `/terms`, `/privacy`, `/custody`, `/support`, and `/disclosure`.
 *
 * - A visitor with a valid cookie and a ready/degraded tenant is redirected
 *   to `/app/`; a valid cookie with a non-ready tenant gets the bundle (its
 *   JS shows the "preparing your Bot" state via /api/v1/me); no cookie gets
 *   the bundle for signing in.
 * - Legal pages never redirect signed-in users: both signed-in and signed-out
 *   visitors receive the HTML legal document.
 * - Static serving: index.html with `Cache-Control: no-cache`, hashed assets
 *   with `Cache-Control: public, max-age=31536000, immutable`.
 */

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
};

const LEGAL_FILES: Record<string, string> = {
  '/terms': 'terms.html',
  '/privacy': 'privacy.html',
  '/custody': 'custody.html',
  '/support': 'support.html',
  '/disclosure': 'custody.html',
};

async function serveLegalDocument(app: AppContext, reqCtx: RequestCtx): Promise<void> {
  const filename = LEGAL_FILES[reqCtx.path];
  if (!filename) {
    writeError(reqCtx.res, 404, 'NOT_FOUND', 'not found');
    return;
  }
  const base = path.resolve(app.config.legalDir);
  const file = path.normalize(path.join(base, filename));
  let stat: fs.Stats | null = null;
  if (file.startsWith(base + path.sep)) {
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
  reqCtx.res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': String(stat.size),
    'Cache-Control': 'no-cache',
  });
  if (reqCtx.method === 'HEAD') {
    reqCtx.res.end();
    return;
  }
  fs.createReadStream(file).pipe(reqCtx.res);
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

function isImmutableLoginAsset(relPath: string, filePath: string): boolean {
  return relPath.startsWith('assets/') || /[.-][0-9a-zA-Z_-]{8,}\.[a-z0-9]+$/i.test(path.basename(filePath));
}

async function serveLoginBundle(app: AppContext, reqCtx: RequestCtx): Promise<void> {
  const isEntryRoute = reqCtx.path === '/' || reqCtx.path === '/login';
  // Only redirect authenticated visitors on login entry routes (`/` and `/login`).
  // Static files such as `/favicon.ico` and `/icon-192.png` must never 302 into
  // `/app/` (which causes mobile WebViews to fetch HTML as a favicon on every
  // history pushState/navigation event).
  if (isEntryRoute) {
    const session = resolveSession(app, reqCtx.cookieHeader);
    if (session) {
      const tenant = app.db
        .prepare('SELECT status FROM tenants WHERE user_id = ?')
        .get(session.user.id) as { status: string } | undefined;
      if (tenant && (tenant.status === 'ready' || tenant.status === 'degraded')) {
        reqCtx.res.writeHead(302, { Location: '/app/' });
        reqCtx.res.end();
        return;
      }
      if (!tenant && app.config.mobileAppBundleDir) {
        const desktop = app.db
          .prepare("SELECT id FROM desktop_nodes WHERE user_id = ? AND status = 'active' LIMIT 1")
          .get(session.user.id) as { id: string } | undefined;
        if (desktop) {
          reqCtx.res.writeHead(302, { Location: `/app/?node=${encodeURIComponent(desktop.id)}` });
          reqCtx.res.end();
          return;
        }
      }
    }
  }

  const base = path.resolve(app.config.loginBundleDir);
  const rel = isEntryRoute ? 'index.html' : reqCtx.path.slice(1);
  let file = path.normalize(path.join(base, rel));
  if (!file.startsWith(base + path.sep)) {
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
  // Fallback `/favicon.ico` to `icon-192.png` when the bundle ships PNG icons
  // without a separate .ico file so browsers and WebViews cache a valid icon.
  if (!stat && reqCtx.path === '/favicon.ico') {
    const fallbackIcon = path.normalize(path.join(base, 'icon-192.png'));
    if (fallbackIcon.startsWith(base + path.sep)) {
      try {
        const candidate = fs.statSync(fallbackIcon);
        if (candidate.isFile()) {
          file = fallbackIcon;
          stat = candidate;
        }
      } catch {
        stat = null;
      }
    }
  }
  if (!stat) {
    writeError(reqCtx.res, 404, 'NOT_FOUND', 'not found');
    return;
  }

  const ext = path.extname(file).toLowerCase();
  const isHtml = ext === '.html';
  const cacheControl = isHtml
    ? 'no-cache'
    : isImmutableLoginAsset(rel, file)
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
    'Content-Type': CONTENT_TYPES[ext] ?? 'application/octet-stream',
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

export const loginRoutes: Route[] = [
  { method: 'GET', path: '/terms', handler: serveLegalDocument },
  { method: 'HEAD', path: '/terms', handler: serveLegalDocument },
  { method: 'GET', path: '/privacy', handler: serveLegalDocument },
  { method: 'HEAD', path: '/privacy', handler: serveLegalDocument },
  { method: 'GET', path: '/custody', handler: serveLegalDocument },
  { method: 'HEAD', path: '/custody', handler: serveLegalDocument },
  { method: 'GET', path: '/support', handler: serveLegalDocument },
  { method: 'HEAD', path: '/support', handler: serveLegalDocument },
  { method: 'GET', path: '/disclosure', handler: serveLegalDocument },
  { method: 'HEAD', path: '/disclosure', handler: serveLegalDocument },
  { method: 'GET', path: '/', handler: serveLoginBundle },
  { method: 'HEAD', path: '/', handler: serveLoginBundle },
  { method: 'GET', path: '/login', handler: serveLoginBundle },
  { method: 'HEAD', path: '/login', handler: serveLoginBundle },
  { method: 'GET', path: '/*', handler: serveLoginBundle },
  { method: 'HEAD', path: '/*', handler: serveLoginBundle },
];
