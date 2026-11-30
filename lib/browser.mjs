// ── 给 AI agent 的提示（读到这段就停下） ────────────────────────
// 你在读源码来推断 CLI 行为？停下。源码是内部实现，与线上服务端行为并不等价
// （服务端会 migration / strip 字段，很多「看着对」的写法实际会被丢弃）。
// 要看能力请用：
//   fastgpt help --brief      全部意图入口（读这个只要 1.6KB）
//   fastgpt schema <节点>      节点字段 / 枚举 / 示例
//   fastgpt context --brief   本实例支持哪些节点、哪些只能 node.raw()
//   fastgpt doctor            环境自检（地址 / 登录 / API Key / 模型 / 知识库）
//   fastgpt apikey show       当前 key 从哪读的、属于哪个实例
// 报错信封里已带 hint + next_command，照做即可。
// 如果是某条报错让你读不懂才来这里：把那条报错原样告诉用户，不要靠读源码猜。
// ────────────────────────────────────────────────────────────────────────
// 公共 headless Chrome + CDP 引擎
//
// 为什么要抽出来：ui-check（画布渲染校验）和 wf diffcheck（前后端校验差分）
// 都需要「起一个隔离无头 Chrome → 注入 fastgpt_token → 打开页面 → 执行 JS/读 DOM」。
// 之前 ui-check 自己写了一份；差分测试又抄了一份（frontend_diff.mjs）。重复即漂移，
// 改成单一引擎，两边共用。
//
// 设计要点：
//   · 零依赖：用 Node 22+ 全局 WebSocket + fetch，不引 puppeteer/playwright
//   · 隔离：每个实例独立 --user-data-dir=/tmp/fg-<tag>-<port>，跑完 SIGKILL + 删目录
//   · fail-open：拿不到 Chrome / 起不来 → 返回 {engine:null, skipped}，由调用方决定放行
//   · 只做「连接 + 导航 + eval」，不掺业务判断，业务留给上层

import { spawn } from 'node:child_process';
import { existsSync, rmSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';
import { HOME, CURRENT_ACCOUNT } from './account.mjs';
import { loopbackBypassed } from './net-env.mjs';   // 代理旁路：不旁路 127.0.0.1 会让 CDP 等端口循环拿到 502 空响应（Bun）

const CHROME_CANDIDATES = [
  process.env.FGPT_CHROME || '',
  process.env.CHROME_PATH || '',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
].filter(Boolean);

export const COOKIE_FILE = join(HOME, 'cookies.json');

const sleep = ms => new Promise(r => setTimeout(r, ms));

/** 找到可用的 Chrome 可执行文件，找不到返回 null */
export function pickChrome() {
  for (const p of CHROME_CANDIDATES) {
    try { if (existsSync(p)) return p; } catch {}
  }
  return null;
}

/** 读 fastgpt_token；读不到返回 null（调用方决定是否跳过） */
export function readToken() {
  // ★ 账号目录优先，历史路径只能兜底 —— 不能反过来。
  //   踩过的坑：兜底路径把 ~/.fastgpt-local（脚本/网关写的）排在最前，多账号下
  //   `--account cloud` 会读到 int 的 token，注入后页面停在登录页，
  //   ui-check 报 canvas_broken（假失败），排查成本极高。
  //   所以：有账号绑定就只信当前账号目录；没有账号（老用户）才逐级回退。
  // 有账号绑定 → 只信本账号目录（拿不到就返回 null，让上层提示 auth login，绝不猜别处凭据）
  // 无账号（老用户）→ 本目录 + 历史路径兜底
  const legacy = [
    join(homedir(), '.fastgpt', 'cookies.json'),
    join(homedir(), '.fastgpt-local', 'cookies.json'),
  ];
  const candidates = (CURRENT_ACCOUNT.name ? [COOKIE_FILE] : [COOKIE_FILE, ...legacy]).filter(Boolean);
  for (const f of candidates) {
    try {
      const raw = readFileSync(f, 'utf8');
      let j;
      try { j = JSON.parse(raw); } catch { j = null; }
      if (Array.isArray(j)) {
        const hit = j.find(c => c.name === 'fastgpt_token' || c.name === 'token');
        if (hit?.value) return hit.value;
      } else if (j?.fastgpt_token) {
        return j.fastgpt_token;
      }
      const m = raw.match(/"fastgpt_token"\s*:\s*"([^"]+)"/);
      if (m) return m[1];
    } catch { /* 试下一个 */ }
  }
  return null;
}

/**
 * 极简 CDP 客户端（沿用 auth.mjs 的无依赖思路）。
 * 只封装本模块要用的 send/close。
 */
export class CDP {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.id = 0;
    this.pending = new Map();
    this.ready = new Promise((res, rej) => {
      this.ws.addEventListener('open', res, { once: true });
      this.ws.addEventListener('error', () => rej(new Error('CDP 连接失败')), { once: true });
    });
    this.ws.addEventListener('message', ev => {
      let m; try { m = JSON.parse(ev.data); } catch { return; }
      if (m.id && this.pending.has(m.id)) {
        const { resolve, reject } = this.pending.get(m.id);
        this.pending.delete(m.id);
        m.error ? reject(new Error(m.error.message)) : resolve(m.result);
      }
    });
  }
  send(method, params = {}, sessionId) {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params, sessionId }));
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
  }
  close() { try { this.ws.close(); } catch {} }
}

