/**
 * Owner-facing copy for a failed cowork turn. Pure module — the renderer will
 * import it later, so no node/electron imports are allowed here.
 *
 * `describeStudioTurnError` maps a raw runtime error string to a short reason
 * plus a recovery hint, first matching rule wins. Everything returned is
 * already localized; callers only join reason + hint.
 */
export type StudioTurnErrorCopy = {
  reason: string;
  hint: string;
};

type StudioTurnErrorRule = {
  pattern: RegExp;
  zh: StudioTurnErrorCopy;
  en: StudioTurnErrorCopy;
};

const RULES: StudioTurnErrorRule[] = [
  {
    pattern: /me_daily_limit/i,
    zh: { reason: '今日 ME 计量日限额已达上限', hint: '将在次日 00:00 重置，也可换个模型；说「继续」我就接着做。' },
    en: { reason: "Today's ME metering daily limit is reached", hint: 'It resets at 00:00, or switch models; say “continue” and I\'ll pick it up.' },
  },
  {
    pattern: /insufficient_me|me_insufficient|ME_ADMISSION_MISMATCH/i,
    zh: { reason: '当前可用 ME 积分不足', hint: '充值、升级套餐或换个模型后，说「继续」我就接着做。' },
    en: { reason: 'Available ME credits are insufficient', hint: 'Top up, upgrade, or switch models, then say “continue”.' },
  },
  {
    pattern: /free_quota_exhausted/i,
    zh: { reason: '模型的免费额度用完了', hint: '换个模型或晚点再试；说「继续」我就接着做。' },
    en: { reason: "The model's free quota is used up", hint: 'Switch models or try later; say “continue” and I\'ll pick it up.' },
  },
  {
    pattern: /quota_exhausted|quota|insufficient[_ ]?(balance|quota|credits?|funds)|余额|402/i,
    zh: { reason: '模型额度或余额不足', hint: '充值、换个模型或晚点再试；说「继续」我就接着做。' },
    en: { reason: 'Model quota or balance is used up', hint: 'Top up, switch models, or try later; say “continue” and I\'ll pick it up.' },
  },
  {
    pattern: /429|rate.?limit|too many requests/i,
    zh: { reason: '模型服务太忙，被限流了', hint: '稍等一会儿再说「继续」。' },
    en: { reason: 'The model service is busy and rate-limited', hint: 'Wait a moment, then say “continue”.' },
  },
  {
    pattern: /Cannot switch to .*: context compaction failed/i,
    zh: { reason: '切换的新模型上下文窗口暂时装不下当前长历史', hint: '可换回原模型或上下文更大的模型，直接说「继续」即可接着做。' },
    en: { reason: 'Switching models hit a context compaction failed limit for this long conversation', hint: 'Switch back or choose a larger-window model, then say “continue” and I\'ll pick it up.' },
  },
  {
    pattern: /compaction|context window|context length|maximum context|too long/i,
    zh: { reason: '对话太长，整理上下文时出了问题', hint: '可以新开一个对话，或说「继续」让我再试一次。' },
    en: { reason: 'The conversation grew too long and context compaction failed', hint: 'Start a new conversation, or say “continue” and I\'ll try again.' },
  },
  {
    // Gateway request-read timeout (HTTP 408, no body): matches the raw SDK
    // template in the settled detail and the runner's localized notice alike.
    // A plain "say continue" cue is wrong here — it replays the same request.
    pattern: /\b408 status code\b|gateway request-read timeout|网关读取请求超时/i,
    zh: { reason: '模型网关没能及时收到这一轮的请求', hint: '多为网络上传慢或本次请求过大。检查网络或代理后重试，或新开一个对话。' },
    en: { reason: "The model gateway timed out waiting for this turn's request", hint: 'Usually a slow upload or an oversized request. Check your network or proxy and retry, or start a new conversation.' },
  },
  {
    // Runner's no-alternative copy for a transport-class death after the
    // resume budget (localized, so the English-keyword network rule below
    // never saw it and these fell through to the generic fallback).
    pattern: /transport-class failure|暂时不可达/i,
    zh: { reason: '网络或模型服务暂时连不上', hint: '恢复后说「继续」我就接着做。' },
    en: { reason: 'The network or model service is temporarily unreachable', hint: 'Once it recovers, say “continue” and I\'ll pick it up.' },
  },
  {
    pattern: /timed? ?out|ETIMEDOUT|ECONNRESET|ECONNREFUSED|network|fetch failed|socket/i,
    zh: { reason: '网络连接断了', hint: '说「继续」我就接着做。' },
    en: { reason: 'The network connection dropped', hint: 'Say “continue” and I\'ll pick it up.' },
  },
  {
    pattern: /\b401\b|\b403\b|unauthori[sz]ed|invalid api key|authentication/i,
    zh: { reason: '模型服务的登录凭证失效了', hint: '请到设置里检查模型配置。' },
    en: { reason: 'The model service credentials expired', hint: 'Check the model configuration in Settings.' },
  },
];

const FALLBACK: Record<'zh' | 'en', StudioTurnErrorCopy> = {
  zh: { reason: '运行时出了点问题', hint: '说「继续」我就接着做。' },
  en: { reason: 'Something went wrong at runtime', hint: 'Say “continue” and I\'ll pick it up.' },
};

export function describeStudioTurnError(error: string, language: 'zh' | 'en'): StudioTurnErrorCopy {
  const value = typeof error === 'string' ? error : '';
  for (const rule of RULES) {
    if (rule.pattern.test(value)) return rule[language];
  }
  return FALLBACK[language];
}
