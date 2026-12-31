import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { WebSocketServer } = require('ws');

const {
  DesktopRemoteStore,
  RemoteCredentialDecryptError,
  normalizeControlPlaneOrigin,
  DESKTOP_REMOTE_CREDENTIALS_KEY,
} = require('../dist-electron/main/remote/desktopRemoteStore.js');

const {
  validateAllowedDirectoryCandidate,
  computeDesktopGatewayPaths,
} = require('../dist-electron/main/remote/desktopPathPolicy.js');

const {
  DesktopRemoteService,
  normalizeDesktopBindPhone,
  parseSendBindSmsIpcPayload,
} = require('../dist-electron/main/remote/desktopRemoteService.js');
const {
  parseTunnelTextFrame,
  encodeTunnelTextFrame,
} = require('../dist-electron/main/gateway/tunnelProtocol.js');
const { createGatewayFileSignHandler } = require('../dist-electron/main/gateway/fileSignChannel.js');

function tolerantRm(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // Tolerant cleanup for Windows CI file-handle semantics.
  }
}

function makeMemoryKv() {
  const map = new Map();
  return {
    map,
    get(key) {
      return map.get(key);
    },
    set(key, value) {
      map.set(key, value);
    },
  };
}

function makeMockSafeStorage(available = true) {
  return {
    available,
    isEncryptionAvailable() {
      return this.available;
    },
    encryptString(plain) {
      // Reversible XOR/prefix test cipher (distinct from plaintext).
      const buf = Buffer.from(`sealed::${plain}`, 'utf8');
      for (let i = 0; i < buf.length; i += 1) buf[i] ^= 0x5a;
      return buf;
    },
    decryptString(enc) {
      const buf = Buffer.from(enc);
      for (let i = 0; i < buf.length; i += 1) buf[i] ^= 0x5a;
      const text = buf.toString('utf8');
      if (!text.startsWith('sealed::')) {
        throw new Error('corrupted ciphertext');
      }
      return text.slice('sealed::'.length);
    },
  };
}

function makeMockPowerSaveBlocker() {
  let nextId = 1;
  const active = new Set();
  return {
    active,
    startCalls: 0,
    stopCalls: 0,
    start() {
      this.startCalls += 1;
      const id = nextId++;
      active.add(id);
      return id;
    },
    stop(id) {
      this.stopCalls += 1;
      active.delete(id);
    },
    isStarted(id) {
      return active.has(id);
    },
  };
}

async function waitFor(predicate, timeoutMs = 4000, intervalMs = 15) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error('waitFor timed out');
}

// ---------------------------------------------------------------------------
// 1. DesktopRemoteStore (no OS Keychain prompts + legacy enc:v1: migration)
// ---------------------------------------------------------------------------

test('DesktopRemoteStore stores credentials without invoking safeStorage and auto-migrates legacy enc:v1: rows', () => {
  const kv = makeMemoryKv();
  let availCalls = 0;
  let encryptCalls = 0;
  let decryptCalls = 0;
  const baseSs = makeMockSafeStorage(true);
  const ss = {
    get available() {
      return baseSs.available;
    },
    set available(v) {
      baseSs.available = v;
    },
    isEncryptionAvailable() {
      availCalls += 1;
      return baseSs.isEncryptionAvailable();
    },
    encryptString(plain) {
      encryptCalls += 1;
      return baseSs.encryptString(plain);
    },
    decryptString(enc) {
      decryptCalls += 1;
      return baseSs.decryptString(enc);
    },
  };

  const store = new DesktopRemoteStore(kv, ss);
  assert.equal(store.isEncryptionAvailable(), true);

  // New writes never touch safeStorage
  store.saveCredentials({
    deviceToken: 'dt_super_secret_token',
    gatewaySecret: 'gw_super_secret_key',
  });
  const storedRaw = kv.get(DESKTOP_REMOTE_CREDENTIALS_KEY);
  assert.equal(storedRaw.deviceToken, 'dt_super_secret_token');
  assert.equal(storedRaw.gatewaySecret, 'gw_super_secret_key');
  assert.deepEqual(store.loadCredentials(), {
    deviceToken: 'dt_super_secret_token',
    gatewaySecret: 'gw_super_secret_key',
  });
  assert.equal(availCalls, 0);
  assert.equal(encryptCalls, 0);
  assert.equal(decryptCalls, 0);

  // Also works when no safeStorage backend exists at all (e.g. headless/Linux)
  const noSsStore = new DesktopRemoteStore(makeMemoryKv(), null);
  assert.equal(noSsStore.isEncryptionAvailable(), true);
  noSsStore.saveCredentials({ deviceToken: 'dt_headless', gatewaySecret: 'gw_headless' });
  assert.deepEqual(noSsStore.loadCredentials(), {
    deviceToken: 'dt_headless',
    gatewaySecret: 'gw_headless',
  });

  // Legacy enc:v1: credentials from earlier builds
  const legacyToken = `enc:v1:${baseSs.encryptString('dt_legacy_token').toString('base64')}`;
  const legacySecret = `enc:v1:${baseSs.encryptString('gw_legacy_secret').toString('base64')}`;
  kv.set(DESKTOP_REMOTE_CREDENTIALS_KEY, {
    deviceToken: legacyToken,
    gatewaySecret: legacySecret,
    updatedAt: 1,
  });

  // Fails clearly when safeStorage is unavailable for legacy ciphertext
  ss.available = false;
  assert.throws(
    () => store.loadCredentials(),
    (err) => err instanceof RemoteCredentialDecryptError && err.code === 'CREDENTIAL_DECRYPT_FAILED',
  );

  // When safeStorage is available, decrypts AND auto-migrates in place to plaintext
  ss.available = true;
  availCalls = 0;
  decryptCalls = 0;
  assert.deepEqual(store.loadCredentials(), {
    deviceToken: 'dt_legacy_token',
    gatewaySecret: 'gw_legacy_secret',
  });
  assert.equal(decryptCalls, 2);

  // Stored kv entry is now plaintext, so subsequent loads never touch safeStorage
  const migratedRaw = kv.get(DESKTOP_REMOTE_CREDENTIALS_KEY);
  assert.equal(migratedRaw.deviceToken, 'dt_legacy_token');
  assert.equal(migratedRaw.gatewaySecret, 'gw_legacy_secret');
  availCalls = 0;
  decryptCalls = 0;
  assert.deepEqual(store.loadCredentials(), {
    deviceToken: 'dt_legacy_token',
    gatewaySecret: 'gw_legacy_secret',
  });
  assert.equal(availCalls, 0);
  assert.equal(decryptCalls, 0);
});

