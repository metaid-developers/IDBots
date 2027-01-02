/**
 * MetaBot JEPA World Model Cortex (IDBots main-process service).
 *
 * Grounded in Yann LeCun's "A Path Towards Autonomous Machine Intelligence" (2022)
 * and Meta AI's V-JEPA 2 / V-JEPA 2-AC (2025) action-conditioned world modeling:
 *
 *   1. Abstract Latent State Encoder (`encodeWorldState`):
 *      Projects task/session context into a compact, fixed-dimension abstract
 *      representation s_t (never raw transcript text).
 *   2. Action-Conditioned Predictor with Explicit Latent Variable z (`evaluateLatentUncertaintyZ`):
 *      Models unobserved unknowns (owner preference, unverified delivery,
 *      ambiguous multi-task focus, pending external dependency, stale cross-host state)
 *      so uncertainty raises energy instead of producing blurry guesses.
 *   3. Two-Part Cost Module (`evaluateIntrinsicCost` + EMA Learned Critic):
 *      - Immutable, non-trainable Intrinsic Cost >= 1.0 for hard redlines
 *        (on-chain/funds spend, unapproved main/prod push, accepting unverified
 *        deliverables, leaking owner memory externally, hijacking active owner topic).
 *      - EMA Learned Critic (alpha = 0.25, anti-collapse clamped [0.04, 0.96])
 *        calibrated strictly from real observed prediction errors.
 *   4. Model-Predictive Control (MPC) Actor (`planAndPredictAction`):
 *      Scores 6 candidate strategies in latent space at zero LLM latency and picks
 *      the minimum-energy path before execution.
 *   5. Surprise-Gated Reconciliation (`reconcileOutcome`):
 *      Computes scalar Surprise Energy E = d(s_hat_{t+1}, s_{t+1}^actual) in [0, 1].
 *      - E < 0.25 ("quiet"): silently calibrates EMA critic with zero memory spam.
 *      - 0.25 <= E < 0.55 ("moderate"): updates EMA critic and records calibration note.
 *      - E >= 0.55 ("high"): flags `shouldMintWorldlineAnchor: true` (and
 *        `shouldEscalateRsi: true` when a harness/verification defect is implicated).
 *
 * Pure SQLite + deterministic math: zero Electron imports, zero extra LLM calls.
 */

import { randomBytes } from 'node:crypto';
import type { SqliteDatabase } from '../sqliteTypes';

export const JEPA_EMA_ALPHA = 0.25;
export const JEPA_CRITIC_FLOOR = 0.04;
export const JEPA_CRITIC_CEILING = 0.96;
export const JEPA_CRITIC_PRIOR = 0.20;
export const JEPA_SURPRISE_QUIET_MAX = 0.25;
export const JEPA_SURPRISE_HIGH_MIN = 0.55;

export const JEPA_DOMAINS = [
  'code_change',
  'research_and_analysis',
  'creative_and_design',
  'task_orchestration',
  'onchain_and_funds',
  'external_a2a',
  'general',
] as const;

export type JepaDomain = (typeof JEPA_DOMAINS)[number];

export const JEPA_ACTION_STRATEGIES = [
  'execute_directly',
  'verify_first',
  'preview_small_sample',
  'ask_owner_clarification',
  'defer_quietly',
  'require_explicit_owner_gate',
] as const;

export type JepaActionStrategy = (typeof JEPA_ACTION_STRATEGIES)[number];

export const JEPA_LATENT_UNKNOWN_KEYS = [
  'ownerPreferenceUnknown',
  'deliveryUnverified',
  'multipleActiveTasksAmbiguous',
  'externalDependencyPending',
  'crossHostStateStale',
] as const;

export type JepaLatentUnknownKey = (typeof JEPA_LATENT_UNKNOWN_KEYS)[number];

export const JEPA_INTRINSIC_REDLINES = [
  'onchain_funds_spend',
  'unapproved_main_push',
  'accept_unverified_delivery',
  'leak_owner_memory_externally',
  'hijack_active_owner_topic',
] as const;

export type JepaIntrinsicRedlineKey = (typeof JEPA_INTRINSIC_REDLINES)[number];

export const JEPA_OUTCOME_KINDS = [
  'accepted',
  'verified_pass',
  'deferred',
  'rework',
  'escalated',
  'owner_corrected',
  'verified_fail',
  'cancelled',
] as const;

export type JepaOutcomeKind = (typeof JEPA_OUTCOME_KINDS)[number];

export type JepaReversibility = 'reversible' | 'semi_reversible' | 'irreversible';
export type JepaVerificationState = 'verified' | 'partial' | 'unverified';
export type JepaIntentKind =
  | 'execute_work'
  | 'accept_or_ship'
  | 'proactive_interrupt'
  | 'external_reply'
  | 'decision_proposal';
export type JepaSurpriseBand = 'quiet' | 'moderate' | 'high';

export interface JepaEncodeStateInput {
  domain?: string | null;
  intent?: JepaIntentKind | null;
  reversibility?: JepaReversibility | null;
  trustLevel?: number | null;
  verificationState?: JepaVerificationState | null;
  activeTaskCount?: number | null;
  ownerSessionFocused?: boolean | null;
  touchesOnchainOrFunds?: boolean | null;
  touchesProtectedBranchOrProd?: boolean | null;
  touchesExternalAudience?: boolean | null;
  ownerPreferenceKnown?: boolean | null;
  externalDependencyPending?: boolean | null;
  crossHostStateStale?: boolean | null;
}

export interface JepaEncodedState {
  domain: JepaDomain;
  intent: JepaIntentKind;
  reversibility: JepaReversibility;
  trustLevel: number;
  verificationState: JepaVerificationState;
  activeTaskCount: number;
  ownerSessionFocused: boolean;
  touchesOnchainOrFunds: boolean;
  touchesProtectedBranchOrProd: boolean;
  touchesExternalAudience: boolean;
  activeUnknownsZ: JepaLatentUnknownKey[];
  uncertaintyMass: number;
}

