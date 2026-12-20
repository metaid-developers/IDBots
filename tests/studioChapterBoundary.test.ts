import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildStudioChapterBoundaryQuestion,
  formatStudioChapterBoundaryContext,
  parseStudioChapterBoundaryProbability,
  STUDIO_CHAPTER_BOUNDARY_QUESTION_ID,
} from '../src/main/cerebellum/studioChapterBoundary';

test('chapter boundary question is conservative around follow-ups and ambiguity', () => {
  const question = buildStudioChapterBoundaryQuestion();
  assert.match(question.instructions, /Return true only when/);
  assert.match(question.instructions, /Task completion.*not chapter boundaries/);
  assert.match(question.criteria.false, /ambiguous/);
});

test('chapter context is bounded and serialized as data', () => {
  const serialized = formatStudioChapterBoundaryContext({
    chapterIndex: 3,
    title: 'active work',
    recentExchanges: 'x'.repeat(5_000),
  });
  const parsed = JSON.parse(serialized);
  assert.equal(parsed.chapter_index, 3);
  assert.equal(parsed.recent_exchanges.length, 4_000);
  assert.equal(parsed.title, 'active work');
  assert.equal(parsed.boundaryMessageSequence, undefined, 'local message boundaries are not sent to the classifier');
});

test('active task context is bounded and does not veto an unrelated new topic', () => {
  const question = buildStudioChapterBoundaryQuestion();
  assert.match(question.instructions, /An unrelated active task is not a reason to keep the current chapter/);
  const parsed = JSON.parse(formatStudioChapterBoundaryContext({
    chapterIndex: 4,
    title: 'chapter',
    recentExchanges: 'recent',
    activeTasksSummary: 't'.repeat(2_000),
  }));
  assert.equal(parsed.active_tasks.length, 1_600);
});

test('boundary parser accepts only finite numeric verdicts and clamps them', () => {
  const wrap = (noul: unknown) => ({ answers: { [STUDIO_CHAPTER_BOUNDARY_QUESTION_ID]: { noul } } });
  assert.equal(parseStudioChapterBoundaryProbability(wrap(0.94)), 0.94);
  assert.equal(parseStudioChapterBoundaryProbability(wrap(1.4)), 1);
  assert.equal(parseStudioChapterBoundaryProbability(wrap(-0.2)), 0);
  assert.equal(parseStudioChapterBoundaryProbability(wrap('true')), null);
  assert.equal(parseStudioChapterBoundaryProbability({ answers: {} }), null);
});
