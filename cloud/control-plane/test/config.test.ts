import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  ConfigError,
  assertFakeSmsOriginAllowed,
  isPredictableTestNumber,
  loadConfig,
  resolveDefaultLoginBundleDir,
  resolveDefaultMobileAppBundleDir,
  resolveMobileAppBundleDir,
} from '../src/config.js';

const PRODUCTION_ORIGIN = 'https://app.idbots.world/';
const LOCAL_ORIGIN = 'http://127.0.0.1:8080/';

/** Minimal complete env (REQ-B required keys) for loadConfig-level tests. */
function baseEnv(overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    CP_PUBLIC_ORIGIN: LOCAL_ORIGIN,
    CP_LISTEN: '127.0.0.1:8080',
    CP_METRICS_LISTEN: '127.0.0.1:9100',
    CP_DB_PATH: '/tmp/test-cp.sqlite',
    CP_MASTER_KEY: Buffer.alloc(32, 7).toString('base64'),
    CP_DOCKER_URL: 'http://127.0.0.1:2375',
    CP_TENANT_IMAGE: 'fake-tenant:test',
    CP_TENANT_NETWORK: 'idbots-test',
    CP_SMS_MODE: 'fake',
    CP_FAKE_SMS_NUMBERS: '+8613900000100',
    ...overrides,
  };
}

describe('push provider configuration', () => {
  test('disabled is the safe default and fake cannot run on a production origin', () => {
    const config = loadConfig(baseEnv());
    assert.equal(config.push.provider, 'disabled');
    assert.throws(
      () => loadConfig(baseEnv({
        CP_PUBLIC_ORIGIN: PRODUCTION_ORIGIN,
        CP_SMS_MODE: 'disabled',
        CP_FAKE_SMS_NUMBERS: '',
        CP_PUSH_PROVIDER: 'fake',
      })),
      /CP_PUSH_PROVIDER=fake is only allowed/,
    );
  });

  test('fake is allowed in local and staging tests, while FCM requires a service account', () => {
    assert.equal(loadConfig(baseEnv({ CP_PUSH_PROVIDER: 'fake' })).push.provider, 'fake');
    assert.equal(
      loadConfig(baseEnv({
        CP_PUBLIC_ORIGIN: 'https://staging.idbots.world',
        CP_SMS_MODE: 'disabled',
        CP_FAKE_SMS_NUMBERS: '',
        CP_PUSH_PROVIDER: 'fake',
      })).push.provider,
      'fake',
    );
    assert.throws(() => loadConfig(baseEnv({ CP_PUSH_PROVIDER: 'fcm' })), /CP_FCM_SERVICE_ACCOUNT_JSON is required/);
  });
});

describe('assertFakeSmsOriginAllowed (no override exists)', () => {
  test('allows loopback, private, link-local and single-label origins in fake mode', () => {
    for (const origin of [
      'http://localhost:5173/',
      'http://127.0.0.1:8080/',
      'http://127.9.9.9:8080/',
      'http://[::1]:8080/',
      'http://10.1.2.3:8080/',
      'http://172.16.0.5:8080/',
      'http://192.168.1.9:8080/',
      'http://169.254.169.254:8080/',
      'http://control-plane:8080/',
      'http://cp.internal:8080/',
    ]) {
      assertFakeSmsOriginAllowed(new URL(origin), 'fake');
    }
  });

  test('refuses staging, production and public-IP origins in fake mode', () => {
    for (const origin of [
      'https://staging.idbots.world/',
      'https://staging.example.com/',
      PRODUCTION_ORIGIN,
      'http://47.83.131.56:8080/',
      'https://app.example.com/',
    ]) {
      assert.throws(
        () => assertFakeSmsOriginAllowed(new URL(origin), 'fake'),
        (error: unknown) => {
          assert.ok(error instanceof ConfigError);
          assert.match(error.message, /CP_SMS_MODE=fake is refused on a public origin/);
          return true;
        },
      );
    }
  });

  test('never restricts aliyun or disabled mode', () => {
    assertFakeSmsOriginAllowed(new URL(PRODUCTION_ORIGIN), 'aliyun');
    assertFakeSmsOriginAllowed(new URL(PRODUCTION_ORIGIN), 'disabled');
  });
});

