import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { CoworkMessage, CoworkSession } from '../coworkStore';
import type { BotBrowserProjectionInput, BotBrowserProjectionOutcome } from './botBrowserProjectionService';
import type { StudioLiveStageSettings } from './studioLiveStageSettings';
import { OrderbookTurnTracker, orderbookApprovalTool } from './orderbookTurn';
import { studioStageForDisplay, applyLiveStageSpeech, completedTurnLabel, completeLiveStage, orderbookLiveStage, createLiveStageState, buildLiveStageInteraction, dismissLiveStageInteraction, isLiveStageInternalTrigger, isLiveStageWorkerReport, liveStageError, presentLiveStageInteraction, reduceLiveStageMessage, reportReadyLiveStage, resolveLiveStagePlace, waitingLiveStage, type LiveStageCollaboratingWorker, type LiveStageGroupThread, type LiveStageInteraction, type LiveStagePeerThread, type LiveStageState, type LiveStageTaskHud } from './studioLiveStageModel';
import { describeStudioTurnError } from '../shared/studioTurnErrorCopy';
import type { StudioOpenDelegation } from './studioOpenDelegations';
import { isLiveStagePageUri, materializeLiveStageEntry, stageAssetFor, type LiveStageEntry } from './studioLiveStageEntry';
import { previewMetaappUriForPath } from '../libs/localPreviewUri';
import { browserUriMatchesPrefix } from '../shared/browserUriMatch';
import { resolveStudioLiveStageTemplate, STUDIO_LIVE_STAGE_OFFICIAL_TEMPLATE_ID, type StudioLiveStageTemplateResolution } from './studioLiveStageTemplateRegistry';
import { directLiveStageScene } from './studioLiveStageDirector';

const MAX_DIRECTOR_CALLS_PER_TURN = 1;
const MAX_DIRECTOR_CONSECUTIVE_FAILURES = 2;
const DIRECTOR_COALESCE_MS = 900;
const INTERACTION_POLL_MS = 400;
/** Patch delivery retries after a transient frame/page failure. */
const PATCH_RETRY_BACKOFF_MS = [200, 400, 800, 1600, 3000, 5000] as const;
/** Stage re-projections allowed per run when the page cannot be reached. */
const MAX_STAGE_SELF_HEALS = 2;
/** Re-check open delegations once a minute while the stage waits on workers. */
const DELEGATION_RECHECK_MS = 60_000;
/** Minimum gap between speech-streaming patches. */
const SPEECH_PATCH_THROTTLE_MS = 600;
/** Disk-snapshot flush debounce. Speech streaming commits a stage state
 *  every ~600ms; writing the whole multi-session snapshot synchronously on
 *  the main process at that rate (writeFileSync + rename of a multi-hundred-
 *  KB file) is a real jank source on slow/AV-scanned disks. The in-memory
 *  map is always current — only the DISK write is debounced: at most one
 *  write per window, flushed synchronously on dispose. */
const STAGE_SNAPSHOT_FLUSH_DEBOUNCE_MS = 2_000;
/** Failure reasons worth retrying against the same tab before self-healing. */
const RETRYABLE_PATCH_REASONS = new Set(['not-ready', 'frame-not-found', 'tab-not-found']);
/** Backoff between stage-tab lookup attempts and projection retries. */
const PROJECTION_RETRY_BACKOFF_MS = [1000, 2000] as const;
/** Failure reasons that mean the page belongs to another session/protocol. */
const SELF_HEAL_PATCH_REASONS = new Set(['session-mismatch', 'protocol']);
/** Families the Director may restyle; terminal and owner-facing scenes are off limits. */
const DIRECTOR_FAMILIES = new Set([
  'local-recall', 'web2-research', 'metaweb-research', 'making',
  'delegation', 'verification', 'browser-action',
  'local-run', 'local-read', 'desktop-control', 'web-read',
  'chain-write', 'chain-transfer',
]);

const stageText = (language: 'zh' | 'en', zh: string, en: string): string => language === 'zh' ? zh : en;

type MetabotLiveStageIdentity = {
  name?: string | null;
  avatar?: string | null;
  avatar_fallback?: string | null;
  llm_id?: string | null;
  llm_provider?: string | null;
  fallback_llm_id?: string | null;
  fallback_llm_provider?: string | null;
};

type WorkerIdentity = {
  name?: string;
  avatar?: string;
  rawAvatarRef?: string;
};

type LiveStageRun = {
  state: LiveStageState;
  /** Materialized persistent stage entry (shared per template content). */
  stagePath: string | null;
  stageUri: string;
  stageDir: string;
  tabId: number | null;
  reportProjected: boolean;
  queue: Promise<void>;
  seen: Set<string>;
  submissionId: string | null;
  /** Highest state revision confirmed on the stage page. */
  deliveredRevision: number;
  patchRetries: number;
  patchFailures: Record<string, number>;
  retryTimer: NodeJS.Timeout | null;
  selfHeals: number;
  /** A re-projection is already queued; concurrent failures share it. */
  healPending: boolean;
  /**
   * The stage tab was found showing a page the Twin or owner deliberately
   * opened (not a Live Stage). Patches keep failing there, so delivery is
   * parked: no retries, no self-heal — the next state change tries once more
   * and heals only if the tab is back on a stage page (or gone).
   */
  tabParked: boolean;
  /** Newest non-thinking assistant message id — the only id stream updates may touch. */
  latestSpeakingId: string | null;
  lastSpeechPatchAt: number;
  finished: boolean;
  errored: boolean;
  awaitingDelegation: boolean;
  delegationTimer: NodeJS.Timeout | null;
  delegationStartedAt: number | null;
  waitingSignature: string;
  directorCalls: number;
  directorSuccesses: number;
  directorConsecutiveFailures: number;
  directorTimer: NodeJS.Timeout | null;
  directorInFlight: boolean;
  directorDirty: boolean;
  directorGeneration: number;
  orderbook: OrderbookTurnTracker;
  /** Host-only request id to tool name. Never a permission token or a question. */
  orderbookApprovals: Map<string, string>;
  interactionTimer: NodeJS.Timeout | null;
  interactionInFlight: boolean;
  template: StudioLiveStageTemplateResolution;
  /** Most recent collaborating worker in this turn (survives intermediate speaking/bash beats). */
  lastWorker: WorkerIdentity | null;
  /** Async avatar refs already requested for this run. */
  pendingAvatarRefs: Set<string>;
  /** 10s companion-list refresh while peers/groups are present; null otherwise. */
  companionsTimer: NodeJS.Timeout | null;
  /** Stable JSON of the last committed companion block; refresh patches only on change. */
  companionsSignature: string;
  /** Per-run cache of the peer/group lister results (refreshed ≤ every 2.5s or on HUD refresh). */
  companionsCache: {
    peers?: { at: number; rows: LiveStagePeerThread[] };
    groups?: { at: number; rows: LiveStageGroupThread[] };
  } | null;
  /**
   * The next stage-role projection may adopt the renderer's prewarmed draft
   * tab unconditionally — set for a brand-new conversation's first run
   * (session:start path or ≤1 user message) until a projection lands.
   */
  draftClaimPending: boolean;
};

export type StudioLiveStageServiceDeps = {
  getSession(sessionId: string): CoworkSession | null;
  currentReportUri?(sessionId: string): string | null | undefined;
  lastOrderbookTurn?(sessionId: string): LiveStageState['orderbook'] | null;
  hasMultipleUserMessages?(sessionId: string): boolean;
  getMetabotById(id: number): MetabotLiveStageIdentity | null;
  getSettings(): StudioLiveStageSettings;
  getLanguage(): 'zh' | 'en';
  project(input: BotBrowserProjectionInput): Promise<BotBrowserProjectionOutcome>;
  /**
   * The session's bound 'stage'-role tab ({id, uri}), or null when none is
   * bound/alive. Resolves through the renderer's session-tab binding.
   */
  getStageTab?(sessionId: string): Promise<{ id: number; uri: string | null } | null>;
  /** Current URI of a browser tab; null when the tab no longer exists. */
  getTabUri?(tabId: number): Promise<string | null>;
  applyPatch(input: { tabId: number; state: LiveStageState }): Promise<void>;
  /** Root under which the persistent stage entry pages are materialized. */
  stageRoot?: string;
  assetRoot: string;
  fallbackAvatarDataUri: string;
  directScene?: typeof directLiveStageScene;
  now?: () => number;
  /** Open cross-session delegations for a session (orchestration store). */
  listOpenDelegations?(sessionId: string): StudioOpenDelegation[];
  /** Multi-worker directional collaboration snapshot (dispatch / working / return). */
  listCollaboratingWorkers?(sessionId: string): LiveStageCollaboratingWorker[];
  /** Live private (A2A) chat threads for the companion rail (≤4). */
  listActivePrivateChats?(sessionId: string): LiveStagePeerThread[];
  /** Live group-task threads for the companion rail (≤2). */
  listActiveGroupThreads?(sessionId: string): LiveStageGroupThread[];
  /** Peer identity (name/avatar) for a globalMetaId — fills a send-target row the lister missed. */
  resolvePeerIdentity?(globalMetaId: string): { name: string; avatar?: string; avatarRef?: string } | null;
  /** Group thread snapshot for a groupId — fills a post-target row the lister missed. */
  resolveGroupThread?(groupId: string, sessionId: string): LiveStageGroupThread | null;
  /** Live Managed Task Tree progress + Decision Queue count for the stage HUD. */
  getLiveTaskHud?(sessionId: string): LiveStageTaskHud | null;
  /** Pulls queued stage-card clicks over the patch frame channel. */
  drainInteractions?(tabId: number, sessionId?: string): Promise<unknown[]>;
  /** Resolves a pending permission in the cowork runner (main-side sink). */
  respondToPermission?(requestId: string, result: Record<string, unknown>): void;
  /** Mirrors a right-hand Live Stage AskUserQuestion answer into the left Studio chat panel so both surfaces stay unified. */
  onStageAskAnswered?(sessionId: string, summaryText: string): void;
  interactionPollMs?: number;
  /** Open-delegation recheck cadence while the stage waits on workers. */
  delegationRecheckMs?: number;
  /** Resolve and validate the template package; defaults to the built-in registry. */
  resolveTemplate?: () => StudioLiveStageTemplateResolution;
  /** Another stage (the first-run Genesis Stage) owns this session's projector. */
  isSessionClaimed?(sessionId: string): boolean;
  /** Resolves when the previous stage has played its outro (the handoff). */
  beforeProjection?(sessionId: string): Promise<void> | null;
  /**
   * Backoff between stage-tab lookup retries and projection retries inside
   * projectStage. Defaults to ~1s/2s; tests inject near-zero values.
   */
  projectionRetryBackoffMs?: readonly number[];
  /**
   * Activates the session's stage-role tab (renderer binding switch-tab,
   * background). Fired on a new human turn and on turn errors — never on
   * completion, worker waiting, or ordinary tool activity.
   */
  activateStageTab?(sessionId: string): void | Promise<void>;
  /** Map a non-renderable avatar reference (a built-in metafile://) to a data URI. */
  resolveAvatar?(avatar: unknown): string | undefined;
  /** Resolve a remote avatar reference (metafile:// or nft://) to a data/http URI. */
  resolveAvatarAsync?(avatar: unknown): Promise<string | undefined>;
  /** Optional custom persistence hooks for session Live Stage snapshots across app restarts. */
  loadPersistedState?(sessionId: string): LiveStageState | null;
  savePersistedState?(sessionId: string, state: LiveStageState): void;
  deletePersistedState?(sessionId: string): void;
};

const MAX_PERSISTED_STAGE_SESSIONS = 80;
const STEADY_PERSISTED_FAMILIES = new Set<LiveStageState['family']>([
  'complete',
  'report-ready',
  'problem',
  'waiting',
  'idle',
]);

