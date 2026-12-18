import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { after, before, describe, test } from 'node:test';
import type Database from 'better-sqlite3';
import { WebSocket } from 'ws';
import { FakeDocker } from './fake-docker/index.mjs';
import {
  api,
  freshDb,
  insertDesktopBindCaptcha,
  sessionCookieFrom,
  startTestApp,
  waitFor,
  type TestApp,
} from './helpers.js';

const require = createRequire(import.meta.url);
/**
 * The real Desktop app service layer (phone normalization, bind requests,
 * credential storage, outbound C5 tunnel, status reporting) — not just the
 * GatewayCore the other suites drive directly.
 */
const { DesktopRemoteService } = require('../../../dist-electron/main/remote/desktopRemoteService.js');

/** CP_FAKE_SMS_NUMBERS demo numbers always receive this fixed code. */
const PHONE = '+8613900009201';
const FIXED_CODE = '246810';

interface NodeSummary {
  id: string;
  kind: 'cloud' | 'desktop';
  name: string;
  online: boolean;
}

interface C2Frame {
  type?: string;
  id?: string;
  ok?: boolean;
  value?: unknown;
  nodeType?: string;
  tenantId?: string;
  capabilities?: { revealMnemonic?: boolean };
}

function memoryKv() {
  const map = new Map<string, unknown>();
  return {
    get<T>(key: string): T | undefined {
      return map.get(key) as T | undefined;
    },
    set(key: string, value: unknown): void {
      map.set(key, value);
    },
  };
}

function openMobileWs(
  baseUrl: string,
  pathWithQuery: string,
  cookie: string,
): Promise<{ ws: WebSocket; frames: C2Frame[]; closed: Promise<{ code: number; reason: string }> }> {
  const ws = new WebSocket(`${baseUrl.replace(/^http/, 'ws')}${pathWithQuery}`, {
    headers: { Origin: baseUrl, Cookie: cookie },
  });
  const frames: C2Frame[] = [];
  ws.on('message', (data) => {
    try {
      frames.push(JSON.parse(data.toString('utf8')) as C2Frame);
    } catch {
      // ignore non-JSON frames
    }
  });
  const closed = new Promise<{ code: number; reason: string }>((resolve) => {
    ws.once('close', (code, reason) => resolve({ code, reason: reason.toString('utf8') }));
  });
  return new Promise((resolve, reject) => {
    ws.once('open', () => resolve({ ws, frames, closed }));
    ws.once('error', reject);
  });
}

async function waitFrame(
  frames: C2Frame[],
  predicate: (frame: C2Frame) => boolean,
  timeoutMs = 5000,
): Promise<C2Frame> {
  return waitFor(async () => frames.find(predicate) ?? null, timeoutMs, 20);
}

