import { deliveryOutcome } from './deliveryOutcome';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { parse, type DefaultTreeAdapterTypes } from 'parse5';
import type { LongTermEvidence, LongTermSubtask } from '../../renderer/types/longTermTask';
import type { SqliteDatabase } from '../sqliteTypes';
import { localFilesystemPathFromArtifactRef, previewMetaappUriForPath } from '../libs/localPreviewUri';
import { localReportPreviewInstruction } from '../shared/studioLocalAcceptance';
import { auditStudioClosure } from './studioClosureAudit';
import { reviewBlocker } from './twinVerification';
import { readReportContent, explainStartConflict } from './studioReportBoundaries';

export type LocalGrant = {
  task_id: string;
  origin_message_id: string;
  twin_metabot_id: number;
  final_subtask_id: string;
  revoked_at: string | null;
};

export type TwinCaller = { sessionId: string; metabotId: number | null };
const MAX_BYTES = 512 * 1024;
const staticTags = new Set(('html head title meta style body main header footer article section aside nav address ' +
  'h1 h2 h3 h4 h5 h6 div p pre code samp kbd var time br wbr hr blockquote table caption thead tbody tfoot tr td th colgroup col ' +
  'strong em small big b i s u sub sup ins del bdi bdo ruby rt rp span ul ol li dl dt dd mark details summary ' +
  'figure figcaption abbr cite q data meter progress').split(' '));

// This is a verdict on a report, never permission for an external action.
export function isStaticReport(html: string): boolean {
  if (!html.trim() || Buffer.byteLength(html) > MAX_BYTES || html.includes('\0')) return false;
  const nodes: DefaultTreeAdapterTypes.Node[] = [parse(html)];
  const unsafeCss = /\\|\/\*|@(?:import|font-face|namespace|document|property|counter-style)|(?:url|src|image|image-set|cross-fade|paint|element|expression)\s*\(/i;
  let visibleText = false;
  while (nodes.length) {
    const node = nodes.pop()!;
    if ('childNodes' in node) for (const child of node.childNodes) nodes.push(child);
    if (node.nodeName === '#text' && 'value' in node && node.value.trim()
        && !['title', 'style', 'head'].includes(node.parentNode?.nodeName ?? '')) visibleText = true;
    if (!('tagName' in node)) continue;
    if (!staticTags.has(node.tagName)) return false;
    if (node.tagName === 'style' && node.childNodes.some(c => 'value' in c && unsafeCss.test(c.value))) return false;
    for (const { name, value } of node.attrs) {
      if (name === 'style' && unsafeCss.test(value)) return false;
      if (name === 'charset' && !/^utf-?8$/i.test(value)) return false;
      if (!/^(?:id|class|lang|dir|title|role|style|name|charset|content|colspan|rowspan|scope|width|height|open|hidden|datetime|value|max|min|start|aria-[\w-]+|data-[\w-]+)$/.test(name)) return false;
    }
  }
  return visibleText;
}

function inside(root: string, file: string) {
  const rel = path.relative(root, file);
  return rel && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

// Read one passive document, never a set of linked files. The inspection
// surface renders only these bytes and never navigates to a filesystem URI.
export function readLocalReviewHtml(cwd: string, file: string): Buffer {
  if (!path.isAbsolute(file) || !path.isAbsolute(cwd) || /^[\\/]{2}/.test(file) || !/\.html?$/i.test(file)
      || !inside(cwd, file) || !inside(fs.realpathSync(cwd), fs.realpathSync(file)) || !fs.lstatSync(file).isFile()) {
    throw new Error('LOCAL_WORKSPACE_HTML_REQUIRED');
  }
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0) | (fs.constants.O_NOFOLLOW ?? 0));
  let bytes: Buffer;
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || !st.size || st.size > MAX_BYTES) throw new Error('LOCAL_HTML_SIZE');
    bytes = Buffer.alloc(st.size + 1);
    if (fs.readSync(fd, bytes) !== st.size) throw new Error('LOCAL_HTML_CHANGED');
    bytes = bytes.subarray(0, st.size);
  } finally { fs.closeSync(fd); }
  if (!isStaticReport(bytes.toString('utf8'))) throw new Error('STATIC_HTML_REQUIRED: plain text and inline CSS only. Remove CSS comments, links, images, scripts and forms');
  return bytes;
}

