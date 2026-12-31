import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowPathIcon,
  CheckIcon,
  DevicePhoneMobileIcon,
  ExclamationTriangleIcon,
  FolderPlusIcon,
  PencilIcon,
  ShieldCheckIcon,
  TrashIcon,
  XMarkIcon,
} from '@heroicons/react/24/outline';
import { i18nService } from '../../services/i18n';
import {
  CAPTCHA_ANSWER_LENGTH,
  describeRemoteAccessError,
  sanitizeCaptchaAnswer,
  type RemoteAccessErrorKind,
} from './remoteAccessErrors';
import type { DesktopRemoteStatus } from '../../types/electron';

const STATUS_BADGE_STYLE: Record<DesktopRemoteStatus['state'], { dot: string; badge: string }> = {
  online: {
    dot: 'bg-emerald-500',
    badge: 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300 border-emerald-500/25',
  },
  connecting: {
    dot: 'bg-amber-500 animate-pulse',
    badge: 'bg-amber-500/12 text-amber-700 dark:text-amber-300 border-amber-500/25',
  },
  reconnecting: {
    dot: 'bg-amber-500 animate-pulse',
    badge: 'bg-amber-500/12 text-amber-700 dark:text-amber-300 border-amber-500/25',
  },
  paused: {
    dot: 'bg-slate-400',
    badge: 'bg-slate-500/10 text-slate-600 dark:text-slate-300 border-slate-500/20',
  },
  auth_revoked: {
    dot: 'bg-rose-500',
    badge: 'bg-rose-500/12 text-rose-700 dark:text-rose-300 border-rose-500/25',
  },
  error: {
    dot: 'bg-rose-500',
    badge: 'bg-rose-500/12 text-rose-700 dark:text-rose-300 border-rose-500/25',
  },
  unbound: {
    dot: 'bg-slate-400',
    badge: 'bg-slate-500/10 text-slate-600 dark:text-slate-300 border-slate-500/20',
  },
};

function statusLabelFor(status: DesktopRemoteStatus): string {
  switch (status.state) {
    case 'online':
      if (status.connectedMobileClients > 0) {
        return i18nService
          .t('remoteAccessStatusOnlineClients')
          .replace('{n}', String(status.connectedMobileClients));
      }
      return i18nService.t('remoteAccessStatusOnline');
    case 'connecting':
      return i18nService.t('remoteAccessStatusConnecting');
    case 'reconnecting':
      return i18nService.t('remoteAccessStatusReconnecting');
    case 'paused':
      return i18nService.t('remoteAccessStatusPaused');
    case 'auth_revoked':
      return i18nService.t('remoteAccessStatusRevoked');
    case 'error':
      return i18nService.t('remoteAccessStatusError');
    default:
      return i18nService.t('remoteAccessStatusUnbound');
  }
}

