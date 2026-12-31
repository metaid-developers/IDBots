import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

/**
 * Improvement #1 (single-card acceptance) static guard: the acceptance card is
 * the ONE place the owner reads the verdict and acts. These source-level
 * invariants keep the "single card" contract from regressing:
 *   1. the card leads with the stored conclusion headline (+ fallback);
 *   2. the Accept & Close / Rework buttons live INSIDE the card;
 *   3. goal/criteria render as capped previews (scroll-successful, P12-safe);
 *   4. deliverable URIs stay openable (openGroupTaskUri), not copy-only;
 *   5. the detail view hands the decision actions to the card AND keeps the
 *      header Accept/Rework visible whenever the task is in review.
 */

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (relative) =>
  fs.readFileSync(path.join(projectRoot, 'src', 'renderer', 'components', 'groupTasks', relative), 'utf8');

test('card: conclusion headline with deterministic fallback, buttons inside, previewed goal/criteria', () => {
  const source = read('AcceptanceSummaryCard.tsx');

  // 1 — the stored conclusion is the headline; a deterministic deliverable-count
  //     line (same record, no second prose voice) stands in when absent.
  assert.ok(source.includes('summary.conclusion'), 'renders the stored conclusion');
  assert.ok(
    source.includes('groupTasksAcceptanceConclusionFallback'),
    'falls back to the deterministic deliverable-count headline',
  );

  // 2 — the decision buttons live in the card, driven by the actions prop,
  //     and stay visible while the card is collapsed (never behind Expand).
  assert.ok(
    source.includes('export interface AcceptanceSummaryCardActions'),
    'card declares its actions contract',
  );
  assert.ok(source.includes("actions.onAccept"));
  assert.ok(source.includes("actions.onRework"));
  assert.ok(
    source.includes("i18nService.t('groupTasksAcceptClose')"),
    'Accept & Close rendered inside the card',
  );
  assert.ok(
    source.includes("i18nService.t('groupTasksBackToWork')"),
    'Rework rendered inside the card',
  );
  const actionsIdx = source.indexOf('{actions && (');
  const expandedIdx = source.indexOf('{expanded && (');
  assert.ok(actionsIdx >= 0 && expandedIdx > actionsIdx, 'in-card actions render before the collapsed body');

  // 3 — goal/criteria previews keep the card scannable (full text behind expand).
  assert.ok(source.includes('PreviewableField'), 'preview fields used');
  assert.ok(source.includes('FIELD_PREVIEW_MAX_CHARS'), 'preview cap defined');
  assert.ok(
    source.includes('max-h-64 overflow-y-auto'),
    'expanded body stays internally scrollable (P12: group history stays visible)',
  );

  // 4 — deliverable URIs open in the right surface, not copy-only.
  assert.ok(
    source.includes('openGroupTaskUri(deliverable.uri)'),
    'metaweb/http URIs are openable from the card',
  );
});

test('detail view: card carries the decision; header Accept/Rework stay visible in review', () => {
  const source = read('GroupTaskDetailView.tsx');

  // The info dialog now hosts the card. Both actions must travel through
  // the dialog, and must remain unavailable outside review.
  const modal = source.match(/<GroupTaskInfoModal\b[\s\S]*?\/>/)?.[0] ?? '';
  const callbacks = new Map([...modal.matchAll(
    /(onAccept|onRework)=\{detail\.status === 'review'\s*\?\s*\(\) => \{([^}]*)\}\s*:\s*undefined\}/g,
  )].map(([, prop, body]) => [prop, body]));
  for (const [prop, action] of [['onAccept', "setConfirmAction('done')"], ['onRework', 'handleReopen()']]) {
    const handler = callbacks.get(prop);
    assert.ok(handler, prop + ' is gated on review');
    assert.ok(handler.includes('setInfoModalOpen(false)'), prop + ' dismisses the info dialog');
    assert.ok(handler.includes(action), prop + ' reaches the owner action');
  }
  const card = read('GroupTaskInfoModal.tsx').match(/<AcceptanceSummaryCard\b[\s\S]*?\/>/)?.[0] ?? '';
  assert.match(
    card,
    /actions=\{\s*onAccept && onRework\s*\?\s*\{\s*onAccept,\s*onRework,\s*reworking:\s*reworking\b[^}]*\}\s*: undefined\s*\}/,
    'both review actions and the in-flight state reach the acceptance card',
  );

  // Header Accept/Rework must remain visible whenever the task is in review
  // (not gated on a missing summary). The collapsed card also keeps in-card
  // copies, but the top-right is the owner's one-click accept path and must
  // never vanish.
  const headerAccept = source.match(
    /canAcceptGroupTask\(detail\.status\)[\s\S]{0,120}?onClick=\{\(\) => setConfirmAction\('done'\)\}/,
  );
  assert.ok(headerAccept, 'header accept button still exists');
  assert.match(
    source,
    /canAcceptGroupTask\(detail\.status\) && \(/,
    'header accept button is gated on review status',
  );
  assert.doesNotMatch(
    source,
    /canAcceptGroupTask\(detail\.status\) && !detail\.acceptanceSummary/,
    'header accept button must not hide when a summary record exists',
  );
  assert.doesNotMatch(
    source,
    /canReopenGroupTask\(detail\.status\) && !detail\.acceptanceSummary/,
    'header rework button must not hide when a summary record exists',
  );
});

test('detail view: Accept & Close cannot white-screen on a close payload without members', () => {
  const source = read('GroupTaskDetailView.tsx');

  // The owner view used to write the close IPC result into detail state and
  // then call detail.members.find — a bare GroupTask row (no members) threw
  // and unmounted the whole renderer.
  assert.ok(
    source.includes('Array.isArray(detail.members)'),
    'members is coerced to an array before render',
  );
  assert.ok(
    source.includes('Array.isArray(detail.deliverables)'),
    'deliverables is coerced to an array before render',
  );
  assert.doesNotMatch(
    source,
    /detail\.members\.find\(/,
    'must not call members.find on the raw detail payload',
  );
  assert.ok(
    source.includes('Array.isArray(updated?.members)'),
    'close handler refuses to install a payload that lacks members',
  );
});
