import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { openTestDatabase, type TestDatabase } from '../helpers/sqlite';
import { runMigrations } from '../../src/core/database/migrations';

const {
  mockChatA,
  mockChatB,
  mockChatStreamA,
  mockChatStreamB,
  mockListModelsA,
  mockListModelsB,
  mockGetProviderConfigA,
  mockGetProviderConfigB,
  mockRecordCall,
} =
  vi.hoisted(() => ({
    mockChatA: vi.fn(),
    mockChatB: vi.fn(),
    mockChatStreamA: vi.fn(),
    mockChatStreamB: vi.fn(),
    mockListModelsA: vi.fn(),
    mockListModelsB: vi.fn(),
    mockGetProviderConfigA: vi.fn(),
    mockGetProviderConfigB: vi.fn(),
    mockRecordCall: vi.fn(),
  }));

const holder = vi.hoisted(() => ({ db: null as unknown as TestDatabase }));

vi.mock('electron', () => ({
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (s: string) => Buffer.from(s),
    decryptString: (b: Buffer) => b.toString(),
  },
  app: { getPath: () => '/tmp/fh-routing-test', isPackaged: false },
}));

// Routing groups are persisted through the settings store, so the gateway spec needs a
// real (in-memory) database — unlike the audit specs, which never touch the settings row.
vi.mock('../../src/core/database/database.js', () => ({
  getDatabase: () => holder.db,
}));

vi.mock('../../src/core/providers/registry.js', () => ({
  getProviderRegistry: () => ({
    getAll: () => [
      {
        providerId: 'mock-a',
        providerName: 'Mock A',
        getProviderConfig: mockGetProviderConfigA,
        listModels: mockListModelsA,
        chat: mockChatA,
      chatStream: mockChatStreamA,
        isAvailable: vi.fn().mockResolvedValue(true),
        validateCredential: vi.fn().mockResolvedValue({ valid: true }),
        getModel: vi.fn().mockResolvedValue(null),
      },
      {
        providerId: 'mock-b',
        providerName: 'Mock B',
        getProviderConfig: mockGetProviderConfigB,
        listModels: mockListModelsB,
        chat: mockChatB,
      chatStream: mockChatStreamB,
        isAvailable: vi.fn().mockResolvedValue(true),
        validateCredential: vi.fn().mockResolvedValue({ valid: true }),
        getModel: vi.fn().mockResolvedValue(null),
      },
    ],
    get: (id: string) =>
      id === 'mock-a'
        ? { providerId: 'mock-a', getProviderConfig: mockGetProviderConfigA, chat: mockChatA, chatStream: mockChatStreamA }
        : id === 'mock-b'
          ? { providerId: 'mock-b', getProviderConfig: mockGetProviderConfigB, chat: mockChatB, chatStream: mockChatStreamB }
          : undefined,
    register: vi.fn(),
    unregister: vi.fn(),
  }),
}));

vi.mock('../../src/usage/usage-recorder.js', () => ({
  recordCall: mockRecordCall,
}));

vi.mock('../../src/usage/audit-recorder.js', () => ({
  beginRequestAudit: vi.fn(() => true),
  completeRequestAudit: vi.fn(() => true),
  recordAuditEvent: vi.fn(() => true),
  auditRejectedRequest: vi.fn(() => true),
}));

import { GatewayServer } from '../../src/main/gateway/server';
import { Scheduler } from '../../src/scheduler/scheduler';
import { RoutingResolver, ROUTING_GROUP_MODES } from '../../src/scheduler/routing-group';

function providerConfig(providerId: string) {
  return {
    id: providerId,
    displayName: providerId,
    authType: 'api-key' as const,
    baseUrl: `https://api.mock-${providerId}.com/v1`,
    isEnabled: true,
    isBuiltIn: true,
    credentialStatus: 'configured' as const,
  };
}

function modelEntry(providerId: string, id: string) {
  return {
    id,
    providerId,
    displayName: id,
    capabilities: {
      supported: ['chat'],
      contextWindow: 8192,
      supportsStreaming: true,
      supportsVision: false,
      supportsFunctionCalling: false,
      supportsJsonMode: false,
    },
    pricing: { type: 'free', currency: 'USD' },
    status: 'available',
    discoveredAt: new Date().toISOString(),
  } as never;
}

