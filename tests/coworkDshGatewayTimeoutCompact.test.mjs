// Gateway request-read timeout (HTTP 408, no body) inside the transient-resume
// ladder. The kernel reports the gateway's bodiless 408 on the generic
// PI_AI_ERROR code; a same-request replay only helps when the timeout was a
// blip. When the first replay reproduces it, the gateway is still timing out
// while reading the request, so the ladder compacts the session history in
// place before the next replay (a far smaller request). An exhausted ladder
// settles with a notice that names the cause instead of the raw SDK template.
//
// Host-side coverage only: the DSH turn hub is faked (no dsh-runtime spawn),
// so this file does NOT need dsh-runtime/node_modules.
//
// Requires: pnpm run compile:electron

import assert from 'node:assert/strict'
import test from 'node:test'
import Module from 'node:module'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const require = Module.createRequire(import.meta.url)

// The logger resolves its file from electron's userData on first write, so the
// stub must point every test in this process at one disposable directory.
const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'idbots-408-compact-'))
// The stub's app.getPath('userData') returns <tmp>/userData, so that is the
// directory the logger appends `logs/cowork.log` to.
const logPath = path.join(userData, 'userData', 'logs', 'cowork.log')

const loaded = (() => {
  const originalLoad = Module._load
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === 'electron') {
      return {
        app: {
          isPackaged: false,
          getAppPath: () => process.cwd(),
          getPath: (name) => path.join(userData, name),
        },
        session: { defaultSession: { resolveProxy: async () => 'DIRECT' } },
      }
    }
    return originalLoad.apply(this, arguments)
  }
  try {
    return {
      runner: require('../dist-electron/main/libs/coworkRunner.js'),
      claudeSettings: require('../dist-electron/main/libs/claudeSettings.js'),
      coworkLogger: require('../dist-electron/main/libs/coworkLogger.js'),
      studioTurnErrorCopy: require('../dist-electron/main/shared/studioTurnErrorCopy.js'),
    }
  } finally {
    Module._load = originalLoad
  }
})()

test.after(() => {
  try { fs.rmSync(userData, { recursive: true, force: true }) } catch {}
})

class RecordingStore {
  constructor() {
    this.messages = []
    this.sessions = new Map()
  }
  getSession(id) { return this.sessions.get(id) ?? null }
  getSessionWithoutMessages(id) { return this.getSession(id) }
  getConfig() { return {} }
  getMetabotIdForSession() { return null }
  updateSession(id, updates) {
    const existing = this.sessions.get(id) ?? { id }
    this.sessions.set(id, { ...existing, ...updates })
  }
  addMessage(sessionId, message) {
    const stored = { id: `m-${this.messages.length + 1}`, timestamp: Date.now(), ...message }
    this.messages.push({ sessionId, ...stored })
    return stored
  }
  updateMessage(sessionId, messageId, updates) {
    const entry = this.messages.find((m) => m.sessionId === sessionId && m.id === messageId)
    if (!entry) return
    if (updates.content !== undefined) entry.content = updates.content
    if (updates.metadata !== undefined) entry.metadata = { ...(entry.metadata ?? {}), ...updates.metadata }
  }
  getConversationSourceContextBySession() {
    return { hasSourceContext: false }
  }
  getMemoryBackend() {
    const noMemories = () => []
    return {
      getEffectiveMemoryPolicyForSession: () => ({ memoryEnabled: false }),
      resolveMetabotIdForMemory: () => 1,
      applyTurnMemoryUpdates: async () => ({}),
      listUserMemories: noMemories,
      listDailySummaries: noMemories,
      searchDailySummaries: noMemories,
    }
  }
  getSessionUsageStats() { return null }
}

