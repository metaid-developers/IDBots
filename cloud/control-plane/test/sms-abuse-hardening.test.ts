import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type Database from 'better-sqlite3';
import { FakeDocker } from './fake-docker/index.mjs';
import { setupProxyTest } from './proxyHarness.js';
import {
  api,
  freshDb,
  insertDesktopBindCaptcha,
  insertInvite,
  insertSmsSend,
  startAlertSink,
  startTestApp,
  waitFor,
  type TestApp,
} from './helpers.js';
import { checkSmsPurposeBudget, checkUnregisteredLoginSmsBudget, shouldSendSmsBudgetAlert } from '../src/rateLimit.js';
import type { SmsProvider, SmsPurpose, SmsSendRecord } from '../src/sms.js';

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
}

async function startFixture(): Promise<Fixture> {
  const db = freshDb();
  const fake = new FakeDocker();
  await fake.listen(0);
  const sms = new RecordingSmsProvider();
  const app = await startTestApp({ db, dockerUrl: fake.url(), smsProvider: sms });
  return { db, fake, app, sms };
}

async function stopFixture(fixture: Fixture): Promise<void> {
  await fixture.app.close();
  await fixture.fake.close();
  fixture.db.close();
}

interface ErrorBody {
  error: { code: string; message: string };
}

function insertUser(db: Database.Database, phone: string, id = 'u_sms_test'): void {
  db.prepare(
    `INSERT INTO users (id, phone_e164, display_name, locale, status, invite_code, created_at)
     VALUES (?, ?, 'SMS User', 'zh', 'active', NULL, ?)`,
  ).run(id, phone, Date.now());
}

describe('desktop_bind global SMS budget', () => {
  test('pure rolling budget counts the last hour/day and expires with the window', () => {
    const db = freshDb();
    const now = 1_800_000_000_000;
    insertSmsSend(db, { phone: '+8613900000101', ip: '198.51.100.1', now: now - 59_999, purpose: 'desktop_bind' });
    insertSmsSend(db, { phone: '+8613900000102', ip: '198.51.100.2', now: now - 3_600_000, purpose: 'desktop_bind' });
    insertSmsSend(db, { phone: '+8613900000103', ip: '198.51.100.3', now: now - 86_400_000, purpose: 'desktop_bind' });
    insertSmsSend(db, { phone: '+8613900000104', ip: '198.51.100.4', now: now - 1_000, purpose: 'login' });
    const check = checkSmsPurposeBudget(db, { purpose: 'desktop_bind', hourlyCap: 2, dailyCap: 3, now });
    assert.deepEqual(check, { allowed: true, hourlyCount: 1, dailyCount: 2 });
    assert.equal(checkSmsPurposeBudget(db, { purpose: 'desktop_bind', hourlyCap: 1, dailyCap: 3, now }).allowed, false);
    assert.equal(checkSmsPurposeBudget(db, { purpose: 'desktop_bind', hourlyCap: 2, dailyCap: 2, now }).allowed, false);
    assert.equal(shouldSendSmsBudgetAlert(null, now), true);
    assert.equal(shouldSendSmsBudgetAlert(now - 3_599_999, now), false);
    assert.equal(shouldSendSmsBudgetAlert(now - 3_600_000, now), true);
    db.close();
  });

  test('cap allows delivered sends then refuses 429 SMS_GLOBAL_BUDGET and alerts once per hour', async () => {
    const fixture = await startFixture();
    const sink = await startAlertSink();
    await fixture.app.close();
    fixture.app = await startTestApp({
      db: fixture.db,
      dockerUrl: fixture.fake.url(),
      smsProvider: fixture.sms,
      alertWebhook: sink.url,
    });
    fixture.app.config.desktopBindSms.hourlyCap = 2;
    fixture.app.config.desktopBindSms.dailyCap = 10;
    try {
      insertSmsSend(fixture.db, {
        phone: '+8613900000201',
        ip: '198.51.100.10',
        now: Date.now() - 10_000,
        purpose: 'desktop_bind',
      });
      const okCaptcha = insertDesktopBindCaptcha(fixture.db, fixture.app.config, {
        phone: '+8613900000202',
      });
      const ok = await api(fixture.app.baseUrl, '/api/v1/desktop/bind/sms/send', {
        method: 'POST',
        body: {
          phone: '+8613900000202',
          captchaId: okCaptcha.challengeId,
          captchaAnswer: okCaptcha.code,
        },
        origin: null,
      });
      assert.equal(ok.status, 200);
      for (let i = 0; i < 2; i += 1) {
        const refused = await api(fixture.app.baseUrl, '/api/v1/desktop/bind/sms/send', {
          method: 'POST',
          body: { phone: `+861390000020${i + 3}` },
          origin: null,
        });
        assert.equal(refused.status, 429);
        assert.equal((refused.json as ErrorBody).error.code, 'RATE_LIMITED');
        assert.match((refused.json as ErrorBody).error.message, /SMS_GLOBAL_BUDGET/);
      }
      await waitFor(async () => (sink.messages.length > 0 ? true : null));
      assert.equal(sink.messages.length, 1);
      assert.match(sink.messages[0], /desktop_bind/);
    } finally {
      await sink.close();
      await stopFixture(fixture);
    }
  });

  test('kill switch refuses before insert/send with SMS_DESKTOP_BIND_DISABLED', async () => {
    const fixture = await startFixture();
    fixture.app.config.desktopBindSms.enabled = false;
    try {
      const res = await api(fixture.app.baseUrl, '/api/v1/desktop/bind/sms/send', {
        method: 'POST',
        body: { phone: '+8613900000210' },
        origin: null,
      });
      assert.equal(res.status, 429);
      assert.match((res.json as ErrorBody).error.message, /SMS_DESKTOP_BIND_DISABLED/);
      const count = fixture.db.prepare("SELECT COUNT(*) AS n FROM sms_codes WHERE purpose = 'desktop_bind'").get() as { n: number };
      assert.equal(count.n, 0);
      assert.equal(fixture.sms.sends.length, 0);
    } finally {
      await stopFixture(fixture);
    }
  });
});

