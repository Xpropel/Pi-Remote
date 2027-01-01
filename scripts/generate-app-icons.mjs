#!/usr/bin/env node
/**
 * Zero-dependency high-DPI icon & Android splash generator for Pi-Remote.
 *
 * Renders the exact sleek geometric `π` brand mark from `PiMark.tsx`
 * (viewBox 0 0 24 24, strokeWidth 2.4, round caps) using 4x4 supersampled
 * analytical distance-to-curve anti-aliasing so every PNG is razor-sharp.
 *
 * Generates:
 *   - ui/public/icon-192.png & ui/public/icon-512.png (PWA icons)
 *   - android/app/src/main/res/mipmap-* / ic_launcher.png, ic_launcher_round.png,
 *     ic_launcher_foreground.png
 *   - android/app/src/main/res/drawable/ic_stat_pi.xml (notification vector)
 *   - android/app/src/main/res/drawable/ic_splash_{pi,frame}.xml (splash badge and transparent margin)
 *   - android/app/src/main/res/values/ic_launcher_background.xml
 */
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, "ascii");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function encodeRgbaPng(width, height, rgba) {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idat),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

/** Sample cubic Bezier P0..P3 into polyline segments for analytical SDF distance. */
function sampleCubic(p0, p1, p2, p3, steps = 28) {
  const pts = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const u = 1 - t;
    const x = u * u * u * p0[0] + 3 * u * u * t * p1[0] + 3 * u * t * t * p2[0] + t * t * t * p3[0];
    const y = u * u * u * p0[1] + 3 * u * u * t * p1[1] + 3 * u * t * t * p2[1] + t * t * t * p3[1];
    pts.push([x, y]);
  }
  const segs = [];
  for (let i = 0; i < pts.length - 1; i++) segs.push([pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1]]);
  return segs;
}

// Exact PiMark SVG path in 24x24 viewBox (shifted slightly vertically to center visually):
// d="M4.5 7.5h15M9.2 7.5c0 4.2-.6 7.6-2.4 10.5M15 7.5v8.1c0 1.6.7 2.4 2 2.4.6 0 1.1-.1 1.6-.4"
const PI_SEGMENTS = [
  // Top crossbar: (4.5, 7.5) -> (19.5, 7.5)
  [4.5, 7.5, 19.5, 7.5],
  // Left leg curve: M9.2 7.5 c 0 4.2, -0.6 7.6, -2.4 10.5
  ...sampleCubic([9.2, 7.5], [9.2, 11.7], [8.6, 15.1], [6.8, 18.0], 28),
  // Right leg vertical stem: (15, 7.5) -> (15, 15.6)
  [15.0, 7.5, 15.0, 15.6],
  // Right leg foot curve 1: M15 15.6 c 0 1.6, 0.7 2.4, 2.0 2.4
  ...sampleCubic([15.0, 15.6], [15.0, 17.2], [15.7, 18.0], [17.0, 18.0], 16),
  // Right leg tail curve 2: M17 18.0 c 0.6 0, 1.1 -0.1, 1.6 -0.4
  ...sampleCubic([17.0, 18.0], [17.6, 18.0], [18.1, 17.9], [18.6, 17.6], 10),
];

function distToSegmentSq(px, py, ax, ay, bx, by) {
  const vx = bx - ax;
  const vy = by - ay;
  const wx = px - ax;
  const wy = py - ay;
  const lenSq = vx * vx + vy * vy;
  let t = lenSq > 0 ? (wx * vx + wy * vy) / lenSq : 0;
  if (t < 0) t = 0;
  else if (t > 1) t = 1;
  const dx = px - (ax + t * vx);
  const dy = py - (ay + t * vy);
  return dx * dx + dy * dy;
}

function minDistToPi(vx, vy) {
  let minSq = Infinity;
  for (let i = 0; i < PI_SEGMENTS.length; i++) {
    const s = PI_SEGMENTS[i];
    const d = distToSegmentSq(vx, vy, s[0], s[1], s[2], s[3]);
    if (d < minSq) minSq = d;
  }
  return Math.sqrt(minSq);
}

