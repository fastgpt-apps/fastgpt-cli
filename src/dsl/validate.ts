/**
 * 工作流离线规范化、静态校验、5 分类落库 diff（带无害白名单）与中文版本摘要引擎。
 *
 * 修复与升级：
 * - A12：同时索引节点输出的 o.key 与 o.id（解决原生导出动态输出引用误报）
 * - 自动规范化顶层 x/y 为 position（防服务端 zod 拒绝导致整节点静默丢弃）
 * - 拦截 canEdit 动态输入填常量、HTTP system_httpHeaders、datasetSearch tagFilter 常见写错
 * - 升级 diffWorkflow 为 5 分类（added / removed / injected / stripped / changed）+ 无害元字段白名单 + data_loss 判定
 */
import type { DslSnapshot } from '../infra/dsl-store.ts';
import { NODE_INPUT_CONTRACTS, type FlowEdge, type FlowNode, type FlowNodeIO } from './nodes.ts';

export interface ScheduledTriggerConfig {
  cronString: string;
  timezone: string;
  defaultPrompt: string;
}

const CRON_FIELD_RE = /^[\d*/,-]+$/;

/** 离线校验定时触发器配置（5 段或 6 段标准 cron + IANA 时区） */
export function validateCronConfig(cfg: Partial<ScheduledTriggerConfig>): string[] {
  const errs: string[] = [];
  const expr = String(cfg.cronString ?? '').trim();
  if (!expr) {
    errs.push('cronString 不能为空');
  } else {
    const fields = expr.split(/\s+/);
    if (fields.length !== 5 && fields.length !== 6) {
      errs.push(`cronString "${expr}" 须为 5 段（分 时 日 月 周）或 6 段，当前 ${fields.length} 段`);
    } else if (fields.some((f) => !CRON_FIELD_RE.test(f))) {
      errs.push(`cronString "${expr}" 包含非法字符`);
    }
  }
  const tz = String(cfg.timezone ?? '').trim();
  if (tz) {
    try {
      Intl.DateTimeFormat(undefined, { timeZone: tz });
    } catch {
      errs.push(`非法时区 timezone="${tz}"（例如 Asia/Shanghai、UTC）`);
    }
  }
  return errs;
}

export interface ValidationIssue {
  code: string;
  severity: 'error' | 'warning';
  where: string;
  message: string;
  fix?: string;
}

export interface AutoFixRecord {
  where: string;
  from: unknown;
  to: unknown;
  reason: string;
}

export interface ValidateResult {
  ok: boolean;
  nodes: FlowNode[];
  edges: FlowEdge[];
  autoFixed: AutoFixRecord[];
  errors: string[];
  warnings: string[];
  issues: ValidationIssue[];
}

const MODEL_ID_RE = /^[0-9a-f]{24}$/i;
const ENTRY_TYPES = new Set(['workflowStart', 'pluginInput', 'globalVariable', 'loopStart', 'loopRunStart']);

