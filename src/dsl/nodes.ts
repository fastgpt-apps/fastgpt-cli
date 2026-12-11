/**
 * 36 节点统一注册表（Single Source of Truth）。
 *
 * 架构升级：
 * 1. 构造器、必填字段、引用字段、输出清单、示例合二为一 → `fastgpt schema` 100% 覆盖 36/36 节点
 * 2. 仅对节点声明的 `refFields` 展开 "nodeId:outputKey" 简写 → 彻底修复 v1 冒号正则误伤模型名(qwen2:7b)的 Bug
 * 3. 与 DslVersionStore 联动 → 根据当前账号活跃快照标注节点在目标实例版本中的支持情况
 */
import type { DslSnapshot } from '../infra/dsl-store.ts';
import { cliError, suggestClosest } from '../core/errors.ts';

export type NodeCategory =
  | 'entry'
  | 'ai'
  | 'dataset'
  | 'logic'
  | 'code'
  | 'tool'
  | 'interactive'
  | 'container'
  | 'utility';

export interface FlowNodeIO {
  key: string;
  label?: string;
  valueType: string;
  renderTypeList?: string[];
  selectedType?: string;
  required?: boolean;
  value?: unknown;
  canEdit?: boolean;
  toolDescription?: string;
  type?: string;
  [k: string]: unknown;
}

export interface FlowNode {
  nodeId: string;
  name: string;
  flowNodeType: string;
  position: { x: number; y: number };
  inputs: FlowNodeIO[];
  outputs: FlowNodeIO[];
  [k: string]: unknown;
}

export interface FlowEdge {
  source: string;
  target: string;
  sourceHandle: string;
  targetHandle: string;
}

export interface NodeSpec {
  type: string;
  flowNodeType: string;
  category: NodeCategory;
  summary: string;
  requiredFields: string[];
  optionalFields: Record<string, string>;
  /** 明确声明哪些字段接受 "nodeId:outputKey" 引用简写，绝不误伤 model / name / url */
  refFields: string[];
  outputs: string[];
  example: Record<string, unknown>;
  build: (id: string, opts: Record<string, unknown>) => FlowNode;
}

/** 生成标准 VARP 变量引用：{{$nodeId.outputKey$}} */
export function VARP(nodeId: string, outputKey: string): string {
  return `{{$${nodeId}.${outputKey}$}}`;
}

/** 规范化单路引用：["n_start","userChatInput"] 或 "n_start:userChatInput" */
export function normalizeRef(v: unknown): [string, string] | unknown {
  if (Array.isArray(v) && v.length === 2) return v;
  if (typeof v === 'string' && /^[\w-]+:[\w-]+$/.test(v)) {
    const [n, o] = v.split(':');
    return [n!, o!];
  }
  return v;
}

/** A55：规范化多路文件引用列表（如 chatNode.fileUrlList），统一输出 Array<[nodeId, outputKey]> */
export function normalizeMultiRefList(v: unknown): Array<[string, string]> | unknown {
  if (typeof v === 'string') {
    const norm = normalizeRef(v);
    if (Array.isArray(norm) && norm.length === 2) return [norm as [string, string]];
    return v;
  }
  if (!Array.isArray(v)) return v;
  // 单个二元引用元组 ["n_start", "userFiles"]（元素不含冒号简写）→ 包装为 [["n_start", "userFiles"]]
  if (
    v.length === 2 &&
    typeof v[0] === 'string' &&
    typeof v[1] === 'string' &&
    !/^[\w-]+:[\w-]+$/.test(v[0]) &&
    !/^[\w-]+:[\w-]+$/.test(v[1])
  ) {
    return [[v[0], v[1]]];
  }
  return v.map((item) => normalizeRef(item));
}

/** 自动生成合法 handle 的连线构造器（支持 selectedTools 工具挂载边） */
export function edge(source: string, target: string, sourceHandleSuffix?: string): FlowEdge {
  if (sourceHandleSuffix === 'selectedTools') {
    return { source, target, sourceHandle: 'selectedTools', targetHandle: 'selectedTools' };
  }
  const sourceHandle = sourceHandleSuffix
    ? `${source}-source-${sourceHandleSuffix}`
    : `${source}-source-right`;
  const targetHandle = `${target}-target-left`;
  return { source, target, sourceHandle, targetHandle };
}

function refInput(key: string, label: string, valueType: string, val: unknown, required = true): FlowNodeIO {
  const norm = normalizeRef(val);
  const isRef = Array.isArray(norm) && norm.length === 2;
  return {
    key,
    label,
    valueType,
    renderTypeList: isRef ? ['reference', 'input'] : ['input', 'reference'],
    selectedType: isRef ? 'reference' : 'input',
    required,
    value: norm ?? '',
  };
}

function baseNode(
  id: string,
  flowNodeType: string,
  defaultName: string,
  opts: Record<string, unknown>,
  inputs: FlowNodeIO[],
  outputs: FlowNodeIO[],
  extra: Record<string, unknown> = {},
): FlowNode {
  const defaultIntro =
    [...NODE_REGISTRY.values()].find((s) => s.flowNodeType === flowNodeType)?.summary?.split('（')[0]?.trim() ||
    defaultName;
  return {
    nodeId: id,
    name: (opts.name as string) || defaultName,
    // 默认补齐简短中文 intro，避免 CLI 生成的节点在画布上显示「节点缺少介绍」
    intro: typeof opts.intro === 'string' && opts.intro.trim() ? opts.intro : defaultIntro,
    flowNodeType,
    position: (opts.position as { x: number; y: number }) || { x: 0, y: 0 },
    ...(opts.parent ? { parentNodeId: String(opts.parent) } : {}),
    inputs,
    // 关键修复 A29：服务端 zod 强制要求 outputs[].id 为 string，统一自动补齐 id = key
    outputs: outputs.map((o) => ({ id: o.id ?? o.key, ...o })),
    ...extra,
  };
}

const NODE_REGISTRY = new Map<string, NodeSpec>();

function defineNode(spec: NodeSpec): NodeSpec {
  NODE_REGISTRY.set(spec.type, spec);
  return spec;
}

// ---------- 1. 入口与全局 ----------
defineNode({
  type: 'start',
  flowNodeType: 'workflowStart',
  category: 'entry',
  summary: '工作流起始节点（接收用户提问与可选文件列表）',
  requiredFields: [],
  optionalFields: { withFiles: 'boolean（开启后增加 userFiles 输出）', name: 'string' },
  refFields: [],
  outputs: ['userChatInput', 'userFiles?'],
  example: { id: 'n_start', type: 'start', withFiles: false },
  build: (id, o) =>
    baseNode(
      id,
      'workflowStart',
      '流程开始',
      o,
      [],
      [
        { key: 'userChatInput', label: '用户问题', valueType: 'string', type: 'static' },
        ...(o.withFiles ? [{ key: 'userFiles', label: '用户文件', valueType: 'arrayString', type: 'static' }] : []),
      ],
    ),
});

defineNode({
  type: 'pluginInput',
  flowNodeType: 'pluginInput',
  category: 'entry',
  summary: '插件/工具工作流入口节点（4.18 契约：入参同时写入 inputs 与 outputs）',
  requiredFields: [],
  optionalFields: { params: 'Array<{key,valueType?,required?,label?,desc?}>' },
  refFields: [],
  outputs: ['<param.key>'],
  example: {
    id: 'n_in',
    type: 'pluginInput',
    params: [{ key: 'query', valueType: 'string', required: true, label: '检索问题' }],
  },
  build: (id, o) => {
    const params = Array.isArray(o.params) ? (o.params as Array<Record<string, unknown>>) : [];
    const inputs: FlowNodeIO[] = params.map((p) => ({
      key: String(p.key),
      label: String(p.label || p.desc || p.key),
      valueType: String(p.valueType || 'string'),
      required: p.required !== false,
      selectedType: 'input',
      renderTypeList: ['input'],
      ...(p.desc || p.description ? { description: String(p.desc || p.description) } : {}),
    }));
    const outputs: FlowNodeIO[] = params.map((p) => ({
      id: String(p.key),
      key: String(p.key),
      type: 'static',
      valueType: String(p.valueType || 'string'),
      label: String(p.label || p.desc || p.key),
    }));
    return baseNode(id, 'pluginInput', '输入', o, inputs, outputs, {
      avatar: 'core/workflow/template/pluginInput',
    });
  },
});

defineNode({
  type: 'pluginOutput',
  flowNodeType: 'pluginOutput',
  category: 'entry',
  summary: '插件/工具工作流出口节点，将上游输出映射为工具返回值',
  requiredFields: ['from'],
  optionalFields: {
    key: 'string（单输出时的键名，默认 result）',
    valueType: 'string（单输出时的值类型，默认 string）',
    outputs: 'Array<{key,from,valueType?,label?}>',
  },
  refFields: ['from'],
  outputs: [],
  example: { id: 'n_out', type: 'pluginOutput', from: 'n_code:result' },
  build: (id, o) => {
    const outs = Array.isArray(o.outputs) ? (o.outputs as Array<Record<string, unknown>>) : null;
    if (!outs && !o.from) throw cliError('bad_usage', { message: 'pluginOutput 需要 from 或 outputs' });
    const makeOutInput = (key: string, label: string, valueType: string, val: unknown): FlowNodeIO => {
      const norm = normalizeRef(val);
      const isRef = Array.isArray(norm) && norm.length === 2;
      return {
        key,
        label,
        valueType,
        required: true,
        selectedType: isRef ? 'reference' : 'input',
        renderTypeList: isRef ? ['agentGenerated', 'reference'] : ['input', 'reference'],
        value: norm ?? '',
      };
    };
    const inputs: FlowNodeIO[] = outs
      ? outs.map((item) =>
          makeOutInput(
            String(item.key),
            String(item.label || item.key),
            String(item.valueType || 'string'),
            item.from,
          ),
        )
      : [
          makeOutInput(
            String(o.key || 'result'),
            String(o.label || '结果'),
            String(o.valueType || 'string'),
            o.from,
          ),
        ];
    return baseNode(id, 'pluginOutput', '输出', o, inputs, [], {
      avatar: 'core/workflow/template/pluginOutput',
    });
  },
});

