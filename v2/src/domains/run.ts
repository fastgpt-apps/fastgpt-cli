/**
 * run 域：对话执行 + 本地文件直传 FastGPT 存储（R1）+ 线上日志分级（A21）+ 节点/插件子链路轨迹（A6/A20/N1）。
 * 同时导出 executeAppOnce() 与 uploadChatLocalFile() 供 wf test 复用。
 */
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { defineCommand } from '../core/command.ts';
import { cliError } from '../core/errors.ts';
import { resolveAccount } from '../infra/account.ts';
import { FastGPTClient } from '../infra/client.ts';
import { resolveApiKey } from './env.ts';

const UNRESOLVED_VAR_RE = /\{\{\$?[^}]+\$?\}\}/g;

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

export interface RunOnceResult {
  ok: boolean;
  appId: string;
  chatId: string;
  answer: string;
  unresolvedVars: string[];
  emptyAnswer: boolean;
  elapsedMs: number;
  uploadedFiles?: UploadedChatFile[];
  hint?: string;
  next_command?: string;
  responseData?: Array<Record<string, unknown>>;
}

/** 调用 OpenAPI /api/v1/chat/completions 执行一次对话（支持 --file 与 --file-local） */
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
  timeoutSec?: number;
}): Promise<RunOnceResult> {
  const keyInfo = resolveApiKey(opts.accountHome, opts.accountName, opts.key);
  if (!keyInfo.key) {
    throw cliError('apikey_missing', {
      message: `当前账号（${opts.accountName ?? 'default'}）未配置 OpenAPI Key`,
      nextCommand: 'fastgpt env key create --name cli',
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
  let res: Response;
  try {
    res = await fetch(`${opts.client.requireBase()}/api/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${keyInfo.key}`,
      },
      body: JSON.stringify({
        chatId,
        stream: false,
        detail: Boolean(opts.detail),
        variables: opts.variables ?? {},
        messages: [{ role: 'user', content }],
        appId: opts.appId,
      }),
      signal: AbortSignal.timeout((opts.timeoutSec ?? 300) * 1000),
    });
  } catch (e) {
    throw cliError('network_error', { details: { url: '/api/v1/chat/completions', reason: (e as Error).message } });
  }

  const rawText = await res.text();
  if (!res.ok) {
    throw cliError('api_error', {
      message: `对话接口返回 HTTP ${res.status}`,
      details: { appId: opts.appId, status: res.status, preview: rawText.slice(0, 300) },
    });
  }

  const json = JSON.parse(rawText) as {
    choices?: Array<{ message?: { content?: string } }>;
    responseData?: Array<Record<string, unknown>>;
  };
  const answer = json.choices?.[0]?.message?.content ?? '';
  const unresolvedVars = [...new Set(answer.match(UNRESOLVED_VAR_RE) ?? [])];
  const emptyAnswer = answer.trim().length === 0;

  // 关键修复 A18：空回答时顺手检查应用是否从未发布正式版本，直接给出根因与修复命令
  let hint: string | undefined;
  let nextCommand: string | undefined;
  if (emptyAnswer && opts.client.cookieHeader) {
    try {
      const vers = await opts.client.post<{ list?: Array<{ isPublish?: boolean }> }>(
        '/api/core/app/version/list',
        { appId: opts.appId, offset: 0, pageSize: 10 },
        { timeoutMs: 5000 },
      );
      const hasPublished = (vers?.list ?? []).some((v) => v.isPublish === true);
      if (!hasPublished) {
        hint = '该应用尚未发布正式版本（publishedVersionId 为空），OpenAPI 调用会静默返回空回答';
        nextCommand = `fastgpt wf ver publish ${opts.appId}`;
      }
    } catch {
      /* 忽略诊断探测异常 */
    }
  }

  return {
    ok: unresolvedVars.length === 0 && !emptyAnswer,
    appId: opts.appId,
    chatId,
    answer,
    unresolvedVars,
    emptyAnswer,
    elapsedMs: Date.now() - t0,
    ...(uploadedFiles.length > 0 ? { uploadedFiles } : {}),
    ...(hint ? { hint } : {}),
    ...(nextCommand ? { next_command: nextCommand } : {}),
    ...(opts.detail && json.responseData ? { responseData: json.responseData } : {}),
  };
}

export function registerRunDomain(): void {
  defineCommand({
    name: 'run',
    domain: 'run',
    summary: '调用 OpenAPI 运行一次应用对话/工作流（支持 --file-local 本地文件直传、变量与 --trace）',
    positionals: [{ name: 'appId', required: true, desc: '目标应用 appId' }],
    flags: z.object({
      question: z.string().default('你好').describe('提问内容（短参 -q）'),
      vars: z.string().optional().describe('JSON 格式全局变量'),
      file: z.array(z.string()).optional().describe('公网文件/图片 URL（也可传本地路径，自动直传）'),
      'file-local': z.array(z.string()).optional().describe('本地文件路径（直传 FastGPT 会话存储，无需公网隧道）'),
      key: z.string().optional().describe('显式指定 OpenAPI Key'),
      chatId: z.string().optional().describe('复用已有会话 ID'),
      trace: z.boolean().default(false).describe('是否返回节点级执行明细'),
      timeout: z.number().default(300).describe('请求超时秒数（默认 300s，适合复杂长工作流）'),
    }),
    shorts: { q: 'question' },
    examples: [
      'fastgpt run 67... -q "请总结这份招标文件" --file-local ./bidding.md',
      'fastgpt run 67... -q "测试" --trace --timeout 600',
    ],
    async run({ args, flags, global }) {
      const acc = resolveAccount(global.account);
      const client = new FastGPTClient(acc.home);
      const variables = flags.vars ? (JSON.parse(flags.vars) as Record<string, unknown>) : undefined;
      return executeAppOnce({
        client,
        accountHome: acc.home,
        accountName: acc.name,
        appId: String(args.appId),
        question: flags.question,
        key: flags.key,
        chatId: flags.chatId,
        variables,
        files: flags.file,
        localFiles: flags['file-local'],
        detail: flags.trace,
        timeoutSec: flags.timeout,
      });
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
    summary: '查询应用线上对话日志列表（支持 --error 与 --trace 失败分级下钻）',
    positionals: [{ name: 'appId', required: true, desc: '应用 appId' }],
    flags: z.object({
      days: z.number().default(7).describe('最近天数'),
      size: z.number().default(20).describe('返回条数'),
      page: z.number().default(1).describe('页码'),
      search: z.string().optional().describe('关键词搜索'),
      error: z.boolean().default(false).describe('仅看含报错的会话'),
      trace: z.boolean().default(false).describe('A21：对最近会话抽查回答是否为空，区分完全失败 vs 部分产出'),
      source: z.array(z.string()).optional().describe('来源过滤，如 api,online'),
    }),
    examples: ['fastgpt run logs 67... --days 7 --error --trace'],
    async run({ args, flags, global }) {
      const acc = resolveAccount(global.account);
      const client = new FastGPTClient(acc.home);
      const appId = String(args.appId);
      const now = Date.now();
      const data = await client.post<{ list?: Array<Record<string, unknown>>; total?: number }>('/api/core/app/logs/list', {
        appId,
        dateStart: new Date(now - flags.days * 86400 * 1000).toISOString(),
        dateEnd: new Date(now).toISOString(),
        offset: (flags.page - 1) * flags.size,
        pageSize: flags.size,
        ...(flags.search ? { searchKey: flags.search } : {}),
        ...(flags.source?.length ? { sources: flags.source } : {}),
      });
      let list = data?.list ?? [];
      if (flags.error) {
        list = list.filter((item) => Number(item.errorCount ?? 0) > 0);
      }

      const rows = await Promise.all(
        list.map(async (item, idx) => {
          const baseRow: Record<string, unknown> = {
            chatId: item.chatId,
            title: item.title,
            source: item.source,
            errorCount: item.errorCount ?? 0,
            updateTime: item.updateTime,
          };
          // A21：--trace 时对前 5 条会话查最后一条 AI 消息，区分 empty_failed / partial_with_error / ok
          if (flags.trace && idx < 5 && item.chatId) {
            try {
              const rec = await client.post<{ list?: Array<{ obj?: string; value?: unknown; dataId?: string }> }>(
                '/api/core/chat/record/getRecords_v2',
                { appId, chatId: String(item.chatId), offset: 0, pageSize: 6 },
                { timeoutMs: 8000 },
              );
              const lastAi = [...(rec?.list ?? [])].reverse().find((r) => r.obj === 'AI');
              const valText =
                typeof lastAi?.value === 'string'
                  ? lastAi.value.trim()
                  : Array.isArray(lastAi?.value)
                    ? lastAi.value
                        .map((v: any) => v?.text?.content || '')
                        .join('')
                        .trim()
                    : '';
              const hasErr = Number(item.errorCount ?? 0) > 0;
              baseRow.outcome = !valText ? 'empty_failed' : hasErr ? 'partial_with_error' : 'ok';
              if (lastAi?.dataId) baseRow.lastDataId = lastAi.dataId;
            } catch {
              /* ignore single row inspect error */
            }
          }
          return baseRow;
        }),
      );

      return {
        ok: true,
        appId,
        total: data?.total ?? rows.length,
        count: rows.length,
        list: rows,
        next: rows[0]?.chatId ? `fastgpt run trace ${appId} ${rows[0].chatId}` : undefined,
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

      // 关键修复 N1：错误 dataId 返回空数组时不再静默 ok:true
      if (nodes.length === 0) {
        throw cliError('app_not_found', {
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
