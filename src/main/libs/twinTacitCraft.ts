/**
 * TwinBot tacit engineering craft & structural orchestration reflexes.
 *
 * Distills high-agency engineering judgment into a lightweight, lazily mounted
 * capability for IDBots Twin sessions operating against real environments
 * (workspaces, git repos, tests, browsers, local Worker rosters):
 *
 * - Casual / non-dev Studio chat pays 0 bytes (Tier 0 -> Tier 1 monotonic
 *   activation mirrors metawebPromptTier.ts and keeps the prefix cache stable).
 * - Structural stop-loss (`buildPremiseCheckGuard`) stays 0 bytes until the
 *   same orchestration step fails >= 2 times or enters a >= 3-attempt rework
 *   loop, then fires `<premise_check_required>` directly from host state.
 * - Workspace probing (`probeWorkspaceEnvironment`) is read-only and bounded
 *   to cheap top-level checks so Twin knows which concrete verification levers
 *   exist without guessing.
 */

import fs from 'node:fs';
import path from 'node:path';

export type TacitCraftTier = 0 | 1;
export type TacitCraftMode = 'tiered' | 'always' | 'off';
export type TacitCraftSurface = 'studio' | 'botworks' | 'supervision';

export interface WorkspaceEnvironmentSignals {
  readonly isGitRepo: boolean;
  readonly hasPackageJson: boolean;
  readonly verifyCommands: readonly string[];
  readonly hasBrowserPreview: boolean;
  readonly localWorkerCount: number;
}

export interface StepFailureSummary {
  readonly stepId: string;
  readonly workerName: string;
  readonly failedCount: number;
  readonly totalAttempts: number;
  readonly recentReasons: readonly string[];
}

export interface AttemptLike {
  readonly id?: string;
  readonly stepId: string;
  readonly status: string;
  readonly error?: string | null;
}

/**
 * Tools whose invocation proves the Twin session has entered an actionable
 * engineering / delegation environment (Tier 0 -> Tier 1 trigger).
 * Casual, social, wallet, and web-search tools are deliberately excluded.
 */
export const TACIT_CRAFT_TRIGGER_TOOLS: ReadonlySet<string> = new Set([
  // Direct workspace inspection & editing (built-in DSH tools)
  'bash',
  'Bash',
  'read',
  'Read',
  'edit',
  'Edit',
  'write',
  'Write',
  'multiedit',
  'MultiEdit',
  'grep',
  'Grep',
  'glob',
  'Glob',
  // Twin orchestration & verification tools
  'local_worker_delegate',
  'task_create',
  'task_subtask_verify',
  'twin_task_reassign',
  'twin_task_status',
  'twin_task_accept',
]);

export function nextTacitCraftTier(
  current: TacitCraftTier,
  calledToolName: string,
): TacitCraftTier {
  return current === 1 || TACIT_CRAFT_TRIGGER_TOOLS.has(calledToolName)
    ? 1
    : current;
}

export function shouldIncludeTacitCraft(
  mode: TacitCraftMode,
  tier: TacitCraftTier,
): boolean {
  if (mode === 'always') return true;
  if (mode === 'off') return false;
  return tier >= 1;
}

const VERIFY_SCRIPT_PRIORITY = [
  'test',
  'typecheck',
  'check',
  'lint',
  'build',
] as const;

function safeExists(filePath: string): boolean {
  try {
    return fs.existsSync(filePath);
  } catch {
    return false;
  }
}

/**
 * Fast, read-only probe of top-level verification levers available in `cwd`.
 * Never executes commands or walks subdirectories; safe to call once per
 * session generation so the composed system prompt remains byte-stable.
 */