describe('desktop-mode login anti-enumeration', () => {
  test('unknown phone gets identical success without a row or provider send; verify stays CODE_INVALID', async () => {
    const fixture = await startFixture();
    try {
      const phone = '+8613900000220';
      const send = await api(fixture.app.baseUrl, '/api/v1/auth/sms/send', {
        method: 'POST',
        body: { phone, purpose: 'login', mode: 'desktop' },
      });
      assert.equal(send.status, 200);
      assert.deepEqual(send.json, { resendAfterSec: 60 });
      assert.equal(fixture.sms.sends.length, 0);
      const rowCount = fixture.db.prepare('SELECT COUNT(*) AS n FROM sms_codes WHERE phone_e164 = ?').get(phone) as { n: number };
      assert.equal(rowCount.n, 0);
      const verify = await api(fixture.app.baseUrl, '/api/v1/auth/sms/verify', {
        method: 'POST',
        body: { phone, code: '123456', mode: 'desktop' },
      });
      assert.equal(verify.status, 400);
      assert.equal((verify.json as ErrorBody).error.code, 'CODE_INVALID');
    } finally {
      await stopFixture(fixture);
    }
  });

  test('existing desktop user still receives a code and cloud mode still sends for an unknown phone', async () => {
    const fixture = await startFixture();
    try {
      const desktopPhone = '+8613900000221';
      insertUser(fixture.db, desktopPhone);
      const desktop = await api(fixture.app.baseUrl, '/api/v1/auth/sms/send', {
        method: 'POST',
        body: { phone: desktopPhone, purpose: 'login', mode: 'desktop' },
      });
      assert.equal(desktop.status, 200);
      assert.equal(fixture.sms.sends.filter((send) => send.phone === desktopPhone).length, 1);

      const cloudPhone = '+8613900000222';
      const cloud = await api(fixture.app.baseUrl, '/api/v1/auth/sms/send', {
        method: 'POST',
        body: { phone: cloudPhone, purpose: 'login', mode: 'cloud' },
      });
      assert.equal(cloud.status, 200);
      assert.equal(fixture.sms.sends.filter((send) => send.phone === cloudPhone).length, 1);
    } finally {
      await stopFixture(fixture);
    }
  });
});


