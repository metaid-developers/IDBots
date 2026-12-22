import { DSH_RUNTIME_BOOT_ERROR_CODE } from './dshRuntimeBootError';

/**
 * Shared helpers for deciding whether an assistant message is a *usable*
 * final reply/handoff.
 *
 * The DeepSeek Responses path in coworkOpenAICompatProxy injects
 * `DEEPSEEK_RESPONSES_REASONING_PLACEHOLDER` into request history when
 * reasoning is unrecoverable. On some upstreams that placeholder also
 * round-trips back as thinking content and gets persisted as an assistant
 * message. Any consumer that extracts a "final reply" (skill-turn bridge,
 * worker delegation, group daemon) must treat that text as empty instead of
 * handing a fake "completed" result to the caller.
 */
export const DEEPSEEK_RESPONSES_REASONING_PLACEHOLDER = '[reasoning unavailable]';

/**
 * Cue fed back to the model when an empty terminal turn is auto-continued
 * (DeepSeek emitted only a reasoning block, then `end_turn`, with no text and
 * no tool_use). Mirrors the manual "继续" workaround: resume the session (full
 * history preserved) with a minimal instruction so the model performs the step
 * it clearly intended. This is real answer text — NOT the DeepSeek
 * `[reasoning unavailable]` placeholder — so `isNonAnswerAssistantReply` must
 * treat it as a genuine message and it can never itself look like another
 * empty terminal turn.
 */
export const EMPTY_TERMINAL_TURN_CONTINUE_PROMPT =
  'The previous turn ended without producing any output or tool action. Continue the task from where you left off and perform the next step.';

export const FINALIZATION_TURN_CONTINUE_PROMPT = [
  'The execution phase has stopped. Produce the owner-facing final response now, with no tool calls.',
  'Answer the user\'s original question directly in the first sentence, then give the verified outcome, any remaining limits, the next checkpoint, and any action or decision needed from the user.',
  'Integrate earlier assistant drafts with the final tool evidence instead of publishing only the latest addendum or a process note. Do not retell the execution log.',
  'For worker delivery notices, distinguish delivered-for-review from accepted or verified. Never claim verification that the tool evidence does not support.',
  'Use the conversation language and keep the response useful even if the larger task continues after this checkpoint.',
].join('\n');

/**
 * Cue fed back to the model when a turn was cut by the output-token ceiling
 * (turn/end reason `max-tokens`) and is auto-continued. Covers both shapes of
 * the truncation: a mid-reply cut (partial answer text) and a reasoning-only
 * burnout where thinking consumed the whole budget before any text or tool
 * call (the cw-86812c4f stall). Keep the reasoning short and deliver the
 * answer — otherwise a ceiling that thinking alone can exhaust truncates the
 * continuation too.
 */
export const TRUNCATED_TURN_CONTINUE_PROMPT =
  'Your previous response was cut off by the output token limit. Continue from where you left off with minimal further reasoning and deliver the complete answer.';

/**
 * Effort used for empty-terminal and max-tokens auto-continue turns.
 * Re-running the original effort (often `max`, thinking on) burns the output
 * ceiling on reasoning again — the 2026-09-14 silent stall after one
 * continuation (sessions e6af1710, 572751a8, 10b02949). `off` forces the
 * recovery turn to emit tools or visible text.
 */
export const CONTINUE_TURN_REASONING_EFFORT = 'off' as const;

/**
 * Provider failure codes that mean "the request never got answered for
 * environmental reasons" — network unreachable (TRANSPORT), request timed out
 * (TIMEOUT), provider 429/5xx (RATE_LIMIT/SERVER), a stream that closed
 * without any content (EMPTY_RESPONSE), or a stream that ended mid-flight
 * before the kernel saw message_stop (STREAM_CLOSED — the provider or an
 * intermediate gateway closed the SSE connection; same environmental class as
 * EMPTY_RESPONSE, just with partial content already streamed). These carry no
 * information about the model's own behavior: the same prompt is perfectly
 * answerable once the environment recovers, so the turn is worth resuming
 * instead of failing the task behind it. (2026-11-03 session cw-68650d7b: a
 * turn riding "Service is too busy" retries all the way to step 5 died on the
 * one request that got through with STREAM_CLOSED and was settled as failed.)
 */
export const TRANSIENT_TURN_ERROR_CODES: ReadonlySet<string> = new Set([
  'TRANSPORT',
  'TIMEOUT',
  'RATE_LIMIT',
  'SERVER',
  'EMPTY_RESPONSE',
  'STREAM_CLOSED',
]);

/**
 * Cue fed back to the model when a DSH turn died on a transient error (see
 * TRANSIENT_TURN_ERROR_CODES) and the runner auto-resumes it. Full session
 * history — including every tool result of the interrupted turn — is
 * preserved, so the model picks up exactly where the environment cut it off;
 * no tool side effects are replayed.
 */
export const TRANSIENT_TURN_RESUME_PROMPT =
  'The previous turn was interrupted by a transient network or provider failure. Continue the task from where you left off.';

/** Cue fed back to the model when a DSH turn died on a context-overflow error
 *  and the runner auto-resumed it on the fallback (larger-context) route. The
 *  history is fully preserved; the ask is to continue without re-reading
 *  everything, so the resumed request stays well inside the new window. */
export const OVERFLOW_TURN_RESUME_PROMPT =
  'The previous turn failed because it exceeded the previous model\'s context window; this turn continues on a fallback model with the full preserved history. Continue the task from where you left off, working from what is already in the conversation without re-reading files or repeating large tool calls.';

