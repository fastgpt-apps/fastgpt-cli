import { describe, expect, test } from 'bun:test';
import { diffWorkflow, validateWorkflow } from '../src/dsl/validate.ts';
import type { FlowNode } from '../src/dsl/nodes.ts';

describe('实测报告全量回归测试 (A1–A20)', () => {
  test('A12: 同时索引 o.id 与 o.key，原生导出的动态输出引用不再误报', () => {
    const nodes: FlowNode[] = [
      {
        nodeId: 'n_code',
        name: '代码节点',
        flowNodeType: 'code',
        position: { x: 0, y: 0 },
        inputs: [],
        outputs: [
          { id: 'qLUQfhG0ILRX', key: 'result', valueType: 'string' },
          { id: 'system_addOutputParam', key: 'system_addOutputParam', valueType: 'any' },
        ],
      },
      {
        nodeId: 'n_ans',
        name: '回复',
        flowNodeType: 'answerNode',
        position: { x: 200, y: 0 },
        inputs: [{ key: 'text', valueType: 'any', value: ['n_code', 'qLUQfhG0ILRX'], required: true }],
        outputs: [],
      },
    ];
    const res = validateWorkflow(nodes, [{ source: 'n_code', target: 'n_ans', sourceHandle: 'a', targetHandle: 'b' }]);
    expect(res.ok).toBe(true);
    expect(res.errors).toEqual([]);
    expect(res.autoFixed.some((f) => f.to === 'string')).toBe(true);
  });

  test('顶层 x/y 坐标自动迁移进 position 防止服务端丢弃整节点', () => {
    const nodes: any[] = [
      { nodeId: 'n1', name: 's', flowNodeType: 'workflowStart', x: 100, y: 200, inputs: [], outputs: [] },
    ];
    const res = validateWorkflow(nodes, []);
    expect(res.ok).toBe(true);
    expect(res.nodes[0]!.position).toEqual({ x: 100, y: 200 });
    expect('x' in (res.nodes[0] as any)).toBe(false);
  });

  test('tagFilter 操作符缺少 $ 前缀被离线拦截', () => {
    const nodes: FlowNode[] = [
      {
        nodeId: 'n_kb',
        name: '检索',
        flowNodeType: 'datasetSearchNode',
        position: { x: 0, y: 0 },
        inputs: [
          {
            key: 'collectionFilterMatch',
            valueType: 'any',
            value: { open: true, conditions: [{ tag: '部门', op: 'in', value: ['法务'] }] },
          },
        ],
        outputs: [],
      },
    ];
    const res = validateWorkflow(nodes, []);
    expect(res.ok).toBe(false);
    expect(res.issues.some((i) => i.code === 'tag_filter_op_missing_dollar')).toBe(true);
  });

  test('5 分类 diffWorkflow 放行无害 UI 元字段，精准拦截非白名单字段丢失 (data_loss)', () => {
    const submitted: FlowNode[] = [
      {
        nodeId: 'n1',
        name: 'chat',
        flowNodeType: 'chatNode',
        position: { x: 0, y: 0 },
        colorSchema: 'blue', // 无害元字段
        inputs: [{ key: 'modelId', valueType: 'string', value: '67a1b2c3d4e5f60718293a4b', placeholder: '选模型' }],
        outputs: [],
      },
    ];
    const storedBenign: FlowNode[] = [
      {
        nodeId: 'n1',
        name: 'chat',
        flowNodeType: 'chatNode',
        position: { x: 0, y: 0 },
        catchError: false, // 服务端补默认
        inputs: [{ key: 'modelId', valueType: 'string', value: '67a1b2c3d4e5f60718293a4b' }],
        outputs: [],
      },
    ];
    const d1 = diffWorkflow({ nodes: submitted, edges: [] }, { nodes: storedBenign, edges: [] });
    expect(d1.ok).toBe(true);
    expect(d1.verdict).toBe('clean');
    expect(d1.whitelistedCount).toBeGreaterThanOrEqual(3);

    const storedLoss: FlowNode[] = [
      {
        nodeId: 'n1',
        name: 'chat',
        flowNodeType: 'chatNode',
        position: { x: 0, y: 0 },
        inputs: [], // modelId 输入被丢弃
        outputs: [],
      },
    ];
    const d2 = diffWorkflow({ nodes: submitted, edges: [] }, { nodes: storedLoss, edges: [] });
    expect(d2.ok).toBe(false);
    expect(d2.verdict).toBe('data_loss');
    expect(d2.stripped).toContain('nodes[n1].inputs[modelId]');
  });
});