/** 离线规范化 + 静态契约校验（支持按 DslSnapshot 校验节点在目标版本是否受支持，以及定时配置校验） */
export function validateWorkflow(
  nodesIn: FlowNode[],
  edgesIn: FlowEdge[],
  opts: { snapshot?: DslSnapshot | null; chatConfig?: Record<string, unknown> | null } = {},
): ValidateResult {
  const nodes = structuredClone(nodesIn);
  const edges = structuredClone(edgesIn);
  const autoFixed: AutoFixRecord[] = [];
  const issues: ValidationIssue[] = [];

  const nodeMap = new Map<string, FlowNode>();
  const outputTypeMap = new Map<string, Map<string, string>>();
  const hasDynamicOutNode = new Set<string>();

  for (const n of nodes) {
    // 0. 顶层 x/y 坐标自动迁移进 position，防止服务端 zod 判未知字段丢弃整个节点
    const anyNode = n as Record<string, unknown>;
    if (typeof anyNode.x === 'number' || typeof anyNode.y === 'number') {
      const px = typeof anyNode.x === 'number' ? anyNode.x : n.position?.x ?? 0;
      const py = typeof anyNode.y === 'number' ? anyNode.y : n.position?.y ?? 0;
      autoFixed.push({
        where: `${n.nodeId}.position`,
        from: { x: anyNode.x, y: anyNode.y },
        to: { x: px, y: py },
        reason: '顶层 x/y 是未知字段，服务端 zod 拒绝后会导致整节点被丢弃',
      });
      n.position = { x: px, y: py };
      delete anyNode.x;
      delete anyNode.y;
    }

    if (nodeMap.has(n.nodeId)) {
      issues.push({
        code: 'duplicate_node_id',
        severity: 'error',
        where: n.nodeId,
        message: `重复的 nodeId：${n.nodeId}`,
        fix: '确保每个节点的 nodeId 唯一',
      });
    }
    nodeMap.set(n.nodeId, n);

    // 关键修复 A30/A32：规范化 loopRunStart / loopStart 的隐藏输入键（服务端实际读 loopStartInput / loopStartIndex）
    if (n.flowNodeType === 'loopRunStart' || n.flowNodeType === 'loopStart') {
      n.inputs = n.inputs ?? [];
      for (const inp of n.inputs) {
        if (inp.key === 'nestedStartInput') {
          autoFixed.push({
            where: `${n.nodeId}.inputs[nestedStartInput]`,
            from: 'nestedStartInput',
            to: 'loopStartInput',
            reason: 'FastGPT 服务端运行时注入当前元素查找的是 key="loopStartInput"（非枚举名 nestedStartInput）',
          });
          inp.key = 'loopStartInput';
        } else if (inp.key === 'nestedStartIndex') {
          autoFixed.push({
            where: `${n.nodeId}.inputs[nestedStartIndex]`,
            from: 'nestedStartIndex',
            to: 'loopStartIndex',
            reason: 'FastGPT 服务端运行时注入当前序号查找的是 key="loopStartIndex"（非枚举名 nestedStartIndex）',
          });
          inp.key = 'loopStartIndex';
        }
      }
      const inKeys = new Set(n.inputs.map((i) => i.key));
      if (n.flowNodeType === 'loopRunStart' && !inKeys.has('loopRunMode')) {
        n.inputs.unshift({ key: 'loopRunMode', label: '', valueType: 'string', selectedType: 'hidden', renderTypeList: ['hidden'], value: 'array' });
        autoFixed.push({ where: `${n.nodeId}.inputs`, from: null, to: 'loopRunMode', reason: '补齐 loopRunStart 必需隐藏输入 loopRunMode' });
      }
      if (!inKeys.has('loopStartInput')) {
        n.inputs.push({ key: 'loopStartInput', label: '', valueType: 'any', selectedType: 'hidden', renderTypeList: ['hidden'], value: '' });
        autoFixed.push({ where: `${n.nodeId}.inputs`, from: null, to: 'loopStartInput', reason: '补齐循环起点必需隐藏输入 loopStartInput（否则运行时当前项为 undefined）' });
      }
      if (!inKeys.has('loopStartIndex')) {
        n.inputs.push({ key: 'loopStartIndex', label: '', valueType: 'number', selectedType: 'hidden', renderTypeList: ['hidden'] });
        autoFixed.push({ where: `${n.nodeId}.inputs`, from: null, to: 'loopStartIndex', reason: '补齐循环起点必需隐藏输入 loopStartIndex（否则运行时序号为 undefined）' });
      }
    } else if (n.flowNodeType === 'pluginInput') {
      // 工具工作流入口契约（4.18）：入参必须同时存在于 inputs 与 outputs，缺失一侧时自动双向补齐
      n.inputs = n.inputs ?? [];
      n.outputs = n.outputs ?? [];
      const inMap = new Map(n.inputs.map((i) => [i.key, i]));
      const outKeySet = new Set(n.outputs.map((o) => o.key));
      for (const o of n.outputs) {
        if (!o.key || inMap.has(o.key)) continue;
        n.inputs.push({
          key: String(o.key),
          label: String(o.label || o.key),
          valueType: String(o.valueType || 'string'),
          required: o.required !== false,
          selectedType: 'input',
          renderTypeList: ['input'],
          ...(typeof o.description === 'string' && o.description ? { description: o.description } : {}),
        });
        inMap.set(o.key, n.inputs[n.inputs.length - 1]!);
        autoFixed.push({
          where: `${n.nodeId}.inputs[${o.key}]`,
          from: null,
          to: String(o.key),
          reason: '4.18 pluginInput 入参需同时声明在 inputs 与 outputs，已自动补齐 inputs 侧定义',
        });
      }
      for (const i of n.inputs) {
        if (!i.key || outKeySet.has(i.key)) continue;
        n.outputs.push({
          id: String(i.key),
          key: String(i.key),
          type: 'static',
          valueType: String(i.valueType || 'string'),
          label: String(i.label || i.key),
        });
        outKeySet.add(i.key);
        autoFixed.push({
          where: `${n.nodeId}.outputs[${i.key}]`,
          from: null,
          to: String(i.key),
          reason: '4.18 pluginInput 入参需同时声明在 inputs 与 outputs，已自动补齐 outputs 侧供下游引用',
        });
      }
    } else if (
      n.flowNodeType === 'pluginModule' ||
      n.flowNodeType === 'tool' ||
      n.flowNodeType === 'toolSet' ||
      n.flowNodeType === 'appModule'
    ) {
      const rec = n as Record<string, unknown>;
      if (!rec.pluginId && typeof rec.appId === 'string' && rec.appId.trim()) {
        rec.pluginId = rec.appId.trim();
        autoFixed.push({
          where: `${n.nodeId}.pluginId`,
          from: 'appId',
          to: rec.pluginId,
          reason: `${n.flowNodeType} 节点的目标 ID 字段名应为 pluginId，已从 appId 自动规范化`,
        });
      }
      if (!rec.pluginId || typeof rec.pluginId !== 'string' || !rec.pluginId.trim()) {
        issues.push({
          code: 'plugin_id_missing',
          severity: 'error',
          where: n.nodeId,
          message: `${n.flowNodeType} 节点缺少 pluginId（目标工具工作流/应用 appId）`,
          fix: '设置 appId（简写 DSL）或 pluginId（原生 JSON）为目标插件的 24 位 appId',
        });
      }
    } else if (n.flowNodeType === 'parallelRun') {
      for (const inp of n.inputs ?? []) {
        if (inp.key === 'parallelRunMaxRetry') {
          autoFixed.push({
            where: `${n.nodeId}.inputs[parallelRunMaxRetry]`,
            from: 'parallelRunMaxRetry',
            to: 'parallelRunMaxRetryTimes',
            reason: 'FastGPT 服务端字段名为 parallelRunMaxRetryTimes',
          });
          inp.key = 'parallelRunMaxRetryTimes';
        }
      }
    }

    const outMap = new Map<string, string>();
    // 关键修复 A30：若原生 JSON 的 loopRunStart / loopStart 未手写完整 outputs，补齐内置循环输出表
    if (n.flowNodeType === 'loopRunStart' && (!n.outputs || n.outputs.length === 0)) {
      n.outputs = [
        { id: 'currentIndex', key: 'currentIndex', label: '当前序号', valueType: 'number', type: 'static' },
        { id: 'currentItem', key: 'currentItem', label: '当前元素', valueType: 'any', type: 'static' },
        { id: 'currentIteration', key: 'currentIteration', label: '当前轮次', valueType: 'number', type: 'static' },
      ];
      autoFixed.push({
        where: `${n.nodeId}.outputs`,
        from: [],
        to: ['currentIndex', 'currentItem', 'currentIteration'],
        reason: '补齐 loopRunStart 内置循环输出槽位（currentItem / currentIndex / currentIteration）',
      });
    } else if (n.flowNodeType === 'loopStart' && (!n.outputs || n.outputs.length === 0)) {
      n.outputs = [
        { id: 'loopStartIndex', key: 'loopStartIndex', label: '当前序号', valueType: 'number', type: 'static' },
        { id: 'loopStartInput', key: 'loopStartInput', label: '数组元素', valueType: 'any', type: 'static' },
      ];
      autoFixed.push({
        where: `${n.nodeId}.outputs`,
        from: [],
        to: ['loopStartIndex', 'loopStartInput'],
        reason: '补齐 loopStart 内置循环输出槽位（loopStartInput / loopStartIndex）',
      });
    }
    for (const o of n.outputs ?? []) {
      // 关键修复 A29：服务端 zod 强制要求 outputs[].id 为 string，缺失时自动补齐 id = key
      if ((!o.id || typeof o.id !== 'string') && o.key) {
        autoFixed.push({
          where: `${n.nodeId}.outputs[${o.key}].id`,
          from: o.id ?? null,
          to: String(o.key),
          reason: '服务端 zod 要求每个 output 必须包含 string 类型 id，缺失会触发 Data validation error',
        });
        o.id = String(o.key);
      }
      const vt = o.valueType || 'any';
      if (o.key) outMap.set(String(o.key), vt);
      // 关键修复 A12：原生导出里 code / pluginModule / contentExtract 的动态输出常按 o.id 引用
      if (typeof o.id === 'string' && o.id) outMap.set(o.id, vt);
      if (o.key === 'system_addOutputParam' || o.id === 'system_addOutputParam') {
        hasDynamicOutNode.add(n.nodeId);
      }
    }
    outputTypeMap.set(n.nodeId, outMap);
  }

  // 0.5 循环容器作用域自动补齐与子类型契约校验（A30 / A31 / A32）
  {
    const usedStarts = new Set<string>();
    const adj = new Map<string, string[]>();
    for (const e of edges) {
      if (!adj.has(e.source)) adj.set(e.source, []);
      adj.get(e.source)!.push(e.target);
    }
    for (const par of nodes) {
      if (par.flowNodeType !== 'loopRun' && par.flowNodeType !== 'parallelRun') continue;
      const listInput = (par.inputs ?? []).find((i) => i.key === 'childrenNodeIdList');
      if (!listInput) continue;
      const startType = par.flowNodeType === 'parallelRun' ? 'loopStart' : 'loopRunStart';
      const endType = par.flowNodeType === 'parallelRun' ? 'loopEnd' : null;
      // 排除容器直接指向的外部下游节点（同时保留误连到循环起点的情形以便后续 A31 精准报跨作用域边错误）
      const outside = new Set(
        (adj.get(par.nodeId) ?? []).filter((t) => {
          const tn = nodeMap.get(t);
          return tn && tn.flowNodeType !== startType && (tn as Record<string, unknown>).parentNodeId !== par.nodeId;
        }),
      );
      const declared = Array.isArray(listInput.value) ? (listInput.value as string[]) : [];

      let startId = declared[0];
      if (!startId) {
        const cand =
          nodes.find((x) => x.flowNodeType === startType && (x as Record<string, unknown>).parentNodeId === par.nodeId && !usedStarts.has(x.nodeId)) ??
          nodes.find((x) => x.flowNodeType === startType && !usedStarts.has(x.nodeId));
        startId = cand?.nodeId;
      }
      if (!startId || nodeMap.get(startId)?.flowNodeType !== startType) continue;
      usedStarts.add(startId);

      // BFS 收集从循环起点沿边可达的循环体节点（排除容器本身与外部节点，防止闭环吞掉外层）
      const chain: string[] = [];
      const queue: string[] = [startId];
      const seen = new Set<string>([startId]);
      while (queue.length > 0 && chain.length < 100) {
        const cur = queue.shift()!;
        chain.push(cur);
        if (endType && nodeMap.get(cur)?.flowNodeType === endType) continue;
        for (const nxt of adj.get(cur) ?? []) {
          if (nxt === par.nodeId) continue;
          const nxtNode = nodeMap.get(nxt);
          if (!nxtNode) continue;
          if (nxtNode.flowNodeType === 'workflowStart' || nxtNode.flowNodeType === 'pluginInput') continue;
          if (!seen.has(nxt) && !outside.has(nxt)) {
            seen.add(nxt);
            queue.push(nxt);
          }
        }
      }
      // 已显式声明 parentNodeId === par.nodeId 的节点也并入 childrenNodeIdList
      for (const n of nodes) {
        if ((n as Record<string, unknown>).parentNodeId === par.nodeId && !seen.has(n.nodeId)) {
          seen.add(n.nodeId);
          chain.push(n.nodeId);
        }
      }

      if (JSON.stringify(listInput.value) !== JSON.stringify(chain)) {
        autoFixed.push({
          where: `${par.nodeId}.childrenNodeIdList`,
          from: declared,
          to: chain,
          reason: '补全循环容器子节点列表，避免画布判定「不在同一流程作用域」',
        });
        listInput.value = chain;
      }

      for (const cid of chain) {
        const child = nodeMap.get(cid) as Record<string, unknown> | undefined;
        if (child && child.parentNodeId !== par.nodeId) {
          autoFixed.push({
            where: `${cid}.parentNodeId`,
            from: child.parentNodeId ?? null,
            to: par.nodeId,
            reason: '补全循环体内子节点的作用域归属 parentNodeId',
          });
          child.parentNodeId = par.nodeId;
        }
      }

      // 校验容器与子节点类型匹配（防把 loopEnd 塞进 loopRun，或 parallelRun 缺 loopEnd）
      const childNodes = chain.map((cid) => nodeMap.get(cid)).filter(Boolean) as FlowNode[];
      if (par.flowNodeType === 'loopRun') {
        for (const cn of childNodes) {
          if (cn.flowNodeType === 'loopEnd' || cn.flowNodeType === 'loopStart') {
            issues.push({
              code: 'container_child_mismatch',
              severity: 'error',
              where: `${par.nodeId}.${cn.nodeId}`,
              message: `loopRun 容器内不应包含 "${cn.flowNodeType}" 节点（loopStart/loopEnd 仅属于 parallelRun）`,
              fix: '删除 loopEnd；如需产出结果给下游请使用 loopRun 的 outputs 自定义输出，或改用 parallelRun + loopStart + loopEnd',
            });
          }
        }
      } else if (par.flowNodeType === 'parallelRun') {
        for (const cn of childNodes) {
          if (cn.flowNodeType === 'loopRunStart' || cn.flowNodeType === 'loopRunBreak') {
            issues.push({
              code: 'container_child_mismatch',
              severity: 'error',
              where: `${par.nodeId}.${cn.nodeId}`,
              message: `parallelRun 容器内不应包含 "${cn.flowNodeType}"（请使用 loopStart + loopEnd）`,
              fix: '替换为 loopStart 与 loopEnd',
            });
          }
        }
        if (!childNodes.some((cn) => cn.flowNodeType === 'loopEnd')) {
          issues.push({
            code: 'container_child_mismatch',
            severity: 'error',
            where: par.nodeId,
            message: 'parallelRun 容器内缺少 loopEnd 终点节点（运行时所有任务都会报 parallel_task_not_reach_end）',
            fix: '在循环体末尾添加 loopEnd 节点并将最后一个循环体节点连向 loopEnd',
          });
        } else {
          const incomingSet = new Set(edges.map((e) => e.target));
          for (const cn of childNodes) {
            if (cn.flowNodeType === 'loopEnd' && !incomingSet.has(cn.nodeId)) {
              issues.push({
                code: 'parallel_loop_end_unreachable',
                severity: 'error',
                where: `${par.nodeId}.${cn.nodeId}`,
                message: `parallelRun 内的 loopEnd 节点 "${cn.nodeId}" 没有任何入边，运行时所有任务必报 parallel_task_not_reach_end`,
                fix: `将循环体最后一个处理节点连向 "${cn.nodeId}"`,
              });
            }
          }
        }
      }

      // parallelRun 的 loopEnd 若未填 loopEndInput，自动接入倒数第二个节点的首个有效输出
      const endNode = childNodes.find((cn) => cn.flowNodeType === 'loopEnd');
      const endIdx = endNode ? chain.indexOf(endNode.nodeId) : -1;
      const prevNode = endIdx >= 1 ? nodeMap.get(chain[endIdx - 1]!) : undefined;
      if (endNode && prevNode) {
        const inp = (endNode.inputs ?? []).find((i) => i.key === 'loopEndInput');
        if (inp && (!Array.isArray(inp.value) || inp.value.length !== 2)) {
          const out =
            (prevNode.outputs ?? []).find((o) => !String(o.key).startsWith('system_') && o.key !== 'error' && o.key !== 'errorText') ??
            (prevNode.outputs ?? [])[0];
          if (out) {
            autoFixed.push({
              where: `${endNode.nodeId}.loopEndInput`,
              from: inp.value ?? null,
              to: [prevNode.nodeId, out.key],
              reason: '自动连接循环体末节点输出至 loopEndInput',
            });
            inp.value = [prevNode.nodeId, out.key];
          }
        }
      }
    }
  }

  const snapNodeTypes = opts.snapshot?.flowNodeTypes?.length ? new Set(opts.snapshot.flowNodeTypes) : null;

  for (const n of nodes) {
    // 1. 版本快照检查
    if (snapNodeTypes && n.flowNodeType && !snapNodeTypes.has(n.flowNodeType)) {
      issues.push({
        code: 'node_type_unsupported_in_version',
        severity: 'warning',
        where: n.nodeId,
        message: `节点类型 "${n.flowNodeType}" 不在目标版本 ${opts.snapshot!.version} 快照中`,
        fix: '运行 env dsl status 检查实例版本，或替换为该版本支持的节点类型',
      });
    }

    // 1.5 基于 NODE_INPUT_CONTRACTS 的节点级契约检查（拦截 A25 / A26 / A27）
    const contract = NODE_INPUT_CONTRACTS[n.flowNodeType];
    const inputsByKey = new Map((n.inputs ?? []).map((i) => [i.key, i]));

    if (contract) {
      // 1.5a 检查废弃或拼错键名（如 model → modelId, aiChatInput → userChatInput, system_httpHeaders → system_httpHeader）
      for (const [badKey, rule] of Object.entries(contract.deprecatedKeys ?? {})) {
        if (!inputsByKey.has(badKey)) continue;
        const hasReplacement = inputsByKey.has(rule.replaceWith);
        if (badKey === 'system_httpHeaders') {
          issues.push({
            code: 'http_headers_typo',
            severity: 'error',
            where: `${n.nodeId}.${badKey}`,
            message: rule.reason,
            fix: `将 ${badKey} 改为 ${rule.replaceWith}`,
          });
        } else if (badKey === 'model') {
          issues.push({
            code: 'deprecated_model_field',
            severity: hasReplacement ? 'warning' : (rule.severityIfReplacementMissing ?? 'error'),
            where: `${n.nodeId}.model`,
            message: hasReplacement
              ? `节点同时包含废弃键 "model" 与 "modelId"，落库时 "model" 会被服务端剥离`
              : rule.reason,
            fix: `将输入字段 key 从 "model" 改为 "modelId"`,
          });
        } else if (badKey === 'aiChatInput') {
          issues.push({
            code: 'chat_node_invalid_input',
            severity: hasReplacement ? 'warning' : (rule.severityIfReplacementMissing ?? 'error'),
            where: `${n.nodeId}.${badKey}`,
            message: rule.reason,
            fix: `将输入字段 key 从 "${badKey}" 改为 "${rule.replaceWith}"`,
          });
        } else if (!hasReplacement) {
          issues.push({
            code: 'deprecated_input_key',
            severity: rule.severityIfReplacementMissing ?? 'warning',
            where: `${n.nodeId}.${badKey}`,
            message: rule.reason,
            fix: `将 ${badKey} 改为 ${rule.replaceWith}`,
          });
        }
      }

      // 1.5b 检查必需输入槽位是否缺失或为空（彻底拦截 A25 缺失 userChatInput、A27 缺失 modelId）
      for (const slotAliases of contract.requiredSlots ?? []) {
        const matchedInput = slotAliases.map((k) => inputsByKey.get(k)).find(Boolean);
        const primaryKey = slotAliases[0]!;
        if (!matchedInput) {
          // 若已有 deprecated_model_field / chat_node_invalid_input 精确报错，不再重复堆叠模糊错误
          if (primaryKey === 'modelId' && inputsByKey.has('model')) continue;
          if (primaryKey === 'userChatInput' && inputsByKey.has('aiChatInput')) continue;
          const code =
            primaryKey === 'modelId'
              ? 'model_field_missing'
              : primaryKey === 'userChatInput' && n.flowNodeType === 'chatNode'
                ? 'chat_node_invalid_input'
                : 'node_required_input_missing';
          issues.push({
            code,
            severity: 'error',
            where: `${n.nodeId}.${primaryKey}`,
            message:
              primaryKey === 'modelId'
                ? `AI 节点 (${n.flowNodeType}) 缺少必需的 "modelId" 输入字段`
                : `节点 (${n.flowNodeType}) 缺少必需输入字段 "${primaryKey}"`,
            fix:
              primaryKey === 'modelId'
                ? '添加 key="modelId" 并填入 24 位真实 ObjectId（运行 fastgpt env model id 获取）'
                : `添加 key="${primaryKey}" 输入字段（可为上游引用 ["nodeId","outputKey"] 或非空文本）`,
          });
        } else if (
          matchedInput.selectedType !== 'agentGenerated' &&
          (matchedInput.value === undefined || matchedInput.value === null || matchedInput.value === '')
        ) {
          // 必填槽位键存在但值为空（即便 DSL 里未显式写 required:true 也要拦截）
          if (!matchedInput.required) {
            const code =
              primaryKey === 'modelId'
                ? 'model_field_missing'
                : primaryKey === 'userChatInput' && n.flowNodeType === 'chatNode'
                  ? 'chat_node_invalid_input'
                  : 'required_input_empty';
            issues.push({
              code,
              severity: 'error',
              where: `${n.nodeId}.${matchedInput.key}`,
              message: `节点 (${n.flowNodeType}) 必需输入 "${matchedInput.key}" 为空`,
              fix:
                primaryKey === 'modelId'
                  ? '填入 24 位真实 modelId（运行 fastgpt env model id 获取）'
                  : `为 ${n.nodeId}.${matchedInput.key} 填入引用或非空文本`,
            });
          }
        }
      }

      // 1.5c 检查不支持 reference 的模板型输入（彻底拦截 A26：system_httpJsonBody 误用 reference）
      for (const tplKey of contract.templateOnlyKeys ?? []) {
        const inp = inputsByKey.get(tplKey);
        if (!inp) continue;
        const isRefArray = Array.isArray(inp.value) && inp.value.length === 2 && typeof inp.value[0] === 'string';
        if (inp.selectedType === 'reference' || isRefArray) {
          const tplExample = isRefArray
            ? `{{$ ${(inp.value as [string, string])[0]}.${(inp.value as [string, string])[1]} $}}`.replace(/\s+/g, '')
            : '{{$上游节点ID.输出键$}}';
          issues.push({
            code: tplKey === 'system_httpJsonBody' ? 'http_json_body_reference_unsupported' : 'template_only_input_reference',
            severity: 'error',
            where: `${n.nodeId}.${tplKey}`,
            message: `${n.flowNodeType}.${tplKey} 不支持 reference 引用（服务端会直接拼成字面量字符串导致请求失败）`,
            fix: `移除 selectedType:"reference"，将 value 改为字符串模板，如 "${tplExample}"`,
          });
        }
      }
    }

    for (const inp of n.inputs ?? []) {
      // 2. HTTP 拼写错误拦截（兼容非契约分支兜底）
      if (n.flowNodeType === 'httpRequest468' && inp.key === 'system_httpHeaders') {
        continue;
      }

      // 3. modelId 格式检查
      if (inp.key === 'modelId' && typeof inp.value === 'string' && inp.value && !MODEL_ID_RE.test(inp.value)) {
        issues.push({
          code: 'model_id_format',
          severity: 'warning',
          where: `${n.nodeId}.modelId`,
          message: `${n.nodeId}.modelId="${inp.value}" 不是 24 位 ObjectId，发布可能报 Model unavailable`,
          fix: '运行 fastgpt env model id 获取当前实例真实 24 位 modelId',
        });
      }

      // 3.5 A52：selectedType 与 value 类型双向对齐与冲突拦截（防止前端默认回落 reference 导致渲染为空并阻断「运行」）
      if (
        inp.key !== 'childrenNodeIdList' &&
        inp.selectedType !== 'hidden' &&
        Array.isArray(inp.renderTypeList) &&
        inp.renderTypeList.length > 0 &&
        !(inp.renderTypeList.length === 1 && inp.renderTypeList[0] === 'hidden')
      ) {
        const rtl = inp.renderTypeList;
        const isRefTuple =
          inp.valueType !== 'arrayString' &&
          Array.isArray(inp.value) &&
          inp.value.length === 2 &&
          typeof inp.value[0] === 'string' &&
          typeof inp.value[1] === 'string';
        const isMultiRef =
          inp.key === 'fileUrlList' &&
          Array.isArray(inp.value) &&
          inp.value.length > 0 &&
          inp.value.every(
            (item) => Array.isArray(item) && item.length === 2 && typeof item[0] === 'string' && typeof item[1] === 'string',
          );

        if (typeof inp.value === 'string' && inp.value.length > 0) {
          const explicitRef = inp.selectedType === 'reference';
          const implicitRefOrAgent = !inp.selectedType && (rtl[0] === 'reference' || rtl[0] === 'agentGenerated');
          if (explicitRef || implicitRefOrAgent) {
            const preferredText = inp.value.includes('\n')
              ? rtl.includes('textarea')
                ? 'textarea'
                : rtl.includes('input')
                  ? 'input'
                  : rtl.includes('JSONEditor')
                    ? 'JSONEditor'
                    : null
              : rtl.includes('textarea')
                ? 'textarea'
                : rtl.includes('input')
                  ? 'input'
                  : rtl.includes('JSONEditor')
                    ? 'JSONEditor'
                    : null;

            if (preferredText) {
              const prevSel = inp.selectedType ?? `(未设置，前端默认 ${rtl[0]})`;
              inp.selectedType = preferredText;
              autoFixed.push({
                where: `${n.nodeId}.${inp.key}.selectedType`,
                from: prevSel,
                to: preferredText,
                reason: `输入 "${inp.key}" 的 value 为非空字符串，若按 ${rtl[0]} 渲染在前端画布会显示为空占位并阻断「运行」，已自动设为 "${preferredText}"`,
              });
            } else {
              const onlyRefLike = rtl.every((r) => r === 'reference' || r === 'agentGenerated');
              if (onlyRefLike && inp.canEdit !== true) {
                issues.push({
                  code: 'selected_type_value_mismatch',
                  severity: 'error',
                  where: `${n.nodeId}.${inp.key}`,
                  message: `输入 "${inp.key}" 仅支持引用模式（renderTypeList=${JSON.stringify(rtl)}），不得填入字符串常量（前端画布将渲染为空并阻断运行）`,
                  fix: '将 value 改为上游引用 ["nodeId","outputKey"]，或在 renderTypeList 中补齐 "textarea"/"input" 并设置对应 selectedType',
                });
              }
            }
          }
        } else if ((isRefTuple || isMultiRef) && rtl.includes('reference') && inp.selectedType !== 'reference') {
          const prevSel = inp.selectedType ?? `(未设置，前端默认 ${rtl[0]})`;
          inp.selectedType = 'reference';
          autoFixed.push({
            where: `${n.nodeId}.${inp.key}.selectedType`,
            from: prevSel,
            to: 'reference',
            reason: `输入 "${inp.key}" 的 value 为变量引用数组，已自动将 selectedType 修正为 "reference"`,
          });
        }
      }

      // 4. canEdit 动态输入填常量检测 + A65 code 节点自定义入参缺 canEdit/label 静默丢参修复 + A59 code 源码 {{var}} 预替换陷阱
      const CODE_BUILTIN_INPUT_KEYS = new Set(['system_addInputParam', 'codeType', 'code', 'system_error_text']);
      if (n.flowNodeType === 'code' && !CODE_BUILTIN_INPUT_KEYS.has(inp.key)) {
        if (inp.canEdit !== true) {
          const prevVal = inp.canEdit;
          inp.canEdit = true;
          autoFixed.push({
            where: `${n.nodeId}.${inp.key}.canEdit`,
            from: prevVal,
            to: true,
            reason: 'FastGPT 沙箱仅将 canEdit=true 的自定义入参注入 main({...})，缺省或 false 会在运行期静默丢参变为 undefined (A65)',
          });
          issues.push({
            code: 'code_custom_input_missing_can_edit',
            severity: 'warning',
            where: `${n.nodeId}.${inp.key}`,
            message: `code 节点自定义入参 "${inp.key}" 原值 canEdit=${String(prevVal)}，运行时会被沙箱静默丢弃（已自动补齐 canEdit: true）`,
            fix: '通过 fastgpt wf lint --fix 保存修正后的文件，或直接使用 fastgpt wf push 推送',
          });
        }
        if (typeof inp.label !== 'string' || !inp.label.trim()) {
          const prevLabel = inp.label;
          inp.label = inp.key;
          autoFixed.push({
            where: `${n.nodeId}.${inp.key}.label`,
            from: prevLabel,
            to: inp.key,
            reason: 'code 节点自定义入参 label 为空会导致画布展示异常或入参识别失败，已自动补齐为 key (A65)',
          });
          issues.push({
            code: 'code_custom_input_empty_label',
            severity: 'warning',
            where: `${n.nodeId}.${inp.key}`,
            message: `code 节点自定义入参 "${inp.key}" 的 label 为空（已自动补齐为 "${inp.key}"）`,
            fix: `为 ${n.nodeId}.${inp.key} 设置非空 label`,
          });
        }
      }

      if (n.flowNodeType === 'code' && inp.key === 'code' && typeof inp.value === 'string' && inp.value.includes('{{')) {
        const declaredVarKeys = new Set(
          (Array.isArray(opts.chatConfig?.variables)
            ? (opts.chatConfig!.variables as Array<Record<string, unknown>>)
            : []
          )
            .map((v) => String(v?.key ?? '').trim())
            .filter(Boolean),
        );
        const rawCode = inp.value;
        const foundTraps = new Set<string>();
        // 匹配 {{varKey}}（排除 {{$nodeId.key$}} 节点引用语法）
        const tplRe = /\{\{([A-Za-z0-9_\u4e00-\u9fa5-]+)\}\}/g;
        let m: RegExpExecArray | null;
        while ((m = tplRe.exec(rawCode)) !== null) {
          const varName = m[1]!;
          const beforeCh = rawCode[m.index - 1] ?? '';
          const afterCh = rawCode[m.index + m[0].length] ?? '';
          const inQuotes =
            (beforeCh === "'" && afterCh === "'") ||
            (beforeCh === '"' && afterCh === '"') ||
            (beforeCh === '`' && afterCh === '`');
          if (declaredVarKeys.has(varName) || inQuotes) {
            foundTraps.add(varName);
          }
        }
        if (foundTraps.size > 0) {
          const listStr = [...foundTraps].map((k) => `{{${k}}}`).join(', ');
          issues.push({
            code: 'code_template_var_trap',
            severity: 'warning',
            where: `${n.nodeId}.code`,
            message: `code 节点源码中出现 ${listStr}：FastGPT 会在沙箱执行前对整段 JS 代码直接做全局变量预替换，若写在引号内做等值判断（如 x === '{{var}}'）会导致逻辑反转并清空合法入参 (A59)`,
            fix: '判断未替换占位符请改用正则 /^\\{\\{[\\s\\S]*\\}\\}$/.test(x)，读取全局变量请通过 code 自定义入参引用 VARIABLE_NODE_ID',
          });
        }
      }

      if (
        inp.canEdit === true &&
        inp.selectedType !== 'agentGenerated' &&
        inp.value !== undefined &&
        inp.value !== null &&
        !Array.isArray(inp.value)
      ) {
        issues.push({
          code: 'can_edit_constant',
          severity: 'warning',
          where: `${n.nodeId}.${inp.key}`,
          message: `canEdit 动态输入 "${inp.key}" 填了常量值，前端只提供引用选择器，画布可能显示空占位`,
          fix: '改为上游引用 ["nodeId","outputKey"]，或在代码节点内直接内联该常量',
        });
      }

      // 5. datasetSearch 标签过滤基本契约检查（含 A66 array 标签误用 $in 告警）
      if (inp.key === 'collectionFilterMatch' && inp.value && typeof inp.value === 'object' && !Array.isArray(inp.value)) {
        const f = inp.value as Record<string, unknown>;
        if ('tags' in f && !('conditions' in f)) {
          issues.push({
            code: 'tag_filter_legacy_shape',
            severity: 'error',
            where: `${n.nodeId}.collectionFilterMatch`,
            message: '检测到旧版 legacy 标签过滤形状（{tags:{}}），商业版 v4.17+ 需使用 structured conditions 结构',
            fix: '改用 { open: true, conditions: [...] } 并检查 op 带 $ 前缀（如 $contains / $in）',
          });
        }
        const conds = Array.isArray(f.conditions) ? (f.conditions as Array<Record<string, unknown>>) : [];
        if (f.open === false && conds.length > 0) {
          issues.push({
            code: 'tag_filter_closed_with_conditions',
            severity: 'warning',
            where: `${n.nodeId}.collectionFilterMatch`,
            message: '标签过滤 open=false 但配置了过滤条件（写了也不会生效）',
          });
        }
        for (const c of conds) {
          if (typeof c.op === 'string' && c.op && !c.op.startsWith('$')) {
            issues.push({
              code: 'tag_filter_op_missing_dollar',
              severity: 'error',
              where: `${n.nodeId}.collectionFilterMatch`,
              message: `标签过滤操作符 "${c.op}" 缺少 $ 前缀（应为 "$${c.op}"），服务端不报错但会静默失效`,
              fix: `将 op 改为 "$${c.op}"`,
            });
          } else if (c.tagType === 'array' && c.op === '$in') {
            issues.push({
              code: 'tag_filter_array_in_trap',
              severity: 'warning',
              where: `${n.nodeId}.collectionFilterMatch`,
              message: `array 类型标签 "${String(c.tag ?? '')}" 使用 op="$in" 在多值/多人共享文档上会导致漏召回（仅单值文档可命中）(A66)`,
              fix: '多值数组包含匹配请将 op 改为 "$contains"',
            });
          }
        }
      }

      // 6. 引用合法性 & valueType 自动对齐（跳过 childrenNodeIdList 等 arrayString 节点 ID 列表）
      if (
        inp.key !== 'childrenNodeIdList' &&
        inp.valueType !== 'arrayString' &&
        Array.isArray(inp.value) &&
        inp.value.length === 2 &&
        typeof inp.value[0] === 'string'
      ) {
        const [refNodeId, refOutKey] = inp.value as [string, string];
        if (refNodeId === 'VARIABLE_NODE_ID') {
          const BUILTIN_SYSTEM_VARS = new Set([
            'cTime',
            'appId',
            'chatId',
            'responseChatItemId',
            'histories',
            'userId',
            'teamId',
            'tmbId',
          ]);
          const declaredVars = Array.isArray(opts.chatConfig?.variables)
            ? (opts.chatConfig!.variables as Array<Record<string, unknown>>)
            : [];
          if (declaredVars.length > 0 && !BUILTIN_SYSTEM_VARS.has(refOutKey)) {
            const matched = declaredVars.find((v) => v && String(v.key ?? '') === refOutKey);
            if (!matched) {
              issues.push({
                code: 'variable_not_declared',
                severity: 'warning',
                where: `${n.nodeId}.${inp.key}`,
                message: `引用了未在 chatConfig.variables 中声明的全局变量 "${refOutKey}"`,
                fix: `在 chatConfig.variables 或 globalVariable 节点中声明 key="${refOutKey}"（已声明：${declaredVars.map((v) => String(v.key ?? '')).filter(Boolean).join(', ')}）`,
              });
            } else {
              const varVt = String(matched.valueType || 'string');
              if (inp.valueType === 'any' && varVt !== 'any') {
                autoFixed.push({
                  where: `${n.nodeId}.${inp.key}.valueType`,
                  from: inp.valueType,
                  to: varVt,
                  reason: `引用全局变量 VARIABLE_NODE_ID.${refOutKey}（${varVt}），类型不符会被服务端 zod strip 成 null`,
                });
                inp.valueType = varVt;
              }
            }
          }
        } else {
          const targetNode = nodeMap.get(refNodeId);
          if (!targetNode) {
            issues.push({
              code: 'reference_node_missing',
              severity: 'error',
              where: `${n.nodeId}.${inp.key}`,
              message: `引用了不存在的节点 "${refNodeId}"`,
              fix: '确认节点 ID 或全局变量使用 VARIABLE_NODE_ID',
            });
          } else {
            // 跨作用域数据引用拦截：外层节点不得直接引用容器内部子节点（容器自身自定义输出引用其直接子节点除外）
            const curParent = String((n as Record<string, unknown>).parentNodeId ?? '');
            const targetParent = String((targetNode as Record<string, unknown>).parentNodeId ?? '');
            if (targetParent !== '' && curParent !== targetParent && targetParent !== n.nodeId) {
              issues.push({
                code: 'cross_scope_reference',
                severity: 'error',
                where: `${n.nodeId}.${inp.key}`,
                message: `禁止跨作用域引用容器 "${targetParent}" 内部节点 "${refNodeId}.${refOutKey}"（FastGPT 外层节点无法直接读取循环体内部输出）`,
                fix: `请在容器 "${targetParent}" 上通过 outputs 暴露自定义输出，然后改为引用 ["${targetParent}", "<outputKey>"]；如需汇聚全量数组请使用 parallelRun`,
              });
            }
            const targetOutType = outputTypeMap.get(refNodeId)?.get(refOutKey);
            if (!targetOutType) {
              // 含动态输出槽位的节点降级为 warning，避免原生导出误报
              issues.push({
                code: 'reference_output_missing',
                severity: hasDynamicOutNode.has(refNodeId) ? 'warning' : 'error',
                where: `${n.nodeId}.${inp.key}`,
                message: `节点 "${refNodeId}" 未在静态输出表中声明 "${refOutKey}"`,
                fix: `已知输出：${[...(outputTypeMap.get(refNodeId)?.keys() ?? [])].join(', ') || '无'}`,
              });
            } else if (inp.valueType === 'any' && targetOutType !== 'any') {
              autoFixed.push({
                where: `${n.nodeId}.${inp.key}.valueType`,
                from: inp.valueType,
                to: targetOutType,
                reason: `引用 ${refNodeId}.${refOutKey}（${targetOutType}），类型不符会被服务端 zod strip 成 null`,
              });
              inp.valueType = targetOutType;
            }
          }
        }
      }

      // 7. 必填输入判空（排除入口 / hidden / agentGenerated）
      const isHidden = Array.isArray(inp.renderTypeList) && inp.renderTypeList.length === 1 && inp.renderTypeList[0] === 'hidden';
      const isAgentGen = inp.selectedType === 'agentGenerated';
      if (
        inp.required &&
        !ENTRY_TYPES.has(n.flowNodeType) &&
        !isHidden &&
        !isAgentGen &&
        (inp.value === undefined || inp.value === null || inp.value === '')
      ) {
        issues.push({
          code: 'required_input_empty',
          severity: 'error',
          where: `${n.nodeId}.${inp.key}`,
          message: `必填输入 "${inp.key}" 为空`,
          fix: `为 ${n.nodeId}.${inp.key} 填入常量或上游引用`,
        });
      }
    }
  }

  // 8. 连线端点、handle、工具挂载边（selectedTools）与同作用域合法性（A31）
  const TOOL_HOST_TYPES = new Set(['tools', 'agent']);
  const DEDICATED_TOOL_MOUNT_TYPES = new Set([
    'pluginModule',
    'toolParams',
    'tool',
    'toolSet',
    'httpToolSet',
    'mcpToolSet',
    'stopTool',
  ]);
  const NON_TOOL_TARGET_TYPES = new Set([
    'workflowStart',
    'pluginInput',
    'pluginOutput',
    'globalVariable',
    'userGuide',
    'comment',
    'loopStart',
    'loopEnd',
    'loopRunStart',
    'loopRunBreak',
  ]);
  for (const e of edges) {
    const src = nodeMap.get(e.source);
    const tgt = nodeMap.get(e.target);
    if (!src) {
      issues.push({ code: 'edge_source_missing', severity: 'error', where: `${e.source}->${e.target}`, message: `连线起点节点 "${e.source}" 不存在` });
    }
    if (!tgt) {
      issues.push({ code: 'edge_target_missing', severity: 'error', where: `${e.source}->${e.target}`, message: `连线终点节点 "${e.target}" 不存在` });
    }
    if (!e.sourceHandle || !e.targetHandle) {
      issues.push({ code: 'edge_handle_missing', severity: 'error', where: `${e.source}->${e.target}`, message: '连线缺少 sourceHandle 或 targetHandle' });
    }
    const isSelSrc = e.sourceHandle === 'selectedTools';
    const isSelTgt = e.targetHandle === 'selectedTools';
    const hasPrefixedSel =
      (typeof e.sourceHandle === 'string' && e.sourceHandle !== 'selectedTools' && e.sourceHandle.endsWith('-selectedTools')) ||
      (typeof e.targetHandle === 'string' && e.targetHandle !== 'selectedTools' && e.targetHandle.endsWith('-selectedTools'));
    if (hasPrefixedSel || isSelSrc !== isSelTgt) {
      issues.push({
        code: 'tool_edge_invalid_handle',
        severity: 'error',
        where: `${e.source}->${e.target}`,
        message: `工具挂载边 handle 错误（sourceHandle="${e.sourceHandle}", targetHandle="${e.targetHandle}"），必须两端均为精确字面量 "selectedTools"`,
        fix: `改为 {"source":"${e.source}","target":"${e.target}","sourceHandle":"selectedTools","targetHandle":"selectedTools"}（或简写 ["${e.source}","${e.target}","selectedTools"]）`,
      });
    } else if (isSelSrc && isSelTgt && src && tgt) {
      if (!TOOL_HOST_TYPES.has(src.flowNodeType)) {
        issues.push({
          code: 'tool_edge_invalid_source',
          severity: 'error',
          where: `${e.source}->${e.target}`,
          message: `selectedTools 边起点 "${e.source}"（${src.flowNodeType}）不是工具调用节点（仅 tools / agent 支持挂载工具）`,
          fix: '将 selectedTools 边起点改为 toolCall（tools）或 agent 节点',
        });
      }
      if (NON_TOOL_TARGET_TYPES.has(tgt.flowNodeType)) {
        issues.push({
          code: 'tool_edge_invalid_target',
          severity: 'error',
          where: `${e.source}->${e.target}`,
          message: `selectedTools 边终点 "${e.target}"（${tgt.flowNodeType}）不能作为工具被挂载`,
          fix: '将目标改为 pluginModule / toolParams / tool / toolSet / stopTool 或功能节点',
        });
      }
    } else if (!isSelSrc && !isSelTgt && src && tgt && src.flowNodeType === 'tools' && DEDICATED_TOOL_MOUNT_TYPES.has(tgt.flowNodeType)) {
      issues.push({
        code: 'tool_edge_wrong_handle',
        severity: 'error',
        where: `${e.source}->${e.target}`,
        message: `工具调用节点 "${e.source}" 挂载工具节点 "${e.target}"（${tgt.flowNodeType}）误用了普通流程边，必须使用 selectedTools 边`,
        fix: `简写 DSL 改为 ["${e.source}","${e.target}","selectedTools"]，原生边将 sourceHandle 和 targetHandle 均设为 "selectedTools"`,
      });
    }
    if (src && tgt) {
      const srcParent = String((src as Record<string, unknown>).parentNodeId ?? '');
      const tgtParent = String((tgt as Record<string, unknown>).parentNodeId ?? '');
      if (srcParent !== tgtParent) {
        let detailMsg: string;
        if (tgtParent === e.source) {
          detailMsg = `禁止从容器 "${e.source}" 连向内部子节点 "${e.target}"（FastGPT 通过 childrenNodeIdList 自动触发循环起点，跨作用域连边会导致运行时只跑 1 次或报 parallel_task_not_reach_end）`;
        } else if (srcParent === e.target) {
          detailMsg = `禁止从循环体内部 "${e.source}" 连回容器 "${e.target}"（闭环边会导致外层容器永远等待而空回答或任务失败）`;
        } else {
          detailMsg = `节点 "${e.source}"（作用域：${srcParent || 'root'}）与 "${e.target}"（作用域：${tgtParent || 'root'}）不在同一流程作用域，FastGPT 禁止跨作用域连边`;
        }
        issues.push({
          code: 'container_cross_scope_edge',
          severity: 'error',
          where: `${e.source}->${e.target}`,
          message: detailMsg,
          fix: `删除跨作用域边 ${e.source}->${e.target}；正确结构：外层连 上游→容器→下游，内层只连 循环起点→循环体[→loopEnd]`,
        });
      }
    }
  }

  // 8.5 孤立可执行节点提醒（有连线的工作流中，非入口且无任何入边的节点运行时不会被触发）
  if (edges.length > 0) {
    const incomingTargets = new Set(edges.map((e) => e.target));
    const NON_EXEC_OR_MOUNT_TYPES = new Set([
      ...ENTRY_TYPES,
      'comment',
      'userGuide',
      'tool',
      'toolSet',
      'appModule',
      'pluginModule',
      'toolParams',
      'httpToolSet',
      'mcpToolSet',
    ]);
    for (const n of nodes) {
      if (NON_EXEC_OR_MOUNT_TYPES.has(n.flowNodeType)) continue;
      if (!incomingTargets.has(n.nodeId)) {
        issues.push({
          code: 'unreachable_node',
          severity: 'warning',
          where: n.nodeId,
          message: `节点 "${n.nodeId}"（${n.name || n.flowNodeType}）没有任何入边，运行时永远不会被执行`,
          fix: `请确认是否漏连上游到 "${n.nodeId}" 的执行边`,
        });
      }
    }
  }

  // 9. chatConfig.scheduledTriggerConfig 定时配置校验（A24/R2）
  const sched = opts.chatConfig?.scheduledTriggerConfig as Partial<ScheduledTriggerConfig> | undefined;
  if (sched && typeof sched === 'object' && sched.cronString) {
    for (const msg of validateCronConfig(sched)) {
      issues.push({
        code: 'invalid_cron_config',
        severity: 'error',
        where: 'chatConfig.scheduledTriggerConfig',
        message: msg,
        fix: '示例：{"cronString":"0 */5 * * *","timezone":"Asia/Shanghai","defaultPrompt":""}',
      });
    }
  }

  // 10. A60：检查 chatConfig.welcomeText / welcomeConfig.welcomeText 静态开场白中的 {{变量}} 占位符裸露风险
  const welcomeCandidates: Array<[string, unknown]> = [
    ['chatConfig.welcomeText', opts.chatConfig?.welcomeText],
    [
      'chatConfig.welcomeConfig.welcomeText',
      (opts.chatConfig?.welcomeConfig as Record<string, unknown> | undefined)?.welcomeText,
    ],
  ];
  for (const [where, val] of welcomeCandidates) {
    if (typeof val === 'string' && /\{\{[^}]+\}\}/.test(val)) {
      issues.push({
        code: 'welcome_text_uninterpolated_var',
        severity: 'warning',
        where,
        message: 'FastGPT 静态开场白不支持 {{...}} 变量插值，免登录分享页及对话窗口会原样把占位符展示给终端用户 (A60)',
        fix: '去掉开场白中的 {{...}} 占位符；如需按用户名动态问候，请在工作流对话节点内实现',
      });
    }
  }

  // 11. A67：检查 chatConfig.chatInputGuide.textList（该字段不会被应用发布接口落库，需走独立 inputGuide 接口）
  const inputGuide = opts.chatConfig?.chatInputGuide as Record<string, unknown> | undefined;
  if (inputGuide && typeof inputGuide === 'object' && Array.isArray(inputGuide.textList) && inputGuide.textList.length > 0) {
    issues.push({
      code: 'input_guide_textlist_ignored',
      severity: 'warning',
      where: 'chatConfig.chatInputGuide.textList',
      message: `chatConfig.chatInputGuide.textList（共 ${inputGuide.textList.length} 条）不会被应用保存/发布接口落库，服务端仅保留 open 与 customUrl (A67)`,
      fix: '请改用 fastgpt wf guide sync <appId> --file <词库文件> 写入输入引导词汇表',
    });
  }

  const errors = issues.filter((i) => i.severity === 'error').map((i) => `${i.where}: ${i.message}`);
  const warnings = issues.filter((i) => i.severity === 'warning').map((i) => `${i.where}: ${i.message}`);

  return {
    ok: errors.length === 0,
    nodes,
    edges,
    autoFixed,
    errors,
    warnings,
    issues,
  };
}

