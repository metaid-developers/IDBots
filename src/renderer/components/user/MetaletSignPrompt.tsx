import React, { useEffect, useState } from 'react';
import { ArrowPathIcon, ClipboardDocumentIcon } from '@heroicons/react/24/outline';
import QRCode from 'qrcode';
import { i18nService } from '../../services/i18n';

interface MetaletSignPromptProps {
  subject?: string;
  botName?: string;
  onSubmit: (raw: string) => Promise<void>;
  onCancel: () => void;
}

const secondaryButton = 'inline-flex shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg border border-claude-border dark:border-claude-darkBorder px-3 py-2 text-xs font-medium hover:bg-claude-surfaceHover dark:hover:bg-claude-darkSurfaceHover disabled:opacity-50';
const field = 'min-w-0 w-full rounded-lg border border-claude-border dark:border-claude-darkBorder bg-claude-surface dark:bg-claude-darkSurface px-3 py-2 font-mono text-xs select-text focus:border-claude-accent';

/** Discard the response as soon as the request or binding target changes. */
const MetaletSignPrompt: React.FC<MetaletSignPromptProps> = (props) => {
  const [revision, setRevision] = useState(0);
  return (
    <SignRequest
      key={JSON.stringify([props.subject, props.botName, revision])}
      {...props}
      onRefresh={() => setRevision((value) => value + 1)}
    />
  );
};

const SignRequest: React.FC<MetaletSignPromptProps & { onRefresh: () => void }> = ({
  subject, botName, onSubmit, onCancel, onRefresh,
}) => {
  const [request, setRequest] = useState<{ uri: string; qr: string; message?: string; requestId?: string } | null>(null);
  const [response, setResponse] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState('');
  const title = i18nService.t(subject ? 'metaletBindOwner' : 'metaletSignIn');

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      const result = await window.electron.userIdentity.getExternalSignChallenge({ subject, botName });
      if (cancelled) return;
      if (!result.success || !result.uri) {
        setError(result.error || i18nService.t('metaletRequestFailed'));
        return;
      }
      // Keep the URI usable even if this request is too long for a QR code.
      const qr = await QRCode.toDataURL(result.uri, { width: 512, margin: 4 }).catch(() => '');
      if (!cancelled) setRequest({ uri: result.uri, qr, message: result.message, requestId: result.requestId });
    };
    void load().catch(() => {
      if (!cancelled) setError(i18nService.t('metaletRequestFailed'));
    });
    return () => { cancelled = true; };
  }, [subject, botName]);

  const copyRequest = async () => {
    if (!request) return;
    setCopied(false);
    setError('');
    try {
      await navigator.clipboard.writeText(request.uri);
      setCopied(true);
    } catch {
      setError(i18nService.t('fileCopyFailed'));
    }
  };

  const submit = async () => {
    const raw = response.trim();
    if (!request || !raw || submitting) return;
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
      // Reject stale pastes here. The main process authenticates the response.
      if ((request.requestId && parsed.requestId !== undefined && parsed.requestId !== request.requestId)
        || (request.message && parsed.signedMessage !== request.message)) {
        setError(i18nService.t('metaletRequestMismatch'));
        return;
      }
    } catch {
      setError(i18nService.t('metaletInvalidJson'));
      return;
    }
    setSubmitting(true);
    setError('');
    try {
      await onSubmit(raw);
      setResponse('');
    } catch (err) {
      const reason = err instanceof Error ? err.message : '';
      setError([reason, i18nService.t('metaletVerifyFailed')].filter(Boolean).join(' '));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <section className="min-w-0 space-y-3 text-claude-text dark:text-claude-darkText">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">{title}</h3>
        <button type="button" disabled={submitting || (!request && !error)} className={secondaryButton} onClick={onRefresh}>
          <ArrowPathIcon className="h-4 w-4" />
          {i18nService.t('refresh')}
        </button>
      </div>
      {request ? (
        <>
          <div className="flex flex-wrap items-center justify-center gap-4">
            {request.qr && <img className="w-56 max-w-full rounded-lg" src={request.qr} alt={title} />}
            <div className="min-w-0 flex-1 basis-48 space-y-3">
              <p className="break-words text-sm">
                {subject
                  ? i18nService.t('metaletBindOwnerHint').replace('{bot}', () => botName || subject)
                  : i18nService.t('metaletSignInHint')}
              </p>
              {request.message && (
                <p className="select-text whitespace-pre-wrap break-all font-mono text-xs text-claude-textSecondary dark:text-claude-darkTextSecondary">{request.message}</p>
              )}
              <div className="flex gap-2">
                <input type="text" className={field} readOnly value={request.uri} aria-label={i18nService.t('metaletRequestUri')} onFocus={(event) => event.target.select()} />
                <button type="button" className={secondaryButton} onClick={copyRequest}>
                  <ClipboardDocumentIcon className="h-4 w-4" />
                  {i18nService.t(copied ? 'copied' : 'copy')}
                </button>
              </div>
            </div>
          </div>
          <label className="block space-y-1.5 text-xs">
            <span>{i18nService.t('metaletResponse')}</span>
            <textarea
              className={field}
              rows={3}
              autoComplete="off"
              spellCheck={false}
              disabled={submitting}
              value={response}
              onChange={(event) => { setResponse(event.target.value); setError(''); }}
            />
          </label>
        </>
      ) : !error && <p role="status" className="text-sm">{i18nService.t('loading')}</p>}
      {error && <p role="alert" className="break-words rounded-lg bg-red-500/10 px-3 py-2 text-xs text-red-600 dark:text-red-400">{error}</p>}
      <div className="flex justify-end gap-2">
        <button type="button" disabled={submitting} onClick={onCancel} className={secondaryButton}>{i18nService.t('cancel')}</button>
        <button type="button" className="btn-idchat-primary-filled text-sm disabled:opacity-50" disabled={!request || !response.trim() || submitting} onClick={submit}>
          {i18nService.t(submitting ? 'processing' : subject ? 'metaletPublishBinding' : 'metaletVerify')}
        </button>
      </div>
    </section>
  );
};

export default MetaletSignPrompt;