function chatResult(providerId: string, id: string) {
  return {
    content: `${providerId} reply`,
    model: id,
    providerId,
    usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 },
    finishReason: 'stop',
    durationMs: 3,
  };
}

describe('Gateway routing-group integration', () => {
  let server: GatewayServer;
  let app: FastifyInstance;
  let scheduler: Scheduler;

  beforeEach(async () => {
    mockGetProviderConfigA.mockReturnValue(providerConfig('mock-a'));
    mockGetProviderConfigB.mockReturnValue(providerConfig('mock-b'));
    mockListModelsA.mockResolvedValue([modelEntry('mock-a', 'a-1')]);
    mockListModelsB.mockResolvedValue([modelEntry('mock-b', 'b-1')]);
    mockChatA.mockResolvedValue(chatResult('mock-a', 'a-1'));
    mockChatB.mockResolvedValue(chatResult('mock-b', 'b-1'));
    mockChatStreamA.mockImplementation(async function* () {
      yield { content: 'mock-a stream', model: 'a-1', providerId: 'mock-a' };
      yield {
        finishReason: 'stop',
        usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 },
        model: 'a-1',
        providerId: 'mock-a',
      };
    });
    mockChatStreamB.mockImplementation(async function* () {
      yield { content: 'mock-b stream', model: 'b-1', providerId: 'mock-b' };
      yield {
        finishReason: 'stop',
        usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 },
        model: 'b-1',
        providerId: 'mock-b',
      };
    });

    holder.db = (await openTestDatabase()).db;
    holder.db.pragma('foreign_keys = ON');
    runMigrations(holder.db as never);

    scheduler = new Scheduler();
    server = new GatewayServer({
      host: '127.0.0.1',
      port: 0,
      version: '0.1.3-routing-test',
      scheduler,
    });

    await server.start();
    app = (server as unknown as { app: FastifyInstance }).app;
  });

  afterEach(async () => {
    await server.stop();
    vi.clearAllMocks();
  });

  function seedGroup(mode: (typeof ROUTING_GROUP_MODES)[number], members: string[]): void {
    const resolver: RoutingResolver = scheduler.getRoutingResolver();
    resolver.getStore().create('tier', mode, members);
  }

  function chatPayload(model: string, content: string) {
    return { model, messages: [{ role: 'user', content }] };
  }

  describe('GET /v1/models', () => {
    it('advertises the group alongside the provider models with mode and members', async () => {
      seedGroup('order', ['mock-a/a-1', 'mock-b/b-1']);

      const response = await app.inject({ method: 'GET', url: '/v1/models' });

      expect(response.statusCode).toBe(200);
      const group = response.json().data.find((entry: { id: string }) => entry.id === 'group/tier');
      expect(group).toBeDefined();
      expect(group.owned_by).toBe('routing');
      expect(group.routing_mode).toBe('order');
      expect(group.members).toEqual(['mock-a/a-1', 'mock-b/b-1']);
    });

    it('omits groups when none have been defined', async () => {
      const response = await app.inject({ method: 'GET', url: '/v1/models' });

      expect(response.json().data.every((entry: { id: string }) => entry.id !== 'group/tier')).toBe(true);
    });
  });

  describe('POST /v1/chat/completions', () => {
    it('order mode pins the first member and reports the concrete member in the response', async () => {
      seedGroup('order', ['mock-a/a-1', 'mock-b/b-1']);

      const response = await app.inject({
        method: 'POST',
        url: '/v1/chat/completions',
        payload: chatPayload('group/tier', 'hello'),
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body.model).toBe('a-1');
      expect(body.provider).toBe('mock-a');
      expect(body.choices[0].message.content).toBe('mock-a reply');
      expect(mockChatA).toHaveBeenCalledTimes(1);
      expect(mockChatB).not.toHaveBeenCalled();
    });

    it('slides to the next member when the higher-priority one has no quota left', async () => {
      seedGroup('order', ['mock-a/a-1', 'mock-b/b-1']);
      // maxRequestsPerDay 1 + one recorded call means member A is at its limit.
      scheduler.setQuotaConfig({ providerId: 'mock-a', modelId: 'a-1', maxRequestsPerDay: 1 });
      scheduler.getQuotaManager().record('mock-a', 1, 10, 'a-1');

      const response = await app.inject({
        method: 'POST',
        url: '/v1/chat/completions',
        payload: chatPayload('group/tier', 'hello'),
      });

      expect(response.statusCode).toBe(200);
      expect(response.json().model).toBe('b-1');
      expect(mockChatB).toHaveBeenCalledTimes(1);
      expect(mockChatA).not.toHaveBeenCalled();
    });

    it('usage mode balances load across the members', async () => {
      seedGroup('usage', ['mock-a/a-1', 'mock-b/b-1']);
      scheduler.getQuotaManager().record('mock-a', 4, 40, 'a-1');

      const response = await app.inject({
        method: 'POST',
        url: '/v1/chat/completions',
        payload: chatPayload('group/tier', 'hello'),
      });

      expect(response.statusCode).toBe(200);
      expect(response.json().model).toBe('b-1');
    });

    it('rotate mode keeps an identical conversation on the same member', async () => {
      seedGroup('rotate', ['mock-a/a-1', 'mock-b/b-1']);

      const first = await app.inject({
        method: 'POST',
        url: '/v1/chat/completions',
        payload: chatPayload('group/tier', 'tell me about routing'),
      });
      const second = await app.inject({
        method: 'POST',
        url: '/v1/chat/completions',
        payload: chatPayload('group/tier', 'tell me about routing'),
      });

      expect([first.statusCode, second.statusCode]).toEqual([200, 200]);
      expect(first.json().model).toBe(second.json().model);
      const chosenProvider = first.json().provider;
      expect(second.json().provider).toBe(chosenProvider);
    });

    it('a different conversation advances the round-robin cursor', async () => {
      seedGroup('rotate', ['mock-a/a-1', 'mock-b/b-1']);

      const first = await app.inject({
        method: 'POST',
        url: '/v1/chat/completions',
        payload: chatPayload('group/tier', 'first topic'),
      });
      const second = await app.inject({
        method: 'POST',
        url: '/v1/chat/completions',
        payload: chatPayload('group/tier', 'second topic'),
      });

      expect([first.statusCode, second.statusCode]).toEqual([200, 200]);
      expect(first.json().provider).not.toBe(second.json().provider);
    });

    it('falls back to the whole pool instead of 404 for an unknown group', async () => {
      const response = await app.inject({
        method: 'POST',
        url: '/v1/chat/completions',
        payload: chatPayload('group/nope', 'hello'),
      });

      expect(response.statusCode).toBe(200);
      expect(response.json().choices[0].message.content).toMatch(/mock-[ab] reply/);
    });

    it('reports a quota failure when every member of the group is exhausted', async () => {
      seedGroup('order', ['mock-a/a-1', 'mock-b/b-1']);
      scheduler.setQuotaConfig({ providerId: 'mock-a', modelId: 'a-1', maxRequestsPerDay: 1 });
      scheduler.setQuotaConfig({ providerId: 'mock-b', modelId: 'b-1', maxRequestsPerDay: 1 });
      scheduler.getQuotaManager().record('mock-a', 1, 10, 'a-1');
      scheduler.getQuotaManager().record('mock-b', 1, 10, 'b-1');

      const response = await app.inject({
        method: 'POST',
        url: '/v1/chat/completions',
        payload: chatPayload('group/tier', 'hello'),
      });

      // Every member is at its daily limit and the fallback pool is the same two models,
      // so the request surfaces the quota failure rather than silently picking someone.
      expect(mockChatA).not.toHaveBeenCalled();
      expect(mockChatB).not.toHaveBeenCalled();
      const body = response.json();
      expect(response.statusCode).toBe(429);
      expect(body.error.code).toBe('QUOTA_EXCEEDED');
    });

    it('streams a group request through the concrete member', async () => {
      seedGroup('order', ['mock-a/a-1', 'mock-b/b-1']);

      const response = await app.inject({
        method: 'POST',
        url: '/v1/chat/completions',
        payload: { ...chatPayload('group/tier', 'hello'), stream: true },
      });

      expect(response.statusCode).toBe(200);
      expect(response.headers['content-type']).toContain('text/event-stream');
      expect(response.body).toContain('data:');
      expect(response.body).toContain('"model":"a-1"');
      expect(mockChatStreamA).toHaveBeenCalledTimes(1);
      expect(mockChatStreamB).not.toHaveBeenCalled();
      expect(mockChatA).not.toHaveBeenCalled();
    });
  });
});
