import { useCallback, useEffect, useState } from 'react';
import type { GatewayVersionMismatch } from '../../bridge/gatewayClient';
import { t } from '../../i18n';
import { getMe, logout } from '../../login/loginApi';
import { buildNodeAppUrl } from '../../login/sessionRecovery';

/**
 * Full-screen pages for the gateway terminal states (REQ-E-2 close codes +
 * CR-DESK-001 4014 desktop-offline). The shell renders these instead of the
 * normal tabs whenever the real gateway client enters the matching state; the
 * mock bridge never gets here.
 */

const PAGE_CLASS =
  'twin-page h-[100dvh] items-center justify-center gap-3 px-6 text-center';
const TITLE_CLASS = 'twin-title';
const BODY_CLASS = 'max-w-[320px] text-sm leading-relaxed text-[var(--text-secondary)]';
const ACTION_CLASS = 'twin-button twin-button-primary px-6';

/**
 * 4013 tenant-unavailable: the tenant process is gone (stopped/suspended).
 * Polls the control plane's getMe every 5 s and continues into the app as
 * soon as the tenant reports ready or degraded (C3: degraded still opens).
 */
export function TenantUnavailableScreen(props: { onSwitchNode?: () => void } = {}): JSX.Element {
  const [signingOut, setSigningOut] = useState(false);

  useEffect(() => {
    let cancelled = false;
    let navigated = false;
    const tick = async () => {
      try {
        const me = await getMe();
        if (cancelled || navigated) return;
        if (me.tenant && (me.tenant.status === 'ready' || me.tenant.status === 'degraded')) {
          navigated = true;
          window.location.assign('/app/');
        }
      } catch {
        // Transient poll failure: the next 5 s tick retries.
      }
    };
    void tick();
    const timer = window.setInterval(() => void tick(), 5_000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, []);

  const handleSwitch = () => {
    if (props.onSwitchNode) {
      props.onSwitchNode();
      return;
    }
    window.location.assign('/login?pick=1');
  };

  return (
    <div className={PAGE_CLASS} data-testid="gateway-tenant-unavailable">
      <h1 className={TITLE_CLASS}>{t('mobile.gateway.tenantUnavailableTitle')}</h1>
      <p className={BODY_CLASS}>{t('mobile.gateway.tenantUnavailableBody')}</p>
      <div className="mt-2 flex w-full max-w-[320px] flex-col gap-2">
        <button
          type="button"
          data-testid="gateway-tenant-unavailable-switch"
          onClick={handleSwitch}
          className={`${ACTION_CLASS} w-full`}
        >
          {t('mobile.gateway.desktopOfflineSwitch')}
        </button>
        <button
          type="button"
          data-testid="gateway-tenant-unavailable-logout"
          disabled={signingOut}
          onClick={() => {
            if (signingOut) return;
            setSigningOut(true);
            void exitTooManyDevices().finally(() => setSigningOut(false));
          }}
          className="twin-button twin-button-secondary w-full"
        >
          {t('mobile.gateway.tooManyDevicesAction')}
        </button>
      </div>
    </div>
  );
}

/**
 * 4014 desktop-offline (CR-DESK-001): the targeted Desktop IDBots tunnel is
 * not connected. Polls `GET /api/v1/me` every 5 s and automatically reconnects
 * as soon as the node reports `online === true`. Also lets the user check now
 * or switch to another device immediately.
 */
export function DesktopOfflineScreen(props: {
  nodeId?: string | null;
  nodeName?: string | null;
  onSwitchNode?: () => void;
}): JSX.Element {
  const [checking, setChecking] = useState(false);

  const checkOnline = useCallback(async () => {
    setChecking(true);
    try {
      const me = await getMe();
      const nodes = Array.isArray(me.nodes) ? me.nodes : [];
      const target = props.nodeId
        ? nodes.find((n) => n.id === props.nodeId)
        : nodes.find((n) => n.kind === 'desktop');
      if (target?.online) {
        window.location.assign(buildNodeAppUrl(target.id));
      }
    } catch {
      // Transient poll failure: next interval retries.
    } finally {
      setChecking(false);
    }
  }, [props.nodeId]);

  useEffect(() => {
    void checkOnline();
    const timer = window.setInterval(() => void checkOnline(), 5_000);
    return () => {
      window.clearInterval(timer);
    };
  }, [checkOnline]);

  const handleSwitch = () => {
    if (props.onSwitchNode) {
      props.onSwitchNode();
      return;
    }
    window.location.assign('/login?pick=1');
  };

  return (
    <div className={PAGE_CLASS} data-testid="gateway-desktop-offline">
      <h1 className={TITLE_CLASS}>{t('mobile.gateway.desktopOfflineTitle')}</h1>
      {props.nodeName ? (
        <p className="text-sm font-medium text-[var(--text-primary)]" data-testid="gateway-desktop-offline-name">
          {props.nodeName}
        </p>
      ) : null}
      <p className={BODY_CLASS}>{t('mobile.gateway.desktopOfflineBody')}</p>
      <div className="mt-1 w-full max-w-[320px] rounded-xl border border-[var(--border-color)] bg-[var(--bg-secondary)] p-3.5 text-left text-xs leading-relaxed text-[var(--text-secondary)]">
        <p className="mb-1.5 font-medium text-[var(--text-primary)]">
          {t('mobile.gateway.desktopOfflineChecklistTitle')}
        </p>
        <ul className="list-disc space-y-1 pl-4">
          <li>{t('mobile.gateway.desktopOfflineCheck1')}</li>
          <li>{t('mobile.gateway.desktopOfflineCheck2')}</li>
          <li>{t('mobile.gateway.desktopOfflineCheck3')}</li>
        </ul>
      </div>
      <div className="mt-2 flex w-full max-w-[320px] flex-col gap-2">
        <button
          type="button"
          data-testid="gateway-desktop-offline-retry"
          disabled={checking}
          onClick={() => void checkOnline()}
          className={`${ACTION_CLASS} w-full`}
        >
          {t(checking ? 'mobile.gateway.desktopOfflineChecking' : 'mobile.gateway.desktopOfflineCheckNow')}
        </button>
        <button
          type="button"
          data-testid="gateway-desktop-offline-switch"
          onClick={handleSwitch}
          className="twin-button twin-button-secondary w-full"
        >
          {t('mobile.gateway.desktopOfflineSwitch')}
        </button>
      </div>
    </div>
  );
}

/**
 * 4009 exit path: signs this device out of the control plane and lands on
 * the login page. The gateway client exposes no logout/session action (C2
 * is a transport; session lifetime lives in the HTTP control plane), so
 * this mirrors AccountPage's doLogout: `loginApi.logout()` followed by a
 * hard navigate to `/login`, where the session state is re-derived from
 * `getMe`. A failed logout still navigates — from a terminal gateway screen
 * the login page is the only useful destination.
 */
export async function exitTooManyDevices(
  deps: { doLogout?: () => Promise<unknown>; navigate?: (url: string) => void } = {},
): Promise<void> {
  const doLogout = deps.doLogout ?? logout;
  const navigate = deps.navigate ?? ((url: string) => window.location.assign(url));
  try {
    await doLogout();
  } catch {
    // Control-plane unreachable/5xx: leaving the dead-end screen matters
    // more than a perfectly cleared cookie; /login re-derives the truth.
  } finally {
    navigate('/login');
  }
}

/** 4009 too-many-devices: a fourth socket was rejected by the gateway. */
export function TooManyDevicesScreen(): JSX.Element {
  const [busy, setBusy] = useState(false);
  return (
    <div className={PAGE_CLASS} data-testid="gateway-too-many-devices">
      <h1 className={TITLE_CLASS}>{t('mobile.gateway.tooManyDevicesTitle')}</h1>
      <p className={BODY_CLASS}>{t('mobile.gateway.tooManyDevicesBody')}</p>
      <button
        type="button"
        data-testid="gateway-too-many-devices-exit"
        disabled={busy}
        onClick={() => {
          if (busy) return;
          setBusy(true);
          void exitTooManyDevices().finally(() => setBusy(false));
        }}
        className={ACTION_CLASS}
      >
        {t('mobile.gateway.tooManyDevicesAction')}
      </button>
    </div>
  );
}

/** Welcome contract-major guard: this app build cannot talk to the server. */
export function VersionMismatchScreen(props: { mismatch: GatewayVersionMismatch | null }): JSX.Element {
  const expected = props.mismatch?.expected ?? '?';
  const actual = props.mismatch?.actual ?? '?';
  return (
    <div className={PAGE_CLASS} data-testid="gateway-version-mismatch">
      <h1 className={TITLE_CLASS}>{t('mobile.gateway.versionMismatchTitle')}</h1>
      <p className={BODY_CLASS}>
        {t('mobile.gateway.versionMismatchBody', { expected: `${expected}.x`, actual })}
      </p>
    </div>
  );
}
