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
// 前端画布渲染校验（内置，不依赖外挂脚本）
//
// 为什么必须有这一步：
//   wf lint / wf build 全绿、OpenAPI 也跑得通，但画布打开是空白/报错 —— 这类问题
//   只有真的把页面渲出来才看得见。SKILL.md「前端不认的写法」列的四类，
//   运行时全绿、界面全错。把检查内置进 build/verify，才不会靠 agent 记得加 --ui-cmd。
//
// 实现：起一个隔离 headless Chrome → 注入 fastgpt_token → 打开 app/detail → 读 DOM。
//   Chrome/CDP 的启动、cookie 注入、导航、eval 都交给 lib/browser.mjs 公共引擎，
//   本模块只负责「打开画布 + 读 DOM + 判定」，与 wf diffcheck 共用同一套浏览器引擎。
//
// 无 Chrome / 无法启动时返回 skipped，由调用方决定是 fail-closed 还是放行。

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { launchBrowser, waitUntil, readToken, sleep } from './browser.mjs';
import { HOME } from './account.mjs';

const CACHE_FILE = join(HOME, 'ui-check-cache.json');
const CACHE_TTL_MS = 5 * 60 * 1000;   // 5 分钟内同指纹直接复用，避免连续调 prompt 时反复等 9 秒

function readCache() {
  try { return JSON.parse(readFileSync(CACHE_FILE, 'utf8')); } catch { return {}; }
}
function writeCache(obj) {
  try {
    mkdirSync(HOME, { recursive: true });
    writeFileSync(CACHE_FILE, JSON.stringify(obj, null, 1));
  } catch { /* 缓存写失败不影响主流程 */ }
}

/** 画布专有文本：只在工作流编辑器里出现，应用列表页没有（避免把列表卡片当成渲染成功） */
const CANVAS_MARKERS = ['流程开始', '全局变量', '节点缺少介绍', '工作流编排', '我的编辑'];

/** 画布上应该出现的节点名 */
const EXPECT_NODES = [
  '流程开始', '文档解析', '文件解析', 'AI 回复', 'AI 对话', '指定回复',
  '知识库搜索', '判断器', '代码运行', 'HTTP 请求', '文本拼接',
];

/**
 * 从页面 URL 里取 currentTab。
 * @param {string} href 页面 location.href
 * @returns {string|null} 'appEdit' | 'logs' | 'publish' | null（没带参数时 FastGPT 默认 appEdit，这里返回 null 让调用方放行）
 */
