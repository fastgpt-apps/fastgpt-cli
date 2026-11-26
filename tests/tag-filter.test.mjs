// 标签过滤条件校验：三类「服务端不报错、前端显示占位」的静默失效
//
// 真实事故（来自某个 agent 的排查记录）：
//   ① tagType 写错（真实 array 写成 string）→ 前端按 tagType 取操作符表，
//      string 表里没有 $in → 下拉匹配不到值 → 显示「选择条件」占位
//   ② valueMode=input 但 array 标签传字符串 → options 下拉匹配不到 → 值栏空白
//   ③ op 漏掉 $ 前缀（'in' 而非 '$in'）→ 同样选不上
// 这些都不会让服务端返错，只能靠本地校验提前拦。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { validateTagFilter, collectTagFilters, TAG_OPERATORS } from '../lib/tag-filter.mjs';

const __dir = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dir, '..');
const bin = path.join(root, 'bin', 'fastgpt.mjs');

const codes = r => r.issues.map(i => i.code);
const tags = [
  { tag: '用户组', tagType: 'array' },
  { tag: '部门', tagType: 'string' },
  { tag: '创建时间', tagType: 'datetime' },
];

test('操作符表与 FastGPT 一致（$in 只在 array 表里）', () => {
  assert.ok(TAG_OPERATORS.array.includes('$in'));
  assert.ok(!TAG_OPERATORS.string.includes('$in'), 'string 表没有 $in —— 写错 tagType 就选不上');
  assert.ok(TAG_OPERATORS.array.includes('$is'));
  assert.ok(TAG_OPERATORS.string.includes('$contains'));
  assert.ok(!TAG_OPERATORS.datetime.includes('$contains'));
});

test('用户给的正确写法（array + $contains + reference）通过', () => {
  const r = validateTagFilter({
    logic: 'AND', open: true,
    conditions: [{ field: 'tag', tag: '用户组', tagType: 'array', op: '$contains', valueMode: 'reference', value: ['VARIABLE_NODE_ID', 'userGroups'] }],
  }, { tags });
  assert.equal(r.ok, true, JSON.stringify(r.issues));
  assert.equal(r.suggested, null);
});

test('① tagType 写错（真实 array 写成 string）→ 报 mismatch 并给出正确值', () => {
  const r = validateTagFilter({
    logic: 'AND', open: true,
    conditions: [{ tag: '用户组', tagType: 'string', op: '$in', value: '张三' }],
  }, { tags });

  assert.equal(r.ok, false);
  assert.ok(codes(r).includes('tag_filter_tag_type_mismatch'));
  assert.ok(r.issues.some(i => i.message.includes('显示成「选择条件」')));
  const fixed = r.suggested.conditions[0];
  assert.equal(fixed.tagType, 'array', '建议里应把 tagType 改成真实类型');
  // 一个根因只报一次：tagType 改正后 $in 在 array 表里合法，不该再连坐报 op 错
  assert.equal(fixed.op, '$in');
  assert.ok(!codes(r).includes('tag_filter_op_not_allowed'), 'tagType 修正后 op 已合法，不重复报错');
});

test('② array 标签 + valueMode=input + 字符串值 → 提示要数组', () => {
  const r = validateTagFilter({
    logic: 'AND', open: true,
    conditions: [{ tag: '用户组', tagType: 'array', op: '$contains', valueMode: 'input', value: '张三' }],
  }, { tags });

  assert.equal(r.ok, false);
  assert.ok(codes(r).includes('tag_filter_value_shape'));
  assert.equal(r.suggested.conditions[0].valueMode, 'input');
  assert.deepEqual(r.suggested.conditions[0].value, ['张三'], '建议应把值包成数组');
});

test('③ op 漏 $ 前缀 → 明确提示应是 $in', () => {
  const r = validateTagFilter({
    logic: 'AND', open: true,
    conditions: [{ tag: '用户组', tagType: 'array', op: 'in', value: ['A'] }],
  }, { tags });
  assert.ok(codes(r).includes('tag_filter_op_not_allowed'));
  assert.ok(r.issues[0].message.includes('漏了 $ 前缀'));
  assert.equal(r.suggested.conditions[0].op, '$in');
});

test('open=false 但写了条件 → 报「写了也不生效」', () => {
  const r = validateTagFilter({
    logic: 'AND', open: false,
    conditions: [{ tag: '用户组', tagType: 'array', op: '$in', value: ['A'] }],
  }, { tags });
  assert.ok(codes(r).includes('tag_filter_disabled'));
  assert.equal(r.suggested.open, true);
});

test('legacy 形状（{tags:{}}）→ 报格式 + version=legacy', () => {
  const r = validateTagFilter({ tags: { 用户组: ['张三'] } });
  assert.equal(r.ok, false);
  assert.equal(r.version, 'legacy');
  assert.ok(codes(r).includes('tag_filter_legacy_shape'));
});

