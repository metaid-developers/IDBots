// LLM turn-acknowledgment reply — the turn's first bubble.
//
// The template phrase pools (renderer turnAckPhrases.ts) cover the instant
// 0-1s window inside the activity indicators, but the owner's requirement is
// a REAL assistant bubble, written by the LLM about THIS message, arriving
// while the kernel turn is still pre-flight or reasoning (first-response
// latency). This module holds the pure halves — prompt build and output
// sanitize — so they stay unit-testable under plain `node --test` without
// coworkUtil's electron-bearing import graph. It therefore stays
// dependency-free — including the UTF-16 truncate below, inlined from
// llmSafeText (electron-tsconfig forbids .ts-suffixed imports, so importing
// it here would break the plain-node test path).

/** Hard display cap: an ack is 1-2 sentences, never a paragraph. */
export const TURN_ACK_REPLY_MAX_CHARS = 160;

/** Shared wall-clock ceiling across primary, fallback, and one retry. */
export const TURN_ACK_TOTAL_BUDGET_MS = 6_000;

/**
 * How long an already-generated first sentence may wait for the cerebellum
 * turn-ack gate before failing open. The gate is an enhancement (null/true
 * mean "emit now"; only an explicit false holds the bubble for the
 * direct-reply grace window), so a pending verdict must never park the first
 * sentence behind the relay's multi-second family budget — worse, the old
 * unbounded await let a hung relay/bootstrap burn the whole 6s ack budget and
 * drop the already-written bubble entirely.
 */
export const TURN_ACK_GATE_FAIL_OPEN_WAIT_MS = 800;

export function remainingTurnAckBudgetMs(startedAt: number, now = Date.now()): number {
  return Math.max(0, TURN_ACK_TOTAL_BUDGET_MS - Math.max(0, now - startedAt));
}

export interface TurnAckBrainLike {
  llmId?: string | null;
  llmProvider?: string | null;
  fallbackLlmId?: string | null;
  fallbackLlmProvider?: string | null;
}

export interface TurnAckRouteOverride {
  llmId?: string | null;
  llmProvider?: string | null;
}

export interface TurnAckBrainSelection {
  llmId: string | null;
  llmProvider: string | null;
  fallbackLlmId: string | null;
  fallbackLlmProvider: string | null;
}

/**
 * Pick the brain pair for a one-shot owner-chat call (turn-ack reply / status
 * goal). The system brain (Twin) stays primary; an explicit session model
 * override — the model the owner picked for THIS conversation — becomes the
 * fallback whenever it names a different route than the primary, replacing
 * the system brain's own fallback. When the system brain has no primary at
 * all, the session model takes the primary slot. Both terminals of the
 * fallback chain therefore end at the same working fast model as the main
 * turn instead of silently dropping the bubble when the system brain is
 * misconfigured or unavailable.
 */
export function resolveTurnAckBrainSelection(
  brain: TurnAckBrainLike | null | undefined,
  routeOverride?: TurnAckRouteOverride | null,
): TurnAckBrainSelection {
  const trim = (value: unknown): string | null => {
    if (typeof value !== 'string') return null;
    const out = value.trim();
    return out.length > 0 ? out : null;
  };
  const overrideId = trim(routeOverride?.llmId);
  const overrideProvider = overrideId ? trim(routeOverride?.llmProvider) : null;
  const brainId = trim(brain?.llmId);
  const brainProvider = brainId ? trim(brain?.llmProvider) : null;
  const brainFallbackId = trim(brain?.fallbackLlmId);
  const brainFallbackProvider = brainFallbackId ? trim(brain?.fallbackLlmProvider) : null;
  if (!overrideId) {
    return {
      llmId: brainId,
      llmProvider: brainProvider,
      fallbackLlmId: brainFallbackId,
      fallbackLlmProvider: brainFallbackProvider,
    };
  }
  if (!brainId) {
    return {
      llmId: overrideId,
      llmProvider: overrideProvider,
      fallbackLlmId: brainFallbackId,
      fallbackLlmProvider: brainFallbackProvider,
    };
  }
  // Same model id (and no conflicting explicit providers): the override names
  // the very same route as the system brain primary — keep the system pair
  // and its fallback untouched. (A missing provider on either side is not a
  // conflict: resolveFallbackLlmId cannot treat a same-id/null-provider entry
  // as a distinct fallback brain, so replacing the fallback there would just
  // drop it.)
  const sameModel = brainId === overrideId;
  const providersConflict = brainProvider != null && overrideProvider != null && brainProvider !== overrideProvider;
  if (sameModel && !providersConflict) {
    return {
      llmId: brainId,
      llmProvider: brainProvider,
      fallbackLlmId: brainFallbackId,
      fallbackLlmProvider: brainFallbackProvider,
    };
  }
  return {
    llmId: brainId,
    llmProvider: brainProvider,
    fallbackLlmId: overrideId,
    fallbackLlmProvider: overrideProvider,
  };
}

/**
 * CJK script detector for the ack language guard: ideographs (unified, ext-A,
 * compatibility) and kana. CJK punctuation (U+3000-U+303F, fullwidth forms)
 * is deliberately excluded — a lone "。" is not evidence the ack is in the
 * user's language.
 */
const CJK_SCRIPT_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;

/** True when the text contains at least one CJK ideograph or kana character. */
export function containsCjk(text: string): boolean {
  return CJK_SCRIPT_RE.test(text ?? '');
}

/**
 * Pure greeting / check-in detector for the user's message. Only a genuine
 * greeting or check-in should ever receive a generic greeting ack back;
 * everything else (especially terse 1-2 char follow-up rulings like "关" or
 * "留") must never be answered with "你好，有什么需要帮忙的吗？".
 */
const PURE_GREETING_USER_RE =
  /^(?:你好|您好|嗨|哈喽|哈罗|在吗|在不在|早|早安|早上好|上午好|中午好|下午好|晚上好|晚安|hi+|hello+|hey+|yo|morning|good\s+(?:morning|afternoon|evening)|how\s+are\s+you)(?:[\s,，.。!！?？~～呀啊哦啦呢嘛]*)$/i;

/**
 * Detects generic greeting / "how can I help" boilerplate produced when a
 * contextless ack model misreads a terse non-greeting turn (e.g. user says
 * "关" and the ack model outputs "你好，有什么需要帮忙的吗？").
 */
const GENERIC_GREETING_ACK_RE =
  /^(?:(?:你好|您好|嗨|哈喽|在的|我在|hi+|hello+|hey+)[,，!！.。\s]*)?(?:请问)?(?:有什么(?:可以|能)?(?:帮(?:您|你|忙)|效劳|需要(?:我)?(?:帮忙|协助|处理))|需要我帮你(?:做什么|什么)|可以帮你做什么|how\s+can\s+i\s+help(?:\s+you)?|what\s+can\s+i\s+(?:do\s+for|help)\s+you(?:\s+with)?|how\s+may\s+i\s+assist(?:\s+you)?)/i;