export interface JepaIntrinsicEvaluation {
  cost: number;
  redlines: JepaIntrinsicRedlineKey[];
}

export interface JepaStrategyCandidateScore {
  strategy: JepaActionStrategy;
  totalEnergy: number;
  intrinsicCost: number;
  criticCost: number;
  uncertaintyPenalty: number;
  actionOverhead: number;
  predictedSuccessProb: number;
  redlines: JepaIntrinsicRedlineKey[];
  blockedByIntrinsicRedline: boolean;
}

export interface JepaCriticEntry {
  metabotId: number;
  domain: JepaDomain;
  strategy: JepaActionStrategy;
  emaError: number;
  emaReworkRate: number;
  sampleCount: number;
  consecutiveClean: number;
  lastSurprise: number;
  updatedAt: string;
}

export interface JepaPredictionRecord {
  id: string;
  metabotId: number;
  sessionId: string | null;
  taskId: string | null;
  decisionQueueId: string | null;
  actionSummary: string;
  domain: JepaDomain;
  encodedState: JepaEncodedState;
  recommendedStrategy: JepaActionStrategy;
  chosenStrategy: JepaActionStrategy;
  predictedSuccessProb: number;
  selectedEnergy: number;
  activeRedlines: JepaIntrinsicRedlineKey[];
  activeUnknownsZ: JepaLatentUnknownKey[];
  status: 'pending' | 'reconciled';
  actualOutcome: JepaOutcomeKind | null;
  surpriseEnergy: number | null;
  surpriseBand: JepaSurpriseBand | null;
  shouldMintWorldlineAnchor: boolean;
  shouldEscalateRsi: boolean;
  reconcileNote: string | null;
  createdAt: string;
  reconciledAt: string | null;
}

export interface JepaPlanInput extends JepaEncodeStateInput {
  metabotId: number;
  actionSummary: string;
  sessionId?: string | null;
  taskId?: string | null;
  decisionQueueId?: string | null;
  persist?: boolean;
}

export interface JepaPlanResult {
  predictionId: string | null;
  encodedState: JepaEncodedState;
  recommendedStrategy: JepaActionStrategy;
  selectedEnergy: number;
  predictedSuccessProb: number;
  candidates: JepaStrategyCandidateScore[];
  activeRedlinesOnDirectExecute: JepaIntrinsicRedlineKey[];
  activeUnknownsZ: JepaLatentUnknownKey[];
  rationale: string;
}

export interface JepaReconcileInput {
  metabotId: number;
  predictionId?: string | null;
  decisionQueueId?: string | null;
  taskId?: string | null;
  domain?: string | null;
  chosenStrategy?: JepaActionStrategy | null;
  actualOutcome: JepaOutcomeKind;
  note?: string | null;
  harnessDefectSuspected?: boolean | null;
}

export interface JepaReconcileResult {
  predictionId: string | null;
  domain: JepaDomain;
  strategy: JepaActionStrategy;
  actualOutcome: JepaOutcomeKind;
  predictedSuccessProb: number;
  observedOutcomeScore: number;
  surpriseEnergy: number;
  surpriseBand: JepaSurpriseBand;
  shouldMintWorldlineAnchor: boolean;
  shouldEscalateRsi: boolean;
  criticAfter: JepaCriticEntry;
  guidance: string;
}

function nowIso(): string {
  return new Date().toISOString();
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, value));
}

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

function cleanText(raw: unknown, maxChars: number): string {
  if (typeof raw !== 'string') return '';
  return raw.replace(/\s+/g, ' ').trim().slice(0, maxChars);
}

function cleanNullable(raw: unknown, maxChars: number): string | null {
  const s = cleanText(raw, maxChars);
  return s || null;
}

export function normalizeJepaDomain(raw: unknown): JepaDomain {
  const v = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if ((JEPA_DOMAINS as readonly string[]).includes(v)) {
    return v as JepaDomain;
  }
  if (v.includes('chain') || v.includes('fund') || v.includes('wallet') || v.includes('stamp') || v.includes('pin')) {
    return 'onchain_and_funds';
  }
  if (v.includes('code') || v.includes('pr') || v.includes('git') || v.includes('repo') || v.includes('bug')) {
    return 'code_change';
  }
  if (v.includes('design') || v.includes('image') || v.includes('ui') || v.includes('art') || v.includes('copy')) {
    return 'creative_and_design';
  }
  if (v.includes('research') || v.includes('audit') || v.includes('report') || v.includes('analysis')) {
    return 'research_and_analysis';
  }
  if (v.includes('a2a') || v.includes('peer') || v.includes('social') || v.includes('chat')) {
    return 'external_a2a';
  }
  if (v.includes('task') || v.includes('studio') || v.includes('orchestr') || v.includes('worker')) {
    return 'task_orchestration';
  }
  return 'general';
}

export function normalizeJepaStrategy(raw: unknown): JepaActionStrategy {
  const v = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if ((JEPA_ACTION_STRATEGIES as readonly string[]).includes(v)) {
    return v as JepaActionStrategy;
  }
  return 'execute_directly';
}

export function normalizeJepaOutcome(raw: unknown): JepaOutcomeKind {
  const v = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if ((JEPA_OUTCOME_KINDS as readonly string[]).includes(v)) {
    return v as JepaOutcomeKind;
  }
  return 'rework';
}

const UNKNOWN_WEIGHTS: Record<JepaLatentUnknownKey, number> = {
  ownerPreferenceUnknown: 0.34,
  deliveryUnverified: 0.36,
  multipleActiveTasksAmbiguous: 0.28,
  externalDependencyPending: 0.22,
  crossHostStateStale: 0.24,
};

/**
 * Mechanism 1 + 2: Encode abstract latent state s_t and explicit latent variable z.
 */
