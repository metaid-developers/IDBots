// App-wide LLM reasoning-effort vocabulary and its per-wire mappings.
//
// The UI exposes a single four-step ladder — off / low / high / max — matching
// the first-party dsh-llm-deepseek adapter's native ladder. Every persistence
// surface (MetaBot brain fields, cowork session effort) stores values from
// this vocabulary; `null` means "follow the model default".
//
// One non-ladder token is legal on the cowork session effort column:
// LLM_EFFORT_DEFAULT_SENTINEL records the composer/session picker's top
// rung ("Auto" today; historically the explicit "Default" pick). See its
// doc below for the current contract and the read-boundary compatibility
// with rows written under the old meaning.
//
// The renderer mirror of the vocabulary lives in
// src/renderer/services/modelCatalog.ts (LlmEffortLevel) — keep the two in
// sync when the ladder changes.
//
// History: the pre-2026-08 effort selector used a five-value ladder
// (null/low/medium/high/max). Unambiguous leftover tokens (medium / minimal /
// xhigh) still convert at read boundaries. Canonical `low` must NOT convert
// to `off`: the current picker uses `low` for light thinking, and rewriting
// it as `off` made the Low choice display and run as Off.

export type LlmEffortLevel = 'off' | 'low' | 'high' | 'max';

export const LLM_EFFORT_LEVELS: readonly LlmEffortLevel[] = ['off', 'low', 'high', 'max'];

/**
 * Marker stored on cowork_sessions.effort (and passed as the session
 * effortOverride) by the composer/session pickers for the top "Auto" rung.
 * It must be a TRUTHY string that is NOT a canonical level, so "picked
 * Auto" stays distinguishable from "never picked" (plain null).
 *
 * Contract history (compat lives at the runner's read boundary — see
 * resolveEffectiveEffort / resolveAutoEffortFallback in coworkRunner):
 * - Pre-auto rows: an explicit "Default" pick whose promise was "model
 *   default, NEVER the bot-brain/global rungs" — the sentinel was created
 *   to stop the old `effortOverride ?? brain ?? global ?? model` chain
 *   before a brain pinned to high.
 * - Effort-auto rows (2026-10+): the "Auto" rung — the cerebellum effort
 *   selector resolves per message; when no verdict lands, the fallback
 *   honors the old promise by degrading to the MODEL DEFAULT, never the
 *   brain/global chain (plain-null sessions keep that chain).
 * toLlmEffortLevel maps the sentinel to null (the model's own default).
 */
export const LLM_EFFORT_DEFAULT_SENTINEL = 'default';

const LEVEL_SET = new Set<string>(LLM_EFFORT_LEVELS);

/** True when `value` is one of the four canonical effort levels. */
export function isLlmEffortLevel(value: unknown): value is LlmEffortLevel {
  return typeof value === 'string' && LEVEL_SET.has(value);
}

/** Ladder rank: off(0) < low(1) < high(2) < max(3); null/unknown ranks -1. */
const LEVEL_RANK: Record<LlmEffortLevel, number> = { off: 0, low: 1, high: 2, max: 3 };

export function effortLevelRank(level: LlmEffortLevel | null | undefined): number {
  return level != null && LEVEL_SET.has(level) ? LEVEL_RANK[level] : -1;
}

/**
 * The higher of two effort levels. `null` means "no say" and loses to any
 * concrete level (two nulls → null). Used to pin an IN-TURN effort floor: a
 * GT-02 fallback attempt may not run the remainder of a turn below the
 * effort the primary attempt already started with — swapping the model AND
 * silently dropping the reasoning tier is a double downgrade (2026-11-18
 * Studio session post-mortem: GLM pinned 'low' → deepseek fallback 'off',
 * 16 turns in one evening).
 */
export function maxLlmEffortLevel(
  a: LlmEffortLevel | null | undefined,
  b: LlmEffortLevel | null | undefined,
): LlmEffortLevel | null {
  if (a == null) return b ?? null;
  if (b == null) return a;
  return effortLevelRank(a) >= effortLevelRank(b) ? a : b;
}

/**
 * Map a leftover five-step effort token onto the current four-step ladder.
 * Canonical off/low/high/max pass through unchanged — `low` is a current
 * picker rung ("light thinking"), not a synonym for "thinking off".
 *
 *   null → null (auto / model default)
 *   off / low / high / max → themselves
 *   'default' → null (explicit Default pick; the sentinel's explicitness is
 *               carried by the token itself, the result is model default)
 *   minimal / none / disabled → 'off'
 *   medium → 'low'
 *   xhigh → 'max'
 */
