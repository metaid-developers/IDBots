import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, verify as cryptoVerify } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/config.js';
import { ApnsPushProvider, JpushPushProvider, PushProviderError, type AgentPushEvent, type ApnsTransportResponse } from '../src/services/pushProviders.js';
import { PushDeliveryService } from '../src/services/pushDelivery.js';
import { freshDb, MASTER_KEY, startTestApp, seedUserAndTenant, api } from './helpers.js';
import { sha256Hex } from '../src/crypto.js';

const event: AgentPushEvent = {
  eventId: 'event-1',
  type: 'work.completed',
  category: 'work',
  title: 'Done',
  body: 'Open the result',
  priority: 'high',
};

function env(overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    CP_PUBLIC_ORIGIN: 'https://app.idbots.world/',
    CP_LISTEN: '127.0.0.1:8080',
    CP_METRICS_LISTEN: '127.0.0.1:9100',
    CP_DB_PATH: '/tmp/test-cp.sqlite',
    CP_MASTER_KEY: MASTER_KEY.toString('base64'),
    CP_DOCKER_URL: 'http://127.0.0.1:2375',
    CP_TENANT_IMAGE: 'fake-tenant:test',
    CP_TENANT_NETWORK: 'idbots-test',
    CP_SMS_MODE: 'fake',
    CP_SMS_FAKE_ORIGIN_EXPLICIT: 'true',
    CP_FAKE_SMS_NUMBERS: '+8613900000100',
    ...overrides,
  };
}

function apnsCreds() {
  const pair = generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  return {
    privateKey: pair.privateKey,
    publicKey: pair.publicKey,
    env: {
      CP_APNS_TEAM_ID: 'TEAM123456',
      CP_APNS_KEY_ID: 'KEY1234567',
      CP_APNS_PRIVATE_KEY: pair.privateKey,
    },
  };
}

