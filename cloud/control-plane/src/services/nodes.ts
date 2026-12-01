import type { AppContext } from '../context.js';
import type { DesktopPlatform } from './desktopTunnelProtocol.js';

export interface DesktopNodeRow {
  id: string;
  user_id: string;
  device_name: string;
  platform: DesktopPlatform;
  device_token_hash: string;
  gateway_secret_enc: string;
  status: 'active' | 'revoked';
  app_version: string | null;
  contract_version: string | null;
  capabilities_json: string | null;
  created_at: number;
  last_seen_at: number | null;
  revoked_at: number | null;
}

export interface NodeSummary {
  id: string;
  kind: 'cloud' | 'desktop';
  name: string;
  online: boolean;
  status: string;
  platform?: DesktopPlatform;
  appVersion: string | null;
  contractVersion: string | null;
  lastSeenAt: number | null;
}

interface CloudTenantSummaryRow {
  id: string;
  status: string;
  app_version: string | null;
  contract_version: string | null;
  updated_at: number;
}

export function desktopNodeToSummary(
  app: Pick<AppContext, 'desktopRelay'>,
  row: Pick<
    DesktopNodeRow,
    'id' | 'device_name' | 'platform' | 'app_version' | 'contract_version' | 'last_seen_at'
  >,
): NodeSummary {
  const online = app.desktopRelay?.isOnline(row.id) ?? false;
  return {
    id: row.id,
    kind: 'desktop',
    name: row.device_name,
    online,
    status: online ? 'online' : 'offline',
    platform: row.platform,
    appVersion: row.app_version,
    contractVersion: row.contract_version,
    lastSeenAt: row.last_seen_at,
  };
}

export function listActiveDesktopNodes(app: Pick<AppContext, 'db'>, userId: string): DesktopNodeRow[] {
  return app.db
    .prepare(
      `SELECT * FROM desktop_nodes
       WHERE user_id = ? AND status = 'active'
       ORDER BY created_at ASC`,
    )
    .all(userId) as DesktopNodeRow[];
}

export function findOwnedActiveDesktopNode(
  app: Pick<AppContext, 'db'>,
  userId: string,
  nodeId: string,
): DesktopNodeRow | undefined {
  return app.db
    .prepare(
      `SELECT * FROM desktop_nodes
       WHERE id = ? AND user_id = ? AND status = 'active'`,
    )
    .get(nodeId, userId) as DesktopNodeRow | undefined;
}

export function listUserNodes(
  app: Pick<AppContext, 'db' | 'desktopRelay'>,
  userId: string,
): NodeSummary[] {
  const nodes: NodeSummary[] = [];
  const tenant = app.db
    .prepare('SELECT id, status, app_version, contract_version, updated_at FROM tenants WHERE user_id = ?')
    .get(userId) as CloudTenantSummaryRow | undefined;
  if (tenant) {
    nodes.push({
      id: tenant.id,
      kind: 'cloud',
      name: 'Cloud Computer',
      online: tenant.status === 'ready' || tenant.status === 'degraded',
      status: tenant.status,
      appVersion: tenant.app_version,
      contractVersion: tenant.contract_version,
      lastSeenAt: tenant.updated_at,
    });
  }
  const desktops = listActiveDesktopNodes(app, userId);
  for (const row of desktops) {
    nodes.push(desktopNodeToSummary(app, row));
  }
  return nodes;
}

/**
 * Unverified peek of the base64url payload `t` claim in a C2 signed file/page
 * token (`<base64url(JSON)>.<sig>`). Used ONLY to select the target node
 * (after verifying `user_id` ownership); the target node performs full
 * HMAC-SHA256 verification against its own `gatewaySecret`.
 */
export function extractTokenTargetNodeId(rawToken: string): string | null {
  const dot = rawToken.indexOf('.');
  if (dot <= 0 || dot === rawToken.length - 1) {
    return null;
  }
  try {
    const payloadStr = Buffer.from(rawToken.slice(0, dot), 'base64url').toString('utf8');
    const parsed = JSON.parse(payloadStr) as { t?: unknown };
    return typeof parsed?.t === 'string' && parsed.t.length > 0 ? parsed.t : null;
  } catch {
    return null;
  }
}