/** 剥离纯 UI 坐标/样式噪声（wf get 默认输出，节省 55% LLM 上下文） */
export function stripUiNoise(nodes: FlowNode[]): Array<Record<string, unknown>> {
  return nodes.map((n) => ({
    nodeId: n.nodeId,
    name: n.name,
    flowNodeType: n.flowNodeType,
    ...((n as Record<string, unknown>).pluginId ? { pluginId: (n as Record<string, unknown>).pluginId } : {}),
    ...((n as Record<string, unknown>).parentNodeId ? { parentNodeId: (n as Record<string, unknown>).parentNodeId } : {}),
    inputs: (n.inputs ?? []).map((i) => ({
      key: i.key,
      valueType: i.valueType,
      ...(i.selectedType ? { selectedType: i.selectedType } : {}),
      ...(i.value !== undefined ? { value: i.value } : {}),
    })),
    outputs: (n.outputs ?? []).map((o) => ({
      ...(o.id ? { id: o.id } : {}),
      key: o.key,
      valueType: o.valueType,
    })),
  }));
}

/** 服务端落库必然剥离的无害纯展示元字段（不判 data_loss） */
const BENIGN_NODE_FIELDS = new Set([
  'showSourceHandle', 'showTargetHandle', 'forbidDelete', 'unique', 'isTool',
  'templateType', 'showStatus', 'colorSchema', 'intro', 'toolDescription', 'isFolder', 'version',
  'nodeStyle',
]);
const BENIGN_INPUT_FIELDS = new Set(['id', 'maxLen', 'min', 'max', 'placeholder', 'description']);

