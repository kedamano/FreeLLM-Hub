import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';

const audit = vi.hoisted(() => ({
  begin: vi.fn(() => true),
  event: vi.fn(() => true),
  complete: vi.fn(() => true),
  rejected: vi.fn(() => true),
}));
const recorder = vi.hoisted(() => ({ recordCall: vi.fn() }));

vi.mock('electron', () => ({
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (s: string) => Buffer.from(s),
    decryptString: (b: Buffer) => b.toString(),
  },
  app: { getPath: () => '/tmp/fh-responses-test', isPackaged: false },
}));

vi.mock('../../src/core/config/app-config.js', () => ({
  isElectronRuntime: () => false,
  resetAppConfigCache: () => undefined,
  getAppConfig: () => ({
    isDev: true,
    userDataPath: '/tmp/fh-responses-test',
    dataDir: '/tmp/fh-responses-test/data',
    logDir: '/tmp/fh-responses-test/logs',
    configFilePath: '/tmp/fh-responses-test/settings.json',
    dbPath: ':memory:',
    gatewayHost: '127.0.0.1',
    gatewayPort: 0,
    logLevel: 'silent',
  }),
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
import type { SchedulerTrace } from '../../src/scheduler/trace';

const fakeScheduler = {
  async execute(request: GatewayRequest, _options?: { trace?: SchedulerTrace }) {
    return {
      content: '晴天',
      model: request.model ?? 'auto',
      providerId: 'groq' as ProviderId,
      usage: { promptTokens: 9, completionTokens: 3, totalTokens: 12 },
      finishReason: 'stop',
      durationMs: 15,
    };
  },
  async *executeStream(request: GatewayRequest, _options?: { trace?: SchedulerTrace }) {
    yield { content: '多云', model: request.model ?? 'auto', providerId: 'groq' as ProviderId };
    yield {
      usage: { promptTokens: 9, completionTokens: 2, totalTokens: 11 },
      model: request.model ?? 'auto',
      providerId: 'groq' as ProviderId,
      finishReason: 'stop',
    };
  },
};

const RESPONSE_BODY = {
  model: 'llama-3.3-70b',
  instructions: '你是天气预报员',
  input: '明天天气',
  max_output_tokens: 256,
};

describe('OpenAI Responses API compatibility route', () => {
  let server: GatewayServer;
  let app: FastifyInstance;

  beforeEach(async () => {
    server = new GatewayServer({ host: '127.0.0.1', port: 0, scheduler: fakeScheduler as never });
    await server.start();
    app = (server as unknown as { app: FastifyInstance }).app;
  });

  afterEach(async () => {
    await server.stop();
    vi.clearAllMocks();
  });

  it('answers /v1/responses with the Responses envelope and audits the call', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/v1/responses',
      payload: RESPONSE_BODY,
    });
    expect(response.statusCode).toBe(200);

    const body = response.json();
    expect(body.id).toMatch(/^resp_/);
    expect(body.object).toBe('response');
    expect(body.status).toBe('completed');
    expect(body.output_text).toBe('晴天');
    expect(body.usage.input_tokens).toBe(9);
    expect(body.usage.output_tokens).toBe(3);

    expect(audit.begin).toHaveBeenCalledWith(
      expect.objectContaining({ route: '/v1/responses', params: expect.objectContaining({ dialect: 'responses' }) })
    );
    expect(recorder.recordCall).toHaveBeenCalledWith(
      expect.objectContaining({ statusCode: 200, stream: false })
    );
  });

  it('streams Responses SSE events ending with response.completed', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/v1/responses',
      payload: { ...RESPONSE_BODY, stream: true },
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('text/event-stream');

    const events = response.body
      .split('\n\n')
      .filter(Boolean)
      .map((block) => JSON.parse(block.split('\n').find((l) => l.startsWith('data: '))!.slice(6)).type);
    expect(events[0]).toBe('response.created');
    expect(events).toContain('response.output_text.delta');
    expect(events.at(-1)).toBe('response.completed');
    expect(response.body).not.toContain('[DONE]');
  });

  it('rejects an empty input with a Responses error envelope', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/v1/responses',
      payload: { model: 'llama', input: [] },
    });
    expect(response.statusCode).toBe(400);
    const body = response.json();
    expect(body.error.type).toBe('invalid_request_error');
    expect(body.error.code).toBe('BAD_REQUEST');
    expect(audit.rejected).toHaveBeenCalledWith(
      expect.objectContaining({ statusCode: 400, route: '/v1/responses' })
    );
  });
});
