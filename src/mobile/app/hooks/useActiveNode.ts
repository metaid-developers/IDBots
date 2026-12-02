import { useCallback, useEffect, useMemo, useState } from 'react';
import { getMe, type NodeSummary } from '../../login/loginApi';
import { getAppBridge, hasAppBridge } from '../appBridge';
import { getActiveNodeId, isDesktopNodeId } from '../nodeContext';
import type { GatewayServerInfo } from '../../bridge/gatewayClient';

export interface ActiveNodeState {
  activeNodeId: string | null;
  isDesktop: boolean;
  canRevealMnemonic: boolean;
  nodes: NodeSummary[];
  currentNode: NodeSummary | null;
  hasCloudNode: boolean;
  loadingNodes: boolean;
  refreshNodes: () => Promise<void>;
}

/**
 * Tracks the active node (`?node=` + C2 `welcome` serverInfo) and the user's
 * full node list from `GET /api/v1/me` for the in-app Node Switcher and
 * Desktop-mode UI adaptations.
 */
export function useActiveNode(resyncCounter = 0): ActiveNodeState {
  const [activeNodeId] = useState<string | null>(() => getActiveNodeId());
  const [serverInfo, setServerInfo] = useState<GatewayServerInfo | null>(() =>
    hasAppBridge() ? (getAppBridge().gateway?.getServerInfo?.() ?? null) : null,
  );
  const [nodes, setNodes] = useState<NodeSummary[]>([]);
  const [loadingNodes, setLoadingNodes] = useState(false);

  useEffect(() => {
    if (!hasAppBridge()) return undefined;
    const gateway = getAppBridge().gateway;
    if (!gateway) return undefined;
    const syncInfo = () => {
      setServerInfo(gateway.getServerInfo?.() ?? null);
    };
    syncInfo();
    return gateway.onReconnected(syncInfo);
  }, []);

  const refreshNodes = useCallback(async () => {
    setLoadingNodes(true);
    try {
      const me = await getMe();
      if (Array.isArray(me.nodes)) {
        setNodes(me.nodes);
      } else if (me.tenant) {
        const fallbackCloudId = activeNodeId && activeNodeId.startsWith('t_') ? activeNodeId : '';
        setNodes([
          {
            id: fallbackCloudId,
            kind: 'cloud',
            name: 'Cloud Computer',
            online: me.tenant.status === 'ready' || me.tenant.status === 'degraded',
            status: me.tenant.status,
            appVersion: me.tenant.appVersion,
            contractVersion: me.tenant.contractVersion,
            lastSeenAt: null,
          },
        ]);
      } else {
        setNodes([]);
      }
    } catch {
      // Control plane unreachable (e.g. offline or local dev without CP): keep last known list.
    } finally {
      setLoadingNodes(false);
    }
  }, [activeNodeId]);

  useEffect(() => {
    void refreshNodes();
  }, [refreshNodes, resyncCounter]);

  const currentNode = useMemo(() => {
    if (nodes.length === 0) return null;
    if (activeNodeId) {
      return nodes.find((n) => n.id === activeNodeId) ?? null;
    }
    return nodes.find((n) => n.kind === 'cloud') ?? nodes[0] ?? null;
  }, [nodes, activeNodeId]);

  const isDesktop =
    serverInfo?.nodeType === 'desktop'
    || isDesktopNodeId(activeNodeId)
    || currentNode?.kind === 'desktop';

  const canRevealMnemonic =
    serverInfo?.capabilities?.revealMnemonic === false
      ? false
      : !isDesktop;

  const hasCloudNode = nodes.some((n) => n.kind === 'cloud');

  return {
    activeNodeId,
    isDesktop,
    canRevealMnemonic,
    nodes,
    currentNode,
    hasCloudNode,
    loadingNodes,
    refreshNodes,
  };
}
