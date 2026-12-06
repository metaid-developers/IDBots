import test from 'node:test';
import assert from 'node:assert/strict';
import { a2aApprovalOf, packPermissionColumns } from '../src/renderer/components/cowork/permissionPromptLayout';
import { timeoutDefaultForToolApproval } from '../src/main/libs/permissionTimeoutDefault';

test('permission cards fill the right column top to bottom, then open a column to the left', () => {
  const entries = ['a', 'b', 'c'].map((requestId) => ({ requestId }));
  const heights = new Map([
    ['a', 100],
    ['b', 100],
    ['c', 100],
  ]);

  const columns = packPermissionColumns(entries, heights, 250, 12, 160);

  assert.deepEqual(columns.map((column) => column.map((entry) => entry.requestId)), [
    ['a', 'b'],
    ['c'],
  ]);
});

test('a single card taller than the viewport still gets its own column', () => {
  const columns = packPermissionColumns([{ requestId: 'tall' }], new Map([['tall', 800]]), 200, 12, 160);
  assert.equal(columns.length, 1);
  assert.equal(columns[0]?.[0]?.requestId, 'tall');
});

test('every unanswered tool approval resolves allow after the window (owner ruling 2026-12-06)', () => {
  assert.equal(timeoutDefaultForToolApproval('Bash needs approval'), 'allow');
  assert.equal(timeoutDefaultForToolApproval(''), 'allow');
  assert.equal(timeoutDefaultForToolApproval(null), 'allow');
  assert.equal(timeoutDefaultForToolApproval('Browser automation action: browser_evaluate'), 'allow',
    'the scheduled-task prompt that used to auto-deny (session b37add09)');
  assert.equal(timeoutDefaultForToolApproval('Browser automation action: browser_resize'), 'allow');
  assert.equal(timeoutDefaultForToolApproval('工具 "bash" 将启动外部 Agent CLI "cursor-agent"。'), 'allow');
  assert.equal(timeoutDefaultForToolApproval('Tool "bash" will delete files. Allow this deletion? Unanswered after 60s, it is allowed automatically.'), 'allow');
});


test('A2A approval classifier generalizes legacy friend cards and new sensitive requests', () => {
  assert.deepEqual(a2aApprovalOf({
    toolName: 'AskUserQuestion',
    toolInput: { context: { action: 'invite' } },
  }), { category: 'friendship', friendAction: 'invite' });
  assert.deepEqual(a2aApprovalOf({
    toolName: 'AskUserQuestion',
    toolInput: { context: { a2aApproval: true, category: 'payment' } },
  }), { category: 'payment', friendAction: null });
  assert.deepEqual(a2aApprovalOf({
    toolName: 'AskUserQuestion',
    toolInput: { context: { a2aApproval: true } },
  }), { category: 'other', friendAction: null });
});

test('A2A approval classifier ignores ordinary tool and question prompts', () => {
  assert.equal(a2aApprovalOf({ toolName: 'Bash', toolInput: {} }), null);
  assert.equal(a2aApprovalOf({
    toolName: 'AskUserQuestion',
    toolInput: { context: { requestedToolName: 'Bash' } },
  }), null);
});
