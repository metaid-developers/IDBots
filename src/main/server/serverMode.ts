/**
 * Server-mode runtime switch and C1 tenant-runtime resolutions
 * (REQ-A-1, REQ-A-7, REQ-A-31, REQ-A-33).
 *
 * Server mode is enabled exclusively by `IDBOTS_SERVER_MODE=1`. With the
 * variable unset, every function here is either never called (the guarded
 * branches in main.ts) or returns the desktop value, so desktop behavior is
 * byte-identical.
 *
 * This module must stay free of electron imports: it is loaded from plain
 * node tests (tests/serverMode.test.mjs) against the compiled
 * dist-electron output.
 *
 * Contract: docs/cloud-mobile/01-interface-contracts.md, C1 (environment,
 * paths) and docs/cloud-mobile/10-ws-a-idbots-server-mode.md
 * (REQ-A-31/REQ-A-33).
 */

import path from 'path';
import { resolveRuntimeDataPaths, SERVER_USER_DATA_DEFAULT, SERVER_APP_DATA_DEFAULT } from '../libs/runtimeDataPaths';
import { resolveConversationProfile } from '../libs/conversationProfile';
import {
  MOBILE_TOOL_EXPANSIONS,
  type MobileToolExpansion,
  SERVER_MODE_DISABLED_AGENT_TOOLS,
  isMobileToolVisible,
  resolveMobileToolExpansions,
  resolveToolMountPolicy,
} from '../libs/toolCapabilityRegistry';

export const SERVER_MODE_ENV = 'IDBOTS_SERVER_MODE';

/** C1: tenant id logged with every line; dev fallback matches the gateway. */
export const DEFAULT_TENANT_ID = 't_dev_local';

// C1 volume layout: the container mounts one named volume at /data. The two
// data-dir defaults live in libs/runtimeDataPaths.ts since the 2026-12-16
// review (the chain-write gate must recognize the app's own server-mode
// defaults as non-operator values); re-exported here for API stability.
export { SERVER_USER_DATA_DEFAULT, SERVER_APP_DATA_DEFAULT } from '../libs/runtimeDataPaths';
export const SERVER_WORKSPACE_DEFAULT = '/data/workspace';

/**
 * REQ-A-31: the desktop DSH runtime idle TTL (30 min) lives in
 * coworkDshTurn.ts as DSH_RUNTIME_IDLE_TTL_MS. Server mode must reclaim the
 * idle DSH session (and its playwright MCP) within 10 minutes of the last
 * turn so tenant memory returns near its idle value.
 */
export const DSH_RUNTIME_IDLE_TTL_SERVER_MS = 10 * 60_000;

/**
 * REQ-A-33: spread post-boot background jobs by at most this much per job so
 * a host restarting many tenants at once does not run every tenant's jobs
 * in the same instant (Phase 0 saw ~80% CPU right after onboarding).
 */
export const SERVER_BOOT_JITTER_MAX_MS = 120_000;

/** REQ-A-1: the single mode switch every gate checks first. */
export function isServerMode(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[SERVER_MODE_ENV] === '1';
}

/** C1: tenant id from the control plane; the dev default matches the gateway. */
export function resolveTenantId(env: NodeJS.ProcessEnv = process.env): string {
  const value = env.IDBOTS_TENANT_ID?.trim();
  return value || DEFAULT_TENANT_ID;
}

/**
 * REQ-A-7 / C1: in server mode, default the C1 data paths under /data before
 * app path resolution runs. Explicit env overrides always win; desktop is
 * untouched because the function no-ops when server mode is off. This
 * reuses libs/runtimeDataPaths.ts (resolveRuntimeDataPaths) rather than
 * duplicating the override logic — the env set here is consumed by
 * configureUserDataPath() in main.ts through that same module.
 */
export function applyServerModeEnvDefaults(env: NodeJS.ProcessEnv = process.env): void {
  if (!isServerMode(env)) return;
  env.IDBOTS_USER_DATA_PATH = env.IDBOTS_USER_DATA_PATH?.trim() || SERVER_USER_DATA_DEFAULT;
  env.IDBOTS_APP_DATA_PATH = env.IDBOTS_APP_DATA_PATH?.trim() || SERVER_APP_DATA_DEFAULT;
}

/**
 * REQ-A-7 / C1: resolve the runtime data paths exactly the way
 * configureUserDataPath() does (same env precedence, same appName defaulting)
 * but with the C1 /data defaults applied first. Server mode only in effect;
 * on desktop the current app paths pass through unchanged.
 */