/**
 * Cue fed back to the model when a DSH turn died because the provider streamed
 * a tool call whose accumulated arguments never parsed as JSON (kernel code
 * MALFORMED_RESPONSE, "DeepSeek Messages stream: tool input is invalid JSON";
 * 2026-10-13 session 38c18094 on the native DeepSeek route). The kernel
 * discards the malformed step BEFORE any assistant message enters the session
 * history (only an assistant/attempt telemetry record is appended) and no tool
 * call from it ever dispatched, so the preserved history is consistent and the
 * model can simply re-issue the step — no side effects replay.
 */
export const MALFORMED_TOOL_CALL_TURN_CONTINUE_PROMPT =
  'The previous response was interrupted: a tool call was emitted with corrupted arguments that could not be parsed. Continue the task from where you left off and re-issue that step.';

/**
 * Cue fed back to the model when a DSH turn died on a CONFIG-class hard error
 * (credential rejected / model id not served) and the runner switched to the
 * fallback route for its single attempt. Naming the real cause matters: the
 * generic transient-resume cue tells the model a network blip happened, which
 * invites it to "wait and retry" behavior instead of just continuing the task
 * on the healthy route (2026-10-18 session 3144cb1a: 44 alternating
 * auth-failed/tool_removal pairs all read "transient network failure").
 */
export const CONFIG_HARD_FALLBACK_RESUME_PROMPT =
  'The previous turn failed because the primary model route rejected its configuration (credential rejected, or the model id is not served there). This turn continues on a fallback model route with the full preserved history. Continue the task from where you left off.';

/** True when a DSH turn outcome failed because the provider streamed tool-call
 *  arguments that never parsed as JSON — a stochastic model-side emission
 *  glitch on the DeepSeek Messages route, worth ONE automatic continue.
 *  Deliberately scoped to this exact fingerprint: other MALFORMED_RESPONSE
 *  details (SSE frame corruption, schema mismatches) can be persistent
 *  provider/adapter defects and never enter the auto-continue path. */
export function isMalformedToolCallDshTurnError(outcome: { kind?: string; error?: { code?: string; message?: string } }): boolean {
  if (outcome?.kind !== 'error') return false;
  const code = String(outcome.error?.code ?? '').toUpperCase();
  if (code === 'INVALID_TOOL_ARGUMENTS') return true;
  if (code !== 'MALFORMED_RESPONSE') return false;
  return /tool input is invalid JSON/i.test(String(outcome.error?.message ?? ''));
}

/**
 * Zhipu (Z.ai / bigmodel.cn) gateway transient-outage fingerprint, mirrored
 * verbatim from the upstream response body the gateway returns when it loses
 * its backend mid-request: `server_error: 网络错误，错误id <server-id> ，请稍
 * 后重试。[<server-id>]`. This is a fixed upstream error-body template (the
 * id is a server-side timestamp), not natural-language intent matching — same
 * category as the quota/auth fingerprints below. pi-ai's English-only failure
 * classifier cannot fingerprint the Chinese template and lands it on the
 * generic `PI_AI_ERROR` code, which used to bypass both turn-resume ladders
 * entirely (2026-11-01 session b07c64e9: two hard turn deaths at 21:13/21:40
 * while the same route served fine turns minutes either side; a full-corpus
 * journal scan 9/25–11/01 found 13 such deaths, all on zhipu routes, zero on
 * deepseek routes).
 */
const ZHIPU_GATEWAY_NETERR_MESSAGE_FINGERPRINT = /server_error: 网络错误，错误id [0-9a-zA-Z]+ ，请稍后重试/;

/**
 * Upstream gateway request-timeout fingerprint: the gateway answered HTTP 408
 * (it timed out reading our request) with no body, so pi-ai lands it on the
 * generic `PI_AI_ERROR` code with the kernel's `<status> status code (no
 * body)` template — same classifier family as the 400 template that rides
 * CONTEXT_WINDOW_EXCEEDED. RFC 9110 §15.5.9 permits replaying the identical
 * request, so the failure is environmental; anchored to the `PI_AI_ERROR`
 * code plus the exact template (same strictness as the other kernel-code-
 * anchored fingerprint checks) so no other kernel error sharing the message
 * shape is ever swallowed.
 */
const UPSTREAM_REQUEST_TIMEOUT_MESSAGE_FINGERPRINT = /^408 status code \(no body\)$/;

/** True when a DSH turn outcome is the upstream gateway's HTTP 408
 *  request-read timeout: the bodiless 408 rides the generic `PI_AI_ERROR`
 *  code with the kernel's `<status> status code (no body)` template (strict
 *  pair, same anchoring as the transient check below). Distinct from other
 *  transient deaths because the gateway gave up reading OUR request: while
 *  the cause persists (slow upload, oversized request) every identical
 *  replay times out the same way, so the caller should shrink the request
 *  (compact the history) before replaying instead of only resending it. */
export function isGatewayRequestTimeoutDshTurnError(outcome: { kind?: string; error?: { code?: string; message?: string } }): boolean {
  if (outcome?.kind !== 'error') return false;
  if (String(outcome.error?.code ?? '').toUpperCase() !== 'PI_AI_ERROR') return false;
  return UPSTREAM_REQUEST_TIMEOUT_MESSAGE_FINGERPRINT.test(String(outcome.error?.message ?? ''));
}

/** True when a DSH turn outcome is an error whose failure code is transient
 *  (environmental) and therefore worth an automatic turn-level resume — a
 *  kernel-normalized transient code, or a gateway transient-outage fingerprint
 *  riding the generic `PI_AI_ERROR` code (see the fingerprint comments above
 *  for why they cannot be kernel-classified). */
