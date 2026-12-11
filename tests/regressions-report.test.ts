import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, test } from 'bun:test';
import {
  buildPushChangeSummary,
  detectDraftPublishDivergence,
  diffWorkflow,
  stripUiNoise,
  validateCronConfig,
  validateWorkflow,
} from '../src/dsl/validate.ts';
import { buildFromDsl, edge, getNodeSchema, normalizeMultiRefList, type FlowNode } from '../src/dsl/nodes.ts';
import { applyScheduleFlags, inferAppType } from '../src/domains/wf.ts';
import { classifyLogOutcome, collectFailedTraceNodes, executeAppOnce, extractAnswerText, extractPluginOutput, parseJsonVars } from '../src/domains/run.ts';
import { coerceTagValue, parseTagOptionsList, parseTagPairs, resolveTagPayload, type DatasetTagMeta } from '../src/domains/kb.ts';
import { extractModelList, findSiblingApiKeyAccounts } from '../src/domains/env.ts';
import {
  ModelCatalogStore,
  parseModelCatalogResponse,
  probeModelsAvailability,
} from '../src/infra/model-catalog.ts';
import {
  executeShareChatOnce,
  normalizeHookUrl,
  parseShareSseResponse,
  warnIfHookBlocksAnonymous,
} from '../src/infra/share.ts';
import { appendJsonl, loadBatchTasks, loadCompletedIds, runConcurrentBatch } from '../src/infra/batch.ts';
import { FastGPTClient, isTransientNetworkError } from '../src/infra/client.ts';
import {
  calcCanvasFingerprint,
  evaluateCanvasNodeSnapshot,
  extractValidationToasts,
  mergeUiOffenders,
  runUiCanvasCheck,
} from '../src/infra/ui-check.ts';
import { pickChrome } from '../src/infra/browser.ts';
import {
  buildHttpToolItem,
  extractToolSetMeta,
  hydrateToolNodeFromPreview,
  parseHeaderSecretFlags,
  parseOpenApiToHttpTools,
  parseToolRef,
  upsertHttpToolSet,
  upsertMcpToolSet,
  validateToolTestParams,
} from '../src/infra/tools.ts';
import {
  FOLDER_DEFAULT_AVATAR,
  assertAppFolderCompatibility,
  assertNoFolderCycle,
  collectTargetIds,
  listAllAppsWithPaths,
  listAllDatasetsWithPaths,
  matchFolderByIdOrPath,
  normalizeFolderPathInput,
  requiredAppFolderType,
} from '../src/infra/folders.ts';
import { CliError } from '../src/core/errors.ts';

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

