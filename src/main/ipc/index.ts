import type { Scheduler } from '../../scheduler/scheduler.js';
import type { WindowManager } from '../window-manager.js';
import type { GatewayManager } from '../gateway/gateway-manager.js';
import { registerProvidersIpc, applyPersistedProviderEnabled } from './providers.ipc.js';
import { registerModelsIpc } from './models.ipc.js';
import { registerSchedulerIpc } from './scheduler.ipc.js';
import { registerSettingsIpc } from './settings.ipc.js';
import { registerUsageIpc } from './usage.ipc.js';
import { registerPlaygroundIpc } from './playground.ipc.js';
import { registerProfileIpc } from './profiles.ipc.js';
import { registerRoutingIpc } from './routing.ipc.js';
import { registerOAuthIpc } from './oauth.ipc.js';
import { registerUpdateIpc } from './update.ipc.js';
import { registerAppIpc } from './app.ipc.js';

export function registerAllIpcHandlers(
  scheduler: Scheduler,
  _windowManager: WindowManager,
  gateway: GatewayManager
): void {
  applyPersistedProviderEnabled();
  registerProvidersIpc(scheduler);
  registerModelsIpc();
  registerSchedulerIpc(scheduler);
  registerSettingsIpc();
  registerUsageIpc(gateway);
  registerPlaygroundIpc(gateway);
  registerProfileIpc(scheduler);
  registerRoutingIpc(scheduler);
  registerOAuthIpc();
  registerUpdateIpc();
  registerAppIpc();
}
