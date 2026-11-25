// readToken 优先级回归
//
// 真实事故：readToken 的历史兜底路径（~/.fastgpt-local）排在账号目录前面，
// 多账号下 `--account cloud` 读到 int 的 token → 注入后停在登录页 →
// ui-check 报 canvas_broken（假失败），最后靠手工对比 token 才定位。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dir = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dir, '..');
const browserUrl = path.join(root, 'lib', 'browser.mjs');

function runWithHome(home, env = {}) {
  const script = `
    const b = await import(${JSON.stringify(browserUrl)});
    console.log(JSON.stringify({ token: b.readToken(), file: b.COOKIE_FILE }));
  `;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, FASTGPT_HOME: home, FASTGPT_ACCOUNT: '', ...env },
    encoding: 'utf8',
  });
  return JSON.parse(out.trim());
}

test('有账号绑定时读账号目录的 token，不被 ~/.fastgpt-local 顶掉', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fg-token-'));
  try {
    const acc = path.join(home, 'accounts', 'cloud');
    fs.mkdirSync(acc, { recursive: true });
    fs.writeFileSync(path.join(acc, 'cookies.json'), JSON.stringify({ fastgpt_token: 'ACCOUNT_TOKEN_1' }));
    fs.writeFileSync(path.join(home, 'active'), 'cloud');

    const r = runWithHome(home);
    assert.ok(r.file.endsWith(path.join('accounts', 'cloud', 'cookies.json')));
    assert.equal(r.token, 'ACCOUNT_TOKEN_1');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('切账号读各自目录：int 与 cloud 不串区', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fg-token2-'));
  try {
    for (const [name, tok] of [['cloud', 'CLOUD_TOKEN'], ['int', 'INT_TOKEN']]) {
      const dir = path.join(home, 'accounts', name);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'cookies.json'), JSON.stringify({ fastgpt_token: tok }));
    }
    fs.writeFileSync(path.join(home, 'active'), 'cloud');

    assert.equal(runWithHome(home).token, 'CLOUD_TOKEN');
    assert.equal(runWithHome(home, { FASTGPT_ACCOUNT: 'int' }).token, 'INT_TOKEN');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('兼容自建脚本写的数组格式 [{name,value}]', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fg-token3-'));
  try {
    const acc = path.join(home, 'accounts', 'cloud');
    fs.mkdirSync(acc, { recursive: true });
    fs.writeFileSync(path.join(acc, 'cookies.json'),
      JSON.stringify([{ name: 'fastgpt_token', value: 'ARRAY_FORMAT_TOKEN', domain: '192.168.50.9' }]));
    fs.writeFileSync(path.join(home, 'active'), 'cloud');

    assert.equal(runWithHome(home).token, 'ARRAY_FORMAT_TOKEN');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('有账号但账号目录没 cookie → 返回 null，不猜别处凭据', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fg-token4-'));
  try {
    const acc = path.join(home, 'accounts', 'cloud');
    fs.mkdirSync(acc, { recursive: true });
    fs.writeFileSync(path.join(acc, 'config.json'), JSON.stringify({ base: 'https://cloud.fastgpt.cn' }));
    fs.writeFileSync(path.join(home, 'active'), 'cloud');

    assert.equal(runWithHome(home).token, null, '账号未登录就是未登录，不能拿别的目录 token 顶上');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('无账号绑定（老用户）时仍能读到基础目录的 cookie', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fg-token5-'));
  try {
    fs.writeFileSync(path.join(home, 'cookies.json'), JSON.stringify({ fastgpt_token: 'LEGACY_TOKEN' }));
    // 不写 active → 走默认账号，COOKIE_FILE 就是 <FG_BASE>/cookies.json
    assert.equal(runWithHome(home).token, 'LEGACY_TOKEN');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
