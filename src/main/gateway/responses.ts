import type {
  GatewayMessage,
  GatewayRequest,
  GatewayResponse,
  GatewayToolCall,
  GatewayUsage,
} from '../../shared/types/index.js';
import { normalizeClientContent } from '../../shared/utils/content.js';

type ResponsesInputItem = {
  role?: string;
  content?: unknown;
};

type ResponsesRequest = {
  model?: string;
  input?: unknown;
  instructions?: unknown;
  max_output_tokens?: unknown;
  temperature?: unknown;
  top_p?: unknown;
  stream?: unknown;
  tools?: unknown;
  tool_choice?: unknown;
  task_type?: unknown;
};

function normalizeInputContent(content: unknown): { ok: true; content: GatewayMessage['content'] } | { ok: false; error: string } {
  if (!Array.isArray(content)) return normalizeClientContent(content);
  const normalizedParts: Array<Record<string, unknown>> = [];
  for (const part of content) {
    if (!part || typeof part !== 'object') return { ok: false, error: 'input content parts must be objects' };
    const record = part as Record<string, unknown>;
    if (record.type === 'input_text') {
      if (typeof record.text !== 'string') return { ok: false, error: 'input_text requires text' };
      normalizedParts.push({ type: 'text', text: record.text });
    } else if (record.type === 'input_image') {
      if (!record.image_url || typeof record.image_url !== 'string') {
        return { ok: false, error: 'input_image requires image_url' };
      }
      normalizedParts.push({ type: 'image_url', image_url: { url: record.image_url } });
    } else {
      normalizedParts.push(record);
    }
  }
  return { ok: true, content: normalizedParts as unknown as GatewayMessage['content'] };
}

function translateInputItems(items: ResponsesInputItem[], requestId: string): GatewayMessage[] {
  const messages: GatewayMessage[] = [];
  for (const [index, item] of items.entries()) {
    if (!item || typeof item !== 'object') throw new Error(`input[${index}] must be an object`);
    if (item.role !== 'system' && item.role !== 'user' && item.role !== 'assistant' && item.role !== 'tool') {
      throw new Error(`input[${index}] has an unsupported role`);
    }
    const content = normalizeInputContent(item.content);
    if (!content.ok) throw new Error(content.error);
    messages.push({ role: item.role, content: content.content });
  }
  if (messages.length === 0) throw new Error('input must contain at least one message');
  return messages;
}

/** Translate the OpenAI Responses wire format into the gateway's chat shape. */
export function translateResponsesRequest(
  body: ResponsesRequest,
  requestId: string
): { gateway: GatewayRequest } {
  const messages: GatewayMessage[] = [];
  if (typeof body.instructions === 'string' && body.instructions.trim()) {
    messages.push({ role: 'system', content: body.instructions });
  }

  if (typeof body.input === 'string' || body.input === null) {
    if (!body.input?.trim()) throw new Error('input must not be empty');
    messages.push({ role: 'user', content: body.input });
  } else if (Array.isArray(body.input)) {
    messages.push(...translateInputItems(body.input as ResponsesInputItem[], requestId));
  } else {
    throw new Error('input must be a string or an array of messages');
  }

  const maxTokens = typeof body.max_output_tokens === 'number' && body.max_output_tokens > 0
    ? Math.floor(body.max_output_tokens)
    : undefined;

  return {
    gateway: {
      requestId,
      messages,
      model: typeof body.model === 'string' ? body.model : undefined,
      maxTokens,
      temperature: typeof body.temperature === 'number' ? body.temperature : undefined,
      topP: typeof body.top_p === 'number' ? body.top_p : undefined,
      stream: body.stream === true,
      tools: Array.isArray(body.tools) ? body.tools : undefined,
      toolChoice: body.tool_choice,
      taskType: typeof body.task_type === 'string' ? body.task_type as GatewayRequest['taskType'] : undefined,
    },
  };
}

type ResponsesOutput =
  | {
      type: 'message';
      id: string;
      role: 'assistant';
      status: 'completed';
      content: Array<{ type: 'output_text'; text: string; annotations: unknown[] }>;
    }
  | {
      type: 'function_call';
      id: string;
      call_id: string;
      name: string;
      arguments: string;
      status: 'completed';
    };

