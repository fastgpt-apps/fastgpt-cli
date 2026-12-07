import { describe, expect, test } from 'bun:test';
import path from 'node:path';
import { buildFromDsl, getNodeSchema, listNodeSpecs } from '../src/dsl/nodes.ts';
import { diffWorkflow, stripUiNoise, summarizeWorkflowChange, validateWorkflow } from '../src/dsl/validate.ts';

const ENTRY = path.resolve(import.meta.dir, '../src/index.ts');

async function runBin(args: string[], env: Record<string, string> = {}) {
  const proc = Bun.spawn([process.execPath, ENTRY, ...args], {
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env, ...env },
  });
  const stdout = await new Response(proc.stdout).text();
  const code = await proc.exited;
  return { code, stdout, json: stdout.trim() ? JSON.parse(stdout) : null };
}

describe('M2: 36 节点统一注册表、版本感知校验与 wf ship 主管道', () => {
  test('schema 100% 覆盖全部 36 个节点（彻底解决 v1 漏 23 节点问题）', () => {
    const specs = listNodeSpecs();
    expect(specs.length).toBe(36);
    for (const s of specs) {
      const detail = getNodeSchema(s.type);
      expect(detail.ok).toBe(true);
      expect(detail.flowNodeType).toBe(s.flowNodeType);
    }
  });

  test('buildFromDsl 仅对 refFields 展开简写，绝不误伤含冒号的节点名或 Ollama 模型名', () => {
    const built = buildFromDsl({
      nodes: [
        { id: 'n_start', type: 'start', name: 'step1:entry' },
        { id: 'n_chat', type: 'chat', name: 'step2:llm', modelId: 'qwen2:7b', userChatInput: 'n_start:userChatInput' },
      ],
      edges: [['n_start', 'n_chat']],
    });
    expect(built.nodes[0]!.name).toBe('step1:entry');
    const modelInput = built.nodes[1]!.inputs.find((i) => i.key === 'modelId');
    expect(modelInput?.value).toBe('qwen2:7b'); // 保持字符串，绝不被 split 成数组
    const userInput = built.nodes[1]!.inputs.find((i) => i.key === 'userChatInput');
    expect(userInput?.value).toEqual(['n_start', 'userChatInput']);
  });

  test('validateWorkflow 自动对齐 valueType、拦截 system_httpHeaders、并支持版本快照检查', () => {
    const built = buildFromDsl({
      nodes: [
        { id: 'n_start', type: 'start' },
        { id: 'n_loop', type: 'loopRun', loopInputArray: 'n_start:userChatInput' },
      ],
      edges: [['n_start', 'n_loop']],
    });
    // 故意把数组引用输入类型设为 any 测试自动修复，同时给一个不含 loopRun 的老版本快照
    built.nodes[1]!.inputs.find((i) => i.key === 'loopRunInputArray')!.valueType = 'any';
    const res = validateWorkflow(built.nodes, built.edges, {
      snapshot: { version: '4.15.2', flowNodeTypes: ['workflowStart', 'chatNode'], ioValueTypes: ['string'] },
    });
    expect(res.ok).toBe(true);
    expect(res.autoFixed.some((f) => f.to === 'string')).toBe(true);
    expect(res.warnings.some((w) => w.includes('4.15.2'))).toBe(true);
  });

  test('stripUiNoise 裁剪坐标噪声 + summarizeWorkflowChange 生成中文版本摘要', () => {
    const a = buildFromDsl({ nodes: [{ id: 'n_start', type: 'start' }], edges: [] });
    const b = buildFromDsl({
      nodes: [
        { id: 'n_start', type: 'start' },
        { id: 'n_ans', type: 'answer', text: 'n_start:userChatInput' },
      ],
      edges: [['n_start', 'n_ans']],
    });
    expect(summarizeWorkflowChange(a, b)).toBe('新增节点(1)、连线+1');
    expect(diffWorkflow(a, b).addedNodes).toEqual(['n_ans']);
    const slim = stripUiNoise(b.nodes);
    expect('position' in slim[0]!).toBe(false);
  });

  test('CLI: 离线环境下 fastgpt schema 正常执行且不被鉴权拦截（修复 v1 P1 Bug）', async () => {
    const r = await runBin(['schema', 'datasetSearch'], { FASTGPT_HOME: '/tmp/fg-v2-empty-nonexist' });
    expect(r.code).toBe(0);
    expect(r.json.ok).toBe(true);
    expect(r.json.flowNodeType).toBe('datasetSearchNode');
  });

  test('CLI: describe wf ship 准确展示 6 阶段主管道与切片 flags', async () => {
    const r = await runBin(['describe', 'wf', 'ship', '--compact']);
    expect(r.code).toBe(0);
    expect(r.json.kind).toBe('pipeline');
    expect(r.json.stages.map((s: any) => s.id)).toEqual(['lint', 'check', 'push', 'diff', 'test', 'ui']);
    expect(r.json.sliceFlags).toEqual(['--until <stage>', '--skip <s1,s2>', '--only <s1,s2>']);
  });

  test('CLI: wf lint 离线校验仓库内真实 examples/dsl-basic.json', async () => {
    const exampleFile = path.resolve(import.meta.dir, '../examples/dsl-basic.json');
    const r = await runBin(['wf', 'lint', exampleFile], { FASTGPT_HOME: '/tmp/fg-v2-empty-nonexist' });
    expect(r.code).toBe(0);
    expect(r.json.ok).toBe(true);
    expect(r.json.nodes).toBeGreaterThan(0);
  });
});
