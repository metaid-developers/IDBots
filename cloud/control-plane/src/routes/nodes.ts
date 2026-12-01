import type { AppContext } from '../context.js';
import {
  HttpError,
  requireStringField,
  writeJson,
  type RequestCtx,
  type Route,
} from '../http.js';
import { desktopNodeToSummary, findOwnedActiveDesktopNode } from '../services/nodes.js';

/**
 * Authenticated mobile node management routes (CR-DESK-001 §4.2):
 *   PATCH  /api/v1/nodes/:nodeId  (rename bound desktop)
 *   DELETE /api/v1/nodes/:nodeId  (revoke bound desktop and drop active tunnel)
 */

const MAX_DEVICE_NAME_LEN = 64;

async function renameNode(
  app: AppContext,
  reqCtx: RequestCtx,
  body: unknown,
  params: Record<string, string>,
): Promise<void> {
  const nodeId = params.nodeId;
  const rawName = requireStringField(body, 'deviceName');
  const deviceName = rawName.trim();
  if (deviceName.length === 0 || deviceName.length > MAX_DEVICE_NAME_LEN) {
    throw new HttpError(400, 'INVALID_ARGS', `deviceName must be 1-${MAX_DEVICE_NAME_LEN} characters`);
  }

  const node = findOwnedActiveDesktopNode(app, reqCtx.user!.id, nodeId);
  if (!node) {
    throw new HttpError(404, 'NOT_FOUND', 'desktop node not found');
  }

  app.db
    .prepare('UPDATE desktop_nodes SET device_name = ? WHERE id = ?')
    .run(deviceName, node.id);

  writeJson(reqCtx.res, 200, {
    node: desktopNodeToSummary(app, { ...node, device_name: deviceName }),
  });
}

async function revokeNode(
  app: AppContext,
  reqCtx: RequestCtx,
  _body: unknown,
  params: Record<string, string>,
): Promise<void> {
  const nodeId = params.nodeId;
  const node = findOwnedActiveDesktopNode(app, reqCtx.user!.id, nodeId);
  if (!node) {
    throw new HttpError(404, 'NOT_FOUND', 'desktop node not found');
  }

  app.db
    .prepare("UPDATE desktop_nodes SET status = 'revoked', revoked_at = ? WHERE id = ?")
    .run(Date.now(), node.id);

  app.desktopRelay?.disconnectNode(node.id, 'node revoked by owner');
  reqCtx.log('info', 'desktop node revoked by mobile user', {
    userId: reqCtx.user!.id,
    nodeId: node.id,
  });

  reqCtx.res.writeHead(204);
  reqCtx.res.end();
}

export const nodeRoutes: Route[] = [
  { method: 'PATCH', path: '/api/v1/nodes/:nodeId', auth: true, handler: renameNode },
  { method: 'DELETE', path: '/api/v1/nodes/:nodeId', auth: true, handler: revokeNode },
];
