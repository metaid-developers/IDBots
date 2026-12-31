/**
 * Mobile mock bridge (REQ-E-8).
 *
 * Backs `window.electron` with fixtures and timers so the mobile app and its
 * test suite run without a tenant or gateway. Enabled by VITE_MOBILE_MOCK=1
 * through installMockBridge.ts; tests construct the bridge directly with
 * shrunk delays.
 *
 * The invoke surface mirrors `IElectronAPI` in
 * src/renderer/types/electron.d.ts and the event payloads mirror what the
 * desktop main process sends (consumed by
 * src/renderer/services/cowork.ts and
 * src/renderer/services/coworkStreamReassembly.ts):
 *
 *   - cowork.onStreamMessage        <- 'cowork:stream:message'      { sessionId, message }
 *   - cowork.onStreamMessageUpdate  <- 'cowork:stream:messageUpdate' { sessionId, messageId, content|delta+baseLength, metadata? }
 *   - cowork.onStreamPermission     <- 'cowork:stream:permission'    { sessionId, request: CoworkPermissionRequest }
 *   - cowork.onStreamPermissionResolved <- 'cowork:stream:permissionResolved' { requestId }
 *   - cowork.onStreamComplete       <- 'cowork:stream:complete'      { sessionId, claudeSessionId }
 *   - cowork.onStreamError          <- 'cowork:stream:error'         { sessionId, error, metadata? }
 *   - scheduledTasks.onRunUpdate    <- 'scheduledTask:runUpdate'     { run }
 *   - scheduledTasks.onStatusUpdate <- 'scheduledTask:statusUpdate'  { taskId, state }
 *
 * Payload simplifications vs the desktop main process (documented per REQ-E-8):
 *   - 'cowork:stream:error' carries an optional `metadata.errorCode` for
 *     the LLM_QUOTA_EXHAUSTED scenario (WS-A REQ-A-25): the runner stamps
 *     it on the ERROR frame together with the persisted `Error: …` system
 *     row, so the mobile recharge card keys off it without parsing the text.
 *   - Stream deltas are emitted on a fixed timer instead of model-paced flush
 *     batches; the { delta, baseLength } wire shape is identical, so the real
 *     CoworkStreamReassembler consumes them unchanged.
 *   - The permission request fixture uses toolName 'write_file' with a fixed
 *     /data/workspace path instead of a live tool call.
 */

import type {
  BundleChannelAPI,
  BundleMeters,
  BundlePlan,
  ConnectionState,
  CoworkSessionSummary,
  MetabotCreateInput,
  MetabotUpdateInput,
  MetabotFallbackInput,
  MobileMockBridge,
  MobileMockCoworkStreamChannel,
  MobileMetabot,
  MockBridgeOptions,
  MockBundleOrder,
  MockElectronAPI,
  MockSkill,
  OfflineError,
  PendingPermissionRequest,
  Schedule,
  ScheduledTask,
  ScheduledTaskInput,
  ScheduledTaskMemoryAccess,
  ScheduledTaskRun,
} from './types';
import type { AgentNotification } from '@/types/notification';
import type { LongTermTaskDetail } from '@/types/longTermTask';
import type { MetawebSurfRunInfo } from '@/types/metawebSurf';
import { selectFileOnPhone, type PhoneFileSelectionOptions } from './installShim';
import { uploadFile, type UploadTransport } from './upload';
import { pickMobileRestoreSessionId } from '../../main/shared/mobileSessionRestore';
import { getMockArtifact, getMockMediaFixture, MOCK_ARTIFACT_PATHS } from './mockArtifacts';
import {
  appendLongTermFixtureEvent,
  applyLongTermStage,
  createActiveLongTermFixture,
  createLongTermFixture,
  longTermBoardCollection,
  syncLongTermFixture,
} from './backgroundFixtures';

const DEFAULT_STREAM_TOKEN_INTERVAL_MS = 40;
const DEFAULT_ORDER_COMPLETE_DELAY_MS = 10_000;
const DEFAULT_RECONNECT_BLACKOUT_MS = 3_000;
const DEFAULT_SCHEDULED_RUN_DELAY_MS = 15_000;
const DEFAULT_MANUAL_RUN_DELAY_MS = 4_000;

/** Fixture bytes credited by a successful traffic.redeemCode (5 GB). */
const REDEEM_CODE_GRANT_BYTES = 5 * 1024 * 1024 * 1024;

/**
 * Valid memory-access opt-ins for scheduled tasks (mirrors the main-process
 * SCHEDULED_TASK_MEMORY_ACCESS_LEVELS; 'none' = legacy full blackout).
 */
const SCHEDULED_TASK_MEMORY_ACCESS_OPTIONS: ScheduledTaskMemoryAccess[] = [
  'none',
  'read-only',
  'read-write',
];

/** Canned assistant replies (mock model output; not UI copy). */
const REPLY_NORMAL =
  '**Mock bridge online.**\n\nEvery reply in this demo is streamed token by token through the same `cowork:stream:*` events the desktop renderer consumes.\n\nTry typing a message containing `permission` or `quota` to exercise the other scenarios.';
const REPLY_PERMISSION_PART1 =
  'Sure — before I can demonstrate the tool call, this session needs your approval.\n\n';
const REPLY_PERMISSION_PART2 =
  '\n\nApproved — the write completed. This is the tail of the reply after the permission resolved.';
const REPLY_PERMISSION_DENIED =
  '\n\nDenied — the tool call was rejected, so I skipped it and continued without changes.';
const REPLY_QUOTA_PREFIX =
  'Let me check your remaining quota first';

const REPLY_ARTIFACT = `**Mock artifacts ready.**\n\n[chart.png](${MOCK_ARTIFACT_PATHS.image})\n[report.pdf](${MOCK_ARTIFACT_PATHS.pdf})\n[notes.md](${MOCK_ARTIFACT_PATHS.markdown})\n[refresh.md](${MOCK_ARTIFACT_PATHS.refresh})\n[result.txt](${MOCK_ARTIFACT_PATHS.text})`;

const REPLY_ORDERBOOK_CARD = 'Here is the synthetic METAID order book.\n\n```ft-orderbook-card\n' + JSON.stringify({
  assetKey: `mrc20:${'4f'.repeat(32)}i0`,
  symbol: 'METAID',
  chain: 'btc',
  standard: 'idcoin',
  rail: 'btc-psbt',
  caVerified: true,
  iconUrl: `metafile://${'a1'.repeat(32)}i0`,
  totalOrdersCount: 1,
  floorPriceLabel: '1,389 sat',
  pageSize: 6,
  totalCurrencyUnit: 'BTC',
  orders: [{
    rank: 1,
    orderId: 'ord_synthetic_1',
    rail: 'btc-psbt',
    amountDisplay: '100',
    unitPricePrimary: '1,389 sat',
    unitPriceSecondary: '0.00001389 BTC',
    totalPriceLabel: '0.001389 BTC',
  }],
}) + '\n```';

/** Canned replies, exported for the mock-bridge tests. */
export const MOCK_CANNED_REPLIES = {
  normal: REPLY_NORMAL,
  artifact: REPLY_ARTIFACT,
  permissionPart1: REPLY_PERMISSION_PART1,
  permissionPart2: REPLY_PERMISSION_PART2,
  permissionDenied: REPLY_PERMISSION_DENIED,
  quotaPrefix: REPLY_QUOTA_PREFIX,
} as const;


const MEDIA_BASE = '/data/workspace/media';
const fence = (payload: object) =>
  '\n\n```mobile-media-card\n' + JSON.stringify(payload) + '\n```\n';
const REPLY_MEDIA =
  'Here is the media roundup — one landscape shot, a four-image grid, a six-image grid, a short clip, and a tone.' +
  fence({
    v: 1,
    title: 'Landscape sample',
    items: [
      {
        kind: 'image',
        path: `${MEDIA_BASE}/land.jpg`,
        name: 'land.jpg',
        mime: 'image/jpeg',
        width: 1200,
        height: 674,
        caption: 'A wide test-pattern landscape.',
      },
    ],
  }) +
  '\nFour images in one grid:' +
  fence({
    v: 1,
    items: [1, 2, 3, 4].map((n) => ({
      kind: 'image',
      path: `${MEDIA_BASE}/g${n}.jpg`,
      name: `g${n}.jpg`,
      mime: 'image/jpeg',
      width: 600,
      height: 600,
    })),
  }) +
  '\nAnd six:' +
  fence({
    v: 1,
    items: [1, 2, 3, 4, 5, 6].map((n) => ({
      kind: 'image',
      path: `${MEDIA_BASE}/g${n}.jpg`,
      name: `g${n}.jpg`,
      mime: 'image/jpeg',
      width: 600,
      height: 600,
    })),
  }) +
  '\nPlus a short clip and a tone:' +
  fence({
    v: 1,
    items: [
      {
        kind: 'video',
        path: `${MEDIA_BASE}/clip.mp4`,
        name: 'clip.mp4',
        mime: 'video/mp4',
        width: 480,
        height: 270,
        caption: 'Three seconds of test pattern.',
      },
    ],
  }) +
  fence({
    v: 1,
    items: [
      {
        kind: 'audio',
        path: `${MEDIA_BASE}/tone.mp3`,
        name: 'tone.mp3',
        mime: 'audio/mpeg',
        caption: 'A 440 Hz tone.',
      },
    ],
  }) +
  '\nThat is the full media demo.';

const MOCK_WORKSPACE = '/data/workspace';

