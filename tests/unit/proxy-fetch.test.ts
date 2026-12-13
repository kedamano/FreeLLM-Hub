import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchWithProxy, parseProxyUrls } from '../../src/core/providers/openai-compatible/proxy-fetch';

describe('proxy urls', () => {
  afterEach(() => vi.restoreAllMocks());

  it('normalises unique http(s) proxies', () => {
    expect(parseProxyUrls('http://127.0.0.1:7897\nhttps://proxy.example.com,')).toEqual([
      'http://127.0.0.1:7897', 'https://proxy.example.com',
    ]);
  });

  it('rejects proxy credentials', () => {
    expect(() => parseProxyUrls('http://user:pass@127.0.0.1:7897')).toThrow(/凭据/);
  });

  it('bypasses proxy when Electron is unavailable', async () => {
    const response = new Response('ok');
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(response);
    await expect(fetchWithProxy('https://example.com', {}, ['http://127.0.0.1:7897'])).resolves.toBe(response);
    expect(fetchSpy).toHaveBeenCalledWith('https://example.com', {});
  });
});