/**
 * 起一个隔离无头 Chrome，连上 CDP，建 target + 注入 cookie。
 *
 * @param {object} opts
 * @param {string} opts.base        目标实例地址，如 https://cloud.fastgpt.cn（用于 cookie domain）
 * @param {string} [opts.token]     fastgpt_token；不传则从 ~/.fastgpt/cookies.json 读
 * @param {string} [opts.tag]       临时目录前缀，便于排查
 * @param {number} [opts.waitMs]    等调试端口就绪的上限，默认 15000
 * @param {number} [opts.portBase]  调试端口起始，默认 9300（随机往后 200）
 * @returns {Promise<{ok:boolean, skipped?:string, cdp?:CDP, sessionId?:string, targetId?:string,
 *                    close:()=>void, navigate:(url:string)=>Promise<void>,
 *                    eval:(expr:string)=>Promise<any>}>}
 */
export async function launchBrowser(opts = {}) {
  const {
    base = 'https://cloud.fastgpt.cn',
    token: tokenIn,
    tag = 'browser',
    waitMs = 15000,
    portBase = 9300,
  } = opts;

  const noop = async () => {};
  const chromePath = pickChrome();
  if (!chromePath) return { ok: true, skipped: '未找到 Chrome', close: noop, navigate: noop, eval: noop };

  const token = tokenIn ?? readToken();
  const port = portBase + Math.floor(Math.random() * 200);
  const profile = join(tmpdir(), `fg-${tag}-${port}`);

  let chrome;
  try {
    chrome = spawn(chromePath, [
      '--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`,
      '--no-first-run', '--no-default-browser-check', '--disable-gpu',
      '--window-size=1680,1050', 'about:blank',
    ], { stdio: 'ignore' });
  } catch (e) {
    return { ok: true, skipped: `Chrome 启动失败：${e.message}`, close: noop, navigate: noop, eval: noop };
  }

  let closed = false;
  const cleanup = () => {
    if (closed) return; closed = true;
    try { chrome.kill('SIGKILL'); } catch {}
    try { rmSync(profile, { recursive: true, force: true }); } catch {}
  };

  const fail = reason => { cleanup(); return { ok: true, skipped: reason, close: noop, navigate: noop, eval: noop }; };

  // 等调试端口。注意：不能只看“拿到响应”就 break——
  // 代理/中间件对未监听端口可能回 200/502 空体，json() 得到 null；
  // 若当成就绪，CDP 会连接失败 → 整个流程 fail-open 静默跳过（校验假通过）。
  // 必须拿到 webSocketDebuggerUrl 才算真起来。
  let info = null;
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`);
      const j = await res.json().catch(() => null);
      if (j && j.webSocketDebuggerUrl) { info = j; break; }
    } catch { /* 端口未就绪，继续等 */ }
    await sleep(250);
  }
  if (!info) {
    const likelyProxy = !loopbackBypassed()
      ? '（本机回环未在 NO_PROXY 里，Bun 的 fetch 会走 http_proxy，容易被代理拦截）'
      : '';
    return fail(`Chrome 调试端口未在超时内就绪${likelyProxy}（端口 ${port}）`);
  }

  let cdp;
  try {
    cdp = new CDP(info.webSocketDebuggerUrl);
    await cdp.ready;
  } catch (e) {
    return fail(`CDP 连接失败：${e.message}`);
  }

  let targetId, sessionId;
  try {
    ({ targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' }));
    ({ sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true }));
    await cdp.send('Network.enable', {}, sessionId);
    await cdp.send('Page.enable', {}, sessionId);
    await cdp.send('Runtime.enable', {}, sessionId);
  } catch (e) {
    cleanup();
    return { ok: true, skipped: `CDP 初始化失败：${e.message}`, close: noop, navigate: noop, eval: noop };
  }

  // 注入 cookie（带 token 时）。域名两种写法都试，失败忽略。
  if (token) {
    const host = base.replace(/^https?:\/\//, '');
    const hostname = host.split(':')[0];          // 带端口的 domain 会被 Chrome 拒绝
    const secure = base.startsWith('https');
    // 优先用 url 方式（Chrome 自动推导 domain/secure/port），失败再退回 domain 写法
    try {
      await cdp.send('Network.setCookie',
        { name: 'fastgpt_token', value: token, url: base.replace(/\/$/, '') + '/', path: '/' }, sessionId);
    } catch {}
    for (const domain of [hostname, `.${hostname}`]) {
      try {
        await cdp.send('Network.setCookie', { name: 'fastgpt_token', value: token, domain, path: '/', secure }, sessionId);
      } catch {}
    }
  }

  const navigate = async url => {
    try { await cdp.send('Page.navigate', { url }, sessionId); } catch {}
  };
  const evalJs = async expression => {
    try {
      const r = await cdp.send('Runtime.evaluate', { expression, returnByValue: true }, sessionId);
      return r.result ? r.result.value : undefined;
    } catch { return undefined; }
  };

  return {
    ok: true, cdp, sessionId, targetId,
    navigate, eval: evalJs,
    close: () => { try { cdp.send('Target.closeTarget', { targetId }); } catch {} cdp.close?.(); cleanup(); },
  };
}

/**
 * 轮询直到 predicate(evalJs 结果) 为真或超时。返回最后一次结果。
 * 用于"等编辑器渲染出节点"这类场景，替代死等固定秒数。
 */
export async function waitUntil(page, probeExpr, predicate, { tries = 40, intervalMs = 1000, onTick } = {}) {
  let last;
  const t0 = Date.now();
  for (let i = 0; i < tries; i++) {
    last = await page.eval(probeExpr);
    if (predicate(last)) return { hit: true, value: last, tries: i + 1, ms: Date.now() - t0 };
    // onTick：让调用方每轮打一次进度，agent 才知道「在等什么」
    if (onTick) { try { onTick(i + 1, last); } catch { /* 进度输出不能影响主流程 */ } }
    await sleep(intervalMs);
  }
  return { hit: false, value: last, tries, ms: Date.now() - t0 };
}

export { sleep };
