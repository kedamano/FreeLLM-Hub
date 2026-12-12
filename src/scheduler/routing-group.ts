/**
 * Magpie-style routing groups.
 *
 * A group is a named list of `provider/model` members plus one selection mode. The
 * gateway accepts `group/<name>` in the OpenAI `model` field and the resolver turns it
 * into a concrete member before the scheduler does its normal pinning/scoring work.
 *
 * The five modes mirror what the free-model routers on GitHub ship:
 *   smart  — cheapest *upcoming* capacity: among members that still have quota, take
 *            the one whose quota window resets soonest.
 *   order  — strict priority: keep the first member until it cannot serve, then slide.
 *   rotate — round-robin per turn, with session affinity so a conversation stays on the
 *            member that answered it (prompt caches are per-provider).
 *   usage  — balance load: least-consumed member wins.
 *   pace   — longest runway: the member whose quota window is furthest from resetting.
 */

import type { ProviderId, ProviderModel } from '../shared/types/index.js';
import { readSetting, writeSetting } from '../core/settings/settings-store.js';
import type { QuotaManager } from './quota-manager.js';
import type { CircuitBreaker } from './circuit-breaker.js';

export const ROUTING_GROUPS_SETTING_KEY = 'routing-groups';
export const ROUTING_GROUP_PREFIX = 'group/';

export const ROUTING_GROUP_MODES = ['smart', 'order', 'rotate', 'usage', 'pace'] as const;
export type RoutingGroupMode = (typeof ROUTING_GROUP_MODES)[number];

export interface RoutingGroup {
  members: string[];
  mode: RoutingGroupMode;
}

export interface RoutingGroupRecord extends RoutingGroup {
  name: string;
}

export interface RoutingMemberRef {
  providerId: ProviderId;
  modelId: string;
}

export interface RoutingResolutionOptions {
  /** Conversation-ish key used for rotate-mode session affinity. */
  sessionId?: string;
  estimatedTokens?: number;
  isProviderEnabled?: (providerId: ProviderId) => boolean;
}

export interface ResolvedRoutingMember extends RoutingMemberRef {
  member: string;
  mode: RoutingGroupMode;
  reason: string;
  pinned: boolean;
}

type GroupMap = Record<string, RoutingGroup>;

export function isRoutingGroupModel(model: unknown): boolean {
  return typeof model === 'string' && model.startsWith(ROUTING_GROUP_PREFIX);
}

export function routingGroupName(model: string): string {
  return model.slice(ROUTING_GROUP_PREFIX.length).trim();
}

export function isRoutingGroupMode(value: unknown): value is RoutingGroupMode {
  return typeof value === 'string' && (ROUTING_GROUP_MODES as readonly string[]).includes(value);
}

/** Members are `provider/model`; the provider id itself never contains a slash. */
export function parseRoutingMember(member: string): RoutingMemberRef | null {
  const raw = member.trim();
  const slash = raw.indexOf('/');
  if (slash <= 0 || slash === raw.length - 1) return null;
  const providerId = raw.slice(0, slash);
  const modelId = raw.slice(slash + 1);
  if (modelId.includes('/')) return null;
  return { providerId, modelId };
}

function normaliseMembers(members: unknown): string[] | null {
  if (!Array.isArray(members)) return null;
  const out: string[] = [];
  for (const entry of members) {
    if (typeof entry !== 'string') return null;
    const parsed = parseRoutingMember(entry);
    if (!parsed) return null;
    const canonical = `${parsed.providerId}/${parsed.modelId}`;
    if (!out.includes(canonical)) out.push(canonical);
  }
  return out;
}

function normaliseRecord(name: string, value: unknown): RoutingGroupRecord | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as { members?: unknown; mode?: unknown };
  if (!isRoutingGroupMode(raw.mode)) return null;
  const members = normaliseMembers(raw.members);
  if (!members) return null;
  return { name, members, mode: raw.mode };
}

export function validateGroupName(name: string): string | null {
  const trimmed = name.trim();
  if (!trimmed) return 'Group name is required';
  if (trimmed.includes('/') || /\s/.test(trimmed)) {
    return 'Group name cannot contain spaces or slashes';
  }
  if (trimmed.length > 64) return 'Group name is too long';
  return null;
}

/**
 * Groups live in one settings row so the existing key/value store, the profile
 * isolation layer and the audit export all keep working without a migration.
 */
