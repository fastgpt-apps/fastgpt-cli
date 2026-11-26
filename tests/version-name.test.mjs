// 版本名摘要：把「这次改了什么」写成一句中文
//
// 动机：FastGPT 版本历史里只显示 versionName。以前是纯时间戳，翻历史看不出
// 哪次改了什么。现在 wf update 自动对比线上生成摘要。
import test from 'node:test';
import assert from 'node:assert/strict';
import { summarizeWorkflowChange } from '../lib/version-name.mjs';

const node = (nodeId, inputs = [], flowNodeType = 'answerNode') => ({ nodeId, flowNodeType, inputs });
const wf = (nodes, edges = []) => ({ nodes, edges });

test('加节点', () => {
  const r = summarizeWorkflowChange(wf([node('a')]), wf([node('a'), node('b')]));
  assert.match(r.summary, /加 1 节点/);
  assert.ok(r.details.some(d => d.includes('+ b')));
});

test('删节点', () => {
  const r = summarizeWorkflowChange(wf([node('a'), node('b')]), wf([node('a')]));
  assert.match(r.summary, /删 1 节点/);
});

test('加参数（新输入项）', () => {
  const r = summarizeWorkflowChange(
    wf([node('tp', [{ key: 'needtag', value: true }])]),
    wf([node('tp', [{ key: 'needtag', value: true }, { key: 'docType', value: '' }])]),
  );
  assert.match(r.summary, /加 1 参数/);
  assert.ok(r.details.some(d => d.includes('docType')));
});

test('改参数值', () => {
  const r = summarizeWorkflowChange(
    wf([{ nodeId: 'n', flowNodeType: 'datasetSearchNode', inputs: [{ key: 'similarity', value: 0.3 }] }]),
    wf([{ nodeId: 'n', flowNodeType: 'datasetSearchNode', inputs: [{ key: 'similarity', value: 0.42 }] }]),
  );
  assert.match(r.summary, /改 1 处/);
});

test('过滤条件条数单独统计（这类改动最容易被忽略）', () => {
  const f = n => ({ nodeId: 'n', flowNodeType: 'datasetSearchNode', inputs: [
    { key: 'collectionFilterMatch', value: { open: true, conditions: Array.from({ length: n }, (_, i) => ({ tag: `t${i}` })) } },
  ] });
  const r = summarizeWorkflowChange(wf([f(1)]), wf([f(3)]));
  assert.match(r.summary, /加 2 过滤条件/);
});

test('连线数变化', () => {
  const r = summarizeWorkflowChange(
    wf([node('a'), node('b')], [{ source: 'a', target: 'b' }]),
    wf([node('a'), node('b'), node('c')], [{ source: 'a', target: 'b' }, { source: 'b', target: 'c' }]),
  );
  assert.match(r.summary, /加 1 连线/);
});

test('没有实质变化时给「内容微调」而不是空串', () => {
  const same = wf([node('a', [{ key: 'x', value: 1 }])]);
  assert.equal(summarizeWorkflowChange(same, same).summary, '内容微调');
});

test('坐标/UI 字段变化不算改动', () => {
  const a = { nodeId: 'n', flowNodeType: 'answerNode', inputs: [{ key: 'text', value: 'hi' }] };
  const b = { nodeId: 'n', flowNodeType: 'answerNode', inputs: [{ key: 'text', value: 'hi', x: 999, y: 999, selectedType: 'textarea' }] };
  assert.equal(summarizeWorkflowChange(wf([a]), wf([b])).summary, '内容微调');
});

test('-m 像 git commit -m：优先于自动摘要（静态断言）', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const bin = fs.readFileSync(path.join(root, 'bin', 'fastgpt.mjs'), 'utf8');
  // update 与 build 都要认 -m
  assert.match(bin, /let versionName = f\.m \|\| f\.message \|\| f\.name \|\| f\.versionName;/, 'update 要优先用 -m');
  assert.match(bin, /wf\.raw\.versionName \|\| f\.m \|\| f\.message \|\| f\.versionName/, 'build 也要认 -m');
  // 自动摘要路径要提示怎么写 -m
  assert.match(bin, /想自定义版本名：fastgpt wf update/, '没写 -m 时要提示可以怎么写');
});

test('wf build --appId（更新场景）也自动生成摘要版本名（静态断言）', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const bin = fs.readFileSync(path.join(root, 'bin', 'fastgpt.mjs'), 'utf8');
  // 抽出的公共函数，update 与 build 共用
  assert.match(bin, /async function autoVersionName\(appId, nodes, edges\)/, '要有公共的摘要函数');
  // build 在「非新建」且没给版本名时用它
  assert.match(bin, /if \(!finalVersionName && !autoCreated\)/, 'build 更新场景要自动取名');
  assert.match(bin, /是在更新已有应用/, '拿不到摘要时要提示可以写 -m 或改用 wf update');
});
