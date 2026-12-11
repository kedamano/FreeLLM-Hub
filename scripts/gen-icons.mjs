// Regenerates resources/icons/{icon.ico,icon.png,tray.png}.
// Also emits the vector brand mark (resources/icons/brand.svg) and the renderer favicon
// (src/renderer/public/logo.svg) from the same geometry, so raster and vector logos cannot drift.
// Pure Node (zlib only) so the icon set stays reproducible without an image toolchain.
import { deflateSync } from 'node:zlib';
import { writeFileSync, mkdirSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = resolve(root, 'resources/icons');
const publicDir = resolve(root, 'src/renderer/public');

// primary-500 -> primary-800 from tailwind.config.mjs, so the app icon matches the UI chrome.
const TOP = [20, 126, 240];
const BOTTOM = [3, 71, 155];
const GLYPH = [255, 255, 255];

const hex = ([r, g, b]) =>
  '#' + [r, g, b].map((value) => value.toString(16).padStart(2, '0').toUpperCase()).join('');

/**
 * The brand mark: three free-model sources funnel into one hub, which emits one answer.
 * Every value is a fraction of the plate edge and every shape is a circle or a round-capped
 * segment, which is what lets the same numbers drive both the raster coverage sampler below
 * and the SVG writers further down.
 */
const GEO = {
  corner: 0.22,
  hub: { x: 0.48, y: 0.5, r: 0.105 },
  sources: [
    { x: 0.24, y: 0.2, r: 0.055 },
    { x: 0.16, y: 0.5, r: 0.055 },
    { x: 0.24, y: 0.8, r: 0.055 },
  ],
  sourceWidth: 0.032,
  out: { x: 0.79, y: 0.5, r: 0.075 },
  outWidth: 0.048,
};

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[i] = c;
  }
  return t;
})();

function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

function encodePng(size, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const stride = size * 4;
  const raw = Buffer.alloc((stride + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (stride + 1)] = 0;
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// BITMAPINFOHEADER + bottom-up BGRA + bottom-up 1-bit AND mask (bit set = transparent).
function bmpEntry(size, rgba) {
  const pixelBytes = size * size * 4;
  const maskStride = Math.ceil(size / 32) * 4;
  const maskBytes = maskStride * size;

  const info = Buffer.alloc(40);
  info.writeUInt32LE(40, 0);
  info.writeInt32LE(size, 4);
  info.writeInt32LE(size * 2, 8);
  info.writeUInt16LE(1, 12);
  info.writeUInt16LE(32, 14);
  info.writeUInt32LE(0, 16);
  info.writeUInt32LE(pixelBytes + maskBytes, 20);

  const pixels = Buffer.alloc(pixelBytes);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const s = ((size - 1 - y) * size + x) * 4;
      const d = (y * size + x) * 4;
      pixels[d] = rgba[s + 2];
      pixels[d + 1] = rgba[s + 1];
      pixels[d + 2] = rgba[s];
      pixels[d + 3] = rgba[s + 3];
    }
  }

  const mask = Buffer.alloc(maskBytes);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (rgba[((size - 1 - y) * size + x) * 4 + 3] < 128) {
        mask[y * maskStride + (x >> 3)] |= 0x80 >> (x & 7);
      }
    }
  }

  return Buffer.concat([info, pixels, mask]);
}

function encodeIco(entries) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(entries.length, 4);

  let offset = 6 + 16 * entries.length;
  const blocks = [];
  const entryBlocks = [];

  entries.forEach(({ size, data }) => {
    const entry = Buffer.alloc(16);
    entry[0] = size >= 256 ? 0 : size;
    entry[1] = size >= 256 ? 0 : size;
    entry.writeUInt16LE(1, 4);
    entry.writeUInt16LE(32, 6);
    entry.writeUInt32LE(data.length, 8);
    entry.writeUInt32LE(offset, 12);
    entryBlocks.push(entry);
    blocks.push(data);
    offset += data.length;
  });

  return Buffer.concat([header, ...entryBlocks, ...blocks]);
}

/**
 * Apple icon family. Every entry is a whole PNG payload (allowed since OS X 10.7), so no
 * `iconutil`/macOS host is needed to produce a valid `.icns` from Linux or Windows CI.
 * Type -> pixel size, including the @2x slots the shell picks per display density.
 */