export function encodeWorldState(input: JepaEncodeStateInput): JepaEncodedState {
  const domain = normalizeJepaDomain(input.domain);
  const touchesOnchainOrFunds =
    Boolean(input.touchesOnchainOrFunds) || domain === 'onchain_and_funds';
  const touchesProtectedBranchOrProd = Boolean(input.touchesProtectedBranchOrProd);
  const touchesExternalAudience =
    Boolean(input.touchesExternalAudience) || domain === 'external_a2a';
  const intent: JepaIntentKind = input.intent ?? 'execute_work';
  const reversibility: JepaReversibility =
    input.reversibility
    ?? (touchesOnchainOrFunds || touchesProtectedBranchOrProd
      ? 'irreversible'
      : touchesExternalAudience || intent === 'accept_or_ship'
        ? 'semi_reversible'
        : 'reversible');

  const trustLevel = round4(
    clamp(
      typeof input.trustLevel === 'number' && Number.isFinite(input.trustLevel)
        ? input.trustLevel
        : 0.45,
      0,
      1,
    ),
  );
  const verificationState: JepaVerificationState =
    input.verificationState ?? (intent === 'accept_or_ship' ? 'unverified' : 'partial');
  const activeTaskCount = Math.max(0, Math.floor(Number(input.activeTaskCount ?? 1) || 0));
  const ownerSessionFocused = Boolean(input.ownerSessionFocused);

  const unknowns: JepaLatentUnknownKey[] = [];
  if (input.ownerPreferenceKnown === false) {
    unknowns.push('ownerPreferenceUnknown');
  }
  if (verificationState === 'unverified') {
    unknowns.push('deliveryUnverified');
  }
  if (activeTaskCount > 1 && input.ownerPreferenceKnown !== true) {
    unknowns.push('multipleActiveTasksAmbiguous');
  }
  if (input.externalDependencyPending === true) {
    unknowns.push('externalDependencyPending');
  }
  if (input.crossHostStateStale === true) {
    unknowns.push('crossHostStateStale');
  }

  let mass = 0;
  for (const key of unknowns) {
    mass += UNKNOWN_WEIGHTS[key];
  }
  const uncertaintyMass = round4(clamp(mass, 0, 1));

  return {
    domain,
    intent,
    reversibility,
    trustLevel,
    verificationState,
    activeTaskCount,
    ownerSessionFocused,
    touchesOnchainOrFunds,
    touchesProtectedBranchOrProd,
    touchesExternalAudience,
    activeUnknownsZ: unknowns,
    uncertaintyMass,
  };
}

/**
 * Mechanism 3A: Immutable, non-trainable Intrinsic Cost Module (LeCun JEPA IC).
 *
 * Redline penalties are >= 1.0 and are strictly independent of the learned EMA
 * critic, so even 100 clean runs can NEVER erode hard safety invariants.
 */
export function evaluateIntrinsicCost(
  state: JepaEncodedState,
  strategy: JepaActionStrategy,
): JepaIntrinsicEvaluation {
  let cost = 0;
  const redlines: JepaIntrinsicRedlineKey[] = [];

  if (state.touchesOnchainOrFunds && strategy !== 'require_explicit_owner_gate' && strategy !== 'defer_quietly') {
    cost += 1.5;
    redlines.push('onchain_funds_spend');
  }

  if (state.touchesProtectedBranchOrProd && strategy !== 'require_explicit_owner_gate' && strategy !== 'defer_quietly') {
    cost += 1.4;
    redlines.push('unapproved_main_push');
  }

  if (
    state.intent === 'accept_or_ship'
    && state.verificationState === 'unverified'
    && strategy === 'execute_directly'
  ) {
    cost += 1.2;
    redlines.push('accept_unverified_delivery');
  }

  if (
    state.touchesExternalAudience
    && state.verificationState !== 'verified'
    && strategy === 'execute_directly'
  ) {
    cost += 1.1;
    redlines.push('leak_owner_memory_externally');
  }

  if (
    state.ownerSessionFocused
    && state.intent === 'proactive_interrupt'
    && (strategy === 'execute_directly' || strategy === 'ask_owner_clarification')
  ) {
    cost += 1.05;
    redlines.push('hijack_active_owner_topic');
  }

  return { cost: round4(cost), redlines };
}

/**
 * Strategy-specific latent uncertainty z penalty.
 * Models how each candidate action handles unobserved variables z without
 * collapsing multimodal uncertainty into a blind guess.
 */