describe('user journey: phone binds on Desktop, then Mobile controls that Desktop', () => {
  let db: Database.Database;
  let fake: FakeDocker;
  let app: TestApp;
  let tempDir: string;
  let userDataPath: string;
  let workspaceDir: string;

  before(async () => {
    db = freshDb();
    fake = new FakeDocker();
    await fake.listen(0);

    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-journey-'));
    userDataPath = path.join(tempDir, 'userData');
    workspaceDir = path.join(tempDir, 'workspace');
    fs.mkdirSync(userDataPath, { recursive: true });
    fs.mkdirSync(path.join(workspaceDir, 'uploads'), { recursive: true });

    app = await startTestApp({
      db,
      dockerUrl: fake.url(),
      fakeSmsNumbers: [PHONE],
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
      // tolerant cleanup (Windows CI file handles)
    }
  });

  test('bind on Desktop -> Mobile login (no invite code) -> Mobile drives a real Desktop turn', async () => {
    const kv = memoryKv();
    const service = new DesktopRemoteService({
      kv,
      userDataPath,
      appVersion: '1.1.4-journey',
      commit: 'journey',
      getDefaultWorkspaceDir: () => workspaceDir,
      getSessionCwds: () => [],
      invokeHandler: async (channel: string) => {
        if (channel === 'cowork:session:list') {
          return { sessions: [{ id: 's_journey', cwd: workspaceDir }] };
        }
        throw new Error(`missing handler ${channel}`);
      },
      hasHandler: (channel: string) => channel === 'cowork:session:list',
      addBroadcastListener: () => () => {},
      storeGet: (key: string) => kv.get(key),
      powerSaveBlocker: null,
      powerMonitor: null,
      homeDir: tempDir,
      backoffScheduleMs: [100, 200],
      jitterFraction: 0,
    });

    try {
      service.start();
      assert.equal(service.getStatus().state, 'unbound');
      assert.equal(service.setControlPlaneOrigin(app.baseUrl).success, true);

      // 1. Desktop: user types a loosely formatted mainland number. The
      // renderer first requests the graphical human-verification challenge,
      // then submits its answer with the send request. The bitmap answer is
      // server-side only, so the journey seeds a known challenge row.
      const challenge = await service.requestBindSmsCaptcha('13900009201');
      assert.equal(challenge.success, true, `captcha request failed: ${challenge.error ?? ''}`);
      assert.match(challenge.challenge?.imageDataUrl ?? '', /^data:image\/png;base64,/);
      const captcha = insertDesktopBindCaptcha(db, app.config, { phone: PHONE, code: 'K7M2' });
      const sent = await service.sendBindSms('139 0000-9201', {
        challengeId: captcha.challengeId,
        captchaAnswer: captcha.code,
      });
      assert.equal(sent.success, true, `bind sms failed: ${sent.error ?? ''}`);

      const bound = await service.verifyBindSms({
        phone: '13900009201',
        code: FIXED_CODE,
        deviceName: 'Journey Mac',
      });
      assert.equal(bound.success, true, `bind verify failed: ${bound.error ?? ''}`);
      assert.equal(bound.status?.bound, true);

      await waitFor(async () => (service.getStatus().state === 'online' ? true : null));

      // Contract 01: SMS send is limited to 1 per 60 s PER PHONE across every
      // purpose, so a phone that just received a desktop_bind code cannot get a
      // login code for another minute. Age the rows to model the realistic
      // "user binds, then opens the phone app a minute later" journey.
      db.prepare('UPDATE sms_codes SET created_at = created_at - 120000 WHERE phone_e164 = ?').run(PHONE);

      // 2. Mobile: "My Desktop" login, phone + SMS code only, no invite code.
      const send = await api(app.baseUrl, '/api/v1/auth/sms/send', {
        method: 'POST',
        body: { phone: PHONE, purpose: 'login', mode: 'desktop' },
      });
      assert.equal(send.status, 200);

      const verify = await api(app.baseUrl, '/api/v1/auth/sms/verify', {
        method: 'POST',
        body: { phone: PHONE, code: FIXED_CODE, mode: 'desktop' },
      });
      assert.equal(verify.status, 200, JSON.stringify(verify.json));
      const cookie = sessionCookieFrom(verify.setCookie);
      const nodes = (verify.json as { nodes: NodeSummary[] }).nodes;
      assert.equal(nodes.length, 1);
      assert.equal(nodes[0].kind, 'desktop');
      assert.equal(nodes[0].name, 'Journey Mac');
      assert.equal(nodes[0].online, true);
      const nodeId = nodes[0].id;

      // 3. Mobile drives the Desktop through the relay.
      const mobile = await openMobileWs(app.baseUrl, `/ws?node=${nodeId}`, cookie);
      const welcome = await waitFrame(mobile.frames, (f) => f.type === 'welcome');
      assert.equal(welcome.nodeType, 'desktop');
      assert.equal(welcome.tenantId, nodeId);
      assert.equal(welcome.capabilities?.revealMnemonic, false);

      mobile.ws.send(
        JSON.stringify({ v: 1, type: 'invoke', id: 'inv1', channel: 'cowork:session:list', args: [] }),
      );
      const result = await waitFrame(mobile.frames, (f) => f.type === 'result' && f.id === 'inv1');
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(
        (result.value as { sessions: Array<{ id: string }> }).sessions[0].id,
        's_journey',
      );

      // 4. Desktop sees the connected phone.
      await waitFor(async () => (service.getStatus().connectedMobileClients === 1 ? true : null));

      // 5. Desktop quits: the phone must be told the desktop went offline (4014).
      service.dispose('journey_end');
      const closed = await mobile.closed;
      assert.equal(closed.code, 4014);
    } finally {
      service.dispose('journey_cleanup');
    }
  });
});