const ICNS_ENTRIES = [
  ['icp4', 16],
  ['icp5', 32],
  ['icp6', 48],
  ['ic07', 128],
  ['ic08', 256],
  ['ic09', 512],
  ['ic10', 1024],
  ['ic11', 32],
  ['ic12', 64],
  ['ic13', 256],
  ['ic14', 512],
];

function encodeIcns(pngBySize) {
  const blocks = [];
  for (const [type, size] of ICNS_ENTRIES) {
    const png = pngBySize.get(size);
    if (!png) continue;
    const header = Buffer.alloc(8);
    header.write(type, 0, 'ascii');
    header.writeUInt32BE(png.length + 8, 4);
    blocks.push(header, png);
  }

  const body = Buffer.concat(blocks);
  const magic = Buffer.alloc(8);
  magic.write('icns', 0, 'ascii');
  magic.writeUInt32BE(body.length + 8, 4);
  return Buffer.concat([magic, body]);
}

function roundedRectAlpha(x, y, n, corner) {
  const dx = Math.abs(x - n / 2) - (n / 2 - corner);
  const dy = Math.abs(y - n / 2) - (n / 2 - corner);
  const dist = Math.hypot(Math.max(dx, 0), Math.max(dy, 0)) + Math.min(Math.max(dx, dy), 0) - corner;
  return Math.max(0, Math.min(1, 0.5 - dist));
}

function segmentDistance(x, y, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy || 1;
  const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / len2));
  return Math.hypot(x - (ax + t * dx), y - (ay + t * dy));
}

function glyphAlpha(x, y, n) {
  const cover = (dist) => Math.max(0, Math.min(1, 0.5 - dist));
  const circle = (node, radius) =>
    cover(Math.hypot(x - node.x * n, y - node.y * n) - radius * n);
  const stroke = (a, b, half) =>
    cover(segmentDistance(x, y, a.x * n, a.y * n, b.x * n, b.y * n) - half * n);

  let best = circle(GEO.hub, GEO.hub.r);
  for (const source of GEO.sources) {
    best = Math.min(1, best + stroke(source, GEO.hub, GEO.sourceWidth) + circle(source, source.r));
  }
  return Math.min(1, best + stroke(GEO.hub, GEO.out, GEO.outWidth) + circle(GEO.out, GEO.out.r));
}

/** Vector twin of `glyphAlpha`, drawn on the same unit grid. */
function buildSvg(n = 512) {
  const v = (value) => String(Number((value * n).toFixed(2)));
  const segment = (a, b, width) =>
    `<line x1="${v(a.x)}" y1="${v(a.y)}" x2="${v(b.x)}" y2="${v(b.y)}" stroke-width="${v(width * 2)}" />`;

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${n}" height="${n}" viewBox="0 0 ${n} ${n}" role="img" aria-labelledby="freellm-hub-title">
  <title id="freellm-hub-title">FreeLLM Hub</title>
  <defs>
    <linearGradient id="freellm-hub-plate" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="${hex(TOP)}" />
      <stop offset="1" stop-color="${hex(BOTTOM)}" />
    </linearGradient>
  </defs>
  <rect width="${n}" height="${n}" rx="${v(GEO.corner)}" fill="url(#freellm-hub-plate)" />
  <g stroke="${hex(GLYPH)}" stroke-linecap="round" fill="none">
${GEO.sources.map((source) => '    ' + segment(source, GEO.hub, GEO.sourceWidth)).join('\n')}
    ${segment(GEO.hub, GEO.out, GEO.outWidth)}
  </g>
  <g fill="${hex(GLYPH)}">
${[GEO.hub, ...GEO.sources, GEO.out].map((node) => '    ' + `<circle cx="${v(node.x)}" cy="${v(node.y)}" r="${v(node.r)}" />`).join('\n')}
  </g>
</svg>
`;
}

/** Monochrome 24px glyph without the coloured plate, for inline UI use. */
function buildGlyphSvg(n = 24) {
  const v = (value) => String(Number((value * n).toFixed(2)));
  const path = (a, b, width) =>
    `  <path d="M${v(a.x)} ${v(a.y)}L${v(b.x)} ${v(b.y)}" stroke-width="${v(width * 2)}" />`;
  const dot = (node) =>
    `  <circle cx="${v(node.x)}" cy="${v(node.y)}" r="${v(node.r)}" fill="currentColor" stroke="none" />`;

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${n}" height="${n}" viewBox="0 0 ${n} ${n}" fill="none" stroke="currentColor" stroke-linecap="round">
${GEO.sources.map((source) => path(source, GEO.hub, GEO.sourceWidth)).join('\n')}
${path(GEO.hub, GEO.out, GEO.outWidth)}
${dot(GEO.hub)}
${GEO.sources.map(dot).join('\n')}
${dot(GEO.out)}
</svg>
`;
}

