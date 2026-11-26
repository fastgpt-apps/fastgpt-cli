// toolParams（画布上叫「自定义工具变量」）的合法用法
//
// 真实误报（用户手动搭的流程 6b07d563…「测试」）：
//   start → tools --[selectedTools]--> toolParams(needtag/typetag/needtaglist)
//        → ifElse → {真: datasetSearch, 假: datasetSearch, 另一分支: httpRequest}
//        → code
// 画布正常、运行正常，但 wf check 报 3 个 canedit_const_value + 1 个连线错误。
//
// 两处都是 CLI 的误判：
//   ① selectedTools 的合法 target 里没有 toolParams
//   ② agentGenerated 输入的值本来就是 null（由模型生成），被当成「canEdit 常量」
import test from 'node:test';
import assert from 'node:assert/strict';
import { validateWorkflow, edge } from '../lib/validate.mjs';

const mkToolParams = () => ({
  nodeId: 'n_tp', flowNodeType: 'toolParams', name: '自定义工具变量',
  inputs: [
    { key: 'needtag', valueType: 'boolean', selectedType: 'agentGenerated', value: null },
    { key: 'typetag', valueType: 'string', selectedType: 'agentGenerated', value: null },
  ],
});
const mkTools = () => ({
  nodeId: 'n_tools', flowNodeType: 'tools', name: '工具调用',
  inputs: [
    { key: 'isResponseAnswerText', valueType: 'boolean', selectedType: 'hidden', value: true },
    { key: 'userChatInput', valueType: 'string', selectedType: 'reference', value: ['n_start', 'userChatInput'] },
  ],
});
const mkStart = () => ({
  nodeId: 'n_start', flowNodeType: 'workflowStart',
  inputs: [{ key: 'userChatInput', valueType: 'string', selectedType: 'reference', value: '' }],
});

test('tools --selectedTools--> toolParams 是合法连线', () => {
  const nodes = [mkStart(), mkTools(), mkToolParams()];
  const edges = [
    edge('n_start', 'n_tools'),
    { source: 'n_tools', sourceHandle: 'selectedTools', target: 'n_tp', targetHandle: 'selectedTools' },
  ];
  const v = validateWorkflow({ nodes, edges, chatConfig: { variables: [] } });
  assert.ok(!v.errors.some(e => e.includes('不是工具节点')), JSON.stringify(v.errors));
});

test('agentGenerated 的输入值为 null 不算 canEdit 常量错', () => {
  const nodes = [mkStart(), mkTools(), mkToolParams()];
  const edges = [
    edge('n_start', 'n_tools'),
    { source: 'n_tools', sourceHandle: 'selectedTools', target: 'n_tp', targetHandle: 'selectedTools' },
  ];
  const v = validateWorkflow({ nodes, edges, chatConfig: { variables: [] } });
  // 注意：errors 是中文文案，code 在 issues 里 —— 断言要按 issues 判
  assert.ok(!v.issues.some(i => i.code === 'canedit_const_value'), JSON.stringify(v.issues));
});

test('canEdit 的普通输入仍要报错（别把检查改废了）', () => {
  const nodes = [mkStart(),
    { nodeId: 'n_code', flowNodeType: 'code', inputs: [
      { key: 'code', valueType: 'string', selectedType: 'textarea', value: 'async function main(){return {}}' },
      { key: 'foo', valueType: 'string', selectedType: 'reference', canEdit: true, value: '常量' },
    ] }];
  const v = validateWorkflow({ nodes, edges: [edge('n_start', 'n_code')], chatConfig: { variables: [] } });
  assert.ok(v.issues.some(i => i.code === 'canedit_const_value'), JSON.stringify(v.issues));
});

test('tools 开了 isResponseAnswerText 时，不要求 answer 节点', () => {
  const nodes = [mkStart(), mkTools(), mkToolParams()];
  const edges = [
    edge('n_start', 'n_tools'),
    { source: 'n_tools', sourceHandle: 'selectedTools', target: 'n_tp', targetHandle: 'selectedTools' },
  ];
  const v = validateWorkflow({ nodes, edges, chatConfig: { variables: [] } });
  assert.ok(!v.warnings.some(w => w.includes('没有被 answerNode 引用')), JSON.stringify(v.warnings));
});

test('没开 isResponseAnswerText 又没 answer 时仍然警告', () => {
  const tools = mkTools();
  tools.inputs.find(i => i.key === 'isResponseAnswerText').value = false;
  const nodes = [mkStart(), tools];
  const v = validateWorkflow({ nodes, edges: [edge('n_start', 'n_tools')], chatConfig: { variables: [] } });
  assert.ok(v.warnings.some(w => w.includes('没有被 answerNode 引用')));
});

test('toolParams 的 outputs 要随 inputs 自动补齐（否则下游引用悬空）', async () => {
  const { normalizeWorkflow, validateWorkflow, edge } = await import('../lib/validate.mjs');
  const nodes = [
    { nodeId: 'n_start', flowNodeType: 'workflowStart', inputs: [{ key: 'userChatInput', valueType: 'string', value: '' }] },
    { nodeId: 'n_tools', flowNodeType: 'tools', inputs: [{ key: 'isResponseAnswerText', value: true }] },
    {
      nodeId: 'n_tp', flowNodeType: 'toolParams',
      // 只有 3 个 input 有 output；docType/dateFrom 是后加的，漏了 output
      inputs: [
        { key: 'needtag', valueType: 'boolean', selectedType: 'agentGenerated', value: null },
        { key: 'docType', valueType: 'arrayString', selectedType: 'agentGenerated', value: null },
        { key: 'dateFrom', valueType: 'number', selectedType: 'agentGenerated', value: null },
      ],
      outputs: [{ id: 'needtag', key: 'needtag', type: 'static', valueType: 'boolean' }],
    },
  ];
  const edges = [
    edge('n_start', 'n_tools'),
    { source: 'n_tools', sourceHandle: 'selectedTools', target: 'n_tp', targetHandle: 'selectedTools' },
  ];
  const { nodes: fixed, fixes } = normalizeWorkflow({ nodes, edges, chatConfig: { variables: [] } });
  const tp = fixed.find(n => n.nodeId === 'n_tp');
  assert.deepEqual(tp.outputs.map(o => o.key), ['needtag', 'docType', 'dateFrom']);
  assert.equal(fixes.filter(f => f.where.includes('outputs')).length, 2);

  // 补齐之后，引用这些输出才是合法的
  const v = validateWorkflow({ nodes: fixed, edges, chatConfig: { variables: [] } });
  assert.ok(!v.issues.some(i => i.code === 'tag_filter_reference_output_unknown'));
});

test('引用 toolParams 未声明的输出 → 报 output_unknown（悬空引用）', async () => {
  const { validateTagFilter } = await import('../lib/tag-filter.mjs');
  const outputMap = new Map([['n_tp', new Set(['needtag', 'typetag'])]]);
  const r = validateTagFilter({
    logic: 'AND', open: true,
    conditions: [{ tag: '日期', tagType: 'datetime', op: '$gt', valueMode: 'reference', value: ['n_tp', 'dateFrom'] }],
  }, { nodeIds: new Set(['n_tp']), outputMap });
  const issue = r.issues.find(i => i.code === 'tag_filter_reference_output_unknown');
  assert.ok(issue, JSON.stringify(r.issues));
  assert.match(issue.message, /dateFrom/);
  assert.match(issue.message, /needtag, typetag|typetag, needtag/);
});