test('conditions 为空 → 提醒「等于不过滤」（权限场景下会返回全量）', () => {
  const r = validateTagFilter({ logic: 'AND', open: true, conditions: [] });
  assert.ok(codes(r).includes('tag_filter_no_conditions'));
});

test('文件属性字段：createTime 只认 $gte/$lte，collectionId 只认 $in', () => {
  const ok = validateTagFilter({ logic: 'AND', open: true, conditions: [{ field: 'createTime', op: '$gte', value: 1700000000000 }] });
  assert.equal(ok.ok, true, JSON.stringify(ok.issues));

  const bad = validateTagFilter({ logic: 'AND', open: true, conditions: [{ field: 'createTime', op: '$eq', value: 1 }] });
  assert.ok(codes(bad).includes('tag_filter_op_not_allowed'));

  const cid = validateTagFilter({ logic: 'AND', open: true, conditions: [{ field: 'collectionId', op: '$in', value: ['x'] }] });
  assert.equal(cid.ok, true);
});

test('没有 tags 元数据时跳过「标签是否存在/类型」校验，但 op 表仍然校验', () => {
  const r = validateTagFilter({
    logic: 'AND', open: true,
    conditions: [{ tag: '任意标签', tagType: 'string', op: '$in', value: 'x' }],
  });
  assert.ok(!codes(r).includes('tag_filter_tag_not_found'), '离线拿不到标签元数据，不该报不存在');
  assert.ok(codes(r).includes('tag_filter_op_not_allowed'), 'op 表是静态的，离线必须校验');
});

test('reference 指向不存在的节点 → 提示用 VARIABLE_NODE_ID', () => {
  const r = validateTagFilter({
    logic: 'AND', open: true,
    conditions: [{ tag: '用户组', tagType: 'array', op: '$contains', valueMode: 'reference', value: ['n_ghost', 'userGroups'] }],
  }, { tags, nodeIds: new Set(['n_start', 'n_ds']) });
  const issue = r.issues.find(i => i.code === 'tag_filter_reference_source_unknown');
  assert.ok(issue);
  assert.match(issue.suggest, /VARIABLE_NODE_ID/);
});

test('标签名不存在 → tag_filter_tag_not_found 并列出可用标签', () => {
  const r = validateTagFilter({
    logic: 'AND', open: true,
    conditions: [{ tag: '不存在的', tagType: 'array', op: '$in', value: ['x'] }],
  }, { tags });
  const issue = r.issues.find(i => i.code === 'tag_filter_tag_not_found');
  assert.ok(issue);
  assert.match(issue.message, /用户组|部门|创建时间/);
});

test('collectTagFilters 能从 DSL 里提取过滤条件与 datasetId', () => {
  const nodes = [
    { nodeId: 'n_a', flowNodeType: 'datasetSearchNode', inputs: [
      { key: 'datasets', value: [{ datasetId: 'ds1', name: 'a' }] },
      { key: 'collectionFilterMatch', value: '{"logic":"AND","open":true,"conditions":[]}' },
      { key: 'collectionFilterVersion', value: 'structured' },
    ] },
    { nodeId: 'n_b', flowNodeType: 'datasetSearchNode', inputs: [{ key: 'datasets', value: [] }] },
    { nodeId: 'n_c', flowNodeType: 'aiChatNode', inputs: [] },
  ];
  const got = collectTagFilters(nodes);
  assert.equal(got.length, 1);
  assert.equal(got[0].nodeId, 'n_a');
  assert.deepEqual(got[0].datasetIds, ['ds1']);
});

