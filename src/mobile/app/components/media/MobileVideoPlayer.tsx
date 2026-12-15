import { useCallback, useEffect, useRef, useState, type SyntheticEvent } from 'react';
import { createPortal } from 'react-dom';
import { ArrowDownTrayIcon, ArrowPathIcon, ExclamationTriangleIcon, XMarkIcon } from '@heroicons/react/24/outline';
import { t } from '../../../i18n';
import { getNativeAdapter } from '../../../native/nativeAdapter';
import type { MobileMediaItem } from '../../../../main/shared/mobileMediaCard';
import { useNativeBackHandler } from '../../hooks/useNativeBackHandler';
import { useAutoRetry } from './useAutoRetry';
import { usePinnedMediaUrl } from './usePinnedMediaUrl';
import {
  allowNativeVideoFullscreen,
  exitFullscreen,
  readFullscreenElement,
  requestVideoFullscreen,
  type VideoFullscreenMethod,
  type VideoNativeState,
  type VideoOrientation,
  NATIVE_FULLSCREEN_DISMISSED_OPACITY,
  NATIVE_FULLSCREEN_RELEASE_MS,
  releaseWaitsForEmbedder,
  videoChromeInsets,
} from './videoFullscreen';

/** A native fullscreen that is left again inside this window was never really granted. */
export const NATIVE_FULLSCREEN_SETTLE_MS = 700;
/** A request that neither resolves nor rejects inside this window counts as refused. */
const NATIVE_FULLSCREEN_TIMEOUT_MS = 1500;
const ROTATE_HINT_MS = 3500;
/** Shorter positions are not worth resuming: the clip restarts from the top. */
export const VIDEO_RESUME_MIN_SECONDS = 1;

type WebkitVideo = HTMLVideoElement & {
  webkitDisplayingFullscreen?: boolean;
  webkitExitFullscreen?: () => void;
};

export interface MobileVideoPlayerResult {
  time: number;
  ended: boolean;
}

function whenVideoMetadata(video: HTMLVideoElement | null): Promise<void> {
  if (!video || video.readyState >= 1) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      video.removeEventListener('loadedmetadata', done);
      video.removeEventListener('error', done);
      resolve();
    };
    video.addEventListener('loadedmetadata', done);
    video.addEventListener('error', done);
  });
}

function isPortraitViewport(): boolean {
  return typeof window !== 'undefined' && window.innerHeight > window.innerWidth;
}

/**
 * Fullscreen video player for a media card. Opens fullscreen by default: the
 * stage goes native through the Fullscreen API where it works (close/save
 * chrome stays visible), the video itself on iPhone. When the platform
 * refuses — an Android shell predating the fullscreen build, an in-app
 * browser without a custom-view host — the same stage stays as a
 * viewport-filling player, so a tap never ends in "nothing happened".
 *
 * Leaving native fullscreen (controls' exit button, Done, the Android back
 * key) closes the player; the Android back key and Escape close the
 * viewport player too. Closing dismisses the player at once but unmounts
 * it only after the embedder released native fullscreen.
 */