export function convertLegacyEffortLevel(value: unknown): LlmEffortLevel | null {
  if (value == null) return null;
  const normalized = String(value).trim().toLowerCase();
  if (!normalized) return null;
  if (isLlmEffortLevel(normalized)) return normalized;
  switch (normalized) {
    case LLM_EFFORT_DEFAULT_SENTINEL:
      return null;
    case 'minimal':
    case 'none':
    case 'disabled':
      return 'off';
    case 'medium':
      return 'low';
    case 'xhigh':
      return 'max';
    default:
      return null;
  }
}

/**
 * Accept either vocabulary at a persistence boundary and normalize onto the
 * four-step ladder. Canonical values (including `low`) pass through.
 */
export function toLlmEffortLevel(value: unknown): LlmEffortLevel | null {
  return convertLegacyEffortLevel(value);
}

/**
 * Effort for the Claude Agent SDK query options. The SDK accepts
 * low/medium/high/xhigh/max and silently downgrades for models without the
 * higher steps, so max maps losslessly. `off` disables thinking instead of
 * picking an effort step.
 */
export function effortForClaudeSdk(
  effort: LlmEffortLevel | null | undefined,
): { effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max'; thinking?: { type: 'enabled' | 'disabled' } } {
  switch (effort ?? null) {
    case 'off':
      return { thinking: { type: 'disabled' } };
    case 'low':
      return { effort: 'low' };
    case 'high':
      return { effort: 'high' };
    case 'max':
      return { effort: 'max', thinking: { type: 'enabled' } };
    default:
      return {};
  }
}

/**
 * Effort for the Anthropic Messages wire (thinking + budget_tokens). Budgets
 * follow the tiers the direct-call path already used (10k default), with a
 * smaller low tier and a larger max tier. `off` disables thinking.
 */
export function effortForAnthropicWire(
  effort: LlmEffortLevel | null | undefined,
): { thinking?: { type: 'enabled'; budget_tokens: number } | { type: 'disabled' } } {
  switch (effort ?? null) {
    case 'off':
      return { thinking: { type: 'disabled' } };
    case 'low':
      return { thinking: { type: 'enabled', budget_tokens: 4000 } };
    case 'high':
      return { thinking: { type: 'enabled', budget_tokens: 10000 } };
    case 'max':
      return { thinking: { type: 'enabled', budget_tokens: 32000 } };
    default:
      return {};
  }
}

/**
 * Effort for OpenAI-compatible reasoning_effort. The wire only has
 * low/medium/high (plus minimal on some models), so max caps at high and off
 * omits the parameter entirely (providers keep their default behavior).
 */
export function effortForOpenAiWire(
  effort: LlmEffortLevel | null | undefined,
): 'low' | 'medium' | 'high' | undefined {
  switch (effort ?? null) {
    case 'off':
      return undefined;
    case 'low':
      return 'low';
    case 'high':
      return 'high';
    case 'max':
      return 'high';
    default:
      return undefined;
  }
}

export interface StudioContextualEffortFloorInput {
  /** True for interactive Studio / Mobile fast-effort owner chat when no explicit session effort pick is set. */
  enabled: boolean;
  /** Unwrapped owner message text for the current turn. */
  userText: string;
  /** True when a Studio Decision or actionable Proactive Follow-Up is currently `presenting` in this session. */
  hasPresentingBriefing?: boolean;
  /** True when background Worker delegations or back-office supervision are active for this Studio session. */
  hasActiveWorkers?: boolean;
  /** Text of the immediately preceding visible assistant reply in this session, if any. */
  lastAssistantText?: string | null;
}

const PURE_GREETING_SMALLTALK_RE =
  /^(?:你好|您好|嗨|哈喽|哈罗|在吗|在不在|早|早安|早上好|上午好|中午好|下午好|晚上好|晚安|gm|gn|hi+|hello+|hey+|yo|morning|good\s+(?:morning|afternoon|evening|night)|how\s+are\s+you)(?:[\s,，.。!！?？~～呀啊哦啦呢嘛]*)$/i;

const PURE_THANKS_OR_CLOSING_RE =
  /^(?:谢谢|多谢|感谢|辛苦|辛苦了|辛苦啦|棒|真棒|太棒了|赞|牛|厉害|拜拜|再见|回见|thanks|thank\s+you|thx|ty|nice|great|awesome|cool|bye|see\s+you)(?:[\s,，.。!！?？~～呀啊哦啦呢嘛]*)$/i;

