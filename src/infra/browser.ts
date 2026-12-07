/**
 * 唯一 CDP 浏览器引擎（供 env login --scan、wf ui、dev diffcheck 共用）。
 *
 * 修复 v1 全部缺陷：
 * 1. CDP.send 默认 15s 超时 + ws.close 时 reject 全部 pending，杜绝 Promise 永久挂起
 * 2. 使用 mkdtempSync 创建唯一临时 profile，避免并发碰撞
 * 3. 目标域名匹配改用 new URL(base).hostname，完整支持私有化 IP/域名
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { cliError } from '../core/errors.ts';
import { isLoopbackBypassed } from './net-env.ts';

const CHROME_CANDIDATES = [
  process.env.FGPT_CHROME || '',
  process.env.CHROME_PATH || '',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
].filter(Boolean);

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export function pickChrome(): string | null {
  for (const p of CHROME_CANDIDATES) {
    try {
      if (fs.existsSync(p)) return p;
    } catch {
      /* ignore */
    }
  }
  return null;
}

/** 匹配目标页面/Cookie 所属域名（支持 SaaS 与任意私有化 IP/域名） */
export function matchesBaseHost(candidateUrlOrDomain: string, baseUrl: string): boolean {
  try {
    const targetHost = new URL(baseUrl).hostname.toLowerCase();
    const cleaned = candidateUrlOrDomain.replace(/^\./, '').toLowerCase();
    if (cleaned.includes('://')) {
      return new URL(cleaned).hostname.toLowerCase() === targetHost;
    }
    return cleaned === targetHost || targetHost.endsWith('.' + cleaned);
  } catch {
    return false;
  }
}

export class CDP {
  private ws: WebSocket;
  private id = 0;
  private pending = new Map<
    number,
    { resolve: (v: any) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }
  >();
  readonly ready: Promise<void>;

  constructor(wsUrl: string) {
    if (typeof WebSocket === 'undefined') {
      throw cliError('bad_usage', {
        message: `当前运行时 (${process.version}) 不支持全局 WebSocket，无法连接 Chrome CDP`,
        hint: '请升级至 Node.js >= 22，或使用 Bun / 本地编译版 fastgpt 二进制运行扫码登录与 wf ui',
      });
    }
    this.ws = new WebSocket(wsUrl);
    this.ready = new Promise((res, rej) => {
      this.ws.addEventListener('open', () => res(), { once: true });
      this.ws.addEventListener('error', () => rej(new Error('CDP 连接失败')), { once: true });
    });

    this.ws.addEventListener('message', (ev) => {
      let msg: { id?: number; result?: unknown; error?: { message: string } };
      try {
        msg = JSON.parse(String(ev.data));
      } catch {
        return;
      }
      if (msg.id && this.pending.has(msg.id)) {
        const entry = this.pending.get(msg.id)!;
        clearTimeout(entry.timer);
        this.pending.delete(msg.id);
        msg.error ? entry.reject(new Error(msg.error.message)) : entry.resolve(msg.result);
      }
    });

    this.ws.addEventListener('close', () => {
      for (const [, entry] of this.pending) {
        clearTimeout(entry.timer);
        entry.reject(new Error('CDP WebSocket 连接已关闭'));
      }
      this.pending.clear();
    });
  }

  async send<T = any>(method: string, params: Record<string, unknown> = {}, sessionId?: string, timeoutMs = 15_000): Promise<T> {
    await this.ready;
    const id = ++this.id;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`CDP ${method} 超时 (${timeoutMs}ms)`));
        }
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }

  close(): void {
    try {
      this.ws.close();
    } catch {
      /* ignore */
    }
  }
}

export interface BrowserHandle {
  ok: boolean;
  skipped?: string;
  cdp?: CDP;
  sessionId?: string;
  targetId?: string;
  navigate: (url: string) => Promise<void>;
  eval: <T = unknown>(expr: string) => Promise<T | undefined>;
  close: () => void;
}

