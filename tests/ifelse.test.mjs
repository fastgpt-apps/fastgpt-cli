// ifElse 条件校验：比较方式写错 → 前端下拉匹配不到 → 显示占位「选择条件」
//
// 真实事故（int 实例 kb-tagflow.dsl）：agent 把「包含」写成 condition:'contains'，
// 枚举值是 'include'。前端 NodeIfElse/ListItem.tsx 用 <MySelect value={condition}>，
// 值不在列表里就显示 placeholder「选择条件」。服务端不报错，lint 之前也查不出来。
import test from 'node:test';
import assert from 'node:assert/strict';
import { validateIfElse, normalizeCondition, IFELSE_CONDITIONS } from '../lib/ifelse.mjs';
import { normalizeWorkflow, validateWorkflow } from '../lib/validate.mjs';

const mkNode = list => ({
  nodeId: 'n_if', flowNodeType: 'ifElseNode',
  inputs: [{ key: 'ifElseList', value: [{ condition: 'AND', list }] }],
});

test('枚举值来自 FastGPT VariableConditionEnum（contains 不在其中）', () => {
  assert.ok(IFELSE_CONDITIONS.includes('include'));
  assert.ok(!IFELSE_CONDITIONS.includes('contains'), 'contains 是别名，不是枚举值');
  assert.ok(IFELSE_CONDITIONS.includes('equalTo'));
});

test('normalizeCondition：常见误写都能映射回枚举值', () => {
  const pairs = {
    contains: 'include', notContains: 'notInclude', startsWith: 'startWith', endsWith: 'endWith',
    eq: 'equalTo', equals: 'equalTo', ne: 'notEqual', gt: 'greaterThan', gte: 'greaterThanOrEqualTo',
    lt: 'lessThan', lte: 'lessThanOrEqualTo', regex: 'reg', empty: 'isEmpty', notEmpty: 'isNotEmpty',
  };
  for (const [bad, good] of Object.entries(pairs)) {
    assert.equal(normalizeCondition(bad), good, `${bad} 应映射为 ${good}`);
  }
  assert.equal(normalizeCondition('include'), 'include');
  assert.equal(normalizeCondition('乱七八糟'), null);
});

test('contains → 报 ifelse_condition_alias 并给 suggest', () => {
  const r = validateIfElse(mkNode([{ variable: ['tools', 'answerText'], condition: 'contains', value: 'NEED_DETAIL', valueType: 'input' }]));
  assert.equal(r.ok, false);
  const issue = r.issues.find(i => i.code === 'ifelse_condition_alias');
  assert.ok(issue);
  assert.equal(issue.suggest, 'include');
  assert.match(issue.message, /选择条件/);
  assert.ok(r.fixedList, '别名类问题可给出修正后的 list');
  assert.equal(r.fixedList[0].list[0].condition, 'include');
});

test('完全无法识别的比较方式 → ifelse_condition_invalid 并列出可用值', () => {
  const r = validateIfElse(mkNode([{ variable: ['a', 'b'], condition: '像等于', value: 'x' }]));
  const issue = r.issues.find(i => i.code === 'ifelse_condition_invalid');
  assert.ok(issue);
  assert.match(issue.suggest, /include/);
});

test('缺 variable / variable 不是引用 / valueType 非法 都要报', () => {
  const r = validateIfElse(mkNode([
    { condition: 'equalTo', value: 'x' },
    { variable: 'tools.answerText', condition: 'equalTo', value: 'x' },
    { variable: ['a', 'b'], condition: 'equalTo', value: 'x', valueType: 'literal' },
  ]));
  const codes = r.issues.map(i => i.code);
  assert.ok(codes.includes('ifelse_variable_missing'));
  assert.ok(codes.includes('ifelse_variable_invalid'));
  assert.ok(codes.includes('ifelse_value_type_invalid'));
});

test('valueType=input 但 value 是引用二元组 → 报不匹配', () => {
  const r = validateIfElse(mkNode([{ variable: ['a', 'b'], condition: 'equalTo', value: ['c', 'd'], valueType: 'input' }]));
  assert.ok(r.issues.some(i => i.code === 'ifelse_value_type_mismatch'));
});

test('isEmpty / isNotEmpty 不需要比较值', () => {
  const r = validateIfElse(mkNode([{ variable: ['a', 'b'], condition: 'isEmpty' }]));
  assert.equal(r.ok, true, JSON.stringify(r.issues));
});

test('normalizeWorkflow 自动把 contains 修成 include 并记录 fix', () => {
  const node = mkNode([{ variable: ['tools', 'answerText'], condition: 'contains', value: 'NEED_DETAIL', valueType: 'input' }]);
  const { nodes, fixes } = normalizeWorkflow({
    nodes: [node], edges: [], chatConfig: { variables: [] },
  });
  const list = nodes[0].inputs.find(i => i.key === 'ifElseList').value;
  assert.equal(list[0].list[0].condition, 'include');
  assert.ok(fixes.some(f => f.where.includes('ifElseList') && f.from === 'contains' && f.to === 'include'));
});

test('修完之后 validateWorkflow 不再报这个错', () => {
  const node = mkNode([{ variable: ['tools', 'answerText'], condition: 'include', value: 'x', valueType: 'input' }]);
  const v = validateWorkflow({ nodes: [node], edges: [], chatConfig: { variables: [] } });
  assert.ok(!v.errors.some(e => e.includes('选择条件')), JSON.stringify(v.errors));
});
