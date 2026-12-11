/**
 * kb 域：知识库入库主管道（kb ingest）+ 4 个派生原子步骤 + 库/文档/标签/第三方同步管理。
 *
 * 主管道 kb ingest <kbId> <target...> = kb plan → kb upload → kb tag → kb wait
 * 彻底合并 v1 的 8 条 ds add-* 命令，拆清 kb rm --confirm（删整库）与 kb doc rm（删文档）边界。
 */
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { defineCommand } from '../core/command.ts';
import { definePipeline } from '../core/pipeline.ts';
import { cliError } from '../core/errors.ts';
import { emitProgress } from '../core/output.ts';
import { resolveAccount } from '../infra/account.ts';
import { sleep } from '../infra/browser.ts';
import { FastGPTClient } from '../infra/client.ts';
import {
  FOLDER_DEFAULT_AVATAR,
  assertNoFolderCycle,
  collectTargetIds,
  listAllDatasetsWithPaths,
  resolveKbFolderTarget,
  type ResolvedFolder,
} from '../infra/folders.ts';

const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|bmp)$/i;
const TABLE_EXT_RE = /\.(csv|xlsx?)$/i;
const TAG_ACTIONS = new Set(['ls', 'list', 'create', 'update', 'rm', 'delete', 'set']);

/** 解析 --options 参数（支持 JSON 字符串数组或逗号/分号分隔，自动去空去重；传空串表示清空为 []） */
export function parseTagOptionsList(raw?: string): string[] | undefined {
  if (raw === undefined) return undefined;
  const s = raw.trim();
  if (!s) return [];
  if (s.startsWith('[')) {
    try {
      const parsed = JSON.parse(s);
      if (Array.isArray(parsed)) {
        return [...new Set(parsed.map((x) => String(x).trim()).filter(Boolean))];
      }
    } catch {
      /* 非 JSON 数组则回退分隔符拆分 */
    }
  }
  return [...new Set(s.split(/[,;|]/).map((x) => x.trim()).filter(Boolean))];
}

export interface DatasetTagMeta {
  tagId: string;
  tag: string;
  tagType: 'string' | 'number' | 'datetime' | 'array';
  options?: unknown[];
}

export interface TagPayloadItem {
  tagId: string;
  value?: string | number | string[];
  append?: boolean;
}

