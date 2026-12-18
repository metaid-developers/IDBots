import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type Database from 'better-sqlite3';
import { FakeDocker } from './fake-docker/index.mjs';
import {
  api,
  freshDb,
  insertDesktopBindCaptcha,
  insertSmsSend,
  startAlertSink,
  startTestApp,
  waitFor,
  type TestApp,
} from './helpers.js';
import { setupProxyTest, type ProxyTest } from './proxyHarness.js';
import type { SmsProvider, SmsPurpose, SmsSendRecord } from '../src/sms.js';

/**
 * Per-phone network-churn guard through the HTTP surface: a forged
 * X-Forwarded-For head must not move the attributed client address, and one
 * phone number driven from a rotating address pool must be refused, audited,
 * and alerted (staging fake-account incident).
 */

class RecordingSmsProvider implements SmsProvider {
  readonly mode = 'fake';
  readonly sends: SmsSendRecord[] = [];

  async send(phone: string, purpose: SmsPurpose, code: string): Promise<void> {
    this.sends.push({ phone, purpose, code, at: Date.now() });
  }
}

interface Fixture {
  db: Database.Database;
  fake: FakeDocker;
  app: TestApp;
  sms: RecordingSmsProvider;
  sink: { url: string; messages: string[]; close: () => Promise<void> };
}

async function startFixture(): Promise<Fixture> {
  const db = freshDb();
  const fake = new FakeDocker();
  await fake.listen(0);
  const sms = new RecordingSmsProvider();
  const sink = await startAlertSink();
  const app = await startTestApp({
    db,
    dockerUrl: fake.url(),
    smsProvider: sms,
    alertWebhook: sink.url,
  });
  return { db, fake, app, sms, sink };
}

async function stopFixture(fixture: Fixture): Promise<void> {
  await fixture.app.close();
  await fixture.sink.close();
  await fixture.fake.close();
  fixture.db.close();
}

interface ErrorBody {
  error: { code: string; message: string };
}

function insertUser(db: Database.Database, phone: string, id = 'u_churn_api'): void {
  db.prepare(
    `INSERT INTO users (id, phone_e164, display_name, locale, status, invite_code, created_at)
     VALUES (?, ?, 'Churn API', 'zh', 'active', NULL, ?)`,
  ).run(id, phone, Date.now());
}

function seedRecentSends(db: Database.Database, phone: string, ips: string[]): void {
  const now = Date.now();
  // Older than the 60 s resend cooldown (so that gate stays out of the way)
  // but well inside the 10-minute churn window.
  ips.forEach((ip, index) => {
    insertSmsSend(db, { phone, ip, now: now - 90_000 - index * 30_000, purpose: 'login' });
  });
}

function churnAuditRows(db: Database.Database): Array<{ action: string; target: string; detail_json: string }> {
  return db
    .prepare("SELECT action, target, detail_json FROM audit_log WHERE action = 'security.network_churn.refused'")
    .all() as Array<{ action: string; target: string; detail_json: string }>;
}

describe('trusted client address', () => {
  test('the edge-appended X-Forwarded-For entry is attributed, a forged head is not', async () => {
    const fixture = await startFixture();
    try {
      const phone = '+8613900000601';
      insertUser(fixture.db, phone);
      const res = await api(fixture.app.baseUrl, '/api/v1/auth/sms/send', {
        method: 'POST',
        body: { phone, purpose: 'login', mode: 'desktop' },
        headers: { 'x-forwarded-for': '198.51.100.1, 203.0.113.9' },
      });
      assert.equal(res.status, 200);
      const row = fixture.db
        .prepare('SELECT ip FROM sms_codes WHERE phone_e164 = ? ORDER BY id DESC LIMIT 1')
        .get(phone) as { ip: string };
      assert.equal(row.ip, '203.0.113.9');
    } finally {
      await stopFixture(fixture);
    }
  });

  test('a forged head cannot hide a rotating pool: distinct addresses still count', async () => {
    const fixture = await startFixture();
    try {
      const phone = '+8613900000602';
      insertUser(fixture.db, phone);
      seedRecentSends(fixture.db, phone, ['203.0.101.1', '203.0.102.1', '203.0.103.1', '203.0.104.1']);
      const res = await api(fixture.app.baseUrl, '/api/v1/auth/sms/send', {
        method: 'POST',
        body: { phone, purpose: 'login', mode: 'desktop' },
        // The attacker sends a fresh fake head on every request.
        headers: { 'x-forwarded-for': '10.0.0.1, 203.0.105.1' },
      });
      assert.equal(res.status, 429);
      assert.match((res.json as ErrorBody).error.message, /PHONE_IP_CHURN/);
    } finally {
      await stopFixture(fixture);
    }
  });
});

