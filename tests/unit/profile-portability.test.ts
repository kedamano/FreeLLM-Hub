import { describe, it, expect, beforeEach, vi } from 'vitest';
import { openTestDatabase, type TestDatabase } from '../helpers/sqlite';
import { runMigrations } from '../../src/core/database/migrations';

const holder = vi.hoisted(() => ({ db: null as unknown as TestDatabase }));

vi.mock('../../src/core/database/database', () => ({
  getDatabase: () => holder.db,
}));

import {
  DEFAULT_PROFILE_ID,
  ensureProfilesSeeded,
  getActiveProfileId,
  invalidateActiveProfileCache,
  profileKeyStore,
} from '../../src/core/settings/profile-store';
import {
  exportProfile,
  importProfile,
  scrubProfileSettingValue,
} from '../../src/main/services/profile-service';

beforeEach(async () => {
  holder.db = (await openTestDatabase()).db;
  holder.db.pragma('foreign_keys = ON');
  runMigrations(holder.db as never);
  invalidateActiveProfileCache();
  ensureProfilesSeeded();
});

describe('profile portability', () => {
  it('exports only pool configuration without credentials', () => {
    const store = profileKeyStore(DEFAULT_PROFILE_ID);
    store.set('provider-enabled:groq', 'true');
    store.set('provider-baseurl:groq', 'https://user:secret@api.groq.com/v1');
    store.set('provider-settings:groq', JSON.stringify({ apiKey: 'sk-live', model: 'llama' }));

    const result = exportProfile(DEFAULT_PROFILE_ID);
    expect(result.ok).toBe(true);
    const bundle = result.bundle!;
    expect(bundle.format).toBe('freellm-profile');
    expect(bundle.settings['provider-enabled:groq']).toBe('true');
    expect(bundle.settings['provider-baseurl:groq']).toBe('https://api.groq.com/v1');
    const groqSettings = JSON.parse(bundle.settings['provider-settings:groq']);
    expect(groqSettings.apiKey).toBeUndefined();
    expect(groqSettings.model).toBe('llama');
    expect(bundle.omittedKeys).toContain('provider-settings:groq');

    const serialised = JSON.stringify(bundle);
    expect(serialised).not.toContain('sk-live');
    expect(serialised).not.toContain('secret@');
  });

  it('round-trips an exported bundle into a new profile', () => {
    const store = profileKeyStore(DEFAULT_PROFILE_ID);
    store.set('provider-enabled:groq', 'true');
    store.set('provider-quota:groq:maxRequestsPerDay', '120');

    const exported = exportProfile(DEFAULT_PROFILE_ID)!.bundle!;
    const imported = importProfile({ bundle: exported, name: '团队项目' });

    expect(imported.ok).toBe(true);
    expect(imported.profile?.name).toBe('团队项目');
    expect(imported.importedKeys).toBe(2);
    const target = profileKeyStore(imported.profile!.id);
    expect(target.get('provider-enabled:groq')).toBe('true');
    expect(target.get('provider-quota:groq:maxRequestsPerDay')).toBe('120');
  });

  it('skips global keys and re-scrubs secret fields on import', () => {
    const bundle = {
      format: 'freellm-profile',
      version: 1,
      exportedAt: '2026-01-01T00:00:00.000Z',
      profile: { name: '外来档', description: null },
      settings: {
        'provider-enabled:groq': 'true',
        'apiKey': 'should-be-skipped',
        'provider-settings:openai': JSON.stringify({ clientSecret: 'nope', temperature: '0.2' }),
        'ui-theme': 'dark',
      },
      omittedKeys: [],
    };

    const result = importProfile({ bundle });
    expect(result.ok).toBe(true);
    expect(result.skippedKeys).toEqual(expect.arrayContaining(['apiKey', 'ui-theme']));
    const store = profileKeyStore(result.profile!.id);
    expect(store.get('provider-enabled:groq')).toBe('true');
    const openai = JSON.parse(store.get('provider-settings:openai') ?? '{}');
    expect(openai.clientSecret).toBeUndefined();
    expect(openai.temperature).toBe('0.2');
    expect(store.get('apiKey')).toBeNull();
    expect(store.get('ui-theme')).toBeNull();
  });

  it('activates the imported profile when asked', () => {
    const exported = exportProfile(DEFAULT_PROFILE_ID)!.bundle!;
    const before = getActiveProfileId();
    const result = importProfile({ bundle: exported, name: '工作档', activate: true });
    expect(result.ok).toBe(true);
    expect(getActiveProfileId()).toBe(result.profile!.id);
    expect(getActiveProfileId()).not.toBe(before);
  });

  it('rejects malformed bundles and huge or invalid settings', () => {
    expect(importProfile({ bundle: { nope: true } }).ok).toBe(false);
    expect(importProfile({ bundle: 'not json' }).ok).toBe(false);
    expect(importProfile({ bundle: { format: 'freellm-profile', version: 99, settings: {} } }).ok).toBe(false);

    const tooMany = {
      format: 'freellm-profile',
      version: 1,
      profile: { name: '巨大' },
      settings: Object.fromEntries(Array.from({ length: 201 }, (_, i) => [`provider-enabled:p${i}`, 'true'])),
    };
    const big = importProfile({ bundle: tooMany });
    expect(big.ok).toBe(false);

    const badValue = {
      format: 'freellm-profile',
      version: 1,
      profile: { name: '坏值' },
      settings: { 'provider-enabled:groq': 42 },
    };
    const bad = importProfile({ bundle: badValue });
    expect(bad.ok).toBe(true);
    expect(bad.skippedKeys).toContain('provider-enabled:groq');
  });

  it('deduplicates imported names', () => {
    const exported = exportProfile(DEFAULT_PROFILE_ID)!.bundle!;
    const first = importProfile({ bundle: exported, name: '项目甲' });
    const second = importProfile({ bundle: exported, name: '项目甲' });
    expect(first.ok && second.ok).toBe(true);
    expect(second.profile?.name).not.toBe('项目甲');
    expect(second.profile?.name).toContain('项目甲');
  });

  it('strips URL credentials in scrubProfileSettingValue', () => {
    const plain = scrubProfileSettingValue('https://user:pass@host/v1');
    expect(plain.value).toBe('https://host/v1');
    expect(plain.changed).toBe(true);

    const json = scrubProfileSettingValue(JSON.stringify({ url: 'https://a:b@host', nested: [{ password: 'x' }] }));
    const parsed = JSON.parse(json.value);
    expect(parsed.url).toBe('https://host');
    expect(parsed.nested[0].password).toBeUndefined();
  });
});