function installApiConfig(claudeSettings) {
  const fakeConfigStore = {
    get: (key) => {
      if (key !== 'app_config') return undefined
      return {
        api: { key: 'sk-a', baseUrl: 'http://primary.example/v1' },
        model: {
          availableModels: [{ id: 'mock-a1', name: 'mock-a1' }],
          defaultModel: 'mock-a1',
          defaultProvider: 'gw-a',
        },
        providers: {
          'gw-a': {
            enabled: true,
            apiKey: 'sk-a',
            baseUrl: 'http://primary.example/v1',
            apiFormat: 'openai',
            models: [{ id: 'mock-a1', name: 'mock-a1', contextWindow: 32768, maxOutputTokens: 4096 }],
          },
        },
        dshKernelEnabled: true,
      }
    },
  }
  claudeSettings.setStoreGetter(() => fakeConfigStore)
}

const GATEWAY_408 = { kind: 'error', error: { code: 'PI_AI_ERROR', message: '408 status code (no body)' } }
const TRANSPORT = { kind: 'error', error: { code: 'TRANSPORT', message: 'other side closed' } }
const DONE = { kind: 'completed' }

/** A fake DSH turn hub whose `runTurn` replays `script` in order (the last entry repeats). */
function makeHub(script, { compactResult = { ok: true, compacted: true, shadowedItemCount: 3, shadowedTokenCount: 512 }, onCompact } = {}) {
  const calls = { turn: 0, compact: 0 }
  return {
    calls,
    hub: {
      runTurn: async () => {
        calls.turn += 1
        return script[Math.min(calls.turn - 1, script.length - 1)]
      },
      compact: async () => {
        calls.compact += 1
        if (typeof onCompact === 'function') onCompact()
        if (compactResult === 'hang') return await new Promise(() => {})
        if (compactResult instanceof Error) throw compactResult
        return compactResult
      },
      prewarmTurnAgent: async () => undefined,
      prewarmTurnSlot: async () => undefined,
      cancel: async () => undefined,
      cancelAgent: async () => undefined,
      forceSettle: () => undefined,
      usageProjection: async () => null,
    },
  }
}

async function driveTurn(script, options = {}) {
  const { CoworkRunner } = loaded.runner
  installApiConfig(loaded.claudeSettings)

  const abortController = new AbortController()
  const onCompact = options.abortDuringCompact
    ? () => { abortController.abort() }
    : options.onCompact
  const { hub, calls } = makeHub(script, { ...options, onCompact })
  const store = new RecordingStore()
  const runner = new CoworkRunner(store, {})
  runner.dshTurnHub = hub

  const sessionId = `gateway-408-${Math.random().toString(36).slice(2, 8)}`
  const activeSession = {
    sessionId,
    claudeSessionId: null,
    workspaceRoot: process.cwd(),
    confirmationMode: 'modal',
    pendingPermission: null,
    abortController,
    executionMode: 'local',
    localTurnState: 'none',
    permissionMode: 'default',
    readFiles: new Map(),
  }
  // Sentinel: the volatile-block dedup state must be dropped by a successful
  // compaction so the replay re-anchors those blocks in the compacted window.
  runner.volatileDedupBySessionId.set(sessionId, new Map([['sentinel', true]]))
  runner.activeSessions.set(sessionId, activeSession)
  store.sessions.set(sessionId, { id: sessionId, executionMode: 'local', metabotId: null, messages: [] })
  const events = { error: [], complete: 0 }
  runner.on('error', (sid, message) => events.error.push({ sid, message }))
  runner.on('complete', () => { events.complete += 1 })
  runner.on('permissionRequest', () => undefined)

  // The log file is shared by every test in this process; only the entries
  // appended during this turn belong to this test.
  const logOffset = fs.existsSync(logPath) ? fs.statSync(logPath).size : 0
  await runner.runDshSessionLocal(activeSession, 'please continue the work', process.cwd(), 'You are Alice.')

  loaded.coworkLogger.flushCoworkLogSync()
  const log = fs.existsSync(logPath) ? fs.readFileSync(logPath).subarray(logOffset).toString('utf8') : ''
  return { runner, store, calls, events, activeSession, sessionId, log }
}