describe('SMS send network-churn refusal', () => {
  test('the 5th address inside the window is refused, audited and alerted once', async () => {
    const fixture = await startFixture();
    try {
      const phone = '+8613900000603';
      insertUser(fixture.db, phone);
      seedRecentSends(fixture.db, phone, ['203.0.101.1', '203.0.102.1', '203.0.103.1', '203.0.104.1']);
      const before = fixture.db
        .prepare('SELECT COUNT(*) AS n FROM sms_codes WHERE phone_e164 = ?')
        .get(phone) as { n: number };

      const refused = await api(fixture.app.baseUrl, '/api/v1/auth/sms/send', {
        method: 'POST',
        body: { phone, purpose: 'login', mode: 'desktop' },
        headers: { 'x-forwarded-for': '203.0.105.1' },
      });
      assert.equal(refused.status, 429);
      assert.equal((refused.json as ErrorBody).error.code, 'RATE_LIMITED');
      assert.match((refused.json as ErrorBody).error.message, /PHONE_IP_CHURN/);

      const after = fixture.db
        .prepare('SELECT COUNT(*) AS n FROM sms_codes WHERE phone_e164 = ?')
        .get(phone) as { n: number };
      assert.equal(after.n, before.n, 'no code row is created for a refused send');
      assert.equal(fixture.sms.sends.length, 0, 'the SMS provider is never called');

      const audits = churnAuditRows(fixture.db);
      assert.equal(audits.length, 1);
      const detail = JSON.parse(audits[0].detail_json) as { surface: string; purpose: string; reason: string };
      assert.equal(detail.surface, 'sms');
      assert.equal(detail.purpose, 'login');
      assert.equal(detail.reason, 'PHONE_IP_CHURN');

      await waitFor(async () => (fixture.sink.messages.length > 0 ? true : null));
      assert.equal(fixture.sink.messages.length, 1);
      assert.match(fixture.sink.messages[0], /PHONE_IP_CHURN/);

      // A second attempt from yet another address is still refused, but the
      // operator alert is throttled to one per phone per hour.
      const again = await api(fixture.app.baseUrl, '/api/v1/auth/sms/send', {
        method: 'POST',
        body: { phone, purpose: 'login', mode: 'desktop' },
        headers: { 'x-forwarded-for': '203.0.106.1' },
      });
      assert.equal(again.status, 429);
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(fixture.sink.messages.length, 1);
      assert.equal(churnAuditRows(fixture.db).length, 2, 'every refusal is audited');
    } finally {
      await stopFixture(fixture);
    }
  });

  test('four addresses spread over four networks are refused on the network threshold', async () => {
    const fixture = await startFixture();
    try {
      const phone = '+8613900000604';
      insertUser(fixture.db, phone);
      seedRecentSends(fixture.db, phone, ['203.0.113.1', '198.51.100.1', '192.0.2.1']);
      const refused = await api(fixture.app.baseUrl, '/api/v1/auth/sms/send', {
        method: 'POST',
        body: { phone, purpose: 'login', mode: 'desktop' },
        headers: { 'x-forwarded-for': '203.0.114.1' },
      });
      assert.equal(refused.status, 429);
      assert.match((refused.json as ErrorBody).error.message, /PHONE_NETWORK_CHURN/);
    } finally {
      await stopFixture(fixture);
    }
  });

  test('desktop_bind is guarded by the same rule', async () => {
    const fixture = await startFixture();
    try {
      const phone = '+8613900000605';
      insertUser(fixture.db, phone);
      seedRecentSends(fixture.db, phone, ['203.0.101.1', '203.0.102.1', '203.0.103.1', '203.0.104.1']);
      const captcha = insertDesktopBindCaptcha(fixture.db, fixture.app.config, {
        phone,
        ip: '203.0.105.1',
      });
      const refused = await api(fixture.app.baseUrl, '/api/v1/desktop/bind/sms/send', {
        method: 'POST',
        body: { phone, captchaId: captcha.challengeId, captchaAnswer: captcha.code },
        origin: null,
        headers: { 'x-forwarded-for': '203.0.105.1' },
      });
      assert.equal(refused.status, 429);
      assert.match((refused.json as ErrorBody).error.message, /PHONE_IP_CHURN/);
      assert.equal(fixture.sms.sends.length, 0);
    } finally {
      await stopFixture(fixture);
    }
  });

  test('reverify is guarded by the same rule', async () => {
    const t = await setupProxyTest();
    try {
      // Drop the sign-up rows so the 60 s resend cooldown stays out of the way
      // and only the seeded pool is counted.
      t.db.prepare('DELETE FROM sms_codes WHERE phone_e164 = ?').run(t.phone);
      seedRecentSends(t.db, t.phone, ['203.0.101.1', '203.0.102.1', '203.0.103.1', '203.0.104.1']);

      const refused = await api(t.cpBase, '/api/v1/reverify/send', {
        method: 'POST',
        cookie: t.cookie,
        body: { purpose: 'reveal-mnemonic' },
        headers: { 'x-forwarded-for': '203.0.105.1' },
      });
      assert.equal(refused.status, 429);
      assert.match((refused.json as ErrorBody).error.message, /PHONE_IP_CHURN/);

      const rows = t.db
        .prepare("SELECT COUNT(*) AS n FROM sms_codes WHERE phone_e164 = ? AND purpose = 'reverify'")
        .get(t.phone) as { n: number };
      assert.equal(rows.n, 0, 'no reverify code row is created for a refused send');

      const audits = churnAuditRows(t.db);
      assert.equal(audits.length, 1);
      const detail = JSON.parse(audits[0].detail_json) as { surface: string; purpose: string; reason: string };
      assert.equal(detail.surface, 'sms');
      assert.equal(detail.purpose, 'reverify');
      assert.equal(detail.reason, 'PHONE_IP_CHURN');
    } finally {
      await t.close();
    }
  });
});

