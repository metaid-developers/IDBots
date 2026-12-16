// Two-instance shared-userData guard (2026-09-21 A2A incident).
//
// A dev instance launched with the single-instance lock disabled but no
// IDBOTS_USER_DATA_PATH override shares the regular app data directory with
// the packaged app; both instances' daemons then dispatch A2A turns for the
// same bot identity and collide on the DSH session write locks ("session …
// is already owned by an active write handle"). The guard makes that
// misconfiguration fatal at boot unless explicitly overridden.

import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs'
import path from 'node:path'

import { shouldRefuseSharedUserData } from '../dist-electron/main/libs/singleInstanceLock.js'

test('lock enabled (normal packaged/dev boot) never refuses', () => {
  assert.equal(shouldRefuseSharedUserData({}), false)
  assert.equal(shouldRefuseSharedUserData({ IDBOTS_DISABLE_SINGLE_INSTANCE_LOCK: '0' }), false)
})

test('lock disabled + shared userData refuses to boot', () => {
  assert.equal(shouldRefuseSharedUserData({ IDBOTS_DISABLE_SINGLE_INSTANCE_LOCK: '1' }), true)
})

test('lock disabled + isolated userData is the supported dev flow', () => {
  assert.equal(
    shouldRefuseSharedUserData({ IDBOTS_DISABLE_SINGLE_INSTANCE_LOCK: '1', IDBOTS_USER_DATA_PATH: './.dev-userdata-dsh' }),
    false,
  )
  // An app-data override also isolates: resolveRuntimeDataPaths derives
  // userData from it when no explicit userData override is set.
  assert.equal(
    shouldRefuseSharedUserData({ IDBOTS_DISABLE_SINGLE_INSTANCE_LOCK: '1', IDBOTS_APP_DATA_PATH: './.dev-appdata-dsh' }),
    false,
  )
})

test('explicit override forces the unsafe shared mode', () => {
  assert.equal(
    shouldRefuseSharedUserData({ IDBOTS_DISABLE_SINGLE_INSTANCE_LOCK: '1', IDBOTS_ALLOW_SHARED_USERDATA: '1' }),
    false,
  )
  assert.equal(
    shouldRefuseSharedUserData({ IDBOTS_DISABLE_SINGLE_INSTANCE_LOCK: '1', IDBOTS_ALLOW_SHARED_USERDATA: 'yes' }),
    false,
  )
})

// Script invariants behind the single-owner model: entry points that boot on
// the REAL data directory must hold the single-instance lock (a second owner
// of that directory is refused by the lock itself); entry points that disable
// the lock must isolate the data directory. A script that disables the lock
// without isolation recreates the 2026-09-21 incident shape.
test('dev scripts: shared-data entry points hold the lock; only isolated ones disable it', () => {
  const here = import.meta.dirname
  const root = path.resolve(here, '..')
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))

  // electron:dev boots on the real data directory — no lock disable.
  assert.ok(
    !pkg.scripts['start:electron'].includes('IDBOTS_DISABLE_SINGLE_INSTANCE_LOCK'),
    'start:electron must hold the single-instance lock (it boots on the shared data directory)',
  )

  // electron:dev:dsh runs side by side: lock disabled AND data dir isolated.
  assert.ok(pkg.scripts['electron:dev:dsh'].includes('IDBOTS_DISABLE_SINGLE_INSTANCE_LOCK=1'))
  assert.ok(pkg.scripts['electron:dev:dsh'].includes('IDBOTS_USER_DATA_PATH='))

  const devWorktree = fs.readFileSync(path.join(root, 'scripts', 'dev-worktree.sh'), 'utf8')
  assert.ok(
    !devWorktree.includes('IDBOTS_DISABLE_SINGLE_INSTANCE_LOCK'),
    'dev-worktree.sh boots on the shared data directory and must hold the lock',
  )
})
import {
  STARTUP_FALLBACK_LAUNCH_ARG,
  UPDATED_LAUNCH_ARG,
  acquireSingleInstanceLockWithRetry,
  shouldRetrySingleInstanceLock,
} from '../dist-electron/main/libs/singleInstanceLock.js'