function isHiddenNodeInput(inp?: FlowNodeIO): boolean {
  if (!inp) return false;
  if (inp.selectedType === 'hidden') return true;
  if (Array.isArray(inp.renderTypeList) && inp.renderTypeList.length === 1 && inp.renderTypeList[0] === 'hidden') {
    return true;
  }
  return false;
}

/** A62：规范化 datasets 输入值，仅保留语义关键的 datasetId（忽略服务端补充/重排的 avatar/name/vectorModel 等展示字段） */
function normalizeDatasetsInputValue(val: unknown): unknown {
  if (!Array.isArray(val)) return val;
  return val.map((item) => {
    if (typeof item === 'string') return item.split(':')[0]?.trim() || item;
    if (item && typeof item === 'object') {
      const rec = item as Record<string, unknown>;
      const id = rec.datasetId ?? rec.id ?? rec._id;
      if (typeof id === 'string' && id.trim()) return id.trim();
    }
    return item;
  });
}

/** A69：规范化 fileSelectConfig，忽略服务端自动补齐的默认 false/undefined 布尔字段差异 */
function normalizeFileSelectConfig(val: unknown): Record<string, unknown> {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return {};
  const rec = val as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  const boolKeys = [
    'canSelectFile',
    'canSelectImg',
    'canSelectVideo',
    'canSelectAudio',
    'canSelectCustomFileExtension',
  ] as const;
  for (const k of boolKeys) {
    if (rec[k] === true) out[k] = true;
  }
  if (Array.isArray(rec.customFileExtensionList) && rec.customFileExtensionList.length > 0) {
    out.customFileExtensionList = [...rec.customFileExtensionList].sort();
  }
  if (typeof rec.maxFiles === 'number' && rec.maxFiles > 0 && Object.keys(out).length > 0) {
    out.maxFiles = rec.maxFiles;
  }
  return out;
}

