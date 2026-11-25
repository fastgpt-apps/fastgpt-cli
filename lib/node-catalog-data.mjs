// 由 tools/gen-node-catalog.mjs 从 lib/nodes.mjs 生成，请勿手改。
// 用途：单文件打包后源码不可读时的回退清单；改动 lib/nodes.mjs 后重跑生成脚本。
export const NODE_CATALOG_SNAPSHOT = [
  { ctor: "start", flowNodeType: "workflowStart", avatar: "core/workflow/template/workflowStart", templateType: "systemInput" },
  { ctor: "readFiles", flowNodeType: "readFiles", avatar: "core/workflow/template/readFiles", templateType: "tools" },
  { ctor: "agent", flowNodeType: "agent", avatar: "core/workflow/template/agent", templateType: "ai" },
  { ctor: "contentExtract", flowNodeType: "contentExtract", avatar: "core/workflow/template/extractJson", templateType: "ai" },
  { ctor: "chat", flowNodeType: "chatNode", avatar: "core/workflow/template/aiChat", templateType: "ai" },
  { ctor: "classify", flowNodeType: "classifyQuestion", avatar: "core/workflow/template/questionClassify", templateType: "ai" },
  { ctor: "datasetSearch", flowNodeType: "datasetSearchNode", avatar: "core/workflow/template/datasetSearch", templateType: "ai" },
  { ctor: "answer", flowNodeType: "answerNode", avatar: "core/workflow/template/reply", templateType: "tools" },
  { ctor: "ifElse", flowNodeType: "ifElseNode", avatar: "core/workflow/template/ifElse", templateType: "tools" },
  { ctor: "textConcat", flowNodeType: "textEditor", avatar: "core/workflow/template/textConcat", templateType: "tools" },
  { ctor: "http", flowNodeType: "httpRequest468", avatar: "core/workflow/template/httpRequest", templateType: "tools" },
  { ctor: "pluginInput", flowNodeType: "pluginInput", avatar: "core/workflow/template/pluginInput", templateType: null },
  { ctor: "pluginOutput", flowNodeType: "pluginOutput", avatar: "core/workflow/template/pluginOutput", templateType: null },
  { ctor: "pluginModule", flowNodeType: "pluginModule", avatar: null, templateType: null },
  { ctor: "toolCall", flowNodeType: "tools", avatar: "core/workflow/template/toolCall", templateType: null },
  { ctor: "parallelRun", flowNodeType: "parallelRun", avatar: "core/workflow/template/parallelRun", templateType: null },
  { ctor: "loopStart", flowNodeType: "loopStart", avatar: "core/workflow/template/loopStart", templateType: null },
  { ctor: "loopEnd", flowNodeType: "loopEnd", avatar: "core/workflow/template/loopEnd", templateType: null },
  { ctor: "variableUpdate", flowNodeType: "variableUpdate", avatar: "core/workflow/template/variableUpdate", templateType: null },
  { ctor: "code", flowNodeType: "code", avatar: "core/workflow/template/codeRun", templateType: "tools" },
];
