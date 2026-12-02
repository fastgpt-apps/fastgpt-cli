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
import { resolveAccount } from '../infra/account.ts';
import { sleep } from '../infra/browser.ts';
import { FastGPTClient } from '../infra/client.ts';

const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|bmp)$/i;
const TABLE_EXT_RE = /\.(csv|xlsx?)$/i;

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
      mode: z.enum(['backup', 'template']).default('backup').describe('CSV/Excel 导入模式'),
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
                  ? `/api/core/dataset/collection/create/${flags.mode}`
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
    summary: 'Stage 3 [标签管理]：文档标签查询、创建与批量打标（ls | create | set）',
    positionals: [
      { name: 'action', required: false, desc: 'ls（默认）| create | set' },
      { name: 'kbId', required: true, desc: '知识库 ID' },
      { name: 'docId', required: false, desc: '文档 collectionId（set 时传入，或多选 --ids）' },
    ],
    flags: z.object({
      tag: z.string().optional().describe('标签名称'),
      type: z.enum(['string', 'number', 'datetime', 'array']).default('string').describe('create 时的标签类型'),
      value: z.string().optional().describe('set 时的标签值'),
      ids: z.array(z.string()).optional().describe('批量打标的文档 ID 列表'),
      pairs: z.string().optional().describe('多组键值，如 "部门=法务,密级=内部"'),
    }),
    examples: ['fastgpt kb tag ls 67...', 'fastgpt kb tag set 67... col_1 --pairs "部门=法务,分类=合同"'],
    async run({ args, flags, global, pipelineState }) {
      const acc = resolveAccount(global.account);
      const client = new FastGPTClient(acc.home);
      const action = (args.action as string | undefined) ?? 'ls';
      const kbId = String(args.kbId);

      // 主管道模式下若未传 tag/pairs，自动跳过打标阶段
      if (pipelineState && !flags.tag && !flags.pairs) {
        return { ok: true, skipped: '未指定 --tag 或 --pairs，跳过打标' };
      }

      if (action === 'ls' || action === 'list') {
        // 关键修复 A7：云端与私有化统一使用 GET /api/proApi/core/dataset/tag/getAllTags
        const res = await client.get<{ list?: Array<Record<string, unknown>> } | Array<Record<string, unknown>>>(
          `/api/proApi/core/dataset/tag/getAllTags?datasetId=${encodeURIComponent(kbId)}`,
        );
        const tags = Array.isArray(res) ? res : res?.list ?? [];
        return { ok: true, kbId, count: tags.length, tags };
      }

      if (action === 'create') {
        if (!flags.tag) throw cliError('missing_argument', { message: '用法：fastgpt kb tag create <kbId> --tag <名> [--type string]' });
        const created = await client.post('/api/proApi/core/dataset/tag/create', {
          datasetId: kbId,
          tag: flags.tag,
          tagType: flags.type,
        });
        return { ok: true, kbId, created };
      }

      if (action === 'set') {
        const targetIds =
          flags.ids?.length
            ? flags.ids
            : args.docId
              ? [String(args.docId)]
              : ((pipelineState?.collectionIds as string[] | undefined) ?? []);
        if (targetIds.length === 0) {
          throw cliError('missing_argument', { message: '缺少目标文档 ID（位置参数 docId 或 --ids）' });
        }
        const tagList = flags.pairs
          ? flags.pairs.split(',').map((p) => {
              const [k, ...v] = p.split('=');
              return { tag: k?.trim(), value: v.join('=').trim() };
            })
          : flags.tag
            ? [{ tag: flags.tag, value: flags.value ?? '' }]
            : [];
        if (tagList.length === 0) throw cliError('missing_argument', { message: '请指定 --tag/--value 或 --pairs' });
        await client.post('/api/proApi/core/dataset/tag/batchSetCollectionTags', {
          datasetId: kbId,
          collectionIds: targetIds,
          tags: tagList,
        });
        return { ok: true, kbId, taggedCount: targetIds.length, tags: tagList };
      }

      throw cliError('bad_usage', { message: `未知操作：kb tag ${action}`, hint: '可用：ls | create | set' });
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

      while (!done && Date.now() < deadline) {
        let pending = 0;
        for (const id of ids) {
          const st = await client.get<{ queuedCount?: number; trainingCount?: number }>(
            `/api/core/dataset/collection/trainingDetail?collectionId=${encodeURIComponent(id)}`,
          );
          pending += Number(st?.queuedCount ?? 0) + Number(st?.trainingCount ?? 0);
        }
        if (pending === 0) {
          done = true;
          break;
        }
        await sleep(2000);
      }

      let searchPreview: unknown = undefined;
      if (done && flags.question) {
        const res = await client.post<{ list?: Array<{ q?: string; score?: unknown }> }>('/api/core/dataset/searchTest', {
          datasetId: kbId,
          text: flags.question,
          limit: 1500,
          similarity: 0.4,
        });
        searchPreview = { hitCount: res?.list?.length ?? 0, top1: res?.list?.[0]?.q?.slice(0, 120) ?? null };
      }

      return { ok: done, kbId, checkedDocs: ids.length, done, ...(searchPreview ? { searchPreview } : {}) };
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
      { id: 'tag', cmd: kbTag, mapInput: (ctx) => ({ args: { action: 'set', kbId: ctx.args.kbId } }) },
      { id: 'wait', cmd: kbWait, mapInput: (ctx) => ({ args: { kbId: ctx.args.kbId } }) },
    ],
  });

  // ===== 知识库与文档常规管理 =====
  defineCommand({
    name: 'kb ls',
    domain: 'kb',
    summary: '列出知识库（--all 递归文件夹，--search 关键词筛选，与 wf ls 对称）',
    flags: z.object({
      all: z.boolean().default(false).describe('递归下钻所有文件夹'),
      parent: z.string().optional().describe('只看指定文件夹下'),
      search: z.string().optional().describe('名称子串搜索'),
    }),
    async run({ flags, global }) {
      const acc = resolveAccount(global.account);
      const client = new FastGPTClient(acc.home);
      const list =
        (await client.post<Array<{ _id: string; name: string; type: string; parentId?: string }>>('/api/core/dataset/list', {
          ...(flags.parent ? { parentId: flags.parent } : flags.all ? {} : { parentId: null }),
          ...(flags.search ? { searchKey: flags.search } : {}),
        })) ?? [];
      return {
        ok: true,
        total: list.length,
        datasets: list.map((d) => ({ id: d._id, name: d.name, type: d.type, parentId: d.parentId ?? null })),
      };
    },
  });

  defineCommand({
    name: 'kb get',
    domain: 'kb',
    summary: '查看知识库完整配置（含模型、分块设置、网站库与第三方服务配置）',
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
    summary: '新建知识库或文件夹',
    mutating: true,
    flags: z.object({
      name: z.string().describe('知识库名称'),
      type: z
        .enum(['dataset', 'folder', 'websiteDataset', 'apiDataset', 'feishu', 'yuque', 'dingtalk', 'externalFile'])
        .default('dataset')
        .describe('知识库类型'),
      parent: z.string().optional().describe('父文件夹 ID'),
      intro: z.string().optional().describe('简介'),
      'vector-model': z.string().optional().describe('向量模型名'),
      'agent-model': z.string().optional().describe('文本理解模型名'),
    }),
    examples: ['fastgpt kb create --name 合同制度库', 'fastgpt kb create --name 法务目录 --type folder'],
    async run({ flags, global }) {
      const acc = resolveAccount(global.account);
      const client = new FastGPTClient(acc.home);
      const id = await client.post<string>('/api/core/dataset/create', {
        name: flags.name,
        type: flags.type,
        ...(flags.parent ? { parentId: flags.parent } : {}),
        ...(flags.intro ? { intro: flags.intro } : {}),
        ...(flags['vector-model'] ? { vectorModel: flags['vector-model'] } : {}),
        ...(flags['agent-model'] ? { agentModel: flags['agent-model'] } : {}),
      });
      return { ok: true, kbId: id, name: flags.name, type: flags.type };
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
    summary: '知识库召回检索测试',
    positionals: [
      { name: 'kbId', required: true, desc: '知识库 ID' },
      { name: 'query', required: true, desc: '检索查询词' },
    ],
    flags: z.object({
      limit: z.number().default(1500).describe('召回字符上限'),
      similarity: z.number().default(0.4).describe('最低相似度 (0~1)'),
    }),
    async run({ args, flags, global }) {
      const acc = resolveAccount(global.account);
      const client = new FastGPTClient(acc.home);
      const res = await client.post<{ list?: Array<Record<string, unknown>> }>('/api/core/dataset/searchTest', {
        datasetId: String(args.kbId),
        text: String(args.query),
        limit: flags.limit,
        similarity: flags.similarity,
      });
      return { ok: true, kbId: String(args.kbId), count: res?.list?.length ?? 0, hits: res?.list ?? [] };
    },
  });
}
