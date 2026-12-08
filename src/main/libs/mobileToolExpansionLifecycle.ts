/**
 * Mobile expansion lifecycle: intent/tool activity keeps a domain mounted for
 * the current owner turn plus the next five owner turns; six fully idle owner
 * turns retire it. In-memory only — mobile expansion state is a latency/cache
 * concern, not durable user configuration.
 */

import {
  getToolCapabilitySpec,
  MOBILE_TOOL_EXPANSIONS,
  type MobileToolExpansion,
} from './toolCapabilityRegistry';

export const MOBILE_TOOL_EXPANSION_ACTIVE_TURNS = 6;

export interface MobileToolExpansionActivityState {
  ownerTurn: number;
  lastActiveTurn: Partial<Record<MobileToolExpansion, number>>;
}

function normalizeExpansionList(expansions: readonly MobileToolExpansion[] | null | undefined): MobileToolExpansion[] {
  const allowed = new Set<MobileToolExpansion>(MOBILE_TOOL_EXPANSIONS);
  return MOBILE_TOOL_EXPANSIONS.filter((expansion) => allowed.has(expansion) && (expansions ?? []).includes(expansion));
}

export function advanceMobileToolExpansionActivity(
  previous: MobileToolExpansionActivityState | null | undefined,
  intentExpansions: readonly MobileToolExpansion[] | null | undefined,
): MobileToolExpansionActivityState {
  const ownerTurn = (previous?.ownerTurn ?? 0) + 1;
  const lastActiveTurn = { ...(previous?.lastActiveTurn ?? {}) };
  for (const expansion of normalizeExpansionList(intentExpansions)) {
    lastActiveTurn[expansion] = ownerTurn;
  }
  return { ownerTurn, lastActiveTurn };
}

export function resolveActiveMobileToolExpansions(
  state: MobileToolExpansionActivityState | null | undefined,
): MobileToolExpansion[] {
  if (!state) return [];
  return MOBILE_TOOL_EXPANSIONS.filter((expansion) => {
    const last = state.lastActiveTurn[expansion];
    return typeof last === 'number' && state.ownerTurn - last < MOBILE_TOOL_EXPANSION_ACTIVE_TURNS;
  });
}

export function refreshMobileToolExpansionActivityForTool(
  state: MobileToolExpansionActivityState | null | undefined,
  toolName: string,
): MobileToolExpansionActivityState | null {
  const expansion = getToolCapabilitySpec(toolName)?.expansion;
  if (!expansion || !state) return state ?? null;
  return {
    ownerTurn: state.ownerTurn,
    lastActiveTurn: {
      ...state.lastActiveTurn,
      [expansion]: state.ownerTurn,
    },
  };
}