export function isTransientDshTurnError(outcome: { kind?: string; error?: { code?: string; message?: string } }): boolean {
  if (outcome?.kind !== 'error') return false;
  // Quota exhaustion can arrive as HTTP 429 / RATE_LIMIT (Zhipu weekly cap,
  // quota_exceeded bodies). Retrying the same route cannot heal it, so the
  // quota classification wins over the transient code set and the runner
  // switches to the fallback brain immediately instead of burning the resume
  // budget on the dead route.
  if (isQuotaDshTurnError(outcome)) return false;
  const code = outcome.error?.code;
  if (typeof code === 'string' && TRANSIENT_TURN_ERROR_CODES.has(code)) return true;
  if (isGatewayRequestTimeoutDshTurnError(outcome)) return true;
  return ZHIPU_GATEWAY_NETERR_MESSAGE_FINGERPRINT.test(String(outcome.error?.message ?? ''));
}

/**
 * Upstream relay / aggregator "503 no upstream provider available" fingerprint
 * (e.g. ABS `upstream_unavailable`). Unlike a brief network flap or single 502,
 * when the relay has already answered 503 `upstream_unavailable` across the
 * full step-level retry window (~2 minutes), burning 3 more 2-minute resume
 * loops on the exact same dead model route wastes ~8 minutes before switching
 * to the bot's healthy fallback brain.
 */
const UPSTREAM_UNAVAILABLE_ERROR_FINGERPRINT = /upstream_unavailable|no upstream provider available/i;

/** True when a DSH turn failed because the upstream relay reported that no
 *  upstream provider is available for this route (HTTP 503 `upstream_unavailable`). */
export function isUpstreamUnavailableDshTurnError(outcome: { kind?: string; error?: { code?: string; message?: string } }): boolean {
  if (outcome?.kind !== 'error') return false;
  const code = outcome.error?.code;
  const message = String(outcome.error?.message ?? '');
  if (!UPSTREAM_UNAVAILABLE_ERROR_FINGERPRINT.test(message)) return false;
  if (!code) return true;
  const upper = code.toUpperCase();
  return upper === 'SERVER' || upper === 'PI_AI_ERROR' || upper === 'UNKNOWN';
}

/**
 * Upstream "account has no spendable credit left" or "upstream subscription /
 * plan missing or expired" fingerprints mirrored from provider error bodies
 * (OpenAI-compat relays, DeepSeek, Volcengine Ark CodingPlan, Anthropic,
 * aggregator gateways). Upstream error-body fingerprints only — never
 * natural-language intent.
 */
const QUOTA_ERROR_MESSAGE_FINGERPRINT =
  /insufficient[ _-]?(credits?|quota|balance|funds|me)|me_insufficient|me_daily_limit|quota[ _-]?exceeded|quota has been exceeded|exhausted (?:your )?(?:quota|credits?)|billing[ _-]?limit|credit balance is too low|out of credits?|does not have (?:a |an )?(?:valid|active) [a-z0-9 _-]{0,40}\b(?:subscription|plan)\b|no (?:valid|active) [a-z0-9 _-]{0,40}\b(?:subscription|plan)\b|(?:subscription|plan)(?: has)? expired|expired (?:subscription|plan)|订阅已过期|套餐已过期|余额不足|额度不足|配额不足|每周\/每月使用上限/i;

/** True when a DSH turn outcome failed because the provider account ran out
 *  of spendable credit/balance — the kernel-normalized `QUOTA` code, or an
 *  upstream insufficient-credit fingerprint in the raw message. Retrying on
 *  the same route cannot succeed; the transcript error should name the
 *  provider/model so the operator knows what to top up or switch. */
export function isQuotaDshTurnError(outcome: { kind?: string; error?: { code?: string; message?: string } }): boolean {
  if (outcome?.kind !== 'error') return false;
  const code = outcome.error?.code;
  if (typeof code === 'string' && code.toUpperCase() === 'QUOTA') return true;
  return QUOTA_ERROR_MESSAGE_FINGERPRINT.test(String(outcome.error?.message ?? ''));
}

/** Coarse failure class of one model route inside a single turn. */
export type DshRouteFailureKind =
  | 'quota'
  | 'runtime-boot'
  | 'auth'
  | 'model-missing'
  | 'overflow'
  | 'transient'
  | 'other';

export interface DshRouteFailureEntry {
  /** User-facing provider label (e.g. 'ID.Bots' for the built-in relay). */
  providerLabel: string;
  model: string;
  kind: DshRouteFailureKind;
  /** True when the route was not called this turn because quota memory already marked it dry. */
  skipped?: boolean;
}

/** Classify a failed DSH turn outcome for the multi-route failure summary. */
export function classifyDshRouteFailure(outcome: { kind?: string; error?: { code?: string; message?: string } }): DshRouteFailureKind {
  if (outcome?.kind !== 'error') return 'other';
  const code = String(outcome.error?.code ?? '').toUpperCase();
  if (code === 'DSH_RUNTIME_BOOT_FAILED' || /failed to boot/i.test(String(outcome.error?.message ?? ''))) return 'runtime-boot';
  if (isQuotaDshTurnError(outcome)) return 'quota';
  if (isAuthDshTurnError(outcome)) return 'auth';
  if (isConfigModelMissingDshTurnError(outcome)) return 'model-missing';
  if (isOverflowDshTurnError(outcome)) return 'overflow';
  if (isTransientDshTurnError(outcome)) return 'transient';
  return 'other';
}

