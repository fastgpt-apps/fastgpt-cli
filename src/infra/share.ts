/**
 * 免登录分享链接（outLink）管理与无登录态分享页端到端测试引擎（A57 / A58）。
 *
 * - A57：封装 /api/support/outLink/{list,create,update,delete}，自动 trim/去尾斜杠 hookUrl，
 *        默认 allowAnonymous=true，并在 hookUrl + allowAnonymous=false 时发出明确生产事故警告。
 * - A58：不携带管理端 Cookie，真实走 GET /api/core/chat/outLink/init + POST /api/v2/chat/completions，
 *        同时回显鉴权结果、静态 welcomeText 裸露占位符检测与实际对话回答。
 */
import { cliError } from '../core/errors.ts';
import type { FastGPTClient } from './client.ts';
import { listAllAppsWithPaths } from './folders.ts';

export interface OutLinkItem {
  _id: string;
  shareId: string;
  appId: string;
  name: string;
  type: string;
  allowAnonymous?: boolean;
  showCite?: boolean;
  showRunningStatus?: boolean;
  showFullText?: boolean;
  canDownloadSource?: boolean;
  showWholeResponse?: boolean;
  usagePoints?: number;
  lastTime?: string;
  limit?: {
    QPM?: number;
    maxUsagePoints?: number;
    hookUrl?: string;
    expiredTime?: string;
  };
}

/** 规范化身份校验回调地址：自动 trim 空白并去除末尾多余斜杠 '/'，避免拼接 /shareAuth/init 出错 */
export function normalizeHookUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  if (!/^https?:\/\//i.test(trimmed)) {
    throw cliError('bad_usage', {
      message: `无效的 --hook-url："${raw}"（必须以 http:// 或 https:// 开头）`,
    });
  }
  return trimmed;
}

/** 解析字符串形式的布尔开关（true/false/1/0/yes/no） */
export function parseOptionalBool(raw?: string): boolean | undefined {
  if (raw === undefined) return undefined;
  const s = raw.trim().toLowerCase();
  if (s === 'true' || s === '1' || s === 'yes' || s === 'on') return true;
  if (s === 'false' || s === '0' || s === 'no' || s === 'off') return false;
  throw cliError('bad_usage', {
    message: `无效布尔值 "${raw}"，请传 true 或 false`,
  });
}

/** 拼接免登录分享页完整访问 URL */
export function buildShareUrl(base: string, shareId: string): string {
  return `${base.replace(/\/+$/, '')}/chat/share?shareId=${encodeURIComponent(shareId)}`;
}

/** 校验 hookUrl + allowAnonymous=false 组合并生成明确风险提示（A57 高发生产事故拦截） */
export function warnIfHookBlocksAnonymous(hookUrl?: string, allowAnonymous?: boolean): string | undefined {
  if (hookUrl && allowAnonymous === false) {
    return '已配置 --hook-url 且将 allowAnonymous 设为 false：未登录 FastGPT 账号的外部终端用户将被直接拦成 401/无操作权限（即便 hookUrl 返回 success: true），外部接入通常应保持 --allow-anonymous true';
  }
  return undefined;
}

/** 列出指定应用的免登录分享链接 */
export async function listAppShares(client: FastGPTClient, appId: string): Promise<OutLinkItem[]> {
  const raw = await client.get<OutLinkItem[] | { list?: OutLinkItem[] }>(
    `/api/support/outLink/list?appId=${encodeURIComponent(appId)}&type=share`,
    { retries: 2 },
  );
  return Array.isArray(raw) ? raw : raw?.list ?? [];
}

/** 按 shareId 或 _id 定位分享链接记录（未传 appId 时自动遍历团队应用定位） */
export async function resolveShareRecord(
  client: FastGPTClient,
  idOrShareId: string,
  appId?: string,
): Promise<OutLinkItem> {
  const target = idOrShareId.trim();
  if (appId) {
    const list = await listAppShares(client, appId);
    const hit = list.find((item) => item._id === target || item.shareId === target);
    if (hit) return hit;
    throw cliError('app_not_found', {
      message: `应用 ${appId} 下未找到分享链接 "${target}"`,
      hint: `运行 fastgpt wf share ls ${appId} 查看已有分享链接的 shareId 与 _id`,
      nextCommand: `fastgpt wf share ls ${appId}`,
    });
  }

  // 未传 --app 时扫描应用列表定位该分享链接
  const apps = await listAllAppsWithPaths(client, { types: ['simple', 'advanced', 'folder'] });
  const appIds = apps.filter((a) => a.type !== 'folder').map((a) => a.id);
  const conc = 6;
  let cursor = 0;
  let found: OutLinkItem | null = null;
  const worker = async () => {
    while (!found) {
      const idx = cursor++;
      if (idx >= appIds.length) break;
      const list = await listAppShares(client, appIds[idx]!).catch(() => []);
      const hit = list.find((item) => item._id === target || item.shareId === target);
      if (hit) {
        found = hit;
        break;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(conc, appIds.length || 1) }, () => worker()));
  if (found) return found;

  throw cliError('app_not_found', {
    message: `未找到分享链接 "${target}"（可尝试补充 --app <appId> 缩小查询范围）`,
    hint: '运行 fastgpt wf share ls <appId> 查看已有分享链接',
  });
}

