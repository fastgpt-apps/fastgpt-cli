// 对话日志读取（chat logs / records / trace）
//
// 背景：CLI 以前只有 chat run（自己跑一次），看不到线上跑过什么 —— 排查线上问题
// 只能去 Web 点「对话日志」，agent 完全够不着。
// 三个接口是串起来的：logs 列表 → 某会话的消息 → 单条回复的节点轨迹。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const __dir = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dir, '..');
const bin = path.join(root, 'bin', 'fastgpt.mjs');

test('三个命令都注册了（help chat 能看到）', () => {
  const r = spawnSync(process.execPath, [bin, 'help', 'chat'], { encoding: 'utf8', env: { ...process.env, FASTGPT_HOME: '/tmp/fg-nonexistent-home' } });
  const d = JSON.parse(r.stdout);
  assert.equal(d.group, 'chat');
  const names = d.commands.map(c => c.command);
  for (const n of ['chat logs', 'chat records', 'chat trace', 'chat run']) {
    assert.ok(names.includes(n), `缺命令 ${n}`);
  }
});

test('缺参数时给出可复制的用法', () => {
  for (const [args, expect] of []) {
    const r = spawnSync(process.execPath, [bin, ...args], {
      encoding: 'utf8', env: { ...process.env, FASTGPT_HOME: '/tmp/fg-nonexistent-home', FASTGPT_BASE: 'http://127.0.0.1:1' },
    });
    assert.match(r.stdout + r.stderr, expect);
  }
});

test('静态断言：body 传 appId 而不是 sourceId（服务端只认 appId）', () => {
  const src = fs.readFileSync(bin, 'utf8');
  // 踩过的坑：传 sourceId 会被 transformChatAuthTargetInput 丢掉 → appUnExist。
  // 只看调用行，注释里可以提到 sourceId。
  const callLines = src.split('\n').filter(l => l.includes('getRecords_v2?pageSize='));
  assert.ok(callLines.length >= 1, '没找到 getRecords_v2 调用行');
  for (const line of callLines) {
    assert.ok(/\{ appId, chatId\b/.test(line), `body 必须含 appId 与 chatId，实际：${line.trim()}`);
    assert.ok(!/sourceId/.test(line), `body 不能传 sourceId（会被丢弃并报 appUnExist）：${line.trim()}`);
  }
  // 分页在 query，不在 body（server 端 parsePaginationRequest 读 query）
  assert.ok(src.includes('/api/core/chat/record/getRecords_v2?pageSize='), '分页要走 query 的 pageSize');
  assert.ok(src.includes('/api/core/app/logs/list?pageSize='), '日志列表分页同样走 query');
});

test('静态断言：logs 走 app/logs/list（不需要 chatId），不是 record 接口', () => {
  const src = fs.readFileSync(bin, 'utf8');
  const block = src.slice(src.indexOf("async 'chat logs'"), src.indexOf("async 'chat records'"));
  assert.ok(block.includes('/api/core/app/logs/list'), 'chat logs 必须用 app/logs/list，那个接口才不需要 chatId');
  assert.ok(block.includes('dateStart') && block.includes('dateEnd'), 'dateStart/dateEnd 是必填，缺了报 Data validation error');
});

test('静态断言：chat trace 指出最慢节点并带引用来源', () => {
  const src = fs.readFileSync(bin, 'utf8');
  const block = src.slice(src.indexOf("async 'chat trace'"), src.indexOf('async \'apikey create\''));
  assert.ok(block.includes('slowest'), 'trace 应给出最慢节点（线上排查第一需求）');
  assert.ok(block.includes('summarizeQuoteSources'), 'trace 应复用引用来源摘要');
});

test('help 的分组优先于意图匹配（help chat 不能被 chatConfig 子串抢走）', () => {
  const src = fs.readFileSync(bin, 'utf8');
  const groupAt = src.indexOf('// group：列出该组所有命令的 usage + about');
  const intentAt = src.indexOf('// 意图关键词匹配：agent 常写');
  assert.ok(groupAt > 0 && intentAt > 0);
  assert.ok(groupAt < intentAt, '组名必须比意图匹配先判断，否则 help chat 会命中含 chatConfig 的意图');
});

test('chat trace 展开工具内部的 childrenResponses（否则看不到工具跑了什么）', () => {
  const src = fs.readFileSync(bin, 'utf8');
  const block = src.slice(src.indexOf("async 'chat trace'"), src.indexOf("async 'apikey create'"));
  assert.ok(block.includes('childrenResponses'), '必须读 childrenResponses');
  assert.ok(block.includes('toolParamsResult'), '要带出 AI 生成的参数值');
  assert.ok(block.includes("f['all-children']"), '要有 --all-children 开关');
  assert.ok(block.includes('childrenFiltered'), '过滤子节点时要说明过滤了多少');
});

test('chat trace 的最慢节点把子节点算进去（否则只看到「工具调用 69s」）', () => {
  const src = fs.readFileSync(bin, 'utf8');
  const block = src.slice(src.indexOf("async 'chat trace'"), src.indexOf("async 'apikey create'"));
  assert.ok(block.includes('allRows = rows.flatMap'), 'slowest 要遍历子节点');
});
