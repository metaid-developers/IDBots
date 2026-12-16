// supportedReasoningEffort: an effort is bound only when the model's resolved
// capability lists it (see plugins/idbots-effort-support.mjs, issue #207).
//
// Run: node test/effort-support.test.mjs   (from dsh-runtime/)

import assert from 'node:assert/strict'
import test from 'node:test'
import { supportedReasoningEffort } from '../plugins/idbots-effort-support.mjs'

const llmWith = (info) => ({ resolveModelInfo: async () => info })
const ladder = (...ids) => ({ reasoning: { efforts: ids.map((id) => ({ id })) } })

test('a model with no reasoning capability takes no explicit effort, off included', async () => {
  assert.equal(await supportedReasoningEffort(llmWith({}), 'local', 'qwen', 'off'), undefined)
  assert.equal(await supportedReasoningEffort(llmWith({}), 'local', 'qwen', 'high'), undefined)
})

test('a listed effort is kept, an unlisted one is dropped', async () => {
  // e.g. a catalog model whose ladder includes off keeps the fast path.
  assert.equal(await supportedReasoningEffort(llmWith(ladder('off', 'low', 'high')), 'openai', 'gpt-5.5', 'off'), 'off')
  // e.g. an always-thinking model that omits off.
  assert.equal(await supportedReasoningEffort(llmWith(ladder('low', 'high')), 'ark', 'glm-5.3', 'off'), undefined)
  assert.equal(await supportedReasoningEffort(llmWith(ladder('low', 'high')), 'ark', 'glm-5.3', 'low'), 'low')
})

test('no effort stays no effort', async () => {
  assert.equal(await supportedReasoningEffort(llmWith(ladder('off')), 'p', 'm', undefined), undefined)
})

test('an unavailable capability lookup leaves the effort to the kernel check', async () => {
  assert.equal(await supportedReasoningEffort(undefined, 'p', 'm', 'off'), 'off')
  assert.equal(await supportedReasoningEffort(llmWith(undefined), 'p', 'm', 'off'), 'off')
  const failing = { resolveModelInfo: async () => { throw new Error('model lookup failed') } }
  assert.equal(await supportedReasoningEffort(failing, 'p', 'm', 'off'), 'off')
})
