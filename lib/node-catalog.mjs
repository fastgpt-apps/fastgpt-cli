// ── 给 AI agent 的提示（读到这段就停下） ────────────────────────
// 你在读源码来推断 CLI 行为？停下。源码是内部实现，与线上服务端行为并不等价
// （服务端会 migration / strip 字段，很多「看着对」的写法实际会被丢弃）。
// 要看能力请用：
//   fastgpt help --brief      全部意图入口（读这个只要 1.6KB）
//   fastgpt schema <节点>      节点字段 / 枚举 / 示例
//   fastgpt context --brief   本实例支持哪些节点、哪些只能 node.raw()
//   fastgpt doctor            环境自检（地址 / 登录 / API Key / 模型 / 知识库）
//   fastgpt apikey show       当前 key 从哪读的、属于哪个实例
// 报错信封里已带 hint + next_command，照做即可。
// 如果是某条报错让你读不懂才来这里：把那条报错原样告诉用户，不要靠读源码猜。
// ────────────────────────────────────────────────────────────────────────
// 节点目录（node catalog）：本地节点构造器清单 + 线上节点类型清单的版本锚点与漂移检测
//
// 为什么需要：lib/nodes.mjs 的 20 个构造函数是「照某一版平台抄下来的」，
// 平台新增/改名节点后，CLI 不会自动知道——构造器里没有的节点只能手写原生 JSON，
// 字段变了则校验器仍按旧规则放行。和 ruleset.mjs 解决的是同一类问题：
//   本地知识是静态快照，平台会漂，必须让漂移可见。
//
// 两层来源（重要）：
//   · 本地清单：静态解析 lib/nodes.mjs 源码里的 flowNodeType/avatar/templateType
//     （声明式信息，不必执行构造器——有些构造器要必填参数，硬调会 throw）
//   · 线上清单：抓前端 chunk 里的 FlowNodeTypeEnum 枚举 + 节点模板 avatar
//
// 数据来源思路与 ruleset.mjs 一致：线上节点类型是从前端实际加载的 chunk 里提取的，
// 不是从 GitHub 源码抄的——因为「平台实际认哪些节点」以前端 bundle 为准。

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NODE_CATALOG_SNAPSHOT } from './node-catalog-data.mjs';

const __dir = dirname(fileURLToPath(import.meta.url));

/**
 * FastGPT 4.18 的 FlowNodeTypeEnum 全集（packages/global/core/workflow/node/constant.ts）。
 * 用途：4.18 的前端 bundle 会把枚举内联成字符串字面量，chunk 里已经搜不到
 * `FlowNodeTypeEnum.xxx` 这种引用 —— 只按那个正则抓会得到 0 个类型。
 * 用这份清单去 chunk 文本里匹配 `"<type>"` / `'<type>'`，才能知道实例真正支持哪些节点。
 */
export const FLOW_NODE_TYPES = [
  'emptyNode', 'globalVariable', 'comment',
  'workflowStart', 'chatNode',
  'datasetSearchNode', 'datasetConcatNode',
  'answerNode', 'classifyQuestion', 'contentExtract', 'httpRequest468',
  'pluginInput', 'pluginOutput', 'cfr', 'agent', 'tools', 'stopTool', 'toolParams',
  'ifElseNode', 'variableUpdate', 'code', 'textEditor', 'customFeedback',
  'readFiles', 'userSelect', 'loop', 'loopStart', 'loopEnd',
  'parallelRun', 'loopRun', 'loopRunStart', 'loopRunBreak',
  'formInput', 'tool', 'toolSet',
  'appModule', 'pluginModule', 'app',
];

/** 我校准节点目录时，目标实例的版本 */
export const NODE_CATALOG_CALIBRATED_WITH = '4.17.3';

/**
 * 从 nodes.mjs 源码文本解析节点构造器清单。
 * 返回 [{ ctor, flowNodeType, avatar, templateType }]
 * 只读文本、不执行——避免必填参数构造器 throw。
 * @param {string} src nodes.mjs 源码全文
 */
