import { afterEach, describe, expect, it, vi } from 'vitest';

import { OpenAICompatibleAdapter } from '../../src/core/providers/openai-compatible/adapter';
import type { GatewayMessage } from '../../src/core/providers/contracts';

const exits = vi.hoisted(() => ({
  applied: [] as string[],
  partitions: [] as string[],
}));

vi.mock('electron', () => ({
  session: {
    fromPartition: (partition: string) => ({
      setProxy: async (config: { mode: string; proxyRules: string }) => {
        exits.applied.push(config.proxyRules);
        exits.partitions.push(partition);
      },
    }),
  },
}));

function makeAdapter(proxy?: string): OpenAICompatibleAdapter {
  const adapter = new OpenAICompatibleAdapter({
    providerId: 'lane-exit-test',
    providerName: 'lane-exit-test',
    baseUrl: 'https://api.example.com/v1',
    authType: 'api-key',
    ...(proxy ? { settings: { proxy } } : {}),
  });
  adapter.setCredentials(['key-1']);
  return adapter;
}

function stubJson(body: unknown) {
  vi.stubGlobal('fetch', () =>
    Promise.resolve({ ok: true, status: 200, headers: new Headers(), json: async () => body })
  );
}

function stubSse(frames: string[]) {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) controller.enqueue(encoder.encode(frame));
      controller.close();
    },
  });
  vi.stubGlobal('fetch', () =>
    Promise.resolve({ ok: true, status: 200, headers: new Headers(), body })
  );
}

const messages: GatewayMessage[] = [{ role: 'user', content: 'hi' }];

afterEach(() => {
  exits.applied.length = 0;
  exits.partitions.length = 0;
  vi.unstubAllGlobals();
});

describe('per-request lane exit', () => {
  it('uses the provider proxy when the request carries none', async () => {
    stubJson({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage: { total_tokens: 2 } });

    await makeAdapter('http://127.0.0.1:1111').chat(messages, 'test-model');

    expect(exits.applied).toContain('http://127.0.0.1:1111');
  });

  it('overrides the provider proxy with the request-level exits', async () => {
    stubJson({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage: { total_tokens: 2 } });

    await makeAdapter('http://127.0.0.1:1111').chat(messages, 'test-model', {
      proxyUrls: ['http://127.0.0.1:2222', 'http://127.0.0.1:2223'],
    });

    expect(exits.applied.length).toBe(1);
    expect(['http://127.0.0.1:2222', 'http://127.0.0.1:2223']).toContain(exits.applied[0]);
  });

  it('applies the request-level exits to streaming as well', async () => {
    stubSse(['data: {"choices":[{"delta":{"content":"ok"}}]}\n', 'data: [DONE]\n']);

    const chunks: string[] = [];
    for await (const chunk of makeAdapter('http://127.0.0.1:1111').chatStream(
      messages,
      'test-model',
      { proxyUrls: ['http://127.0.0.1:3333'] }
    )) {
      chunks.push(chunk.content ?? '');
    }

    expect(chunks.join('')).toBe('ok');
    expect(exits.applied).toContain('http://127.0.0.1:3333');
    expect(exits.partitions).toHaveLength(1);
  });

  it('sends requests directly when neither the request nor the provider declares an exit', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      Response.json({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage: { total_tokens: 2 } })
    );

    await makeAdapter().chat(messages, 'test-model');

    expect(exits.applied).toEqual([]);
    expect(fetchSpy).toHaveBeenCalled();
    fetchSpy.mockRestore();
  });
});
