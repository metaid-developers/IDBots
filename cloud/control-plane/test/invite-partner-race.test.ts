import assert from 'node:assert/strict';
import http from 'node:http';
import { describe, test } from 'node:test';
import { FakeDocker } from './fake-docker/index.mjs';
import { api, freshDb, startTestApp, waitFor } from './helpers.js';

const PARTNER_TOKEN = 'race-test-partner-token';

function startControlledAbsServer(options: {
  onConsume?: (
    body: { code: string; cpUserId: string; cpTenantId: string },
    respond: () => void,
  ) => void;
}): Promise<{
  baseUrl: string;
  consumeCalls: Array<{ code: string; cpUserId: string; cpTenantId: string }>;
  close: () => Promise<void>;
}> {
  const consumeCalls: Array<{ code: string; cpUserId: string; cpTenantId: string }> = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://localhost');
      const send = (status: number, body: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      if (req.headers.authorization !== `Bearer ${PARTNER_TOKEN}`) {
        send(401, { code: 40100, message: 'unauthorized' });
        return;
      }
      const raw = Buffer.concat(chunks).toString('utf8');
      const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};

      if (req.method === 'POST' && url.pathname === '/v1/me/invite/partner/precheck') {
        send(200, {
          code: 0,
          message: 'success',
          data: {
            allowed: true,
            code: String(parsed.code ?? 'IDB-RACE01'),
            planId: 'me_pro',
            planName: 'ID.Student',
            planNameEn: 'ID.Student',
            periodDays: 14,
            remainingToday: 5,
          },
        });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/v1/me/invite/partner/consume') {
        const entry = {
          code: String(parsed.code ?? 'IDB-RACE01'),
          cpUserId: String(parsed.cpUserId ?? ''),
          cpTenantId: String(parsed.cpTenantId ?? ''),
        };
        consumeCalls.push(entry);
        const respond = () => {
          send(200, {
            code: 0,
            message: 'success',
            data: {
              allowed: true,
              redemptionId: `red_${consumeCalls.length}`,
              grantTicket: `ticket_${consumeCalls.length}`,
              code: entry.code,
              planId: 'me_pro',
              planName: 'ID.Student',
              planNameEn: 'ID.Student',
              periodDays: 14,
            },
          });
        };
        if (options.onConsume) {
          options.onConsume(entry, respond);
        } else {
          respond();
        }
        return;
      }

      send(404, { code: 40400, message: 'not found' });
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        consumeCalls,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}

