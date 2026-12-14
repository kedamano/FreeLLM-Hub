import { describe, it, expect, beforeEach, vi } from 'vitest';
import { openTestDatabase, type TestDatabase } from '../helpers/sqlite';
import { runMigrations } from '../../src/core/database/migrations';

const holder = vi.hoisted(() => ({ db: null as unknown as TestDatabase }));

vi.mock('../../src/core/database/database', () => ({
  getDatabase: () => holder.db,
}));

import {
  RoutingGroupStore,
  RoutingGroupValidationError,
  RoutingResolver,
  ROUTING_GROUP_MODES,
  isRoutingGroupModel,
  isRoutingGroupMode,
  parseRoutingMember,
  parseWeightedMember,
  stripWeightSuffix,
  routingGroupName,
  validateGroupName,
} from '../../src/scheduler/routing-group';
import type { ProviderModel } from '../../src/shared/types/index';

beforeEach(async () => {
  holder.db = (await openTestDatabase()).db;
  holder.db.pragma('foreign_keys = ON');
  runMigrations(holder.db as never);
});

function model(providerId: string, id: string): ProviderModel {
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
  } as unknown as ProviderModel;
}

/** hoursFromNow(n) as an ISO window end, so reset-order assertions are deterministic. */
function windowEnd(hours: number): string {
  return new Date(Date.now() + hours * 3_600_000).toISOString();
}

interface QuotaSeed {
  canProceed?: boolean;
  requestCount?: number;
  periodEnd?: string;
}

function fakeQuota(overrides: Record<string, QuotaSeed> = {}) {
  const seedFor = (providerId: string, modelId?: string): QuotaSeed =>
    overrides[`${providerId}/${modelId ?? ''}`] ??
    overrides[providerId] ?? { canProceed: true, requestCount: 0, periodEnd: windowEnd(12) };

  return {
    canProceed: (providerId: string, modelId?: string) => seedFor(providerId, modelId).canProceed !== false,
    getUsage: (providerId: string, modelId?: string) => {
      const seed = seedFor(providerId, modelId);
      return {
        providerId,
        modelId,
        requestCount: seed.requestCount ?? 0,
        tokenCount: 0,
        costUsd: 0,
        periodStart: windowEnd(-12),
        periodEnd: seed.periodEnd ?? windowEnd(12),
      };
    },
  };
}

describe('routing group helpers', () => {
  it('recognises only the group/ prefix', () => {
    expect(isRoutingGroupModel('group/fast')).toBe(true);
    expect(isRoutingGroupModel('group/')).toBe(true);
    expect(isRoutingGroupModel('groq/llama-3.3-70b')).toBe(false);
    expect(isRoutingGroupModel(undefined)).toBe(false);
    expect(routingGroupName('group/fast-tier')).toBe('fast-tier');
  });

  it('ships exactly the six documented modes', () => {
    expect(ROUTING_GROUP_MODES).toEqual(['smart', 'order', 'rotate', 'usage', 'pace', 'weighted']);
    expect(isRoutingGroupMode('smart')).toBe(true);
    expect(isRoutingGroupMode('SMART')).toBe(false);
    expect(isRoutingGroupMode('weighted')).toBe(true);
    expect(isRoutingGroupMode('random')).toBe(false);
  });

  it('parses provider/model members and rejects malformed ones', () => {
    expect(parseRoutingMember(' groq/llama-3.3-70b-versatile ')).toEqual({
      providerId: 'groq',
      modelId: 'llama-3.3-70b-versatile',
    });
    // A model id may contain a slash only when the provider part stays unambiguous.
    expect(parseRoutingMember('openrouter/meta-llama/llama-3')).toBeNull();
    expect(parseRoutingMember('groq/')).toBeNull();
    expect(parseRoutingMember('/llama')).toBeNull();
    expect(parseRoutingMember('no-slash')).toBeNull();
  });

  it('parses optional #weight suffixes and defaults bare members to 1', () => {
    expect(parseWeightedMember('groq/llama-3.3-70b')).toEqual({
      providerId: 'groq',
      modelId: 'llama-3.3-70b',
      weight: 1,
    });
    expect(parseWeightedMember('groq/llama#3')).toEqual({
      providerId: 'groq',
      modelId: 'llama',
      weight: 3,
    });
    expect(parseWeightedMember('groq/llama#0.5')).toEqual({
      providerId: 'groq',
      modelId: 'llama',
      weight: 0.5,
    });
    // The weight is a selection knob only — parseRoutingMember ignores it.
    expect(parseRoutingMember('groq/llama#7')).toEqual({ providerId: 'groq', modelId: 'llama' });
    // Invalid weights and malformed bases are rejected.
    expect(parseWeightedMember('groq/llama#0')).toBeNull();
    expect(parseWeightedMember('groq/llama#abc')).toBeNull();
    expect(parseWeightedMember('groq/llama#-1')).toBeNull();
    expect(parseWeightedMember('not-a-member#2')).toBeNull();
    expect(stripWeightSuffix('groq/llama#7')).toBe('groq/llama');
    expect(stripWeightSuffix('groq/llama')).toBe('groq/llama');
  });

  it('rejects names that cannot be a URL path segment', () => {
    expect(validateGroupName('fast-tier')).toBeNull();
    expect(validateGroupName('  work  ')).toBeNull();
    expect(validateGroupName('')).toMatch(/required/);
    expect(validateGroupName('two words')).toMatch(/spaces or slashes/);
    expect(validateGroupName('a/b')).toMatch(/spaces or slashes/);
    expect(validateGroupName('x'.repeat(65))).toMatch(/too long/);
  });
});

