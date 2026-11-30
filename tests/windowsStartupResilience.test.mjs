import assert from 'node:assert/strict';
import fs from 'node:fs';
import Module from 'node:module';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const repoRoot = path.resolve(import.meta.dirname, '..');
const require = createRequire(import.meta.url);

const {
  STARTUP_FALLBACK_CLI_FLAG,
  PreShowCrashRecoveryController,
  buildSafeFallbackRelaunchArgs,
  ensureResilientDefaultWorkspaceDir,
  formatFatalStartupErrorDialog,
  formatPreShowRendererCrashDialog,
  getActiveDefaultWorkspaceDir,
  handleFatalStartupError,
  isIntentionalStartupExitError,
  openNativeSqliteWithRetry,
  readStartupGpuFallbackMarker,
  resetActiveDefaultWorkspaceDirForTests,
  resolveEarlyStartupRenderingFallback,
  resolveSecondInstanceAction,
  runBoundedStartupStep,
  writeStartupGpuFallbackMarker,
} = require('../dist-electron/main/libs/startupResilience.js');

function readRepoFile(relativePath) {
  return fs.readFileSync(path.join(repoRoot, relativePath), 'utf8').replace(/\r\n/g, '\n');
}

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function disposeTempDir(dir, store = null) {
  try {
    store?.close?.();
  } catch {
    // ignore close errors in test teardown
  }
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // Windows Defender / AV handles may linger briefly; never fail teardown
  }
}

test('healthy desktop boot creates ~/idbots/project with zero behavior change', () => {
  const root = makeTempDir('idbots-ws-ok-');
  try {
    resetActiveDefaultWorkspaceDirForTests();
    const homeDir = path.join(root, 'home');
    const userDataPath = path.join(root, 'userData');
    const result = ensureResilientDefaultWorkspaceDir({
      homeDir,
      userDataPath,
      env: {},
    });
    const expected = path.join(homeDir, 'idbots', 'project');
    assert.equal(result.usedFallback, false);
    assert.equal(result.directory, expected);
    assert.equal(fs.existsSync(expected), true);
    assert.equal(getActiveDefaultWorkspaceDir({ homeDir, env: {} }), expected);
  } finally {
    resetActiveDefaultWorkspaceDirForTests();
    disposeTempDir(root);
  }
});

test('desktop boot falls back to userData workspace when home directory mkdir throws EPERM/EACCES', () => {
  const root = makeTempDir('idbots-ws-fallback-');
  try {
    resetActiveDefaultWorkspaceDirForTests();
    const homeDir = path.join(root, 'blocked-home');
    const userDataPath = path.join(root, 'userData');
    const warnings = [];

    const result = ensureResilientDefaultWorkspaceDir({
      homeDir,
      userDataPath,
      env: {},
      fsImpl: {
        existsSync: (target) => fs.existsSync(target),
        mkdirSync: (target, options) => {
          if (String(target).startsWith(homeDir)) {
            const err = new Error('EPERM: operation not permitted, mkdir');
            err.code = 'EPERM';
            throw err;
          }
          return fs.mkdirSync(target, options);
        },
      },
      warn: (msg) => warnings.push(msg),
    });

    const expectedFallback = path.join(userDataPath, 'workspace', 'project');
    assert.equal(result.usedFallback, true);
    assert.equal(result.directory, expectedFallback);
    assert.equal(fs.existsSync(expectedFallback), true);
    assert.equal(getActiveDefaultWorkspaceDir({ homeDir, env: {} }), expectedFallback);
    assert.equal(warnings.length, 1);
  } finally {
    resetActiveDefaultWorkspaceDirForTests();
    disposeTempDir(root);
  }
});

test('server mode keeps /data/workspace and does not mask volume mount errors', () => {
  resetActiveDefaultWorkspaceDirForTests();
  assert.throws(
    () =>
      ensureResilientDefaultWorkspaceDir({
        homeDir: '/tmp/unused',
        userDataPath: '/tmp/userdata',
        env: { IDBOTS_SERVER_MODE: '1', IDBOTS_WORKSPACE_PATH: '/unwritable/server/ws' },
        fsImpl: {
          existsSync: () => false,
          mkdirSync: () => {
            throw new Error('EROFS: read-only file system');
          },
        },
      }),
    /EROFS/,
  );
});

