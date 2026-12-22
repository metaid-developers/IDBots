import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const shellRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = resolve(shellRoot, '..');
const sourceArtwork = resolve(repoRoot, 'design-demos/mobile-splash/source-3d-ceramic.jpg');

const PORTRAIT_W = 754;
const PORTRAIT_H = 844;
const PREVIEW_W = 390;
const PREVIEW_H = 844;
const LANDSCAPE_W = 844;
const LANDSCAPE_H = 390;
const PWA_SCALE = 1.5;

const androidDensities = [
  ['mdpi', 1],
  ['hdpi', 1.5],
  ['xhdpi', 2],
  ['xxhdpi', 3],
  ['xxxhdpi', 4],
];

const iosScales = [
  ['1x', 1],
  ['2x', 2],
  ['3x', 3],
];

function readPngSize(buf, path) {
  if (buf.length < 24 || buf.readUInt32BE(0) !== 0x89504e47) {
    throw new Error(`Not a valid PNG: ${path}`);
  }
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

function readJpegSize(buf, path) {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) {
    throw new Error(`Not a valid JPEG: ${path}`);
  }
  let offset = 2;
  while (offset + 4 < buf.length) {
    if (buf[offset] !== 0xff) break;
    while (offset < buf.length && buf[offset] === 0xff) offset += 1;
    const marker = buf[offset];
    offset += 1;
    if (marker === 0xd9 || marker === 0xda) break;
    if (offset + 2 > buf.length) break;
    const len = buf.readUInt16BE(offset);
    if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf)) {
      if (offset + 7 > buf.length) break;
      return { height: buf.readUInt16BE(offset + 3), width: buf.readUInt16BE(offset + 5) };
    }
    offset += len;
  }
  throw new Error(`Could not parse JPEG dimensions: ${path}`);
}

function readWebpSize(buf, path) {
  if (buf.length < 30 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WEBP') {
    throw new Error(`Not a valid WebP: ${path}`);
  }
  const chunk = buf.toString('ascii', 12, 16);
  if (chunk === 'VP8X') {
    const width = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
    const height = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
    return { width, height };
  }
  if (chunk === 'VP8 ') {
    const width = buf.readUInt16LE(26) & 0x3fff;
    const height = buf.readUInt16LE(28) & 0x3fff;
    return { width, height };
  }
  if (chunk === 'VP8L') {
    const bits = buf.readUInt32LE(21);
    const width = (bits & 0x3fff) + 1;
    const height = ((bits >> 14) & 0x3fff) + 1;
    return { width, height };
  }
  throw new Error(`Unsupported WebP chunk "${chunk}" in ${path}`);
}

function assertDimensions(path, expectedWidth, expectedHeight) {
  const buf = readFileSync(path);
  let actual;
  if (path.endsWith('.png')) actual = readPngSize(buf, path);
  else if (path.endsWith('.jpg') || path.endsWith('.jpeg')) actual = readJpegSize(buf, path);
  else if (path.endsWith('.webp')) actual = readWebpSize(buf, path);
  else throw new Error(`Unsupported image extension: ${path}`);
  if (actual.width !== expectedWidth || actual.height !== expectedHeight) {
    throw new Error(`Unexpected dimensions for ${path}: expected ${expectedWidth}x${expectedHeight}, got ${actual.width}x${actual.height}`);
  }
  const kb = (statSync(path).size / 1024).toFixed(1);
  console.log(`${relative(repoRoot, path)} ${actual.width}x${actual.height} (${kb} KB)`);
}

if (!existsSync(sourceArtwork)) {
  throw new Error(`Missing source splash artwork: ${sourceArtwork}`);
}

// Remove stale legacy PNG splash assets so Android aapt2 never sees duplicate splash_art resources.
const legacyFiles = [
  resolve(shellRoot, 'android/app/src/main/res/drawable/splash_art.png'),
  ...androidDensities.flatMap(([density]) =>
    ['port', 'land'].map((orientation) =>
      resolve(shellRoot, `android/app/src/main/res/drawable-${orientation}-${density}/splash_art.png`),
    ),
  ),
];
for (const stale of legacyFiles) {
  rmSync(stale, { force: true });
}
for (const legacyDir of ['LaunchRobot.imageset', 'LaunchTile.imageset']) {
  rmSync(resolve(shellRoot, 'ios/App/App/Assets.xcassets', legacyDir), { recursive: true, force: true });
}

