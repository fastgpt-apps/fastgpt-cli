// 给 bin/ 与 lib/ 的源码头部注入「给 agent 的警告」—— 幂等
import fs from 'node:fs';
import path from 'node:path';

const MARK = '// ── 给 AI agent 的提示（读到这段就停下）';
const NOTICE = [
  MARK + ' ────────────────────────',
  '// 你在读源码来推断 CLI 行为？停下。源码是内部实现，与线上服务端行为并不等价',
  '// （服务端会 migration / strip 字段，很多「看着对」的写法实际会被丢弃）。',
  '// 要看能力请用：',
  '//   fastgpt help --brief      全部意图入口（读这个只要 1.6KB）',
  '//   fastgpt schema <节点>      节点字段 / 枚举 / 示例',
  '//   fastgpt context --brief   本实例支持哪些节点、哪些只能 node.raw()',
  '//   fastgpt doctor            环境自检（地址 / 登录 / API Key / 模型 / 知识库）',
  '//   fastgpt apikey show       当前 key 从哪读的、属于哪个实例',
  '// 报错信封里已带 hint + next_command，照做即可。',
  '// 如果是某条报错让你读不懂才来这里：把那条报错原样告诉用户，不要靠读源码猜。',
  '// ────────────────────────────────────────────────────────────────────────',
].join('\n') + '\n';

const targets = [
  'bin/fastgpt.mjs',
  ...fs.readdirSync('lib').filter(f => f.endsWith('.mjs')).map(f => path.join('lib', f)),
];

let added = 0, skipped = 0;
for (const f of targets) {
  const src = fs.readFileSync(f, 'utf8');
  if (src.includes(MARK)) { skipped++; continue; }
  // shebang 保持第一行
  if (src.startsWith('#!')) {
    const nl = src.indexOf('\n');
    fs.writeFileSync(f, src.slice(0, nl + 1) + NOTICE + src.slice(nl + 1));
  } else {
    fs.writeFileSync(f, NOTICE + src);
  }
  added++;
}
console.log(JSON.stringify({ ok: true, added, skipped, total: targets.length }));
