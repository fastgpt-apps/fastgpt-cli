/**
 * run 域：对话执行 + 本地文件直传 FastGPT 存储（R1）+ 线上日志分级（A21）+ 节点/插件子链路轨迹（A6/A20/N1）。
 * 同时导出 executeAppOnce() 与 uploadChatLocalFile() 供 wf test 复用。
 */
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { defineCommand } from '../core/command.ts';
import { cliError } from '../core/errors.ts';
import { emitProgress } from '../core/output.ts';
import { ensureAccountHome, resolveAccount } from '../infra/account.ts';
import { appendJsonl, loadBatchTasks, loadCompletedIds, runConcurrentBatch } from '../infra/batch.ts';
import { FastGPTClient } from '../infra/client.ts';
import { executeShareChatOnce } from '../infra/share.ts';
import { silentUiCheckOnFailure, type UiOffender } from '../infra/ui-check.ts';
import { findSiblingApiKeyAccounts, resolveApiKey } from './env.ts';

const UNRESOLVED_VAR_RE = /\{\{\$?[^}]+\$?\}\}/g;
const TRANSIENT_CONN_RE = /ECONNRESET|ECONNREFUSED|EPIPE|UND_ERR_SOCKET|socket|fetch failed|connection was closed/i;

/**
 * 归一化 OpenAI/FastGPT message.content 为纯文本字符串（彻底修复 A23 p.match / content.trim 崩溃）。
 * 兼容：string、多模态/分片数组 [{type:'text', text:'...'|{content:'...'}}...]、以及嵌套对象。
 */
export function extractAnswerText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (content === null || content === undefined) return '';
  if (Array.isArray(content)) {
    return content
      .map((item) => {
        if (typeof item === 'string') return item;
        if (!item || typeof item !== 'object') return '';
        const rec = item as Record<string, unknown>;
        if (typeof rec.text === 'string') return rec.text;
        if (rec.text && typeof rec.text === 'object') return extractAnswerText(rec.text);
        if (rec.content !== undefined) return extractAnswerText(rec.content);
        if (rec.value !== undefined) return extractAnswerText(rec.value);
        return '';
      })
      .filter(Boolean)
      .join('');
  }
  if (typeof content === 'object') {
    const rec = content as Record<string, unknown>;
    if (typeof rec.content === 'string') return rec.content;
    if (typeof rec.text === 'string') return rec.text;
    if (rec.text && typeof rec.text === 'object') return extractAnswerText(rec.text);
    if (rec.content !== undefined) return extractAnswerText(rec.content);
  }
  return String(content);
}

/** 严格解析 --vars JSON，格式非法时明确报 bad_usage（绝不落入 internal_error / api_error） */
export function parseJsonVars(raw?: string): Record<string, unknown> | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('需要 JSON 对象，如 {"key":"value"}');
    }
    return parsed as Record<string, unknown>;
  } catch (e) {
    throw cliError('bad_usage', {
      message: `参数 --vars 不是合法的 JSON 对象：${(e as Error).message}`,
      hint: '示例：--vars \'{"user":"张三"}\'',
      details: { vars: raw.slice(0, 200) },
    });
  }
}

export interface UploadedChatFile {
  filename: string;
  key: string;
  previewUrl: string;
  size: number;
}

/**
 * R1 核心实现：通过 FastGPT 原生预签名接口直传本地文件到会话存储，无需任何公网隧道。
 * 归档路径：chat/app/{appId}/{tmbId}/{chatId}/file/{fileId}.{ext}
 */
export async function uploadChatLocalFile(
  client: FastGPTClient,
  opts: { appId: string; chatId: string; filePath: string },
): Promise<UploadedChatFile> {
  const absPath = path.resolve(opts.filePath);
  if (!fs.existsSync(absPath)) {
    throw cliError('file_not_found', { message: `本地文件不存在：${opts.filePath}`, details: { path: opts.filePath } });
  }
  const filename = path.basename(absPath);
  const buf = fs.readFileSync(absPath);

  const presign = await client.post<{
    url?: string;
    key?: string;
    previewUrl?: string;
    headers?: Record<string, string>;
    fields?: Record<string, string>;
    maxSize?: number;
  }>('/api/core/chat/file/presignChatFilePostUrl', {
    filename,
    appId: opts.appId,
    chatId: opts.chatId,
  });

  if (!presign?.url) {
    throw cliError('api_error', {
      message: '获取 FastGPT 文件上传预签名地址失败',
      details: { filename, appId: opts.appId },
    });
  }
  if (presign.maxSize && buf.length > presign.maxSize) {
    throw cliError('bad_usage', {
      message: `文件体积 (${buf.length}B) 超过服务端限制 (${presign.maxSize}B)`,
    });
  }

  let upRes: Response;
  try {
    if (presign.fields) {
      const fd = new FormData();
      for (const [k, v] of Object.entries(presign.fields)) fd.append(k, String(v));
      fd.append('file', new Blob([buf]), filename);
      upRes = await fetch(presign.url, { method: 'POST', body: fd, signal: AbortSignal.timeout(120_000) });
    } else {
      upRes = await fetch(presign.url, {
        method: 'PUT',
        headers: presign.headers ?? {},
        body: buf,
        signal: AbortSignal.timeout(120_000),
      });
    }
  } catch (e) {
    throw cliError('network_error', {
      message: `上传本地文件到 FastGPT 存储失败：${(e as Error).message}`,
      details: { filename, uploadUrl: presign.url },
    });
  }

  if (!upRes.ok) {
    throw cliError('api_error', {
      message: `FastGPT 文件存储拒绝上传（HTTP ${upRes.status}）`,
      details: { filename, status: upRes.status },
    });
  }

  let previewUrl = presign.previewUrl;
  const key = presign.key ?? presign.fields?.key ?? '';
  if (!previewUrl && key) {
    const got = await client.post<{ url?: string } | string>('/api/core/chat/file/presignChatFileGetUrl', {
      key,
      appId: opts.appId,
    });
    previewUrl = typeof got === 'string' ? got : got?.url;
  }
  if (!previewUrl) {
    throw cliError('api_error', { message: '文件已上传但未能获取可引用 previewUrl', details: { key } });
  }

  return { filename, key, previewUrl, size: buf.length };
}

export type LogOutcome = 'empty_failed' | 'partial_with_error' | 'ok';