/** 将简写全局变量项规范化为 FastGPT 4.18 chatConfig.variables 条目 */
export function normalizeChatConfigVariable(v: Record<string, unknown>): Record<string, unknown> {
  const key = String(v.key ?? '').trim();
  const valueType = String(v.valueType || 'string');
  const hasDefault = v.defaultValue !== undefined && v.defaultValue !== null;
  // FastGPT 4.18：带 defaultValue 且未显式指定 type 时用 custom（内部默认值）或 input（允许调用方 --vars 覆盖且有 defaultValue）
  const varType = String(v.type || 'input');
  return {
    id: String(v.id || key),
    key,
    label: String(v.label || key),
    type: varType,
    valueType,
    required: Boolean(v.required ?? false),
    description: String(v.description ?? v.desc ?? ''),
    ...(hasDefault ? { defaultValue: v.defaultValue } : {}),
    ...(Array.isArray(v.enums) ? { enums: v.enums } : {}),
  };
}

defineNode({
  type: 'globalVariable',
  flowNodeType: 'globalVariable',
  category: 'entry',
  summary:
    '全局变量声明节点（A37：自动展开 outputs、同步写入 chatConfig.variables，并将对本节点的引用桥接为 VARIABLE_NODE_ID 以在 4.18 运行时生效）',
  requiredFields: [],
  optionalFields: {
    variables: 'Array<{key,valueType?,defaultValue?,label?,required?,type?,description?}>',
  },
  refFields: [],
  outputs: ['<var.key>'],
  example: {
    id: 'n_vars',
    type: 'globalVariable',
    variables: [
      { key: 'kbId', valueType: 'string', defaultValue: 'abc', description: '知识库 ID' },
      { key: 'docLimit', valueType: 'number', defaultValue: 5 },
    ],
  },
  build: (id, o) => {
    const vars = Array.isArray(o.variables)
      ? (o.variables as Array<Record<string, unknown>>).filter((v) => v && typeof v.key === 'string' && v.key.trim())
      : [];
    const outputs: FlowNodeIO[] = vars.map((v) => ({
      id: String(v.key).trim(),
      key: String(v.key).trim(),
      label: String(v.label || v.key).trim(),
      valueType: String(v.valueType || 'string'),
      type: 'static',
    }));
    return baseNode(id, 'globalVariable', '全局变量', o, [], outputs);
  },
});

// ---------- 2. AI 推理与抽取 ----------
defineNode({
  type: 'chat',
  flowNodeType: 'chatNode',
  category: 'ai',
  summary: 'LLM AI 对话节点（不自动写 maxToken/temperature 避免服务端模型不兼容；支持图片/视频/音频/文档多模态开关）',
  requiredFields: ['modelId'],
  optionalFields: {
    systemPrompt: 'string（兼容别名 prompt）',
    userChatInput: 'ref|string（兼容别名 question）',
    quoteQA: 'ref',
    history: 'number',
    isResponseAnswerText: 'boolean',
    vision: 'boolean（图片视觉理解开关，映射 aiChatVision，兼容别名 aiChatVision）',
    video: 'boolean（原生视频理解开关，映射 aiChatVideo，兼容别名 aiChatVideo）',
    audio: 'boolean（音频理解开关，映射 aiChatAudio，兼容别名 aiChatAudio）',
    extractFiles: 'boolean（文档解析提取开关，映射 aiChatExtractFiles，兼容别名 aiChatExtractFiles）',
    fileUrlList: 'ref|ref[]（多模态文件/视频/图片引用列表，如 "n_start:userFiles" 或 ["n_start:userFiles","n_ext:videoFiles"]，兼容别名 files）',
  },
  refFields: ['userChatInput', 'question', 'quoteQA'],
  outputs: ['answerText', 'history'],
  example: {
    id: 'n_chat',
    type: 'chat',
    modelId: '<24位ObjectId>',
    systemPrompt: '你是专业助手',
    userChatInput: 'n_start:userChatInput',
    vision: true,
    fileUrlList: 'n_start:userFiles',
  },
  build: (id, o) => {
    const vision = o.vision ?? o.aiChatVision;
    const video = o.video ?? o.aiChatVideo;
    const audio = o.audio ?? o.aiChatAudio;
    const extractFiles = o.extractFiles ?? o.aiChatExtractFiles;
    const rawFiles = o.fileUrlList ?? o.files;
    const multimodalInputs: FlowNodeIO[] = [
      ...(vision !== undefined
        ? [{ key: 'aiChatVision', label: '', valueType: 'boolean', renderTypeList: ['hidden'], selectedType: 'hidden', value: Boolean(vision) }]
        : []),
      ...(video !== undefined
        ? [{ key: 'aiChatVideo', label: '', valueType: 'boolean', renderTypeList: ['hidden'], selectedType: 'hidden', value: Boolean(video) }]
        : []),
      ...(audio !== undefined
        ? [{ key: 'aiChatAudio', label: '', valueType: 'boolean', renderTypeList: ['hidden'], selectedType: 'hidden', value: Boolean(audio) }]
        : []),
      ...(extractFiles !== undefined
        ? [{ key: 'aiChatExtractFiles', label: '', valueType: 'boolean', renderTypeList: ['hidden'], selectedType: 'hidden', value: Boolean(extractFiles) }]
        : []),
      ...(rawFiles !== undefined
        ? [
            {
              key: 'fileUrlList',
              label: '文件链接',
              valueType: 'arrayString',
              renderTypeList: ['reference'],
              selectedType: 'reference',
              required: false,
              value: normalizeMultiRefList(rawFiles),
            },
          ]
        : []),
    ];
    return baseNode(
      id,
      'chatNode',
      'AI 对话',
      o,
      [
        { key: 'modelId', label: 'AI 模型', valueType: 'string', renderTypeList: ['selectLLMModel', 'reference'], required: true, value: o.modelId ?? '' },
        { key: 'systemPrompt', label: '系统提示词', valueType: 'string', renderTypeList: ['textarea'], value: o.systemPrompt ?? o.prompt ?? '' },
        { key: 'history', label: '聊天记录', valueType: 'chatHistory', renderTypeList: ['numberInput', 'reference'], value: o.history ?? 6 },
        ...multimodalInputs,
        refInput('userChatInput', '用户问题', 'string', o.userChatInput ?? o.question ?? ['n_start', 'userChatInput']),
        ...(o.quoteQA ? [refInput('quoteQA', '引用内容', 'datasetQuote', o.quoteQA, false)] : []),
        { key: 'isResponseAnswerText', label: '返回AI内容', valueType: 'boolean', renderTypeList: ['hidden'], value: o.isResponseAnswerText ?? true },
      ],
      [
        { key: 'answerText', label: 'AI 回复', valueType: 'string', type: 'static' },
        { key: 'history', label: '新的上下文', valueType: 'chatHistory', type: 'static' },
      ],
    );
  },
});

defineNode({
  type: 'agent',
  flowNodeType: 'agent',
  category: 'ai',
  summary: '新一代 Agent 节点（自主规划与工具调度）',
  requiredFields: ['modelId'],
  optionalFields: { systemPrompt: 'string（兼容别名 prompt）', userChatInput: 'ref|string（兼容别名 question）', tools: 'string[]' },
  refFields: ['userChatInput', 'question'],
  outputs: ['answerText'],
  example: { id: 'n_agent', type: 'agent', modelId: '<24位ObjectId>', userChatInput: 'n_start:userChatInput' },
  build: (id, o) =>
    baseNode(
      id,
      'agent',
      'AI Agent',
      o,
      [
        { key: 'modelId', label: 'AI 模型', valueType: 'string', renderTypeList: ['selectLLMModel', 'reference'], required: true, value: o.modelId ?? '' },
        { key: 'systemPrompt', label: '系统提示词', valueType: 'string', renderTypeList: ['textarea'], value: o.systemPrompt ?? o.prompt ?? '' },
        refInput('userChatInput', '用户问题', 'string', o.userChatInput ?? o.question ?? ['n_start', 'userChatInput']),
      ],
      [{ key: 'answerText', label: 'AI 回复', valueType: 'string', type: 'static' }],
    ),
});

