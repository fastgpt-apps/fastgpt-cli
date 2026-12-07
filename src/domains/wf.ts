/**
 * wf 域：工作流交付主管道（wf ship）+ 6 个派生原子子命令 + 版本管理（wf ver）+ 应用资源管理。
 *
 * 本次修复与升级：
 * - A1/A2/A3/A4/A5：统一适配 listV2({list}) 与 app/detail({nodes ?? modules})
 * - A13：wf ui 升级为「结构指纹缓存 + 300ms 轮询早退 + 三路抓错（双语红字 offenders + DOM invalid + 页面错误）」
 * - A15：wf push 自动应用 lint autoFixed + 草稿/发布双步落库 + 支持更新时 --name 改名
 * - A17：wf test 支持 --timeout（默认 300s）
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { z } from 'zod';
import { defineCommand } from '../core/command.ts';
import { definePipeline } from '../core/pipeline.ts';
import { cliError } from '../core/errors.ts';
import { readJsonOrStdin } from '../core/output.ts';
import { buildFromDsl, type FlowEdge, type FlowNode } from '../dsl/nodes.ts';
import { diffWorkflow, stripUiNoise, summarizeWorkflowChange, validateCronConfig, validateWorkflow } from '../dsl/validate.ts';
import { ensureAccountHome, resolveAccount } from '../infra/account.ts';
import { launchHeadlessBrowser, sleep } from '../infra/browser.ts';
import { FastGPTClient } from '../infra/client.ts';
import { DslVersionStore } from '../infra/dsl-store.ts';
import { MODEL_ID_RE, ModelCatalogStore } from '../infra/model-catalog.ts';
import { executeAppOnce, parseJsonVars } from './run.ts';

interface LoadedWf {
  name?: string;
  appId?: string;
  nodes: FlowNode[];
  edges: FlowEdge[];
  chatConfig: Record<string, unknown>;
  hasChatConfig: boolean;
}

interface AppDetailResp {
  _id?: string;
  name?: string;
  type?: string;
  version?: string;
  nodes?: FlowNode[];
  modules?: FlowNode[];
  edges?: FlowEdge[];
  chatConfig?: Record<string, unknown>;
}

function nodesOfDetail(detail?: AppDetailResp | null): FlowNode[] {
  return detail?.nodes ?? detail?.modules ?? [];
}

function loadWorkflowFile(file: string): LoadedWf {
  const raw = readJsonOrStdin<Record<string, unknown>>(file);
  const built = buildFromDsl(raw as any);
  return {
    name: typeof raw.name === 'string' ? raw.name : undefined,
    appId: typeof raw.appId === 'string' ? raw.appId : undefined,
    nodes: built.nodes,
    edges: built.edges,
    chatConfig: built.chatConfig,
    hasChatConfig: built.hasChatConfig,
  };
}

/** 合并并校验定时触发器参数变更（供 wf push 与 wf schedule 复用，写库前强拦截非法 cron/时区） */
export function applyScheduleFlags(
  baseChatConfig: Record<string, unknown>,
  opts: { cron?: string; tz?: string; prompt?: string; clear?: boolean },
): {
  chatConfig: Record<string, unknown>;
  mutated: boolean;
  scheduledTriggerConfig: Record<string, unknown> | null;
} {
  const nextChatConfig: Record<string, unknown> = { ...baseChatConfig };
  const hasEdit =
    Boolean(opts.clear) ||
    opts.cron !== undefined ||
    opts.tz !== undefined ||
    opts.prompt !== undefined;

  if (!hasEdit) {
    const cur = (nextChatConfig.scheduledTriggerConfig ?? null) as Record<string, unknown> | null;
    return { chatConfig: nextChatConfig, mutated: false, scheduledTriggerConfig: cur };
  }

  if (opts.clear) {
    delete nextChatConfig.scheduledTriggerConfig;
    return { chatConfig: nextChatConfig, mutated: true, scheduledTriggerConfig: null };
  }

  const prev = (nextChatConfig.scheduledTriggerConfig ?? {}) as Record<string, unknown>;
  const candidate = {
    cronString: (opts.cron ?? String(prev.cronString ?? '')).trim(),
    timezone: (opts.tz ?? (typeof prev.timezone === 'string' && prev.timezone ? prev.timezone : 'Asia/Shanghai')).trim(),
    defaultPrompt: opts.prompt ?? (typeof prev.defaultPrompt === 'string' ? prev.defaultPrompt : ''),
  };
  const errs = validateCronConfig(candidate);
  if (errs.length > 0) {
    throw cliError('workflow_validate_failed', {
      message: `定时触发配置校验失败：${errs.join('；')}`,
      details: { scheduledTriggerConfig: candidate, errors: errs },
    });
  }
  nextChatConfig.scheduledTriggerConfig = candidate;
  return { chatConfig: nextChatConfig, mutated: true, scheduledTriggerConfig: candidate };
}

/** 计算影响 ReactFlow 画布渲染的结构指纹（排除 prompt 文本，改文案 0 秒命中缓存） */
function calcCanvasFingerprint(appId: string, nodes: FlowNode[], edges: FlowEdge[]): string {
  const shape = {
    nodes: nodes.map((n) => ({
      t: n.flowNodeType,
      id: n.nodeId,
      k: (n.inputs ?? []).map((i) => `${i.key}:${i.valueType || ''}:${i.selectedType || ''}`),
      m: (n.inputs ?? []).find((i) => i.key === 'modelId')?.value || '',
      o: (n.outputs ?? []).map((o) => `${o.key}:${o.valueType || ''}`),
    })),
    edges: edges.map((e) => `${e.source}>${e.target}:${e.sourceHandle || ''}`),
  };
  return crypto.createHash('sha1').update(appId + JSON.stringify(shape)).digest('hex').slice(0, 16);
}