test('push config parses provider lists, legacy single provider, and required credentials', (t) => {
  const apns = apnsCreds();
  const loaded = loadConfig(env({
    CP_PUSH_PROVIDERS: 'apns,jpush',
    ...apns.env,
    CP_JPUSH_APP_KEY: 'app-key',
    CP_JPUSH_MASTER_SECRET: 'master-secret',
  }));
  assert.deepEqual(loaded.push.providers, ['apns', 'jpush']);
  assert.equal(loaded.push.provider, 'apns');
  assert.equal(loaded.push.apns?.bundleId, 'com.idbots.world');
  assert.equal(loaded.push.apns?.production, true);
  assert.equal(loaded.push.jpush?.appKey, 'app-key');

  const legacy = loadConfig(env({ CP_PUSH_PROVIDER: 'jpush', CP_JPUSH_APP_KEY: 'a', CP_JPUSH_MASTER_SECRET: 's' }));
  assert.deepEqual(legacy.push.providers, ['jpush']);
  assert.equal(legacy.push.provider, 'jpush');
  assert.deepEqual(loadConfig(env({ CP_PUSH_PROVIDERS: '', CP_PUSH_PROVIDER: 'jpush' })).push.providers, [], 'an explicitly empty provider list does not fall back to the legacy variable');

  assert.throws(() => loadConfig(env({ CP_PUSH_PROVIDERS: 'apns' })), /CP_APNS_TEAM_ID/);
  assert.throws(() => loadConfig(env({ CP_PUSH_PROVIDERS: 'jpush' })), /CP_JPUSH_APP_KEY/);
  assert.throws(() => loadConfig(env({ CP_PUSH_PROVIDERS: 'bogus' })), /CP_PUSH_PROVIDERS/);
  assert.throws(() => loadConfig(env({ CP_PUSH_PROVIDERS: 'fake' })), /CP_PUSH_PROVIDER=fake is only allowed/);

  const dir = mkdtempSync(path.join(tmpdir(), 'cp-apns-key-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const keyPath = path.join(dir, 'key.p8');
  writeFileSync(keyPath, `${apns.privateKey}\n`);
  const fileLoaded = loadConfig(env({
    CP_PUSH_PROVIDERS: 'apns',
    CP_APNS_TEAM_ID: 'TEAM123456',
    CP_APNS_KEY_ID: 'KEY1234567',
    CP_APNS_PRIVATE_KEY_FILE: keyPath,
    CP_APNS_ENV: 'sandbox',
    CP_APNS_BUNDLE_ID: 'com.example.app',
  }));
  assert.equal(fileLoaded.push.apns?.privateKey, apns.privateKey.trim());
  assert.equal(fileLoaded.push.apns?.production, false);
  assert.equal(fileLoaded.push.apns?.bundleId, 'com.example.app');
  assert.equal(readFileSync(keyPath, 'utf8').trim(), apns.privateKey.trim());
});

test('APNs provider sends ES256 JWT bearer alerts and maps success and every error class', async () => {
  const creds = apnsCreds();
  const calls: Array<{ host: string; path: string; headers: Record<string, string>; body: string }> = [];
  let status = 200;
  let reason: string | undefined;
  let now = 1_700_000_000_000;
  const provider = new ApnsPushProvider(
    { teamId: 'TEAM123456', keyId: 'KEY1234567', privateKey: creds.privateKey, bundleId: 'com.idbots.world', production: false },
    {
      async send(input) {
        calls.push(input);
        const response: ApnsTransportResponse = {
          status,
          headers: { 'apns-id': 'apns-message-1' },
          json: reason ? { reason } : {},
        };
        return response;
      },
    },
    () => now,
  );

  const first = await provider.send({ token: 'device-token', event });
  assert.equal(first.messageId, 'apns-message-1');
  assert.equal(calls[0].host, 'api.sandbox.push.apple.com');
  assert.equal(calls[0].path, '/3/device/device-token');
  assert.equal(calls[0].headers['apns-topic'], 'com.idbots.world');
  assert.equal(calls[0].headers['apns-push-type'], 'alert');
  assert.equal(calls[0].headers['apns-priority'], '10');
  assert.equal(calls[0].headers['apns-collapse-id'], 'event-1');
  const payload = JSON.parse(calls[0].body) as { aps: Record<string, unknown>; eventId: string; category: string };
  assert.deepEqual(payload.aps.alert, { title: 'Done', body: 'Open the result' });
  assert.equal(payload.aps.sound, 'default');
  assert.equal(payload.aps['thread-id'], 'work');
  assert.equal(payload.eventId, 'event-1');
  assert.equal(payload.category, 'work');

  const jwt = calls[0].headers.authorization.replace(/^bearer /, '');
  const [header64, claims64, signature64] = jwt.split('.');
  assert.deepEqual(JSON.parse(Buffer.from(header64, 'base64url').toString()), { alg: 'ES256', kid: 'KEY1234567' });
  const claims = JSON.parse(Buffer.from(claims64, 'base64url').toString()) as { iss: string; iat: number };
  assert.equal(claims.iss, 'TEAM123456');
  assert.equal(claims.iat, Math.floor(now / 1000));
  assert.equal(cryptoVerify('sha256', Buffer.from(`${header64}.${claims64}`), { key: creds.publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature64, 'base64url')), true);

  await provider.send({ token: 'device-token', event });
  assert.equal(calls[1].headers.authorization, calls[0].headers.authorization, 'JWT is cached inside 50 minutes');
  now += 51 * 60_000;
  await provider.send({ token: 'device-token', event });
  assert.notEqual(calls[2].headers.authorization, calls[0].headers.authorization, 'JWT refreshes after 50 minutes');

  const rejects = async (expected: { invalid?: boolean; retryable?: boolean }) => {
    await assert.rejects(provider.send({ token: 'device-token', event }), (error: unknown) => {
      assert.ok(error instanceof PushProviderError);
      assert.equal(error.invalidToken, expected.invalid ?? false);
      assert.equal(error.retryable, expected.retryable ?? false);
      return true;
    });
  };
  for (const invalidReason of ['BadDeviceToken', 'Unregistered', 'DeviceTokenNotForTopic']) {
    status = 400; reason = invalidReason;
    await rejects({ invalid: true });
  }
  status = 410; reason = 'Unregistered';
  await rejects({ invalid: true });
  for (const authReason of ['ExpiredProviderToken', 'InvalidProviderToken']) {
    status = 403; reason = authReason;
    await rejects({ retryable: true });
  }
  for (const retryStatus of [429, 500, 503]) {
    status = retryStatus; reason = 'InternalServerError';
    await rejects({ retryable: true });
  }
  status = 400; reason = 'BadCollapseId';
  await rejects({});
});

test('JPush provider sends the Android vendor-channel payload and maps errors', async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  let response: Response = Response.json({ msg_id: 'jpush-message-1' });
  const provider = new JpushPushProvider(
    { appKey: 'app-key', masterSecret: 'master-secret' },
    async (url, init) => {
      calls.push({ url: String(url), init });
      return response;
    },
  );
  const sent = await provider.send({ token: 'registration-id', event });
  assert.equal(sent.messageId, 'jpush-message-1');
  assert.equal(calls[0].url, 'https://api.jpush.cn/v3/push');
  const headers = calls[0].init?.headers as Record<string, string>;
  assert.equal(headers.authorization, `Basic ${Buffer.from('app-key:master-secret').toString('base64')}`);
  const body = JSON.parse(String(calls[0].init?.body)) as {
    platform: string;
    audience: unknown;
    notification: { android: { title: string; alert: string; priority: number; extras: unknown } };
    options: { time_to_live: number; third_party_channel: Record<string, { distribution: string }> };
  };
  assert.equal(body.platform, 'android');
  assert.deepEqual(body.audience, { registration_id: ['registration-id'] });
  assert.equal(body.notification.android.title, 'Done');
  assert.equal(body.notification.android.alert, 'Open the result');
  assert.equal(body.notification.android.priority, 1);
  assert.deepEqual(body.notification.android.extras, { eventId: 'event-1', category: 'work' });
  assert.equal(body.options.time_to_live, 86400);
  assert.deepEqual(Object.keys(body.options.third_party_channel).sort(), ['honor', 'huawei', 'oppo', 'vivo', 'xiaomi']);
  assert.equal(body.options.third_party_channel.xiaomi.distribution, 'first_ospush');

  const rejects = async (expected: { invalid?: boolean; retryable?: boolean }) => {
    await assert.rejects(provider.send({ token: 'registration-id', event }), (error: unknown) => {
      assert.ok(error instanceof PushProviderError);
      assert.equal(error.invalidToken, expected.invalid ?? false);
      assert.equal(error.retryable, expected.retryable ?? false);
      return true;
    });
  };
  response = Response.json({ error: { code: 1011, message: 'missing' } }, { status: 200 });
  await rejects({ invalid: true });
  response = Response.json({ error: { code: 1004, message: 'bad auth' } }, { status: 200 });
  await rejects({});
  response = Response.json({ error: { code: 2, message: 'unauthorized' } }, { status: 401 });
  await rejects({});
  response = Response.json({ error: { code: 1030, message: 'internal' } }, { status: 200 });
  await rejects({ retryable: true });
  response = Response.json({ error: { code: 2002, message: 'rate' } }, { status: 429 });
  await rejects({ retryable: true });
  response = Response.json({ error: { code: 2, message: 'server' } }, { status: 500 });
  await rejects({ retryable: true });
});

test('device registration enforces enabled providers and platform compatibility', async (t) => {
  const db = freshDb();
  seedUserAndTenant(db, { userId: 'user-1', phone: '+8613900000100', tenantId: 'tenant-1', status: 'ready' });
  db.prepare('INSERT INTO sessions (token_hash, user_id, created_at, last_seen_at, expires_at) VALUES (?, ?, ?, ?, ?)')
    .run(sha256Hex('session-token'), 'user-1', 1, 1, Date.now() + 60_000);
  const runtime = await startTestApp({ db, dockerUrl: 'http://127.0.0.1:1', pushProvider: 'fake' });
  runtime.app.config.push.providers = ['fake', 'apns', 'jpush'];
  runtime.app.config.push.provider = 'fake';
  t.after(async () => {
    await runtime.close();
    db.close();
  });
  const register = (platform: string, provider: string) => api(runtime.baseUrl, '/api/v1/devices/register', {
    method: 'POST', cookie: 'idb_session=session-token',
    body: { deviceId: `${platform}-${provider}`, installationId: `installation-${platform}-${provider}`, platform, provider, token: `${platform}-${provider}-token` },
  });
  assert.equal((await register('ios', 'apns')).status, 200);
  assert.equal((await register('android', 'jpush')).status, 200);
  assert.equal((await register('android', 'apns')).status, 400);
  assert.equal((await register('ios', 'jpush')).status, 400);
  assert.equal((await register('android', 'fcm')).status, 400, 'fcm is not enabled in the provider list');
  const prefs = await api(runtime.baseUrl, '/api/v1/notification-preferences', { cookie: 'idb_session=session-token' });
  assert.deepEqual((prefs.json as { providers: string[] }).providers, ['fake', 'apns', 'jpush']);

  runtime.app.config.push.providers = [];
  assert.equal((await register('ios', 'apns')).status, 503);
});

test('delivery routes ios to APNs and android to JPush, preserving invalid-token revocation and crossUser iOS filtering', async () => {
  const db = freshDb();
  seedUserAndTenant(db, { userId: 'user-1', phone: '+8613900000100', tenantId: 'tenant-1', status: 'ready' });
  const sent: Array<{ provider: string; token: string }> = [];
  const providerFor = (name: string) => ({
    async send(input: { token: string; event: AgentPushEvent }) {
      sent.push({ provider: name, token: input.token });
      if (input.token === 'bad-ios-token') throw new PushProviderError('APNS_Unregistered', false, true);
      return { messageId: `${name}:1` };
    },
  });
  const config = loadConfig(env({}));
  const push = new PushDeliveryService(db, config, { apns: providerFor('apns'), jpush: providerFor('jpush') });
  push.register('user-1', { deviceId: 'ios-device', installationId: 'ios-install', platform: 'ios', provider: 'apns', token: 'ios-token', appVersion: null, shellVersion: null });
  push.register('user-1', { deviceId: 'android-device', installationId: 'android-install', platform: 'android', provider: 'jpush', token: 'android-token', appVersion: null, shellVersion: null });
  await push.ingest('tenant-1', event);
  assert.deepEqual(sent.slice().sort((a, b) => a.provider.localeCompare(b.provider)), [
    { provider: 'apns', token: 'ios-token' },
    { provider: 'jpush', token: 'android-token' },
  ]);

  const crossUserResult = await push.ingest('tenant-1', { ...event, eventId: 'event-cross', crossUser: true });
  assert.equal(crossUserResult.devices, 1);
  assert.equal(sent.at(-1)?.provider, 'jpush', 'cross-user notifications skip iOS but still reach Android');

  // Re-register under the invalid token path directly through the service.
  push.register('user-1', { deviceId: 'ios-bad-device', installationId: 'ios-bad-install', platform: 'ios', provider: 'apns', token: 'bad-ios-token', appVersion: null, shellVersion: null });
  await push.ingest('tenant-1', { ...event, eventId: 'event-invalid' });
  assert.equal(db.prepare('SELECT enabled FROM user_devices WHERE device_id = ?').get('ios-bad-device').enabled, 0);
  assert.equal(db.prepare("SELECT state FROM push_deliveries WHERE event_id = 'event-invalid' AND device_id = 'ios-bad-device'").get().state, 'invalid');
  db.close();
});
