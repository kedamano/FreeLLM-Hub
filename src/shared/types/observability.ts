import type { ModelPricingType, ProviderId, TaskType } from './index.js';

/**
 * Contracts shared by the gateway audit trail, the cost/quota panel and the
 * configuration-profile UI.
 *
 * These live in `src/shared` because the renderer is only allowed to import from
 * `src/renderer` and `src/shared`; the main-process modules implement them and the
 * preload/HTTP bridges transport them, so a UI field and a SQL column can never drift
 * apart silently behind an `unknown`.
 */

export const AUDIT_STATUSES = [
  'in_progress',
  'success',
  'error',
  'rate_limited',
  'quota_exceeded',
  'rejected',
  'timeout',
  'aborted',
] as const;

export type AuditStatus = (typeof AUDIT_STATUSES)[number];

export const AUDIT_EVENT_TYPES = [
  'request.received',
  'request.rejected',
  'dispatch.start',
  'candidate.skipped',
  'candidate.selected',
  'attempt.start',
  'attempt.success',
  'attempt.failed',
  'response.head',
  'stream.first_token',
  'stream.completed',
  'stream.failed',
  'client.disconnected',
  'request.completed',
  'request.failed',
  'credential.rotated',
  'credential.refreshed',
  // Prompt rewriting applied by the gateway before dispatch: secret masking and
  // tool-output compression. Counts only — never the secrets themselves.
  'request.transformed',
  'response.cache_hit',
] as const;

export type AuditEventType = (typeof AUDIT_EVENT_TYPES)[number];

export interface RequestAuditRecord {
  requestId: string;
  profileId: string;
  startedAt: string;
  finishedAt: string | null;
  durationMs: number;
  route: string;
  method: string;
  stream: boolean;
  requestedModel: string | null;
  taskType: string | null;
  status: AuditStatus;
  statusCode: number | null;
  providerId: string | null;
  modelId: string | null;
  attempts: number;
  promptTokens: number;
  completionTokens: number;
  cachedPromptTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  timeToFirstTokenMs: number | null;
  errorCode: string | null;
  errorMessage: string | null;
  costUsd: number;
  savedCostUsd: number;
  params: Record<string, unknown> | null;
  clientAddress: string | null;
}

export interface RequestAuditEvent {
  seq: number;
  at: string;
  event: string;
  providerId: string | null;
  modelId: string | null;
  attempt: number | null;
  status: string | null;
  statusCode: number | null;
  reason: string | null;
  durationMs: number | null;
  detail: unknown;
}

export interface AuditQuery {
  limit?: number;
  offset?: number;
  status?: AuditStatus;
  providerId?: ProviderId;
  modelId?: string;
  requestId?: string;
  profileId?: string;
  from?: string;
  to?: string;
  failuresOnly?: boolean;
  search?: string;
}

export interface AuditListResult {
  total: number;
  items: RequestAuditRecord[];
}

export interface AuditDetailResult {
  request: RequestAuditRecord;
  events: RequestAuditEvent[];
}

/** Parameters the audit trail records (never the messages) and a replay reuses as defaults. */
export interface AuditReplayInput {
  requestId: string;
  message: string;
  model?: string;
  maxTokens?: number;
  temperature?: number;
  stream?: boolean;
}

export interface AuditReplayUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cachedPromptTokens?: number;
  reasoningTokens?: number;
}

export interface AuditReplayResult {
  ok: boolean;
  status: number;
  model: string | null;
  content: string;
  reasoningContent: string;
  usage: AuditReplayUsage | null;
  durationMs: number;
  error?: string;
}

export interface AuditSummary {
  windowDays: number;
  requests: number;
  /** Requests still in flight right now (a stale one means a crash mid-request). */
  inFlight: number;
  successRate: number;
  failureRate: number;
  avgDurationMs: number;
  p50DurationMs: number;
  p95DurationMs: number;
  avgTimeToFirstTokenMs: number | null;
  totalTokens: number;
  costUsd: number;
  savedCostUsd: number;
  byStatus: Array<{ status: string; count: number }>;
  topErrors: Array<{ code: string; message: string; count: number }>;
  providerBreakdown: Array<{
    providerId: string;
    requests: number;
    failures: number;
    tokens: number;
    avgDurationMs: number;
    costUsd: number;
  }>;
  volumeSeries: Array<{ date: string; requests: number; failures: number; tokens: number }>;
}

/**
 * Routing decision funnel over a time window: how many candidates were
 * considered, which were skipped (and why), which were selected, and how
 * the requests ultimately resolved. Lets the console show where routing
 * pressure builds up without replaying every audit record.
 */
export interface RoutingFunnelSummary {
  windowDays: number;
  profileId: string;
  /** Total requests received in the window. */
  requests: number;
  /** Requests that completed successfully. */
  completed: number;
  /** Requests that failed (any non-success settled status). */
  failed: number;
  /** Candidates that were skipped during routing, grouped by reason. */
  skippedByReason: Array<{ reason: string; count: number }>;
  /** Ordered funnel stages with their counts, largest stage first. */
  funnel: Array<{ stage: string; count: number }>;
}