/** 从文件读取 ID 列表（支持每行一个 ID，或 JSON 字符串数组，自动去注释与空行） */
export function readIdListFile(filePath: string): string[] {
  if (!fs.existsSync(filePath)) {
    throw cliError('file_not_found', { message: `ID 列表文件不存在：${filePath}`, details: { path: filePath } });
  }
  const raw = fs.readFileSync(filePath, 'utf8').trim();
  if (!raw) return [];
  if (raw.startsWith('[')) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return [...new Set(parsed.map((x) => String(x).trim()).filter(Boolean))];
    } catch {
      /* 非 JSON 则按行解析 */
    }
  }
  return [
    ...new Set(
      raw
        .split(/\r?\n/)
        .map((line) => line.replace(/#.*$/, '').trim())
        .filter(Boolean),
    ),
  ];
}

/** 括号/引号感知的 pairs 拆分，支持 '文档类型=["技术文档","制度"],来源=企微' */
export function parseTagPairs(raw: string): Array<[string, string | undefined]> {
  const parts: string[] = [];
  let cur = '';
  let depth = 0;
  let quote: string | null = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (quote) {
      cur += ch;
      if (ch === quote && raw[i - 1] !== '\\') quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (ch === '[') {
      depth++;
      cur += ch;
    } else if (ch === ']') {
      depth = Math.max(0, depth - 1);
      cur += ch;
    } else if (ch === ',' && depth === 0) {
      if (cur.trim()) parts.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) parts.push(cur.trim());

  return parts.map((p) => {
    const eq = p.indexOf('=');
    if (eq < 0) return [p.trim(), undefined];
    return [p.slice(0, eq).trim(), p.slice(eq + 1).trim()];
  });
}

/** 按 FastGPT 商业版 tagType 契约转换标签值（string / number / datetime / array） */
export function coerceTagValue(tagType: string, raw: unknown): string | number | string[] | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  switch (tagType) {
    case 'number': {
      const n = Number(raw);
      if (!Number.isFinite(n)) {
        throw cliError('bad_usage', { message: `数值型标签需要有效数字，收到 "${raw}"` });
      }
      return n;
    }
    case 'datetime': {
      const s = String(raw).trim();
      const ms = /^\d+$/.test(s) ? Number(s) : Date.parse(s);
      if (!Number.isFinite(ms)) {
        throw cliError('bad_usage', { message: `日期型标签无法解析："${raw}"（支持 2026-01-01 / ISO / 毫秒时间戳）` });
      }
      return ms;
    }
    case 'array': {
      if (Array.isArray(raw)) return raw.map((x) => String(x).trim()).filter(Boolean);
      const s = String(raw).trim();
      if (s.startsWith('[')) {
        try {
          const parsed = JSON.parse(s);
          if (Array.isArray(parsed)) return parsed.map((x) => String(x).trim()).filter(Boolean);
        } catch {
          /* 回退分隔符拆分 */
        }
      }
      return s
        .split(/[,;|]/)
        .map((x) => x.trim())
        .filter(Boolean);
    }
    default:
      return String(raw);
  }
}

/** 解析标签名或 tagId 为服务端 batchSetCollectionTags 所需契约 */
export function resolveTagPayload(
  allTags: DatasetTagMeta[],
  pairs: Array<[string, string | undefined]>,
  opts: { mode: 'add' | 'remove'; append?: boolean; kbId?: string },
): {
  tags: TagPayloadItem[];
  applied: Array<{ tagId: string; tag: string; tagType: string; value?: unknown; append?: boolean }>;
} {
  const tags: TagPayloadItem[] = [];
  const applied: Array<{ tagId: string; tag: string; tagType: string; value?: unknown; append?: boolean }> = [];

  for (const [nameOrId, rawVal] of pairs) {
    const hit = allTags.find((t) => t.tagId === nameOrId || t.tag === nameOrId);
    if (!hit) {
      throw cliError('tag_not_found', {
        message: `知识库中不存在标签维度 "${nameOrId}"`,
        hint:
          allTags.length > 0
            ? `可用维度：${allTags.map((t) => `${t.tag}(${t.tagType})`).join('、')}`
            : '该知识库尚未创建任何标签维度，请先执行 kb tag create',
        nextCommand: opts.kbId
          ? allTags.length > 0
            ? `fastgpt kb tag ls ${opts.kbId}`
            : `fastgpt kb tag create ${opts.kbId} --tag 文档类型 --type array`
          : undefined,
        details: {
          missingTag: nameOrId,
          availableTags: allTags.map((t) => ({ tagId: t.tagId, tag: t.tag, tagType: t.tagType })),
        },
      });
    }

    const value = coerceTagValue(hit.tagType, rawVal);
    if (opts.mode === 'add' && value === undefined) {
      throw cliError('missing_argument', {
        message: `add 模式下标签 "${hit.tag}"（${hit.tagType}）必须提供取值`,
      });
    }
    const useAppend = Boolean(opts.append && hit.tagType === 'array');
    tags.push({
      tagId: hit.tagId,
      ...(value !== undefined ? { value } : {}),
      ...(useAppend ? { append: true } : {}),
    });
    applied.push({
      tagId: hit.tagId,
      tag: hit.tag,
      tagType: hit.tagType,
      ...(value !== undefined ? { value } : {}),
      ...(useAppend ? { append: true } : {}),
    });
  }

  return { tags, applied };
}

/** 解析 /api/core/dataset/collection/trainingDetail 真实响应（queuedCounts / errorCounts 对象 + 旧数字字段兜底） */
export function parseTrainingDetail(st: Record<string, unknown> | null | undefined): {
  pendingCount: number;
  pending: Record<string, number>;
  errors: Record<string, number>;
} {
  const pending: Record<string, number> = {};
  const errors: Record<string, number> = {};
  let pendingCount = 0;

  const qObj = st?.queuedCounts;
  if (qObj && typeof qObj === 'object' && !Array.isArray(qObj)) {
    for (const [k, v] of Object.entries(qObj as Record<string, unknown>)) {
      const n = Number(v ?? 0);
      if (n > 0) {
        pending[k] = n;
        pendingCount += n;
      }
    }
  } else {
    const legacy = Number(st?.queuedCount ?? 0) + Number(st?.trainingCount ?? 0);
    if (legacy > 0) {
      pending.legacy = legacy;
      pendingCount += legacy;
    }
  }

  const eObj = st?.errorCounts;
  if (eObj && typeof eObj === 'object' && !Array.isArray(eObj)) {
    for (const [k, v] of Object.entries(eObj as Record<string, unknown>)) {
      const n = Number(v ?? 0);
      if (n > 0) errors[k] = n;
    }
  }

  return { pendingCount, pending, errors };
}

export interface IngestItem {
  kind: 'file' | 'image' | 'table' | 'url' | 'text';
  target: string;
  name: string;
}

/** 扫描并归类导入目标（文件/目录递归/图片/表格/URL/纯文本） */
export function buildIngestPlan(
  targets: string[],
  opts: { text?: string; name?: string; exts?: string[] } = {},
): IngestItem[] {
  const items: IngestItem[] = [];
  const allowExt = opts.exts?.length ? new Set(opts.exts.map((e) => e.replace(/^\./, '').toLowerCase())) : null;

  if (opts.text) {
    items.push({ kind: 'text', target: opts.text, name: opts.name || `text-${Date.now().toString(36)}` });
  }

  const walk = (p: string) => {
    if (/^https?:\/\//i.test(p)) {
      items.push({ kind: 'url', target: p, name: opts.name || p });
      return;
    }
    if (!fs.existsSync(p)) {
      throw cliError('file_not_found', { message: `导入目标不存在：${p}`, details: { path: p } });
    }
    const stat = fs.statSync(p);
    if (stat.isDirectory()) {
      for (const entry of fs.readdirSync(p)) {
        if (entry.startsWith('.')) continue;
        walk(path.join(p, entry));
      }
      return;
    }
    const ext = path.extname(p).replace(/^\./, '').toLowerCase();
    if (allowExt && !allowExt.has(ext)) return;
    const kind = IMAGE_EXT_RE.test(p) ? 'image' : TABLE_EXT_RE.test(p) ? 'table' : 'file';
    items.push({ kind, target: path.resolve(p), name: path.basename(p) });
  };

  for (const t of targets) walk(t);
  return items;
}

export function registerKbDomain(): void {
  // ===== 4 个派生原子 Stage 命令 =====

  const kbPlan = defineCommand({
    name: 'kb plan',
    domain: 'kb',
    summary: 'Stage 1 [离线零副作用]：扫描文件/目录/URL，生成自动路由入库计划',
    offline: true,
    positionals: [
      { name: 'kbId', required: true, desc: '目标知识库 ID' },
      { name: 'targets', required: false, variadic: true, desc: '本地文件、目录或网页 URL（可传多个）' },
    ],
    flags: z.object({
      text: z.string().optional().describe('直接导入的纯文本内容'),
      name: z.string().optional().describe('文本/链接集合名称'),
      ext: z.array(z.string()).optional().describe('目录扫描时仅保留指定后缀，如 pdf,md'),
    }),
    examples: ['fastgpt kb plan 67... ./docs --ext pdf,md'],
    run({ args, flags, pipelineState }) {
      const targets = (args.targets as string[] | undefined) ?? [];
      const items = buildIngestPlan(targets, { text: flags.text, name: flags.name, exts: flags.ext });
      if (items.length === 0) {
        throw cliError('missing_argument', { message: '未找到任何可导入目标，请传入文件路径、目录、URL 或 --text' });
      }
      if (pipelineState) pipelineState.plan = items;
      const byKind = items.reduce<Record<string, number>>((acc, it) => {
        acc[it.kind] = (acc[it.kind] ?? 0) + 1;
        return acc;
      }, {});
      return { ok: true, kbId: String(args.kbId), total: items.length, byKind, preview: items.slice(0, 20) };
    },
  });

  const kbUpload = defineCommand({
    name: 'kb upload',
    domain: 'kb',
    summary: 'Stage 2 [自动路由上传]：按目标类型分发 localFile / images / link / text / backup',
    mutating: true,
    positionals: [
      { name: 'kbId', required: true, desc: '目标知识库 ID' },
      { name: 'targets', required: false, variadic: true, desc: '本地文件、目录或网页 URL' },
    ],
    flags: z.object({
      parent: z.string().optional().describe('目标父目录 collectionId'),
      'chunk-size': z.number().optional().describe('自定义分块大小'),
      'table-mode': z.enum(['backup', 'template']).default('backup').describe('CSV/Excel 导入模式'),
      selector: z.string().optional().describe('网页链接正文 CSS 选择器'),
    }),
    async run({ args, flags, global, pipelineState }) {
      const acc = resolveAccount(global.account);
      const client = new FastGPTClient(acc.home);
      const kbId = String(args.kbId);
      const items =
        (pipelineState?.plan as IngestItem[] | undefined) ??
        buildIngestPlan((args.targets as string[] | undefined) ?? []);

      const createdIds: string[] = [];
      const failed: Array<{ name: string; error: string }> = [];

      for (const item of items) {
        try {
          if (item.kind === 'text') {
            const r = await client.post<{ collectionId?: string }>('/api/core/dataset/collection/create/text', {
              datasetId: kbId,
              name: item.name,
              text: item.target,
              ...(flags.parent ? { parentId: flags.parent } : {}),
              ...(flags['chunk-size'] ? { chunkSize: flags['chunk-size'] } : {}),
            });
            if (r?.collectionId) createdIds.push(r.collectionId);
          } else if (item.kind === 'url') {
            const r = await client.post<{ collectionId?: string }>('/api/core/dataset/collection/create/link', {
              datasetId: kbId,
              link: item.target,
              ...(flags.selector ? { metadata: { webPageSelector: flags.selector } } : {}),
            });
            if (r?.collectionId) createdIds.push(r.collectionId);
          } else {
            const buf = fs.readFileSync(item.target);
            const endpoint =
              item.kind === 'image'
                ? '/api/core/dataset/collection/create/images'
                : item.kind === 'table'
                  ? `/api/core/dataset/collection/create/${flags['table-mode']}`
                  : '/api/core/dataset/collection/create/localFile';
            const dataField = JSON.stringify({
              datasetId: kbId,
              ...(flags.parent ? { parentId: flags.parent } : {}),
              ...(flags['chunk-size'] ? { chunkSize: flags['chunk-size'] } : {}),
            });
            const r = await client.upload<{ collectionId?: string }>(endpoint, {
              fields: { data: dataField },
              file: { name: item.name, buffer: buf },
            });
            if (r?.collectionId) createdIds.push(r.collectionId);
          }
        } catch (e) {
          failed.push({ name: item.name, error: e instanceof Error ? e.message : String(e) });
        }
      }

      if (pipelineState) pipelineState.collectionIds = createdIds;
      return {
        ok: failed.length === 0,
        kbId,
        uploaded: createdIds.length,
        failedCount: failed.length,
        collectionIds: createdIds,
        ...(failed.length ? { failed } : {}),
      };
    },
  });

  const kbTag = defineCommand({
    name: 'kb tag',
    domain: 'kb',
    summary: 'Stage 3 [标签管理]：文档标签维度与批量打标管理（ls | create | update | rm | set，自动解析 tagId 与类型）',
    positionals: [
      { name: 'actionOrKbId', required: true, desc: '操作 ls|create|update|rm|set，或直接传知识库 ID（默认 ls）' },
      { name: 'kbId', required: false, desc: '知识库 ID（首参为操作名时必填）' },
      { name: 'docId', required: false, desc: '文档 collectionId（set 时传入，或用 --ids / --ids-file）' },
    ],
    flags: z.object({
      tag: z.string().optional().describe('标签维度名称或 tagId'),
      type: z.enum(['string', 'number', 'datetime', 'array']).default('string').describe('create 时的标签类型'),
      rename: z.string().optional().describe('update 时的新维度名称'),
      options: z.string().optional().describe('create / update 时的预置选项列表（逗号分隔或 JSON 数组，update 时覆盖原选项）'),
      value: z.string().optional().describe('set 时的标签值（array 类型支持逗号分隔或 JSON 数组）'),
      ids: z.array(z.string()).optional().describe('批量打标的文档 ID 列表'),
      'ids-file': z.string().optional().describe('从文件读取文档 ID 列表（每行一个或 JSON 数组，自动分批提交）'),
      pairs: z.string().optional().describe('多组键值，如 "文档类型=技术文档,来源=企微"'),
      mode: z.enum(['add', 'remove']).default('add').describe('set 操作模式：add（写入/追加）| remove（移除）'),
      append: z.boolean().default(false).describe('array 类型标签追加而非覆盖'),
      'batch-size': z.number().default(100).describe('批量打标每批最大文档数'),
      confirm: z.boolean().default(false).describe('rm / delete 删除维度时的确认开关'),
      'dry-run': z.boolean().default(false).describe('仅打印解析后的请求体，不写入服务端（create / update / rm / set 均生效）'),
    }),
    examples: [
      'fastgpt kb tag ls 67...',
      'fastgpt kb tag create 67... --tag 来源 --type array --options "群聊,单聊,本地文件"',
      'fastgpt kb tag update 67... --tag 来源 --rename 会话来源 --options "群聊,单聊"',
      'fastgpt kb tag rm 67... --tag 废弃维度 --confirm',
      'fastgpt kb tag set 67... --ids-file ids.txt --pairs "文档类型=技术文档,来源=企微" --dry-run',
    ],
    async run({ args, flags, global, pipelineState }) {
      const acc = resolveAccount(global.account);
      const client = new FastGPTClient(acc.home);

      const first = String(args.actionOrKbId);
      let action: string;
      let kbId: string | undefined;
      let docId: string | undefined;
      if (TAG_ACTIONS.has(first)) {
        action = first;
        kbId = args.kbId ? String(args.kbId) : undefined;
        docId = args.docId ? String(args.docId) : undefined;
      } else {
        // 省略 action 时直接把首参当 kbId，默认执行 ls
        action = 'ls';
        kbId = first;
        docId = args.kbId ? String(args.kbId) : undefined;
      }

      if (!kbId) {
        throw cliError('missing_argument', {
          message: `用法：fastgpt kb tag ${action} <kbId>`,
          nextCommand: 'fastgpt describe kb tag',
        });
      }

      // 主管道模式下若未传 tag/pairs，自动跳过打标阶段
      if (pipelineState && !flags.tag && !flags.pairs) {
        return { ok: true, skipped: '未指定 --tag 或 --pairs，跳过打标' };
      }

      const fetchAllTags = async (): Promise<DatasetTagMeta[]> => {
        const res = await client.get<{ list?: Array<Record<string, unknown>> } | Array<Record<string, unknown>>>(
          `/api/proApi/core/dataset/tag/getAllTags?datasetId=${encodeURIComponent(kbId)}`,
        );
        const rows = Array.isArray(res) ? res : res?.list ?? [];
        return rows.map((t) => ({
          tagId: String(t._id ?? t.tagId ?? ''),
          tag: String(t.tag ?? ''),
          tagType: (t.tagType as DatasetTagMeta['tagType']) || 'string',
          ...(Array.isArray(t.options) ? { options: t.options } : {}),
        }));
      };

      const findTargetTag = async (nameOrId: string): Promise<DatasetTagMeta> => {
        const allTags = await fetchAllTags();
        const hit = allTags.find((t) => t.tagId === nameOrId || t.tag === nameOrId);
        if (!hit) {
          throw cliError('tag_not_found', {
            message: `知识库中不存在标签维度 "${nameOrId}"`,
            hint:
              allTags.length > 0
                ? `可用维度：${allTags.map((t) => `${t.tag}(${t.tagType})`).join('、')}`
                : '该知识库尚未创建任何标签维度',
            nextCommand: `fastgpt kb tag ls ${kbId}`,
            details: { missingTag: nameOrId, availableTags: allTags.map((t) => ({ tagId: t.tagId, tag: t.tag, tagType: t.tagType })) },
          });
        }
        return hit;
      };

      if (action === 'ls' || action === 'list') {
        const tags = await fetchAllTags();
        return { ok: true, kbId, count: tags.length, tags };
      }

      if (action === 'create') {
        if (!flags.tag) {
          throw cliError('missing_argument', {
            message: '用法：fastgpt kb tag create <kbId> --tag <名> [--type string|number|datetime|array] [--options a,b,c]',
          });
        }
        const parsedOptions = parseTagOptionsList(flags.options);
        const createBody = {
          datasetId: kbId,
          tag: flags.tag,
          tagType: flags.type,
        };
        // A42 修复：--dry-run 绝不写库，仅预览将发送的 create（以及 A45 自动补发的 update）请求体
        if (flags['dry-run']) {
          return {
            ok: true,
            dryRun: true,
            kbId,
            request: {
              method: 'POST',
              path: '/api/proApi/core/dataset/tag/create',
              body: createBody,
            },
            ...(parsedOptions && parsedOptions.length > 0
              ? {
                  followUpUpdate: {
                    method: 'PUT',
                    path: '/api/proApi/core/dataset/tag/update',
                    body: { datasetId: kbId, tagId: '<createdTagId>', tag: flags.tag, options: parsedOptions },
                    note: 'FastGPT 服务端 tag/create 会忽略 options，正式执行时将自动追发 tag/update 写入选项',
                  },
                }
              : {}),
          };
        }

        const created = await client.post<string | Record<string, unknown>>('/api/proApi/core/dataset/tag/create', createBody);
        const tagId = String(typeof created === 'string' ? created : (created?._id ?? created?.tagId ?? created));

        // A45 修复：服务端 tag/create 会丢弃 options，若传入 --options 则自动追发 tag/update 写入选项
        let finalOptions: unknown[] | undefined;
        if (parsedOptions && parsedOptions.length > 0) {
          await client.put('/api/proApi/core/dataset/tag/update', {
            datasetId: kbId,
            tagId,
            tag: flags.tag,
            options: parsedOptions,
          });
          const refreshed = await fetchAllTags().catch(() => []);
          const hit = refreshed.find((t) => t.tagId === tagId || t.tag === flags.tag);
          finalOptions = hit?.options ?? parsedOptions;
        }

        return {
          ok: true,
          kbId,
          tagId,
          tag: flags.tag,
          tagType: flags.type,
          ...(finalOptions !== undefined ? { options: finalOptions } : {}),
        };
      }

      // A44 修复：新增 kb tag update，支持改维度名与覆盖选项（自动补齐服务端必填的 tag 字段）
      if (action === 'update') {
        if (!flags.tag) {
          throw cliError('missing_argument', {
            message: '用法：fastgpt kb tag update <kbId> --tag <原维度名或tagId> [--rename <新名>] [--options a,b,c]',
          });
        }
        const parsedOptions = parseTagOptionsList(flags.options);
        if (flags.rename === undefined && parsedOptions === undefined) {
          throw cliError('missing_argument', {
            message: '请至少指定 --rename 或 --options 之一',
            hint: `示例：fastgpt kb tag update ${kbId} --tag ${flags.tag} --options "选项A,选项B"`,
          });
        }
        const target = await findTargetTag(flags.tag);
        const nextTagName = flags.rename?.trim() || target.tag;
        const body: Record<string, unknown> = {
          datasetId: kbId,
          tagId: target.tagId,
          tag: nextTagName,
          ...(parsedOptions !== undefined ? { options: parsedOptions } : {}),
        };

        if (flags['dry-run']) {
          return {
            ok: true,
            dryRun: true,
            kbId,
            target,
            request: { method: 'PUT', path: '/api/proApi/core/dataset/tag/update', body },
          };
        }

        await client.put('/api/proApi/core/dataset/tag/update', body);
        const refreshed = await fetchAllTags().catch(() => []);
        const updated = refreshed.find((t) => t.tagId === target.tagId);
        return {
          ok: true,
          kbId,
          tagId: target.tagId,
          tag: updated?.tag ?? nextTagName,
          tagType: updated?.tagType ?? target.tagType,
          ...(updated?.options !== undefined
            ? { options: updated.options }
            : parsedOptions !== undefined
              ? { options: parsedOptions }
              : {}),
        };
      }

      // A44 修复：新增 kb tag rm / delete，严格使用 query 参数 datasetId + id，且默认强制 --confirm 防误删
      if (action === 'rm' || action === 'delete') {
        if (!flags.tag) {
          throw cliError('missing_argument', {
            message: '用法：fastgpt kb tag rm <kbId> --tag <维度名或tagId> --confirm',
          });
        }
        const target = await findTargetTag(flags.tag);
        const query = { datasetId: kbId, id: target.tagId };
        if (flags['dry-run'] || !flags.confirm) {
          return {
            ok: true,
            dryRun: true,
            kbId,
            wouldDeleteTag: target,
            request: { method: 'DELETE', path: '/api/proApi/core/dataset/tag/delete', query },
            next: `fastgpt kb tag rm ${kbId} --tag ${JSON.stringify(target.tag)} --confirm`,
          };
        }

        await client.del('/api/proApi/core/dataset/tag/delete', query);
        return {
          ok: true,
          kbId,
          deletedTag: target,
        };
      }

      if (action === 'set') {
        const fileIds = flags['ids-file'] ? readIdListFile(flags['ids-file']) : [];
        const rawIds = [
          ...(flags.ids ?? []),
          ...fileIds,
          ...(docId ? [docId] : []),
          ...(!flags.ids?.length && !fileIds.length && !docId
            ? ((pipelineState?.collectionIds as string[] | undefined) ?? [])
            : []),
        ];
        const targetIds = [...new Set(rawIds.map((x) => x.trim()).filter(Boolean))];
        if (targetIds.length === 0) {
          throw cliError('missing_argument', { message: '缺少目标文档 ID（位置参数 docId、--ids 或 --ids-file）' });
        }

        const pairs = flags.pairs
          ? parseTagPairs(flags.pairs)
          : flags.tag
            ? ([[flags.tag, flags.value]] as Array<[string, string | undefined]>)
            : [];
        if (pairs.length === 0) {
          throw cliError('missing_argument', { message: '请指定 --tag/--value 或 --pairs' });
        }

        const allTags = await fetchAllTags();
        const { tags, applied } = resolveTagPayload(allTags, pairs, {
          mode: flags.mode,
          append: flags.append,
          kbId,
        });

        const batchSize = Math.max(1, Math.min(500, flags['batch-size']));
        const batches: string[][] = [];
        for (let i = 0; i < targetIds.length; i += batchSize) {
          batches.push(targetIds.slice(i, i + batchSize));
        }

        if (flags['dry-run']) {
          return {
            ok: true,
            dryRun: true,
            kbId,
            totalDocs: targetIds.length,
            batchCount: batches.length,
            sampleBody: {
              datasetId: kbId,
              collectionIds: batches[0]!.slice(0, 10),
              mode: flags.mode,
              tags,
            },
            applied,
          };
        }

        let succeeded = 0;
        const failedBatches: Array<{ batchIndex: number; count: number; error: string }> = [];
        for (let i = 0; i < batches.length; i++) {
          const chunk = batches[i]!;
          if (batches.length > 1) {
            emitProgress(`kb tag set 批次 ${i + 1}/${batches.length}（${chunk.length} 份文档）`, global.quiet);
          }
          try {
            await client.post(
              '/api/proApi/core/dataset/tag/batchSetCollectionTags',
              {
                datasetId: kbId,
                collectionIds: chunk,
                mode: flags.mode,
                tags,
              },
              { retries: 2 },
            );
            succeeded += chunk.length;
          } catch (e) {
            failedBatches.push({
              batchIndex: i + 1,
              count: chunk.length,
              error: e instanceof Error ? e.message : String(e),
            });
          }
        }

        // 单文档写入后回查确认落库（batchSetCollectionTags 成功时返回 null）
        let verified: boolean | undefined;
        let storedTags: unknown = undefined;
        if (targetIds.length === 1 && failedBatches.length === 0) {
          const d = await client
            .get<{ collection?: { tags?: unknown }; tags?: unknown }>(
              `/api/core/dataset/collection/detail?id=${encodeURIComponent(targetIds[0]!)}`,
            )
            .catch(() => null);
          const fetchedTags = d?.collection?.tags ?? d?.tags;
          storedTags = fetchedTags;
          if (Array.isArray(fetchedTags)) {
            verified =
              flags.mode === 'add'
                ? applied.every((a) => fetchedTags.some((s: any) => s?.tag === a.tag || s?.tagId === a.tagId))
                : true;
          }
        }

        return {
          ok: failedBatches.length === 0,
          kbId,
          mode: flags.mode,
          taggedCount: succeeded,
          totalDocs: targetIds.length,
          batchCount: batches.length,
          applied,
          ...(verified !== undefined ? { verified, storedTags } : {}),
          ...(failedBatches.length > 0 ? { failedBatches } : {}),
        };
      }

      throw cliError('bad_usage', { message: `未知操作：kb tag ${action}`, hint: '可用：ls | create | update | rm | set' });
    },
  });

  const kbWait = defineCommand({
    name: 'kb wait',
    domain: 'kb',
    summary: 'Stage 4 [等训练+验召回]：轮询文档训练至完成，传 -q 时顺带跑一次检索召回验证',
    positionals: [
      { name: 'kbId', required: true, desc: '知识库 ID' },
      { name: 'docIds', required: false, variadic: true, desc: '待观察训练进度的文档 collectionId' },
    ],
    flags: z.object({
      timeout: z.number().default(120).describe('最长等待秒数'),
      question: z.string().optional().describe('训练完成后顺带验证的检索词（短参 -q）'),
    }),
    shorts: { q: 'question' },
    async run({ args, flags, global, pipelineState }) {
      const acc = resolveAccount(global.account);
      const client = new FastGPTClient(acc.home);
      const kbId = String(args.kbId);
      const ids =
        (args.docIds as string[] | undefined)?.length
          ? (args.docIds as string[])
          : ((pipelineState?.collectionIds as string[] | undefined) ?? []);

      const deadline = Date.now() + flags.timeout * 1000;
      let done = ids.length === 0;
      let lastPending: Record<string, Record<string, number>> = {};
      let trainingErrors: Record<string, Record<string, number>> = {};

      while (!done && Date.now() < deadline) {
        let totalPending = 0;
        lastPending = {};
        trainingErrors = {};
        for (const id of ids) {
          const st = await client.get<Record<string, unknown>>(
            `/api/core/dataset/collection/trainingDetail?collectionId=${encodeURIComponent(id)}`,
          );
          const parsed = parseTrainingDetail(st);
          totalPending += parsed.pendingCount;
          if (parsed.pendingCount > 0) lastPending[id] = parsed.pending;
          if (Object.keys(parsed.errors).length > 0) trainingErrors[id] = parsed.errors;
        }
        if (totalPending === 0) {
          done = true;
          break;
        }
        await sleep(2000);
      }

      let searchPreview: unknown = undefined;
      if (done && flags.question) {
        const res = await client.post<{ list?: Array<{ q?: string; score?: unknown }> }>(
          '/api/core/dataset/searchTest',
          {
            datasetId: kbId,
            text: flags.question,
            limit: 1500,
            similarity: 0.4,
          },
          { retries: 2 },
        );
        searchPreview = { hitCount: res?.list?.length ?? 0, top1: res?.list?.[0]?.q?.slice(0, 120) ?? null };
      }

      const hasErrors = Object.keys(trainingErrors).length > 0;
      return {
        ok: done && !hasErrors,
        kbId,
        checkedDocs: ids.length,
        done,
        ...(Object.keys(lastPending).length > 0 ? { pending: lastPending } : {}),
        ...(hasErrors ? { trainingErrors } : {}),
        ...(searchPreview ? { searchPreview } : {}),
      };
    },
  });

  // ===== 主管道：kb ingest =====
  definePipeline({
    name: 'kb ingest',
    domain: 'kb',
    summary: '知识库统一入库主管道：plan → upload → tag → wait（自动路由文件/目录/图片/URL/文本）',
    mutating: true,
    positionals: [
      { name: 'kbId', required: true, desc: '目标知识库 ID' },
      { name: 'targets', required: false, variadic: true, desc: '本地文件、目录或网页 URL' },
    ],
    examples: [
      'fastgpt kb ingest 67... ./docs --ext pdf,md --pairs "部门=法务" -q "年假"',
      'fastgpt kb ingest 67... ./docs --until plan',
    ],
    stages: [
      { id: 'plan', cmd: kbPlan, required: true },
      { id: 'upload', cmd: kbUpload },
      { id: 'tag', cmd: kbTag, mapInput: (ctx) => ({ args: { actionOrKbId: 'set', kbId: ctx.args.kbId } }) },
      { id: 'wait', cmd: kbWait, mapInput: (ctx) => ({ args: { kbId: ctx.args.kbId } }) },
    ],
  });

  // ===== 知识库与文档常规管理 =====
  defineCommand({
    name: 'kb ls',
    domain: 'kb',
    summary: '列出知识库与文件夹（支持 --parent <路径|id> / --all 递归与 --search 关键词筛选，返回 datasets 与 folders）',
    flags: z.object({
      all: z.boolean().default(false).describe('递归下钻指定目录或全部文件夹'),
      parent: z.string().optional().describe('只看指定文件夹下（支持路径如 "生产使用"、folderId 或 "/"）'),
      search: z.string().optional().describe('名称子串搜索'),
    }),
    examples: ['fastgpt kb ls', 'fastgpt kb ls --parent 生产使用', 'fastgpt kb ls --all --search 制度'],
    async run({ flags, global }) {
      const acc = resolveAccount(global.account);
      const client = new FastGPTClient(acc.home);
      type DatasetRow = { _id: string; name: string; type: string; intro?: string; parentId?: string | null };
      const fetchLevel = async (parentId: string | null, searchKey?: string): Promise<DatasetRow[]> => {
        const raw = await client.post<DatasetRow[] | { list?: DatasetRow[] }>(
          '/api/core/dataset/list',
          {
            parentId,
            ...(searchKey ? { searchKey } : {}),
          },
          { retries: 2 },
        );
        return Array.isArray(raw) ? raw : raw?.list ?? [];
      };

      const startFolder = flags.parent !== undefined ? await resolveKbFolderTarget(client, flags.parent) : null;
      const startParentId = startFolder?.id ?? null;
      const startPrefix = startFolder?.id ? startFolder.path : '';

      const collected: Array<{ id: string; name: string; type: string; intro?: string; parentId: string | null; path: string }> = [];
      if (!flags.all) {
        const list = await fetchLevel(startParentId, flags.search);
        for (const d of list) {
          const fullPath = startPrefix ? `${startPrefix}/${d.name}` : d.name;
          collected.push({
            id: d._id,
            name: d.name,
            type: d.type,
            ...(d.intro ? { intro: d.intro } : {}),
            parentId: d.parentId ?? null,
            path: fullPath,
          });
        }
      } else {
        // 与 wf ls --all 对齐：BFS 递归遍历所有知识库文件夹
        const queue: Array<{ parentId: string | null; prefix: string }> = [{ parentId: startParentId, prefix: startPrefix }];
        const visited = new Set<string>();
        while (queue.length > 0) {
          const cur = queue.shift()!;
          const rows = await fetchLevel(cur.parentId);
          for (const d of rows) {
            if (!d._id || visited.has(d._id)) continue;
            visited.add(d._id);
            const fullPath = cur.prefix ? `${cur.prefix}/${d.name}` : d.name;
            if (d.type === 'folder') {
              queue.push({ parentId: d._id, prefix: fullPath });
            }
            if (flags.search && !fullPath.toLowerCase().includes(flags.search.toLowerCase())) continue;
            collected.push({
              id: d._id,
              name: d.name,
              type: d.type,
              ...(d.intro ? { intro: d.intro } : {}),
              parentId: d.parentId ?? null,
              path: fullPath,
            });
          }
        }
      }

      const folders = collected.filter((d) => d.type === 'folder');
      return {
        ok: true,
        ...(startFolder ? { parent: startFolder.path } : {}),
        total: collected.length,
        folderCount: folders.length,
        datasets: collected,
        folders,
      };
    },
  });

  defineCommand({
    name: 'kb mkdir',
    domain: 'kb',
    summary: '新建知识库文件夹（自动补齐必填 intro 与官方文件夹图标，支持 --parent 嵌套创建）',
    mutating: true,
    positionals: [{ name: 'name', required: true, desc: '文件夹名称' }],
    flags: z.object({
      parent: z.string().optional().describe('父文件夹（支持路径、folderId 或 "/"）'),
      intro: z.string().optional().describe('文件夹简介（默认空串）'),
      avatar: z.string().optional().describe('图标路径（默认 /imgs/files/folder.svg）'),
    }),
    examples: ['fastgpt kb mkdir 生产使用', 'fastgpt kb mkdir 合同库 --parent 生产使用'],
    async run({ args, flags, global }) {
      const name = String(args.name ?? '').trim();
      if (!name) {
        throw cliError('missing_argument', { message: '文件夹名称不能为空' });
      }
      const acc = resolveAccount(global.account);
      const client = new FastGPTClient(acc.home);
      let resolvedParent: ResolvedFolder | null = null;
      if (flags.parent !== undefined) {
        resolvedParent = await resolveKbFolderTarget(client, flags.parent);
      }
      const avatar = flags.avatar || FOLDER_DEFAULT_AVATAR;
      const parentId = resolvedParent?.id ?? null;
      const id = await client.post<string>(
        '/api/core/dataset/create',
        {
          name,
          type: 'folder',
          intro: flags.intro ?? '',
          avatar,
          parentId,
        },
        { retries: 0 },
      );
      const fullPath = resolvedParent?.id ? `${resolvedParent.path}/${name}` : name;
      return {
        ok: true,
        id,
        kbId: id,
        name,
        type: 'folder',
        avatar,
        parentId,
        path: fullPath,
      };
    },
  });

  defineCommand({
    name: 'kb mv',
    domain: 'kb',
    summary: '移动单个或批量知识库/文件夹到目标目录（支持路径、folderId、"/" 移回根目录）',
    mutating: true,
    positionals: [
      { name: 'kbId', required: false, desc: '单个知识库或文件夹 ID（批量移动时可省略，改用 --ids 或 --ids-file）' },
    ],
    flags: z.object({
      to: z.string().describe('目标文件夹（支持路径如 "生产使用"、folderId，或 "/" 移回根目录）'),
      ids: z.string().optional().describe('批量移动的 ID 列表（逗号或空白分隔）'),
      'ids-file': z.string().optional().describe('从文件读取待移动 ID 列表（每行一个）'),
      'dry-run': z.boolean().default(false).describe('仅校验并预览移动计划，不落库'),
    }),
    examples: [
      'fastgpt kb mv 67... --to 生产使用',
      'fastgpt kb mv --ids id1,id2 --to 待删除',
      'fastgpt kb mv 67... --to /',
    ],
    async run({ args, flags, global }) {
      const targetIds = collectTargetIds({
        single: args.kbId ? String(args.kbId) : undefined,
        ids: flags.ids,
        idsFile: flags['ids-file'],
      });
      if (targetIds.length === 0) {
        throw cliError('missing_argument', {
          message: '请传入待移动的知识库/文件夹 ID，或使用 --ids / --ids-file',
          hint: '示例：fastgpt kb mv <kbId> --to 生产使用',
        });
      }

      const acc = resolveAccount(global.account);
      const client = new FastGPTClient(acc.home);
      const all = await listAllDatasetsWithPaths(client);
      const byId = new Map(all.map((d) => [d.id, d]));
      const dest = await resolveKbFolderTarget(client, flags.to, { preloaded: all });

      const items = targetIds.map((id) => {
        const entry = byId.get(id);
        if (!entry) {
          throw cliError('dataset_not_found', {
            message: `未找到知识库或文件夹 ID："${id}"`,
            hint: '运行 fastgpt kb ls --all 查看已有知识库与文件夹 ID',
            nextCommand: 'fastgpt kb ls --all',
          });
        }
        if (entry.type === 'folder') {
          assertNoFolderCycle(entry.id, dest.id, byId);
        }
        return entry;
      });

      const planned = items.map((item) => ({
        id: item.id,
        name: item.name,
        type: item.type,
        fromPath: item.path,
        toPath: dest.id ? `${dest.path}/${item.name}` : item.name,
        parentId: dest.id,
      }));

      if (flags['dry-run']) {
        return {
          ok: true,
          dryRun: true,
          to: dest,
          count: planned.length,
          planned,
        };
      }

      for (const item of items) {
        await client.put('/api/core/dataset/update', {
          id: item.id,
          parentId: dest.id,
        });
      }

      const after = await listAllDatasetsWithPaths(client);
      const afterById = new Map(after.map((d) => [d.id, d]));
      const moved = items.map((item) => {
        const cur = afterById.get(item.id);
        return {
          id: item.id,
          name: item.name,
          type: item.type,
          fromPath: item.path,
          toPath: cur?.path ?? (dest.id ? `${dest.path}/${item.name}` : item.name),
          parentId: cur?.parentId ?? dest.id,
        };
      });

      return {
        ok: true,
        to: dest,
        movedCount: moved.length,
        moved,
      };
    },
  });

  defineCommand({
    name: 'kb get',
    domain: 'kb',
    summary: '查看知识库详情配置（含向量/文本/视觉模型、权限、同步状态与基础元信息）',
    positionals: [{ name: 'kbId', required: true, desc: '知识库 ID' }],
    async run({ args, global }) {
      const acc = resolveAccount(global.account);
      const client = new FastGPTClient(acc.home);
      const detail = await client.get<Record<string, unknown>>(`/api/core/dataset/detail?id=${encodeURIComponent(String(args.kbId))}`);
      return { ok: true, dataset: detail };
    },
  });

  defineCommand({
    name: 'kb create',
    domain: 'kb',
    summary: '新建知识库或文件夹（支持 --parent 路径/ID，自动补齐必填 intro 与文件夹默认图标）',
    mutating: true,
    flags: z.object({
      name: z.string().describe('知识库名称'),
      type: z
        .enum(['dataset', 'folder', 'websiteDataset', 'apiDataset', 'feishu', 'yuque', 'dingtalk', 'externalFile'])
        .default('dataset')
        .describe('知识库类型'),
      parent: z.string().optional().describe('父文件夹（支持路径如 "生产使用"、folderId 或 "/"）'),
      intro: z.string().optional().describe('简介（默认空串）'),
      avatar: z.string().optional().describe('图标路径（文件夹默认 /imgs/files/folder.svg）'),
      'vector-model': z.string().optional().describe('向量模型名'),
      'agent-model': z.string().optional().describe('文本理解模型名'),
    }),
    examples: [
      'fastgpt kb create --name 合同制度库 --parent 生产使用',
      'fastgpt kb create --name 法务目录 --type folder',
    ],
    async run({ flags, global }) {
      const acc = resolveAccount(global.account);
      const client = new FastGPTClient(acc.home);
      let resolvedParent: ResolvedFolder | null = null;
      if (flags.parent !== undefined) {
        resolvedParent = await resolveKbFolderTarget(client, flags.parent);
      }
      const parentId = resolvedParent?.id ?? null;
      const avatar = flags.type === 'folder' ? flags.avatar || FOLDER_DEFAULT_AVATAR : flags.avatar;
      const id = await client.post<string>(
        '/api/core/dataset/create',
        {
          name: flags.name,
          type: flags.type,
          intro: flags.intro ?? '',
          parentId,
          ...(avatar ? { avatar } : {}),
          ...(flags['vector-model'] ? { vectorModel: flags['vector-model'] } : {}),
          ...(flags['agent-model'] ? { agentModel: flags['agent-model'] } : {}),
        },
        { retries: 0 },
      );
      const fullPath = resolvedParent?.id ? `${resolvedParent.path}/${flags.name}` : flags.name;
      return {
        ok: true,
        id,
        kbId: id,
        name: flags.name,
        type: flags.type,
        parentId,
        path: fullPath,
        ...(avatar ? { avatar } : {}),
      };
    },
  });

  defineCommand({
    name: 'kb update',
    domain: 'kb',
    summary: '更新知识库名称、简介或模型配置',
    mutating: true,
    positionals: [{ name: 'kbId', required: true, desc: '知识库 ID' }],
    flags: z.object({
      name: z.string().optional().describe('新名称'),
      intro: z.string().optional().describe('新简介'),
      'agent-model': z.string().optional().describe('文本理解模型名'),
    }),
    async run({ args, flags, global }) {
      const acc = resolveAccount(global.account);
      const client = new FastGPTClient(acc.home);
      const id = String(args.kbId);
      await client.put('/api/core/dataset/update', {
        id,
        ...(flags.name ? { name: flags.name } : {}),
        ...(flags.intro ? { intro: flags.intro } : {}),
        ...(flags['agent-model'] ? { agentModel: flags['agent-model'] } : {}),
      });
      return { ok: true, updated: id };
    },
  });

  defineCommand({
    name: 'kb rm',
    domain: 'kb',
    summary: '删除整个知识库（强制 --confirm 防止误删整库）',
    mutating: true,
    positionals: [{ name: 'kbId', required: true, desc: '待删除的知识库 ID' }],
    flags: z.object({
      confirm: z.boolean().default(false).describe('确认删除整个知识库'),
    }),
    async run({ args, flags, global }) {
      const kbId = String(args.kbId);
      if (!flags.confirm) {
        return { ok: true, dryRun: true, wouldDeleteDataset: kbId, next: `fastgpt kb rm ${kbId} --confirm` };
      }
      const acc = resolveAccount(global.account);
      const client = new FastGPTClient(acc.home);
      await client.del('/api/core/dataset/delete', { id: kbId });
      return { ok: true, deletedDataset: kbId };
    },
  });

  defineCommand({
    name: 'kb doc',
    domain: 'kb',
    summary: '文档集合管理（ls | data | retrain | sync | rm）',
    positionals: [
      { name: 'action', required: true, desc: 'ls | data | retrain | sync | rm' },
      { name: 'id', required: true, desc: 'ls 时为 kbId，其余可传 collectionId 或先传 kbId 再传 collectionId' },
      { name: 'id2', required: false, desc: '可选：当第 2 参传了 kbId 时，第 3 参为文档 collectionId' },
    ],
    flags: z.object({
      search: z.string().optional().describe('ls 时的名称搜索'),
      page: z.number().default(1).describe('页码'),
      size: z.number().default(20).describe('每页条数'),
      confirm: z.boolean().default(false).describe('rm 删文档确认开关'),
    }),
    examples: [
      'fastgpt kb doc ls <kbId>',
      'fastgpt kb doc data <collectionId>',
      'fastgpt kb doc data <kbId> <collectionId>',
    ],
    async run({ args, flags, global }) {
      const acc = resolveAccount(global.account);
      const client = new FastGPTClient(acc.home);
      const action = String(args.action);
      // 关键修复 A8：兼容 kb doc data <collectionId> 和 kb doc data <kbId> <collectionId> 两种传参
      const firstId = String(args.id);
      const colId = args.id2 ? String(args.id2) : firstId;

      if (action === 'ls' || action === 'list') {
        const res = await client.post<{ list?: Array<Record<string, unknown>>; total?: number }>(
          '/api/core/dataset/collection/listV2',
          { datasetId: firstId, offset: (flags.page - 1) * flags.size, pageSize: flags.size, ...(flags.search ? { searchText: flags.search } : {}) },
        );
        return {
          ok: true,
          kbId: firstId,
          total: res?.total ?? 0,
          docs: (res?.list ?? []).map((c) => ({ id: c._id, name: c.name, type: c.type, dataAmount: c.dataAmount, tags: c.tags })),
        };
      }
      if (action === 'data') {
        const res = await client.post<{ list?: Array<Record<string, unknown>>; total?: number }>('/api/core/dataset/data/v2/list', {
          collectionId: colId,
          offset: (flags.page - 1) * flags.size,
          pageSize: flags.size,
        });
        return { ok: true, collectionId: colId, total: res?.total ?? 0, chunks: res?.list ?? [] };
      }
      if (action === 'sync') {
        await client.post('/api/core/dataset/collection/sync', { collectionId: colId });
        return { ok: true, syncedCollection: colId };
      }
      if (action === 'retrain') {
        const res = await client.post('/api/core/dataset/collection/create/reTrainingCollection', { collectionId: colId });
        return { ok: true, retrained: colId, result: res };
      }
      if (action === 'rm' || action === 'delete') {
        if (!flags.confirm) {
          return { ok: true, dryRun: true, wouldDeleteDoc: colId, next: `fastgpt kb doc rm ${colId} --confirm` };
        }
        const ids = colId.split(',');
        await client.post('/api/core/dataset/collection/delete', { collectionIds: ids });
        return { ok: true, deletedDocs: ids };
      }
      throw cliError('bad_usage', { message: `未知操作：kb doc ${action}`, hint: '可用：ls | data | retrain | sync | rm' });
    },
  });

  defineCommand({
    name: 'kb search',
    domain: 'kb',
    summary: '知识库召回检索测试（支持 --search-mode / --rerank / --tag-filter 并回显细粒度分数）',
    positionals: [
      { name: 'kbId', required: true, desc: '知识库 ID' },
      { name: 'query', required: true, desc: '检索查询词' },
    ],
    flags: z.object({
      limit: z.number().default(1500).describe('召回字符上限'),
      similarity: z.number().default(0.4).describe('最低相似度 (0~1)'),
      'search-mode': z
        .enum(['embedding', 'fullTextRecall', 'mixedRecall'])
        .optional()
        .describe('A70：检索模式（embedding | fullTextRecall | mixedRecall）'),
      rerank: z.boolean().default(false).describe('A70：是否开启结果重排（usingReRank）'),
      'tag-filter': z
        .string()
        .optional()
        .describe('A70：结构化标签过滤 JSON（collectionFilterMatch，如 {"open":true,"conditions":[...]}）'),
      raw: z.boolean().default(false).describe('返回原始未裁剪的命中对象数组'),
    }),
    examples: [
      'fastgpt kb search <kbId> "报销流程"',
      'fastgpt kb search <kbId> "麦普恩报价" --search-mode mixedRecall --rerank',
      'fastgpt kb search <kbId> "合同" --tag-filter \'{"open":true,"conditions":[{"field":"tag","tag":"default_tag","tagType":"array","op":"$contains","value":["张三"]}]}\'',
    ],
    async run({ args, flags, global }) {
      const acc = resolveAccount(global.account);
      const client = new FastGPTClient(acc.home);

      let tagFilter: Record<string, unknown> | undefined;
      let tagFilterWarning: string | undefined;
      if (flags['tag-filter']) {
        try {
          const parsed = JSON.parse(flags['tag-filter']);
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error('必须为 JSON 对象');
          }
          tagFilter = parsed as Record<string, unknown>;
        } catch (e) {
          throw cliError('bad_usage', {
            message: `--tag-filter JSON 解析失败：${(e as Error).message}`,
            hint: '示例：--tag-filter \'{"open":true,"conditions":[{"field":"tag","tag":"default_tag","tagType":"array","op":"$contains","value":["成员A"]}]}\'',
          });
        }
        const conds = Array.isArray(tagFilter.conditions) ? (tagFilter.conditions as Array<Record<string, unknown>>) : [];
        if (conds.some((c) => c?.tagType === 'array' && c?.op === '$in')) {
          tagFilterWarning = '检测到 array 类型标签使用了 op="$in"，多值/多人共享文档可能漏召回，建议改为 "$contains" (A66)';
        }
      }

      const res = await client.post<{
        list?: Array<Record<string, unknown>>;
        duration?: string;
        searchMode?: string;
        usingReRank?: boolean;
      }>('/api/core/dataset/searchTest', {
        datasetId: String(args.kbId),
        text: String(args.query),
        limit: flags.limit,
        similarity: flags.similarity,
        ...(flags['search-mode'] ? { searchMode: flags['search-mode'] } : {}),
        ...(flags.rerank ? { usingReRank: true } : {}),
        ...(tagFilter ? { collectionFilterMatch: tagFilter } : {}),
      });
      const rawList = res?.list ?? [];
      const hits = flags.raw
        ? rawList
        : rawList.map((h) => {
            const scoreArr = Array.isArray(h.score)
              ? (h.score as Array<{ type?: string; value?: number; index?: number }>)
              : [];
            const scores: Record<string, number> = {};
            for (const s of scoreArr) {
              if (typeof s?.type === 'string' && typeof s?.value === 'number') {
                scores[s.type] = s.value;
              }
            }
            return {
              id: h.id ?? h._id,
              collectionId: h.collectionId,
              sourceName: h.sourceName,
              ...(Object.keys(scores).length > 0 ? { scores } : {}),
              score: h.score,
              q: h.q,
              ...(h.a ? { a: h.a } : {}),
              ...(h.chunkIndex !== undefined ? { chunkIndex: h.chunkIndex } : {}),
            };
          });
      return {
        ok: true,
        kbId: String(args.kbId),
        searchMode: res?.searchMode ?? flags['search-mode'] ?? 'embedding',
        usingReRank: res?.usingReRank ?? flags.rerank,
        ...(res?.duration ? { duration: res.duration } : {}),
        ...(tagFilterWarning ? { warning: tagFilterWarning } : {}),
        count: hits.length,
        hits,
      };
    },
  });
}
