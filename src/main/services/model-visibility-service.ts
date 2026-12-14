import { readSetting, writeSetting } from '../../core/settings/settings-store.js';
import { parseModelVisibility } from '../gateway/model-visibility.js';
import type { ModelVisibilityActionResult, ModelVisibilityView } from '../../shared/types/observability.js';

/**
 * Model visibility admin operations.
 *
 * The gateway already honours `model_visibility` (hidden ids are dropped from
 * `/v1/models`, aliases map a real id to a public client-facing name). These thin
 * helpers give the admin API and the IPC handlers one shared contract for reading
 * and writing that setting, so the UI never edits raw JSON directly.
 */

export function getModelVisibility(): ModelVisibilityView {
  return parseModelVisibility(readSetting('model_visibility'));
}

export function saveModelVisibility(input: {
  hidden?: unknown;
  aliases?: unknown;
}): ModelVisibilityActionResult {
  try {
    if (input.hidden !== undefined) {
      if (!Array.isArray(input.hidden) || input.hidden.some((entry) => typeof entry !== 'string' || !entry.trim())) {
        return { ok: false, error: '隐藏列表无效：应为非空模型 ID 字符串数组' };
      }
    }
    // Re-validate through the same parser the gateway uses; a duplicate alias target
    // (two public ids resolving to one real model) throws here and is reported to the UI.
    const config = parseModelVisibility(JSON.stringify({ hidden: input.hidden, aliases: input.aliases }));
    writeSetting('model_visibility', JSON.stringify(config));
    return { ok: true, visibility: config };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : '模型可见性保存失败' };
  }
}
