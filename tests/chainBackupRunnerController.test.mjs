import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

/**
 * Chain backup background-resume fix:
 * 1. run-store lifecycle state machine (active → paused → resumed → complete,
 *    supersede semantics, auto-resume detection) against a real local sqlite
 *    store — the chain-write layer is NOT exercised at all here, so the tests
 *    broadcast nothing on-chain and spend nothing.
 * 2. runner-controller IPC semantics (start returns before the run finishes,
 *    already-running guard, status reflects the live run, renderer teardown
 *    cannot affect an in-flight run, terminal result recorded) with a fully
 *    injected runImpl — again zero chain writes, zero broadcast.
 * 3. static main.ts wiring guards: the backup handler must go through the
 *    fire-and-forget controller and must NOT await runChainBackup any more.
 */

const require = createRequire(import.meta.url);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { SqliteStore } = require('../dist-electron/main/sqliteStore.js');
const {
  createChainBackupRunnerController,
  hasResumableChainBackupRuns,
  isInterruptedChainBackupRunError,
  resetChainBackupRunnerControllerForTests,
} = require('../dist-electron/main/services/chainBackupRunnerController.js');
const {
  createChainBackupRun,
  ensureChainBackupRunSchema,
  getActiveChainBackupRun,
  listActiveChainBackupRuns,
  saveChainBackupRun,
} = require('../dist-electron/main/services/chainBackupRunStore.js');

function flushMicrotasks() {
  return new Promise((resolve) => setImmediate(resolve));
}

/**
 * Close the store, then remove its temp dir best-effort. A lingering sql.js
 * or Defender handle turns rmSync into EPERM on Windows CI while macOS POSIX
 * semantics silently succeed, so cleanup must never fail a test: leftover
 * temp dirs are harmless and the OS sweeps them.
 */
function disposeStore(sqliteStore, dir) {
  try {
    sqliteStore.close();
  } catch {
    // already closed
  }
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // a lingering Windows handle must never fail the test during cleanup
  }
}

const SUCCESS_RESULT = { success: true, bots: [], totalBytes: 0, totalCostSats: 0 };
const PAUSED_RESULT = { success: false, resumable: true, bots: [], totalBytes: 0, totalCostSats: 0, error: 'BACKUP_NETWORK_PAUSED' };

test('run-store lifecycle: active → paused → resumed → complete', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chain-backup-runner-store-'));
  const sqliteStore = await SqliteStore.create(dir);
  try {
    const db = sqliteStore.getDatabase();
    ensureChainBackupRunSchema(db);

    // Fresh backup creates the durable 'active' run row — the auto-resume
    // signal that survives an app crash.
    const run = createChainBackupRun(db, { botGlobalMetaId: 'gid-1', planHash: 'plan-a', totalSegments: 3 });
    assert.equal(run.status, 'active');
    assert.deepEqual(listActiveChainBackupRuns(db).map((r) => r.run_id), [run.run_id]);

    // Resume entry point: the same (bot, planHash) adopts the active run
    // instead of creating a duplicate one.
    const adopted = getActiveChainBackupRun(db, 'gid-1', 'plan-a');
    assert.equal(adopted?.run_id, run.run_id);

    // Network pause keeps the run unfinished but records the reason.
    run.last_error = 'BACKUP_NETWORK_PAUSED';
    saveChainBackupRun(db, run);
    const paused = getActiveChainBackupRun(db, 'gid-1', 'plan-a');
    assert.equal(paused?.status, 'active');
    assert.equal(paused?.last_error, 'BACKUP_NETWORK_PAUSED');

    // Progress made by the resumed run is durable.
    paused.published_segments = 2;
    saveChainBackupRun(db, paused);
    assert.equal(getActiveChainBackupRun(db, 'gid-1', 'plan-a')?.published_segments, 2);

    // Success settles the run: no active rows remain, so the next boot will
    // not auto-resume.
    const done = getActiveChainBackupRun(db, 'gid-1', 'plan-a');
    done.status = 'complete';
    done.manifest_pinid = 'manifest-pin';
    done.last_error = null;
    saveChainBackupRun(db, done);
    assert.deepEqual(listActiveChainBackupRuns(db), []);
    assert.equal(getActiveChainBackupRun(db, 'gid-1', 'plan-a'), null);
  } finally {
    disposeStore(sqliteStore, dir);
  }
});