export function createStudioLiveStageService(deps: StudioLiveStageServiceDeps) {
  const runs = new Map<string, LiveStageRun>();
  /** Sessions whose next run may claim the prewarmed draft (session:start). */
  const draftClaimRequested = new Set<string>();
  const now = deps.now ?? Date.now;
  let turnCounter = 0;
  let currentSettings = deps.getSettings();
  let diskSnapshotMap: Map<string, LiveStageState> | null = null;
  /**
   * The session the owner is actually looking at (showSession on reveal —
   * including the boot restore — or a human-origin message typed into it).
   * The stage page is ONE shared page per Bot, so a patch from any other
   * session overwrites what the owner sees (2026-11-20 串台 report: session
   * B's last resting screen surfaced in session A whenever a refresh
   * re-patched B's finished run). While a session is revealed, other
   * sessions' patches are HELD: their state stays current in memory (and on
   * the disk snapshot) and showSession re-delivers it on reveal. Null before
   * the first reveal keeps legacy behavior (deliver everything).
   */
  let revealedSessionId: string | null = null;

  const snapshotFilePath = (): string | null =>
    deps.stageRoot ? path.join(deps.stageRoot, 'session-states.json') : null;

  const ensureDiskSnapshotsLoaded = (): Map<string, LiveStageState> => {
    if (diskSnapshotMap) return diskSnapshotMap;
    diskSnapshotMap = new Map<string, LiveStageState>();
    const file = snapshotFilePath();
    if (!file) return diskSnapshotMap;
    try {
      if (!fs.existsSync(file)) return diskSnapshotMap;
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as {
        sessions?: Record<string, LiveStageState>;
      };
      if (parsed?.sessions && typeof parsed.sessions === 'object' && !Array.isArray(parsed.sessions)) {
        for (const [sid, state] of Object.entries(parsed.sessions)) {
          if (sid.trim() && state && typeof state === 'object' && typeof state.family === 'string') {
            diskSnapshotMap.set(sid.trim(), state);
          }
        }
      }
    } catch {
      // Corrupt or unreadable snapshot cache degrades cleanly to fresh reconstruction.
    }
    return diskSnapshotMap;
  };

  const flushDiskSnapshots = (): void => {
    const file = snapshotFilePath();
    if (!file || !diskSnapshotMap) return;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const sessionsObj: Record<string, LiveStageState> = {};
      for (const [sid, state] of diskSnapshotMap.entries()) {
        sessionsObj[sid] = state;
      }
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, sessions: sessionsObj }), 'utf8');
      fs.renameSync(tmp, file);
    } catch {
      // Snapshot persistence is best-effort and must never disrupt live turns.
    }
  };

  /** Debounced flush: fires at most once per debounce window after the first
   *  dirty mark (not reset by later marks — max latency is bounded, and the
   *  write always serializes the CURRENT map, so intermediate states are
   *  simply skipped). dispose() flushes synchronously. */
  let snapshotFlushTimer: ReturnType<typeof setTimeout> | null = null;
  const scheduleSnapshotFlush = (): void => {
    if (snapshotFlushTimer) return;
    snapshotFlushTimer = setTimeout(() => {
      snapshotFlushTimer = null;
      flushDiskSnapshots();
    }, STAGE_SNAPSHOT_FLUSH_DEBOUNCE_MS);
    snapshotFlushTimer.unref?.();
  };
  const cancelSnapshotFlush = (): void => {
    if (snapshotFlushTimer) {
      clearTimeout(snapshotFlushTimer);
      snapshotFlushTimer = null;
    }
  };
  /** Cancel any pending debounce and write NOW (removal / dispose paths). */
  const flushDiskSnapshotsNow = (): void => {
    cancelSnapshotFlush();
    flushDiskSnapshots();
  };

  const sanitizeSnapshotForStorage = (state: LiveStageState): LiveStageState => ({
    ...state,
    interaction: null,
    handoff: null,
    draft: undefined,
  });

  const persistSessionStageState = (sessionId: string, state: LiveStageState): void => {
    const sid = sessionId.trim();
    if (!sid || state.draft === true) return;
    const clean = sanitizeSnapshotForStorage(state);
    if (deps.savePersistedState) {
      try { deps.savePersistedState(sid, clean); } catch { /* ignore */ }
      return;
    }
    if (!deps.stageRoot) return;
    const map = ensureDiskSnapshotsLoaded();
    map.delete(sid);
    map.set(sid, clean);
    while (map.size > MAX_PERSISTED_STAGE_SESSIONS) {
      const oldest = map.keys().next();
      if (oldest.done) break;
      map.delete(oldest.value);
    }
    scheduleSnapshotFlush();
  };

  const loadPersistedSessionStageState = (sessionId: string): LiveStageState | null => {
    const sid = sessionId.trim();
    if (!sid) return null;
    if (deps.loadPersistedState) {
      try { return deps.loadPersistedState(sid); } catch { return null; }
    }
    if (!deps.stageRoot) return null;
    return ensureDiskSnapshotsLoaded().get(sid) ?? null;
  };

  const removePersistedSessionStageState = (sessionId: string): void => {
    const sid = sessionId.trim();
    if (!sid) return;
    if (deps.deletePersistedState) {
      try { deps.deletePersistedState(sid); } catch { /* ignore */ }
      return;
    }
    if (!deps.stageRoot) return;
    const map = ensureDiskSnapshotsLoaded();
    if (map.delete(sid)) {
      flushDiskSnapshotsNow();
    }
  };

  const brainFor = (session: CoworkSession) => {
    const metabot = session.metabotId == null ? null : deps.getMetabotById(session.metabotId);
    return {
      llmId: metabot?.llm_id ?? null,
      llmProvider: metabot?.llm_provider ?? null,
      fallbackLlmId: metabot?.fallback_llm_id ?? null,
      fallbackLlmProvider: metabot?.fallback_llm_provider ?? null,
    };
  };

  const resolvedAsyncAvatars = new Map<string, string>();
  const renderableAvatar = (avatar: unknown): string | undefined => typeof avatar === 'string' && /^(?:data:image\/|https?:\/\/)/i.test(avatar) ? avatar : undefined;
  const unresolvedAvatarRef = (avatar: unknown): string | undefined => {
    if (typeof avatar !== 'string') return undefined;
    const trimmed = avatar.trim();
    return /^(?:metafile|nft):\/\//i.test(trimmed) ? trimmed : undefined;
  };
  const safeOneAvatar = (avatar: unknown): string | undefined => {
    const direct = renderableAvatar(avatar) ?? renderableAvatar(deps.resolveAvatar?.(avatar));
    if (direct) return direct;
    const ref = unresolvedAvatarRef(avatar);
    return ref ? resolvedAsyncAvatars.get(ref) : undefined;
  };
  const safeAvatar = (avatar: unknown, fallback?: unknown): string | undefined =>
    safeOneAvatar(avatar) ?? safeOneAvatar(fallback);

  const avatarFor = (session: CoworkSession): string => {
    const metabot = session.metabotId == null ? null : deps.getMetabotById(session.metabotId);
    return safeAvatar(session.metabotAvatar ?? metabot?.avatar, metabot?.avatar_fallback) ?? deps.fallbackAvatarDataUri;
  };

  /**
   * Avatar reference safe to put in stage state: data-URI avatars become
   * stage-relative `avatars/<hash>.<ext>` files under the run's stage dir;
   * https URLs pass through. Without a materialized entry (no stageRoot)
   * the raw safe avatar is kept — patches cannot deliver anyway.
   */
  const stageAvatarFor = (run: LiveStageRun, avatar: unknown): string | undefined =>
    run.stageDir ? stageAssetFor(avatar, run.stageDir) : safeAvatar(avatar);

  const botNameFor = (session: CoworkSession): string => {
    const metabot = session.metabotId == null ? null : deps.getMetabotById(session.metabotId);
    return session.metabotName ?? metabot?.name ?? 'Twin';
  };

  const sessionWorkerIdentity = (targetSessionId: string): WorkerIdentity => {
    const sourceSession = deps.getSession(targetSessionId);
    if (!sourceSession) return {};
    const metabot = sourceSession.metabotId == null ? null : deps.getMetabotById(sourceSession.metabotId);
    const avatar = safeAvatar(sourceSession.metabotAvatar ?? metabot?.avatar, metabot?.avatar_fallback);
    const rawAvatarRef = avatar ? undefined : (unresolvedAvatarRef(metabot?.avatar) ?? unresolvedAvatarRef(sourceSession.metabotAvatar));
    return {
      name: botNameFor(sourceSession),
      ...(avatar ? { avatar } : {}),
      ...(rawAvatarRef ? { rawAvatarRef } : {}),
    };
  };

  const positiveInt = (value: unknown): number | null => {
    if (typeof value === 'number' && Number.isInteger(value) && value > 0) return value;
    if (typeof value === 'string' && value.trim()) {
      const parsed = Number(value.trim());
      if (Number.isInteger(parsed) && parsed > 0) return parsed;
    }
    return null;
  };

  const workerIdentityFor = (message: CoworkMessage): WorkerIdentity => {
    const metadata = message.metadata as {
      sourceSessionId?: unknown;
      toolInput?: { workerMetabotId?: unknown; targetSessionId?: unknown };
    } | undefined;
    if (typeof metadata?.sourceSessionId === 'string' && metadata.sourceSessionId.trim()) {
      const identity = sessionWorkerIdentity(metadata.sourceSessionId.trim());
      if (identity.name || identity.avatar) return identity;
    }
    const workerId = positiveInt(metadata?.toolInput?.workerMetabotId);
    if (workerId != null) {
      const worker = deps.getMetabotById(workerId);
      const avatar = safeAvatar(worker?.avatar, worker?.avatar_fallback);
      const rawAvatarRef = avatar ? undefined : unresolvedAvatarRef(worker?.avatar);
      return {
        name: worker?.name?.trim().slice(0, 80) || undefined,
        ...(avatar ? { avatar } : {}),
        ...(rawAvatarRef ? { rawAvatarRef } : {}),
      };
    }
    if (typeof metadata?.toolInput?.targetSessionId === 'string' && metadata.toolInput.targetSessionId.trim()) {
      const identity = sessionWorkerIdentity(metadata.toolInput.targetSessionId.trim());
      if (identity.name || identity.avatar) return identity;
    }
    return {};
  };

  function enqueue(run: LiveStageRun, task: () => Promise<void>): void {
    run.queue = run.queue.then(task).catch((error) => {
      console.warn(`[StudioLiveStage] ${error instanceof Error ? error.message : String(error)}`);
    });
  }

  // Resolve and validate one template version at the start of each turn and
  // pin it there: a task never changes appearance halfway through.
  function resolveTurnTemplate(): StudioLiveStageTemplateResolution {
    const resolution = deps.resolveTemplate
      ? deps.resolveTemplate()
      : resolveStudioLiveStageTemplate({ assetRoot: deps.assetRoot });
    return resolution;
  }

  function templateAssetRoot(template: StudioLiveStageTemplateResolution): string {
    // The template resolved at turn start is pinned for the whole turn; a
    // fallback resolution keeps rendering from the raw built-in assets.
    return template.status === 'ok' ? template.template.assetRoot : deps.assetRoot;
  }

  function templateIdFor(template: StudioLiveStageTemplateResolution): string {
    return template.status === 'ok' ? template.template.templateId : STUDIO_LIVE_STAGE_OFFICIAL_TEMPLATE_ID;
  }

  /**
   * Materialize the persistent stage entry for a template resolution — once
   * per content hash under `stageRoot`, idempotent. Returns null when no
   * stageRoot is configured (tests / degraded hosts keep working without
   * stage projection).
   */
  function entryForTemplate(template: StudioLiveStageTemplateResolution): LiveStageEntry | null {
    if (!deps.stageRoot) return null;
    return materializeLiveStageEntry({
      stageRoot: deps.stageRoot,
      templateId: templateIdFor(template),
      assetRoot: templateAssetRoot(template),
      fallbackAvatarDataUri: deps.fallbackAvatarDataUri,
    });
  }

  /**
   * Stage-entry URI a bound tab must already show for the "skip projection"
   * fast path. The preview URI may carry a query/hash suffix; the entry path
   * itself never does.
   */
  function uriMatchesEntry(candidate: string | null | undefined, entryUri: string): boolean {
    return browserUriMatchesPrefix(candidate, entryUri);
  }

  /** Stable JSON of the companion/HUD block — the refresh diff key. */
  function companionsSignatureFor(state: LiveStageState): string {
    return JSON.stringify({
      workers: state.activeWorkers ?? null,
      peers: state.activePeers ?? null,
      groups: state.activeGroups ?? null,
      taskHud: state.taskHud ?? null,
      place: state.place ?? null,
    });
  }

  /**
   * While a run's state carries peers or groups, refresh the companion rail
   * every 10s (chat activity arrives out-of-band); clear once both lists are
   * empty, the run finished, or the run is torn down. A finished run must not
   * keep a periodic patch source: its resting screen belongs to a past turn,
   * and every re-delivery would re-capture the shared per-Bot stage page
   * (2026-11-20 cross-session bleed).
   */
  function syncCompanionsTimer(run: LiveStageRun): void {
    const hasCompanions = !run.finished
      && ((run.state.activePeers?.length ?? 0) > 0 || (run.state.activeGroups?.length ?? 0) > 0);
    if (hasCompanions && !run.companionsTimer) {
      run.companionsTimer = setInterval(() => {
        try {
          refreshChiefOfStaffHud(run.state.sessionId);
        } catch (error) {
          console.warn(`[StudioLiveStage] companions refresh failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }, 10_000);
    } else if (!hasCompanions && run.companionsTimer) {
      clearInterval(run.companionsTimer);
      run.companionsTimer = null;
    }
  }

  // Commit a produced state: phaseStartedAt resets whenever the family
  // changes, except a 'waiting' reached while a delegation is in flight —
  // that clock measures from when the delegation started, not from now.
  /**
   * Run one avatar-bearing entry (worker, peer, group member) through the
   * stage avatar pipeline: renderable/data URI → stage asset; unresolved
   * `nft://`/`metafile://` refs kick the async resolver. `avatarRef` never
   * reaches the stage state.
   */
  function enrichAvatarEntry<T extends { avatar?: string; avatarRef?: string }>(
    run: LiveStageRun,
    entry: T,
    nameHint?: string,
  ): Omit<T, 'avatarRef'> & { avatar?: string } {
    const ref = unresolvedAvatarRef(entry.avatarRef ?? entry.avatar);
    if (ref && !resolvedAsyncAvatars.has(ref)) {
      resolveWorkerAvatarAsync(run, ref, nameHint);
    }
    const resolvedChain = ref ? resolvedAsyncAvatars.get(ref) : undefined;
    const safe = safeAvatar(resolvedChain ?? entry.avatar);
    const asset = safe ? stageAvatarFor(run, safe) : undefined;
    const { avatarRef: _omitRef, ...rest } = entry;
    return {
      ...rest,
      ...(asset ? { avatar: asset } : {}),
    };
  }

  const PEER_SEND_SYNTHESIZE_WINDOW_MS = 60_000;
  const PEER_DELIVERED_WINDOW_MS = 15_000;
  const GROUP_POSTING_WINDOW_MS = 6_000;
  const COMPANIONS_CACHE_MS = 2_500;
  const MAX_PEERS = 4;
  const MAX_GROUPS = 2;
  const MAX_GROUP_MEMBERS = 8;

  /**
   * Peer/group lister results are cached per run for 2.5s — the enrich runs
   * on every commit (including streaming speech) while the underlying store
   * reads stay bounded. refreshChiefOfStaffHud clears the cache first, so
   * the 10s timer and chat-persistence hooks always see fresh rows.
   */
  function listPeersCached(run: LiveStageRun): LiveStagePeerThread[] {
    if (!deps.listActivePrivateChats) return [];
    const nowMs = now();
    const cached = run.companionsCache?.peers;
    if (cached && nowMs - cached.at <= COMPANIONS_CACHE_MS) return cached.rows;
    let rows: LiveStagePeerThread[] = [];
    try {
      rows = deps.listActivePrivateChats(run.state.sessionId) ?? [];
    } catch {
      // Degrade gracefully when the peer lookup throws.
    }
    run.companionsCache = { ...run.companionsCache, peers: { at: nowMs, rows } };
    return rows;
  }

  function listGroupsCached(run: LiveStageRun): LiveStageGroupThread[] {
    if (!deps.listActiveGroupThreads) return [];
    const nowMs = now();
    const cached = run.companionsCache?.groups;
    if (cached && nowMs - cached.at <= COMPANIONS_CACHE_MS) return cached.rows;
    let rows: LiveStageGroupThread[] = [];
    try {
      rows = deps.listActiveGroupThreads(run.state.sessionId) ?? [];
    } catch {
      // Degrade gracefully when the group lookup throws.
    }
    run.companionsCache = { ...run.companionsCache, groups: { at: nowMs, rows } };
    return rows;
  }

  function enrichChiefOfStaffState(run: LiveStageRun, candidate: LiveStageState): LiveStageState {
    let activeWorkers = candidate.activeWorkers;
    let taskHud = candidate.taskHud;
    let activePeers = candidate.activePeers;
    let activeGroups = candidate.activeGroups;
    if (deps.listCollaboratingWorkers) {
      try {
        const rawWorkers = deps.listCollaboratingWorkers(run.state.sessionId) ?? [];
        activeWorkers = rawWorkers.filter(worker => worker.direction !== 'consolidating')
          .map(worker => enrichAvatarEntry(run, worker, worker.name));
      } catch {
        // Degrade gracefully when worker lookup throws.
      }
    }
    if (deps.getLiveTaskHud) {
      try {
        taskHud = deps.getLiveTaskHud(run.state.sessionId) ?? null;
      } catch {
        // Degrade gracefully when task HUD lookup throws.
      }
    }
    const nowMs = now();
    const language = run.state.language ?? 'zh';
    if (deps.listActivePrivateChats || candidate.peerSend) {
      let rawPeers = listPeersCached(run);
      const send = candidate.peerSend ?? null;
      const sendAge = send ? nowMs - send.at : Infinity;
      // Synthesize a rail row only while the send is in flight or inside its
      // delivered window — a failed send must not invent a peer.
      const synthesizeSend = send?.peerId
        && sendAge <= PEER_SEND_SYNTHESIZE_WINDOW_MS
        && (send.status === 'sending' || (send.status === 'delivered' && sendAge <= PEER_DELIVERED_WINDOW_MS));
      if (synthesizeSend && !rawPeers.some((peer) => peer.id === send.peerId)) {
        let identity: { name: string; avatar?: string; avatarRef?: string } | null = null;
        try {
          identity = deps.resolvePeerIdentity?.(send.peerId) ?? null;
        } catch {
          identity = null;
        }
        rawPeers = [{
          id: send.peerId,
          name: identity?.name?.trim().slice(0, 80) || stageText(language, '对方 Bot', 'a Bot'),
          ...(identity?.avatar ? { avatar: identity.avatar } : {}),
          ...(identity?.avatarRef ? { avatarRef: identity.avatarRef } : {}),
          status: 'open',
          updatedAt: send.at,
        }, ...rawPeers];
      }
      activePeers = rawPeers
        .slice(0, MAX_PEERS)
        .map((peer) => {
          const status = send?.peerId === peer.id
            ? (send.status === 'sending'
              ? 'sending'
              : send.status === 'delivered' && sendAge <= PEER_DELIVERED_WINDOW_MS ? 'delivered' : peer.status)
            : peer.status;
          const { status: _omit, ...rest } = peer;
          return { ...enrichAvatarEntry(run, rest, peer.name), status };
        });
    }
    if (deps.listActiveGroupThreads || candidate.groupPost) {
      let rawGroups: LiveStageGroupThread[] = listGroupsCached(run);
      const post = candidate.groupPost ?? null;
      const postAge = post ? nowMs - post.at : Infinity;
      if (post?.groupId && !rawGroups.some((group) => group.id === post.groupId) && post.status !== 'failed') {
        let resolved: LiveStageGroupThread | null = null;
        try {
          resolved = deps.resolveGroupThread?.(post.groupId, run.state.sessionId) ?? null;
        } catch {
          resolved = null;
        }
        if (resolved) rawGroups = [resolved, ...rawGroups];
      }
      activeGroups = rawGroups
        .slice(0, MAX_GROUPS)
        .map((group) => {
          const members = group.members.slice(0, MAX_GROUP_MEMBERS).map((member) => enrichAvatarEntry(run, member, member.name));
          const posting = post?.groupId === group.id
            && (post.status === 'posting' || (post.status === 'posted' && postAge <= GROUP_POSTING_WINDOW_MS));
          const senderId = posting ? (members.find((member) => member.self)?.id ?? group.senderId) : group.senderId;
          return {
            ...group,
            members,
            status: posting ? 'posting' as const : group.status,
            ...(senderId ? { senderId } : {}),
          };
        });
    }
    const merged: LiveStageState = {
      ...candidate,
      ...(activeWorkers !== undefined ? { activeWorkers } : {}),
      ...(activePeers !== undefined ? { activePeers } : {}),
      ...(activeGroups !== undefined ? { activeGroups } : {}),
      ...(taskHud !== undefined ? { taskHud } : {}),
    };
    return { ...merged, place: resolveLiveStagePlace(merged, run.state.place) };
  }

  function commitRunState(run: LiveStageRun, nextState: LiveStageState): LiveStageState {
    if (nextState === run.state) return nextState;
    let state = enrichChiefOfStaffState(run, nextState);
    if (state.family !== run.state.family) {
      const startedAt = state.family === 'waiting' && run.delegationStartedAt != null
        ? run.delegationStartedAt
        : now();
      state = { ...state, phaseStartedAt: startedAt };
    }
    if (state.family === 'delegation' && state.phaseStartedAt != null) {
      run.delegationStartedAt = state.phaseStartedAt;
    }
    run.state = state;
    run.companionsSignature = companionsSignatureFor(state);
    syncCompanionsTimer(run);
    if (
      state.orderbook
      || STEADY_PERSISTED_FAMILIES.has(state.family)
      || (state.family === 'speaking' && state.captionSource === 'specific')
    ) {
      persistSessionStageState(state.sessionId, state);
    }
    return state;
  }

  function clearPatchRetry(run: LiveStageRun): void {
    if (run.retryTimer) {
      clearTimeout(run.retryTimer);
      run.retryTimer = null;
    }
  }

  function clearDelegationTimer(run: LiveStageRun): void {
    if (run.delegationTimer) {
      clearInterval(run.delegationTimer);
      run.delegationTimer = null;
    }
  }

  function patchFailureReason(error: unknown): string {
    const reason = (error as { reason?: unknown } | null | undefined)?.reason;
    return typeof reason === 'string' && reason ? reason : 'unknown';
  }

  function notePatchFailure(run: LiveStageRun, reason: string): void {
    const count = (run.patchFailures[reason] ?? 0) + 1;
    run.patchFailures[reason] = count;
    if (count === 1 || count % 10 === 0) {
      console.warn(`[StudioLiveStage] patch delivery failed reason=${reason} count=${count} session=${run.state.sessionId}`);
    }
  }

  async function attemptPatchDelivery(run: LiveStageRun): Promise<void> {
    // The stage is its own tab now: a projected report no longer freezes it.
    if (!run.state.enabled) return;
    // One shared page per Bot: a patch from a session the owner is not
    // looking at would overwrite the visible scene. Hold it — the state stays
    // current in memory and on the disk snapshot, and showSession resets the
    // delivered-revision watermark so switching to that session delivers the
    // held state immediately.
    if (revealedSessionId != null && run.state.sessionId !== revealedSessionId) return;
    if (run.state.revision <= run.deliveredRevision) return;
    if (run.tabId == null && deps.getStageTab) {
      const bound = await deps.getStageTab(run.state.sessionId);
      run.tabId = bound?.id ?? null;
    }
    if (run.tabId == null) {
      const error = new Error('The Live Stage tab is not resolved') as Error & { reason?: string };
      error.reason = 'tab-not-found';
      throw error;
    }
    const revision = run.state.revision;
    await deps.applyPatch({ tabId: run.tabId, state: studioStageForDisplay(run.state) });
    run.deliveredRevision = Math.max(run.deliveredRevision, revision);
    run.patchRetries = 0;
    run.tabParked = false;
  }

  async function handlePatchFailure(run: LiveStageRun, error: unknown): Promise<void> {
    const reason = patchFailureReason(error);
    // A stale-revision/stale-turn rejection means the page already shows
    // something newer — drop the patch, never retry it.
    if (reason === 'stale-revision' || reason === 'stale-turn') {
      run.deliveredRevision = Math.max(run.deliveredRevision, run.state.revision);
      run.patchRetries = 0;
      return;
    }
    notePatchFailure(run, reason);
    if (SELF_HEAL_PATCH_REASONS.has(reason)) {
      await requestStageHeal(run);
      return;
    }
    if (run.tabParked) {
      // Parked on a page the Twin or owner opened on purpose: each state
      // change earns exactly one cheap delivery attempt — never a retry
      // timer, and a heal only if the tab is back on a stage page.
      await requestStageHeal(run);
      return;
    }
    if (RETRYABLE_PATCH_REASONS.has(reason) || reason === 'unknown') {
      if (run.patchRetries < PATCH_RETRY_BACKOFF_MS.length) {
        schedulePatchRetry(run);
        return;
      }
      await requestStageHeal(run);
      return;
    }
    // Unclassified rejection: same recovery budget as a transient failure.
    if (run.patchRetries < PATCH_RETRY_BACKOFF_MS.length) {
      schedulePatchRetry(run);
      return;
    }
    await requestStageHeal(run);
  }

  function schedulePatchRetry(run: LiveStageRun): void {
    if (run.retryTimer) return;
    const delay = PATCH_RETRY_BACKOFF_MS[Math.min(run.patchRetries, PATCH_RETRY_BACKOFF_MS.length - 1)];
    run.patchRetries += 1;
    run.retryTimer = setTimeout(() => {
      run.retryTimer = null;
      deliverPatch(run);
    }, delay);
    run.retryTimer.unref?.();
  }

  function deliverPatch(run: LiveStageRun): void {
    enqueue(run, async () => {
      try {
        await attemptPatchDelivery(run);
      } catch (error) {
        await handlePatchFailure(run, error);
      }
    });
  }

  /**
   * The stage tab's current URI. Returns undefined when the lookup itself
   * failed — an unknown page is treated like a foreign one (never heal).
   */
  async function stageTabUri(run: LiveStageRun): Promise<string | null | undefined> {
    if (run.tabId == null || !deps.getTabUri) return null;
    try {
      return await deps.getTabUri(run.tabId);
    } catch {
      return undefined;
    }
  }

  /**
   * A self-heal re-projects the persistent stage entry into the session's
   * stage role — that must never land on a tab the Twin or owner
   * deliberately navigated (e.g. the Twin opened a MetaApp page and is
   * reading it). Heal only when the tab still shows a Live Stage page of any
   * turn/entry (persistent entry or a legacy per-turn file), or when the
   * tab is gone entirely.
   */
  async function requestStageHeal(run: LiveStageRun): Promise<void> {
    if (run.healPending) return;
    if (run.selfHeals >= MAX_STAGE_SELF_HEALS) {
      notePatchFailure(run, 'self-heal-exhausted');
      return;
    }
    const uri = await stageTabUri(run);
    if (uri === undefined || (uri != null && !isLiveStagePageUri(uri))) {
      if (!run.tabParked) notePatchFailure(run, uri === undefined ? 'tab-uri-unknown' : 'tab-parked');
      run.tabParked = true;
      return;
    }
    run.tabParked = false;
    selfHealStage(run);
  }

  function selfHealStage(run: LiveStageRun): void {
    if (run.healPending) return;
    if (run.selfHeals >= MAX_STAGE_SELF_HEALS) {
      notePatchFailure(run, 'self-heal-exhausted');
      return;
    }
    run.selfHeals += 1;
    run.healPending = true;
    run.patchRetries = 0;
    clearPatchRetry(run);
    console.warn(`[StudioLiveStage] self-heal ${run.selfHeals}/${MAX_STAGE_SELF_HEALS} for ${run.state.sessionId}`);
    enqueue(run, async () => {
      try {
        const session = deps.getSession(run.state.sessionId);
        if (!session || !run.state.enabled || run.stagePath == null) return;
        // Re-project the SAME persistent entry into the stage role: the
        // binding reuses or reopens the role's tab, then the latest state
        // patches straight onto the fresh page.
        const outcome = await deps.project({
          sessionId: run.state.sessionId,
          localPath: run.stagePath,
          title: 'Live Stage',
          role: 'stage',
          draftClaim: run.draftClaimPending === true,
        });
        run.draftClaimPending = false;
        run.tabId = outcome.tabId;
        if (run.tabId == null && deps.getStageTab) {
          const bound = await deps.getStageTab(run.state.sessionId);
          run.tabId = bound?.id ?? null;
        }
        try {
          await attemptPatchDelivery(run);
        } catch (error) {
          await handlePatchFailure(run, error);
        }
      } finally {
        run.healPending = false;
      }
    });
  }

  function retryBackoffMs(): readonly number[] {
    return deps.projectionRetryBackoffMs ?? PROJECTION_RETRY_BACKOFF_MS;
  }

  function sleepMs(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      timer.unref?.();
    });
  }

  /**
   * Stage-tab lookup that treats a failed/timed-out getStageTab as transient:
   * up to two retries (~1s, ~2s backoff). A null result retries the same way —
   * a timed-out command may still complete in the renderer, so the bound tab
   * can appear a beat later. Returns null when nothing is bound after retries.
   */
  async function lookupStageTab(run: LiveStageRun): Promise<{ id: number; uri: string | null } | null> {
    if (!deps.getStageTab) return null;
    const backoff = retryBackoffMs();
    for (let attempt = 0; attempt <= backoff.length; attempt += 1) {
      try {
        const bound = await deps.getStageTab(run.state.sessionId);
        if (bound) return bound;
      } catch {
        // A timed-out lookup is not fatal: the renderer may still answer.
      }
      if (attempt < backoff.length) await sleepMs(backoff[attempt]);
    }
    return null;
  }

  /**
   * Projection with up to two retries: a failed project() falls back to the
   * patch-retry/heal path only after every attempt fails — the timed-out
   * command may still have bound the tab, which deliverPatch then finds.
   */
  async function projectStageEntry(run: LiveStageRun): Promise<BotBrowserProjectionOutcome | null> {
    const backoff = retryBackoffMs();
    for (let attempt = 0; attempt <= backoff.length; attempt += 1) {
      try {
        return await deps.project({
          sessionId: run.state.sessionId,
          localPath: run.stagePath ?? '',
          title: 'Live Stage',
          role: 'stage',
          draftClaim: run.draftClaimPending === true,
        });
      } catch (error) {
        if (attempt >= backoff.length) {
          console.warn(`[StudioLiveStage] stage projection failed for ${run.state.sessionId}: ${error instanceof Error ? error.message : String(error)}`);
          return null;
        }
        await sleepMs(backoff[attempt]);
      }
    }
    return null;
  }

  /**
   * Put the session's stage tab on the persistent entry, then patch.
   * Fast path: the role-bound tab already shows the current entry URI (the
   * common case — the entry is shared, so no navigation is needed at all).
   * Otherwise the entry is projected into the 'stage' role (the binding
   * reuses the bound tab, adopts the prewarmed draft, or opens a fresh
   * dedupe:false tab). Tab lookups and the projection itself are retried —
   * a timed-out command can still complete in the renderer.
   */
  function projectStage(run: LiveStageRun): void {
    enqueue(run, async () => {
      await deps.beforeProjection?.(run.state.sessionId);
      const session = deps.getSession(run.state.sessionId);
      if (!session || !run.state.enabled || run.stagePath == null) return;
      const bound = await lookupStageTab(run);
      if (bound && uriMatchesEntry(bound.uri, run.stageUri)) {
        run.tabId = bound.id;
        if (process.env.NODE_ENV === 'development') {
          console.warn(`[StudioLiveStage] stage tab ${run.state.sessionId} already on entry tab=${run.tabId}`);
        }
        deliverPatch(run);
        return;
      }
      const outcome = await projectStageEntry(run);
      if (outcome == null) {
        // Every projection attempt failed: hand off to the patch-retry/heal
        // path — attemptPatchDelivery re-resolves the bound tab itself, so a
        // command that timed out but still completed is picked up here.
        deliverPatch(run);
        return;
      }
      run.draftClaimPending = false;
      run.tabId = outcome.tabId;
      if (run.tabId == null && deps.getStageTab) {
        const again = await deps.getStageTab(run.state.sessionId);
        run.tabId = again?.id ?? null;
      }
      if (process.env.NODE_ENV === 'development') {
        console.warn(`[StudioLiveStage] stage tab ${run.state.sessionId} outcome=${outcome.tabId} resolved=${run.tabId}`);
      }
      deliverPatch(run);
    });
  }

  function schedulePatch(run: LiveStageRun): void {
    deliverPatch(run);
  }

  function openDelegationsFor(run: LiveStageRun): StudioOpenDelegation[] | null {
    if (!deps.listOpenDelegations) return [];
    try {
      return deps.listOpenDelegations(run.state.sessionId) ?? [];
    } catch (error) {
      console.warn(`[StudioLiveStage] delegation lookup failed for ${run.state.sessionId}: ${error instanceof Error ? error.message : String(error)}`);
      return null; // A failed lookup cannot confirm that a wait has ended.
    }
  }

  function resolveWorkerAvatarAsync(run: LiveStageRun, rawRef: string | undefined, workerName?: string): void {
    if (!rawRef || !deps.resolveAvatarAsync || run.pendingAvatarRefs.has(rawRef)) return;
    run.pendingAvatarRefs.add(rawRef);
    void deps.resolveAvatarAsync(rawRef).then((resolved) => {
      const safe = renderableAvatar(resolved);
      if (!safe) return;
      resolvedAsyncAvatars.set(rawRef, safe);
      if (runs.get(run.state.sessionId) !== run) return;
      const asset = stageAvatarFor(run, safe);
      if (!asset) return;
      if (run.lastWorker && run.lastWorker.rawAvatarRef === rawRef && !run.lastWorker.avatar) {
        run.lastWorker = { ...run.lastWorker, avatar: asset };
      }
      if (run.state.topology.mode !== 'structured') return;
      const workerNode = run.state.topology.nodes.find((node) => node.kind === 'worker');
      if (!workerNode || workerNode.avatar) return;
      if (workerName && workerNode.label !== workerName && !workerNode.label.startsWith(`${workerName} `)) return;
      const nextState: LiveStageState = {
        ...run.state,
        revision: run.state.revision + 1,
        topology: {
          ...run.state.topology,
          nodes: run.state.topology.nodes.map((node) => (node.kind === 'worker' ? { ...node, avatar: asset } : node)),
        },
      };
      commitRunState(run, nextState);
      schedulePatch(run);
    }).catch(() => undefined);
  }

  function applyDelegationWait(run: LiveStageRun, delegations: StudioOpenDelegation[]): void {
    const assignments = delegations.filter(entry => entry.phase !== 'back_office_verifying');
    const reviewing = delegations.find(entry => entry.phase === 'back_office_verifying');
    const first = assignments.find(entry => entry.phase !== 'worker_queued') ?? assignments[0] ?? delegations[0];
    const startedAt = delegations.reduce((min, entry) => Math.min(min, entry.startedAt), first.startedAt);
    const resolvedRef = first.workerAvatarRef ? resolvedAsyncAvatars.get(first.workerAvatarRef) : undefined;
    const rawAvatar = safeAvatar(resolvedRef ?? first.workerAvatar);
    const workerAvatar = stageAvatarFor(run, rawAvatar);
    if (!resolvedRef && first.workerAvatarRef) {
      resolveWorkerAvatarAsync(run, first.workerAvatarRef, first.workerName);
    }
    if (first.workerName || workerAvatar || first.workerAvatarRef) {
      run.lastWorker = {
        ...(first.workerName ? { name: first.workerName } : {}),
        ...(workerAvatar ? { avatar: workerAvatar } : {}),
        ...(first.workerAvatarRef ? { rawAvatarRef: first.workerAvatarRef } : {}),
      };
    }
    const phase = first.phase === 'back_office_verifying' ? 'back_office_verifying' : 'worker_running';
    const delayed = assignments.find(item => item.workerStatus === 'recovering')
      ?? assignments.find(item => item.workerStatus === 'wrapping_up');
    const queued = assignments.filter(entry => entry.phase === 'worker_queued').length;
    // A second worker or concurrent review can change while the first stays put.
    // Do not retain other workers' image data in the poll signature.
    const signature = JSON.stringify([workerAvatar, startedAt, delegations.map(item => [
      item.workerMetabotId, item.workerName, item.title, item.phase, item.reviewStage, item.workerStatus,
    ])]);
    if (run.state.family === 'waiting' && run.waitingSignature === signature) return;
    run.waitingSignature = signature;
    // The delegation clock starts at the earliest worker start, not at the
    // moment the turn ended — commitRunState picks this up for 'waiting'.
    run.delegationStartedAt = startedAt;
    // A previous showcase is still available in its own tab. It is not the
    // result of the active delegation and cannot own its stage interactions.
    run.reportProjected = false;
    const nextState = waitingLiveStage({ ...run.state, reportUri: null }, {
      workerName: first.workerName,
      workerAvatar,
      title: first.title,
      total: assignments.length || 1, queued, assignments,
      concurrentReview: assignments.length ? reviewing : undefined,
      workerStatus: delayed?.workerStatus,
      delayedWorker: delayed?.workerName,
      reviewStage: first.reviewStage,
      phase,
      startedAt,
      nowMs: now(),
    });
    commitRunState(run, nextState);
  }

  function clearDelegationWait(run: LiveStageRun): void {
    run.awaitingDelegation = false;
    run.waitingSignature = '';
    clearDelegationTimer(run);
  }

  function scheduleDelegationRecheck(run: LiveStageRun): void {
    clearDelegationTimer(run);
    const recheckMs = Math.max(10, deps.delegationRecheckMs ?? DELEGATION_RECHECK_MS);
    run.delegationTimer = setInterval(() => {
      if (!run.awaitingDelegation || run.errored) {
        clearDelegationTimer(run);
        return;
      }
      if (refreshRunHud(run)) schedulePatch(run);
    }, recheckMs);
    run.delegationTimer.unref?.();
  }

  function cancelDirector(run: LiveStageRun): void {
    run.directorDirty = false;
    if (run.directorTimer) {
      clearTimeout(run.directorTimer);
      run.directorTimer = null;
    }
  }

  function scheduleDirector(run: LiveStageRun): void {
    if (run.finished || run.errored) {
      cancelDirector(run);
      return;
    }
    if (!DIRECTOR_FAMILIES.has(run.state.family) || run.state.captionSource !== 'default') {
      // The Director only restyles family-default captions; a caption carrying
      // real message content or a non-director family (e.g. speaking/complete)
      // cancels any pending coalesce timer so fast/casual turns stay deterministic.
      cancelDirector(run);
      return;
    }
    if (run.directorConsecutiveFailures >= MAX_DIRECTOR_CONSECUTIVE_FAILURES || !currentSettings.directorEnabled || !run.state.enabled || run.directorSuccesses >= MAX_DIRECTOR_CALLS_PER_TURN) return;
    run.directorDirty = true;
    if (run.directorInFlight || run.directorTimer) return;
    console.log(`[StudioLiveStage] Director scheduled for ${run.state.sessionId} family=${run.state.family}`);
    run.directorTimer = setTimeout(() => {
      run.directorTimer = null;
      if (run.finished || run.errored || !run.directorDirty || run.directorInFlight || run.directorConsecutiveFailures >= MAX_DIRECTOR_CONSECUTIVE_FAILURES || !currentSettings.directorEnabled || !run.state.enabled || run.directorSuccesses >= MAX_DIRECTOR_CALLS_PER_TURN) {
        run.directorDirty = false;
        return;
      }
      if (!DIRECTOR_FAMILIES.has(run.state.family) || run.state.captionSource !== 'default') {
        run.directorDirty = false;
        return;
      }
      run.directorDirty = false;
      run.directorInFlight = true;
      run.directorCalls += 1;
      run.directorGeneration += 1;
      const generation = run.directorGeneration;
      const session = deps.getSession(run.state.sessionId);
      if (!session) { run.directorInFlight = false; return; }
      const snapshot = JSON.parse(JSON.stringify(run.state)) as LiveStageState;
      snapshot.metrics.directorCalls += 1;
      run.state.metrics.directorCalls += 1;
      const directScene = deps.directScene ?? directLiveStageScene;
      console.log(`[StudioLiveStage] Director call ${run.directorCalls} started for ${run.state.sessionId}`);
      void directScene(snapshot, brainFor(session)).then(({ scene, usage }) => {
        run.directorConsecutiveFailures = 0;
        run.directorSuccesses += 1;
        const metrics = run.state.metrics;
        metrics.inputTokens += usage.inputTokens;
        metrics.outputTokens += usage.outputTokens;
        metrics.cacheReadTokens += usage.cacheReadTokens;
        metrics.cacheCreationTokens += usage.cacheCreationTokens;
        metrics.directorLatencyMs += usage.latencyMs;
        if (run.finished || run.errored || generation !== run.directorGeneration || run.state.family !== snapshot.family || !run.state.enabled) {
          metrics.rejectedPatches += 1;
        } else {
          // The Director restyles caption + composition/motif/motion only —
          // the headline always stays host-owned.
          run.state = commitRunState(run, {
            ...run.state,
            caption: scene.caption,
            composition: scene.composition,
            motif: scene.motif,
            motion: scene.motion,
            revision: run.state.revision + 1,
            metrics,
          });
        }
        console.log(`[StudioLiveStage] Director call ${run.directorCalls} finished: input=${usage.inputTokens} output=${usage.outputTokens} latencyMs=${usage.latencyMs}`);
        schedulePatch(run);
      }).catch((error) => {
        run.directorConsecutiveFailures += 1;
        run.state.metrics.fallbackCount += 1;
        if (run.directorConsecutiveFailures >= MAX_DIRECTOR_CONSECUTIVE_FAILURES) run.directorDirty = false;
        console.log(`[StudioLiveStage] Director call ${run.directorCalls} failed: ${error instanceof Error ? error.message : String(error)}`);
        schedulePatch(run);
      }).finally(() => {
        run.directorInFlight = false;
        if (run.directorDirty && !run.finished && !run.errored) scheduleDirector(run);
      });
    }, DIRECTOR_COALESCE_MS);
  }

  function ensureRun(sessionId: string, options?: { idle?: boolean; deferProject?: boolean }): LiveStageRun | null {
    const session = deps.getSession(sessionId);
    if (!currentSettings.enabled || !session || session.sessionType !== 'browser' || session.assistantMode !== true) return null;
    if (deps.isSessionClaimed?.(sessionId)) return null;
    const existing = runs.get(sessionId);
    if (existing) return existing;
    turnCounter += 1;
    const turnId = `turn-${now().toString(36)}-${turnCounter.toString(36)}`;
    const template = resolveTurnTemplate();
    const entry = entryForTemplate(template);
    const stageDir = entry?.dir ?? '';
    const state = createLiveStageState({
      sessionId,
      ...(typeof session.metabotId === 'number' && session.metabotId > 0 ? { botKey: `bot:${session.metabotId}` } : {}),
      turnId,
      botName: botNameFor(session),
      botAvatar: stageDir ? stageAssetFor(avatarFor(session), stageDir) : undefined,
      language: deps.getLanguage(),
      directorEnabled: currentSettings.directorEnabled,
      nowMs: now(),
      family: options?.idle === true ? 'idle' : undefined,
    });
    // A brand-new conversation's first stage projection may adopt the
    // prewarmed draft tab unconditionally: either session:start asked for it
    // explicitly, or the session is still empty (≤1 user message — the first
    // send lands before/with the run).
    const multipleUserMessages = typeof deps.hasMultipleUserMessages === 'function'
      ? deps.hasMultipleUserMessages(sessionId)
      : (Array.isArray(session.messages)
          ? session.messages.reduce((count, message) => count + (message?.type === 'user' ? 1 : 0), 0) > 1
          : false);
    const draftClaimPending = draftClaimRequested.delete(sessionId) || !multipleUserMessages;
    const run: LiveStageRun = {
      state,
      stagePath: entry?.filePath ?? null,
      stageUri: entry?.uri ?? '',
      stageDir,
      tabId: null,
      reportProjected: false,
      queue: Promise.resolve(),
      seen: new Set(),
      submissionId: null,
      // A fresh run starts at deliveredRevision = -1 so its initial `received`
      // or `idle` frame is always patched onto a shared per-Bot stage tab
      // (clearing any previous conversation's finished `report-ready` screen).
      deliveredRevision: -1,
      patchRetries: 0,
      patchFailures: {},
      retryTimer: null,
      selfHeals: 0,
      healPending: false,
      tabParked: false,
      latestSpeakingId: null,
      lastSpeechPatchAt: 0,
      finished: false,
      errored: false,
      awaitingDelegation: false,
      delegationTimer: null,
      delegationStartedAt: null,
      waitingSignature: '',
      directorCalls: 0,
      directorSuccesses: 0,
      directorConsecutiveFailures: 0,
      directorTimer: null,
      directorInFlight: false,
      directorDirty: false,
      directorGeneration: 0,
      orderbook: new OrderbookTurnTracker(),
      orderbookApprovals: new Map(),
      interactionTimer: null,
      interactionInFlight: false,
      template,
      lastWorker: null,
      pendingAvatarRefs: new Set(),
      companionsTimer: null,
      companionsSignature: '',
      companionsCache: null,
      draftClaimPending,
    };
    run.state = enrichChiefOfStaffState(run, run.state);
    if (run.template.status === 'fallback') {
      console.warn(`[StudioLiveStage] template fallback for ${sessionId}: ${run.template.reason}`);
    }
    runs.set(sessionId, run);
    if (process.env.NODE_ENV === 'development') {
      console.warn(`[StudioLiveStage] run created ${sessionId} turn=${turnId} director=${currentSettings.directorEnabled}`);
    }
    if (!options?.deferProject) {
      projectStage(run);
    }
    return run;
  }

  function showcaseReportUriFromSession(session: CoworkSession, saved?: LiveStageState | null): string | null {
    for (const candidate of [saved?.reportUri, session.browserUri]) {
      const trimmed = typeof candidate === 'string' ? candidate.trim() : '';
      if (trimmed.startsWith('preview-metaapp://localhost/') && !isLiveStagePageUri(trimmed)) {
        return trimmed;
      }
    }
    const messages = Array.isArray(session.messages) ? session.messages : [];
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const proj = (messages[i]?.metadata as { projectorReport?: { uri?: unknown } } | undefined)?.projectorReport;
      const uri = typeof proj?.uri === 'string' ? proj.uri.trim() : '';
      if (uri.startsWith('preview-metaapp://localhost/') && !isLiveStagePageUri(uri)) {
        return uri;
      }
    }
    return null;
  }

  function latestAssistantSummaryFromSession(session: CoworkSession): string | null {
    const messages = Array.isArray(session.messages) ? session.messages : [];
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const msg = messages[i];
      if (!msg || msg.type !== 'assistant') continue;
      const meta = msg.metadata as Record<string, unknown> | undefined;
      if (
        meta?.isThinking === true
        || meta?.turnAckReply === true
        || meta?.waitingReassurance === true
        || meta?.projectorReport != null
      ) {
        continue;
      }
      const text = String(msg.content ?? '').trim();
      if (text) return text;
    }
    return null;
  }

  function restoreSessionRun(sessionId: string): LiveStageRun | null {
    const session = deps.getSession(sessionId);
    const run = ensureRun(sessionId, { idle: true, deferProject: true });
    if (!run || !session) return run;

    const nowMs = now();
    let saved = loadPersistedSessionStageState(sessionId);
    // A known owner turn with no projection supersedes all older reports.
    // Only pre-history snapshots keep the legacy URI fallback.
    let current: string | null | undefined;
    try { current = deps.currentReportUri?.(sessionId); } catch { current = null; }
    const persistedReportUri = current === undefined ? showcaseReportUriFromSession(session, saved)
      : current?.startsWith('preview-metaapp://localhost/') && !isLiveStagePageUri(current) ? current : null;
    if (current !== undefined && saved && !saved.orderbook) {
      if ((saved.reportUri && saved.reportUri !== persistedReportUri)
          || (saved.family === 'report-ready' && !persistedReportUri)) saved = null;
    }
    const delegations = openDelegationsFor(run) ?? [];

    if (persistedReportUri) {
      run.state = { ...run.state, reportUri: persistedReportUri };
      run.reportProjected = true;
    }

    // Older versions stored a "completed" slide for blocked orders.
    // Only restore a tool-backed result from the latest owner turn.
    if (!saved?.orderbook && !delegations.length && session.status !== 'running') {
      const trade = deps.lastOrderbookTurn?.(sessionId);
      if (trade) {
        run.finished = true;
        run.state = enrichChiefOfStaffState(run,orderbookLiveStage(run.state,trade,nowMs));
        run.errored = run.state.family === 'problem';
        run.deliveredRevision = -1;
        projectStage(run);
        return run;
      }
    }
    if (delegations.length > 0 && !saved?.orderbook) {
      run.finished = true;
      run.awaitingDelegation = true;
      applyDelegationWait(run, delegations);
      run.deliveredRevision = -1;
      projectStage(run);
      scheduleDelegationRecheck(run);
      return run;
    }

    if (saved) {
      const baseIdentity = {
        protocol: run.state.protocol,
        sessionId,
        ...(run.state.botKey ? { botKey: run.state.botKey } : {}),
        turnId: run.state.turnId,
        turnStartedAt: nowMs,
        enabled: run.state.enabled,
        botName: run.state.botName,
        botAvatar: run.state.botAvatar,
        language: deps.getLanguage(),
        interaction: null,
        handoff: null,
        draft: undefined,
      };
      let hydrated: LiveStageState = {
        ...saved,
        ...baseIdentity,
        ...(persistedReportUri ? { reportUri: persistedReportUri } : {}),
        revision: Math.max(1, (saved.revision ?? 0) + 1),
      };
      if (saved.orderbook) {
        // A restart cannot restore a live owner prompt or establish a missing receipt.
        hydrated = completeLiveStage(hydrated, nowMs);
      } else if (saved.family === 'complete') {
        // Resting snapshots contain a localized label from the old build.
        // Preserve the actual reply and report, only refresh the turn label.
        hydrated.kicker = completedTurnLabel(hydrated.language);
      } else if (!STEADY_PERSISTED_FAMILIES.has(saved.family)) {
        // App exited mid-turn: settle the restored stage cleanly to its
        // report-ready or completed scene while preserving any real spoken copy.
        if (persistedReportUri) {
          hydrated = reportReadyLiveStage(hydrated, persistedReportUri, nowMs);
          if (saved.captionSource === 'specific' && saved.headline) {
            hydrated = {
              ...hydrated,
              headline: saved.headline,
              ...(saved.caption ? { caption: saved.caption } : {}),
              captionSource: 'specific',
            };
          }
        } else if (saved.captionSource === 'specific' && saved.headline) {
          hydrated = completeLiveStage(
            { ...hydrated, family: 'speaking', captionSource: 'specific' },
            nowMs,
          );
        } else {
          const fallbackSpeech = latestAssistantSummaryFromSession(session);
          if (fallbackSpeech) {
            hydrated = completeLiveStage(applyLiveStageSpeech(run.state, fallbackSpeech, nowMs), nowMs);
          } else {
            hydrated = { ...run.state, ...(persistedReportUri ? { reportUri: persistedReportUri } : {}) };
          }
        }
      } else if (saved.family === 'waiting') {
        // Delegations have since finished while the app was closed: settle to
        // report-ready or complete rather than showing a phantom wait.
        hydrated = persistedReportUri
          ? reportReadyLiveStage(hydrated, persistedReportUri, nowMs)
          : completeLiveStage(hydrated, nowMs);
      } else if (saved.family === 'idle' && persistedReportUri) {
        hydrated = reportReadyLiveStage(hydrated, persistedReportUri, nowMs);
      }
      run.state = enrichChiefOfStaffState(run, hydrated);
      run.finished = run.state.family !== 'idle';
      run.errored = run.state.family === 'problem';
      run.reportProjected = Boolean(run.state.reportUri);
      run.deliveredRevision = -1;
      projectStage(run);
      return run;
    }

    // Fallback reconstruction for sessions that predate snapshot persistence:
    // rebuild the stage's last resting state from `session.browserUri` and the
    // latest assistant conclusion so reopening an existing Studio conversation
    // keeps its report button and summary instead of wiping to blank idle.
    const lastSummary = latestAssistantSummaryFromSession(session);
    let reconstructed = run.state;
    if (lastSummary) {
      reconstructed = applyLiveStageSpeech(reconstructed, lastSummary, nowMs);
    }
    if (persistedReportUri) {
      const spokenHeadline = lastSummary ? reconstructed.headline : '';
      const spokenCaption = lastSummary ? reconstructed.caption : '';
      reconstructed = reportReadyLiveStage(reconstructed, persistedReportUri, nowMs);
      if (spokenHeadline) {
        reconstructed = {
          ...reconstructed,
          headline: spokenHeadline,
          ...(spokenCaption ? { caption: spokenCaption } : {}),
          captionSource: 'specific',
        };
      }
    } else if (lastSummary) {
      reconstructed = completeLiveStage(reconstructed, nowMs);
    }
    run.state = enrichChiefOfStaffState(run, reconstructed);
    run.finished = run.state.family !== 'idle';
    run.reportProjected = Boolean(run.state.reportUri);
    run.deliveredRevision = -1;
    projectStage(run);
    return run;
  }

  function teardownRun(run: LiveStageRun): void {
    run.directorGeneration += 1;
    if (run.directorTimer) clearTimeout(run.directorTimer);
    if (run.companionsTimer) {
      clearInterval(run.companionsTimer);
      run.companionsTimer = null;
    }
    clearPatchRetry(run);
    clearDelegationTimer(run);
    // A pending card belongs to this turn; the permission itself stays
    // pending — the desktop overlay seat still answers it.
    stopInteractionPolling(run);
  }

  function prepareSession(sessionId: string, options?: { draftClaim?: boolean }): void {
    if (typeof sessionId !== 'string' || !sessionId.trim()) return;
    currentSettings = deps.getSettings();
    // session:start marks the run as a brand-new conversation: its first
    // stage projection may adopt the prewarmed draft tab unconditionally.
    if (options?.draftClaim === true) draftClaimRequested.add(sessionId);
    ensureRun(sessionId);
  }

  /**
   * Reveal an existing Studio session on its stage (owner switching back to
   * it): with a live run, reset the delivered-revision watermark and re-run
   * the projectStage fast path (bound tab on entry → patch; otherwise
   * project). With no run, create a resting 'idle' run — the stage shows the
   * bot's name and a calm orb instead of a blank page — without activating
   * the tab; a later human message replaces it through the submissionId
   * check exactly like any other turn.
   */
  function showSession(sessionId: string): void {
    currentSettings = deps.getSettings();
    if (typeof sessionId !== 'string' || !sessionId.trim()) return;
    const session = deps.getSession(sessionId);
    if (!session || session.sessionType !== 'browser' || session.assistantMode !== true) return;
    // The renderer just revealed this session (selection or boot restore):
    // from now on the shared stage page belongs to it, and every other
    // session's patch holds until it is revealed in turn. Tracked even while
    // the stage is disabled so re-enabling never aims at a stale session.
    revealedSessionId = sessionId;
    if (!currentSettings.enabled) return;
    if (deps.isSessionClaimed?.(sessionId)) return;
    const existing = runs.get(sessionId);
    if (existing) {
      if (existing.finished && tracksSessionHud(existing)) refreshRunHud(existing);
      existing.deliveredRevision = -1;
      projectStage(existing);
      return;
    }
    restoreSessionRun(sessionId);
  }

  /**
   * Give the prewarmed draft tab a bot identity before any session claims it:
   * patch the frame with an idle-family draft state (bot name + avatar asset,
   * draft:true) that stage.js applies only while the page is unclaimed.
   */
  async function prepareDraft(input: { tabId?: unknown; metabotId?: unknown }): Promise<{ ok: boolean; error?: string }> {
    const tabId = typeof input?.tabId === 'number' && Number.isInteger(input.tabId) && input.tabId > 0
      ? input.tabId
      : null;
    if (tabId == null) return { ok: false, error: 'invalid tab' };
    const metabotId = typeof input?.metabotId === 'number' && Number.isInteger(input.metabotId) && input.metabotId > 0
      ? input.metabotId
      : null;
    const metabot = metabotId == null ? null : deps.getMetabotById(metabotId);
    const entry = entryForTemplate(resolveTurnTemplate());
    const stageDir = entry?.dir ?? '';
    const avatar = metabotId == null
      ? deps.fallbackAvatarDataUri
      : safeAvatar(metabot?.avatar, metabot?.avatar_fallback) ?? deps.fallbackAvatarDataUri;
    const state: LiveStageState = {
      ...createLiveStageState({
        sessionId: '',
        ...(metabotId != null ? { botKey: `bot:${metabotId}` } : {}),
        turnId: 'draft',
        botName: metabot?.name?.trim().slice(0, 80) || 'Twin',
        botAvatar: stageDir ? stageAssetFor(avatar, stageDir) : safeAvatar(avatar),
        language: deps.getLanguage(),
        directorEnabled: false,
        nowMs: now(),
        family: 'idle',
      }),
      draft: true,
    };
    // The draft page may still be loading right after the renderer navigated
    // it: transient frame failures retry briefly before giving up.
    const backoff = [250, 500, 1000, 2000];
    for (let attempt = 0; ; attempt += 1) {
      try {
        await deps.applyPatch({ tabId, state });
        return { ok: true };
      } catch (error) {
        if (attempt >= backoff.length || !RETRYABLE_PATCH_REASONS.has(patchFailureReason(error))) {
          return { ok: false, error: error instanceof Error ? error.message : String(error) };
        }
        await sleepMs(backoff[attempt]);
      }
    }
  }

  function refreshOrderbookScene(run: LiveStageRun): void {
    const toolName = run.orderbookApprovals.values().next().value;
    const projected = run.orderbook.project({ finished: run.finished, pending: toolName ? { toolName } : undefined });
    const turn = projected ?? (run.state.orderbook ? { ...run.state.orderbook, status: 'unknown' as const } : null);
    if (!turn) return;
    cancelDirector(run);
    run.directorGeneration += 1;
    commitRunState(run, orderbookLiveStage(run.state, turn, now()));
    schedulePatch(run);
  }

  function observeMessage(sessionId: string, message: CoworkMessage): void {
    if (!message?.id) return;
    currentSettings = deps.getSettings();
    if (process.env.IDBOTS_DEBUG_LIVE_STAGE === '1') {
      console.warn(`[StudioLiveStage] observe ${sessionId} type=${message.type} id=${message.id} enabled=${currentSettings.enabled} director=${currentSettings.directorEnabled}`);
    }
    if (!currentSettings.enabled) return;
    if (message.metadata?.liveStageAskAnswer === true) return;
    // History maintenance can arrive well after a turn completes. It is
    // still recorded in the conversation, but must never create a new run,
    // discard the delivered report, or disturb an in-flight scene.
    if (message.type === 'system' && (
      message.metadata?.sessionChapterDivider != null || message.metadata?.compaction === true
    )) return;
    if (isLiveStageInternalTrigger(message)) {
      if (message.metadata?.origin === 'studio_briefing') {
        const stale = runs.get(sessionId);
        if (stale) {
          teardownRun(stale);
          runs.delete(sessionId);
        }
        ensureRun(sessionId);
      }
      return;
    }
    const humanOrigin = message.type === 'user' && !isLiveStageWorkerReport(message)
      && message.metadata?.sourceChannel !== 'orchestrator'
      && (!message.metadata?.origin || message.metadata.origin === 'user' || message.metadata.origin === 'quick_action');
    let run = runs.get(sessionId);
    const submissionId = humanOrigin ? String(message.metadata?.submissionId ?? message.id) : null;
    const steersTrade = run?.state.orderbook && !run.finished && message.metadata?.interactionKind === 'steer';
    if (humanOrigin && submissionId && run?.submissionId !== submissionId && !steersTrade) {
      if (run) {
        teardownRun(run);
        runs.delete(sessionId);
      }
      run = null;
    }
    // A finished run (complete or error) belongs to the previous turn: real
    // activity starts a fresh stage so the projector leaves the old screen.
    // System runtime-status noise and redelivered human submissions of the
    // same turn do not count.
    const runtimeNoise = typeof message.metadata?.sdkRuntimeStatus === 'string';
    const sameSubmission = humanOrigin && submissionId != null && run?.submissionId === submissionId;
    if (run && run.finished) {
      if (runtimeNoise || sameSubmission) return;
      teardownRun(run);
      runs.delete(sessionId);
      run = null;
    } else if (run && run.reportProjected && isLiveStageWorkerReport(message)) {
      // A cross-session worker report arriving after the report was projected
      // belongs to a new beat on the stage, not to the finished projection.
      teardownRun(run);
      runs.delete(sessionId);
      run = null;
    }
    run ??= ensureRun(sessionId);
    // reportProjected no longer gates delivery: the report lands on the
    // showcase tab, so the stage keeps receiving live patches after it.
    if (!run || run.seen.has(message.id) || run.finished) return;
    // Background delegations also arrive as user messages without an origin.
    // Only a fresh human turn on an eligible Studio run can take the shared page.
    if (humanOrigin) revealedSessionId = sessionId;
    run.seen.add(message.id);
    if (submissionId && !steersTrade) run.submissionId = submissionId;
    if (run.orderbook.observe(message)) {
      refreshOrderbookScene(run);
      return;
    }
    // Assistant commentary, runtime noise and other tools are not transaction evidence.
    // In particular a generic tool error must never suggest an automatic retry.
    if (run.state.orderbook) return;
    if (message.type === 'assistant' && !message.metadata?.isThinking) {
      run.latestSpeakingId = message.id;
    }
    const directWorker = workerIdentityFor(message);
    const toolName = message.type === 'tool_use' && typeof message.metadata?.toolName === 'string'
      ? message.metadata.toolName.toLowerCase()
      : '';
    const isWorkerStageEvent = isLiveStageWorkerReport(message)
      || toolName === 'local_worker_delegate'
      || toolName === 'idbots_session_insert_user_message'
      || toolName === 'twin_task_reassign'
      || toolName === 'twin_task_status'
      || toolName === 'twin_task_accept'
      || toolName === 'longterm_subtask_wait'
      || (toolName === 'bot_browser_screenshot' || toolName === 'bot_browser_read_page' || toolName === 'mrc721_item_info');
    let effectiveWorker: WorkerIdentity = directWorker;
    if (directWorker.name || directWorker.avatar || directWorker.rawAvatarRef) {
      const materialized = stageAvatarFor(run, directWorker.avatar);
      run.lastWorker = {
        ...(directWorker.name ? { name: directWorker.name } : {}),
        ...(materialized ? { avatar: materialized } : {}),
        ...(directWorker.rawAvatarRef ? { rawAvatarRef: directWorker.rawAvatarRef } : {}),
      };
      if (!materialized && directWorker.rawAvatarRef) {
        resolveWorkerAvatarAsync(run, directWorker.rawAvatarRef, directWorker.name);
      }
      effectiveWorker = { ...directWorker, avatar: materialized };
    } else if (isWorkerStageEvent) {
      if (run.lastWorker) {
        effectiveWorker = run.lastWorker;
      } else if (toolName === 'twin_task_status' || toolName === 'twin_task_accept' || toolName === 'longterm_subtask_wait') {
        const openFirst = openDelegationsFor(run)?.[0];
        if (openFirst) {
          const openAvatar = stageAvatarFor(
            run,
            safeAvatar(openFirst.workerAvatar) ?? (openFirst.workerAvatarRef ? resolvedAsyncAvatars.get(openFirst.workerAvatarRef) : undefined),
          );
          effectiveWorker = {
            ...(openFirst.workerName ? { name: openFirst.workerName } : {}),
            ...(openAvatar ? { avatar: openAvatar } : {}),
            ...(openFirst.workerAvatarRef ? { rawAvatarRef: openFirst.workerAvatarRef } : {}),
          };
          run.lastWorker = effectiveWorker;
          if (!openAvatar && openFirst.workerAvatarRef) {
            resolveWorkerAvatarAsync(run, openFirst.workerAvatarRef, openFirst.workerName);
          }
        }
      }
    }
    // Name the send target in the scene copy before reducing: the peer /
    // group resolvers look the id up in local stores (best effort).
    let peerName: string | undefined;
    let groupTitle: string | undefined;
    if (toolName === 'send_private_chat' || toolName === 'group_chat') {
      const toolInput = message.metadata?.toolInput && typeof message.metadata.toolInput === 'object' && !Array.isArray(message.metadata.toolInput)
        ? message.metadata.toolInput as Record<string, unknown>
        : {};
      try {
        if (toolName === 'send_private_chat') {
          const peerId = typeof toolInput.to === 'string' ? toolInput.to.trim() : '';
          peerName = peerId ? deps.resolvePeerIdentity?.(peerId)?.name?.trim().slice(0, 80) : undefined;
        } else {
          const groupId = typeof toolInput.groupId === 'string' ? toolInput.groupId.trim()
            : typeof toolInput.group_id === 'string' ? toolInput.group_id.trim() : '';
          groupTitle = groupId ? deps.resolveGroupThread?.(groupId, sessionId)?.title?.trim().slice(0, 60) : undefined;
        }
      } catch {
        peerName = undefined;
        groupTitle = undefined;
      }
    }
    const nextState = reduceLiveStageMessage(run.state, message, { workerName: effectiveWorker.name, workerAvatar: effectiveWorker.avatar, peerName, groupTitle, nowMs: now() });
    if (nextState === run.state) return;
    commitRunState(run, nextState);
    schedulePatch(run);
    scheduleDirector(run);
    // A new human turn puts the stage in front: the owner asked, the live
    // presence answers. Completion, worker waits and tool noise never do.
    if (humanOrigin) activateStage(run);
  }

  /** Queue the stage-role tab activation behind the pending patch delivery. */
  function activateStage(run: LiveStageRun): void {
    const sessionId = run.state.sessionId;
    enqueue(run, async () => {
      try {
        await deps.activateStageTab?.(sessionId);
      } catch {
        // Tab activation is best-effort; the patch itself already landed.
      }
    });
  }

  /**
   * Streamed assistant text for the newest non-thinking assistant message the
   * run saw — usually the final reply, which arrives as an empty bubble right
   * after the last tool call and only fills in through updates. Older message
   * ids are ignored, and so is anything while an owner card is up.
   */
  function observeMessageUpdate(sessionId: string, messageId: string, content: string, metadata?: Record<string, unknown>): void {
    const run = runs.get(sessionId);
    if (!run || run.finished || run.errored) return;
    if (!messageId || messageId !== run.latestSpeakingId || typeof content !== 'string') return;
    if (run.state.interaction) return;
    const nowMs = now();
    const isFinal = metadata?.isFinal === true || metadata?.isStreaming === false;
    if (!isFinal && run.lastSpeechPatchAt > 0 && nowMs - run.lastSpeechPatchAt < SPEECH_PATCH_THROTTLE_MS) return;
    run.lastSpeechPatchAt = nowMs;
    const nextState = applyLiveStageSpeech(run.state, content, nowMs);
    if (nextState === run.state) return;
    commitRunState(run, nextState);
    schedulePatch(run);
  }

  function observeComplete(sessionId: string): void {
    const run = runs.get(sessionId);
    if (!run || run.finished) return;
    run.finished = true;
    cancelDirector(run);
    clearDelegationWait(run);
    // Stop the periodic chat refresh. Delegated work can still update the
    // visible HUD from ledger changes and the existing delegation recheck.
    syncCompanionsTimer(run);
    const delegations = openDelegationsFor(run) ?? [];
    if (!run.errored && !run.state.orderbook && delegations.length > 0) {
      // The twin's turn ended but delegated workers are still running: the
      // stage waits on them honestly instead of claiming completion.
      run.awaitingDelegation = true;
      applyDelegationWait(run, delegations);
      schedulePatch(run);
      scheduleDelegationRecheck(run);
      return;
    }
    const nextState = completeLiveStage(run.state, now());
    if (nextState === run.state) return;
    commitRunState(run, nextState);
    run.directorGeneration += 1;
    schedulePatch(run);
  }

  function observeError(sessionId: string, error?: string): void {
    const run = runs.get(sessionId);
    if (!run) return;
    run.finished = true;
    run.errored = true;
    cancelDirector(run);
    clearDelegationWait(run);
    syncCompanionsTimer(run);
    const language = run.state.language;
    const { reason, hint } = describeStudioTurnError(typeof error === 'string' ? error : '', language);
    const copy = {
      headline: language === 'zh' ? '这一轮没能完成' : "This run didn't finish",
      caption: language === 'zh' ? `${reason}。${hint}` : `${reason}. ${hint}`,
    };
    const nextState = run.state.orderbook ? completeLiveStage(run.state, now()) : liveStageError(run.state, copy, now());
    if (nextState === run.state) return;
    commitRunState(run, nextState);
    run.directorGeneration += 1;
    schedulePatch(run);
    // A failed turn is owner-facing: bring the stage (with its problem scene)
    // forward so the owner sees what happened — but only when this session
    // owns the shared page; a background session's failure must not flash
    // another conversation's scene (its problem scene waits in the held
    // patch and lands on reveal).
    if (revealedSessionId == null || revealedSessionId === sessionId) activateStage(run);
  }

  // Stage interaction card: present → poll-drain → respond, all in-process.
  // The card is a presentation surface for prompts the runner already gates;
  // authority never leaves the host (requestId must match a live pending
  // permission and the drained click must echo the single-use token).

  function stopInteractionPolling(run: LiveStageRun): void {
    if (run.interactionTimer) {
      clearInterval(run.interactionTimer);
      run.interactionTimer = null;
    }
    run.interactionInFlight = false;
  }

  function resultForInteraction(
    interaction: LiveStageInteraction,
    record: Record<string, unknown>,
  ): Record<string, unknown> | null {
    if (record.behavior === 'deny') return { behavior: 'deny', message: 'Denied on the Live Stage' };
    if (record.behavior !== 'allow') return null;
    if (interaction.kind !== 'ask') return { behavior: 'allow' };
    // Stage-level skip: every question is handed back unanswered. The runner
    // maps skippedQuestions to {id, selected: []} with NO custom note — the
    // honest "no answer" the ask protocol exposes (skip ≠ veto, nothing
    // fabricated on the host side).
    if (record.skip === true) {
      return {
        behavior: 'allow',
        updatedInput: { answers: {}, skippedQuestions: interaction.questions.map((question) => question.question) },
      };
    }
    const raw = record.answers && typeof record.answers === 'object' && !Array.isArray(record.answers)
      ? record.answers as Record<string, unknown>
      : {};
    // Keyed by question text with '|||'-joined segments — the same wire shape
    // the runner's ask resolve path maps into selected/custom. An empty string
    // resolves as "declined to answer", mirroring the desktop wizard.
    const answers: Record<string, string> = {};
    for (const question of interaction.questions) {
      const value = raw[question.question];
      answers[question.question] = typeof value === 'string' ? value : '';
    }
    return { behavior: 'allow', updatedInput: { answers } };
  }

  function handleDrainedItem(run: LiveStageRun, item: unknown): boolean {
    const interaction = run.state.interaction;
    if (!interaction || !item || typeof item !== 'object' || Array.isArray(item)) return false;
    const record = item as Record<string, unknown>;
    if (record.requestId !== interaction.requestId || record.token !== interaction.token) {
      console.warn(`[StudioLiveStage] drained click rejected for ${run.state.sessionId}: requestId/token mismatch`);
      return false;
    }
    const result = resultForInteraction(interaction, record);
    if (!result) {
      console.warn(`[StudioLiveStage] drained click rejected for ${run.state.sessionId}: unmappable behavior`);
      return false;
    }
    console.log(`[StudioLiveStage] stage answer ${interaction.requestId} (${interaction.kind}) for ${run.state.sessionId}`);
    if (interaction.kind === 'ask' && record.behavior === 'allow' && record.skip !== true) {
      const updated = (result.updatedInput ?? {}) as { answers?: Record<string, string> };
      const pickedLines = Object.values(updated.answers ?? {})
        .map((val) => String(val ?? '').split('|||').map((part) => part.trim()).filter(Boolean).join(' · '))
        .filter(Boolean);
      if (pickedLines.length > 0) {
        try {
          deps.onStageAskAnswered?.(run.state.sessionId, pickedLines.join('\n'));
        } catch {
          // Best-effort left-chat mirror.
        }
      }
    }
    deps.respondToPermission?.(interaction.requestId, result);
    run.state = dismissLiveStageInteraction(run.state, interaction.requestId);
    stopInteractionPolling(run);
    schedulePatch(run);
    return true;
  }

  function startInteractionPolling(run: LiveStageRun): void {
    if (run.interactionTimer || !deps.drainInteractions) return;
    const pollMs = Math.max(10, deps.interactionPollMs ?? INTERACTION_POLL_MS);
    // Drain observability: the 2026-11-12 MetaPo retest lost a skip click
    // with ZERO trace — every failure path below used to be silent. Failures
    // now log rate-limited, and an in-flight drain that never settles (hung
    // tab-bridge command) is force-released after 10s so the poller
    // self-heals instead of freezing for the life of the card.
    let drainFailures = 0;
    let inFlightSince = 0;
    run.interactionTimer = setInterval(() => {
      const interaction = run.state.interaction;
      if (!interaction || !run.state.enabled || run.tabId == null || !deps.drainInteractions) return;
      if (run.interactionInFlight) {
        if (inFlightSince && Date.now() - inFlightSince > 10000) {
          console.warn(`[StudioLiveStage] drain stuck >10s for ${run.state.sessionId}; releasing the poller`);
          run.interactionInFlight = false;
          inFlightSince = 0;
        }
        return;
      }
      run.interactionInFlight = true;
      inFlightSince = Date.now();
      deps.drainInteractions(run.tabId, run.state.sessionId)
        .then((items) => {
          run.interactionInFlight = false;
          inFlightSince = 0;
          if (drainFailures > 0) {
            console.log(`[StudioLiveStage] drain recovered for ${run.state.sessionId} after ${drainFailures} failure(s)`);
            drainFailures = 0;
          }
          if (items.length > 0) {
            console.log(`[StudioLiveStage] drained ${items.length} stage click(s) for ${run.state.sessionId}`);
          }
          for (const item of items) {
            if (handleDrainedItem(run, item)) break;
          }
          if (!run.state.interaction) stopInteractionPolling(run);
        })
        .catch((error) => {
          // Frame lost (stage tab closed or navigated): keep the poll alive;
          // the desktop overlay seat remains the answering fallback.
          run.interactionInFlight = false;
          inFlightSince = 0;
          drainFailures += 1;
          if (drainFailures === 1 || drainFailures % 25 === 0) {
            console.warn(`[StudioLiveStage] stage drain failed ×${drainFailures} for ${run.state.sessionId}: ${error instanceof Error ? error.message : String(error)}`);
          }
        });
    }, pollMs);
  }

  function presentInteraction(sessionId: string, request: unknown): 'presented' | 'busy' | 'declined' {
    currentSettings = deps.getSettings();
    if (!currentSettings.enabled) return 'declined';
    const run = runs.get(sessionId);
    if (!run) return 'declined';
    const candidate = request && typeof request === 'object' && !Array.isArray(request)
      ? request as { requestId?: unknown; toolName?: unknown; toolInput?: Record<string, unknown> | null; expiresAt?: unknown; timeoutDefault?: unknown }
      : {};
    const approvalTool = orderbookApprovalTool(candidate);
    if (approvalTool) {
      if (!run.finished && typeof candidate.requestId === 'string' && candidate.requestId.trim()) {
        run.orderbookApprovals.set(candidate.requestId, approvalTool);
        refreshOrderbookScene(run);
      }
      // Never queue a stage card or suppress the actual owner approval surface.
      return 'declined';
    }
    if (run.reportProjected || run.orderbookApprovals.size) return 'declined';
    if (run.state.interaction) return 'busy';
    const interaction = buildLiveStageInteraction(candidate, randomBytes(16).toString('hex'));
    if (!interaction) return 'declined';
    if (interaction.kind === 'ask') {
      try {
        void deps.activateStageTab?.(sessionId);
      } catch {
        // Best-effort stage tab reveal when asking the owner to choose.
      }
    }
    run.state = enrichChiefOfStaffState(run, presentLiveStageInteraction(run.state, interaction, now()));
    startInteractionPolling(run);
    schedulePatch(run);
    console.log(`[StudioLiveStage] present ${interaction.kind} ${interaction.requestId} on ${sessionId}'s stage`);
    return 'presented';
  }

  function clearInteraction(sessionId: string, requestId: string): 'cleared' | 'absent' {
    const run = runs.get(sessionId);
    if (!run) return 'absent';
    if (run.orderbookApprovals.delete(requestId)) {
      // Closing the card says nothing about the result. Wait for tool_result.
      if (!run.finished) refreshOrderbookScene(run);
      return 'absent';
    }
    const before = run.state.revision;
    run.state = dismissLiveStageInteraction(run.state, requestId);
    if (run.state.revision !== before) {
      stopInteractionPolling(run);
      schedulePatch(run);
      console.log(`[StudioLiveStage] clear ${requestId} from ${sessionId}'s stage`);
      return 'cleared';
    }
    return 'absent';
  }

  /** RequestIds whose stage card is currently showing (overlay dedup seed). */
  function listPresentedRequestIds(): string[] {
    const ids: string[] = [];
    for (const run of runs.values()) {
      if (run.state.interaction) ids.push(run.state.interaction.requestId);
    }
    return ids;
  }

  /**
   * Push delivery for a stage card click (stage → shell bridge → renderer →
   * main). Primary path alongside the poll fallback: locate the run whose
   * card matches the entry's requestId + token and run it through the same
   * validated resolve as the drain. Single-use is preserved — the first
   * delivery (push or poll) dismisses the card, so the second is rejected.
   */
  function acceptPushedInteraction(entry: unknown): boolean {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
    const record = entry as { requestId?: unknown; token?: unknown };
    const requestId = typeof record.requestId === 'string' ? record.requestId : '';
    if (!requestId) return false;
    for (const run of runs.values()) {
      const interaction = run.state.interaction;
      if (!interaction || interaction.requestId !== requestId) continue;
      if (record.token !== interaction.token) {
        console.warn(`[StudioLiveStage] pushed click token mismatch for ${requestId}`);
        return false;
      }
      return handleDrainedItem(run, entry);
    }
    console.warn(`[StudioLiveStage] pushed click for unknown interaction ${requestId}`);
    return false;
  }

  async function projectReport(
    input: BotBrowserProjectionInput,
    project: (stageTabId: number | null) => Promise<BotBrowserProjectionOutcome>,
  ): Promise<BotBrowserProjectionOutcome> {
    currentSettings = deps.getSettings();
    const run = runs.get(input.sessionId);
    if (!currentSettings.enabled || !run) return project(null);
    run.directorGeneration += 1;
    if (run.directorTimer) {
      clearTimeout(run.directorTimer);
      run.directorTimer = null;
    }
    run.directorDirty = false;
    // The report URI travels in stage state (never baked into the page): the
    // stage's report button opens the showcase tab that receives the report.
    const reportUri = previewMetaappUriForPath(input.localPath);
    commitRunState(run, reportReadyLiveStage(run.state, reportUri, now()));
    schedulePatch(run);
    await run.queue;
    try {
      // Reports land in the session's showcase role (main.ts wires role +
      // reveal); the stage tab is never the report's target anymore.
      const outcome = await project(null);
      run.reportProjected = true;
      stopInteractionPolling(run);
      return outcome;
    } catch (error) {
      commitRunState(run, liveStageError(run.state, undefined, now()));
      schedulePatch(run);
      throw error;
    }
  }

  /**
   * The materialized persistent stage entry for the current template
   * resolution — the IPC prewarm path (`studio:liveStage:getStageEntry`).
   * Idempotent; returns null when no stageRoot is configured.
   */
  function getStageEntry(): { uri: string } | null {
    const entry = entryForTemplate(resolveTurnTemplate());
    return entry ? { uri: entry.uri } : null;
  }

  function updateSettings(settings: StudioLiveStageSettings): void {
    currentSettings = settings;
    for (const run of runs.values()) {
      run.state.enabled = settings.enabled;
      run.state.metrics.directorEnabled = settings.directorEnabled;
      run.directorGeneration += 1;
      if (!settings.directorEnabled && run.directorTimer) {
        clearTimeout(run.directorTimer);
        run.directorTimer = null;
        run.directorDirty = false;
      }
      schedulePatch(run);
    }
  }

  function forget(sessionId: string): void {
    const run = runs.get(sessionId);
    if (run) teardownRun(run);
    runs.delete(sessionId);
    removePersistedSessionStageState(sessionId);
    if (revealedSessionId === sessionId) {
      // The revealed session is gone: lift the hold instead of pinning every
      // other session's patch until some future reveal.
      revealedSessionId = null;
    }
  }

  function tracksSessionHud(run: LiveStageRun): boolean {
    // The ledger may park an interrupted trade just after the turn error arrives.
    return (!run.errored || !!run.state.orderbook)
      && (run.awaitingDelegation || run.state.taskHud?.hasSessionTasks === true
        || run.state.taskHud?.hasSessionReview === true);
  }

  function refreshRunHud(run: LiveStageRun): boolean {
    // A supervisor can dispatch a revision after the foreground turn finished.
    if (run.finished && !run.errored && !run.awaitingDelegation
        && (run.state.family === 'complete' || run.state.family === 'report-ready')) {
      const reopened = openDelegationsFor(run);
      if (reopened?.length) {
        run.awaitingDelegation = true;
        applyDelegationWait(run, reopened);
        scheduleDelegationRecheck(run);
        return true;
      }
    }
    // Reconcile the waiting scene with the same source on both board updates
    // and periodic checks. A changed scene already refreshes the HUD on commit.
    if (run.awaitingDelegation) {
      const delegations = openDelegationsFor(run);
      if (delegations?.length === 0) {
        clearDelegationWait(run);
        if (run.state.family === 'waiting') {
          commitRunState(run, completeLiveStage(run.state, now()));
          run.directorGeneration += 1;
          return true;
        }
      } else if (delegations && run.state.family === 'waiting') {
        const previous = run.state;
        applyDelegationWait(run, delegations);
        if (run.state !== previous) return true;
      }
      // The wait headline may be unchanged even as dispatch becomes work.
      if (revealedSessionId && revealedSessionId !== run.state.sessionId) return false;
    }
    run.companionsCache = null;
    const refreshed = enrichChiefOfStaffState(run, run.state);
    const signature = companionsSignatureFor(refreshed);
    const changed = signature !== run.companionsSignature;
    if (changed) {
      run.companionsSignature = signature;
      run.state = { ...refreshed, revision: run.state.revision + 1 };
    }
    syncCompanionsTimer(run);
    return changed;
  }

  function refreshChiefOfStaffHud(targetSessionId?: string): void {
    currentSettings = deps.getSettings();
    if (!currentSettings.enabled) return;
    const targets = targetSessionId
      ? (runs.has(targetSessionId) ? [runs.get(targetSessionId)!] : [])
      : [...runs.values()];
    for (const run of targets) {
      if (!run.state.enabled) continue;
      // A completed chat turn may still own work in the background. Only its
      // revealed session may refresh the shared page; hidden runs catch up on reveal.
      if (run.finished && (revealedSessionId !== run.state.sessionId || !tracksSessionHud(run))) continue;
      if (refreshRunHud(run)) schedulePatch(run);
    }
  }

  return {
    prepareSession,
    showSession,
    prepareDraft,
    observeMessage,
    observeMessageUpdate,
    observeComplete,
    observeError,
    presentInteraction,
    clearInteraction,
    listPresentedRequestIds,
    acceptPushedInteraction,
    projectReport,
    getStageEntry,
    updateSettings,
    refreshChiefOfStaffHud,
    forget,
    getState: (sessionId: string): LiveStageState | null => {
      const state = runs.get(sessionId)?.state;
      return state ? studioStageForDisplay(state) : null;
    },
    getRunInternals: (sessionId: string) => runs.get(sessionId) ?? null,
    dispose: () => {
      for (const run of runs.values()) {
        if (run.state.family !== 'idle' || run.state.reportUri) {
          persistSessionStageState(run.state.sessionId, run.state);
        }
        teardownRun(run);
      }
      runs.clear();
      // Last-chance synchronous write: the debounced flush may never have
      // fired, and nothing follows dispose.
      flushDiskSnapshotsNow();
    },
  };
}

export type StudioLiveStageService = ReturnType<typeof createStudioLiveStageService>;
