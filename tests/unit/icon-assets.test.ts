import { describe, it, expect } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';

const iconsDir = resolve(process.cwd(), 'resources/icons');

function pngSize(buf: Buffer): { width: number; height: number } {
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

describe('icon assets', () => {
  it('ships every icon referenced by electron-builder.yml and the tray', () => {
    expect(existsSync(resolve(iconsDir, 'icon.ico'))).toBe(true);
    expect(existsSync(resolve(iconsDir, 'tray.png'))).toBe(true);
    expect(existsSync(resolve(iconsDir, 'icon.png'))).toBe(true);
  });

  it('ships the vector brand mark used by the favicon and docs', () => {
    for (const name of ['brand.svg', 'brand-glyph.svg']) {
      const path = resolve(iconsDir, name);
      expect(existsSync(path), `${name} is missing`).toBe(true);

      const svg = readFileSync(path, 'utf8').trim();
      expect(svg.startsWith('<svg'), `${name} is not an SVG document`).toBe(true);
      expect(svg.endsWith('</svg>'), `${name} is truncated`).toBe(true);
      expect(svg).toContain('xmlns="http://www.w3.org/2000/svg"');
    }

    // The full mark carries the azure gradient identity; the glyph is monochrome on purpose so it
    // can inherit `currentColor` next to the other sidebar icons.
    const brand = readFileSync(resolve(iconsDir, 'brand.svg'), 'utf8');
    expect(brand).toContain('#147EF0');
    expect(brand).toContain('#03479B');
    expect(readFileSync(resolve(iconsDir, 'brand-glyph.svg'), 'utf8')).toContain('currentColor');
  });

  it('serves the same mark to the renderer as its favicon', () => {
    const path = resolve(process.cwd(), 'src/renderer/public/logo.svg');
    expect(existsSync(path)).toBe(true);

    const logo = readFileSync(path, 'utf8').trim();
    expect(logo.startsWith('<svg')).toBe(true);
    expect(logo.endsWith('</svg>')).toBe(true);
    expect(logo).toContain('#147EF0');
    expect(logo).toContain('#03479B');

    // The favicon link has to resolve inside the Vite renderer root (`src/renderer`).
    const html = readFileSync(resolve(process.cwd(), 'src/renderer/index.html'), 'utf8');
    expect(html).toMatch(/<link[^>]+rel="icon"[^>]+href="\.\/logo\.svg"/);
  });

  it('declares a valid ICO directory (the previous stub claimed a size larger than the file)', () => {
    const buf = readFileSync(resolve(iconsDir, 'icon.ico'));
    expect(buf.readUInt16LE(2)).toBe(1);

    const count = buf.readUInt16LE(4);
    expect(count).toBeGreaterThanOrEqual(4);
    expect(6 + count * 16).toBeLessThanOrEqual(buf.length);

    const sizes: number[] = [];
    for (let i = 0; i < count; i++) {
      const entry = 6 + i * 16;
      const width = buf[entry] === 0 ? 256 : buf[entry];
      const height = buf[entry + 1] === 0 ? 256 : buf[entry + 1];
      const size = buf.readUInt32LE(entry + 8);
      const offset = buf.readUInt32LE(entry + 12);

      expect(buf.readUInt16LE(entry + 6)).toBe(32);
      expect(offset + size).toBeLessThanOrEqual(buf.length);
      expect(size).toBeGreaterThan(40);
      sizes.push(width);
      expect(height).toBe(width);
    }

    expect(sizes).toContain(256);
    expect(sizes).toContain(32);
    expect(sizes).toContain(16);
  });

  it('ships PNG bitmaps at the sizes the tray and window expect', () => {
    const tray = readFileSync(resolve(iconsDir, 'tray.png'));
    expect(tray.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    expect(pngSize(tray)).toEqual({ width: 32, height: 32 });

    const app = readFileSync(resolve(iconsDir, 'icon.png'));
    expect(pngSize(app)).toEqual({ width: 256, height: 256 });
  });
});