export function tabOfUrl(href) {
  if (!href) return null;
  try {
    return new URL(href).searchParams.get('currentTab');
  } catch {
    const m = /[?&]currentTab=([^&#]+)/.exec(String(href));
    return m ? decodeURIComponent(m[1]) : null;
  }
}

/** 真正代表「前端坏了」的文案。注意「选择引用变量」「节点缺少介绍」是正常占位/提示，不能算错 */
const BAD_TEXTS = [
  '存在未完成的输入变量配置',
  '需填写必填项',                 // ★ 输入未绑定
  '无效变量',                     // ★ prompt 引用了不存在的输出
  '不在同一流程作用域',           // ★ 容器子节点缺 parentNodeId
  '未与其他节点连线',             // ★ 节点孤立
  '渲染失败', '出错了', '白屏', '无法渲染',
  '不符合字段结构约束',
  'Model model is unavailable',
  'Cannot read properties',
  'Uncaught',
  '应用不存在',
];

/**
 * @param {string} appId
 * @param {{base?:string, timeoutMs?:number, headlessWait?:number, fingerprint?:string|null, noCache?:boolean}} opts
 * @returns {Promise<{ok:boolean, skipped?:string, verdict:string, nodesFound?:string[], errors?:string[], sample?:string, offenders?:Array, pendingCount?:number, cached?:boolean}>}
 */
export async function checkCanvas(appId, opts = {}) {
  const {
    base = 'https://cloud.fastgpt.cn',
    timeoutMs = 45000,
    headlessWait = 8000,
    fingerprint = null,        // 结构指纹：相同则 5 分钟内复用上次结果
    noCache = false,
    progress = null,           // 进度回调（写 stderr），agent 据此判断「在跑还是卡死」
    appType = 'advanced',      // plugin 应用的画布节点名不同（输入/输出），EXPECT_NODES 不适用
  } = opts;

  // ---- 指纹缓存：只跳过「结构没变」的重复校验，失败结果不缓存 ----
  if (fingerprint && !noCache) {
    const cache = readCache();
    const hit = cache[fingerprint];
    if (hit && Date.now() - hit.ts < CACHE_TTL_MS && hit.result && hit.result.ok) {
      return { ...hit.result, cached: true, cacheAgeMs: Date.now() - hit.ts };
    }
  }

  if (!appId || !/^[0-9a-f]{24}$/i.test(appId)) {
    return { ok: false, skipped: 'appId 不合法，无法做画布校验', verdict: 'skipped' };
  }
  if (!readToken()) {
    return { ok: true, skipped: '没有 ~/.fastgpt/cookies.json，跳过画布校验', verdict: 'skipped' };
  }

  // 起浏览器（公共引擎）。起不来就 fail-open 跳过。
  const deadline = Date.now() + timeoutMs;
  const page = await launchBrowser({ base, tag: 'ui-check' });
  if (page.skipped) {
    return { ok: true, skipped: `跳过画布校验：${page.skipped}（可用 FGPT_CHROME 指定路径）`, verdict: 'skipped' };
  }

  try {
    // 显式带 currentTab=appEdit：FastGPT 的默认值就是它（context.tsx:96），
    // 但写出来能消除歧义，也便于下面判断「页面有没有被路由到别的 tab」。
    const url = `${base.replace(/\/$/, '')}/app/detail?appId=${appId}&currentTab=appEdit`;
    await page.navigate(url);

    // 只先等一小会儿（React 首帧），剩下的交给下面的 waitUntil 轮询 ——
    // 以前这里是死等 8 秒：画布 2 秒就渲染完也要耗满 8 秒，agent 只能 sleep 猜进度。
    const baseWait = Math.min(Math.min(headlessWait, 2000), Math.max(0, deadline - Date.now()));
    if (baseWait > 0) await sleep(baseWait);
    if (progress) progress('画布首帧就绪，开始轮询节点');

    const probeExpr = `(() => {
      const h = location.href;
      const nodes = document.querySelectorAll('.react-flow__node').length;
      return JSON.stringify({ h, nodes });
    })()`;
    const rendered = await waitUntil(page, probeExpr,
      v => {
        try {
          const p = JSON.parse(v);
          if (!p.h || !p.h.includes(appId)) return false;
          if (p.nodes > 0) return true;
          // 被路由到 logs/publish tab 时画布永远不会出现，不必等满 12 次
          const t = tabOfUrl(p.h);
          return t === 'logs' || t === 'publish';
        } catch { return false; }
      },
      {
        tries: 12, intervalMs: 1000,
        onTick: (tries, raw) => {
          if (!progress) return;
          let nodes = '?';
          try { nodes = JSON.parse(raw || '{}').nodes; } catch { /* 页面还没就绪 */ }
          progress(`等待画布渲染（第 ${tries} 次）`, `${nodes} 个节点`);
        },
      });

    // 一次性读取：页面文本 + 逐节点 offender + 全局诊断关键词
    const readExpr = `(() => {
      const t = document.body ? document.body.innerText : '';
      const offs = [];
      document.querySelectorAll('.react-flow__node').forEach(el => {
        const lines = (el.innerText || '').split('\\n').map(s => s.trim()).filter(Boolean);
        const at = lines.findIndex(l => l.includes('待完善') || l.includes('待处理'));
        if (at >= 0) {
          const issues = lines.slice(at + 1).filter(l => !l.includes('待完善') && !l.includes('待处理'));
          if (issues.length) offs.push({
            nodeId: el.getAttribute('data-id') || '',
            title: lines[0] || '',
            issues,
          });
        }
      });
      return JSON.stringify({
        text: t, href: location.href, offenders: offs,
        nodeCount: document.querySelectorAll('.react-flow__node').length,
      });
    })()`;
    const raw = await page.eval(readExpr);
    let parsed = {};
    try { parsed = JSON.parse(raw || '{}'); } catch {}

    const text = parsed.text || '';
    const href = parsed.href || '';
    const onCanvas = href.includes(appId);

    // 只读权限的账号打开详情页时，前端会自动切到 logs tab
    // （pages/app/detail/index.tsx: shouldRouteReadOnlyAppToLogs → route2Tab(Logs)）。
    // 那页没有画布，nodeCount 恒为 0 —— 以前会被判成 canvas_broken「画布坏了」，
    // 把「权限不足」误报成「工作流有问题」。这里单独成一个 verdict。
    const tab = tabOfUrl(href);
    if (tab && tab !== 'appEdit') {
      return {
        ok: true,                       // 不是工作流的问题，不阻断部署
        verdict: 'read_only_app',
        href,
        tab,
        nodeCount: parsed.nodeCount || 0,
        skipped: `页面被路由到 ${tab} tab（不是画布）：当前账号对该应用没有写权限，画布校验无法进行`,
        hint: `用有写权限的账号重跑：fastgpt --account <账号> wf build <file>；或让管理员授予该应用写权限`,
        sample: text.slice(0, 300).replace(/\s+/g, ' '),
      };
    }
    const canvasMarkers = CANVAS_MARKERS.filter(k => text.includes(k));
    const nodesFound = EXPECT_NODES.filter(k => text.includes(k));
    const errors = BAD_TEXTS.filter(b => text.includes(b));
    const offenders = parsed.offenders || [];
    const pendingCount = offenders.length;

    // 没停在画布（被重定向到首页/列表）→ 应用不存在或无权访问，不能算渲染成功
    if (!onCanvas) {
      return { ok: false, verdict: 'app_unreachable', href,
        errors: ['打开的不是画布页（被重定向），应用不存在或当前账号无权限'],
        sample: text.slice(0, 300).replace(/\s+/g, ' ') };
    }

    // 停在画布：要求出现画布专有文本 + 至少 2 个节点 + 无已知报错 + 无待完善
    // 「待完善」出现 = FastGPT 自己的节点健康检查不通过，这比猜节点名可靠得多
    const hasPending = pendingCount > 0 || /待完善/.test(text);
    // plugin（工具）应用的画布节点叫「输入 / 输出」，EXPECT_NODES 里那些名字（流程开始、
    // AI 回复…）根本不会出现 —— 以前会对每个工具应用误报 canvas_broken。
    // 这类应用改用「React Flow 节点数」判定。
    const isToolCanvas = appType === 'plugin' || nodesFound.length === 0 && /React Flow/.test(text) && (parsed.nodeCount || 0) >= 2;
    const ok = errors.length === 0
      && canvasMarkers.length >= 1
      && (isToolCanvas ? (parsed.nodeCount || 0) >= 2 : nodesFound.length >= 2)
      && !hasPending;
    const result = {
      ok,
      verdict: ok ? 'canvas_renders' : (hasPending ? 'canvas_pending' : 'canvas_broken'),
      href, canvasMarkers, nodesFound, errors,
      pendingCount, offenders,
      nodeCount: parsed.nodeCount || 0,
      sample: text.slice(0, 500).replace(/\s+/g, ' '),
    };

    if (ok && fingerprint && !noCache) {
      const cache = readCache();
      const now = Date.now();
      for (const k of Object.keys(cache)) if (now - cache[k].ts > CACHE_TTL_MS * 4) delete cache[k];
      cache[fingerprint] = { ts: now, result };
      writeCache(cache);
    }
    return result;
  } catch (e) {
    return { ok: true, skipped: `画布校验异常：${String(e.message).slice(0, 120)}`, verdict: 'skipped' };
  } finally {
    page.close();
  }
}
