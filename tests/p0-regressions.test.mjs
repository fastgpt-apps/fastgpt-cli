// 回归测试：三条 P0 级「静默失效」的防线
//
// 1. 代理旁路：Bun 的 fetch 会读 http_proxy，不加旁路会让本机 CDP 端口被代理拦截
//    → launchBrowser fail-open 静默跳过 → 画布校验假通过
// 2. 节点目录快照：单文件打包后读不到 lib/nodes.mjs 源码，必须回退内嵌快照；
//    快照与实时解析不一致 = 打包版节点清单悄悄落后
// 3. 版本号：打包后没有 package.json，doctor 不能因此抛 ENOENT
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dir = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dir, '..');

test('代理旁路：回环地址一定在 NO_PROXY 里', async () => {
  const { ensureProxyBypass, loopbackBypassed } = await import('../lib/net-env.mjs');
  ensureProxyBypass();
  assert.equal(loopbackBypassed(), true, '127.0.0.1/localhost/::1 必须旁路代理，否则 CDP 会被劫持');
  for (const h of ['127.0.0.1', 'localhost', '::1']) {
    assert.ok(process.env.NO_PROXY.split(',').includes(h), `${h} 应在 NO_PROXY 中`);
    assert.ok(process.env.no_proxy.split(',').includes(h), `${h} 应在 no_proxy 中（小写变量）`);
  }
});

test('代理旁路：私网实例自动旁路，公网域名不擅自旁路', async () => {
  const { ensureProxyBypass } = await import('../lib/net-env.mjs');
  const prev = process.env.FASTGPT_BASE;

  process.env.FASTGPT_BASE = 'http://192.168.50.9:3000';
  assert.ok(ensureProxyBypass().split(',').includes('192.168.50.9'), '私网实例不该走代理');

  process.env.FASTGPT_BASE = 'https://cloud.fastgpt.cn';
  assert.ok(!ensureProxyBypass().split(',').includes('cloud.fastgpt.cn'), '公网域名留给用户自己决定是否走代理');

  if (prev === undefined) delete process.env.FASTGPT_BASE;
  else process.env.FASTGPT_BASE = prev;
});

test('节点目录快照：与 lib/nodes.mjs 实时解析完全一致', async () => {
  const { parseNodeSource, localNodeCatalog } = await import('../lib/node-catalog.mjs');
  const { NODE_CATALOG_SNAPSHOT } = await import('../lib/node-catalog-data.mjs');

  const src = fs.readFileSync(path.join(root, 'lib', 'nodes.mjs'), 'utf8');
  const live = parseNodeSource(src);

  assert.ok(live.length >= 20, `实时解析应拿到完整节点清单，实际 ${live.length}`);
  assert.deepEqual(
    NODE_CATALOG_SNAPSHOT, live,
    '快照过期了：改了 lib/nodes.mjs 后要跑 node tools/gen-node-catalog.mjs'
  );
  // 打包场景：源码不可读时 localNodeCatalog 必须回退到快照，不能返回空数组
  assert.deepEqual(localNodeCatalog(), live);
});

test('节点目录快照：localNodeCatalog 在源码读不到时返回快照而不是空清单', async () => {
  const mod = await import('../lib/node-catalog.mjs');
  const { NODE_CATALOG_SNAPSHOT } = await import('../lib/node-catalog-data.mjs');

  // 模拟打包环境：把 nodes.mjs 临时改名，让 readFileSync 失败
  const srcPath = path.join(root, 'lib', 'nodes.mjs');
  const bakPath = srcPath + '.bak-test';
  fs.renameSync(srcPath, bakPath);
  try {
    // 重新加载模块，绕过 ESM 缓存：用 query 后缀强制新实例
    const fresh = await import(`../lib/node-catalog.mjs?t=${Date.now()}`);
    const cat = fresh.localNodeCatalog();
    assert.ok(cat.length > 0, '源码不可读时必须回退快照，不能静默返回空清单');
    assert.deepEqual(cat, NODE_CATALOG_SNAPSHOT);
    assert.ok(mod.localNodeCatalog().length > 0);
  } finally {
    fs.renameSync(bakPath, srcPath);
  }
});

test('版本号：PKG_VERSION 能取到 package.json 的版本', async () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const src = fs.readFileSync(path.join(root, 'bin', 'fastgpt.mjs'), 'utf8');
  assert.ok(!src.includes("version: JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version"),
    'doctor 不能再用裸 fs 读 package.json（打包后是 /$bunfs，会 ENOENT）');
  assert.match(src, /PKG_VERSION/, '版本号应走 PKG_VERSION 兜底逻辑');
  assert.match(src, /0\.0\.0-compiled/, '缺 package.json 时要有占位值而不是抛错');
  assert.ok(pkg.version);
});
