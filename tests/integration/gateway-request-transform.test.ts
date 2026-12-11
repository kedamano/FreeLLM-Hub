import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';

const audit = vi.hoisted(() => ({
  begin: vi.fn(() => true),
  event: vi.fn(() => true),
  complete: vi.fn(() => true),
  rejected: vi.fn(() => true),
}));

const recorder = vi.hoisted(() => ({ recordCall: vi.fn() }));

/** Settings the gateway reads; unset keys fall back to the feature defaults. */
const settings = vi.hoisted(() => new Map<string, string>());

vi.mock('electron', () => ({
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (s: string) => Buffer.from(s),
    decryptString: (b: Buffer) => b.toString(),
  },
  app: { getPath: () => '/tmp/fh-transform-test', isPackaged: false },
}));

vi.mock('../../src/core/config/app-config.js', () => ({
  isElectronRuntime: () => false,
  resetAppConfigCache: () => undefined,
  getAppConfig: () => ({
    isDev: true,
    userDataPath: '/tmp/fh-transform-test',
    dataDir: '/tmp/fh-transform-test/data',
    logDir: '/tmp/fh-transform-test/logs',
    configFilePath: '/tmp/fh-transform-test/settings.json',
    dbPath: ':memory:',
    gatewayHost: '127.0.0.1',
    gatewayPort: 0,
    requestTimeoutMs: 5000,
    logLevel: 'silent',
  }),
}));

vi.mock('../../src/core/settings/settings-store.js', () => ({
  readSetting: (key: string) => settings.get(key) ?? null,
}));

vi.mock('../../src/usage/audit-recorder.js', () => ({
  beginRequestAudit: audit.begin,
  recordAuditEvent: audit.event,
  completeRequestAudit: audit.complete,
  auditRejectedRequest: audit.rejected,
}));

vi.mock('../../src/usage/usage-recorder.js', () => ({ recordCall: recorder.recordCall }));

vi.mock('../../src/core/providers/registry.js', () => ({
  getProviderRegistry: () => ({ getAll: () => [], get: () => undefined }),
}));

import { GatewayServer } from '../../src/main/gateway/server';
import type { GatewayRequest, ProviderId } from '../../src/shared/types/index';

/** Long enough for the OPENAI_KEY rule (`sk-` + 16 chars) and free of JSON escapes. */
const SECRET = 'sk-abcdefghijklmnopqrstuvwxyz01';
/** The per-request nonce is lowercase hex, so the class has to be case-insensitive. */
const PLACEHOLDER = /\{\{SECRET_[A-Z0-9_]+\}\}/i;

/** 4 identical lines: `dedupeRepeatedLines` collapses runs longer than 2. */
const noisyToolOutput = [
  'node_modules/.pnpm/left-pad-1.3.0/dist/index.js compiled from cache directory ok',
  'node_modules/.pnpm/left-pad-1.3.0/dist/index.js compiled from cache directory ok',
  'node_modules/.pnpm/left-pad-1.3.0/dist/index.js compiled from cache directory ok',
  'node_modules/.pnpm/left-pad-1.3.0/dist/index.js compiled from cache directory ok',
  'node_modules/.pnpm/right-pad-2.0.1/dist/index.js compiled from cache directory ok',
].join('\n');

function textOf(request: GatewayRequest, index: number): string {
  const content = request.messages[index].content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((part) => part.text ?? '').join('');
  return '';
}

function transformedEvents() {
  return audit.event.mock.calls
    .map((call) => call[0] as { event: string; detail?: Record<string, unknown> })
    .filter((event) => event.event === 'request.transformed');
}

/** Reassemble the streamed assistant text from a raw SSE body. */
function streamedText(body: string): string {
  let text = '';
  for (const line of body.split('\n')) {
    if (!line.startsWith('data: ') || line === 'data: [DONE]') continue;
    const payload = JSON.parse(line.slice(6)) as {
      choices?: { delta?: { content?: string } }[];
    };
    text += payload.choices?.[0]?.delta?.content ?? '';
  }
  return text;
}