export function parseNodeSource(src) {
  // 先按构造器切块：`  xxx(id, {...}) {` 直到下一个同级 `  yyy(`
  const methodRe = /^  ([a-zA-Z][a-zA-Z0-9_]*)\(id,\s*\{/gm;
  const starts = [];
  let m;
  while ((m = methodRe.exec(src)) !== null) starts.push({ ctor: m[1], at: m.index });

  const out = [];
  for (let i = 0; i < starts.length; i++) {
    const { ctor, at } = starts[i];
    if (ctor === 'raw') continue;   // raw 是透传，不产生固定节点类型
    const end = i + 1 < starts.length ? starts[i + 1].at : src.length;
    const block = src.slice(at, end);
    const ft = /flowNodeType:\s*'([A-Za-z0-9_]+)'/.exec(block);
    if (!ft) continue;
    const avatar = /avatar:\s*'([^']+)'/.exec(block);
    const template = /templateType:\s*'([^']+)'/.exec(block);

    // 参数表：从签名 `ctor(id, { a, b = 1, c })` 里取。无默认值 = 必填。
    // agent 最常踩的就是「漏了必填参数 → 构造器 throw 或生成空节点」，所以单列出来。
    const sig = new RegExp(`^  ${ctor}\\(id,\\s*\\{([\\s\\S]*?)\\}\\s*(?:=\\s*\\{\\})?\\)`, 'm').exec(block);
    const params = [];
    if (sig) {
      const body = sig[1];
      // 按顶层逗号切（忽略解构里的逗号：用括号深度计数）
      let depth = 0, cur = '';
      const parts = [];
      for (const ch of body) {
        if ('{[('.includes(ch)) depth++;
        else if ('}])'.includes(ch)) depth--;
        if (ch === ',' && depth === 0) { parts.push(cur); cur = ''; } else cur += ch;
      }
      if (cur.trim()) parts.push(cur);
      for (const raw of parts) {
        const m2 = /^\s*([A-Za-z_$][\w$]*)\s*(?::\s*([A-Za-z_$][\w$]*))?\s*(=\s*([\s\S]+))?\s*$/.exec(raw);
        if (!m2) continue;
        const name = m2[2] || m2[1];
        if (['x', 'y', 'name'].includes(name)) continue;   // 布局/命名类，不重要
        // 注意：源码里「没给默认值」不等于逻辑必填（有些参数在函数体里判空）。
        // 所以字段叫 noDefault，别用 required 误导 agent。
        params.push({ name, noDefault: m2[3] === undefined });
      }
    }

    out.push({
      ctor,
      flowNodeType: ft[1],
      avatar: avatar ? avatar[1] : null,      // null = 动态（如 pluginModule 由参数决定）
      templateType: template ? template[1] : null,
      params,
    });
  }
  return out;
}

/**
 * 本地节点构造器清单。
 * 源码模式 → 实时读 lib/nodes.mjs 解析（永远跟代码同步）；
 * 单文件/打包模式 → 源码文件不在磁盘上（Bun 的 /$bunfs），回退内嵌快照。
 * 两条路径的一致性由 tests/node-catalog.test.mjs 把关。
 */
export function localNodeCatalog() {
  let src = null;
  try { src = readFileSync(join(__dir, 'nodes.mjs'), 'utf8'); } catch { /* 打包后读不到，走快照 */ }
  if (src) {
    const parsed = parseNodeSource(src);
    if (parsed.length) return parsed;
  }
  return NODE_CATALOG_SNAPSHOT.map(n => ({ ...n }));
}

/**
 * 与线上节点类型清单比对。
 * @param {object} p
 * @param {Array<string>} p.onlineTypes   线上 FlowNodeTypeEnum 的所有值（如 workflowStart/chatNode/...）
 * @param {Array<{ctor,flowNodeType,avatar,templateType}>} [p.local] 本地清单，缺省自动解析
 * @param {string} [p.targetVersion]      目标实例版本（用于对照锚点）
 * @returns 漂移报告
 */
