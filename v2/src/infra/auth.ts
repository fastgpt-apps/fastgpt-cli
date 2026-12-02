/**
 * 认证与登录基础设施：
 * - 密码登录（preLogin + SHA-256 + Set-Cookie 提取 fastgpt_token）
 * - 扫码登录（复用唯一 browser.ts CDP 引擎 + matchesBaseHost 支持任意私有化部署）
 * - 交互式无回显密码输入
 * - 官网/文档误填域名检测
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { cliError, CliError } from '../core/errors.ts';
import type { FastGPTClient } from './client.ts';
import { ensureAccountHome } from './account.ts';
import { CDP, matchesBaseHost, pickChrome, sleep } from './browser.ts';

export const WEBSITE_TO_PRESET: Record<string, 'cn' | 'global'> = {
  'fastgpt.cn': 'cn',
  'www.fastgpt.cn': 'cn',
  'doc.fastgpt.cn': 'cn',
  'docs.fastgpt.cn': 'cn',
  'fastgpt.io': 'global',
  'www.fastgpt.io': 'global',
  'doc.fastgpt.io': 'global',
  'docs.fastgpt.io': 'global',
  'fastgpt.run': 'global',
};

export function detectWebsitePreset(url: string): 'cn' | 'global' | null {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return WEBSITE_TO_PRESET[host] ?? null;
  } catch {
    return null;
  }
}

export function sha256(s: string): string {
  return crypto.createHash('sha256').update(s).digest('hex');
}

export function isAuthError(err: unknown): boolean {
  if (!(err instanceof CliError)) return false;
  return err.subtype === 'not_logged_in' || err.code === 401 || err.statusText === 'unAuthorization';
}

/** 密码登录并写入当前账号 cookies.json */
export async function passwordLogin(
  client: FastGPTClient,
  username: string,
  password: string,
): Promise<Record<string, unknown>> {
  const pre = await client.get<{ code?: string }>(
    `/api/support/user/account/preLogin?username=${encodeURIComponent(username)}`,
    { auth: false },
  );
  if (!pre?.code) {
    throw cliError('login_failed', { message: 'preLogin 未返回一次性校验码' });
  }

  let res: Response;
  try {
    res = await fetch(client.requireBase() + '/api/support/user/account/loginByPassword', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'fastgpt-web-request': 'fastgpt' },
      body: JSON.stringify({
        username,
        password: sha256(password),
        language: 'zh-CN',
        code: pre.code,
      }),
      signal: AbortSignal.timeout(30_000),
    });
  } catch (e) {
    throw cliError('network_error', { details: { url: '/api/support/user/account/loginByPassword', reason: (e as Error).message } });
  }

  const setCookies = res.headers.getSetCookie?.() ?? [];
  let token: string | null = null;
  for (const line of setCookies) {
    const m = /fastgpt_token=([^;]+)/.exec(line);
    if (m?.[1]) token = m[1];
  }

  const json = (await res.json().catch(() => ({}))) as { code?: number; message?: string; data?: { user?: Record<string, unknown> } };
  if (json.code !== 200) {
    const MAP: Record<string, string> = {
      'common:code_error.account_error': '账号或密码错误',
      'common:code_error.code_error': '验证码错误或已过期',
      'common:code_error.account_not_exist': '账号不存在',
    };
    const msg = (json.message && MAP[json.message]) || json.message || '登录失败';
    throw cliError('login_failed', { message: msg, code: json.code });
  }
  if (!token) {
    throw cliError('login_failed', { message: '登录接口成功但响应头未包含 fastgpt_token' });
  }
  client.setCookie('fastgpt_token', token);
  return json.data?.user ?? { username };
}

export async function checkAuth(client: FastGPTClient): Promise<Record<string, unknown> | null> {
  if (!client.cookieHeader) return null;
  try {
    return await client.get<Record<string, unknown>>('/api/support/user/account/tokenLogin', { timeoutMs: 10_000 });
  } catch (e) {
    if (isAuthError(e)) return null;
    throw e;
  }
}