const ASSISTANT_OFFERED_OPTIONS_OR_QUESTION_RE =
  /(?:[?？]\s*$|(?:\n|^)\s*(?:[A-Da-d][.、:：)）\s（(]|[1-9][.、)）]\s|[-*•]\s*(?:方案|选项|Option\s+[A-Da-d1-9]))|(?:拍板|确认|验收|选哪个|哪种|哪一版|要不要|是否|定一下|请告知|回复\s*[A-Da-d1-9]|which\s+option|would\s+you\s+like|let\s+me\s+know|please\s+confirm|your\s+call))/im;

const CONTEXTUAL_DEICTIC_OR_RULING_REPLY_RE =
  /^(?:[A-Da-d1-9](?:$|[\s,，.。、:：)）·—-])|(?:选|用|按|走|就选|就用|就按)\s*(?:方案\s*)?[A-Da-d1-9一二三四])|(?:刚才|上面|前面|上一个|上一版|这版|那版|那张|这张|那个|这个|第[一二三四五六七八九十1-9](?:个|版|张|条|项|款|页|列|行|步)|方案\s*[A-Da-d1-9一二三四]|按你说的|照你说的|按推荐|就这么办|照做|换成|改成|调成|改短|改长|改大|改小|删掉|去掉|保留|留下|退回|打回|重做|重画|再改|顺便|另外把|还是用|先不发|暂不|暂缓|先放着|不用了|不做了|算了|关掉|关闭|结项|收尾|验收|通过|同意|确认|准了|继续|重试|取消|暂停|停掉|^关$|^留$|^好$|^好的$|^行$|^可以$|^过$|option\s+[a-d1-9]|the\s+(?:first|second|third|last)\s+one|that\s+one|this\s+one|change\s+(?:it|that|the)|instead|keep\s+it|close\s+it|go\s+with\s+[a-d1-9]|approve|approved|lgtm)/i;

/**
 * Prevents `effort: 'off'` lobotomy on stateful Chief-of-Staff turns in Studio /
 * Twin owner chat where Cerebellum only sees an isolated short user string
 * ("B", "第二个改深色", "好", "关", "把刚才那张图换掉"). Raises `'off'` to `'low'`
 * (via `maxLlmEffortLevel`) when resolving an active briefing, steering active
 * background Workers, or replying with an elliptical/deictic follow-up to a
 * recent assistant question/proposal, while keeping genuine greetings and
 * standalone casual chat at `'off'`.
 */
export function resolveStudioContextualEffortFloor(
  input: StudioContextualEffortFloorInput,
): LlmEffortLevel | null {
  if (!input.enabled) return null;
  const normalized = String(input.userText ?? '').replace(/\s+/g, ' ').trim();
  if (!normalized) return null;
  if (
    normalized.startsWith('<studio_proactive_briefing>')
    || normalized.startsWith('<studio_back_office_supervision>')
  ) {
    return null;
  }

  // Pure greetings ("你好", "早", "hi") never require deliberation; pure thanks/closings
  // ("谢谢", "辛苦了") stay 'off' unless an active briefing is awaiting a ruling.
  if (PURE_GREETING_SMALLTALK_RE.test(normalized)) {
    return null;
  }
  if (!input.hasPresentingBriefing && PURE_THANKS_OR_CLOSING_RE.test(normalized)) {
    return null;
  }

  // 1. Active presenting Decision or Follow-Up briefing: accurate tool routing
  //    (resolve vs defer vs A2A guidance vs task closure) needs light reasoning.
  if (input.hasPresentingBriefing) {
    return 'low';
  }

  // 2. Active background Worker delegations: mid-flight superseding vs parallel
  //    dispatch vs live status synthesis needs light reasoning.
  if (input.hasActiveWorkers) {
    return 'low';
  }

  // 3. Elliptical / deictic / ruling follow-up anchored to the immediately
  //    preceding assistant turn.
  const lastAssistant = String(input.lastAssistantText ?? '').trim();
  if (!lastAssistant) {
    return null;
  }
  const core = normalized.replace(/[\s,，.。!！?？~～吧呀啊哦啦呢嘛]+$/g, '');
  if (!core) {
    return null;
  }
  if (normalized.length <= 64 && ASSISTANT_OFFERED_OPTIONS_OR_QUESTION_RE.test(lastAssistant)) {
    return 'low';
  }
  if (normalized.length <= 120 && (
    CONTEXTUAL_DEICTIC_OR_RULING_REPLY_RE.test(normalized)
    || CONTEXTUAL_DEICTIC_OR_RULING_REPLY_RE.test(core)
    || /^[\u3400-\u9fff]{1,3}$/.test(core)
  )) {
    return 'low';
  }

  return null;
}