test('集成：wf lint 能离线抓到 op 写错（不需要任何网络）', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fg-lint-'));
  const file = path.join(home, 'wf.json');
  try {
    fs.writeFileSync(file, JSON.stringify({
      nodes: [
        { nodeId: 'n_ds', flowNodeType: 'datasetSearchNode', inputs: [
          { key: 'datasets', value: [{ datasetId: 'ds1', name: 'x' }] },
          { key: 'collectionFilterMatch', value: JSON.stringify({ logic: 'AND', open: true, conditions: [{ tag: '用户组', tagType: 'string', op: 'in', value: '张三' }] }) },
        ] },
      ],
      edges: [],
      chatConfig: { variables: [] },
    }));
    // wf lint 在 ok:false 时 exit 2，这里要的是 stdout 内容
    const r = spawnSync(process.execPath, [bin, 'wf', 'lint', file],
      { env: { ...process.env, FASTGPT_HOME: home }, encoding: 'utf8' });
    const d = JSON.parse(r.stdout);
    assert.equal(d.ok, false);
    assert.ok(d.issues.some(i => i.code === 'tag_filter_op_not_allowed'));
    assert.ok(d.issues.every(i => i.fix === 'manual'), '这类问题必须人工改内容，不能标成可自动修');
    assert.match(d.next, /标签过滤写错/, 'next 要指向真正的失败原因，不能只报「0 项」');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('有 version 没 match → tag_filter_match_missing（真实事故）', () => {
  const dsl = {
    nodes: [{
      nodeId: 'n_ds', flowNodeType: 'datasetSearchNode',
      inputs: [
        { key: 'datasets', value: [{ datasetId: 'ds1', name: 'x' }] },
        { key: 'collectionFilterVersion', value: 'structured' },
        // 故意不给 collectionFilterMatch —— 以前这里直接跳过，前端显示「选择条件」
      ],
    }],
    edges: [],
  };
  const got = collectTagFilters(dsl.nodes);
  assert.equal(got.length, 1);
  assert.equal(got[0].missing, true, '缺 match 的节点必须被暴露出来');
  assert.equal(got[0].version, 'structured');
});

test('既没 version 也没 match（正常节点）→ 不收集，不报错', () => {
  const got = collectTagFilters([{
    nodeId: 'n_ok', flowNodeType: 'datasetSearchNode',
    inputs: [{ key: 'datasets', value: [{ datasetId: 'ds1', name: 'x' }] }],
  }]);
  assert.equal(got.length, 0);
});

test('标签过滤校验在核心 validateWorkflow 里（check/build 也会拦，不只是 lint）', async () => {
  const { validateWorkflow } = await import('../lib/validate.mjs');
  const nodes = [{
    nodeId: 'n_ds', flowNodeType: 'datasetSearchNode',
    inputs: [
      { key: 'datasets', value: [{ datasetId: 'ds1', name: 'x' }] },
      { key: 'collectionFilterVersion', value: 'structured' },
      // 没有 collectionFilterMatch —— 前端显示「选择条件」
    ],
  }];
  const v = validateWorkflow({ nodes, edges: [], chatConfig: { variables: [] } });
  assert.ok(v.issues.some(i => i.code === 'tag_filter_match_missing'), '核心校验必须覆盖，否则 wf check/build 会放过');
  assert.match(v.next, /标签过滤写错/);
});

test('静态断言：bin 不再自己重复实现 tagFilter 校验', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const bin = fs.readFileSync(path.join(root, 'bin', 'fastgpt.mjs'), 'utf8');
  // 以前 bin 的 lintWorkflow 里有一份，导致 lint 报而 check/build 不报
  assert.ok(!bin.includes('validateTagFilter(t.raw, { nodeIds'), 'bin 里不该再有一份独立实现');
});

test('collectionFilterMatch 支持整块引用（selectedType=reference）', async () => {
  const { validateTagFilter, isFilterReference } = await import('../lib/tag-filter.mjs');
  assert.equal(isFilterReference(['n_cf', 'filterJson']), true);
  assert.equal(isFilterReference({ logic: 'AND', conditions: [] }), false);

  const nodeIds = new Set(['n_cf']);
  const outputMap = new Map([['n_cf', new Set(['filterJson'])]]);
  const ok = validateTagFilter(['n_cf', 'filterJson'], { nodeIds, outputMap });
  assert.equal(ok.ok, true, JSON.stringify(ok.issues));
  assert.equal(ok.version, 'reference', '引用形态不该被当成 structured filter 解析');
});

test('引用形态：目标节点/输出不存在要报（别把它当 filter 结构错）', async () => {
  const { validateTagFilter } = await import('../lib/tag-filter.mjs');
  const nodeIds = new Set(['n_cf']);
  const outputMap = new Map([['n_cf', new Set(['filterJson'])]]);

  const badOut = validateTagFilter(['n_cf', 'nope'], { nodeIds, outputMap });
  assert.deepEqual(badOut.issues.map(i => i.code), ['tag_filter_reference_output_unknown']);

  const badNode = validateTagFilter(['ghost', 'x'], { nodeIds, outputMap });
  assert.deepEqual(badNode.issues.map(i => i.code), ['tag_filter_reference_source_unknown']);
});

test('引用形态不报 version_mismatch（解析后仍是 structured）', async () => {
  const { validateWorkflow } = await import('../lib/validate.mjs');
  const nodes = [
    { nodeId: 'n_start', flowNodeType: 'workflowStart', inputs: [{ key: 'userChatInput', value: '' }] },
    { nodeId: 'n_cf', flowNodeType: 'code', inputs: [{ key: 'code', value: 'async function main(){return {filterJson:"{}"}}' }],
      outputs: [{ id: 'filterJson', key: 'filterJson', type: 'static', valueType: 'string' }] },
    { nodeId: 'n_ds', flowNodeType: 'datasetSearchNode', inputs: [
      { key: 'datasets', value: [{ datasetId: 'ds1', name: 'x' }] },
      { key: 'collectionFilterVersion', value: 'structured' },
      { key: 'collectionFilterMatch', selectedType: 'reference', value: ['n_cf', 'filterJson'] },
    ] },
  ];
  const v = validateWorkflow({ nodes, edges: [], chatConfig: { variables: [] } });
  assert.ok(!v.issues.some(i => i.code.startsWith('tag_filter_')), JSON.stringify(v.issues.map(i => i.code)));
});
