/**
 * 工作流画布 UI 自动校验引擎（供 wf ui 命令与 run / wf test 失败时静默诊断共用）。
 *
 * 修复 A34：
 * 1. 节点 DOM 出现后继续等待内容与异步校验稳定（至少 1.5s 且连续 2 次采样无变化），避免早退漏检
 * 2. 扫描文本时跳过首行节点标题并移除易误报的「待处理」，杜绝命名误伤
 * 3. 四路精准抓真错：精确校验文案 / 非 * 红色文字 / 红色边框轮廓 / aria-invalid 表单错误
 * 4. 灰色占位「节点缺少介绍」单独记入非阻断 notices，不误报为故障
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { FlowEdge, FlowNode } from '../dsl/nodes.ts';
import { ensureAccountHome } from './account.ts';
import { launchHeadlessBrowser, sleep } from './browser.ts';
import type { FastGPTClient } from './client.ts';

export interface UiOffender {
  nodeId: string;
  title: string;
  issues: string[];
}

export interface UiCheckResult {
  ok: boolean;
  appId: string;
  verdict: 'ok' | 'has_offenders' | 'page_error' | 'tab_drifted' | 'empty_canvas' | 'skipped';
  renderedNodes?: number;
  totalNodes?: number;
  offenders?: UiOffender[];
  runChecked?: boolean;
  runCheckToasts?: string[];
  pageErrors?: string[];
  notices?: {
    missingIntroCount: number;
    missingIntroNodeIds: string[];
  };
  skipped?: string;
  cached?: boolean;
  cacheAgeMs?: number;
}

const UI_CACHE_TTL_MS = 5 * 60 * 1000;

/** 精确校验提示文案（仅匹配正文行，不扫首行节点名，彻底移除易误报的「待处理」） */
const CANVAS_ERROR_PATTERNS: RegExp[] = [
  /待完善/,
  /需填写必填项/,
  /存在未完成的/,
  /不在同一流程作用域/,
  /未与其他节点连线/,
  /节点不存在|工具不存在|应用不存在|插件已下线|模型不可用/,
  /^(invalid|required|missing)\b/i,
  /\bis required\b|\bmissing required\b/i,
];

/** A51：点击「运行」触发前端 workflowCheck 后，识别阻断运行的 Toast / Alert 校验报错文案 */
const RUN_TOAST_ERROR_PATTERNS: RegExp[] = [
  /工作流校验失败/,
  /需填写必填项/,
  /请检查是否缺失|缺值|连线是否正常/,
  /缺少必填|必填项/,
  /存在未完成的/,
  /不在同一流程作用域/,
  /未与其他节点连线/,
  /节点不存在|工具不存在|插件已下线|模型不可用/,
  /workflow\s*(check|validation)\s*failed/i,
  /missing\s+required|is\s+required/i,
];

/** A51 纯函数：清洗并筛选点击「运行」后触发的工作流校验报错 Toast */
export function extractValidationToasts(rawToasts: string[]): string[] {
  const out: string[] = [];
  for (const raw of rawToasts) {
    const cleaned = raw
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean)
      .join(' | ');
    if (!cleaned) continue;
    if (RUN_TOAST_ERROR_PATTERNS.some((re) => re.test(cleaned)) && !out.includes(cleaned)) {
      out.push(cleaned.slice(0, 300));
    }
  }
  return out;
}

/** A51 纯函数：合并静态扫描与点击「运行」后复扫的报错节点列表（按 nodeId 去重合并 issues） */
export function mergeUiOffenders(base: UiOffender[], extra: UiOffender[]): UiOffender[] {
  const byId = new Map<string, UiOffender>();
  for (const item of [...base, ...extra]) {
    const key = item.nodeId || item.title;
    const prev = byId.get(key);
    if (!prev) {
      byId.set(key, { nodeId: item.nodeId, title: item.title, issues: [...item.issues] });
    } else {
      for (const iss of item.issues) {
        if (!prev.issues.includes(iss)) prev.issues.push(iss);
      }
    }
  }
  return [...byId.values()];
}