test('normalizeControlPlaneOrigin accepts https and localhost http, rejects remote http', () => {
  assert.equal(normalizeControlPlaneOrigin('https://app.idbots.world/'), 'https://app.idbots.world');
  assert.equal(normalizeControlPlaneOrigin('http://127.0.0.1:8780/foo'), 'http://127.0.0.1:8780');
  assert.equal(normalizeControlPlaneOrigin('http://localhost:8780'), 'http://localhost:8780');
  assert.throws(() => normalizeControlPlaneOrigin('http://evil.example.com'));
  assert.throws(() => normalizeControlPlaneOrigin('not-a-url'));
});

// ---------------------------------------------------------------------------
// 2. desktopPathPolicy (dynamic roots + sensitive dir & symlink defense)
// ---------------------------------------------------------------------------

test('desktopPathPolicy allows valid project dirs and blocks sensitive paths, symlinks, home, and root', (t) => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'desk-path-policy-')));
  t.after(() => tolerantRm(base));

  const fakeHome = path.join(base, 'home');
  const userData = path.join(base, 'userData');
  const defaultWs = path.join(fakeHome, 'idbots-project');
  const sessionDir = path.join(fakeHome, 'work', 'repo-a');
  const extraDir = path.join(fakeHome, 'work', 'repo-b');
  const sshDir = path.join(fakeHome, '.ssh');
  const awsDir = path.join(fakeHome, '.aws');
  const symlinkToSsh = path.join(fakeHome, 'work', 'innocent-link');
  const plainFile = path.join(extraDir, 'readme.txt');

  fs.mkdirSync(userData, { recursive: true });
  fs.mkdirSync(defaultWs, { recursive: true });
  fs.mkdirSync(sessionDir, { recursive: true });
  fs.mkdirSync(extraDir, { recursive: true });
  fs.mkdirSync(sshDir, { recursive: true });
  fs.mkdirSync(awsDir, { recursive: true });
  fs.writeFileSync(plainFile, 'hello');
  let symlinkCreated = false;
  try {
    fs.symlinkSync(sshDir, symlinkToSsh, process.platform === 'win32' ? 'junction' : 'dir');
    symlinkCreated = true;
  } catch (err) {
    if (err?.code !== 'EPERM' && err?.code !== 'EACCES') throw err;
  }

  const opts = { homeDir: fakeHome, userDataPath: userData };

  // Valid folders pass.
  assert.equal(validateAllowedDirectoryCandidate(extraDir, opts).ok, true);

  // Sensitive folders, symlinks to sensitive folders, home root, filesystem root, files, missing paths all fail.
  assert.equal(validateAllowedDirectoryCandidate(sshDir, opts).code, 'SENSITIVE_PATH');
  assert.equal(validateAllowedDirectoryCandidate(awsDir, opts).code, 'SENSITIVE_PATH');
  if (symlinkCreated) {
    assert.equal(validateAllowedDirectoryCandidate(symlinkToSsh, opts).code, 'SENSITIVE_PATH');
  }
  assert.equal(validateAllowedDirectoryCandidate(fakeHome, opts).code, 'TOO_BROAD');
  assert.equal(validateAllowedDirectoryCandidate(path.parse(base).root, opts).code, 'TOO_BROAD');
  assert.equal(validateAllowedDirectoryCandidate(plainFile, opts).code, 'NOT_DIRECTORY');
  assert.equal(validateAllowedDirectoryCandidate(path.join(base, 'missing'), opts).code, 'NOT_FOUND');

  // Dynamic GatewayPaths aggregates default + session + user dirs and drops sensitive/duplicate entries.
  const paths = computeDesktopGatewayPaths({
    userDataPath: userData,
    defaultWorkspaceDir: defaultWs,
    sessionCwds: symlinkCreated ? [sessionDir, sshDir, symlinkToSsh, defaultWs] : [sessionDir, sshDir, defaultWs],
    userAllowedDirs: [extraDir, awsDir, extraDir],
    homeDir: fakeHome,
  });

  assert.equal(paths.workspaceRoot, fs.realpathSync(defaultWs));
  assert.deepEqual(paths.workspaceRoots, [
    fs.realpathSync(defaultWs),
    fs.realpathSync(sessionDir),
    fs.realpathSync(extraDir),
  ]);
  assert.equal(paths.dataRoot, fs.realpathSync(userData));
  assert.deepEqual(paths.dataRoots, paths.workspaceRoots);
});

