// Cross-kernel session write-lock hand-off between the fire-and-forget
// prewarmTurnAgent (launched on the PRIMARY route at turn entry) and a turn
// that re-pins the session to ANOTHER route (quota-exhausted fallback brain).
//
// Incident (2026-12-22, Studio owner session 696cd3f8): the quota fallback
// swapped the route while the prewarm's session/ensure on the primary
// process was still in flight. The turn's cross-slot dispose landed during
// that in-flight ensure and was silently dropped — session/dispose is a
// no-op until the agent record is registered at the END of session/ensure —
// so the completing ensure held the flock from a process the turn never
// used, and the turn's own ensure on the fallback kernel died with
// `session "cw-…" is already owned by an active write handle`.
//
// White-box: two fake kernels model the runtime's flock (one owner per
// session; dispose is a no-op while THIS kernel's ensure is in flight).
// Requires: pnpm run compile:electron.

import assert from 'node:assert/strict'
import test from 'node:test'
import Module from 'node:module'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const require = Module.createRequire(import.meta.url)

function loadModules() {
  const originalLoad = Module._load
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === 'electron') {
      return {
        app: {
          isPackaged: false,
          getAppPath: () => process.cwd(),
          getPath: (name) => path.join(process.cwd(), '.cowork-temp', `dsh-writehandle-${name}`),
        },
      }
    }
    return originalLoad.apply(this, arguments)
  }
  try {
    return { coworkDshTurn: require('../dist-electron/main/libs/coworkDshTurn.js') }
  } finally {
    Module._load = originalLoad
  }
}

const { DshTurnHub } = loadModules().coworkDshTurn

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const deferred = () => {
  let resolve
  const promise = new Promise((r) => { resolve = r })
  return { promise, resolve }
}

const callbacks = () => ({
  onMessage: () => `m-${Math.random().toString(36).slice(2)}`,
  onMessageUpdate: () => undefined,
  onMessageFinalize: () => undefined,
  onUsage: () => undefined,
  onApprovalRequest: () => undefined,
  onApprovalCancelled: () => undefined,
})

const route = (key) => ({
  key, apiFormat: 'openai', baseUrl: 'http://127.0.0.1:9/v1', apiKey: `sk-${key}`, model: 'mock-1',
})
const sections = [{ name: 'idbots:base', order: 0, text: 'You are Alice.' }]

/**
 * One fake runtime process. `lock` is shared by every kernel of a hub — the
 * session.lock flock on disk. `events` records the order the hub drove them.
 */
function makeKernel(name, lock, events, opts = {}) {
  const state = {
    name,
    running: true,
    lastNotificationAt: 0,
    restartCount: 0,
    ensureCalls: 0,
    ensureInFlight: false,
    /** Park ensureSession mid-flight (the primary route's slow ensure). */
    ensureGate: null,
    /** Park ensureRuntime (a slow slot boot / config-change restart). */
    runtimeGate: null,
    async ensureRuntime() {
      events.push(`${name}:runtime`)
      if (state.runtimeGate) await state.runtimeGate
    },
    async restart() { state.restartCount += 1 },
    isSessionBusy() { return false },
    async ensureSession() {
      state.ensureCalls += 1
      state.ensureInFlight = true
      events.push(`${name}:ensure:start`)
      if (state.ensureGate) await state.ensureGate
      if (lock.owner && lock.owner !== state) {
        state.ensureInFlight = false
        events.push(`${name}:ensure:refused`)
        throw new Error('session "cw-race" is already owned by an active write handle')
      }
      lock.owner = state
      state.ensureInFlight = false
      events.push(`${name}:ensure:done`)
      return { resumed: false }
    },
    async disposeSession() {
      // Runtime truth: no agent record exists until the ensure completes, so a
      // dispose during it is a silent no-op.
      if (state.ensureInFlight) {
        events.push(`${name}:dispose:dropped`)
        return { disposed: false }
      }
      if (lock.owner !== state) {
        events.push(`${name}:dispose:noop`)
        return { disposed: false }
      }
      lock.owner = null
      events.push(`${name}:dispose:released`)
      return { disposed: true }
    },
    async prompt(dshSessionId) {
      events.push(`${name}:prompt`)
      opts.onPrompt?.(dshSessionId)
    },
    hasRecentActivity() { return false },
    async close() { state.running = false },
  }
  return state
}

