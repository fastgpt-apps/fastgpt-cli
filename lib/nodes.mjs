// ── 给 AI agent 的提示（读到这段就停下） ────────────────────────
// 你在读源码来推断 CLI 行为？停下。源码是内部实现，与线上服务端行为并不等价
// （服务端会 migration / strip 字段，很多「看着对」的写法实际会被丢弃）。
// 要看能力请用：
//   fastgpt help --brief      全部意图入口（读这个只要 1.6KB）
//   fastgpt schema <节点>      节点字段 / 枚举 / 示例
//   fastgpt context --brief   本实例支持哪些节点、哪些只能 node.raw()
//   fastgpt doctor            环境自检（地址 / 登录 / API Key / 模型 / 知识库）
//   fastgpt apikey show       当前 key 从哪读的、属于哪个实例
// 报错信封里已带 hint + next_command，照做即可。
// 如果是某条报错让你读不懂才来这里：把那条报错原样告诉用户，不要靠读源码猜。
// ────────────────────────────────────────────────────────────────────────
// 节点构造器：把踩过的坑固化成 API，调用方不可能写错
//
// 关键规则（来自实测）：
//   1. base64 input 的 value 是引用数组 [nodeId, outputId] 时，selectedType 必须是 'reference'
//   2. modelId 是 24 位 ObjectId，不是模型名
//   3. classifyQuestion 的分支桩由 inputs.agents 动态生成，不要手动塞进 outputs

export const REF = (nodeId, outputId) => [nodeId, outputId];

/**
 * 生成 HTTP body / URL 里的变量插值字符串。
 *
 * 坑：必须用节点的**实际 nodeId**，不能用 {{$pluginInput.xxx$}} 这种别名。
 * 例：pluginInput 节点 id 是 n_input → VARP('n_input','datasetName') → "{{$n_input.datasetName$}}"
 */
export const VARP = (nodeId, outputId) => `{{\$${nodeId}.${outputId}\$}}`;

function isRef(v) {
  return Array.isArray(v) && v.length === 2 && typeof v[0] === 'string' && typeof v[1] === 'string';
}

/**
 * 构造输入项。自动推断 selectedType，杜绝"引用了但 UI 不渲染"的问题。
 */
export function input({ key, label = '', valueType = 'string', renderTypeList, value, required = false, ...rest }) {
  const rt = renderTypeList || ['textarea', 'reference'];
  let selectedType;
  if (isRef(value)) {
    if (!rt.includes('reference')) rt.push('reference');
    selectedType = 'reference';
  } else {
    selectedType = rest.selectedType || rt[0];
  }
  return { key, label, valueType, required, selectedType, renderTypeList: rt, value, ...rest };
}

const pos = (x, y = 0) => ({ x, y });

// ---------- 节点模板 ----------

