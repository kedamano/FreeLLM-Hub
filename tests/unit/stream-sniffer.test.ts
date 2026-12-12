import { describe, expect, it, vi } from 'vitest';

import { OpenAICompatibleAdapter } from '../../src/core/providers/openai-compatible/adapter';
import { OllamaAdapter } from '../../src/core/providers/local/ollama-adapter';
import { sniffStreamBody } from '../../src/core/providers/stream-sniffer';
import type { GatewayMessage, StreamChunk } from '../../src/core/providers/contracts';

const messages: GatewayMessage[] = [{ role: 'user', content: 'hi' }];

function bodyFromText(text: string) {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(text));
      controller.close();
    },
  });
}

function stubStream(headers: Record<string, string>, text: string) {
  const body = bodyFromText(text);
  vi.stubGlobal('fetch', () =>
    Promise.resolve({ ok: true, status: 200, headers: new Headers(headers), body })
  );
}

async function collectOpenAI(adapter: OpenAICompatibleAdapter): Promise<StreamChunk[]> {
  const chunks: StreamChunk[] = [];
  for await (const chunk of adapter.chatStream(messages, 'test-model')) chunks.push(chunk);
  return chunks;
}

describe('stream response body-shape detection', () => {
  it('sniffer replays SSE bytes and yields prefix for SSE bodies', async () => {
    const decoder = new TextDecoder();
    const body = bodyFromText('data: {"choices":[]}\n\nmore');
    const reader = body.getReader();
    const result = await sniffStreamBody(reader, decoder);
    expect(result.prefix).toContain('data: {"choices":[]}\n\nmore');
    expect(result.parsed).toBeUndefined();
    reader.releaseLock();
  });

  it('sniffer parses a complete JSON body that was requested as a stream', async () => {
    const decoder = new TextDecoder();
    const payload = { choices: [{ message: { content: 'full answer' } }] };
    const body = bodyFromText(JSON.stringify(payload));
    const reader = body.getReader();
    const result = await sniffStreamBody(reader, decoder);
    expect(result.parsed).toEqual(payload);
    reader.releaseLock();
  });

  it('OpenAI adapter accepts SSE frames mislabelled as application/json', async () => {
    const adapter = new OpenAICompatibleAdapter({
      providerId: 'sniff-test',
      providerName: 'sniff-test',
      baseUrl: 'https://api.example.com/v1',
      authType: 'api-key',
    });
    adapter.setCredentials(['key-1']);
    stubStream(
      { 'Content-Type': 'application/json' },
      'data: {"choices":[{"delta":{"content":" streamed"}}]}\n\n' +
        'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":2,"completion_tokens":3,"total_tokens":5}}\n\n' +
        'data: [DONE]\n\n'
    );

    const chunks = await collectOpenAI(adapter);
    expect(chunks.map((c) => c.content).filter(Boolean)).toEqual([' streamed']);
    expect(chunks.some((c) => c.finishReason === 'stop' && c.usage?.completionTokens === 3)).toBe(true);
    vi.unstubAllGlobals();
  });

  it('OpenAI adapter converts a non-streaming JSON body sent despite stream:true', async () => {
    const adapter = new OpenAICompatibleAdapter({
      providerId: 'sniff-test',
      providerName: 'sniff-test',
      baseUrl: 'https://api.example.com/v1',
      authType: 'api-key',
    });
    adapter.setCredentials(['key-1']);
    stubStream(
      { 'Content-Type': 'application/json' },
      JSON.stringify({
        choices: [
          {
            message: { content: 'the full answer', reasoning_content: 'thought' },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 4, completion_tokens: 6, total_tokens: 10 },
      })
    );

    const chunks = await collectOpenAI(adapter);
    expect(chunks).toHaveLength(1);
    expect(chunks[0].content).toBe('the full answer');
    expect(chunks[0].reasoningContent).toBe('thought');
    expect(chunks[0].finishReason).toBe('stop');
    expect(chunks[0].usage?.totalTokens).toBe(10);
    vi.unstubAllGlobals();
  });

  it('Ollama adapter converts a non-streaming JSON body sent despite stream:true', async () => {
    const adapter = new OllamaAdapter({
      providerId: 'ollama-sniff-test',
      providerName: 'ollama-sniff-test',
      authType: 'none',
    } as never);
    Object.defineProperty(adapter, 'baseUrl', { value: 'http://127.0.0.1:11434' });
    stubStream(
      { 'Content-Type': 'application/json' },
      JSON.stringify({
        done: true,
        message: { content: 'local answer' },
        prompt_eval_count: 7,
        eval_count: 9,
      })
    );

    const chunks: StreamChunk[] = [];
    for await (const chunk of adapter.chatStream(messages, 'local-model')) chunks.push(chunk);
    expect(chunks).toHaveLength(1);
    expect(chunks[0].content).toBe('local answer');
    expect(chunks[0].finishReason).toBe('stop');
    expect(chunks[0].usage?.totalTokens).toBe(16);
    vi.unstubAllGlobals();
  });
});
