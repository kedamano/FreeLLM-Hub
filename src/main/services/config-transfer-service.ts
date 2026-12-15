import {
  EDITABLE_SETTINGS_KEYS,
  isReserved,
  readAllSettings,
  readSetting as readRawSetting,
  writeSetting,
} from '../../core/settings/settings-store.js';
import { getDatabase } from '../../core/database/database.js';
import { getCredentialStore } from '../security/credential-store.js';
import type {
  ConfigExportBundle,
  ConfigExportResult,
  ConfigImportInput,
  ConfigImportResult,
} from '../../shared/types/observability.js';

const GATEWAY_CONFIG_KEY = 'gateway_config';
const ROUTING_GROUPS_KEY = 'routing-groups';
const MAX_ENTRIES = 500;
const MAX_VALUE_LENGTH = 20000;

/**
 * Whole-configuration export/import.
 *
 * Export splits the persisted state into plain settings rows and secret entries pulled
 * from the encrypted credential store. Secrets are always omitted from share-oriented
 * exports (callers pass `includeSecrets` only for a local backup); on import, secret
 * values are only written when explicitly requested, and every value is re-validated
 * so a hand-edited file cannot smuggle plaintext credentials into a plain settings row.
 */

function readAllRows(): Record<string, string> {
  const db = getDatabase();
  const rows = db.prepare('SELECT key, value FROM settings').all() as Array<{
    key: string;
    value: string;
  }>;
  const result: Record<string, string> = {};
  for (const row of rows) result[row.key] = row.value;
  return result;
}

/** Keys that are configuration (not credentials) but outside the generic settings editor. */
const EXTRA_CONFIG_KEYS = [GATEWAY_CONFIG_KEY, ROUTING_GROUPS_KEY];

function collectSecretIds(): string[] {
  return getCredentialStore().list();
}

export function exportConfig(input?: { includeSecrets?: boolean }): ConfigExportResult {
  const includeSecrets = input?.includeSecrets === true;
  const settings: Record<string, string> = {};
  const omittedKeys: string[] = [];

  // Global editable settings (theme, toggles, cost model, visibility, ...).
  for (const [key, value] of Object.entries(readAllSettings())) {
    settings[key] = value;
  }

  // Extra managed blobs that live in the same table but are not generic settings.
  for (const key of EXTRA_CONFIG_KEYS) {
    const value = readRawSetting(key);
    if (value === null) continue;
    settings[key] = value;
  }

  // Provider pool configuration: enabled flags, base URLs, account settings, quotas.
  // These are non-secret configuration rows kept under reserved prefixes.
  const rows = readAllRows();
  for (const [key, value] of Object.entries(rows)) {
    if (key in settings) continue;
    if (isReserved(key) && !EDITABLE_SETTINGS_KEYS.has(key)) {
      if (key.startsWith('provider-enabled:') || key.startsWith('provider-baseurl:') ||
        key.startsWith('provider-settings:') || key.startsWith('provider-quota:')) {
        settings[key] = value;
      } else {
        omittedKeys.push(key);
      }
    } else if (!EDITABLE_SETTINGS_KEYS.has(key) && !EXTRA_CONFIG_KEYS.includes(key)) {
      omittedKeys.push(key);
    }
  }

  const secrets: Array<{ id: string; value: string }> = [];
  for (const id of collectSecretIds()) {
    let value: string | null = null;
    try {
      value = getCredentialStore().retrieve(id);
    } catch {
      value = null;
    }
    if (value === null) {
      omittedKeys.push(id);
      continue;
    }
    if (includeSecrets) secrets.push({ id, value });
    else omittedKeys.push(id);
  }

  const bundle: ConfigExportBundle = {
    format: 'freellm-config',
    version: 1,
    exportedAt: new Date().toISOString(),
    settings,
    secrets,
    omittedKeys: [...new Set(omittedKeys)].sort(),
  };
  return { ok: true, bundle };
}

