import { useEffect, useRef, useState } from 'react';
import { XMarkIcon } from '@heroicons/react/24/outline';
import MarkdownContent from '@/components/MarkdownContent';
import { useLocalFileUrl } from '@/hooks/useLocalFileUrl';
import {
  artifactDownloadMode,
  artifactFilename,
  artifactKind,
  artifactOpensInAppViewer,
  shareArtifactUrl,
} from '../artifacts';
import { useArtifactText } from '../hooks/useArtifactText';
import { useNativeBackHandler } from '../hooks/useNativeBackHandler';
import { BottomSheet } from './BottomSheet';
import { feedbackKeyForMediaSaveError } from './media/useMediaSaveFeedback';
import { getNativeAdapter } from '../../native/nativeAdapter';
import { t } from '../../i18n';

function imageMimeForFilename(name: string): string {
  const lower = name.toLowerCase();
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.gif')) return 'image/gif';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.avif')) return 'image/avif';
  if (lower.endsWith('.bmp')) return 'image/bmp';
  return 'image/png';
}

export default function MobileArtifactPreview({ path, onClose }: { path: string; onClose: () => void }): JSX.Element {
  const filename = artifactFilename(path);
  const kind = artifactKind(path);
  const inline = useLocalFileUrl(path, { disposition: 'inline' });
  const download = useLocalFileUrl(path, { disposition: 'attachment' });
  const document = useArtifactText(kind, inline.url);
  const [imageFailed, setImageFailed] = useState(false);
  const [shareState, setShareState] = useState<'shared' | 'copied' | 'failed' | null>(null);
  const [savingImage, setSavingImage] = useState(false);
  const [saveFeedback, setSaveFeedback] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const [downloading, setDownloading] = useState(false);
  const [viewerOpen, setViewerOpen] = useState(false);
  const savingImageRef = useRef(false);
  const downloadingRef = useRef(false);
  useEffect(() => setImageFailed(false), [path, inline.url]);
  useEffect(() => setShareState(null), [path, download.url]);
  useEffect(() => setSaveFeedback(null), [path, download.url]);
  useEffect(() => setViewerOpen(false), [path, inline.url]);

  const adapter = typeof window !== 'undefined' ? getNativeAdapter() : null;
  const capabilities = adapter?.getCapabilities();
  const downloadMode = artifactDownloadMode({
    kind,
    isNative: adapter?.isNative === true,
    saveMedia: capabilities?.saveMedia === true,
    share: capabilities?.share === true,
  });
  const inAppViewer = artifactOpensInAppViewer(adapter?.isNative === true);

  // The viewer sits above this sheet; Android back dismisses it before the sheet.
  useNativeBackHandler(() => {
    if (!viewerOpen) return false;
    setViewerOpen(false);
    return true;
  }, viewerOpen, 300);

  const saveImageToPhone = async (): Promise<void> => {
    if (!download.url || savingImageRef.current) return;
    savingImageRef.current = true;
    setSavingImage(true);
    setSaveFeedback(null);
    try {
      const adapter = getNativeAdapter();
      const absoluteUrl = new URL(download.url, window.location.origin).toString();
      const outcome = await adapter.saveMedia({
        url: absoluteUrl,
        filename,
        mime: imageMimeForFilename(filename),
        kind: 'image',
      });
      if (outcome !== 'cancelled') {
        adapter.triggerHaptic('light');
        setSaveFeedback({ kind: 'ok', text: t(`mobile.media.save.${outcome}`) });
      }
    } catch (error) {
      setSaveFeedback({ kind: 'err', text: t(feedbackKeyForMediaSaveError(error)) });
    } finally {
      savingImageRef.current = false;
      setSavingImage(false);
    }
  };

  // WebViews ignore <a download>; on a native shell the system share sheet's
  // "Save to Files" action is how the file gets onto the phone.
  const downloadNatively = async (): Promise<void> => {
    if (!download.url || downloadingRef.current) return;
    downloadingRef.current = true;
    setDownloading(true);
    setSaveFeedback(null);
    try {
      const absoluteUrl = new URL(download.url, window.location.origin).toString();
      const outcome = await getNativeAdapter().shareArtifact({ url: absoluteUrl, filename });
      if (outcome !== 'cancelled') {
        setSaveFeedback({ kind: 'ok', text: t('mobile.artifact.shareSucceeded') });
      }
    } catch {
      setSaveFeedback({ kind: 'err', text: t('mobile.artifact.shareFailed') });
    } finally {
      downloadingRef.current = false;
      setDownloading(false);
    }
  };

  const share = async (): Promise<void> => {
    if (!download.url) return;
    setShareState(null);
    try {
      const result = await shareArtifactUrl(download.url, filename, window.location.origin, {
        share: async (data) => {
          const adapter = getNativeAdapter();
          if (adapter.getCapabilities().share) {
            const outcome = await adapter.shareArtifact({ url: data.url, filename: data.title });
            if (outcome === 'cancelled') throw Object.assign(new Error('Share cancelled'), { name: 'AbortError' });
            return;
          }
          if (typeof navigator.share === 'function') {
            await navigator.share(data);
            return;
          }
          throw new Error('Sharing is unavailable');
        },
        copy: navigator.clipboard?.writeText ? navigator.clipboard.writeText.bind(navigator.clipboard) : undefined,
      });
      if (result !== 'cancelled') setShareState(result);
    } catch {
      setShareState('failed');
    }
  };
  const loading = inline.loading || (kind === 'markdown' && document.loading);
  const failed = inline.error || document.error || imageFailed;

  return (
    <BottomSheet title={filename} onClose={onClose}>
      <div data-testid="artifact-preview" data-artifact-kind={kind}>
        <div className="mb-3 flex flex-wrap gap-2">
          {downloadMode === 'save-media' ? (
            <button
              type="button"
              onClick={() => void saveImageToPhone()}
              disabled={!download.url || savingImage}
              aria-busy={savingImage}
              data-testid="artifact-download"
              className={`twin-button twin-button-primary ${download.url ? '' : 'opacity-40'}`}
            >
              {savingImage ? t('mobile.media.saving') : t('mobile.media.save')}
            </button>
          ) : downloadMode === 'native-share' ? (
            <button
              type="button"
              onClick={() => void downloadNatively()}
              disabled={!download.url || downloading}
              aria-busy={downloading}
              data-testid="artifact-download"
              className={`twin-button twin-button-primary ${download.url ? '' : 'opacity-40'}`}
            >
              {downloading ? t('mobile.artifact.downloading') : t('mobile.artifact.download')}
            </button>
          ) : (
            <a
              href={download.url ?? undefined}
              download={filename}
              onClick={(event) => { if (!download.url) event.preventDefault(); }}
              aria-disabled={!download.url}
              data-testid="artifact-download"
              className={`twin-button twin-button-primary ${download.url ? '' : 'opacity-40'}`}
            >
              {t('mobile.artifact.download')}
            </a>
          )}
          <button
            type="button"
            onClick={() => void share()}
            disabled={!download.url}
            data-testid="artifact-share"
            className="twin-button twin-button-secondary"
          >
            {t('mobile.artifact.share')}
          </button>
          {kind !== 'other' ? (
            inAppViewer ? (
              <button
                type="button"
                onClick={() => { if (inline.url) setViewerOpen(true); }}
                disabled={!inline.url}
                data-testid="artifact-open-new-tab"
                className={`twin-button twin-button-secondary ${inline.url ? '' : 'opacity-40'}`}
              >
                {t('mobile.artifact.openNewTab')}
              </button>
            ) : (
              <a
                href={inline.url ?? undefined}
                target="_blank"
                rel="noopener noreferrer"
                onClick={(event) => { if (!inline.url) event.preventDefault(); }}
                aria-disabled={!inline.url}
                data-testid="artifact-open-new-tab"
                className={`twin-button twin-button-secondary ${inline.url ? '' : 'opacity-40'}`}
              >
                {t('mobile.artifact.openNewTab')}
              </a>
            )
          ) : null}
        </div>
        {saveFeedback ? (
          <p className={`mb-2 text-xs ${saveFeedback.kind === 'err' ? 'text-red-600' : 'text-[var(--text-secondary)]'}`} role="status" data-testid="artifact-save-feedback">
            {saveFeedback.text}
          </p>
        ) : null}
        {shareState ? (
          <p className={`mb-2 text-xs ${shareState === 'failed' ? 'text-red-600' : 'text-[var(--text-secondary)]'}`} role="status">
            {t(`mobile.artifact.${shareState === 'failed' ? 'shareFailed' : shareState === 'shared' ? 'shareSucceeded' : 'linkCopied'}`)}
          </p>
        ) : null}
        {loading ? <p className="py-6 text-center text-sm text-[var(--text-secondary)]">{t('mobile.artifact.loading')}</p> : null}
        {!loading && failed ? (
          <p className="twin-notice twin-notice-error" role="alert">{t('mobile.artifact.previewFailed')}</p>
        ) : null}
        {!loading && !failed && kind === 'image' && inline.url ? (
          <img
            src={inline.url}
            alt={filename}
            onError={() => setImageFailed(true)}
            data-testid="artifact-image"
            className="mx-auto max-h-[60dvh] max-w-full rounded-lg object-contain"
          />
        ) : null}
        {!loading && !failed && kind === 'pdf' && inline.url ? (
          <iframe
            src={inline.url}
            title={t('mobile.artifact.pdfTitle', { name: filename })}
            data-testid="artifact-pdf"
            className="h-[60dvh] w-full rounded-lg border border-[var(--border-color)] bg-white"
          />
        ) : null}
        {!loading && !failed && kind === 'markdown' && document.text !== null ? (
          <div data-testid="artifact-markdown" className="max-h-[60dvh] overflow-y-auto rounded-lg bg-[var(--bg-main)] p-3">
            <MarkdownContent content={document.text} compact disableDirectActions />
          </div>
        ) : null}
        {!loading && !failed && kind === 'html' && inline.url ? (
          <iframe
            src={inline.url}
            title={filename}
            data-testid="artifact-html"
            className="h-[60dvh] w-full rounded-lg border border-[var(--border-color)] bg-white"
          />
        ) : null}
        {kind === 'other' ? (
          <p className="py-4 text-sm text-[var(--text-secondary)]">{t('mobile.artifact.otherBody')}</p>
        ) : null}
        {download.error ? <p className="mt-2 text-xs text-red-600" role="alert">{t('mobile.artifact.downloadFailed')}</p> : null}
        {viewerOpen && inline.url ? (
          <div
            className="fixed inset-0 z-[70] flex flex-col bg-black"
            role="dialog"
            aria-modal="true"
            aria-label={filename}
            data-testid="artifact-viewer"
          >
            <div
              className="flex items-center gap-2 px-2 pb-2"
              style={{ paddingTop: 'calc(env(safe-area-inset-top) + 8px)' }}
            >
              <span className="min-w-0 flex-1 truncate px-2 text-[13px] leading-[18px] text-white/90">
                {filename}
              </span>
              <button
                type="button"
                onClick={() => setViewerOpen(false)}
                aria-label={t('mobile.artifact.close')}
                data-testid="artifact-viewer-close"
                className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-white active:bg-white/10"
              >
                <XMarkIcon className="h-6 w-6" aria-hidden />
              </button>
            </div>
            {kind === 'image' ? (
              <img
                src={inline.url}
                alt={filename}
                className="min-h-0 w-full flex-1 object-contain"
                data-testid="artifact-viewer-image"
              />
            ) : (
              <iframe
                src={inline.url}
                title={filename}
                className="min-h-0 w-full flex-1 border-0 bg-white"
                data-testid="artifact-viewer-frame"
              />
            )}
          </div>
        ) : null}
      </div>
    </BottomSheet>
  );
}