defineNode({
  type: 'classify',
  flowNodeType: 'classifyQuestion',
  category: 'ai',
  summary: '问题分类节点（按语义路由到不同分支 handle）',
  requiredFields: ['modelId', 'branches'],
  optionalFields: { userChatInput: 'ref|string（兼容别名 question）', systemPrompt: 'string（兼容别名 prompt）' },
  refFields: ['userChatInput', 'question'],
  outputs: ['cqResult'],
  example: { id: 'n_cls', type: 'classify', modelId: '<24位ObjectId>', branches: [{ key: 'a', value: '咨询' }, { key: 'b', value: '投诉' }] },
  build: (id, o) => {
    const branches = Array.isArray(o.branches) ? (o.branches as Array<{ key: string; value: string }>) : [];
    if (branches.length === 0) throw cliError('bad_usage', { message: 'classify 至少需要一个分支' });
    return baseNode(
      id,
      'classifyQuestion',
      '问题分类',
      o,
      [
        { key: 'modelId', label: '分类模型', valueType: 'string', renderTypeList: ['selectLLMModel', 'reference'], required: true, value: o.modelId ?? '' },
        ...(o.systemPrompt || o.prompt
          ? [{ key: 'systemPrompt', label: '系统提示词', valueType: 'string', renderTypeList: ['textarea'], value: o.systemPrompt ?? o.prompt }]
          : []),
        refInput('userChatInput', '用户问题', 'string', o.userChatInput ?? o.question ?? ['n_start', 'userChatInput']),
        { key: 'agents', label: '分类列表', valueType: 'any', renderTypeList: ['custom'], value: branches },
      ],
      [{ key: 'cqResult', label: '分类结果', valueType: 'string', type: 'static' }],
    );
  },
});

defineNode({
  type: 'contentExtract',
  flowNodeType: 'contentExtract',
  category: 'ai',
  summary: '文本内容结构化抽取节点',
  requiredFields: ['modelId', 'text', 'fields'],
  optionalFields: { description: 'string' },
  refFields: ['text'],
  outputs: ['success', 'fields', '<extractField.key>'],
  example: { id: 'n_ext', type: 'contentExtract', modelId: '<24位ObjectId>', text: 'n_start:userChatInput', fields: [{ key: 'amount', desc: '金额' }] },
  build: (id, o) => {
    if (!o.text) throw cliError('bad_usage', { message: 'contentExtract 需要 text 引用' });
    const fields = Array.isArray(o.fields) ? (o.fields as Array<{ key: string; desc?: string }>) : [];
    return baseNode(
      id,
      'contentExtract',
      '文本内容提取',
      o,
      [
        { key: 'modelId', label: '提取模型', valueType: 'string', renderTypeList: ['selectLLMModel', 'reference'], required: true, value: o.modelId ?? '' },
        refInput('content', '需要提取的文本', 'string', o.text),
        { key: 'extractKeys', label: '目标字段', valueType: 'any', renderTypeList: ['custom'], value: fields },
      ],
      [
        { key: 'success', label: '完全提取', valueType: 'boolean', type: 'static' },
        { key: 'fields', label: '完整提取结果', valueType: 'string', type: 'static' },
        ...fields.map((f) => ({ key: f.key, label: f.desc || f.key, valueType: 'string', type: 'dynamic' })),
      ],
    );
  },
});

defineNode({
  type: 'answer',
  flowNodeType: 'answerNode',
  category: 'ai',
  summary: '指定回复节点（直接向用户输出文本或上游引用）',
  requiredFields: ['text'],
  optionalFields: { content: 'ref|string（兼容别名）', from: 'ref（兼容别名）' },
  refFields: ['text', 'content', 'from'],
  outputs: [],
  example: { id: 'n_ans', type: 'answer', text: 'n_chat:answerText' },
  build: (id, o) => baseNode(id, 'answerNode', '指定回复', o, [refInput('text', '回复内容', 'string', o.text ?? o.content ?? o.from ?? '')], []),
});

// ---------- 3. 知识库与文件 ----------
defineNode({
  type: 'datasetSearch',
  flowNodeType: 'datasetSearchNode',
  category: 'dataset',
  summary: '知识库检索节点（4.18 标准 datasetSearchInput，支持相似度/limit/商业版 tagFilter）',
  requiredFields: ['datasets'],
  optionalFields: {
    query: 'ref|string（兼容别名 question）',
    similarity: 'number(0~1)',
    limit: 'number',
    tagFilter:
      'object（4.17+ 结构化过滤 { open: true, conditions: [{ field:"tag", tag:"维度名", tagType:"array|string|number|datetime", op:"$contains|$in|$eq|$gt|$lt", value:... }] }；array 多值/权限标签请用 "$contains"，避免 "$in" 漏召回）',
  },
  refFields: ['query', 'question'],
  outputs: ['quoteQA'],
  example: { id: 'n_kb', type: 'datasetSearch', datasets: ['<kbId>'], query: 'n_start:userChatInput', similarity: 0.4, limit: 1500 },
  build: (id, o) => {
    const ds = Array.isArray(o.datasets) ? o.datasets : [];
    if (ds.length === 0) throw cliError('bad_usage', { message: 'datasetSearch 需要至少一个知识库' });
    const formatted = ds.map((x) => {
      if (typeof x === 'string') {
        const [datasetId, nm] = x.split(':');
        return { datasetId, name: nm || datasetId };
      }
      return x;
    });
    return baseNode(
      id,
      'datasetSearchNode',
      '知识库搜索',
      o,
      [
        { key: 'datasets', label: '关联的知识库', valueType: 'selectDataset', renderTypeList: ['selectDataset'], value: formatted },
        { key: 'similarity', label: '最低相关性', valueType: 'number', renderTypeList: ['hidden'], value: o.similarity ?? 0.4 },
        { key: 'limit', label: '引用上限', valueType: 'number', renderTypeList: ['hidden'], value: o.limit ?? 1500 },
        // 4.18 服务端只认 datasetSearchInput（写 userChatInput 会在落库时被静默 strip）
        refInput('datasetSearchInput', '用户问题', 'string', o.query ?? o.question ?? ['n_start', 'userChatInput']),
        ...(o.tagFilter ? [{ key: 'collectionFilterMatch', label: '标签过滤', valueType: 'any', renderTypeList: ['hidden'], value: o.tagFilter }] : []),
      ],
      [{ key: 'quoteQA', label: '知识库引用', valueType: 'datasetQuote', type: 'static' }],
    );
  },
});

defineNode({
  type: 'datasetConcat',
  flowNodeType: 'datasetConcatNode',
  category: 'dataset',
  summary: '合并多路知识库检索结果',
  requiredFields: ['quotes'],
  optionalFields: { limit: 'number' },
  refFields: [],
  outputs: ['quoteQA'],
  example: { id: 'n_concat', type: 'datasetConcat', quotes: ['n_kb1:quoteQA', 'n_kb2:quoteQA'] },
  build: (id, o) => {
    const quotes = Array.isArray(o.quotes) ? o.quotes : [];
    if (quotes.length === 0) throw cliError('bad_usage', { message: 'datasetConcat 需要至少一路 quoteQA 引用' });
    return baseNode(
      id,
      'datasetConcatNode',
      '知识库搜索引用合并',
      o,
      quotes.map((q, idx) => refInput(`quote_${idx}`, `引用${idx + 1}`, 'datasetQuote', q)),
      [{ key: 'quoteQA', label: '合并后的引用', valueType: 'datasetQuote', type: 'static' }],
    );
  },
});

defineNode({
  type: 'readFiles',
  flowNodeType: 'readFiles',
  category: 'dataset',
  summary: '文档解析节点（读取用户上传的 PDF/Word/Excel 文本）',
  requiredFields: ['files'],
  optionalFields: {},
  refFields: ['files'],
  outputs: ['text'],
  example: { id: 'n_rf', type: 'readFiles', files: 'n_start:userFiles' },
  build: (id, o) => {
    if (!o.files) throw cliError('bad_usage', { message: 'readFiles 需要 files 引用，如 "n_start:userFiles"' });
    return baseNode(
      id,
      'readFiles',
      '文档解析',
      o,
      [refInput('fileUrlList', '文档链接', 'arrayString', o.files)],
      [{ key: 'text', label: '文档内容', valueType: 'string', type: 'static' }],
    );
  },
});

// ---------- 4. 逻辑与数据处理 ----------
defineNode({
  type: 'ifElse',
  flowNodeType: 'ifElseNode',
  category: 'logic',
  summary: '条件判断分支节点（IF / ELSE IF / ELSE）',
  requiredFields: ['branches'],
  optionalFields: {},
  refFields: [],
  outputs: ['ifElseResult'],
  example: { id: 'n_if', type: 'ifElse', branches: [{ key: 'IF', condition: 'AND', list: [] }] },
  build: (id, o) =>
    baseNode(
      id,
      'ifElseNode',
      '判断器',
      o,
      [{ key: 'ifElseList', label: '条件列表', valueType: 'any', renderTypeList: ['hidden'], value: o.branches ?? [] }],
      [{ key: 'ifElseResult', label: '判断结果', valueType: 'string', type: 'static' }],
    ),
});

