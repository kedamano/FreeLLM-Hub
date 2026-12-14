import { loggerFor } from '../../core/log/logger.js';

const log = loggerFor('audit-replay');

export interface ReplaySourceParams {
  requestedModel: string | null;
  route: string;
  stream: boolean;
  params: Record<string, unknown> | null;
}

export interface ReplayRequestInput {
  requestId: string;
  message: string;
  model?: string;
  maxTokens?: number;
  temperature?: number;
  stream?: boolean;
}

export interface ReplayUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cachedPromptTokens?: number;
  reasoningTokens?: number;
}

export interface ReplayResult {
  ok: boolean;
  status: number;
  model: string | null;
  content: string;
  reasoningContent: string;
  usage: ReplayUsage | null;
  durationMs: number;
  error?: string;
}

export interface ReplayGatewayTarget {
  url: string;
  token: string;
}

type ReplayDialect = 'chat' | 'anthropic' | 'responses';

const REPLAY_TIMEOUT_MS = 120_000;
const MAX_MESSAGE_CHARS = 8000;
const MAX_RESPONSE_CHARS = 20000;
/** Anthropic requires `max_tokens`; the gateway defaults to 4096, so mirror a safe value. */
const DEFAULT_ANTHROPIC_MAX_TOKENS = 1024;

const DIALECT_PATHS: Record<ReplayDialect, string> = {
  chat: '/v1/chat/completions',
  anthropic: '/v1/messages',
  responses: '/v1/responses',
};

function dialectFor(route: string): ReplayDialect | null {
  const path = route.split('?')[0];
  if (path.endsWith('/messages')) return 'anthropic';
  if (path.endsWith('/responses')) return 'responses';
  if (path.includes('chat/completions')) return 'chat';
  return null;
}

