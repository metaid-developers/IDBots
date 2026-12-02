import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowDownTrayIcon, XMarkIcon } from '@heroicons/react/24/outline';
import { isMobileBridgeRuntime, resolveLocalFileUrl } from '@/services/localFileUrl';
import { t } from '../../../i18n';
import type { MobileMediaItem } from '../../../../main/shared/mobileMediaCard';
import { useNativeBackHandler } from '../../hooks/useNativeBackHandler';
import { usePinnedMediaUrl } from './usePinnedMediaUrl';

const MIN_SCALE = 1;
const MAX_SCALE = 4;
const DOUBLE_TAP_SCALE = 2.5;
const DOUBLE_TAP_MS = 300;
const DOUBLE_TAP_MAX_MOVE_PX = 10;
const SWIPE_CLOSE_PX = 120;
const DIRECTION_LOCK_PX = 8;
const RUBBER_BAND = 0.35;
const SETTLE_MS = 200;
/** Backdrop fade: fully transparent at this drag-down distance. */
const BACKDROP_FADE_PX = 300;

interface PointerTrack {
  startX: number;
  startY: number;
  x: number;
  y: number;
}

function clampPan(scale: number, pan: { x: number; y: number }, stage: { width: number; height: number }): { x: number; y: number } {
  if (scale <= 1) return { x: 0, y: 0 };
  const maxX = ((scale - 1) * stage.width) / 2;
  const maxY = ((scale - 1) * stage.height) / 2;
  return {
    x: Math.min(maxX, Math.max(-maxX, pan.x)),
    y: Math.min(maxY, Math.max(-maxY, pan.y)),
  };
}

function ViewerImage({ item, transformStyle, animating, onTapBackdrop }: {
  item: MobileMediaItem;
  transformStyle: string;
  animating: boolean;
  onTapBackdrop: () => void;
}): JSX.Element {
  const { url, error, retry } = usePinnedMediaUrl(item.path);
  const [failed, setFailed] = useState(false);
  const retried = useRef(false);

  useEffect(() => {
    retried.current = false;
    setFailed(false);
  }, [item.path]);

  const showError = failed || (error && !url);

  return (
    <>
      {!url && !showError ? (
        <div className="flex h-full w-full items-center justify-center" onClick={onTapBackdrop}>
          <div className="h-10 w-10 animate-pulse rounded-full bg-white/20" aria-hidden />
        </div>
      ) : null}
      {showError ? (
        <div className="flex h-full w-full flex-col items-center justify-center gap-2 text-white/80">
          <span className="text-[13px]">{t('mobile.media.loadFailed')}</span>
          <button
            type="button"
            className="rounded-full border border-white/40 px-3 py-1 text-[13px] text-white"
            onClick={(event) => {
              event.stopPropagation();
              retried.current = false;
              setFailed(false);
              retry();
            }}
          >
            {t('mobile.media.retry')}
          </button>
        </div>
      ) : null}
      {url && !showError ? (
        <img
          src={url}
          alt={t('mobile.media.imageAlt', { name: item.name })}
          draggable={false}
          className="max-h-full max-w-full select-none object-contain"
          style={{
            transform: transformStyle,
            transition: animating ? `transform ${SETTLE_MS}ms ease-out` : 'none',
            touchAction: 'none',
          }}
          onClick={(event) => event.stopPropagation()}
          onError={() => {
            if (!retried.current) {
              retried.current = true;
              retry();
              return;
            }
            setFailed(true);
          }}
          data-media-viewer-image="true"
        />
      ) : null}
    </>
  );
}

interface GestureState {
  mode: 'none' | 'swipe' | 'pan' | 'pinch';
  direction: 'none' | 'horizontal' | 'vertical';
  startPan: { x: number; y: number };
  startScale: number;
  pinchDistance: number;
  pinchMid0: { x: number; y: number };
  pinchPan0: { x: number; y: number };
  lastTapAt: number;
}

/**
 * Fullscreen image viewer for a media card's images. Pointer-event gestures,
 * no dependency: horizontal swipe follows the finger (rubber-banded at the
 * first/last image) and settles animated into the neighbor or back; drag
 * down at 1× fades the backdrop and closes past 120px; double-tap (both
 * taps under 10px of movement, under 300ms apart) zooms 1× ↔ 2.5× at the
 * tap point; pinch zooms 1–4× anchored at the finger midpoint; pan while
 * zoomed. Escape/arrows and the Android back button work too.
 */