/** 纯函数：基于单节点采集快照判定是否属于真实报错（便于单测覆盖 A34） */
export function evaluateCanvasNodeSnapshot(snap: {
  nodeId: string;
  lines: string[];
  redTexts?: string[];
  redBorders?: number;
  invalidDomCount?: number;
}): { offender: UiOffender | null; missingIntro: boolean } {
  const title = snap.lines[0] ?? '';
  const bodyLines = snap.lines.slice(1);
  const missingIntro = bodyLines.some((l) => l === '节点缺少介绍' || l.includes('节点缺少介绍'));

  const issues: string[] = [];
  for (let i = 0; i < bodyLines.length; i++) {
    const line = bodyLines[i]!;
    if (line === '节点缺少介绍') continue;
    if (CANVAS_ERROR_PATTERNS.some((re) => re.test(line))) {
      issues.push(line);
      if (issues.length >= 4) break;
    }
  }

  for (const rt of snap.redTexts ?? []) {
    const trimmed = rt.trim();
    if (!trimmed || trimmed === '*' || trimmed === title) continue;
    if (!issues.includes(trimmed)) {
      issues.push(trimmed);
      if (issues.length >= 6) break;
    }
  }

  if ((snap.redBorders ?? 0) > 0 && issues.length === 0) {
    issues.push(`节点存在 ${snap.redBorders} 处红色错误边框/轮廓`);
  }
  if ((snap.invalidDomCount ?? 0) > 0 && issues.length === 0) {
    issues.push(`DOM 存在 ${snap.invalidDomCount} 处非法输入标记`);
  }

  return {
    offender: issues.length > 0 ? { nodeId: snap.nodeId, title, issues } : null,
    missingIntro,
  };
}

/** 计算影响 ReactFlow 画布渲染与前端校验的结构指纹（排除长文本文案变化，但追踪值形态与 selectedType） */
export function calcCanvasFingerprint(
  appId: string,
  nodes: FlowNode[],
  edges: FlowEdge[],
  opts: { clickRun?: boolean } = {},
): string {
  const valueShape = (v: unknown): string => {
    if (v === undefined || v === null || v === '') return 'empty';
    if (Array.isArray(v)) return `arr:${v.length}`;
    if (typeof v === 'string') return 'str';
    return typeof v;
  };
  const shape = {
    rc: opts.clickRun === false ? 0 : 1,
    nodes: nodes.map((n) => ({
      t: n.flowNodeType,
      id: n.nodeId,
      i: typeof (n as Record<string, unknown>).intro === 'string' ? ((n as Record<string, unknown>).intro ? '1' : '0') : '0',
      k: (n.inputs ?? []).map((i) => `${i.key}:${i.valueType || ''}:${i.selectedType || ''}:${valueShape(i.value)}`),
      m: (n.inputs ?? []).find((i) => i.key === 'modelId')?.value || '',
      o: (n.outputs ?? []).map((o) => `${o.key}:${o.valueType || ''}`),
    })),
    edges: edges.map((e) => `${e.source}>${e.target}:${e.sourceHandle || ''}`),
  };
  return crypto.createHash('sha1').update(appId + JSON.stringify(shape)).digest('hex').slice(0, 16);
}

function readUiCache(home: string): Record<string, { ts: number; result: UiCheckResult }> {
  try {
    return JSON.parse(fs.readFileSync(path.join(home, 'ui-cache.json'), 'utf8'));
  } catch {
    return {};
  }
}

function writeUiCache(home: string, fp: string, result: UiCheckResult): void {
  try {
    ensureAccountHome(home);
    const cache = readUiCache(home);
    cache[fp] = { ts: Date.now(), result };
    fs.writeFileSync(path.join(home, 'ui-cache.json'), JSON.stringify(cache, null, 2), { mode: 0o600 });
  } catch {
    /* ignore */
  }
}

