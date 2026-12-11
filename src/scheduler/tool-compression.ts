import type { GatewayContent, GatewayContentPart } from '../shared/types/index.js';

/**
 * Tool-output compression for `role: 'tool'` messages (inspired by
 * Ebony-Vinyl/dsh-our-free-model's "RTK" return-token keeper).
 *
 * Agentic coding tools feed enormous command outputs straight back into the next
 * prompt: `git diff`, `grep -r`, `ls -R`, `npm install`, test runners. Most of those
 * bytes are noise the model never needs — ANSI colour codes, spinner/progress bars,
 * thousands of identical `Downloading…` lines, blank-line runs, and file paths that
 * repeat a common prefix. Sending them verbatim burns the context window and the user's
 * quota on every follow-up turn.
 *
 * This module rewrites a tool result into a smaller string that keeps every line the
 * model would actually act on. It is deliberately *safe-first*:
 *
 *  - Lines that look like errors, warnings, failures or the diff/test content itself are
 *    never dropped — only cosmetically normalised.
 *  - Every transform is idempotent: compressing already-compressed text is a no-op.
 *  - If any transform throws, the original text is returned untouched. A compression bug
 *    must never corrupt a request.
 *  - Nothing is compressed unless it actually shrinks the payload; if a filter somehow
 *    grows the text we keep the original.
 *
 * The gateway has no function name on a tool message, so the output *kind* is inferred
 * from the text itself ({@link detectToolKind}) and only universally-safe passes run.
 */

/** UTF-8 byte length, without depending on Node's Buffer so this stays test/browser safe. */
const encoder = new TextEncoder();
export function byteLength(text: string): number {
  return encoder.encode(text).length;
}

export type ToolKind =
  | 'git-diff'
  | 'git-log'
  | 'git-status'
  | 'search'
  | 'listing'
  | 'build-log'
  | 'test-log'
  | 'generic';

export interface CompressionResult {
  /** The text to forward upstream — the original when compression did not help. */
  content: string;
  beforeBytes: number;
  afterBytes: number;
  /** `beforeBytes - afterBytes`, floored at 0. */
  savedBytes: number;
  /** True only when the forwarded text differs from the input. */
  changed: boolean;
  /** The detected kind, recorded for audit even when nothing was saved. */
  kind: ToolKind;
}

// A line carrying one of these markers is *signal*: noisier filters must keep it whole.
const ERROR_MARKERS =
  /(^|\s)(error|err!|failed|failure|fatal|panic|exception|traceback|cannot|undefined (?:is not|reference)|not found|denied|forbidden|unauthorised|unauthorized|warning|warn\b|⨯|✖|✗|×)/i;

