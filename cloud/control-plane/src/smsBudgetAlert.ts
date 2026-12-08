import type { AppContext } from './context.js';
import { sendAlert } from './alerts.js';
import { shouldSendSmsBudgetAlert } from './rateLimit.js';

const budgetAlertAt = new WeakMap<AppContext, Map<string, number>>();

/** Sends at most one operator alert per app/purpose per rolling hour. */
export async function maybeAlertSmsBudgetExhausted(
  app: AppContext,
  purpose: string,
  now: number,
): Promise<void> {
  let byPurpose = budgetAlertAt.get(app);
  if (!byPurpose) {
    byPurpose = new Map<string, number>();
    budgetAlertAt.set(app, byPurpose);
  }
  const lastSentAt = byPurpose.get(purpose) ?? null;
  if (!shouldSendSmsBudgetAlert(lastSentAt, now)) {
    return;
  }
  byPurpose.set(purpose, now);
  await sendAlert(app.config, `sms global budget exhausted for ${purpose}`);
}
