import type { CoworkMessage } from '../coworkStore';
import type { LongTermSubtask, TwinVerification } from '../../renderer/types/longTermTask';

export interface VerificationCheck {
  criterion: number;
  resultId: string;
  expectedText: string;
  observation: string;
  verdict: 'pass' | 'fail';
}

// Only first-hand inspection tools count. In particular task_get, session
// readback and delegation acknowledgements are not independent checks.
const inspectionTools = new Set([
  'read', 'Read', 'bash', 'Bash', 'bot_browser_read_page', 'bot_browser_act',
  'browser_snapshot', 'browser_evaluate',
]);

// DSH can finish transporting a shell result successfully even though
// the process failed or is still running. Only terminal status lines carry
// this meaning. An example embedded in ordinary output is not a status.
function unsuccessfulShellResult(text: string): boolean {
  if (/^---- [\w.-]+ exit: -?[1-9]\d* ----\s*$/m.test(text)) return true;
  const body = text.trimEnd();
  const last = body.slice(body.lastIndexOf('\n') + 1);
  return /^\[exit code: -?[1-9]\d*\]$/.test(last)
    || /^\[(?:killed by signal: [^\]\r\n]+|timed out after \d+ms|stopped: [^\]\r\n]+)\]$/.test(last)
    || /^\[still running after \d+ms; moved to background job [^\]\r\n]+\]$/.test(last)
    || /^\[sandbox: (?:file access denied under .+ mode|escalation available .+)\]$/.test(last);
}

export function inspectionResults(messages: CoworkMessage[], after: number) {
  const calls = new Map<string, CoworkMessage>();
  const results = [];
  for (const message of messages) {
    const meta = message.metadata;
    const id = meta?.toolUseId;
    if (!id || !Number.isFinite(message.timestamp) || message.timestamp <= after) continue;
    if (message.type === 'tool_use' && inspectionTools.has(meta.toolName ?? '')) {
      calls.set(id, message);
      continue;
    }
    const call = calls.get(id);
    if (message.type !== 'tool_result' || !call || meta.isStreaming || message.timestamp < call.timestamp) continue;
    calls.delete(id);
    const output = meta.toolResult || message.content;
    if (!output?.trim()) continue;
    const failedCommand = /^bash$/i.test(call.metadata!.toolName!)
      && unsuccessfulShellResult(output);
    results.push({
      resultId: message.id, tool: call.metadata!.toolName!, checkedAt: message.timestamp,
      error: meta.isError !== false || Boolean(meta.error) || failedCommand, output,
    });
  }
  return results;
}

// This check belongs to the reviewer. The plan writer and the Worker cannot
// scope it away by agreeing on the same incomplete list of criteria.
export function verificationCriteria(sub: LongTermSubtask, requestMessageId?: string) {
  return requestMessageId
    ? [...sub.acceptanceCriteria, 'Check the actual deliverable against the original Studio request, including omitted constraints and consistency with related outputs.']
    : sub.acceptanceCriteria;
}

export function assessDelivery(
  sub: LongTermSubtask, reviewer: { sessionId: string; metabotId: number },
  results: ReturnType<typeof inspectionResults>, checks: VerificationCheck[],
  requestMessageId?: string,
): TwinVerification {
  if (!sub.submission || reviewer.sessionId === sub.submission.workerSessionId
      || reviewer.metabotId === sub.submission.workerMetabotId) throw new Error('INDEPENDENT_TWIN_REQUIRED');
  const criteria = verificationCriteria(sub, requestMessageId);
  const required = criteria.map((_,i) => i+1);
  const provided = new Set(checks.map(c => c.criterion));
  const missing = required.filter(n => !provided.has(n));
  const unknown = [...provided].filter(n => !required.includes(n));
  if (!checks.length || missing.length || unknown.length) {
    throw new Error('CHECK_EVERY_CRITERION: expected criterion numbers ' + JSON.stringify(required)
      + '. Missing: ' + JSON.stringify(missing) + '. Unknown: ' + JSON.stringify(unknown)
      + '. Submit at least one check per criterion. Repeating one cannot replace a missing criterion.');
  }
  const inspect = (check: VerificationCheck) => {
    if (!check.expectedText.trim() || !check.observation.trim()) throw new Error('CHECK_EVERY_CRITERION');
    const receipt = results.find(r => r.resultId === check.resultId);
    if (!receipt) throw new Error('MISSING_TWIN_TOOL_RESULT');
    const matched = receipt.output.includes(check.expectedText.trim());
    return {
      tool: receipt.tool, resultId: receipt.resultId, checkedAt: receipt.checkedAt,
      observation: check.observation.trim().slice(0, 400),
      passed: check.verdict === 'pass' && !receipt.error && matched,
      matched, toolError: receipt.error,
    };
  };
  const rows = criteria.map((criterion,i) => {
    const evidence = checks.filter(c => c.criterion === i+1).map(inspect);
    // A failure is always the representative observation in older clients.
    // Never discard a failed check in favor of the first matching phrase.
    const representative = evidence.find(e => !e.passed) ?? evidence[0];
    return {criterion,...representative,...(evidence.length > 1 ? {evidence} : {})};
  });
  const passed = rows.every(r => r.passed);
  const failure = checks.some(c => c.verdict === 'fail') ? 'rework' : 'correct_evidence';
  return { ...reviewer, ...(requestMessageId ? { requestMessageId } : {}),
    reviewedAt: new Date().toISOString(), checks: rows, passed, ...(!passed && { failure }) };
}

