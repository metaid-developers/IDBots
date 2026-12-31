import test from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';

function loadCompiledModule(modulePath) {
  const originalLoad = Module._load;
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === 'electron') {
      return {
        app: {
          isPackaged: false,
          getAppPath: () => process.cwd(),
          getPath: () => process.cwd(),
        },
      };
    }
    return originalLoad.apply(this, arguments);
  };
  try {
    return require(modulePath);
  } finally {
    Module._load = originalLoad;
  }
}

const require = Module.createRequire(import.meta.url);
const { deriveSessionTitle, sanitizeGeneratedSessionTitle, generateSessionTitle } = loadCompiledModule(
  '../dist-electron/main/libs/coworkUtil.js'
);

test('title refinement ignores partial or promoted text, including a truncated fallback', async (t) => {
  const completion = loadCompiledModule('../dist-electron/main/services/cognitiveChatCompletion.js');
  const prompt = 'Build a shooting schedule in HTML';
  let reply;
  t.mock.method(completion, 'chatCompletionWithTools', async () => reply);
  for (const [stopReason, contentBlockTypes, content] of [
    ['max_tokens', ['thinking', 'text'], 'Shoot'],
    ['length', ['text'], 'Mark'],
    ['stop', ['reasoning'], 'Reasoning'],
    ['end_turn', ['thinking', 'reasoning-fallback'], 'Reasoning'],
  ]) {
    reply = { content, responseMetadata: { stopReason, contentBlockTypes } };
    assert.equal(await generateSessionTitle(prompt), prompt, JSON.stringify(reply));
  }
  reply = { content: 'AI', responseMetadata: { stopReason: 'end_turn', contentBlockTypes: ['thinking', 'text'] } };
  assert.equal(await generateSessionTitle(prompt), 'AI');
  reply = { content: 'Mark' };
  assert.equal(await generateSessionTitle(prompt), 'Mark');
});

test('a stray model number cannot replace a local session title, but named numbers survive', async (t) => {
  const completion = loadCompiledModule('../dist-electron/main/services/cognitiveChatCompletion.js');
  t.mock.method(completion, 'chatCompletionWithTools', async () => ({
    content: '"16"', responseMetadata: { stopReason: 'end_turn', contentBlockTypes: ['text'] },
  }));
  const prompt = 'BW74 | Build a local shooting schedule from 09:00 for 70 minutes';
  assert.equal(await generateSessionTitle(prompt), deriveSessionTitle(prompt));
  assert.equal(await generateSessionTitle('Discuss episode 16'), '16');
  assert.equal(await generateSessionTitle('16'), '16');
});

test('deriveSessionTitle keeps short same-language input and truncates long input', () => {
  assert.equal(deriveSessionTitle('帮我改登录页'), '帮我改登录页');
  assert.equal(deriveSessionTitle('   hello   world  '), 'hello world');
  assert.equal(deriveSessionTitle('x'.repeat(60)).length, 53);
  assert.match(deriveSessionTitle('x'.repeat(60)), /\.\.\.$/);
});

test('sanitizeGeneratedSessionTitle strips quotes and uses fallback when empty', () => {
  assert.equal(sanitizeGeneratedSessionTitle('"Fix login page"', 'fallback'), 'Fix login page');
  assert.equal(sanitizeGeneratedSessionTitle('「修登录页」\nextra', 'fallback'), '修登录页');
  assert.equal(sanitizeGeneratedSessionTitle('   ', 'fallback'), 'fallback');
  assert.equal(sanitizeGeneratedSessionTitle('New Session', 'fallback'), 'fallback');
  assert.equal(sanitizeGeneratedSessionTitle('a'.repeat(80), 'fallback').length, 50);
});
