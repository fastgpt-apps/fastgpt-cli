// modelId 账号级缓存：命中 / 失效 / 隔离
//
// 背景：FastGPT 没有 API 能列 modelId，只能遍历应用详情反查（每个应用一次请求）。
// 缓存放 <账号 HOME>/models.json，必须满足三条：
//   ① 同一账号同实例重复调用不触网
//   ② base 变了（同账号切实例）必须失效，否则会拿到另一个实例的 modelId
//   ③ 不同账号目录互不串区
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dir = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dir, '..');
const libUrl = path.join(root, 'lib', 'model-catalog.mjs');

/** 在独立 FASTGPT_HOME 下跑一段脚本，返回 stdout 的 JSON */
function runInHome(home, code, env = {}) {
  const script = `
    const m = await import(${JSON.stringify(libUrl)});
    const fs = await import('node:fs');
    ${code}
  `;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, FASTGPT_HOME: home, ...env },
    encoding: 'utf8',
  });
  return JSON.parse(out.trim());
}

function tmpHome(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `fg-${tag}-`));
  return dir;
}

test('缓存往返：写入后能命中，带 base 与时间戳', () => {
  const home = tmpHome('cache');
  try {
    const r = runInHome(home, `
      m.writeModelCache('https://cloud.fastgpt.cn', [{ modelId: '6aa76eafe68a8fdb0511b79f', fromApp: 'demo', node: 'n1' }]);
      const st = m.modelCacheStatus({ base: 'https://cloud.fastgpt.cn' });
      console.log(JSON.stringify({
        hit: st.hit, count: st.models.length, id: st.models[0].modelId,
        path: m.modelCachePath(), fileMode: (fs.statSync(m.modelCachePath()).mode & 0o777).toString(8)
      }));
    `);
    assert.equal(r.hit, true);
    assert.equal(r.count, 1);
    assert.equal(r.id, '6aa76eafe68a8fdb0511b79f');
    assert.ok(r.path.startsWith(home), '缓存必须落在当前账号 HOME 内');
    assert.equal(r.fileMode, '600', '含 modelId 的缓存按凭据同级别处理（600）');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('base 变更 → 失效（同账号切实例不能复用旧 modelId）', () => {
  const home = tmpHome('base');
  try {
    const r = runInHome(home, `
      m.writeModelCache('https://cloud.fastgpt.cn', [{ modelId: 'a'.repeat(24), fromApp: 'x', node: 'n' }]);
      console.log(JSON.stringify({
        same: m.modelCacheStatus({ base: 'https://cloud.fastgpt.cn' }).hit,
        other: m.modelCacheStatus({ base: 'http://192.168.50.9:3000' }),
      }));
    `);
    assert.equal(r.same, true);
    assert.equal(r.other.hit, false);
    assert.equal(r.other.reason, 'base_changed');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('TTL 过期 → 失效；TTL=0 → 禁用缓存；refresh → 失效', () => {
  const home = tmpHome('ttl');
  try {
    const r = runInHome(home, `
      m.writeModelCache('https://x.test', [{ modelId: 'b'.repeat(24), fromApp: 'y', node: 'n' }]);
      // 手动把时间戳拨回 2 小时前
      const p = m.modelCachePath();
      const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
      raw.scannedAt = new Date(Date.now() - 2 * 3600 * 1000).toISOString();
      fs.writeFileSync(p, JSON.stringify(raw));
      console.log(JSON.stringify({
        expired: m.modelCacheStatus({ base: 'https://x.test' }).reason,
      }));
    `);
    assert.equal(r.expired, 'expired');

    const r2 = runInHome(home, `
      console.log(JSON.stringify({ disabled: m.modelCacheStatus({ base: 'https://x.test' }).reason }));
    `, { FASTGPT_MODEL_CACHE_TTL: '0' });
    assert.equal(r2.disabled, 'disabled');

    const r3 = runInHome(home, `
      m.writeModelCache('https://x.test', [{ modelId: 'c'.repeat(24), fromApp: 'y', node: 'n' }]);
      console.log(JSON.stringify({ refresh: m.modelCacheStatus({ base: 'https://x.test', refresh: true }).reason }));
    `);
    assert.equal(r3.refresh, 'refresh');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('账号隔离：两个 HOME 的缓存互不可见', () => {
  const homeA = tmpHome('accA');
  const homeB = tmpHome('accB');
  try {
    runInHome(homeA, `
      m.writeModelCache('https://cloud.fastgpt.cn', [{ modelId: 'd'.repeat(24), fromApp: 'A', node: 'n' }]);
      console.log(JSON.stringify({}));
    `);
    const b = runInHome(homeB, `
      console.log(JSON.stringify({ status: m.modelCacheStatus({ base: 'https://cloud.fastgpt.cn' }) }));
    `);
    assert.equal(b.status.hit, false);
    assert.equal(b.status.reason, 'missing', '账号 B 不能看到账号 A 的 modelId 缓存');

    const a = runInHome(homeA, `
      console.log(JSON.stringify({ hit: m.modelCacheStatus({ base: 'https://cloud.fastgpt.cn' }).hit }));
    `);
    assert.equal(a.hit, true);
  } finally {
    fs.rmSync(homeA, { recursive: true, force: true });
    fs.rmSync(homeB, { recursive: true, force: true });
  }
});

test('clearModelCache 删除后回到 missing', () => {
  const home = tmpHome('clear');
  try {
    const r = runInHome(home, `
      m.writeModelCache('https://x.test', []);
      const before = m.modelCacheStatus({ base: 'https://x.test' }).hit;
      const removed = m.clearModelCache();
      const after = m.modelCacheStatus({ base: 'https://x.test' });
      console.log(JSON.stringify({ before, removed, after: after.reason }));
    `);
    assert.equal(r.before, true);
    assert.equal(r.removed, true);
    assert.equal(r.after, 'missing');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
