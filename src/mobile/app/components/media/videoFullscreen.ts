/**
 * videoFullscreen — native fullscreen entry for the mobile video player.
 *
 * One ordered chain, every browser touch injectable for tests:
 *   1. the player stage through the Fullscreen API — keeps our close/save
 *      chrome visible (Android shell, Android browsers, iPad, desktop);
 *   2. the video itself through WebKit's `webkitEnterFullscreen()` — iPhone,
 *      where only a video can go fullscreen;
 *   3. the video itself through the Fullscreen API — newer iOS grants the
 *      standard method to <video> only.
 * On iOS the order flips (`webkitVideoFirst`): the video request goes first,
 * while the tap's user activation still holds, because element fullscreen in
 * WKWebView is unreliable and every awaited timeout before the WebKit request
 * spends that activation.
 *
 * Android shells older than the fullscreen-capable build dismiss every custom
 * view inside `onShowCustomView`: the request is granted and revoked in the
 * same breath. There the chain is skipped up front (`allowStandard: false`)
 * and the player stays a viewport overlay instead of flashing an empty
 * fullscreen. iOS shells are exempt because WKWebView presents video
 * fullscreen itself, with no shell code involved.
 *
 * Who keeps the chrome clear of a camera cutout: the Android shell insets
 * its fullscreen view to the cutout-safe area itself (`videoChromeInsets`),
 * everywhere else the player does it with the environment values.
 */

export type VideoOrientation = 'landscape' | 'portrait' | 'auto';

/**
 * idle → requesting → pending → active | none. `none` is the viewport player:
 * nothing native was accepted, or it was granted and revoked in the same breath.
 */
export type VideoNativeState = 'idle' | 'requesting' | 'pending' | 'active' | 'none';

/** Videos within ~10% of square keep whatever orientation the phone has. */
export function videoOrientationOf(width?: number, height?: number): VideoOrientation {
  if (!width || !height || !(width > 0) || !(height > 0)) return 'auto';
  const ratio = width / height;
  if (ratio >= 1.1) return 'landscape';
  if (ratio <= 1 / 1.1) return 'portrait';
  return 'auto';
}

export function allowNativeVideoFullscreen(env: {
  isNative: boolean;
  platform: 'android' | 'ios' | null;
  videoFullscreen: boolean;
}): boolean {
  if (!env.isNative) return true;
  if (env.platform === 'ios') return true;
  return env.videoFullscreen;
}

/**
 * How long the video element outlives its fullscreen element once the owner is done with the
 * player. Leaving native fullscreen makes the WebView destroy and rebuild the drawing path
 * its content goes through, and the fullscreen video has to sit that out: taken away or
 * hidden at the exit, it crashed the WebView (a null dereference on its VizWebView thread)
 * in about one open/close cycle in ten on an Android 15 emulator with WebView 124. The stage
 * therefore stays mounted — and painted, see NATIVE_FULLSCREEN_DISMISSED_OPACITY — for this
 * long after the exit.
 */
export const NATIVE_FULLSCREEN_RELEASE_MS = 1500;

/**
 * Opacity of the dismissed stage. Zero would un-paint the video, and Chromium releases the
 * decoder of an un-painted one — which is the state the WebView crashed in. At 0.001 the
 * stage is still painted while darkening the page behind it by less than one 8-bit level,
 * so the chat reads as back the moment the player is dismissed.
 */
export const NATIVE_FULLSCREEN_DISMISSED_OPACITY = 0.001;

/** Only the viewport player is free of the embedder; any native fullscreen attempt keeps the video mounted for the release delay. */
export function releaseWaitsForEmbedder(nativeState: VideoNativeState): boolean {
  return nativeState !== 'none';
}

/** Offsets of the player's chrome (close/save bar, save feedback) from the edges of its fullscreen element. */
export interface VideoChromeInsets {
  top: string;
  left: string;
  right: string;
  feedbackTop: string;
}

const CHROME_GAP_PX = 8;
const FEEDBACK_TOP_PX = 60;

/**
 * `shellInsetsFullscreen`: the Android shell shows the fullscreen view inside the
 * cutout-safe area and reports no cutout or system-bar insets to the page, so the chrome
 * only needs its own breathing room. Otherwise the fullscreen element reaches the screen
 * edges and the chrome steps around the cutout itself. (Older Android WebViews report the
 * cutout on a fixed edge whatever the rotation, so the web values are no substitute for
 * the shell's own inset.)
 */