describe('unregistered cloud-signup SMS budget', () => {
  test('pure budget counts only recent login rows for unregistered phones and drops converted signups', () => {
    const db = freshDb();
    const now = 1_800_000_000_000;
    insertSmsSend(db, { phone: '+8613900000301', ip: '198.51.100.20', now: now - 59_999, purpose: 'login' });
    insertSmsSend(db, { phone: '+8613900000302', ip: '198.51.100.21', now: now - 3_600_000, purpose: 'login' });
    insertSmsSend(db, { phone: '+8613900000303', ip: '198.51.100.22', now: now - 86_400_000, purpose: 'login' });
    insertSmsSend(db, { phone: '+8613900000304', ip: '198.51.100.23', now: now - 1_000, purpose: 'desktop_bind' });
    insertUser(db, '+8613900000305', 'u_registered_budget');
    insertSmsSend(db, { phone: '+8613900000305', ip: '198.51.100.24', now: now - 1_000, purpose: 'login' });
    assert.deepEqual(checkUnregisteredLoginSmsBudget(db, { hourlyCap: 2, dailyCap: 3, now }), {
      allowed: true,
      hourlyCount: 1,
      dailyCount: 2,
    });
    assert.equal(checkUnregisteredLoginSmsBudget(db, { hourlyCap: 1, dailyCap: 3, now }).allowed, false);
    assert.equal(checkUnregisteredLoginSmsBudget(db, { hourlyCap: 2, dailyCap: 2, now }).allowed, false);

    const converting = '+8613900000306';
    insertSmsSend(db, { phone: converting, ip: '198.51.100.25', now: now - 1_000, purpose: 'login' });
    assert.equal(checkUnregisteredLoginSmsBudget(db, { hourlyCap: 10, dailyCap: 10, now }).hourlyCount, 2);
    insertUser(db, converting, 'u_converted_budget');
    assert.equal(checkUnregisteredLoginSmsBudget(db, { hourlyCap: 10, dailyCap: 10, now }).hourlyCount, 1);
    db.close();
  });

  test('cloud signup sends hit the cap with SMS_GLOBAL_BUDGET and alert once while existing users still log in', async () => {
    const fixture = await startFixture();
    const sink = await startAlertSink();
    await fixture.app.close();
    fixture.app = await startTestApp({
      db: fixture.db,
      dockerUrl: fixture.fake.url(),
      smsProvider: fixture.sms,
      alertWebhook: sink.url,
    });
    fixture.app.config.signupSms.hourlyCap = 2;
    fixture.app.config.signupSms.dailyCap = 10;
    insertInvite(fixture.db, { code: 'SIGNUP-BUDGET', maxUses: 100, now: Date.now() });
    try {
      insertSmsSend(fixture.db, {
        phone: '+8613900000310',
        ip: '198.51.100.30',
        now: Date.now() - 10_000,
        purpose: 'login',
      });
      const ok = await api(fixture.app.baseUrl, '/api/v1/auth/sms/send', {
        method: 'POST',
        body: { phone: '+8613900000311', purpose: 'login', mode: 'cloud', inviteCode: 'SIGNUP-BUDGET' },
      });
      assert.equal(ok.status, 200);
      for (const suffix of ['312', '313']) {
        const refused = await api(fixture.app.baseUrl, '/api/v1/auth/sms/send', {
          method: 'POST',
          body: { phone: `+8613900000${suffix}`, purpose: 'login', mode: 'cloud', inviteCode: 'SIGNUP-BUDGET' },
        });
        assert.equal(refused.status, 429);
        assert.equal((refused.json as ErrorBody).error.code, 'RATE_LIMITED');
        assert.match((refused.json as ErrorBody).error.message, /SMS_GLOBAL_BUDGET/);
      }
      await waitFor(async () => (sink.messages.length > 0 ? true : null));
      assert.equal(sink.messages.length, 1);
      assert.match(sink.messages[0], /login_signup/);

      const existingPhone = '+8613900000314';
      insertUser(fixture.db, existingPhone, 'u_existing_budget');
      const existingLogin = await api(fixture.app.baseUrl, '/api/v1/auth/sms/send', {
        method: 'POST',
        body: { phone: existingPhone, purpose: 'login', mode: 'cloud', inviteCode: 'SIGNUP-BUDGET' },
      });
      assert.equal(existingLogin.status, 200);
      assert.equal(fixture.sms.sends.filter((send) => send.phone === existingPhone).length, 1);
    } finally {
      await sink.close();
      await stopFixture(fixture);
    }
  });

  test('reverify sends remain available while the signup budget is exhausted', async () => {
    const t = await setupProxyTest();
    try {
      const now = Date.now();
      for (let i = 0; i < 3; i += 1) {
        insertSmsSend(t.db, {
          phone: `+86139000093${String(i).padStart(2, '0')}`,
          ip: `198.51.100.${40 + i}`,
          now: now - 1_000,
          purpose: 'login',
        });
      }
      t.app.config.signupSms.hourlyCap = 1;
      t.app.config.signupSms.dailyCap = 10;
      const signup = await api(t.cpBase, '/api/v1/auth/sms/send', {
        method: 'POST',
        body: { phone: '+8613900009399', purpose: 'login', mode: 'cloud' },
      });
      assert.equal(signup.status, 429);
      assert.match((signup.json as ErrorBody).error.message, /SMS_GLOBAL_BUDGET/);
      t.db.prepare('DELETE FROM sms_codes WHERE phone_e164 = ?').run(t.phone);
      const reverify = await api(t.cpBase, '/api/v1/reverify/send', {
        method: 'POST',
        cookie: t.cookie,
        body: { purpose: 'reveal-mnemonic' },
      });
      assert.equal(reverify.status, 200);
      assert.deepEqual(reverify.json, { resendAfterSec: 60 });
    } finally {
      await t.close();
    }
  });

  test('signup kill switch refuses before insert/send with SMS_SIGNUP_DISABLED', async () => {
    const fixture = await startFixture();
    fixture.app.config.signupSms.enabled = false;
    insertInvite(fixture.db, { code: 'SIGNUP-OFF', maxUses: 10, now: Date.now() });
    try {
      const res = await api(fixture.app.baseUrl, '/api/v1/auth/sms/send', {
        method: 'POST',
        body: { phone: '+8613900000320', purpose: 'login', mode: 'cloud', inviteCode: 'SIGNUP-OFF' },
      });
      assert.equal(res.status, 429);
      assert.equal((res.json as ErrorBody).error.code, 'RATE_LIMITED');
      assert.match((res.json as ErrorBody).error.message, /SMS_SIGNUP_DISABLED/);
      const count = fixture.db.prepare("SELECT COUNT(*) AS n FROM sms_codes WHERE phone_e164 = '+8613900000320'").get() as { n: number };
      assert.equal(count.n, 0);
      assert.equal(fixture.sms.sends.length, 0);
    } finally {
      await stopFixture(fixture);
    }
  });
});
