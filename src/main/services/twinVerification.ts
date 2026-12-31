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

export function assessDelivery(
  sub: LongTermSubtask, reviewer: { sessionId: string; metabotId: number },
  results: ReturnType<typeof inspectionResults>, checks: VerificationCheck[],
): TwinVerification {
  if (!sub.submission || reviewer.sessionId === sub.submission.workerSessionId
      || reviewer.metabotId === sub.submission.workerMetabotId) throw new Error('INDEPENDENT_TWIN_REQUIRED');
  if (!checks.length || checks.length !== sub.acceptanceCriteria.length) throw new Error('CHECK_EVERY_CRITERION');
  const rows = sub.acceptanceCriteria.map((criterion, i) => {
    const check = checks.find(c => c.criterion === i + 1);
    if (!check || !check.expectedText.trim() || !check.observation.trim()) throw new Error('CHECK_EVERY_CRITERION');
    const receipt = results.find(r => r.resultId === check.resultId);
    if (!receipt) throw new Error('MISSING_TWIN_TOOL_RESULT');
    const matched = receipt.output.includes(check.expectedText.trim());
    return {
      criterion, tool: receipt.tool, resultId: receipt.resultId, checkedAt: receipt.checkedAt,
      observation: check.observation.trim().slice(0, 400),
      passed: check.verdict === 'pass' && !receipt.error && matched,
      matched, toolError: receipt.error,
    };
  });
  return { ...reviewer, reviewedAt: new Date().toISOString(), checks: rows, passed: rows.every(r => r.passed) };
}

export function reviewBlocker(sub: LongTermSubtask): string | null {
  const submission = sub.submission;
  // Preserve self-authored plans and legacy tasks without a criterion list.
  if (!submission || !sub.acceptanceCriteria.length) return null;
  if (submission.outcome !== 'ready_for_review' || sub.leaseAttemptId) return 'WORKER_DELIVERY_NOT_READY';
  const report = submission.twinVerification;
  if (!report?.passed || report.invalidatedAt || report.checks.length !== sub.acceptanceCriteria.length ||
      report.checks.some((row, i) => !row.passed || row.criterion !== sub.acceptanceCriteria[i])) {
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
