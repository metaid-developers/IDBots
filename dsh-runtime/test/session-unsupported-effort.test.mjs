// A reasoning effort the route's model cannot express must never reach the
// request — neither an explicit one on session/ensure nor one inherited from
// the session's persisted selection.
//
// Pre-fix: a model without a reasoning capability (e.g. a local OpenAI-
// compatible server pi-ai has no catalog entry for) rejects EVERY explicit
// effort, "off" included, with UNSUPPORTED_REASONING_EFFORT. The projection
// fast path bound "off" on such routes, and because ordinary turns there never
// carry an effort, session/ensure kept inheriting the stored "off": every later
// turn of the session failed, across restarts (issue #207).
//
// The stuck state is reproduced faithfully: phase A stores "off" while the
// model still declares it, phase B restarts the runtime with the declaration
// gone and resumes the same session.
//
// Run: node test/session-unsupported-effort.test.mjs   (from dsh-runtime/)

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { runtimeClient } from './helpers/runtime-client.mjs'
import { generateRuntimeConfig } from '../lib/generate-runtime-config.mjs'
import { startMockServer } from './fixtures/mock-openai.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const runtimeDir = path.resolve(here, '..')
const PORT = 48797

const results = []
const record = (name, pass, detail = '') => {
  results.push({ name, pass })
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`)
}

const writeConfig = (sessionRoot, declared) => {
  const config = generateRuntimeConfig({
    sessionRoot,
    providers: [{
      key: 'localgw', apiFormat: 'openai', baseUrl: `http://127.0.0.1:${PORT}/v1`, apiKeyEnv: 'EFFORT_KEY',
      models: [{ id: 'local-1', contextWindow: 32768, ...(declared ? { reasoningEfforts: { off: null, low: 'low' } } : {}) }],
    }],
    sections: [],
  })
  const configPath = path.join(os.tmpdir(), `dsh-effort-${declared ? 'declared' : 'undeclared'}-${Date.now()}.json`)
  fs.writeFileSync(configPath, JSON.stringify(config))
  return configPath
}

const startRuntime = async (configPath, sessionId) => {
  const client = runtimeClient({
    args: [path.join(runtimeDir, 'bin.mjs'), configPath],
    env: { ...process.env, EFFORT_KEY: 'sk-effort', SPIKE_QUIET: '1' },
  })
  client.start()
  await client.initialize({ cwd: runtimeDir, provider: 'localgw', model: 'local-1' })
  const waiters = new Set()
  const subscription = client.subscribe()
  ;(async () => {
    for (;;) {
      const notification = await subscription.next()
      if (notification.method === 'session.event' && notification.params.sessionId === sessionId) {
        for (const wait of waiters) wait(notification.params.event)
      }
    }
  })().catch(() => {})
  const runTurn = async (text, timeoutMs = 20000) => {
    const ended = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timeout waiting for turn/end of "${text}"`)), timeoutMs)
      const wait = (event) => {
        if (event.type !== 'turn/end') return
        clearTimeout(timer)
        waiters.delete(wait)
        resolve(event)
      }
      waiters.add(wait)
    })
    await client.prompt(sessionId, [{ type: 'text', text }])
    return (await ended)?.data?.reason
  }
  const close = async () => {
    subscription.close()
    await client.close()
  }
  return { client, runTurn, close }
}

const main = async () => {
  const { server } = await startMockServer(PORT)
  const sessionRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-effort-'))
  const sessionId = `effort-${Date.now().toString(36)}`
  const configs = []

  // Phase A: the model declares "off"; the session stores that selection.
  configs.push(writeConfig(sessionRoot, true))
  const a = await startRuntime(configs[0], sessionId)
  await a.client.request('session/ensure', { sessionId, provider: 'localgw', model: 'local-1', reasoningEffort: 'off' })
  const seeded = await a.runTurn('seed the off selection')
  record('phase A: "off" is accepted while the model declares it', seeded?.kind === 'completed', JSON.stringify(seeded))
  await a.close()

  // Phase B: same session, the model no longer declares any reasoning control.
  configs.push(writeConfig(sessionRoot, false))
  const b = await startRuntime(configs[1], sessionId)
  const ensured = await b.client.request('session/ensure', { sessionId, provider: 'localgw', model: 'local-1' })
  record('phase B: the stored session is resumed, not recreated', ensured?.resumed === true, JSON.stringify(ensured))
  const resumed = await b.runTurn('resume without an effort')
  record('phase B: a resumed session drops the inherited unsupported "off"', resumed?.kind === 'completed', JSON.stringify(resumed))

  // The projection fast path: an explicit "off" on a model that cannot take it.
  await b.client.request('session/ensure', { sessionId, provider: 'localgw', model: 'local-1', reasoningEffort: 'off' })
  const explicit = await b.runTurn('explicit off on an undeclared model')
  record('phase B: an explicit unsupported effort is dropped, not sent', explicit?.kind === 'completed', JSON.stringify(explicit))

  // And the session keeps working afterwards (nothing sticky left behind).
  await b.client.request('session/ensure', { sessionId, provider: 'localgw', model: 'local-1' })
  const after = await b.runTurn('plain turn afterwards')
  record('phase B: later plain turns keep completing', after?.kind === 'completed', JSON.stringify(after))
  await b.close()

  server.close()
  for (const configPath of configs) fs.rmSync(configPath, { force: true })
  fs.rmSync(sessionRoot, { recursive: true, force: true })

  const failed = results.filter((r) => !r.pass).length
  console.log(`\n${results.length - failed}/${results.length} checks passed`)
  process.exit(failed === 0 ? 0 : 1)
}

main().catch((error) => {
  console.error('[session-unsupported-effort] fatal:', error)
  process.exit(1)
})