defineNode({
  type: 'textConcat',
  flowNodeType: 'textEditor',
  category: 'logic',
  summary: '文本加工/模板拼接节点（4.18 标准 system_textareaInput）',
  requiredFields: ['text'],
  optionalFields: { vars: 'Record<string, ref>' },
  refFields: [],
  outputs: ['system_text'],
  example: { id: 'n_txt', type: 'textConcat', text: '结果：{{$n_chat.answerText$}}' },
  build: (id, o) =>
    baseNode(
      id,
      'textEditor',
      '文本加工',
      o,
      [
        {
          key: 'system_textareaInput',
          label: '文本内容',
          valueType: 'string',
          renderTypeList: ['textarea'],
          required: true,
          value: o.text ?? '',
        },
      ],
      [{ key: 'system_text', label: '拼接结果', valueType: 'string', type: 'static' }],
    ),
});

defineNode({
  type: 'variableUpdate',
  flowNodeType: 'variableUpdate',
  category: 'logic',
  summary: '更新全局变量值',
  requiredFields: [],
  optionalFields: { updates: 'Array<{variable,value}>' },
  refFields: [],
  outputs: [],
  example: { id: 'n_vu', type: 'variableUpdate', updates: [] },
  build: (id, o) =>
    baseNode(id, 'variableUpdate', '变量更新', o, [{ key: 'updateList', valueType: 'any', value: o.updates ?? [] }], []),
});

// ---------- 5. 代码与 HTTP ----------
const CODE_CUSTOM_INPUT_TYPES = [
  'string', 'number', 'boolean', 'object', 'arrayString', 'arrayNumber',
  'arrayBoolean', 'arrayObject', 'arrayAny', 'any', 'chatHistory', 'datasetQuote',
  'dynamic', 'selectDataset', 'selectApp',
];

defineNode({
  type: 'code',
  flowNodeType: 'code',
  category: 'code',
  summary: '代码运行节点（JS/Python 沙箱，支持动态入参和自定义输出）',
  requiredFields: ['code'],
  optionalFields: { lang: '"js"|"py"', inputs: 'Record<string, ref|any> | Array<{key,value,valueType?}>', outputs: 'Array<{key,valueType?}>' },
  refFields: [],
  outputs: ['system_rawResponse', 'error', '<customOutput.key>'],
  example: { id: 'n_code', type: 'code', lang: 'js', code: 'function main({q}){ return { out: q }; }', outputs: [{ key: 'out', valueType: 'string' }] },
  build: (id, o) => {
    const dynIn: FlowNodeIO[] = Array.isArray(o.inputs)
      ? (o.inputs as Array<Record<string, unknown>>).map((d) => {
          const norm = normalizeRef(d.value);
          const isRef = Array.isArray(norm) && norm.length === 2;
          return {
            key: String(d.key),
            label: String(d.label || d.key),
            valueType: String(d.valueType || 'any'),
            required: d.required !== false,
            canEdit: true,
            renderTypeList: isRef ? ['reference'] : ['input', 'reference'],
            selectedType: isRef ? 'reference' : 'input',
            value: norm ?? '',
          };
        })
      : Object.entries((o.inputs as Record<string, unknown>) ?? {}).map(([k, v]) => {
          const norm = normalizeRef(v);
          const isRef = Array.isArray(norm) && norm.length === 2;
          return {
            key: k,
            label: k,
            valueType: 'any',
            required: true,
            canEdit: true,
            renderTypeList: isRef ? ['reference'] : ['input', 'reference'],
            selectedType: isRef ? 'reference' : 'input',
            value: norm ?? '',
          };
        });
    const customOut: FlowNodeIO[] = (Array.isArray(o.outputs) ? (o.outputs as Array<Record<string, unknown>>) : []).map((out) => ({
      id: String(out.id ?? out.key),
      key: String(out.key),
      label: String(out.label || out.key),
      valueType: String(out.valueType || 'string'),
      type: 'dynamic',
      description: String(out.description ?? ''),
    }));
    const customKeys = new Set(customOut.map((c) => c.key));
    const sysOut: FlowNodeIO[] = [
      { id: 'system_rawResponse', key: 'system_rawResponse', label: '完整响应', valueType: 'object', type: 'static', description: '' },
      { id: 'error', key: 'error', label: '错误信息', valueType: 'string', type: 'error', description: '' },
    ].filter((s) => !customKeys.has(s.key));
    return baseNode(
      id,
      'code',
      '代码运行',
      o,
      [
        {
          key: 'system_addInputParam',
          label: '',
          valueType: 'dynamic',
          required: false,
          customInputConfig: { selectValueTypeList: CODE_CUSTOM_INPUT_TYPES, showDefaultValue: true, showDescription: false },
          renderTypeList: ['addInputParam'],
          selectedType: 'addInputParam',
          value: [],
        },
        { key: 'codeType', label: '语言', valueType: 'string', renderTypeList: ['hidden'], selectedType: 'hidden', value: o.lang ?? o.language ?? 'js' },
        { key: 'code', label: '代码', valueType: 'string', renderTypeList: ['custom'], selectedType: 'custom', value: o.code ?? 'function main() { return {}; }' },
        ...dynIn,
      ],
      [...sysOut, ...customOut],
      { catchError: false, showSourceHandle: true, showTargetHandle: true, showStatus: true },
    );
  },
});

defineNode({
  type: 'http',
  flowNodeType: 'httpRequest468',
  category: 'code',
  summary: 'HTTP 请求节点（严格使用 system_httpHeader 单数；system_httpJsonBody 须用模板字符串而非 reference）',
  requiredFields: ['url'],
  optionalFields: { method: 'GET|POST|PUT|DELETE', headers: 'Array<{key,value}>', params: 'Array<{key,value}>', body: 'string（支持 {{$node.out$}} 模板）', timeout: 'number(ms)' },
  refFields: [],
  outputs: ['httpRawResponse', 'system_error_text'],
  example: { id: 'n_http', type: 'http', method: 'POST', url: 'https://api.example.com/v1', body: '{"q":"{{$n_start.userChatInput$}}"}' },
  build: (id, o) =>
    baseNode(
      id,
      'httpRequest468',
      'HTTP 请求',
      o,
      [
        { key: 'system_addInputParam', label: '', valueType: 'any', renderTypeList: ['addInputParam'], selectedType: 'addInputParam', value: [] },
        { key: 'system_httpMethod', label: '请求方法', valueType: 'string', renderTypeList: ['hidden'], selectedType: 'hidden', value: o.method ?? 'POST' },
        { key: 'system_httpTimeout', label: '超时', valueType: 'number', renderTypeList: ['hidden'], selectedType: 'hidden', value: o.timeout ?? 30000 },
        { key: 'system_httpReqUrl', label: '请求地址', valueType: 'string', renderTypeList: ['hidden'], selectedType: 'hidden', value: o.url ?? '' },
        { key: 'system_header_secret', label: '鉴权', valueType: 'object', renderTypeList: ['hidden'], selectedType: 'hidden', value: {} },
        { key: 'system_httpHeader', label: '请求头', valueType: 'any', renderTypeList: ['custom'], selectedType: 'custom', value: o.headers ?? [] },
        { key: 'system_httpParams', label: '查询参数', valueType: 'any', renderTypeList: ['hidden'], selectedType: 'hidden', value: o.params ?? [] },
        { key: 'system_httpJsonBody', label: 'JSON 请求体', valueType: 'any', renderTypeList: ['hidden'], selectedType: 'hidden', value: o.body ?? o.jsonBody ?? '' },
        { key: 'system_httpFormBody', label: '表单', valueType: 'any', renderTypeList: ['hidden'], selectedType: 'hidden', value: o.formBody ?? [] },
        { key: 'system_httpContentType', label: '内容类型', valueType: 'string', renderTypeList: ['hidden'], selectedType: 'hidden', value: o.contentType ?? 'json' },
      ],
      [
        { id: 'httpRawResponse', key: 'httpRawResponse', label: 'HTTP 返回', valueType: 'object', type: 'static' },
        { id: 'system_error_text', key: 'system_error_text', label: '错误', valueType: 'string', type: 'error' },
      ],
      // 默认关闭 catchError，避免服务端落库时自动追加重复的 source_catch-right 边（A35）
      { catchError: Boolean(o.catchError ?? false) },
    ),
});