interface AppDetailLite {
  nodes?: FlowNode[];
  modules?: FlowNode[];
  edges?: FlowEdge[];
}

interface CanvasNodeSnapshot {
  nodeId: string;
  lines: string[];
  redTexts: string[];
  redBorders: number;
  invalidDomCount: number;
}

interface CanvasScanPayload {
  href: string;
  renderedNodes: number;
  snapshots: CanvasNodeSnapshot[];
  pageErrors: string[];
}

const CANVAS_DOM_SCAN_EXPR = `(() => {
  const bodyText = document.body ? document.body.innerText : '';
  const isRedRgb = (c) => /^rgb\\(\\s*(1[89]\\d|2\\d\\d),\\s*([0-9]|[1-9]\\d),\\s*([0-9]|[1-9]\\d)/.test(c || '');
  const snapshots = [];
  document.querySelectorAll('.react-flow__node').forEach(node => {
    const nodeId = node.getAttribute('data-id') || '';
    const lines = (node.innerText || '').split('\\n').map(s => s.trim()).filter(Boolean);
    const redTexts = [];
    let redBorders = 0;
    const els = [node, ...node.querySelectorAll('*')];
    for (const el of els) {
      const cs = getComputedStyle(el);
      if (cs.borderStyle !== 'none' && parseFloat(cs.borderWidth) > 0 && isRedRgb(cs.borderColor)) redBorders++;
      if (cs.outlineStyle !== 'none' && parseFloat(cs.outlineWidth) > 0 && isRedRgb(cs.outlineColor)) redBorders++;
      if (el.children.length === 0) {
        const txt = (el.textContent || '').trim();
        if (txt && txt !== '*' && isRedRgb(cs.color)) {
          redTexts.push(txt.slice(0, 120));
        }
      }
    }
    const invalidDomCount = node.querySelectorAll('[aria-invalid="true"], [data-invalid], .chakra-form__error-message').length;
    snapshots.push({ nodeId, lines, redTexts, redBorders, invalidDomCount });
  });
  const pageErrors = ['应用不存在', 'Application error', 'Something went wrong', 'ChunkLoadError'].filter(k => bodyText.includes(k));
  return JSON.stringify({
    href: location.href,
    renderedNodes: snapshots.length,
    snapshots,
    pageErrors,
  });
})()`;

/**
 * 执行一次完整的无头 Chrome 画布检查：
 * - 先等节点出现（最长 maxWaitMs）
 * - 再等文本与异步校验稳定（至少 settleMs，连续 2 次 400ms 无变化，最长额外 4000ms）
 * - 四路精准抓真错 + 非阻断 notices
 * - A51：默认自动点击右上角「运行」触发前端 workflowCheck，捕获 Toast 校验错误并复扫新增红框节点
 */
