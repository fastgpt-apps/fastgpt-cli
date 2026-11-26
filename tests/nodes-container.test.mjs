// 容器与挂载型构造器：loopRun 系列 + tool/toolSet/appModule + 编辑器类
//
// 重点：loopRun 的 childrenNodeIdList 与子节点 parentNodeId 由 normalize 自动补，
// 用户只写节点和边 —— 这是「极简语法」的地基。
import test from 'node:test';
import assert from 'node:assert/strict';
import { node } from '../lib/nodes.mjs';
import { edge, validateWorkflow, normalizeWorkflow } from '../lib/validate.mjs';

test('loopRun：mode + inputArray 必填，childrenNodeIdList 留空交给 normalize', () => {
  const n = node.loopRun('n_loop', { loopInputArray: ['n_start', 'userChatInput'] });
  assert.equal(n.flowNodeType, 'loopRun');
  const keys = n.inputs.map(i => i.key);
  assert.ok(keys.includes('loopRunMode'));
  assert.ok(keys.includes('loopRunInputArray'));
  assert.deepEqual(n.inputs.find(i => i.key === 'loopRunInputArray').value, ['n_start', 'userChatInput']);
  assert.deepEqual(n.inputs.find(i => i.key === 'childrenNodeIdList').value, [],
    '两个元素的 id 数组会被当成引用解析，必须留空');
  assert.ok(!keys.includes('nodeWidth'), '4.18 的 loopRun schema 会 strip nodeWidth/nodeHeight');
  assert.throws(() => node.loopRun('n2', {}), /loopInputArray/);
});

test('loopRunStart / loopRunBreak：带 parent 时写 parentNodeId', () => {
  const s = node.loopRunStart('n_ls', { parent: 'n_loop' });
  assert.equal(s.flowNodeType, 'loopRunStart');
  assert.equal(s.parentNodeId, 'n_loop');
  assert.deepEqual(s.outputs.map(o => o.key), ['currentIndex', 'currentItem', 'currentIteration']);

  const b = node.loopRunBreak('n_lb', { parent: 'n_loop' });
  assert.equal(b.parentNodeId, 'n_loop');
  assert.deepEqual(b.inputs, []);
});

test('normalize 自动补 childrenNodeIdList 与子节点 parentNodeId', () => {
  const nodes = [
    node.start('n_start'),
    node.loopRun('n_loop', { loopInputArray: ['n_start', 'userChatInput'] }),
    node.loopRunStart('n_ls', {}),
    node.answer('n_body', { content: '循环体' }),
    node.answer('n_out', { content: 'done' }),
  ];
  const edges = [edge('n_start', 'n_loop'), edge('n_loop', 'n_out'), edge('n_ls', 'n_body')];
  const { nodes: fixed, fixes } = normalizeWorkflow({ nodes, edges, chatConfig: { variables: [] } });

  const loop = fixed.find(n => n.nodeId === 'n_loop');
  const children = loop.inputs.find(i => i.key === 'childrenNodeIdList').value;
  assert.deepEqual(children, ['n_ls', 'n_body'], '循环体 = 从 loopRunStart 可达的节点');
  assert.equal(fixed.find(n => n.nodeId === 'n_body').parentNodeId, 'n_loop');
  assert.ok(!children.includes('n_out'), '容器对外的后继不能被吞进循环体');
  assert.ok(fixes.some(f => f.where.includes('childrenNodeIdList')));
});

test('childrenNodeIdList 不会被当成引用解析（两个元素的 id 列表）', () => {
  const nodes = [
    node.start('n_start'),
    node.loopRun('n_loop', { loopInputArray: ['n_start', 'userChatInput'] }),
    node.loopRunStart('n_ls', { parent: 'n_loop' }),
    node.answer('n_body', { content: 'x' }),
    node.answer('n_out', { content: 'y' }),
  ];
  const edges = [edge('n_start', 'n_loop'), edge('n_loop', 'n_out'), edge('n_ls', 'n_body')];
  const { nodes: fixed } = normalizeWorkflow({ nodes, edges, chatConfig: { variables: [] } });
  const v = validateWorkflow({ nodes: fixed, edges, chatConfig: { variables: [] } });
  assert.equal(v.ok, true, JSON.stringify(v.errors));
  assert.ok(!v.errors.some(e => e.includes('childrenNodeIdList')));
});

test('挂载型：tool / toolSet / appModule 都写 pluginId，缺 appId 直接报错', () => {
  const t = node.tool('n_t', { appId: 'app1', params: [{ key: 'q' }] });
  assert.equal(t.pluginId, 'app1');
  assert.equal(t.inputs[0].key, 'q');

  const s = node.toolSet('n_s', { appId: 'set1' });
  assert.equal(s.pluginId, 'set1');

  const a = node.appModule('n_a', { appId: 'app2', params: [{ key: 'amount', value: 0 }] });
  assert.equal(a.pluginId, 'app2');
  assert.equal(a.inputs[0].value, 0);

  for (const fn of [node.tool, node.toolSet, node.appModule]) {
    assert.throws(() => fn('x', {}), /appId/);
  }
});

test('编辑器类：comment / emptyNode / globalVariable / toolParams / customFeedback', () => {
  const c = node.comment('n_c', { text: '这里是注释', size: 14 });
  assert.equal(c.flowNodeType, 'comment');
  assert.equal(c.inputs.find(i => i.key === 'commentText').value, '这里是注释');
  assert.equal(c.showSourceHandle, false);

  assert.deepEqual(node.emptyNode('n_e').inputs, []);
  assert.equal(node.globalVariable('n_g').flowNodeType, 'globalVariable');
  assert.equal(node.toolParams('n_tp').flowNodeType, 'toolParams');

  const f = node.customFeedback('n_f', { text: '点亮理由' });
  assert.equal(f.inputs[0].key, 'textareaInput');
});

test('目录里已收录这些类型（context 的 missingConstructors 应为空）', async () => {
  const { localNodeCatalog } = await import('../lib/node-catalog.mjs');
  const types = new Set(localNodeCatalog().map(n => n.flowNodeType));
  for (const t of ['loopRun', 'loopRunStart', 'loopRunBreak', 'tool', 'toolSet', 'appModule',
                   'comment', 'emptyNode', 'globalVariable', 'toolParams', 'customFeedback']) {
    assert.ok(types.has(t), `${t} 不在节点目录`);
  }
});