function numberParam(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

function failure(error: string, extra: Partial<ReplayResult> = {}): ReplayResult {
  return {
    ok: false,
    status: 0,
    model: null,
    content: '',
    reasoningContent: '',
    usage: null,
    durationMs: 0,
    error,
    ...extra,
  };
}

// ─── Wire bodies ─────────────────────────────────────────────────────

interface ReplayBodyInput {
  dialect: ReplayDialect;
  model: string | undefined;
  message: string;
  maxTokens: number | undefined;
  temperature: number | undefined;
  stream: boolean;
}

function buildReplayBody(input: ReplayBodyInput): Record<string, unknown> {
  const { dialect, model, message, maxTokens, temperature, stream } = input;

  if (dialect === 'anthropic') {
    const body: Record<string, unknown> = {
      messages: [{ role: 'user', content: message }],
      max_tokens: maxTokens ?? DEFAULT_ANTHROPIC_MAX_TOKENS,
      stream,
    };
    if (model) body.model = model;
    if (temperature !== undefined) body.temperature = temperature;
    return body;
  }

  if (dialect === 'responses') {
    const body: Record<string, unknown> = { input: message, stream };
    if (model) body.model = model;
    if (maxTokens) body.max_output_tokens = maxTokens;
    if (temperature !== undefined) body.temperature = temperature;
    return body;
  }

  const body: Record<string, unknown> = {
    messages: [{ role: 'user', content: message }],
    stream,
  };
  if (model) body.model = model;
  if (maxTokens) body.max_tokens = maxTokens;
  if (temperature !== undefined) body.temperature = temperature;
  return body;
}

// ─── Response decoding ───────────────────────────────────────────────

interface DecodedResponse {
  content: string;
  reasoning: string;
  model: string | null;
  usage: ReplayUsage | null;
  error: string | null;
}

function emptyDecoded(): DecodedResponse {
  return { content: '', reasoning: '', model: null, usage: null, error: null };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : null;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function makeUsage(
  promptTokens: number,
  completionTokens: number,
  totalTokens?: number,
  cachedPromptTokens?: number,
  reasoningTokens?: number
): ReplayUsage {
  const usage: ReplayUsage = {
    promptTokens,
    completionTokens,
    totalTokens: totalTokens && totalTokens > 0 ? totalTokens : promptTokens + completionTokens,
  };
  if (cachedPromptTokens && cachedPromptTokens > 0) usage.cachedPromptTokens = cachedPromptTokens;
  if (reasoningTokens && reasoningTokens > 0) usage.reasoningTokens = reasoningTokens;
  return usage;
}

function decodeChat(
  parsed: Record<string, unknown>,
  stream: boolean,
  into = emptyDecoded()
): DecodedResponse {
  into.model = asString(parsed.model) || into.model;

  const usage = asRecord(parsed.usage);
  if (usage) {
    into.usage = makeUsage(
      asNumber(usage.prompt_tokens) ?? 0,
      asNumber(usage.completion_tokens) ?? 0,
      asNumber(usage.total_tokens),
      asNumber(asRecord(usage.prompt_tokens_details)?.cached_tokens),
      asNumber(asRecord(usage.completion_tokens_details)?.reasoning_tokens)
    );
  }

  const choices = Array.isArray(parsed.choices) ? parsed.choices : [];
  const carrier = asRecord(asRecord(choices[0])?.[stream ? 'delta' : 'message']);
  if (carrier) {
    into.content += asString(carrier.content);
    into.reasoning += asString(carrier.reasoning_content) || asString(carrier.reasoning);
  }

  const error = asRecord(parsed.error);
  if (error) into.error = asString(error.message) || into.error;
  return into;
}

function decodeAnthropic(
  parsed: Record<string, unknown>,
  into = emptyDecoded()
): DecodedResponse {
  const type = asString(parsed.type);

  if (type === 'message_start') {
    const message = asRecord(parsed.message);
    into.model = asString(message?.model) || into.model;
    const usage = asRecord(message?.usage);
    if (usage) {
      into.usage = makeUsage(
        asNumber(usage.input_tokens) ?? 0,
        0,
        undefined,
        asNumber(usage.cache_read_input_tokens)
      );
    }
    return into;
  }

  if (type === 'message_delta') {
    const output = asNumber(asRecord(parsed.usage)?.output_tokens);
    if (output !== undefined) {
      into.usage = makeUsage(
        into.usage?.promptTokens ?? 0,
        output,
        undefined,
        into.usage?.cachedPromptTokens
      );
    }
    return into;
  }

  if (type === 'content_block_delta') {
    const delta = asRecord(parsed.delta);
    if (delta?.type === 'text_delta') into.content += asString(delta.text);
    if (delta?.type === 'thinking_delta') into.reasoning += asString(delta.thinking);
    return into;
  }

  if (type === 'error') {
    const error = asRecord(parsed.error);
    into.error = asString(error?.message) || 'Anthropic 错误';
    return into;
  }

  // Non-streaming Messages response: `content` is a block array.
  if (Array.isArray(parsed.content)) {
    into.model = asString(parsed.model) || into.model;
    for (const rawBlock of parsed.content) {
      const block = asRecord(rawBlock);
      if (block?.type === 'text') into.content += asString(block.text);
      if (block?.type === 'thinking') into.reasoning += asString(block.thinking);
    }
    const usage = asRecord(parsed.usage);
    if (usage) {
      into.usage = makeUsage(
        asNumber(usage.input_tokens) ?? 0,
        asNumber(usage.output_tokens) ?? 0,
        undefined,
        asNumber(usage.cache_read_input_tokens)
      );
    }
  }

  return into;
}

function collectResponsesOutput(output: unknown, into: DecodedResponse): void {
  if (!Array.isArray(output)) return;
  for (const rawItem of output) {
    const item = asRecord(rawItem);
    if (!item) continue;
    if (Array.isArray(item.content)) {
      for (const rawPart of item.content) {
        const part = asRecord(rawPart);
        if (part?.type === 'output_text') into.content += asString(part.text);
        if (part?.type === 'reasoning_text') into.reasoning += asString(part.text);
      }
    }
  }
}

function applyResponsesUsage(response: Record<string, unknown>, into: DecodedResponse): void {
  const usage = asRecord(response.usage);
  if (!usage) return;
  into.usage = makeUsage(
    asNumber(usage.input_tokens) ?? 0,
    asNumber(usage.output_tokens) ?? 0,
    asNumber(usage.total_tokens),
    asNumber(asRecord(usage.input_tokens_details)?.cached_tokens),
    asNumber(asRecord(usage.output_tokens_details)?.reasoning_tokens)
  );
}

function decodeResponses(
  parsed: Record<string, unknown>,
  into = emptyDecoded()
): DecodedResponse {
  const type = asString(parsed.type);

  if (type === 'response.output_text.delta') {
    into.content += asString(parsed.delta);
    return into;
  }

  if (type === 'response.output_text.done') {
    if (!into.content) into.content = asString(parsed.text);
    return into;
  }

  if (type === 'response.reasoning_text.delta') {
    into.reasoning += asString(parsed.delta);
    return into;
  }

  const response = asRecord(parsed.response);
  if (type === 'response.failed' || type === 'error' || response?.status === 'failed') {
    const error = asRecord(parsed.error) ?? asRecord(response?.error);
    into.error = asString(error?.message) || 'Responses 错误';
    if (!response) return into;
  }

  if (response) {
    into.model = asString(response.model) || into.model;
    applyResponsesUsage(response, into);
    if (typeof response.output_text === 'string' && !into.content) {
      into.content = response.output_text;
    }
    collectResponsesOutput(response.output, into);
    return into;
  }

  // Non-streaming Responses body.
  if (typeof parsed.output_text === 'string' || Array.isArray(parsed.output)) {
    into.model = asString(parsed.model) || into.model;
    applyResponsesUsage(parsed, into);
    if (typeof parsed.output_text === 'string') into.content = parsed.output_text;
    collectResponsesOutput(parsed.output, into);
  }

  return into;
}

function decodeFrame(
  dialect: ReplayDialect,
  event: string,
  payload: string,
  into: DecodedResponse
): void {
  if (payload === '[DONE]') return;
  let parsed: Record<string, unknown> | null = null;
  try {
    parsed = asRecord(JSON.parse(payload));
  } catch {
    return;
  }
  if (!parsed) return;
  // The SSE `event:` line is authoritative; some upstreams only set `type` in JSON.
  if (event && !parsed.type) parsed.type = event;

  if (dialect === 'anthropic') decodeAnthropic(parsed, into);
  else if (dialect === 'responses') decodeResponses(parsed, into);
  else decodeChat(parsed, true, into);
}

async function readSse(
  body: ReadableStream<Uint8Array>,
  dialect: ReplayDialect
): Promise<DecodedResponse> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const result = emptyDecoded();
  let buffer = '';
  let eventName = '';

  const consumeLine = (rawLine: string): void => {
    const line = rawLine.replace(/\r$/, '');
    if (line === '') {
      eventName = '';
      return;
    }
    if (line.startsWith(':')) return;
    if (line.startsWith('event:')) {
      eventName = line.slice(6).trim();
      return;
    }
    if (line.startsWith('data:')) {
      decodeFrame(dialect, eventName, line.slice(5).trim(), result);
    }
  };

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let newline = buffer.indexOf('\n');
    while (newline >= 0) {
      consumeLine(buffer.slice(0, newline));
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf('\n');
    }
  }
  if (buffer) consumeLine(buffer);
  return result;
}

