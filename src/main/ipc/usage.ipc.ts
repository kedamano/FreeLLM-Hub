import { registerIpcHandler } from './handle.js';
import * as usageService from '../services/usage-service.js';
import { replayRequest } from '../services/audit-replay.js';
import type { GatewayManager } from '../gateway/gateway-manager.js';
import type { AuditReplayInput, AuditReplayResult } from '../../shared/types/observability.js';
import { normalizeAuditQuery } from '../../usage/audit-query.js';
import { exportCallLogs, wipeUserData, type ExportFormat } from '../../usage/data-governance.js';
import { getActiveProfileId } from '../../core/settings/profile-store.js';

/**
 * Replay a recorded request against the local gateway. The renderer never holds the
 * gateway token: this handler builds the loopback target in the main process.
 */
export async function replayAuditRequest(
  gateway: Pick<GatewayManager, 'getGatewayUrl' | 'getToken' | 'getStatus'>,
  input: AuditReplayInput
): Promise<AuditReplayResult> {
  const detail = usageService.auditDetail(String(input?.requestId ?? ''));
  if (!detail) {
    return {
      ok: false,
      status: 0,
      model: null,
      content: '',
      reasoningContent: '',
      usage: null,
      durationMs: 0,
      error: '找不到该请求的审计记录',
    };
  }

  const url = gateway.getGatewayUrl();
  if (!url || !gateway.getStatus().running) {
    return {
      ok: false,
      status: 0,
      model: null,
      content: '',
      reasoningContent: '',
      usage: null,
      durationMs: 0,
      error: '网关未运行，无法重放',
    };
  }

  const { request } = detail;
  return replayRequest(
    { url, token: gateway.getToken() },
    {
      requestedModel: request.requestedModel,
      route: request.route,
      stream: request.stream,
      params: request.params,
    },
    input
  );
}

export function registerUsageIpc(gateway: GatewayManager): void {
  registerIpcHandler('usage:dashboard', async (_e, profileId?: string) =>
    usageService.usageDashboard(profileId)
  );
  registerIpcHandler('usage:cache-stats', async () => gateway.getResponseCacheStats());
  registerIpcHandler('usage:provider-stats', async (_e, providerId: string, profileId?: string) =>
    usageService.usageProviderStats(providerId, profileId)
  );
  registerIpcHandler('usage:daily-stats', async (_e, days?: number, profileId?: string) =>
    usageService.usageDailyStats(days, profileId)
  );
  registerIpcHandler('usage:recent-calls', async (_e, limit?: number) =>
    usageService.usageRecentCalls(limit)
  );
  registerIpcHandler('usage:cost-summary', async (_e, days?: number, profileId?: string) =>
    usageService.usageCostSummary(days, profileId)
  );
  registerIpcHandler('usage:quota-usage', async (_e, profileId?: string) =>
    usageService.usageQuotaUsage(profileId)
  );
  registerIpcHandler('usage:daily-by-provider', async (_e, days?: number, profileId?: string) =>
    usageService.usageDailyByProvider(days, profileId)
  );
  registerIpcHandler('usage:audit-list', async (_e, query?: unknown) =>
    usageService.auditList(normalizeAuditQuery(query))
  );
  registerIpcHandler('usage:audit-detail', async (_e, requestId?: string) =>
    usageService.auditDetail(requestId ?? '')
  );
  registerIpcHandler('usage:audit-replay', async (_e, input?: unknown) =>
    replayAuditRequest(gateway, (input ?? {}) as AuditReplayInput)
  );
  registerIpcHandler('usage:audit-summary', async (_e, days?: number, profileId?: string) =>
    usageService.auditSummary(days, profileId)
  );
  registerIpcHandler('usage:routing-funnel', async (_e, days?: number, profileId?: string) =>
    usageService.auditRoutingFunnel(days, profileId)
  );
  registerIpcHandler(
    'usage:latency-trends',
    async (_e, days?: number, granularity?: 'day' | 'hour') =>
      usageService.auditLatencyTrends(days, granularity)
  );
  registerIpcHandler('usage:export-logs', async (_e, input?: unknown) => {
    const raw = (input ?? {}) as Record<string, unknown>;
    const format: ExportFormat = raw.format === 'jsonl' ? 'jsonl' : 'csv';
    const profileId =
      typeof raw.profileId === 'string' && raw.profileId.trim() ? raw.profileId.trim() : getActiveProfileId();
    const limit = Number(raw.limit);
    return {
      format,
      profileId,
      content: exportCallLogs({ profileId, format, limit: Number.isFinite(limit) ? limit : undefined }),
    };
  });
  registerIpcHandler('usage:wipe-data', async (_e, input?: unknown) => {
    const raw = (input ?? {}) as Record<string, unknown>;
    const profileId = typeof raw.profileId === 'string' && raw.profileId.trim() ? raw.profileId.trim() : undefined;
    return wipeUserData(profileId);
  });
}
