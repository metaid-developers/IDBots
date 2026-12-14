// Host-side defer_loading policy for the native DeepSeek Messages route (ds1214).
//
// Official contract (api-docs.deepseek.com/zh-cn/guides/anthropic_api +
// /zh-cn/guides/tool_calls, fetched 2026-12-14): a tool declared with
// `defer_loading: true` in the request's top-level `tools` array is WITHHELD
// from the prompt until a `tool_reference` block loads it (inside a
// `tool_result` content, or a mid-conversation system message's
// `tool_addition` block). Constraints this module encodes:
//
// 1. WIRE: only the first-party dsh-llm-deepseek adapter serializes the flag
//    (`tool.deferLoading === true → defer_loading: true`). The
//    chat-completions wire does not support deferred loading at all, and the
//    pi-ai tool serializer would drop the flag — so marking is eligible ONLY
//    on the native deepseek-official route (isNativeDeepSeekChatRoute).
// 2. FLOOR: at least one tool in the request must NOT carry defer_loading.
//    The runtime-native tools (bash/read/todo/…) are always eager, so the
//    API floor holds structurally; the host slice additionally refuses to
//    mark when doing so would leave zero eager HOST tools, and the
//    interaction-critical names below never defer (defense in depth).
// 3. NO REMOVAL: loading is additive only (no tool_removal / inline
//    tool_definition). This module never unmounts — a marked tool stays
//    DECLARED in the top-level tools array every request (the official
//    replay rule for stateless APIs), it is merely withheld from the prompt.
// 4. WEB-SEARCH MUTUAL EXCLUSION: deferred loading cannot co-exist with the
//    deepseek_web_search / deepseek_read_url server tools. The runtime
//    mounts dsh-web-search-deepseek (declares web_search_20250305) whenever
//    the host web-tools proxy is running, so the caller must pass
//    serverWebSearchMounted=false only when that seam is genuinely down.
// 5. MODEL: deepseek-flash honors the flag; deepseek-v4-pro ignores it
//    harmlessly (all declared tools available from the start) — marking on a
//    v4-pro native route is therefore a no-op on the wire, not an error.
//
// LOADING PATH (what makes a marked tool reachable again): the runtime's
// projection machinery (dsh-llm projectToolUpdates/toolDeclarations) folds
// developer tool-addition updates into `offered` — a surface change between
// turns (agent recreate, the same mechanism the computerUseSeen seesaw uses)
// lands as tool_addition blocks on the wire and loads the tools for the rest
// of the conversation. Flip-precondition work before enabling this in
// production (see the ds1214 delivery report): an intent-driven expansion
// that re-registers a family without deferLoading once the session needs it,
// mirroring the existing sticky mobile tool expansions.
//
// Default state is OFF: the caller gates on IDBOTS_DSH_TOOL_DEFER_LOADING,
// so marking only happens on an explicit opt-in. This module is pure — no
// Electron imports, unit-testable straight from compiled dist-electron.

import { TOOL_CAPABILITY_REGISTRY, type ToolDomain } from './toolCapabilityRegistry';

/**
 * Tool domains whose families are the mountable long tail: large catalogs
 * (financial ≈ 72 schemas, worker_economy ≈ 24) that ride most bot/cowork
 * sessions but are referenced by only a minority of turns. These are the
 * families defer_loading exists for. Deliberately EXCLUDED: core, im, social
 * and metaweb (interaction-critical — an unavailable post_buzz/ask tool
 * surface would break conversation flow), studio_projector and
 * desktop_browser/desktop_native (small, session-scoped already).
 */
export const DEFER_LOADING_ELIGIBLE_DOMAINS: ReadonlySet<ToolDomain> = new Set([
  'financial',
  'worker_economy',
] as ToolDomain[]);

/**
 * Host tools that must stay eager even if their registry domain ever lands in
 * the eligible set. The registry keeps them out of the eligible domains
 * today; this guard survives future domain reshuffles.
 */