test('runBoundedStartupStep resolves immediately on healthy fast proxy setup and bounds hung/rejected calls', async () => {
  const fastWarnings = [];
  const fastOutcome = await runBoundedStartupStep({
    label: 'fast proxy',
    timeoutMs: 2_000,
    run: async () => {},
    warn: (msg) => fastWarnings.push(msg),
  });
  assert.equal(fastOutcome, 'completed');
  assert.equal(fastWarnings.length, 0);

  const failWarnings = [];
  const failOutcome = await runBoundedStartupStep({
    label: 'broken proxy',
    timeoutMs: 2_000,
    run: async () => {
      throw new Error('WinINET proxy read error');
    },
    warn: (msg) => failWarnings.push(msg),
  });
  assert.equal(failOutcome, 'failed');
  assert.equal(failWarnings.length, 1);

  let rejectLate;
  const timeoutWarnings = [];
  const hungOutcome = await runBoundedStartupStep({
    label: 'wedged WPAD proxy',
    timeoutMs: 30,
    run: () =>
      new Promise((_, reject) => {
        rejectLate = reject;
      }),
    warn: (msg) => timeoutWarnings.push(msg),
  });
  assert.equal(hungOutcome, 'timed-out');
  assert.equal(timeoutWarnings.length, 1);

  // Late rejection after timeout must not surface as an unhandledRejection.
  rejectLate(new Error('late proxy failure'));
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(timeoutWarnings.length, 2);
});

test('openNativeSqliteWithRetry heals transient AV lock on retry and falls back only on fresh empty DB', async () => {
  const root = makeTempDir('idbots-sqlite-retry-');
  try {
    const dbPath = path.join(root, 'idbots.sqlite');
    let attempts = 0;
    const fakeNativeHandle = { close() {} };
    const recovered = await openNativeSqliteWithRetry({
      dbPath,
      maxRetries: 2,
      retryDelayMs: 1,
      sleep: async () => {},
      openNative: () => {
        attempts += 1;
        if (attempts < 2) {
          throw new Error('EBUSY: resource busy or locked');
        }
        return fakeNativeHandle;
      },
    });
    assert.equal(recovered, fakeNativeHandle);
    assert.equal(attempts, 2);

    // Fresh DB (file absent) -> returns null after retries so SqliteStore can fall back to sql.js.
    const freshFallback = await openNativeSqliteWithRetry({
      dbPath: path.join(root, 'fresh-missing.sqlite'),
      maxRetries: 1,
      retryDelayMs: 1,
      sleep: async () => {},
      openNative: () => {
        throw new Error('SQLITE_CANTOPEN: unable to open database file');
      },
    });
    assert.equal(freshFallback, null);

    // Existing non-empty DB -> MUST rethrow instead of risking data loss via sql.js.
    const existingDbPath = path.join(root, 'existing.sqlite');
    fs.writeFileSync(existingDbPath, Buffer.from('existing-user-data'));
    await assert.rejects(
      openNativeSqliteWithRetry({
        dbPath: existingDbPath,
        maxRetries: 1,
        retryDelayMs: 1,
        sleep: async () => {},
        openNative: () => {
          throw new Error('SQLITE_BUSY: database is locked');
        },
      }),
      /SQLITE_BUSY/,
    );

    // 0-byte DB with non-empty -wal -> MUST rethrow to protect uncheckpointed WAL frames.
    const walProtectedPath = path.join(root, 'wal-protected.sqlite');
    fs.writeFileSync(walProtectedPath, Buffer.alloc(0));
    fs.writeFileSync(`${walProtectedPath}-wal`, Buffer.from('unmerged-wal-frames'));
    await assert.rejects(
      openNativeSqliteWithRetry({
        dbPath: walProtectedPath,
        maxRetries: 1,
        retryDelayMs: 1,
        sleep: async () => {},
        openNative: () => {
          throw new Error('SQLITE_CANTOPEN');
        },
      }),
      /SQLITE_CANTOPEN/,
    );
  } finally {
    disposeTempDir(root);
  }
});