describe('gateway request transforms', () => {
  let server: GatewayServer;
  let app: FastifyInstance;

  async function start(scheduler: never) {
    server = new GatewayServer({ host: '127.0.0.1', port: 0, scheduler });
    await server.start();
    app = (server as unknown as { app: FastifyInstance }).app;
  }

  beforeEach(() => {
    settings.clear();
  });

  afterEach(async () => {
    await server?.stop();
    vi.clearAllMocks();
  });

  it('masks the outbound prompt and restores the reply for a non-stream request', async () => {
    settings.set('privacy_masking_enabled', 'true');
    const execute = vi.fn(async (request: GatewayRequest) => {
      const placeholder = textOf(request, 0).match(PLACEHOLDER)?.[0] ?? '';
      return {
        content: `your key is ${placeholder}`,
        model: 'llama',
        providerId: 'groq' as ProviderId,
        usage: { promptTokens: 4, completionTokens: 6, totalTokens: 10 },
        finishReason: 'stop',
        durationMs: 2,
      };
    });

    await start({ execute, executeStream: vi.fn() } as never);

    const response = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: {
        model: 'llama',
        messages: [{ role: 'user', content: `my api key is ${SECRET}, what can I do with it?` }],
      },
    });

    expect(response.statusCode).toBe(200);

    // The provider only ever sees a placeholder.
    const outbound = textOf(execute.mock.calls[0][0] as GatewayRequest, 0);
    expect(outbound).toMatch(PLACEHOLDER);
    expect(outbound).not.toContain(SECRET);

    // The client gets the real value back.
    expect(response.json().choices[0].message.content).toBe(`your key is ${SECRET}`);

    expect(transformedEvents()[0]?.detail).toMatchObject({ maskedCount: 1, savedBytes: 0 });
  });

  it('leaves the prompt untouched while masking is off', async () => {
    const execute = vi.fn(async () => ({
      content: 'ok',
      model: 'llama',
      providerId: 'groq' as ProviderId,
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      finishReason: 'stop',
      durationMs: 1,
    }));

    await start({ execute, executeStream: vi.fn() } as never);

    await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: { model: 'llama', messages: [{ role: 'user', content: `key ${SECRET}` }] },
    });

    expect(textOf(execute.mock.calls[0][0] as GatewayRequest, 0)).toBe(`key ${SECRET}`);
    expect(transformedEvents()).toHaveLength(0);
  });

  it('restores a placeholder that straddles two SSE frames', async () => {
    settings.set('privacy_masking_enabled', 'true');

    const executeStream = vi.fn((request: GatewayRequest) => {
      const placeholder = textOf(request, 0).match(PLACEHOLDER)![0];
      const cut = Math.floor(placeholder.length / 2);
      return (async function* () {
        yield { content: `start ${placeholder.slice(0, cut)}`, model: 'llama', providerId: 'groq' };
        yield { content: `${placeholder.slice(cut)} end`, model: 'llama', providerId: 'groq' };
        yield {
          finishReason: 'stop',
          model: 'llama',
          providerId: 'groq',
          usage: { promptTokens: 3, completionTokens: 5, totalTokens: 8 },
        };
      })();
    });

    await start({ execute: vi.fn(), executeStream } as never);

    const response = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: {
        model: 'llama',
        stream: true,
        messages: [{ role: 'user', content: `token ${SECRET}` }],
      },
    });

    expect(response.statusCode).toBe(200);
    // The secret is split across two frames, so it only exists once reassembled.
    expect(streamedText(response.body)).toBe(`start ${SECRET} end`);
    // The half-placeholder must be held back, never written to the socket.
    expect(response.body).not.toContain('SECRET_');
    expect(response.body).not.toContain('{{');
    expect(response.body).toContain('"content":"start "');
    expect(response.body.trimEnd().endsWith('data: [DONE]')).toBe(true);
  });

  it('compacts repeated tool output before the prompt leaves the gateway', async () => {
    const execute = vi.fn(async () => ({
      content: 'ok',
      model: 'llama',
      providerId: 'groq' as ProviderId,
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      finishReason: 'stop',
      durationMs: 1,
    }));

    await start({ execute, executeStream: vi.fn() } as never);

    await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: {
        model: 'llama',
        messages: [
          { role: 'user', content: 'build it' },
          { role: 'tool', content: noisyToolOutput, tool_call_id: 'call_1' },
        ],
      },
    });

    const sent = textOf(execute.mock.calls[0][0] as GatewayRequest, 1);
    expect(sent).toContain('[repeated 4x]');
    expect(sent.length).toBeLessThan(noisyToolOutput.length);
    expect(transformedEvents()[0]?.detail).toMatchObject({ maskedCount: 0 });
    expect((transformedEvents()[0]?.detail?.savedBytes as number) ?? 0).toBeGreaterThan(0);
  });

  it('forwards tool output verbatim when compression is switched off', async () => {
    settings.set('tool_compression_enabled', 'false');
    const execute = vi.fn(async () => ({
      content: 'ok',
      model: 'llama',
      providerId: 'groq' as ProviderId,
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      finishReason: 'stop',
      durationMs: 1,
    }));

    await start({ execute, executeStream: vi.fn() } as never);

    await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: {
        model: 'llama',
        messages: [
          { role: 'user', content: 'build it' },
          { role: 'tool', content: noisyToolOutput, tool_call_id: 'call_1' },
        ],
      },
    });

    expect(textOf(execute.mock.calls[0][0] as GatewayRequest, 1)).toBe(noisyToolOutput);
    expect(transformedEvents()).toHaveLength(0);
  });
});
