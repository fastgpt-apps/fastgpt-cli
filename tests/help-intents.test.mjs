// 意图路由回归：agent 找入口不能靠读源码
//
// 真实观测：某 agent 一个 session 172 次 bash、46% 在读 CLI 源码、0 次执行 fastgpt
// —— 因为 help 只列命令，没回答「要读线上工作流用哪个」。这组测试锁住：
//   ① help 首屏第一字段是 intents（不是 principle）
//   ② help --brief 足够小（高频调用不烧 token）
//   ③ help <关键词> 能按意图命中
//   ④ start 每个出口都带 intents + 「不要读源码」红线
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dir = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dir, '..');
const bin = path.join(root, 'bin', 'fastgpt.mjs');

/** 空 FASTGPT_HOME，避免读到真实账号/触网 */
function runCli(args) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fg-help-'));
  try {
    const out = execFileSync(process.execPath, [bin, ...args], {
      env: { ...process.env, FASTGPT_HOME: home, FASTGPT_ACCOUNT: '' },
      encoding: 'utf8',
    });
    return JSON.parse(out);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

test('help 首屏：intents 是第一个字段，且覆盖关键意图', () => {
  const d = runCli(['help', '--brief']);
  // key 顺序即输出顺序：intents 必须排第一
  assert.equal(Object.keys(d)[0], 'intents', 'help 首屏第一个字段必须是意图路由');
  assert.ok(Array.isArray(d.intents) && d.intents.length >= 8);

  const all = d.intents.map(i => `${i.intent} ${i.cmd}`).join('\n');
  for (const [what, pattern] of [
    ['读线上工作流', /app detail/],
    ['跑一次验证', /wf check-run/],
    ['部署并验完', /wf verify/],
    ['节点字段查询', /schema/],
    ['拉前端模板', /dsl pull/],
    ['标签/权限', /ds tag/],
    ['取 modelId', /model id/],
    ['多账号', /account/],
  ]) {
    assert.match(all, pattern, `意图路由缺少「${what}」的出口`);
  }
});

test('help --brief 体积受控（高频调用不烧 token）', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fg-help2-'));
  try {
    const brief = execFileSync(process.execPath, [bin, 'help', '--brief'],
      { env: { ...process.env, FASTGPT_HOME: home }, encoding: 'utf8' }).length;
    const full = execFileSync(process.execPath, [bin, 'help'],
      { env: { ...process.env, FASTGPT_HOME: home }, encoding: 'utf8' }).length;
    assert.ok(brief < 3000, `--brief 应远小于完整 help，实际 ${brief} 字节`);
    assert.ok(full > brief * 3, '完整 help 仍保留命令组清单');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('help <关键词> 按意图命中（agent 不会背命令名）', () => {
  const a = runCli(['help', '标签过滤']);
  assert.equal(a.matched, '标签过滤');
  assert.ok(a.routes.some(r => r.cmd.includes('schema datasetSearch') || r.cmd.includes('ds tag')));

  const b = runCli(['help', '读线上工作流']);
  assert.ok(b.routes.some(r => r.cmd.includes('app detail')));
});

test('help <group> 仍走命令分组（不能被意图匹配抢走）', () => {
  const d = runCli(['help', 'wf']);
  assert.equal(d.group, 'wf');
  assert.ok(d.commands.length >= 5);
});

test('start 每个出口都带 intents 和「不要读源码」红线', () => {
  const d = runCli(['start']);   // 空 HOME → 走「未配置地址」出口
  assert.ok(d.next_command.includes('init'));
  assert.ok(Array.isArray(d.intents) && d.intents.length > 0, 'start 出口必须带意图路由');
  assert.match(d.rule.rule, /不要读 CLI 源码/);
  assert.match(d.rule.instead, /help|schema/);
});

test('源码头部都带「给 agent 的提示」（agent 读源码时也能看到该用哪个命令）', () => {
  const files = ['bin/fastgpt.mjs', ...fs.readdirSync(path.join(root, 'lib'))
    .filter(f => f.endsWith('.mjs')).map(f => path.join('lib', f))];
  const missing = files.filter(f => !fs.readFileSync(path.join(root, f), 'utf8').includes('给 AI agent 的提示'));
  assert.deepEqual(missing, [], `这些文件缺提示（跑 node tools/inject-agent-notice.mjs）：${missing.join(', ')}`);
});

test('注入脚本幂等（重复跑不会重复插入）', () => {
  const out = execFileSync(process.execPath, [path.join(root, 'tools', 'inject-agent-notice.mjs')], { encoding: 'utf8', cwd: root });
  const r = JSON.parse(out);
  assert.equal(r.added, 0, '不该再新增');
  assert.equal(r.skipped, r.total);
});