test('SqliteStore.create boots cleanly with sql.js when a failed native open left a 0-byte stub file', async () => {
  const root = makeTempDir('idbots-sqljs-zero-stub-');
  let store = null;
  const prevBackend = process.env.IDBOTS_SQLITE_BACKEND;
  try {
    const originalLoad = Module._load;
    let SqliteStore;
    try {
      Module._load = function patchedLoad(request, parent, isMain) {
        if (request === 'electron') {
          return {
            app: {
              isPackaged: false,
              getAppPath: () => repoRoot,
              getPath: () => root,
            },
          };
        }
        return originalLoad.apply(this, arguments);
      };
      ({ SqliteStore } = require('../dist-electron/main/sqliteStore.js'));
    } finally {
      Module._load = originalLoad;
    }

    // Simulate a failed native DatabaseSync open that created a 0-byte idbots.sqlite before throwing.
    fs.writeFileSync(path.join(root, 'idbots.sqlite'), Buffer.alloc(0));
    process.env.IDBOTS_SQLITE_BACKEND = 'sqljs';

    store = await SqliteStore.create(root);
    assert.equal(store.getBackendKind(), 'sqljs');
    store.set('startup_probe', { ok: true });
    assert.deepEqual(store.get('startup_probe'), { ok: true });
  } finally {
    if (prevBackend === undefined) {
      delete process.env.IDBOTS_SQLITE_BACKEND;
    } else {
      process.env.IDBOTS_SQLITE_BACKEND = prevBackend;
    }
    disposeTempDir(root, store);
  }
});

test('handleFatalStartupError shows error dialog + exits(1) on desktop, skips dialog in server mode, and ignores intentional quits', () => {
  const shown = [];
  const exits = [];
  const diags = [];

  // Intentional data-guard exit is ignored.
  assert.equal(
    isIntentionalStartupExitError(new Error('data-guard: quit before creating an empty database')),
    true,
  );
  assert.equal(
    handleFatalStartupError({
      error: new Error('data-guard: quit before creating an empty database'),
      showErrorBox: (title, content) => shown.push({ title, content }),
      exitApp: (code) => exits.push(code),
    }),
    'ignored',
  );
  assert.equal(shown.length, 0);
  assert.equal(exits.length, 0);

  // Desktop fatal startup error surfaces dialog with log path and exits with code 1.
  const desktopOutcome = handleFatalStartupError({
    error: new Error('ENOSPC: no space left on device'),
    isServerMode: false,
    logFilePath: 'C:\\Users\\Alice\\AppData\\Roaming\\IDBots\\logs\\main.log',
    diagLog: (event, payload) => diags.push({ event, payload }),
    showErrorBox: (title, content) => shown.push({ title, content }),
    exitApp: (code) => exits.push(code),
  });
  assert.equal(desktopOutcome, 'exited');
  assert.equal(exits.length, 1);
  assert.equal(exits[0], 1);
  assert.equal(shown.length, 1);
  assert.equal(shown[0].title, 'IDBots Failed to Start');
  assert.match(shown[0].content, /ENOSPC: no space left on device/);
  assert.match(shown[0].content, /main\.log/);
  assert.equal(diags[0].event, 'startup-fatal');

  // Server mode exits(1) without blocking on a GUI dialog.
  const serverOutcome = handleFatalStartupError({
    error: new Error('database disk image is malformed'),
    isServerMode: true,
    showErrorBox: (title, content) => shown.push({ title, content }),
    exitApp: (code) => exits.push(code),
  });
  assert.equal(serverOutcome, 'exited');
  assert.equal(shown.length, 1);
  assert.deepEqual(exits, [1, 1]);

  // Overly long error messages are truncated cleanly for Win32 MessageBox readability.
  const longDialog = formatFatalStartupErrorDialog({
    error: new Error('x'.repeat(2_000)),
    logFilePath: null,
  });
  assert.ok(longDialog.message.length < 900);
});

