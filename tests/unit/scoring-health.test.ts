import { describe, expect, it } from 'vitest';
import { scoreModel } from '../../src/scheduler/scoring';
import type { ProviderModel } from '../../src/shared/types';

const model = {
  id: 'm', providerId: 'p', displayName: 'M',
  capabilities: { supported: ['chat'], contextWindow: 32000, supportsStreaming: true, supportsVision: false, supportsFunctionCalling: false, supportsJsonMode: false },
  pricing: { type: 'free', currency: 'USD' }, status: 'available', discoveredAt: '',
} as ProviderModel;

describe('probe-aware scoring', () => {
  it('heavily penalises a failed probe', () => {
    const base = scoreModel(model, {
      providerSuccessRates: new Map([['p', 1]]),
      providerLatencies: new Map([['p', 100]]),
    });
    const penalised = scoreModel(model, {
      providerSuccessRates: new Map([['p', 1]]),
      providerLatencies: new Map([['p', 100]]),
      providerProbeHealth: new Map([['p', { ok: false, latencyMs: 20, consecutiveFailures: 2 }]]),
    });
    expect(base - penalised).toBeGreaterThan(20);
  });
});