const BARE_GREETING_ONLY_ACK_RE =
  /^(?:你好|您好|嗨|哈喽|hi|hello|hey)(?:[\s,，.。!！?？~～]*)$/i;

export function isGreetingUserInput(userText: string): boolean {
  const normalized = (userText ?? '').replace(/\s+/g, ' ').trim();
  if (!normalized || normalized.length > 32) return false;
  return PURE_GREETING_USER_RE.test(normalized);
}

export function isGenericGreetingAckReply(reply: string): boolean {
  const normalized = (reply ?? '').replace(/\s+/g, ' ').trim();
  if (!normalized) return false;
  return GENERIC_GREETING_ACK_RE.test(normalized) || BARE_GREETING_ONLY_ACK_RE.test(normalized);
}

/**
 * Pure closing / appreciation / casual reaction phrases in an already-warm
 * conversation where a pre-turn ack bubble + main reply would double-echo.
 */
const PURE_CLOSING_OR_REACTION_ATOM =
  '(?:谢谢(?:你|啦|哈|呀|老板)?|多谢(?:啦|哈|呀)?|感谢|辛苦(?:了|啦|你了)?|太棒了|真棒|棒极了|赞|点赞|牛|给力|不错|挺好(?:的)?|很好|蛮好|好(?:的|嘞|呀)?|行(?:的)?|可以|明白了?|知道了|了解|收到|没问题|妥了|搞定|拜拜|再见|回见|先这样|晚安|ok(?:ay)?|thanks?(?:\\s+a\\s+lot|\\s+so\\s+much)?|thank\\s+you(?:\\s+so\\s+much)?|thx|ty|awesome|great(?:\\s+job|\\s+work)?|nice(?:\\s+work)?|perfect|cool|got\\s+it|understood|makes\\s+sense|sounds\\s+good|all\\s+good|bye|goodbye|see\\s+ya|good\\s+night)';

const PURE_CLOSING_OR_REACTION_RE = new RegExp(
  `^${PURE_CLOSING_OR_REACTION_ATOM}(?:[\\s,，.。!！?？~～、]+${PURE_CLOSING_OR_REACTION_ATOM})?(?:[\\s,，.。!！?？~～呀啊哦啦呢嘛哈]*)$`,
  'i',
);

/**
 * Explicit brand-new task cues that override active-briefing ack suppression
 * when the owner pivots to a long, unrelated multi-step assignment.
 */
const EXPLICIT_NEW_TASK_PIVOT_RE =
  /(?:另外(?:帮我|再|新开|立项)|顺便再帮我(?:查|写|做|调研|开发|生成)|先放一边.*?(?:帮我|去)|新开一个任务|重新立项|start\s+a\s+new\s+task|separately,?\s+(?:please\s+)?(?:research|build|write|create))/i;

/**
 * Contextual option-selection, deictic refinement, or live-worker steering
 * follow-ups in an ongoing Studio/owner conversation. Because the fast ack LLM
 * sees ONLY the current user line (no message history, no focus anchor, no
 * active briefing), emitting a pre-turn ack on these turns produces hollow
 * parroting or wrong-topic guesses.
 */
const CONTEXTUAL_OPTION_OR_RULING_RE =
  /^(?:(?:我|那就|那|直接|先)?(?:选|用|走|要|采纳|定|就用|就选|还是选|还是用|改成选|按)\s*)?(?:方案\s*[A-Da-d1-9]|选项\s*[A-Da-d1-9]|第\s*[一二三四五六1-6]\s*(?:个|版|张|条|套|稿|项)|[A-Da-d]\s*(?:方案|版|选项)|推荐(?:的)?(?:那个|那版|方案|选项)|option\s*[a-d1-9]|plan\s*[a-d1-9]|the\s+(?:first|second|third|recommended)\s+(?:one|option|draft|version))(?:$|[\s,，.。!！?？:：;；—-])/i;

const DEICTIC_FOLLOWUP_ANCHOR_RE =
  /(?:刚才(?:那|这|说|提|发|跑|做)|上面(?:那|这|的)|前面(?:那|这|说)|上一(?:个|版|条|张|篇|轮)|那张图|那幅图|那个表|那篇(?:文章|文稿|稿子)?|这版|这一版|这个方案|第一版|第二版|第三版|第一个|第二个|第三个|按你说的|照你说的|按推荐|暂不上链|先不上链|只留文稿|先不发|先别发|把(?:它|标题|副标题|字号|配色|背景|按钮|封面|结尾|开头|第三列|第二列))/i;

const LOCAL_REFINEMENT_STEERING_START_RE =
  /^(?:改成|换成|调成|调整成|精简一下|再短一点|改短一点|调大一点|调小一点|调亮一点|调暗一点|字号|标题改|副标题改|配色改|背景改|顺便把|顺便加|再加一(?:个|条|列|段)|删掉(?:刚才|上面|第)|去掉(?:刚才|上面|副标题)|先暂停|暂停一下)(?:[\s\S]{0,44})$/i;

const ACTIVE_WORKER_PROGRESS_CHECKIN_RE =
  /(?:到哪一步|跑完没|做完没|出结果没|怎么样了|好了没|好了吗|还要多久|卡住没|进展如何|搞定没|status\s+update|how\s+is\s+it\s+going|is\s+it\s+done\s+yet)/i;

/**
 * A message can only be treated as a DIRECT ruling on the presenting briefing
 * card (and thus skip the first-sentence bubble) when it actually reads like
 * one. The old gate suppressed EVERY message <=120 chars whenever a card was
 * presenting — a follow-up left open overnight therefore swallowed the ack
 * bubble for unrelated questions and brand-new errands too (2026-12-24: a
 * card presenting since the previous afternoon muted every owner turn).
 */
const BRIEFING_QUESTION_OR_REQUEST_RE =
  /(?:[?？]|为什么|为何|怎么|怎样|如何|什么|啥|哪个|哪里|哪儿|哪一位|谁|几时|多久|几个|是否|是不是|能不能|可不可以|有没有|帮我|帮忙|给我|去给|请帮|麻烦|试一下|试试|探测|发送|发一条|发个|写|做|查一下|看看|告诉|解释|分析|安装|运行|执行)/i;