export async function runUiCanvasCheck(opts: {
  client: FastGPTClient;
  accountHome: string;
  appId: string;
  noCache?: boolean;
  settleMs?: number;
  maxWaitMs?: number;
  clickRun?: boolean;
  tag?: string;
}): Promise<UiCheckResult> {
  const {
    client,
    accountHome,
    appId,
    noCache = false,
    settleMs = 1500,
    maxWaitMs = 12_000,
    clickRun = true,
    tag = 'wf-ui',
  } = opts;

  let fingerprint: string | null = null;
  let expectedNodeCount: number | null = null;
  try {
    const detail = await client.get<AppDetailLite>(`/api/core/app/detail?appId=${encodeURIComponent(appId)}`, {
      timeoutMs: 8000,
    });
    const ns = detail?.nodes ?? detail?.modules ?? [];
    expectedNodeCount = ns.length;
    fingerprint = calcCanvasFingerprint(appId, ns, detail?.edges ?? [], { clickRun });
  } catch {
    /* 拉不到详情就跳指纹缓存直接验 */
  }

  if (fingerprint && !noCache) {
    const hit = readUiCache(accountHome)[fingerprint];
    if (hit && Date.now() - hit.ts < UI_CACHE_TTL_MS && hit.result?.ok === true) {
      return { ...hit.result, cached: true, cacheAgeMs: Date.now() - hit.ts };
    }
  }

  const token = client.loadCookies().fastgpt_token ?? null;
  const browser = await launchHeadlessBrowser({ base: client.requireBase(), token, tag });
  if (browser.skipped) {
    return { ok: true, skipped: browser.skipped, appId, verdict: 'skipped' };
  }

  try {
    await browser.navigate(`${client.requireBase()}/app/detail?appId=${encodeURIComponent(appId)}&currentTab=appEdit`);

    // 1. 等待画布节点出现或发生 tab 漂移
    const deadline = Date.now() + maxWaitMs;
    let rendered = 0;
    let currentHref = '';
    let drifted = false;
    while (Date.now() < deadline) {
      const probeRaw = await browser.eval<string>(
        `JSON.stringify({ h: location.href, n: document.querySelectorAll('.react-flow__node').length })`,
      );
      if (probeRaw) {
        try {
          const p = JSON.parse(probeRaw) as { h: string; n: number };
          currentHref = p.h;
          rendered = p.n;
          if (p.h.includes('currentTab=logs') || p.h.includes('currentTab=publish') || p.h.includes('/login')) {
            drifted = true;
            break;
          }
          if (p.n > 0) break;
        } catch {
          /* continue */
        }
      }
      await sleep(300);
    }

    // 2. 关键修复 A34：节点出现后等待内容与异步校验稳定，杜绝 300ms 早退漏检
    if (rendered > 0 && !drifted) {
      const appearedAt = Date.now();
      const maxSettleUntil = appearedAt + Math.max(settleMs + 2500, 4000);
      let prevSig = '';
      let stableHits = 0;

      while (Date.now() < maxSettleUntil) {
        await sleep(400);
        const sigRaw = await browser.eval<string>(
          `(() => {
            const ns = document.querySelectorAll('.react-flow__node');
            let len = 0;
            ns.forEach(e => { len += (e.innerText || '').length; });
            return ns.length + ':' + len;
          })()`,
        );
        const sig = sigRaw || '';
        const elapsed = Date.now() - appearedAt;
        if (sig && sig === prevSig) {
          stableHits++;
        } else {
          stableHits = 0;
          prevSig = sig;
        }
        if (elapsed >= settleMs && stableHits >= 2) break;
      }
    }

    // 3. 在浏览器中采集各节点正文、真实红色文字、红色边框与 DOM invalid 标记
    const scanRaw = await browser.eval<string>(CANVAS_DOM_SCAN_EXPR);
    const parsed: CanvasScanPayload = scanRaw
      ? (JSON.parse(scanRaw) as CanvasScanPayload)
      : { href: currentHref, renderedNodes: rendered, snapshots: [], pageErrors: [] };

    let offenders: UiOffender[] = [];
    const missingIntroNodeIds: string[] = [];
    for (const snap of parsed.snapshots) {
      const ev = evaluateCanvasNodeSnapshot(snap);
      if (ev.offender) offenders.push(ev.offender);
      if (ev.missingIntro && snap.nodeId) missingIntroNodeIds.push(snap.nodeId);
    }

    const tabDrifted = parsed.href.includes('currentTab=logs') || parsed.href.includes('currentTab=publish');

    // 4. 关键修复 A51：静态扫描无页面报错时，自动关掉引导层并点击右上角「运行」触发前端 workflowCheck
    let runChecked = false;
    let runCheckToasts: string[] = [];
    if (clickRun && parsed.pageErrors.length === 0 && parsed.renderedNodes > 0 && !tabDrifted) {
      // 4a. 关闭首次引导浮层（如有「知道了 / 跳过 / Got it」）
      await browser.eval<string>(`(() => {
        const dismissRe = /^(知道了|我知道了|跳过|暂不|Got it|Skip)$/i;
        for (const btn of document.querySelectorAll('button')) {
          const r = btn.getBoundingClientRect();
          const txt = (btn.innerText || '').trim();
          if (r.width > 0 && r.height > 0 && dismissRe.test(txt)) {
            btn.click();
            return txt;
          }
        }
        return '';
      })()`);
      await sleep(150);

      // 4b. 挂载 MutationObserver 监听 Toast/Alert，并点击画布顶部工具栏「运行 / Run」按钮
      const clickRaw = await browser.eval<string>(`(() => {
        const toastSel = '[role="status"], [role="alert"], .chakra-toast, [id^="toast-"], [data-status="warning"], [data-status="error"]';
        const seen = new Set();
        const collected = [];
        const record = (el) => {
          if (!el || el.nodeType !== 1) return;
          const matches = el.matches && el.matches(toastSel) ? [el] : [];
          const nested = el.querySelectorAll ? [...el.querySelectorAll(toastSel)] : [];
          for (const t of [...matches, ...nested]) {
            const txt = (t.innerText || t.textContent || '').trim();
            if (txt && !seen.has(txt)) {
              seen.add(txt);
              collected.push(txt);
            }
          }
        };
        window.__fgRunToasts = collected;
        if (window.__fgRunObs) {
          try { window.__fgRunObs.disconnect(); } catch {}
        }
        const obs = new MutationObserver((muts) => {
          for (const m of muts) {
            for (const n of m.addedNodes) record(n);
            if (m.type === 'characterData' && m.target && m.target.parentElement) {
              record(m.target.parentElement);
            }
          }
        });
        obs.observe(document.body, { childList: true, subtree: true, characterData: true });
        window.__fgRunObs = obs;

        const runBtn = [...document.querySelectorAll('button')].find((b) => {
          if (b.closest('.react-flow__node')) return false;
          const r = b.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0 || r.top < 0 || r.top > 160) return false;
          const txt = (b.innerText || '').trim();
          return txt === '运行' || /^run$/i.test(txt);
        });
        if (!runBtn) return JSON.stringify({ clicked: false });
        runBtn.click();
        return JSON.stringify({ clicked: true, text: (runBtn.innerText || '').trim() });
      })()`);

      let clicked = false;
      try {
        clicked = Boolean(clickRaw && JSON.parse(clickRaw).clicked);
      } catch {
        clicked = false;
      }

      if (clicked) {
        runChecked = true;
        // 4c. 最多等待 1.5s 捕获前端 workflowCheck Toast 与红框渲染
        const runDeadline = Date.now() + 1500;
        while (Date.now() < runDeadline) {
          await sleep(300);
          const toastLen = await browser.eval<number>(
            `Array.isArray(window.__fgRunToasts) ? window.__fgRunToasts.length : 0`,
          );
          if (toastLen && toastLen > 0) {
            await sleep(350);
            break;
          }
        }

        // 4d. 汇总捕获到的 Toast（含当前页面上仍可见的 Toast/Alert）并停止监听
        const toastsRaw = await browser.eval<string>(`(() => {
          const toastSel = '[role="status"], [role="alert"], .chakra-toast, [id^="toast-"], [data-status="warning"], [data-status="error"]';
          const out = Array.isArray(window.__fgRunToasts) ? [...window.__fgRunToasts] : [];
          document.querySelectorAll(toastSel).forEach((el) => {
            const txt = (el.innerText || el.textContent || '').trim();
            if (txt && !out.includes(txt)) out.push(txt);
          });
          if (window.__fgRunObs) {
            try { window.__fgRunObs.disconnect(); } catch {}
          }
          return JSON.stringify(out);
        })()`);
        if (toastsRaw) {
          try {
            runCheckToasts = extractValidationToasts(JSON.parse(toastsRaw) as string[]);
          } catch {
            /* ignore */
          }
        }

        // 4e. 复扫节点 DOM（捕获点击「运行」后新增的红色边框/红字）
        const postScanRaw = await browser.eval<string>(CANVAS_DOM_SCAN_EXPR);
        if (postScanRaw) {
          try {
            const postParsed = JSON.parse(postScanRaw) as CanvasScanPayload;
            const postOffenders: UiOffender[] = [];
            for (const snap of postParsed.snapshots) {
              const ev = evaluateCanvasNodeSnapshot(snap);
              if (ev.offender) postOffenders.push(ev.offender);
            }
            offenders = mergeUiOffenders(offenders, postOffenders);
          } catch {
            /* ignore */
          }
        }

        // 4f. 若无报错并打开了右侧调试抽屉，尝试关闭抽屉再退出
        if (runCheckToasts.length === 0) {
          await browser.eval<string>(`(() => {
            const closeBtn = document.querySelector('button[aria-label="关闭"], button[aria-label="Close"]');
            if (closeBtn) closeBtn.click();
            return '';
          })()`);
        }
      }
    }

    const hasRunFailures = offenders.length > 0 || runCheckToasts.length > 0;
    const verdict: UiCheckResult['verdict'] =
      parsed.pageErrors.length > 0
        ? 'page_error'
        : hasRunFailures
          ? 'has_offenders'
          : tabDrifted
            ? 'tab_drifted'
            : parsed.renderedNodes > 0
              ? 'ok'
              : 'empty_canvas';

    const result: UiCheckResult = {
      ok: verdict === 'ok' || verdict === 'tab_drifted',
      appId,
      verdict,
      renderedNodes: parsed.renderedNodes,
      ...(expectedNodeCount !== null ? { totalNodes: expectedNodeCount } : {}),
      ...(runChecked ? { runChecked: true } : {}),
      ...(offenders.length > 0 ? { offenders } : {}),
      ...(runCheckToasts.length > 0 ? { runCheckToasts } : {}),
      ...(parsed.pageErrors.length > 0 ? { pageErrors: parsed.pageErrors } : {}),
      ...(missingIntroNodeIds.length > 0
        ? { notices: { missingIntroCount: missingIntroNodeIds.length, missingIntroNodeIds } }
        : {}),
    };

    if (fingerprint && result.ok === true) {
      writeUiCache(accountHome, fingerprint, result);
    }
    return result;
  } finally {
    browser.close();
  }
}

