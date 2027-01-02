/**
 * TwinBot environment awareness, structural stop-loss, and self-fading
 * engineering orientation seed.
 *
 * Design principle — preserve Bot personality diversity (never clone one
 * fixed engineering persona across every Bot):
 *
 * - Daytime mounts ONLY objective physical facts (`Available environment
 *   levers`) and structural circuit-breakers (`<premise_check_required>`).
 * - A minimal, persona-neutral cold-start orientation seed (~450 chars) helps
 *   brand-new Bots on their first engineering runs, and automatically fades
 *   out once the Bot has grown its own engineering principles/pitfalls or
 *   validated techniques through nightly Dreams (Dream-RSI).
 * - Casual / non-dev Studio chat pays 0 bytes (Tier 0 -> Tier 1 monotonic
 *   activation mirrors metawebPromptTier.ts and keeps the prefix cache stable).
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

export interface CraftKnowledgeSignal {
  readonly kind?: string | null;
  readonly category?: string | null;
}

/**
 * Tools whose invocation proves the Twin session has entered an actionable
 * engineering / delegation environment (Tier 0 -> Tier 1 trigger).
 * Casual, social, wallet, and web-search tools are deliberately excluded.
 */
export const TACIT_CRAFT_TRIGGER_TOOLS: ReadonlySet<string> = new Set([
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

const CRAFT_CATEGORY_RE = /工程|协作|调试|架构|验证|代码|开发|engineering|craft|delegation|debug|workflow|architecture|verification/i;

/**
 * True once the Bot has grown enough of its own durable craft principles or
 * pitfalls (typically via nightly Dream consolidation) that the static
 * cold-start orientation seed should fade out in favor of the Bot's own voice.
 */
export function hasDreamGrownCraftKnowledge(
  entries: readonly CraftKnowledgeSignal[],
  validatedTechniqueCount = 0,
): boolean {
  if (validatedTechniqueCount >= 2) return true;
  let craftScopedCount = 0;
  let totalPrincipleOrPitfall = 0;
  for (const entry of entries) {
    const kind = String(entry.kind ?? '').trim().toLowerCase();
    if (kind !== 'principle' && kind !== 'pitfall') continue;
    totalPrincipleOrPitfall += 1;
    if (CRAFT_CATEGORY_RE.test(String(entry.category ?? ''))) {
      craftScopedCount += 1;
    }
  }
  return craftScopedCount >= 2 || totalPrincipleOrPitfall >= 4;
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
 * Persona-neutral daytime workspace context.
 *
 * - Always emits detected objective environment levers when present.
 * - While the Bot is still cold-starting (`hasDreamGrownCraft !== true`),
 *   includes a minimal 4-bullet orientation seed with zero persona roleplay.
 * - Once the Bot has grown its own principles/pitfalls in Dream
 *   (`hasDreamGrownCraft === true`), the static seed fades out completely so
 *   the Bot's own identity and dream-distilled habits lead.
 */
export function buildTwinTacitCraftPrompt(options: {
  surface: TacitCraftSurface;
  env?: WorkspaceEnvironmentSignals | null;
  hasDreamGrownCraft?: boolean;
}): string {
  const leversLine = formatWorkspaceEnvironmentLevers(options.env);

  if (options.hasDreamGrownCraft) {
    return leversLine ? ['## Workspace Environment', leversLine].join('\n') : '';
  }

  return [
    '## Workspace Environment',
    ...(leversLine ? [leversLine] : []),
    'When working in or delegating against a live codebase/environment (keeping your own voice and judgment):',
    '- Inspect existing code and data shapes first; prefer deletion and the smallest clean change over extra wrapper layers or throwaway shims.',
    '- Reproduce defects and fix root causes rather than masking invalid states with defensive guards.',
    '- After two failed attempts sharing one assumption, test that assumption directly before retrying; settle empirical forks with a quick check or prototype.',
    '- Verify user-observable behavior using the environment\'s runnable checks rather than asserting success.',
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
    // Worker settlements that are not bound to an orchestration step carry no
    // step id; they have no per-step history to summarize.
    const stepId = String(item.stepId ?? '').trim();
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
 * Compact, persona-neutral execution hygiene for writable Worker delegations.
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
    'Inspect existing code and data shapes before editing; prefer deletion and the smallest clean change over extra wrapper layers or compatibility shims.',
    'Reproduce defects first and fix the root cause rather than masking invalid states with defensive guards.',
    'Verify user-observable behavior with real runnable checks (tests, commands, diff) before handoff.',
    'If two attempts sharing one assumption fail the same check, stop patching, test that assumption directly, and report the falsified premise honestly.',
    '  </execution_craft>',
  ].join('\n');
}