/**
 * Latency and success-rate trends bucketed by day or hour. Lets the console
 * show whether routing quality or speed is drifting over the selected window.
 */
export interface LatencyTrendSummary {
  windowDays: number;
  granularity: 'day' | 'hour';
  points: Array<{
    bucket: string;
    requests: number;
    successRate: number;
    p50Ms: number;
    p95Ms: number;
    avgTTFTMs: number | null;
  }>;
}

export interface CostSeriesPoint {
  date: string;
  requests: number;
  tokens: number;
  costUsd: number;
  savedCostUsd: number;
}

export interface CostSummary {
  windowDays: number;
  profileId: string;
  requests: number;
  successfulRequests: number;
  tokens: number;
  promptTokens: number;
  completionTokens: number;
  cachedPromptTokens: number;
  reasoningTokens: number;
  costUsd: number;
  referenceCostUsd: number;
  savedCostUsd: number;
  savedRate: number;
  currency: string;
  byProvider: Array<{
    providerId: ProviderId;
    requests: number;
    tokens: number;
    costUsd: number;
    savedCostUsd: number;
    share: number;
  }>;
  byModel: Array<{
    providerId: ProviderId;
    modelId: string;
    requests: number;
    tokens: number;
    costUsd: number;
    savedCostUsd: number;
    pricingType: ModelPricingType | null;
  }>;
  byTaskType: Array<{ taskType: string; requests: number; tokens: number; costUsd: number }>;
  series: CostSeriesPoint[];
}

/** Live response-cache counters reported by the gateway. */
export interface ResponseCacheStats {
  entries: number;
  hits: number;
  misses: number;
}

export interface ProviderQuotaUsage {
  providerId: ProviderId;
  profileId: string;
  limitRequests: number | null;
  limitTokens: number | null;
  usedRequests: number;
  usedTokens: number;
  remainingRequests: number | null;
  remainingTokens: number | null;
  requestUsageRate: number | null;
  tokenUsageRate: number | null;
  periodStart: string | null;
  periodEnd: string | null;
  todayCostUsd: number;
  todaySavedUsd: number;
  unbounded: boolean;
}

export interface ProviderDailyPoint {
  date: string;
  providerId: ProviderId;
  requests: number;
  tokens: number;
  costUsd: number;
}

export interface CallLogEntry {
  id: string;
  requestId: string;
  timestamp: string;
  providerId: ProviderId;
  modelId: string;
  taskType?: TaskType;
  status: 'success' | 'error' | 'timeout' | 'rate_limited';
  durationMs: number;
  promptTokens: number;
  completionTokens: number;
  errorMessage?: string;
  totalTokens?: number;
  profileId?: string;
  statusCode?: number;
  stream?: boolean;
  attempt?: number;
  costUsd?: number;
  savedCostUsd?: number;
}

export interface ProfileStats {
  profileId: string;
  enabledProviders: number;
  quotaConfigured: number;
  requests: number;
  tokens: number;
  costUsd: number;
  savedCostUsd: number;
}

export interface Profile {
  id: string;
  name: string;
  description: string | null;
  isDefault: boolean;
  isActive: boolean;
  metadata: Record<string, unknown> | null;
  createdAt: string;
  updatedAt: string;
}

export interface ProfileView extends Profile {
  stats: ProfileStats;
}

export interface ProfileActionResult {
  ok: boolean;
  error?: string;
  profile?: ProfileView;
  applied?: {
    profileId: string;
    enabledProviders: number;
    quotaProviders: number;
    restoredUsageBuckets: number;
    warnings: string[];
  };
}

/**
 * Portable profile bundle. Only the profile-scoped pool configuration is carried —
 * credentials live in the global encrypted store and are never part of a share package.
 * Fields whose names look secret (`clientSecret`, `apiKey`, …) are dropped on export and
 * on import, so a hand-edited file cannot smuggle a plaintext key into the settings table.
 */
export interface ProfileExportBundle {
  format: 'freellm-profile';
  version: 1;
  exportedAt: string;
  profile: {
    name: string;
    description: string | null;
  };
  settings: Record<string, string>;
  /** Keys that were present on the source profile but intentionally left out of the bundle. */
  omittedKeys: string[];
}

export interface ProfileExportResult {
  ok: boolean;
  error?: string;
  bundle?: ProfileExportBundle;
}

export interface ProfileImportInput {
  bundle?: unknown;
  name?: string;
  activate?: boolean;
}

export interface ProfileImportResult {
  ok: boolean;
  error?: string;
  profile?: ProfileView;
  importedKeys?: number;
  skippedKeys?: string[];
}