describe('本轮 Bug 修复与 R2 新功能回归测试 (A21–A28 / R2)', () => {
  test('A21: classifyLogOutcome 区分零产出失败 / 有错部分产出 / 正常', () => {
    expect(classifyLogOutcome({ answerText: '', errorCount: 0 })).toBe('empty_failed');
    expect(classifyLogOutcome({ answerText: '   ', errorCount: 1 })).toBe('empty_failed');
    expect(classifyLogOutcome({ answerText: '残缺 docx', errorCount: 1 })).toBe('partial_with_error');
    expect(classifyLogOutcome({ answerText: '部分结果', errorCount: 0, failedNodeCount: 1 })).toBe('partial_with_error');
    expect(classifyLogOutcome({ answerText: '完整回答', errorCount: 0 })).toBe('ok');
  });

  test('A22: 标签名/tagId 解析、按 tagType 转型、pairs 括号拆分与不存在拦截', () => {
    const allTags: DatasetTagMeta[] = [
      { tagId: 't_type', tag: '文档类型', tagType: 'array' },
      { tagId: 't_uid', tag: '唯一标识', tagType: 'string' },
      { tagId: 't_num', tag: '优先级', tagType: 'number' },
      { tagId: 't_date', tag: '发布日期', tagType: 'datetime' },
    ];

    const pairs = parseTagPairs('文档类型=["技术文档","制度"],t_uid=DOC-001,优先级=3,发布日期=2026-12-01');
    expect(pairs).toEqual([
      ['文档类型', '["技术文档","制度"]'],
      ['t_uid', 'DOC-001'],
      ['优先级', '3'],
      ['发布日期', '2026-12-01'],
    ]);

    const { tags } = resolveTagPayload(allTags, pairs, { mode: 'add', append: true, kbId: 'kb1' });
    expect(tags[0]).toEqual({ tagId: 't_type', value: ['技术文档', '制度'], append: true });
    expect(tags[1]).toEqual({ tagId: 't_uid', value: 'DOC-001' });
    expect(tags[2]).toEqual({ tagId: 't_num', value: 3 });
    expect(typeof tags[3]!.value).toBe('number');
    expect(coerceTagValue('array', 'A,B')).toEqual(['A', 'B']);

    expect(() => resolveTagPayload(allTags, [['不存在维度', '值']], { mode: 'add', kbId: 'kb1' })).toThrow(CliError);
    try {
      resolveTagPayload(allTags, [['不存在维度', '值']], { mode: 'add', kbId: 'kb1' });
    } catch (e) {
      expect((e as CliError).subtype).toBe('tag_not_found');
    }
  });

  test('A23: extractAnswerText 归一化多模态数组与对象，parseJsonVars 严格拦截非法 JSON', () => {
    expect(extractAnswerText('纯文本')).toBe('纯文本');
    expect(extractAnswerText(null)).toBe('');
    expect(
      extractAnswerText([
        { type: 'text', text: '第一段' },
        { type: 'text', text: { content: '第二段' } },
      ]),
    ).toBe('第一段第二段');
    expect(extractAnswerText({ content: '嵌套对象' })).toBe('嵌套对象');

    expect(parseJsonVars('{"user":"张三"}')).toEqual({ user: '张三' });
    expect(() => parseJsonVars('[1,2,3]')).toThrow(CliError);
    expect(() => parseJsonVars('{bad')).toThrow(CliError);
  });

  test('A24/R2: 定时配置校验、部分字段更新不覆盖原时区、清空与落库 diff 核对', () => {
    expect(validateCronConfig({ cronString: '0 */5 * * *', timezone: 'Asia/Shanghai', defaultPrompt: '' })).toEqual([]);
    expect(validateCronConfig({ cronString: 'bad cron', timezone: 'Asia/Shanghai' }).length).toBeGreaterThan(0);
    expect(validateCronConfig({ cronString: '0 */5 * * *', timezone: 'Invalid/Zone' }).length).toBeGreaterThan(0);

    // 新建应用缺 cronString 却只传 tz 必须直接拦下
    expect(() => applyScheduleFlags({}, { tz: 'UTC' })).toThrow(CliError);

    // 更新已有配置：仅改 prompt 保留 UTC，仅改 tz 保留 cron 与 prompt
    const base = {
      scheduledTriggerConfig: { cronString: '0 9 * * 1-5', timezone: 'UTC', defaultPrompt: '早报' },
      welcomeText: 'hello',
    };
    const r1 = applyScheduleFlags(base, { prompt: '周报' });
    expect(r1.mutated).toBe(true);
    expect(r1.scheduledTriggerConfig).toEqual({ cronString: '0 9 * * 1-5', timezone: 'UTC', defaultPrompt: '周报' });
    expect(r1.chatConfig.welcomeText).toBe('hello');

    const r2 = applyScheduleFlags(base, { tz: 'Asia/Shanghai' });
    expect(r2.scheduledTriggerConfig).toEqual({ cronString: '0 9 * * 1-5', timezone: 'Asia/Shanghai', defaultPrompt: '早报' });

    const r3 = applyScheduleFlags(base, { clear: true });
    expect(r3.mutated).toBe(true);
    expect(r3.scheduledTriggerConfig).toBeNull();
    expect('scheduledTriggerConfig' in r3.chatConfig).toBe(false);

    // diffWorkflow 能发现 scheduledTriggerConfig 被服务端丢弃
    const diff = diffWorkflow(
      { nodes: [], edges: [], chatConfig: r1.chatConfig },
      { nodes: [], edges: [], chatConfig: { welcomeText: 'hello' } },
    );
    expect(diff.verdict).toBe('data_loss');
    expect(diff.stripped).toContain('chatConfig.scheduledTriggerConfig');
  });

  test('A25/A26/A27: chat 节点 aiChatInput、HTTP body reference、model 错写离线全拦截', () => {
    const nodes: FlowNode[] = [
      {
        nodeId: 'n_start',
        name: '开始',
        flowNodeType: 'workflowStart',
        position: { x: 0, y: 0 },
        inputs: [],
        outputs: [{ key: 'userChatInput', valueType: 'string' }],
      },
      {
        nodeId: 'n_chat_bad',
        name: 'AI 对话',
        flowNodeType: 'chatNode',
        position: { x: 200, y: 0 },
        inputs: [
          { key: 'model', valueType: 'string', value: '6af1702ed213b52401c0515e' },
          { key: 'aiChatInput', valueType: 'string', value: ['n_start', 'userChatInput'] },
        ],
        outputs: [{ key: 'answerText', valueType: 'string' }],
      },
      {
        nodeId: 'n_http_bad',
        name: 'HTTP 请求',
        flowNodeType: 'httpRequest468',
        position: { x: 400, y: 0 },
        inputs: [
          { key: 'system_httpJsonBody', valueType: 'string', selectedType: 'reference', value: ['n_chat_bad', 'answerText'] },
        ],
        outputs: [{ key: 'httpRawResponse', valueType: 'object' }],
      },
    ];
    const res = validateWorkflow(nodes, []);
    expect(res.ok).toBe(false);
    const codes = new Set(res.issues.map((i) => i.code));
    expect(codes.has('deprecated_model_field')).toBe(true);
    expect(codes.has('chat_node_invalid_input')).toBe(true);
    expect(codes.has('http_json_body_reference_unsupported')).toBe(true);
  });

  test('R2: 批量引擎解析 ids 文件、并发重试与 JSONL 断点续跑', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fgpt-batch-'));
    try {
      const idsFile = path.join(tmpDir, 'ids.txt');
      const outFile = path.join(tmpDir, 'out.jsonl');
      fs.writeFileSync(idsFile, '# 注释行\ndoc_1\ndoc_2 # 行尾注释\n\ndoc_3\n');

      const tasks = loadBatchTasks({
        idsFile,
        varKey: 'docId',
        defaultQuestion: '处理 {{id}}',
        baseVars: { env: 'prod' },
      });
      expect(tasks.map((t) => t.id)).toEqual(['doc_1', 'doc_2', 'doc_3']);
      expect(tasks[0]).toEqual({ id: 'doc_1', question: '处理 doc_1', vars: { env: 'prod', docId: 'doc_1' } });

      // 模拟 doc_2 首次失败、重试成功；doc_3 持续失败
      const tries = new Map<string, number>();
      const outcomes = await runConcurrentBatch(
        tasks,
        async (t) => {
          const n = (tries.get(t.id) ?? 0) + 1;
          tries.set(t.id, n);
          if (t.id === 'doc_2' && n === 1) return { ok: false, error: 'transient' };
          if (t.id === 'doc_3') return { ok: false, error: 'permanent' };
          return { ok: true, result: `ok:${t.id}` };
        },
        {
          concurrency: 2,
          retries: 1,
          retryBaseMs: 5,
          onItemDone(o) {
            appendJsonl(outFile, { id: o.id, ok: o.ok });
          },
        },
      );

      expect(outcomes.find((o) => o.id === 'doc_1')?.ok).toBe(true);
      expect(outcomes.find((o) => o.id === 'doc_2')?.ok).toBe(true);
      expect(outcomes.find((o) => o.id === 'doc_2')?.attempts).toBe(2);
      expect(outcomes.find((o) => o.id === 'doc_3')?.ok).toBe(false);

      const doneIds = loadCompletedIds(outFile);
      expect([...doneIds].sort()).toEqual(['doc_1', 'doc_2']);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('CLI 契约: describe wf schedule / run batch 与 wf push 非法 --cron 离线前置拦截', () => {
    const cliEntry = path.resolve(import.meta.dir, '../src/index.ts');
    const run = (args: string[]) =>
      Bun.spawnSync({
        cmd: [process.execPath, 'run', cliEntry, ...args],
        stdout: 'pipe',
        stderr: 'pipe',
      });

    const p1 = run(['describe', 'wf', 'schedule']);
    expect(p1.exitCode).toBe(0);
    const j1 = JSON.parse(p1.stdout.toString());
    expect(j1.name).toBe('wf schedule');
    expect(j1.flags.some((f: any) => f.flag === '--cron')).toBe(true);
    expect(j1.flags.some((f: any) => f.flag === '--tz' && f.required === false)).toBe(true);

    const p2 = run(['describe', 'run', 'batch']);
    expect(p2.exitCode).toBe(0);
    const j2 = JSON.parse(p2.stdout.toString());
    expect(j2.name).toBe('run batch');
    expect(j2.flags.some((f: any) => f.flag === '--ids-file')).toBe(true);
    expect(j2.flags.some((f: any) => f.flag === '--resume')).toBe(true);

    // 验证非法 --cron 在 wf push 中离线拦截（即使指向空账号且不连网也会先报 workflow_validate_failed，而不是建应用）
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fgpt-cron-'));
    try {
      const wfFile = path.join(tmpDir, 'wf.json');
      fs.writeFileSync(
        wfFile,
        JSON.stringify({
          nodes: [{ id: 'n_start', type: 'start' }],
          edges: [],
        }),
      );
      const p3 = run(['wf', 'push', wfFile, '--cron', 'not-a-cron']);
      expect(p3.exitCode).not.toBe(0);
      const j3 = JSON.parse(p3.stdout.toString());
      expect(j3.ok).toBe(false);
      // 若账号已登录，应在离线前置校验阶段就返回 workflow_validate_failed
      if (j3.error?.subtype !== 'auth_missing' && j3.error?.subtype !== 'base_missing') {
        expect(j3.error?.subtype).toBe('workflow_validate_failed');
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('A29/A30: DSL 构造器全量输出补齐 id + loopRun/loopRunStart 循环体输出与容器作用域自动补全', () => {
    const built = buildFromDsl({
      nodes: [
        { id: 'n_start', type: 'start' },
        { id: 'n_prep', type: 'code', code: 'function main(){ return { items: ["a","b"] }; }', outputs: [{ key: 'items', valueType: 'arrayAny' }] },
        { id: 'n_loop', type: 'loopRun', loopInputArray: 'n_prep:items' },
        { id: 'n_loopStart', type: 'loopRunStart' },
        {
          id: 'n_echo',
          type: 'code',
          inputs: { item: 'n_loopStart:currentItem', idx: 'n_loopStart:currentIndex' },
          code: 'function main({item, idx}){ return { out: idx + ":" + item }; }',
          outputs: [{ key: 'out', valueType: 'string' }],
        },
        { id: 'n_ans', type: 'answer', text: 'done' },
      ],
      edges: [
        ['n_start', 'n_prep'],
        ['n_prep', 'n_loop'],
        ['n_loopStart', 'n_echo'],
        ['n_loop', 'n_ans'],
      ],
    });

    // A29: 每个节点的所有 outputs 都自带 string 类型 id
    for (const n of built.nodes) {
      for (const o of n.outputs ?? []) {
        expect(typeof o.id).toBe('string');
        expect((o.id as string).length).toBeGreaterThan(0);
      }
    }

    // A30: loopRun 使用 4.18 标准 loopRunInputArray，且 validateWorkflow 自动补全 childrenNodeIdList 与 parentNodeId
    const res = validateWorkflow(built.nodes, built.edges);
    expect(res.ok).toBe(true);
    expect(res.errors).toEqual([]);

    const loopNode = res.nodes.find((n) => n.nodeId === 'n_loop')!;
    expect(loopNode.inputs.some((i) => i.key === 'loopRunInputArray')).toBe(true);
    const childrenList = loopNode.inputs.find((i) => i.key === 'childrenNodeIdList')?.value;
    expect(childrenList).toEqual(['n_loopStart', 'n_echo']);

    const echoNode = res.nodes.find((n) => n.nodeId === 'n_echo') as Record<string, unknown>;
    expect(echoNode.parentNodeId).toBe('n_loop');

    // 原生 JSON 缺 output.id 与缺 loopRunStart.outputs 时，validateWorkflow 也能自动补齐
    const nativeRes = validateWorkflow(
      [
        {
          nodeId: 'n_ls',
          name: '循环开始',
          flowNodeType: 'loopRunStart',
          position: { x: 0, y: 0 },
          inputs: [
            { key: 'nestedStartInput', valueType: 'any', value: '' },
            { key: 'nestedStartIndex', valueType: 'number' },
          ],
          outputs: [],
        },
        {
          nodeId: 'n_a',
          name: '回复',
          flowNodeType: 'answerNode',
          position: { x: 200, y: 0 },
          inputs: [{ key: 'text', valueType: 'string', value: ['n_ls', 'currentItem'], required: true }],
          outputs: [{ key: 'ans', valueType: 'string' }],
        },
      ],
      [{ source: 'n_ls', target: 'n_a', sourceHandle: 'a', targetHandle: 'b' }],
    );
    expect(nativeRes.ok).toBe(true);
    expect(nativeRes.nodes[1]!.outputs[0]!.id).toBe('ans');
    // A30/A32: 误写的 nestedStartInput/nestedStartIndex 自动规范化为服务端真实键名 loopStartInput/loopStartIndex
    const lsInputKeys = nativeRes.nodes[0]!.inputs.map((i) => i.key);
    expect(lsInputKeys).toContain('loopStartInput');
    expect(lsInputKeys).toContain('loopStartIndex');
    expect(lsInputKeys).not.toContain('nestedStartInput');
  });

  test('A31/A32/A33: 拦截跨作用域边(par2/par3)与容器错配，支持 loopRun 自定义输出给下游', () => {
    // 1. par1（正确边结构）通过 lint，parallelRun 使用官方字段名 parallelRunMaxRetryTimes
    const par1 = buildFromDsl({
      nodes: [
        { id: 'n_start', type: 'start' },
        { id: 'n_mk', type: 'code', code: 'function main(){ return { items: ["a","b"] }; }', outputs: [{ key: 'items', valueType: 'arrayAny' }] },
        { id: 'n_par', type: 'parallelRun', loopInputArray: 'n_mk:items' },
        { id: 'n_ls', type: 'loopStart', parent: 'n_par' },
        { id: 'n_echo', type: 'code', parent: 'n_par', inputs: { item: 'n_ls:loopStartInput' }, code: 'function main({item}){ return { out: item }; }', outputs: [{ key: 'out', valueType: 'string' }] },
        { id: 'n_le', type: 'loopEnd', parent: 'n_par', input: 'n_echo:out' },
        { id: 'n_ans', type: 'answer', text: 'n_par:parallelStatus' },
      ],
      edges: [
        ['n_start', 'n_mk'],
        ['n_mk', 'n_par'],
        ['n_ls', 'n_echo'],
        ['n_echo', 'n_le'],
        ['n_par', 'n_ans'],
      ],
    });
    const par1Res = validateWorkflow(par1.nodes, par1.edges);
    expect(par1Res.ok).toBe(true);
    const parNode = par1Res.nodes.find((n) => n.nodeId === 'n_par')!;
    expect(parNode.inputs.some((i) => i.key === 'parallelRunMaxRetryTimes')).toBe(true);

    // 2. par2（n_par->n_ls + n_le->n_par 闭环）和 par3（仅 n_le->n_par）必须被 container_cross_scope_edge 拦截
    const par2 = buildFromDsl({
      nodes: [
        { id: 'n_start', type: 'start' },
        { id: 'n_mk', type: 'code', code: 'function main(){ return { items: ["a"] }; }', outputs: [{ key: 'items', valueType: 'arrayAny' }] },
        { id: 'n_par', type: 'parallelRun', loopInputArray: 'n_mk:items' },
        { id: 'n_ls', type: 'loopStart', parent: 'n_par' },
        { id: 'n_echo', type: 'code', parent: 'n_par', inputs: { item: 'n_ls:loopStartInput' }, code: 'function main({item}){ return { out: item }; }', outputs: [{ key: 'out', valueType: 'string' }] },
        { id: 'n_le', type: 'loopEnd', parent: 'n_par', input: 'n_echo:out' },
      ],
      edges: [
        ['n_start', 'n_mk'],
        ['n_mk', 'n_par'],
        ['n_par', 'n_ls'],
        ['n_ls', 'n_echo'],
        ['n_echo', 'n_le'],
        ['n_le', 'n_par'],
      ],
    });
    const par2Res = validateWorkflow(par2.nodes, par2.edges);
    expect(par2Res.ok).toBe(false);
    const crossErrs = par2Res.issues.filter((i) => i.code === 'container_cross_scope_edge');
    expect(crossErrs.length).toBe(2);

    // 3. loopRun 里误塞 loopEnd 必须被 container_child_mismatch 拦截
    const badLoop = buildFromDsl({
      nodes: [
        { id: 'n_start', type: 'start' },
        { id: 'n_mk', type: 'code', code: 'function main(){ return { items: ["a"] }; }', outputs: [{ key: 'items', valueType: 'arrayAny' }] },
        { id: 'n_loop', type: 'loopRun', loopInputArray: 'n_mk:items' },
        { id: 'n_ls', type: 'loopRunStart', parent: 'n_loop' },
        { id: 'n_le', type: 'loopEnd', parent: 'n_loop' },
      ],
      edges: [
        ['n_start', 'n_mk'],
        ['n_mk', 'n_loop'],
        ['n_ls', 'n_le'],
      ],
    });
    const badLoopRes = validateWorkflow(badLoop.nodes, badLoop.edges);
    expect(badLoopRes.ok).toBe(false);
    expect(badLoopRes.issues.some((i) => i.code === 'container_child_mismatch')).toBe(true);

    // 4. A33: examples/dsl-loop.json（loopRun 自定义输出 lastResult 给下游 n_ans）必须 100% 通过 lint
    const loopExample = JSON.parse(fs.readFileSync(path.resolve(import.meta.dir, '../examples/dsl-loop.json'), 'utf8'));
    const builtLoop = buildFromDsl(loopExample);
    const loopRes = validateWorkflow(builtLoop.nodes, builtLoop.edges);
    expect(loopRes.ok).toBe(true);
    const lr = loopRes.nodes.find((n) => n.nodeId === 'n_loop')!;
    expect(lr.inputs.some((i) => i.key === 'loopCustomOutputs')).toBe(true);
    expect(lr.inputs.some((i) => i.key === 'lastResult' && i.canEdit === true)).toBe(true);
    expect(lr.outputs.some((o) => o.key === 'lastResult' && o.type === 'dynamic' && o.id === 'lastResult')).toBe(true);
  });

  test('A34: wf ui 节点标题含「待处理」不误报、灰字「节点缺少介绍」归入 notices、真红字/红框/校验文案精准拦截 + baseNode 默认补 intro', () => {
    // 1. 节点名带「待处理」+ 正常正文 → 不误报
    const r1 = evaluateCanvasNodeSnapshot({
      nodeId: 'n_if_has',
      lines: ['⓪c 有待处理？', '根据一定的条件，执行不同的分支。', 'IF'],
    });
    expect(r1.offender).toBeNull();
    expect(r1.missingIntro).toBe(false);

    // 2. 灰色占位「节点缺少介绍」+ 节点名含「待处理」→ missingIntro=true 但不是 offender
    const r2 = evaluateCanvasNodeSnapshot({
      nodeId: 'n_ans_none',
      lines: ['⓪z 无待处理', '节点缺少介绍', '*', '回复的内容', '无待处理文档'],
      redTexts: ['*'],
    });
    expect(r2.offender).toBeNull();
    expect(r2.missingIntro).toBe(true);

    // 3. 真实红字/校验文案/红框/invalid → 精准命中 offender
    const r3 = evaluateCanvasNodeSnapshot({
      nodeId: 'n_bad',
      lines: ['AI 对话', '待完善：需填写必填项 modelId'],
    });
    expect(r3.offender?.nodeId).toBe('n_bad');
    expect(r3.offender?.issues[0]).toContain('待完善');

    const r4 = evaluateCanvasNodeSnapshot({
      nodeId: 'n_red',
      lines: ['插件节点', '参数配置'],
      redTexts: ['*', '该工具已下线'],
      redBorders: 1,
    });
    expect(r4.offender?.issues).toContain('该工具已下线');

    // 4. baseNode() 默认填充非空 intro，避免画布显示「节点缺少介绍」
    const built = buildFromDsl({
      nodes: [
        { id: 'n_start', type: 'start' },
        { id: 'n_ans', type: 'answer', text: 'ok' },
        { id: 'n_custom', type: 'answer', text: 'ok', intro: '自定义说明' },
      ],
      edges: [],
    });
    expect(typeof (built.nodes[0] as any).intro).toBe('string');
    expect((built.nodes[0] as any).intro.length).toBeGreaterThan(0);
    expect((built.nodes[1] as any).intro.length).toBeGreaterThan(0);
    expect((built.nodes[2] as any).intro).toBe('自定义说明');
  });

  test('静默 ui-check：工作流无返回或报错自动静默触发，仅画布报错时返回 uiCheck，正常或无错保持静默', async () => {
    let mode: 'ok' | 'empty' | 'http500' = 'ok';
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === '/api/v1/chat/completions') {
          if (mode === 'http500') {
            return new Response('internal workflow error', { status: 500 });
          }
          return Response.json({
            choices: [{ message: { content: mode === 'ok' ? '正常回答' : '' } }],
          });
        }
        if (url.pathname === '/api/core/app/detail') {
          return Response.json({ code: 200, data: { publishedVersionId: 'v1' } });
        }
        return Response.json({ code: 200, data: {} });
      },
    });

    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'fgpt-uichk-'));
    try {
      const client = new FastGPTClient(tmpHome);
      client.saveConfig({ base: `http://127.0.0.1:${server.port}` });
      fs.writeFileSync(path.join(tmpHome, 'cookies.json'), JSON.stringify({ fastgpt_token: 'mock-tok' }));

      // 场景 1：正常返回 → 不触发 uiChecker
      let calls = 0;
      mode = 'ok';
      const rOk = await executeAppOnce({
        client,
        accountHome: tmpHome,
        accountName: 'test',
        appId: 'app1',
        question: 'hi',
        key: 'fastgpt-test-key',
        uiChecker: async () => {
          calls++;
          return { verdict: 'has_offenders', offenders: [{ nodeId: 'n1', title: 'X', issues: ['err'] }] };
        },
      });
      expect(rOk.ok).toBe(true);
      expect(calls).toBe(0);
      expect(rOk.uiCheck).toBeUndefined();

      // 场景 2：空回答 + 画布有报错 → 自动附带 uiCheck 并升级 rootCause
      mode = 'empty';
      const rEmptyErr = await executeAppOnce({
        client,
        accountHome: tmpHome,
        accountName: 'test',
        appId: 'app1',
        question: 'hi',
        key: 'fastgpt-test-key',
        uiChecker: async () => {
          calls++;
          return {
            verdict: 'has_offenders',
            offenders: [{ nodeId: 'n_chat', title: 'AI 对话', issues: ['需填写必填项 modelId'] }],
          };
        },
      });
      expect(calls).toBe(1);
      expect(rEmptyErr.ok).toBe(false);
      expect(rEmptyErr.rootCause).toBe('canvas_validation_error');
      expect(rEmptyErr.uiCheck?.verdict).toBe('has_offenders');
      expect(rEmptyErr.uiCheck?.offenders?.[0]?.nodeId).toBe('n_chat');

      // 场景 3：空回答 + 画布无报错（返回 null）→ 静默不附带 uiCheck
      const rEmptyClean = await executeAppOnce({
        client,
        accountHome: tmpHome,
        accountName: 'test',
        appId: 'app1',
        question: 'hi',
        key: 'fastgpt-test-key',
        uiChecker: async () => {
          calls++;
          return null;
        },
      });
      expect(calls).toBe(2);
      expect(rEmptyClean.ok).toBe(false);
      expect(rEmptyClean.uiCheck).toBeUndefined();

      // 场景 4：HTTP 500 报错 + 画布有报错 → 抛出的 CliError.details 带 uiCheck
      mode = 'http500';
      let caught: CliError | null = null;
      try {
        await executeAppOnce({
          client,
          accountHome: tmpHome,
          accountName: 'test',
          appId: 'app1',
          question: 'hi',
          key: 'fastgpt-test-key',
          uiChecker: async () => {
            calls++;
            return { verdict: 'has_offenders', offenders: [{ nodeId: 'n_http', title: 'HTTP', issues: ['配置无效'] }] };
          },
        });
      } catch (e) {
        caught = e as CliError;
      }
      expect(calls).toBe(3);
      expect(caught).toBeInstanceOf(CliError);
      expect((caught?.details as any)?.uiCheck?.offenders?.[0]?.nodeId).toBe('n_http');

      // 场景 5：autoUiCheck=false（批量模式）→ 空回答也不触发 uiChecker
      mode = 'empty';
      await executeAppOnce({
        client,
        accountHome: tmpHome,
        accountName: 'test',
        appId: 'app1',
        question: 'hi',
        key: 'fastgpt-test-key',
        autoUiCheck: false,
        uiChecker: async () => {
          calls++;
          return { verdict: 'has_offenders', offenders: [] };
        },
      });
      expect(calls).toBe(3);
    } finally {
      server.stop(true);
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  test('A28/A32/A35: http 默认 catchError=false、跨作用域引用拦截、孤立节点告警、ECONNRESET 识别与空回答自动拉轨迹报错', async () => {
    // 1. http 节点默认 catchError: false，显式传 true 才开启
    const httpBuilt = buildFromDsl({
      nodes: [
        { id: 'n_h1', type: 'http', url: 'https://example.com' },
        { id: 'n_h2', type: 'http', url: 'https://example.com', catchError: true },
      ],
      edges: [],
    });
    expect((httpBuilt.nodes[0] as any).catchError).toBe(false);
    expect((httpBuilt.nodes[1] as any).catchError).toBe(true);

    // 2. 复现 loop复测 误配置：外层 n_answer 跨作用域引用容器内部 n_echo.out 且漏连入边
    const badScope = buildFromDsl({
      nodes: [
        { id: 'n_start', type: 'start' },
        { id: 'n_mk', type: 'code', code: 'function main(){ return { items: ["a"] }; }', outputs: [{ key: 'items', valueType: 'arrayAny' }] },
        { id: 'n_loop', type: 'loopRun', loopInputArray: 'n_mk:items' },
        { id: 'n_ls', type: 'loopRunStart', parent: 'n_loop' },
        { id: 'n_echo', type: 'code', parent: 'n_loop', inputs: { item: 'n_ls:currentItem' }, code: 'function main({item}){ return { out: item }; }', outputs: [{ key: 'out', valueType: 'string' }] },
        { id: 'n_answer', type: 'answer', text: 'n_echo:out' },
      ],
      edges: [
        ['n_start', 'n_mk'],
        ['n_mk', 'n_loop'],
        ['n_ls', 'n_echo'],
      ],
    });
    const badRes = validateWorkflow(badScope.nodes, badScope.edges);
    expect(badRes.ok).toBe(false);
    expect(badRes.issues.some((i) => i.code === 'cross_scope_reference' && i.where === 'n_answer.text')).toBe(true);
    expect(badRes.issues.some((i) => i.code === 'unreachable_node' && i.where === 'n_answer')).toBe(true);

    // 3. A28: isTransientNetworkError 同时识别 err.code 与 err.cause.code
    expect(isTransientNetworkError(Object.assign(new Error('socket failed'), { code: 'ECONNRESET' }))).toBe(true);
    expect(isTransientNetworkError({ message: 'unknown', cause: { code: 'ECONNRESET' } })).toBe(true);
    expect(isTransientNetworkError(new Error('validation failed'))).toBe(false);

    // 4. collectFailedTraceNodes 递归提取嵌套 childrenResponses 中的错误
    const nestedErrs = collectFailedTraceNodes([
      {
        nodeId: 'n_scan',
        moduleName: '并行执行',
        errorText: 'Input array length cannot be greater than 100',
        childrenResponses: [{ nodeId: 'n_inner', moduleName: '子代码', error: 'inner boom' }],
      },
    ]);
    expect(nestedErrs.length).toBe(2);
    expect(nestedErrs[0]!.error).toContain('greater than 100');

    // 5. 空回答且未传 --trace 时，自动拉 getRecords_v2 + getResData 直接吐出 failedNodes 真因
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === '/api/v1/chat/completions') {
          return Response.json({ choices: [{ message: { content: '' } }] });
        }
        if (url.pathname === '/api/core/app/detail') {
          return Response.json({ code: 200, data: { publishedVersionId: 'v1' } });
        }
        if (url.pathname === '/api/core/chat/record/getRecords_v2') {
          return Response.json({ code: 200, data: { list: [{ obj: 'AI', dataId: 'd_err_1' }] } });
        }
        if (url.pathname === '/api/core/chat/record/getResData') {
          return Response.json({
            code: 200,
            data: [{ nodeId: 'n_scan', moduleName: '并行执行', errorText: 'Input array length cannot be greater than 100' }],
          });
        }
        return Response.json({ code: 200, data: {} });
      },
    });
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'fgpt-a35-'));
    try {
      const client = new FastGPTClient(tmpHome);
      client.saveConfig({ base: `http://127.0.0.1:${server.port}` });
      fs.writeFileSync(path.join(tmpHome, 'cookies.json'), JSON.stringify({ fastgpt_token: 'mock-tok' }));
      const r = await executeAppOnce({
        client,
        accountHome: tmpHome,
        accountName: 'test',
        appId: 'app1',
        question: 'go',
        key: 'fastgpt-test-key',
        uiChecker: async () => null,
      });
      expect(r.ok).toBe(false);
      expect(r.rootCause).toBe('node_runtime_error');
      expect(r.failedNodes?.[0]?.nodeId).toBe('n_scan');
      expect(r.logCheck?.failedCount).toBe(1);
      expect(r.logCheck?.dataId).toBe('d_err_1');
      expect(r.hint).toContain('Input array length cannot be greater than 100');
      expect(r.next_command).toContain('d_err_1');
    } finally {
      server.stop(true);
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  test('静默 log-check 全路径（HTTP 500 / 延迟落库重试 / 正常不触发 / autoLogCheck=false）与 loopEnd 无入边拦截', async () => {
    // 1. parallelRun 内 loopEnd 无入边（复现 v_http2 漏连 n_page->n_sle）必须被离线 error 拦截
    const vHttp2 = buildFromDsl({
      nodes: [
        { id: 'n_start', type: 'start' },
        { id: 'n_mk', type: 'code', code: 'function main(){ return { items: ["0"] }; }', outputs: [{ key: 'items', valueType: 'arrayAny' }] },
        { id: 'n_par', type: 'parallelRun', loopInputArray: 'n_mk:items' },
        { id: 'n_ls', type: 'loopStart', parent: 'n_par' },
        { id: 'n_page', type: 'http', parent: 'n_par', url: 'https://example.com' },
        { id: 'n_le', type: 'loopEnd', parent: 'n_par', input: 'n_page:httpRawResponse' },
      ],
      edges: [
        ['n_start', 'n_mk'],
        ['n_mk', 'n_par'],
        ['n_ls', 'n_page'],
      ],
    });
    const vRes = validateWorkflow(vHttp2.nodes, vHttp2.edges);
    expect(vRes.ok).toBe(false);
    expect(vRes.issues.some((i) => i.code === 'parallel_loop_end_unreachable')).toBe(true);

    // 2. HTTP 500 报错 + 服务端 getRecords_v2 首次为空、第二次命中（落库延迟重试）
    let recCalls = 0;
    let mode: 'ok' | 'http500' | 'empty' = 'http500';
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === '/api/v1/chat/completions') {
          if (mode === 'http500') return new Response('workflow boom', { status: 500 });
          return Response.json({ choices: [{ message: { content: mode === 'ok' ? 'ok' : '' } }] });
        }
        if (url.pathname === '/api/core/app/detail') {
          return Response.json({ code: 200, data: { publishedVersionId: 'v1' } });
        }
        if (url.pathname === '/api/core/chat/record/getRecords_v2') {
          recCalls++;
          // 模拟首次查询尚未落库，第 2 次重试成功拿到 dataId
          return Response.json({ code: 200, data: { list: recCalls === 1 ? [] : [{ obj: 'AI', dataId: 'd_retry_ok' }] } });
        }
        if (url.pathname === '/api/core/chat/record/getResData') {
          return Response.json({
            code: 200,
            data: [{ nodeId: 'n_scan', moduleName: '并行执行', moduleType: 'parallelRun', errorText: 'Input array length cannot be greater than 100' }],
          });
        }
        return Response.json({ code: 200, data: {} });
      },
    });
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'fgpt-logchk-'));
    try {
      const client = new FastGPTClient(tmpHome);
      client.saveConfig({ base: `http://127.0.0.1:${server.port}` });
      fs.writeFileSync(path.join(tmpHome, 'cookies.json'), JSON.stringify({ fastgpt_token: 'mock-tok' }));

      let caught: CliError | null = null;
      try {
        await executeAppOnce({
          client,
          accountHome: tmpHome,
          accountName: 'test',
          appId: 'app1',
          question: 'go',
          key: 'fastgpt-test-key',
          autoUiCheck: false,
        });
      } catch (e) {
        caught = e as CliError;
      }
      expect(caught).toBeInstanceOf(CliError);
      expect(recCalls).toBe(2);
      expect(caught?.message).toContain('Input array length cannot be greater than 100');
      expect((caught?.details as any)?.failedNodes?.[0]?.type).toBe('parallelRun');
      expect((caught?.details as any)?.logCheck?.dataId).toBe('d_retry_ok');

      // 3. 正常返回不触发 logChecker；autoLogCheck=false 也不触发
      let logCheckerCalls = 0;
      mode = 'ok';
      await executeAppOnce({
        client,
        accountHome: tmpHome,
        accountName: 'test',
        appId: 'app1',
        question: 'go',
        key: 'fastgpt-test-key',
        autoUiCheck: false,
        logChecker: async () => {
          logCheckerCalls++;
          return null;
        },
      });
      expect(logCheckerCalls).toBe(0);

      mode = 'empty';
      await executeAppOnce({
        client,
        accountHome: tmpHome,
        accountName: 'test',
        appId: 'app1',
        question: 'go',
        key: 'fastgpt-test-key',
        autoUiCheck: false,
        autoLogCheck: false,
        logChecker: async () => {
          logCheckerCalls++;
          return null;
        },
      });
      expect(logCheckerCalls).toBe(0);
    } finally {
      server.stop(true);
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  test('工具工作流（plugin）：pluginInput 双写与自动补齐、inferAppType 推断、pluginOutput 运行解析', async () => {
    // 1. pluginInput 构造器双写 inputs 与 outputs，inferAppType 自动识别为 plugin
    const built = buildFromDsl({
      nodes: [
        {
          id: 'n_in',
          type: 'pluginInput',
          params: [
            { key: 'a', valueType: 'number', required: true, label: '数字 A' },
            { key: 'b', valueType: 'number', required: false, label: '数字 B' },
          ],
        },
        {
          id: 'n_code',
          type: 'code',
          inputs: { a: 'n_in:a', b: 'n_in:b' },
          outputs: [{ key: 'result', valueType: 'string' }],
          code: 'async function main({ a, b }) { return { result: String(a + b) }; }',
        },
        { id: 'n_out', type: 'pluginOutput', from: 'n_code:result', valueType: 'string' },
      ],
      edges: [
        ['n_in', 'n_code'],
        ['n_code', 'n_out'],
      ],
    });
    expect(inferAppType({ nodes: built.nodes })).toBe('plugin');
    expect(inferAppType({ nodes: built.nodes }, 'advanced')).toBe('advanced');
    const pin = built.nodes.find((n) => n.nodeId === 'n_in')!;
    expect(pin.inputs.map((i) => i.key)).toEqual(['a', 'b']);
    expect(pin.outputs.map((o) => o.key)).toEqual(['a', 'b']);
    expect(pin.inputs[0]?.required).toBe(true);
    expect(pin.inputs[1]?.required).toBe(false);

    const v = validateWorkflow(built.nodes, built.edges);
    expect(v.ok).toBe(true);

    // 2. 手写原生 pluginInput 漏写 inputs 侧时自动双向补齐
    const legacyPin: FlowNode = {
      nodeId: 'n_in',
      name: '输入',
      flowNodeType: 'pluginInput',
      position: { x: 0, y: 0 },
      inputs: [],
      outputs: [{ id: 'query', key: 'query', valueType: 'string', type: 'static', label: '检索词' }],
    };
    const vFix = validateWorkflow([legacyPin], []);
    expect(vFix.ok).toBe(true);
    expect(vFix.nodes[0]?.inputs.map((i) => i.key)).toEqual(['query']);
    expect(vFix.autoFixed.some((f) => f.where === 'n_in.inputs[query]')).toBe(true);

    // 3. extractPluginOutput 与 executeAppOnce(expectPlugin: true) 识别工具工作流返回值
    expect(
      extractPluginOutput([
        { moduleType: 'pluginInput', nodeId: 'n_in' },
        { moduleType: 'pluginOutput', nodeId: 'n_out', pluginOutput: { result: 'PROD=42' } },
      ]),
    ).toEqual({ result: 'PROD=42' });

    let capturedDetailFlag = false;
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === '/api/v1/chat/completions') {
          const body = (await req.json()) as { detail?: boolean };
          capturedDetailFlag = Boolean(body.detail);
          return Response.json({
            choices: [{ message: { content: '' } }],
            responseData: [
              { moduleType: 'pluginInput', nodeId: 'n_in' },
              { moduleType: 'pluginOutput', nodeId: 'n_out', pluginOutput: { result: 'PROD=42' } },
            ],
          });
        }
        return Response.json({ code: 200, data: {} });
      },
    });
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'fgpt-plugin-run-'));
    try {
      const client = new FastGPTClient(tmpHome);
      client.saveConfig({ base: `http://127.0.0.1:${server.port}` });
      const res = await executeAppOnce({
        client,
        accountHome: tmpHome,
        accountName: 'test',
        appId: 'plugin1',
        question: '',
        variables: { a: 7, b: 6 },
        key: 'fastgpt-test-key',
        expectPlugin: true,
        autoUiCheck: false,
        autoLogCheck: false,
      });
      expect(capturedDetailFlag).toBe(true);
      expect(res.ok).toBe(true);
      expect(res.answer).toBe('PROD=42');
      expect(res.pluginOutput).toEqual({ result: 'PROD=42' });
      expect(res.responseData).toBeUndefined();
    } finally {
      server.stop(true);
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  test('工具调用挂载（toolCall + pluginModule + toolParams + selectedTools）：4.18 契约对齐与错边拦截', () => {
    // 1. edge('selectedTools') 输出精确无前缀 handle
    expect(edge('n_tc', 'n_plug', 'selectedTools')).toEqual({
      source: 'n_tc',
      target: 'n_plug',
      sourceHandle: 'selectedTools',
      targetHandle: 'selectedTools',
    });

    // 2. 标准 toolCall + pluginModule + toolParams 组合零报错通过，且关键 4.18 字段齐全
    const valid = buildFromDsl({
      nodes: [
        { id: 'n_start', type: 'start' },
        { id: 'n_tc', type: 'toolCall', modelId: '6af1702ed213b52401c0515e', userChatInput: 'n_start:userChatInput' },
        {
          id: 'n_plug',
          type: 'pluginModule',
          name: 'calc_prod',
          intro: '计算乘积',
          appId: '6b07adf28256625d557850b5',
          params: [{ key: 'a', valueType: 'number', required: true, desc: '数字 A' }],
          outputs: [{ key: 'result', valueType: 'string', label: '结果' }],
        },
        {
          id: 'n_tp',
          type: 'toolParams',
          params: [{ key: 'city', valueType: 'string', required: true, desc: '城市' }],
        },
        { id: 'n_ans', type: 'answer', text: '{{$n_tc.answerText$}}' },
      ],
      edges: [
        ['n_start', 'n_tc'],
        ['n_tc', 'n_plug', 'selectedTools'],
        ['n_tc', 'n_tp', 'selectedTools'],
        ['n_tc', 'n_ans'],
      ],
    });
    const tcNode = valid.nodes.find((n) => n.nodeId === 'n_tc')!;
    expect(tcNode.version).toBe('4.9.2');
    expect(tcNode.inputs.some((i) => i.key === 'history')).toBe(true);
    expect(tcNode.outputs.some((o) => o.key === 'system_error_text')).toBe(true);

    const plugNode = valid.nodes.find((n) => n.nodeId === 'n_plug')!;
    expect(plugNode.pluginId).toBe('6b07adf28256625d557850b5');
    expect(plugNode.isLatestVersion).toBe(true);
    expect(plugNode.inputs[0]?.key).toBe('system_forbid_stream');
    expect(plugNode.inputs[1]?.selectedType).toBe('agentGenerated');
    expect(plugNode.inputs[1]?.renderTypeList).toEqual(['agentGenerated', 'input', 'reference']);
    expect(plugNode.outputs.map((o) => o.key)).toEqual(['result', 'system_error_text']);

    const stripped = stripUiNoise(valid.nodes);
    expect(stripped.find((n) => n.nodeId === 'n_plug')?.pluginId).toBe('6b07adf28256625d557850b5');

    const vOk = validateWorkflow(valid.nodes, valid.edges);
    expect(vOk.ok).toBe(true);
    expect(vOk.issues.some((i) => i.code === 'can_edit_constant')).toBe(false);

    // 3. tools 错用普通边连接 pluginModule → 强拦截 tool_edge_wrong_handle
    const badWrongHandle = validateWorkflow(valid.nodes, [
      edge('n_start', 'n_tc'),
      edge('n_tc', 'n_plug'),
      edge('n_tc', 'n_ans'),
    ]);
    expect(badWrongHandle.ok).toBe(false);
    expect(badWrongHandle.issues.some((i) => i.code === 'tool_edge_wrong_handle')).toBe(true);

    // 4. 带前缀的错 handle（旧版 bug 形状）→ 强拦截 tool_edge_invalid_handle
    const badPrefixed = validateWorkflow(valid.nodes, [
      edge('n_start', 'n_tc'),
      { source: 'n_tc', target: 'n_plug', sourceHandle: 'n_tc-source-selectedTools', targetHandle: 'n_plug-target-left' },
      edge('n_tc', 'n_ans'),
    ]);
    expect(badPrefixed.ok).toBe(false);
    expect(badPrefixed.issues.some((i) => i.code === 'tool_edge_invalid_handle')).toBe(true);

    // 5. 非 tools 节点发 selectedTools 或指向入口节点 → 强拦截
    const badSrcTgt = validateWorkflow(valid.nodes, [
      edge('n_start', 'n_tc'),
      { source: 'n_start', target: 'n_plug', sourceHandle: 'selectedTools', targetHandle: 'selectedTools' },
      { source: 'n_tc', target: 'n_start', sourceHandle: 'selectedTools', targetHandle: 'selectedTools' },
    ]);
    expect(badSrcTgt.issues.some((i) => i.code === 'tool_edge_invalid_source')).toBe(true);
    expect(badSrcTgt.issues.some((i) => i.code === 'tool_edge_invalid_target')).toBe(true);

    // 6. 普通工作流直接调用 pluginModule（不经过 tools，显式传引用参数）→ 合法放行
    const directPlug = buildFromDsl({
      nodes: [
        { id: 'n_start', type: 'start' },
        {
          id: 'n_plug',
          type: 'pluginModule',
          appId: '6b07adf28256625d557850b5',
          params: [{ key: 'query', valueType: 'string', value: 'n_start:userChatInput' }],
        },
        { id: 'n_ans', type: 'answer', text: '{{$n_plug.result$}}' },
      ],
      edges: [
        ['n_start', 'n_plug'],
        ['n_plug', 'n_ans'],
      ],
    });
    expect(directPlug.nodes[1]?.inputs[1]?.selectedType).toBe('reference');
    expect(validateWorkflow(directPlug.nodes, directPlug.edges).ok).toBe(true);
  });

  test('MCP / HTTP 工具集基础设施：引用解析、headerSecret、OpenAPI 解析、预览水合与创建更新闭环', async () => {
    // 1. parseToolRef 支持 4 种写法
    const id24 = '6ac9bdb6b7a0d752ba65beec';
    expect(parseToolRef(id24)).toEqual({ raw: id24, appId: id24 });
    expect(parseToolRef(`${id24}/maps_weather`)).toEqual({ raw: `${id24}/maps_weather`, appId: id24, toolName: 'maps_weather' });
    expect(parseToolRef(`mcp-${id24}/maps_weather`)).toEqual({
      raw: `mcp-${id24}/maps_weather`,
      prefix: 'mcp',
      appId: id24,
      toolName: 'maps_weather',
    });
    expect(parseToolRef(`http-${id24}/calc_mul`)).toEqual({
      raw: `http-${id24}/calc_mul`,
      prefix: 'http',
      appId: id24,
      toolName: 'calc_mul',
    });

    // 2. parseHeaderSecretFlags 对齐 FastGPT 4.18 store 格式
    expect(parseHeaderSecretFlags(['Authorization=Bearer tok123'])).toEqual({
      Bearer: { value: 'tok123', secret: '' },
    });
    expect(parseHeaderSecretFlags(['X-API-Key=k999'])).toEqual({
      'X-API-Key': { value: 'k999', secret: '' },
    });

    // 3. buildHttpToolItem + parseOpenApiToHttpTools
    const item = buildHttpToolItem({
      name: 'calc_mul',
      desc: '两数相乘',
      method: 'POST',
      path: '/calc',
      params: [
        { key: 'a', valueType: 'number', required: true, desc: '数字A' },
        { key: 'b', valueType: 'number', required: false, desc: '数字B' },
      ],
    });
    expect(item.method).toBe('post');
    expect((item.inputSchema as any).required).toEqual(['a']);
    expect((item.inputSchema as any).properties.a['x-tool-description']).toBe('数字A');

    const parsedOpenApi = parseOpenApiToHttpTools({
      openapi: '3.0.0',
      servers: [{ url: 'https://api.example.com/' }],
      paths: {
        '/orders/{id}': {
          post: {
            operationId: 'updateOrder',
            summary: '更新订单',
            parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' }, description: '订单号' }],
            requestBody: {
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    required: ['status'],
                    properties: { status: { type: 'string', description: '状态' } },
                  },
                },
              },
            },
          },
        },
      },
    });
    expect(parsedOpenApi.baseUrl).toBe('https://api.example.com');
    expect(parsedOpenApi.toolList).toHaveLength(1);
    expect(parsedOpenApi.toolList[0]?.name).toBe('updateOrder');
    expect((parsedOpenApi.toolList[0]?.inputSchema as any).required).toEqual(['id', 'status']);

    // 4. extractToolSetMeta 识别 MCP / HTTP / 工作流三类
    const mcpMeta = extractToolSetMeta({
      _id: id24,
      name: '高德地图',
      type: 'toolSet',
      modules: [
        {
          nodeId: 'n1',
          name: '高德地图',
          flowNodeType: 'toolSet',
          position: { x: 0, y: 0 },
          inputs: [],
          outputs: [],
          toolConfig: {
            mcpToolSet: {
              url: 'https://mcp.example.com/mcp',
              toolList: [{ name: 'maps_weather', description: '查天气', inputSchema: { type: 'object', required: ['city'], properties: {} } }],
            },
          },
        },
      ],
    });
    expect(mcpMeta.kind).toBe('mcp');
    expect(mcpMeta.tools?.[0]?.toolId).toBe(`mcp-${id24}/maps_weather`);
    expect(mcpMeta.tools?.[0]?.required).toEqual(['city']);

    // 5. hydrateToolNodeFromPreview 自动水合 toolConfig/inputs/outputs，且不破坏用户自定义 nodeId/name
    const bareTool = buildFromDsl({
      nodes: [{ id: 'my_tool', type: 'tool', name: '天气查询', appId: `mcp-${id24}/maps_weather` }],
      edges: [],
    }).nodes[0]!;
    const hydrated = hydrateToolNodeFromPreview(bareTool, {
      id: 'random_preview_id',
      flowNodeType: 'tool',
      avatar: 'core/app/type/mcpToolsFill',
      toolConfig: { mcpTool: { toolId: `mcp-${id24}/maps_weather` } },
      inputs: [{ key: 'city', valueType: 'string', selectedType: 'agentGenerated', required: true }],
      outputs: [{ id: 'system_rawResponse', key: 'system_rawResponse', valueType: 'any', type: 'static' }],
    });
    expect(hydrated.node.nodeId).toBe('my_tool');
    expect(hydrated.node.name).toBe('天气查询');
    expect((hydrated.node as any).id).toBeUndefined();
    expect((hydrated.node as any).toolConfig?.mcpTool?.toolId).toBe(`mcp-${id24}/maps_weather`);
    expect(hydrated.node.inputs.map((i) => i.key)).toEqual(['city']);
    expect(hydrated.node.outputs.map((o) => o.key)).toEqual(['system_rawResponse']);

    // 6. validateToolTestParams 缺必填入参精准报错
    expect(() => validateToolTestParams('maps_weather', ['city'], {})).toThrow(CliError);
    expect(() => validateToolTestParams('maps_weather', ['city'], { city: '苏州' })).not.toThrow();

    // 7. upsertMcpToolSet + upsertHttpToolSet 真实 API 编排闭环测试
    const calls: string[] = [];
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        calls.push(`${req.method} ${url.pathname}`);
        if (url.pathname === '/api/core/app/mcpTools/getTools') {
          return Response.json({
            code: 200,
            data: [{ name: 'calc_sum', description: '求和', inputSchema: { type: 'object', required: ['x'], properties: {} } }],
          });
        }
        if (url.pathname === '/api/core/app/mcpTools/create') {
          return Response.json({ code: 200, data: '6b1668000000000000000001' });
        }
        if (url.pathname === '/api/core/app/httpTools/create') {
          return Response.json({ code: 200, data: '6b1668000000000000000002' });
        }
        if (url.pathname === '/api/core/app/httpTools/update') {
          return Response.json({ code: 200, data: null });
        }
        return Response.json({ code: 200, data: {} });
      },
    });
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'fgpt-tools-mock-'));
    try {
      const client = new FastGPTClient(tmpHome);
      client.saveConfig({ base: `http://127.0.0.1:${server.port}` });
      fs.writeFileSync(path.join(tmpHome, 'cookies.json'), JSON.stringify({ fastgpt_token: 'mock' }));

      const rMcp = await upsertMcpToolSet(client, { name: 'mock-mcp', url: 'https://mcp.local/mcp' });
      expect(rMcp.action).toBe('created');
      expect(rMcp.appId).toBe('6b1668000000000000000001');
      expect(rMcp.tools[0]?.toolId).toBe('mcp-6b1668000000000000000001/calc_sum');

      const rHttp = await upsertHttpToolSet(client, {
        name: 'mock-http',
        baseUrl: 'https://api.local',
        singleTool: { name: 'calc', path: '/calc', method: 'get', params: [{ key: 'a', valueType: 'number' }] },
      });
      expect(rHttp.action).toBe('created');
      expect(rHttp.appId).toBe('6b1668000000000000000002');
      expect(rHttp.tools[0]?.toolId).toBe('http-6b1668000000000000000002/calc');
      expect(calls).toEqual([
        'POST /api/core/app/mcpTools/getTools',
        'POST /api/core/app/mcpTools/create',
        'POST /api/core/app/httpTools/create',
        'PUT /api/core/app/httpTools/update',
      ]);
    } finally {
      server.stop(true);
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  test('A37: globalVariable 展开 outputs、合入 chatConfig.variables 并自动重写下游引用为 VARIABLE_NODE_ID', () => {
    const built = buildFromDsl({
      nodes: [
        { id: 'n_start', type: 'start' },
        {
          id: 'n_vars',
          type: 'globalVariable',
          variables: [
            { key: 'kbId', label: '知识库ID', valueType: 'string', defaultValue: 'kb_default' },
            { key: 'docLimit', label: '文档上限', valueType: 'number', defaultValue: 5 },
          ],
        },
        {
          id: 'n_code',
          type: 'code',
          inputs: { kb: 'n_vars:kbId', lim: 'n_vars:docLimit' },
          code: 'function main({kb, lim}){ return { out: kb + ":" + lim }; }',
          outputs: [{ key: 'out', valueType: 'string' }],
        },
        {
          id: 'n_ans',
          type: 'answer',
          text: '变量值={{$n_vars.kbId$}}，结果={{$n_code.out$}}',
        },
      ],
      edges: [
        ['n_start', 'n_code'],
        ['n_code', 'n_ans'],
      ],
    });

    // 1. globalVariable 节点 outputs 必须完整展开且每项含 id = key
    const gvNode = built.nodes.find((n) => n.nodeId === 'n_vars')!;
    expect(gvNode.flowNodeType).toBe('globalVariable');
    expect(gvNode.outputs.map((o) => ({ id: o.id, key: o.key, valueType: o.valueType }))).toEqual([
      { id: 'kbId', key: 'kbId', valueType: 'string' },
      { id: 'docLimit', key: 'docLimit', valueType: 'number' },
    ]);

    // 2. 自动合入 chatConfig.variables 并置 hasChatConfig = true
    expect(built.hasChatConfig).toBe(true);
    const vars = built.chatConfig.variables as Array<Record<string, unknown>>;
    expect(vars.map((v) => v.key)).toEqual(['kbId', 'docLimit']);
    expect(vars[0]?.defaultValue).toBe('kb_default');
    expect(vars[1]?.defaultValue).toBe(5);

    // 3. 下游数组引用与模板占位符均自动重写为 FastGPT 4.18 真实识别的 VARIABLE_NODE_ID
    const codeNode = built.nodes.find((n) => n.nodeId === 'n_code')!;
    const kbInp = codeNode.inputs.find((i) => i.key === 'kb')!;
    const limInp = codeNode.inputs.find((i) => i.key === 'lim')!;
    expect(kbInp.value).toEqual(['VARIABLE_NODE_ID', 'kbId']);
    expect(limInp.value).toEqual(['VARIABLE_NODE_ID', 'docLimit']);

    const ansNode = built.nodes.find((n) => n.nodeId === 'n_ans')!;
    const textInp = ansNode.inputs.find((i) => i.key === 'text')!;
    expect(textInp.value).toBe('变量值={{$VARIABLE_NODE_ID.kbId$}}，结果={{$n_code.out$}}');

    // 4. validateWorkflow 通过且将 code 节点 any 类型自动对齐为变量声明类型（string / number），不误报 unreachable_node
    const res = validateWorkflow(built.nodes, built.edges, { chatConfig: built.chatConfig });
    expect(res.ok).toBe(true);
    expect(res.errors).toHaveLength(0);
    expect(res.issues.some((i) => i.code === 'unreachable_node' && i.where === 'n_vars')).toBe(false);
    const checkedCode = res.nodes.find((n) => n.nodeId === 'n_code')!;
    expect(checkedCode.inputs.find((i) => i.key === 'kb')?.valueType).toBe('string');
    expect(checkedCode.inputs.find((i) => i.key === 'lim')?.valueType).toBe('number');

    // 5. 引用未声明全局变量触发 variable_not_declared warning，内置系统变量 cTime 放行
    const warnWf = buildFromDsl({
      nodes: [
        { id: 'n_start', type: 'start' },
        { id: 'n_vars', type: 'globalVariable', variables: [{ key: 'kbId', valueType: 'string' }] },
        {
          id: 'n_c',
          type: 'code',
          inputs: { ghost: 'VARIABLE_NODE_ID:missingKey', now: 'VARIABLE_NODE_ID:cTime' },
          code: 'function main(){ return {}; }',
        },
      ],
      edges: [['n_start', 'n_c']],
    });
    const warnRes = validateWorkflow(warnWf.nodes, warnWf.edges, { chatConfig: warnWf.chatConfig });
    expect(warnRes.ok).toBe(true);
    expect(warnRes.issues.some((i) => i.code === 'variable_not_declared' && i.where === 'n_c.ghost')).toBe(true);
    expect(warnRes.issues.some((i) => i.code === 'variable_not_declared' && i.where === 'n_c.now')).toBe(false);
  });

  test('A38–A41: 文件夹路径解析、普通/工具类型防呆、防自嵌套成环、批量 ID 收集、BFS 遍历与 CLI 契约', async () => {
    expect(FOLDER_DEFAULT_AVATAR).toBe('/imgs/files/folder.svg');

    // 1. 路径规范化
    expect(normalizeFolderPathInput('/')).toBe('/');
    expect(normalizeFolderPathInput('  root  ')).toBe('/');
    expect(normalizeFolderPathInput('/生产使用//子目录/')).toBe('生产使用/子目录');

    // 2. 应用/工具文件夹类型匹配防呆
    expect(requiredAppFolderType('advanced')).toBe('folder');
    expect(requiredAppFolderType('folder')).toBe('folder');
    expect(requiredAppFolderType('plugin')).toBe('toolFolder');
    expect(requiredAppFolderType('toolSet')).toBe('toolFolder');
    expect(requiredAppFolderType('httpToolSet')).toBe('toolFolder');
    expect(requiredAppFolderType('toolFolder')).toBe('toolFolder');

    const appDir = { id: '6b1600000000000000000001', path: '生产使用', type: 'folder' as const };
    const toolDir = { id: '6b1600000000000000000002', path: '生产使用-工具', type: 'toolFolder' as const };
    const rootDir = { id: null, path: '/', type: null };

    expect(() => assertAppFolderCompatibility('advanced', appDir, '合同助手')).not.toThrow();
    expect(() => assertAppFolderCompatibility('plugin', toolDir, '算价工具')).not.toThrow();
    expect(() => assertAppFolderCompatibility('plugin', rootDir)).not.toThrow();
    expect(() => assertAppFolderCompatibility('plugin', appDir, '算价工具')).toThrow(CliError);
    expect(() => assertAppFolderCompatibility('advanced', toolDir, '合同助手')).toThrow(CliError);
    expect(() => assertAppFolderCompatibility('folder', toolDir, '子目录')).toThrow(CliError);

    // 3. 防自嵌套成环
    const byId = new Map([
      ['f1', { id: 'f1', parentId: null, path: 'A' }],
      ['f2', { id: 'f2', parentId: 'f1', path: 'A/B' }],
      ['f3', { id: 'f3', parentId: 'f2', path: 'A/B/C' }],
      ['f4', { id: 'f4', parentId: null, path: 'D' }],
    ]);
    expect(() => assertNoFolderCycle('f1', 'f1', byId)).toThrow(CliError);
    expect(() => assertNoFolderCycle('f1', 'f3', byId)).toThrow(CliError);
    expect(() => assertNoFolderCycle('f1', 'f4', byId)).not.toThrow();
    expect(() => assertNoFolderCycle('f1', null, byId)).not.toThrow();

    // 4. 路径匹配（根目录 / ID / 精确路径 / 唯一短名 / 重名歧义报错 / 不存在报错）
    const folders = [
      { id: '6b1600000000000000000001', name: '生产使用', type: 'folder', path: '生产使用' },
      { id: '6b1600000000000000000002', name: '归档', type: 'folder', path: '生产使用/归档' },
      { id: '6b1600000000000000000003', name: '测试使用', type: 'folder', path: '测试使用' },
      { id: '6b1600000000000000000004', name: '归档', type: 'folder', path: '测试使用/归档' },
      { id: '6b1600000000000000000005', name: '生产使用-工具', type: 'toolFolder', path: '生产使用-工具' },
    ];
    expect(matchFolderByIdOrPath(folders, '/', '应用', 'fastgpt wf ls')).toEqual({ id: null, path: '/', type: null });
    expect(matchFolderByIdOrPath(folders, '6b1600000000000000000005', '应用', 'fastgpt wf ls').type).toBe('toolFolder');
    expect(matchFolderByIdOrPath(folders, '生产使用/归档', '应用', 'fastgpt wf ls').id).toBe('6b1600000000000000000002');
    expect(matchFolderByIdOrPath(folders, '生产使用', '应用', 'fastgpt wf ls').id).toBe('6b1600000000000000000001');
    expect(() => matchFolderByIdOrPath(folders, '归档', '应用', 'fastgpt wf ls')).toThrow(CliError);
    expect(() => matchFolderByIdOrPath(folders, '不存在目录', '应用', 'fastgpt wf ls')).toThrow(CliError);

    // 5. collectTargetIds（单条 + 逗号列表 + 文件去重去注释）
    const tmpIdsFile = path.join(os.tmpdir(), `fgpt-ids-${Date.now()}.txt`);
    fs.writeFileSync(tmpIdsFile, '# comment\nid2\n\nid3\n');
    try {
      expect(collectTargetIds({ single: 'id1', ids: 'id2, id4', idsFile: tmpIdsFile })).toEqual(['id1', 'id2', 'id4', 'id3']);
    } finally {
      fs.rmSync(tmpIdsFile, { force: true });
    }

    // 6. BFS 遍历应用与知识库目录树
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        const body = (await req.json().catch(() => ({}))) as { parentId?: string | null };
        if (url.pathname === '/api/core/app/listV2') {
          if (!body.parentId) {
            return Response.json({
              code: 200,
              data: {
                list: [
                  { _id: 'dir1', name: '生产使用', type: 'folder', parentId: null },
                  { _id: 'appRoot', name: '根应用', type: 'advanced', parentId: null },
                ],
                total: 2,
              },
            });
          }
          if (body.parentId === 'dir1') {
            return Response.json({
              code: 200,
              data: { list: [{ _id: 'appChild', name: '合同助手', type: 'advanced', parentId: 'dir1' }], total: 1 },
            });
          }
          return Response.json({ code: 200, data: { list: [], total: 0 } });
        }
        if (url.pathname === '/api/core/dataset/list') {
          if (!body.parentId) {
            return Response.json({ code: 200, data: [{ _id: 'kdir1', name: '制度目录', type: 'folder', parentId: null }] });
          }
          if (body.parentId === 'kdir1') {
            return Response.json({ code: 200, data: [{ _id: 'kb1', name: '法务库', type: 'dataset', parentId: 'kdir1' }] });
          }
          return Response.json({ code: 200, data: [] });
        }
        return Response.json({ code: 200, data: {} });
      },
    });
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'fgpt-folder-bfs-'));
    try {
      const client = new FastGPTClient(tmpHome);
      client.saveConfig({ base: `http://127.0.0.1:${server.port}` });
      fs.writeFileSync(path.join(tmpHome, 'cookies.json'), JSON.stringify({ fastgpt_token: 'mock' }));

      const apps = await listAllAppsWithPaths(client);
      expect(apps.map((a) => `${a.type}:${a.path}`)).toEqual(['folder:生产使用', 'advanced:根应用', 'advanced:生产使用/合同助手']);

      const kbs = await listAllDatasetsWithPaths(client);
      expect(kbs.map((k) => `${k.type}:${k.path}`)).toEqual(['folder:制度目录', 'dataset:制度目录/法务库']);
    } finally {
      server.stop(true);
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }

    // 7. CLI 自省契约：wf mkdir / wf mv / kb mkdir / kb mv + wf push --parent 均已注册
    for (const cmd of ['wf mkdir', 'wf mv', 'kb mkdir', 'kb mv', 'wf push']) {
      const proc = Bun.spawnSync(['bun', 'src/index.ts', 'describe', ...cmd.split(' ')], { stdout: 'pipe', stderr: 'pipe' });
      expect(proc.exitCode).toBe(0);
      const parsed = JSON.parse(proc.stdout.toString());
      expect(parsed.name).toBe(cmd);
      if (cmd === 'wf push') {
        expect(parsed.flags.some((f: any) => f.flag === '--parent')).toBe(true);
        expect(parsed.flags.some((f: any) => f.flag === '--parent-folder')).toBe(true);
      }
      if (cmd === 'wf mv' || cmd === 'kb mv') {
        expect(parsed.flags.some((f: any) => f.flag === '--to')).toBe(true);
        expect(parsed.flags.some((f: any) => f.flag === '--ids')).toBe(true);
      }
    }
  });
});