const DSH_ROUTE_FAILURE_REASON_ZH: Record<DshRouteFailureKind, string> = {
  quota: '额度不足',
  'runtime-boot': '未能启动（DSH 运行时依赖不匹配）',
  auth: '鉴权失败',
  'model-missing': '模型不存在',
  overflow: '上下文超限',
  transient: '服务暂时不可用',
  other: '不可用',
};

const DSH_ROUTE_FAILURE_REASON_EN: Record<DshRouteFailureKind, string> = {
  quota: 'out of credit',
  'runtime-boot': 'unable to boot (DSH runtime dependency mismatch)',
  auth: 'rejected by authentication',
  'model-missing': 'missing the requested model',
  overflow: 'over its context window',
  transient: 'temporarily unavailable',
  other: 'unavailable',
};

/**
 * Plain-language summary when the primary route AND its fallback/default
 * alternatives all failed in one turn (the common A2A failure: both the
 * bot's main LLM and its backup LLM are out of quota). The old terminal copy
 * named only the LAST route's raw provider error (or an ME admission mismatch
 * for the first), which read as if the backup had never been tried. Returns ''
 * for a single failed route so the existing single-route copy stays intact.
 */
export function buildRouteChainFailureNotice(
  entries: readonly DshRouteFailureEntry[],
  t: (zh: string, en: string) => string,
): string {
  const seen = new Set<string>();
  const unique: DshRouteFailureEntry[] = [];
  for (const entry of entries ?? []) {
    const model = String(entry?.model ?? '').trim();
    const provider = String(entry?.providerLabel ?? '').trim();
    if (!model) continue;
    const key = `${provider.toLowerCase()}\0${model.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push({ ...entry, model, providerLabel: provider });
  }
  if (unique.length < 2) return '';
  const allQuota = unique.every((entry) => entry.kind === 'quota');
  const allRuntimeBoot = unique.every((entry) => entry.kind === 'runtime-boot');
  const zhClauses = unique.map((entry, index) => {
    const label = index === 0 ? '主模型' : index === 1 ? '备用模型' : `备用模型 ${index + 1}`;
    const reason = entry.kind === 'quota' && entry.skipped
      ? (index === 0 ? '此前已额度不足（本轮未重复请求）' : '此前也已额度不足（本轮未重复请求）')
      : (index === 0 ? DSH_ROUTE_FAILURE_REASON_ZH[entry.kind] : `也${DSH_ROUTE_FAILURE_REASON_ZH[entry.kind]}`);
    return `${label} ${entry.model}${entry.providerLabel ? `（${entry.providerLabel}）` : ''}${reason}`;
  });
  const enClauses = unique.map((entry, index) => {
    const label = index === 0 ? 'primary model' : index === 1 ? 'fallback model' : `fallback model ${index + 1}`;
    const subject = `${label} ${entry.model}${entry.providerLabel ? ` (${entry.providerLabel})` : ''}`;
    if (entry.kind === 'quota' && entry.skipped) {
      return `${subject} was already out of credit earlier (skipped this turn)`;
    }
    return `${subject} is ${index > 0 ? 'also ' : ''}${DSH_ROUTE_FAILURE_REASON_EN[entry.kind]}`;
  });
  const zhAction = allQuota
    ? '当前没有可用的模型：请为主模型或备用模型的供应商充值，或在 Bot 设置中更换可用模型后重发。'
    : allRuntimeBoot
      ? '当前没有可用的模型：这是 DSH 运行时依赖问题（不是模型额度或网络问题），请重新安装 dsh-runtime 依赖或重启应用后重发。'
      : '当前没有可用的模型：请检查 设置 > 模型 中的额度与配置，或在 Bot 设置中更换可用模型后重发。';
  const enAction = allQuota
    ? 'No model is available right now: top up the primary or fallback provider, or switch the bot to a usable model in the bot settings, then resend.'
    : allRuntimeBoot
      ? 'No model is available right now: this is a DSH runtime dependency problem, not a model-credit or network issue — reinstall the dsh-runtime dependencies or restart the app, then resend.'
      : 'No model is available right now: check quota and configuration under Settings > Models, or switch the bot to a usable model, then resend.';
  return t(`${zhClauses.join('；')}。${zhAction}`, `${enClauses.join('; ')}. ${enAction}`);
}

/**
 * REQ-A-25: the relay answers an exhausted identity quota with HTTP 429 and
 * one of two machine codes — free_quota_exhausted (identity never had
 * purchased quota) and the new C4 quota_exhausted (purchased pool used up).
 * Returns the matched code in lowercase, or null when the text carries
 * neither. (quota_exhausted is a substring of free_quota_exhausted, so the
 * alternation order pins the more specific code first.)
 */
export function extractRelayQuotaExhaustedCode(message: unknown): string | null {
  const match = /(free_quota_exhausted|quota_exhausted)/i.exec(String(message ?? ''));
  return match ? match[1].toLowerCase() : null;
}

/** Extracts ME-authoritative relay machine error codes (normalized to lowercase). */
export function extractOfficialRelayMeErrorCode(message: unknown): 'me_daily_limit' | 'insufficient_me' | 'me_insufficient' | null {
  const match = /(me_daily_limit|insufficient_me|me_insufficient)/i.exec(String(message ?? ''));
  return match ? (match[1].toLowerCase() as 'me_daily_limit' | 'insufficient_me' | 'me_insufficient') : null;
}

/** Stable machine code stamped on the cowork stream error for a quota death. */
export const LLM_QUOTA_EXHAUSTED_ERROR_CODE = 'LLM_QUOTA_EXHAUSTED';

/**
 * Metadata for the `cowork:stream:error` payload for legacy quota deaths and
 * ME-authoritative insufficiency/daily-limit — undefined for every other failure.
 */
export function relayQuotaErrorMetadata(message: unknown): { errorCode: string } | undefined {
  const meCode = extractOfficialRelayMeErrorCode(message);
  if (meCode === 'me_daily_limit') return { errorCode: 'ME_DAILY_LIMIT' };
  if (meCode === 'insufficient_me' || meCode === 'me_insufficient') return { errorCode: 'INSUFFICIENT_ME' };
  return extractRelayQuotaExhaustedCode(message) ? { errorCode: LLM_QUOTA_EXHAUSTED_ERROR_CODE } : undefined;
}

export const RELAY_ME_ADMISSION_MISMATCH_CODE = 'ME_ADMISSION_MISMATCH';

export interface MeBalanceForQuotaNotice {
  spendableMilli?: number;
  autoDeductFromPersistent?: boolean;
  weeklyGrant?: { remainingMilli?: number };
  persistent?: { topupMilli?: number; earnedMilli?: number; bonusMilli?: number };
}

export function meBalanceSpendableMilli(balance: MeBalanceForQuotaNotice): number {
  if (typeof balance.spendableMilli === 'number' && Number.isFinite(balance.spendableMilli)) {
    return Math.max(0, balance.spendableMilli);
  }
  const grant = Math.max(0, balance.weeklyGrant?.remainingMilli ?? 0);
  if (balance.autoDeductFromPersistent === false) return grant;
  return grant
    + Math.max(0, balance.persistent?.topupMilli ?? 0)
    + Math.max(0, balance.persistent?.earnedMilli ?? 0)
    + Math.max(0, balance.persistent?.bonusMilli ?? 0);
}

/** Server mode distinguishes an actual empty ME account from a legacy relay
 * gate rejecting an identity whose signed ME balance is still spendable. */
export function buildFreeRelayQuotaNotice(
  relayQuotaCode: string | null,
  serverMode: boolean,
  t: (zh: string, en: string) => string,
  meBalance?: MeBalanceForQuotaNotice,
): string {
  const code = relayQuotaCode ?? 'free_quota_exhausted';
  const normalizedCode = code.trim().toLowerCase();
  if (normalizedCode === 'me_daily_limit') {
    return serverMode
      ? t(
        `（今日 ME 计量日限额已达上限，将于次日 00:00 自动重置。错误代码：me_daily_limit。）`,
        ` (Today's ME metering daily limit has been reached and resets automatically at 00:00. Error code: me_daily_limit.)`,
      )
      : t(
        `（今日 ME 计量日限额已达上限，将于次日 00:00 自动重置；也可以到 设置 > 模型 添加自己的模型服务商 API Key 继续对话。错误代码：me_daily_limit。）`,
        ` (Today's ME metering daily limit has been reached and resets automatically at 00:00; you can also add your own model provider API key in Settings > Models to keep chatting. Error code: me_daily_limit.)`,
      );
  }
  if (meBalance && meBalanceSpendableMilli(meBalance) > 0) {
    return t(
      `（官方模型服务的配额状态与您的 ME 余额不一致，本次请求未获受理。请稍后重试，无需重复充值。错误代码：${RELAY_ME_ADMISSION_MISMATCH_CODE}。）`,
      ` (The official model service's quota state disagrees with your ME balance, so this request was not accepted. Retry shortly; you do not need to recharge again. Error code: ${RELAY_ME_ADMISSION_MISMATCH_CODE}.)`,
    );
  }
  if (normalizedCode === 'insufficient_me' || normalizedCode === 'me_insufficient' || normalizedCode === 'quota_exhausted') {
    return serverMode
      ? t(
        `（当前可用 ME 积分不足。可在「我的」页面开通套餐或充值后继续对话。错误代码：${code}。）`,
        ` (Your currently spendable ME credits are insufficient. Subscribe or top up on the Me page to keep chatting. Error code: ${code}.)`,
      )
      : t(
        `（当前可用 ME 积分或本周套餐额度不足。可前往「我的」页面升级套餐或充值，也可以到 设置 > 模型 添加自己的模型服务商 API Key 继续对话。错误代码：${code}。）`,
        ` (Your currently spendable ME credits or weekly plan allowance are insufficient. Subscribe or top up on the Me page, or add your own model provider API key in Settings > Models to keep chatting. Error code: ${code}.)`,
      );
  }
  return serverMode
    ? t(
      `（当前可用 ME 积分不足。可在「我的」页面开通套餐或充值后继续对话。错误代码：${code}。）`,
      ` (Your currently spendable ME credits are insufficient. Subscribe or top up on the Me page to keep chatting. Error code: ${code}.)`,
    )
    : t(
      `（这不是配置错误：ID.Bots 免费体验额度已用完。请到 设置 > 模型 添加一个自己的模型服务商 API Key 即可继续对话。错误代码：${code}。）`,
      ` (This is not a configuration error: the ID.Bots starter allowance is used up. Add your own model provider API key in Settings > Models to keep chatting. Error code: ${code}.)`,
    );
}

