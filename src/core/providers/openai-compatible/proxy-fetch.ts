import { createHash } from 'node:crypto';
import { ProviderError } from '../../../shared/errors/index.js';

export function parseProxyUrls(value: unknown): string[] {
  if (typeof value !== 'string') return [];
  const urls: string[] = [];
  for (const part of value.split(/[\s,]+/)) {
    if (!part) continue;
    const url = new URL(part);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new ProviderError('出口代理仅支持 http(s) 地址', '', 'INVALID_REQUEST');
    }
    if (url.username || url.password) {
      throw new ProviderError('出口代理不支持在 URL 中保存凭据', '', 'INVALID_REQUEST');
    }
    urls.push(url.toString().replace(/\/$/, ''));
  }
  return [...new Set(urls)];
}

export async function fetchWithProxy(
  url: string,
  init: RequestInit,
  proxyUrls: string[]
): Promise<Response> {
  if (proxyUrls.length === 0) return fetch(url, init);

  let electronSession: unknown;
  try {
    const electron = await import('electron');
    electronSession = electron.session;
  } catch {
    console.warn('[proxy] Electron session 不可用，请求将不通过代理发送');
    return fetch(url, init);
  }
  if (
    !electronSession ||
    typeof (electronSession as { fromPartition?: unknown }).fromPartition !== 'function'
  ) {
    console.warn('[proxy] Electron session 不可用，请求将不通过代理发送');
    return fetch(url, init);
  }

  const proxyUrl = proxyUrls[Math.floor(Math.random() * proxyUrls.length)];
  const partition = `persist:provider-proxy-${createHash('sha256').update(proxyUrl).digest('hex').slice(0, 20)}`;
  const session = (electronSession as {
    fromPartition: (partition: string) => {
      setProxy: (config: { mode: 'fixed_servers'; proxyRules: string }) => Promise<void>;
    };
  }).fromPartition(partition);
  await session.setProxy({ mode: 'fixed_servers', proxyRules: proxyUrl });
  return fetch(url, { ...init, session } as RequestInit & { session: unknown })
}