describe('RoutingGroupStore', () => {
  it('is empty when nothing was written and survives a junk row', () => {
    const store = new RoutingGroupStore();
    expect(store.list()).toEqual([]);
    expect(store.get('missing')).toBeNull();

    holder.db
      .prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('routing-groups', ?)")
      .run('{not json');
    expect(store.readAll()).toEqual({});

    holder.db
      .prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('routing-groups', ?)")
      .run(JSON.stringify({ ok: { mode: 'order', members: ['groq/a'] }, bad: { mode: 'nope', members: ['x'] } }));
    expect(store.list().map((g) => g.name)).toEqual(['ok']);
  });

  it('persists groups as one settings row and round-trips them', () => {
    const store = new RoutingGroupStore();
    store.create('fast', 'order', ['groq/llama-3.3-70b', 'cerebras/qwen3-32b']);
    store.create('cheap', 'usage', ['openrouter/free-model']);

    const row = holder.db
      .prepare("SELECT value FROM settings WHERE key = 'routing-groups'")
      .get() as { value: string };
    expect(Object.keys(JSON.parse(row.value)).sort()).toEqual(['cheap', 'fast']);

    // A second instance reads exactly what the first wrote — no in-memory cache.
    expect(new RoutingGroupStore().list()).toEqual([
      { name: 'cheap', mode: 'usage', members: ['openrouter/free-model'] },
      { name: 'fast', mode: 'order', members: ['groq/llama-3.3-70b', 'cerebras/qwen3-32b'] },
    ]);
  });

  it('normalises members by trimming and dropping duplicates while keeping order', () => {
    const store = new RoutingGroupStore();
    const group = store.create('dedup', 'order', [' groq/a ', 'groq/a', 'cerebras/b']);
    expect(group.members).toEqual(['groq/a', 'cerebras/b']);
  });

  it('preserves explicit weights and drops the suffix when it is the default 1', () => {
    const store = new RoutingGroupStore();
    const group = store.create('mixed', 'weighted', ['groq/a#4', 'cerebras/b', 'openrouter/c#2']);
    expect(group.members).toEqual(['groq/a#4', 'cerebras/b', 'openrouter/c#2']);

    // Bare weights default to 1 and canonicalise back to the bare form.
    const bare = store.create('bare', 'weighted', ['groq/a#1', 'cerebras/b']);
    expect(bare.members).toEqual(['groq/a', 'cerebras/b']);
  });

  it('refuses duplicates, empty member lists, bad members and bad names', () => {
    const store = new RoutingGroupStore();
    store.create('taken', 'order', ['groq/a']);

    expect(() => store.create('taken', 'order', ['groq/b'])).toThrow(RoutingGroupValidationError);
    expect(() => store.create('empty', 'order', [])).toThrow(/at least one member/);
    expect(() => store.create('bad', 'order', ['not-a-member'])).toThrow(/provider\/model/);
    expect(() => store.create('bad', 'order', [42 as unknown as string])).toThrow(/provider\/model/);
    expect(() => store.create('bad name', 'order', ['groq/a'])).toThrow(/spaces or slashes/);
    expect(() => store.update('ghost', { mode: 'pace' })).toThrow(/not found/);
    expect(() => store.update('taken', { mode: 'random' as never })).toThrow(/Unknown routing mode/);
    expect(() => store.update('taken', { members: [] })).toThrow(/at least one member/);
    expect(() => store.rename('taken', 'has space')).toThrow(/spaces or slashes/);
    expect(() => store.rename('ghost', 'newname')).toThrow(/not found/);
  });

  it('updates mode only, members only, and renames without losing the definition', () => {
    const store = new RoutingGroupStore();
    store.create('flow', 'order', ['groq/a']);

    expect(store.update('flow', { mode: 'rotate' }).members).toEqual(['groq/a']);
    expect(store.update('flow', { members: ['cerebras/b'] })).toEqual({
      name: 'flow',
      mode: 'rotate',
      members: ['cerebras/b'],
    });
    expect(store.rename('flow', 'renamed').name).toBe('renamed');
    expect(store.get('flow')).toBeNull();
    expect(store.get('renamed')?.mode).toBe('rotate');
    // Renaming onto itself is a no-op, not a collision.
    expect(store.rename('renamed', 'renamed').members).toEqual(['cerebras/b']);
  });

  it('deletes once and reports false afterwards', () => {
    const store = new RoutingGroupStore();
    store.create('gone', 'pace', ['groq/a']);
    expect(store.delete('gone')).toBe(true);
    expect(store.delete('gone')).toBe(false);
    expect(store.list()).toEqual([]);
  });

  it('stores and round-trips a per-group egress proxy (lane exit)', () => {
    const store = new RoutingGroupStore();

    store.create('exit', 'smart', ['groq/a'], 'http://127.0.0.1:7890');
    expect(store.get('exit')?.proxy).toBe('http://127.0.0.1:7890');
    // A fresh store still reads the persisted row, so the exit survives restarts.
    expect(new RoutingGroupStore().get('exit')?.proxy).toBe('http://127.0.0.1:7890');

    // Multiple exits are kept as one deduplicated list.
    store.update('exit', { proxy: 'http://127.0.0.1:7890, http://127.0.0.1:7891' });
    expect(store.get('exit')?.proxy).toBe('http://127.0.0.1:7890, http://127.0.0.1:7891');
  });

  it('leaves the exit untouched unless a patch sets it, and clears it with an empty string', () => {
    const store = new RoutingGroupStore();
    store.create('exit', 'smart', ['groq/a'], 'http://127.0.0.1:7890');

    expect(store.update('exit', { mode: 'rotate' }).proxy).toBe('http://127.0.0.1:7890');
    expect(store.update('exit', { members: ['cerebras/b'] }).proxy).toBe('http://127.0.0.1:7890');
    expect(store.update('exit', { proxy: '' }).proxy).toBeUndefined();
    expect(store.get('exit')?.proxy).toBeUndefined();
  });

  it('rejects a proxy that is not an http(s) list, including embedded credentials', () => {
    const store = new RoutingGroupStore();
    expect(() => store.create('bad', 'smart', ['groq/a'], 'socks5://127.0.0.1:1080')).toThrow(
      RoutingGroupValidationError
    );
    expect(() =>
      store.create('bad', 'smart', ['groq/a'], 'http://user:pass@127.0.0.1:7890')
    ).toThrow(RoutingGroupValidationError);
    expect(() => store.update('nope', { proxy: 'ftp://127.0.0.1:21' })).toThrow(/not found/);
    expect(store.get('bad')).toBeNull();
  });

  it('drops an unusable exit when re-reading persisted data instead of failing the read', () => {
    const store = new RoutingGroupStore();
    // writeAll persists verbatim, so this simulates a row whose exit has gone stale.
    store.writeAll({ leaked: { mode: 'order', members: ['groq/a'], proxy: 'socks5://127.0.0.1:1080' } });
    expect(store.get('leaked')).toEqual({ name: 'leaked', mode: 'order', members: ['groq/a'] });
  });
});

