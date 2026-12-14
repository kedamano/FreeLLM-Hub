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
 *   weighted — weighted random: each servable member is picked with probability
 *            proportional to its weight, so a strong free tier absorbs more traffic while
 *            a lighter fallback still gets a share. Members may carry an optional
 *            `provider/model#weight` suffix; a bare `provider/model` defaults to weight 1.
 */

import type { ProviderId, ProviderModel } from '../shared/types/index.js';
import { readSetting, writeSetting } from '../core/settings/settings-store.js';
import { parseProxyUrls } from '../core/providers/openai-compatible/proxy-fetch.js';
import type { QuotaManager } from './quota-manager.js';
import type { CircuitBreaker } from './circuit-breaker.js';

export const ROUTING_GROUPS_SETTING_KEY = 'routing-groups';
export const ROUTING_GROUP_PREFIX = 'group/';

export const ROUTING_GROUP_MODES = ['smart', 'order', 'rotate', 'usage', 'pace', 'weighted'] as const;
export type RoutingGroupMode = (typeof ROUTING_GROUP_MODES)[number];

export interface RoutingGroup {
  members: string[];
  mode: RoutingGroupMode;
  /**
   * Optional outbound proxy (lane exit) applied to every request routed through this
   * group, overriding each member provider's own proxy. Empty/undefined means the
   * providers' own settings win.
   */
  proxy?: string;
}

export interface RoutingGroupRecord extends RoutingGroup {
  name: string;
}

export interface RoutingMemberRef {
  providerId: ProviderId;
  modelId: string;
}

export interface WeightedMemberRef extends RoutingMemberRef {
  /** Selection weight for the `weighted` mode. Always >= 1, defaults to 1. */
  weight: number;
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

/**
 * Members are `provider/model`; the provider id itself never contains a slash.
 * A trailing `#weight` suffix is accepted and ignored here — use parseWeightedMember
 * when the weight itself matters.
 */
export function parseRoutingMember(member: string): RoutingMemberRef | null {
  const raw = stripWeightSuffix(member);
  const slash = raw.indexOf('/');
  if (slash <= 0 || slash === raw.length - 1) return null;
  const providerId = raw.slice(0, slash);
  const modelId = raw.slice(slash + 1);
  if (modelId.includes('/')) return null;
  return { providerId, modelId };
}

/** Drop a trailing `#<weight>` suffix, leaving the bare `provider/model`. */
export function stripWeightSuffix(member: string): string {
  const raw = member.trim();
  const hash = raw.lastIndexOf('#');
  return hash >= 0 ? raw.slice(0, hash) : raw;
}

/**
 * Parse a member that may carry a `#weight` suffix. The weight must be a finite number
 * > 0; a bare `provider/model` (no suffix) defaults to 1. A malformed base member or an
 * invalid weight returns null.
 */
export function parseWeightedMember(member: string): WeightedMemberRef | null {
  const raw = member.trim();
  const parsed = parseRoutingMember(raw);
  if (!parsed) return null;
  const hash = raw.lastIndexOf('#');
  if (hash < 0) return { ...parsed, weight: 1 };
  const parsedWeight = Number(raw.slice(hash + 1));
  if (!Number.isFinite(parsedWeight) || parsedWeight <= 0) return null;
  return { ...parsed, weight: Math.round(parsedWeight * 1000) / 1000 };
}

/** Canonical form of a member, keeping an explicit weight only when it differs from 1. */
function canonicalMember(ref: WeightedMemberRef): string {
  return ref.weight !== 1
    ? `${ref.providerId}/${ref.modelId}#${ref.weight}`
    : `${ref.providerId}/${ref.modelId}`;
}

function normaliseMembers(members: unknown): string[] | null {
  if (!Array.isArray(members)) return null;
  const out: string[] = [];
  for (const entry of members) {
    if (typeof entry !== 'string') return null;
    const parsed = parseWeightedMember(entry);
    if (!parsed) return null;
    const canonical = canonicalMember(parsed);
    if (!out.includes(canonical)) out.push(canonical);
  }
  return out;
}

function normaliseRecord(name: string, value: unknown): RoutingGroupRecord | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as { members?: unknown; mode?: unknown; proxy?: unknown };
  if (!isRoutingGroupMode(raw.mode)) return null;
  const members = normaliseMembers(raw.members);
  if (!members) return null;
  return { name, members, mode: raw.mode, proxy: readProxy(raw.proxy) };
}