// ---------------------------------------------------------------------------
// 3. End-to-end DesktopRemoteService + DesktopTunnelClient + Mock Relay
// ---------------------------------------------------------------------------

test('DesktopRemoteService full lifecycle: bind, C5 tunnel, dynamic roots, sleep blocker, resume reconnect, revoke halt, unbind', async (t) => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'desk-remote-e2e-')));
  let remoteGwContextProvider = null;
  t.after(() => {
    remoteGwContextProvider = null;
    tolerantRm(base);
  });

  const fakeHome = path.join(base, 'home');
  const userData = path.join(base, 'userData');
  const defaultWs = path.join(fakeHome, 'workspace');
  const extraDir = path.join(fakeHome, 'extra-repo');
  const blockedDir = path.join(fakeHome, 'not-allowed');
  fs.mkdirSync(userData, { recursive: true });
  fs.mkdirSync(defaultWs, { recursive: true });
  fs.mkdirSync(extraDir, { recursive: true });
  fs.mkdirSync(blockedDir, { recursive: true });
  const sampleFile = path.join(defaultWs, 'hello.txt');
  fs.writeFileSync(sampleFile, 'desktop-file-body');

  // Mock Control Plane HTTP + C5 Relay WebSocket server
  const NODE_ID = 'd_testdesktop000000001';
  const DEVICE_TOKEN = 'dt_live_test_token_12345';
  const GATEWAY_SECRET = 'gw_live_test_secret_67890';
  let revoked = false;
  let ticketCalls = 0;
  let lastBindSmsBody = null;
  let lastSyncedDeviceName = null;
  let unbindCalled = false;
  let activeTunnelWs = null;
  const receivedTunnelFrames = [];
  let relayServer = null;
  let wss = null;

  const readJsonBody = (req) =>
    new Promise((resolve) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
        } catch {
          resolve({});
        }
      });
    });

  relayServer = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'POST' && url.pathname === '/api/v1/desktop/bind/sms/captcha') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          challengeId: 'cap_lifecycle',
          imageDataUrl: 'data:image/png;base64,iVBORw0KGgo=',
          expiresInSec: 300,
        }),
      );
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/v1/desktop/bind/sms/send') {
      lastBindSmsBody = await readJsonBody(req);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ resendAfterSec: 45 }));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/v1/desktop/bind/sms/verify') {
      const body = await readJsonBody(req);
      lastSyncedDeviceName = body.deviceName || null;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          nodeId: NODE_ID,
          deviceToken: DEVICE_TOKEN,
          gatewaySecret: GATEWAY_SECRET,
          user: { id: 'u_test', phoneMasked: '+86138****8000' },
        }),
      );
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/v1/desktop/tunnel-ticket') {
      ticketCalls += 1;
      const auth = req.headers.authorization || '';
      if (revoked || auth !== `Bearer ${DEVICE_TOKEN}`) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'NODE_REVOKED', message: 'Device binding was revoked' } }));
        return;
      }
      const body = await readJsonBody(req);
      if (body.deviceName) lastSyncedDeviceName = body.deviceName;
      const addr = relayServer.address();
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          relayUrl: `ws://127.0.0.1:${addr.port}/api/v1/desktop/tunnel`,
          ticket: `tkt_${ticketCalls}`,
          expiresAt: Date.now() + 60_000,
        }),
      );
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/v1/desktop/unbind') {
      unbindCalled = true;
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });

  wss = new WebSocketServer({ noServer: true });
  relayServer.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/api/v1/desktop/tunnel') {
      wss.handleUpgrade(req, socket, head, (ws) => {
        activeTunnelWs = ws;
        ws.on('message', (data, isBinary) => {
          if (isBinary) return;
          const frame = parseTunnelTextFrame(data.toString('utf8'));
          if (!frame) return;
          receivedTunnelFrames.push(frame);
          if (frame.op === 'hello') {
            ws.send(encodeTunnelTextFrame({ v: 1, op: 'hello_ack', serverTime: Date.now() }));
          }
        });
      });
      return;
    }
    socket.destroy();
  });

  await new Promise((resolve) => relayServer.listen(0, '127.0.0.1', resolve));
  const port = relayServer.address().port;
  const origin = `http://127.0.0.1:${port}`;
  t.after(async () => {
    for (const c of wss.clients) {
      try { c.terminate(); } catch {}
    }
    await new Promise((resolve) => relayServer.close(resolve));
  });

  const kv = makeMemoryKv();
  const safeStorage = makeMockSafeStorage(true);
  const sleepBlocker = makeMockPowerSaveBlocker();
  const powerMonitor = new EventEmitter();

  const handlers = new Map([
    ['cowork:session:start', async (_clientId, args) => ({ started: true, cwd: args[0]?.cwd })],
    ['gateway:file:sign', async (_clientId, args) => {
      const fn = createGatewayFileSignHandler(() => (remoteGwContextProvider ? remoteGwContextProvider() : null));
      return fn({}, args[0]);
    }],
  ]);

  const service = new DesktopRemoteService({
    kv,
    userDataPath: userData,
    appVersion: '1.2.3-test',
    getDefaultWorkspaceDir: () => defaultWs,
    getSessionCwds: () => [],
    invokeHandler: async (channel, clientId, args) => {
      const h = handlers.get(channel);
      if (!h) throw new Error(`missing handler ${channel}`);
      return h(clientId, args);
    },
    hasHandler: (channel) => handlers.has(channel),
    addBroadcastListener: () => () => {},
    storeGet: (key) => kv.get(key),
    registerGatewayContextProvider: (provider) => {
      remoteGwContextProvider = provider;
    },
    safeStorage,
    powerSaveBlocker: sleepBlocker,
    powerMonitor,
    homeDir: fakeHome,
    backoffScheduleMs: [500, 1000],
    jitterFraction: 0,
  });
  t.after(() => service.dispose('test_end'));

  service.start();
  assert.equal(service.getStatus().state, 'unbound');

  // Configure local test control plane origin & send SMS.
  const setOriginRes = service.setControlPlaneOrigin(origin);
  assert.equal(setOriginRes.success, true);

  const captchaRes = await service.requestBindSmsCaptcha('+8613800138000');
  assert.equal(captchaRes.success, true);
  assert.equal(captchaRes.challenge?.challengeId, 'cap_lifecycle');
  assert.match(captchaRes.challenge?.imageDataUrl ?? '', /^data:image\/png;base64,/);
  const smsRes = await service.sendBindSms('+8613800138000', {
    challengeId: 'cap_lifecycle',
    captchaAnswer: 'K7M2',
  });
  assert.equal(smsRes.success, true);
  assert.equal(smsRes.resendAfterSec, 45);
  assert.deepEqual(lastBindSmsBody, {
    phone: '+8613800138000',
    captchaId: 'cap_lifecycle',
    captchaAnswer: 'K7M2',
  });

  // Verify bind -> encrypted storage + auto-connect C5 outbound tunnel.
  const bindRes = await service.verifyBindSms({
    phone: '+8613800138000',
    code: '123456',
    deviceName: 'Office Mac Studio',
  });
  assert.equal(bindRes.success, true);
  assert.equal(lastSyncedDeviceName, 'Office Mac Studio');

  await waitFor(() => service.getStatus().state === 'online');
  const onlineStatus = service.getStatus();
  assert.equal(onlineStatus.nodeId, NODE_ID);
  assert.equal(onlineStatus.phoneMasked, '+86138****8000');
  assert.equal(onlineStatus.connectedMobileClients, 0);
  assert.equal(sleepBlocker.active.size, 0, 'sleep blocker stays off with 0 connected mobile clients');

  // Verify hello frame advertised revealMnemonic: false.
  const helloFrame = receivedTunnelFrames.find((f) => f.op === 'hello');
  assert.ok(helloFrame);
  assert.equal(helloFrame.capabilities.revealMnemonic, false);

  // Helper to send a C2 invoke over stream s1 and wait for matching result frame.
  const waitFrame = (pred) => waitFor(() => receivedTunnelFrames.find(pred));

  // Open a mobile WS stream over C5 tunnel -> expect welcome + powerSaveBlocker started.
  activeTunnelWs.send(encodeTunnelTextFrame({ v: 1, op: 'ws_open', streamId: 's1', clientId: 'mob_1' }));
  const welcomeTunnelFrame = await waitFrame((f) => {
    if (f.op !== 'ws_frame' || f.streamId !== 's1') return false;
    const msg = JSON.parse(f.payload);
    return msg.type === 'welcome';
  });
  const welcome = JSON.parse(welcomeTunnelFrame.payload);
  assert.equal(welcome.nodeType, 'desktop');
  assert.equal(welcome.capabilities.revealMnemonic, false);

  await waitFor(() => service.getStatus().connectedMobileClients === 1);
  assert.equal(sleepBlocker.active.size, 1, 'sleep blocker activates while mobile client is connected');

  // Helper to run C2 invoke.
  let reqSeq = 0;
  const invokeViaTunnel = async (channel, args) => {
    const id = `req_${++reqSeq}`;
    activeTunnelWs.send(
      encodeTunnelTextFrame({
        v: 1,
        op: 'ws_frame',
        streamId: 's1',
        payload: JSON.stringify({ v: 1, type: 'invoke', id, channel, args }),
      }),
    );
    const frame = await waitFrame((f) => {
      if (f.op !== 'ws_frame' || f.streamId !== 's1') return false;
      const msg = JSON.parse(f.payload);
      return msg.type === 'result' && msg.id === id;
    });
    return JSON.parse(frame.payload);
  };

  // Remote access management channel MUST be denied to remote mobile clients (tier N).
  const deniedAdmin = await invokeViaTunnel('remoteAccess:getStatus', []);
  assert.equal(deniedAdmin.ok, false);
  assert.equal(deniedAdmin.error.code, 'CHANNEL_NOT_ALLOWED');

  // Extra dir is initially blocked by R-cwd confinement.
  const beforeAllow = await invokeViaTunnel('cowork:session:start', [{ cwd: extraDir }]);
  assert.equal(beforeAllow.ok, false);
  assert.equal(beforeAllow.error.code, 'ARG_RESTRICTED');

  // Dynamically add extraDir (no tunnel restart needed!) -> immediately accepted.
  const addDirRes = service.addAllowedDir(extraDir);
  assert.equal(addDirRes.success, true);
  const afterAllow = await invokeViaTunnel('cowork:session:start', [{ cwd: extraDir }]);
  assert.equal(afterAllow.ok, true);
  assert.equal(afterAllow.value.cwd, extraDir);

  // Blocked dir remains rejected.
  const stillBlocked = await invokeViaTunnel('cowork:session:start', [{ cwd: blockedDir }]);
  assert.equal(stillBlocked.ok, false);
  assert.equal(stillBlocked.error.code, 'ARG_RESTRICTED');

  // gateway:file:sign works through registered RemoteGatewayContextProvider!
  const signRes = await invokeViaTunnel('gateway:file:sign', [{ path: sampleFile, disposition: 'inline' }]);
  assert.equal(signRes.ok, true);
  assert.match(signRes.value.url, /^\/gateway\/v1\/files\//);

  // Remote mnemonic reveal HTTP request over C5 MUST return 403 MNEMONIC_REMOTE_DISABLED.
  activeTunnelWs.send(
    encodeTunnelTextFrame({
      v: 1,
      op: 'http_req',
      reqId: 'h_mnem',
      method: 'POST',
      path: '/gateway/v1/sensitive/reveal-mnemonic',
      headers: { 'content-type': 'application/json' },
      hasBody: false,
    }),
  );
  const mnemRes = await waitFrame((f) => f.op === 'http_res_head' && f.reqId === 'h_mnem');
  assert.equal(mnemRes.status, 403);

  // Close mobile WS stream -> sleep blocker immediately stops.
  activeTunnelWs.send(encodeTunnelTextFrame({ v: 1, op: 'ws_close', streamId: 's1', code: 1000 }));
  await waitFor(() => service.getStatus().connectedMobileClients === 0);
  assert.equal(sleepBlocker.active.size, 0);

  // Rename device syncs to control plane.
  const renameRes = await service.renameDevice('Home Mac Mini');
  assert.equal(renameRes.success, true);
  assert.equal(lastSyncedDeviceName, 'Home Mac Mini');

  // Simulate abrupt network drop -> enters reconnecting -> OS powerMonitor resume triggers immediate reconnect!
  const prevTicketCalls = ticketCalls;
  activeTunnelWs.terminate();
  await waitFor(() => service.getStatus().state === 'reconnecting');
  powerMonitor.emit('resume');
  await waitFor(() => service.getStatus().state === 'online' && ticketCalls > prevTicketCalls);

  // Simulate control-plane revocation (401) -> stops reconnect loop and enters auth_revoked.
  revoked = true;
  const callsBeforeRevoke = ticketCalls;
  activeTunnelWs.terminate();
  await waitFor(() => service.getStatus().state === 'auth_revoked');
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(ticketCalls, callsBeforeRevoke + 1, 'must stop retrying after 401 revocation');

  // Unbind clears credentials, calls remote unbind endpoint, and resets state to unbound.
  const unbindRes = await service.unbind();
  assert.equal(unbindRes.success, true);
  assert.equal(unbindCalled, true);
  assert.equal(service.getStatus().state, 'unbound');
  assert.equal(service.getStatus().bound, false);
  assert.equal(kv.get(DESKTOP_REMOTE_CREDENTIALS_KEY), null);
});

