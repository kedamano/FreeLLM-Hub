import { describe, it, expect } from 'vitest';
import {
  compressToolOutput,
  compressToolContent,
  detectToolKind,
  byteLength,
} from '../../src/scheduler/tool-compression';

const ANSI = (s: string) => `\u001B[31m${s}\u001B[39m`;

describe('tool-compression', () => {
  describe('detectToolKind', () => {
    it('detects git diff', () => {
      expect(detectToolKind('diff --git a/x.ts b/x.ts\nindex 1234567..89abcde 100644\n@@ -1,2 +1,2 @@\n-a\n+b')).toBe('git-diff');
    });
    it('detects git log', () => {
      expect(detectToolKind('commit 1a2b3c4d5e6f7890\nAuthor: Jane <jane@example.com>\nDate:   Mon Jan 1 2026\n\n    fix thing')).toBe('git-log');
    });
    it('detects git status', () => {
      expect(detectToolKind('On branch main\nYour branch is up to date with origin/main.\n\nnothing to commit, working tree clean')).toBe('git-status');
    });
    it('detects search output', () => {
      expect(detectToolKind('src/app.ts:12: const x = 1;\nsrc/main.ts:4: export default x;')).toBe('search');
    });
    it('detects build logs', () => {
      expect(detectToolKind('npm WARN deprecated inflight@1.0.6\nnpm notice\nadded 1200 packages in 30s')).toBe('build-log');
    });
    it('falls back to generic for prose', () => {
      expect(detectToolKind('The function returns a number when called with one argument.')).toBe('generic');
    });
    it('returns generic for empty text', () => {
      expect(detectToolKind('')).toBe('generic');
    });
  });

  describe('compressToolOutput', () => {
    it('strips ANSI colour codes', () => {
      const text = ANSI('error: something went wrong here badly').repeat(1) + '\n' + 'x'.repeat(220);
      const r = compressToolOutput(text);
      expect(r.content).not.toContain('\u001B');
    });

    it('collapses runs of blank lines', () => {
      const text = 'line one content here\n\n\n\n\n\n\n\n\nline two content here\n' + 'pad'.repeat(80);
      const r = compressToolOutput(text);
      expect(r.content).not.toMatch(/\n\n\n/);
      expect(r.savedBytes).toBeGreaterThan(0);
    });

    it('folds repeated identical lines with a marker', () => {
      const text = ['useful header line', ...Array(40).fill('Downloading package abc'), 'footer line'].join('\n') + '\n' + 'z'.repeat(120);
      const r = compressToolOutput(text);
      expect(r.content).toContain('[repeated 40x]');
      expect(r.savedBytes).toBeGreaterThan(0);
    });

    it('never folds error-looking lines', () => {
      const text = Array(30).fill('Error: failed to resolve dependency graph').join('\n') + '\n' + 'q'.repeat(120);
      const r = compressToolOutput(text);
      expect(r.content).not.toContain('[repeated');
      expect((r.content.match(/Error:/g) || []).length).toBe(30);
    });

    it('is idempotent', () => {
      const text = ['header', ...Array(20).fill('progress ####---- 50%'), '', '', '', 'tail'].join('\n') + '\n' + 'm'.repeat(150);
      const once = compressToolOutput(text);
      const twice = compressToolOutput(once.content);
      expect(twice.changed).toBe(false);
      expect(twice.content).toBe(once.content);
    });

    it('leaves tiny payloads untouched', () => {
      const r = compressToolOutput('ok');
      expect(r.changed).toBe(false);
      expect(r.content).toBe('ok');
      expect(r.savedBytes).toBe(0);
    });

    it('does not grow the payload', () => {
      const text = 'a'.repeat(500);
      const r = compressToolOutput(text);
      expect(r.afterBytes).toBeLessThanOrEqual(r.beforeBytes);
      expect(r.savedBytes).toBeGreaterThanOrEqual(0);
    });

    it('preserves diff content lines', () => {
      const text = ['diff --git a/f.ts b/f.ts', 'index 1234567..89abcde 100644', '--- a/f.ts', '+++ b/f.ts', '@@ -1,3 +1,3 @@', ' context line', '-const a = 1', '+const a = 2', '+const b = 3'].join('\n') + '\n' + ' '.repeat(210);
      const r = compressToolOutput(text);
      expect(r.content).toContain('-const a = 1');
      expect(r.content).toContain('+const a = 2');
      expect(r.content).toContain('+const b = 3');
    });

    it('clamps an absurdly long single line, keeping head and tail', () => {
      const text = 'HEAD_MARKER ' + 'x'.repeat(6000) + ' TAIL_MARKER';
      const r = compressToolOutput(text);
      expect(r.content).toContain('HEAD_MARKER');
      expect(r.content).toContain('TAIL_MARKER');
      expect(r.content).toContain('chars elided');
      expect(r.savedBytes).toBeGreaterThan(0);
    });

    it('keeps error lines whole even when long', () => {
      const text = 'Error: ' + 'boom '.repeat(600);
      const r = compressToolOutput(text);
      expect(r.content).not.toContain('chars elided');
    });

    it('drops progress-bar noise but keeps real content', () => {
      const text = ['Building project', ...Array(30).fill('⠋ Compiling module 42/100'), 'Build succeeded'].join('\n') + '\n' + 'k'.repeat(150);
      const r = compressToolOutput(text);
      expect(r.content).toContain('Building project');
      expect(r.content).toContain('Build succeeded');
      expect(r.savedBytes).toBeGreaterThan(0);
    });

    it('trims trailing whitespace per line', () => {
      const text = 'first line   \nsecond line\t\t\n' + 'p'.repeat(210);
      const r = compressToolOutput(text);
      expect(r.content).not.toMatch(/ +\n/);
    });

    it('reports byte accounting correctly', () => {
      const text = 'a\n\n\n\n\n\n\n\n\n\n\n\n\n\n\n\n\n\n\nb\n' + 'c'.repeat(200);
      const r = compressToolOutput(text);
      expect(r.beforeBytes).toBe(byteLength(text));
      expect(r.afterBytes).toBe(byteLength(r.content));
      expect(r.savedBytes).toBe(r.beforeBytes - r.afterBytes);
    });

    it('handles multibyte content without corrupting it', () => {
      const text = '中文标题\n\n\n\n\n' + '中'.repeat(200);
      const r = compressToolOutput(text);
      expect(r.content).toContain('中文标题');
      expect(r.beforeBytes).toBe(byteLength(text));
    });
  });

  describe('compressToolContent', () => {
    it('compresses string content', () => {
      const text = 'x'.repeat(300) + '\n\n\n\n\n';
      const r = compressToolContent(text);
      expect(r.changed).toBe(true);
      expect(typeof r.content).toBe('string');
    });

    it('compresses only text parts and leaves images alone', () => {
      const parts = [
        { type: 'text' as const, text: 'log\n\n\n\n\n' + 'y'.repeat(300) },
        { type: 'image_url' as const, image_url: { url: 'data:image/png;base64,AAA' } },
      ];
      const r = compressToolContent(parts);
      expect(r.changed).toBe(true);
      const out = r.content as Array<Record<string, unknown>>;
      expect(out[1]).toEqual(parts[1]);
      expect(byteLength(String(out[0].text))).toBeLessThan(byteLength(parts[0].text));
    });

    it('returns the original reference when nothing shrinks', () => {
      const parts = [{ type: 'text' as const, text: 'short' }];
      const r = compressToolContent(parts);
      expect(r.changed).toBe(false);
      expect(r.content).toBe(parts);
    });

    it('handles null content', () => {
      const r = compressToolContent(null);
      expect(r.changed).toBe(false);
      expect(r.content).toBeNull();
      expect(r.savedBytes).toBe(0);
    });
  });
});
