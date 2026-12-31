/**
 * Host agent tools for MVC Orderbook V3 price alerts and single-shot
 * conditional auto-execution triggers (`market_trigger_create`,
 * `market_trigger_list`, `market_trigger_cancel`).
 */

import { z } from 'zod';
import {
  formatMarketTriggerCardFence,
  formatMarketTriggersCardFence,
  type MarketTriggerView,
} from '../../renderer/components/chat/marketTriggerCardSyntax';
import type { CreateMarketTriggerInput } from '../services/marketTriggerService';
import type { MarketTriggerStatus } from '../services/marketTriggerStore';

type SdkToolFactory = (
  name: string,
  description: string,
  schema: Record<string, unknown>,
  handler: (args: any) => Promise<unknown>,
) => unknown;

export interface MarketTriggerToolsControl {
  createTrigger(input: CreateMarketTriggerInput): Promise<MarketTriggerView>;
  listTriggers(metabotId: number, options?: { status?: MarketTriggerStatus | 'all'; limit?: number }): MarketTriggerView[];
  cancelTrigger(id: string): { ok: boolean; trigger?: MarketTriggerView; error?: string };
}

function textResult(text: string, isError = false) {
  return { content: [{ type: 'text' as const, text }], ...(isError ? { isError: true } : {}) };
}

function cardResult(text: string, fence: string, isError = false) {
  return {
    content: [
      { type: 'text' as const, text },
      { type: 'text' as const, text: fence },
    ],
    ...(isError ? { isError: true } : {}),
  };
}

