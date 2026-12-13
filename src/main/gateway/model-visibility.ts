export interface ModelVisibilityConfig {
  /** Provider/model ids removed from discovery and alias resolution. */
  hidden: string[];
  /** Real provider/model id -> public client-facing model name. */
  aliases: Record<string, string>;
}

function asStringArray(value: unknown, field: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string' || !entry.trim())) {
    throw new Error(`Invalid model visibility ${field}: expected a non-empty string array`);
  }
  return value.map((entry) => String(entry).trim());
}

function asAliasRecord(value: unknown): Record<string, string> {
  if (value === undefined) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Invalid model visibility aliases: expected an object');
  }
  const result: Record<string, string> = {};
  const publicIds = new Set<string>();
  for (const [publicId, target] of Object.entries(value as Record<string, unknown>)) {
    if (!publicId.trim() || typeof target !== 'string' || !target.trim()) {
      throw new Error('Invalid model visibility aliases: expected non-empty model ids');
    }
    const alias = target.trim();
    if (publicIds.has(alias)) throw new Error(`Duplicate model alias: ${alias}`);
    publicIds.add(alias);
    result[publicId.trim()] = alias;
  }
  return result;
}

/** Settings are strings; invalid JSON degrades to "show everything" rather than breaking discovery. */
export function parseModelVisibility(raw: string | null | undefined): ModelVisibilityConfig {
  if (!raw?.trim()) return { hidden: [], aliases: {} };
  try {
    const parsed = JSON.parse(raw) as { hidden?: unknown; aliases?: unknown };
    return {
      hidden: asStringArray(parsed.hidden, 'hidden list'),
      aliases: asAliasRecord(parsed.aliases),
    };
  } catch (err) {
    if (err instanceof Error && /alias/i.test(err.message)) throw err;
    return { hidden: [], aliases: {} };
  }
}

export function filterModelVisibility<T extends { id: string }>(
  models: T[],
  config: ModelVisibilityConfig
): T[] {
  const hidden = new Set(config.hidden);
  const aliasesByTarget = new Map(Object.entries(config.aliases));
  return models
    .filter((model) => !hidden.has(model.id))
    .map((model) => (aliasesByTarget.has(model.id) ? { ...model, id: aliasesByTarget.get(model.id)! } : model));
}

export function resolveModelAlias(modelId: string, config: ModelVisibilityConfig): string {
  for (const [realId, alias] of Object.entries(config.aliases)) {
    if (alias === modelId) return realId;
  }
  return modelId;
}
