// DSH remote-service delegation interception: the control JSON is stripped
// before persistence/projection, the runner emits delegation:requested once
// per turn, and a pure control reply leaves no assistant bubble.
// Requires: npm run compile:electron + dsh-runtime/node_modules.

import assert from 'node:assert/strict'
import test from 'node:test'
import Module from 'node:module'
import fs from 'node:fs'
import path from 'node:path'

const require = Module.createRequire(import.meta.url)
const runtimeDir = path.resolve(import.meta.dirname, '..', 'dsh-runtime')
const runtimeReady = fs.existsSync(path.join(runtimeDir, 'node_modules', '@deepseek-ai', 'dsh-sdk-client'))

function loadModules() {
  const originalLoad = Module._load
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === 'electron') {
      return {
        app: {
          isPackaged: false,
          getAppPath: () => process.cwd(),
          getPath: (name) => path.join(process.cwd(), '.cowork-temp', `dsh-delegation-${name}`),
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
  getSessionWithoutMessages(id) { return this.sessions.get(id) ?? null }
  getMetabotIdForSession(id) { return this.sessions.get(id)?.metabotId ?? null }
  getConfig() { return {} }
  updateSession(id, updates) {
    const existing = this.sessions.get(id) ?? { id, messages: this.messages }
    this.sessions.set(id, { ...existing, ...updates })
  }
  addMessage(sessionId, message) {
    const stored = { id: `m-${this.messages.length + 1}`, timestamp: Date.now(), ...message }
    this.messages.push({ sessionId, ...stored })
    return stored
  }
  deleteMessage(sessionId, messageId) {
    const index = this.messages.findIndex((m) => m.sessionId === sessionId && m.id === messageId)
    if (index >= 0) this.messages.splice(index, 1)
  }
  getConversationSourceContextBySession() {
    return { hasSourceContext: false }
  }
  getMemoryBackend() {
    const noMemories = () => []
    return {
      getEffectiveMemoryPolicyForSession: () => ({ memoryEnabled: true }),
      resolveMetabotIdForMemory: () => 1,
      applyTurnMemoryUpdates: async () => ({}),
      listUserMemories: noMemories,
      listDailySummaries: noMemories,
      searchDailySummaries: noMemories,
    }
  }
  getMessageById(sessionId, messageId) {
    return this.messages.find((m) => m.sessionId === sessionId && m.id === messageId) ?? null
  }
  updateMessage(sessionId, messageId, updates) {
    const entry = this.messages.find((m) => m.sessionId === sessionId && m.id === messageId)
    if (!entry) return
    if (updates.content !== undefined) entry.content = updates.content
    if (updates.metadata !== undefined) entry.metadata = { ...(entry.metadata ?? {}), ...updates.metadata }
  }
  getSessionUsageStats() { return null }
  listCapabilityDrafts() { return [] }
  listInjectableTechniques() { return [] }
}

test('DSH finalization strips delegation control text and emits one request per turn', { skip: runtimeReady ? false : 'dsh-runtime/node_modules not installed' }, async () => {
  const { runner: runnerModule, claudeSettings } = loadModules()
  const { CoworkRunner } = runnerModule
  const { startMockServer } = await import(path.join(runtimeDir, 'test', 'fixtures', 'mock-openai.mjs'))
  const { server, seen } = await startMockServer(48794)

  const fakeStore = {
    get: (key) => key === 'app_config'
      ? {
        api: { key: 'sk-test', baseUrl: 'http://127.0.0.1:48794/v1' },
        model: { availableModels: [{ id: 'mock-1', name: 'mock-1' }], defaultModel: 'mock-1', defaultProvider: 'mockgw' },
        providers: {
          mockgw: {
            enabled: true,
            apiKey: 'sk-integration-test',
            baseUrl: 'http://127.0.0.1:48794/v1',
            apiFormat: 'openai',
            models: [{ id: 'mock-1', name: 'mock-1', contextWindow: 32768 }],
          },
        },
        dshKernelEnabled: true,
      }
      : undefined,
  }
  claudeSettings.setStoreGetter(() => fakeStore)

  const store = new RecordingStore()
  const runner = new CoworkRunner(store, { localTurnStallTimeoutMs: 0 })
  runner.dshRuntimeExtraEntries = [
    { id: 'idbots-test-tools', name: path.join(runtimeDir, 'test', 'fixtures', 'test-tools.mjs') },
  ]
  const sessionId = `dsh-delegation-${process.pid}-${Date.now().toString(36)}`
  const activeSession = {
    sessionId,
    claudeSessionId: null,
    workspaceRoot: process.cwd(),
    confirmationMode: 'modal',
    pendingPermission: null,
    abortController: new AbortController(),
    executionMode: 'local',
    localTurnState: 'none',
  }
  runner.activeSessions.set(sessionId, activeSession)
  store.updateSession(sessionId, { assistantMode: true })

  const delegations = []
  runner.on('delegation:requested', (sid, delegation) => { if (sid === sessionId) delegations.push(delegation) })
  runner.on('error', () => undefined)
  let failure = null
  const handleErrorOrig = runner.handleError.bind(runner)
  runner.handleError = (sid, message) => { failure = message; handleErrorOrig(sid, message) }

  try {
    await runner.runDshSessionLocal(activeSession, 'REMOTE_SERVICE_CONTROL_VISIBLE', process.cwd(), 'You are Alice.')
    assert.ok(!failure, `visible delegation turn should not fail: ${failure}`)
    assert.equal(delegations.length, 1)
    assert.equal(delegations[0].servicePinId, 'pin-delegate-test')
    assert.equal(delegations[0].providerGlobalMetaid, 'metaid-provider-test')
    assert.equal(delegations[0].price, '1.25')
    assert.equal(delegations[0].currency, 'SPACE')
    const visibleAssistant = store.messages.find((m) => m.sessionId === sessionId && m.type === 'assistant' && m.metadata?.isThinking !== true)
    assert.equal(visibleAssistant?.content, 'Visible delegated answer.')
    assert.ok(!store.messages.some((m) => String(m.content ?? '').includes('[DELEGATE_REMOTE_SERVICE]')), 'raw control JSON is never stored')
    assert.equal(activeSession.delegationRequestEmitted, true, 'the current turn stays guarded after emission')

    const beforePure = store.messages.length
    activeSession.skipInitialUserMessage = true
    await runner.runDshSessionLocal(activeSession, 'REMOTE_SERVICE_CONTROL_PURE', process.cwd(), 'You are Alice.')
    assert.ok(!failure, `pure delegation turn should not fail: ${failure}`)
    assert.equal(delegations.length, 2, 'the next turn can delegate once after the per-turn reset')
    const pureAssistantRows = store.messages.slice(beforePure).filter((m) => m.type === 'assistant' && m.metadata?.isThinking !== true)
    assert.deepEqual(pureAssistantRows, [], 'a pure control reply leaves no assistant row')
    assert.ok(!store.messages.some((m) => String(m.content ?? '').includes('[DELEGATE_REMOTE_SERVICE]')), 'pure control JSON is never stored')

  } finally {
    server.close()
    await runner.closeDshRuntime().catch(() => undefined)
  }
})