/** Smooth squircle SDF (superellipse-like rounded box) centered at (0,0) with half-size h and corner radius r. */
function roundedBoxSdf(x, y, h, r) {
  const qx = Math.abs(x) - (h - r);
  const qy = Math.abs(y) - (h - r);
  const out = Math.hypot(Math.max(qx, 0), Math.max(qy, 0));
  const inn = Math.min(Math.max(qx, qy), 0);
  return out + inn - r;
}

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function renderIconRgba(
  size,
  { transparentBg = false, circleMask = false, roundedSquare = false, glyphScale = 0.66, strokeRadius = 1.28 } = {},
) {
  const rgba = Buffer.alloc(size * size * 4);
  const center = size / 2;
  const radius = size / 2;
  // Supersample 3x3 for ultra-smooth anti-aliased strokes & rounded edges
  const SS = 3;
  const invSS2 = 1 / (SS * SS);

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let accR = 0;
      let accG = 0;
      let accB = 0;
      let accA = 0;

      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const px = x + (sx + 0.5) / SS;
          const py = y + (sy + 0.5) / SS;
          const dx = px - center;
          const dy = py - center;

          let maskAlpha = 1;
          if (circleMask) {
            const dist = Math.hypot(dx, dy) - (radius - 0.5);
            maskAlpha = clamp(0.5 - dist, 0, 1);
          } else if (roundedSquare) {
            const sdf = roundedBoxSdf(dx, dy, radius - 0.5, size * 0.24);
            maskAlpha = clamp(0.5 - sdf, 0, 1);
          }
          if (maskAlpha <= 0) continue;

          // Subtle premium dark radial sheen for background (#1C1D22 top-center -> #111114 edges)
          let bgR = 0;
          let bgG = 0;
          let bgB = 0;
          let bgA = 0;
          if (!transparentBg) {
            const nd = Math.hypot(dx / radius, (dy + radius * 0.22) / radius);
            const sheen = clamp(1 - nd * 0.72, 0, 1);
            bgR = 17 + sheen * 15;
            bgG = 17 + sheen * 16;
            bgB = 20 + sheen * 18;
            bgA = maskAlpha;

            // Subtle inner 1.5px soft border highlight on roundedSquare / circleMask
            if (roundedSquare) {
              const innerSdf = roundedBoxSdf(dx, dy, radius - size * 0.015, size * 0.23);
              if (innerSdf > -size * 0.014 && innerSdf < 0) {
                const rim = 0.14;
                bgR = bgR * (1 - rim) + 255 * rim;
                bgG = bgG * (1 - rim) + 255 * rim;
                bgB = bgB * (1 - rim) + 255 * rim;
              }
            }
          }

          // Map pixel to 24x24 viewBox (center at 12, 12.6 for optical centering of π)
          const boxSize = size * glyphScale;
          const vx = ((px - center) / boxSize) * 24 + 12;
          const vy = ((py - center) / boxSize) * 24 + 12.65;
          const d = minDistToPi(vx, vy);
          const edge = (24 / boxSize) * 0.8;
          const glyphAlpha = clamp((strokeRadius + edge * 0.5 - d) / edge, 0, 1) * maskAlpha;

          // Composite bright crisp off-white π (#F8F8FA) over background
          const fgR = 248;
          const fgG = 248;
          const fgB = 250;
          const outA = glyphAlpha + bgA * (1 - glyphAlpha);
          if (outA > 0) {
            accR += fgR * glyphAlpha + bgR * bgA * (1 - glyphAlpha);
            accG += fgG * glyphAlpha + bgG * bgA * (1 - glyphAlpha);
            accB += fgB * glyphAlpha + bgB * bgA * (1 - glyphAlpha);
            accA += outA;
          }
        }
      }

      const idx = (y * size + x) * 4;
      const a = accA * invSS2;
      if (a > 0.001) {
        rgba[idx] = clamp(Math.round((accR * invSS2) / a), 0, 255);
        rgba[idx + 1] = clamp(Math.round((accG * invSS2) / a), 0, 255);
        rgba[idx + 2] = clamp(Math.round((accB * invSS2) / a), 0, 255);
        rgba[idx + 3] = clamp(Math.round(a * 255), 0, 255);
      }
    }
  }
  return rgba;
}

