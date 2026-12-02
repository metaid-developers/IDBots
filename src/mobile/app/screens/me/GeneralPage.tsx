import { useEffect, useState } from 'react';
import { t } from '../../../i18n';
import type { MobileLanguage } from '../../../i18n';
import { useSettings } from '../../hooks/useSettings';
import {
  getMobileLocationCoordinator,
  type MobileLocationUiSnapshot,
} from '../../services/mobileLocation';
import { SecondaryPageShell } from './SecondaryPageShell';

function Segmented<T extends string>(props: {
  value: T;
  options: Array<{ value: T; labelKey: string }>;
  onChange: (value: T) => void;
  disabled?: boolean;
}): JSX.Element {
  return (
    <div className="twin-segmented">
      {props.options.map((option) => (
        <button
          key={option.value}
          type="button"
          disabled={props.disabled}
          aria-pressed={props.value === option.value}
          onClick={() => props.onChange(option.value)}
          className="twin-segment"
        >
          {t(option.labelKey)}
        </button>
      ))}
    </div>
  );
}

function formatPlaceSummary(snapshot: MobileLocationUiSnapshot): string {
  const place = snapshot.resolvedPlace;
  if (snapshot.enabled && snapshot.hasDeviceFix && place) {
    const parts = [place.region, place.city, place.district].filter(
      (part, index, list): part is string => Boolean(part) && list.indexOf(part) === index,
    );
    const label = parts.length > 0 ? parts.join(' · ') : place.country;
    if (label) {
      const sourceKey =
        snapshot.source === 'native'
          ? 'mobile.me.locationSourceNative'
          : 'mobile.me.locationSourceWeb';
      return `${label} (${t(sourceKey)})`;
    }
  }
  if (!snapshot.enabled) {
    return snapshot.hasIpFallback
      ? t('mobile.me.locationStatusDisabledWithIp')
      : t('mobile.me.locationStatusDisabled');
  }
  if (snapshot.permission === 'denied') {
    return snapshot.hasIpFallback
      ? t('mobile.me.locationStatusDeniedWithIp')
      : t('mobile.me.locationStatusDenied');
  }
  if (snapshot.hasIpFallback) {
    return t('mobile.me.locationStatusIpFallback');
  }
  return t('mobile.me.locationStatusPending');
}

/**
 * general secondary page (IA-PLAN v1 §4.8): language + theme + mobile
 * location access control.
 */
export function GeneralPage(props: { onBack: () => void }): JSX.Element {
  const { language, theme, saveState, changeLanguage, changeTheme } = useSettings();
  const [locationSnapshot, setLocationSnapshot] = useState<MobileLocationUiSnapshot>(() =>
    getMobileLocationCoordinator().getSnapshot(),
  );

  useEffect(() => {
    const coordinator = getMobileLocationCoordinator();
    const unsub = coordinator.subscribe(setLocationSnapshot);
    void coordinator.loadStatus();
    return unsub;
  }, []);

  const locationSummary = formatPlaceSummary(locationSnapshot);
  const errorKey =
    locationSnapshot.errorCode === 'denied'
      ? 'mobile.me.locationErrorDenied'
      : locationSnapshot.errorCode === 'timeout'
        ? 'mobile.me.locationErrorTimeout'
        : locationSnapshot.errorCode === 'unavailable'
          ? 'mobile.me.locationErrorUnavailable'
          : null;

  return (
    <SecondaryPageShell title={t('mobile.me.entry.general')} onBack={props.onBack} testId="me-page-general">
      <div className="twin-panel twin-panel-padded">
        <p className="mb-2 text-xs font-medium uppercase text-[var(--text-secondary)]">{t('mobile.me.languageLabel')}</p>
        <Segmented<MobileLanguage>
          value={language}
          options={[
            { value: 'zh', labelKey: 'mobile.me.languageZh' },
            { value: 'en', labelKey: 'mobile.me.languageEn' },
          ]}
          disabled={saveState.status === 'saving'}
          onChange={(value) => void changeLanguage(value)}
        />
        <p className="mb-2 mt-4 text-xs font-medium uppercase text-[var(--text-secondary)]">{t('mobile.me.themeLabel')}</p>
        <Segmented<'light' | 'dark' | 'system'>
          value={theme}
          options={[
            { value: 'light', labelKey: 'mobile.me.themeLight' },
            { value: 'dark', labelKey: 'mobile.me.themeDark' },
            { value: 'system', labelKey: 'mobile.me.themeSystem' },
          ]}
          disabled={saveState.status === 'saving'}
          onChange={(value) => void changeTheme(value)}
        />
        {saveState.status !== 'idle' ? (
          <p
            aria-live="polite"
            data-testid="general-save-state"
            className={`mt-2 text-xs ${saveState.status === 'error' ? 'text-red-600' : 'text-[var(--text-secondary)]'}`}
          >
            {t(`mobile.me.settings${saveState.status === 'saving' ? 'Saving' : saveState.status === 'saved' ? 'Saved' : 'SaveFailed'}`)}
          </p>
        ) : null}
      </div>

      <section className="twin-panel twin-panel-padded mt-3" data-testid="general-location-panel">
        <p className="mb-1 text-xs font-medium uppercase text-[var(--text-secondary)]">
          {t('mobile.me.locationLabel')}
        </p>
        <p className="mb-3 text-xs text-[var(--text-secondary)]">
          {t('mobile.me.locationDescription')}
        </p>
        <button
          type="button"
          role="switch"
          aria-checked={locationSnapshot.enabled}
          disabled={locationSnapshot.busy}
          data-testid="location-enabled-switch"
          className="twin-list-row"
          onClick={() => void getMobileLocationCoordinator().setEnabled(!locationSnapshot.enabled)}
        >
          <span>{t('mobile.me.locationEnableToggle')}</span>
          <span>{locationSnapshot.enabled ? '✓' : '—'}</span>
        </button>
        <p
          className="mt-2 text-xs text-[var(--text-secondary)]"
          data-testid="location-status-summary"
        >
          {locationSummary}
        </p>
        {locationSnapshot.enabled ? (
          <div className="mt-3 flex flex-wrap gap-2">
            {locationSnapshot.permission === 'denied' && locationSnapshot.canOpenSettings ? (
              <button
                type="button"
                disabled={locationSnapshot.busy}
                data-testid="location-open-settings"
                className="twin-button twin-button-secondary twin-button-full"
                onClick={() => void getMobileLocationCoordinator().openSystemSettings()}
              >
                {t('mobile.me.locationOpenSettings')}
              </button>
            ) : (
              <button
                type="button"
                disabled={locationSnapshot.busy}
                data-testid="location-refresh-button"
                className="twin-button twin-button-secondary twin-button-full"
                onClick={() => void getMobileLocationCoordinator().refreshNow()}
              >
                {locationSnapshot.busy
                  ? t('mobile.me.locationUpdating')
                  : locationSnapshot.permission === 'granted'
                    ? t('mobile.me.locationRefresh')
                    : t('mobile.me.locationAuthorize')}
              </button>
            )}
          </div>
        ) : null}
        {errorKey ? (
          <p role="alert" data-testid="location-error" className="mt-2 text-xs text-[var(--twin-danger)]">
            {t(errorKey)}
          </p>
        ) : null}
      </section>
    </SecondaryPageShell>
  );
}