// ---------- 6. 工具与子应用 ----------
defineNode({
  type: 'toolCall',
  flowNodeType: 'tools',
  category: 'tool',
  summary: 'AI 工具调用节点（用 ["<id>","<toolId>","selectedTools"] 边挂载 pluginModule / tool / toolParams）',
  requiredFields: ['modelId'],
  optionalFields: {
    systemPrompt: 'string（兼容别名 prompt）',
    userChatInput: 'ref|string（兼容别名 question）',
    isResponseAnswerText: 'boolean（兼容别名 responseText，默认 false）',
    history: 'number（默认 6）',
    temperature: 'number',
    maxToken: 'number',
  },
  refFields: ['userChatInput', 'question'],
  outputs: ['answerText', 'system_error_text'],
  example: {
    id: 'n_tc',
    type: 'toolCall',
    modelId: '<24位ObjectId>',
    systemPrompt: '按需调用挂载的工具回答问题',
    userChatInput: 'n_start:userChatInput',
  },
  build: (id, o) =>
    baseNode(
      id,
      'tools',
      '工具调用',
      o,
      [
        {
          key: 'modelId',
          label: 'AI 模型',
          valueType: 'string',
          selectedType: 'settingLLMModel',
          renderTypeList: ['settingLLMModel', 'reference'],
          required: true,
          value: o.modelId ?? '',
        },
        {
          key: 'temperature',
          label: '',
          valueType: 'number',
          selectedType: 'hidden',
          renderTypeList: ['hidden'],
          ...(o.temperature !== undefined ? { value: Number(o.temperature) } : {}),
        },
        {
          key: 'maxToken',
          label: '',
          valueType: 'number',
          selectedType: 'hidden',
          renderTypeList: ['hidden'],
          ...(o.maxToken !== undefined ? { value: Number(o.maxToken) } : {}),
        },
        {
          key: 'isResponseAnswerText',
          label: '',
          valueType: 'boolean',
          selectedType: 'hidden',
          renderTypeList: ['hidden'],
          value: Boolean(o.isResponseAnswerText ?? o.responseText ?? false),
        },
        {
          key: 'systemPrompt',
          label: '系统提示词',
          valueType: 'string',
          selectedType: 'textarea',
          renderTypeList: ['agentGenerated', 'textarea', 'reference'],
          value: o.systemPrompt ?? o.prompt ?? '',
        },
        {
          key: 'history',
          label: '历史记录',
          valueType: 'number',
          selectedType: 'numberInput',
          renderTypeList: ['agentGenerated', 'numberInput'],
          value: Number(o.history ?? 6),
        },
        refInput('userChatInput', '用户问题', 'string', o.userChatInput ?? o.question ?? ['n_start', 'userChatInput']),
      ],
      [
        { id: 'answerText', key: 'answerText', label: 'AI 回复内容', valueType: 'string', type: 'static' },
        { id: 'system_error_text', key: 'system_error_text', label: '错误信息', valueType: 'string', type: 'error' },
      ],
      {
        avatar: 'core/workflow/template/toolCall',
        showStatus: true,
        version: '4.9.2',
        catchError: Boolean(o.catchError ?? false),
      },
    ),
});

/** 构造工具参数输入项：未传 value 时默认 agentGenerated（挂在 tools 下由 AI 生成）；传了 value/ref 时自动走 reference/input */
function buildToolParamInput(p: Record<string, unknown>): FlowNodeIO {
  const key = String(p.key);
  const label = String(p.label || p.toolDescription || p.desc || key);
  const desc = String(p.toolDescription || p.desc || p.label || key);
  const valueType = String(p.valueType || 'string');
  const required = p.required !== false;

  if (p.value !== undefined && p.mode !== 'agentGenerated') {
    const norm = normalizeRef(p.value);
    const isRef = Array.isArray(norm) && norm.length === 2;
    return {
      key,
      label,
      valueType,
      required,
      selectedType: isRef ? 'reference' : 'input',
      renderTypeList: ['agentGenerated', 'input', 'reference'],
      value: norm,
      toolDescription: desc,
      defaultToAgentGenerated: true,
      canEdit: false,
    };
  }

  return {
    key,
    label,
    valueType,
    required,
    selectedType: 'agentGenerated',
    renderTypeList: ['agentGenerated', 'input', 'reference'],
    value: '',
    toolDescription: desc,
    defaultToAgentGenerated: true,
    canEdit: false,
  };
}

defineNode({
  type: 'pluginModule',
  flowNodeType: 'pluginModule',
  category: 'tool',
  summary: '挂载已发布的工具工作流（plugin 应用）；配合 ["<toolsId>","<id>","selectedTools"] 边挂在 toolCall 下',
  requiredFields: ['appId'],
  optionalFields: {
    params: 'Array<{key,valueType?,required?,label?,desc?,toolDescription?,value?}>',
    outputs: 'Array<{key,valueType?,label?}>（默认 result + system_error_text）',
    intro: 'string（工具功能说明，AI 据此决定是否调用）',
    version: 'string（默认空串表示最新已发布版本）',
  },
  refFields: [],
  outputs: ['result', '<pluginOutput.key>', 'system_error_text'],
  example: {
    id: 'n_tool_search',
    type: 'pluginModule',
    name: 'kb_search',
    intro: '检索知识库返回相关片段',
    appId: '<pluginAppId>',
    params: [{ key: 'query', valueType: 'string', required: true, desc: '检索问题' }],
    outputs: [{ key: 'result', valueType: 'string', label: '结果' }],
  },
  build: (id, o) => {
    const appId = String(o.appId ?? o.pluginId ?? '').trim();
    if (!appId) throw cliError('bad_usage', { message: 'pluginModule 需要 appId（工具工作流的 appId）' });
    const params = Array.isArray(o.params) ? (o.params as Array<Record<string, unknown>>) : [];
    const customOutputs = Array.isArray(o.outputs) ? (o.outputs as Array<Record<string, unknown>>) : null;
    const outputs: FlowNodeIO[] = customOutputs?.length
      ? customOutputs.map((out) => ({
          id: String(out.id || out.key),
          key: String(out.key),
          label: String(out.label || out.key),
          valueType: String(out.valueType || 'string'),
          type: String(out.type || 'static'),
        }))
      : [{ id: 'result', key: 'result', label: '结果', valueType: 'string', type: 'static' }];
    if (!outputs.some((x) => x.key === 'system_error_text')) {
      outputs.push({ id: 'system_error_text', key: 'system_error_text', label: '错误', valueType: 'string', type: 'error' });
    }
    const avatar = String(o.avatar || 'core/app/type/workflowFill');
    const name = String(o.name || '插件调用');
    return baseNode(
      id,
      'pluginModule',
      '插件调用',
      o,
      [
        {
          key: 'system_forbid_stream',
          label: '',
          valueType: 'boolean',
          selectedType: 'hidden',
          renderTypeList: ['hidden', 'switch'],
          value: o.forbidStream !== false,
          canAgentGenerated: false,
        },
        ...params.map(buildToolParamInput),
      ],
      outputs,
      {
        avatar,
        showStatus: true,
        version: String(o.version ?? ''),
        isLatestVersion: !o.version,
        catchError: Boolean(o.catchError ?? false),
        pluginId: appId,
        currentCost: 0,
        hasTokenFee: false,
        pluginData: { name, avatar },
      },
    );
  },
});

for (const [type, flowNodeType, label, desc, defaultAvatar, exampleAppId] of [
  ['appModule', 'appModule', '应用调用', '调用团队内其他工作流应用（需 appId）', 'core/app/type/workflowFill', '<appId>'],
  [
    'tool',
    'tool',
    '单个工具',
    '挂载单个 MCP/HTTP 子工具或系统工具（如 mcp-<appId>/<toolName>、http-<appId>/<toolName>，wf push 自动水合 toolConfig 与入参）',
    'core/workflow/template/tool',
    'mcp-<toolSetAppId>/<toolName>',
  ],
  [
    'toolSet',
    'toolSet',
    '工具集',
    '整组挂载 MCP 工具集（toolSet）或 HTTP 工具集（httpToolSet）（填 appId，wf push 自动水合 toolConfig）',
    'core/workflow/template/toolSet',
    '<toolSetAppId>',
  ],
] as const) {
  defineNode({
    type,
    flowNodeType,
    category: 'tool',
    summary: desc,
    requiredFields: ['appId'],
    optionalFields: {
      params: 'Array<{key,valueType?,required?,toolDescription?,value?}>（留空时 wf push 自动从服务端同步）',
      outputs: 'Array<{key,valueType?,label?}>（留空时 wf push 自动从服务端同步）',
      toolConfig: 'object（可选，未提供时 wf push 自动调用 getPreviewNode 水合）',
      version: 'string',
    },
    refFields: [],
    outputs: type === 'tool' ? ['system_rawResponse', 'system_error_text'] : ['<pluginOutput.key>'],
    example: { id: `n_${type}`, type, appId: exampleAppId },
    build: (id, o) => {
      const appId = String(o.appId ?? o.pluginId ?? '').trim();
      if (!appId) throw cliError('bad_usage', { message: `${type} 需要 appId` });
      const params = Array.isArray(o.params) ? (o.params as Array<Record<string, unknown>>) : [];
      const customOutputs = Array.isArray(o.outputs) ? (o.outputs as Array<Record<string, unknown>>) : [];
      const outputs: FlowNodeIO[] = customOutputs.map((out) => ({
        id: String(out.id || out.key),
        key: String(out.key),
        label: String(out.label || out.key),
        valueType: String(out.valueType || 'string'),
        type: String(out.type || 'static'),
      }));
      return baseNode(
        id,
        flowNodeType,
        label,
        o,
        params.map(buildToolParamInput),
        outputs,
        {
          avatar: String(o.avatar || defaultAvatar),
          version: String(o.version ?? ''),
          isLatestVersion: !o.version,
          pluginId: appId,
          showStatus: type === 'tool' || type === 'toolSet',
          catchError: Boolean(o.catchError ?? false),
          ...(o.toolConfig && typeof o.toolConfig === 'object' ? { toolConfig: o.toolConfig } : {}),
        },
      );
    },
  });
}