describe('partner invite daily-cap reservation & post-consume orphan audit', () => {
  test('concurrent signups at dailySignupCap=1 only call ABS consume once and reject the second with 429', async () => {
    const db = freshDb();
    const fake = new FakeDocker();
    await fake.listen(0);

    let releaseFirstConsume: (() => void) | null = null;
    let firstConsumeStartedResolve: (() => void) | null = null;
    const firstConsumeStarted = new Promise<void>((resolve) => {
      firstConsumeStartedResolve = resolve;
    });

    const abs = await startControlledAbsServer({
      onConsume: (_body, respond) => {
        if (!releaseFirstConsume) {
          releaseFirstConsume = respond;
          firstConsumeStartedResolve?.();
        } else {
          respond();
        }
      },
    });

    const phoneA = '+8613900008801';
    const phoneB = '+861390008802';
    const phoneBValid = '+8613900008802';
    void phoneB;

    const app = await startTestApp({
      db,
      dockerUrl: fake.url(),
      fakeSmsNumbers: [phoneA, phoneBValid],
      dailySignupCap: 1,
      inviteService: { baseUrl: abs.baseUrl, token: PARTNER_TOKEN },
    });

    try {
      const sendA = await api(app.baseUrl, '/api/v1/auth/sms/send', {
        method: 'POST',
        body: { phone: phoneA, purpose: 'login', inviteCode: 'IDB-RACE01' },
      });
      assert.equal(sendA.status, 200);
      const sendB = await api(app.baseUrl, '/api/v1/auth/sms/send', {
        method: 'POST',
        body: { phone: phoneBValid, purpose: 'login', inviteCode: 'IDB-RACE01' },
      });
      assert.equal(sendB.status, 200);

      // Start signup A; wait until it holds the reserved cap slot inside consumePartnerInvite.
      const verifyAPromise = api(app.baseUrl, '/api/v1/auth/sms/verify', {
        method: 'POST',
        body: { phone: phoneA, code: '246810', inviteCode: 'IDB-RACE01', displayName: 'Alice' },
      });
      await firstConsumeStarted;

      // Start signup B while A's ABS consume is still in flight.
      const verifyB = await api(app.baseUrl, '/api/v1/auth/sms/verify', {
        method: 'POST',
        body: { phone: phoneBValid, code: '246810', inviteCode: 'IDB-RACE01', displayName: 'Bob' },
      });
      assert.equal(verifyB.status, 429);
      assert.equal((verifyB.json as { error?: { code?: string } })?.error?.code, 'INVITE_DAILY_CAP_FULL');
      // Critical assertion: ABS consume was NOT called for B, so zero partner invite seats were burned.
      assert.equal(abs.consumeCalls.length, 1);

      // Now let A finish.
      releaseFirstConsume?.();
      const verifyA = await verifyAPromise;
      assert.equal(verifyA.status, 200);
      assert.equal(abs.consumeCalls.length, 1);

      // Wait for background provisioning to leave 'provisioning' before closing the DB.
      await waitFor(async () => {
        const row = db
          .prepare('SELECT status FROM tenants WHERE user_id = (SELECT id FROM users WHERE phone_e164 = ?)')
          .get(phoneA) as { status: string } | undefined;
        return row && row.status !== 'provisioning' ? true : null;
      }, 5_000);
    } finally {
      await app.close();
      await abs.close();
      await fake.close();
      db.close();
    }
  });

  test('records an invite.partner.orphaned_redemption audit row if local signup fails after ABS consume', async () => {
    const db = freshDb();
    const fake = new FakeDocker();
    await fake.listen(0);
    const phone = '+8613900008809';

    const abs = await startControlledAbsServer({
      onConsume: (body, respond) => {
        // Simulate an operator disabling the desktop-only user mid-flight while ABS consume succeeds.
        db.prepare(`UPDATE users SET status = 'disabled' WHERE id = ?`).run(body.cpUserId);
        respond();
      },
    });

    const app = await startTestApp({
      db,
      dockerUrl: fake.url(),
      fakeSmsNumbers: [phone],
      inviteService: { baseUrl: abs.baseUrl, token: PARTNER_TOKEN },
    });

    try {
      // Seed an active desktop-only user (no cloud tenant yet) so auth.ts passes the initial active check.
      db.prepare(
        `INSERT INTO users (id, phone_e164, display_name, locale, status, created_at)
         VALUES ('u_orphan_test', ?, 'DeskUser', 'zh', 'active', ?)`,
      ).run(phone, Date.now());

      const send = await api(app.baseUrl, '/api/v1/auth/sms/send', {
        method: 'POST',
        body: { phone, purpose: 'login', mode: 'cloud', inviteCode: 'IDB-ORPH01' },
      });
      assert.equal(send.status, 200);

      const verify = await api(app.baseUrl, '/api/v1/auth/sms/verify', {
        method: 'POST',
        body: { phone, code: '246810', mode: 'cloud', inviteCode: 'IDB-ORPH01' },
      });
      assert.equal(verify.status, 403);
      assert.equal((verify.json as { error?: { code?: string } })?.error?.code, 'USER_DISABLED');

      const audit = db
        .prepare(`SELECT action, target, detail_json FROM audit_log WHERE action = 'invite.partner.orphaned_redemption'`)
        .get() as { action: string; target: string; detail_json: string } | undefined;
      assert.ok(audit, 'expected orphaned_redemption audit row');
      assert.equal(audit.target, 'u_orphan_test');
      const detail = JSON.parse(audit.detail_json) as { code: string; redemptionId: string; reason: string };
      assert.equal(detail.code, 'IDB-ORPH01');
      assert.equal(detail.redemptionId, 'red_1');
      assert.match(detail.reason, /USER_DISABLED/);
    } finally {
      await app.close();
      await abs.close();
      await fake.close();
      db.close();
    }
  });
});