function decodeJson(dialect: ReplayDialect, parsed: Record<string, unknown>): DecodedResponse {
  if (dialect === 'anthropic') return decodeAnthropic(parsed);
  if (dialect === 'responses') return decodeResponses(parsed);
  return decodeChat(parsed, false);
}

/**
 * Re-send a historical audited request against the local gateway. The audit trail never
 * stores message bodies, so the caller supplies fresh messages and this only reuses the
 * recorded parameter fingerprint (model / maxTokens / temperature / stream) as defaults.
 *
 * The replay follows the recorded route's dialect so it also exercises the gateway's
 * protocol translation layer (`/v1/messages`, `/v1/responses`), not just chat.
 */
export async function replayRequest(
  target: ReplayGatewayTarget,
  source: ReplaySourceParams,
  input: ReplayRequestInput
): Promise<ReplayResult> {
  const dialect = dialectFor(source.route);
  if (!dialect) {
    return failure('仅支持对话类路由的重放（chat/completions、messages、responses）');
  }

  const message = input.message.trim().slice(0, MAX_MESSAGE_CHARS);
  if (!message) {
    return failure('重放消息不能为空');
  }

  const stream = input.stream ?? source.stream ?? false;
  const model = input.model?.trim() || source.requestedModel || undefined;
  const maxTokens = input.maxTokens ?? numberParam(source.params?.maxTokens);
  const temperature = input.temperature ?? numberParam(source.params?.temperature);
  const body = buildReplayBody({ dialect, model, message, maxTokens, temperature, stream });

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: stream ? 'text/event-stream' : 'application/json',
  };
  if (target.token) headers.Authorization = `Bearer ${target.token}`;
  if (dialect === 'anthropic') headers['anthropic-version'] = '2023-06-01';

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REPLAY_TIMEOUT_MS);
  const startedAt = Date.now();

  try {
    const response = await fetch(`${target.url.replace(/\/$/, '')}${DIALECT_PATHS[dialect]}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const durationMs = Date.now() - startedAt;
    const contentType = response.headers.get('content-type') || '';

    let decoded: DecodedResponse;
    if (stream && response.body && contentType.includes('text/event-stream')) {
      decoded = await readSse(response.body as ReadableStream<Uint8Array>, dialect);
    } else {
      const text = await response.text();
      let parsed: Record<string, unknown> | null = null;
      try {
        parsed = asRecord(JSON.parse(text));
      } catch {
        parsed = null;
      }
      decoded = parsed ? decodeJson(dialect, parsed) : emptyDecoded();
      if (!parsed && !response.ok) decoded.error = `HTTP ${response.status}`;
    }

    const error = response.ok ? decoded.error ?? undefined : decoded.error || `HTTP ${response.status}`;
    return {
      ok: response.ok && !error,
      status: response.status,
      model: decoded.model ?? model ?? null,
      content: decoded.content.slice(0, MAX_RESPONSE_CHARS),
      reasoningContent: decoded.reasoning.slice(0, MAX_RESPONSE_CHARS),
      usage: decoded.usage,
      durationMs,
      ...(error ? { error } : {}),
    };
  } catch (err) {
    const durationMs = Date.now() - startedAt;
    const messageText = err instanceof Error ? err.message : String(err);
    log.warn({ err }, 'Audit replay failed');
    return failure(messageText.includes('abort') ? '重放请求超时' : messageText, {
      model: model ?? null,
      durationMs,
    });
  } finally {
    clearTimeout(timer);
  }
}