export async function launchHeadlessBrowser(opts: {
  base: string;
  token?: string | null;
  tag?: string;
  waitMs?: number;
  portBase?: number;
}): Promise<BrowserHandle> {
  const { base, token, tag = 'browser', waitMs = 15_000, portBase = 9300 } = opts;
  const noop = async () => undefined;
  const chromePath = pickChrome();
  if (!chromePath) {
    return { ok: true, skipped: '未找到 Chrome/Chromium', navigate: noop, eval: noop, close: () => {} };
  }

  const port = portBase + Math.floor(Math.random() * 400);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), `fg-${tag}-`));

  let proc: ChildProcess;
  try {
    proc = spawn(
      chromePath,
      [
        '--headless=new',
        `--remote-debugging-port=${port}`,
        `--user-data-dir=${profile}`,
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-gpu',
        '--window-size=1680,1050',
        'about:blank',
      ],
      { stdio: 'ignore' },
    );
  } catch (e) {
    return { ok: true, skipped: `Chrome 启动失败：${(e as Error).message}`, navigate: noop, eval: noop, close: () => {} };
  }

  let closed = false;
  const cleanup = () => {
    if (closed) return;
    closed = true;
    try {
      proc.kill('SIGKILL');
    } catch {
      /* ignore */
    }
    try {
      fs.rmSync(profile, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  };

  let info: { webSocketDebuggerUrl?: string } | null = null;
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(2000) });
      const j = (await res.json().catch(() => null)) as { webSocketDebuggerUrl?: string } | null;
      if (j?.webSocketDebuggerUrl) {
        info = j;
        break;
      }
    } catch {
      /* 端口尚未就绪 */
    }
    await sleep(250);
  }

  if (!info?.webSocketDebuggerUrl) {
    cleanup();
    const proxyHint = !isLoopbackBypassed() ? '（请检查 NO_PROXY 是否包含 127.0.0.1）' : '';
    return { ok: true, skipped: `Chrome 调试端口超时${proxyHint}`, navigate: noop, eval: noop, close: () => {} };
  }

  let cdp: CDP;
  try {
    cdp = new CDP(info.webSocketDebuggerUrl);
    await cdp.ready;
    const { targetId } = await cdp.send<{ targetId: string }>('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await cdp.send<{ sessionId: string }>('Target.attachToTarget', { targetId, flatten: true });
    await cdp.send('Network.enable', {}, sessionId);
    await cdp.send('Page.enable', {}, sessionId);
    await cdp.send('Runtime.enable', {}, sessionId);

    if (token) {
      const parsed = new URL(base);
      const secure = parsed.protocol === 'https:';
      await cdp
        .send('Network.setCookie', { name: 'fastgpt_token', value: token, url: base.replace(/\/$/, '') + '/', path: '/' }, sessionId)
        .catch(() => {});
      await cdp
        .send('Network.setCookie', { name: 'fastgpt_token', value: token, domain: parsed.hostname, path: '/', secure }, sessionId)
        .catch(() => {});
    }

    return {
      ok: true,
      cdp,
      sessionId,
      targetId,
      navigate: async (url) => {
        await cdp.send('Page.navigate', { url }, sessionId).catch(() => {});
      },
      eval: async <T = unknown>(expression: string) => {
        try {
          const r = await cdp.send<{ result?: { value: T } }>('Runtime.evaluate', { expression, returnByValue: true }, sessionId);
          return r.result?.value;
        } catch {
          return undefined;
        }
      },
      close: () => {
        cdp.send('Target.closeTarget', { targetId }).catch(() => {});
        cdp.close();
        cleanup();
      },
    };
  } catch (e) {
    cleanup();
    return { ok: true, skipped: `CDP 初始化失败：${(e as Error).message}`, navigate: noop, eval: noop, close: () => {} };
  }
}