// Replay only a single unambiguous literal edit to a known full write. No
// fuzzy matches, replacement syntax or dependence on the current disk copy.
function editedReport(source: string | undefined, input: Record<string, unknown>): string | undefined {
  const { old_string: before, new_string: after, replace_all: all } = input;
  if (source === undefined || typeof before !== 'string' || !before || typeof after !== 'string'
      || (all !== undefined && all !== false)) return undefined;
  const start = source.indexOf(before);
  if (start < 0 || source.indexOf(before, start + 1) >= 0) return undefined;
  const result = source.slice(0, start) + after + source.slice(start + before.length);
  return Buffer.byteLength(result) <= MAX_BYTES ? result : undefined;
}

// A screenshot alone is not proof of the bytes on disk. Link the Twin's
// original write, any local corrections and a later preview in one session.
function reviewFile(db: SqliteDatabase, session: string, cwd: string, file: string, after: number) {
  const bytes = readLocalReviewHtml(cwd, file);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const results = db.exec(`WITH recent AS (
    SELECT rowid AS rid, length(CAST(metadata AS BLOB)) AS size FROM cowork_messages
    WHERE session_id=? AND created_at>=? AND type IN ('tool_use','tool_result') ORDER BY created_at DESC,rowid DESC LIMIT 128
  ) SELECT id,type,metadata,created_at,length(content) FROM cowork_messages
    WHERE rowid IN (SELECT rid FROM recent) AND (SELECT sum(size) FROM recent)<=4194304 ORDER BY created_at,rowid`,
  [session, after])[0]?.values ?? [];
  const inputs = new Map<string, { name: string; input: Record<string, unknown>; order: number }>();
  let source: string | undefined;
  let lastChange = -1;
  let previewResultId = '';
  // The rowid tiebreaker above distinguishes calls in the same millisecond.
  for (const [order, [id, kind, raw, , length]] of results.entries()) {
    const meta = JSON.parse(String(raw || '{}'));
    const key = meta?.toolUseId;
    if (!key) continue;
    if (kind === 'tool_use') {
      inputs.set(key, { name: meta.toolName, input: meta.toolInput ?? {}, order });
      continue;
    }
    const call = inputs.get(key);
    inputs.delete(key);
    if (!call || meta.isError !== false || meta.error || meta.isStreaming || !length) continue;
    const input = call.input;
    if ((call.name === 'write' || call.name === 'edit')
        && typeof input.file_path === 'string' && path.resolve(cwd, input.file_path) === file) {
      if (call.name === 'write') {
        source = typeof input.content === 'string' && Buffer.byteLength(input.content) <= MAX_BYTES
          ? input.content : undefined;
      } else {
        source = call.order > lastChange ? editedReport(source, input) : undefined;
      }
      lastChange = order;
      previewResultId = '';
    }
    if (source !== undefined && call.order > lastChange && input.tabId === undefined && !input.clip && !input.fullSurface
        && call.name === 'bot_browser_screenshot' && typeof input.uri === 'string'
        // Only the browser's second summary line can carry a digest. Later
        // text may include arbitrary paths supplied by the caller.
        && typeof meta.toolResult === 'string' && /^Captured Bot Browser (?:tab|local review) — /.test(meta.toolResult)
        && meta.toolResult.split('\n', 2)[1] === 'Local HTML SHA-256: ' + sha256
        && /^preview-(?:file|metaapp):\/\//i.test(input.uri) && localFilesystemPathFromArtifactRef(input.uri) === file) {
      previewResultId = String(id);
    }
  }
  if (source === undefined || !bytes.equals(Buffer.from(source))) throw new Error('WRITE_AND_PREVIEW_REQUIRED: use write in this session for the exact final HTML after Worker acceptance. ' + localReportPreviewInstruction(previewMetaappUriForPath(file)));
  if (!previewResultId) throw new Error('PREVIEW_RECEIPT_REQUIRED: the file write is verified. Keep Worker approvals and the file unchanged. ' + localReportPreviewInstruction(previewMetaappUriForPath(file)));
  const { conflict, tableIssues } = readReportContent(bytes);
  if (conflict) throw new Error(explainStartConflict(conflict));
  if (tableIssues.length) throw new Error(tableIssues.join(' ') +
    ' Compare the claims with the original request. Correct the report and preview again. Keep accepted inputs.');
  const outcome = deliveryOutcome(bytes);
  return { sha256, previewSessionId: session, previewResultId, ...(outcome && { outcome }) };
}