const androidJobs = [
  {
    path: resolve(shellRoot, 'android/app/src/main/res/drawable/splash_art.webp'),
    kind: 'portrait-wordmark',
    width: PORTRAIT_W,
    height: PORTRAIT_H,
    scale: 1,
    format: 'WEBP',
    quality: 88,
  },
  ...androidDensities.flatMap(([density, scale]) => [
    {
      path: resolve(shellRoot, `android/app/src/main/res/drawable-port-${density}/splash_art.webp`),
      kind: 'portrait-wordmark',
      width: Math.round(PORTRAIT_W * scale),
      height: Math.round(PORTRAIT_H * scale),
      scale,
      format: 'WEBP',
      quality: 88,
    },
    {
      path: resolve(shellRoot, `android/app/src/main/res/drawable-land-${density}/splash_art.webp`),
      kind: 'landscape-wordmark',
      width: Math.round(LANDSCAPE_W * scale),
      height: Math.round(LANDSCAPE_H * scale),
      scale,
      format: 'WEBP',
      quality: 88,
    },
  ]),
];

const iosDir = resolve(shellRoot, 'ios/App/App/Assets.xcassets/LaunchSplash.imageset');
mkdirSync(iosDir, { recursive: true });
const iosJobs = iosScales.map(([label, scale]) => ({
  path: resolve(iosDir, `launch-splash-${label}.jpg`),
  kind: 'portrait-pure',
  width: Math.round(PORTRAIT_W * scale),
  height: Math.round(PORTRAIT_H * scale),
  scale,
  format: 'JPEG',
  quality: 90,
}));

const pwaJob = {
  path: resolve(repoRoot, 'src/mobile/app/public/launch-splash.webp'),
  kind: 'portrait-pure',
  width: Math.round(PORTRAIT_W * PWA_SCALE),
  height: Math.round(PORTRAIT_H * PWA_SCALE),
  scale: PWA_SCALE,
  format: 'WEBP',
  quality: 86,
};

const previewJob = {
  path: resolve(repoRoot, 'design-demos/mobile-splash/approved-splash.png'),
  kind: 'preview-wordmark',
  width: PREVIEW_W,
  height: PREVIEW_H,
  scale: 1,
  format: 'PNG',
  quality: 100,
};

const allJobs = [previewJob, ...androidJobs, ...iosJobs, pwaJob];
for (const job of allJobs) {
  mkdirSync(dirname(job.path), { recursive: true });
}

