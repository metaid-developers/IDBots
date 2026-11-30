import { t } from '../../i18n';
import { meFromMilli, type MobileMeInviteStatus } from '../me/mePointsStore';
import { BottomSheet } from './BottomSheet';

function formatRefillMe(value: number): string {
  return new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 }).format(value);
}

export function WeeklyRefillCard(props: {
  refill: MobileMeInviteStatus['refill'];
  onOpenClaim: () => void;
  onOpenInvite?: () => void;
  testIdPrefix?: 'invite' | 'usage';
}): JSX.Element {
  const prefix = props.testIdPrefix ?? 'invite';
  const { availableCount, earnedTotal, usedTotal } = props.refill;
  const ready = availableCount > 0;
  const showStats = earnedTotal > 0 || usedTotal > 0;

  return (
    <section
      data-testid={`${prefix}-refill-card`}
      className={`twin-panel twin-panel-padded flex items-center justify-between gap-3 ${
        ready ? 'border-[rgba(255,220,81,0.5)]' : 'opacity-90'
      }`}
    >
      <div className="min-w-0 flex-1">
        <p className="twin-list-title">
          {ready
            ? t('mobile.me.invite.refillTitleReady', { count: availableCount })
            : t('mobile.me.invite.refillTitle')}
        </p>
        <p className="mt-0.5 text-xs text-[var(--text-secondary)]">
          {t(ready ? 'mobile.me.invite.refillSubReady' : 'mobile.me.invite.refillSubLocked')}
        </p>
        {showStats ? (
          <p
            data-testid={`${prefix}-refill-stats`}
            className="mt-1 text-[11px] font-medium text-[var(--text-secondary)]"
          >
            {t('mobile.me.invite.refillStats', {
              earned: earnedTotal,
              used: usedTotal,
              available: availableCount,
            })}
          </p>
        ) : null}
      </div>
      {ready ? (
        <button
          type="button"
          data-testid={`${prefix}-claim-refill-open`}
          onClick={props.onOpenClaim}
          className="twin-button twin-button-primary twin-button-small shrink-0 rounded-full px-3.5"
        >
          {t('mobile.me.invite.refillAction')}
        </button>
      ) : props.onOpenInvite ? (
        <button
          type="button"
          data-testid={`${prefix}-open-invite`}
          onClick={props.onOpenInvite}
          className="twin-button twin-button-secondary twin-button-small shrink-0 rounded-full px-3"
        >
          {t('mobile.me.invite.refillGoInvite')}
        </button>
      ) : (
        <span className="shrink-0 text-xs text-[var(--text-secondary)]" data-testid={`${prefix}-refill-pending`}>
          {t('mobile.me.invite.refillPendingTag')}
        </span>
      )}
    </section>
  );
}

export function WeeklyRefillSheet(props: {
  open: boolean;
  onClose: () => void;
  weeklyGrant: { amountMilli: number; remainingMilli: number } | null | undefined;
  availableCount: number;
  claiming: boolean;
  onConfirm: () => void;
  testIdPrefix?: 'invite' | 'usage';
}): JSX.Element | null {
  if (!props.open) return null;
  const prefix = props.testIdPrefix ?? 'invite';
  const weeklyGrant = props.weeklyGrant;
  const noWeeklyGrant = !weeklyGrant || weeklyGrant.amountMilli <= 0;
  const weeklyAlreadyFull = Boolean(
    weeklyGrant && weeklyGrant.amountMilli > 0 && weeklyGrant.remainingMilli >= weeklyGrant.amountMilli,
  );
  const remainingCreditsAfter = Math.max(0, props.availableCount - 1);

  return (
    <BottomSheet title={t('mobile.me.invite.refillSheetTitle')} onClose={props.onClose}>
      <div className="space-y-3.5" data-testid={`${prefix}-refill-sheet`}>
        <div className="rounded-xl border border-[var(--border-color)] bg-[var(--bg-hover)] p-3.5 space-y-2">
          <div className="flex items-center justify-between text-xs text-[var(--text-secondary)]">
            <span>{t('mobile.me.invite.refillCurrentLabel')}</span>
            <span className="font-mono font-semibold text-[var(--text-primary)]">
              {weeklyGrant ? `${formatRefillMe(meFromMilli(weeklyGrant.remainingMilli))} ME` : '0 ME'}
            </span>
          </div>
          <div className="flex items-center justify-between text-sm font-bold text-[var(--text-primary)]">
            <span>{t('mobile.me.invite.refillAfterLabel')}</span>
            <span className="font-mono text-emerald-600">
              {weeklyGrant ? `${formatRefillMe(meFromMilli(weeklyGrant.amountMilli))} ME` : '0 ME'}
            </span>
          </div>
          <div className="flex items-center justify-between border-t border-[var(--border-color)] pt-2 text-xs text-[var(--text-secondary)]">
            <span>{t('mobile.me.invite.refillRemainingCreditsLabel')}</span>
            <span
              data-testid={`${prefix}-refill-remaining-credits`}
              className="font-mono font-semibold text-[var(--text-primary)]"
            >
              {t('mobile.me.invite.refillRemainingCreditsValue', { count: remainingCreditsAfter })}
            </span>
          </div>
        </div>

        <p className="text-xs text-[var(--text-secondary)]" data-testid={`${prefix}-refill-manual-note`}>
          {t('mobile.me.invite.refillManualRuleNote')}
        </p>

        {noWeeklyGrant ? (
          <p className="text-xs text-amber-600" data-testid={`${prefix}-refill-warning`}>
            {t('mobile.me.invite.refillNoGrant')}
          </p>
        ) : weeklyAlreadyFull ? (
          <p className="text-xs text-amber-600" data-testid={`${prefix}-refill-warning`}>
            {t('mobile.me.invite.refillAlreadyFull')}
          </p>
        ) : null}

        <div className="grid grid-cols-2 gap-2.5">
          <button
            type="button"
            onClick={props.onClose}
            className="twin-button twin-button-secondary"
          >
            {t('mobile.me.invite.refillLater')}
          </button>
          <button
            type="button"
            data-testid={`${prefix}-claim-refill-confirm`}
            disabled={props.claiming || noWeeklyGrant || weeklyAlreadyFull}
            onClick={props.onConfirm}
            className="twin-button twin-button-primary"
          >
            {t(props.claiming ? 'mobile.me.invite.refillClaiming' : 'mobile.me.invite.refillConfirm')}
          </button>
        </div>
      </div>
    </BottomSheet>
  );
}
