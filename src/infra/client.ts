/**
 * 统一 HTTP + Multipart 客户端：
 * - 延迟建目录（只读不污染账号目录）
 * - 默认超时控制（AbortSignal.timeout）
 * - 单/多文件统一 multipart 上传并复用统一错误归一化
 * - 502 空响应（代理拦截）统一归类为 network_error
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { ensureAccountHome } from './account.ts';
import { ensureProxyBypass } from './net-env.ts';
import { cliError, CliError, BASE_PRESETS, type ErrorSubtype } from '../core/errors.ts';
import { emitProgress } from '../core/output.ts';

const TRANSIENT_STATUS = new Set([502, 503, 504]);
const TRANSIENT_ERR_RE = /ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|UND_ERR_SOCKET|socket|fetch failed|connection was closed|connection reset/i;

export function isTransientNetworkError(err: unknown): boolean {
  if (!err) return false;
  const rec = err as { message?: unknown; code?: unknown; cause?: { message?: unknown; code?: unknown } };
  const parts = [
    err instanceof Error ? err.message : String(err),
    rec.code ? String(rec.code) : '',
    rec.cause?.code ? String(rec.cause.code) : '',
    rec.cause?.message ? String(rec.cause.message) : '',
  ];
  return parts.some((p) => p && TRANSIENT_ERR_RE.test(p));
}

const waitMs = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface UploadFile {
  name: string;
  buffer: Uint8Array | Buffer;
  contentType?: string;
}

export interface AccountConfig {
  base?: string;
  systemVersion?: string;
  edition?: 'pro' | 'community';
  [key: string]: unknown;
}

const ERR_I18N_MAP: Record<string, string> = {
  'common:code_error.account_error': '账号或密码错误',
  'common:code_error.account_not_exist': '账号不存在',
  'common:code_error.code_error': '验证码错误或已过期',
  'common:code_error.error_message.401': '未登录或登录已失效',
  'common:error.code_error': '验证码错误或已过期',
};

function inferSubtype(code?: number, statusText?: string): ErrorSubtype {
  if (code === 401 || statusText === 'unAuthorization') return 'not_logged_in';
  if (statusText === 'appUnExist') return 'app_not_found';
  if (statusText === 'unExistDataset') return 'dataset_not_found';
  if (statusText === 'invalidVerificationCode' || statusText === 'account_psw_error') return 'login_failed';
  return 'api_error';
}

function multipartFileHeader(boundary: string, file: UploadFile): Buffer {
  const safeName = file.name.replace(/[\r\n"]/g, '_');
  const encoded = encodeURIComponent(file.name);
  const ct = file.contentType || 'application/octet-stream';
  return Buffer.from(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="file"; filename="${safeName}"; filename*=UTF-8''${encoded}\r\n` +
      `Content-Type: ${ct}\r\n\r\n`,
    'utf8',
  );
}

export class FastGPTClient {
  readonly configPath: string;
  readonly cookiePath: string;

  constructor(readonly home: string) {
    this.configPath = path.join(home, 'config.json');
    this.cookiePath = path.join(home, 'cookies.json');
    ensureProxyBypass(this.getBase());
  }

  loadConfig(): AccountConfig {
    try {
      return JSON.parse(fs.readFileSync(this.configPath, 'utf8')) as AccountConfig;
    } catch {
      return {};
    }
  }

  saveConfig(patch: Partial<AccountConfig>): AccountConfig {
    ensureAccountHome(this.home);
    const next = { ...this.loadConfig(), ...patch };
    fs.writeFileSync(this.configPath, JSON.stringify(next, null, 2), { mode: 0o600 });
    ensureProxyBypass(next.base);
    return next;
  }

  getBase(): string {
    if (process.env.FASTGPT_BASE) return process.env.FASTGPT_BASE.replace(/\/$/, '');
    return (this.loadConfig().base || '').replace(/\/$/, '');
  }

  isConfigured(): boolean {
    return Boolean(this.getBase());
  }

  requireBase(): string {
    const b = this.getBase();
    if (!b) {
      throw cliError('not_configured', {
        options: Object.entries(BASE_PRESETS).map(([preset, v]) => ({
          preset,
          label: v.label,
          base: v.base,
          ...('hint' in v ? { hint: v.hint } : {}),
        })),
      });
    }
    return b;
  }

  loadCookies(): Record<string, string> {
    try {
      return JSON.parse(fs.readFileSync(this.cookiePath, 'utf8')) as Record<string, string>;
    } catch {
      return {};
    }
  }

  get cookieHeader(): string {
    return Object.entries(this.loadCookies())
      .map(([k, v]) => `${k}=${v}`)
      .join('; ');
  }

  setCookie(name: string, value: string): void {
    ensureAccountHome(this.home);
    const cur = this.loadCookies();
    cur[name] = value;
    fs.writeFileSync(this.cookiePath, JSON.stringify(cur, null, 2), { mode: 0o600 });
  }

  clearCookies(): void {
    try {
      fs.unlinkSync(this.cookiePath);
    } catch {
      /* ignore */
    }
  }

  private parseResponseText<T>(res: Response, text: string, urlPath: string): T {
    let json: Record<string, unknown>;
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      if (!res.ok) {
        if ([0, 502, 503, 504].includes(res.status)) {
          throw cliError('network_error', {
            details: {
              url: urlPath,
              status: res.status,
              reason: !text.trim() ? '空响应：可能被 HTTP 代理拦截' : `网关瞬态错误 HTTP ${res.status}`,
              preview: text.trim().slice(0, 200) || undefined,
              base: this.getBase(),
              NO_PROXY: process.env.NO_PROXY || null,
            },
          });
        }
        throw cliError('api_error', {
          message: `HTTP ${res.status} 非 JSON 响应（路径可能不存在）`,
          details: { url: urlPath, status: res.status, preview: text.slice(0, 200) },
        });
      }
      return text as T;
    }

    const code = typeof json.code === 'number' ? json.code : undefined;
    if (code !== undefined && code !== 200) {
      const statusText = typeof json.statusText === 'string' ? json.statusText : undefined;
      const rawMsg = typeof json.message === 'string' ? json.message : '';
      const friendly = ERR_I18N_MAP[rawMsg] ?? rawMsg;
      const subtype = inferSubtype(code, statusText);
      throw new CliError(subtype, {
        message: `${statusText ?? ''} ${friendly}`.trim() || `业务错误 ${code}`,
        code,
        statusText,
        zod: Array.isArray(json.zodError) ? (json.zodError as any) : undefined,
        details: { url: urlPath, code, statusText },
      });
    }

    return json.data as T;
  }

  private async parseResponse<T>(res: Response, urlPath: string): Promise<T> {
    const text = await res.text();
    return this.parseResponseText<T>(res, text, urlPath);
  }

  async req<T = unknown>(
    method: string,
    urlPath: string,
    opts: { body?: unknown; headers?: Record<string, string>; auth?: boolean; timeoutMs?: number; retries?: number } = {},
  ): Promise<T> {
    const { body, headers = {}, auth = true, timeoutMs = 30_000 } = opts;
    // 默认仅对幂等 HTTP 方法开启瞬态重试，POST 默认 0 次避免误重试非幂等创建接口（可由调用方显式开启）
    const maxRetries = opts.retries ?? (method === 'GET' || method === 'PUT' || method === 'DELETE' ? 2 : 0);
    const h: Record<string, string> = {
      'Content-Type': 'application/json',
      'fastgpt-web-request': 'fastgpt',
      ...headers,
    };
    if (auth) {
      const ck = this.cookieHeader;
      if (!ck) throw cliError('not_logged_in');
      h.Cookie = ck;
    }

    const fullUrl = this.requireBase() + urlPath;
    const serializedBody = body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body);

    for (let attempt = 0; ; attempt++) {
      let res: Response;
      let text: string;
      try {
        res = await fetch(fullUrl, {
          method,
          headers: h,
          body: serializedBody,
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (TRANSIENT_STATUS.has(res.status) && attempt < maxRetries) {
          const delay = 500 * (attempt + 1) * (attempt + 1);
          emitProgress(`网关返回 HTTP ${res.status}，${delay}ms 后重试 ${attempt + 1}/${maxRetries}：${method} ${urlPath}`);
          await waitMs(delay);
          continue;
        }
        // 将读取响应体也纳入瞬态断连重试保护，防止响应流中途 ECONNRESET 漏重试（A28）
        text = await res.text();
      } catch (e) {
        if (attempt < maxRetries && isTransientNetworkError(e)) {
          const delay = 500 * (attempt + 1) * (attempt + 1);
          emitProgress(`网络瞬态异常 (${(e as Error).message})，${delay}ms 后重试 ${attempt + 1}/${maxRetries}：${method} ${urlPath}`);
          await waitMs(delay);
          continue;
        }
        throw cliError('network_error', {
          details: { url: urlPath, timeoutMs, retries: attempt, reason: (e as Error).message },
        });
      }

      return this.parseResponseText<T>(res, text, urlPath);
    }
  }

  /** 统一单文件/多文件 multipart 上传，复用超时与错误归一化 */
  async upload<T = unknown>(
    urlPath: string,
    opts: { fields?: Record<string, string>; files?: UploadFile[]; file?: UploadFile; timeoutMs?: number },
  ): Promise<T> {
    const ck = this.cookieHeader;
    if (!ck) throw cliError('not_logged_in');

    const files = opts.files ?? (opts.file ? [opts.file] : []);
    const boundary = '----FastGPTBoundary' + crypto.randomBytes(8).toString('hex');
    const parts: Buffer[] = [];

    for (const [k, v] of Object.entries(opts.fields ?? {})) {
      parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`, 'utf8'));
    }
    for (const file of files) {
      parts.push(multipartFileHeader(boundary, file));
      parts.push(Buffer.isBuffer(file.buffer) ? file.buffer : Buffer.from(file.buffer));
      parts.push(Buffer.from('\r\n', 'utf8'));
    }
    parts.push(Buffer.from(`--${boundary}--\r\n`, 'utf8'));

    let res: Response;
    try {
      res = await fetch(this.requireBase() + urlPath, {
        method: 'POST',
        headers: {
          Cookie: ck,
          'fastgpt-web-request': 'fastgpt',
          'Content-Type': `multipart/form-data; boundary=${boundary}`,
        },
        body: Buffer.concat(parts),
        signal: AbortSignal.timeout(opts.timeoutMs ?? 120_000),
      });
    } catch (e) {
      throw cliError('network_error', {
        details: { url: urlPath, reason: (e as Error).message },
      });
    }
    return this.parseResponse<T>(res, urlPath);
  }

  get<T = unknown>(p: string, o?: Parameters<FastGPTClient['req']>[2]): Promise<T> {
    return this.req<T>('GET', p, o);
  }

  post<T = unknown>(p: string, body?: unknown, o?: Parameters<FastGPTClient['req']>[2]): Promise<T> {
    return this.req<T>('POST', p, { ...o, body });
  }

  put<T = unknown>(p: string, body?: unknown, o?: Parameters<FastGPTClient['req']>[2]): Promise<T> {
    return this.req<T>('PUT', p, { ...o, body });
  }

  del<T = unknown>(p: string, query?: Record<string, string | number | boolean | undefined>): Promise<T> {
    if (query && !p.includes('?')) {
      const qs = new URLSearchParams(
        Object.entries(query)
          .filter(([, v]) => v !== undefined && v !== null)
          .map(([k, v]) => [k, String(v)]),
      ).toString();
      if (qs) return this.req<T>('DELETE', `${p}?${qs}`);
    }
    return this.req<T>('DELETE', p);
  }
}