export function probeWorkspaceEnvironment(
  cwd: string | null | undefined,
  options: { hasBrowserPreview?: boolean; localWorkerCount?: number } = {},
): WorkspaceEnvironmentSignals {
  const dir = typeof cwd === 'string' ? cwd.trim() : '';
  const hasBrowserPreview = Boolean(options.hasBrowserPreview);
  const localWorkerCount = Math.max(0, Math.trunc(options.localWorkerCount ?? 0));
  if (!dir || !safeExists(dir)) {
    return {
      isGitRepo: false,
      hasPackageJson: false,
      verifyCommands: [],
      hasBrowserPreview,
      localWorkerCount,
    };
  }

  const isGitRepo = safeExists(path.join(dir, '.git'));
  const pkgPath = path.join(dir, 'package.json');
  const hasPackageJson = safeExists(pkgPath);
  const verifyCommands: string[] = [];

  if (hasPackageJson) {
    try {
      const raw = fs.readFileSync(pkgPath, 'utf8');
      if (raw.length <= 256 * 1024) {
        const parsed = JSON.parse(raw) as { scripts?: Record<string, unknown> };
        const scripts = parsed && typeof parsed.scripts === 'object' && parsed.scripts
          ? Object.keys(parsed.scripts)
          : [];
        for (const name of VERIFY_SCRIPT_PRIORITY) {
          if (scripts.includes(name)) verifyCommands.push(name);
        }
      }
    } catch {
      // Unreadable or malformed package.json: keep probe fail-safe.
    }
  }

  if (safeExists(path.join(dir, 'Cargo.toml'))) verifyCommands.push('cargo test');
  if (safeExists(path.join(dir, 'go.mod'))) verifyCommands.push('go test');
  if (safeExists(path.join(dir, 'pyproject.toml')) || safeExists(path.join(dir, 'pytest.ini'))) {
    verifyCommands.push('pytest');
  }

  return {
    isGitRepo,
    hasPackageJson,
    verifyCommands: [...new Set(verifyCommands)].slice(0, 6),
    hasBrowserPreview,
    localWorkerCount,
  };
}

export function formatWorkspaceEnvironmentLevers(
  env: WorkspaceEnvironmentSignals | null | undefined,
): string {
  if (!env) return '';
  const parts: string[] = [];
  if (env.isGitRepo) parts.push('git repo');
  if (env.verifyCommands.length > 0) parts.push(`runnable checks: ${env.verifyCommands.join(', ')}`);
  if (env.hasBrowserPreview) parts.push('browser preview');
  if (env.localWorkerCount > 0) parts.push(`${env.localWorkerCount} local Workers`);
  return parts.length > 0 ? `Available environment levers: ${parts.join('; ')}.` : '';
}

/**
 * Compact, high-signal tacit engineering craft prompt (~900-1150 chars).
 * Deliberately omits rules already enforced structurally by twinVerification,
 * studioToolGuard, and ownerInteractionPrompt.
 */
export function buildTwinTacitCraftPrompt(options: {
  surface: TacitCraftSurface;
  env?: WorkspaceEnvironmentSignals | null;
}): string {
  const surfaceLine = options.surface === 'studio'
    ? 'Translate vague owner goals into concrete scope, data shapes, and observable acceptance criteria before delegating; keep engineering rigor internal and report plain outcomes.'
    : options.surface === 'supervision'
      ? 'Supervise like a staff engineer: diagnose root causes, refuse symptom-masking patches, and stop failing loops early.'
      : 'Work like a staff engineer directly against this environment: inspect before editing, verify against real execution, and report plain outcomes.';

  const leversLine = formatWorkspaceEnvironmentLevers(options.env);

  return [
    '## Tacit Engineering Craft',
    surfaceLine,
    ...(leversLine ? [leversLine] : []),
    '- **Go deep, subtract first.** Inspect real code and data shapes before proposing or delegating changes. Prefer deletion and the smallest clean change over new abstractions, wrapper layers, or throwaway compatibility shims.',
    '- **Fix root causes.** Reproduce first and trace defects to the first place state went wrong. Never mask an invalid state behind a defensive guard or catch-all.',
    '- **Attack the premise & prototype forks.** After two failed attempts sharing one assumption, stop patching—state and test that assumption directly before retrying. Settle empirical design forks with a cheap prototype or parallel comparison instead of debating.',
    '- **Verify behavior & build the lever.** Check user-observable behavior, not internal details. Script repeatable checks and encode recurring lessons in types, tests, or lints instead of longer prose.',
    '- **Candor over compliance.** Push back plainly when a direction has a real flaw or does not earn its cost.',
  ].join('\n');
}