const RemoteAccessSettings: React.FC = () => {
  const [status, setStatus] = useState<DesktopRemoteStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [errorDetail, setErrorDetail] = useState<string | null>(null);
  const [noticeMessage, setNoticeMessage] = useState<string | null>(null);

  // SMS binding form state
  const [phone, setPhone] = useState('');
  const [smsCode, setSmsCode] = useState('');
  const [bindDeviceName, setBindDeviceName] = useState('');
  const [sendingSms, setSendingSms] = useState(false);
  const [verifyingSms, setVerifyingSms] = useState(false);
  const [smsCooldownSec, setSmsCooldownSec] = useState(0);

  // Human verification (graphical captcha) shown in a focused modal before an SMS code is sent
  const [captchaChallenge, setCaptchaChallenge] = useState<{
    challengeId: string;
    imageDataUrl: string;
    expiresInSec: number;
  } | null>(null);
  const [captchaAnswer, setCaptchaAnswer] = useState('');
  const [captchaComposing, setCaptchaComposing] = useState(false);
  const [loadingCaptcha, setLoadingCaptcha] = useState(false);
  const captchaInputRef = useRef<HTMLInputElement | null>(null);
  const smsCodeInputRef = useRef<HTMLInputElement | null>(null);

  // Inline rename state
  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState('');
  const [savingName, setSavingName] = useState(false);

  // Unbind inline confirmation (window.confirm is a no-op in Electron)
  const [confirmingUnbind, setConfirmingUnbind] = useState(false);
  const [unbinding, setUnbinding] = useState(false);

  // Advanced control plane origin setting (unbound only)
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [originDraft, setOriginDraft] = useState('');
  const [savingOrigin, setSavingOrigin] = useState(false);

  const [busyAction, setBusyAction] = useState(false);
  const initializedNameRef = useRef(false);

  const clearError = () => {
    setErrorMessage(null);
    setErrorDetail(null);
  };

  /** Raw upstream/local message for non-binding actions (no friendly mapping). */
  const showActionError = (message?: string | null, fallbackKey = 'remoteAccessActionFailed') => {
    const trimmed = typeof message === 'string' ? message.trim() : '';
    setErrorMessage(trimmed || i18nService.t(fallbackKey));
    setErrorDetail(null);
  };

  /**
   * Binding failures: show localized, actionable copy and keep the raw
   * control-plane sentence as a muted technical detail (never as the headline).
   */
  const applyRemoteError = (
    kind: RemoteAccessErrorKind,
    code?: string | null,
    message?: string | null,
  ) => {
    const copy = describeRemoteAccessError(kind, code, message);
    setErrorMessage(i18nService.t(copy.key));
    setErrorDetail(copy.detail);
  };

  const applyStatus = useCallback((next: DesktopRemoteStatus) => {
    setStatus(next);
    if (!initializedNameRef.current) {
      initializedNameRef.current = true;
      setBindDeviceName(next.deviceName || '');
      setOriginDraft(next.controlPlaneOrigin || '');
    }
  }, []);

  useEffect(() => {
    let active = true;
    const api = window.electron?.remoteAccess;
    if (!api) {
      setLoading(false);
      return;
    }

    api.getStatus()
      .then((res) => {
        if (!active) return;
        if (res.success && res.status) {
          applyStatus(res.status);
        } else if (res.error) {
          showActionError(res.error);
        }
      })
      .catch((err) => {
        if (!active) return;
        showActionError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    const unsubscribe = api.onStatusChanged((next) => {
      if (!active) return;
      applyStatus(next);
    });

    return () => {
      active = false;
      unsubscribe();
    };
  }, [applyStatus]);

  useEffect(() => {
    if (smsCooldownSec <= 0) return;
    const timer = setInterval(() => {
      setSmsCooldownSec((prev) => (prev <= 1 ? 0 : prev - 1));
    }, 1000);
    return () => clearInterval(timer);
  }, [smsCooldownSec]);

  useEffect(() => {
    if (!captchaChallenge || loadingCaptcha || sendingSms) return;
    const frame = window.requestAnimationFrame(() => {
      captchaInputRef.current?.focus({ preventScroll: true });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [captchaChallenge, loadingCaptcha, sendingSms]);

  const requestCaptcha = async (
    trimmedPhone: string,
    options?: { keepError?: boolean },
  ): Promise<boolean> => {
    setLoadingCaptcha(true);
    try {
      const res = await window.electron.remoteAccess.requestBindSmsCaptcha(trimmedPhone);
      if (!res.success || !res.challenge) {
        setCaptchaChallenge(null);
        setCaptchaAnswer('');
        setCaptchaComposing(false);
        if (!options?.keepError) {
          applyRemoteError('send', res.code, res.error);
        }
        return false;
      }
      setCaptchaChallenge(res.challenge);
      setCaptchaAnswer('');
      setCaptchaComposing(false);
      return true;
    } catch (err) {
      setCaptchaChallenge(null);
      setCaptchaAnswer('');
      setCaptchaComposing(false);
      if (!options?.keepError) {
        showActionError(err instanceof Error ? err.message : String(err));
      }
      return false;
    } finally {
      setLoadingCaptcha(false);
    }
  };

  const handleRequestCaptcha = async () => {
    const trimmed = phone.trim();
    if (!trimmed || loadingCaptcha || sendingSms || smsCooldownSec > 0 || captchaChallenge) return;
    clearError();
    setNoticeMessage(null);
    await requestCaptcha(trimmed);
  };

  const handleRefreshCaptcha = async () => {
    const trimmed = phone.trim();
    if (!trimmed || loadingCaptcha || sendingSms) return;
    clearError();
    await requestCaptcha(trimmed);
  };

  const handleSubmitCaptcha = async () => {
    const trimmedPhone = phone.trim();
    const trimmedAnswer = sanitizeCaptchaAnswer(captchaAnswer);
    if (
      !captchaChallenge
      || !trimmedPhone
      || trimmedAnswer.length < CAPTCHA_ANSWER_LENGTH
      || sendingSms
      || loadingCaptcha
    ) {
      return;
    }
    clearError();
    setNoticeMessage(null);
    setSendingSms(true);
    try {
      const res = await window.electron.remoteAccess.sendBindSms(trimmedPhone, {
        challengeId: captchaChallenge.challengeId,
        captchaAnswer: trimmedAnswer,
      });
      if (!res.success) {
        applyRemoteError('send', res.code, res.error);
        const failure = `${res.code ?? ''} ${res.error ?? ''}`.toUpperCase();
        if (
          failure.includes('HUMAN_VERIFICATION_INVALID')
          || failure.includes('HUMAN_VERIFICATION_EXPIRED')
          || failure.includes('HUMAN_VERIFICATION_ATTEMPTS_EXCEEDED')
          || failure.includes('HUMAN_VERIFICATION_REQUIRED')
        ) {
          // The challenge was consumed or locked: fetch a fresh image so the
          // user can retry immediately while keeping the error copy visible.
          await requestCaptcha(trimmedPhone, { keepError: true });
        } else {
          // Non-captcha send failure (e.g. rate limit or upstream SMS error):
          // the one-time challenge has already been consumed on the server, so
          // close the modal and surface the error on the main binding card.
          setCaptchaChallenge(null);
          setCaptchaAnswer('');
          setCaptchaComposing(false);
        }
      } else {
        setCaptchaChallenge(null);
        setCaptchaAnswer('');
        setCaptchaComposing(false);
        setSmsCooldownSec(res.resendAfterSec ?? 60);
        setNoticeMessage(i18nService.t('remoteAccessSmsSentNotice'));
        window.requestAnimationFrame(() => {
          smsCodeInputRef.current?.focus({ preventScroll: true });
        });
      }
    } catch (err) {
      setCaptchaChallenge(null);
      setCaptchaAnswer('');
      setCaptchaComposing(false);
      showActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setSendingSms(false);
    }
  };

  const handleCancelCaptcha = () => {
    if (sendingSms || loadingCaptcha) return;
    setCaptchaChallenge(null);
    setCaptchaAnswer('');
    setCaptchaComposing(false);
    clearError();
  };

  const handleVerifyBind = async () => {
    if (!phone.trim() || !smsCode.trim() || verifyingSms) return;
    clearError();
    setNoticeMessage(null);
    setVerifyingSms(true);
    try {
      const res = await window.electron.remoteAccess.verifyBindSms({
        phone: phone.trim(),
        code: smsCode.trim(),
        deviceName: bindDeviceName.trim() || undefined,
      });
      if (!res.success) {
        applyRemoteError('verify', res.code, res.error);
      } else {
        if (res.status) setStatus(res.status);
        setSmsCode('');
        setNoticeMessage(i18nService.t('remoteAccessBindSuccess'));
      }
    } catch (err) {
      showActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setVerifyingSms(false);
    }
  };

  const handleToggleEnabled = async () => {
    if (!status || busyAction) return;
    clearError();
    setNoticeMessage(null);
    setBusyAction(true);
    try {
      const res = await window.electron.remoteAccess.setEnabled(!status.enabled);
      if (!res.success) {
        showActionError(res.error);
      } else if (res.status) {
        setStatus(res.status);
      }
    } finally {
      setBusyAction(false);
    }
  };

  const handleReconnect = async () => {
    if (busyAction) return;
    clearError();
    setBusyAction(true);
    try {
      const res = await window.electron.remoteAccess.reconnectNow();
      if (!res.success) {
        showActionError(res.error);
      } else if (res.status) {
        setStatus(res.status);
      }
    } finally {
      setBusyAction(false);
    }
  };

  const handleSaveDeviceName = async () => {
    const trimmed = nameDraft.trim();
    if (!trimmed || savingName) return;
    clearError();
    setSavingName(true);
    try {
      const res = await window.electron.remoteAccess.renameDevice(trimmed);
      if (!res.success) {
        showActionError(res.error);
      } else {
        if (res.status) setStatus(res.status);
        setEditingName(false);
      }
    } finally {
      setSavingName(false);
    }
  };

  const handleUnbind = async () => {
    if (unbinding) return;
    clearError();
    setNoticeMessage(null);
    setUnbinding(true);
    try {
      const res = await window.electron.remoteAccess.unbind();
      if (!res.success) {
        showActionError(res.error);
      } else {
        if (res.status) {
          setStatus(res.status);
          setOriginDraft(res.status.controlPlaneOrigin);
        }
        setConfirmingUnbind(false);
        setNoticeMessage(i18nService.t('remoteAccessUnboundNotice'));
      }
    } finally {
      setUnbinding(false);
    }
  };

  const handleTogglePreventSleep = async () => {
    if (!status || busyAction) return;
    clearError();
    setBusyAction(true);
    try {
      const res = await window.electron.remoteAccess.setPreventSleep(!status.preventSleep);
      if (!res.success) {
        showActionError(res.error);
      } else if (res.status) {
        setStatus(res.status);
      }
    } finally {
      setBusyAction(false);
    }
  };

  const handleAddAllowedDir = async () => {
    clearError();
    setNoticeMessage(null);
    try {
      const picked = await window.electron.dialog.selectDirectory();
      if (!picked?.success || !picked.path) return;
      const res = await window.electron.remoteAccess.addAllowedDir(picked.path);
      if (!res.success) {
        showActionError(res.error, 'remoteAccessAddDirFailed');
      } else if (res.status) {
        setStatus(res.status);
      }
    } catch (err) {
      showActionError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleRemoveAllowedDir = async (dirPath: string) => {
    clearError();
    try {
      const res = await window.electron.remoteAccess.removeAllowedDir(dirPath);
      if (!res.success) {
        showActionError(res.error);
      } else if (res.status) {
        setStatus(res.status);
      }
    } catch (err) {
      showActionError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSaveOrigin = async () => {
    if (savingOrigin) return;
    clearError();
    setNoticeMessage(null);
    setSavingOrigin(true);
    try {
      const res = await window.electron.remoteAccess.setControlPlaneOrigin(originDraft.trim());
      if (!res.success) {
        showActionError(res.error);
      } else if (res.status) {
        setStatus(res.status);
        setOriginDraft(res.status.controlPlaneOrigin);
        setNoticeMessage(i18nService.t('remoteAccessOriginSaved'));
      }
    } finally {
      setSavingOrigin(false);
    }
  };

  if (loading) {
    return (
      <div className="py-10 text-center text-sm text-claude-textSecondary dark:text-claude-darkTextSecondary">
        {i18nService.t('loading')}
      </div>
    );
  }

  if (!status) {
    return (
      <div className="rounded-xl border border-claude-border dark:border-claude-darkBorder bg-claude-surface dark:bg-claude-darkSurface p-6 text-sm text-claude-textSecondary dark:text-claude-darkTextSecondary">
        {errorMessage || i18nService.t('remoteAccessUnavailable')}
      </div>
    );
  }

  const badgeStyle = STATUS_BADGE_STYLE[status.state] ?? STATUS_BADGE_STYLE.unbound;
  const showBindForm = !status.bound || status.state === 'auth_revoked';

  return (
    <div className="space-y-5 max-w-2xl pb-6">
      {/* Header + Live Status Card */}
      <div className="rounded-xl border border-claude-border dark:border-claude-darkBorder bg-claude-surface dark:bg-claude-darkSurface p-5 space-y-4">
        <div className="flex items-start justify-between gap-4">
          <div className="flex items-start gap-3">
            <div className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-claude-accent/12 text-claude-accent">
              <DevicePhoneMobileIcon className="h-5 w-5" />
            </div>
            <div>
              <h3 className="text-base font-semibold text-claude-text dark:text-claude-darkText">
                {i18nService.t('remoteAccessTitle')}
              </h3>
              <p className="mt-0.5 text-xs leading-relaxed text-claude-textSecondary dark:text-claude-darkTextSecondary">
                {i18nService.t('remoteAccessDescription')}
              </p>
            </div>
          </div>

          <span className={`inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium ${badgeStyle.badge}`}>
            <span className={`h-2 w-2 rounded-full ${badgeStyle.dot}`} />
            {statusLabelFor(status)}
          </span>
        </div>

        {/* Keychain unavailable warning (fail-closed) */}
        {!status.encryptionAvailable && (
          <div className="flex items-start gap-2.5 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3.5 py-2.5 text-xs text-amber-800 dark:text-amber-200">
            <ExclamationTriangleIcon className="mt-0.5 h-4 w-4 shrink-0" />
            <span>{i18nService.t('remoteAccessKeychainUnavailable')}</span>
          </div>
        )}

        {/* Transient errors / notices (captcha errors render inside the captcha modal while it is open) */}
        {!captchaChallenge && (errorMessage || status.lastError) && (
          <div className="flex items-start justify-between gap-2 rounded-lg border border-rose-500/30 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-700 dark:text-rose-200">
            <div className="min-w-0 space-y-1">
              <p className="leading-relaxed">{errorMessage || status.lastError}</p>
              {errorDetail && (
                <p
                  className="break-words font-mono text-[11px] opacity-70"
                  data-testid="remote-access-error-detail"
                >
                  {i18nService.t('remoteAccessErrDetailLabel')}: {errorDetail}
                </p>
              )}
            </div>
            {errorMessage && (
              <button
                type="button"
                onClick={clearError}
                className="shrink-0 opacity-70 hover:opacity-100"
                aria-label="Dismiss"
              >
                <XMarkIcon className="h-4 w-4" />
              </button>
            )}
          </div>
        )}
        {noticeMessage && (
          <div className="flex items-start justify-between gap-2 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3.5 py-2.5 text-xs text-emerald-700 dark:text-emerald-200">
            <span>{noticeMessage}</span>
            <button
              type="button"
              onClick={() => setNoticeMessage(null)}
              className="shrink-0 opacity-70 hover:opacity-100"
              aria-label="Dismiss"
            >
              <XMarkIcon className="h-4 w-4" />
            </button>
          </div>
        )}

        {/* Bound summary controls */}
        {status.bound && (
          <div className="space-y-3 pt-1 border-t border-claude-border/60 dark:border-claude-darkBorder/60">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs pt-2">
              <div className="rounded-lg bg-claude-bg/60 dark:bg-claude-darkBg/60 px-3 py-2.5">
                <div className="text-claude-textSecondary dark:text-claude-darkTextSecondary">
                  {i18nService.t('remoteAccessBoundPhone')}
                </div>
                <div className="mt-1 font-medium text-claude-text dark:text-claude-darkText">
                  {status.phoneMasked || '—'}
                </div>
              </div>

              <div className="rounded-lg bg-claude-bg/60 dark:bg-claude-darkBg/60 px-3 py-2.5">
                <div className="flex items-center justify-between text-claude-textSecondary dark:text-claude-darkTextSecondary">
                  <span>{i18nService.t('remoteAccessDeviceName')}</span>
                  {!editingName && (
                    <button
                      type="button"
                      onClick={() => {
                        setNameDraft(status.deviceName);
                        setEditingName(true);
                      }}
                      className="inline-flex items-center gap-1 text-[11px] text-claude-accent hover:underline"
                    >
                      <PencilIcon className="h-3 w-3" />
                      {i18nService.t('edit')}
                    </button>
                  )}
                </div>
                {editingName ? (
                  <div className="mt-1 flex items-center gap-1.5">
                    <input
                      type="text"
                      value={nameDraft}
                      maxLength={64}
                      onChange={(e) => setNameDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          e.stopPropagation();
                          void handleSaveDeviceName();
                        } else if (e.key === 'Escape') {
                          e.preventDefault();
                          e.stopPropagation();
                          setEditingName(false);
                        }
                      }}
                      className="w-full rounded-md border border-claude-border dark:border-claude-darkBorder bg-claude-surface dark:bg-claude-darkSurface px-2 py-1 text-xs text-claude-text dark:text-claude-darkText focus:outline-none focus:ring-1 focus:ring-claude-accent"
                    />
                    <button
                      type="button"
                      disabled={savingName || !nameDraft.trim()}
                      onClick={() => void handleSaveDeviceName()}
                      className="rounded-md bg-claude-accent p-1 text-claude-accentInk disabled:opacity-50"
                    >
                      <CheckIcon className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => setEditingName(false)}
                      className="rounded-md border border-claude-border dark:border-claude-darkBorder p-1 text-claude-textSecondary"
                    >
                      <XMarkIcon className="h-3.5 w-3.5" />
                    </button>
                  </div>
                ) : (
                  <div className="mt-1 font-medium text-claude-text dark:text-claude-darkText truncate">
                    {status.deviceName}
                  </div>
                )}
              </div>
            </div>

            {/* Enable switch + actions */}
            <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
              <label className="flex items-center gap-2.5 cursor-pointer select-none">
                <button
                  type="button"
                  role="switch"
                  aria-checked={status.enabled}
                  disabled={busyAction || status.state === 'auth_revoked'}
                  onClick={() => void handleToggleEnabled()}
                  className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors disabled:opacity-50 ${
                    status.enabled ? 'bg-claude-accent' : 'bg-slate-300 dark:bg-slate-600'
                  }`}
                >
                  <span
                    className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white shadow transition-transform ${
                      status.enabled ? 'translate-x-4.5' : 'translate-x-1'
                    }`}
                  />
                </button>
                <span className="text-sm font-medium text-claude-text dark:text-claude-darkText">
                  {i18nService.t('remoteAccessEnableToggle')}
                </span>
              </label>

              <div className="flex items-center gap-2">
                {status.enabled && status.state !== 'online' && status.state !== 'auth_revoked' && (
                  <button
                    type="button"
                    disabled={busyAction}
                    onClick={() => void handleReconnect()}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-claude-border dark:border-claude-darkBorder px-3 py-1.5 text-xs font-medium text-claude-text dark:text-claude-darkText hover:bg-claude-surfaceHover dark:hover:bg-claude-darkSurfaceHover disabled:opacity-50"
                  >
                    <ArrowPathIcon className="h-3.5 w-3.5" />
                    {i18nService.t('remoteAccessReconnect')}
                  </button>
                )}

                {!confirmingUnbind ? (
                  <button
                    type="button"
                    onClick={() => setConfirmingUnbind(true)}
                    className="rounded-lg border border-rose-500/35 px-3 py-1.5 text-xs font-medium text-rose-600 dark:text-rose-300 hover:bg-rose-500/10"
                  >
                    {i18nService.t('remoteAccessUnbind')}
                  </button>
                ) : (
                  <div className="flex items-center gap-1.5 rounded-lg border border-rose-500/40 bg-rose-500/10 px-2.5 py-1 text-xs">
                    <span className="text-rose-700 dark:text-rose-200">
                      {i18nService.t('remoteAccessUnbindConfirm')}
                    </span>
                    <button
                      type="button"
                      disabled={unbinding}
                      onClick={() => void handleUnbind()}
                      className="rounded bg-rose-600 px-2 py-0.5 text-white hover:bg-rose-700 disabled:opacity-50"
                    >
                      {i18nService.t('confirm')}
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmingUnbind(false)}
                      className="rounded px-1.5 py-0.5 text-claude-textSecondary hover:underline"
                    >
                      {i18nService.t('cancel')}
                    </button>
                  </div>
                )}
              </div>
            </div>
          </div>
        )}

        {/* SMS Binding Section (unbound or revoked).
            NOTE: Settings.tsx wraps all tab content in an outer <form onSubmit={handleSubmit}>
            whose submit handler saves and closes the entire Settings modal. Never nest a
            <form> or use type="submit" here, and always preventDefault on Enter in inputs. */}
        {showBindForm && (
          <div className="space-y-3 pt-3 border-t border-claude-border/60 dark:border-claude-darkBorder/60">
            <p className="text-xs text-claude-textSecondary dark:text-claude-darkTextSecondary">
              {i18nService.t('remoteAccessBindHint')}
            </p>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-medium text-claude-textSecondary dark:text-claude-darkTextSecondary mb-1">
                  {i18nService.t('remoteAccessPhoneLabel')}
                </label>
                <div className="flex gap-2">
                  <input
                    type="tel"
                    value={phone}
                    onChange={(e) => {
                      setPhone(e.target.value);
                      if (captchaChallenge) {
                        setCaptchaChallenge(null);
                        setCaptchaAnswer('');
                        setCaptchaComposing(false);
                      }
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        e.stopPropagation();
                        if (smsCode.trim()) {
                          void handleVerifyBind();
                        } else if (captchaChallenge) {
                          void handleSubmitCaptcha();
                        } else {
                          void handleRequestCaptcha();
                        }
                      }
                    }}
                    placeholder="13800138000 / +8613800138000"
                    disabled={!status.encryptionAvailable}
                    className="w-full rounded-lg border border-claude-border dark:border-claude-darkBorder bg-claude-bg dark:bg-claude-darkBg px-3 py-2 text-sm text-claude-text dark:text-claude-darkText focus:outline-none focus:ring-1 focus:ring-claude-accent disabled:opacity-50"
                  />
                  <button
                    type="button"
                    data-testid="remote-access-send-code"
                    disabled={!status.encryptionAvailable || !phone.trim() || loadingCaptcha || sendingSms || smsCooldownSec > 0 || Boolean(captchaChallenge)}
                    onClick={() => void handleRequestCaptcha()}
                    className="shrink-0 rounded-lg border border-claude-border dark:border-claude-darkBorder px-3 py-2 text-xs font-medium text-claude-text dark:text-claude-darkText hover:bg-claude-surfaceHover dark:hover:bg-claude-darkSurfaceHover disabled:opacity-50"
                  >
                    {smsCooldownSec > 0
                      ? `${smsCooldownSec}s`
                      : sendingSms
                        ? i18nService.t('remoteAccessSendingCode')
                        : loadingCaptcha
                          ? i18nService.t('remoteAccessCaptchaFetching')
                          : captchaChallenge
                            ? i18nService.t('remoteAccessCaptchaPending')
                            : i18nService.t('remoteAccessSendCode')}
                  </button>
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-claude-textSecondary dark:text-claude-darkTextSecondary mb-1">
                  {i18nService.t('remoteAccessCodeLabel')}
                </label>
                <input
                  ref={smsCodeInputRef}
                  type="text"
                  inputMode="numeric"
                  value={smsCode}
                  onChange={(e) => setSmsCode(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      e.stopPropagation();
                      void handleVerifyBind();
                    }
                  }}
                  placeholder="6-digit code"
                  disabled={!status.encryptionAvailable}
                  className="w-full rounded-lg border border-claude-border dark:border-claude-darkBorder bg-claude-bg dark:bg-claude-darkBg px-3 py-2 text-sm text-claude-text dark:text-claude-darkText focus:outline-none focus:ring-1 focus:ring-claude-accent disabled:opacity-50"
                />
              </div>
            </div>

            {captchaChallenge && (
              <div
                data-testid="remote-access-captcha-backdrop"
                className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50 p-4 backdrop-blur-[2px]"
                onClick={(e) => {
                  e.stopPropagation();
                  if (e.target === e.currentTarget && !sendingSms && !loadingCaptcha) {
                    handleCancelCaptcha();
                  }
                }}
              >
                <div
                  data-testid="remote-access-captcha"
                  role="dialog"
                  aria-modal="true"
                  aria-label={i18nService.t('remoteAccessCaptchaTitle')}
                  onClick={(e) => e.stopPropagation()}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') {
                      e.preventDefault();
                      e.stopPropagation();
                      handleCancelCaptcha();
                    }
                  }}
                  className="w-full max-w-md space-y-4 rounded-2xl border border-claude-border dark:border-claude-darkBorder bg-claude-surface dark:bg-claude-darkSurface p-5 shadow-modal"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <span className="inline-flex h-6 w-6 items-center justify-center rounded-md bg-claude-accent/15 text-claude-accent">
                        <ShieldCheckIcon className="h-4 w-4" />
                      </span>
                      <span className="text-sm font-semibold text-claude-text dark:text-claude-darkText">
                        {i18nService.t('remoteAccessCaptchaTitle')}
                      </span>
                      <span className="rounded-full border border-claude-border dark:border-claude-darkBorder px-2 py-0.5 text-[11px] text-claude-textSecondary dark:text-claude-darkTextSecondary">
                        {i18nService.t('remoteAccessCaptchaCaseHint')}
                      </span>
                    </div>
                    <button
                      type="button"
                      data-testid="remote-access-captcha-close"
                      disabled={sendingSms || loadingCaptcha}
                      onClick={handleCancelCaptcha}
                      aria-label={i18nService.t('remoteAccessCaptchaCancel')}
                      className="rounded-md p-1 text-claude-textSecondary hover:bg-claude-surfaceHover hover:text-claude-text dark:text-claude-darkTextSecondary dark:hover:bg-claude-darkSurfaceHover dark:hover:text-claude-darkText disabled:opacity-50"
                    >
                      <XMarkIcon className="h-4 w-4" />
                    </button>
                  </div>

                  <p className="text-xs leading-relaxed text-claude-textSecondary dark:text-claude-darkTextSecondary">
                    {i18nService.t('remoteAccessCaptchaHint')}
                  </p>

                  <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-claude-border/80 dark:border-claude-darkBorder/80 bg-claude-bg/60 dark:bg-claude-darkBg/60 p-3">
                    <button
                      type="button"
                      data-testid="remote-access-captcha-image"
                      disabled={loadingCaptcha || sendingSms}
                      onClick={() => void handleRefreshCaptcha()}
                      aria-label={i18nService.t('remoteAccessCaptchaRefresh')}
                      className="overflow-hidden rounded-lg border border-claude-border dark:border-claude-darkBorder bg-white p-0 transition-opacity hover:opacity-90 disabled:opacity-60"
                    >
                      <img
                        src={captchaChallenge.imageDataUrl}
                        alt={i18nService.t('remoteAccessCaptchaTitle')}
                        className={`block h-[62px] w-[186px] select-none object-contain ${loadingCaptcha ? 'opacity-50' : ''}`}
                        draggable={false}
                      />
                    </button>
                    <div className="flex flex-col items-start gap-1.5">
                      <button
                        type="button"
                        data-testid="remote-access-captcha-refresh"
                        disabled={loadingCaptcha || sendingSms}
                        onClick={() => void handleRefreshCaptcha()}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-claude-border dark:border-claude-darkBorder bg-claude-surface dark:bg-claude-darkSurface px-3 py-1.5 text-xs font-medium text-claude-text dark:text-claude-darkText hover:bg-claude-surfaceHover dark:hover:bg-claude-darkSurfaceHover disabled:opacity-50"
                      >
                        <ArrowPathIcon className={`h-3.5 w-3.5 ${loadingCaptcha ? 'animate-spin' : ''}`} />
                        {loadingCaptcha
                          ? i18nService.t('remoteAccessCaptchaLoading')
                          : i18nService.t('remoteAccessCaptchaRefresh')}
                      </button>
                      <span className="text-[11px] text-claude-textSecondary dark:text-claude-darkTextSecondary">
                        {i18nService.t('remoteAccessCaptchaImageHint')}
                      </span>
                    </div>
                  </div>

                  <div className="flex items-center gap-2.5">
                    <input
                      ref={captchaInputRef}
                      data-testid="remote-access-captcha-input"
                      type="text"
                      inputMode="email"
                      autoCapitalize="characters"
                      autoComplete="off"
                      autoCorrect="off"
                      spellCheck={false}
                      maxLength={16}
                      value={captchaAnswer}
                      onCompositionStart={() => {
                        setCaptchaComposing(true);
                      }}
                      onCompositionEnd={(e) => {
                        setCaptchaComposing(false);
                        setCaptchaAnswer(sanitizeCaptchaAnswer(e.currentTarget.value));
                        if (errorMessage) clearError();
                      }}
                      onChange={(e) => {
                        const composing =
                          captchaComposing
                          || Boolean((e.nativeEvent as { isComposing?: boolean } | null)?.isComposing);
                        setCaptchaAnswer(
                          composing ? e.target.value : sanitizeCaptchaAnswer(e.target.value),
                        );
                        if (errorMessage) clearError();
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          const composing =
                            captchaComposing
                            || Boolean((e.nativeEvent as { isComposing?: boolean } | null)?.isComposing)
                            || e.keyCode === 229;
                          if (composing) {
                            e.stopPropagation();
                            return;
                          }
                          e.preventDefault();
                          e.stopPropagation();
                          void handleSubmitCaptcha();
                        } else if (e.key === 'Escape') {
                          e.preventDefault();
                          e.stopPropagation();
                          handleCancelCaptcha();
                        }
                      }}
                      placeholder={i18nService.t('remoteAccessCaptchaPlaceholder')}
                      disabled={sendingSms || loadingCaptcha}
                      className="flex-1 rounded-lg border border-claude-border dark:border-claude-darkBorder bg-claude-bg dark:bg-claude-darkBg px-3 py-2 text-sm font-mono uppercase tracking-[0.24em] text-claude-text dark:text-claude-darkText focus:outline-none focus:ring-2 focus:ring-claude-accent disabled:opacity-50"
                    />
                    <button
                      type="button"
                      data-testid="remote-access-captcha-submit"
                      disabled={
                        sendingSms
                        || loadingCaptcha
                        || sanitizeCaptchaAnswer(captchaAnswer).length < CAPTCHA_ANSWER_LENGTH
                      }
                      onClick={() => void handleSubmitCaptcha()}
                      className="shrink-0 rounded-lg bg-claude-accent px-4 py-2 text-xs font-medium text-claude-accentInk hover:opacity-95 disabled:opacity-50"
                    >
                      {sendingSms
                        ? i18nService.t('remoteAccessSendingCode')
                        : i18nService.t('remoteAccessCaptchaConfirm')}
                    </button>
                  </div>

                  {errorMessage && (
                    <div
                      role="alert"
                      className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-700 dark:text-rose-200 space-y-1"
                    >
                      <p className="leading-relaxed">{errorMessage}</p>
                      {errorDetail && (
                        <p
                          className="break-words font-mono text-[11px] opacity-70"
                          data-testid="remote-access-error-detail"
                        >
                          {i18nService.t('remoteAccessErrDetailLabel')}: {errorDetail}
                        </p>
                      )}
                    </div>
                  )}
                </div>
              </div>
            )}

            <div className="flex flex-col sm:flex-row sm:items-end gap-3">
              <div className="flex-1">
                <label className="block text-xs font-medium text-claude-textSecondary dark:text-claude-darkTextSecondary mb-1">
                  {i18nService.t('remoteAccessDeviceName')}
                </label>
                <input
                  type="text"
                  maxLength={64}
                  value={bindDeviceName}
                  onChange={(e) => setBindDeviceName(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      e.stopPropagation();
                      void handleVerifyBind();
                    }
                  }}
                  placeholder={status.deviceName}
                  disabled={!status.encryptionAvailable}
                  className="w-full rounded-lg border border-claude-border dark:border-claude-darkBorder bg-claude-bg dark:bg-claude-darkBg px-3 py-2 text-sm text-claude-text dark:text-claude-darkText focus:outline-none focus:ring-1 focus:ring-claude-accent disabled:opacity-50"
                />
              </div>

              <button
                type="button"
                disabled={!status.encryptionAvailable || !phone.trim() || !smsCode.trim() || verifyingSms}
                onClick={() => void handleVerifyBind()}
                className="rounded-lg bg-claude-accent px-4 py-2 text-sm font-medium text-claude-accentInk hover:opacity-95 disabled:opacity-50"
              >
                {verifyingSms
                  ? i18nService.t('remoteAccessBinding')
                  : i18nService.t('remoteAccessBindButton')}
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Filesystem Scope Card */}
      <div className="rounded-xl border border-claude-border dark:border-claude-darkBorder bg-claude-surface dark:bg-claude-darkSurface p-5 space-y-3.5">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h4 className="text-sm font-semibold text-claude-text dark:text-claude-darkText">
              {i18nService.t('remoteAccessDirsTitle')}
            </h4>
            <p className="mt-0.5 text-xs text-claude-textSecondary dark:text-claude-darkTextSecondary">
              {i18nService.t('remoteAccessDirsDesc')}
            </p>
          </div>
          <button
            type="button"
            onClick={() => void handleAddAllowedDir()}
            className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-claude-border dark:border-claude-darkBorder px-3 py-1.5 text-xs font-medium text-claude-text dark:text-claude-darkText hover:bg-claude-surfaceHover dark:hover:bg-claude-darkSurfaceHover"
          >
            <FolderPlusIcon className="h-4 w-4" />
            {i18nService.t('remoteAccessAddDir')}
          </button>
        </div>

        {/* Built-in default roots */}
        <div className="space-y-1.5 text-xs">
          <div className="flex items-center justify-between rounded-lg bg-claude-bg/60 dark:bg-claude-darkBg/60 px-3 py-2">
            <span className="truncate font-mono text-claude-text dark:text-claude-darkText" title={status.defaultWorkspaceDir}>
              {status.defaultWorkspaceDir}
            </span>
            <span className="ml-2 shrink-0 rounded bg-claude-accent/12 px-2 py-0.5 text-[11px] text-claude-accent">
              {i18nService.t('remoteAccessDefaultWorkspaceBadge')}
            </span>
          </div>
          <div className="text-[11px] text-claude-textSecondary dark:text-claude-darkTextSecondary px-1">
            {i18nService
              .t('remoteAccessSessionDirsSummary')
              .replace('{n}', String(status.sessionWorkspaceCount))}
          </div>
        </div>

        {/* User-added extra folders */}
        {status.allowedDirs.length > 0 && (
          <div className="space-y-1.5">
            {status.allowedDirs.map((dir) => (
              <div
                key={dir}
                className="flex items-center justify-between gap-2 rounded-lg border border-claude-border/60 dark:border-claude-darkBorder/60 px-3 py-2 text-xs"
              >
                <span className="truncate font-mono text-claude-text dark:text-claude-darkText" title={dir}>
                  {dir}
                </span>
                <button
                  type="button"
                  onClick={() => void handleRemoveAllowedDir(dir)}
                  className="shrink-0 rounded p-1 text-claude-textSecondary hover:bg-rose-500/10 hover:text-rose-600"
                  title={i18nService.t('remoteAccessRemoveDir')}
                >
                  <TrashIcon className="h-4 w-4" />
                </button>
              </div>
            ))}
          </div>
        )}

        {/* Security guarantee note */}
        <div className="flex items-start gap-2 rounded-lg bg-claude-bg/50 dark:bg-claude-darkBg/50 px-3 py-2.5 text-[11px] leading-relaxed text-claude-textSecondary dark:text-claude-darkTextSecondary">
          <ShieldCheckIcon className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
          <span>{i18nService.t('remoteAccessSecurityNote')}</span>
        </div>
      </div>

      {/* Sleep Prevention Card */}
      <div className="rounded-xl border border-claude-border dark:border-claude-darkBorder bg-claude-surface dark:bg-claude-darkSurface p-5">
        <div className="flex items-center justify-between gap-4">
          <div>
            <h4 className="text-sm font-semibold text-claude-text dark:text-claude-darkText">
              {i18nService.t('remoteAccessPreventSleepTitle')}
            </h4>
            <p className="mt-0.5 text-xs text-claude-textSecondary dark:text-claude-darkTextSecondary">
              {i18nService.t('remoteAccessPreventSleepDesc')}
            </p>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={status.preventSleep}
            disabled={busyAction}
            onClick={() => void handleTogglePreventSleep()}
            className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors disabled:opacity-50 ${
              status.preventSleep ? 'bg-claude-accent' : 'bg-slate-300 dark:bg-slate-600'
            }`}
          >
            <span
              className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white shadow transition-transform ${
                status.preventSleep ? 'translate-x-4.5' : 'translate-x-1'
              }`}
            />
          </button>
        </div>
      </div>

      {/* Advanced: Control Plane Origin */}
      {!status.bound && (
        <div className="rounded-xl border border-claude-border/70 dark:border-claude-darkBorder/70 bg-claude-surface/60 dark:bg-claude-darkSurface/60 px-5 py-3.5">
          <button
            type="button"
            onClick={() => setShowAdvanced((v) => !v)}
            className="text-xs font-medium text-claude-textSecondary dark:text-claude-darkTextSecondary hover:text-claude-text dark:hover:text-claude-darkText"
          >
            {showAdvanced ? '▾ ' : '▸ '}
            {i18nService.t('remoteAccessAdvancedTitle')}
          </button>
          {showAdvanced && (
            <div className="mt-3 space-y-2">
              <label className="block text-xs text-claude-textSecondary dark:text-claude-darkTextSecondary">
                {i18nService.t('remoteAccessOriginLabel')}
              </label>
              <div className="flex gap-2">
                <input
                  type="url"
                  value={originDraft}
                  onChange={(e) => setOriginDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      e.stopPropagation();
                      void handleSaveOrigin();
                    }
                  }}
                  placeholder="https://app.idbots.world"
                  className="flex-1 rounded-lg border border-claude-border dark:border-claude-darkBorder bg-claude-bg dark:bg-claude-darkBg px-3 py-1.5 text-xs font-mono text-claude-text dark:text-claude-darkText focus:outline-none focus:ring-1 focus:ring-claude-accent"
                />
                <button
                  type="button"
                  disabled={savingOrigin}
                  onClick={() => void handleSaveOrigin()}
                  className="rounded-lg border border-claude-border dark:border-claude-darkBorder px-3 py-1.5 text-xs font-medium text-claude-text dark:text-claude-darkText hover:bg-claude-surfaceHover dark:hover:bg-claude-darkSurfaceHover disabled:opacity-50"
                >
                  {i18nService.t('save')}
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
};

export default RemoteAccessSettings;