test('run-store lifecycle: supersede keeps exactly one active run per bot', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chain-backup-runner-sups-'));
  const sqliteStore = await SqliteStore.create(dir);
  try {
    const db = sqliteStore.getDatabase();
    ensureChainBackupRunSchema(db);

    const stale = createChainBackupRun(db, { botGlobalMetaId: 'gid-1', planHash: 'plan-old', totalSegments: 1 });
    assert.equal(stale.status, 'active');

    // A new run for the same bot supersedes the old active row (existing
    // resume semantics — untouched by this fix).
    const fresh = createChainBackupRun(db, { botGlobalMetaId: 'gid-1', planHash: 'plan-new', totalSegments: 5 });
    assert.deepEqual(listActiveChainBackupRuns(db).map((r) => r.run_id), [fresh.run_id]);

    // Auto-resume detection: an active run whose bot still exists counts.
    const liveBotStore = { listMetabots: () => [{ metabot_type: 'worker', globalmetaid: 'gid-1' }] };
    assert.equal(hasResumableChainBackupRuns(db, liveBotStore), true);

    // A stale active run of a DELETED bot must never trigger a fresh backup
    // for unrelated bots (boot hook must not auto-start brand-new backups):
    // settle gid-1's run so only gid-deleted's row stays active, then the
    // live roster (gid-1 only) intersects nothing.
    fresh.status = 'complete';
    saveChainBackupRun(db, fresh);
    createChainBackupRun(db, { botGlobalMetaId: 'gid-deleted', planHash: 'plan-x', totalSegments: 1 });
    assert.deepEqual(listActiveChainBackupRuns(db).map((r) => r.bot_globalmetaid), ['gid-deleted']);
    assert.equal(hasResumableChainBackupRuns(db, liveBotStore), false);

    // No active runs at all → no auto-resume.
    const db2Dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chain-backup-runner-empty-'));
    const sqliteStore2 = await SqliteStore.create(db2Dir);
    try {
      const db2 = sqliteStore2.getDatabase();
      const tables = () => db2.exec("SELECT name FROM sqlite_master WHERE name='chain_backup_runs'")[0]?.values ?? [];
      assert.deepEqual(tables(), []);
      assert.equal(hasResumableChainBackupRuns(db2, liveBotStore), false);
      assert.deepEqual(listActiveChainBackupRuns(db2), []);
      assert.deepEqual(tables(), [], 'the desktop probe must not provision a backup database');
      db2.run('CREATE TABLE chain_backup_runs (run_id TEXT)');
      assert.throws(() => hasResumableChainBackupRuns(db2, liveBotStore), /no such column/i);
      db2.run('DROP TABLE chain_backup_runs');
      ensureChainBackupRunSchema(sqliteStore2.getDatabase());
      assert.equal(hasResumableChainBackupRuns(sqliteStore2.getDatabase(), liveBotStore), false);
    } finally {
      disposeStore(sqliteStore2, db2Dir);
    }
  } finally {
    disposeStore(sqliteStore, dir);
  }
});