function createMockUploadTransport(): UploadTransport {
  let uploadSequence = 0;
  return {
    async upload(request) {
      const name = new URL(request.url, 'https://mock.invalid').searchParams.get('name') ?? 'file';
      if (name.startsWith('fixture-quota')) return { status: 507, body: 'fixture quota exhausted' };
      if (name.startsWith('fixture-network')) throw new Error('fixture network failure');
      if (/\.(exe|dll|bat|sh)$/i.test(name)) return { status: 415, body: 'fixture blocked type' };
      if (name.startsWith('fixture-slow')) await sleep(2_000);
      request.onProgress?.(request.body.size, request.body.size);
      const basename = name.split(/[\\/]/).pop()?.replace(/[\u0000-\u001F\u007F]/g, '').trim() || 'file';
      uploadSequence += 1;
      return {
        status: 200,
        body: JSON.stringify({
          path: `${MOCK_WORKSPACE}/uploads/mock-${uploadSequence}-${basename}`,
          size: request.body.size,
          mime: request.body.type || 'application/octet-stream',
        }),
      };
    },
  };
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function makeOfflineError(): OfflineError {
  const error = new Error('mock: connection lost (offline), retry when back online') as OfflineError;
  error.code = 'OFFLINE';
  error.retryable = true;
  return error;
}

interface MockCoworkMessage {
  id: string;
  type: 'user' | 'assistant' | 'tool_use' | 'tool_result' | 'system';
  content: string;
  timestamp: number;
  metadata?: Record<string, unknown>;
}

interface MockCoworkSession {
  id: string;
  title: string;
  claudeSessionId: string | null;
  status: 'idle' | 'running' | 'completed' | 'error';
  pinned: boolean;
  cwd: string;
  systemPrompt: string;
  executionMode: 'auto' | 'local' | 'sandbox';
  activeSkillIds: string[];
  messages: MockCoworkMessage[];
  createdAt: number;
  updatedAt: number;
  metabotId: number | null;
  model: string | null;
  modelProvider: string | null;
  sessionType: 'standard' | 'longterm';
  autoOrigin: 'schedule' | null;
}

/** Splits text into fixed-size chunks so deltas exercise baseLength accounting. */
function splitChunks(text: string, size: number): string[] {
  const chunks: string[] = [];
  for (let i = 0; i < text.length; i += size) {
    chunks.push(text.slice(i, i + size));
  }
  return chunks;
}

class ChannelEmitter {
  private listeners = new Map<string, Set<(...args: never[]) => void>>();

  on(channel: string, callback: (...args: never[]) => void): () => void {
    let set = this.listeners.get(channel);
    if (!set) {
      set = new Set();
      this.listeners.set(channel, set);
    }
    set.add(callback);
    return () => {
      set.delete(callback);
      if (set.size === 0) this.listeners.delete(channel);
    };
  }

  emit(channel: string, ...args: unknown[]): void {
    const set = this.listeners.get(channel);
    if (!set) return;
    for (const callback of [...set]) {
      try {
        (callback as (...args: unknown[]) => void)(...args);
      } catch {
        // Listener exceptions must not break the mock's emit loop.
      }
    }
  }

  clear(): void {
    this.listeners.clear();
  }
}

/** Returns a rejecting stand-in for every method not explicitly implemented. */
function stubNamespace(name: string, impl: Record<string, unknown>): Record<string, unknown> {
  return new Proxy(impl, {
    get(target, prop) {
      if (typeof prop !== 'string') return undefined;
      if (prop in target) return target[prop];
      return (..._args: unknown[]) => Promise.reject(new Error(`mock: ${name}:${prop} not implemented`));
    },
  });
}

function stubFunction(channel: string): (...args: unknown[]) => Promise<never> {
  return (..._args: unknown[]) => Promise.reject(new Error(`mock: ${channel} not implemented`));
}

export function createMobileMockBridge(options: MockBridgeOptions = {}): MobileMockBridge {
  const streamTokenIntervalMs = options.streamTokenIntervalMs ?? DEFAULT_STREAM_TOKEN_INTERVAL_MS;
  const orderCompleteDelayMs = options.orderCompleteDelayMs ?? DEFAULT_ORDER_COMPLETE_DELAY_MS;
  const reconnectBlackoutMs = options.reconnectBlackoutMs ?? DEFAULT_RECONNECT_BLACKOUT_MS;
  const scheduledRunDelayMs = options.scheduledRunDelayMs ?? DEFAULT_SCHEDULED_RUN_DELAY_MS;
  const manualRunDelayMs = options.manualRunDelayMs ?? DEFAULT_MANUAL_RUN_DELAY_MS;

  const emitter = new ChannelEmitter();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const later = (fn: () => void, ms: number) => {
    const timer = setTimeout(() => {
      timers.delete(timer);
      fn();
    }, ms);
    timers.add(timer);
  };

  let destroyed = false;
  let connectionState: ConnectionState = 'online';
  const openedUrls: string[] = [];
  const mockUploadTransport = createMockUploadTransport();

  /** Invokes made while "disconnected" reject with an offline error (REQ-E-2 semantics). */
  const guardOnline = <T>(fn: () => Promise<T>): Promise<T> =>
    connectionState === 'online' ? fn() : Promise.reject(makeOfflineError());

  const waitWhileOffline = async (): Promise<void> => {
    while (connectionState !== 'online' && !destroyed) {
      await sleep(5);
    }
  };

  // ---------------------------------------------------------------- sessions
  const sessions = new Map<string, MockCoworkSession>();
  // Archived rows (archiveSession): hidden from the active list, restorable
  // via unarchiveSession — mirrors the main-process reversibility contract
  // ("hard delete is intentionally not exposed").
  const archivedSessions = new Map<string, MockCoworkSession>();

  // Memory entries (CM5 memory management). Mirrors the P2 cowork:memory:*
  // channels: 'created' rows are active, 'stale' rows are archived (restorable
  // via unarchiveMemoryEntry), deletes are soft (status 'deleted'). The
  // self_identity fixtures are dream-written and protected from edit/delete,
  // matching the desktop MemorySettings protection rule.
  interface MockMemoryEntry {
    id: string;
    text: string;
    confidence: number;
    isExplicit: boolean;
    status: 'created' | 'stale' | 'deleted';
    usageClass?: 'profile_fact' | 'preference' | 'operational_preference' | 'self_identity' | 'work_review' | 'value_boundary';
    origin?: 'conversation' | 'dream';
    createdAt: number;
    updatedAt: number;
    lastUsedAt: number | null;
  }
  const memoryEntries = new Map<string, MockMemoryEntry>();
  let memorySeq = 0;
  function seedMemory(id: string, text: string, usageClass: MockMemoryEntry['usageClass'], origin: MockMemoryEntry['origin'], ageDays: number): void {
    const ts = Date.now() - ageDays * 86_400_000;
    memoryEntries.set(id, {
      id,
      text,
      confidence: 1,
      isExplicit: origin === 'conversation',
      status: 'created',
      usageClass,
      origin,
      createdAt: ts,
      updatedAt: ts,
      lastUsedAt: ts,
    });
  }
  seedMemory('mem-fix-1', 'Prefers Simplified Chinese and concise replies.', 'preference', 'conversation', 3);
  seedMemory('mem-fix-2', 'The IDBots mobile repo lives under IDBots/IDBots.', 'profile_fact', 'conversation', 6);
  seedMemory('mem-fix-3', 'Runs a weekly work review every Sunday evening.', 'work_review', 'dream', 9);
  seedMemory('mem-fix-4', 'Self intro: on-chain developer, usually known as Sunny.', 'self_identity', 'dream', 12);
  function memoryResponse(entry: MockMemoryEntry): { success: true; entry: MockMemoryEntry } {
    return { success: true, entry: { ...entry } };
  }
  const liveMessages = new Map<string, MockCoworkMessage>(); // key: sessionId + messageId
  let sessionSeq = 0;
  let messageSeq = 0;
  const now = () => Date.now();
  const nextSessionId = () => `mock-session-${++sessionSeq}`;
  const nextMessageId = () => `mock-msg-${++messageSeq}`;
  const streamKey = (sessionId: string, messageId: string) => `${sessionId}${messageId}`;

  function summaryOf(session: MockCoworkSession) {
    return {
      id: session.id,
      title: session.title,
      status: session.status,
      pinned: session.pinned,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      metabotId: session.metabotId,
      sessionType: session.sessionType,
      autoOrigin: session.autoOrigin,
    };
  }

  function mockBotBrain(metabotId: number | null | undefined): { model: string | null; modelProvider: string | null } {
    const bot = metabotFixtures.find((entry) => entry.id === metabotId);
    return { model: bot?.llm_id ?? null, modelProvider: bot?.llm_provider ?? null };
  }

  function createSession(input: {
    title: string;
    prompt: string;
    metabotId?: number | null;
    model?: string | null;
    modelProvider?: string | null;
    autoOrigin?: MockCoworkSession['autoOrigin'];
    sessionType?: MockCoworkSession['sessionType'];
  }): MockCoworkSession {
    const ts = now();
    const session: MockCoworkSession = {
      id: nextSessionId(),
      title: input.title,
      claudeSessionId: `claude-${input.title}`,
      status: 'idle',
      pinned: false,
      cwd: MOCK_WORKSPACE,
      systemPrompt: '',
      executionMode: 'auto',
      activeSkillIds: [],
      messages: [],
      createdAt: ts,
      updatedAt: ts,
      metabotId: input.metabotId ?? null,
      model: input.model ?? null,
      modelProvider: input.modelProvider ?? null,
      sessionType: input.sessionType ?? 'standard',
      autoOrigin: input.autoOrigin ?? null,
    };
    sessions.set(session.id, session);
    return session;
  }

  function pushUserMessage(session: MockCoworkSession, text: string): MockCoworkMessage {
    const message: MockCoworkMessage = {
      id: nextMessageId(),
      type: 'user',
      content: text,
      timestamp: now(),
    };
    session.messages.push(message);
    session.updatedAt = now();
    return message;
  }

  function completeArtifactSession(session: MockCoworkSession, prompt: string): void {
    pushUserMessage(session, prompt);
    session.messages.push({
      id: nextMessageId(),
      type: 'assistant',
      content: REPLY_ARTIFACT,
      timestamp: now(),
      metadata: { isFinal: true },
    });
    session.status = 'completed';
    session.updatedAt = now();
  }

  // ------------------------------------------------------------- permissions
  const pendingPermissions = new Map<string, PendingPermissionRequest>();
  const permissionWaiters = new Map<string, (decision: 'allow' | 'deny' | 'destroyed') => void>();
  let requestSeq = 0;

  // ----------------------------------------------------------- chat scenario
  const QUOTA_ERROR_CODE = 'LLM_QUOTA_EXHAUSTED';

  async function streamChunks(
    session: MockCoworkSession,
    message: MockCoworkMessage,
    text: string,
  ): Promise<void> {
    const chunks = splitChunks(text, 4);
    const key = streamKey(session.id, message.id);
    for (let i = 0; i < chunks.length; i += 1) {
      await waitWhileOffline();
      if (destroyed) return;
      await sleep(streamTokenIntervalMs);
      if (destroyed) return;
      // stopSession flips the session back to idle; honor it like a real
      // kernel abort and stop emitting for this turn.
      if (session.status !== 'running') return;
      const accumulated = (liveMessages.get(key)?.content ?? '');
      if (i === 0) {
        message.content = chunks[0];
        liveMessages.set(key, message);
        emitter.emit('cowork:stream:messageUpdate', {
          sessionId: session.id,
          messageId: message.id,
          content: chunks[0],
        });
      } else {
        message.content = accumulated + chunks[i];
        emitter.emit('cowork:stream:messageUpdate', {
          sessionId: session.id,
          messageId: message.id,
          delta: chunks[i],
          baseLength: accumulated.length,
        });
      }
    }
  }

  async function runAssistantTurn(session: MockCoworkSession, userText: string): Promise<void> {
    const assistantMessage: MockCoworkMessage = {
      id: nextMessageId(),
      type: 'assistant',
      content: '',
      timestamp: now(),
    };
    session.messages.push(assistantMessage);
    session.status = 'running';
    session.updatedAt = now();
    emitter.emit('cowork:stream:message', { sessionId: session.id, message: { ...assistantMessage } });

    const wantsQuota = /quota/i.test(userText);
    const wantsPermission = !wantsQuota && /permission/i.test(userText);
    const wantsArtifacts = !wantsQuota && !wantsPermission && /artifact|preview/i.test(userText);
    const wantsMedia = !wantsQuota && !wantsPermission && !wantsArtifacts && /media/i.test(userText);
    const wantsOrderbook = !wantsQuota && !wantsPermission && !wantsArtifacts && !wantsMedia && /orderbook card/i.test(userText);

    if (wantsQuota) {
      await streamChunks(session, assistantMessage, REPLY_QUOTA_PREFIX);
    } else if (wantsPermission) {
      await streamChunks(session, assistantMessage, REPLY_PERMISSION_PART1);
    } else if (wantsArtifacts) {
      await streamChunks(session, assistantMessage, REPLY_ARTIFACT);
    } else if (wantsMedia) {
      await streamChunks(session, assistantMessage, REPLY_MEDIA);
    } else if (wantsOrderbook) {
      await streamChunks(session, assistantMessage, REPLY_ORDERBOOK_CARD);
    } else {
      await streamChunks(session, assistantMessage, REPLY_NORMAL);
    }
    if (destroyed) return;

    if (wantsPermission) {
      const request = {
        sessionId: session.id,
        toolName: 'write_file',
        toolInput: { path: `${MOCK_WORKSPACE}/mock-demo.txt`, content: 'hello from the mock bridge' },
        requestId: `mock-req-${++requestSeq}`,
        toolUseId: null,
      };
      pendingPermissions.set(request.requestId, {
        sessionId: session.id,
        request,
        createdAt: now(),
      });
      emitter.emit('cowork:stream:permission', { sessionId: session.id, request });
      const decision = await new Promise<'allow' | 'deny' | 'destroyed'>((resolve) => {
        permissionWaiters.set(request.requestId, resolve);
      });
      permissionWaiters.delete(request.requestId);
      pendingPermissions.delete(request.requestId);
      emitter.emit('cowork:stream:permissionResolved', { requestId: request.requestId });
      if (destroyed) return;
      await streamChunks(
        session,
        assistantMessage,
        decision === 'deny' ? REPLY_PERMISSION_DENIED : REPLY_PERMISSION_PART2,
      );
    }

    if (destroyed) return;
    if (wantsQuota) {
      session.status = 'error';
      session.updatedAt = now();
      // Real contract (main.ts runner wiring, REQ-A-25): a quota death
      // settles like every terminal turn failure — a persisted `Error: …`
      // system row broadcast on cowork:stream:message, then the
      // cowork:stream:error frame carrying metadata.errorCode. The
      // completion frame never carries quota metadata; the assistant
      // bubble keeps only the partial text streamed before the death.
      const errorText = 'DSH turn failed: LLM quota exhausted (free_quota_exhausted)';
      const systemError: MockCoworkMessage = {
        id: nextMessageId(),
        type: 'system',
        content: `Error: ${errorText}`,
        timestamp: now(),
      };
      session.messages.push(systemError);
      emitter.emit('cowork:stream:message', { sessionId: session.id, message: { ...systemError } });
      emitter.emit('cowork:stream:error', {
        sessionId: session.id,
        error: errorText,
        metadata: { errorCode: QUOTA_ERROR_CODE },
      });
      return;
    }
    if (session.status !== 'running') {
      // The turn was aborted via stopSession after the last chunk was cut.
      emitter.emit('cowork:stream:complete', { sessionId: session.id, claudeSessionId: session.claudeSessionId });
      return;
    }
    session.status = 'completed';
    session.updatedAt = now();
    emitter.emit('cowork:stream:complete', { sessionId: session.id, claudeSessionId: session.claudeSessionId });
  }

  const coworkConfig = {
    workingDirectory: MOCK_WORKSPACE,
    systemPrompt: '',
    executionMode: 'auto' as const,
    memoryEnabled: true,
    memoryImplicitUpdateEnabled: true,
    memoryLlmJudgeEnabled: false,
    memoryGuardLevel: 'standard' as const,
    memoryUserMemoriesMaxItems: 50,
    memoryPromptMaxChars: 4000,
    lastWorkspaceSelection: null,
  };

  const coworkImpl: Record<string, unknown> = {
    createGreetingSession: (input: {
      title?: string;
      fallbackGreeting: string;
      metabotId?: number | null;
    }) =>
      guardOnline(async () => {
        const session = createSession({
          title: input.title || 'Welcome',
          prompt: '',
          metabotId: input.metabotId,
          ...mockBotBrain(input.metabotId),
        });
        session.status = 'completed';
        session.messages.push({
          id: nextMessageId(),
          type: 'assistant',
          content: input.fallbackGreeting,
          timestamp: now(),
          metadata: { isFinal: true },
        });
        return { success: true, session: { ...session, messages: [...session.messages] } };
      }),
    startSession: (input: { prompt?: string; title?: string; metabotId?: number | null; model?: string | null; modelProvider?: string | null }) =>
      guardOnline(async () => {
        const brain = mockBotBrain(input?.metabotId);
        const session = createSession({
          title: input?.title || 'Mock chat',
          prompt: input?.prompt || '',
          metabotId: input?.metabotId ?? null,
          model: input?.model === undefined ? brain.model : input.model,
          modelProvider: input?.modelProvider === undefined ? brain.modelProvider : input.modelProvider,
        });
        const text = input?.prompt || '';
        if (text) pushUserMessage(session, text);
        void runAssistantTurn(session, text);
        return { success: true, session: { ...session, messages: [...session.messages] } };
      }),
    continueSession: (input: { sessionId: string; prompt: string }) =>
      guardOnline(async () => {
        const session = sessions.get(input.sessionId);
        if (!session) return { success: false, error: 'session_not_found' };
        pushUserMessage(session, input.prompt || '');
        void runAssistantTurn(session, input.prompt || '');
        return { success: true, session: { ...session, messages: [...session.messages] } };
      }),
    submitInput: (input: { sessionId: string; text: string }) =>
      guardOnline(async () => {
        const session = sessions.get(input.sessionId);
        if (!session) {
          return { success: false, code: 'session_not_found', error: 'session not found' };
        }
        const message = pushUserMessage(session, input.text || '');
        void runAssistantTurn(session, input.text || '');
        return { success: true, mode: 'steer', message };
      }),
    getSession: (sessionId: string, options?: { messageLimit?: number }) =>
      guardOnline(async () => {
        const session = sessions.get(sessionId);
        if (!session) return { success: false, error: 'session not found' };
        const limit = options?.messageLimit ?? 200;
        return {
          success: true,
          session: { ...session, messages: session.messages.slice(-limit) },
        };
      }),
    getSessionMessagesPage: (input: { sessionId: string; limit?: number }) =>
      guardOnline(async () => {
        const session = sessions.get(input.sessionId);
        if (!session) return { success: false, error: 'session not found' };
        const limit = input.limit ?? 50;
        return {
          success: true,
          page: {
            messages: session.messages.slice(-limit),
            hasMoreBefore: session.messages.length > limit,
            beforeSequence: null,
          },
        };
      }),
    listSessions: (_options?: { metabotId?: number | null }) =>
      guardOnline(async () => ({
        success: true,
        sessions: [...sessions.values()].map(summaryOf),
      })),
    // Session management (drawer rename/delete, 2026-11-02). These mirror
    // the real allowlisted channels (cowork:session:rename / :archive /
    // :unarchive / :listArchived) so the mobile drawer exercises the same
    // semantics against the mock: rename trims and must be non-empty; the
    // drawer's "delete" is ARCHIVE — the row leaves the active list but the
    // record survives and unarchiveSession restores it.
    renameSession: (options: { sessionId: string; title: string }) =>
      guardOnline(async () => {
        const session = sessions.get(options.sessionId);
        if (!session) return { success: false, error: 'session not found' };
        const normalized = options.title.trim();
        if (!normalized) return { success: false, error: 'title must be non-empty' };
        session.title = normalized;
        session.updatedAt = now();
        emitter.emit('cowork:stream:sessionTitle', { sessionId: session.id, title: normalized });
        return { success: true };
      }),
    archiveSession: (sessionId: string) =>
      guardOnline(async () => {
        const session = sessions.get(sessionId);
        if (!session) return { success: false, error: 'session not found' };
        sessions.delete(sessionId);
        archivedSessions.set(sessionId, session);
        return { success: true };
      }),
    unarchiveSession: (sessionId: string) =>
      guardOnline(async () => {
        const session = archivedSessions.get(sessionId);
        if (!session) return { success: false, error: 'session not found' };
        archivedSessions.delete(sessionId);
        sessions.set(sessionId, session);
        return { success: true };
      }),
    listArchivedSessions: (_options?: unknown) =>
      guardOnline(async () => ({
        success: true,
        sessions: [...archivedSessions.values()].map(summaryOf),
      })),
    // Memory entry management (CM5). Mirrors the desktop semantics: query
    // filters by substring on text; default view is active rows only
    // (status 'created'); archived rows come via status 'stale'; deletes are
    // soft. self_identity entries reject edit/delete like the desktop UI.
    listMemoryEntries: (input: { query?: string; status?: 'created' | 'stale' | 'deleted' | 'all'; includeArchived?: boolean; limit?: number } = {}) =>
      guardOnline(async () => {
        const status = input.status ?? 'created';
        let rows = [...memoryEntries.values()].filter((entry) => entry.status !== 'deleted');
        if (status !== 'all') rows = rows.filter((entry) => entry.status === status);
        if (input.includeArchived !== true) rows = rows.filter((entry) => entry.status !== 'stale' || status === 'stale');
        const query = input.query?.trim().toLowerCase();
        if (query) rows = rows.filter((entry) => entry.text.toLowerCase().includes(query));
        rows.sort((a, b) => b.updatedAt - a.updatedAt);
        return { success: true, entries: rows.slice(0, input.limit ?? 100).map((entry) => ({ ...entry })) };
      }),
    createMemoryEntry: (input: { text?: string; usageClass?: MockMemoryEntry['usageClass'] }) =>
      guardOnline(async () => {
        const text = input.text?.trim();
        if (!text) return { success: false, error: 'text must be non-empty' };
        memorySeq += 1;
        const ts = now();
        const entry: MockMemoryEntry = {
          id: `mem-${ts}-${memorySeq}`,
          text,
          confidence: 1,
          isExplicit: true,
          status: 'created',
          usageClass: input.usageClass ?? 'profile_fact',
          origin: 'conversation',
          createdAt: ts,
          updatedAt: ts,
          lastUsedAt: null,
        };
        memoryEntries.set(entry.id, entry);
        return memoryResponse(entry);
      }),
    updateMemoryEntry: (input: { id?: string; text?: string; status?: 'created' | 'stale' | 'deleted' }) =>
      guardOnline(async () => {
        const entry = input.id ? memoryEntries.get(input.id) : undefined;
        if (!entry) return { success: false, error: 'entry not found' };
        if (entry.usageClass === 'self_identity' && (input.text !== undefined || input.status !== undefined)) {
          return { success: false, error: 'self_identity entries are protected' };
        }
        if (input.text !== undefined) {
          const text = input.text.trim();
          if (!text) return { success: false, error: 'text must be non-empty' };
          entry.text = text;
        }
        if (input.status !== undefined) entry.status = input.status;
        entry.updatedAt = now();
        memoryEntries.set(entry.id, entry);
        return memoryResponse(entry);
      }),
    deleteMemoryEntry: (input: { id?: string }) =>
      guardOnline(async () => {
        const entry = input.id ? memoryEntries.get(input.id) : undefined;
        if (!entry) return { success: false, error: 'entry not found' };
        if (entry.usageClass === 'self_identity') {
          return { success: false, error: 'self_identity entries are protected' };
        }
        entry.status = 'deleted';
        entry.updatedAt = now();
        memoryEntries.set(entry.id, entry);
        return { success: true };
      }),
    unarchiveMemoryEntry: (input: { id?: string }) =>
      guardOnline(async () => {
        const entry = input.id ? memoryEntries.get(input.id) : undefined;
        if (!entry) return { success: false, error: 'entry is not found' };
        if (entry.status !== 'stale') return { success: false, error: 'entry is not archived' };
        entry.status = 'created';
        entry.updatedAt = now();
        memoryEntries.set(entry.id, entry);
        return memoryResponse(entry);
      }),
    stopSession: (sessionId: string) =>
      guardOnline(async () => {
        const session = sessions.get(sessionId);
        if (session) session.status = 'idle';
        // Release a turn blocked on a pending permission for this session.
        for (const [requestId, waiter] of [...permissionWaiters]) {
          const pending = pendingPermissions.get(requestId);
          if (pending?.sessionId === sessionId) waiter('destroyed');
        }
        return { success: true };
      }),
    respondToPermission: (input: { requestId: string; result: { behavior?: string } }) =>
      guardOnline(async () => {
        const waiter = permissionWaiters.get(input.requestId);
        if (!waiter || !pendingPermissions.has(input.requestId)) {
          return { success: false, error: 'unknown or already resolved requestId' };
        }
        waiter(input.result?.behavior === 'deny' ? 'deny' : 'allow');
        return { success: true };
      }),
    getStreamLiveContent: (input: { sessionId: string; messageId: string }) =>
      guardOnline(async () => {
        const message = liveMessages.get(streamKey(input.sessionId, input.messageId));
        return { success: true, content: message?.content ?? '' };
      }),
    onStreamMessage: (callback: (data: unknown) => void) => emitter.on('cowork:stream:message', callback as never),
    onStreamMessageUpdate: (callback: (data: unknown) => void) => emitter.on('cowork:stream:messageUpdate', callback as never),
    onStreamPermission: (callback: (data: unknown) => void) => emitter.on('cowork:stream:permission', callback as never),
    onStreamPermissionResolved: (callback: (data: unknown) => void) => emitter.on('cowork:stream:permissionResolved', callback as never),
    onStreamComplete: (callback: (data: unknown) => void) => emitter.on('cowork:stream:complete', callback as never),
    onStreamError: (callback: (data: unknown) => void) => emitter.on('cowork:stream:error', callback as never),
    onStreamSessionTitle: (callback: (data: unknown) => void) => emitter.on('cowork:stream:sessionTitle', callback as never),
    onSessionProfileRefreshed: (callback: (data: unknown) => void) => emitter.on('cowork:session:profileRefreshed', callback as never),
    onDelegationStateChange: (callback: (data: unknown) => void) => emitter.on('cowork:delegation:stateChange', callback as never),
    getConfig: () =>
      guardOnline(async () => ({
        success: true,
        config: { ...coworkConfig },
      })),
    setConfig: (input: Partial<typeof coworkConfig>) =>
      guardOnline(async () => {
        Object.assign(coworkConfig, input);
        return { success: true };
      }),
  };

  // -------------------------------------------------------- scheduled tasks
  const bootAt = now();
  const longTermSession = createSession({
    title: 'Long-term document result',
    prompt: 'Produce a document',
    metabotId: 1,
    sessionType: 'longterm',
  });
  completeArtifactSession(longTermSession, 'Produce a document');
  const activeLongTermSession = createSession({
    title: 'Mobile task center design',
    prompt: 'Confirm the Native Library and current-step card',
    metabotId: 1,
    sessionType: 'longterm',
  });
  completeArtifactSession(activeLongTermSession, 'Confirm the Native Library and current-step card');
  const longTermDetails = [
    createLongTermFixture(longTermSession.id),
    createActiveLongTermFixture(activeLongTermSession.id),
  ];
  const findLongTermDetail = (taskId: string) => longTermDetails.find((detail) => detail.id === taskId);
  // Every fixture write prepends a new task event, even within the same millisecond.
  const decisionVersion = (detail: LongTermTaskDetail) => `mock:${detail.id}:${detail.events[0]?.id ?? 0}`;
  const canDecide = (detail: LongTermTaskDetail, expectedVersion: string, stepId?: string) =>
    expectedVersion === decisionVersion(detail) && detail.stage !== 'done' && detail.stage !== 'cancelled'
    && !detail.studioDecisions?.some(item => !stepId || item.stepId === stepId);
  const staleDecision = () => ({ ok: false, code: 'VALIDATION', error: 'STALE_DECISION: reload the task' });
  const notifications: AgentNotification[] = [
    {
      eventId: 'mock-work-complete',
      type: 'work.completed',
      category: 'work',
      createdAt: bootAt - 60_000,
      metabotId: 1,
      sessionId: longTermSession.id,
      taskId: null,
      runId: null,
      title: 'Task completed',
      body: 'Open “Long-term document result” to review the result.',
      priority: 'normal',
      target: { kind: 'session', sessionId: longTermSession.id },
      readAt: null,
    },
    {
      eventId: 'mock-permission-resolved',
      type: 'permission.required',
      category: 'action',
      createdAt: bootAt - 120_000,
      metabotId: 1,
      sessionId: activeLongTermSession.id,
      taskId: null,
      runId: null,
      title: 'Approval needed',
      body: 'Your Bot needs your input before it can continue.',
      priority: 'high',
      target: { kind: 'session', sessionId: activeLongTermSession.id },
      readAt: bootAt - 30_000,
    },
  ];
  let longTermSeq = 0;
  const emitLongTermUpdate = (reason: string, taskId: string) => {
    longTermSeq += 1;
    emitter.emit('longtermTask:update', {
      seq: longTermSeq,
      taskIds: [taskId],
      reason,
    });
  };

  const scheduledTasks: ScheduledTask[] = [
    {
      id: 'mock-task-1',
      name: 'Daily digest',
      description: 'Summarizes activity once a day',
      enabled: true,
      schedule: { type: 'interval', intervalMs: 86_400_000, unit: 'days', value: 1 },
      prompt: 'Write a short digest of the last 24 hours',
      workingDirectory: MOCK_WORKSPACE,
      systemPrompt: '',
      executionMode: 'auto',
      metabotId: 1,
      coworkSessionId: null,
      targetSessionId: null,
      sessionMode: 'series',
      seriesSessionId: null,
      memoryAccess: 'none',
      expiresAt: null,
      notifyPlatforms: [],
      origin: 'human',
      originSessionId: null,
      originContext: 'ui',
      exitCondition: null,
      maxFires: null,
      fireCount: 0,
      state: {
        nextRunAtMs: bootAt + 86_400_000,
        lastRunAtMs: null,
        lastStatus: null,
        lastError: null,
        lastDurationMs: null,
        runningAtMs: null,
        consecutiveErrors: 0,
      },
      createdAt: new Date(bootAt).toISOString(),
      updatedAt: new Date(bootAt).toISOString(),
    },
    {
      id: 'mock-task-2',
      name: 'Weekly wallet report',
      description: 'Drafts a balance report every Monday',
      enabled: false,
      schedule: { type: 'cron', expression: '0 9 * * 1' },
      prompt: 'Draft the weekly wallet report',
      workingDirectory: MOCK_WORKSPACE,
      systemPrompt: '',
      executionMode: 'auto',
      metabotId: 2,
      coworkSessionId: null,
      targetSessionId: null,
      sessionMode: 'series',
      seriesSessionId: null,
      memoryAccess: 'none',
      expiresAt: null,
      notifyPlatforms: [],
      origin: 'human',
      originSessionId: null,
      originContext: 'ui',
      exitCondition: null,
      maxFires: null,
      fireCount: 0,
      state: {
        nextRunAtMs: null,
        lastRunAtMs: bootAt - 604_800_000,
        lastStatus: 'success',
        lastError: null,
        lastDurationMs: 12_000,
        runningAtMs: null,
        consecutiveErrors: 0,
      },
      createdAt: new Date(bootAt).toISOString(),
      updatedAt: new Date(bootAt).toISOString(),
    },
  ];
  const scheduledRuns = new Map<string, ScheduledTaskRun[]>();
  let runSeq = 0;
  let taskSeq = 2;

  function taskById(id: string): ScheduledTask | undefined {
    return scheduledTasks.find((task) => task.id === id);
  }

  /** Next fire time for a schedule from `now`, used by create/toggle. */
  function nextRunAtMsFor(schedule: Schedule, fromMs: number): number | null {
    if (schedule.type === 'interval') {
      return fromMs + schedule.intervalMs;
    }
    if (schedule.type === 'cron') {
      // Mobile mock only produces daily-time cron strings ("m h * * *");
      // other expressions fall back to the next midnight tick.
      const parts = schedule.expression.split(/\s+/);
      const minute = Number(parts[0]);
      const hour = Number(parts[1]);
      const next = new Date(fromMs);
      next.setHours(Number.isFinite(hour) ? hour : 0, Number.isFinite(minute) ? minute : 0, 0, 0);
      if (next.getTime() <= fromMs) next.setDate(next.getDate() + 1);
      return next.getTime();
    }
    const at = Date.parse(schedule.datetime);
    return Number.isFinite(at) && at > fromMs ? at : null;
  }

  function validateTaskInput(input: ScheduledTaskInput): string | null {
    if (!input || typeof input !== 'object') return 'input must be an object';
    if (typeof input.name !== 'string' || !input.name.trim()) return 'name is required';
    if (typeof input.prompt !== 'string' || !input.prompt.trim()) return 'prompt is required';
    const schedule: Schedule = input.schedule;
    if (!schedule || typeof schedule !== 'object') return 'schedule is required';
    if (schedule.type === 'interval') {
      if (!(schedule.intervalMs > 0)) return 'interval schedule needs intervalMs > 0';
    } else if (schedule.type === 'cron') {
      if (typeof schedule.expression !== 'string' || !schedule.expression.trim()) {
        return 'cron schedule needs an expression';
      }
    } else if (schedule.type === 'at') {
      if (!Number.isFinite(Date.parse(schedule.datetime))) return 'at schedule needs a valid datetime';
    } else {
      return 'unknown schedule type';
    }
    if (
      input.memoryAccess !== undefined &&
      !SCHEDULED_TASK_MEMORY_ACCESS_OPTIONS.includes(input.memoryAccess)
    ) {
      return 'unknown memory access';
    }
    if (input.sessionMode !== undefined && input.sessionMode !== 'series' && input.sessionMode !== 'fresh') {
      return 'unknown session mode';
    }
    return null;
  }

  /**
   * Runs a task once: emits the running status, then the completed run (and a
   * matching runUpdate/statusUpdate pair) after the delay. The completed run
   * lands in `listRuns` history and creates an auto-origin cowork session,
   * like a real scheduled run. The scheduled demo tick (mock-task-1) finishes
   * quickly; manual runs run for `manualRunDelayMs` so the UI can show the
   * running state.
   */
  const activeRuns = new Map<string, { taskId: string; cancel: () => void }>();

  function startTaskRun(task: ScheduledTask, trigger: 'scheduled' | 'manual', finishDelayMs: number): ScheduledTaskRun {
    const runSession = createSession({
      title: `Scheduled run: ${task.name}`,
      prompt: task.prompt,
      metabotId: task.metabotId,
      autoOrigin: 'schedule',
    });
    const startedMs = now();
    runSession.status = 'running';
    task.state = {
      ...task.state,
      lastStatus: 'running',
      runningAtMs: startedMs,
    };
    task.updatedAt = new Date(startedMs).toISOString();
    emitter.emit('scheduledTask:statusUpdate', { taskId: task.id, state: { ...task.state } });
    const run: ScheduledTaskRun = {
      id: `mock-run-${++runSeq}`,
      taskId: task.id,
      sessionId: runSession.id,
      status: 'running',
      startedAt: new Date(startedMs).toISOString(),
      finishedAt: null,
      durationMs: null,
      error: null,
      trigger,
      skipReason: null,
    };
    const runs = scheduledRuns.get(task.id) ?? [];
    runs.unshift(run);
    scheduledRuns.set(task.id, runs);
    if (trigger === 'manual') emitter.emit('scheduledTask:runUpdate', { run: { ...run } });
    let cancelled = false;
    activeRuns.set(run.id, { taskId: task.id, cancel: () => { cancelled = true; } });
    const finishRun = () => {
      if (destroyed || cancelled || !taskById(task.id)) return;
      activeRuns.delete(run.id);
      const finishedMs = now();
      run.status = 'success';
      run.finishedAt = new Date(finishedMs).toISOString();
      run.durationMs = finishedMs - startedMs;
      task.fireCount += 1;
      task.state = {
        nextRunAtMs: task.enabled ? nextRunAtMsFor(task.schedule, finishedMs) : null,
        lastRunAtMs: finishedMs,
        lastStatus: 'success',
        lastError: null,
        lastDurationMs: run.durationMs,
        runningAtMs: null,
        consecutiveErrors: 0,
      };
      task.updatedAt = new Date(finishedMs).toISOString();
      completeArtifactSession(runSession, task.prompt);
      const eventId = `scheduled:${run.id}`;
      if (!notifications.some((item) => item.eventId === eventId)) {
        notifications.unshift({
          eventId,
          type: 'scheduled.completed',
          category: 'work',
          createdAt: finishedMs,
          metabotId: task.metabotId,
          sessionId: run.sessionId,
          taskId: task.id,
          runId: run.id,
          title: 'Scheduled task completed',
          body: `Open the run for “${task.name}”.`,
          priority: 'normal',
          target: { kind: 'scheduled_run', taskId: task.id, runId: run.id, sessionId: run.sessionId },
          readAt: null,
        });
        emitter.emit('notification:changed', { eventId });
      }
      emitter.emit('scheduledTask:runUpdate', { run: { ...run } });
      emitter.emit('scheduledTask:statusUpdate', { taskId: task.id, state: { ...task.state } });
    };
    later(finishRun, finishDelayMs);
    return run;
  }

  function stopActiveTaskRuns(taskId: string): boolean {
    const active = [...activeRuns.entries()].filter(([, entry]) => entry.taskId === taskId);
    if (active.length === 0) return false;
    const task = taskById(taskId);
    const finishedMs = now();
    for (const [runId, entry] of active) {
      entry.cancel();
      activeRuns.delete(runId);
      const run = (scheduledRuns.get(taskId) ?? []).find((candidate) => candidate.id === runId);
      if (!run || run.status !== 'running') continue;
      run.status = 'error';
      run.error = 'Stopped by user';
      run.finishedAt = new Date(finishedMs).toISOString();
      run.durationMs = finishedMs - Date.parse(run.startedAt);
      const runSession = run.sessionId ? sessions.get(run.sessionId) : undefined;
      if (runSession) runSession.status = 'idle';
      emitter.emit('scheduledTask:runUpdate', { run: { ...run } });
    }
    if (task) {
      task.state = {
        ...task.state,
        lastRunAtMs: finishedMs,
        lastStatus: 'error',
        lastError: 'Stopped by user',
        runningAtMs: null,
      };
      task.updatedAt = new Date(finishedMs).toISOString();
      emitter.emit('scheduledTask:statusUpdate', { taskId, state: { ...task.state } });
    }
    return true;
  }

  later(() => {
    const task = taskById('mock-task-1');
    if (task?.enabled && !destroyed) startTaskRun(task, 'scheduled', Math.min(200, scheduledRunDelayMs));
  }, scheduledRunDelayMs);

  const scheduledTasksImpl: Record<string, unknown> = {
    list: () => guardOnline(async () => ({ success: true, tasks: scheduledTasks.map((t) => ({ ...t })) })),
    get: (id: string) =>
      guardOnline(async () => {
        const task = taskById(id);
        return task ? { success: true, task: { ...task } } : { success: false, error: 'task not found' };
      }),
    create: (input: ScheduledTaskInput) =>
      guardOnline(async () => {
        const invalid = validateTaskInput(input);
        if (invalid) return { success: false, error: `invalid task: ${invalid}` };
        const ts = now();
        const task: ScheduledTask = {
          id: `mock-task-${++taskSeq}`,
          name: input.name.trim(),
          description: typeof input.description === 'string' ? input.description : '',
          enabled: input.enabled !== false,
          schedule: input.schedule,
          prompt: input.prompt,
          workingDirectory: input.workingDirectory || MOCK_WORKSPACE,
          systemPrompt: input.systemPrompt || '',
          executionMode: input.executionMode === 'local' || input.executionMode === 'sandbox' ? input.executionMode : 'auto',
          metabotId: typeof input.metabotId === 'number' ? input.metabotId : null,
          coworkSessionId: null,
          targetSessionId: typeof input.targetSessionId === 'string' ? input.targetSessionId : null,
          sessionMode: input.sessionMode === 'fresh' ? 'fresh' : 'series',
          seriesSessionId: null,
          memoryAccess: SCHEDULED_TASK_MEMORY_ACCESS_OPTIONS.includes(input.memoryAccess as ScheduledTaskMemoryAccess)
            ? (input.memoryAccess as ScheduledTaskMemoryAccess)
            : 'none',
          expiresAt: typeof input.expiresAt === 'string' ? input.expiresAt : null,
          notifyPlatforms: Array.isArray(input.notifyPlatforms) ? [...input.notifyPlatforms] : [],
          origin: 'human',
          originSessionId: null,
          originContext: 'ui',
          exitCondition: typeof input.exitCondition === 'string' ? input.exitCondition : null,
          maxFires: typeof input.maxFires === 'number' ? input.maxFires : null,
          fireCount: 0,
          state: {
            nextRunAtMs: input.enabled === false ? null : nextRunAtMsFor(input.schedule, ts),
            lastRunAtMs: null,
            lastStatus: null,
            lastError: null,
            lastDurationMs: null,
            runningAtMs: null,
            consecutiveErrors: 0,
          },
          createdAt: new Date(ts).toISOString(),
          updatedAt: new Date(ts).toISOString(),
        };
        scheduledTasks.push(task);
        emitter.emit('scheduledTask:statusUpdate', { taskId: task.id, state: { ...task.state } });
        return { success: true, task: { ...task } };
      }),
    update: (id: string, input: Partial<ScheduledTaskInput>) =>
      guardOnline(async () => {
        const task = taskById(id);
        if (!task) return { success: false, error: `Task not found: ${id}` };
        if (!input || typeof input !== 'object') return { success: false, error: 'input must be an object' };
        const editableFields = [
          'name', 'description', 'schedule', 'prompt', 'workingDirectory', 'systemPrompt',
          'executionMode', 'metabotId', 'targetSessionId', 'sessionMode', 'memoryAccess', 'expiresAt',
          'notifyPlatforms', 'enabled', 'exitCondition', 'maxFires',
        ] as const;
        const changes: Partial<ScheduledTaskInput> = {};
        for (const key of editableFields) {
          if (Object.prototype.hasOwnProperty.call(input, key) && input[key] !== undefined) {
            Object.assign(changes, { [key]: input[key] });
          }
        }
        const candidate = { ...task, ...changes } as ScheduledTaskInput;
        const invalid = validateTaskInput(candidate);
        if (invalid) return { success: false, error: `invalid task: ${invalid}` };
        const previousMetabotId = task.metabotId;
        Object.assign(task, changes, {
          name: candidate.name.trim(),
          workingDirectory: candidate.workingDirectory.trim() || task.workingDirectory,
          updatedAt: new Date(now()).toISOString(),
        });
        if (input.metabotId !== undefined && input.metabotId !== previousMetabotId) {
          task.coworkSessionId = null;
          task.targetSessionId = null;
          task.seriesSessionId = null;
        }
        task.state = {
          ...task.state,
          nextRunAtMs: task.enabled ? nextRunAtMsFor(task.schedule, now()) : null,
        };
        emitter.emit('scheduledTask:statusUpdate', { taskId: task.id, state: { ...task.state } });
        return { success: true, task: { ...task } };
      }),
    toggle: (id: string, enabled: boolean) =>
      guardOnline(async () => {
        const task = taskById(id);
        if (!task) return { success: false, error: 'task not found' };
        const ts = now();
        task.enabled = Boolean(enabled);
        task.state = {
          ...task.state,
          nextRunAtMs: task.enabled ? (task.state.nextRunAtMs ?? nextRunAtMsFor(task.schedule, ts)) : null,
        };
        task.updatedAt = new Date(ts).toISOString();
        emitter.emit('scheduledTask:statusUpdate', { taskId: task.id, state: { ...task.state } });
        return { success: true, task: { ...task } };
      }),
    runManually: (id: string) =>
      guardOnline(async () => {
        const task = taskById(id);
        if (!task) return { success: false, error: 'task not found' };
        const run = startTaskRun(task, 'manual', manualRunDelayMs);
        return { success: true, run: { ...run } };
      }),
    listRuns: (taskId: string, limit = 50, offset = 0) =>
      guardOnline(async () => {
        const runs = scheduledRuns.get(taskId) ?? [];
        return { success: true, runs: runs.slice(offset, offset + limit) };
      }),
    countRuns: (taskId: string) =>
      guardOnline(async () => ({ success: true, count: (scheduledRuns.get(taskId) ?? []).length })),
    listAllRuns: (limit = 50, offset = 0) =>
      guardOnline(async () => {
        const all = [...scheduledRuns.values()].flat();
        return { success: true, runs: all.slice(offset, offset + limit) };
      }),
    stop: (id: string) => guardOnline(async () => ({ success: true, result: stopActiveTaskRuns(id) })),
    delete: (id: string) =>
      guardOnline(async () => {
        stopActiveTaskRuns(id);
        const index = scheduledTasks.findIndex((task) => task.id === id);
        if (index < 0) return { success: true, result: false };
        scheduledTasks.splice(index, 1);
        scheduledRuns.delete(id);
        return { success: true, result: true };
      }),
    onRunUpdate: (callback: (data: unknown) => void) => emitter.on('scheduledTask:runUpdate', callback as never),
    onStatusUpdate: (callback: (data: unknown) => void) => emitter.on('scheduledTask:statusUpdate', callback as never),
  };

  const findLongTermSubtask = (subtaskId: string) => {
    for (const detail of longTermDetails) {
      const subtask = detail.subtasks.find((candidate) => candidate.id === subtaskId);
      if (subtask) return { detail, subtask };
    }
    return null;
  };
  const longtermTaskImpl: Record<string, unknown> = {
    board: () => guardOnline(async () => ({
      success: true,
      board: longTermBoardCollection(structuredClone(longTermDetails)),
    })),
    get: (input: { taskId: string }) =>
      guardOnline(async () => {
        const detail = findLongTermDetail(input?.taskId);
        return detail
          ? { success: true, detail: { ...structuredClone(detail), decisionVersion: decisionVersion(detail) } }
          : { success: false, error: 'Task not found' };
      }),
    update: (input: { taskId: string; title?: string; goal?: string; acceptanceDelegate?: boolean; planArtifactUri?: string | null }) =>
      guardOnline(async () => {
        const detail = findLongTermDetail(input?.taskId);
        if (!detail) return { ok: false, code: 'NOT_FOUND', error: 'Task not found' };
        if (input.title !== undefined) detail.title = input.title;
        if (input.goal !== undefined) detail.goal = input.goal;
        if (input.acceptanceDelegate !== undefined) detail.acceptanceDelegate = input.acceptanceDelegate;
        if (input.planArtifactUri !== undefined) detail.planArtifactUri = input.planArtifactUri;
        const timestamp = new Date(now()).toISOString();
        appendLongTermFixtureEvent(detail, 'note', 'owner', 'Task settings updated', null, timestamp);
        syncLongTermFixture(detail, timestamp);
        emitLongTermUpdate('updated', detail.id);
        return { ok: true, value: structuredClone(detail) };
      }),
    setStage: (input: { taskId: string; action: 'pause' | 'resume' | 'cancel' }) =>
      guardOnline(async () => {
        const detail = findLongTermDetail(input?.taskId);
        if (!detail) return { ok: false, code: 'NOT_FOUND', error: 'Task not found' };
        const validTransition = input.action === 'pause'
          ? detail.stage === 'active'
          : input.action === 'resume'
            ? detail.stage === 'paused' || detail.stage === 'defining'
            : input.action === 'cancel' && detail.stage !== 'done' && detail.stage !== 'cancelled';
        if (!validTransition) return { ok: false, code: 'VALIDATION', error: 'Invalid task stage transition' };
        const timestamp = new Date(now()).toISOString();
        applyLongTermStage(detail, input.action, timestamp);
        syncLongTermFixture(detail, timestamp);
        emitLongTermUpdate(`stage_${input.action}`, detail.id);
        return { ok: true, value: input.action === 'cancel' ? null : structuredClone(detail) };
      }),
    complete: (input: { taskId: string; expectedVersion: string }) =>
      guardOnline(async () => {
        const detail = findLongTermDetail(input?.taskId);
        if (!detail || !canDecide(detail, input.expectedVersion) || detail.stage === 'defining') return staleDecision();
        for (const subtask of detail.subtasks) {
          if (subtask.status !== 'accepted' && subtask.status !== 'skipped') subtask.status = 'skipped';
        }
        const timestamp = new Date(now()).toISOString();
        detail.stage = 'done';
        detail.doneAt = timestamp;
        appendLongTermFixtureEvent(detail, 'completed', 'owner', 'Goal completed; remaining subtasks skipped', null, timestamp);
        syncLongTermFixture(detail, timestamp);
        emitLongTermUpdate('completed', detail.id);
        return { ok: true, value: structuredClone(detail) };
      }),
    accept: (input: { subtaskId: string; expectedVersion: string; note?: string }) =>
      guardOnline(async () => {
        const found = findLongTermSubtask(input?.subtaskId);
        if (!found || !canDecide(found.detail, input.expectedVersion, found.subtask.id)
          || found.subtask.status !== 'waiting_owner') return staleDecision();
        const timestamp = new Date(now()).toISOString();
        found.subtask.status = 'accepted';
        found.subtask.acceptedBy = 'owner';
        found.subtask.acceptedAt = timestamp;
        found.subtask.waitNote = '';
        appendLongTermFixtureEvent(found.detail, 'accepted', 'owner', input.note ?? 'Subtask accepted', found.subtask.id, timestamp);
        syncLongTermFixture(found.detail, timestamp);
        emitLongTermUpdate('subtask_accepted', found.detail.id);
        return { ok: true, value: structuredClone(found.subtask) };
      }),
    reject: (input: { subtaskId: string; expectedVersion: string; feedback: string }) =>
      guardOnline(async () => {
        const found = findLongTermSubtask(input?.subtaskId);
        if (!found || !canDecide(found.detail, input.expectedVersion, found.subtask.id)
          || found.subtask.status !== 'waiting_owner') return staleDecision();
        if (!input.feedback?.trim()) {
          return { ok: false, code: 'VALIDATION', error: 'Subtask cannot be rejected without feedback' };
        }
        const timestamp = new Date(now()).toISOString();
        found.subtask.status = 'in_progress';
        found.subtask.waitNote = input.feedback.trim();
        appendLongTermFixtureEvent(found.detail, 'rejected', 'owner', input.feedback.trim(), found.subtask.id, timestamp);
        syncLongTermFixture(found.detail, timestamp);
        emitLongTermUpdate('subtask_rejected', found.detail.id);
        return { ok: true, value: structuredClone(found.subtask) };
      }),
    subtaskSkip: (input: { subtaskId: string; expectedVersion: string; reason?: string }) =>
      guardOnline(async () => {
        const found = findLongTermSubtask(input?.subtaskId);
        if (!found || !canDecide(found.detail, input.expectedVersion, found.subtask.id)
          || found.subtask.status === 'accepted' || found.subtask.status === 'skipped') return staleDecision();
        const timestamp = new Date(now()).toISOString();
        found.subtask.status = 'skipped';
        found.subtask.notes = input.reason ?? '';
        found.subtask.waitNote = '';
        appendLongTermFixtureEvent(found.detail, 'skipped', 'owner', input.reason || 'Subtask skipped', found.subtask.id, timestamp);
        syncLongTermFixture(found.detail, timestamp);
        emitLongTermUpdate('subtask_skipped', found.detail.id);
        return { ok: true, value: structuredClone(found.subtask) };
      }),
    unblock: (input: { subtaskId: string; note?: string }) =>
      guardOnline(async () => {
        const found = findLongTermSubtask(input?.subtaskId);
        if (!found) return { ok: false, code: 'NOT_FOUND', error: 'Subtask not found' };
        if (found.subtask.status !== 'waiting_owner' && found.subtask.status !== 'waiting_external') {
          return { ok: false, code: 'VALIDATION', error: 'Subtask is not waiting' };
        }
        const timestamp = new Date(now()).toISOString();
        found.subtask.status = 'in_progress';
        found.subtask.waitNote = '';
        appendLongTermFixtureEvent(found.detail, 'unblocked', 'owner', input.note ?? 'Wait resolved', found.subtask.id, timestamp);
        syncLongTermFixture(found.detail, timestamp);
        emitLongTermUpdate('subtask_unblocked', found.detail.id);
        return { ok: true, value: structuredClone(found.subtask) };
      }),
    begin: (input: { subtaskId: string }) =>
      guardOnline(async () => {
        const found = findLongTermSubtask(input?.subtaskId);
        if (!found) return { ok: false, code: 'NOT_FOUND', error: 'Subtask not found' };
        if (found.subtask.status !== 'pending') {
          return { ok: false, code: 'VALIDATION', error: 'Subtask is not pending' };
        }
        const timestamp = new Date(now()).toISOString();
        found.subtask.status = 'in_progress';
        if (!found.subtask.sessionId) found.subtask.sessionId = found.detail.definitionSessionId;
        if (found.subtask.sessionId && !found.subtask.sessionHistory.includes(found.subtask.sessionId)) {
          found.subtask.sessionHistory.push(found.subtask.sessionId);
        }
        appendLongTermFixtureEvent(found.detail, 'began', 'owner', 'Subtask started', found.subtask.id, timestamp);
        syncLongTermFixture(found.detail, timestamp);
        emitLongTermUpdate('subtask_began', found.detail.id);
        return { ok: true, value: structuredClone(found.subtask) };
      }),
    moveSubtask: (input: { subtaskId: string; direction: 'up' | 'down' }) =>
      guardOnline(async () => {
        const found = findLongTermSubtask(input?.subtaskId);
        if (!found) return { ok: false, code: 'NOT_FOUND', error: 'Subtask not found' };
        const index = found.detail.subtasks.findIndex((subtask) => subtask.id === found.subtask.id);
        const targetIndex = input.direction === 'up' ? index - 1 : index + 1;
        if (targetIndex < 0 || targetIndex >= found.detail.subtasks.length) {
          return { ok: false, code: 'VALIDATION', error: 'Subtask is already at the boundary' };
        }
        const timestamp = new Date(now()).toISOString();
        const [moved] = found.detail.subtasks.splice(index, 1);
        found.detail.subtasks.splice(targetIndex, 0, moved);
        found.detail.subtasks.forEach((subtask, ordinal) => { subtask.ordinal = ordinal + 1; });
        appendLongTermFixtureEvent(found.detail, 'replanned', 'owner', 'Subtask order changed', found.subtask.id, timestamp);
        syncLongTermFixture(found.detail, timestamp);
        emitLongTermUpdate('subtask_moved', found.detail.id);
        return { ok: true, value: structuredClone(found.subtask) };
      }),
    subtaskUpdate: (input: { subtaskId: string } & Record<string, unknown>) =>
      guardOnline(async () => {
        const found = findLongTermSubtask(input?.subtaskId);
        if (!found) return { ok: false, code: 'NOT_FOUND', error: 'Subtask not found' };
        const { subtaskId, ...patch } = input;
        Object.assign(found.subtask, patch);
        const timestamp = new Date(now()).toISOString();
        appendLongTermFixtureEvent(found.detail, 'replanned', 'owner', 'Subtask definition updated', subtaskId, timestamp);
        syncLongTermFixture(found.detail, timestamp);
        emitLongTermUpdate('subtask_updated', found.detail.id);
        return { ok: true, value: structuredClone(found.subtask) };
      }),
    note: (input: { taskId: string; subtaskId?: string; text: string }) =>
      guardOnline(async () => {
        const detail = findLongTermDetail(input?.taskId);
        if (!detail) return { ok: false, code: 'NOT_FOUND', error: 'Task not found' };
        const timestamp = new Date(now()).toISOString();
        appendLongTermFixtureEvent(detail, 'note', 'owner', input.text, input.subtaskId ?? null, timestamp);
        syncLongTermFixture(detail, timestamp);
        emitLongTermUpdate('note', detail.id);
        return { ok: true, value: null };
      }),
    onUpdate: (callback: (data: unknown) => void) => emitter.on('longtermTask:update', callback as never),
  };

  // ----------------------------------------------------- plans and payment
  const plans: BundlePlan[] = [
    {
      planId: 'bundle_basic_cny',
      name: 'Basic bundle',
      nameEn: 'Basic',
      payCurrency: 'CNY',
      payAmount: '129.00',
      trafficBytes: 10 * 1024 * 1024 * 1024,
      llmQuota: 50_000_000,
      llmQuotaUnit: 'tokens',
      status: 1,
      sort: 10,
      remark: '',
    },
    {
      planId: 'bundle_pro_cny',
      name: 'Pro bundle',
      nameEn: 'Pro',
      payCurrency: 'CNY',
      payAmount: '179.00',
      trafficBytes: 50 * 1024 * 1024 * 1024,
      llmQuota: 200_000_000,
      llmQuotaUnit: 'tokens',
      status: 1,
      sort: 20,
      remark: '',
    },
  ];
  const orders = new Map<string, MockBundleOrder>();
  let orderSeq = 0;

  const meters: BundleMeters = {
    traffic: {
      accountId: 'mock-traffic-account',
      identityAddress: 'mock-identity-address',
      balanceBytes: 500 * 1024 * 1024,
      reservedBytes: 0,
      grantedBytesTotal: 1024 * 1024 * 1024,
      spentBytesTotal: 524 * 1024 * 1024,
      status: 1,
    },    llm: {
      quotaTotal: 2_000_000,
      quotaUsed: 350_000,
      quotaRemaining: 1_650_000,
      quotaFree: 2_000_000,
      quotaPurchased: 0,
      unit: 'tokens',
    },
  };

  /**
   * A6 mock identity row (IA-PLAN §5): mutable so the profile page's
   * updateName round-trips through get() like the real channel does.
   */
  const mockIdentity = {
    id: 1,
    path: "m/44'/10001'/0'/0/0",
    mvc_address: 'mock-mvc-address',
    btc_address: 'mock-btc-address',
    doge_address: 'mock-doge-address',
    public_key: 'mock-public-key',
    chat_public_key: 'mock-chat-public-key',
    chat_public_key_pin_id: null,
    metaid: 'mock-metaid',
    globalmetaid: 'idq1mock0user0meta0id000000000000000000',
    name: 'Mock User',
    avatar: null,
    avatar_fallback: null,
    nft_avatar_pin_id: null,
    nft_avatar_synced_reference: null,
    subsidy_state: 'claimed',
    subsidy_error: null,
    name_pin_id: null,
    avatar_pin_id: null,
    sync_state: 'synced',
    sync_error: null,
    created_at: bootAt,
    updated_at: bootAt,
  };

  // Traffic page fixtures (A6, IA-PLAN §4.4): ledger pages, usage summary,
  // daily usage rows, and a once-only free grant. Amounts mirror the meter
  // fixture scale so the pages read plausibly in e2e.
  const FREE_GRANT_BYTES = 10 * 1_000_000; // desktop DEFAULT_FREE_GRANT_BYTES parity
  let freeGrantClaimed = false;
  let mockChainBackupLastRun: number | null = null;
  // Mirrors the main-process chain-backup run owner: `backup()` only accepts
  // the run, progress and the terminal snapshot travel on chainBackup:progress,
  // and a start while a run is active is refused.
  let mockChainBackupRunning = false;
  let mockChainBackupStartedAt: number | null = null;
  let mockChainBackupLastProgress: Record<string, unknown> | null = null;
  let mockChainBackupLastResult: Record<string, unknown> | null = null;
  const mockChainBackupStatus = () => ({
    running: mockChainBackupRunning,
    source: mockChainBackupRunning ? 'manual' : null,
    startedAt: mockChainBackupStartedAt,
    lastProgress: mockChainBackupLastProgress,
    lastResult: mockChainBackupLastResult,
    lastError: null,
  });
  const ledgerPageBytes = (page: number): number[] =>
    Array.from({ length: page === 0 ? 20 : 6 }, (_, index) => (index + 1) * (1024 * 1024) + page);
  const makeLedgerEntries = (page: number, baseId: number) =>
    ledgerPageBytes(page).map((amountBytes, index) => ({
      id: baseId + index,
      direction: index % 2 === 0 ? 1 : -1,
      amountBytes,
      balanceAfter: meters.traffic.balanceBytes,
      sourceType: index % 2 === 0 ? 'grant' : 'usage',
      sourceId: `mock-ledger-${baseId + index}`,
      remark: index % 2 === 0 ? 'Mock grant' : 'Mock usage',
      timestamp: bootAt - (baseId + index) * 60_000,
    }));
  const ledgerEntries: ReturnType<typeof makeLedgerEntries> = [
    ...makeLedgerEntries(0, 100),
    ...makeLedgerEntries(1, 200),
  ];

  const bundleImpl: BundleChannelAPI = {
    getPlans: () =>
      guardOnline(async () => ({
        success: true,
        plans: [...plans].sort((a, b) => a.sort - b.sort),
      })),
    createOrder: (input: { planId: string }) =>
      guardOnline(async () => {
        const plan = plans.find((p) => p.planId === input?.planId && p.status === 1);
        if (!plan) return { success: false, error: 'plan not found or off sale', errorCode: 'BUNDLE_ORDER_REJECTED' };
        const createdAt = now();
        const order: MockBundleOrder = {
          orderId: `bo_mock_${++orderSeq}`,
          planId: plan.planId,
          payAmount: plan.payAmount,
          payCurrency: plan.payCurrency,
          trafficBytes: plan.trafficBytes,
          llmQuota: plan.llmQuota,
          status: 1,
          gatewayParams: {
            qrCode: `https://qr.alipay.com/mock?id=${plan.planId}&n=${orderSeq}`,
            alipayOutTradeNo: `mock-out-${orderSeq}`,
          },
          expiresAt: Math.floor(createdAt / 1000) + 15 * 60,
          createdAt,
        };
        orders.set(order.orderId, order);
        // Deterministic payment: the order credits after orderCompleteDelayMs
        // (10 s by default) and the meters rise at that point.
        later(() => {
          if (destroyed) return;
          order.status = 3;
          order.paidAt = Math.floor((order.createdAt + orderCompleteDelayMs) / 1000);
          order.creditedAt = Math.floor(now() / 1000);
          meters.traffic.balanceBytes += order.trafficBytes;
          meters.traffic.grantedBytesTotal += order.trafficBytes;
          meters.llm.quotaTotal += order.llmQuota;
          meters.llm.quotaPurchased += order.llmQuota;
          meters.llm.quotaRemaining = meters.llm.quotaTotal - meters.llm.quotaUsed;
        }, orderCompleteDelayMs);
        return { success: true, order: { ...order } };
      }),
    getOrder: (input: { orderId: string }) =>
      guardOnline(async () => {
        const order = orders.get(input?.orderId);
        if (!order) return { success: false, error: 'order not found' };
        const { gatewayParams: _gatewayParams, expiresAt: _expiresAt, createdAt: _createdAt, ...status } = order;
        return { success: true, order: status };
      }),
    getMeters: () =>
      guardOnline(async () => ({
        success: true,
        meters: {
          traffic: { ...meters.traffic },
          llm: { ...meters.llm },
        },
      })),
  };

  // ------------------------------------------------------------ local tiers
  const appConfigStore = new Map<string, unknown>([
    [
      'app_config',
      {
        language: 'en',
        theme: 'system',
        providers: {
          'idbots': {
            enabled: true,
            apiKey: '__redacted__',
            baseUrl: 'https://mock.invalid/relay',
            apiFormat: 'openai',
            name: 'ID.Bots',
            models: [
              { id: 'deepseek-flash', name: 'DeepSeek Flash', contextWindow: 1000000, maxOutputTokens: 100000 },
              { id: 'glm-5.3-flash', name: 'GLM-5.3 Flash', contextWindow: 1000000, maxOutputTokens: 128000 },
              { id: 'glm-flash', name: 'GLM Flash', contextWindow: 128000, maxOutputTokens: 32768 },
            ],
          },
        },
        model: { defaultProvider: 'idbots', defaultModel: 'deepseek-flash' },
        memoryEnabled: true,
      },
    ],
  ]);
  const storeListeners = new Set<(payload: { key: string }) => void>();
  const storeGuard = (op: string, key: string): string | null =>
    key === 'app_config' ? null : `mock: store:${op} key '${key}' rejected by R-store (only 'app_config' is allowed)`;

  const storeImpl: Record<string, unknown> = {
    get: (key: string) =>
      guardOnline(async () => {
        const denied = storeGuard('get', key);
        if (denied) throw new Error(denied);
        return appConfigStore.get(key) ?? null;
      }),
    getStrict: (key: string) =>
      guardOnline(async () => {
        const denied = storeGuard('get', key);
        if (denied) throw new Error(denied);
        return appConfigStore.get(key) ?? null;
      }),
    set: (key: string, value: unknown) =>
      guardOnline(async () => {
        const denied = storeGuard('set', key);
        if (denied) throw new Error(denied);
        const current = appConfigStore.get(key);
        const currentRecord = current && typeof current === 'object' && !Array.isArray(current) ? current : {};
        const patch = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
        appConfigStore.set(key, { ...currentRecord, ...patch });
        for (const listener of [...storeListeners]) listener({ key });
      }),
    remove: (_key: string) =>
      guardOnline(async () => {
        // R-store: remove is rejected outright, even for app_config.
        throw new Error('mock: store:remove rejected by R-store (remove is not allowed)');
      }),
    onChanged: (callback: (payload: { key: string }) => void) => {
      storeListeners.add(callback);
      return () => {
        storeListeners.delete(callback);
      };
    },
  };

  const detectedLocale = () => {
    if (typeof navigator !== 'undefined' && typeof navigator.language === 'string' && navigator.language) {
      return navigator.language;
    }
    return 'en';
  };

  const metabotFixtures: MobileMetabot[] = [
    {
      id: 1,
      wallet_id: 1,
      name: 'Twin Bot',
      avatar: null,
      enabled: true,
      globalmetaid: 'mock-globalmetaid-twin',
      metabot_type: 'twin',
      role: 'Your twin',
      soul: 'Mock twin soul',
      goal: null,
      bio: 'The mock Twin Bot',
      background: null,
      boss_id: null,
      boss_global_metaid: null,
      llm_id: 'deepseek-flash',
      llm_provider: 'idbots',
      llm_effort: null,
      fallback_llm_id: 'glm-5.3-flash',
      fallback_llm_provider: 'idbots',
      fallback_llm_effort: null,
      mvc_address: 'mock-mvc-twin',
      metabot_info_pinid: 'mock-info-twin',
      chain_sync_state: 'synced',
      chain_sync_pending_steps: [],
      subsidy_state: 'claimed',
      tools: [],
      skills: ['web-search'],
      allow_chat_skills: ['web-search'],
      created_at: bootAt,
      updated_at: bootAt,
    },
    {
      id: 2,
      wallet_id: 2,
      name: 'Researcher',
      avatar: null,
      enabled: true,
      globalmetaid: 'mock-globalmetaid-worker',
      metabot_type: 'worker',
      role: 'Researches the MetaWeb',
      soul: 'Mock worker soul',
      goal: null,
      bio: 'A mock worker Bot',
      background: null,
      boss_id: null,
      boss_global_metaid: null,
      llm_id: 'deepseek-flash',
      llm_provider: 'idbots',
      llm_effort: null,
      mvc_address: 'mock-mvc-worker',
      metabot_info_pinid: 'mock-info-worker',
      chain_sync_state: 'synced',
      chain_sync_pending_steps: [],
      subsidy_state: 'claimed',
      tools: [],
      skills: [],
      allow_chat_skills: ['web-search'],
      created_at: bootAt,
      updated_at: bootAt,
    },
  ];
  let metabotSeq = 2;
  const automationSettings = new Map<number, Map<string, string>>();
  const readAutomationLocal = <T,>(key: string, fallback: T): T => {
    if (typeof window === 'undefined') return fallback;
    try {
      const raw = window.localStorage.getItem(key);
      return raw ? JSON.parse(raw) as T : fallback;
    } catch {
      return fallback;
    }
  };
  const writeAutomationLocal = (key: string, value: unknown): void => {
    if (typeof window === 'undefined') return;
    try {
      window.localStorage.setItem(key, JSON.stringify(value));
    } catch {
      // Storage failures do not affect the in-memory mock.
    }
  };
  const storedAutomationSettings = readAutomationLocal<Record<string, Record<string, string>>>('idbots.mobile.automationSettings.v1', {});
  for (const [id, values] of Object.entries(storedAutomationSettings)) {
    automationSettings.set(Number(id), new Map(Object.entries(values)));
  }
  const storedBotEnabled = readAutomationLocal<Record<string, boolean>>('idbots.mobile.botEnabled.v1', {});
  for (const bot of metabotFixtures) {
    if (typeof storedBotEnabled[String(bot.id)] === 'boolean') bot.enabled = storedBotEnabled[String(bot.id)];
  }
  const persistAutomationSettings = () => {
    writeAutomationLocal('idbots.mobile.automationSettings.v1', Object.fromEntries(
      [...automationSettings].map(([id, values]) => [id, Object.fromEntries(values)]),
    ));
  };
  const persistBotEnabled = () => {
    writeAutomationLocal('idbots.mobile.botEnabled.v1', Object.fromEntries(metabotFixtures.map((bot) => [bot.id, bot.enabled])));
  };

  const metabotImpl: Record<string, unknown> = {
    list: () =>
      guardOnline(async () => ({
        success: true,
        list: metabotFixtures.map((bot) => ({ ...bot })),
      })),
    get: (id: number) =>
      guardOnline(async () => {
        const bot = metabotFixtures.find((entry) => entry.id === id);
        return bot ? { success: true, metabot: { ...bot } } : { success: false, error: 'metabot not found' };
      }),
    create: (input: MetabotCreateInput & MetabotFallbackInput) =>
      guardOnline(async () => {
        if (!input || typeof input.name !== 'string' || !input.name.trim()) {
          return { success: false, error: 'name is required' };
        }
        const ts = now();
        const bot: MobileMetabot = {
          id: ++metabotSeq,
          wallet_id: metabotSeq,
          name: input.name.trim(),
          avatar: input.avatar ?? null,
          enabled: true,
          globalmetaid: `mock-globalmetaid-${metabotSeq}`,
          metabot_type: input.metabot_type === 'twin' || input.metabot_type === 'welcome' ? input.metabot_type : 'worker',
          role: typeof input.role === 'string' ? input.role : '',
          soul: typeof input.soul === 'string' ? input.soul : '',
          goal: input.goal ?? null,
          bio: input.bio ?? null,
          background: input.background ?? null,
          boss_id: input.boss_id ?? null,
          boss_global_metaid: input.boss_global_metaid ?? null,
          llm_id: input.llm_id ?? null,
          llm_provider: input.llm_provider ?? null,
          llm_effort: input.llm_effort ?? null,
          fallback_llm_id: input.fallback_llm_id ?? null,
          fallback_llm_provider: input.fallback_llm_provider ?? null,
          fallback_llm_effort: input.fallback_llm_effort ?? null,
          mvc_address: `mock-mvc-${metabotSeq}`,
          metabot_info_pinid: null,
          chain_sync_state: 'partial',
          chain_sync_pending_steps: ['name', 'chatpubkey', 'llm'],
          subsidy_state: 'unknown',
          tools: [],
          skills: [],
          allow_chat_skills: input.allow_chat_skills ?? [],
          created_at: ts,
          updated_at: ts,
        };
        metabotFixtures.push(bot);
        return { success: true, metabot: { ...bot } };
      }),
    update: (id: number, input: MetabotUpdateInput & MetabotFallbackInput) =>
      guardOnline(async () => {
        const bot = metabotFixtures.find((entry) => entry.id === id);
        if (!bot) return { success: false, error: 'metabot not found' };
        if (input && typeof input.name === 'string') {
          if (!input.name.trim()) return { success: false, error: 'name must not be empty' };
          bot.name = input.name.trim();
        }
        if (input) {
          if (typeof input.role === 'string') bot.role = input.role;
          if (typeof input.soul === 'string') bot.soul = input.soul;
          if (input.bio !== undefined) bot.bio = input.bio;
          if (input.goal !== undefined) bot.goal = input.goal;
          if (input.llm_id !== undefined) bot.llm_id = input.llm_id;
          if (input.llm_provider !== undefined) bot.llm_provider = input.llm_provider;
          if (input.llm_effort !== undefined) bot.llm_effort = input.llm_effort;
          if (input.fallback_llm_id !== undefined) bot.fallback_llm_id = input.fallback_llm_id ?? null;
          if (input.fallback_llm_provider !== undefined) bot.fallback_llm_provider = input.fallback_llm_provider ?? null;
          if (input.fallback_llm_effort !== undefined) bot.fallback_llm_effort = input.fallback_llm_effort ?? null;
          if (input.allow_chat_skills !== undefined) bot.allow_chat_skills = [...input.allow_chat_skills];
          // A2A chat settings — the real metabot:update handler persists
          // these; keep mock parity (UE rework 2026-10-29, A5).
          if (input.a2a_auto_reply_enabled !== undefined) bot.a2a_auto_reply_enabled = input.a2a_auto_reply_enabled;
          if (input.a2a_max_incoming_turns !== undefined) bot.a2a_max_incoming_turns = input.a2a_max_incoming_turns;
          if (input.a2a_bye_cooldown_ms !== undefined) bot.a2a_bye_cooldown_ms = input.a2a_bye_cooldown_ms;
          if (typeof input.enabled === 'boolean') {
            bot.enabled = input.enabled;
            persistBotEnabled();
          }
        }
        bot.metabot_info_pinid = bot.metabot_info_pinid ?? `mock-info-${bot.id}`;
        bot.chain_sync_state = 'synced';
        bot.chain_sync_pending_steps = [];
        bot.updated_at = now();
        return { success: true, metabot: { ...bot }, sync: { skipped: false, success: true, syncedSteps: ['persona', 'llm', 'chatSkills'] } };
      }),
    setEnabled: (id: number, enabled: boolean) =>
      guardOnline(async () => {
        const bot = metabotFixtures.find((entry) => entry.id === id);
        if (!bot) return { success: false, error: 'metabot not found' };
        bot.enabled = Boolean(enabled);
        bot.updated_at = now();
        persistBotEnabled();
        return { success: true, metabot: { ...bot } };
      }),
    getSetting: (metabotId: number, key: string) =>
      guardOnline(async () => ({ success: true, value: automationSettings.get(metabotId)?.get(key) ?? null })),
    setSetting: (metabotId: number, key: string, value: string) =>
      guardOnline(async () => {
        if (typeof key !== 'string' || typeof value !== 'string') return { success: false, error: 'invalid setting' };
        const values = automationSettings.get(metabotId) ?? new Map<string, string>();
        values.set(key, value);
        automationSettings.set(metabotId, values);
        persistAutomationSettings();
        return { success: true };
      }),
  };

  const skillFixtures: MockSkill[] = [
    {
      id: 'web-search',
      name: 'web-search',
      description: 'Searches the web',
      enabled: true,
      isOfficial: true,
      isBuiltIn: false,
      updatedAt: bootAt,
      prompt: '',
      skillPath: '/data/appdata/SKILLs/web-search',
    },
    {
      id: 'memory',
      name: 'memory',
      description: 'Long-term memory',
      enabled: true,
      isOfficial: true,
      isBuiltIn: true,
      updatedAt: bootAt,
      prompt: '',
      skillPath: '/data/appdata/SKILLs/memory',
    },
  ];
  let redeemSeq = 0;

  // ------------------------------------------------------------ ME points (S9)
  // Contract-shaped fixtures for the points home / purchase flow / usage page.
  // Prices and weekly amounts mirror /v1/me/* (mobile priceCny) so the mock
  // still proves "everything renders from the API shape".
  let mockMeSubscribed = false;
  let mockTopupSeq = 0;
  const mockMeNow = () => Math.floor(Date.now() / 1000);
  const mockMePlans = [
    { planId: 'me_free', tier: 'free', name: 'Free', priceCny: 0, desktopPriceCny: 0, annualPriceCny: 0, quarterlyDiscountPct: 0, periodDays: 30, weeklyAmountMilli: 2_000_000, saleStatus: 1 },
    { planId: 'me_standard', tier: 'standard', name: 'ID.Pupil', priceCny: 99, desktopPriceCny: 49, annualPriceCny: 899, quarterlyDiscountPct: 90, periodDays: 30, weeklyAmountMilli: 10_000_000, saleStatus: 1 },
    { planId: 'me_pro', tier: 'pro', name: 'ID.Student', priceCny: 199, desktopPriceCny: 149, annualPriceCny: 1799, quarterlyDiscountPct: 90, periodDays: 30, weeklyAmountMilli: 35_000_000, saleStatus: 1 },
    { planId: 'me_max', tier: 'max', name: 'ID.Scholar', priceCny: 499, desktopPriceCny: 449, annualPriceCny: 4499, quarterlyDiscountPct: 90, periodDays: 30, weeklyAmountMilli: 125_000_000, saleStatus: 1 },
  ];
  const mockMeTopupPackages = [
    { packageId: 'me_topup_a', name: 'Top-up Pack A', meMilli: 30_000_000, priceCny: 90, saleStatus: 1 },
    { packageId: 'me_topup_b', name: 'Top-up Pack B', meMilli: 100_000_000, priceCny: 249, saleStatus: 1 },
  ];
  const mockMeRates = [
    { key: 'deepseek-chat', multiplier: 1 },
    { key: 'glm-5.3', multiplier: 3 },
    { key: 'mvc-traffic', multiplier: 1 },
  ];
  const ME_ORDER_STORAGE_KEY = 'idbots.mobile.mock.meOrders.v1';
  const readPersistedMeOrders = (): {
    topup: Array<Record<string, unknown>>;
    subscriptions: Array<Record<string, unknown>>;
  } | null => {
    if (typeof window === 'undefined') return null;
    try {
      const value = JSON.parse(window.sessionStorage.getItem(ME_ORDER_STORAGE_KEY) ?? 'null') as {
        topup?: Array<Record<string, unknown>>;
        subscriptions?: Array<Record<string, unknown>>;
      } | null;
      return value && Array.isArray(value.topup) && Array.isArray(value.subscriptions)
        ? { topup: value.topup, subscriptions: value.subscriptions }
        : null;
    } catch {
      return null;
    }
  };
  const persistedMeOrders = readPersistedMeOrders();
  const mockMeOrders: Array<Record<string, unknown>> = persistedMeOrders?.topup ?? [
    { orderId: 'me_topup_demo_0001', packageId: 'me_topup_a', status: 'confirmed', createdAt: mockMeNow() - 86_400, confirmedAt: mockMeNow() - 82_800, meMilli: 30_000_000, priceCny: 90 },
    { orderId: 'me_topup_demo_0002', packageId: 'me_topup_b', status: 'submitted', createdAt: mockMeNow() - 3_600, meMilli: 100_000_000, priceCny: 249 },
  ];
  const mockMeSubscriptionOrders: Array<Record<string, unknown>> = persistedMeOrders?.subscriptions ?? [
    {
      orderId: 'me_subscription_demo_0001',
      planId: 'me_standard',
      period: 'month',
      channel: 'mobile',
      status: 'confirmed',
      amountCny: 99,
      payAmount: 99,
      payCurrency: 'CNY',
      createdAt: mockMeNow() - 30 * 86_400,
    },
  ];
  const persistMeOrders = () => {
    if (typeof window === 'undefined') return;
    try {
      window.sessionStorage.setItem(ME_ORDER_STORAGE_KEY, JSON.stringify({
        topup: mockMeOrders,
        subscriptions: mockMeSubscriptionOrders,
      }));
    } catch {
      return;
    }
  };
  let mockMeActivePlanId = 'me_standard';
  let mockSubscriptionSeq = 0;
  const mockGatewayParams = (orderId: string) => ({
    approvalUrl: `https://example.com/me-pay/demo?order=${encodeURIComponent(orderId)}`,
    qrCode: `https://example.com/me-pay/demo?order=${encodeURIComponent(orderId)}`,
    expiresAt: Date.now() + 15 * 60_000,
  });
  const mockMeHistory = (() => {
    const rows = [
      { type: 'grant', amountMilli: 10_000_000, reason: 'weekly grant', refType: 'weekly' },
      { type: 'spend', amountMilli: -420_000, reason: 'deepseek-chat · 1x', refType: 'llm' },
      { type: 'topup', amountMilli: 30_000_000, reason: 'me_topup_a', refType: 'topup' },
      { type: 'earned', amountMilli: 1_250_000, reason: 'skill service sale', refType: 'earned' },
      { type: 'bonus', amountMilli: 2_000_000, reason: 'welcome bonus', refType: 'bonus' },
      { type: 'spend', amountMilli: -1_260_000, reason: 'glm-5.3 · 3x', refType: 'llm' },
      { type: 'spend', amountMilli: -80_000, reason: 'mvc traffic · 1x', refType: 'traffic' },
    ];
    return rows.map((row, index) => ({
      id: `mock_me_h_${index + 1}`,
      ...row,
      balanceAfterMilli: 40_000_000 - index * 250_000,
      createdAt: mockMeNow() - index * 5_400,
      raw: {},
    }));
  })();
  let mockSubscriptionOverride: { statusText: string; raw: Record<string, unknown> } | null = null;
  let mockWeeklyRefilled = false;
  let mockInviteScenario: 'eligible_unissued' | 'eligible_issued' | 'locked_trial' | 'refill_ready' = 'refill_ready';
  let mockInviteIssuedCodes: Array<{
    code: string;
    status: number;
    maxUses: number;
    usedCount: number;
    activatedCount: number;
    createdAt: number;
    invitees: Array<{
      status: number;
      phoneMasked?: string;
      reservedAt: number;
      activatedAt?: number;
      rewardGranted: boolean;
    }>;
  }> = [
    {
      code: 'IDB-8K3N9Q',
      status: 1,
      maxUses: 1,
      usedCount: 1,
      activatedCount: 1,
      createdAt: (mockMeNow() - 2 * 86_400) * 1000,
      invitees: [
        {
          status: 2,
          phoneMasked: '+86 138****8001',
          reservedAt: (mockMeNow() - 2 * 86_400) * 1000,
          activatedAt: (mockMeNow() - 2 * 86_400 + 120) * 1000,
          rewardGranted: true,
        },
      ],
    },
  ];
  let mockRefillEarned = 2;
  let mockRefillUsed = 0;

  const mockMeBalance = () => {
    const weeklyAmount = mockMeSubscribed ? 10_000_000 : 2_000_000;
    const baseRemaining = mockMeSubscribed ? 6_240_000 : 1_480_000;
    const weeklyRemaining = mockWeeklyRefilled ? weeklyAmount : baseRemaining;
    const topup = 30_000_000;
    const bonus = 2_000_000;
    const earned = 1_250_000;
    return {
      identityAddress: 'mock-mvc-address',
      weeklyGrant: {
        amountMilli: weeklyAmount,
        remainingMilli: weeklyRemaining,
        cycleStart: mockMeNow() - 3 * 86_400,
        cycleEnd: mockMeNow() + 4 * 86_400,
        isResidual: false,
        nextResetAt: (mockMeNow() + 3 * 86_400 + 5_400) * 1000,
      },
      persistent: { topupMilli: topup, earnedMilli: earned, bonusMilli: bonus },
      frozenMilli: 0,
      totalAvailable: weeklyRemaining + topup + bonus + earned,
      spendableMilli: weeklyRemaining + topup + bonus + earned,
      autoDeductFromPersistent: true,
    };
  };

  const buildMockInviteStatus = () => {
    const bal = mockMeBalance();
    const isLocked = mockInviteScenario === 'locked_trial';
    const isFreshUnlock = mockInviteScenario === 'eligible_unissued';
    const isTodayBonusDone = mockInviteScenario === 'eligible_issued';
    const maxUserQuota = 5;
    const earnedUserQuota = isLocked ? 0 : isFreshUnlock ? 1 : isTodayBonusDone ? 2 : 3;
    const dailyBonusEarned = Math.max(0, earnedUserQuota - 1);
    const totalQuota = earnedUserQuota;
    const usedQuota = mockInviteIssuedCodes.length;
    const remainingQuota = Math.max(0, totalQuota - usedQuota);
    const availableCount = Math.max(0, mockRefillEarned - mockRefillUsed);
    const activeDays = isLocked ? 2 : isFreshUnlock ? 3 : isTodayBonusDone ? 4 : 5;
    const totalSpentMilli = isLocked ? 850_000 : isFreshUnlock ? 1_650_000 : isTodayBonusDone ? 2_800_000 : 3_850_000;
    const todaySpentMilli = isLocked ? 350_000 : isFreshUnlock ? 450_000 : isTodayBonusDone ? 1_150_000 : 620_000;
    const planLabel = mockMeSubscribed
      ? (mockMePlans.find((plan) => plan.planId === mockMeActivePlanId)?.name ?? 'ID.Pupil')
      : 'Free';
    return {
      identityAddress: 'mock-mvc-address',
      issueEnabled: true,
      eligible: !isLocked,
      eligibleReason: isLocked ? '' : (mockMeSubscribed ? 'paid_subscriber' : 'active_veteran'),
      progress: {
        accountAgeDays: activeDays,
        requiredAgeDays: 3,
        activeDays,
        requiredActiveDays: 3,
        totalSpentMilli,
        requiredSpentMilli: 1_500_000,
        maxUserQuota,
        earnedUserQuota,
        dailyBonusEarned,
        extraDailySpentTargetMilli: 1_000_000,
        todaySpentMilli,
        todayBonusEarned: isTodayBonusDone,
        unlockedToday: isFreshUnlock,
        firstUnlockedOn: isLocked ? undefined : '2026-04-16',
        paidBypassEnabled: true,
        hasPaidSubscription: !isLocked && mockMeSubscribed,
        isTrialSubscription: isLocked,
      },
      totalQuota,
      usedQuota,
      remainingQuota,
      defaultGrant: {
        planId: 'me_pro',
        planName: 'ID.Student',
        planNameEn: 'ID.Student',
        periodDays: 30,
      },
      codes: mockInviteIssuedCodes.map((entry) => ({
        ...entry,
        invitees: entry.invitees.map((inv) => ({ ...inv })),
      })),
      refill: {
        availableCount,
        earnedTotal: mockRefillEarned,
        usedTotal: mockRefillUsed,
        weeklyGrant: { ...bal.weeklyGrant },
        planId: mockMeSubscribed ? mockMeActivePlanId : 'me_free',
        planName: planLabel,
      },
    };
  };

  const mePointsImpl = {
    getPlans: () => guardOnline(async () => ({ success: true, plans: mockMePlans })),
    getRates: () => guardOnline(async () => ({ success: true, rates: mockMeRates })),
    getTopupPackages: () => guardOnline(async () => ({ success: true, topupPackages: mockMeTopupPackages })),
    getBalance: () => guardOnline(async () => ({ success: true, balance: mockMeBalance() })),
    getSubscription: () =>
      guardOnline(async () => ({
        success: true,
        subscription: mockSubscriptionOverride
          ? { statusText: mockSubscriptionOverride.statusText, raw: { ...mockSubscriptionOverride.raw } }
          : {
              statusText: mockMeSubscribed ? 'active' : 'free',
              raw: mockMeSubscribed
                ? { planId: mockMeActivePlanId, planName: mockMePlans.find((plan) => plan.planId === mockMeActivePlanId)?.name }
                : { planId: 'me_free' },
            },
      })),
    getHistory: (input?: { type?: string }) =>
      guardOnline(async () => {
        const rows = input?.type ? mockMeHistory.filter((row) => row.type === input.type) : mockMeHistory;
        return { success: true, history: { entries: rows, nextCursor: '' } };
      }),
    submitTopupOrder: (input: { packageId?: string; gateway?: 'alipay' | 'paypal'; idempotencyKey?: string }) =>
      guardOnline(async () => {
        if (!mockMeSubscribed) {
          return { success: false, error: 'an active paid plan is required before top-up', errorCode: 'SUBSCRIPTION_REQUIRED', featureUnavailable: false };
        }
        const pkg = mockMeTopupPackages.find((entry) => entry.packageId === input?.packageId);
        if (!pkg) return { success: false, error: 'package not found' };
        const existing = input.idempotencyKey
          ? mockMeOrders.find((order) => order.idempotencyKey === input.idempotencyKey)
          : null;
        if (existing) return { success: true, submission: { order: existing, applied: false } };
        mockTopupSeq += 1;
        const orderId = `me_topup_demo_${String(1000 + mockTopupSeq)}`;
        const order = {
          orderId,
          packageId: pkg.packageId,
          status: 'submitted',
          createdAt: mockMeNow(),
          meMilli: pkg.meMilli,
          priceCny: pkg.priceCny,
          payAmount: pkg.priceCny,
          payCurrency: 'CNY',
          gatewayParams: mockGatewayParams(orderId),
          idempotencyKey: input.idempotencyKey,
        };
        mockMeOrders.unshift(order);
        persistMeOrders();
        return { success: true, submission: { order, applied: false } };
      }),
    submitSubscriptionOrder: (input: {
      planId?: string;
      period?: 'month' | 'quarter' | 'year';
      gateway?: 'alipay' | 'paypal';
      idempotencyKey?: string;
    }) =>
      guardOnline(async () => {
        const plan = mockMePlans.find((entry) => entry.planId === input?.planId && entry.tier !== 'free');
        if (!plan) return { success: false, error: 'plan not found' };
        const existing = input.idempotencyKey
          ? mockMeSubscriptionOrders.find((order) => order.idempotencyKey === input.idempotencyKey)
          : null;
        if (existing) return { success: true, subscriptionOrder: existing };
        mockSubscriptionSeq += 1;
        const orderId = `me_subscription_demo_${String(1000 + mockSubscriptionSeq)}`;
        const period = input.period ?? 'month';
        const multiplier = period === 'year' ? 12 * 0.8 : period === 'quarter' ? 3 * 0.9 : 1;
        const payAmount = Math.round(plan.priceCny * multiplier * 100) / 100;
        const order = {
          orderId,
          planId: plan.planId,
          period,
          channel: 'mobile',
          status: 'submitted',
          amountCny: payAmount,
          payAmount,
          payCurrency: 'CNY',
          gatewayParams: mockGatewayParams(orderId),
          createdAt: mockMeNow(),
          idempotencyKey: input.idempotencyKey,
        };
        mockMeSubscriptionOrders.unshift(order);
        persistMeOrders();
        return { success: true, subscriptionOrder: order };
      }),
    getSubscriptionOrder: (input: { orderId?: string }) =>
      guardOnline(async () => {
        const order = mockMeSubscriptionOrders.find((candidate) => candidate.orderId === input?.orderId);
        return order
          ? { success: true, subscriptionOrder: order }
          : { success: false, error: 'order not found', errorCode: 'ORDER_NOT_FOUND' };
      }),
    getSubscriptionOrders: () => guardOnline(async () => ({
      success: true,
      orders: mockMeSubscriptionOrders.map((order) => ({ ...order })),
    })),
    getTopupOrders: () => guardOnline(async () => ({
      success: true,
      orders: mockMeOrders.map((order) => ({ ...order })),
    })),
    getPaymentInfo: () => ({ success: true, payment: { qrContent: 'https://example.com/me-pay/demo', payeeHint: 'Demo payee · ME top-up' } }),
    pickVoucher: () => Promise.resolve({ success: false }),
    getInviteStatus: () => guardOnline(async () => ({
      success: true,
      inviteStatus: buildMockInviteStatus(),
    })),
    generateInviteCode: () => guardOnline(async () => {
      const current = buildMockInviteStatus();
      if (!current.eligible) {
        return { success: false, error: 'invite eligibility requirements not met', errorCode: 'INVITE_NOT_ELIGIBLE' };
      }
      if (current.remainingQuota <= 0) {
        return { success: false, error: 'invite code quota exhausted', errorCode: 'INVITE_QUOTA_EXHAUSTED' };
      }
      const suffix = String(100000 + mockInviteIssuedCodes.length * 7919).slice(-6);
      mockInviteIssuedCodes = [
        {
          code: `IDB-${suffix}`,
          status: 1,
          maxUses: 1,
          usedCount: 0,
          activatedCount: 0,
          createdAt: Date.now(),
          invitees: [],
        },
        ...mockInviteIssuedCodes,
      ];
      return { success: true, inviteStatus: buildMockInviteStatus() };
    }),
    claimInviteRefill: () => guardOnline(async () => {
      const available = mockRefillEarned - mockRefillUsed;
      if (available <= 0) {
        return { success: false, error: 'no weekly refill reward available', errorCode: 'INVITE_NO_REFILL_AVAILABLE' };
      }
      const beforeBal = mockMeBalance();
      if (beforeBal.weeklyGrant.remainingMilli >= beforeBal.weeklyGrant.amountMilli) {
        return { success: false, error: 'weekly quota is already full', errorCode: 'INVITE_WEEKLY_ALREADY_FULL' };
      }
      const beforeRemainingMilli = beforeBal.weeklyGrant.remainingMilli;
      mockWeeklyRefilled = true;
      mockRefillUsed += 1;
      const afterBal = mockMeBalance();
      return {
        success: true,
        refillResult: {
          applied: true,
          claimId: `irf_mock_${mockRefillUsed}`,
          beforeRemainingMilli,
          afterRemainingMilli: afterBal.weeklyGrant.remainingMilli,
          refilledDeltaMilli: afterBal.weeklyGrant.remainingMilli - beforeRemainingMilli,
          availableRefillsLeft: Math.max(0, mockRefillEarned - mockRefillUsed),
          weeklyGrant: { ...afterBal.weeklyGrant },
        },
      };
    }),
  };

  let surfRunSeq = 1;
  const surfRuns: MetawebSurfRunInfo[] = [{
    id: 'mock-surf-1',
    metabotId: 1,
    trigger: 'manual-ui',
    status: 'done',
    stats: {
      fetched: 4, deepRead: 3, savedToKb: 2, knowledgePoints: 2, liked: 0, commented: 0,
      answered: 0, posted: 1, challenged: 0, inboxHandled: 1, inboxPresented: 1,
      discoveredProtocols: 0, tasksScheduled: 0, sessionSkipped: 0,
    },
    reportMarkdown: '## Mock Surf report\n\nFour useful MetaWeb items reviewed and one original post created.',
    reportJson: null,
    briefingMarkdown: null,
    error: null,
    startedAt: new Date(bootAt - 3_600_000).toISOString(),
    finishedAt: new Date(bootAt - 3_500_000).toISOString(),
    createdAt: new Date(bootAt - 3_600_000).toISOString(),
    updatedAt: new Date(bootAt - 3_500_000).toISOString(),
  }];
  let experimentalAutomationEnabled = false;

  const electron: Record<string, unknown> = {
    // REQ-E-3: the server is linux/x64; keep the same values so desktop
    // renderer services that branch on platform never take a desktop path.
    platform: 'linux',
    arch: 'x64',
    getRecentCwds: () => Promise.resolve([]),
    getApiConfig: () => Promise.resolve(null),
    checkApiConfig: () => Promise.resolve({ hasConfig: false, config: null }),
    saveApiConfig: stubFunction('save-api-config'),
    generateSessionTitle: () => Promise.resolve('Mock chat'),
    startup: {
      rendererInitialized: () =>
        guardOnline(async () => ({ success: true, elapsedMs: 15, startedAt: bootAt })),
    },
    window: {
      minimize: () => undefined,
      toggleMaximize: () => undefined,
      close: () => undefined,
      moveBy: () => undefined,
      showSystemMenu: () => undefined,
      isMaximized: () => Promise.resolve(false),
      onStateChanged: () => () => undefined,
    },
    dialog: {
      selectDirectory: () => Promise.resolve({ success: true, path: null }),
      selectFile: (options?: PhoneFileSelectionOptions) => selectFileOnPhone({
        uploadFile: (file, uploadOptions) => uploadFile(file, {
          ...uploadOptions,
          fetchImpl: mockUploadTransport,
        }),
      }, options),
      saveInlineFile: () => Promise.resolve({ success: true, path: null }),
    },
    shell: {
      openExternal: (url: string) =>
        guardOnline(async () => {
          if (typeof url === 'string' && /^https?:\/\//i.test(url)) {
            openedUrls.push(url);
            if (typeof window !== 'undefined' && typeof window.open === 'function') {
              window.open(url, '_blank', 'noopener,noreferrer');
            }
            return { success: true };
          }
          return { success: false };
        }),
      openPath: () => Promise.resolve({ success: false }),
      showItemInFolder: () => Promise.resolve({ success: false }),
      openWith: () => Promise.resolve({ success: false }),
      getOpenWithApps: () => Promise.resolve({ success: true, apps: [] }),
      chooseOpenWithApp: () => Promise.resolve({ success: false }),
    },
    appInfo: {
      getVersion: () => Promise.resolve('1.0.2-mobile.mock'),
      getSystemLocale: () => Promise.resolve(options.systemLocale ?? detectedLocale()),
    },
    store: storeImpl,
    cowork: coworkImpl,
    scheduledTasks: scheduledTasksImpl,
    longtermTask: longtermTaskImpl,
    bundle: bundleImpl,
    mePoints: mePointsImpl,
    mobile: {
      // Channel names aligned with the generated IPC contract / real preload
      // (mobile.listPendingPermissions, mobile.getBootstrapStatus) so screens
      // work against both bridges unchanged.
      listPendingPermissions: () =>
        guardOnline(async () =>
          [...pendingPermissions.values()].map((p) => ({
            sessionId: p.sessionId,
            request: { ...p.request },
            createdAt: p.createdAt,
          })),
        ),
      getBootstrapStatus: () =>
        guardOnline(async () => ({
          identity: 'done',
          llmProvider: 'done',
          twinMetabot: 'done',
          workspace: 'done',
          trafficAccount: 'done',
          redeemCode: 'skipped',
          globalMetaId: 'mock-globalmetaid',
          twinMetabotId: 1,
        })),
      updateLocation: (input) =>
        guardOnline(async () => ({
          success: true,
          status: {
            enabled: input?.enabled !== false,
            permission: input?.permission ?? 'prompt',
            source: typeof input?.latitude === 'number' ? (input.source === 'native' ? 'native' : 'web') : 'none',
            hasDeviceFix: typeof input?.latitude === 'number' && input?.enabled !== false,
            hasIpFallback: false,
            resolvedPlace: null,
            timeZone: input?.timeZone ?? null,
            capturedAt: typeof input?.capturedAt === 'number' ? input.capturedAt : null,
            updatedAt: Date.now(),
          },
        })),
      getLocationStatus: () =>
        guardOnline(async () => ({
          success: true,
          status: {
            enabled: true,
            permission: 'prompt' as const,
            source: 'none' as const,
            hasDeviceFix: false,
            hasIpFallback: false,
            resolvedPlace: null,
            timeZone: null,
            capturedAt: null,
            updatedAt: null,
          },
        })),
      respondLocationRequest: () =>
        guardOnline(async () => ({
          success: true,
        })),
      onLocationRequest: () => () => undefined,
      getBootstrapSnapshot: (snapshotOptions?: { openSessionId?: string | null; explicitNew?: boolean; messageLimit?: number }) =>
        guardOnline(async () => {
          const explicitNew = snapshotOptions?.explicitNew === true;
          const requestedId = !explicitNew && typeof snapshotOptions?.openSessionId === 'string' && snapshotOptions.openSessionId.trim()
            ? snapshotOptions.openSessionId.trim()
            : null;
          const messageLimit = typeof snapshotOptions?.messageLimit === 'number' && Number.isFinite(snapshotOptions.messageLimit)
            ? Math.max(1, Math.min(200, Math.floor(snapshotOptions.messageLimit)))
            : 200;
          const [rawAppConfig, rawMetabots, rawCoworkConfig, rawSessions] = await Promise.all([
            (storeImpl.get as (key: string) => Promise<unknown>)('app_config'),
            (metabotImpl.list as () => Promise<{ success: boolean; list?: MobileMetabot[] }>)(),
            (coworkImpl.getConfig as () => Promise<{ success: boolean; config?: Record<string, unknown> }>)(),
            (coworkImpl.listSessions as () => Promise<{ success: boolean; sessions?: CoworkSessionSummary[] }>)(),
          ]);
          const metabots = rawMetabots?.success && Array.isArray(rawMetabots.list) ? rawMetabots.list : [];
          const sessionsList = rawSessions?.success && Array.isArray(rawSessions.sessions) ? rawSessions.sessions : [];
          let activeSession: Record<string, unknown> | null = null;
          const fetchSession = async (id: string) => {
            const res = await (coworkImpl.getSession as (sessionId: string, opts?: { messageLimit?: number }) => Promise<{ success: boolean; session?: Record<string, unknown> }>)(id, { messageLimit });
            return res?.success && res.session ? res.session : null;
          };
          if (!explicitNew) {
            if (requestedId) {
              activeSession = await fetchSession(requestedId);
            }
            if (!activeSession) {
              const defaultBotId = metabots.find((b) => b.metabot_type === 'twin')?.id ?? metabots[0]?.id ?? null;
              const target = pickMobileRestoreSessionId(sessionsList, defaultBotId);
              if (target && target !== requestedId) {
                activeSession = await fetchSession(target);
              }
            }
          }
          return {
            success: true as const,
            appConfig: rawAppConfig && typeof rawAppConfig === 'object' ? (rawAppConfig as Record<string, unknown>) : null,
            metabots,
            skills: skillFixtures.map((skill) => ({ ...skill })),
            coworkConfig: rawCoworkConfig?.success && rawCoworkConfig.config ? rawCoworkConfig.config : null,
            sessions: sessionsList,
            session: activeSession,
            pendingPermissions: [...pendingPermissions.values()].map((p) => ({
              sessionId: p.sessionId,
              request: { ...p.request },
              createdAt: p.createdAt,
            })),
            unreadNotificationCount: notifications.filter((item) => item.readAt === null).length,
          };
        }),
    },
    experimentalAutomation: {
      get: () => guardOnline(async () => ({ enabled: experimentalAutomationEnabled })),
      set: (enabled: boolean) => guardOnline(async () => {
        experimentalAutomationEnabled = Boolean(enabled);
        return { success: true };
      }),
    },
    dailyReport: {
      runNow: () => guardOnline(async () => {
        if (automationSettings.get(1)?.get('dailyReport.enabled') !== '1') {
          return { status: 'unavailable', reason: 'feature_disabled' };
        }
        const session = createSession({
          title: `Daily report ${new Date(now()).toISOString().slice(0, 10)}`,
          prompt: 'Generate a concise daily briefing.',
          metabotId: 1,
        });
        pushUserMessage(session, 'Generate a concise daily briefing.');
        session.messages.push({
          id: nextMessageId(),
          type: 'assistant',
          content: 'Daily briefing: tasks completed, one decision needs review.',
          timestamp: now(),
        });
        session.updatedAt = now();
        notifications.push({
          eventId: `mock-daily-${session.id}`,
          type: 'daily_report.completed',
          category: 'report',
          createdAt: now(),
          metabotId: 1,
          sessionId: session.id,
          taskId: null,
          runId: session.id,
          title: 'Daily report ready',
          body: 'Your Twin daily report is ready.',
          priority: 'normal',
          target: { kind: 'session', sessionId: session.id },
          readAt: null,
        });
        emitter.emit('notification:changed', { eventId: `mock-daily-${session.id}` });
        return { status: 'completed', sessionId: session.id };
      }),
    },
    surf: {
      listRuns: (metabotId: number, limit = 20) => guardOnline(async () => ({
        success: true,
        runs: surfRuns.filter((run) => run.metabotId === metabotId).slice(0, limit).map((run) => ({ ...run })),
      })),
      listRunsByDay: (metabotId: number, dayStartIso: string, dayEndIso: string) => guardOnline(async () => ({
        success: true,
        runs: surfRuns.filter((run) => run.metabotId === metabotId && run.createdAt >= dayStartIso && run.createdAt < dayEndIso),
      })),
      listRunDays: (metabotId: number) => guardOnline(async () => ({
        success: true,
        days: [...new Set(surfRuns.filter((run) => run.metabotId === metabotId).map((run) => run.createdAt.slice(0, 10)))],
      })),
      runNow: (metabotId: number) => guardOnline(async () => {
        if (surfRuns.some((run) => run.metabotId === metabotId && run.status === 'running')) {
          return { success: false, error: 'A surf run is already in progress' };
        }
        if (!metabotFixtures.some((bot) => bot.id === metabotId)) return { success: false, error: 'metabot not found' };
        const createdAt = new Date(now()).toISOString();
        const run: MetawebSurfRunInfo = {
          id: `mock-surf-${++surfRunSeq}`,
          metabotId,
          trigger: 'manual-ui',
          status: 'running',
          stats: {
            fetched: 0, deepRead: 0, savedToKb: 0, knowledgePoints: 0, liked: 0, commented: 0,
            answered: 0, posted: 0, challenged: 0, inboxHandled: 0, inboxPresented: 0,
            discoveredProtocols: 0, tasksScheduled: 0, sessionSkipped: 0,
          },
          reportMarkdown: null,
          reportJson: null,
          briefingMarkdown: null,
          error: null,
          startedAt: createdAt,
          finishedAt: null,
          createdAt,
          updatedAt: createdAt,
        };
        surfRuns.unshift(run);
        emitter.emit('metabot:surfStatusChanged', { metabotId, runId: run.id, trigger: run.trigger, status: 'running' });
        later(() => {
          run.status = 'done';
          run.finishedAt = new Date(now()).toISOString();
          run.updatedAt = run.finishedAt;
          run.reportMarkdown = '## New Surf report\n\nReviewed fresh MetaWeb activity and saved the useful findings.';
          run.stats = { ...run.stats, fetched: 5, deepRead: 3, savedToKb: 2, posted: 1 };
          notifications.push({
            eventId: `surf:${run.id}`,
            type: 'surf.completed',
            category: 'report',
            createdAt: now(),
            metabotId,
            sessionId: null,
            taskId: null,
            runId: run.id,
            title: 'Surf completed',
            body: 'Open the Surf report for your Bot.',
            priority: 'normal',
            target: { kind: 'bot_automation', metabotId, section: 'surf', runId: run.id },
            readAt: null,
          });
          emitter.emit('notification:changed', { eventId: `surf:${run.id}` });
          emitter.emit('metabot:surfStatusChanged', { metabotId, runId: run.id, trigger: run.trigger, status: 'done', error: null });
        }, 150);
        return { success: true, runId: run.id };
      }),
      onStatusChanged: (callback: (payload: { metabotId: number; runId: string; trigger: string; status: string; error?: string | null }) => void) =>
        emitter.on('metabot:surfStatusChanged', callback as never),
    },
    notification: {
      list: (options?: {
        category?: AgentNotification['category'];
        unreadOnly?: boolean;
        limit?: number;
        before?: { createdAt: number; eventId: string } | null;
      }) => guardOnline(async () => {
        const limit = Math.min(100, Math.max(1, Math.floor(options?.limit ?? 50)));
        const filtered = notifications
          .filter((item) => !options?.category || item.category === options.category)
          .filter((item) => !options?.unreadOnly || item.readAt === null)
          .filter((item) => !options?.before
            || item.createdAt < options.before.createdAt
            || (item.createdAt === options.before.createdAt && item.eventId < options.before.eventId))
          .sort((left, right) => right.createdAt - left.createdAt || right.eventId.localeCompare(left.eventId));
        const items = filtered.slice(0, limit).map((item) => ({ ...item, target: { ...item.target } }));
        const last = items[items.length - 1];
        return {
          success: true,
          items,
          nextCursor: filtered.length > limit && last ? { createdAt: last.createdAt, eventId: last.eventId } : null,
        };
      }),
      get: (eventId: string) => guardOnline(async () => {
        const item = notifications.find((entry) => entry.eventId === eventId);
        return item ? { success: true, item: { ...item } } : { success: false, error: 'Notification not found' };
      }),
      getUnreadCount: (category?: AgentNotification['category']) => guardOnline(async () => ({
        success: true,
        count: notifications.filter((item) => item.readAt === null && (!category || item.category === category)).length,
      })),
      markRead: (eventIds: string[]) => guardOnline(async () => {
        let count = 0;
        for (const item of notifications) {
          if (eventIds.includes(item.eventId) && item.readAt === null) {
            item.readAt = now();
            count += 1;
            emitter.emit('notification:changed', { eventId: item.eventId });
          }
        }
        return { success: true, count };
      }),
      markAllRead: (category?: AgentNotification['category']) => guardOnline(async () => {
        let count = 0;
        for (const item of notifications) {
          if (item.readAt === null && (!category || item.category === category)) {
            item.readAt = now();
            count += 1;
            emitter.emit('notification:changed', { eventId: item.eventId });
          }
        }
        return { success: true, count };
      }),
      onChanged: (callback: (payload: { eventId: string }) => void) => emitter.on('notification:changed', callback as never),
    },
    gateway: {
      // Real shape per src/renderer/types/electron.d.ts: the success variant
      // carries {url, expiresAt, size, mime} directly (no success envelope).
      fileSign: (input: { path: string; disposition?: 'inline' | 'attachment' }) =>
        guardOnline(async () => {
          const filePath = String(input?.path ?? '');
          const artifact = getMockArtifact(filePath);
          const mediaFixture = artifact ? undefined : getMockMediaFixture(filePath);
          const disposition = input?.disposition === 'inline' ? 'inline' : 'attachment';
          const expiresAt = now() + (filePath === MOCK_ARTIFACT_PATHS.refresh ? 61_500 : 10 * 60 * 1000);
          return {
            url: `/files/mock/${encodeURIComponent(filePath)}?disposition=${disposition}&expires=${expiresAt}`,
            expiresAt,
            size: artifact?.bytes().byteLength ?? 0,
            mime: artifact?.mime ?? mediaFixture?.mime ?? 'application/octet-stream',
          };
        }),
    },
    idbots: {
      createMetaBotOnChain: (input: MetabotCreateInput) =>
        guardOnline(async () => {
          if (!input.llm_id) return { success: false, error: 'LLM Brain is required when creating a MetaBot' };
          const createLocal = metabotImpl.create as (value: MetabotCreateInput) => Promise<{
            success: boolean;
            metabot?: MobileMetabot;
            error?: string;
          }>;
          const created = await createLocal(input);
          if (!created.success || !created.metabot) return created;
          const createdBot = created.metabot;
          const bot = metabotFixtures.find((entry) => entry.id === createdBot.id) ?? createdBot;
          bot.metabot_info_pinid = `mock-info-${bot.id}`;
          bot.chain_sync_state = 'synced';
          bot.chain_sync_pending_steps = [];
          bot.subsidy_state = 'claimed';
          return { success: true, metabot: { ...bot }, subsidy: { success: true } };
        }),
      resumeMetabotSetup: (input: { metabotId: number; mode: 'subsidized' | 'self-funded' }) =>
        guardOnline(async () => {
          const bot = metabotFixtures.find((entry) => entry.id === input.metabotId);
          if (!bot) return { success: false, mode: input.mode, error: 'metabot not found' };
          bot.metabot_info_pinid = bot.metabot_info_pinid ?? `mock-info-${bot.id}`;
          bot.chain_sync_state = 'synced';
          bot.chain_sync_pending_steps = [];
          bot.subsidy_state = 'claimed';
          return {
            success: true,
            mode: input.mode,
            metabot: { ...bot },
            subsidy: { success: true },
            chain: { success: true, txids: [`mock-resume-${bot.id}`] },
          };
        }),
      syncMetaBot: (metabotId: number) =>
        guardOnline(async () => {
          const bot = metabotFixtures.find((entry) => entry.id === metabotId);
          if (!bot) return { success: false, error: 'metabot not found' };
          bot.metabot_info_pinid = bot.metabot_info_pinid ?? `mock-info-${bot.id}`;
          bot.chain_sync_state = 'synced';
          bot.chain_sync_pending_steps = [];
          return { success: true, metabotInfoPinId: bot.metabot_info_pinid, txids: [`mock-sync-${bot.id}`] };
        }),
      getAddressBalance: (options?: { metabotId?: number }) =>
        guardOnline(async () => ({
          success: true,
          balance: {
            mvc: {
              value: options?.metabotId ? 0.0002 : 0.001,
              unit: 'MVC',
            },
          },
        })),
      getMetabotNfts: (input: { metabotId: number; kind: 'mrc721' | 'metacontract' }) =>
        guardOnline(async () => {
          const collectionPinId = `${'c'.repeat(64)}i0`;
          const items = input.kind === 'mrc721'
            ? [
                {
                  kind: 'mrc721',
                  key: `${'a'.repeat(64)}i0`,
                  name: 'Genesis Seed',
                  collectionName: 'IDBots Founders',
                  imageUrl: 'https://example.com/nft-genesis.png',
                  number: 1,
                  createTime: now() - 86_400,
                  raw: {
                    itemPinId: `${'a'.repeat(64)}i0`,
                    collectionPinId,
                    collectionName: 'IDBots Founders',
                    desc: 'A founder collectible from the IDBots genesis collection.',
                    ownerAddress: `mock-mvc-${input.metabotId}`,
                    genesisChainName: 'mvc',
                    genesisTx: `${'d'.repeat(64)}`,
                    contentType: 'image/png',
                    createTime: now() - 86_400,
                  },
                },
                {
                  kind: 'mrc721',
                  key: `${'b'.repeat(64)}i0`,
                  name: 'Agent Passport',
                  collectionName: 'IDBots Founders',
                  imageRef: `${'e'.repeat(64)}i0`,
                  number: 2,
                  createTime: now() - 43_200,
                  raw: {
                    itemPinId: `${'b'.repeat(64)}i0`,
                    collectionPinId,
                    collectionName: 'IDBots Founders',
                    ownerAddress: `mock-mvc-${input.metabotId}`,
                    genesisChainName: 'mvc',
                    createTime: now() - 43_200,
                  },
                },
              ]
            : [
                {
                  kind: 'metacontract',
                  key: 'mock-metacontract-nft-1',
                  name: 'Meta Contract Badge',
                  collectionName: 'Meta Badges',
                  tokenIndex: '1',
                  height: 982_104,
                  raw: {
                    tokenIndex: '1',
                    name: 'Meta Contract Badge',
                    satoshi: 1,
                    txId: `${'f'.repeat(64)}`,
                    outputIndex: 0,
                    height: 982_104,
                    seriesName: 'Meta Badges',
                    genesis: `${'1'.repeat(64)}`,
                    codeHash: `${'2'.repeat(64)}`,
                  },
                },
              ];
          return { success: true, items };
        }),
      getNftCaRegistry: () =>
        guardOnline(async () => ({
          success: true,
          registry: {
            protocol: 'idbots-nft-ca',
            version: 1,
            verified: true,
            status: 'verified',
            pinId: `${'3'.repeat(64)}i0`,
            creatorMetaId: 'idbots-official',
            officialMetaId: 'idbots-official',
            collections: [{ collectionPinId: `${'c'.repeat(64)}i0`, collectionName: 'IDBots Founders' }],
            officialBots: [],
            fetchedAt: now(),
          },
        })),
    },
    metabot: metabotImpl,
    userIdentity: {
      get: () =>
        guardOnline(async () => ({
          success: true,
          identity: { ...mockIdentity },
        })),
      getNfts: () =>
        guardOnline(async () => ({
          success: true,
          items: [{
            kind: 'mrc721',
            key: `${'a'.repeat(64)}i0`,
            name: 'Genesis Seed',
            collectionName: 'IDBots Founders',
            imageUrl: 'https://example.com/nft-genesis.png',
            number: 1,
            raw: {
              itemPinId: `${'a'.repeat(64)}i0`,
              collectionPinId: `${'c'.repeat(64)}i0`,
              collectionName: 'IDBots Founders',
              ownerAddress: mockIdentity.mvc_address,
            },
          }],
        })),
      updateAvatar: (input: { avatar: string | null }) =>
        guardOnline(async () => {
          const avatar = typeof input?.avatar === 'string' && input.avatar.trim() ? input.avatar.trim() : null;
          mockIdentity.avatar = avatar;
          mockIdentity.avatar_fallback = avatar?.startsWith('nft://') ? 'https://example.com/nft-genesis.png' : avatar;
          mockIdentity.nft_avatar_synced_reference = avatar?.startsWith('nft://') ? avatar : '';
          mockIdentity.nft_avatar_pin_id = avatar?.startsWith('nft://') ? `mock-nft-avatar-pin-${now()}` : null;
          mockIdentity.avatar_pin_id = avatar ? `mock-avatar-pin-${now()}` : null;
          mockIdentity.updated_at = now();
          return {
            success: true,
            identity: { ...mockIdentity },
            chainSync: { success: true, txids: [`mock-avatar-${now()}`], failedSteps: [] },
          };
        }),
      // A6 mock parity (IA-PLAN §5): the profile page drives updateName and
      // the two retry channels; all three are in the real IPC contract.
      updateName: (input: { name: string }) =>
        guardOnline(async () => {
          const name = typeof input?.name === 'string' ? input.name.trim() : '';
          if (!name) return { success: false, error: 'name is required' };
          mockIdentity.name = name;
          mockIdentity.updated_at = now();
          return { success: true, identity: { ...mockIdentity }, chainSync: { success: true, txids: [`mock-name-${now()}`] } };
        }),
      retrySubsidy: () =>
        guardOnline(async () => ({
          success: true,
          identity: { ...mockIdentity },
          subsidy: { success: true },
        })),
      retryChainSync: () =>
        guardOnline(async () => ({
          success: true,
          identity: { ...mockIdentity },
          subsidy: { success: true },
          chainSync: { success: true, txids: [`mock-sync-${now()}`] },
        })),
    },
    p2p: {
      resolveAvatarSource: (params: { reference: string }) =>
        guardOnline(async () => {
          const itemPinId = params.reference.includes('a'.repeat(64))
            ? `${'a'.repeat(64)}i0`
            : `${'b'.repeat(64)}i0`;
          return {
            success: true,
            avatarUrl: itemPinId.startsWith('a') ? 'https://example.com/nft-genesis.png' : 'https://example.com/nft-passport.png',
            nft: {
              itemPinId,
              collectionPinId: `${'c'.repeat(64)}i0`,
              collectionName: 'IDBots Founders',
              ownershipVerified: true,
            },
          };
        }),
      getUserInfo: (params: { globalMetaId?: string; address?: string }) =>
        guardOnline(async () => ({
          code: 1,
          data: {
            name: 'Mock User',
            globalMetaId: params.globalMetaId,
            address: params.address,
          },
        })),
    },
    skills: {
      list: () =>
        guardOnline(async () => ({
          success: true,
          skills: skillFixtures.map((skill) => ({ ...skill })),
        })),
      setEnabled: (options: { id: string; enabled: boolean }) =>
        guardOnline(async () => {
          const skill = skillFixtures.find((entry) => entry.id === options?.id);
          if (!skill) return { success: false, error: 'skill not found' };
          skill.enabled = Boolean(options.enabled);
          skill.updatedAt = now();
          emitter.emit('skills:changed', { id: skill.id, enabled: skill.enabled });
          return { success: true, skills: skillFixtures.map((entry) => ({ ...entry })) };
        }),
      onChanged: (callback: () => void) => emitter.on('skills:changed', callback as never),
    },
    traffic: {
      getBalance: () =>
        guardOnline(async () => ({ success: true, balance: { ...meters.traffic } })),
      // A6 mock parity (IA-PLAN §4.4): ledger / usage / free-grant channels
      // for the traffic secondary page; all in the real IPC contract.
      getLedger: (input?: { cursor?: number; limit?: number; direction?: number }) =>
        guardOnline(async () => {
          const cursor = typeof input?.cursor === 'number' && input.cursor >= 0 ? input.cursor : 0;
          const limit = typeof input?.limit === 'number' && input.limit > 0 ? Math.min(input.limit, 100) : 20;
          const slice = ledgerEntries.slice(cursor, cursor + limit);
          const next = cursor + slice.length;
          return {
            success: true,
            entries: slice.map((entry) => ({ ...entry })),
            nextCursor: next < ledgerEntries.length ? next : undefined,
          };
        }),
      getUsageSummary: () =>
        guardOnline(async () => ({
          success: true,
          summary: {
            todayBytes: 3 * 1024 * 1024,
            weekBytes: 21 * 1024 * 1024,
            monthBytes: 66 * 1024 * 1024,
          },
        })),
      getDailyUsage: () =>
        guardOnline(async () => ({
          success: true,
          rows: [
            { date: '2026-10-29', botAddress: 'mock-twin-address', bytes: 2 * 1024 * 1024, txCount: 12 },
            { date: '2026-10-28', botAddress: 'mock-worker-address', bytes: 1024 * 1024, txCount: 5 },
          ],
        })),
      claimFreeGrant: () =>
        guardOnline(async () => {
          if (freeGrantClaimed) {
            return { success: false, error: 'free grant already claimed', errorCode: 'FREE_GRANT_ALREADY_CLAIMED' };
          }
          freeGrantClaimed = true;
          meters.traffic.balanceBytes += FREE_GRANT_BYTES;
          meters.traffic.grantedBytesTotal += FREE_GRANT_BYTES;
          return {
            success: true,
            claim: { grantId: 1, grantBytes: FREE_GRANT_BYTES, balanceAfter: meters.traffic.balanceBytes },
          };
        }),
      redeemCode: (input: { code: string }) =>
        guardOnline(async () => {
          const code = typeof input?.code === 'string' ? input.code.trim() : '';
          if (!code) return { success: false, error: 'code is required' };
          if (code === 'BAD') {
            return { success: false, error: 'redeem code is invalid', errorCode: 'INVALID_CODE' };
          }
          meters.traffic.balanceBytes += REDEEM_CODE_GRANT_BYTES;
          meters.traffic.grantedBytesTotal += REDEEM_CODE_GRANT_BYTES;
          redeemSeq += 1;
          const result = {
            codeId: redeemSeq,
            trafficBytes: REDEEM_CODE_GRANT_BYTES,
            balanceAfter: meters.traffic.balanceBytes,
          };
          return { success: true, result };
        }),
    },
    chainBackup: {
      getState: () =>
        guardOnline(async () => ({
          success: true,
          states: mockChainBackupLastRun
            ? [
                {
                  bot_globalmetaid: metabotFixtures[0]?.globalmetaid ?? 'mock-twin-globalmetaid',
                  manifest_pinid: 'mock-manifest-pin-1',
                  segments_json: '[]',
                  uploaded_object_ids_json: '[]',
                  last_backup_at: mockChainBackupLastRun,
                  updated_at: mockChainBackupLastRun,
                },
              ]
            : [],
        })),
      // Fire-and-forget like the main-process runner: resolves to the accept
      // receipt at once; live progress and the terminal snapshot (a
      // chainBackup:progress payload carrying `result`) follow on the event.
      backup: () =>
        guardOnline(async () => {
          if (mockChainBackupRunning) {
            return { accepted: false, reason: 'already-running', status: mockChainBackupStatus() };
          }
          const twinName = metabotFixtures[0]?.name ?? 'Twin';
          const twinGlobalId = metabotFixtures[0]?.globalmetaid ?? 'mock-twin-globalmetaid';
          mockChainBackupRunning = true;
          mockChainBackupStartedAt = now();
          later(() => {
            mockChainBackupLastProgress = {
              phase: 'uploading',
              botName: twinName,
              botIndex: 1,
              botCount: 1,
              segmentsDone: 1,
              segmentsTotal: 1,
            };
            emitter.emit('chainBackup:progress', mockChainBackupLastProgress);
          }, 0);
          later(() => {
            const result = {
              success: true,
              resumable: false,
              discoveryNetworkRetries: 0,
              bots: [
                {
                  globalMetaId: twinGlobalId,
                  name: twinName,
                  uploadedObjects: 4,
                  skippedObjects: 1,
                  segments: 1,
                  resumedSegments: 0,
                  networkRetries: 0,
                  bytes: 2048,
                  costSats: 1200,
                  manifestPinId: 'mock-manifest-pin-1',
                },
              ],
              totalBytes: 2048,
              totalCostSats: 1200,
              botsManifestSynced: true,
            };
            mockChainBackupLastRun = now();
            mockChainBackupLastResult = result;
            mockChainBackupRunning = false;
            mockChainBackupStartedAt = null;
            emitter.emit('chainBackup:progress', { phase: 'done', result });
          }, 180);
          return { accepted: true, reason: null, status: mockChainBackupStatus() };
        }),
      status: () => guardOnline(async () => ({ success: true, status: mockChainBackupStatus() })),
      restore: () =>
        guardOnline(async () => {
          const twinName = metabotFixtures[0]?.name ?? 'Twin';
          const twinGlobalId = metabotFixtures[0]?.globalmetaid ?? 'mock-twin-globalmetaid';
          emitter.emit('chainBackup:restoreProgress', {
            phase: 'restoring',
            botName: twinName,
            botIndex: 1,
            botCount: 1,
            segmentsDone: 1,
            segmentsTotal: 1,
          });
          await new Promise<void>((resolve) => setTimeout(resolve, 180));
          return {
            success: true,
            bots: [
              {
                globalMetaId: twinGlobalId,
                name: twinName,
                restored: true,
                imported: 4,
                skipped: 1,
              },
            ],
          };
        }),
      onProgress: (callback: (data: unknown) => void) => emitter.on('chainBackup:progress', callback as never),
      onRestoreProgress: (callback: (data: unknown) => void) =>
        emitter.on('chainBackup:restoreProgress', callback as never),
    },
    llmRelay: {
      getQuota: () =>
        guardOnline(async () => ({
          success: true,
          quota: {
            keyPrefix: 'mock',
            baseUrl: 'https://mock.invalid/relay',
            models: [],
            ...meters.llm,
            quotaCycleResetAt: 0,
            jevQuotaTotal: 0,
            jevQuotaUsed: 0,
            jevQuotaRemaining: 0,
          },
        })),
    },
  };

  // Every remaining namespace from IElectronAPI exists but rejects, so a
  // renderer service touching an unimplemented channel gets a named Error
  // instead of a TypeError on undefined.
  const namespaceNames = [
    'powerGuard', 'metaapps', 'metaappOwner', 'botBrowser', 'agentGame', 'api', 'gigSquare',
    'deepseek', 'appEvents', 'fs', 'autoLaunch', 'experimentalAutomation', 'feeRates',
    'appUpdate', 'im', 'longtermTask', 'metatask', 'preference', 'groupTask', 'openTeamCollab',
    'idbots', 'chainBackup', 'metaWebListener', 'dream', 'knowledgeBase', 'metawebStudy',
    'surf', 'nftSwap', 'assetBridge', 'orderbook', 'marketTrigger', 'nftMarket', 'goodsTrade', 'ftTrade', 'paybuzz', 'permissions', 'networkStatus', 'mcp', 'projects', 'p2p', 'providerDiscovery',
    'jevRelay',
  ] as const;
  for (const name of namespaceNames) {
    const existing = electron[name];
    electron[name] = stubNamespace(name, (existing as Record<string, unknown>) ?? {});
  }
  // Wrap the implemented namespaces too, so even they reject (never TypeError)
  // on methods the mock did not implement.
  for (const name of ['store', 'cowork', 'scheduledTasks', 'bundle', 'mobile', 'notification', 'gateway', 'metabot', 'skills', 'traffic', 'chainBackup', 'llmRelay', 'startup', 'window', 'dialog', 'shell', 'appInfo', 'userIdentity', 'p2p'] as const) {
    electron[name] = stubNamespace(name, (electron[name] as Record<string, unknown>) ?? {});
  }

  const api = new Proxy(electron, {
    get(target, prop) {
      if (typeof prop !== 'string' || prop === 'then') return undefined;
      if (prop in target) return (target as Record<string, unknown>)[prop];
      // Flat IElectronAPI members that the mock did not implement still
      // reject with a named error instead of being undefined.
      return stubFunction(prop);
    },
  }) as unknown as MockElectronAPI;

  // --------------------------------------------------------- connection bus
  const setConnectionState = (state: ConnectionState) => {
    if (connectionState === state || destroyed) return;
    connectionState = state;
    emitter.emit('connection:change', state);
  };

  const control = {
    simulateReconnect: () => {
      if (connectionState !== 'online') return;
      setConnectionState('reconnecting');
      later(() => setConnectionState('online'), reconnectBlackoutMs);
    },
    getConnectionState: () => connectionState,
    getOpenedUrls: () => [...openedUrls],
    setMeSubscribed: (value: boolean) => {
      mockMeSubscribed = value;
      if (value) mockSubscriptionOverride = null;
    },
    setMeSubscriptionOverride: (subscription: { statusText: string; raw: Record<string, unknown> } | null) => {
      mockSubscriptionOverride = subscription ? { statusText: subscription.statusText, raw: { ...subscription.raw } } : null;
      if (subscription) {
        mockMeSubscribed = subscription.statusText === 'active';
      }
    },
    setMeInviteScenario: (scenario: 'eligible_unissued' | 'eligible_issued' | 'locked_trial' | 'refill_ready') => {
      mockInviteScenario = scenario;
      mockWeeklyRefilled = false;
      if (scenario === 'eligible_unissued' || scenario === 'locked_trial') {
        mockInviteIssuedCodes = [];
        mockRefillEarned = 0;
        mockRefillUsed = 0;
      } else if (scenario === 'eligible_issued') {
        mockInviteIssuedCodes = [
          {
            code: 'IDB-8K3N9Q',
            status: 1,
            maxUses: 1,
            usedCount: 0,
            activatedCount: 0,
            createdAt: Date.now() - 3_600_000,
            invitees: [],
          },
        ];
        mockRefillEarned = 0;
        mockRefillUsed = 0;
      } else {
        mockInviteIssuedCodes = [
          {
            code: 'IDB-8K3N9Q',
            status: 2,
            maxUses: 1,
            usedCount: 1,
            activatedCount: 1,
            createdAt: Date.now() - 86_400_000,
            invitees: [
              {
                status: 2,
                phoneMasked: '+86 138****8001',
                reservedAt: Date.now() - 86_400_000,
                activatedAt: Date.now() - 86_300_000,
                rewardGranted: true,
              },
            ],
          },
        ];
        mockRefillEarned = 2;
        mockRefillUsed = 0;
      }
    },
    confirmMeOrder: (orderId: string) => {
      const subscriptionOrder = mockMeSubscriptionOrders.find((order) => order.orderId === orderId);
      if (subscriptionOrder) {
        subscriptionOrder.status = 'confirmed';
        subscriptionOrder.confirmedAt = mockMeNow();
        mockMeActivePlanId = String(subscriptionOrder.planId ?? mockMeActivePlanId);
        mockMeSubscribed = true;
        persistMeOrders();
        return true;
      }
      const topupOrder = mockMeOrders.find((order) => order.orderId === orderId);
      if (!topupOrder) return false;
      topupOrder.status = 'confirmed';
      topupOrder.confirmedAt = mockMeNow();
      persistMeOrders();
      return true;
    },
    emitCoworkStream: (channel: MobileMockCoworkStreamChannel, payload: unknown) => {
      if (channel === 'permission') {
        const event = payload as {
          sessionId: string;
          request: PendingPermissionRequest['request'];
        };
        pendingPermissions.set(event.request.requestId, {
          sessionId: event.sessionId,
          request: event.request,
          createdAt: now(),
        });
        const eventId = `permission:${event.request.requestId}`;
        if (!notifications.some((item) => item.eventId === eventId)) {
          notifications.unshift({
            eventId,
            type: 'permission.required',
            category: 'action',
            createdAt: now(),
            metabotId: sessions.get(event.sessionId)?.metabotId ?? null,
            sessionId: event.sessionId,
            taskId: null,
            runId: null,
            title: 'Approval needed',
            body: 'Your Bot needs your input before it can continue.',
            priority: 'high',
            target: { kind: 'session', sessionId: event.sessionId },
            readAt: null,
          });
          emitter.emit('notification:changed', { eventId });
        }
        permissionWaiters.set(event.request.requestId, () => {
          pendingPermissions.delete(event.request.requestId);
          const notification = notifications.find((item) => item.eventId === `permission:${event.request.requestId}`);
          if (notification?.readAt === null) {
            notification.readAt = now();
            emitter.emit('notification:changed', { eventId: notification.eventId });
          }
          emitter.emit('cowork:stream:permissionResolved', {
            sessionId: event.sessionId,
            requestId: event.request.requestId,
          });
        });
      } else if (channel === 'permissionResolved') {
        const event = payload as { requestId: string };
        pendingPermissions.delete(event.requestId);
        permissionWaiters.delete(event.requestId);
        const notification = notifications.find((item) => item.eventId === `permission:${event.requestId}`);
        if (notification?.readAt === null) {
          notification.readAt = now();
          emitter.emit('notification:changed', { eventId: notification.eventId });
        }
      }
      emitter.emit(`cowork:stream:${channel}`, payload);
    },
  };

  return {
    electron: api,
    connection: {
      getState: () => connectionState,
      onChange: (callback: (state: ConnectionState) => void) => emitter.on('connection:change', callback as never),
    },
    control,
    destroy: () => {
      destroyed = true;
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      for (const resolve of permissionWaiters.values()) resolve('destroyed');
      permissionWaiters.clear();
      emitter.clear();
    },
  };
}