// Progress-bar / spinner frames: `####---- 45%`, `⠋⠙⠹` braille spinners, `[2B` kbdb-style.
const PROGRESS_LINE = /^\s*(?:[\u2800-\u28FF▁-█⣀-⣿\-=#*>.]+\s*\d{1,3}%?\s*.*|[\u2800-\u28FF]+\s*(?:[^\s].*)?)\s*$/;
// Download/upload chatter that repeats per package with no durable value.
const NOISE_LINE =
  /^\s*(?:[\w.-]+\s+[\w.:/-]+\s*(?:\.{3,}|\[.*\])|npm\s+(?:notice|warn)\s+(?:deprecat|tar|http)|yarn\s+outdated|Resolving packages|Fetching package|postinstall|\d+\s+(?:packages?\s+)?(?:added|removed|updated)\b.*)\s*$/i;

/**
 * Classify a tool result so callers can log *what* got compressed. Detection is cheap and
 * ordered: the strongest structural signatures (diff headers, `commit` blocks) win before
 * the looser keyword heuristics. A wrong guess is harmless — the per-kind rules below are
 * all safe passes, so `generic` still benefits from ANSI/blank/dedup cleanup.
 */
export function detectToolKind(text: string): ToolKind {
  if (!text) return 'generic';
  const head = text.slice(0, 2000);

  if (/^diff --git /m.test(head) || /^(@@ -\d+,\d+ \+\d+,\d+ @@)/m.test(head) || /^index [0-9a-f]{7,}\.\.[0-9a-f]{7,}/m.test(head)) {
    return 'git-diff';
  }
  if (/^commit [0-9a-f]{7,40}$/m.test(head) || /^\s*[0-9a-f]{7,}\s+\S.*\(\s*(?:[A-Za-z][A-Za-z ]+|\d{4}-\d{2}-\d{2})\s*\)/m.test(head)) {
    return 'git-log';
  }
  if (/On branch .+\n(?:Your branch|nothing to commit|Changes)/i.test(head) || /^On branch .+/m.test(head)) {
    return 'git-status';
  }
  if (/^(npm|pnpm|yarn)\b|Building for|vite v|webpack|Compiling|Browserslist|added \d+ packages?/i.test(head)) {
    return 'build-log';
  }
  if (/\b(?:tests?|suites?)\b.*\b(passed|failed|pending|skipped)\b/i.test(head) || /PASS\s+\S|\bFAIL\s+\S|Test Summary|Ran \d+ tests?/i.test(head)) {
    return 'test-log';
  }
  // `path/to/file.ts:12: some text` — ripgrep / grep -n output.
  if (/^[^\s:]+:\d+:/m.test(head)) {
    return 'search';
  }
  // Directory listing: many bare path/name lines, often with a permissions column.
  const lines = head.split('\n').filter(Boolean);
  if (lines.length >= 4) {
    const pathish = lines.filter((l) => /^[\s\S]{0,60}\/[\s\S]*$|^[dcl-]rw/i.test(l.trim())).length;
    if (pathish / lines.length > 0.6) return 'listing';
  }
  return 'generic';
}

/** Strip ANSI CSI + OSC escape sequences (colour, cursor moves, hyperlinks). */
function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001B\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\u001B\][^\u0007\u001B]*(?:\u0007|\u001B\\)/g, '');
}

/** Collapse 3+ consecutive blank lines to a single blank line. */
function collapseBlankRuns(lines: string[]): string[] {
  const out: string[] = [];
  let blanks = 0;
  for (const line of lines) {
    if (line.trim() === '') {
      blanks++;
      if (blanks <= 1) out.push('');
      continue;
    }
    blanks = 0;
    out.push(line);
  }
  return out;
}

/**
 * Replace runs of an identical non-empty line with the line plus a `[repeated Nx]`
 * marker. Error lines are never folded (their repetition can matter), and the marker
 * format is chosen so re-running it is a no-op.
 */
function dedupeRepeatedLines(lines: string[]): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    let run = 1;
    while (i + run < lines.length && lines[i + run] === line) run++;
    if (run > 2 && line.trim() !== '' && !ERROR_MARKERS.test(line)) {
      out.push(`${line}  [repeated ${run}x]`);
    } else if (run > 1 && /^\S+.*\[repeated \d+x\]$/.test(line)) {
      // Already carries a marker; do not stack a second one.
      out.push(line);
    } else {
      for (let k = 0; k < run; k++) out.push(line);
    }
    i += run;
  }
  return out;
}

/**
 * Truncate a single very long line, keeping its head and tail so file paths / error
 * messages at both ends survive. Only purely informational lines (not diff/test content,
 * not errors) are shortened, and only when the line is absurdly long.
 */
function clampLongLine(line: string): string {
  const MAX = 2000;
  if (line.length <= MAX) return line;
  if (ERROR_MARKERS.test(line) || line.startsWith('+') || line.startsWith('-')) return line;
  const head = line.slice(0, 1200);
  const tail = line.slice(-600);
  const dropped = line.length - head.length - tail.length;
  return `${head}\n… [${dropped} chars elided] …\n${tail}`;
}