test('resolveSecondInstanceAction recovers missing/hidden desktop windows without disrupting normal focus', () => {
  assert.equal(
    resolveSecondInstanceAction({
      isServerMode: true,
      hasLiveMainWindow: false,
      hasOtherLiveWindow: false,
      didPassInitialWindowCreation: true,
      isStoreReady: true,
    }),
    'ignore',
  );
  assert.equal(
    resolveSecondInstanceAction({
      isServerMode: false,
      hasLiveMainWindow: true,
      hasOtherLiveWindow: true,
      didPassInitialWindowCreation: true,
      isStoreReady: true,
    }),
    'focus-existing',
  );
  assert.equal(
    resolveSecondInstanceAction({
      isServerMode: false,
      hasLiveMainWindow: false,
      hasOtherLiveWindow: true,
      didPassInitialWindowCreation: true,
      isStoreReady: true,
    }),
    'adopt-and-focus-existing',
  );
  assert.equal(
    resolveSecondInstanceAction({
      isServerMode: false,
      hasLiveMainWindow: false,
      hasOtherLiveWindow: false,
      didPassInitialWindowCreation: true,
      isStoreReady: true,
    }),
    'create-window',
  );
  assert.equal(
    resolveSecondInstanceAction({
      isServerMode: false,
      hasLiveMainWindow: false,
      hasOtherLiveWindow: false,
      didPassInitialWindowCreation: false,
      isStoreReady: false,
    }),
    'defer-show-until-ready',
  );
});

