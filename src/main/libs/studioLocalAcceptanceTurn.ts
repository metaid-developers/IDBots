import type { CoworkStore } from '../coworkStore';
import { hasLocalAcceptanceMarker, LOCAL_ACCEPTANCE_MARKERS } from '../shared/studioLocalAcceptance';
import { buildOwnerTurnInputPrompt } from './coworkPromptStrategy';

export const LOCAL_ACCEPTANCE_TURN_GUIDANCE = [
  '<studio_local_acceptance_request>',
  'This request covers one new local static HTML report. Use task_create in this Studio turn with separate Worker steps and an unassigned final Twin consolidation step depending on all Worker steps. Give each step checkable acceptance criteria.',
  'For two Workers use dependsOnOrdinals:[1,2] on step 3. Omit preferredChannel and assigneeMetabotId on the final step. An A/B preference is a decision during that step, not owner_together work and never approval of a later file. Ask through the native queue only after verifying both inputs. Keep a timeout consequence in the question, outside the actionable options.',
  'Do not label a draft accepted. Only a successful acceptance receipt establishes completion. A refused call is not approval. Never add ownerApprovedInChat to retry a refusal.',
  'Base facts, counts and options on this request alone. Do not fill gaps from older tasks or examples. Before dispatching, check that your acceptance criteria do not invent facts beyond the source.',
  'Do not repeat or solicit earlier approvals in a new dispatch receipt. Old options in chat history are not actionable. Only offer a decision currently presented for this request.',
  'For simulations, keep scenario time separate from wall-clock timestamps. Never infer that a real action occurred. The owner-facing result should contain the outcome, any follow-up and the report link. Keep internal IDs, flags and digests in the task record.',
  'Check the actual task response for finalAcceptance="twin_local". Only that value permits independent final report acceptance after verification. Otherwise keep normal owner review. No external action, payment, publication or irreversible operation is authorized.',
  'Keep the owner-facing dispatch receipt to one short sentence. Omit tool names, flags, file paths, checklists and step IDs. The task view already shows Worker progress.',
  '</studio_local_acceptance_request>',
].join('\n');

// Do this on the untouched input, before any file or history augmentation.
// A past user row alone never authorizes a later turn, including callbacks
// that continue a conversation while the original request is still latest.
export function localAcceptanceForOwnerTurn(
  store: Pick<CoworkStore, 'getSessionWithoutMessages' | 'getLatestHumanMessageId' | 'getMessageById'>,
  turn: { sessionId: string; acknowledgeOwner?: boolean; crossUserLocked?: boolean },
  prompt: string,
): string | null {
  if (!Object.values(LOCAL_ACCEPTANCE_MARKERS).some(marker => prompt.includes(marker))) return null;
  const row = studioOwnerMessageForTurn(store,turn,prompt);
  return row && hasLocalAcceptanceMarker(row.content) ? row.id : null;
}

// Match the request before any tools run. A later message in a busy Studio
// may be unrelated, even when it belongs to the same Twin and chapter.
export function studioOwnerMessageForTurn(
  store: Pick<CoworkStore, 'getSessionWithoutMessages' | 'getLatestHumanMessageId' | 'getMessageById'>,
  turn: { sessionId: string; acknowledgeOwner?: boolean; crossUserLocked?: boolean },
  prompt: string,
) {
  if (!turn.acknowledgeOwner || turn.crossUserLocked) return null;
  const { sessionId } = turn;
  try {
    const session = store.getSessionWithoutMessages(sessionId);
    if (session?.sessionType !== 'browser' || !session.assistantMode || session.autoOrigin || !session.metabotId) return null;
    const id = store.getLatestHumanMessageId(sessionId);
    if (!id) return null;
    const row = store.getMessageById(sessionId, id);
    if (!row || row.type !== 'user' || row.id !== id) return null;
    const meta = row.metadata;
    if (meta?.source || (meta?.origin && meta.origin !== 'user') || meta?.isDelegationInternal
      || meta?.liveStageAskAnswer || meta?.interactionKind === 'steer' || meta?.submissionMode === 'steer'
      || meta?.submissionResult === 'failed' || (meta?.sourceChannel && meta.sourceChannel !== 'cowork_ui')) return null;
    return prompt === row.content || prompt === buildOwnerTurnInputPrompt(row.content) ? row : null;
  } catch {
    // An unavailable transcript must leave normal owner review in place.
    return null;
  }
}