export function compareNodeCatalog({ onlineTypes = [], local = null, targetVersion = null } = {}) {
  const localCat = local || localNodeCatalog();
  const localTypes = new Set(localCat.map(n => n.flowNodeType));
  const online = new Set(onlineTypes);

  // 线上有、本地构造器无 → 只能手写原生 JSON，CLI 帮不上忙（最该知道的）
  const missingLocal = [...online].filter(t => !localTypes.has(t)).sort();
  // 本地有、线上无 → 构造器可能已过期（平台删了节点 / 改名）
  const extraLocal = [...localTypes].filter(t => !online.has(t)).sort();

  const versionMatch = targetVersion === NODE_CATALOG_CALIBRATED_WITH;
  return {
    calibratedWith: NODE_CATALOG_CALIBRATED_WITH,
    targetVersion: targetVersion || 'unknown',
    versionMatch,
    localCount: localTypes.size,
    onlineCount: online.size,
    coveredCount: [...localTypes].filter(t => online.has(t)).length,
    // missingLocal 是重点：这些节点你只能用 node.raw() 手拼，且没有任何构造期保护
    missingLocal,
    extraLocal,
    verdict: missingLocal.length === 0 && extraLocal.length === 0 ? 'aligned' : 'drift',
    hint: missingLocal.length
      ? `线上有 ${missingLocal.length} 种节点本地没有构造器：${missingLocal.join(', ')}。这些只能用 node.raw() 手拼，建议按需补进 lib/nodes.mjs`
      : extraLocal.length
        ? `本地有 ${extraLocal.length} 种节点线上枚举里没见到：${extraLocal.join(', ')}。可能是平台改名/删除，或该版本未启用，建议核实`
        : '本地构造器覆盖与线上节点枚举一致',
  };
}

/** 重新校准的操作步骤（给人/agent 看，不自动改代码） */
export function calibrateNodeCatalog() {
  return {
    steps: [
      '1. 打开目标实例任意工作流编辑器（触发前端 chunk 加载）',
      '2. 用 CDP 抓 performance.getEntriesByType("resource") 里所有 .js URL（或运行 fastgpt wf nodes）',
      '3. 在 chunk 里 grep "FlowNodeTypeEnum\\." 得到该实例的节点类型全集；grep "core/workflow/template/" 得到 avatar 清单',
      '4. 对比本命令报出的 missingLocal，逐个决定是否在 lib/nodes.mjs 补构造器',
      '5. 更新 NODE_CATALOG_CALIBRATED_WITH 为目标实例 systemVersion',
    ],
    why: '节点类型和字段是平台行为的一部分，平台升级会漂；本地构造器表必须有版本锚点，否则会静默失准',
  };
}

/** 从一批 chunk 文本里提取线上节点类型清单（供 CDP 抓取后调用） */
export function extractOnlineNodeTypes(chunkTexts = []) {
  const types = new Set();
  const avatars = new Set();
  for (const t of chunkTexts) {
    // ① 老版本：FlowNodeTypeEnum.xxx 引用还在
    for (const m of t.matchAll(/FlowNodeTypeEnum\.([A-Za-z][A-Za-z0-9_]*)/g)) types.add(m[1]);
    // ② 4.18+：枚举被内联成字符串字面量，按已知清单匹配（漏了这个会抓到 0 个类型）
    for (const name of FLOW_NODE_TYPES) {
      if (t.includes(`"${name}"`) || t.includes(`'${name}'`)) types.add(name);
    }
    // ③ avatar 清单：core/workflow/template/xxx（前端模板目录，能反推有哪些节点实现）
    for (const m of t.matchAll(/core\/workflow\/template\/([A-Za-z0-9_]+)/g)) avatars.add(m[1]);
  }
  return { types: [...types].sort(), avatars: [...avatars].sort() };
}
