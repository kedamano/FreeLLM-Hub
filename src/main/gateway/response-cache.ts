import type { GatewayResponse } from '../../shared/types/index.js';

export interface ResponseCacheOptions {
  /** Entries older than this are treated as expired; defaults to five minutes. */
  ttlMs?: number;
  /** Oldest entries are evicted after this capacity; defaults to 128. */
  maxEntries?: number;
  /** Injectable millisecond clock for deterministic TTL tests. */
  now?: () => number;
}

export interface ResponseCacheStats {
  entries: number;
  hits: number;
  misses: number;
}

interface CacheEntry {
  response: GatewayResponse;
  expiresAt: number;
}

/**
 * Process-local TTL + LRU cache for deterministic gateway replies. The cache stores
 * only completed gateway responses, never client credentials, and is intended to be
 * wired behind an explicit application setting rather than enabled unconditionally.
 */
export class ResponseCache {
  private readonly entries = new Map<string, CacheEntry>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private hits = 0;
  private misses = 0;

  now: () => number;

  constructor(options: ResponseCacheOptions = {}) {
    this.ttlMs = options.ttlMs ?? 5 * 60 * 1000;
    this.maxEntries = options.maxEntries ?? 128;
    this.now = options.now ?? Date.now;
    if (!(this.ttlMs > 0)) throw new Error('Response cache TTL must be greater than zero');
    if (!(this.maxEntries > 0)) throw new Error('Response cache capacity must be greater than zero');
  }

  get(key: string): GatewayResponse | null {
    const entry = this.entries.get(key);
    if (!entry) {
      this.misses += 1;
      return null;
    }
    if (entry.expiresAt <= this.now()) {
      this.entries.delete(key);
      this.misses += 1;
      return null;
    }
    this.entries.delete(key);
    this.entries.set(key, entry);
    this.hits += 1;
    return entry.response;
  }

  set(key: string, response: GatewayResponse): void {
    this.entries.set(key, { response, expiresAt: this.now() + this.ttlMs });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next();
      if (oldest.done) break;
      this.entries.delete(oldest.value);
    }
  }

  clear(): void {
    this.entries.clear();
  }

  stats(): ResponseCacheStats {
    return { entries: this.entries.size, hits: this.hits, misses: this.misses };
  }
}
