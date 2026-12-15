// Upstream "unknown variant `tool_removal`" 422 deserialization wedge.
//
// A cowork session whose durable history contains a tool-registry developer
// event with a `tool_removal` content block can become permanently unreadable
// by gateways whose Messages content enum implements `tool_addition` but not
// `tool_removal`: every later turn replays the same block and dies with HTTP
// 422 `unknown variant `tool_removal``, while the generic transient-resume
// ladder keeps re-sending the identical history ("wait and retry" behavior
// that can never succeed on a wedged session — 2026-10-18 session 3144cb1a
// logged 44 alternating auth-failed/tool_removal pairs that all read
// "transient network failure"). Field incidents: macOS 2026-10-08 and
// Windows 2026-10-14 (two sessions wedged in the same second), both predating
// the write-side `-gw` route-key closure in claudeSettings.ts
// (dshPiAiRouteKey) and the dsh-runtime `addition-only` declaration.
//
// The fix: (1) fingerprint the wedge (isToolRemovalDeserializationWedgeError,
// message-anchored like the Zhipu gateway fingerprint — the kernel-normalized
// code varies across gateways), (2) keep wedge-degraded turns out of the
// transient-resume ladder and the GT-02 fallback chain, settling terminally
// with a cause-naming notice, and (3) re-send the turn ONCE per session in
// the universally-compatible request shape (developer tool-change messages
// stripped from requests, full tool declarations per request) by riding the
// `-gw` twin route key — the hub re-pins the live dsh session, so the JSONL
// history carries over.
//
// Host-side boundary: the actual request serialization (which blocks leave
// the host) lives inside the pinned dsh-runtime kernel; the `-gw` route key
// is the host-side selector for the compatible shape (tests/
// coworkDshRouteKeySync.test.mjs pins the host/runtime mirror). The strongest
// host-side assertion here is that wedge-degraded resends ride a `-gw`-keyed
// route and no attempt ever rides a resume cue naming a network blip.
//
// Requires: npm run compile:electron

import assert from 'node:assert/strict'
import test from 'node:test'
import Module from 'node:module'
import fs from 'node:fs'
import path from 'node:path'

const require = Module.createRequire(import.meta.url)

// coworkLog writes <userData>/logs/cowork.log; the electron mock below maps
// userData here, so the wedge/terminal lines can be asserted on the real file.
const coworkLogPath = () =>
  path.join(process.cwd(), '.cowork-temp', 'dsh-wedge-userData', 'logs', 'cowork.log')

function loadModules() {
  const originalLoad = Module._load
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === 'electron') {
      return {
        app: {
          isPackaged: false,
          getAppPath: () => process.cwd(),
          getPath: (name) => path.join(process.cwd(), '.cowork-temp', `dsh-wedge-${name}`),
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
      assistantReply: require('../dist-electron/main/libs/coworkAssistantReply.js'),
    }
  } finally {
    Module._load = originalLoad
  }
}