/**
 * Upstream "credential rejected" fingerprints mirrored from provider error
 * bodies (OpenAI-compat relays, DeepSeek, aggregator gateways). ASCII upstream
 * fingerprints only — never natural-language intent. A bare `401` never
 * classifies on its own (ids and counts can carry it); it must be paired with
 * auth wording in the same line.
 */
const AUTH_ERROR_MESSAGE_FINGERPRINT = /authentication[ _-]?fails?|auth[ _-]?failure|invalid[ _-](api[ _-]?)?(key|token)|api[ _-]?key[^\n]{0,24}is[ _-]?invalid|incorrect[ _-]api[ _-]?key|missing[ _-]api[ _-]?key|\bunauthorized\b|401[^\n]{0,40}(invalid|unauthorized|auth)/i;

/** True when a DSH turn outcome failed because the upstream rejected the
 *  credential — a kernel-normalized auth code, or an upstream auth-rejection
 *  fingerprint in the raw message. The transcript error should name the exact
 *  route and the key tail actually sent: with password-masked settings inputs
 *  the operator otherwise cannot tell whether the failing key is the one they
 *  just saved (2026-10-03 Windows report: a replaced DeepSeek key appeared to
 *  keep "reverting" after relaunch). */
export function isAuthDshTurnError(outcome: { kind?: string; error?: { code?: string; message?: string } }): boolean {
  if (outcome?.kind !== 'error') return false;
  const code = String(outcome.error?.code ?? '').toUpperCase();
  if (code === 'AUTH' || code === 'AUTHENTICATION' || code === 'UNAUTHORIZED' || code === 'FORBIDDEN' || code === 'INVALID_API_KEY') return true;
  return AUTH_ERROR_MESSAGE_FINGERPRINT.test(String(outcome.error?.message ?? ''));
}

