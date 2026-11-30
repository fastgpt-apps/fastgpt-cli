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
// 由 tools/gen-node-catalog.mjs 从 lib/nodes.mjs 生成，请勿手改。
// 用途：单文件打包后源码不可读时的回退清单；改动 lib/nodes.mjs 后重跑生成脚本。
export const NODE_CATALOG_SNAPSHOT = [
  { ctor: "start", flowNodeType: "workflowStart", avatar: "core/workflow/template/workflowStart", templateType: "systemInput", params: [{"name":"withFiles","noDefault":false}] },
  { ctor: "readFiles", flowNodeType: "readFiles", avatar: "core/workflow/template/readFiles", templateType: "tools", params: [{"name":"files","noDefault":true},{"name":"fileUrlList","noDefault":true}] },
  { ctor: "agent", flowNodeType: "agent", avatar: "core/workflow/template/agent", templateType: "ai", params: [{"name":"modelId","noDefault":true},{"name":"prompt","noDefault":false},{"name":"question","noDefault":true},{"name":"tools","noDefault":false},{"name":"history","noDefault":false}] },
  { ctor: "contentExtract", flowNodeType: "contentExtract", avatar: "core/workflow/template/extractJson", templateType: "ai", params: [{"name":"modelId","noDefault":true},{"name":"description","noDefault":false},{"name":"text","noDefault":true},{"name":"keys","noDefault":false}] },
  { ctor: "chat", flowNodeType: "chatNode", avatar: "core/workflow/template/aiChat", templateType: "ai", params: [{"name":"modelId","noDefault":true},{"name":"prompt","noDefault":false},{"name":"question","noDefault":true},{"name":"quoteQA","noDefault":true},{"name":"history","noDefault":false},{"name":"responseText","noDefault":true},{"name":"reasoning","noDefault":false},{"name":"reasoningEffort","noDefault":true}] },
  { ctor: "classify", flowNodeType: "classifyQuestion", avatar: "core/workflow/template/questionClassify", templateType: "ai", params: [{"name":"modelId","noDefault":true},{"name":"prompt","noDefault":false},{"name":"question","noDefault":true},{"name":"branches","noDefault":false}] },
  { ctor: "datasetSearch", flowNodeType: "datasetSearchNode", avatar: "core/workflow/template/datasetSearch", templateType: "ai", params: [{"name":"datasets","noDefault":false},{"name":"question","noDefault":true},{"name":"similarity","noDefault":false},{"name":"limit","noDefault":false},{"name":"searchMode","noDefault":false},{"name":"embeddingWeight","noDefault":false},{"name":"usingReRank","noDefault":false},{"name":"rerankModelId","noDefault":true},{"name":"rerankWeight","noDefault":false},{"name":"extensionQuery","noDefault":false},{"name":"extensionModelId","noDefault":true},{"name":"extensionBg","noDefault":false},{"name":"authTmbId","noDefault":false},{"name":"tagFilter","noDefault":true},{"name":"tagFilterVersion","noDefault":true}] },
  { ctor: "answer", flowNodeType: "answerNode", avatar: "core/workflow/template/reply", templateType: "tools", params: [{"name":"content","noDefault":true}] },
  { ctor: "ifElse", flowNodeType: "ifElseNode", avatar: "core/workflow/template/ifElse", templateType: "tools", params: [{"name":"conditions","noDefault":false}] },
  { ctor: "textConcat", flowNodeType: "textEditor", avatar: "core/workflow/template/textConcat", templateType: "tools", params: [{"name":"texts","noDefault":false}] },
  { ctor: "http", flowNodeType: "httpRequest468", avatar: "core/workflow/template/httpRequest", templateType: "tools", params: [{"name":"url","noDefault":false},{"name":"method","noDefault":false},{"name":"headers","noDefault":false},{"name":"params","noDefault":false},{"name":"jsonBody","noDefault":true},{"name":"formBody","noDefault":false},{"name":"contentType","noDefault":false},{"name":"timeout","noDefault":false}] },
  { ctor: "pluginInput", flowNodeType: "pluginInput", avatar: "core/workflow/template/pluginInput", templateType: null, params: [{"name":"params","noDefault":false}] },
  { ctor: "pluginOutput", flowNodeType: "pluginOutput", avatar: "core/workflow/template/pluginOutput", templateType: null, params: [{"name":"from","noDefault":true}] },
  { ctor: "pluginModule", flowNodeType: "pluginModule", avatar: null, templateType: null, params: [{"name":"appId","noDefault":true},{"name":"params","noDefault":false},{"name":"version","noDefault":false},{"name":"intro","noDefault":false},{"name":"avatar","noDefault":false}] },
  { ctor: "toolCall", flowNodeType: "tools", avatar: "core/workflow/template/toolCall", templateType: null, params: [{"name":"modelId","noDefault":true},{"name":"prompt","noDefault":false},{"name":"question","noDefault":true},{"name":"history","noDefault":false},{"name":"responseText","noDefault":false}] },
  { ctor: "formInput", flowNodeType: "formInput", avatar: "core/workflow/template/formInput", templateType: "interactive", params: [{"name":"description","noDefault":false},{"name":"forms","noDefault":false}] },
  { ctor: "userSelect", flowNodeType: "userSelect", avatar: "core/workflow/template/userSelect", templateType: "interactive", params: [{"name":"description","noDefault":false},{"name":"options","noDefault":false}] },
  { ctor: "datasetConcat", flowNodeType: "datasetConcatNode", avatar: "core/workflow/template/datasetConcat", templateType: "other", params: [{"name":"quotes","noDefault":false},{"name":"limit","noDefault":false}] },
  { ctor: "stopTool", flowNodeType: "stopTool", avatar: "core/workflow/template/stopTool", templateType: "ai", params: [] },
  { ctor: "appModule", flowNodeType: "appModule", avatar: null, templateType: "other", params: [{"name":"appId","noDefault":true},{"name":"params","noDefault":false},{"name":"version","noDefault":false},{"name":"intro","noDefault":false},{"name":"avatar","noDefault":false}] },
  { ctor: "tool", flowNodeType: "tool", avatar: "core/workflow/template/tool", templateType: "other", params: [{"name":"appId","noDefault":true},{"name":"params","noDefault":false},{"name":"version","noDefault":false},{"name":"intro","noDefault":false}] },
  { ctor: "toolSet", flowNodeType: "toolSet", avatar: "core/workflow/template/toolSet", templateType: "other", params: [{"name":"appId","noDefault":true},{"name":"version","noDefault":false}] },
  { ctor: "loopRun", flowNodeType: "loopRun", avatar: "core/workflow/template/loopRun", templateType: "other", params: [{"name":"loopInputArray","noDefault":true},{"name":"mode","noDefault":false}] },
  { ctor: "loopRunStart", flowNodeType: "loopRunStart", avatar: "core/workflow/template/loopRunStart", templateType: "other", params: [{"name":"parent","noDefault":true},{"name":"mode","noDefault":false}] },
  { ctor: "loopRunBreak", flowNodeType: "loopRunBreak", avatar: "core/workflow/template/loopRunBreak", templateType: "other", params: [{"name":"parent","noDefault":true}] },
  { ctor: "emptyNode", flowNodeType: "emptyNode", avatar: "core/workflow/template/emptyNode", templateType: null, params: [] },
  { ctor: "comment", flowNodeType: "comment", avatar: null, templateType: null, params: [{"name":"text","noDefault":false},{"name":"size","noDefault":false}] },
  { ctor: "globalVariable", flowNodeType: "globalVariable", avatar: null, templateType: null, params: [] },
  { ctor: "toolParams", flowNodeType: "toolParams", avatar: "core/workflow/template/toolParams", templateType: "other", params: [] },
  { ctor: "customFeedback", flowNodeType: "customFeedback", avatar: "core/workflow/template/customFeedback", templateType: "other", params: [{"name":"text","noDefault":false}] },
  { ctor: "parallelRun", flowNodeType: "parallelRun", avatar: "core/workflow/template/parallelRun", templateType: null, params: [{"name":"loopInputArray","noDefault":true},{"name":"maxConcurrency","noDefault":false},{"name":"maxRetry","noDefault":false}] },
  { ctor: "loopStart", flowNodeType: "loopStart", avatar: "core/workflow/template/loopStart", templateType: null, params: [{"name":"parent","noDefault":true}] },
  { ctor: "loopEnd", flowNodeType: "loopEnd", avatar: "core/workflow/template/loopEnd", templateType: null, params: [{"name":"parent","noDefault":true},{"name":"input","noDefault":true}] },
  { ctor: "variableUpdate", flowNodeType: "variableUpdate", avatar: "core/workflow/template/variableUpdate", templateType: null, params: [{"name":"updates","noDefault":false}] },
  { ctor: "code", flowNodeType: "code", avatar: "core/workflow/template/codeRun", templateType: "tools", params: [{"name":"code","noDefault":false},{"name":"language","noDefault":false},{"name":"dynInputs","noDefault":false},{"name":"outputs","noDefault":true}] },
];