describe('fixed verification codes on a public origin', () => {
  test('loadConfig refuses fake mode on a public origin', () => {
    assert.throws(
      () => loadConfig(baseEnv({ CP_PUBLIC_ORIGIN: PRODUCTION_ORIGIN })),
      (error: unknown) => {
        assert.ok(error instanceof ConfigError);
        assert.match(error.message, /CP_SMS_MODE=fake is refused on a public origin/);
        return true;
      },
    );
  });

  test('loadConfig refuses any CP_FAKE_SMS_NUMBERS on a public origin, even under aliyun', () => {
    const aliyun = {
      CP_PUBLIC_ORIGIN: PRODUCTION_ORIGIN,
      CP_SMS_MODE: 'aliyun',
      CP_SMS_ACCESS_KEY_ID: 'id',
      CP_SMS_ACCESS_KEY_SECRET: 'secret',
      CP_SMS_SIGN_NAME: 'sign',
      CP_SMS_TEMPLATE_LOGIN: 'SMS_1',
      CP_FAKE_SMS_NUMBERS: '+8613900000000',
    };
    assert.throws(
      () => loadConfig(baseEnv(aliyun)),
      (error: unknown) => {
        assert.ok(error instanceof ConfigError);
        assert.match(error.message, /CP_FAKE_SMS_NUMBERS is refused on a public origin/);
        assert.match(error.message, /predictable test numbers/);
        return true;
      },
    );
    // The same public origin loads once the list is gone.
    assert.equal(loadConfig(baseEnv({ ...aliyun, CP_FAKE_SMS_NUMBERS: '' })).smsMode, 'aliyun');
  });

  test('an isolated origin may still list fixture numbers', () => {
    assert.deepEqual(loadConfig(baseEnv()).fakeSmsNumbers, ['+8613900000100']);
  });

  test('CP_SMS_FAKE_ORIGIN_EXPLICIT is no longer accepted', () => {
    for (const value of ['true', '1', 'false', 'yes']) {
      assert.throws(
        () => loadConfig(baseEnv({ CP_SMS_FAKE_ORIGIN_EXPLICIT: value })),
        (error: unknown) => {
          assert.ok(error instanceof ConfigError);
          assert.match(error.message, /CP_SMS_FAKE_ORIGIN_EXPLICIT is no longer supported/);
          return true;
        },
      );
    }
  });

  test('CP_SMS_MODE=disabled needs no credentials and refuses a fake-number list', () => {
    const config = loadConfig(baseEnv({
      CP_PUBLIC_ORIGIN: PRODUCTION_ORIGIN,
      CP_SMS_MODE: 'disabled',
      CP_FAKE_SMS_NUMBERS: '',
    }));
    assert.equal(config.smsMode, 'disabled');
    assert.throws(
      () => loadConfig(baseEnv({ CP_SMS_MODE: 'disabled' })),
      /CP_FAKE_SMS_NUMBERS is not allowed with CP_SMS_MODE=disabled/,
    );
  });
});