/**
 * Upstream "the requested model id does not exist on this provider" fingerprints
 * (OpenAI-compat relays and aggregator gateways: `model not found`,
 * `model does not exist`, `404 ... model`). ASCII upstream fingerprints only.
 * Like an auth rejection, a missing model id is a CONFIGURATION hard error —
 * retrying the same route can never succeed — but unlike an outage it is
 * worth degrading to the next rung (fallback brain / current default), which
 * may point at a model id that actually exists (2026-10-08 Boss ruling,
 * error-type routing corollary: config-class hard errors degrade + log).
 */
const MODEL_MISSING_ERROR_MESSAGE_FINGERPRINT = /\bmodel[ _-]?not[ _-]?found\b|model[ _-]does[ _-]?not[ _-]exist|\b404\b[^\n]{0,48}\bmodel\b/i;

/** True when a DSH turn outcome failed because the provider does not serve
 *  the requested model id — a kernel-normalized model-missing code, or an
 *  upstream model-not-found fingerprint in the raw message. */
export function isConfigModelMissingDshTurnError(outcome: { kind?: string; error?: { code?: string; message?: string } }): boolean {
  if (outcome?.kind !== 'error') return false;
  const code = String(outcome.error?.code ?? '').toUpperCase();
  if (code === 'MODEL_NOT_FOUND' || code === 'MODEL_DOES_NOT_EXIST') return true;
  return MODEL_MISSING_ERROR_MESSAGE_FINGERPRINT.test(String(outcome.error?.message ?? ''));
}

/** Runtime boot failed before the prompt was submitted. This is eligible for
 *  the fallback route, but the retry must carry the original user prompt. */
export function isRuntimeBootDshTurnError(outcome: { kind?: string; error?: { code?: string } }): boolean {
  return outcome?.kind === 'error' && outcome.error?.code === DSH_RUNTIME_BOOT_ERROR_CODE;
}

/** True when a DSH turn outcome failed in a way that retrying the SAME route
 *  cannot heal: the credential was rejected, the model id is not served, or
 *  the request itself was deterministically refused (INVALID_REQUEST — a 4xx
 *  schema/serde rejection that repeats byte-identical for the same history).
 *  Drives the per-session route circuit breaker in runDshSessionLocal;
 *  transient, quota and overflow deaths keep their own ladders. */
export function isWontHealDshTurnError(outcome: { kind?: string; error?: { code?: string; message?: string } }): boolean {
  if (outcome?.kind !== 'error') return false;
  if (isAuthDshTurnError(outcome) || isConfigModelMissingDshTurnError(outcome)) return true;
  return String(outcome.error?.code ?? '').toUpperCase() === 'INVALID_REQUEST';
}

/**
 * Upstream "request exceeds the model's context window" fingerprints mirrored
 * from provider error bodies (OpenAI-compat relays, DeepSeek, aggregator
 * gateways). ASCII upstream error fingerprints only — never natural-language
 * intent. Deliberately does NOT include the HTTP 413 "request (entity) too
 * large" family — that shape is the transport byte cap (isBodyLimitDshTurnError),
 * not a context-window problem. A bare `400 status code` with no body does NOT
 * classify on its own: too many non-overflow failures share that shape;
 * recovery for that shape is paired with the compaction-failure signal in
 * runDshSessionLocal instead.
 */
const OVERFLOW_ERROR_MESSAGE_FINGERPRINT = /maximum[ _-]context[ _-]length|context[ _-]length[ _-]?(exceed|too[ _-]long)|exceeds?[ _-]the[ _-]?(maximum[ _-]?)?(context|model)[ _-]?(length|window)|too[ _-]many[ _-](input[ _-])?tokens|prompt[ _-]is[ _-]too[ _-]long|input[ _-]?(length|tokens?)[ _-]exceed/i;

/**
 * Upstream "request body exceeds the transport byte limit" fingerprints —
 * the HTTP 413 family (nginx "413 Request Entity Too Large", express
 * "request entity too large", the metaid-free relay's
 * `413: request_too_large: ...` detail). ASCII transport fingerprints only.
 * The `\b413\b` guard cannot match inside longer numbers (`4413`, `41312`).
 */
