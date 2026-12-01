import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { createRequire } from 'node:module';
import { WebSocket, WebSocketServer } from 'ws';

const require = createRequire(import.meta.url);
const { GatewayCore } = require('../dist-electron/main/gateway/core.js');
const { attachGatewayCoreToTunnelSocket } = require('../dist-electron/main/gateway/tunnelAdapter.js');
const {
  decodeTunnelBinaryChunk,
  encodeTunnelBinaryChunk,
  encodeTunnelTextFrame,
  parseTunnelTextFrame,
} = require('../dist-electron/main/gateway/tunnelProtocol.js');
const { validateInvokeRestrictions } = require('../dist-electron/main/gateway/restrictions.js');
const { lookupInvokeChannel } = require('../dist-electron/main/gateway/allowlist.js');
const { signFileToken } = require('../dist-electron/main/gateway/tokens.js');
const { hostMobilePage } = require('../dist-electron/main/gateway/mobilePages.js');

const SECRET = 'desktop-test-secret-32-bytes-00001';
const NODE_ID = 'd_abcdefghijklmnopqrst';

function makeTempWorkspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'idbots-gw-tunnel-'));
  const workspaceRoot = path.join(root, 'workspace');
  const sessionRoot = path.join(root, 'session-project');
  const userExtraRoot = path.join(root, 'allowed-extra');
  const outsideRoot = path.join(root, 'outside');
  const uploadsRoot = path.join(workspaceRoot, 'uploads');
  for (const dir of [workspaceRoot, sessionRoot, userExtraRoot, outsideRoot, uploadsRoot]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return {
    root,
    workspaceRoot,
    sessionRoot,
    userExtraRoot,
    outsideRoot,
    uploadsRoot,
    cleanup: () => {
      try {
        fs.rmSync(root, { recursive: true, force: true });
      } catch {
        // tolerant cleanup for Windows CI
      }
    },
  };
}

describe('Desktop restrictions: multi-root R-cwd confinement', () => {
  test('accepts default workspace, session root, and user-configured root; rejects outside and sensitive paths', () => {
    const tmp = makeTempWorkspace();
    try {
      const entry = lookupInvokeChannel('cowork:session:start');
      assert.ok(entry);
      const paths = {
        dataRoot: tmp.root,
        workspaceRoot: tmp.workspaceRoot,
        workspaceRoots: [tmp.sessionRoot, tmp.userExtraRoot],
        uploadsRoot: tmp.uploadsRoot,
      };

      assert.equal(validateInvokeRestrictions('cowork:session:start', [{ cwd: tmp.workspaceRoot }], entry, paths), null);
      assert.equal(validateInvokeRestrictions('cowork:session:start', [{ cwd: tmp.sessionRoot }], entry, paths), null);
      assert.equal(validateInvokeRestrictions('cowork:session:start', [{ cwd: tmp.userExtraRoot }], entry, paths), null);

      const outsideErr = validateInvokeRestrictions('cowork:session:start', [{ cwd: tmp.outsideRoot }], entry, paths);
      assert.ok(outsideErr);
      assert.equal(outsideErr.code, 'ARG_RESTRICTED');

      // Sensitive dotfile path inside an allowed root is still blocked by dshSensitiveAccessGuard.
      const sshDir = path.join(tmp.userExtraRoot, '.ssh');
      fs.mkdirSync(sshDir, { recursive: true });
      const sensitiveErr = validateInvokeRestrictions('cowork:session:start', [{ cwd: sshDir }], entry, paths);
      assert.ok(sensitiveErr);
      assert.equal(sensitiveErr.code, 'ARG_RESTRICTED');
    } finally {
      tmp.cleanup();
    }
  });
});

describe('C5 tunnelProtocol codec', () => {
  test('round-trips text frames and binary chunks, rejects malformed frames', () => {
    const hello = {
      v: 1,
      op: 'hello',
      nodeId: NODE_ID,
      appVersion: '1.1.4',
      contractVersion: '1.2.0',
      platform: 'darwin',
      capabilities: { revealMnemonic: false, cloudBilling: false, mobilePages: true, pushNotify: false },
    };
    assert.deepEqual(parseTunnelTextFrame(encodeTunnelTextFrame(hello)), hello);
    assert.equal(parseTunnelTextFrame('not-json'), null);
    assert.equal(parseTunnelTextFrame(JSON.stringify({ v: 2, op: 'hello_ack', serverTime: 1 })), null);
    assert.equal(parseTunnelTextFrame(JSON.stringify({ v: 1, op: 'http_credit', reqId: 'r1', bytes: 0 })), null);

    const payload = Buffer.from([0, 1, 2, 254, 255]);
    const bin = encodeTunnelBinaryChunk('req_42', payload);
    const decoded = decodeTunnelBinaryChunk(bin);
    assert.ok(decoded);
    assert.equal(decoded.reqId, 'req_42');
    assert.deepEqual(decoded.payload, payload);
    assert.equal(decodeTunnelBinaryChunk(Buffer.from([0])), null);
  });
});