describe('mnemonic export network-churn refusal', () => {
  let t: ProxyTest;

  async function freshReverify(): Promise<number> {
    t.db.prepare('DELETE FROM sms_codes WHERE phone_e164 = ?').run(t.phone);
    const send = await api(t.cpBase, '/api/v1/reverify/send', {
      method: 'POST',
      cookie: t.cookie,
      body: { purpose: 'reveal-mnemonic' },
    });
    assert.equal(send.status, 200);
    const verify = await api(t.cpBase, '/api/v1/reverify/verify', {
      method: 'POST',
      cookie: t.cookie,
      body: { purpose: 'reveal-mnemonic', code: '246810' },
    });
    assert.equal(verify.status, 200);
    return (verify.json as { reverifyId: number }).reverifyId;
  }

  test('a pool-driven reveal is refused without burning the reverify id', async () => {
    t = await setupProxyTest();
    try {
      const reverifyId = await freshReverify();
      seedRecentSends(t.db, t.phone, ['203.0.101.1', '203.0.102.1', '203.0.103.1', '203.0.104.1']);
      const reveal = await api(t.cpBase, '/api/v1/sensitive/reveal-mnemonic', {
        method: 'POST',
        cookie: t.cookie,
        body: { reverifyId, target: 'user' },
      });
      assert.equal(reveal.status, 429);
      assert.equal((reveal.json as ErrorBody).error.code, 'RATE_LIMITED');
      assert.match((reveal.json as ErrorBody).error.message, /PHONE_IP_CHURN/);

      const revealAudits = t.db
        .prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'sensitive.reveal-mnemonic'")
        .get() as { n: number };
      assert.equal(revealAudits.n, 0, 'no mnemonic was exported');
      const churnAudits = churnAuditRows(t.db);
      assert.equal(churnAudits.length, 1);
      assert.equal(churnAudits[0].target, 'reveal-mnemonic');

      const row = t.db.prepare('SELECT consumed_at FROM reverify WHERE id = ?').get(reverifyId) as {
        consumed_at: number | null;
      };
      assert.equal(row.consumed_at, null, 'the single-use reverify id is not burned by a refusal');

      // The guard is the only blocker: once the pool rows are gone the same
      // reverify id still works.
      t.db.prepare("DELETE FROM sms_codes WHERE phone_e164 = ? AND ip <> '127.0.0.1'").run(t.phone);
      const retry = await api(t.cpBase, '/api/v1/sensitive/reveal-mnemonic', {
        method: 'POST',
        cookie: t.cookie,
        body: { reverifyId, target: 'user' },
      });
      assert.equal(retry.status, 200);
      assert.equal((retry.json as { mnemonic: string }).mnemonic.split(' ').length, 12);
    } finally {
      await t.close();
    }
  });
});