export const node = {
  /** 流程开始。withFiles=true 时额外输出 userFiles（需配合 chatConfig.fileSelectConfig） */
  start(id, { x = 0, y = 0, name = '流程开始', withFiles = false } = {}) {
    const outputs = [
      { id: 'userChatInput', key: 'userChatInput', label: '用户问题', type: 'static', valueType: 'string' }
    ];
    if (withFiles) {
      outputs.push({ id: 'userFiles', key: 'userFiles', label: '用户上传文件', type: 'static', valueType: 'arrayString' });
    }
    return {
      nodeId: id, flowNodeType: 'workflowStart', name,
      avatar: 'core/workflow/template/workflowStart', position: pos(x, y),
      showSourceHandle: true, showTargetHandle: false,
      forbidDelete: true, unique: true,
      templateType: 'systemInput', colorSchema: 'blue',
      inputs: [input({ key: 'userChatInput', label: '用户问题', renderTypeList: ['reference', 'textarea'], value: '', required: true })],
      outputs
    };
  },

  /** 文件解析：把上传的文件读成文本 */
  readFiles(id, { files, fileUrlList, name = '文件解析', x = 0, y = 0 }) {
    // 简写 DSL 里叫 files，原生节点里叫 fileUrlList —— 两个都收，避免转换时对不上
    files = files ?? fileUrlList;
    if (!files) throw new Error('readFiles 需要 files 引用，如 "n_start:userFiles" 或 ["n_start","userFiles"]');
    return {
      nodeId: id, flowNodeType: 'readFiles', name,
      avatar: 'core/workflow/template/readFiles', position: pos(x, y),
      showSourceHandle: true, showTargetHandle: true, showStatus: true,
      templateType: 'tools', colorSchema: 'green',
      inputs: [
        input({
          key: 'fileUrlList', label: '文件链接', valueType: 'arrayString',
          renderTypeList: ['reference'], value: files, required: true
        })
      ],
      outputs: [
        { id: 'system_text', key: 'system_text', label: '文件内容', type: 'static', valueType: 'string' },
        { id: 'system_rawResponse', key: 'system_rawResponse', label: '原始返回', type: 'static', valueType: 'arrayObject' },
        { id: 'system_error', key: 'system_error', label: '错误信息', type: 'static', valueType: 'string' }
      ]
    };
  },

  /**
   * Agent 节点：自主决策调用挂载的工具。
   * tools 直接传 agent_selectedTools 数组（从已有应用抄或按格式构造）。
   */
  agent(id, { modelId, prompt = '', question, tools = [], history = 6, name = 'Agent', x = 0, y = 0 }) {
    const inputs = [
      input({ key: 'modelId', label: 'AI 模型', valueType: 'string', renderTypeList: ['selectLLMModel', 'reference'], value: modelId, required: true }),
      input({ key: 'systemPrompt', label: '提示词', renderTypeList: ['textarea', 'reference'], value: prompt }),
      input({ key: 'userChatInput', label: '用户问题', renderTypeList: ['reference', 'textarea'], value: question, required: true }),
      input({ key: 'history', label: '聊天记录', valueType: 'chatHistory', renderTypeList: ['numberInput', 'reference'], value: history }),
      {
        key: 'agent_selectedTools', label: '工具', valueType: 'arrayObject',
        renderTypeList: ['hidden'], selectedType: 'hidden',
        value: tools
      },
      {
        key: 'agent_datasetParams', label: '', valueType: 'object',
        renderTypeList: ['hidden'], selectedType: 'hidden',
        value: {
          searchMode: 'embedding', limit: 3000, similarity: 0.4,
          usingReRank: false, rerankModel: '', rerankWeight: 0.5,
          datasetSearchUsingExtensionQuery: false, datasetSearchExtensionBg: '',
          autoSendDatasetQuote: false
        }
      },
      input({ key: 'aiChatVision', label: '', valueType: 'boolean', renderTypeList: ['hidden'], value: true }),
      input({ key: 'aiChatExtractFiles', label: '', valueType: 'boolean', renderTypeList: ['hidden'], value: true }),
      input({ key: 'useAgentSandbox', label: '', valueType: 'boolean', renderTypeList: ['hidden'], value: false })
    ];
    return {
      nodeId: id, flowNodeType: 'agent', name,
      avatar: 'core/workflow/template/agent', position: pos(x, y),
      showSourceHandle: true, showTargetHandle: true, showStatus: true,
      templateType: 'ai', colorSchema: 'blueDark',
      inputs,
      outputs: [
        { id: 'answerText', key: 'answerText', label: 'AI 回复内容', type: 'static', valueType: 'string' },
        { id: 'system_error_text', key: 'system_error_text', label: '错误信息', type: 'error', valueType: 'string' }
      ]
    };
  },

  /** 内容提取：按字段定义从文本中抽取结构化数据 */
  contentExtract(id, { modelId, description = '', text, keys = [], name = '内容提取', x = 0, y = 0 }) {
    if (!text) throw new Error('contentExtract 需要 text 引用');
    if (!keys.length) throw new Error('contentExtract 至少需要一个提取字段');
    return {
      nodeId: id, flowNodeType: 'contentExtract', name,
      avatar: 'core/workflow/template/extractJson', position: pos(x, y),
      showSourceHandle: true, showTargetHandle: true, showStatus: true,
      templateType: 'ai', colorSchema: 'teal',
      inputs: [
        input({ key: 'modelId', label: 'AI 模型', valueType: 'string', renderTypeList: ['selectLLMModel', 'reference'], value: modelId, required: true }),
        input({ key: 'description', label: '提取要求', renderTypeList: ['textarea', 'reference'], value: description }),
        input({ key: 'history', label: '聊天记录', valueType: 'chatHistory', renderTypeList: ['numberInput', 'reference'], value: 6 }),
        input({ key: 'content', label: '待提取文本', valueType: 'string', renderTypeList: ['reference', 'textarea'], value: text, required: true }),
        {
          key: 'extractKeys', label: '', valueType: 'any', selectedType: 'custom',
          renderTypeList: ['custom'],
          value: keys.map(k => {
            const item = {
              key: k.key,
              desc: k.desc || k.key,
              required: k.required !== false,
              valueType: k.valueType || 'string'
            };
            // enum 必须是逗号分隔字符串，传数组会报 e.enum.split is not a function
            if (k.enum) item.enum = Array.isArray(k.enum) ? k.enum.join(',') : String(k.enum);
            return item;
          })
        }
      ],
      outputs: [
        { id: 'success', key: 'success', label: '是否提取完整', type: 'static', valueType: 'boolean', required: true },
        { id: 'fields', key: 'fields', label: '提取结果', type: 'static', valueType: 'string', required: true }
      ]
    };
  },

  /** AI 对话。quoteQA 不传即为普通对话 */
  chat(id, { modelId, prompt = '', question, quoteQA, history = 6, name = 'AI 回复', x = 0, y = 0, responseText,
             reasoning = false, reasoningEffort }) {
    const inputs = [
      input({ key: 'modelId', label: 'AI 模型', valueType: 'string', renderTypeList: ['selectLLMModel', 'reference'], value: modelId, required: true }),
      input({ key: 'systemPrompt', label: '提示词', renderTypeList: ['textarea', 'reference'], value: prompt }),
      input({ key: 'history', label: '聊天记录', valueType: 'chatHistory', renderTypeList: ['numberInput', 'reference'], value: history })
    ];
    if (question) inputs.push(input({ key: 'userChatInput', label: '用户问题', renderTypeList: ['reference', 'textarea'], value: question, required: true }));
    if (quoteQA !== undefined) inputs.push(input({ key: 'quoteQA', label: '知识库引用', valueType: 'datasetQuote', renderTypeList: ['reference'], value: quoteQA }));
    // 注意：不要给 temperature / maxToken 传空字符串。
    // 后端会把 '' 转成 1，导致输出被截断（finishReason: "length"）。
    // 思考模式（仅 reasoning 模型有意义，如 deepseek-v4.1-flash）
    // 顺序固定放在 isResponseAnswerText 之前，与画布生成的一致
    inputs.push(input({ key: 'aiChatReasoning', label: '思考模式', valueType: 'boolean',
                        renderTypeList: ['hidden'], value: reasoning }));
    if (reasoningEffort) {
      inputs.push(input({ key: 'aiChatReasoningEffort', label: '思考强度', valueType: 'string',
                          renderTypeList: ['hidden'], value: reasoningEffort }));
    }
    inputs.push(
      // 由 wf build 的 autoTuneNodeParams 按链路决定：
      //   输出被 answerNode 消费 → false（否则重复回复）
      //   无 answerNode 消费 → true
      input({ key: 'isResponseAnswerText', label: '', valueType: 'boolean', renderTypeList: ['hidden'], value: responseText })
    );
    return {
      nodeId: id, flowNodeType: 'chatNode', name,
      avatar: 'core/workflow/template/aiChat', position: pos(x, y),
      showSourceHandle: true, showTargetHandle: true, showStatus: true,
      templateType: 'ai', colorSchema: 'blueDark',
      inputs,
      outputs: [{ id: 'answerText', key: 'answerText', label: 'AI 回复内容', type: 'static', valueType: 'string', required: true }]
    };
  },

  /**
   * 意图识别。branches: [{key, label}]，key 会直接用于连线的 sourceHandle
   * 分支桩由 agents 动态渲染，outputs 只保留 cqResult
   */
  classify(id, { modelId, prompt = '', question, branches = [], name = '意图识别', x = 0, y = 0 }) {
    if (!branches.length) throw new Error('classify 至少需要一个分支');
    const keys = branches.map(b => b.key);
    if (new Set(keys).size !== keys.length) throw new Error('分支 key 不能重复');
    return {
      nodeId: id, flowNodeType: 'classifyQuestion', name,
      avatar: 'core/workflow/template/questionClassify', position: pos(x, y),
      showSourceHandle: true, showTargetHandle: true, showStatus: true,
      templateType: 'ai', colorSchema: 'purple',
      inputs: [
        input({ key: 'modelId', label: 'AI 模型', valueType: 'string', renderTypeList: ['selectLLMModel', 'reference'], value: modelId, required: true }),
        input({ key: 'systemPrompt', label: '背景知识', renderTypeList: ['textarea', 'reference'], value: prompt }),
        input({ key: 'history', label: '聊天记录', valueType: 'chatHistory', renderTypeList: ['numberInput', 'reference'], value: 6 }),
        input({ key: 'userChatInput', label: '用户问题', renderTypeList: ['reference', 'textarea'], value: question, required: true }),
        {
          key: 'agents', label: '', valueType: 'any', selectedType: 'custom',
          renderTypeList: ['custom'],
          value: branches.map(b => ({ value: b.label, key: b.key }))
        }
      ],
      outputs: [{ id: 'cqResult', key: 'cqResult', label: '分类结果', type: 'static', valueType: 'string', required: true }]
    };
  },

  /** 知识库搜索。datasets: [{datasetId, name, avatar?}] */
  /**
   * 知识库搜索节点（4.17+ 完整字段）。
   *
   * 为什么把可选字段全列出来：这些字段（标签过滤 / Rerank / 查询扩展 / 成员权限）
   * 都是前端画布「知识库搜索」节点的原生能力，服务端认；以前构造器只生成
   * datasets/similarity/limit，agent 想用标签过滤只能手写整个节点 JSON。
   *
   * tagFilter 两种写法都支持：
   *   · structured（4.17 默认）：{ logic:'AND', open:true, conditions:[{ tag, tagType, op, value }] }
   *   · legacy（老 JSON）：{ tags: { 标签名: [值] } } —— 自动推断 version=legacy
   * ⚠️ 标签过滤是商业版能力：实例 isPlus=false 时服务端**静默忽略**，不报错。
   */
  datasetSearch(id, {
    datasets = [], question, similarity = 0.4, limit = 3000,
    searchMode = 'embedding', embeddingWeight = 0.5,
    usingReRank = false, rerankModelId, rerankWeight = 0.5,
    extensionQuery = false, extensionModelId, extensionBg = '',
    authTmbId = false,
    tagFilter, tagFilterVersion,
    // ★ 4.18 起服务端只认 datasetSearchInput：写 userChatInput 会在提交时被静默 strip
    //   （实测 wf verify 报「提交的输入项被丢弃」，检索问题变空 → 节点等于没配）。
    //   FastGPT 的 dispatch 层虽然兼容读 userChatInput，但 schema 层已经不再保留它。
    questionKey = 'datasetSearchInput',
    name = '知识库搜索', x = 0, y = 0
  }) {
    if (!datasets.length) throw new Error('datasetSearch 需要至少一个知识库');

    // 标签过滤：接受对象或 JSON 字符串；version 没显式给就按形状推断
    let filterValue;
    let filterVersion = tagFilterVersion;
    if (tagFilter !== undefined && tagFilter !== null) {
      const obj = typeof tagFilter === 'string' ? JSON.parse(tagFilter) : tagFilter;
      // 注意枚举值是 legacy 不是 classic（FastGPT DatasetTagFilterVersionEnum）
      if (!filterVersion) filterVersion = obj && obj.tags ? 'legacy' : 'structured';
      filterValue = typeof tagFilter === 'string' ? tagFilter : JSON.stringify(obj);
    }

    const inputs = [
      input({
        key: 'datasets', label: '选择知识库', valueType: 'selectDataset',
        renderTypeList: ['selectDataset', 'reference'],
        // 保留调用方传入的额外字段（如 vectorModel：服务端不会自动补，丢了可能影响检索）
        value: datasets.map(d => ({ ...d, avatar: d.avatar || 'core/dataset/commonDatasetColor' })),
        required: true
      }),
      input({ key: 'similarity', label: '', valueType: 'number', renderTypeList: ['selectDatasetParamsModal'], value: similarity }),
      input({ key: 'limit', label: '', valueType: 'number', renderTypeList: ['hidden'], value: limit }),
      input({ key: 'searchMode', label: '', valueType: 'string', renderTypeList: ['hidden'], value: searchMode }),
      input({ key: 'embeddingWeight', label: '', valueType: 'number', renderTypeList: ['hidden'], value: embeddingWeight }),
      input({ key: 'usingReRank', label: '', valueType: 'boolean', renderTypeList: ['hidden'], value: usingReRank }),
      input({ key: 'rerankModelId', label: '', valueType: 'string', renderTypeList: ['hidden'], value: rerankModelId || '' }),
      input({ key: 'rerankWeight', label: '', valueType: 'number', renderTypeList: ['hidden'], value: rerankWeight }),
      input({ key: 'datasetSearchUsingExtensionQuery', label: '', valueType: 'boolean', renderTypeList: ['hidden'], value: extensionQuery }),
      input({ key: 'datasetSearchExtensionModelId', label: '', valueType: 'string', renderTypeList: ['hidden'], value: extensionModelId || '' }),
      input({ key: 'datasetSearchExtensionBg', label: '', valueType: 'string', renderTypeList: ['hidden'], value: extensionBg }),
      input({ key: 'authTmbId', label: '', valueType: 'boolean', renderTypeList: ['hidden'], value: authTmbId }),
      input({
        key: questionKey, label: '用户问题', valueType: 'string',
        renderTypeList: ['reference', 'textarea'], value: question, required: true
      }),
      input({
        key: 'collectionFilterVersion', label: '', valueType: 'string', renderTypeList: ['hidden'],
        value: filterVersion || 'structured'
      }),
      // ★ collectionFilterMatch 必须始终输出，且用对象形式。
      //   事故：以前只在传了 tagFilter 时才输出它 —— 结果节点只有 version 没有 match，
      //   前端进入「标签过滤已启用但没有任何条件」的状态，渲染出空条件行，
      //   「比较方式」下拉显示成占位「选择条件」。
      //   线上正常节点（含未配置过滤的）里这两个字段总是成对出现，
      //   match 的 valueType 是 object，不配条件时值是 {logic:'AND',open:false,conditions:[]}。
      input({
        key: 'collectionFilterMatch', label: '标签过滤', valueType: 'object',
        renderTypeList: ['datasetTagFilter', 'reference'],
        value: filterValue !== undefined
          ? (typeof filterValue === 'string' ? JSON.parse(filterValue) : filterValue)
          : { logic: 'AND', open: false, conditions: [] },
        isPro: true
      }),
    ];

    return {
      nodeId: id, flowNodeType: 'datasetSearchNode', name,
      avatar: 'core/workflow/template/datasetSearch', position: pos(x, y),
      showSourceHandle: true, showTargetHandle: true, showStatus: true,
      templateType: 'ai', colorSchema: 'blueLight',
      inputs,
      outputs: [{ id: 'quoteQA', key: 'quoteQA', label: '知识库引用', type: 'static', valueType: 'datasetQuote' }]
    };
  },

  /** 指定回复。content 支持引用数组或纯文本 */
  answer(id, { content, name = '指定回复', x = 0, y = 0 }) {
    return {
      nodeId: id, flowNodeType: 'answerNode', name,
      avatar: 'core/workflow/template/reply', position: pos(x, y),
      showSourceHandle: false, showTargetHandle: true,
      templateType: 'tools', colorSchema: 'blue',
      inputs: [input({ key: 'text', label: '回复内容', valueType: 'any', renderTypeList: ['textarea', 'reference'], value: content, required: true })],
      outputs: []
    };
  },

  /** 条件判断 */
  ifElse(id, { conditions = [], name = '条件判断', x = 0, y = 0 }) {
    return {
      nodeId: id, flowNodeType: 'ifElseNode', name,
      avatar: 'core/workflow/template/ifElse', position: pos(x, y),
      showSourceHandle: true, showTargetHandle: true,
      templateType: 'tools', colorSchema: 'blue',
      inputs: [
        input({ key: 'ifElseList', label: '', valueType: 'any', renderTypeList: ['custom'], value: conditions })
      ],
      outputs: [{ id: 'ifElseResult', key: 'ifElseResult', label: '判断结果', type: 'static', valueType: 'boolean' }]
    };
  },

  /** 文本拼接 */
  textConcat(id, { texts = [], name = '文本拼接', x = 0, y = 0 }) {
    return {
      nodeId: id, flowNodeType: 'textEditor', name,
      avatar: 'core/workflow/template/textConcat', position: pos(x, y),
      showSourceHandle: true, showTargetHandle: true,
      templateType: 'tools', colorSchema: 'blue',
      inputs: [input({ key: 'text', label: '文本', valueType: 'any', renderTypeList: ['textarea', 'reference'], value: texts })],
      outputs: [{ id: 'system_text', key: 'system_text', label: '拼接结果', type: 'static', valueType: 'string' }]
    };
  },

  /**
   * HTTP 请求节点。
   *
   * 坑1：请求头字段名是 system_httpHeader（单数），写成 system_httpHeaders 会被静默丢弃。
   * 坑2：除 headers 外，其余参数用 hidden + hidden 模式，否则运行时解析异常。
   * 坑3：body 里的变量引用必须写 {{$<实际nodeId>.<outputId>$}}，不能用 {{$pluginInput.xxx$}}。
   */
  http(id, {
    url = '', method = 'GET', headers = [], params = [], jsonBody, formBody = [],
    contentType = 'json', timeout = 30000, name = 'HTTP 请求', x = 0, y = 0
  }) {
    return {
      nodeId: id, flowNodeType: 'httpRequest468', name,
      avatar: 'core/workflow/template/httpRequest', position: pos(x, y),
      showSourceHandle: true, showTargetHandle: true, showStatus: true,
      templateType: 'tools', colorSchema: 'green',
      inputs: [
        { key:'system_addInputParam', label:'', valueType:'any', renderTypeList:['addInputParam'], selectedType:'addInputParam', value:[] },
        { key:'system_httpMethod', label:'请求方法', valueType:'string', renderTypeList:['hidden'], selectedType:'hidden', value:method },
        { key:'system_httpTimeout', label:'超时', valueType:'number', renderTypeList:['hidden'], selectedType:'hidden', value:timeout },
        { key:'system_httpReqUrl', label:'请求地址', valueType:'string', renderTypeList:['hidden'], selectedType:'hidden', value:url },
        { key:'system_header_secret', label:'鉴权', valueType:'object', renderTypeList:['hidden'], selectedType:'hidden', value:{} },
        { key:'system_httpHeader', label:'请求头', valueType:'any', renderTypeList:['custom'], selectedType:'custom', value:headers },
        { key:'system_httpParams', label:'查询参数', valueType:'any', renderTypeList:['hidden'], selectedType:'hidden', value:params },
        { key:'system_httpJsonBody', label:'JSON 请求体', valueType:'any', renderTypeList:['hidden'], selectedType:'hidden', value:jsonBody },
        { key:'system_httpFormBody', label:'表单', valueType:'any', renderTypeList:['hidden'], selectedType:'hidden', value:formBody },
        { key:'system_httpContentType', label:'内容类型', valueType:'string', renderTypeList:['hidden'], selectedType:'hidden', value:contentType }
      ],
      outputs: [
        { id: 'httpRawResponse', key: 'httpRawResponse', label: 'HTTP 返回', type: 'static', valueType: 'object' },
        { id: 'system_error_text', key: 'system_error_text', label: '错误', type: 'error', valueType: 'string' }
      ]
    };
  },

  /**
   * 工作流工具（plugin）的内部节点：pluginInput → ... → pluginOutput。
   * 返回 { input, output } 两个节点，中间流程自己拼。
   */
  pluginInput(id, { params = [], name = '输入', x = 0, y = 0 } = {}) {
    return {
      nodeId: id, flowNodeType: 'pluginInput', name,
      avatar: 'core/workflow/template/pluginInput', position: pos(x, y),
      showSourceHandle: true, showTargetHandle: false, isTool: true,
      inputs: params.map(p => ({
        key: p.key, label: p.label || p.key,
        valueType: p.valueType || 'string',
        required: !!p.required,
        renderTypeList: ['input'], selectedType: 'input',
        ...(p.value !== undefined ? { value: p.value } : {})
      })),
      outputs: params.map(p => ({
        id: p.key, key: p.key, label: p.label || p.key,
        type: 'static', valueType: p.valueType || 'string'
      }))
    };
  },

  pluginOutput(id, { from, name = '输出', x = 0, y = 0 } = {}) {
    if (!from) throw new Error('pluginOutput 需要 from 引用，如 ["n_http","httpRawResponse"]');
    return {
      nodeId: id, flowNodeType: 'pluginOutput', name,
      avatar: 'core/workflow/template/pluginOutput', position: pos(x, y),
      showSourceHandle: false, showTargetHandle: true, isTool: true,
      inputs: [{ key: 'result', label: '结果', valueType: 'object',
                 renderTypeList: ['reference'], selectedType: 'reference',
                 value: from, required: true }],
      outputs: []
    };
  },

  /**
   * pluginModule 节点：把已有 plugin 应用挂成工具。
   *
   * 坑：必须用 pluginModule（不是 tool），且参数要 agentGenerated 模式，
   *     否则 agent 传参永远是空字符串。
   * 用 edges 从 tools 节点的 selectedTools handle 连过来。
   */
  pluginModule(id, { appId, params = [], version = '', name, intro = '', avatar = 'core/app/type/pluginFill', x = 0, y = 0 }) {
    if (!appId) throw new Error('pluginModule 需要 appId（plugin 应用 ID）');
    return {
      nodeId: id, flowNodeType: 'pluginModule',
      name: name || '工具', intro,
      avatar, showStatus: true,
      version, isLatestVersion: true, catchError: false,
      pluginId: appId,
      currentCost: 0, hasTokenFee: false,
      inputs: [
        { key:'system_forbid_stream', label:'', valueType:'boolean', renderTypeList:['hidden'], selectedType:'hidden', value:true },
        ...params.map(p => ({
          key: p.key, label: p.label || p.key,
          valueType: p.valueType || 'string',
          value: p.value !== undefined ? p.value : '',
          renderTypeList: ['agentGenerated', 'input', 'reference'],
          selectedType: 'agentGenerated',
          defaultToAgentGenerated: true,
          toolDescription: p.label || p.key,
          customJsonSchema: {
            type: 'string',
            title: p.label || p.key,
            description: p.label || p.key,
            toolDescription: p.label || p.key,
            isToolParam: true
          }
        }))
      ],
      outputs: (params.length ? params.map(p => ({
        id: p.key, key: p.key, label: p.label || p.key, type: 'static', valueType: p.valueType || 'string'
      })) : [{ id: 'result', key: 'result', label: '结果', type: 'static', valueType: 'object' }]),
      pluginData: { name: name || '工具', avatar },
      position: pos(x, y)
    };
  },

  /**
   * 工具调用节点（agent v2 的 tools 节点）。
   * tools 通过 edges 用 selectedTools handle 连到 pluginModule / toolSet 节点。
   */
  toolCall(id, { modelId, prompt = '', question, history = 6, name = '工具调用', x = 0, y = 0, responseText = false }) {
    return {
      nodeId: id, flowNodeType: 'tools', name,
      avatar: 'core/workflow/template/toolCall', position: pos(x, y),
      showSourceHandle: true, showTargetHandle: true, showStatus: true,
      version: '4.9.2', catchError: false,
      inputs: [
        { key:'modelId', label:'AI 模型', valueType:'string', renderTypeList:['selectLLMModel','reference'], selectedType:'selectLLMModel', value:modelId, required:true },
        { key:'temperature', label:'', valueType:'number', renderTypeList:['hidden'], selectedType:'hidden' },
        { key:'maxToken', label:'', valueType:'number', renderTypeList:['hidden'], selectedType:'hidden' },
        { key:'isResponseAnswerText', label:'', valueType:'boolean', renderTypeList:['hidden'], selectedType:'hidden', value:responseText },
        { key:'systemPrompt', label:'提示词', valueType:'string', renderTypeList:['textarea','reference'], selectedType:'textarea', value:prompt },
        { key:'history', label:'聊天记录', valueType:'chatHistory', renderTypeList:['numberInput','reference'], selectedType:'numberInput', value:history },
        { key:'userChatInput', label:'用户问题', valueType:'string', renderTypeList:['reference','textarea'], selectedType:'reference', value:question, required:true }
      ],
      outputs: [
        { id:'answerText', key:'answerText', label:'AI 回复内容', type:'static', valueType:'string' },
        { id:'system_error_text', key:'system_error_text', label:'错误', type:'error', valueType:'string' }
      ]
    };
  },


  /**
   * 兜底：DSL 未覆盖的节点类型，直接传完整节点 JSON。
   * 仍然会走 CLI 的校验和保存，不会绕过安全网。
   * 用法: { "type": "raw", "id": "n_x", "node": { ...完整节点... } }
   */
  /**
   * 用户交互表单（formInput）。4.17+ 原生节点：
   * 运行到这里会暂停，等用户填表后再继续 —— 审批、补参数这类流程用它。
   *
   * forms 元素形如：
   *   { key:'amount', type:'input', label:'金额', required:true }
   *   { key:'agree',  type:'select', label:'是否同意', list:[{value:'同意'},{value:'拒绝'}] }
   * type 取值与前端一致：input / numberInput / select / multipleSelect / date / textarea / fileUpload…
   * 输出 formInputResult(object)，下游用 ['<nodeId>','formInputResult'] 引用。
   */
  formInput(id, { description = '', forms = [], name = '表单输入', x = 0, y = 0 }) {
    return {
      nodeId: id, flowNodeType: 'formInput', name,
      avatar: 'core/workflow/template/formInput', position: pos(x, y),
      showSourceHandle: true, showTargetHandle: true, showStatus: true,
      templateType: 'interactive', colorSchema: 'violetDeep',
      inputs: [
        input({ key: 'description', label: '说明', valueType: 'string', renderTypeList: ['textarea'], value: description }),
        input({ key: 'userInputForms', label: '', valueType: 'any', renderTypeList: ['custom'], value: forms }),
      ],
      outputs: [{ id: 'formInputResult', key: 'formInputResult', label: '表单结果', type: 'static', valueType: 'object' }],
    };
  },

  /**
   * 用户选择（userSelect）：运行到此处暂停，让用户点一个选项再继续。
   * options 元素：{ key:'option1', value:'确认' }
   * 输出 selectResult(string)。
   */
  userSelect(id, { description = '', options = [{ key: 'option1', value: 'Confirm' }, { key: 'option2', value: 'Cancel' }], name = '用户选择', x = 0, y = 0 }) {
    return {
      nodeId: id, flowNodeType: 'userSelect', name,
      avatar: 'core/workflow/template/userSelect', position: pos(x, y),
      showSourceHandle: false, showTargetHandle: true, showStatus: true,
      templateType: 'interactive', colorSchema: 'green',
      inputs: [
        input({ key: 'description', label: '说明', valueType: 'string', renderTypeList: ['textarea'], value: description }),
        input({ key: 'userSelectOptions', label: '选项', valueType: 'any', renderTypeList: ['custom', 'reference'], value: options }),
      ],
      outputs: [{ id: 'selectResult', key: 'selectResult', label: '选择结果', type: 'static', valueType: 'string' }],
    };
  },

  /**
   * 多路知识库结果合并（datasetConcatNode）：把多个搜索节点的 quoteQA 合成一路。
   * quotes 是引用数组，元素为 ['<searchNodeId>','quoteQA']。
   * 输出 quoteQA(datasetQuote)，下游 chat/answer 直接用。
   */
  datasetConcat(id, { quotes = [], limit = 3000, name = '知识库合并', x = 0, y = 0 }) {
    if (!quotes.length) throw new Error('datasetConcat 需要至少一路 quoteQA 引用');
    return {
      nodeId: id, flowNodeType: 'datasetConcatNode', name,
      avatar: 'core/workflow/template/datasetConcat', position: pos(x, y),
      showSourceHandle: true, showTargetHandle: true, showStatus: false,
      templateType: 'other', colorSchema: 'blue',
      inputs: [
        input({ key: 'limit', label: '最大引用字符数', valueType: 'number', renderTypeList: ['custom'], value: limit }),
        input({ key: 'system_datasetQuoteList', label: '', valueType: 'any', renderTypeList: ['custom'], value: [] }),
        ...quotes.map((q, i) => input({
          key: `quote_${i + 1}`, label: `引用-${i + 1}`, valueType: 'datasetQuote',
          renderTypeList: ['reference'], value: q, required: true, canEdit: true,
        })),
      ],
      outputs: [{ id: 'quoteQA', key: 'quoteQA', label: '知识库引用', type: 'static', valueType: 'datasetQuote' }],
    };
  },

  /** 工具调用终止（stopTool）：agent/toolCall 里显式结束工具循环。无输入无输出。 */
  stopTool(id, { name = '工具调用结束', x = 0, y = 0 } = {}) {
    return {
      nodeId: id, flowNodeType: 'stopTool', name,
      avatar: 'core/workflow/template/stopTool', position: pos(x, y),
      showSourceHandle: false, showTargetHandle: true, showStatus: false,
      templateType: 'ai', colorSchema: 'violet',
      inputs: [], outputs: [],
    };
  },

  // ---------- 挂载型：AI 应用 / 工具 / 工具集（运行时动态生成 inputs） ----------
  /**
   * 子应用调用（appModule）：把另一个应用（advanced/simple/plugin…）当节点用。
   * 形状与 pluginModule 一致：appId 走节点顶层 pluginId，params 声明后运行时自动生成输入。
   */
  appModule(id, { appId, params = [], version = '', name, intro = '', avatar = 'core/app/type/workflowFill', x = 0, y = 0 }) {
    if (!appId) throw new Error('appModule 需要 appId（被调用应用 ID）');
    return {
      nodeId: id, flowNodeType: 'appModule', name: name || '子应用', intro,
      avatar, position: pos(x, y),
      showSourceHandle: true, showTargetHandle: true, showStatus: false,
      templateType: 'other', colorSchema: 'skyBlue',
      version, isLatestVersion: true, catchError: false,
      pluginId: appId, currentCost: 0, hasTokenFee: false, isTool: true,
      inputs: params.map(p => input({
        key: p.key, label: p.label || p.key, valueType: p.valueType || 'string',
        value: p.value !== undefined ? p.value : '', renderTypeList: ['reference', 'input'],
      })),
      outputs: [],
    };
  },

  /** 工具调用（tool）：单个 plugin 工具作为节点。params 声明后运行时生成输入。 */
  tool(id, { appId, params = [], version = '', name, intro = '', x = 0, y = 0 }) {
    if (!appId) throw new Error('tool 需要 appId（工具应用 ID）');
    return {
      nodeId: id, flowNodeType: 'tool', name: name || '工具', intro,
      avatar: 'core/workflow/template/tool', position: pos(x, y),
      showSourceHandle: true, showTargetHandle: true, showStatus: false,
      templateType: 'other', colorSchema: 'blue',
      version, isLatestVersion: true, pluginId: appId, isTool: true,
      inputs: params.map(p => input({
        key: p.key, label: p.label || p.key, valueType: p.valueType || 'string',
        value: p.value !== undefined ? p.value : '', renderTypeList: ['reference', 'input'],
      })),
      outputs: [],
    };
  },

  /** 工具集（toolSet）：一组工具，运行时展开成子工具。 */
  toolSet(id, { appId, version = '', name = '工具集', x = 0, y = 0 }) {
    if (!appId) throw new Error('toolSet 需要 appId（工具集应用 ID）');
    return {
      nodeId: id, flowNodeType: 'toolSet', name,
      avatar: 'core/workflow/template/toolSet', position: pos(x, y),
      showSourceHandle: true, showTargetHandle: true, showStatus: false,
      templateType: 'other', colorSchema: 'blue',
      version, isLatestVersion: true, pluginId: appId, isTool: true,
      inputs: [], outputs: [],
    };
  },

  // ---------- 循环（loopRun 容器 + 起止） ----------
  /**
   * 循环运行容器（loopRun）。子节点必须挂 parentNodeId = 本节点 id，
   * 且本节点的 childrenNodeIdList 要列出全部子节点（normalize 会自动补齐这条链）。
   * mode: array（遍历数组）| conditional（条件循环）
   */
  loopRun(id, { loopInputArray, mode = 'array', name = '循环运行', x = 0, y = 0 }) {
    if (!loopInputArray) throw new Error('loopRun 需要 loopInputArray（引用一个数组变量）');
    return {
      nodeId: id, flowNodeType: 'loopRun', name, intro: '',
      avatar: 'core/workflow/template/loopRun', position: pos(x, y),
      showStatus: true, catchError: false,
      templateType: 'other', colorSchema: 'blue',
      inputs: [
        { key: 'loopRunMode', label: '循环方式', valueType: 'string', required: true,
          selectedType: 'select', renderTypeList: ['select'], value: mode,
          list: [
            { label: '按数组循环', value: 'array' },
            { label: '按条件循环', value: 'conditional' },
          ] },
        // value 直接是引用二元组（['nodeId','outputKey']），不要包一层数组
        { key: 'loopRunInputArray', label: '循环数组', valueType: 'arrayAny', required: true,
          selectedType: 'reference', renderTypeList: ['reference'], value: loopInputArray },
        // childrenNodeIdList 留空：由 normalize 从子节点的 parentNodeId / edges 自动补齐。
        // 手动塞 ['子节点a','子节点b'] 会被 lint 当成 [nodeId, outputKey] 引用解析。
        // childrenNodeIdList 留空由 normalize 补齐；nodeWidth/nodeHeight 不传 ——
        // 4.18 的 loopRun schema 会 strip 掉它们（实测），画布尺寸前端自己算
        { key: 'childrenNodeIdList', label: '', valueType: 'arrayString',
          selectedType: 'hidden', renderTypeList: ['hidden'], value: [] },
      ],
      outputs: [{ id: 'errorText', key: 'errorText', label: '错误信息', type: 'error', valueType: 'string' }],
    };
  },

  /** 循环体起点（loopRun 的子节点）。parent = 所属 loopRun 的 nodeId。 */
  loopRunStart(id, { parent, mode = 'array', name = '循环开始', x = 0, y = 0 }) {
    return {
      nodeId: id, flowNodeType: 'loopRunStart', name, intro: '',
      avatar: 'core/workflow/template/loopRunStart', position: pos(x, y),
      showSourceHandle: true, showTargetHandle: false, showStatus: false,
      templateType: 'other', colorSchema: 'blue',
      ...(parent ? { parentNodeId: parent } : {}),
      inputs: [
        { key: 'loopRunMode', label: '', valueType: 'string', selectedType: 'hidden', renderTypeList: ['hidden'], value: mode },
        { key: 'nestedStartInput', label: '', valueType: 'arrayAny', selectedType: 'hidden', renderTypeList: ['hidden'], value: [] },
        { key: 'nestedStartIndex', label: '', valueType: 'number', selectedType: 'hidden', renderTypeList: ['hidden'], value: 0 },
      ],
      outputs: [
        { id: 'currentIndex', key: 'currentIndex', label: '当前序号', type: 'static', valueType: 'number' },
        { id: 'currentItem', key: 'currentItem', label: '当前元素', type: 'static', valueType: 'any' },
        { id: 'currentIteration', key: 'currentIteration', label: '当前轮次', type: 'static', valueType: 'number' },
      ],
    };
  },

  /** 循环中断（loopRunBreak）：在循环体里提前结束。无输入无输出。 */
  loopRunBreak(id, { parent, name = '跳出循环', x = 0, y = 0 } = {}) {
    return {
      nodeId: id, flowNodeType: 'loopRunBreak', name, intro: '',
      avatar: 'core/workflow/template/loopRunBreak', position: pos(x, y),
      showSourceHandle: false, showTargetHandle: true, showStatus: false,
      templateType: 'other', colorSchema: 'blue',
      ...(parent ? { parentNodeId: parent } : {}),
      inputs: [], outputs: [],
    };
  },

  // ---------- 编辑器 / UI 类（无运行时行为，但要能生成才能通过画布校验） ----------
  /** 空节点：画布上的占位，不执行。 */
  emptyNode(id, { name = '空节点', x = 0, y = 0 } = {}) {
    return {
      nodeId: id, flowNodeType: 'emptyNode', name,
      avatar: 'core/workflow/template/emptyNode', position: pos(x, y),
      showSourceHandle: true, showTargetHandle: true, showStatus: false,
      inputs: [], outputs: [],
    };
  },

  /** 注释：只显示在画布上，不参与执行。 */
  comment(id, { text = '', size = 16, x = 0, y = 0 } = {}) {
    return {
      nodeId: id, flowNodeType: 'comment', name: '注释',
      position: pos(x, y),
      showSourceHandle: false, showTargetHandle: false, showStatus: false,
      inputs: [
        input({ key: 'commentText', label: '注释内容', valueType: 'string', renderTypeList: ['textarea'], value: text }),
        input({ key: 'commentSize', label: '字号', valueType: 'number', renderTypeList: ['numberInput'], value: size }),
      ],
      outputs: [],
    };
  },

  /** 全局变量节点：编辑器里的变量声明载体，运行时不产生节点轨迹。 */
  globalVariable(id, { name = '全局变量', x = 0, y = 0 } = {}) {
    return {
      nodeId: id, flowNodeType: 'globalVariable', name,
      position: pos(x, y),
      showSourceHandle: false, showTargetHandle: false, showStatus: false,
      inputs: [], outputs: [],
    };
  },

  /** 工具自定义字段（toolParams）：给工具补参数声明，运行时动态生成输入。 */
  toolParams(id, { name = '工具参数', x = 0, y = 0 } = {}) {
    return {
      nodeId: id, flowNodeType: 'toolParams', name,
      avatar: 'core/workflow/template/toolParams', position: pos(x, y),
      showSourceHandle: true, showTargetHandle: true, showStatus: false,
      templateType: 'other', colorSchema: 'indigo', isTool: true,
      inputs: [], outputs: [],
    };
  },

  /** 自定义反馈（customFeedback）：让用户对本次回答打自定义分。 */
  customFeedback(id, { text = '', name = '自定义反馈', x = 0, y = 0 } = {}) {
    return {
      nodeId: id, flowNodeType: 'customFeedback', name,
      avatar: 'core/workflow/template/customFeedback', position: pos(x, y),
      showSourceHandle: true, showTargetHandle: true, showStatus: false,
      templateType: 'other', colorSchema: 'blue',
      inputs: [input({ key: 'textareaInput', label: '反馈说明', valueType: 'string', renderTypeList: ['textarea'], value: text })],
      outputs: [],
    };
  },

  raw(id, { node: rawNode } = {}) {
    if (!rawNode || typeof rawNode !== 'object') throw new Error('raw 节点需要 node 字段（完整节点 JSON）');
    const n = { ...rawNode, nodeId: id || rawNode.nodeId };
    if (!n.nodeId) throw new Error('raw 节点缺少 nodeId');
    if (!n.flowNodeType) throw new Error('raw 节点缺少 flowNodeType');
    if (!Array.isArray(n.inputs)) n.inputs = [];
    if (!Array.isArray(n.outputs)) n.outputs = [];
    if (!n.position) n.position = { x: 0, y: 0 };
    // 补齐常见的引用输入陷阱
    for (const inp of n.inputs) {
      const isRef = Array.isArray(inp.value) && inp.value.length === 2 && typeof inp.value[0] === 'string';
      if (isRef && inp.selectedType !== 'reference') inp.selectedType = 'reference';
    }
    return n;
  },

  /**
   * 并行容器：把一个数组按元素并发跑一遍循环体
   *
   * 循环体由 edges 决定：从 loopStart 沿边走，走到 loopEnd 为止。
   * childrenNodeIdList 与子节点 parentNodeId 由 validate.mjs 的 normalize 自动补全，
   * 这里留空即可 —— 以前没有这个构造函数，只能手写 raw，漏字段就会被服务端静默丢节点。
   */
  parallelRun(id, { loopInputArray, maxConcurrency = 10, maxRetry = 2, name = '并行运行', x = 0, y = 0 }) {
    return {
      nodeId: id, flowNodeType: 'parallelRun', name, intro: '',
      avatar: 'core/workflow/template/parallelRun', position: pos(x, y),
      showStatus: true, catchError: false,
      inputs: [
        { key: 'loopInputArray', label: 'workflow:loop_input_array', valueType: 'arrayAny', required: true,
          selectedType: 'reference', renderTypeList: ['reference'],
          value: [loopInputArray], canAgentGenerated: false },
        { key: 'parallelRunMaxConcurrency', label: 'workflow:parallel_run_max_concurrency', valueType: 'number',
          required: true, max: 10, min: 1, selectedType: 'numberInput', renderTypeList: ['numberInput'],
          value: maxConcurrency, description: 'workflow:parallel_run_max_concurrency_tip', canAgentGenerated: false },
        { key: 'parallelRunMaxRetryTimes', label: 'workflow:parallel_run_max_retry_times', valueType: 'number',
          required: true, max: 5, min: 0, selectedType: 'numberInput', renderTypeList: ['numberInput'],
          value: maxRetry, description: 'workflow:parallel_run_max_retry_times_tip', canAgentGenerated: false },
        { key: 'childrenNodeIdList', label: '', valueType: 'arrayString',
          selectedType: 'hidden', renderTypeList: ['hidden'], value: [] },
        { key: 'nodeWidth', label: '', valueType: 'number', selectedType: 'hidden', renderTypeList: ['hidden'], value: 3718 },
        { key: 'nodeHeight', label: '', valueType: 'number', selectedType: 'hidden', renderTypeList: ['hidden'], value: 1211 },
        { key: 'loopNodeInputHeight', label: '', valueType: 'number', selectedType: 'hidden', renderTypeList: ['hidden'], value: 253 }
      ],
      outputs: [
        { id: 'parallelSuccessResults', key: 'parallelSuccessResults', type: 'static', valueType: 'arrayAny',
          label: 'workflow:parallel_success_results',
          description: '所有执行成功的任务输出，按输入顺序排列（仅包含成功项）。' },
        { id: 'parallelFullResults', key: 'parallelFullResults', type: 'static', valueType: 'arrayObject',
          label: 'workflow:parallel_full_results',
          description: '与输入数组等长的结果数组，每项形如 {success, message, data}。' },
        { id: 'parallelStatus', key: 'parallelStatus', type: 'static', valueType: 'string',
          label: 'workflow:parallel_status',
          description: '整体执行状态：success / partial_success / failed。' }
      ]
    };
  },

  /** 循环体起点。parent 可省略——normalize 会从所属 parallelRun 推断 */
  loopStart(id, { parent, name = '批次开始', x = 0, y = 0 } = {}) {
    const n = {
      nodeId: id, flowNodeType: 'loopStart', name, intro: '',
      avatar: 'core/workflow/template/loopStart', position: pos(x, y),
      showStatus: false, catchError: false,
      inputs: [
        { key: 'loopStartInput', label: '', valueType: 'any', required: true, selectedType: 'hidden', renderTypeList: ['hidden'] },
        { key: 'loopStartIndex', label: 'workflow:Array_element_index', valueType: 'number', selectedType: 'hidden', renderTypeList: ['hidden'] }
      ],
      outputs: [
        { id: 'loopStartIndex', key: 'loopStartIndex', type: 'static', valueType: 'number', label: 'workflow:Array_element_index' },
        { id: 'loopStartInput', key: 'loopStartInput', type: 'static', valueType: 'any', label: '数组元素', required: false }
      ]
    };
    if (parent) n.parentNodeId = parent;
    return n;
  },

  /** 循环体终点：input 指向循环体内最后一个节点的输出，收集成数组交给 parallelRun */
  loopEnd(id, { parent, input, name = '批次结束', x = 0, y = 0 } = {}) {
    const n = {
      nodeId: id, flowNodeType: 'loopEnd', name, intro: '',
      avatar: 'core/workflow/template/loopEnd', position: pos(x, y),
      showStatus: false, catchError: false,
      inputs: [
        { key: 'loopEndInput', label: '', valueType: 'any', required: true,
          selectedType: 'reference', renderTypeList: ['agentGenerated', 'reference'],
          ...(input ? { value: input } : {}) }
      ],
      outputs: []
    };
    if (parent) n.parentNodeId = parent;
    return n;
  },

  /**
   * 写回全局变量
   *
   * updates: { 变量名: [nodeId, outputKey] } 或 { 变量名: { value: [...], valueType: 'string' } }
   * 只引用的变量会被 FastGPT 持久化到该 chatId 上，下次调用能读到。
   */
  variableUpdate(id, { updates = {}, name = '更新变量', x = 0, y = 0 }) {
    const list = Object.entries(updates).map(([key, spec]) => {
      const ref = Array.isArray(spec) ? spec : spec.value;
      const valueType = Array.isArray(spec) ? 'string' : (spec.valueType || 'string');
      return {
        variable: ['VARIABLE_NODE_ID', key],
        value: ref,
        valueType,
        renderType: 'reference'
      };
    });
    return {
      nodeId: id, flowNodeType: 'variableUpdate', name, intro: '',
      avatar: 'core/workflow/template/variableUpdate', position: pos(x, y),
      showStatus: true,
      inputs: [
        { key: 'updateList', label: '', valueType: 'any', selectedType: 'hidden', renderTypeList: ['hidden'], value: list }
      ],
      outputs: []
    };
  },

  /**
   * 代码执行（sandbox）
   *
   * inputs  : 动态输入（只支持引用），元素形如 { key, label, value: ['nodeId','outputId'], valueType? }
   *           工具（plugin）里几乎必用：code 节点靠这些引用拿到上游 http 的返回
   * outputs : 默认声明 system_rawResponse / system_error_text。
   *           必需——否则 pluginOutput 没法引用 code 的结果（ref_output 报错）
   */
  code(id, { code = '', language = 'js', name = '代码运行', inputs: dynInputs = [], outputs, x = 0, y = 0 }) {
    return {
      nodeId: id, flowNodeType: 'code', name,
      avatar: 'core/workflow/template/codeRun', position: pos(x, y),
      // catchError=true（服务端默认）会让画布给每个代码节点多渲染一个「错误信息」
      // 出口，并多连一条 source_catch 边到下游。官方内置模板的代码节点都是 false。
      catchError: false,
      showSourceHandle: true, showTargetHandle: true, showStatus: true,
      templateType: 'tools', colorSchema: 'blue',
      inputs: [
        {
          key: 'system_addInputParam', label: '', valueType: 'dynamic', required: false,
          // 缺 customInputConfig 时前端渲染不出「自定义变量」表格，
          // 会报「存在未完成的输入变量配置」。整份照服务端默认值抄。
          customInputConfig: {
            selectValueTypeList: ['string', 'number', 'boolean', 'object', 'arrayString', 'arrayNumber',
              'arrayBoolean', 'arrayObject', 'arrayAny', 'any', 'chatHistory', 'datasetQuote', 'dynamic',
              'selectDataset', 'selectApp'],
            showDefaultValue: true, showDescription: false
          },
          renderTypeList: ['addInputParam'], selectedType: 'addInputParam', value: [],
          description: 'workflow:these_variables_will_be_input_parameters_for_code_execution',
          canAgentGenerated: false
        },
        // codeType / code 都必须走 hidden+custom：官方模板如此，
        // 用 select 渲染出来的下拉框会让画布判「存在未完成的输入变量配置」
        input({ key: 'codeType', label: '', valueType: 'string', renderTypeList: ['hidden'], selectedType: 'hidden', value: language }),
        input({ key: 'code', label: '', valueType: 'string', renderTypeList: ['custom'], selectedType: 'custom', value: code }),
        ...dynInputs.map(d => ({
          key: d.key,
          label: d.label || d.key,
          // 默认 any：动态输入可能引用数组/对象（如 parallelSuccessResults），
          // 声明成 string 会类型不匹配，画布判「存在未完成的输入变量配置」
          valueType: d.valueType || 'any',
          required: d.required !== false,
          canEdit: true,
          // 只给 reference：带上 agentGenerated 会让前端认为该输入「可由 AI 生成」，
          // 从而要求额外配置，画布直接报「存在未完成的输入变量配置」。
          renderTypeList: ['reference'],
          selectedType: 'reference',
          value: d.value
        }))
      ],
      // 系统输出必须始终存在：画布渲染输出列表时依赖它们，缺了会报
      // 「存在未完成的输入变量配置」。给了自定义 outputs 也要合并，不能顶替。
      outputs: (() => {
        const SYS = [
          { id: 'system_rawResponse', key: 'system_rawResponse', label: 'workflow:full_response_data', type: 'static', valueType: 'object', description: '' },
          { id: 'error', key: 'error', label: 'workflow:error_text', type: 'error', valueType: 'string', description: '' }
        ];
        if (!outputs) return SYS;
        const have = new Set(outputs.map(o => o.key));
        return [...SYS.filter(s => !have.has(s.key)), ...outputs.map(o => ({ description: '', ...o }))];
      })()
    };
  }
};