function render(size, samples) {
  const n = size * samples;
  const corner = n * GEO.corner;
  const out = Buffer.alloc(size * size * 4);

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let rAcc = 0;
      let gAcc = 0;
      let bAcc = 0;
      let aAcc = 0;

      for (let sy = 0; sy < samples; sy++) {
        for (let sx = 0; sx < samples; sx++) {
          const px = x * samples + sx + 0.5;
          const py = y * samples + sy + 0.5;
          const cov = roundedRectAlpha(px, py, n, corner);
          if (cov === 0) continue;
          const t = py / n;
          const g = glyphAlpha(px, py, n);
          const mix = g * cov;
          rAcc += cov * (TOP[0] + (BOTTOM[0] - TOP[0]) * t + (GLYPH[0] - (TOP[0] + (BOTTOM[0] - TOP[0]) * t)) * mix);
          gAcc += cov * (TOP[1] + (BOTTOM[1] - TOP[1]) * t + (GLYPH[1] - (TOP[1] + (BOTTOM[1] - TOP[1]) * t)) * mix);
          bAcc += cov * (TOP[2] + (BOTTOM[2] - TOP[2]) * t + (GLYPH[2] - (TOP[2] + (BOTTOM[2] - TOP[2]) * t)) * mix);
          aAcc += cov;
        }
      }

      const alpha = aAcc / (samples * samples);
      const d = (y * size + x) * 4;
      out[d + 3] = Math.round(alpha * 255);
      if (alpha > 0) {
        out[d] = Math.round(Math.min(255, rAcc / aAcc));
        out[d + 1] = Math.round(Math.min(255, gAcc / aAcc));
        out[d + 2] = Math.round(Math.min(255, bAcc / aAcc));
      }
    }
  }

  return out;
}

mkdirSync(outDir, { recursive: true });
const linuxDir = resolve(outDir, 'linux');
mkdirSync(linuxDir, { recursive: true });
mkdirSync(publicDir, { recursive: true });

const icns = [16, 24, 32, 48, 64, 256].map((size) => ({
  size,
  data: bmpEntry(size, render(size, size >= 128 ? 2 : 4)),
}));

// PNG payloads shared by the .icns container and the Linux icon directory.
const PNG_SIZES = [16, 32, 48, 64, 128, 256, 512, 1024];
const pngBySize = new Map();
for (const size of PNG_SIZES) {
  pngBySize.set(size, encodePng(size, render(size, size >= 256 ? 1 : 4)));
}

writeFileSync(resolve(outDir, 'icon.ico'), encodeIco(icns));
writeFileSync(resolve(outDir, 'icon.png'), pngBySize.get(256));
writeFileSync(resolve(outDir, 'tray.png'), encodePng(32, render(32, 4)));
writeFileSync(resolve(outDir, 'icon.icns'), encodeIcns(pngBySize));

// electron-builder picks Linux icons as `<size>x<size>.png` inside buildResources/linux.
for (const size of [16, 32, 48, 64, 128, 256, 512]) {
  writeFileSync(resolve(linuxDir, `${size}x${size}.png`), pngBySize.get(size));
}
writeFileSync(resolve(outDir, 'icon-512.png'), pngBySize.get(512));

// The vector master lives beside the rasters; the renderer serves a copy as its favicon.
writeFileSync(resolve(outDir, 'brand.svg'), buildSvg(512));
writeFileSync(resolve(outDir, 'brand-glyph.svg'), buildGlyphSvg(24));
writeFileSync(resolve(publicDir, 'logo.svg'), buildSvg(512));

console.log(
  '[icons] wrote icon.ico (16/24/32/48/64/256), icon.png (256), icon-512.png, tray.png (32), ' +
    `icon.icns (${ICNS_ENTRIES.length} PNG entries), linux/ (${[16, 32, 48, 64, 128, 256, 512].join('/')} px), ` +
    'brand.svg, brand-glyph.svg, src/renderer/public/logo.svg'
);
