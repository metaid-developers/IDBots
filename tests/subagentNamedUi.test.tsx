import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import coworkReducer, { upsertSubagentTask } from '../src/renderer/store/slices/coworkSlice';
import { mergeSubagentEntries, SubagentTaskRow } from '../src/renderer/components/cowork/SubagentPanel';
import type { CoworkSubagentSummary, SubagentTaskState } from '../src/renderer/types/cowork';

test('upsertSubagentTask merges only defined fields so later progress/finish events keep name, label, and provider', () => {
  let state = coworkReducer(
    undefined,
    upsertSubagentTask({
      taskId: 'child-fork-1',
      sessionId: 'sess-1',
      subagentType: 'fork',
      name: 'analyst',
      label: 'fork analysis',
      description: 'fork analysis',
      provider: 'fork',
      mode: 'continuable',
      status: 'running',
      startedAt: 1000,
    }),
  );

  // Simulate a later progress event where optional fields arrive as undefined.
  state = coworkReducer(
    state,
    upsertSubagentTask({
      taskId: 'child-fork-1',
      sessionId: 'sess-1',
      name: undefined,
      label: undefined,
      description: undefined,
      provider: undefined,
      subagentType: undefined,
      summary: 'Reviewing parent turn context',
      status: 'idle',
      updatedAt: 2000,
    }),
  );

  // Simulate a metadata-only update without status — must not reset 'idle' to 'running'.
  state = coworkReducer(
    state,
    upsertSubagentTask({
      taskId: 'child-fork-1',
      sessionId: 'sess-1',
      status: undefined,
      updatedAt: 2500,
    }),
  );

  const row = state.subagentTasks['child-fork-1'];
  assert.equal(row.name, 'analyst');
  assert.equal(row.label, 'fork analysis');
  assert.equal(row.description, 'fork analysis');
  assert.equal(row.provider, 'fork');
  assert.equal(row.subagentType, 'fork');
  assert.equal(row.status, 'idle');
  assert.equal(row.summary, 'Reviewing parent turn context');
  assert.equal(row.startedAt, 1000);
  assert.equal(row.updatedAt, 2500);
});

test('mergeSubagentEntries correlates live tasks with durable catalog entries without duplicating rows', () => {
  const liveTasks: SubagentTaskState[] = [
    {
      taskId: 'child-1',
      sessionId: 'sess-1',
      subagentType: 'fork',
      name: 'analyst',
      description: 'fork analysis',
      provider: 'fork',
      status: 'idle',
      startedAt: 1000,
    },
  ];
  const postHoc: CoworkSubagentSummary[] = [
    {
      agentId: 'child-1',
      name: 'analyst',
      label: 'fork analysis',
      provider: 'fork',
      status: 'idle',
    },
    {
      agentId: 'child-old-2',
      name: 'reviewer',
      label: 'code review',
      provider: 'spawn',
      status: 'completed',
    },
  ];

  const entries = mergeSubagentEntries(liveTasks, postHoc);
  assert.equal(entries.length, 2);
  assert.equal(entries[0].key, 'task-child-1');
  assert.equal(entries[0].agentId, 'child-1');
  assert.equal(entries[0].summary?.name, 'analyst');
  assert.equal(entries[1].key, 'agent-child-old-2');
  assert.equal(entries[1].agentId, 'child-old-2');
  assert.equal(entries[1].summary?.name, 'reviewer');
});

test('SubagentTaskRow displays provider badge, subagent name pill, label, and transcript button', () => {
  const markup = renderToStaticMarkup(
    <SubagentTaskRow
      sessionId="sess-1"
      agentId="child-1"
      task={{
        taskId: 'child-1',
        sessionId: 'sess-1',
        subagentType: 'fork',
        name: 'analyst',
        description: 'fork analysis',
        provider: 'fork',
        status: 'idle',
      }}
      summary={{
        agentId: 'child-1',
        name: 'analyst',
        label: 'fork analysis',
        provider: 'fork',
        status: 'idle',
      }}
    />,
  );
  assert.match(markup, />fork</);
  assert.match(markup, />analyst</);
  assert.match(markup, />fork analysis</);
  assert.match(markup, />🌙</);
  // Transcript expand toggle (+) should render because agentId is correlated.
  assert.match(markup, />\+</);
});

test('SubagentTaskRow renders post-hoc named fork subagent cleanly without duplicating name when label is absent', () => {
  const markup = renderToStaticMarkup(
    <SubagentTaskRow
      sessionId="sess-1"
      agentId="child-posthoc"
      summary={{
        agentId: 'child-posthoc',
        name: 'agent-2',
        provider: 'fork',
        status: 'completed',
      }}
    />,
  );
  assert.match(markup, />fork</);
  assert.equal((markup.match(/agent-2/g) ?? []).length, 2); // title attribute + single visible span (no duplicate pill)
  assert.match(markup, />✅</);
});