/**
 * 扫码登录：支持阻塞模式与 --no-wait 非阻塞 split-flow（专供 Agent）。
 * 域名匹配改用 matchesBaseHost(url, base)，完整兼容私有化 IP 与内网域名。
 */
export async function scanLogin(
  client: FastGPTClient,
  opts: { timeoutSec?: number; noWait?: boolean } = {},
): Promise<Record<string, unknown>> {
  const { timeoutSec = 240, noWait = false } = opts;
  const chrome = pickChrome();
  if (!chrome) {
    throw cliError('login_failed', {
      message: '未找到 Chrome/Chromium，请设置 CHROME_PATH 或改用 --user/--pass 密码登录',
    });
  }

  const base = client.requireBase();
  const port = 9400 + Math.floor(Math.random() * 400);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'fg-scan-'));

  const proc = spawn(
    chrome,
    [
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profile}`,
      '--no-first-run',
      '--no-default-browser-check',
      `${base}/login`,
    ],
    { stdio: 'ignore', detached: true },
  );
  if (noWait) proc.unref();

  let cdp: CDP | null = null;
  let keepAlive = false;

  try {
    // 等待调试端口真正返回有效 JSON（防止代理 502 空体误判）
    let ready = false;
    for (let i = 0; i < 60; i++) {
      try {
        const r = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(2000) });
        const j = (await r.json().catch(() => null)) as { webSocketDebuggerUrl?: string } | null;
        if (j?.webSocketDebuggerUrl) {
          ready = true;
          break;
        }
      } catch {
        /* 继续等待 */
      }
      await sleep(300);
    }
    if (!ready) throw cliError('network_error', { message: '浏览器调试端口未就绪' });

    // 查找目标登录页（按 base hostname 匹配，支持私有化部署）
    let target: { type?: string; url?: string; webSocketDebuggerUrl?: string } | undefined;
    for (let i = 0; i < 30; i++) {
      const list = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as Array<{
        type?: string;
        url?: string;
        webSocketDebuggerUrl?: string;
      }>;
      target = list.find((t) => t.type === 'page' && t.url && matchesBaseHost(t.url, base));
      if (target?.webSocketDebuggerUrl) break;
      await sleep(400);
    }
    if (!target?.webSocketDebuggerUrl) {
      throw cliError('login_failed', { message: `未找到目标登录页面（${base}/login）` });
    }

    cdp = new CDP(target.webSocketDebuggerUrl);
    await cdp.send('Network.enable');

    if (noWait) {
      const sessionId = String(port);
      ensureAccountHome(client.home);
      const sessionFile = path.join(client.home, `scan-${sessionId}.json`);
      fs.writeFileSync(
        sessionFile,
        JSON.stringify(
          { sessionId, port, profile, pid: proc.pid, base, createdAt: Date.now() },
          null,
          2,
        ),
        { mode: 0o600 },
      );
      keepAlive = true;
      return {
        ok: true,
        noWait: true,
        sessionId,
        url: `${base}/login`,
        message: '浏览器已打开，请在浏览器中完成扫码登录',
        next: `fastgpt env login --scan --wait --session-id ${sessionId}`,
      };
    }

    const deadline = Date.now() + timeoutSec * 1000;
    while (Date.now() < deadline) {
      await sleep(1000);
      const { cookies } = await cdp.send<{ cookies: Array<{ name: string; value: string; domain: string }> }>(
        'Network.getAllCookies',
      );
      const tok = cookies.find((c) => c.name === 'fastgpt_token' && matchesBaseHost(c.domain, base));
      if (tok?.value) {
        client.setCookie('fastgpt_token', tok.value);
        cdp.close();
        const me = await client.get<Record<string, unknown>>('/api/support/user/account/tokenLogin');
        return { ok: true, user: me };
      }
    }
    throw cliError('scan_timeout', { details: { timeoutSec } });
  } finally {
    try {
      cdp?.close();
    } catch {
      /* ignore */
    }
    if (!keepAlive) {
      try {
        proc.kill('SIGTERM');
      } catch {
        /* ignore */
      }
      await sleep(200);
      try {
        fs.rmSync(profile, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  }
}

/** 继续一个 --no-wait 发起的扫码会话 */
export async function resumeScan(
  client: FastGPTClient,
  sessionId: string,
  opts: { timeoutSec?: number } = {},
): Promise<Record<string, unknown>> {
  const { timeoutSec = 240 } = opts;
  const sessionFile = path.join(client.home, `scan-${sessionId}.json`);
  if (!fs.existsSync(sessionFile)) {
    throw cliError('scan_session_missing', { details: { sessionId } });
  }
  const sess = JSON.parse(fs.readFileSync(sessionFile, 'utf8')) as {
    port: number;
    profile: string;
    pid?: number;
    base: string;
  };

  try {
    const r = await fetch(`http://127.0.0.1:${sess.port}/json/version`, { signal: AbortSignal.timeout(2000) });
    if (!r.ok) throw new Error('expired');
  } catch {
    throw cliError('scan_session_missing', {
      message: '扫码浏览器会话已关闭或过期，请重新发起扫码登录',
      details: { sessionId },
    });
  }

  const list = (await (await fetch(`http://127.0.0.1:${sess.port}/json/list`)).json()) as Array<{
    type?: string;
    url?: string;
    webSocketDebuggerUrl?: string;
  }>;
  const target =
    list.find((t) => t.type === 'page' && t.url && matchesBaseHost(t.url, sess.base)) ??
    list.find((t) => t.type === 'page');
  if (!target?.webSocketDebuggerUrl) {
    throw cliError('login_failed', { message: '未找到扫码页面' });
  }

  const cdp = new CDP(target.webSocketDebuggerUrl);
  try {
    await cdp.send('Network.enable');
    const deadline = Date.now() + timeoutSec * 1000;
    while (Date.now() < deadline) {
      await sleep(1000);
      const { cookies } = await cdp.send<{ cookies: Array<{ name: string; value: string; domain: string }> }>(
        'Network.getAllCookies',
      );
      const tok = cookies.find((c) => c.name === 'fastgpt_token' && matchesBaseHost(c.domain, sess.base));
      if (tok?.value) {
        client.setCookie('fastgpt_token', tok.value);
        cdp.close();
        try { fs.unlinkSync(sessionFile); } catch {}
        if (sess.pid) { try { process.kill(sess.pid, 'SIGTERM'); } catch {} }
        try { fs.rmSync(sess.profile, { recursive: true, force: true }); } catch {}
        const me = await client.get<Record<string, unknown>>('/api/support/user/account/tokenLogin');
        return { ok: true, user: me };
      }
    }
    throw cliError('scan_timeout', { details: { sessionId, timeoutSec } });
  } finally {
    try { cdp.close(); } catch {}
  }
}

