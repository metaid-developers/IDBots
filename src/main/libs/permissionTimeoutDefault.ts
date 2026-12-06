export const PERMISSION_RESPONSE_TIMEOUT_MS = 60_000;

export type PermissionTimeoutDefault = 'allow' | 'deny';

/**
 * Host policy: an unanswered tool approval is ALLOWED after the response
 * window (owner ruling 2026-12-06, superseding the 2026-11-03 fail-closed
 * review). IDBots runs on machines that stay on while the owner is away, and
 * the client mostly lives on a phone or in the cloud — a prompt nobody can
 * click that resolves to deny is not a safety boundary, it is a broken task
 * (scheduled task b37add09 lost every browser action this way). The dialog
 * still gives a present owner the whole window to refuse.
 *
 * This resolver covers ordinary tool approvals only — browser/desktop
 * automation actions and the host policy's own asks. The money gates
 * (external transfer, asset action, ME charge) keep their explicit 'deny':
 * they are irreversible value movement, not "a few extra files", and were
 * hardened on purpose (2026-11-24).
 *
 * AskUserQuestion requests without a default never pass through this
 * resolver: they mount with no watchdog and wait for a person indefinitely.
 * The reason parameter is kept so call sites stay honest about what they
 * pass; it does not change the outcome.
 */
export function timeoutDefaultForToolApproval(reason: string | null | undefined): PermissionTimeoutDefault {
  void (typeof reason === 'string' ? reason : '');
  return 'allow';
}

export function stampPermissionDeadline<T extends {
  expiresAt?: number | null;
  timeoutDefault?: PermissionTimeoutDefault | null;
}>(
  request: T,
  timeoutDefault: PermissionTimeoutDefault,
  now = Date.now(),
): T {
  request.expiresAt = now + PERMISSION_RESPONSE_TIMEOUT_MS;
  request.timeoutDefault = timeoutDefault;
  return request;
}
