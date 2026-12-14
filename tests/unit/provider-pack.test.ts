import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/core/database/database.js', () => {
  const providerRows = new Map<string, Record<string, unknown>>();
  const settings = new Map<string, string>();
  const db = {
    exec: () => undefined,
    transaction(fn: () => void) {
      return fn();
    },
    prepare(sql: string) {
      if (sql.includes('SELECT id FROM providers')) {
        return { all: () => [...providerRows.keys()].map((id) => ({ id })) };
      }
      if (sql.includes('INSERT INTO providers')) {
        return {
          run: (
            id: string,
            display_name: string,
            auth_type: string,
            base_url: string,
            is_enabled: number,
            is_built_in: number,
            credential_status: string
          ) => {
            providerRows.set(id, {
              id,
              display_name,
              auth_type,
              base_url,
              is_enabled,
              is_built_in,
              credential_status,
            });
            return { changes: 1 };
          },
        };
      }
      if (sql.includes('UPDATE providers SET base_url')) {
        return {
          run: (base_url: string, id: string) => {
            const row = providerRows.get(id);
            if (row) providerRows.set(id, { ...row, base_url });
            return { changes: row ? 1 : 0 };
          },
        };
      }
      if (sql.includes('DELETE FROM providers WHERE id = ?')) {
        return { run: (id: string) => ({ changes: providerRows.delete(id) ? 1 : 0 }) };
      }
      if (sql.includes('DELETE FROM models WHERE provider_id = ?')) {
        return { run: () => ({ changes: 0 }) };
      }
      if (sql.includes('SELECT value FROM settings WHERE key = ?')) {
        return { get: (key: string) => (settings.has(key) ? { value: settings.get(key) } : undefined) };
      }
      if (sql.includes('INSERT OR REPLACE INTO settings')) {
        return {
          run: (key: string, value: string) => {
            settings.set(key, value);
            return { changes: 1 };
          },
        };
      }
      if (sql.includes('DELETE FROM settings WHERE key = ?')) {
        return { run: (key: string) => ({ changes: settings.delete(key) ? 1 : 0 }) };
      }
      throw new Error(`Unexpected SQL in test db mock: ${sql}`);
    },
  };
  return { getDatabase: () => db as never, closeDatabase: () => undefined };
});

vi.mock('../../src/main/security/credential-store.js', () => {
  const data = new Map<string, string>();
  const store = {
    store: (id: string, value: string) => data.set(id, value),
    retrieve: (id: string) => data.get(id) ?? null,
    has: (id: string) => data.has(id),
    delete: (id: string) => data.delete(id),
    list: () => [...data.keys()],
    isAvailable: () => true,
  };
  return { getCredentialStore: () => store };
});

import { getProviderRegistry } from '../../src/core/providers/registry';
import * as providerService from '../../src/main/services/provider-service';

describe('importProviderPack', () => {
  const registry = getProviderRegistry();
  const createdIds: string[] = [];

  afterEach(() => {
    for (const id of createdIds) registry.unregister(id);
    createdIds.length = 0;
  });

  it('imports a plain array of provider descriptors', () => {
    const res = providerService.importProviderPack([
      { name: 'Alpha Relay', baseUrl: 'https://alpha.example/v1' },
      { name: 'Beta Relay', baseUrl: 'https://beta.example/v1' },
    ]);

    expect(res.success).toBe(true);
    expect(res.imported).toHaveLength(2);
    createdIds.push(...(res.imported ?? []));
    expect(registry.get('custom-alpha-relay')).toBeTruthy();
    expect(registry.get('custom-beta-relay')).toBeTruthy();
    expect(registry.get('custom-alpha-relay')!.getProviderConfig().baseUrl).toBe(
      'https://alpha.example/v1'
    );
  });

  it('accepts a { version, providers } envelope', () => {
    const res = providerService.importProviderPack({
      version: '1.0',
      providers: [{ name: 'Envelope Provider', baseUrl: 'https://env.example/v1' }],
    });

    expect(res.success).toBe(true);
    expect(res.imported).toHaveLength(1);
    createdIds.push(...(res.imported ?? []));
    expect(registry.get('custom-envelope-provider')).toBeTruthy();
  });

  it('strips apiKey and clientSecret before creating providers', () => {
    const res = providerService.importProviderPack([
      {
        name: 'No Secrets',
        baseUrl: 'https://no-secrets.example/v1',
        apiKey: 'sk-should-not-be-stored',
        clientSecret: 'client-secret-should-not-be-stored',
      },
    ]);

    expect(res.success).toBe(true);
    const id = res.imported?.[0] ?? '';
    createdIds.push(id);
    // credential status stays "unconfigured" because no secret was carried over
    expect(registry.get(id)!.getProviderConfig().credentialStatus).toBe('unconfigured');
    expect(providerService.getProviderCredential(id).credential).toBeNull();
  });

  it('rejects an empty pack', () => {
    expect(providerService.importProviderPack([]).success).toBe(false);
  });

  it('rejects a malformed pack', () => {
    expect(providerService.importProviderPack('not json').success).toBe(false);
    expect(
      providerService.importProviderPack({ version: '1.0' }).success
    ).toBe(false);
    expect(providerService.importProviderPack([{ name: 'x' }]).success).toBe(false);
  });

  it('rejects a pack exceeding the provider cap', () => {
    const items = Array.from({ length: 51 }, (_, i) => ({
      name: `P${i}`,
      baseUrl: `https://p${i}.example/v1`,
    }));
    const res = providerService.importProviderPack(items);
    expect(res.success).toBe(false);
    expect(res.error).toContain('超过上限');
  });

  it('stops at the first failing entry and reports failure', () => {
    const res = providerService.importProviderPack([
      { name: 'Good', baseUrl: 'https://good.example/v1' },
      { name: 'Bad', baseUrl: 'ftp://bad.example/v1' },
    ]);
    expect(res.success).toBe(false);
    // The first entry succeeded and was created before the failure surfaced.
    expect(registry.get('custom-good')).toBeTruthy();
    createdIds.push('custom-good');
    // The second entry was never created.
    expect(registry.get('custom-bad')).toBeUndefined();
  });
});