/**
 * 静默画布兜底诊断（供 run / wf test 无返回或报错时调用）：
 * 仅在确实检出画布报错（has_offenders / page_error）时返回精简诊断块；
 * 没报错、未登录、未装 Chrome 或超时一律静默返回 null，绝不干扰原有输出。
 */
export async function silentUiCheckOnFailure(opts: {
  client: FastGPTClient;
  accountHome: string;
  appId: string;
}): Promise<{
  verdict: 'has_offenders' | 'page_error';
  offenders?: UiOffender[];
  runCheckToasts?: string[];
  pageErrors?: string[];
} | null> {
  if (!opts.client.cookieHeader) return null;
  try {
    const res = await runUiCanvasCheck({
      client: opts.client,
      accountHome: opts.accountHome,
      appId: opts.appId,
      noCache: true,
      settleMs: 1500,
      maxWaitMs: 8000,
      clickRun: true,
      tag: 'silent-ui-check',
    });
    if (res.verdict === 'has_offenders' || res.verdict === 'page_error') {
      return {
        verdict: res.verdict,
        ...(res.offenders?.length ? { offenders: res.offenders } : {}),
        ...(res.runCheckToasts?.length ? { runCheckToasts: res.runCheckToasts } : {}),
        ...(res.pageErrors?.length ? { pageErrors: res.pageErrors } : {}),
      };
    }
    return null;
  } catch {
    return null;
  }
}
