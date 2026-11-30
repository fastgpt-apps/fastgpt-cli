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
// 目标实例的规则集指纹（ruleset）
//
// 为什么需要：本地校验规则是「照着某一版平台行为写死的」。平台升级后规则会漂，
// 但 CLI 不会自动知道。这个模块把「我校准时看到的官方规则集」固化成 manifest，
// 并提供与目标实例版本的比对，让漂移可见。
//
// 数据来源（重要，别再搞混）：
//   · diagnosticCodes —— 从 **线上实例 cloud.fastgpt.cn (systemVersion 4.17.3)** 前端
//     实际加载的 js chunk 里直接提取的字符串字面量，不是从 GitHub 源码抄的
//   · localIssueToDiagnostic —— 本地 issue code 到官方诊断码的**近似**映射，
//     只用于估算覆盖度，不代表语义完全等价
//
// 校准方法（目标实例升级后重跑一次）：见 calibrateRuleset() 返回的 steps

/** 我校准规则集时，目标实例的版本 */
export const CALIBRATED_WITH = '4.17.3';

/** 官方 WorkflowDiagnosticCodeEnum 的全量值（4.17.3 实测 115 个） */
export const DIAGNOSTIC_CODES = [
  'WORKFLOW_APP_METADATA_UPDATE_FORBIDDEN',
  'WORKFLOW_BASE_CHECKSUM_MISMATCH',
  'WORKFLOW_BINDING_REQUIRED',
  'WORKFLOW_BINDING_UNVERIFIED',
  'WORKFLOW_BRANCH_CONFIGURATION_INVALID',
  'WORKFLOW_BRANCH_EDGES_REMOVED',
  'WORKFLOW_BRANCH_KEY_NOT_FOUND',
  'WORKFLOW_BRANCH_PORT_UNSUPPORTED',
  'WORKFLOW_BUILDER_AUTO_OPEN_QUERY_KEY',
  'WORKFLOW_BUILDER_CHAT_ID_QUERY_KEY',
  'WORKFLOW_CATCH_NOT_ENABLED',
  'WORKFLOW_CHANGESET_CHUNK_DEPENDENCY_CYCLE',
  'WORKFLOW_CHANGESET_CHUNK_DEPENDENCY_MISSING',
  'WORKFLOW_CHANGESET_CHUNKS_EMPTY',
  'WORKFLOW_CHANGESET_COMMAND_CONFLICT',
  'WORKFLOW_CHAT_CONFIG_PATH_NOT_ALLOWED',
  'WORKFLOW_CODE_INPUT_INCOMPLETE',
  'WORKFLOW_COMMAND_FAILED',
  'WORKFLOW_CONDITIONAL_LOOP_BREAK_REQUIRED',
  'WORKFLOW_CONTAINER_CHILDREN_OUT_OF_SYNC',
  'WORKFLOW_CONTAINER_SYSTEM_CHILD_INVALID',
  'WORKFLOW_DOCUMENT_SCHEMA_VERSION',
  'WORKFLOW_DOCUMENT_VERSION_UNSUPPORTED',
  'WORKFLOW_DRAFT_NOT_VALIDATED',
  'WORKFLOW_DRAFT_REVISION_DRIFT',
  'WORKFLOW_DRAFT_VALIDATION_STALE',
  'WORKFLOW_DRAFT_VIEW_REQUIRED',
  'WORKFLOW_DYNAMIC_INPUT_UNSUPPORTED',
  'WORKFLOW_DYNAMIC_OUTPUT_UNSUPPORTED',
  'WORKFLOW_EDGE_CREATES_CYCLE',
  'WORKFLOW_EDGE_CROSS_SCOPE',
  'WORKFLOW_EDGE_DUPLICATED',
  'WORKFLOW_EDGE_HANDLE_UNSUPPORTED',
  'WORKFLOW_EDGE_INVALID',
  'WORKFLOW_EDGE_NOT_FOUND',
  'WORKFLOW_EDGE_SELF_CONNECTION',
  'WORKFLOW_EDGE_TARGET_KIND_INVALID',
  'WORKFLOW_EXTRACT_FIELDS_REQUIRED',
  'WORKFLOW_FILE_OUTPUT_STILL_REFERENCED',
  'WORKFLOW_FORM_INPUT_CONFIGURATION_INVALID',
  'WORKFLOW_INPUT_KEY_DUPLICATED',
  'WORKFLOW_INPUT_MODE_INVALID',
  'WORKFLOW_INPUT_MODE_NOT_ALLOWED',
  'WORKFLOW_INPUT_NOT_CONFIGURABLE',
  'WORKFLOW_INPUT_NOT_FOUND',
  'WORKFLOW_INPUT_REMOVE_FORBIDDEN',
  'WORKFLOW_INPUT_VALUE_SCHEMA_INVALID',
  'WORKFLOW_INPUT_VALUE_TYPE_INVALID',
  'WORKFLOW_INSERT_TOOL_EDGE_UNSUPPORTED',
  'WORKFLOW_INTERACTIVE_NODE_NOT_ALLOWED_IN_PARALLEL',
  'WORKFLOW_LOOP_BREAK_PARENT_INVALID',
  'WORKFLOW_LOOP_BREAK_PARENT_REQUIRED',
  'WORKFLOW_META_UPDATE_EMPTY',
  'WORKFLOW_MODEL_REQUIRED',
  'WORKFLOW_MODEL_UNAVAILABLE',
  'WORKFLOW_NEXT_PORT_UNSUPPORTED',
  'WORKFLOW_NODE_DELETE_FORBIDDEN',
  'WORKFLOW_NODE_HAS_NO_DEFAULT_SOURCE_PORT',
  'WORKFLOW_NODE_ID_DUPLICATED',
  'WORKFLOW_NODE_ISOLATED',
  'WORKFLOW_NODE_NOT_ALLOWED_IN_CONTAINER',
  'WORKFLOW_NODE_NOT_FOUND',
  'WORKFLOW_NODE_NOT_REACHABLE',
  'WORKFLOW_NODE_UPDATE_EMPTY',
  'WORKFLOW_NORMAL_TARGET_HAS_TOOL_EDGES',
  'WORKFLOW_OUTPUT_KEY_DUPLICATED',
  'WORKFLOW_OUTPUT_NOT_FOUND',
  'WORKFLOW_OUTPUT_REFERENCES_REMAIN',
  'WORKFLOW_OUTPUT_REMOVE_FORBIDDEN',
  'WORKFLOW_PARENT_NODE_NOT_FOUND',
  'WORKFLOW_PARENT_NOT_CONTAINER',
  'WORKFLOW_PLAN_CONTENT_MISMATCH',
  'WORKFLOW_PREVIEW_MERMAID_INVALID',
  'WORKFLOW_PREVIEW_NOT_CONFIRMED',
  'WORKFLOW_PREVIEW_PAYLOAD_INVALID',
  'WORKFLOW_REFERENCE_FORMAT_INVALID',
  'WORKFLOW_REFERENCE_OUTPUT_NOT_FOUND',
  'WORKFLOW_REFERENCE_SOURCE_NOT_UPSTREAM',
  'WORKFLOW_REFERENCE_TYPE_MISMATCH',
  'WORKFLOW_REQUIRED_INPUT_MISSING',
  'WORKFLOW_REQUIRED_INPUT_UNSET_FORBIDDEN',
  'WORKFLOW_SCHEMA_INVALID',
  'WORKFLOW_SOURCE_OUTPUT_NOT_FOUND',
  'WORKFLOW_SOURCE_PORT_INVALID',
  'WORKFLOW_SOURCE_PORT_UNSUPPORTED',
  'WORKFLOW_START_COUNT_INVALID',
  'WORKFLOW_SYSTEM_CHILD_MOVE_FORBIDDEN',
  'WORKFLOW_SYSTEM_OR_BREAK_PARENT_REQUIRED',
  'WORKFLOW_TARGET_CHECKSUM_MISMATCH',
  'WORKFLOW_TARGET_PORT_INVALID',
  'WORKFLOW_TARGET_PORT_UNSUPPORTED',
  'WORKFLOW_TEMPLATE_NOT_AVAILABLE_FOR_BUILDER',
  'WORKFLOW_TEMPLATE_NOT_FOUND',
  'WORKFLOW_TEMPLATE_PARAMETER_SCHEMA_MISSING',
  'WORKFLOW_TEMPLATE_PROVIDER_CONFLICT',
  'WORKFLOW_TEMPLATE_UNAVAILABLE',
  'WORKFLOW_TOOL_ARGUMENTS_INVALID',
  'WORKFLOW_TOOL_EDGE_INVALID',
  'WORKFLOW_TOOL_EDGE_NODE_INVALID',
  'WORKFLOW_TOOL_INPUT_CONFIGURATION_MISSING',
  'WORKFLOW_TOOL_REQUIRED',
  'WORKFLOW_TOOL_TARGET_ALREADY_ATTACHED',
  'WORKFLOW_TOOL_TARGET_HAS_NORMAL_EDGES',
  'WORKFLOW_UNIQUE_NODE_CLONE_FORBIDDEN',
  'WORKFLOW_UNIQUE_NODE_EXISTS',
  'WORKFLOW_VALIDATION_FAILED',
  'WORKFLOW_VARIABLE_KEY_DUPLICATED',
  'WORKFLOW_VARIABLE_NOT_FOUND',
  'WORKFLOW_VARIABLE_REF_INVALID',
  'WORKFLOW_VARIABLE_STILL_REFERENCED',
  'WORKFLOW_VARIABLE_TYPE_CHANGE_INCOMPATIBLE',
  'WORKFLOW_VARIABLE_UPDATE_EMPTY',
  'WORKFLOW_VARIABLE_UPDATE_ITEM_INVALID',
  'WORKFLOW_VARIABLE_UPDATE_TARGET_MISSING',
  'WORKFLOW_VARIABLE_UPDATE_VALUE_MISSING',
];

