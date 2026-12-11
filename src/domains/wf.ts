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
import { z } from 'zod';
import { defineCommand } from '../core/command.ts';
import { definePipeline } from '../core/pipeline.ts';
import { cliError } from '../core/errors.ts';
import { readJsonOrStdin } from '../core/output.ts';
import { buildFromDsl, type FlowEdge, type FlowNode } from '../dsl/nodes.ts';
import {
  buildPushChangeSummary,
  detectDraftPublishDivergence,
  diffWorkflow,
  stripUiNoise,
  summarizeWorkflowChange,
  validateCronConfig,
  validateWorkflow,
} from '../dsl/validate.ts';
import { resolveAccount } from '../infra/account.ts';
import { FastGPTClient } from '../infra/client.ts';
import { DslVersionStore } from '../infra/dsl-store.ts';
import { MODEL_ID_RE, ModelCatalogStore, probeModelsAvailability } from '../infra/model-catalog.ts';
import { runUiCanvasCheck } from '../infra/ui-check.ts';
import {
  ALL_APP_LIST_TYPES,
  APP_FOLDER_TYPES,
  FOLDER_DEFAULT_AVATAR,
  assertAppFolderCompatibility,
  assertNoFolderCycle,
  collectTargetIds,
  listAllAppsWithPaths,
  resolveAppFolderTarget,
  type ResolvedFolder,
} from '../infra/folders.ts';
import {
  buildShareUrl,
  listAppShares,
  normalizeHookUrl,
  parseOptionalBool,
  resolveShareRecord,
  warnIfHookBlocksAnonymous,
} from '../infra/share.ts';
import {
  extractToolSetMeta,
  fetchToolPreviewNode,
  hydrateToolNodeFromPreview,
  parseHeaderSecretFlags,
  parseToolRef,
  upsertHttpToolSet,
  upsertMcpToolSet,
  validateToolTestParams,
  type HttpToolParamSpec,
  type ToolAppDetail,
} from '../infra/tools.ts';
import { executeAppOnce, parseJsonVars } from './run.ts';

interface LoadedWf {
  name?: string;
  intro?: string;
  appType?: 'advanced' | 'plugin';
  appId?: string;
  nodes: FlowNode[];
  edges: FlowEdge[];
  chatConfig: Record<string, unknown>;
  hasChatConfig: boolean;
}

interface AppDetailResp {
  _id?: string;
  name?: string;
  intro?: string;
  type?: string;
  version?: string;
  publishedVersionId?: string | null;
  nodes?: FlowNode[];
  modules?: FlowNode[];
  edges?: FlowEdge[];
  chatConfig?: Record<string, unknown>;
}

interface AppLatestVersionResp {
  versionId?: string;
  versionName?: string;
  nodes?: FlowNode[];
  modules?: FlowNode[];
  edges?: FlowEdge[];
  chatConfig?: Record<string, unknown>;
}

function nodesOfDetail(detail?: AppDetailResp | AppLatestVersionResp | null): FlowNode[] {
  return detail?.nodes ?? detail?.modules ?? [];
}

/** A56：安全拉取最新正式发布态（version/latest），未发布或老版本不支持该接口时静默返回 null */
async function fetchLatestPublishedVersion(
  client: FastGPTClient,
  appId: string,
): Promise<AppLatestVersionResp | null> {
  try {
    const latest = await client.get<AppLatestVersionResp>(
      `/api/core/app/version/latest?appId=${encodeURIComponent(appId)}`,
      { timeoutMs: 8000, retries: 1 },
    );
    if (!latest || typeof latest !== 'object') return null;
    const ns = nodesOfDetail(latest);
    if (ns.length === 0 && !latest.versionId) return null;
    return latest;
  } catch {
    return null;
  }
}

/** 推断工作流应用类型：显式 --type > DSL 顶层 type > 含 pluginInput 自动识别为 plugin > 默认 advanced */
export function inferAppType(
  loaded: Pick<LoadedWf, 'appType' | 'nodes'>,
  explicitType?: 'advanced' | 'plugin',
): 'advanced' | 'plugin' {
  if (explicitType) return explicitType;
  if (loaded.appType === 'plugin') return 'plugin';
  if (loaded.nodes.some((n) => n.flowNodeType === 'pluginInput')) return 'plugin';
  return 'advanced';
}

