import { contextBridge, ipcRenderer } from 'electron';
// Type-only: the channel contract is compile-time, so a typo in a channel name is a
// build error and the sandboxed preload keeps a single runtime dependency (electron).
import type { IpcChannel } from '../shared/ipc-channels.js';

function invoke(channel: IpcChannel, ...args: unknown[]): Promise<unknown> {
  return ipcRenderer.invoke(channel, ...args);
}

const api = {
  providers: {
    list: () => invoke('providers:list'),
    get: (providerId: string) => invoke('providers:get', providerId),
    test: (providerId: string) => invoke('providers:test', providerId),
    setCredential: (providerId: string, credential: string) =>
      invoke('providers:set-credential', providerId, credential),
    revealCredential: (providerId: string, index?: number) =>
      invoke('providers:reveal-credential', providerId, index ?? 0),
    listCredentials: (providerId: string) => invoke('providers:list-credentials', providerId),
    addCredential: (providerId: string, credential: string) =>
      invoke('providers:add-credential', providerId, credential),
    removeCredentialSlot: (providerId: string, index: number) =>
      invoke('providers:remove-credential-slot', providerId, index),
    removeCredential: (providerId: string) => invoke('providers:remove-credential', providerId),
    toggle: (providerId: string, enabled: boolean) => invoke('providers:toggle', providerId, enabled),
    updateBaseUrl: (providerId: string, baseUrl: string) =>
      invoke('providers:update-baseurl', providerId, baseUrl),
    updateConfig: (providerId: string, input: { baseUrl?: string; settings?: Record<string, string> }) =>
      invoke('providers:update-config', providerId, input),
    setQuota: (providerId: string, quota: { maxRequestsPerDay?: number; maxTokensPerDay?: number }) =>
      invoke('providers:set-quota', providerId, quota),
    discoverModels: (providerId: string) => invoke('providers:discover-models', providerId),
    getModels: (providerId: string) => invoke('providers:get-models', providerId),
    createCustom: (input: {
      name: string;
      baseUrl: string;
      apiKey?: string;
      authType?: 'api-key' | 'oauth';
      oauth?: Record<string, unknown>;
    }) => invoke('providers:create-custom', input),
    deleteCustom: (providerId: string) => invoke('providers:delete-custom', providerId),
    configureOAuth: (
      providerId: string,
      input: {
        authorizationUrl: string;
        tokenUrl: string;
        clientId: string;
        clientSecret?: string;
        scopes?: string;
        usePkce?: boolean;
      }
    ) => invoke('providers:configure-oauth', providerId, input),
    importPack: (pack: unknown) => invoke('providers:import-pack', pack),
  },

  models: {
    list: () => invoke('models:list'),
    get: (providerId: string, modelId: string) => invoke('models:get', providerId, modelId),
    discover: () => invoke('models:discover'),
    refresh: () => invoke('models:refresh'),
    visibilityGet: () => invoke('models:visibility-get'),
    visibilitySet: (input: { hidden?: string[]; aliases?: Record<string, string> }) =>
      invoke('models:visibility-set', input),
  },

  scheduler: {
    status: () => invoke('scheduler:status'),
    resetCircuit: (providerId: string) => invoke('scheduler:reset-circuit', providerId),
    resetAllCircuits: () => invoke('scheduler:reset-all-circuits'),
    probeNow: () => invoke('scheduler:probe-now'),
  },

  settings: {
    get: (key: string) => invoke('settings:get', key),
    set: (key: string, value: string) => invoke('settings:set', key, value),
    getAll: () => invoke('settings:get-all'),
  },

  config: {
    export: (includeSecrets?: boolean) => invoke('config:export', { includeSecrets }),
    import: (input: { bundle?: unknown; includeSecrets?: boolean }) =>
      invoke('config:import', input),
    secrets: () => invoke('config:secrets'),
  },

  usage: {
    dashboard: (profileId?: string) => invoke('usage:dashboard', profileId),
    cacheStats: () => invoke('usage:cache-stats'),
    providerStats: (providerId: string, profileId?: string) =>
      invoke('usage:provider-stats', providerId, profileId),
    dailyStats: (days?: number, profileId?: string) => invoke('usage:daily-stats', days, profileId),
    recentCalls: (limit?: number) => invoke('usage:recent-calls', limit),
    costSummary: (days?: number, profileId?: string) =>
      invoke('usage:cost-summary', days, profileId),
    quotaUsage: (profileId?: string) => invoke('usage:quota-usage', profileId),
    dailyByProvider: (days?: number, profileId?: string) =>
      invoke('usage:daily-by-provider', days, profileId),
    auditList: (query?: Record<string, unknown>) => invoke('usage:audit-list', query),
    auditDetail: (requestId: string) => invoke('usage:audit-detail', requestId),
    auditReplay: (input: {
      requestId: string;
      message: string;
      model?: string;
      maxTokens?: number;
      temperature?: number;
      stream?: boolean;
    }) => invoke('usage:audit-replay', input),
    auditSummary: (days?: number, profileId?: string) => invoke('usage:audit-summary', days, profileId),
    routingFunnel: (days?: number, profileId?: string) =>
      invoke('usage:routing-funnel', days, profileId),
    latencyTrends: (days?: number, granularity?: 'day' | 'hour') =>
      invoke('usage:latency-trends', days, granularity),
    exportLogs: (input?: { format?: 'csv' | 'jsonl'; profileId?: string; limit?: number }) =>
      invoke('usage:export-logs', input),
    wipeData: (input?: { profileId?: string }) => invoke('usage:wipe-data', input),
  },

  profiles: {
    list: () => invoke('profiles:list'),
    active: () => invoke('profiles:active'),
    get: (profileId: string) => invoke('profiles:get', profileId),
    create: (input: { name: string; description?: string; copyFrom?: string }) =>
      invoke('profiles:create', input),
    update: (profileId: string, patch: { name?: string; description?: string }) =>
      invoke('profiles:update', profileId, patch),
    remove: (profileId: string) => invoke('profiles:delete', profileId),
    switch: (profileId: string) => invoke('profiles:switch', profileId),
    duplicate: (from: string, to: string) => invoke('profiles:duplicate', from, to),
    resetPool: (profileId: string) => invoke('profiles:reset-pool', profileId),
    exportProfile: (profileId: string) => invoke('profiles:export', profileId),
    importProfile: (input: { bundle?: unknown; name?: string; activate?: boolean }) =>
      invoke('profiles:import', input),
  },

  routing: {
    list: () => invoke('routing:list'),
    create: (input: { name: string; mode: string; members: string[] }) =>
      invoke('routing:create', input),
    update: (name: string, patch: { mode?: string; members?: string[] }) =>
      invoke('routing:update', name, patch),
    remove: (name: string) => invoke('routing:delete', name),
  },

  oauth: {
    start: (providerId: string) => invoke('oauth:start', providerId),
    status: (state: string) => invoke('oauth:status', state),
    cancel: (state: string) => invoke('oauth:cancel', state),
    refresh: (providerId: string) => invoke('oauth:refresh', providerId),
    unlink: (providerId: string) => invoke('oauth:unlink', providerId),
  },

  update: {
    check: () => invoke('update:check'),
    download: () => invoke('update:download'),
    install: () => invoke('update:install'),
    getState: () => invoke('update:getState'),
    setEnabled: (input: { enabled?: boolean; autoDownload?: boolean }) =>
      invoke('update:setEnabled', input),
  },

  gateway: {
    status: () => invoke('gateway:getStatus'),
    getToken: () => invoke('gateway:getToken'),
    generateToken: () => invoke('gateway:generateToken'),
    updateConfig: (config: { host?: string; port?: number; authEnabled?: boolean }) =>
      invoke('gateway:updateConfig', config),
  },

  playground: {
    chat: (input: {
      history: Array<{ role: 'user' | 'assistant'; content: string }>;
      message: string;
      dialect: 'chat' | 'anthropic' | 'responses';
      model?: string;
      maxTokens?: number;
      temperature?: number;
      stream?: boolean;
    }) => invoke('playground:chat', input),
  },

  app: {
    version: () => invoke('app:version'),
    dataPath: () => invoke('app:data-path'),
  },
};

contextBridge.exposeInMainWorld('freellm', api);

export type FreeLLMApi = typeof api;
