// 交互类与新补节点的构造器：formInput / userSelect / datasetConcat / stopTool
//
// 这四个以前只能 node.raw() 手拼（context 的 missingConstructors 里点名的）。
// 结构照抄 FastGPT 4.18 的模板定义（template/system/interactive/*、datasetConcat.ts、stopTool.ts）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { node } from '../lib/nodes.mjs';

test('formInput：description + userInputForms → formInputResult(object)', () => {
  const forms = [{ key: 'amount', type: 'input', label: '金额', required: true }];
  const n = node.formInput('n_f', { description: '请确认', forms });
  assert.equal(n.flowNodeType, 'formInput');
  assert.match(n.avatar, /template\/formInput/);
  assert.equal(n.colorSchema, 'violetDeep');
  const keys = n.inputs.map(i => i.key);
  assert.deepEqual(keys, ['description', 'userInputForms']);
  assert.deepEqual(n.inputs.find(i => i.key === 'userInputForms').value, forms);
  assert.deepEqual(n.outputs.map(o => [o.key, o.valueType]), [['formInputResult', 'object']]);
  assert.equal(n.showSourceHandle, true, '表单节点要继续往下走');
});

test('userSelect：userSelectOptions 默认 Confirm/Cancel，输出 selectResult(string)', () => {
  const n = node.userSelect('n_u', {});
  assert.equal(n.flowNodeType, 'userSelect');
  assert.deepEqual(n.inputs.find(i => i.key === 'userSelectOptions').value,
    [{ key: 'option1', value: 'Confirm' }, { key: 'option2', value: 'Cancel' }]);
  assert.deepEqual(n.outputs.map(o => [o.key, o.valueType]), [['selectResult', 'string']]);
  assert.equal(n.showSourceHandle, false, '选择节点是终点，不往下连');
});

test('datasetConcat：每路引用生成一个 required 的 datasetQuote 输入', () => {
  const n = node.datasetConcat('n_c', { quotes: [['n_a', 'quoteQA'], ['n_b', 'quoteQA']] });
  assert.equal(n.flowNodeType, 'datasetConcatNode');
  const quoteInputs = n.inputs.filter(i => i.valueType === 'datasetQuote');
  assert.equal(quoteInputs.length, 2);
  for (const q of quoteInputs) {
    assert.equal(q.required, true);
    assert.equal(q.canEdit, true, '引用槽可编辑，前端据此显示选择器');
    assert.deepEqual(q.renderTypeList, ['reference']);
  }
  assert.deepEqual(n.outputs.map(o => o.key), ['quoteQA']);
  assert.equal(n.showStatus, false);
});

test('datasetConcat：没有引用时直接报错（避免生成永远为空引用的节点）', () => {
  assert.throws(() => node.datasetConcat('n_c', { quotes: [] }), /至少一路 quoteQA/);
});

test('stopTool：无输入无输出，只有入边', () => {
  const n = node.stopTool('n_t');
  assert.equal(n.flowNodeType, 'stopTool');
  assert.deepEqual(n.inputs, []);
  assert.deepEqual(n.outputs, []);
  assert.equal(n.showSourceHandle, false);
  assert.equal(n.showTargetHandle, true);
});

test('四个新构造器都进了节点目录（context 的缺构造器清单应少 4 项）', async () => {
  const { localNodeCatalog } = await import('../lib/node-catalog.mjs');
  const types = localNodeCatalog().map(n => n.flowNodeType);
  for (const t of ['formInput', 'userSelect', 'datasetConcatNode', 'stopTool']) {
    assert.ok(types.includes(t), `${t} 不在节点目录里`);
  }
});
