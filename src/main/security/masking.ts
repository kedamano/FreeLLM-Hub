import { randomBytes } from 'node:crypto';
import type { GatewayContent, GatewayContentPart } from '../../shared/types/index.js';

/**
 * Reversible secret masking (inspired by yetone/magpie).
 *
 * `src/main/security/secret-redaction.ts` already destroys secrets for the *audit
 * trail* — it is one-way (`sk-ab…cd****`), which is exactly what you want in a log
 * row and useless for a live request because the provider never sees the value it
 * needs. This module is the opposite tool: it swaps every secret in the outbound
 * prompt for a placeholder such as `{{SECRET_API_KEY_a1b2_3}}`, forwards the
 * request, and swaps the placeholders back in the reply. The secret therefore never
 * leaves the machine, while the model can still reason about "the API key" as a
 * slot. The mapping lives only in this per-request object; it is never persisted,
 * so a crash mid-request cannot leak it to disk.
 *
 * Placeholders are deliberately `{{...}}` shaped: they read as an obvious slot to a
 * language model (so it tends to echo them back verbatim) and they survive JSON,
 * YAML and shell quoting intact. The restore step keys its lookup on the exact
 * placeholder string rather than a positional index, so a model that reorders or
 * repeats placeholders still round-trips correctly.
 */

/** Prefix every generated placeholder carries, so restore is tolerant to model edits. */
const PLACEHOLDER_OPEN = '{{SECRET_';

interface SecretPattern {
  name: string;
  regex: RegExp;
  /** Capture group holding the secret; when omitted the whole match is masked. */
  group?: number;
}

/**
 * Detection order is significant: the broad "key=value" and "Bearer" rules run last
 * so a well-known token shape (sk-, AKIA, JWT) is labelled with its own category
 * instead of a generic one. Every pattern carries a length floor to keep short
 * incidental matches (`a=b`) from being masked.
 */