function clipReason(value: string | null | undefined, maxLen = 140): string {
  const cleaned = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  return cleaned.length <= maxLen ? cleaned : `${cleaned.slice(0, maxLen - 1)}…`;
}

/**
 * Summarize per-step failure / retry counts from orchestration attempt history.
 */
export function summarizeStepFailures(
  stepMeta: readonly { stepId: string; workerName: string; latestOutcome?: 'completed' | 'failed'; latestDetail?: string | null }[],
  listAttempts: ((stepId: string) => readonly AttemptLike[]) | undefined,
): StepFailureSummary[] {
  const seen = new Set<string>();
  const summaries: StepFailureSummary[] = [];

  for (const item of stepMeta) {
    const stepId = item.stepId.trim();
    if (!stepId || seen.has(stepId)) continue;
    seen.add(stepId);

    const attempts = listAttempts ? listAttempts(stepId) : [];
    const failedAttempts = attempts.filter((a) => a.status === 'failed' || a.status === 'timed_out');
    let failedCount = failedAttempts.length;
    let totalAttempts = attempts.length;

    if (totalAttempts === 0) {
      totalAttempts = 1;
      if (item.latestOutcome === 'failed') failedCount = 1;
    }

    const recentReasons = failedAttempts
      .slice(-3)
      .map((a) => clipReason(a.error))
      .filter(Boolean);
    if (recentReasons.length === 0 && item.latestOutcome === 'failed') {
      const fallback = clipReason(item.latestDetail);
      if (fallback) recentReasons.push(fallback);
    }

    summaries.push({
      stepId,
      workerName: item.workerName,
      failedCount,
      totalAttempts,
      recentReasons,
    });
  }

  return summaries;
}

/**
 * Structural stop-loss (`Attack the Premise`): returns '' (0 bytes) until a
 * step has failed >= 2 times or looped >= 3 attempts on rework.
 */
export function buildPremiseCheckGuard(
  failures: readonly StepFailureSummary[],
): string {
  const triggered = failures.filter((item) => item.failedCount >= 2 || item.totalAttempts >= 3);
  if (triggered.length === 0) return '';

  const lines = triggered.map((item) => {
    const reasons = item.recentReasons.length > 0
      ? ` — recent errors: ${item.recentReasons.join(' | ')}`
      : '';
    return `- step ${item.stepId} (${item.workerName}): ${item.failedCount} failed / ${item.totalAttempts} total attempts${reasons}`;
  });

  return [
    '<premise_check_required>',
    'STOP-LOSS TRIGGERED: One or more delegated steps have failed or looped repeatedly:',
    ...lines,
    'Mandatory protocol before any further redispatch:',
    '1. Do NOT issue another incremental patch under the same assumption.',
    '2. Write down the single shared premise that prior attempts assumed.',
    '3. Test that premise directly with read-only inspection (`read`, `bash`, `twin_task_status`) to find evidence that would come out differently if the premise were false.',
    '4. Only after testing the premise: change the root approach, split a cheap prototype/comparison, or reassign to a fresh Worker context with the falsified assumption explicitly ruled out.',
    '</premise_check_required>',
  ].join('\n');
}

/**
 * Compact execution-craft alignment injected into writable Worker delegations.
 * Returns '' for read-only delegations to avoid unnecessary token overhead.
 */
export function buildWorkerExecutionCraftBlock(
  permissionScope?: Record<string, unknown> | null,
): string {
  const workspacePerm = typeof permissionScope?.workspace === 'string'
    ? permissionScope.workspace.trim().toLowerCase()
    : 'read_write';
  if (workspacePerm === 'read_only' || workspacePerm === 'none') {
    return '';
  }

  return [
    '  <execution_craft>',
    'Inspect existing code and data shapes before editing; prefer deletion and the smallest clean change over new wrapper layers or compatibility shims.',
    'Reproduce defects first and fix the root cause at the first place state went wrong—never mask invalid states with defensive guards.',
    'Verify user-observable behavior with real runnable checks (tests, commands, diff) before handoff; script repeatable checks when possible.',
    'If two attempts sharing one assumption fail the same check, stop patching, test that assumption directly, and report the falsified premise honestly.',
    '  </execution_craft>',
  ].join('\n');
}
