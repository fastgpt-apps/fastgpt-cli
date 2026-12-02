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
import type { FlowEdge, FlowNode } from './nodes.ts';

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

/** 离线规范化 + 静态契约校验（支持按 DslSnapshot 校验节点在目标版本是否受支持） */
export function validateWorkflow(
  nodesIn: FlowNode[],
  edgesIn: FlowEdge[],
  opts: { snapshot?: DslSnapshot | null } = {},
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

    const outMap = new Map<string, string>();
    for (const o of n.outputs ?? []) {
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

    for (const inp of n.inputs ?? []) {
      // 2. HTTP 拼写错误拦截
      if (n.flowNodeType === 'httpRequest468' && inp.key === 'system_httpHeaders') {
        issues.push({
          code: 'http_headers_typo',
          severity: 'error',
          where: `${n.nodeId}.system_httpHeaders`,
          message: 'HTTP 节点请求头字段名应为单数 system_httpHeader，复数会被服务端静默丢弃',
          fix: '将 system_httpHeaders 改为 system_httpHeader',
        });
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

      // 4. canEdit 动态输入填常量检测（前端只渲染引用选择器 → 常量会变空占位报红）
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

      // 5. datasetSearch 标签过滤基本契约检查
      if (inp.key === 'collectionFilterMatch' && inp.value && typeof inp.value === 'object' && !Array.isArray(inp.value)) {
        const f = inp.value as Record<string, unknown>;
        if ('tags' in f && !('conditions' in f)) {
          issues.push({
            code: 'tag_filter_legacy_shape',
            severity: 'error',
            where: `${n.nodeId}.collectionFilterMatch`,
            message: '检测到旧版 legacy 标签过滤形状（{tags:{}}），商业版 v4.17+ 需使用 structured conditions 结构',
            fix: '改用 { open: true, conditions: [...] } 并检查 op 带 $ 前缀（如 $in / $contains）',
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
          }
        }
      }

      // 6. 引用合法性 & valueType 自动对齐
      if (Array.isArray(inp.value) && inp.value.length === 2 && typeof inp.value[0] === 'string') {
        const [refNodeId, refOutKey] = inp.value as [string, string];
        if (refNodeId !== 'VARIABLE_NODE_ID') {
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

  // 8. 连线端点与 handle 合法性
  for (const e of edges) {
    if (!nodeMap.has(e.source)) {
      issues.push({ code: 'edge_source_missing', severity: 'error', where: `${e.source}->${e.target}`, message: `连线起点节点 "${e.source}" 不存在` });
    }
    if (!nodeMap.has(e.target)) {
      issues.push({ code: 'edge_target_missing', severity: 'error', where: `${e.source}->${e.target}`, message: `连线终点节点 "${e.target}" 不存在` });
    }
    if (!e.sourceHandle || !e.targetHandle) {
      issues.push({ code: 'edge_handle_missing', severity: 'error', where: `${e.source}->${e.target}`, message: '连线缺少 sourceHandle 或 targetHandle' });
    }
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
  'showSourceHandle', 'showTargetHandle', 'forbidDelete', 'unique',
  'templateType', 'showStatus', 'colorSchema', 'intro', 'toolDescription', 'isFolder', 'version',
]);
const BENIGN_INPUT_FIELDS = new Set(['id', 'maxLen', 'min', 'max', 'placeholder', 'description']);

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

/** 5 分类落库对比（带无害白名单与 data_loss 精准拦截） */
export function diffWorkflow(
  submitted: { nodes: FlowNode[]; edges: FlowEdge[] },
  stored: { nodes: FlowNode[]; edges: FlowEdge[] },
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
          changed.push(`nodes[${id}].inputs[${k}].value`);
        } else if (f in a && !(f in b)) {
          stripped.push(`nodes[${id}].inputs[${k}].${f}`);
        }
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