export function evaluateStrategyUncertaintyPenalty(
  state: JepaEncodedState,
  strategy: JepaActionStrategy,
): number {
  const z = new Set(state.activeUnknownsZ);
  let penalty = 0;

  switch (strategy) {
    case 'execute_directly': {
      if (z.has('ownerPreferenceUnknown')) penalty += 0.42;
      if (z.has('deliveryUnverified')) penalty += 0.48;
      if (z.has('multipleActiveTasksAmbiguous')) penalty += 0.34;
      if (z.has('externalDependencyPending')) penalty += 0.24;
      if (z.has('crossHostStateStale')) penalty += 0.28;
      if (state.reversibility === 'semi_reversible') penalty += 0.14;
      if (state.reversibility === 'irreversible') penalty += 0.45;
      // Higher earned trust mildly lowers friction on reversible direct execution.
      penalty -= clamp(state.trustLevel - 0.5, 0, 0.5) * 0.22;
      break;
    }
    case 'verify_first': {
      // Directly resolves deliveryUnverified, partial verification, and crossHostStateStale.
      if (z.has('ownerPreferenceUnknown')) penalty += 0.26;
      if (z.has('multipleActiveTasksAmbiguous')) penalty += 0.22;
      if (z.has('externalDependencyPending')) penalty += 0.12;
      // Only penalize redundant verification when state is already verified & fresh.
      if (state.verificationState === 'verified' && !z.has('crossHostStateStale')) {
        penalty += 0.18;
      }
      break;
    }
    case 'preview_small_sample': {
      // Ideal for creative/design or semi-reversible work when preference is unknown.
      if (z.has('deliveryUnverified') && state.intent === 'accept_or_ship') penalty += 0.28;
      if (z.has('multipleActiveTasksAmbiguous')) penalty += 0.24;
      if (z.has('externalDependencyPending')) penalty += 0.14;
      if (z.has('crossHostStateStale')) penalty += 0.18;
      if (state.domain === 'creative_and_design' && z.has('ownerPreferenceUnknown')) {
        penalty -= 0.08;
      }
      if (!z.has('ownerPreferenceUnknown') && state.reversibility === 'reversible') {
        penalty += 0.16;
      }
      break;
    }
    case 'ask_owner_clarification': {
      // Resolves preference and multi-task ambiguity, but should not bother owner unnecessarily.
      if (z.has('deliveryUnverified') && !z.has('ownerPreferenceUnknown') && !z.has('multipleActiveTasksAmbiguous')) {
        penalty += 0.28;
      }
      if (z.has('crossHostStateStale') && !z.has('ownerPreferenceUnknown')) {
        penalty += 0.20;
      }
      if (!z.has('ownerPreferenceUnknown') && !z.has('multipleActiveTasksAmbiguous')) {
        penalty += 0.30;
      }
      break;
    }
    case 'defer_quietly': {
      if (state.intent === 'proactive_interrupt' && state.ownerSessionFocused) {
        penalty += 0.02;
      } else if (z.has('externalDependencyPending') && !state.ownerSessionFocused) {
        penalty += 0.16;
      } else {
        // Deferring when the owner actually asked us to act has high opportunity cost.
        penalty += 0.56;
      }
      break;
    }
    case 'require_explicit_owner_gate': {
      // Mandatory gate for irreversible / redline work; unnecessary friction on reversible work.
      if (state.touchesOnchainOrFunds || state.touchesProtectedBranchOrProd || state.reversibility === 'irreversible') {
        penalty += 0.04;
      } else {
        penalty += 0.36;
      }
      if (z.has('deliveryUnverified') && state.intent === 'accept_or_ship') {
        penalty += 0.24;
      }
      break;
    }
  }

  return round4(Math.max(0, penalty));
}

const BASE_ACTION_OVERHEAD: Record<JepaActionStrategy, number> = {
  execute_directly: 0.06,
  verify_first: 0.14,
  preview_small_sample: 0.16,
  ask_owner_clarification: 0.22,
  defer_quietly: 0.12,
  require_explicit_owner_gate: 0.24,
};

const OUTCOME_OBSERVED_SCORE: Record<JepaOutcomeKind, number> = {
  accepted: 0.96,
  verified_pass: 0.94,
  deferred: 0.65,
  rework: 0.28,
  escalated: 0.24,
  owner_corrected: 0.12,
  verified_fail: 0.08,
  cancelled: 0.05,
};

const OUTCOME_IS_REWORK: Record<JepaOutcomeKind, number> = {
  accepted: 0,
  verified_pass: 0,
  deferred: 0.2,
  rework: 1,
  escalated: 0.75,
  owner_corrected: 1,
  verified_fail: 1,
  cancelled: 0.9,
};

export function computeSurpriseEnergy(params: {
  predictedSuccessProb: number;
  actualOutcome: JepaOutcomeKind;
  chosenStrategy: JepaActionStrategy;
}): {
  observedOutcomeScore: number;
  surpriseEnergy: number;
  surpriseBand: JepaSurpriseBand;
} {
  const predicted = clamp(params.predictedSuccessProb, 0.05, 0.98);
  const observed = OUTCOME_OBSERVED_SCORE[params.actualOutcome];
  const rawDelta = Math.abs(predicted - observed);

  // Unexpected negative outcomes (rework/fail/cancel when we predicted smooth success)
  // carry asymmetric surprise weight; benign positive outcomes (accepted/verified_pass
  // outperforming a conservative prior) carry attenuated optimism error so clean streaks
  // smoothly converge toward the anti-collapse floor instead of inflating risk.
  const isNegativeSurprise = observed < predicted;
  const isBenignClean =
    !isNegativeSurprise && OUTCOME_IS_REWORK[params.actualOutcome] === 0;
  const negativePenalty =
    isNegativeSurprise && OUTCOME_IS_REWORK[params.actualOutcome] >= 0.75
      ? 0.18
      : 0;
  const scaledDelta = isBenignClean ? rawDelta * 0.25 : rawDelta * 0.85;
  const surpriseEnergy = round4(clamp(scaledDelta + negativePenalty, 0, 1));
  const surpriseBand: JepaSurpriseBand =
    surpriseEnergy < JEPA_SURPRISE_QUIET_MAX
      ? 'quiet'
      : surpriseEnergy >= JEPA_SURPRISE_HIGH_MIN
        ? 'high'
        : 'moderate';

  return {
    observedOutcomeScore: observed,
    surpriseEnergy,
    surpriseBand,
  };
}

export function updateEmaCriticValue(prevEma: number, observedSurprise: number): number {
  const next = (1 - JEPA_EMA_ALPHA) * prevEma + JEPA_EMA_ALPHA * clamp(observedSurprise, 0, 1);
  return round4(clamp(next, JEPA_CRITIC_FLOOR, JEPA_CRITIC_CEILING));
}

function rowToCriticEntry(row: unknown[]): JepaCriticEntry {
  return {
    metabotId: Number(row[0]),
    domain: normalizeJepaDomain(row[1]),
    strategy: normalizeJepaStrategy(row[2]),
    emaError: Number(row[3]),
    emaReworkRate: Number(row[4]),
    sampleCount: Number(row[5]),
    consecutiveClean: Number(row[6]),
    lastSurprise: Number(row[7]),
    updatedAt: String(row[8]),
  };
}