/** A21/A46 统一失败分级函数：穿透服务端 errorCount 盲区，支持 --final-only 仅按终态节点失败判定 */
export function classifyLogOutcome(input: {
  answerText: string;
  errorCount?: number;
  failedNodeCount?: number;
  /** A46：为 true 时仅看终态轨迹失败数（failedNodeCount），不受服务端历史 errorCount（含重试后成功）污染 */
  finalOnly?: boolean;
}): LogOutcome {
  const hasAnswer = input.answerText.trim().length > 0;
  const hasErr = input.finalOnly
    ? Number(input.failedNodeCount ?? 0) > 0
    : Number(input.errorCount ?? 0) > 0 || Number(input.failedNodeCount ?? 0) > 0;
  if (!hasAnswer) return 'empty_failed';
  if (hasErr) return 'partial_with_error';
  return 'ok';
}

export interface SilentUiCheckDiagnostic {
  verdict: 'has_offenders' | 'page_error';
  offenders?: UiOffender[];
  runCheckToasts?: string[];
  pageErrors?: string[];
}

export interface FailedTraceNode {
  nodeId: string;
  name: string;
  type?: string;
  error: string;
}

export interface SilentLogCheckDiagnostic {
  chatId: string;
  dataId?: string;
  executedNodes?: number;
  failedCount: number;
  failedNodes: FailedTraceNode[];
}

/** 递归提取执行轨迹（含 childrenResponses）中的所有报错节点 */
export function collectFailedTraceNodes(nodes: Array<Record<string, unknown>> | null | undefined): FailedTraceNode[] {
  const out: FailedTraceNode[] = [];
  const walk = (list: Array<Record<string, unknown>> | null | undefined) => {
    if (!Array.isArray(list)) return;
    for (const n of list) {
      const err = n.errorText ?? n.error;
      if (err) {
        out.push({
          nodeId: String(n.nodeId ?? ''),
          name: String(n.moduleName ?? n.nodeId ?? ''),
          ...(n.moduleType ? { type: String(n.moduleType) } : {}),
          error: String(err).slice(0, 240),
        });
      }
      if (Array.isArray(n.childrenResponses)) {
        walk(n.childrenResponses as Array<Record<string, unknown>>);
      }
    }
  };
  walk(nodes);
  return out;
}

/**
 * 静默日志轨迹兜底诊断（与 silentUiCheckOnFailure 完全对称）：
 * 当 run / wf test 无返回或失败时静默查询本次会话轨迹并筛选报错节点；
 * 仅在查出报错节点时返回精简诊断块，无报错、未登录或超时一律静默返回 null。
 */
export async function silentLogCheckOnFailure(opts: {
  client: FastGPTClient;
  appId: string;
  chatId: string;
  responseData?: Array<Record<string, unknown>>;
}): Promise<SilentLogCheckDiagnostic | null> {
  // 1. 响应已携带 responseData（传了 --trace）时直接筛选，零额外请求
  const inlineFailed = collectFailedTraceNodes(opts.responseData);
  if (inlineFailed.length > 0) {
    return {
      chatId: opts.chatId,
      executedNodes: opts.responseData?.length,
      failedCount: inlineFailed.length,
      failedNodes: inlineFailed,
    };
  }
  if (!opts.client.cookieHeader) return null;

  try {
    // 2. 拉取本会话最新 AI 消息 dataId（兼容服务端极短异步落库延迟，最多重试 1 次）
    let dataId: string | undefined;
    for (let attempt = 0; attempt < 2 && !dataId; attempt++) {
      if (attempt > 0) await new Promise((r) => setTimeout(r, 250));
      const rec = await opts.client
        .post<{ list?: Array<{ obj?: string; dataId?: string }> }>(
          '/api/core/chat/record/getRecords_v2',
          { appId: opts.appId, chatId: opts.chatId, offset: 0, pageSize: 6 },
          { timeoutMs: 5000, retries: 0 },
        )
        .catch(() => null);
      const lastAi = [...(rec?.list ?? [])].reverse().find((r) => r.obj === 'AI');
      if (lastAi?.dataId) dataId = lastAi.dataId;
    }
    if (!dataId) return null;

    // 3. 拉取节点轨迹并递归筛选报错节点
    const resNodes = await opts.client
      .get<Array<Record<string, unknown>>>(
        `/api/core/chat/record/getResData?appId=${encodeURIComponent(opts.appId)}&chatId=${encodeURIComponent(opts.chatId)}&dataId=${encodeURIComponent(dataId)}`,
        { timeoutMs: 5000, retries: 0 },
      )
      .catch(() => null);
    const failedNodes = collectFailedTraceNodes(resNodes);
    if (failedNodes.length === 0) return null;

    return {
      chatId: opts.chatId,
      dataId,
      ...(Array.isArray(resNodes) ? { executedNodes: resNodes.length } : {}),
      failedCount: failedNodes.length,
      failedNodes,
    };
  } catch {
    return null;
  }
}

export interface RunOnceResult {
  ok: boolean;
  appId: string;
  chatId: string;
  answer: string;
  pluginOutput?: Record<string, unknown>;
  unresolvedVars: string[];
  emptyAnswer: boolean;
  elapsedMs: number;
  uploadedFiles?: UploadedChatFile[];
  rootCause?: string;
  hint?: string;
  next_command?: string;
  diagnosticWarning?: string;
  failedNodes?: FailedTraceNode[];
  logCheck?: SilentLogCheckDiagnostic;
  uiCheck?: SilentUiCheckDiagnostic;
  responseData?: Array<Record<string, unknown>>;
}

/** 从节点执行明细中提取工具工作流（pluginOutput）返回值 */
export function extractPluginOutput(nodes: Array<Record<string, unknown>> | null | undefined): Record<string, unknown> | undefined {
  if (!Array.isArray(nodes)) return undefined;
  for (let i = nodes.length - 1; i >= 0; i--) {
    const n = nodes[i]!;
    if (n.moduleType === 'pluginOutput' && n.pluginOutput && typeof n.pluginOutput === 'object' && !Array.isArray(n.pluginOutput)) {
      return n.pluginOutput as Record<string, unknown>;
    }
  }
  return undefined;
}