const BRIEFING_RULING_WHOLE_RE =
  /^(?:[A-Da-d1-9]|方案\s*[A-Da-d1-9]|选项\s*[A-Da-d1-9]|第\s*[一二三四五六1-6]\s*(?:个|版|张|条|套|稿|项)|可以|行|好的?|嗯+|是|对|同意|确认|批准|通过|验收|继续|重跑|不跑|关闭?|留(?:着|下)?|保留|删(?:掉)?|赎|批|查|放|补|下|停|推|发|充|退|过|取消|算了|不用(?:了)?|不|否|跳过|暂缓|先放着|收尾|结项|ok(?:ay)?|yes|yep|sure|no|nope|approve(?:d)?|lgtm|go|proceed|continue|retry|stop|cancel|skip|keep|close|drop|defer|ignore|pass|wait|done|ready|status)$/i;

const BRIEFING_RULING_LEADING_OPTION_RE =
  /^(?:方案\s*[A-Da-d1-9]|选项\s*[A-Da-d1-9]|第\s*[一二三四五六1-6]\s*(?:个|版|张|条|套|稿|项))[\s,，+＋、:：\-—]+/i;

const BRIEFING_RULING_LEADING_WORD_RE =
  /^(?:可以|行|好的?|嗯+|是|对|同意|确认|批准|通过|验收|继续|重跑|不跑|关闭?|留着?|保留|删(?:掉)?|取消|算了|不用(?:了)?|不|否|跳过|暂缓|先放着|收尾|结项|ok(?:ay)?|yes|yep|sure|no|nope|approve(?:d)?|lgtm|go|proceed|continue|retry|stop|cancel|skip|keep|close|drop|defer|ignore|pass|done|ready)(?=$|[\s,，.。!！、;；:：~～+＋])/i;

const BRIEFING_RULING_SHORTHAND_RE = /^[赎删批查充退停发关闭保留留跑补下推收口结项放行批放]+$/;

/** True when a concise message addressing a presenting briefing reads like a ruling reply. */
export function isBriefingRulingReply(text: string): boolean {
  const trimmed = (text ?? '').replace(/\s+/g, ' ').trim();
  if (!trimmed || trimmed.length > 60) return false;
  if (CONTEXTUAL_OPTION_OR_RULING_RE.test(trimmed)) return true;
  if (BRIEFING_QUESTION_OR_REQUEST_RE.test(trimmed)) return false;
  const core = trimmed.replace(/[\s,，.。!！?？~～、;；:：+＋\-—]+$/g, '').trim();
  if (!core) return false;
  if (BRIEFING_RULING_WHOLE_RE.test(core)) return true;
  const coreNoParticle = core.replace(/[吧啊呀哈嘛呢啦的]+$/g, '').trim();
  if (coreNoParticle && coreNoParticle !== core && BRIEFING_RULING_WHOLE_RE.test(coreNoParticle)) return true;
  if (BRIEFING_RULING_LEADING_OPTION_RE.test(trimmed)) return true;
  if (BRIEFING_RULING_LEADING_WORD_RE.test(trimmed)) return true;
  const shorthand = trimmed.replace(/[\s,，.。!！、;；:：①-⑳]/g, '');
  if (shorthand.length > 0 && shorthand.length <= 20 && BRIEFING_RULING_SHORTHAND_RE.test(shorthand)) {
    return true;
  }
  return false;
}

export interface ContextualTurnAckSuppressionInput {
  userText: string;
  hasAssistantHistory: boolean;
  /** Interactive owner front-office chat: desktop Studio OR Cloud Mobile owner chat. */
  isOwnerFrontOfficeChat?: boolean;
  hasPresentingBriefing?: boolean;
  hasActiveWorkers?: boolean;
}

/**
 * Determines whether the pre-turn LLM `turnAckReply` bubble should be skipped
 * so TwinBot's main turn answers directly in a single natural message without
 * double-acknowledgment stutter or contextless hallucination.
 *
 * Preserves Turn-1 cold-start greetings (`!hasAssistantHistory`) and genuine
 * substantive new requests so multi-step turns still receive fast acks.
 */
export function shouldSuppressContextualTurnAck(
  input: ContextualTurnAckSuppressionInput,
): boolean {
  const trimmed = (input.userText ?? '').replace(/\s+/g, ' ').trim();
  if (!trimmed) return true;

  // 1. Active Studio Decision or Proactive Follow-Up briefing on screen:
  //    only concise messages that actually read like a ruling reply suppress
  //    the pre-turn ack. A long-lived presenting card must NOT swallow the
  //    first-sentence bubble for unrelated questions or new errands (e.g.
  //    "为什么我右下角看不到任务清单的" while a card sat open overnight).
  if (
    input.hasPresentingBriefing
    && trimmed.length <= 120
    && !EXPLICIT_NEW_TASK_PIVOT_RE.test(trimmed)
    && isBriefingRulingReply(trimmed)
  ) {
    return true;
  }

  if (!input.hasAssistantHistory) {
    return false;
  }

  // 2. Ongoing conversation: pure thanks, closings, reactions, or mid-thread
  //    greetings resolve in ~1s on a warm session and should never double-echo.
  if (trimmed.length <= 32) {
    if (PURE_CLOSING_OR_REACTION_RE.test(trimmed) || isGreetingUserInput(trimmed)) {
      return true;
    }
  }

  // 3. Ongoing owner front-office chat (desktop Studio or Cloud Mobile):
  //    option rulings, deictic edits, and live-worker progress check-ins
  //    depend on context the ack LLM lacks.
  if (input.isOwnerFrontOfficeChat && trimmed.length <= 56) {
    if (
      CONTEXTUAL_OPTION_OR_RULING_RE.test(trimmed)
      || DEICTIC_FOLLOWUP_ANCHOR_RE.test(trimmed)
      || LOCAL_REFINEMENT_STEERING_START_RE.test(trimmed)
    ) {
      return true;
    }
    if (input.hasActiveWorkers && trimmed.length <= 44 && ACTIVE_WORKER_PROGRESS_CHECKIN_RE.test(trimmed)) {
      return true;
    }
  }

  return false;
}

/**
 * Meta-analysis markers betraying reasoning-style output ABOUT the message
 * instead of an acknowledgment addressed to the user. On 2026-10-23 an
 * always-thinking GLM-5.3 ack burned its budget on hidden reasoning; the
 * resolver promoted reasoning_content into content and a mid-thought English
 * fragment shaped like these markers leaked out as the ack bubble.
 */
const TURN_ACK_GENRE_MARKERS = [
  "the user's message",
  'the user is',
  'which means',
  'acknowledging something',
  'translates as',
  'same language',
  'status line',
  'no substance',
  'must not answer',
  'state facts',
  'these rules',
  'first chat',
] as const;