describe('2026-12-09/10 新上报问题回归测试 (A42–A56)', () => {
  const runCli = async (args: string[], env: Record<string, string> = {}) => {
    const proc = Bun.spawn(['bun', 'src/index.ts', ...args], {
      stdout: 'pipe',
      stderr: 'pipe',
      env: { ...process.env, FASTGPT_ACCOUNT: '', FASTGPT_BASE: '', ...env },
    });
    const [stdoutRaw, stderrRaw, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    const stdout = stdoutRaw.trim();
    return {
      exitCode,
      stdout,
      stderr: stderrRaw.trim(),
      json: stdout ? JSON.parse(stdout) : null,
    };
  };

  test('A42/A44/A45/A47: kb tag create --dry-run 不写库、--options 自动补 update、update/rm 完整闭环与 kb get summary 修正', async () => {
    expect(parseTagOptionsList('群聊, 单聊, 群聊')).toEqual(['群聊', '单聊']);
    expect(parseTagOptionsList('["A","B","A"]')).toEqual(['A', 'B']);
    expect(parseTagOptionsList('')).toEqual([]);
    expect(parseTagOptionsList(undefined)).toBeUndefined();

    const calls: Array<{ method: string; path: string; query: string; body?: any }> = [];
    const tags: Array<{ _id: string; tag: string; tagType: string; options: string[] }> = [];

    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        const body = req.method === 'POST' || req.method === 'PUT' ? await req.json().catch(() => ({})) : undefined;
        calls.push({ method: req.method, path: url.pathname, query: url.search, body });

        if (url.pathname === '/api/proApi/core/dataset/tag/getAllTags') {
          return Response.json({ code: 200, data: { list: tags } });
        }
        if (url.pathname === '/api/proApi/core/dataset/tag/create') {
          const id = `tag_${tags.length + 1}`;
          // 模拟真实服务端忽略 create 时的 options
          tags.push({ _id: id, tag: body.tag, tagType: body.tagType, options: [] });
          return Response.json({ code: 200, data: id });
        }
        if (url.pathname === '/api/proApi/core/dataset/tag/update') {
          const hit = tags.find((t) => t._id === body.tagId);
          if (!hit) return Response.json({ code: 500, message: 'not found' });
          if (typeof body.tag !== 'string' || !body.tag) {
            return Response.json({ code: 500, message: 'zodError: expected string at tag' });
          }
          hit.tag = body.tag;
          if (Array.isArray(body.options)) hit.options = body.options;
          return Response.json({ code: 200, data: null });
        }
        if (url.pathname === '/api/proApi/core/dataset/tag/delete') {
          const id = url.searchParams.get('id');
          const idx = tags.findIndex((t) => t._id === id);
          if (idx >= 0) tags.splice(idx, 1);
          return Response.json({ code: 200, data: null });
        }
        return Response.json({ code: 200, data: {} });
      },
    });

    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'fgpt-a42-'));
    try {
      const client = new FastGPTClient(tmpHome);
      client.saveConfig({ base: `http://127.0.0.1:${server.port}` });
      fs.writeFileSync(path.join(tmpHome, 'cookies.json'), JSON.stringify({ fastgpt_token: 'mock' }));
      const env = { FASTGPT_HOME: tmpHome };

      // A42: --dry-run 绝不写库
      const dryCreate = await runCli(
        ['kb', 'tag', 'create', 'kb_1', '--tag', '__dryrun_test', '--type', 'array', '--options', '甲,乙', '--dry-run'],
        env,
      );
      expect(dryCreate.exitCode).toBe(0);
      expect(dryCreate.json.dryRun).toBe(true);
      expect(dryCreate.json.request.path).toBe('/api/proApi/core/dataset/tag/create');
      expect(dryCreate.json.followUpUpdate.body.options).toEqual(['甲', '乙']);
      expect(calls.length).toBe(0);
      expect(tags.length).toBe(0);

      // A45: create --options 自动先 create 再追发 update 补齐 options
      const created = await runCli(
        ['kb', 'tag', 'create', 'kb_1', '--tag', '会话类型', '--type', 'array', '--options', '群聊,单聊,本地文件'],
        env,
      );
      expect(created.exitCode).toBe(0);
      expect(created.json.tagId).toBe('tag_1');
      expect(created.json.options).toEqual(['群聊', '单聊', '本地文件']);
      expect(tags[0]?.options).toEqual(['群聊', '单聊', '本地文件']);

      // A44: update 只改 --options 时自动带回原维度名 tag，防止服务端 zod 报错
      const updatedOpts = await runCli(['kb', 'tag', 'update', 'kb_1', '--tag', '会话类型', '--options', '群聊,单聊'], env);
      expect(updatedOpts.exitCode).toBe(0);
      expect(updatedOpts.json.tag).toBe('会话类型');
      expect(updatedOpts.json.options).toEqual(['群聊', '单聊']);

      // A44: update 改名 + --dry-run 不写库
      const dryUpdate = await runCli(['kb', 'tag', 'update', 'kb_1', '--tag', '会话类型', '--rename', '来源类型', '--dry-run'], env);
      expect(dryUpdate.exitCode).toBe(0);
      expect(dryUpdate.json.dryRun).toBe(true);
      expect(tags[0]?.tag).toBe('会话类型');

      const renamed = await runCli(['kb', 'tag', 'update', 'kb_1', '--tag', '会话类型', '--rename', '来源类型'], env);
      expect(renamed.exitCode).toBe(0);
      expect(renamed.json.tag).toBe('来源类型');

      // A44: rm 默认 dryRun 防误删，加 --confirm 用 query 参数 datasetId + id 删除
      const dryRm = await runCli(['kb', 'tag', 'rm', 'kb_1', '--tag', '来源类型'], env);
      expect(dryRm.exitCode).toBe(0);
      expect(dryRm.json.dryRun).toBe(true);
      expect(tags.length).toBe(1);

      const realRm = await runCli(['kb', 'tag', 'rm', 'kb_1', '--tag', '来源类型', '--confirm'], env);
      expect(realRm.exitCode).toBe(0);
      expect(realRm.json.deletedTag.tagId).toBe('tag_1');
      expect(tags.length).toBe(0);
      const delCall = calls.find((c) => c.method === 'DELETE');
      expect(delCall?.query).toContain('datasetId=kb_1');
      expect(delCall?.query).toContain('id=tag_1');

      // A47: kb get summary 不再虚报“分块设置”
      const descKbGet = await runCli(['describe', 'kb', 'get'], env);
      expect(descKbGet.exitCode).toBe(0);
      expect(descKbGet.json.summary).not.toContain('分块设置');
    } finally {
      server.stop(true);
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  test('A43: status 默认轻量校验 tokenLogin，精准识别 valid / expired / offline', async () => {
    let mode: 'valid' | 'expired' = 'valid';
    let hits = 0;
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === '/api/support/user/account/tokenLogin') {
          hits++;
          if (mode === 'expired') {
            return Response.json({ code: 401, statusText: 'unAuthorization', message: '未登录或登录已失效' });
          }
          return Response.json({ code: 200, data: { _id: 'u_1', username: 'tester' } });
        }
        return Response.json({ code: 200, data: {} });
      },
    });
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'fgpt-a43-'));
    try {
      const client = new FastGPTClient(tmpHome);
      client.saveConfig({ base: `http://127.0.0.1:${server.port}` });
      fs.writeFileSync(path.join(tmpHome, 'cookies.json'), JSON.stringify({ fastgpt_token: 'tok' }));
      const env = { FASTGPT_HOME: tmpHome };

      const okRes = await runCli(['status'], env);
      expect(okRes.exitCode).toBe(0);
      expect(okRes.json.service.loginState).toBe('valid');
      expect(okRes.json.service.loggedIn).toBe(true);
      expect(okRes.json.why).toBe('环境已就绪');

      mode = 'expired';
      const expRes = await runCli(['status'], env);
      expect(expRes.exitCode).toBe(0);
      expect(expRes.json.service.loginState).toBe('expired');
      expect(expRes.json.service.loggedIn).toBe(false);
      expect(expRes.json.why).toContain('失效');

      const hitsBeforeOffline = hits;
      const offRes = await runCli(['status', '--offline'], env);
      expect(offRes.exitCode).toBe(0);
      expect(offRes.json.service.loginState).toBe('unchecked');
      expect(hits).toBe(hitsBeforeOffline);
    } finally {
      server.stop(true);
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  test('A46: run logs --final-only 剔除重试后成功记录，并递归采集插件子链路错误与 run trace 同口径', async () => {
    expect(classifyLogOutcome({ answerText: '正常完成', errorCount: 1, failedNodeCount: 0, finalOnly: true })).toBe('ok');
    expect(classifyLogOutcome({ answerText: '残缺', errorCount: 1, failedNodeCount: 1, finalOnly: true })).toBe('partial_with_error');
    expect(classifyLogOutcome({ answerText: '', errorCount: 0, failedNodeCount: 0, finalOnly: true })).toBe('empty_failed');

    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === '/api/core/app/logs/list') {
          return Response.json({
            code: 200,
            data: {
              total: 3,
              list: [
                { chatId: 'c_recovered', title: '重试后成功', source: 'api', errorCount: 1, updateTime: '2026-12-10' },
                { chatId: 'c_child_err', title: '插件子链路报错', source: 'api', errorCount: 1, updateTime: '2026-12-10' },
                { chatId: 'c_empty', title: '零产出失败', source: 'api', errorCount: 0, updateTime: '2026-12-10' },
              ],
            },
          });
        }
        if (url.pathname === '/api/core/chat/record/getRecords_v2') {
          const body = (await req.json()) as { chatId: string };
          if (body.chatId === 'c_recovered') {
            return Response.json({ code: 200, data: { list: [{ obj: 'AI', dataId: 'd_rec', value: '重试成功输出' }] } });
          }
          if (body.chatId === 'c_child_err') {
            return Response.json({ code: 200, data: { list: [{ obj: 'AI', dataId: 'd_child', value: '部分产出' }] } });
          }
          return Response.json({ code: 200, data: { list: [{ obj: 'AI', dataId: 'd_empty', value: '' }] } });
        }
        if (url.pathname === '/api/core/chat/record/getResData') {
          const dataId = url.searchParams.get('dataId');
          if (dataId === 'd_rec') {
            return Response.json({ code: 200, data: [{ nodeId: 'n1', moduleName: 'HTTP', runningTime: 0.2 }] });
          }
          if (dataId === 'd_child') {
            return Response.json({
              code: 200,
              data: [
                {
                  nodeId: 'n_plug',
                  moduleName: '插件',
                  childrenResponses: [{ nodeId: 'n_sub', moduleName: '子HTTP', errorText: '502 Bad Gateway' }],
                },
              ],
            });
          }
          return Response.json({ code: 200, data: [{ nodeId: 'n_s', moduleName: '流程开始' }] });
        }
        return Response.json({ code: 200, data: {} });
      },
    });
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'fgpt-a46-'));
    try {
      const client = new FastGPTClient(tmpHome);
      client.saveConfig({ base: `http://127.0.0.1:${server.port}` });
      fs.writeFileSync(path.join(tmpHome, 'cookies.json'), JSON.stringify({ fastgpt_token: 'mock' }));
      const env = { FASTGPT_HOME: tmpHome };

      const traceAll = await runCli(['run', 'logs', 'app_1', '--trace'], env);
      expect(traceAll.exitCode).toBe(0);
      const recRow = traceAll.json.list.find((r: any) => r.chatId === 'c_recovered');
      expect(recRow.errorCount).toBe(1);
      expect(recRow.finalFailures).toBe(0);
      expect(recRow.recoveredAfterError).toBe(true);
      expect(recRow.outcome).toBe('ok');

      const childRow = traceAll.json.list.find((r: any) => r.chatId === 'c_child_err');
      expect(childRow.finalFailures).toBe(1);
      expect(childRow.outcome).toBe('partial_with_error');

      const finalOnly = await runCli(['run', 'logs', 'app_1', '--error', '--final-only'], env);
      expect(finalOnly.exitCode).toBe(0);
      expect(finalOnly.json.list.map((r: any) => r.chatId)).toEqual(['c_child_err', 'c_empty']);
    } finally {
      server.stop(true);
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  test('A54: env model ls 兼容 { models, providers } 对象包装与直接数组，异常结构报 api_error 而非 TypeError', async () => {
    expect(extractModelList([{ name: 'a', type: 'llm' }]).models.length).toBe(1);
    const wrapped = extractModelList({ models: [{ name: 'qwen4-max', type: 'llm', provider: 'Qwen' }], providers: [{ provider: 'Qwen' }] });
    expect(wrapped.models.length).toBe(1);
    expect(wrapped.providerCount).toBe(1);
    expect(() => extractModelList({ foo: 'bar' })).toThrow(CliError);

    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === '/api/core/ai/model/list') {
          return Response.json({
            code: 200,
            data: {
              models: [
                { name: 'qwen4-max', provider: 'Qwen', type: 'llm' },
                { name: 'bge-m3', provider: 'BAAI', type: 'embedding' },
              ],
              providers: [{ provider: 'Qwen' }, { provider: 'BAAI' }],
            },
          });
        }
        return Response.json({ code: 200, data: {} });
      },
    });
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'fgpt-a54-'));
    try {
      const client = new FastGPTClient(tmpHome);
      client.saveConfig({ base: `http://127.0.0.1:${server.port}` });
      fs.writeFileSync(path.join(tmpHome, 'cookies.json'), JSON.stringify({ fastgpt_token: 'mock' }));
      const res = await runCli(['env', 'model', 'ls', '--type', 'llm', '--name', 'qwen'], { FASTGPT_HOME: tmpHome });
      expect(res.exitCode).toBe(0);
      expect(res.json.total).toBe(1);
      expect(res.json.providerCount).toBe(2);
      expect(res.json.models[0].name).toBe('qwen4-max');
    } finally {
      server.stop(true);
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  test('A52: validateWorkflow 双向对齐 selectedType 与 value 类型，并拦截仅支持 reference 填字符串常量', () => {
    // 1. 复现 A52 现场：userChatInput 缺失 selectedType，renderTypeList=["reference","textarea"]，value 为字符串模板 → 自动补齐 textarea
    const nodes1: FlowNode[] = [
      {
        nodeId: 'n_start',
        name: '流程开始',
        flowNodeType: 'workflowStart',
        position: { x: 0, y: 0 },
        inputs: [],
        outputs: [{ id: 'userChatInput', key: 'userChatInput', valueType: 'string', type: 'static' }],
      },
      {
        nodeId: 'genChunk',
        name: '生成标准视频知识分块',
        flowNodeType: 'chatNode',
        position: { x: 300, y: 0 },
        inputs: [
          { key: 'modelId', valueType: 'string', renderTypeList: ['selectLLMModel', 'reference'], required: true, value: '6a997b9fedaae05e18a0a4ce' },
          {
            key: 'userChatInput',
            renderTypeList: ['reference', 'textarea'],
            valueType: 'string',
            required: true,
            value: '## 视频直链\n{{$n_start.userChatInput$}}',
          },
        ],
        outputs: [{ id: 'answerText', key: 'answerText', valueType: 'string', type: 'static' }],
      },
    ];
    const r1 = validateWorkflow(nodes1, [edge('n_start', 'genChunk')]);
    expect(r1.ok).toBe(true);
    const fixedInput = r1.nodes[1]!.inputs.find((i) => i.key === 'userChatInput')!;
    expect(fixedInput.selectedType).toBe('textarea');
    expect(r1.autoFixed.some((f) => f.where === 'genChunk.userChatInput.selectedType' && f.to === 'textarea')).toBe(true);

    // 2. 反向：value 为引用数组，但 selectedType 误写为 textarea → 自动修正为 reference
    const nodes2 = structuredClone(nodes1);
    const uci2 = nodes2[1]!.inputs.find((i) => i.key === 'userChatInput')!;
    uci2.selectedType = 'textarea';
    uci2.value = ['n_start', 'userChatInput'];
    const r2 = validateWorkflow(nodes2, [edge('n_start', 'genChunk')]);
    expect(r2.ok).toBe(true);
    expect(r2.nodes[1]!.inputs.find((i) => i.key === 'userChatInput')!.selectedType).toBe('reference');

    // 3. 仅支持 reference 的输入填字符串常量 → 阻塞报错 selected_type_value_mismatch
    const nodes3 = structuredClone(nodes1);
    nodes3[1]!.inputs.push({
      key: 'quoteQA',
      valueType: 'datasetQuote',
      renderTypeList: ['reference'],
      selectedType: 'reference',
      value: '硬编码字符串',
    });
    const r3 = validateWorkflow(nodes3, [edge('n_start', 'genChunk')]);
    expect(r3.ok).toBe(false);
    expect(r3.issues.some((i) => i.code === 'selected_type_value_mismatch' && i.where === 'genChunk.quoteQA')).toBe(true);
  });

  test('A55: chat 简写 DSL 支持 vision/video/audio/extractFiles 与 fileUrlList（单/多引用规范化）', () => {
    expect(normalizeMultiRefList('n_start:userFiles')).toEqual([['n_start', 'userFiles']]);
    expect(normalizeMultiRefList(['n_start', 'userFiles'])).toEqual([['n_start', 'userFiles']]);
    expect(normalizeMultiRefList(['n_start:userFiles', 'n_ext:videoFiles'])).toEqual([
      ['n_start', 'userFiles'],
      ['n_ext', 'videoFiles'],
    ]);

    const schema = getNodeSchema('chat');
    const opt = schema.optionalFields as Record<string, string>;
    expect(opt.vision).toBeDefined();
    expect(opt.video).toBeDefined();
    expect(opt.audio).toBeDefined();
    expect(opt.extractFiles).toBeDefined();
    expect(opt.fileUrlList).toBeDefined();

    const built = buildFromDsl({
      nodes: [
        { id: 'n_start', type: 'start', withFiles: true },
        {
          id: 'n_chat',
          type: 'chat',
          modelId: '6a997b9fedaae05e18a0a4ce',
          vision: true,
          video: true,
          audio: false,
          extractFiles: true,
          fileUrlList: ['n_start:userFiles'],
          userChatInput: 'n_start:userChatInput',
        },
      ],
      edges: [['n_start', 'n_chat']],
    });
    const chatInputs = built.nodes[1]!.inputs;
    expect(chatInputs.find((i) => i.key === 'aiChatVision')?.value).toBe(true);
    expect(chatInputs.find((i) => i.key === 'aiChatVideo')?.value).toBe(true);
    expect(chatInputs.find((i) => i.key === 'aiChatAudio')?.value).toBe(false);
    expect(chatInputs.find((i) => i.key === 'aiChatExtractFiles')?.value).toBe(true);
    expect(chatInputs.find((i) => i.key === 'fileUrlList')?.value).toEqual([['n_start', 'userFiles']]);

    const lintRes = validateWorkflow(built.nodes, built.edges);
    expect(lintRes.ok).toBe(true);
  });

  test('A48/A49/A50/A53/A56: push 防顶层 appId 误覆盖、拦截节点骤减、返回变更摘要、rollback 同步草稿与双态分裂检测', async () => {
    const modelOld = '6af170080000000000000001';
    const modelNew = '6af1702e0000000000000002';

    const online4 = buildFromDsl({
      nodes: [
        { id: 'n_start', type: 'start' },
        { id: 'n_chat', type: 'chat', modelId: modelOld, userChatInput: 'n_start:userChatInput' },
        { id: 'n_code', type: 'code', code: 'function main(){return {x:1};}', outputs: [{ key: 'x', valueType: 'number' }] },
        { id: 'n_ans', type: 'answer', text: '{{$n_chat.answerText$}}' },
      ],
      edges: [['n_start', 'n_chat'], ['n_chat', 'n_code'], ['n_code', 'n_ans']],
      chatConfig: {
        variables: [{ key: 'v1' }, { key: 'v2' }],
        scheduledTriggerConfig: { cronString: '0 */5 * * *', timezone: 'Asia/Shanghai', defaultPrompt: '' },
      },
    });
    const local2 = buildFromDsl({
      nodes: [
        { id: 'n_start', type: 'start' },
        { id: 'n_chat', type: 'chat', modelId: modelNew, userChatInput: 'n_start:userChatInput' },
      ],
      edges: [['n_start', 'n_chat']],
      chatConfig: { variables: [{ key: 'v1' }] },
    });

    // 纯函数验证 A50 与 A56
    const changeSum = buildPushChangeSummary(
      { nodes: online4.nodes, edges: online4.edges, chatConfig: online4.chatConfig },
      { nodes: local2.nodes, edges: local2.edges, chatConfig: local2.chatConfig },
    );
    expect(changeSum.nodeCount).toBe('4 → 2');
    expect(changeSum.removedNodes).toEqual(['n_code', 'n_ans']);
    expect(changeSum.modelId).toEqual([{ nodeId: 'n_chat', name: 'AI 对话', from: modelOld, to: modelNew }]);
    expect(changeSum.variables).toBe('2 → 1');
    expect(changeSum.variablesRemoved).toEqual(['v2']);
    expect(changeSum.cron).toContain('0 */5 * * *');

    const divCheck = detectDraftPublishDivergence(
      { nodes: online4.nodes, edges: online4.edges, chatConfig: online4.chatConfig },
      { nodes: local2.nodes, edges: local2.edges, chatConfig: local2.chatConfig },
    );
    expect(divCheck.diverged).toBe(true);
    expect(divCheck.draftNodes).toBe(4);
    expect(divCheck.publishNodes).toBe(2);

    // 端到端 Mock 服务端验证 A48 / A49 / A50 / A53 / A56
    let draftState = { nodes: online4.nodes, edges: online4.edges, chatConfig: online4.chatConfig };
    let publishState = { nodes: online4.nodes, edges: online4.edges, chatConfig: online4.chatConfig };
    let createdCount = 0;
    const publishCalls: Array<{ isPublish: boolean; autoSave: boolean; versionName: string; nodes: number }> = [];
    let simulateBrowserRevertAfterPush = false;

    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        const body = req.method === 'POST' || req.method === 'PUT' ? await req.json().catch(() => ({})) : undefined;
        if (url.pathname === '/api/core/app/detail') {
          return Response.json({
            code: 200,
            data: { _id: 'app_orig', name: '原应用', type: 'advanced', publishedVersionId: 'ver_pub', ...draftState },
          });
        }
        if (url.pathname === '/api/core/app/version/latest') {
          return Response.json({
            code: 200,
            data: { versionId: 'ver_pub', versionName: 'v_latest', ...publishState },
          });
        }
        if (url.pathname === '/api/core/app/version/detail') {
          return Response.json({
            code: 200,
            data: { _id: 'ver_old', versionName: '历史9节点版', nodes: online4.nodes, edges: online4.edges, chatConfig: online4.chatConfig },
          });
        }
        if (url.pathname === '/api/core/app/create') {
          createdCount++;
          return Response.json({ code: 200, data: `app_new_${createdCount}` });
        }
        if (url.pathname === '/api/core/app/version/publish') {
          const targetId = url.searchParams.get('appId');
          publishCalls.push({
            isPublish: Boolean(body.isPublish),
            autoSave: Boolean(body.autoSave),
            versionName: String(body.versionName ?? ''),
            nodes: Array.isArray(body.nodes) ? body.nodes.length : 0,
          });
          if (targetId === 'app_orig') {
            if (body.autoSave && !simulateBrowserRevertAfterPush) {
              draftState = { nodes: body.nodes, edges: body.edges, chatConfig: body.chatConfig };
            }
            if (body.isPublish) {
              publishState = { nodes: body.nodes, edges: body.edges, chatConfig: body.chatConfig };
            }
          }
          return Response.json({ code: 200, data: null });
        }
        return Response.json({ code: 200, data: null });
      },
    });

    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'fgpt-a48-'));
    const wfFile = path.join(tmpHome, 'wf_with_appid.json');
    try {
      const client = new FastGPTClient(tmpHome);
      client.saveConfig({ base: `http://127.0.0.1:${server.port}` });
      fs.writeFileSync(path.join(tmpHome, 'cookies.json'), JSON.stringify({ fastgpt_token: 'mock' }));
      fs.writeFileSync(
        wfFile,
        JSON.stringify({ appId: 'app_orig', name: '副本', nodes: local2.nodes, edges: local2.edges, chatConfig: local2.chatConfig }),
      );
      const env = { FASTGPT_HOME: tmpHome };

      // A53: 文件含顶层 appId，未传 --app 直接 push → 阻断 ambiguous_push_target，绝不覆盖原应用
      const blockedAmbiguous = await runCli(['wf', 'push', wfFile, '--name', '新副本'], env);
      expect(blockedAmbiguous.exitCode).toBe(1);
      expect(blockedAmbiguous.json.error.subtype).toBe('ambiguous_push_target');
      expect(publishCalls.length).toBe(0);

      // A53: 加 --new 明确新建独立副本
      const createdClone = await runCli(['wf', 'push', wfFile, '--new', '--name', '新副本'], env);
      expect(createdClone.exitCode).toBe(0);
      expect(createdClone.json.appId).toBe('app_new_1');
      expect(createdCount).toBe(1);

      // A48: 显式传 --app 更新，但节点从 4 减到 2 且未传 --allow-shrink → 拦截 node_count_decrease
      const callsBeforeShrink = publishCalls.length;
      const blockedShrink = await runCli(['wf', 'push', wfFile, '--app', 'app_orig'], env);
      expect(blockedShrink.exitCode).toBe(2);
      expect(blockedShrink.json.error.subtype).toBe('node_count_decrease');
      expect(blockedShrink.json.error.details.onlineNodes).toBe(4);
      expect(blockedShrink.json.error.details.localNodes).toBe(2);
      expect(blockedShrink.json.error.details.removed).toEqual(['n_code', 'n_ans']);
      expect(publishCalls.length).toBe(callsBeforeShrink);

      // A48 + A50 + A56(--verify-draft): 加 --allow-shrink 放行并返回 changes；模拟旧标签覆盖草稿后 --verify-draft 立刻报警
      simulateBrowserRevertAfterPush = true;
      const pushed = await runCli(['wf', 'push', wfFile, '--app', 'app_orig', '--allow-shrink', '--clear-cron', '--verify-draft'], env);
      expect(pushed.exitCode).toBe(0);
      expect(pushed.json.changes.nodeCount).toBe('4 → 2');
      expect(pushed.json.changes.modelId[0].to).toBe(modelNew);
      expect(pushed.json.changes.cron).toContain('(空)');
      expect(pushed.json.draftVerified).toBe(false);
      expect(pushed.json.warningCode).toBe('draft_publish_diverged');

      // A56: 此时 draft(4节点) 与 publish(2节点) 已分裂 → wf get 与 wf diff 必须报 draft_publish_diverged
      const getDraft = await runCli(['wf', 'get', 'app_orig'], env);
      expect(getDraft.exitCode).toBe(0);
      expect(getDraft.json.source).toBe('draft');
      expect(getDraft.json.nodes.length).toBe(4);
      expect(getDraft.json.draftPublishDiverged).toBe(true);
      expect(getDraft.json.warningCode).toBe('draft_publish_diverged');

      const getPub = await runCli(['wf', 'get', 'app_orig', '--source', 'publish'], env);
      expect(getPub.exitCode).toBe(0);
      expect(getPub.json.source).toBe('publish');
      expect(getPub.json.nodes.length).toBe(2);

      const onlineFile = path.join(tmpHome, 'online4.json');
      fs.writeFileSync(onlineFile, JSON.stringify({ nodes: online4.nodes, edges: online4.edges, chatConfig: online4.chatConfig }));
      const diffDiv = await runCli(['wf', 'diff', 'app_orig', onlineFile], env);
      expect(diffDiv.exitCode).toBe(0);
      expect(diffDiv.json.verdict).toBe('clean');
      expect(diffDiv.json.draftPublishDiverged).toBe(true);
      expect(diffDiv.json.warningCode).toBe('draft_publish_diverged');

      // A49: wf ver rollback 默认双步回写（先 autoSave:true 再 isPublish:true），同步草稿与发布态
      simulateBrowserRevertAfterPush = false;
      publishCalls.length = 0;
      const rb = await runCli(['wf', 'ver', 'rollback', 'app_orig', 'ver_old', '--confirm'], env);
      expect(rb.exitCode).toBe(0);
      expect(rb.json.draftSynced).toBe(true);
      expect(rb.json.draftNodes).toBe(4);
      expect(rb.json.publishedNodes).toBe(4);
      expect(publishCalls.map((c) => `${c.autoSave}:${c.isPublish}`)).toEqual(['true:false', 'false:true']);

      // --no-sync-draft 仅回滚发布版
      publishCalls.length = 0;
      const rbNoSync = await runCli(['wf', 'ver', 'rollback', 'app_orig', 'ver_old', '--confirm', '--no-sync-draft'], env);
      expect(rbNoSync.exitCode).toBe(0);
      expect(rbNoSync.json.draftSynced).toBe(false);
      expect(publishCalls.map((c) => `${c.autoSave}:${c.isPublish}`)).toEqual(['false:true']);
    } finally {
      server.stop(true);
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  test('A51: wf ui 点击「运行」捕获前端校验 Toast 与新增红框（纯函数 + 本地仿真画布真浏览器验证）', async () => {
    const toasts = extractValidationToasts([
      '保存成功',
      '工作流校验失败，请检查是否缺失、缺值，连线是否正常\n「生成标准视频知识分块」需填写必填项 用户问题',
    ]);
    expect(toasts).toEqual(['工作流校验失败，请检查是否缺失、缺值，连线是否正常 | 「生成标准视频知识分块」需填写必填项 用户问题']);

    const merged = mergeUiOffenders(
      [{ nodeId: 'n1', title: '节点1', issues: ['旧错误'] }],
      [
        { nodeId: 'n1', title: '节点1', issues: ['旧错误', '节点存在 1 处红色错误边框/轮廓'] },
        { nodeId: 'genChunk', title: '生成标准视频知识分块', issues: ['节点存在 1 处红色错误边框/轮廓'] },
      ],
    );
    expect(merged.length).toBe(2);
    expect(merged[0]?.issues.length).toBe(2);

    const fp1 = calcCanvasFingerprint('app_x', [{ nodeId: 'n1', name: 'A', flowNodeType: 'chatNode', position: { x: 0, y: 0 }, inputs: [{ key: 'userChatInput', valueType: 'string', value: '' }], outputs: [] }], []);
    const fp2 = calcCanvasFingerprint('app_x', [{ nodeId: 'n1', name: 'A', flowNodeType: 'chatNode', position: { x: 0, y: 0 }, inputs: [{ key: 'userChatInput', valueType: 'string', value: 'hi' }], outputs: [] }], []);
    expect(fp1).not.toBe(fp2);

    // 若本机已安装 Chrome，用本地仿真画布端到端验证“关闭引导层 → 点击「运行」→ 捕获 Toast 与新增红框”
    if (!pickChrome()) return;

    const html = `<!doctype html><html><body>
      <header style="position:fixed;top:12px;left:0;right:0;height:40px;">
        <button id="runBtn" style="position:fixed;top:16px;right:120px;width:80px;height:32px;">运行</button>
      </header>
      <div id="guide" style="position:fixed;top:80px;left:80px;">
        <button id="guideBtn" onclick="document.getElementById('guide').remove()">知道了</button>
      </div>
      <div class="react-flow__node" data-id="genChunk" style="margin-top:120px;border:1px solid rgb(200,200,200);">
        <div>生成标准视频知识分块</div>
        <div>用户问题</div>
        <div>选择引用变量</div>
      </div>
      <script>
        document.getElementById('runBtn').addEventListener('click', () => {
          const node = document.querySelector('[data-id="genChunk"]');
          node.style.border = '2px solid rgb(229, 62, 62)';
          const toast = document.createElement('div');
          toast.setAttribute('role', 'alert');
          toast.className = 'chakra-toast';
          toast.innerText = '工作流校验失败，请检查是否缺失、缺值，连线是否正常\\n「生成标准视频知识分块」需填写必填项 用户问题';
          document.body.appendChild(toast);
        });
      </script>
    </body></html>`;

    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === '/api/core/app/detail') {
          return Response.json({ code: 200, data: { _id: 'app_ui_sim', nodes: [{ nodeId: 'genChunk', flowNodeType: 'chatNode', inputs: [], outputs: [] }], edges: [] } });
        }
        return new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
      },
    });
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'fgpt-a51-'));
    try {
      const client = new FastGPTClient(tmpHome);
      client.saveConfig({ base: `http://127.0.0.1:${server.port}` });
      fs.writeFileSync(path.join(tmpHome, 'cookies.json'), JSON.stringify({ fastgpt_token: 'mock' }));

      // 关掉 clickRun 时（旧行为）静态扫描漏检为 ok
      const staticOnly = await runUiCanvasCheck({
        client,
        accountHome: tmpHome,
        appId: 'app_ui_sim',
        noCache: true,
        settleMs: 300,
        clickRun: false,
      });
      expect(staticOnly.verdict).toBe('ok');

      // 开启 clickRun（默认新行为）自动点击「运行」，精准检出 Toast 与新增红框节点
      const withRun = await runUiCanvasCheck({
        client,
        accountHome: tmpHome,
        appId: 'app_ui_sim',
        noCache: true,
        settleMs: 300,
        clickRun: true,
      });
      expect(withRun.ok).toBe(false);
      expect(withRun.verdict).toBe('has_offenders');
      expect(withRun.runChecked).toBe(true);
      expect(withRun.runCheckToasts?.[0]).toContain('需填写必填项 用户问题');
      expect(withRun.offenders?.some((o) => o.nodeId === 'genChunk')).toBe(true);
    } finally {
      server.stop(true);
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  }, 30_000);
});