test('auto-resume gate: interrupted and network-paused runs count, failed runs wait for a click', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chain-backup-runner-gate-'));
  const sqliteStore = await SqliteStore.create(dir);
  try {
    const db = sqliteStore.getDatabase();
    ensureChainBackupRunSchema(db);

    // runChainBackup leaves the row 'active' on EVERY failure, so last_error is
    // the only thing telling an interrupted run from a failed one.
    const roster = {
      'gid-interrupted': null,                  // quit/crash mid-run: last_error never set
      'gid-paused': 'BACKUP_NETWORK_PAUSED',    // gave up on network errors
      'gid-net-retry': 'fetch failed',          // died inside a manifest-step network retry
      'gid-insufficient': 'insufficient balance: need 2000 sat, have 0',
      'gid-identity': 'USER_IDENTITY_MISSING',
      'gid-rejected': 'pin rejected: invalid payload',
    };
    const liveBotStore = {
      listMetabots: () => Object.keys(roster).map((gid) => ({ metabot_type: 'worker', globalmetaid: gid })),
    };
    for (const [gid, lastError] of Object.entries(roster)) {
      const run = createChainBackupRun(db, { botGlobalMetaId: gid, planHash: `plan-${gid}`, totalSegments: 1 });
      run.last_error = lastError;
      saveChainBackupRun(db, run);
    }
    assert.equal(listActiveChainBackupRuns(db).length, Object.keys(roster).length);

    assert.equal(hasResumableChainBackupRuns(db, liveBotStore), true);

    // Settle the three interrupted runs; only failed rows stay active.
    for (const gid of ['gid-interrupted', 'gid-paused', 'gid-net-retry']) {
      const run = getActiveChainBackupRun(db, gid, `plan-${gid}`);
      run.status = 'complete';
      saveChainBackupRun(db, run);
    }
    assert.equal(listActiveChainBackupRuns(db).length, 3);
    assert.equal(
      hasResumableChainBackupRuns(db, liveBotStore),
      false,
      'a run that failed for a user-clearable reason must not be retried at boot',
    );
  } finally {
    disposeStore(sqliteStore, dir);
  }
});

test('auto-resume gate: classifies last_error with the same rule the service uses to pause', () => {
  const interrupted = [
    null,
    'BACKUP_NETWORK_PAUSED',
    'fetch failed',
    'indexer error 500: upstream unavailable',
    'timeout of 30000ms exceeded',
  ];
  const failed = [
    'insufficient balance: need 2000 sat, have 0',
    'USER_IDENTITY_MISSING',
    'mnemonic required',
    'invalid payload',
    'permission denied',
    'bot_identity missing',
    'operation not supported',
    'METAFILE_UPLOAD_NO_PIN',
    'boom',
  ];
  for (const lastError of interrupted) {
    assert.equal(isInterruptedChainBackupRunError(lastError), true, `${lastError} must count as interrupted`);
  }
  for (const lastError of failed) {
    assert.equal(isInterruptedChainBackupRunError(lastError), false, `${lastError} must count as failed`);
  }
});

test('controller: start returns immediately and refuses duplicate runs', async () => {
  resetChainBackupRunnerControllerForTests();
  let resolveRun;
  let runCalls = 0;
  const progressEvents = [];
  const settledStatuses = [];
  const controller = createChainBackupRunnerController({
    getRunDeps: () => ({ db: {}, metabotStore: {}, userStore: {} }),
    runImpl: (deps) => {
      runCalls += 1;
      deps.onProgress?.({ phase: 'extract', botName: 'b1' });
      return new Promise((resolve) => { resolveRun = resolve; });
    },
    onProgress: (p) => progressEvents.push(p),
    onSettled: (s) => settledStatuses.push(s),
  });

  // Fire-and-forget: start() is a synchronous accept — it returns before the
  // run promise resolves (we hold its resolver). The run body itself spins up
  // on the next microtask (identity funding gate is async).
  const outcome = controller.start('manual');
  assert.equal(outcome.started, true);
  await flushMicrotasks();
  assert.equal(runCalls, 1);
  assert.equal(controller.isRunning(), true);
  const status = controller.getStatus();
  assert.equal(status.running, true);
  assert.equal(status.source, 'manual');
  assert.ok(typeof status.startedAt === 'number');
  assert.equal(status.lastProgress?.phase, 'extract');
  assert.deepEqual(progressEvents, [{ phase: 'extract', botName: 'b1' }]);

  // Re-entrancy guard: a second start while the run is active is refused —
  // this is what keeps "close page, reopen, click again" from racing a
  // duplicate run over the same segment uploads.
  const second = controller.start('manual');
  assert.equal(second.started, false);
  assert.equal(second.reason, 'already-running');
  assert.equal(runCalls, 1);

  // Renderer teardown simulation: the page that started the run goes away
  // (no references held, no listeners) — the controller owns the promise, so
  // the run still settles and records its result for the reopened page.
  resolveRun(SUCCESS_RESULT);
  await flushMicrotasks();
  const settled = controller.getStatus();
  assert.equal(settled.running, false);
  assert.equal(settled.source, null);
  assert.equal(settled.lastResult?.success, true);
  assert.deepEqual(settledStatuses.map((s) => s.running), [false]);
});

