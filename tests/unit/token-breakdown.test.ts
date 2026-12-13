import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';

import { OpenAICompatibleAdapter } from '../../src/core/providers/openai-compatible/adapter';
import { recordCall, mapCallLogRow } from '../../src/usage/usage-recorder';
import { getCostSummary } from '../../src/usage/statistics';
import {
  clearQueuedWrites,
  droppedWriteCount,
  flushQueuedWrites,
  pendingWriteCount,
} from '../../src/usage/write-buffer';
import { invalidateActiveProfileCache } from '../../src/core/settings/profile-store';
import { clearPricingCache } from '../../src/usage/cost-model';
import { openTestDatabase, type TestDatabase } from '../helpers/sqlite';
import { runMigrations } from '../../src/core/database/migrations';

const holder = vi.hoisted(() => ({ db: null as unknown as TestDatabase }));
const logs = vi.hoisted(() => ({ warn: [] as unknown[] }));
const logger = vi.hoisted(() => ({
  warn: null as ((...args: unknown[]) => void) | null,
}));

vi.mock('../../src/core/log/logger', () => ({
  loggerFor: () => ({
    warn: (...args: unknown[]) => {
      logs.warn.push(args);
      logger.warn?.(...args);
    },
    info: () => undefined,
    error: () => undefined,
    debug: () => undefined,
  }),
}));

vi.mock('../../src/core/database/database', () => ({
  getDatabase: () => holder.db,
}));

function makeAdapter(): OpenAICompatibleAdapter {
  const adapter = new OpenAICompatibleAdapter({
    providerId: 'usage-test',
    providerName: 'usage-test',
    baseUrl: 'https://api.example.com/v1',
    authType: 'api-key',
  });
  adapter.setCredentials(['key-1']);
  return adapter;
}

beforeEach(async () => {
  clearQueuedWrites();
  holder.db = (await openTestDatabase()).db;
  holder.db.pragma('foreign_keys = ON');
  runMigrations(holder.db as never);
  holder.db
    .prepare('INSERT INTO providers (id, display_name, auth_type, base_url) VALUES (?,?,?,?)')
    .run('test-provider', 'Test Provider', 'api-key', 'https://api.example.com/v1');
  holder.db
    .prepare(
      `INSERT INTO models (id, provider_id, display_name, capabilities, pricing, status)
       VALUES (?,?,?,?,?, 'available')`
    )
    .run('test-model', 'test-provider', 'Test Model', '{}', '{"type":"free"}');
  invalidateActiveProfileCache();
  clearPricingCache();
});

it('propagates transaction errors through the test shim', () => {
  expect(() => {
    holder.db
      .transaction(() => {
        throw new Error('probe-error');
      })
      .immediate();
  }).toThrow('probe-error');
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('token breakdown', () => {
  it('parses cached and reasoning tokens from OpenAI-compatible replies', async () => {
    vi.stubGlobal('fetch', () =>
      Promise.resolve({
        ok: true,
        status: 200,
        headers: new Headers(),
        json: async () => ({
          choices: [{ message: { content: 'answer' }, finish_reason: 'stop' }],
          usage: {
            prompt_tokens: 120,
            completion_tokens: 30,
            total_tokens: 150,
            prompt_tokens_details: { cached_tokens: 80 },
            completion_tokens_details: { reasoning_tokens: 12 },
          },
        }),
      })
    );

    const result = await makeAdapter().chat([{ role: 'user', content: 'hi' }], 'test-model');

    expect(result.usage).toEqual({
      promptTokens: 120,
      completionTokens: 30,
      totalTokens: 150,
      cachedPromptTokens: 80,
      reasoningTokens: 12,
    });
  });

  it('persists and aggregates token breakdowns', () => {
    recordCall({
      requestId: 'request-1',
      providerId: 'test-provider',
      modelId: 'test-model',
      status: 'success',
      durationMs: 42,
      promptTokens: 100,
      completionTokens: 40,
      totalTokens: 140,
      cachedPromptTokens: 60,
      reasoningTokens: 20,
    });
    expect(pendingWriteCount()).toBe(1);
    // eslint-disable-next-line no-console
    flushQueuedWrites();
    expect(droppedWriteCount()).toBe(0);
    expect(logs.warn).toEqual([]);

    const rows = holder.db.prepare('SELECT cached_tokens, reasoning_tokens FROM call_logs').all() as Array<{
      cached_tokens: number;
      reasoning_tokens: number;
    }>;
    expect(rows).toEqual([{ cached_tokens: 60, reasoning_tokens: 20 }]);
    expect(mapCallLogRow(holder.db.prepare('SELECT * FROM call_logs LIMIT 1').get() as never)).toMatchObject({
      cachedPromptTokens: 60,
      reasoningTokens: 20,
    });

    const summary = getCostSummary({ days: 1, profileId: 'default' });
    expect(summary.cachedPromptTokens).toBe(60);
    expect(summary.reasoningTokens).toBe(20);
  });
});
logger.warn = console.warn;