export interface WorkflowDiffResult {
  ok: boolean;
  verdict: 'clean' | 'benign_migration' | 'data_loss';
  addedNodes: string[];
  removedNodes: string[];
  stripped: string[];
  injected: string[];
  changed: string[];
  whitelistedCount: number;
  edgeDelta: number;
}

/** 5 分类落库对比（带无害白名单与 data_loss 精准拦截，含关键 chatConfig 比对） */
export function diffWorkflow(
  submitted: { nodes: FlowNode[]; edges: FlowEdge[]; chatConfig?: Record<string, unknown> },
  stored: { nodes: FlowNode[]; edges: FlowEdge[]; chatConfig?: Record<string, unknown> },
): WorkflowDiffResult {
  const sMap = new Map((submitted.nodes ?? []).map((n) => [n.nodeId, n]));
  const tMap = new Map((stored.nodes ?? []).map((n) => [n.nodeId, n]));

  const addedNodes = [...tMap.keys()].filter((id) => !sMap.has(id));
  const removedNodes = [...sMap.keys()].filter((id) => !tMap.has(id));
  const stripped: string[] = [];
  const injected: string[] = [];
  const changed: string[] = [];
  let whitelistedCount = 0;

  for (const [id, sub] of sMap) {
    const sto = tMap.get(id);
    if (!sto) continue;

    for (const k of new Set([...Object.keys(sub), ...Object.keys(sto)])) {
      if (k === 'inputs' || k === 'outputs' || k === 'position') continue;
      if (k in sub && !(k in sto)) {
        if (BENIGN_NODE_FIELDS.has(k)) {
          whitelistedCount++;
        } else {
          stripped.push(`nodes[${id}].${k}`);
        }
      } else if (!(k in sub) && k in sto) {
        if (k === 'catchError') whitelistedCount++;
        else injected.push(`nodes[${id}].${k}`);
      } else if (JSON.stringify((sub as any)[k]) !== JSON.stringify((sto as any)[k])) {
        changed.push(`nodes[${id}].${k}`);
      }
    }

    const subIn = new Map((sub.inputs ?? []).map((i) => [i.key, i]));
    const stoIn = new Map((sto.inputs ?? []).map((i) => [i.key, i]));
    for (const k of subIn.keys()) if (!stoIn.has(k)) stripped.push(`nodes[${id}].inputs[${k}]`);
    for (const k of stoIn.keys()) if (!subIn.has(k)) injected.push(`nodes[${id}].inputs[${k}]`);
    for (const [k, a] of subIn) {
      const b = stoIn.get(k);
      if (!b) continue;
      for (const f of new Set([...Object.keys(a), ...Object.keys(b)])) {
        if (JSON.stringify((a as any)[f]) === JSON.stringify((b as any)[f])) continue;
        if (f in a && !(f in b) && BENIGN_INPUT_FIELDS.has(f)) {
          whitelistedCount++;
        } else if (f === 'value') {
          // A69：隐藏输入的 null 与 undefined 视为语义等价（防止 auto_save 补 null 触发假分裂告警）
          if (
            (isHiddenNodeInput(a) || isHiddenNodeInput(b)) &&
            (a.value === undefined || a.value === null) &&
            (b.value === undefined || b.value === null)
          ) {
            whitelistedCount++;
            continue;
          }
          // A62：datasets 数组按 datasetId 集合做语义比对，忽略服务端补齐/重排的展示元字段
          if (
            k === 'datasets' &&
            JSON.stringify(normalizeDatasetsInputValue(a.value)) ===
              JSON.stringify(normalizeDatasetsInputValue(b.value))
          ) {
            whitelistedCount++;
            continue;
          }
          changed.push(`nodes[${id}].inputs[${k}].value`);
        } else if (f in a && !(f in b)) {
          stripped.push(`nodes[${id}].inputs[${k}].${f}`);
        }
      }
    }
  }

  // 关键 chatConfig 配置比对（防止 scheduledTriggerConfig / variables 等被服务端静默丢弃）
  if (submitted.chatConfig && stored.chatConfig) {
    const subCfg = submitted.chatConfig;
    const stoCfg = stored.chatConfig;
    for (const k of ['scheduledTriggerConfig', 'variables', 'fileSelectConfig', 'welcomeText'] as const) {
      const hasSub = subCfg[k] !== undefined && subCfg[k] !== null;
      const hasSto = stoCfg[k] !== undefined && stoCfg[k] !== null;
      if (k === 'fileSelectConfig') {
        // A69：忽略服务端补齐默认 false 开关与默认 maxFiles 造成的无害差异
        const normSub = normalizeFileSelectConfig(subCfg[k]);
        const normSto = normalizeFileSelectConfig(stoCfg[k]);
        if (JSON.stringify(normSub) === JSON.stringify(normSto)) {
          if (JSON.stringify(subCfg[k]) !== JSON.stringify(stoCfg[k])) whitelistedCount++;
          continue;
        }
        if (hasSub && !hasSto && Object.keys(normSub).length > 0) {
          stripped.push(`chatConfig.${k}`);
        } else {
          changed.push(`chatConfig.${k}`);
        }
        continue;
      }
      if (hasSub && !hasSto) {
        stripped.push(`chatConfig.${k}`);
      } else if (hasSub && hasSto && JSON.stringify(subCfg[k]) !== JSON.stringify(stoCfg[k])) {
        changed.push(`chatConfig.${k}`);
      }
    }
  }

  const edgeDelta = (stored.edges?.length ?? 0) - (submitted.edges?.length ?? 0);
  const hasLoss = removedNodes.length > 0 || stripped.length > 0;
  const hasDiff = hasLoss || addedNodes.length > 0 || injected.length > 0 || changed.length > 0 || edgeDelta !== 0;

  return {
    ok: !hasLoss,
    verdict: hasLoss ? 'data_loss' : hasDiff ? 'benign_migration' : 'clean',
    addedNodes,
    removedNodes,
    stripped,
    injected,
    changed,
    whitelistedCount,
    edgeDelta,
  };
}

