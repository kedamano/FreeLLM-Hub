import type { Scheduler } from '../../scheduler/scheduler.js';
import { registerIpcHandler } from './handle.js';
import * as routingService from '../services/routing-service.js';

/**
 * Routing-group IPC: list / create / update / delete.
 *
 * Groups are pure scheduler configuration, so the handlers only touch the resolver's
 * store — resolution itself happens on the request path via `group/<name>`.
 */
export function registerRoutingIpc(scheduler: Scheduler): void {
  registerIpcHandler('routing:list', async () => routingService.listRoutingGroups(scheduler));

  registerIpcHandler('routing:create', async (_e, input?: unknown) =>
    routingService.createRoutingGroup(scheduler, (input ?? {}) as Record<string, unknown>)
  );

  registerIpcHandler('routing:update', async (_e, name?: string, patch?: unknown) =>
    routingService.updateRoutingGroup(scheduler, String(name ?? ''), (patch ?? {}) as Record<string, unknown>)
  );

  registerIpcHandler('routing:delete', async (_e, name?: string) =>
    routingService.deleteRoutingGroup(scheduler, String(name ?? ''))
  );
}
