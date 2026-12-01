import type { GetMeResult, NodeSummary } from './loginApi';
import { sanitizeMobileReturnPath } from '../app/notifications/notificationRoutes';

export type SessionRecoveryAction = 'open-app' | 'preparing' | 'login' | 'retry';

export type DetailedSessionRecoveryResult =
  | { action: 'open-app'; targetUrl: string; nodeId: string | null; me: GetMeResult }
  | { action: 'preparing'; me: GetMeResult }
  | { action: 'node-picker'; me: GetMeResult }
  | { action: 'login' }
  | { action: 'retry' };

export const LAST_SELECTED_NODE_STORAGE_KEY = 'idbots.mobile.lastNodeId.v1';

export function readLastSelectedNodeId(storage?: Storage | null): string | null {
  try {
    const target = storage !== undefined ? storage : (typeof window !== 'undefined' ? window.localStorage : null);
    const raw = target?.getItem(LAST_SELECTED_NODE_STORAGE_KEY)?.trim() ?? '';
    return raw.length > 0 ? raw : null;
  } catch {
    return null;
  }
}

export function writeLastSelectedNodeId(nodeId: string | null, storage?: Storage | null): void {
  try {
    const target = storage !== undefined ? storage : (typeof window !== 'undefined' ? window.localStorage : null);
    if (!target) return;
    if (nodeId && nodeId.trim()) {
      target.setItem(LAST_SELECTED_NODE_STORAGE_KEY, nodeId.trim());
    } else {
      target.removeItem(LAST_SELECTED_NODE_STORAGE_KEY);
    }
  } catch {
    // Ignore storage unavailability (private browsing / SSR).
  }
}

/**
 * Builds the `/app/` navigation target while preserving a sanitized return path
 * and optionally pinning `?node=<nodeId>` for multi-node or Desktop sessions.
 */
export function buildNodeAppUrl(nodeId: string | null, returnTo?: string | null): string {
  const safePath = sanitizeMobileReturnPath(returnTo);
  if (!nodeId) return safePath;
  try {
    const url = new URL(safePath, 'https://idbots.local');
    url.searchParams.set('node', nodeId);
    return `${url.pathname}${url.search}${url.hash}`;
  } catch {
    const sep = safePath.includes('?') ? '&' : '?';
    return `${safePath}${sep}node=${encodeURIComponent(nodeId)}`;
  }
}

function getNodesFromMe(me: GetMeResult): NodeSummary[] {
  if (Array.isArray(me.nodes)) {
    return me.nodes;
  }
  return [];
}

/**
 * Resolves where to send an authenticated user based on their cloud tenant and
 * bound desktop nodes (CR-DESK-001).
 *
 * Cloud-only users with zero desktop nodes keep the exact legacy behavior
 * (direct `/app/` or `preparing`) so existing single-cloud flows never see an
 * extra picker screen.
 */
export function resolvePostAuthDestination(
  me: GetMeResult,
  options?: {
    preferredNodeId?: string | null;
    forcePicker?: boolean;
    returnTo?: string | null;
  },
): Exclude<DetailedSessionRecoveryResult, { action: 'login' } | { action: 'retry' }> {
  const nodes = getNodesFromMe(me);
  const desktopNodes = nodes.filter((n) => n.kind === 'desktop');
  const cloudNode = nodes.find((n) => n.kind === 'cloud') ?? null;
  const hasCloudTenant = me.tenant !== null;

  if (options?.forcePicker) {
    return { action: 'node-picker', me };
  }

  // Legacy single cloud-only path: zero desktop nodes and a cloud tenant exists.
  if (desktopNodes.length === 0 && hasCloudTenant && me.tenant) {
    if (me.tenant.status === 'ready' || me.tenant.status === 'degraded') {
      return {
        action: 'open-app',
        targetUrl: sanitizeMobileReturnPath(options?.returnTo),
        nodeId: cloudNode?.id ?? null,
        me,
      };
    }
    return { action: 'preparing', me };
  }

  // If the user explicitly requested a node in returnTo (e.g. deep link / 4001 re-login),
  // honor it when it belongs to their node list.
  const returnToNodeId = extractNodeParam(options?.returnTo);
  if (returnToNodeId) {
    const matched = nodes.find((n) => n.id === returnToNodeId);
    if (matched) {
      if (matched.kind === 'cloud' && me.tenant && me.tenant.status !== 'ready' && me.tenant.status !== 'degraded') {
        return { action: 'preparing', me };
      }
      return {
        action: 'open-app',
        targetUrl: buildNodeAppUrl(matched.id, options?.returnTo),
        nodeId: matched.id,
        me,
      };
    }
  }

  // Desktop-only with a single desktop node: auto-enter when online; show picker
  // when offline so the user sees its offline status or can activate Cloud.
  if (!hasCloudTenant && desktopNodes.length === 1) {
    const onlyDesktop = desktopNodes[0]!;
    if (onlyDesktop.online) {
      return {
        action: 'open-app',
        targetUrl: buildNodeAppUrl(onlyDesktop.id, options?.returnTo),
        nodeId: onlyDesktop.id,
        me,
      };
    }
    return { action: 'node-picker', me };
  }

  // Multi-node account (cloud + desktop, or multiple desktops): auto-enter the
  // last-used node if it is online; otherwise open the Node Picker.
  const preferredId = options?.preferredNodeId ?? null;
  if (preferredId) {
    const preferred = nodes.find((n) => n.id === preferredId);
    if (preferred && preferred.online) {
      return {
        action: 'open-app',
        targetUrl: buildNodeAppUrl(preferred.id, options?.returnTo),
        nodeId: preferred.id,
        me,
      };
    }
  }

  return { action: 'node-picker', me };
}

function extractNodeParam(returnTo: string | null | undefined): string | null {
  if (!returnTo) return null;
  try {
    const parsed = new URL(returnTo, 'https://idbots.local');
    const raw = parsed.searchParams.get('node')?.trim() ?? '';
    return raw.length > 0 ? raw : null;
  } catch {
    return null;
  }
}

export async function probeSessionRecoveryDetailed(
  readMe: () => Promise<GetMeResult>,
  options?: {
    preferredNodeId?: string | null;
    forcePicker?: boolean;
    returnTo?: string | null;
  },
): Promise<DetailedSessionRecoveryResult> {
  try {
    const me = await readMe();
    return resolvePostAuthDestination(me, options);
  } catch (error) {
    return (error as { code?: unknown } | null)?.code === 'UNAUTHORIZED'
      ? { action: 'login' }
      : { action: 'retry' };
  }
}

/**
 * Legacy-compatible cold-start session probe used by existing cloud-only tests.
 * For desktop-only / multi-node accounts, use `probeSessionRecoveryDetailed`.
 */
export async function probeSessionRecovery(readMe: () => Promise<GetMeResult>): Promise<SessionRecoveryAction> {
  const result = await probeSessionRecoveryDetailed(readMe);
  if (result.action === 'node-picker') {
    return 'open-app';
  }
  return result.action;
}