function loadWorkflowFile(file: string): LoadedWf {
  const raw = readJsonOrStdin<Record<string, unknown>>(file);
  const built = buildFromDsl(raw as any);
  const rawType = raw.type === 'plugin' || raw.type === 'advanced' ? raw.type : undefined;
  return {
    name: typeof raw.name === 'string' ? raw.name : undefined,
    intro: typeof raw.intro === 'string' ? raw.intro : undefined,
    appType: rawType,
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
    summary: 'Stage 2 [只读触网]：校验本实例真实 modelId（含 questionGuide / 可选 --probe-model 实测通道）与工具契约',
    positionals: [{ name: 'file', required: true, desc: '工作流 JSON 文件路径（传 - 读 stdin）' }],
    flags: z.object({
      'refresh-model': z.boolean().default(false).describe('忽略缓存实时重扫团队 modelId'),
      'probe-model': z.boolean().default(false).describe('A68：对工作流引用的 LLM 模型实时免落库探活，拦截 401/下线模型'),
      'no-model-check': z.boolean().default(false).describe('跳过 modelId 存在性校验'),
      'no-tool-check': z.boolean().default(false).describe('跳过 pluginModule 挂载工具工作流的在线入参契约校验'),
    }),
    examples: ['fastgpt wf check wf.json', 'fastgpt wf check wf.json --probe-model'],
    async run({ args, flags, global, pipelineState }) {
      const acc = resolveAccount(global.account);
      const client = new FastGPTClient(acc.home);
      const loaded = (pipelineState?.loaded as LoadedWf | undefined) ?? loadWorkflowFile(String(args.file));
      const missingModels: string[] = [];
      let probedModels: Array<Record<string, unknown>> | undefined;

      if (!flags['no-model-check']) {
        const catalog = new ModelCatalogStore(acc.home);
        const scanned = await catalog.scanFromTeam(client, { refresh: flags['refresh-model'] });
        const validMap = new Map(scanned.models.map((m) => [m.modelId, m]));
        const referencedModelIds = new Map<string, string[]>();
        const recordRef = (mid: string, where: string) => {
          const arr = referencedModelIds.get(mid) ?? [];
          arr.push(where);
          referencedModelIds.set(mid, arr);
        };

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
              recordRef(inp.value, n.nodeId);
              if (!MODEL_ID_RE.test(inp.value) || (validMap.size > 0 && !validMap.has(inp.value))) {
                missingModels.push(`${n.nodeId}: ${inp.value}`);
              }
            }
          }
        }

        // A68：同时纳管 chatConfig.questionGuide.modelId
        const qg = loaded.chatConfig?.questionGuide as { open?: boolean; modelId?: unknown } | undefined;
        if (qg && typeof qg === 'object' && typeof qg.modelId === 'string' && qg.modelId.trim()) {
          const qgMid = qg.modelId.trim();
          recordRef(qgMid, 'chatConfig.questionGuide');
          if (!MODEL_ID_RE.test(qgMid) || (validMap.size > 0 && !validMap.has(qgMid))) {
            missingModels.push(`chatConfig.questionGuide: ${qgMid}`);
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

        // A68：可选 --probe-model 真实通道探活，拦截 401 / 上游下线模型
        if (flags['probe-model'] && referencedModelIds.size > 0) {
          const toProbe = [...referencedModelIds.keys()].map((mid) => {
            const meta = validMap.get(mid);
            return { modelId: mid, name: meta?.name, type: meta?.type };
          });
          const probes = await probeModelsAvailability(client, toProbe);
          probedModels = probes.map((p) => ({
            ...p,
            usedBy: referencedModelIds.get(p.modelId) ?? [],
          }));
          const failed = probes.filter((p) => p.status === 'failed');
          if (failed.length > 0) {
            throw cliError('workflow_validate_failed', {
              message: `模型通道探活失败（${failed.length} 个模型不可用，如 ${failed[0]!.name || failed[0]!.modelId}: ${failed[0]!.error}）`,
              hint: '运行 fastgpt env model id --probe 查看当前实例真实可用的对话模型，并替换工作流中的失效 modelId',
              nextCommand: 'fastgpt env model id --probe',
              details: { failedModels: failed, probedModels },
            });
          }
        }
      }

      // 在线校验 pluginModule / toolSet / tool（工作流工具必填入参 + MCP/HTTP 工具集与子工具存在性）
      let toolsChecked = 0;
      const toolPreviewCache = new Map<string, Record<string, unknown>>();
      if (!flags['no-tool-check']) {
        const toolProblems: Array<Record<string, unknown>> = [];
        const pluginDetailCache = new Map<string, AppDetailResp>();
        for (const n of loaded.nodes) {
          const pluginId = String((n as Record<string, unknown>).pluginId ?? '').trim();
          if (n.flowNodeType === 'toolSet' || n.flowNodeType === 'tool') {
            if (!pluginId) continue;
            toolsChecked++;
            try {
              const preview = toolPreviewCache.get(pluginId) ?? (await fetchToolPreviewNode(client, pluginId));
              toolPreviewCache.set(pluginId, preview);
              if (n.flowNodeType === 'tool' && preview.flowNodeType === 'toolSet') {
                toolProblems.push({
                  nodeId: n.nodeId,
                  pluginId,
                  code: 'tool_node_type_mismatch',
                  message: `节点 ${n.nodeId} 声明为单工具 "tool"，但 ${pluginId} 是整组工具集（toolSet）`,
                  fix: `如需整组挂载请将节点 type 改为 "toolSet"；如需挂单个子工具，请运行 fastgpt wf tool inspect ${pluginId} 获取子工具 toolId`,
                });
              }
            } catch (e) {
              const parsedRef = parseToolRef(pluginId);
              toolProblems.push({
                nodeId: n.nodeId,
                pluginId,
                code: 'tool_not_found',
                message: `挂载的工具 ${pluginId} 不存在、子工具名拼错或无权访问（${e instanceof Error ? e.message : String(e)}）`,
                fix: MODEL_ID_RE.test(parsedRef.appId)
                  ? `运行 fastgpt wf tool inspect ${parsedRef.appId} 查看有效子工具 ID`
                  : '运行 fastgpt wf tool ls 查看当前实例可用工具列表',
              });
            }
            continue;
          }
          if (n.flowNodeType !== 'pluginModule') continue;
          if (!pluginId || !MODEL_ID_RE.test(pluginId)) continue;
          toolsChecked++;
          let detail = pluginDetailCache.get(pluginId);
          if (!detail) {
            try {
              detail = await client.get<AppDetailResp>(`/api/core/app/detail?appId=${encodeURIComponent(pluginId)}`);
              pluginDetailCache.set(pluginId, detail);
            } catch (e) {
              toolProblems.push({
                nodeId: n.nodeId,
                pluginId,
                code: 'plugin_not_found',
                message: `挂载的工具工作流 ${pluginId} 不存在或无权访问（${e instanceof Error ? e.message : String(e)}）`,
              });
              continue;
            }
          }
          if (detail.type && detail.type !== 'plugin') {
            toolProblems.push({
              nodeId: n.nodeId,
              pluginId,
              code: 'plugin_wrong_type',
              actualType: detail.type,
              message: `节点 ${n.nodeId} 挂载的 ${pluginId}（${detail.name ?? ''}）类型为 "${detail.type}"，而非工具工作流 "plugin"`,
              fix: '工具工作流需用 fastgpt wf push <file> --type plugin 创建；MCP/HTTP 工具集请使用 type="toolSet" 或 type="tool"',
            });
            continue;
          }
          const pluginNodes = nodesOfDetail(detail);
          const pluginIn = pluginNodes.find((pn) => pn.flowNodeType === 'pluginInput');
          if (!pluginIn) continue;
          // 优先从 pluginInput.inputs 拿必填参数定义，兜底读 outputs
          const declaredToolParams = (pluginIn.inputs?.length ? pluginIn.inputs : pluginIn.outputs ?? []).filter(
            (p) => p.key && p.required !== false,
          );
          const mountedKeys = new Set(
            (n.inputs ?? []).filter((i) => i.key && i.key !== 'system_forbid_stream').map((i) => i.key),
          );
          const missingParams = declaredToolParams.filter((p) => !mountedKeys.has(p.key));
          if (missingParams.length > 0) {
            toolProblems.push({
              nodeId: n.nodeId,
              pluginId,
              pluginName: detail.name,
              code: 'plugin_missing_required_params',
              missingParams: missingParams.map((p) => p.key),
              message: `pluginModule "${n.nodeId}" 漏声明了工具工作流「${detail.name ?? pluginId}」的必填入参：${missingParams.map((p) => p.key).join(', ')}（运行时 AI 传参会为空）`,
              suggestedParams: missingParams.map((p) => ({
                key: p.key,
                valueType: p.valueType || 'string',
                required: true,
                desc: p.label || p.description || p.key,
              })),
            });
          }
        }
        if (toolProblems.length > 0) {
          throw cliError('workflow_validate_failed', {
            message: `发现 ${toolProblems.length} 处工具挂载契约错误`,
            hint: '按 details.toolProblems 修复工具 ID 或补齐 params（运行 fastgpt wf tool ls 查看可用工具）',
            nextCommand: 'fastgpt wf tool ls',
            details: { toolProblems },
          });
        }
      }

      if (pipelineState && toolPreviewCache.size > 0) {
        pipelineState.toolPreviews = toolPreviewCache;
      }

      return {
        ok: true,
        checkedNodes: loaded.nodes.length,
        modelsVerified: !flags['no-model-check'],
        modelCheckLevel: flags['no-model-check'] ? 'skipped' : flags['probe-model'] ? 'probe' : 'catalog',
        ...(probedModels ? { probedModels } : {}),
        toolsChecked,
      };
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
      new: z.boolean().default(false).describe('明确新建独立应用副本（忽略工作流 JSON 顶层残留的 appId）'),
      shadow: z.boolean().default(false).describe('创建临时影子应用部署'),
      message: z.string().optional().describe('版本说明（短参 -m，默认自动生成中文摘要）'),
      draft: z.boolean().default(false).describe('仅保存草稿，不发布正式版本'),
      name: z.string().optional().describe('新建应用名称，或更新已有应用时同步改名'),
      type: z.enum(['advanced', 'plugin']).optional().describe('新建应用类型（含 pluginInput 时默认自动设为 plugin 工具工作流）'),
      intro: z.string().optional().describe('应用/工具工作流功能简介（工具工作流的 intro 会被 AI 用于决定是否调用）'),
      parent: z.string().optional().describe('归属父文件夹（支持路径如 "生产使用"、folderId 或 "/" 根目录）'),
      'parent-folder': z.string().optional().describe('--parent 别名'),
      cron: z.string().optional().describe('A24/R2：配置定时执行 cron 表达式（如 "0 */5 * * *"）'),
      'cron-tz': z.string().optional().describe('定时执行时区（默认 Asia/Shanghai）'),
      'cron-prompt': z.string().optional().describe('定时执行默认触发提问（默认空串）'),
      'clear-cron': z.boolean().default(false).describe('清除定时执行配置'),
      'allow-shrink': z.boolean().default(false).describe('A48：允许更新已有应用时净减少节点数（默认拦截以防误覆盖）'),
      'verify-draft': z.boolean().default(false).describe('A56：推送后回读 app/detail 与 version/latest 校验草稿与发布态落库一致'),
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

      // 落库前自动水合 toolSet / tool 节点（从服务端 getPreviewNode 补齐 toolConfig、inputs 与 outputs）
      const cachedPreviews = (pipelineState?.toolPreviews as Map<string, Record<string, unknown>> | undefined) ?? new Map<string, Record<string, unknown>>();
      for (let idx = 0; idx < loaded.nodes.length; idx++) {
        const n = loaded.nodes[idx]!;
        if (n.flowNodeType !== 'toolSet' && n.flowNodeType !== 'tool') continue;
        const rec = n as Record<string, unknown>;
        const pluginId = String(rec.pluginId ?? '').trim();
        if (!pluginId) continue;
        const needsHydrate = !rec.toolConfig || (n.flowNodeType === 'tool' && ((n.inputs ?? []).length === 0 || (n.outputs ?? []).length === 0));
        if (!needsHydrate) continue;
        const preview = cachedPreviews.get(pluginId) ?? (await fetchToolPreviewNode(client, pluginId).catch(() => null));
        if (preview) {
          cachedPreviews.set(pluginId, preview);
          loaded.nodes[idx] = hydrateToolNodeFromPreview(n, preview).node;
        }
      }

      // A53 关键修复：严格遵循“有 --app 更新，无 --app 新建”契约，阻断文件顶层残留 appId 导致的静默误覆盖
      if (flags.app && flags.new) {
        throw cliError('bad_usage', {
          message: '--app 与 --new 不能同时指定',
          hint: '更新已有应用只传 --app <appId>；新建独立副本只传 --new',
        });
      }
      if (!flags.app && !flags.shadow && !flags.new && loaded.appId) {
        throw cliError('ambiguous_push_target', {
          message: `文件顶层包含 appId="${loaded.appId}"；为防静默覆盖原应用，更新原应用请显式传 --app ${loaded.appId}，新建独立副本请加 --new（或移除顶层 appId）`,
          hint: `更新原应用：fastgpt wf push ${args.file} --app ${loaded.appId} ；新建独立副本：fastgpt wf push ${args.file} --new`,
          nextCommand: `fastgpt wf push ${args.file} --app ${loaded.appId}`,
          details: { fileAppId: loaded.appId, file: String(args.file) },
        });
      }

      let appId = flags.shadow ? undefined : flags.app;
      let prevWf: { nodes: FlowNode[]; edges: FlowEdge[]; chatConfig?: Record<string, unknown> } | null = null;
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

      let resolvedAppType: 'advanced' | 'plugin' = inferAppType(loaded, flags.type);
      const resolvedIntro = flags.intro ?? loaded.intro;
      const parentSpec = flags.parent ?? flags['parent-folder'];
      let resolvedParent: ResolvedFolder | undefined;
      let finalAppName: string | undefined;

      if (!appId) {
        // 新建应用前先合并并校验定时配置（防止未配 cronString 却只传 --cron-prompt 时建出空壳应用）
        const applied = applyScheduleFlags(mergedChatConfig, cronOpts);
        mergedChatConfig = applied.chatConfig;
        cronMutated = applied.mutated;

        const appName = flags.shadow
          ? `cli-shadow-${Date.now().toString(36)}`
          : flags.name || loaded.name || `${resolvedAppType === 'plugin' ? 'tool' : 'workflow'}-${Date.now().toString(36)}`;
        finalAppName = appName;

        // A40：新建前先解析并校验父文件夹类型兼容，避免建出空壳后再报错
        if (!flags.shadow && parentSpec !== undefined) {
          resolvedParent = await resolveAppFolderTarget(client, parentSpec, {
            itemType: resolvedAppType,
            itemLabel: appName,
          });
        }

        // app/create 为非幂等接口，保持 retries=0 避免 ECONNRESET 重试产生重复应用
        appId = await client.post<string>(
          '/api/core/app/create',
          {
            name: appName,
            type: resolvedAppType,
            ...(resolvedParent ? { parentId: resolvedParent.id } : {}),
            ...(resolvedIntro ? { intro: resolvedIntro } : {}),
            ...(resolvedAppType === 'plugin' ? { avatar: 'core/app/type/workflowFill' } : {}),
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
        let existingName: string | undefined;
        try {
          const detail = await client.get<AppDetailResp>(`/api/core/app/detail?appId=${encodeURIComponent(appId)}`);
          prevWf = {
            nodes: nodesOfDetail(detail),
            edges: detail?.edges ?? [],
            chatConfig: detail?.chatConfig ?? {},
          };
          existingName = detail?.name;
          if (detail?.type === 'plugin' || detail?.type === 'advanced') {
            resolvedAppType = detail.type;
          }
          // 防止更新已有应用时因简写 DSL 未写 chatConfig 而静默抹除线上定时任务/全局变量/开场白
          if (detail?.chatConfig && typeof detail.chatConfig === 'object') {
            mergedChatConfig = loaded.hasChatConfig
              ? { ...detail.chatConfig, ...loaded.chatConfig }
              : { ...detail.chatConfig };
          }
        } catch {
          /* ignore */
        }

        // A48 关键修复：更新已有应用时，默认拦截节点数净减少（防止拿精简/旧文件误删线上节点）
        if (prevWf && prevWf.nodes.length > 0 && loaded.nodes.length < prevWf.nodes.length && !flags['allow-shrink']) {
          const nextIds = new Set(loaded.nodes.map((n) => n.nodeId));
          const removedNodes = prevWf.nodes.filter((n) => !nextIds.has(n.nodeId));
          const removedIds = removedNodes.map((n) => n.nodeId);
          const shrinkDelta = prevWf.nodes.length - loaded.nodes.length;
          throw cliError('node_count_decrease', {
            message: `线上 ${prevWf.nodes.length} 节点 → 本地 ${loaded.nodes.length} 节点（净减 ${shrinkDelta}），确认覆盖请加 --allow-shrink`,
            hint: '请检查 details.removed 确认被删节点是否符合预期；如确需删减节点请加 --allow-shrink 重试',
            nextCommand: `fastgpt wf push ${args.file} --app ${appId} --allow-shrink`,
            details: {
              appId,
              onlineNodes: prevWf.nodes.length,
              localNodes: loaded.nodes.length,
              delta: -shrinkDelta,
              removed: removedIds,
              removedDetails: removedNodes.map((n) => ({ nodeId: n.nodeId, name: n.name, type: n.flowNodeType })),
            },
          });
        }

        finalAppName = flags.name || existingName;
        // 在保留线上 chatConfig 后合并定时参数（支持仅改 --cron-tz 或 --cron-prompt）
        const applied = applyScheduleFlags(mergedChatConfig, cronOpts);
        mergedChatConfig = applied.chatConfig;
        cronMutated = applied.mutated;

        if (parentSpec !== undefined) {
          resolvedParent = await resolveAppFolderTarget(client, parentSpec, {
            itemType: resolvedAppType,
            itemLabel: finalAppName || appId,
          });
        }

        // 更新已有应用时若显式传了 --name / --intro / --parent，同步更新应用元信息
        if (flags.name || flags.intro !== undefined || resolvedParent !== undefined) {
          await client
            .put(`/api/core/app/update?appId=${encodeURIComponent(appId)}`, {
              ...(flags.name ? { name: flags.name } : {}),
              ...(flags.intro !== undefined ? { intro: flags.intro } : {}),
              ...(resolvedParent !== undefined ? { parentId: resolvedParent.id } : {}),
            })
            .catch(() => {});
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

      // A50：更新已有应用时构造结构化变更摘要（节点数、modelId、variables、cron）
      const changes = prevWf
        ? buildPushChangeSummary(prevWf, {
            nodes: finalLoaded.nodes,
            edges: finalLoaded.edges,
            chatConfig: mergedChatConfig,
          })
        : undefined;

      // A56：可选 --verify-draft 回读 app/detail 与 version/latest 校验草稿/发布态一致（防浏览器旧标签 auto_save 回退）
      let draftVerified: boolean | undefined;
      let verifyWarning: string | undefined;
      let verifyDivergence: Record<string, unknown> | undefined;
      if (flags['verify-draft']) {
        const afterDetail = await client
          .get<AppDetailResp>(`/api/core/app/detail?appId=${encodeURIComponent(appId)}`)
          .catch(() => null);
        const afterLatest = !flags.draft ? await fetchLatestPublishedVersion(client, appId) : null;
        if (afterDetail) {
          const draftDiff = diffWorkflow(
            { nodes: finalLoaded.nodes, edges: finalLoaded.edges, chatConfig: mergedChatConfig },
            { nodes: nodesOfDetail(afterDetail), edges: afterDetail.edges ?? [], chatConfig: afterDetail.chatConfig },
          );
          const pubDiv = afterLatest
            ? detectDraftPublishDivergence(
                { nodes: nodesOfDetail(afterDetail), edges: afterDetail.edges ?? [], chatConfig: afterDetail.chatConfig },
                { nodes: nodesOfDetail(afterLatest), edges: afterLatest.edges ?? [], chatConfig: afterLatest.chatConfig },
              )
            : null;
          draftVerified = draftDiff.verdict !== 'data_loss' && !pubDiv?.diverged;
          if (!draftVerified) {
            verifyWarning =
              '草稿落库校验发现偏差或草稿/发布态分裂（可能被未刷新的浏览器画布 auto_save 覆盖），建议刷新浏览器后重推';
            verifyDivergence = {
              draftDiff,
              ...(pubDiv?.diverged ? { draftVsPublish: pubDiv } : {}),
            };
          }
        }
      }

      if (pipelineState) {
        pipelineState.appId = appId;
        pipelineState.appType = resolvedAppType;
        pipelineState.loaded = finalLoaded;
      }

      const pushedPath =
        resolvedParent !== undefined && finalAppName
          ? resolvedParent.id
            ? `${resolvedParent.path}/${finalAppName}`
            : finalAppName
          : undefined;

      return {
        ok: true,
        appId,
        appType: resolvedAppType,
        published: !flags.draft,
        versionName,
        nodes: finalLoaded.nodes.length,
        edges: finalLoaded.edges.length,
        autoFixedCount: norm.autoFixed.length,
        ...(changes ? { changes } : {}),
        ...(draftVerified !== undefined ? { draftVerified } : {}),
        ...(verifyWarning
          ? { warningCode: 'draft_publish_diverged', warning: verifyWarning, ...(verifyDivergence ? { divergence: verifyDivergence } : {}) }
          : {}),
        ...(prevWf && !verifyWarning
          ? { hint: '如浏览器已打开该应用画布，请刷新页面以免旧标签 auto_save 覆盖新草稿' }
          : {}),
        ...(resolvedParent !== undefined ? { parentId: resolvedParent.id } : {}),
        ...(pushedPath ? { path: pushedPath } : {}),
        ...(mergedChatConfig.scheduledTriggerConfig
          ? { scheduledTriggerConfig: mergedChatConfig.scheduledTriggerConfig }
          : {}),
        next:
          resolvedAppType === 'plugin'
            ? `fastgpt wf test ${appId} --vars '{"query":"测试"}'`
            : `fastgpt wf test ${appId} -q "测试问题"`,
      };
    },
  });

  const wfDiff = defineCommand({
    name: 'wf diff',
    domain: 'wf',
    summary: 'Stage 4 [落库核对]：5 分类对比本地与线上落库，并检测草稿 (detail) 与发布态 (version/latest) 分裂',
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
      const [detail, latest] = await Promise.all([
        client.get<AppDetailResp>(`/api/core/app/detail?appId=${encodeURIComponent(appId)}`),
        fetchLatestPublishedVersion(client, appId),
      ]);
      const draftState = { nodes: nodesOfDetail(detail), edges: detail?.edges ?? [], chatConfig: detail?.chatConfig };
      const diff = diffWorkflow(
        { nodes: loaded.nodes, edges: loaded.edges, chatConfig: loaded.hasChatConfig ? loaded.chatConfig : undefined },
        draftState,
      );
      if (diff.verdict === 'data_loss') {
        throw cliError('workflow_validate_failed', {
          message: `落库检测到数据丢失：${diff.removedNodes.length} 个节点、${diff.stripped.length} 个字段被服务端丢弃`,
          details: { appId, ...diff },
          nextCommand: `fastgpt wf get ${appId} --raw`,
        });
      }

      // A56：同步比对草稿 (app/detail) 与最新正式发布态 (version/latest)，发现分裂显式告警
      const divergence = latest
        ? detectDraftPublishDivergence(draftState, {
            nodes: nodesOfDetail(latest),
            edges: latest.edges ?? [],
            chatConfig: latest.chatConfig,
          })
        : null;

      return {
        appId,
        ...diff,
        ...(divergence
          ? {
              draftPublishDiverged: divergence.diverged,
              ...(divergence.diverged
                ? {
                    warningCode: 'draft_publish_diverged',
                    warning:
                      '编辑态草稿 (app/detail) 与最新正式发布态 (version/latest) 不一致，浏览器旧标签 auto_save 可能已回退草稿或尚未发布正式版',
                    draftVsPublish: divergence,
                    latestVersionName: latest?.versionName,
                  }
                : {}),
            }
          : {}),
      };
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
      'auto-key': z.boolean().default(false).describe('A70：当前账号缺 OpenAPI Key 且已登录时自动按需创建并保存'),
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
        autoKey: flags['auto-key'],
        variables,
        files: flags.file,
        localFiles: flags['file-local'],
        detail: flags.verbose,
        // 开启 expectPlugin：单次测试自动向服务端请求 detail 以便解析工具工作流 pluginOutput 且零额外请求拿到报错节点
        expectPlugin: true,
        timeoutSec: flags.timeout,
      });
      if (!res.ok) {
        const uiHint = res.uiCheck
          ? `；画布检测到报错（${res.uiCheck.verdict}）：${(res.uiCheck.runCheckToasts ?? []).join(' | ') || (res.uiCheck.offenders ?? []).map((o) => `${o.nodeId}(${o.issues.join('；')})`).join(' | ') || (res.uiCheck.pageErrors ?? []).join('；')}`
          : '';
        const nodeErrHint = res.failedNodes?.length
          ? `（节点报错：${res.failedNodes[0]!.name}: ${res.failedNodes[0]!.error}）`
          : '';
        const baseMsg = res.emptyAnswer
          ? `工作流返回空回答${nodeErrHint}`
          : res.unresolvedVars.length > 0
            ? `发现未替换变量：${res.unresolvedVars.join(', ')}`
            : `工作流执行节点报错${nodeErrHint}`;
        throw cliError('workflow_validate_failed', {
          message: baseMsg + uiHint,
          hint: res.hint,
          details: {
            appId,
            chatId: res.chatId,
            ...(res.rootCause ? { rootCause: res.rootCause } : {}),
            ...(res.failedNodes?.length ? { failedNodes: res.failedNodes } : {}),
            ...(res.logCheck ? { logCheck: res.logCheck } : {}),
            unresolvedVars: res.unresolvedVars,
            answerPreview: res.answer.slice(0, 200),
            ...(res.uiCheck ? { uiCheck: res.uiCheck } : {}),
          },
          nextCommand: res.next_command ?? `fastgpt run trace ${appId} ${res.chatId}`,
        });
      }
      return {
        ok: true,
        appId,
        chatId: res.chatId,
        elapsedMs: res.elapsedMs,
        unresolvedVars: 0,
        answerPreview: res.answer.slice(0, 200),
        ...(res.pluginOutput ? { pluginOutput: res.pluginOutput } : {}),
        ...(res.failedNodes?.length ? { failedNodes: res.failedNodes } : {}),
        ...(res.logCheck ? { logCheck: res.logCheck } : {}),
        ...(res.uiCheck ? { uiCheck: res.uiCheck } : {}),
      };
    },
  });

  const wfUi = defineCommand({
    name: 'wf ui',
    domain: 'wf',
    summary: 'Stage 6 [画布验证]：结构指纹缓存 + 稳定等待 + 静态四路抓错 + 自动点击「运行」触发前端 workflowCheck',
    positionals: [{ name: 'appId', required: true, desc: '目标应用 appId' }],
    flags: z.object({
      'no-cache': z.boolean().default(false).describe('忽略结构指纹缓存，强制打开无头 Chrome 重验'),
      wait: z.number().default(1500).describe('节点出现后的最小稳定等待毫秒数（默认 1500ms）'),
      'run-check': z.boolean().default(true).describe('A51：静态扫描后点击右上角「运行」触发前端校验（可用 --no-run-check 关闭）'),
    }),
    examples: ['fastgpt wf ui 67...', 'fastgpt wf ui 67... --no-cache --wait 2000', 'fastgpt wf ui 67... --no-run-check'],
    async run({ args, flags, global, pipelineState }) {
      const acc = resolveAccount(global.account);
      const client = new FastGPTClient(acc.home);
      const appId = String(args.appId ?? pipelineState?.appId ?? '');
      return runUiCanvasCheck({
        client,
        accountHome: acc.home,
        appId,
        noCache: flags['no-cache'],
        settleMs: Math.max(0, flags.wait),
        clickRun: flags['run-check'],
      });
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
      message: z.string().optional().describe('publish / rollback 时的版本说明（短参 -m）'),
      confirm: z.boolean().default(false).describe('rollback 时的确认开关'),
      'sync-draft': z.boolean().default(true).describe('A49：rollback 时同步回写编辑态草稿（默认开启，可用 --no-sync-draft 仅回滚发布态）'),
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
          return {
            ok: true,
            dryRun: true,
            appId,
            wouldRollbackTo: verId,
            syncDraft: flags['sync-draft'],
            next: `fastgpt wf ver rollback ${appId} ${verId} --confirm`,
          };
        }
        const snap = await client.get<AppDetailResp & { versionName?: string }>(
          `/api/core/app/version/detail?appId=${encodeURIComponent(appId)}&versionId=${encodeURIComponent(verId)}`,
        );
        const snapNodes = nodesOfDetail(snap);
        const snapEdges = snap?.edges ?? [];
        const snapChatConfig = snap?.chatConfig ?? {};
        const versionName = flags.message || `回滚至 ${snap?.versionName || verId}`;

        // A49 关键修复：与 wf push 一致先同步回写编辑态草稿 (autoSave:true)，再发布正式版，彻底避免画布与运行时版本分裂
        if (flags['sync-draft']) {
          await client.post(
            `/api/core/app/version/publish?appId=${encodeURIComponent(appId)}`,
            {
              nodes: snapNodes,
              edges: snapEdges,
              chatConfig: snapChatConfig,
              isPublish: false,
              autoSave: true,
              versionName,
            },
            { retries: 2 },
          );
        }
        await client.post(
          `/api/core/app/version/publish?appId=${encodeURIComponent(appId)}`,
          {
            nodes: snapNodes,
            edges: snapEdges,
            chatConfig: snapChatConfig,
            isPublish: true,
            autoSave: false,
            versionName,
          },
          { retries: 2 },
        );

        let draftNodes: number | undefined;
        try {
          const afterDetail = await client.get<AppDetailResp>(`/api/core/app/detail?appId=${encodeURIComponent(appId)}`);
          draftNodes = nodesOfDetail(afterDetail).length;
        } catch {
          /* ignore */
        }

        return {
          ok: true,
          appId,
          rolledBackTo: verId,
          versionName,
          draftSynced: flags['sync-draft'],
          publishedNodes: snapNodes.length,
          ...(draftNodes !== undefined ? { draftNodes } : {}),
        };
      }

      throw cliError('bad_usage', { message: `未知操作：wf ver ${action}`, hint: '可用：ls | diff | rollback | publish' });
    },
  });

  // ===== 工作流/应用资源管理 =====
  defineCommand({
    name: 'wf ls',
    domain: 'wf',
    summary: '列出应用、工具与文件夹（返回分离的 apps / folders 与完整 items，支持 --parent / --all / --type / --search）',
    flags: z.object({
      all: z.boolean().default(false).describe('递归扫描指定目录或全部文件夹内的应用与工具'),
      parent: z.string().optional().describe('只看指定文件夹下（支持路径如 "生产使用"、folderId 或 "/"）'),
      search: z.string().optional().describe('名称子串搜索'),
      type: z.enum(ALL_APP_LIST_TYPES).optional().describe('按类型过滤（工作流工具用 plugin，MCP 用 toolSet，HTTP 用 httpToolSet）'),
      limit: z.number().default(50).describe('最大返回条数'),
    }),
    examples: [
      'fastgpt wf ls',
      'fastgpt wf ls --parent 生产使用',
      'fastgpt wf ls --type plugin --all',
      'fastgpt wf ls --all --search 合同',
    ],
    async run({ flags, global }) {
      const acc = resolveAccount(global.account);
      const client = new FastGPTClient(acc.home);
      type AppRow = { _id: string; name: string; type: string; intro?: string; avatar?: string; parentId?: string | null };
      const queryTypes: string[] = flags.type
        ? flags.all && !APP_FOLDER_TYPES.has(flags.type)
          ? ['folder', 'toolFolder', flags.type]
          : [flags.type]
        : [...ALL_APP_LIST_TYPES];

      const fetchLevel = async (parentId: string | null, searchKey?: string): Promise<AppRow[]> => {
        const allRows: AppRow[] = [];
        const pageSize = 100;
        for (let offset = 0; offset < 2000; offset += pageSize) {
          const raw = await client.post<AppRow[] | { list?: AppRow[]; total?: number }>('/api/core/app/listV2', {
            parentId,
            type: queryTypes,
            pageSize,
            offset,
            ...(searchKey ? { searchKey } : {}),
          });
          const batch = Array.isArray(raw) ? raw : raw?.list ?? [];
          allRows.push(...batch);
          if (batch.length < pageSize) break;
          if (!Array.isArray(raw) && typeof raw?.total === 'number' && allRows.length >= raw.total) break;
        }
        return allRows;
      };

      const startFolder = flags.parent !== undefined ? await resolveAppFolderTarget(client, flags.parent) : null;
      const startParentId = startFolder?.id ?? null;
      const startPrefix = startFolder?.id ? startFolder.path : '';

      const collected: Array<{ id: string; name: string; type: string; intro?: string; parentId: string | null; path: string }> = [];

      if (!flags.all) {
        const list = await fetchLevel(startParentId, flags.search);
        for (const a of list) {
          if (flags.type && a.type !== flags.type) continue;
          const fullPath = startPrefix ? `${startPrefix}/${a.name}` : a.name;
          collected.push({
            id: a._id,
            name: a.name,
            type: a.type,
            ...(a.intro ? { intro: a.intro } : {}),
            parentId: a.parentId ?? null,
            path: fullPath,
          });
        }
      } else {
        // 关键修复 N2：BFS 真正递归扫描所有 folder / toolFolder 内的应用与工具
        const queue: Array<{ parentId: string | null; prefix: string }> = [{ parentId: startParentId, prefix: startPrefix }];
        const visited = new Set<string>();
        while (queue.length > 0) {
          const cur = queue.shift()!;
          const rows = await fetchLevel(cur.parentId);
          for (const a of rows) {
            if (visited.has(a._id)) continue;
            visited.add(a._id);
            const fullPath = cur.prefix ? `${cur.prefix}/${a.name}` : a.name;
            if (APP_FOLDER_TYPES.has(a.type)) {
              queue.push({ parentId: a._id, prefix: fullPath });
            }
            if (flags.type && a.type !== flags.type) continue;
            if (flags.search && !fullPath.toLowerCase().includes(flags.search.toLowerCase())) continue;
            collected.push({
              id: a._id,
              name: a.name,
              type: a.type,
              ...(a.intro ? { intro: a.intro } : {}),
              parentId: a.parentId ?? null,
              path: fullPath,
            });
          }
        }
      }

      // A41：清晰分离 apps（非文件夹）与 folders（文件夹），并保留完整混合列表 items
      const allApps = collected.filter((x) => !APP_FOLDER_TYPES.has(x.type));
      const allFolders = collected.filter((x) => APP_FOLDER_TYPES.has(x.type));
      const appsSliced = allApps.slice(0, flags.limit);
      const foldersSliced = allFolders.slice(0, flags.limit);
      const itemsSliced = collected.slice(0, flags.limit);
      return {
        ok: true,
        ...(startFolder ? { parent: startFolder.path } : {}),
        total: collected.length,
        appCount: allApps.length,
        folderCount: allFolders.length,
        hasMore: collected.length > itemsSliced.length,
        apps: appsSliced,
        folders: foldersSliced,
        items: itemsSliced,
      };
    },
  });

  defineCommand({
    name: 'wf mkdir',
    domain: 'wf',
    summary: '新建应用文件夹或工具文件夹（自动使用官方图标，支持 --parent 嵌套创建）',
    mutating: true,
    positionals: [{ name: 'name', required: true, desc: '文件夹名称' }],
    flags: z.object({
      type: z.enum(['folder', 'toolFolder']).default('folder').describe('文件夹类型：folder（普通应用）或 toolFolder（工具/插件）'),
      parent: z.string().optional().describe('父文件夹（支持路径、folderId 或 "/"）'),
      intro: z.string().optional().describe('文件夹简介'),
      avatar: z.string().optional().describe('图标路径（默认 /imgs/files/folder.svg）'),
    }),
    examples: [
      'fastgpt wf mkdir 生产使用',
      'fastgpt wf mkdir 生产使用-工具 --type toolFolder',
      'fastgpt wf mkdir 合同审查 --parent 生产使用',
    ],
    async run({ args, flags, global }) {
      const name = String(args.name ?? '').trim();
      if (!name) {
        throw cliError('missing_argument', { message: '文件夹名称不能为空' });
      }
      const acc = resolveAccount(global.account);
      const client = new FastGPTClient(acc.home);

      let resolvedParent: ResolvedFolder | null = null;
      if (flags.parent !== undefined) {
        resolvedParent = await resolveAppFolderTarget(client, flags.parent, {
          itemType: flags.type,
          itemLabel: name,
        });
      }

      const avatar = flags.avatar || FOLDER_DEFAULT_AVATAR;
      const parentId = resolvedParent?.id ?? null;
      const id = await client.post<string>(
        '/api/core/app/create',
        {
          name,
          type: flags.type,
          avatar,
          parentId,
          ...(flags.intro ? { intro: flags.intro } : {}),
        },
        { retries: 0 },
      );

      const fullPath = resolvedParent?.id ? `${resolvedParent.path}/${name}` : name;
      return {
        ok: true,
        id,
        appId: id,
        name,
        type: flags.type,
        avatar,
        parentId,
        path: fullPath,
      };
    },
  });

  defineCommand({
    name: 'wf mv',
    domain: 'wf',
    summary: '移动单个或批量应用/工具/文件夹到目标目录（支持路径、folderId、"/" 根目录，前置拦截类型错配）',
    mutating: true,
    positionals: [
      { name: 'appId', required: false, desc: '单个应用或文件夹 ID（批量移动时可省略，改用 --ids 或 --ids-file）' },
    ],
    flags: z.object({
      to: z.string().describe('目标文件夹（支持路径如 "生产使用"、folderId，或 "/" 移回根目录）'),
      ids: z.string().optional().describe('批量移动的 ID 列表（逗号或空白分隔）'),
      'ids-file': z.string().optional().describe('从文件读取待移动 ID 列表（每行一个）'),
      'dry-run': z.boolean().default(false).describe('仅校验并预览移动计划，不落库'),
    }),
    examples: [
      'fastgpt wf mv 67... --to 生产使用',
      'fastgpt wf mv --ids id1,id2,id3 --to 生产使用-工具',
      'fastgpt wf mv 67... --to /',
    ],
    async run({ args, flags, global }) {
      const targetIds = collectTargetIds({
        single: args.appId ? String(args.appId) : undefined,
        ids: flags.ids,
        idsFile: flags['ids-file'],
      });
      if (targetIds.length === 0) {
        throw cliError('missing_argument', {
          message: '请传入待移动的应用/文件夹 ID，或使用 --ids / --ids-file',
          hint: '示例：fastgpt wf mv <appId> --to 生产使用',
        });
      }

      const acc = resolveAccount(global.account);
      const client = new FastGPTClient(acc.home);
      const all = await listAllAppsWithPaths(client);
      const byId = new Map(all.map((a) => [a.id, a]));
      const dest = await resolveAppFolderTarget(client, flags.to, { preloaded: all });

      // 全量前置校验：存在性、防自嵌套成环、普通/工具文件夹类型匹配
      const items = targetIds.map((id) => {
        const entry = byId.get(id);
        if (!entry) {
          throw cliError('app_not_found', {
            message: `未找到应用或文件夹 ID："${id}"`,
            hint: '运行 fastgpt wf ls --all 查看已有应用与文件夹 ID',
            nextCommand: 'fastgpt wf ls --all',
          });
        }
        if (APP_FOLDER_TYPES.has(entry.type)) {
          assertNoFolderCycle(entry.id, dest.id, byId);
        }
        assertAppFolderCompatibility(entry.type, dest, entry.name);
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
        await client.put(`/api/core/app/update?appId=${encodeURIComponent(item.id)}`, {
          parentId: dest.id,
        });
      }

      // 移动后回读最新目录树，确认实际落位路径
      const after = await listAllAppsWithPaths(client);
      const afterById = new Map(after.map((a) => [a.id, a]));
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
    name: 'wf get',
    domain: 'wf',
    summary: '读取线上应用工作流结构（标注 source=draft|publish，自动检测草稿与发布态分裂，默认去 UI 坐标噪声省 55% token）',
    positionals: [{ name: 'appId', required: true, desc: '应用 appId' }],
    flags: z.object({
      raw: z.boolean().default(false).describe('保留完整原始字段（含 position / avatar）'),
      source: z.enum(['draft', 'publish']).default('draft').describe('A49/A56：读取源 draft（编辑态 app/detail，默认）| publish（最新发布态 version/latest）'),
      out: z.string().optional().describe('同时写入本地 JSON 文件'),
    }),
    examples: ['fastgpt wf get 67...', 'fastgpt wf get 67... --source publish', 'fastgpt wf get 67... --raw --out backup.json'],
    async run({ args, flags, global }) {
      const acc = resolveAccount(global.account);
      const client = new FastGPTClient(acc.home);
      const appId = String(args.appId);
      const [detail, latest] = await Promise.all([
        client.get<AppDetailResp>(`/api/core/app/detail?appId=${encodeURIComponent(appId)}`),
        fetchLatestPublishedVersion(client, appId),
      ]);

      if (flags.source === 'publish' && !latest) {
        throw cliError('api_error', {
          message: `应用 ${appId} 尚未发布正式版本（version/latest 为空），无法按 --source publish 读取`,
          hint: `可改用默认 --source draft 读取编辑态草稿，或先执行 fastgpt wf ver publish ${appId}`,
          nextCommand: `fastgpt wf get ${appId} --source draft`,
        });
      }

      const draftNodes = nodesOfDetail(detail);
      const draftEdges = detail?.edges ?? [];
      const draftChatConfig = detail?.chatConfig ?? {};

      const selectedNodes = flags.source === 'publish' ? nodesOfDetail(latest) : draftNodes;
      const selectedEdges = flags.source === 'publish' ? (latest?.edges ?? []) : draftEdges;
      const selectedChatConfig = flags.source === 'publish' ? (latest?.chatConfig ?? {}) : draftChatConfig;

      // A56：同步比对草稿 (app/detail) 与发布态 (version/latest)，发现分裂显式告警
      const divergence = latest
        ? detectDraftPublishDivergence(
            { nodes: draftNodes, edges: draftEdges, chatConfig: draftChatConfig },
            { nodes: nodesOfDetail(latest), edges: latest.edges ?? [], chatConfig: latest.chatConfig },
          )
        : null;

      const exportablePayload = {
        ok: true,
        appId: detail?._id ?? appId,
        source: flags.source,
        name: detail?.name,
        type: detail?.type,
        ...(detail?.intro ? { intro: detail.intro } : {}),
        ...(latest?.versionId ? { publishedVersionId: latest.versionId } : detail?.publishedVersionId ? { publishedVersionId: detail.publishedVersionId } : {}),
        ...(latest?.versionName ? { latestVersionName: latest.versionName } : {}),
        nodes: flags.raw ? selectedNodes : stripUiNoise(selectedNodes),
        edges: selectedEdges,
        chatConfig: selectedChatConfig,
        ...(selectedChatConfig && (selectedChatConfig as Record<string, unknown>).scheduledTriggerConfig
          ? { scheduledTriggerConfig: (selectedChatConfig as Record<string, unknown>).scheduledTriggerConfig }
          : {}),
      };
      if (flags.out) {
        fs.writeFileSync(flags.out, JSON.stringify(exportablePayload, null, 2));
      }
      return {
        ...exportablePayload,
        ...(divergence
          ? {
              draftPublishDiverged: divergence.diverged,
              ...(divergence.diverged
                ? {
                    warningCode: 'draft_publish_diverged',
                    warning:
                      '编辑态草稿 (app/detail) 与最新正式发布态 (version/latest) 不一致，画布调试与线上 OpenAPI 执行可能跑在不同版本',
                    divergence,
                  }
                : {}),
            }
          : {}),
      };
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

  // ===== 工具管理与三类工具统一单测：wf tool =====
  defineCommand({
    name: 'wf tool',
    domain: 'wf',
    summary: '管理工作流工具 / MCP 工具集 / HTTP 工具集，并支持三类工具统一单测（ls | inspect | create-mcp | create-http | test）',
    positionals: [
      { name: 'action', required: true, desc: 'ls | inspect | create-mcp | create-http | test' },
      { name: 'target', required: false, desc: '工具集或工具 ID（支持 <appId>、<appId>/<tool>、mcp-<appId>/<tool>、http-<appId>/<tool>）' },
    ],
    flags: z.object({
      app: z.string().optional().describe('更新已有 MCP/HTTP 工具集时传入 appId'),
      name: z.string().optional().describe('新建或更新工具集名称'),
      intro: z.string().optional().describe('工具集功能简介'),
      parent: z.string().optional().describe('归属父工具文件夹（支持路径如 "生产使用-工具"、folderId 或 "/"）'),
      'parent-folder': z.string().optional().describe('--parent 别名'),
      type: z.enum(['plugin', 'toolSet', 'httpToolSet']).optional().describe('ls 时按类型筛选'),
      search: z.string().optional().describe('ls 时按名称关键词筛选'),
      all: z.boolean().default(false).describe('ls 时递归扫描所有工具文件夹'),
      limit: z.number().default(50).describe('ls 最大返回条数'),
      url: z.string().optional().describe('MCP Server URL（create-mcp）或 HTTP baseUrl（create-http）'),
      header: z.array(z.string()).optional().describe('鉴权请求头 Key=Value，可重复传（如 Authorization=Bearer xxx）'),
      'tools-file': z.string().optional().describe('create-mcp 离线传入 toolList JSON 文件（跳过远程 getTools）'),
      file: z.string().optional().describe('create-http 读取手工定义的工具集 JSON 配置文件'),
      'schema-url': z.string().optional().describe('create-http 从 OpenAPI URL 批量导入'),
      'schema-file': z.string().optional().describe('create-http 从本地 OpenAPI JSON 批量导入'),
      'custom-headers': z.string().optional().describe('create-http 附加自定义请求头 JSON 字符串'),
      'tool-name': z.string().optional().describe('create-http 单工具快捷创建/更新的工具名'),
      method: z.string().optional().describe('create-http 单工具 HTTP 方法（默认 get）'),
      path: z.string().optional().describe('create-http 单工具请求路径（如 /api/calc）'),
      desc: z.string().optional().describe('create-http 单工具功能说明'),
      param: z
        .array(z.string())
        .optional()
        .describe('create-http 单工具参数，格式 key[:valueType[:required[:desc]]]，可重复传'),
      tool: z.string().optional().describe('test 时指定 MCP/HTTP 子工具名（单工具集可省略）'),
      params: z.string().optional().describe('test 时的 JSON 入参对象（兼容 --vars）'),
      vars: z.string().optional().describe('test 入参别名，同 --params'),
      key: z.string().optional().describe('test 工作流工具时显式指定 OpenAPI Key'),
      timeout: z.number().default(120).describe('test 超时秒数（默认 120s）'),
    }),
    examples: [
      'fastgpt wf tool ls --all',
      'fastgpt wf tool inspect <appId>',
      'fastgpt wf tool create-mcp --name 高德 --url https://.../mcp',
      'fastgpt wf tool create-http --name 业务接口 --file http-tools.json',
      'fastgpt wf tool test <pluginId> --params \'{"a":7,"b":6}\'',
      'fastgpt wf tool test mcp-<mcpId>/<toolName> --params \'{"city":"苏州"}\'',
      'fastgpt wf tool test http-<httpId>/<toolName> --params \'{"x":3,"y":4}\'',
    ],
    async run({ args, flags, global }) {
      const acc = resolveAccount(global.account);
      const client = new FastGPTClient(acc.home);
      const action = String(args.action);

      // 1. 列出全部自定义工具（工作流工具 + MCP 工具集 + HTTP 工具集）
      if (action === 'ls' || action === 'list') {
        const TOOL_TYPES = ['plugin', 'toolSet', 'httpToolSet'] as const;
        type Row = { _id: string; name: string; type: string; intro?: string; parentId?: string | null };
        const wantTypes: string[] = flags.type ? [flags.type] : [...TOOL_TYPES];
        const queryTypes: string[] = flags.all ? ['folder', 'toolFolder', ...wantTypes] : wantTypes;
        const fetchLevel = async (parentId: string | null, searchKey?: string): Promise<Row[]> => {
          const allRows: Row[] = [];
          const pageSize = 100;
          for (let offset = 0; offset < 1000; offset += pageSize) {
            const raw = await client.post<Row[] | { list?: Row[]; total?: number }>('/api/core/app/listV2', {
              parentId,
              type: queryTypes,
              pageSize,
              offset,
              ...(searchKey ? { searchKey } : {}),
            });
            const batch = Array.isArray(raw) ? raw : raw?.list ?? [];
            allRows.push(...batch);
            if (batch.length < pageSize) break;
            if (!Array.isArray(raw) && typeof raw?.total === 'number' && allRows.length >= raw.total) break;
          }
          return allRows;
        };
        const toKind = (t: string) => (t === 'plugin' ? 'workflow' : t === 'toolSet' ? 'mcp' : t === 'httpToolSet' ? 'http' : t);
        const collected: Array<{ id: string; name: string; kind: string; type: string; intro?: string; path: string }> = [];
        if (!flags.all) {
          for (const a of await fetchLevel(null, flags.search)) {
            if (!wantTypes.includes(a.type)) continue;
            collected.push({
              id: a._id,
              name: a.name,
              kind: toKind(a.type),
              type: a.type,
              ...(a.intro ? { intro: a.intro } : {}),
              path: a.name,
            });
          }
        } else {
          const queue: Array<{ parentId: string | null; prefix: string }> = [{ parentId: null, prefix: '' }];
          const visited = new Set<string>();
          while (queue.length > 0) {
            const cur = queue.shift()!;
            for (const a of await fetchLevel(cur.parentId)) {
              if (visited.has(a._id)) continue;
              visited.add(a._id);
              const fullPath = cur.prefix ? `${cur.prefix}/${a.name}` : a.name;
              if (a.type === 'folder' || a.type === 'toolFolder') {
                queue.push({ parentId: a._id, prefix: fullPath });
              }
              if (!wantTypes.includes(a.type)) continue;
              if (flags.search && !fullPath.toLowerCase().includes(flags.search.toLowerCase())) continue;
              collected.push({
                id: a._id,
                name: a.name,
                kind: toKind(a.type),
                type: a.type,
                ...(a.intro ? { intro: a.intro } : {}),
                path: fullPath,
              });
            }
          }
        }
        const sliced = collected.slice(0, flags.limit);
        return { ok: true, total: collected.length, hasMore: collected.length > sliced.length, tools: sliced };
      }

      // 2. 查看工具/工具集契约与挂载片段
      if (action === 'inspect' || action === 'get' || action === 'children') {
        const rawTarget = String(args.target ?? flags.app ?? '').trim();
        if (!rawTarget) {
          throw cliError('missing_argument', { message: '用法：fastgpt wf tool inspect <appId>' });
        }
        const ref = parseToolRef(rawTarget);
        const detail = await client.get<ToolAppDetail>(`/api/core/app/detail?appId=${encodeURIComponent(ref.appId)}`);
        const meta = extractToolSetMeta(detail);
        if (meta.kind === 'workflow') {
          return {
            ok: true,
            appId: meta.appId,
            name: meta.name,
            intro: meta.intro,
            kind: 'workflow',
            appType: meta.appType,
            params: meta.params ?? [],
            outputs: meta.outputs ?? [],
            mountDsl: {
              id: `n_${meta.name.replace(/[^\w]/g, '_') || 'plugin'}`,
              type: 'pluginModule',
              name: meta.name,
              intro: meta.intro || meta.name,
              appId: meta.appId,
              params: (meta.params ?? []).map((p) => ({
                key: p.key,
                valueType: p.valueType,
                required: p.required,
                desc: p.label || p.description || p.key,
              })),
              outputs: (meta.outputs ?? []).length
                ? meta.outputs
                : [{ key: 'result', valueType: 'string', label: '结果' }],
            },
            testCommand: `fastgpt wf tool test ${meta.appId} --params '${JSON.stringify(
              Object.fromEntries((meta.params ?? []).map((p) => [p.key, p.valueType === 'number' ? 1 : 'test'])),
            )}'`,
          };
        }
        if (meta.kind === 'mcp' || meta.kind === 'http') {
          const allTools = meta.tools ?? [];
          const filtered = ref.toolName ? allTools.filter((t) => t.name === ref.toolName) : allTools;
          return {
            ok: true,
            appId: meta.appId,
            name: meta.name,
            intro: meta.intro,
            kind: meta.kind,
            appType: meta.appType,
            ...(meta.url !== undefined ? { url: meta.url } : {}),
            ...(meta.baseUrl !== undefined ? { baseUrl: meta.baseUrl } : {}),
            ...(meta.createType ? { createType: meta.createType } : {}),
            hasHeaderSecret: Boolean(meta.hasHeaderSecret),
            toolCount: filtered.length,
            tools: filtered.map(({ rawTool: _r, ...rest }) => rest),
            mountSetDsl: { id: `n_${meta.kind}_set`, type: 'toolSet', name: meta.name, appId: meta.appId },
            ...(filtered[0]
              ? {
                  mountSingleDsl: {
                    id: `n_${filtered[0].name.replace(/[^\w]/g, '_')}`,
                    type: 'tool',
                    name: filtered[0].name,
                    appId: filtered[0].toolId,
                  },
                  testCommand: `fastgpt wf tool test ${filtered[0].toolId} --params '${JSON.stringify(
                    Object.fromEntries(filtered[0].required.map((k) => [k, 'test'])),
                  )}'`,
                }
              : {}),
          };
        }
        return {
          ok: true,
          appId: meta.appId,
          name: meta.name,
          kind: 'other',
          appType: meta.appType,
          hint: '该应用不是工作流工具（plugin）、MCP 工具集（toolSet）或 HTTP 工具集（httpToolSet）',
        };
      }

      // 3. 创建或更新 MCP 工具集
      if (action === 'create-mcp' || action === 'update-mcp' || action === 'sync-mcp') {
        const headerSecret = parseHeaderSecretFlags(flags.header);
        const targetAppId = flags.app ?? (args.target ? parseToolRef(String(args.target)).appId : undefined);
        const parentSpec = flags.parent ?? flags['parent-folder'];
        const resolvedParent =
          parentSpec !== undefined
            ? await resolveAppFolderTarget(client, parentSpec, {
                itemType: 'toolSet',
                itemLabel: flags.name || targetAppId || 'MCP 工具集',
              })
            : undefined;
        const res = await upsertMcpToolSet(client, {
          appId: targetAppId,
          name: flags.name,
          intro: flags.intro,
          parentId: resolvedParent?.id,
          url: flags.url,
          headerSecret,
          toolsFile: flags['tools-file'],
        });
        if (targetAppId && resolvedParent !== undefined) {
          await client
            .put(`/api/core/app/update?appId=${encodeURIComponent(res.appId)}`, { parentId: resolvedParent.id })
            .catch(() => {});
        }
        return {
          ok: true,
          kind: 'mcp',
          ...res,
          ...(resolvedParent !== undefined ? { parentId: resolvedParent.id, parentPath: resolvedParent.path } : {}),
          next: res.tools[0]
            ? `fastgpt wf tool test ${res.tools[0].toolId} --params '{}'`
            : `fastgpt wf tool inspect ${res.appId}`,
        };
      }

      // 4. 创建或更新 HTTP 工具集
      if (action === 'create-http' || action === 'update-http') {
        const headerSecret = parseHeaderSecretFlags(flags.header);
        const targetAppId = flags.app ?? (args.target ? parseToolRef(String(args.target)).appId : undefined);
        const parentSpec = flags.parent ?? flags['parent-folder'];
        const resolvedParent =
          parentSpec !== undefined
            ? await resolveAppFolderTarget(client, parentSpec, {
                itemType: 'httpToolSet',
                itemLabel: flags.name || targetAppId || 'HTTP 工具集',
              })
            : undefined;
        let singleTool;
        if (flags['tool-name'] || flags.path) {
          const parsedParams: HttpToolParamSpec[] = (flags.param ?? []).map((raw) => {
            const parts = raw.split(':');
            const key = (parts[0] ?? '').trim();
            if (!key) throw cliError('bad_usage', { message: `无效的 --param：${raw}` });
            const valueType = (parts[1] ?? 'string').trim() || 'string';
            const reqStr = (parts[2] ?? 'true').trim().toLowerCase();
            const required = reqStr !== 'false' && reqStr !== '0' && reqStr !== 'optional';
            const desc = parts.slice(3).join(':').trim() || key;
            return { key, valueType, required, desc };
          });
          singleTool = {
            name: flags['tool-name'] || String(flags.path || 'tool').replace(/[^a-zA-Z0-9_]+/g, '_').replace(/^_|_$/g, '') || 'http_tool',
            description: flags.desc || flags['tool-name'] || flags.path || 'HTTP 工具',
            path: flags.path || '/',
            method: flags.method || 'get',
            params: parsedParams,
          };
        }
        const res = await upsertHttpToolSet(client, {
          appId: targetAppId,
          name: flags.name,
          intro: flags.intro,
          parentId: resolvedParent?.id,
          baseUrl: flags.url,
          headerSecret,
          customHeaders: flags['custom-headers'],
          schemaUrl: flags['schema-url'],
          schemaFile: flags['schema-file'],
          specFile: flags.file,
          singleTool,
        });
        if (targetAppId && resolvedParent !== undefined) {
          await client
            .put(`/api/core/app/update?appId=${encodeURIComponent(res.appId)}`, { parentId: resolvedParent.id })
            .catch(() => {});
        }
        return {
          ok: true,
          kind: 'http',
          ...res,
          ...(resolvedParent !== undefined ? { parentId: resolvedParent.id, parentPath: resolvedParent.path } : {}),
          next: res.tools[0]
            ? `fastgpt wf tool test ${res.tools[0].toolId} --params '{}'`
            : `fastgpt wf tool inspect ${res.appId}`,
        };
      }

      // 5. 三类工具统一单测（工作流 plugin / MCP toolSet / HTTP httpToolSet）
      if (action === 'test' || action === 'run') {
        const rawTarget = String(args.target ?? flags.app ?? '').trim();
        if (!rawTarget) {
          throw cliError('missing_argument', {
            message: '用法：fastgpt wf tool test <appId|mcp-id/tool|http-id/tool> [--tool <name>] [--params \'{"k":"v"}\']',
          });
        }
        const ref = parseToolRef(rawTarget);
        const testParams = parseJsonVars(flags.params ?? flags.vars) ?? {};
        const detail = await client.get<ToolAppDetail>(`/api/core/app/detail?appId=${encodeURIComponent(ref.appId)}`);
        const meta = extractToolSetMeta(detail);
        const t0 = Date.now();

        if (meta.kind === 'workflow') {
          const reqKeys = (meta.params ?? []).filter((p) => p.required).map((p) => p.key);
          validateToolTestParams(meta.name || meta.appId, reqKeys, testParams);
          const res = await executeAppOnce({
            client,
            accountHome: acc.home,
            accountName: acc.name,
            appId: meta.appId,
            question: '',
            variables: testParams,
            key: flags.key,
            expectPlugin: true,
            timeoutSec: flags.timeout,
          });
          if (!res.ok) {
            throw cliError('workflow_validate_failed', {
              message: `工作流工具「${meta.name}」单测失败：${res.hint || (res.failedNodes?.[0] ? `${res.failedNodes[0].name}: ${res.failedNodes[0].error}` : '返回为空')}`,
              details: {
                kind: 'workflow',
                appId: meta.appId,
                chatId: res.chatId,
                ...(res.failedNodes?.length ? { failedNodes: res.failedNodes } : {}),
                ...(res.logCheck ? { logCheck: res.logCheck } : {}),
                ...(res.uiCheck ? { uiCheck: res.uiCheck } : {}),
              },
              nextCommand: res.next_command ?? `fastgpt run trace ${meta.appId} ${res.chatId}`,
            });
          }
          return {
            ok: true,
            kind: 'workflow',
            appId: meta.appId,
            name: meta.name,
            chatId: res.chatId,
            elapsedMs: res.elapsedMs,
            output: res.pluginOutput ?? res.answer,
            ...(res.pluginOutput ? { pluginOutput: res.pluginOutput } : {}),
          };
        }

        if (meta.kind === 'mcp') {
          const tools = meta.tools ?? [];
          const toolName = flags.tool ?? ref.toolName ?? (tools.length === 1 ? tools[0]!.name : undefined);
          if (!toolName) {
            throw cliError('missing_argument', {
              message: `MCP 工具集「${meta.name}」包含 ${tools.length} 个子工具，请通过 --tool <name> 或 ${meta.appId}/<name> 指定要单测的工具`,
              details: { availableTools: tools.map((t) => t.name) },
              nextCommand: `fastgpt wf tool inspect ${meta.appId}`,
            });
          }
          const matched = tools.find((t) => t.name === toolName);
          if (!matched) {
            throw cliError('bad_usage', {
              message: `MCP 工具集「${meta.name}」中不存在工具 "${toolName}"`,
              details: { availableTools: tools.map((t) => t.name) },
              nextCommand: `fastgpt wf tool inspect ${meta.appId}`,
            });
          }
          validateToolTestParams(toolName, matched.required, testParams);
          const output = await client.post<unknown>(
            '/api/core/app/mcpTools/runTool',
            {
              url: meta.url,
              headerSecret: meta.headerSecret ?? {},
              toolName,
              params: testParams,
            },
            { timeoutMs: flags.timeout * 1000, retries: 0 },
          );
          return {
            ok: true,
            kind: 'mcp',
            appId: meta.appId,
            name: meta.name,
            toolName,
            toolId: matched.toolId,
            elapsedMs: Date.now() - t0,
            output,
          };
        }

        if (meta.kind === 'http') {
          const tools = meta.tools ?? [];
          const toolName = flags.tool ?? ref.toolName ?? (tools.length === 1 ? tools[0]!.name : undefined);
          if (!toolName) {
            throw cliError('missing_argument', {
              message: `HTTP 工具集「${meta.name}」包含 ${tools.length} 个子工具，请通过 --tool <name> 或 ${meta.appId}/<name> 指定要单测的工具`,
              details: { availableTools: tools.map((t) => t.name) },
              nextCommand: `fastgpt wf tool inspect ${meta.appId}`,
            });
          }
          const matched = tools.find((t) => t.name === toolName);
          if (!matched) {
            throw cliError('bad_usage', {
              message: `HTTP 工具集「${meta.name}」中不存在工具 "${toolName}"`,
              details: { availableTools: tools.map((t) => t.name) },
              nextCommand: `fastgpt wf tool inspect ${meta.appId}`,
            });
          }
          validateToolTestParams(toolName, matched.required, testParams);
          const rawItem = (matched.rawTool ?? {}) as Record<string, unknown>;
          let parsedCustomHeaders: Record<string, string> = {};
          if (meta.customHeaders && typeof meta.customHeaders === 'string') {
            try {
              const obj = JSON.parse(meta.customHeaders);
              if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
                parsedCustomHeaders = obj as Record<string, string>;
              }
            } catch {
              /* ignore malformed customHeaders */
            }
          } else if (meta.customHeaders && typeof meta.customHeaders === 'object') {
            parsedCustomHeaders = meta.customHeaders as Record<string, string>;
          }
          const output = await client.post<unknown>(
            '/api/core/app/httpTools/runTool',
            {
              apiSchemaStr: meta.apiSchemaStr ?? '',
              baseUrl: meta.baseUrl ?? '',
              params: testParams,
              headerSecret: (rawItem.headerSecret as Record<string, unknown> | undefined) ?? meta.headerSecret ?? {},
              toolPath: matched.path ?? '',
              method: matched.method ?? 'get',
              customHeaders: parsedCustomHeaders,
              ...(rawItem.staticParams ? { staticParams: rawItem.staticParams } : {}),
              ...(rawItem.staticHeaders ? { staticHeaders: rawItem.staticHeaders } : {}),
              ...(rawItem.staticBody ? { staticBody: rawItem.staticBody } : {}),
            },
            { timeoutMs: flags.timeout * 1000, retries: 0 },
          );
          return {
            ok: true,
            kind: 'http',
            appId: meta.appId,
            name: meta.name,
            toolName,
            toolId: matched.toolId,
            method: matched.method,
            path: matched.path,
            elapsedMs: Date.now() - t0,
            output,
          };
        }

        throw cliError('bad_usage', {
          message: `应用 ${meta.appId}（${meta.name}）类型为 "${meta.appType}"，不支持作为工具单测`,
          hint: 'wf tool test 支持 plugin（工作流工具）、toolSet（MCP 工具集）、httpToolSet（HTTP 工具集）；普通工作流请用 fastgpt wf test',
          nextCommand: `fastgpt wf test ${meta.appId}`,
        });
      }

      throw cliError('bad_usage', {
        message: `未知操作：wf tool ${action}`,
        hint: '可用操作：ls | inspect | create-mcp | create-http | test',
        nextCommand: 'fastgpt describe wf tool',
      });
    },
  });

  // ===== A57：免登录分享链接（outLink）管理：wf share =====
  defineCommand({
    name: 'wf share',
    domain: 'wf',
    summary: '管理应用免登录分享链接（ls | create | update | rm，自动规范化 hookUrl 与匿名风险告警）',
    mutating: true,
    positionals: [
      { name: 'action', required: true, desc: 'ls | create | update | rm' },
      { name: 'target', required: true, desc: 'ls/create 时为 appId；update/rm 时为 shareId 或记录 _id' },
    ],
    flags: z.object({
      app: z.string().optional().describe('update/rm 时可选指定 appId 加速定位'),
      name: z.string().optional().describe('分享链接名称（create 默认"免登录分享"）'),
      'hook-url': z.string().optional().describe('身份校验回调地址（自动 trim 并去除末尾 /；update 传空串可清空）'),
      'allow-anonymous': z.string().optional().describe('是否允许免登录匿名访问（true|false，create 默认 true）'),
      qpm: z.number().optional().describe('每分钟请求上限 QPM（create 默认 100）'),
      'show-cite': z.string().optional().describe('是否展示知识库引用（true|false，create 默认 true）'),
      confirm: z.boolean().default(false).describe('rm 删除确认开关'),
    }),
    examples: [
      'fastgpt wf share ls <appId>',
      'fastgpt wf share create <appId> --name "企微接入" --hook-url https://auth.example.com --allow-anonymous true',
      'fastgpt wf share update <shareId> --hook-url https://auth.example.com --allow-anonymous true',
      'fastgpt wf share rm <shareId> --confirm',
    ],
    async run({ args, flags, global }) {
      const acc = resolveAccount(global.account);
      const client = new FastGPTClient(acc.home);
      const base = client.requireBase();
      const action = String(args.action);
      const target = String(args.target).trim();

      if (action === 'ls' || action === 'list') {
        const list = await listAppShares(client, target);
        return {
          ok: true,
          appId: target,
          count: list.length,
          shares: list.map((s) => ({
            id: s._id,
            shareId: s.shareId,
            name: s.name,
            url: buildShareUrl(base, s.shareId),
            allowAnonymous: s.allowAnonymous ?? true,
            hookUrl: s.limit?.hookUrl ?? '',
            qpm: s.limit?.QPM ?? 100,
            showCite: s.showCite ?? true,
            usagePoints: s.usagePoints ?? 0,
            ...(s.lastTime ? { lastTime: s.lastTime } : {}),
          })),
        };
      }

      if (action === 'create') {
        const name = (flags.name || '免登录分享').trim();
        const allowAnonymous = parseOptionalBool(flags['allow-anonymous']) ?? true;
        const showCite = parseOptionalBool(flags['show-cite']) ?? true;
        const hookUrl = flags['hook-url'] !== undefined ? normalizeHookUrl(flags['hook-url']) : '';
        const qpm = flags.qpm ?? 100;
        const warning = warnIfHookBlocksAnonymous(hookUrl, allowAnonymous);

        const shareId = await client.post<string>(
          '/api/support/outLink/create',
          {
            appId: target,
            type: 'share',
            name,
            allowAnonymous,
            showCite,
            showRunningStatus: true,
            showFullText: true,
            canDownloadSource: true,
            showWholeResponse: true,
            limit: {
              QPM: qpm,
              maxUsagePoints: -1,
              hookUrl,
            },
          },
          { retries: 0 },
        );

        return {
          ok: true,
          appId: target,
          shareId,
          url: buildShareUrl(base, shareId),
          name,
          allowAnonymous,
          hookUrl,
          qpm,
          ...(warning ? { warning } : {}),
          next: `fastgpt run --share ${shareId} -q "你好"`,
        };
      }

      if (action === 'update') {
        const cur = await resolveShareRecord(client, target, flags.app);
        const nextName = flags.name !== undefined ? flags.name.trim() : cur.name;
        const nextAllowAnon =
          flags['allow-anonymous'] !== undefined
            ? (parseOptionalBool(flags['allow-anonymous']) ?? true)
            : (cur.allowAnonymous ?? true);
        const nextShowCite =
          flags['show-cite'] !== undefined ? (parseOptionalBool(flags['show-cite']) ?? true) : (cur.showCite ?? true);
        const nextHookUrl =
          flags['hook-url'] !== undefined ? normalizeHookUrl(flags['hook-url']) : (cur.limit?.hookUrl ?? '');
        const nextQpm = flags.qpm ?? cur.limit?.QPM ?? 100;
        const warning = warnIfHookBlocksAnonymous(nextHookUrl, nextAllowAnon);

        await client.put('/api/support/outLink/update', {
          _id: cur._id,
          name: nextName,
          allowAnonymous: nextAllowAnon,
          showCite: nextShowCite,
          showRunningStatus: cur.showRunningStatus ?? true,
          showFullText: cur.showFullText ?? true,
          canDownloadSource: cur.canDownloadSource ?? true,
          showWholeResponse: cur.showWholeResponse ?? true,
          limit: {
            ...(cur.limit ?? {}),
            QPM: nextQpm,
            maxUsagePoints: cur.limit?.maxUsagePoints ?? -1,
            hookUrl: nextHookUrl,
          },
        });

        return {
          ok: true,
          id: cur._id,
          appId: cur.appId,
          shareId: cur.shareId,
          url: buildShareUrl(base, cur.shareId),
          name: nextName,
          allowAnonymous: nextAllowAnon,
          hookUrl: nextHookUrl,
          qpm: nextQpm,
          ...(warning ? { warning } : {}),
        };
      }

      if (action === 'rm' || action === 'delete') {
        if (!flags.confirm) {
          return {
            ok: true,
            dryRun: true,
            wouldDeleteShare: target,
            next: `fastgpt wf share rm ${target}${flags.app ? ` --app ${flags.app}` : ''} --confirm`,
          };
        }
        const cur = await resolveShareRecord(client, target, flags.app);
        await client.del('/api/support/outLink/delete', { id: cur._id });
        return { ok: true, deletedId: cur._id, shareId: cur.shareId, appId: cur.appId };
      }

      throw cliError('bad_usage', {
        message: `未知操作：wf share ${action}`,
        hint: '可用操作：ls | create | update | rm',
        nextCommand: 'fastgpt describe wf share',
      });
    },
  });

  // ===== A67：输入引导词汇表（chatInputGuide）管理：wf guide =====
  defineCommand({
    name: 'wf guide',
    domain: 'wf',
    summary: '管理应用输入引导词汇表（ls | add | sync | clear，对接独立 inputGuide 接口，支持 --file 幂等同步）',
    mutating: true,
    positionals: [
      { name: 'action', required: true, desc: 'ls | add | sync | clear' },
      { name: 'appId', required: true, desc: '目标应用 appId' },
    ],
    flags: z.object({
      file: z.string().optional().describe('词库文件路径（纯文本每行一条，或 JSON 字符串/对象数组）'),
      text: z.array(z.string()).optional().describe('单条词条内容（可重复传多次）'),
      search: z.string().optional().describe('ls 时按关键词过滤'),
      confirm: z.boolean().default(false).describe('clear 清空全部词条的确认开关'),
    }),
    examples: [
      'fastgpt wf guide ls <appId>',
      'fastgpt wf guide add <appId> --text "查询近期报价" --text "排查3号楼施工进展"',
      'fastgpt wf guide sync <appId> --file ./guide-words.txt',
      'fastgpt wf guide clear <appId> --confirm',
    ],
    async run({ args, flags, global }) {
      const acc = resolveAccount(global.account);
      const client = new FastGPTClient(acc.home);
      const action = String(args.action);
      const appId = String(args.appId).trim();

      type GuideRow = { _id: string; text: string };
      const fetchAllGuides = async (searchKey?: string): Promise<GuideRow[]> => {
        const out: GuideRow[] = [];
        const pageSize = 100;
        for (let offset = 0; offset < 5000; offset += pageSize) {
          const res = await client.post<{ list?: GuideRow[]; total?: number }>(
            '/api/core/chat/inputGuide/list',
            { appId, offset, pageSize, ...(searchKey ? { searchKey } : {}) },
            { retries: 2 },
          );
          const batch = res?.list ?? [];
          out.push(...batch);
          if (batch.length < pageSize) break;
          if (typeof res?.total === 'number' && out.length >= res.total) break;
        }
        return out;
      };

      const collectDesiredTexts = (): string[] => {
        const list: string[] = [];
        const seen = new Set<string>();
        const push = (raw: unknown) => {
          const s = typeof raw === 'string' ? raw.trim() : '';
          if (s && !seen.has(s)) {
            seen.add(s);
            list.push(s);
          }
        };
        if (flags.file) {
          if (!fs.existsSync(flags.file)) {
            throw cliError('file_not_found', { message: `词库文件不存在：${flags.file}` });
          }
          const content = fs.readFileSync(flags.file, 'utf8').trim();
          if (content.startsWith('[')) {
            try {
              const arr = JSON.parse(content);
              if (Array.isArray(arr)) {
                for (const item of arr) {
                  if (typeof item === 'string') push(item);
                  else if (item && typeof item === 'object' && typeof (item as { text?: unknown }).text === 'string') {
                    push((item as { text: string }).text);
                  }
                }
              }
            } catch (e) {
              throw cliError('bad_usage', { message: `词库 JSON 解析失败：${(e as Error).message}` });
            }
          } else {
            for (const line of content.split(/\r?\n/)) {
              const t = line.trim();
              if (t && !t.startsWith('#')) push(t);
            }
          }
        }
        for (const t of flags.text ?? []) push(t);
        return list;
      };

      if (action === 'ls' || action === 'list') {
        const items = await fetchAllGuides(flags.search);
        return {
          ok: true,
          appId,
          total: items.length,
          items: items.map((x) => ({ id: x._id, text: x.text })),
        };
      }

      if (action === 'add') {
        const desired = collectDesiredTexts();
        if (desired.length === 0) {
          throw cliError('missing_argument', {
            message: '请通过 --file <词库文件> 或 --text "词条" 提供要添加的引导词',
          });
        }
        const existing = await fetchAllGuides();
        const existingSet = new Set(existing.map((x) => x.text));
        const toAdd = desired.filter((t) => !existingSet.has(t));
        if (toAdd.length > 0) {
          await client.post('/api/core/chat/inputGuide/create', { appId, textList: toAdd });
        }
        return {
          ok: true,
          appId,
          addedCount: toAdd.length,
          skippedCount: desired.length - toAdd.length,
          total: existing.length + toAdd.length,
        };
      }

      if (action === 'sync') {
        const desired = collectDesiredTexts();
        const desiredSet = new Set(desired);
        const existing = await fetchAllGuides();
        const existingSet = new Set(existing.map((x) => x.text));

        const toRemoveIds = existing.filter((x) => !desiredSet.has(x.text)).map((x) => x._id);
        const toAdd = desired.filter((t) => !existingSet.has(t));

        if (toRemoveIds.length > 0) {
          await client.post('/api/core/chat/inputGuide/delete', { appId, dataIdList: toRemoveIds });
        }
        if (toAdd.length > 0) {
          await client.post('/api/core/chat/inputGuide/create', { appId, textList: toAdd });
        }
        return {
          ok: true,
          appId,
          addedCount: toAdd.length,
          removedCount: toRemoveIds.length,
          keptCount: existing.length - toRemoveIds.length,
          total: desired.length,
        };
      }

      if (action === 'clear') {
        const existing = await fetchAllGuides();
        if (!flags.confirm) {
          return {
            ok: true,
            dryRun: true,
            appId,
            wouldDeleteCount: existing.length,
            next: `fastgpt wf guide clear ${appId} --confirm`,
          };
        }
        if (existing.length > 0) {
          await client.post('/api/core/chat/inputGuide/delete', {
            appId,
            dataIdList: existing.map((x) => x._id),
          });
        }
        return { ok: true, appId, deletedCount: existing.length };
      }

      throw cliError('bad_usage', {
        message: `未知操作：wf guide ${action}`,
        hint: '可用操作：ls | add | sync | clear',
        nextCommand: 'fastgpt describe wf guide',
      });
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