test('shouldRetrySingleInstanceLock enables bounded retries only for --updated and startup-fallback relaunches', () => {
  assert.equal(shouldRetrySingleInstanceLock(['IDBots.exe']), false)
  assert.equal(shouldRetrySingleInstanceLock(['IDBots.exe', '--auto-launched']), false)
  assert.equal(shouldRetrySingleInstanceLock(['IDBots.exe', UPDATED_LAUNCH_ARG]), true)
  assert.equal(shouldRetrySingleInstanceLock(['IDBots.exe', STARTUP_FALLBACK_LAUNCH_ARG]), true)
})

test('acquireSingleInstanceLockWithRetry returns immediately when lock succeeds on first attempt', () => {
  let sleeps = 0
  const result = acquireSingleInstanceLockWithRetry({
    argv: ['IDBots.exe', UPDATED_LAUNCH_ARG],
    requestLock: () => true,
    sleep: () => { sleeps += 1 },
  })
  assert.deepEqual(result, { acquired: true, attempts: 1 })
  assert.equal(sleeps, 0)
})

test('acquireSingleInstanceLockWithRetry does not retry non-relaunch boots (zero delay for normal focus)', () => {
  let calls = 0
  let sleeps = 0
  const result = acquireSingleInstanceLockWithRetry({
    argv: ['IDBots.exe'],
    requestLock: () => {
      calls += 1
      return false
    },
    sleep: () => { sleeps += 1 },
  })
  assert.deepEqual(result, { acquired: false, attempts: 1 })
  assert.equal(calls, 1)
  assert.equal(sleeps, 0)
})

test('acquireSingleInstanceLockWithRetry retries --updated and startup-fallback relaunches until exiting instance releases lock', () => {
  for (const flag of [UPDATED_LAUNCH_ARG, STARTUP_FALLBACK_LAUNCH_ARG]) {
    let clock = 1_000
    let calls = 0
    const sleepDurations = []
    const result = acquireSingleInstanceLockWithRetry({
      argv: ['IDBots.exe', flag],
      maxWaitMs: 5_000,
      retryIntervalMs: 250,
      now: () => clock,
      sleep: (ms) => {
        sleepDurations.push(ms)
        clock += ms
      },
      requestLock: () => {
        calls += 1
        return calls >= 4
      },
    })
    assert.deepEqual(result, { acquired: true, attempts: 4 })
    assert.deepEqual(sleepDurations, [250, 250, 250])
  }
})

test('acquireSingleInstanceLockWithRetry stops cleanly after maxWaitMs if lock remains held', () => {
  let clock = 0
  const sleepDurations = []
  const result = acquireSingleInstanceLockWithRetry({
    argv: ['IDBots.exe', UPDATED_LAUNCH_ARG],
    maxWaitMs: 600,
    retryIntervalMs: 250,
    now: () => clock,
    sleep: (ms) => {
      sleepDurations.push(ms)
      clock += ms
    },
    requestLock: () => false,
  })
  assert.deepEqual(result, { acquired: false, attempts: 4 })
  assert.deepEqual(sleepDurations, [250, 250, 100])
})

test('main.ts wires acquireSingleInstanceLockWithRetry and ignores second-instance while quitting', () => {
  const root = path.resolve(import.meta.dirname, '..')
  const mainSource = fs.readFileSync(path.join(root, 'src', 'main', 'main.ts'), 'utf8').replace(/\r\n/g, '\n')
  assert.match(mainSource, /acquireSingleInstanceLockWithRetry\(\{\s*requestLock:\s*\(\)\s*=>\s*app\.requestSingleInstanceLock\(\)/)
  assert.match(
    mainSource,
    /app\.on\('second-instance',\s*\(_event,\s*commandLine,\s*workingDirectory\)\s*=>\s*\{[\s\S]{0,160}if \(isQuitting\)\s*\{\s*return;\s*\}/,
  )
})
