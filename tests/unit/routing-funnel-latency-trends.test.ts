import { describe, it, expect, beforeEach, vi } from 'vitest';
import { openTestDatabase, type TestDatabase } from '../helpers/sqlite';
import { runMigrations } from '../../src/core/database/migrations';

const holder = vi.hoisted(() => ({ db: null as unknown as TestDatabase }));

vi.mock('../../src/core/database/database', () => ({
  getDatabase: () => holder.db,
}));

import {
  beginRequestAudit,
  completeRequestAudit,
  getLatencyTrends,
  getRoutingFunnel,
  recordAuditEvent,
} from '../../src/usage/audit-recorder';
import { clearQueuedWrites, flushQueuedWrites } from '../../src/usage/write-buffer';
import { invalidateActiveProfileCache } from '../../src/core/settings/profile-store';

function seedModels() {
  holder.db.prepare('INSERT INTO providers (id, display_name, auth_type, base_url) VALUES (?,?,?,?)').run(
    'groq',
    'Groq',
    'api-key',
    'https://api.groq.com/openai/v1'
  );
  holder.db
    .prepare(
      `INSERT INTO models (id, provider_id, display_name, capabilities, pricing, status)
       VALUES (?,?,?,?,?, 'available')`
    )
    .run(
      'llama-3.3-70b',
      'groq',
      'Llama 3.3',
      JSON.stringify({ supported: ['chat'], contextWindow: 8192 }),
      JSON.stringify({ type: 'free', currency: 'USD' })
    );
}

beforeEach(async () => {
  clearQueuedWrites();
  holder.db = (await openTestDatabase()).db;
  holder.db.pragma('foreign_keys = ON');
  runMigrations(holder.db as never);
  seedModels();
  invalidateActiveProfileCache();
  flushQueuedWrites();
});

describe('routing funnel', () => {
  it('aggregates skips by reason and counts completions and failures', () => {
    beginRequestAudit({ requestId: 'r1', route: '/v1/chat/completions', profileId: 'default' });
    recordAuditEvent({ requestId: 'r1', event: 'candidate.skipped', providerId: 'cerebras', modelId: 'q', reason: 'circuit_open' });
    recordAuditEvent({ requestId: 'r1', event: 'candidate.skipped', providerId: 'groq', modelId: 'llama', reason: 'rate_limited' });
    completeRequestAudit({ requestId: 'r1', status: 'success', providerId: 'groq', durationMs: 800 });

    beginRequestAudit({ requestId: 'r2', route: '/v1/chat/completions', profileId: 'default' });
    recordAuditEvent({ requestId: 'r2', event: 'candidate.skipped', providerId: 'cerebras', modelId: 'q', reason: 'circuit_open' });
    completeRequestAudit({ requestId: 'r2', status: 'error', providerId: 'cerebras', durationMs: 1200 });

    flushQueuedWrites();
    const funnel = getRoutingFunnel({ days: 7, profileId: 'default' });

    expect(funnel.windowDays).toBe(7);
    expect(funnel.profileId).toBe('default');
    expect(funnel.requests).toBe(2);
    expect(funnel.completed).toBe(1);
    expect(funnel.failed).toBe(1);
    expect(funnel.skippedByReason).toEqual([
      { reason: 'circuit_open', count: 2 },
      { reason: 'rate_limited', count: 1 },
    ]);
    expect(funnel.funnel).toEqual([
      { stage: 'requests', count: 2 },
      { stage: 'skipped', count: 3 },
      { stage: 'completed', count: 1 },
      { stage: 'failed', count: 1 },
    ]);
  });

  it('excludes requests outside the profile and window', () => {
    beginRequestAudit({ requestId: 'work', route: '/v1/chat/completions', profileId: 'work' });
    recordAuditEvent({ requestId: 'work', event: 'candidate.skipped', providerId: 'groq', modelId: 'l', reason: 'rate_limited' });
    completeRequestAudit({ requestId: 'work', status: 'success', providerId: 'groq' });

    flushQueuedWrites();
    const funnel = getRoutingFunnel({ days: 7, profileId: 'default' });
    expect(funnel.requests).toBe(0);
    expect(funnel.skippedByReason).toEqual([]);
  });

  it('returns an empty funnel when there is no traffic', () => {
    flushQueuedWrites();
    const funnel = getRoutingFunnel({ days: 1, profileId: 'default' });
    expect(funnel.requests).toBe(0);
    expect(funnel.funnel).toEqual([]);
  });
});

describe('latency trends', () => {
  it('buckets duration, success rate and ttft by day', () => {
    beginRequestAudit({ requestId: 't1', route: '/v1/chat/completions', profileId: 'default' });
    completeRequestAudit({ requestId: 't1', status: 'success', providerId: 'groq', durationMs: 100, timeToFirstTokenMs: 30 });

    beginRequestAudit({ requestId: 't2', route: '/v1/chat/completions', profileId: 'default' });
    completeRequestAudit({ requestId: 't2', status: 'success', providerId: 'groq', durationMs: 300, timeToFirstTokenMs: 60 });

    beginRequestAudit({ requestId: 't3', route: '/v1/chat/completions', profileId: 'default' });
    completeRequestAudit({ requestId: 't3', status: 'error', providerId: 'groq', durationMs: 900, timeToFirstTokenMs: 120 });

    flushQueuedWrites();
    const trends = getLatencyTrends({ days: 7, granularity: 'day' });

    expect(trends.windowDays).toBe(7);
    expect(trends.granularity).toBe('day');
    expect(trends.points).toHaveLength(1);
    const point = trends.points[0];
    expect(point.requests).toBe(3);
    expect(point.successRate).toBeCloseTo(2 / 3, 2);
    expect(point.p50Ms).toBe(300);
    expect(point.p95Ms).toBe(900);
    expect(point.avgTTFTMs).toBe(70);
  });

  it('skips in-flight requests so they do not skew the bucket', () => {
    beginRequestAudit({ requestId: 'live', route: '/v1/chat/completions', profileId: 'default' });
    flushQueuedWrites();
    const trends = getLatencyTrends({ days: 7, profileId: 'default' });
    // A still-running request is never counted as settled.
    expect(trends.points).toHaveLength(0);
  });

  it('reports no ttft when no request recorded one', () => {
    beginRequestAudit({ requestId: 'nof', route: '/v1/chat/completions', profileId: 'default' });
    completeRequestAudit({ requestId: 'nof', status: 'success', providerId: 'groq', durationMs: 200 });
    flushQueuedWrites();
    const trends = getLatencyTrends({ days: 7, profileId: 'default' });
    expect(trends.points[0].avgTTFTMs).toBeNull();
  });
});
