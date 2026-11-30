// apikey 路径解析：账号隔离 + 自证
//
// 真实事故：agent 在 ~ 下跑 `--account int chat run`，CLI 静默 fallback 到
// ~/.fastgpt/apikey（cloud 的 key）→ 打 int 实例返回 HTTP 200 + 空回答 →
// notice 却说「应用未发布 / 节点未配置模型」→ agent 顺着错误方向查了 20 多步，
// 最后去 grep 前端 chunk 找 apikey 接口。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dir = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dir, '..');
const bin = path.join(root, 'bin', 'fastgpt.mjs');

function run(args, env = {}, cwd = root) {
  const r = spawnSync(process.execPath, [bin, ...args], { encoding: 'utf8', cwd, env: { ...process.env, ...env } });
  try { return JSON.parse(r.stdout); } catch { return { raw: r.stdout + r.stderr }; }
}

test('有账号时不再 fallback 到 cwd 的 .fastgpt/apikey', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fg-key-'));
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'fg-cwd-'));
  try {
    // 账号目录没有 key，但 cwd 有旧 key
    const acc = path.join(home, 'accounts', 'int');
    fs.mkdirSync(acc, { recursive: true });
    fs.writeFileSync(path.join(acc, 'config.json'), JSON.stringify({ base: 'http://127.0.0.1:1' }));
    fs.writeFileSync(path.join(home, 'active'), 'int');
    fs.mkdirSync(path.join(work, '.fastgpt'), { recursive: true });
    fs.writeFileSync(path.join(work, '.fastgpt', 'apikey'), 'fastgpt-LEGACY');

    const r = run(['apikey', 'show'], { FASTGPT_HOME: home }, work);
    assert.equal(r.ok, false, '有账号但账号目录没 key → 不该偷偷用 cwd 的旧 key');
    assert.equal(r.source, 'none');
    assert.match(r.hint, /apikey create/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(work, { recursive: true, force: true });
  }
});

test('没有账号绑定时仍可用 cwd 的旧 key（向后兼容）', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fg-key2-'));
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'fg-cwd2-'));
  try {
    fs.mkdirSync(path.join(work, '.fastgpt'), { recursive: true });
    fs.writeFileSync(path.join(work, '.fastgpt', 'apikey'), 'fastgpt-LEGACY');
    const r = run(['apikey', 'show'], { FASTGPT_HOME: home }, work);
    assert.equal(r.ok, true);
    assert.equal(r.source, 'legacy-cwd');
    assert.ok(r.warn, '旧机制要给警告：换实例会静默用错 key');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(work, { recursive: true, force: true });
  }
});

test('apikey show 给出路径/来源/账号/实例/前缀（不泄露完整 key）', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fg-key3-'));
  try {
    const acc = path.join(home, 'accounts', 'int');
    fs.mkdirSync(acc, { recursive: true });
    fs.writeFileSync(path.join(acc, 'config.json'), JSON.stringify({ base: 'http://192.168.50.9:3000' }));
    fs.writeFileSync(path.join(acc, 'apikey'), 'fastgpt-ABCDEFGH1234567890', { mode: 0o600 });
    fs.writeFileSync(path.join(home, 'active'), 'int');

    const r = run(['apikey', 'show'], { FASTGPT_HOME: home });
    assert.equal(r.ok, true);
    assert.equal(r.account, 'int');
    assert.equal(r.base, 'http://192.168.50.9:3000');
    assert.equal(r.source, 'account');
    assert.equal(r.mode, '600');
    assert.ok(r.prefix.endsWith('…'), '只给前缀');
    assert.ok(!JSON.stringify(r).includes('1234567890'), '不能输出完整 key');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('doctor 有 API Key 检查项（缺 key 时给 fix）', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fg-key4-'));
  try {
    const acc = path.join(home, 'accounts', 'int');
    fs.mkdirSync(acc, { recursive: true });
    fs.writeFileSync(path.join(acc, 'config.json'), JSON.stringify({ base: 'http://127.0.0.1:1' }));
    fs.writeFileSync(path.join(home, 'active'), 'int');
    const r = run(['doctor'], { FASTGPT_HOME: home });
    const k = (r.checks || []).find(c => c.check === 'API Key');
    assert.ok(k, 'doctor 必须有 API Key 项');
    assert.equal(k.ok, false);
    assert.match(String(k.fix || k.detail), /apikey create/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