/**
 * Drop pure-noise lines (progress frames, package-download chatter) *between* content.
 * Any line matching {@link ERROR_MARKERS} is preserved. If the pass would remove
 * everything (a log that is nothing but noise), it is skipped so the caller still sees
 * the raw output rather than an empty string.
 */
function dropNoiseLines(lines: string[]): string[] {
  const kept: string[] = [];
  let dropped = 0;
  for (const line of lines) {
    const t = line.trim();
    if (t !== '' && !ERROR_MARKERS.test(line) && (PROGRESS_LINE.test(line) || NOISE_LINE.test(line))) {
      dropped++;
      continue;
    }
    kept.push(line);
  }
  return dropped > 0 && kept.length > 0 ? kept : lines;
}

/**
 * Compress a single tool-output string. Never throws; on any internal error the original
 * text is returned with `changed: false`.
 */
export function compressToolOutput(text: string, kind?: ToolKind): CompressionResult {
  const beforeBytes = byteLength(text);
  const detected = kind ?? detectToolKind(text);
  const passthrough = (changed = false): CompressionResult => ({
    content: text,
    beforeBytes,
    afterBytes: beforeBytes,
    savedBytes: 0,
    changed,
    kind: detected,
  });

  // Nothing to gain on tiny payloads — skip the work and never risk a rewrite.
  if (!text || beforeBytes < 200) return passthrough();

  try {
    let working = stripAnsi(text);
    let lines = working.split('\n');

    lines = dropNoiseLines(lines);
    lines = dedupeRepeatedLines(lines);
    lines = collapseBlankRuns(lines);
    lines = lines.map(clampLongLine);

    working = lines.join('\n');

    // Trailing whitespace on each line is pure noise for the model.
    working = working.replace(/[ \t]+$/gm, '');

    const afterBytes = byteLength(working);
    if (afterBytes >= beforeBytes) return passthrough();

    return {
      content: working,
      beforeBytes,
      afterBytes,
      savedBytes: beforeBytes - afterBytes,
      changed: true,
      kind: detected,
    };
  } catch {
    return passthrough();
  }
}

export interface ContentCompression {
  content: GatewayContent;
  beforeBytes: number;
  afterBytes: number;
  savedBytes: number;
  changed: boolean;
  kind: ToolKind;
}

/**
 * Compress a whole message body. Plain-string content is compressed directly; for
 * multimodal parts only the *text* parts are touched (images and provider-specific parts
 * pass through untouched), and the original array is returned unchanged when no text shrank.
 */
export function compressToolContent(content: GatewayContent): ContentCompression {
  const empty: ContentCompression = {
    content,
    beforeBytes: 0,
    afterBytes: 0,
    savedBytes: 0,
    changed: false,
    kind: 'generic',
  };
  if (content === null || content === undefined) return empty;

  if (typeof content === 'string') {
    const r = compressToolOutput(content);
    return r.changed
      ? { content: r.content, beforeBytes: r.beforeBytes, afterBytes: r.afterBytes, savedBytes: r.savedBytes, changed: true, kind: r.kind }
      : empty;
  }

  if (!Array.isArray(content)) return empty;

  let beforeBytes = 0;
  let afterBytes = 0;
  let changed = false;
  let kind: ToolKind = 'generic';
  const parts: GatewayContentPart[] = [];
  for (const part of content) {
    if (part && part.type === 'text' && typeof part.text === 'string') {
      const r = compressToolOutput(part.text);
      beforeBytes += r.beforeBytes;
      afterBytes += r.afterBytes;
      if (r.changed) {
        changed = true;
        kind = r.kind;
        parts.push({ ...part, text: r.content });
      } else {
        parts.push(part);
      }
    } else {
      parts.push(part);
    }
  }

  if (!changed) return empty;
  return {
    content: parts,
    beforeBytes,
    afterBytes,
    savedBytes: beforeBytes - afterBytes,
    changed: true,
    kind,
  };
}
