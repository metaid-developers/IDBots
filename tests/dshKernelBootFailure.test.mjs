// Boot-failure diagnosis (plan B for the 2026-09-07 supportsStore regression):
// when the DSH runtime process dies before the JSON-RPC handshake (plugin tree
// rejected the config), the surfaced error must name the failing provider and
// keep the SDK's exit code + stderr tail — that regression presented as a bare
// "JSON-RPC input closed" with no pointer to WHICH provider's configuration
// was responsible. Injects a runtime dir whose bin.mjs exits 1 immediately and
// drives the real DshKernel ensureRuntime path (needs the installed
// dsh-sdk-client, symlinked from the repo runtime).

import assert from 'node:assert/strict'
import test, { afterEach } from 'node:test'
import Module from 'node:module'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const pendingDirs = []
afterEach(() => {
  for (const dir of pendingDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* best-effort Windows cleanup */ }
  }
})

function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  pendingDirs.push(dir)
  return dir
}

const require = Module.createRequire(import.meta.url)
const repoRoot = path.resolve(import.meta.dirname, '..')
const realRuntimeDir = path.join(repoRoot, 'dsh-runtime')
const runtimeReady = fs.existsSync(path.join(realRuntimeDir, 'node_modules', '@deepseek-ai', 'dsh-sdk-client'))

function makeSessionRootRetryRuntime(mode) {
  const fakeRuntimeDir = makeTempDir('dsh-boot-rootretry-runtime-')
  fs.mkdirSync(path.join(fakeRuntimeDir, 'lib'), { recursive: true })
  fs.writeFileSync(path.join(fakeRuntimeDir, 'bin.mjs'),
    "console.error('boot reached runtime spawn');\nprocess.exit(1);\n")
  fs.writeFileSync(path.join(fakeRuntimeDir, 'lib', 'generate-runtime-config.mjs'),
    'export const generateRuntimeConfig = () => ({});\n')
  fs.writeFileSync(path.join(fakeRuntimeDir, 'lib', 'sanitize-v0-abort-cause.mjs'),
    'export const sanitizeV0AbortCauses = async () => undefined;\n')
  // transient: first two calls fail EPERM, third succeeds; persistent: every
  // call fails EPERM; enospc: non-retryable disk-full error.
  fs.writeFileSync(path.join(fakeRuntimeDir, 'lib', 'migrate-session-root-zstd.mjs'), [
    "import fs from 'node:fs'",
    "const callsPath = new URL('./migrate-calls.txt', import.meta.url)",
    "const readCalls = () => fs.existsSync(callsPath) ? Number(fs.readFileSync(callsPath, 'utf8')) : 0",
    "export const migrateSessionRootToZstd = async (root) => {",
    '  const calls = readCalls() + 1',
    '  fs.writeFileSync(callsPath, String(calls))',
    '  const mode = ' + JSON.stringify(mode),
    "  if (mode === 'enospc' || mode === 'persistent' || (mode === 'transient' && calls <= 2)) {",
    "    const code = mode === 'enospc' ? 'ENOSPC' : 'EPERM'",
    "    const message = code === 'EPERM'",
    `      ? "EPERM: operation not permitted, scandir '" + root + "'"`,
    `      : "ENOSPC: no space left on device, write '" + root + "'"`,
    '    const error = new Error(message)',
    '    error.code = code',
    '    throw error',
    '  }',
    '}',
    '',
  ].join('\n'))
  fs.symlinkSync(path.join(realRuntimeDir, 'node_modules'), path.join(fakeRuntimeDir, 'node_modules'))
  return fakeRuntimeDir
}

function makeSessionRootRetryKernel(fakeRuntimeDir, logs = []) {
  const { DshKernel } = require('../dist-electron/main/libs/dshKernel/dshKernel.js')
  return new DshKernel({
    runtimeDir: fakeRuntimeDir,
    nodePath: process.execPath,
    sessionRootRetryDelaysMs: [1, 1, 1],
    handlers: {
      onMessage: () => 'unused',
      onMessageUpdate: () => undefined,
      onMessageFinalize: () => undefined,
      onTurnEnd: () => undefined,
      onUsage: () => undefined,
      onApprovalRequest: () => undefined,
      onApprovalCancelled: () => undefined,
      onError: () => undefined,
    },
    log: (level, message, detail) => logs.push({ level, message, detail }),
  })
}

function sessionRootRetryConfig(sessionRoot) {
  return {
    sessionRoot,
    runtimeId: 'root-retry-test',
    providers: [{
      key: 'custom-retry',
      apiFormat: 'openai',
      baseUrl: 'http://127.0.0.1:9/v1',
      apiKeyEnv: 'DSH_BOOT_RETRY_CREDENTIAL',
      models: [{ id: 'fake-model', contextWindow: 1_000 }],
    }],
  }
}

