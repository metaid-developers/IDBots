import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type Database from 'better-sqlite3';
import { FakeDocker } from './fake-docker/index.mjs';
import {
  api,
  freshDb,
  insertDesktopBindCaptcha,
  startTestApp,
  type TestApp,
} from './helpers.js';
import {
  CAPTCHA_CODE_ALPHABET,
  CAPTCHA_CODE_LENGTH,
  CAPTCHA_MAX_ISSUES_PER_IP,
  generateCaptchaCode,
  normalizeCaptchaAnswer,
} from '../src/humanVerification.js';
import {
  CAPTCHA_IMAGE_HEIGHT,
  CAPTCHA_IMAGE_WIDTH,
  generateCaptchaPng,
} from '../src/captchaImage.js';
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

describe('desktop_bind human verification', () => {
  test('pure helpers: answer normalization, code alphabet and PNG header/dimensions', () => {
    assert.equal(normalizeCaptchaAnswer('  k7-m 2 '), 'K7M2');
    assert.equal(generateCaptchaCode(() => 0), CAPTCHA_CODE_ALPHABET[0]!.repeat(CAPTCHA_CODE_LENGTH));
    const code = generateCaptchaCode();
    assert.equal(code.length, CAPTCHA_CODE_LENGTH);
    assert.ok([...code].every((ch) => CAPTCHA_CODE_ALPHABET.includes(ch)));
    const png = generateCaptchaPng('K7M2', () => 0.42);
    assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    assert.equal(png.readUInt32BE(16), CAPTCHA_IMAGE_WIDTH);
    assert.equal(png.readUInt32BE(20), CAPTCHA_IMAGE_HEIGHT);
  });

  test('captcha endpoint returns an opaque PNG challenge without sending SMS', async () => {
    const fixture = await startFixture();
    try {
      const phone = '+8613900004001';
      const res = await api(fixture.app.baseUrl, '/api/v1/desktop/bind/sms/captcha', {
        method: 'POST',
        origin: null,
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
        .prepare('SELECT answer_hash, consumed_at, phone_e164 FROM human_challenges WHERE id = ?')
        .get(body.challengeId) as { answer_hash: string; consumed_at: number | null; phone_e164: string };
      assert.match(row.answer_hash, /^[0-9a-f]{64}$/);
      assert.equal(row.consumed_at, null);
      assert.equal(row.phone_e164, phone);
      assert.equal('answer' in body, false);
      assert.equal('code' in body, false);
      assert.equal(smsRowCount(fixture.db), 0);
      assert.equal(fixture.sms.sends.length, 0);
    } finally {
      await stopFixture(fixture);
    }
  });

  test('operator kill switch refuses captcha issuance before storing a challenge', async () => {
    const fixture = await startFixture();
    fixture.app.config.desktopBindSms.enabled = false;
    try {
      const res = await api(fixture.app.baseUrl, '/api/v1/desktop/bind/sms/captcha', {
        method: 'POST',
        origin: null,
        body: { phone: '+8613900004009' },
      });
      assert.equal(res.status, 429);
      assert.equal((res.json as ErrorBody).error.code, 'RATE_LIMITED');
      assert.match((res.json as ErrorBody).error.message, /SMS_DESKTOP_BIND_DISABLED/);
      const count = fixture.db.prepare('SELECT COUNT(*) AS n FROM human_challenges').get() as { n: number };
      assert.equal(count.n, 0);
    } finally {
      await stopFixture(fixture);
    }
  });

  test('missing, unknown or flooding requests never insert sms_codes or call the provider', async () => {
    const fixture = await startFixture();
    try {
      const phone = '+8613900004002';
      const missing = await api(fixture.app.baseUrl, '/api/v1/desktop/bind/sms/send', {
        method: 'POST',
        origin: null,
        body: { phone },
      });
      assert.equal(missing.status, 429);
      assert.equal((missing.json as ErrorBody).error.code, 'RATE_LIMITED');
      assert.match((missing.json as ErrorBody).error.message, /HUMAN_VERIFICATION_REQUIRED/);

      const unknown = await api(fixture.app.baseUrl, '/api/v1/desktop/bind/sms/send', {
        method: 'POST',
        origin: null,
        body: { phone, captchaId: 'not-a-real-challenge', captchaAnswer: 'ABCD' },
      });
      assert.equal(unknown.status, 429);
      assert.equal((unknown.json as ErrorBody).error.code, 'RATE_LIMITED');
      assert.match((unknown.json as ErrorBody).error.message, /HUMAN_VERIFICATION_EXPIRED/);

      for (let i = 0; i < 25; i += 1) {
        const res = await api(fixture.app.baseUrl, '/api/v1/desktop/bind/sms/send', {
          method: 'POST',
          origin: null,
          body: { phone: `+86139000041${String(i).padStart(2, '0')}` },
        });
        assert.equal(res.status, 429);
      }
      assert.equal(smsRowCount(fixture.db), 0, 'unverified attempts must not consume the SMS budget');
      assert.equal(fixture.sms.sends.length, 0);
    } finally {
      await stopFixture(fixture);
    }
  });

  test('wrong answers burn attempts to ATTEMPTS_EXCEEDED and block even a later correct answer', async () => {
    const fixture = await startFixture();
    try {
      const phone = '+8613900004003';
      const captcha = insertDesktopBindCaptcha(fixture.db, fixture.app.config, {
        phone,
        code: 'K7M2',
      });
      for (let attempt = 0; attempt < 4; attempt += 1) {
        const res = await api(fixture.app.baseUrl, '/api/v1/desktop/bind/sms/send', {
          method: 'POST',
          origin: null,
          body: { phone, captchaId: captcha.challengeId, captchaAnswer: 'ZZZZ' },
        });
        assert.equal(res.status, 429);
        assert.match((res.json as ErrorBody).error.message, /HUMAN_VERIFICATION_INVALID/);
      }
      const fifth = await api(fixture.app.baseUrl, '/api/v1/desktop/bind/sms/send', {
        method: 'POST',
        origin: null,
        body: { phone, captchaId: captcha.challengeId, captchaAnswer: 'ZZZZ' },
      });
      assert.equal(fifth.status, 429);
      assert.match((fifth.json as ErrorBody).error.message, /HUMAN_VERIFICATION_ATTEMPTS_EXCEEDED/);

      const afterLock = await api(fixture.app.baseUrl, '/api/v1/desktop/bind/sms/send', {
        method: 'POST',
        origin: null,
        body: { phone, captchaId: captcha.challengeId, captchaAnswer: captcha.code },
      });
      assert.equal(afterLock.status, 429);
      assert.match((afterLock.json as ErrorBody).error.message, /HUMAN_VERIFICATION_ATTEMPTS_EXCEEDED/);
      assert.equal(smsRowCount(fixture.db), 0);
      assert.equal(fixture.sms.sends.length, 0);
    } finally {
      await stopFixture(fixture);
    }
  });

  test('a correct answer sends exactly once; replaying the challenge is refused as expired', async () => {
    const fixture = await startFixture();
    try {
      const phone = '+8613900004004';
      const captcha = insertDesktopBindCaptcha(fixture.db, fixture.app.config, {
        phone,
        code: 'K7M2',
      });
      const body = { phone, captchaId: captcha.challengeId, captchaAnswer: ' k7-m2 ' };
      const first = await api(fixture.app.baseUrl, '/api/v1/desktop/bind/sms/send', {
        method: 'POST',
        origin: null,
        body,
      });
      assert.equal(first.status, 200);
      assert.deepEqual(first.json, { resendAfterSec: 60 });
      assert.equal(fixture.sms.sends.length, 1);
      assert.equal(fixture.sms.sends[0]!.purpose, 'desktop_bind');
      assert.equal(smsRowCount(fixture.db), 1);
      const row = fixture.db
        .prepare('SELECT consumed_at FROM human_challenges WHERE id = ?')
        .get(captcha.challengeId) as { consumed_at: number | null };
      assert.notEqual(row.consumed_at, null);

      const replay = await api(fixture.app.baseUrl, '/api/v1/desktop/bind/sms/send', {
        method: 'POST',
        origin: null,
        body,
      });
      assert.equal(replay.status, 429);
      assert.match((replay.json as ErrorBody).error.message, /HUMAN_VERIFICATION_EXPIRED/);
      assert.equal(fixture.sms.sends.length, 1);
      assert.equal(smsRowCount(fixture.db), 1);
    } finally {
      await stopFixture(fixture);
    }
  });

  test('challenge is bound to phone and client IP and expires after its TTL', async () => {
    const fixture = await startFixture();
    try {
      const phoneA = '+8613900004005';
      const phoneB = '+8613900004006';
      const captchaA = insertDesktopBindCaptcha(fixture.db, fixture.app.config, { phone: phoneA });
      const wrongPhone = await api(fixture.app.baseUrl, '/api/v1/desktop/bind/sms/send', {
        method: 'POST',
        origin: null,
        body: { phone: phoneB, captchaId: captchaA.challengeId, captchaAnswer: captchaA.code },
      });
      assert.equal(wrongPhone.status, 429);
      assert.match((wrongPhone.json as ErrorBody).error.message, /HUMAN_VERIFICATION_INVALID/);

      const captchaIp = insertDesktopBindCaptcha(fixture.db, fixture.app.config, { phone: phoneA });
      const wrongIp = await api(fixture.app.baseUrl, '/api/v1/desktop/bind/sms/send', {
        method: 'POST',
        origin: null,
        headers: { 'x-forwarded-for': '203.0.113.77' },
        body: { phone: phoneA, captchaId: captchaIp.challengeId, captchaAnswer: captchaIp.code },
      });
      assert.equal(wrongIp.status, 429);
      assert.match((wrongIp.json as ErrorBody).error.message, /HUMAN_VERIFICATION_INVALID/);

      const expired = insertDesktopBindCaptcha(fixture.db, fixture.app.config, {
        phone: phoneA,
        expiresAt: Date.now() - 1,
      });
      const expiredRes = await api(fixture.app.baseUrl, '/api/v1/desktop/bind/sms/send', {
        method: 'POST',
        origin: null,
        body: { phone: phoneA, captchaId: expired.challengeId, captchaAnswer: expired.code },
      });
      assert.equal(expiredRes.status, 429);
      assert.match((expiredRes.json as ErrorBody).error.message, /HUMAN_VERIFICATION_EXPIRED/);

      assert.equal(smsRowCount(fixture.db), 0);
      assert.equal(fixture.sms.sends.length, 0);
    } finally {
      await stopFixture(fixture);
    }
  });

  test('captcha issuance is rate-limited per client IP', async () => {
    const fixture = await startFixture();
    try {
      const headers = { 'x-forwarded-for': '198.51.100.77' };
      for (let i = 0; i < CAPTCHA_MAX_ISSUES_PER_IP; i += 1) {
        const res = await api(fixture.app.baseUrl, '/api/v1/desktop/bind/sms/captcha', {
          method: 'POST',
          origin: null,
          headers,
          body: { phone: `+86139000042${String(i).padStart(2, '0')}` },
        });
        assert.equal(res.status, 200);
      }
      const limited = await api(fixture.app.baseUrl, '/api/v1/desktop/bind/sms/captcha', {
        method: 'POST',
        origin: null,
        headers,
        body: { phone: '+8613900004299' },
      });
      assert.equal(limited.status, 429);
      assert.equal((limited.json as ErrorBody).error.code, 'RATE_LIMITED');
      assert.match((limited.json as ErrorBody).error.message, /HUMAN_VERIFICATION_RATE_LIMITED/);
    } finally {
      await stopFixture(fixture);
    }
  });
});
