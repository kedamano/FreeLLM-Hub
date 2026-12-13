import { describe, it, expect } from 'vitest';
import { ResponseCache } from '../../src/main/gateway/response-cache.js';
import type { GatewayResponse } from '../../src/shared/types/index.js';

function response(text: string): GatewayResponse {
  return {
    requestId: 'req',
    model: 'm',
    providerId: 'p',
    content: text,
    usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
    finishReason: 'stop',
    durationMs: 5,
    createdAt: new Date().toISOString(),
  };
}

describe('response cache', () => {
  it('stores and retrieves a cache entry', () => {
    const cache = new ResponseCache({ ttlMs: 60_000, maxEntries: 10 });
    cache.set('key-1', response('ok'));

    const hit = cache.get('key-1');
    expect(hit?.content).toBe('ok');
    expect(cache.stats().hits).toBe(1);
    expect(cache.stats().misses).toBe(0);
  });

  it('returns null for a missing key and counts a miss', () => {
    const cache = new ResponseCache();
    expect(cache.get('nope')).toBeNull();
    expect(cache.stats().misses).toBe(1);
  });

  it('expires entries after the TTL', () => {
    const cache = new ResponseCache({ ttlMs: 1000, now: () => 0 });
    cache.set('k', response('x'));

    cache.now = () => 2000;
    expect(cache.get('k')).toBeNull();
  });

  it('evicts the oldest entry past the capacity', () => {
    const cache = new ResponseCache({ ttlMs: 60_000, maxEntries: 2 });
    cache.set('a', response('a'));
    cache.set('b', response('b'));
    cache.set('c', response('c'));

    expect(cache.get('a')).toBeNull();
    expect(cache.get('b')?.content).toBe('b');
    expect(cache.get('c')?.content).toBe('c');
  });

  it('clear resets entries and keeps the stats counters', () => {
    const cache = new ResponseCache();
    cache.set('k', response('x'));
    cache.get('k');
    cache.clear();

    expect(cache.get('k')).toBeNull();
    expect(cache.stats().hits).toBe(1);
  });
});