export function MediaViewer({ items, initialIndex, onClose, onSave, feedback, saving = false }: {
  items: MobileMediaItem[];
  initialIndex: number;
  onClose: () => void;
  onSave: (item: MobileMediaItem) => void;
  feedback: string | null;
  saving?: boolean;
}): JSX.Element {
  const [index, setIndex] = useState(initialIndex);
  const [scale, setScale] = useState(MIN_SCALE);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  /** Live finger-follow offsets at 1× (horizontal swipe / vertical close drag). */
  const [drag, setDrag] = useState({ x: 0, y: 0 });
  const [animating, setAnimating] = useState(false);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const settleTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pointers = useRef(new Map<number, PointerTrack>());
  const gesture = useRef<GestureState>({
    mode: 'none',
    direction: 'none',
    startPan: { x: 0, y: 0 },
    startScale: 1,
    pinchDistance: 0,
    pinchMid0: { x: 0, y: 0 },
    pinchPan0: { x: 0, y: 0 },
    lastTapAt: 0,
  });

  const item = items[Math.min(index, items.length - 1)];
  const zoomed = scale > 1.01;

  const resetTransform = useCallback(() => {
    setScale(MIN_SCALE);
    setPan({ x: 0, y: 0 });
    setDrag({ x: 0, y: 0 });
  }, []);

  const goTo = useCallback((next: number) => {
    if (next < 0 || next >= items.length) return;
    setIndex(next);
    setScale(MIN_SCALE);
    setPan({ x: 0, y: 0 });
    // drag.x intentionally kept: the incoming image starts at the release
    // offset and settles back to center, reading as a continuous slide.
  }, [items.length]);

  const stageSize = useCallback(() => {
    const rect = stageRef.current?.getBoundingClientRect();
    return { width: rect?.width ?? window.innerWidth, height: rect?.height ?? window.innerHeight };
  }, []);

  /** Stage-center-relative coordinates of a client point. */
  const stagePoint = useCallback((clientX: number, clientY: number) => {
    const rect = stageRef.current?.getBoundingClientRect();
    const cx = (rect?.left ?? 0) + (rect?.width ?? window.innerWidth) / 2;
    const cy = (rect?.top ?? 0) + (rect?.height ?? window.innerHeight) / 2;
    return { x: clientX - cx, y: clientY - cy };
  }, []);

  const settleDragToZero = useCallback(() => {
    setAnimating(true);
    setDrag({ x: 0, y: 0 });
    if (settleTimer.current) clearTimeout(settleTimer.current);
    settleTimer.current = setTimeout(() => setAnimating(false), SETTLE_MS + 30);
  }, []);

  useEffect(() => () => {
    if (settleTimer.current) clearTimeout(settleTimer.current);
  }, []);

  // Android back button (priority above BottomSheet's 100).
  useNativeBackHandler(() => {
    onClose();
    return true;
  }, true, 200);

  // Pre-warm the signed attachment URL for the active image so tapping Save
  // does not stall waiting for a gateway:file:sign round-trip.
  useEffect(() => {
    if (!item || !isMobileBridgeRuntime()) return;
    void resolveLocalFileUrl(item.path, { disposition: 'attachment' }).catch(() => undefined);
  }, [item]);

  // Body scroll lock while open.
  useEffect(() => {
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = previous;
    };
  }, []);

  // Keyboard: Escape close, arrows navigate.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      } else if (event.key === 'ArrowLeft') {
        goTo(index - 1);
      } else if (event.key === 'ArrowRight') {
        goTo(index + 1);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [goTo, index, onClose]);

  const pinchMidpoint = useCallback(() => {
    const values = [...pointers.current.values()];
    if (values.length < 2) return null;
    const midClientX = (values[0].x + values[1].x) / 2;
    const midClientY = (values[0].y + values[1].y) / 2;
    return {
      mid: stagePoint(midClientX, midClientY),
      distance: Math.hypot(values[0].x - values[1].x, values[0].y - values[1].y),
    };
  }, [stagePoint]);

  const applyPinch = useCallback(() => {
    const state = gesture.current;
    const current = pinchMidpoint();
    if (!current || state.pinchDistance <= 0) return;
    const nextScale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, state.startScale * (current.distance / state.pinchDistance)));
    // The image point under the pinch-start midpoint stays under the current
    // midpoint: pan = mid - ((mid0 - pan0) / scale0) * scale.
    const scale0 = state.startScale || 1;
    const nextPan = {
      x: current.mid.x - ((state.pinchMid0.x - state.pinchPan0.x) / scale0) * nextScale,
      y: current.mid.y - ((state.pinchMid0.y - state.pinchPan0.y) / scale0) * nextScale,
    };
    setScale(nextScale);
    setPan(clampPan(nextScale, nextPan, stageSize()));
  }, [pinchMidpoint, stageSize]);

  const zoomAtPoint = useCallback((clientX: number, clientY: number) => {
    const point = stagePoint(clientX, clientY);
    const stage = stageSize();
    const raw = {
      x: (0 - point.x) * (DOUBLE_TAP_SCALE - 1),
      y: (0 - point.y) * (DOUBLE_TAP_SCALE - 1),
    };
    setScale(DOUBLE_TAP_SCALE);
    setPan(clampPan(DOUBLE_TAP_SCALE, raw, stage));
    setDrag({ x: 0, y: 0 });
  }, [stagePoint, stageSize]);

  const onPointerDown = useCallback((event: React.PointerEvent) => {
    (event.target as Element).setPointerCapture?.(event.pointerId);
    pointers.current.set(event.pointerId, { startX: event.clientX, startY: event.clientY, x: event.clientX, y: event.clientY });
    const state = gesture.current;
    if (pointers.current.size === 2) {
      const current = pinchMidpoint();
      state.mode = 'pinch';
      state.startScale = scale;
      state.pinchDistance = current?.distance ?? 0;
      state.pinchMid0 = current?.mid ?? { x: 0, y: 0 };
      state.pinchPan0 = { ...pan };
      state.lastTapAt = 0;
      return;
    }
    if (pointers.current.size === 1) {
      state.mode = zoomed ? 'pan' : 'swipe';
      state.direction = 'none';
      state.startPan = { ...pan };
    }
  }, [pan, pinchMidpoint, scale, zoomed]);

  const onPointerMove = useCallback((event: React.PointerEvent) => {
    const track = pointers.current.get(event.pointerId);
    if (!track) return;
    track.x = event.clientX;
    track.y = event.clientY;
    const state = gesture.current;
    if (state.mode === 'pinch') {
      applyPinch();
      return;
    }
    if (state.mode === 'pan') {
      const next = {
        x: state.startPan.x + (track.x - track.startX),
        y: state.startPan.y + (track.y - track.startY),
      };
      setPan(clampPan(scale, next, stageSize()));
      return;
    }
    if (state.mode === 'swipe') {
      const dx = track.x - track.startX;
      const dy = track.y - track.startY;
      if (state.direction === 'none') {
        if (Math.max(Math.abs(dx), Math.abs(dy)) < DIRECTION_LOCK_PX) return;
        state.direction = Math.abs(dx) >= Math.abs(dy) ? 'horizontal' : 'vertical';
      }
      if (state.direction === 'horizontal') {
        // Rubber-band at the first/last image.
        const atStart = index <= 0 && dx > 0;
        const atEnd = index >= items.length - 1 && dx < 0;
        const effective = atStart || atEnd ? dx * RUBBER_BAND : dx;
        setDrag({ x: effective, y: 0 });
      } else {
        setDrag({ x: 0, y: dy });
      }
    }
  }, [applyPinch, index, items.length, scale, stageSize]);

  const onPointerUp = useCallback((event: React.PointerEvent) => {
    const state = gesture.current;
    const track = pointers.current.get(event.pointerId);
    pointers.current.delete(event.pointerId);

    if (state.mode === 'pinch') {
      if (pointers.current.size < 2) {
        state.mode = 'none';
        if (scale <= 1.05) resetTransform();
      }
      return;
    }

    const mode = state.mode;
    state.mode = 'none';
    if (!track) return;

    const dx = track.x - track.startX;
    const dy = track.y - track.startY;
    const moved = Math.hypot(dx, dy);

    // Tap detection first — a tap qualifies only when BOTH taps in the pair
    // moved under 10px (lastTapAt is only ever set by a qualifying tap), so
    // a tap followed by a quick swipe never zooms.
    if (mode === 'swipe' || mode === 'pan') {
      if (moved < DOUBLE_TAP_MAX_MOVE_PX) {
        const now = Date.now();
        if (state.lastTapAt > 0 && now - state.lastTapAt < DOUBLE_TAP_MS) {
          state.lastTapAt = 0;
          setDrag({ x: 0, y: 0 });
          if (zoomed) {
            resetTransform();
          } else {
            zoomAtPoint(track.x, track.y);
          }
          return;
        }
        state.lastTapAt = now;
      } else {
        state.lastTapAt = 0;
      }
    }

    if (mode !== 'swipe') {
      return;
    }

    if (state.direction === 'horizontal') {
      const width = stageSize().width;
      const fastFlick = Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.2;
      const farEnough = Math.abs(dx) > width * 0.2 && Math.abs(dx) > Math.abs(dy);
      if (fastFlick || farEnough) {
        goTo(dx < 0 ? index + 1 : index - 1);
      }
      // Either way the drag settles back to zero — after goTo it is the new
      // image sliding in, otherwise the same image snapping back.
      settleDragToZero();
      return;
    }
    if (state.direction === 'vertical') {
      if (dy > SWIPE_CLOSE_PX && Math.abs(dy) > Math.abs(dx)) {
        onClose();
        return;
      }
      settleDragToZero();
      return;
    }
    // No direction lock: an almost-still press — nothing to settle.
    setDrag({ x: 0, y: 0 });
  }, [goTo, index, onClose, resetTransform, scale, settleDragToZero, stageSize, zoomAtPoint, zoomed]);

  const caption = useMemo(() => item?.caption, [item]);

  if (!item) return <></>;

  const transformStyle = `translate(${pan.x + drag.x}px, ${pan.y + drag.y}px) scale(${scale})`;
  const dragDown = Math.max(0, drag.y);
  const backdropOpacity = zoomed || dragDown === 0 ? 1 : Math.max(0, 1 - dragDown / BACKDROP_FADE_PX);

  const viewer = (
    <div
      className="fixed inset-0 z-[60]"
      data-media-viewer="true"
      style={{
        paddingTop: 'env(safe-area-inset-top)',
        paddingBottom: 'env(safe-area-inset-bottom)',
        backgroundColor: `rgba(0, 0, 0, ${backdropOpacity})`,
      }}
    >
      <div
        ref={stageRef}
        className="relative flex h-full w-full items-center justify-center overflow-hidden"
        style={{ touchAction: 'none' }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        data-media-viewer-stage="true"
      >
        <ViewerImage
          key={`${item.path}-${index}`}
          item={item}
          transformStyle={transformStyle}
          animating={animating}
          onTapBackdrop={onClose}
        />
      </div>

      <div
        className="pointer-events-none absolute inset-x-0 top-0 z-10 flex items-center justify-between bg-gradient-to-b from-black/65 to-transparent px-2 pb-4 pt-2"
        style={{ paddingTop: 'calc(env(safe-area-inset-top) + 8px)' }}
      >
        <button
          type="button"
          aria-label={t('mobile.media.close')}
          className="pointer-events-auto flex h-11 w-11 items-center justify-center rounded-full text-white active:bg-white/10"
          onClick={onClose}
          data-media-viewer-close="true"
        >
          <XMarkIcon className="h-6 w-6" aria-hidden />
        </button>
        {items.length > 1 ? (
          <span className="text-[13px] tabular-nums text-white/90 drop-shadow" data-media-viewer-counter="true">
            {t('mobile.media.counter', { index: index + 1, total: items.length })}
          </span>
        ) : null}
        <span className="h-11 w-11" aria-hidden />
      </div>

      <div
        className="pointer-events-none absolute inset-x-0 bottom-0 z-10 flex items-end gap-3 bg-gradient-to-t from-black/80 via-black/45 to-transparent px-4 pb-3 pt-8"
        style={{ paddingBottom: 'calc(env(safe-area-inset-bottom) + 12px)' }}
      >
        <div className="min-w-0 flex-1">
          {caption ? (
            <div className="text-[13px] leading-[18px] text-white/95 drop-shadow line-clamp-2" data-media-viewer-caption="true">{caption}</div>
          ) : null}
          {feedback ? (
            <div
              className="mt-1.5 inline-block rounded-full bg-black/60 px-2.5 py-1 text-[12px] font-medium leading-[16px] text-white backdrop-blur-sm"
              role="status"
              data-media-save-feedback="true"
            >
              {feedback}
            </div>
          ) : null}
        </div>
        <button
          type="button"
          disabled={saving}
          aria-busy={saving}
          className="pointer-events-auto flex h-11 shrink-0 items-center gap-1.5 rounded-full bg-black/45 px-4 text-[13px] font-medium text-white ring-1 ring-white/25 backdrop-blur-sm active:bg-black/65 disabled:opacity-75"
          onClick={() => onSave(item)}
          data-media-viewer-save="true"
        >
          {saving ? (
            <span className="h-4 w-4 animate-spin rounded-full border-2 border-white/35 border-t-white" aria-hidden />
          ) : (
            <ArrowDownTrayIcon className="h-[18px] w-[18px]" aria-hidden />
          )}
          {saving ? t('mobile.media.saving') : t('mobile.media.save')}
        </button>
      </div>
    </div>
  );

  if (typeof document === 'undefined' || !document.body) {
    return viewer;
  }
  return createPortal(viewer, document.body);
}