function encodeRgbPng(width, height, rgba) {
  const stride = width * 3;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 0;
    for (let x = 0; x < width; x++) {
      const src = (y * width + x) * 4;
      const dst = rowStart + 1 + x * 3;
      raw[dst] = rgba[src];
      raw[dst + 1] = rgba[src + 1];
      raw[dst + 2] = rgba[src + 2];
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2; // Pure opaque RGB (required by Apple for iOS AppIcon)
  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idat),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function writeRgbPng(outPath, size, opts) {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, encodeRgbPng(size, size, renderIconRgba(size, opts)));
}

/** Render centered elevated obsidian squircle + crisp π badge on transparent canvas (matches Android ic_splash_pi.xml). */
function renderSplashBadgeRgba(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const center = size / 2;
  const radius = size / 2;
  const badgeHalf = size * 0.34;
  const badgeR = size * 0.095;
  const haloR = size * 0.48;
  const SS = 3;
  const invSS2 = 1 / (SS * SS);

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let accR = 0;
      let accG = 0;
      let accB = 0;
      let accA = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const px = x + (sx + 0.5) / SS;
          const py = y + (sy + 0.5) / SS;
          const dx = px - center;
          const dy = py - center;

          // Layer 1: subtle translucent halo circle
          let r = 0;
          let g = 0;
          let b = 0;
          let a = 0;
          const haloDist = Math.hypot(dx, dy) - haloR;
          if (haloDist < 1) {
            const ha = clamp(0.5 - haloDist, 0, 1) * 0.035;
            r = 255;
            g = 255;
            b = 255;
            a = ha;
          }

          // Layer 2: elevated dark squircle (#1E1F24 fill + #2E3038 1.5px stroke)
          const boxSdf = roundedBoxSdf(dx, dy, badgeHalf, badgeR);
          const strokeW = Math.max(1.2, size * 0.006);
          if (boxSdf < 1) {
            const boxA = clamp(0.5 - boxSdf, 0, 1);
            const isBorder = boxSdf > -strokeW;
            const br = isBorder ? 0x2e : 0x1e;
            const bg = isBorder ? 0x30 : 0x1f;
            const bb = isBorder ? 0x38 : 0x24;
            const outA = boxA + a * (1 - boxA);
            if (outA > 0) {
              r = (br * boxA + r * a * (1 - boxA)) / outA;
              g = (bg * boxA + g * a * (1 - boxA)) / outA;
              b = (bb * boxA + b * a * (1 - boxA)) / outA;
              a = outA;
            }
          }

          // Layer 3: sleek geometric π stroke
          const boxSize = badgeHalf * 2 * 0.66;
          const vx = ((px - center) / boxSize) * 24 + 12;
          const vy = ((py - center) / boxSize) * 24 + 12.65;
          const d = minDistToPi(vx, vy);
          const edge = (24 / boxSize) * 0.8;
          const ga = clamp((1.24 + edge * 0.5 - d) / edge, 0, 1);
          if (ga > 0) {
            const outA = ga + a * (1 - ga);
            r = (248 * ga + r * a * (1 - ga)) / outA;
            g = (248 * ga + g * a * (1 - ga)) / outA;
            b = (250 * ga + b * a * (1 - ga)) / outA;
            a = outA;
          }

          if (a > 0) {
            accR += r * a;
            accG += g * a;
            accB += b * a;
            accA += a;
          }
        }
      }
      const idx = (y * size + x) * 4;
      const a = accA * invSS2;
      if (a > 0.001) {
        rgba[idx] = clamp(Math.round((accR * invSS2) / a), 0, 255);
        rgba[idx + 1] = clamp(Math.round((accG * invSS2) / a), 0, 255);
        rgba[idx + 2] = clamp(Math.round((accB * invSS2) / a), 0, 255);
        rgba[idx + 3] = clamp(Math.round(a * 255), 0, 255);
      }
    }
  }
  return rgba;
}