// ---------------------------------------------------------------------------
// 4. P1 hardening regressions (path policy, upload bypass, R-cwd, media paths, oversized RPC)
// ---------------------------------------------------------------------------

test('desktopPathPolicy blocks userData, home ancestors, and sensitive directory ancestors', (t) => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'desk-path-hardening-')));
  t.after(() => tolerantRm(base));

  const fakeHome = path.join(base, 'users', 'alice');
  const userData = path.join(base, 'appdata', 'IDBots');
  const libraryDir = path.join(fakeHome, 'Library');
  const configDir = path.join(fakeHome, '.config');
  const nestedUserData = path.join(userData, 'nested');
  fs.mkdirSync(libraryDir, { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(nestedUserData, { recursive: true });

  const opts = { homeDir: fakeHome, userDataPath: userData };
  assert.equal(validateAllowedDirectoryCandidate(userData, opts).code, 'SENSITIVE_PATH');
  assert.equal(validateAllowedDirectoryCandidate(nestedUserData, opts).code, 'SENSITIVE_PATH');
  assert.equal(validateAllowedDirectoryCandidate(path.join(base, 'users'), opts).code, 'TOO_BROAD');
  assert.equal(validateAllowedDirectoryCandidate(libraryDir, opts).code, 'SENSITIVE_PATH');
  assert.equal(validateAllowedDirectoryCandidate(configDir, opts).code, 'SENSITIVE_PATH');
  if (process.platform !== 'win32' && fs.existsSync('/etc')) {
    assert.equal(validateAllowedDirectoryCandidate('/etc', opts).code, 'SENSITIVE_PATH');
  }
});

