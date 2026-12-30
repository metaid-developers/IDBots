import type { SqliteDatabase } from '../sqliteTypes';
import type { EnqueueStudioDecisionInput, StudioDecisionQueueItem, StudioDecisionOption } from '../studioDecisionQueueStore';

const recommendationSuffix = /\s*[（(]\s*(?:Twin\s*)?(?:推荐|recommended)\s*[）)]\s*$/iu;
function verdictText(label: string) {
  return label.replace(recommendationSuffix, '').trim().replace(/^(?:[A-Z]|\d+)[.、:：·)）\s-]+/i, '');
}

// Wording can veto a misleading offer, never create authority or select
// submissions. Only the host can bind revisions in bindJointOptions.
function promisesAllDeliveries(value?: string) {
  const text = typeof value === 'string' ? value.replace(/《[^《》\r\n]+》/gu, '').trim() : '';
  return /(?:全部|所有)(?:都|均)?(?:确认验收|验收|拍板|确认|签收)|验收(?:全部|所有)/u.test(text)
    || /^全部(?:都|均)?通过$/u.test(verdictText(text))
    || /\b(?:accept|approve|sign off(?: on)?)\s+(?:all|every)\b/i.test(text);
}

function promisesJointReview(value?: string) {
  const text = typeof value === 'string' ? value.trim() : '';
  return promisesAllDeliveries(text)
    || /(?:一并|一起|同时|联合|合并|两份|两项)(?:都|均)?(?:确认验收|验收|拍板|确认|签收)|(?:两份|两项)(?:都|均)?通过|验收(?:两份|两项)|验收(?:通过)?《[^《》\r\n]+》[、和与及]《/u.test(text)
    || /\b(?:accept|approve|sign off(?: on)?) both\b|\bjoint (?:acceptance|approval|sign-off)\b/i.test(text);
}

type ReviewOffer = Pick<EnqueueStudioDecisionInput, 'title' | 'question' | 'recommendation' | 'nextStep' | 'options'>;

export function isAllDeliveriesOffer(card: Partial<ReviewOffer>, option: StudioDecisionOption) {
  const all = (o: StudioDecisionOption) => promisesAllDeliveries(o.label) || promisesAllDeliveries(o.description);
  // An explicitly narrower alternative may share a card with "Accept all".
  // Otherwise the card's own promise must be covered by the bound option.
  return all(option) || (!card.options?.some(o => o.acceptSubtaskIds && all(o))
    && [card.title, card.question, card.recommendation, card.nextStep].some(promisesAllDeliveries));
}

export function hasUnboundJointOffer(card: ReviewOffer) {
  const options = (card.options ?? []).filter(Boolean);
  if (options.some(o => !o.acceptSubtaskIds && (promisesJointReview(o.label) || promisesJointReview(o.description)))) return true;
  return !options.some(o => o.acceptSubtaskIds)
    && [card.title, card.question, card.recommendation, card.nextStep].some(promisesJointReview);
}

// Full replies only. A request to exercise delegated review is not a verdict.
// Do not search the prompt, the card, or the agent's summary for approval words.
export function isExplicitOwnerApproval(body: string): boolean {
  const answer = body.trim().replace(/[。.!！]+$/u, '').trim();
  return /^(?:我)?(?:验收通过|确认验收(?:通过)?|同意验收(?:通过)?|通过验收|接受终稿|确认通过验收)$/u.test(answer)
    || /^(?:i (?:accept|approve)(?: (?:the )?(?:final )?(?:report|delivery|deliverable))?|accepted|approved|accept|approve)$/i.test(answer);
}

// Created in main from the current owner turn, never from tool arguments.
export type StudioApproval = {
  sessionId: string;
  twinId: number | null;
  messageId: string | null;
};

// Both the queued ruling and the older direct proposal flow must attest
// to the same kind of human turn. Read it at the point of acceptance.
export function studioOwnerReply(db: SqliteDatabase, owner: StudioApproval, after: number) {
  if (!owner.sessionId || !owner.twinId || !owner.messageId || !Number.isFinite(after)) return;
  const row = db.exec(`SELECT m.id,m.content,m.metadata,m.created_at
      FROM cowork_messages m JOIN cowork_sessions s ON s.id=m.session_id
      WHERE s.id=? AND s.metabot_id=? AND s.session_type='browser' AND s.auto_origin IS NULL
        AND s.archived_at IS NULL AND m.type='user' AND m.created_at>?
      ORDER BY m.created_at DESC,m.sequence DESC,m.rowid DESC LIMIT 1`,
  [owner.sessionId,owner.twinId,after])[0]?.values[0];
  if (!row || row[0] !== owner.messageId || !Number.isFinite(row[3])) return;
  let meta;
  try { meta = JSON.parse(String(row[2])); } catch { return; }
  if (typeof meta?.submissionId !== 'string' || !meta.submissionId.trim() || meta.submissionMode !== 'continue'
      || meta.source || meta.sourceChannel || meta.isDelegationInternal || meta.liveStageAskAnswer
      || (meta.origin && meta.origin !== 'user') || meta.submissionResult === 'failed') return;
  return {content:String(row[1]),createdAt:Number(row[3])};
}

