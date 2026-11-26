// datasetSearch 构造器：4.17 完整字段回归
//
// 背景：之前构造器只生成 datasets/similarity/limit，标签过滤（collectionFilterMatch）、
// 成员权限（authTmbId）、Rerank、查询扩展全都没有 —— agent 想用只能手写整个节点 JSON，
// 于是干脆放弃 CLI 自己拼（江湾世纪那个 agent 就是这么跑的）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { node } from '../lib/nodes.mjs';

const ds = [{ datasetId: '6af42356bd8519f88c29a42e', name: '宋文帅' }];
const q = ['n_start', 'userChatInput'];

test('默认输出完整字段集（与前端模板对齐，缺字段会被画布当成未配置）', () => {
  const n = node.datasetSearch('n_s', { datasets: ds, question: q });
  const keys = n.inputs.map(i => i.key);
  for (const k of [
    'datasets', 'similarity', 'limit', 'searchMode', 'embeddingWeight',
    'usingReRank', 'rerankModelId', 'rerankWeight',
    'datasetSearchUsingExtensionQuery', 'datasetSearchExtensionModelId', 'datasetSearchExtensionBg',
    'authTmbId', 'datasetSearchInput', 'collectionFilterVersion',
  ]) {
    assert.ok(keys.includes(k), `缺少字段 ${k}`);
  }
  assert.equal(n.flowNodeType, 'datasetSearchNode');
  // ★ collectionFilterMatch 必须始终存在：有 version 没 match 时前端会显示占位「选择条件」
  assert.equal(keys.includes('collectionFilterMatch'), true, 'match 必须始终输出（否则前端显示「选择条件」占位）');
  assert.deepEqual(n.inputs.find(i => i.key === 'collectionFilterMatch').value,
    { logic: 'AND', open: false, conditions: [] }, '不配过滤时给一个显式关闭的空条件');
});

test('tagFilter 结构化写法：序列化成 JSON 字符串，version=structured', () => {
  const filter = { logic: 'OR', open: true, conditions: [{ tag: '用户组', tagType: 'string', op: 'in', value: ['张三', '李四'] }] };
  const n = node.datasetSearch('n_s', { datasets: ds, question: q, tagFilter: filter });
  const match = n.inputs.find(i => i.key === 'collectionFilterMatch');
  assert.equal(match.valueType, 'object', '线上存的是对象，不是 JSON 字符串');
  assert.equal(match.isPro, true, '标签过滤是商业版字段，要带 isPro（前端据此判断是否显示）');
  assert.deepEqual(match.renderTypeList, ['datasetTagFilter', 'reference']);
  assert.deepEqual(match.value, filter);
  assert.equal(n.inputs.find(i => i.key === 'collectionFilterVersion').value, 'structured');
});

test('tagFilter 老写法（tags 对象）自动推断 version=legacy（枚举值不是 classic）', () => {
  const n = node.datasetSearch('n_s', { datasets: ds, question: q, tagFilter: { tags: { 用户组: ['张三'] } } });
  assert.equal(n.inputs.find(i => i.key === 'collectionFilterVersion').value, 'legacy');
  assert.deepEqual(n.inputs.find(i => i.key === 'collectionFilterMatch').value, { tags: { 用户组: ['张三'] } });
});

test('tagFilter 传 JSON 字符串原样透传；显式 version 优先', () => {
  const raw = '{"logic":"AND","open":true,"conditions":[]}';
  const n = node.datasetSearch('n_s', { datasets: ds, question: q, tagFilter: raw, tagFilterVersion: 'structured' });
  assert.deepEqual(n.inputs.find(i => i.key === 'collectionFilterMatch').value, JSON.parse(raw));
  assert.equal(n.inputs.find(i => i.key === 'collectionFilterVersion').value, 'structured');
});

test('authTmbId / Rerank / 查询扩展 都能落到 inputs 上', () => {
  const n = node.datasetSearch('n_s', {
    datasets: ds, question: q,
    authTmbId: true, searchMode: 'mixedRecall', embeddingWeight: 0.7,
    usingReRank: true, rerankModelId: 'rr-model-1', rerankWeight: 0.3,
    extensionQuery: true, extensionModelId: 'ext-model-1', extensionBg: '把问题展开成 3 个检索词',
  });
  const v = k => n.inputs.find(i => i.key === k).value;
  assert.equal(v('authTmbId'), true);
  assert.equal(v('searchMode'), 'mixedRecall');
  assert.equal(v('embeddingWeight'), 0.7);
  assert.equal(v('usingReRank'), true);
  assert.equal(v('rerankModelId'), 'rr-model-1');
  assert.equal(v('rerankWeight'), 0.3);
  assert.equal(v('datasetSearchUsingExtensionQuery'), true);
  assert.equal(v('datasetSearchExtensionModelId'), 'ext-model-1');
  assert.equal(v('datasetSearchExtensionBg'), '把问题展开成 3 个检索词');
});

test('问题输入项默认用 datasetSearchInput（4.18 写 userChatInput 会被 strip）', () => {
  const n = node.datasetSearch('n_s', { datasets: ds, question: ['n_in', 'keyword'] });
  const qIn = n.inputs.find(i => i.key === 'datasetSearchInput');
  assert.deepEqual(qIn.value, ['n_in', 'keyword']);
  assert.equal(n.inputs.some(i => i.key === 'userChatInput'), false,
    'userChatInput 在 4.18 提交时被服务端丢弃，不能再作为默认 key');
});

test('questionKey 可覆盖（老实例仍用 userChatInput 时）', () => {
  const n = node.datasetSearch('n_s', { datasets: ds, question: q, questionKey: 'userChatInput' });
  assert.ok(n.inputs.some(i => i.key === 'userChatInput'));
});

test('没有知识库时直接报错（避免生成一个永远返回空引用的节点）', () => {
  assert.throws(() => node.datasetSearch('n_s', { datasets: [], question: q }), /至少一个知识库/);
});