export interface ShareRunResult {
  ok: boolean;
  mode: 'share';
  shareId: string;
  outLinkUid: string;
  chatId?: string;
  stage?: 'outLink_init' | 'completions';
  initOk: boolean;
  initStatus?: number;
  initError?: string;
  appName?: string;
  welcomeText?: string;
  welcomeTextHasRawPlaceholder?: boolean;
  warning?: string;
  answer?: string;
  elapsedMs: number;
  failedNodes?: Array<{ nodeId?: string; name?: string; error: string }>;
  hint?: string;
}

/** 解析 FastGPT v2/chat/completions 的 SSE 文本流，提取回答与报错节点 */
export function parseShareSseResponse(sseText: string): {
  answer: string;
  errorText?: string;
  failedNodes: Array<{ nodeId?: string; name?: string; error: string }>;
} {
  let answer = '';
  let errorText: string | undefined;
  const failedNodes: Array<{ nodeId?: string; name?: string; error: string }> = [];
  let curEvent = '';

  for (const rawLine of sseText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      curEvent = '';
      continue;
    }
    if (line.startsWith('event:')) {
      curEvent = line.slice(6).trim();
      continue;
    }
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') continue;

    try {
      const parsed = JSON.parse(payload) as Record<string, unknown>;
      if (curEvent === 'answer' || curEvent === 'fastAnswer' || (!curEvent && Array.isArray(parsed.choices))) {
        const choices = parsed.choices as Array<{ delta?: { content?: string }; message?: { content?: string } }> | undefined;
        const delta = choices?.[0]?.delta?.content ?? choices?.[0]?.message?.content;
        if (typeof delta === 'string') answer += delta;
      } else if (curEvent === 'error') {
        errorText = String(parsed.message ?? parsed.error ?? payload);
      } else if (curEvent === 'flowNodeResponse') {
        const err = parsed.errorText ?? (typeof parsed.error === 'string' ? parsed.error : undefined);
        if (err) {
          failedNodes.push({
            nodeId: typeof parsed.nodeId === 'string' ? parsed.nodeId : undefined,
            name: typeof parsed.moduleName === 'string' ? parsed.moduleName : undefined,
            error: String(err),
          });
        }
      }
    } catch {
      if (curEvent === 'error') errorText = payload;
    }
  }

  return { answer, errorText, failedNodes };
}

/**
 * A58：无登录态免登录分享页端到端测试。
 * 严格不携带管理端 Cookie / Authorization，真实模拟外部终端用户浏览器访问流程。
 */
