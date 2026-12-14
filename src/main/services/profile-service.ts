import type { Scheduler } from '../../scheduler/scheduler.js';
import {
  clearProfilePool,
  copyProfileKeys,
  createProfile as createProfileRow,
  deleteProfile as deleteProfileRow,
  getActiveProfile,
  getActiveProfileId,
  getProfile,
  getProfileStats,
  isProfileScopedKey,
  listProfileOverrideKeys,
  listProfiles,
  onProfileChanged,
  profileKeyStore,
  setActiveProfile,
  updateProfile as updateProfileRow,
  type Profile,
  type ProfileStats,
} from '../../core/settings/profile-store.js';
import type {
  ProfileExportBundle,
  ProfileExportResult,
  ProfileImportInput,
  ProfileImportResult,
} from '../../shared/types/observability.js';
import { getProviderRegistry } from '../../core/providers/index.js';
import { applyProviderOverrides } from '../../core/providers/provider-state.js';
import { applyQuotaConfigsFromSettings } from '../../scheduler/quota-settings.js';
import { createQuotaPersistence } from '../../usage/quota-store.js';
import { clearPricingCache } from '../../usage/cost-model.js';

export interface ProfileView extends Profile {
  stats: ProfileStats;
}

export interface ApplyProfileResult {
  ok: boolean;
  error?: string;
  profileId: string;
  enabledProviders: number;
  quotaProviders: number;
  restoredUsageBuckets: number;
  warnings: string[];
}

function toView(profile: Profile): ProfileView {
  return { ...profile, stats: getProfileStats(profile.id) };
}

export function listProfileViews(): ProfileView[] {
  return listProfiles().map(toView);
}

export function activeProfileView(): ProfileView {
  return toView(getActiveProfile());
}

export function getProfileView(profileId: string): ProfileView | null {
  const profile = getProfile(profileId);
  return profile ? toView(profile) : null;
}

/**
 * Re-apply a profile's pool onto the running scheduler: which providers are enabled,
 * their base URL / account settings, their daily quotas, and the usage buckets that
 * belong to that profile. Credentials stay shared because keys are per provider, not
 * per project — switching profiles must never look up a different secret.
 */
export function applyProfileToRuntime(
  scheduler: Scheduler,
  profileId: string = getActiveProfileId()
): ApplyProfileResult {
  const registry = getProviderRegistry();
  const adapters = registry.getAll();
  const store = profileKeyStore(profileId);

  const { errors } = applyProviderOverrides(adapters, store);
  for (const adapter of adapters) {
    scheduler.registerProviderConfig(adapter.getProviderConfig());
  }

  const quotaManager = scheduler.getQuotaManager();
  quotaManager.clearUsageState();
  const quotaProviders = applyQuotaConfigsFromSettings(
    scheduler,
    adapters.map((adapter) => adapter.providerId),
    (key) => store.get(key)
  );
  quotaManager.setPersistence(createQuotaPersistence(profileId));
  const restoredUsageBuckets = quotaManager.hydrate();

  // Model pricing is cached per provider:model and the cache is process-global;
  // the cost columns are profile-scoped, so drop it to be safe.
  clearPricingCache();

  const enabledProviders = adapters.filter(
    (adapter) => adapter.getProviderConfig().isEnabled
  ).length;

  return {
    ok: true,
    profileId,
    enabledProviders,
    quotaProviders: quotaProviders.length,
    restoredUsageBuckets,
    warnings: errors,
  };
}

export function switchProfile(
  scheduler: Scheduler,
  profileId: string
): { ok: boolean; error?: string; profile?: ProfileView; applied?: ApplyProfileResult } {
  const result = setActiveProfile(profileId);
  if (!result.ok || !result.profile) return { ok: false, error: result.error };

  const applied = applyProfileToRuntime(scheduler, result.profile.id);
  return { ok: true, profile: toView(result.profile), applied };
}

export function createProfile(
  input: { name?: unknown; description?: unknown; copyFrom?: unknown }
): { ok: boolean; error?: string; profile?: ProfileView } {
  const result = createProfileRow({
    name: String(input.name ?? ''),
    description: typeof input.description === 'string' ? input.description : undefined,
    copyFrom: typeof input.copyFrom === 'string' && input.copyFrom ? input.copyFrom : undefined,
  });
  if (!result.ok || !result.profile) return { ok: false, error: result.error };
  return { ok: true, profile: toView(result.profile) };
}

