import { describe, it, expect } from 'vitest';
import {
  filterModelVisibility,
  parseModelVisibility,
  resolveModelAlias,
} from '../../src/main/gateway/model-visibility.js';

describe('model visibility', () => {
  it('parses a JSON visibility config', () => {
    const config = parseModelVisibility(
      '{"hidden":["groq/llama-3.3-70b"],"aliases":{"groq/llama-3.3-70b":"fast-llama"}}'
    );
    expect(config.hidden).toEqual(['groq/llama-3.3-70b']);
    expect(config.aliases).toEqual({ 'groq/llama-3.3-70b': 'fast-llama' });
  });

  it('returns an empty config when unset or invalid', () => {
    expect(parseModelVisibility(null)).toEqual({ hidden: [], aliases: {} });
    expect(parseModelVisibility('not-json')).toEqual({ hidden: [], aliases: {} });
  });

  it('hides configured models and renames the rest through aliases', () => {
    const config = { hidden: ['a/secret'], aliases: { 'b/model': 'b/renamed' } };
    const list = [
      { id: 'a/secret', object: 'model' },
      { id: 'b/model', object: 'model' },
      { id: 'c/plain', object: 'model' },
    ];

    expect(filterModelVisibility(list, config)).toEqual([
      { id: 'b/renamed', object: 'model' },
      { id: 'c/plain', object: 'model' },
    ]);
  });

  it('resolves an alias back to the real model id', () => {
    const config = { hidden: [], aliases: { 'groq/llama': 'fast-llama' } };
    expect(resolveModelAlias('fast-llama', config)).toBe('groq/llama');
    expect(resolveModelAlias('unknown', config)).toBe('unknown');
  });

  it('rejects a duplicate alias target', () => {
    expect(() =>
      parseModelVisibility('{"hidden":[],"aliases":{"a":"x","b":"x"}}')
    ).toThrow(/alias/);
  });
});
