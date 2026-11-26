// 提交请求体回归：autoSave 与 isPublish 在服务端互斥
//
// 真实 bug：CLI 以前一次调用同时传 { isPublish: true, autoSave: true }，
// 服务端 publish.ts 里 `if (autoSave) { 存草稿; return; }` 会把 isPublish 整个忽略
// → 返回 200、画布变了、version/latest 还是旧版本、OpenAPI 跑旧参数。
import test from 'node:test';
import assert from 'node:assert/strict';
import { publishRequestBodies } from '../lib/app-publish.mjs';

const wf = {
  nodes: [{ nodeId: 'n1', flowNodeType: 'workflowStart' }],
  edges: [],
  chatConfig: { variables: [] },
  version: 'v2',
  versionName: '2026-11-25 17:00:00',
  publish: true,
};

test('publish=true → 先草稿后发布，共两次请求', () => {
  const bodies = publishRequestBodies(wf);
  assert.equal(bodies.length, 2, '必须分两次：autoSave 会 return，同一次里 isPublish 无效');

  const [draft, publish] = bodies;
  assert.equal(draft.isPublish, false);
  assert.equal(draft.autoSave, true, '第一次只存草稿，画布读的是它');

  assert.equal(publish.isPublish, true);
  assert.equal(publish.autoSave, false, '第二次必须关掉 autoSave，否则又会 return');
});

test('两次请求内容一致（nodes/edges/chatConfig/version/versionName 同源）', () => {
  const [draft, pub] = publishRequestBodies(wf);
  for (const k of ['nodes', 'edges', 'chatConfig', 'version', 'versionName']) {
    assert.deepEqual(draft[k], pub[k], `${k} 必须一致，否则发布版和草稿会不同步`);
  }
});

test('publish=false → 只发草稿（不创建发布版）', () => {
  const bodies = publishRequestBodies({ ...wf, publish: false });
  assert.equal(bodies.length, 1);
  assert.equal(bodies[0].autoSave, true);
  assert.equal(bodies[0].isPublish, false);
});

test('任何一次请求都不会同时置 true（这是原 bug 的形态）', () => {
  for (const b of publishRequestBodies(wf)) {
    assert.ok(!(b.isPublish === true && b.autoSave === true),
      'isPublish 与 autoSave 同时 true 时服务端只走 autoSave 分支并 return');
  }
});

test('version 原样透传（4.17.4 起必填，缺了整包被丢弃）', () => {
  const [draft] = publishRequestBodies({ ...wf, version: 'v7' });
  assert.equal(draft.version, 'v7');
});

test('wf build 无 appId 且同名存在 → 拦截并指向 wf update（不是静默新建/复用）', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const bin = fs.readFileSync(path.join(root, 'bin', 'fastgpt.mjs'), 'utf8');
  assert.match(bin, /if \(!f\.new\)/, '要有 --new 开关');
  assert.match(bin, /subtype: 'app_exists'/, '同名要报 app_exists 并停下');
  assert.match(bin, /要更新它：fastgpt wf update/, 'hint 要指向 wf update');
  assert.match(bin, /确实要新建/, '同时给出新建的出口（--new）');
  assert.match(bin, /本次构建失败想清理/, 'autoCreated 失败时仍要告诉人怎么删');
});

test('自动版本名是中文简短格式（便于在版本历史里辨认）', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const bin = fs.readFileSync(path.join(root, 'bin', 'fastgpt.mjs'), 'utf8');
  assert.match(bin, /return `更新 \$\{p\(d\.getMonth\(\) \+ 1\)\}/, '版本名应以「更新 MM-DD HH:mm:ss」开头');
  // 必须保留秒：同名版本被服务端去重会导致「发布成功但版本没变」
  assert.ok(bin.includes('getSeconds()'), '版本名要保留到秒，否则同一分钟两次发布会撞名');
});

test('wf update：必须带 appId，绝不新建（静态断言）', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const bin = fs.readFileSync(path.join(root, 'bin', 'fastgpt.mjs'), 'utf8');
  assert.match(bin, /async 'wf update'/, '要有 wf update 命令');
  assert.match(bin, /f\.update && !appId/, 'update 模式不允许走到自动新建分支');
  assert.match(bin, /updated: true/, '输出要能区分「更新」与「新建」');
  // 未注册到 help 就等于没有：agent 靠 help 找入口
  assert.match(bin, /'wf update': \{/, '要有 COMMAND_DOC 条目');
});