/** 编辑器展示层 issue code（补充集合，含 classify/form/ifElse 等 UI 级提示） */
export const EDITOR_ISSUE_CODES = [
  'classify_question_empty', 'classify_question_value_empty', 'code_input_incomplete',
  'context_extract_empty', 'form_input_empty', 'http_url_empty', 'if_else_incomplete',
  'invalid_reference', 'isolated_node', 'loop_run_missing_break', 'model_required',
  'model_unavailable', 'model_unavailable_short', 'no_upstream', 'required_input_empty',
  'resource_missing', 'resource_no_permission', 'tool_call_empty', 'tool_inactive',
  'tool_load_failed', 'tool_missing', 'tool_no_permission', 'tool_offline',
  'tool_waiting_config', 'unreachable_from_start', 'user_select_empty',
  'user_select_value_empty', 'variable_update_incomplete'
];

/** 本地 issue code -> 官方诊断码（近似映射，用于估算覆盖度） */
export const LOCAL_ISSUE_TO_DIAGNOSTIC = {
  handle_legacy_port: 'WORKFLOW_SOURCE_PORT_INVALID',
  handle_target: 'WORKFLOW_TARGET_PORT_INVALID',
  handle_format: 'WORKFLOW_EDGE_HANDLE_UNSUPPORTED',
  handle_branch: 'WORKFLOW_BRANCH_KEY_NOT_FOUND',
  var_undefined: 'WORKFLOW_VARIABLE_NOT_FOUND',
  ref_node: 'WORKFLOW_REFERENCE_SOURCE_NOT_UPSTREAM',
  ref_output: 'WORKFLOW_SOURCE_OUTPUT_NOT_FOUND',
  ref_selected_type: 'WORKFLOW_INPUT_MODE_INVALID',
  bare_variable_ref: 'WORKFLOW_REFERENCE_FORMAT_INVALID',
  bare_variable_undefined: 'WORKFLOW_REFERENCE_FORMAT_INVALID',
  canedit_const_value: 'WORKFLOW_INPUT_MODE_INVALID',
  addinputparam_null: 'WORKFLOW_INPUT_VALUE_SCHEMA_INVALID',
  ifelse_value_type: 'WORKFLOW_INPUT_VALUE_TYPE_INVALID',
  ifelse_valuetype_enum: 'WORKFLOW_INPUT_MODE_INVALID',
};

