import type {
  GatewayRequest,
  ProviderModel,
  ProviderConfig,
  ProviderId,
  GatewayResponse,
  GatewayUsage,
  GatewayToolCall,
  GatewayToolCallDelta,
  SchedulerDecision,
} from '../shared/types/index.js';
import type { ProviderAdapter } from '../core/providers/contracts.js';
import { RateLimiter } from './rate-limiter.js';
import { trimMessagesForContext } from './context-trimmer.js';
import { getHealthStore } from './health-store.js';
import { CircuitBreaker } from './circuit-breaker.js';
import { filterCandidates } from './candidate-filter.js';
import { rankModels, type ModelScoreContext } from './scoring.js';
import { RetryPolicy } from './retry-policy.js';
import { QuotaManager, type QuotaConfig } from './quota-manager.js';
import { getTaskRoute } from './task-router.js';
import { isRetriable, getErrorCode } from './fallback.js';
import { traceEvent, type SchedulerTrace } from './trace.js';
import { getProviderRegistry } from '../core/providers/registry.js';
import type { ChatOptions } from '../core/providers/contracts.js';
import { parseProxyUrls } from '../core/providers/openai-compatible/proxy-fetch.js';
import { AllProvidersFailedError, QuotaExceededError, RateLimitError, ModelNotFoundError } from '../shared/errors/index.js';
import { estimateTokens, estimateMessagesTokens } from '../usage/tokenizer.js';
import { computeModelCost, quoteCallCost } from '../usage/cost-model.js';
import { createHash } from 'node:crypto';
import { contentToText } from '../shared/utils/content.js';
import {
  RoutingResolver,
  isRoutingGroupModel,
  routingGroupName,
  type ResolvedRoutingMember,
} from './routing-group.js';

const MODEL_CATALOG_TTL_MS = 60000;
const PROVIDER_HEALTH_TTL_MS = 10000;

export interface SchedulerOptions {
  maxRetries?: number;
  timeoutMs?: number;
  /** Optional audit sink for routing decisions and retry attempts. */
  trace?: SchedulerTrace;
}

export interface SelectModelOptions {
  excludeProviders?: ProviderId[];
  excludeModels?: string[];
  estimatedTokens?: number;
  trace?: SchedulerTrace;
}

interface ModelCatalogEntry {
  models: ProviderModel[];
  cachedAt: number;
}

export class Scheduler {
  private rateLimiter: RateLimiter;
  private circuitBreaker: CircuitBreaker;
  private retryPolicy: RetryPolicy;
  private quotaManager: QuotaManager;
  private providerConfigs = new Map<ProviderId, ProviderConfig>();
  private modelCatalog = new Map<string, ModelCatalogEntry>();
  private providerSuccessRates = new Map<string, number>();
  private providerLatencies = new Map<string, number>();
  private healthCachedAt = 0;
  private routingResolver: RoutingResolver;

  constructor() {
    this.rateLimiter = new RateLimiter();
    this.circuitBreaker = new CircuitBreaker();
    this.retryPolicy = new RetryPolicy();
    this.quotaManager = new QuotaManager();
    this.routingResolver = new RoutingResolver({
      quotaManager: this.quotaManager,
      circuitBreaker: this.circuitBreaker,
    });
  }

  getRoutingResolver(): RoutingResolver {
    return this.routingResolver;
  }

  /**
   * Turn `group/<name>` into a concrete provider/model pin. Runs before the
   * exact-match block so the scheduler's pinning, quota, circuit and retry logic
   * all operate on a real member unchanged.
   */
  private resolveRoutingGroup(
    group: string,
    availableModels: ProviderModel[],
    estimatedTokens: number,
    sessionId: string | undefined,
    trace?: SchedulerTrace
  ): string | null {
    if (!isRoutingGroupModel(group)) return null;
    const name = routingGroupName(group);
    const resolution: ResolvedRoutingMember | null = this.routingResolver.resolve(
      name,
      availableModels,
      {
        sessionId,
        estimatedTokens,
      }
    );
    if (!resolution) return null;
    traceEvent(trace, {
      stage: 'candidate.skipped',
      providerId: resolution.providerId,
      modelId: resolution.modelId,
      reason: `routing_group:${resolution.mode}:${resolution.reason}`,
      detail: { group: name, member: resolution.member, pinned: resolution.pinned },
    });
    return resolution.member;
  }

