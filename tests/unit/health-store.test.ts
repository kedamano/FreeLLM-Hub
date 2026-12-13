import { beforeEach, describe, expect, it } from 'vitest';
import { getHealthStore } from '../../src/scheduler/health-store';

describe('health store', () => {
  beforeEach(() => getHealthStore().clear());

  it('records probe snapshots for scheduler scoring', () => {
    getHealthStore().record({
      providerId: 'groq', ok: false, latencyMs: 42, checkedAt: '2026-01-01',
      consecutiveFailures: 2, transition: null,
    });
    const snapshot = getHealthStore().snapshot();
    expect(snapshot.get('groq')).toMatchObject({ ok: false, latencyMs: 42, consecutiveFailures: 2 });
  });
});