/** 自动生成中文语义版本摘要 */
export function summarizeWorkflowChange(
  prev: { nodes: FlowNode[]; edges: FlowEdge[] } | null,
  next: { nodes: FlowNode[]; edges: FlowEdge[] },
): string {
  if (!prev) return `初始化工作流（${next.nodes.length} 节点）`;
  const d = diffWorkflow(prev, next);
  const parts: string[] = [];
  if (d.addedNodes.length) parts.push(`新增节点(${d.addedNodes.length})`);
  if (d.removedNodes.length) parts.push(`删除节点(${d.removedNodes.length})`);
  if (d.changed.length) parts.push(`调整参数(${d.changed.length}处)`);
  if (d.edgeDelta !== 0) parts.push(`连线${d.edgeDelta > 0 ? '+' : ''}${d.edgeDelta}`);
  return parts.length > 0 ? parts.join('、') : '内容微调';
}

export interface PushChangeSummary {
  nodeCount: string;
  edgeCount?: string;
  addedNodes?: string[];
  removedNodes?: string[];
  modelId?: Array<{ nodeId: string; name?: string; from: string | null; to: string | null }>;
  variables?: string;
  variablesAdded?: string[];
  variablesRemoved?: string[];
  cron?: string;
  changedFields?: string[];
}