test('PreShowCrashRecoveryController and GPU fallback marker recover Win10 pre-show crashes without infinite loops or affecting healthy machines', () => {
  const root = makeTempDir('idbots-gpu-fallback-');
  try {
    // 1. Healthy machine: no marker, full hardware GPU stays enabled.
    const healthyDecision = resolveEarlyStartupRenderingFallback({
      userDataPath: root,
      electronVersion: '40.1.0',
      argv: ['IDBots.exe'],
      env: {},
      platform: 'win32',
    });
    assert.deepEqual(healthyDecision, {
      active: false,
      reason: null,
      disableHardwareAcceleration: false,
      disableRendererCodeIntegrity: false,
      disableSandbox: false,
    });

    // 2. First boot experiencing repeated pre-show integrity-failure crashes:
    //    crash #1 reloads once; crash #2 triggers a single fallback relaunch.
    const firstBootController = new PreShowCrashRecoveryController({
      enabled: true,
      fallbackAlreadyActive: false,
    });
    assert.deepEqual(
      firstBootController.recordPreShowRendererGone({ reason: 'integrity-failure', exitCode: -1073741819 }),
      { type: 'reload-once', reason: 'integrity-failure' },
    );
    const secondCrash = firstBootController.recordPreShowRendererGone({
      reason: 'integrity-failure',
      exitCode: -1073741819,
    });
    assert.deepEqual(secondCrash, {
      type: 'relaunch-with-fallback',
      reason: 'integrity-failure',
      exitCode: -1073741819,
    });
    assert.equal(firstBootController.isRecoveryTriggered(), true);

    // Persist marker & verify relaunch args are idempotent.
    assert.equal(
      writeStartupGpuFallbackMarker(root, {
        electronVersion: '40.1.0',
        reason: 'integrity-failure',
      }),
      true,
    );
    assert.deepEqual(
      buildSafeFallbackRelaunchArgs(['--foo', STARTUP_FALLBACK_CLI_FLAG]),
      ['--foo', STARTUP_FALLBACK_CLI_FLAG],
    );
    assert.ok(readStartupGpuFallbackMarker(root, '40.1.0'));

    // 3. Relaunched Win10 boot reads marker: disables hardware acceleration + RendererCodeIntegrity, keeps OS sandbox ON.
    const relaunchedDecision = resolveEarlyStartupRenderingFallback({
      userDataPath: root,
      electronVersion: '40.1.0',
      argv: ['IDBots.exe', STARTUP_FALLBACK_CLI_FLAG],
      env: {},
      platform: 'win32',
    });
    assert.deepEqual(relaunchedDecision, {
      active: true,
      reason: 'integrity-failure',
      disableHardwareAcceleration: true,
      disableRendererCodeIntegrity: true,
      disableSandbox: false,
    });

    // 4. Electron upgrade invalidates old marker so upgraded builds try hardware GPU cleanly.
    const upgradedDecision = resolveEarlyStartupRenderingFallback({
      userDataPath: root,
      electronVersion: '41.0.0',
      argv: ['IDBots.exe'],
      env: {},
      platform: 'win32',
    });
    assert.equal(upgradedDecision.active, false);

    // 5. Explicit user env IDBOTS_FORCE_GPU=1 overrides fallback marker.
    const forcedGpu = resolveEarlyStartupRenderingFallback({
      userDataPath: root,
      electronVersion: '40.1.0',
      argv: ['IDBots.exe'],
      env: { IDBOTS_FORCE_GPU: '1' },
      platform: 'win32',
    });
    assert.equal(forcedGpu.active, false);

    // 6. Loop-proof guarantee: if fallback is ALREADY active and renderer still crashes twice before ready-to-show,
    //    never relaunch again — return fatal-exit and format actionable dialog.
    const fallbackBootController = new PreShowCrashRecoveryController({
      enabled: true,
      fallbackAlreadyActive: true,
    });
    assert.equal(
      fallbackBootController.recordPreShowRendererGone({ reason: 'launch-failed', exitCode: 18 }).type,
      'reload-once',
    );
    assert.deepEqual(
      fallbackBootController.recordPreShowRendererGone({ reason: 'launch-failed', exitCode: 18 }),
      { type: 'fatal-exit', reason: 'launch-failed', exitCode: 18 },
    );
    const crashDialog = formatPreShowRendererCrashDialog({
      reason: 'launch-failed',
      exitCode: 18,
      logFilePath: 'C:\\Users\\Bob\\AppData\\Roaming\\IDBots\\logs\\main.log',
    });
    assert.equal(crashDialog.title, 'IDBots Failed to Start');
    assert.match(crashDialog.message, /launch-failed \(exit code: 18\)/);
    assert.match(crashDialog.message, /antivirus/i);

    // 7. Once ready-to-show has succeeded, later runtime crashes never trigger startup fallback/exit.
    const healthyRuntimeController = new PreShowCrashRecoveryController({
      enabled: true,
      fallbackAlreadyActive: false,
    });
    healthyRuntimeController.markWindowReadyToShow();
    assert.deepEqual(
      healthyRuntimeController.recordPreShowRendererGone({ reason: 'crashed' }),
      { type: 'ignore' },
    );
    assert.deepEqual(
      healthyRuntimeController.recordPreShowRendererGone({ reason: 'crashed' }),
      { type: 'ignore' },
    );
  } finally {
    disposeTempDir(root);
  }
});

test('main.ts and electron-builder.json preserve healthy Windows UX and static invariants', () => {
  const mainTs = readRepoFile('src/main/main.ts');
  const builderJson = JSON.parse(readRepoFile('electron-builder.json'));

  // Fatal initApp rejection is surfaced and exits cleanly (no bare initApp().catch(console.error)).
  assert.doesNotMatch(mainTs, /initApp\(\)\.catch\(console\.error\)/);
  assert.match(mainTs, /initApp\(\)\.catch\(\(error\) => \{\s*handleFatalStartupError\(/);

  // Unhandled background rejections must NOT terminate or show false-positive error dialogs on working installs.
  const unhandledIdx = mainTs.indexOf("process.on('unhandledRejection'");
  assert.notEqual(unhandledIdx, -1);
  const unhandledSlice = mainTs.slice(unhandledIdx, unhandledIdx + 320);
  assert.doesNotMatch(unhandledSlice, /app\.exit|showErrorBox/);

  // Single createTray call invariant preserved.
  const trayCalls = (mainTs.match(/createTray\(/g) || []).length;
  assert.equal(trayCalls, 1);

  // NSIS installer configuration stays completely untouched for normal Windows users.
  assert.equal(builderJson.nsis.oneClick, false);
  assert.equal(builderJson.nsis.deleteAppDataOnUninstall, false);
});
