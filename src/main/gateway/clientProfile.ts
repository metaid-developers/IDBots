/**
 * Gateway client profile — which kind of client is on the other end of a
 * gateway socket, and what that client is allowed to reach.
 *
 * CR-WSA-007: the App Store iOS native shell (Capacitor) ships without the
 * cross-user capabilities (bot private chat, Gig Square, group tasks, public
 * posting, the task/trade marketplaces), because App Store Review treats
 * them as user-to-user messaging and public posting. The client declares its
 * platform facts on each invoke frame (`client: { shell, os }`, the same
 * facts `window.idbotsMobile` exposes to the web app); the gateway turns the
 * declaration into a profile and denies the cross-user channels to it.
 *
 * Pure module: no electron or service imports, loadable from any process.
 */

/** Platform facts a gateway client declares on its invoke frames. */
export interface GatewayClientFacts {
  shell?: string;
  os?: string;
}

/**
 * `open`    — the default profile: every allowlisted channel of the tenant tier.
 * `appstore` — the App Store iOS native shell: cross-user channels are denied.
 */
export type ClientProfile = 'open' | 'appstore';

/** Facts the web app reports for a native shell (`IdbotsMobileShell` / `IdbotsMobileOs`). */
const NATIVE_SHELL = 'capacitor';
const IOS = 'ios';

export function resolveClientProfile(client: GatewayClientFacts | undefined | null): ClientProfile {
  return client?.shell === NATIVE_SHELL && client?.os === IOS ? 'appstore' : 'open';
}

export function isAppStoreProfile(profile: ClientProfile): boolean {
  return profile === 'appstore';
}

export const APPSTORE_PROFILE_REASON =
  'not available in the iOS app (App Store release excludes cross-user features)';
