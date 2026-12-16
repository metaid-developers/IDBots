// Projection cache E2E (@deepseek-ai/dsh-session-projection-cache):
// Verifies that when storageRoot is configured outside sessionRoot, the runtime
// writes projection cache artifacts into storageRoot (never polluting
// sessionRoot), survives a full runtime subprocess restart, and preserves
// conversation history + usage projections on resume.
//
// Run: node test/projection-cache.test.mjs   (from dsh-runtime/)

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { runtimeClient } from './helpers/runtime-client.mjs'
import { generateRuntimeConfig } from '../lib/generate-runtime-config.mjs'
import { startMockServer } from './fixtures/mock-openai.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const runtimeDir = path.resolve(here, '..')

function listFilesRecursive(dir) {
  if (!fs.existsSync(dir)) return []
  const out = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...listFilesRecursive(full))
    else out.push(full)
  }
  return out
}

async function bootRuntime(configPath) {
  const client = runtimeClient({
    args: [path.join(runtimeDir, 'bin.mjs'), configPath],
    env: { ...process.env, CACHE_KEY: 'sk-cache-test', SPIKE_QUIET: '1' },
  })
  client.start()
  await client.initialize({ cwd: runtimeDir, provider: 'mockgw', model: 'mock-1' })

  const waiters = new Set()
  const subscription = client.subscribe()
  const pumping = (async () => {
    for (;;) {
      const notification = await subscription.next()
      for (const wait of waiters) wait(notification)
    }
  })()
  pumping.catch(() => {})

  const waitFor = (predicate, timeoutMs = 25000, what = 'notification') => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout waiting for ${what}`)), timeoutMs)
    const wait = (payload) => {
      if (predicate(payload)) {
        clearTimeout(timer)
        waiters.delete(wait)
        resolve(payload)
      }
    }
    waiters.add(wait)
  })

  return {
    client,
    waitFor,
    close: async () => {
      subscription.close()
      await client.close()
    },
  }
}

const main = async () => {
  const { server, seen } = await startMockServer(0)
  const port = server.address().port
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-proj-cache-'))
  const sessionRoot = path.join(tmpBase, 'sessions')
  const storageRoot = path.join(tmpBase, 'storages')
  fs.mkdirSync(sessionRoot, { recursive: true })
  fs.mkdirSync(storageRoot, { recursive: true })

  const configPath = path.join(tmpBase, 'runtime.json')
  const config = generateRuntimeConfig({
    sessionRoot,
    storageRoot,
    projectionCache: { writeEveryEvents: 1, writeIntervalMs: 0 },
    providers: [{
      key: 'mockgw',
      apiFormat: 'openai',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      apiKeyEnv: 'CACHE_KEY',
      models: [{ id: 'mock-1', contextWindow: 32768 }],
    }],
    sections: [],
  })
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2))

  const sessionId = `proj-cache-${Date.now().toString(36)}`

  try {
    // 1. Boot runtime #1 and execute turn 1 with a memorable marker.
    const rt1 = await bootRuntime(configPath)
    const turn1End = rt1.waitFor(
      (n) => n.method === 'session.event' && n.params.sessionId === sessionId && n.params.event.type === 'turn/end',
      30000,
      'turn 1 end',
    )
    await rt1.client.prompt(sessionId, [{ type: 'text', text: 'CACHE_HIT remember PROJ_CACHE_MARKER_42' }])
    await turn1End

    // Read usage projection before shutdown so all projections are materialized
    // and written through to storageRoot.
    const usage1 = await rt1.client.request('idbots/usage', { sessionId })
    assert.equal(usage1.available, true, 'usage projection available on runtime #1')
    assert.ok((usage1.tokenUsage?.uncachedInputTokens ?? 0) > 0, 'usage projection recorded tokens on turn 1')
    assert.equal(usage1.sessionStats?.turns, 1, 'sessionStats recorded 1 turn before restart')

    // Give write-behind cache a brief moment to settle, then close cleanly
    // (shutdown also flushes projection caches).
    await rt1.close()

    const storageFiles = listFilesRecursive(storageRoot)
    assert.ok(storageFiles.length > 0, `expected projection cache files in storageRoot, found ${storageFiles.length}`)
    assert.ok(
      storageFiles.some((f) => f.includes('session_projcache') && f.endsWith(`${sessionId}.json`)),
      `expected a session_projcache file for ${sessionId} under storageRoot, got: ${storageFiles.join(', ')}`,
    )
    // Verify storage files never leaked into sessionRoot.
    const sessionFiles = listFilesRecursive(sessionRoot)
    assert.ok(
      !sessionFiles.some((f) => f.includes('session_projcache') || f.includes('storages')),
      `sessionRoot must not contain projection-cache storage artifacts: ${sessionFiles.join(', ')}`,
    )
    console.log(`PASS  projection cache persisted ${storageFiles.length} file(s) under isolated storageRoot`)

    // 2. Boot runtime #2 against the same sessionRoot + storageRoot and verify
    //    resumed history and usage projection stay intact.
    const rt2 = await bootRuntime(configPath)
    await rt2.client.request('session/ensure', { sessionId, provider: 'mockgw', model: 'mock-1' })
    // Verify usage projection is readable right after ensure (before turn 2 runs).
    const usageResumed = await rt2.client.request('idbots/usage', { sessionId })
    assert.equal(usageResumed.available, true, 'usage projection available immediately after restart')
    assert.equal(usageResumed.sessionStats?.turns, 1, 'sessionStats restored 1 turn from cache/log on restart')
    const seenBeforeTurn2 = seen.length
    const turn2End = rt2.waitFor(
      (n) => n.method === 'session.event' && n.params.sessionId === sessionId && n.params.event.type === 'turn/end',
      30000,
      'turn 2 end',
    )
    await rt2.client.prompt(sessionId, [{ type: 'text', text: 'follow-up after restart' }])
    await turn2End

    const turn2Req = seen.slice(seenBeforeTurn2).find((r) => r.url.endsWith('/chat/completions'))
    assert.ok(turn2Req, 'runtime #2 sent turn 2 request')
    assert.ok(
      JSON.stringify(turn2Req.body?.messages ?? []).includes('PROJ_CACHE_MARKER_42'),
      'runtime #2 resumed prior turn history cleanly with projection cache mounted',
    )
    const usage2 = await rt2.client.request('idbots/usage', { sessionId })
    assert.equal(usage2.available, true, 'usage projection available after restart')
    assert.ok(
      (usage2.tokenUsage?.uncachedInputTokens ?? 0) > (usage1.tokenUsage?.uncachedInputTokens ?? 0),
      'cumulative usage projection preserved and advanced across restart',
    )
    assert.equal(usage2.sessionStats?.turns, 2, 'sessionStats recorded 2 turns across restart')
    assert.equal(usage2.turnOutline?.length, 2, 'turnOutline preserved both turns across restart')
    await rt2.close()
    console.log('PASS  runtime #2 resumed session & projections cleanly from cache')
  } finally {
    server.close()
    try { fs.rmSync(tmpBase, { recursive: true, force: true }) } catch { /* Windows CI tolerant cleanup */ }
  }
  process.exit(0)
}

main().catch((error) => {
  console.error('[projection-cache-test] fatal:', error)
  process.exit(1)
})
