import { afterEach, describe, expect, it, vi } from 'vitest';
import { chatWithGateway } from '../../src/main/services/gateway-chat.js';

const target = { url: 'http://127.0.0.1:4321/', token: 'gateway-token' };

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

describe('chatWithGateway', () => {
  it('rejects an empty message before calling the gateway', async () => {
    vi.stubGlobal('fetch', fetchMock);
    const result = await chatWithGateway({
      target,
      dialect: 'chat',
      history: [],
      message: '   ',
    });

    expect(result.ok).toBe(false);
    expect(result.error).toBe('消息不能为空');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sends the chat dialect with history and parses a JSON reply', async () => {
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockResolvedValue(
      textResponse(
        JSON.stringify({
          model: 'demo-model',
          choices: [{ message: { content: 'hello' } }],
          usage: { prompt_tokens: 8, completion_tokens: 4, total_tokens: 12 },
        })
      )
    );

    const result = await chatWithGateway({
      target,
      dialect: 'chat',
      history: [{ role: 'assistant', content: 'earlier' }],
      message: 'hi',
      model: 'demo-model',
      temperature: 0.3,
      maxTokens: 100,
    });

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:4321/v1/chat/completions');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer gateway-token');
    const body = JSON.parse(String(init.body));
    expect(body.messages).toEqual([
      { role: 'assistant', content: 'earlier' },
      { role: 'user', content: 'hi' },
    ]);
    expect(body.temperature).toBe(0.3);
    expect(body.max_tokens).toBe(100);

    expect(result.ok).toBe(true);
    expect(result.content).toBe('hello');
    expect(result.usage).toEqual({ promptTokens: 8, completionTokens: 4, totalTokens: 12 });
  });

  it('parses chat streaming SSE deltas with usage', async () => {
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockResolvedValue(
      sseResponse([
        'data: {"model":"demo","choices":[{"delta":{"content":"Hel"}}]}\n\n',
        'data: {"model":"demo","choices":[{"delta":{"content":"lo"}}]}\n\n',
        'data: {"model":"demo","choices":[{"delta":{}}],"usage":{"prompt_tokens":5,"completion_tokens":2,"total_tokens":7}}\n\n',
        'data: [DONE]\n\n',
      ])
    );

    const result = await chatWithGateway({
      target,
      dialect: 'chat',
      history: [],
      message: 'hi',
      stream: true,
    });

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect((init.headers as Record<string, string>).Accept).toBe('text/event-stream');

    expect(result.ok).toBe(true);
    expect(result.content).toBe('Hello');
    expect(result.model).toBe('demo');
    expect(result.usage?.totalTokens).toBe(7);
  });

  it('sends the anthropic dialect and parses streaming SSE blocks', async () => {
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockResolvedValue(
      sseResponse([
        'event: message_start\ndata: {"type":"message_start","message":{"model":"claude-x","usage":{"input_tokens":12,"cache_read_input_tokens":6}}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Hi"}}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":7}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ])
    );

    const result = await chatWithGateway({
      target,
      dialect: 'anthropic',
      history: [],
      message: 'hi',
      stream: true,
    });

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:4321/v1/messages');
    expect((init.headers as Record<string, string>)['anthropic-version']).toBe('2023-06-01');
    const body = JSON.parse(String(init.body));
    expect(body.max_tokens).toBe(1024);
    expect(body.stream).toBe(true);

    expect(result.ok).toBe(true);
    expect(result.content).toBe('Hi');
    expect(result.usage).toEqual({
      promptTokens: 12,
      completionTokens: 7,
      totalTokens: 19,
      cachedPromptTokens: 6,
    });
  });

  it('parses the Responses dialect streaming output_text deltas', async () => {
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockResolvedValue(
      sseResponse([
        'event: response.created\ndata: {"type":"response.created","response":{"model":"gpt-x"}}\n\n',
        'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"Hi "}\n\n',
        'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"there"}\n\n',
        'event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":9,"output_tokens":4,"total_tokens":13}}}\n\n',
      ])
    );

    const result = await chatWithGateway({
      target,
      dialect: 'responses',
      history: [],
      message: 'hi',
      stream: true,
    });

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:4321/v1/responses');
    const body = JSON.parse(String(init.body));
    expect(body.input).toBe('user: hi');

    expect(result.ok).toBe(true);
    expect(result.content).toBe('Hi there');
    expect(result.usage?.totalTokens).toBe(13);
  });

  it('reports an HTTP error with the upstream message', async () => {
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockResolvedValue(
      textResponse(JSON.stringify({ error: { message: 'upstream exploded' } }), { status: 502 })
    );

    const result = await chatWithGateway({ target, dialect: 'chat', history: [], message: 'hi' });

    expect(result.ok).toBe(false);
    expect(result.status).toBe(502);
    expect(result.error).toBe('upstream exploded');
  });

  it('normalizes an aborted fetch into a timeout message', async () => {
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockRejectedValue(new Error('The operation was aborted'));

    const result = await chatWithGateway({ target, dialect: 'chat', history: [], message: 'hi' });

    expect(result.ok).toBe(false);
    expect(result.error).toBe('请求超时');
  });
});