const DEFER_LOADING_EAGER_NAMES: ReadonlySet<string> = new Set([
  'owner_update',
  'projection_begin',
  'browser_tabs',
  'ask_user_question',
  'intuition',
  'todo_write',
]);

export interface DeferLoadingRouteEligibility {
  /** This turn rides the first-party dsh-llm-deepseek adapter
   *  (coworkRunner's officialDeepSeekNative / isNativeDeepSeekChatRoute). */
  officialNativeDeepSeek: boolean;
  /** The runtime mounts the DeepSeek server web tools (dsh-web-search-deepseek's
   *  web_search_20250305) — official mutual exclusion with defer_loading. */
  serverWebSearchMounted: boolean;
}

/**
 * Official-constraint gate: defer_loading may ride a route only when the wire
 * serializes the flag (native adapter) AND no server web tool is declared in
 * the same request (deepseek_web_search / deepseek_read_url exclusion).
 */
export function isDeferLoadingRouteEligible(input: DeferLoadingRouteEligibility): boolean {
  return input.officialNativeDeepSeek === true && input.serverWebSearchMounted !== true;
}

export interface PlanDeferredHostToolsOptions {
  /** Master switch (IDBOTS_DSH_TOOL_DEFER_LOADING resolved by the caller).
   *  False short-circuits to unmarked copies — zero behavior change. */
  enabled: boolean;
  /** Route eligibility (isDeferLoadingRouteEligible). */
  routeEligible: boolean;
  /**
   * Tool names the caller wants force-eager this turn — the LOADING driver's
   * seam. An intent expansion that has decided a family is needed passes its
   * names here; the next turn's surface signature change (deferLoading flip)
   * recreates the agent and the runtime lands the addition as a
   * tool_addition on the wire, loading the family mid-conversation.
   */
  eagerOverrides?: ReadonlySet<string>;
}

export type DeferredPlannedHostTool<T> = T & { deferLoading?: boolean };

/**
 * Mark the deferral-eligible long tail with `deferLoading: true`. Pure: the
 * input array is never mutated; every element comes back as a shallow copy.
 * When marking would leave zero eager HOST tools the marking is skipped
 * entirely (the official at-least-one-eager floor, defended at the host
 * slice even though runtime-native tools keep the request-level floor).
 */
export function planDeferredHostTools<T extends { name: string }>(
  tools: readonly T[],
  options: PlanDeferredHostToolsOptions,
): Array<DeferredPlannedHostTool<T>> {
  const copies: Array<DeferredPlannedHostTool<T>> = tools.map((tool) => ({ ...tool }));
  if (!options.enabled || !options.routeEligible) return copies;

  const eagerOverrides = options.eagerOverrides;
  const marked = copies.map((tool) => {
    if (DEFER_LOADING_EAGER_NAMES.has(tool.name)) return tool;
    if (eagerOverrides?.has(tool.name)) return tool;
    const spec = TOOL_CAPABILITY_REGISTRY.get(tool.name);
    if (spec === undefined || !DEFER_LOADING_ELIGIBLE_DOMAINS.has(spec.domain)) return tool;
    return { ...tool, deferLoading: true };
  });

  const eagerCount = marked.filter((tool) => tool.deferLoading !== true).length;
  if (eagerCount === 0) {
    // Floor would break inside the host slice — fresh UNMARKED copies (the
    // marked array above is discarded, never partially returned).
    return copies;
  }
  return marked;
}

/** Test/inspection seam: whether one tool name would be marked. */
export function isDeferLoadingCandidate(name: string): boolean {
  if (DEFER_LOADING_EAGER_NAMES.has(name)) return false;
  const spec = TOOL_CAPABILITY_REGISTRY.get(name);
  return spec !== undefined && DEFER_LOADING_ELIGIBLE_DOMAINS.has(spec.domain);
}
