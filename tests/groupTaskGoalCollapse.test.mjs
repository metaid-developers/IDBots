import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

/**
 * Task #33's goal is a single 2528-char line. The detail now opens the goal
 * in an info dialog, keeping it out of the fixed transcript header. The same
 * collapse contract keeps the review actions within reach there.
 *   1. the collapsed state is the React default (useState(false));
 *   2. the preview = first paragraph (first line break) further capped by a
 *      character constant — a long single-line goal must fold too;
 *   3. the triangle toggle before the label and the inline expand toggle drive
 *      the SAME flag (either one expands the full text);
 *   4. the flag resets when the view is reused for another task.
 */

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (component) => fs.readFileSync(
  path.join(projectRoot, 'src', 'renderer', 'components', 'groupTasks', component),
  'utf8',
);
const source = read('GroupTaskInfoModal.tsx');
const detail = read('GroupTaskDetailView.tsx');

test('goal: collapses by default with a capped first-paragraph preview', () => {
  assert.match(detail, /\[infoModalOpen, setInfoModalOpen\] = useState\(false\)/);
  assert.match(detail, /infoModalOpen && \(\s*<GroupTaskInfoModal/);
  assert.doesNotMatch(detail, /\{detail\.goal\b/, 'full goal never occupies the fixed transcript header');
  // 1 — default collapsed.
  assert.ok(
    source.includes('const [goalExpanded, setGoalExpanded] = useState(false)'),
    'goalExpanded defaults to false (collapsed)',
  );

  // 2 — first-paragraph split + character cap (single-line goals fold too).
  assert.ok(
    source.includes('GOAL_PREVIEW_MAX_CHARS'),
    'preview cap constant defined',
  );
  const capMatch = source.match(/GOAL_PREVIEW_MAX_CHARS = (\d+)/);
  assert.ok(capMatch, 'GOAL_PREVIEW_MAX_CHARS has a numeric value');
  assert.ok(Number(capMatch[1]) > 0 && Number(capMatch[1]) <= 400, 'cap stays in a sane range');
  assert.ok(
    source.includes('goalText.search(/\\r?\\n/)'),
    'preview cuts at the first line break (paragraph boundary)',
  );
  assert.ok(
    source.includes('goalHasMore = goalFirstBreak !== -1 || goalText.length > GOAL_PREVIEW_MAX_CHARS'),
    'toggle only appears when the goal actually overflows the preview',
  );
});

test('goal: triangle and inline toggle drive the same expand flag', () => {
  // 3 — both affordances share the same callback and announce their state.
  assert.match(source, /const toggleGoal = \(\) => setGoalExpanded\(expanded => !expanded\)/);
  const block = source.slice(source.indexOf('{/* Task goal */}'), source.indexOf('{/* Acceptance summary */}'));
  const toggles = block.match(/onClick=\{toggleGoal\}/g) ?? [];
  assert.ok(toggles.length === 2, `expected triangle + inline toggles, found ${toggles.length}`);
  assert.match(block, /<ChevronRightIcon/);
  assert.ok(block.includes("i18nService.t('groupTasksGoalLabel')"), 'label rendered before the goal text');
  assert.equal(block.match(/aria-expanded=\{goalExpanded\}/g)?.length, 2);

  // 4 — reuse across tasks never leaks an expanded goal into the next task
  //     (the reset effect is anchored by its comment; `}, [taskId]);` alone
  //     first matches refreshDetail's ending above it).
  const resetEffectIdx = detail.indexOf('Reset per-task transcript state');
  const resetCallIdx = detail.indexOf('setInfoModalOpen(false)', resetEffectIdx);
  const resetEffectEnd = detail.indexOf('}, [taskId]);', resetEffectIdx);
  assert.ok(resetEffectIdx >= 0, 'per-task reset effect found');
  assert.ok(
    resetCallIdx > resetEffectIdx && resetCallIdx < resetEffectEnd,
    'changing tasks unmounts the goal dialog and resets its expansion state',
  );
});
