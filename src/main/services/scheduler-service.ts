import type { Scheduler } from '../../scheduler/scheduler.js';
import type { HealthProbe } from '../../scheduler/health-probe.js';
import { getProviderRegistry } from '../../core/providers/index.js';
import { getHealthStore } from '../../scheduler/health-store.js';

let healthProbe: HealthProbe | null = null;

/** Called by AppLifecycle once the background probe is constructed, so IPC can trigger manual rounds. */
export function setHealthProbe(probe: HealthProbe | null): void {
  healthProbe = probe;
}

/** Manually trigger a probe round for every enabled provider and refresh the health store. */
export async function probeHealthNow(): Promise<{ success: boolean }> {
  if (!healthProbe) return { success: false };
  await healthProbe.probeNow();
  return { success: true };
}

export function schedulerStatus(scheduler: Scheduler) {
  const registry = getProviderRegistry();
  const health = getHealthStore().snapshot();
  return {
    providers: registry.getAll().map((adapter) => ({
      providerId: adapter.providerId,
      providerName: adapter.providerName,
      circuitState: scheduler.getCircuitState(adapter.providerId),
      isEnabled: adapter.getProviderConfig().isEnabled,
      health: health.get(adapter.providerId) ?? null,
    })),
  };
}

export function resetCircuit(scheduler: Scheduler, providerId: string): { success: boolean } {
  scheduler.resetCircuit(providerId);
  return { success: true };
}

export function resetAllCircuits(scheduler: Scheduler): { success: boolean } {
  scheduler.getCircuitBreaker().resetAll();
  return { success: true };
}
