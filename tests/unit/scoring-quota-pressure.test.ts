import { describe, expect, it } from 'vitest';
import { scoreModel } from '../../src/scheduler/scoring';
import type { ProviderModel } from '../../src/shared/types';

const model = {
  id: 'm', providerId: 'p', displayName: 'M',
  capabilities: { supported: ['chat'], contextWindow: 32000, supportsStreaming: true, supportsVision: false, supportsFunctionCalling: false, supportsJsonMode: false },
  pricing: { type: 'free', currency: 'USD' }, status: 'available', discoveredAt: '',
} as ProviderModel;

const baseContext = {
  providerSuccessRates: new Map([['p', 1]]),
  providerLatencies: new Map([['p', 100]]),
};

describe('quota-pressure scoring', () => {
  it('penalises a model whose provider is near its daily ceiling', () => {
    const base = scoreModel(model, baseContext);
    const penalised = scoreModel(model, {
      ...baseContext,
      quotaPressure: new Map([['p', 0.9]]),
    });
    expect(base - penalised).toBeGreaterThan(0);
  });

  it('applies no penalty when the provider has no pressure entry', () => {
    const base = scoreModel(model, baseContext);
    const noPressure = scoreModel(model, {
      ...baseContext,
      quotaPressure: new Map([['other', 0.9]]),
    });
    expect(base).toBe(noPressure);
  });

  it('applies no penalty when the pressure map is absent', () => {
    const base = scoreModel(model, baseContext);
    expect(scoreModel(model, baseContext)).toBe(base);
  });

  it('scales the penalty linearly with pressure magnitude', () => {
    const low = scoreModel(model, {
      ...baseContext,
      quotaPressure: new Map([['p', 0.3]]),
    });
    const high = scoreModel(model, {
      ...baseContext,
      quotaPressure: new Map([['p', 0.7]]),
    });
    expect(low - high).toBeCloseTo(0.4 * 8, 1);
  });
});
