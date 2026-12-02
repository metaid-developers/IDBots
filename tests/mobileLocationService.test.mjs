import assert from 'node:assert/strict';
import test from 'node:test';
import Module from 'node:module';

const require = Module.createRequire(import.meta.url);
const {
  HostLocationService,
  isPublicIpAddress,
  extractPublicClientIp,
} = require('../dist-electron/main/services/hostLocationService.js');
const {
  MobileLocationService,
} = require('../dist-electron/main/services/mobileLocationService.js');
const {
  currentClientTimeZone,
  getClientTimeZoneOverride,
  normalizeCanonicalTimeZone,
  setClientTimeZoneOverride,
} = require('../dist-electron/main/libs/dshKernel/clientTimeZone.js');

function makeJsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

// ---------------------------------------------------------------------------
// IP validation & X-Forwarded-For extraction
// ---------------------------------------------------------------------------

test('isPublicIpAddress rejects private, loopback, CGNAT, link-local, and ULA ranges', () => {
  for (const priv of [
    '',
    'not-an-ip',
    '127.0.0.1',
    '10.0.0.5',
    '172.16.0.1',
    '172.31.255.254',
    '192.168.1.10',
    '100.64.0.1',
    '169.254.10.20',
    '0.0.0.0',
    '::1',
    'fe80::1',
    'fc00::1',
    'fd12:3456::1',
    '::ffff:10.0.0.8',
    '::ffff:127.0.0.1',
  ]) {
    assert.equal(isPublicIpAddress(priv), false, `expected private/invalid: ${priv}`);
  }

  for (const pub of [
    '116.228.89.1',
    '172.15.255.255',
    '172.32.0.1',
    '8.8.8.8',
    '240e:390:1234::1',
    '::ffff:116.228.89.1',
  ]) {
    assert.equal(isPublicIpAddress(pub), true, `expected public: ${pub}`);
  }
});

test('extractPublicClientIp skips internal proxies and strips IPv4-mapped prefix and ports', () => {
  assert.equal(
    extractPublicClientIp('10.0.0.1, 172.20.0.4, 116.228.89.10:54321, 192.168.1.1'),
    '116.228.89.10',
  );
  assert.equal(
    extractPublicClientIp('::ffff:223.5.5.5'),
    '223.5.5.5',
  );
  assert.equal(
    extractPublicClientIp('10.0.0.2, 172.18.0.5'),
    null,
  );
  assert.equal(
    extractPublicClientIp(['[240e:390:1234::9]:443', '10.0.0.1']),
    '240e:390:1234::9',
  );
});

// ---------------------------------------------------------------------------
// HostLocationService.getCoarseLocationForIp
// ---------------------------------------------------------------------------