/** 调用 OpenAPI /api/v1/chat/completions 执行一次对话（支持 --file / --file-local 与失败静默 log-check + ui-check） */
export async function executeAppOnce(opts: {
  client: FastGPTClient;
  accountHome: string;
  accountName: string | null;
  appId: string;
  question: string;
  key?: string;
  chatId?: string;
  variables?: Record<string, unknown>;
  files?: string[];
  localFiles?: string[];
  detail?: boolean;
  /** 目标为工具工作流（type="plugin"）时开启，内部请求 detail=true 以解析 pluginOutput */
  expectPlugin?: boolean;
  timeoutSec?: number;
  /** 工作流无返回或报错时是否静默执行一次画布 ui-check（默认 true；run batch 关闭） */
  autoUiCheck?: boolean;
  /** 工作流无返回或报错时是否静默查询执行日志筛选报错节点（默认 true；run batch 关闭） */
  autoLogCheck?: boolean;
  /** @deprecated 兼容别名，同 autoLogCheck */
  autoTraceDiagnose?: boolean;
  /** 缺 OpenAPI Key 且当前账号已有登录 Cookie 时自动创建并落盘（A70） */
  autoKey?: boolean;
  /** 可选注入画布检查器（便于单元测试） */
  uiChecker?: typeof silentUiCheckOnFailure;
  /** 可选注入日志检查器（便于单元测试） */
  logChecker?: typeof silentLogCheckOnFailure;
}): Promise<RunOnceResult> {
  let keyInfo = resolveApiKey(opts.accountHome, opts.accountName, opts.key);
  if (!keyInfo.key && opts.autoKey && opts.client.cookieHeader) {
    const created = await opts.client.post<string | { apiKey?: string }>('/api/support/openapi/create', {
      name: `cli-auto-${opts.accountName ?? 'default'}`,
    });
    const newKey = typeof created === 'string' ? created : created?.apiKey;
    if (newKey) {
      ensureAccountHome(opts.accountHome);
      const keyPath = path.join(opts.accountHome, 'apikey');
      fs.writeFileSync(keyPath, newKey + '\n', { mode: 0o600 });
      keyInfo = { key: newKey, source: 'account', path: keyPath };
    }
  }
  if (!keyInfo.key) {
    const siblings = findSiblingApiKeyAccounts(opts.accountHome, opts.accountName);
    const accLabel = opts.accountName ?? 'default';
    throw cliError('apikey_missing', {
      message: `当前账号（${accLabel}）未配置 OpenAPI Key`,
      hint:
        siblings.length > 0
          ? `同实例账号「${siblings[0]!.account}」已有 OpenAPI Key，可运行 fastgpt env key reuse ${siblings[0]!.account} 一键复用，或加 --auto-key 自动为当前账号创建`
          : '先运行 fastgpt env key create --name cli 创建 Key，或加 --auto-key 自动初始化',
      nextCommand: siblings.length > 0 ? `fastgpt env key reuse ${siblings[0]!.account}` : 'fastgpt env key create --name cli',
      ...(siblings.length > 0 ? { details: { sameBaseKeyAccounts: siblings.map((s) => s.account) } } : {}),
    });
  }

  const chatId = opts.chatId || `cli-${Date.now().toString(36)}`;
  const allFileEntries: Array<{ url: string; name: string }> = [];
  const uploadedFiles: UploadedChatFile[] = [];

  for (const raw of opts.files ?? []) {
    if (!/^https?:\/\//i.test(raw) && fs.existsSync(raw)) {
      // 友好兼容：用户在 --file 传了本地文件路径时自动走直传，不再报错卡壳
      const up = await uploadChatLocalFile(opts.client, { appId: opts.appId, chatId, filePath: raw });
      uploadedFiles.push(up);
      allFileEntries.push({ url: up.previewUrl, name: up.filename });
    } else {
      allFileEntries.push({ url: raw, name: raw.split('/').pop() || 'file' });
    }
  }

  for (const localPath of opts.localFiles ?? []) {
    const up = await uploadChatLocalFile(opts.client, { appId: opts.appId, chatId, filePath: localPath });
    uploadedFiles.push(up);
    allFileEntries.push({ url: up.previewUrl, name: up.filename });
  }

  const content: unknown =
    allFileEntries.length > 0
      ? [
          { type: 'text', text: opts.question },
          ...allFileEntries.map((f) =>
            /\.(png|jpe?g|webp|gif|bmp)(\?|$)/i.test(f.name)
              ? { type: 'image_url', image_url: { url: f.url } }
              : { type: 'file_url', name: f.name, url: f.url },
          ),
        ]
      : opts.question;

  const t0 = Date.now();
  const reqBody = JSON.stringify({
    chatId,
    stream: false,
    detail: Boolean(opts.detail || opts.expectPlugin),
    variables: opts.variables ?? {},
    messages: [{ role: 'user', content }],
    appId: opts.appId,
  });
  let res!: Response;
  for (let attempt = 0; ; attempt++) {
    try {
      res = await fetch(`${opts.client.requireBase()}/api/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${keyInfo.key}`,
        },
        body: reqBody,
        signal: AbortSignal.timeout((opts.timeoutSec ?? 300) * 1000),
      });
      if ((res.status === 502 || res.status === 503 || res.status === 504) && attempt < 2) {
        const delay = 1000 * (attempt + 1);
        emitProgress(`对话接口网关瞬态 HTTP ${res.status}，${delay}ms 后重试 ${attempt + 1}/2`);
        await new Promise((r) => setTimeout(r, delay));
        continue;
      }
      break;
    } catch (e) {
      const errMsg = e instanceof Error ? e.message : String(e);
      if (attempt < 2 && TRANSIENT_CONN_RE.test(errMsg) && !(e instanceof Error && e.name === 'TimeoutError')) {
        const delay = 1000 * (attempt + 1);
        emitProgress(`对话连接瞬态断开 (${errMsg})，${delay}ms 后重试 ${attempt + 1}/2`);
        await new Promise((r) => setTimeout(r, delay));
        continue;
      }
      throw cliError('network_error', {
        details: { url: '/api/v1/chat/completions', retries: attempt, reason: errMsg },
      });
    }
  }

  const runSilentUiCheck = async (): Promise<SilentUiCheckDiagnostic | null> => {
    if (opts.autoUiCheck === false) return null;
    const checker = opts.uiChecker ?? silentUiCheckOnFailure;
    return checker({ client: opts.client, accountHome: opts.accountHome, appId: opts.appId });
  };

  const runSilentLogCheck = async (
    responseData?: Array<Record<string, unknown>>,
  ): Promise<SilentLogCheckDiagnostic | null> => {
    if (opts.autoLogCheck === false || opts.autoTraceDiagnose === false) return null;
    const checker = opts.logChecker ?? silentLogCheckOnFailure;
    return checker({ client: opts.client, appId: opts.appId, chatId, responseData });
  };

  const formatUiCheckHint = (ui: SilentUiCheckDiagnostic): string => {
    const parts: string[] = [];
    if (ui.runCheckToasts?.length) {
      parts.push(`前端「运行」校验拦截：${ui.runCheckToasts.slice(0, 2).join(' | ')}`);
    }
    if (ui.offenders?.length) {
      parts.push(
        `静默画布检查发现 ${ui.offenders.length} 个报错节点：${ui.offenders
          .slice(0, 3)
          .map((o) => `${o.title || o.nodeId}(${o.issues.join('；')})`)
          .join(' | ')}`,
      );
    }
    if (ui.pageErrors?.length) {
      parts.push(`静默画布检查发现页面错误：${ui.pageErrors.join('；')}`);
    }
    return parts.length > 0 ? parts.join('；') : `静默画布检查发现异常（${ui.verdict}）`;
  };

  const formatLogCheckHint = (log: SilentLogCheckDiagnostic): string => {
    return `静默日志检查发现 ${log.failedCount} 个报错节点：${log.failedNodes
      .slice(0, 3)
      .map((n) => `${n.name}(${n.nodeId}): ${n.error}`)
      .join(' | ')}`;
  };

  const rawText = await res.text();
  if (!res.ok) {
    const [logCheck, uiCheck] = await Promise.all([runSilentLogCheck(), runSilentUiCheck()]);
    const hints = [logCheck ? formatLogCheckHint(logCheck) : '', uiCheck ? formatUiCheckHint(uiCheck) : ''].filter(Boolean);
    throw cliError('api_error', {
      message: `对话接口返回 HTTP ${res.status}${logCheck?.failedNodes[0] ? `（节点「${logCheck.failedNodes[0].name}」报错：${logCheck.failedNodes[0].error}）` : ''}`,
      ...(hints.length > 0 ? { hint: hints.join('；') } : {}),
      ...(logCheck
        ? {
            nextCommand: logCheck.dataId
              ? `fastgpt run trace ${opts.appId} ${chatId} ${logCheck.dataId}`
              : `fastgpt run trace ${opts.appId} ${chatId}`,
          }
        : uiCheck
          ? { nextCommand: `fastgpt wf ui ${opts.appId} --no-cache` }
          : {}),
      details: {
        appId: opts.appId,
        chatId,
        status: res.status,
        preview: rawText.slice(0, 300),
        ...(logCheck ? { failedNodes: logCheck.failedNodes, logCheck } : {}),
        ...(uiCheck ? { uiCheck } : {}),
      },
    });
  }

  let json: {
    choices?: Array<{ message?: { content?: unknown } }>;
    responseData?: Array<Record<string, unknown>>;
  };
  try {
    json = JSON.parse(rawText);
  } catch {
    const [logCheck, uiCheck] = await Promise.all([runSilentLogCheck(), runSilentUiCheck()]);
    const hints = [logCheck ? formatLogCheckHint(logCheck) : '', uiCheck ? formatUiCheckHint(uiCheck) : ''].filter(Boolean);
    throw cliError('api_error', {
      message: `对话接口返回了非 JSON 响应${logCheck?.failedNodes[0] ? `（节点「${logCheck.failedNodes[0].name}」报错：${logCheck.failedNodes[0].error}）` : ''}`,
      ...(hints.length > 0 ? { hint: hints.join('；') } : {}),
      ...(logCheck
        ? {
            nextCommand: logCheck.dataId
              ? `fastgpt run trace ${opts.appId} ${chatId} ${logCheck.dataId}`
              : `fastgpt run trace ${opts.appId} ${chatId}`,
          }
        : uiCheck
          ? { nextCommand: `fastgpt wf ui ${opts.appId} --no-cache` }
          : {}),
      details: {
        appId: opts.appId,
        chatId,
        preview: rawText.slice(0, 300),
        ...(logCheck ? { failedNodes: logCheck.failedNodes, logCheck } : {}),
        ...(uiCheck ? { uiCheck } : {}),
      },
    });
  }
  const respNodes = Array.isArray(json.responseData) ? json.responseData : [];
  const pluginOutput = extractPluginOutput(respNodes);
  let answer = extractAnswerText(json.choices?.[0]?.message?.content);
  if (!answer.trim() && pluginOutput && Object.keys(pluginOutput).length > 0) {
    // 工具工作流（type="plugin"）的返回值位于 pluginOutput 节点，而非 choices[0].message.content
    const keys = Object.keys(pluginOutput);
    answer =
      keys.length === 1 && typeof pluginOutput[keys[0]!] === 'string'
        ? String(pluginOutput[keys[0]!])
        : JSON.stringify(pluginOutput);
  }
  const unresolvedVars = [...new Set(answer.match(UNRESOLVED_VAR_RE) ?? [])];
  const emptyAnswer = answer.trim().length === 0;
  const inlineFailedNodes = collectFailedTraceNodes(respNodes);
  const hasFailure = emptyAnswer || unresolvedVars.length > 0 || inlineFailedNodes.length > 0;

  let rootCause: string | undefined;
  let hint: string | undefined;
  let nextCommand: string | undefined;
  let diagnosticWarning: string | undefined;
  let logCheck: SilentLogCheckDiagnostic | undefined;
  let uiCheck: SilentUiCheckDiagnostic | undefined;

  if (hasFailure) {
    // 复刻 ui-check：无返回或失败时，并发静默执行「日志轨迹诊断 + 画布 ui-check」（+ 空回答时查发布态）
    const checkPublishState = async (): Promise<'unpublished' | 'published' | 'no_cookie' | 'error'> => {
      if (!emptyAnswer) return 'published';
      if (!opts.client.cookieHeader) return 'no_cookie';
      try {
        const detail = await opts.client.get<{
          publishedVersionId?: string | null;
        }>(`/api/core/app/detail?appId=${encodeURIComponent(opts.appId)}`, { timeoutMs: 6000 });
        let unpublished = !detail?.publishedVersionId;
        if (unpublished) {
          const versRaw = await opts.client
            .post<{ list?: Array<{ isPublish?: boolean }> } | Array<{ isPublish?: boolean }>>(
              '/api/core/app/version/list',
              { appId: opts.appId, offset: 0, pageSize: 20 },
              { timeoutMs: 5000, retries: 1 },
            )
            .catch(() => null);
          const vList = Array.isArray(versRaw) ? versRaw : versRaw?.list ?? [];
          unpublished =
            detail && 'publishedVersionId' in detail
              ? !detail.publishedVersionId
              : !vList.some((v) => v.isPublish === true);
        }
        return unpublished ? 'unpublished' : 'published';
      } catch (e) {
        diagnosticWarning = `空回答根因探测失败：${e instanceof Error ? e.message : String(e)}`;
        return 'error';
      }
    };

    const [foundLog, foundUi, pubState] = await Promise.all([
      runSilentLogCheck(respNodes),
      runSilentUiCheck(),
      checkPublishState(),
    ]);

    if (foundLog) logCheck = foundLog;
    if (foundUi) uiCheck = foundUi;

    if (pubState === 'unpublished') {
      rootCause = 'app_not_published';
      hint = '该应用尚未发布正式版本（publishedVersionId 为空），OpenAPI 调用会静默返回空回答';
      nextCommand = `fastgpt wf ver publish ${opts.appId}`;
    } else if (logCheck) {
      const first = logCheck.failedNodes[0]!;
      rootCause = 'node_runtime_error';
      hint = `工作流节点「${first.name}」执行报错：${first.error}`;
      nextCommand = logCheck.dataId
        ? `fastgpt run trace ${opts.appId} ${chatId} ${logCheck.dataId}`
        : `fastgpt run trace ${opts.appId} ${chatId}`;
    } else if (emptyAnswer) {
      if (pubState === 'no_cookie') {
        hint = '空回答（未登录 Cookie 无法自动探测发布状态与日志），请核查应用是否已发布及 OpenAPI Key 归属';
        nextCommand = 'fastgpt env key show';
      } else if (pubState === 'error') {
        hint = '空回答，建议检查 OpenAPI Key 来源（fastgpt env key show）及执行轨迹';
        nextCommand = `fastgpt run trace ${opts.appId} ${chatId}`;
      } else {
        rootCause = 'empty_workflow_output';
        hint = `应用已发布但返回空回答。请按可能性排查：① 当前 OpenAPI Key（来源：${keyInfo.source}）是否属于该实例/团队；② 工作流是否未执行到回复节点或中途报错`;
        nextCommand = `fastgpt run trace ${opts.appId} ${chatId}`;
      }
    }

    if (uiCheck) {
      const uiSummary = formatUiCheckHint(uiCheck);
      if (emptyAnswer && (!rootCause || rootCause === 'empty_workflow_output')) {
        rootCause = 'canvas_validation_error';
        hint = uiSummary;
        nextCommand = `fastgpt wf ui ${opts.appId} --no-cache`;
      } else {
        hint = hint ? `${hint}；${uiSummary}` : uiSummary;
      }
    }
  }

  return {
    ok: unresolvedVars.length === 0 && !emptyAnswer && inlineFailedNodes.length === 0,
    appId: opts.appId,
    chatId,
    answer,
    ...(pluginOutput ? { pluginOutput } : {}),
    unresolvedVars,
    emptyAnswer,
    elapsedMs: Date.now() - t0,
    ...(uploadedFiles.length > 0 ? { uploadedFiles } : {}),
    ...(rootCause ? { rootCause } : {}),
    ...(hint ? { hint } : {}),
    ...(nextCommand ? { next_command: nextCommand } : {}),
    ...(diagnosticWarning ? { diagnosticWarning } : {}),
    ...(logCheck ? { failedNodes: logCheck.failedNodes, logCheck } : {}),
    ...(uiCheck ? { uiCheck } : {}),
    ...(opts.detail && json.responseData ? { responseData: json.responseData } : {}),
  };
}

