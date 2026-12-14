import type { Scheduler } from '../../scheduler/scheduler.js';
import {
  RoutingGroupValidationError,
  isRoutingGroupMode,
  type RoutingGroupMode,
} from '../../scheduler/routing-group.js';
import type { RoutingActionResult, RoutingGroupView } from '../../shared/types/observability.js';

function toView(group: {
  name: string;
  mode: RoutingGroupMode;
  members: string[];
  proxy?: string;
}): RoutingGroupView {
  return { name: group.name, mode: group.mode, members: group.members, proxy: group.proxy };
}

function failure(error: unknown): RoutingActionResult {
  return { ok: false, error: error instanceof Error ? error.message : '路由组操作失败' };
}

/**
 * Routing-group admin operations. The resolver lives on the scheduler (it needs quota
 * and circuit state at request time); these thin helpers keep the admin API handlers
 * and the IPC handlers on one shared contract.
 */

export function listRoutingGroups(scheduler: Scheduler): RoutingGroupView[] {
  return scheduler.getRoutingResolver().list().map(toView);
}

export function createRoutingGroup(
  scheduler: Scheduler,
  input: { name?: unknown; mode?: unknown; members?: unknown; proxy?: unknown }
): RoutingActionResult {
  try {
    if (!isRoutingGroupMode(input.mode)) {
      return { ok: false, error: '未知的路由模式' };
    }
    const group = scheduler.getRoutingResolver().getStore().create(
      String(input.name ?? ''),
      input.mode,
      input.members as string[],
      typeof input.proxy === 'string' ? input.proxy : undefined
    );
    return { ok: true, group: toView(group) };
  } catch (error) {
    if (error instanceof RoutingGroupValidationError) return failure(error);
    throw error;
  }
}

export function updateRoutingGroup(
  scheduler: Scheduler,
  name: string,
  patch: { mode?: unknown; members?: unknown; proxy?: unknown }
): RoutingActionResult {
  try {
    const next: { mode?: RoutingGroupMode; members?: string[]; proxy?: string } = {};
    if (patch.mode !== undefined) {
      if (!isRoutingGroupMode(patch.mode)) return { ok: false, error: '未知的路由模式' };
      next.mode = patch.mode;
    }
    if (patch.members !== undefined) next.members = patch.members as string[];
    if (patch.proxy !== undefined) next.proxy = patch.proxy as string;
    const group = scheduler.getRoutingResolver().getStore().update(name, next);
    return { ok: true, group: toView(group) };
  } catch (error) {
    if (error instanceof RoutingGroupValidationError) return failure(error);
    throw error;
  }
}

export function deleteRoutingGroup(scheduler: Scheduler, name: string): RoutingActionResult {
  const removed = scheduler.getRoutingResolver().getStore().delete(name);
  if (!removed) return { ok: false, error: `路由组「${name}」不存在` };
  return { ok: true };
}