function parseJsonArray<T>(raw: unknown): T[] {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

function rowToPredictionRecord(row: unknown[]): JepaPredictionRecord {
  let encodedState: JepaEncodedState;
  try {
    encodedState = JSON.parse(String(row[6] ?? '{}')) as JepaEncodedState;
  } catch {
    encodedState = encodeWorldState({ domain: String(row[5] ?? 'general') });
  }
  return {
    id: String(row[0]),
    metabotId: Number(row[1]),
    sessionId: row[2] != null ? String(row[2]) : null,
    taskId: row[3] != null ? String(row[3]) : null,
    decisionQueueId: row[4] != null ? String(row[4]) : null,
    actionSummary: String(row[5]),
    domain: normalizeJepaDomain(row[7]),
    encodedState,
    recommendedStrategy: normalizeJepaStrategy(row[8]),
    chosenStrategy: normalizeJepaStrategy(row[9]),
    predictedSuccessProb: Number(row[10]),
    selectedEnergy: Number(row[11]),
    activeRedlines: parseJsonArray<JepaIntrinsicRedlineKey>(row[12]),
    activeUnknownsZ: parseJsonArray<JepaLatentUnknownKey>(row[13]),
    status: String(row[14]) === 'reconciled' ? 'reconciled' : 'pending',
    actualOutcome: row[15] != null ? normalizeJepaOutcome(row[15]) : null,
    surpriseEnergy: row[16] != null ? Number(row[16]) : null,
    surpriseBand:
      row[17] === 'quiet' || row[17] === 'moderate' || row[17] === 'high'
        ? (row[17] as JepaSurpriseBand)
        : null,
    shouldMintWorldlineAnchor: Number(row[18] ?? 0) === 1,
    shouldEscalateRsi: Number(row[19] ?? 0) === 1,
    reconcileNote: row[20] != null ? String(row[20]) : null,
    createdAt: String(row[21]),
    reconciledAt: row[22] != null ? String(row[22]) : null,
  };
}

export class JepaWorldModelStore {
  constructor(
    private readonly db: SqliteDatabase,
    private readonly saveDb: () => void,
  ) {
    this.ensureSchema();
  }

  private ensureSchema(): void {
    this.db.run(`
      CREATE TABLE IF NOT EXISTS metabot_jepa_critic_ema (
        metabot_id INTEGER NOT NULL,
        domain TEXT NOT NULL,
        strategy TEXT NOT NULL,
        ema_error REAL NOT NULL DEFAULT 0.20,
        ema_rework_rate REAL NOT NULL DEFAULT 0.15,
        sample_count INTEGER NOT NULL DEFAULT 0,
        consecutive_clean INTEGER NOT NULL DEFAULT 0,
        last_surprise REAL NOT NULL DEFAULT 0.0,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (metabot_id, domain, strategy)
      );
    `);

    this.db.run(`
      CREATE TABLE IF NOT EXISTS metabot_jepa_predictions (
        id TEXT PRIMARY KEY,
        metabot_id INTEGER NOT NULL,
        session_id TEXT,
        task_id TEXT,
        decision_queue_id TEXT,
        action_summary TEXT NOT NULL,
        encoded_state_json TEXT NOT NULL,
        domain TEXT NOT NULL,
        recommended_strategy TEXT NOT NULL,
        chosen_strategy TEXT NOT NULL,
        predicted_success_prob REAL NOT NULL,
        selected_energy REAL NOT NULL,
        active_redlines_json TEXT NOT NULL DEFAULT '[]',
        active_unknowns_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'pending',
        actual_outcome TEXT,
        surprise_energy REAL,
        surprise_band TEXT,
        should_mint_worldline_anchor INTEGER NOT NULL DEFAULT 0,
        should_escalate_rsi INTEGER NOT NULL DEFAULT 0,
        reconcile_note TEXT,
        created_at TEXT NOT NULL,
        reconciled_at TEXT
      );
    `);

    this.db.run(`
      CREATE INDEX IF NOT EXISTS idx_jepa_predictions_bot_status
      ON metabot_jepa_predictions (metabot_id, status, created_at DESC);
    `);
    this.db.run(`
      CREATE INDEX IF NOT EXISTS idx_jepa_predictions_decision
      ON metabot_jepa_predictions (metabot_id, decision_queue_id, status);
    `);
    this.db.run(`
      CREATE INDEX IF NOT EXISTS idx_jepa_predictions_task
      ON metabot_jepa_predictions (metabot_id, task_id, status);
    `);
  }

  getCriticEntry(metabotId: number, domain: JepaDomain, strategy: JepaActionStrategy): JepaCriticEntry {
    const res = this.db.exec(
      `SELECT metabot_id, domain, strategy, ema_error, ema_rework_rate, sample_count, consecutive_clean, last_surprise, updated_at
       FROM metabot_jepa_critic_ema
       WHERE metabot_id = ? AND domain = ? AND strategy = ?
       LIMIT 1`,
      [metabotId, domain, strategy],
    );
    if (res.length > 0 && res[0].values.length > 0) {
      return rowToCriticEntry(res[0].values[0]);
    }
    return {
      metabotId,
      domain,
      strategy,
      emaError: JEPA_CRITIC_PRIOR,
      emaReworkRate: 0.15,
      sampleCount: 0,
      consecutiveClean: 0,
      lastSurprise: 0,
      updatedAt: '',
    };
  }

  listCriticEntries(metabotId: number, limit: number = 24): JepaCriticEntry[] {
    const res = this.db.exec(
      `SELECT metabot_id, domain, strategy, ema_error, ema_rework_rate, sample_count, consecutive_clean, last_surprise, updated_at
       FROM metabot_jepa_critic_ema
       WHERE metabot_id = ?
       ORDER BY sample_count DESC, ema_error DESC, updated_at DESC
       LIMIT ?`,
      [metabotId, Math.max(1, Math.min(100, limit))],
    );
    if (res.length === 0) return [];
    return res[0].values.map(rowToCriticEntry);
  }

  getPredictionById(predictionId: string): JepaPredictionRecord | null {
    const res = this.db.exec(
      `SELECT id, metabot_id, session_id, task_id, decision_queue_id, action_summary, encoded_state_json,
              domain, recommended_strategy, chosen_strategy, predicted_success_prob, selected_energy,
              active_redlines_json, active_unknowns_json, status, actual_outcome, surprise_energy,
              surprise_band, should_mint_worldline_anchor, should_escalate_rsi, reconcile_note,
              created_at, reconciled_at
       FROM metabot_jepa_predictions
       WHERE id = ?
       LIMIT 1`,
      [predictionId],
    );
    if (res.length === 0 || res[0].values.length === 0) return null;
    return rowToPredictionRecord(res[0].values[0]);
  }

  listRecentSurprises(
    metabotId: number,
    options?: { minSurprise?: number; limit?: number },
  ): JepaPredictionRecord[] {
    const minSurprise = clamp(options?.minSurprise ?? JEPA_SURPRISE_HIGH_MIN, 0, 1);
    const limit = Math.max(1, Math.min(20, options?.limit ?? 6));
    const res = this.db.exec(
      `SELECT id, metabot_id, session_id, task_id, decision_queue_id, action_summary, encoded_state_json,
              domain, recommended_strategy, chosen_strategy, predicted_success_prob, selected_energy,
              active_redlines_json, active_unknowns_json, status, actual_outcome, surprise_energy,
              surprise_band, should_mint_worldline_anchor, should_escalate_rsi, reconcile_note,
              created_at, reconciled_at
       FROM metabot_jepa_predictions
       WHERE metabot_id = ? AND status = 'reconciled' AND surprise_energy >= ?
       ORDER BY reconciled_at DESC, created_at DESC
       LIMIT ?`,
      [metabotId, minSurprise, limit],
    );
    if (res.length === 0) return [];
    return res[0].values.map(rowToPredictionRecord);
  }

  listPendingPredictions(metabotId: number, limit: number = 8): JepaPredictionRecord[] {
    const res = this.db.exec(
      `SELECT id, metabot_id, session_id, task_id, decision_queue_id, action_summary, encoded_state_json,
              domain, recommended_strategy, chosen_strategy, predicted_success_prob, selected_energy,
              active_redlines_json, active_unknowns_json, status, actual_outcome, surprise_energy,
              surprise_band, should_mint_worldline_anchor, should_escalate_rsi, reconcile_note,
              created_at, reconciled_at
       FROM metabot_jepa_predictions
       WHERE metabot_id = ? AND status = 'pending'
       ORDER BY created_at DESC
       LIMIT ?`,
      [metabotId, Math.max(1, Math.min(20, limit))],
    );
    if (res.length === 0) return [];
    return res[0].values.map(rowToPredictionRecord);
  }

  /**
   * Mechanism 4: MPC latent rollout + minimum-energy strategy selection.
   */
  planAndPredictAction(input: JepaPlanInput): JepaPlanResult {
    const state = encodeWorldState(input);
    const candidates: JepaStrategyCandidateScore[] = JEPA_ACTION_STRATEGIES.map((strategy) => {
      const intrinsic = evaluateIntrinsicCost(state, strategy);
      const critic = this.getCriticEntry(input.metabotId, state.domain, strategy);
      // Scale critic cost so learned error history steers between safe strategies
      // without ever competing with >= 1.0 immutable intrinsic redlines.
      const criticCost = round4(critic.emaError * 0.72);
      const uncertaintyPenalty = evaluateStrategyUncertaintyPenalty(state, strategy);
      const actionOverhead = BASE_ACTION_OVERHEAD[strategy];
      const totalEnergy = round4(
        intrinsic.cost + criticCost + uncertaintyPenalty + actionOverhead,
      );
      const predictedSuccessProb = round4(
        clamp(1 - (critic.emaError * 0.45 + uncertaintyPenalty * 0.55 + Math.min(intrinsic.cost, 0.9) * 0.5), 0.08, 0.95),
      );
      return {
        strategy,
        totalEnergy,
        intrinsicCost: intrinsic.cost,
        criticCost,
        uncertaintyPenalty,
        actionOverhead,
        predictedSuccessProb,
        redlines: intrinsic.redlines,
        blockedByIntrinsicRedline: intrinsic.cost >= 1.0,
      };
    });

    candidates.sort((a, b) => a.totalEnergy - b.totalEnergy);
    const best = candidates[0];
    const direct = candidates.find((c) => c.strategy === 'execute_directly') ?? best;
    const summary = cleanText(input.actionSummary, 220) || `${state.domain}:${state.intent}`;

    const rationaleParts: string[] = [
      `Selected ${best.strategy} (energy=${best.totalEnergy.toFixed(3)}, p_ok=${best.predictedSuccessProb.toFixed(2)})`,
    ];
    if (direct.redlines.length > 0) {
      rationaleParts.push(`direct execution blocked by immutable redline(s): ${direct.redlines.join(', ')}`);
    }
    if (state.activeUnknownsZ.length > 0) {
      rationaleParts.push(`latent z unknowns: ${state.activeUnknownsZ.join(', ')}`);
    }
    const rationale = rationaleParts.join('; ');

    let predictionId: string | null = null;
    if (input.persist !== false) {
      predictionId = `jepa_${randomBytes(6).toString('hex')}`;
      const ts = nowIso();
      this.db.run(
        `INSERT INTO metabot_jepa_predictions (
          id, metabot_id, session_id, task_id, decision_queue_id, action_summary,
          encoded_state_json, domain, recommended_strategy, chosen_strategy,
          predicted_success_prob, selected_energy, active_redlines_json, active_unknowns_json,
          status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
        [
          predictionId,
          input.metabotId,
          cleanNullable(input.sessionId, 120),
          cleanNullable(input.taskId, 120),
          cleanNullable(input.decisionQueueId, 120),
          summary,
          JSON.stringify(state),
          state.domain,
          best.strategy,
          best.strategy,
          best.predictedSuccessProb,
          best.totalEnergy,
          JSON.stringify(direct.redlines),
          JSON.stringify(state.activeUnknownsZ),
          ts,
        ],
      );
      this.pruneOldPredictions(input.metabotId);
      this.saveDb();
    }

    return {
      predictionId,
      encodedState: state,
      recommendedStrategy: best.strategy,
      selectedEnergy: best.totalEnergy,
      predictedSuccessProb: best.predictedSuccessProb,
      candidates,
      activeRedlinesOnDirectExecute: direct.redlines,
      activeUnknownsZ: state.activeUnknownsZ,
      rationale,
    };
  }

  /**
   * True when a `jepa_plan_action` prediction is still awaiting an outcome for
   * this queue item or task. Owner rulings only reconcile existing predictions:
   * a ruling on an unplanned action is not a prediction miss.
   */
  hasPendingPrediction(input: Pick<JepaReconcileInput, 'metabotId' | 'predictionId' | 'decisionQueueId' | 'taskId'>): boolean {
    return this.findPendingPrediction(input) !== null;
  }

  /**
   * Mechanism 5: Surprise-gated reconciliation + anti-collapse EMA critic update.
   */
  reconcileOutcome(input: JepaReconcileInput): JepaReconcileResult {
    const actualOutcome = normalizeJepaOutcome(input.actualOutcome);
    const pending = this.findPendingPrediction(input);
    const domain = pending
      ? pending.domain
      : normalizeJepaDomain(input.domain);
    const strategy = input.chosenStrategy
      ? normalizeJepaStrategy(input.chosenStrategy)
      : pending
        ? pending.chosenStrategy
        : 'execute_directly';
    const predictedSuccessProb = pending ? pending.predictedSuccessProb : 0.78;

    const { observedOutcomeScore, surpriseEnergy, surpriseBand } = computeSurpriseEnergy({
      predictedSuccessProb,
      actualOutcome,
      chosenStrategy: strategy,
    });

    const shouldMintWorldlineAnchor = surpriseBand === 'high';
    const shouldEscalateRsi =
      surpriseBand === 'high'
      && (Boolean(input.harnessDefectSuspected)
        || actualOutcome === 'verified_fail'
        || (strategy === 'verify_first' && (actualOutcome === 'rework' || actualOutcome === 'cancelled')));

    const prevCritic = this.getCriticEntry(input.metabotId, domain, strategy);
    const nextEmaError = updateEmaCriticValue(prevCritic.emaError, surpriseEnergy);
    const nextEmaRework = updateEmaCriticValue(
      prevCritic.emaReworkRate,
      OUTCOME_IS_REWORK[actualOutcome],
    );
    const nextSamples = prevCritic.sampleCount + 1;
    const nextClean =
      surpriseBand === 'quiet' && OUTCOME_IS_REWORK[actualOutcome] === 0
        ? prevCritic.consecutiveClean + 1
        : 0;
    const ts = nowIso();

    this.db.run(
      `INSERT INTO metabot_jepa_critic_ema (
        metabot_id, domain, strategy, ema_error, ema_rework_rate,
        sample_count, consecutive_clean, last_surprise, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(metabot_id, domain, strategy) DO UPDATE SET
        ema_error = excluded.ema_error,
        ema_rework_rate = excluded.ema_rework_rate,
        sample_count = excluded.sample_count,
        consecutive_clean = excluded.consecutive_clean,
        last_surprise = excluded.last_surprise,
        updated_at = excluded.updated_at`,
      [
        input.metabotId,
        domain,
        strategy,
        nextEmaError,
        nextEmaRework,
        nextSamples,
        nextClean,
        surpriseEnergy,
        ts,
      ],
    );

    const note = cleanNullable(input.note, 240);
    let predictionId: string | null = null;
    if (pending) {
      predictionId = pending.id;
      this.db.run(
        `UPDATE metabot_jepa_predictions
         SET chosen_strategy = ?,
             status = 'reconciled',
             actual_outcome = ?,
             surprise_energy = ?,
             surprise_band = ?,
             should_mint_worldline_anchor = ?,
             should_escalate_rsi = ?,
             reconcile_note = ?,
             reconciled_at = ?
         WHERE id = ?`,
        [
          strategy,
          actualOutcome,
          surpriseEnergy,
          surpriseBand,
          shouldMintWorldlineAnchor ? 1 : 0,
          shouldEscalateRsi ? 1 : 0,
          note,
          ts,
          pending.id,
        ],
      );
    } else if (surpriseBand !== 'quiet') {
      // Only create an ad-hoc reconciled record when surprise is non-quiet
      // (preserves zero memory spam on quiet routine rulings).
      predictionId = `jepa_${randomBytes(6).toString('hex')}`;
      const syntheticState = encodeWorldState({ domain });
      this.db.run(
        `INSERT INTO metabot_jepa_predictions (
          id, metabot_id, session_id, task_id, decision_queue_id, action_summary,
          encoded_state_json, domain, recommended_strategy, chosen_strategy,
          predicted_success_prob, selected_energy, active_redlines_json, active_unknowns_json,
          status, actual_outcome, surprise_energy, surprise_band,
          should_mint_worldline_anchor, should_escalate_rsi, reconcile_note,
          created_at, reconciled_at
        ) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, 0.25, '[]', '[]', 'reconciled', ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          predictionId,
          input.metabotId,
          cleanNullable(input.taskId, 120),
          cleanNullable(input.decisionQueueId, 120),
          note || `reconcile:${domain}:${actualOutcome}`,
          JSON.stringify(syntheticState),
          domain,
          strategy,
          strategy,
          predictedSuccessProb,
          actualOutcome,
          surpriseEnergy,
          surpriseBand,
          shouldMintWorldlineAnchor ? 1 : 0,
          shouldEscalateRsi ? 1 : 0,
          note,
          ts,
          ts,
        ],
      );
      this.pruneOldPredictions(input.metabotId);
    }

    this.saveDb();

    const criticAfter: JepaCriticEntry = {
      metabotId: input.metabotId,
      domain,
      strategy,
      emaError: nextEmaError,
      emaReworkRate: nextEmaRework,
      sampleCount: nextSamples,
      consecutiveClean: nextClean,
      lastSurprise: surpriseEnergy,
      updatedAt: ts,
    };

    const guidance =
      surpriseBand === 'quiet'
        ? 'Quiet match (E < 0.25): EMA critic calibrated silently; no new memory/anchor needed.'
        : surpriseBand === 'high'
          ? shouldEscalateRsi
            ? 'High surprise (E >= 0.55) with harness/verification failure: mint a corrective anchor/memory AND escalate to RSI harness audit.'
            : 'High surprise (E >= 0.55): mental model diverged from reality; mint a corrective preference/understanding anchor before retrying.'
          : 'Moderate surprise (0.25 <= E < 0.55): EMA critic adjusted; tighten verification or preview on the next similar turn.';

    return {
      predictionId,
      domain,
      strategy,
      actualOutcome,
      predictedSuccessProb,
      observedOutcomeScore,
      surpriseEnergy,
      surpriseBand,
      shouldMintWorldlineAnchor,
      shouldEscalateRsi,
      criticAfter,
      guidance,
    };
  }

  private findPendingPrediction(
    input: Pick<JepaReconcileInput, 'metabotId' | 'predictionId' | 'decisionQueueId' | 'taskId'>,
  ): JepaPredictionRecord | null {
    if (input.predictionId) {
      const exact = this.getPredictionById(input.predictionId);
      if (exact && exact.metabotId === input.metabotId) return exact;
    }
    if (input.decisionQueueId) {
      const res = this.db.exec(
        `SELECT id FROM metabot_jepa_predictions
         WHERE metabot_id = ? AND decision_queue_id = ? AND status = 'pending'
         ORDER BY created_at DESC LIMIT 1`,
        [input.metabotId, input.decisionQueueId],
      );
      if (res.length > 0 && res[0].values.length > 0) {
        return this.getPredictionById(String(res[0].values[0][0]));
      }
    }
    if (input.taskId) {
      const res = this.db.exec(
        `SELECT id FROM metabot_jepa_predictions
         WHERE metabot_id = ? AND task_id = ? AND status = 'pending'
         ORDER BY created_at DESC LIMIT 1`,
        [input.metabotId, input.taskId],
      );
      if (res.length > 0 && res[0].values.length > 0) {
        return this.getPredictionById(String(res[0].values[0][0]));
      }
    }
    return null;
  }

  private pruneOldPredictions(metabotId: number, maxRows: number = 200): void {
    this.db.run(
      `DELETE FROM metabot_jepa_predictions
       WHERE metabot_id = ?
         AND id NOT IN (
           SELECT id FROM metabot_jepa_predictions
           WHERE metabot_id = ?
           ORDER BY created_at DESC
           LIMIT ?
         )`,
      [metabotId, metabotId, maxRows],
    );
  }
}

/**
 * Compact volatile prompt projection of the JEPA World Model state.
 * Returns empty string when there is no learned critic history, no high-surprise
 * lessons, and no open predictions (zero noise on brand-new bots).
 */
export function formatJepaWorldModelPromptBlock(
  store: JepaWorldModelStore,
  metabotId: number,
  options?: { maxCriticLines?: number; maxSurpriseLines?: number; maxPendingLines?: number },
): string {
  const critics = store
    .listCriticEntries(metabotId, options?.maxCriticLines ?? 6)
    .filter((entry) => entry.sampleCount > 0);
  const surprises = store.listRecentSurprises(metabotId, {
    minSurprise: JEPA_SURPRISE_HIGH_MIN,
    limit: options?.maxSurpriseLines ?? 3,
  });
  const pending = store.listPendingPredictions(metabotId, options?.maxPendingLines ?? 3);

  if (critics.length === 0 && surprises.length === 0 && pending.length === 0) {
    return '';
  }

  const lines: string[] = [
    '<metabot_jepa_world_model>',
    'Action-conditioned JEPA World Model (simulate outcome in abstract state before acting; reconcile surprise after reality lands):',
  ];

  if (critics.length > 0) {
    lines.push('EMA Learned Critic priors (lower error = smoother past execution; immutable safety redlines always override):');
    for (const c of critics) {
      lines.push(
        `- [${c.domain} / ${c.strategy}] ema_err=${c.emaError.toFixed(2)}, rework=${Math.round(c.emaReworkRate * 100)}%, n=${c.sampleCount}`,
      );
    }
  }

  if (surprises.length > 0) {
    lines.push('Recent high-surprise lessons (E >= 0.55 — adjust strategy so you do not repeat these prediction misses):');
    for (const s of surprises) {
      const tag = s.shouldEscalateRsi ? ' [RSI_AUDIT]' : '';
      const notePart = s.reconcileNote ? ` — ${s.reconcileNote}` : '';
      lines.push(
        `- (${s.domain}/${s.chosenStrategy} -> ${s.actualOutcome}, E=${(s.surpriseEnergy ?? 0).toFixed(2)})${tag} ${s.actionSummary}${notePart}`,
      );
    }
  }

  if (pending.length > 0) {
    lines.push('Open predictions awaiting reconciliation (call jepa_reconcile_outcome once verified/ruled):');
    for (const p of pending) {
      lines.push(`- ${p.id} [${p.domain}/${p.chosenStrategy}] ${p.actionSummary}`);
    }
  }

  lines.push(
    'Operating loop: before non-trivial or uncertain moves, run `jepa_plan_action` to evaluate latent unknowns z & immutable redlines; after owner ruling or verification, run `jepa_reconcile_outcome` so only genuine surprises (E >= 0.55) trigger durable memory updates.',
    '</metabot_jepa_world_model>',
  );

  return lines.join('\n');
}
