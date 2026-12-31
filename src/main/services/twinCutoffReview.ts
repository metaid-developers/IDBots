import type { CoworkMessage } from '../coworkStore';
import type { LongTermSubtask } from '../../renderer/types/longTermTask';
import type { inspectionResults, VerificationCheck } from './twinVerification';

type CutoffCheck = { resultId: string; at: string; inclusiveLine: number; strictLine: number };
type Receipt = ReturnType<typeof inspectionResults>[number];

// The text can describe different scenarios. A matching clock is a reason
// to inspect BOTH statements, never an automatic rejection of the Worker.
const inclusive = /(?:≤|<=|不晚于|不得晚于|最迟|no later than|at or before)\s*(\d{1,2}:[0-5]\d)(?![\d:])/gi;
const strict = /(?:开工|动工|出发|启动|开始)(?:时刻|时间)?\s*(?:早于(?!或|等)|<(?![=]))|(?:start|depart)(?:s|ing)? (?:strictly )?(?:earlier than|before)\b/i;
const time = /(?<![\d:])(?:[01]?\d|2[0-3]):[0-5]\d(?![\d:])/g;
const clock = (value: string) => value.padStart(5, '0');

function* numberedLines(output: string) {
  let lineNo = 0;
  for (const line of output.slice(0, 128 * 1024).split(/\r?\n/)) {
    lineNo++;
    const numbered = /^(\d{1,6}):\s/.exec(line);
    yield { index: numbered ? Number(numbered[1]) : lineNo, line, text: line.slice(numbered?.[0].length ?? 0).trim() };
  }
}

function scan(output: string) {
  const allowed = new Map<string, number>();
  const earlier = new Map<string, number>();
  for (const { index, text } of numberedLines(output)) {
    if (!text || text.startsWith('>')) continue;
    for (const clause of text.split(/[。；;！!\n]/)) {
      for (const match of clause.matchAll(inclusive)) {
        const at = clock(match[1]);
        if (!allowed.has(at)) allowed.set(at, index);
      }
      const marker = strict.exec(clause);
      if (!marker) continue;
      // Ignore a following clause or examples unrelated to the comparison.
      const context = clause.slice(marker.index + marker[0].length, marker.index + marker[0].length + 80);
      for (const value of context.split(/[，。]/, 1)[0].matchAll(time)) earlier.set(clock(value[0]), index);
    }
  }
  return { allowed, earlier };
}

// Scope probes to successful reads of this submission, after the handoff.
// No extra file access, no borrowing another assignment's times, no path
// or raw tool text in the returned guidance.
export function cutoffChecks(sub: LongTermSubtask, messages: CoworkMessage[], results: Receipt[]): CutoffCheck[] {
  const files = new Set(sub.submission?.artifacts?.filter(a => a.kind === 'file').map(a => a.uri));
  if (!files.size) return [];
  const calls = new Map<string, string>();
  const receiptById = new Map(results.filter(r => !r.error && /^read$/i.test(r.tool)).map(r => [r.resultId, r]));
  const checks = new Map<string, CutoffCheck>();
  for (const message of messages) {
    const id = message.metadata?.toolUseId;
    if (!id) continue;
    if (message.type === 'tool_use') {
      const file = message.metadata?.toolInput?.file_path;
      if (typeof file === 'string' && files.has(file)) calls.set(id, file);
      else calls.delete(id);
      continue;
    }
    const receipt = receiptById.get(message.id);
    const file = calls.get(id);
    if (!receipt || !file) continue;
    calls.delete(id);
    const { allowed, earlier } = scan(receipt.output);
    for (const [at, strictLine] of earlier) {
      const inclusiveLine = allowed.get(at);
      if (!inclusiveLine || inclusiveLine === strictLine) continue;
      // A fresh read must be usable without citing every earlier copy.
      const key = file + '\n' + at;
      if (checks.size < 6 || checks.has(key)) checks.set(key, { resultId: receipt.resultId, at, inclusiveLine, strictLine });
    }
  }
  return [...checks.values()];
}

export const cutoffGuidance = 'Check the exact cutoff and one minute later. A strict start-before statement and an inclusive limit may conflict. '
  + 'For a pass, cite both literal clauses (operator and time) from the indicated result, and explain whether equality is allowed for the same case. '
  + 'If the instructions disagree, record verdict=fail and return the work with the original constraints. Do not force rework for a missing citation.';

// Only apply to otherwise valid passes. A substantive failure must always
// reach the ordinary revision path, even without the additional citations.
export function missingCutoffChecks(probes: CutoffCheck[], checks: VerificationCheck[], results: Receipt[]) {
  const lines = new Map<string, Map<number, string>>();
  for (const probe of probes) {
    if (lines.has(probe.resultId)) continue;
    const receipt = results.find(r => r.resultId === probe.resultId && !r.error);
    if (!receipt) continue;
    const source = new Map<number, string>();
    for (const { index, line } of numberedLines(receipt.output)) source.set(index, line);
    lines.set(probe.resultId, source);
  }
  // A time can be reused in different cases. A quote from another row of
  // the same file does not explain this particular pair of statements.
  const cited = checks.flatMap(c => c.expectedText.trim().split(/\r?\n/).map(quote => ({
    id: c.resultId, quote, ...scan(quote),
  })));
  return probes.filter(p => {
    const source = lines.get(p.resultId);
    return !cited.some(c => c.id === p.resultId && c.allowed.has(p.at) && source?.get(p.inclusiveLine)?.includes(c.quote))
      || !cited.some(c => c.id === p.resultId && c.earlier.has(p.at) && source?.get(p.strictLine)?.includes(c.quote));
  });
}