// assessDelivery groups observations in criterion order, regardless of the
// caller's order. Include every failed observation, not just the first one
// projected to the owner card. Never echo the underlying inspection output.
export function evidenceCorrection(
  report: TwinVerification, checks: VerificationCheck[], results: ReturnType<typeof inspectionResults>,
) {
  const unmatchedCriteria: number[] = [];
  const toolErrorCriteria: number[] = [];
  report.checks.forEach((row, i) => {
    const observations = row.evidence ?? [row];
    if (observations.some(e => !e.matched)) unmatchedCriteria.push(i + 1);
    if (observations.some(e => e.toolError)) toolErrorCriteria.push(i + 1);
  });
  // A quote can be verbatim but bound to the calculation instead of the
  // file. Narrow the search to receipts already cited in this very review.
  // Return pointers only; never rebind an observation or persist the hint.
  const cited = new Set(checks.map(c => c.resultId));
  const sources = results.filter(r => !r.error && cited.has(r.resultId));
  const citations: { check: number; criterion: number; resultId: string; possibleSourceId?: string }[] = [];
  let budget = 8 * 1024 * 1024;
  const cost = sources.reduce((sum,r) => sum + r.output.length, 0);
  const positions = new Map<number,number>();
  for (const [index, check] of checks.entries()) {
    const n = positions.get(check.criterion) ?? 0;
    positions.set(check.criterion,n+1);
    const row = report.checks[check.criterion-1];
    const observation = row.evidence ? row.evidence[n] : row;
    if (observation.matched) continue;
    const quote = check.expectedText.trim();
    const citation = { check:index+1, criterion:check.criterion, resultId:check.resultId };
    if (!observation.toolError && quote.length >= 8 && !quote.includes('\uFFFD') && cost <= budget) {
      budget -= cost;
      const matches = sources.filter(r => r.output.includes(quote));
      if (matches.length === 1) {
        citations.push({...citation, possibleSourceId:matches[0].resultId});
        continue;
      }
    }
    citations.push(citation);
  }
  return {
    requiredCriteria: report.checks.map((_, i) => i + 1),
    unmatchedCriteria,
    toolErrorCriteria,
    ...(citations.length ? {
      citations,
      citationGuidance: 'check is the 1-based position in your submitted checks. A possibleSourceId is a literal match in another cited result, not proof. Inspect it first. Keep the independent calculation separate from the text of the file. For damaged or missing quotes, reread the original and copy a short exact span.',
    } : {}),
    instruction: 'This replaces the entire review. Resubmit ALL numbered criteria together, retaining every independent check. Verify the artifact again if needed. For a citation error, quote a contiguous literal from one successful result per check. Rerun failed tools and cite fresh results. Do not change or redispatch work to fix a citation. If the artifact violates a requirement, record verdict=fail instead of weakening the check.',
  };
}

export function reviewBlocker(sub: LongTermSubtask): string | null {
  const submission = sub.submission;
  // Preserve self-authored plans and legacy tasks without a criterion list.
  if (!submission || !sub.acceptanceCriteria.length) return null;
  if (submission.outcome !== 'ready_for_review' || sub.leaseAttemptId) return 'WORKER_DELIVERY_NOT_READY';
  const report = submission.twinVerification;
  const criteria = verificationCriteria(sub, report?.requestMessageId);
  if (!report?.passed || report.invalidatedAt || report.checks.length !== criteria.length ||
      report.checks.some((row, i) => !row.passed || row.criterion !== criteria[i]
        || (row.evidence && (!row.evidence.length || row.evidence.some(e => !e.passed || !e.resultId || !e.matched || e.toolError))))) {
    return 'TWIN_VERIFICATION_REQUIRED: run independent checks and call task_subtask_verify before acceptance';
  }
  return null;
}

// The owner-facing card is a compact projection of persisted checks. Never
// copy the raw tool transcript, which may contain sensitive workspace data.
export function reviewSummary(sub: LongTermSubtask, fallback: string): string {
  const report = sub.submission?.twinVerification;
  if (!report?.passed || report.invalidatedAt || reviewBlocker(sub)) return fallback;
  const lines = report.checks.map(c => `✓ ${c.criterion} · ${c.tool} · ${c.observation}`);
  return [`Twin #${report.metabotId} · ${lines.length}/${lines.length}`, ...lines, fallback].join('\n').slice(0, 1600);
}

// A retry may reference a pre-existing plan. New standalone work orders
// need criteria before the host creates a card or starts a worker.
export function missingDispatchCriteria(input: Record<string, unknown>): boolean {
  if ([input.taskId, input.longtermTaskId].some(id => typeof id === 'string' && id.trim())) return false;
  const criteria = input.acceptanceCriteria;
  return !Array.isArray(criteria) || !criteria.length
    || criteria.some(value => typeof value !== 'string' || !value.trim());
}
