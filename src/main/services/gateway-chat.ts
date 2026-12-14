/**
 * Shared gateway chat engine.
 *
 * Both the audit-trail replay and the in-app Playground need to send a conversation
 * to the local gateway over one of its three wire dialects (chat completions, Anthropic
 * messages, OpenAI responses) and decode the reply — streaming SSE or plain JSON —
 * into a single shape. Keeping that in one module avoids duplicating the wire protocol
 * and the decoders, so a gateway response-format change lands in one place.
 */

import type {
  ChatDialect,
  PlaygroundChatMessage,
  PlaygroundChatResult,
  PlaygroundChatUsage,
} from '../../shared/types/observability.js';

export type { ChatDialect, PlaygroundChatResult } from '../../shared/types/observability.js';

export interface GatewayChatTarget {
  url: string;
  token: string;
}

export type ChatMessage = PlaygroundChatMessage;
export type GatewayChatUsage = PlaygroundChatUsage;
export type GatewayChatResult = PlaygroundChatResult;

export interface GatewayChatRequest {
  target: GatewayChatTarget;
  dialect: ChatDialect;
  /** Conversation so far, oldest first. Empty is allowed (a first user turn is prepended). */
  history: ChatMessage[];
  message: string;
  model?: string;
  maxTokens?: number;
  temperature?: number;
  stream?: boolean;
}

const CHAT_TIMEOUT_MS = 120_000;
const MAX_MESSAGE_CHARS = 8000;
const MAX_RESPONSE_CHARS = 20000;
/** Anthropic requires `max_tokens`; mirror a safe value when the caller doesn't set one. */
const DEFAULT_ANTHROPIC_MAX_TOKENS = 1024;

const DIALECT_PATHS: Record<ChatDialect, string> = {
  chat: '/v1/chat/completions',
  anthropic: '/v1/messages',
  responses: '/v1/responses',
};

interface DecodedResponse {
  content: string;
  reasoning: string;
  model: string | null;
  usage: GatewayChatUsage | null;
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
): GatewayChatUsage {
  const usage: GatewayChatUsage = {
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

  if (type === 'message_stop') {
    const message = asRecord(parsed.message);
    const usage = asRecord(message?.usage);
    if (usage) {
      into.usage = makeUsage(
        asNumber(usage.input_tokens) ?? 0,
        asNumber(usage.output_tokens) ?? 0,
        undefined,
        asNumber(usage.cache_read_input_tokens)
      );
    }
    return into;
  }

  const error = asRecord(parsed.error);
  if (error) into.error = asString(error.message) || into.error;
  return into;
}

function collectResponsesOutput(rawOutput: unknown, into: DecodedResponse): void {
  if (!Array.isArray(rawOutput)) return;
  for (const rawItem of rawOutput) {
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
  dialect: ChatDialect,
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
  dialect: ChatDialect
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

function decodeJson(dialect: ChatDialect, parsed: Record<string, unknown>): DecodedResponse {
  if (dialect === 'anthropic') return decodeAnthropic(parsed);
  if (dialect === 'responses') return decodeResponses(parsed);
  return decodeChat(parsed, false);
}

function buildBody(
  dialect: ChatDialect,
  messages: ChatMessage[],
  model: string | undefined,
  maxTokens: number | undefined,
  temperature: number | undefined,
  stream: boolean
): Record<string, unknown> {
  if (dialect === 'anthropic') {
    const body: Record<string, unknown> = {
      messages: messages.map((message) => ({ role: message.role, content: message.content })),
      max_tokens: maxTokens ?? DEFAULT_ANTHROPIC_MAX_TOKENS,
      stream,
    };
    if (model) body.model = model;
    if (temperature !== undefined) body.temperature = temperature;
    return body;
  }

  if (dialect === 'responses') {
    // Responses takes a single `input`; concatenate the turn we are sending with the
    // conversation so far. History lines are prefixed by role so the model still sees
    // the turn structure.
    // `messages` already contains the newly appended user turn, so historyLines
    // covers the whole conversation (oldest first, role-prefixed).
    const input = historyLines(messages).join('\n');
    const body: Record<string, unknown> = { input, stream };
    if (model) body.model = model;
    if (maxTokens) body.max_output_tokens = maxTokens;
    if (temperature !== undefined) body.temperature = temperature;
    return body;
  }

  const body: Record<string, unknown> = {
    messages: messages.map((message) => ({ role: message.role, content: message.content })),
    stream,
  };
  if (model) body.model = model;
  if (maxTokens) body.max_tokens = maxTokens;
  if (temperature !== undefined) body.temperature = temperature;
  return body;
}

function historyLines(messages: ChatMessage[]): string[] {
  return messages.map((message) => `${message.role}: ${message.content}`);
}

/**
 * Send a chat request to the local gateway and decode the reply. The outgoing message
 * is appended to `history` for the request body; history is never mutated.
 */
export async function chatWithGateway(request: GatewayChatRequest): Promise<GatewayChatResult> {
  const { target, dialect, model, maxTokens, temperature } = request;

  const message = request.message.trim().slice(0, MAX_MESSAGE_CHARS);
  if (!message) {
    return failureResult('消息不能为空');
  }

  const stream = request.stream ?? false;
  const messages: ChatMessage[] = [...request.history, { role: 'user', content: message }];
  const body = buildBody(dialect, messages, model, maxTokens, temperature, stream);

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: stream ? 'text/event-stream' : 'application/json',
  };
  if (target.token) headers.Authorization = `Bearer ${target.token}`;
  if (dialect === 'anthropic') headers['anthropic-version'] = '2023-06-01';

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CHAT_TIMEOUT_MS);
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
    return failureResult(messageText.includes('abort') ? '请求超时' : messageText, {
      model: model ?? null,
      durationMs,
    });
  } finally {
    clearTimeout(timer);
  }
}

function failureResult(error: string, extra: Partial<GatewayChatResult> = {}): GatewayChatResult {
  return {
    ok: false,
    status: 0,
    model: null,
    content: '',
    reasoningContent: '',
    usage: null,
    durationMs: 0,
    ...extra,
    error,
  };
}
