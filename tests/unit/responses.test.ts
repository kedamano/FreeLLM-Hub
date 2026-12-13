import { describe, it, expect } from 'vitest';
import {
  ResponsesStreamTranslator,
  translateGatewayResponseToResponses,
  translateResponsesRequest,
} from '../../src/main/gateway/responses.js';
import type { GatewayUsage } from '../../src/shared/types/index.js';

const usage: GatewayUsage = {
  promptTokens: 10,
  completionTokens: 5,
  totalTokens: 15,
};

describe('responses translation', () => {
  it('translates a string input plus instructions into gateway messages', () => {
    const { gateway } = translateResponsesRequest(
      {
        model: 'gpt-4o-mini',
        input: '你好',
        instructions: '你是助手',
        max_output_tokens: 256,
      },
      'req_1'
    );

    expect(gateway.requestId).toBe('req_1');
    expect(gateway.model).toBe('gpt-4o-mini');
    expect(gateway.maxTokens).toBe(256);
    expect(gateway.messages).toEqual([
      { role: 'system', content: '你是助手' },
      { role: 'user', content: '你好' },
    ]);
  });

  it('translates an input message array with multimodal parts', () => {
    const { gateway } = translateResponsesRequest(
      {
        model: 'gpt-4o',
        input: [
          { role: 'user', content: [{ type: 'input_text', text: '描述图片' }] },
        ],
      },
      'req_2'
    );

    expect(gateway.messages).toEqual([
      {
        role: 'user',
        content: [{ type: 'text', text: '描述图片' }],
      },
    ]);
  });

  it('rejects an empty input', () => {
    expect(() => translateResponsesRequest({ model: 'm', input: [] }, 'req_3')).toThrow(
      /input/
    );
  });

  it('builds the Responses envelope with output_text and usage details', () => {
    const response = translateGatewayResponseToResponses(
      {
        requestId: 'req_4',
        model: 'gpt-4o',
        providerId: 'grok',
        content: '答案',
        toolCalls: [
          {
            id: 'call_1',
            type: 'function',
            function: { name: 'get_weather', arguments: '{"city":"Hangzhou"}' },
          },
        ],
        usage: { ...usage, promptTokens: 12 },
        finishReason: 'tool_calls',
        durationMs: 10,
        createdAt: '2026-01-01T00:00:00.000Z',
      },
      'gpt-4o',
      'resp_req_4'
    );

    expect(response.id).toBe('resp_req_4');
    expect(response.object).toBe('response');
    expect(response.model).toBe('gpt-4o');
    expect(response.status).toBe('completed');
    expect(response.output_text).toBe('答案');
    expect(response.output[0]).toMatchObject({
      type: 'message',
      role: 'assistant',
      content: [{ type: 'output_text', text: '答案', annotations: [] }],
    });
    expect(response.output[1]).toMatchObject({
      type: 'function_call',
      call_id: 'call_1',
      name: 'get_weather',
      arguments: '{"city":"Hangzhou"}',
    });
    expect(response.usage.input_tokens).toBe(12);
    expect(response.usage.total_tokens).toBe(17);
  });

  it('streams response.created, output_text.delta and response.completed in order', () => {
    const translator = new ResponsesStreamTranslator('resp_5', 'gpt-4o');

    const created = translator.push({ role: 'assistant' } as never);
    expect(created).toContain('response.created');
    expect(created).toContain('"status":"in_progress"');

    const delta = translator.push({ content: '片段' } as never);
    expect(delta).toContain('response.output_text.delta');
    expect(delta).toContain('"delta":"片段"');

    const done = translator.push({
      finishReason: 'stop',
      usage,
    } as never);
    expect(done).toContain('response.completed');
    expect(done).toContain('"status":"completed"');

    // No event can be emitted after the terminal event.
    expect(translator.push({ content: '晚到的' } as never)).toBe('');
  });

  it('emits function_call output items through the stream', () => {
    const translator = new ResponsesStreamTranslator('resp_6', 'gpt-4o');
    translator.push({ role: 'assistant' } as never);

    const call = translator.push({
      toolCalls: [
        {
          index: 0,
          id: 'call_2',
          type: 'function',
          function: { name: 'search', arguments: '{"q":"x"}' },
        },
      ],
    } as never);
    expect(call).toContain('response.output_item.added');
    expect(call).toContain('"type":"function_call"');
    expect(call).toContain('response.function_call_arguments.delta');

    const done = translator.push({ finishReason: 'tool_calls', usage } as never);
    expect(done).toContain('response.output_item.done');
    expect(done).toContain('response.completed');
  });

  it('emits a response.failed terminal event on error', () => {
    const translator = new ResponsesStreamTranslator('resp_7', 'gpt-4o');
    const failed = translator.fail('server_error', '上游炸了');
    expect(failed).toContain('response.failed');
    expect(failed).toContain('server_error');
    expect(translator.push({ content: 'x' } as never)).toBe('');
  });
});