describe('GatewayCore + attachGatewayCoreToTunnelSocket (zero local port)', () => {
  const cleanups = [];
  after(async () => {
    for (const fn of cleanups.reverse()) {
      await fn();
    }
  });

  test('bridges C2 WS invoke/events, signed file Range download, page hosting, upload, and blocks remote mnemonic reveal', async () => {
    const tmp = makeTempWorkspace();
    cleanups.push(() => tmp.cleanup());

    const sampleFile = path.join(tmp.workspaceRoot, 'notes.txt');
    fs.writeFileSync(sampleFile, '0123456789abcdefghijklmnopqrstuvwxyz', 'utf8');

    const pageDir = path.join(tmp.workspaceRoot, 'demo-page');
    fs.mkdirSync(pageDir, { recursive: true });
    fs.writeFileSync(path.join(pageDir, 'index.html'), '<h1>Hello Desktop Page</h1>', 'utf8');

    const dynamicRoots = [tmp.sessionRoot];
    const getPaths = () => ({
      dataRoot: tmp.root,
      workspaceRoot: tmp.workspaceRoot,
      workspaceRoots: [...dynamicRoots],
      uploadsRoot: tmp.uploadsRoot,
    });

    const hosted = hostMobilePage(
      { secret: SECRET, tenantId: NODE_ID, paths: getPaths(), realpathSync: fs.realpathSync },
      { path: pageDir },
    );
    assert.ok('token' in hosted, `expected hosted page token, got ${JSON.stringify(hosted)}`);

    const broadcastListeners = new Set();
    const emitBroadcast = (channel, args) => {
      for (const fn of broadcastListeners) fn(channel, args);
    };

    let revealCalled = false;
    const handlers = {
      'cowork:session:list': async () => ({ sessions: [{ id: 's1', cwd: tmp.sessionRoot }] }),
      'cowork:session:start': async (_clientId, args) => ({ started: true, cwd: args[0]?.cwd }),
    };

    const core = new GatewayCore({
      secret: SECRET,
      tenantId: NODE_ID,
      tier: 'P1',
      nodeType: 'desktop',
      capabilities: { revealMnemonic: false, cloudBilling: false, mobilePages: true, pushNotify: false },
      appVersion: '1.1.4',
      contractVersion: '1.2.0',
      commit: 'test-commit',
      paths: getPaths(),
      getPaths,
      readiness: () => ({ ready: true, phase: 'ready', degradedReasons: [] }),
      hasHandler: (channel) => Object.prototype.hasOwnProperty.call(handlers, channel),
      invokeHandler: (channel, clientId, args) => handlers[channel](clientId, args),
      addBroadcastListener: (listener) => {
        broadcastListeners.add(listener);
        return () => broadcastListeners.delete(listener);
      },
      revealMnemonic: async () => {
        revealCalled = true;
        return 'never-returned';
      },
      logger: () => {},
    });

    // Spin up a mock relay WebSocket server; Desktop initiates outbound connection.
    const relayWss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise((resolve) => relayWss.once('listening', resolve));
    const relayPort = relayWss.address().port;
    cleanups.push(() => new Promise((resolve) => relayWss.close(() => resolve())));

    const relayFrames = [];
    const relayBinaries = [];
    const listeners = new Set();
    const waitFrame = (predicate, timeoutMs = 3000) =>
      new Promise((resolve, reject) => {
        const idx = relayFrames.findIndex(predicate);
        if (idx !== -1) {
          resolve(relayFrames.splice(idx, 1)[0]);
          return;
        }
        const timer = setTimeout(() => reject(new Error('timed out waiting for tunnel frame')), timeoutMs);
        const check = () => {
          const i = relayFrames.findIndex(predicate);
          if (i !== -1) {
            clearTimeout(timer);
            listeners.delete(check);
            resolve(relayFrames.splice(i, 1)[0]);
          }
        };
        listeners.add(check);
      });

    let serverSideWs = null;
    relayWss.on('connection', (ws) => {
      serverSideWs = ws;
      ws.on('message', (data, isBinary) => {
        if (isBinary) {
          const decoded = decodeTunnelBinaryChunk(Buffer.from(data));
          if (decoded) relayBinaries.push(decoded);
          return;
        }
        const frame = parseTunnelTextFrame(data.toString('utf8'));
        if (!frame) return;
        if (frame.op === 'hello') {
          ws.send(encodeTunnelTextFrame({ v: 1, op: 'hello_ack', serverTime: Date.now() }));
        }
        relayFrames.push(frame);
        for (const fn of [...listeners]) fn();
      });
    });

    const desktopWs = new WebSocket(`ws://127.0.0.1:${relayPort}`);
    const handle = attachGatewayCoreToTunnelSocket(core, desktopWs, {
      nodeId: NODE_ID,
      appVersion: '1.1.4',
      contractVersion: '1.2.0',
      platform: 'darwin',
      capabilities: { revealMnemonic: false, cloudBilling: false, mobilePages: true, pushNotify: false },
    });
    cleanups.push(() => {
      handle.shutdown('test cleanup');
      core.close();
    });

    const ack = await handle.ready;
    assert.equal(typeof ack.serverTime, 'number');

    const helloFrame = await waitFrame((f) => f.op === 'hello');
    assert.equal(helloFrame.nodeId, NODE_ID);
    assert.equal(helloFrame.capabilities.revealMnemonic, false);

    // 1. Open C2 WS stream -> receive welcome with nodeType='desktop'
    serverSideWs.send(encodeTunnelTextFrame({ v: 1, op: 'ws_open', streamId: 'st1', clientId: 'c_1' }));
    const welcomeWrapper = await waitFrame((f) => f.op === 'ws_frame' && f.streamId === 'st1');
    const welcome = JSON.parse(welcomeWrapper.payload);
    assert.equal(welcome.type, 'welcome');
    assert.equal(welcome.tenantId, NODE_ID);
    assert.equal(welcome.nodeType, 'desktop');
    assert.equal(welcome.capabilities.revealMnemonic, false);
    assert.equal(welcome.capabilities.cloudBilling, false);

    // 2. Invoke cowork:session:list over tunnel
    serverSideWs.send(
      encodeTunnelTextFrame({
        v: 1,
        op: 'ws_frame',
        streamId: 'st1',
        payload: JSON.stringify({ v: 1, type: 'invoke', id: 'inv1', channel: 'cowork:session:list', args: [] }),
      }),
    );
    const invResWrapper = await waitFrame(
      (f) => f.op === 'ws_frame' && f.streamId === 'st1' && JSON.parse(f.payload).id === 'inv1',
    );
    const invRes = JSON.parse(invResWrapper.payload);
    assert.equal(invRes.ok, true);
    assert.equal(invRes.value.sessions[0].id, 's1');

    // 3. Dynamic workspaceRoots update via getPaths() works live
    serverSideWs.send(
      encodeTunnelTextFrame({
        v: 1,
        op: 'ws_frame',
        streamId: 'st1',
        payload: JSON.stringify({
          v: 1,
          type: 'invoke',
          id: 'inv-denied',
          channel: 'cowork:session:start',
          args: [{ cwd: tmp.userExtraRoot }],
        }),
      }),
    );
    const deniedRes = JSON.parse(
      (await waitFrame((f) => f.op === 'ws_frame' && JSON.parse(f.payload).id === 'inv-denied')).payload,
    );
    assert.equal(deniedRes.ok, false);
    assert.equal(deniedRes.error.code, 'ARG_RESTRICTED');

    dynamicRoots.push(tmp.userExtraRoot);
    serverSideWs.send(
      encodeTunnelTextFrame({
        v: 1,
        op: 'ws_frame',
        streamId: 'st1',
        payload: JSON.stringify({
          v: 1,
          type: 'invoke',
          id: 'inv-allowed',
          channel: 'cowork:session:start',
          args: [{ cwd: tmp.userExtraRoot }],
        }),
      }),
    );
    const allowedRes = JSON.parse(
      (await waitFrame((f) => f.op === 'ws_frame' && JSON.parse(f.payload).id === 'inv-allowed')).payload,
    );
    assert.equal(allowedRes.ok, true);
    assert.equal(allowedRes.value.cwd, tmp.userExtraRoot);

    // 4. Broadcast event reaches mobile stream
    emitBroadcast('cowork:stream:complete', [{ sessionId: 's1' }]);
    const evtWrapper = await waitFrame(
      (f) => f.op === 'ws_frame' && JSON.parse(f.payload).type === 'event',
    );
    assert.equal(JSON.parse(evtWrapper.payload).channel, 'cowork:stream:complete');

    // 5. Remote reveal-mnemonic is blocked on desktop nodes (403 MNEMONIC_REMOTE_DISABLED)
    serverSideWs.send(
      encodeTunnelTextFrame({
        v: 1,
        op: 'http_req',
        reqId: 'req-mnem',
        method: 'POST',
        path: '/gateway/v1/sensitive/reveal-mnemonic',
        headers: { 'X-IDBots-Reverify': 'any', 'X-IDBots-Client-Id': 'c_1' },
        hasBody: false,
      }),
    );
    const mnemHead = await waitFrame((f) => f.op === 'http_res_head' && f.reqId === 'req-mnem');
    assert.equal(mnemHead.status, 403);
    await waitFrame((f) => f.op === 'http_end' && f.reqId === 'req-mnem');
    const mnemBody = JSON.parse(
      Buffer.concat(relayBinaries.filter((b) => b.reqId === 'req-mnem').map((b) => b.payload)).toString('utf8'),
    );
    assert.equal(mnemBody.error.code, 'MNEMONIC_REMOTE_DISABLED');
    assert.equal(revealCalled, false);

    // 6. Signed file download with Range support
    const fileToken = signFileToken(
      SECRET,
      NODE_ID,
      fs.realpathSync(sampleFile),
      'attachment',
      Date.now() + 300_000,
    );
    serverSideWs.send(
      encodeTunnelTextFrame({
        v: 1,
        op: 'http_req',
        reqId: 'req-file',
        method: 'GET',
        path: `/gateway/v1/files/${fileToken}`,
        headers: { Range: 'bytes=0-9' },
        hasBody: false,
      }),
    );
    const fileHead = await waitFrame((f) => f.op === 'http_res_head' && f.reqId === 'req-file');
    assert.equal(fileHead.status, 206);
    await waitFrame((f) => f.op === 'http_end' && f.reqId === 'req-file');
    const fileChunk = Buffer.concat(
      relayBinaries.filter((b) => b.reqId === 'req-file').map((b) => b.payload),
    ).toString('utf8');
    assert.equal(fileChunk, '0123456789');

    // 7. Hosted mobile page download
    serverSideWs.send(
      encodeTunnelTextFrame({
        v: 1,
        op: 'http_req',
        reqId: 'req-page',
        method: 'GET',
        path: `/gateway/v1/pages/${hosted.token}/index.html`,
        headers: {},
        hasBody: false,
      }),
    );
    const pageHead = await waitFrame((f) => f.op === 'http_res_head' && f.reqId === 'req-page');
    assert.equal(pageHead.status, 200);
    await waitFrame((f) => f.op === 'http_end' && f.reqId === 'req-page');
    const pageHtml = Buffer.concat(
      relayBinaries.filter((b) => b.reqId === 'req-page').map((b) => b.payload),
    ).toString('utf8');
    assert.equal(pageHtml, '<h1>Hello Desktop Page</h1>');

    // 8. Binary upload over tunnel
    serverSideWs.send(
      encodeTunnelTextFrame({
        v: 1,
        op: 'http_req',
        reqId: 'req-up',
        method: 'POST',
        path: '/gateway/v1/upload?name=report.txt',
        headers: { 'Content-Type': 'text/plain' },
        hasBody: true,
      }),
    );
    const upContent = Buffer.from('uploaded via C5 reverse tunnel!', 'utf8');
    serverSideWs.send(encodeTunnelBinaryChunk('req-up', upContent), { binary: true });
    serverSideWs.send(encodeTunnelTextFrame({ v: 1, op: 'http_end', reqId: 'req-up' }));
    const upHead = await waitFrame((f) => f.op === 'http_res_head' && f.reqId === 'req-up');
    assert.equal(upHead.status, 200);
    await waitFrame((f) => f.op === 'http_end' && f.reqId === 'req-up');
    const upResult = JSON.parse(
      Buffer.concat(relayBinaries.filter((b) => b.reqId === 'req-up').map((b) => b.payload)).toString('utf8'),
    );
    assert.equal(upResult.size, upContent.length);
    assert.equal(fs.readFileSync(upResult.path, 'utf8'), upContent.toString('utf8'));
  });
});