export function videoChromeInsets(shellInsetsFullscreen: boolean): VideoChromeInsets {
  if (shellInsetsFullscreen) {
    return {
      top: `${CHROME_GAP_PX}px`,
      left: `${CHROME_GAP_PX}px`,
      right: `${CHROME_GAP_PX}px`,
      feedbackTop: `${FEEDBACK_TOP_PX}px`,
    };
  }
  const safe = (side: 'top' | 'left' | 'right') => `env(safe-area-inset-${side})`;
  return {
    top: `calc(${safe('top')} + ${CHROME_GAP_PX}px)`,
    left: `calc(${safe('left')} + ${CHROME_GAP_PX}px)`,
    right: `calc(${safe('right')} + ${CHROME_GAP_PX}px)`,
    feedbackTop: `calc(${safe('top')} + ${FEEDBACK_TOP_PX}px)`,
  };
}

export interface FullscreenHost {
  requestFullscreen?: () => Promise<void>;
  webkitRequestFullscreen?: () => void | Promise<void>;
  webkitEnterFullscreen?: () => void;
}

export interface VideoFullscreenTargets {
  /** The player stage: carries the close/save chrome. */
  root: FullscreenHost | null;
  /** The video element: iPhone and legacy WebKit fullscreen only this. */
  video: FullscreenHost | null;
}

export type VideoFullscreenMethod = 'root' | 'video-webkit' | 'video';

export interface VideoFullscreenDeps {
  /** False skips every Fullscreen API attempt (old Android shells). */
  allowStandard: boolean;
  /**
   * True tries `webkitEnterFullscreen` before the stage's Fullscreen API. iOS
   * WKWebView is why: element fullscreen there is unreliable, and every await
   * the standard request spends hanging or timing out burns the tap's user
   * activation, which the WebKit video request needs to still hold.
   */
  webkitVideoFirst?: boolean;
  /** Resolves once the video has metadata — `webkitEnterFullscreen` throws before that. */
  waitForVideoMetadata?(): Promise<void>;
  /** A request that neither resolves nor rejects inside this window counts as refused. */
  timeoutMs?: number;
}

/** True when the call neither throws nor rejects before the guard fires. */
async function accepted(request: () => void | Promise<void>, timeoutMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const outcome = Promise.resolve().then(request);
    const refused = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
    });
    return (await Promise.race([outcome.then(() => true), refused])) === true;
  } catch {
    return false;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function requestStandard(host: FullscreenHost | null, timeoutMs: number): Promise<boolean> {
  const standard = host?.requestFullscreen;
  if (typeof standard === 'function') return accepted(() => standard.call(host), timeoutMs);
  const prefixed = host?.webkitRequestFullscreen;
  if (typeof prefixed === 'function') return accepted(() => prefixed.call(host), timeoutMs);
  return false;
}

/**
 * Runs the chain and resolves with the method the platform accepted, or null
 * when nothing was — the caller then keeps the viewport player.
 */
export async function requestVideoFullscreen(
  targets: VideoFullscreenTargets,
  deps: VideoFullscreenDeps,
): Promise<VideoFullscreenMethod | null> {
  const timeoutMs = deps.timeoutMs ?? 1500;
  const enterWebkit = async (): Promise<boolean> => {
    const request = targets.video?.webkitEnterFullscreen;
    if (typeof request !== 'function') return false;
    try {
      await deps.waitForVideoMetadata?.();
    } catch {
      // No metadata: let the enter call below report the refusal.
    }
    return accepted(() => request.call(targets.video), timeoutMs);
  };
  if (deps.webkitVideoFirst && (await enterWebkit())) return 'video-webkit';
  if (deps.allowStandard && (await requestStandard(targets.root, timeoutMs))) return 'root';
  if (!deps.webkitVideoFirst && (await enterWebkit())) return 'video-webkit';
  if (deps.allowStandard && (await requestStandard(targets.video, timeoutMs))) return 'video';
  return null;
}

type FullscreenDocument = Document & {
  webkitFullscreenElement?: Element;
  webkitExitFullscreen?: () => Promise<void> | void;
};

export function readFullscreenElement(doc: Document): Element | null {
  return doc.fullscreenElement ?? (doc as FullscreenDocument).webkitFullscreenElement ?? null;
}

/** Leaves native fullscreen; the fullscreenchange listener owns what follows. */
export function exitFullscreen(doc: Document): void {
  if (!readFullscreenElement(doc)) return;
  try {
    if (typeof doc.exitFullscreen === 'function') {
      void doc.exitFullscreen().catch(() => undefined);
    } else {
      (doc as FullscreenDocument).webkitExitFullscreen?.();
    }
  } catch {
    // Already leaving.
  }
}