export function MobileVideoPlayer({ item, initialTime = 0, orientation = 'auto', onClosing, onClose, onSave, feedback, saving = false }: {
  item: MobileMediaItem;
  /** Resume position from an earlier viewing, in seconds. */
  initialTime?: number;
  orientation?: VideoOrientation;
  /** The owner is done with the player: the result is final and another video may open at once. */
  onClosing: (result: MobileVideoPlayerResult) => void;
  /** The player may unmount now — the embedder has let go of native fullscreen. */
  onClose: () => void;
  onSave: (item: MobileMediaItem) => void;
  feedback: string | null;
  saving?: boolean;
}): JSX.Element {
  const { url, error, retry } = usePinnedMediaUrl(item.path);
  const { failed, onMediaError, manualRetry } = useAutoRetry(retry, item.path);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const onClosingRef = useRef(onClosing);
  onClosingRef.current = onClosing;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const [native, setNativeState] = useState<VideoNativeState>('idle');
  const nativeRef = useRef<VideoNativeState>('idle');
  const method = useRef<VideoFullscreenMethod | null>(null);
  const ended = useRef(false);
  const resumeAt = useRef(initialTime);
  const settleTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hintTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hintShown = useRef(false);
  const userPaused = useRef(false);
  /** Pause events the unmount cleanup itself caused — not the owner's choice. */
  const teardownPauses = useRef(0);
  const [hintVisible, setHintVisible] = useState(false);
  const [portraitViewport, setPortraitViewport] = useState(false);
  /** Dismissed for the owner; the video element stays mounted until the embedder lets go of it. */
  const closing = useRef(false);
  const [dismissed, setDismissed] = useState(false);
  const releaseTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** True on the Android shell, which insets its fullscreen view to the cutout-safe area itself. */
  const [shellInsetsFullscreen, setShellInsetsFullscreen] = useState(false);

  const setNative = useCallback((next: VideoNativeState) => {
    nativeRef.current = next;
    setNativeState(next);
  }, []);

  const clearSettle = useCallback(() => {
    if (settleTimer.current) clearTimeout(settleTimer.current);
    settleTimer.current = null;
  }, []);

  const inNativeFullscreen = useCallback(() => {
    const element = readFullscreenElement(document);
    if (element === stageRef.current || element === videoRef.current) return true;
    const video = videoRef.current as WebkitVideo | null;
    return method.current === 'video-webkit' && video?.webkitDisplayingFullscreen === true;
  }, []);

  /** Accepted natively: unless the platform backs out within the settle window, we are live. */
  const armSettle = useCallback(() => {
    clearSettle();
    if (closing.current) return;
    // webkitEnterFullscreen reports no document state; its returning is the acceptance.
    if (method.current !== 'video-webkit' && !inNativeFullscreen()) {
      setNative('none');
      return;
    }
    setNative('pending');
    settleTimer.current = setTimeout(() => {
      settleTimer.current = null;
      if (closing.current || nativeRef.current !== 'pending') return;
      setNative(inNativeFullscreen() ? 'active' : 'none');
    }, NATIVE_FULLSCREEN_SETTLE_MS);
  }, [clearSettle, inNativeFullscreen, setNative]);

  /**
   * Unmounts the player once the embedder has had the release delay to let go of the
   * fullscreen — see videoFullscreen.ts. The count starts here, so a confirmed exit that
   * arrives later simply starts it afresh.
   */
  const scheduleRelease = useCallback(() => {
    if (releaseTimer.current) clearTimeout(releaseTimer.current);
    releaseTimer.current = setTimeout(() => {
      releaseTimer.current = null;
      onCloseRef.current();
    }, NATIVE_FULLSCREEN_RELEASE_MS);
  }, []);

  /**
   * Dismisses the player: gone for the owner at once, but the video element outlives native
   * fullscreen — see videoFullscreen.ts.
   */
  const close = useCallback(() => {
    if (closing.current) return;
    closing.current = true;
    const video = videoRef.current as WebkitVideo | null;
    const time = video && Number.isFinite(video.currentTime) ? video.currentTime : initialTime;
    if (video) video.pause();
    const element = readFullscreenElement(document);
    const stageIsFullscreen = element === stageRef.current || element === videoRef.current;
    // The stage leaves the screen as the fullscreen element: hiding it first would only flash
    // the black backdrop, so it is hidden with the confirmed exit instead.
    if (!stageIsFullscreen) setDismissed(true);
    if (stageIsFullscreen) exitFullscreen(document);
    else if (method.current === 'video-webkit' && video?.webkitDisplayingFullscreen) video.webkitExitFullscreen?.();
    onClosingRef.current({ time, ended: ended.current });
    // A native exit is confirmed by the fullscreen listeners below, which start the delay afresh.
    if (releaseWaitsForEmbedder(nativeRef.current)) scheduleRelease();
    else onCloseRef.current();
  }, [initialTime, scheduleRelease]);

  // Android back button (priority above BottomSheet's 100); a dismissed player leaves the key to the page.
  useNativeBackHandler(() => {
    if (closing.current) return false;
    close();
    return true;
  }, true, 200);

  const onLeftNative = useCallback(() => {
    if (closing.current) {
      // The exit is confirmed: hide what is left of the player and count the release delay from here.
      setDismissed(true);
      scheduleRelease();
      return;
    }
    if (nativeRef.current === 'requesting' || nativeRef.current === 'pending') {
      // Granted and revoked in the same breath: the embedder refuses fullscreen.
      clearSettle();
      setNative('none');
    } else if (nativeRef.current === 'active') {
      close();
    }
  }, [clearSettle, close, scheduleRelease, setNative]);

  // Native fullscreen entry, once per open. A click-triggered mount commits
  // synchronously, so this still runs inside the tap's user activation.
  useEffect(() => {
    const stage = stageRef.current;
    const video = videoRef.current;
    const adapter = getNativeAdapter();
    const capabilities = adapter.getCapabilities();
    const allowed = allowNativeVideoFullscreen({
      isNative: adapter.isNative,
      platform: adapter.getPlatform(),
      videoFullscreen: capabilities.videoFullscreen === true,
    });
    setShellInsetsFullscreen(adapter.getPlatform() === 'android' && capabilities.videoFullscreen === true);
    if (!stage || !video || !allowed) {
      setNative('none');
      return undefined;
    }
    let cancelled = false;
    setNative('requesting');
    void (async () => {
      if (capabilities.videoFullscreen) await adapter.prepareVideoFullscreen(orientation);
      if (cancelled) return;
      const entered = await requestVideoFullscreen({ root: stage, video }, {
        allowStandard: true,
        // iOS WKWebView: the WebKit video request must go first, before a
        // hanging element-fullscreen attempt spends the tap's user activation.
        webkitVideoFirst: adapter.getPlatform() === 'ios',
        timeoutMs: NATIVE_FULLSCREEN_TIMEOUT_MS,
        waitForVideoMetadata: () => whenVideoMetadata(video),
      });
      if (cancelled) return;
      if (!entered) {
        setNative('none');
        return;
      }
      method.current = entered;
      armSettle();
    })();
    return () => {
      cancelled = true;
    };
  }, [armSettle, orientation, setNative]);

  // Leaving native fullscreen closes the player; a late grant after the
  // request was given up on still counts.
  useEffect(() => {
    const video = videoRef.current;
    const onFullscreenChange = () => {
      const element = readFullscreenElement(document);
      if (element === stageRef.current || element === videoRef.current) {
        // Still fullscreen once closing was asked for: the exit was lost, or a late grant arrived.
        if (closing.current) exitFullscreen(document);
        else if (nativeRef.current === 'none') armSettle();
        return;
      }
      if (!element) onLeftNative();
    };
    const onWebKitEndFullscreen = () => {
      if (method.current === 'video-webkit') onLeftNative();
    };
    document.addEventListener('fullscreenchange', onFullscreenChange);
    document.addEventListener('webkitfullscreenchange', onFullscreenChange);
    video?.addEventListener('webkitendfullscreen', onWebKitEndFullscreen);
    return () => {
      document.removeEventListener('fullscreenchange', onFullscreenChange);
      document.removeEventListener('webkitfullscreenchange', onFullscreenChange);
      video?.removeEventListener('webkitendfullscreen', onWebKitEndFullscreen);
    };
  }, [armSettle, onLeftNative, url, failed]);

  // Start playback on mount, and resume through React StrictMode's simulated
  // remount in dev builds; a pause the owner chose themselves stays paused.
  // Unmount stops playback and never leaves the native player behind.
  useEffect(() => {
    const video = videoRef.current as WebkitVideo | null;
    if (video && !userPaused.current) void video.play().catch(() => undefined);
    return () => {
      if (!video) return;
      if (!video.paused) {
        teardownPauses.current += 1;
        video.pause();
      }
      if (video.webkitDisplayingFullscreen) video.webkitExitFullscreen?.();
    };
  }, []);

  useEffect(() => () => {
    clearSettle();
    if (hintTimer.current) clearTimeout(hintTimer.current);
    if (releaseTimer.current) clearTimeout(releaseTimer.current);
  }, [clearSettle]);

  // Escape closes the viewport player (native fullscreen exits on its own).
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        close();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [close]);

  // Body scroll lock while the player is up; a dismissed one no longer holds the page.
  useEffect(() => {
    if (dismissed) return undefined;
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = previous;
    };
  }, [dismissed]);

  useEffect(() => {
    const update = () => setPortraitViewport(isPortraitViewport());
    update();
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, []);

  const onVideoError = useCallback(() => {
    const video = videoRef.current;
    if (video) resumeAt.current = video.currentTime;
    onMediaError();
  }, [onMediaError]);

  const onLoadedMetadata = useCallback((event: SyntheticEvent<HTMLVideoElement>) => {
    const video = event.currentTarget;
    const target = resumeAt.current;
    if (target >= VIDEO_RESUME_MIN_SECONDS && Number.isFinite(video.duration) && target < video.duration - 1) {
      video.currentTime = target;
    }
    void video.play().catch(() => undefined);
    if (video.videoWidth > video.videoHeight && !hintShown.current) {
      hintShown.current = true;
      setHintVisible(true);
      hintTimer.current = setTimeout(() => setHintVisible(false), ROTATE_HINT_MS);
    }
  }, []);

  // Without native fullscreen a landscape clip is letterboxed on a portrait phone.
  const showRotateHint = hintVisible && native === 'none' && portraitViewport;
  // Once the Android shell hosts the stage, it has already kept every edge clear.
  const chrome = videoChromeInsets(shellInsetsFullscreen && (native === 'pending' || native === 'active'));

  const player = (
    <div
      className="fixed inset-0 z-[60] bg-black"
      // Invisible to the eye but still painted: the embedder rebuilds its drawing path while
      // the stage lingers here, and a video that stops being painted at that moment crashes
      // it just like a removed one.
      style={dismissed ? { opacity: NATIVE_FULLSCREEN_DISMISSED_OPACITY, pointerEvents: 'none' } : undefined}
      role="dialog"
      aria-modal={dismissed ? undefined : 'true'}
      aria-hidden={dismissed ? 'true' : undefined}
      aria-label={t('mobile.media.videoLabel', { name: item.name })}
      data-media-video-player="true"
      data-media-video-dismissed={dismissed ? 'true' : undefined}
      data-native-fullscreen={native === 'active' ? 'true' : 'false'}
    >
      <div ref={stageRef} className="relative h-full w-full overflow-hidden bg-black" data-media-video-stage="true">
        {!url && !error && !failed ? (
          <div className="absolute inset-0 flex items-center justify-center" aria-hidden="true">
            <div className="h-10 w-10 animate-pulse rounded-full bg-white/20" />
          </div>
        ) : null}
        {failed || (error && !url) ? (
          <div
            className="absolute inset-0 flex flex-col items-center justify-center gap-2 text-white/80"
            data-media-error="true"
          >
            <ExclamationTriangleIcon className="h-6 w-6" aria-hidden />
            <span className="text-[13px]">{t('mobile.media.loadFailed')}</span>
            <button
              type="button"
              className="rounded-full border border-white/40 px-3 py-1 text-[13px] text-white"
              onClick={manualRetry}
            >
              {t('mobile.media.retry')}
            </button>
          </div>
        ) : null}
        {url && !failed ? (
          // Full bleed: only the chrome steps around cutouts, the picture keeps the whole screen.
          <div className="absolute inset-0 flex items-center justify-center">
            <video
              ref={videoRef}
              src={`${url}#t=0.001`}
              controls
              playsInline
              autoPlay
              preload="auto"
              className="h-full w-full bg-black object-contain"
              aria-label={t('mobile.media.videoLabel', { name: item.name })}
              data-media-video-element="true"
              onError={onVideoError}
              onLoadedMetadata={onLoadedMetadata}
              onPlay={() => {
                ended.current = false;
              }}
              onPause={() => {
                if (teardownPauses.current > 0) teardownPauses.current -= 1;
                else userPaused.current = true;
              }}
              onEnded={() => {
                ended.current = true;
              }}
            />
          </div>
        ) : null}

        <div
          className="pointer-events-none absolute inset-x-0 top-0 z-10 flex items-center gap-2 bg-gradient-to-b from-black/65 to-transparent pb-4"
          style={{ paddingTop: chrome.top, paddingLeft: chrome.left, paddingRight: chrome.right }}
        >
          <button
            type="button"
            aria-label={t('mobile.media.close')}
            className="pointer-events-auto flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-white active:bg-white/10"
            onClick={close}
            data-media-player-close="true"
          >
            <XMarkIcon className="h-6 w-6" aria-hidden />
          </button>
          <div
            className="min-w-0 flex-1 text-[13px] leading-[18px] text-white/90 drop-shadow line-clamp-1"
            data-media-player-caption="true"
          >
            {item.caption ?? item.name}
          </div>
          <button
            type="button"
            disabled={saving}
            aria-busy={saving}
            aria-label={saving ? t('mobile.media.saving') : t('mobile.media.save')}
            title={saving ? t('mobile.media.saving') : t('mobile.media.save')}
            data-media-player-save="true"
            className="pointer-events-auto flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-white active:bg-white/10 disabled:opacity-60"
            onClick={() => onSave(item)}
          >
            {saving ? (
              <span className="h-5 w-5 animate-spin rounded-full border-2 border-white/35 border-t-white" aria-hidden />
            ) : (
              <ArrowDownTrayIcon className="h-[20px] w-[20px]" aria-hidden />
            )}
          </button>
        </div>

        {feedback ? (
          <div
            className="pointer-events-none absolute left-2 z-10"
            style={{ top: chrome.feedbackTop }}
            role="status"
            data-media-save-feedback="true"
          >
            <span className="rounded-full bg-black/60 px-2.5 py-1 text-[12px] font-medium leading-[16px] text-white backdrop-blur-sm">
              {feedback}
            </span>
          </div>
        ) : null}

        {showRotateHint ? (
          <div
            className="pointer-events-none absolute inset-x-0 bottom-24 z-10 flex justify-center"
            data-media-video-rotate-hint="true"
          >
            <span className="flex items-center gap-1.5 rounded-full bg-black/60 px-3 py-1.5 text-[12px] text-white/90 backdrop-blur-sm">
              <ArrowPathIcon className="h-4 w-4" aria-hidden />
              {t('mobile.media.rotateHint')}
            </span>
          </div>
        ) : null}
      </div>
    </div>
  );

  if (typeof document === 'undefined' || !document.body) {
    return player;
  }
  return createPortal(player, document.body);
}
