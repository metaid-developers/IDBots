import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { after, before, describe, test } from 'node:test';
import Database from 'better-sqlite3';
import { WebSocket } from 'ws';
import { MIGRATIONS } from '../src/db/migrations.js';
import { runMigrations } from '../src/db/index.js';
import { UPLOAD_LIMIT_BYTES } from '../src/services/httpProxy.js';
import { parseTunnelTextFrame } from '../src/services/desktopTunnelProtocol.js';
import { FakeDocker } from './fake-docker/index.mjs';
import {
  api,
  freshDb,
  insertDesktopBindCaptcha,
  insertInvite,
  sessionCookieFrom,
  startTestApp,
  waitFor,
  type TestApp,
} from './helpers.js';

const require = createRequire(import.meta.url);
// Import the real compiled Desktop GatewayCore + C5 tunnel adapter from the repo root
// to verify wire-level interoperability end-to-end.
const { GatewayCore } = require('../../../dist-electron/main/gateway/core.js');
const { attachGatewayCoreToTunnelSocket } = require('../../../dist-electron/main/gateway/tunnelAdapter.js');
const { signFileToken } = require('../../../dist-electron/main/gateway/tokens.js');
const { hostMobilePage } = require('../../../dist-electron/main/gateway/mobilePages.js');

interface NodeSummary {
  id: string;
  kind: 'cloud' | 'desktop';
  name: string;
  online: boolean;
  status: string;
  platform?: string;
  appVersion: string | null;
  contractVersion: string | null;
  lastSeenAt: number | null;
}

const PHONE_A = '+8613900008101';
const PHONE_B = '+8613900008102';
const PHONE_UNBOUND = '+8613900008103';

function openMobileWs(
  baseUrl: string,
  pathWithQuery: string,
  cookie: string,
): Promise<{ ws: WebSocket; frames: string[]; closed: Promise<{ code: number; reason: string }> }> {
  const wsUrl = `${baseUrl.replace(/^http/, 'ws')}${pathWithQuery}`;
  const ws = new WebSocket(wsUrl, {
    headers: {
      Origin: baseUrl,
      Cookie: cookie,
    },
  });
  const frames: string[] = [];
  ws.on('message', (data) => frames.push(data.toString('utf8')));
  const closed = new Promise<{ code: number; reason: string }>((resolve) => {
    ws.once('close', (code, reason) => resolve({ code, reason: reason.toString('utf8') }));
  });
  return new Promise((resolve, reject) => {
    ws.once('open', () => resolve({ ws, frames, closed }));
    ws.once('error', reject);
  });
}

function rawHttpRequest(
  baseUrl: string,
  method: string,
  urlPath: string,
  headers: Record<string, string>,
  body?: Buffer,
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const url = new URL(urlPath, baseUrl);
    const req = http.request(
      url,
      { method, headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          }),
        );
      },
    );
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

describe('Migration 12 upgrade safety (sms_codes preservation + desktop_nodes)', () => {
  test('preserves existing sms_codes rows and allows desktop_bind purpose', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-mig12-'));
    const db = new Database(path.join(dir, 'mig12.sqlite'));
    try {
      db.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL)');
      // Apply migrations 1..11 manually first.
      for (const m of MIGRATIONS.filter((x) => x.version <= 11)) {
        db.transaction(() => {
          m.up(db);
          db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)').run(m.version, 1000);
        })();
      }
      // Seed a legacy sms_codes row before migration 12.
      db.prepare(
        `INSERT INTO sms_codes (phone_e164, purpose, code_hash, attempts, expires_at, consumed_at, ip, created_at)
         VALUES ('+8613900008000', 'login', 'hash_legacy', 1, 9999999999999, NULL, '127.0.0.1', 5000)`,
      ).run();

      // Run migration 12.
      runMigrations(db, 2000);

      const legacy = db.prepare('SELECT * FROM sms_codes WHERE code_hash = ?').get('hash_legacy') as {
        phone_e164: string;
        purpose: string;
        attempts: number;
      };
      assert.equal(legacy.phone_e164, '+8613900008000');
      assert.equal(legacy.purpose, 'login');
      assert.equal(legacy.attempts, 1);

      // Now desktop_bind purpose succeeds.
      db.prepare(
        `INSERT INTO sms_codes (phone_e164, purpose, code_hash, attempts, expires_at, consumed_at, ip, created_at)
         VALUES ('+8613900008001', 'desktop_bind', 'hash_bind', 0, 9999999999999, NULL, '127.0.0.1', 6000)`,
      ).run();
      const boundRow = db.prepare("SELECT purpose FROM sms_codes WHERE code_hash = 'hash_bind'").get() as {
        purpose: string;
      };
      assert.equal(boundRow.purpose, 'desktop_bind');
    } finally {
      db.close();
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // tolerant cleanup
      }
    }
  });
});

