import { afterEach, describe, expect, it, vi } from 'vitest';
import { replayRequest, type ReplaySourceParams } from '../../src/main/services/audit-replay.js';

const target = { url: 'http://127.0.0.1:4321', token: 'gateway-token' };

function source(route: string, overrides: Partial<ReplaySourceParams> = {}): ReplaySourceParams {
  return {
    requestedModel: 'demo-model',
    route,
    stream: false,
    params: { maxTokens: 128, temperature: 0.2 },
    ...overrides,
  };
}

function textResponse(body: string, init: { status?: number; contentType?: string } = {}) {
  return new Response(body, {
    status: init.status ?? 200,
    headers: { 'content-type': init.contentType ?? 'application/json' },
  });
}

function sseResponse(chunks: string[]) {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder();
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

const fetchMock = vi.fn();

afterEach(() => {
  fetchMock.mockReset();
  vi.unstubAllGlobals();
});

describe('audit replay', () => {
  it('rejects unsupported routes without calling the gateway', async () => {
    vi.stubGlobal('fetch', fetchMock);
    const result = await replayRequest(target, source('/v1/embeddings'), {
      requestId: 'req_1',
      message: 'hi',
    });

    expect(result.ok).toBe(false);
    expect(result.error).toContain('仅支持对话类路由');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects an empty message', async () => {
    vi.stubGlobal('fetch', fetchMock);
    const result = await replayRequest(target, source('/v1/chat/completions'), {
      requestId: 'req_1',
      message: '   ',
    });

    expect(result.ok).toBe(false);
    expect(result.error).toBe('重放消息不能为空');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('replays a chat completion and maps content and usage', async () => {
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockResolvedValue(
      textResponse(
        JSON.stringify({
          model: 'demo-model',
          choices: [{ message: { content: 'hello', reasoning_content: 'thinking' } }],
          usage: {
            prompt_tokens: 10,
            completion_tokens: 5,
            total_tokens: 15,
            prompt_tokens_details: { cached_tokens: 4 },
            completion_tokens_details: { reasoning_tokens: 3 },
          },
        })
      )
    );

    const result = await replayRequest(target, source('/v1/chat/completions'), {
      requestId: 'req_1',
      message: 'hi',
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:4321/v1/chat/completions');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer gateway-token');
    const body = JSON.parse(String(init.body));
    expect(body.messages).toEqual([{ role: 'user', content: 'hi' }]);
    expect(body.max_tokens).toBe(128);
    expect(body.temperature).toBe(0.2);

    expect(result.ok).toBe(true);
    expect(result.content).toBe('hello');
    expect(result.reasoningContent).toBe('thinking');
    expect(result.usage).toEqual({
      promptTokens: 10,
      completionTokens: 5,
      totalTokens: 15,
      cachedPromptTokens: 4,
      reasoningTokens: 3,
    });
  });

  it('replays the Anthropic dialect with max_tokens and parses SSE blocks', async () => {
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockResolvedValue(
      sseResponse([
        'event: message_start\ndata: {"type":"message_start","message":{"model":"claude-x","usage":{"input_tokens":12,"cache_read_input_tokens":6}}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"hmm"}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Hel"}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"lo"}}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":7}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ])
    );

    const result = await replayRequest(target, source('/v1/messages', { stream: true }), {
      requestId: 'req_2',
      message: 'hi',
    });

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:4321/v1/messages');
    expect((init.headers as Record<string, string>)['anthropic-version']).toBe('2023-06-01');
    const body = JSON.parse(String(init.body));
    expect(body.max_tokens).toBe(128);
    expect(body.stream).toBe(true);

    expect(result.ok).toBe(true);
    expect(result.model).toBe('claude-x');
    expect(result.content).toBe('Hello');
    expect(result.reasoningContent).toBe('hmm');
    expect(result.usage).toEqual({
      promptTokens: 12,
      completionTokens: 7,
      totalTokens: 19,
      cachedPromptTokens: 6,
    });
  });

  it('replays the Responses dialect and parses output_text deltas', async () => {
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockResolvedValue(
      sseResponse([
        'event: response.created\ndata: {"type":"response.created","response":{"model":"gpt-x","usage":null}}\n\n',
        'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"Hi "}\n\n',
        'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"there"}\n\n',
        'event: response.completed\ndata: {"type":"response.completed","response":{"model":"gpt-x","status":"completed","usage":{"input_tokens":9,"output_tokens":4,"total_tokens":13}}}\n\n',
      ])
    );

    const result = await replayRequest(target, source('/v1/responses', { stream: true }), {
      requestId: 'req_3',
      message: 'hi',
    });

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:4321/v1/responses');
    const body = JSON.parse(String(init.body));
    expect(body.input).toBe('hi');
    expect(body.max_output_tokens).toBe(128);

    expect(result.ok).toBe(true);
    expect(result.content).toBe('Hi there');
    expect(result.usage?.totalTokens).toBe(13);
  });

  it('reports an HTTP error with the upstream message', async () => {
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockResolvedValue(
      textResponse(JSON.stringify({ error: { message: 'upstream exploded' } }), { status: 502 })
    );

    const result = await replayRequest(target, source('/v1/chat/completions'), {
      requestId: 'req_4',
      message: 'hi',
    });

    expect(result.ok).toBe(false);
    expect(result.status).toBe(502);
    expect(result.error).toBe('upstream exploded');
  });

  it('falls back to the HTTP status when the error body is not JSON', async () => {
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockResolvedValue(textResponse('gateway is down', { status: 503 }));

    const result = await replayRequest(target, source('/v1/chat/completions'), {
      requestId: 'req_5',
      message: 'hi',
    });

    expect(result.ok).toBe(false);
    expect(result.error).toBe('HTTP 503');
  });

  it('normalizes an aborted fetch into a timeout message', async () => {
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockRejectedValue(new Error('The operation was aborted'));

    const result = await replayRequest(target, source('/v1/chat/completions'), {
      requestId: 'req_6',
      message: 'hi',
    });

    expect(result.ok).toBe(false);
    expect(result.error).toBe('重放请求超时');
  });
});
