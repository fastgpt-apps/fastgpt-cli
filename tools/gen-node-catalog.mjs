// 生成 lib/node-catalog-data.mjs（节点清单快照）。
//
// 为什么需要：单文件打包（bun build --compile）后，运行时读不到 lib/nodes.mjs 源码，
// localNodeCatalog() 会退回这份内嵌快照。源码模式仍走实时解析，所以：
//   · 改了 lib/nodes.mjs → 必须重跑本脚本，否则打包版会落后
//   · tests/node-catalog.test.mjs 会断言「实时解析 === 快照」，忘了跑会红
//
// 用法：node tools/gen-node-catalog.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseNodeSource } from '../lib/node-catalog.mjs';

const __dir = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dir, '..');

const srcPath = path.join(root, 'lib', 'nodes.mjs');
const outPath = path.join(root, 'lib', 'node-catalog-data.mjs');

const catalog = parseNodeSource(fs.readFileSync(srcPath, 'utf8'));
if (!catalog.length) {
  console.error('解析 lib/nodes.mjs 得到 0 个节点，拒绝写入（正则或文件结构变了？）');
  process.exit(1);
}

// 注意：params 也要带上 —— 快照要和实时解析完全一致（tests/p0-regressions 会比对）
const body = catalog
  .map(n => `  { ctor: ${JSON.stringify(n.ctor)}, flowNodeType: ${JSON.stringify(n.flowNodeType)}, `
    + `avatar: ${JSON.stringify(n.avatar)}, templateType: ${JSON.stringify(n.templateType)}, `
    + `params: ${JSON.stringify(n.params || [])} }`)
  .join(',\n');

const file = `// 由 tools/gen-node-catalog.mjs 从 lib/nodes.mjs 生成，请勿手改。
// 用途：单文件打包后源码不可读时的回退清单；改动 lib/nodes.mjs 后重跑生成脚本。
export const NODE_CATALOG_SNAPSHOT = [
${body},
];
`;

fs.writeFileSync(outPath, file, 'utf8');
console.log(JSON.stringify({ ok: true, nodes: catalog.length, out: path.relative(root, outPath) }));
