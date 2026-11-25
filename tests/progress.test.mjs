// 进度输出回归：agent 靠 stderr 判断「在跑」还是「卡死」
//
// 动机：wf build / verify / check-run 全链 3~60s，以前中途一句话都不打，
// agent 只能写 `(cmd > log 2>&1 &) ; sleep 45 ; cat log` 这种绕过 —— 既慢又容易误判。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createProgress } from '../lib/progress.mjs';

const __dir = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dir, '..');

/** 捕获 stderr 写入 */
function capture(fn) {
  const chunks = [];
  const orig = process.stderr.write;
  process.stderr.write = (s) => { chunks.push(String(s)); return true; };
  try { fn(); } finally { process.stderr.write = orig; }
  return chunks.join('');
}

test('默认输出到 stderr，带命令行前缀与耗时', () => {
  const out = capture(() => {
    const p = createProgress('wf build');
    p('提交工作流', '3 节点');
  });
  assert.match(out, /^· wf build: 提交工作流 \[\d+ms\] — 3 节点/m);
});

test('FASTGPT_NO_PROGRESS=1 时不输出（CI/管道场景）', () => {
  const prev = process.env.FASTGPT_NO_PROGRESS;
  process.env.FASTGPT_NO_PROGRESS = '1';
  try {
    const out = capture(() => createProgress('wf build')('不该出现'));
    assert.equal(out, '');
  } finally {
    if (prev === undefined) delete process.env.FASTGPT_NO_PROGRESS;
    else process.env.FASTGPT_NO_PROGRESS = prev;
  }
});

test('enabled:false 等价于 --quiet', () => {
  const out = capture(() => createProgress('wf verify', { enabled: false })('静默'));
  assert.equal(out, '');
});

test('elapsed 单调递增（用于「卡在哪一步」的判断）', async () => {
  const p = createProgress('x', { enabled: false });
  const a = p.elapsed();
  await new Promise(r => setTimeout(r, 15));
  assert.ok(p.elapsed() >= a);
});

test('静态断言：关键长命令都接入了进度（防回归）', () => {
  const bin = fs.readFileSync(path.join(root, 'bin', 'fastgpt.mjs'), 'utf8');
  for (const label of ['wf verify', 'wf check-run']) {
    assert.ok(bin.includes(`createProgress('${label}'`), `${label} 缺少阶段进度输出`);
  }
  // build 与 check 共用一个实现，label 按实际命令切换
  assert.ok(bin.includes("createProgress(f.check ? 'wf check' : 'wf build'"), 'wf build/check 缺少阶段进度输出');
  // ui-check 的轮询要能回报进度（否则画布慢时仍无反馈）
  assert.ok(bin.includes('progress: (m, extra) => prog('), 'ui-check 未接进度回调');
});

test('静态断言：不再有「固定 sleep 等部署」这种盲等', () => {
  const bin = fs.readFileSync(path.join(root, 'bin', 'fastgpt.mjs'), 'utf8');
  const fixedSleeps = bin.match(/setTimeout\(r,\s*\d{3,}\)/g) || [];
  // 允许的只剩：重试退避（1500 * (attempt+1) 那类不是字面量）与轮询间隔常量
  assert.ok(!bin.includes('setTimeout(r, 1200)'), '发布后回读不该再固定等 1200ms，改为轮询');
});

test('静态断言：wf check 是 build --dry-run 的同一实现（不允许两份逻辑）', () => {
  const bin = fs.readFileSync(path.join(root, 'bin', 'fastgpt.mjs'), 'utf8');
  assert.match(bin, /async 'wf check'\(args, f\) \{\s*\n\s*return commands\['wf build'\]\(args, \{ \.\.\.f, check: true, 'dry-run': true \}\);/,
    'wf check 必须转调 wf build，否则两份校验逻辑迟早漂移');
  // 真 build 与 dry-run 共用同一份 verified 明细
  assert.ok(bin.includes('const verified = {'), 'verified 明细应提到分支外，dry-run 与真 build 共用');
});

test('静态断言：ui-check 不再死等 8 秒首帧', () => {
  const ui = fs.readFileSync(path.join(root, 'lib', 'ui-check.mjs'), 'utf8');
  assert.ok(!/const baseWait = Math\.min\(headlessWait,/.test(ui),
    '首帧等待应限制在 2s 内，剩下的交给 waitUntil 轮询');
  assert.ok(ui.includes('Math.min(headlessWait, 2000)'));
});