/**
 * 与目标实例版本比对。
 * 只能比较「版本号」——要拿到目标实例真实的码集，必须抓它的前端 chunk（见 steps）。
 */
export function compareRuleset({ targetVersion }) {
  const versionMatch = targetVersion === CALIBRATED_WITH;
  return {
    calibratedWith: CALIBRATED_WITH,
    targetVersion: targetVersion || 'unknown',
    versionMatch,
    officialCodeCount: DIAGNOSTIC_CODES.length,
    localIssueCount: Object.keys(LOCAL_ISSUE_TO_DIAGNOSTIC).length,
    coverageRatio: (Object.keys(LOCAL_ISSUE_TO_DIAGNOSTIC).length / DIAGNOSTIC_CODES.length).toFixed(3),
    unmappedOfficialCodes: DIAGNOSTIC_CODES.filter(c => !Object.values(LOCAL_ISSUE_TO_DIAGNOSTIC).includes(c)).length,
    verdict: versionMatch ? 'aligned' : 'version_drift',
    hint: versionMatch
      ? '目标实例版本与内置规则集校准版本一致，本地判定可直接参考'
      : `目标实例是 ${targetVersion || '未知版本'}，内置规则集按 ${CALIBRATED_WITH} 校准 —— 可能出现「平台新增规则我不知道」的情况，建议重新校准`
  };
}

/** 重新校准的操作步骤（给人/agent 看，不自动执行） */
export function calibrateRuleset() {
  return {
    steps: [
      '1. 打开目标实例任意工作流的编辑器页面（触发前端 chunk 加载）',
      '2. 用 CDP 抓 performance.getEntriesByType("resource") 里所有 .js URL',
      '3. 下载这些 chunk，grep -oh "\"WORKFLOW_[A-Z_]*\"" 得到该实例的诊断码全集',
      '4. 对比本文件的 DIAGNOSTIC_CODES，新增的补进来，并更新 CALIBRATED_WITH',
      '5. 检查新增诊断码是否对应新的校验规则，补进 lib/validate.mjs'
    ],
    why: '校验规则是平台行为的一部分，平台升级会漂；本地规则表必须有版本锚点，否则会静默过期'
  };
}