export function buildMarketTriggerAgentTools(deps: {
  tool: SdkToolFactory;
  control: MarketTriggerToolsControl;
  sessionId: string;
  resolveMetabotId: (sessionId: string) => number | undefined;
}): unknown[] {
  const { tool, control, sessionId, resolveMetabotId } = deps;

  return [
    tool(
      'market_trigger_create',
      'Create an MVC Orderbook V3 price alert or single-shot conditional order (auto market take or auto limit place when price hits target). Price alerts (`mode: "alert"`) notify the owner with no funds locked. Conditional executions (`mode: "orderbook_take"` or `"orderbook_place"`) prompt the owner for a bounded persistent signing mandate (<= 24h TTL, one-shot execution) before arming. Emits a ```market-trigger-card block — preserve it verbatim in your reply.',
      {
        pair: z.string().min(1).describe('Trading pair (e.g. "SPACE/mBTC", "METAID/mBTC", "MC/SPACE").'),
        mode: z.enum(['alert', 'orderbook_take', 'orderbook_place']).describe('"alert" for price notification only; "orderbook_take" for auto market buy/sell sweep; "orderbook_place" for auto limit order placement.'),
        direction: z.enum(['lte', 'gte']).describe('"lte" triggers when observed price <= target_price (buy dip / stop loss); "gte" triggers when observed price >= target_price (take profit / breakout).'),
        target_price: z.union([z.string(), z.number()]).describe('Trigger threshold price in Quote per 1 Base (human units, e.g. "0.00000038").'),
        metric: z.enum(['last', 'best_bid', 'best_ask']).optional().describe('Price feed to watch: "last" (default), "best_bid", or "best_ask".'),
        side: z.enum(['buy', 'sell']).optional().describe('Required for orderbook_take / orderbook_place: "buy" or "sell".'),
        amount: z.union([z.string(), z.number()]).optional().describe('Required for orderbook_take / orderbook_place: base token quantity in human units.'),
        limit_price: z.union([z.string(), z.number()]).optional().describe('Optional execution limit price (max buy / min sell for orderbook_take, or resting limit price for orderbook_place).'),
        max_slippage_bps: z.number().int().min(50).max(1000).optional().describe('Max slippage tolerance in basis points when no explicit limit_price is set (default 300 = 3%).'),
        ttl_hours: z.number().int().min(1).max(168).optional().describe('Trigger expiry in hours (conditional orders capped at 24h; alerts up to 168h).'),
        note: z.string().max(240).optional().describe('Optional short user note or memo.'),
      },
      async (args) => {
        const metabotId = resolveMetabotId(sessionId);
        if (metabotId == null) {
          return textResult('No active MetaBot wallet is bound to this session.', true);
        }
        try {
          const trigger = await control.createTrigger({
            metabotId,
            sessionId,
            pair: String(args.pair),
            mode: args.mode,
            side: args.side,
            metric: args.metric ?? 'last',
            direction: args.direction,
            targetPrice: args.target_price,
            amount: args.amount,
            limitPrice: args.limit_price,
            maxSlippageBps: args.max_slippage_bps,
            ttlHours: args.ttl_hours,
            note: args.note,
          });
          const op = trigger.direction === 'lte' ? '≤' : '≥';
          const actionSummary = trigger.mode === 'alert'
            ? 'Price Alert'
            : `${trigger.mode === 'orderbook_take' ? 'Auto Market' : 'Auto Limit'} ${trigger.side?.toUpperCase()} ${trigger.amount} ${trigger.baseSymbol}`;
          const text = [
            `Armed trigger ${trigger.id} on ${trigger.pairLabel}: when ${trigger.metric} ${op} ${trigger.targetPrice} ${trigger.quoteSymbol} → ${actionSummary} (expires ${new Date(trigger.expiresAt).toISOString()}).`,
            'Include the ```market-trigger-card block verbatim in your reply.',
          ].join('\n');
          return cardResult(text, formatMarketTriggerCardFence({ trigger }));
        } catch (err) {
          return textResult(`market_trigger_create failed: ${err instanceof Error ? err.message : String(err)}`, true);
        }
      },
    ),

    tool(
      'market_trigger_list',
      'List all active and recent MVC Orderbook V3 price alerts and conditional orders for the active MetaBot wallet. Emits a ```market-triggers-card block — preserve it verbatim in your reply.',
      {
        status: z.enum(['active', 'paused', 'executed', 'failed', 'expired', 'cancelled', 'all']).optional().describe('Optional status filter (default "all").'),
        limit: z.number().int().min(1).max(50).optional().describe('Max triggers to return (default 20).'),
      },
      async (args) => {
        const metabotId = resolveMetabotId(sessionId);
        if (metabotId == null) {
          return textResult('No active MetaBot wallet is bound to this session.', true);
        }
        try {
          const triggers = control.listTriggers(metabotId, {
            status: args.status ?? 'all',
            limit: args.limit ?? 20,
          });
          const activeCount = triggers.filter((t) => t.status === 'active').length;
          const lines = [
            `MVC Orderbook price triggers (${activeCount} active / ${triggers.length} total):`,
            ...triggers.slice(0, 10).map(
              (t) =>
                `- [${t.status.toUpperCase()}] ${t.id} · ${t.pairLabel} (${t.metric} ${t.direction === 'lte' ? '≤' : '≥'} ${t.targetPrice} ${t.quoteSymbol}) → ${t.mode}${t.side ? ` ${t.side} ${t.amount} ${t.baseSymbol}` : ''}`,
            ),
            'Include the ```market-triggers-card block verbatim in your reply.',
          ];
          return cardResult(
            lines.join('\n'),
            formatMarketTriggersCardFence({
              metabotId,
              triggers,
              activeCount,
              totalCount: triggers.length,
            }),
          );
        } catch (err) {
          return textResult(`market_trigger_list failed: ${err instanceof Error ? err.message : String(err)}`, true);
        }
      },
    ),

    tool(
      'market_trigger_cancel',
      'Cancel an active or paused MVC Orderbook V3 price alert or conditional order by trigger ID and immediately revoke any attached execution mandate. Emits an updated ```market-trigger-card block.',
      {
        trigger_id: z.string().min(1).describe('Trigger ID (e.g. "trg_...") from market_trigger_list.'),
      },
      async (args) => {
        try {
          const res = control.cancelTrigger(String(args.trigger_id).trim());
          if (!res.ok) {
            return textResult(res.error || `Failed to cancel trigger ${args.trigger_id}.`, true);
          }
          if (!res.trigger) {
            return textResult(`Cancelled trigger ${args.trigger_id}.`);
          }
          const text = [
            `Cancelled trigger ${res.trigger.id} on ${res.trigger.pairLabel}. Any attached execution mandate has been revoked.`,
            'Include the ```market-trigger-card block verbatim in your reply.',
          ].join('\n');
          return cardResult(text, formatMarketTriggerCardFence({ trigger: res.trigger }));
        } catch (err) {
          return textResult(`market_trigger_cancel failed: ${err instanceof Error ? err.message : String(err)}`, true);
        }
      },
    ),
  ];
}