describe('isPredictableTestNumber', () => {
  test('flags the 139-0000-xxxx block and runs of repeated digits', () => {
    assert.equal(isPredictableTestNumber('+8613900000000'), true);
    assert.equal(isPredictableTestNumber('+8613900000015'), true);
    assert.equal(isPredictableTestNumber('+8613900000100'), true);
    assert.equal(isPredictableTestNumber('+8613888888888'), true);
    assert.equal(isPredictableTestNumber('+8613800138000'), false);
    assert.equal(isPredictableTestNumber('+14155550123'), false);
  });
});
describe('staging upstream isolation', () => {
  const stagingBase = {
    CP_ENVIRONMENT: 'staging',
    CP_PUBLIC_ORIGIN: 'https://staging.idbots.world',
    CP_SMS_MODE: 'disabled',
    CP_FAKE_SMS_NUMBERS: '',
  };

  test('staging refuses the production invite service', () => {
    assert.throws(
      () => loadConfig(baseEnv({
        ...stagingBase,
        CP_INVITE_SERVICE_URL: 'https://www.metaso.network/assist-open-api',
        CP_INVITE_API_TOKEN: 'token',
      })),
      /CP_INVITE_SERVICE_URL points at the production upstream/,
    );
  });

  test('staging refuses a production tenant upstream and any unlisted public host', () => {
    assert.throws(
      () => loadConfig(baseEnv({
        ...stagingBase,
        CP_TENANT_ENV_IDBOTS_METASO_API_BASE: 'https://www.metaso.network/assist-open-api',
      })),
      /CP_TENANT_ENV_IDBOTS_METASO_API_BASE points at the production upstream/,
    );
    assert.throws(
      () => loadConfig(baseEnv({
        ...stagingBase,
        CP_TENANT_ENV_IDBOTS_METASO_API_BASE: 'https://sandbox.example.com/api',
      })),
      /only internal addresses and hosts listed in CP_STAGING_ALLOWED_UPSTREAM_HOSTS/,
    );
  });

  test('staging allows internal stubs and allowlisted sandboxes', () => {
    const config = loadConfig(baseEnv({
      ...stagingBase,
      CP_TENANT_ENV_IDBOTS_METASO_API_BASE: 'http://metaso-stub:8080',
      CP_TENANT_ENV_IDBOTS_CONTROL_PLANE_URL: 'http://172.30.0.2:8080',
      CP_INVITE_SERVICE_URL: 'https://sandbox.example.com/assist-open-api',
      CP_INVITE_API_TOKEN: 'staging-token',
      CP_STAGING_ALLOWED_UPSTREAM_HOSTS: 'sandbox.example.com',
    }));
    assert.equal(config.inviteService.baseUrl, 'https://sandbox.example.com/assist-open-api');
    assert.equal(config.tenantEnv.IDBOTS_METASO_API_BASE, 'http://metaso-stub:8080');
  });

  test('production keeps the production upstream', () => {
    const config = loadConfig(baseEnv({
      CP_PUBLIC_ORIGIN: PRODUCTION_ORIGIN,
      CP_SMS_MODE: 'disabled',
      CP_FAKE_SMS_NUMBERS: '',
      CP_ENVIRONMENT: 'production',
      CP_INVITE_SERVICE_URL: 'https://www.metaso.network/assist-open-api',
      CP_INVITE_API_TOKEN: 'token',
    }));
    assert.equal(config.inviteService.baseUrl, 'https://www.metaso.network/assist-open-api');
  });
});

describe('CP_DAILY_SIGNUP_CAP configuration', () => {
  test('defaults to null when unset or empty, and parses non-negative integers', () => {
    assert.equal(loadConfig(baseEnv()).dailySignupCap, null);
    assert.equal(
      loadConfig(baseEnv({ CP_DAILY_SIGNUP_CAP: '' })).dailySignupCap,
      null,
    );
    assert.equal(
      loadConfig(baseEnv({ CP_DAILY_SIGNUP_CAP: '10' })).dailySignupCap,
      10,
    );
    assert.equal(
      loadConfig(baseEnv({ CP_DAILY_SIGNUP_CAP: '0' })).dailySignupCap,
      0,
    );
  });

  test('rejects negative or non-integer values', () => {
    for (const bad of ['-1', '1.5', 'ten']) {
      assert.throws(
        () => loadConfig(baseEnv({ CP_DAILY_SIGNUP_CAP: bad })),
        (error: unknown) => {
          assert.ok(error instanceof ConfigError);
          assert.match(error.message, /CP_DAILY_SIGNUP_CAP must be a non-negative integer/);
          return true;
        },
      );
    }
  });
});