function writePng(outPath, size, opts) {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, encodeRgbaPng(size, size, renderIconRgba(size, opts)));
}

function main() {
  // 1. PWA icons in ui/public/ (sleek squircle dark backdrop + crisp π)
  writePng(path.join(ROOT, "ui", "public", "icon-192.png"), 192, { roundedSquare: false, glyphScale: 0.66 });
  writePng(path.join(ROOT, "ui", "public", "icon-512.png"), 512, { roundedSquare: false, glyphScale: 0.66 });
  console.log("Generated PWA icons: ui/public/icon-192.png, ui/public/icon-512.png");

  // 2. Android launcher, notification & splash vectors (when android/ project exists)
  const resDir = path.join(ROOT, "android", "app", "src", "main", "res");
  if (!fs.existsSync(resDir)) return;

  const densities = [
    ["mdpi", 48, 108],
    ["hdpi", 72, 162],
    ["xhdpi", 96, 216],
    ["xxhdpi", 144, 324],
    ["xxxhdpi", 192, 432],
  ];
  for (const [name, legacySize, adaptiveSize] of densities) {
    const dir = path.join(resDir, `mipmap-${name}`);
    writePng(path.join(dir, "ic_launcher.png"), legacySize, { roundedSquare: true, glyphScale: 0.62 });
    writePng(path.join(dir, "ic_launcher_round.png"), legacySize, { circleMask: true, glyphScale: 0.58 });
    // Adaptive foreground uses 46% safe-zone glyph scale on transparent background
    writePng(path.join(dir, "ic_launcher_foreground.png"), adaptiveSize, {
      transparentBg: true,
      glyphScale: 0.46,
      strokeRadius: 1.32,
    });
  }

  // Adaptive icon obsidian background color
  const valuesBgPath = path.join(resDir, "values", "ic_launcher_background.xml");
  fs.mkdirSync(path.dirname(valuesBgPath), { recursive: true });
  fs.writeFileSync(
    valuesBgPath,
    `<?xml version="1.0" encoding="utf-8"?>\n<resources>\n    <color name="ic_launcher_background">#141416</color>\n</resources>\n`,
    "utf8",
  );

  // Crisp monochrome vector status-bar notification icon (sleek π stroke)
  const statIconPath = path.join(resDir, "drawable", "ic_stat_pi.xml");
  fs.mkdirSync(path.dirname(statIconPath), { recursive: true });
  fs.writeFileSync(
    statIconPath,
    `<?xml version="1.0" encoding="utf-8"?>
<vector xmlns:android="http://schemas.android.com/apk/res/android"
    android:width="24dp"
    android:height="24dp"
    android:viewportWidth="24"
    android:viewportHeight="24">
    <path
        android:fillColor="#00000000"
        android:strokeColor="#FFFFFFFF"
        android:strokeWidth="2.4"
        android:strokeLineCap="round"
        android:strokeLineJoin="round"
        android:pathData="M4.5,7.5h15M9.2,7.5c0,4.2 -0.6,7.6 -2.4,10.5M15,7.5v8.1c0,1.6 0.7,2.4 2,2.4c0.6,0 1.1,-0.1 1.6,-0.4" />
</vector>
`,
    "utf8",
  );

  // Sleek typographic "Pi" wordmark vector for Android 16 / ColorOS Fluid Cloud capsule:
  // Scaled cleanly to match the right-side capsule text cap-height (~10.8dp inside 24dp canvas)
  // and optically nudged slightly right so "Pi" sits centered inside the left capsule wing.
  const piWordPath = [
    "M7.4,6.7 H9.65 V17.3 H7.4 Z",
    "M9.6,6.7 H12.2 C14.45,6.7 15.85,8.05 15.85,9.95 C15.85,11.85 14.45,13.2 12.2,13.2 H9.6 V11.3 H12.0 C12.95,11.3 13.55,10.72 13.55,9.95 C13.55,9.18 12.95,8.6 12.0,8.6 H9.6 Z",
    "M19.2,6.45 A1.2,1.2 0 1,0 19.2,8.85 A1.2,1.2 0 1,0 19.2,6.45 Z",
    "M18.15,10.05 H20.25 V17.3 H18.15 Z",
  ].join(" ");

  fs.writeFileSync(
    path.join(resDir, "drawable", "ic_stat_pi_word.xml"),
    `<?xml version="1.0" encoding="utf-8"?>
<vector xmlns:android="http://schemas.android.com/apk/res/android"
    android:width="24dp"
    android:height="24dp"
    android:viewportWidth="24"
    android:viewportHeight="24">
    <path
        android:fillColor="#FFFFFFFF"
        android:pathData="${piWordPath}" />
</vector>
`,
    "utf8",
  );

  // Elevated squircle badge vector for Android 12+ SplashScreen & legacy splash.xml
  // The surrounding frame supplies the transparent 48dp margin on each edge.
  fs.writeFileSync(
    path.join(resDir, "drawable", "ic_splash_frame.xml"),
    `<?xml version="1.0" encoding="utf-8"?>
<!-- Keep the system's 288dp splash canvas while rasterizing just the 192dp badge area. -->
<inset xmlns:android="http://schemas.android.com/apk/res/android"
    android:drawable="@drawable/ic_splash_pi"
    android:insetLeft="48dp"
    android:insetTop="48dp"
    android:insetRight="48dp"
    android:insetBottom="48dp" />
`,
    "utf8",
  );
  const splashIconPath = path.join(resDir, "drawable", "ic_splash_pi.xml");
  fs.writeFileSync(
    splashIconPath,
    `<?xml version="1.0" encoding="utf-8"?>
<vector xmlns:android="http://schemas.android.com/apk/res/android"
    android:width="192dp"
    android:height="192dp"
    android:viewportWidth="192"
    android:viewportHeight="192">
    <group android:translateX="-48" android:translateY="-48">
        <!-- Subtle outer halo ring -->
        <path
            android:fillColor="#08FFFFFF"
            android:pathData="M144,58 A86,86 0 1,0 144,230 A86,86 0 1,0 144,58 Z" />
        <!-- Elevated dark squircle container (104x104 centered at 144,144, rx=28) -->
        <path
            android:fillColor="#1E1F24"
            android:strokeColor="#2E3038"
            android:strokeWidth="1.5"
            android:pathData="M120,92 L168,92 Q196,92 196,120 L196,168 Q196,196 168,196 L120,196 Q92,196 92,168 L92,120 Q92,92 120,92 Z" />
        <!-- Sleek geometric π mark scaled cleanly inside badge -->
        <group
            android:translateX="105"
            android:translateY="103"
            android:scaleX="3.25"
            android:scaleY="3.25">
            <path
                android:fillColor="#00000000"
                android:strokeColor="#F8F8FA"
                android:strokeWidth="2.35"
                android:strokeLineCap="round"
                android:strokeLineJoin="round"
                android:pathData="M4.5,7.5h15M9.2,7.5c0,4.2 -0.6,7.6 -2.4,10.5M15,7.5v8.1c0,1.6 0.7,2.4 2,2.4c0.6,0 1.1,-0.1 1.6,-0.4" />
        </group>
    </group>
</vector>
`,
    "utf8",
  );

  console.log("Generated Android mipmaps, notification icons and splash resources");

  // 3. iOS AppIcon (1024x1024 + @2x/@3x iPhone/iPad RGB PNGs) & Splash images (when ios/ project exists)
  if (process.argv.includes("--android-only")) return;
  const iosAppDir = path.join(ROOT, "ios", "App", "App");
  const iosAssetsDir = path.join(iosAppDir, "Assets.xcassets");
  if (!fs.existsSync(iosAssetsDir)) return;

  const appIconDir = path.join(iosAssetsDir, "AppIcon.appiconset");
  writeRgbPng(path.join(appIconDir, "AppIcon-512@2x.png"), 1024, {
    roundedSquare: false,
    glyphScale: 0.62,
    strokeRadius: 1.26,
  });

  // Pre-rendered bundle-root iOS icons & full-bleed obsidian splash (allows clean arm64 builds even without iOS Simulator Runtime)
  const iosResDir = path.join(iosAppDir, "Resources");
  fs.mkdirSync(iosResDir, { recursive: true });
  for (const [file, px] of [
    ["AppIcon60x60@2x.png", 120],
    ["AppIcon60x60@3x.png", 180],
    ["AppIcon76x76@2x~ipad.png", 152],
    ["AppIcon83.5x83.5@2x~ipad.png", 167],
    ["AppIcon1024x1024.png", 1024],
  ]) {
    writeRgbPng(path.join(iosResDir, file), px, {
      roundedSquare: false,
      glyphScale: 0.62,
      strokeRadius: 1.26,
    });
  }

  // Full-bleed obsidian (#141416) splash with centered elevated π squircle badge
  function renderOpaqueObsidianSplashRgba(width, height) {
    const rgba = Buffer.alloc(width * height * 4);
    for (let i = 0; i < width * height; i++) {
      const idx = i * 4;
      rgba[idx] = 0x14;
      rgba[idx + 1] = 0x14;
      rgba[idx + 2] = 0x16;
      rgba[idx + 3] = 255;
    }
    const badgeDim = Math.round(Math.min(width, height) * 0.44);
    const badge = renderSplashBadgeRgba(badgeDim);
    const ox = Math.floor((width - badgeDim) / 2);
    const oy = Math.floor((height - badgeDim) / 2);
    for (let y = 0; y < badgeDim; y++) {
      for (let x = 0; x < badgeDim; x++) {
        const sIdx = (y * badgeDim + x) * 4;
        const a = badge[sIdx + 3] / 255;
        if (a <= 0) continue;
        const dIdx = ((oy + y) * width + (ox + x)) * 4;
        rgba[dIdx] = Math.round(badge[sIdx] * a + rgba[dIdx] * (1 - a));
        rgba[dIdx + 1] = Math.round(badge[sIdx + 1] * a + rgba[dIdx + 1] * (1 - a));
        rgba[dIdx + 2] = Math.round(badge[sIdx + 2] * a + rgba[dIdx + 2] * (1 - a));
      }
    }
    return rgba;
  }

  // Full-bleed iPhone portrait 1x/2x/3x opaque obsidian splash for UILaunchScreen
  // (440x956pt covers every iPhone up to iPhone 16 Pro Max edge-to-edge in both Light & Dark Mode)
  for (const [file, w, h] of [
    ["Splash.png", 440, 956],
    ["Splash@2x.png", 880, 1912],
    ["Splash@3x.png", 1320, 2868],
  ]) {
    const rgba = renderOpaqueObsidianSplashRgba(w, h);
    fs.writeFileSync(path.join(iosResDir, file), encodeRgbPng(w, h, rgba));
  }

  const splashDir = path.join(iosAssetsDir, "Splash.imageset");
  fs.mkdirSync(splashDir, { recursive: true });
  for (const legacy of ["splash-2732x2732.png", "splash-2732x2732-1.png", "splash-2732x2732-2.png"]) {
    fs.rmSync(path.join(splashDir, legacy), { force: true });
  }
  for (const [name, dim] of [
    ["splash-badge@1x.png", 180],
    ["splash-badge@2x.png", 360],
    ["splash-badge@3x.png", 540],
  ]) {
    fs.writeFileSync(path.join(splashDir, name), encodeRgbaPng(dim, dim, renderSplashBadgeRgba(dim)));
  }
  fs.writeFileSync(
    path.join(splashDir, "Contents.json"),
    JSON.stringify(
      {
        images: [
          { idiom: "universal", filename: "splash-badge@1x.png", scale: "1x" },
          { idiom: "universal", filename: "splash-badge@2x.png", scale: "2x" },
          { idiom: "universal", filename: "splash-badge@3x.png", scale: "3x" },
        ],
        info: { version: 1, author: "xcode" },
      },
      null,
      2,
    ) + "\n",
    "utf8",
  );
  console.log("Generated sleek π iOS AppIcons (RGB) and Splash resources");
}

main();