defineNode({
  type: 'toolParams',
  flowNodeType: 'toolParams',
  category: 'tool',
  summary: '工具参数提取节点（连在 tools --selectedTools--> toolParams，自动补齐 static outputs）',
  requiredFields: [],
  optionalFields: { params: 'Array<{key,valueType?,required?,label?,desc?,toolDescription?}>' },
  refFields: [],
  outputs: ['<param.key>'],
  example: {
    id: 'n_tp',
    type: 'toolParams',
    params: [{ key: 'city', valueType: 'string', required: true, desc: '城市名' }],
  },
  build: (id, o) => {
    const params = Array.isArray(o.params) ? (o.params as Array<Record<string, unknown>>) : [];
    const inputs: FlowNodeIO[] = params.map((p) => ({
      key: String(p.key),
      label: String(p.label || p.key),
      valueType: String(p.valueType || 'string'),
      required: p.required !== false,
      selectedType: 'agentGenerated',
      renderTypeList: ['agentGenerated', 'reference'],
      description: String(p.desc || p.description || p.toolDescription || p.key),
      toolDescription: String(p.toolDescription || p.desc || p.description || p.label || p.key),
      defaultToAgentGenerated: true,
      canEdit: true,
    }));
    const outputs: FlowNodeIO[] = params.map((p) => ({
      id: String(p.key),
      key: String(p.key),
      label: String(p.label || p.key),
      valueType: String(p.valueType || 'string'),
      type: 'static',
    }));
    return baseNode(id, 'toolParams', '自定义工具变量', o, inputs, outputs, {
      avatar: 'core/workflow/template/toolParams',
    });
  },
});

defineNode({
  type: 'stopTool',
  flowNodeType: 'stopTool',
  category: 'tool',
  summary: '工具调用终止节点',
  requiredFields: [],
  optionalFields: {},
  refFields: [],
  outputs: [],
  example: { id: 'n_stop', type: 'stopTool' },
  build: (id, o) =>
    baseNode(id, 'stopTool', '工具调用终止', o, [], [], {
      avatar: 'core/workflow/template/stopTool',
      showSourceHandle: false,
      showTargetHandle: true,
      showStatus: false,
    }),
});

// ---------- 7. 交互节点 ----------
defineNode({
  type: 'formInput',
  flowNodeType: 'formInput',
  category: 'interactive',
  summary: '表单输入交互节点（暂停流程等待用户填写表单）',
  requiredFields: [],
  optionalFields: { description: 'string', fields: 'Array<{key,label,type}>' },
  refFields: [],
  outputs: ['formData', '<field.key>'],
  example: { id: 'n_form', type: 'formInput', description: '请补充信息', fields: [{ key: 'email', label: '邮箱', type: 'input' }] },
  build: (id, o) =>
    baseNode(
      id,
      'formInput',
      '表单输入',
      o,
      [
        { key: 'description', valueType: 'string', value: o.description ?? '' },
        { key: 'userInputForms', valueType: 'any', value: o.fields ?? [] },
      ],
      [{ key: 'formData', label: '表单结果', valueType: 'object', type: 'static' }],
    ),
});

defineNode({
  type: 'userSelect',
  flowNodeType: 'userSelect',
  category: 'interactive',
  summary: '用户选择交互节点（展示选项按钮并按选择走不同分支）',
  requiredFields: [],
  optionalFields: { description: 'string', options: 'Array<{key,value}>' },
  refFields: [],
  outputs: ['selectResult'],
  example: { id: 'n_sel', type: 'userSelect', description: '请选择', options: [{ key: 'opt1', value: '同意' }] },
  build: (id, o) =>
    baseNode(
      id,
      'userSelect',
      '用户选择',
      o,
      [
        { key: 'description', valueType: 'string', value: o.description ?? '' },
        { key: 'userSelectOptions', valueType: 'any', value: o.options ?? [] },
      ],
      [{ key: 'selectResult', label: '选择结果', valueType: 'string', type: 'static' }],
    ),
});

// ---------- 8. 容器与循环 ----------
defineNode({
  type: 'loopRun',
  flowNodeType: 'loopRun',
  category: 'container',
  summary:
    '顺序循环容器（4.18 标准 loopRunInputArray；支持 outputs 自定义输出快照给下游；禁止连容器↔子节点跨作用域边，循环体内不要放 loopEnd）',
  requiredFields: ['loopInputArray'],
  optionalFields: {
    mode: 'array|conditional（默认 array）',
    outputs: 'Array<{key,value,valueType?,label?}>（自定义输出：每轮读取引用快照，最终把末轮结果输出给下游）',
  },
  refFields: ['loopInputArray'],
  outputs: ['errorText', '<customOutput.key>'],
  example: {
    id: 'n_loop',
    type: 'loopRun',
    loopInputArray: 'n_code:items',
    mode: 'array',
    outputs: [{ key: 'lastOut', value: 'n_body:out', valueType: 'string' }],
  },
  build: (id, o) => {
    if (!o.loopInputArray) throw cliError('bad_usage', { message: 'loopRun 需要 loopInputArray 引用' });
    const mode = String(o.mode ?? 'array');
    const customDefs = Array.isArray(o.outputs) ? (o.outputs as Array<Record<string, unknown>>) : [];
    const customInputs: FlowNodeIO[] = customDefs.map((d) => ({
      key: String(d.key),
      label: String(d.label || d.key),
      valueType: String(d.valueType || 'any'),
      required: false,
      canEdit: true,
      renderTypeList: ['reference'],
      selectedType: 'reference',
      value: d.value !== undefined ? normalizeRef(d.value) : [],
    }));
    const customOutputs: FlowNodeIO[] = customDefs.map((d) => ({
      id: String(d.id ?? d.key),
      key: String(d.key),
      label: String(d.label || d.key),
      valueType: String(d.valueType || 'any'),
      type: 'dynamic',
    }));

    return baseNode(
      id,
      'loopRun',
      '循环运行',
      o,
      [
        {
          key: 'loopRunMode',
          label: '循环方式',
          valueType: 'string',
          required: true,
          selectedType: 'select',
          renderTypeList: ['select'],
          value: mode,
          list: [
            { label: '按数组循环', value: 'array' },
            { label: '按条件循环', value: 'conditional' },
          ],
        },
        // 4.18 服务端 loopRun 的数组输入键为 loopRunInputArray（childrenNodeIdList 由 lint 自动补齐）
        {
          key: 'loopRunInputArray',
          label: '循环数组',
          valueType: 'arrayAny',
          required: true,
          selectedType: 'reference',
          renderTypeList: ['reference'],
          value: normalizeRef(o.loopInputArray),
        },
        {
          key: 'loopCustomOutputs',
          label: '循环输出',
          valueType: 'dynamic',
          required: false,
          renderTypeList: ['addInputParam'],
          selectedType: 'addInputParam',
          customInputConfig: {
            selectValueTypeList: CODE_CUSTOM_INPUT_TYPES,
            showDescription: false,
            showDefaultValue: false,
            hideBottomDivider: true,
          },
          value: [],
        },
        ...customInputs,
        {
          key: 'childrenNodeIdList',
          label: '',
          valueType: 'arrayString',
          selectedType: 'hidden',
          renderTypeList: ['hidden'],
          value: [],
        },
      ],
      [
        { id: 'errorText', key: 'errorText', label: '错误信息', valueType: 'string', type: 'error' },
        ...customOutputs,
      ],
      { showStatus: true, catchError: false },
    );
  },
});

defineNode({
  type: 'loopRunStart',
  flowNodeType: 'loopRunStart',
  category: 'container',
  summary:
    'loopRun 循环体起点（下游用 ["<id>","currentItem"] / "currentIndex"(0-based) / "currentIteration"(1-based)；禁止连 loopRun → loopRunStart 边）',
  requiredFields: [],
  optionalFields: { parent: '所属 loopRun 节点 ID（可省略，lint 自动推断）', mode: 'array|conditional（默认 array）' },
  refFields: [],
  outputs: ['currentIndex', 'currentItem', 'currentIteration'],
  example: { id: 'n_loopStart', type: 'loopRunStart', parent: 'n_loop' },
  build: (id, o) => {
    const mode = String(o.mode ?? 'array');
    return baseNode(
      id,
      'loopRunStart',
      '循环开始',
      o,
      [
        // 关键修复 A30/A32：FastGPT constants.ts 中 NodeInputKeyEnum.nestedStartInput='loopStartInput'、nestedStartIndex='loopStartIndex'
        { key: 'loopRunMode', label: '', valueType: 'string', selectedType: 'hidden', renderTypeList: ['hidden'], value: mode },
        { key: 'loopStartInput', label: '', valueType: 'any', selectedType: 'hidden', renderTypeList: ['hidden'], value: '' },
        { key: 'loopStartIndex', label: '', valueType: 'number', selectedType: 'hidden', renderTypeList: ['hidden'] },
      ],
      [
        { id: 'currentIndex', key: 'currentIndex', label: '当前序号', valueType: 'number', type: 'static' },
        { id: 'currentItem', key: 'currentItem', label: '当前元素', valueType: 'any', type: 'static' },
        { id: 'currentIteration', key: 'currentIteration', label: '当前轮次', valueType: 'number', type: 'static' },
      ],
      { showSourceHandle: true, showTargetHandle: false, showStatus: false },
    );
  },
});

defineNode({
  type: 'loopRunBreak',
  flowNodeType: 'loopRunBreak',
  category: 'container',
  summary: '提前跳出 loopRun 循环容器',
  requiredFields: [],
  optionalFields: { parent: '所属 loopRun 节点 ID' },
  refFields: [],
  outputs: [],
  example: { id: 'n_loopBreak', type: 'loopRunBreak', parent: 'n_loop' },
  build: (id, o) =>
    baseNode(id, 'loopRunBreak', '跳出循环', o, [], [], {
      showSourceHandle: false,
      showTargetHandle: true,
      showStatus: false,
    }),
});

