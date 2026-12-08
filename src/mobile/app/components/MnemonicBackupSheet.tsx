import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  CheckIcon,
  DocumentDuplicateIcon,
  ExclamationTriangleIcon,
  EyeIcon,
  EyeSlashIcon,
  KeyIcon,
} from '@heroicons/react/24/outline';
import { t } from '../../i18n';
import { getNativeAdapter } from '../../native/nativeAdapter';
import {
  revealMnemonic as defaultRevealMnemonic,
  sendMnemonicReverifyCode as defaultSendCode,
  verifyMnemonicReverifyCode as defaultVerifyCode,
  type SensitiveApiClient,
} from '../services/sensitiveApi';
import { BottomSheet } from './BottomSheet';

/** REQ-E-17: auto-hide revealed recovery words after 60 seconds. */
export const MNEMONIC_AUTO_HIDE_SEC = 60;

export type MnemonicBackupTarget =
  | { kind: 'user' }
  | { kind: 'metabot'; metabotId: number; botName: string; derivationPath?: string };

export interface MnemonicBackupSheetProps {
  target: MnemonicBackupTarget;
  onClose: () => void;
  /** Optional API injection for tests; production uses the C3 sensitiveApi client. */
  api?: SensitiveApiClient;
}

export function mapSensitiveError(error: unknown): string {
  const code =
    typeof error === 'object' && error !== null && 'code' in error && typeof (error as { code?: unknown }).code === 'string'
      ? (error as { code: string }).code
      : '';
  switch (code) {
    case 'CODE_INVALID':
      return t('mobile.me.mnemonic.errCodeInvalid');
    case 'CODE_EXPIRED':
      return t('mobile.me.mnemonic.errCodeExpired');
    case 'RATE_LIMITED':
      return t('mobile.me.mnemonic.errRateLimited');
    case 'SMS_SEND_FAILED':
      return t('mobile.me.mnemonic.errSmsSendFailed');
    case 'TOO_MANY_ATTEMPTS':
      return t('mobile.me.mnemonic.errTooManyAttempts');
    case 'REVERIFY_REQUIRED':
    case 'REVERIFY_REJECTED':
      return t('mobile.me.mnemonic.errReverifyRequired');
    case 'TENANT_NOT_READY':
      return t('mobile.me.mnemonic.errTenantNotReady');
    case 'UNAUTHORIZED':
      return t('mobile.me.mnemonic.errUnauthorized');
    default:
      return t('mobile.me.mnemonic.errGeneric');
  }
}

/**
 * Mobile Mnemonic Backup Sheet (REQ-E-17).
 *
 * Step 1: Non-custodial warning + SMS re-verification against the signed-in
 * user's own bound phone (`POST /api/v1/reverify/send` & `/reverify/verify`),
 * followed immediately by `POST /api/v1/sensitive/reveal-mnemonic`.
 *
 * Step 2: 12-word numbered monospace grid behind a default frosted privacy
 * shield (`revealed = false`). Auto-hides after 60 seconds or immediately when
 * the app moves to background (`visibilitychange` / native app-state change).
 * Never persists or logs the recovery phrase.
 */
