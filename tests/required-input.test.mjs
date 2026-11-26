// 必填输入没填 → 画布「待完善 → 需填写必填项」
//
// 真实案例（int 6b07d563…「测试」应用）：textEditor 节点的
// system_textareaInput(required) 值为 null，wf check 之前 ok=true，
// 部署后 ui-check 才报 canvas_pending。check 应该提前拦住。
//
// 但入口类节点的必填输入空着是正常的（用户/调用方/模型运行时才填），不能误报。
import test from 'node:test';
import assert from 'node:assert/strict';
import { validateWorkflow, edge } from '../lib/validate.mjs';

const has = (v, code) => v.issues.some(i => i.code === code);

test('textEditor 的必填输入为空 → required_input_empty', () => {
  const nodes = [
    { nodeId: 'n_start', flowNodeType: 'workflowStart', inputs: [{ key: 'userChatInput', required: true, value: '' }] },
    { nodeId: 'n_cat', flowNodeType: 'textEditor', inputs: [
      { key: 'system_textareaInput', required: true, selectedType: 'textarea', renderTypeList: ['textarea'], value: null },
      { key: 'text', value: '参考 {{$VARIABLE_NODE_ID.x$}}' },
    ] },
  ];
  const v = validateWorkflow({ nodes, edges: [edge('n_start', 'n_cat')], chatConfig: { variables: [] } });
  const issue = v.issues.find(i => i.code === 'required_input_empty');
  assert.ok(issue, JSON.stringify(v.issues));
  assert.equal(issue.where, 'n_cat.system_textareaInput');
});

test('入口节点的必填输入为空不算错（用户/调用方/模型运行时才填）', () => {
  const nodes = [
    { nodeId: 'n_start', flowNodeType: 'workflowStart', inputs: [{ key: 'userChatInput', required: true, value: '' }] },
    { nodeId: 'n_in', flowNodeType: 'pluginInput', inputs: [{ key: 'query', required: true, value: null }] },
    { nodeId: 'n_tp', flowNodeType: 'toolParams', inputs: [{ key: 'docType', required: true, selectedType: 'agentGenerated', value: null }] },
  ];
  const v = validateWorkflow({ nodes, edges: [], chatConfig: { variables: [] } });
  assert.ok(!has(v, 'required_input_empty'), JSON.stringify(v.issues.map(i => i.where)));
});

test('agentGenerated 的必填入参为空不算错（模型生成）', () => {
  const nodes = [
    { nodeId: 'n_start', flowNodeType: 'workflowStart', inputs: [{ key: 'userChatInput', value: '' }] },
    { nodeId: 'n_pm', flowNodeType: 'pluginModule', inputs: [
      { key: 'q', required: true, selectedType: 'agentGenerated', value: null },
    ] },
  ];
  const v = validateWorkflow({ nodes, edges: [edge('n_start', 'n_pm')], chatConfig: { variables: [] } });
  assert.ok(!has(v, 'required_input_empty'));
});

test('纯 hidden 的引擎参数为空不算错', () => {
  const nodes = [
    { nodeId: 'n_start', flowNodeType: 'workflowStart', inputs: [{ key: 'userChatInput', value: '' }] },
    { nodeId: 'n_chat', flowNodeType: 'chatNode', inputs: [
      { key: 'temperature', required: true, selectedType: 'hidden', renderTypeList: ['hidden'], value: null },
      { key: 'userChatInput', selectedType: 'reference', value: ['n_start', 'userChatInput'] },
    ] },
  ];
  const v = validateWorkflow({ nodes, edges: [edge('n_start', 'n_chat')], chatConfig: { variables: [] } });
  assert.ok(!has(v, 'required_input_empty'));
});

test('有引用/有值的必填输入不报', () => {
  const nodes = [
    { nodeId: 'n_start', flowNodeType: 'workflowStart', inputs: [{ key: 'userChatInput', value: '' }] },
    { nodeId: 'n_cat', flowNodeType: 'textEditor', inputs: [
      { key: 'a', required: true, selectedType: 'reference', value: ['n_start', 'userChatInput'] },
      { key: 'b', required: true, value: '常量文本' },
      { key: 'c', required: true, value: ['x', 'y'] },
    ] },
  ];
  const v = validateWorkflow({ nodes, edges: [edge('n_start', 'n_cat')], chatConfig: { variables: [] } });
  assert.ok(!has(v, 'required_input_empty'), JSON.stringify(v.issues.map(i => i.where)));
});
