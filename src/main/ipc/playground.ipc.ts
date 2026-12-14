import { registerIpcHandler } from './handle.js';
import { chatWithGateway, type GatewayChatTarget } from '../services/gateway-chat.js';
import type { GatewayManager } from '../gateway/gateway-manager.js';
import type { PlaygroundChatInput, PlaygroundChatResult } from '../../shared/types/observability.js';

/**
 * Send one Playground turn to the local gateway. The renderer never holds the gateway
 * token: this handler builds the loopback target in the main process, mirroring the audit
 * replay path, and the shared gateway-chat engine handles the wire protocol.
 */
export async function runPlaygroundChat(
  gateway: Pick<GatewayManager, 'getGatewayUrl' | 'getToken' | 'getStatus'>,
  input: PlaygroundChatInput
): Promise<PlaygroundChatResult> {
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
      error: '网关未运行，请先在设置中启动网关',
    };
  }

  const target: GatewayChatTarget = { url, token: gateway.getToken() };
  return chatWithGateway({
    target,
    dialect: input.dialect,
    history: input.history ?? [],
    message: input.message,
    model: input.model,
    maxTokens: input.maxTokens,
    temperature: input.temperature,
    stream: input.stream,
  });
}

export function registerPlaygroundIpc(gateway: GatewayManager): void {
  registerIpcHandler('playground:chat', async (_e, input?: unknown) =>
    runPlaygroundChat(gateway, (input ?? {}) as PlaygroundChatInput)
  );
}
