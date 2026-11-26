// 失败归并：把「哪个会话的哪次运行、哪个节点报错」提炼出来
//
// 线上排查要跨三层（会话列表 → 会话消息 → 运行轨迹），归并逻辑抽成纯函数，
// 不联网也能测干净。
import test from 'node:test';
import assert from 'node:assert/strict';
import { extractFailures, pickLogsToTrace } from '../lib/chat-log.mjs';

const records = [
  { obj: 'Human', dataId: 'd1', time: 't1' },
  { obj: 'AI', dataId: 'd1', time: 't1' },
  { obj: 'Human', dataId: 'd2', time: 't2' },
  { obj: 'AI', dataId: 'd2', time: 't2', errorMsg: '工作流执行失败' },
  { obj: 'Human', dataId: 'd3', time: 't3' },
  { obj: 'AI', dataId: 'd3', time: 't3' },
];

const resDataById = {
  d1: [{ nodeId: 'n_start', moduleName: '流程开始' }],
  d2: [
    { nodeId: 'n_start', moduleName: '流程开始' },
    { nodeId: 'n_chat', moduleName: 'AI 对话', moduleType: 'chatNode', error: 'Model model is unavailable' },
  ],
  d3: [
    { nodeId: 'n_start', moduleName: '流程开始' },
    { nodeId: 'n_search', moduleName: '知识库搜索', moduleType: 'datasetSearchNode', error: 'datasetId 不存在' },
    { nodeId: 'n_chat', moduleName: 'AI 对话', moduleType: 'chatNode', error: 'Model model is unavailable' },
  ],
};

test('只收 AI 消息，失败的（消息级 or 节点级）才进 failures', () => {
  const { failures } = extractFailures({ records, resDataById });
  assert.equal(failures.length, 2, 'd1 正常不该出现，d2/d3 各一条');
  assert.deepEqual(failures.map(f => f.dataId), ['d2', 'd3']);
  assert.equal(failures[0].error, '工作流执行失败', '消息级 errorMsg 优先');
});

test('节点级错误全部保留（一次运行可能多个节点报错）', () => {
  const { failures } = extractFailures({ records, resDataById });
  assert.equal(failures[1].failedNodes.length, 2);
  assert.deepEqual(failures[1].failedNodes.map(n => n.nodeId), ['n_search', 'n_chat']);
});

test('byNode 按出现次数排序（哪个节点最爱炸）', () => {
  const { byNode } = extractFailures({ records, resDataById });
  assert.equal(byNode[0].nodeId, 'n_chat');
  assert.equal(byNode[0].count, 2);
  assert.equal(byNode[0].type, 'chatNode');
  assert.equal(byNode[1].count, 1);
});

test('错误信息截断到 300 字（避免把整段堆栈塞进 JSON）', () => {
  const { failures } = extractFailures({
    records: [{ obj: 'AI', dataId: 'x', errorMsg: 'E'.repeat(1000) }],
    resDataById: {},
  });
  assert.equal(failures[0].error.length, 300);
});

test('limit 限制每个会话取的失败条数', () => {
  const many = Array.from({ length: 20 }, (_, i) => ({ obj: 'AI', dataId: `d${i}`, errorMsg: 'err' }));
  const { failures } = extractFailures({ records: many, resDataById: {}, limit: 3 });
  assert.equal(failures.length, 3);
});

test('没有失败时返回空结构（不抛错）', () => {
  const { failures, byNode } = extractFailures({ records: [], resDataById: {} });
  assert.deepEqual(failures, []);
  assert.deepEqual(byNode, []);
});

test('pickLogsToTrace 只挑有报错或被踩的会话，并受 limit 约束', () => {
  const list = [
    { chatId: 'a', errorCount: 0, badFeedback: 0 },
    { chatId: 'b', errorCount: 2 },
    { chatId: 'c', badFeedback: 1 },
    { chatId: 'd', errorCount: 1 },
  ];
  assert.deepEqual(pickLogsToTrace(list).map(x => x.chatId), ['b', 'c', 'd']);
  assert.deepEqual(pickLogsToTrace(list, { limit: 1 }).map(x => x.chatId), ['b']);
  assert.deepEqual(pickLogsToTrace(list, { includeBadFeedback: false }).map(x => x.chatId), ['b', 'd']);
});