export function translateGatewayResponseToResponses(
  result: GatewayResponse,
  requestModel: string,
  responseId: string
) {
  const inputTokens = result.usage?.promptTokens ?? 0;
  const outputTokens = result.usage?.completionTokens ?? 0;
  const totalTokens = inputTokens + outputTokens;
  const output: ResponsesOutput[] = [];
  if (result.content || !result.toolCalls?.length) {
    output.push({
      type: 'message',
      id: `msg_${responseId}`,
      role: 'assistant',
      status: 'completed',
      content: [{ type: 'output_text', text: result.content ?? '', annotations: [] }],
    });
  }
  for (const call of result.toolCalls ?? []) {
    output.push(functionCallOutput(call, `fc_${responseId}_${output.length}`));
  }

  return {
    id: responseId,
    object: 'response' as const,
    created_at: Math.floor(Date.now() / 1000),
    model: requestModel,
    status: 'completed' as const,
    output_text: result.content ?? '',
    output,
    usage: {
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      total_tokens: totalTokens,
    },
  };
}

function functionCallOutput(call: GatewayToolCall, id: string): ResponsesOutput {
  return {
    type: 'function_call',
    id,
    call_id: call.id,
    name: call.function.name,
    arguments: call.function.arguments,
    status: 'completed',
  };
}

type StreamChunk = {
  role?: string;
  content?: string;
  reasoningContent?: string;
  toolCalls?: Array<{
    index?: number;
    id?: string;
    type?: 'function';
    function?: { name?: string; arguments?: string };
  }>;
  usage?: GatewayUsage;
  finishReason?: string;
};

function event(type: string, data: Record<string, unknown>): string {
  return `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
}

/**
 * Stateful chunk-to-Responses-SSE translator. `push` intentionally returns an empty
 * string for chunks that produce no wire event, and for every frame after a terminal
 * event so a malformed upstream cannot violate Responses grammar.
 */
export class ResponsesStreamTranslator {
  private finished = false;
  private sentCreated = false;
  private readonly messageItemId: string;

  constructor(
    private readonly responseId: string,
    private readonly model: string
  ) {
    this.messageItemId = `msg_${responseId}`;
  }

  isFinished(): boolean {
    return this.finished;
  }

  push(chunk: StreamChunk): string {
    if (this.finished) return '';
    const events: string[] = [];
    if (!this.sentCreated) {
      this.sentCreated = true;
      events.push(event('response.created', this.baseResponse('in_progress')));
      events.push(
        event('response.output_item.added', {
          output_index: 0,
          item: {
            type: 'message',
            id: this.messageItemId,
            role: 'assistant',
            status: 'in_progress',
            content: [],
          },
        })
      );
      if (chunk.role) return events.join('');
    }

    if (chunk.content) {
      events.push(
        event('response.output_text.delta', {
          item_id: this.messageItemId,
          output_index: 0,
          content_index: 0,
          delta: chunk.content,
        })
      );
    }

    for (const call of chunk.toolCalls ?? []) {
      const index = call.index ?? 0;
      const item = {
        type: 'function_call' as const,
        id: `fc_${this.responseId}_${index}`,
        call_id: call.id ?? `call_${index}`,
        name: call.function?.name ?? '',
        arguments: call.function?.arguments ?? '',
        status: 'completed' as const,
      };
      events.push(event('response.output_item.added', { output_index: index + 1, item }));
      if (item.arguments) {
        events.push(
          event('response.function_call_arguments.delta', {
            item_id: item.id,
            output_index: index + 1,
            delta: item.arguments,
          })
        );
      }
    }

    if (chunk.finishReason) {
      const inputTokens = chunk.usage?.promptTokens ?? 0;
      const outputTokens = chunk.usage?.completionTokens ?? 0;
      events.push(
        event('response.output_item.done', {
          output_index: 0,
          item: {
            type: 'message',
            id: this.messageItemId,
            role: 'assistant',
            status: 'completed',
            content: [{ type: 'output_text', text: '', annotations: [] }],
          },
        })
      );
      events.push(
        event('response.completed', {
          response: {
            ...this.baseResponse('completed'),
            output_text: '',
            usage: {
              input_tokens: inputTokens,
              output_tokens: outputTokens,
              total_tokens: chunk.usage?.totalTokens ?? inputTokens + outputTokens,
            },
          },
        })
      );
      this.finished = true;
    }
    return events.join('');
  }

  fail(type: string, message: string): string {
    if (this.finished) return '';
    this.finished = true;
    return event('response.failed', {
      response: { ...this.baseResponse('failed'), error: { code: type, message } },
    });
  }

  private baseResponse(status: 'in_progress' | 'completed' | 'failed') {
    return {
      id: this.responseId,
      object: 'response',
      created_at: Math.floor(Date.now() / 1000),
      model: this.model,
      status,
      output: [],
      output_text: '',
    };
  }
}