describe('2026-12-11 新上报问题回归测试 (A57–A70)', () => {
  async function runCliLocal(args: string[], envExtra: Record<string, string>) {
    const proc = Bun.spawn(['bun', 'src/index.ts', ...args], {
      stdout: 'pipe',
      stderr: 'pipe',
      env: { ...process.env, ...envExtra },
    });
    const stdout = await new Response(proc.stdout).text();
    const stderr = await new Response(proc.stderr).text();
    const exitCode = await proc.exited;
    let json: any = null;
    try {
      json = JSON.parse(stdout);
    } catch {
      /* ignore */
    }
    return { exitCode, stdout, stderr, json };
  }

  test('A64: stdout 管道输出超 200KB 大 JSON 不截断（flushStdout 排空保护）', async () => {
    const bigDocs = Array.from({ length: 400 }, (_, i) => ({
      _id: `doc_${String(i).padStart(4, '0')}`,
      name: `企微群聊记录_${i}_${'长文本填充测试内容'.repeat(12)}`,
      type: 'file',
      dataAmount: i + 1,
      tags: ['群聊', '生产使用', `组_${i % 10}`],
    }));
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === '/api/core/dataset/collection/listV2') {
          return Response.json({ code: 200, data: { total: bigDocs.length, list: bigDocs } });
        }
        return Response.json({ code: 200, data: {} });
      },
    });
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'fgpt-a64-'));
    try {
      const client = new FastGPTClient(tmpHome);
      client.saveConfig({ base: `http://127.0.0.1:${server.port}` });
      fs.writeFileSync(path.join(tmpHome, 'cookies.json'), JSON.stringify({ fastgpt_token: 'mock' }));

      const r = await runCliLocal(['kb', 'doc', 'ls', 'kb_big', '--size', '400'], { FASTGPT_HOME: tmpHome });
      expect(r.exitCode).toBe(0);
      expect(Buffer.byteLength(r.stdout, 'utf8')).toBeGreaterThan(150_000);
      expect(r.json?.ok).toBe(true);
      expect(r.json?.docs?.length).toBe(400);
      expect(r.json?.docs?.[399]?.id).toBe('doc_0399');
    } finally {
      server.stop(true);
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  test('A59/A60/A65/A66/A67: code 丢参修复、源码 {{var}} 预替换陷阱、开场白占位符、array $in 陷阱与 inputGuide.textList 告警', () => {
    const nodes: FlowNode[] = [
      {
        nodeId: 'n_start',
        name: '流程开始',
        flowNodeType: 'workflowStart',
        position: { x: 0, y: 0 },
        inputs: [],
        outputs: [{ id: 'userChatInput', key: 'userChatInput', valueType: 'string', type: 'static' }],
      },
      {
        nodeId: 'n_code',
        name: '规则判断',
        flowNodeType: 'code',
        position: { x: 200, y: 0 },
        inputs: [
          { key: 'codeType', valueType: 'string', renderTypeList: ['hidden'], value: 'js' },
          {
            key: 'code',
            valueType: 'string',
            renderTypeList: ['custom'],
            value: `function main({ bizType }) { if (bizType === '{{devicestype}}') return { out: '' }; return { out: bizType }; }`,
          },
          // A65: canEdit=false 且 label 为空
          {
            key: 'bizType',
            label: '',
            valueType: 'string',
            selectedType: 'reference',
            renderTypeList: ['reference'],
            value: ['n_start', 'userChatInput'],
            canEdit: false,
          },
        ],
        outputs: [{ id: 'out', key: 'out', valueType: 'string', type: 'dynamic' }],
      },
      {
        nodeId: 'n_kb',
        name: '知识库搜索',
        flowNodeType: 'datasetSearchNode',
        position: { x: 400, y: 0 },
        inputs: [
          { key: 'datasets', valueType: 'selectDataset', value: [{ datasetId: 'kb1' }] },
          { key: 'datasetSearchInput', valueType: 'string', value: ['n_code', 'out'] },
          {
            key: 'collectionFilterMatch',
            valueType: 'any',
            value: {
              open: true,
              conditions: [{ field: 'tag', tag: 'default_tag', tagType: 'array', op: '$in', value: ['张三'] }],
            },
          },
        ],
        outputs: [{ id: 'quoteQA', key: 'quoteQA', valueType: 'datasetQuote', type: 'static' }],
      },
    ];
    const edges = [edge('n_start', 'n_code'), edge('n_code', 'n_kb')];
    const chatConfig = {
      variables: [{ key: 'devicestype', label: '设备类型', valueType: 'string' }],
      welcomeText: '您好{{username}}，我是小依',
      welcomeConfig: { welcomeText: '欢迎 {{username}}' },
      chatInputGuide: { open: true, textList: [{ text: '查报价' }] },
    };

    const res = validateWorkflow(nodes, edges, { chatConfig });
    expect(res.ok).toBe(true);
    // A65：自动补齐 canEdit: true 与 label: 'bizType'，同时发 warning
    const fixedBiz = res.nodes.find((n) => n.nodeId === 'n_code')!.inputs.find((i) => i.key === 'bizType')!;
    expect(fixedBiz.canEdit).toBe(true);
    expect(fixedBiz.label).toBe('bizType');
    expect(res.issues.some((i) => i.code === 'code_custom_input_missing_can_edit')).toBe(true);
    expect(res.issues.some((i) => i.code === 'code_custom_input_empty_label')).toBe(true);
    // A59：code 源码 {{devicestype}} 预替换陷阱
    expect(res.issues.some((i) => i.code === 'code_template_var_trap')).toBe(true);
    // A60：welcomeText & welcomeConfig.welcomeText 占位符裸露
    expect(res.issues.filter((i) => i.code === 'welcome_text_uninterpolated_var').length).toBe(2);
    // A66：array 标签用 $in 告警
    expect(res.issues.some((i) => i.code === 'tag_filter_array_in_trap')).toBe(true);
    // A67：chatInputGuide.textList 静默丢弃告警
    expect(res.issues.some((i) => i.code === 'input_guide_textlist_ignored')).toBe(true);

    // A66 schema 文档含 $contains 说明
    const dsSchema = getNodeSchema('datasetSearch') as any;
    expect(String(dsSchema.optionalFields?.tagFilter)).toContain('$contains');
  });

  test('A62/A69: diffWorkflow 过滤 datasets 展示字段、nodeStyle、隐藏输入 null/undefined 与默认 fileSelectConfig 假差异', () => {
    const submittedNode: FlowNode & Record<string, unknown> = {
      nodeId: 'n_kb',
      name: '知识库搜索',
      flowNodeType: 'datasetSearchNode',
      position: { x: 0, y: 0 },
      nodeStyle: { width: 420, height: 300 },
      inputs: [
        { key: 'datasets', valueType: 'selectDataset', value: [{ datasetId: 'kb1', name: '旧名' }] },
        { key: 'rerankModelId', valueType: 'string', selectedType: 'hidden', renderTypeList: ['hidden'], value: undefined },
      ],
      outputs: [{ id: 'quoteQA', key: 'quoteQA', valueType: 'datasetQuote' }],
    };
    const storedNode: FlowNode = {
      nodeId: 'n_kb',
      name: '知识库搜索',
      flowNodeType: 'datasetSearchNode',
      position: { x: 0, y: 0 },
      inputs: [
        {
          key: 'datasets',
          valueType: 'selectDataset',
          value: [{ avatar: '/imgs/kb.svg', datasetId: 'kb1', name: '新名', vectorModel: { model: 'v3' } }],
        },
        { key: 'rerankModelId', valueType: 'string', selectedType: 'hidden', renderTypeList: ['hidden'], value: null },
      ],
      outputs: [{ id: 'quoteQA', key: 'quoteQA', valueType: 'datasetQuote' }],
    };

    const dClean = diffWorkflow(
      {
        nodes: [submittedNode],
        edges: [],
        chatConfig: { fileSelectConfig: { canSelectFile: false, canSelectImg: false } },
      },
      {
        nodes: [storedNode],
        edges: [],
        chatConfig: {
          fileSelectConfig: {
            canSelectFile: false,
            canSelectImg: false,
            canSelectVideo: false,
            canSelectAudio: false,
            maxFiles: 10,
          },
        },
      },
    );
    expect(dClean.verdict).toBe('clean');
    expect(dClean.stripped).toEqual([]);
    expect(dClean.changed).toEqual([]);
    expect(dClean.whitelistedCount).toBeGreaterThanOrEqual(4);

    // 真实修改 canSelectVideo=true 必须精准检出 changed
    const dReal = diffWorkflow(
      { nodes: [submittedNode], edges: [], chatConfig: { fileSelectConfig: { canSelectVideo: true } } },
      { nodes: [storedNode], edges: [], chatConfig: { fileSelectConfig: { canSelectVideo: false } } },
    );
    expect(dReal.changed).toContain('chatConfig.fileSelectConfig');
  });

  test('A57/A58: wf share CRUD + hookUrl 规范化 + 匿名告警 + run --share 无登录态端到端验证', async () => {
    expect(normalizeHookUrl('  https://auth.example.com///  ')).toBe('https://auth.example.com');
    expect(warnIfHookBlocksAnonymous('https://auth.example.com', false)).toContain('401');
    expect(warnIfHookBlocksAnonymous('https://auth.example.com', true)).toBeUndefined();

    const parsedSse = parseShareSseResponse(
      'event: answer\ndata: {"choices":[{"delta":{"content":"你好"}}]}\n\nevent: answer\ndata: {"choices":[{"delta":{"content":"世界"}}]}\n',
    );
    expect(parsedSse.answer).toBe('你好世界');

    let shares: any[] = [];
    let lastShareReqHadCookie = false;
    let initAllowAnonymous = true;

    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === '/api/support/outLink/list') {
          return Response.json({ code: 200, data: shares });
        }
        if (url.pathname === '/api/support/outLink/create') {
          const body = (await req.json()) as any;
          const rec = { _id: 'ol_1', shareId: 'sh_abc123', ...body };
          shares.push(rec);
          return Response.json({ code: 200, data: rec.shareId });
        }
        if (url.pathname === '/api/support/outLink/update') {
          const body = (await req.json()) as any;
          shares = shares.map((s) => (s._id === body._id ? { ...s, ...body } : s));
          return Response.json({ code: 200, data: null });
        }
        if (url.pathname === '/api/support/outLink/delete') {
          const id = url.searchParams.get('id');
          shares = shares.filter((s) => s._id !== id);
          return Response.json({ code: 200, data: null });
        }
        if (url.pathname === '/api/core/chat/outLink/init') {
          lastShareReqHadCookie = Boolean(req.headers.get('cookie'));
          if (!initAllowAnonymous) {
            return Response.json({ code: 401, statusText: 'unAuthorization', message: '无操作权限' }, { status: 401 });
          }
          return Response.json({
            code: 200,
            data: {
              app: { name: '免登录助手', chatConfig: { welcomeText: '您好{{username}}' } },
              variables: { source: 'share' },
            },
          });
        }
        if (url.pathname === '/api/v2/chat/completions') {
          lastShareReqHadCookie = lastShareReqHadCookie || Boolean(req.headers.get('cookie'));
          const sse = [
            'event: answer',
            'data: {"choices":[{"delta":{"content":"收到设备报修"}}]}',
            '',
            'data: [DONE]',
            '',
          ].join('\n');
          return new Response(sse, { headers: { 'Content-Type': 'text/event-stream' } });
        }
        return Response.json({ code: 200, data: {} });
      },
    });

    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'fgpt-a57-'));
    try {
      const client = new FastGPTClient(tmpHome);
      client.saveConfig({ base: `http://127.0.0.1:${server.port}` });
      fs.writeFileSync(path.join(tmpHome, 'cookies.json'), JSON.stringify({ fastgpt_token: 'admin_cookie' }));
      const env = { FASTGPT_HOME: tmpHome };

      // 1. wf share create（带前导空格和尾斜杠的 hookUrl，并触发 allowAnonymous=false 风险告警）
      const c1 = await runCliLocal(
        [
          'wf', 'share', 'create', 'app_1',
          '--name', '企微免登',
          '--hook-url', '  https://auth.example.com/// ',
          '--allow-anonymous', 'false',
        ],
        env,
      );
      expect(c1.exitCode).toBe(0);
      expect(c1.json.shareId).toBe('sh_abc123');
      expect(c1.json.hookUrl).toBe('https://auth.example.com');
      expect(c1.json.warning).toContain('401');

      // 2. wf share update 修正 allowAnonymous=true
      const u1 = await runCliLocal(['wf', 'share', 'update', 'sh_abc123', '--app', 'app_1', '--allow-anonymous', 'true'], env);
      expect(u1.exitCode).toBe(0);
      expect(u1.json.allowAnonymous).toBe(true);
      expect(u1.json.warning).toBeUndefined();

      // 3. A58: run --share 严格无 Cookie（即便账号有 admin_cookie 也不携带），且检出 welcomeText 裸露 {{username}}
      const rShare = await runCliLocal(
        ['run', '--share', 'sh_abc123', '--auth-token', 'tok_u1', '--vars', '{"devicetype":"AIO"}', '-q', '设备坏了'],
        env,
      );
      expect(rShare.exitCode).toBe(0);
      expect(lastShareReqHadCookie).toBe(false);
      expect(rShare.json.ok).toBe(true);
      expect(rShare.json.initOk).toBe(true);
      expect(rShare.json.welcomeTextHasRawPlaceholder).toBe(true);
      expect(rShare.json.answer).toBe('收到设备报修');

      // 4. 无登录 401 阻断也能清晰测出
      initAllowAnonymous = false;
      const rBlocked = await executeShareChatOnce({
        base: `http://127.0.0.1:${server.port}`,
        shareId: 'sh_abc123',
        question: 'hi',
      });
      expect(rBlocked.ok).toBe(false);
      expect(rBlocked.initOk).toBe(false);
      expect(rBlocked.hint).toContain('allowAnonymous');

      // 5. wf share rm --confirm 清理
      const rm1 = await runCliLocal(['wf', 'share', 'rm', 'sh_abc123', '--app', 'app_1', '--confirm'], env);
      expect(rm1.exitCode).toBe(0);
      expect(shares.length).toBe(0);
    } finally {
      server.stop(true);
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  test('A61/A68: /api/core/ai/model/catalog 合并输出 24 位 modelId+多模态能力、questionGuide.modelId 校验与通道探活', async () => {
    const idOk = '6af17008d213b52401c04fd0';
    const id401 = '6af1702ed213b52401c0515e';
    const idEmb = '6af16ffdd213b52401c04f36';
    const parsed = parseModelCatalogResponse({
      data: {
        models: [
          { modelId: idOk, name: 'qwen3.7-flash', type: 'llm', provider: 'Qwen', isActive: true, config: { vision: true, video: true } },
          { modelId: id401, name: 'deepseek-v4-flash', type: 'llm', provider: 'DeepSeek', isActive: true, config: { vision: false } },
          { modelId: idEmb, name: 'text-embedding-v3', type: 'embedding', provider: 'Qwen', isActive: true },
        ],
      },
    });
    expect(parsed.length).toBe(3);
    expect(parsed[0]?.video).toBe(true);

    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === '/api/core/ai/model/catalog') {
          return Response.json({
            code: 200,
            data: {
              data: {
                models: [
                  { modelId: idOk, name: 'qwen3.7-flash', type: 'llm', provider: 'Qwen', isActive: true, config: { vision: true, video: true } },
                  { modelId: id401, name: 'deepseek-v4-flash', type: 'llm', provider: 'DeepSeek', isActive: true, config: { vision: false } },
                  { modelId: idEmb, name: 'text-embedding-v3', type: 'embedding', provider: 'Qwen', isActive: true },
                ],
              },
            },
          });
        }
        if (url.pathname === '/api/core/app/listV2') {
          return Response.json({ code: 200, data: { list: [{ _id: 'app_host', type: 'advanced', name: '宿主' }] } });
        }
        if (url.pathname === '/api/core/chat/chatTest') {
          const body = (await req.json()) as any;
          const mid = body.nodes?.find((n: any) => n.flowNodeType === 'chatNode')?.inputs?.find((i: any) => i.key === 'modelId')?.value;
          if (mid === id401) {
            return new Response(
              'event: flowNodeResponse\ndata: {"nodeId":"n_chat","errorText":"401 The model does not exist"}\n\nevent: answer\ndata: {"choices":[{"delta":{"role":"assistant","content":null},"finish_reason":"stop"}]}\n\n',
              { headers: { 'Content-Type': 'text/event-stream' } },
            );
          }
          return new Response(
            'event: answer\ndata: {"choices":[{"delta":{"content":"OK"}}]}\n\n',
            { headers: { 'Content-Type': 'text/event-stream' } },
          );
        }
        return Response.json({ code: 200, data: {} });
      },
    });

    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'fgpt-a61-'));
    try {
      const client = new FastGPTClient(tmpHome);
      client.saveConfig({ base: `http://127.0.0.1:${server.port}` });
      fs.writeFileSync(path.join(tmpHome, 'cookies.json'), JSON.stringify({ fastgpt_token: 'mock' }));

      const store = new ModelCatalogStore(tmpHome);
      const scanned = await store.scanFromTeam(client, { refresh: true });
      expect(scanned.source).toBe('catalog');
      expect(scanned.models[0]?.modelId).toBe(idOk);
      expect(scanned.models[0]?.video).toBe(true);

      const probes = await probeModelsAvailability(client, scanned.models);
      expect(probes.find((p) => p.modelId === idOk)?.status).toBe('ok');
      expect(probes.find((p) => p.modelId === id401)?.status).toBe('failed');
      expect(probes.find((p) => p.modelId === id401)?.error).toContain('401');
      expect(probes.find((p) => p.modelId === idEmb)?.status).toBe('skipped');

      // CLI: wf check 拦截 chatConfig.questionGuide.modelId 无效以及 --probe-model 拦截 401 模型
      const wf401 = path.join(tmpHome, 'wf_401.json');
      fs.writeFileSync(
        wf401,
        JSON.stringify({
          nodes: [
            { id: 'n_start', type: 'start' },
            { id: 'n_chat', type: 'chat', modelId: id401, question: 'n_start:userChatInput' },
          ],
          edges: [['n_start', 'n_chat']],
          chatConfig: { questionGuide: { open: true, modelId: idOk } },
        }),
      );
      const env = { FASTGPT_HOME: tmpHome };
      const chkCatalog = await runCliLocal(['wf', 'check', wf401], env);
      expect(chkCatalog.exitCode).toBe(0);
      expect(chkCatalog.json.modelCheckLevel).toBe('catalog');

      const chkProbe = await runCliLocal(['wf', 'check', wf401, '--probe-model'], env);
      expect(chkProbe.exitCode).toBe(2);
      expect(chkProbe.json.error.message).toContain('401');

      // questionGuide.modelId 填了不存在的 24 位 ID 应直接拦死
      const wfBadQg = path.join(tmpHome, 'wf_bad_qg.json');
      fs.writeFileSync(
        wfBadQg,
        JSON.stringify({
          nodes: [{ id: 'n_start', type: 'start' }, { id: 'n_ans', type: 'answer', text: 'ok' }],
          edges: [['n_start', 'n_ans']],
          chatConfig: { questionGuide: { open: true, modelId: 'aaaaaaaaaaaaaaaaaaaaaaaa' } },
        }),
      );
      const chkQg = await runCliLocal(['wf', 'check', wfBadQg], env);
      expect(chkQg.exitCode).toBe(2);
      expect(chkQg.json.error.details.missingModels[0]).toContain('chatConfig.questionGuide');
    } finally {
      server.stop(true);
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  test('A63/A67/A70: iam access ls & --copy-from、wf guide 幂等同步、kb search 高级检索与同实例 Key 复用', async () => {
    let guides: Array<{ _id: string; text: string }> = [
      { _id: 'g1', text: '旧词条1' },
      { _id: 'g2', text: '保留词条' },
    ];
    let lastSearchBody: any = null;
    let updatedAppClbs: any[] = [];

    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === '/api/proApi/core/app/collaborator/list') {
          const aid = url.searchParams.get('appId');
          if (aid === 'app_src') {
            return Response.json({ code: 200, data: { clbs: [{ tmbId: 'u1', permission: 6 }, { tmbId: 'u2', permission: 4 }] } });
          }
          return Response.json({ code: 200, data: { clbs: [{ tmbId: 'owner', permission: 7 }] } });
        }
        if (url.pathname === '/api/proApi/core/app/collaborator/update') {
          const body = (await req.json()) as any;
          updatedAppClbs = body.collaborators;
          return Response.json({ code: 200, data: null });
        }
        if (url.pathname === '/api/core/chat/inputGuide/list') {
          return Response.json({ code: 200, data: { total: guides.length, list: guides } });
        }
        if (url.pathname === '/api/core/chat/inputGuide/create') {
          const body = (await req.json()) as { textList: string[] };
          for (const t of body.textList) guides.push({ _id: `g_${guides.length + 1}`, text: t });
          return Response.json({ code: 200, data: null });
        }
        if (url.pathname === '/api/core/chat/inputGuide/delete') {
          const body = (await req.json()) as { dataIdList: string[] };
          guides = guides.filter((g) => !body.dataIdList.includes(g._id));
          return Response.json({ code: 200, data: null });
        }
        if (url.pathname === '/api/core/dataset/searchTest') {
          lastSearchBody = await req.json();
          return Response.json({
            code: 200,
            data: {
              searchMode: lastSearchBody.searchMode,
              usingReRank: lastSearchBody.usingReRank,
              list: [
                {
                  id: 'chunk_1',
                  collectionId: 'col_1',
                  sourceName: '群聊.md',
                  q: '麦普恩报价',
                  score: [{ type: 'embedding', value: 0.85 }, { type: 'rrf', value: 0.91 }],
                },
              ],
            },
          });
        }
        return Response.json({ code: 200, data: {} });
      },
    });

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fgpt-a70-'));
    const accA = path.join(tmpRoot, 'accounts', 'accA');
    const accB = path.join(tmpRoot, 'accounts', 'accB');
    fs.mkdirSync(accA, { recursive: true });
    fs.mkdirSync(accB, { recursive: true });
    const base = `http://127.0.0.1:${server.port}`;
    fs.writeFileSync(path.join(accA, 'config.json'), JSON.stringify({ base }));
    fs.writeFileSync(path.join(accA, 'cookies.json'), JSON.stringify({ fastgpt_token: 'tokA' }));
    fs.writeFileSync(path.join(accA, 'apikey'), 'fastgpt-sibling-secret-key-1234\n');
    fs.writeFileSync(path.join(accB, 'config.json'), JSON.stringify({ base }));
    fs.writeFileSync(path.join(accB, 'cookies.json'), JSON.stringify({ fastgpt_token: 'tokB' }));

    try {
      const env = { FASTGPT_HOME: tmpRoot };

      // 1. A63: iam access ls app <id> + --copy-from <src>
      const iamLs = await runCliLocal(['--account', 'accA', 'iam', 'access', 'ls', 'app', 'app_src'], env);
      expect(iamLs.exitCode).toBe(0);
      expect(iamLs.json.collaborators.length).toBe(2);

      const iamCopy = await runCliLocal(['--account', 'accA', 'iam', 'access', 'app', 'app_dst', '--copy-from', 'app_src'], env);
      expect(iamCopy.exitCode).toBe(0);
      expect(updatedAppClbs.map((x) => `${x.tmbId}:${x.permission}`).sort()).toEqual(['owner:7', 'u1:6', 'u2:4']);

      // 2. A67: wf guide sync 幂等同步（删旧留新）
      const guideFile = path.join(tmpRoot, 'guides.txt');
      fs.writeFileSync(guideFile, '# comment\n保留词条\n新词条A\n新词条B\n');
      const gSync = await runCliLocal(['--account', 'accA', 'wf', 'guide', 'sync', 'app_1', '--file', guideFile], env);
      expect(gSync.exitCode).toBe(0);
      expect(gSync.json.addedCount).toBe(2);
      expect(gSync.json.removedCount).toBe(1);
      expect(gSync.json.keptCount).toBe(1);
      expect(guides.map((g) => g.text).sort()).toEqual(['保留词条', '新词条A', '新词条B']);

      // 3. A70: kb search 透传 --search-mode / --rerank / --tag-filter 并返回细粒度分数与 A66 warning
      const ks = await runCliLocal(
        [
          '--account', 'accA',
          'kb', 'search', 'kb_1', '麦普恩',
          '--search-mode', 'mixedRecall',
          '--rerank',
          '--tag-filter', '{"open":true,"conditions":[{"field":"tag","tag":"default_tag","tagType":"array","op":"$in","value":["杨婧"]}]}',
        ],
        env,
      );
      expect(ks.exitCode).toBe(0);
      expect(lastSearchBody.searchMode).toBe('mixedRecall');
      expect(lastSearchBody.usingReRank).toBe(true);
      expect(lastSearchBody.collectionFilterMatch.open).toBe(true);
      expect(ks.json.warning).toContain('$contains');
      expect(ks.json.hits[0].scores.rrf).toBe(0.91);
      expect(ks.json.hits[0].sourceName).toBe('群聊.md');

      // 4. A70: 同实例账号 accB 缺 apikey → env key show 给出 accA 复用提示 → env key reuse 一键复用
      process.env.FASTGPT_HOME = tmpRoot;
      expect(findSiblingApiKeyAccounts(accB, 'accB')[0]?.account).toBe('accA');
      const kShow = await runCliLocal(['--account', 'accB', 'env', 'key', 'show'], env);
      expect(kShow.exitCode).toBe(0);
      expect(kShow.json.hasKey).toBe(false);
      expect(kShow.json.sameBaseKeyAccounts[0].account).toBe('accA');
      expect(kShow.json.next).toBe('fastgpt env key reuse accA');

      const kReuse = await runCliLocal(['--account', 'accB', 'env', 'key', 'reuse'], env);
      expect(kReuse.exitCode).toBe(0);
      expect(kReuse.json.reusedFrom).toBe('accA');
      expect(fs.readFileSync(path.join(accB, 'apikey'), 'utf8').trim()).toBe('fastgpt-sibling-secret-key-1234');
    } finally {
      delete process.env.FASTGPT_HOME;
      server.stop(true);
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