const BODY_LIMIT_ERROR_MESSAGE_FINGERPRINT = /\b413\b|request[ _-](entity[ _-])?too[ _-]large/i;

/** True when a DSH turn outcome failed because the request BODY exceeded the
 *  relay/transport byte cap (HTTP 413 family) — NOT because the conversation
 *  crossed the model's context window (2026-10-04 metaid-free incident: the
 *  relay's body cap answered `413: request_too_large` for long sessions and
 *  for the compaction request alike, and the old classifier mistook it for
 *  overflow, switching sessions onto the paid fallback brain while the real
 *  fix was a client-side contextWindow misconfiguration). A 413 at realistic
 *  context sizes is a history-management anomaly (the serialized history
 *  should be a few hundred KB against a 2MB cap), so callers must surface it
 *  as its own error and must NOT spend the fallback model's quota on it. */
export function isBodyLimitDshTurnError(outcome: { kind?: string; error?: { code?: string; message?: string } }): boolean {
  if (outcome?.kind !== 'error') return false;
  const code = String(outcome.error?.code ?? '').toUpperCase();
  if (code === 'REQUEST_TOO_LARGE' || code === 'PAYLOAD_TOO_LARGE') return true;
  return BODY_LIMIT_ERROR_MESSAGE_FINGERPRINT.test(String(outcome.error?.message ?? ''));
}

/** 0.2.2 kernel code for a model switch that was aborted because compacting
 *  the history with the PREVIOUS model failed before the smaller-window target
 *  could serve. The kernel preserves the previous route; the session is
 *  healthy on it — the operator just picked a target that cannot hold the
 *  history yet. */
export const MODEL_SWITCH_COMPACTION_FAILED_ERROR_CODE = 'MODEL_SWITCH_COMPACTION_FAILED';

/** True when a DSH turn outcome failed because a mid-session model switch was
 *  aborted by pre-switch compaction (0.2.2 kernel `agent/request` model-switch
 *  pricing). Decisively NOT an overflow of the serving route: the old model is
 *  preserved and works, so the fallback-brain ladder must not engage (the
 *  message embeds the compaction cause, whose text can carry overflow
 *  fingerprints — the code check must win). The fix is operator-side: pick a
 *  larger-window target or compact first. */
export function isModelSwitchCompactionFailedDshTurnError(outcome: { kind?: string; error?: { code?: string; message?: string } }): boolean {
  if (outcome?.kind !== 'error') return false;
  return String(outcome.error?.code ?? '').toUpperCase() === MODEL_SWITCH_COMPACTION_FAILED_ERROR_CODE;
}

/** Native tools the auto reviewer judges before execution: the mutating
 * members of the runtime policy gate's set (read/read_image stay
 * observation-only and are never reviewed). */
export const AUTO_REVIEW_TOOL_NAMES: ReadonlySet<string> = new Set(['bash', 'write', 'edit', 'delete']);

/** True when a passing policy check should be LLM-reviewed instead of
 * blind-allowed (0.2.2 headless auto review). Only UNATTENDED sessions review:
 * `autoApprove` (A2A, orchestrator/worker, scheduled tasks — nobody answers
 * dialogs, so the session's own model is the only reviewer available).
 * `bypassPermissions` stays a true bypass (the operator explicitly chose zero
 * checks), attended modes keep their guard behavior, and per-tool
 * `autoApproveTools` stays an owner's explicit no-check choice for that tool.
 * The runtime's policy gate runs the session's own model as the reviewer and
 * a denial is final. */
export function shouldAutoReviewDshToolCall(input: {
  toolName: string;
  autoApprove?: boolean | null;
  permissionMode?: string | null;
}): boolean {
  if (!AUTO_REVIEW_TOOL_NAMES.has(String(input.toolName ?? '').toLowerCase())) return false;
  return input.autoApprove === true;
}

/** True when a DSH turn outcome failed because the request exceeded the
 *  model's context window — a kernel-normalized overflow code, or an upstream
 *  overflow fingerprint in the raw message. Retrying on the same route cannot
 *  succeed (history cannot shrink mid-request), but the bot's fallback brain
 *  may resolve to a route with a larger context window, and the terminal
 *  transcript error should tell the operator the session needs compaction or
 *  a fresh session rather than a blind resend. */
export function isOverflowDshTurnError(
  outcome: { kind?: string; error?: { code?: string; message?: string } },
  context: { compactionFailedThisTurn?: boolean } = {},
): boolean {
  if (outcome?.kind !== 'error') return false;
  const code = String(outcome.error?.code ?? '').toUpperCase();
  // A failed model switch (0.2.2 pre-switch compaction) is decisive
  // NON-overflow of the serving route — the previous model is preserved and
  // healthy, and the kernel message embeds the compaction cause whose text
  // can carry overflow fingerprints. Must be checked before the code/finger
  // print families so a switch failure never routes the session onto the
  // fallback brain (the operator picked the target model deliberately).
  if (code === MODEL_SWITCH_COMPACTION_FAILED_ERROR_CODE) return false;
  // CONTEXT_WINDOW_EXCEEDED is the code this incident actually shipped with
  // (2026-09-28 cowork.log: opencode zen deepseek-flash returned
  // `{ message: '400 status code (no body)', code: 'CONTEXT_WINDOW_EXCEEDED' }`
  // three times on the wedged session).
  if (code === 'CONTEXT_LENGTH' || code === 'CONTEXT_OVERFLOW' || code === 'CONTEXT_WINDOW_EXCEEDED') return true;
  // The 413 body-limit family is decisive NON-overflow: it fires on request
  // byte size before the model ever counts tokens, and it must never route a
  // session onto the fallback brain (see isBodyLimitDshTurnError).
  if (isBodyLimitDshTurnError(outcome)) return false;
  if (OVERFLOW_ERROR_MESSAGE_FINGERPRINT.test(String(outcome.error?.message ?? ''))) return true;
  // Bare `400 status code (no body)` never classifies on the message alone —
  // but when the SAME turn also logged a failed auto-compaction (the
  // 2026-09-28 compaction-deadlock incident: history over the context window
  // killed both the compaction request and the turn with identical bodyless
  // 400s), the pairing is decisive evidence of overflow.
  if (context.compactionFailedThisTurn === true && /^\s*400[^\n]*no body/i.test(String(outcome.error?.message ?? ''))) return true;
  return false;
}

