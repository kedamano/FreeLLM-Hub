import { describe, expect, it } from 'vitest';
import { trimMessagesForContext } from '../../src/scheduler/context-trimmer';
import type { GatewayMessage } from '../../src/shared/types';

function message(role: GatewayMessage['role'], content: string, toolCallId?: string): GatewayMessage {
  return {
    role,
    content,
    ...(role === 'tool' ? { toolCallId } : {}),
  };
}

describe('context trimmer', () => {
  it('keeps short conversations unchanged', () => {
    const messages = [message('user', 'hello')];
    const result = trimMessagesForContext(messages, 128000);
    expect(result).toMatchObject({ messages, originalCount: 1, trimmed: false });
  });

  it('drops tool traffic first while preserving system and latest user', () => {
    const messages: GatewayMessage[] = [
      message('system', 'You are helpful.'),
      message('user', 'long question '.repeat(300)),
      message('assistant', 'working'),
      message('tool', 'tool output '.repeat(500), 'call-1'),
      message('assistant', 'tool answer '.repeat(300)),
      message('user', 'latest question'),
    ];
    const result = trimMessagesForContext(messages, 600);
    expect(result.trimmed).toBe(true);
    expect(result.messages[0].role).toBe('system');
    expect(result.messages.at(-1)?.content).toBe('latest question');
    expect(result.messages.some((item) => item.role === 'tool')).toBe(false);
  });

  it('never returns an empty conversation', () => {
    const messages = [message('user', 'huge prompt '.repeat(1000))];
    const result = trimMessagesForContext(messages, 64);
    expect(result.trimmed).toBe(true);
    expect(result.messages).toEqual(messages);
  });
});