const pythonProgram = `
import json, math, os, sys
from PIL import Image, ImageDraw, ImageFont

payload = json.loads(sys.stdin.read())
src = Image.open(payload["source"]).convert("RGB")
w, h = src.size
px_src = src.load()

BG = (244, 106, 34)          # #F46A22 outer brand orange
WORDMARK_COLOR = (255, 245, 228)  # #FFF5E4 warm cream-white
SHADOW_COLOR = (184, 68, 16)      # subtle warm depth shadow

def smoothstep(t):
    t = max(0.0, min(1.0, t))
    return t * t * (3.0 - 2.0 * t)

# Measure the natural circular radial glow around the robot center (336, 592)
# so wider aspect ratios and landscape extend smoothly to exact #F46A22 with zero seam.
cx, cy = 336.0, 592.0
bins = {}
for y in list(range(0, 240)) + list(range(960, h)):
    for x in range(0, w, 2):
        r = int(round(math.hypot(x - cx, y - cy)))
        bins.setdefault(r, []).append(px_src[x, y])
for y in range(240, 960, 2):
    for x in list(range(0, 32)) + list(range(w - 32, w)):
        r = int(round(math.hypot(x - cx, y - cy)))
        bins.setdefault(r, []).append(px_src[x, y])

r_samples = []
for r, pts in sorted(bins.items()):
    if r >= 260:
        n = len(pts)
        r_samples.append((
            r,
            (
                sum(c[0] for c in pts) / n,
                sum(c[1] for c in pts) / n,
                sum(c[2] for c in pts) / n,
            ),
        ))

MAX_R = 1000
lut = [BG] * (MAX_R + 1)
for r in range(MAX_R + 1):
    if r >= 648:
        lut[r] = BG
        continue
    sw = sr = sg = sb = 0.0
    for rr, (cr, cg, cb) in r_samples:
        d = (r - rr) / 34.0
        if abs(d) < 3.5:
            wt = math.exp(-0.5 * d * d)
            sw += wt
            sr += cr * wt
            sg += cg * wt
            sb += cb * wt
    if sw == 0:
        lut[r] = BG
        continue
    cr, cg, cb = sr / sw, sg / sw, sb / sw
    if r > 440:
        # Gentle 208px cosine tail eliminates any perceptible outer ring.
        t = smoothstep((r - 440.0) / 208.0)
        cr = cr * (1.0 - t) + BG[0] * t
        cg = cg * (1.0 - t) + BG[1] * t
        cb = cb * (1.0 - t) + BG[2] * t
    lut[r] = (round(cr), round(cg), round(cb))

# Extended seamless master: 1440x1584 with glow center at (720, 720).
# Original 672x1456 sits at ox=384, oy=128.
ext_w, ext_h = 1440, 1584
ox, oy = 384, 128
ext_cx, ext_cy = 720.0, 720.0
extended = Image.new("RGB", (ext_w, ext_h), BG)
px_ext = extended.load()

for y in range(ext_h):
    dy = y - ext_cy
    dy2 = dy * dy
    for x in range(ext_w):
        dx = x - ext_cx
        r = int(round(math.sqrt(dx * dx + dy2)))
        px_ext[x, y] = lut[r] if r <= MAX_R else BG

blend_x = 64
blend_y = 48
for y in range(h):
    wy = 1.0
    if y < blend_y:
        wy = smoothstep(y / blend_y)
    elif y > h - 1 - blend_y:
        wy = smoothstep((h - 1 - y) / blend_y)
    for x in range(w):
        wx = 1.0
        if x < blend_x:
            wx = smoothstep(x / blend_x)
        elif x > w - 1 - blend_x:
            wx = smoothstep((w - 1 - x) / blend_x)
        r_src = math.hypot(x - cx, y - cy)
        wr = 1.0 if r_src <= 440.0 else (1.0 - smoothstep((r_src - 440.0) / 180.0))
        a = wx * wy * wr
        if a == 1.0:
            px_ext[ox + x, oy + y] = px_src[x, y]
        elif a > 0.0:
            sr, sg, sb = px_src[x, y]
            br, bg, bb = px_ext[ox + x, oy + y]
            px_ext[ox + x, oy + y] = (
                round(sr * a + br * (1.0 - a)),
                round(sg * a + bg * (1.0 - a)),
                round(sb * a + bb * (1.0 - a)),
            )

# Exact 754:844 crop (1300x1456) centered on glow x=720, y=128..1584.
portrait_master = extended.crop((70, oy, 1370, oy + h)).copy()
# Softly anchor the top 24px row (where r=592..616) to exact #F46A22 so all 4 edges have diff=0.
pm_px = portrait_master.load()
for y in range(24):
    t = smoothstep(y / 24.0)
    for x in range(portrait_master.width):
        r0, g0, b0 = pm_px[x, y]
        pm_px[x, y] = (
            round(r0 * t + BG[0] * (1.0 - t)),
            round(g0 * t + BG[1] * (1.0 - t)),
            round(b0 * t + BG[2] * (1.0 - t)),
        )
# Exact 390:844 preview crop (672x1456) centered on the original portrait frame.
preview_master = portrait_master.crop((314, 0, 314 + w, h))
# Square 1300x1300 circular-glow crop centered on (720, 720) (r=650 > 648 on all 4 edges).
glow_square = extended.crop((70, 70, 1370, 1370))

# Verify border purity on portrait_master and glow_square before resizing.
for name, im in [("portrait_master", portrait_master), ("glow_square", glow_square)]:
    px = im.load()
    iw, ih = im.size
    worst = max(
        max(abs(px[x, y][c] - BG[c]) for c in range(3))
        for x, y in (
            [(x, 0) for x in range(iw)] + [(x, ih - 1) for x in range(iw)] +
            [(0, y) for y in range(ih)] + [(iw - 1, y) for y in range(ih)]
        )
    )
    if worst > 0:
        raise RuntimeError(f"{name} border does not match #F46A22 (max diff {worst})")

font_candidates = [
    "/System/Library/Fonts/Supplemental/Arial Rounded Bold.ttf",
    "/Library/Fonts/Arial Rounded Bold.ttf",
    "/System/Library/Fonts/SFNSRounded.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
    "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf",
]
font_path = next((p for p in font_candidates if os.path.exists(p)), None)
if not font_path:
    raise RuntimeError("No rounded/bold TrueType font found for IDBots wordmark rendering")

def draw_wordmark(im, font_size, center_y_ratio):
    draw = ImageDraw.Draw(im)
    font = ImageFont.truetype(font_path, font_size)
    label = "IDBots"
    bbox = draw.textbbox((0, 0), label, font=font)
    tw, th = bbox[2] - bbox[0], bbox[3] - bbox[1]
    tx = (im.width - tw) // 2 - bbox[0]
    ty = round(im.height * center_y_ratio) - th // 2 - bbox[1]
    shadow_offset = max(1, round(font_size * 0.036))
    draw.text((tx, ty + shadow_offset), label, font=font, fill=SHADOW_COLOR)
    draw.text((tx, ty), label, font=font, fill=WORDMARK_COLOR)

def save_image(im, job):
    fmt = job["format"]
    if fmt == "WEBP":
        im.save(job["path"], format="WEBP", quality=job["quality"], method=6)
    elif fmt == "JPEG":
        # subsampling=0 (4:4:4) keeps the outer #F46A22 border color true against the UIView background.
        im.save(job["path"], format="JPEG", quality=job["quality"], optimize=True, subsampling=0)
    elif fmt == "PNG":
        im.save(job["path"], format="PNG", optimize=True)
    else:
        raise RuntimeError(f"Unsupported format: {fmt}")

for job in payload["jobs"]:
    tw, th, scale, kind = job["width"], job["height"], job["scale"], job["kind"]
    if kind == "portrait-pure":
        out = portrait_master.resize((tw, th), Image.Resampling.LANCZOS)
    elif kind == "portrait-wordmark":
        out = portrait_master.resize((tw, th), Image.Resampling.LANCZOS)
        draw_wordmark(out, max(12, round(42 * scale)), 0.725)
    elif kind == "preview-wordmark":
        # Render at 2x and Lanczos-downsample for crisp anti-aliased wordmark preview.
        hi = preview_master.resize((tw * 2, th * 2), Image.Resampling.LANCZOS)
        draw_wordmark(hi, 84, 0.725)
        out = hi.resize((tw, th), Image.Resampling.LANCZOS)
    elif kind == "landscape-wordmark":
        out = Image.new("RGB", (tw, th), BG)
        glow_side = round(th * (352.0 / 390.0))
        glow_resized = glow_square.resize((glow_side, glow_side), Image.Resampling.LANCZOS)
        out.paste(glow_resized, ((tw - glow_side) // 2, 0))
        draw_wordmark(out, max(12, round(28 * scale)), 0.81)
    else:
        raise RuntimeError(f"Unknown job kind: {kind}")
    save_image(out, job)
`;

const py = spawnSync('python3', ['-c', pythonProgram], {
  input: JSON.stringify({ source: sourceArtwork, jobs: allJobs }),
  stdio: ['pipe', 'inherit', 'inherit'],
});
if (py.error) {
  throw new Error(`python3 with Pillow is required to generate splash assets: ${py.error.message}`);
}
if (py.status !== 0) {
  throw new Error(`Splash asset renderer exited with status ${py.status}`);
}

const iosContents = {
  images: iosScales.map(([scale]) => ({
    idiom: 'universal',
    filename: `launch-splash-${scale}.jpg`,
    scale,
  })),
  info: { version: 1, author: 'xcode' },
};
writeFileSync(resolve(iosDir, 'Contents.json'), `${JSON.stringify(iosContents, null, 2)}\n`);

for (const job of allJobs) {
  assertDimensions(job.path, job.width, job.height);
}
