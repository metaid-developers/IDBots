import { createPainter, HEIGHT, WIDTH, resting, type Gesture, type Worksite } from './scenery';

export interface Direction { site: Worksite; gesture: Gesture; active: boolean }

export function directCanvas(canvas: HTMLCanvasElement, initial: Direction) {
  const context = canvas.getContext('2d', { alpha: false });
  const staticLayer = document.createElement('canvas');
  staticLayer.width = WIDTH;
  staticLayer.height = HEIGHT;
  const backdrop = staticLayer.getContext('2d');
  if (!context || !backdrop) return null;
  const paint = createPainter(context, backdrop);
  const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
  let direction = initial;
  let visible = typeof IntersectionObserver === 'undefined';
  let disposed = false;
  let elapsed = 1.42;
  let lastTick: number | undefined;
  let frame: number | undefined;
  const draw = () => paint(direction.site, direction.gesture, elapsed);
  const canPlay = () => !disposed && visible && !document.hidden && !motion.matches
    && direction.active && !resting(direction.gesture);

  function tick(now: number) {
    frame = undefined;
    if (!canPlay()) return;
    if (lastTick === undefined) lastTick = now;
    const delta = now - lastTick;
    // A pixel animation reads well at 15 fps, even on a high refresh display.
    // Never catch up with a burst of frames after the app returns.
    if (delta >= 1000 / 15 - 1) {
      lastTick = now;
      elapsed += Math.min(delta, 120) / 1000;
      draw();
    }
    frame = requestAnimationFrame(tick);
  }

  function sync() {
    if (canPlay()) {
      if (frame === undefined) frame = requestAnimationFrame(tick);
    } else {
      if (frame !== undefined) cancelAnimationFrame(frame);
      lastTick = frame = undefined;
    }
  }
  const observer = typeof IntersectionObserver !== 'undefined'
    ? new IntersectionObserver(entries => { visible = !!entries[entries.length - 1]?.isIntersecting; sync(); })
    : undefined;
  observer?.observe(canvas);
  document.addEventListener('visibilitychange', sync);
  motion.addEventListener('change', sync);
  draw();
  sync();

  return {
    update(next: Direction) {
      if (disposed) return;
      const changed = direction.site !== next.site || direction.gesture !== next.gesture;
      direction = next;
      if (changed) draw();
      sync();
    },
    dispose() {
      disposed = true;
      sync();
      observer?.disconnect();
      document.removeEventListener('visibilitychange', sync);
      motion.removeEventListener('change', sync);
    },
  };
}