export async function executeShareChatOnce(opts: {
  base: string;
  shareId: string;
  authToken?: string;
  question: string;
  variables?: Record<string, unknown>;
  chatId?: string;
  initOnly?: boolean;
  timeoutSec?: number;
}): Promise<ShareRunResult> {
  const t0 = Date.now();
  const base = opts.base.replace(/\/+$/, '');
  const shareId = opts.shareId.trim();
  const outLinkUid = opts.authToken?.trim() || `cli-share-${Date.now().toString(36)}`;
  const chatId = opts.chatId?.trim() || `share-${Date.now().toString(36)}`;
  const outLinkAuthData = { shareId, outLinkUid };
  const timeoutMs = (opts.timeoutSec ?? 180) * 1000;

  // Step 1：真实调用无登录态 /api/core/chat/outLink/init（验证 allowAnonymous / hookUrl / welcomeText）
  let initRes: Response;
  try {
    const q = new URLSearchParams({
      outLinkAuthData: JSON.stringify(outLinkAuthData),
      chatId,
    });
    initRes = await fetch(`${base}/api/core/chat/outLink/init?${q.toString()}`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(Math.min(timeoutMs, 30_000)),
    });
  } catch (e) {
    throw cliError('network_error', {
      details: { url: '/api/core/chat/outLink/init', reason: (e as Error).message },
    });
  }

  const initJson = (await initRes.json().catch(() => ({}))) as {
    code?: number;
    statusText?: string;
    message?: string;
    data?: {
      app?: {
        name?: string;
        chatConfig?: {
          welcomeText?: string;
          welcomeConfig?: { welcomeText?: string };
        };
      };
      variables?: Record<string, unknown>;
    };
  };

  if (!initRes.ok || initJson.code !== 200) {
    const errMsg = initJson.message || initJson.statusText || `HTTP ${initRes.status}`;
    const isAuthBlocked = initRes.status === 401 || initJson.code === 401 || initJson.statusText === 'unAuthorization';
    return {
      ok: false,
      mode: 'share',
      shareId,
      outLinkUid,
      chatId,
      stage: 'outLink_init',
      initOk: false,
      initStatus: initJson.code ?? initRes.status,
      initError: errMsg,
      elapsedMs: Date.now() - t0,
      hint: isAuthBlocked
        ? '无登录态访问被拒绝（401/无操作权限）：请检查该分享链接的 allowAnonymous 是否误设为 false，或确认 --auth-token 与 hookUrl 鉴权是否放行'
        : 'outLink/init 初始化失败，请核对 shareId 是否存在或 hookUrl 回调服务是否正常',
    };
  }

  const app = initJson.data?.app;
  const welcomeText = String(app?.chatConfig?.welcomeText || app?.chatConfig?.welcomeConfig?.welcomeText || '');
  const welcomeTextHasRawPlaceholder = /\{\{[^}]+\}\}/.test(welcomeText);
  const warning = welcomeTextHasRawPlaceholder
    ? '静态 welcomeText 包含未替换的 {{...}} 占位符，无登录分享页会原样渲染给终端用户 (A60)'
    : undefined;

  if (opts.initOnly) {
    return {
      ok: true,
      mode: 'share',
      shareId,
      outLinkUid,
      chatId,
      initOk: true,
      appName: app?.name,
      welcomeText,
      welcomeTextHasRawPlaceholder,
      ...(warning ? { warning } : {}),
      elapsedMs: Date.now() - t0,
    };
  }

  // Step 2：无登录态调用 POST /api/v2/chat/completions
  let chatRes: Response;
  try {
    chatRes = await fetch(`${base}/api/v2/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chatId,
        responseChatItemId: `cli-share-item-${Date.now().toString(36)}`,
        outLinkAuthData,
        messages: [{ role: 'user', content: opts.question }],
        variables: { ...(initJson.data?.variables ?? {}), ...(opts.variables ?? {}) },
        stream: true,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    throw cliError('network_error', {
      details: { url: '/api/v2/chat/completions', reason: (e as Error).message },
    });
  }

  const ct = chatRes.headers.get('content-type') || '';
  const bodyText = await chatRes.text();

  if (!chatRes.ok || ct.includes('application/json')) {
    let parsed: Record<string, unknown> = {};
    try {
      parsed = JSON.parse(bodyText) as Record<string, unknown>;
    } catch {
      /* ignore */
    }
    if (!chatRes.ok || (typeof parsed.code === 'number' && parsed.code !== 200)) {
      return {
        ok: false,
        mode: 'share',
        shareId,
        outLinkUid,
        chatId,
        stage: 'completions',
        initOk: true,
        appName: app?.name,
        welcomeText,
        welcomeTextHasRawPlaceholder,
        ...(warning ? { warning } : {}),
        initError: String(parsed.message ?? parsed.statusText ?? (bodyText.slice(0, 300) || `HTTP ${chatRes.status}`)),
        elapsedMs: Date.now() - t0,
        hint: '分享页对话接口返回错误，请检查 hookUrl /shareAuth/start 回调或工作流节点执行状态',
      };
    }
    const choices = parsed.choices as Array<{ message?: { content?: string } }> | undefined;
    const answer = choices?.[0]?.message?.content ?? '';
    return {
      ok: Boolean(answer.trim()),
      mode: 'share',
      shareId,
      outLinkUid,
      chatId,
      initOk: true,
      appName: app?.name,
      welcomeText,
      welcomeTextHasRawPlaceholder,
      ...(warning ? { warning } : {}),
      answer,
      elapsedMs: Date.now() - t0,
    };
  }

  const sse = parseShareSseResponse(bodyText);
  const ok = !sse.errorText && sse.failedNodes.length === 0 && sse.answer.trim().length > 0;
  return {
    ok,
    mode: 'share',
    shareId,
    outLinkUid,
    chatId,
    ...(ok ? {} : { stage: 'completions' as const }),
    initOk: true,
    appName: app?.name,
    welcomeText,
    welcomeTextHasRawPlaceholder,
    ...(warning ? { warning } : {}),
    answer: sse.answer,
    ...(sse.errorText ? { initError: sse.errorText } : {}),
    ...(sse.failedNodes.length > 0 ? { failedNodes: sse.failedNodes } : {}),
    elapsedMs: Date.now() - t0,
    ...(!ok && !sse.errorText && sse.failedNodes.length === 0
      ? { hint: '无登录分享页返回空回答，请检查工作流或 hookUrl /shareAuth/start 回调' }
      : {}),
  };
}