  /**
   * Outbound proxy (lane exit) for `group/<name>`, if the group declares one. Returns an
   * empty array when the group has no exit or the stored value is unusable, in which case
   * the member providers' own proxy settings apply.
   */
  private resolveGroupProxyUrls(model: string | undefined): string[] {
    if (model === undefined || !isRoutingGroupModel(model)) return [];
    const group = this.routingResolver.getStore().get(routingGroupName(model));
    if (!group?.proxy) return [];
    try {
      return parseProxyUrls(group.proxy);
    } catch {
      return [];
    }
  }

  registerProviderConfig(config: ProviderConfig): void {
    this.providerConfigs.set(config.id, config);
  }

  forgetProvider(providerId: ProviderId): void {
    this.providerConfigs.delete(providerId);
  }

  setQuotaConfig(config: QuotaConfig): void {
    this.quotaManager.setConfig(config);
  }

  async selectModel(
    request: GatewayRequest,
    availableModels: ProviderModel[],
    options?: SelectModelOptions
  ): Promise<SchedulerDecision | null> {
    const taskType = request.taskType || 'general';
    const route = getTaskRoute(taskType);
    const excluded = options?.excludeProviders || [];
    const excludedModels = options?.excludeModels || [];
    const estimatedTokens = options?.estimatedTokens ?? this.estimateRequestTokens(request);
    const trace = options?.trace;

    let candidates = filterCandidates(availableModels, {
      taskType,
      requiredCapabilities: route.minCapabilities,
      preferFree: true,
      excludeProviders: excluded,
    });

    // Drop already-attempted provider:model pairs *before* the exact-match
    // pinning below, so a rate-limited or failed model releases the pin and
    // the retry falls back to whatever else the free pool can serve.
    if (excludedModels.length > 0) {
      candidates = candidates.filter((m) => !excludedModels.includes(`${m.providerId}:${m.id}`));
    }

    // Routing groups (`group/<name>`) resolve to a concrete member first so the
    // pinning block below — and everything downstream — sees a real provider/model.
    // The pin is kept in a local so a retry (whose excludedModels already contains
    // the failed member) re-resolves the group instead of failing on the overwritten
    // `request.model`; the original group id is left untouched for the audit trail.
    let modelPin = request.model;
    if (isRoutingGroupModel(request.model)) {
      // A conversation's first user turn is the stable key: every later turn of the same
      // chat replays it, so rotate-mode affinity keeps the thread on one member (prompt
      // caches are per-provider) instead of hopping each request.
      const firstUserMessage = request.messages.find((m) => m.role === 'user');
      const sessionId = firstUserMessage
        ? createHash('sha256').update(contentToText(firstUserMessage.content)).digest('hex').slice(0, 32)
        : request.requestId;
      const resolved = this.resolveRoutingGroup(request.model!, candidates, estimatedTokens, sessionId, trace);
      if (resolved) {
        modelPin = resolved;
      } else {
        traceEvent(trace, {
          stage: 'candidate.skipped',
          reason: 'no_routing_member',
          detail: { group: routingGroupName(request.model!) },
        });
      }
    }

    if (modelPin) {
      const requested = candidates.filter(
        (model) =>
          model.id === modelPin ||
          `${model.providerId}/${model.id}` === modelPin
      );
      if (requested.length > 0) {
        candidates = requested;
      }
    }

    if (candidates.length === 0) {
      return null;
    }

    await this.refreshProviderHealth();

    const quotaPressure = this.buildQuotaPressureMap();
    const scoreContext: ModelScoreContext = {
      taskType,
      requiredCapabilities: route.minCapabilities,
      providerSuccessRates: this.providerSuccessRates,
      providerLatencies: this.providerLatencies,
      providerProbeHealth: getHealthStore().snapshot(),
      quotaPressure,
    };

    const ranked = rankModels(candidates, scoreContext);
    const registry = getProviderRegistry();
    const throttled: Array<{ providerId: ProviderId; retryAfterMs: number }> = [];
    const quotaBlocked: ProviderId[] = [];
    let considered = 0;

    for (const { model, score } of ranked) {
      const providerId = model.providerId;

      const adapter = registry.get(providerId);
      if (!adapter) {
        traceEvent(trace, {
          stage: 'candidate.skipped',
          providerId,
          modelId: model.id,
          reason: 'no_adapter',
          score,
        });
        continue;
      }

      const liveConfig = adapter.getProviderConfig();
      const registeredConfig = this.providerConfigs.get(providerId);
      const config = registeredConfig
        ? { ...liveConfig, isEnabled: registeredConfig.isEnabled }
        : liveConfig;
      if (!config.isEnabled) {
        traceEvent(trace, {
          stage: 'candidate.skipped',
          providerId,
          modelId: model.id,
          reason: 'disabled',
          score,
        });
        continue;
      }

      if (!this.circuitBreaker.canExecute(providerId)) {
        traceEvent(trace, {
          stage: 'candidate.skipped',
          providerId,
          modelId: model.id,
          reason: 'circuit_open',
          score,
        });
        continue;
      }

      considered++;

      const rateLimitKey = `${providerId}:${model.id}`;
      // Ranking must not consume window quota: probing every candidate would
      // charge requests that were never dispatched and hide real capacity.
      if (!this.rateLimiter.check(rateLimitKey, estimatedTokens, model.rateLimits)) {
        const retryAfterMs = this.rateLimiter.getRetryAfter(rateLimitKey);
        throttled.push({ providerId, retryAfterMs });
        this.circuitBreaker.release(providerId);
        traceEvent(trace, {
          stage: 'candidate.skipped',
          providerId,
          modelId: model.id,
          reason: 'rate_limited',
          score,
          detail: { retryAfterMs },
        });
        continue;
      }

      if (!this.quotaManager.canProceed(providerId, model.id, estimatedTokens)) {
        quotaBlocked.push(providerId);
        this.circuitBreaker.release(providerId);
        traceEvent(trace, {
          stage: 'candidate.skipped',
          providerId,
          modelId: model.id,
          reason: 'quota_exceeded',
          score,
        });
        continue;
      }

      traceEvent(trace, {
        stage: 'candidate.selected',
        providerId,
        modelId: model.id,
        score,
        reason: `Selected for task '${taskType}'`,
      });

      return {
        model,
        providerId,
        providerConfig: config,
        reason: `Selected for task '${taskType}' with score ${score.toFixed(1)}`,
        score,
        estimatedCost: this.estimateCost(model, request),
      };
    }

    if (candidates.length > 0 && considered === 0) {
      traceEvent(trace, {
        stage: 'candidate.skipped',
        reason: 'no_candidates',
        detail: { ranked: ranked.length },
      });
    }

    // Every candidate that was healthy enough to be considered is rate limited:
    // that is a 429 the caller can retry, not a 502 from an upstream failure.
    if (considered > 0 && throttled.length === considered) {
      throw new RateLimitError(throttled[0].providerId, throttled[0].retryAfterMs || undefined);
    }

    if (considered > 0 && quotaBlocked.length === considered) {
      throw new QuotaExceededError(quotaBlocked[0]);
    }

    return null;
  }