export function ownerBody(text: string, cardId: string) {
  const trimmed = text.trim();
  if (!trimmed.startsWith('>')) return trimmed;
  const [quote, ...rest] = trimmed.split(/\r?\n\r?\n/);
  const lines = quote.split(/\r?\n/);
  if (!lines.every(line => line.startsWith('>'))) return '';
  const ids = lines.map(line => line.slice(1).trim()).filter(line => line.startsWith('[decision:'));
  if (ids.length !== 1 || ids[0] !== '[decision:' + cardId + ']') return '';
  return rest.join('\n\n').trim();
}

function optionMatches(body: string, option: StudioDecisionOption, options?: StudioDecisionOption[]) {
  const label = option.label.trim();
  if (!label || /[\r\n]/.test(label)) return false;
  const answer = body.replace(/[。.!！]+$/u, '').trim();
  // Mirror decisionChoices: only a flagged recommendation hides the suffix.
  // Keep the original stored label and revision bindings for the transaction.
  const displayed = (o: StudioDecisionOption) => o.recommended
    ? o.label.trim().replace(recommendationSuffix, '').trim() : o.label.trim();
  const selected = (text: string) => !!text && (answer === text || answer.replace(/^(?:我选|选择)[ \t]*/u, '') === text);
  const shown = displayed(option);
  if (!selected(label) && !selected(shown)) return false;
  if (options?.some(o => o !== option && (displayed(o) === shown || selected(o.label.trim()) || selected(displayed(o))))) {
    return false;
  }

  const verdict = verdictText(label);
  // This label is an explicit, single-report ruling only when the owner
  // chose that exact option on the presented card. Never use it as a free
  // floating approval in another task or on a joint review.
  if (!option.acceptSubtaskIds) return isExplicitOwnerApproval(verdict)
    || (verdict === '验收汇总报告' && !options?.some(o => o.acceptSubtaskIds));
  const count = option.acceptSubtaskIds.length;
  if (/^验收通过《[^《》\r\n]{1,100}》(?:[、和与及]《[^《》\r\n]{1,100}》){1,11}$/u.test(verdict)) {
    const names = Array.from(verdict.matchAll(/《([^《》]+)》/gu), m => m[1].trim());
    return names.length === count && names.every(Boolean) && new Set(names).size === count;
  }
  if (/^(?:两份|两项|验收两份|验收两项|accept both)/i.test(verdict) && count !== 2) return false;
  return /^(?:(?:两份|两项|全部|一并|一起|同时)(?:都|均)?(?:验收通过|通过|验收|确认验收)|验收(?:两份|全部|两项)|accept (?:both|all))$/i.test(verdict);
}

// Reject a label the Studio verifier could never honor before notifying the owner.
export function hasInvalidJointLabel(options: StudioDecisionOption[]) {
  if (!options.some(o => o.acceptSubtaskIds)) return false;
  // A joint card cannot route a single approval through applyStudioRuling.
  // Keep unrelated actions such as rework available.
  return options.some(o => Boolean(o.acceptSubtaskIds) !== optionMatches(o.label, o, options));
}

export function requireStudioApproval(
  db: SqliteDatabase, owner: StudioApproval | undefined, card: StudioDecisionQueueItem, joint?: StudioDecisionOption,
) {
  if (!owner) {
    // Non-Studio stores and cloud channels lack the desktop composer receipt.
    // Never let an omitted adapter argument bypass an actual Studio presentation.
    if (card.presentedSessionId && db.exec("SELECT 1 FROM pragma_table_info('cowork_sessions') WHERE name='session_type'")[0]?.values.length
        && db.exec("SELECT 1 FROM cowork_sessions WHERE id=? AND session_type='browser'", [card.presentedSessionId])[0]?.values.length) {
      throw new Error('STUDIO_EXPLICIT_OWNER_REVIEW_REQUIRED');
    }
    return;
  }
  if (!owner.sessionId || !owner.twinId || !owner.messageId || card.status !== 'presenting'
      || owner.sessionId !== card.presentedSessionId || owner.twinId !== card.twinMetabotId
      || !card.presentedAt || !Number.isFinite(Date.parse(card.presentedAt))) {
    throw new Error('STUDIO_EXPLICIT_OWNER_REVIEW_REQUIRED');
  }
  const reply = studioOwnerReply(db, owner, Date.parse(card.presentedAt));
  if (!reply) throw new Error('STUDIO_EXPLICIT_OWNER_REVIEW_REQUIRED');
  if (card.kind !== 'acceptance' && !card.evidence.some(e => e?.primaryDeliverable === true)) {
    throw new Error('STUDIO_CHOICE_IS_NOT_DELIVERY_APPROVAL');
  }
  // An older card may claim joint sign-off with no joint targets. Do not
  // consume even an explicit approval for just the first step in that case.
  if (!joint && hasUnboundJointOffer(card)) throw new Error('STUDIO_UNBOUND_JOINT_OFFER');
  const body = ownerBody(reply.content, card.id);
  const accepted = joint ? optionMatches(body, joint, card.options)
    : isExplicitOwnerApproval(body) || card.options.some(option => optionMatches(body, option, card.options));
  if (!accepted) throw new Error('STUDIO_EXPLICIT_OWNER_REVIEW_REQUIRED');
}