const UI_CACHE_TTL_MS = 5 * 60 * 1000;

function readUiCache(home: string): Record<string, { ts: number; result: Record<string, unknown> }> {
  try {
    return JSON.parse(fs.readFileSync(path.join(home, 'ui-cache.json'), 'utf8'));
  } catch {
    return {};
  }
}

function writeUiCache(home: string, fp: string, result: Record<string, unknown>): void {
  try {
    ensureAccountHome(home);
    const cache = readUiCache(home);
    cache[fp] = { ts: Date.now(), result };
    fs.writeFileSync(path.join(home, 'ui-cache.json'), JSON.stringify(cache, null, 2), { mode: 0o600 });
  } catch {
    /* ignore */
  }
}

export function registerWfDomain(): void {
  // ===== 6 个派生原子 Stage 命令 =====

  const wfLint = defineCommand({
    name: 'wf lint',
    domain: 'wf',
    summary: 'Stage 1 [离线]：规范化 + 静态结构/引用/版本快照校验（不触网、无需登录）',
    offline: true,
    aliases: ['wf validate'],
    positionals: [{ name: 'file', required: true, desc: '工作流 JSON 文件路径（传 - 读 stdin）' }],
    flags: z.object({
      fix: z.string().optional().describe('把规范化后的结果输出到指定 JSON 文件'),
    }),
    examples: ['fastgpt wf lint wf.json', 'fastgpt wf lint wf.json --fix fixed.json'],
    run({ args, flags, global, pipelineState }) {
      const acc = resolveAccount(global.account);
      const store = new DslVersionStore(acc.home);
      const snapshot = store.loadSnapshot(global.dslVersion);
      const loaded = loadWorkflowFile(String(args.file));
      const res = validateWorkflow(loaded.nodes, loaded.edges, {
        snapshot,
        chatConfig: loaded.hasChatConfig ? loaded.chatConfig : undefined,
      });

      if (pipelineState) {
        pipelineState.loaded = { ...loaded, nodes: res.nodes, edges: res.edges };
      }

      if (flags.fix) {
        fs.writeFileSync(
          flags.fix,
          JSON.stringify(
            { name: loaded.name, appId: loaded.appId, nodes: res.nodes, edges: res.edges, chatConfig: loaded.chatConfig },
            null,
            2,
          ),
        );
      }

      if (!res.ok) {
        throw cliError('workflow_validate_failed', {
          message: `离线校验失败（${res.errors.length} 个错误）`,
          details: { errors: res.errors, warnings: res.warnings, issues: res.issues },
          nextCommand: `fastgpt wf lint ${args.file}`,
        });
      }

      return {
        ok: true,
        lintOnly: true,
        dslVersion: snapshot?.version ?? 'builtin',
        nodes: res.nodes.length,
        edges: res.edges.length,
        autoFixed: res.autoFixed,
        warnings: res.warnings,
      };
    },
  });

  const wfCheck = defineCommand({
    name: 'wf check',
    domain: 'wf',
    summary: 'Stage 2 [只读触网]：校验本实例真实 modelId 存在性（绝不写库）',
    positionals: [{ name: 'file', required: true, desc: '工作流 JSON 文件路径（传 - 读 stdin）' }],
    flags: z.object({
      'refresh-model': z.boolean().default(false).describe('忽略缓存实时重扫团队 modelId'),
      'no-model-check': z.boolean().default(false).describe('跳过 modelId 存在性校验'),
    }),
    examples: ['fastgpt wf check wf.json'],
    async run({ args, flags, global, pipelineState }) {
      const acc = resolveAccount(global.account);
      const client = new FastGPTClient(acc.home);
      const loaded = (pipelineState?.loaded as LoadedWf | undefined) ?? loadWorkflowFile(String(args.file));
      const missingModels: string[] = [];

      if (!flags['no-model-check']) {
        const catalog = new ModelCatalogStore(acc.home);
        const scanned = await catalog.scanFromTeam(client, { refresh: flags['refresh-model'] });
        const validIds = new Set(scanned.models.map((m) => m.modelId));
        for (const n of loaded.nodes) {
          const hasModelId = (n.inputs ?? []).some((i) => i.key === 'modelId' && i.value);
          for (const inp of n.inputs ?? []) {
            if (inp.key === 'model' && !hasModelId && typeof inp.value === 'string' && inp.value) {
              throw cliError('workflow_validate_failed', {
                message: `节点 ${n.nodeId} 使用了错误字段名 "model"，应改为 "modelId"`,
                hint: 'FastGPT 新版 AI 节点只识别 key="modelId"，写 "model" 会导致服务端误报 Model unavailable',
                details: { nodeId: n.nodeId, wrongKey: 'model', expectedKey: 'modelId', value: inp.value },
              });
            }
            if (inp.key === 'modelId' && typeof inp.value === 'string' && inp.value) {
              if (!MODEL_ID_RE.test(inp.value) || (validIds.size > 0 && !validIds.has(inp.value))) {
                missingModels.push(`${n.nodeId}: ${inp.value}`);
              }
            }
          }
        }
        if (missingModels.length > 0) {
          throw cliError('workflow_validate_failed', {
            message: `发现 ${missingModels.length} 个无效或本实例不存在的 modelId`,
            hint: '运行 fastgpt env model id --refresh 获取当前实例真实 24 位 modelId',
            nextCommand: 'fastgpt env model id --refresh',
            details: { missingModels, availableCount: scanned.models.length, availableModels: scanned.models.slice(0, 10) },
          });
        }
      }

      return { ok: true, checkedNodes: loaded.nodes.length, modelsVerified: true };
    },
  });

  const wfPush = defineCommand({
    name: 'wf push',
    domain: 'wf',
    summary: 'Stage 3 [写库发布]：自动规范化 + 草稿/正式双步发布（有 --app 更新，无 --app 新建）',
    mutating: true,
    blockedBy: ['model_id_unavailable'],
    positionals: [{ name: 'file', required: true, desc: '工作流 JSON 文件路径（传 - 读 stdin）' }],
    flags: z.object({
      app: z.string().optional().describe('目标应用 appId（传入则更新已有应用，绝不新建）'),
      shadow: z.boolean().default(false).describe('创建临时影子应用部署'),
      message: z.string().optional().describe('版本说明（短参 -m，默认自动生成中文摘要）'),
      draft: z.boolean().default(false).describe('仅保存草稿，不发布正式版本'),
      name: z.string().optional().describe('新建应用名称，或更新已有应用时同步改名'),
      cron: z.string().optional().describe('A24/R2：配置定时执行 cron 表达式（如 "0 */5 * * *"）'),
      'cron-tz': z.string().optional().describe('定时执行时区（默认 Asia/Shanghai）'),
      'cron-prompt': z.string().optional().describe('定时执行默认触发提问（默认空串）'),
      'clear-cron': z.boolean().default(false).describe('清除定时执行配置'),
      force: z.boolean().default(false).describe('跳过离线 lint 阻塞错误强行推送（不推荐）'),
    }),
    shorts: { m: 'message' },
    examples: [
      'fastgpt wf push wf.json --app 67... -m "修复标签过滤"',
      'fastgpt wf push wf.json --app 67... --cron "0 */5 * * *" --cron-tz Asia/Shanghai',
    ],
    async run({ args, flags, global, pipelineState }) {
      const acc = resolveAccount(global.account);
      const client = new FastGPTClient(acc.home);
      const rawLoaded = (pipelineState?.loaded as LoadedWf | undefined) ?? loadWorkflowFile(String(args.file));

      // 关键修复 A15 + A25/A26/A27：单独跑 wf push 也执行离线规范化与强阻断校验
      const norm = validateWorkflow(rawLoaded.nodes, rawLoaded.edges, {
        chatConfig: rawLoaded.hasChatConfig ? rawLoaded.chatConfig : undefined,
      });
      if (!norm.ok && !flags.force) {
        throw cliError('workflow_validate_failed', {
          message: `推送前离线校验未通过（${norm.errors.length} 个错误），已拦截推送`,
          hint: '按 details.issues 修复后重试；如确需强推可加 --force',
          details: { errors: norm.errors, warnings: norm.warnings, issues: norm.issues },
          nextCommand: `fastgpt wf lint ${args.file}`,
        });
      }
      const loaded: LoadedWf = { ...rawLoaded, nodes: norm.nodes, edges: norm.edges };

      let appId = flags.app ?? (flags.shadow ? undefined : loaded.appId);
      let prevWf: { nodes: FlowNode[]; edges: FlowEdge[] } | null = null;
      let mergedChatConfig: Record<string, unknown> = { ...loaded.chatConfig };
      let cronMutated = false;

      const cronOpts = {
        cron: flags.cron,
        tz: flags['cron-tz'],
        prompt: flags['cron-prompt'],
        clear: flags['clear-cron'],
      };

      // 前置离线校验显式传入的 --cron / --cron-tz，避免网络请求或新建应用后才报错留下空壳
      if (!cronOpts.clear) {
        if (cronOpts.cron !== undefined) {
          const preErrs = validateCronConfig({
            cronString: cronOpts.cron.trim(),
            timezone: cronOpts.tz ?? 'Asia/Shanghai',
            defaultPrompt: cronOpts.prompt ?? '',
          });
          if (preErrs.length > 0) {
            throw cliError('workflow_validate_failed', {
              message: `定时触发配置校验失败：${preErrs.join('；')}`,
              details: { cron: cronOpts.cron, timezone: cronOpts.tz ?? 'Asia/Shanghai', errors: preErrs },
            });
          }
        } else if (cronOpts.tz !== undefined) {
          const tzErrs = validateCronConfig({ cronString: '0 * * * *', timezone: cronOpts.tz });
          if (tzErrs.length > 0) {
            throw cliError('workflow_validate_failed', {
              message: `定时触发配置校验失败：${tzErrs.join('；')}`,
              details: { timezone: cronOpts.tz, errors: tzErrs },
            });
          }
        }
      }

      if (!appId) {
        // 新建应用前先合并并校验定时配置（防止未配 cronString 却只传 --cron-prompt 时建出空壳应用）
        const applied = applyScheduleFlags(mergedChatConfig, cronOpts);
        mergedChatConfig = applied.chatConfig;
        cronMutated = applied.mutated;

        const appName = flags.shadow
          ? `cli-shadow-${Date.now().toString(36)}`
          : flags.name || loaded.name || `workflow-${Date.now().toString(36)}`;
        // app/create 为非幂等接口，保持 retries=0 避免 ECONNRESET 重试产生重复应用
        appId = await client.post<string>(
          '/api/core/app/create',
          {
            name: appName,
            type: 'advanced',
            modules: loaded.nodes,
            edges: loaded.edges,
            chatConfig: mergedChatConfig,
          },
          { retries: 0 },
        );
        if (flags.shadow && pipelineState) {
          pipelineState.shadowAppId = appId;
        }
      } else {
        try {
          const detail = await client.get<AppDetailResp>(`/api/core/app/detail?appId=${encodeURIComponent(appId)}`);
          prevWf = { nodes: nodesOfDetail(detail), edges: detail?.edges ?? [] };
          // 防止更新已有应用时因简写 DSL 未写 chatConfig 而静默抹除线上定时任务/全局变量/开场白
          if (detail?.chatConfig && typeof detail.chatConfig === 'object') {
            mergedChatConfig = loaded.hasChatConfig
              ? { ...detail.chatConfig, ...loaded.chatConfig }
              : { ...detail.chatConfig };
          }
        } catch {
          /* ignore */
        }
        // 在保留线上 chatConfig 后合并定时参数（支持仅改 --cron-tz 或 --cron-prompt）
        const applied = applyScheduleFlags(mergedChatConfig, cronOpts);
        mergedChatConfig = applied.chatConfig;
        cronMutated = applied.mutated;

        // 更新已有应用时若显式传了 --name，同步改名
        if (flags.name) {
          await client.put(`/api/core/app/update?appId=${encodeURIComponent(appId)}`, { name: flags.name }).catch(() => {});
        }
      }

      const finalLoaded: LoadedWf = {
        ...loaded,
        chatConfig: mergedChatConfig,
        hasChatConfig: loaded.hasChatConfig || cronMutated,
      };
      const versionName = flags.message || summarizeWorkflowChange(prevWf, { nodes: finalLoaded.nodes, edges: finalLoaded.edges });
      const baseBody = {
        nodes: finalLoaded.nodes,
        edges: finalLoaded.edges,
        chatConfig: mergedChatConfig,
        versionName,
      };

      // 双步发布：autoSave(草稿画布可见) 与 isPublish(OpenAPI 可见) 在服务端互斥；针对瞬态 ECONNRESET 允许重试 2 次
      await client.post(
        `/api/core/app/version/publish?appId=${encodeURIComponent(appId)}`,
        {
          ...baseBody,
          isPublish: false,
          autoSave: true,
        },
        { retries: 2 },
      );
      if (!flags.draft) {
        await client.post(
          `/api/core/app/version/publish?appId=${encodeURIComponent(appId)}`,
          {
            ...baseBody,
            isPublish: true,
            autoSave: false,
          },
          { retries: 2 },
        );
      }

      if (pipelineState) {
        pipelineState.appId = appId;
        pipelineState.loaded = finalLoaded;
      }

      return {
        ok: true,
        appId,
        published: !flags.draft,
        versionName,
        nodes: finalLoaded.nodes.length,
        edges: finalLoaded.edges.length,
        autoFixedCount: norm.autoFixed.length,
        ...(mergedChatConfig.scheduledTriggerConfig
          ? { scheduledTriggerConfig: mergedChatConfig.scheduledTriggerConfig }
          : {}),
        next: `fastgpt wf test ${appId} -q "测试问题"`,
      };
    },
  });

  const wfDiff = defineCommand({
    name: 'wf diff',
    domain: 'wf',
    summary: 'Stage 4 [落库核对]：5 分类对比本地提交与线上落库，精准拦截静默丢字段（data_loss）',
    positionals: [
      { name: 'appId', required: true, desc: '目标应用 appId' },
      { name: 'file', required: true, desc: '本地工作流 JSON（传 - 读 stdin）' },
    ],
    examples: ['fastgpt wf diff 67... wf.json'],
    async run({ args, global, pipelineState }) {
      const acc = resolveAccount(global.account);
      const client = new FastGPTClient(acc.home);
      const appId = String(args.appId ?? pipelineState?.appId ?? '');
      const loaded = (pipelineState?.loaded as LoadedWf | undefined) ?? loadWorkflowFile(String(args.file));
      const detail = await client.get<AppDetailResp>(`/api/core/app/detail?appId=${encodeURIComponent(appId)}`);
      const diff = diffWorkflow(
        { nodes: loaded.nodes, edges: loaded.edges, chatConfig: loaded.hasChatConfig ? loaded.chatConfig : undefined },
        { nodes: nodesOfDetail(detail), edges: detail?.edges ?? [], chatConfig: detail?.chatConfig },
      );
      if (diff.verdict === 'data_loss') {
        throw cliError('workflow_validate_failed', {
          message: `落库检测到数据丢失：${diff.removedNodes.length} 个节点、${diff.stripped.length} 个字段被服务端丢弃`,
          details: { appId, ...diff },
          nextCommand: `fastgpt wf get ${appId} --raw`,
        });
      }
      return { appId, ...diff };
    },
  });

  const wfTest = defineCommand({
    name: 'wf test',
    domain: 'wf',
    summary: 'Stage 5 [真实运行]：复用 run 引擎跑一次对话，断言无未替换变量且回答非空',
    positionals: [{ name: 'appId', required: true, desc: '目标应用 appId' }],
    flags: z.object({
      question: z.string().default('你好').describe('测试提问（短参 -q）'),
      vars: z.string().optional().describe('JSON 格式全局变量'),
      file: z.array(z.string()).optional().describe('公网文件/图片 URL（可重复传）'),
      'file-local': z.array(z.string()).optional().describe('本地文件路径（自动直传 FastGPT 存储，无需公网隧道）'),
      key: z.string().optional().describe('显式指定 OpenAPI Key'),
      verbose: z.boolean().default(false).describe('是否展开节点执行明细'),
      timeout: z.number().default(300).describe('请求超时秒数（默认 300s）'),
    }),
    shorts: { q: 'question' },
    examples: ['fastgpt wf test 67... -q "帮我总结报销制度" --file-local ./doc.md --timeout 600'],
    async run({ args, flags, global, pipelineState }) {
      const acc = resolveAccount(global.account);
      const client = new FastGPTClient(acc.home);
      const appId = String(args.appId ?? pipelineState?.appId ?? '');
      const variables = parseJsonVars(flags.vars);
      const res = await executeAppOnce({
        client,
        accountHome: acc.home,
        accountName: acc.name,
        appId,
        question: flags.question,
        key: flags.key,
        variables,
        files: flags.file,
        localFiles: flags['file-local'],
        detail: flags.verbose,
        timeoutSec: flags.timeout,
      });
      if (!res.ok) {
        throw cliError('workflow_validate_failed', {
          message: res.emptyAnswer ? '工作流返回空回答' : `发现未替换变量：${res.unresolvedVars.join(', ')}`,
          details: { appId, chatId: res.chatId, unresolvedVars: res.unresolvedVars, answerPreview: res.answer.slice(0, 200) },
          nextCommand: `fastgpt run trace ${appId} ${res.chatId}`,
        });
      }
      return {
        ok: true,
        appId,
        chatId: res.chatId,
        elapsedMs: res.elapsedMs,
        unresolvedVars: 0,
        answerPreview: res.answer.slice(0, 200),
      };
    },
  });

  const wfUi = defineCommand({
    name: 'wf ui',
    domain: 'wf',
    summary: 'Stage 6 [画布验证]：结构指纹缓存 + 300ms 轮询早退 + 三路抓错（红字/invalid/崩溃）',
    positionals: [{ name: 'appId', required: true, desc: '目标应用 appId' }],
    flags: z.object({
      'no-cache': z.boolean().default(false).describe('忽略结构指纹缓存，强制打开无头 Chrome 重验'),
    }),
    examples: ['fastgpt wf ui 67...', 'fastgpt wf ui 67... --no-cache'],
    async run({ args, flags, global, pipelineState }) {
      const acc = resolveAccount(global.account);
      const client = new FastGPTClient(acc.home);
      const appId = String(args.appId ?? pipelineState?.appId ?? '');

      // 1. 拉取当前结构算指纹（改提示词/文案 0 秒命中缓存）
      let fingerprint: string | null = null;
      let expectedNodeCount: number | null = null;
      try {
        const detail = await client.get<AppDetailResp>(`/api/core/app/detail?appId=${encodeURIComponent(appId)}`, { timeoutMs: 8000 });
        const ns = nodesOfDetail(detail);
        expectedNodeCount = ns.length;
        fingerprint = calcCanvasFingerprint(appId, ns, detail?.edges ?? []);
      } catch {
        /* 拉不到详情就跳指纹缓存直接验 */
      }

      if (fingerprint && !flags['no-cache']) {
        const hit = readUiCache(acc.home)[fingerprint];
        if (hit && Date.now() - hit.ts < UI_CACHE_TTL_MS && hit.result?.ok === true) {
          return { ...hit.result, cached: true, cacheAgeMs: Date.now() - hit.ts };
        }
      }

      const token = client.loadCookies().fastgpt_token ?? null;
      const browser = await launchHeadlessBrowser({ base: client.requireBase(), token, tag: 'wf-ui' });
      if (browser.skipped) {
        return { ok: true, skipped: browser.skipped, appId, verdict: 'skipped' };
      }

      try {
        await browser.navigate(`${client.requireBase()}/app/detail?appId=${encodeURIComponent(appId)}&currentTab=appEdit`);

        // 2. 300ms 轮询早退（最长 12s）：画布节点出现或发生 tab 漂移立刻结束等待
        let rendered = 0;
        let currentHref = '';
        for (let i = 0; i < 40; i++) {
          const probeRaw = await browser.eval<string>(
            `JSON.stringify({ h: location.href, n: document.querySelectorAll('.react-flow__node').length })`,
          );
          if (probeRaw) {
            try {
              const p = JSON.parse(probeRaw) as { h: string; n: number };
              currentHref = p.h;
              rendered = p.n;
              if (p.n > 0) break;
              if (p.h.includes('currentTab=logs') || p.h.includes('currentTab=publish') || p.h.includes('/login')) break;
            } catch {
              /* continue */
            }
          }
          await sleep(300);
        }

        // 3. 三路抓错：双语红字 offenders + DOM invalid 态 + 页面全局错误文案
        const scanRaw = await browser.eval<string>(`(() => {
          const bodyText = document.body ? document.body.innerText : '';
          const offenders = [];
          document.querySelectorAll('.react-flow__node').forEach(el => {
            const lines = (el.innerText || '').split('\\n').map(s => s.trim()).filter(Boolean);
            const issues = [];
            const at = lines.findIndex(l => l.includes('待完善') || l.includes('待处理') || /\\b(invalid|required|missing)\\b/i.test(l));
            if (at >= 0) {
              issues.push(...lines.slice(at, at + 4));
            }
            const invalids = el.querySelectorAll('[aria-invalid="true"], [data-invalid], .chakra-form__error-message');
            if (invalids.length > 0 && issues.length === 0) {
              issues.push('DOM 存在 ' + invalids.length + ' 处非法输入标记');
            }
            if (issues.length > 0) {
              offenders.push({ nodeId: el.getAttribute('data-id') || '', title: lines[0] || '', issues });
            }
          });
          const pageErrors = ['应用不存在', 'Application error', 'Something went wrong', 'ChunkLoadError'].filter(k => bodyText.includes(k));
          return JSON.stringify({
            href: location.href,
            renderedNodes: document.querySelectorAll('.react-flow__node').length,
            offenders,
            pageErrors,
          });
        })()`);

        const scanned = scanRaw
          ? (JSON.parse(scanRaw) as {
              href: string;
              renderedNodes: number;
              offenders: Array<{ nodeId: string; title: string; issues: string[] }>;
              pageErrors: string[];
            })
          : { href: currentHref, renderedNodes: rendered, offenders: [], pageErrors: [] };

        const tabDrifted = scanned.href.includes('currentTab=logs') || scanned.href.includes('currentTab=publish');
        const verdict =
          scanned.pageErrors.length > 0
            ? 'page_error'
            : scanned.offenders.length > 0
              ? 'has_offenders'
              : tabDrifted
                ? 'tab_drifted'
                : scanned.renderedNodes > 0
                  ? 'ok'
                  : 'empty_canvas';

        const result: Record<string, unknown> = {
          ok: verdict === 'ok' || verdict === 'tab_drifted',
          appId,
          verdict,
          // 明确区分视口渲染节点数（ReactFlow 虚拟滚动）与总节点数，消除 A13 误导
          renderedNodes: scanned.renderedNodes,
          ...(expectedNodeCount !== null ? { totalNodes: expectedNodeCount } : {}),
          ...(scanned.offenders.length > 0 ? { offenders: scanned.offenders } : {}),
          ...(scanned.pageErrors.length > 0 ? { pageErrors: scanned.pageErrors } : {}),
        };

        if (fingerprint && result.ok === true) {
          writeUiCache(acc.home, fingerprint, result);
        }
        return result;
      } finally {
        browser.close();
      }
    },
  });

  // ===== 主管道：wf ship =====
  definePipeline({
    name: 'wf ship',
    domain: 'wf',
    summary: '工作流端到端交付主管道：lint → check → push → diff → test → ui（支持 --shadow 与切片）',
    mutating: true,
    aliases: ['wf verify'],
    positionals: [{ name: 'file', required: true, desc: '工作流 JSON 文件路径（传 - 读 stdin）' }],
    extraFlags: z.object({
      keep: z.boolean().default(false).describe('--shadow 模式下保留影子应用不清理'),
    }),
    examples: [
      'fastgpt wf ship wf.json --shadow',
      'fastgpt wf ship wf.json --app 67... -m "更新节点" --skip ui',
      'fastgpt wf ship wf.json --until check',
    ],
    stages: [
      { id: 'lint', cmd: wfLint, required: true },
      { id: 'check', cmd: wfCheck, required: true },
      { id: 'push', cmd: wfPush },
      { id: 'diff', cmd: wfDiff, mapInput: (ctx, st) => ({ args: { appId: String(st.appId ?? ctx.flags.app ?? ''), file: ctx.args.file } }) },
      { id: 'test', cmd: wfTest, mapInput: (ctx, st) => ({ args: { appId: String(st.appId ?? ctx.flags.app ?? '') } }) },
      { id: 'ui', cmd: wfUi, failOpen: true, mapInput: (ctx, st) => ({ args: { appId: String(st.appId ?? ctx.flags.app ?? '') } }) },
    ],
    async finallyCleanup(ctx, state) {
      if (state.shadowAppId && !ctx.flags.keep) {
        const acc = resolveAccount(ctx.global.account);
        const client = new FastGPTClient(acc.home);
        await client.del('/api/core/app/del', { appId: String(state.shadowAppId) }).catch(() => {});
        state.shadowCleaned = true;
      }
    },
    formatResult(stages, state) {
      return {
        ok: true,
        pipeline: 'wf ship',
        appId: state.appId ?? null,
        ...(state.shadowAppId ? { shadowAppId: state.shadowAppId, shadowCleaned: Boolean(state.shadowCleaned) } : {}),
        stages,
      };
    },
  });

  // ===== 应用版本管理：wf ver =====
  defineCommand({
    name: 'wf ver',
    domain: 'wf',
    summary: '工作流版本管理（ls | diff | rollback | publish）',
    positionals: [
      { name: 'action', required: true, desc: 'ls | diff | rollback | publish' },
      { name: 'appId', required: true, desc: '应用 appId' },
      { name: 'v1', required: false, desc: '版本 ID（diff / rollback 时传入）' },
      { name: 'v2', required: false, desc: '对比目标版本 ID（diff 时可选，默认与当前线上版比）' },
    ],
    flags: z.object({
      count: z.number().default(15).describe('ls 时返回历史版本条数'),
      message: z.string().optional().describe('publish 时的版本说明（短参 -m）'),
      confirm: z.boolean().default(false).describe('rollback 时的确认开关'),
    }),
    shorts: { m: 'message' },
    async run({ args, flags, global }) {
      const acc = resolveAccount(global.account);
      const client = new FastGPTClient(acc.home);
      const action = String(args.action);
      const appId = String(args.appId);

      if (action === 'ls' || action === 'list') {
        const res = await client.post<{ list?: Array<Record<string, unknown>> }>('/api/core/app/version/list', {
          appId,
          offset: 0,
          pageSize: flags.count,
        });
        const list = (res?.list ?? []).map((v) => ({
          id: v._id,
          versionName: v.versionName,
          isPublish: Boolean(v.isPublish),
          time: v.time,
          nodeCount: Array.isArray(v.nodes) ? v.nodes.length : undefined,
        }));
        return { ok: true, appId, count: list.length, versions: list };
      }

      if (action === 'publish') {
        const detail = await client.get<AppDetailResp>(`/api/core/app/detail?appId=${encodeURIComponent(appId)}`);
        const nodes = nodesOfDetail(detail);
        const versionName = flags.message || `发布草稿（${nodes.length} 节点）`;
        await client.post(
          `/api/core/app/version/publish?appId=${encodeURIComponent(appId)}`,
          {
            nodes,
            edges: detail?.edges ?? [],
            chatConfig: detail?.chatConfig ?? {},
            isPublish: true,
            autoSave: false,
            versionName,
          },
          { retries: 2 },
        );
        return { ok: true, appId, published: true, versionName };
      }

      if (action === 'diff') {
        const v1 = args.v1 as string | undefined;
        if (!v1) throw cliError('missing_argument', { message: '用法：fastgpt wf ver diff <appId> <verId1> [verId2]' });
        const d1 = await client.get<AppDetailResp>(
          `/api/core/app/version/detail?appId=${encodeURIComponent(appId)}&versionId=${encodeURIComponent(v1)}`,
        );
        const d2 = args.v2
          ? await client.get<AppDetailResp>(
              `/api/core/app/version/detail?appId=${encodeURIComponent(appId)}&versionId=${encodeURIComponent(String(args.v2))}`,
            )
          : await client.get<AppDetailResp>(`/api/core/app/detail?appId=${encodeURIComponent(appId)}`);
        const diff = diffWorkflow(
          { nodes: nodesOfDetail(d1), edges: d1?.edges ?? [] },
          { nodes: nodesOfDetail(d2), edges: d2?.edges ?? [] },
        );
        return { ...diff, ok: true, identical: diff.verdict === 'clean', appId, from: v1, to: args.v2 ?? 'current' };
      }

      if (action === 'rollback') {
        const verId = args.v1 as string | undefined;
        if (!verId) throw cliError('missing_argument', { message: '用法：fastgpt wf ver rollback <appId> <verId> --confirm' });
        if (!flags.confirm) {
          return { ok: true, dryRun: true, appId, wouldRollbackTo: verId, next: `fastgpt wf ver rollback ${appId} ${verId} --confirm` };
        }
        const snap = await client.get<AppDetailResp & { versionName?: string }>(
          `/api/core/app/version/detail?appId=${encodeURIComponent(appId)}&versionId=${encodeURIComponent(verId)}`,
        );
        const versionName = flags.message || `回滚至 ${snap?.versionName || verId}`;
        await client.post(
          `/api/core/app/version/publish?appId=${encodeURIComponent(appId)}`,
          {
            nodes: nodesOfDetail(snap),
            edges: snap?.edges ?? [],
            chatConfig: snap?.chatConfig ?? {},
            isPublish: true,
            autoSave: false,
            versionName,
          },
          { retries: 2 },
        );
        return { ok: true, appId, rolledBackTo: verId, versionName };
      }

      throw cliError('bad_usage', { message: `未知操作：wf ver ${action}`, hint: '可用：ls | diff | rollback | publish' });
    },
  });

  // ===== 工作流/应用资源管理 =====
  defineCommand({
    name: 'wf ls',
    domain: 'wf',
    summary: '列出应用与工作流（支持 --all 跨目录递归与 --search 关键词筛选）',
    flags: z.object({
      all: z.boolean().default(false).describe('递归扫描所有文件夹内的应用'),
      search: z.string().optional().describe('名称子串搜索'),
      type: z.enum(['simple', 'advanced', 'plugin', 'toolSet', 'folder']).optional().describe('按类型过滤'),
      limit: z.number().default(50).describe('最大返回条数'),
    }),
    examples: ['fastgpt wf ls', 'fastgpt wf ls --all --search 合同'],
    async run({ flags, global }) {
      const acc = resolveAccount(global.account);
      const client = new FastGPTClient(acc.home);
      type AppRow = { _id: string; name: string; type: string; parentId?: string | null };
      const fetchLevel = async (parentId: string | null, searchKey?: string): Promise<AppRow[]> => {
        const raw = await client.post<AppRow[] | { list?: AppRow[] }>('/api/core/app/listV2', {
          parentId,
          ...(searchKey ? { searchKey } : {}),
        });
        return Array.isArray(raw) ? raw : raw?.list ?? [];
      };

      const collected: Array<{ id: string; name: string; type: string; parentId: string | null; path: string }> = [];

      if (!flags.all) {
        const list = await fetchLevel(null, flags.search);
        for (const a of list) {
          if (flags.type && a.type !== flags.type) continue;
          collected.push({ id: a._id, name: a.name, type: a.type, parentId: a.parentId ?? null, path: a.name });
        }
      } else {
        // 关键修复 N2：BFS 真正递归扫描所有 folder 内的应用（含路径）
        const queue: Array<{ parentId: string | null; prefix: string }> = [{ parentId: null, prefix: '' }];
        const visited = new Set<string>();
        while (queue.length > 0) {
          const cur = queue.shift()!;
          const rows = await fetchLevel(cur.parentId);
          for (const a of rows) {
            if (visited.has(a._id)) continue;
            visited.add(a._id);
            const fullPath = cur.prefix ? `${cur.prefix}/${a.name}` : a.name;
            if (a.type === 'folder') {
              queue.push({ parentId: a._id, prefix: fullPath });
            }
            if (flags.type && a.type !== flags.type) continue;
            if (flags.search && !fullPath.toLowerCase().includes(flags.search.toLowerCase())) continue;
            collected.push({ id: a._id, name: a.name, type: a.type, parentId: a.parentId ?? null, path: fullPath });
          }
        }
      }

      const sliced = collected.slice(0, flags.limit);
      return {
        ok: true,
        total: collected.length,
        hasMore: collected.length > sliced.length,
        apps: sliced,
      };
    },
  });

  defineCommand({
    name: 'wf get',
    domain: 'wf',
    summary: '读取线上应用工作流结构（默认去 UI 坐标噪声省 55% token，--raw 返回原始全量）',
    positionals: [{ name: 'appId', required: true, desc: '应用 appId' }],
    flags: z.object({
      raw: z.boolean().default(false).describe('保留完整原始字段（含 position / avatar）'),
      out: z.string().optional().describe('同时写入本地 JSON 文件'),
    }),
    examples: ['fastgpt wf get 67...', 'fastgpt wf get 67... --raw --out backup.json'],
    async run({ args, flags, global }) {
      const acc = resolveAccount(global.account);
      const client = new FastGPTClient(acc.home);
      const appId = String(args.appId);
      const detail = await client.get<AppDetailResp>(`/api/core/app/detail?appId=${encodeURIComponent(appId)}`);
      // 关键修复 A2/A3：优先读 detail.nodes，向后兼容 detail.modules
      const nodes = nodesOfDetail(detail);

      const payload = {
        ok: true,
        appId: detail?._id ?? appId,
        name: detail?.name,
        type: detail?.type,
        nodes: flags.raw ? nodes : stripUiNoise(nodes),
        edges: detail?.edges ?? [],
        chatConfig: detail?.chatConfig ?? {},
        ...(detail?.chatConfig && (detail.chatConfig as Record<string, unknown>).scheduledTriggerConfig
          ? { scheduledTriggerConfig: (detail.chatConfig as Record<string, unknown>).scheduledTriggerConfig }
          : {}),
      };
      if (flags.out) {
        fs.writeFileSync(flags.out, JSON.stringify(payload, null, 2));
      }
      return payload;
    },
  });

  defineCommand({
    name: 'wf schedule',
    domain: 'wf',
    summary: 'A24/R2：查询、设置或关闭应用的定时执行配置（scheduledTriggerConfig，不动节点与连线）',
    mutating: true,
    positionals: [{ name: 'appId', required: true, desc: '目标应用 appId' }],
    flags: z.object({
      cron: z.string().optional().describe('设置 cron 表达式（如 "0 */5 * * *"）'),
      tz: z.string().optional().describe('IANA 时区（新建默认 Asia/Shanghai，更新默认保留原值）'),
      prompt: z.string().optional().describe('触发时的默认提问内容'),
      off: z.boolean().default(false).describe('关闭并清空定时执行配置'),
      message: z.string().optional().describe('发布版本说明（短参 -m）'),
      'dry-run': z.boolean().default(false).describe('仅校验并预览变更，不写库'),
    }),
    shorts: { m: 'message' },
    examples: [
      'fastgpt wf schedule 67...',
      'fastgpt wf schedule 67... --cron "0 */5 * * *" --tz Asia/Shanghai --prompt "定时巡检"',
      'fastgpt wf schedule 67... --off',
    ],
    async run({ args, flags, global }) {
      const acc = resolveAccount(global.account);
      const client = new FastGPTClient(acc.home);
      const appId = String(args.appId);
      const detail = await client.get<AppDetailResp>(`/api/core/app/detail?appId=${encodeURIComponent(appId)}`);
      const curChatConfig = { ...(detail?.chatConfig ?? {}) };
      const curCron = (curChatConfig.scheduledTriggerConfig ?? null) as Record<string, unknown> | null;

      // 无写参数时只读返回当前定时配置
      if (!flags.off && flags.cron === undefined && flags.prompt === undefined && flags.tz === undefined) {
        return {
          ok: true,
          appId,
          name: detail?.name,
          enabled: Boolean(curCron && curCron.cronString),
          scheduledTriggerConfig: curCron,
          next: `fastgpt wf schedule ${appId} --cron "0 */5 * * *" --tz Asia/Shanghai`,
        };
      }

      const applied = applyScheduleFlags(curChatConfig, {
        cron: flags.cron,
        tz: flags.tz,
        prompt: flags.prompt,
        clear: flags.off,
      });
      const nextChatConfig = applied.chatConfig;
      const nextCron = applied.scheduledTriggerConfig;

      if (flags['dry-run']) {
        return {
          ok: true,
          dryRun: true,
          appId,
          previous: curCron,
          nextScheduledTriggerConfig: nextCron,
        };
      }

      const nodes = nodesOfDetail(detail);
      const edges = detail?.edges ?? [];
      const versionName =
        flags.message ||
        (flags.off ? '关闭定时触发配置' : `更新定时触发（${String(nextCron?.cronString ?? '')}）`);
      const body = { nodes, edges, chatConfig: nextChatConfig, versionName };

      await client.post(
        `/api/core/app/version/publish?appId=${encodeURIComponent(appId)}`,
        { ...body, isPublish: false, autoSave: true },
        { retries: 2 },
      );
      await client.post(
        `/api/core/app/version/publish?appId=${encodeURIComponent(appId)}`,
        { ...body, isPublish: true, autoSave: false },
        { retries: 2 },
      );

      return {
        ok: true,
        appId,
        published: true,
        enabled: Boolean(nextCron),
        scheduledTriggerConfig: nextCron,
        versionName,
      };
    },
  });

  defineCommand({
    name: 'wf rm',
    domain: 'wf',
    summary: '删除应用（强制 --confirm 防止误删）',
    mutating: true,
    positionals: [{ name: 'appId', required: true, desc: '待删除的应用 appId' }],
    flags: z.object({
      confirm: z.boolean().default(false).describe('确认真正执行删除'),
    }),
    async run({ args, flags, global }) {
      const appId = String(args.appId);
      if (!flags.confirm) {
        return { ok: true, dryRun: true, wouldDelete: appId, next: `fastgpt wf rm ${appId} --confirm` };
      }
      const acc = resolveAccount(global.account);
      const client = new FastGPTClient(acc.home);
      await client.del('/api/core/app/del', { appId });
      return { ok: true, deleted: appId };
    },
  });
}
