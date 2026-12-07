import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  ConfigError,
  assertFakeSmsOriginAllowed,
  loadConfig,
  resolveDefaultLoginBundleDir,
  resolveDefaultMobileAppBundleDir,
  resolveMobileAppBundleDir,
} from '../src/config.js';

const PRODUCTION_ORIGIN = 'https://app.idbots.world/';

/** Minimal complete env (REQ-B required keys) for loadConfig-level tests. */
function baseEnv(overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    CP_PUBLIC_ORIGIN: PRODUCTION_ORIGIN,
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
    const config = loadConfig(baseEnv({ CP_SMS_FAKE_ORIGIN_EXPLICIT: 'true' }));
    assert.equal(config.push.provider, 'disabled');
    assert.throws(() => loadConfig(baseEnv({ CP_SMS_FAKE_ORIGIN_EXPLICIT: 'true', CP_PUSH_PROVIDER: 'fake' })), /CP_PUSH_PROVIDER=fake is only allowed/);
  });

  test('fake is allowed in local and staging tests, while FCM requires a service account', () => {
    assert.equal(loadConfig(baseEnv({ CP_SMS_FAKE_ORIGIN_EXPLICIT: 'true', CP_PUBLIC_ORIGIN: 'http://127.0.0.1:8080', CP_PUSH_PROVIDER: 'fake' })).push.provider, 'fake');
    assert.equal(loadConfig(baseEnv({ CP_SMS_FAKE_ORIGIN_EXPLICIT: 'true', CP_PUBLIC_ORIGIN: 'https://staging.idbots.world', CP_PUSH_PROVIDER: 'fake' })).push.provider, 'fake');
    assert.throws(() => loadConfig(baseEnv({ CP_SMS_FAKE_ORIGIN_EXPLICIT: 'true', CP_PUSH_PROVIDER: 'fcm' })), /CP_FCM_SERVICE_ACCOUNT_JSON is required/);
  });
});

describe('assertFakeSmsOriginAllowed (default, no explicit flag)', () => {
  test('allows localhost, 127.0.0.1 and [::1] origins in fake mode', () => {
    for (const origin of ['http://localhost:5173/', 'http://127.0.0.1:8080/', 'http://[::1]:8080/']) {
      assertFakeSmsOriginAllowed(new URL(origin), 'fake');
    }
  });

  test('allows *.staging origins in fake mode', () => {
    assertFakeSmsOriginAllowed(new URL('https://staging.example.com/'), 'fake');
  });

  test('refuses a production origin in fake mode', () => {
    assert.throws(
      () => assertFakeSmsOriginAllowed(new URL(PRODUCTION_ORIGIN), 'fake'),
      (error: unknown) => {
        assert.ok(error instanceof ConfigError);
        assert.match(error.message, /CP_SMS_MODE=fake is only allowed/);
        return true;
      },
    );
  });

  test('never restricts aliyun mode regardless of origin', () => {
    assertFakeSmsOriginAllowed(new URL(PRODUCTION_ORIGIN), 'aliyun');
  });
});

describe('assertFakeSmsOriginAllowed with CP_SMS_FAKE_ORIGIN_EXPLICIT=true', () => {
  test('allows any origin in fake mode when the flag is explicitly on', () => {
    assertFakeSmsOriginAllowed(new URL(PRODUCTION_ORIGIN), 'fake', true);
  });

  test('staging and localhost remain allowed with the flag on (no behavior change)', () => {
    assertFakeSmsOriginAllowed(new URL('https://staging.example.com/'), 'fake', true);
    assertFakeSmsOriginAllowed(new URL('http://localhost:5173/'), 'fake', true);
  });
});

describe('loadConfig env plumbing for CP_SMS_FAKE_ORIGIN_EXPLICIT', () => {
  test('production origin + fake mode + flag=true loads successfully', () => {
    const config = loadConfig(baseEnv({ CP_SMS_FAKE_ORIGIN_EXPLICIT: 'true' }));
    assert.equal(config.publicOrigin, PRODUCTION_ORIGIN);
    assert.equal(config.smsMode, 'fake');
  });

  test('production origin + fake mode without the flag still refuses (default unchanged)', () => {
    assert.throws(
      () => loadConfig(baseEnv()),
      (error: unknown) => {
        assert.ok(error instanceof ConfigError);
        assert.match(error.message, /CP_SMS_MODE=fake is only allowed/);
        return true;
      },
    );
  });

  test('"1" is accepted as an explicit-true spelling', () => {
    loadConfig(baseEnv({ CP_SMS_FAKE_ORIGIN_EXPLICIT: '1' }));
  });

  test('any other value is a config error rather than a silent off', () => {
    assert.throws(
      () => loadConfig(baseEnv({ CP_SMS_FAKE_ORIGIN_EXPLICIT: 'yes' })),
      (error: unknown) => {
        assert.ok(error instanceof ConfigError);
        assert.match(error.message, /CP_SMS_FAKE_ORIGIN_EXPLICIT must be "true" or unset/);
        return true;
      },
    );
  });

  test('the flag does not bypass the CP_FAKE_SMS_NUMBERS requirement', () => {
    assert.throws(
      () => loadConfig(baseEnv({ CP_SMS_FAKE_ORIGIN_EXPLICIT: 'true', CP_FAKE_SMS_NUMBERS: '' })),
      (error: unknown) => {
        assert.ok(error instanceof ConfigError);
        assert.match(error.message, /CP_FAKE_SMS_NUMBERS is empty/);
        return true;
      },
    );
  });
});

describe('CP_DAILY_SIGNUP_CAP configuration', () => {
  test('defaults to null when unset or empty, and parses non-negative integers', () => {
    assert.equal(loadConfig(baseEnv({ CP_SMS_FAKE_ORIGIN_EXPLICIT: 'true' })).dailySignupCap, null);
    assert.equal(
      loadConfig(baseEnv({ CP_SMS_FAKE_ORIGIN_EXPLICIT: 'true', CP_DAILY_SIGNUP_CAP: '' })).dailySignupCap,
      null,
    );
    assert.equal(
      loadConfig(baseEnv({ CP_SMS_FAKE_ORIGIN_EXPLICIT: 'true', CP_DAILY_SIGNUP_CAP: '10' })).dailySignupCap,
      10,
    );
    assert.equal(
      loadConfig(baseEnv({ CP_SMS_FAKE_ORIGIN_EXPLICIT: 'true', CP_DAILY_SIGNUP_CAP: '0' })).dailySignupCap,
      0,
    );
  });

  test('rejects negative or non-integer values', () => {
    for (const bad of ['-1', '1.5', 'ten']) {
      assert.throws(
        () => loadConfig(baseEnv({ CP_SMS_FAKE_ORIGIN_EXPLICIT: 'true', CP_DAILY_SIGNUP_CAP: bad })),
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