function extractNodeModelMap(nodes: FlowNode[]): Map<string, { name?: string; modelId: string | null }> {
  const map = new Map<string, { name?: string; modelId: string | null }>();
  for (const n of nodes) {
    const inp = (n.inputs ?? []).find((i) => i.key === 'modelId' || i.key === 'model');
    if (inp && typeof inp.value === 'string' && inp.value.trim()) {
      map.set(n.nodeId, { name: n.name, modelId: inp.value.trim() });
    }
  }
  return map;
}

function formatCronBrief(chatConfig?: Record<string, unknown> | null): string {
  const sc = chatConfig?.scheduledTriggerConfig as Partial<ScheduledTriggerConfig> | undefined;
  if (!sc || !sc.cronString || !String(sc.cronString).trim()) return '(空)';
  const tz = sc.timezone ? ` (${sc.timezone})` : '';
  return `${String(sc.cronString).trim()}${tz}`;
}

/** A50：构造 wf push 更新前后的结构化变更摘要，防止模型/变量/定时/节点被静默覆盖 */
export function buildPushChangeSummary(
  prev: { nodes: FlowNode[]; edges: FlowEdge[]; chatConfig?: Record<string, unknown> },
  next: { nodes: FlowNode[]; edges: FlowEdge[]; chatConfig?: Record<string, unknown> },
): PushChangeSummary {
  const diff = diffWorkflow(prev, next);
  const summary: PushChangeSummary = {
    nodeCount: `${prev.nodes.length} → ${next.nodes.length}`,
  };
  if (prev.edges.length !== next.edges.length) {
    summary.edgeCount = `${prev.edges.length} → ${next.edges.length}`;
  }
  if (diff.addedNodes.length > 0) summary.addedNodes = diff.addedNodes;
  if (diff.removedNodes.length > 0) summary.removedNodes = diff.removedNodes;

  const prevModels = extractNodeModelMap(prev.nodes);
  const nextModels = extractNodeModelMap(next.nodes);
  const modelChanges: Array<{ nodeId: string; name?: string; from: string | null; to: string | null }> = [];
  for (const nodeId of new Set([...prevModels.keys(), ...nextModels.keys()])) {
    const a = prevModels.get(nodeId);
    const b = nextModels.get(nodeId);
    const fromVal = a?.modelId ?? null;
    const toVal = b?.modelId ?? null;
    if (fromVal !== toVal) {
      modelChanges.push({
        nodeId,
        ...(b?.name || a?.name ? { name: b?.name || a?.name } : {}),
        from: fromVal,
        to: toVal,
      });
    }
  }
  if (modelChanges.length > 0) summary.modelId = modelChanges;

  const prevVars = Array.isArray(prev.chatConfig?.variables)
    ? (prev.chatConfig!.variables as Array<Record<string, unknown>>)
    : [];
  const nextVars = Array.isArray(next.chatConfig?.variables)
    ? (next.chatConfig!.variables as Array<Record<string, unknown>>)
    : [];
  const prevVarKeys = new Set(prevVars.map((v) => String(v?.key ?? '')).filter(Boolean));
  const nextVarKeys = new Set(nextVars.map((v) => String(v?.key ?? '')).filter(Boolean));
  const varsAdded = [...nextVarKeys].filter((k) => !prevVarKeys.has(k));
  const varsRemoved = [...prevVarKeys].filter((k) => !nextVarKeys.has(k));
  if (
    prevVars.length !== nextVars.length ||
    varsAdded.length > 0 ||
    varsRemoved.length > 0 ||
    JSON.stringify(prevVars) !== JSON.stringify(nextVars)
  ) {
    summary.variables = `${prevVars.length} → ${nextVars.length}`;
    if (varsAdded.length > 0) summary.variablesAdded = varsAdded;
    if (varsRemoved.length > 0) summary.variablesRemoved = varsRemoved;
  }

  const prevCronRaw = prev.chatConfig?.scheduledTriggerConfig ?? null;
  const nextCronRaw = next.chatConfig?.scheduledTriggerConfig ?? null;
  if (JSON.stringify(prevCronRaw) !== JSON.stringify(nextCronRaw)) {
    summary.cron = `${formatCronBrief(prev.chatConfig)} → ${formatCronBrief(next.chatConfig)}`;
  }

  if (diff.changed.length > 0) {
    summary.changedFields = diff.changed.slice(0, 20);
  }
  return summary;
}