  async execute(
    request: GatewayRequest,
    options?: SchedulerOptions
  ): Promise<GatewayResponse> {
    const startTime = Date.now();
    const maxRetries = options?.maxRetries ?? this.retryPolicy.getMaxRetries();
    const trace = options?.trace;
    const registry = getProviderRegistry();
    const availableModels = await this.collectModels(registry);
    const estimatedTokens = this.estimateRequestTokens(request);

    let lastError: Error | null = null;
    const attemptedProviders: ProviderId[] = [];
    const attemptedModels: string[] = [];
    const failures: Array<{ providerId: ProviderId; error: string }> = [];

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const decision = await this.selectModel(request, availableModels, {
        excludeProviders: attemptedProviders,
        excludeModels: attemptedModels,
        estimatedTokens,
        trace,
      });

      if (!decision) {
        if (lastError || failures.length > 0) break;
        throw new ModelNotFoundError(request.model ?? 'any');
      }

      const modelKey = `${decision.providerId}:${decision.model.id}`;
      if (!attemptedModels.includes(modelKey)) attemptedModels.push(modelKey);

      const adapter = registry.get(decision.providerId);
      if (!adapter) {
        this.circuitBreaker.release(decision.providerId);
        if (!attemptedProviders.includes(decision.providerId)) {
          attemptedProviders.push(decision.providerId);
        }
        continue;
      }

      const rateLimitKey = `${decision.providerId}:${decision.model.id}`;
      if (!this.rateLimiter.acquire(rateLimitKey, estimatedTokens, decision.model.rateLimits)) {
        this.circuitBreaker.release(decision.providerId);
        traceEvent(trace, {
          stage: 'candidate.skipped',
          providerId: decision.providerId,
          modelId: decision.model.id,
          attempt,
          reason: 'rate_limit_slot_taken',
        });
        continue;
      }

      const chatOptions: ChatOptions = {
        maxTokens: request.maxTokens,
        temperature: request.temperature,
        topP: request.topP,
        stop: request.stop,
        toolChoice: request.toolChoice,
        signal: options?.timeoutMs ? AbortSignal.timeout(options.timeoutMs) : undefined,
        tools: request.tools,
        responseFormat: request.responseFormat,
      };
      // Only set a lane exit when the group declares one: an empty list would shadow the
      // member providers' own proxy settings.
      const groupProxyUrls = this.resolveGroupProxyUrls(request.model);
      if (groupProxyUrls.length > 0) chatOptions.proxyUrls = groupProxyUrls;

      const trimmedContext = trimMessagesForContext(
        request.messages,
        decision.model.capabilities.contextWindow,
        chatOptions.maxTokens ?? decision.model.capabilities.maxOutputTokens
      );
      if (trimmedContext.trimmed) {
        traceEvent(trace, {
          stage: 'candidate.selected',
          providerId: decision.providerId,
          modelId: decision.model.id,
          attempt,
          reason: 'context_trimmed',
          detail: {
            originalMessages: trimmedContext.originalCount,
            estimatedPromptTokens: trimmedContext.estimatedTokens,
          },
        });
        request.messages = trimmedContext.messages;
      }

      const attemptStart = Date.now();
      traceEvent(trace, {
        stage: 'attempt.start',
        providerId: decision.providerId,
        modelId: decision.model.id,
        attempt,
      });

      try {
        const result = await adapter.chat(request.messages, decision.model.id, chatOptions);

        this.circuitBreaker.recordSuccess(decision.providerId);
        this.rateLimiter.record(
          `${decision.providerId}:${decision.model.id}`,
          result.usage.totalTokens - estimatedTokens
        );
        this.quotaManager.record(
          decision.providerId,
          1,
          result.usage.totalTokens,
          decision.model.id,
          quoteCallCost(decision.providerId, decision.model.id, {
            promptTokens: result.usage.promptTokens,
            completionTokens: result.usage.completionTokens,
          }).costUsd
        );

        traceEvent(trace, {
          stage: 'attempt.success',
          providerId: decision.providerId,
          modelId: decision.model.id,
          attempt,
          durationMs: Date.now() - attemptStart,
          detail: { usage: result.usage },
        });

        return {
          ...result,
          requestId: request.requestId,
          model: decision.model.id,
          providerId: decision.providerId,
          durationMs: Date.now() - startTime,
          createdAt: new Date().toISOString(),
        };
      } catch (err) {
        // The reservation was for a request that never completed; release it so
        // the window reflects real traffic and the next candidate sees capacity.
        this.rateLimiter.rollback(rateLimitKey, estimatedTokens);
        lastError = err instanceof Error ? err : new Error(String(err));
        failures.push({
          providerId: decision.providerId,
          error: lastError.message,
        });
        this.circuitBreaker.recordFailure(decision.providerId);

        traceEvent(trace, {
          stage: 'attempt.failed',
          providerId: decision.providerId,
          modelId: decision.model.id,
          attempt,
          durationMs: Date.now() - attemptStart,
          reason: getErrorCode(err) ?? 'UNKNOWN',
          message: lastError.message,
          detail: {
            retriable: isRetriable(err),
            willRetry: isRetriable(err) && this.retryPolicy.shouldRetry(attempt, getErrorCode(err)),
          },
        });

        // A single hot (rate-limited) model must not blacklist its whole
        // provider — only that model is excluded. Other failures take the
        // provider out for subsequent attempts.
        if (
          !(err instanceof RateLimitError) &&
          !attemptedProviders.includes(decision.providerId)
        ) {
          attemptedProviders.push(decision.providerId);
        }

        if (!isRetriable(err) || !this.retryPolicy.shouldRetry(attempt, getErrorCode(err))) {
          break;
        }

        const delay = this.retryPolicy.getDelay(attempt);
        await new Promise((r) => setTimeout(r, delay));
      }
    }

