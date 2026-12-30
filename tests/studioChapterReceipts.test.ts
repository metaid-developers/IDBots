import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveStudioChapterAutoClose } from '../src/main/libs/studioChapterTriggers';
import { requestLocalAcceptance } from '../src/main/shared/studioLocalAcceptance';
import {
  chapterDeliveries, formatStudioChaptersPromptBlock, generateStudioChapterCard,
  resolveStudioChapterReceipt, studioChapterDialogue,
} from '../src/main/libs/studioChapterCard';

const baseInput = {
  isStudioOwnerSession: true,
  usage: null,
  pendingTaskBoundary: false,
  chapterMessageCount: 0,
  lastAutoCloseAt: null,
  now: 1_000_000,
};

test('DC-51: a verified delivery informs the summary without forcing a chapter break', async () => {
  const owner = { id: 'm', type: 'user' as const, timestamp: 1, content: requestLocalAcceptance('Report', 'en') };
  const reply = { id: 'a', type: 'assistant' as const, timestamp: 120, content: 'Delegated' };
  const receipt = { id: 't', title: 'Brief', doneAt: 220, file: '/brief.html', submissions: 2, criteria: 10 };
  const localDelivery = (id: string) => id === owner.id ? receipt : null;
  const chapter = { chapterIndex: 1, startedAt: 97 };
  const messages = studioChapterDialogue([owner, reply], chapter);
  const evaluate = (dialogue: typeof messages) => resolveStudioChapterReceipt(dialogue, localDelivery);
  assert.ok(evaluate(messages));
  assert.ok(evaluate([owner]));
  assert.equal(resolveStudioChapterAutoClose({
    ...baseInput, pendingTaskBoundary: true, chapterMessageCount: messages.length,
  }), null);
  assert.equal(evaluate([{ ...owner, content: 'Report' }, reply]), null);
  assert.equal(evaluate([{ ...owner, id: 'other' }, reply]), null);
  assert.equal(evaluate([...messages, { ...owner, id: 'second', timestamp: 140 }]), null);
  assert.equal(evaluate([...messages, { ...reply, timestamp: 221 }]), null);
  assert.equal(evaluate(studioChapterDialogue([owner, reply], { ...chapter, chapterIndex: 2 })), null);
  const result = await generateStudioChapterCard({
    messages, localDelivery, callLlm: async () => { throw new Error('Unexpected model fallback'); },
  });
  assert.equal(result.source, 'receipt');
  assert.deepEqual(result.card.openLoops, []);
  assert.deepEqual(result.card.artifacts, [receipt.id, receipt.file]);
});

test('DC-61B: mixed chapters reconcile dispatch with scoped background receipts at synthesis and recall', async () => {
  const chapter = { chapterIndex: 8, startedAt: 2, endedAt: 90, title: 'Film',
    summaryMarkdown: 'Submitted to two workers', contentJson: JSON.stringify({ open_loops: ['Other decision'] }),
    closeReason: 'semantic_boundary', llmId: 'model' };
  const film = { id: 'film', title: 'Film', originAt: 30, doneAt: 100, file: '/private/film.html', submissions: 2, criteria: 13 };
  const deliveries = chapterDeliveries([chapter], [film, { ...film, id: 'ride', originAt: 90 }]);
  assert.deepEqual(deliveries, [film]);
  const block = formatStudioChaptersPromptBlock([chapter], deliveries);
  assert.match(block, /Other decision/);
  assert.match(block, /film.html/);
  assert.doesNotMatch(block, /private|ride/);
  for (const size of [2, 12]) {
    const prompts: string[] = [];
    const result = await generateStudioChapterCard({
      messages: Array.from({ length: size }, (_, i) => ({
        id: String(i), timestamp: i + 5, type: i % 2 ? 'assistant' as const : 'user' as const, content: 'Film '.repeat(900),
      })),
      deliveries,
      callLlm: async (_, prompt) => {
        prompts.push(prompt);
        return JSON.stringify({ title: 'Film', summary: 'Film', open_loops: ['Other decision'] });
      },
    });
    assert.equal(result.segmentCount > 1, size > 2);
    assert.match(prompts.at(-1)!, /film.html/);
    assert.ok(prompts.slice(0, -1).every(p => !p.includes('film.html')));
    assert.deepEqual(result.card.openLoops, ['Other decision']);
  }
});