export class RoutingGroupStore {
  readAll(): GroupMap {
    const raw = readSetting(ROUTING_GROUPS_SETTING_KEY);
    if (!raw) return {};
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return {};
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: GroupMap = {};
    for (const [name, value] of Object.entries(parsed as Record<string, unknown>)) {
      const record = normaliseRecord(name, value);
      if (record) out[name] = { members: record.members, mode: record.mode };
    }
    return out;
  }

  writeAll(groups: GroupMap): void {
    writeSetting(ROUTING_GROUPS_SETTING_KEY, JSON.stringify(groups));
  }

  list(): RoutingGroupRecord[] {
    return Object.entries(this.readAll())
      .map(([name, group]) => ({ name, ...group }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  get(name: string): RoutingGroupRecord | null {
    const group = this.readAll()[name];
    return group ? { name, ...group } : null;
  }

  create(name: string, mode: RoutingGroupMode, members: string[]): RoutingGroupRecord {
    const invalidName = validateGroupName(name);
    if (invalidName) throw new RoutingGroupValidationError(invalidName);
    const groups = this.readAll();
    if (groups[name]) throw new RoutingGroupValidationError(`Routing group '${name}' already exists`);
    const normalised = normaliseMembers(members);
    if (!normalised) throw new RoutingGroupValidationError('Members must be provider/model strings');
    if (normalised.length === 0) throw new RoutingGroupValidationError('A routing group needs at least one member');
    groups[name] = { mode, members: normalised };
    this.writeAll(groups);
    return { name, mode, members: normalised };
  }

  update(
    name: string,
    patch: Partial<Pick<RoutingGroup, 'mode' | 'members'>>
  ): RoutingGroupRecord {
    const groups = this.readAll();
    const existing = groups[name];
    if (!existing) throw new RoutingGroupValidationError(`Routing group '${name}' not found`);
    const mode = patch.mode ?? existing.mode;
    if (!isRoutingGroupMode(mode)) throw new RoutingGroupValidationError('Unknown routing mode');
    let members = existing.members;
    if (patch.members !== undefined) {
      const normalised = normaliseMembers(patch.members);
      if (!normalised) throw new RoutingGroupValidationError('Members must be provider/model strings');
      if (normalised.length === 0) {
        throw new RoutingGroupValidationError('A routing group needs at least one member');
      }
      members = normalised;
    }
    groups[name] = { mode, members };
    this.writeAll(groups);
    return { name, mode, members };
  }

  rename(from: string, to: string): RoutingGroupRecord {
    const invalidName = validateGroupName(to);
    if (invalidName) throw new RoutingGroupValidationError(invalidName);
    const groups = this.readAll();
    const existing = groups[from];
    if (!existing) throw new RoutingGroupValidationError(`Routing group '${from}' not found`);
    if (to !== from && groups[to]) throw new RoutingGroupValidationError(`Routing group '${to}' already exists`);
    delete groups[from];
    groups[to] = existing;
    this.writeAll(groups);
    return { name: to, ...existing };
  }

  delete(name: string): boolean {
    const groups = this.readAll();
    if (!groups[name]) return false;
    delete groups[name];
    this.writeAll(groups);
    return true;
  }
}

export class RoutingGroupValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RoutingGroupValidationError';
  }
}

/** How many conversations we remember a member for. Bounded so the map cannot grow forever. */
const MAX_SESSION_ENTRIES = 512;

export interface RoutingResolverDependencies {
  quotaManager: Pick<QuotaManager, 'getUsage' | 'canProceed'>;
  circuitBreaker?: Pick<CircuitBreaker, 'canExecute'>;
}

export class RoutingResolver {
  private store: RoutingGroupStore;
  private deps: RoutingResolverDependencies;
  private cursor = 0;
  private sessions = new Map<string, string>();

  constructor(deps: RoutingResolverDependencies, store?: RoutingGroupStore) {
    this.deps = deps;
    this.store = store ?? new RoutingGroupStore();
  }

  getStore(): RoutingGroupStore {
    return this.store;
  }

  list(): RoutingGroupRecord[] {
    return this.store.list();
  }

  /** Forget a conversation's pinned member (used when a session is known to be dead). */
  releaseSession(sessionId?: string): void {
    if (sessionId) this.sessions.delete(sessionId);
  }

  private rememberSession(sessionId: string | undefined, member: string): void {
    if (!sessionId) return;
    if (this.sessions.size >= MAX_SESSION_ENTRIES && !this.sessions.has(sessionId)) {
      const oldest = this.sessions.keys().next();
      if (!oldest.done) this.sessions.delete(oldest.value);
    }
    this.sessions.set(sessionId, member);
  }

