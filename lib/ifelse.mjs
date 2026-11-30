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
// ifElse 条件校验：`condition` 的值必须落在 FastGPT 的 VariableConditionEnum 里
//
// 事故：某 agent 把「包含」写成 condition:'contains'，而枚举值是 'include'。
// 前端 NodeIfElse/ListItem.tsx 用 <MySelect value={condition}> 渲染比较方式，
// 值不在列表里就显示 placeholder —— 也就是画布上那个「选择条件」。
// 服务端不报错、lint 也查不出来（之前根本没校验 ifElse 的条件值）。
//
// 枚举照抄 packages/global/core/workflow/template/system/ifElse/constant.ts。

/** 合法条件全集（VariableConditionEnum） */
export const IFELSE_CONDITIONS = [
  'equalTo', 'notEqual', 'isEmpty', 'isNotEmpty',
  'include', 'notInclude', 'startWith', 'endWith', 'reg',
  'greaterThan', 'greaterThanOrEqualTo', 'lessThan', 'lessThanOrEqualTo',
  'lengthEqualTo', 'lengthNotEqualTo',
  'lengthGreaterThan', 'lengthGreaterThanOrEqualTo',
  'lengthLessThan', 'lengthLessThanOrEqualTo',
];

/** 常见误写 → 枚举值（agent 从别的系统带过来的习惯用法） */
export const CONDITION_ALIASES = {
  contains: 'include',
  includes: 'include',
  notContains: 'notInclude',
  notIncludes: 'notInclude',
  eq: 'equalTo',
  equal: 'equalTo',
  equals: 'equalTo',
  ne: 'notEqual',
  notEquals: 'notEqual',
  gt: 'greaterThan',
  gte: 'greaterThanOrEqualTo',
  lt: 'lessThan',
  lte: 'lessThanOrEqualTo',
  startsWith: 'startWith',
  endsWith: 'endWith',
  regex: 'reg',
  match: 'reg',
  empty: 'isEmpty',
  notEmpty: 'isNotEmpty',
};

const NO_VALUE_CONDITIONS = new Set(['isEmpty', 'isNotEmpty']);
const isRef = v => Array.isArray(v) && v.length === 2 && typeof v[0] === 'string' && typeof v[1] === 'string';

/** 把一个条件值规范化；认不出来返回 null */
export function normalizeCondition(cond) {
  if (typeof cond !== 'string') return null;
  if (IFELSE_CONDITIONS.includes(cond)) return cond;
  return CONDITION_ALIASES[cond] || CONDITION_ALIASES[cond.toLowerCase()] || null;
}

/**
 * 校验 ifElse 节点。
 * @param {object} node  ifElse 节点（含 ifElseList）
 * @returns {{ok:boolean, issues:Array, fixedList:Array|null}}
 */
export function validateIfElse(node) {
  const issues = [];
  const listInput = (node.inputs || []).find(i => i.key === 'ifElseList');
  if (!listInput || !Array.isArray(listInput.value)) {
    return { ok: true, issues, fixedList: null };   // 空条件交给别的规则管
  }

  const fixedList = structuredClone(listInput.value);
  for (const [bi, branch] of listInput.value.entries()) {
    if (!branch || typeof branch !== 'object') {
      issues.push({ code: 'ifelse_branch_invalid', where: `ifElseList[${bi}]`, message: '分支必须是对象' });
      continue;
    }
    if (branch.condition !== undefined && !['AND', 'OR'].includes(branch.condition)) {
      issues.push({
        code: 'ifelse_logic_invalid',
        where: `ifElseList[${bi}].condition`,
        message: `分支内的逻辑只能是 AND / OR，实际 ${JSON.stringify(branch.condition)}`,
      });
    }
    if (!Array.isArray(branch.list) || !branch.list.length) {
      issues.push({ code: 'ifelse_list_empty', where: `ifElseList[${bi}].list`, message: '分支里没有任何条件行' });
      continue;
    }
    for (const [ci, cond] of branch.list.entries()) {
      const at = `ifElseList[${bi}].list[${ci}]`;
      // ① 比较方式：写错 → 前端下拉匹配不到 → 显示占位「选择条件」
      const normalized = normalizeCondition(cond.condition);
      if (!cond.condition) {
        issues.push({
          code: 'ifelse_condition_missing', where: `${at}.condition`,
          message: '缺少比较方式（condition）：前端比较方式下拉会显示占位「选择条件」',
          suggest: 'equalTo',
        });
      } else if (!normalized) {
        issues.push({
          code: 'ifelse_condition_invalid', where: `${at}.condition`,
          message: `比较方式 ${JSON.stringify(cond.condition)} 不在枚举里（前端下拉匹配不到 → 显示占位「选择条件」）`,
          suggest: `可用值：${IFELSE_CONDITIONS.join(' / ')}`,
        });
      } else if (normalized !== cond.condition) {
        issues.push({
          code: 'ifelse_condition_alias', where: `${at}.condition`,
          message: `比较方式写成了 ${JSON.stringify(cond.condition)}，枚举值是 ${JSON.stringify(normalized)}（前端会显示占位「选择条件」）`,
          suggest: normalized,
        });
        fixedList[bi].list[ci].condition = normalized;
      }

      // ② 被比较的对象：必须是引用
      if (cond.variable === undefined || cond.variable === null || cond.variable === '') {
        issues.push({
          code: 'ifelse_variable_missing', where: `${at}.variable`,
          message: '没有选择要比较的对象（variable）：前端那格会空着',
          suggest: `["<上游节点>","<输出key>"]`,
        });
      } else if (!isRef(cond.variable) && cond.variable !== '') {
        issues.push({
          code: 'ifelse_variable_invalid', where: `${at}.variable`,
          message: `variable 必须是引用二元组 ["nodeId","outputKey"]，实际 ${JSON.stringify(cond.variable)}`,
        });
      }

      // ③ valueType 只允许 input / reference
      if (cond.valueType !== undefined && !['input', 'reference'].includes(cond.valueType)) {
        issues.push({
          code: 'ifelse_value_type_invalid', where: `${at}.valueType`,
          message: `valueType 只能是 input / reference，实际 ${JSON.stringify(cond.valueType)}`,
        });
      }

      // ④ 需要值的方式却给了引用二元组（或反之）
      const needValue = !NO_VALUE_CONDITIONS.has(normalized || cond.condition);
      if (needValue && (cond.value === undefined || cond.value === '')) {
        issues.push({
          code: 'ifelse_value_missing', where: `${at}.value`,
          message: `比较方式是 ${normalized || cond.condition}，但没有给比较值`,
        });
      }
      if (cond.valueType === 'input' && isRef(cond.value)) {
        issues.push({
          code: 'ifelse_value_type_mismatch', where: `${at}.value`,
          message: 'valueType=input 但 value 是引用二元组，前端会当成字面量文本',
          suggest: '把 valueType 改成 reference',
        });
      }
    }
  }

  return { ok: issues.length === 0, issues, fixedList: issues.some(i => i.code === 'ifelse_condition_alias') ? fixedList : null };
}
