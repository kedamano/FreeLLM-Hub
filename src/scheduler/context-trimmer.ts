import type { GatewayMessage } from '../shared/types/index.js';
import { estimateMessagesTokens } from '../usage/tokenizer.js';

export interface ContextTrimResult {
  messages: GatewayMessage[];
  originalCount: number;
  estimatedTokens: number;
  trimmed: boolean;
}

const SAFETY_RATIO = 0.85;

export function trimMessagesForContext(
  messages: GatewayMessage[],
  contextWindow: number,
  maxOutputTokens?: number
): ContextTrimResult {
  const outputBudget = Math.max(0, maxOutputTokens ?? 0);
  const usableTokens = Math.max(
    128,
    Math.floor((contextWindow - outputBudget) * SAFETY_RATIO)
  );
  const originalCount = messages.length;

  if (estimateMessagesTokens(messages) <= usableTokens || messages.length === 0) {
    return {
      messages,
      originalCount,
      estimatedTokens: estimateMessagesTokens(messages),
      trimmed: false,
    };
  }

  const firstSystem = messages.findIndex((message) => message.role === 'system');
  const lastUserIndex = findLastIndex(messages, (message) => message.role === 'user');
  const protectedIndexes = new Set<number>();
  if (firstSystem >= 0) protectedIndexes.add(firstSystem);
  if (lastUserIndex >= 0) protectedIndexes.add(lastUserIndex);

  const removable = messages
    .map((message, index) => ({ message, index }))
    .filter(({ index }) => !protectedIndexes.has(index))
    .sort((a, b) => toolRemovalPriority(b.message) - toolRemovalPriority(a.message) || a.index - b.index);

  const excluded = new Set<number>();
  for (const item of removable) {
    const candidate = messages.filter((_, index) => !excluded.has(index));
    if (estimateMessagesTokens(candidate) <= usableTokens) break;
    excluded.add(item.index);
    if (item.message.role === 'tool') {
      const requestIndex = messages.findIndex(
        (message, index) =>
          index < item.index &&
          message.role === 'assistant' &&
          (message.toolCalls ?? []).some((call) => call.id === messageToolCallId(item.message))
      );
      if (requestIndex >= 0 && !protectedIndexes.has(requestIndex)) excluded.add(requestIndex);
    }
    if (item.message.role === 'assistant' && item.message.toolCalls?.length) {
      for (let index = item.index + 1; index < messages.length; index++) {
        if (messages[index].role === 'tool') excluded.add(index);
      }
    }
  }

  const trimmedMessages = messages.filter((_, index) => !excluded.has(index));
  if (trimmedMessages.length === 0 && messages.length > 0) {
    const fallback = [messages[0]];
    if (lastUserIndex > 0) fallback.push(messages[lastUserIndex]);
    return {
      messages: fallback,
      originalCount,
      estimatedTokens: estimateMessagesTokens(fallback),
      trimmed: true,
    };
  }

  return {
    messages: trimmedMessages,
    originalCount,
    estimatedTokens: estimateMessagesTokens(trimmedMessages),
    trimmed:
      excluded.size > 0 ||
      trimmedMessages.length < originalCount ||
      trimmedMessages !== messages,
  };
}

function messageToolCallId(message: GatewayMessage): string | undefined {
  return message.toolCallId;
}

function toolRemovalPriority(message: GatewayMessage): number {
  if (message.role === 'tool') return 3;
  if (message.role === 'assistant' && message.toolCalls?.length) return 2;
  if (message.role === 'assistant') return 1;
  return 0;
}

function findLastIndex<T>(items: T[], predicate: (item: T) => boolean): number {
  for (let index = items.length - 1; index >= 0; index--) {
    if (predicate(items[index])) return index;
  }
  return -1;
}