defineNode({
  type: 'parallelRun',
  flowNodeType: 'parallelRun',
  category: 'container',
  summary:
    '并行执行容器（配合 loopStart … loopEnd 并发遍历数组；禁止连容器↔子节点边，外层连 上游→parallelRun→下游，内层连 loopStart→循环体→loopEnd）',
  requiredFields: ['loopInputArray'],
  optionalFields: { maxConcurrency: 'number(1~10，默认 5)', maxRetry: 'number(0~5，默认 3)' },
  refFields: ['loopInputArray'],
  outputs: ['parallelSuccessResults', 'parallelFullResults', 'parallelStatus'],
  example: { id: 'n_par', type: 'parallelRun', loopInputArray: 'n_code:items', maxConcurrency: 5 },
  build: (id, o) => {
    const rawRef = o.loopInputArray ? normalizeRef(o.loopInputArray) : undefined;
    // parallelRun 服务端 loopInputArray 使用引用数组格式 [[nodeId, outKey]]
    const parallelVal =
      Array.isArray(rawRef) && rawRef.length === 2 && typeof rawRef[0] === 'string'
        ? [rawRef]
        : rawRef ?? [];
    return baseNode(
      id,
      'parallelRun',
      '并行执行',
      o,
      [
        {
          key: 'loopInputArray',
          label: '数组输入',
          valueType: 'arrayAny',
          required: true,
          selectedType: 'reference',
          renderTypeList: ['reference'],
          value: parallelVal,
        },
        {
          key: 'parallelRunMaxConcurrency',
          label: '最大并发数',
          valueType: 'number',
          required: true,
          selectedType: 'numberInput',
          renderTypeList: ['numberInput'],
          value: Number(o.maxConcurrency ?? 5),
        },
        {
          key: 'parallelRunMaxRetryTimes',
          label: '最大重试次数',
          valueType: 'number',
          required: true,
          selectedType: 'numberInput',
          renderTypeList: ['numberInput'],
          value: Number(o.maxRetry ?? 3),
        },
        {
          key: 'childrenNodeIdList',
          label: '',
          valueType: 'arrayString',
          selectedType: 'hidden',
          renderTypeList: ['hidden'],
          value: [],
        },
      ],
      [
        { id: 'parallelSuccessResults', key: 'parallelSuccessResults', label: '成功结果列表', valueType: 'arrayAny', type: 'static' },
        { id: 'parallelFullResults', key: 'parallelFullResults', label: '完整结果列表', valueType: 'arrayObject', type: 'static' },
        { id: 'parallelStatus', key: 'parallelStatus', label: '执行状态', valueType: 'string', type: 'static' },
      ],
      { showStatus: true, catchError: false },
    );
  },
});

defineNode({
  type: 'loopStart',
  flowNodeType: 'loopStart',
  category: 'container',
  summary:
    'parallelRun 循环体起点（下游用 ["<id>","loopStartInput"] / "loopStartIndex"(1-based)；禁止连 parallelRun → loopStart 边）',
  requiredFields: [],
  optionalFields: { parent: '所属 parallelRun 节点 ID（可省略，lint 自动推断）' },
  refFields: [],
  outputs: ['loopStartIndex', 'loopStartInput'],
  example: { id: 'n_loopStart', type: 'loopStart', parent: 'n_par' },
  build: (id, o) =>
    baseNode(
      id,
      'loopStart',
      '批次开始',
      o,
      [
        { key: 'loopStartInput', label: '', valueType: 'any', required: true, selectedType: 'hidden', renderTypeList: ['hidden'] },
        { key: 'loopStartIndex', label: '当前序号', valueType: 'number', selectedType: 'hidden', renderTypeList: ['hidden'] },
      ],
      [
        { id: 'loopStartIndex', key: 'loopStartIndex', label: '当前序号', valueType: 'number', type: 'static' },
        { id: 'loopStartInput', key: 'loopStartInput', label: '数组元素', valueType: 'any', type: 'static' },
      ],
      { showStatus: false, catchError: false },
    ),
});

defineNode({
  type: 'loopEnd',
  flowNodeType: 'loopEnd',
  category: 'container',
  summary: 'parallelRun 循环体终点（收集循环体末节点输出并汇总回 parallelRun）',
  requiredFields: [],
  optionalFields: { parent: '所属 parallelRun 节点 ID', input: 'ref（可省略，lint 自动接入上游输出）' },
  refFields: ['input'],
  outputs: [],
  example: { id: 'n_loopEnd', type: 'loopEnd', parent: 'n_par', input: 'n_code:result' },
  build: (id, o) =>
    baseNode(
      id,
      'loopEnd',
      '批次结束',
      o,
      [
        {
          key: 'loopEndInput',
          label: '',
          valueType: 'any',
          required: true,
          selectedType: 'reference',
          renderTypeList: ['agentGenerated', 'reference'],
          ...(o.input ? { value: normalizeRef(o.input) } : {}),
        },
      ],
      [],
      { showStatus: false, catchError: false },
    ),
});

for (const [type, flowNodeType, label, desc] of [
  ['emptyNode', 'emptyNode', '空节点', '流程汇合/占位空节点'],
  ['comment', 'comment', '画布注释', '纯画布说明便签，不参与执行'],
  ['customFeedback', 'customFeedback', '自定义反馈', '写入自定义业务反馈日志'],
] as const) {
  defineNode({
    type,
    flowNodeType,
    category: 'utility',
    summary: desc,
    requiredFields: [],
    optionalFields: {},
    refFields: [],
    outputs: [],
    example: { id: `n_${type}`, type },
    build: (id, o) => baseNode(id, flowNodeType, label, o, [], []),
  });
}

defineNode({
  type: 'raw',
  flowNodeType: '*',
  category: 'utility',
  summary: '透传任意 FastGPT 原生节点 JSON（用于未内置的新节点）',
  requiredFields: ['node'],
  optionalFields: {},
  refFields: [],
  outputs: ['<custom>'],
  example: { id: 'n_raw', type: 'raw', node: { nodeId: 'n_raw', flowNodeType: 'custom', name: '自定义', inputs: [], outputs: [] } },
  build: (_id, o) => {
    if (!o.node || typeof o.node !== 'object') throw cliError('bad_usage', { message: 'raw 节点需要 node 对象' });
    return structuredClone(o.node as FlowNode);
  },
});

export interface NodeInputContract {
  /** 必需存在的输入槽位（每项为同义键列表，如 ['datasetSearchInput', 'userChatInput'] 任一满足即可） */
  requiredSlots?: string[][];
  /** 废弃或常见拼错键名映射 */
  deprecatedKeys?: Record<
    string,
    { replaceWith: string; reason: string; severityIfReplacementMissing?: 'error' | 'warning' }
  >;
  /** 仅接受字符串/模板 {{$node.out$}}、不支持 reference 数组引用的输入键（如 HTTP body/url） */
  templateOnlyKeys?: string[];
}

/**
 * 节点输入契约表（单一事实来源，驱动 validate.ts 离线拦截 A25 / A26 / A27）。
 */
export const NODE_INPUT_CONTRACTS: Record<string, NodeInputContract> = {
  chatNode: {
    requiredSlots: [['modelId'], ['userChatInput']],
    deprecatedKeys: {
      model: { replaceWith: 'modelId', reason: 'AI 节点模型字段名必须为 modelId，写 model 会导致服务端误报 "Model model is unavailable"', severityIfReplacementMissing: 'error' },
      aiChatInput: { replaceWith: 'userChatInput', reason: 'chat 节点用户输入字段名应为 userChatInput，写 aiChatInput 会导致运行时报 chat:AI_input_is_empty', severityIfReplacementMissing: 'error' },
    },
  },
  agent: {
    requiredSlots: [['modelId'], ['userChatInput']],
    deprecatedKeys: {
      model: { replaceWith: 'modelId', reason: 'agent 节点模型字段名必须为 modelId', severityIfReplacementMissing: 'error' },
      aiChatInput: { replaceWith: 'userChatInput', reason: 'agent 节点用户输入字段名应为 userChatInput', severityIfReplacementMissing: 'error' },
    },
  },
  classifyQuestion: {
    requiredSlots: [['modelId'], ['userChatInput']],
    deprecatedKeys: {
      model: { replaceWith: 'modelId', reason: '分类节点模型字段名必须为 modelId', severityIfReplacementMissing: 'error' },
      aiChatInput: { replaceWith: 'userChatInput', reason: '分类节点用户输入字段名应为 userChatInput', severityIfReplacementMissing: 'error' },
    },
  },
  contentExtract: {
    requiredSlots: [['modelId'], ['content']],
    deprecatedKeys: {
      model: { replaceWith: 'modelId', reason: '内容提取节点模型字段名必须为 modelId', severityIfReplacementMissing: 'error' },
    },
  },
  tools: {
    requiredSlots: [['modelId'], ['userChatInput']],
    deprecatedKeys: {
      model: { replaceWith: 'modelId', reason: '工具调用节点模型字段名必须为 modelId', severityIfReplacementMissing: 'error' },
      aiChatInput: { replaceWith: 'userChatInput', reason: '工具调用节点用户输入字段名应为 userChatInput', severityIfReplacementMissing: 'error' },
    },
  },
  httpRequest468: {
    deprecatedKeys: {
      system_httpHeaders: { replaceWith: 'system_httpHeader', reason: 'HTTP 节点请求头字段名应为单数 system_httpHeader，复数会被服务端静默丢弃', severityIfReplacementMissing: 'error' },
    },
    templateOnlyKeys: ['system_httpJsonBody', 'system_httpReqUrl'],
  },
  datasetSearchNode: {
    requiredSlots: [['datasets'], ['datasetSearchInput', 'userChatInput']],
    deprecatedKeys: {
      userChatInput: { replaceWith: 'datasetSearchInput', reason: '4.18 起知识库搜索节点推荐使用 datasetSearchInput，userChatInput 在部分版本提交时会被 strip', severityIfReplacementMissing: 'warning' },
    },
  },
  textEditor: {
    requiredSlots: [['system_textareaInput', 'system_textarea']],
    deprecatedKeys: {
      system_textarea: { replaceWith: 'system_textareaInput', reason: '4.18 起文本加工节点内容字段为 system_textareaInput', severityIfReplacementMissing: 'warning' },
    },
  },
};