  private isServable(
    ref: RoutingMemberRef,
    available: ProviderModel[],
    options: RoutingResolutionOptions
  ): boolean {
    const known = available.some(
      (model) => model.providerId === ref.providerId && model.id === ref.modelId
    );
    if (!known) return false;
    if (options.isProviderEnabled && !options.isProviderEnabled(ref.providerId)) return false;
    if (this.deps.circuitBreaker && !this.deps.circuitBreaker.canExecute(ref.providerId)) return false;
    return this.deps.quotaManager.canProceed(
      ref.providerId,
      ref.modelId,
      options.estimatedTokens
    );
  }

  private remainingWindowMs(ref: RoutingMemberRef): number {
    const usage = this.deps.quotaManager.getUsage(ref.providerId, ref.modelId);
    const end = Date.parse(usage.periodEnd);
    if (Number.isNaN(end)) return 0;
    return Math.max(0, end - Date.now());
  }

  /**
   * Pick a concrete member for `group/<name>`. Returns null when the group is unknown
   * or every member is currently unservable — the caller decides whether that is a 404
   * or a fallthrough to the normal scheduler pool.
   */
  resolve(
    groupName: string,
    available: ProviderModel[],
    options: RoutingResolutionOptions = {}
  ): ResolvedRoutingMember | null {
    const group = this.store.get(groupName);
    if (!group || group.members.length === 0) return null;

    const refs = group.members
      .map((member) => {
        const parsed = parseRoutingMember(member);
        return parsed ? { member, ref: parsed } : null;
      })
      .filter((entry): entry is { member: string; ref: RoutingMemberRef } => entry !== null);

    const eligible = refs.filter((entry) => this.isServable(entry.ref, available, options));

    if (group.mode === 'rotate') {
      const pinned = options.sessionId ? this.sessions.get(options.sessionId) : undefined;
      const pinnedEntry = pinned ? eligible.find((entry) => entry.member === pinned) : undefined;
      if (pinnedEntry) {
        return { ...pinnedEntry.ref, member: pinnedEntry.member, mode: group.mode, reason: 'session_affinity', pinned: true };
      }
      const pool = eligible.length > 0 ? eligible : refs;
      if (pool.length === 0) return null;
      const picked = pool[this.cursor % pool.length];
      this.cursor = (this.cursor + 1) % Number.MAX_SAFE_INTEGER;
      this.rememberSession(options.sessionId, picked.member);
      return { ...picked.ref, member: picked.member, mode: group.mode, reason: 'round_robin', pinned: false };
    }

    if (group.mode === 'order') {
      const picked = eligible[0];
      if (!picked) return null;
      return { ...picked.ref, member: picked.member, mode: group.mode, reason: 'priority_order', pinned: false };
    }

    if (eligible.length === 0) return null;

    if (group.mode === 'usage') {
      let best = eligible[0];
      let bestCount = this.deps.quotaManager.getUsage(best.ref.providerId, best.ref.modelId).requestCount;
      for (const entry of eligible.slice(1)) {
        const count = this.deps.quotaManager.getUsage(entry.ref.providerId, entry.ref.modelId).requestCount;
        if (count < bestCount) {
          best = entry;
          bestCount = count;
        }
      }
      return { ...best.ref, member: best.member, mode: group.mode, reason: 'least_used', pinned: false };
    }

    if (group.mode === 'pace') {
      let best = eligible[0];
      let bestRemaining = this.remainingWindowMs(best.ref);
      for (const entry of eligible.slice(1)) {
        const remaining = this.remainingWindowMs(entry.ref);
        if (remaining > bestRemaining) {
          best = entry;
          bestRemaining = remaining;
        }
      }
      return { ...best.ref, member: best.member, mode: group.mode, reason: 'longest_remaining_window', pinned: false };
    }

    // smart: soonest reset among members that can still serve.
    let best = eligible[0];
    let bestRemaining = this.remainingWindowMs(best.ref);
    for (const entry of eligible.slice(1)) {
      const remaining = this.remainingWindowMs(entry.ref);
      if (remaining < bestRemaining) {
        best = entry;
        bestRemaining = remaining;
      }
    }
    return { ...best.ref, member: best.member, mode: group.mode, reason: 'soonest_reset', pinned: false };
  }
}