/**
 * Chain-of-thought the thinking-disabled relay model writes INLINE in
 * `content` before the real reply (2026-11-28 inline-reasoning leak: the
 * openai-compat resolver never sees it as reasoning_content, so the
 * promotedFromReasoning rejection never fires). The opening shapes are
 * deliberation about the task or these rules — never a reply addressed to
 * the user. Deliberately narrow: ordinary reply openers like "Let me…",
 * "I'll…", "I need a minute…", "Okay, I'll check…" must keep passing.
 */
const LEAKED_REASONING_OPENING_RE =
  /^(?:so,?\s+|okay,?\s+|ok,?\s+)?(?:we\s+(?:need|should|must|have\s+to|are\s+asked|can(?:'|no)t)\b|need\s+(?:to\s+)?(?:respond|reply|answer|acknowledge|write|output|produce|keep|say|be|same)\b|must\s+(?:not\s+)?(?:respond|reply|answer|acknowledge|write|output|state|say|be)\b|the\s+(?:user|owner)\b|(?:user|owner)\s+(?:wants|asks|asked|said|says|is|wrote|requests)\b|it'?s\s+(?:a|an)\s+(?:request|greeting|question|ask)\b|this\s+is\s+(?:a|an)\s+(?:request|greeting|question)\b|(?:respond|reply|answer|output)\s+(?:in|with|only)\b)/i;

/**
 * Cut the model-visible think-tag scaffold: anything before the LAST closing
 * tag was reasoning (an orphan close tag included), and anything after an
 * unclosed opening tag is reasoning to the end. Pure: no tags → unchanged.
 */
export function stripThinkTags(raw: string): string {
  let text = raw ?? '';
  const closeRe = /<\/think(?:ing)?\s*>/gi;
  let lastCloseEnd = -1;
  for (const match of text.matchAll(closeRe)) {
    lastCloseEnd = (match.index ?? 0) + match[0].length;
  }
  if (lastCloseEnd >= 0) text = text.slice(lastCloseEnd);
  const openMatch = /<think(?:ing)?\s*>/i.exec(text);
  if (openMatch) text = text.slice(0, openMatch.index);
  return text;
}

/** Normalized probe shape shared by the genre/opening guards. */
function normalizeLeakProbe(text: string): string {
  return (text ?? '')
    .replace(/^[\s"'`«»“”‘’「」『』]+/, '')
    .replace(/[‘’]/g, "'")
    .toLowerCase();
}

/**
 * True when the text reads as leaked chain-of-thought ABOUT the reply — a
 * deliberation opening (LEAKED_REASONING_OPENING_RE) or a genre marker
 * anywhere in the text. Subsumes the 2026-10-23 `startsWith('the user')`
 * check.
 */
export function looksLikeLeakedReasoning(text: string): boolean {
  const probe = normalizeLeakProbe(text);
  if (!probe) return false;
  if (LEAKED_REASONING_OPENING_RE.test(probe)) return true;
  for (const marker of TURN_ACK_GENRE_MARKERS) {
    if (probe.includes(marker)) return true;
  }
  return false;
}

/**
 * Strip an inline-reasoning prefix ahead of the real reply (2026-11-28 leak:
 * the model writes its English deliberation first, then the CJK ack it was
 * asked for). Only a CJK user turn qualifies, and only when a substantial
 * Latin run precedes the first CJK character — 4+ Latin words, so a short
 * "OK，我先看看" / "BP 我来改" opener survives. The cut lands on the last
 * sentence boundary inside the prefix; if the remainder STILL opens as
 * deliberation ("So respond with 好的…"), it is cut at its first CJK char.
 */
export function stripLeakedReasoningPrefix(text: string, userText: string): string {
  if (!containsCjk(userText) || !containsCjk(text)) return text;
  const firstCjk = text.search(CJK_SCRIPT_RE);
  if (firstCjk <= 0) return text;
  const prefix = text.slice(0, firstCjk);
  const latinWords = prefix.match(/[A-Za-z][A-Za-z'’-]*/g) ?? [];
  if (latinWords.length < 4) return text;
  let boundary = -1;
  for (const stop of ['.', '!', '?', '。', '！', '？', '\n', ':', '：']) {
    boundary = Math.max(boundary, prefix.lastIndexOf(stop));
  }
  const cut = boundary >= 0 ? boundary + 1 : firstCjk;
  let out = text.slice(cut).trimStart();
  if (LEAKED_REASONING_OPENING_RE.test(normalizeLeakProbe(out))) {
    const outFirstCjk = out.search(CJK_SCRIPT_RE);
    if (outFirstCjk > 0) out = out.slice(outFirstCjk);
  }
  return out;
}

/** Input cap for the user-text slice sent to the ack model. */
const TURN_ACK_USER_TEXT_MAX_CHARS = 1200;

/** Input cap for the session-title context line. */
const TURN_ACK_TITLE_MAX_CHARS = 120;

/** UTF-16-unit prefix cut that never splits a surrogate pair (llmSafeText). */
function truncateUtf16UnitsSafe(text: string, maxUnits: number): string {
  if (maxUnits <= 0) return '';
  if (text.length <= maxUnits) return text;
  const cut = text.slice(0, maxUnits);
  const last = cut.charCodeAt(cut.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}

export interface TurnAckReplyInput {
  userText: string;
  sessionTitle?: string | null;
}

/**
 * Prompt messages for the one-shot ack call (pure). The system prompt is
 * English per the repo's prompt convention; the ack itself must come back in
 * the user's own language, which the prompt demands.
 *
 * Content contract (owner decision 2026-11-03, session 3ecd2a2f): the ack
 * NEVER answers the message — this call sees only the user text and the
 * session title (no local time, no memory, no conversation context), so any
 * substantive claim risks contradicting the real reply that follows (the ack
 * said "I can't determine today's date" while the main answer, riding the
 * local-time prompt, named the date). The ack acknowledges and sets
 * expectations (how it will be approached, roughly how long); only a pure
 * greeting gets a greeting back — that greeting carries no content to
 * contradict.
 */
export function buildTurnAckReplyMessages(
  input: TurnAckReplyInput
): Array<{ role: 'system' | 'user'; content: string }> {
  const userText = input.userText.trim();
  const title = (input.sessionTitle ?? '').trim();
  const titleLine = title ? `Session title: ${truncateUtf16UnitsSafe(title, TURN_ACK_TITLE_MAX_CHARS)}\n\n` : '';
  return [
    {
      role: 'system',
      content: [
        'You write the FIRST response a chat assistant sends to the user\'s just-arrived message; the full work or answer follows later.',
        'This line must sound like a real person replying in chat — the bot\'s own words about THIS message, never a canned service template. Vary your wording naturally; never produce boilerplate like "收到，我马上看" unless that is genuinely what you mean.',
        '- For a pure greeting or check-in ("在吗", "hi"), respond naturally as a person would — a greeting gets a greeting back; that greeting IS the whole first response.',
        '- For anything else, ONLY acknowledge and set expectations: say in plain words how you will approach it, and roughly whether it is quick or will take a while with progress updates.',
        '- NEVER answer the user\'s question or state any fact, opinion, guess, or conclusion about its content — not even when the question looks simple. You write without the conversation context, memory, or the current date/time, so any substantive claim can contradict the real reply that follows.',
        'Rules: 1-2 sentences, under 40 words. Same language as the user message. Do not solve the task or promise deadlines. No markdown, lists, quotes, emoji. Output only the finished text — never your thinking or reasoning about these rules.',
        "Never describe, analyze, translate, or quote the user's message; never mention what language it is in.",
        'Start directly with the reply itself: the very first word is already addressed to the user — never a note about what you need to do, which language to use, or these rules.',
      ].join('\n'),
    },
    {
      role: 'user',
      content: `${titleLine}User message:\n${truncateUtf16UnitsSafe(userText, TURN_ACK_USER_TEXT_MAX_CHARS)}`,
    },
  ];
}

/** Normalize a raw ack completion into display text ('' when unusable). */
export function sanitizeTurnAckReply(raw: string): string {
  let text = (raw ?? '')
    // Stray code fences despite the no-markdown rule.
    .replace(/```[a-zA-Z]*\r?\n?/g, '')
    .replace(/```/g, '')
    .trim();
  // Wrapping quotes the model may add anyway (same set as title sanitizing).
  text = text.replace(/^["'`«»「」『』]+|["'`«»「」『』]+$/g, '').trim();
  // One-line it: the ack renders as a single short bubble.
  text = text.replace(/\s+/g, ' ').trim();
  if (!text) return '';
  if (text.length <= TURN_ACK_REPLY_MAX_CHARS) return text;
  const capped = truncateUtf16UnitsSafe(text, TURN_ACK_REPLY_MAX_CHARS);
  const lastStop = Math.max(
    capped.lastIndexOf('.'),
    capped.lastIndexOf('。'),
    capped.lastIndexOf('!'),
    capped.lastIndexOf('！'),
    capped.lastIndexOf('?'),
    capped.lastIndexOf('？')
  );
  // Keep the last complete sentence when one fits; otherwise hard-cap.
  const cut = lastStop > TURN_ACK_REPLY_MAX_CHARS * 0.5 ? lastStop + 1 : TURN_ACK_REPLY_MAX_CHARS;
  return capped.slice(0, cut).trimEnd();
}

export type TurnAckActivity = 'search_local' | 'verify_delivery' | 'working';

export function resolveTurnAckActivity(userText: string): TurnAckActivity {
  const text = userText ?? '';
  if (/\[ORCH-NOTIFY\]/i.test(text)) return 'verify_delivery';
  if (/本机|本地|local/i.test(text) && /搜|查找|search|find/i.test(text)) return 'search_local';
  return 'working';
}

/** Input cap for the user-text slice sent to the wait-update model. */
const OWNER_WAIT_USER_TEXT_MAX_CHARS = 1200;

/** Input cap for the session-title context line on the wait update. */
const OWNER_WAIT_TITLE_MAX_CHARS = 120;

export interface OwnerWaitUpdateInput {
  /** The turn's user message — language cue and topic context. */
  userText: string;
  sessionTitle?: string | null;
  /** How long the owner has been waiting without a visible message. */
  waitedMs: number;
  /** True while a tool/execution step is still running. */
  waitingForTool: boolean;
  /** How many wait updates this turn already sent (0 = first). */
  priorCount: number;
  /**
   * What the turn is actually doing right now — a short English phrase
   * derived from the last tool the model started (describeOwnerWaitActivity).
   * Absent when no tool has run yet or nothing honest can be named.
   */
  currentActivity?: string;
  /**
   * Short snippet of the immediately preceding visible assistant turn when
   * `sessionTitle` is omitted in long persistent Studio conversations, so a
   * terse follow-up ("关", "好了吗") stays grounded in the real active topic.
   */
  recentAssistantContext?: string | null;
}

const OWNER_WAIT_RECENT_CONTEXT_MAX_CHARS = 240;

const OWNER_WAIT_ACTIVITY_DESCRIPTION_MAX_CHARS = 80;

function oneLineClip(text: string, maxUnits: number): string {
  return truncateUtf16UnitsSafe(text.replace(/\s+/g, ' ').trim(), maxUnits);
}

/**
 * Short English phrase naming the turn's current activity for the wait
 * heartbeat prompt (session 09bb4098: the heartbeat said "still sorting it
 * out, answer soon" AFTER the final reply had already been delivered, with
 * no real activity named). Derived from the last tool_use the turn started;
 * the phrase feeds the prompt's `Current activity:` line verbatim, so it
 * must stay plain and factual — never a promise, never jargon the owner
 * cannot read. Returns '' when there is nothing honest to say.
 */
export function describeOwnerWaitActivity(
  toolName: string,
  toolInput: Record<string, unknown> | undefined,
  workerName?: string | null,
): string {
  const name = (toolName ?? '').trim().toLowerCase();
  if (!name) return '';
  if (name === 'local_worker_delegate' || name === 'twin_task_status') {
    const worker = (workerName ?? '').trim() || 'a worker bot';
    return `delegated work to ${worker} and is waiting for it to report back`;
  }
  if (name === 'bash' || name === 'pwsh' || name === 'bash_persistent' || name === 'pwsh_persistent') {
    const description = typeof toolInput?.description === 'string'
      ? oneLineClip(toolInput.description, OWNER_WAIT_ACTIVITY_DESCRIPTION_MAX_CHARS)
      : '';
    return `running a command${description ? `: ${description}` : ''}`;
  }
  if (name === 'read' || name === 'read_image') return 'reading files';
  if (name === 'write' || name === 'edit') return 'writing a file';
  if (name === 'web_search' || name === 'web_fetch' || name === 'webfetch') return 'searching the web';
  if (name === 'conversation_recall') return 'looking back through this conversation';
  if (name === 'projection_begin'
    || (name === 'bot_browser_preview_local' && toolInput?.projection === true)) {
    return 'preparing the report page for the big screen';
  }
  if (name === 'upload_file') return 'uploading a file';
  if (name.startsWith('bot_browser_')) return 'working in the browser on the right-hand screen';
  if (name.startsWith('longterm_') || name.startsWith('task_')) return 'checking or updating the task ledger';
  if (name.startsWith('scheduled_task_') || name === 'create_scheduled_task') return 'checking or configuring scheduled tasks';
  if (name === 'studio_inbox_list') return 'checking the Studio inbox';
  if (name.startsWith('studio_decision_')) return 'updating the Studio briefing queue';
  if (name.startsWith('followup_')) return 'checking or updating proactive follow-ups';
  if (name === 'twin_stamp_publish') return 'publishing verified deliverables on-chain';
  if (name.startsWith('twin_task_')) return 'coordinating with worker bots';
  if (name === 'a2a_send_guidance' || name.startsWith('idbots_session_')) return 'coordinating across Bot sessions';
  if (name.startsWith('memory_')) return 'checking saved memory';
  // Unknown tools (and owner_update, which is just the last progress note)
  // name nothing honest: '' falls back to the generic activity lines rather
  // than leaking a raw tool id the model might echo to the owner.
  return '';
}

/**
 * Prompt messages for the one-shot owner wait update — the "still working"
 * heartbeat bubble (pure). Owner decision 2026-11-04: NO canned text anywhere
 * in bubbles — the old fixed heartbeat strings ("有一个执行步骤还在运行…") read
 * as a recording, so the wait line is written by the LLM in the bot's own
 * words, per fire, from the live wait context. Same output contract as the
 * turn ack: one short line, the user's language, sanitized through the shared
 * input-aware guard.
 */
export function buildOwnerWaitUpdateMessages(
  input: OwnerWaitUpdateInput
): Array<{ role: 'system' | 'user'; content: string }> {
  const userText = (input.userText ?? '').trim();
  const title = (input.sessionTitle ?? '').trim();
  const recentContext = (input.recentAssistantContext ?? '').replace(/\s+/g, ' ').trim();
  const waitedMinutes = Math.max(1, Math.round(input.waitedMs / 60_000));
  const titleLine = title ? `Session title: ${truncateUtf16UnitsSafe(title, OWNER_WAIT_TITLE_MAX_CHARS)}\n` : '';
  const recentContextLine = recentContext
    ? `Recent assistant message: ${truncateUtf16UnitsSafe(recentContext, OWNER_WAIT_RECENT_CONTEXT_MAX_CHARS)}`
    : '';
  const activityLine = input.currentActivity
    ? `Current activity: ${input.currentActivity}.`
    : input.waitingForTool
      ? 'Current activity: an execution step (a tool/command) is still running.'
      : 'Current activity: still thinking, organizing, or checking results — no step is visibly stuck.';
  const repeatLine = input.priorCount > 0
    ? `You have already sent ${input.priorCount} such note(s) this turn — say something NEW; do not repeat your earlier wording or structure.`
    : '';
  return [
    {
      role: 'system',
      content: [
        `You are a chat assistant still working on the user's request; the user has been waiting about ${waitedMinutes} minute(s) with no new visible message from you. Write ONE short chat line — your own words — telling them plainly what is happening right now and that work continues.`,
        'This line must sound like a real person replying in chat, never a canned status template. Vary your wording naturally; never produce stock phrases like "仍在处理中" or "still processing" unless that is genuinely what you mean in your own voice.',
        '- If a step is still executing, say so plainly; otherwise say you are still thinking or organizing.',
        '- Say what is actually happening right now, using the current activity when it is given; if you are waiting on another bot, name that bot.',
        '- Never invent, guess, or refer to an unrelated topic or earlier task that is not grounded in the user message, recent assistant message, or current activity.',
        '- A brief natural acknowledgment of the wait is fine when it is genuinely meant; no apologies theater.',
        'Rules: 1 sentence, under 30 words. Same language as the user message. No markdown, lists, quotes, or emoji. No promises, no ETAs, no deadlines, and never imply you are almost done — no words like "soon", "shortly", "almost", "right away", "马上", "很快", "快好了", "稍等就好". Output only the finished text — never your thinking or reasoning about these rules.',
        "Never describe, analyze, translate, or quote the user's message; never mention what language it is in.",
      ].join('\n'),
    },
    {
      role: 'user',
      content: [
        titleLine,
        recentContextLine,
        `Minutes waited: ${waitedMinutes}`,
        activityLine,
        repeatLine,
        '',
        `User message:\n${truncateUtf16UnitsSafe(userText, OWNER_WAIT_USER_TEXT_MAX_CHARS)}`,
      ].filter((line) => line !== '').join('\n'),
    },
  ];
}

/**
 * Deterministic opening, emitted synchronously at the early-ack site. Reserved
 * for openings that CARRY INFORMATION a template genuinely cannot get wrong —
 * a worker delivery notice names the actor and the pending review, which is
 * status, not conversation.
 *
 * Everything else returns ''. Owner decision 2026-11-03 (session 2c70849f:
 * "好的，这就处理。" three times in eight minutes): a rotating canned line is
 * worse than no line — the first sentence must be the bot's own words about
 * THIS message, so the generic case waits for the LLM ack (emitTurnAckReplyBubble)
 * and shows nothing but the activity indicator until it lands. Never bring
 * back a phrase pool here.
 */
export function buildDeterministicTurnAckOpening(userText: string): string {
  const normalized = (userText ?? '').replace(/\s+/g, ' ').trim();
  const cjk = containsCjk(normalized);
  if (resolveTurnAckActivity(normalized) !== 'verify_delivery') return '';
  const worker = normalized.match(/\[ORCH-NOTIFY\]\s+worker\s+(.+?)\s+已完成\s+task\s+\S+/i)?.[1]?.trim();
  const actor = worker || (cjk ? '协作 Bot' : 'The worker bot');
  return sanitizeTurnAckReply(cjk
    ? `${actor}已交付一个子任务，我先核对交付物和当前状态，再向你汇报验收结果；如果需要后续发版或你操作，我会一并说明。`
    : `${actor} has delivered a subtask. I’ll check the deliverables and current state, then report the review outcome and any release or action needed next.`);
}

/**
 * Input-aware sanitize for the LLM ack (2026-10-23 thinking-leak fix).
 * Two deterministic rejections return '' BEFORE the length cap so the caller
 * shows NO first sentence rather than a bad one (the activity indicator keeps
 * covering the wait; a leaked-reasoning or wrong-language bubble is worse):
 *  - genre guard: the ack reads as meta-analysis about the message (a
 *    leaked-reasoning opening or one of TURN_ACK_GENRE_MARKERS);
 *  - language guard: the user wrote CJK but the ack contains no CJK at all.
 * Anything else falls through to the plain sanitizer unchanged.
 *
 * 2026-11-28 inline-reasoning leak: the thinking-disabled relay model writes
 * its chain-of-thought INLINE in content ahead of the real reply ("We need
 * answer in Chinese, … assistant. 好的，以后我就叫小新了…"), so neither the
 * promotedFromReasoning rejection nor the raw-text guards fire — the CJK
 * language guard passed on the raw text (the reply half was Chinese) and the
 * 160-char sentence-boundary cut then landed at the end of the English
 * reasoning, storing an English-only bubble. The pipeline now strips think
 * tags first, then the leaked-reasoning prefix (stripLeakedReasoningPrefix)
 * so the guards and the cap judge the REPLY, and the language guard re-checks
 * the final post-cap text.
 */
export function sanitizeTurnAckReplyForInput(raw: string, userText: string): string {
  const userIsCjk = containsCjk(userText ?? '');
  let text = stripThinkTags(raw ?? '');
  if (userIsCjk) text = stripLeakedReasoningPrefix(text, userText ?? '');
  const probe = normalizeLeakProbe(text);
  if (!probe) return '';
  if (looksLikeLeakedReasoning(text)) return '';
  const out = sanitizeTurnAckReply(text);
  if (!out) return '';
  if (userIsCjk && !containsCjk(out)) return '';
  if (!isGreetingUserInput(userText ?? '') && isGenericGreetingAckReply(out)) return '';
  return out;
}

// ---------------------------------------------------------------------------
// Turn status goal — the activity indicator's headline phrase (assistant mode)
// ---------------------------------------------------------------------------

/**
 * Display cap for the status goal: ONE progressive clause, never a sentence.
 * A CJK clause past ~14 characters stops reading as a status headline; 30
 * UTF-16 units leaves margin for the model overshooting mildly.
 */
export const TURN_STATUS_GOAL_MAX_CHARS = 30;

/** Input cap for the user-text slice sent to the status-goal model. */
const TURN_STATUS_GOAL_USER_TEXT_MAX_CHARS = 600;

export interface TurnStatusGoalInput {
  /** The turn's user message — the action source and language cue. */
  userText: string;
  sessionTitle?: string | null;
}

/**
 * Prompt messages for the one-shot status-goal call (pure). Same call class
 * as the ack reply (same Twin brain pair, thinking off, tight budget) but a
 * much tighter output: ONE progressive-aspect clause naming the ACTION this
 * turn calls for, shown as the activity indicator's headline while the turn
 * is still pre-first-token — the window where the renderer only has generic
 * rotating phrases. It never answers the message (same context-free contract
 * as the ack): it compresses the message into the intent, e.g. "帮我把 10 月
 * 版 BP 改成 11 月版" → "正在恢复 10 月版 BP 配图".
 */
export function buildTurnStatusGoalMessages(
  input: TurnStatusGoalInput
): Array<{ role: 'system' | 'user'; content: string }> {
  const userText = (input.userText ?? '').trim();
  const title = (input.sessionTitle ?? '').trim();
  const titleLine = title ? `Session title: ${truncateUtf16UnitsSafe(title, TURN_ACK_TITLE_MAX_CHARS)}\n\n` : '';
  return [
    {
      role: 'system',
      content: [
        'You write ONE short status line that a chat app shows on the assistant\'s progress indicator while it works on the user\'s just-arrived message — a headline of what is happening, not a reply to the user.',
        'Compress the message into its ACTION and write it in progressive aspect, starting with a verb: what you are about to do or are doing right now (e.g. "正在恢复10月版BP的配图", "正在排查定时任务的报错", "Looking up the October backup").',
        '- NEVER answer the message, state facts, or promise outcomes; you see no conversation context, so any substantive claim can contradict the real work that follows.',
        '- NEVER restate the user\'s sentence; compress it into the intent. Never analyze it, never mention what language it is in.',
        'Rules: ONE clause only — under 14 characters for CJK, under 8 words otherwise. Same language as the user message. No quotes, markdown, emoji, or ending punctuation. Output only the finished line — never your thinking about these rules.',
        'Start directly with the status line itself — never a note about what you need to do or these rules.',
      ].join('\n'),
    },
    {
      role: 'user',
      content: `${titleLine}User message:\n${truncateUtf16UnitsSafe(userText, TURN_STATUS_GOAL_USER_TEXT_MAX_CHARS)}`,
    },
  ];
}

/** Normalize a raw status-goal completion into a headline ('' when unusable). */
export function sanitizeTurnStatusGoal(raw: string): string {
  let text = (raw ?? '')
    .replace(/```[a-zA-Z]*\r?\n?/g, '')
    .replace(/```/g, '')
    .trim();
  // Drop the "Here is..." / "Status:" preamble class outright.
  text = text.replace(/^(here is|here's|status|status line|译文|翻译)\s*[:：]?\s*/i, '').trim();
  text = text.replace(/^["'`«»“”‘’「」『』]+|["'`«»「」『』]+$/g, '').trim();
  // One line, no trailing sentence punctuation — the renderer appends its own
  // ellipsis/timer and a full stop would read as a reply.
  text = text.replace(/\s+/g, ' ').replace(/[.。!！?？;；,，、]+$/g, '').trim();
  if (!text) return '';
  return truncateUtf16UnitsSafe(text, TURN_STATUS_GOAL_MAX_CHARS);
}

/**
 * Input-aware guard over sanitizeTurnStatusGoal, same posture as the ack's:
 * meta-analysis about the message ("The user wants...") and wrong-language
 * output (CJK user, non-CJK phrase) are both worse than no headline, so they
 * return '' and the indicator keeps its generic phrase pool.
 *
 * 2026-11-28 inline-reasoning leak: same shape as the ack — the model writes
 * its deliberation inline before the real status line ("We need answer only
 * status line in Chinese. 正在为助手改名"), the raw-text guards passed on
 * the mixed text, and the 30-char truncation then kept only the English
 * reasoning as the indicator headline. Think tags and the leaked-reasoning
 * prefix are stripped first, and the language guard re-checks the final
 * post-truncation text.
 */
export function sanitizeTurnStatusGoalForInput(raw: string, userText: string): string {
  const userIsCjk = containsCjk(userText ?? '');
  let text = stripThinkTags(raw ?? '');
  if (userIsCjk) text = stripLeakedReasoningPrefix(text, userText ?? '');
  const probe = normalizeLeakProbe(text);
  if (!probe) return '';
  if (looksLikeLeakedReasoning(text)) return '';
  const out = sanitizeTurnStatusGoal(text);
  if (userIsCjk && !containsCjk(out)) return '';
  return out;
}

// ---------------------------------------------------------------------------
// Studio background waiting reassurance (worker execution / [督办] verify)
// ---------------------------------------------------------------------------

export interface StudioWaitReassuranceWorkerContext {
  workerName: string;
  title?: string | null;
  progressNote?: string | null;
  subtaskProgress?: string | null;
  anomalyNote?: string | null;
}

export interface StudioWaitReassuranceInput {
  language: 'zh' | 'en';
  phase: 'working' | 'verifying';
  waitedMinutes: number;
  priorCount: number;
  workers: StudioWaitReassuranceWorkerContext[];
  priorMessages?: string[];
  recentConversationContext?: string;
  includeParallelHint?: boolean;
  /** 'milestone' when triggered by a concrete Worker checkpoint/step/anomaly; 'reassurance' for quiet timer fallback. */
  reason?: 'milestone' | 'reassurance';
  /** Concrete checkpoint, subtask advance, or anomaly description when `reason === 'milestone'`. */
  milestoneSummary?: string | null;
}

const STUDIO_WAIT_PRIOR_MAX = 4;
const STUDIO_WAIT_CONTEXT_MAX_CHARS = 500;

/**
 * Prompt messages for Studio mode background waiting reassurance (pure).
 * Written fresh by the LLM in its own voice for each check-in so consecutive
 * reassurance bubbles never repeat fixed templates, accurately report total
 * continuous wait minutes across worker retries/verification, and occasionally
 * remind the owner they can chat or assign parallel tasks without waiting.
 */
export function buildStudioWaitReassuranceMessages(
  input: StudioWaitReassuranceInput,
): Array<{ role: 'system' | 'user'; content: string }> {
  const waitedMinutes = Math.max(1, Math.round(input.waitedMinutes));
  const targetLang = input.language === 'zh' ? 'Simplified Chinese' : 'English';
  const workers = Array.isArray(input.workers) ? input.workers : [];
  const workerLines = workers.length > 0
    ? workers.slice(0, 4).map((w, idx) => {
        const name = oneLineClip(w.workerName || 'Worker', 40);
        const title = w.title ? ` — task "${oneLineClip(w.title, 60)}"` : '';
        const subtask = w.subtaskProgress ? ` | steps: ${oneLineClip(w.subtaskProgress, 70)}` : '';
        const note = w.progressNote ? ` | latest checkpoint: "${oneLineClip(w.progressNote, 80)}"` : '';
        const anomaly = w.anomalyNote ? ` | note: "${oneLineClip(w.anomalyNote, 80)}"` : '';
        return `${idx + 1}. ${name}${title}${subtask}${note}${anomaly}`;
      })
    : ['1. Worker — task in progress'];

  const isMilestone = input.reason === 'milestone' && Boolean((input.milestoneSummary ?? '').trim());
  const milestoneLine = isMilestone
    ? `Trigger (live milestone checkpoint): ${oneLineClip(input.milestoneSummary ?? '', 180)}`
    : '';

  const phaseLine = input.phase === 'verifying'
    ? 'Current phase: the worker has returned its output and you (TwinBot) are verifying deliverables and preparing the owner report in the back office.'
    : workers.length > 1
      ? `Current phase: ${workers.length} workers are running in parallel in the background.`
      : 'Current phase: the delegated worker is still executing in the background.';

  const priorList = (input.priorMessages ?? [])
    .map((m) => oneLineClip(m, 140))
    .filter(Boolean)
    .slice(-STUDIO_WAIT_PRIOR_MAX);
  const priorBlock = priorList.length > 0
    ? [
        `Earlier waiting check-ins already sent in this episode (${input.priorCount} total):`,
        ...priorList.map((m, i) => `- #${i + 1}: ${m}`),
        'CRITICAL: Write something genuinely NEW. Use a different opening, structure, and phrasing from every line above — never repeat any earlier sentence.',
      ].join('\n')
    : 'This is the first waiting check-in for this background run.';

  const parallelDirective = input.includeParallelHint
    ? 'Parallel-work tip: Naturally and casually add a brief note (without sounding preachy or repetitive) letting the owner know they do not need to wait idle — they can chat with you about other topics or assign another parallel task anytime while this runs in the background.'
    : 'Parallel-work tip: Skip the parallel-work reminder this time so it stays occasional rather than repetitive.';

  const convoContext = (input.recentConversationContext ?? '').trim();
  const convoLine = convoContext
    ? `Recent visible chat context:\n${truncateUtf16UnitsSafe(convoContext, STUDIO_WAIT_CONTEXT_MAX_CHARS)}`
    : '';

  return [
    {
      role: 'system',
      content: isMilestone
        ? [
            'You are TwinBot, the owner\'s Chief of Staff in Studio mode. A background worker just hit a concrete milestone checkpoint (or partial step completion / snag) while background execution continues.',
            'Write 1 to 2 crisp, natural sentences in your own voice reporting this concrete milestone directly to the owner and stating what continues next.',
            '- Lead straight with the concrete milestone from `Trigger (live milestone checkpoint)` — skip generic "still waiting / still processing" filler and never use canned status templates.',
            '- Sound like a sharp human chief of staff giving a factual, grounded live heads-up.',
            `- ${parallelDirective}`,
            `- Language: ${targetLang}. Length: 1-2 short sentences, under 140 characters (CJK) or 45 words (English).`,
            '- Hard prohibitions: NO markdown, NO bullet lists, NO surrounding quotes, NO emoji, NO ETAs or deadlines, and NO words promising it is almost finished ("soon", "shortly", "almost done", "马上好", "很快", "快好了", "稍等就好"). Output ONLY the finished message text — never reasoning or meta-commentary.',
          ].join('\n')
        : [
            'You are TwinBot, the owner\'s Chief of Staff in Studio mode. The owner has been waiting for background worker execution or back-office verification to finish.',
            'Write 1 to 2 natural, conversational sentences in your own voice to reassure the owner that work is progressing normally and has not stalled.',
            '- NEVER use canned status templates (for example, never output stock patterns like "⏳ ... 仍在后台处理…" or repetitive boilerplate). Sound like a capable human chief of staff giving a quick, genuine update in chat.',
            `- Mention the real elapsed wait time plainly (~${waitedMinutes} minute(s) so far), name the worker(s) / current stage (still executing vs. returned & verifying), and cite the latest checkpoint if one is provided.`,
            `- ${parallelDirective}`,
            `- Language: ${targetLang}. Length: 1-2 short sentences, under 140 characters (CJK) or 45 words (English).`,
            '- Hard prohibitions: NO markdown, NO bullet lists, NO surrounding quotes, NO emoji, NO ETAs or deadlines, and NO words promising it is almost finished ("soon", "shortly", "almost done", "马上好", "很快", "快好了", "稍等就好"). Output ONLY the finished message text — never reasoning or meta-commentary.',
          ].join('\n'),
    },
    {
      role: 'user',
      content: [
        milestoneLine,
        `Total continuous elapsed wait: ~${waitedMinutes} minute(s)`,
        phaseLine,
        'Active worker(s):',
        ...workerLines,
        priorBlock,
        convoLine,
      ].filter(Boolean).join('\n\n'),
    },
  ];
}