export function MnemonicBackupSheet(props: MnemonicBackupSheetProps): JSX.Element {
  const api: SensitiveApiClient = useMemo(
    () =>
      props.api ?? {
        sendMnemonicReverifyCode: defaultSendCode,
        verifyMnemonicReverifyCode: defaultVerifyCode,
        revealMnemonic: defaultRevealMnemonic,
      },
    [props.api],
  );

  const [step, setStep] = useState<'verify' | 'mnemonic'>('verify');
  const [code, setCode] = useState('');
  const [sending, setSending] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [codeSent, setCodeSent] = useState(false);
  const [resendLeft, setResendLeft] = useState(0);
  const [error, setError] = useState<string | null>(null);

  const [mnemonic, setMnemonic] = useState('');
  const [revealed, setRevealed] = useState(false);
  const [autoHideLeft, setAutoHideLeft] = useState(MNEMONIC_AUTO_HIDE_SEC);
  const [copied, setCopied] = useState(false);

  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Clear transient secrets on unmount.
  useEffect(() => {
    return () => {
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
      setMnemonic('');
      setCode('');
    };
  }, []);

  // Countdown for SMS resend button.
  useEffect(() => {
    if (resendLeft <= 0) return;
    const timer = setInterval(() => {
      setResendLeft((current) => (current <= 1 ? 0 : current - 1));
    }, 1000);
    return () => clearInterval(timer);
  }, [resendLeft]);

  // REQ-E-17: auto-hide after 60 s while revealed.
  useEffect(() => {
    if (!revealed) {
      setAutoHideLeft(MNEMONIC_AUTO_HIDE_SEC);
      return;
    }
    setAutoHideLeft(MNEMONIC_AUTO_HIDE_SEC);
    const timer = setInterval(() => {
      setAutoHideLeft((current) => {
        if (current <= 1) {
          setRevealed(false);
          return MNEMONIC_AUTO_HIDE_SEC;
        }
        return current - 1;
      });
    }, 1000);
    return () => clearInterval(timer);
  }, [revealed]);

  // REQ-E-17: auto-hide immediately when app moves to background.
  useEffect(() => {
    if (!revealed) return;
    const conceal = () => setRevealed(false);
    const onVisibility = () => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') {
        conceal();
      }
    };
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibility);
    }
    const unsubAppState =
      typeof window !== 'undefined'
        ? getNativeAdapter().onAppStateChange((active) => {
            if (!active) conceal();
          })
        : () => undefined;
    return () => {
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibility);
      }
      unsubAppState();
    };
  }, [revealed]);

  const handleClose = useCallback(() => {
    setMnemonic('');
    setCode('');
    setRevealed(false);
    props.onClose();
  }, [props]);

  const handleSendCode = async () => {
    if (sending || resendLeft > 0) return;
    setSending(true);
    setError(null);
    try {
      const result = await api.sendMnemonicReverifyCode();
      setCodeSent(true);
      setResendLeft(Math.max(1, Math.round(result.resendAfterSec || 60)));
    } catch (err) {
      setError(mapSensitiveError(err));
    } finally {
      setSending(false);
    }
  };

  const handleVerifyAndReveal = async () => {
    const trimmed = code.trim();
    if (!trimmed || verifying) return;
    setVerifying(true);
    setError(null);
    try {
      const verified = await api.verifyMnemonicReverifyCode(trimmed);
      const revealedResult = await api.revealMnemonic(
        props.target.kind === 'user'
          ? { reverifyId: verified.reverifyId, target: 'user' }
          : { reverifyId: verified.reverifyId, target: 'metabot', metabotId: props.target.metabotId },
      );
      setMnemonic(revealedResult.mnemonic);
      setCode('');
      setRevealed(false);
      setStep('mnemonic');
    } catch (err) {
      setError(mapSensitiveError(err));
    } finally {
      setVerifying(false);
    }
  };

  const words = useMemo(() => mnemonic.trim().split(/\s+/).filter(Boolean), [mnemonic]);

  const handleCopy = async () => {
    if (!mnemonic || typeof navigator === 'undefined' || !navigator.clipboard?.writeText) return;
    try {
      await navigator.clipboard.writeText(words.join(' '));
      setCopied(true);
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = setTimeout(() => setCopied(false), 2200);
    } catch {
      // Clipboard unavailable: do not claim success.
    }
  };

  const title =
    props.target.kind === 'user'
      ? t('mobile.me.mnemonic.sheetTitleUser')
      : t('mobile.me.mnemonic.sheetTitleBot');
  const warningCopy =
    props.target.kind === 'user'
      ? t('mobile.me.mnemonic.warningUser')
      : t('mobile.me.mnemonic.warningBot');
  const derivationPath =
    props.target.kind === 'metabot' ? props.target.derivationPath || "m/44'/10001'/0'/0/0" : null;

  return (
    <BottomSheet title={title} onClose={handleClose}>
      <div className="space-y-3" data-testid="mnemonic-backup-sheet" data-step={step} data-target={props.target.kind}>
        {props.target.kind === 'metabot' ? (
          <p className="text-xs font-medium text-[var(--text-secondary)]" data-testid="mnemonic-bot-name">
            {props.target.botName}
          </p>
        ) : null}

        {/* Amber non-custodial offline-storage warning */}
        <div
          className="flex items-start gap-2.5 rounded-xl border border-amber-500/35 bg-amber-500/10 p-3 text-xs leading-relaxed text-amber-800 dark:text-amber-300"
          data-testid="mnemonic-warning"
        >
          <ExclamationTriangleIcon className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden />
          <span>{warningCopy}</span>
        </div>

        {step === 'verify' ? (
          <div className="space-y-3" data-testid="mnemonic-verify-step">
            <p className="text-xs leading-relaxed text-[var(--text-secondary)]">
              {t('mobile.me.mnemonic.reverifyIntro')}
            </p>

            <div>
              <label htmlFor="mnemonic-sms-code" className="twin-label">
                {t('mobile.me.mnemonic.codeLabel')}
              </label>
              <div className="flex gap-2">
                <input
                  id="mnemonic-sms-code"
                  data-testid="mnemonic-sms-code"
                  type="text"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  maxLength={6}
                  value={code}
                  disabled={verifying}
                  onChange={(event) => {
                    const digits = event.target.value.replace(/\D/g, '').slice(0, 6);
                    setCode(digits);
                    setError(null);
                  }}
                  placeholder={t('mobile.me.mnemonic.codePlaceholder')}
                  className="twin-input flex-1 font-mono tracking-widest"
                />
                <button
                  type="button"
                  data-testid="mnemonic-send-code"
                  disabled={sending || resendLeft > 0 || verifying}
                  onClick={() => void handleSendCode()}
                  className="twin-button twin-button-secondary shrink-0 whitespace-nowrap px-3 text-xs"
                >
                  {sending
                    ? t('mobile.me.mnemonic.sending')
                    : resendLeft > 0
                      ? t('mobile.me.mnemonic.resendIn', { seconds: resendLeft })
                      : t('mobile.me.mnemonic.sendCode')}
                </button>
              </div>
              {codeSent ? (
                <p className="twin-help text-emerald-600" data-testid="mnemonic-code-sent">
                  {t('mobile.me.mnemonic.codeSentHint')}
                </p>
              ) : null}
            </div>

            {error ? (
              <p role="alert" data-testid="mnemonic-error" className="break-words text-xs text-red-600">
                {error}
              </p>
            ) : null}

            <button
              type="button"
              data-testid="mnemonic-verify-submit"
              disabled={code.trim().length < 6 || verifying}
              onClick={() => void handleVerifyAndReveal()}
              className="twin-button twin-button-primary twin-button-full"
            >
              {verifying ? t('mobile.me.mnemonic.verifying') : t('mobile.me.mnemonic.verifyAndReveal')}
            </button>
          </div>
        ) : (
          <div className="space-y-3" data-testid="mnemonic-reveal-step">
            {/* Optional HD path + reveal/hide toggle */}
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--border-color)] bg-[var(--bg-main)] px-3 py-2">
              {derivationPath ? (
                <div className="flex min-w-0 items-center gap-1.5 text-xs">
                  <KeyIcon className="h-3.5 w-3.5 shrink-0 text-[var(--text-secondary)]" aria-hidden />
                  <span className="font-medium text-[var(--text-secondary)]">
                    {t('mobile.me.mnemonic.hdPathLabel')}
                  </span>
                  <code className="truncate font-mono text-[11px] text-[var(--text-primary)]" data-testid="mnemonic-hd-path">
                    {derivationPath}
                  </code>
                </div>
              ) : (
                <span className="text-xs font-medium text-[var(--text-secondary)]">
                  {t('mobile.me.mnemonic.userSectionTitle')}
                </span>
              )}

              <button
                type="button"
                data-testid="mnemonic-toggle-reveal"
                onClick={() => setRevealed((current) => !current)}
                className="inline-flex min-h-[36px] items-center gap-1 rounded-lg border border-[var(--border-color)] bg-[var(--bg-card)] px-2.5 text-xs font-semibold text-[var(--text-primary)]"
              >
                {revealed ? (
                  <>
                    <EyeSlashIcon className="h-3.5 w-3.5" aria-hidden />
                    <span>{t('mobile.me.mnemonic.concealAction')}</span>
                  </>
                ) : (
                  <>
                    <EyeIcon className="h-3.5 w-3.5" aria-hidden />
                    <span>{t('mobile.me.mnemonic.revealAction')}</span>
                  </>
                )}
              </button>
            </div>

            {/* 12-word grid behind privacy shield */}
            <div className="relative overflow-hidden rounded-xl border border-[var(--border-color)] bg-[var(--bg-main)] p-3">
              <div
                data-testid="mnemonic-word-grid"
                data-revealed={revealed ? 'true' : 'false'}
                className={`grid grid-cols-3 gap-2 transition-[filter,opacity] duration-200 ${
                  revealed ? 'select-text opacity-100 blur-0' : 'pointer-events-none select-none opacity-60 blur-[6px]'
                }`}
              >
                {words.map((word, index) => (
                  <div
                    key={`${index}-${revealed ? word : 'masked'}`}
                    className="flex items-center gap-1.5 rounded-lg border border-[var(--border-color)] bg-[var(--bg-card)] px-2 py-2"
                  >
                    <span className="select-none font-mono text-[10px] font-bold tabular-nums text-[var(--text-secondary)]">
                      {String(index + 1).padStart(2, '0')}
                    </span>
                    <span className="truncate font-mono text-xs font-semibold text-[var(--text-primary)]">
                      {revealed ? word : '••••••'}
                    </span>
                  </div>
                ))}
              </div>

              {!revealed ? (
                <div
                  data-testid="mnemonic-privacy-shield"
                  className="absolute inset-0 flex flex-col items-center justify-center gap-2.5 bg-[var(--bg-card)]/75 px-4 text-center backdrop-blur-[3px]"
                >
                  <p className="max-w-xs text-xs font-semibold text-[var(--text-primary)]">
                    {t('mobile.me.mnemonic.privacyMasked')}
                  </p>
                  <button
                    type="button"
                    data-testid="mnemonic-shield-reveal-btn"
                    onClick={() => setRevealed(true)}
                    className="twin-button twin-button-primary twin-button-small"
                  >
                    <EyeIcon className="h-4 w-4" aria-hidden />
                    <span>{t('mobile.me.mnemonic.revealAction')}</span>
                  </button>
                </div>
              ) : null}
            </div>

            {revealed ? (
              <p className="text-xs text-[var(--text-secondary)]" data-testid="mnemonic-auto-hide-hint">
                {t('mobile.me.mnemonic.autoHideHint', { seconds: autoHideLeft })}
              </p>
            ) : null}

            {copied ? (
              <p aria-live="polite" data-testid="mnemonic-copied-notice" className="text-xs text-emerald-600">
                {t('mobile.me.mnemonic.copiedNotice')}
              </p>
            ) : null}

            <div className="flex gap-2 pt-1">
              <button
                type="button"
                data-testid="mnemonic-copy-btn"
                disabled={words.length === 0}
                onClick={() => void handleCopy()}
                className="twin-button twin-button-secondary flex-1"
              >
                {copied ? (
                  <CheckIcon className="h-4 w-4 text-emerald-600" aria-hidden />
                ) : (
                  <DocumentDuplicateIcon className="h-4 w-4" aria-hidden />
                )}
                <span>{copied ? t('mobile.me.mnemonic.copied') : t('mobile.me.mnemonic.copyAction')}</span>
              </button>
              <button
                type="button"
                data-testid="mnemonic-done-btn"
                onClick={handleClose}
                className="twin-button twin-button-primary flex-1"
              >
                {t('mobile.me.mnemonic.done')}
              </button>
            </div>
          </div>
        )}
      </div>
    </BottomSheet>
  );
}
