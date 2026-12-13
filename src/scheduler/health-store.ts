import type { ProbeResult } from './health-probe.js';

export interface ProviderProbeHealth {
  ok: boolean;
  latencyMs: number;
  consecutiveFailures: number;
  checkedAt: string;
}

class HealthStore {
  private results = new Map<string, ProviderProbeHealth>();

  record(result: ProbeResult): void {
    this.results.set(result.providerId, {
      ok: result.ok,
      latencyMs: result.latencyMs,
      consecutiveFailures: result.consecutiveFailures,
      checkedAt: result.checkedAt,
    });
  }

  snapshot(): Map<string, ProviderProbeHealth> {
    return new Map(this.results);
  }

  clear(): void {
    this.results.clear();
  }
}

const storeKey = '__freellmHealthStore';
const globalStore = globalThis as typeof globalThis & Record<string, HealthStore | undefined>;

export function getHealthStore(): HealthStore {
  if (!globalStore[storeKey]) globalStore[storeKey] = new HealthStore();
  return globalStore[storeKey];
}
