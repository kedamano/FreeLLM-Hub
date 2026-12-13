import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';

const recorder = vi.hoisted(() => ({ recordCall: vi.fn() }));

/** Settings the gateway reads; unset keys fall back to the feature defaults. */
const settings = vi.hoisted(() => new Map<string, string>());

vi.mock('electron', () => ({
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (s: string) => Buffer.from(s),
    decryptString: (b: Buffer) => b.toString(),
  },
  app: { getPath: () => '/tmp/fh-local-response-test', isPackaged: false },
}));

vi.mock('../../src/core/config/app-config.js', () => ({
  isElectronRuntime: () => false,
  resetAppConfigCache: () => undefined,
  getAppConfig: () => ({
    isDev: true,
    userDataPath: '/tmp/fh-local-response-test',
    dataDir: '/tmp/fh-local-response-test/data',
    logDir: '/tmp/fh-local-response-test/logs',
    configFilePath: '/tmp/fh-local-response-test/settings.json',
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
  beginRequestAudit: vi.fn(() => true),
  recordAuditEvent: vi.fn(() => true),
  completeRequestAudit: vi.fn(() => true),
  auditRejectedRequest: vi.fn(() => true),
}));

vi.mock('../../src/usage/usage-recorder.js', () => ({
  recordCall: recorder.recordCall,
}));

vi.mock('../../src/core/providers/registry.js', () => ({
  getProviderRegistry: () => ({ getAll: () => [], get: () => undefined }),
}));

import { GatewayServer } from '../../src/main/gateway/server';
import type { GatewayRequest } from '../../src/shared/types/index';

describe('gateway local responses', () => {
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

  it('answers a quota probe locally in the OpenAI dialect', async () => {
    const execute = vi.fn(async () => {
      throw new Error('quota probes must not consume upstream quota');
    });
    await start({ execute, executeStream: vi.fn() } as never);

    const response = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: {
        model: 'llama',
        max_tokens: 1,
        messages: [{ role: 'user', content: 'Check quota' }],
      },
    });

    expect(response.statusCode).toBe(200);
    expect(execute).not.toHaveBeenCalled();
    const body = response.json();
    expect(body).toMatchObject({
      provider: 'local',
      choices: [
        {
          message: { role: 'assistant', content: 'Quota check passed.' },
          finish_reason: 'stop',
        },
      ],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    });
    expect(recorder.recordCall.mock.calls[0][0]).toMatchObject({
      providerId: 'local',
      statusCode: 200,
      totalTokens: 15,
    });
  });

  it('answers locally in the Anthropic dialect and emits only its terminal SSE events', async () => {
    const execute = vi.fn();
    const executeStream = vi.fn();
    await start({ execute, executeStream } as never);

    const response = await app.inject({
      method: 'POST',
      url: '/v1/messages',
      payload: {
        model: 'claude',
        max_tokens: 1,
        messages: [{ role: 'user', content: 'check quota' }],
      },
    });

    expect(response.statusCode).toBe(200);
    expect(execute).not.toHaveBeenCalled();
    expect(executeStream).not.toHaveBeenCalled();
    expect(response.json()).toEqual({
      id: expect.stringMatching(/^msg_/),
      type: 'message',
      role: 'assistant',
      model: 'claude',
      content: [{ type: 'text', text: 'Quota check passed.' }],
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage: { input_tokens: 10, output_tokens: 5 },
    });
  });

  it('streams a local response as OpenAI SSE', async () => {
    const executeStream = vi.fn();
    await start({ execute: vi.fn(), executeStream } as never);

    const response = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: {
        model: 'llama',
        stream: true,
        max_tokens: 1,
        messages: [{ role: 'user', content: 'check quota' }],
      },
    });

    expect(response.statusCode).toBe(200);
    expect(executeStream).not.toHaveBeenCalled();
    expect(response.body).toContain('"provider":"local"');
    expect(response.body).toContain('"content":"Quota check passed."');
    expect(response.body).toContain('"finish_reason":"stop"');
    expect(response.body.trimEnd().endsWith('data: [DONE]')).toBe(true);
  });

  it('still forwards requests when local responses are disabled', async () => {
    settings.set('local_responses_enabled', 'false');
    const execute = vi.fn(async (request: GatewayRequest) => ({
      requestId: request.requestId,
      content: 'upstream',
      model: 'llama',
      providerId: 'groq',
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      finishReason: 'stop',
      durationMs: 1,
      createdAt: new Date().toISOString(),
    }));
    await start({ execute, executeStream: vi.fn() } as never);

    const response = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: {
        model: 'llama',
        max_tokens: 1,
        messages: [{ role: 'user', content: 'check quota' }],
      },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().choices[0].message.content).toBe('upstream');
    expect(execute).toHaveBeenCalledTimes(1);
  });
});