describe('RoutingResolver selection modes', () => {
  const pool = [model('groq', 'a'), model('cerebras', 'b'), model('openrouter', 'c')];
  const members = ['groq/a', 'cerebras/b', 'openrouter/c'];

  function resolverFor(quota: Record<string, QuotaSeed>, breaker?: (id: string) => boolean) {
    const store = new RoutingGroupStore();
    const resolver = new RoutingResolver({
      quotaManager: fakeQuota(quota) as never,
      circuitBreaker: breaker ? { canExecute: breaker } : undefined,
    }, store);
    return { store, resolver };
  }

  it('returns null for an unknown group or an empty member list', () => {
    const { store, resolver } = resolverFor({});
    expect(resolver.resolve('missing', pool)).toBeNull();

    store.writeAll({ weird: { mode: 'order', members: [] } });
    expect(resolver.resolve('weird', pool)).toBeNull();
  });

  it('order keeps the first servable member and slides when it drops', () => {
    const { store, resolver } = resolverFor({ 'groq/a': { canProceed: false } });
    store.create('prio', 'order', members);

    // groq is out of quota, so the priority chain slides to cerebras.
    const picked = resolver.resolve('prio', pool);
    expect(picked).toMatchObject({ providerId: 'cerebras', modelId: 'b', reason: 'priority_order' });

    const allDown = resolverFor({ groq: { canProceed: false }, cerebras: { canProceed: false }, openrouter: { canProceed: false } });
    allDown.store.create('prio-down', 'order', members);
    expect(allDown.resolver.resolve('prio-down', pool)).toBeNull();
  });

  it('rotate round-robins and then sticks to the member that answered a session', () => {
    const { store, resolver } = resolverFor({});
    store.create('rr', 'rotate', members);

    const first = resolver.resolve('rr', pool, { sessionId: 'conv-1' });
    expect(first?.member).toBe('groq/a');
    expect(first?.reason).toBe('round_robin');

    // Same conversation -> same member, even though the cursor moved on.
    const again = resolver.resolve('rr', pool, { sessionId: 'conv-1' });
    expect(again?.member).toBe('groq/a');
    expect(again?.pinned).toBe(true);
    expect(again?.reason).toBe('session_affinity');

    // A different conversation advances the cursor.
    expect(resolver.resolve('rr', pool, { sessionId: 'conv-2' })?.member).toBe('cerebras/b');
    expect(resolver.resolve('rr', pool, { sessionId: 'conv-3' })?.member).toBe('openrouter/c');
    expect(resolver.resolve('rr', pool, { sessionId: 'conv-4' })?.member).toBe('groq/a');
  });

  it('rotate releases a session whose member went unservable', () => {
    const quota = { 'cerebras/b': { canProceed: true } };
    const { store, resolver } = resolverFor(quota);
    store.create('rr', 'rotate', ['cerebras/b', 'groq/a']);

    expect(resolver.resolve('rr', pool, { sessionId: 's' })?.member).toBe('cerebras/b');

    const blocked = resolverFor({ 'cerebras/b': { canProceed: false } });
    blocked.store.create('rr-blocked', 'rotate', ['cerebras/b', 'groq/a']);
    // Affinity must not resurrect a member that can no longer serve.
    expect(blocked.resolver.resolve('rr-blocked', pool, { sessionId: 's' })?.member).toBe('groq/a');

    resolver.releaseSession('s');
    resolver.releaseSession(undefined);
  });

  it('rotate still returns a member when nothing can serve, so the pool reports capacity', () => {
    const { store, resolver } = resolverFor({ groq: { canProceed: false }, cerebras: { canProceed: false } });
    store.create('rr', 'rotate', ['groq/a', 'cerebras/b']);

    // Round-robin is a load distribution, not a gate: with no quota anywhere it still
    // hands back a member and lets the scheduler produce its normal 429.
    expect(resolver.resolve('rr', pool)?.member).toBe('groq/a');
  });

  it('usage picks the least-consumed member', () => {
    const { store, resolver } = resolverFor({
      'groq/a': { requestCount: 40 },
      'cerebras/b': { requestCount: 7 },
      'openrouter/c': { requestCount: 20 },
    });
    store.create('bal', 'usage', members);

    expect(resolver.resolve('bal', pool)).toMatchObject({ member: 'cerebras/b', reason: 'least_used' });
  });

  it('smart takes the soonest reset and pace the furthest one', () => {
    const seeds = {
      'groq/a': { periodEnd: windowEnd(2) },
      'cerebras/b': { periodEnd: windowEnd(9) },
      'openrouter/c': { periodEnd: windowEnd(5) },
    };
    const { store, resolver } = resolverFor(seeds);
    store.create('s', 'smart', members);
    store.create('p', 'pace', members);

    // smart: spend the capacity that is about to refresh first.
    expect(resolver.resolve('s', pool)).toMatchObject({ member: 'groq/a', reason: 'soonest_reset' });
    // pace: save the soon-resetting tier for later, burn the one with the longest runway.
    expect(resolver.resolve('p', pool)).toMatchObject({ member: 'cerebras/b', reason: 'longest_remaining_window' });
  });

  it('treats an unparseable window end as no remaining time', () => {
    const { store, resolver } = resolverFor({
      'groq/a': { periodEnd: 'not-a-date' },
      'cerebras/b': { periodEnd: windowEnd(1) },
    });
    store.create('s', 'smart', ['groq/a', 'cerebras/b']);

    expect(resolver.resolve('s', pool)?.member).toBe('groq/a');
  });

  it('weighted picks members proportionally to their weights', () => {
    // Fixed draws that fall cleanly inside the cumulative bands (3:1 -> 75/25).
    const draws = [0.1, 0.3, 0.6, 0.9];
    let index = 0;
    const random = () => draws[Math.min(index++, draws.length - 1)] as number;
    const store = new RoutingGroupStore();
    const resolver = new RoutingResolver(
      { quotaManager: fakeQuota({}) as never, random },
      store
    );
    store.create('wt', 'weighted', ['groq/a#3', 'cerebras/b#1']);

    const picks = Array.from({ length: 4 }, () => resolver.resolve('wt', pool)?.member);
    expect(picks).toEqual(['groq/a#3', 'groq/a#3', 'groq/a#3', 'cerebras/b']);
    expect(resolver.resolve('wt', pool)).toMatchObject({ reason: 'weighted_random' });
  });

  it('weighted falls back to the last entry on a floating-point tail', () => {
    const store = new RoutingGroupStore();
    const resolver = new RoutingResolver(
      { quotaManager: fakeQuota({}) as never, random: () => 0.9999999999 },
      store
    );
    store.create('wt', 'weighted', ['groq/a#1', 'cerebras/b#1']);
    // The last eligible entry absorbs the tail instead of returning nothing.
    expect(resolver.resolve('wt', pool)?.member).toBe('cerebras/b');
  });

  it('weighted returns null when every member is unservable', () => {
    const { store, resolver } = resolverFor({ groq: { canProceed: false }, cerebras: { canProceed: false }, openrouter: { canProceed: false } });
    store.create('wt', 'weighted', ['groq/a#3', 'cerebras/b#1']);
    expect(resolver.resolve('wt', pool)).toBeNull();
  });

  it('skips members that are not in the catalog, disabled, or have an open circuit', () => {
    const { store, resolver } = resolverFor({}, (id) => id !== 'openrouter');
    store.create('g', 'order', members);

    // groq/a is absent from the available catalog.
    const catalogGap = resolverFor({}, () => true);
    catalogGap.store.create('g-gap', 'order', ['groq/ghost', 'cerebras/b']);
    expect(catalogGap.resolver.resolve('g-gap', pool)?.member).toBe('cerebras/b');

    const disabled = resolverFor({});
    disabled.store.create('g-disabled', 'order', members);
    expect(
      disabled.resolver.resolve('g-disabled', pool, { isProviderEnabled: (id) => id !== 'groq' })?.member
    ).toBe('cerebras/b');

    // openrouter is tripped; groq and cerebras are still ahead of it anyway.
    expect(resolver.resolve('g', pool)?.member).toBe('groq/a');
    const onlyTripped = resolverFor({}, (id) => id !== 'groq');
    onlyTripped.store.create('g-tripped', 'order', ['groq/a']);
    expect(onlyTripped.resolver.resolve('g-tripped', pool)).toBeNull();
  });

  it('forwards the estimated token count to the quota check', () => {
    const canProceed = vi.fn(() => true);
    const store = new RoutingGroupStore();
    const resolver = new RoutingResolver({
      quotaManager: { canProceed, getUsage: fakeQuota({}).getUsage },
      circuitBreaker: { canExecute: () => true },
    }, store);
    store.create('g', 'order', ['groq/a']);

    resolver.resolve('g', pool, { estimatedTokens: 1234 });
    expect(canProceed).toHaveBeenCalledWith('groq', 'a', 1234);
  });

  it('bounds the session-affinity map instead of growing forever', () => {
    const { store, resolver } = resolverFor({});
    store.create('rr', 'rotate', members);

    for (let i = 0; i < 600; i++) resolver.resolve('rr', pool, { sessionId: `conv-${i}` });

    const sessions = (resolver as unknown as { sessions: Map<string, string> }).sessions;
    expect(sessions.size).toBeLessThanOrEqual(512);
    expect(sessions.has('conv-0')).toBe(false);
    expect(sessions.has('conv-599')).toBe(true);
  });
});