/** 交互式无回显密码读取（仅 TTY 下使用） */
export async function readSecretFromTty(promptText: string): Promise<string> {
  if (!process.stdin.isTTY) {
    throw cliError('missing_argument', {
      message: '非交互终端下请通过 --user 和 --pass 传参，或使用 --scan --no-wait 扫码',
    });
  }
  process.stderr.write(promptText);
  return new Promise<string>((resolve, reject) => {
    const stdin = process.stdin;
    const prevRaw = stdin.isRaw;
    stdin.setRawMode(true);
    stdin.resume();
    let buf = '';

    const onData = (chunk: Buffer) => {
      const s = chunk.toString('utf8');
      for (const ch of s) {
        if (ch === '\r' || ch === '\n') {
          cleanup();
          process.stderr.write('\n');
          resolve(buf);
          return;
        }
        if (ch === '\u0003') {
          cleanup();
          process.stderr.write('\n');
          reject(cliError('bad_usage', { message: '已取消输入' }));
          return;
        }
        if (ch === '\u007f' || ch === '\b') {
          if (buf.length > 0) buf = buf.slice(0, -1);
          continue;
        }
        buf += ch;
      }
    };

    const cleanup = () => {
      stdin.off('data', onData);
      stdin.setRawMode(Boolean(prevRaw));
      stdin.pause();
    };

    stdin.on('data', onData);
  });
}