/**
 * Whole-configuration bundle for backup and sharing.
 *
 * Two flavours of entry live side by side: `settings` are plain (non-secret)
 * configuration rows, while `secrets` are entries whose values were pulled from the
 * encrypted credential store. Secrets are never included in a shareable export — only
 * in a local backup where `includeSecrets` was explicitly requested.
 */
export interface ConfigExportBundle {
  format: 'freellm-config';
  version: 1;
  exportedAt: string;
  settings: Record<string, string>;
  secrets: Array<{ id: string; value: string }>;
  omittedKeys: string[];
}

export interface ConfigExportResult {
  ok: boolean;
  error?: string;
  bundle?: ConfigExportBundle;
}

export interface ConfigImportInput {
  bundle?: unknown;
  /** When true (and the bundle carries secrets), restore them into the encrypted store. */
  includeSecrets?: boolean;
}

export interface ConfigImportResult {
  ok: boolean;
  error?: string;
  importedKeys?: number;
  restoredSecrets?: number;
  skippedKeys?: string[];
}

/**
 * A Magpie-style routing group as shown in the console: name, selection mode and members.
 * `proxy` is the group's optional outbound proxy (lane exit); it is stored on-machine only.
 */
export interface RoutingGroupView {
  name: string;
  mode: string;
  members: string[];
  proxy?: string;
}

/** Result of creating or updating a routing group. */
export interface RoutingActionResult {
  ok: boolean;
  error?: string;
  group?: RoutingGroupView;
}

/** A discovered model as surfaced to the admin visibility manager. */
export interface ModelVisibilityItem {
  /** Real provider/model id, even when the client sees an alias. */
  id: string;
  providerId: string;
  providerName?: string;
  displayName: string;
  /** True when the model is currently hidden from `/v1/models` discovery. */
  hidden: boolean;
  /** Public client-facing alias, when this model is aliased. */
  alias?: string;
}

/** The persisted model-visibility configuration as managed from the UI. */
export interface ModelVisibilityView {
  hidden: string[];
  aliases: Record<string, string>;
}

/** Result of saving a model-visibility configuration. */
export interface ModelVisibilityActionResult {
  ok: boolean;
  error?: string;
  visibility?: ModelVisibilityView;
}

/** Application self-update state, as the updater reports it to any surface. */
export interface UpdateStateView {
  phase: 'idle' | 'checking' | 'not-available' | 'available' | 'downloading' | 'ready' | 'error' | 'unsupported';
  version: string | null;
  percent: number | null;
  error: string | null;
  currentVersion: string;
  enabled?: boolean;
  autoDownload?: boolean;
}

/** Token state as surfaced to the UI — never contains a secret value. */
export interface OAuthCredentialState {
  providerId: ProviderId;
  configured: boolean;
  kind: 'api-key' | 'oauth' | 'none';
  expiresAt: string | null;
  /** Minutes until expiry; negative once expired. */
  secondsUntilExpiry: number | null;
  refreshable: boolean;
  scope: string | null;
  tokenType: string | null;
  status: 'active' | 'expired' | 'revoked' | 'refreshing' | 'error' | 'unconfigured';
  lastRefreshedAt: string | null;
  label: string | null;
}

export interface OAuthFlowState {
  state: string;
  providerId: ProviderId;
  status: 'pending' | 'authorized' | 'failed' | 'cancelled' | 'expired';
  authorizationUrl: string | null;
  error: string | null;
  expiresAt: string;
}

/**
 * Contracts for the in-app Playground — an interactive multi-turn chat tester that sends
 * a conversation straight to the local gateway. Mirrors the shared gateway-chat engine so
 * the UI, the IPC bridge and the main-process caller all speak one shape.
 */

export type ChatDialect = 'chat' | 'anthropic' | 'responses';

export interface PlaygroundChatMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface PlaygroundChatUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cachedPromptTokens?: number;
  reasoningTokens?: number;
}

/** Input the renderer sends for one Playground turn. */
export interface PlaygroundChatInput {
  history: PlaygroundChatMessage[];
  message: string;
  dialect: ChatDialect;
  model?: string;
  maxTokens?: number;
  temperature?: number;
  stream?: boolean;
}

/** Decoded reply from the gateway, same shape as the audit replay result. */
export interface PlaygroundChatResult {
  ok: boolean;
  status: number;
  model: string | null;
  content: string;
  reasoningContent: string;
  usage: PlaygroundChatUsage | null;
  durationMs: number;
  error?: string;
}

/**
 * Scheduler health snapshot: per-provider circuit-breaker state plus the latest
 * health-probe result. Exposed so the console can show which providers are being
 * avoided (open circuit) or recently probed as unhealthy, and let the user reset
 * a tripped circuit without restarting the app.
 */
export interface SchedulerStatusSummary {
  providers: Array<{
    providerId: string;
    providerName: string;
    circuitState: 'closed' | 'open' | 'half-open';
    isEnabled: boolean;
    health: {
      ok: boolean;
      latencyMs: number;
      consecutiveFailures: number;
      checkedAt: string;
    } | null;
  }>;
}