export function registerRunDomain(): void {
  defineCommand({
    name: 'run',
    domain: 'run',
    summary: '运行应用对话/工作流（支持已登录 appId 与 --share 无登录态免登录分享页端到端测试）',
    offline: true,
    positionals: [{ name: 'appId', required: false, desc: '目标应用 appId（传 --share 时可省略）' }],
    flags: z.object({
      share: z.string().optional().describe('A58：免登录分享链接 shareId（不携带管理员 Cookie，真实走 outLink/init + v2/chat/completions）'),
      'auth-token': z.string().optional().describe('A58：配合 --share 透传给 hookUrl 的身份凭证（作为 outLinkUid）'),
      'init-only': z.boolean().default(false).describe('A58：配合 --share 仅验证 outLink/init 鉴权与 welcomeText，不发送对话'),
      question: z.string().default('你好').describe('提问内容（短参 -q）'),
      vars: z.string().optional().describe('JSON 格式全局变量'),
      file: z.array(z.string()).optional().describe('公网文件/图片 URL（也可传本地路径，自动直传）'),
      'file-local': z.array(z.string()).optional().describe('本地文件路径（直传 FastGPT 会话存储，无需公网隧道）'),
      key: z.string().optional().describe('显式指定 OpenAPI Key'),
      'auto-key': z.boolean().default(false).describe('A70：当前账号缺 OpenAPI Key 且已登录时自动按需创建并保存'),
      chatId: z.string().optional().describe('复用已有会话 ID'),
      trace: z.boolean().default(false).describe('是否返回节点级执行明细'),
      'log-check': z.boolean().default(true).describe('工作流无返回或报错时自动静默查询执行日志并筛选报错节点（可用 --no-log-check 关闭）'),
      'ui-check': z.boolean().default(true).describe('工作流无返回或报错时自动静默执行一次画布检查（可用 --no-ui-check 关闭）'),
      timeout: z.number().default(300).describe('请求超时秒数（默认 300s，适合复杂长工作流）'),
    }),
    shorts: { q: 'question' },
    examples: [
      'fastgpt run 67... -q "请总结这份招标文件" --file-local ./bidding.md',
      'fastgpt run --share <shareId> --auth-token <token> --vars \'{"devicetype":"AIO"}\' -q "设备坏了"',
      'fastgpt run 67... -q "测试" --trace --timeout 600',
    ],
    async run({ args, flags, global }) {
      const acc = resolveAccount(global.account);
      const client = new FastGPTClient(acc.home);
      const base = client.requireBase();
      const variables = parseJsonVars(flags.vars);

      // A58：无登录态免登录分享页端到端测试模式（严格不携带管理端 Cookie）
      if (flags.share) {
        return executeShareChatOnce({
          base,
          shareId: flags.share,
          authToken: flags['auth-token'],
          question: flags.question,
          variables,
          chatId: flags.chatId,
          initOnly: flags['init-only'],
          timeoutSec: flags.timeout,
        });
      }

      const appId = String(args.appId ?? '').trim();
      if (!appId) {
        throw cliError('missing_argument', {
          message: '请传入目标应用 appId，或使用 --share <shareId> 测免登录分享页',
          hint: '示例：fastgpt run <appId> -q "你好" 或 fastgpt run --share <shareId> -q "你好"',
        });
      }
      if (!client.cookieHeader && !flags.key && !resolveApiKey(acc.home, acc.name).key) {
        throw cliError('not_logged_in');
      }

      return executeAppOnce({
        client,
        accountHome: acc.home,
        accountName: acc.name,
        appId,
        question: flags.question,
        key: flags.key,
        autoKey: flags['auto-key'],
        chatId: flags.chatId,
        variables,
        files: flags.file,
        localFiles: flags['file-local'],
        detail: flags.trace,
        timeoutSec: flags.timeout,
        autoLogCheck: flags['log-check'],
        autoUiCheck: flags['ui-check'],
      });
    },
  });

  defineCommand({
    name: 'run batch',
    domain: 'run',
    summary: 'R2：单进程并发批量执行应用（支持 --ids-file / --input JSONL、--parallel、--retry 与 --resume 断点续跑）',
    positionals: [{ name: 'appId', required: true, desc: '目标应用 appId' }],
    flags: z.object({
      'ids-file': z.string().optional().describe('纯文本 ID 列表（每行一个，或 JSON 数组）'),
      input: z.string().optional().describe('JSONL 或 JSON 数组任务文件（每项支持 id/question/vars/files/chatId）'),
      'var-key': z.string().optional().describe('配合 --ids-file：将每行 ID 注入到指定全局变量键名'),
      question: z.string().default('你好').describe('默认提问（短参 -q；支持 {{id}} 模板替换）'),
      vars: z.string().optional().describe('JSON 格式公共全局变量'),
      key: z.string().optional().describe('显式指定 OpenAPI Key'),
      parallel: z.number().default(3).describe('并发度（1~20，默认 3）'),
      retry: z.number().default(1).describe('单任务失败重试次数（0~5，默认 1）'),
      timeout: z.number().default(300).describe('单任务超时秒数（默认 300s）'),
      out: z.string().optional().describe('增量写入结果的 JSONL 文件路径（配合 --resume 支持断点续跑）'),
      resume: z.boolean().default(false).describe('跳过 --out 文件中已成功 (ok:true) 的任务 ID'),
      'dry-run': z.boolean().default(false).describe('仅解析并预览批量任务，不发起请求'),
    }),
    shorts: { q: 'question' },
    examples: [
      'fastgpt run batch 67... --ids-file ids.txt --var-key docId -q "分类文档 {{id}}" --parallel 5 --retry 2 --out res.jsonl',
      'fastgpt run batch 67... --input tasks.jsonl --parallel 5 --out res.jsonl --resume',
    ],
    async run({ args, flags, global }) {
      const appId = String(args.appId);
      const baseVars = parseJsonVars(flags.vars);
      const allTasks = loadBatchTasks({
        idsFile: flags['ids-file'],
        inputFile: flags.input,
        varKey: flags['var-key'],
        defaultQuestion: flags.question,
        baseVars,
      });

      if (allTasks.length === 0) {
        throw cliError('bad_usage', { message: '批量输入为空，未解析到任何可执行任务' });
      }

      let skippedCompleted = 0;
      let pendingTasks = allTasks;
      if (flags.resume) {
        if (!flags.out) {
          throw cliError('missing_argument', { message: '--resume 需要配合 --out <result.jsonl> 指定结果文件路径' });
        }
        const doneSet = loadCompletedIds(flags.out);
        pendingTasks = allTasks.filter((t) => !doneSet.has(t.id));
        skippedCompleted = allTasks.length - pendingTasks.length;
      }

      if (flags['dry-run']) {
        return {
          ok: true,
          dryRun: true,
          appId,
          totalTasks: allTasks.length,
          skippedCompleted,
          pendingTasks: pendingTasks.length,
          parallel: flags.parallel,
          retry: flags.retry,
          preview: pendingTasks.slice(0, 5),
        };
      }

      const acc = resolveAccount(global.account);
      const client = new FastGPTClient(acc.home);
      const t0 = Date.now();

      const outcomes = await runConcurrentBatch(
        pendingTasks,
        async (task) => {
          const res = await executeAppOnce({
            client,
            accountHome: acc.home,
            accountName: acc.name,
            appId,
            question: task.question,
            key: flags.key,
            chatId: task.chatId ?? `batch-${task.id}-${Date.now().toString(36)}`,
            variables: task.vars,
            files: task.files,
            localFiles: task.localFiles,
            detail: false,
            timeoutSec: flags.timeout,
            autoUiCheck: false,
            autoLogCheck: false,
          });
          return {
            ok: res.ok,
            result: res,
            error: !res.ok
              ? res.hint || (res.emptyAnswer ? 'emptyAnswer' : `unresolvedVars:${res.unresolvedVars.join(',')}`)
              : undefined,
          };
        },
        {
          concurrency: flags.parallel,
          retries: flags.retry,
          onItemDone(outcome, doneCount, total) {
            if (flags.out) {
              appendJsonl(flags.out, {
                id: outcome.id,
                ok: outcome.ok,
                attempts: outcome.attempts,
                elapsedMs: outcome.elapsedMs,
                ...(outcome.result
                  ? {
                      chatId: outcome.result.chatId,
                      answer: outcome.result.answer,
                      emptyAnswer: outcome.result.emptyAnswer,
                    }
                  : {}),
                ...(outcome.error ? { error: outcome.error } : {}),
              });
            }
            if (doneCount === total || doneCount % 10 === 0 || !outcome.ok) {
              emitProgress(
                `run batch ${doneCount}/${total} (${outcome.id}: ${outcome.ok ? 'ok' : `fail: ${outcome.error}`})`,
                global.quiet,
              );
            }
          },
        },
      );

      const succeeded = outcomes.filter((o) => o.ok).length;
      const failedItems = outcomes
        .filter((o) => !o.ok)
        .map((o) => ({ id: o.id, attempts: o.attempts, error: o.error }));

      return {
        ok: failedItems.length === 0,
        appId,
        totalTasks: allTasks.length,
        skippedCompleted,
        executed: outcomes.length,
        succeeded,
        failedCount: failedItems.length,
        elapsedMs: Date.now() - t0,
        ...(flags.out ? { outFile: flags.out } : {}),
        ...(failedItems.length > 0 ? { failedSample: failedItems.slice(0, 20) } : {}),
        ...(failedItems.length > 0 && flags.out
          ? { next: `fastgpt run batch ${appId} ${flags['ids-file'] ? `--ids-file ${flags['ids-file']}` : `--input ${flags.input}`} --out ${flags.out} --resume` }
          : {}),
      };
    },
  });

  defineCommand({
    name: 'run upload',
    domain: 'run',
    summary: 'R1：直传本地文件到 FastGPT 会话存储，返回可引用的 previewUrl 句柄（无需公网隧道）',
    mutating: true,
    positionals: [
      { name: 'appId', required: true, desc: '目标应用 appId' },
      { name: 'file', required: true, desc: '本地文件路径' },
    ],
    flags: z.object({
      chatId: z.string().optional().describe('可选：归档到指定 chatId'),
    }),
    examples: ['fastgpt run upload 67... ./bidding.md'],
    async run({ args, flags, global }) {
      const acc = resolveAccount(global.account);
      const client = new FastGPTClient(acc.home);
      const chatId = flags.chatId || `cli-${Date.now().toString(36)}`;
      const uploaded = await uploadChatLocalFile(client, {
        appId: String(args.appId),
        chatId,
        filePath: String(args.file),
      });
      return {
        ok: true,
        appId: String(args.appId),
        chatId,
        ...uploaded,
        next: `fastgpt run ${args.appId} -q "处理上传的文件" --file "${uploaded.previewUrl}"`,
      };
    },
  });

  defineCommand({
    name: 'run logs',
    domain: 'run',
    summary: '查询应用线上对话日志列表（支持 --trace / --outcome 失败分级下钻，穿透 errorCount 盲区）',
    positionals: [{ name: 'appId', required: true, desc: '应用 appId' }],
    flags: z.object({
      days: z.number().default(7).describe('最近天数'),
      size: z.number().default(20).describe('返回条数'),
      page: z.number().default(1).describe('页码'),
      search: z.string().optional().describe('关键词搜索'),
      error: z.boolean().default(false).describe('仅看含报错的会话（配合 --trace / --final-only 可穿透 errorCount 盲区或剔除重试成功记录）'),
      'final-only': z.boolean().default(false).describe('A46：仅保留终态确实失败（空回答或终态轨迹含报错节点）的会话，剔除“重试后成功”记录（自动开启 --trace）'),
      trace: z.boolean().default(false).describe('A21：下钻查会话末条 AI 回复与节点错误，输出 outcome 与 finalFailures'),
      'trace-limit': z.number().default(20).describe('--trace 最多下钻会话数（默认 20）'),
      outcome: z
        .enum(['empty_failed', 'partial_with_error', 'ok'])
        .optional()
        .describe('按结果分级筛选（自动开启 --trace）：empty_failed | partial_with_error | ok'),
      source: z.array(z.string()).optional().describe('来源过滤，如 api,online'),
    }),
    examples: [
      'fastgpt run logs 67... --days 1 --trace',
      'fastgpt run logs 67... --days 7 --error --final-only',
      'fastgpt run logs 67... --days 7 --outcome empty_failed',
    ],
    async run({ args, flags, global }) {
      const acc = resolveAccount(global.account);
      const client = new FastGPTClient(acc.home);
      const appId = String(args.appId);
      const now = Date.now();
      const data = await client.post<{ list?: Array<Record<string, unknown>>; total?: number }>(
        '/api/core/app/logs/list',
        {
          appId,
          dateStart: new Date(now - flags.days * 86400 * 1000).toISOString(),
          dateEnd: new Date(now).toISOString(),
          offset: (flags.page - 1) * flags.size,
          pageSize: flags.size,
          ...(flags.search ? { searchKey: flags.search } : {}),
          ...(flags.source?.length ? { sources: flags.source } : {}),
        },
        { retries: 2 },
      );

      const finalOnly = Boolean(flags['final-only']);
      const needTrace = Boolean(flags.trace || flags.outcome || finalOnly);
      let list = data?.list ?? [];
      // 仅在未开启下钻时按服务端 errorCount 预过滤；开启下钻时留在分类后过滤，避免漏掉 errorCount=0 的零产出失败
      if (flags.error && !needTrace) {
        list = list.filter((item) => Number(item.errorCount ?? 0) > 0);
      }

      const traceCap = Math.max(1, flags['trace-limit']);
      const rows: Array<Record<string, unknown>> = list.map((item) => ({
        chatId: item.chatId,
        title: item.title,
        source: item.source,
        errorCount: Number(item.errorCount ?? 0),
        updateTime: item.updateTime,
      }));

      if (needTrace) {
        const inspectCount = Math.min(rows.length, traceCap);
        let cursor = 0;
        const worker = async () => {
          while (cursor < inspectCount) {
            const idx = cursor++;
            const row = rows[idx]!;
            const chatId = row.chatId ? String(row.chatId) : '';
            if (!chatId) continue;
            try {
              const rec = await client.post<{ list?: Array<{ obj?: string; value?: unknown; dataId?: string }> }>(
                '/api/core/chat/record/getRecords_v2',
                { appId, chatId, offset: 0, pageSize: 6 },
                { timeoutMs: 8000, retries: 1 },
              );
              const lastAi = [...(rec?.list ?? [])].reverse().find((r) => r.obj === 'AI');
              const valText = extractAnswerText(lastAi?.value);
              let failedNodes: FailedTraceNode[] = [];
              let executedNodes: number | undefined;
              let traceInspected = false;

              // 对有报错或空回答的会话，进一步查一次节点轨迹，并复用 collectFailedTraceNodes 保持与 run trace 100% 同口径
              if (lastAi?.dataId && (!valText.trim() || Number(row.errorCount ?? 0) > 0)) {
                const resNodes = await client
                  .get<Array<Record<string, unknown>>>(
                    `/api/core/chat/record/getResData?appId=${encodeURIComponent(appId)}&chatId=${encodeURIComponent(chatId)}&dataId=${encodeURIComponent(lastAi.dataId)}`,
                    { timeoutMs: 8000, retries: 1 },
                  )
                  .catch(() => null);
                if (Array.isArray(resNodes)) {
                  traceInspected = true;
                  executedNodes = resNodes.length;
                  failedNodes = collectFailedTraceNodes(resNodes);
                }
              }

              const errCnt = Number(row.errorCount ?? 0);
              const finalFailures = failedNodes.length;
              const recoveredAfterError = traceInspected && errCnt > 0 && finalFailures === 0 && valText.trim().length > 0;

              row.finalFailures = finalFailures;
              if (recoveredAfterError) row.recoveredAfterError = true;
              row.outcome = classifyLogOutcome({
                answerText: valText,
                errorCount: errCnt,
                failedNodeCount: finalFailures,
                finalOnly: finalOnly || traceInspected,
              });
              row.answerLength = valText.trim().length;
              if (executedNodes !== undefined) row.executedNodes = executedNodes;
              if (failedNodes.length > 0) row.failedNodes = failedNodes;
              if (lastAi?.dataId) row.lastDataId = lastAi.dataId;
            } catch (e) {
              row.traceError = e instanceof Error ? e.message : String(e);
            }
          }
        };
        await Promise.all(Array.from({ length: Math.min(5, inspectCount || 1) }, () => worker()));
      }

      let filteredRows = rows;
      if (finalOnly) {
        // A46：仅保留终态确实失败（空回答或终态节点失败数 > 0）的会话，剔除重试后成功与分支吞错记录
        filteredRows = filteredRows.filter(
          (r) => r.outcome === 'empty_failed' || Number(r.finalFailures ?? 0) > 0,
        );
      } else if (needTrace && flags.error) {
        filteredRows = filteredRows.filter(
          (r) => Number(r.errorCount ?? 0) > 0 || Number(r.finalFailures ?? 0) > 0 || (r.outcome && r.outcome !== 'ok'),
        );
      }
      if (flags.outcome) {
        filteredRows = filteredRows.filter((r) => r.outcome === flags.outcome);
      }

      const outcomeSummary = needTrace
        ? filteredRows.reduce<Record<string, number>>((acc, r) => {
            const k = String(r.outcome ?? 'uninspected');
            acc[k] = (acc[k] ?? 0) + 1;
            return acc;
          }, {})
        : undefined;

      return {
        ok: true,
        appId,
        total: data?.total ?? filteredRows.length,
        count: filteredRows.length,
        ...(outcomeSummary ? { outcomeSummary } : {}),
        list: filteredRows,
        ...(!needTrace
          ? {
              tip: '服务端 errorCount 含“重试后成功”且漏掉零产出失败，建议加 --trace 或 --error --final-only 下钻核实终态 finalFailures',
            }
          : {}),
        next: filteredRows[0]?.chatId ? `fastgpt run trace ${appId} ${filteredRows[0].chatId}` : undefined,
      };
    },
  });

  defineCommand({
    name: 'run trace',
    domain: 'run',
    summary: '渐进下钻：传 2 参看会话消息列表，传 3 参看单条回复的节点级轨迹与插件子链路',
    positionals: [
      { name: 'appId', required: true, desc: '应用 appId' },
      { name: 'chatId', required: true, desc: '会话 chatId' },
      { name: 'dataId', required: false, desc: '可选：单条回复 dataId（传入时展开节点与插件子链路轨迹）' },
    ],
    flags: z.object({
      size: z.number().default(20).describe('消息条数'),
      verbose: z.boolean().default(false).describe('是否输出完整原始节点入参/出参'),
    }),
    examples: ['fastgpt run trace 67... chat_1', 'fastgpt run trace 67... chat_1 data_1'],
    async run({ args, flags, global }) {
      const acc = resolveAccount(global.account);
      const client = new FastGPTClient(acc.home);
      const appId = String(args.appId);
      const chatId = String(args.chatId);
      const dataId = args.dataId as string | undefined;

      if (!dataId) {
        const res = await client.post<{ list?: Array<Record<string, unknown>> }>('/api/core/chat/record/getRecords_v2', {
          appId,
          chatId,
          offset: 0,
          pageSize: flags.size,
        });
        const records = (res?.list ?? []).map((r) => ({
          dataId: r.dataId,
          obj: r.obj,
          preview: typeof r.value === 'string' ? r.value.slice(0, 160) : JSON.stringify(r.value ?? '').slice(0, 160),
        }));
        const lastAi = [...records].reverse().find((r) => r.obj === 'AI');
        return {
          ok: true,
          appId,
          chatId,
          count: records.length,
          records,
          ...(lastAi?.dataId ? { next: `fastgpt run trace ${appId} ${chatId} ${lastAi.dataId}` } : {}),
        };
      }

      const nodes =
        (await client.get<Array<Record<string, unknown>>>(
          `/api/core/chat/record/getResData?appId=${encodeURIComponent(appId)}&chatId=${encodeURIComponent(chatId)}&dataId=${encodeURIComponent(dataId)}`,
        )) ?? [];

      // 关键修复 N1：错误 dataId 返回空数组时使用语义贴切的 trace_not_found
      if (nodes.length === 0) {
        throw cliError('trace_not_found', {
          message: `未找到 dataId="${dataId}" 对应的节点执行轨迹`,
          hint: `请先运行 fastgpt run trace ${appId} ${chatId} 获取有效的 AI 消息 dataId`,
          nextCommand: `fastgpt run trace ${appId} ${chatId}`,
          details: { appId, chatId, dataId },
        });
      }

      const failures: Array<{ nodeId: unknown; name: unknown; type: unknown; error: unknown }> = [];
      const simplifyNode = (r: Record<string, unknown>): Record<string, unknown> => {
        const errText = r.errorText ?? r.error;
        if (errText) {
          failures.push({ nodeId: r.nodeId, name: r.moduleName, type: r.moduleType, error: errText });
        }
        const row: Record<string, unknown> = {
          nodeId: r.nodeId,
          name: r.moduleName,
          type: r.moduleType,
          sec: r.runningTime,
          ...(errText ? { error: errText } : {}),
        };
        // 关键修复 A6：默认完整保留插件/工具内部 childrenResponses 精简子链路
        const kids = Array.isArray(r.childrenResponses) ? (r.childrenResponses as Array<Record<string, unknown>>) : null;
        if (kids && kids.length > 0) {
          row.childrenCount = kids.length;
          row.children = kids.map((k) => (flags.verbose ? k : simplifyNode(k)));
        }
        return row;
      };

      const mapped = nodes.map((r) => {
        const simplified = simplifyNode(r);
        return flags.verbose ? r : simplified;
      });

      const totalRunningTime = nodes.reduce((s, r) => s + Number(r.runningTime ?? 0), 0);
      const slowest = nodes.reduce<Record<string, unknown> | null>(
        (best, cur) => (!best || Number(cur.runningTime ?? 0) > Number(best.runningTime ?? 0) ? cur : best),
        null,
      );

      return {
        ok: true,
        appId,
        chatId,
        dataId,
        nodeCount: nodes.length,
        totalRunningTime: Number(totalRunningTime.toFixed(3)),
        ...(failures.length > 0 ? { failures } : {}),
        ...(slowest
          ? {
              slowest: {
                nodeId: slowest.nodeId,
                name: slowest.moduleName,
                type: slowest.moduleType,
                sec: slowest.runningTime,
              },
            }
          : {}),
        nodes: mapped,
      };
    },
  });
}
