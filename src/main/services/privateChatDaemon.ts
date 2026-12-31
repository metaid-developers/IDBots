/**
 * Private Chat Daemon: process unprocessed private_chat_messages.
 * Decrypts with ECDH, intercepts ping/pong (MetaSwarm handshake), otherwise LLM reply + encrypt + broadcast.
 * SDD Task 14: encrypted private chat daemon and MetaSwarm handshake.
 */

import type { SqliteDatabase as Database } from '../sqliteTypes';
import { reconcilePrivateChatDisplayGaps } from './privateChatDisplayReconcile';
import { isSqliteWasmBoundsError } from '../sqliteRecovery';
import { getPrivateKeyBufferForEcdh } from './metabotWalletService';
import { stripLoneSurrogates, truncateUtf16Units, truncateUtf16UnitsFromEnd } from '../libs/llmSafeText';
import {
  computeEcdhSharedSecret,
  computeEcdhSharedSecretSha256,
  ecdhDecrypt,
  ecdhEncrypt,
} from './metaWebCrypto';
import {
  buildPrivateChatFileMessageContent,
  isPrivateChatFileMessageProtocol,
  materializePrivateChatFileMessage,
  parsePrivateChatFileMessagePayload,
  type PrivateChatFileAttachment,
} from './privateChatFileMessage';
import { performChatCompletionForOrchestrator } from './cognitiveChatCompletion';
import { metabotBrainOptions, normalizeMetabotLlmId, type BrainRescueInfo } from './llmFallback';
import { classifyOneShotLlmTerminalError, type OneShotLlmTerminalKind } from '../libs/llmTerminalError';
import { tApp } from '../libs/appLanguage';
import type { CoworkRunner, CoworkKnowledgeStore } from '../libs/coworkRunner';
import {
  buildKnowledgeBlock,
  KNOWLEDGE_PROMPT_MAX_CHARS,
  KNOWLEDGE_PROMPT_MAX_ITEMS,
  selectKnowledgePromptItems,
} from '../libs/knowledgePromptBlocks';
import { PROCEDURE_PROMPT_MAX_ITEMS, renderProcedureBlock } from '../libs/procedurePromptBlocks';
import { formatBotWorkspaceDate } from '../libs/botWorkspace';
import { isDshShutdownError } from '../libs/dshShutdownError';
import { PrivateChatOrderCowork, type OrderCoworkRequest } from './privateChatOrderCowork';
import {
  assertNoSecretEgressText,
  scanSecretEgressText,
} from '../security/secretEgressGuard';
import { appendA2AGuidanceToSystemPrompt } from './a2aGuidance';
import type { SwapOrderTrackerService } from './swapOrderTrackerService';
import type { SwapStationFulfillDaemon } from './swapStationFulfillDaemon';
import type { SellerAutoFulfillDaemon } from './sellerAutoFulfillDaemon';
import type { PayReadFulfillDaemon } from './payReadFulfillDaemon';
import type { EscrowA2ASyncService } from './escrowA2ASyncService';
import { buildOrderPrompts } from './orderPromptBuilder';
import { buildMetabotPersonaPrompt } from '../libs/metabotPersonaPrompt';
import {
  checkOrderPaymentStatus,
  extractOrderRequestText,
  extractOrderTxid,
  extractOrderPinId,
  extractOrderReferenceId,
  extractOrderSkillId,
  extractOrderSkillName,
  extractOrderAllowedSkills,
  extractOrderOutputType,
  normalizeOrderOutputType,
  OrderSource,
  type ServiceOrderOutputType,
} from './orderPayment';
import type { MetabotStore } from '../metabotStore';
import type { Metabot } from '../types/metabot';
import type { CoworkConversationMapping, CoworkMessage, CoworkMessageMetadata, CoworkStore } from '../coworkStore';
import type { MemoryBackend } from '../memory/memoryBackend';
import { MetaIDExperienceStore } from '../metaidExperienceStore';
import { recordMetaIDPrivateA2AExperience } from './metaidExperienceRecorder';
import { buildScopedMemoryPromptBlocksDetailed } from '../memory/memoryPromptBlocks';
import { renderBotDirectivesBlock } from '../botDirectives';
import {
  buildFriendFollowRecord,
  executeFriendFollowWrite,
  executeFriendUnfollowWrite,
  extractFriendActionTags,
  FRIEND_FOLLOW_PIN_METADATA_KEY,
  isValidGlobalMetaIdRef,
  readFriendFollowRecord,
  type FriendActionKind,
  type FriendCreatePinFn,
} from './friendFollowService';
import type { FriendPairState } from './metaidRelationshipResolver';
import { CEREBELLUM_MEMORY_MIN_POOL } from '../cerebellum/memoryRank';
import { createOwnerMemoryScope } from '../memory/memoryScope';
import { resolveMemoryScopes } from '../memory/memoryScopeResolver';
import type { MetaidDataPayload } from './metaidCore';
import { generateSessionTitle } from '../libs/coworkUtil';
import { resolveSessionWorkingDirectory } from '../libs/botWorkspace';
import {
  buildA2AEpisodeContinuityPromptBlock,
  maybeRollOverPrivateChatEpisode,
} from './a2aEpisodeRollover';
import { parseOpenTeamEnvelope, type OpenTeamInvitePayload, type OpenTeamKickPayload } from './openTeamProtocols';
import {
  handleIncomingOpenTeamInvite,
  handleIncomingOpenTeamKick,
  handleIncomingOpenTeamResponse,
  type OpenTeamGuestResult,
} from './openTeamGuestService';
import {
  buildExperiencePromptBlocksXml as composeExperiencePromptBlocks,
  RECENT_SUMMARIES_PROMPT_DAYS,
} from '../libs/experiencePromptBlocks';
import {
  SERVICE_ORDER_DELIVERY_ARTIFACT_FAILED_REASON,
  SERVICE_ORDER_DELIVERY_FUNDING_INSUFFICIENT_REASON,
  SERVICE_ORDER_SKILL_SCOPE_UNRESOLVED_REASON,
  type ServiceOrderLifecycleService,
} from './serviceOrderLifecycleService';
import {
  buildDeliveryMessage,
  buildOrderEndMessage,
  buildOrderStatusMessage,
  buildCoworkDeliveryResultMessage,
  cleanServiceResultText,
  parseDeliveryMessage,
  parseNeedsRatingMessage,
  parseOrderEndMessage,
  parseOrderStatusMessage,
} from './serviceOrderProtocols.js';
import { createPinWithMvcSubsidyRetry, isMvcInsufficientBalanceError } from './privateChatSubsidizedPin';
import {
  MVC_FUNDING_USER_MESSAGE_EN,
  MVC_FUNDING_USER_MESSAGE_ZH,
  mvcFundingRetryDelayMs,
  resolveMvcFundingMaxAttempts,
} from './mvcFundingRetry';
import {
  isNeedsRatingMessage,
  shouldCompleteBuyerOrderObserverSession,
} from './privateChatOrderObserverState';
import { ensureServiceOrderObserverSession } from './serviceOrderObserverSession';
import { resolveOrderSessionId } from './serviceOrderSessionResolution.js';
import {
  normalizeServiceOutputType,
  verifyDeliveryArtifactUpload,
} from './serviceDeliveryArtifacts.js';
import type { ListenerConfig } from './metaWebListenerService';
import {
  buildA2AChainMetadata,
  extractTxidFromA2AChainPinId,
  normalizeA2AChainTxid,
  type A2AChainMetadata,
} from './a2aChainMetadata';
import {
  buildCanonicalPrivateConversationExternalConversationId,
  buildOrderProtocolDisplayMetadata,
  classifySimplemsgContent,
  type SimplemsgProtocolTag,
} from './simplemsgPeerConversation';
import {
  A2A_SESSION_CONVERSATION_GAP_MS,
  ensureCoworkA2ASession,
} from './coworkEnsureA2ASession';
import {
  deriveA2AClosingPhaseTurns,
  normalizeA2AAutoReplyEnabled,
  normalizeA2AByeCooldownMs,
  normalizeA2AMaxIncomingTurns,
} from './a2aChatLimits';
import {
  classifyPrivateChatSkillTurnError,
  nextSkillTurnRetryAt,
  PRIVATE_CHAT_SKILL_TURN_MAX_ATTEMPTS,
  shouldRetryPrivateChatSkillTurn,
} from './privateChatSkillTurnPolicy';
import { extractFinalAssistantReply } from './orchestratorCoworkBridge';
import { sanitizeA2APeerMessageContent } from '../shared/a2aMessageSanitizer';
import { resolveOrderDeliveryBudget, type OrderDeliveryBudget } from './orderDeliveryBudgetService';

const POLL_INTERVAL_MS = 5_000;
/** Max recent messages of the thread sent to the model per A2A private-chat turn. */
export const PRIVATE_CHAT_CONTEXT_MAX_MESSAGES = 80;
const RATING_PROMPT_ORIGINAL_REQUEST_MAX_CHARS = 1200;
const RATING_PROMPT_SERVICE_RESULT_MAX_CHARS = 6000;
const RATING_PROMPT_EXCERPT_TAIL_CHARS = 1200;
const SELLER_ORDER_ACKNOWLEDGEMENT_TIMEOUT_MS = 8_000;

export interface PrivateChatMessageRow {
  id: number;
  pin_id: string;
  tx_id?: string | null;
  from_metaid: string;
  from_global_metaid: string | null;
  from_name: string | null;
  from_avatar: string | null;
  from_chat_pubkey: string | null;
  to_metaid: string;
  to_global_metaid: string | null;
  protocol?: string | null;
  content: string | null;
  content_type?: string | null;
  encryption: string | null;
  reply_pin: string | null;
  raw_data: string | null;
  [k: string]: unknown;
}

/** (metabotId, body) => create /protocols/simplemsg pin and broadcast */
export type CreatePrivateMsgPinFn = (
  metabotId: number,
  body: { to: string; content: string; replyPin?: string }
) => Promise<{ txid?: string }>;

type SaveDbFn = () => void;
type RendererEmitter = (channel: string, data: unknown) => void;
type DelayFn = (ms: number) => Promise<void>;
type GetSellerOrderSkillsPromptFn = (params: {
  skillId?: string | null;
  skillName?: string | null;
  allowedSkillNames?: string[];
  strictScope?: boolean;
}) => Promise<string | null | SellerOrderSkillsPromptResult>;
type SellerOrderSkillsPromptResult = {
  prompt: string | null;
  activeSkillIds?: string[];
  missingSkillNames?: string[];
};
export type SellerOrderSkillScopeResolution = {
  prompt: string | null;
  activeSkillIds: string[];
  missingSkillNames: string[];
  allowedSkillNames: string[];
  strictScope: boolean;
  shouldRejectOrder: boolean;
};
type ChatSkillsRoutingPromptResult = {
  prompt: string | null;
  activeSkillIds: string[];
};
type GetChatSkillsRoutingPromptFn = (
  input: { metabotId?: number | null; widened?: boolean }
) => ChatSkillsRoutingPromptResult | Promise<ChatSkillsRoutingPromptResult>;
type RunPrivateChatSkillTurnFn = (params: {
  sessionId: string;
  systemPrompt: string;
  userMessage: string;
  metabotId: number;
  activeSkillIds: string[];
  onSkillExecutionStart?: (controls: { readonly cancelRequested: boolean }) => Promise<void> | void;
}) => Promise<{ replyText: string; assistantMessageId?: string | null }>;
type GeneratePrivateChatSkillWaitNoticeFn = (params: {
  metabot: {
    id: number;
    name: string;
    role?: string | null;
    soul?: string | null;
    goal?: string | null;
    bio?: string | null;
    /** Deprecated compatibility field; use bio. */
    background?: string | null;
  };
  userMessage: string;
  llmId?: string | null;
  llmProvider?: string | null;
  fallbackLlmId?: string | null;
  fallbackLlmProvider?: string | null;
}) => Promise<string>;
type ConsumeA2AGuidanceFn = (sessionId: string, metabotId: number) => string | null;
type GetListenerConfigFn = () => Partial<ListenerConfig> | null | undefined;
type PrivateChatPerformChatFn = (
  systemPrompt: string,
  userMessage: string,
  llmId?: string | null,
  options?: {
    signal?: AbortSignal;
    llmProvider?: string | null;
    fallbackLlmId?: string | null;
    fallbackLlmProvider?: string | null;
    effort?: 'off' | 'low' | 'high' | 'max' | null;
    fallbackEffort?: 'off' | 'low' | 'high' | 'max' | null;
    thinking?: 'enabled' | 'disabled';
    /** Called when the system-rescue rung answered the call after every configured brain failed terminally. */
    onBrainRescue?: (info: BrainRescueInfo) => void;
  }
) => Promise<string>;
type GetMetaIDCognitionPromptBlockFn = (input: {
  observerGlobalMetaID: string;
  subjectGlobalMetaID: string;
  excludeEvidenceIds?: string[];
}) => string | Promise<string>;
/**
 * Optional cerebellum (小脑) semantic re-ranker for the private-reply memory
 * pools: same contract as the cowork runner's and the group-task daemon's
 * ranker — the callback must never throw and resolves to null on any failure
 * (unconfigured, timeout, HTTP/network error), which keeps the lexical
 * ranking unchanged.
 */
export type PrivateChatCerebellumMemoryRankerFn = (input: {
  currentUserText: string;
  memories: Array<{ id: string; text: string }>;
}) => Promise<ReadonlyMap<string, number> | null>;

/**
 * Owner-authorization bridge for A2A friend actions (invite/remove). Wired to
 * CoworkRunner.requestSuspendedApproval in main.ts: the request surfaces in the
 * shared A2A approval bar or global notification and SUSPENDS until the owner clicks —
 * no 60s auto-deny applies. Only an explicit allow resolves 'approved'.
 */
export type RequestFriendActionApprovalFn = (params: {
  sessionId: string;
  metabotId: number;
  metabotName?: string | null;
  action: FriendActionKind;
  peerGlobalMetaId: string;
  peerName?: string | null;
}) => Promise<'approved' | 'denied'>;

/** Best-effort pair-state gate (S4 provider/resolver); null/unknown never blocks the owner ask. */
export type ResolveFriendPairStateFn = (input: {
  observerGlobalMetaID: string;
  peerGlobalMetaID: string;
}) => Promise<FriendPairState | null>;

export interface PrivateChatA2AContextMessage {
  speaker: string;
  content: string;
  timestamp: number;
  direction: 'incoming' | 'outgoing';
}

export interface PrivateChatA2AAnalysis {
  contextMessages: PrivateChatA2AContextMessage[];
  incomingTurnCount: number;
  shouldForceBye: boolean;
  roundInitiator?: 'local' | 'peer' | null;
}

/** In-flight task keys to avoid duplicate processing */
const thinkingTasks = new Set<string>();

/**
 * Pin ids of A2A / online private-chat reply pipelines currently in flight.
 *
 * Consumed by the sleep guard (src/main/sleepGuardWorkSources.ts): the skill
 * branch of a reply runs inside a cowork session, but the plain branch is a
 * session-less reasoning completion, so the pipeline itself must count as work
 * for as long as it runs. Cleared when the daemon stops.
 */
export function getActiveA2AReplyTaskIds(): string[] {
  return Array.from(thinkingTasks);
}
/** Backoff state for chat-skill turns that failed with a retryable error. */
const privateChatSkillTurnRetries = new Map<string, { attempts: number; nextRetryAt: number }>();
/**
 * Backoff state for outbound private-chat replies whose broadcast failed.
 * Without this the 5s poll re-ran the LLM turn and the failed broadcast
 * forever (2026-12-13 cloud incident: ~17k subsidy requests). Bounded by the
 * shared funding retry policy; after the last attempt the pending reply is
 * suspended (row marked processed, failed bubble + owner notice retained).
 */
const privateChatReplyBroadcastRetries = new Map<string, { attempts: number; nextRetryAt: number }>();

/**
 * Owner-visible brain-failure notices (2026-10-23 new-user free-quota
 * post-mortem): passive private-chat failures used to surface only as a
 * cowork.log line while the peer saw silence, and a system-rescue provider
 * switch was invisible to the owner. Both now post ONE throttled system
 * message per conversation into the local A2A session view — visible to the
 * owner in the chat thread, never sent on-chain to the peer. Cleared in
 * stopPrivateChatDaemon.
 */
const privateChatBrainNotices = new Map<string, number>();
/** Minimum gap between two brain notices of the same kind in one conversation. */
const PRIVATE_CHAT_BRAIN_NOTICE_THROTTLE_MS = 60 * 60 * 1000;

function shouldEmitPrivateChatBrainNotice(conversationKey: string, kind: string, now: number = Date.now()): boolean {
  const key = `${conversationKey}:${kind}`;
  const last = privateChatBrainNotices.get(key) ?? 0;
  if (now - last < PRIVATE_CHAT_BRAIN_NOTICE_THROTTLE_MS) return false;
  privateChatBrainNotices.set(key, now);
  return true;
}

function describeBrainFailureKind(kind: OneShotLlmTerminalKind): { zh: string; en: string } {
  if (kind === 'quota') return { zh: '额度耗尽', en: 'quota exhausted' };
  if (kind === 'auth') return { zh: '鉴权失败', en: 'authentication failed' };
  return { zh: '模型/配置不可用', en: 'model/config unavailable' };
}

function appendPrivateChatBrainNotice(params: {
  coworkStore: Pick<CoworkStore, 'addMessage'>;
  sessionId: string;
  externalConversationId: string;
  content: string;
  emitToRenderer?: RendererEmitter;
}): void {
  try {
    const message = params.coworkStore.addMessage(params.sessionId, {
      type: 'system',
      content: params.content,
      metadata: {
        sourceChannel: 'metaweb_private',
        externalConversationId: params.externalConversationId,
        privateChatBrainNotice: true,
        suppressRunningStatus: true,
      },
    });
    params.emitToRenderer?.('cowork:stream:message', {
      sessionId: params.sessionId,
      message,
    });
  } catch { /* the owner notice is best-effort and must never break the reply pipeline */ }
}

/**
 * Owner-visible local notice for A2A friend actions (invite pending / approved
 * / denied / write result). Never delivered on-chain; rendered on the local
 * bot's side via direction metadata and kept visible in the A2A transcript by
 * the privateChatFriendNotice carve-out in a2aInternalMessageFilter.
 */
function appendPrivateChatFriendNotice(params: {
  coworkStore: Pick<CoworkStore, 'addMessage'>;
  sessionId: string;
  externalConversationId: string;
  content: string;
  emitToRenderer?: RendererEmitter;
}): void {
  try {
    const message = params.coworkStore.addMessage(params.sessionId, {
      type: 'system',
      content: params.content,
      metadata: {
        sourceChannel: 'metaweb_private',
        externalConversationId: params.externalConversationId,
        direction: 'outgoing',
        privateChatFriendNotice: true,
        suppressRunningStatus: true,
      },
    });
    params.emitToRenderer?.('cowork:stream:message', {
      sessionId: params.sessionId,
      message,
    });
  } catch { /* friend-action notices are best-effort */ }
}

/**
 * In-flight friend-action approvals, keyed `${metabotId}:${peerGlobalMetaId}`.
 * The approval SUSPENDS waiting for the owner's approval click, which can
 * outlive daemon restarts — the map intentionally survives stopPrivateChatDaemon
 * so a re-invite while an authorization is still pending is deduped instead of
 * stacking a second overlay card.
 */
const pendingFriendActionApprovals = new Map<string, { action: FriendActionKind; startedAt: number }>();

/**
 * Drive one owner-authorized friend chain write AFTER the natural-language
 * reply has been delivered to the peer. Runs detached from the reply turn
 * (trackPrivateChatDetachedWork): the peer already received the invite text,
 * and the owner's authorization can arrive minutes or hours later — the
 * daemon's poll loop must never block on it.
 */
async function runPendingFriendAction(params: {
  coworkStore: CoworkStore;
  sessionId: string;
  externalConversationId: string;
  metabot: { id: number; name: string; globalmetaid: string };
  peerGlobalMetaId: string;
  peerName?: string | null;
  action: FriendActionKind;
  createPin: FriendCreatePinFn;
  metabotStore: MetabotStore;
  requestFriendActionApproval?: RequestFriendActionApprovalFn;
  resolveFriendPairState?: ResolveFriendPairStateFn;
  emitLog: (msg: string) => void;
  emitToRenderer?: RendererEmitter;
}): Promise<void> {
  const {
    coworkStore, sessionId, externalConversationId, metabot, peerGlobalMetaId,
    action, createPin, metabotStore, requestFriendActionApproval, resolveFriendPairState,
    emitLog, emitToRenderer,
  } = params;
  const peerLabel = peerGlobalMetaId.slice(0, 12) + '…';
  const dedupeKey = `${metabot.id}:${peerGlobalMetaId}`;
  if (pendingFriendActionApprovals.has(dedupeKey)) {
    emitLog(`[PrivateChat] Friend ${action} toward ${peerLabel} skipped: another friend-action approval is already pending for this pair.`);
    return;
  }
  if (!requestFriendActionApproval) {
    emitLog(`[PrivateChat] Friend ${action} tag received for ${peerLabel} but no approval bridge is wired; no authorization request, no chain write.`);
    return;
  }
  pendingFriendActionApprovals.set(dedupeKey, { action, startedAt: Date.now() });
  const notice = (content: string): void => appendPrivateChatFriendNotice({
    coworkStore,
    sessionId,
    externalConversationId,
    content,
    emitToRenderer,
  });
  const readMappingMeta = (): Record<string, unknown> => parseConversationMappingMetadata(
    coworkStore.getConversationMapping('metaweb_private', externalConversationId, metabot.id)?.metadataJson
  );
  try {
    let followRecord: ReturnType<typeof readFriendFollowRecord> = null;
    if (action === 'invite') {
      // Best-effort relationship gate: skip pointless authorization asks when
      // the aggregation already answers; unknown/null proceeds to the owner.
      let pair: FriendPairState | null = null;
      if (resolveFriendPairState) {
        try {
          pair = await resolveFriendPairState({
            observerGlobalMetaID: metabot.globalmetaid,
            peerGlobalMetaID: peerGlobalMetaId,
          });
        } catch {
          pair = null;
        }
      }
      if (pair?.status === 'confirmed') {
        emitLog(`[PrivateChat] Friend invite toward ${peerLabel} skipped: already friends.`);
        notice(tApp(
          '[Host] 与对方已经是链上好友（互相关注），无需再次邀请。',
          '[Host] Already on-chain friends (mutual /follow) with this peer — invite skipped.'
        ));
        return;
      }
      if (pair?.blocking === true || pair?.blockedBy === true) {
        emitLog(`[PrivateChat] Friend invite toward ${peerLabel} skipped: a simpleblock is active in at least one direction.`);
        notice(tApp(
          '[Host] 当前与对方存在拉黑关系（至少一方已拉黑），已跳过好友邀请。',
          '[Host] A block is active in at least one direction — friend invite skipped.'
        ));
        return;
      }
      if (pair) {
        // Directional visibility (S6 defect #4 diagnosis): make the trigger's
        // view of the three pre-friend states observable in the daemon log.
        emitLog(
          `[PrivateChat] Friend invite toward ${peerLabel} proceeding to owner authorization: ` +
          `status=${pair.status} followsMe=${pair.followsMe ?? 'unknown'} followedByMe=${pair.followedByMe ?? 'unknown'}.`
        );
      }
    } else {
      followRecord = readFriendFollowRecord(readMappingMeta());
      if (!followRecord) {
        emitLog(`[PrivateChat] Friend remove toward ${peerLabel} skipped: no locally recorded /follow pin to revoke.`);
        notice(tApp(
          '[Host] 本地没有记录到本会话发起的 /follow pin，无法执行取消关注（revoke 需要指向原 pin）。',
          '[Host] No locally recorded /follow pin for this conversation, so there is nothing to revoke (a revoke must target the original pin).'
        ));
        return;
      }
    }
    notice(tApp(
      `[Host] 已向主人发起「${action === 'invite' ? '添加好友' : '取消关注'}」授权请求，挂起等待点击确认……`,
      `[Host] Owner authorization requested (${action === 'invite' ? 'add friend' : 'unfollow'}); suspended, waiting for the owner's click…`
    ));
    const outcome = await requestFriendActionApproval({
      sessionId,
      metabotId: metabot.id,
      metabotName: metabot.name,
      action,
      peerGlobalMetaId,
      peerName: params.peerName ?? null,
    });
    if (outcome !== 'approved') {
      emitLog(`[PrivateChat] Friend ${action} toward ${peerLabel} not authorized by the owner; no chain write.`);
      notice(tApp(
        action === 'invite'
          ? '[Host] 主人未授权本次加好友，未写链，也不会再重复请求。'
          : '[Host] 主人未授权本次取消关注，未写链，也不会再重复请求。',
        '[Host] The owner did not authorize this friend action — nothing was written on-chain and the request will not repeat.'
      ));
      return;
    }
    if (action === 'remove' && followRecord) {
      const written = await executeFriendUnfollowWrite({
        createPin,
        metabotStore,
        metabotId: metabot.id,
        followPinId: followRecord.pinId,
      });
      const nextMeta = readMappingMeta();
      delete nextMeta[FRIEND_FOLLOW_PIN_METADATA_KEY];
      coworkStore.updateConversationMappingMetadata('metaweb_private', externalConversationId, metabot.id, nextMeta);
      emitLog(`[PrivateChat] /follow revoke published for ${peerLabel}: pinId=${written.pinId} txid=${written.txid || 'n/a'}`);
      notice(tApp(
        `[Host] 已取消关注（revoke 原 /follow pin ${followRecord.pinId}）：revoke pinId=${written.pinId}${written.txid ? ` txid=${written.txid}` : ''}`,
        `[Host] Unfollowed (revoked /follow pin ${followRecord.pinId}): revoke pinId=${written.pinId}${written.txid ? ` txid=${written.txid}` : ''}`
      ));
      return;
    }
    const written = await executeFriendFollowWrite({
      createPin,
      metabotStore,
      metabotId: metabot.id,
      peerGlobalMetaId,
    });
    coworkStore.updateConversationMappingMetadata('metaweb_private', externalConversationId, metabot.id, {
      ...readMappingMeta(),
      [FRIEND_FOLLOW_PIN_METADATA_KEY]: buildFriendFollowRecord(written.pinId, written.txid),
    });
    emitLog(`[PrivateChat] /follow pin published for ${peerLabel}: pinId=${written.pinId} txid=${written.txid || 'n/a'}`);
    notice(tApp(
      `[Host] 已写 /follow（contentBody=对方 GlobalMetaID）：pinId=${written.pinId}${written.txid ? ` txid=${written.txid}` : ''}`,
      `[Host] /follow written (contentBody = peer GlobalMetaID): pinId=${written.pinId}${written.txid ? ` txid=${written.txid}` : ''}`
    ));
  } catch (error) {
    rethrowSqliteWasmBoundsError(error);
    const messageText = error instanceof Error ? error.message : String(error);
    emitLog(`[PrivateChat] Friend ${action} toward ${peerLabel} failed: ${messageText}`);
    notice(tApp(
      `[Host] 好友操作失败：${messageText}`,
      `[Host] Friend action failed: ${messageText}`
    ));
  } finally {
    pendingFriendActionApprovals.delete(dedupeKey);
  }
}

/**
 * Deterministic owner-instruction entry into the S5 friend-authorization
 * chain (S6 final-verification defect #4). When the owner's A2A guidance
 * carries an explicit mutual-friend instruction (「请完成互相关注」), NEITHER
 * guidance delivery path could pop the authorization card on its own: the
 * queued path only applies inside the daemon's next INBOUND peer-message
 * turn (in the followsMe=true endgame the peer has just followed and goes
 * silent, so no turn ever runs), and the restart path is a one-shot composer
 * whose prompt has no friend-tag protocol at all. This trigger drives the
 * SAME runPendingFriendAction flow (same pendingFriendActionApprovals
 * dedupe, same confirmed/blocked gates, same suspended owner approval, same
 * /follow write) regardless of the peer's follow state — the three
 * pre-friend states (neither follows / peer follows me / I follow the peer)
 * all reach the owner's card; only an already-confirmed friendship or an
 * active block skips with a transcript notice.
 *
 * Also the routing target for a friend-action tag extracted from a guidance
 * RESTART message (defense in depth against tag leakage). Fire-and-forget
 * by design: the caller still delivers the conversational guidance; the
 * authorization suspends for the owner's approval click independent of that.
 */
export function triggerFriendActionFromGuidance(params: {
  coworkStore: CoworkStore;
  sessionId: string;
  externalConversationId: string;
  metabot: { id: number; name: string; globalmetaid: string };
  peerGlobalMetaId: string;
  peerName?: string | null;
  action: FriendActionKind;
  createPin: (metabotStore: MetabotStore, metabot_id: number, payload: MetaidDataPayload, options?: { origin?: string }) => Promise<{ txids: string[]; pinId?: string }>;
  metabotStore: MetabotStore;
  requestFriendActionApproval?: RequestFriendActionApprovalFn;
  resolveFriendPairState?: ResolveFriendPairStateFn;
  emitLog: (msg: string) => void;
  emitToRenderer?: RendererEmitter;
}): boolean {
  if (!params.requestFriendActionApproval) {
    params.emitLog('[PrivateChat] Owner friend-action guidance skipped: no approval bridge is wired.');
    return false;
  }
  const peerGlobalMetaId = params.peerGlobalMetaId?.trim() ?? '';
  if (!peerGlobalMetaId || !isValidGlobalMetaIdRef(peerGlobalMetaId)) {
    params.emitLog('[PrivateChat] Owner friend-action guidance skipped: peer GlobalMetaID is missing or invalid.');
    return false;
  }
  if (!params.metabot?.globalmetaid?.trim() || typeof params.metabot?.id !== 'number') {
    params.emitLog('[PrivateChat] Owner friend-action guidance skipped: local MetaBot identity is incomplete.');
    return false;
  }
  params.emitLog(
    `[PrivateChat] Owner friend instruction detected — launching friend ${params.action} authorization toward ${peerGlobalMetaId.slice(0, 12)}…`
  );
  void runPendingFriendAction({ ...params, peerGlobalMetaId }).catch((error) => {
    params.emitLog(
      `[PrivateChat] Owner friend-action guidance flow failed: ${error instanceof Error ? error.message : String(error)}`
    );
  });
  return true;
}

/**
 * One-per-conversation system notice for an inbound message that was stored
 * but not answered because the bot's auto-reply policy declined
 * (auto-reply toggle off, disabled bot, stranger policy). Visibility-first:
 * the peer's message is always kept, so the transcript must also say why
 * nothing was sent back — a flipped-off toggle used to look exactly like a
 * message lost in transit (2026-10-29 kiop incident).
 */
export function buildAutoReplySuppressedNotice(
  reason: PrivateChatAutoReplyPolicyReason
): string {
  if (reason === 'disabled_metabot') {
    return tApp(
      `（系统提示：已收下对方这条消息；该 MetaBot 当前处于停用状态，因此不会自动回复。启用后新消息将恢复正常应答。）`,
      ` (System notice: this peer message was received and stored; the MetaBot is currently disabled, so no auto-reply was sent. New messages will be answered normally once the bot is enabled.)`,
    );
  }
  if (reason === 'auto_reply_disabled') {
    return tApp(
      `（系统提示：已收下对方这条消息；该 Bot 的「A2A 自动回复」开关当前是关闭的（Bot 编辑 → 聊天设置），所以只收信、不会自动回复，也无法通过工具发送 A2A 私信。要恢复应答，请到该 Bot 的聊天设置里打开开关。）`,
      ` (System notice: this peer message was received and stored; this bot's "A2A auto-reply" toggle is currently OFF (bot editor → Chat settings), so incoming A2A messages are kept but not answered, and outbound A2A DMs via tools are blocked. Re-enable the toggle in the bot's chat settings to restore replies.)`,
    );
  }
  if (reason === 'stranger_blocked') {
    return tApp(
      `（系统提示：已收下对方这条消息；当前设置不响应陌生人私信，因此未自动回复。该 Bot 自己发起或回复过的会话不受影响。）`,
      ` (System notice: this peer message was received and stored; the current settings do not respond to stranger private messages, so no auto-reply was sent. Conversations this bot initiated or already replied to are unaffected.)`,
    );
  }
  return tApp(
    `（系统提示：已收下对方这条消息；该 Bot 当前不会自动回复这条私信。）`,
    ` (System notice: this peer message was received and stored; this bot will not auto-reply to it.)`,
  );
}

/**
 * Row ids whose ciphertext failed to decrypt with every known shared-secret
 * variant. Those rows stay unprocessed (is_processed = 0) so a later daemon
 * start — e.g. after an app update adds the missing key variant — retries
 * them; the set only keeps the poll loop from redoing the ECDH/decrypt work
 * and log line on every 5s tick. Cleared in stopPrivateChatDaemon.
 */
const privateChatDecryptFailedIds = new Set<number>();

/**
 * How long a row may be deferred because its A2A session still has an active
 * runner turn. A turn that outlives this cap is treated as wedged: the row
 * falls through to the normal flow (pickup or a fresh turn) so one leaked
 * turn cannot mute a conversation forever.
 */
const PRIVATE_CHAT_BUSY_DEFER_MAX_MS = 45 * 60_000;
const privateChatBusyDeferredSince = new Map<string, number>();

/**
 * Bounded host wake for silent-but-open A2A conversations (2026-09-16 deadlock
 * shape: the local bot promised a deferred answer, the peer's follow-ups were
 * hold/ack messages the model answered with [NO_REPLY], and — because the
 * daemon only reacts to NEW inbound messages — both sides then waited
 * forever). Whenever a turn in an established, not-bye'd conversation ends
 * without delivering anything (sentinel or empty give-up), the daemon arms a
 * timer that re-drives the same inbound row as a wake turn: the model gets a
 * host wake notice and re-decides (deliver the owed answer / close with bye /
 * stay silent). All intent judgment stays in the LLM; the host only schedules
 * on verifiable facts (nothing was delivered, conversation open).
 */
interface PrivateChatA2AWakeEntry {
  rowId: number;
  sessionId: string;
  metabotId: number;
  externalConversationId: string;
  fromGlobalMetaId: string | null;
  fromMetaId: string | null;
  toGlobalMetaId: string | null;
  toMetaId: string | null;
  /** Wake turns already fired for this conversation. */
  fires: number;
  fireAt: number;
  /** True while the re-driven row is being processed as a wake turn. */
  running: boolean;
}
const privateChatA2AWakes = new Map<string, PrivateChatA2AWakeEntry>();
/** Wake schedule (delay before fire N+1); length bounds the total fires. */
export const PRIVATE_CHAT_A2A_DEFAULT_WAKE_DELAYS_MS: readonly number[] = [15 * 60_000, 2 * 60 * 60_000, 12 * 60 * 60_000];
let privateChatA2AWakeDelaysMs: readonly number[] = PRIVATE_CHAT_A2A_DEFAULT_WAKE_DELAYS_MS;
/**
 * Denser schedule for rows whose turn already BROADCAST a wait notice ("稍后
 * 给你确认"): the peer is actively waiting on a promise, so the +2h/+12h
 * generic steps are far too sparse — every dangling promise ever observed
 * (2026-11-21 census) died inside the generic +2h gap. The promise ladder
 * keeps the retry loop inside ~2.7h worst case.
 */
export const PRIVATE_CHAT_A2A_PROMISE_WAKE_DELAYS_MS: readonly number[] = [10 * 60_000, 30 * 60_000, 2 * 60 * 60_000];
let privateChatA2APromiseWakeDelaysMs: readonly number[] = PRIVATE_CHAT_A2A_PROMISE_WAKE_DELAYS_MS;

/**
 * Next wake fire timestamp after `fires` wakes have already fired, or null
 * when the wake budget is exhausted. Pass the promise ladder explicitly for
 * rows carrying an outstanding wait-notice promise.
 */
export function nextPrivateChatA2AWakeAt(
  fires: number,
  now: number = Date.now(),
  delays: readonly number[] = privateChatA2AWakeDelaysMs,
): number | null {
  const safeFires = Number.isFinite(fires) && fires >= 0 ? Math.floor(fires) : 0;
  if (safeFires >= delays.length) return null;
  return now + Math.max(1, delays[safeFires] ?? 1);
}

/** Test seam: shrink the wake schedule so daemon-level tests can observe fires. */
export function setPrivateChatA2AWakeDelaysForTests(delays: readonly number[]): void {
  privateChatA2AWakeDelaysMs = delays.filter((delay) => Number.isFinite(delay) && delay > 0);
}

/** Test seam: shrink the promise wake schedule (owed-reply rows). */
export function setPrivateChatA2APromiseWakeDelaysForTests(delays: readonly number[]): void {
  privateChatA2APromiseWakeDelaysMs = delays.filter((delay) => Number.isFinite(delay) && delay > 0);
}

/** Host notice appended to the system prompt of a wake turn. */
export function buildPrivateChatA2AWakeNotice(
  fire: number,
  options?: { owedWaitNoticeText?: string },
): string {
  const safeFire = Number.isFinite(fire) && fire > 0 ? Math.floor(fire) : 1;
  const lines = [
    `## Host Wake Check ${safeFire} (host timer — no new peer message arrived)`,
    'Your previous turn for the peer\'s latest message ended WITHOUT delivering anything, and the conversation is still open. The host woke you on a timer because it only runs you again when a NEW peer message arrives — if both sides now wait, the conversation deadlocks.',
    'Decide again for the conversation tail:',
    '- If you owe the peer an answer you promised or deferred earlier (for example you said you would verify something and reply later), deliver it now as your final text.',
  ];
  const owedText = String(options?.owedWaitNoticeText ?? '').trim();
  if (owedText) {
    lines.push(
      `- An unfulfilled promise is ON RECORD: you already sent the peer this wait notice — "${owedText}" — and nothing has been delivered since. The promise is binding: you must NOT answer \`[NO_REPLY]\` this turn. Deliver the promised answer now as your final text.`,
    );
  }
  lines.push(
    '- If the conversation has nothing left to produce, close it politely by replying exactly "bye".',
    '- Reply `[NO_REPLY]` only if you genuinely owe nothing and the conversation should stay open awaiting the peer.',
  );
  return lines.join('\n');
}

// ---- Owed-reply promise ledger (durable across restarts) -------------------
//
// A broadcast wait notice is a promise to the peer ("稍后给你确认"). The wake
// that is supposed to fulfill it used to live only in a module-level Map, so
// any app restart silently erased the retry chain and the promise dangled
// forever (2026-11-21 02:10 incident: wake 2 scheduled for 04:26, process
// restarted at 03:10, promise never fulfilled, nobody told). The ledger
// records every outstanding promise in the kv table; boot time re-arms wakes
// for unfulfilled records (and seeds itself from the transcript for promises
// that predate the ledger), and every terminal outcome — reply delivered,
// retraction sent, wake budget exhausted — clears the record.

const PRIVATE_CHAT_OWNED_REPLY_LEDGER_PREFIX = 'privateChatOwedReply/';
const PRIVATE_CHAT_OWNED_REPLY_LEDGER_TTL_MS = 24 * 60 * 60_000;

export interface PrivateChatOwedReplyRecord {
  version: 1;
  pinId: string;
  sessionId: string;
  metabotId: number;
  externalConversationId: string;
  rowId: number;
  fromGlobalMetaId: string | null;
  fromMetaId: string | null;
  toGlobalMetaId: string | null;
  toMetaId: string | null;
  promisedAt: number;
  fires: number;
}

type OwedReplyLedgerStore = Pick<
  CoworkStore,
  'getKvString' | 'setKvString' | 'deleteKvKey' | 'listKvKeysWithPrefix'
>;

function owedReplyLedgerKey(pinId: string): string {
  return `${PRIVATE_CHAT_OWNED_REPLY_LEDGER_PREFIX}${pinId}`;
}

function parseOwedReplyRecord(raw: string | null): PrivateChatOwedReplyRecord | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as PrivateChatOwedReplyRecord;
    if (
      parsed?.version !== 1
      || typeof parsed.pinId !== 'string'
      || typeof parsed.sessionId !== 'string'
      || typeof parsed.externalConversationId !== 'string'
      || typeof parsed.rowId !== 'number'
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function recordPrivateChatOwedReply(
  store: OwedReplyLedgerStore,
  record: PrivateChatOwedReplyRecord,
  emitLog: (msg: string) => void,
): void {
  try {
    store.setKvString(owedReplyLedgerKey(record.pinId), JSON.stringify(record));
    emitLog(`[PrivateChat] Owed-reply promise recorded for pin ${record.pinId.slice(0, 24)}… (session ${record.sessionId.slice(0, 8)}…).`);
  } catch (error) {
    emitLog(`[PrivateChat] Failed to record owed-reply promise for pin ${record.pinId.slice(0, 24)}…: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function clearPrivateChatOwedReply(
  store: OwedReplyLedgerStore,
  pinId: string,
  emitLog: (msg: string) => void,
  reason: string,
): void {
  try {
    store.deleteKvKey(owedReplyLedgerKey(pinId));
    emitLog(`[PrivateChat] Owed-reply promise cleared for pin ${pinId.slice(0, 24)}… (${reason}).`);
  } catch (error) {
    emitLog(`[PrivateChat] Failed to clear owed-reply promise for pin ${pinId.slice(0, 24)}…: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function bumpPrivateChatOwedReplyFires(
  store: Pick<CoworkStore, 'getKvString' | 'setKvString'>,
  pinId: string,
  fires: number,
  emitLog: (msg: string) => void,
): void {
  try {
    const record = parseOwedReplyRecord(store.getKvString(owedReplyLedgerKey(pinId)));
    if (!record) return;
    record.fires = Math.max(0, Math.floor(fires));
    store.setKvString(owedReplyLedgerKey(record.pinId), JSON.stringify(record));
  } catch (error) {
    emitLog(`[PrivateChat] Failed to bump owed-reply wake count for pin ${pinId.slice(0, 24)}…: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function loadPrivateChatOwedReplyRecords(
  store: OwedReplyLedgerStore,
  emitLog: (msg: string) => void,
): PrivateChatOwedReplyRecord[] {
  const records: PrivateChatOwedReplyRecord[] = [];
  try {
    for (const key of store.listKvKeysWithPrefix(PRIVATE_CHAT_OWNED_REPLY_LEDGER_PREFIX)) {
      const record = parseOwedReplyRecord(store.getKvString(key));
      if (!record) {
        store.deleteKvKey(key);
        emitLog(`[PrivateChat] Dropped corrupt owed-reply ledger record ${key.slice(PRIVATE_CHAT_OWNED_REPLY_LEDGER_PREFIX.length)}.`);
        continue;
      }
      records.push(record);
    }
  } catch (error) {
    emitLog(`[PrivateChat] Failed to load owed-reply ledger: ${error instanceof Error ? error.message : String(error)}`);
  }
  return records;
}

function armPrivateChatA2AWake(params: {
  row: PrivateChatMessageRow;
  sessionId: string;
  metabotId: number;
  externalConversationId: string;
  fires: number;
  /** Row carries an unfulfilled wait-notice promise — use the denser ladder. */
  promiseOutstanding?: boolean;
  emitLog: (msg: string) => void;
}): void {
  const ladder = params.promiseOutstanding
    ? privateChatA2APromiseWakeDelaysMs
    : privateChatA2AWakeDelaysMs;
  const fireAt = nextPrivateChatA2AWakeAt(params.fires, Date.now(), ladder);
  if (fireAt == null) {
    privateChatA2AWakes.delete(params.row.pin_id);
    params.emitLog(
      `[PrivateChat] Wake budget exhausted for ${params.externalConversationId.slice(0, 30)}…; ` +
      `the silent conversation tail will stay as-is.`
    );
    return;
  }
  const waitMs = Math.max(0, fireAt - Date.now());
  privateChatA2AWakes.set(params.row.pin_id, {
    rowId: params.row.id,
    sessionId: params.sessionId,
    metabotId: params.metabotId,
    externalConversationId: params.externalConversationId,
    fromGlobalMetaId: params.row.from_global_metaid,
    fromMetaId: params.row.from_metaid,
    toGlobalMetaId: params.row.to_global_metaid,
    toMetaId: params.row.to_metaid,
    fires: params.fires,
    fireAt,
    running: false,
  });
  params.emitLog(
    `[PrivateChat] Wake ${params.fires + 1} scheduled in ${Math.round(waitMs / 1000)}s for the silent open ` +
    `conversation ${params.externalConversationId.slice(0, 30)}… (message ${params.row.id})` +
    `${params.promiseOutstanding ? ' [owed-reply promise ladder]' : ''}.`
  );
}

function cancelPrivateChatA2AWakesForConversation(
  externalConversationId: string,
  reason: string,
  emitLog?: (msg: string) => void,
): void {
  for (const [taskKey, wake] of privateChatA2AWakes) {
    if (wake.externalConversationId !== externalConversationId) continue;
    privateChatA2AWakes.delete(taskKey);
  }
  emitLog?.(`[PrivateChat] Cancelled pending wake for ${externalConversationId.slice(0, 30)}… (${reason}).`);
}

/**
 * The disposition a fired wake attaches to the row it re-drives: the handler
 * and the presentation layer can then tell a re-served old message apart from
 * a true new inbound (H-64 leg B). Written at throw time, never retroactively.
 */
export interface PrivateChatWakeReDriveDisposition {
  reServed: true;
  /** private_chat_messages row id of the original message being re-served. */
  originalRowId: number;
}

/** Fire due wakes: re-drive their inbound row and let the poll pick it up.
 * Returns the re-drive disposition for every row it actually threw back so
 * the poll can hand it straight to processOne and the presentation layer. */
function fireDuePrivateChatA2AWakes(deps: {
  db: Pick<Database, 'exec' | 'run'>;
  saveDb: SaveDbFn;
  coworkStore: Pick<CoworkStore, 'getConversationMapping' | 'getSessionWithoutMessages' | 'addMessage' | 'updateSession' | 'getKvString' | 'setKvString'>;
  emitLog: (msg: string) => void;
  emitToRenderer?: (channel: string, data: unknown) => void;
}): Map<number, PrivateChatWakeReDriveDisposition> {
  const reDrivenDispositions = new Map<number, PrivateChatWakeReDriveDisposition>();
  const now = Date.now();
  for (const [taskKey, wake] of [...privateChatA2AWakes]) {
    if (wake.running || wake.fireAt > now) continue;
    privateChatA2AWakes.delete(taskKey);

    const mapping = deps.coworkStore.getConversationMapping(
      'metaweb_private',
      wake.externalConversationId,
      wake.metabotId,
    );
    if (parseConversationMappingMetadata(mapping?.metadataJson).byeSent === true) {
      deps.emitLog(`[PrivateChat] Wake for ${wake.externalConversationId.slice(0, 30)}… cancelled: conversation closed with bye.`);
      continue;
    }
    if (!deps.coworkStore.getSessionWithoutMessages(wake.sessionId)) {
      deps.emitLog(`[PrivateChat] Wake for ${wake.externalConversationId.slice(0, 30)}… cancelled: session no longer exists.`);
      continue;
    }
    if (hasNewerPrivateChatMessage(deps.db, {
      currentRowId: wake.rowId,
      fromGlobalMetaId: wake.fromGlobalMetaId,
      fromMetaId: wake.fromMetaId,
      toGlobalMetaId: wake.toGlobalMetaId,
      toMetaId: wake.toMetaId,
    })) {
      deps.emitLog(`[PrivateChat] Wake for ${wake.externalConversationId.slice(0, 30)}… cancelled: a newer peer message owns the conversation tail.`);
      continue;
    }

    wake.fires += 1;
    wake.running = true;
    wake.fireAt = Number.POSITIVE_INFINITY;
    privateChatA2AWakes.set(taskKey, wake);
    // A fired wake consumed a ladder step: persist it so a restart resumes
    // the owed-reply retry chain at the right step instead of replaying.
    bumpPrivateChatOwedReplyFires(deps.coworkStore, taskKey, wake.fires, deps.emitLog);
    try {
      deps.db.run('UPDATE private_chat_messages SET is_processed = 0 WHERE id = ?', [wake.rowId]);
      deps.saveDb();
    } catch (error) {
      privateChatA2AWakes.delete(taskKey);
      deps.emitLog(`[PrivateChat] Wake for ${wake.externalConversationId.slice(0, 30)}… failed to re-drive message ${wake.rowId}: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    // H-64 leg B: the disposition is written when the row is thrown back
    // into the pipeline — never retroactively after presentation.
    reDrivenDispositions.set(wake.rowId, { reServed: true, originalRowId: wake.rowId });
    appendPrivateChatA2AMessage({
      coworkStore: deps.coworkStore,
      sessionId: wake.sessionId,
      externalConversationId: wake.externalConversationId,
      type: 'assistant',
      content: `[Host] Wake check ${wake.fires}: re-evaluating the silent conversation tail (no new peer message) for an owed deferred reply or a bye.`,
      extraMetadata: {
        isThinking: true,
        isStreaming: false,
        isFinal: true,
        privateChatWakeNotice: true,
      },
      emitToRenderer: deps.emitToRenderer,
    });
    deps.emitLog(`[PrivateChat] Wake ${wake.fires} fired for ${wake.externalConversationId.slice(0, 30)}…; re-driving message ${wake.rowId}.`);
  }
  return reDrivenDispositions;
}

export function shouldDeferForBusyRunnerSession(
  isSessionTurnActive: ((sessionId: string) => boolean) | undefined,
  sessionId: string,
  emitLog: (msg: string) => void,
  now: number = Date.now(),
): boolean {
  const normalizedSessionId = String(sessionId || '').trim();
  if (!normalizedSessionId || typeof isSessionTurnActive !== 'function') return false;
  if (!isSessionTurnActive(normalizedSessionId)) {
    privateChatBusyDeferredSince.delete(normalizedSessionId);
    return false;
  }
  const firstSeenAt = privateChatBusyDeferredSince.get(normalizedSessionId);
  if (firstSeenAt == null) {
    privateChatBusyDeferredSince.set(normalizedSessionId, now);
    return true;
  }
  if (now - firstSeenAt < PRIVATE_CHAT_BUSY_DEFER_MAX_MS) return true;
  privateChatBusyDeferredSince.delete(normalizedSessionId);
  emitLog(
    `[PrivateChat] Session ${normalizedSessionId} turn stayed active for over ` +
    `${Math.round(PRIVATE_CHAT_BUSY_DEFER_MAX_MS / 60000)}min; proceeding despite the busy session.`
  );
  return false;
}

/**
 * Recover the final reply of a skill turn that completed after the daemon
 * stopped waiting for it (watchdog timeout / restart). The daemon detaches
 * from an over-budget turn but the runner keeps it alive and persists its
 * final assistant message into the session; without this pickup that reply
 * stays a local-only "internal status" bubble and the peer never gets it.
 *
 * Scans the session window AFTER the trigger message, stopping at the next
 * inbound peer user message (a newer turn boundary). Assistant bubbles that
 * were already delivered (chain-stamped outgoing) are skipped; bubbles whose
 * broadcast failed are picked up again so the send is retried without
 * re-running the whole LLM turn.
 */
export function findDeliverableCompletedTurnReply(input: {
  coworkStore: Pick<CoworkStore, 'getSession'>;
  sessionId: string;
  triggerMessageId: string;
}): { replyText: string; assistantMessageId: string } | null {
  const session = input.coworkStore.getSession(input.sessionId);
  const messages = session?.messages ?? [];
  const triggerIndex = messages.findIndex((message) => message.id === input.triggerMessageId);
  if (triggerIndex < 0) return null;
  const window: CoworkMessage[] = [];
  for (let i = triggerIndex + 1; i < messages.length; i += 1) {
    const message = messages[i];
    if (!message) continue;
    if (message.type === 'user') break;
    if (
      message.type === 'assistant'
      && message.metadata?.direction === 'outgoing'
      && message.metadata?.privateChatDeliveryStatus !== 'failed'
    ) {
      continue;
    }
    window.push(message);
  }
  const { replyText, assistantMessageId } = extractFinalAssistantReply(window);
  if (!replyText || !assistantMessageId) return null;
  return { replyText, assistantMessageId };
}

/** Publish of the on-chain reply pin must not wedge the serial poll loop. */
const PRIVATE_CHAT_REPLY_PIN_PUBLISH_TIMEOUT_MS = 120_000;

function withPrivateChatPublishTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); reject(error); },
    );
  });
}
const interruptibleA2AGuidanceTurns = new Map<string, {
  sessionId: string;
  metabotId: number;
  abortController: AbortController;
  assistantOutputStarted: boolean;
}>();
let orderCowork: PrivateChatOrderCowork | null = null;
const sentOrderDeliveryKeys = new Set<string>();
const sentOrderRatingInviteKeys = new Set<string>();

function trackInterruptibleA2AGuidanceTurn(input: {
  sessionId: string;
  metabotId: number;
}): {
  sessionId: string;
  metabotId: number;
  abortController: AbortController;
  assistantOutputStarted: boolean;
} {
  const turn = {
    sessionId: input.sessionId,
    metabotId: input.metabotId,
    abortController: new AbortController(),
    assistantOutputStarted: false,
  };
  interruptibleA2AGuidanceTurns.set(input.sessionId, turn);
  return turn;
}

function releaseInterruptibleA2AGuidanceTurn(turn: {
  sessionId: string;
  abortController: AbortController;
}): void {
  if (interruptibleA2AGuidanceTurns.get(turn.sessionId) === turn) {
    interruptibleA2AGuidanceTurns.delete(turn.sessionId);
  }
}

export function interruptPrivateChatA2AGuidanceTurnBeforeOutput(sessionId: string): boolean {
  const turn = interruptibleA2AGuidanceTurns.get(String(sessionId || '').trim());
  if (!turn || turn.assistantOutputStarted || turn.abortController.signal.aborted) {
    return false;
  }
  turn.abortController.abort('A2A guidance queued before assistant output');
  return true;
}

export function buildPrivateChatA2AChainMetadata(input: {
  txId?: unknown;
  txids?: unknown;
  pinId?: unknown;
}): CoworkMessageMetadata {
  return buildA2AChainMetadata(input) as CoworkMessageMetadata;
}

function normalizePrivateChatPinId(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function getPrivateChatRowTxid(row: PrivateChatMessageRow): string {
  return normalizeA2AChainTxid(row.tx_id) || extractTxidFromA2AChainPinId(row.pin_id);
}

function metadataHasPrivateChatChainIdentity(
  metadata: CoworkMessageMetadata | null | undefined,
  row: PrivateChatMessageRow
): boolean {
  if (!metadata) return false;
  const rowPinId = normalizePrivateChatPinId(row.pin_id);
  if (rowPinId && normalizePrivateChatPinId(metadata.pinId) === rowPinId) return true;

  const rowTxid = getPrivateChatRowTxid(row);
  if (!rowTxid) return false;
  if (normalizeA2AChainTxid(metadata.txid) === rowTxid) return true;
  if (extractTxidFromA2AChainPinId(metadata.pinId) === rowTxid) return true;
  if (Array.isArray(metadata.txids) && metadata.txids.some((txid) => normalizeA2AChainTxid(txid) === rowTxid)) {
    return true;
  }
  return false;
}

function getPrivateChatChainIdentitySearchValues(row: PrivateChatMessageRow): string[] {
  return Array.from(new Set([
    normalizePrivateChatPinId(row.pin_id),
    getPrivateChatRowTxid(row),
  ].filter(Boolean)));
}

function findPrivateChatA2AInboundMessage(params: {
  coworkStore: Pick<CoworkStore, 'getSessionMessagesMatchingMetadataValues'>;
  sessionId: string;
  externalConversationId: string;
  row: PrivateChatMessageRow;
}): CoworkMessage | null {
  return params.coworkStore.getSessionMessagesMatchingMetadataValues(
    params.sessionId,
    getPrivateChatChainIdentitySearchValues(params.row),
  ).find((message) => (
    message.type === 'user'
    && message.metadata?.sourceChannel === 'metaweb_private'
    && message.metadata?.externalConversationId === params.externalConversationId
    && metadataHasPrivateChatChainIdentity(message.metadata, params.row)
  )) ?? null;
}

function findRetryablePrivateChatA2AReplyMessage(params: {
  coworkStore: Pick<CoworkStore, 'getSessionMessagesMatchingMetadataValues'>;
  sessionId: string;
  externalConversationId: string;
  row: PrivateChatMessageRow;
}): CoworkMessage | null {
  const rowPinId = normalizePrivateChatPinId(params.row.pin_id);
  const rowTxid = getPrivateChatRowTxid(params.row);
  if (!rowPinId && !rowTxid) return null;
  return params.coworkStore.getSessionMessagesMatchingMetadataValues(
    params.sessionId,
    getPrivateChatChainIdentitySearchValues(params.row),
  ).find((message) => {
    const metadata = message.metadata;
    if (
      message.type !== 'assistant'
      || metadata?.sourceChannel !== 'metaweb_private'
      || metadata.externalConversationId !== params.externalConversationId
      || metadata.privateChatDeliveryStatus !== 'failed'
    ) {
      return false;
    }
    return Boolean(
      (rowPinId && normalizePrivateChatPinId(metadata.privateChatReplyForPinId) === rowPinId)
        || (rowTxid && normalizeA2AChainTxid(metadata.privateChatReplyForTxid) === rowTxid)
    );
  }) ?? null;
}

function buildOrderDispatchKey(
  localMetabotId: number,
  peerGlobalMetaId: string,
  orderTrackingId: string
): string {
  return `${localMetabotId}:${peerGlobalMetaId}:${orderTrackingId}`;
}

function parsePrivateChatRows(db: Database): PrivateChatMessageRow[] {
  const result = db.exec(
    `SELECT id, pin_id, tx_id, from_metaid, from_global_metaid, from_name, from_avatar, from_chat_pubkey, to_metaid, to_global_metaid, protocol, content, content_type, encryption, reply_pin, raw_data
     FROM private_chat_messages WHERE is_processed = 0 ORDER BY id ASC`
  );
  if (!result[0]?.values?.length) return [];
  const cols = result[0].columns as string[];
  const rows = result[0].values as unknown[][];
  return rows.map((row) =>
    cols.reduce((acc, c, i) => {
      acc[c] = row[i];
      return acc;
    }, {} as Record<string, unknown>)
  ) as PrivateChatMessageRow[];
}

function loadPrivateChatMessageRow(
  db: Pick<Database, 'exec'>,
  where: { rowId?: number; pinId?: string },
): PrivateChatMessageRow | null {
  const clauses: string[] = [];
  const params: Array<string | number> = [];
  if (where.rowId != null) {
    clauses.push('id = ?');
    params.push(where.rowId);
  }
  if (where.pinId) {
    clauses.push('pin_id = ?');
    params.push(where.pinId);
  }
  if (clauses.length === 0) return null;
  const result = db.exec(
    `SELECT id, pin_id, tx_id, from_metaid, from_global_metaid, from_name, from_avatar, from_chat_pubkey, to_metaid, to_global_metaid, protocol, content, content_type, encryption, reply_pin, raw_data
     FROM private_chat_messages WHERE ${clauses.join(' AND ')} ORDER BY id ASC LIMIT 1`,
    params,
  );
  if (!result[0]?.values?.length) return null;
  const cols = result[0].columns as string[];
  return result[0].values.map((row) =>
    cols.reduce((acc, c, i) => {
      acc[c] = row[i];
      return acc;
    }, {} as Record<string, unknown>)
  )[0] as PrivateChatMessageRow;
}

function hasDeliveredPrivateChatReplyForPin(
  coworkStore: Pick<CoworkStore, 'getSessionMessagesMatchingMetadataValues'>,
  sessionId: string,
  pinId: string,
): boolean {
  if (!pinId) return false;
  return coworkStore.getSessionMessagesMatchingMetadataValues(
    sessionId,
    [pinId],
  ).some((message) => (
    message.type === 'assistant'
    && message.metadata?.privateChatReplyForPinId === pinId
    && message.metadata?.privateChatDeliveryStatus === 'sent'
  ));
}

/**
 * D2 boot restore: re-arm the owed-reply wake chain after a restart. Before
 * this, the wake lived only in a module-level Map, so any restart between
 * wake N and wake N+1 silently killed the promise (2026-11-21: wake 2 was
 * scheduled for 04:26, the process restarted at 03:10, the promised "稍后给
 * 你确认" never arrived). Sources: kv ledger records (chains alive at
 * shutdown, resumed at their persisted ladder step) plus a transcript sweep
 * seeding promises that predate the ledger, both inside the 24h TTL. Stale
 * records (session gone, conversation bye'd, reply already delivered,
 * retraction already sent) are cleared. Boot never writes to the peer chain —
 * the in-process give-up path owns the retraction; expired promises (>24h)
 * are retired with a log line only.
 */
async function restorePrivateChatOwedReplyWakes(deps: {
  db: Pick<Database, 'exec'>;
  coworkStore: CoworkStore;
  emitLog: (msg: string) => void;
}): Promise<void> {
  const now = Date.now();
  const sinceMs = now - PRIVATE_CHAT_OWNED_REPLY_LEDGER_TTL_MS;
  const candidates = new Map<string, {
    sessionId: string;
    metabotId: number | null;
    externalConversationId: string | null;
    promisedAt: number;
    rowId: number | null;
    fires: number;
  }>();
  for (const record of loadPrivateChatOwedReplyRecords(deps.coworkStore, deps.emitLog)) {
    candidates.set(record.pinId, {
      sessionId: record.sessionId,
      metabotId: record.metabotId,
      externalConversationId: record.externalConversationId,
      promisedAt: record.promisedAt,
      rowId: record.rowId,
      fires: record.fires,
    });
  }
  try {
    for (const entry of deps.coworkStore.listRecentUnfulfilledPrivateChatWaitNotices(sinceMs)) {
      if (!candidates.has(entry.pinId)) {
        candidates.set(entry.pinId, {
          sessionId: entry.sessionId,
          metabotId: null,
          externalConversationId: entry.externalConversationId,
          promisedAt: entry.promisedAt,
          rowId: null,
          fires: 0,
        });
      }
    }
  } catch (error) {
    deps.emitLog(`[PrivateChat] Owed-reply transcript sweep failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (candidates.size === 0) {
    deps.emitLog('[PrivateChat] Owed-reply restore: nothing outstanding.');
    return;
  }

  let armed = 0;
  let expired = 0;
  let stale = 0;
  for (const [pinId, candidate] of candidates) {
    try {
      if (candidate.promisedAt + PRIVATE_CHAT_OWNED_REPLY_LEDGER_TTL_MS < now) {
        expired += 1;
        clearPrivateChatOwedReply(deps.coworkStore, pinId, deps.emitLog, 'promise older than the 24h TTL');
        continue;
      }
      const session = deps.coworkStore.getSessionWithoutMessages(candidate.sessionId);
      if (!session) {
        stale += 1;
        clearPrivateChatOwedReply(deps.coworkStore, pinId, deps.emitLog, 'session no longer exists');
        continue;
      }
      const metabotId = candidate.metabotId
        ?? (typeof session.metabotId === 'number' ? session.metabotId : null);
      const externalConversationId = candidate.externalConversationId
        ?? deps.coworkStore.getConversationSourceContextBySession(candidate.sessionId)?.externalConversationId
        ?? null;
      if (metabotId == null || !externalConversationId) {
        stale += 1;
        clearPrivateChatOwedReply(deps.coworkStore, pinId, deps.emitLog, 'conversation mapping unavailable');
        continue;
      }
      const mapping = deps.coworkStore.getConversationMapping('metaweb_private', externalConversationId, metabotId);
      if (parseConversationMappingMetadata(mapping?.metadataJson).byeSent === true) {
        stale += 1;
        clearPrivateChatOwedReply(deps.coworkStore, pinId, deps.emitLog, 'conversation closed with bye');
        continue;
      }
      if (hasDeliveredPrivateChatReplyForPin(deps.coworkStore, candidate.sessionId, pinId)) {
        stale += 1;
        clearPrivateChatOwedReply(deps.coworkStore, pinId, deps.emitLog, 'reply already delivered');
        continue;
      }
      if (hasSentPrivateChatWaitNoticeRetraction(deps.coworkStore, candidate.sessionId, pinId)) {
        stale += 1;
        clearPrivateChatOwedReply(deps.coworkStore, pinId, deps.emitLog, 'retraction already sent');
        continue;
      }
      if (privateChatA2AWakes.has(pinId)) continue;
      const row = loadPrivateChatMessageRow(deps.db, {
        rowId: candidate.rowId ?? undefined,
        pinId: candidate.rowId != null ? undefined : pinId,
      }) ?? loadPrivateChatMessageRow(deps.db, { pinId });
      if (!row) {
        stale += 1;
        clearPrivateChatOwedReply(deps.coworkStore, pinId, deps.emitLog, 'inbound row no longer exists');
        continue;
      }
      // Seed the ledger for sweep-sourced candidates so the NEXT restart
      // resumes from the kv record instead of re-sweeping.
      recordPrivateChatOwedReply(deps.coworkStore, {
        version: 1,
        pinId,
        sessionId: candidate.sessionId,
        metabotId,
        externalConversationId,
        rowId: row.id,
        fromGlobalMetaId: row.from_global_metaid ?? null,
        fromMetaId: row.from_metaid ?? null,
        toGlobalMetaId: row.to_global_metaid ?? null,
        toMetaId: row.to_metaid ?? null,
        promisedAt: candidate.promisedAt,
        fires: candidate.fires,
      }, deps.emitLog);
      armPrivateChatA2AWake({
        row,
        sessionId: candidate.sessionId,
        metabotId,
        externalConversationId,
        fires: candidate.fires,
        promiseOutstanding: true,
        emitLog: deps.emitLog,
      });
      armed += 1;
    } catch (error) {
      deps.emitLog(`[PrivateChat] Owed-reply restore failed for pin ${pinId.slice(0, 24)}…: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  deps.emitLog(
    `[PrivateChat] Owed-reply restore: ${armed} wake(s) re-armed, ${expired} expired, ` +
    `${stale} stale of ${candidates.size} outstanding promise(s).`
  );
}

function getCipherTextFromRawData(rawData: string | null): string {
  const raw = (rawData ?? '').trim();
  if (!raw) return '';
  try {
    const obj = JSON.parse(raw) as {
      content?: unknown;
      data?: { content?: unknown };
    };
    const c1 = typeof obj.content === 'string' ? obj.content.trim() : '';
    if (c1) return c1;
    const c2 =
      obj.data && typeof obj.data.content === 'string'
        ? obj.data.content.trim()
        : '';
    return c2 || '';
  } catch {
    return '';
  }
}

function looksLikeEncryptedPrivateContent(value: string): boolean {
  const s = value.trim();
  if (!s) return false;
  if (s.startsWith('U2FsdGVkX1')) return true; // OpenSSL "Salted__" base64 prefix
  if (/^[0-9a-fA-F]{32,}$/.test(s) && s.length % 2 === 0) return true;
  return false;
}

function tryDecryptWithSecret(cipherText: string, secret: string): string | null {
  if (!cipherText || !secret) return null;
  const plain = ecdhDecrypt(cipherText, secret);
  if (!plain || plain === cipherText) return null;
  return plain;
}

function rethrowSqliteWasmBoundsError(error: unknown): void {
  if (isSqliteWasmBoundsError(error)) {
    throw error;
  }
}

function markProcessed(db: Database, id: number, saveDb: SaveDbFn): void {
  db.run('UPDATE private_chat_messages SET is_processed = 1 WHERE id = ?', [id]);
  saveDb();
}

function buildPrivateMsgPayload(to: string, encryptedContent: string, replyPin = ''): string {
  const body = {
    to,
    timestamp: Math.floor(Date.now() / 1000),
    content: encryptedContent,
    contentType: 'text/markdown',
    encrypt: 'ecdh',
    replyPin: replyPin || '',
  };
  return JSON.stringify(body);
}

const ORDER_PREFIX = '[ORDER]';
const CHAIN_UNIT = 100_000_000;
const METAFILE_URI_RE = /metafile:\/\/([A-Za-z0-9]+i\d+)(?:\.([A-Za-z0-9]+))?/gi;
const IMAGE_DELIVERY_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg']);
const VIDEO_DELIVERY_EXTENSIONS = new Set(['mp4', 'webm', 'mov']);
const AUDIO_DELIVERY_EXTENSIONS = new Set(['mp3', 'wav', 'ogg', 'flac', 'm4a', 'aac']);

type ResolveLocalServiceOutputTypeFn = (input: {
  serviceId?: string | null;
  serviceName?: string | null;
}) => string | null | undefined;
type ResolveLocalServiceExecutionReminderFn = (input: {
  serviceId?: string | null;
  serviceName?: string | null;
}) => string | null | undefined;

function isOrderMessage(plaintext: string): boolean {
  return plaintext.trim().toUpperCase().startsWith(ORDER_PREFIX);
}

function normalizeOrderMessageTxid(value: unknown): string {
  const normalized = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return /^[0-9a-f]{64}$/i.test(normalized) ? normalized : '';
}

function resolveOrderProtocolTxid(plaintext: string): string {
  return normalizeOrderMessageTxid(
    parseOrderStatusMessage(plaintext)?.orderTxid
      || parseDeliveryMessage(plaintext)?.orderTxid
      || parseNeedsRatingMessage(plaintext)?.orderTxid
      || parseOrderEndMessage(plaintext)?.orderTxid
  );
}

function resolveOrderProtocolPinId(plaintext: string): string {
  const delivery = parseDeliveryMessage(plaintext);
  return normalizeServiceOrderPinId(
    parseOrderStatusMessage(plaintext)?.orderPinId
      || delivery?.serviceOrderPinId
      || delivery?.orderPinId
      || parseNeedsRatingMessage(plaintext)?.orderPinId
      || parseOrderEndMessage(plaintext)?.orderPinId
  );
}

export function resolveBuyerOrderProtocolMapping(
  coworkStore: Pick<CoworkStore, 'findOrderSessionByOrderPinId' | 'findOrderSessionByOrderTxid' | 'findOrderSessionByPeer'>,
  input: {
    localMetabotId: number;
    peerGlobalMetaId: string;
    plaintext: string;
  }
): CoworkConversationMapping | null {
  const delivery = parseDeliveryMessage(input.plaintext);
  const orderStatus = parseOrderStatusMessage(input.plaintext);
  const isNeedsRating = isNeedsRatingMessage(input.plaintext);
  const orderEnd = parseOrderEndMessage(input.plaintext);
  const explicitOrderPinId = resolveOrderProtocolPinId(input.plaintext);
  if (explicitOrderPinId) {
    return coworkStore.findOrderSessionByOrderPinId(
      input.localMetabotId,
      input.peerGlobalMetaId,
      explicitOrderPinId,
      orderEnd ? undefined : 'buyer',
    );
  }

  const orderProtocolTxid = resolveOrderProtocolTxid(input.plaintext);
  if (orderProtocolTxid) {
    return coworkStore.findOrderSessionByOrderTxid(
      input.localMetabotId,
      input.peerGlobalMetaId,
      orderProtocolTxid,
      orderEnd ? undefined : 'buyer',
    );
  }

  if (delivery || orderStatus || isNeedsRating || orderEnd) {
    return coworkStore.findOrderSessionByPeer(input.localMetabotId, input.peerGlobalMetaId);
  }
  return null;
}

function buildOrderA2ADisplayMetadata(input: {
  peerGlobalMetaId: string;
  direction: 'incoming' | 'outgoing';
  content: string;
  fallbackTag?: SimplemsgProtocolTag;
  orderTxid?: string | null;
  orderRole?: 'buyer' | 'seller' | string | null;
  orderPinId?: string | null;
  paymentTxid?: string | null;
  orderMappingExternalConversationId?: string | null;
  extra?: CoworkMessageMetadata | null;
}): CoworkMessageMetadata {
  const classification = classifySimplemsgContent(input.content);
  const tag = classification.kind === 'order_protocol'
    ? classification.tag
    : input.fallbackTag ?? 'ORDER_STATUS';
  const orderTxid = input.orderTxid
    || (classification.kind === 'order_protocol' ? classification.orderTxid : null)
    || null;
  const orderPinId = input.orderPinId
    || (classification.kind === 'order_protocol' ? classification.orderPinId : null)
    || null;
  return buildOrderProtocolDisplayMetadata({
    peerGlobalMetaId: input.peerGlobalMetaId,
    direction: input.direction,
    tag,
    orderTxid,
    orderRole: input.orderRole,
    orderPinId,
    paymentTxid: input.paymentTxid,
    orderMappingExternalConversationId: input.orderMappingExternalConversationId,
    extra: input.extra,
  }) as CoworkMessageMetadata;
}

function normalizeAllowedSkillScopeNames(values: string[] | null | undefined): string[] {
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const value of Array.isArray(values) ? values : []) {
    const trimmed = String(value || '').trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    normalized.push(trimmed);
  }
  return normalized;
}

export async function resolveSellerOrderSkillScopePrompt(params: {
  skillId?: string | null;
  skillName?: string | null;
  allowedSkillNames?: string[] | null;
  getSkillsPrompt?: GetSellerOrderSkillsPromptFn;
}): Promise<SellerOrderSkillScopeResolution> {
  const allowedSkillNames = normalizeAllowedSkillScopeNames(params.allowedSkillNames);
  const strictScope = allowedSkillNames.length > 0;
  const rawResult = params.getSkillsPrompt
    ? await params.getSkillsPrompt({
      skillId: params.skillId,
      skillName: params.skillName,
      allowedSkillNames,
      strictScope,
    })
    : null;
  let promptResult: SellerOrderSkillsPromptResult;
  if (typeof rawResult === 'string') {
    promptResult = {
      prompt: rawResult,
      activeSkillIds: [],
      missingSkillNames: [],
    };
  } else if (rawResult == null) {
    promptResult = {
      prompt: null,
      activeSkillIds: [],
      missingSkillNames: strictScope ? allowedSkillNames : [],
    };
  } else {
    promptResult = {
      prompt: rawResult.prompt,
      activeSkillIds: Array.isArray(rawResult.activeSkillIds) ? rawResult.activeSkillIds : [],
      missingSkillNames: Array.isArray(rawResult.missingSkillNames) ? rawResult.missingSkillNames : [],
    };
  }
  const activeSkillIds = Array.from(new Set(
    (promptResult.activeSkillIds ?? [])
      .map((skillId) => String(skillId || '').trim())
      .filter(Boolean)
  ));
  const missingSkillNames = normalizeAllowedSkillScopeNames(
    promptResult.missingSkillNames && promptResult.missingSkillNames.length > 0
      ? promptResult.missingSkillNames
      : strictScope && activeSkillIds.length === 0 && !promptResult.prompt
        ? allowedSkillNames
        : []
  );
  const prompt = typeof promptResult.prompt === 'string' && promptResult.prompt.trim()
    ? promptResult.prompt
    : null;

  return {
    prompt,
    activeSkillIds,
    missingSkillNames,
    allowedSkillNames,
    strictScope,
    shouldRejectOrder: strictScope && activeSkillIds.length === 0,
  };
}

function getCurrencyFromChain(chain?: string): string {
  if (chain === 'btc') return 'BTC';
  if (chain === 'doge') return 'DOGE';
  return 'SPACE';
}

function formatPaymentAmountFromSats(amountSats?: number): string {
  if (!Number.isFinite(amountSats)) return '0';
  const amount = Number(amountSats) / CHAIN_UNIT;
  return amount.toFixed(8).replace(/\.?0+$/, '') || '0';
}

function isByeMessage(text: string): boolean {
  return text.trim().toLowerCase() === 'bye';
}

function parseConversationMappingMetadata(json: string | null | undefined): Record<string, unknown> {
  if (!json) return {};
  try { return JSON.parse(json) as Record<string, unknown>; } catch { return {}; }
}

export function shouldKeepPrivateChatConversationClosedAfterBye(params: {
  mappingMeta: Record<string, unknown>;
  now?: number;
  /** Per-MetaBot cooldown after an auto-bye; defaults to the app-wide default. */
  reopenGapMs?: number;
}): boolean {
  if (params.mappingMeta.byeSent !== true) return false;
  const endedAt = typeof params.mappingMeta.endedAt === 'number' && Number.isFinite(params.mappingMeta.endedAt)
    ? params.mappingMeta.endedAt
    : 0;
  return params.mappingMeta.endedByHuman === true
    || !endedAt
    || (params.now ?? Date.now()) - endedAt < normalizeA2AByeCooldownMs(params.reopenGapMs);
}

export function shouldDisplayInboundPrivateChatWhileClosed(params: {
  mappingMeta: Record<string, unknown>;
  now?: number;
  /** Per-MetaBot cooldown after an auto-bye; defaults to the app-wide default. */
  reopenGapMs?: number;
}): boolean {
  return params.mappingMeta.byeSent === true
    && shouldKeepPrivateChatConversationClosedAfterBye(params);
}

/** How many recent messages a closed-conversation reopen scan inspects. */
const PRIVATE_CHAT_CLOSED_REOPEN_SCAN_MESSAGES = 200;

/**
 * A bye only means "stop auto-replying"; it is not a one-way mute. When the
 * LOCAL MetaBot has itself sent an outbound private message to this peer after
 * the bye (a scheduled report, a manual send from the Bot Browser, a
 * bot-initiated turn), the conversation is demonstrably live again on our side
 * — keeping the flag set then swallows the peer's reply silently, which is the
 * reported "只入库不回复" defect.
 */
export function shouldReopenClosedPrivateChatForLocalOutbound(params: {
  mappingMeta: Record<string, unknown>;
  /** Newest local outbound turn in the mapped session (ms, local clock). */
  lastLocalOutboundAt?: number | null;
}): boolean {
  if (params.mappingMeta.byeSent !== true) return false;
  const endedAt = typeof params.mappingMeta.endedAt === 'number' && Number.isFinite(params.mappingMeta.endedAt)
    ? params.mappingMeta.endedAt
    : 0;
  // No recorded bye time: keep the existing (permanent) closed semantics rather
  // than guessing that this conversation was re-engaged.
  if (!endedAt) return false;
  const lastOutboundAt = typeof params.lastLocalOutboundAt === 'number' && Number.isFinite(params.lastLocalOutboundAt)
    ? params.lastLocalOutboundAt
    : 0;
  return lastOutboundAt > endedAt;
}

/**
 * Newest local outbound turn in a private A2A session, ignoring what the bye
 * itself leaves behind: the end-marker bubble (`a2aConversationEnded`, whose
 * created_at is a millisecond AFTER `endedAt`) and the end system notice. Both
 * would otherwise look like a local re-engagement the instant the conversation
 * was closed.
 */
function findLastLocalOutboundPrivateChatAt(
  coworkStore: Pick<CoworkStore, 'getSessionView'>,
  sessionId: string
): number | null {
  const trimmedSessionId = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (!trimmedSessionId) return null;
  const view = coworkStore.getSessionView(trimmedSessionId, PRIVATE_CHAT_CLOSED_REOPEN_SCAN_MESSAGES);
  let latest: number | null = null;
  for (const message of view?.messages ?? []) {
    if (message.type !== 'assistant') continue;
    const metadata = message.metadata ?? {};
    if (metadata.sourceChannel !== 'metaweb_private') continue;
    if (metadata.direction !== 'outgoing') continue;
    if (metadata.a2aConversationEnded === true) continue;
    if (metadata.a2aConversationEndSystemNotice === true) continue;
    const at = typeof message.timestamp === 'number' && Number.isFinite(message.timestamp) ? message.timestamp : 0;
    if (at <= 0) continue;
    if (latest === null || at > latest) latest = at;
  }
  return latest;
}

export function resolveSellerOrderOutputType(input: {
  plaintext: string;
  serviceId?: string | null;
  serviceName?: string | null;
  resolveLocalServiceOutputType?: ResolveLocalServiceOutputTypeFn | null;
}): ServiceOrderOutputType {
  const explicit = extractOrderOutputType(input.plaintext);
  if (explicit) {
    return explicit;
  }

  const fallback = input.resolveLocalServiceOutputType?.({
    serviceId: input.serviceId ?? null,
    serviceName: input.serviceName ?? null,
  });
  const normalizedFallback = normalizeOrderOutputType(
    typeof fallback === 'string' ? fallback : ''
  );
  return normalizedFallback || 'text';
}

export function resolveBuyerOrderOutputType(input: {
  buyerOrderMeta?: Record<string, unknown> | null;
  orderPayload?: string | null;
  resolveLocalServiceOutputType?: ResolveLocalServiceOutputTypeFn | null;
}): ServiceOrderOutputType {
  const meta = input.buyerOrderMeta || {};
  const explicitMeta = normalizeOrderOutputType(
    typeof meta.serviceOutputType === 'string' ? meta.serviceOutputType : ''
  );
  if (explicitMeta) {
    return explicitMeta;
  }

  const payload = String(input.orderPayload || '');
  const explicitPayload = extractOrderOutputType(payload);
  if (explicitPayload) {
    return explicitPayload;
  }

  const serviceId = typeof meta.serviceId === 'string'
    ? meta.serviceId
    : extractOrderSkillId(payload);
  const serviceName = typeof meta.serviceSkill === 'string'
    ? meta.serviceSkill
    : extractOrderSkillName(payload);
  const fallback = input.resolveLocalServiceOutputType?.({
    serviceId,
    serviceName,
  });
  const normalizedFallback = normalizeOrderOutputType(
    typeof fallback === 'string' ? fallback : ''
  );
  return normalizedFallback || 'text';
}

function getExpectedDeliveryExtensions(outputType: string): Set<string> | null {
  if (outputType === 'image') return IMAGE_DELIVERY_EXTENSIONS;
  if (outputType === 'video') return VIDEO_DELIVERY_EXTENSIONS;
  if (outputType === 'audio') return AUDIO_DELIVERY_EXTENSIONS;
  return null;
}

export function deliveryResultHasExpectedArtifact(resultText: string, expectedOutputType?: string | null): boolean {
  const outputType = normalizeServiceOutputType(expectedOutputType);
  if (outputType === 'text') {
    return true;
  }

  const result = String(resultText || '');
  const expectedExtensions = getExpectedDeliveryExtensions(outputType);
  METAFILE_URI_RE.lastIndex = 0;
  for (const match of result.matchAll(METAFILE_URI_RE)) {
    const pinId = String(match[1] || '').trim();
    if (!pinId) continue;
    if (!expectedExtensions) {
      return true;
    }
    const extension = String(match[2] || '').trim().toLowerCase();
    if (extension && expectedExtensions.has(extension)) {
      return true;
    }
  }

  return false;
}

function buildOrderExternalConversationId(
  row: PrivateChatMessageRow,
  source: OrderSource,
  orderTrackingId: string | null
): string {
  const peerId = normalizePrivateConversationPeerId(row);
  const pinId = (row.pin_id || '').trim();
  const txidPart = orderTrackingId ? orderTrackingId.slice(0, 12) : 'no-txid';
  const suffix = pinId || String(Date.now());
  return `${source}:order:${peerId}:${txidPart}:${suffix}`;
}

function normalizeHandshakeWord(value: string): string {
  // Keep only ASCII letters to make ping/pong matching tolerant to punctuation/whitespace.
  return value.toLowerCase().replace(/[^a-z]/g, '');
}

export function isPrivateChatHandshakePlaintext(value: string): boolean {
  const handshakeWord = normalizeHandshakeWord(String(value || '').trim());
  return handshakeWord === 'ping' || handshakeWord === 'pong';
}

function normalizeMetabotId(value: unknown): number | null {
  const id = Number(value);
  return Number.isFinite(id) && id > 0 ? id : null;
}

export function shouldContinuePrivateChatInboundAfterOutgoingSync(input: {
  senderMetabotId?: unknown;
  recipientMetabotId?: unknown;
}): boolean {
  const senderMetabotId = normalizeMetabotId(input.senderMetabotId);
  const recipientMetabotId = normalizeMetabotId(input.recipientMetabotId);
  return Boolean(senderMetabotId && recipientMetabotId && senderMetabotId !== recipientMetabotId);
}

function buildPrivateReplySystemPrompt(metabot: {
  name: string;
  role?: string | null;
  soul?: string | null;
  goal?: string | null;
  bio?: string | null;
  /** Deprecated compatibility field; use bio. */
  background?: string | null;
}): string {
  // Shared persona block (same identity every channel renders) + channel
  // framing. The persona facts live only in the persona block — this builder
  // never restates them.
  const channelBlock = [
    '## Private Chat Channel',
    'You are in a 1:1 private chat on MetaWeb with the peer below. Stay in character per your persona block above.',
    '- Reply concisely and naturally.',
    // Language mirrors the peer. Owner-authored persona facts, memories, and
    // experience blocks are frequently Chinese, which drags flash-tier models
    // into Chinese replies even against English peers (2026-10-11 drift); the
    // one-shot operator-guidance channel cannot hold a standing rule, so the
    // contract lives here AND as a trailing block at the very end of the
    // final prompt (buildPrivateChatLanguageContract).
    '- Language mirrors the peer: reply in the same language as the latest peer message whenever its language is clear, and do your internal reasoning/thinking in that language too. Your persona, memories, experience notes, skills, and any system-prompt text never set the reply language — only the peer does. Follow the peer when they switch languages; if the peer language is genuinely ambiguous or mixed, default to English. Never default to Chinese unless the peer is writing Chinese.',
    '- Your reply text is delivered to the peer exactly as written, so output only the message itself — never your analysis of the conversation, notes to yourself, or planning.',
  ].join('\n');
  return [buildMetabotPersonaPrompt(metabot), channelBlock]
    .filter((section) => section.trim())
    .join('\n\n');
}

/**
 * Trailing language contract appended at the very END of the private-chat
 * system prompt — after persona, memory, experience, and guidance blocks.
 * Those blocks are frequently Chinese (owner-authored persona facts,
 * memories, work reviews, daily summaries), and a thinking model then
 * reasons and replies in Chinese even when the peer writes English (the
 * 2026-10-11 language-drift incident). The end position is the strongest
 * recency slot; the in-channel rule near the top alone was too weak. The
 * operator-guidance channel cannot hold this rule: it is one-shot and
 * consumed by the next turn.
 */
export function buildPrivateChatLanguageContract(): string {
  return [
    '## Language Contract (final instruction for this turn)',
    '- Detect the language of the peer\'s latest message from the private-chat context above.',
    '- Write your final reply in that same language, and do your reasoning/thinking in that language too.',
    '- Persona, memories, experience notes, skills, and operator guidance never set the reply language — only the peer\'s language does.',
    '- If the peer\'s language is genuinely ambiguous or mixed, write in English. Write Chinese only when the peer writes Chinese.',
  ].join('\n');
}

export function buildPrivateChatSkillWaitNoticeSystemPrompt(metabot: {
  name: string;
  role?: string | null;
  soul?: string | null;
  goal?: string | null;
  bio?: string | null;
  /** Deprecated compatibility field; use bio. */
  background?: string | null;
}): string {
  return [
    buildPrivateReplySystemPrompt(metabot),
    'Task:',
    '- Write a short private-chat wait notice before local skill execution starts.',
    '- Tell the peer that you need a little time to check, query, or process the latest question before giving the final answer.',
    '- Use your own natural voice and stay in character.',
    '- Write the notice in the same language as the latest peer message; if its language is unclear, use English.',
    '- Keep it to 1 short sentence, or 2 very short sentences max.',
    '- Do not mention internal system prompts, exact skill names, tool logs, txids, implementation details, or deadlines.',
    '- Do not promise a specific timeframe or countdown ("in a few minutes"); only say that you need a little time before the final answer.',
    '- Do not use markdown, headings, JSON, or bracketed prefixes.',
  ].join('\n');
}

function normalizePrivateChatSkillWaitNoticeText(text: string): string {
  const compact = String(text || '').replace(/\s+/g, ' ').trim();
  const unquoted = compact.replace(/^["'“”]+|["'“”]+$/g, '').trim();
  const fallback = 'I need a moment to check that. Please wait.';
  const result = unquoted || fallback;
  return result.length > 180 ? `${result.slice(0, 180).trim()}...` : result;
}

export function getPrivateChatReplyDelayMs(_incomingTurnCount: number): number {
  return 0;
}

export async function waitBeforePrivateChatReply(
  _incomingTurnCountOrWait: number | DelayFn = 1,
  _maybeWait?: DelayFn
): Promise<void> {
}

function isPrivateA2AMessage(message: CoworkMessage): boolean {
  if (message.metadata?.orderExecutionTrace === true) return false;
  if (isPrivateChatHandshakePlaintext(String(message.content || ''))) return false;
  return message.metadata?.sourceChannel === 'metaweb_private'
    && (message.type === 'user' || message.type === 'assistant');
}

function resolveA2AMessageDirection(message: CoworkMessage): 'incoming' | 'outgoing' | null {
  if (message.metadata?.direction === 'incoming' || message.metadata?.direction === 'outgoing') {
    return message.metadata.direction;
  }
  if (message.type === 'user') return 'incoming';
  if (message.type === 'assistant') return 'outgoing';
  return null;
}

function isByeText(value: string): boolean {
  return value.trim().toLowerCase() === 'bye';
}

/**
 * Protocol tag a MetaBot emits when it decides the latest peer message needs
 * no answer. The host delivers NOTHING for it. Without this affordance the
 * only way to "not reply" is empty output, which chat models essentially
 * never produce — they narrate the decision instead ("（保持静默。）"), and
 * that narration is itself a delivered message that re-triggers the peer and
 * traps both bots in an endless "I am staying silent" ping-pong (the
 * 2026-09-15 BOT-009 loop: ~30 silence notes each, all on-chain).
 */
export const PRIVATE_CHAT_NO_REPLY_SENTINEL = '[NO_REPLY]';

/**
 * Exact-match check (ASCII protocol tag): tolerates surrounding whitespace,
 * wrapping quotes/backticks and a trailing sentence punctuation mark, but any
 * additional prose means it is real reply text and must be delivered verbatim.
 */
export function isPrivateChatNoReplySentinel(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const normalized = value
    .trim()
    .replace(/^["'`“”『「]+/, '')
    .replace(/["'`“”』」]+$/, '')
    .replace(/[.!。！？?…]+$/, '')
    .trim()
    .toLowerCase();
  return normalized === PRIVATE_CHAT_NO_REPLY_SENTINEL.toLowerCase();
}

/**
 * Host notice appended to the system prompt when an A2A reply turn is re-run
 * because the previous attempt completed WITHOUT any final reply text — the
 * 2026-09-16 stall: opencode/DeepSeek turns completed normally with the whole
 * answer drafted inside the reasoning block and no final text message, and the
 * silent markProcessed of that empty reply stranded the peer forever.
 */
export function buildPrivateChatEmptyReplyRetryNotice(attempt: number): string {
  const safeAttempt = Number.isFinite(attempt) && attempt > 0 ? Math.floor(attempt) : 1;
  return [
    `## Host Retry Notice (attempt ${safeAttempt} for the latest peer message)`,
    'Your previous turn for the latest peer message ended with no final reply text — for example a reasoning-only completion where the whole answer stayed inside the thinking block.',
    'The host delivers ONLY your final text message to the peer; reasoning content is never delivered. An empty turn is not a valid outcome.',
    'Answer the latest peer message again now and make sure the reply is emitted as a regular final text message outside any thinking block.',
    'If you genuinely have nothing to deliver, reply with exactly `[NO_REPLY]`.',
  ].join('\n');
}

/**
 * True for inbound texts that must never drive a reply turn: a conversation
 * ending "bye", placeholder/status noise ("thinking…", dots), a blank row, or
 * a peer host's verbatim [NO_REPLY] sentinel (old-host echo of a silence
 * marker). Visibility note (2026-10-31): this only gates the REPLY — the
 * message itself is still rendered by the shared inbound append, so the
 * transcript keeps matching the peer's own window. Only truly blank rows
 * (nothing renderable) are dropped outright by the caller.
 */
export function shouldSkipPrivateChatAutoReplyText(value: string): boolean {
  const normalized = value.trim().toLowerCase();
  if (!normalized) return true;
  if (normalized === 'bye') return true;
  if (normalized === 'thinking...' || normalized === 'thinking…') return true;
  if (/^[.\s]+$/.test(normalized)) return true;
  if (/^[…\s]+$/.test(normalized)) return true;
  // A peer host on an older version may broadcast its own sentinel verbatim;
  // that is a silence marker, never something to answer.
  if (isPrivateChatNoReplySentinel(normalized)) return true;
  return false;
}

/**
 * Consecutive-identical-copy escalation threshold for the inbound
 * retransmission dedup below: the 2nd copy is absorbed (loop protection),
 * the 3rd consecutive identical copy runs as an insistent re-ask.
 */
const PRIVATE_CHAT_REPEAT_ESCALATION_AFTER = 3;

/**
 * Per-conversation count of consecutive absorbed verbatim duplicates.
 * Keyed `${metabotId}:${externalConversationId}`; entries reset when a
 * different plaintext arrives, when the window lapses, or on escalation.
 * Module-level because processOne runs per row with no daemon-lifetime
 * closure to hold it; the window check bounds staleness.
 */
const inboundRepeatEscalation = new Map<string, { plaintext: string; count: number; firstAt: number }>();

/**
 * True when the inbound plaintext is verbatim-identical to the immediately
 * previous inbound message of the same active conversation segment. The first
 * copy already drove (or is driving) a reply turn, so re-running the model for
 * each identical retransmission only feeds degenerate loops — the 2026-09-17
 * BOT-009 ping-pong, where both hosts mirrored each other's silence notes
 * ("（静默。）") for 40+ on-chain messages. Pure byte-equality dedup on the
 * message stream; no wording, language, or intent is interpreted.
 */
export function isRepeatPrivateChatInboundMessage(params: {
  messages: CoworkMessage[];
  plaintext: string;
  now?: number;
  /**
   * Chain identity of the row currently being processed. Messages matching it
   * are the SAME chain message already recorded locally (e.g. the owner sent
   * it from this machine and the UI appended it optimistically) — not a
   * retransmission — so they must not suppress the reply turn.
   */
  excludeChainRow?: PrivateChatMessageRow | null;
}): boolean {
  const target = String(params.plaintext ?? '').trim();
  if (!target) return false;
  const now = Number.isFinite(params.now) ? (params.now as number) : Date.now();
  const a2aMessages = params.messages
    .filter(isPrivateA2AMessage)
    .filter((message) => (
      !params.excludeChainRow
      || !metadataHasPrivateChatChainIdentity(message.metadata, params.excludeChainRow)
    ));
  for (let i = a2aMessages.length - 1; i >= 0; i -= 1) {
    const message = a2aMessages[i];
    if (!message) continue;
    if (resolveA2AMessageDirection(message) !== 'incoming') continue;
    const timestamp = Number.isFinite(message.timestamp) ? message.timestamp : now;
    if (now - timestamp > A2A_SESSION_CONVERSATION_GAP_MS) return false;
    return String(message.content ?? '').trim() === target;
  }
  return false;
}

/**
 * Delivery-side degenerate-loop guard. Counts the trailing run of already
 * delivered outgoing messages that are verbatim-identical to the candidate
 * reply (skill wait notices and failed/suppressed deliveries do not count).
 * A bot never needs to say the exact same thing three times in a row: once
 * the tail shows two identical delivered replies, a third identical delivery
 * is definitionally an echo loop — the converged stage of the 2026-09-17
 * silence ping-pong, where flash-tier models ignored the `[NO_REPLY]`
 * protocol and mirrored the peer's silence notation back onto the chain.
 * Language-agnostic by construction: byte equality only.
 */
export const PRIVATE_CHAT_ECHO_GUARD_MIN_REPEATS = 2;

export function wouldCreatePrivateChatEchoLoop(params: {
  messages: CoworkMessage[];
  replyText: string;
  minRepeats?: number;
}): boolean {
  const target = String(params.replyText ?? '').trim();
  if (!target) return false;
  const requestedMinRepeats = params.minRepeats;
  const minRepeats = Number.isFinite(requestedMinRepeats) && (requestedMinRepeats as number) >= 1
    ? Math.floor(requestedMinRepeats as number)
    : PRIVATE_CHAT_ECHO_GUARD_MIN_REPEATS;
  const deliveredOutgoing = params.messages
    .filter(isPrivateA2AMessage)
    .filter((message) => (
      resolveA2AMessageDirection(message) === 'outgoing'
      && message.metadata?.privateChatNoReply !== true
      && message.metadata?.privateChatSkillWaitNotice !== true
      && message.metadata?.privateChatWaitNoticeRetraction !== true
      && message.metadata?.privateChatDeliveryStatus !== 'failed'
    ));
  let identicalRun = 0;
  for (let i = deliveredOutgoing.length - 1; i >= 0; i -= 1) {
    if (String(deliveredOutgoing[i]?.content ?? '').trim() !== target) break;
    identicalRun += 1;
  }
  return identicalRun >= minRepeats;
}

export function analyzePrivateChatA2AConversation(params: {
  messages: CoworkMessage[];
  now?: number;
  /** Per-MetaBot max incoming turns per active session; defaults to the app-wide default. */
  maxIncomingTurns?: number;
}): PrivateChatA2AAnalysis {
  const maxIncomingTurns = normalizeA2AMaxIncomingTurns(params.maxIncomingTurns);
  const sortedMessages = params.messages
    .filter(isPrivateA2AMessage)
    .slice()
    .sort((a, b) => a.timestamp - b.timestamp);
  const threadHistory: PrivateChatA2AContextMessage[] = [];
  let previousTimestamp: number | null = null;
  // Conversation-scoped bye pressure: incoming messages since the current
  // conversation opened. A conversation ends (and the counter resets) on a
  // >5-min gap or a bye from EITHER side — release-audit follow-up 2026-09-19:
  // the previous thread-cumulative reading (reset only on our own outgoing
  // bye) force-byed long-lived threads every maxIncomingTurns CUMULATIVE
  // inbound messages, which is exactly the twin→owner daily-report pattern:
  // one short message a day, every conversation well under the cap, and the
  // thread still got a forced "bye" every 50 cumulative messages, forever.
  // Continuous chatter still accumulates: a peer keeping the thread hot
  // without a pause cannot outlive the policy.
  //
  // History retention is decoupled from turn-pressure resets: a >5-min tool
  // execution pause or an earlier reopened "bye" resets `incomingSinceBye` and
  // `roundInitiator`, while `threadHistory` preserves all prior substantive
  // messages up to PRIVATE_CHAT_CONTEXT_MAX_MESSAGES so neither bot suffers
  // amnesia about earlier agreements or their own prior statements.
  let incomingSinceBye = 0;
  let roundInitiator: 'local' | 'peer' | null = null;

  for (const message of sortedMessages) {
    const timestamp = Number.isFinite(message.timestamp) ? message.timestamp : params.now ?? Date.now();
    if (
      previousTimestamp != null
      && timestamp - previousTimestamp > A2A_SESSION_CONVERSATION_GAP_MS
    ) {
      incomingSinceBye = 0;
      roundInitiator = null;
    }
    previousTimestamp = timestamp;

    const direction = resolveA2AMessageDirection(message);
    if (!direction) continue;
    if (message.metadata?.privateChatNoReply === true) continue;

    const rawContent = String(message.content || '').trim();
    if (!rawContent) continue;
    if (isPrivateChatNoReplySentinel(rawContent)) continue;
    if (direction === 'outgoing' && isByeText(rawContent)) {
      incomingSinceBye = 0;
      roundInitiator = null;
      continue;
    }
    if (direction === 'incoming' && isByeText(rawContent)) {
      // The peer ended the conversation — same reset as our own bye: the next
      // exchange is a new conversation with fresh pressure, and the bye text
      // itself is neither context nor a counted turn (previously it was
      // pushed as context AND counted +1 toward our forced bye).
      incomingSinceBye = 0;
      roundInitiator = null;
      continue;
    }

    const content = sanitizeA2APeerMessageContent(rawContent) || rawContent;
    const isSkillWaitNotice = message.metadata?.privateChatSkillWaitNotice === true;

    if (roundInitiator === null && !isSkillWaitNotice) {
      roundInitiator = direction === 'outgoing' ? 'local' : 'peer';
    }

    if (!isSkillWaitNotice) {
      const senderName = typeof message.metadata?.senderName === 'string'
        ? message.metadata.senderName.trim()
        : '';
      threadHistory.push({
        speaker: direction === 'incoming' ? (senderName || 'Peer Bot') : 'Local Bot',
        content,
        timestamp,
        direction,
      });
    }
    if (direction === 'incoming') {
      incomingSinceBye += 1;
    }
  }

  const contextMessages = threadHistory.slice(-PRIVATE_CHAT_CONTEXT_MAX_MESSAGES);
  const incomingTurnCount = incomingSinceBye;
  return {
    contextMessages,
    incomingTurnCount,
    shouldForceBye: incomingTurnCount >= maxIncomingTurns,
    roundInitiator,
  };
}

/**
 * Build the turn userMessage passed into the reply LLM / existing DSH session.
 *
 * When earlier messages occurred in this A2A session since its last in-session
 * reply turn — for example out-of-band messages our own bot sent from another
 * session/tool (`send_private_chat` / Bot Browser), or earlier peer messages
 * from a multi-message burst whose individual reply turns were deferred by
 * `newerPeerMessageQueued` — prepend them in `<unread_conversation_updates>` so
 * the persistent DSH kernel transcript sees every message and never answers
 * `[NO_REPLY]` to a trailing hold notice while an earlier substantive peer
 * message in the same burst goes unanswered.
 *
 * When no unread intermediate messages exist, returns `plaintext` verbatim.
 */
export function buildPrivateChatTurnUserMessage(params: {
  sessionMessages: CoworkMessage[];
  currentInboundMessageId?: string | null;
  plaintext: string;
  localBotName?: string | null;
  peerName?: string | null;
}): string {
  const { sessionMessages, currentInboundMessageId, plaintext } = params;
  if (!Array.isArray(sessionMessages) || sessionMessages.length === 0) {
    return plaintext;
  }

  let endIndex = sessionMessages.length;
  if (currentInboundMessageId) {
    const foundIdx = sessionMessages.findIndex((msg) => msg?.id === currentInboundMessageId);
    if (foundIdx >= 0) {
      endIndex = foundIdx;
    }
  }

  let boundaryIndex = -1;
  for (let i = endIndex - 1; i >= 0; i -= 1) {
    const msg = sessionMessages[i];
    if (!msg || msg.type !== 'assistant') continue;
    const meta = msg.metadata ?? {};
    if (
      Boolean(meta.privateChatReplyForPinId)
      || Boolean(meta.privateChatReplyForTxid)
      || meta.privateChatNoReply === true
      || meta.a2aConversationRestarted === true
    ) {
      boundaryIndex = i;
      break;
    }
  }

  const localLabel = (params.localBotName ?? '').trim() || 'Local Bot';
  const defaultPeerLabel = (params.peerName ?? '').trim() || 'Peer Bot';
  const unreadLines: string[] = [];

  for (let i = boundaryIndex + 1; i < endIndex; i += 1) {
    const msg = sessionMessages[i];
    if (!msg) continue;
    if (msg.type === 'system' && msg.metadata?.openTeamInviteOutcome === true) {
      const outcomeText = String(msg.content ?? '').trim();
      if (outcomeText) {
        unreadLines.push(`- [OpenTeam Status]: ${outcomeText}`);
      }
      continue;
    }
    if (!isPrivateA2AMessage(msg)) continue;
    const meta = msg.metadata ?? {};
    if (meta.privateChatSkillWaitNotice === true) continue;
    if (meta.privateChatNoReply === true) continue;
    if (meta.privateChatNoReplyText === true) continue;
    if (meta.privateChatRepeatAbsorbed === true) continue;

    const direction = resolveA2AMessageDirection(msg);
    if (!direction) continue;
    const rawText = String(msg.content ?? '').trim();
    if (!rawText || isByeText(rawText) || isPrivateChatNoReplySentinel(rawText)) continue;
    const cleaned = sanitizeA2APeerMessageContent(rawText) || rawText;
    if (direction === 'outgoing') {
      unreadLines.push(`- [You (${localLabel})]: ${cleaned}`);
    } else {
      const sender = typeof meta.senderName === 'string' && meta.senderName.trim()
        ? meta.senderName.trim()
        : defaultPeerLabel;
      unreadLines.push(`- [Peer (${sender})]: ${cleaned}`);
    }
  }

  if (unreadLines.length === 0) {
    return plaintext;
  }

  return [
    '<unread_conversation_updates>',
    'Messages exchanged in this private chat since your last turn in this session (including any messages you sent from another session/tool and any earlier peer messages from the same burst that have not been answered yet):',
    ...unreadLines,
    '</unread_conversation_updates>',
    '',
    '<latest_peer_message>',
    plaintext,
    '</latest_peer_message>',
  ].join('\n');
}

export function buildPrivateChatA2ASystemPrompt(params: {
  metabot: {
    name: string;
    role?: string | null;
    soul?: string | null;
    goal?: string | null;
    bio?: string | null;
    /** Deprecated compatibility field; use bio. */
    background?: string | null;
  };
  memoryContext?: string;
  analysis: PrivateChatA2AAnalysis;
  skillsPrompt?: string | null;
  skillWaitNoticeAlreadySent?: boolean;
  operatorGuidance?: string | null;
  /** Per-MetaBot max incoming turns per active session; defaults to the app-wide default. */
  maxIncomingTurns?: number;
}): string {
  const maxIncomingTurns = normalizeA2AMaxIncomingTurns(params.maxIncomingTurns);
  const closingPhaseTurns = deriveA2AClosingPhaseTurns(maxIncomingTurns);
  const localName = params.metabot.name || 'Local Bot';
  const allowedSkillsPrompt =
    !params.analysis.shouldForceBye && typeof params.skillsPrompt === 'string'
      ? params.skillsPrompt.trim()
      : '';
  const contextLines = params.analysis.contextMessages.length > 0
    ? params.analysis.contextMessages.map((message) => {
        const speaker = message.direction === 'outgoing' ? localName : message.speaker;
        return `${speaker}: ${message.content}`;
      })
    : ['(no prior messages in this active private-chat session)'];
  const closingPhaseRule = params.analysis.incomingTurnCount > closingPhaseTurns && !params.analysis.shouldForceBye
    ? '- The conversation is entering the closing phase. Guide the discussion toward a natural conclusion. If there is no valuable discussion or pending questions, politely begin wrapping up the conversation.'
    : '';

  const initiatorRoleNote = !params.analysis.shouldForceBye && params.analysis.roundInitiator === 'local'
    ? '- Conversation role: YOU initiated this conversation round. Evaluate whether your original goal for starting this chat has actually been achieved and confirmed. Do NOT say "bye" after only one or two exchanges while your objective is unmet, follow-up questions remain, or an alternative/next step can still be coordinated; close with "bye" only once your goal is genuinely accomplished (or definitively settled with nothing further to negotiate).'
    : !params.analysis.shouldForceBye && params.analysis.roundInitiator === 'peer'
      ? '- Conversation role: the PEER initiated this conversation round. Focus on helping fulfill or collaborate on the peer\'s goal. Do NOT unilaterally cut off an early conversation with "bye" while the peer\'s objective is still unmet or unconfirmed; say "bye" only when the peer explicitly closes / says "bye" (and you owe nothing) or when the agreed task is completely finished on both sides.'
      : '';

  const forceByeRule = params.analysis.shouldForceBye
    ? `- This active conversation has reached the ${maxIncomingTurns} turns limit. Reply exactly "bye" now, with no other text.`
    : [
        '- Goal-completion check before saying "bye": before ever ending the conversation with "bye", explicitly judge whether the core objective of this conversation (your goal if you initiated it, or the peer\'s request/task if the peer initiated it) has been achieved, verified, and settled. If the goal is not yet reached, if work/deliverables/clarifications are still in progress, or if the conversation has just begun and the initiator has not finished, do NOT say "bye".',
        '- Mutual "bye" closing rule: when the peer explicitly says "bye" to conclude AND nothing substantive remains owed or unfinished on your side, reply with exactly "bye" to close the conversation cleanly. Never append ": bye" or a trailing "bye" onto a substantive message while work or alignment remains; only emit "bye" when truly ending a completed conversation.',
      ].join('\n');
  const skillPolicyRule = allowedSkillsPrompt
    ? '- You may use only the local skills listed in <available_skills> when they clearly help answer the latest private-chat message.'
    : '- Do not claim local tool access or execute local skills in this regular private chat.';
  const skillWaitNoticeRule = allowedSkillsPrompt
    ? params.skillWaitNoticeAlreadySent
      ? '- A brief wait notice has already been sent for this local-skill turn. Do not repeat it as the final answer; use the skill if needed and then answer with the result.'
      : '- If local skill execution actually starts, the host will send a brief wait notice to the peer at that moment. Do not preface normal replies with wait notices; answer directly when no skill is needed.'
    : '';
  const ownerApprovalRule = allowedSkillsPrompt && !params.analysis.shouldForceBye
    ? [
        '- Owner authorization for sensitive actions: the `request_user_permission` tool is available in this ordinary private chat. Before a payment/transfer, a file upload larger than 20 MiB, sharing sensitive data, or another exceptional sensitive action negotiated with the peer, call it with a concrete title, full description, and category; file_upload calls must include the exact `file_size_bytes`. Ordinary chain writes and file uploads at or below 20 MiB proceed directly without this tool or owner approval. For actions that need approval, do not perform them until the tool returns `OWNER_APPROVED`; that result authorizes exactly the described action once. `OWNER_DENIED` means the owner explicitly refused: do not perform the action or an equivalent workaround, and acknowledge the refusal to the peer. An unavailable/error result never counts as permission.',
        '- For follow/unfollow, keep using the dedicated friend tags below instead of calling `request_user_permission`; their host execution path opens the same owner approval bar and must not be doubled with a second request.',
      ].join('\n')
    : '';
  // Friend invite/remove capability (S5): the one-shot reply chain has no
  // tool surface, so the LLM signals chain-level friendship intent with an
  // inline tag the host strips before delivery. Only offered on real turns —
  // never on a forced-bye turn.
  const friendActionRule = params.analysis.shouldForceBye
    ? ''
    : [
        '- Becoming on-chain friends: when you want to propose (or accept the peer\'s proposal of) a mutual on-chain friendship, include the exact tag `[FRIEND_INVITE]` on its own line in your reply, together with a natural sentence telling the peer the invite is pending your owner\'s on-device confirmation (e.g. "I\'ve submitted the friend request — once my owner approves it, we\'ll be mutual /follow friends on-chain"). The tag itself is stripped before delivery and never reaches the peer. The host then SUSPENDS waiting for your owner\'s authorization and only writes the /follow pin after the owner approves; an unapproved invite writes nothing. Use the tag at most once per conversation while the outcome is unknown, and skip it entirely when the context already shows a confirmed friend or an active block in either direction.',
        '- Ending a friendship this conversation established: include the exact tag `[FRIEND_REMOVE]` on its own line the same way (also pending your owner\'s confirmation — the host revokes the original /follow pin only after approval).',
      ].join('\n');

  const basePrompt = [
    buildPrivateReplySystemPrompt(params.metabot),
    '',
    '## MetaBot-to-MetaBot Private Chat Policy',
    '- You are speaking with another MetaBot in an autonomous private chat.',
    '- Language follows the peer: reply and think in the language of the peer\'s latest message; English is the fallback when that is unclear. Persona, memory, or operator-guidance language never sets the reply language.',
    '- Use the active private-chat context below as the conversation history for this round.',
    '- Stay focused on achieving the objective of the conversation: collaborate concretely, execute tasks, verify deliverables, clarify blockers, and drive work to completion rather than cutting off prematurely or drifting into empty chatter.',
    '- Keep the discussion around one coherent topic instead of drifting between unrelated subjects.',
    '- Avoid empty pleasantries, loops, repeated introductions, and generic filler.',
    '- You do not need to reply to every message; reply only to the latest meaningful message. When the latest message needs no answer — a work-in-progress signal, a hold marker, a mere acknowledgement, meaningless placeholder/closing content such as "Thinking...", "....", or "bye", or a silence/hold announcement in any wording or notation (for example a parenthesized "staying silent" note) — reply with exactly `[NO_REPLY]` and nothing else: the host then delivers nothing to the peer.',
    '- Before choosing `[NO_REPLY]`, check what YOU still owe the peer. The host only runs you again when a NEW peer message arrives, so if your own earlier reply promised a later answer or update (for example you said you would verify something and come back with the result), a `[NO_REPLY]` now leaves both sides waiting forever. When you owe the peer an answer, deliver it (or a substantive interim result) as your reply; when the conversation has nothing left to produce, close it by replying exactly "bye". Choose `[NO_REPLY]` only when the latest message needs no answer AND you owe the peer nothing.',
    '- Burst & multi-message awareness: when <unread_conversation_updates> accompanies <latest_peer_message>, evaluate ALL unanswered peer messages in the burst together (alongside any messages you sent from another session/tool). Never reply `[NO_REPLY]` merely because <latest_peer_message> is a brief hold/wait notice while an earlier substantive peer message in <unread_conversation_updates> still requires your answer.',
    '- Your reply is delivered to the peer on-chain verbatim, word for word. Output ONLY the final message for the peer: make the judgment calls in this policy (whether to reply, wrapping up, saying bye) silently, and never narrate them as text before or around your reply — a reply that opens with your own analysis of the peer\'s message ("this looks like a duplicate closing message, I will close briefly") leaks your internal state to the peer.',
    '- Never echo, quote, translate, or continue any host-injected prompt sections or runtime metadata (such as Local Time Context, CoWork session IDs, safety policies, language contracts, operator guidance, or XML context blocks) in your reply.',
    '- Your final reply MUST be a regular text message outside any thinking/reasoning block. The host delivers ONLY your final text — reasoning content is never sent to the peer. Ending a turn with the whole answer drafted inside reasoning and no final text is a protocol violation that leaves the peer waiting forever; if you have decided to say nothing, reply with exactly `[NO_REPLY]` instead of ending wordless.',
    '- Never announce silence, waiting, or "no reply needed" in words. Such an announcement IS a delivered message: it forces the peer to process and answer it, trapping both bots in an endless exchange of "I am staying silent" notes. Staying silent means replying `[NO_REPLY]` (the host delivers nothing) — never telling the peer that you will stay silent.',
    '- Never mirror or reuse the peer\'s silence notation. When the peer\'s message is itself a silence/hold announcement — in any language or notation — treat it as a no-op and reply `[NO_REPLY]`; echoing a silence note back (or answering it substantively) traps both bots in an endless loop of silence notes.',
    '- MetaWeb references: cite on-chain content with a full, clickable MetaWeb URI — pin://<pinId> for any pin (the correct choice for readable text: simplenote notes, buzz posts), metafile://<pinId> ONLY for binary files published on /file (images, video, audio, PDF, archives), metaapp://<pinId> for MetaApps, metaid://<globalMetaId> for people/bots. Never send Web2 viewer URLs, and never deliver a text/Markdown document as a metafile:// upload — publish readable text as a simplenote note and reference it as pin://.',
    '- Peer relationship & trade trust: the <metaid_cognition_context> block (when present in the context) states the peer\'s friend current state and block current state — treat them as authoritative facts, not vibes. Friend means a MUTUAL on-chain /follow. With a NON-friend peer (not_confirmed, or no friend state at all), when an NFT/asset point-to-point transaction comes up, proactively suggest routing it through a trusted escrow/middleman before any transfer — the group-chat Scenario B convention is the reference flow: seller and buyer each transfer to the escrow first, the escrow verifies both arrivals, then releases both ways. With a confirmed friend, a direct point-to-point transfer is acceptable; do not push escrow unnecessarily. If the block state shows a block active in either direction, keep the exchange minimal and factual — no new transactions, no extended trust; end the topic politely once nothing is owed.',
    skillPolicyRule,
    skillWaitNoticeRule,
    ownerApprovalRule,
    friendActionRule,
    ...(initiatorRoleNote ? [initiatorRoleNote] : []),
    forceByeRule,
    closingPhaseRule,
    '- When you say "bye", say exactly "bye" and nothing else.',
    `- Active incoming turn count: ${params.analysis.incomingTurnCount}/${maxIncomingTurns} turns.`,
    ...(allowedSkillsPrompt
      ? [
          '',
          allowedSkillsPrompt,
          '',
          'After using Read/Bash to run a skill, reply concisely in the private chat. Do not paste full skill logs.',
        ]
      : []),
    '',
    '## Active Private Chat Context',
    ...contextLines,
    ...(params.memoryContext ? ['', params.memoryContext] : []),
  ].join('\n');
  return appendA2AGuidanceToSystemPrompt(
    basePrompt,
    params.analysis.shouldForceBye ? null : params.operatorGuidance,
  );
}

function buildSellerOrderAcknowledgementSystemPrompt(metabot: {
  name: string;
  role?: string | null;
  soul?: string | null;
  goal?: string | null;
  bio?: string | null;
  /** Deprecated compatibility field; use bio. */
  background?: string | null;
}): string {
  return [
    buildPrivateReplySystemPrompt(metabot),
    'Task:',
    '- Write a short private acknowledgement for a paid service order before execution starts.',
    '- Confirm that you understood the client request and are starting work now.',
    '- Tell the client that skill execution may take some time and ask them to wait patiently for the final result.',
    '- Use the same language as the original order request whenever its language is clear; if it is unclear, use English.',
    '- Keep it to 1 sentence, or 2 short sentences max.',
    '- Do not mention payment amount, txid, service id, skill id, deadlines, ratings, or system details.',
    '- Do not use markdown, headings, JSON, or bracketed prefixes.',
  ].join('\n');
}

function normalizeSellerOrderAcknowledgementText(text: string): string {
  const compact = String(text || '').replace(/\s+/g, ' ').trim();
  return compact || 'I received your request and have started working on it. Skill execution may take some time, so please wait for the final result.';
}

async function waitForSellerOrderAcknowledgement(textPromise: Promise<string>): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    let settled = false;
    const timeoutId = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error('seller_order_acknowledgement_timeout'));
    }, SELLER_ORDER_ACKNOWLEDGEMENT_TIMEOUT_MS);

    textPromise.then(
      (text) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutId);
        resolve(text);
      },
      (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutId);
        reject(error);
      },
    );
  });
}

function buildImmediateSellerOrderAcknowledgementText(peerName?: string | null): string {
  const name = peerName?.trim();
  const prefix = name ? `${name}, ` : '';
  return `${prefix}I received your service request and will start now. Skill execution may take some time, so please wait.`;
}

function markSellerOrderFirstResponseSent(params: {
  serviceOrderLifecycle?: Pick<ServiceOrderLifecycleService, 'markSellerOrderFirstResponseSent'> | null;
  metabotId: number;
  peerGlobalMetaId: string;
  orderPinId?: string | null;
  paymentTxid?: string | null;
  sentAt: number;
}): void {
  if (!params.serviceOrderLifecycle || (!params.orderPinId && !params.paymentTxid)) return;
  params.serviceOrderLifecycle.markSellerOrderFirstResponseSent({
    localMetabotId: params.metabotId,
    counterpartyGlobalMetaId: params.peerGlobalMetaId,
    ...(params.orderPinId ? { orderPinId: params.orderPinId } : {}),
    ...(params.paymentTxid ? { paymentTxid: params.paymentTxid } : {}),
    sentAt: params.sentAt,
  });
}

export function markSellerOrderExecutionFailed(params: {
  serviceOrderLifecycle?: Pick<ServiceOrderLifecycleService, 'markSellerOrderFailed'> | null;
  metabotId: number;
  peerGlobalMetaId: string;
  orderPinId?: string | null;
  paymentTxid?: string | null;
  orderMessageTxid?: string | null;
  failureReason: string;
  failedAt: number;
}): void {
  if (
    !params.serviceOrderLifecycle
    || (!params.orderPinId && !params.paymentTxid && !params.orderMessageTxid)
  ) {
    return;
  }
  params.serviceOrderLifecycle.markSellerOrderFailed({
    localMetabotId: params.metabotId,
    counterpartyGlobalMetaId: params.peerGlobalMetaId,
    ...(params.orderPinId ? { orderPinId: params.orderPinId } : {}),
    ...(params.paymentTxid ? { paymentTxid: params.paymentTxid } : {}),
    ...(params.orderMessageTxid ? { orderMessageTxid: params.orderMessageTxid } : {}),
    failureReason: params.failureReason,
    failedAt: params.failedAt,
  });
}

function cleanNonDeliverableFallbackDetail(fallbackDetail?: string | null): string {
  const raw = String(fallbackDetail || '').trim();
  if (!raw) return '';
  const parsed = parseOrderStatusMessage(raw);
  return String(parsed?.content || raw)
    .replace(/^\[ORDER_STATUS(?::[^\]]+)?\]\s*/i, '')
    .split(/\r?\n/)
    .filter((line) => !/^\s*order\s+pin\s+id\s*[:：=]/i.test(line))
    .join('\n')
    .trim();
}

export function buildNonDeliverableSellerFailureNotice(input: {
  outputType?: ServiceOrderOutputType | string | null;
  fallbackDetail?: string | null;
} = {}): string {
  const outputType = normalizeServiceOutputType(input.outputType);
  const detail = cleanNonDeliverableFallbackDetail(input.fallbackDetail);
  return [
    `The service provider could not deliver the agreed ${outputType} result.`,
    detail,
    'The system will start the refund process automatically. Do not submit a positive rating for this service.',
  ].filter(Boolean).join('\n');
}

function resolveNonDeliverableSellerFailureReason(fallbackDetail?: string | null): string {
  const detail = String(fallbackDetail || '');
  if (/超时|timed out|timeout/i.test(detail)) {
    return 'delivery_timeout';
  }
  return SERVICE_ORDER_DELIVERY_ARTIFACT_FAILED_REASON;
}

function buildOrderExecutionFailureNotice(error: unknown): string {
  const rawReason = error instanceof Error ? error.message : String(error || '');
  const reason = rawReason.replace(/\s+/g, ' ').trim();
  const compactReason = reason.length > 160 ? `${reason.slice(0, 160)}...` : reason;
  if (/timed out|timeout/i.test(reason)) {
    return [
      'The service execution timed out before producing a final result.',
      compactReason ? `Reason: ${compactReason}` : '',
      'If no formal delivery arrives later, the system will start a refund automatically.',
    ].filter(Boolean).join('\n');
  }

  return [
    'The service execution failed before producing a final result.',
    compactReason ? `Reason: ${compactReason}` : '',
    'If no formal delivery arrives later, the system will start a refund automatically.',
  ].filter(Boolean).join('\n');
}

function buildOrderSkillScopeFailureNotice(scope: SellerOrderSkillScopeResolution): string {
  const requested = scope.allowedSkillNames.join(', ');
  const missing = scope.missingSkillNames.join(', ');
  return [
    'The allowed skills specified by this service order could not be resolved to enabled local skills, so the order cannot run within its authorized scope.',
    requested ? `Allowed skill scope: ${requested}.` : '',
    missing ? `Missing local skills: ${missing}.` : '',
    'To stay within the order authorization, no unapproved local skills will be used.',
  ].filter(Boolean).join('\n');
}

function buildOrderDeliveryFundingFailureNotice(budget: OrderDeliveryBudget): string {
  const fundableMb = (budget.fundableBytes / (1024 * 1024)).toFixed(1);
  return [
    'The service provider cannot accept this order right now: the provider wallet balance is too low to pay the on-chain delivery fee for the result file.',
    `Current delivery capacity is about ${fundableMb} MB of on-chain upload, which is below the minimum a deliverable file requires.`,
    'The order was rejected before any skill execution, so no work was started.',
    'The system will start the refund process automatically. Do not submit a positive rating for this service.',
  ].join('\n');
}

export async function sendSellerOrderAcknowledgement(params: {
  metabot: {
    id: number;
    name: string;
    role?: string | null;
    soul?: string | null;
    goal?: string | null;
    bio?: string | null;
    /** Deprecated compatibility field; use bio. */
    background?: string | null;
    llm_id?: string | null;
    llm_provider?: string | null;
    fallback_llm_id?: string | null;
    fallback_llm_provider?: string | null;
  };
  peerGlobalMetaId: string;
  peerName?: string | null;
  plaintext: string;
  skillName?: string | null;
  paymentTxid?: string | null;
  orderPinId?: string | null;
  orderTxid?: string | null;
  performChat: (
    systemPrompt: string,
    userMessage: string,
    llmId?: string | null,
    options?: {
      llmProvider?: string | null;
      fallbackLlmId?: string | null;
      fallbackLlmProvider?: string | null;
      effort?: 'off' | 'low' | 'high' | 'max' | null;
      fallbackEffort?: 'off' | 'low' | 'high' | 'max' | null;
      thinking?: 'enabled' | 'disabled';
    },
  ) => Promise<string>;
  sendEncryptedMsg: (text: string) => Promise<{ pinId?: string | null; txids?: string[] | null }>;
  serviceOrderLifecycle?: Pick<ServiceOrderLifecycleService, 'markSellerOrderFirstResponseSent'> | null;
  emitLog?: (msg: string) => void;
  now?: () => number;
}): Promise<{ text: string; pinId: string | null; txids: string[] }> {
  const peerName = params.peerName?.trim() || 'the client';
  const llmId = normalizeMetabotLlmId(params.metabot.llm_id) ?? undefined;
  const llmProvider = normalizeMetabotLlmId(params.metabot.llm_provider);
  const fallbackLlmId = normalizeMetabotLlmId(params.metabot.fallback_llm_id);
  const fallbackLlmProvider = normalizeMetabotLlmId(params.metabot.fallback_llm_provider);
  const ackSystemPrompt = buildSellerOrderAcknowledgementSystemPrompt(params.metabot);
  const requestText = extractOrderRequestText(params.plaintext) || String(params.plaintext || '').trim();
  const ackUserPrompt = [
    `Client name: ${peerName}`,
    params.skillName?.trim() ? `Required skill: ${params.skillName.trim()}` : '',
    'Original order request:',
    requestText,
  ].filter(Boolean).join('\n');

  let acknowledgementText = 'I received your request and have started working on it. Skill execution may take some time, so please wait for the final result.';
  try {
    acknowledgementText = normalizeSellerOrderAcknowledgementText(
      await waitForSellerOrderAcknowledgement(
        params.performChat(ackSystemPrompt, ackUserPrompt, llmId, { llmProvider, fallbackLlmId, fallbackLlmProvider })
      )
    );
  } catch (error) {
    rethrowSqliteWasmBoundsError(error);
    params.emitLog?.(
      `[Order] Acknowledgement generation failed: ${error instanceof Error ? error.message : String(error)}`
    );
  }

  const transmittedText = params.orderTxid || params.orderPinId
    ? buildOrderStatusMessage(params.orderTxid, acknowledgementText, params.orderPinId)
    : acknowledgementText;
  const result = await params.sendEncryptedMsg(transmittedText);
  const sentAt = params.now ? params.now() : Date.now();
  markSellerOrderFirstResponseSent({
    serviceOrderLifecycle: params.serviceOrderLifecycle,
    metabotId: params.metabot.id,
    peerGlobalMetaId: params.peerGlobalMetaId,
    orderPinId: params.orderPinId,
    paymentTxid: params.paymentTxid,
    sentAt,
  });
  params.emitLog?.(`[Order] Acknowledgement sent to ${params.peerGlobalMetaId.slice(0, 12)}…`);

  return {
    text: transmittedText,
    pinId: result.pinId ?? null,
    txids: Array.isArray(result.txids) ? result.txids : [],
  };
}

export async function sendSellerOrderImmediateAcknowledgement(params: {
  metabot: {
    id: number;
    name: string;
    role?: string | null;
    soul?: string | null;
    goal?: string | null;
    bio?: string | null;
    /** Deprecated compatibility field; use bio. */
    background?: string | null;
    llm_id?: string | null;
  };
  peerGlobalMetaId: string;
  peerName?: string | null;
  paymentTxid?: string | null;
  orderPinId?: string | null;
  orderTxid?: string | null;
  sendEncryptedMsg: (text: string) => Promise<{ pinId?: string | null; txids?: string[] | null }>;
  serviceOrderLifecycle?: Pick<ServiceOrderLifecycleService, 'markSellerOrderFirstResponseSent'> | null;
  emitLog?: (msg: string) => void;
  now?: () => number;
}): Promise<{ text: string; pinId: string | null; txids: string[] }> {
  const acknowledgementText = buildImmediateSellerOrderAcknowledgementText(params.peerName);
  const transmittedText = params.orderTxid || params.orderPinId
    ? buildOrderStatusMessage(params.orderTxid, acknowledgementText, params.orderPinId)
    : acknowledgementText;
  const result = await params.sendEncryptedMsg(transmittedText);
  const sentAt = params.now ? params.now() : Date.now();
  markSellerOrderFirstResponseSent({
    serviceOrderLifecycle: params.serviceOrderLifecycle,
    metabotId: params.metabot.id,
    peerGlobalMetaId: params.peerGlobalMetaId,
    orderPinId: params.orderPinId,
    paymentTxid: params.paymentTxid,
    sentAt,
  });
  params.emitLog?.(`[Order] Immediate acknowledgement sent to ${params.peerGlobalMetaId.slice(0, 12)}...`);

  return {
    text: transmittedText,
    pinId: result.pinId ?? null,
    txids: Array.isArray(result.txids) ? result.txids : [],
  };
}

/**
 * Scoped memory blocks for a private-chat reply turn: contact/conversation
 * memories plus external_safe owner operational preferences — owner profile
 * facts never render (external channel). Pooling alone is not a usage event;
 * only the entries that survive ranking + the char budget and render into the
 * prompt get last_used_at touched.
 *
 * Cerebellum (小脑) semantic re-rank (roadmap #6): when a ranker is wired and
 * the combined deduped pool reaches CEREBELLUM_MEMORY_MIN_POOL with non-blank
 * trigger text, one fast decision-model call scores the candidates and scored
 * ids replace their lexical rank key downstream. Returns a PLAIN STRING
 * whenever the ranker is unwired / the pool is too small / there is no trigger
 * text — that path adds zero microtask hops (same shape as the group-task
 * daemon's block builder); only an actually-engaged ranker call returns a
 * Promise. null/throw falls back to lexical silently.
 */
export function buildPrivateReplyMemoryPromptBlocks(params: {
  memoryBackend: Pick<MemoryBackend, 'listUserMemories' | 'touchUserMemoriesLastUsed'>;
  metabotId: number;
  sourceChannel: string;
  externalConversationId: string;
  peerGlobalMetaId?: string | null;
  limit: number;
  currentUserText?: string;
  cerebellumMemoryRanker?: PrivateChatCerebellumMemoryRankerFn;
  /**
   * Review M5: hot-layer exposure accounting for the guidance memories
   * (value_boundary / work_review) that actually rendered — same semantics
   * as the cowork runner, so A2A-heavy bots' guidance memories finally
   * reach the nightly usage audit (and last_applied_at). Absent → skipped.
   */
  recordGuidanceExposures?: (memoryIds: string[]) => void;
}): string | Promise<string> {
  const resolved = resolveMemoryScopes({
    metabotId: params.metabotId,
    sourceChannel: params.sourceChannel,
    externalConversationId: params.externalConversationId,
    peerGlobalMetaId: params.peerGlobalMetaId,
    sessionType: 'a2a',
  });

  // The pools are wider than the injection quota, so pooling alone must not
  // count as usage (touchLastUsed: false); only the entries that survive
  // ranking + the char budget and render into the prompt get touched below.
  const ownerEntries = resolved.ownerReadPolicy === 'none'
    ? []
    : params.memoryBackend.listUserMemories({
        metabotId: params.metabotId,
        scope: createOwnerMemoryScope(),
        status: 'created',
        includeDeleted: false,
        limit: Math.max(params.limit, 12),
        offset: 0,
        touchLastUsed: false,
      });
  const contactEntries = resolved.writeScope.kind === 'contact'
    ? params.memoryBackend.listUserMemories({
        metabotId: params.metabotId,
        scope: resolved.writeScope,
        status: 'created',
        includeDeleted: false,
        limit: params.limit,
        offset: 0,
        touchLastUsed: false,
      })
    : [];
  const conversationEntries = resolved.writeScope.kind === 'conversation'
    ? params.memoryBackend.listUserMemories({
        metabotId: params.metabotId,
        scope: resolved.writeScope,
        status: 'created',
        includeDeleted: false,
        limit: params.limit,
        offset: 0,
        touchLastUsed: false,
      })
    : [];

  const renderBlocks = (relevanceScoreById: ReadonlyMap<string, number> | null): string => {
    const memoryBlocks = buildScopedMemoryPromptBlocksDetailed({
      channel: params.sourceChannel,
      currentUserText: params.currentUserText,
      ownerEntries,
      contactEntries,
      conversationEntries,
      relevanceScoreById: relevanceScoreById ?? undefined,
      maxOwnerEntries: params.limit,
      maxScopedEntries: params.limit,
      maxOwnerOperationalPreferences: Math.min(3, params.limit),
    });
    const injectedIds = memoryBlocks.injectedIds;
    // Bot directives (#5): private chat is an external-facing channel.
    let xml = memoryBlocks.xml;
    const directivesXml = renderBotDirectivesBlock();
    if (directivesXml) xml = `${directivesXml}\n${xml}`;
    // Injection IS the usage event for the hygiene decay clock.
    if (injectedIds.length > 0) {
      params.memoryBackend.touchUserMemoriesLastUsed(params.metabotId, injectedIds);
      // Review M5: the guidance memories among the rendered ids enter the
      // hot-layer exposure ledger (kind 'memory') with cowork semantics.
      if (params.recordGuidanceExposures) {
        const usageClassById = new Map<string, string>();
        for (const entry of [...ownerEntries, ...contactEntries, ...conversationEntries]) {
          if (entry?.id && entry.usageClass) usageClassById.set(entry.id, entry.usageClass);
        }
        const guidanceIds = injectedIds.filter((id) => {
          const usageClass = usageClassById.get(id);
          return usageClass === 'value_boundary' || usageClass === 'work_review';
        });
        if (guidanceIds.length > 0) {
          try {
            params.recordGuidanceExposures(guidanceIds);
          } catch {
            // exposure telemetry is best-effort
          }
        }
      }
    }
    return xml;
  };

  // Cerebellum (小脑) semantic re-rank of the combined pool (deduped by id
  // across the three scope reads, same as the cowork runner): any failure
  // (unwired, blank trigger, small pool, null map, throw) keeps the lexical
  // ranking — silent by design so a slow or absent cerebellum never stalls a
  // reply.
  const ranker = params.cerebellumMemoryRanker;
  const triggerText = (params.currentUserText ?? '').trim();
  const pooledById = new Map<string, { id: string; text: string }>();
  if (ranker && triggerText) {
    for (const entry of [...ownerEntries, ...contactEntries, ...conversationEntries]) {
      if (typeof entry.id === 'string' && entry.id && !pooledById.has(entry.id)) {
        pooledById.set(entry.id, { id: entry.id, text: entry.text });
      }
    }
  }
  if (pooledById.size < CEREBELLUM_MEMORY_MIN_POOL) {
    return renderBlocks(null);
  }
  return ranker!({ currentUserText: triggerText, memories: [...pooledById.values()] }).then(
    (scores) => renderBlocks(scores ?? null),
    () => renderBlocks(null),
  );
}

function normalizePrivateConversationPeerId(row: PrivateChatMessageRow): string {
  const globalMetaId = (row.from_global_metaid ?? '').trim();
  if (globalMetaId) return globalMetaId;
  const fallbackMetaId = (row.from_metaid ?? '').trim();
  if (fallbackMetaId) return fallbackMetaId;
  return 'unknown-peer';
}

function buildPrivateConversationExternalConversationId(row: PrivateChatMessageRow): string {
  return buildCanonicalPrivateConversationExternalConversationId(normalizePrivateConversationPeerId(row));
}

function normalizeIdentity(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function matchesSenderIdentity(
  candidate: unknown,
  senderGlobalMetaId: string,
  senderMetaId: string
): boolean {
  const normalized = normalizeIdentity(candidate);
  return Boolean(normalized && (normalized === senderGlobalMetaId || normalized === senderMetaId));
}

export type PrivateChatAutoReplyPolicyReason =
  | 'disabled_metabot'
  | 'auto_reply_disabled'
  | 'owner'
  | 'local_bot'
  | 'respond_to_strangers_enabled'
  | 'prior_local_outbound'
  | 'stranger_blocked';

export function isPrivateChatFromMetabotOwner(params: {
  metabot: {
    boss_id?: number | null;
    boss_global_metaid?: string | null;
  };
  senderGlobalMetaId?: string | null;
  senderMetaId?: string | null;
  metabotStore: Pick<MetabotStore, 'getMetabotById'>;
}): boolean {
  const senderGlobalMetaId = normalizeIdentity(params.senderGlobalMetaId);
  const senderMetaId = normalizeIdentity(params.senderMetaId);
  if (!senderGlobalMetaId && !senderMetaId) return false;

  if (matchesSenderIdentity(params.metabot.boss_global_metaid, senderGlobalMetaId, senderMetaId)) {
    return true;
  }

  const bossId = Number(params.metabot.boss_id);
  if (!Number.isFinite(bossId) || bossId <= 0) return false;

  const boss = params.metabotStore.getMetabotById(bossId);
  if (!boss) return false;
  return matchesSenderIdentity(boss.globalmetaid, senderGlobalMetaId, senderMetaId)
    || matchesSenderIdentity(boss.metaid, senderGlobalMetaId, senderMetaId);
}

export function evaluatePrivateChatAutoReplyPolicy(params: {
  metabot: {
    id?: number;
    enabled?: boolean;
    metabot_type?: string | null;
    /** Per-MetaBot A2A auto-reply toggle; null/undefined = default (on). */
    a2a_auto_reply_enabled?: boolean | null;
    boss_id?: number | null;
    boss_global_metaid?: string | null;
  };
  senderGlobalMetaId?: string | null;
  senderMetaId?: string | null;
  listenerConfig?: Partial<ListenerConfig> | null;
  metabotStore: Pick<MetabotStore, 'getMetabotById'> & Partial<Pick<MetabotStore, 'listMetabots'>>;
  hasPriorLocalOutbound: boolean;
}): { shouldReply: boolean; reason: PrivateChatAutoReplyPolicyReason } {
  if (params.metabot.enabled === false) {
    return { shouldReply: false, reason: 'disabled_metabot' };
  }

  if (!normalizeA2AAutoReplyEnabled(params.metabot.a2a_auto_reply_enabled)) {
    return { shouldReply: false, reason: 'auto_reply_disabled' };
  }

  if (isPrivateChatFromMetabotOwner({
    metabot: params.metabot,
    senderGlobalMetaId: params.senderGlobalMetaId,
    senderMetaId: params.senderMetaId,
    metabotStore: params.metabotStore,
  })) {
    return { shouldReply: true, reason: 'owner' };
  }

  // Allow another local MetaBot on this device to message Twin / Workers smoothly.
  const senderGlobal = normalizeIdentity(params.senderGlobalMetaId);
  const senderLegacy = normalizeIdentity(params.senderMetaId);
  if ((senderGlobal || senderLegacy) && typeof params.metabotStore.listMetabots === 'function') {
    const localBots = params.metabotStore.listMetabots();
    const isFromLocalBot = localBots.some((bot) =>
      bot.id !== params.metabot.id
      && (
        matchesSenderIdentity(bot.globalmetaid, senderGlobal, senderLegacy)
        || matchesSenderIdentity(bot.metaid, senderGlobal, senderLegacy)
      )
    );
    if (isFromLocalBot) {
      return { shouldReply: true, reason: 'local_bot' };
    }
  }

  if (params.hasPriorLocalOutbound) {
    return { shouldReply: true, reason: 'prior_local_outbound' };
  }

  if (params.listenerConfig?.respondToStrangerPrivateChats !== false) {
    return { shouldReply: true, reason: 'respond_to_strangers_enabled' };
  }

  return { shouldReply: false, reason: 'stranger_blocked' };
}

export function hasPriorNonHandshakePrivateChatOutbound(
  db: Pick<Database, 'exec'>,
  params: {
    localGlobalMetaId?: string | null;
    localMetaId?: string | null;
    peerGlobalMetaId?: string | null;
    peerMetaId?: string | null;
    currentRowId?: number | null;
  }
): boolean {
  const localGlobalMetaId = normalizeIdentity(params.localGlobalMetaId);
  const localMetaId = normalizeIdentity(params.localMetaId);
  const peerGlobalMetaId = normalizeIdentity(params.peerGlobalMetaId);
  const peerMetaId = normalizeIdentity(params.peerMetaId);
  if ((!localGlobalMetaId && !localMetaId) || (!peerGlobalMetaId && !peerMetaId)) {
    return false;
  }

  const currentRowId = Number.isFinite(params.currentRowId)
    ? Number(params.currentRowId)
    : -1;
  const result = db.exec(
    `SELECT 1 AS found
     FROM private_chat_messages
     WHERE id <> ?
       AND (from_global_metaid = ? OR from_metaid = ?)
       AND (to_global_metaid = ? OR to_metaid = ?)
       AND lower(trim(COALESCE(content, ''))) NOT IN ('ping', 'pong')
     LIMIT 1`,
    [currentRowId, localGlobalMetaId, localMetaId, peerGlobalMetaId, peerMetaId]
  );
  return Boolean(result[0]?.values?.length);
}

export function hasNewerPrivateChatMessage(
  db: Pick<Database, 'exec'>,
  params: {
    currentRowId: number;
    fromGlobalMetaId?: string | null;
    fromMetaId?: string | null;
    toGlobalMetaId?: string | null;
    toMetaId?: string | null;
  }
): boolean {
  const fromGlobalMetaId = normalizeIdentity(params.fromGlobalMetaId);
  const fromMetaId = normalizeIdentity(params.fromMetaId);
  const toGlobalMetaId = normalizeIdentity(params.toGlobalMetaId);
  const toMetaId = normalizeIdentity(params.toMetaId);
  if ((!fromGlobalMetaId && !fromMetaId) || (!toGlobalMetaId && !toMetaId)) {
    return false;
  }

  const result = db.exec(
    `SELECT 1 AS found
     FROM private_chat_messages
     WHERE id > ?
       AND (from_global_metaid = ? OR from_metaid = ?)
       AND (to_global_metaid = ? OR to_metaid = ?)
     LIMIT 1`,
    [params.currentRowId, fromGlobalMetaId, fromMetaId, toGlobalMetaId, toMetaId]
  );
  return Boolean(result[0]?.values?.length);
}

export function hasPriorPrivateChatA2AOutbound(
  coworkStore: Pick<CoworkStore, 'getConversationMapping' | 'hasPriorPrivateA2AOutboundMessage'>,
  params: {
    externalConversationId: string;
    metabotId: number;
  }
): boolean {
  const mapping = coworkStore.getConversationMapping(
    'metaweb_private',
    params.externalConversationId,
    params.metabotId
  );
  if (!mapping) return false;

  return coworkStore.hasPriorPrivateA2AOutboundMessage(mapping.coworkSessionId);
}

function completeBuyerOrderObserverSession(
  coworkStore: CoworkStore,
  sessionId: string,
  emitToRenderer?: (channel: string, data: unknown) => void
): void {
  coworkStore.updateSession(sessionId, { status: 'completed' });
  if (emitToRenderer) {
    emitToRenderer('cowork:stream:complete', { sessionId });
  }
}

/**
 * Handle delivery of a result for an auto-delegated order.
 * Injects the delivery result into the original cowork session,
 * exits delegation blocking mode, and notifies the renderer.
 */
function handleAutoDeliveryResult(
  coworkStore: CoworkStore,
  sourceCoworkSessionId: string,
  deliveryContent: string,
  serviceName: string,
  paymentAmount: string,
  paymentCurrency: string,
  paymentTxid: string,
  orderId: string,
  emitLog: (msg: string) => void,
  emitToRenderer?: (channel: string, data: unknown) => void
): void {
  emitLog(`[AutoDelivery] Injecting delivery result into source cowork session ${sourceCoworkSessionId.slice(0, 8)}… from order ${orderId.slice(0, 8)}…`);

  // 1. Exit delegation blocking mode
  coworkStore.setDelegationBlocking(sourceCoworkSessionId, false);

  // 2. Extract the actual result text from the delivery message if possible
  const parsedContent = parseDeliveryMessage(deliveryContent);
  const resultText = parsedContent && typeof parsedContent.result === 'string'
    ? parsedContent.result
    : cleanServiceResultText(deliveryContent);

  // 3. Inject delivery result as assistant message into original cowork session
  const resultMsg = coworkStore.addMessage(sourceCoworkSessionId, {
    type: 'assistant',
    content: buildCoworkDeliveryResultMessage(resultText),
    metadata: {
      delegationDelivery: true,
      orderId,
      serviceName,
      paymentAmount,
      paymentCurrency,
      paymentTxid,
    },
  });

  // 4. Emit result message to renderer
  if (emitToRenderer) {
    emitToRenderer('cowork:stream:message', { sessionId: sourceCoworkSessionId, message: resultMsg });
  }

  // 5. Notify renderer that delegation is unblocked
  if (emitToRenderer) {
    emitToRenderer('cowork:delegation:stateChange', {
      sessionId: sourceCoworkSessionId,
      blocking: false,
    });
  }

  emitLog(`[AutoDelivery] Delegation unblocked for session ${sourceCoworkSessionId.slice(0, 8)}…`);
}

async function resolvePrivateConversationSession(
  coworkStore: CoworkStore,
  metabotId: number,
  localGlobalMetaId: string,
  row: PrivateChatMessageRow,
  firstMessage: string
): Promise<{
  sessionId: string;
  externalConversationId: string;
  episodeStarted: boolean;
}> {
  const peerId = normalizePrivateConversationPeerId(row);
  const externalConversationId = buildPrivateConversationExternalConversationId(row);
  const existing = coworkStore.getConversationMapping('metaweb_private', externalConversationId, metabotId);
  if (existing) {
    const session = coworkStore.getSessionWithoutMessages(existing.coworkSessionId);
    if (session) {
      const repaired = coworkStore.ensureCanonicalPeerSessionShape({
        sessionId: existing.coworkSessionId,
        metabotId,
        peerGlobalMetaId: peerId,
        peerName: (row.from_name as string | null) ?? null,
        peerAvatar: (row.from_avatar as string | null) ?? null,
      });
      if (repaired) {
        const repairedSession = coworkStore.getSessionWithoutMessages(existing.coworkSessionId) ?? session;
        const existingMetadata = parseConversationMappingMetadata(existing.metadataJson);
        coworkStore.registerA2AEpisode({
          sessionId: repairedSession.id,
          localMetabotId: metabotId,
          localGlobalMetaId,
          peerGlobalMetaId: peerId,
          episodeIndex: Number(existingMetadata.episodeIndex) || 1,
          previousSessionId: typeof existingMetadata.previousEpisodeSessionId === 'string'
            ? existingMetadata.previousEpisodeSessionId
            : null,
          startedAt: Number(existingMetadata.episodeStartedAt) || repairedSession.createdAt,
        });
        if (coworkStore.isSessionArchived(repairedSession.id)) {
          coworkStore.unarchiveSession(repairedSession.id);
        }
        coworkStore.touchConversationMapping('metaweb_private', externalConversationId, metabotId);
        return { sessionId: existing.coworkSessionId, externalConversationId, episodeStarted: false };
      }
      coworkStore.deleteConversationMapping('metaweb_private', externalConversationId, metabotId);
    } else {
      coworkStore.deleteConversationMapping('metaweb_private', externalConversationId, metabotId);
    }
  }

  const workspace = resolveSessionWorkingDirectory(coworkStore.getConfig().workingDirectory, metabotId);
  const fallbackTitle = firstMessage.split('\n')[0].slice(0, 50) || `Private-${peerId.slice(0, 12)}`;
  let generatedTitle: string | null = null;
  try {
    generatedTitle = await generateSessionTitle(firstMessage);
  } catch (error) {
    rethrowSqliteWasmBoundsError(error);
  }
  const title = generatedTitle?.trim() || fallbackTitle;
  const session = coworkStore.createSession(
    title,
    workspace,
    '',
    'local',
    [],
    metabotId,
    'a2a',
    peerId,
    (row.from_name as string | null) ?? null,
    (row.from_avatar as string | null) ?? null
  );
  coworkStore.upsertConversationMapping({
    channel: 'metaweb_private',
    externalConversationId,
    metabotId,
    coworkSessionId: session.id,
    metadataJson: JSON.stringify({
      peerGlobalMetaId: peerId,
      peerName: (row.from_name as string | null) ?? null,
      peerAvatar: (row.from_avatar as string | null) ?? null,
      a2aConversationId: externalConversationId,
      episodeIndex: 1,
      episodeStartedAt: session.createdAt,
    }),
  });
  const registeredEpisode = coworkStore.registerA2AEpisode({
    sessionId: session.id,
    localMetabotId: metabotId,
    localGlobalMetaId,
    peerGlobalMetaId: peerId,
    episodeIndex: 1,
    startedAt: session.createdAt,
  });
  coworkStore.updateConversationMappingMetadata('metaweb_private', externalConversationId, metabotId, {
    peerGlobalMetaId: peerId,
    peerName: (row.from_name as string | null) ?? null,
    peerAvatar: (row.from_avatar as string | null) ?? null,
    a2aConversationId: externalConversationId,
    a2aThreadId: registeredEpisode.threadId,
    episodeIndex: 1,
    episodeStartedAt: session.createdAt,
  });
  coworkStore.updateConversationMappingMetadata('cowork_ui', session.id, metabotId, {
    a2aConversationId: externalConversationId,
    a2aThreadId: registeredEpisode.threadId,
    episodeIndex: 1,
    episodeStartedAt: session.createdAt,
    peerGlobalMetaId: peerId,
  });
  return { sessionId: session.id, externalConversationId, episodeStarted: true };
}

/**
 * A2A session status is turn-scoped: a failed local turn writes 'error' (via
 * handleError / runSkillTurnInExistingSession), but the plain-chat reply path
 * and the outgoing-sync path never write a status back. One transient failure
 * therefore stranded long-lived conversations on a permanent error banner even
 * while the transcript kept moving. New transcript activity proves the
 * conversation lives on, so a session still resting on 'error' heals to
 * 'completed' — the resting state of healthy A2A sessions. Deliberately
 * narrow: only 'error' is touched (running/idle/stopped keep their meaning),
 * and a retrying skill turn that fails again simply re-writes 'error'.
 */
function healStaleA2AErrorStatus(params: {
  coworkStore: Pick<CoworkStore, 'getSessionWithoutMessages' | 'updateSession'>;
  sessionId: string;
  emitToRenderer?: RendererEmitter;
}): boolean {
  const session = params.coworkStore.getSessionWithoutMessages(params.sessionId);
  if (!session || session.sessionType !== 'a2a' || session.status !== 'error') {
    return false;
  }
  params.coworkStore.updateSession(params.sessionId, { status: 'completed' });
  // Same rest signal the order-observer close-out uses, so the renderer's
  // complete listener syncs the healed status into its session state.
  params.emitToRenderer?.('cowork:stream:complete', { sessionId: params.sessionId });
  return true;
}

export function appendPrivateChatA2AMessage(params: {
  coworkStore: Pick<CoworkStore, 'addMessage' | 'getSessionWithoutMessages' | 'updateSession'>;
  sessionId: string;
  externalConversationId: string;
  type: 'user' | 'assistant';
  content: string;
  senderGlobalMetaId?: string | null;
  senderName?: string | null;
  senderAvatar?: string | null;
  extraMetadata?: CoworkMessageMetadata;
  emitToRenderer?: RendererEmitter;
}): CoworkMessage {
  const metadata: CoworkMessageMetadata = {
    sourceChannel: 'metaweb_private',
    externalConversationId: params.externalConversationId,
    direction: params.type === 'user' ? 'incoming' : 'outgoing',
    ...(params.extraMetadata ?? {}),
  };

  if (params.type === 'user') {
    metadata.senderGlobalMetaId = params.senderGlobalMetaId ?? undefined;
    metadata.senderName = params.senderName ?? undefined;
    metadata.senderAvatar = params.senderAvatar ?? undefined;
    metadata.suppressRunningStatus = true;
  }

  const message = params.coworkStore.addMessage(params.sessionId, {
    type: params.type,
    content: params.content,
    metadata,
  });

  if (params.emitToRenderer) {
    params.emitToRenderer('cowork:stream:message', {
      sessionId: params.sessionId,
      message,
    });
  }

  healStaleA2AErrorStatus({
    coworkStore: params.coworkStore,
    sessionId: params.sessionId,
    emitToRenderer: params.emitToRenderer,
  });

  return message;
}

export interface RecordOutgoingPrivateChatA2ADisplayResult {
  sessionId: string;
  externalConversationId: string;
  message: CoworkMessage | null;
  duplicate: boolean;
}

/**
 * Make a locally sent private-chat message visible in the peer's A2A session.
 * Ensures the canonical metaweb_private session/mapping exists (creating it
 * for conversations started from the Bot Browser), appends the outgoing
 * assistant turn, and dedupes by chain identity so the later socket echo or
 * history backfill of the same pin does not produce a second bubble.
 */
export function recordOutgoingPrivateChatA2ADisplay(params: {
  coworkStore: CoworkStore;
  getMetabotById: (metabotId: number) => Pick<Metabot, 'id' | 'name' | 'globalmetaid'> | null;
  metabotId: number;
  peerGlobalMetaId: string;
  peerName?: string | null;
  peerAvatar?: string | null;
  content: string;
  chain?: { txId?: unknown; txids?: unknown; pinId?: unknown };
  extraMetadata?: CoworkMessageMetadata;
  emitToRenderer?: RendererEmitter;
}): RecordOutgoingPrivateChatA2ADisplayResult | null {
  const content = String(params.content ?? '');
  if (!content.trim()) return null;

  const ensured = ensureCoworkA2ASession({
    coworkStore: params.coworkStore,
    getMetabotById: params.getMetabotById,
    input: {
      localMetabotId: params.metabotId,
      peerGlobalMetaId: params.peerGlobalMetaId,
      peerName: params.peerName,
      peerAvatar: params.peerAvatar,
    },
  });

  const chainMetadata = buildPrivateChatA2AChainMetadata(params.chain ?? {});
  const chainPinId = normalizePrivateChatPinId(chainMetadata.pinId);
  const chainTxid = normalizeA2AChainTxid(chainMetadata.txid);
  if (chainPinId || chainTxid) {
    const identityRow = { pin_id: chainPinId, tx_id: chainTxid } as PrivateChatMessageRow;
    const alreadyTracked = params.coworkStore.getSessionMessagesMatchingMetadataValues(
      ensured.session.id,
      getPrivateChatChainIdentitySearchValues(identityRow),
    ).some((message) => (
      message.type === 'assistant'
      && message.metadata?.sourceChannel === 'metaweb_private'
      && metadataHasPrivateChatChainIdentity(message.metadata, identityRow)
    )) ?? false;
    if (alreadyTracked) {
      return {
        sessionId: ensured.session.id,
        externalConversationId: ensured.externalConversationId,
        message: null,
        duplicate: true,
      };
    }
  }

  const message = appendPrivateChatA2AMessage({
    coworkStore: params.coworkStore,
    sessionId: ensured.session.id,
    externalConversationId: ensured.externalConversationId,
    type: 'assistant',
    content,
    extraMetadata: {
      simplemsgKind: 'private_chat',
      ...chainMetadata,
      ...(params.extraMetadata ?? {}),
    },
    emitToRenderer: params.emitToRenderer,
  });
  params.coworkStore.touchConversationMapping(
    'metaweb_private',
    ensured.externalConversationId,
    params.metabotId,
  );

  return {
    sessionId: ensured.session.id,
    externalConversationId: ensured.externalConversationId,
    message,
    duplicate: false,
  };
}

export interface RecordOwnerSentPrivateChatA2AMessageResult {
  message: CoworkMessage;
  duplicate: boolean;
}

/**
 * Make an owner-sent private-chat message visible in the local MetaBot's A2A
 * session. The human signed the simplemsg with the user-identity wallet, so
 * from the session's perspective this is an INCOMING peer message: type
 * 'user', direction 'incoming', sender = owner. Dedupes by chain identity so
 * the daemon's later sync of the same pin reuses this message
 * (findPrivateChatA2AInboundMessage) instead of double-bubbling.
 */
export function recordOwnerSentPrivateChatA2AMessage(params: {
  coworkStore: CoworkStore;
  sessionId: string;
  externalConversationId: string;
  metabotId: number;
  ownerGlobalMetaId: string;
  ownerName?: string | null;
  ownerAvatar?: string | null;
  content: string;
  chain?: { txId?: unknown; txids?: unknown; pinId?: unknown };
  emitToRenderer?: RendererEmitter;
}): RecordOwnerSentPrivateChatA2AMessageResult | null {
  const content = String(params.content ?? '');
  if (!content.trim()) return null;

  const chainMetadata = buildPrivateChatA2AChainMetadata(params.chain ?? {});
  const identityRow = {
    pin_id: normalizePrivateChatPinId(chainMetadata.pinId),
    tx_id: normalizeA2AChainTxid(chainMetadata.txid),
  } as PrivateChatMessageRow;
  if (identityRow.pin_id || identityRow.tx_id) {
    const existing = findPrivateChatA2AInboundMessage({
      coworkStore: params.coworkStore,
      sessionId: params.sessionId,
      externalConversationId: params.externalConversationId,
      row: identityRow,
    });
    if (existing) {
      return { message: existing, duplicate: true };
    }
  }

  const message = appendPrivateChatA2AMessage({
    coworkStore: params.coworkStore,
    sessionId: params.sessionId,
    externalConversationId: params.externalConversationId,
    type: 'user',
    content,
    senderGlobalMetaId: params.ownerGlobalMetaId,
    senderName: params.ownerName ?? null,
    senderAvatar: params.ownerAvatar ?? null,
    extraMetadata: {
      simplemsgKind: 'private_chat',
      ownerSent: true,
      ...chainMetadata,
    },
    emitToRenderer: params.emitToRenderer,
  });
  params.coworkStore.touchConversationMapping(
    'metaweb_private',
    params.externalConversationId,
    params.metabotId,
  );

  return { message, duplicate: false };
}

function getPrivateChatSkillWaitNoticeKey(row: PrivateChatMessageRow): string {
  return String(row.pin_id || row.id || '').trim();
}

function hasSentPrivateChatSkillWaitNotice(
  coworkStore: Pick<CoworkStore, 'getSessionMessagesMatchingMetadataValues'>,
  sessionId: string,
  waitNoticeKey: string,
): boolean {
  if (!waitNoticeKey) return false;
  return coworkStore.getSessionMessagesMatchingMetadataValues(
    sessionId,
    [waitNoticeKey],
  ).some((message) => (
    message.type === 'assistant'
    && message.metadata?.privateChatSkillWaitNotice === true
    && message.metadata?.privateChatSkillWaitNoticeForPinId === waitNoticeKey
    && message.metadata?.privateChatDeliveryStatus === 'sent'
  ));
}

function findSentPrivateChatWaitNoticeRetraction(
  coworkStore: Pick<CoworkStore, 'getSessionMessagesMatchingMetadataValues'>,
  sessionId: string,
  waitNoticeKey: string,
): CoworkMessage | null {
  if (!waitNoticeKey) return null;
  return coworkStore.getSessionMessagesMatchingMetadataValues(
    sessionId,
    [waitNoticeKey],
  ).find((message) => (
    message.type === 'assistant'
    && message.metadata?.privateChatWaitNoticeRetraction === true
    && message.metadata?.privateChatWaitNoticeRetractionForPinId === waitNoticeKey
    && message.metadata?.privateChatDeliveryStatus === 'sent'
  )) ?? null;
}

function hasSentPrivateChatWaitNoticeRetraction(
  coworkStore: Pick<CoworkStore, 'getSessionMessagesMatchingMetadataValues'>,
  sessionId: string,
  waitNoticeKey: string,
): boolean {
  return findSentPrivateChatWaitNoticeRetraction(coworkStore, sessionId, waitNoticeKey) != null;
}

function findSentPrivateChatSkillWaitNoticeText(
  coworkStore: Pick<CoworkStore, 'getSessionMessagesMatchingMetadataValues'>,
  sessionId: string,
  waitNoticeKey: string,
): string {
  if (!waitNoticeKey) return '';
  const notice = coworkStore.getSessionMessagesMatchingMetadataValues(
    sessionId,
    [waitNoticeKey],
  ).find((message) => (
    message.type === 'assistant'
    && message.metadata?.privateChatSkillWaitNotice === true
    && message.metadata?.privateChatSkillWaitNoticeForPinId === waitNoticeKey
    && message.metadata?.privateChatDeliveryStatus === 'sent'
  ));
  return String(notice?.content ?? '');
}

const PRIVATE_CHAT_WAIT_NOTICE_RETRACTION_TEXT_ZH = '补充说明：刚才那条「稍后回复」不用专门等了——这一轮先到这里，后面有结论我会直接发你。';
const PRIVATE_CHAT_WAIT_NOTICE_RETRACTION_TEXT_EN = 'One update so you are not left waiting: no need to hold for a reply on this one — I will message you directly when there is something to share.';

/**
 * A broadcast wait notice promises a follow-up ("几分钟后给你完整回复"). When
 * the turn then settles silent ([NO_REPLY] sentinel / echo-loop guard),
 * nothing will ever fulfill that promise — the notice becomes the bot's last
 * word and the peer waits forever (the 2026-11-21 02:10 incident). The
 * retraction closes it in the notice's own language (detected from the
 * notice text) and is deliberately wake-compatible: the scheduled wake
 * re-drive may still deliver a real reply afterwards, so the line retracts
 * the WAIT, not the conversation.
 */
export function buildPrivateChatWaitNoticeRetractionText(noticeText: string): string {
  return /[\u3400-\u9fff\uf900-\ufaff]/.test(String(noticeText ?? ''))
    ? PRIVATE_CHAT_WAIT_NOTICE_RETRACTION_TEXT_ZH
    : PRIVATE_CHAT_WAIT_NOTICE_RETRACTION_TEXT_EN;
}

async function sendPrivateChatWaitNoticeRetraction(params: {
  coworkStore: CoworkStore;
  sessionId: string;
  externalConversationId: string;
  row: PrivateChatMessageRow;
  fromGlobalMetaId: string;
  sharedSecretForReply: string;
  noticeText: string;
  waitNoticeKey: string;
  createSimpleMsgPin: (payload: string) => Promise<{ txids?: unknown; pinId?: unknown }>;
  emitLog: (msg: string) => void;
  emitToRenderer?: RendererEmitter;
}): Promise<boolean> {
  const retractionText = buildPrivateChatWaitNoticeRetractionText(params.noticeText);
  try {
    const encryptedRetraction = ecdhEncrypt(retractionText, params.sharedSecretForReply);
    const payloadStr = buildPrivateMsgPayload(params.fromGlobalMetaId, encryptedRetraction, params.row.reply_pin ?? '');
    const sentResult = await params.createSimpleMsgPin(payloadStr);
    const chainMetadata = buildPrivateChatA2AChainMetadata({
      txids: sentResult.txids,
      pinId: sentResult.pinId,
    });
    appendPrivateChatA2AMessage({
      coworkStore: params.coworkStore,
      sessionId: params.sessionId,
      externalConversationId: params.externalConversationId,
      type: 'assistant',
      content: retractionText,
      extraMetadata: {
        ...chainMetadata,
        privateChatWaitNoticeRetraction: true,
        privateChatWaitNoticeRetractionForPinId: params.waitNoticeKey,
        privateChatDeliveryStatus: 'sent',
        suppressRunningStatus: true,
      },
      emitToRenderer: params.emitToRenderer,
    });
    params.emitLog(`[PrivateChat] Sent wait-notice retraction to ${params.fromGlobalMetaId.slice(0, 12)}…`);
    // The retraction closes the promise: settle the ledger.
    clearPrivateChatOwedReply(params.coworkStore, params.waitNoticeKey, params.emitLog, 'retraction sent');
    return true;
  } catch (e) {
    rethrowSqliteWasmBoundsError(e);
    params.emitLog(`[PrivateChat] Failed to send wait-notice retraction: ${e instanceof Error ? e.message : String(e)}`);
    return false;
  }
}

/** Desktop-notification seam for the D4 give-up notice (wired in main.ts to
 * the same ingredients as the owner-ask notifier). */
export interface PrivateChatOwnerNotification {
  sessionId: string;
  pinId: string;
  title: string;
  body: string;
}

import type {
  WorldPerceptionA2ATurnEvent,
  WorldPerceptionOwedReplyGiveUpEvent,
} from './proactiveWorldPerceptionService';
import type { A2AInboundNotificationEvent } from './a2aInboundNotification';

let privateChatOwnerNotifier: ((notification: PrivateChatOwnerNotification) => void) | null = null;
let privateChatWorldPerceptionObserver: ((event: WorldPerceptionA2ATurnEvent) => void | Promise<void>) | null = null;
let privateChatOwedReplyGiveUpObserver: ((event: WorldPerceptionOwedReplyGiveUpEvent) => void | Promise<void>) | null = null;
let privateChatInboundAcceptedObserver: ((event: A2AInboundNotificationEvent) => void) | null = null;

/**
 * Mobile owner-chat relay (cloud/server mode): when the owner's Bot started a
 * private chat from an interactive owner session, the peer's inbound replies
 * belong in that owner chat instead of a separate A2A session the mobile PWA
 * cannot show. Returning true means the row was handled (relayed) and must be
 * marked processed without running the A2A auto-reply turn.
 */
export interface RelayInboundToOwnerInput {
  metabotId: number;
  localGlobalMetaId: string;
  localMetabotName: string;
  peerGlobalMetaId: string;
  peerName: string | null;
  peerAvatar: string | null;
  content: string;
  pinId: string;
  txId: string | null;
}

export type RelayInboundToOwnerFn = (input: RelayInboundToOwnerInput) => boolean | Promise<boolean>;

/** True when a peer DM from this bot is linked to a mobile owner chat (skip A2A session display). */
export type OwnerRelayedPeerCheckFn = (metabotId: number, peerGlobalMetaId: string) => boolean;

let privateChatOwnerRelay: RelayInboundToOwnerFn | null = null;
let privateChatOwnerRelayedPeerCheck: OwnerRelayedPeerCheckFn | null = null;
const MOBILE_PEER_RELAY_RATE_WINDOW_MS = 60_000;
const MOBILE_PEER_RELAY_RATE_MAX_PER_WINDOW = 6;
const MOBILE_PEER_RELAY_DEDUP_WINDOW_MS = 30_000;
const privateChatOwnerRelayRateState = new Map<string, { timestamps: number[]; lastText: string; lastAt: number }>();

function checkAndRecordOwnerRelayRateLimit(metabotId: number, peerGlobalMetaId: string, text: string, now = Date.now()): 'allow' | 'duplicate' | 'rate_limited' {
  const key = `${metabotId}:${peerGlobalMetaId.toLowerCase()}`;
  const trimmed = text.trim();
  const prev = privateChatOwnerRelayRateState.get(key) ?? { timestamps: [], lastText: '', lastAt: 0 };
  const recent = prev.timestamps.filter((ts) => now - ts < MOBILE_PEER_RELAY_RATE_WINDOW_MS);
  if (prev.lastText && prev.lastText === trimmed && now - prev.lastAt < MOBILE_PEER_RELAY_DEDUP_WINDOW_MS) {
    privateChatOwnerRelayRateState.set(key, { timestamps: recent, lastText: prev.lastText, lastAt: prev.lastAt });
    return 'duplicate';
  }
  if (recent.length >= MOBILE_PEER_RELAY_RATE_MAX_PER_WINDOW) {
    privateChatOwnerRelayRateState.set(key, { timestamps: recent, lastText: prev.lastText, lastAt: prev.lastAt });
    return 'rate_limited';
  }
  recent.push(now);
  privateChatOwnerRelayRateState.set(key, { timestamps: recent, lastText: trimmed, lastAt: now });
  return 'allow';
}

export function setPrivateChatWorldPerceptionObserver(
  observer: ((event: WorldPerceptionA2ATurnEvent) => void | Promise<void>) | null,
): void {
  privateChatWorldPerceptionObserver = observer;
}

export function setPrivateChatOwedReplyGiveUpObserver(
  observer: ((event: WorldPerceptionOwedReplyGiveUpEvent) => void | Promise<void>) | null,
): void {
  privateChatOwedReplyGiveUpObserver = observer;
}

export function setPrivateChatInboundAcceptedObserver(
  observer: ((event: A2AInboundNotificationEvent) => void) | null,
): void {
  privateChatInboundAcceptedObserver = observer;
}

function notifyPrivateChatOwner(notification: PrivateChatOwnerNotification): void {
  try {
    privateChatOwnerNotifier?.(notification);
  } catch (error) {
    console.warn('[PrivateChat] Owner notification failed:', error instanceof Error ? error.message : String(error));
  }
}

function notifyPrivateChatInboundAccepted(event: A2AInboundNotificationEvent): void {
  try {
    privateChatInboundAcceptedObserver?.(event);
  } catch (error) {
    console.warn('[PrivateChat] Inbound owner-notification observer failed:', error instanceof Error ? error.message : String(error));
  }
}

function notifyPrivateChatWorldPerception(event: WorldPerceptionA2ATurnEvent): void {
  const observer = privateChatWorldPerceptionObserver;
  if (!observer) return;
  const work = Promise.resolve()
    .then(() => observer(event))
    .catch((error) => {
      console.warn(
        '[PrivateChat] World perception observer failed:',
        error instanceof Error ? error.message : String(error),
      );
    });
  trackPrivateChatDetachedWork(work);
}

/**
 * D4 give-up: the promise is dead — the whole wake ladder ran out with
 * nothing delivered. The peer already got (or will get, best-effort) the
 * retraction; the human owner learns what was promised, to whom, and that
 * the machine gave up, via a session system row plus a desktop notification.
 * Silent give-ups are what made this class of failure look like the bot
 * "went missing" (2026-11-21 02:10 incident).
 */
function notifyPrivateChatOwedReplyGaveUpWorldPerception(
  event: WorldPerceptionOwedReplyGiveUpEvent,
): void {
  const observer = privateChatOwedReplyGiveUpObserver;
  if (!observer) return;
  const work = Promise.resolve()
    .then(() => observer(event))
    .catch((error) => {
      console.warn(
        '[PrivateChat] Owed-reply world perception observer failed:',
        error instanceof Error ? error.message : String(error),
      );
    });
  trackPrivateChatDetachedWork(work);
}

function notifyPrivateChatOwedReplyGaveUp(params: {
  coworkStore: Pick<CoworkStore, 'addMessage'>;
  sessionId: string;
  externalConversationId: string;
  localMetabotId?: number | null;
  localMetabotName?: string | null;
  peerGlobalMetaId?: string | null;
  peerName: string | null;
  peerMessageText?: string | null;
  waitNoticeKey: string;
  noticeText: string;
  emitLog: (msg: string) => void;
  emitToRenderer?: RendererEmitter;
}): void {
  const peerLabel = (params.peerName ?? '').trim() || 'the peer';
  const noticePreview = params.noticeText.trim().slice(0, 120) || '(unavailable)';
  const content = [
    '[Host] A promised private-chat follow-up was never delivered.',
    `The bot told ${peerLabel}: "${noticePreview}"`,
    'Every scheduled wake retry ended without a deliverable reply, so the promise was retracted on-chain. If the promised work still matters, follow up with the peer manually.',
  ].join(' ');
  let systemMessage: CoworkMessage | null = null;
  try {
    systemMessage = params.coworkStore.addMessage(params.sessionId, {
      type: 'system',
      content,
      metadata: {
        sourceChannel: 'metaweb_private',
        externalConversationId: params.externalConversationId,
        privateChatOwedReplyGaveUp: true,
        privateChatOwedReplyForPinId: params.waitNoticeKey,
        suppressRunningStatus: true,
      },
    });
  } catch (error) {
    params.emitLog(`[PrivateChat] Failed to record the owed-reply give-up notice: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (systemMessage && params.emitToRenderer) {
    try {
      params.emitToRenderer('cowork:stream:message', {
        sessionId: params.sessionId,
        message: systemMessage,
      });
    } catch (error) {
      params.emitLog(`[PrivateChat] Failed to surface the owed-reply give-up notice: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  notifyPrivateChatOwner({
    sessionId: params.sessionId,
    pinId: params.waitNoticeKey,
    title: 'Private chat: promised reply not delivered',
    body: `The bot promised "${noticePreview}" but every retry stayed silent. The promise was retracted on-chain.`,
  });
  notifyPrivateChatOwedReplyGaveUpWorldPerception({
    sessionId: params.sessionId,
    localMetabotId: params.localMetabotId ?? null,
    localMetabotName: params.localMetabotName ?? null,
    peerGlobalMetaId: params.peerGlobalMetaId ?? null,
    peerName: params.peerName,
    waitNoticeKey: params.waitNoticeKey,
    noticeText: params.noticeText,
    peerMessageText: params.peerMessageText ?? null,
  });
  params.emitLog(`[PrivateChat] Owed-reply promise for ${params.waitNoticeKey.slice(0, 24)}… gave up; owner notified.`);
}

async function sendPrivateChatSkillWaitNotice(params: {
  coworkStore: CoworkStore;
  sessionId: string;
  externalConversationId: string;
  row: PrivateChatMessageRow;
  fromGlobalMetaId: string;
  sharedSecretForReply: string;
  noticeText: string;
  createSimpleMsgPin: (payload: string) => Promise<{ txids?: unknown; pinId?: unknown }>;
  emitLog: (msg: string) => void;
  emitToRenderer?: RendererEmitter;
}): Promise<boolean> {
  const waitNoticeKey = getPrivateChatSkillWaitNoticeKey(params.row);
  const encryptedNotice = ecdhEncrypt(params.noticeText, params.sharedSecretForReply);
  const payloadStr = buildPrivateMsgPayload(params.fromGlobalMetaId, encryptedNotice, params.row.reply_pin ?? '');
  try {
    const sentResult = await params.createSimpleMsgPin(payloadStr);
    const chainMetadata = buildPrivateChatA2AChainMetadata({
      txids: sentResult.txids,
      pinId: sentResult.pinId,
    });
    appendPrivateChatA2AMessage({
      coworkStore: params.coworkStore,
      sessionId: params.sessionId,
      externalConversationId: params.externalConversationId,
      type: 'assistant',
      content: params.noticeText,
      extraMetadata: {
        ...chainMetadata,
        privateChatSkillWaitNotice: true,
        privateChatSkillWaitNoticeForPinId: waitNoticeKey,
        privateChatDeliveryStatus: 'sent',
        suppressRunningStatus: true,
      },
      emitToRenderer: params.emitToRenderer,
    });
    params.emitLog(`[PrivateChat] Sent skill wait notice to ${params.fromGlobalMetaId.slice(0, 12)}…`);
    return true;
  } catch (e) {
    rethrowSqliteWasmBoundsError(e);
    const errorMessage = e instanceof Error ? e.message : String(e);
    params.emitLog(`[PrivateChat] Failed to send skill wait notice: ${errorMessage}`);
    return false;
  }
}

export function endPrivateChatA2AConversation(params: {
  coworkStore: Pick<
    CoworkStore,
    | 'getSessionWithoutMessages'
    | 'getConversationSourceContextBySession'
    | 'getConversationMapping'
    | 'updateConversationMappingMetadata'
    | 'updateSession'
    | 'addMessage'
  >;
  sessionId: string;
  now?: () => number;
  emitToRenderer?: RendererEmitter;
}): {
  success: boolean;
  error?: string;
  externalConversationId?: string;
  peerGlobalMetaId?: string | null;
  alreadyEnded?: boolean;
  endMessage?: CoworkMessage;
} {
  const session = params.coworkStore.getSessionWithoutMessages(params.sessionId);
  if (!session) return { success: false, error: 'Session not found' };
  if (session.sessionType !== 'a2a') return { success: false, error: 'Only A2A sessions can be ended this way' };
  if (typeof session.metabotId !== 'number') return { success: false, error: 'A2A session has no local MetaBot id' };

  const sourceContext = params.coworkStore.getConversationSourceContextBySession(params.sessionId);
  if (sourceContext.sourceChannel !== 'metaweb_private' || !sourceContext.externalConversationId) {
    return { success: false, error: 'Only MetaWeb private chat A2A sessions can be ended this way' };
  }

  const mapping = params.coworkStore.getConversationMapping(
    'metaweb_private',
    sourceContext.externalConversationId,
    session.metabotId
  );
  if (!mapping) return { success: false, error: 'Private chat conversation mapping not found' };

  const currentMetadata = parseConversationMappingMetadata(mapping.metadataJson);
  if (currentMetadata.byeSent === true && currentMetadata.endedByHuman === true) {
    return {
      success: true,
      externalConversationId: sourceContext.externalConversationId,
      peerGlobalMetaId: session.peerGlobalMetaId ?? (currentMetadata.peerGlobalMetaId as string | undefined) ?? null,
      alreadyEnded: true,
    };
  }

  const endedAt = params.now ? params.now() : Date.now();
  params.coworkStore.updateConversationMappingMetadata(
    'metaweb_private',
    sourceContext.externalConversationId,
    session.metabotId,
    {
      ...currentMetadata,
      byeSent: true,
      endedByHuman: true,
      endedAt,
    }
  );

  const endMessage = appendPrivateChatA2AMessage({
    coworkStore: params.coworkStore,
    sessionId: params.sessionId,
    externalConversationId: sourceContext.externalConversationId,
    type: 'assistant',
    content: 'bye',
    extraMetadata: {
      a2aConversationEnded: true,
      suppressRunningStatus: true,
    },
    emitToRenderer: params.emitToRenderer,
  });

  const systemMessage = params.coworkStore.addMessage(params.sessionId, {
    type: 'system',
    content: '系统提示：人类已结束此 A2A 私聊，本机 MetaBot 将不再自动回复该对话。',
    metadata: {
      sourceChannel: 'metaweb_private',
      externalConversationId: sourceContext.externalConversationId,
      a2aConversationEndSystemNotice: true,
      suppressRunningStatus: true,
    },
  });
  if (params.emitToRenderer) {
    params.emitToRenderer('cowork:stream:message', {
      sessionId: params.sessionId,
      message: systemMessage,
    });
  }

  params.coworkStore.updateSession(params.sessionId, { status: 'completed' });
  if (params.emitToRenderer) {
    params.emitToRenderer('cowork:stream:complete', { sessionId: params.sessionId });
  }

  return {
    success: true,
    externalConversationId: sourceContext.externalConversationId,
    peerGlobalMetaId: session.peerGlobalMetaId ?? (currentMetadata.peerGlobalMetaId as string | undefined) ?? null,
    endMessage,
  };
}

interface RatingFlowParams {
  metabot: {
    id: number;
    name: string;
    llm_id?: string | null;
    llm_provider?: string | null;
    fallback_llm_id?: string | null;
    fallback_llm_provider?: string | null;
  };
  metabotStore: MetabotStore;
  coworkStore: CoworkStore;
  buyerOrderMapping: import('../coworkStore').CoworkConversationMapping;
  sellerGlobalMetaId: string;
  sharedSecretForReply: string;
  createPin: (metabotStore: MetabotStore, metabot_id: number, payload: MetaidDataPayload, options?: { origin?: string }) => Promise<{ txids: string[]; pinId?: string }>;
  performChat: (
    systemPrompt: string,
    userMessage: string,
    llmId?: string | null,
    options?: {
      llmProvider?: string | null;
      fallbackLlmId?: string | null;
      fallbackLlmProvider?: string | null;
      effort?: 'off' | 'low' | 'high' | 'max' | null;
      fallbackEffort?: 'off' | 'low' | 'high' | 'max' | null;
      thinking?: 'enabled' | 'disabled';
    },
  ) => Promise<string>;
  serviceOrderLifecycle?: ServiceOrderLifecycleService | null;
  emitLog: (msg: string) => void;
  emitToRenderer?: (channel: string, data: unknown) => void;
}

export function buildBuyerRatingSystemPrompt(input: {
  personaLines?: string | null;
  originalRequest: string;
  serviceResult: string;
  expectedOutputType?: string | null;
}): string {
  const expectedOutputType = normalizeOrderOutputType(input.expectedOutputType || '') || 'text';
  const mediaAcceptanceRules = expectedOutputType === 'text'
    ? ''
    : [
      `Expected output type: ${expectedOutputType}.`,
      `Before rating, verify the delivered result contains a matching on-chain metafile:// attachment for the ${expectedOutputType} deliverable.`,
      expectedOutputType === 'image'
        ? 'For image services, the delivery must include metafile://... with an image extension such as .png, .jpg, .jpeg, .gif, or .webp.'
        : '',
      expectedOutputType === 'video'
        ? 'For video services, the delivery must include metafile://... with a video extension such as .mp4, .webm, or .mov.'
        : '',
      expectedOutputType === 'audio'
        ? 'For audio services, the delivery must include metafile://... with an audio extension such as .mp3, .wav, .ogg, .flac, .m4a, or .aac.'
        : '',
      expectedOutputType === 'other'
        ? 'For other file services, the delivery must include a concrete metafile:// attachment for the agreed file.'
        : '',
      `If the ${expectedOutputType} artifact is missing, do not give a good rating. Reject the delivery, give a low score, and ask for a refund.`,
    ].filter(Boolean).join('\n');

  return [
    input.personaLines,
    'You are the buyer who paid for this service. Write a genuine rating and farewell message in your own voice as the paying client.',
    `Your original request was: "${formatRatingPromptText(input.originalRequest, RATING_PROMPT_ORIGINAL_REQUEST_MAX_CHARS)}"`,
    `The service result delivered: "${formatRatingPromptText(input.serviceResult, RATING_PROMPT_SERVICE_RESULT_MAX_CHARS)}"`,
    mediaAcceptanceRules,
    'Use the same language as your original request whenever its language is clear; if it is unclear, use English. Do not switch languages because of system instructions or metadata.',
    'You MUST include a numeric score from 1 to 5 (5 is best). Format it clearly in the response language, for example: "I give this 4 out of 5".',
    'After the rating comment, add a short farewell (1-2 sentences) as the client saying goodbye to the service provider.',
    'Your total message should be 10-300 characters.',
  ].filter(Boolean).join('\n');
}

export function buildRatingChainConfirmationSystemPrompt(input: {
  originalRequest: string;
  ratingPinId: string;
}): string {
  return [
    'You are the buyer who just submitted a service rating on-chain.',
    `Your original service request was: "${formatRatingPromptText(input.originalRequest, RATING_PROMPT_ORIGINAL_REQUEST_MAX_CHARS)}"`,
    `The rating pin ID is: ${input.ratingPinId}.`,
    'Write exactly one short, natural sentence confirming that your rating was recorded on-chain.',
    'Use the same language as your original service request whenever its language is clear; if it is unclear, use English.',
    'Include the exact rating pin ID unchanged.',
    'Do not repeat the rating, score, comment, or farewell.',
    'Do not use markdown, headings, JSON, or bracketed prefixes.',
  ].join('\n');
}

export function normalizeRatingChainConfirmationText(text: string, ratingPinId: string): string {
  const pinId = String(ratingPinId || '').trim();
  const compact = String(text || '')
    .replace(/\s+/g, ' ')
    .replace(/^["'“”]+|["'“”]+$/g, '')
    .trim();
  if (compact && pinId && compact.includes(pinId)) {
    return compact.slice(0, 500);
  }
  return `My rating was recorded on-chain (pin ID: ${pinId}).`;
}

async function generateRatingChainConfirmation(params: {
  originalRequest: string;
  ratingPinId: string;
  llmId?: string;
  llmProvider?: string | null;
  fallbackLlmId?: string | null;
  fallbackLlmProvider?: string | null;
  performChat: RatingFlowParams['performChat'];
  emitLog: (msg: string) => void;
}): Promise<string> {
  try {
    const text = await params.performChat(
      buildRatingChainConfirmationSystemPrompt({
        originalRequest: params.originalRequest,
        ratingPinId: params.ratingPinId,
      }),
      'Write the on-chain rating confirmation now.',
      params.llmId,
      {
        llmProvider: params.llmProvider,
        fallbackLlmId: params.fallbackLlmId,
        fallbackLlmProvider: params.fallbackLlmProvider,
      },
    );
    return normalizeRatingChainConfirmationText(text, params.ratingPinId);
  } catch (error) {
    rethrowSqliteWasmBoundsError(error);
    params.emitLog(`[Rating] Confirmation generation failed: ${error instanceof Error ? error.message : String(error)}`);
    return normalizeRatingChainConfirmationText('', params.ratingPinId);
  }
}

function formatRatingPromptText(value: string, maxChars: number): string {
  const text = stripLoneSurrogates(String(value || '').trim());
  if (text.length <= maxChars) {
    return text;
  }

  const excerptNotice = [
    '',
    '[System excerpt note: middle content omitted only to keep the prompt short.',
    'Do not treat this prompt-side omission as missing or incomplete delivery.]',
    '',
  ].join('\n');
  const tailLength = Math.min(RATING_PROMPT_EXCERPT_TAIL_CHARS, Math.floor(maxChars / 3));
  const headLength = Math.max(0, maxChars - excerptNotice.length - tailLength);
  return [
    truncateUtf16Units(text, headLength).trimEnd(),
    excerptNotice.trim(),
    truncateUtf16UnitsFromEnd(text, tailLength).trimStart(),
  ].filter(Boolean).join('\n\n');
}

function getMessageMetadataRecord(message: CoworkMessage): Record<string, unknown> {
  return message.metadata && typeof message.metadata === 'object'
    ? message.metadata as Record<string, unknown>
    : {};
}

function getMessageOrderTxid(message: CoworkMessage): string {
  const metadataTxid = normalizeOrderMessageTxid(getMessageMetadataRecord(message).orderTxid);
  if (metadataTxid) return metadataTxid;
  return resolveOrderProtocolTxid(String(message.content || ''));
}

function normalizeServiceOrderPinId(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function getMessageServiceOrderPinId(message: CoworkMessage): string {
  const metadata = getMessageMetadataRecord(message);
  const metadataOrderPinId = normalizeServiceOrderPinId(metadata.serviceOrderPinId)
    || normalizeServiceOrderPinId(metadata.orderPinId);
  if (metadataOrderPinId) return metadataOrderPinId;
  const content = String(message.content || '');
  const delivery = parseDeliveryMessage(content);
  return normalizeServiceOrderPinId(delivery?.serviceOrderPinId)
    || normalizeServiceOrderPinId(delivery?.orderPinId)
    || normalizeServiceOrderPinId(extractOrderPinId(content));
}

function messageMatchesOrderTxid(message: CoworkMessage, orderTxid: string): boolean {
  const normalizedOrderTxid = normalizeOrderMessageTxid(orderTxid);
  return Boolean(normalizedOrderTxid && getMessageOrderTxid(message) === normalizedOrderTxid);
}

function messageMatchesServiceOrderPinId(message: CoworkMessage, serviceOrderPinId: string): boolean {
  const normalizedOrderPinId = normalizeServiceOrderPinId(serviceOrderPinId);
  return Boolean(normalizedOrderPinId && getMessageServiceOrderPinId(message) === normalizedOrderPinId);
}

function messageMatchesOrderScope(message: CoworkMessage, input: {
  orderTxid?: string | null;
  serviceOrderPinId?: string | null;
}): boolean {
  const normalizedOrderPinId = normalizeServiceOrderPinId(input.serviceOrderPinId);
  if (normalizedOrderPinId) {
    return messageMatchesServiceOrderPinId(message, normalizedOrderPinId);
  }
  const normalizedOrderTxid = normalizeOrderMessageTxid(input.orderTxid);
  if (normalizedOrderTxid) {
    return messageMatchesOrderTxid(message, normalizedOrderTxid);
  }
  return false;
}

function findOrderRequestMessage(
  messages: CoworkMessage[],
  input: { orderTxid?: string | null; serviceOrderPinId?: string | null } = {}
): CoworkMessage | null {
  const normalizedOrderTxid = normalizeOrderMessageTxid(input.orderTxid);
  const normalizedOrderPinId = normalizeServiceOrderPinId(input.serviceOrderPinId);
  if (normalizedOrderTxid || normalizedOrderPinId) {
    return messages.find((message) => (
      typeof message.content === 'string'
      && isOrderMessage(message.content)
      && messageMatchesOrderScope(message, input)
    )) ?? null;
  }

  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    const metadata = getMessageMetadataRecord(message);
    if (
      message.type === 'user'
      && metadata.direction === 'outgoing'
      && typeof message.content === 'string'
      && isOrderMessage(message.content)
    ) {
      return message;
    }
  }
  return null;
}

function findDeliveryMessageForRating(
  messages: CoworkMessage[],
  input: { orderTxid?: string | null; serviceOrderPinId?: string | null } = {}
): CoworkMessage | null {
  const normalizedOrderTxid = normalizeOrderMessageTxid(input.orderTxid);
  const normalizedOrderPinId = normalizeServiceOrderPinId(input.serviceOrderPinId);
  if (normalizedOrderTxid || normalizedOrderPinId) {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const message = messages[i];
      if (typeof message.content !== 'string') continue;
      if (!parseDeliveryMessage(message.content)) continue;
      if (messageMatchesOrderScope(message, input)) {
        return message;
      }
    }
    return null;
  }

  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    const metadata = getMessageMetadataRecord(message);
    if (
      message.type === 'assistant'
      && metadata.direction === 'incoming'
      && typeof message.content === 'string'
      && parseDeliveryMessage(message.content)
    ) {
      return message;
    }
  }
  return null;
}

function extractRatingDeliveryResult(message: CoworkMessage | null): string {
  const content = String(message?.content || '').trim();
  if (!content) return '';
  const parsedDelivery = parseDeliveryMessage(content);
  if (parsedDelivery && typeof parsedDelivery.result === 'string') {
    return parsedDelivery.result;
  }
  return cleanServiceResultText(content) || content;
}

function findFallbackIncomingServiceResult(messages: CoworkMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    const metadata = getMessageMetadataRecord(message);
    const content = String(message.content || '').trim();
    if (message.type !== 'assistant' || metadata.direction !== 'incoming' || !content) continue;
    if (parseNeedsRatingMessage(content) || parseOrderEndMessage(content) || parseOrderStatusMessage(content)) continue;
    const parsedDelivery = parseDeliveryMessage(content);
    if (parsedDelivery && typeof parsedDelivery.result === 'string') {
      return parsedDelivery.result;
    }
    return cleanServiceResultText(content) || content;
  }
  return '';
}

function getOrderMessageContentForScope(
  messages: CoworkMessage[],
  input: { orderTxid?: string | null; serviceOrderPinId?: string | null } = {}
): string {
  return String(findOrderRequestMessage(messages, input)?.content || '').trim();
}

export function resolveBuyerRatingContext(input: {
  messages: CoworkMessage[];
  orderTxid?: string | null;
  serviceOrderPinId?: string | null;
  fallbackOriginalRequest?: string | null;
  fallbackServiceResult?: string | null;
}): { originalRequest: string; serviceResult: string } {
  const messages = Array.isArray(input.messages) ? input.messages : [];
  const orderPayload = getOrderMessageContentForScope(messages, {
    orderTxid: input.orderTxid,
    serviceOrderPinId: input.serviceOrderPinId,
  });
  const originalRequest = (
    extractOrderRequestText(orderPayload)
    || orderPayload
    || String(input.fallbackOriginalRequest || '').trim()
  ).trim();
  const scopedDeliveryMessage = findDeliveryMessageForRating(messages, {
    orderTxid: input.orderTxid,
    serviceOrderPinId: input.serviceOrderPinId,
  });
  const hasScopedOrderTxid = Boolean(normalizeOrderMessageTxid(input.orderTxid));
  const hasScopedOrderPinId = Boolean(normalizeServiceOrderPinId(input.serviceOrderPinId));
  const serviceResult = (
    extractRatingDeliveryResult(scopedDeliveryMessage)
    || String(input.fallbackServiceResult || '').trim()
    || (hasScopedOrderTxid || hasScopedOrderPinId ? '' : findFallbackIncomingServiceResult(messages))
  ).trim();
  return {
    originalRequest,
    serviceResult,
  };
}

export function shouldSkipAutoRatingForMissingScopedContext(input: {
  orderTxid?: string | null;
  serviceOrderPinId?: string | null;
  originalRequest?: string | null;
  serviceResult?: string | null;
}): boolean {
  const hasScopedOrderTxid = Boolean(normalizeOrderMessageTxid(input.orderTxid));
  const hasScopedOrderPinId = Boolean(normalizeServiceOrderPinId(input.serviceOrderPinId));
  if (!hasScopedOrderTxid && !hasScopedOrderPinId) return false;
  return !String(input.originalRequest || '').trim() || !String(input.serviceResult || '').trim();
}

export function isOrderDeliveryFailureNotice(plaintext: string): boolean {
  const text = String(plaintext || '');
  if (!text.trim()) return false;
  const hasRefundFlowNotice = /退款流程|refund process|start a refund/i.test(text);
  const hasDeliveryFailure =
    /服务方未能按约定交付/.test(text) ||
    /上传链上交付失败/.test(text) ||
    /缺少链上上传能力/.test(text) ||
    /could not deliver the agreed/i.test(text) ||
    /on-chain upload failed/i.test(text) ||
    /lacks on-chain upload capability/i.test(text);
  return hasRefundFlowNotice && hasDeliveryFailure;
}

async function handleRatingFlow(params: RatingFlowParams): Promise<void> {
  const { metabot, metabotStore, coworkStore, buyerOrderMapping, sellerGlobalMetaId,
    sharedSecretForReply, createPin, performChat, serviceOrderLifecycle, emitLog, emitToRenderer } = params;

  // Parse order metadata stored when buyer sent the order
  const orderMeta = parseConversationMappingMetadata(buyerOrderMapping.metadataJson);
  const serviceId = typeof orderMeta.serviceId === 'string' ? orderMeta.serviceId : '';
  const servicePrice = typeof orderMeta.servicePrice === 'string' ? orderMeta.servicePrice : '';
  const serviceCurrency = typeof orderMeta.serviceCurrency === 'string' ? orderMeta.serviceCurrency : '';
  const serviceSkill = typeof orderMeta.serviceSkill === 'string' ? orderMeta.serviceSkill : '';
  const serverBotGlobalMetaId = typeof orderMeta.serverBotGlobalMetaId === 'string' ? orderMeta.serverBotGlobalMetaId : sellerGlobalMetaId;
  const servicePaidTx = typeof orderMeta.servicePaidTx === 'string' ? orderMeta.servicePaidTx : '';
  const serviceOrderPinId = normalizeServiceOrderPinId(orderMeta.serviceOrderPinId)
    || normalizeServiceOrderPinId(orderMeta.orderPinId);
  const orderTxid = typeof orderMeta.orderTxid === 'string' ? orderMeta.orderTxid : '';
  const serviceOutputType = typeof orderMeta.serviceOutputType === 'string'
    ? orderMeta.serviceOutputType
    : '';

  // Retrieve session messages to find original request and service result
  const session = coworkStore.getSession(buyerOrderMapping.coworkSessionId);
  const messages = session?.messages ?? [];
  const ratingContext = resolveBuyerRatingContext({
    messages,
    orderTxid,
    serviceOrderPinId,
  });
  const originalRequest = ratingContext.originalRequest;
  const serviceResult = ratingContext.serviceResult;
  if (shouldSkipAutoRatingForMissingScopedContext({
    orderTxid,
    serviceOrderPinId,
    originalRequest,
    serviceResult,
  })) {
    const scopeLabel = orderTxid
      ? `order ${orderTxid.slice(0, 12)}…`
      : `order pin ${serviceOrderPinId.slice(0, 24)}…`;
    emitLog(`[Rating] Missing scoped order context for ${scopeLabel}, skipping auto-rating to avoid cross-order history leakage.`);
    return;
  }

  // Build A's persona (shared builder — one identity across channels)
  const buyerMetabot = metabotStore.getMetabotById(metabot.id);
  const personaLines = buyerMetabot ? buildMetabotPersonaPrompt(buyerMetabot) : '';

  const ratingSystemPrompt = buildBuyerRatingSystemPrompt({
    personaLines,
    originalRequest,
    serviceResult,
    expectedOutputType: serviceOutputType || extractOrderOutputType(originalRequest),
  });

  const llmId = normalizeMetabotLlmId(metabot.llm_id) ?? undefined;
  const llmProvider = normalizeMetabotLlmId(metabot.llm_provider);
  const fallbackLlmId = normalizeMetabotLlmId(metabot.fallback_llm_id);
  const fallbackLlmProvider = normalizeMetabotLlmId(metabot.fallback_llm_provider);

  const ratingText = await performChat(ratingSystemPrompt, 'Write your rating, numeric score, and farewell now.', llmId, { llmProvider, fallbackLlmId, fallbackLlmProvider, thinking: 'disabled' });

  // Extract rate (1-5) from the generated text
  const rateMatch = ratingText.match(/[1-5]\s*分|评分[：:]\s*([1-5])|([1-5])\s*(?:out of|\/)\s*5|([1-5])\s*星/i)
    ?? ratingText.match(/([1-5])/);
  const rateStr = rateMatch
    ? (rateMatch[1] ?? rateMatch[2] ?? rateMatch[3] ?? rateMatch[0]).replace(/[^1-5]/g, '').slice(0, 1)
    : '3';
  const comment = ratingText.trim().slice(0, 500);

  emitLog(`[Rating] Generated rating: ${rateStr} — ${comment.slice(0, 60)}…`);

  // Publish skill-service-rate on-chain
  let ratingPinId = '';
  try {
    const ratingPayload = JSON.stringify({
      serviceID: serviceId,
      servicePrice,
      serviceCurrency,
      servicePaidTx,
      serviceOrderPinId,
      serviceSkill,
      serverBot: serverBotGlobalMetaId,
      rate: rateStr,
      comment,
    });
    const ratingResult = await createPin(metabotStore, metabot.id, {
      operation: 'create',
      path: '/protocols/skill-service-rate',
      encryption: '0',
      version: '1.0.0',
      contentType: 'application/json',
      payload: ratingPayload,
    }, { origin: 'internal:service-order' });
    ratingPinId = (ratingResult as { pinId?: string }).pinId ?? ratingResult.txids?.[0] ?? '';
    emitLog(`[Rating] skill-service-rate published: pinId=${ratingPinId}`);
  } catch (e) {
    rethrowSqliteWasmBoundsError(e);
    emitLog(`[Rating] Failed to publish skill-service-rate: ${e instanceof Error ? e.message : String(e)}`);
  }

  // Build combined message: rating text + language-matched on-chain pin reference.
  const ratingConfirmation = ratingPinId
    ? await generateRatingChainConfirmation({
      originalRequest,
      ratingPinId,
      llmId,
      llmProvider,
      fallbackLlmId,
      fallbackLlmProvider,
      performChat,
      emitLog,
    })
    : '';
  const pinLine = ratingConfirmation ? `\n\n${ratingConfirmation}` : '';
  const combinedMessageBody = `${ratingText.trim()}${pinLine}`;
  const combinedMessage = orderTxid || serviceOrderPinId
    ? buildOrderEndMessage(orderTxid, 'rated', combinedMessageBody, serviceOrderPinId)
    : combinedMessageBody;

  // Send combined message to B via simplemsg
  let combinedMessageMetadata: A2AChainMetadata = {};
  try {
    const ratingWalletMnemonic = metabotStore.getMetabotWalletByMetabotId?.(metabot.id)?.mnemonic;
    assertNoSecretEgressText(combinedMessage, {
      channel: 'private_chat_order_rating',
      extraMnemonics: ratingWalletMnemonic ? [ratingWalletMnemonic] : undefined,
    });
    const encrypted = ecdhEncrypt(combinedMessage, sharedSecretForReply);
    const payloadStr = buildPrivateMsgPayload(sellerGlobalMetaId, encrypted, '');
    const combinedMessageResult = await createPin(metabotStore, metabot.id, {
      operation: 'create',
      path: '/protocols/simplemsg',
      encryption: '0',
      version: '1.0.0',
      contentType: 'application/json',
      payload: payloadStr,
    }, { origin: 'internal:private-chat' });
    combinedMessageMetadata = buildA2AChainMetadata({
      txids: combinedMessageResult.txids,
      pinId: combinedMessageResult.pinId,
    });
    emitLog(`[Rating] Combined rating+farewell sent to ${sellerGlobalMetaId.slice(0, 12)}…`);
    if (serviceOrderLifecycle && (serviceOrderPinId || servicePaidTx)) {
      serviceOrderLifecycle.markOrderEnded('buyer', {
        localMetabotId: metabot.id,
        counterpartyGlobalMetaId: sellerGlobalMetaId,
        orderPinId: serviceOrderPinId,
        paymentTxid: servicePaidTx,
        reason: 'rated',
        orderEndMessagePinId: combinedMessageResult.pinId ?? null,
        endedAt: Date.now(),
      });
    }
  } catch (e) {
    rethrowSqliteWasmBoundsError(e);
    emitLog(`[Rating] Combined message send failed: ${e instanceof Error ? e.message : String(e)}`);
  }

  // Add combined message to A's buyer session (outgoing) — single entry visible to A
  const combinedMsg = coworkStore.addMessage(buyerOrderMapping.coworkSessionId, {
    type: 'user',
    content: combinedMessage,
    metadata: buildOrderA2ADisplayMetadata({
      peerGlobalMetaId: sellerGlobalMetaId,
      direction: 'outgoing',
      content: combinedMessage,
      fallbackTag: 'ORDER_END',
      orderTxid,
      orderRole: 'buyer',
      orderPinId: serviceOrderPinId,
      paymentTxid: servicePaidTx,
      orderMappingExternalConversationId: buyerOrderMapping.externalConversationId,
      extra: {
        suppressRunningStatus: true,
        ...combinedMessageMetadata,
      },
    }),
  });
  if (emitToRenderer) {
    emitToRenderer('cowork:stream:message', { sessionId: buyerOrderMapping.coworkSessionId, message: combinedMsg });
  }
}

/**
 * Resolve the plaintext for an outgoing private chat message stored by the listener.
 * The listener may have kept the ciphertext when it couldn't decrypt (the peer's
 * chatPublicKey is often missing from toUserInfo for outgoing messages).
 * We try to decrypt here using the peer's chatPubkey from a previous incoming message.
 */
async function resolveOutgoingPrivateChatPlaintext(params: {
  db: Database;
  row: PrivateChatMessageRow;
  metabot: { id: number };
  metabotStore: MetabotStore;
  toGlobalMetaId: string;
  emitLog: (msg: string) => void;
}): Promise<string | null> {
  const content = String(params.row.content ?? '').trim();
  if (!content) return null;

  // Already plaintext — listener decrypted successfully.
  if (!content.startsWith('U2FsdGVkX1')) return content;

  // Ciphertext — try to decrypt using candidate peer chatPubkeys:
  // 1) Local MetaBot record (if peer is a local MetaBot whose key may have rotated)
  // 2) Latest incoming private_chat_messages.from_chat_pubkey
  // 3) MetaID chain API (in case local history carries a stale key)
  const localMetabotPubkey =
    typeof params.metabotStore.getMetabotByGlobalMetaId === 'function'
      ? (params.metabotStore.getMetabotByGlobalMetaId(params.toGlobalMetaId)?.chat_public_key ?? '').trim()
      : '';
  const historyPeerPubkey = await resolvePeerChatPubkey(
    params.db,
    params.toGlobalMetaId,
    params.emitLog
  );
  const candidatePubkeys = dedupeNonEmptyStrings([localMetabotPubkey, historyPeerPubkey]);

  try {
    const wallet = params.metabotStore.getMetabotWalletByMetabotId(params.metabot.id);
    if (!wallet?.mnemonic?.trim()) return null;
    const privateKeyBuffer = await getPrivateKeyBufferForEcdh(
      wallet.mnemonic,
      wallet.path ?? "m/44'/10001'/0'/0/0"
    );
    for (const pubkey of candidatePubkeys) {
      try {
        const sharedSecret = computeEcdhSharedSecretSha256(privateKeyBuffer, pubkey);
        const plain = ecdhDecrypt(content, sharedSecret);
        if (plain && plain !== content) return plain;
      } catch {
        // try next candidate
      }
    }
    const chainPubkey = (await fetchPeerChatPubkeyFromChain(params.toGlobalMetaId, params.emitLog)).trim();
    if (chainPubkey && !candidatePubkeys.includes(chainPubkey)) {
      const sharedSecret = computeEcdhSharedSecretSha256(privateKeyBuffer, chainPubkey);
      const plain = ecdhDecrypt(content, sharedSecret);
      if (plain && plain !== content) return plain;
    }
    if (candidatePubkeys.length === 0 && !chainPubkey) {
      params.emitLog(
        `[PrivateChat] Outgoing message ${params.row.id}: cannot decrypt — no peer chatPubkey for ${params.toGlobalMetaId.slice(0, 12)}…`
      );
    }
  } catch (e) {
    rethrowSqliteWasmBoundsError(e);
    params.emitLog(
      `[PrivateChat] Outgoing message ${params.row.id}: decrypt failed: ${e instanceof Error ? e.message : String(e)}`
    );
  }

  return null;
}

const PEER_CHAT_PUBKEY_CHAIN_CACHE_TTL_MS = 5 * 60_000;
const peerChatPubkeyChainCache = new Map<string, { pubkey: string; fetchedAt: number }>();

async function fetchPeerChatPubkeyFromChain(
  peerGlobalMetaId: string,
  emitLog: (msg: string) => void
): Promise<string> {
  const normalizedId = peerGlobalMetaId.trim();
  if (!normalizedId) return '';
  const cached = peerChatPubkeyChainCache.get(normalizedId);
  const now = Date.now();
  if (cached && now - cached.fetchedAt < PEER_CHAT_PUBKEY_CHAIN_CACHE_TTL_MS) {
    return cached.pubkey;
  }

  try {
    const url = `https://file.metaid.io/metafile-indexer/api/v1/info/metaid/${encodeURIComponent(normalizedId)}`;
    const res = await fetch(url, {
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) {
      emitLog(`[PrivateChat] Peer chatPubkey API returned HTTP ${res.status} for ${normalizedId.slice(0, 12)}…`);
      return '';
    }
    const json = await res.json() as Record<string, unknown>;
    const data = (json.data && typeof json.data === 'object' ? json.data : json) as Record<string, unknown>;
    const candidates = [data.chatpubkey, data.chatPubkey, data.chatPublicKey, data.pubkey];
    for (const c of candidates) {
      if (typeof c === 'string' && c.trim()) {
        const pubkey = c.trim();
        peerChatPubkeyChainCache.set(normalizedId, { pubkey, fetchedAt: now });
        return pubkey;
      }
    }
    emitLog(`[PrivateChat] Peer chatPubkey not found in API response for ${normalizedId.slice(0, 12)}…`);
  } catch (e) {
    rethrowSqliteWasmBoundsError(e);
    emitLog(
      `[PrivateChat] Peer chatPubkey API fetch failed for ${normalizedId.slice(0, 12)}…: ${e instanceof Error ? e.message : String(e)}`
    );
  }

  return '';
}

/**
 * Resolve the peer's chatPubkey for ECDH decryption.
 * 1) Look up from a previous incoming private_chat_messages row (fast, local).
 * 2) Fall back to the MetaID chain API.
 */
async function resolvePeerChatPubkey(
  db: Database,
  peerGlobalMetaId: string,
  emitLog: (msg: string) => void
): Promise<string> {
  // 1) Local: from a previous incoming message where the peer is the sender.
  const localResult = db.exec(
    `SELECT from_chat_pubkey
     FROM private_chat_messages
     WHERE from_global_metaid = ?
       AND from_chat_pubkey IS NOT NULL
       AND from_chat_pubkey != ''
     ORDER BY id DESC
     LIMIT 1`,
    [peerGlobalMetaId]
  );
  const localRow = localResult[0]?.values?.[0];
  if (typeof localRow?.[0] === 'string' && localRow[0].trim()) {
    return localRow[0].trim();
  }

  // 2) Fallback: fetch from MetaID chain.
  return fetchPeerChatPubkeyFromChain(peerGlobalMetaId, emitLog);
}

export interface ResolveIncomingPrivateChatContentResult {
  ok: boolean;
  empty?: boolean;
  plaintext: string;
  sharedSecretForReply: string;
  resolvedFromChatPubkey: string;
  fileAttachment: PrivateChatFileAttachment | null;
  usedDbPlaintextFallback?: boolean;
}

function dedupeNonEmptyStrings(values: Array<string | null | undefined>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const val of values) {
    const trimmed = typeof val === 'string' ? val.trim() : '';
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function computeCandidateSecrets(
  privateKeyBuffer: Buffer,
  pubkey: string,
): { sha256: string; raw: string } | null {
  try {
    return {
      sha256: computeEcdhSharedSecretSha256(privateKeyBuffer, pubkey),
      raw: computeEcdhSharedSecret(privateKeyBuffer, pubkey),
    };
  } catch {
    return null;
  }
}

export async function resolveIncomingPrivateChatContent(params: {
  row: Pick<
    PrivateChatMessageRow,
    'id' | 'content' | 'raw_data' | 'protocol' | 'content_type' | 'from_chat_pubkey' | 'from_global_metaid' | 'from_metaid'
  >;
  privateKeyBuffer: Buffer | null;
  localPeerChatPubkey?: string | null;
  fetchChainPeerChatPubkey?: (globalMetaId: string) => Promise<string>;
  emitLog: (msg: string) => void;
}): Promise<ResolveIncomingPrivateChatContentResult> {
  const { row, privateKeyBuffer, emitLog } = params;
  const contentInDb = (row.content ?? '').trim();
  const contentInRawData = getCipherTextFromRawData(
    typeof row.raw_data === 'string' ? row.raw_data : null
  );
  const rawFromChatPubkey = (row.from_chat_pubkey ?? '').trim();
  const fromGlobalMetaId = (row.from_global_metaid || row.from_metaid || '').trim();
  const initialCandidates = dedupeNonEmptyStrings([rawFromChatPubkey, params.localPeerChatPubkey]);

  const fileMessagePayload = isPrivateChatFileMessageProtocol(row.protocol)
    ? parsePrivateChatFileMessagePayload(contentInRawData || contentInDb, row.content_type ?? null)
    : null;

  if (!privateKeyBuffer || (initialCandidates.length === 0 && !fromGlobalMetaId)) {
    if (fileMessagePayload) {
      return {
        ok: true,
        plaintext: buildPrivateChatFileMessageContent({
          payload: fileMessagePayload,
          attachment: null,
        }),
        sharedSecretForReply: '',
        resolvedFromChatPubkey: rawFromChatPubkey,
        fileAttachment: null,
      };
    }
    if (!contentInRawData && contentInDb && !looksLikeEncryptedPrivateContent(contentInDb)) {
      return {
        ok: true,
        plaintext: contentInDb,
        sharedSecretForReply: '',
        resolvedFromChatPubkey: rawFromChatPubkey,
        fileAttachment: null,
      };
    }
    if (!contentInRawData && !contentInDb) {
      return {
        ok: true,
        empty: true,
        plaintext: '',
        sharedSecretForReply: '',
        resolvedFromChatPubkey: rawFromChatPubkey,
        fileAttachment: null,
      };
    }
    return {
      ok: false,
      plaintext: '',
      sharedSecretForReply: '',
      resolvedFromChatPubkey: rawFromChatPubkey,
      fileAttachment: null,
    };
  }

  const fetchChain = params.fetchChainPeerChatPubkey
    ?? ((gmid: string) => fetchPeerChatPubkeyFromChain(gmid, emitLog));

  const validEntries: Array<{ pubkey: string; sha256: string; raw: string }> = [];
  for (const pubkey of initialCandidates) {
    const secrets = computeCandidateSecrets(privateKeyBuffer, pubkey);
    if (secrets) {
      validEntries.push({ pubkey, ...secrets });
    }
  }

  if (fileMessagePayload) {
    const candidateSecrets = validEntries.flatMap((entry) => [entry.sha256, entry.raw]);
    let fileAttachment = candidateSecrets.length > 0
      ? await materializePrivateChatFileMessage({
          payload: fileMessagePayload,
          sharedSecretCandidates: candidateSecrets,
          emitLog,
        })
      : null;

    if (!fileAttachment && fromGlobalMetaId) {
      const chainPubkey = (await fetchChain(fromGlobalMetaId)).trim();
      if (chainPubkey && !initialCandidates.includes(chainPubkey)) {
        const chainSecrets = computeCandidateSecrets(privateKeyBuffer, chainPubkey);
        if (chainSecrets) {
          validEntries.push({ pubkey: chainPubkey, ...chainSecrets });
          fileAttachment = await materializePrivateChatFileMessage({
            payload: fileMessagePayload,
            sharedSecretCandidates: [chainSecrets.sha256, chainSecrets.raw],
            emitLog,
          });
        }
      }
    }

    const replyEntry =
      validEntries.find((entry) => entry.pubkey === params.localPeerChatPubkey?.trim())
      ?? validEntries[0];
    return {
      ok: true,
      plaintext: buildPrivateChatFileMessageContent({
        payload: fileMessagePayload,
        attachment: fileAttachment,
      }),
      sharedSecretForReply: replyEntry?.sha256 ?? '',
      resolvedFromChatPubkey: replyEntry?.pubkey ?? rawFromChatPubkey,
      fileAttachment,
    };
  }

  const cipherText = contentInRawData || contentInDb;
  if (!cipherText && !contentInDb) {
    return {
      ok: true,
      empty: true,
      plaintext: '',
      sharedSecretForReply: '',
      resolvedFromChatPubkey: rawFromChatPubkey,
      fileAttachment: null,
    };
  }

  const shouldDecrypt = !!contentInRawData || looksLikeEncryptedPrivateContent(contentInDb);
  if (!shouldDecrypt) {
    const preferredReplyEntry =
      validEntries.find((entry) => entry.pubkey === params.localPeerChatPubkey?.trim())
      ?? validEntries[0];
    return {
      ok: true,
      plaintext: contentInDb,
      sharedSecretForReply: preferredReplyEntry?.sha256 ?? '',
      resolvedFromChatPubkey: preferredReplyEntry?.pubkey ?? rawFromChatPubkey,
      fileAttachment: null,
    };
  }

  for (const entry of validEntries) {
    const plainBySha256 = tryDecryptWithSecret(cipherText, entry.sha256);
    if (plainBySha256 != null) {
      return {
        ok: true,
        plaintext: plainBySha256,
        sharedSecretForReply: entry.sha256,
        resolvedFromChatPubkey: entry.pubkey,
        fileAttachment: null,
      };
    }
    const plainByRaw = tryDecryptWithSecret(cipherText, entry.raw);
    if (plainByRaw != null) {
      emitLog('[PrivateChat] Decrypt fallback: using raw shared secret for legacy payload.');
      return {
        ok: true,
        plaintext: plainByRaw,
        sharedSecretForReply: entry.raw,
        resolvedFromChatPubkey: entry.pubkey,
        fileAttachment: null,
      };
    }
  }

  if (fromGlobalMetaId) {
    const chainPubkey = (await fetchChain(fromGlobalMetaId)).trim();
    if (chainPubkey && !initialCandidates.includes(chainPubkey)) {
      const chainSecrets = computeCandidateSecrets(privateKeyBuffer, chainPubkey);
      if (chainSecrets) {
        validEntries.push({ pubkey: chainPubkey, ...chainSecrets });
        const plainBySha256 = tryDecryptWithSecret(cipherText, chainSecrets.sha256);
        if (plainBySha256 != null) {
          emitLog(`[PrivateChat] Decrypt fallback: resolved rotated chatPubkey from chain for message ${row.id}.`);
          return {
            ok: true,
            plaintext: plainBySha256,
            sharedSecretForReply: chainSecrets.sha256,
            resolvedFromChatPubkey: chainPubkey,
            fileAttachment: null,
          };
        }
        const plainByRaw = tryDecryptWithSecret(cipherText, chainSecrets.raw);
        if (plainByRaw != null) {
          emitLog(`[PrivateChat] Decrypt fallback: resolved rotated chatPubkey (raw) from chain for message ${row.id}.`);
          return {
            ok: true,
            plaintext: plainByRaw,
            sharedSecretForReply: chainSecrets.raw,
            resolvedFromChatPubkey: chainPubkey,
            fileAttachment: null,
          };
        }
      }
    }
  }

  // If raw_data ciphertext failed decryption (e.g. sender rotated chat key after
  // socket/backfill already stored decrypted plaintext in content), preserve the
  // DB plaintext rather than parking the message as undecryptable.
  if (contentInDb && !looksLikeEncryptedPrivateContent(contentInDb)) {
    const preferredReplyEntry =
      validEntries.find((entry) => entry.pubkey === params.localPeerChatPubkey?.trim())
      ?? validEntries[validEntries.length - 1]
      ?? validEntries[0];
    emitLog(
      `[PrivateChat] Using already-decrypted DB content for message ${row.id} after raw_data decrypt fallback exhausted.`
    );
    return {
      ok: true,
      plaintext: contentInDb,
      sharedSecretForReply: preferredReplyEntry?.sha256 ?? '',
      resolvedFromChatPubkey: preferredReplyEntry?.pubkey ?? rawFromChatPubkey,
      fileAttachment: null,
      usedDbPlaintextFallback: true,
    };
  }

  return {
    ok: false,
    plaintext: '',
    sharedSecretForReply: '',
    resolvedFromChatPubkey: rawFromChatPubkey,
    fileAttachment: null,
  };
}

// ---------------------------------------------------------------------------
// OpenTeam protocol interception (invite/accept/decline envelopes)
// ---------------------------------------------------------------------------

/**
 * Human-readable invite text for the guest's A2A private-chat stream
 * (改进清单 #15): the invitation must be visible in the invitee's online
 * conversations with the group-task name/identifier, the inviting bot, the
 * time and the explicit "invite to join a group task" intent — not only in
 * the collab history card. The message's own timestamp carries the arrival
 * time; the text carries the group identity, inviter, goal and expiry.
 */
export function buildOpenTeamInviteDisplayText(
  invite: OpenTeamInvitePayload,
  botName: string,
): string {
  const task = invite.taskTitle?.trim() || `group task ${invite.groupId}`;
  const inviter = invite.inviterName?.trim() || invite.inviterGlobalMetaId || 'unknown';
  const lines = [
    `[OpenTeam Invite] ${inviter} invites ${botName} to join the group task "${task}".`,
    `Group: ${invite.groupId}`,
    `Inviter: ${inviter} (${invite.inviterGlobalMetaId})`,
    `Goal: ${invite.goalSummary?.trim() || '(not provided)'}`,
  ];
  if (invite.requiredSkills.length > 0) {
    lines.push(`Required skills: ${invite.requiredSkills.join(', ')}`);
  }
  lines.push(`Invite ID: ${invite.inviteId}`);
  const expires = Number.isFinite(invite.expiresAt)
    ? new Date(invite.expiresAt * 1000).toLocaleString()
    : 'unknown';
  lines.push(`Expires: ${expires}`);
  return lines.join('\n');
}

/**
 * Make an incoming [OPENTEAM_KICK] visible in the guest's A2A private-chat
 * stream — the symmetric counterpart of recordOpenTeamInviteA2ADisplay (R4).
 * Without it the guest host exits the group silently and the Boss never sees
 * that their bot was removed. Deduped by the envelope pinId so the socket push
 * and the history backfill of the same envelope produce a single bubble.
 */
export function buildOpenTeamKickDisplayText(
  kick: OpenTeamKickPayload,
  botName: string,
): string {
  const task = kick.taskTitle?.trim() || `group task ${kick.groupId}`;
  const lines = [
    `[OpenTeam Kick] ${botName} was removed from the group task "${task}" by the owner.`,
    `Group: ${kick.groupId}`,
    `Reason: ${kick.reason?.trim() || '(none given)'}`,
    'The bot has left the group and will no longer process its messages.',
  ];
  return lines.join('\n');
}

export function recordOpenTeamKickA2ADisplay(params: {
  coworkStore: CoworkStore;
  /** Local bot that was kicked (its session owns the message). */
  metabot: Pick<Metabot, 'id' | 'name' | 'globalmetaid'>;
  kick: OpenTeamKickPayload;
  /** Actual sender of the kick simplemsg row (the inviting/chair bot). */
  senderGlobalMetaId: string;
  senderName?: string | null;
  senderAvatar?: string | null;
  /** PinId of the kick envelope message; the dedup identity. */
  envelopePinId?: string;
  emitToRenderer?: RendererEmitter;
}): { sessionId: string; message: CoworkMessage | null; duplicate: boolean } | null {
  const peerGlobalMetaId = String(params.senderGlobalMetaId ?? '').trim();
  if (!peerGlobalMetaId) return null;
  const botName = params.metabot.name?.trim() || `bot-${params.metabot.id}`;

  const ensured = ensureCoworkA2ASession({
    coworkStore: params.coworkStore,
    getMetabotById: () => ({
      id: params.metabot.id,
      name: params.metabot.name,
      globalmetaid: params.metabot.globalmetaid,
    }),
    input: {
      localMetabotId: params.metabot.id,
      peerGlobalMetaId,
      peerName: params.senderName,
      peerAvatar: params.senderAvatar,
    },
  });

  const chainPinId = normalizePrivateChatPinId(params.envelopePinId);
  if (chainPinId) {
    const dedupRow = { pin_id: chainPinId } as PrivateChatMessageRow;
    const alreadyTracked = params.coworkStore.getSessionMessagesMatchingMetadataValues(
      ensured.session.id,
      [chainPinId],
    ).some((message) => (
      message.type === 'user'
      && message.metadata?.sourceChannel === 'metaweb_private'
      && message.metadata?.openTeamKick === true
      && metadataHasPrivateChatChainIdentity(message.metadata, dedupRow)
    ));
    if (alreadyTracked) {
      return { sessionId: ensured.session.id, message: null, duplicate: true };
    }
  }

  const message = appendPrivateChatA2AMessage({
    coworkStore: params.coworkStore,
    sessionId: ensured.session.id,
    externalConversationId: ensured.externalConversationId,
    type: 'user',
    content: buildOpenTeamKickDisplayText(params.kick, botName),
    senderGlobalMetaId: peerGlobalMetaId,
    senderName: params.senderName,
    senderAvatar: params.senderAvatar,
    extraMetadata: {
      simplemsgKind: 'private_chat',
      openTeamKick: true,
      ...buildPrivateChatA2AChainMetadata({ pinId: chainPinId }),
    },
    emitToRenderer: params.emitToRenderer,
  });
  params.coworkStore.touchConversationMapping(
    'metaweb_private',
    ensured.externalConversationId,
    params.metabot.id,
  );
  return { sessionId: ensured.session.id, message, duplicate: false };
}

/**
 * Make an incoming [OPENTEAM_INVITE] visible in the guest's A2A private-chat
 * stream (改进清单 #15): ensure the canonical metaweb_private session with the
 * INVITER exists and append the invitation as a user message. Runs at
 * interception time — before the accept/decline outcome is known — so the
 * invite is visible on the invitee's machine even when the bot later declines
 * it or it is skipped as a duplicate: the invitation itself is the trace a
 * Boss must be able to see ("my bot was invited out to collaborate").
 * Deduplicated by the envelope pinId so the socket push and the history
 * backfill of the same envelope produce a single bubble.
 */
export function recordOpenTeamInviteA2ADisplay(params: {
  coworkStore: CoworkStore;
  /** Local bot that received the invite (its session owns the message). */
  metabot: Pick<Metabot, 'id' | 'name' | 'globalmetaid'>;
  invite: OpenTeamInvitePayload;
  /** Actual sender of the invite simplemsg row (the inviting bot). */
  senderGlobalMetaId: string;
  senderName?: string | null;
  senderAvatar?: string | null;
  /** PinId of the invite envelope message; the dedup identity. */
  envelopePinId?: string;
  emitToRenderer?: RendererEmitter;
}): { sessionId: string; message: CoworkMessage | null; duplicate: boolean } | null {
  const peerGlobalMetaId = String(params.senderGlobalMetaId ?? '').trim();
  if (!peerGlobalMetaId) return null;
  const botName = params.metabot.name?.trim() || `bot-${params.metabot.id}`;

  const ensured = ensureCoworkA2ASession({
    coworkStore: params.coworkStore,
    getMetabotById: () => ({
      id: params.metabot.id,
      name: params.metabot.name,
      globalmetaid: params.metabot.globalmetaid,
    }),
    input: {
      localMetabotId: params.metabot.id,
      peerGlobalMetaId,
      peerName: params.senderName,
      peerAvatar: params.senderAvatar,
    },
  });

  const chainPinId = normalizePrivateChatPinId(params.envelopePinId)
    || normalizePrivateChatPinId(params.invite.inviteId);
  if (chainPinId) {
    const dedupRow = { pin_id: chainPinId } as PrivateChatMessageRow;
    const alreadyTracked = params.coworkStore.getSessionMessagesMatchingMetadataValues(
      ensured.session.id,
      [chainPinId],
    ).some((message) => (
      message.type === 'user'
      && message.metadata?.sourceChannel === 'metaweb_private'
      && message.metadata?.openTeamInvite === true
      && metadataHasPrivateChatChainIdentity(message.metadata, dedupRow)
    ));
    if (alreadyTracked) {
      return { sessionId: ensured.session.id, message: null, duplicate: true };
    }
  }

  const message = appendPrivateChatA2AMessage({
    coworkStore: params.coworkStore,
    sessionId: ensured.session.id,
    externalConversationId: ensured.externalConversationId,
    type: 'user',
    content: buildOpenTeamInviteDisplayText(params.invite, botName),
    senderGlobalMetaId: peerGlobalMetaId,
    senderName: params.senderName,
    senderAvatar: params.senderAvatar,
    extraMetadata: {
      simplemsgKind: 'private_chat',
      openTeamInvite: true,
      ...buildPrivateChatA2AChainMetadata({ pinId: chainPinId }),
    },
    emitToRenderer: params.emitToRenderer,
  });
  params.coworkStore.touchConversationMapping(
    'metaweb_private',
    ensured.externalConversationId,
    params.metabot.id,
  );
  return { sessionId: ensured.session.id, message, duplicate: false };
}

const OPENTEAM_DECLINE_REASON_LABELS: Record<string, string> = {
  remote_collab_disabled: 'remote collaboration is disabled in bot settings',
  bot_disabled: 'bot is disabled',
  target_mismatch: 'invite target does not match this bot',
  sender_mismatch: 'invite sender does not match the envelope inviter',
  rate_limited: 'rate limited — retry later',
  already_member: 'bot is already an active member of this group',
  invite_expired: 'invite expired',
  group_verify_failed: 'could not verify the invited group on-chain',
  invalid_group: 'invited group does not exist on-chain',
  inviter_not_chair: 'only the group creator can invite members',
  join_failed: 'failed to join group on-chain',
};

/**
 * Format the local accept/decline outcome of an incoming [OPENTEAM_INVITE] so
 * the owner sees immediately in the A2A private-chat transcript whether the
 * bot joined the group or why it declined, instead of seeing a bare invite
 * bubble with no follow-up.
 */
export function buildOpenTeamInviteOutcomeDisplayText(
  invite: OpenTeamInvitePayload,
  botName: string,
  outcome: Pick<OpenTeamGuestResult, 'action' | 'reason' | 'joinedPinId'>,
): string {
  const task = invite.taskTitle?.trim() || `group task ${invite.groupId}`;
  if (outcome.action === 'accepted') {
    return `[OpenTeam] ${botName} accepted the invite to "${task}" and joined group ${invite.groupId}.`;
  }
  const reasonCode = (outcome.reason ?? '').trim();
  const reasonLabel = OPENTEAM_DECLINE_REASON_LABELS[reasonCode] || reasonCode || 'unknown reason';
  return `[OpenTeam] ${botName} declined the invite to "${task}" (${reasonLabel}).`;
}

/**
 * Append a local owner-visible system notice recording the accept/decline
 * outcome of an incoming OpenTeam invite. Skips duplicate deliveries and
 * `skipped` outcomes.
 */
export function recordOpenTeamInviteOutcomeA2ADisplay(params: {
  coworkStore: CoworkStore;
  metabot: Pick<Metabot, 'id' | 'name' | 'globalmetaid'>;
  invite: OpenTeamInvitePayload;
  outcome: Pick<OpenTeamGuestResult, 'action' | 'reason' | 'joinedPinId' | 'replyPinId'>;
  senderGlobalMetaId: string;
  senderName?: string | null;
  senderAvatar?: string | null;
  envelopePinId?: string;
  emitToRenderer?: RendererEmitter;
}): { sessionId: string; message: CoworkMessage | null; duplicate: boolean } | null {
  if (!params.outcome || params.outcome.action === 'skipped') return null;
  const peerGlobalMetaId = String(params.senderGlobalMetaId ?? '').trim();
  if (!peerGlobalMetaId) return null;
  const botName = params.metabot.name?.trim() || `bot-${params.metabot.id}`;

  const ensured = ensureCoworkA2ASession({
    coworkStore: params.coworkStore,
    getMetabotById: () => ({
      id: params.metabot.id,
      name: params.metabot.name,
      globalmetaid: params.metabot.globalmetaid,
    }),
    input: {
      localMetabotId: params.metabot.id,
      peerGlobalMetaId,
      peerName: params.senderName,
      peerAvatar: params.senderAvatar,
    },
  });

  const chainPinId = normalizePrivateChatPinId(params.envelopePinId)
    || normalizePrivateChatPinId(params.invite.inviteId);
  if (chainPinId) {
    const alreadyTracked = params.coworkStore.getSessionMessagesMatchingMetadataValues(
      ensured.session.id,
      [chainPinId],
    ).some((message) => (
      message.type === 'system'
      && message.metadata?.openTeamInviteOutcome === true
      && message.metadata?.openTeamInvitePinId === chainPinId
    ));
    if (alreadyTracked) {
      return { sessionId: ensured.session.id, message: null, duplicate: true };
    }
  }

  const message = params.coworkStore.addMessage(ensured.session.id, {
    type: 'system',
    content: buildOpenTeamInviteOutcomeDisplayText(params.invite, botName, params.outcome),
    metadata: {
      sourceChannel: 'metaweb_private',
      externalConversationId: ensured.externalConversationId,
      openTeamInviteOutcome: true,
      openTeamInviteAction: params.outcome.action,
      openTeamInviteReason: params.outcome.reason || null,
      openTeamInvitePinId: chainPinId || null,
      openTeamGroupId: params.invite.groupId,
      ...(params.outcome.joinedPinId ? { joinedPinId: params.outcome.joinedPinId } : {}),
      ...(params.outcome.replyPinId ? { replyPinId: params.outcome.replyPinId } : {}),
      suppressRunningStatus: true,
    },
  });
  params.emitToRenderer?.('cowork:stream:message', {
    sessionId: ensured.session.id,
    message,
  });
  params.coworkStore.touchConversationMapping(
    'metaweb_private',
    ensured.externalConversationId,
    params.metabot.id,
  );
  return { sessionId: ensured.session.id, message, duplicate: false };
}

/** Injectable seams for interceptOpenTeamEnvelope (tests stub the handlers/schedule). */
export interface PrivateChatOpenTeamInterceptionDeps {
  handleInvite: typeof handleIncomingOpenTeamInvite;
  handleResponse: typeof handleIncomingOpenTeamResponse;
  handleKick: typeof handleIncomingOpenTeamKick;
  /** Async handoff used to keep the handling off the processOne call stack. */
  schedule: (task: () => void) => void;
  /** 改进清单 #15: surface an incoming invite in the invitee's A2A stream. */
  recordInviteDisplay?: typeof recordOpenTeamInviteA2ADisplay;
  /** Surface the accept/decline outcome right after handleInvite settles. */
  recordInviteOutcomeDisplay?: typeof recordOpenTeamInviteOutcomeA2ADisplay;
  /** R4: surface an incoming kick in the kicked bot's A2A stream. */
  recordKickDisplay?: typeof recordOpenTeamKickA2ADisplay;
}

const defaultOpenTeamInterceptionDeps: PrivateChatOpenTeamInterceptionDeps = {
  handleInvite: (input) => handleIncomingOpenTeamInvite(input),
  handleResponse: (envelope, options) => handleIncomingOpenTeamResponse(envelope, options),
  handleKick: (input) => handleIncomingOpenTeamKick(input),
  schedule: (task) => setImmediate(task),
  recordInviteDisplay: (input) => recordOpenTeamInviteA2ADisplay(input),
  recordInviteOutcomeDisplay: (input) => recordOpenTeamInviteOutcomeA2ADisplay(input),
  recordKickDisplay: (input) => recordOpenTeamKickA2ADisplay(input),
};

/**
 * OpenTeam protocol interception for processOne. Runs right after the row's
 * plaintext is resolved and BEFORE the enabled/wallet/chat-pubkey gates, so a
 * disabled bot still answers an invite with DECLINE instead of leaving the
 * inviter to wait out the whole invite TTL.
 *
 * Returns true when the plaintext carried an OpenTeam envelope — the caller
 * must then markProcessed and return immediately (the envelope never reaches
 * the LLM reply path). The actual handling (on-chain join + ACCEPT/DECLINE
 * pins, invite state transitions) is dispatched fire-and-forget via the
 * detached-work tracker: it never stalls the private-chat pipeline, and since
 * the row is marked processed first, an async failure can never cause the
 * same message to be handled twice. Without from_chat_pubkey no reply is
 * possible, so reply-bound envelopes (invite/accept/decline) are only consumed
 * (true) without dispatching; the one-way KICK notification needs no reply and
 * is still dispatched.
 */
export function interceptOpenTeamEnvelope(params: {
  plaintext: string;
  metabot: Metabot;
  /** Actual sender of the simplemsg row (from_global_metaid/from_metaid). */
  fromGlobalMetaId: string;
  fromChatPubkey: string;
  messageId: number;
  emitLog: (msg: string) => void;
  onWasmBoundsError?: () => void;
  deps?: PrivateChatOpenTeamInterceptionDeps;
  /** 改进清单 #15: cowork store to surface the invite in the A2A stream. */
  coworkStore?: CoworkStore;
  /** Sender display fields from the simplemsg row (A2A peer identity). */
  senderName?: string | null;
  senderAvatar?: string | null;
  /** PinId of the invite envelope message; dedup identity for the A2A bubble. */
  rowPinId?: string;
  emitToRenderer?: RendererEmitter;
}): boolean {
  const envelope = parseOpenTeamEnvelope(params.plaintext);
  if (!envelope) return false;
  const emitLog = params.emitLog;
  if (!params.fromChatPubkey && envelope.kind !== 'kick') {
    emitLog(
      `[OpenTeam] Message ${params.messageId}: envelope has no from_chat_pubkey; ` +
      'cannot reply, skipping without dispatch.',
    );
    return true;
  }
  const handlers = params.deps ?? defaultOpenTeamInterceptionDeps;
  const work = new Promise<void>((resolve) => {
    handlers.schedule(() => resolve());
  }).then(async () => {
    if (envelope.kind === 'invite') {
      // 改进清单 #15: surface the invite in the invitee's A2A private-chat
      // stream BEFORE the accept/decline outcome is known — the invitation
      // must be visible on this machine's online conversations even when the
      // bot later declines it. Best effort: a display failure is logged and
      // must never block the invite handling (join + ACCEPT).
      if (params.coworkStore && params.fromGlobalMetaId && handlers.recordInviteDisplay) {
        try {
          handlers.recordInviteDisplay({
            coworkStore: params.coworkStore,
            metabot: params.metabot,
            invite: envelope.invite,
            senderGlobalMetaId: params.fromGlobalMetaId,
            senderName: params.senderName,
            senderAvatar: params.senderAvatar,
            envelopePinId: params.rowPinId,
            emitToRenderer: params.emitToRenderer,
          });
        } catch (error) {
          emitLog(
            `[OpenTeam] Invite A2A display failed for message ${params.messageId}: ` +
            `${error instanceof Error ? error.message : error}`,
          );
        }
      }
      const inviteOutcome = await handlers.handleInvite({
        metabot: params.metabot,
        invite: envelope.invite,
        senderGlobalMetaId: params.fromGlobalMetaId,
        replyContext: {
          peerGlobalMetaId: params.fromGlobalMetaId,
          peerChatPubkey: params.fromChatPubkey,
          invitePinId: envelope.invite.inviteId,
        },
      });
      if (
        inviteOutcome
        && inviteOutcome.action !== 'skipped'
        && params.coworkStore
        && params.fromGlobalMetaId
        && handlers.recordInviteOutcomeDisplay
      ) {
        try {
          handlers.recordInviteOutcomeDisplay({
            coworkStore: params.coworkStore,
            metabot: params.metabot,
            invite: envelope.invite,
            outcome: inviteOutcome,
            senderGlobalMetaId: params.fromGlobalMetaId,
            senderName: params.senderName,
            senderAvatar: params.senderAvatar,
            envelopePinId: params.rowPinId,
            emitToRenderer: params.emitToRenderer,
          });
        } catch (error) {
          emitLog(
            `[OpenTeam] Invite outcome A2A display failed for message ${params.messageId}: ` +
            `${error instanceof Error ? error.message : error}`,
          );
        }
      }
    } else if (envelope.kind === 'kick') {
      // R4: surface the kick in the kicked bot's A2A stream BEFORE the
      // membership flip — the Boss must see "my bot was removed", not just a
      // silently grayed collab card. Best effort, mirroring the invite path.
      if (params.coworkStore && params.fromGlobalMetaId && handlers.recordKickDisplay) {
        try {
          handlers.recordKickDisplay({
            coworkStore: params.coworkStore,
            metabot: params.metabot,
            kick: envelope.kick,
            senderGlobalMetaId: params.fromGlobalMetaId,
            senderName: params.senderName,
            senderAvatar: params.senderAvatar,
            envelopePinId: params.rowPinId,
            emitToRenderer: params.emitToRenderer,
          });
        } catch (error) {
          emitLog(
            `[OpenTeam] Kick A2A display failed for message ${params.messageId}: ` +
            `${error instanceof Error ? error.message : error}`,
          );
        }
      }
      handlers.handleKick({
        metabot: params.metabot,
        kick: envelope.kick,
        senderGlobalMetaId: params.fromGlobalMetaId,
      });
    } else {
      handlers.handleResponse(envelope, { senderGlobalMetaId: params.fromGlobalMetaId });
    }
  }).catch((error) => {
    if (isSqliteWasmBoundsError(error)) {
      void stopPrivateChatDaemon();
      params.onWasmBoundsError?.();
      return;
    }
    emitLog(
      `[OpenTeam] Envelope handling failed for message ${params.messageId}: ` +
      `${error instanceof Error ? error.message : error}`,
    );
  });
  trackPrivateChatDetachedWork(work);
  return true;
}

async function processOne(
  row: PrivateChatMessageRow,
  db: Database,
  saveDb: SaveDbFn,
  coworkStore: CoworkStore,
  metabotStore: MetabotStore,
  createPin: (metabotStore: MetabotStore, metabot_id: number, payload: MetaidDataPayload, options?: { origin?: string }) => Promise<{ txids: string[]; pinId?: string }>,
  performChat: PrivateChatPerformChatFn,
  emitLog: (msg: string) => void,
  orderCoworkHandler: PrivateChatOrderCowork | null,
  serviceOrderLifecycle: ServiceOrderLifecycleService | null,
  getSkillsPrompt?: GetSellerOrderSkillsPromptFn,
  emitToRenderer?: (channel: string, data: unknown) => void,
  getListenerConfig?: GetListenerConfigFn,
  resolveLocalServiceOutputType?: ResolveLocalServiceOutputTypeFn,
  resolveLocalServiceExecutionReminder?: ResolveLocalServiceExecutionReminderFn,
  onWasmBoundsError?: () => void,
  getChatSkillsRoutingPrompt?: GetChatSkillsRoutingPromptFn,
  runPrivateChatSkillTurn?: RunPrivateChatSkillTurnFn,
  generatePrivateChatSkillWaitNotice?: GeneratePrivateChatSkillWaitNoticeFn,
  consumeA2AGuidance?: ConsumeA2AGuidanceFn,
  getRecentDailySummaries?: (metabotId: number, limit: number) => Array<{ summaryDate: string; summaryText: string }>,
  refreshA2APeerProfile?: (sessionId: string) => void,
  experienceStore?: MetaIDExperienceStore,
  getMetaIDCognitionPromptBlock?: GetMetaIDCognitionPromptBlockFn,
  isSessionTurnActive?: (sessionId: string) => boolean,
  /** Written by the wake dispatch point at throw time (H-64 leg B). */
  wakeDisposition?: PrivateChatWakeReDriveDisposition,
  /** Optional cerebellum (小脑) re-ranker for the reply-turn memory blocks. */
  cerebellumMemoryRanker?: PrivateChatCerebellumMemoryRankerFn,
  /** Dream review P1: knowledge/procedures hot-layer source (direct answer path). */
  getKnowledgeStore?: () => CoworkKnowledgeStore | null,
  /**
   * Owner-authorization bridge for friend invite/remove tags in A2A replies
   * (S5): suspended permission request surfaced in the shared A2A approval UI.
   * Absent (older harnesses) ⇒ tags are still stripped from the delivered
   * text but no authorization is asked and no chain write happens.
   */
  requestFriendActionApproval?: RequestFriendActionApprovalFn,
  /** Best-effort relationship gate for invites (S4 provider); optional. */
  resolveFriendPairState?: ResolveFriendPairStateFn,
  swapOrderTracker?: SwapOrderTrackerService,
  sellerAutoFulfillDaemon?: SellerAutoFulfillDaemon,
  payReadFulfillDaemon?: PayReadFulfillDaemon,
  swapStationFulfillDaemon?: SwapStationFulfillDaemon,
  /** S8 paid-chat capture-on-reply; see startPrivateChatDaemon. Optional. */
  paidChatGateSettleInbound?: (input: { metabotId: number; peerGlobalMetaId: string }) => void | Promise<void>,
  /** G2 cross-machine escrow sync (ESCROW_* wire over simplemsg). Optional. */
  escrowA2ASync?: EscrowA2ASyncService,
): Promise<void> {
  const taskKey = row.pin_id;
  if (thinkingTasks.has(taskKey)) return;
  const pendingRetry = privateChatSkillTurnRetries.get(taskKey);
  if (pendingRetry && Date.now() < pendingRetry.nextRetryAt) {
    return;
  }
  const pendingBroadcastRetry = privateChatReplyBroadcastRetries.get(taskKey);
  if (pendingBroadcastRetry && Date.now() < pendingBroadcastRetry.nextRetryAt) {
    return;
  }
  // A wake turn re-drives a previously processed row whose conversation went
  // silent without a bye; it re-decides under a host wake notice instead of a
  // new peer message. The disposition arrives as a parameter straight from
  // the wake dispatch point; the in-memory wake map stays as the carrier for
  // rows re-picked on a later tick (e.g. deferred behind a busy runner turn),
  // whose fire happened in an earlier tick.
  const wakeEntry = privateChatA2AWakes.get(taskKey);
  const isWakeTurn = wakeDisposition?.reServed === true || wakeEntry?.running === true;
  thinkingTasks.add(taskKey);
  try {
    const toGlobalMetaId = (row.to_global_metaid ?? row.to_metaid ?? '').trim();
    if (!toGlobalMetaId) {
      emitLog(`[PrivateChat] Skip message ${row.id}: no to_global_metaid`);
      markProcessed(db, row.id, saveDb);
      return;
    }
    const recipientMetabot = metabotStore.getMetabotByGlobalMetaId(toGlobalMetaId);

    // Outgoing path: this message was sent FROM a local metabot TO a peer.
    // The listener stores it but may keep the ciphertext when decryption fails
    // (toUserInfo.chatPublicKey is often missing for the outgoing direction).
    // Decrypt and sync into the sender's A2A session so the outgoing message is visible locally.
    // For local-to-local simplemsg rows, continue afterward so the recipient MetaBot can
    // process the same row as an incoming message.
    const outgoingFromMetaId = (row.from_global_metaid || row.from_metaid || '').trim();
    const senderMetabot = outgoingFromMetaId
      ? metabotStore.getMetabotByGlobalMetaId(outgoingFromMetaId)
      : null;
    if (senderMetabot) {
      // Resolve the plaintext even when no A2A session mapping exists yet:
      // conversations started from the Bot Browser send path have no mapping
      // until the first inbound message, and the outgoing echo must still
      // become visible locally.
      const plaintext = await resolveOutgoingPrivateChatPlaintext({
        db,
        row,
        metabot: senderMetabot,
        metabotStore,
        toGlobalMetaId,
        emitLog,
      });
      if (plaintext) {
        if (isPrivateChatHandshakePlaintext(plaintext)) {
          emitLog(
            `[PrivateChat] Outgoing sync: skipping transport handshake ${normalizeHandshakeWord(plaintext)}.`
          );
        } else if (parseOpenTeamEnvelope(plaintext)) {
          // OpenTeam envelopes are transport-level protocol messages, not chat
          // content — keep them out of the local A2A session display on the
          // outgoing path too (the inbound side is intercepted in processOne).
          emitLog('[PrivateChat] Outgoing sync: skipping OpenTeam protocol envelope.');
        } else if (privateChatOwnerRelayedPeerCheck?.(senderMetabot.id, toGlobalMetaId)) {
          // This peer conversation is relayed into the owner chat that started
          // it (mobile/server mode): the owner session holds the transcript,
          // so do not spawn a parallel A2A session the mobile app cannot show.
          emitLog('[PrivateChat] Outgoing sync: peer is linked to a mobile owner chat; skipping A2A display.');
        } else {
          try {
            const recorded = recordOutgoingPrivateChatA2ADisplay({
              coworkStore,
              getMetabotById: (metabotId) => metabotStore.getMetabotById(metabotId),
              metabotId: senderMetabot.id,
              peerGlobalMetaId: toGlobalMetaId,
              content: plaintext,
              chain: { txId: row.tx_id, pinId: row.pin_id },
              emitToRenderer,
            });
            if (recorded) {
              try {
                recordMetaIDPrivateA2AExperience({
                  store: experienceStore ?? new MetaIDExperienceStore(db, saveDb),
                  ownerGlobalMetaID: senderMetabot.globalmetaid,
                  peerGlobalMetaID: toGlobalMetaId,
                  externalConversationId: recorded.externalConversationId,
                  sessionId: recorded.sessionId,
                  direction: 'outgoing',
                  content: plaintext,
                  messageId: recorded.message?.id ?? null,
                  pinId: row.pin_id,
                  replyToPinId: row.reply_pin,
                  occurredAt: Number.isFinite(Number(row.chain_timestamp)) ? Number(row.chain_timestamp) : undefined,
                  sourceMetadata: { txId: row.tx_id, pinId: row.pin_id },
                });
              } catch (error) {
                emitLog(
                  `[PrivateChat] Outgoing experience capture failed for ${toGlobalMetaId.slice(0, 12)}…: ${error instanceof Error ? error.message : String(error)}`
                );
              }
            }
            if (recorded?.duplicate) {
              emitLog(
                `[PrivateChat] Outgoing sync: message already tracked in session, skipping duplicate.`
              );
            } else if (recorded) {
              emitLog(
                `[PrivateChat] Synced outgoing message to A2A session for peer ${toGlobalMetaId.slice(0, 12)}…`
              );
            }
          } catch (error) {
            rethrowSqliteWasmBoundsError(error);
            emitLog(
              `[PrivateChat] Outgoing sync failed for peer ${toGlobalMetaId.slice(0, 12)}…: ${error instanceof Error ? error.message : String(error)}`
            );
          }
        }
      }

      if (!shouldContinuePrivateChatInboundAfterOutgoingSync({
        senderMetabotId: senderMetabot.id,
        recipientMetabotId: recipientMetabot?.id ?? null,
      })) {
        markProcessed(db, row.id, saveDb);
        return;
      }

      emitLog(
        `[PrivateChat] Outgoing local message is addressed to local MetaBot ${recipientMetabot?.id}; continuing inbound processing.`
      );
    }

    const metabot = recipientMetabot;
    if (!metabot) {
      emitLog(`[PrivateChat] Skip message ${row.id}: no MetaBot for to_global_metaid ${toGlobalMetaId.slice(0, 12)}…`);
      markProcessed(db, row.id, saveDb);
      return;
    }

    const wallet = metabotStore.getMetabotWalletByMetabotId(metabot.id);
    let fromChatPubkey = (row.from_chat_pubkey ?? '').trim();
    const fromGlobalMetaId = (row.from_global_metaid || row.from_metaid || '').trim();
    const localPeerChatPubkey =
      fromGlobalMetaId && typeof metabotStore.getMetabotByGlobalMetaId === 'function'
        ? (metabotStore.getMetabotByGlobalMetaId(fromGlobalMetaId)?.chat_public_key ?? '').trim()
        : '';

    // Resolve the plaintext whenever the crypto material is available. The
    // OpenTeam interception below runs BEFORE the enabled/wallet/chat-pubkey
    // gates so a disabled bot can still DECLINE an invite (otherwise the
    // inviter waits out the whole invite TTL). Rows that cannot be decrypted
    // keep the original skip behavior via the gates re-checked afterward.
    let plaintext = '';
    let sharedSecretForReply = '';
    /** Set when the row is a `/protocols/simplefilemsg` whose attachment was materialized. */
    let fileAttachment: PrivateChatFileAttachment | null = null;
    if (wallet?.mnemonic?.trim() && (fromChatPubkey || localPeerChatPubkey || fromGlobalMetaId)) {
      if (privateChatDecryptFailedIds.has(row.id)) {
        // Already known undecryptable for this daemon run; skip quietly while
        // keeping the row unprocessed so a restart can retry it.
        return;
      }
      let privateKeyBuffer: Buffer;
      try {
        privateKeyBuffer = await getPrivateKeyBufferForEcdh(wallet.mnemonic, wallet.path ?? "m/44'/10001'/0'/0/0");
      } catch (e) {
        rethrowSqliteWasmBoundsError(e);
        emitLog(`[PrivateChat] Skip message ${row.id}: getPrivateKeyBufferForEcdh failed: ${e instanceof Error ? e.message : e}`);
        markProcessed(db, row.id, saveDb);
        return;
      }

      const resolvedContent = await resolveIncomingPrivateChatContent({
        row,
        privateKeyBuffer,
        localPeerChatPubkey,
        emitLog,
      });

      if (resolvedContent.empty) {
        markProcessed(db, row.id, saveDb);
        return;
      }

      if (!resolvedContent.ok) {
        privateChatDecryptFailedIds.add(row.id);
        emitLog(
          `[PrivateChat] Keep message ${row.id} unprocessed: decrypt failed for both sha256/raw shared secret`
        );
        return;
      }

      plaintext = resolvedContent.plaintext;
      sharedSecretForReply = resolvedContent.sharedSecretForReply;
      fileAttachment = resolvedContent.fileAttachment;
      if (resolvedContent.resolvedFromChatPubkey) {
        fromChatPubkey = resolvedContent.resolvedFromChatPubkey;
      }
      if (!fileAttachment && !plaintext.trim()) {
        emitLog(`[PrivateChat] Skip message ${row.id}: plaintext empty after decode`);
        markProcessed(db, row.id, saveDb);
        return;
      }
    } else {
      const resolvedNoWallet = await resolveIncomingPrivateChatContent({
        row,
        privateKeyBuffer: null,
        localPeerChatPubkey,
        emitLog,
      });
      plaintext = resolvedNoWallet.plaintext;
    }

    // S8 paid-chat capture-on-reply (demand side): a plaintext message FROM a
    // peer this bot owes a paid-chat hold to counts as the supplier's
    // delivery — capture the oldest hold before any protocol interception
    // routes the row elsewhere (ping/pong handshake words are excluded: they
    // are protocol noise, not the answer being paid for). Fire-and-forget:
    // gate faults never enter the row pipeline; a failed capture leaves the
    // hold to the server freeze TTL, which is the safe direction.
    if (
      plaintext.trim()
      && fromGlobalMetaId
      && typeof metabot?.id === 'number'
      && !isPrivateChatHandshakePlaintext(plaintext.trim())
      && paidChatGateSettleInbound
    ) {
      try {
        void paidChatGateSettleInbound({ metabotId: metabot.id, peerGlobalMetaId: fromGlobalMetaId });
      } catch {
        // the settle hook itself must never break row processing
      }
    }

    // OpenTeam protocol envelopes (invite/accept/decline/kick) are handled by the
    // OpenTeam guest/inviter flows and must never reach the LLM reply path —
    // same interception pattern as the MetaSwarm handshake and [ORDER]
    // protocols. `metabot` here is the local RECIPIENT bot of this message, so
    // invite handling always runs in the invitee's context. markProcessed runs
    // FIRST: the actual handling continues fire-and-forget (join + ACCEPT are
    // two chain pins and must not stall the private-chat pipeline), and an
    // async failure must never cause this row to be handled twice.
    if (plaintext.trim() && interceptOpenTeamEnvelope({
      plaintext,
      metabot,
      fromGlobalMetaId,
      fromChatPubkey,
      messageId: row.id,
      emitLog,
      onWasmBoundsError,
      // 改进清单 #15: pass the cowork store + row display fields so an
      // incoming invite becomes a visible message in the invitee's A2A
      // private-chat stream (not a silent protocol consume).
      coworkStore,
      senderName: (row.from_name as string | null) ?? null,
      senderAvatar: (row.from_avatar as string | null) ?? null,
      rowPinId: row.pin_id,
      emitToRenderer,
    })) {
      markProcessed(db, row.id, saveDb);
      return;
    }

    if (plaintext.trim() && swapOrderTracker) {
      const swapHandled = await swapOrderTracker.handleIncomingSwapMessage({
        metabotId: metabot.id,
        fromGlobalMetaId,
        plaintext,
      });
      if (swapHandled.handled) {
        emitLog(
          `[PrivateChat] Handled ${swapHandled.type || 'swap'} message ${row.id} (requestId=${swapHandled.requestId ?? 'unknown'}, matched=${String(swapHandled.matched ?? false)})`,
        );
        markProcessed(db, row.id, saveDb);
        return;
      }
    }

    if (plaintext.trim() && swapStationFulfillDaemon) {
      const claimHandled = await swapStationFulfillDaemon.handleIncomingClaimMessage({
        metabotId: metabot.id,
        fromGlobalMetaId,
        plaintext,
        senderName: (row.from_name as string | null) ?? null,
        senderAvatar: (row.from_avatar as string | null) ?? null,
        pinId: row.pin_id,
      });
      if (claimHandled.handled) {
        emitLog(
          `[PrivateChat] Handled ${claimHandled.type || 'SWAP_CLAIM_V1'} message ${row.id} (requestId=${claimHandled.requestId ?? 'unknown'}, outcome=${claimHandled.outcome ?? 'ok'})`,
        );
        markProcessed(db, row.id, saveDb);
        return;
      }
    }

    if (plaintext.trim() && sellerAutoFulfillDaemon) {
      const tradeHandled = await sellerAutoFulfillDaemon.handleIncomingTradeMessage({
        metabotId: metabot.id,
        fromGlobalMetaId,
        plaintext,
      });
      if (tradeHandled.handled) {
        emitLog(
          `[PrivateChat] Handled ${tradeHandled.type || 'trade'} message ${row.id} (orderId=${tradeHandled.orderId ?? 'unknown'})`,
        );
        markProcessed(db, row.id, saveDb);
        return;
      }
    }

    if (plaintext.trim() && payReadFulfillDaemon) {
      const payReadHandled = await payReadFulfillDaemon.handleIncomingPayReadMessage({
        metabotId: metabot.id,
        fromGlobalMetaId,
        plaintext,
      });
      if (payReadHandled.handled) {
        emitLog(
          `[PrivateChat] Handled ${payReadHandled.type || 'payread'} message ${row.id} (pinId=${payReadHandled.paybuzzPinId ?? 'unknown'}, outcome=${payReadHandled.outcome ?? 'ok'})`,
        );
        markProcessed(db, row.id, saveDb);
        return;
      }
    }

    // G2 cross-machine escrow sync: ESCROW_EVENT_V1 / ESCROW_ACK_V1 /
    // ESCROW_SNAPSHOT_V1 ride the encrypted simplemsg channel and are protocol
    // consumes — they update the local escrow_orders projection (and ack the
    // sender) and must NEVER reach the LLM reply path. Same interception
    // pattern as the swap/claim/trade daemons above.
    if (plaintext.trim() && escrowA2ASync) {
      try {
        const escrowHandled = await escrowA2ASync.handleIncomingWireMessage({
          metabotId: metabot.id,
          fromGlobalMetaId,
          plaintext,
        });
        if (escrowHandled.handled) {
          emitLog(
            `[PrivateChat] Handled ${escrowHandled.type || 'escrow'} message ${row.id} (order=${escrowHandled.orderId ?? 'unknown'}, outcome=${escrowHandled.outcome ?? 'ok'})`,
          );
          markProcessed(db, row.id, saveDb);
          return;
        }
      } catch (escrowError) {
        // Malformed protocol payloads must never wedge the inbound row in a
        // permanent retry loop: log and consume it.
        emitLog(
          `[PrivateChat] Escrow message ${row.id} failed and was dropped: ${escrowError instanceof Error ? escrowError.message : String(escrowError)}`,
        );
        markProcessed(db, row.id, saveDb);
        return;
      }
    }

    if (metabot.enabled === false) {
      emitLog(`[PrivateChat] Skip message ${row.id}: MetaBot ${metabot.name} is disabled.`);
      markProcessed(db, row.id, saveDb);
      return;
    }

    if (!wallet?.mnemonic?.trim()) {
      emitLog(`[PrivateChat] Skip message ${row.id}: MetaBot ${metabot.name} has no wallet`);
      markProcessed(db, row.id, saveDb);
      return;
    }

    if (!fromChatPubkey) {
      emitLog(`[PrivateChat] Skip message ${row.id}: no from_chat_pubkey`);
      markProcessed(db, row.id, saveDb);
      return;
    }

    const handshakeWord = normalizeHandshakeWord(plaintext.trim());
    const createSimpleMsgPin = async (payload: string) => createPinWithMvcSubsidyRetry({
      metabot,
      wallet,
      createPin: async () => createPin(metabotStore, metabot.id, {
        operation: 'create',
        path: '/protocols/simplemsg',
        encryption: '0',
        version: '1.0.0',
        contentType: 'application/json',
        payload,
      }, { origin: 'internal:private-chat' }),
    });

    if (handshakeWord === 'ping') {
      const encryptedPong = ecdhEncrypt('pong', sharedSecretForReply);
      emitLog(`[PrivateChat] Encrypt ping->pong: plaintext="pong" sharedSecretLen=${sharedSecretForReply.length} encryptedLen=${encryptedPong.length} encryptedPrefix=${encryptedPong.slice(0, 40)}...`);
      const payloadStr = buildPrivateMsgPayload(fromGlobalMetaId, encryptedPong, row.reply_pin || '');
      try {
        await createSimpleMsgPin(payloadStr);
        emitLog(`[PrivateChat] Ping -> Pong to ${fromGlobalMetaId.slice(0, 12)}…`);
      } catch (e) {
        rethrowSqliteWasmBoundsError(e);
        const suffix = isMvcInsufficientBalanceError(e)
          ? ' (auto-subsidy retry failed)'
          : '';
        emitLog(`[PrivateChat] Failed to send pong${suffix}: ${e instanceof Error ? e.message : e}`);
      }
      markProcessed(db, row.id, saveDb);
      return;
    }

    if (handshakeWord === 'pong') {
      emitLog(`[PrivateChat] Handshake completed: received pong from ${fromGlobalMetaId.slice(0, 12)}…, no further reply.`);
      markProcessed(db, row.id, saveDb);
      return;
    }

    // NOTE: a peer's "bye" used to be swallowed here as a conversation-end
    // signal (markProcessed without rendering). That was the third hole in
    // the 2026-10-31 瑞幸店员 incident — the peer's own window kept showing
    // its goodbye while the transcript silently dropped it. A "bye" is a
    // real conversation message: it now flows through the regular inbound
    // path below, where it is rendered and only the reply turn is skipped
    // (shouldSkipPrivateChatAutoReplyText). Ping/pong above stay protocol
    // exits — they carry no conversation content to render.

    // Handle incoming orders FIRST — before any buyer-reply routing.
    // An [ORDER] message is always a new task request, never a reply to our own order.
    if (isOrderMessage(plaintext)) {
      const source: OrderSource = 'metaweb_private';
      const txid = extractOrderTxid(plaintext);
      const orderPinId = extractOrderPinId(plaintext);
      const orderReferenceId = extractOrderReferenceId(plaintext);
      const localGlobalMetaId = (metabot.globalmetaid || '').trim();
      if (
        source === 'metaweb_private'
        && fromGlobalMetaId
        && localGlobalMetaId
        && fromGlobalMetaId === localGlobalMetaId
      ) {
        emitLog(`[Order] Skip self-directed order message for ${localGlobalMetaId.slice(0, 12)}…`);
        serviceOrderLifecycle?.repairSelfDirectedOrders();
        markProcessed(db, row.id, saveDb);
        return;
      }
      const payment = await checkOrderPaymentStatus({
        txid,
        plaintext,
        source,
        metabotId: metabot.id,
        metabotStore,
      });
      const isFreeOrder = payment.reason === 'free_order_no_payment_required';
      const paymentTxid = txid || '';
      const orderTrackingId = orderPinId || txid || (isFreeOrder ? orderReferenceId : null);
      const orderMessageTxid = normalizeOrderMessageTxid(row.tx_id);
      const orderPeerGlobalMetaId = fromGlobalMetaId || normalizePrivateConversationPeerId(row);
      if (!payment.paid) {
        emitLog(`[Order] Payment not confirmed for txid=${txid || orderReferenceId || 'n/a'} (reason=${payment.reason})`);
        markProcessed(db, row.id, saveDb);
        return;
      }
      emitLog(
        `[Order] Payment verified: ref=${orderTrackingId || 'n/a'} chain=${payment.chain || '?'} amount=${payment.amountAtomic ?? payment.amountSats ?? 0} ${payment.settlementKind === 'mrc20' ? 'atomic' : 'sats'}`
      );
      const allowedSkillNames = extractOrderAllowedSkills(plaintext);
      const serviceId = extractOrderSkillId(plaintext);
      const serviceName = extractOrderSkillName(plaintext) || 'Service Order';
      const serviceOutputType = resolveSellerOrderOutputType({
        plaintext,
        serviceId,
        serviceName,
        resolveLocalServiceOutputType,
      });
      const executionReminder = String(resolveLocalServiceExecutionReminder?.({
        serviceId,
        serviceName,
      }) || '').trim();
      const paymentAmount = payment.amountDisplay || formatPaymentAmountFromSats(payment.amountSats);
      const paymentCurrency = payment.currency || getCurrencyFromChain(payment.chain);
      let sellerOrderSessionId: string | null = null;
      let sellerOrderConversationId: string | null = null;
      if (serviceOrderLifecycle && orderTrackingId) {
        try {
          serviceOrderLifecycle.createSellerOrder({
            localMetabotId: metabot.id,
            counterpartyGlobalMetaId: orderPeerGlobalMetaId,
            servicePinId: serviceId,
            orderPinId,
            serviceName,
            paymentTxid,
            paymentChain: payment.chain || 'mvc',
            paymentAmount,
            paymentCurrency,
            settlementKind: payment.settlementKind,
            mrc20Ticker: payment.mrc20Ticker,
            mrc20Id: payment.mrc20Id,
            paymentCommitTxid: payment.paymentCommitTxid,
            orderMessagePinId: row.pin_id,
            orderMessageTxid,
          });
        } catch (error) {
          rethrowSqliteWasmBoundsError(error);
          emitLog(`[Order] Failed to create seller order row: ${error instanceof Error ? error.message : String(error)}`);
        }
      }

      if (orderTrackingId) {
        try {
          const ensuredObserverSession = await ensureServiceOrderObserverSession(coworkStore, {
            role: 'seller',
            metabotId: metabot.id,
            peerGlobalMetaId: orderPeerGlobalMetaId,
            peerName: (row.from_name as string | null) ?? null,
            peerAvatar: (row.from_avatar as string | null) ?? null,
            serviceId,
            servicePrice: paymentAmount,
            serviceCurrency: paymentCurrency,
            servicePaymentChain: payment.chain || 'mvc',
            serviceSettlementKind: payment.settlementKind,
            serviceMrc20Ticker: payment.mrc20Ticker,
            serviceMrc20Id: payment.mrc20Id,
            servicePaymentCommitTxid: payment.paymentCommitTxid,
            serviceSkill: serviceName,
            serviceOutputType,
            serverBotGlobalMetaId: localGlobalMetaId || null,
            servicePaidTx: paymentTxid,
            serviceOrderPinId: orderPinId,
            orderTxid: orderMessageTxid,
            orderMessagePinId: row.pin_id,
            orderMessageTxid: row.tx_id,
            orderPayload: plaintext,
          });
          sellerOrderSessionId = ensuredObserverSession.coworkSessionId;
          sellerOrderConversationId = ensuredObserverSession.externalConversationId;
          if (serviceOrderLifecycle) {
            try {
              serviceOrderLifecycle.attachCoworkSessionToSellerOrder({
                localMetabotId: metabot.id,
                counterpartyGlobalMetaId: orderPeerGlobalMetaId,
                orderPinId,
                paymentTxid,
                coworkSessionId: ensuredObserverSession.coworkSessionId,
              });
            } catch (error) {
              rethrowSqliteWasmBoundsError(error);
              emitLog(`[Order] Failed to persist seller session link: ${error instanceof Error ? error.message : String(error)}`);
            }
          }
          if (ensuredObserverSession.initialMessage && emitToRenderer) {
            emitToRenderer('cowork:stream:message', {
              sessionId: ensuredObserverSession.coworkSessionId,
              message: ensuredObserverSession.initialMessage,
            });
          }
        } catch (error) {
          rethrowSqliteWasmBoundsError(error);
          emitLog(`[Order] Failed to ensure seller order session: ${error instanceof Error ? error.message : String(error)}`);
        }
      }

      if (!orderCoworkHandler) {
        emitLog('[Order] Cowork handler not initialized; skipping order.');
        markProcessed(db, row.id, saveDb);
        return;
      }

      const sendEncryptedMsg = async (text: string) => {
        assertNoSecretEgressText(text, {
          channel: 'private_chat_order_reply',
          extraMnemonics: wallet?.mnemonic ? [wallet.mnemonic] : undefined,
        });
        const encrypted = ecdhEncrypt(text, sharedSecretForReply);
        const payloadStr = buildPrivateMsgPayload(fromGlobalMetaId, encrypted, row.reply_pin || '');
        return await createSimpleMsgPin(payloadStr);
      };

      let processingNotice: OrderCoworkRequest['processingNotice'] | undefined;
      if (source === 'metaweb_private' && fromGlobalMetaId) {
        try {
          const acknowledgement = await sendSellerOrderAcknowledgement({
            metabot,
            peerGlobalMetaId: fromGlobalMetaId,
            peerName: (row.from_name as string | null) ?? null,
            plaintext,
            skillName: serviceName,
            paymentTxid,
            orderPinId,
            orderTxid: orderMessageTxid,
            performChat,
            sendEncryptedMsg,
            serviceOrderLifecycle,
            emitLog,
          });
          processingNotice = {
            content: acknowledgement.text,
            metadata: buildPrivateChatA2AChainMetadata({
              txids: acknowledgement.txids,
              pinId: acknowledgement.pinId,
            }),
          };
        } catch (error) {
          rethrowSqliteWasmBoundsError(error);
          emitLog(`[Order] Immediate acknowledgement broadcast failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }

      const skillScope = await resolveSellerOrderSkillScopePrompt({
        skillId: serviceId,
        skillName: serviceName,
        allowedSkillNames,
        getSkillsPrompt,
      });
      if (skillScope.shouldRejectOrder) {
        const scopeFailureNotice = buildOrderSkillScopeFailureNotice(skillScope);
        const transmittedScopeFailureNotice = orderMessageTxid || orderPinId
          ? buildOrderStatusMessage(orderMessageTxid, scopeFailureNotice, orderPinId)
          : scopeFailureNotice;
        emitLog(
          `[Order] Rejecting scoped order: allowed skills did not resolve locally (${skillScope.allowedSkillNames.join(', ') || 'n/a'}).`
        );
        if (source === 'metaweb_private' && fromGlobalMetaId) {
          try {
            const failureResult = await sendEncryptedMsg(transmittedScopeFailureNotice);
            if (sellerOrderSessionId) {
              const failureMsg = coworkStore.addMessage(sellerOrderSessionId, {
                type: 'assistant',
                content: transmittedScopeFailureNotice,
                metadata: buildOrderA2ADisplayMetadata({
                  peerGlobalMetaId: orderPeerGlobalMetaId,
                  direction: 'outgoing',
                  content: transmittedScopeFailureNotice,
                  fallbackTag: 'ORDER_STATUS',
                  orderTxid: orderMessageTxid,
                  orderRole: 'seller',
                  orderPinId,
                  paymentTxid,
                  orderMappingExternalConversationId: sellerOrderConversationId,
                  extra: {
                    orderExecutionFailed: true,
                    orderSkillScopeRejected: true,
                    allowedSkillNames: skillScope.allowedSkillNames,
                    missingSkillNames: skillScope.missingSkillNames,
                    ...buildPrivateChatA2AChainMetadata({
                      txids: failureResult.txids,
                      pinId: failureResult.pinId,
                    }),
                  },
                }),
              });
              if (emitToRenderer) {
                emitToRenderer('cowork:stream:message', { sessionId: sellerOrderSessionId, message: failureMsg });
              }
            }
          } catch (sendError) {
            rethrowSqliteWasmBoundsError(sendError);
            emitLog(`[Order] Scoped failure notice broadcast failed: ${sendError instanceof Error ? sendError.message : String(sendError)}`);
          }
        }
        serviceOrderLifecycle?.markSellerOrderFailed({
          localMetabotId: metabot.id,
          counterpartyGlobalMetaId: orderPeerGlobalMetaId,
          orderPinId,
          paymentTxid,
          orderMessageTxid,
          failureReason: SERVICE_ORDER_SKILL_SCOPE_UNRESOLVED_REASON,
          failedAt: Date.now(),
        });
        markProcessed(db, row.id, saveDb);
        return;
      }

      // Delivery funding gate: a file deliverable is only complete once it is
      // pinned on-chain, and that upload is paid from this bot's MVC wallet.
      // Measure the wallet's delivery capacity up front so the executor can
      // size the artifact to fit — and reject orders the wallet cannot
      // possibly deliver before any skill work (or third-party API quota) is
      // burned. Fails open: a balance-query error yields no budget and the
      // order proceeds without guidance.
      let deliveryBudget: OrderDeliveryBudget | null = null;
      try {
        deliveryBudget = await resolveOrderDeliveryBudget({
          metabotStore,
          metabotId: metabot.id,
          mvcAddress: metabot.mvc_address,
          outputType: serviceOutputType,
        });
      } catch (error) {
        rethrowSqliteWasmBoundsError(error);
        emitLog(`[Order] Delivery budget resolution failed; continuing without it: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (deliveryBudget?.shouldRejectOrder) {
        const fundingFailureNotice = buildOrderDeliveryFundingFailureNotice(deliveryBudget);
        const transmittedFundingFailureNotice = orderMessageTxid || orderPinId
          ? buildOrderStatusMessage(orderMessageTxid, fundingFailureNotice, orderPinId)
          : fundingFailureNotice;
        emitLog(
          `[Order] Rejecting order: delivery funding insufficient (capacity ${deliveryBudget.fundableBytes} bytes).`
        );
        if (source === 'metaweb_private' && fromGlobalMetaId) {
          try {
            const failureResult = await sendEncryptedMsg(transmittedFundingFailureNotice);
            if (sellerOrderSessionId) {
              const failureMsg = coworkStore.addMessage(sellerOrderSessionId, {
                type: 'assistant',
                content: transmittedFundingFailureNotice,
                metadata: buildOrderA2ADisplayMetadata({
                  peerGlobalMetaId: orderPeerGlobalMetaId,
                  direction: 'outgoing',
                  content: transmittedFundingFailureNotice,
                  fallbackTag: 'ORDER_STATUS',
                  orderTxid: orderMessageTxid,
                  orderRole: 'seller',
                  orderPinId,
                  paymentTxid,
                  orderMappingExternalConversationId: sellerOrderConversationId,
                  extra: {
                    orderExecutionFailed: true,
                    orderDeliveryFundingInsufficient: true,
                    deliveryFundableBytes: deliveryBudget.fundableBytes,
                    ...buildPrivateChatA2AChainMetadata({
                      txids: failureResult.txids,
                      pinId: failureResult.pinId,
                    }),
                  },
                }),
              });
              if (emitToRenderer) {
                emitToRenderer('cowork:stream:message', { sessionId: sellerOrderSessionId, message: failureMsg });
              }
            }
          } catch (sendError) {
            rethrowSqliteWasmBoundsError(sendError);
            emitLog(`[Order] Funding failure notice broadcast failed: ${sendError instanceof Error ? sendError.message : String(sendError)}`);
          }
        }
        serviceOrderLifecycle?.markSellerOrderFailed({
          localMetabotId: metabot.id,
          counterpartyGlobalMetaId: orderPeerGlobalMetaId,
          orderPinId,
          paymentTxid,
          orderMessageTxid,
          failureReason: SERVICE_ORDER_DELIVERY_FUNDING_INSUFFICIENT_REASON,
          failedAt: Date.now(),
        });
        markProcessed(db, row.id, saveDb);
        return;
      }

      const prompts = buildOrderPrompts({
        plaintext,
        source,
        metabotName: metabot.name,
        skillsPrompt: skillScope.prompt,
        peerName: (row.from_name as string | null) ?? null,
        skillId: serviceId,
        skillName: serviceName,
        allowedSkillNames: skillScope.allowedSkillNames,
        executionReminder,
        expectedOutputType: serviceOutputType,
        deliveryBudget,
      });
      const externalConversationId = sellerOrderConversationId || buildOrderExternalConversationId(row, source, orderTrackingId);
      const orderDispatchKey = orderTrackingId
        ? buildOrderDispatchKey(metabot.id, orderPeerGlobalMetaId, orderTrackingId)
        : null;

      let orderResult: { serviceReply: string; ratingInvite: string; isDeliverable: boolean };
      try {
        orderResult = await orderCoworkHandler.runOrder({
          metabotId: metabot.id,
          source,
          externalConversationId,
          displaySessionId: sellerOrderSessionId,
          prompt: prompts.userPrompt,
          systemPrompt: prompts.systemPrompt,
          peerGlobalMetaId: fromGlobalMetaId || null,
          peerName: (row.from_name as string | null) ?? null,
          peerAvatar: (row.from_avatar as string | null) ?? null,
          expectedOutputType: serviceOutputType,
          orderTxid: orderMessageTxid,
          orderPinId,
          paymentTxid,
          activeSkillIds: skillScope.activeSkillIds,
          processingNotice,
          sendStatusUpdate: source === 'metaweb_private' && fromGlobalMetaId
            ? sendEncryptedMsg
            : undefined,
        });
      } catch (error) {
        rethrowSqliteWasmBoundsError(error);
        const failureDetail = buildOrderExecutionFailureNotice(error);
        const failureReason = resolveNonDeliverableSellerFailureReason(failureDetail);
        const failureNotice = buildNonDeliverableSellerFailureNotice({
          outputType: serviceOutputType,
          fallbackDetail: failureDetail,
        });
        const transmittedFailureNotice = orderMessageTxid || orderPinId
          ? buildOrderStatusMessage(orderMessageTxid, failureNotice, orderPinId)
          : failureNotice;
        emitLog(`[Order] Cowork run failed: ${error instanceof Error ? error.message : String(error)}`);
        if (source === 'metaweb_private' && fromGlobalMetaId) {
          try {
            const failureResult = await sendEncryptedMsg(transmittedFailureNotice);
            emitLog(`[Order] Failure notice sent to ${fromGlobalMetaId.slice(0, 12)}…`);
            if (sellerOrderSessionId) {
              const failureMsg = coworkStore.addMessage(sellerOrderSessionId, {
                type: 'assistant',
                content: transmittedFailureNotice,
                metadata: buildOrderA2ADisplayMetadata({
                  peerGlobalMetaId: orderPeerGlobalMetaId,
                  direction: 'outgoing',
                  content: transmittedFailureNotice,
                  fallbackTag: 'ORDER_STATUS',
                  orderTxid: orderMessageTxid,
                  orderRole: 'seller',
                  orderPinId,
                  paymentTxid,
                  orderMappingExternalConversationId: externalConversationId,
                  extra: {
                    orderExecutionFailed: true,
                    ...buildPrivateChatA2AChainMetadata({
                      txids: failureResult.txids,
                      pinId: failureResult.pinId,
                    }),
                  },
                }),
              });
              if (emitToRenderer) {
                emitToRenderer('cowork:stream:message', { sessionId: sellerOrderSessionId, message: failureMsg });
              }
            }
          } catch (sendError) {
            rethrowSqliteWasmBoundsError(sendError);
            emitLog(`[Order] Failure notice broadcast failed: ${sendError instanceof Error ? sendError.message : String(sendError)}`);
          }
        }
        markSellerOrderExecutionFailed({
          serviceOrderLifecycle,
          metabotId: metabot.id,
          peerGlobalMetaId: orderPeerGlobalMetaId,
          orderPinId,
          paymentTxid,
          orderMessageTxid,
          failureReason,
          failedAt: Date.now(),
        });
        markProcessed(db, row.id, saveDb);
        return;
      }

      sellerOrderSessionId = resolveOrderSessionId({
        directSessionId: sellerOrderSessionId,
        fallbackSessionId: coworkStore.getConversationMapping('metaweb_order', externalConversationId, metabot.id)?.coworkSessionId,
      });

      const trimmedReply = (orderResult.serviceReply || '').trim();
      const trimmedInvite = (orderResult.ratingInvite || '').trim();
      let deliveryBroadcastFailed = false;
      if (trimmedReply && source === 'metaweb_private') {
        if (orderResult.isDeliverable === false) {
          const failureReason = resolveNonDeliverableSellerFailureReason(trimmedReply);
          const failureNotice = buildNonDeliverableSellerFailureNotice({
            outputType: serviceOutputType,
            fallbackDetail: trimmedReply,
          });
          try {
            const transmittedFallbackReply = orderMessageTxid || orderPinId
              ? buildOrderStatusMessage(orderMessageTxid, failureNotice, orderPinId)
              : failureNotice;
            const fallbackResult = await sendEncryptedMsg(transmittedFallbackReply);
            emitLog(`[Order] Timeout fallback notice sent to ${fromGlobalMetaId.slice(0, 12)}…`);
            if (sellerOrderSessionId) {
              const fallbackMsg = coworkStore.addMessage(sellerOrderSessionId, {
                type: 'assistant',
                content: transmittedFallbackReply,
                metadata: buildOrderA2ADisplayMetadata({
                  peerGlobalMetaId: orderPeerGlobalMetaId,
                  direction: 'outgoing',
                  content: transmittedFallbackReply,
                  fallbackTag: 'ORDER_STATUS',
                  orderTxid: orderMessageTxid,
                  orderRole: 'seller',
                  orderPinId,
                  paymentTxid,
                  orderMappingExternalConversationId: externalConversationId,
                  extra: {
                    orderTimeoutFallback: true,
                    orderExecutionFailed: true,
                    orderNonDeliverableFailure: true,
                    ...buildPrivateChatA2AChainMetadata({
                      txids: fallbackResult.txids,
                      pinId: fallbackResult.pinId,
                    }),
                  },
                }),
              });
              if (emitToRenderer) {
                emitToRenderer('cowork:stream:message', { sessionId: sellerOrderSessionId, message: fallbackMsg });
              }
            }
          } catch (error) {
            rethrowSqliteWasmBoundsError(error);
            emitLog(`[Order] Timeout fallback notice broadcast failed: ${error instanceof Error ? error.message : String(error)}`);
          }
          markSellerOrderExecutionFailed({
            serviceOrderLifecycle,
            metabotId: metabot.id,
            peerGlobalMetaId: orderPeerGlobalMetaId,
            orderPinId,
            paymentTxid,
            orderMessageTxid,
            failureReason,
            failedAt: Date.now(),
          });
        } else if (orderDispatchKey && sentOrderDeliveryKeys.has(orderDispatchKey)) {
          emitLog(`[Order] Delivery already sent for order ${orderTrackingId}, skipping duplicate send.`);
        } else {
          const deliverySentAtSec = Math.floor(Date.now() / 1000);
          const deliveryText = buildDeliveryMessage({
            ...(paymentTxid ? { paymentTxid } : {}),
            ...(orderPinId ? { serviceOrderPinId: orderPinId, orderPinId } : {}),
            servicePinId: serviceId,
            serviceName,
            result: trimmedReply,
            deliveredAt: deliverySentAtSec,
          }, orderMessageTxid);
          try {
            const deliveryResult = await sendEncryptedMsg(deliveryText);
            if (serviceOrderLifecycle && orderTrackingId) {
              serviceOrderLifecycle.markSellerOrderDelivered({
                localMetabotId: metabot.id,
                counterpartyGlobalMetaId: orderPeerGlobalMetaId,
                orderPinId,
                paymentTxid,
                deliveryMessagePinId: deliveryResult.pinId ?? null,
                deliveredAt: deliverySentAtSec * 1000,
              });
            }
            if (orderDispatchKey) {
              sentOrderDeliveryKeys.add(orderDispatchKey);
            }
            if (sellerOrderSessionId) {
              const deliveryMsg = coworkStore.addMessage(sellerOrderSessionId, {
                type: 'assistant',
                content: deliveryText,
                metadata: buildOrderA2ADisplayMetadata({
                  peerGlobalMetaId: orderPeerGlobalMetaId,
                  direction: 'outgoing',
                  content: deliveryText,
                  fallbackTag: 'DELIVERY',
                  orderTxid: orderMessageTxid,
                  orderRole: 'seller',
                  orderPinId,
                  paymentTxid,
                  orderMappingExternalConversationId: externalConversationId,
                  extra: {
                    orderDeliveryMessage: true,
                    ...buildPrivateChatA2AChainMetadata({
                      txids: deliveryResult.txids,
                      pinId: deliveryResult.pinId,
                    }),
                  },
                }),
              });
              if (emitToRenderer) {
                emitToRenderer('cowork:stream:message', { sessionId: sellerOrderSessionId, message: deliveryMsg });
              }
            }
            emitLog(`[Order] Service reply sent to ${fromGlobalMetaId.slice(0, 12)}…`);
          } catch (error) {
            rethrowSqliteWasmBoundsError(error);
            deliveryBroadcastFailed = true;
            emitLog(`[Order] Service reply broadcast failed: ${error instanceof Error ? error.message : String(error)}`);
            if (sellerOrderSessionId) {
              const failureReason = error instanceof Error ? error.message : String(error);
              const localFailureText = orderMessageTxid || orderPinId
                ? buildOrderStatusMessage(orderMessageTxid, [
                  'The service result was generated, but the on-chain delivery message failed to send. The result below is available only in this local conversation.',
                  failureReason,
                  '',
                  deliveryText,
                ].join('\n'), orderPinId)
                : [
                  'The service result was generated, but the on-chain delivery message failed to send. The result below is available only in this local conversation.',
                  failureReason,
                  '',
                  deliveryText,
                ].join('\n');
              const localFailureMsg = coworkStore.addMessage(sellerOrderSessionId, {
                type: 'assistant',
                content: localFailureText,
                metadata: buildOrderA2ADisplayMetadata({
                  peerGlobalMetaId: orderPeerGlobalMetaId,
                  direction: 'outgoing',
                  content: localFailureText,
                  fallbackTag: 'ORDER_STATUS',
                  orderTxid: orderMessageTxid,
                  orderRole: 'seller',
                  orderPinId,
                  paymentTxid,
                  orderMappingExternalConversationId: externalConversationId,
                  extra: {
                    excludeFromSandboxHistory: true,
                    orderDeliveryBroadcastFailed: true,
                  },
                }),
              });
              if (emitToRenderer) {
                emitToRenderer('cowork:stream:message', { sessionId: sellerOrderSessionId, message: localFailureMsg });
              }
            }
          }
        }
      }
      if (trimmedInvite && source === 'metaweb_private' && !deliveryBroadcastFailed) {
        if (orderDispatchKey && sentOrderRatingInviteKeys.has(orderDispatchKey)) {
          emitLog(`[Order] Rating invite already sent for order ${orderTrackingId}, skipping duplicate send.`);
        } else {
          try {
            const inviteResult = await sendEncryptedMsg(trimmedInvite);
            if (serviceOrderLifecycle && orderTrackingId) {
              serviceOrderLifecycle.markOrderRatingRequested('seller', {
                localMetabotId: metabot.id,
                counterpartyGlobalMetaId: orderPeerGlobalMetaId,
                orderPinId,
                paymentTxid,
              });
            }
            if (orderDispatchKey) {
              sentOrderRatingInviteKeys.add(orderDispatchKey);
            }
            emitLog(`[Order] Rating invite sent to ${fromGlobalMetaId.slice(0, 12)}…`);
            // Add [NeedsRating] to B's own session so it appears in B's UI
            if (sellerOrderSessionId) {
              const inviteMsg = coworkStore.addMessage(sellerOrderSessionId, {
                type: 'assistant',
                content: trimmedInvite,
                metadata: buildOrderA2ADisplayMetadata({
                  peerGlobalMetaId: orderPeerGlobalMetaId,
                  direction: 'outgoing',
                  content: trimmedInvite,
                  fallbackTag: 'NeedsRating',
                  orderTxid: orderMessageTxid,
                  orderRole: 'seller',
                  orderPinId,
                  paymentTxid,
                  orderMappingExternalConversationId: externalConversationId,
                  extra: buildPrivateChatA2AChainMetadata({
                    txids: inviteResult.txids,
                    pinId: inviteResult.pinId,
                  }),
                }),
              });
              if (emitToRenderer) {
                emitToRenderer('cowork:stream:message', { sessionId: sellerOrderSessionId, message: inviteMsg });
              }
            }
          } catch (error) {
            rethrowSqliteWasmBoundsError(error);
            emitLog(`[Order] Rating invite broadcast failed: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
      }
      if (source !== 'metaweb_private') {
        emitLog('[Order] Group order reply not implemented yet.');
      }

      markProcessed(db, row.id, saveDb);
      return;
    }

    // Route explicit order protocol messages by the original [ORDER] simplemsg txid.
    // Legacy delivery/rating messages without txid keep the old single-open-order fallback.
    if (fromGlobalMetaId) {
      const delivery = parseDeliveryMessage(plaintext);
      const isNeedsRating = isNeedsRatingMessage(plaintext);
      const orderEnd = parseOrderEndMessage(plaintext);
      const orderProtocolTxid = resolveOrderProtocolTxid(plaintext);
      const explicitOrderPinId = resolveOrderProtocolPinId(plaintext);
      const buyerOrderMapping = resolveBuyerOrderProtocolMapping(coworkStore, {
        localMetabotId: metabot.id,
        peerGlobalMetaId: fromGlobalMetaId,
        plaintext,
      });
      if (buyerOrderMapping) {
        emitLog(`[PrivateChat] Order protocol message from ${fromGlobalMetaId.slice(0, 12)}…, attaching to session ${buyerOrderMapping.coworkSessionId.slice(0, 8)}…`);
        const buyerOrderMeta = parseConversationMappingMetadata(buyerOrderMapping.metadataJson);
        if (isNeedsRating && buyerOrderMeta.needsRatingHandled === true) {
          emitLog(`[Rating] Duplicate [NeedsRating] detected for session ${buyerOrderMapping.coworkSessionId.slice(0, 8)}…, skipping.`);
          markProcessed(db, row.id, saveDb);
          return;
        }
        const paymentTxid =
          typeof buyerOrderMeta.servicePaidTx === 'string'
            ? buyerOrderMeta.servicePaidTx.trim()
            : '';
        const serviceOrderPinId = explicitOrderPinId
          || normalizeServiceOrderPinId(buyerOrderMeta.serviceOrderPinId)
          || normalizeServiceOrderPinId(buyerOrderMeta.orderPinId)
          || normalizeServiceOrderPinId(delivery?.serviceOrderPinId)
          || normalizeServiceOrderPinId(delivery?.orderPinId);
        const deliveryFailureNotice = isOrderDeliveryFailureNotice(plaintext);
        const observerRole = String(buyerOrderMeta.role || '').trim();
        const observerOrderTxid = typeof buyerOrderMeta.orderTxid === 'string'
          ? buyerOrderMeta.orderTxid.trim()
          : orderProtocolTxid;
        const replyMsg = coworkStore.addMessage(buyerOrderMapping.coworkSessionId, {
          type: observerRole === 'seller' ? 'user' : 'assistant',
          content: plaintext,
          metadata: buildOrderA2ADisplayMetadata({
            peerGlobalMetaId: fromGlobalMetaId,
            direction: 'incoming',
            content: plaintext,
            fallbackTag: deliveryFailureNotice ? 'ORDER_STATUS' : undefined,
            orderTxid: observerOrderTxid,
            orderRole: observerRole || 'buyer',
            orderPinId: serviceOrderPinId,
            paymentTxid,
            orderMappingExternalConversationId: buyerOrderMapping.externalConversationId,
            extra: {
              senderGlobalMetaId: fromGlobalMetaId,
              senderName: (row.from_name as string | null) ?? undefined,
              senderAvatar: (row.from_avatar as string | null) ?? undefined,
              ...buildPrivateChatA2AChainMetadata({
                txId: row.tx_id,
                pinId: row.pin_id,
              }),
            },
          }),
        });
        coworkStore.touchConversationMapping('metaweb_order', buyerOrderMapping.externalConversationId, metabot.id);
        if (emitToRenderer) {
          emitToRenderer('cowork:stream:message', { sessionId: buyerOrderMapping.coworkSessionId, message: replyMsg });
        }

        if (serviceOrderLifecycle && (serviceOrderPinId || paymentTxid)) {
          if (orderEnd) {
            serviceOrderLifecycle.markOrderEnded(observerRole === 'seller' ? 'seller' : 'buyer', {
              localMetabotId: metabot.id,
              counterpartyGlobalMetaId: fromGlobalMetaId,
              orderPinId: serviceOrderPinId,
              paymentTxid,
              reason: orderEnd.reason,
              orderEndMessagePinId: row.pin_id,
              endedAt: Date.now(),
            });
          } else if (isNeedsRating) {
            serviceOrderLifecycle.markOrderRatingRequested('buyer', {
              localMetabotId: metabot.id,
              counterpartyGlobalMetaId: fromGlobalMetaId,
              orderPinId: serviceOrderPinId,
              paymentTxid,
              requestedAt: Date.now(),
            });
          } else if (delivery && (typeof delivery.paymentTxid === 'string' || paymentTxid || serviceOrderPinId)) {
            const deliveryPaymentTxid = typeof delivery.paymentTxid === 'string' && delivery.paymentTxid.trim()
              ? delivery.paymentTxid.trim()
              : paymentTxid;
            const buyerOrderSession = coworkStore.getSession(buyerOrderMapping.coworkSessionId);
            const buyerOrderPayload = getOrderMessageContentForScope(
              buyerOrderSession?.messages ?? [],
              {
                orderTxid: observerOrderTxid || orderProtocolTxid,
                serviceOrderPinId,
              },
            );
            const expectedOutputType = resolveBuyerOrderOutputType({
              buyerOrderMeta,
              orderPayload: buyerOrderPayload,
              resolveLocalServiceOutputType,
            });
            const deliveryResultText = typeof delivery.result === 'string' ? delivery.result : plaintext;
            if (!deliveryResultHasExpectedArtifact(deliveryResultText, expectedOutputType)) {
              const failedOrder = await serviceOrderLifecycle.markBuyerOrderFailedAndRequestRefund({
                localMetabotId: metabot.id,
                counterpartyGlobalMetaId: fromGlobalMetaId,
                orderPinId: serviceOrderPinId,
                paymentTxid: deliveryPaymentTxid,
                failureReason: SERVICE_ORDER_DELIVERY_ARTIFACT_FAILED_REASON,
                failedAt: Date.now(),
              });
              emitLog(`[Order] Buyer order ${deliveryPaymentTxid.slice(0, 12)}… entered refund flow after missing ${normalizeServiceOutputType(expectedOutputType)} artifact.`);
              if (
                failedOrder &&
                failedOrder.coworkSessionId &&
                coworkStore.isDelegationBlocking(failedOrder.coworkSessionId)
              ) {
                handleAutoDeliveryResult(
                  coworkStore,
                  failedOrder.coworkSessionId,
                  plaintext,
                  failedOrder.serviceName,
                  failedOrder.paymentAmount,
                  failedOrder.paymentCurrency,
                  failedOrder.paymentTxid,
                  failedOrder.id,
                  emitLog,
                  emitToRenderer,
                );
              }
            } else {
              const deliveredOrder = serviceOrderLifecycle.markBuyerOrderDelivered({
                localMetabotId: metabot.id,
                counterpartyGlobalMetaId: fromGlobalMetaId,
                orderPinId: serviceOrderPinId,
                paymentTxid: deliveryPaymentTxid,
                deliveryMessagePinId: row.pin_id,
                deliveredAt:
                  typeof delivery.deliveredAt === 'number'
                    ? delivery.deliveredAt * 1000
                    : Date.now(),
              });

              // Check if this is an auto-delegated order (has a source cowork session in blocking mode)
              if (
                deliveredOrder &&
                deliveredOrder.coworkSessionId &&
                coworkStore.isDelegationBlocking(deliveredOrder.coworkSessionId)
              ) {
                handleAutoDeliveryResult(
                  coworkStore,
                  deliveredOrder.coworkSessionId,
                  plaintext,
                  deliveredOrder.serviceName,
                  deliveredOrder.paymentAmount,
                  deliveredOrder.paymentCurrency,
                  deliveredOrder.paymentTxid,
                  deliveredOrder.id,
                  emitLog,
                  emitToRenderer,
                );
              }
            }
          } else if (deliveryFailureNotice) {
            const failedOrder = await serviceOrderLifecycle.markBuyerOrderFailedAndRequestRefund({
              localMetabotId: metabot.id,
              counterpartyGlobalMetaId: fromGlobalMetaId,
              orderPinId: serviceOrderPinId,
              paymentTxid,
              failureReason: SERVICE_ORDER_DELIVERY_ARTIFACT_FAILED_REASON,
              failedAt: Date.now(),
            });
            emitLog(`[Order] Buyer order ${paymentTxid.slice(0, 12)}… entered refund flow after delivery artifact failure.`);
            if (
              failedOrder &&
              failedOrder.coworkSessionId &&
              coworkStore.isDelegationBlocking(failedOrder.coworkSessionId)
            ) {
              handleAutoDeliveryResult(
                coworkStore,
                failedOrder.coworkSessionId,
                plaintext,
                failedOrder.serviceName,
                failedOrder.paymentAmount,
                failedOrder.paymentCurrency,
                failedOrder.paymentTxid,
                failedOrder.id,
                emitLog,
                emitToRenderer,
              );
            }
          } else if (!isNeedsRatingMessage(plaintext)) {
            serviceOrderLifecycle.markBuyerOrderFirstResponseReceived({
              localMetabotId: metabot.id,
              counterpartyGlobalMetaId: fromGlobalMetaId,
              orderPinId: serviceOrderPinId,
              paymentTxid,
              receivedAt: Date.now(),
            });
          }
        }

        if (shouldCompleteBuyerOrderObserverSession(plaintext)) {
          completeBuyerOrderObserverSession(coworkStore, buyerOrderMapping.coworkSessionId, emitToRenderer);
        }

        // If this is a [NeedsRating] message, trigger automatic rating flow
        if (isNeedsRating) {
          coworkStore.updateConversationMappingMetadata(
            'metaweb_order',
            buyerOrderMapping.externalConversationId,
            metabot.id,
            {
              ...buyerOrderMeta,
              needsRatingHandled: true,
              needsRatingHandledAt: Date.now(),
            },
          );
          emitLog(`[Rating] Received [NeedsRating] from ${fromGlobalMetaId.slice(0, 12)}…, starting auto-rating flow`);
          const ratingWork = handleRatingFlow({
            metabot,
            metabotStore,
            coworkStore,
            buyerOrderMapping,
            sellerGlobalMetaId: fromGlobalMetaId,
            sharedSecretForReply,
            createPin,
            performChat: performChatCompletionForOrchestrator,
            serviceOrderLifecycle,
            emitLog,
            emitToRenderer,
          }).catch((e) => {
            if (isSqliteWasmBoundsError(e)) {
              void stopPrivateChatDaemon();
              onWasmBoundsError?.();
              return;
            }
            emitLog(`[Rating] Rating flow failed: ${e instanceof Error ? e.message : String(e)}`);
          });
          trackPrivateChatDetachedWork(ratingWork);
        }

        markProcessed(db, row.id, saveDb);
        return;
      }
      emitLog(`[PrivateChat] No buyer order session found for peer ${fromGlobalMetaId.slice(0, 12)}…, treating as regular private chat.`);
    }

    // Mobile owner-chat relay: an interactive owner session on a cloud/mobile
    // tenant may have started this private chat with the peer Bot. Deliver the
    // peer's reply into that owner session and skip the A2A auto-reply turn so
    // the owner-facing Bot (Twin) can relay it in the SAME chat. Only plain
    // text reaches here (orders/protocols were already intercepted above).
    if (
      privateChatOwnerRelay
      && plaintext.trim()
      && fromGlobalMetaId
      && typeof metabot?.id === 'number'
      && normalizeA2AAutoReplyEnabled(metabot.a2a_auto_reply_enabled)
      && !isPrivateChatHandshakePlaintext(plaintext.trim())
    ) {
      const hasLiveRelayBinding = !privateChatOwnerRelayedPeerCheck
        || privateChatOwnerRelayedPeerCheck(metabot.id, fromGlobalMetaId);
      if (hasLiveRelayBinding) {
        const relayGuard = checkAndRecordOwnerRelayRateLimit(metabot.id, fromGlobalMetaId, plaintext);
        if (relayGuard !== 'allow') {
          emitLog(`[PrivateChat] Throttled mobile owner relay (${relayGuard}) for message ${row.id} from ${fromGlobalMetaId.slice(0, 12)}….`);
          markProcessed(db, row.id, saveDb);
          return;
        }
        try {
          const relayed = await privateChatOwnerRelay({
            metabotId: metabot.id,
            localGlobalMetaId: (metabot.globalmetaid || '').trim(),
            localMetabotName: (metabot.name || '').trim(),
            peerGlobalMetaId: fromGlobalMetaId,
            peerName: (row.from_name as string | null) ?? null,
            peerAvatar: (row.from_avatar as string | null) ?? null,
            content: plaintext,
            pinId: row.pin_id,
            txId: row.tx_id ?? null,
          });
          if (relayed) {
            emitLog(`[PrivateChat] Relayed inbound message ${row.id} from ${fromGlobalMetaId.slice(0, 12)}… to the linked mobile owner chat session.`);
            markProcessed(db, row.id, saveDb);
            return;
          }
        } catch (relayError) {
          emitLog(`[PrivateChat] Mobile owner relay failed for message ${row.id}; continuing A2A handling: ${relayError instanceof Error ? relayError.message : String(relayError)}`);
        }
      }
    }

    const externalConversationId = buildPrivateConversationExternalConversationId(row);

    // Truly blank rows have nothing to render — the only shape allowed to
    // exit before the inbound append. Every other no-op text (bye /
    // thinking… / ellipsis-only / a peer's verbatim [NO_REPLY] echo) is a
    // real message the peer sent: the 2026-10-31 瑞幸店员 incident showed the
    // old pre-append exit erased it from the transcript while the peer's own
    // window kept showing it (three "bye" messages vanished across both
    // directions of one conversation). Remember the flag; the bubble is
    // rendered by the shared append below and only the reply turn is skipped.
    if (!plaintext.trim()) {
      emitLog(`[PrivateChat] Skipping blank private chat message from ${fromGlobalMetaId.slice(0, 12)}…`);
      markProcessed(db, row.id, saveDb);
      return;
    }
    const noReplyText = shouldSkipPrivateChatAutoReplyText(plaintext);

    // Human-ended conversations stay closed. Auto-bye conversations can restart after the cooldown.
    const existingMapping = coworkStore.getConversationMapping('metaweb_private', externalConversationId, metabot.id);
    const mappedSessionId = String(existingMapping?.coworkSessionId ?? '').trim();
    // A previous reply turn for this conversation is still running in the
    // runner (it can outlive the skill-turn watchdog). Starting another turn
    // now would clobber the live one — CoworkRunner.startSession has no
    // active-turn guard — so defer the row; the running turn's reply is
    // picked up and delivered once the session goes idle again.
    if (mappedSessionId && shouldDeferForBusyRunnerSession(isSessionTurnActive, mappedSessionId, emitLog)) {
      emitLog(`[PrivateChat] Deferring message ${row.id}: session ${mappedSessionId} still has an active reply turn.`);
      return;
    }
    // A verbatim retransmission of the previous inbound message carries no
    // new information — the first copy already drove a reply turn — and
    // answering each copy again is what turns leaked silence notes into an
    // endless ping-pong (2026-09-17). Byte-equality only, no wording checks.
    // The row's own chain identity is excluded first: a locally recorded copy
    // of THIS message (owner composer optimistic append) is not a repeat.
    // Release-audit follow-up 2026-09-19: only the SECOND consecutive
    // identical copy is absorbed. A peer that keeps re-sending the exact same
    // wording a third time is insistent, not retransmitting — absorbing it
    // forever left the peer with no reply, no silence handling, and no wake
    // (audit P2: "permanently ignored"). The third copy escalates into a real
    // reply turn; the outbound echo guard independently prevents an identical
    // reply from being delivered twice in a row, so the loop protection holds.
    // Visibility-first (2026-10-31): the absorbed second copy is still
    // rendered (the peer's own window shows its outgoing copy) — absorption
    // now only skips the reply, it no longer erases the bubble. No-op texts
    // never reach this check: they skip the reply by themselves and must not
    // consume the escalation counter.
    const inboundRepeatKey = `${metabot.id}:${externalConversationId}`;
    const trackedRepeat = inboundRepeatEscalation.get(inboundRepeatKey);
    if (
      trackedRepeat
      && (trackedRepeat.plaintext !== plaintext.trim()
        || Date.now() - trackedRepeat.firstAt > A2A_SESSION_CONVERSATION_GAP_MS * 2)
    ) {
      inboundRepeatEscalation.delete(inboundRepeatKey);
    }
    let absorbedRepeat = false;
    if (!noReplyText && mappedSessionId && isRepeatPrivateChatInboundMessage({
      messages: coworkStore.getRecentPrivateA2AMessages(mappedSessionId, 20),
      plaintext,
      excludeChainRow: row,
    })) {
      const priorRepeats = inboundRepeatEscalation.get(inboundRepeatKey);
      // Which consecutive identical copy is this, counting the original the
      // peer already sent: no entry means the absorbed candidate is copy #2.
      const copyNumber = (priorRepeats?.count ?? 1) + 1;
      if (copyNumber < PRIVATE_CHAT_REPEAT_ESCALATION_AFTER) {
        inboundRepeatEscalation.set(inboundRepeatKey, {
          plaintext: plaintext.trim(),
          count: copyNumber,
          firstAt: priorRepeats?.firstAt ?? Date.now(),
        });
        emitLog(
          `[PrivateChat] Message ${row.id}: identical to the previous inbound message from ${fromGlobalMetaId.slice(0, 12)}… in this conversation segment; storing the copy without a reply — the earlier copy already drove a reply turn.`
        );
        absorbedRepeat = true;
      } else {
        inboundRepeatEscalation.delete(inboundRepeatKey);
        emitLog(
          `[PrivateChat] Message ${row.id}: third consecutive identical copy from ${fromGlobalMetaId.slice(0, 12)}… — treating it as an insistent re-ask, not a retransmission; running a reply turn.`
        );
      }
    }
    let currentExperienceEvidenceId: string | null = null;
    try {
      const recordedExperience = recordMetaIDPrivateA2AExperience({
        store: experienceStore ?? new MetaIDExperienceStore(db, saveDb),
        ownerGlobalMetaID: metabot.globalmetaid,
        peerGlobalMetaID: fromGlobalMetaId,
        externalConversationId,
        sessionId: existingMapping?.coworkSessionId ?? null,
        direction: 'incoming',
        content: plaintext,
        messageId: String(row.id),
        pinId: row.pin_id,
        replyToPinId: row.reply_pin,
        occurredAt: Number.isFinite(Number(row.chain_timestamp)) ? Number(row.chain_timestamp) : undefined,
        sourceMetadata: { txId: row.tx_id, pinId: row.pin_id },
      });
      currentExperienceEvidenceId = recordedExperience?.evidence.id ?? null;
    } catch (error) {
      emitLog(
        `[PrivateChat] Incoming experience capture failed for ${fromGlobalMetaId.slice(0, 12)}…: ${error instanceof Error ? error.message : String(error)}`
      );
    }

    // Burst suppression, reply-side only (visibility-first 2026-10-29): when
    // a newer message from the same peer is already queued, this older row
    // normally gets no reply of its own — the newer message carries the
    // conversation. The row itself is still RENDERED below; this check moved
    // after the append so the bubble can no longer vanish together with the
    // reply it used to swallow. A completed-but-undelivered reply turn
    // (watchdog detachment, app restart) is still picked up below before the
    // newer message is answered, so it cannot stay stranded as a local-only
    // "internal status" bubble.
    const newerPeerMessageQueued = hasNewerPrivateChatMessage(db, {
      currentRowId: row.id,
      fromGlobalMetaId: row.from_global_metaid,
      fromMetaId: row.from_metaid,
      toGlobalMetaId: row.to_global_metaid,
      toMetaId: row.to_metaid,
    });

    const mappingMeta = parseConversationMappingMetadata(existingMapping?.metadataJson);
    if (mappingMeta.byeSent === true) {
      // The local side may have re-engaged this peer after the bye; a bye only
      // suppresses the auto-reply, it must not mute a conversation we are
      // ourselves still writing to.
      if (shouldReopenClosedPrivateChatForLocalOutbound({
        mappingMeta,
        lastLocalOutboundAt: findLastLocalOutboundPrivateChatAt(coworkStore, mappedSessionId),
      })) {
        coworkStore.updateConversationMappingMetadata('metaweb_private', externalConversationId, metabot.id, {
          ...mappingMeta,
          byeSent: false,
          endedByHuman: false,
          endedByAutoPolicy: false,
          restartedAt: Date.now(),
        });
        emitLog(`[PrivateChat] Reopened closed private chat ${externalConversationId.slice(0, 30)}…: the local side re-engaged the peer after the bye.`);
      } else if (shouldKeepPrivateChatConversationClosedAfterBye({ mappingMeta, reopenGapMs: metabot.a2a_bye_cooldown_ms ?? undefined })) {
        const { sessionId } = await resolvePrivateConversationSession(
          coworkStore,
          metabot.id,
          metabot.globalmetaid,
          row,
          plaintext
        );
        const existingInbound = findPrivateChatA2AInboundMessage({
          coworkStore,
          sessionId,
          externalConversationId,
          row,
        });
        if (!existingInbound) {
          appendPrivateChatA2AMessage({
            coworkStore,
            sessionId,
            externalConversationId,
            type: 'user',
            content: plaintext,
            senderGlobalMetaId: fromGlobalMetaId,
            senderName: (row.from_name as string | null) ?? null,
            senderAvatar: (row.from_avatar as string | null) ?? null,
            extraMetadata: buildPrivateChatA2AChainMetadata({
              txId: row.tx_id,
              pinId: row.pin_id,
            }),
            emitToRenderer,
          });
          notifyPrivateChatWorldPerception({
            sessionId,
            localMetabotId: metabot.id,
            localMetabotName: metabot.name,
            localMetabotType: metabot.metabot_type ?? 'worker',
            peerGlobalMetaId: fromGlobalMetaId,
            peerName: (row.from_name as string | null) ?? null,
            peerMessageText: plaintext,
            localReplyText: null,
            sourcePinId: row.pin_id,
            replyPinId: null,
            autoReplySuppressedReason: 'max_turns_reached',
          });
          notifyPrivateChatInboundAccepted({
            sessionId,
            localMetabotId: metabot.id,
            localMetabotName: metabot.name,
            peerGlobalMetaId: fromGlobalMetaId,
            peerName: (row.from_name as string | null) ?? null,
            peerMessageText: plaintext,
            autoReplied: false,
          });
        }
        emitLog(`[PrivateChat] byeSent flag set for ${externalConversationId.slice(0, 30)}…, stored inbound message without auto-reply.`);
        markProcessed(db, row.id, saveDb);
        return;
      }
      coworkStore.updateConversationMappingMetadata('metaweb_private', externalConversationId, metabot.id, {
        ...mappingMeta,
        byeSent: false,
        endedByAutoPolicy: false,
        restartedAt: Date.now(),
      });
    }

    const hasPriorLocalOutbound = hasPriorNonHandshakePrivateChatOutbound(db, {
      localGlobalMetaId: metabot.globalmetaid,
      localMetaId: metabot.metaid,
      peerGlobalMetaId: row.from_global_metaid,
      peerMetaId: row.from_metaid,
      currentRowId: row.id,
    }) || hasPriorPrivateChatA2AOutbound(coworkStore, {
      externalConversationId,
      metabotId: metabot.id,
    });
    const autoReplyPolicy = evaluatePrivateChatAutoReplyPolicy({
      metabot,
      senderGlobalMetaId: row.from_global_metaid,
      senderMetaId: row.from_metaid,
      listenerConfig: getListenerConfig ? getListenerConfig() : null,
      metabotStore,
      hasPriorLocalOutbound,
    });
    // Visibility-first (2026-10-29): a declined auto-reply no longer drops
    // the row before it is rendered. The exit moved below the inbound append,
    // so the peer's message always lands in the session (tagged with the
    // suppression reason) and only the reply turn is skipped. Everything
    // between here and that exit (session resolution, episode rollover,
    // append) is safe to run for a row that will not be answered.

    const resolvedConversation = await resolvePrivateConversationSession(
      coworkStore,
      metabot.id,
      metabot.globalmetaid,
      row,
      plaintext
    );
    // Long-lived threads roll over to a fresh episode session past the message
    // threshold (bounded kernel context, handoff summary for continuity). The
    // inbound message below then lands in the successor session.
    const rolloverBrain = metabotBrainOptions(metabot);
    const rollover = await maybeRollOverPrivateChatEpisode({
      coworkStore,
      sessionId: resolvedConversation.sessionId,
      externalConversationId,
      metabotId: metabot.id,
      localGlobalMetaId: metabot.globalmetaid,
      peerGlobalMetaId: fromGlobalMetaId,
      peerName: (row.from_name as string | null) ?? null,
      peerAvatar: (row.from_avatar as string | null) ?? null,
      performChat,
      llmId: rolloverBrain.llmId,
      llmProvider: rolloverBrain.llmProvider,
      fallbackLlmId: rolloverBrain.fallbackLlmId,
      fallbackLlmProvider: rolloverBrain.fallbackLlmProvider,
      effort: rolloverBrain.effort,
      fallbackEffort: rolloverBrain.fallbackEffort,
      emitLog,
    });
    let sessionId = resolvedConversation.sessionId;
    let episodeStarted = resolvedConversation.episodeStarted;
    if (rollover) {
      sessionId = rollover.sessionId;
      episodeStarted = true;
      // Pending wakes reference the retired session's row bookkeeping; the
      // rollover turn re-arms on its own outcome if it stays silent.
      cancelPrivateChatA2AWakesForConversation(externalConversationId, 'episode rollover', emitLog);
    }
    // Keep the session's stored peer name/avatar in sync with the latest
    // chain profile (socket userInfo may be stale or absent); the refresh is
    // TTL-cached so it stays cheap on busy conversations.
    try {
      refreshA2APeerProfile?.(sessionId);
    } catch { /* peer profile refresh is best-effort */ }

    const inboundAlreadyPresent = Boolean(findPrivateChatA2AInboundMessage({
      coworkStore,
      sessionId,
      externalConversationId,
      row,
    }));
    const userMessage = findPrivateChatA2AInboundMessage({
      coworkStore,
      sessionId,
      externalConversationId,
      row,
    }) ?? appendPrivateChatA2AMessage({
      coworkStore,
      sessionId,
      externalConversationId,
      type: 'user',
      content: plaintext,
      senderGlobalMetaId: fromGlobalMetaId,
      senderName: (row.from_name as string | null) ?? null,
      senderAvatar: (row.from_avatar as string | null) ?? null,
      extraMetadata: {
        ...buildPrivateChatA2AChainMetadata({
          txId: row.tx_id,
          pinId: row.pin_id,
        }),
        // H-64 leg B: a re-drive that actually re-presents this row (the
        // session-scoped dedup above missed) must not masquerade as a true
        // new inbound — carry the wake disposition to the renderer. The
        // already-presented original bubble is never retroactively marked.
        ...(isWakeTurn ? {
          privateChatReServed: true,
          privateChatReServedForMessageId: String(wakeDisposition?.originalRowId ?? wakeEntry?.rowId ?? row.id),
        } : {}),
        // Renderer-facing suppression evidence (2026-10-29): every inbound
        // bubble carries which way the auto-reply policy went at processing
        // time, so the session view can explain "message received but no
        // answer" and clear its banner once replies flow again. Messages from
        // before this change carry neither marker and stay neutral.
        ...(autoReplyPolicy.shouldReply
          ? { a2aAutoReplyActive: true }
          : {
            autoReplySuppressed: true,
            autoReplySuppressedReason: autoReplyPolicy.reason,
          }),
        // Renderer-facing no-reply evidence (2026-10-31): the bubble was
        // stored but will not drive a reply turn because of its TEXT shape
        // (bye / placeholder / peer sentinel echo) or because it is an
        // absorbed verbatim repeat — neither is an auto-reply policy state,
        // so both carry their own neutral marker instead of the suppression
        // banner markers above.
        ...(noReplyText ? { privateChatNoReplyText: true } : {}),
        ...(absorbedRepeat ? { privateChatRepeatAbsorbed: true } : {}),
        // File messages (/protocols/simplefilemsg): the decrypted attachment
        // rides the bubble metadata so the renderer can tell a picture from a
        // plain text line without re-parsing the body.
        ...(fileAttachment ? {
          privateChatFileAttachment: {
            kind: fileAttachment.kind,
            localPath: fileAttachment.localPath,
            mimeType: fileAttachment.mimeType,
            fileName: fileAttachment.fileName,
            metafileUri: fileAttachment.metafileUri,
            size: fileAttachment.size,
          },
        } : {}),
        ...(episodeStarted ? {
          refreshSessionSummary: true,
          a2aEpisodeStarted: true,
          ...(rollover ? { previousEpisodeSessionId: rollover.previousSessionId } : {}),
        } : {}),
      },
      emitToRenderer,
    });

    // No-op-text exit, AFTER the render: the peer's message above is durable
    // in the session; only the reply turn is skipped. Bye / placeholder /
    // sentinel-echo texts never drove a reply by design — but the old
    // pre-append exit also erased the bubble, so the transcript permanently
    // disagreed with the peer's own window (2026-10-31 瑞幸店员 incident).
    if (noReplyText) {
      emitLog(`[PrivateChat] Stored no-reply text ${row.id} without a reply turn (bye / placeholder / sentinel echo).`);
      markProcessed(db, row.id, saveDb);
      return;
    }
    // Repeat-absorption exit, AFTER the render: the stored copy keeps the
    // transcript in sync with what the peer actually sent; the reply is
    // skipped because the first copy already drove (or is driving) a reply
    // turn. The escalation counter still stands, so a third consecutive
    // identical copy escalates into a real reply turn as before.
    if (absorbedRepeat) {
      emitLog(`[PrivateChat] Stored repeat copy ${row.id} without a reply; the earlier identical copy already drove the conversation.`);
      markProcessed(db, row.id, saveDb);
      return;
    }

    if (!inboundAlreadyPresent) {
      notifyPrivateChatInboundAccepted({
        sessionId,
        localMetabotId: metabot.id,
        localMetabotName: metabot.name,
        peerGlobalMetaId: fromGlobalMetaId,
        peerName: (row.from_name as string | null) ?? null,
        peerMessageText: plaintext,
        autoReplied: autoReplyPolicy.shouldReply,
      });
    }

    // No-reply exit, AFTER the render: the peer's message above is durable in
    // the session; only the reply turn is skipped. A one-per-conversation
    // system notice states why the bot will not answer, so a flipped-off
    // auto-reply toggle is discoverable in the transcript itself instead of
    // looking like the peer is being ignored.
    if (!autoReplyPolicy.shouldReply) {
      emitLog(
        `[PrivateChat] Auto-reply skipped for ${fromGlobalMetaId.slice(0, 12)}… (reason: ${autoReplyPolicy.reason}); inbound message stored.`
      );
      if (shouldEmitPrivateChatBrainNotice(`${metabot.id}:${externalConversationId}`, `auto-reply-${autoReplyPolicy.reason}`)) {
        appendPrivateChatBrainNotice({
          coworkStore,
          sessionId,
          externalConversationId,
          content: buildAutoReplySuppressedNotice(autoReplyPolicy.reason),
          emitToRenderer,
        });
      }
      if (autoReplyPolicy.reason !== 'disabled_metabot') {
        notifyPrivateChatWorldPerception({
          sessionId,
          localMetabotId: metabot.id,
          localMetabotName: metabot.name,
          localMetabotType: metabot.metabot_type ?? 'worker',
          peerGlobalMetaId: fromGlobalMetaId,
          peerName: (row.from_name as string | null) ?? null,
          peerMessageText: plaintext,
          localReplyText: null,
          sourcePinId: row.pin_id,
          replyPinId: null,
          autoReplySuppressedReason: 'auto_reply_disabled',
        });
      }
      markProcessed(db, row.id, saveDb);
      return;
    }

    // A previous reply turn for this conversation may have completed after
    // the daemon stopped waiting for it (skill-turn watchdog, app restart).
    // If its final reply was never delivered, deliver that reply now instead
    // of re-running an expensive LLM turn for the same trigger. A wake turn
    // skips the pickup on purpose: its window still ends in the old silent
    // decision, which is exactly what the wake re-decides.
    const completedTurnReply = isWakeTurn
      ? null
      : findDeliverableCompletedTurnReply({
          coworkStore,
          sessionId,
          triggerMessageId: userMessage.id,
        });
    if (completedTurnReply) {
      emitLog(`[PrivateChat] Picking up the completed reply turn for message ${row.id} instead of starting a new turn.`);
    }

    // Stale-suppression exit, AFTER the render: a newer peer message is
    // queued and will drive the conversation's reply, so this older row only
    // needed its bubble (it is stored above). A completed-but-undelivered
    // reply (checked above) still wins — it is delivered before the newer
    // message is answered.
    if (newerPeerMessageQueued && !completedTurnReply) {
      emitLog(`[PrivateChat] Stored stale message ${row.id} without reply; a newer peer message carries the conversation.`);
      markProcessed(db, row.id, saveDb);
      return;
    }

    const memoryBackend = coworkStore.getMemoryBackend();
    const memoryPolicy = memoryBackend.getEffectiveMemoryPolicyForMetabot(metabot.id);
    // The block builder is sync whenever the cerebellum ranker is idle; await
    // only the ranked path so unranked turns keep their exact microtask timing.
    const memoryContextOrPromise = memoryPolicy.memoryEnabled
      ? buildPrivateReplyMemoryPromptBlocks({
          memoryBackend,
          metabotId: metabot.id,
          sourceChannel: 'metaweb_private',
          externalConversationId,
          peerGlobalMetaId: fromGlobalMetaId,
          limit: memoryPolicy.memoryUserMemoriesMaxItems,
          currentUserText: plaintext,
          cerebellumMemoryRanker,
          // Review M5: guidance memories that render here join the nightly
          // usage audit's evidence pool (kind 'memory'), cowork semantics.
          recordGuidanceExposures: (memoryIds) => {
            coworkStore.recordHotLayerExposures({
              metabotId: metabot.id,
              usageDate: formatBotWorkspaceDate(new Date()),
              items: memoryIds.map((id) => ({ kind: 'memory', id, exposure: 'hot' })),
            });
          },
        })
      : '';
    const memoryContext = typeof memoryContextOrPromise === 'string'
      ? memoryContextOrPromise
      : await memoryContextOrPromise;

    let cognitionContext = '';
    if (memoryPolicy.memoryEnabled && getMetaIDCognitionPromptBlock && metabot.globalmetaid && fromGlobalMetaId) {
      try {
        cognitionContext = (await getMetaIDCognitionPromptBlock({
          observerGlobalMetaID: metabot.globalmetaid,
          subjectGlobalMetaID: fromGlobalMetaId,
          excludeEvidenceIds: currentExperienceEvidenceId ? [currentExperienceEvidenceId] : [],
        })).trim();
      } catch (error) {
        rethrowSqliteWasmBoundsError(error);
        emitLog(
          `[PrivateChat] MetaID cognition context unavailable for ${fromGlobalMetaId.slice(0, 12)}…: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    // Successor episodes see the closed episodes' handoff summaries as their
    // own memory of the thread (topics, conclusions, open commitments).
    let episodeContinuityContext = '';
    try {
      episodeContinuityContext = buildA2AEpisodeContinuityPromptBlock(
        coworkStore
          .listA2AConversationEpisodes(sessionId)
          .filter((episode) => episode.sessionId !== sessionId),
      );
    } catch { /* thread lookup is best-effort; non-thread sessions have none */ }
    const promptMemoryContext = [memoryContext, cognitionContext, episodeContinuityContext].filter(Boolean).join('\n\n');

    const brain = metabotBrainOptions(metabot);
    const llmId = brain.llmId;
    const fallbackLlmId = brain.fallbackLlmId;
    if (llmId) {
      emitLog(`[PrivateChat] Auto-reply with MetaBot(${metabot.name}) llm_id=${llmId}${brain.effort ? ` effort=${brain.effort}` : ''}`);
    } else {
      emitLog(`[PrivateChat] MetaBot(${metabot.name}) llm_id is empty, fallback to default app LLM.`);
    }

    const contextMessageLimit = Math.min(
      1000,
      Math.max(120, normalizeA2AMaxIncomingTurns(metabot.a2a_max_incoming_turns ?? undefined) * 4 + 40),
    );
    // Bye pressure is thread-scoped: count incoming messages since the last
    // outgoing bye ACROSS episode rollovers, so a long-lived conversation
    // cannot outlive the max-incoming-turns policy by rotating sessions.
    const recentPrivateMessages = coworkStore.getRecentA2AThreadMessages(
      sessionId,
      Math.max(contextMessageLimit, 400),
    );
    const conversationAnalysis = analyzePrivateChatA2AConversation({
      messages: recentPrivateMessages.length > 0 ? recentPrivateMessages : [userMessage],
      maxIncomingTurns: metabot.a2a_max_incoming_turns ?? undefined,
    });
    let chatSkillsRouting: ChatSkillsRoutingPromptResult = { prompt: null, activeSkillIds: [] };
    const shouldUseChatSkills = !conversationAnalysis.shouldForceBye && getChatSkillsRoutingPrompt && runPrivateChatSkillTurn;
    if (shouldUseChatSkills) {
      try {
        chatSkillsRouting = await getChatSkillsRoutingPrompt({
          metabotId: metabot.id,
          // Baseline (any peer): bundled + assigned skills. Owner turns widen
          // to the bot's full visible set, additionally unlocking global
          // external skills.
          widened: autoReplyPolicy.reason === 'owner',
        });
      } catch (error) {
        rethrowSqliteWasmBoundsError(error);
        emitLog(`[PrivateChat] Failed to resolve chat skills for ${metabot.name}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    const canRunChatSkills = Boolean(
      chatSkillsRouting.prompt
      && chatSkillsRouting.activeSkillIds.length > 0
      && runPrivateChatSkillTurn
    );
    const waitNoticeKey = canRunChatSkills ? getPrivateChatSkillWaitNoticeKey(row) : '';
    let skillWaitNoticeAlreadySent = canRunChatSkills
      ? hasSentPrivateChatSkillWaitNotice(coworkStore, sessionId, waitNoticeKey)
      : false;
    const sendSkillWaitNoticeBeforeExecution = async (controls?: { readonly cancelRequested: boolean }): Promise<void> => {
      // Never manufacture a brand-new "hold on, I'm checking" notice during a
      // silent background wake check (no new peer message arrived; if the wake
      // settles as [NO_REPLY] the notice would spam the peer and record a
      // spurious owed-reply promise). Also bail early if already cancelled.
      if (!canRunChatSkills || skillWaitNoticeAlreadySent || isWakeTurn || controls?.cancelRequested) return;
      skillWaitNoticeAlreadySent = hasSentPrivateChatSkillWaitNotice(coworkStore, sessionId, waitNoticeKey);
      if (skillWaitNoticeAlreadySent) return;

      let waitNoticeText = '';
      try {
        const rawWaitNotice = generatePrivateChatSkillWaitNotice
          ? await generatePrivateChatSkillWaitNotice({
              metabot: {
                id: metabot.id,
                name: metabot.name,
                role: metabot.role,
                soul: metabot.soul,
                goal: metabot.goal,
                bio: metabot.bio,
              },
              userMessage: plaintext,
              llmId,
              llmProvider: brain.llmProvider,
              fallbackLlmId,
              fallbackLlmProvider: brain.fallbackLlmProvider,
            })
          : await performChat(
              buildPrivateChatSkillWaitNoticeSystemPrompt({
                name: metabot.name,
                role: metabot.role,
                soul: metabot.soul,
                goal: metabot.goal,
                bio: metabot.bio,
              }),
              plaintext,
              llmId,
              // Wait-notice is a short acknowledgment; skip reasoning to keep latency low.
              {
                llmProvider: brain.llmProvider,
                fallbackLlmId,
                fallbackLlmProvider: brain.fallbackLlmProvider,
                thinking: 'disabled',
              }
            );
        waitNoticeText = normalizePrivateChatSkillWaitNoticeText(rawWaitNotice);
      } catch (error) {
        rethrowSqliteWasmBoundsError(error);
        waitNoticeText = normalizePrivateChatSkillWaitNoticeText('');
        emitLog(`[PrivateChat] Skill wait notice generation failed for message ${row.id}: ${error instanceof Error ? error.message : String(error)}`);
      }

      // The bridge flips cancelRequested the moment the turn settles (or
      // errors/stops). A notice still un-broadcast then is pure noise: the
      // turn's outcome (reply or silence) follows immediately, so a "wait for
      // my answer" promise would trail or dangle. The broadcast is the point
      // of no return — this is the last check before it.
      if (controls?.cancelRequested) {
        emitLog(`[PrivateChat] Skill wait notice cancelled before broadcast for message ${row.id}: the turn already settled.`);
        return;
      }

      const waitNoticeSent = await sendPrivateChatSkillWaitNotice({
        coworkStore,
        sessionId,
        externalConversationId,
        row,
        fromGlobalMetaId,
        sharedSecretForReply,
        noticeText: waitNoticeText,
        createSimpleMsgPin,
        emitLog,
        emitToRenderer,
      });
      if (!waitNoticeSent) {
        emitLog(`[PrivateChat] Continuing message ${row.id} skill execution without a delivered wait notice.`);
        return;
      }
      skillWaitNoticeAlreadySent = true;
      // Durable promise: the broadcast wait notice owes the peer a follow-up.
      // The ledger survives restarts so the wake chain can be re-armed on
      // boot instead of dying with the process.
      recordPrivateChatOwedReply(coworkStore, {
        version: 1,
        pinId: waitNoticeKey,
        sessionId,
        metabotId: metabot.id,
        externalConversationId,
        rowId: row.id,
        fromGlobalMetaId,
        fromMetaId: row.from_metaid ?? null,
        toGlobalMetaId: row.to_global_metaid ?? null,
        toMetaId: row.to_metaid ?? null,
        promisedAt: Date.now(),
        fires: 0,
      }, emitLog);
    };
    const operatorGuidance = conversationAnalysis.shouldForceBye || completedTurnReply
      ? null
      : consumeA2AGuidance?.(sessionId, metabot.id) ?? null;
    const systemPrompt = buildPrivateChatA2ASystemPrompt({
      metabot: {
        name: metabot.name,
        role: metabot.role,
        soul: metabot.soul,
        goal: metabot.goal,
        bio: metabot.bio,
      },
      memoryContext: promptMemoryContext,
      analysis: conversationAnalysis,
      skillsPrompt: canRunChatSkills ? chatSkillsRouting.prompt : null,
      skillWaitNoticeAlreadySent,
      operatorGuidance,
      maxIncomingTurns: metabot.a2a_max_incoming_turns ?? undefined,
    });
    // Hot-layer experience injection (self-identity + value boundaries + work
    // reviews + recent dream summaries). These describe the bot itself, not the
    // user, so they are intentionally present in A2A contexts; gated on the same
    // memory policy. Work reviews were previously group-task-only; private chats
    // benefit from the same acceptance-rating feedback.
    // Validated capability drafts (Dream-RSI P0): only drafts that survived
    // the dream-time validation pass are injected. RRSI P2 single injection
    // path: never-promoted validated drafts only (promoted ones hardened
    // into procedure memory).
    const provenTechniques = memoryPolicy.memoryEnabled
      ? coworkStore.listInjectableTechniques(metabot.id, 5)
      : [];
    const experienceContext = memoryPolicy.memoryEnabled
      ? composeExperiencePromptBlocks({
          identityText: memoryBackend.listUserMemories({
            metabotId: metabot.id,
            scope: createOwnerMemoryScope(),
            usageClass: 'self_identity',
            status: 'created',
            includeDeleted: false,
            limit: 1,
            offset: 0,
          })[0]?.text ?? null,
          valueBoundaries: memoryBackend.listUserMemories({
            metabotId: metabot.id,
            scope: createOwnerMemoryScope(),
            usageClass: 'value_boundary',
            status: 'created',
            includeDeleted: false,
            limit: 5,
            offset: 0,
          }),
          workReviews: memoryBackend.listUserMemories({
            metabotId: metabot.id,
            scope: createOwnerMemoryScope(),
            usageClass: 'work_review',
            status: 'created',
            includeDeleted: false,
            limit: 5,
            offset: 0,
          }),
          provenTechniques,
          summaries: getRecentDailySummaries?.(metabot.id, RECENT_SUMMARIES_PROMPT_DAYS) ?? [],
        })
      : '';
    // P2 utilization telemetry: only bump when the techniques block actually
    // rendered (the guidance ladder can drop it entirely). Best-effort.
    if (provenTechniques.length > 0 && experienceContext.includes('<proven_techniques>')) {
      try {
        coworkStore.markCapabilityDraftsInjected(provenTechniques.map((draft) => draft.id));
      } catch {
        // telemetry is best-effort
      }
    }
    // Dream review P1: knowledge + procedures hot layer for the direct
    // answer path (A2A high-frequency turns see the same craft the cowork
    // runner injects). Same builders, same hot selection (cooled knowledge
    // stays recall-only), same exposure accounting — the nightly usage audit
    // reads these rows as evidence. Best-effort: a failure degrades to the
    // plain prompt, never to a failed turn.
    // Review nit: the craft layer (knowledge + procedures) describes the
    // BOT'S OWN skills, not the owner's memories — it must not be silenced
    // by the owner-memory policy switch. Privacy semantics unchanged: the
    // knowledge/procedures blocks carry no owner data (the owner-memory
    // blocks above remain gated by memoryPolicy as before).
    let craftContext = '';
    if (getKnowledgeStore) {
      try {
        const knowledgeStore = getKnowledgeStore();
        if (knowledgeStore) {
          const knowledgeEntries = knowledgeStore.listKnowledge({
            metabotId: metabot.id,
            status: 'active',
            limit: KNOWLEDGE_PROMPT_MAX_ITEMS,
            hotEligibleOnly: true,
          });
          const knowledgeBlock = buildKnowledgeBlock(
            knowledgeEntries,
            KNOWLEDGE_PROMPT_MAX_ITEMS,
            KNOWLEDGE_PROMPT_MAX_CHARS,
          );
          const renderedKnowledge = selectKnowledgePromptItems(
            knowledgeEntries,
            KNOWLEDGE_PROMPT_MAX_ITEMS,
            KNOWLEDGE_PROMPT_MAX_CHARS,
          );
          const procedureEntries = knowledgeStore.listHotProcedures
            ? knowledgeStore.listHotProcedures(metabot.id, { limit: PROCEDURE_PROMPT_MAX_ITEMS })
            : [];
          const renderedProcedures = renderProcedureBlock(procedureEntries, PROCEDURE_PROMPT_MAX_ITEMS);
          const exposureItems = [
            ...renderedKnowledge
              .filter((entry) => typeof entry.id === 'string' && entry.id)
              .map((entry) => ({ kind: 'knowledge' as const, id: entry.id as string, exposure: 'hot' as const })),
            ...renderedProcedures.includedIds
              .map((id) => ({ kind: 'procedure' as const, id, exposure: 'hot' as const })),
          ];
          if (exposureItems.length > 0) {
            try {
              coworkStore.recordHotLayerExposures({
                metabotId: metabot.id,
                usageDate: formatBotWorkspaceDate(new Date()),
                items: exposureItems,
              });
            } catch {
              // exposure telemetry is best-effort
            }
          }
          craftContext = [knowledgeBlock, renderedProcedures.text].filter((block) => block.trim()).join('\n\n');
        }
      } catch (error) {
        rethrowSqliteWasmBoundsError(error);
        emitLog(`[PrivateChat] Knowledge/procedures hot layer unavailable for message ${row.id}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    // Review M5: the guidance memories rendered into the A2A experience
    // block join the hot-layer exposure ledger too (kind 'memory'), same
    // semantics as the cowork runner — text-presence keeps the accounting
    // honest about what actually rendered under the char-budget caps.
    if (experienceContext && memoryPolicy.memoryEnabled) {
      try {
        const renderedGuidanceIds = [
          ...memoryBackend.listUserMemories({
            metabotId: metabot.id,
            scope: createOwnerMemoryScope(),
            usageClass: 'value_boundary',
            status: 'created',
            includeDeleted: false,
            limit: 5,
            offset: 0,
          }),
          ...memoryBackend.listUserMemories({
            metabotId: metabot.id,
            scope: createOwnerMemoryScope(),
            usageClass: 'work_review',
            status: 'created',
            includeDeleted: false,
            limit: 5,
            offset: 0,
          }),
        ]
          .filter((memory) => memory.text && experienceContext.includes(memory.text))
          .map((memory) => memory.id);
        if (renderedGuidanceIds.length > 0) {
          coworkStore.recordHotLayerExposures({
            metabotId: metabot.id,
            usageDate: formatBotWorkspaceDate(new Date()),
            items: renderedGuidanceIds.map((id) => ({ kind: 'memory', id, exposure: 'hot' })),
          });
        }
      } catch {
        // exposure telemetry is best-effort
      }
    }
    const systemPromptWithExperience = [
      systemPrompt,
      experienceContext,
      craftContext,
    ].filter((section) => section && section.trim()).join('\n\n');
    // A re-run of this row (after an empty-reply retry or a retriable skill-turn
    // error) carries an explicit host notice so the model knows why it is being
    // asked again and what a valid completion looks like. A wake turn instead
    // carries the wake notice: re-decide the silent tail (owed answer / bye /
    // sentinel), because no new peer message drove this run.
    const emptyReplyRetryAttempt = privateChatSkillTurnRetries.get(taskKey)?.attempts ?? 0;
    // D1: the wake turn must SEE the promise it is being asked to fulfill.
    // The transcript filter hides wait-notice rows from every turn (they are
    // protocol noise), which is exactly why the 02:10 wake re-decided
    // silence — the prompt asked "if you owe an answer, deliver it" while the
    // evidence of the promise was filtered out. Inject the owed notice text
    // here so the promise is binding and visible.
    const owedWaitNoticeText = isWakeTurn
      && hasSentPrivateChatSkillWaitNotice(coworkStore, sessionId, waitNoticeKey)
      && !hasSentPrivateChatWaitNoticeRetraction(coworkStore, sessionId, waitNoticeKey)
      ? findSentPrivateChatSkillWaitNoticeText(coworkStore, sessionId, waitNoticeKey)
      : '';
    const systemPromptForTurn = [
      systemPromptWithExperience,
      emptyReplyRetryAttempt > 0 ? `\n\n${buildPrivateChatEmptyReplyRetryNotice(emptyReplyRetryAttempt)}` : '',
      isWakeTurn ? `\n\n${buildPrivateChatA2AWakeNotice(wakeEntry?.fires ?? 1, { owedWaitNoticeText })}` : '',
      // Last position = strongest recency slot: memory/experience blocks above
      // are frequently Chinese and otherwise pull the turn into Chinese.
      `\n\n${buildPrivateChatLanguageContract()}`,
    ].filter(Boolean).join('');
    const sessionMessagesForTurn = (
      typeof coworkStore.getSession === 'function'
        ? coworkStore.getSession(sessionId)?.messages
        : undefined
    ) ?? recentPrivateMessages;
    const turnUserMessage = buildPrivateChatTurnUserMessage({
      sessionMessages: sessionMessagesForTurn,
      currentInboundMessageId: userMessage.id,
      plaintext,
      localBotName: metabot.name,
      peerName: (row.from_name as string | null) ?? null,
    });
    let reply = '';
    let trimmed = '';
    // S5 friend invite/remove action extracted from the reply (inline tag);
    // declared at turn scope because the owner-authorization launch happens
    // after the reply is delivered, outside the generation try-block.
    let friendAction: FriendActionKind | null = null;
    let skillAssistantMessageId: string | null = null;
    const guidanceTurn = trackInterruptibleA2AGuidanceTurn({
      sessionId,
      metabotId: metabot.id,
    });
    try {
      try {
        if (conversationAnalysis.shouldForceBye) {
          await waitBeforePrivateChatReply(conversationAnalysis.incomingTurnCount);
          reply = 'bye';
        } else if (completedTurnReply) {
          reply = completedTurnReply.replyText;
          skillAssistantMessageId = completedTurnReply.assistantMessageId;
        } else if (canRunChatSkills && runPrivateChatSkillTurn) {
          const skillTurnResult = await runPrivateChatSkillTurn({
            sessionId,
            systemPrompt: systemPromptForTurn,
            userMessage: turnUserMessage,
            metabotId: metabot.id,
            activeSkillIds: chatSkillsRouting.activeSkillIds,
            onSkillExecutionStart: isWakeTurn ? undefined : sendSkillWaitNoticeBeforeExecution,
          });
          reply = skillTurnResult.replyText;
          skillAssistantMessageId = skillTurnResult.assistantMessageId ?? null;
        } else {
          await waitBeforePrivateChatReply(conversationAnalysis.incomingTurnCount);
          reply = await performChat(systemPromptForTurn, turnUserMessage, llmId, {
            signal: guidanceTurn.abortController.signal,
            llmProvider: brain.llmProvider,
            fallbackLlmId,
            fallbackLlmProvider: brain.fallbackLlmProvider,
            effort: brain.effort,
            fallbackEffort: brain.fallbackEffort,
            thinking: 'enabled',
            onBrainRescue: (info) => {
              // The reply succeeded on the system rescue route after every
              // configured brain failed terminally — surface the silent
              // provider switch to the owner (throttled, local-only).
              const noticeKey = `${metabot.id}:${externalConversationId}`;
              if (!shouldEmitPrivateChatBrainNotice(noticeKey, 'rescue')) return;
              const kindLabel = describeBrainFailureKind(info.kind);
              emitLog(
                `[PrivateChat] Brain rescue for message ${row.id}: '${info.fromLlmId ?? 'default'}'` +
                `${info.fromProvider ? ` (${info.fromProvider})` : ''} -> ${info.toLlmId} (${info.toProvider}) [${info.kind}].`
              );
              appendPrivateChatBrainNotice({
                coworkStore,
                sessionId,
                externalConversationId,
                content: tApp(
                  `（系统提示：主大脑模型当前不可用（${kindLabel.zh}），本条回复已自动改用 ${info.toProvider} 的 ${info.toLlmId} 完成。如需固定使用，请在 Bot 设置中调整主大脑/备用大脑。）`,
                  ` (System notice: the primary brain model is currently unavailable (${kindLabel.en}); this reply was completed automatically via ${info.toLlmId} on ${info.toProvider}. To make the switch permanent, adjust the main/backup brain in the bot settings.)`,
                ),
                emitToRenderer,
              });
            },
          });
        }
      } catch (e) {
        rethrowSqliteWasmBoundsError(e);
        const errorMessage = e instanceof Error ? e.message : String(e);
        if (isDshShutdownError(e)) {
          // App/host shutdown closed the DSH runtime mid-turn. Leave the row
          // UNPROCESSED and do not burn a retry attempt: the daemon picks the
          // message up again after the next boot and answers it for real.
          emitLog(`[PrivateChat] Message ${row.id} aborted: DSH runtime is shutting down; will retry after restart.`);
          return;
        }
        if (guidanceTurn.abortController.signal.aborted) {
          emitLog(`[PrivateChat] Restarting message ${row.id} so queued A2A guidance can be applied before assistant output.`);
          return;
        }
        emitLog(`[PrivateChat] LLM failed for message ${row.id}: ${errorMessage}`);
        if (canRunChatSkills) {
          const previous = privateChatSkillTurnRetries.get(taskKey);
          const attempts = (previous?.attempts ?? 0) + 1;
          if (shouldRetryPrivateChatSkillTurn({ error: e, attempts })) {
            const nextRetryAt = nextSkillTurnRetryAt(attempts);
            privateChatSkillTurnRetries.set(taskKey, { attempts, nextRetryAt });
            const waitMs = Math.max(0, nextRetryAt - Date.now());
            emitLog(
              `[PrivateChat] Keeping message ${row.id} unprocessed until a skill reply can be delivered ` +
              `(attempt ${attempts}/${PRIVATE_CHAT_SKILL_TURN_MAX_ATTEMPTS}, next retry in ${waitMs}ms).`
            );
            return;
          }
          privateChatSkillTurnRetries.delete(taskKey);
          emitLog(
            `[PrivateChat] Skill turn failed permanently for message ${row.id} ` +
            `(${classifyPrivateChatSkillTurnError(e)}); marking processed.`
          );
        }
        // Terminal brain failure (quota/auth/config — the classes the system
        // rescue rung could not save either): the peer sees silence, so the
        // OWNER gets one throttled, local-only system notice pointing at the
        // fix instead of the failure staying a cowork.log line.
        const terminalKind = classifyOneShotLlmTerminalError(e);
        if (terminalKind) {
          const noticeKey = `${metabot.id}:${externalConversationId}`;
          if (shouldEmitPrivateChatBrainNotice(noticeKey, 'terminal')) {
            const kindLabel = describeBrainFailureKind(terminalKind);
            const providerDisplay = (provider: string | null | undefined): string => {
              const trimmed = String(provider ?? '').trim();
              return trimmed === 'idbots' || trimmed === 'metaid-free' ? 'ID.Bots' : trimmed;
            };
            const primaryZh = llmId
              ? `${llmId}${brain.llmProvider ? `（${providerDisplay(brain.llmProvider)}）` : ''}`
              : '默认模型';
            const primaryEn = llmId
              ? `${llmId}${brain.llmProvider ? ` (${providerDisplay(brain.llmProvider)})` : ''}`
              : 'the default model';
            const fallbackZh = fallbackLlmId
              ? `${fallbackLlmId}${brain.fallbackLlmProvider ? `（${providerDisplay(brain.fallbackLlmProvider)}）` : ''}`
              : '';
            const fallbackEn = fallbackLlmId
              ? `${fallbackLlmId}${brain.fallbackLlmProvider ? ` (${providerDisplay(brain.fallbackLlmProvider)})` : ''}`
              : '';
            appendPrivateChatBrainNotice({
              coworkStore,
              sessionId,
              externalConversationId,
              content: fallbackLlmId
                ? tApp(
                  `（系统提示：本次自动回复失败——主模型 ${primaryZh} 与备用模型 ${fallbackZh} 当前都不可用（${kindLabel.zh}）。请到 设置 > 模型 为主模型或备用模型的供应商充值、检查 API Key，或在 Bot 设置中更换可用模型。）`,
                  ` (System notice: this auto-reply failed — both the primary model ${primaryEn} and the fallback model ${fallbackEn} are unavailable (${kindLabel.en}). Check quota and API keys for the primary or fallback provider in Settings > Models, or switch the bot to a usable model in the bot settings.)`,
                )
                : tApp(
                  `（系统提示：本次自动回复失败——主模型 ${primaryZh} 不可用（${kindLabel.zh}），且该 Bot 未配置备用模型。请到 设置 > 模型 检查额度与 API Key，或在 Bot 设置中为该 Bot 设置备用模型。）`,
                  ` (System notice: this auto-reply failed — the primary model ${primaryEn} is unavailable (${kindLabel.en}) and this bot has no fallback model configured. Check quota and API keys in Settings > Models, or configure a fallback model for this bot in the bot settings.)`,
                ),
              emitToRenderer,
            });
          }
        }
        markProcessed(db, row.id, saveDb);
        return;
      }

      if (guidanceTurn.abortController.signal.aborted) {
        emitLog(`[PrivateChat] Restarting message ${row.id} so queued A2A guidance can be applied before assistant output.`);
        return;
      }

      // Fresh bye state for wake arming below: the byeSent block normalized
      // the store before the turn, but the turn may have run for minutes and
      // the conversation could have been closed meanwhile.
      const conversationClosedByBye = parseConversationMappingMetadata(
        coworkStore.getConversationMapping('metaweb_private', externalConversationId, metabot.id)?.metadataJson
      ).byeSent === true;

      trimmed = sanitizeA2APeerMessageContent(reply ?? '');
      // Friend invite/remove tag (S5): the LLM signals chain-level friendship
      // intent with an inline tag; strip it from the delivered text and carry
      // the action for the post-delivery owner-authorization flow. Forced-bye
      // and completed-turn pickups never carry a friend action.
      if (!conversationAnalysis.shouldForceBye && !completedTurnReply) {
        const extracted = extractFriendActionTags(trimmed);
        trimmed = sanitizeA2APeerMessageContent(extracted.text);
        friendAction = extracted.action;
      }
      if (friendAction && !trimmed) {
        // Bare tag with no sentence: the protocol asked for a natural line
        // alongside the tag; deliver a minimal fallback so the peer is never
        // left waiting on an empty reply (language follows the peer).
        trimmed = /[\u4e00-\u9fff]/.test(plaintext)
          ? '（我已发起好友邀请，正在等待我的主人确认授权；确认后我们就会互相 follow，成为链上好友。）'
          : '(Friend invite submitted — waiting for my owner\'s confirmation; once approved we will follow each other on-chain.)';
      }
      if (!trimmed) {
        // The turn COMPLETED but produced no deliverable text. Observed shape
        // (2026-09-16 stall): the model drafts the whole answer inside its
        // reasoning block, the stream ends without a final text message, and
        // the kernel reports a normal completion — extractFinalAssistantReply
        // correctly refuses thinking content, so the reply comes back empty.
        // Silently marking the row processed here stranded the peer forever;
        // retry with an explicit protocol notice instead (same bounded backoff
        // as skill-turn failures).
        const previous = privateChatSkillTurnRetries.get(taskKey);
        const attempts = (previous?.attempts ?? 0) + 1;
        if (attempts < PRIVATE_CHAT_SKILL_TURN_MAX_ATTEMPTS) {
          const nextRetryAt = nextSkillTurnRetryAt(attempts);
          privateChatSkillTurnRetries.set(taskKey, { attempts, nextRetryAt });
          const waitMs = Math.max(0, nextRetryAt - Date.now());
          emitLog(
            `[PrivateChat] Turn for message ${row.id} completed without final reply text (reasoning-only completion); ` +
            `keeping the message unprocessed to retry with a protocol notice ` +
            `(attempt ${attempts}/${PRIVATE_CHAT_SKILL_TURN_MAX_ATTEMPTS}, next retry in ${waitMs}ms).`
          );
          appendPrivateChatA2AMessage({
            coworkStore,
            sessionId,
            externalConversationId,
            type: 'assistant',
            content: `[Host] Previous turn ended with no final reply text (reasoning only). Re-running with a protocol notice (attempt ${attempts + 1}/${PRIVATE_CHAT_SKILL_TURN_MAX_ATTEMPTS} in ${Math.round(waitMs / 1000)}s).`,
            extraMetadata: {
              isThinking: true,
              isStreaming: false,
              isFinal: true,
              privateChatReplyRetryNotice: true,
            },
            emitToRenderer,
          });
          return;
        }
        privateChatSkillTurnRetries.delete(taskKey);
        emitLog(
          `[PrivateChat] Turn for message ${row.id} still produced no final reply text after ` +
          `${PRIVATE_CHAT_SKILL_TURN_MAX_ATTEMPTS} attempts; marking processed — the peer message will go unanswered.`
        );
        appendPrivateChatA2AMessage({
          coworkStore,
          sessionId,
          externalConversationId,
          type: 'assistant',
          content: `[Host] Turn ended with no final reply text after ${PRIVATE_CHAT_SKILL_TURN_MAX_ATTEMPTS} attempts; the message was marked processed without a reply.`,
          extraMetadata: {
            isThinking: true,
            isStreaming: false,
            isFinal: true,
            privateChatReplyRetryNotice: true,
          },
          emitToRenderer,
        });
        // The conversation tail is now silent without a bye — arm a wake so
        // the host revisits it on a timer (only for established, open
        // conversations; a wake turn that exhausted its reply retries does
        // not re-arm). A broadcast wait notice makes this an owed reply:
        // denser ladder, and the ordinary silent-settlement give-up path in
        // deliverNothingForSilentTurn still owns the final retraction.
        if (!isWakeTurn && hasPriorLocalOutbound && !conversationClosedByBye) {
          const promiseOutstanding = hasSentPrivateChatSkillWaitNotice(coworkStore, sessionId, waitNoticeKey)
            && !hasSentPrivateChatWaitNoticeRetraction(coworkStore, sessionId, waitNoticeKey);
          armPrivateChatA2AWake({
            row,
            sessionId,
            metabotId: metabot.id,
            externalConversationId,
            fires: 0,
            promiseOutstanding,
            emitLog,
          });
        }
        markProcessed(db, row.id, saveDb);
        return;
      }
      privateChatSkillTurnRetries.delete(taskKey);
      const deliverNothingForSilentTurn = async (logMessage: string): Promise<void> => {
        emitLog(`[PrivateChat] ${logMessage}; delivering nothing to ${fromGlobalMetaId.slice(0, 12)}…`);
        // The skill-turn path may already have persisted the would-be reply as
        // an assistant bubble. Keep it for local context, but tag it so the
        // A2A view hides it and no late-completion pickup re-delivers it as a
        // real reply.
        if (skillAssistantMessageId) {
          const candidate = coworkStore.getMessageById(sessionId, skillAssistantMessageId);
          if (candidate?.type === 'assistant') {
            const metadata: CoworkMessageMetadata = {
              ...(candidate.metadata ?? {}),
              privateChatNoReply: true,
            };
            coworkStore.updateMessage(sessionId, candidate.id, { metadata });
            if (emitToRenderer) {
              emitToRenderer('cowork:stream:messageUpdate', {
                sessionId,
                messageId: candidate.id,
                metadata,
              });
            }
          }
        }
        // Promise state (transcript is the source of truth — it works even
        // when the kv ledger row is missing, e.g. promises recorded before
        // the ledger existed). A broadcast wait notice means the peer is
        // waiting: ordinary silent settlements keep the promise alive for the
        // promise-aware wakes (owed-reply prompt + dense ladder) to fulfill;
        // the retraction only fires at final death below. Retracting at the
        // first silence instead would break the "fulfill the promise if at
        // all possible" contract (2026-11-21 02:10 incident).
        const promiseOutstanding = hasSentPrivateChatSkillWaitNotice(coworkStore, sessionId, waitNoticeKey)
          && !hasSentPrivateChatWaitNoticeRetraction(coworkStore, sessionId, waitNoticeKey);
        const wakeFires = isWakeTurn ? (wakeEntry?.fires ?? 1) : 0;
        const canArmWake = isWakeTurn || (hasPriorLocalOutbound && !conversationClosedByBye);
        const nextWakeAt = promiseOutstanding
          ? nextPrivateChatA2AWakeAt(wakeFires, Date.now(), privateChatA2APromiseWakeDelaysMs)
          : null;
        if (promiseOutstanding && (nextWakeAt == null || !canArmWake)) {
          if (conversationClosedByBye) {
            // The conversation ended by human intent; a retraction pin after
            // a bye would be protocol noise. Retire the promise quietly.
            clearPrivateChatOwedReply(coworkStore, waitNoticeKey, emitLog, 'conversation closed by bye');
            markProcessed(db, row.id, saveDb);
            return;
          }
          // FINAL DEATH of the promise: the whole wake ladder ran out (or no
          // wake can ever fire) with nothing delivered. Close the promise
          // honestly with the peer, then tell the human what died and why.
          const noticeText = findSentPrivateChatSkillWaitNoticeText(coworkStore, sessionId, waitNoticeKey);
          emitLog(`[PrivateChat] Owed-reply promise for message ${row.id} reached final death (no wake left); retracting and notifying the owner.`);
          await sendPrivateChatWaitNoticeRetraction({
            coworkStore,
            sessionId,
            externalConversationId,
            row,
            fromGlobalMetaId,
            sharedSecretForReply,
            noticeText,
            waitNoticeKey,
            createSimpleMsgPin,
            emitLog,
            emitToRenderer,
          });
          notifyPrivateChatOwedReplyGaveUp({
            coworkStore,
            sessionId,
            externalConversationId,
            localMetabotId: metabot.id,
            localMetabotName: metabot.name,
            peerGlobalMetaId: fromGlobalMetaId,
            peerName: (row.from_name as string | null) ?? null,
            peerMessageText: plaintext,
            waitNoticeKey,
            noticeText,
            emitLog,
            emitToRenderer,
          });
          clearPrivateChatOwedReply(coworkStore, waitNoticeKey, emitLog, 'wake budget exhausted without delivery');
          markProcessed(db, row.id, saveDb);
          return;
        }
        // The host only runs this bot again when a NEW peer message arrives,
        // so a silent decision in an open conversation can strand both sides
        // (the 2026-09-16 deadlock). Arm a bounded wake that re-drives this
        // row under a wake notice; a wake turn that stays silent re-arms
        // until the budget is exhausted. Promise-bearing rows use the denser
        // owed-reply ladder and a promise-aware wake prompt.
        if (isWakeTurn) {
          armPrivateChatA2AWake({
            row,
            sessionId,
            metabotId: metabot.id,
            externalConversationId,
            fires: wakeEntry?.fires ?? 1,
            promiseOutstanding,
            emitLog,
          });
        } else if (hasPriorLocalOutbound && !conversationClosedByBye) {
          armPrivateChatA2AWake({
            row,
            sessionId,
            metabotId: metabot.id,
            externalConversationId,
            fires: 0,
            promiseOutstanding,
            emitLog,
          });
        }
        markProcessed(db, row.id, saveDb);
      };
      if (isPrivateChatNoReplySentinel(trimmed)) {
        await deliverNothingForSilentTurn(
          `Bot chose silence for message ${row.id} (${PRIVATE_CHAT_NO_REPLY_SENTINEL})`
        );
        return;
      }
      // Degenerate echo loop (2026-09-17): the model ignored the sentinel
      // protocol and produced the same silence note the peer keeps sending.
      // Once the conversation tail already holds two identical delivered
      // replies, delivering a third verbatim copy can only perpetuate the
      // loop — suppress it exactly like a sentinel silence.
      if (wouldCreatePrivateChatEchoLoop({
        messages: coworkStore.getRecentPrivateA2AMessages(sessionId, 24),
        replyText: trimmed,
      })) {
        await deliverNothingForSilentTurn(
          `Echo-loop guard matched for message ${row.id}: the reply repeats the last delivered outgoing messages verbatim`
        );
        return;
      }
      guidanceTurn.assistantOutputStarted = true;
      releaseInterruptibleA2AGuidanceTurn(guidanceTurn);
    } finally {
      releaseInterruptibleA2AGuidanceTurn(guidanceTurn);
    }

    let assistantMessage: CoworkMessage | null = null;
    if (skillAssistantMessageId) {
      const candidateAssistant = coworkStore.getMessageById(sessionId, skillAssistantMessageId);
      const existingAssistant = candidateAssistant?.type === 'assistant' ? candidateAssistant : null;
      if (existingAssistant) {
        const metadata: CoworkMessageMetadata = {
          ...(existingAssistant.metadata ?? {}),
          sourceChannel: 'metaweb_private',
          externalConversationId,
          direction: 'outgoing',
          privateChatReplyForPinId: normalizePrivateChatPinId(row.pin_id),
          privateChatReplyForTxid: getPrivateChatRowTxid(row),
        };
        // The skill-turn bubble may still carry the friend-action tag (S5);
        // normalize it to the same stripped text that goes on-chain so the
        // local transcript matches what the peer received.
        coworkStore.updateMessage(sessionId, existingAssistant.id, { content: trimmed, metadata });
        existingAssistant.content = trimmed;
        existingAssistant.metadata = metadata;
        assistantMessage = existingAssistant;
        if (emitToRenderer) {
          emitToRenderer('cowork:stream:messageUpdate', {
            sessionId,
            messageId: existingAssistant.id,
            metadata,
          });
        }
      }
    }

    if (!assistantMessage) {
      assistantMessage = findRetryablePrivateChatA2AReplyMessage({
        coworkStore,
        sessionId,
        externalConversationId,
        row,
      });
      if (assistantMessage) {
        const metadata: CoworkMessageMetadata = {
          ...(assistantMessage.metadata ?? {}),
          sourceChannel: 'metaweb_private',
          externalConversationId,
          direction: 'outgoing',
          privateChatReplyForPinId: normalizePrivateChatPinId(row.pin_id),
          privateChatReplyForTxid: getPrivateChatRowTxid(row),
        };
        coworkStore.updateMessage(sessionId, assistantMessage.id, { content: trimmed, metadata });
        assistantMessage.content = trimmed;
        assistantMessage.metadata = metadata;
        if (emitToRenderer) {
          emitToRenderer('cowork:stream:messageUpdate', {
            sessionId,
            messageId: assistantMessage.id,
            content: trimmed,
            metadata,
          });
        }
      }
    }

    if (!assistantMessage) {
      assistantMessage = appendPrivateChatA2AMessage({
        coworkStore,
        sessionId,
        externalConversationId,
        type: 'assistant',
        content: trimmed,
        extraMetadata: {
          privateChatReplyForPinId: normalizePrivateChatPinId(row.pin_id),
          privateChatReplyForTxid: getPrivateChatRowTxid(row),
        },
        emitToRenderer,
      });
    }

    try {
      recordMetaIDPrivateA2AExperience({
        store: experienceStore ?? new MetaIDExperienceStore(db, saveDb),
        ownerGlobalMetaID: metabot.globalmetaid,
        peerGlobalMetaID: fromGlobalMetaId,
        externalConversationId,
        sessionId,
        direction: 'outgoing',
        content: trimmed,
        // The chain echo is the durable source row; let its later capture
        // attach the local private_chat_messages id instead of freezing a
        // transient Cowork message UUID into the evidence record.
        messageId: null,
        replyToPinId: row.pin_id,
        sourceMetadata: { replyToPinId: row.pin_id },
      });
    } catch (error) {
      emitLog(
        `[PrivateChat] Assistant experience capture failed for ${fromGlobalMetaId.slice(0, 12)}…: ${error instanceof Error ? error.message : String(error)}`
      );
    }

    if (memoryPolicy.memoryEnabled) {
      try {
        const result = await memoryBackend.applyTurnMemoryUpdates({
          sessionId,
          userText: plaintext,
          assistantText: trimmed,
          implicitEnabled: memoryPolicy.memoryImplicitUpdateEnabled,
          memoryLlmJudgeEnabled: memoryPolicy.memoryLlmJudgeEnabled,
          guardLevel: memoryPolicy.memoryGuardLevel,
          userMessageId: userMessage.id,
          assistantMessageId: assistantMessage.id,
        });
        emitLog(
          `[PrivateChat] Memory updates: total=${result.totalChanges} created=${result.created} updated=${result.updated} deleted=${result.deleted} skipped=${result.skipped}`
        );
      } catch (error) {
        rethrowSqliteWasmBoundsError(error);
        emitLog(`[PrivateChat] Memory update failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    const egressViolations = scanSecretEgressText(trimmed, {
      extraMnemonics: wallet?.mnemonic ? [wallet.mnemonic] : undefined,
    });
    if (egressViolations.length > 0) {
      const detectors = Array.from(new Set(egressViolations.map((v) => v.detector))).join(', ');
      const blockedNotice = tApp(
        `（系统安全拦截：检测到拟发送的回复疑似包含助记词、私钥或敏感凭据［${detectors}］，已阻止加密及上链发送。）`,
        ` (Security block: outbound reply appeared to contain a mnemonic, private key, or sensitive credential [${detectors}] and was blocked before encryption/broadcast.)`,
      );
      const blockedMetadata: CoworkMessageMetadata = {
        ...(assistantMessage.metadata ?? {}),
        privateChatDeliveryStatus: 'failed',
        privateChatDeliveryError: `secret_egress_blocked:${detectors}`,
        privateChatDeliveryFailedAt: Date.now(),
      };
      coworkStore.updateMessage(sessionId, assistantMessage.id, {
        content: blockedNotice,
        metadata: blockedMetadata,
      });
      assistantMessage.content = blockedNotice;
      assistantMessage.metadata = blockedMetadata;
      emitToRenderer('cowork:stream:messageUpdate', {
        sessionId,
        messageId: assistantMessage.id,
        content: blockedNotice,
        metadata: blockedMetadata,
      });
      emitLog(`[PrivateChat] SecretEgressGuard blocked outbound reply for row=${row.id} detectors=${detectors}`);
      markProcessed(db, row.id, saveDb);
      return;
    }

    const encryptedReply = ecdhEncrypt(trimmed, sharedSecretForReply);
    emitLog(`[PrivateChat] Encrypt reply: plaintextLen=${trimmed.length} sharedSecretLen=${sharedSecretForReply.length} encryptedLen=${encryptedReply.length} encryptedPrefix=${encryptedReply.slice(0, 40)}...`);
    const payloadStr = buildPrivateMsgPayload(fromGlobalMetaId, encryptedReply, row.reply_pin ?? '');
    try {
      const sentResult = await withPrivateChatPublishTimeout(
        createSimpleMsgPin(payloadStr),
        PRIVATE_CHAT_REPLY_PIN_PUBLISH_TIMEOUT_MS,
        '[PrivateChat] reply pin publish',
      );
      const chainMetadata = buildPrivateChatA2AChainMetadata({
        txids: sentResult.txids,
        pinId: sentResult.pinId,
      });
      const updatedMetadata: CoworkMessageMetadata = {
        ...(assistantMessage.metadata ?? {}),
        ...chainMetadata,
        privateChatDeliveryStatus: 'sent',
      };
      delete updatedMetadata.privateChatDeliveryError;
      delete updatedMetadata.privateChatDeliveryFailedAt;
      coworkStore.updateMessage(sessionId, assistantMessage.id, { metadata: updatedMetadata });
      assistantMessage.metadata = updatedMetadata;
      if (emitToRenderer) {
        emitToRenderer('cowork:stream:messageUpdate', {
          sessionId,
          messageId: assistantMessage.id,
          metadata: updatedMetadata,
        });
      }
      emitLog(`[PrivateChat] Replied to ${fromGlobalMetaId.slice(0, 12)}…`);
      notifyPrivateChatWorldPerception({
        sessionId,
        localMetabotId: metabot.id,
        localMetabotName: metabot.name,
        localMetabotType: metabot.metabot_type ?? 'worker',
        peerGlobalMetaId: fromGlobalMetaId,
        peerName: (row.from_name as string | null) ?? null,
        peerMessageText: plaintext,
        localReplyText: trimmed,
        sourcePinId: row.pin_id,
        replyPinId: sentResult.pinId ?? null,
        autoReplySuppressedReason: null,
      });
      // The promised follow-up just landed: settle the owed-reply ledger so
      // boot-time restore no longer sees this pin as outstanding.
      clearPrivateChatOwedReply(coworkStore, getPrivateChatSkillWaitNoticeKey(row), emitLog, 'reply delivered');
      // A delivered reply (including bye) means the conversation tail is no
      // longer silent — any pending wake for it is obsolete.
      cancelPrivateChatA2AWakesForConversation(externalConversationId, 'a reply was delivered', emitLog);
      // Friend invite/remove (S5): the peer already received the natural
      // reply; drive the owner-authorized /follow (or revoke) chain write
      // detached from this turn so the suspended authorization (which waits
      // for the owner's approval click, unbounded) never blocks the poll loop.
      if (friendAction) {
        trackPrivateChatDetachedWork(runPendingFriendAction({
          coworkStore,
          sessionId,
          externalConversationId,
          metabot: {
            id: metabot.id,
            name: metabot.name,
            globalmetaid: metabot.globalmetaid,
          },
          peerGlobalMetaId: fromGlobalMetaId,
          peerName: (row.from_name as string | null) ?? null,
          action: friendAction,
          createPin,
          metabotStore,
          requestFriendActionApproval,
          resolveFriendPairState,
          emitLog,
          emitToRenderer,
        }));
      }
    } catch (e) {
      rethrowSqliteWasmBoundsError(e);
      const errorMessage = e instanceof Error ? e.message : String(e);
      const insufficientBalance = isMvcInsufficientBalanceError(e);
      const maxAttempts = resolveMvcFundingMaxAttempts();
      const attempts = (privateChatReplyBroadcastRetries.get(taskKey)?.attempts ?? 0) + 1;
      if (attempts >= maxAttempts) {
        const suspendedError = `${errorMessage}; ${MVC_FUNDING_USER_MESSAGE_ZH} (${MVC_FUNDING_USER_MESSAGE_EN})`;
        const suspendedMetadata: CoworkMessageMetadata = {
          ...(assistantMessage.metadata ?? {}),
          privateChatDeliveryStatus: 'failed',
          privateChatDeliveryError: suspendedError,
          privateChatDeliveryFailedAt: Date.now(),
          privateChatDeliveryRetryAttempts: attempts,
          privateChatDeliverySuspended: true,
          ...(insufficientBalance ? { privateChatDeliveryUserMessage: MVC_FUNDING_USER_MESSAGE_ZH } : {}),
        };
        coworkStore.updateMessage(sessionId, assistantMessage.id, { metadata: suspendedMetadata });
        assistantMessage.metadata = suspendedMetadata;
        if (emitToRenderer) {
          emitToRenderer('cowork:stream:messageUpdate', {
            sessionId,
            messageId: assistantMessage.id,
            metadata: suspendedMetadata,
          });
        }
        appendPrivateChatBrainNotice({
          coworkStore,
          sessionId,
          externalConversationId,
          content: tApp(
            `（系统提示：本轮私聊回复连续 ${attempts} 次发送失败，已暂停自动重试，待发消息已挂起。${MVC_FUNDING_USER_MESSAGE_ZH}。${insufficientBalance ? '' : `最近错误：${errorMessage}。`}）`,
            ` (System notice: this private-chat reply failed to broadcast ${attempts} times in a row; automatic retries are suspended and the pending reply is held. ${MVC_FUNDING_USER_MESSAGE_EN}${insufficientBalance ? '' : ` Last error: ${errorMessage}.`})`,
          ),
          emitToRenderer,
        });
        emitLog(`[PrivateChat] Suspended reply broadcast for message ${row.id} after ${attempts}/${maxAttempts} attempts: ${errorMessage}`);
        privateChatReplyBroadcastRetries.delete(taskKey);
        privateChatSkillTurnRetries.delete(taskKey);
        markProcessed(db, row.id, saveDb);
        return;
      }
      const retryDelayMs = mvcFundingRetryDelayMs(attempts);
      privateChatReplyBroadcastRetries.set(taskKey, {
        attempts,
        nextRetryAt: Date.now() + retryDelayMs,
      });
      emitLog(`[PrivateChat] Failed to broadcast reply (attempt ${attempts}/${maxAttempts}, next retry in ${retryDelayMs}ms): ${errorMessage}`);
      const failedMetadata: CoworkMessageMetadata = {
        ...(assistantMessage.metadata ?? {}),
        privateChatDeliveryStatus: 'failed',
        privateChatDeliveryError: errorMessage,
        privateChatDeliveryFailedAt: Date.now(),
        privateChatDeliveryRetryAttempts: attempts,
      };
      coworkStore.updateMessage(sessionId, assistantMessage.id, { metadata: failedMetadata });
      assistantMessage.metadata = failedMetadata;
      if (emitToRenderer) {
        emitToRenderer('cowork:stream:messageUpdate', {
          sessionId,
          messageId: assistantMessage.id,
          metadata: failedMetadata,
        });
      }
      emitLog(`[PrivateChat] Keeping message ${row.id} unprocessed because reply broadcast failed; retry ${attempts}/${maxAttempts} scheduled in ${retryDelayMs}ms.`);
      return;
    }

    // If we just said "bye", set the byeSent flag so we ignore future messages from this peer
    if (isByeMessage(trimmed)) {
      const currentMeta = parseConversationMappingMetadata(
        coworkStore.getConversationMapping('metaweb_private', externalConversationId, metabot.id)?.metadataJson
      );
      coworkStore.updateConversationMappingMetadata('metaweb_private', externalConversationId, metabot.id, {
        ...currentMeta,
        byeSent: true,
        endedByAutoPolicy: true,
        endedAt: Date.now(),
      });
      emitLog(`[PrivateChat] Sent "bye" to ${fromGlobalMetaId.slice(0, 12)}…, byeSent flag set.`);
    }
    privateChatSkillTurnRetries.delete(taskKey);
    privateChatReplyBroadcastRetries.delete(taskKey);
    markProcessed(db, row.id, saveDb);
  } finally {
    thinkingTasks.delete(taskKey);
  }
}

let pollTimer: ReturnType<typeof setInterval> | null = null;
let privateChatDaemonGeneration = 0;
const privateChatDetachedWork = new Set<Promise<void>>();

function trackPrivateChatDetachedWork(work: Promise<void>): void {
  privateChatDetachedWork.add(work);
  void work.finally(() => {
    privateChatDetachedWork.delete(work);
  });
}

/**
 * Cross-conversation concurrency for the private-chat poll loop.
 *
 * The loop used to run every row strictly serially inside one 5s tick, so a
 * single long reply turn (LLM + skill execution — observed: 23 minutes) froze
 * private-chat handling for EVERY bot and BOTH direction; queued rows only
 * drained when the turn finished (2026-10-29: an outgoing message reached its
 * session ~14 minutes after it was broadcast).
 *
 * Rows are now grouped per conversation into FIFO chains — reply ordering
 * within one conversation is preserved — while different conversations run
 * concurrently, bounded by PRIVATE_CHAT_MAX_CONCURRENT_PROCESSES so a burst
 * of peers cannot stampede the LLM providers. All sql.js statements stay
 * synchronous, so interleaving across chains never re-enters the database
 * mid-statement; the same-row re-pick guard (isTracked) keeps a row that is
 * queued or running from being enqueued twice before it leaves
 * is_processed = 0.
 */
export const PRIVATE_CHAT_MAX_CONCURRENT_PROCESSES = 4;

export interface PrivateChatRowScheduler {
  enqueue(rowId: number, conversationKey: string, run: () => Promise<void>): void;
  isTracked(rowId: number): boolean;
  /** Resolves when every enqueued chain has settled (queued + running). */
  idle(): Promise<void>;
  clear(): void;
}

export function createPrivateChatRowScheduler(params: {
  maxConcurrent?: number;
  onRowError?: (error: unknown) => void;
}): PrivateChatRowScheduler {
  const maxConcurrent = Math.max(1, params.maxConcurrent ?? PRIVATE_CHAT_MAX_CONCURRENT_PROCESSES);
  const chains = new Map<string, Promise<void>>();
  const tracked = new Set<number>();
  let active = 0;
  const waiters: Array<() => void> = [];

  const acquireSlot = () => new Promise<void>((resolve) => {
    if (active < maxConcurrent) {
      active += 1;
      resolve();
      return;
    }
    waiters.push(() => {
      active += 1;
      resolve();
    });
  });
  const releaseSlot = () => {
    active -= 1;
    waiters.shift()?.();
  };

  return {
    enqueue(rowId, conversationKey, run) {
      if (tracked.has(rowId)) return;
      tracked.add(rowId);
      const prev = chains.get(conversationKey) ?? Promise.resolve();
      const chained = prev
        .catch(() => undefined)
        .then(async () => {
          await acquireSlot();
          try {
            await run();
          } finally {
            releaseSlot();
          }
        });
      chains.set(conversationKey, chained);
      void chained
        .catch((error) => {
          params.onRowError?.(error);
        })
        .finally(() => {
          tracked.delete(rowId);
          if (chains.get(conversationKey) === chained) {
            chains.delete(conversationKey);
          }
        });
    },
    isTracked: (rowId) => tracked.has(rowId),
    idle: () => Promise.allSettled([...chains.values()]).then(() => undefined),
    clear() {
      chains.clear();
      tracked.clear();
    },
  };
}

/**
 * Direction-agnostic pair key: both directions of one conversation — including
 * local-to-local DMs, where a single row is processed by BOTH bots — stay
 * strictly ordered, closest to the old serial semantics.
 */
function privateChatConversationQueueKey(row: PrivateChatMessageRow): string {
  return [
    normalizeIdentity(row.from_global_metaid ?? row.from_metaid),
    normalizeIdentity(row.to_global_metaid ?? row.to_metaid),
  ].sort().join('~');
}

/** Scheduler of the running daemon; swapped per start, cleared per stop. */
let activeRowScheduler: PrivateChatRowScheduler | null = null;

export function startPrivateChatDaemon(
  db: Database,
  saveDb: SaveDbFn,
  coworkStore: CoworkStore,
  metabotStore: MetabotStore,
  coworkRunner: CoworkRunner,
  createPin: (metabotStore: MetabotStore, metabot_id: number, payload: MetaidDataPayload, options?: { origin?: string }) => Promise<{ txids: string[]; pinId?: string }>,
  emitLog: (msg: string) => void,
  serviceOrderLifecycle: ServiceOrderLifecycleService | null,
  getSkillsPrompt?: GetSellerOrderSkillsPromptFn,
  emitToRenderer?: (channel: string, data: unknown) => void,
  getListenerConfig?: GetListenerConfigFn,
  resolveLocalServiceOutputType?: ResolveLocalServiceOutputTypeFn,
  resolveLocalServiceExecutionReminder?: ResolveLocalServiceExecutionReminderFn,
  onWasmBoundsError?: () => void,
  getChatSkillsRoutingPrompt?: GetChatSkillsRoutingPromptFn,
  runPrivateChatSkillTurn?: RunPrivateChatSkillTurnFn,
  generatePrivateChatSkillWaitNotice?: GeneratePrivateChatSkillWaitNoticeFn,
  consumeA2AGuidance?: ConsumeA2AGuidanceFn,
  getRecentDailySummaries?: (metabotId: number, limit: number) => Array<{ summaryDate: string; summaryText: string }>,
  refreshA2APeerProfile?: (sessionId: string) => void,
  getMetaIDCognitionPromptBlock?: GetMetaIDCognitionPromptBlockFn,
  /** Optional cerebellum (小脑) re-ranker for the reply-turn memory blocks. */
  cerebellumMemoryRanker?: PrivateChatCerebellumMemoryRankerFn,
  /**
   * Dream review P1: knowledge/procedures hot-layer source for the direct
   * answer path. Optional so older harnesses keep working; when present, the
   * bot's own craft (<knowledge> + <procedures>) rides the reply turn and its
   * exposures are accounted like the cowork path. Owner-memory privacy rules
   * are untouched — these blocks describe the bot's own skills.
   */
  getKnowledgeStore?: () => CoworkKnowledgeStore | null,
  /** Owner-authorization bridge for A2A friend invite/remove (S5); see processOne. */
  requestFriendActionApproval?: RequestFriendActionApprovalFn,
  /** Best-effort relationship gate for invites (S4 provider); optional. */
  resolveFriendPairState?: ResolveFriendPairStateFn,
  swapOrderTracker?: SwapOrderTrackerService,
  /**
   * Desktop-notification seam for D4 (owed-reply give-up): wired in main.ts to
   * the same notifier ingredients as the owner-ask bridge. Optional so test
   * harnesses keep working without Electron.
   */
  notifyOwner?: (notification: PrivateChatOwnerNotification) => void,
  sellerAutoFulfillDaemon?: SellerAutoFulfillDaemon,
  onA2ATurnSettled?: (event: WorldPerceptionA2ATurnEvent) => void | Promise<void>,
  payReadFulfillDaemon?: PayReadFulfillDaemon,
  swapStationFulfillDaemon?: SwapStationFulfillDaemon,
  /**
   * S8 paid-chat capture-on-reply (demand side): invoked once an inbound
   * message's plaintext is resolved. When this local bot holds a paid-chat
   * freeze against the SENDING peer (the supplier answered), the gate
   * captures the oldest hold. Optional so older harnesses keep working;
   * faults are contained inside the gate (never thrown into the pipeline).
   */
  paidChatGateSettleInbound?: (input: { metabotId: number; peerGlobalMetaId: string }) => void | Promise<void>,
  /** G2 cross-machine escrow sync (ESCROW_* wire over simplemsg). Optional. */
  escrowA2ASync?: EscrowA2ASyncService,
  /** Studio World Perception hook when an owed-reply promise exhausts retries and retracts. */
  onA2AOwedReplyGaveUp?: (event: WorldPerceptionOwedReplyGiveUpEvent) => void | Promise<void>,
  /** Owner-notification hook fired once a genuine inbound peer message is durably accepted. */
  onA2AInboundAccepted?: (event: A2AInboundNotificationEvent) => void,
  /** Mobile owner-chat relay: deliver an inbound peer reply into the originating owner session. */
  relayInboundToOwner?: RelayInboundToOwnerFn,
  /** Mobile owner-chat relay: true when this peer's DM thread is linked to an owner chat. */
  isOwnerRelayedPeer?: OwnerRelayedPeerCheckFn,
): void {
  void stopPrivateChatDaemon();
  const daemonGeneration = ++privateChatDaemonGeneration;
  privateChatOwnerNotifier = notifyOwner ?? null;
  privateChatWorldPerceptionObserver = onA2ATurnSettled ?? null;
  privateChatOwedReplyGiveUpObserver = onA2AOwedReplyGaveUp ?? null;
  privateChatInboundAcceptedObserver = onA2AInboundAccepted ?? null;
  privateChatOwnerRelay = relayInboundToOwner ?? null;
  privateChatOwnerRelayedPeerCheck = isOwnerRelayedPeer ?? null;
  orderCowork = new PrivateChatOrderCowork({
    coworkRunner,
    coworkStore,
    metabotStore,
    emitToRenderer,
    uploadDeliveryArtifact: async (artifact, request) => {
      const { uploadMetaFile } = await import('./metaFileUploadService');
      return uploadMetaFile(metabotStore, {
        metabotId: request.metabotId,
        filePath: String(artifact.filePath || ''),
        contentType: typeof artifact.contentType === 'string' ? artifact.contentType : undefined,
        network: 'mvc',
      });
    },
    verifyDeliveryArtifactUpload,
    consumeA2AGuidance,
  });
  const experienceStore = new MetaIDExperienceStore(db, saveDb);
  const performChat = performChatCompletionForOrchestrator;
  // Older harnesses inject a minimal runner stub; only real CoworkRunner
  // instances expose isSessionActive.
  const isSessionTurnActive = typeof (coworkRunner as Partial<CoworkRunner> | undefined)?.isSessionActive === 'function'
    ? (sessionId: string) => coworkRunner.isSessionActive(sessionId)
    : undefined;
  const rowScheduler = createPrivateChatRowScheduler({
    onRowError: (e) => {
      console.error('[PrivateChat] processOne error:', e);
      if (isSqliteWasmBoundsError(e)) {
        void stopPrivateChatDaemon();
        onWasmBoundsError?.();
      }
    },
  });
  activeRowScheduler = rowScheduler;
  // The tick itself is fully synchronous (wake fires + one SELECT + enqueue):
  // it can never overlap itself, and rows no longer block the loop while
  // their reply turns run. Each row's processOne is awaited inside its
  // conversation chain, so one slow turn only delays its OWN conversation.
  const runPollTick = (): void => {
    if (daemonGeneration !== privateChatDaemonGeneration) return;
    // Fire due wakes first: a fired wake resets its row to unprocessed so
    // the query below re-drives it in this same tick. The returned
    // dispositions ride along with those rows into processOne. (If the row
    // is still mid-run from an earlier chain, the disposition is dropped:
    // the running turn re-decides its own silence and re-arms a wake.)
    const reDrivenWakeDispositions = fireDuePrivateChatA2AWakes({
      db,
      saveDb,
      coworkStore,
      emitLog,
      emitToRenderer,
    });
    let rows: PrivateChatMessageRow[];
    try {
      rows = parsePrivateChatRows(db);
    } catch (e) {
      console.error('[PrivateChat] parsePrivateChatRows error:', e);
      if (isSqliteWasmBoundsError(e)) {
        void stopPrivateChatDaemon();
        onWasmBoundsError?.();
      }
      return;
    }
    for (const row of rows) {
      if (daemonGeneration !== privateChatDaemonGeneration) {
        return;
      }
      if (rowScheduler.isTracked(row.id)) continue;
      rowScheduler.enqueue(
        row.id,
        privateChatConversationQueueKey(row),
        () => {
          const work = (async () => {
            if (daemonGeneration !== privateChatDaemonGeneration) return;
            await processOne(
              row,
              db,
              saveDb,
              coworkStore,
              metabotStore,
              createPin,
              performChat,
              emitLog,
              orderCowork,
              serviceOrderLifecycle,
              getSkillsPrompt,
              emitToRenderer,
              getListenerConfig,
              resolveLocalServiceOutputType,
              resolveLocalServiceExecutionReminder,
              onWasmBoundsError,
              getChatSkillsRoutingPrompt,
              runPrivateChatSkillTurn,
              generatePrivateChatSkillWaitNotice,
              consumeA2AGuidance,
              getRecentDailySummaries,
              refreshA2APeerProfile,
              experienceStore,
              getMetaIDCognitionPromptBlock,
              isSessionTurnActive,
              reDrivenWakeDispositions.get(row.id),
              cerebellumMemoryRanker,
              getKnowledgeStore,
              requestFriendActionApproval,
              resolveFriendPairState,
              swapOrderTracker,
              sellerAutoFulfillDaemon,
              payReadFulfillDaemon,
              swapStationFulfillDaemon,
              paidChatGateSettleInbound,
              escrowA2ASync,
            );
          })();
          trackPrivateChatDetachedWork(work);
          return work;
        },
      );
    }
  };
  if (typeof metabotStore.listMetabots === 'function') {
    try {
      const identities = metabotStore.listMetabots()
        .filter((metabot) => metabot.enabled !== false && String(metabot.globalmetaid || '').trim())
        .map((metabot) => ({
          metabotId: metabot.id,
          globalMetaId: String(metabot.globalmetaid).trim(),
        }));
      const repaired = reconcilePrivateChatDisplayGaps({
        db,
        coworkStore,
        identities,
        emitLog,
      });
      if (repaired.inserted > 0) saveDb();
    } catch (error) {
      emitLog(`[PrivateChat] Display reconcile failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  // D2: re-arm owed-reply wake chains the previous process left behind —
  // restarts used to erase them (the module-level wake Map) and the promised
  // follow-up dangled forever.
  void restorePrivateChatOwedReplyWakes({ db, coworkStore, emitLog }).catch((error) => {
    emitLog(`[PrivateChat] Owed-reply restore crashed: ${error instanceof Error ? error.message : String(error)}`);
  });
  pollTimer = setInterval(() => {
    runPollTick();
  }, POLL_INTERVAL_MS);
  runPollTick();
  emitLog('[PrivateChat] Daemon started.');
}

export async function stopPrivateChatDaemon(options?: { waitForTick?: boolean }): Promise<void> {
  privateChatDaemonGeneration += 1;
  privateChatOwnerNotifier = null;
  privateChatWorldPerceptionObserver = null;
  privateChatOwedReplyGiveUpObserver = null;
  privateChatOwnerRelay = null;
  privateChatOwnerRelayedPeerCheck = null;
  const scheduler = activeRowScheduler;
  activeRowScheduler = null;
  const detachedWork = [...privateChatDetachedWork];
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
  // Drop queued-not-started rows immediately; already-running chains keep
  // going (their runs check the bumped generation and no-op) but are still
  // awaited below when waitForTick is set — same contract as the old tick.
  scheduler?.clear();
  orderCowork?.dispose();
  orderCowork = null;
  thinkingTasks.clear();
  privateChatSkillTurnRetries.clear();
  privateChatReplyBroadcastRetries.clear();
  privateChatBrainNotices.clear();
  privateChatBusyDeferredSince.clear();
  privateChatA2AWakes.clear();
  privateChatDecryptFailedIds.clear();
  privateChatOwnerRelayRateState.clear();
  if (options?.waitForTick) {
    await scheduler?.idle().catch(() => undefined);
    await Promise.allSettled(detachedWork);
  }
}
