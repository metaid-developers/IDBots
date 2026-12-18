import zlib from 'node:zlib';

/**
 * Dependency-free raster CAPTCHA renderer for the desktop phone-binding flow.
 *
 * The control plane has no image-generation dependency (only better-sqlite3
 * and ws), so this module draws a small 5x7 glyph font into an RGBA canvas
 * with per-character rotation/jitter and noise strokes, then encodes a PNG
 * with node:zlib. The answer characters are never written into the response
 * as text: the client receives only the rendered bitmap.
 */

export type RandomFn = () => number;

export const CAPTCHA_IMAGE_WIDTH = 168;
export const CAPTCHA_IMAGE_HEIGHT = 56;

const GLYPHS: Readonly<Record<string, readonly string[]>> = {
  A: ['.###.', '#...#', '#...#', '#####', '#...#', '#...#', '#...#'],
  B: ['####.', '#...#', '#...#', '####.', '#...#', '#...#', '####.'],
  C: ['.####', '#....', '#....', '#....', '#....', '#....', '.####'],
  D: ['####.', '#...#', '#...#', '#...#', '#...#', '#...#', '####.'],
  E: ['#####', '#....', '#....', '####.', '#....', '#....', '#####'],
  F: ['#####', '#....', '#....', '####.', '#....', '#....', '#....'],
  G: ['.####', '#....', '#....', '#.###', '#...#', '#...#', '.####'],
  H: ['#...#', '#...#', '#...#', '#####', '#...#', '#...#', '#...#'],
  J: ['..###', '...#.', '...#.', '...#.', '...#.', '#..#.', '.##..'],
  K: ['#...#', '#..#.', '#.#..', '##...', '#.#..', '#..#.', '#...#'],
  L: ['#....', '#....', '#....', '#....', '#....', '#....', '#####'],
  M: ['#...#', '##.##', '#.#.#', '#.#.#', '#...#', '#...#', '#...#'],
  N: ['#...#', '##..#', '#.#.#', '#..##', '#...#', '#...#', '#...#'],
  P: ['####.', '#...#', '#...#', '####.', '#....', '#....', '#....'],
  Q: ['.###.', '#...#', '#...#', '#...#', '#.#.#', '#..#.', '.##.#'],
  R: ['####.', '#...#', '#...#', '####.', '#.#..', '#..#.', '#...#'],
  S: ['.####', '#....', '#....', '.###.', '....#', '....#', '####.'],
  T: ['#####', '..#..', '..#..', '..#..', '..#..', '..#..', '..#..'],
  U: ['#...#', '#...#', '#...#', '#...#', '#...#', '#...#', '.###.'],
  V: ['#...#', '#...#', '#...#', '#...#', '#...#', '.#.#.', '..#..'],
  W: ['#...#', '#...#', '#...#', '#.#.#', '#.#.#', '##.##', '#...#'],
  X: ['#...#', '#...#', '.#.#.', '..#..', '.#.#.', '#...#', '#...#'],
  Y: ['#...#', '#...#', '.#.#.', '..#..', '..#..', '..#..', '..#..'],
  Z: ['#####', '....#', '...#.', '..#..', '.#...', '#....', '#####'],
  '2': ['.###.', '#...#', '....#', '...#.', '..#..', '.#...', '#####'],
  '3': ['####.', '....#', '....#', '.###.', '....#', '....#', '####.'],
  '4': ['...#.', '..##.', '.#.#.', '#..#.', '#####', '...#.', '...#.'],
  '5': ['#####', '#....', '#....', '####.', '....#', '#...#', '.###.'],
  '6': ['..##.', '.#...', '#....', '####.', '#...#', '#...#', '.###.'],
  '7': ['#####', '....#', '...#.', '..#..', '.#...', '.#...', '.#...'],
  '8': ['.###.', '#...#', '#...#', '.###.', '#...#', '#...#', '.###.'],
  '9': ['.###.', '#...#', '#...#', '.####', '....#', '...#.', '.##..'],
};

const GLYPH_COLORS: ReadonlyArray<readonly [number, number, number]> = [
  [24, 28, 36],
  [34, 30, 24],
  [20, 38, 56],
  [50, 24, 42],
  [18, 46, 40],
];

const NOISE_COLORS: ReadonlyArray<readonly [number, number, number]> = [
  [110, 130, 160],
  [150, 120, 120],
  [120, 150, 130],
  [140, 130, 170],
];

function clampByte(value: number): number {
  return Math.max(0, Math.min(255, Math.round(value)));
}

