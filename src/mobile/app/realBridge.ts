import { GatewayClient } from '../bridge/gatewayClient';
import { installShim } from '../bridge/installShim';
import { DEFAULT_UPLOAD_URL, uploadFile } from '../bridge/upload';
import type { MockElectronAPI } from '../bridge/types';
import type { AppBridge } from './appBridge';
import { toBannerState, toTerminalState } from './appBridge';
import { buildNodeGatewayWsUrl, buildNodeUploadUrl, getActiveNodeId } from './nodeContext';

/**
 * Real mobile bridge (REQ-E-3 wiring + CR-DESK-001 multi-node routing):
 * connects the C2 gateway client to `ws(s)://{host}/ws` (preserving
 * `?node=<nodeId>` when targeting a Desktop or explicit Cloud node) and
 * forwards the same `?node=` query to `/upload`.
 */

function gatewayUrl(): string {
  return buildNodeGatewayWsUrl(window.location);
}

export function installRealBridge(): AppBridge {
  const activeNodeId = getActiveNodeId();
  const client = new GatewayClient({ url: gatewayUrl(), logger: console });
  const nodeScopedUpload: typeof uploadFile = (file, options) =>
    uploadFile(file, {
      ...options,
      url: options?.url ?? buildNodeUploadUrl(DEFAULT_UPLOAD_URL, activeNodeId),
    });
  installShim({ gateway: client, uploadFile: nodeScopedUpload });
  return {
    electron: window.electron as unknown as MockElectronAPI,
    connection: {
      getState: () => toBannerState(client.getState()),
      onChange: (callback) => client.onStateChange((state) => callback(toBannerState(state))),
    },
    gateway: {
      getTerminalState: () => toTerminalState(client.getState()),
      onTerminalChange: (callback) => client.onStateChange((state) => callback(toTerminalState(state))),
      getVersionMismatch: () => client.getVersionMismatch(),
      getServerInfo: () => client.getServerInfo(),
      onReconnected: (callback) => client.onReconnected(() => callback()),
      reconnectNow: () => client.reconnectNow(),
      close: () => client.close(),
    },
  };
}