const SECRET_PATTERNS: SecretPattern[] = [
  {
    name: 'PRIVATE_KEY',
    regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  },
  { name: 'JWT', regex: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g },
  {
    name: 'ANTHROPIC_KEY',
    regex: /\bsk-ant-[A-Za-z0-9_-]{12,}\b/g,
  },
  { name: 'OPENAI_KEY', regex: /\bsk-[A-Za-z0-9_-]{16,}\b/g },
  { name: 'AWS_KEY', regex: /\b(AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { name: 'GITHUB_TOKEN', regex: /\bgh[pousr]_[A-Za-z0-9]{30,}\b/g },
  { name: 'SLACK_TOKEN', regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g },
  { name: 'GOOGLE_KEY', regex: /\bAIza[0-9A-Za-z_-]{30,}\b/g },
  {
    name: 'EMAIL',
    regex: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
  },
  {
    name: 'AUTH_HEADER',
    regex: /\b(Bearer|Basic|Token)[ \t]+([A-Za-z0-9._+=/-]{16,})/gi,
    group: 2,
  },
  {
    name: 'ASSIGNED_SECRET',
    // Catches key/secret/token/password/credential assignments in JSON, env, YAML,
    // query strings and prose. Group 1 (or 2) is the value; the key name is kept so
    // the model still understands what the slot represents.
    regex:
      /\b((?:api[\s_-]?key|apikey|access[\s_-]?token|auth[\s_-]?token|client[\s_-]?secret|secret|password|passwd|pwd|credential|token)[ ]*[:=][ ]*)(["']?)([A-Za-z0-9._+=/-]{12,})/gi,
    group: 3,
  },
];

function sanitizeCategory(name: string): string {
  return name.replace(/[^A-Z0-9]+/g, '_');
}

/**
 * A single request's masking state. Create one with {@link createMaskSession}, run
 * {@link maskText} / {@link maskContent} on everything you send upstream, then
 * {@link restoreText} on the reply. Never serialize this object.
 */
export interface MaskSession {
  /** Short random per-request nonce woven into every placeholder. */
  readonly nonce: string;
  /** placeholder -> original secret. Insertion order = discovery order. */
  readonly values: Map<string, string>;
  /** Distinct secrets masked (a secret seen twice counts once). */
  maskedCount(): number;
  /**
   * Register `secret` under `category` and return its placeholder. Reusing an
   * already-masked secret returns the same placeholder, so repeated secrets round-trip
   * as one slot. Used by {@link maskText}; otherwise safe to ignore.
   */
  placeholderFor(secret: string, category: string): string;
}

export function createMaskSession(): MaskSession {
  const nonce = randomBytes(2).toString('hex'); // 4 hex chars
  const values = new Map<string, string>();
  const byValue = new Map<string, string>();

  const placeholderFor = (secret: string, category: string): string => {
    const existing = byValue.get(secret);
    if (existing) return existing;
    const index = values.size;
    const placeholder = `${PLACEHOLDER_OPEN}${sanitizeCategory(category)}_${nonce}_${index}}}`;
    values.set(placeholder, secret);
    byValue.set(secret, placeholder);
    return placeholder;
  };

  return {
    nonce,
    values,
    maskedCount: () => values.size,
    placeholderFor,
  };
}

/**
 * Replace every recognised secret in `text` with a placeholder. Returns the masked
 * text; the reverse mapping is recorded on `session`. A null session or empty text
 * is returned untouched.
 */
export function maskText(text: string, session: MaskSession | null): string {
  if (!session || !text) return text;
  let out = text;

  for (const pattern of SECRET_PATTERNS) {
    pattern.regex.lastIndex = 0;
    out = out.replace(pattern.regex, (match: string, ...rest: unknown[]) => {
      if (!pattern.group) {
        if (match.length === 0) return match;
        return session.placeholderFor(match, pattern.name);
      }
      const groups = rest as (string | undefined)[];
      const value = groups[pattern.group - 1];
      if (typeof value !== 'string' || value.length === 0) return match;
      // Rebuild the match with only the captured secret swapped, keeping any
      // surrounding punctuation (`api_key = "VALUE"` keeps `api_key = "` and `"`).
      const at = match.lastIndexOf(value);
      if (at === -1) return match;
      const placeholder = session.placeholderFor(value, pattern.name);
      return match.slice(0, at) + placeholder + match.slice(at + value.length);
    });
  }

  return out;
}

function restoreWithMap(text: string, values: Map<string, string>): string {
  let out = text;
  for (const [placeholder, secret] of values) {
    // split/join avoids regex-escaping the `{}` in the placeholder.
    if (out.includes(placeholder)) out = out.split(placeholder).join(secret);
  }
  return out;
}

/** Swap every placeholder `session` created back to its secret. */
export function restoreText(text: string, session: MaskSession | null): string {
  if (!session || !text || session.values.size === 0) return text;
  return restoreWithMap(text, session.values);
}

/**
 * Streaming-safe restore. Placeholders frequently split across SSE chunk
 * boundaries (`{{SECRET_` … `a1}}`), so a naive per-chunk replace leaks a partial
 * placeholder to the client. This restorer holds back any trailing `{{` that has not
 * yet closed and only emits text once the placeholder is complete; {@link flush}
 * releases the tail when the stream ends.
 */
export class StreamingRestorer {
  private carry = '';

  constructor(private readonly session: MaskSession | null) {}

  /** Returns the portion that is safe to emit now, with placeholders restored. */
  push(text: string): string {
    if (!this.session || this.session.values.size === 0) {
      const held = this.carry;
      this.carry = '';
      return held + text;
    }
    this.carry += text;
    const cut = this.holdIndex(this.carry);
    const emit = this.carry.slice(0, cut);
    this.carry = this.carry.slice(cut);
    return restoreWithMap(emit, this.session.values);
  }

  /** Emit anything still buffered at end of stream (restored if a full placeholder). */
  flush(): string {
    const tail = this.carry;
    this.carry = '';
    if (tail && this.session && this.session.values.size > 0) {
      return restoreWithMap(tail, this.session.values);
    }
    return tail;
  }

  /** Index from which the remainder looks like an unfinished placeholder. */
  private holdIndex(s: string): number {
    for (let i = s.indexOf('{{'); i !== -1; i = s.indexOf('{{', i + 1)) {
      const close = s.indexOf('}}', i);
      if (close === -1) return i; // unmatched open -> hold from here
      i = close; // skip past this complete brace pair, keep scanning
    }
    // A single trailing '{' may be the first half of a `{{` that arrives next chunk.
    if (s.endsWith('{')) return s.length - 1;
    return s.length;
  }
}

/**
 * Mask every text part of a message body in place-safe fashion. Non-text parts
 * (images) and null content pass through unchanged. Returns a new body only when
 * something was masked.
 */
export function maskContent(content: GatewayContent, session: MaskSession | null): GatewayContent {
  if (!session || content === null || content === undefined) return content;
  if (typeof content === 'string') return maskText(content, session);
  let changed = false;
  const parts: GatewayContentPart[] = [];
  for (const part of content) {
    if (part && part.type === 'text' && typeof part.text === 'string') {
      const masked = maskText(part.text, session);
      if (masked !== part.text) changed = true;
      parts.push({ ...part, text: masked });
    } else {
      parts.push(part);
    }
  }
  return changed ? parts : content;
}

/** Total plaintext secret characters masked — used only for stats. */
export function maskedChars(session: MaskSession | null): number {
  if (!session) return 0;
  let total = 0;
  for (const secret of session.values.values()) total += secret.length;
  return total;
}