/** Lenient form used when re-reading persisted settings: an unusable exit is dropped. */
function readProxy(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') return undefined;
  try {
    return normaliseProxy(value);
  } catch {
    return undefined;
  }
}

/**
 * Strict form used on write. Proxy values are stored as a comma/space separated http(s) URL
 * list and validated with the same rules as provider proxies: http(s) only, no credentials.
 * A malformed value is rejected rather than silently dropped, because a half-applied exit
 * would misroute the group's traffic.
 */
function normaliseProxy(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') {
    throw new RoutingGroupValidationError('出口代理必须是以逗号或空格分隔的 http(s) 地址');
  }
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  let urls: string[];
  try {
    urls = parseProxyUrls(trimmed);
  } catch (error) {
    const reason = error instanceof Error ? error.message : '无效的代理地址';
    throw new RoutingGroupValidationError(`出口代理无效：${reason}`);
  }
  if (urls.length === 0) return undefined;
  return urls.join(', ');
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
      if (record) out[name] = { members: record.members, mode: record.mode, proxy: record.proxy };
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

  create(
    name: string,
    mode: RoutingGroupMode,
    members: string[],
    proxy?: string
  ): RoutingGroupRecord {
    const invalidName = validateGroupName(name);
    if (invalidName) throw new RoutingGroupValidationError(invalidName);
    const groups = this.readAll();
    if (groups[name]) throw new RoutingGroupValidationError(`Routing group '${name}' already exists`);
    const normalised = normaliseMembers(members);
    if (!normalised) throw new RoutingGroupValidationError('Members must be provider/model strings');
    if (normalised.length === 0) throw new RoutingGroupValidationError('A routing group needs at least one member');
    const groupProxy = normaliseProxy(proxy);
    groups[name] = { mode, members: normalised, ...(groupProxy !== undefined ? { proxy: groupProxy } : {}) };
    this.writeAll(groups);
    return { name, mode, members: normalised, ...(groupProxy !== undefined ? { proxy: groupProxy } : {}) };
  }

  update(
    name: string,
    patch: Partial<Pick<RoutingGroup, 'mode' | 'members' | 'proxy'>>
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
    // An explicit empty string clears the exit; `undefined` leaves the existing one alone.
    const proxy = patch.proxy === undefined ? existing.proxy : normaliseProxy(patch.proxy);
    groups[name] = {
      mode,
      members,
      ...(proxy !== undefined ? { proxy } : {}),
    };
    this.writeAll(groups);
    return { name, mode, members, ...(proxy !== undefined ? { proxy } : {}) };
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
  /**
   * Source of randomness for the `weighted` mode. Injectable so tests can drive a
   * deterministic weighted draw; defaults to Math.random.
   */
  random?: () => number;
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
   * Weighted random draw: build a cumulative weight table over the eligible entries and
   * pick the entry whose cumulative band contains the random value. Returns null when no
   * entry carries any weight.
   */
  private pickWeighted(
    entries: Array<{ member: string; ref: WeightedMemberRef }>
  ): { member: string; ref: WeightedMemberRef } | null {
    const total = entries.reduce((sum, entry) => sum + entry.ref.weight, 0);
    if (total <= 0) return null;
    const random = (this.deps.random ?? Math.random)();
    let threshold = random * total;
    for (const entry of entries) {
      threshold -= entry.ref.weight;
      if (threshold < 0) return entry;
    }
    // Floating-point tail: fall back to the last entry rather than returning nothing.
    return entries[entries.length - 1] ?? null;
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
        const parsed = parseWeightedMember(member);
        return parsed ? { member, ref: parsed } : null;
      })
      .filter((entry): entry is { member: string; ref: WeightedMemberRef } => entry !== null);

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

    if (group.mode === 'weighted') {
      const picked = this.pickWeighted(eligible);
      if (!picked) return null;
      return { ...picked.ref, member: picked.member, mode: group.mode, reason: 'weighted_random', pinned: false };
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
