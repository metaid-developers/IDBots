import type Database from 'better-sqlite3';
import type { AppContext } from '../context.js';
import { sha256Hex } from '../crypto.js';
import { sendAlert } from '../alerts.js';

/**
 * Container invite gate (staging fake-account incident).
 *
 * Every path that creates or starts a tenant container must first prove that
 * the owning account is eligible: an active user with a recorded invite that
 * still traces back to a real invite. Accounts that never went through invite
 * validation — the seeded test accounts that were driven through fake SMS in
 * the incident, accounts an operator has disabled — can no longer obtain a
 * container, get one back after hibernation, be repaired at startup, or be
 * recreated by an upgrade/rollout.
 *
 * Deliberately NOT checked: whether the invite has since expired or run out
 * of seats. Those states are normal for an account that already consumed a
 * seat legitimately (the last user of a batch invite would otherwise be
 * stranded), and they say nothing about whether the account is genuine. The
 * kill switches that DO apply are `users.status = 'disabled'` and a disabled
 * invite row.
 *
 * Callers must treat a refusal as terminal for that attempt: provisioning
 * paths mark the tenant `failed` with an `invite gate refused:` message that
 * is intentionally absent from the recoverable-failure prefixes, so no retry
 * loop keeps trying.
 */

export type InviteGateRefusal =
  | 'USER_MISSING'
  | 'USER_DISABLED'
  | 'INVITE_CODE_MISSING'
  | 'INVITE_RECORD_MISSING'
  | 'INVITE_DISABLED';

export interface InviteGateResult {
  ok: boolean;
  reason: InviteGateRefusal | null;
  /** Operator-facing detail. Never contains the invite code itself. */
  detail: string;
}

interface UserRow {
  id: string;
  status: string;
  invite_code: string | null;
}

interface InviteRow {
  code: string;
  disabled: number;
}

function allow(detail: string): InviteGateResult {
  return { ok: true, reason: null, detail };
}

function refuse(reason: InviteGateRefusal, detail: string): InviteGateResult {
  return { ok: false, reason, detail };
}

/** Invite codes are bearer-ish secrets: logs and alerts get a fingerprint. */
function codeFingerprint(code: string): string {
  return sha256Hex(code).slice(0, 12);
}

export function checkContainerInviteEligibility(
  db: Database.Database,
  userId: string,
): InviteGateResult {
  const user = db
    .prepare('SELECT id, status, invite_code FROM users WHERE id = ?')
    .get(userId) as UserRow | undefined;
  if (!user) {
    return refuse('USER_MISSING', `user ${userId} does not exist`);
  }
  if (user.status !== 'active') {
    return refuse('USER_DISABLED', `user ${userId} is ${user.status}`);
  }
  const code = user.invite_code?.trim() ?? '';
  if (code.length === 0) {
    return refuse('INVITE_CODE_MISSING', `user ${userId} has no invite code`);
  }

  // The disabled flag is checked first so it also stops a partner-grant
  // account: an operator who disables the invite row must be able to cut the
  // account off without deleting the grant.
  const invite = db
    .prepare('SELECT code, disabled FROM invites WHERE code = ?')
    .get(code) as InviteRow | undefined;
  if (invite?.disabled === 1) {
    return refuse(
      'INVITE_DISABLED',
      `invite code ${codeFingerprint(code)} of user ${userId} is disabled`,
    );
  }

  // Partner (ABS) invite: the grant row is the authoritative proof that the
  // upstream service validated and reserved a seat for this account, so no
  // local invite row is required for it.
  const grant = db
    .prepare('SELECT user_id FROM invite_grants WHERE user_id = ?')
    .get(userId) as { user_id: string } | undefined;
  if (grant) {
    return allow(`partner invite grant for user ${userId}`);
  }
  if (!invite) {
    return refuse(
      'INVITE_RECORD_MISSING',
      `invite code ${codeFingerprint(code)} of user ${userId} has no invite record`,
    );
  }
  return allow(`local invite ${codeFingerprint(code)}`);
}

/**
 * Writes the audit row and fires the operator alert for a refusal. The alert
 * is fire-and-forget: a webhook outage must never turn a refusal into an
 * error path that lets the container through.
 */
export function recordInviteGateRefusal(
  app: Pick<AppContext, 'db' | 'config'>,
  input: { tenantId: string; userId: string; surface: string; result: InviteGateResult },
): void {
  const { tenantId, userId, surface, result } = input;
  app.db
    .prepare('INSERT INTO audit_log (at, actor, action, target, detail_json) VALUES (?, ?, ?, ?, ?)')
    .run(
      Date.now(),
      'system',
      'security.invite_gate.refused',
      tenantId,
      JSON.stringify({ userId, surface, reason: result.reason, detail: result.detail }),
    );
  void sendAlert(
    app.config,
    `security: tenant ${tenantId} container refused on ${surface} (${result.reason}): ${result.detail}`,
  );
}

/** The message prefix tenants.last_error carries for a gate refusal. */
export const INVITE_GATE_ERROR_PREFIX = 'invite gate refused:';

/**
 * The one-line message callers put into tenants.last_error / CLI errors. It
 * carries the machine reason next to the detail so an operator (or a grep over
 * the alert stream) can tell the refusal kinds apart; the prefix is
 * deliberately absent from RECOVERABLE_PROVISION_ERROR_PREFIXES.
 */
export function inviteGateErrorMessage(result: InviteGateResult): string {
  return `${INVITE_GATE_ERROR_PREFIX} ${result.reason}: ${result.detail}`;
}
