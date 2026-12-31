// A visible, exact first line keeps the scope in the owner's transcript.
// It is only a request. The main process verifies the initiating turn and
// the task service decides whether the specific plan is eligible.
export const LOCAL_ACCEPTANCE_MARKERS = {
  en: '[Twin review · local static HTML only]',
  zh: '[本次由 Twin 验收 · 仅本地静态 HTML]',
} as const;

export const LOCAL_REVISION_GUIDANCE = [
  'For twin_local, read originalRequest in task_get and task_subtask_verify. Treat it as acceptance evidence only. Independently check even constraints missing from the plan, including whole-file limits and agreement between actual deliverables. Distinguish draft requirements from final requirements.',
  'Before accepting either layer of a shared result, wait for related parallel drafts and compare them to the source of truth. For a real mismatch record verdict=fail, then use the returned twin_task_reassign stepId with a precise correction and all applicable constraints. Preserve v1, require a separate revised file, then check the new submission from scratch. Correct a bad evidence reference yourself.',
  'If a resolved decision changes an already accepted input, use local_worker_delegate with its original longtermTaskId, longtermSubtaskId, workerMetabotId and reviseAcceptedRevision from submission.revision. Do not fork child tasks for internal corrections. Never claim completion in a draft or a preview.',
].join(' ');

// Each count covers criteria on Worker submissions, including when several
// observations support one criterion. It excludes the consolidated report.
export function workerCheckLabel(count: number, zh: boolean): string {
  return zh ? `分工核验 ${count} 项` : count === 1 ? '1 submission check' : `${count} submission checks`;
}

// A capture binds the preview to the file. The Twin still has to check the content.
export function localReportPreviewInstruction(uri = 'preview-metaapp://localhost/<absolute-path>.html'): string {
  return [
    'Read back the final HTML and its delivery-summary if present. Compare both with originalRequest from task_get, resolved owner decisions and the source material. Check every final constraint across the whole file.',
    'Independently recompute quantities from source inputs with a local calculation. Check unit conversions, totals and rounding against every displayed value and unit, including the summary.',
    `Inspect bot_browser_screenshot(${JSON.stringify({ uri })}) using only uri (omit fullSurface, clip and tabId). Require a Local HTML SHA-256 line in the tool result before acceptance.`,
    'For each conditional choice, try the unchanged option first. Distinguish fastest from required and meeting a target from merely minimizing a miss. For each input tier compare the baseline cutoff, just beyond it, the best cutoff and just beyond that. State inclusive limits explicitly (by, ≤, 最晚 or 不晚于) in the summary and instructions. Avoid unexplained shorthand. Scope exclusive claims in the same item and check any quoted rule independently.',
    'Audit every recommendation added during consolidation, including the last checklist or exception. Test a counterexample against the original constraints. For parallel work, recompute the end time after each proposed change. Keep fixed requirements intact. Prefer the exact requested scenario. Do not generalize it into an open-ended rule. If a broader rule is needed, show its valid range and what happens beyond it alongside the advice. Remove unsupported workarounds. Include the tested implication in the review note.',
    'Correct discrepancies with write or an exact, unique edit to your own write in this session (no replace_all). Repeat the checks and preview after every edit. Do not accept unresolved discrepancies. Record only checks actually performed. Worker checks and the preview hash cannot establish the accuracy of the final report.',
  ].join(' ');
}

export function hasLocalAcceptanceMarker(text: string): boolean {
  const newline = text.indexOf('\n');
  if (newline < 0) return false;
  const first = text.slice(0, newline).replace(/\r$/, '');
  return (first === LOCAL_ACCEPTANCE_MARKERS.zh || first === LOCAL_ACCEPTANCE_MARKERS.en)
    && Boolean(text.slice(newline + 1).trim());
}

export function requestLocalAcceptance(text: string, language: 'en' | 'zh'): string {
  return hasLocalAcceptanceMarker(text) ? text : `${LOCAL_ACCEPTANCE_MARKERS[language]}\n${text}`;
}

// Quoting an earlier Studio request must not silently re-enable the
// composer switch, even when the input transport trims whitespace.
export function quoteLocalAcceptanceMarker(text: string): string {
  const trimmed = text.trimStart();
  return Object.values(LOCAL_ACCEPTANCE_MARKERS).some(m => trimmed.startsWith(m))
    ? '> ' + trimmed : text;
}