/** 列出全部已注册节点（36/36 全覆盖） */
export function listNodeSpecs(snapshot?: DslSnapshot | null): Array<{
  type: string;
  flowNodeType: string;
  category: NodeCategory;
  summary: string;
  supportedInSnapshot?: boolean;
}> {
  const snapSet = snapshot?.flowNodeTypes?.length ? new Set(snapshot.flowNodeTypes) : null;
  return [...NODE_REGISTRY.values()].map((s) => ({
    type: s.type,
    flowNodeType: s.flowNodeType,
    category: s.category,
    summary: s.summary,
    ...(snapSet ? { supportedInSnapshot: s.flowNodeType === '*' || snapSet.has(s.flowNodeType) } : {}),
  }));
}

/** 查询单个节点的完整 Schema（带版本快照双层校验提示） */
export function getNodeSchema(nodeType: string, snapshot?: DslSnapshot | null): Record<string, unknown> {
  const spec =
    NODE_REGISTRY.get(nodeType) ??
    [...NODE_REGISTRY.values()].find((s) => s.flowNodeType === nodeType);

  if (!spec) {
    const suggestion = suggestClosest(nodeType, NODE_REGISTRY.keys());
    throw cliError('bad_usage', {
      message: `未知节点类型：${nodeType}`,
      hint: suggestion
        ? `你是不是想查：fastgpt schema ${suggestion}`
        : '运行 fastgpt schema 查看全部 36 个节点类型',
      nextCommand: suggestion ? `fastgpt schema ${suggestion}` : 'fastgpt schema',
      details: { availableCount: NODE_REGISTRY.size },
    });
  }

  const snapSet = snapshot?.flowNodeTypes?.length ? new Set(snapshot.flowNodeTypes) : null;
  const supported = snapSet ? spec.flowNodeType === '*' || snapSet.has(spec.flowNodeType) : undefined;

  return {
    ok: true,
    type: spec.type,
    flowNodeType: spec.flowNodeType,
    category: spec.category,
    summary: spec.summary,
    requiredFields: spec.requiredFields,
    optionalFields: spec.optionalFields,
    refFields: spec.refFields,
    outputs: spec.outputs,
    example: spec.example,
    ...(snapshot
      ? {
          dslVersion: snapshot.version,
          supportedInVersion: supported,
          ...(supported === false ? { warning: `当前账号实例版本 ${snapshot.version} 的前端枚举中未发现 ${spec.flowNodeType}` } : {}),
        }
      : {}),
  };
}

/** 递归将指向 globalVariable 虚拟节点的引用改写为 FastGPT 4.18 运行时识别的 VARIABLE_NODE_ID */
function rewriteGlobalVarRefs(val: unknown, gvVarsByNode: Map<string, Set<string>>): unknown {
  if (typeof val === 'string') {
    let out = val;
    for (const [gvId, keys] of gvVarsByNode) {
      if (!out.includes(gvId)) continue;
      for (const k of keys) {
        out = out.replaceAll(`{{$${gvId}.${k}$}}`, `{{$VARIABLE_NODE_ID.${k}$}}`);
      }
    }
    return out;
  }
  if (Array.isArray(val)) {
    if (
      val.length === 2 &&
      typeof val[0] === 'string' &&
      typeof val[1] === 'string' &&
      gvVarsByNode.get(val[0])?.has(val[1])
    ) {
      return ['VARIABLE_NODE_ID', val[1]];
    }
    return val.map((item) => rewriteGlobalVarRefs(item, gvVarsByNode));
  }
  if (val && typeof val === 'object') {
    const rec = val as Record<string, unknown>;
    const next: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(rec)) {
      next[k] = rewriteGlobalVarRefs(v, gvVarsByNode);
    }
    return next;
  }
  return val;
}

/** 将简写 DSL 或 FastGPT 原生导出 JSON 转为标准 { nodes, edges, chatConfig, hasChatConfig } */
export function buildFromDsl(dsl: {
  nodes?: Array<Record<string, unknown>>;
  edges?: Array<FlowEdge | [string, string, string?]>;
  chatConfig?: Record<string, unknown>;
}): {
  nodes: FlowNode[];
  edges: FlowEdge[];
  chatConfig: Record<string, unknown>;
  hasChatConfig: boolean;
  native: boolean;
} {
  const rawNodes = dsl.nodes ?? [];
  const hasChatConfig = Boolean(dsl.chatConfig && typeof dsl.chatConfig === 'object' && !Array.isArray(dsl.chatConfig));
  const isNative = rawNodes.length > 0 && !rawNodes.some((n) => typeof n.type === 'string');

  if (isNative) {
    return {
      nodes: structuredClone(rawNodes) as FlowNode[],
      edges: (dsl.edges ?? []).map((e) => (Array.isArray(e) ? edge(e[0], e[1], e[2]) : e)),
      chatConfig: hasChatConfig ? structuredClone(dsl.chatConfig!) : { variables: [], entryPoints: [] },
      hasChatConfig,
      native: true,
    };
  }

  const nodes: FlowNode[] = [];
  const gvVarsByNode = new Map<string, Set<string>>();
  const collectedGlobalVars: Array<Record<string, unknown>> = [];

  for (const specObj of rawNodes) {
    const typeName = String(specObj.type ?? '');
    const spec = NODE_REGISTRY.get(typeName);
    if (!spec) {
      const suggestion = suggestClosest(typeName, NODE_REGISTRY.keys());
      throw cliError('bad_usage', {
        message: `未知节点类型：${typeName}`,
        hint: suggestion ? `你是不是想写 "${suggestion}"？` : '运行 fastgpt schema 查看全部 36 个节点',
        nextCommand: suggestion ? `fastgpt schema ${suggestion}` : 'fastgpt schema',
      });
    }
    const { type: _t, id, ...rest } = specObj;
    const nodeId = String(id ?? `n_${nodes.length + 1}`);
    const opts: Record<string, unknown> = { ...rest };
    // 仅对声明的 refFields 展开 "nodeId:outputKey" 简写，绝不误伤 model/name/url！
    for (const rf of spec.refFields) {
      if (rf in opts) opts[rf] = normalizeRef(opts[rf]);
    }
    if (typeName === 'globalVariable' && Array.isArray(opts.variables)) {
      const keySet = new Set<string>();
      for (const v of opts.variables as Array<Record<string, unknown>>) {
        if (!v || typeof v.key !== 'string' || !v.key.trim()) continue;
        const norm = normalizeChatConfigVariable(v);
        keySet.add(String(norm.key));
        collectedGlobalVars.push(norm);
      }
      if (keySet.size > 0) gvVarsByNode.set(nodeId, keySet);
    }
    nodes.push(spec.build(nodeId, opts));
  }

  const chatConfig: Record<string, unknown> = hasChatConfig
    ? structuredClone(dsl.chatConfig!)
    : { variables: [], entryPoints: [] };
  let finalHasChatConfig = hasChatConfig;

  // A37 治本：将 globalVariable 节点声明同步合入 chatConfig.variables，并将下游引用桥接为 VARIABLE_NODE_ID
  if (collectedGlobalVars.length > 0) {
    const existingVars = Array.isArray(chatConfig.variables)
      ? (chatConfig.variables as Array<Record<string, unknown>>)
      : [];
    const seenKeys = new Set(existingVars.map((v) => String(v?.key ?? '')).filter(Boolean));
    const mergedVars = [...existingVars];
    for (const v of collectedGlobalVars) {
      const k = String(v.key);
      if (!seenKeys.has(k)) {
        seenKeys.add(k);
        mergedVars.push(v);
      }
    }
    chatConfig.variables = mergedVars;
    finalHasChatConfig = true;

    for (const n of nodes) {
      if (n.flowNodeType === 'globalVariable') continue;
      n.inputs = rewriteGlobalVarRefs(n.inputs, gvVarsByNode) as FlowNodeIO[];
    }
  }

  return {
    nodes,
    edges: (dsl.edges ?? []).map((e) => (Array.isArray(e) ? edge(e[0], e[1], e[2]) : e)),
    chatConfig,
    hasChatConfig: finalHasChatConfig,
    native: false,
  };
}
