// 构建上下文包：写 DSL 前一次性知道「环境支持什么、我能用什么」
//
// 数据源两个：本地构造器（静态解析 lib/nodes.mjs）+ 线上节点枚举
// （wf nodes 写的 <HOME>/node-catalog.json 缓存，避免 context 自己起 Chrome）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { extractOnlineNodeTypes, localNodeCatalog } from '../lib/node-catalog.mjs';

const __dir = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dir, '..');
const bin = path.join(root, 'bin', 'fastgpt.mjs');

function run(args, env = {}) {
  const r = spawnSync(process.execPath, [bin, ...args], {
    encoding: 'utf8',
    env: { ...process.env, FASTGPT_HOME: env.FASTGPT_HOME ?? '/tmp/fg-ctx-none', ...env },
  });
  return { json: (() => { try { return JSON.parse(r.stdout); } catch { return null; } })(), raw: r.stdout + r.stderr, status: r.status };
}

test('无缓存也能用：说明怎么补线上清单（只给三样，不重复 schema）', () => {
  const { json } = run(['context', '--brief']);
  assert.equal(json.ok, true);
  assert.equal(json.online.count, 0);
  assert.ok(json.online.hint);
  // 字段/参数细节归 schema，自动修复归 build，这里不该再重复一遍
  assert.equal(json.constructors, undefined);
  assert.equal(json.contracts, undefined);
});

test('有缓存时给出线上枚举与「缺构造器」清单', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fg-ctx-'));
  try {
    const acc = path.join(home, 'accounts', 'cloud');
    fs.mkdirSync(acc, { recursive: true });
    fs.writeFileSync(path.join(acc, 'config.json'), JSON.stringify({ base: 'https://cloud.fastgpt.cn' }));
    fs.writeFileSync(path.join(acc, 'node-catalog.json'), JSON.stringify({
      base: 'https://cloud.fastgpt.cn', systemVersion: '4.18.0.3',
      scannedAt: '2026-11-26T00:00:00Z',
      // 注意：formInput/userSelect/datasetConcat/stopTool 已经有构造器了，
      // 这里改用确实还没构造器的类型（loop / toolSet）
      types: ['workflowStart', 'datasetSearchNode', 'chatNode', 'loop', 'toolSet'],
    }));
    fs.writeFileSync(path.join(home, 'active'), 'cloud');

    const { json } = run(['context', '--brief'], { FASTGPT_HOME: home });
    assert.equal(json.online.count, 5);
    assert.deepEqual(json.env, { base: 'https://cloud.fastgpt.cn', account: 'cloud', systemVersion: '4.18.0.3' });
    // 这里的类型要么已有构造器（datasetSearchNode/chatNode/toolSet），
    // 要么属于 deprecated（loop）→ missing 应为空，loop 落到 deprecatedTypes
    assert.deepEqual(json.missingConstructors, []);
    assert.ok(json.deprecatedTypes.some(d => d.type === 'loop'));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('--node 给出参数表（含 noDefault 标记）', () => {
  const { json } = run(['context', '--node', 'datasetSearch']);
  assert.equal(json.node.ctor, 'datasetSearch');
  const names = json.node.params.map(p => p.name);
  for (const k of ['datasets', 'question', 'tagFilter', 'authTmbId']) assert.ok(names.includes(k), `缺参数 ${k}`);
  const question = json.node.params.find(p => p.name === 'question');
  assert.equal(question.noDefault, true, 'question 源码里无默认值');
  const datasets = json.node.params.find(p => p.name === 'datasets');
  assert.equal(datasets.noDefault, false, '有默认值的不该标成必填');
});

test('不存在的节点：报错并给出可用清单', () => {
  const { raw, status } = run(['context', '--node', 'notARealNode']);
  assert.notEqual(status, 0);
  assert.match(raw, /没有叫 notARealNode 的构造器/);
  assert.match(raw, /datasetSearch/);
});

test('online 抓取仍交给 wf nodes（避免 context 静默等 10~20s）', () => {
  const { json } = run(['context', '--online']);
  assert.equal(json.ok, false);
  assert.match(json.error, /wf nodes/);
});

test('静态断言：wf nodes 会把结果写成缓存', () => {
  const src = fs.readFileSync(bin, 'utf8');
  assert.ok(src.includes("path.join(HOME, 'node-catalog.json')"), 'wf nodes 应写缓存供 context 秒读');
  assert.ok(src.includes('if (!incomplete)'), '扫描不完整时不该写缓存（会把缺失节点全判成没有）');
});

test('节点类型提取兼容 4.18 的字符串字面量（枚举被内联）', () => {
  const r = extractOnlineNodeTypes(['x.type="datasetSearchNode";y="chatNode";core/workflow/template/datasetSearch']);
  assert.ok(r.types.includes('datasetSearchNode'));
  assert.ok(r.types.includes('chatNode'));
  assert.ok(r.avatars.includes('datasetSearch'));
});