test('ensureRuntime retries a transient EPERM on the session root before spawning', { skip: runtimeReady ? false : 'dsh-runtime/node_modules not installed' }, async () => {
  const fakeRuntimeDir = makeSessionRootRetryRuntime('transient')
  const sessionRoot = makeTempDir('dsh-boot-rootretry-root-')
  const logs = []
  const kernel = makeSessionRootRetryKernel(fakeRuntimeDir, logs)

  await assert.rejects(
    kernel.ensureRuntime(sessionRootRetryConfig(sessionRoot)),
    (error) => {
      assert.equal(error.name, 'DshRuntimeBootError')
      assert.match(error.message, /boot reached runtime spawn/, 'the third migration attempt succeeded and reached runtime spawn')
      return true
    },
  )
  assert.equal(Number(fs.readFileSync(path.join(fakeRuntimeDir, 'lib', 'migrate-calls.txt'), 'utf8')), 3)
  assert.equal(logs.filter((entry) => entry.message === 'dshKernel.sessionRootRetry').length, 2)
})

test('ensureRuntime rethrows the original EPERM after exhausting session-root retries', { skip: runtimeReady ? false : 'dsh-runtime/node_modules not installed' }, async () => {
  const fakeRuntimeDir = makeSessionRootRetryRuntime('persistent')
  const sessionRoot = makeTempDir('dsh-boot-rootretry-root-')
  const kernel = makeSessionRootRetryKernel(fakeRuntimeDir)

  await assert.rejects(
    kernel.ensureRuntime(sessionRootRetryConfig(sessionRoot)),
    (error) => {
      assert.equal(error.name, 'Error')
      assert.equal(error.code, 'EPERM')
      assert.match(error.message, /EPERM: operation not permitted, scandir/)
      return true
    },
  )
  assert.equal(Number(fs.readFileSync(path.join(fakeRuntimeDir, 'lib', 'migrate-calls.txt'), 'utf8')), 4, 'initial attempt plus three retries')
})

test('ensureRuntime does not retry a non-transient session-root failure', { skip: runtimeReady ? false : 'dsh-runtime/node_modules not installed' }, async () => {
  const fakeRuntimeDir = makeSessionRootRetryRuntime('enospc')
  const sessionRoot = makeTempDir('dsh-boot-rootretry-root-')
  const kernel = makeSessionRootRetryKernel(fakeRuntimeDir)

  await assert.rejects(
    kernel.ensureRuntime(sessionRootRetryConfig(sessionRoot)),
    (error) => {
      assert.equal(error.code, 'ENOSPC')
      return true
    },
  )
  assert.equal(Number(fs.readFileSync(path.join(fakeRuntimeDir, 'lib', 'migrate-calls.txt'), 'utf8')), 1, 'ENOSPC fails fast')
})

test('rollback-failed migration errors are never retried even when their code is transient', () => {
  const { isRetryableSessionRootFsError } = require('../dist-electron/main/libs/dshKernel/dshKernel.js')
  const eperm = Object.assign(new Error("EPERM: operation not permitted, scandir '/x'"), { code: 'EPERM' })
  assert.equal(isRetryableSessionRootFsError(eperm), true)
  const halfMigrated = Object.assign(
    new Error('session-root zstd migration failed (EPERM: operation not permitted) and rollback also failed (EIO: i/o error); the root is partially migrated — do not boot either encoding until inspected'),
    { code: 'EPERM' },
  )
  assert.equal(isRetryableSessionRootFsError(halfMigrated), false)
  assert.equal(isRetryableSessionRootFsError(Object.assign(new Error('disk full'), { code: 'ENOSPC' })), false)
})

test('automation runtimes get a longer initialize budget than a plain route', () => {
  const {
    dshInitializeTimeoutMs,
    DSH_INITIALIZE_TIMEOUT_MS,
    DSH_AUTOMATION_INITIALIZE_TIMEOUT_MS,
  } = require('../dist-electron/main/libs/dshKernel/dshKernel.js')
  // Plain routes stay on the historical 20s handshake. Browser and desktop
  // slots load Playwright and cua-driver before initialize returns; that boot
  // was measured at 11–38s, so they share the 60s budget the runtime tests
  // already use for those compositions.
  assert.equal(DSH_INITIALIZE_TIMEOUT_MS, 20_000)
  assert.equal(DSH_AUTOMATION_INITIALIZE_TIMEOUT_MS, 60_000)
  assert.equal(dshInitializeTimeoutMs({}), 20_000)
  assert.equal(dshInitializeTimeoutMs({ computerUse: false }), 20_000)
  assert.equal(dshInitializeTimeoutMs({ browserUse: { mode: 'launch' } }), 60_000)
  assert.equal(dshInitializeTimeoutMs({ computerUse: true }), 60_000)
  assert.equal(dshInitializeTimeoutMs({
    browserUse: { mode: 'attach' },
    computerUse: true,
  }), 60_000)
})

function pidAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code !== 'ESRCH'
  }
}

test('a timed-out automation boot reaps the runtime process', { skip: runtimeReady ? false : 'dsh-runtime/node_modules not installed' }, async () => {
  const { DshKernel } = require('../dist-electron/main/libs/dshKernel/dshKernel.js')

  const fakeRuntimeDir = makeTempDir('dsh-boot-hang-runtime-')
  fs.mkdirSync(path.join(fakeRuntimeDir, 'lib'), { recursive: true })
  // Stays up until stdin closes. initialize never returns; close() must EOF
  // stdin so the child exits. Leaving it running is the leak: this.client is
  // only assigned after a successful handshake, so the next turn would spawn
  // another process beside this one.
  fs.writeFileSync(path.join(fakeRuntimeDir, 'bin.mjs'), `
import fs from 'node:fs'
import path from 'node:path'
const pidPath = path.join(path.dirname(process.argv[2]), 'hung-boot.pid')
fs.writeFileSync(pidPath, String(process.pid))
process.stdin.resume()
process.stdin.on('end', () => process.exit(0))
process.stdin.on('close', () => process.exit(0))
setInterval(() => {}, 1 << 30)
`)
  fs.writeFileSync(path.join(fakeRuntimeDir, 'lib', 'generate-runtime-config.mjs'),
    'export const generateRuntimeConfig = () => [];\n')
  fs.writeFileSync(path.join(fakeRuntimeDir, 'lib', 'migrate-session-root-zstd.mjs'),
    'export const migrateSessionRootToZstd = async () => undefined;\n')
  fs.writeFileSync(path.join(fakeRuntimeDir, 'lib', 'sanitize-v0-abort-cause.mjs'),
    'export const sanitizeV0AbortCauses = async () => undefined;\n')
  fs.symlinkSync(path.join(realRuntimeDir, 'node_modules'), path.join(fakeRuntimeDir, 'node_modules'))

  const sessionRoot = makeTempDir('dsh-boot-hang-root-')
  const pidPath = path.join(sessionRoot, 'hung-boot.pid')
  const kernel = new DshKernel({
    runtimeDir: fakeRuntimeDir,
    nodePath: process.execPath,
    initializeTimeoutMs: 800,
    handlers: {
      onMessage: () => 'unused',
      onMessageUpdate: () => undefined,
      onMessageFinalize: () => undefined,
      onTurnEnd: () => undefined,
      onUsage: () => undefined,
      onApprovalRequest: () => undefined,
      onApprovalCancelled: () => undefined,
      onError: () => undefined,
    },
    log: () => undefined,
  })

  try {
    await assert.rejects(
      kernel.ensureRuntime({
        sessionRoot,
        runtimeId: 'deepseek-official.auto-bc',
        computerUse: true,
        providers: [{
          key: 'deepseek-official',
          apiFormat: 'openai',
          baseUrl: 'https://api.deepseek.com',
          apiKeyEnv: 'DSH_BOOT_HANG_CREDENTIAL',
          models: [{ id: 'deepseek-v4-flash', contextWindow: 1_000 }],
        }],
      }),
      (error) => {
        assert.equal(error.name, 'DshRuntimeBootError')
        assert.match(error.message, /deepseek-official\.auto-bc/)
        assert.match(error.message, /timed out after 800ms/)
        assert.match(error.message, /did not finish startup before the initialize deadline/)
        assert.doesNotMatch(error.message, /provider\/model configuration problem/)
        return true
      },
    )
    const pid = Number(fs.readFileSync(pidPath, 'utf8'))
    const deadline = Date.now() + 4_000
    while (pidAlive(pid) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    assert.equal(pidAlive(pid), false)
  } finally {
    if (fs.existsSync(pidPath)) {
      const pid = Number(fs.readFileSync(pidPath, 'utf8'))
      if (pidAlive(pid)) {
        try { process.kill(pid, 'SIGKILL') } catch { /* already gone */ }
      }
    }
  }
})

test('ensureRuntime names the provider when the runtime process dies at boot', { skip: runtimeReady ? false : 'dsh-runtime/node_modules not installed' }, async () => {
  const { DshKernel } = require('../dist-electron/main/libs/dshKernel/dshKernel.js')

  const fakeRuntimeDir = makeTempDir('dsh-boot-fail-runtime-')
  fs.mkdirSync(path.join(fakeRuntimeDir, 'lib'), { recursive: true })
  fs.writeFileSync(path.join(fakeRuntimeDir, 'bin.mjs'),
    'console.error("plugin tree failed to load: fake rejection for the boot test");\nprocess.exit(1);\n')
  fs.writeFileSync(path.join(fakeRuntimeDir, 'lib', 'generate-runtime-config.mjs'),
    'export const generateRuntimeConfig = () => [];\n')
  fs.writeFileSync(path.join(fakeRuntimeDir, 'lib', 'migrate-session-root-zstd.mjs'),
    'export const migrateSessionRootToZstd = async () => undefined;\n')
  fs.writeFileSync(path.join(fakeRuntimeDir, 'lib', 'sanitize-v0-abort-cause.mjs'),
    'export const sanitizeV0AbortCauses = async () => undefined;\n')
  fs.symlinkSync(path.join(realRuntimeDir, 'node_modules'), path.join(fakeRuntimeDir, 'node_modules'))

  const sessionRoot = makeTempDir('dsh-boot-fail-root-')
  const kernel = new DshKernel({
    runtimeDir: fakeRuntimeDir,
    nodePath: process.execPath,
    handlers: {
      onMessage: () => 'unused',
      onMessageUpdate: () => undefined,
      onMessageFinalize: () => undefined,
      onTurnEnd: () => undefined,
      onUsage: () => undefined,
      onApprovalRequest: () => undefined,
      onApprovalCancelled: () => undefined,
      onError: () => undefined,
    },
    log: () => undefined,
  })

  await assert.rejects(
    kernel.ensureRuntime({
      sessionRoot,
      runtimeId: 'custom-zai',
      providers: [{
        key: 'custom-zai',
        apiFormat: 'responses',
        baseUrl: 'http://127.0.0.1:9/v1',
        apiKeyEnv: 'DSH_BOOT_FAILURE_CREDENTIAL',
        models: [{ id: 'glm-fake', contextWindow: 1_000 }],
      }],
    }),
    (error) => {
      assert.equal(error.name, 'DshRuntimeBootError')
      assert.equal(error.code, 'DSH_RUNTIME_BOOT_FAILED')
      assert.match(error.message, /DSH runtime for provider "custom-zai" failed to boot/)
      assert.match(error.message, /provider\/model configuration problem/)
      // The SDK transport detail (exit code + stderr tail) must survive the wrap.
      assert.match(error.message, /fake rejection for the boot test/)
      return true
    },
  )
})

test('ensureRuntime reloads an updated config generator without restarting the app', { skip: runtimeReady ? false : 'dsh-runtime/node_modules not installed' }, async () => {
  const { DshKernel } = require('../dist-electron/main/libs/dshKernel/dshKernel.js')

  const fakeRuntimeDir = makeTempDir('dsh-boot-reload-runtime-')
  fs.mkdirSync(path.join(fakeRuntimeDir, 'lib'), { recursive: true })
  // Echo the generated composition JSON (argv[2]) to stderr and die, so the
  // wrapped boot error reveals which generator version produced the config.
  fs.writeFileSync(path.join(fakeRuntimeDir, 'bin.mjs'),
    "import fs from 'node:fs';\nconsole.error('CONFIG:' + fs.readFileSync(process.argv[2], 'utf8'));\nprocess.exit(1);\n")
  const generatorPath = path.join(fakeRuntimeDir, 'lib', 'generate-runtime-config.mjs')
  fs.writeFileSync(generatorPath, 'export const generateRuntimeConfig = () => ({ marker: "GEN_A" });\n')
  fs.writeFileSync(path.join(fakeRuntimeDir, 'lib', 'migrate-session-root-zstd.mjs'),
    'export const migrateSessionRootToZstd = async () => undefined;\n')
  fs.writeFileSync(path.join(fakeRuntimeDir, 'lib', 'sanitize-v0-abort-cause.mjs'),
    'export const sanitizeV0AbortCauses = async () => undefined;\n')
  fs.symlinkSync(path.join(realRuntimeDir, 'node_modules'), path.join(fakeRuntimeDir, 'node_modules'))

  const sessionRoot = makeTempDir('dsh-boot-reload-root-')
  const kernel = new DshKernel({
    runtimeDir: fakeRuntimeDir,
    nodePath: process.execPath,
    handlers: {
      onMessage: () => 'unused',
      onMessageUpdate: () => undefined,
      onMessageFinalize: () => undefined,
      onTurnEnd: () => undefined,
      onUsage: () => undefined,
      onApprovalRequest: () => undefined,
      onApprovalCancelled: () => undefined,
      onError: () => undefined,
    },
    log: () => undefined,
  })
  const config = {
    sessionRoot,
    runtimeId: 'reload-test',
    providers: [{
      key: 'custom-reload',
      apiFormat: 'openai',
      baseUrl: 'http://127.0.0.1:9/v1',
      apiKeyEnv: 'DSH_BOOT_RELOAD_CREDENTIAL',
      models: [{ id: 'fake-model', contextWindow: 1_000 }],
    }],
  }

  await assert.rejects(kernel.ensureRuntime(config), (error) => {
    assert.match(error.message, /GEN_A/)
    return true
  })
  // Simulate an in-place runtime upgrade: same process, new generator on disk.
  fs.writeFileSync(generatorPath, 'export const generateRuntimeConfig = () => ({ marker: "GEN_B" });\n')
  const future = new Date(Date.now() + 5_000)
  fs.utimesSync(generatorPath, future, future)
  await assert.rejects(kernel.ensureRuntime(config), (error) => {
    assert.match(error.message, /GEN_B/, 'the second boot must import the updated generator')
    assert.doesNotMatch(error.message, /GEN_A/, 'the cached old generator must not be reused')
    return true
  })
})

test('ensureRuntime classifies missing plugin modules as a runtime dependency mismatch, not provider config', { skip: runtimeReady ? false : 'dsh-runtime/node_modules not installed' }, async () => {
  const { DshKernel } = require('../dist-electron/main/libs/dshKernel/dshKernel.js')

  const fakeRuntimeDir = makeTempDir('dsh-boot-dep-runtime-')
  fs.mkdirSync(path.join(fakeRuntimeDir, 'lib'), { recursive: true })
  fs.writeFileSync(path.join(fakeRuntimeDir, 'bin.mjs'), [
    "console.error('StartupError: idbots-dsh-runtime: startup failed: 1 required plugin did not activate');",
    "console.error('Failed plugins (1):');",
    "console.error('  tool-executor');",
    "console.error('    Package: @deepseek-ai/dsh-tool-executor-native');",
    "console.error(\"    failed to import: Error: Cannot find module '@deepseek-ai/dsh-tool-executor-native'\");",
    'process.exit(1);',
  ].join('\n'))
  fs.writeFileSync(path.join(fakeRuntimeDir, 'lib', 'generate-runtime-config.mjs'),
    'export const generateRuntimeConfig = () => [];\n')
  fs.writeFileSync(path.join(fakeRuntimeDir, 'lib', 'migrate-session-root-zstd.mjs'),
    'export const migrateSessionRootToZstd = async () => undefined;\n')
  fs.writeFileSync(path.join(fakeRuntimeDir, 'lib', 'sanitize-v0-abort-cause.mjs'),
    'export const sanitizeV0AbortCauses = async () => undefined;\n')
  fs.symlinkSync(path.join(realRuntimeDir, 'node_modules'), path.join(fakeRuntimeDir, 'node_modules'))

  const sessionRoot = makeTempDir('dsh-boot-dep-root-')
  const kernel = new DshKernel({
    runtimeDir: fakeRuntimeDir,
    nodePath: process.execPath,
    handlers: {
      onMessage: () => 'unused',
      onMessageUpdate: () => undefined,
      onMessageFinalize: () => undefined,
      onTurnEnd: () => undefined,
      onUsage: () => undefined,
      onApprovalRequest: () => undefined,
      onApprovalCancelled: () => undefined,
      onError: () => undefined,
    },
    log: () => undefined,
  })

  await assert.rejects(
    kernel.ensureRuntime({
      sessionRoot,
      runtimeId: 'custom-zai',
      providers: [{
        key: 'custom-zai',
        apiFormat: 'responses',
        baseUrl: 'http://127.0.0.1:9/v1',
        apiKeyEnv: 'DSH_BOOT_DEP_CREDENTIAL',
        models: [{ id: 'glm-fake', contextWindow: 1_000 }],
      }],
    }),
    (error) => {
      assert.match(error.message, /runtime dependencies are out of sync/i)
      assert.doesNotMatch(error.message, /provider\/model configuration problem/)
      assert.match(error.message, /Cannot find module '@deepseek-ai\/dsh-tool-executor-native'/)
      return true
    },
  )
})