function makeHub() {
  const logs = []
  const sessionRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'idbots-dsh-writehandle-'))
  const hub = new DshTurnHub({
    sessionRoot,
    log: (level, message, detail) => logs.push({ level, message, detail: detail ?? {} }),
  })
  const install = (key, kernel) => {
    hub.getOrCreateSlot(key).kernel = kernel
  }
  const close = async () => {
    await hub.close().catch(() => undefined)
    try { fs.rmSync(sessionRoot, { recursive: true, force: true }) } catch { /* best effort */ }
  }
  return { hub, logs, sessionRoot, install, close }
}

const turnInput = (provider, workspace) => ({
  sessionId: 'cowork-race',
  dshSessionId: 'cw-race',
  prompt: 'hello on the fallback route',
  provider,
  sections,
  hostTools: [],
  workspace,
  callbacks: callbacks(),
})

test('a fallback-route turn racing an in-flight prewarm ensure on the primary route releases that lock before its own ensure', async () => {
  const { hub, sessionRoot, install, close } = makeHub()
  const lock = { owner: null }
  const events = []
  const primary = makeKernel('primary', lock, events)
  const fallback = makeKernel('fallback', lock, events, {
    onPrompt: (dshId) => hub.controllersByDsh.get(dshId)?.handleTurnEnd({ kind: 'completed' }),
  })
  install('primary', primary)
  install('fallback', fallback)
  const workspace = { cwd: sessionRoot }
  const primaryGate = deferred()
  primary.ensureGate = primaryGate.promise

  try {
    // Turn entry: the agent prewarm goes out on the PRIMARY route and its
    // session/ensure is still in flight…
    const prewarm = hub.prewarmTurnAgent({
      sessionId: 'cowork-race', dshSessionId: 'cw-race', provider: route('primary'), sections, workspace,
    })
    await sleep(20)
    assert.deepEqual(events, ['primary:runtime', 'primary:ensure:start'], 'the prewarm is parked inside its ensure')

    // …when the quota fallback lands the turn on the OTHER route.
    const turn = hub.runTurn(turnInput(route('fallback'), workspace))
    await sleep(20)
    assert.ok(events.includes('primary:dispose:dropped'), 'the turn cross-slot dispose landed during the in-flight ensure and was dropped')

    // The prewarm's ensure now completes and takes the flock.
    primaryGate.resolve()
    const outcome = await turn
    await prewarm

    assert.equal(outcome.kind, 'completed', `the fallback turn must succeed: ${JSON.stringify(outcome).slice(0, 200)}`)
    assert.equal(lock.owner, fallback, 'the fallback kernel owns the session lock when the turn runs')
    assert.equal(events.includes('fallback:ensure:refused'), false, 'the turn ensure never contested a held lock')
    const at = (event) => events.indexOf(event)
    assert.ok(at('primary:ensure:done') >= 0 && at('primary:dispose:released') >= 0, 'the completed prewarm agent is released afterwards')
    assert.ok(at('primary:ensure:done') < at('primary:dispose:released'), 'release happens after the in-flight ensure settled')
    assert.ok(at('primary:dispose:released') < at('fallback:ensure:start'), 'and before the turn acquires on its own kernel')
    assert.equal(fallback.ensureCalls, 1, 'the turn ensure ran exactly once — no respawn or retry')
  } finally {
    await close()
  }
})

test('kernelForDsh prefers the active turn kernel over a stale kernelByDsh holder', async () => {
  const { hub, sessionRoot, install, close } = makeHub()
  const lock = { owner: null }
  const events = []
  const primary = makeKernel('primary', lock, events)
  let observedKernel = null
  const fallback = makeKernel('fallback', lock, events, {
    onPrompt: (dshId) => {
      const controller = hub.controllersByDsh.get(dshId)
      // Simulate the hand-off window where kernelByDsh still points at the old holder.
      hub.kernelByDsh.set(dshId, primary)
      observedKernel = hub.kernelForDsh(dshId)
      assert.equal(controller?.kernel, fallback, 'controller is bound to the turn kernel')
      assert.equal(observedKernel, fallback, 'routing prefers the active turn kernel')
      controller?.handleTurnEnd({ kind: 'completed' })
    },
  })
  install('primary', primary)
  install('fallback', fallback)
  try {
    const outcome = await hub.runTurn(turnInput(route('fallback'), { cwd: sessionRoot }))
    assert.equal(outcome.kind, 'completed')
    assert.equal(observedKernel, fallback)
  } finally {
    await close()
  }
})