export function renameProfile(
  profileId: string,
  patch: { name?: unknown; description?: unknown }
): { ok: boolean; error?: string; profile?: ProfileView } {
  const result = updateProfileRow(profileId, {
    name: typeof patch.name === 'string' ? patch.name : undefined,
    description: typeof patch.description === 'string' ? patch.description : undefined,
  });
  if (!result.ok || !result.profile) return { ok: false, error: result.error };
  return { ok: true, profile: toView(result.profile) };
}

export function removeProfile(profileId: string): { ok: boolean; error?: string } {
  return deleteProfileRow(profileId);
}

/** Copy one profile's pool onto another (e.g. "start 项目B from 项目A"). */
export function duplicateIntoProfile(
  fromProfileId: string,
  toProfileId: string
): { ok: boolean; copied?: number; error?: string } {
  const copied = copyProfileKeys(fromProfileId, toProfileId);
  if (copied === null) return { ok: false, error: '来源或目标配置档不存在' };
  return { ok: true, copied };
}

/** Reset a profile back to built-in defaults, keeping the global credential pool. */
export function resetProfilePool(profileId: string): { ok: boolean; cleared?: number } {
  return { ok: true, cleared: clearProfilePool(profileId) };
}

/** Keep the runtime in sync with profile changes made outside the IPC path. */
export function watchProfileChanges(scheduler: Scheduler): () => void {
  return onProfileChanged((profileId) => {
    applyProfileToRuntime(scheduler, profileId);
  });
}

const SECRET_FIELD_NAMES = new Set([
  'apikey',
  'clientsecret',
  'secret',
  'password',
  'passwd',
  'token',
  'accesstoken',
  'refreshtoken',
  'credential',
  'credentials',
  'authorization',
  'bearer',
]);

const SECRET_FIELD_SUFFIXES = ['secret', 'apikey', 'password', 'passwd', 'token', 'credential'];

function isSecretFieldName(name: string): boolean {
  const normalised = name.toLowerCase().replace(/[^a-z0-9]/g, '');
  return (
    SECRET_FIELD_NAMES.has(normalised) ||
    SECRET_FIELD_SUFFIXES.some((suffix) => normalised.endsWith(suffix))
  );
}

/** Drop `user:pass@` from any URL inside a string value. */
function stripUrlCredentials(value: string): string {
  return value.replace(/(\b[a-z][a-z0-9+.-]*:\/\/)([^/\s@]+)@/gi, '$1');
}

function scrubValue(value: unknown): { value: unknown; changed: boolean } {
  if (typeof value === 'string') {
    const cleaned = stripUrlCredentials(value);
    return { value: cleaned, changed: cleaned !== value };
  }
  if (Array.isArray(value)) {
    let changed = false;
    const items = value.map((item) => {
      const result = scrubValue(item);
      if (result.changed) changed = true;
      return result.value;
    });
    return { value: items, changed };
  }
  if (value && typeof value === 'object') {
    let changed = false;
    const output: Record<string, unknown> = {};
    for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
      if (isSecretFieldName(key)) {
        changed = true;
        continue;
      }
      const result = scrubValue(inner);
      if (result.changed) changed = true;
      output[key] = result.value;
    }
    return { value: output, changed };
  }
  return { value, changed: false };
}

/**
 * Remove credentials from a stored profile value. JSON rows are scrubbed structurally;
 * everything else is checked for embedded URL userinfo. Returns the cleaned string and
 * whether anything had to be removed.
 */
export function scrubProfileSettingValue(value: string): { value: string; changed: boolean } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    const cleaned = stripUrlCredentials(value);
    return { value: cleaned, changed: cleaned !== value };
  }
  const result = scrubValue(parsed);
  if (!result.changed) return { value, changed: false };
  return { value: JSON.stringify(result.value), changed: true };
}

/**
 * Export a profile's pool configuration as a shareable bundle. Only profile-scoped keys
 * travel; API keys and OAuth client secrets live in the global encrypted store and are
 * never serialised here. Fields that look secret are removed defensively as well.
 */