describe('resolveDefaultLoginBundleDir', () => {
  test('prefers packaged dist-mobile-login next to packageRoot (Docker image layout) over repo root and placeholder', () => {
    const tmp = mkdtempSync(path.join(tmpdir(), 'cp-login-dir-'));
    try {
      const fakePkgRoot = path.join(tmp, 'a', 'b', 'app');
      const packaged = path.join(fakePkgRoot, 'dist-mobile-login');
      const repoRootBundle = path.resolve(fakePkgRoot, '..', '..', 'dist-mobile-login');
      mkdirSync(repoRootBundle, { recursive: true });
      mkdirSync(fakePkgRoot, { recursive: true });
      // Without packaged dist-mobile-login, falls back to repo-root dist-mobile-login.
      assert.equal(resolveDefaultLoginBundleDir(fakePkgRoot), repoRootBundle);
      // With packaged dist-mobile-login (Docker COPY dist-mobile-login/ ./dist-mobile-login/), prefers it first.
      mkdirSync(packaged, { recursive: true });
      assert.equal(resolveDefaultLoginBundleDir(fakePkgRoot), packaged);
    } finally {
      try {
        rmSync(tmp, { recursive: true, force: true });
      } catch {
        // best-effort cleanup
      }
    }
  });
});

describe('resolveMobileAppBundleDir', () => {
  test('prefers packaged dist-mobile next to packageRoot and falls back when override lacks index.html', () => {
    const tmp = mkdtempSync(path.join(tmpdir(), 'cp-mobile-app-dir-'));
    try {
      const fakePkgRoot = path.join(tmp, 'a', 'b', 'app');
      const packaged = path.join(fakePkgRoot, 'dist-mobile');
      const repoRootBundle = path.resolve(fakePkgRoot, '..', '..', 'dist-mobile');
      const emptyOverride = path.join(tmp, 'empty-override');
      const validOverride = path.join(tmp, 'valid-override');

      mkdirSync(fakePkgRoot, { recursive: true });
      mkdirSync(repoRootBundle, { recursive: true });
      mkdirSync(emptyOverride, { recursive: true });
      mkdirSync(validOverride, { recursive: true });

      // Empty directories without index.html are ignored.
      assert.equal(resolveDefaultMobileAppBundleDir(fakePkgRoot), null);

      writeFileSync(path.join(repoRootBundle, 'index.html'), '<html>repo</html>', 'utf8');
      assert.equal(resolveDefaultMobileAppBundleDir(fakePkgRoot), repoRootBundle);

      // Packaged dist-mobile (Docker COPY dist-mobile/ ./dist-mobile/) wins over repo root.
      mkdirSync(packaged, { recursive: true });
      writeFileSync(path.join(packaged, 'index.html'), '<html>packaged</html>', 'utf8');
      assert.equal(resolveDefaultMobileAppBundleDir(fakePkgRoot), packaged);

      // An explicit override pointing to an empty or missing host bind-mount falls back to packaged.
      assert.equal(resolveMobileAppBundleDir(emptyOverride, fakePkgRoot), packaged);
      assert.equal(resolveMobileAppBundleDir(path.join(tmp, 'missing-dir'), fakePkgRoot), packaged);

      // An explicit override containing a real bundle wins.
      writeFileSync(path.join(validOverride, 'index.html'), '<html>override</html>', 'utf8');
      assert.equal(resolveMobileAppBundleDir(validOverride, fakePkgRoot), validOverride);
    } finally {
      try {
        rmSync(tmp, { recursive: true, force: true });
      } catch {
        // best-effort cleanup
      }
    }
  });

  test('control-plane Dockerfile bundles both dist-mobile-login and dist-mobile', () => {
    const dockerfilePath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'Dockerfile');
    const dockerfile = readFileSync(dockerfilePath, 'utf8');
    assert.match(dockerfile, /^COPY\s+dist-mobile-login\/\s+\.\/dist-mobile-login\/$/m);
    assert.match(dockerfile, /^COPY\s+dist-mobile\/\s+\.\/dist-mobile\/$/m);
  });
});
