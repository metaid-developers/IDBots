/** Logical pixels. The compositor scales this small fixed raster, never the host window. */
export const WIDTH = 360;
export const HEIGHT = 208;
export const TAU = Math.PI * 2;

export function sequence(seed: number) {
  let state = seed;
  return (limit: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor((state / 4294967296) * limit);
  };
}

export type Point = readonly [number, number];
export type Gesture = 'idle' | 'working' | 'read' | 'run' | 'research' | 'make'
  | 'verify' | 'waiting' | 'error' | 'done';

export interface Frame {
  time: number;
  gesture: Gesture;
  busy: boolean;
}

export const resting = (gesture: Gesture) =>
  gesture === 'waiting' || gesture === 'idle' || gesture === 'error' || gesture === 'done';

export class Ink {
  constructor(readonly ctx: CanvasRenderingContext2D) { ctx.imageSmoothingEnabled = false; }

  rect(x: number, y: number, w: number, h: number, color: string) {
    this.ctx.fillStyle = color;
    this.ctx.fillRect(Math.round(x), Math.round(y), Math.round(w), Math.round(h));
  }

  dot(x: number, y: number, color: string, size = 1) {
    this.rect(x, y, size, size, color);
  }

  gradient(x: number, y: number, w: number, h: number, ...colors: string[]) {
    const fill = this.ctx.createLinearGradient(0, y, 0, y + h);
    colors.forEach((color, i) => fill.addColorStop(i / (colors.length - 1), color));
    this.ctx.fillStyle = fill;
    this.ctx.fillRect(x, y, w, h);
  }

  glow(x: number, y: number, r: number, color: string) {
    const fill = this.ctx.createRadialGradient(x, y, 0, x, y, r);
    fill.addColorStop(0, color);
    fill.addColorStop(1, color.slice(0, 7) + '00');
    this.ctx.fillStyle = fill;
    this.ctx.fillRect(x - r, y - r, 2 * r, 2 * r);
  }

  // A single path per segment keeps pixel edges sharp even on fractional slopes.
  line(x: number, y: number, endX: number, endY: number, color: string, width = 1) {
    const count = Math.ceil(Math.max(Math.abs(endX - x), Math.abs(endY - y)));
    if (count === 0) return this.dot(x, y, color, width);
    const c = this.ctx;
    const d = width >> 1;
    c.fillStyle = color;
    if (x === endX || y === endY) {
      c.fillRect(Math.round(Math.min(x, endX)) - d, Math.round(Math.min(y, endY)) - d,
        x === endX ? width : count + width, y === endY ? width : count + width);
      return;
    }
    c.beginPath();
    for (let i = 0; i <= count; i++) {
      c.rect(Math.round(x + (endX - x) * i / count) - d, Math.round(y + (endY - y) * i / count) - d, width, width);
    }
    c.fill();
  }

  path(color: string, width: number, ...xy: number[]) {
    for (let i = 2; i < xy.length; i += 2) this.line(xy[i - 2], xy[i - 1], xy[i], xy[i + 1], color, width);
  }

  shape(fill: string, ...xy: number[]) {
    const c = this.ctx;
    c.beginPath();
    c.moveTo(xy[0], xy[1]);
    for (let i = 2; i < xy.length; i += 2) c.lineTo(xy[i], xy[i + 1]);
    c.closePath();
    c.fillStyle = fill;
    c.fill();
  }

  oval(x: number, y: number, rx: number, ry: number, color: string, rim = 0, tilt = 0) {
    const c = this.ctx;
    c.beginPath();
    c.ellipse(x, y, rx, ry, tilt, 0, TAU);
    if (rim) {
      c.lineWidth = rim;
      c.strokeStyle = color;
      c.stroke();
    } else {
      c.fillStyle = color;
      c.fill();
    }
  }

  local(x: number, y: number, draw: () => void, scale = 1, flip = false) {
    const c = this.ctx;
    c.save();
    c.translate(Math.round(x), Math.round(y));
    c.scale(flip ? -scale : scale, scale);
    draw();
    c.restore();
  }

  clip(x: number, y: number, w: number, h: number, draw: () => void) {
    const c = this.ctx;
    c.save();
    c.beginPath();
    c.rect(x, y, w, h);
    c.clip();
    draw();
    c.restore();
  }

  spark(x: number, y: number, color: string, r = 3) {
    this.rect(x - r, y, r * 2 + 1, 1, color);
    this.rect(x, y - r, 1, r * 2 + 1, color);
  }
}