test('a 408 that survives the first replay compacts the history once, then the lighter replay completes', async () => {
  const { calls, events, store, runner, activeSession, sessionId, log } = await driveTurn([GATEWAY_408, GATEWAY_408, DONE])

  assert.deepEqual(calls, { turn: 3, compact: 1 }, 'original attempt + one plain replay, one compaction, then the replay after it')
  assert.equal(events.complete, 1, 'the turn completes')
  assert.equal(events.error.length, 0, 'no error is surfaced')
  const notice = store.messages.find((m) => m.sessionId === sessionId && m.type === 'system' && /网关读取请求超时|Gateway request-read timeout|gateway timed out while reading/.test(String(m.content)))
  assert.ok(notice, 'the compaction is announced in the transcript')
  assert.equal(runner.volatileDedupBySessionId.has(sessionId), false, 'the volatile-block dedup state is invalidated like the manual compaction path')
  assert.equal(activeSession.pendingCacheBreakReason, 'compaction')
  assert.match(log, /history compaction before the replay/, 'the compaction is logged')
})

test('a 408 that clears on the first replay never compacts', async () => {
  const { calls, events } = await driveTurn([GATEWAY_408, DONE])

  assert.deepEqual(calls, { turn: 2, compact: 0 }, 'one plain replay is enough for a blip; compaction is reserved for a reproduced timeout')
  assert.equal(events.complete, 1)
  assert.equal(events.error.length, 0)
})

test('other transient failures keep the plain resume ladder and never compact', async () => {
  const { calls, events, log } = await driveTurn([TRANSPORT])

  assert.equal(calls.turn, 4, 'the original attempt plus the full resume budget')
  assert.equal(calls.compact, 0, 'compaction is specific to the gateway request-read timeout')
  assert.equal(events.error.length, 1)
  assert.match(events.error[0].message, /暂时不可达|transport-class failure/)
  assert.doesNotMatch(log, /history compaction/)
})

test('an exhausted 408 ladder settles with the raw 408 detail and a single non-contradictory cause notice', async () => {
  const { calls, events, log } = await driveTurn([GATEWAY_408], { compactResult: { ok: false, code: 'busy', message: 'agent is not idle' } })

  assert.deepEqual(calls, { turn: 4, compact: 1 }, 'the full resume budget runs and compaction is attempted exactly once')
  assert.equal(events.error.length, 1)
  const message = events.error[0].message
  assert.match(message, /^DSH turn failed: 408 status code \(no body\)/, 'the raw 408 detail is preserved')
  assert.doesNotMatch(message, /恢复后重发即可|transport-class failure/, 'does not contradict the 408 notice with resend-as-is transport wording')
  assert.match(message, /网关读取请求超时|Gateway request-read timeout/, 'the cause is spelled out')
  assert.match(log, /history compaction before the replay/, 'the compaction attempt is logged')

  const copy = loaded.studioTurnErrorCopy.describeStudioTurnError(message, 'zh')
  assert.equal(copy.reason, '模型网关没能及时收到这一轮的请求', 'the Studio surface maps the settled message to the gateway-timeout copy')
})

test('a single 408 after a transport blip does not compact; a reproduced 408 compacts once', async () => {
  const single = await driveTurn([TRANSPORT, GATEWAY_408, DONE])
  assert.deepEqual(single.calls, { turn: 3, compact: 0 }, 'one isolated 408 does not trigger compaction')
  assert.equal(single.events.complete, 1)

  const reproduced = await driveTurn([TRANSPORT, GATEWAY_408, GATEWAY_408, DONE])
  assert.deepEqual(reproduced.calls, { turn: 4, compact: 1 }, 'compacts once after the second 408')
  assert.equal(reproduced.events.complete, 1)
})

test('aborting while compaction runs stops the resume loop without issuing another turn', async () => {
  const { calls, events, store, sessionId } = await driveTurn([GATEWAY_408, GATEWAY_408, DONE], { abortDuringCompact: true })

  assert.deepEqual(calls, { turn: 2, compact: 1 }, 'no third turn is issued after abort during compaction')
  assert.equal(events.error.length, 0)
  const aborted = store.messages.find((m) => m.sessionId === sessionId && m.type === 'system' && m.metadata?.turnAborted === true)
  assert.ok(aborted, 'settles through the normal abort path')
})