class RecordingStore {
  constructor() {
    this.messages = []
    this.sessions = new Map()
  }
  getSession(id) { return this.sessions.get(id) ?? null }
  getSessionWithoutMessages(id) { return this.getSession(id) }
  getConfig() { return {} }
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

// The primary provider rides the anthropic apiFormat (the only format whose
// catalog behavior serializes tool-registry changes into session history), a
// custom gateway name, and a third-party base URL — the exact surface where
// the wedge is reachable. The fallback brain stays openai-format to prove the
// wedge never hops providers.
function installApiConfig(claudeSettings, overrides = {}) {
  const fakeConfigStore = {
    get: (key) => {
      if (key !== 'app_config') return undefined
      return {
        api: { key: 'sk-a', baseUrl: 'http://primary.example/v1' },
        model: {
          availableModels: [{ id: 'mock-a1', name: 'mock-a1' }, { id: 'mock-b1', name: 'mock-b1' }],
          defaultModel: overrides.defaultModel ?? 'mock-a1',
          defaultProvider: overrides.defaultProvider ?? 'gw-a',
        },
        providers: {
          'gw-a': {
            enabled: true,
            apiKey: 'sk-a',
            baseUrl: 'http://primary.example/v1',
            apiFormat: 'anthropic',
            models: [{ id: 'mock-a1', name: 'mock-a1', contextWindow: 32768, maxOutputTokens: 4096 }],
          },
          'gw-b': {
            enabled: true,
            apiKey: 'sk-b',
            baseUrl: 'http://fallback.example/v1',
            apiFormat: 'openai',
            models: [{ id: 'mock-b1', name: 'mock-b1', contextWindow: 64000, maxOutputTokens: 8192 }],
          },
          ...overrides.providers,
        },
        dshKernelEnabled: true,
      }
    },
  }
  claudeSettings.setStoreGetter(() => fakeConfigStore)
}

const BOT_WITH_FALLBACK = {
  id: 1,
  name: 'Wedge Bot',
  llm_id: 'mock-a1',
  llm_provider: 'gw-a',
  fallback_llm_id: 'mock-b1',
  fallback_llm_provider: 'gw-b',
}

// The verbatim field-observed 422 shape (2026-10-14 Windows host, one warrant
// two sessions wedged in the same second): an upstream deserialization error
// whose unknown-variant name is `tool_removal`, anchored to the
// messages[N].content position. The kernel-normalized code varies by gateway
// (SERVER here — exactly how the field pairs ended up riding the transient
// ladder), so the fingerprint is message-anchored, not code-anchored.
function toolRemovalWedgeError(code = 'SERVER', quote = '`') {
  return {
    kind: 'error',
    error: {
      code,
      message: `Failed to deserialize the JSON body into a target type: messages[72].content: unknown variant ${quote}tool_removal${quote}, expected one of text, image, document, thinking, server_tool_use, tool_use, tool_result, web_search_tool_result, tool_addition at line 1 column 18888`,
    },
  }
}

const transientError = () => ({ kind: 'error', error: { code: 'TIMEOUT', message: 'request timed out' } })

// Drive one or more sequential runDshSessionLocal turns on ONE runner so the
// per-session wedge bookkeeping (resend-once, unhealthy marking) carries
// across turns. `callScript(input, callNo)` decides every hub.runTurn outcome
// (callNo is global, 1-based, across turns). runDshSessionLocal's own promise
// is the sequencing primitive — the error settlement path never emits
// 'complete', so awaiting that event here would hang on wedged turns.
async function driveTurns({ sessionId, metabot, turnCount, callScript, sessionRow = {}, configOverrides = {} }) {
  const { runner: runnerModule, claudeSettings, assistantReply } = loadModules()
  const { CoworkRunner } = runnerModule
  installApiConfig(claudeSettings, configOverrides)

  const store = new RecordingStore()
  const runner = new CoworkRunner(store, {
    getMetabotById: (id) => (metabot && id === metabot.id ? metabot : null),
  })

  const runTurnCalls = []
  runner.dshTurnHub = {
    runTurn: async (input) => {
      runTurnCalls.push(input)
      return callScript(input, runTurnCalls.length)
    },
    prewarmTurnSlot: async () => undefined,
    cancel: async () => undefined,
    cancelAgent: async () => undefined,
    forceSettle: () => undefined,
    usageProjection: async () => null,
    compact: async () => ({ ok: true, compacted: false }),
  }

  store.sessions.set(sessionId, { id: sessionId, executionMode: 'local', metabotId: metabot?.id ?? null, ...sessionRow, messages: [] })
  const errors = []
  runner.on('error', (sid, error) => errors.push({ sid, error }))
  runner.on('permissionRequest', () => undefined)

  const turnPrompts = ['WEDGE_PROBE do the task', 'WEDGE_PROBE second turn', 'WEDGE_PROBE third turn']
  for (let turn = 0; turn < Math.min(turnCount, turnPrompts.length); turn += 1) {
    const activeSession = {
      sessionId,
      claudeSessionId: null,
      workspaceRoot: process.cwd(),
      confirmationMode: 'modal',
      pendingPermission: null,
      abortController: new AbortController(),
      executionMode: 'local',
      localTurnState: 'none',
      permissionMode: 'default',
      readFiles: new Map(),
    }
    runner.activeSessions.set(sessionId, activeSession)
    await runner.runDshSessionLocal(activeSession, turnPrompts[turn], process.cwd(), 'You are Alice.')
  }

  return {
    runner,
    store,
    runTurnCalls,
    errors,
    sessionRow: store.sessions.get(sessionId),
    assistantReply,
    TOOL_REMOVAL_WEDGE_RESUME_PROMPT: assistantReply.TOOL_REMOVAL_WEDGE_RESUME_PROMPT,
    TRANSIENT_TURN_RESUME_PROMPT: assistantReply.TRANSIENT_TURN_RESUME_PROMPT,
    resolveToolRemovalCompatibleRoute: runnerModule.resolveToolRemovalCompatibleRoute,
    isToolRemovalDeserializationWedgeError: assistantReply.isToolRemovalDeserializationWedgeError,
  }
}

// ---------------------------------------------------------------------------
// Fingerprint unit coverage
// ---------------------------------------------------------------------------

test('the verbatim field 422 body fingerprints as a tool_removal deserialization wedge', () => {
  const { isToolRemovalDeserializationWedgeError } = loadModules().assistantReply
  assert.equal(isToolRemovalDeserializationWedgeError(toolRemovalWedgeError()), true, 'backtick variant (field shape)')
  assert.equal(isToolRemovalDeserializationWedgeError(toolRemovalWedgeError('SERVER', "'")), true, 'single-quote variant')
  assert.equal(isToolRemovalDeserializationWedgeError(toolRemovalWedgeError('INVALID_REQUEST', '"')), true, 'double-quote variant rides too — the code must not gate the fingerprint')
})

test('the wedge fingerprint rejects look-alikes: multimodal family, tool_addition, non-deserialize text, non-error outcomes', () => {
  const { isToolRemovalDeserializationWedgeError } = loadModules().assistantReply
  assert.equal(isToolRemovalDeserializationWedgeError({ kind: 'error', error: { code: 'INVALID_REQUEST', message: 'messages[3].content: unknown variant `image`, expected one of text, image' } }), false, 'the image/document family stays with the multimodal classifier')
  assert.equal(isToolRemovalDeserializationWedgeError({ kind: 'error', error: { code: 'INVALID_REQUEST', message: 'messages[3].content: unknown variant `tool_addition`, expected one of text, tool_addition' } }), false, 'deliberately scoped to tool_removal — rejecting tool_addition is a different gateway defect')
  assert.equal(isToolRemovalDeserializationWedgeError({ kind: 'error', error: { code: 'SERVER', message: 'the provider docs mention unknown variant tool_removal somewhere' } }), false, 'the deserialize envelope (messages[N].content) is required, not just any mention')
  assert.equal(isToolRemovalDeserializationWedgeError({ kind: 'error', error: { code: 'SERVER', message: 'upstream unavailable' } }), false, 'plain errors never fingerprint')
  assert.equal(isToolRemovalDeserializationWedgeError({ kind: 'error', error: { code: 'SERVER' } }), false, 'an error without a message never fingerprints')
  assert.equal(isToolRemovalDeserializationWedgeError({ kind: 'completed' }), false, 'non-error outcomes never fingerprint')
  assert.equal(isToolRemovalDeserializationWedgeError(null), false)
})

test('the compatible-shape twin route: -gw key on anthropic routes only, never double-suffixed', () => {
  const { resolveToolRemovalCompatibleRoute } = loadModules().runner
  const anthropicRoute = { provider: 'gw-a', apiFormat: 'anthropic', baseUrl: 'http://primary.example/v1', apiKey: 'sk-a', model: 'mock-a1' }
  assert.deepEqual(resolveToolRemovalCompatibleRoute(anthropicRoute), {
    provider: 'gw-a-gw',
    apiFormat: 'anthropic',
    baseUrl: 'http://primary.example/v1',
    apiKey: 'sk-a',
    model: 'mock-a1',
  }, 'the twin keeps endpoint/credential/model and only re-keys the provider so the kernel rides the compatible shape')
  assert.equal(resolveToolRemovalCompatibleRoute({ ...anthropicRoute, apiFormat: 'openai' }), null, 'openai-format routes never serialize tool-registry changes — no twin')
  assert.equal(resolveToolRemovalCompatibleRoute({ ...anthropicRoute, provider: 'gw-a-gw' }), null, 'a route already riding the compatible shape needs no twin')
})

// ---------------------------------------------------------------------------
// Ladder behavior
// ---------------------------------------------------------------------------

test('a wedge 422 re-sends once on the -gw twin route and completes — no transient resumes, no fallback hop', async () => {
  const result = await driveTurns({
    sessionId: 'wedge-resend-success',
    metabot: BOT_WITH_FALLBACK,
    turnCount: 1,
    callScript: (_input, callNo) => (callNo === 1 ? toolRemovalWedgeError() : { kind: 'completed' }),
  })

  assert.equal(result.runTurnCalls.length, 2, '1 wedged attempt + 1 compatible-shape resend (no 3x transient resumes, no fallback brain)')
  const [initial, resend] = result.runTurnCalls
  assert.equal(initial.provider.key, 'gw-a')
  assert.match(initial.prompt, /WEDGE_PROBE do the task/)
  assert.equal(resend.provider.key, 'gw-a-gw', 'the resend rides the -gw twin route key — the host-side selector for the compatible no-tool-change shape')
  assert.equal(resend.provider.baseUrl, initial.provider.baseUrl, 'same endpoint, same credential plane')
  assert.equal(resend.provider.model, initial.provider.model)
  assert.equal(resend.dshSessionId, initial.dshSessionId, 'the hub re-pin keeps the JSONL history on the twin route')
  assert.equal(resend.prompt, result.TOOL_REMOVAL_WEDGE_RESUME_PROMPT, 'the resend cue names the real cause, never the generic transient blip')
  assert.notEqual(resend.prompt, result.TRANSIENT_TURN_RESUME_PROMPT)
  assert.equal(result.sessionRow?.status, 'completed', 'the turn completes on the compatible shape')
  assert.equal(result.errors.length, 0, 'no session error is surfaced when the resend heals the turn')
})

test('a wedge 422 whose resend also fails settles terminally — no transient ladder, no fallback hop, cause-naming error', async () => {
  const result = await driveTurns({
    sessionId: 'wedge-resend-terminal',
    metabot: BOT_WITH_FALLBACK,
    turnCount: 1,
    callScript: (_input, callNo) => (callNo === 1 ? toolRemovalWedgeError() : transientError()),
  })

  assert.equal(result.runTurnCalls.length, 2, 'wedged attempt + the single resend; a failed resend must NOT fall into the 3x transient resumes or the GT-02 fallback brain')
  for (const call of result.runTurnCalls) {
    assert.notEqual(call.provider.key, 'gw-b', 'the fallback brain is never consulted for a wedge')
    assert.notEqual(call.prompt, result.TRANSIENT_TURN_RESUME_PROMPT, 'the generic transient resume cue is never sent at a wedge')
  }
  assert.equal(result.sessionRow?.status, 'error', 'the wedge settles as a terminal session error')
  assert.equal(result.errors.length, 1)
  assert.match(result.errors[0].error, /tool_removal/, 'the raw failure detail is surfaced')
  assert.match(result.errors[0].error, /terminal/, 'the settlement notice names the wedge as terminal, not transient')

  const logText = fs.readFileSync(coworkLogPath(), 'utf-8')
  assert.ok(
    logText.includes('tool_removal deserialization wedge'),
    'the wedge WARN is written to cowork.log with its own fingerprint name',
  )
  assert.ok(
    logText.includes('unhealthy'),
    'the session is marked unhealthy in the ops log after the resend fails',
  )
})

test('a wedged session settles every later turn terminally with no second resend (once per session)', async () => {
  const result = await driveTurns({
    sessionId: 'wedge-repeat-turns',
    metabot: BOT_WITH_FALLBACK,
    turnCount: 2,
    callScript: () => toolRemovalWedgeError(),
  })

  assert.equal(result.runTurnCalls.length, 3, 'turn 1: attempt + resend; turn 2: attempt only — the compatible-shape resend runs once per session')
  assert.equal(result.runTurnCalls[0].provider.key, 'gw-a')
  assert.equal(result.runTurnCalls[1].provider.key, 'gw-a-gw')
  assert.equal(result.runTurnCalls[2].provider.key, 'gw-a', 'the second wedged turn stays on the primary route — no twin resend again')
  assert.equal(result.sessionRow?.status, 'error')
  assert.equal(result.errors.length, 2, 'both turns settle as terminal session errors')
  for (const entry of result.errors) {
    assert.match(entry.error, /tool_removal/, 'each settlement names the real cause')
  }
})

test('negative control: a plain SERVER outage (no tool_removal fingerprint) keeps the existing transient ladder and fallback chain', async () => {
  const result = await driveTurns({
    sessionId: 'wedge-negative-control',
    metabot: BOT_WITH_FALLBACK,
    turnCount: 1,
    callScript: () => ({ kind: 'error', error: { code: 'SERVER', message: '503 upstream unavailable' } }),
  })

  assert.ok(result.runTurnCalls.length >= 5, '1 initial + 3 primary resumes + fallback attempts — the ladder still rides for non-wedge SERVER errors')
  assert.equal(result.sessionRow?.status, 'error')
  assert.equal(result.errors.length, 1)
})