export interface DraftPublishDivergence {
  diverged: boolean;
  draftNodes: number;
  publishNodes: number;
  addedInPublish: string[];
  removedInPublish: string[];
  stripped: string[];
  injected: string[];
  changed: string[];
  edgeDelta: number;
}

/** A56：比对编辑态草稿（app/detail）与最新正式发布态（version/latest），精准检测双态分裂 */
export function detectDraftPublishDivergence(
  draft: { nodes: FlowNode[]; edges: FlowEdge[]; chatConfig?: Record<string, unknown> },
  publish: { nodes: FlowNode[]; edges: FlowEdge[]; chatConfig?: Record<string, unknown> },
): DraftPublishDivergence {
  const diff = diffWorkflow(draft, publish);
  const diverged =
    diff.addedNodes.length > 0 ||
    diff.removedNodes.length > 0 ||
    diff.stripped.length > 0 ||
    diff.injected.length > 0 ||
    diff.changed.length > 0 ||
    diff.edgeDelta !== 0;
  return {
    diverged,
    draftNodes: draft.nodes.length,
    publishNodes: publish.nodes.length,
    addedInPublish: diff.addedNodes,
    removedInPublish: diff.removedNodes,
    stripped: diff.stripped,
    injected: diff.injected,
    changed: diff.changed,
    edgeDelta: diff.edgeDelta,
  };
}