describe('CR-DESK-001 end-to-end: Desktop bind, C5 tunnel, multi-node routing & isolation', () => {
  let db: Database.Database;
  let fake: FakeDocker;
  let app: TestApp;
  let tempDir: string;
  let staticBundleDir: string;
  let desktopWorkspace: string;
  let desktopUploads: string;

  before(async () => {
    db = freshDb();
    fake = new FakeDocker();
    await fake.listen(0);

    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-desk-e2e-'));
    staticBundleDir = path.join(tempDir, 'dist-mobile');
    desktopWorkspace = path.join(tempDir, 'desktop-ws');
    desktopUploads = path.join(desktopWorkspace, 'uploads');
    fs.mkdirSync(path.join(staticBundleDir, 'assets'), { recursive: true });
    fs.mkdirSync(desktopUploads, { recursive: true });
    fs.writeFileSync(path.join(staticBundleDir, 'index.html'), '<html><body>STATIC_MOBILE_APP</body></html>', 'utf8');
    fs.writeFileSync(path.join(staticBundleDir, 'assets', 'main.js'), 'console.log("static-app");', 'utf8');

    app = await startTestApp({
      db,
      dockerUrl: fake.url(),
      fakeSmsNumbers: [PHONE_A, PHONE_B, PHONE_UNBOUND],
      mobileAppBundleDir: staticBundleDir,
      wsProxy: { pingIntervalMs: 5_000, pongTimeoutMs: 15_000 },
      desktopRelay: { pingIntervalMs: 5_000, pongTimeoutMs: 15_000 },
    });
  });

  after(async () => {
    await app.close();
    await fake.close();
    db.close();
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // tolerant cleanup
    }
  });

  test('full desktop lifecycle: bind (1:N, no invite), desktop login, C5 WS/files/pages/upload, 4009/4014, cross-user isolation, cloud upgrade, revoke', async () => {
    // 1. Unbound phone trying mode: 'desktop' login is indistinguishable at send time, then fails as an invalid code
    const unboundSend = await api(app.baseUrl, '/api/v1/auth/sms/send', {
      method: 'POST',
      body: { phone: PHONE_UNBOUND, purpose: 'login', mode: 'desktop' },
    });
    assert.equal(unboundSend.status, 200);
    const unboundVerify = await api(app.baseUrl, '/api/v1/auth/sms/verify', {
      method: 'POST',
      body: { phone: PHONE_UNBOUND, code: '246810', mode: 'desktop' },
    });
    assert.equal(unboundVerify.status, 400);
    assert.equal((unboundVerify.json as { error: { code: string } }).error.code, 'CODE_INVALID');
    assert.equal(unboundVerify.setCookie.length, 0);

    // 2. Bind Desktop #1 (Home Mac) for PHONE_A without any invite code or Origin header
    const captcha1 = insertDesktopBindCaptcha(db, app.config, { phone: PHONE_A });
    const bindSend1 = await api(app.baseUrl, '/api/v1/desktop/bind/sms/send', {
      method: 'POST',
      origin: null,
      body: { phone: PHONE_A, captchaId: captcha1.challengeId, captchaAnswer: captcha1.code },
    });
    assert.equal(bindSend1.status, 200);

    const bindVerify1 = await api(app.baseUrl, '/api/v1/desktop/bind/sms/verify', {
      method: 'POST',
      origin: null,
      body: {
        phone: PHONE_A,
        code: '246810',
        deviceName: 'Home MacBook',
        platform: 'darwin',
        appVersion: '1.1.4',
        contractVersion: '1.2.0',
      },
    });
    assert.equal(bindVerify1.status, 200);
    const node1 = bindVerify1.json as {
      nodeId: string;
      deviceToken: string;
      gatewaySecret: string;
      user: { id: string };
    };
    assert.match(node1.nodeId, /^d_[a-z2-7]{20}$/);
    assert.ok(node1.deviceToken.length >= 32);
    assert.ok(node1.gatewaySecret.length >= 32);

    // Confirm NO cloud tenant row was created for desktop-only user.
    const tenantBefore = db.prepare('SELECT id FROM tenants WHERE user_id = ?').get(node1.user.id);
    assert.equal(tenantBefore, undefined);

    // 3. Bind Desktop #2 (Office PC) to the same phone (1 : N from day one)
    // Clear 60 s SMS cooldown for PHONE_A in test DB to immediately bind second machine.
    db.prepare('DELETE FROM sms_codes WHERE phone_e164 = ?').run(PHONE_A);
    const captcha2 = insertDesktopBindCaptcha(db, app.config, { phone: PHONE_A });
    const bindSend2 = await api(app.baseUrl, '/api/v1/desktop/bind/sms/send', {
      method: 'POST',
      origin: null,
      body: { phone: PHONE_A, captchaId: captcha2.challengeId, captchaAnswer: captcha2.code },
    });
    assert.equal(bindSend2.status, 200);
    const bindVerify2 = await api(app.baseUrl, '/api/v1/desktop/bind/sms/verify', {
      method: 'POST',
      origin: null,
      body: {
        phone: PHONE_A,
        code: '246810',
        deviceName: 'Office PC',
        platform: 'win32',
        appVersion: '1.1.4',
        contractVersion: '1.2.0',
      },
    });
    assert.equal(bindVerify2.status, 200);
    const node2 = bindVerify2.json as { nodeId: string; deviceToken: string; user: { id: string } };
    assert.equal(node2.user.id, node1.user.id);
    assert.notEqual(node2.nodeId, node1.nodeId);

    // 4. Mobile login with mode: 'desktop' (no invite code)
    db.prepare('DELETE FROM sms_codes WHERE phone_e164 = ?').run(PHONE_A);
    const loginSend = await api(app.baseUrl, '/api/v1/auth/sms/send', {
      method: 'POST',
      body: { phone: PHONE_A, purpose: 'login', mode: 'desktop' },
    });
    assert.equal(loginSend.status, 200);
    const loginVerify = await api(app.baseUrl, '/api/v1/auth/sms/verify', {
      method: 'POST',
      body: { phone: PHONE_A, code: '246810', mode: 'desktop' },
    });
    assert.equal(loginVerify.status, 200);
    const loginBody = loginVerify.json as { user: { id: string }; tenant: null; nodes: NodeSummary[] };
    assert.equal(loginBody.tenant, null);
    assert.equal(loginBody.nodes.length, 2);
    assert.equal(loginBody.nodes[0].online, false);
    assert.equal(loginBody.nodes[0].status, 'offline');
    const cookieA = sessionCookieFrom(loginVerify.setCookie);

    // 5. While Desktop #1 is offline:
    //    - /app/?node=d_... still serves static bundle directly from control plane!
    const staticAppRes = await rawHttpRequest(
      app.baseUrl,
      'GET',
      `/app/?node=${encodeURIComponent(node1.nodeId)}`,
      { Cookie: cookieA },
    );
    assert.equal(staticAppRes.status, 200);
    assert.match(staticAppRes.body.toString('utf8'), /STATIC_MOBILE_APP/);
    assert.equal(staticAppRes.headers['cache-control'], 'no-cache');

    //    - /ws?node=d_... closes with 4014 DESKTOP_OFFLINE
    const offlineWs = await openMobileWs(app.baseUrl, `/ws?node=${encodeURIComponent(node1.nodeId)}`, cookieA);
    const offlineClose = await offlineWs.closed;
    assert.equal(offlineClose.code, 4014);

    //    - /upload?node=d_... returns 503 NODE_OFFLINE
    const offlineUpload = await rawHttpRequest(
      app.baseUrl,
      'POST',
      `/upload?node=${encodeURIComponent(node1.nodeId)}&name=off.txt`,
      { Cookie: cookieA, Origin: app.baseUrl, 'Content-Type': 'text/plain' },
      Buffer.from('hello'),
    );
    assert.equal(offlineUpload.status, 503);
    assert.equal(JSON.parse(offlineUpload.body.toString('utf8')).error.code, 'NODE_OFFLINE');

    // 6. Issue tunnel ticket (single-use) & connect real GatewayCore via C5 reverse tunnel
    const ticketRes = await api(app.baseUrl, '/api/v1/desktop/tunnel-ticket', {
      method: 'POST',
      origin: null,
      headers: { Authorization: `Bearer ${node1.deviceToken}` },
      body: { appVersion: '1.1.5', contractVersion: '1.2.0' },
    });
    assert.equal(ticketRes.status, 200);
    const { relayUrl, ticket } = ticketRes.json as { relayUrl: string; ticket: string; expiresAt: number };
    assert.ok(relayUrl.endsWith('/api/v1/desktop/tunnel'));

    const sampleFile = path.join(desktopWorkspace, 'hello.txt');
    fs.writeFileSync(sampleFile, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789', 'utf8');
    const pageDir = path.join(desktopWorkspace, 'report-page');
    fs.mkdirSync(pageDir, { recursive: true });
    fs.writeFileSync(path.join(pageDir, 'index.html'), '<html>DESKTOP_PAGE_OK</html>', 'utf8');

    const desktopPaths = {
      dataRoot: tempDir,
      workspaceRoot: desktopWorkspace,
      uploadsRoot: desktopUploads,
    };
    const hostedPage = hostMobilePage(
      { secret: node1.gatewaySecret, tenantId: node1.nodeId, paths: desktopPaths, realpathSync: fs.realpathSync },
      { path: pageDir },
    ) as { token: string };
    assert.ok(hostedPage.token);

    const broadcastListeners = new Set<(channel: string, args: unknown[]) => void>();
    const emitDesktopBroadcast = (channel: string, args: unknown[]) => {
      for (const fn of broadcastListeners) fn(channel, args);
    };

    const core = new GatewayCore({
      secret: node1.gatewaySecret,
      tenantId: node1.nodeId,
      tier: 'P1',
      nodeType: 'desktop',
      capabilities: { revealMnemonic: false, cloudBilling: false, mobilePages: true, pushNotify: false },
      appVersion: '1.1.5',
      contractVersion: '1.2.0',
      commit: 'test-commit',
      paths: desktopPaths,
      readiness: () => ({ ready: true, phase: 'ready', degradedReasons: [] }),
      hasHandler: (channel: string) => channel === 'cowork:session:list',
      invokeHandler: async (channel: string) => {
        if (channel === 'cowork:session:list') {
          return { sessions: [{ id: 'desk-s1', title: 'Local Mac Session' }] };
        }
        throw new Error(`unexpected channel ${channel}`);
      },
      addBroadcastListener: (listener: (channel: string, args: unknown[]) => void) => {
        broadcastListeners.add(listener);
        return () => broadcastListeners.delete(listener);
      },
      revealMnemonic: async () => 'never-returned',
      logger: () => {},
    });

    const tunnelWs = new WebSocket(`${relayUrl}?ticket=${encodeURIComponent(ticket)}`);
    const tunnelHandle = attachGatewayCoreToTunnelSocket(core, tunnelWs, {
      nodeId: node1.nodeId,
      appVersion: '1.1.5',
      contractVersion: '1.2.0',
      platform: 'darwin',
      capabilities: { revealMnemonic: false, cloudBilling: false, mobilePages: true, pushNotify: false },
    });
    await tunnelHandle.ready;

    // Single-use ticket reuse must be rejected with HTTP 401.
    const replayStatus = await new Promise<number>((resolve) => {
      const dup = new WebSocket(`${relayUrl}?ticket=${encodeURIComponent(ticket)}`);
      dup.once('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
      dup.once('open', () => {
        dup.close();
        resolve(200);
      });
    });
    assert.equal(replayStatus, 401);

    // /api/v1/me and /metrics now report Desktop #1 online!
    const meOnline = await api(app.baseUrl, '/api/v1/me', { cookie: cookieA });
    assert.equal(meOnline.status, 200);
    const meNodes = (meOnline.json as { nodes: NodeSummary[] }).nodes;
    assert.equal(meNodes.find((n) => n.id === node1.nodeId)?.online, true);
    assert.equal(meNodes.find((n) => n.id === node2.nodeId)?.online, false);

    const metricsRes = await rawHttpRequest(app.metricsUrl, 'GET', '/metrics', {});
    assert.match(metricsRes.body.toString('utf8'), /cp_desktop_tunnels_connected 1/);

    // 7. End-to-end Mobile C2 WS over C5 tunnel: welcome, invoke, event, and 4th socket 4009
    const m1 = await openMobileWs(app.baseUrl, `/ws?node=${encodeURIComponent(node1.nodeId)}`, cookieA);
    await waitFor(() => (m1.frames.length >= 1 ? true : null), 3000);
    const welcome = JSON.parse(m1.frames[0]);
    assert.equal(welcome.type, 'welcome');
    assert.equal(welcome.tenantId, node1.nodeId);
    assert.equal(welcome.nodeType, 'desktop');
    assert.equal(welcome.capabilities.revealMnemonic, false);

    m1.ws.send(JSON.stringify({ v: 1, type: 'invoke', id: 'q1', channel: 'cowork:session:list', args: [] }));
    await waitFor(() => (m1.frames.some((f) => JSON.parse(f).id === 'q1') ? true : null), 3000);
    const q1Res = JSON.parse(m1.frames.find((f) => JSON.parse(f).id === 'q1')!);
    assert.equal(q1Res.ok, true);
    assert.equal(q1Res.value.sessions[0].title, 'Local Mac Session');

    // Broadcast event reaches mobile
    emitDesktopBroadcast('cowork:stream:complete', [{ sessionId: 'desk-s1' }]);
    await waitFor(() => (m1.frames.some((f) => JSON.parse(f).type === 'event') ? true : null), 3000);

    // 2nd and 3rd sockets succeed; 4th socket receives 4009
    const m2 = await openMobileWs(app.baseUrl, `/ws?node=${encodeURIComponent(node1.nodeId)}`, cookieA);
    const m3 = await openMobileWs(app.baseUrl, `/ws?node=${encodeURIComponent(node1.nodeId)}`, cookieA);
    await waitFor(() => (m2.frames.length >= 1 && m3.frames.length >= 1 ? true : null), 3000);
    const m4 = await openMobileWs(app.baseUrl, `/ws?node=${encodeURIComponent(node1.nodeId)}`, cookieA);
    const m4Close = await m4.closed;
    assert.equal(m4Close.code, 4009);
    m2.ws.close();
    m3.ws.close();
    await Promise.all([m2.closed, m3.closed]);

    // 8. Signed file download (full + Range 206) & hosted mobile page via self-routing
    const fileToken = signFileToken(
      node1.gatewaySecret,
      node1.nodeId,
      fs.realpathSync(sampleFile),
      'attachment',
      Date.now() + 300_000,
    );
    const fullFileRes = await rawHttpRequest(
      app.baseUrl,
      'GET',
      `/files/${encodeURIComponent(fileToken)}`,
      { Cookie: cookieA },
    );
    assert.equal(fullFileRes.status, 200);
    assert.equal(fullFileRes.body.toString('utf8'), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789');

    const rangeFileRes = await rawHttpRequest(
      app.baseUrl,
      'GET',
      `/files/${encodeURIComponent(fileToken)}`,
      { Cookie: cookieA, Range: 'bytes=0-9' },
    );
    assert.equal(rangeFileRes.status, 206);
    assert.equal(rangeFileRes.body.toString('utf8'), 'ABCDEFGHIJ');

    const pageRes = await rawHttpRequest(
      app.baseUrl,
      'GET',
      `/pages/${encodeURIComponent(hostedPage.token)}/index.html`,
      { Cookie: cookieA },
    );
    assert.equal(pageRes.status, 200);
    assert.equal(pageRes.body.toString('utf8'), '<html>DESKTOP_PAGE_OK</html>');

    // 9. Upload over C5 tunnel (success + >25 MB 413 cap)
    const upPayload = Buffer.from('desktop-upload-bytes-12345', 'utf8');
    const upRes = await rawHttpRequest(
      app.baseUrl,
      'POST',
      `/upload?node=${encodeURIComponent(node1.nodeId)}&name=mobile-note.txt`,
      { Cookie: cookieA, Origin: app.baseUrl, 'Content-Type': 'text/plain' },
      upPayload,
    );
    assert.equal(upRes.status, 200);
    const upJson = JSON.parse(upRes.body.toString('utf8')) as { path: string; size: number };
    assert.equal(upJson.size, upPayload.length);
    assert.equal(fs.readFileSync(upJson.path, 'utf8'), upPayload.toString('utf8'));

    // Upload exceeding 25 MB is cut at the control-plane proxy with 413 PAYLOAD_TOO_LARGE
    const overStatus = await new Promise<number>((resolve, reject) => {
      const url = new URL(`/upload?node=${encodeURIComponent(node1.nodeId)}&name=huge.bin`, app.baseUrl);
      const req = http.request(
        url,
        {
          method: 'POST',
          headers: {
            Cookie: cookieA,
            Origin: app.baseUrl,
            'Content-Type': 'application/octet-stream',
          },
        },
        (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode ?? 0));
        },
      );
      req.on('error', () => {
        // Peer may close early after 413; response listener resolves status.
      });
      const chunk = Buffer.alloc(1024 * 1024, 0x61);
      let sent = 0;
      const writeMore = () => {
        while (sent <= UPLOAD_LIMIT_BYTES + 2 * 1024 * 1024) {
          sent += chunk.length;
          if (!req.write(chunk)) {
            req.once('drain', writeMore);
            return;
          }
        }
        req.end();
      };
      writeMore();
      setTimeout(() => reject(new Error('413 upload timed out')), 10_000).unref();
    });
    assert.equal(overStatus, 413);

    // 10. Cross-user isolation: User B cannot reach User A's desktop via WS, files, upload, or node API
    const captchaB = insertDesktopBindCaptcha(db, app.config, { phone: PHONE_B });
    const bindSendB = await api(app.baseUrl, '/api/v1/desktop/bind/sms/send', {
      method: 'POST',
      origin: null,
      body: { phone: PHONE_B, captchaId: captchaB.challengeId, captchaAnswer: captchaB.code },
    });
    assert.equal(bindSendB.status, 200);
    const bindVerifyB = await api(app.baseUrl, '/api/v1/desktop/bind/sms/verify', {
      method: 'POST',
      origin: null,
      body: { phone: PHONE_B, code: '246810', deviceName: 'UserB Linux', platform: 'linux' },
    });
    assert.equal(bindVerifyB.status, 200);
    db.prepare('DELETE FROM sms_codes WHERE phone_e164 = ?').run(PHONE_B);
    await api(app.baseUrl, '/api/v1/auth/sms/send', {
      method: 'POST',
      body: { phone: PHONE_B, purpose: 'login', mode: 'desktop' },
    });
    const loginB = await api(app.baseUrl, '/api/v1/auth/sms/verify', {
      method: 'POST',
      body: { phone: PHONE_B, code: '246810', mode: 'desktop' },
    });
    const cookieB = sessionCookieFrom(loginB.setCookie);

    const crossWs = await openMobileWs(app.baseUrl, `/ws?node=${encodeURIComponent(node1.nodeId)}`, cookieB);
    assert.equal((await crossWs.closed).code, 4013);

    const crossFile = await rawHttpRequest(
      app.baseUrl,
      'GET',
      `/files/${encodeURIComponent(fileToken)}`,
      { Cookie: cookieB },
    );
    assert.equal(crossFile.status, 404);

    const crossUpload = await rawHttpRequest(
      app.baseUrl,
      'POST',
      `/upload?node=${encodeURIComponent(node1.nodeId)}&name=x.txt`,
      { Cookie: cookieB, Origin: app.baseUrl, 'Content-Type': 'text/plain' },
      Buffer.from('no'),
    );
    assert.equal(crossUpload.status, 404);

    const crossPatch = await api(app.baseUrl, `/api/v1/nodes/${node1.nodeId}`, {
      method: 'PATCH',
      cookie: cookieB,
      body: { deviceName: 'Hijacked' },
    });
    assert.equal(crossPatch.status, 404);

    // 11. Atomic tunnel replacement (old tunnel receives 4000 replaced; node stays online)
    const ticket2Res = await api(app.baseUrl, '/api/v1/desktop/tunnel-ticket', {
      method: 'POST',
      origin: null,
      headers: { Authorization: `Bearer ${node1.deviceToken}` },
      body: {},
    });
    assert.equal(ticket2Res.status, 200);
    const { ticket: ticket2 } = ticket2Res.json as { ticket: string };

    const oldTunnelClosed = new Promise<number>((resolve) => {
      tunnelWs.once('close', (code) => resolve(code));
    });
    const tunnelWs2 = new WebSocket(`${relayUrl}?ticket=${encodeURIComponent(ticket2)}`);
    const tunnelHandle2 = attachGatewayCoreToTunnelSocket(core, tunnelWs2, {
      nodeId: node1.nodeId,
      appVersion: '1.1.5',
      contractVersion: '1.2.0',
      platform: 'darwin',
      capabilities: { revealMnemonic: false, cloudBilling: false, mobilePages: true, pushNotify: false },
    });
    await tunnelHandle2.ready;
    assert.equal(await oldTunnelClosed, 4000);
    // m1 was attached to the replaced tunnel and closed cleanly with 4014.
    assert.equal((await m1.closed).code, 4014);
    assert.equal(app.app.desktopRelay?.isOnline(node1.nodeId), true);

    // 12. Desktop disconnects mid-session -> active mobile socket gets 4014
    const mLive = await openMobileWs(app.baseUrl, `/ws?node=${encodeURIComponent(node1.nodeId)}`, cookieA);
    await waitFor(() => (mLive.frames.length >= 1 ? true : null), 3000);
    tunnelHandle2.shutdown('user quit desktop');
    assert.equal((await mLive.closed).code, 4014);
    await waitFor(() => (!app.app.desktopRelay?.isOnline(node1.nodeId) ? true : null), 3000);

    // 13. Rename & revoke via /api/v1/nodes/:nodeId + desktop unbind
    const renameRes = await api(app.baseUrl, `/api/v1/nodes/${node1.nodeId}`, {
      method: 'PATCH',
      cookie: cookieA,
      body: { deviceName: 'Studio Mac Mini' },
    });
    assert.equal(renameRes.status, 200);
    assert.equal((renameRes.json as { node: NodeSummary }).node.name, 'Studio Mac Mini');

    const revokeRes = await api(app.baseUrl, `/api/v1/nodes/${node1.nodeId}`, {
      method: 'DELETE',
      cookie: cookieA,
    });
    assert.equal(revokeRes.status, 204);

    // Revoked desktop token cannot mint tunnel tickets (403 NODE_REVOKED)
    const revokedTicket = await api(app.baseUrl, '/api/v1/desktop/tunnel-ticket', {
      method: 'POST',
      origin: null,
      headers: { Authorization: `Bearer ${node1.deviceToken}` },
      body: {},
    });
    assert.equal(revokedTicket.status, 403);
    assert.equal((revokedTicket.json as { error: { code: string } }).error.code, 'NODE_REVOKED');

    // Desktop-initiated unbind for node2 returns 204
    const unbindRes = await api(app.baseUrl, '/api/v1/desktop/unbind', {
      method: 'POST',
      origin: null,
      headers: { Authorization: `Bearer ${node2.deviceToken}` },
      body: {},
    });
    assert.equal(unbindRes.status, 204);

    // 14. Desktop-to-Cloud upgrade: PHONE_A activates cloud tenant on existing user row with invite
    insertInvite(db, { code: 'UPGRADE-CLOUD', maxUses: 5, now: Date.now() });
    db.prepare('DELETE FROM sms_codes WHERE phone_e164 = ?').run(PHONE_A);
    const cloudSend = await api(app.baseUrl, '/api/v1/auth/sms/send', {
      method: 'POST',
      body: { phone: PHONE_A, purpose: 'login', mode: 'cloud', inviteCode: 'UPGRADE-CLOUD' },
    });
    assert.equal(cloudSend.status, 200);
    const cloudVerify = await api(app.baseUrl, '/api/v1/auth/sms/verify', {
      method: 'POST',
      body: { phone: PHONE_A, code: '246810', mode: 'cloud', inviteCode: 'UPGRADE-CLOUD' },
    });
    assert.equal(cloudVerify.status, 200);
    const cloudBody = cloudVerify.json as { user: { id: string }; tenant: { status: string }; nodes: NodeSummary[] };
    assert.equal(cloudBody.user.id, node1.user.id);
    assert.equal(cloudBody.tenant.status, 'provisioning');
    assert.equal(cloudBody.nodes.some((n) => n.kind === 'cloud'), true);

    core.close();
  });

  test('P0 regressions: tunnel http_res_head validation, security headers passthrough, and hybrid hibernated-tenant /app/assets/*', async () => {
    // 1. Protocol rejects invalid status codes and CRLF/NUL headers.
    assert.equal(
      parseTunnelTextFrame(JSON.stringify({ v: 1, op: 'http_res_head', reqId: 'r1', status: 999, headers: {}, hasBody: false })),
      null,
    );
    assert.equal(
      parseTunnelTextFrame(JSON.stringify({ v: 1, op: 'http_res_head', reqId: 'r1', status: 200, headers: { 'content-type': 'text/plain\r\nX-Bad: 1' }, hasBody: false })),
      null,
    );
    assert.ok(
      parseTunnelTextFrame(
        JSON.stringify({
          v: 1,
          op: 'http_res_head',
          reqId: 'r1',
          status: 200,
          headers: { 'x-content-type-options': 'nosniff', 'content-security-policy': 'sandbox' },
          hasBody: false,
        }),
      ),
    );

    // 2. Bind a fresh desktop node on a new phone that ALSO has a hibernated cloud tenant.
    const phoneHybrid = '+8613900008101'; // PHONE_A already has a cloud tenant from test 1 (provisioning/not ready)
    db.prepare('DELETE FROM sms_codes WHERE phone_e164 = ?').run(phoneHybrid);
    const captchaHybrid = insertDesktopBindCaptcha(db, app.config, { phone: phoneHybrid });
    const bindSend = await api(app.baseUrl, '/api/v1/desktop/bind/sms/send', {
      method: 'POST',
      origin: null,
      body: {
        phone: phoneHybrid,
        captchaId: captchaHybrid.challengeId,
        captchaAnswer: captchaHybrid.code,
      },
    });
    assert.equal(bindSend.status, 200);
    const bindVerify = await api(app.baseUrl, '/api/v1/desktop/bind/sms/verify', {
      method: 'POST',
      origin: null,
      body: { phone: phoneHybrid, code: '246810', deviceName: 'Hybrid Mac', platform: 'darwin' },
    });
    assert.equal(bindVerify.status, 200);
    const hybridNode = bindVerify.json as { nodeId: string; deviceToken: string; user: { id: string } };

    // Put the cloud tenant in 'hibernated' state (not ready).
    db.prepare("UPDATE tenants SET status = 'hibernated' WHERE user_id = ?").run(hybridNode.user.id);

    db.prepare('DELETE FROM sms_codes WHERE phone_e164 = ?').run(phoneHybrid);
    await api(app.baseUrl, '/api/v1/auth/sms/send', {
      method: 'POST',
      body: { phone: phoneHybrid, purpose: 'login', mode: 'desktop' },
    });
    const loginRes = await api(app.baseUrl, '/api/v1/auth/sms/verify', {
      method: 'POST',
      body: { phone: phoneHybrid, code: '246810', mode: 'desktop' },
    });
    assert.equal(loginRes.status, 200);
    const cookie = sessionCookieFrom(loginRes.setCookie);

    // 3. Hybrid user fetches /app/assets/main.js WITHOUT ?node=d_... while cloud tenant is hibernated -> 200 (not 302 /login)!
    const assetRes = await rawHttpRequest(app.baseUrl, 'GET', '/app/assets/main.js', { Cookie: cookie });
    assert.equal(assetRes.status, 200);
    assert.match(assetRes.body.toString('utf8'), /static-app/);

    // 4. Connect a real Desktop GatewayCore and verify X-Content-Type-Options & Content-Security-Policy pass through /files/*
    const ticketRes = await api(app.baseUrl, '/api/v1/desktop/tunnel-ticket', {
      method: 'POST',
      origin: null,
      headers: { Authorization: `Bearer ${hybridNode.deviceToken}` },
      body: {},
    });
    assert.equal(ticketRes.status, 200);
    const { ticket, relayUrl } = ticketRes.json as { ticket: string; relayUrl: string };

    const svgFile = path.join(desktopWorkspace, 'vector.svg');
    fs.writeFileSync(svgFile, '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', 'utf8');
    const deskSecret = 'hybrid-desktop-secret';
    const core = new GatewayCore({
      secret: deskSecret,
      tenantId: hybridNode.nodeId,
      paths: { dataRoot: desktopWorkspace, workspaceRoot: desktopWorkspace, uploadsRoot: desktopUploads },
      dispatch: async () => null,
      addBroadcastListener: () => () => {},
      getHealth: () => ({ phase: 'ready', version: '1.1.4', commit: 'test', contractVersion: '1', onboarding: null }),
    });
    const ws = new WebSocket(`${relayUrl}?ticket=${encodeURIComponent(ticket)}`);
    const handle = attachGatewayCoreToTunnelSocket(core, ws, {
      nodeId: hybridNode.nodeId,
      appVersion: '1.1.4',
      contractVersion: '1.0.0',
      platform: 'darwin',
      capabilities: { revealMnemonic: false, cloudBilling: false, mobilePages: true, pushNotify: false },
    });
    await handle.ready;

    const svgToken = signFileToken(deskSecret, hybridNode.nodeId, fs.realpathSync(svgFile), 'inline', Date.now() + 60_000);
    const svgRes = await rawHttpRequest(app.baseUrl, 'GET', `/files/${encodeURIComponent(svgToken)}`, { Cookie: cookie });
    assert.equal(svgRes.status, 200);
    assert.equal(svgRes.headers['x-content-type-options'], 'nosniff');
    assert.equal(svgRes.headers['content-security-policy'], 'sandbox');

    handle.shutdown('done');
    core.close();

    // 5. Rogue desktop sending invalid http_res_head status=999 must NOT crash the control-plane process.
    const ticketRogueRes = await api(app.baseUrl, '/api/v1/desktop/tunnel-ticket', {
      method: 'POST',
      origin: null,
      headers: { Authorization: `Bearer ${hybridNode.deviceToken}` },
      body: {},
    });
    const rogueTicket = (ticketRogueRes.json as { ticket: string }).ticket;
    const rogueWs = new WebSocket(`${relayUrl}?ticket=${encodeURIComponent(rogueTicket)}`);
    await new Promise<void>((resolve, reject) => {
      rogueWs.once('open', () => {
        rogueWs.send(
          JSON.stringify({
            v: 1,
            op: 'hello',
            nodeId: hybridNode.nodeId,
            appVersion: '1.1.4',
            contractVersion: '1.0.0',
            platform: 'darwin',
            capabilities: { revealMnemonic: false, cloudBilling: false, mobilePages: true, pushNotify: false },
          }),
        );
      });
      rogueWs.on('message', (data) => {
        const frame = JSON.parse(data.toString('utf8')) as { op?: string; reqId?: string };
        if (frame.op === 'hello_ack') resolve();
        if (frame.op === 'http_req' && frame.reqId) {
          // Send malformed status=999 (rejected by protocol parser) then valid 502.
          rogueWs.send(JSON.stringify({ v: 1, op: 'http_res_head', reqId: frame.reqId, status: 999, headers: {}, hasBody: false }));
          rogueWs.send(JSON.stringify({ v: 1, op: 'http_res_head', reqId: frame.reqId, status: 502, headers: { 'content-type': 'text/plain' }, hasBody: false }));
        }
      });
      rogueWs.once('error', reject);
    });

    const rogueFileRes = await rawHttpRequest(app.baseUrl, 'GET', `/files/${encodeURIComponent(svgToken)}`, { Cookie: cookie });
    assert.equal(rogueFileRes.status, 502);
    // Control plane process is still healthy and responding.
    const healthRes = await fetch(`${app.baseUrl}/health`);
    assert.equal(healthRes.status, 200);
    rogueWs.close();
  });
});
