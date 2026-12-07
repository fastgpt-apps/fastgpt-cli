/**
 * 代理旁路：保证 Bun fetch 访问本机回环（CDP 调试端口）与私网实例时不走 HTTP 代理。
 */

const LOOPBACK = ['127.0.0.1', 'localhost', '::1'];
const PRIVATE_HOST_RE =
  /^(10\.|127\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.)|\.(local|internal|lan|localdomain|intra)$/i;

export function ensureProxyBypass(baseUrl?: string): string {
  const hosts = [...LOOPBACK];
  if (baseUrl) {
    try {
      const host = new URL(baseUrl).hostname.replace(/^\[|\]$/g, '');
      if (host && (PRIVATE_HOST_RE.test(host) || host === 'localhost')) {
        hosts.push(host);
      }
    } catch {
      /* ignore */
    }
  }

  const existing = `${process.env.NO_PROXY || ''},${process.env.no_proxy || ''}`
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const merged = [...new Set([...existing, ...hosts])].join(',');
  process.env.NO_PROXY = merged;
  process.env.no_proxy = merged;
  return merged;
}

export function isLoopbackBypassed(): boolean {
  const list = `${process.env.NO_PROXY || ''},${process.env.no_proxy || ''}`
    .split(',')
    .map((s) => s.trim());
  return LOOPBACK.every((h) => list.includes(h));
}

ensureProxyBypass();