test('controller: paused result is recorded and a later start resumes', async () => {
  resetChainBackupRunnerControllerForTests();
  let calls = 0;
  const controller = createChainBackupRunnerController({
    getRunDeps: () => ({ db: {}, metabotStore: {}, userStore: {} }),
    runImpl: async () => {
      calls += 1;
      return calls === 1 ? PAUSED_RESULT : SUCCESS_RESULT;
    },
  });

  const first = controller.start('manual');
  assert.equal(first.started, true);
  await flushMicrotasks();
  await flushMicrotasks();
  const paused = controller.getStatus();
  assert.equal(paused.running, false);
  assert.equal(paused.lastResult?.resumable, true);
  assert.equal(paused.lastError, 'BACKUP_NETWORK_PAUSED');

  // Resume: a start after settle is accepted (runImpl invoked again; the
  // service layer reuses the active run row — covered by the run-store tests).
  const second = controller.start('manual');
  assert.equal(second.started, true);
  await flushMicrotasks();
  await flushMicrotasks();
  assert.equal(calls, 2);
  assert.equal(controller.getStatus().lastResult?.success, true);
});

test('controller: crashed run records error and settles', async () => {
  resetChainBackupRunnerControllerForTests();
  const settledStatuses = [];
  const controller = createChainBackupRunnerController({
    getRunDeps: () => ({ db: {}, metabotStore: {}, userStore: {} }),
    runImpl: async () => { throw new Error('boom'); },
    onSettled: (s) => settledStatuses.push(s),
  });
  const outcome = controller.start('manual');
  assert.equal(outcome.started, true);
  await flushMicrotasks();
  await flushMicrotasks();
  const status = controller.getStatus();
  assert.equal(status.running, false);
  assert.equal(status.lastError, 'boom');
  assert.equal(status.lastResult?.success, false);
  assert.equal(status.lastResult?.error, 'boom');
  assert.deepEqual(settledStatuses.map((s) => s.lastError), ['boom']);
});

test('controller: no-deps refusal does not flip running', () => {
  resetChainBackupRunnerControllerForTests();
  const controller = createChainBackupRunnerController({
    getRunDeps: () => null,
    runImpl: async () => SUCCESS_RESULT,
  });
  const outcome = controller.start('auto-resume');
  assert.equal(outcome.started, false);
  assert.equal(outcome.reason, 'no-deps');
  assert.equal(controller.isRunning(), false);
  assert.equal(controller.getStatus().lastResult, null);
});

test('static: main.ts backup path is fire-and-forget with status channel and boot auto-resume', () => {
  const mainTs = fs.readFileSync(path.join(repoRoot, 'src', 'main', 'main.ts'), 'utf8');
  assert.ok(mainTs.includes("chainBackupRunner.start('manual')"), 'backup handler must start runs via the controller');
  assert.ok(mainTs.includes("chainBackupRunner.start('auto-resume')"), 'boot hook must resume via the same controller');
  assert.ok(mainTs.includes("registerIpcHandler('chainBackup:status'"), 'status query channel must be registered');
  assert.equal(mainTs.includes('await runChainBackup('), false, 'the await-to-completion IPC handler must be gone');
  assert.ok(mainTs.includes('hasResumableChainBackupRuns('), 'boot hook must gate on unfinished runs');
  const preloadTs = fs.readFileSync(path.join(repoRoot, 'src', 'main', 'preload.ts'), 'utf8');
  assert.ok(preloadTs.includes("ipcRenderer.invoke('chainBackup:status')"), 'preload must expose the status channel');
});