const NON_ANSWER_PLACEHOLDERS = new Set<string>([
  DEEPSEEK_RESPONSES_REASONING_PLACEHOLDER,
]);

/** True when a candidate assistant reply is empty or a known non-answer placeholder. */
export function isNonAnswerAssistantReply(text: string): boolean {
  const trimmed = String(text ?? '').trim();
  return trimmed.length === 0 || NON_ANSWER_PLACEHOLDERS.has(trimmed);
}

/**
 * True when an SDK `result` event (already known to be a success — callers
 * gate on `subtype === 'success'`) carries no usable final reply text.
 *
 * `payload.result` is the SDK's authoritative final-answer string for the
 * turn. When it is missing/empty/whitespace, the terminal assistant message
 * had no text — the DeepSeek thinking-placeholder truncation signature (the
 * model emitted only `[reasoning unavailable]` reasoning, then `end_turn`).
 * Intermediate progress notes do NOT count: they precede further tool work,
 * and the SDK still populates `result` with the real final answer when one
 * exists. Used by the empty-terminal-turn guard in CoworkRunner so such turns
 * are not falsely reported as `completed`.
 */
export function isEmptyTerminalSdkResult(payload: unknown): boolean {
  if (!payload || typeof payload !== 'object') return true;
  const result = (payload as Record<string, unknown>).result;
  return !(typeof result === 'string' && result.trim().length > 0);
}

/**
 * Upstream "unknown variant `tool_removal`" 422 deserialization fingerprint,
 * mirrored from the field-observed error body third-party Anthropic-format
 * gateways return when their Messages content enum implements `tool_addition`
 * but not `tool_removal`: `Failed to deserialize the JSON body into a target
 * type: messages[72].content: unknown variant `tool_removal`, expected one of
 * text, image, document, thinking, ..., tool_addition`. Tool-registry
 * developer events are durable session history, so ONE rejection wedges the
 * conversation permanently — every retry replays the same block (2026-10-08
 * macOS and 2026-10-14 Windows field incidents; 2026-10-18 session 3144cb1a
 * logged 44 alternating auth-failed/tool_removal pairs that all read
 * "transient network failure"). The kernel-normalized code varies across
 * gateways (SERVER, INVALID_REQUEST, PI_AI_ERROR), so — like the Zhipu
 * gateway fingerprint above — the match is message-anchored, with the
 * deserialize envelope (`messages[N].content`) as the shape guard.
 * Deliberately scoped to `tool_removal`: the image/document family stays with
 * the host-side multimodal classifier (isUnsupportedMultimodalContentError in
 * CoworkRunner), and a gateway that rejects `tool_addition` is a different
 * defect with different remediation.
 */
const TOOL_REMOVAL_DESERIALIZATION_MESSAGE_FINGERPRINT = /unknown variant [`'"]?tool_removal[`'"]?/i;

/** True when a DSH turn outcome failed because the upstream gateway cannot
 *  deserialize this session's stored tool-registry change history (the
 *  `tool_removal` wedge). Retrying the same request shape can never succeed —
 *  the wedge is deterministic per stored history — so callers must settle it
 *  terminally instead of feeding the auto-resume ladders, or re-send once in
 *  the compatible no-tool-change request shape (see
 *  TOOL_REMOVAL_WEDGE_RESUME_PROMPT). */
export function isToolRemovalDeserializationWedgeError(outcome: { kind?: string; error?: { code?: string; message?: string } }): boolean {
  if (outcome?.kind !== 'error') return false;
  const message = String(outcome.error?.message ?? '');
  if (!message) return false;
  const normalized = message.toLowerCase();
  if (!normalized.includes('unknown variant')) return false;
  if (!normalized.includes('messages[') || !normalized.includes('.content')) return false;
  return TOOL_REMOVAL_DESERIALIZATION_MESSAGE_FINGERPRINT.test(message);
}

/**
 * Cue fed back to the model when a wedge-degraded turn is re-sent once in the
 * universally-compatible request shape (developer tool-change messages
 * stripped from requests, full tool declarations per request — the `-gw`
 * route-key shape; see dshPiAiRouteKey in claudeSettings.ts). Naming the real
 * cause matters, per the CONFIG_HARD_FALLBACK_RESUME_PROMPT precedent: the
 * generic transient-resume cue tells the model a network blip happened, which
 * invites "wait and retry" behavior that can never succeed on a session whose
 * stored history wedges every identical replay.
 */
export const TOOL_REMOVAL_WEDGE_RESUME_PROMPT =
  'The previous turn failed because the model gateway rejected this session\'s stored history: it cannot deserialize a tool-registry change (`tool_removal`) content block replayed from the conversation. This turn continues with a compatible request shape that omits those blocks, with the full preserved history. Continue the task from where you left off.';
