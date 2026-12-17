import type { ProviderModel, TaskType, ModelPricingType, ModelCapability } from '../shared/types/index.js';

export interface ScoringWeights {
  freeBonus: number;
  speedBonus: number;
  capabilityMatch: number;
  contextWindow: number;
  successRate: number;
  costPenalty: number;
  quotaPressure: number;
}

const DEFAULT_WEIGHTS: ScoringWeights = {
  freeBonus: 30,
  speedBonus: 15,
  capabilityMatch: 25,
  contextWindow: 10,
  successRate: 15,
  costPenalty: 5,
  quotaPressure: 8,
};

export interface ModelScoreContext {
  taskType?: TaskType;
  requiredCapabilities?: ModelCapability[];
  providerSuccessRates: Map<string, number>;
  providerLatencies: Map<string, number>;
  providerProbeHealth?: Map<string, { ok: boolean; latencyMs: number; consecutiveFailures: number }>;
  /**
   * Provider-scoped quota pressure in [0, 1]. A value near 1 means the provider is
   * close to its daily ceiling, so the scheduler deprioritises it before it is
   * hard-rejected by `quotaManager.canProceed`. Missing entry = no pressure.
   */
  quotaPressure?: Map<string, number>;
}

export function scoreModel(
  model: ProviderModel,
  context: ModelScoreContext,
  weights: ScoringWeights = DEFAULT_WEIGHTS
): number {
  let score = 0;

  const pricingScore = scorePricing(model.pricing.type);
  score += pricingScore * weights.freeBonus;

  const probeHealth = context.providerProbeHealth?.get(model.providerId);
  const latency = probeHealth?.latencyMs || context.providerLatencies.get(model.providerId) || 500;
  if (latency < 200) score += weights.speedBonus;
  else if (latency < 500) score += weights.speedBonus * 0.7;
  else if (latency < 1000) score += weights.speedBonus * 0.4;

  if (context.requiredCapabilities && context.requiredCapabilities.length > 0) {
    const matched = context.requiredCapabilities.filter((cap) =>
      model.capabilities.supported.includes(cap)
    ).length;
    const matchRatio = matched / context.requiredCapabilities.length;
    score += matchRatio * weights.capabilityMatch;
  } else {
    score += weights.capabilityMatch;
  }

  if (model.capabilities.contextWindow >= 128000) score += weights.contextWindow;
  else if (model.capabilities.contextWindow >= 32000) score += weights.contextWindow * 0.6;
  else if (model.capabilities.contextWindow >= 8000) score += weights.contextWindow * 0.3;

  const successRate = context.providerSuccessRates.get(model.providerId) ?? 0.95;
  score += successRate * weights.successRate;

  if (probeHealth && !probeHealth.ok) {
    score -= weights.successRate * (2 + Math.min(3, probeHealth.consecutiveFailures));
  }

  // Soft penalty for a provider near its daily ceiling. The hard gate in
  // quotaManager.canProceed only fires when the next request would exceed the
  // limit; this term lets the scheduler prefer a healthier provider *before*
  // exhausting the ceiling, smoothing free-pool usage across the day.
  const pressure = context.quotaPressure?.get(model.providerId);
  if (pressure !== undefined && pressure > 0) {
    score -= weights.quotaPressure * pressure;
  }

  if (model.pricing.type === 'paid') {
    score -= weights.costPenalty * 2;
  }

  return Math.max(0, score);
}

function scorePricing(pricingType: ModelPricingType): number {
  switch (pricingType) {
    case 'local':
      return 1.0;
    case 'free':
      return 0.9;
    case 'freemium':
      return 0.5;
    case 'paid':
      return 0.1;
    case 'unknown':
      return 0.3;
  }
}

export function rankModels(
  models: ProviderModel[],
  context: ModelScoreContext,
  weights?: ScoringWeights
): Array<{ model: ProviderModel; score: number }> {
  return models
    .map((model) => ({ model, score: scoreModel(model, context, weights) }))
    .sort((a, b) => b.score - a.score);
}
