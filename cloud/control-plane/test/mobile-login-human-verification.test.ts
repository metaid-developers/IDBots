import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type Database from 'better-sqlite3';
import { FakeDocker } from './fake-docker/index.mjs';
import {
  api,
  freshDb,
  insertLoginCaptcha,
  startTestApp,
  type TestApp,
} from './helpers.js';
import { CAPTCHA_MAX_ISSUES_PER_IP } from '../src/humanVerification.js';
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

function smsRowCount(db: Database.Database): number {
  return (db.prepare('SELECT COUNT(*) AS n FROM sms_codes').get() as { n: number }).n;
}

function insertUser(db: Database.Database, phone: string): void {
  db.prepare(
    `INSERT INTO users (id, phone_e164, display_name, locale, status, invite_code, created_at)
     VALUES (?, ?, 'Login SMS User', 'zh', 'active', NULL, ?)`,
  ).run(`u_${phone.slice(-8)}`, phone, Date.now());
}

describe('login SMS human verification', () => {
  test('captcha endpoint issues an opaque login-purpose PNG challenge', async () => {
    const fixture = await startFixture();
    try {
      const phone = '+8613900005001';
      const res = await api(fixture.app.baseUrl, '/api/v1/auth/sms/captcha', {
        method: 'POST',
        body: { phone },
      });
      assert.equal(res.status, 200);
      const body = res.json as {
        challengeId: string;
        imageDataUrl: string;
        expiresInSec: number;
      };
      assert.match(body.challengeId, /^[A-Za-z0-9_-]{16,}$/);
      assert.equal(body.expiresInSec, 300);
      assert.match(body.imageDataUrl, /^data:image\/png;base64,/);
      const png = Buffer.from(body.imageDataUrl.slice('data:image/png;base64,'.length), 'base64');
      assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const row = fixture.db
        .prepare('SELECT purpose, phone_e164, answer_hash, consumed_at FROM human_challenges WHERE id = ?')
        .get(body.challengeId) as {
        purpose: string;
        phone_e164: string;
        answer_hash: string;
        consumed_at: number | null;
      };
      assert.equal(row.purpose, 'login');
      assert.equal(row.phone_e164, phone);
      assert.match(row.answer_hash, /^[0-9a-f]{64}$/);
      assert.equal(row.consumed_at, null);
      assert.equal(smsRowCount(fixture.db), 0);
      assert.equal(fixture.sms.sends.length, 0);

      const invalid = await api(fixture.app.baseUrl, '/api/v1/auth/sms/captcha', {
        method: 'POST',
        body: { phone: '123' },
      });
      assert.equal(invalid.status, 400);
      assert.equal((invalid.json as ErrorBody).error.code, 'INVALID_PHONE');
    } finally {
      await stopFixture(fixture);
    }
  });

  test('missing, unknown or flooding send requests never insert sms_codes or call the provider', async () => {
    const fixture = await startFixture();
    try {
      const phone = '+8613900005002';
      const existingPhone = '+8613900005003';
      insertUser(fixture.db, existingPhone);
      const missing = await api(fixture.app.baseUrl, '/api/v1/auth/sms/send', {
        method: 'POST',
        autoCaptcha: false,
        body: { phone, purpose: 'login' },
      });
      assert.equal(missing.status, 429);
      assert.equal((missing.json as ErrorBody).error.code, 'RATE_LIMITED');
      assert.match((missing.json as ErrorBody).error.message, /HUMAN_VERIFICATION_REQUIRED/);

      // Anti-enumeration: bound and unbound phones look identical when the
      // challenge is missing in desktop login mode.
      const boundDesktop = await api(fixture.app.baseUrl, '/api/v1/auth/sms/send', {
        method: 'POST',
        autoCaptcha: false,
        body: { phone: existingPhone, purpose: 'login', mode: 'desktop' },
      });
      const unboundDesktop = await api(fixture.app.baseUrl, '/api/v1/auth/sms/send', {
        method: 'POST',
        autoCaptcha: false,
        body: { phone, purpose: 'login', mode: 'desktop' },
      });
      assert.equal(boundDesktop.status, 429);
      assert.equal(unboundDesktop.status, 429);
      assert.deepEqual(boundDesktop.json, unboundDesktop.json);
      assert.match((unboundDesktop.json as ErrorBody).error.message, /HUMAN_VERIFICATION_REQUIRED/);

      const unknown = await api(fixture.app.baseUrl, '/api/v1/auth/sms/send', {
        method: 'POST',
        autoCaptcha: false,
        body: { phone, purpose: 'login', captchaId: 'not-a-real-challenge', captchaAnswer: 'ABCD' },
      });
      assert.equal(unknown.status, 429);
      assert.match((unknown.json as ErrorBody).error.message, /HUMAN_VERIFICATION_EXPIRED/);

      for (let i = 0; i < 25; i += 1) {
        const res = await api(fixture.app.baseUrl, '/api/v1/auth/sms/send', {
          method: 'POST',
          autoCaptcha: false,
          body: { phone: `+86139000051${String(i).padStart(2, '0')}`, purpose: 'login' },
        });
        assert.equal(res.status, 429);
      }
      assert.equal(smsRowCount(fixture.db), 0, 'unverified attempts must not consume the SMS budget');
      assert.equal(fixture.sms.sends.length, 0);
    } finally {
      await stopFixture(fixture);
    }
  });

  test('wrong answers burn attempts to ATTEMPTS_EXCEEDED and block the challenge', async () => {
    const fixture = await startFixture();
    try {
      const phone = '+8613900005004';
      const captcha = insertLoginCaptcha(fixture.db, fixture.app.config, {
        phone,
        code: 'K7M2',
      });
      for (let attempt = 0; attempt < 4; attempt += 1) {
        const res = await api(fixture.app.baseUrl, '/api/v1/auth/sms/send', {
          method: 'POST',
          autoCaptcha: false,
          body: { phone, purpose: 'login', captchaId: captcha.challengeId, captchaAnswer: 'ZZZZ' },
        });
        assert.equal(res.status, 429);
        assert.match((res.json as ErrorBody).error.message, /HUMAN_VERIFICATION_INVALID/);
      }
      const fifth = await api(fixture.app.baseUrl, '/api/v1/auth/sms/send', {
        method: 'POST',
        autoCaptcha: false,
        body: { phone, purpose: 'login', captchaId: captcha.challengeId, captchaAnswer: 'ZZZZ' },
      });
      assert.equal(fifth.status, 429);
      assert.match((fifth.json as ErrorBody).error.message, /HUMAN_VERIFICATION_ATTEMPTS_EXCEEDED/);

      const afterLock = await api(fixture.app.baseUrl, '/api/v1/auth/sms/send', {
        method: 'POST',
        autoCaptcha: false,
        body: { phone, purpose: 'login', captchaId: captcha.challengeId, captchaAnswer: captcha.code },
      });
      assert.equal(afterLock.status, 429);
      assert.match((afterLock.json as ErrorBody).error.message, /HUMAN_VERIFICATION_ATTEMPTS_EXCEEDED/);
      assert.equal(smsRowCount(fixture.db), 0);
      assert.equal(fixture.sms.sends.length, 0);
    } finally {
      await stopFixture(fixture);
    }
  });

  test('a correct answer sends once; replay and expiry are refused', async () => {
    const fixture = await startFixture();
    try {
      const phone = '+8613900005005';
      const captcha = insertLoginCaptcha(fixture.db, fixture.app.config, {
        phone,
        code: 'K7M2',
      });
      const body = {
        phone,
        purpose: 'login',
        captchaId: captcha.challengeId,
        captchaAnswer: ' k7-m2 ',
      };
      const first = await api(fixture.app.baseUrl, '/api/v1/auth/sms/send', {
        method: 'POST',
        autoCaptcha: false,
        body,
      });
      assert.equal(first.status, 200);
      assert.deepEqual(first.json, { resendAfterSec: 60 });
      assert.equal(fixture.sms.sends.length, 1);
      assert.equal(fixture.sms.sends[0]!.purpose, 'login');
      assert.equal(smsRowCount(fixture.db), 1);
      const row = fixture.db
        .prepare('SELECT consumed_at FROM human_challenges WHERE id = ?')
        .get(captcha.challengeId) as { consumed_at: number | null };
      assert.notEqual(row.consumed_at, null);

      const replay = await api(fixture.app.baseUrl, '/api/v1/auth/sms/send', {
        method: 'POST',
        autoCaptcha: false,
        body,
      });
      assert.equal(replay.status, 429);
      assert.match((replay.json as ErrorBody).error.message, /HUMAN_VERIFICATION_EXPIRED/);
      assert.equal(fixture.sms.sends.length, 1);
      assert.equal(smsRowCount(fixture.db), 1);

      const expired = insertLoginCaptcha(fixture.db, fixture.app.config, {
        phone,
        expiresAt: Date.now() - 1,
      });
      const expiredRes = await api(fixture.app.baseUrl, '/api/v1/auth/sms/send', {
        method: 'POST',
        autoCaptcha: false,
        body: {
          phone,
          purpose: 'login',
          captchaId: expired.challengeId,
          captchaAnswer: expired.code,
        },
      });
      assert.equal(expiredRes.status, 429);
      assert.match((expiredRes.json as ErrorBody).error.message, /HUMAN_VERIFICATION_EXPIRED/);
      assert.equal(fixture.sms.sends.length, 1);
    } finally {
      await stopFixture(fixture);
    }
  });

  test('challenge is bound to phone and client IP and is rate-limited per IP', async () => {
    const fixture = await startFixture();
    try {
      const phoneA = '+8613900005006';
      const phoneB = '+8613900005007';
      const captchaA = insertLoginCaptcha(fixture.db, fixture.app.config, { phone: phoneA });
      const wrongPhone = await api(fixture.app.baseUrl, '/api/v1/auth/sms/send', {
        method: 'POST',
        autoCaptcha: false,
        body: { phone: phoneB, purpose: 'login', captchaId: captchaA.challengeId, captchaAnswer: captchaA.code },
      });
      assert.equal(wrongPhone.status, 429);
      assert.match((wrongPhone.json as ErrorBody).error.message, /HUMAN_VERIFICATION_INVALID/);

      const captchaIp = insertLoginCaptcha(fixture.db, fixture.app.config, { phone: phoneA });
      const wrongIp = await api(fixture.app.baseUrl, '/api/v1/auth/sms/send', {
        method: 'POST',
        autoCaptcha: false,
        headers: { 'x-forwarded-for': '203.0.113.77' },
        body: { phone: phoneA, purpose: 'login', captchaId: captchaIp.challengeId, captchaAnswer: captchaIp.code },
      });
      assert.equal(wrongIp.status, 429);
      assert.match((wrongIp.json as ErrorBody).error.message, /HUMAN_VERIFICATION_INVALID/);
      assert.equal(smsRowCount(fixture.db), 0);
      assert.equal(fixture.sms.sends.length, 0);

      const headers = { 'x-forwarded-for': '198.51.100.77' };
      for (let i = 0; i < CAPTCHA_MAX_ISSUES_PER_IP; i += 1) {
        const res = await api(fixture.app.baseUrl, '/api/v1/auth/sms/captcha', {
          method: 'POST',
          headers,
          body: { phone: `+86139000052${String(i).padStart(2, '0')}` },
        });
        assert.equal(res.status, 200);
      }
      const limited = await api(fixture.app.baseUrl, '/api/v1/auth/sms/captcha', {
        method: 'POST',
        headers,
        body: { phone: '+8613900005299' },
      });
      assert.equal(limited.status, 429);
      assert.match((limited.json as ErrorBody).error.message, /HUMAN_VERIFICATION_RATE_LIMITED/);
    } finally {
      await stopFixture(fixture);
    }
  });

  test('desktop login for an unknown phone keeps returning 200 with no SMS after a valid challenge', async () => {
    const fixture = await startFixture();
    try {
      const phone = '+8613900005008';
      const captcha = insertLoginCaptcha(fixture.db, fixture.app.config, { phone });
      const res = await api(fixture.app.baseUrl, '/api/v1/auth/sms/send', {
        method: 'POST',
        autoCaptcha: false,
        body: {
          phone,
          purpose: 'login',
          mode: 'desktop',
          captchaId: captcha.challengeId,
          captchaAnswer: captcha.code,
        },
      });
      assert.equal(res.status, 200);
      assert.deepEqual(res.json, { resendAfterSec: 60 });
      assert.equal(smsRowCount(fixture.db), 0);
      assert.equal(fixture.sms.sends.length, 0);
    } finally {
      await stopFixture(fixture);
    }
  });
});
