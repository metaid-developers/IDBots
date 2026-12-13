/**
 * Tenant status machine (REQ-B-10), as a pure transition function so the
 * rules are unit-testable without Docker or HTTP.
 *
 *   provisioning → booting → onboarding → ready
 *                                       ↘ degraded
 *   ready | degraded → upgrading → ready | degraded | failed   (upgrading: next phase)
 *   any → stopped (admin) → booting      (non-polled)
 *   any → suspended (admin)              (non-polled)
 *   provisioning | booting | onboarding → failed (timeout or container exit)
 *
 * Decisions (flagged in the delivery note):
 * - `starting` counts as an onboarding phase (C1 lists it alongside
 *   migrating/bootstrapping).
 * - A degraded tenant keeps `last_error` NULL — the tenants table has no
 *   separate degraded-detail column, so the detail is logs-only.
 * - Container exit (or a vanished container) fails the tenant from any
 *   non-terminal status; the real engine's restart policy owns restarts.
 * - `failed` is terminal here, but `recoverFailedTenant` promotes a failed
 *   row back to ready/degraded when the container later says so; see that
 *   function for why a transient tenant-side step failure must not be a
 *   permanent dead end for the user.
 */

export type TenantStatus =
  | 'provisioning'
  | 'booting'
  | 'onboarding'
  | 'ready'
  | 'degraded'
  | 'upgrading'
  | 'stopped'
  | 'suspended'
  | 'failed';

export const ONBOARDING_PHASES = new Set(['starting', 'migrating', 'bootstrapping']);

export type ProbeResult =
  | {
      kind: 'ok';
      ready: boolean;
      phase: string | null;
      appVersion: string | null;
      contractVersion: string | null;
      /** readyz error payload ({step,message}); set for phase failed/degraded. */
      readyzError: { step: string; message: string } | null;
    }
  | { kind: 'health-down' }
  | { kind: 'probe-error'; message: string }
  | { kind: 'exited'; exitCode: number | null };

export interface Timeouts {
  /** 60 s from container start to healthy. */
  healthyMs: number;
  /** 300 s from container start to ready on first boot. */
  readyFirstMs: number;
  /** 90 s from container start to ready on restarts. */
  readyRestartMs: number;
}

export const DEFAULT_TIMEOUTS: Timeouts = {
  healthyMs: 60_000,
  readyFirstMs: 300_000,
  readyRestartMs: 90_000,
};

export interface Transition {
  to: TenantStatus;
  /** /readyz phase to persist; only meaningful while booting/onboarding. */
  phase: string | null;
  lastError: string | null;
  appVersion: string | null;
  contractVersion: string | null;
  alert: string | null;
}

const NO_CHANGE_BASE = { phase: null as string | null, lastError: null, alert: null };

function stay(current: TenantStatus, appVersion: string | null = null, contractVersion: string | null = null): Transition {
  return { to: current, ...NO_CHANGE_BASE, appVersion, contractVersion };
}

function fail(message: string, appVersion: string | null = null, contractVersion: string | null = null): Transition {
  return { to: 'failed', phase: null, lastError: message, alert: message, appVersion, contractVersion };
}

/**
 * Recovery for a `failed` tenant whose container later reports itself ready.
 *
 * `failed` is terminal for `nextStatus`, but a tenant-side onboarding step can
 * fail transiently — a gas-sponsor outage, an indexer that has not caught up —
 * and still converge on the container's own retry loop. The control plane has
 * to believe the container when it says it is ready: otherwise a single
 * transient step failure becomes a permanent dead end, because the row is
 * never re-probed again and the user's retry button cannot re-provision a
 * container that already exists and is healthy.
 *
 * Only an explicit ready report recovers, so a tenant that is still failing,
 * unreachable, or exited stays `failed`.
 */
export function recoverFailedTenant(probe: ProbeResult): Transition | null {
  if (probe.kind !== 'ok' || !probe.ready || probe.phase === 'failed') {
    return null;
  }
  return {
    to: probe.phase === 'degraded' ? 'degraded' : 'ready',
    phase: null,
    lastError: null,
    appVersion: probe.appVersion,
    contractVersion: probe.contractVersion,
    alert: null,
  };
}

export interface ClockInfo {
  now: number;
  /** Container StartedAt (ms); null when unknown. */
  startedAtMs: number | null;
  /** First boot = the tenant has never been ready (app_version still null). */
  firstBoot: boolean;
}

export function nextStatus(
  current: TenantStatus,
  probe: ProbeResult,
  clock: ClockInfo,
  timeouts: Timeouts = DEFAULT_TIMEOUTS,
): Transition {
  if (current === 'stopped' || current === 'suspended' || current === 'upgrading' || current === 'failed') {
    return stay(current);
  }

  const startedAt = clock.startedAtMs ?? clock.now;
  const elapsed = clock.now - startedAt;
  const readyBudget = clock.firstBoot ? timeouts.readyFirstMs : timeouts.readyRestartMs;

  if (probe.kind === 'exited') {
    return fail(`container exited (code ${probe.exitCode ?? 'unknown'})`);
  }

  if (probe.kind === 'probe-error') {
    // Transient: budgets still tick for booting/onboarding.
    if ((current === 'booting' || current === 'provisioning') && elapsed > timeouts.healthyMs) {
      return fail(`timed out after ${timeouts.healthyMs} ms waiting for the tenant to become healthy`);
    }
    if (current === 'onboarding' && elapsed > readyBudget) {
      return fail(`timed out after ${readyBudget} ms waiting for the tenant to become ready`);
    }
    return stay(current);
  }

  if (probe.kind === 'health-down') {
    if (current === 'ready' || current === 'degraded') {
      // A running container whose /healthz stopped answering is treated as
      // transient here; flapping guards belong to the poller phase.
      return stay(current);
    }
    if (elapsed > timeouts.healthyMs) {
      return fail(`timed out after ${timeouts.healthyMs} ms waiting for /healthz`);
    }
    if (current === 'onboarding' && elapsed > readyBudget) {
      return fail(`timed out after ${readyBudget} ms waiting for the tenant to become ready`);
    }
    return stay('booting');
  }

  // probe.kind === 'ok'
  const { appVersion, contractVersion } = probe;

  if (probe.phase === 'failed') {
    const detail = probe.readyzError ? `${probe.readyzError.step}: ${probe.readyzError.message}` : 'tenant reported failed';
    return fail(detail, appVersion, contractVersion);
  }

  if (!probe.ready) {
    if (probe.phase !== null && ONBOARDING_PHASES.has(probe.phase)) {
      if (elapsed > readyBudget) {
        return fail(
          `timed out after ${readyBudget} ms waiting for the tenant to become ready (phase ${probe.phase})`,
          appVersion,
          contractVersion,
        );
      }
      return {
        to: 'onboarding',
        phase: probe.phase,
        lastError: null,
        appVersion,
        contractVersion,
        alert: null,
      };
    }
    // Unknown/not-ready phase: hold, but the ready budget still applies.
    if (elapsed > readyBudget) {
      return fail(`timed out after ${readyBudget} ms waiting for the tenant to become ready`, appVersion, contractVersion);
    }
    return stay(current, appVersion, contractVersion);
  }

  if (probe.phase === 'degraded') {
    return { to: 'degraded', phase: null, lastError: null, appVersion, contractVersion, alert: null };
  }
  if (probe.phase === 'ready') {
    return { to: 'ready', phase: null, lastError: null, appVersion, contractVersion, alert: null };
  }
  // ready=true with an unexpected phase: treat as ready (forward-compatible).
  return { to: 'ready', phase: null, lastError: null, appVersion, contractVersion, alert: null };
}
