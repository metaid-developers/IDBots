import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import type Database from 'better-sqlite3';
import { FakeDocker } from './fake-docker/index.mjs';
import { api, freshDb, insertInvite, sessionCookieFrom, startTestApp, type TestApp } from './helpers.js';
import { TenantPoller } from '../src/services/poller.js';
import type { SmsProvider } from '../src/sms.js';

/**
 * A real-provider stand-in (aliyun mode) that fails the test if a demo-listed
 * number ever reaches it — under the review-demo rules it must be skipped.
 */
class ThrowingSmsProvider implements SmsProvider {
  readonly mode = 'aliyun';
  async send(): Promise<void> {
    throw new Error('real SMS provider must never be called for demo-listed numbers');
  }
}

describe('review demo OTP on a real SMS provider (CP_FAKE_SMS_NUMBERS under aliyun mode)', () => {
  let db: Database.Database;
  let fake: FakeDocker;
  let app: TestApp;
  let poller: TenantPoller;
  let cpBase: string;

  before(async () => {
    db = freshDb();
    fake = new FakeDocker();
    await fake.listen(0);
    app = await startTestApp({
      db,
      dockerUrl: fake.url(),
      fakeSmsNumbers: ['+8613900009101'],
      smsProvider: new ThrowingSmsProvider(),
    });
    cpBase = app.baseUrl;
    poller = new TenantPoller(app.app, { tickFastMs: 50, tickSlowMs: 100 });
    poller.start();
  });

  after(async () => {
    // sms/verify kicks tenant provisioning as a fire-and-forget promise; wait
    // for it to reach a terminal state so teardown never races the DB close.
    const deadline = Date.now() + 5000;
    for (;;) {
      const rows = db.prepare('SELECT status FROM tenants').all() as Array<{ status: string }>;
      const settled = rows.length > 0 && rows.every((r) => r.status === 'ready' || r.status === 'failed');
      if (settled || Date.now() > deadline) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    await poller.stop();
    await app.close();
    await fake.close();
    db.close();
  });

  test('listed demo number gets the fixed 246810 code without touching the provider', async () => {
    insertInvite(db, { code: 'DEMO-1', maxUses: 5, now: Date.now() });
    const send = await api(cpBase, '/api/v1/auth/sms/send', {
      method: 'POST',
      body: { phone: '+8613900009101', purpose: 'login' },
    });
    assert.equal(send.status, 200);
    const verify = await api(cpBase, '/api/v1/auth/sms/verify', {
      method: 'POST',
      body: { phone: '+8613900009101', code: '246810', inviteCode: 'DEMO-1' },
    });
    assert.equal(verify.status, 200);
    assert.ok(sessionCookieFrom(verify.setCookie));
  });

  test('unlisted numbers still surface the real-provider send failure as 502', async () => {
    const send = await api(cpBase, '/api/v1/auth/sms/send', {
      method: 'POST',
      body: { phone: '+8618600000002', purpose: 'login' },
    });
    assert.equal(send.status, 502);
  });
});