export function exportProfile(profileId: string): ProfileExportResult {
  const profile = getProfile(profileId);
  if (!profile) return { ok: false, error: '配置档不存在' };

  const store = profileKeyStore(profileId);
  const settings: Record<string, string> = {};
  const omittedKeys: string[] = [];

  for (const key of listProfileOverrideKeys(profileId).sort()) {
    if (!isProfileScopedKey(key)) {
      omittedKeys.push(key);
      continue;
    }
    const raw = store.get(key);
    if (raw === null) continue;
    const scrubbed = scrubProfileSettingValue(raw);
    if (scrubbed.changed) omittedKeys.push(key);
    settings[key] = scrubbed.value;
  }

  const bundle: ProfileExportBundle = {
    format: 'freellm-profile',
    version: 1,
    exportedAt: new Date().toISOString(),
    profile: { name: profile.name, description: profile.description },
    settings,
    omittedKeys,
  };
  return { ok: true, bundle };
}

function parseBundle(input: unknown): ProfileExportBundle | null {
  if (typeof input === 'string') {
    try {
      return parseBundle(JSON.parse(input) as unknown);
    } catch {
      return null;
    }
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const raw = input as Record<string, unknown>;
  if (raw.format !== 'freellm-profile' || raw.version !== 1) return null;
  if (!raw.settings || typeof raw.settings !== 'object' || Array.isArray(raw.settings)) return null;
  const profileRaw =
    raw.profile && typeof raw.profile === 'object' && !Array.isArray(raw.profile)
      ? (raw.profile as Record<string, unknown>)
      : {};
  return {
    format: 'freellm-profile',
    version: 1,
    exportedAt: typeof raw.exportedAt === 'string' ? raw.exportedAt : new Date().toISOString(),
    profile: {
      name: typeof profileRaw.name === 'string' ? profileRaw.name.slice(0, 40) : '导入的配置档',
      description:
        typeof profileRaw.description === 'string' ? profileRaw.description.slice(0, 120) : null,
    },
    settings: raw.settings as Record<string, string>,
    omittedKeys: Array.isArray(raw.omittedKeys)
      ? raw.omittedKeys.filter((key): key is string => typeof key === 'string')
      : [],
  };
}

function uniqueProfileName(base: string): string {
  const existing = new Set(listProfiles().map((profile) => profile.name.toLowerCase()));
  const trimmed = (base.trim() || '导入的配置档').slice(0, 40);
  if (!existing.has(trimmed.toLowerCase())) return trimmed;
  for (let suffix = 1; suffix < 100; suffix += 1) {
    const candidate = `${trimmed.slice(0, 32)} 导入${suffix > 1 ? ` ${suffix}` : ''}`.slice(0, 40);
    if (!existing.has(candidate.toLowerCase())) return candidate;
  }
  return `${trimmed.slice(0, 28)} 导入 ${Date.now().toString(36)}`.slice(0, 40);
}

/**
 * Import a bundle as a new profile. Every value is validated, scoped and re-scrubbed on
 * the way in: a hand-edited file cannot write global settings or plaintext credentials.
 */
export function importProfile(input: ProfileImportInput): ProfileImportResult {
  const bundle = parseBundle(input?.bundle);
  if (!bundle) return { ok: false, error: '不是有效的配置档文件（format/version/settings 不匹配）' };

  const entries = Object.entries(bundle.settings);
  if (entries.length > 200) return { ok: false, error: '配置档包含过多设置项（上限 200）' };

  const requestedName =
    typeof input?.name === 'string' && input.name.trim() ? input.name : bundle.profile.name;
  const name = uniqueProfileName(requestedName);
  const created = createProfileRow({
    name,
    description: bundle.profile.description ?? undefined,
  });
  if (!created.ok || !created.profile) return { ok: false, error: created.error ?? '创建配置档失败' };

  const profileId = created.profile.id;
  const store = profileKeyStore(profileId);
  const skippedKeys: string[] = [];
  let importedKeys = 0;

  try {
    for (const [key, value] of entries) {
      if (key.length === 0 || key.length > 200 || typeof value !== 'string') {
        skippedKeys.push(key);
        continue;
      }
      if (!isProfileScopedKey(key)) {
        skippedKeys.push(key);
        continue;
      }
      if (value.length > 20000) {
        skippedKeys.push(key);
        continue;
      }
      const scrubbed = scrubProfileSettingValue(value);
      store.set(key, scrubbed.value);
      importedKeys += 1;
    }
  } catch (err) {
    deleteProfileRow(profileId);
    return {
      ok: false,
      error: err instanceof Error ? err.message : '写入配置档设置失败',
    };
  }

  if (input?.activate === true) {
    setActiveProfile(profileId);
  }

  return {
    ok: true,
    profile: toView(getProfile(profileId) ?? created.profile),
    importedKeys,
    skippedKeys,
  };
}