test('getCoarseLocationForIp queries ip-api.com primary, caches per (ip, lang), and falls back to ipwho.is', async () => {
  let lang = 'zh';
  let clock = 1_700_000_000_000;
  const seenUrls = [];
  let failPrimary = false;

  const service = new HostLocationService({
    now: () => clock,
    getLanguage: () => lang,
    fetchImpl: async (url) => {
      seenUrls.push(String(url));
      if (String(url).includes('ip-api.com')) {
        if (failPrimary) throw new Error('ip-api unreachable');
        return makeJsonResponse({
          status: 'success',
          country: '中国',
          regionName: '上海市',
          city: '上海市',
          district: '浦东新区',
          lat: 31.2215,
          lon: 121.5444,
          timezone: 'Asia/Shanghai',
        });
      }
      if (String(url).includes('ipwho.is')) {
        return makeJsonResponse({
          success: true,
          country: 'China',
          region: 'Guangdong',
          city: 'Shenzhen',
          latitude: 22.5431,
          longitude: 114.0579,
          timezone: { id: 'Asia/Shanghai' },
        });
      }
      throw new Error(`unexpected url: ${url}`);
    },
  });

  // Rejects private IP without making any network call.
  await assert.rejects(service.getCoarseLocationForIp('10.0.0.1'), /public/i);
  assert.equal(seenUrls.length, 0);

  // Primary lookup succeeds and caches.
  const first = await service.getCoarseLocationForIp('116.228.89.10');
  assert.equal(first.granularity, 'coarse');
  assert.equal(first.source, 'ip');
  assert.equal(first.provider, 'ip-api.com');
  assert.equal(first.city, '上海市');
  assert.equal(first.district, '浦东新区');
  assert.match(first.accuracyNote, /mobile client's public IP/i);
  assert.equal(seenUrls.length, 1);
  assert.match(seenUrls[0], /lang=zh-CN/);

  // Cache hit within TTL.
  const second = await service.getCoarseLocationForIp('116.228.89.10');
  assert.equal(second.city, '上海市');
  assert.equal(seenUrls.length, 1);

  // Primary failure falls back to ipwho.is on another IP.
  failPrimary = true;
  lang = 'en';
  const fallback = await service.getCoarseLocationForIp('183.14.132.10');
  assert.equal(fallback.provider, 'ipwho.is');
  assert.equal(fallback.city, 'Shenzhen');
  assert.equal(fallback.timezone, 'Asia/Shanghai');
  assert.equal(seenUrls.length, 3);
});

// ---------------------------------------------------------------------------
// clientTimeZone override
// ---------------------------------------------------------------------------

test('clientTimeZone override accepts canonical IANA names, ignores invalid ones, and clears cleanly', (t) => {
  t.after(() => setClientTimeZoneOverride(null));
  assert.equal(normalizeCanonicalTimeZone('Asia/Shanghai'), 'Asia/Shanghai');
  assert.equal(normalizeCanonicalTimeZone('Not/A_Zone'), undefined);
  assert.equal(normalizeCanonicalTimeZone('CST'), undefined);

  setClientTimeZoneOverride('Asia/Tokyo');
  assert.equal(getClientTimeZoneOverride(), 'Asia/Tokyo');
  assert.equal(currentClientTimeZone(), 'Asia/Tokyo');

  // Invalid override does not clobber existing canonical override.
  assert.equal(setClientTimeZoneOverride('INVALID'), undefined);
  assert.equal(currentClientTimeZone(), 'Asia/Tokyo');

  // Clearing restores system zone.
  setClientTimeZoneOverride(null);
  assert.equal(getClientTimeZoneOverride(), undefined);
});

// ---------------------------------------------------------------------------
// MobileLocationService end-to-end resolution & persistence
// ---------------------------------------------------------------------------

function createMockHostLocation({
  city = '上海市',
  region = '上海市',
  district = '徐汇区',
  ipCity = '广州市',
  failIp = false,
} = {}) {
  const calls = { reverse: [], ip: [] };
  return {
    calls,
    async reverseGeocode(fix) {
      calls.reverse.push(fix);
      return {
        granularity: 'precise',
        source: 'system',
        provider: 'bigdatacloud',
        country: '中国',
        region,
        city,
        district,
        latitude: fix.latitude,
        longitude: fix.longitude,
        timezone: 'Asia/Shanghai',
        accuracyMeters: fix.accuracyMeters ?? undefined,
        accuracyNote: 'OS-reported device location, reverse-geocoded by BigDataCloud.',
        fetchedAt: new Date().toISOString(),
      };
    },
    async getCoarseLocationForIp(ip) {
      calls.ip.push(ip);
      if (failIp) throw new Error('ip lookup failed');
      return {
        granularity: 'coarse',
        source: 'ip',
        provider: 'ip-api.com',
        country: '中国',
        region: '广东省',
        city: ipCity,
        latitude: 23.1291,
        longitude: 113.2644,
        timezone: 'Asia/Shanghai',
        accuracyNote: 'City-level estimate based on the mobile client\'s public IP address.',
        fetchedAt: new Date().toISOString(),
      };
    },
  };
}

test('MobileLocationService prefers fresh phone fix even for coarse granularity (immune to VPN IP)', async () => {
  let clock = 1_700_000_000_000;
  let persisted = null;
  const tzChanges = [];
  const host = createMockHostLocation({ city: '上海市', ipCity: '香港' });

  const service = new MobileLocationService({
    hostLocationService: host,
    readPersisted: () => persisted,
    writePersisted: (s) => { persisted = s; },
    onTimeZoneChange: (tz) => tzChanges.push(tz),
    now: () => clock,
  });

  // Phone connects over a Hong Kong VPN, but reports real Shanghai GPS fix.
  service.recordClientConnect('client-1', '116.228.89.99');
  await service.applyClientUpdate({
    latitude: 31.188,
    longitude: 121.436,
    accuracyMeters: 22,
    capturedAt: clock,
    source: 'native',
    permission: 'granted',
    enabled: true,
    timeZone: 'Asia/Shanghai',
  });

  const coarse = await service.getLocationForAgent('coarse', { interactive: true });
  assert.equal(coarse.granularity, 'coarse');
  assert.equal(coarse.source, 'system');
  assert.equal(coarse.deviceSource, 'mobile-native');
  assert.equal(coarse.city, '上海市');
  assert.equal(coarse.district, '徐汇区');
  assert.equal(host.calls.ip.length, 0, 'must NOT call IP lookup when fresh phone fix exists');
  assert.deepEqual(tzChanges.at(-1), 'Asia/Shanghai');

  // Re-instantiating from persisted state restores timezone and cached place.
  const tzRestored = [];
  const restored = new MobileLocationService({
    hostLocationService: host,
    readPersisted: () => persisted,
    writePersisted: (s) => { persisted = s; },
    onTimeZoneChange: (tz) => tzRestored.push(tz),
    now: () => clock + 60_000,
  });
  assert.deepEqual(tzRestored, ['Asia/Shanghai']);
  const afterRestart = await restored.getLocationForAgent('coarse', { interactive: false });
  assert.equal(afterRestart.city, '上海市');
});

test('MobileLocationService triggers on-demand live pull when no fresh fix exists and client is connected', async () => {
  let clock = 1_700_000_000_000;
  const host = createMockHostLocation({ city: '深圳市', region: '广东省', district: '南山区' });
  const broadcasts = [];

  let service;
  service = new MobileLocationService({
    hostLocationService: host,
    broadcastLocationRequest: (req) => {
      broadcasts.push(req);
      // Simulate the phone responding 10ms later after the user accepts the OS prompt.
      setTimeout(() => {
        void service.handleLiveResponse({
          requestId: req.requestId,
          ok: true,
          latitude: 22.533,
          longitude: 113.936,
          accuracyMeters: 15,
          capturedAt: clock,
          source: 'web',
          permission: 'granted',
          timeZone: 'Asia/Shanghai',
        });
      }, 10);
    },
    now: () => clock,
    livePullTimeoutMs: 2_000,
  });

  service.recordClientConnect('client-1', '183.14.132.10');
  const loc = await service.getLocationForAgent('coarse', { interactive: true });
  assert.equal(broadcasts.length, 1);
  assert.equal(broadcasts[0].granularity, 'coarse');
  assert.equal(loc.city, '深圳市');
  assert.equal(loc.deviceSource, 'mobile-web');
  assert.equal(loc.source, 'system');
  assert.equal(host.calls.ip.length, 0);
});

test('MobileLocationService falls back to stale persisted device fix when phone is offline for scheduled tasks', async () => {
  let clock = 1_700_000_000_000;
  const host = createMockHostLocation({ city: '杭州市', region: '浙江省', district: '西湖区' });
  const broadcasts = [];

  const service = new MobileLocationService({
    hostLocationService: host,
    broadcastLocationRequest: (req) => broadcasts.push(req),
    now: () => clock,
    coarseFreshTtlMs: 30 * 60 * 1000,
    maxPersistedFixAgeMs: 7 * 24 * 60 * 60 * 1000,
  });

  await service.applyClientUpdate({
    latitude: 30.259,
    longitude: 120.130,
    accuracyMeters: 30,
    capturedAt: clock,
    source: 'native',
    permission: 'granted',
    enabled: true,
  });

  // 8 hours later, phone is disconnected (asleep overnight) and a scheduled task runs.
  clock += 8 * 60 * 60 * 1000;
  const loc = await service.getLocationForAgent('coarse', { interactive: false });
  assert.equal(broadcasts.length, 0, 'unattended session must not trigger interactive pull');
  assert.equal(loc.city, '杭州市');
  assert.equal(loc.source, 'system');
  assert.match(loc.accuracyNote, /8 hours ago/i);
});

test('MobileLocationService falls back to mobile client public IP when permission denied, and fails closed without container IP', async () => {
  let clock = 1_700_000_000_000;
  const host = createMockHostLocation({ ipCity: '成都市' });
  const broadcasts = [];

  const service = new MobileLocationService({
    hostLocationService: host,
    broadcastLocationRequest: (req) => broadcasts.push(req),
    now: () => clock,
  });

  // No phone fix, no public client IP -> MUST fail closed (never cloud server IP).
  await assert.rejects(
    service.getLocationForAgent('coarse', { interactive: true }),
    /mobile|location/i,
  );

  // Connect phone with a public IP, user denies geolocation permission.
  service.recordClientConnect('client-1', '125.70.10.20');
  await service.applyClientUpdate({
    enabled: true,
    permission: 'denied',
    source: 'none',
  });

  const loc = await service.getLocationForAgent('coarse', { interactive: true });
  assert.equal(broadcasts.length, 0, 'must not re-prompt once permission is denied');
  assert.equal(loc.source, 'ip');
  assert.equal(loc.city, '成都市');
  assert.deepEqual(host.calls.ip, ['125.70.10.20']);

  // Disabling location access clears cached fix and still fails closed when no IP exists.
  const serviceNoIp = new MobileLocationService({
    hostLocationService: createMockHostLocation({ failIp: true }),
    now: () => clock,
  });
  await serviceNoIp.applyClientUpdate({
    latitude: 31.2,
    longitude: 121.4,
    capturedAt: clock,
    source: 'native',
    permission: 'granted',
    enabled: true,
  });
  await serviceNoIp.applyClientUpdate({ enabled: false, permission: 'granted', source: 'none' });
  assert.equal(serviceNoIp.getPublicStatus().enabled, false);
  assert.equal(serviceNoIp.getPublicStatus().hasDeviceFix, false);
  await assert.rejects(serviceNoIp.getLocationForAgent('coarse', { interactive: true }), /disabled|unavailable|location/i);
});
