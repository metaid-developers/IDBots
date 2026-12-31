/**
 * marketTriggerCardSyntax — DOM-free parser, validator, and fence formatter for
 * MVC Orderbook V3 price alerts and single-shot conditional order cards:
 *   1. `market-trigger-card`   — Single trigger creation / status / execution card
 *   2. `market-triggers-card`  — List of active & recent price monitors / conditional orders
 */

export const MARKET_TRIGGER_CARD_FENCE_TAG = 'market-trigger-card';
export const MARKET_TRIGGERS_CARD_FENCE_TAG = 'market-triggers-card';

const SINGLE_TAGS = new Set([MARKET_TRIGGER_CARD_FENCE_TAG, 'markettriggercard']);
const LIST_TAGS = new Set([MARKET_TRIGGERS_CARD_FENCE_TAG, 'markettriggerscard']);

export type MarketTriggerCardMode = 'alert' | 'orderbook_take' | 'orderbook_place';
export type MarketTriggerCardMetric = 'last' | 'best_bid' | 'best_ask';
export type MarketTriggerCardDirection = 'lte' | 'gte';
export type MarketTriggerCardStatus =
  | 'active'
  | 'paused'
  | 'triggered'
  | 'executed'
  | 'failed'
  | 'expired'
  | 'cancelled';

export interface MarketTriggerView {
  id: string;
  metabotId: number;
  pairKey: string;
  pairLabel: string;
  baseSymbol: string;
  quoteSymbol: string;
  mode: MarketTriggerCardMode;
  side?: 'buy' | 'sell';
  metric: MarketTriggerCardMetric;
  direction: MarketTriggerCardDirection;
  targetPrice: string;
  amount?: string;
  limitPrice?: string;
  maxSlippageBps?: number;
  status: MarketTriggerCardStatus;
  expiresAt: number;
  createdAt: number;
  updatedAt: number;
  triggeredAt?: number;
  lastObservedPrice?: string;
  resultTxids?: string[];
  errorMessage?: string;
  note?: string;
}

export interface MarketTriggerCardData {
  trigger: MarketTriggerView;
}

export interface MarketTriggersCardData {
  metabotId?: number;
  triggers: MarketTriggerView[];
  activeCount: number;
  totalCount: number;
}

function cleanStr(val: unknown, maxLen = 200): string {
  if (typeof val !== 'string') return '';
  return val.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, maxLen);
}

function cleanNum(val: unknown, fallback = 0): number {
  const n = typeof val === 'number' ? val : Number(val);
  return Number.isFinite(n) ? n : fallback;
}

function parseStatus(val: unknown): MarketTriggerCardStatus {
  const s = String(val ?? '').trim().toLowerCase();
  if (
    s === 'active'
    || s === 'paused'
    || s === 'triggered'
    || s === 'executed'
    || s === 'failed'
    || s === 'expired'
    || s === 'cancelled'
  ) {
    return s;
  }
  return 'active';
}