function parseBundle(input: unknown): ConfigExportBundle | null {
  if (typeof input === 'string') {
    try {
      return parseBundle(JSON.parse(input) as unknown);
    } catch {
      return null;
    }
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const raw = input as Record<string, unknown>;
  if (raw.format !== 'freellm-config' || raw.version !== 1) return null;
  if (!raw.settings || typeof raw.settings !== 'object' || Array.isArray(raw.settings)) return null;
  if (raw.secrets && typeof raw.secrets !== 'object' && !Array.isArray(raw.secrets)) return null;
  return {
    format: 'freellm-config',
    version: 1,
    exportedAt: typeof raw.exportedAt === 'string' ? raw.exportedAt : new Date().toISOString(),
    settings: raw.settings as Record<string, string>,
    secrets: Array.isArray(raw.secrets)
      ? raw.secrets.filter(
          (entry): entry is { id: string; value: string } =>
            !!entry && typeof entry === 'object' &&
            typeof (entry as { id?: unknown }).id === 'string' &&
            typeof (entry as { value?: unknown }).value === 'string'
        )
      : [],
    omittedKeys: Array.isArray(raw.omittedKeys)
      ? raw.omittedKeys.filter((key): key is string => typeof key === 'string')
      : [],
  };
}

export function importConfig(input: ConfigImportInput): ConfigImportResult {
  const bundle = parseBundle(input?.bundle);
  if (!bundle) return { ok: false, error: '不是有效的配置文件（format/version/settings 不匹配）' };

  const entries = Object.entries(bundle.settings);
  if (entries.length > MAX_ENTRIES) {
    return { ok: false, error: `配置包含过多设置项（上限 ${MAX_ENTRIES}）` };
  }

  const skippedKeys: string[] = [];
  let importedKeys = 0;

  for (const [key, value] of entries) {
    if (key.length === 0 || key.length > 200 || typeof value !== 'string') {
      skippedKeys.push(key);
      continue;
    }
    if (value.length > MAX_VALUE_LENGTH) {
      skippedKeys.push(key);
      continue;
    }
    // Only keys this product knows how to own may enter the settings table. Credentials
    // and profile-scoped data are rejected defensively: a settings row never holds a
    // secret, and profiles are managed by their own service.
    const allowed =
      EDITABLE_SETTINGS_KEYS.has(key) ||
      EXTRA_CONFIG_KEYS.includes(key) ||
      key.startsWith('provider-enabled:') ||
      key.startsWith('provider-baseurl:') ||
      key.startsWith('provider-settings:') ||
      key.startsWith('provider-quota:');
    if (!allowed) {
      skippedKeys.push(key);
      continue;
    }
    try {
      writeSetting(key, value);
      importedKeys += 1;
    } catch {
      skippedKeys.push(key);
    }
  }

  let restoredSecrets = 0;
  if (input?.includeSecrets === true) {
    for (const secret of bundle.secrets) {
      if (secret.id.length === 0 || secret.id.length > 200 || secret.value.length > MAX_VALUE_LENGTH) {
        skippedKeys.push(secret.id);
        continue;
      }
      try {
        getCredentialStore().store(secret.id, secret.value);
        restoredSecrets += 1;
      } catch {
        skippedKeys.push(secret.id);
      }
    }
  }

  return { ok: true, importedKeys, restoredSecrets, skippedKeys: [...new Set(skippedKeys)].sort() };
}

/** Masked inventory of stored secrets, so the backup UI can show what it will carry. */
export function listConfigSecrets(): Array<{ id: string; masked: string }> {
  const store = getCredentialStore();
  return collectSecretIds()
    .sort()
    .map((id) => {
      const canonicalProvider =
        id.endsWith('-key') ? id.slice(0, -'-key'.length) : null;
      return {
        id,
        masked: `${canonicalProvider ?? id}: ••••••••••••`,
      };
    });
}
