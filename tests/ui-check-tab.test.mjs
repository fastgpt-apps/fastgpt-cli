// 画布校验的 tab 漂移：只读权限 → 前端自动切 logs tab → 以前误报 canvas_broken
//
// FastGPT 行为（pages/app/detail/index.tsx）：
//   shouldRouteReadOnlyAppToLogs({ hasWritePermission, currentTab }) → route2Tab(Logs)
// 那个页面没有画布，nodeCount 恒为 0，看起来就像「画布坏了」。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tabOfUrl } from '../lib/ui-check.mjs';

const __dir = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dir, '..');

test('tabOfUrl：解析 URL 里的 currentTab', () => {
  assert.equal(tabOfUrl('https://x/app/detail?appId=abc&currentTab=appEdit'), 'appEdit');
  assert.equal(tabOfUrl('https://x/app/detail?appId=abc&currentTab=logs'), 'logs');
  assert.equal(tabOfUrl('https://x/app/detail?appId=abc&currentTab=publish'), 'publish');
});

test('tabOfUrl：没带参数返回 null（FastGPT 默认 appEdit，放行）', () => {
  assert.equal(tabOfUrl('https://x/app/detail?appId=abc'), null);
  assert.equal(tabOfUrl(''), null);
  assert.equal(tabOfUrl(undefined), null);
});

test('tabOfUrl：非法 href 也能用正则兜底', () => {
  assert.equal(tabOfUrl('app/detail?appId=abc&currentTab=logs'), 'logs');
  assert.equal(tabOfUrl('/app/detail?appId=1&currentTab=logs#x'), 'logs');
});

test('静态断言：探测 URL 显式带 currentTab=appEdit', () => {
  const ui = fs.readFileSync(path.join(root, 'lib', 'ui-check.mjs'), 'utf8');
  assert.ok(ui.includes('/app/detail?appId=${appId}&currentTab=appEdit'),
    '显式带 tab：默认值相同，但能消除歧义并便于判断是否被路由走');
});

test('静态断言：tab 漂移单独成一个 verdict，且不阻断部署', () => {
  const ui = fs.readFileSync(path.join(root, 'lib', 'ui-check.mjs'), 'utf8');
  const block = ui.slice(ui.indexOf('const tab = tabOfUrl(href);'), ui.indexOf('const tab = tabOfUrl(href);') + 900);
  assert.ok(block.includes("verdict: 'read_only_app'"), '要有独立 verdict，不能落进 canvas_broken');
  assert.ok(/ok:\s*true/.test(block), '权限问题不该判成工作流失败（ok:true）');
  assert.ok(block.includes('fastgpt --account'), 'hint 要指向可执行动作：换有写权限的账号');
});

test('静态断言：被路由走时不再空等画布（12 次轮询）', () => {
  const ui = fs.readFileSync(path.join(root, 'lib', 'ui-check.mjs'), 'utf8');
  assert.ok(ui.includes("return t === 'logs' || t === 'publish';"),
    'waitUntil 的 predicate 要能提前识别 tab 漂移');
});

test('plugin 应用的画布用 nodeCount 判定（EXPECT_NODES 里没有「输入/输出」）', () => {
  const ui = fs.readFileSync(path.join(root, 'lib', 'ui-check.mjs'), 'utf8');
  assert.ok(ui.includes("appType = 'advanced'"), 'ui-check 要能区分 plugin 画布');
  assert.ok(ui.includes('isToolCanvas'), 'plugin 应用不能再用 nodesFound >= 2 判定');
  // build 要把 appType 传下去
  const bin = fs.readFileSync(path.join(root, 'bin', 'fastgpt.mjs'), 'utf8');
  assert.ok(bin.includes("appType: isPluginApp ? 'plugin' : 'advanced'"));
});

test('显式关闭的标签过滤（open:false + 空 conditions）不该报 no_conditions', async () => {
  const { validateTagFilter } = await import('../lib/tag-filter.mjs');
  const r = validateTagFilter({ logic: 'AND', open: false, conditions: [] });
  assert.equal(r.ok, true, JSON.stringify(r.issues));

  // 没关却空才是问题
  const bad = validateTagFilter({ logic: 'AND', open: true, conditions: [] });
  assert.ok(bad.issues.some(i => i.code === 'tag_filter_no_conditions'));
});