export function generateCaptchaPng(code: string, rng: RandomFn = Math.random): Buffer {
  const width = CAPTCHA_IMAGE_WIDTH;
  const height = CAPTCHA_IMAGE_HEIGHT;
  const pixels = Buffer.alloc(width * height * 4, 255);

  const rand = (min: number, max: number): number => min + (max - min) * rng();
  const pick = <T>(items: ReadonlyArray<T>): T => items[Math.floor(rng() * items.length) % items.length]!;

  const blend = (x: number, y: number, r: number, g: number, b: number, alpha: number): void => {
    if (x < 0 || y < 0 || x >= width || y >= height) return;
    const a = Math.max(0, Math.min(1, alpha));
    if (a <= 0) return;
    const i = (y * width + x) * 4;
    pixels[i] = clampByte(pixels[i]! * (1 - a) + r * a);
    pixels[i + 1] = clampByte(pixels[i + 1]! * (1 - a) + g * a);
    pixels[i + 2] = clampByte(pixels[i + 2]! * (1 - a) + b * a);
    pixels[i + 3] = 255;
  };

  // Soft vertical paper gradient.
  for (let y = 0; y < height; y += 1) {
    const shade = 249 - (y / height) * 12;
    for (let x = 0; x < width; x += 1) {
      const i = (y * width + x) * 4;
      pixels[i] = clampByte(shade);
      pixels[i + 1] = clampByte(shade + 1);
      pixels[i + 2] = clampByte(shade + 3);
      pixels[i + 3] = 255;
    }
  }

  // Speckle + dots behind the glyphs.
  for (let i = 0; i < 90; i += 1) {
    const x = Math.floor(rand(0, width));
    const y = Math.floor(rand(0, height));
    const [r, g, b] = pick(NOISE_COLORS);
    blend(x, y, r, g, b, rand(0.25, 0.55));
  }

  const drawWave = (
    amplitude: number,
    frequency: number,
    phase: number,
    color: readonly [number, number, number],
    alpha: number,
    thickness: number,
  ): void => {
    const [r, g, b] = color;
    const mid = height / 2 + rand(-5, 5);
    for (let x = 0; x < width; x += 1) {
      const cy = mid + Math.sin(x * frequency + phase) * amplitude;
      for (let dy = -thickness; dy <= thickness; dy += 1) {
        const y = Math.round(cy + dy);
        const fade = 1 - Math.abs(dy) / (thickness + 1);
        blend(x, y, r, g, b, alpha * fade);
      }
    }
  };

  // Background interference strokes.
  for (let i = 0; i < 3; i += 1) {
    drawWave(
      rand(5, 11),
      rand(0.035, 0.075),
      rand(0, Math.PI * 2),
      pick(NOISE_COLORS),
      rand(0.35, 0.5),
      rng() > 0.5 ? 1 : 0,
    );
  }

  const chars = [...code.toUpperCase()];
  const slotWidth = 36;
  const startX = 14;
  const scale = 4;

  for (let index = 0; index < chars.length; index += 1) {
    const ch = chars[index]!;
    const rows = GLYPHS[ch];
    if (!rows) continue;
    const angle = rand(-0.3, 0.3);
    const cosA = Math.cos(angle);
    const sinA = Math.sin(angle);
    const cx = startX + index * slotWidth + 10 + rand(-2, 2);
    const cy = height / 2 + rand(-4, 4);
    const color = pick(GLYPH_COLORS);

    for (let py = Math.floor(cy - 30); py <= Math.ceil(cy + 30); py += 1) {
      for (let px = Math.floor(cx - 26); px <= Math.ceil(cx + 26); px += 1) {
        let hits = 0;
        // 2x2 supersampling keeps rotated edges readable.
        for (const sx of [-0.25, 0.25]) {
          for (const sy of [-0.25, 0.25]) {
            const dx = px + sx - cx;
            const dy = py + sy - cy;
            const lx = dx * cosA + dy * sinA;
            const ly = -dx * sinA + dy * cosA;
            const gx = Math.floor(lx / scale + 2.5);
            const gy = Math.floor(ly / scale + 3.5);
            if (gx >= 0 && gx < 5 && gy >= 0 && gy < 7 && rows[gy]![gx] === '#') {
              hits += 1;
            }
          }
        }
        if (hits > 0) {
          blend(px, py, color[0], color[1], color[2], (hits / 4) * 0.96);
        }
      }
    }
  }

  // Light foreground strokes cross one or two glyphs without hiding them.
  for (let i = 0; i < 2; i += 1) {
    drawWave(
      rand(4, 9),
      rand(0.03, 0.065),
      rand(0, Math.PI * 2),
      pick(NOISE_COLORS),
      rand(0.22, 0.34),
      rng() > 0.65 ? 1 : 0,
    );
  }

  // A handful of foreground dots.
  for (let i = 0; i < 24; i += 1) {
    const x = Math.floor(rand(0, width));
    const y = Math.floor(rand(0, height));
    const [r, g, b] = pick(NOISE_COLORS);
    blend(x, y, r, g, b, rand(0.15, 0.3));
  }

  return encodePng(width, height, pixels);
}

const CRC_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'latin1');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([length, typeBuf, data, crc]);
}

function encodePng(width: number, height: number, rgba: Buffer): Buffer {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0; // filter: none
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}