test('a hung compaction times out and the resume ladder continues', async () => {
  const prev = process.env.IDBOTS_GATEWAY_TIMEOUT_COMPACT_MS
  process.env.IDBOTS_GATEWAY_TIMEOUT_COMPACT_MS = '25'
  try {
    const { calls, events, log } = await driveTurn([GATEWAY_408, GATEWAY_408, DONE], { compactResult: 'hang' })
    assert.deepEqual(calls, { turn: 3, compact: 1 }, 'timeout must not block the replay')
    assert.equal(events.complete, 1, 'the turn completes after the timed-out compaction')
    assert.match(log, /history compaction timed out; replaying without it/)
  } finally {
    if (prev === undefined) delete process.env.IDBOTS_GATEWAY_TIMEOUT_COMPACT_MS
    else process.env.IDBOTS_GATEWAY_TIMEOUT_COMPACT_MS = prev
  }
})

test('aborting a hung compaction settles promptly without another turn', async () => {
  const race = await Promise.race([
    driveTurn([GATEWAY_408, GATEWAY_408, DONE], { compactResult: 'hang', abortDuringCompact: true }),
    new Promise((_, reject) => setTimeout(() => reject(new Error('abort did not release the hung compaction')), 2000)),
  ])
  assert.deepEqual(race.calls, { turn: 2, compact: 1 }, 'no third turn after aborted hung compaction')
  const aborted = race.store.messages.find((m) => m.sessionId === race.sessionId && m.type === 'system' && m.metadata?.turnAborted === true)
  assert.ok(aborted, 'settles through the normal abort path')
})

test('a compaction that throws leaves the resume ladder intact', async () => {
  const { calls, events, log } = await driveTurn([GATEWAY_408, GATEWAY_408, DONE], { compactResult: new Error('JSON-RPC input closed') })

  assert.deepEqual(calls, { turn: 3, compact: 1 })
  assert.equal(events.complete, 1, 'the turn still completes on the replay after the failed compaction')
  assert.equal(events.error.length, 0)
  assert.match(log, /history compaction failed; replaying without it/)
})

test('proxy retry diagnostics record UTF-8 request byte size and the time each 408 took', async () => {
  const proxy = require('../dist-electron/main/libs/coworkOpenAICompatProxy.js')
  const payload = { model: 'mock-a1', messages: [{ role: 'user', content: '中'.repeat(500) }] }
  const expectedBytes = Buffer.byteLength(JSON.stringify(payload), 'utf8')
  const targetURL = 'http://primary.example/v1/chat/completions'

  const logOffset = fs.existsSync(logPath) ? fs.statSync(logPath).size : 0
  let sends = 0
  const recovered = await proxy.sendUpstreamRequestWithTransientRetry(
    async () => {
      sends += 1
      return sends < 3
        ? new Response('', { status: 408 })
        : new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } })
    },
    payload,
    targetURL,
  )
  assert.equal(recovered.status, 200, 'the existing bounded retry still recovers a transient 408')
  assert.equal(sends, 3)

  let exhaustedSends = 0
  const exhausted = await proxy.sendUpstreamRequestWithTransientRetry(
    async () => {
      exhaustedSends += 1
      return new Response('', { status: 408 })
    },
    payload,
    targetURL,
  )
  assert.equal(exhausted.status, 408, 'a 408 on the final attempt is still surfaced to the caller as-is')
  assert.equal(exhaustedSends, 3)

  loaded.coworkLogger.flushCoworkLogSync()
  const log = fs.readFileSync(logPath).subarray(logOffset).toString('utf8')
  assert.match(log, /upstream returned 408 on attempt 1\/3; retrying/)
  assert.match(log, /upstream returned 408 on the final attempt 3\/3; surfacing it to the caller/)
  assert.match(log, /elapsedMs: \d+/, 'time-to-408 tells a slow upload from a stalled connection')
  assert.ok(log.includes(`payloadBytes: ${expectedBytes}`), `expected UTF-8 byte count ${expectedBytes} in retry log`)
})
