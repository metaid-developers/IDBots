/**
 * Anti-accidental-stop window (2026-12-08 mobile incident).
 *
 * The composer tail morphs into the stop control the moment a turn starts, in
 * the very place the user just tapped. A follow-up tap on that spot — or a
 * keyboard activation of the control that still holds focus — stops the turn
 * that was only just submitted: on 2026-12-08 a message was accepted at
 * 17:58:12 and `cowork:session:stop` was invoked 2.3 s later, so the bot never
 * replied and the transcript recorded "Turn aborted: user requested stop."
 * while the owner had never pressed stop.
 *
 * The control stays inert until STOP_ARM_DELAY_MS after the LATER of "the user
 * sent something" and "this streaming episode began", which covers both a
 * second tap right after sending and a tap on a session that was already
 * running when the screen opened.
 */
export const STOP_ARM_DELAY_MS = 2_500;

/**
 * Absolute epoch-millisecond time at which the stop control becomes
 * actionable. `lastSendAt` / `streamingSince` are epoch milliseconds; 0 means
 * "unknown", in which case the window is measured from `now`.
 */
export function resolveStopArmedAt(
  now: number,
  lastSendAt: number,
  streamingSince: number,
  delayMs: number = STOP_ARM_DELAY_MS,
): number {
  const anchor = Math.max(lastSendAt || 0, streamingSince || 0);
  return (anchor > 0 ? anchor : now) + delayMs;
}
