import { EventEmitter } from 'events';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { CoworkRunner, PermissionRequest } from '../libs/coworkRunner';
import type { CoworkStore, CoworkMessage } from '../coworkStore';
import type { MetabotStore } from '../metabotStore';
import type { OrderSource } from './orderPayment';
import { stripLoneSurrogates, truncateUtf16Units } from '../libs/llmSafeText';
import { performChatCompletionForOrchestrator } from './cognitiveChatCompletion';
import { metabotBrainOptions, normalizeMetabotLlmId } from './llmFallback';
import { generateSessionTitle } from '../libs/coworkUtil';
import { resolveSessionWorkingDirectory } from '../libs/botWorkspace';
import { isSqliteWasmBoundsError } from '../sqliteRecovery';
import { isDshShutdownError } from '../libs/dshShutdownError';
import {
  buildNeedsRatingMessage,
  buildOrderStatusMessage,
  cleanServiceResultText,
} from './serviceOrderProtocols.js';
import {
  buildMetafileDeliverySummary,
  normalizeServiceOutputType,
  resolveServiceDeliveryArtifact,
  uploadVerifiedDeliveryArtifact,
} from './serviceDeliveryArtifacts.js';
import {
  buildA2AChainMetadata,
  type A2AChainMetadata,
} from './a2aChainMetadata';
import { appendA2AGuidanceToSystemPrompt } from './a2aGuidance';
import {
  buildOrderProtocolDisplayMetadata,
  type SimplemsgProtocolTag,
} from './simplemsgPeerConversation';

interface MessageAccumulator {
  messages: CoworkMessage[];
  mirroredMessageIds: Map<string, string>;
  missingArtifactContinuationAttempts: number;
  activeRunPromise?: Promise<void>;
  resolve: (result: OrderCoworkResult) => void;
  reject: (error: Error) => void;
  timeoutId?: NodeJS.Timeout;
  videoStatusIntervalId?: NodeJS.Timeout;
  videoStatusUpdateCount: number;
  request?: OrderCoworkRequest;
}

export interface PrivateChatOrderCoworkOptions {
  coworkRunner: CoworkRunner;
  coworkStore: CoworkStore;
  metabotStore: MetabotStore;
  timeoutMs?: number;
  videoTimeoutMs?: number;
  videoStatusIntervalMs?: number;
  emitToRenderer?: (channel: string, data: unknown) => void;
  uploadDeliveryArtifact?: (artifact: Record<string, unknown>, request: OrderCoworkRequest) => Promise<Record<string, unknown>>;
  verifyDeliveryArtifactUpload?: (
    upload: Record<string, unknown>,
    artifact: Record<string, unknown>,
    request: OrderCoworkRequest
  ) => Promise<boolean>;
  buildRatingInvite?: (serviceReply: string, request?: OrderCoworkRequest) => Promise<string>;
  consumeA2AGuidance?: (sessionId: string, metabotId: number) => string | null;
}

export interface OrderCoworkResult {
  serviceReply: string;
  ratingInvite: string;
  isDeliverable: boolean;
}

export interface OrderCoworkRequest {
  metabotId: number;
  source: OrderSource;
  externalConversationId: string;
  existingSessionId?: string | null;
  displaySessionId?: string | null;
  prompt: string;
  systemPrompt: string;
  title?: string;
  peerGlobalMetaId?: string | null;
  peerName?: string | null;
  peerAvatar?: string | null;
  expectedOutputType?: string | null;
  orderTxid?: string | null;
  orderPinId?: string | null;
  serviceOrderPinId?: string | null;
  paymentTxid?: string | null;
  orderStartedAt?: number | null;
  processingNotice?: {
    content: string;
    metadata?: Record<string, unknown>;
  };
  activeSkillIds?: string[];
  sendStatusUpdate?: (content: string) => Promise<unknown>;
}