test('gateway P1 guards: trailing-dot upload block, lastWorkspaceSelection cwd check, Windows media path, oversized RPC error frame', () => {
  const { isBlockedUploadType } = require('../dist-electron/main/gateway/upload.js');
  assert.equal(isBlockedUploadType('evil.sh ', 'text/plain'), true);
  assert.equal(isBlockedUploadType('evil.sh.', 'text/plain'), true);
  assert.equal(isBlockedUploadType('payload.exe . ', 'application/octet-stream'), true);
  assert.equal(isBlockedUploadType('notes.txt', 'text/plain'), false);

  const { parseMobileMediaCardFence } = require('../dist-electron/main/shared/mobileMediaCard.js');
  assert.equal(
    parseMobileMediaCardFence(JSON.stringify({ items: [{ kind: 'image', path: 'C:\\Users\\demo\\pic.png' }] }))?.items[0]?.name,
    'pic.png',
  );
  assert.equal(
    parseMobileMediaCardFence(JSON.stringify({ items: [{ kind: 'image', path: 'C:/Users/demo/pic.png' }] }))?.items[0]?.name,
    'pic.png',
  );
  assert.equal(
    parseMobileMediaCardFence(JSON.stringify({ items: [{ kind: 'image', path: 'C:\\Users\\demo\\..\\secret.png' }] })),
    null,
  );
  assert.equal(
    parseMobileMediaCardFence(JSON.stringify({ items: [{ kind: 'image', path: '/workspace/back\\slash.png' }] })),
    null,
  );

  const { validateInvokeRestrictions } = require('../dist-electron/main/gateway/restrictions.js');
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gw-cwd-hardening-')));
  try {
    const ws = path.join(base, 'ws');
    const outside = path.join(base, 'outside');
    fs.mkdirSync(ws, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    const paths = { workspaceRoot: ws, workspaceRoots: [ws], dataRoot: base, dataRoots: [ws], uploadsRoot: path.join(ws, 'uploads') };
    const entry = { channel: 'cowork:session:start', kind: 'invoke', tier: 'P0', restrictions: ['R-cwd'] };
    assert.equal(validateInvokeRestrictions('cowork:session:start', [{ lastWorkspaceSelection: { cwd: ws } }], entry, paths), null);
    assert.equal(validateInvokeRestrictions('cowork:session:start', [{ lastWorkspaceSelection: { cwd: outside } }], entry, paths)?.code, 'ARG_RESTRICTED');
    assert.equal(validateInvokeRestrictions('cowork:session:start', [{ lastWorkspaceSelection: 'bad' }], entry, paths)?.code, 'ARG_RESTRICTED');
  } finally {
    tolerantRm(base);
  }
});

// ---------------------------------------------------------------------------
// 5. Desktop bind UX & nested-form regressions (CR-DESK-001)
// ---------------------------------------------------------------------------

test('normalizeDesktopBindPhone normalizes mainland China phone formats and sends E.164 to control plane', async () => {
  assert.equal(normalizeDesktopBindPhone('13800138000'), '+8613800138000');
  assert.equal(normalizeDesktopBindPhone('138 0013-8000'), '+8613800138000');
  assert.equal(normalizeDesktopBindPhone('8613800138000'), '+8613800138000');
  assert.equal(normalizeDesktopBindPhone('+86 138-0013-8000'), '+8613800138000');
  assert.equal(normalizeDesktopBindPhone('+1 415-555-0100'), '+14155550100');
  assert.equal(normalizeDesktopBindPhone('   '), '');

  const sentBodies = [];
  const fetchImpl = async (url, init) => {
    const pathname = new URL(String(url)).pathname;
    sentBodies.push({ pathname, body: JSON.parse(String(init?.body ?? '{}')) });
    if (pathname === '/api/v1/desktop/bind/sms/captcha') {
      return new Response(
        JSON.stringify({
          challengeId: 'cap_test',
          imageDataUrl: 'data:image/png;base64,iVBORw0KGgo=',
          expiresInSec: 300,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (pathname === '/api/v1/desktop/bind/sms/send') {
      return new Response(JSON.stringify({ resendAfterSec: 60 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ error: { code: 'INVALID_CODE', message: 'Invalid code' } }), {
      status: 400,
      headers: { 'content-type': 'application/json' },
    });
  };

  const service = new DesktopRemoteService({
    kv: makeMemoryKv(),
    userDataPath: os.tmpdir(),
    appVersion: '1.1.4-test',
    getDefaultWorkspaceDir: () => os.tmpdir(),
    getSessionCwds: () => [],
    invokeHandler: async () => null,
    hasHandler: () => false,
    addBroadcastListener: () => () => {},
    storeGet: () => undefined,
    safeStorage: makeMockSafeStorage(true),
    fetchImpl,
  });

  const captchaRes = await service.requestBindSmsCaptcha('138 0013 8000');
  assert.equal(captchaRes.success, true);
  assert.equal(captchaRes.challenge?.challengeId, 'cap_test');
  const sendRes = await service.sendBindSms('138 0013 8000', {
    challengeId: 'cap_test',
    captchaAnswer: 'K7M2',
  });
  assert.equal(sendRes.success, true);

  const verifyRes = await service.verifyBindSms({ phone: '138-0013-8000', code: '000000' });
  assert.equal(verifyRes.success, false);
  assert.equal(verifyRes.code, 'INVALID_CODE');

  assert.equal(sentBodies.length, 3);
  assert.equal(sentBodies[0].pathname, '/api/v1/desktop/bind/sms/captcha');
  assert.deepEqual(sentBodies[0].body, { phone: '+8613800138000' });
  assert.equal(sentBodies[1].pathname, '/api/v1/desktop/bind/sms/send');
  assert.deepEqual(sentBodies[1].body, {
    phone: '+8613800138000',
    captchaId: 'cap_test',
    captchaAnswer: 'K7M2',
  });
  assert.equal(sentBodies[2].pathname, '/api/v1/desktop/bind/sms/verify');
  assert.equal(sentBodies[2].body.phone, '+8613800138000');
});

test('DesktopRemoteService aborts hung captcha and SMS bind requests on timeout', async () => {
  const fetchImpl = (_url, init) =>
    new Promise((_resolve, reject) => {
      const signal = init?.signal;
      if (signal?.aborted) {
        reject(new Error('aborted'));
        return;
      }
      signal?.addEventListener('abort', () => reject(new Error('The operation was aborted')), { once: true });
    });

  const service = new DesktopRemoteService({
    kv: makeMemoryKv(),
    userDataPath: os.tmpdir(),
    appVersion: '1.1.6-test',
    getDefaultWorkspaceDir: () => os.tmpdir(),
    getSessionCwds: () => [],
    invokeHandler: async () => null,
    hasHandler: () => false,
    addBroadcastListener: () => () => {},
    storeGet: () => undefined,
    safeStorage: makeMockSafeStorage(true),
    fetchImpl,
    requestTimeoutMs: 40,
  });

  const captchaRes = await service.requestBindSmsCaptcha('13800138000');
  assert.equal(captchaRes.success, false);
  assert.equal(captchaRes.code, 'NETWORK_ERROR');

  const sendRes = await service.sendBindSms('13800138000', {
    challengeId: 'cap_timeout',
    captchaAnswer: 'K7M2',
  });
  assert.equal(sendRes.success, false);
  assert.equal(sendRes.code, 'NETWORK_ERROR');
});

test('remoteAccess sendBindSms IPC forwards the human-verification answer from preload to main', () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const preloadSrc = fs.readFileSync(path.join(repoRoot, 'src/main/preload.ts'), 'utf8');
  const mainSrc = fs.readFileSync(path.join(repoRoot, 'src/main/main.ts'), 'utf8');

  assert.ok(
    preloadSrc.includes('challengeId: captcha?.challengeId ?? null'),
    'preload must forward captcha.challengeId to the main process',
  );
  assert.ok(
    preloadSrc.includes('captchaAnswer: captcha?.captchaAnswer ?? null'),
    'preload must forward captcha.captchaAnswer to the main process',
  );
  assert.ok(
    mainSrc.includes('parseSendBindSmsIpcPayload(payload)'),
    'main sendBindSms handler must use the shared IPC payload parser',
  );

  const parsed = parseSendBindSmsIpcPayload({
    phone: '+8613800138000',
    challengeId: 'cap_regression',
    captchaAnswer: 'K7M2',
  });
  assert.equal(parsed.phone, '+8613800138000');
  assert.deepEqual(parsed.humanVerification, {
    challengeId: 'cap_regression',
    captchaAnswer: 'K7M2',
  });
  assert.equal(
    parseSendBindSmsIpcPayload({
      phone: '+8613800138000',
      challengeId: null,
      captchaAnswer: null,
    }).humanVerification,
    undefined,
  );
});

test('RemoteAccessSettings never nests a <form> or submit button inside Settings.tsx outer form', () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const settingsSrc = fs.readFileSync(
    path.join(repoRoot, 'src/renderer/components/Settings.tsx'),
    'utf8',
  );
  const remoteUiSrc = fs.readFileSync(
    path.join(repoRoot, 'src/renderer/components/settings/RemoteAccessSettings.tsx'),
    'utf8',
  );

  // Settings.tsx renders all tabs inside an outer <form onSubmit={handleSubmit}> whose
  // submit closes the Settings modal. Confirm that assumption still holds.
  assert.match(settingsSrc, /<form\s+onSubmit=\{handleSubmit\}/);

  // Strip block and line comments before checking JSX tags in RemoteAccessSettings.tsx.
  const jsxWithoutComments = remoteUiSrc
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');

  assert.equal(
    /<\/?form\b/i.test(jsxWithoutComments),
    false,
    'RemoteAccessSettings must not nest a <form> inside Settings.tsx',
  );
  assert.equal(
    /\btype="submit"/i.test(jsxWithoutComments),
    false,
    'RemoteAccessSettings must not render a type="submit" button that submits Settings.tsx',
  );

  // Every <button> must explicitly declare type="button" (HTML default is submit).
  const buttons = [...jsxWithoutComments.matchAll(/<button\b[\s\S]*?>/g)].map((m) => m[0]);
  assert.ok(buttons.length > 0, 'expected buttons in RemoteAccessSettings');
  for (const tag of buttons) {
    assert.match(tag, /\btype="button"/, `button missing explicit type="button": ${tag}`);
  }

  // Every <input> must intercept Enter to avoid implicitly submitting the outer Settings form.
  const inputs = [...jsxWithoutComments.matchAll(/<input\b[\s\S]*?\/>/g)].map((m) => m[0]);
  assert.ok(inputs.length >= 5, 'expected all remote access inputs to be checked');
  for (const tag of inputs) {
    assert.match(tag, /\bonKeyDown=/, `input missing onKeyDown Enter guard: ${tag}`);
    assert.match(tag, /e\.preventDefault\(\)/, `input onKeyDown missing e.preventDefault(): ${tag}`);
  }
});

test('DesktopTunnelClient wake pong watchdog terminates half-open sockets and reconnects promptly', async (t) => {
  const { DesktopTunnelClient } = require('../dist-electron/main/remote/desktopTunnelClient.js');

  let ticketCalls = 0;
  const serverSockets = [];
  const relayServer = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'POST' && url.pathname === '/api/v1/desktop/tunnel-ticket') {
      ticketCalls += 1;
      const addr = relayServer.address();
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          relayUrl: `ws://127.0.0.1:${addr.port}/api/v1/desktop/tunnel`,
          ticket: `tkt_wake_${ticketCalls}`,
          expiresAt: Date.now() + 60_000,
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const wss = new WebSocketServer({ noServer: true });
  relayServer.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      serverSockets.push(ws);
      ws.on('message', (data, isBinary) => {
        if (isBinary) return;
        const frame = parseTunnelTextFrame(data.toString('utf8'));
        if (frame?.op === 'hello') {
          ws.send(encodeTunnelTextFrame({ v: 1, op: 'hello_ack', serverTime: Date.now() }));
        }
      });
    });
  });

  await new Promise((resolve) => relayServer.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${relayServer.address().port}`;

  const client = new DesktopTunnelClient({
    nodeId: 'd_wake_watchdog',
    deviceToken: 'tok_wake',
    gatewaySecret: 'sec_wake',
    deviceName: 'Wake Test Mac',
    controlPlaneOrigin: origin,
    appVersion: '1.1.4-test',
    commit: 'abc1234',
    contractVersion: '1.0',
    platform: 'darwin',
    getPaths: () => ({
      workspaceRoot: os.tmpdir(),
      workspaceRoots: [os.tmpdir()],
      dataRoot: os.tmpdir(),
      dataRoots: [os.tmpdir()],
      uploadsRoot: os.tmpdir(),
    }),
    readiness: () => ({ phase: 'ready', detail: 'ok' }),
    invokeHandler: async () => null,
    hasHandler: () => false,
    addBroadcastListener: () => () => {},
    storeGet: () => undefined,
    backoffScheduleMs: [50],
    jitterFraction: 0,
    pingIntervalMs: 60_000,
    inactivityTimeoutMs: 120_000,
    wakePingTimeoutMs: 120,
  });

  t.after(async () => {
    client.dispose('test_done');
    for (const ws of serverSockets) {
      try {
        ws._socket?.resume();
        ws.terminate();
      } catch {
        // Ignore cleanup errors.
      }
    }
    await new Promise((resolve) => wss.close(resolve));
    await new Promise((resolve) => relayServer.close(resolve));
  });

  client.start();
  await waitFor(() => client.getSnapshot().state === 'online' && serverSockets.length === 1);
  assert.equal(ticketCalls, 1);

  // Pause the server's underlying TCP socket so it stops reading frames and never replies with pong,
  // simulating a half-open TCP link left behind after OS sleep.
  const firstServerWs = serverSockets[0];
  firstServerWs._socket.pause();

  const startedAt = Date.now();
  client.triggerImmediateReconnect('power_resume');

  // Wake pong watchdog must terminate the half-open socket and reconnect on a fresh ticket well
  // before the 120s inactivity timeout.
  await waitFor(() => ticketCalls === 2 && serverSockets.length === 2 && client.getSnapshot().state === 'online', 5_000);
  const elapsedMs = Date.now() - startedAt;
  assert.ok(elapsedMs < 3_000, `expected wake reconnect within 3s, took ${elapsedMs}ms`);
});
