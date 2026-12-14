import { registerIpcHandler } from './handle.js';
import * as modelService from '../services/model-service.js';
import * as modelVisibilityService from '../services/model-visibility-service.js';

export function registerModelsIpc(): void {
  registerIpcHandler('models:list', async () => modelService.collectModels());
  registerIpcHandler('models:get', async (_e, providerId: string, modelId: string) =>
    modelService.getModel(providerId, modelId)
  );
  registerIpcHandler('models:discover', async () => modelService.discoverAllModels());
  registerIpcHandler('models:refresh', async () => modelService.collectModels());
  registerIpcHandler('models:visibility-get', async () => modelVisibilityService.getModelVisibility());
  registerIpcHandler('models:visibility-set', async (_e, input?: unknown) =>
    modelVisibilityService.saveModelVisibility((input ?? {}) as Record<string, unknown>)
  );
}
