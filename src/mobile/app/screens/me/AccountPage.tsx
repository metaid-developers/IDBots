import { useState } from 'react';
import { t } from '../../../i18n';
import { logout, requestAccountDeletion, type NodeSummary } from '../../../login/loginApi';
import { BottomSheet } from '../../components/BottomSheet';
import { SecondaryPageShell } from './SecondaryPageShell';
import { createPushDeviceApi, unregisterCurrentInstallation } from '../../../native/pushNotifications';
import { getNativeAdapter } from '../../../native/nativeAdapter';

/**
 * account secondary page (IA-PLAN v1 §4.9): logout + account deletion only.
 * Deliberately NO mnemonic/import/chain-backup entries (IA-PLAN §3.1:
 * mobile is a thin tenant client; scope OUT for this cycle).
 */
export function AccountPage(props: {
  onBack: () => void;
  isDesktopNode?: boolean;
  nodes?: NodeSummary[];
  onOpenNodeSwitcher?: () => void;
}): JSX.Element {
  const isDesktop = props.isDesktopNode === true;
  const desktopCount = (props.nodes ?? []).filter((n) => n.kind === 'desktop').length;
  const showDevicesRow = Boolean(props.onOpenNodeSwitcher && (isDesktop || desktopCount > 0));
  const [sheet, setSheet] = useState<'logout' | 'delete' | null>(null);
  const [reason, setReason] = useState('');
  const [confirmText, setConfirmText] = useState('');
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const doLogout = async () => {
    setBusy(true);
    setActionError(null);
    try {
      if (getNativeAdapter().getCapabilities().pushNotifications) {
        try {
          await unregisterCurrentInstallation(createPushDeviceApi(), window);
        } catch {
          // Best-effort push unregister: never block signing out.
        }
      }
      await logout();
      window.location.assign('/login');
    } catch {
      setActionError(t('mobile.me.logoutFailed'));
    } finally {
      setBusy(false);
    }
  };

  const doDelete = async () => {
    setBusy(true);
    setActionError(null);
    try {
      await requestAccountDeletion(reason.trim() || undefined);
      setDone(true);
      if (getNativeAdapter().getCapabilities().pushNotifications) {
        try {
          await unregisterCurrentInstallation(createPushDeviceApi(), window);
        } catch {
          // Best-effort push unregister after deletion request succeeds.
        }
      }
      try {
        await logout();
      } catch {
        // Best-effort session clear so /login does not bounce back into a deleted account.
      }
      setTimeout(() => window.location.assign('/login'), 1200);
    } catch {
      setActionError(t('mobile.me.deleteFailed'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <SecondaryPageShell title={t('mobile.me.entry.account')} onBack={props.onBack} testId="me-page-account">
      {showDevicesRow ? (
        <div className="twin-panel twin-panel-padded mb-3" data-testid="account-devices-panel">
          <button
            type="button"
            data-testid="account-manage-devices"
            onClick={props.onOpenNodeSwitcher}
            className="twin-list-row justify-between"
          >
            <span>{t('mobile.nodes.linkedDevicesTitle')}</span>
            <span className="text-xs text-[var(--text-secondary)]">
              {t('mobile.nodes.linkedDevicesManage')}
            </span>
          </button>
        </div>
      ) : null}
      <div className="twin-panel twin-panel-padded">
        <button
          type="button"
          data-testid="account-logout"
          onClick={() => {
            setActionError(null);
            setSheet('logout');
          }}
          className="twin-list-row"
        >
          {t('mobile.me.logout')}
        </button>
        {!isDesktop ? (
          <button
            type="button"
            data-testid="account-delete"
            onClick={() => {
              setDone(false);
              setActionError(null);
              setReason('');
              setConfirmText('');
              setSheet('delete');
            }}
            className="twin-list-row text-[var(--twin-danger)]"
          >
            {t('mobile.me.deleteAccount')}
          </button>
        ) : null}
      </div>

      {sheet === 'logout' ? (
        <BottomSheet title={t('mobile.me.logoutTitle')} onClose={() => setSheet(null)}>
          <p className="mb-4 text-sm text-[var(--text-secondary)]">{t('mobile.me.logoutBody')}</p>
          {actionError ? (
            <p
              role="alert"
              data-testid="account-logout-error"
              className="mb-3 text-sm text-[var(--twin-danger)]"
            >
              {actionError}
            </p>
          ) : null}
          <div className="flex gap-3">
            <button
              type="button"
              onClick={() => setSheet(null)}
              className="twin-button twin-button-secondary flex-1"
            >
              {t('mobile.me.botCancel')}
            </button>
            <button
              type="button"
              onClick={() => void doLogout()}
              disabled={busy}
              className="twin-button twin-button-primary flex-1"
            >
              {t('mobile.me.logoutConfirm')}
            </button>
          </div>
        </BottomSheet>
      ) : null}
      {sheet === 'delete' ? (
        <BottomSheet title={t('mobile.me.deleteTitle')} onClose={() => setSheet(null)}>
          <AccountDeleteSheet
            busy={busy}
            done={done}
            error={actionError}
            reason={reason}
            confirmText={confirmText}
            onReasonChange={setReason}
            onConfirmTextChange={setConfirmText}
            onCancel={() => setSheet(null)}
            onConfirm={() => void doDelete()}
          />
        </BottomSheet>
      ) : null}
    </SecondaryPageShell>
  );
}

/**
 * Presentational body of the delete-account confirmation sheet, factored out
 * so the SSR-only test stack can pin both states of the typed-confirmation
 * gate (repo has no jsdom; see tests/mobileMeIa.test.tsx).
 *
 * Gate: the confirm button stays disabled until the typed text equals the
 * prompt-shown phrase exactly (zh word for delete, en "DELETE"). The reason
 * field and the deletion request call sequence are unchanged — the gate only
 * delays the button, never alters what is submitted.
 */
export function AccountDeleteSheet(props: {
  busy: boolean;
  done: boolean;
  error?: string | null;
  reason: string;
  confirmText: string;
  onReasonChange: (value: string) => void;
  onConfirmTextChange: (value: string) => void;
  onCancel: () => void;
  onConfirm: () => void;
}): JSX.Element {
  const phrase = t('mobile.me.deleteConfirmPhrase');
  // Empty phrase (missing copy) must fail CLOSED, never silently unlock.
  const gateSatisfied = phrase.length > 0 && props.confirmText === phrase;

  if (props.done) {
    return (
      <p className="min-h-[44px] py-3 text-center text-sm font-medium text-emerald-600">
        {t('mobile.me.deleteDone')}
      </p>
    );
  }
  return (
    <div className="flex flex-col gap-3">
      <p className="text-sm text-[var(--text-secondary)]">{t('mobile.me.deleteBody')}</p>
      <div>
        <p
          data-testid="account-delete-confirm-prompt"
          className="mb-2 text-sm font-medium text-[var(--text-primary)]"
        >
          {t('mobile.me.deleteConfirmPrompt', { phrase })}
        </p>
        <input
          value={props.confirmText}
          onChange={(event) => props.onConfirmTextChange(event.target.value)}
          placeholder={phrase}
          data-testid="account-delete-confirm-input"
          data-confirm-phrase={phrase}
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          className="twin-input"
        />
      </div>
      <input
        value={props.reason}
        onChange={(event) => props.onReasonChange(event.target.value)}
        placeholder={t('mobile.me.deleteReasonPlaceholder')}
        className="twin-input"
      />
      {props.error ? (
        <p
          role="alert"
          data-testid="account-delete-error"
          className="text-sm text-[var(--twin-danger)]"
        >
          {props.error}
        </p>
      ) : null}
      <div className="flex gap-3">
        <button
          type="button"
          onClick={props.onCancel}
          className="twin-button twin-button-secondary flex-1"
        >
          {t('mobile.me.botCancel')}
        </button>
        <button
          type="button"
          data-testid="account-delete-confirm"
          onClick={props.onConfirm}
          disabled={props.busy || !gateSatisfied}
          className="twin-button twin-button-danger flex-1"
        >
          {t('mobile.me.deleteConfirm')}
        </button>
      </div>
    </div>
  );
}