// Workers sometimes put a local check label or a prose observation in
// evidence.other. Ignore annotations only, never artifacts or references.
function isCheckAnnotation(entry: LongTermEvidence, workerSessionId: string): boolean {
  if (entry.kind !== 'other' || typeof entry.uri !== 'string') return false;
  const text = entry.uri.trim();
  // A self-reference records where checks ran. It cannot stand in for
  // the file, another session's checks, or the Twin's independent review.
  if (/^[\w-]+$/.test(workerSessionId) && text === 'machine-check@session:' + workerSessionId) return true;
  // Legacy local checks emitted a short label instead of an internal reference.
  if (/^(?:python3?|shasum|sha256sum)\s*(?:断言|复算|校验|验证)记录（本会话工具输出）$/i.test(text)) return true;
  if (/^internal:[\w-]+$/.test(text)) return true;
  if (!/^(?:grep|rg|wc|ls|read|bash|test|check|工具输出|验证记录)\s/i.test(text)) return false;
  return !/[a-z][\w+.-]*:|[\\/]{2}|(?:^|[\s：:(])(?:\.{1,2})?[\\/]|[\p{L}\p{N}_-]\.[\p{L}\p{N}_-]/iu.test(text);
}

// Reject malformed references while the original Worker can correct them.
// Submission checks the shape only. Only the final review reads the files,
// after independent verification and all scope checks have succeeded.
export function localWorkerEvidenceError(
  ordinal: number,
  sub: Pick<NonNullable<LongTermSubtask['submission']>, 'workerSessionId' | 'artifacts' | 'evidence' | 'revision'>,
  check: 'submission' | 'review' | 'final',
): string | null {
  const originals = new Set<string>();
  const invalid: string[] = [];
  const kind = (value: string) => ['dir','file','other','metaapp','pin','url','metafile','branch'].includes(value)
    ? value : 'unknown';
  for (const [i, artifact] of sub.artifacts.entries()) {
    if (!isLocalFile(artifact, check === 'final')) invalid.push('artifacts[' + i + '] (kind=' + kind(artifact.kind) + ')');
    else originals.add(artifact.uri);
  }
  for (const [i, entry] of sub.evidence.entries()) {
    if (isCheckAnnotation(entry, sub.workerSessionId ?? '')) continue;
    if (entry.kind === 'other' && originals.has(entry.uri)) continue;
    if (!isLocalFile(entry, check === 'final')) invalid.push('evidence[' + i + '] (kind=' + kind(entry.kind) + ')');
    else originals.add(entry.uri);
  }
  if (!invalid.length && originals.size) return null;
  const fix = check === 'submission' ? 'Correct the entries and resubmit the same draft now.'
    : check === 'review' ? 'Request a corrected Worker submission before verifying.'
    : 'Request scoped revisions of the listed submissions with reviseAcceptedRevision. The Twin final step must remain unassigned.';
  return 'LOCAL_FILES_ONLY: Worker step #' + ordinal + ' ' + (invalid.join(', ') || 'submission')
    + (sub.revision ? ' in current submission revision ' + sub.revision : '')
    + ' requires kind=file and an absolute local file path. A declared SHA-256 must match the original.'
    + ' Put checks in the file evidence note. Do not submit directories, invented URIs or other references. ' + fix;
}

function isLocalFile(entry: { kind: string; uri: string; sha256?: string }, verifyOriginal: boolean): boolean {
  if (entry.kind !== 'file' || typeof entry.uri !== 'string'
      || !path.isAbsolute(entry.uri) || /^[\\/]{2}/.test(entry.uri)) return false;
  if (entry.sha256 !== undefined && !/^[a-f0-9]{64}$/i.test(entry.sha256)) return false;
  if (!verifyOriginal) return true;
  try {
    const stat = fs.lstatSync(entry.uri);
    if (!stat.isFile()) return false;
    if (entry.sha256 === undefined) return true;
    const hash = createHash('sha256');
    const buffer = Buffer.alloc(65536);
    const fd = fs.openSync(entry.uri, 'r');
    try {
      let size = 0;
      for (let n; (n = fs.readSync(fd, buffer)) > 0;) {
        size += n;
        if (size > stat.size) return false;
        hash.update(buffer.subarray(0, n));
      }
      return size === stat.size && hash.digest('hex') === entry.sha256.toLowerCase();
    } finally { fs.closeSync(fd); }
  } catch { return false; }
}

export function eligibleLocalStep(step: Pick<LongTermSubtask, 'preferredChannel' | 'acceptanceCriteria'>): boolean {
  return (step.preferredChannel === null || step.preferredChannel === 'delegate_bot')
    && Array.isArray(step.acceptanceCriteria) && step.acceptanceCriteria.length > 0
    && step.acceptanceCriteria.every(c => typeof c === 'string' && c.trim().length > 0);
}

export function reviewTwinLocalReport(
  db: SqliteDatabase, grant: LocalGrant, caller: TwinCaller | undefined, final: LongTermSubtask,
  steps: LongTermSubtask[], file: string | undefined, note: string,
): NonNullable<LongTermEvidence['twinLocalReceipt']> {
  if (grant.revoked_at || !caller?.sessionId || grant.twin_metabot_id !== caller.metabotId
      || final.id !== grant.final_subtask_id || final.taskId !== grant.task_id || final.status !== 'in_progress'
      || !file || !note.trim()) throw new Error('SCOPED_TWIN_FINAL_REQUIRED');
  if (final.submission || final.assigneeMetabotId) {
    throw new Error('LOCAL_FINAL_OCCUPIED: a Worker is recorded on the Twin report step. Preserve the evidence and request one explicit owner review of the final report. Neither acceptance tool can sign this automatically');
  }
  const owner = db.exec(`SELECT s.cwd FROM long_term_tasks t
    JOIN cowork_sessions s ON s.id=? AND s.metabot_id=?
    JOIN cowork_sessions o ON o.id=t.origin_session_id AND o.metabot_id=s.metabot_id
    JOIN cowork_messages m ON m.id=t.origin_message_id AND m.session_id=o.id AND m.type='user'
    WHERE t.id=? AND t.stage='active' AND t.origin_channel='studio' AND t.origin_message_id=?
      AND t.origin_session_id=t.definition_session_id AND t.parent_task_id IS NULL
      AND (s.id=o.id OR s.id=(SELECT json_extract(value,'$') FROM kv WHERE key='studio_supervision_session:ltt:'||t.id))
      AND NOT EXISTS (SELECT 1 FROM long_term_tasks WHERE parent_task_id=t.id)`,
  [caller.sessionId, caller.metabotId, final.taskId, grant.origin_message_id])[0]?.values[0];
  if (!owner?.[0]) throw new Error('STUDIO_TASK_SESSION_REQUIRED');
  const audit = auditStudioClosure(db, final.taskId);
  if (audit.status !== 'blocked' || audit.truncated || audit.blockers.length !== 2
      || !audit.blockers.some(b => b.kind === 'subtask' && b.id === final.id && b.status === 'in_progress')
      || !audit.blockers.some(b => b.kind === 'task' && b.id === final.taskId && b.status === 'active')) {
    const sibling = steps.find(s => s.id !== final.id && s.status !== 'accepted' && s.status !== 'skipped');
    const next = sibling
      ? 'finish step #' + sibling.ordinal + ' (' + sibling.id + ') first. Verify the submission, accept the delegation and then task_subtask_accept the step. After all inputs pass, write and preview the final HTML again'
      : 'check pending rulings, sibling jobs and reviews';
    throw new Error('OPEN_DECISION_OR_RELATED_WORK: ' + next);
  }
  const corrections: string[] = [];
  let verifiedCriteria = 0;
  const start = db.exec(`SELECT max(created_at) FROM long_term_events
    WHERE task_id=? AND subtask_id=? AND kind IN ('began','replanned')`, [final.taskId, final.id])[0]?.values[0][0];
  let after = Date.parse(String(start ?? final.createdAt));
  for (const s of steps) {
    if (s.metataskRoot || s.leaseAttemptId || !eligibleLocalStep(s)) throw new Error('LOCAL_CRITERIA_REQUIRED');
    if (s.id === final.id) continue;
    const sub = s.submission;
    const review = sub?.twinVerification;
    if (s.status !== 'accepted' || !s.acceptedAt || !sub?.workerSessionId || sub.blockers?.length || sub.workerMetabotId !== s.assigneeMetabotId
        || sub.workerMetabotId === caller.metabotId || !review || review.metabotId !== caller.metabotId
        || (review.requestMessageId && review.requestMessageId !== grant.origin_message_id)
        || review.sessionId === sub.workerSessionId || reviewBlocker(s)
        || review.checks.some(c => !c.matched || c.toolError || !c.resultId)) throw new Error('VERIFIED_WORKER_SUBMISSIONS_REQUIRED');
    const issue = localWorkerEvidenceError(s.ordinal, sub, 'final');
    if (issue) corrections.push(issue);
    verifiedCriteria += review.checks.length;
    after = Math.max(after, Date.parse(s.acceptedAt));
  }
  if (corrections.length) throw new Error(corrections.join(' '));
  if (!verifiedCriteria || !Number.isFinite(after)) throw new Error('VERIFIED_WORKER_SUBMISSIONS_REQUIRED');
  return { ...reviewFile(db, caller.sessionId, String(owner[0]), file, after), verifiedSubtasks: steps.length - 1, verifiedCriteria };
}