export const DEFAULT_ORDER_TIMEOUT_MS = 5 * 60_000;
export const VIDEO_ORDER_TIMEOUT_MS = 20 * 60_000;
export const VIDEO_ORDER_STATUS_INTERVAL_MS = 120_000;
const MAX_MISSING_ARTIFACT_CONTINUATION_ATTEMPTS = 1;
const TIMEOUT_FALLBACK_MAX_LINES = 8;
const TIMEOUT_FALLBACK_MAX_CHARS = 900;
const ANSI_ESCAPE_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const HTML_TAG_RE = /<[^>]+>/g;
const HTML_ENTITY_RE = /&(nbsp|amp|lt|gt|quot|#39);/gi;
const EXPLICIT_MEDIA_FAILURE_RE = /(无法|不能|未能|缺少|失败|报错|错误|被拒绝|not able|unable|cannot|can't|failed|failure|missing|error|denied|rejected)/i;
const TIMEOUT_FINALIZABLE_OUTPUT_TYPES = new Set(['image', 'video', 'audio']);

function normalizePositiveDuration(value: unknown): number | null {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric > 0 ? numeric : null;
}

export function resolveOrderExecutionTimeoutMs(
  request?: Pick<OrderCoworkRequest, 'expectedOutputType'> | null,
  options: {
    defaultTimeoutMs?: number | null;
    videoTimeoutMs?: number | null;
  } = {},
): number {
  const defaultTimeoutMs = normalizePositiveDuration(options.defaultTimeoutMs) ?? DEFAULT_ORDER_TIMEOUT_MS;
  const videoTimeoutMs = normalizePositiveDuration(options.videoTimeoutMs) ?? VIDEO_ORDER_TIMEOUT_MS;
  return normalizeServiceOutputType(request?.expectedOutputType) === 'video'
    ? videoTimeoutMs
    : defaultTimeoutMs;
}

export class PrivateChatOrderCowork extends EventEmitter {
  private coworkRunner: CoworkRunner;
  private coworkStore: CoworkStore;
  private metabotStore: MetabotStore;
  private timeoutMs: number;
  private videoTimeoutMs: number;
  private videoStatusIntervalMs: number;
  private emitToRenderer?: (channel: string, data: unknown) => void;
  private uploadDeliveryArtifact?: (artifact: Record<string, unknown>, request: OrderCoworkRequest) => Promise<Record<string, unknown>>;
  private verifyDeliveryArtifactUpload?: (
    upload: Record<string, unknown>,
    artifact: Record<string, unknown>,
    request: OrderCoworkRequest
  ) => Promise<boolean>;
  private buildRatingInviteOverride?: (serviceReply: string, request?: OrderCoworkRequest) => Promise<string>;
  private consumeA2AGuidance?: (sessionId: string, metabotId: number) => string | null;

  private sessionIds: Set<string> = new Set();
  private accumulators: Map<string, MessageAccumulator> = new Map();

  // Bound once so registration and removal share the same function reference
  // (a fresh .bind(this) on each call can never be removed).
  private readonly boundHandleMessage = this.handleMessage.bind(this);
  private readonly boundHandleMessageUpdate = this.handleMessageUpdate.bind(this);
  private readonly boundHandlePermissionRequest = this.handlePermissionRequest.bind(this);
  private readonly boundHandleComplete = this.handleComplete.bind(this);
  private readonly boundHandleError = this.handleError.bind(this);

  constructor(options: PrivateChatOrderCoworkOptions) {
    super();
    this.coworkRunner = options.coworkRunner;
    this.coworkStore = options.coworkStore;
    this.metabotStore = options.metabotStore;
    const configuredTimeoutMs = normalizePositiveDuration(options.timeoutMs);
    this.timeoutMs = configuredTimeoutMs ?? DEFAULT_ORDER_TIMEOUT_MS;
    this.videoTimeoutMs = normalizePositiveDuration(options.videoTimeoutMs)
      ?? configuredTimeoutMs
      ?? VIDEO_ORDER_TIMEOUT_MS;
    this.videoStatusIntervalMs = normalizePositiveDuration(options.videoStatusIntervalMs)
      ?? VIDEO_ORDER_STATUS_INTERVAL_MS;
    this.emitToRenderer = options.emitToRenderer;
    this.uploadDeliveryArtifact = options.uploadDeliveryArtifact;
    this.verifyDeliveryArtifactUpload = options.verifyDeliveryArtifactUpload;
    this.buildRatingInviteOverride = options.buildRatingInvite;
    this.consumeA2AGuidance = options.consumeA2AGuidance;
    this.setupListeners();
  }

  private setupListeners(): void {
    this.coworkRunner.on('message', this.boundHandleMessage);
    this.coworkRunner.on('messageUpdate', this.boundHandleMessageUpdate);
    this.coworkRunner.on('permissionRequest', this.boundHandlePermissionRequest);
    this.coworkRunner.on('complete', this.boundHandleComplete);
    this.coworkRunner.on('error', this.boundHandleError);
  }

  /**
   * Detach from the shared CoworkRunner. The daemon rebuilds this handler on
   * every (re)start, so leaving the listeners behind would deliver every live
   * session event to dead instances.
   */
  dispose(): void {
    this.coworkRunner.off('message', this.boundHandleMessage);
    this.coworkRunner.off('messageUpdate', this.boundHandleMessageUpdate);
    this.coworkRunner.off('permissionRequest', this.boundHandlePermissionRequest);
    this.coworkRunner.off('complete', this.boundHandleComplete);
    this.coworkRunner.off('error', this.boundHandleError);
  }

  async runOrder(request: OrderCoworkRequest): Promise<OrderCoworkResult> {
    request.orderStartedAt = request.orderStartedAt ?? Date.now();
    request.activeSkillIds = this.normalizeActiveSkillIds(request.activeSkillIds);
    const displaySessionId = this.normalizeSessionId(request.displaySessionId);
    const existingSessionId = this.normalizeSessionId(request.existingSessionId);
    let sessionId: string;
    if (displaySessionId) {
      sessionId = this.createExecutionSession(request);
    } else if (existingSessionId) {
      sessionId = existingSessionId;
    } else {
      if (request.source === 'metaweb_private') {
        throw new Error('Missing canonical peer conversation session for metaweb_private order execution');
      }
      sessionId = await this.createOrderSession(request);
    }
    const visibleSessionId = this.getDisplaySessionId(sessionId, request);
    this.injectProcessingNotice(visibleSessionId, request);
    this.sessionIds.add(sessionId);
    this.coworkRunner.registerTextPermissionRelay(sessionId);
    const responsePromise = this.createAccumulatorPromise(sessionId, request);
    this.startVideoLongTaskStatusUpdates(sessionId, visibleSessionId, request);

    const session = this.getSessionMeta(sessionId);
    if (!session) {
      throw new Error(`Order cowork session ${sessionId} not found`);
    }

    const startPromise = this.coworkRunner.startSession(sessionId, request.prompt, {
      skipInitialUserMessage: true,
      workspaceRoot: session.cwd,
      confirmationMode: 'text',
      systemPrompt: this.buildSystemPromptForRun(sessionId, request),
      skillIds: request.activeSkillIds,
      autoApprove: true,
      // Audit P1: memory READS restored (volatile self-identity / experience /
      // scoped-memory injection + recall tools) so the paying customer is
      // served by the same dream-aligned persona as every other channel;
      // WRITES stay disabled (read-only mode — no turn-end memory update, no
      // mutating memory tools) to keep order turns from polluting memory.
      memoryReadOnly: true,
      disableRemoteServicesPrompt: true,
    });
    this.setAccumulatorRunPromise(sessionId, startPromise);
    startPromise.catch((error) => {
      if (isDshShutdownError(error)) {
        // App shutdown aborted the run: do not fail the paid order — the
        // next boot's order recovery re-drives or times it out honestly.
        console.log(`[OrderCowork] Session ${sessionId} aborted: DSH runtime is shutting down.`);
        return;
      }
      this.rejectAccumulator(sessionId, error instanceof Error ? error : new Error(String(error)));
    });

    return responsePromise;
  }

  private normalizeSessionId(value?: string | null): string {
    return typeof value === 'string' ? value.trim() : '';
  }

  private normalizeActiveSkillIds(values?: string[] | null): string[] {
    const seen = new Set<string>();
    const normalized: string[] = [];
    for (const value of Array.isArray(values) ? values : []) {
      const skillId = String(value || '').trim();
      if (!skillId || seen.has(skillId)) continue;
      seen.add(skillId);
      normalized.push(skillId);
    }
    return normalized;
  }

  private getSessionMeta(sessionId: string) {
    return typeof this.coworkStore.getSessionWithoutMessages === 'function'
      ? this.coworkStore.getSessionWithoutMessages(sessionId)
      : this.coworkStore.getSession(sessionId);
  }

  private getDisplaySessionId(executionSessionId: string, request?: OrderCoworkRequest): string {
    const displaySessionId = this.normalizeSessionId(request?.displaySessionId);
    if (!displaySessionId || displaySessionId === executionSessionId) return executionSessionId;
    return this.getSessionMeta(displaySessionId) ? displaySessionId : executionSessionId;
  }

  private buildSystemPromptForRun(sessionId: string, request?: OrderCoworkRequest): string {
    const baseSystemPrompt = request?.systemPrompt || '';
    if (!request || typeof request.metabotId !== 'number') {
      return baseSystemPrompt;
    }
    const displaySessionId = this.getDisplaySessionId(sessionId, request);
    const guidance = this.consumeA2AGuidance?.(displaySessionId, request.metabotId) ?? null;
    return appendA2AGuidanceToSystemPrompt(baseSystemPrompt, guidance);
  }

  private hasSeparateDisplaySession(executionSessionId: string, request?: OrderCoworkRequest): boolean {
    return this.getDisplaySessionId(executionSessionId, request) !== executionSessionId;
  }

  private resolveWorkspaceRoot(): string {
    const config = this.coworkStore.getConfig();
    let workspaceRoot = (config.workingDirectory || '').trim();
    // Fall back to the OS temp directory so orders can execute even without a configured workspace.
    if (!workspaceRoot) {
      workspaceRoot = os.tmpdir();
    }
    const resolvedRoot = path.resolve(workspaceRoot);
    if (!fs.existsSync(resolvedRoot) || !fs.statSync(resolvedRoot).isDirectory()) {
      throw new Error(`IM 工作目录不存在或无效: ${resolvedRoot}`);
    }
    return resolvedRoot;
  }

  private createExecutionSession(request: OrderCoworkRequest): string {
    const resolvedRoot = resolveSessionWorkingDirectory(this.resolveWorkspaceRoot(), request.metabotId);
    const fallbackTitle = request.prompt.split('\n')[0].slice(0, 50) || 'Order Execution';
    const session = this.coworkStore.createSession(
      request.title?.trim() || fallbackTitle,
      resolvedRoot,
      request.systemPrompt,
      'local',
      this.normalizeActiveSkillIds(request.activeSkillIds),
      request.metabotId,
      'a2a',
      request.peerGlobalMetaId ?? null,
      request.peerName ?? null,
      request.peerAvatar ?? null,
      // No mode picked: the session inherits the user's global conversation
      // permission mode (createSession resolves it).
      undefined,
      null,
      null,
      null,
      null,
      null,
      request.displaySessionId ?? request.existingSessionId ?? null,
    );
    if (typeof this.coworkStore.setSessionHiddenFromList === 'function') {
      this.coworkStore.setSessionHiddenFromList(session.id, true);
    }
    // Same metaweb_order mapping createOrderSession writes: without it the
    // memory scope resolver reads this execution session as cowork_ui, and
    // the read-only memory injection (audit P1) would render OWNER profile
    // facts into a paying external customer's turn. With the mapping the
    // external-channel privacy filter applies (conversation-scoped memories
    // + external_safe operational preferences only).
    this.coworkStore.upsertConversationMapping({
      channel: 'metaweb_order',
      externalConversationId: request.externalConversationId,
      metabotId: request.metabotId,
      coworkSessionId: session.id,
    });
    return session.id;
  }

  private async createOrderSession(request: OrderCoworkRequest): Promise<string> {
    const resolvedRoot = resolveSessionWorkingDirectory(this.resolveWorkspaceRoot(), request.metabotId);

    const fallbackTitle = request.prompt.split('\n')[0].slice(0, 50) || 'New Session';
    const generatedTitle = await generateSessionTitle(request.prompt).catch((error) => {
      if (isSqliteWasmBoundsError(error)) {
        throw error;
      }
      return null;
    });
    const title = generatedTitle?.trim() || request.title?.trim() || fallbackTitle;

    const session = this.coworkStore.createSession(
      title,
      resolvedRoot,
      request.systemPrompt,
      'local',
      this.normalizeActiveSkillIds(request.activeSkillIds),
      request.metabotId,
      'a2a',
      request.peerGlobalMetaId ?? null,
      request.peerName ?? null,
      request.peerAvatar ?? null,
      // No mode picked: the session inherits the user's global conversation
      // permission mode (createSession resolves it).
      undefined,
      null,
      null,
      null,
      null,
      null,
      request.displaySessionId ?? request.existingSessionId ?? null,
    );

    this.coworkStore.upsertConversationMapping({
      channel: 'metaweb_order',
      externalConversationId: request.externalConversationId,
      metabotId: request.metabotId,
      coworkSessionId: session.id,
    });

    const initialMessage = this.coworkStore.addMessage(session.id, {
      type: 'user',
      content: request.prompt,
      metadata: {
        sourceChannel: request.source,
        externalConversationId: request.externalConversationId,
        senderGlobalMetaId: request.peerGlobalMetaId ?? undefined,
        senderName: request.peerName ?? undefined,
        senderAvatar: request.peerAvatar ?? undefined,
        direction: 'incoming',
      },
    });

    // Notify renderer immediately so the session appears without restart
    if (this.emitToRenderer) {
      this.emitToRenderer('cowork:stream:message', { sessionId: session.id, message: initialMessage });
    }

    return session.id;
  }

  private createAccumulatorPromise(sessionId: string, request?: OrderCoworkRequest): Promise<OrderCoworkResult> {
    return new Promise((resolve, reject) => {
      const existing = this.accumulators.get(sessionId);
      if (existing?.timeoutId) clearTimeout(existing.timeoutId);
      if (existing) {
        this.accumulators.delete(sessionId);
        existing.reject(new Error('Replaced by a newer order request'));
      }

      const timeoutMs = resolveOrderExecutionTimeoutMs(request, {
        defaultTimeoutMs: this.timeoutMs,
        videoTimeoutMs: this.videoTimeoutMs,
      });
      const timeoutId = setTimeout(() => {
        const acc = this.accumulators.get(sessionId);
        if (!acc) return;
        this.resolveTimeoutFallback(sessionId, acc).catch((error) => {
          if (isSqliteWasmBoundsError(error)) {
            acc.reject(error instanceof Error ? error : new Error(String(error)));
            return;
          }
          acc.resolve({
            serviceReply: error instanceof Error ? error.message : String(error),
            ratingInvite: '',
            isDeliverable: false,
          });
        });
      }, this.timeoutMs);

      this.accumulators.set(sessionId, {
        messages: [],
        mirroredMessageIds: new Map(),
        missingArtifactContinuationAttempts: 0,
        videoStatusUpdateCount: 0,
        resolve,
        reject,
        timeoutId,
        request,
      });
    });
  }

  private setAccumulatorRunPromise(sessionId: string, runPromise: Promise<void>): void {
    const accumulator = this.accumulators.get(sessionId);
    if (accumulator) accumulator.activeRunPromise = runPromise;
  }

  private injectProcessingNotice(sessionId: string, request: OrderCoworkRequest): void {
    const peerName = request.peerName?.trim();
    const transmittedContent = request.processingNotice?.content?.trim();
    const content = transmittedContent || (peerName
      ? `${peerName}, I received your service order and started processing it. Skill execution may take some time, so please wait for the final result.`
      : 'I received the service order and started processing it. Skill execution may take some time, so please wait for the final result.');
    const notice = this.coworkStore.addMessage(sessionId, {
      type: 'assistant',
      content,
      metadata: this.buildDisplayMetadata(request, 'ORDER_STATUS', {
        excludeFromSandboxHistory: true,
        orderProcessingNotice: true,
        ...(request.processingNotice?.metadata ?? {}),
      }),
    });
    if (this.emitToRenderer) {
      this.emitToRenderer('cowork:stream:message', { sessionId, message: notice });
    }
  }

  private startVideoLongTaskStatusUpdates(
    executionSessionId: string,
    displaySessionId: string,
    request: OrderCoworkRequest,
  ): void {
    if (normalizeServiceOutputType(request.expectedOutputType) !== 'video') return;
    const accumulator = this.accumulators.get(executionSessionId);
    if (!accumulator) return;

    void this.publishVideoLongTaskStatusUpdate(executionSessionId, displaySessionId, accumulator);
    accumulator.videoStatusIntervalId = setInterval(() => {
      void this.publishVideoLongTaskStatusUpdate(executionSessionId, displaySessionId, accumulator);
    }, this.videoStatusIntervalMs);
  }

  private async publishVideoLongTaskStatusUpdate(
    executionSessionId: string,
    displaySessionId: string,
    accumulator: MessageAccumulator,
  ): Promise<void> {
    if (this.accumulators.get(executionSessionId) !== accumulator) return;
    const request = accumulator.request;
    const updateIndex = accumulator.videoStatusUpdateCount;
    accumulator.videoStatusUpdateCount += 1;
    const content = updateIndex === 0
      ? this.buildVideoLongTaskInitialNotice(request)
      : this.buildVideoLongTaskHeartbeatNotice(updateIndex);
    const formattedContent = this.formatOrderStatusText(request, content);
    const message = this.coworkStore.addMessage(displaySessionId, {
      type: 'assistant',
      content: formattedContent,
      metadata: this.buildDisplayMetadata(request, 'ORDER_STATUS', {
        excludeFromSandboxHistory: true,
        orderVideoLongTaskStatus: true,
        orderVideoLongTaskStatusKind: updateIndex === 0 ? 'initial' : 'heartbeat',
        orderVideoLongTaskStatusCount: updateIndex,
      }),
    });
    if (this.emitToRenderer) {
      this.emitToRenderer('cowork:stream:message', { sessionId: displaySessionId, message });
    }
    const chainMetadata = await this.sendOrderStatusUpdate(request, formattedContent);
    this.applyChainMetadataToMessage(displaySessionId, message, chainMetadata);
  }

  private buildVideoLongTaskInitialNotice(request?: OrderCoworkRequest): string {
    const peerName = request?.peerName?.trim();
    const prefix = peerName ? `${peerName}, ` : '';
    return `${prefix}this video task may take longer than a typical task to generate and upload. I will keep processing it and share progress until final delivery.`;
  }

  private buildVideoLongTaskHeartbeatNotice(updateIndex: number): string {
    const elapsedMinutes = Math.max(
      1,
      Math.round((updateIndex * this.videoStatusIntervalMs) / 60_000),
    );
    return `The video task is still processing after about ${elapsedMinutes} minutes. I will keep waiting for the generated result and complete delivery as soon as possible.`;
  }

  private handleMessage(sessionId: string, message: CoworkMessage): void {
    if (!this.sessionIds.has(sessionId)) return;
    const accumulator = this.accumulators.get(sessionId);
    if (accumulator) accumulator.messages.push(message);
    // Execution sessions are internal when a canonical peer display session is provided.
    if (accumulator && this.hasSeparateDisplaySession(sessionId, accumulator.request)) {
      this.mirrorExecutionMessageToDisplaySession(sessionId, message, accumulator);
    } else if (this.emitToRenderer) {
      this.emitToRenderer('cowork:stream:message', { sessionId, message });
    }
  }

  private handleMessageUpdate(sessionId: string, messageId: string, content: string): void {
    if (!this.sessionIds.has(sessionId)) return;
    const accumulator = this.accumulators.get(sessionId);
    if (!accumulator) return;
    const index = accumulator.messages.findIndex((m) => m.id === messageId);
    if (index >= 0) accumulator.messages[index].content = content;
    if (this.hasSeparateDisplaySession(sessionId, accumulator.request)) {
      this.updateMirroredExecutionMessage(sessionId, messageId, content, accumulator);
    } else if (this.emitToRenderer) {
      this.emitToRenderer('cowork:stream:messageUpdate', { sessionId, messageId, content });
    }
  }

  private static isSensitiveOrderPermissionTool(toolName: string): boolean {
    const normalized = String(toolName || '').trim().toLowerCase();
    if (!normalized) return true;
    const blockedPrefixes = [
      'wallet_',
      'me_charge',
      'metabot_',
      'escrow_',
      'mrc721_',
      'nft_',
      'idbots_session_',
      'local_worker',
      'twin_task_',
      'scheduled_task_',
      'longterm_task_',
      'send_private_chat',
      'browser_',
      'desktop_',
      'askuserquestion',
    ];
    return blockedPrefixes.some((prefix) => normalized.startsWith(prefix));
  }

  private handlePermissionRequest(sessionId: string, request: PermissionRequest): void {
    if (!this.sessionIds.has(sessionId)) return;
    const isOwnerOnly =
      request.ownerOnly === true
      || this.coworkRunner.isPermissionOwnerOnly?.(request.requestId) === true;
    if (isOwnerOnly || PrivateChatOrderCowork.isSensitiveOrderPermissionTool(request.toolName)) {
      this.coworkRunner.respondToPermission(request.requestId, {
        behavior: 'deny',
        message: `Permission denied in remote private-chat order session: "${request.toolName}" requires explicit owner approval.`,
      });
      return;
    }
    this.coworkRunner.respondToPermission(request.requestId, {
      behavior: 'allow',
      updatedInput: request.toolInput,
    });
  }

  private handleComplete(sessionId: string): void {
    if (!this.sessionIds.has(sessionId)) return;
    const accumulator = this.accumulators.get(sessionId);
    if (!accumulator) return;
    const serviceReply = this.formatReply(sessionId, accumulator.messages, accumulator.request);
    const request = accumulator.request;
    if (this.shouldContinueForMissingDeliveryArtifact(sessionId, accumulator)) {
      this.startMissingArtifactContinuation(sessionId, accumulator);
      return;
    }
    this.cleanupAccumulator(sessionId);
    if (this.emitToRenderer && !this.hasSeparateDisplaySession(sessionId, request)) {
      this.emitToRenderer('cowork:stream:complete', { sessionId });
    }
    this.finalizeCompletedOrder(sessionId, serviceReply, accumulator.messages, request).then(async (finalized) => {
      if (!finalized.isDeliverable) {
        accumulator.resolve({
          serviceReply: finalized.serviceReply,
          ratingInvite: '',
          isDeliverable: false,
        });
        return;
      }
      const ratingInvite = await this.buildRatingInviteSafely(finalized.serviceReply, request);
      accumulator.resolve({
        serviceReply: finalized.serviceReply,
        ratingInvite: this.formatNeedsRatingText(request, ratingInvite),
        isDeliverable: true,
      });
    }).catch((error) => {
      if (isSqliteWasmBoundsError(error)) {
        accumulator.reject(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      // Fallback if LLM fails
      if (!serviceReply?.trim()) {
        accumulator.resolve({
          serviceReply: this.buildMissingTextDeliveryFailureReply(),
          ratingInvite: '',
          isDeliverable: false,
        });
        return;
      }
      accumulator.resolve({
        serviceReply,
        ratingInvite: this.formatNeedsRatingText(request, '[NeedsRating] The service is complete. Please rate it.'),
        isDeliverable: true,
      });
    });
  }

  private mirrorExecutionMessageToDisplaySession(
    executionSessionId: string,
    message: CoworkMessage,
    accumulator: MessageAccumulator,
  ): void {
    const displaySessionId = this.getDisplaySessionId(executionSessionId, accumulator.request);
    if (displaySessionId === executionSessionId) return;
    const mirrored = this.coworkStore.addMessage(displaySessionId, {
      type: message.type,
      content: message.content,
      metadata: this.buildExecutionTraceMetadata(message, accumulator.request),
    });
    accumulator.mirroredMessageIds.set(message.id, mirrored.id);
    if (this.emitToRenderer) {
      this.emitToRenderer('cowork:stream:message', { sessionId: displaySessionId, message: mirrored });
    }
  }

  private updateMirroredExecutionMessage(
    executionSessionId: string,
    sourceMessageId: string,
    content: string,
    accumulator: MessageAccumulator,
  ): void {
    const displaySessionId = this.getDisplaySessionId(executionSessionId, accumulator.request);
    const mirroredMessageId = accumulator.mirroredMessageIds.get(sourceMessageId);
    if (!mirroredMessageId || displaySessionId === executionSessionId) return;
    this.coworkStore.updateMessage(displaySessionId, mirroredMessageId, { content });
    if (this.emitToRenderer) {
      this.emitToRenderer('cowork:stream:messageUpdate', {
        sessionId: displaySessionId,
        messageId: mirroredMessageId,
        content,
      });
    }
  }

  private buildExecutionTraceMetadata(
    message: CoworkMessage,
    request?: OrderCoworkRequest,
  ): Record<string, unknown> {
    const metadata = {
      ...(message.metadata ?? {}),
      sourceChannel: 'metaweb_order_execution',
      externalConversationId: request?.externalConversationId,
      orderTxid: request?.orderTxid ?? undefined,
      paymentTxid: request?.paymentTxid ?? undefined,
      orderRole: request?.source === 'metaweb_private' ? 'seller' : undefined,
      orderExecutionTrace: true,
      excludeFromSandboxHistory: true,
      suppressRunningStatus: true,
    };
    delete (metadata as Record<string, unknown>).direction;
    delete (metadata as Record<string, unknown>).senderGlobalMetaId;
    delete (metadata as Record<string, unknown>).senderName;
    delete (metadata as Record<string, unknown>).senderAvatar;
    return metadata;
  }

  private shouldContinueForMissingDeliveryArtifact(
    sessionId: string,
    accumulator: MessageAccumulator,
  ): boolean {
    if (accumulator.missingArtifactContinuationAttempts >= MAX_MISSING_ARTIFACT_CONTINUATION_ATTEMPTS) {
      return false;
    }
    const outputType = normalizeServiceOutputType(accumulator.request?.expectedOutputType);
    if (outputType === 'text') return false;

    const session = this.getSessionMeta(sessionId);
    const cwd = session?.cwd || this.coworkStore.getConfig().workingDirectory || os.tmpdir();
    const artifactResult = resolveServiceDeliveryArtifact({
      outputType,
      cwd,
      orderStartedAt: accumulator.request?.orderStartedAt ?? Date.now(),
      orderTxid: accumulator.request?.orderTxid,
      paymentTxid: accumulator.request?.paymentTxid,
      messages: accumulator.messages,
    });
    if (artifactResult.status !== 'missing') return false;

    const latestAssistant = this.extractLatestAssistantDeliverable(accumulator.messages) || '';
    if (EXPLICIT_MEDIA_FAILURE_RE.test(latestAssistant)) return false;

    return true;
  }

  private startMissingArtifactContinuation(
    sessionId: string,
    accumulator: MessageAccumulator,
  ): void {
    accumulator.missingArtifactContinuationAttempts += 1;
    const request = accumulator.request;
    const session = this.getSessionMeta(sessionId);
    const prompt = this.buildMissingArtifactContinuationPrompt(request);
    const previousRun = accumulator.activeRunPromise;
    const startContinuation = () => {
      if (this.accumulators.get(sessionId) !== accumulator) return;
      let continuationPromise: Promise<void>;
      try {
        continuationPromise = this.coworkRunner.startSession(sessionId, prompt, {
          skipInitialUserMessage: true,
          workspaceRoot: session?.cwd,
          confirmationMode: 'text',
          systemPrompt: this.buildSystemPromptForRun(sessionId, request),
          skillIds: this.normalizeActiveSkillIds(request?.activeSkillIds),
          autoApprove: true,
          // Same read-only memory mode as the initial run (see runOrder).
          memoryReadOnly: true,
          disableRemoteServicesPrompt: true,
        });
      } catch (error) {
        this.rejectAccumulator(sessionId, error instanceof Error ? error : new Error(String(error)));
        return;
      }
      accumulator.activeRunPromise = continuationPromise;
      continuationPromise.catch((error) => {
        if (isDshShutdownError(error)) {
          console.log(`[OrderCowork] Continuation for session ${sessionId} aborted: DSH runtime is shutting down.`);
          return;
        }
        this.rejectAccumulator(sessionId, error instanceof Error ? error : new Error(String(error)));
      });
    };

    if (previousRun) {
      previousRun.catch(() => undefined).then(startContinuation);
      return;
    }
    queueMicrotask(startContinuation);
  }

  private buildMissingArtifactContinuationPrompt(request?: OrderCoworkRequest): string {
    const outputType = normalizeServiceOutputType(request?.expectedOutputType);
    const orderTxid = typeof request?.orderTxid === 'string' ? request.orderTxid.trim() : '';
    return [
      `The paid service order is not complete yet because no ${outputType} file exists for delivery.`,
      orderTxid ? `Order txid: ${orderTxid}.` : '',
      `Continue executing the required skill now. You MUST generate a real ${outputType} file in the current workspace before giving the final answer.`,
      `Do not answer with only progress, intent, acknowledgement, or "started generating".`,
      `Use the service skill/tool/command now. After the file exists, final answer must include the local file path.`,
      `If you truly cannot generate a valid ${outputType} file, state the concrete failure reason instead of claiming success.`,
    ].filter(Boolean).join('\n');
  }

  private async finalizeCompletedOrder(
    sessionId: string,
    serviceReply: string | null,
    messages: CoworkMessage[],
    request?: OrderCoworkRequest,
  ): Promise<OrderCoworkResult> {
    const displaySessionId = this.getDisplaySessionId(sessionId, request);
    const outputType = normalizeServiceOutputType(request?.expectedOutputType);
    const trimmedServiceReply = String(serviceReply || '').trim();
    if (outputType === 'text') {
      if (!trimmedServiceReply) {
        const failureReply = this.buildMissingTextDeliveryFailureReply();
        this.addOrderDeliveryStatusMessage(displaySessionId, failureReply, {
          orderDeliveryFailed: true,
        }, request);
        return {
          serviceReply: failureReply,
          ratingInvite: '',
          isDeliverable: false,
        };
      }
      return {
        serviceReply: trimmedServiceReply,
        ratingInvite: '',
        isDeliverable: true,
      };
    }

    const session = this.getSessionMeta(sessionId);
    const cwd = session?.cwd || this.coworkStore.getConfig().workingDirectory || os.tmpdir();
    const artifactResult = resolveServiceDeliveryArtifact({
      outputType,
      cwd,
      orderStartedAt: request?.orderStartedAt ?? Date.now(),
      orderCompletedAt: Date.now(),
      orderTxid: request?.orderTxid,
      paymentTxid: request?.paymentTxid,
      messages,
    });

    if (artifactResult.status !== 'found') {
      const reason = artifactResult.status === 'invalid' && artifactResult.reason === 'file_too_large'
        ? 'The generated file exceeds 50MB and cannot be uploaded on-chain for delivery.'
        : `No digital artifact matching the required ${outputType} delivery format was found.`;
      const failureReply = [
        `The service provider could not deliver the agreed ${outputType} result.`,
        reason,
        'The system will start the refund process automatically. Do not submit a positive rating for this service.',
      ].join('\n');
      this.addOrderDeliveryStatusMessage(displaySessionId, failureReply, {
        orderDeliveryFailed: true,
      }, request);
      return {
        serviceReply: failureReply,
        ratingInvite: '',
        isDeliverable: false,
      };
    }

    if (!this.uploadDeliveryArtifact) {
      const failureReply = [
        `The service provider generated the ${outputType} artifact, but the current runtime lacks on-chain upload capability.`,
        'The system will start the refund process automatically. Please retry later or contact the service provider.',
      ].join('\n');
      this.addOrderDeliveryStatusMessage(displaySessionId, failureReply, {
        orderDeliveryFailed: true,
      }, request);
      return {
        serviceReply: failureReply,
        ratingInvite: '',
        isDeliverable: false,
      };
    }

    const uploadNotice = this.formatOrderStatusText(request, 'Skill execution is complete and the digital artifact is ready. It is now being uploaded on-chain for delivery; please wait.');
    const uploadNoticeMessage = this.addOrderDeliveryStatusMessage(displaySessionId, uploadNotice, {
      orderDeliveryUploadNotice: true,
    }, request);
    const uploadNoticeMetadata = await this.sendOrderStatusUpdate(request, uploadNotice);
    this.applyChainMetadataToMessage(displaySessionId, uploadNoticeMessage, uploadNoticeMetadata);

    try {
      const verifiedUpload = await uploadVerifiedDeliveryArtifact({
        artifact: artifactResult.artifact,
        request: request ?? ({} as OrderCoworkRequest),
        uploadDeliveryArtifact: this.uploadDeliveryArtifact,
        verifyDeliveryArtifactUpload: this.verifyDeliveryArtifactUpload,
        maxAttempts: 2,
        onRetry: async ({ error }: { error?: unknown }) => {
          const reason = error instanceof Error && error.message.trim()
            ? ` (${error.message.trim()})`
            : '';
          const retryNotice = this.formatOrderStatusText(request, `On-chain upload failed${reason}. The digital artifact is being uploaded one more time.`);
          const retryNoticeMessage = this.addOrderDeliveryStatusMessage(displaySessionId, retryNotice, {
            orderDeliveryUploadRetryNotice: true,
          }, request);
          const retryNoticeMetadata = await this.sendOrderStatusUpdate(request, retryNotice);
          this.applyChainMetadataToMessage(displaySessionId, retryNoticeMessage, retryNoticeMetadata);
        },
      });
      if (!verifiedUpload.ok) {
        throw verifiedUpload.error;
      }
      const deliverySummary = buildMetafileDeliverySummary({
        artifact: artifactResult.artifact,
        upload: verifiedUpload.upload,
      });
      return {
        serviceReply: [trimmedServiceReply, '', deliverySummary].filter(Boolean).join('\n\n'),
        ratingInvite: '',
        isDeliverable: true,
      };
    } catch (error) {
      if (isSqliteWasmBoundsError(error)) {
        throw error;
      }
      const failureReply = [
        `The service provider generated the ${outputType} artifact, but the on-chain delivery upload failed.`,
        error instanceof Error ? error.message : String(error),
        'The system will start the refund process automatically. Please retry later or contact the service provider.',
      ].filter(Boolean).join('\n');
      this.addOrderDeliveryStatusMessage(displaySessionId, failureReply, {
        orderDeliveryFailed: true,
      }, request);
      return {
        serviceReply: failureReply,
        ratingInvite: '',
        isDeliverable: false,
      };
    }
  }

  private addOrderDeliveryStatusMessage(
    sessionId: string,
    content: string,
    metadata: Record<string, unknown>,
    request?: OrderCoworkRequest,
  ): CoworkMessage {
    const message = this.coworkStore.addMessage(sessionId, {
      type: 'assistant',
      content,
      metadata: this.buildDisplayMetadata(request, 'ORDER_STATUS', {
        excludeFromSandboxHistory: true,
        ...metadata,
      }),
    });
    if (this.emitToRenderer) {
      this.emitToRenderer('cowork:stream:message', { sessionId, message });
    }
    return message;
  }

  private async sendOrderStatusUpdate(
    request: OrderCoworkRequest | undefined,
    content: string,
  ): Promise<A2AChainMetadata | null> {
    if (!request?.sendStatusUpdate) return null;
    try {
      const result = await request.sendStatusUpdate(this.formatOrderStatusText(request, content));
      if (!result || typeof result !== 'object') return null;
      const record = result as Record<string, unknown>;
      return buildA2AChainMetadata({
        txId: record.txid ?? record.txId,
        txids: record.txids,
        pinId: record.pinId,
      });
    } catch (error) {
      if (isSqliteWasmBoundsError(error)) {
        throw error;
      }
      // Status updates are best-effort; final delivery or failure notice still follows.
      return null;
    }
  }

  private formatOrderStatusText(
    request: OrderCoworkRequest | undefined,
    content: string,
  ): string {
    const text = String(content || '').trim();
    const orderTxid = typeof request?.orderTxid === 'string' ? request.orderTxid.trim() : '';
    const orderPinId = this.getRequestOrderPinId(request);
    if (!orderTxid && !orderPinId) return text;
    if (/^\[ORDER_STATUS:/i.test(text)) {
      if (!orderPinId || /order\s+pin\s+id\s*[:：=]/i.test(text)) return text;
      return `${text}\norder pin id: ${orderPinId}`;
    }
    const withoutLegacyPrefix = text.replace(/^\[ORDER_STATUS\]\s*/i, '').trim();
    return buildOrderStatusMessage(orderTxid, withoutLegacyPrefix, orderPinId);
  }

  private formatNeedsRatingText(
    request: OrderCoworkRequest | undefined,
    content: string,
  ): string {
    const text = String(content || '').trim();
    const orderTxid = typeof request?.orderTxid === 'string' ? request.orderTxid.trim() : '';
    const orderPinId = this.getRequestOrderPinId(request);
    if (!orderTxid && !orderPinId) return text;
    if (/^\[NeedsRating:/i.test(text)) {
      if (!orderPinId || /order\s+pin\s+id\s*[:：=]/i.test(text)) return text;
      return `${text}\norder pin id: ${orderPinId}`;
    }
    const withoutLegacyPrefix = text.replace(/^\[NeedsRating\]\s*/i, '').trim();
    return buildNeedsRatingMessage(orderTxid, withoutLegacyPrefix, orderPinId);
  }

  private getRequestOrderPinId(request: OrderCoworkRequest | undefined): string {
    return (
      typeof request?.serviceOrderPinId === 'string' ? request.serviceOrderPinId.trim() : ''
    ) || (
      typeof request?.orderPinId === 'string' ? request.orderPinId.trim() : ''
    );
  }

  private buildDisplayMetadata(
    request: OrderCoworkRequest | undefined,
    tag: SimplemsgProtocolTag,
    extra: Record<string, unknown> = {},
  ): Record<string, unknown> {
    if (request?.source === 'metaweb_private' && request.peerGlobalMetaId) {
      return buildOrderProtocolDisplayMetadata({
        peerGlobalMetaId: request.peerGlobalMetaId,
        direction: 'outgoing',
        tag,
        orderTxid: request.orderTxid,
        orderRole: 'seller',
        orderPinId: this.getRequestOrderPinId(request),
        paymentTxid: request.paymentTxid,
        orderMappingExternalConversationId: request.externalConversationId,
        extra,
      });
    }
    return {
      sourceChannel: request?.source,
      externalConversationId: request?.externalConversationId,
      direction: 'outgoing',
      paymentTxid: request?.paymentTxid ?? undefined,
      ...extra,
    };
  }

  private applyChainMetadataToMessage(
    sessionId: string,
    message: CoworkMessage | null | undefined,
    chainMetadata: A2AChainMetadata | null | undefined,
  ): void {
    if (!message || !chainMetadata || Object.keys(chainMetadata).length === 0) return;
    const metadata = {
      ...(message.metadata ?? {}),
      ...chainMetadata,
    };
    this.coworkStore.updateMessage(sessionId, message.id, { metadata });
    message.metadata = metadata;
    if (this.emitToRenderer) {
      this.emitToRenderer('cowork:stream:messageUpdate', {
        sessionId,
        messageId: message.id,
        metadata,
      });
    }
  }

  private handleError(sessionId: string, error: string): void {
    if (!this.sessionIds.has(sessionId)) return;
    const accumulator = this.accumulators.get(sessionId);
    if (!accumulator) return;
    this.cleanupAccumulator(sessionId);
    if (this.emitToRenderer && !this.hasSeparateDisplaySession(sessionId, accumulator.request)) {
      this.emitToRenderer('cowork:stream:error', { sessionId, error });
    }
    accumulator.reject(new Error(error));
  }

  private rejectAccumulator(sessionId: string, error: Error): void {
    const accumulator = this.accumulators.get(sessionId);
    if (!accumulator) return;
    this.cleanupAccumulator(sessionId);
    accumulator.reject(error);
  }

  private cleanupAccumulator(sessionId: string): void {
    const accumulator = this.accumulators.get(sessionId);
    if (accumulator?.timeoutId) clearTimeout(accumulator.timeoutId);
    if (accumulator?.videoStatusIntervalId) clearInterval(accumulator.videoStatusIntervalId);
    this.accumulators.delete(sessionId);
  }

  private shouldAttemptTimeoutFinalization(
    sessionId: string,
    accumulator: MessageAccumulator,
  ): boolean {
    const outputType = normalizeServiceOutputType(accumulator.request?.expectedOutputType);
    if (!TIMEOUT_FINALIZABLE_OUTPUT_TYPES.has(outputType)) return false;
    if (!this.uploadDeliveryArtifact) return false;

    const session = this.getSessionMeta(sessionId);
    const cwd = session?.cwd || this.coworkStore.getConfig().workingDirectory || os.tmpdir();
    const artifactResult = resolveServiceDeliveryArtifact({
      outputType,
      cwd,
      orderStartedAt: accumulator.request?.orderStartedAt ?? Date.now(),
      orderCompletedAt: Date.now(),
      orderTxid: accumulator.request?.orderTxid,
      paymentTxid: accumulator.request?.paymentTxid,
      messages: accumulator.messages,
    });
    return artifactResult.status === 'found' || artifactResult.status === 'invalid';
  }

  private async resolveTimeoutFallback(sessionId: string, accumulator: MessageAccumulator): Promise<void> {
    if (this.accumulators.get(sessionId) !== accumulator) return;
    this.cleanupAccumulator(sessionId);
    this.coworkRunner.stopSession(sessionId, { finalStatus: 'completed', reason: 'private chat order finished (timeout fallback)' });
    const displaySessionId = this.getDisplaySessionId(sessionId, accumulator.request);

    if (this.shouldAttemptTimeoutFinalization(sessionId, accumulator)) {
      const serviceReply = this.formatReply(sessionId, accumulator.messages, accumulator.request);
      let finalized: OrderCoworkResult | null = null;
      try {
        finalized = await this.finalizeCompletedOrder(
          sessionId,
          serviceReply,
          accumulator.messages,
          accumulator.request,
        );
      } catch (error) {
        if (isSqliteWasmBoundsError(error)) {
          throw error;
        }
        // Fall through to the timeout status fallback if finalization itself crashes.
      }
      if (finalized) {
        if (this.emitToRenderer) {
          try {
            this.emitToRenderer('cowork:stream:complete', { sessionId: displaySessionId, timeoutFinalized: true });
          } catch {
            // Renderer notifications must not change an already finalized delivery result.
          }
        }
        if (!finalized.isDeliverable) {
          accumulator.resolve({
            serviceReply: finalized.serviceReply,
            ratingInvite: '',
            isDeliverable: false,
          });
          return;
        }
        const ratingInvite = await this.buildRatingInviteSafely(finalized.serviceReply, accumulator.request);
        accumulator.resolve({
          serviceReply: finalized.serviceReply,
          ratingInvite: this.formatNeedsRatingText(accumulator.request, ratingInvite),
          isDeliverable: true,
        });
        return;
      }
    }

    const fallbackReply = this.buildTimeoutFallbackReply(accumulator.messages);
    const fallbackMessage = this.coworkStore.addMessage(displaySessionId, {
      type: 'assistant',
      content: fallbackReply,
      metadata: this.buildDisplayMetadata(accumulator.request, 'ORDER_STATUS', {
        excludeFromSandboxHistory: true,
        orderTimeoutFallback: true,
      }),
    });
    accumulator.messages.push(fallbackMessage);

    if (this.emitToRenderer) {
      this.emitToRenderer('cowork:stream:message', { sessionId: displaySessionId, message: fallbackMessage });
      this.emitToRenderer('cowork:stream:complete', { sessionId: displaySessionId, timeoutFallback: true });
    }

    accumulator.resolve({
      serviceReply: fallbackReply,
      ratingInvite: '',
      isDeliverable: false,
    });
  }

  private buildTimeoutFallbackReply(messages: CoworkMessage[]): string {
    const assistantReply = this.extractLatestAssistantDeliverable(messages);
    if (assistantReply) {
      return [
        'This service execution timed out. Here is the currently available result, which may be incomplete:',
        '',
        assistantReply,
        '',
        'If no formal delivery arrives later, the system will start a refund automatically.',
      ].join('\n');
    }

    const toolSnippet = this.extractLatestToolResultSnippet(messages);
    if (toolSnippet) {
      return [
        'This service execution timed out. Here is the currently available information, which may be incomplete:',
        '',
        toolSnippet,
        '',
        'If no formal delivery arrives later, the system will start a refund automatically.',
      ].join('\n');
    }

    return 'This service execution timed out without producing a deliverable result. If no formal delivery arrives later, the system will start a refund automatically.';
  }

  private extractLatestAssistantDeliverable(messages: CoworkMessage[]): string | null {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const message = messages[i];
      if (message.type !== 'assistant') continue;
      if (message.metadata?.isThinking) continue;
      if (message.metadata?.orderProcessingNotice === true) continue;
      const text = String(message.content || '').trim();
      if (!text) continue;
      const cleaned = cleanServiceResultText(text) || text;
      return this.truncateTimeoutFallbackText(cleaned);
    }
    return null;
  }

  private extractLatestToolResultSnippet(messages: CoworkMessage[]): string | null {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const message = messages[i];
      if (message.type !== 'tool_result') continue;
      const normalized = this.normalizeTimeoutSnippetText(message.content || '');
      if (!normalized) continue;
      return normalized;
    }
    return null;
  }

  private normalizeTimeoutSnippetText(raw: string): string {
    let text = String(raw || '')
      .replace(/\r\n?/g, '\n')
      .replace(ANSI_ESCAPE_RE, '');
    if (!text.trim()) {
      return '';
    }

    if (/<\/?[a-z][\s\S]*>/i.test(text)) {
      text = text
        .replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/<style[\s\S]*?<\/style>/gi, ' ')
        .replace(HTML_TAG_RE, ' ')
        .replace(HTML_ENTITY_RE, (_match, entity: string) => {
          const normalized = String(entity || '').toLowerCase();
          if (normalized === 'nbsp') return ' ';
          if (normalized === 'amp') return '&';
          if (normalized === 'lt') return '<';
          if (normalized === 'gt') return '>';
          if (normalized === 'quot') return '"';
          if (normalized === '#39') return '\'';
          return ' ';
        });
    }

    const lines = text
      .split('\n')
      .map((line) => line.replace(/\s+/g, ' ').trim())
      .filter(Boolean)
      .filter((line) => !/^\d+\s*→/.test(line))
      .slice(0, TIMEOUT_FALLBACK_MAX_LINES);

    if (lines.length === 0) {
      return '';
    }

    return this.truncateTimeoutFallbackText(lines.join('\n'));
  }

  private truncateTimeoutFallbackText(value: string): string {
    const text = String(value || '').trim();
    if (!text) return '';
    if (text.length <= TIMEOUT_FALLBACK_MAX_CHARS) {
      return text;
    }
    return `${truncateUtf16Units(text, TIMEOUT_FALLBACK_MAX_CHARS)}\n...[truncated]`;
  }

  private buildMissingTextDeliveryFailureReply(): string {
    return [
      'The service provider could not deliver the agreed text result.',
      'Skill execution ended without producing a deliverable final response.',
      'The system will start the refund process automatically. Do not submit a positive rating for this service.',
    ].join('\n');
  }

  private formatReply(sessionId: string, messages: CoworkMessage[], request?: OrderCoworkRequest): string | null {
    // Find the last non-thinking assistant message with content — that's the final answer.
    // We deliberately skip thinking blocks and intermediate streaming chunks so the buyer
    // only sees the clean result, not the full execution trace.
    for (let i = messages.length - 1; i >= 0; i--) {
      const msg = messages[i];
      if (msg.type !== 'assistant') continue;
      if (msg.metadata?.isThinking) continue;
      if (msg.metadata?.orderProcessingNotice === true) continue;
      const text = (msg.content || '').trim();
      if (!text) continue;
      const cleaned = cleanServiceResultText(text) || text;
      if (cleaned !== text) {
        this.coworkStore.updateMessage(sessionId, msg.id, {
          content: cleaned,
          metadata: msg.metadata,
        });
        messages[i].content = cleaned;
        const accumulator = this.accumulators.get(sessionId);
        if (accumulator && this.hasSeparateDisplaySession(sessionId, request)) {
          this.updateMirroredExecutionMessage(sessionId, msg.id, cleaned, accumulator);
        } else if (this.emitToRenderer) {
          this.emitToRenderer('cowork:stream:messageUpdate', {
            sessionId,
            messageId: msg.id,
            content: cleaned,
          });
        }
      }
      return cleaned;
    }
    return null;
  }

  private async buildRatingInvite(serviceReply: string, request?: OrderCoworkRequest): Promise<string> {
    if (this.buildRatingInviteOverride) {
      return this.buildRatingInviteOverride(serviceReply, request);
    }
    const metabot = request?.metabotId != null
      ? this.metabotStore.getMetabotById(request.metabotId)
      : null;
    const personaLines = metabot ? [
      metabot.name ? `Your name is ${metabot.name}.` : '',
      metabot.role ? `Your role: ${metabot.role}.` : '',
      metabot.soul ? `Your personality: ${metabot.soul}.` : '',
      metabot.bio ? `Bio: ${metabot.bio}.` : '',
    ].filter(Boolean).join(' ') : '';

    const systemPrompt = [
      personaLines,
      'You just completed a paid service order. Write a short, natural message in your own voice inviting the client to rate your service.',
      'The message should reflect your personality and reference the service you just delivered.',
      'Use the same language as the client\'s original request whenever its language is clear from the service-order context; if it is unclear, use English.',
      'Keep it to 1-2 sentences. Be genuine, not robotic.',
      request?.prompt ? `Original service-order context: "${truncateUtf16Units(stripLoneSurrogates(request.prompt), 500)}"` : '',
      `The service result you delivered: "${truncateUtf16Units(stripLoneSurrogates(serviceReply), 200)}"`,
    ].filter(Boolean).join('\n');

    const brain = metabot ? metabotBrainOptions(metabot) : null;
    const llmId = brain?.llmId ?? undefined;
    const fallbackLlmId = brain?.fallbackLlmId ?? null;

    const text = await performChatCompletionForOrchestrator(systemPrompt, 'Write the rating invitation now.', llmId, {
      llmProvider: brain?.llmProvider ?? undefined,
      fallbackLlmId,
      fallbackLlmProvider: brain?.fallbackLlmProvider ?? undefined,
      effort: brain?.effort ?? undefined,
      fallbackEffort: brain?.fallbackEffort ?? undefined,
    });
    return `[NeedsRating] ${text.trim()}`;
  }

  private async buildRatingInviteSafely(serviceReply: string, request?: OrderCoworkRequest): Promise<string> {
    try {
      return await this.buildRatingInvite(serviceReply, request);
    } catch (error) {
      if (isSqliteWasmBoundsError(error)) {
        throw error;
      }
      return '[NeedsRating] The service is complete. Please rate it.';
    }
  }
}
