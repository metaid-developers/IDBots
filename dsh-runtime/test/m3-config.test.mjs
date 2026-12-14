// M3 test: provider mapping + prompt sections + commit-time result shaping,
// all through a GENERATED runtime config (lib/generate-runtime-config.mjs)
// booted against a local OpenAI-compatible mock gateway — the real pi-ai
// request path, no fake LLM involved.
//
//  1. unit: generator maps all three IDBots apiFormats onto pi-ai protocols
//  2. E2E: sections ride the system prompt to the gateway; reply streams back
//  3. E2E: a tool-call round trip shapes the oversized result BEFORE it enters
//     history — the follow-up request the gateway receives carries the trimmed
//     tool result (≤ cap, with the trim marker), not the 60k blob
//
// Run: node test/m3-config.test.mjs   (from dsh-runtime/)

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { runtimeClient } from './helpers/runtime-client.mjs'
import { generateRuntimeConfig, dshPiAiRouteKey } from '../lib/generate-runtime-config.mjs'
import { startMockServer } from './fixtures/mock-openai.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const runtimeDir = path.resolve(here, '..')

const results = []
const record = (name, pass, detail = '') => {
  results.push({ name, pass })
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`)
}

// ---- 1. generator unit checks ---------------------------------------------
const unit = generateRuntimeConfig({
  sessionRoot: '/tmp/x',
  providers: [
    { key: 'openai-gw', apiFormat: 'openai', baseUrl: 'https://a.example/v1', apiKeyEnv: 'K1', models: [{ id: 'm1', contextWindow: 64000 }] },
    { key: 'opencode', apiFormat: 'responses', baseUrl: 'https://b.example/v1', apiKeyEnv: 'K2', models: [{ id: 'm2', contextWindow: 128000, maxOutputTokens: 8192 }] },
    { key: 'claude-direct', apiFormat: 'anthropic', baseUrl: 'https://c.example', apiKeyEnv: 'K3', models: [{ id: 'm3', contextWindow: 200000 }] },
    { key: 'deepseek', native: true, apiFormat: 'responses', baseUrl: 'https://api.deepseek.com/anthropic/v1', apiKeyEnv: 'K4', models: [{ id: 'deepseek-v4-pro', contextWindow: 128000 }] },
  ],
  sections: [{ name: 'persona:metabot', order: 0, text: 'You are Alice.' }],
})
const piEntry = unit.find((e) => e.name === '@deepseek-ai/dsh-llm-pi-ai')
record('generator: three apiFormats map to three pi-ai protocols',
  piEntry.config.providers['openai-gw'].api === 'openai-completions'
  && piEntry.config.providers.opencode.api === 'openai-responses'
  && piEntry.config.providers['claude-direct'].api === 'anthropic-messages')
// Since f80b128e the official DeepSeek route rides the first-party
// dsh-llm-deepseek-api-key plugin (native off/low/high/max effort ladder) and never
// enters the pi-ai providers dict; since 0.1.7 the adapter is Messages-API
// only, so the generator normalizes any DeepSeek base URL onto the Messages
// root (`<origin>/anthropic`) and declares systemPromptUpdate: in-history on
// every catalog model (changed system snapshots append after the cached
// prefix instead of rewriting the leading system message). Since 0.2.1 the
// tool-update mode is addition-only: the DeepSeek-V4.1-Flash-1017 endpoint
// rejects `tool_removal` content blocks (accepting `tool_addition`), so
// removals are handled by declaration omission instead of in-history blocks.
// Since d80f0ad5 the DeepSeek V4 default output ceiling is 256K (NATIVE_
// DEEPSEEK_DEFAULT_MAX_TOKENS), so the catalog entry below — which declares no
// maxOutputTokens — rides 256000, not the old 32768.
const nativeEntry = unit.find((e) => e.name === '@deepseek-ai/dsh-llm-deepseek-api-key')
record('generator: native DeepSeek route rides dsh-llm-deepseek (never pi-ai)',
  nativeEntry !== undefined
  && piEntry.config.providers.deepseek === undefined
  && nativeEntry.config.apiKeyEnv === 'K4'
  && nativeEntry.config.baseURL === 'https://api.deepseek.com/anthropic'
  && nativeEntry.config.thinking === 'enabled'
  && nativeEntry.config.reasoningEffort === 'high'
  && nativeEntry.config.models[0].maxTokens === 256000
  && nativeEntry.config.models[0].systemPromptUpdate === 'in-history'
  && nativeEntry.config.models[0].toolUpdate === 'addition-only'
  && piEntry.config.providers.opencode.models[0].maxTokens === 8192)
const visionProvider = {
  key: 'deepseek', native: true, apiFormat: 'openai', baseUrl: 'https://api.deepseek.com',
  apiKeyEnv: 'K4',
  models: [{ id: 'deepseek-v4-flash-vision-exp', contextWindow: 1_000_000, input: ['text', 'image'] }],
}
const visionUnit = generateRuntimeConfig({ sessionRoot: '/tmp/x', providers: [visionProvider] })
const visionNative = visionUnit.find((e) => e.name === '@deepseek-ai/dsh-llm-deepseek-api-key')
record('generator: native vision catalog emits inputModalities + image budgets',
  Array.isArray(visionNative?.config?.models?.[0]?.inputModalities)
  && visionNative.config.models[0].inputModalities.includes('image')
  && visionNative.config.models[0].imagePixelBudget === 640000
  // 0.3.0-rc.2 renamed the encoded-byte catalog field: imageTargetBytes is the
  // only accepted spelling (imageMaxBytes is hard-rejected — see below).
  && visionNative.config.models[0].imageTargetBytes === 1048576
  && visionNative.config.models[0].imageMaxBytes === undefined)

// 0.3.0-rc.2 boot contract: dsh-llm-deepseek hard-rejects the 0.1.1
// `imageMaxBytes` spelling when catalog models resolve on the connect path
// (resolveAdapterOptions → resolveModels) and only accepts `imageTargetBytes`
// (positive safe integer ≤ 32 MiB). The generated vision catalog must
// therefore pass the REAL rc.2 package this runtime ships — the same
// validation a native connect performs (schema keeps unknown keys, then
// resolveModels rejects the old key). `Config(...)` returns a Volatile cell;
// `.models.get()` is the validated array.
const { Config: deepSeekCatalogConfig, resolveAdapterOptions: resolveDeepSeekAdapterOptions } = await import('@deepseek-ai/dsh-llm-deepseek')
const deepSeekBootValidate = (models) => resolveDeepSeekAdapterOptions({ models: deepSeekCatalogConfig({ models }).models.get() })
let visionBootError = null
try {
  deepSeekBootValidate(visionNative.config.models)
} catch (error) {
  visionBootError = error
}
record('generator: native vision catalog boots clean under rc.2 resolveAdapterOptions (real package)',
  visionBootError === null,
  visionBootError?.message ?? '')
// Negative control pins the migration contract: the 0.2.2-era spelling must
// still throw, so a silent acceptance here would mean rc.2 started tolerating
// imageMaxBytes again and the legacy-profile migration below lost its teeth.
let staleCatalogError = null
try {
  deepSeekBootValidate([{ ...visionNative.config.models[0], imageMaxBytes: 1048576 }])
} catch (error) {
  staleCatalogError = error
}
record('rc.2 still hard-rejects imageMaxBytes at catalog resolution (migration contract pinned)',
  staleCatalogError !== null
  && String(staleCatalogError.message).includes('replace model imageMaxBytes with imageTargetBytes'),
  staleCatalogError?.message ?? '')

// Legacy-profile migration: the composition file on disk is ALWAYS regenerated
// at boot (dshKernel.bootRuntime writes generateRuntimeConfig output over it
// before spawning bin.mjs), so a 0.2.2-era cordis.runtime.*.json carrying
// imageMaxBytes is migrated by the boot path itself — no separate reader
// exists. Pin that contract: write a stale composition shaped like the App
// Support leftover (old key inside the native entry), run the boot-path
// regeneration over the same provider input, rewrite the file, and verify the
// on-disk result no longer carries the old key and boots clean under rc.2.
const legacyMigrationRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-m3-legacy-'))
try {
  const legacyConfigPath = path.join(legacyMigrationRoot, 'cordis.runtime.deepseek-official.auto-bc.json')
  const staleComposition = JSON.parse(JSON.stringify(visionUnit))
  for (const model of staleComposition.find((e) => e.name === '@deepseek-ai/dsh-llm-deepseek-api-key').config.models) {
    if (model.imageTargetBytes !== undefined) {
      model.imageMaxBytes = model.imageTargetBytes
      delete model.imageTargetBytes
    }
  }
  fs.writeFileSync(legacyConfigPath, JSON.stringify(staleComposition, null, 2), 'utf8')
  const regeneratedComposition = generateRuntimeConfig({ sessionRoot: legacyMigrationRoot, providers: [visionProvider] })
  fs.writeFileSync(legacyConfigPath, JSON.stringify(regeneratedComposition, null, 2), 'utf8')
  const migratedOnDisk = JSON.parse(fs.readFileSync(legacyConfigPath, 'utf8'))
  const migratedNative = migratedOnDisk.find((e) => e.name === '@deepseek-ai/dsh-llm-deepseek-api-key')
  let migratedBootError = null
  try {
    deepSeekBootValidate(migratedNative.config.models)
  } catch (error) {
    migratedBootError = error
  }
  record('boot-path regeneration migrates the legacy imageMaxBytes profile onto a rc.2-bootable composition',
    !JSON.stringify(migratedOnDisk).includes('"imageMaxBytes"')
    && migratedNative.config.models[0].imageTargetBytes === 1048576
    && migratedBootError === null,
    migratedBootError?.message ?? '')
} finally {
  fs.rmSync(legacyMigrationRoot, { recursive: true, force: true })
}
// 0.1.7 Messages-API migration: every historical chat-completions-era base
// URL shape collapses onto the `<origin>/anthropic` Messages root; an empty
// base URL omits the key so the adapter default applies.
const nativeBaseURLFor = (baseUrl) => generateRuntimeConfig({
  sessionRoot: '/tmp/x',
  providers: [{ key: 'deepseek', native: true, apiFormat: 'openai', baseUrl, apiKeyEnv: 'K4', models: [{ id: 'm', contextWindow: 128000 }] }],
  sections: [],
}).find((e) => e.name === '@deepseek-ai/dsh-llm-deepseek-api-key')?.config?.baseURL
record('generator: legacy DeepSeek base URL shapes migrate to the Messages root',
  nativeBaseURLFor('https://api.deepseek.com') === 'https://api.deepseek.com/anthropic'
  && nativeBaseURLFor('https://api.deepseek.com/') === 'https://api.deepseek.com/anthropic'
  && nativeBaseURLFor('https://api.deepseek.com/v1') === 'https://api.deepseek.com/anthropic'
  && nativeBaseURLFor('https://api.deepseek.com/chat/completions') === 'https://api.deepseek.com/anthropic'
  && nativeBaseURLFor('https://api.deepseek.com/responses') === 'https://api.deepseek.com/anthropic'
  && nativeBaseURLFor('https://api.deepseek.com/anthropic') === 'https://api.deepseek.com/anthropic'
  && nativeBaseURLFor('https://api.deepseek.com/anthropic/v1') === 'https://api.deepseek.com/anthropic'
  && nativeBaseURLFor('https://api.deepseek.com/anthropic/v1/') === 'https://api.deepseek.com/anthropic'
  && nativeBaseURLFor('') === undefined)
record('generator: dsh-authorization is never mounted',
  !unit.some((e) => e.name === '@deepseek-ai/dsh-authorization'))
// 0.1.7 experimental backends: off by default, mounted on demand. Match on
// the mounted package (or local plugin file) name, never the whole entry:
// local plugins ride absolute paths, so a checkout living under a directory
// named after the feature (a `computer-use-*` worktree) would otherwise trip
// the substring check on every entry.
const mountedName = (e) => String(e.name).startsWith('@') ? String(e.name) : path.basename(String(e.name))
record('generator: browser-use + computer-use stay unmounted by default',
  !unit.some((e) => mountedName(e).includes('browser-use') || mountedName(e).includes('computer-use')))
const withBrowser = generateRuntimeConfig({
  sessionRoot: '/tmp/x',
  providers: [{ key: 'openai-gw', apiFormat: 'openai', baseUrl: 'https://a.example/v1', apiKeyEnv: 'K1', models: [{ id: 'm1', contextWindow: 64000 }] }],
  sections: [],
  browserUse: { mode: 'launch', headless: true, executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' },
  computerUse: true,
})
const browserEntry = withBrowser.find((e) => e.name === '@deepseek-ai/dsh-experimental-browser-use-playwright-mcp')
record('generator: browserUse mounts the service + Playwright MCP provider',
  withBrowser.some((e) => e.name === '@deepseek-ai/dsh-browser-use')
  && browserEntry?.config?.mode === 'launch'
  && browserEntry?.config?.headless === true
  && browserEntry?.config?.executablePath === '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome')
const attachEntry = generateRuntimeConfig({
  sessionRoot: '/tmp/x',
  providers: [{ key: 'openai-gw', apiFormat: 'openai', baseUrl: 'https://a.example/v1', apiKeyEnv: 'K1', models: [{ id: 'm1', contextWindow: 64000 }] }],
  sections: [],
  browserUse: { mode: 'attach', endpoint: 'http://127.0.0.1:9222' },
}).find((e) => e.name === '@deepseek-ai/dsh-experimental-browser-use-playwright-mcp')
record('generator: attach mode carries the debugging endpoint',
  attachEntry?.config?.mode === 'attach' && attachEntry?.config?.endpoint === 'http://127.0.0.1:9222')
record('generator: time-context stays unmounted without a zone',
  !unit.some((e) => e.name === '@deepseek-ai/dsh-time-context'))
const withClock = generateRuntimeConfig({
  sessionRoot: '/tmp/x',
  providers: [{ key: 'openai-gw', apiFormat: 'openai', baseUrl: 'https://a.example/v1', apiKeyEnv: 'K1', models: [{ id: 'm1', contextWindow: 64000 }] }],
  sections: [],
  timeContext: { timeZone: 'Asia/Shanghai' },
})
const clockEntry = withClock.find((e) => e.name === '@deepseek-ai/dsh-time-context')
record('generator: timeContext mounts the clock plugin with the host zone and a 10-minute default',
  clockEntry?.config?.timeZone === 'Asia/Shanghai' && clockEntry?.config?.refreshIntervalMs === 600000)
record('generator: timeContext honours an explicit refresh interval',
  generateRuntimeConfig({
    sessionRoot: '/tmp/x',
    providers: [{ key: 'openai-gw', apiFormat: 'openai', baseUrl: 'https://a.example/v1', apiKeyEnv: 'K1', models: [{ id: 'm1', contextWindow: 64000 }] }],
    sections: [],
    timeContext: { timeZone: 'UTC', refreshIntervalMs: 0 },
  }).find((e) => e.name === '@deepseek-ai/dsh-time-context')?.config?.refreshIntervalMs === 0)
record('generator: computerUse mounts the service + cua native provider + route guard',
  withBrowser.some((e) => e.name === '@deepseek-ai/dsh-computer-use')
  && withBrowser.some((e) => e.name === '@deepseek-ai/dsh-experimental-computer-use-cua-driver-native')
  && withBrowser.some((e) => e.id === 'idbots-cu-route-guard' && String(e.name).endsWith('idbots-cu-route-guard.mjs')))
record('generator: sections config emitted', unit.some((e) => e.config?.sections?.[0]?.name === 'persona:metabot'))
// pi-ai route key remap (v1.0.2 tool_removal wedge): a vendor-named
// anthropic-format route on a NON-official endpoint must not keep the
// catalog vendor's key — pi-ai would inherit supportsMidConvoToolChanges
// and serialize mid-convo tool changes as tool_addition/tool_removal blocks
// that third-party gateways reject, wedging the session on every replay.
const officialAnthropic = generateRuntimeConfig({
  sessionRoot: '/tmp/x',
  providers: [{ key: 'anthropic', apiFormat: 'anthropic', baseUrl: 'https://api.anthropic.com', apiKeyEnv: 'K1', models: [{ id: 'claude-sonnet-5', contextWindow: 200000 }] }],
  sections: [],
})
const gatewayAnthropic = generateRuntimeConfig({
  sessionRoot: '/tmp/x',
  providers: [{ key: 'anthropic', apiFormat: 'anthropic', baseUrl: 'https://gw.example.com/anthropic', apiKeyEnv: 'K2', models: [{ id: 'claude-sonnet-5', contextWindow: 200000 }] }],
  sections: [],
})
const providersOf = (config) => config.find((e) => e.id === 'llm-pi-ai')?.config?.providers ?? {}
record('generator: official anthropic endpoint keeps the catalog vendor route key',
  Object.keys(providersOf(officialAnthropic)).includes('anthropic'))
record('generator: anthropic-format gateway gets the -gw route key (no catalog compat inheritance)',
  Object.keys(providersOf(gatewayAnthropic)).includes('anthropic-gw')
  && !Object.keys(providersOf(gatewayAnthropic)).includes('anthropic'))
record('generator: the -gw route key mirrors into the subagent model-selection allowlist',
  gatewayAnthropic.some((e) => e.id === 'subagent-model-selection-settings'
    && e.config?.allowedModels?.some((m) => m.provider === 'anthropic-gw' && m.model === 'claude-sonnet-5')))
record('generator: the -gw route key mirrors into compaction modelPolicies',
  gatewayAnthropic.some((e) => e.id === 'compaction-basic'
    && e.config?.modelPolicies?.some((p) => p.provider === 'anthropic-gw' && p.model === 'claude-sonnet-5')))
record('generator: non-catalog vendor keys and non-anthropic formats are untouched',
  dshPiAiRouteKey({ key: 'moonshot', apiFormat: 'anthropic', baseUrl: 'https://api.moonshot.cn/anthropic' }) === 'moonshot'
  && dshPiAiRouteKey({ key: 'anthropic', apiFormat: 'openai', baseUrl: 'https://gw.example.com/v1' }) === 'anthropic'
  && dshPiAiRouteKey({ key: 'my relay!', apiFormat: 'openai', baseUrl: 'https://a.example' }) === 'my-relay-')
record('generator: plugin paths are absolute (config location-independent)',
  unit.every((e) => !String(e.name).startsWith('./')))
record('generator: no webSearch input → no web entries mounted',
  !unit.some((e) => ['@deepseek-ai/dsh-web', '@deepseek-ai/dsh-web-deepseek-api', '@deepseek-ai/dsh-web-search-deepseek', '@deepseek-ai/dsh-tool-web'].includes(e.name)))
const withWeb = generateRuntimeConfig({
  sessionRoot: '/tmp/x',
  providers: [{ key: 'deepseek', apiFormat: 'responses', baseUrl: 'https://api.deepseek.com', apiKeyEnv: 'K', models: [{ id: 'deepseek-v4-pro', contextWindow: 128000 }] }],
  webSearch: { apiKeyEnv: 'IDBOTS_DSH_DEEPSEEK_WEBSEARCH_KEY', baseURL: 'https://api.deepseek.com/anthropic/v1', model: 'deepseek-v4-flash' },
})
record('generator: webSearch selects the 0.2.1 Search/Fetch API providers (legacy kept as rollback)',
  withWeb.some((e) => e.id === 'web' && e.name === '@deepseek-ai/dsh-web'
    && e.config?.searchProvider === 'deepseek-search-api'
    && e.config?.fetchProvider === 'deepseek-fetch-api')
  && withWeb.some((e) => e.id === 'web-deepseek-api' && e.name === '@deepseek-ai/dsh-web-deepseek-api'
    && e.config?.apiKeyEnv === 'IDBOTS_DSH_DEEPSEEK_WEBSEARCH_KEY'
    && e.config?.baseURL === 'https://api.deepseek.com/v1/tools')
  && withWeb.some((e) => e.id === 'web-search-deepseek' && e.name === '@deepseek-ai/dsh-web-search-deepseek'
    && e.config?.apiKeyEnv === 'IDBOTS_DSH_DEEPSEEK_WEBSEARCH_KEY'
    && e.config?.baseURL === 'https://api.deepseek.com/anthropic/v1'
    && e.config?.model === 'deepseek-v4-flash')
  && withWeb.some((e) => e.id === 'tool-web' && e.name === '@deepseek-ai/dsh-tool-web' && e.config?.fetch === true && e.config?.searchTimeoutMs === 60000))
// 0.2.1: the working-directory service is unconditional (dsh-subagent now
// hard-requires it via static inject); with a workspace it takes the
// workspace cwd, otherwise the session root.
const withWorkspace = generateRuntimeConfig({
  sessionRoot: '/tmp/x',
  providers: [{ key: 'openai-gw', apiFormat: 'openai', baseUrl: 'https://a.example/v1', apiKeyEnv: 'K1', models: [{ id: 'm1', contextWindow: 64000 }] }],
  sections: [],
  workspace: { cwd: '/tmp/ws' },
})
record('generator: the 0.2.1 working-directory service is unconditional (subagent hard requirement)',
  withWorkspace.some((e) => e.id === 'working-directory' && e.name === '@deepseek-ai/dsh-working-directory' && e.config?.defaultDirectory === '/tmp/ws')
  && unit.some((e) => e.name === '@deepseek-ai/dsh-working-directory' && e.config?.defaultDirectory === '/tmp/x'))
try {
  generateRuntimeConfig({ sessionRoot: '/tmp/x', providers: [{ key: 'bad', apiFormat: 'grpc', baseUrl: 'x', apiKeyEnv: 'K', models: [{ id: 'm', contextWindow: 1 }] }] })
  record('generator: unsupported apiFormat rejected', false)
} catch {
  record('generator: unsupported apiFormat rejected', true)
}

// ---- 2+3. E2E with the generated config ------------------------------------
const main = async () => {
  const { server, seen } = await startMockServer(48788)
  const sessionRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'idbots-m3-sessions-'))
  const config = generateRuntimeConfig({
    sessionRoot,
    providers: [{
      key: 'mockgw',
      apiFormat: 'openai',
      baseUrl: 'http://127.0.0.1:48788/v1',
      apiKeyEnv: 'MOCK_API_KEY',
      models: [{ id: 'mock-1', contextWindow: 32768 }],
    }],
    sections: [
      { name: 'persona:metabot', order: 0, text: 'You are Alice, an on-chain assistant.' },
      { name: 'idbots:memory-strategy', order: 20, text: 'Memory policy: recall before acting.' },
    ],
    shaping: { maxChars: 8000, tailChars: 1000 },
    webSearch: { apiKeyEnv: 'MOCK_WEB_KEY', baseURL: 'http://127.0.0.1:48788/anthropic/v1', model: 'mock-1' },
    extraEntries: [{ id: 'idbots-big-tool', name: path.join(runtimeDir, 'test/fixtures/big-tool.mjs') }],
  })
  const configPath = path.join(os.tmpdir(), `idbots-m3-${Date.now()}.json`)
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2))

  const client = runtimeClient({
    args: [path.join(runtimeDir, 'bin.mjs'), configPath],
    env: { ...process.env, MOCK_API_KEY: 'sk-mock-123', MOCK_WEB_KEY: 'sk-web-mock-456', SPIKE_QUIET: '1' },
  })
  client.start()
  await client.initialize({ cwd: runtimeDir, provider: 'mockgw', model: 'mock-1' })
  const sessionId = `m3-e2e-${Date.now().toString(36)}`

  const events = []
  const waiters = new Set()
  const waiters2 = new Set()
  const subscription = client.subscribe()
  const pumping = (async () => {
    for (;;) {
      const notification = await subscription.next()
      if (notification.method === 'session.event' && notification.params.sessionId === sessionId) {
        events.push(notification.params.event)
        for (const wait of waiters) wait(notification.params.event)
      } else if (notification.method === 'session.status' && notification.params.sessionId === sessionId) {
        for (const wait of waiters2) wait(notification)
      }
    }
  })()
  pumping.catch(() => {})
  const waitForEvent = (predicate, timeoutMs = 20000) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout waiting for session event (${events.length} seen)`)), timeoutMs)
    const wait = (payload) => {
      if (payload?.type !== undefined && predicate(payload)) {
        clearTimeout(timer)
        waiters.delete(wait)
        resolve(payload)
      }
    }
    waiters.add(wait)
  })

  // Plain turn: sections must reach the gateway's system prompt.
  const reply1 = waitForEvent((e) => e.type === 'assistant/message')
  await client.prompt(sessionId, [{ type: 'text', text: 'HELLO_MOCK' }])
  await reply1
  const firstRequest = seen.find((r) => r.body?.messages?.some((m) => m.role === 'system'))
  const systemText = firstRequest?.body?.messages?.find((m) => m.role === 'system')?.content ?? ''
  record('E2E: generated sections ride the system prompt to the gateway',
    systemText.includes('You are Alice, an on-chain assistant.') && systemText.includes('Memory policy'),
    `${systemText.length} chars`)
  record('E2E: streamed reply traversed the loop',
    events.some((e) => e.type === 'assistant/message' && JSON.stringify(e).includes('mock says')))

  // Tool round trip: shaping must bound the result before the follow-up request.
  // Wait for whole-agent idle first so the turn/end waiter can't swallow turn 1's.
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout waiting for idle after turn 1')), 20000)
    const wait = (notification) => {
      if (notification.method === 'session.status' && notification.params.sessionId === sessionId && notification.params.status === 'idle') {
        clearTimeout(timer)
        waiters2.delete(wait)
        resolve()
      }
    }
    waiters2.add(wait)
  })
  const turn2 = waitForEvent((e) => e.type === 'turn/end')
  await client.prompt(sessionId, [{ type: 'text', text: 'CALL_BIG_TOOL please' }])
  await turn2
  // tool/result carries the callId (0.1.7: top-level message.toolCallId), not the tool name; the tool/call event carries the name.
  const bigCall = events.find((e) => e.type === 'tool/call' && e.data?.name === 'big_output_tool')
  const toolResult = bigCall ? events.find((e) => e.type === 'tool/result' && e.data?.message?.toolCallId === bigCall.data.callId) : undefined
  record('E2E: tool executed through the real pi-ai path', Boolean(toolResult))
  const shapedLogText = JSON.stringify(toolResult ?? {})
  record('E2E: session log carries the shaped result (marker + bounded)',
    shapedLogText.includes('tool result trimmed') && shapedLogText.length < 20000,
    `${shapedLogText.length} chars`)
  const followUp = seen.filter((r) => r.body?.messages?.some((m) => m.role === 'tool')).at(-1)
  const toolMsg = followUp?.body?.messages?.find((m) => m.role === 'tool')
  const toolContent = typeof toolMsg?.content === 'string' ? toolMsg.content : JSON.stringify(toolMsg?.content ?? '')
  record('E2E: follow-up request carries the trimmed tool result (≤ cap, marker present)',
    toolContent.includes('tool result trimmed') && toolContent.length <= 9500,
    `${toolContent.length} chars`)
  record('E2E: full blob never left the runtime', !toolContent.includes('BIG-BLOB-END') || toolContent.length < 9000)

  // Web-search round trip: the model-facing web_search + web_fetch tools ride
  // the tool list to the gateway, and executing web_search POSTs the 0.2.1
  // Search API (direct HTTP, key via the dedicated env var) and returns
  // formatted sources to the model.
  const firstTools = firstRequest?.body?.tools ?? []
  record('E2E: web_search + web_fetch ride the tool list to the gateway',
    firstTools.some((t) => t?.function?.name === 'web_search' || t?.name === 'web_search')
    && JSON.stringify(firstTools).includes('web_fetch'))
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout waiting for idle after big-tool turn')), 20000)
    const wait = (notification) => {
      if (notification.method === 'session.status' && notification.params.sessionId === sessionId && notification.params.status === 'idle') {
        clearTimeout(timer)
        waiters2.delete(wait)
        resolve()
      }
    }
    waiters2.add(wait)
  })
  const turn3 = waitForEvent((e) => e.type === 'turn/end')
  await client.prompt(sessionId, [{ type: 'text', text: 'CALL_WEB_SEARCH please' }])
  await turn3
  const apiSearch = seen.find((r) => r.method === 'POST' && String(r.url).endsWith('/v1/tools/search'))
  record('E2E: search rides the 0.2.1 Search API endpoint with the env key',
    Boolean(apiSearch)
    && typeof apiSearch.body?.query === 'string' && apiSearch.body.query.length > 0
    && apiSearch.auth === 'Bearer sk-web-mock-456',
    apiSearch ? `${apiSearch.url}` : 'no /v1/tools/search request seen')
  const webCall = events.find((e) => e.type === 'tool/call' && e.data?.name === 'web_search')
  const webResult = webCall ? events.find((e) => e.type === 'tool/result' && e.data?.message?.toolCallId === webCall.data.callId) : undefined
  const webResultText = JSON.stringify(webResult ?? {})
  record('E2E: web_search tool executed with formatted sources',
    webResultText.includes('Sources:') && webResultText.includes('nodejs.org/en/blog/release/v26.0.0'))
  const followUpWeb = seen.filter((r) => r.body?.messages?.some((m) => m.role === 'tool')).at(-1)
  const webToolMsg = followUpWeb?.body?.messages?.filter((m) => m.role === 'tool').at(-1)
  const webToolContent = typeof webToolMsg?.content === 'string' ? webToolMsg.content : JSON.stringify(webToolMsg?.content ?? '')
  record('E2E: follow-up request carries the web_search result to the model',
    webToolContent.includes('Sources:') && webToolContent.includes('nodejs.org'))

  // Web-fetch round trip (0.2.1): web_fetch executes against the Fetch API
  // (one direct POST, same env-carried key) and returns the page markdown.
  const turnFetch = waitForEvent((e) => e.type === 'turn/end')
  await client.prompt(sessionId, [{ type: 'text', text: 'CALL_WEB_FETCH please' }])
  await turnFetch
  const apiFetch = seen.find((r) => r.method === 'POST' && String(r.url).endsWith('/v1/tools/fetch'))
  record('E2E: web_fetch rides the 0.2.1 Fetch API endpoint with the env key',
    Boolean(apiFetch)
    && apiFetch.body?.url === 'https://example.com/article'
    && apiFetch.auth === 'Bearer sk-web-mock-456',
    apiFetch ? `${apiFetch.url}` : 'no /v1/tools/fetch request seen')
  const fetchCall = events.find((e) => e.type === 'tool/call' && e.data?.name === 'web_fetch')
  const fetchResult = fetchCall ? events.find((e) => e.type === 'tool/result' && e.data?.message?.toolCallId === fetchCall.data.callId) : undefined
  record('E2E: web_fetch tool executed with page content',
    JSON.stringify(fetchResult ?? {}).includes('FETCHED_PAGE_CONTENT_MARKER'))

  // Web-search failure diagnostics (0.1.2): when the aux endpoint fails, the
  // tool result error must carry the actual endpoint and recovery guidance
  // (searchEndpointError) so the model — and through it the user — can see
  // WHERE the search call went, not just that it failed.
  const turn4 = waitForEvent((e) => e.type === 'turn/end')
  await client.prompt(sessionId, [{ type: 'text', text: 'CALL_WEB_SEARCH_FAIL please' }])
  await turn4
  const failCalls = events.filter((e) => e.type === 'tool/call' && e.data?.name === 'web_search')
  const failCall = failCalls.at(-1)
  // The mock reuses `call_web_search_1` across turns — match by seq order.
  const failResult = failCall ? events.find((e) => e.type === 'tool/result'
    && e.data?.message?.toolCallId === failCall.data.callId && e.seq > failCall.seq) : undefined
  const failText = JSON.stringify(failResult ?? {})
  record('E2E: web_search failure reports the endpoint and guidance',
    failText.includes('/v1/tools/search')
      && failText.toLowerCase().includes('endpoint')
      && (failText.includes('overloaded') || failText.includes('503')),
    failText.slice(0, 120))

  subscription.close()
  await client.close()
  server.close()
  fs.rmSync(sessionRoot, { recursive: true, force: true })
  fs.rmSync(configPath, { force: true })
  record('clean close', true)

  const failed = results.filter((r) => !r.pass).length
  console.log(`\n${results.length - failed}/${results.length} checks passed`)
  process.exit(failed === 0 ? 0 : 1)
}

main().catch((error) => {
  console.error('[m3-test] fatal:', error)
  process.exit(1)
})