test('an agent prewarm arriving after a turn owns the session neither re-pins nor ensures', async () => {
  const { hub, sessionRoot, install, close } = makeHub()
  const lock = { owner: null }
  const events = []
  const primary = makeKernel('primary', lock, events)
  const fallback = makeKernel('fallback', lock, events, {
    onPrompt: (dshId) => hub.controllersByDsh.get(dshId)?.handleTurnEnd({ kind: 'completed' }),
  })
  install('primary', primary)
  install('fallback', fallback)
  const workspace = { cwd: sessionRoot }
  // The turn is parked in slot setup — re-pinned, no controller yet.
  const fallbackBoot = deferred()
  fallback.runtimeGate = fallbackBoot.promise

  try {
    const turn = hub.runTurn(turnInput(route('fallback'), workspace))
    await sleep(20)
    assert.equal(hub.runtimeKeyByDsh.get('cw-race'), 'fallback', 'the turn re-pinned the session during setup')

    await hub.prewarmTurnAgent({
      sessionId: 'cowork-race', dshSessionId: 'cw-race', provider: route('primary'), sections, workspace,
    })

    fallbackBoot.resolve()
    const outcome = await turn
    assert.equal(outcome.kind, 'completed', `the turn must complete untouched: ${JSON.stringify(outcome).slice(0, 200)}`)
    assert.equal(primary.ensureCalls, 0, 'the prewarm must not ensure on a session a turn owns')
    assert.deepEqual(events.filter((e) => e.startsWith('primary:dispose')), [], 'and must not dispose anything for it')
    assert.equal(hub.runtimeKeyByDsh.get('cw-race'), 'fallback', 'the turn pin survives the prewarm')
    assert.equal(lock.owner, fallback)
  } finally {
    await close()
  }
})

test('a prewarm whose slot boot finishes after the turn re-pinned skips instead of taking the lock', async () => {
  const { hub, logs, sessionRoot, install, close } = makeHub()
  const lock = { owner: null }
  const events = []
  const primary = makeKernel('primary', lock, events)
  const fallback = makeKernel('fallback', lock, events, {
    onPrompt: (dshId) => hub.controllersByDsh.get(dshId)?.handleTurnEnd({ kind: 'completed' }),
  })
  install('primary', primary)
  install('fallback', fallback)
  const workspace = { cwd: sessionRoot }
  // The prewarm is parked in the primary slot's boot, already past its pin.
  const primaryBoot = deferred()
  primary.runtimeGate = primaryBoot.promise

  try {
    const prewarm = hub.prewarmTurnAgent({
      sessionId: 'cowork-race', dshSessionId: 'cw-race', provider: route('primary'), sections, workspace,
    })
    await sleep(20)
    assert.equal(hub.runtimeKeyByDsh.get('cw-race'), 'primary', 'the prewarm pinned the session before its boot')

    const outcome = await hub.runTurn(turnInput(route('fallback'), workspace))
    assert.equal(outcome.kind, 'completed', `the turn must complete untouched: ${JSON.stringify(outcome).slice(0, 200)}`)
    assert.equal(lock.owner, fallback)

    primaryBoot.resolve()
    await prewarm

    assert.equal(primary.ensureCalls, 0, 'the prewarm must not ensure on a slot the session left')
    assert.equal(lock.owner, fallback, 'the live turn agent keeps the lock — no dispose, no second owner')
    const agentLog = logs.find((l) => l.message.includes('dshTurnHub.prewarmTurnAgent'))
    assert.ok(agentLog, 'the prewarm outcome is observable in the hub log')
    assert.equal(agentLog.detail.skipped, 'repinned', 'the skip names the superseded pin')
    assert.equal(agentLog.detail.resumed, false)
  } finally {
    await close()
  }
})