export function resolveServerDataPaths(
  currentAppDataPath: string,
  currentUserDataPath: string,
  appName: string,
  env: NodeJS.ProcessEnv = process.env,
): { appDataPath: string; userDataPath: string } {
  if (!isServerMode(env)) {
    return { appDataPath: currentAppDataPath, userDataPath: currentUserDataPath };
  }
  const withDefaults: NodeJS.ProcessEnv = { ...env };
  applyServerModeEnvDefaults(withDefaults);
  return resolveRuntimeDataPaths({
    appDataPath: currentAppDataPath,
    currentUserDataPath,
    appName,
    env: withDefaults,
  });
}

/**
 * REQ-A-7: the cowork working directory root. Server mode defaults to
 * /data/workspace (C1: the only allowed working directory root); desktop
 * callers pass their own default (~/idbots/project).
 */
export function resolveServerWorkspacePath(
  desktopDefault: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (!isServerMode(env)) return desktopDefault;
  const override = env.IDBOTS_WORKSPACE_PATH?.trim();
  return path.resolve(override || SERVER_WORKSPACE_DEFAULT);
}

/**
 * REQ-A-31: the DSH runtime idle TTL. Desktop keeps the 30-minute default
 * owned by coworkDshTurn.ts (passed here so this module stays electron-free
 * and cycle-free); server mode reclaims within 10 minutes.
 */
export function resolveDshRuntimeIdleTtlMs(
  desktopTtlMs: number,
  env: NodeJS.ProcessEnv = process.env,
): number {
  return isServerMode(env) ? DSH_RUNTIME_IDLE_TTL_SERVER_MS : desktopTtlMs;
}

/**
 * REQ-A-33: deterministic per-(tenant, job) jitter in [0, maxMs). FNV-1a over
 * `tenantId:label` — stable across restarts of the same tenant, and distinct
 * jobs of one tenant spread apart instead of piling onto one instant.
 */
export function computeServerBootJitterMs(
  tenantId: string,
  label: string,
  maxMs: number = SERVER_BOOT_JITTER_MAX_MS,
): number {
  const input = `${tenantId}:${label}`;
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return maxMs <= 0 ? 0 : hash % maxMs;
}

/**
 * REQ-A-33: the delay a boot job actually gets. Desktop returns baseDelayMs
 * unchanged; server mode adds the deterministic jitter. Every staggered boot
 * job routes through this so the tenant fleet spreads its post-boot work.
 */
export function resolveServerBootDelayMs(
  baseDelayMs: number,
  label: string,
  env: NodeJS.ProcessEnv = process.env,
): number {
  if (!isServerMode(env)) return baseDelayMs;
  return baseDelayMs + computeServerBootJitterMs(resolveTenantId(env), label);
}

/**
 * REQ-A-5: agent tools that depend on desktop-only features (Bot Browser,
 * OS screen capture, local MetaApp open, local Projects) are derived from
 * `TOOL_CAPABILITY_REGISTRY` (`desktopOnly: true`).
 */
export {
  MOBILE_TOOL_EXPANSIONS,
  type MobileToolExpansion,
  SERVER_MODE_DISABLED_AGENT_TOOLS,
  isMobileToolVisible,
  resolveMobileToolExpansions,
};

/** REQ-A-5 filter used at the tool-list assembly seam. Desktop no-op. */
export function filterServerModeAgentTools<T extends { name?: unknown }>(tools: T[]): T[] {
  if (!isServerMode()) return tools;
  return tools.filter((tool) => !SERVER_MODE_DISABLED_AGENT_TOOLS.has(String(tool?.name ?? '')));
}

export interface MobileOwnerChatSessionShape {
  autoOrigin?: string | null;
  sessionType?: string | null;
}

/** Interactive cloud-PWA/native chat, including a desktop-created session reopened on mobile. */
export function isMobileOwnerChatSession(input: {
  serverMode: boolean;
  session: MobileOwnerChatSessionShape | null | undefined;
  sourceChannel: string;
}): boolean {
  return resolveConversationProfile({
    serverMode: input.serverMode,
    session: input.session,
    sourceChannel: input.sourceChannel,
  }).isMobileOwnerChat;
}

export function resolveMobileToolMountPolicy(input: {
  isStudioOwnerChat: boolean;
  isMobileOwnerChat: boolean;
  expansions: readonly MobileToolExpansion[];
}): Record<MobileToolExpansion, boolean> {
  return resolveToolMountPolicy(
    {
      isStudioOwnerChat: input.isStudioOwnerChat,
      isMobileOwnerChat: input.isMobileOwnerChat,
    },
    input.expansions,
  );
}