function parseTriggerView(raw: unknown): MarketTriggerView | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const id = cleanStr(r.id, 80);
  const pairKey = cleanStr(r.pairKey, 200);
  const pairLabel = cleanStr(r.pairLabel, 48);
  const targetPrice = cleanStr(r.targetPrice, 48);
  if (!id || !pairKey || !pairLabel || !targetPrice) return null;

  const modeRaw = cleanStr(r.mode, 32);
  const mode: MarketTriggerCardMode =
    modeRaw === 'orderbook_take' || modeRaw === 'orderbook_place' ? modeRaw : 'alert';
  const metricRaw = cleanStr(r.metric, 24);
  const metric: MarketTriggerCardMetric =
    metricRaw === 'best_bid' || metricRaw === 'best_ask' ? metricRaw : 'last';
  const direction: MarketTriggerCardDirection = r.direction === 'gte' ? 'gte' : 'lte';
  const side = r.side === 'buy' || r.side === 'sell' ? r.side : undefined;
  const resultTxids = Array.isArray(r.resultTxids)
    ? r.resultTxids.map((x) => cleanStr(x, 80)).filter(Boolean)
    : undefined;

  return {
    id,
    metabotId: Math.max(0, Math.floor(cleanNum(r.metabotId, 0))),
    pairKey,
    pairLabel,
    baseSymbol: cleanStr(r.baseSymbol, 24) || pairLabel.split('/')[0] || 'BASE',
    quoteSymbol: cleanStr(r.quoteSymbol, 24) || pairLabel.split('/')[1] || 'SPACE',
    mode,
    ...(side ? { side } : {}),
    metric,
    direction,
    targetPrice,
    ...(cleanStr(r.amount, 48) ? { amount: cleanStr(r.amount, 48) } : {}),
    ...(cleanStr(r.limitPrice, 48) ? { limitPrice: cleanStr(r.limitPrice, 48) } : {}),
    ...(typeof r.maxSlippageBps === 'number' && Number.isFinite(r.maxSlippageBps)
      ? { maxSlippageBps: Math.max(0, Math.floor(r.maxSlippageBps)) }
      : {}),
    status: parseStatus(r.status),
    expiresAt: Math.max(0, Math.floor(cleanNum(r.expiresAt, 0))),
    createdAt: Math.max(0, Math.floor(cleanNum(r.createdAt, 0))),
    updatedAt: Math.max(0, Math.floor(cleanNum(r.updatedAt, 0))),
    ...(typeof r.triggeredAt === 'number' && Number.isFinite(r.triggeredAt) && r.triggeredAt > 0
      ? { triggeredAt: Math.floor(r.triggeredAt) }
      : {}),
    ...(cleanStr(r.lastObservedPrice, 48) ? { lastObservedPrice: cleanStr(r.lastObservedPrice, 48) } : {}),
    ...(resultTxids && resultTxids.length > 0 ? { resultTxids } : {}),
    ...(cleanStr(r.errorMessage, 280) ? { errorMessage: cleanStr(r.errorMessage, 280) } : {}),
    ...(cleanStr(r.note, 280) ? { note: cleanStr(r.note, 280) } : {}),
  };
}

export function isMarketTriggerCardFenceLanguage(lang: string | undefined | null): boolean {
  return SINGLE_TAGS.has(String(lang ?? '').trim().toLowerCase());
}

export function isMarketTriggersCardFenceLanguage(lang: string | undefined | null): boolean {
  return LIST_TAGS.has(String(lang ?? '').trim().toLowerCase());
}

export function isAnyMarketTriggerFenceLanguage(lang: string | undefined | null): boolean {
  return isMarketTriggerCardFenceLanguage(lang) || isMarketTriggersCardFenceLanguage(lang);
}

export function parseMarketTriggerCardFence(rawBody: string): MarketTriggerCardData | null {
  try {
    const parsed = JSON.parse(rawBody) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const candidate = parsed.trigger && typeof parsed.trigger === 'object' ? parsed.trigger : parsed;
    const trigger = parseTriggerView(candidate);
    return trigger ? { trigger } : null;
  } catch {
    return null;
  }
}

export function parseMarketTriggersCardFence(rawBody: string): MarketTriggersCardData | null {
  try {
    const parsed = JSON.parse(rawBody) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    if (!Array.isArray(parsed.triggers)) return null;
    const triggers = parsed.triggers
      .map((item) => parseTriggerView(item))
      .filter((item): item is MarketTriggerView => Boolean(item));
    const activeCount = typeof parsed.activeCount === 'number' && Number.isFinite(parsed.activeCount)
      ? Math.max(0, Math.floor(parsed.activeCount))
      : triggers.filter((t) => t.status === 'active').length;
    return {
      ...(typeof parsed.metabotId === 'number' && Number.isInteger(parsed.metabotId) && parsed.metabotId > 0
        ? { metabotId: parsed.metabotId }
        : {}),
      triggers,
      activeCount,
      totalCount: Math.max(triggers.length, Math.floor(cleanNum(parsed.totalCount, triggers.length))),
    };
  } catch {
    return null;
  }
}

export function formatMarketTriggerCardFence(data: MarketTriggerCardData): string {
  return `\`\`\`${MARKET_TRIGGER_CARD_FENCE_TAG}\n${JSON.stringify(data, null, 2)}\n\`\`\``;
}

export function formatMarketTriggersCardFence(data: MarketTriggersCardData): string {
  return `\`\`\`${MARKET_TRIGGERS_CARD_FENCE_TAG}\n${JSON.stringify(data, null, 2)}\n\`\`\``;
}
