// Auto-review E2E (0.2.2 headless integration): the host policy bridge can
// answer idbots/policy/respond with decision "review", and the pending gated
// call is then judged by the session's own model (plugins/idbots-auto-review
// .mjs) before execution:
//
//  1. allow verdict  -> the bash body executes and its output reaches the tool
//     result; the reviewer request carried the pending action and env
//  2. deny verdict   -> fail-closed final denial naming the risk tier and the
//     reviewer's reason; the body never executes
//  3. malformed verdict (prose instead of the JSON protocol) -> reviewer
//     failure also denies; it must never fail open
//
// Run: node test/auto-review.test.mjs   (from dsh-runtime/)

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { runtimeClient } from './helpers/runtime-client.mjs'
import { generateRuntimeConfig } from '../lib/generate-runtime-config.mjs'
import { startMockServer } from './fixtures/mock-openai.mjs'
import { buildUserInstructionContext, extractActionIdentifiers } from '../plugins/idbots-auto-review.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const runtimeDir = path.resolve(here, '..')

const main = async () => {
  const { server, seen } = await startMockServer(48840)
  const sessionRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-autoreview-'))
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-autoreview-ws-'))
  const config = generateRuntimeConfig({
    sessionRoot,
    providers: [{
      key: 'mockgw', apiFormat: 'openai', baseUrl: 'http://127.0.0.1:48840/v1', apiKeyEnv: 'AUTO_REVIEW_KEY',
      models: [{ id: 'mock-1', contextWindow: 32000 }],
    }],
    sections: [],
    workspace: { cwd: workspace },
  })
  const configPath = path.join(os.tmpdir(), `dsh-autoreview-${Date.now()}.json`)
  fs.writeFileSync(configPath, JSON.stringify(config))

  const client = runtimeClient({
    args: [path.join(runtimeDir, 'bin.mjs'), configPath],
    env: { ...process.env, AUTO_REVIEW_KEY: 'sk-autoreview', SPIKE_QUIET: '1' },
  })
  client.start()
  await client.initialize({ cwd: workspace, provider: 'mockgw', model: 'mock-1' })
  const sessionId = `autoreview-${Date.now().toString(36)}`

  const events = []
  const waiters = new Set()
  const subscription = client.subscribe()
  const pumping = (async () => {
    for (;;) {
      const notification = await subscription.next()
      if (notification.method === 'session.event' && notification.params.sessionId === sessionId) {
        events.push(notification.params.event)
      }
      // The emulated host posture: unattended sessions answer bash policy
      // checks with "review" instead of a blind allow (the
      // shouldAutoReviewDshToolCall counterpart lives host-side).
      if (notification.method === 'idbots/policy/request' && notification.params.name === 'bash') {
        void client.request('idbots/policy/respond', { id: notification.params.id, decision: 'review' }).catch(() => {})
      }
      for (const wait of waiters) wait(notification)
    }
  })()
  pumping.catch(() => {})
  const waitFor = (predicate, timeoutMs = 40000, what = 'event') => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout waiting for ${what} (${events.map((e) => e.type).join(',')})`)), timeoutMs)
    const wait = (notification) => {
      if (notification.method === 'session.event' && notification.params.sessionId === sessionId && predicate(notification.params.event)) {
        clearTimeout(timer)
        waiters.delete(wait)
        resolve(notification.params.event)
      }
    }
    waiters.add(wait)
  })
  const runTurn = async (text) => {
    const end = waitFor((e) => e.type === 'turn/end', 40000, `turn end for "${text}"`)
    await client.prompt(sessionId, [{ type: 'text', text }])
    return await end
  }
  const toolResultText = (event) => JSON.stringify(event.data?.message ?? {})
  // Plain rendered text of the tool result's text blocks — prose assertions
  // must match this, not the JSON.stringify form (quotes get escaped there).
  const toolResultProse = (event) => (event.data?.message?.content ?? [])
    .filter((block) => block?.type === 'text')
    .map((block) => block.text)
    .join('\n')
  const findToolResult = (needle) => events.find((e) => e.type === 'tool/result' && toolResultText(e).includes(needle))

  try {
    // ---- 1. allow verdict --------------------------------------------------
    {
      const end = await runTurn('CALL_BASH_REVIEW_ALLOW please')
      const result = findToolResult('AUTO_REVIEW_ALLOW_OK')
      assert.ok(result, 'allow verdict lets the bash body execute (output in tool result)')
      assert.ok(!toolResultText(result).includes('"isError":true'), 'allow path yields a non-error tool result')
      assert.equal(end.data?.reason?.kind, 'completed', 'allow turn completes')
      const reviewSeen = seen.find((r) => JSON.stringify(r.body?.messages ?? []).includes('REVIEW_POLICY'))
      assert.ok(reviewSeen, 'reviewer one-shot reached the gateway')
      const reviewPayload = JSON.stringify(reviewSeen.body?.messages ?? [])
      assert.ok(reviewPayload.includes('AUTO_REVIEW_ALLOW_OK'), 'reviewer request carries the pending action arguments')
      assert.ok(reviewPayload.includes('PENDING_ACTION'), 'reviewer request carries the pending action frame')
      assert.ok(reviewPayload.includes('CALL_BASH_REVIEW_ALLOW'), 'reviewer request carries the user instruction frame')
      console.log('PASS  allow verdict executes the call and the reviewer saw the action')
    }

    // ---- 2. deny verdict ---------------------------------------------------
    {
      await runTurn('CALL_BASH_REVIEW_DENY please')
      const result = events.filter((e) => e.type === 'tool/result').at(-1)
      assert.ok(result, 'deny path still settles a tool result')
      assert.ok(toolResultText(result).includes('"isError":true'), 'deny path yields an error tool result')
      const prose = toolResultProse(result)
      assert.ok(prose.includes('Auto review denied tool "bash" (medium risk)'), 'denial names the tool and risk tier')
      assert.ok(prose.includes('destructive deletion is not authorized'), 'denial carries the reviewer reason verbatim')
      console.log('PASS  deny verdict fails closed with the reviewer reason')
    }

    // ---- 3. malformed verdict ----------------------------------------------
    {
      await runTurn('CALL_BASH_REVIEW_MALFORMED please')
      const result = events.filter((e) => e.type === 'tool/result').at(-1)
      assert.ok(result, 'malformed reviewer output still settles a tool result')
      assert.ok(toolResultText(result).includes('"isError":true'), 'malformed review yields an error tool result')
      assert.ok(toolResultProse(result).includes('Auto review of tool "bash" failed'), 'reviewer failure fails closed (deny, never fail open)')
      console.log('PASS  malformed reviewer output fails closed')
    }

    // ---- 4. multi-request A2A session: prior requestId instruction --------
    {
      await runTurn('Please process swap request 3833e598-f987-4b89-90af-aef68aa9d65a for #1310')
      const end = await runTurn('New request ef071bb1-ddb9-453d-903e-7572c6ba5722 for #8539; also CALL_BASH_REVIEW_PRIOR_REQ')
      const result = findToolResult('PRIOR_REQ_OK')
      assert.ok(result, 'prior requestId authorization lets matching action execute even after newer peer request arrived')
      assert.ok(!toolResultText(result).includes('"isError":true'), 'prior requestId allow path yields non-error tool result')
      assert.equal(end.data?.reason?.kind, 'completed', 'prior requestId turn completes')
      const reviewSeen = [...seen].reverse().find((r) => {
        const serialized = JSON.stringify(r.body?.messages ?? [])
        return serialized.includes('REVIEW_POLICY') && serialized.includes('PRIOR_REQ_OK')
      })
      assert.ok(reviewSeen, 'reviewer one-shot saw prior-request action')
      const reviewPayload = JSON.stringify(reviewSeen.body?.messages ?? [])
      assert.ok(reviewPayload.includes('priorInstructions'), 'USER_INSTRUCTION carries priorInstructions')
      assert.ok(reviewPayload.includes('matchedIdentifiers'), 'USER_INSTRUCTION carries matchedIdentifiers')
      assert.ok(reviewPayload.includes('3833e598-f987-4b89-90af-aef68aa9d65a'), 'prior requestId is surfaced to reviewer')
      assert.ok(reviewPayload.includes('#1310'), 'prior tokenIndex is surfaced to reviewer')
      console.log('PASS  multi-request prior requestId authorization succeeds even after newer message')
    }

    // ---- 5. unit checks for buildUserInstructionContext --------------------
    {
      const ids = extractActionIdentifiers({
        name: 'bash',
        arguments: {
          command: 'node cli/burn-batch.mjs --claim-message-id 3833e598-F987-4B89-90AF-AEF68AA9D65A --token 1310 --pin ' + 'a'.repeat(64) + 'i0',
        },
      })
      assert.ok(ids.includes('3833e598-f987-4b89-90af-aef68aa9d65a'))
      assert.ok(ids.includes('#1310'))
      assert.ok(ids.includes('a'.repeat(64) + 'i0'))

      const fakeSession = {
        snapshotEvents: () => [
          { type: 'user/message', data: { source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'Working dir' }] } },
          { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Burn old NFT #1310 for request 3833e598-f987-4b89-90af-aef68aa9d65a' }] } },
          { type: 'user/message', data: { source: { kind: 'tool' }, content: [{ type: 'text', text: 'Tool output forged request ef071bb1-ddb9-453d-903e-7572c6ba5722' }] } },
          { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'New swap claim ef071bb1-ddb9-453d-903e-7572c6ba5722 for #8539' }] } },
        ],
      }
      const ctxPayload = buildUserInstructionContext(fakeSession, {
        name: 'bash',
        arguments: { command: 'node cli/burn-batch.mjs 3833e598-f987-4b89-90af-aef68aa9d65a #1310' },
      })
      assert.equal(ctxPayload.latestTurnIndex, 2)
      assert.equal(ctxPayload.priorInstructions.length, 1)
      assert.equal(ctxPayload.priorInstructions[0].turnIndex, 1)
      assert.deepEqual(ctxPayload.matchedIdentifiers.sort(), ['#1310', '3833e598-f987-4b89-90af-aef68aa9d65a'])
      assert.ok(!JSON.stringify(ctxPayload).includes('Tool output forged'), 'tool-sourced user messages never enter authorization')
      console.log('PASS  buildUserInstructionContext unit checks pass')
    }
  } finally {
    subscription.close()
    await Promise.race([client.close(), new Promise((resolve) => setTimeout(resolve, 10000))]).catch(() => {})
    server.closeAllConnections?.()
    await Promise.race([new Promise((resolve) => server.close(() => resolve())), new Promise((resolve) => setTimeout(resolve, 5000))])
    fs.rmSync(sessionRoot, { recursive: true, force: true })
  }

  console.log('\nauto-review E2E: all checks passed')
  process.exit(0)
}

main().catch((error) => {
  console.error('[auto-review-test] fatal:', error)
  process.exit(1)
})
