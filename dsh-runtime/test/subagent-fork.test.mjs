// Fork subagent E2E (@deepseek-ai/dsh-subagent-fork-in-process + named subagent metadata):
// 1. Verifies `subagent_fork` is advertised alongside `subagent` without
//    duplicating `list_subagent_models`.
// 2. Runs a parent turn establishing context (`PARENT_FORK_SECRET_9876`), then
//    calls `subagent_fork` with explicit name `'analyst'` and description
//    `'fork analysis'`.
// 3. Confirms the forked child's LLM request actually inherits the parent's
//    completed turn (`PARENT_FORK_SECRET_9876`).
// 4. Confirms live `idbots/subagent/*` notifications and `idbots/subagents/list`
//    propagate `name: 'analyst'`, `label: 'fork analysis'`, and `provider: 'fork'`.
// 5. Confirms `idbots/subagents/messages` returns the forked child's transcript.
//
// Run: node test/subagent-fork.test.mjs   (from dsh-runtime/)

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

const main = async () => {
  const { server, seen } = await startMockServer(0)
  const port = server.address().port
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-subagent-fork-'))
  const sessionRoot = path.join(tmpBase, 'sessions')
  fs.mkdirSync(sessionRoot, { recursive: true })
  const configPath = path.join(tmpBase, 'runtime.json')

  const config = generateRuntimeConfig({
    sessionRoot,
    providers: [{
      key: 'mockgw',
      apiFormat: 'openai',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      apiKeyEnv: 'FORK_KEY',
      models: [
        { id: 'mock-1', contextWindow: 32768 },
        { id: 'mock-2', contextWindow: 32768 },
      ],
    }],
    sections: [],
  })
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2))

  const client = runtimeClient({
    args: [path.join(runtimeDir, 'bin.mjs'), configPath],
    env: { ...process.env, FORK_KEY: 'sk-fork-test', SPIKE_QUIET: '1' },
  })
  client.start()
  await client.initialize({ cwd: runtimeDir, provider: 'mockgw', model: 'mock-1' })

  const sessionId = `subagent-fork-${Date.now().toString(36)}`
  const waiters = new Set()
  const toolResults = []
  const lifecycle = []
  const subscription = client.subscribe()
  const pumping = (async () => {
    for (;;) {
      const notification = await subscription.next()
      for (const wait of waiters) wait(notification)
    }
  })()
  pumping.catch(() => {})

  const waitFor = (predicate, timeoutMs = 35000, what = 'notification') => new Promise((resolve, reject) => {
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

  waiters.add((n) => {
    if (n.method === 'session.event' && n.params.sessionId === sessionId && n.params.event.type === 'tool/result') {
      toolResults.push(JSON.stringify(n.params.event))
    }
    if (
      n.method === 'idbots/subagent/started'
      || n.method === 'idbots/subagent/progress'
      || n.method === 'idbots/subagent/finished'
    ) {
      lifecycle.push(n)
    }
  })

  try {
    // Turn 1: establish parent context that a forked child must inherit.
    const turn1End = waitFor(
      (n) => n.method === 'session.event' && n.params.sessionId === sessionId && n.params.event.type === 'turn/end',
      30000,
      'parent turn 1 end',
    )
    await client.prompt(sessionId, [{ type: 'text', text: 'Remember secret code PARENT_FORK_SECRET_9876 for later.' }])
    await turn1End

    // Verify tool advertisement: both subagent and subagent_fork are present,
    // and list_subagent_models is registered exactly once.
    const parentReq1 = seen.find((r) => r.url.endsWith('/chat/completions'))
    const toolNames = (parentReq1?.body?.tools ?? []).map((t) => t?.function?.name ?? t?.name)
    assert.ok(toolNames.includes('subagent'), 'subagent tool advertised')
    assert.ok(toolNames.includes('subagent_fork'), 'subagent_fork tool advertised')
    assert.equal(
      toolNames.filter((n) => n === 'list_subagent_models').length,
      1,
      `list_subagent_models should be registered once, found ${toolNames.filter((n) => n === 'list_subagent_models').length}`,
    )
    console.log('PASS  subagent_fork advertised alongside subagent without duplicate list_subagent_models')

    // Turn 2: invoke subagent_fork with explicit name='analyst'.
    const seenBeforeFork = seen.length
    const turn2End = waitFor(
      (n) => n.method === 'session.event'
        && n.params.sessionId === sessionId
        && n.params.event.type === 'turn/end'
        && n.params.event.data?.turn === 2,
      35000,
      'parent turn 2 end',
    )
    await client.prompt(sessionId, [{ type: 'text', text: 'FORK_DELEGATE analyze the secret code' }])
    await turn2End

    assert.ok(
      toolResults.some((r) => r.includes('started subagent analyst')),
      `subagent_fork tool result should name 'analyst', got: ${toolResults.join(' | ')}`,
    )

    // Wait for the settlement notice turn (turn 3) so the forked child has
    // definitely run its turn and reported back via send_message.
    const noticeEnd = waitFor(
      (n) => n.method === 'session.event'
        && n.params.sessionId === sessionId
        && n.params.event.type === 'turn/end'
        && n.params.event.data?.turn === 3,
      40000,
      'parent settlement notice turn 3 end',
    )
    await noticeEnd

    // Confirm the forked child's LLM request inherited parent turn 1 context!
    const forkChildReq = seen.slice(seenBeforeFork).find((r) => {
      const raw = JSON.stringify(r.body?.messages ?? [])
      return raw.includes('You are a subagent delegated by agent') && raw.includes('FORK_CHILD_DONE')
    })
    assert.ok(forkChildReq, 'forked child executed its own LLM request')
    assert.ok(
      JSON.stringify(forkChildReq.body?.messages ?? []).includes('PARENT_FORK_SECRET_9876'),
      'forked child inherited parent completed turn (PARENT_FORK_SECRET_9876)',
    )
    console.log('PASS  forked child inherited parent completed turns')

    // Confirm live notifications carry name, label, and provider='fork'.
    const namedEvent = lifecycle.find(
      (n) => n.params.sessionId === sessionId && n.params.name === 'analyst' && n.params.provider === 'fork',
    )
    assert.ok(
      namedEvent,
      `expected live notification with name='analyst' & provider='fork', got: ${JSON.stringify(lifecycle)}`,
    )
    assert.equal(namedEvent.params.label, 'fork analysis', 'live notification carries fork label')
    console.log('PASS  live idbots/subagent/* notifications carry name/label/provider=fork')

    // Confirm durable list + transcript surface.
    const list = await client.request('idbots/subagents/list', { sessionId })
    assert.ok(list.agents.length >= 1, 'subagent list recorded forked child')
    const child = list.agents.find((a) => a.name === 'analyst')
    assert.ok(child, `expected analyst in list, got: ${JSON.stringify(list)}`)
    assert.equal(child.label, 'fork analysis', 'list row carries label')
    assert.equal(child.provider, 'fork', 'list row carries provider=fork')

    let messages = { messages: [] }
    for (let attempt = 0; attempt < 20 && !messages.messages.some((m) => m.type === 'assistant'); attempt += 1) {
      if (attempt > 0) await new Promise((r) => setTimeout(r, 300))
      messages = await client.request('idbots/subagents/messages', { sessionId, agentId: child.agentId })
    }
    assert.ok(messages.messages.some((m) => m.type === 'assistant'), 'forked child transcript readable')
    console.log('PASS  idbots/subagents/list & /messages expose named fork subagent metadata')
  } finally {
    subscription.close()
    await client.close()
    server.close()
    try { fs.rmSync(tmpBase, { recursive: true, force: true }) } catch { /* Windows CI tolerant cleanup */ }
  }
  process.exit(0)
}

main().catch((error) => {
  console.error('[subagent-fork-test] fatal:', error)
  process.exit(1)
})
