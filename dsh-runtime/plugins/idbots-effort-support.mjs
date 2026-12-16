// Reasoning-effort capability gate for session model selections.
//
// The kernel rejects a request whose reasoning effort the route's model does
// not list (UNSUPPORTED_REASONING_EFFORT) — and a model with no reasoning
// capability at all rejects EVERY explicit effort, "off" included. The host
// cannot always know a route's capability up front: pi-ai's installed catalog
// declares some models the host has no family declaration for, and a
// catalog-unknown model materializes none. So the selection is filtered here,
// against the capability the kernel itself resolved, right before it is bound:
// an effort the model cannot express is dropped and the adapter's default
// applies. Without this an unsupported effort stuck in the session's durable
// selection failed every later turn of that session (issue #207).

/**
 * The effort to bind for `provider`/`model`, or undefined when the model
 * cannot express `effort`. Capability lookups that fail or return nothing keep
 * the effort unchanged — the kernel's own check still guards the request.
 * @param {{ resolveModelInfo?: (provider: string, model: string) => Promise<unknown> } | undefined} llm
 * @param {string} provider
 * @param {string} model
 * @param {string | undefined} effort
 * @returns {Promise<string | undefined>}
 */
export async function supportedReasoningEffort(llm, provider, model, effort) {
  if (effort === undefined) return undefined
  if (typeof llm?.resolveModelInfo !== 'function') return effort
  let info
  try {
    info = await llm.resolveModelInfo(provider, model)
  } catch {
    return effort
  }
  if (info === undefined || info === null) return effort
  const reasoning = info.reasoning
  if (reasoning === undefined) return undefined
  const efforts = Array.isArray(reasoning?.efforts) ? reasoning.efforts : []
  return efforts.some((entry) => entry?.id === effort) ? effort : undefined
}
