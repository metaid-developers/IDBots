import type { AppContext } from './context.js';
import { sendAlert } from './alerts.js';
import { maskPhone } from './crypto.js';
import { HOUR_MS, type PhoneNetworkChurnCheck } from './rateLimit.js';

/**
 * Operator alert for the per-phone network-churn guard: at most one alert per
 * phone per surface per rolling hour, so a pool hammering one number does not
 * flood the webhook. The refusal itself is always enforced and always audited
 * by the caller — only the notification is throttled.
 */

const lastAlertAt = new WeakMap<AppContext, Map<string, number>>();

export async function maybeAlertNetworkChurn(
  app: AppContext,
  input: {
    phone: string;
    surface: 'sms' | 'sensitive';
    purpose?: string;
    check: PhoneNetworkChurnCheck;
    ip: string;
  },
): Promise<void> {
  let byKey = lastAlertAt.get(app);
  if (!byKey) {
    byKey = new Map<string, number>();
    lastAlertAt.set(app, byKey);
  }
  const now = Date.now();
  const key = `${input.surface}:${input.phone}`;
  const previous = byKey.get(key) ?? null;
  if (previous !== null && now - previous < HOUR_MS) {
    return;
  }
  byKey.set(key, now);
  const where = input.purpose ? `${input.surface}/${input.purpose}` : input.surface;
  await sendAlert(
    app.config,
    `security: ${where} refused for ${maskPhone(input.phone)} — ${input.check.reason} ` +
      `(${input.check.distinctIps} addresses / ${input.check.distinctNetworks} networks in the churn window, latest ${input.ip})`,
  );
}