    if (failures.length > 1) {
      throw new AllProvidersFailedError(failures);
    }

    throw lastError || new Error('All providers failed');
  }

  async *executeStream(
    request: GatewayRequest,
    options?: SchedulerOptions
  ): AsyncGenerator<{
    content?: string;
    reasoningContent?: string;
    finishReason?: string;
    usage?: GatewayUsage;
    toolCalls?: GatewayToolCallDelta[];
    model: string;
    providerId: ProviderId;
  }> {
    const maxRetries = options?.maxRetries ?? this.retryPolicy.getMaxRetries();
    const trace = options?.trace;
    const registry = getProviderRegistry();
    const availableModels = await this.collectModels(registry);
    const estimatedTokens = this.estimateRequestTokens(request);

    const attemptedProviders: ProviderId[] = [];
    const attemptedModels: string[] = [];
    let lastError: Error | null = null;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const decision = await this.selectModel(request, availableModels, {
        estimatedTokens,
        excludeProviders: attemptedProviders,
        excludeModels: attemptedModels,
        trace,
      });

      if (!decision) {
        if (lastError) break;
        throw new ModelNotFoundError(request.model ?? 'any');
      }

      const modelKey = `${decision.providerId}:${decision.model.id}`;
      if (!attemptedModels.includes(modelKey)) attemptedModels.push(modelKey);

      const adapter = registry.get(decision.providerId);
      if (!adapter) {
        this.circuitBreaker.release(decision.providerId);
        if (!attemptedProviders.includes(decision.providerId)) {
          attemptedProviders.push(decision.providerId);
        }
        continue;
      }

      const chatOptions: ChatOptions = {
        maxTokens: request.maxTokens,
        temperature: request.temperature,
        topP: request.topP,
        stop: request.stop,
        toolChoice: request.toolChoice,
        signal: options?.timeoutMs ? AbortSignal.timeout(options.timeoutMs) : undefined,
        tools: request.tools,
        responseFormat: request.responseFormat,
      };

      const trimmedContext = trimMessagesForContext(
        request.messages,
        decision.model.capabilities.contextWindow,
        chatOptions.maxTokens ?? decision.model.capabilities.maxOutputTokens
      );
      if (trimmedContext.trimmed) {
        traceEvent(trace, {
          stage: 'candidate.selected',
          providerId: decision.providerId,
          modelId: decision.model.id,
          attempt,
          reason: 'context_trimmed',
          detail: {
            originalMessages: trimmedContext.originalCount,
            estimatedPromptTokens: trimmedContext.estimatedTokens,
          },
        });
        request.messages = trimmedContext.messages;
      }

      const rateLimitKey = `${decision.providerId}:${decision.model.id}`;
      if (!this.rateLimiter.acquire(rateLimitKey, estimatedTokens, decision.model.rateLimits)) {
        this.circuitBreaker.release(decision.providerId);
        traceEvent(trace, {
          stage: 'candidate.skipped',
          providerId: decision.providerId,
          modelId: decision.model.id,
          attempt,
          reason: 'rate_limit_slot_taken',
        });
        continue;
      }

      let fullContent = '';
      let fullReasoning = '';
      let upstreamUsage: GatewayUsage | null = null;
      let yieldedAny = false;
      const attemptStart = Date.now();

      traceEvent(trace, {
        stage: 'attempt.start',
        providerId: decision.providerId,
        modelId: decision.model.id,
        attempt,
      });
      traceEvent(trace, { stage: 'stream.started', providerId: decision.providerId, modelId: decision.model.id, attempt });

      try {
        for await (const chunk of adapter.chatStream(request.messages, decision.model.id, chatOptions)) {
          if (chunk.content) {
            fullContent += chunk.content;
          }
          if (chunk.reasoningContent) {
            fullReasoning += chunk.reasoningContent;
          }
          if (chunk.usage) {
            upstreamUsage = chunk.usage;
          }
          if (!yieldedAny) {
            traceEvent(trace, {
              stage: 'stream.first_token',
              providerId: decision.providerId,
              modelId: decision.model.id,
              attempt,
              durationMs: Date.now() - attemptStart,
            });
          }
          yieldedAny = true;
          yield {
            content: chunk.content,
            reasoningContent: chunk.reasoningContent,
            finishReason: chunk.finishReason,
            usage: chunk.usage,
            toolCalls: chunk.toolCalls,
            model: decision.model.id,
            providerId: decision.providerId,
          };
        }
      } catch (err) {
        this.circuitBreaker.recordFailure(decision.providerId);
        lastError = err instanceof Error ? err : new Error(String(err));

        traceEvent(trace, {
          stage: 'stream.failed',
          providerId: decision.providerId,
          modelId: decision.model.id,
          attempt,
          durationMs: Date.now() - attemptStart,
          reason: getErrorCode(err) ?? 'UNKNOWN',
          message: lastError.message,
          detail: { yieldedAny },
        });

        // Once bytes have reached the client we cannot restart the stream,
        // so fall back to another model only if the failure was immediate.
        const retriable = isRetriable(err) && this.retryPolicy.shouldRetry(attempt, getErrorCode(err));
        if (yieldedAny || !retriable) {
          throw err;
        }

        this.rateLimiter.rollback(rateLimitKey, estimatedTokens);
        if (
          !(err instanceof RateLimitError) &&
          !attemptedProviders.includes(decision.providerId)
        ) {
          attemptedProviders.push(decision.providerId);
        }

        await new Promise((r) => setTimeout(r, this.retryPolicy.getDelay(attempt)));
        continue;
      }

      const promptTokens =
        upstreamUsage?.promptTokens ?? estimateMessagesTokens(request.messages);
      // Providers bill chain-of-thought as completion output, so the fallback estimate
      // counts it even though it never reaches `content`.
      const completionTokens =
        upstreamUsage?.completionTokens ?? estimateTokens(fullContent + fullReasoning);
      const totalTokens = upstreamUsage?.totalTokens ?? promptTokens + completionTokens;
      const usage: GatewayUsage = { promptTokens, completionTokens, totalTokens };

      this.circuitBreaker.recordSuccess(decision.providerId);
      this.rateLimiter.record(
        `${decision.providerId}:${decision.model.id}`,
        totalTokens - estimatedTokens
      );
      this.quotaManager.record(
        decision.providerId,
        1,
        totalTokens,
        decision.model.id,
        quoteCallCost(decision.providerId, decision.model.id, {
          promptTokens,
          completionTokens,
        }).costUsd
      );

      traceEvent(trace, {
        stage: 'attempt.success',
        providerId: decision.providerId,
        modelId: decision.model.id,
        attempt,
        durationMs: Date.now() - attemptStart,
        detail: { usage },
      });

      yield { usage, model: decision.model.id, providerId: decision.providerId };
      return;
    }

    if (lastError) throw lastError;
    throw new Error('All providers failed for streaming request');
  }

  getRateLimiter(): RateLimiter {
    return this.rateLimiter;
  }

  getCircuitBreaker(): CircuitBreaker {
    return this.circuitBreaker;
  }

  getQuotaManager(): QuotaManager {
    return this.quotaManager;
  }

  getCircuitState(providerId: string): string {
    return this.circuitBreaker.getState(providerId).state;
  }

  resetCircuit(providerId: string): void {
    this.circuitBreaker.reset(providerId);
  }

  /**
   * Build a provider-id → quota-pressure map for the scheduler's scoring
   * pass. Only providers with a configured daily ceiling contribute a
   * non-zero entry, so models from unrestricted providers are never
   * penalised by the quota-pressure soft term.
   */
  private buildQuotaPressureMap(): Map<string, number> {
    const pressureMap = new Map<string, number>();
    for (const providerId of this.quotaManager.getConfiguredProviderIds()) {
      const pressure = this.quotaManager.getQuotaPressure(providerId);
      if (pressure > 0) {
        pressureMap.set(providerId, pressure);
      }
    }
    return pressureMap;
  }

  private async collectModels(registry: {
    getAll(): ProviderAdapter[];
  }): Promise<ProviderModel[]> {
    const adapters = registry.getAll().filter((a) => {
      const config = a.getProviderConfig();
      if (!config.isEnabled) return false;
      // Providers that require a credential but have none configured can
      // never serve a request; keeping them out of the candidate pool lets
      // rate-limit fallback reach models that actually work.
      if (
        config.authType !== 'none' &&
        config.credentialStatus !== 'configured' &&
        config.credentialStatus !== 'valid'
      ) {
        return false;
      }
      return true;
    });
    const batches = await Promise.all(
      adapters.map(async (adapter) => {
        try {
          return await this.getModelsForAdapter(adapter);
        } catch {
          return [];
        }
      })
    );
    return batches.flat();
  }

  private async getModelsForAdapter(adapter: ProviderAdapter): Promise<ProviderModel[]> {
    const cached = this.modelCatalog.get(adapter.providerId);
    if (cached && Date.now() - cached.cachedAt < MODEL_CATALOG_TTL_MS) {
      return cached.models;
    }

    try {
      const models = await adapter.listModels();
      this.modelCatalog.set(adapter.providerId, { models, cachedAt: Date.now() });
      return models;
    } catch {
      if (cached) return cached.models;
      return [];
    }
  }

  private estimateRequestTokens(request: GatewayRequest): number {
    const promptTokens = estimateMessagesTokens(request.messages);
    return promptTokens + (request.maxTokens ?? 0);
  }

  private async refreshProviderHealth(): Promise<void> {
    if (Date.now() - this.healthCachedAt < PROVIDER_HEALTH_TTL_MS) return;
    this.healthCachedAt = Date.now();

    try {
      const { getProviderHealth } = await import('../usage/statistics.js');
      for (const entry of getProviderHealth()) {
        this.providerSuccessRates.set(entry.providerId, entry.successRate);
        this.providerLatencies.set(entry.providerId, entry.avgLatencyMs);
      }
    } catch {
      // call-log aggregation unavailable
    }
  }

  /**
   * Projected USD cost of the request against the candidate model's pricing, used
   * for scoring and for the "why this model" audit entry. Free and local models are
   * genuinely 0; unknown pricing no longer pretends to cost a fraction of a cent.
   */
  private estimateCost(model: ProviderModel, request: GatewayRequest): number {
    const promptTokens = estimateMessagesTokens(request.messages);
    const completionTokens =
      request.maxTokens ?? model.capabilities.maxOutputTokens ?? 0;
    return computeModelCost(model.pricing, { promptTokens, completionTokens }).costUsd;
  }
}
