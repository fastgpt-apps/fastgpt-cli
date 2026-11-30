#!/usr/bin/env node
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
// FastGPT CLI — agent 友好的管理工具
// 通用约定：所有命令输出 JSON，错误以非零退出码返回
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { client, whoami, FastGPTError, isConfigured, saveConfig, getBase, CONFIG_PATH, HOME, ACCOUNT } from '../lib/client.mjs';
import { listAccounts, resolveAccount, activeAccount, setActiveAccount, clearActiveAccount, linkProject, unlinkProject, accountExists, assertAccountName, accountsDir, FG_BASE, accountFromProject, accountFromArgv } from '../lib/account.mjs';
import { cliError, exitCodeFor, isCliError, BASE_PRESETS, WEBSITE_TO_PRESET, Notice, withNotice } from '../lib/errors.mjs';
import { setBlock, getBlock, clearBlock, blockEnvelope } from '../lib/blocker.mjs';
import { updateCollaborators, RESOURCES } from '../lib/collaborators.mjs';
import { ensureAuth, scanLogin, resumeScan, passwordLogin, checkAuth, isAuthError } from '../lib/auth.mjs';
import { node } from '../lib/nodes.mjs';
import { edge, validateWorkflow, normalizeWorkflow, collectDatasetRefs, judgeDatasetRefs } from '../lib/validate.mjs';
import { diffWorkflow } from '../lib/diff.mjs';
import { checkCanvas } from '../lib/ui-check.mjs';
import { readToken } from '../lib/browser.mjs';
import { launchBrowser as launchBrowserEngine, sleep as sleepMs } from '../lib/browser.mjs';
import { localNodeCatalog, compareNodeCatalog, calibrateNodeCatalog, extractOnlineNodeTypes, NODE_CATALOG_CALIBRATED_WITH } from '../lib/node-catalog.mjs';
import { inputSchemaToParams, outputSchemaToOutputs, toolDetailToPluginSpec, describeParams } from '../lib/plugin.mjs';
import { buildSnapshot, diffSnapshot } from '../lib/dsl-snapshot.mjs';
import { compareRuleset, calibrateRuleset, DIAGNOSTIC_CODES } from '../lib/ruleset.mjs';
import { DEFECTS, localJudge, remoteJudge, reconcile } from '../lib/wf-diff.mjs';
import { readImportManifest, loadDatasetRoutes, prepareImportJobs, executeTaggedImport, normalizeImportPath, resolveDatasetId, selectManifestRecordsForRoot, applyImportDatasetId, resolveImportStatePath } from '../lib/import-tagged.mjs';
import { ensureProxyBypass, loopbackBypassed } from '../lib/net-env.mjs';
import { modelCacheStatus, writeModelCache, readModelCache, clearModelCache, modelCachePath, modelCacheTtlMs } from '../lib/model-catalog.mjs';
import { validateTagFilter, collectTagFilters, TAG_OPERATORS, FIELD_OPERATORS, TAG_TYPES, UI_TAG_TYPES } from '../lib/tag-filter.mjs';
import { publishRequestBodies } from '../lib/app-publish.mjs';
import { summarizeWorkflowChange } from '../lib/version-name.mjs';
import { createProgress } from '../lib/progress.mjs';
import { extractFailures, pickLogsToTrace } from '../lib/chat-log.mjs';

const out = o => console.log(JSON.stringify(o, null, 2));

/**
 * 版本号：源码模式读 package.json；打成单文件后文件系统里没有它（Bun 的 /$bunfs）
 * → 退到编译期内联的 json import，再不行给占位值，不能因此崩掉 doctor。
 */
const PKG_VERSION = await (async () => {
  try {
    const { default: pkg } = await import('../package.json', { with: { type: 'json' } });
    if (pkg?.version) return pkg.version;
  } catch { /* Node 18 不支持 import attributes，走下面的 fs 读 */ }
  try {
    return JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
  } catch {
    return '0.0.0-compiled';   // 单文件编译且未内联时的兜底：宁可显示占位值也不能抛 ENOENT
  }
})();

// 画布校验指纹：只取影响渲染的结构（节点类型/输入项 key 与类型/modelId/连线/应用配置），
// 排除 prompt 等文本内容 —— 改提示词不该触发 9 秒的画布重校验。
const canvasFingerprint = async (appId, nodes, edges, chatConfig) => {
  const crypto = await import('node:crypto');
  const shape = {
    nodes: (nodes || []).map(n => ({
      t: n.flowNodeType, id: n.nodeId,
      k: (n.inputs || []).map(i => `${i.key}:${i.valueType || ''}`),
      m: (n.inputs || []).find(i => i.key === 'modelId')?.value || '',
      o: (n.outputs || []).map(o => `${o.key}:${o.valueType || ''}`),
    })),
    edges: (edges || []).map(e => `${e.source}>${e.target}:${e.sourceHandle || ''}`),
    cfg: chatConfig || {},
  };
  return crypto.createHash('sha1').update(appId + JSON.stringify(shape)).digest('hex').slice(0, 16);
};

/** 结构化失败：subtype 必须在 errors.mjs 注册表中 */
const failCli = (subtype, overrides = {}) => {
  const err = cliError(subtype, overrides);
  out(err.toEnvelope());
  process.exit(exitCodeFor(err));
};

/** 兼容旧调用：普通的用法错误 */
const fail = (msg, extra = {}) => {
  const err = cliError(extra.subtype || 'bad_usage', { message: msg, ...extra });
  out(err.toEnvelope());
  process.exit(exitCodeFor(err));
};


// ---------- 核心原则：一句话，出现在每个必经出口 ----------
// 为什么放在输出里而不是文档里：agent 只读返回值，不读 README。
const PRINCIPLE = {
  one_liner: 'AI 只负责把话翻译成参数，能力全部做成工具；加能力就加工具，别在流程里加分支。',
  en: "Translate, don't decide. Capabilities are tools, not branches.",
  why: [
    'AI 做自然语言理解（选哪个工具、传什么参数），不做数据计算',
    '工具做执行（过滤/聚合/渲染），并返回人话口径供 AI 收尾',
    '加一个维度/换一张表 = 加或改工具，不是改流程代码'
  ],
  anti_pattern: '在一个 code 节点里写 44KB 的意图解析引擎（detectChartType / 字段别名表 / 中文问法正则）—— 那是死工作流'
};

// ---------- 意图路由：agent 按「我要做什么」找入口，不背命令表 ----------
// 为什么必须有：实测某 agent 一个 session 里 172 次 bash 调用、46% 在读 CLI 源码、
// 0 次执行 fastgpt 命令 —— 因为 help 只列「命令」，没回答「要读线上工作流该用哪个」。
// 这张表放在 help / start 的首屏，就是给 agent 的第一入口。
const INTENT_ROUTES = [
  { intent: '读线上已有的工作流结构（nodes/edges/chatConfig）', cmd: 'fastgpt app detail <appId>', note: '直接返回 DSL，不用 curl、不用读源码', keys: ['读', '导出', '线上', '结构', 'dsl', 'workflow', '现有'] },
  { intent: '更新已有应用（改内容/发新版本，不新建）', cmd: 'fastgpt wf update <appId> <file>', note: '写草稿 + 发布版本，应用本身不动', keys: ['更新', 'update', '改', '新版本', '升级'] },
  { intent: '部署/更新工作流并一次验完', cmd: 'fastgpt wf verify <file>', note: 'lint→校验→部署→diff→运行时→画布，影子应用跑完即删', keys: ['部署', '发布', '验证', 'build', 'verify', '上线'] },
  { intent: '只校验、不落库（先确认 ID 是不是真的）', cmd: 'fastgpt wf check <file>', note: '结构+渲染契约+本实例真实 modelId/datasetId；不建应用、不写不发布', keys: ['校验', 'dry-run', 'dryrun', '检查', 'check', '不落库'] },
  { intent: '真跑一次对话/工作流看输出', cmd: 'fastgpt wf check-run <appId> -q "问题"', note: '抓未替换变量与空回答；--variables 传参', keys: ['运行', '测试', 'check', 'flowtest', '调用', '跑'] },
  { intent: '这实例支持哪些节点、哪些要手写', cmd: 'fastgpt context --brief', note: '线上节点枚举 + 缺构造器清单（只能 node.raw）', keys: ['上下文', 'context', '支持哪些节点', '能力'] },
  { intent: '查某节点支持哪些字段、怎么写字', cmd: 'fastgpt schema <节点类型>', note: '如 schema datasetSearch；含 ctor/fields/枚举/示例', keys: ['节点', '字段', '标签过滤', 'datasetsearch', 'schema', '怎么写'] },
  { intent: '拉线上前端节点模板与枚举快照', cmd: 'fastgpt dsl pull', note: '存版本化快照并 diff，平台升级后先跑这个', keys: ['快照', '模板', 'pull', '枚举'] },
  { intent: '知识库打标签 / 按标签筛文档', cmd: 'fastgpt ds tag list|set|batch <datasetId>', note: '标签即权限的落点；搜索节点用 tagFilter 过滤', keys: ['标签', 'tag', '权限', '筛选'] },
  { intent: '拿 modelId（24 位 ObjectId）', cmd: 'fastgpt model id', note: '从团队已配模型的应用里提取，账号级缓存', keys: ['模型', 'modelid', 'model', '模型id'] },
  { intent: '多实例 / 多客户切换', cmd: 'fastgpt account use <name>｜--account <name>', note: '凭据按账号隔离，项目可绑定 .fastgpt/account', keys: ['账号', '实例', '切换', 'account', '多客户'] },
  { intent: '看线上跑过的对话/日志、定位哪步慢或报错', cmd: 'fastgpt chat logs <appId> → chat records → chat trace', note: '日志列表 → 会话消息 → 单条回复的节点级轨迹', keys: ['日志', 'log', '对话记录', '线上', '排查', '轨迹', 'trace'] },
  { intent: '检查环境是否就绪、缺什么', cmd: 'fastgpt doctor', note: '地址/登录/模型/知识库逐项检查并给 next', keys: ['自检', '环境', 'doctor', '就绪'] },
  { intent: '不知道敲什么', cmd: 'fastgpt start', note: '按当前目录与登录状态给出下一条命令', keys: ['开始', '下一步', 'start'] }
];

// 给 agent 的行为红线：源码不是契约，错误信封才是
const RULE_NO_SOURCE = {
  rule: '不要读 CLI 源码（bin/、lib/）来推断行为',
  why: '源码是内部实现，和线上服务端行为不等价（服务端会 migration / strip 字段）；help、schema、错误信封才是契约',
  instead: 'fastgpt help｜fastgpt schema <节点>｜fastgpt start；报错里带 hint 与 next_command，照做'
};

const withIntents = o => ({
  ...o,
  intents: INTENT_ROUTES.map(({ intent, cmd }) => ({ intent, cmd })),
  rule: RULE_NO_SOURCE,
});

// ---------- 命令文档：让 --help 能逐层下钻 ----------
// agent 的第一反应就是 `xxx --help`；以前 `fastgpt wf --help` 直接报「未知命令: wf」。
const COMMAND_DOC = {
  'ds list': {
    usage: 'fastgpt ds list [--all|--tree] [--parentId <id>] [--search 词]',
    about: '知识库列表。默认只看根级（和 Web 侧边栏一致）；--all 递归下钻文件夹，含嵌套在目录里的库。',
    flags: { '--all': '递归列出全部知识库（含文件夹内嵌套库）', '--tree': '同 --all', '--parentId <id>': '只看某文件夹下', '--search 词': '名称子串匹配' },
    output: '默认：数组[{_id,name,type,parentId,vectorModel}]；--all：{total,datasets,folders,nested,maxDepth,list[{name,type,parentId,depth,path}]}',
    examples: ['fastgpt ds list', 'fastgpt ds list --all', 'fastgpt ds list --all --search 报销']
  },
  'wf lint': {
    usage: 'fastgpt wf lint <file> [--fix out.json] [--inline-consts]',
    about: '离线体检：规范化 + 校验。不触网、不需要登录。',
    flags: {
      '--fix <out.json>': '把规范化结果写成文件，可直接喂 wf build',
      '--inline-consts': '把 canEdit 动态输入里的常量内联进代码（内容级修改，默认关）'
    },
    output: 'ok / autoFixed[] / issues[{code,fix}] / next',
    examples: ['fastgpt wf lint wf.json --fix fixed.json --inline-consts']
  },
  'wf build': {
    usage: 'fastgpt wf build <file> [--dry-run] [--no-inline-consts] [--no-ui-check] [--appId <id>]',
    about: '规范化 + 校验 + 提交发布。默认会自动内联 canEdit 常量。',
    flags: {
      '--dry-run': '同 wf check（保留兼容）；新写法直接用 fastgpt wf check <file>',
      '--no-inline-consts': '关闭 canEdit 常量自动内联',
      '--appId <id>': '文件里没有 appId 时用它（优先于同名复用）',
      '-m <描述>': '版本名（像 git commit -m），不写则用自动摘要',
      '--new': '同名应用已存在时强制新建（默认会拦下并提示用 wf update）',
      '--no-model-check': '跳过 modelId 存在性校验（只校验 24 位格式，跨实例迁移时可能要用）',
      '--refresh-model': '忽略 modelId 缓存，实时重扫本实例（登录时已自动预热）',
      '--quiet': '关闭 stderr 阶段进度（默认每阶段一行，agent 据此判断「在跑」还是「卡死」）'
    },
    output: 'ok / appId / nodes / edges / publish / warnings',
    examples: ['fastgpt wf build fixed.json', 'fastgpt wf check fixed.json   # 只校验不落库']
  },
  'apikey show': {
    usage: 'fastgpt apikey show',
    about: '查看当前 apikey：路径 / 来源（account|env|legacy-cwd）/ 账号 / 实例 / 文件权限。key 缺失或用错实例时症状是「200+空回答」，先用它自证。',
    flags: {},
    output: 'ok / account / base / keyPath / exists / source / prefix',
    examples: ['fastgpt apikey show', 'fastgpt --account int apikey show'],
  },
  'context': {
    usage: 'fastgpt context [--brief] [--node <ctor>] ',
    about: '只回答 schema 回答不了的那件事：这个实例支持哪些节点、哪些没有构造器（只能 node.raw 手拼）。字段细节用 schema，自动修复由 build 做。',
    flags: {
      '--brief': '不列 types 全量，只给数量和缺构造器清单（626 字节）',
      '--node <ctor>': '看单个构造器的参数表（如 --node datasetSearch）',
    },
    output: 'env{base,account,systemVersion} / online{count,types?,scannedAt?} / missingConstructors[] / next',
    examples: ['fastgpt context --brief', 'fastgpt context --node datasetSearch'],
  },
  'wf update': {
    usage: 'fastgpt wf update <appId> <file> [-m "改了什么"] [--refresh-model] [--no-model-check]',
    about: '更新已有应用：写草稿 + 发布新版本。版本名用 -m 写（像 git commit -m），没写则自动生成中文摘要。绝不新建 —— 新建用 wf build。',
    flags: {
      '-m <描述>': '版本名，像 git commit -m：一句话说明改了什么（会给版本历史当标题）',
      '--name <版本名>': '同 -m（兼容写法）',
      '--refresh-model': '忽略 modelId 缓存，实时重扫',
      '--no-model-check': '跳过 modelId 存在性校验',
      '--quiet': '关闭 stderr 阶段进度',
    },
    output: 'ok / updated:true / appId / nodes / edges / publish / verified / ui',
    examples: ['fastgpt wf update 6b07aee4… wf.json'],
  },
  'wf check': {
    usage: 'fastgpt wf check <file> [--appId <id>] [--refresh-model]',
    about: '只校验不落库（等价 wf build --dry-run）：结构 + 前端渲染契约 + 本实例真实 modelId/datasetId。需要登录，但不建应用、不写草稿、不发布。',
    flags: {
      '--appId <id>': '可选，仅用于上下文',
      '--refresh-model': '忽略 modelId 缓存，实时重扫本实例',
      '--quiet': '关闭 stderr 阶段进度',
    },
    output: 'ok / dryRun / nodes / edges / verified{modelId,datasetIds,datasetScan,uncheckedRefs}',
    examples: ['fastgpt wf check wf.json', 'fastgpt wf check wf.json --refresh-model'],
  },
  'wf verify': {
    usage: 'fastgpt wf verify <file> [--appId <id>] [--inline-consts] [--variables \'{...}\'] [--ui-cmd \'<cmd {appId}>\'] [--keep]',
    about: '一条龙：lint → 校验 → 部署 → diff → 运行时 → (UI) → 清理。默认在影子应用上跑，跑完即删。',
    flags: {
      '--appId <id>': '对指定应用跑（会写入），不给则建影子应用',
      '--inline-consts': '同 lint',
      '--variables <json>': '跑运行时用的入参',
      '--ui-cmd <cmd>': '外挂前端校验命令，{appId} 会被替换（默认已内置画布校验，一般不需要）',
      '--no-ui-check': '跳过内置画布渲染校验（不推荐：跳过会漏掉「服务端能跑、界面全错」的问题）',
      '--no-model-check': '跳过 modelId 存在性校验（只校验 24 位格式）',
      '--refresh-model': '忽略 modelId 缓存，实时重扫本实例',
      '--quiet': '关闭 stderr 阶段进度',
      '--keep': '保留影子应用便于排查'
    },
    output: 'verdict:all_passed | {ok:false, failedAt, hint, steps}',
    examples: ['fastgpt wf verify wf.json --inline-consts --ui-cmd \'node scripts/check-ui.mjs {appId}\'']
  },
  'chat logs': {
    usage: 'fastgpt chat logs <appId> [--days 7] [--from ISO] [--to ISO] [--size 20] [--page 1] [--search 词] [--error] [--source api,online] [--feedback good|bad|has_feedback]',
    about: '应用对话日志列表：每个会话的标题/来源/消息数/报错数/耗时/积分/版本/成员。线上排查的第一站。',
    flags: {
      '--days <n>': '时间窗口，默认 7 天',
      '--from/--to <ISO>': '精确时间范围（优先于 --days）',
      '--search 词': '按对话内容搜索（chatSearch）',
      '--error': '只看有报错的会话（errorFilter=has_error）',
      '--source api,online': '按来源筛选',
      '--feedback good|bad|has_feedback': '按用户反馈筛选',
      '--size <n>': '每页条数（≤100，默认 20）',
      '--page <n>': '第几页',
      '--trace': '自动对「有报错/被踩」的会话拉节点轨迹，归并失败节点（byNode 按次数排序）',
      '--trace-limit <n>': '--trace 时最多处理几个会话（默认 5，每个会话 = 1 次 records + N 次 trace）',
      '--quiet': '关闭 stderr 进度',
    },
    output: 'ok / total / range / list[{chatId,title,source,messageCount,errorCount,totalPoints,avgResponseTime,createTime,versionName,member}]',
    examples: ['fastgpt chat logs 6b05... --days 30 --error', 'fastgpt chat logs 6b05... --search 招标 --size 5'],
  },
  'chat records': {
    usage: 'fastgpt chat records <appId> <chatId> [--size 20] [--page 1] [--width 200]',
    about: '某个会话的全部消息（Human/AI 交替）。拿 dataId 去 chat trace 看该次运行的节点轨迹。',
    flags: { '--size <n>': '每页条数', '--page <n>': '第几页', '--width <n>': '正文截断长度（默认 200 字）' },
    output: 'ok / total / list[{role,dataId,time,chars,text,error}]',
    examples: ['fastgpt chat records 6b05... ab1795570229170y7r --width 500'],
  },
  'chat trace': {
    usage: 'fastgpt chat trace <appId> <chatId> <dataId> [--all-children] [--verbose]',
    about: '单条 AI 回复的节点级轨迹：每节点耗时/错误/引用来源；工具调用（tools/agent）内部子节点默认展开（含 AI 生成的参数值）。',
    flags: {
      '--all-children': '工具内部子节点全部列出（默认只留有耗时/有错/带参数的）',
      '--verbose': '附带每个节点的原始 response（体积很大）',
    },
    output: 'ok / nodeCount / totalRunningTime / slowest / nodes[{nodeId,name,type,runningTime,quotes,sources,children[],childrenCount,error}]',
    examples: ['fastgpt chat trace 6b05... ab1795... qBrRFjlgB9RRlECi'],
  },
  'wf diff': {
    usage: 'fastgpt wf diff <appId> <file>',
    about: '提交 vs 落库分类对比：服务端 migration 改了/丢了什么。',
    flags: {},
    output: 'verdict: clean|server_normalized|data_loss + added/removed/injected/stripped/changed/whitelisted',
    examples: ['fastgpt wf diff 6ae0... wf.json']
  },
  'wf check-run': {
    usage: 'fastgpt wf check-run <appId> [-q <问题>] [--variables \'{...}\'] [--verbose]',
    about: '真跑一次 OpenAPI，抓「变量没替换」。默认输出摘要，--verbose 才展开每个节点。',
    flags: {
      '--variables <json>': '全局变量入参',
      '--verbose': '输出完整节点轨迹（含每节点 sources：引用来源文件名+命中条数）',
      '--quiet': '关闭 stderr 进度（默认打印「调用中/返回」两行）'
    },
    output: 'ok / Status / contentLength / domains / unresolvedVariables',
    examples: ['fastgpt wf check-run 6ae0... --variables \'{"RequestId":"<uuid>"}\'']
  },
  'wf versions': { usage: 'fastgpt wf versions <appId>', about: '草稿 / version/latest / 各版本指纹对比。', flags: {}, output: 'rows[] / consistent', examples: [] },
  'wf ruleset': { usage: 'fastgpt wf ruleset [--calibrate]', about: '目标实例版本 vs 内置规则集校准版本，报规则漂移。', flags: { '--calibrate': '输出重新校准步骤' }, output: 'compare.versionMatch / verdict', examples: [] },
  'wf nodes': {
    usage: 'fastgpt wf nodes [--calibrate]',
    about: '节点目录校准：抓线上前端的节点类型枚举，与本地 lib/nodes.mjs 的构造器清单比对，报缺失/多余节点。',
    flags: { '--calibrate': '只输出重新校准步骤，不抓网' },
    output: 'compare{missingLocal[],extraLocal[],verdict} / online.types / local.nodes',
    examples: ['fastgpt wf nodes', 'fastgpt wf nodes --calibrate']
  },
  'wf diffcheck': {
    usage: 'fastgpt wf diffcheck <appId> [--file <本地workflow.json>] [--only defect1,defect2]',
    about: '前后端校验差分：取真实 workflow → 注入已知缺陷 → 本地 validate 与线上画布各判一次 → 报漂移。平台升级后验证本地规则是否失准，或改 validate.mjs 后做回归。',
    flags: {
      '--file <json>': '用本地 workflow 当底稿（不读线上 app）',
      '--only <ids>': '只测指定缺陷，逗号分隔（可选：isolated_edge,bad_valuetype,dead_ref_in_code,ifelse_bool,canedit_const）'
    },
    output: 'driftCount / summary{local_miss,local_over} / rows[{id,localHit,remoteHit,drift,local,remote}]',
    examples: ['fastgpt wf diffcheck 6ae0...', 'fastgpt wf diffcheck 6ae0... --only ifelse_bool,canedit_const']
  },
  start: {
    usage: 'fastgpt start',
    about: '根据当前环境与目录状态，告诉你「下一步该敲哪一条命令」。',
    flags: {},
    output: 'next_command / why / context',
    examples: ['fastgpt start']
  },
  'account list': { usage: 'fastgpt account list', about: '列出所有账号（实例×凭据）：名称/域名/版本/登录状态/项目绑定。', flags: {}, output: '{accountsDir, active, current, projectBinding, accounts[]}', examples: ['fastgpt account list'] },
  'account current': { usage: 'fastgpt account current', about: '显示当前生效的账号及来源（arg/env/project/active/default）。', flags: {}, output: '{name, source, home, base, projectBinding}', examples: ['fastgpt account current'] },
  'account create': {
    usage: 'fastgpt account create <名字> --base <地址>|--preset <cn|global|local> [--use] [--link]',
    about: '新建账号目录（建壳+写 base）。--use 设为全局默认，--link 绑定到当前目录。',
    flags: { '--base <url>': '实例地址', '--preset <p>': 'cn|global|local', '--use': '设为全局默认', '--link': '绑定到当前目录' },
    output: '{created, dir, base, linked, next}',
    examples: ['fastgpt account create 华为 --preset cn --use', 'fastgpt account create 中车 --base https://a.example.com --link']
  },
  'account use': { usage: 'fastgpt account use <名字>', about: '切换全局默认账号。', flags: {}, output: '{active}', examples: ['fastgpt account use 华为'] },
  'account link': { usage: 'fastgpt account link <名字> [--dir <目录>]', about: '在项目目录绑定账号（写 .fastgpt/account，只含名字，可进 git）。', flags: { '--dir <目录>': '绑定到指定目录（默认当前）' }, output: '{linked, file}', examples: ['fastgpt account link 华为'] },
  'account unlink': { usage: 'fastgpt account unlink [--dir <目录>]', about: '解除当前/指定目录的账号绑定。', flags: {}, output: '{ok}', examples: ['fastgpt account unlink'] },
  'account remove': { usage: 'fastgpt account remove <名字>', about: '删除账号目录（凭据全清）。', flags: {}, output: '{removed}', examples: ['fastgpt account remove test'] },
  'dsl pull': {
    usage: 'fastgpt dsl pull [--appId <advanced应用>] [--out <快照路径>] [--dry-run]',
    about: '从目标实例自己的前端 chunk 抽取节点模板 + 枚举 → 存版本化 DSL 快照 → 与旧快照 diff。自动升级 DSL 的眼睛。',
    flags: { '--appId <id>': '用指定 advanced 应用触发完整 bundle 加载', '--out <path>': '快照路径（默认 ~/.fastgpt/dsl-snapshot.json）', '--dry-run': '只展示不写入' },
    output: 'nodeCount / enums{} / diff{addedNodes,changedNodes,enumDrift} / next',
    examples: ['fastgpt dsl pull', 'fastgpt dsl pull --dry-run']
  },
  'plugin list': { usage: 'fastgpt plugin list [--search <词>]', about: '工具市场插件列表（system 工具市场 + 团队私有工具），id 用于 plugin schema。', flags: { '--search <词>': '按 id/名称过滤' }, output: '数组[{id,name,source,isToolSet,version}]', examples: ['fastgpt plugin list', 'fastgpt plugin list --search markdown'] },
  'plugin schema': {
    usage: 'fastgpt plugin schema <toolId> [--version <v>]',
    about: '插件详情：把插件 inputSchema 推导成 pluginModule 参数，直接产出可用的挂载代码片段。',
    flags: { '--version <v>': '指定版本（默认最新）' },
    output: 'params[] / paramsHuman[] / outputs[] / hasSecret / usage',
    examples: ['fastgpt plugin schema systemTool-markdownTransform', 'fastgpt plugin schema systemTool-feishu']
  },
  'ds tag list': {
    usage: 'fastgpt ds tag list <datasetId>',
    about: '列出该知识库的全部标签维度（名称/类型/选项）。集合标签是商业版功能，需 v4.17.1+。',
    flags: {},
    output: 'count / list[{tagId,tag,tagType,options?}]',
    examples: ['fastgpt ds tag list 6ae94eaceb11bfbe991a309b']
  },
  'ds tag create': {
    usage: 'fastgpt ds tag create <datasetId> --tag <标签名> [--type string|number|datetime|array] [--force]',
    about: '在库内建一个标签维度（相当于加一列）。同名已存在时直接返回已有维度，不报错。',
    flags: {
      '--type': 'string（默认，自由文本）/ number / datetime（存 UTC 毫秒）/ array（字符串数组）',
      '--force': '同名也重新创建'
    },
    output: 'ok / tagId / tag / tagType / existed?',
    examples: ['fastgpt ds tag create 6ae94... --tag 文档分类', 'fastgpt ds tag create 6ae94... --tag 保密等级 --type string']
  },
  'ds tag set': {
    usage: 'fastgpt ds tag set <datasetId> <collectionId> --tag <标签名> --value <值> [--pairs "A=B,C=D"]',
    about: '给单个文档打标签。标签名自动解析成 tagId；--pairs 可一次打多个维度。打完会回查确认。',
    flags: {
      '--tag / --value': '单个维度：标签名 + 值',
      '--pairs': '多维度一次打："文档分类=合同审核,保密等级=内部"'
    },
    output: 'ok / applied[] / stored[] / verified',
    examples: [
      'fastgpt ds tag set 6ae94... 6ae94ee... --tag 文档分类 --value 合同审核',
      'fastgpt ds tag set 6ae94... 6ae94ee... --pairs "文档分类=合同审核,保密等级=内部"'
    ]
  },
  'ds import-tagged': {
    usage: 'fastgpt ds import-tagged <目录> --manifest <tags.xlsx|csv|json> [--dataset-id <ID> | --routes routes.json] [--manifest-prefix <清单目录>] [--create-missing-tags] [--tag-types <json>] [--state state.json] [--dry-run] [--retry-uncertain <相对路径>]',
    about: '按相对路径匹配标签表，递归目录文件分库上传、写入标签并回读核验；状态文件支持安全续跑。',
    flags: {
      '--manifest': '必填，Excel（xlsx/xlsm）、CSV 或 JSON；表格须包含 path（或常见中文路径表头）列和标签列，可选 datasetId 列',
      '--dataset-id': '单库导入时指定目标知识库 ID；自动按目录文件路径匹配总清单，不需要 routes.json 或 manifest-prefix',
      '--routes': '多库导入时用 JSON 路由表按目录名或相对路径匹配知识库 ID；与 --dataset-id 互斥',
      '--manifest-prefix': '手动指定清单路径前缀并剥掉此前缀后相对于资料目录匹配；省略时自动推断',
      '--path-column': '表格中的相对路径列名，默认 path；也会自动识别唯一的“文件路径/文件相对路径”等常见表头',
      '--ignore-columns': '额外忽略的非标签列名，逗号分隔；序号、编号、序列号、No.、No、index 默认忽略',
      '--create-missing-tags': '正式执行时自动创建清单中缺少的标签维度；配合 --dry-run 只预览，不创建',
      '--tag-types': '可选 JSON 类型覆盖，例如 {"年份":"number","能力主题":"array"}；未指定时默认 string',
      '--dataset-column': '表格中的知识库 ID 列名，默认 datasetId；不使用时设为 none',
      '--sheet': 'Excel 工作表名称或从 1 开始的序号，默认第一个工作表',
      '--state': '高级选项：自定义续跑状态文件；默认按资料目录和目标知识库自动选择，请保留默认状态文件以便续跑',
      '--dry-run': '只做本地路径、知识库路由与标签维度预检，不上传文件或写标签',
      '--array-delimiter': 'array 标签的分隔符，默认分号；也可在单元格填写 JSON 数组',
      '--retry-uncertain': '显式重试上传结果不确定的单个相对路径，先确认远端没有重复文档'
    },
    output: 'ok / dryRun / total / uploaded / tagged / failed / failures[] / statePath',
    examples: [
      'fastgpt ds import-tagged ./2026-案例库 --manifest ./标签.xlsx --dataset-id 6ae... --dry-run',
      'fastgpt ds import-tagged ./资料 --manifest ./标签.xlsx --routes ./routes.json --dry-run',
      'fastgpt ds import-tagged ./子目录 --manifest ./总表.xlsx --manifest-prefix "年份/子目录" --routes ./routes.json --dry-run',
      'fastgpt ds import-tagged ./资料 --manifest ./标签.xlsx --routes ./routes.json --create-missing-tags',
      'fastgpt ds import-tagged ./资料 --manifest ./标签.xlsx --routes ./routes.json',
      'fastgpt ds import-tagged ./资料 --manifest ./标签.xlsx --routes ./routes.json --retry-uncertain "2026/案例库/a.pdf"'
    ]
  },
  'ds tag batch': {
    usage: 'fastgpt ds tag batch <datasetId> --ids <id1,id2> [--mode add|remove] --tag <标签名> [--value <值>] [--append]',
    about: '批量打标或批量移除。add 必须给值；remove 不给值则移除整个标签，给值只移除该值。',
    flags: {
      '--mode': 'add（默认）/ remove',
      '--append': '仅 array 类型 add 生效：追加到已有选项并去重（默认是覆盖）'
    },
    output: 'ok / mode / tag / count / collectionIds[]',
    examples: [
      'fastgpt ds tag batch 6ae94... --ids 6ae94ee,6ae94ef --tag 保密等级 --value 内部',
      'fastgpt ds tag batch 6ae94... --ids 6ae94ee,6ae94ef --mode remove --tag 保密等级'
    ]
  },
  schema: {
    usage: 'fastgpt schema [节点类型]',
    about: '输出 DSL 能力清单。无参数：全量（含 file/edges/variables 契约）；给了节点类型：只吐该节点规格。',
    flags: {},
    output: 'nodeType / ctor / fields / example / note（code 额外带 outputsContract）',
    examples: ['fastgpt schema', 'fastgpt schema ifElse', 'fastgpt schema code']
  },
  'app create': {
    usage: 'fastgpt app create --name <名字> [--type advanced|simple|plugin|folder] [--folder <folderAppId>]',
    about: '创建应用或文件夹。--folder / --parent-id 把应用直接建到文件夹里（服务端要求父级必须是 folder 类型）。',
    flags: {
      '--type': 'advanced（默认）/ simple / plugin / folder',
      '--folder / --parent-id': '归入指定文件夹（先 app create --name 文件夹 --type folder 拿到 ID）',
      '--avatar / --intro': '图标与简介'
    },
    output: 'ok / appId / type / parentId?；folder 返回 folder_created 提示，不返回「无法对话」',
    examples: [
      'fastgpt app create --name 中车 --type folder',
      'fastgpt app create --name 通用文档服务 --folder 6ae99...'
    ]
  },
  'chat run': {
    usage: 'fastgpt chat run <appId> -q "问题" [--file <公网URL,...>] [--variables <json>] [--detail] [--key <apikey>]',
    about: '跑一次对话（SSE 流式）。带 --file 时 content 变数组，图片走 image_url、其它走 file_url。',
    flags: {
      '--file': '公网可访问的文件链接，多个用逗号分隔。本地路径会被拒绝（OpenAPI 不支持上传）',
      '--detail': '返回节点轨迹'
    },
    output: 'ok / trace[] / answer / _notice',
    examples: [
      'fastgpt chat run 6ae0... -q "总结一下这份合同" --file https://oss.example.com/a.pdf',
      'fastgpt chat run 6ae0... -q "图里是什么" --file https://oss.example.com/a.png'
    ]
  },
  clean: {
    usage: 'fastgpt clean [--confirm]',
    about: '清理验证过程留下的空应用/影子应用（cli-verify-*、cli-probe-* 等）。',
    flags: { '--confirm': '真正删除；不给只列出' },
    output: 'candidates[] / deleted[]',
    examples: ['fastgpt clean', 'fastgpt clean --confirm']
  }
};

// ---------- 简易参数解析 ----------
function parseArgs(argv) {
  const pos = [], flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('-') && a.length > 1) {
      const k = a.replace(/^-+/, '');
      const nxt = argv[i + 1];
      if (nxt === undefined || (nxt.startsWith('-') && nxt.length > 1 && !/^-?\d/.test(nxt))) { flags[k] = true; }
      else { flags[k] = nxt; i++; }
    } else pos.push(a);
  }
  return { pos, flags };
}

const readJson = p => JSON.parse(fs.readFileSync(p, 'utf8'));

/** 取登录 token；没有就让用户先登录（diffcheck 必须登录态才能读线上画布） */
const readTokenOrFail = () => {
  const t = readToken();
  if (!t) fail('wf diffcheck 需要登录态（读线上画布）。先跑 fastgpt auth scan 或 fastgpt auth login');
  return t;
};

/**
 * 当前账号的 apikey 路径。统一到账号 HOME（~/.fastgpt 或 accounts/<name>/）。
 * 不再用 cwd 的 .fastgpt/apikey（换目录就丢、多账号串区）。
 */
const apiKeyPath = () => path.join(HOME, 'apikey');

/**
 * 读 OpenAPI key。优先级：显式参数 > 环境变量 > 账号 HOME 的 apikey > 兼容旧路径 ./.fastgpt/apikey。
 * 返回 {key, source, path} 或 {key:null}。
 */
const readApiKey = (explicitKey, explicitFile) => {
  if (explicitKey) return { key: explicitKey, source: 'flag' };
  if (process.env.FASTGPT_APP_KEY) return { key: process.env.FASTGPT_APP_KEY, source: 'env' };
  const homeKey = explicitFile || apiKeyPath();
  if (fs.existsSync(homeKey)) return { key: fs.readFileSync(homeKey, 'utf8').trim(), source: 'account', path: homeKey };
  // 向后兼容：旧版写到当前目录 .fastgpt/apikey 的。
  // ★ 但只在「没有账号绑定」时兜底 —— 有账号时，cwd 里那个 key 属于哪个实例
  //   完全无从判断，拿它打别的实例会得到「HTTP 200 + 空回答」，
  //   比直接报「缺 key」难查得多（真实事故：--account int 用了 cloud 的旧 key）。
  if (!ACCOUNT.name) {
    const legacy = '.fastgpt/apikey';
    if (fs.existsSync(legacy)) return { key: fs.readFileSync(legacy, 'utf8').trim(), source: 'legacy-cwd', path: legacy };
  }
  return { key: null, ...(ACCOUNT.name ? { reason: `账号 ${ACCOUNT.name} 没有 apikey（${homeKey}）` } : {}) };
};


// ---------- modelId 预检 hook ----------
const MODEL_ID_RE = /^[0-9a-f]{24}$/i;

/** 最近一次 modelId 扫描的结果元数据（供 build/verify 的输出里带上，agent 不用猜） */
let lastModelScan = null;

/**
 * 扫描团队应用，收集可用 modelId。
 * 先查账号级缓存（<HOME>/models.json）：命中则不触网；refresh=true 强制重扫。
 */
async function scanModelIds({ refresh = false, concurrency = 6 } = {}) {
  const base = getBase();
  const cache = modelCacheStatus({ base, refresh });
  if (cache.hit) {
    lastModelScan = { source: 'cache', base, scannedAt: cache.scannedAt, ageMs: cache.ageMs, count: cache.models.length };
    return cache.models;
  }

  const apps = await client.post('/api/core/app/listV2', { parentId: null, searchKey: '' });
  const list = (apps.list || apps || []).filter(a => ['advanced', 'simple', 'chatAgent'].includes(a.type));

  // 并发拉应用详情：串行时 20 个应用 ≈ 0.9s，并发 6 路 ≈ 0.2s。
  // build 每次都要扫（保证 modelId 是本实例最新的），所以这个耗时必须压下去。
  const found = [];
  const seen = new Set();
  let cursor = 0;
  const worker = async () => {
    while (cursor < list.length) {
      const a = list[cursor++];
      try {
        const d = await client.get(`/api/core/app/detail?appId=${a._id}`);
        for (const n of d.nodes || []) {
          for (const inp of n.inputs || []) {
            if (inp.key !== 'modelId') continue;
            const v = inp.value;
            if (typeof v !== 'string' || !MODEL_ID_RE.test(v) || seen.has(v)) continue;
            seen.add(v);
            found.push({ modelId: v, fromApp: a.name, node: n.nodeId });
          }
        }
      } catch { /* 单个应用读失败不影响整体 */ }
    }
  };
  const t0 = Date.now();
  await Promise.all(Array.from({ length: Math.min(concurrency, list.length || 1) }, worker));

  // 只缓存成功的扫描（found 为空也缓存：说明这个团队确实没配模型，避免每次重扫 20+ 应用）
  const entry = writeModelCache(base, found);
  lastModelScan = {
    source: 'live', base, scannedAt: entry.scannedAt, count: found.length,
    appsScanned: list.length, elapsedMs: Date.now() - t0, cacheSkipped: cache.reason,
  };
  return found;
}

/**
 * 登录成功后静默预热 modelId 缓存。
 * 为什么放在登录：登录是低频操作、且此刻凭据一定有效 —— 用它付扫描成本，
 * 后续 build/doctor 直接命中缓存（0 HTTP）。失败一律吞掉，不能影响登录结果。
 * FASTGPT_VERBOSE=1 时会打印一行预热摘要。
 */
async function warmModelCache() {
  try {
    const models = await scanModelIds({ refresh: true });
    if (process.env.FASTGPT_VERBOSE) {
      console.error(`✓ 已预热 modelId 缓存：${models.length} 个（扫了 ${lastModelScan?.appsScanned ?? 0} 个应用，${lastModelScan?.elapsedMs ?? '?'}ms）`);
    }
    return models;
  } catch {
    return null;   // 预热失败无所谓：build 时会自己扫
  }
}

/** 纯静态检查：不触网，只列出问题，不阻断 */
/**
 * 部署前的 modelId 预检（会触网，带账号级缓存）。
 *   占位/空值    → 从本实例候选自动填充（--no-auto-model 则只列候选）
 *   本实例不存在 → model_id_not_in_instance（跨账号导出的 DSL 会撞这条）
 *   团队没配模型 → model_id_unavailable（仅在需要填充时阻断）
 *   扫不到候选   → 跳过存在性校验并显式告知（不能把权限/网络问题当成数据错误）
 * 逃生阀：--no-model-check 只校验格式，--refresh-model 强制重扫缓存
 */
async function ensureModelIdHook(nodes, { autoFill = true, checkExistence = true, refresh = false } = {}) {
  // 收集所有 modelId 槽位（Array = 引用型，放行）
  const slots = [];
  for (const n of nodes) {
    for (const inp of n.inputs || []) {
      if (inp.key === 'modelId') slots.push({ node: n.nodeId, value: inp.value });
    }
  }
  if (!slots.length) return nodes;

  const isObjId = v => typeof v === 'string' && MODEL_ID_RE.test(v);
  const invalid = slots.filter(s => !isObjId(s.value) && !Array.isArray(s.value));

  // 没有非法值且不用做存在性校验 → 完全不触网
  if (!invalid.length && !checkExistence) return nodes;

  let candidates = [];
  try {
    candidates = await scanModelIds({ refresh });
  } catch (e) {
    // 需要填充却没候选来源 → 原样抛出；只是存在性校验 → 放行（否则网络抖一下就挡住 deploy）
    if (invalid.length) throw e;
    console.error(`⚠️  modelId 存在性校验已跳过：扫描可用 modelId 失败（${e.message}）`);
    lastModelScan = { source: 'error', reason: e.message, checked: false };
    return nodes;
  }
  const known = new Set(candidates.map(c => c.modelId));

  // ---------- 1) 占位/空值 ----------
  if (invalid.length) {
    const unique = [...new Set(invalid.map(b => String(b.value)))];
    console.error('');
    console.error('⚠️  检测到 modelId 无效');
    console.error(`   节点: ${invalid.map(b => b.node).join(', ')}`);
    console.error(`   当前值: ${unique.map(v => v || '(空)').join(', ')}`);
    console.error('');
    console.error('   FastGPT 的 modelId 必须是 24 位 ObjectId，且只能从已配置模型的应用中获取。');
    console.error('');

    if (!candidates.length) {
      const err = cliError('model_id_unavailable');
      setBlock({
        code: 'model_id_unavailable',
        message: err.message,
        hint: err.hint,
        forbidden: err.forbidden,
        mustEndTurn: true,
        resolvedBy: err.resolvedBy
      });
      console.error('');
      console.error('❌ ' + err.message);
      console.error('');
      console.error(err.hint);
      console.error('');
      console.error('⛔ ' + err.forbidden);
      console.error('');
      out(err.toEnvelope());
      process.exit(exitCodeFor(err));
    }

    if (!autoFill) {
      console.error('可用 modelId：');
      candidates.forEach(c => console.error(`  ${c.modelId}  (来自应用「${c.fromApp}」)`));
      console.error('');
      console.error('请填入 DSL 的 modelId 字段后重试。');
      process.exit(3);
    }

    const pick = candidates[0].modelId;
    for (const n of nodes) {
      for (const inp of n.inputs || []) {
        if (inp.key === 'modelId' && !isObjId(inp.value) && !Array.isArray(inp.value)) inp.value = pick;
      }
    }
    console.error(`✓ 已自动填充 modelId: ${pick}  (来自应用「${candidates[0].fromApp}」)`);
    console.error('');
  }

  // ---------- 2) 存在性校验：格式合法 ≠ 本实例认 ----------
  if (checkExistence) {
    if (!known.size) {
      // 扫不到候选（团队没配模型 / 无权限读应用详情）→ 无法判定，放行但说清
      console.error('⚠️  本实例没有扫描到任何可用 modelId（团队里没有应用配过模型，或无权限读取应用详情）');
      console.error('   已跳过 modelId 存在性校验。若部署后报 Model unavailable，先跑 fastgpt model id --refresh');
      console.error('');
      lastModelScan = { ...(lastModelScan || {}), checked: false, reason: 'no_candidates' };
    } else {
      const unknown = slots
        .filter(s => isObjId(s.value) && !known.has(s.value))
        .map(s => ({ node: s.node, value: s.value }));
      if (unknown.length) {
        const err = cliError('model_id_not_in_instance', {
          details: {
            unknown,
            account: ACCOUNT.name || null,
            base: getBase(),
            available: candidates.map(c => ({ modelId: c.modelId, fromApp: c.fromApp })),
            scannedAt: lastModelScan?.scannedAt || null,
            skipFlag: '确认无误要跳过校验：加 --no-model-check'
          }
        });
        console.error('');
        console.error('❌ ' + err.message);
        unknown.forEach(x => console.error(`   ${x.node}: ${x.value}`));
        console.error('');
        console.error(`   当前实例（${getBase()}${ACCOUNT.name ? ` / 账号 ${ACCOUNT.name}` : ''}）可用值：`);
        candidates.slice(0, 8).forEach(c => console.error(`   ${c.modelId}  (来自应用「${c.fromApp}」)`));
        console.error('');
        console.error(err.hint);
        console.error('⛔ ' + err.forbidden);
        console.error('');
        out(err.toEnvelope());
        process.exit(exitCodeFor(err));
      }
      lastModelScan = { ...(lastModelScan || {}), checked: true, known: known.size };
    }
  }

  return nodes;
}



// ---------- 内在参数自动调整 ----------
/**
 * 根据节点依赖关系修正那些「不写就出错」的参数。
 *
 * 典型冲突：chatNode 的 isResponseAnswerText=true 会让它自己输出回答，
 * 如果它后面又接了 answerNode 消费同一个 answerText，用户就会看到两条回复。
 */
function autoTuneNodeParams(nodes) {
  // 收集所有被引用的 [nodeId, outputId]
  const consumed = new Set();
  for (const n of nodes) {
    if (n.flowNodeType !== 'answerNode') continue;
    for (const inp of n.inputs || []) {
      if (Array.isArray(inp.value) && inp.value.length === 2 && typeof inp.value[0] === 'string') {
        consumed.add(`${inp.value[0]}:${inp.value[1]}`);
      }
    }
  }

  const changes = [];

  for (const n of nodes) {
    // 1. chatNode：answerText 被 answerNode 消费时，关闭自动输出
    if (n.flowNodeType === 'chatNode') {
      const isConsumed = consumed.has(`${n.nodeId}:answerText`);
      let inp = (n.inputs || []).find(i => i.key === 'isResponseAnswerText');
      if (!inp) {
        inp = { key: 'isResponseAnswerText', label: '', valueType: 'boolean', renderTypeList: ['hidden'], selectedType: 'hidden', value: undefined };
        n.inputs.push(inp);
      }
      const want = !isConsumed;
      if (inp.value !== want) {
        changes.push({
          node: n.nodeId,
          param: 'isResponseAnswerText',
          from: inp.value,
          to: want,
          reason: isConsumed
            ? 'answerText 已被 answerNode 消费，关闭节点自身输出以避免重复回复'
            : '没有 answerNode 消费，开启节点自身输出'
        });
        inp.value = want;
      }
    }

    // 2. contentExtract：输出是 fields，不参与对话输出，无需处理
    // 3. datasetSearch：只产出引用数据，无需处理
  }

  return changes;
}

// ---------- 共用管道：读文件 → 构建 → 规范化 → 校验 ----------
// 之前 wf lint / wf validate / wf build / wf diff 各自抄了一遍这三段式，语义容易漂。
// 现在统一走 loadWorkflow + lintWorkflow，命令只负责输出与退出码。

/** 读文件 → DSL/原生构建 → 规范化。返回可直接提交的结构 + 自动修复清单。 */
function loadWorkflow(file, flags = {}) {
  const d = readJson(file);
  let built;
  try { built = buildFromDsl(d); } catch (e) { fail(e.message); }
  const normalized = normalizeWorkflow({
    nodes: built.nodes, edges: built.edges, chatConfig: built.chatConfig,
    inlineConstInputs: !!flags['inline-consts']
  });
  return {
    raw: d,
    nodes: normalized.nodes,
    edges: normalized.edges,
    chatConfig: built.chatConfig,
    fixes: normalized.fixes,
    native: !!built.native
  };
}

/** 规范化后校验，附带 modelId 占位符检查。离线可用（不触网）。 */
function lintWorkflow(file, flags = {}) {
  const wf = loadWorkflow(file, flags);
  const v = validateWorkflow({ nodes: wf.nodes, edges: wf.edges, chatConfig: wf.chatConfig });

  const unresolvedModelIds = [];
  for (const n of wf.nodes) {
    for (const inp of n.inputs || []) {
      if (inp.key === 'modelId' && typeof inp.value === 'string' && !/^[0-9a-f]{24}$/i.test(inp.value)) {
        unresolvedModelIds.push({ node: n.nodeId, value: inp.value });
      }
    }
  }

  return {
    ...wf,
    ok: v.ok,
    errors: v.errors,
    warnings: v.warnings,
    issues: v.issues,
    next: v.next,
    unresolvedModelIds,
    autoFixable: v.issues.filter(i => i.fix === 'auto').length,
    manualFixRequired: v.issues.filter(i => i.fix !== 'auto').length
  };
}

/**
 * 把画布上的「待完善」条目翻译成可执行的修复动作。
 *
 * 为什么需要：ui-check 只能读到 FastGPT 的文案，用户/agent 读到「存在未完成的输入变量配置」
 * 并不知道该改哪个字段。这里把已知的 5 类文案映射到具体命令或字段。
 */
/** 单条画布报错 → 一句可执行的动作。agent 只读返回值，所以每个 offender 就地带上它。 */
function hintForIssue(issue = '') {
  if (issue.includes('存在未完成的输入变量配置')) {
    return '该输入的引用值被服务端 strip 成 null/[]：run `fastgpt wf lint <file> --fix fixed.json`，它会按引用源类型自动对齐 valueType';
  }
  if (issue.includes('不在同一流程作用域')) {
    return '并行容器内的节点缺 parentNodeId：同一条 lint --fix 会从 edges 推断循环体并补齐';
  }
  if (issue.includes('未与其他节点连线')) {
    return 'parallelRun 的 childrenNodeIdList 不完整：同一条 lint --fix 会沿 loopStart→loopEnd 补全整条链';
  }
  if (issue.includes('需填写必填项')) {
    return '该输入没有值：查 inputs[key].value 是否为 [nodeId, outputKey]；若 DSL 里写了值却仍是空，说明被服务端 strip 了';
  }
  if (issue.includes('无效变量')) {
    return 'prompt/question 里的 {{$nodeId.key$}} 指向不存在的输出：核对 nodeId 是否存在、outputs[].key 是否拼对';
  }
  if (issue.includes('渲染失败') || issue.includes('白屏')) {
    return '结构损坏：回滚到上一个能渲染的 DSL，再逐节点加回';
  }
  return '';
}
function fixHintsFor(offenders = []) {
  const hints = new Set();
  for (const o of offenders) for (const i of o.issues || []) {
    const h = hintForIssue(i);
    if (h) hints.add(h);
  }
  return [...hints];
}

/**
 * 自动版本名：中文 + 简短，版本历史里一眼能看出是什么时候发的。
 * 格式「更新 11-26 15:24:12」——保留到秒，因为同名版本会被服务端去重
 * （去重后发布返回 200 但 version/latest 不变，表现为「发布成功但版本没变」）。
 */
const versionStamp = () => {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return `更新 ${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
};

/** 提交（草稿或发布）。返回服务端结果，不做 out。 */
/**
 * 发布后回读：轮询到节点数符合预期或超时。
 * 以前这里固定 sleep 1200ms —— 既慢（服务端 300ms 就绪也要等满）又不保证
 * （慢实例上 1200ms 还没写完，读到旧数据后 diff 会误报一堆 strip）。
 */
async function waitForStoredWorkflow(appId, { expectNodes = null, timeoutMs = 4000, intervalMs = 300 } = {}) {
  const deadline = Date.now() + timeoutMs;
  const t0 = Date.now();
  let saved = null;
  let attempts = 0;
  while (Date.now() < deadline) {
    attempts++;
    try { saved = await client.get(`/api/core/app/detail?appId=${appId}`); } catch { saved = null; }
    if (saved && (expectNodes === null || (saved.nodes || []).length === expectNodes)) break;
    await new Promise(r => setTimeout(r, intervalMs));
  }
  return { saved, attempts, ms: Date.now() - t0, matched: !!saved && (expectNodes === null || (saved.nodes || []).length === expectNodes) };
}

/**
 * 自动版本名：对比线上现状生成「改了什么」的中文摘要。
 * 任何走「更新已有应用」的路径都该用它 —— 否则版本历史里只有时间戳。
 * @returns {Promise<string|null>} 拿不到线上现状时返回 null（调用方退回时间戳）
 */
async function autoVersionName(appId, nodes, edges) {
  try {
    const cur = await client.get(`/api/core/app/detail?appId=${appId}`);
    const { summary, details } = summarizeWorkflowChange(
      { nodes: cur.nodes || [], edges: cur.edges || [] },
      { nodes, edges },
    );
    const d = new Date();
    const p2 = n => String(n).padStart(2, '0');
    if (details.length) {
      process.stderr.write(`· 本次改动：${details.slice(0, 8).join(' / ')}${details.length > 8 ? ' …' : ''}\n`);
      process.stderr.write(`  想自定义版本名：-m "一句话说明改了什么"\n`);
    }
    return `${summary} ${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`;
  } catch {
    return null;
  }
}

async function deployWorkflow({ appId, nodes, edges, chatConfig, versionName, publish = true }) {
  // ★ version 字段（如 "v2"）：4.17.4 起 publish 必填。缺了服务端返回 200 但整包被丢弃，
  //   表现为「wf build 全绿、version/latest 一直是老版本、OpenAPI 跑的是旧参数」。
  let appVersion = 'v2';
  try {
    const d = await client.get(`/api/core/app/detail?appId=${appId}`);
    appVersion = d.version || 'v2';
  } catch { /* 读不到就用默认 */ }
  // ★ autoSave 与 isPublish 在服务端互斥（publish.ts: `if (autoSave) { 存草稿; return; }`），
  //   一次调用同时传两个开关 = 只存草稿、发布被静默忽略。必须分两次：先草稿（画布可见），
  //   再发布（OpenAPI 读的是 publishedVersionId）。见 lib/app-publish.mjs。
  const bodies = publishRequestBodies({
    nodes, edges, chatConfig, version: appVersion,
    versionName: versionName || versionStamp(), publish,
  });
  for (const body of bodies) {
    await client.post(`/api/core/app/version/publish?appId=${appId}`, body);
  }

  // ★ 发布态校验：同名 versionName 会被去重，publish 返回 200 但 version/latest 不变；
  //   运行时（OpenAPI chat）读的是发布版，不校验就会出现「build 全绿、跑起来还是旧参数」。
  if (publish) {
    try {
      const latest = await client.get(`/api/core/app/version/latest?appId=${appId}`);
      const litNodes = latest?.nodes || [];
      if (litNodes.length !== (nodes || []).length) {
        fail(`发布未生效：version/latest 有 ${litNodes.length} 个节点，提交了 ${(nodes || []).length} 个`, {
          subtype: 'publish_not_applied',
          hint: '服务端按 versionName 去重。传唯一版本名重发：fastgpt wf publish <appId> --name "<时间戳>"',
          nextCommand: `fastgpt wf publish ${appId}`
        });
      }
    } catch (e) {
      if (String(e?.message || '').includes('发布未生效')) throw e;
      /* 读不到就不阻断 */
    }
  }

  // ★ 回读校验：服务端会静默丢弃「结构不合法」的节点（实测 9→3、37→29），
  //   也会把「类型不匹配的引用值」strip 成 null/[]（如 readFiles 的 fileUrlList 变 []）。
  //   publish 返回 200 不代表存进去了，必须回读比对。
  const readback = await waitForStoredWorkflow(appId, { expectNodes: (nodes || []).length });
  const saved = readback.saved;
  if (saved) {
    // 字段级：哪些输入的值被 strip 掉了
    try {
      const d = diffWorkflow({
        submitted: { nodes, edges, chatConfig },
        stored: { nodes: saved.nodes || [], edges: saved.edges || [], chatConfig: saved.chatConfig || {} },
      });
      if ((d.stripped || []).length) {
        fail(`提交后有 ${d.stripped.length} 处字段被服务端 strip（值变 null/[]，运行时读到空）`, {
          subtype: 'validation',
          hint: '引用型输入的值被清空：要么 valueType 与引用源类型不符，要么引用了不存在的节点/输出。'
              + '先跑 fastgpt wf lint <file> --fix fixed.json（自动对齐类型），再 build；若仍被 strip，'
              + '就是引用目标不存在——查 details.被strip的字段 里的 nodeId.outputKey。',
          nextCommand: `fastgpt wf diff ${appId} <file>`,
          details: {
            被strip的字段: d.stripped.slice(0, 12),
            常见原因: [
              '引用型输入的值类型与引用源不符（跑 wf lint --fix 自动对齐）',
              '引用指向了不存在的节点/输出（值会被静默清空）',
              'valueType 写错，如 readFiles 的 fileUrlList 需要 arrayString 而写成了 string',
            ],
            nextCommand: `fastgpt wf diff ${appId} <file>`,
          },
        });
      }
    } catch { /* diff 自身异常不阻断主流程 */ }

    const wantNodes = (nodes || []).length;
    const gotNodes = (saved.nodes || []).length;
    const wantEdges = (edges || []).length;
    const gotEdges = (saved.edges || []).length;
    if (gotNodes !== wantNodes || gotEdges !== wantEdges) {
      const lostNodes = (nodes || []).map(n => n.nodeId).filter(id => !(saved.nodes || []).some(x => x.nodeId === id));
      const lostEdges = (edges || []).filter(e => !(saved.edges || []).some(x => x.source === e.source && x.target === e.target));
      fail(`服务端静默丢弃了节点：提交 ${wantNodes} 节点 / ${wantEdges} 边，实存 ${gotNodes} / ${gotEdges}`, {
        subtype: 'validation',
        details: {
          丢失节点: lostNodes.slice(0, 10),
          缺失边: lostEdges.slice(0, 10).map(e => `${e.source}→${e.target}`),
          常见原因: [
            '节点字段不符合服务端 zod（如 x/y、未知 renderTypeList 值）',
            'parallelRun 的 childrenNodeIdList 与实际子节点不一致',
            '节点引用了不存在的上游输出',
          ],
          nextCommand: `fastgpt wf diff ${appId} <file>   # 看服务端改了什么`,
        },
      });
    }
  }

  return { appId, saved, readback };
}

/**
 * 工具参数契约：pluginModule 必须声明工具需要的参数，否则 agent 传参永远是空。
 * 这个坑很隐蔽——工具照常被调用、返回空结果，看不出是参数没传进去。
 * 只能在在线阶段查（要拉工具详情拿 pluginInput 的 params）。
 */
async function checkToolContracts(nodes) {
  const problems = [];
  for (const n of nodes) {
    if (n.flowNodeType !== 'pluginModule') continue;
    const appId = n.pluginId || n.appId;
    if (!appId) continue;
    const d = await client.get(`/api/core/app/detail?appId=${appId}`).catch(() => null);
    if (!d) { problems.push({ node: n.nodeId, tool: appId, severity: 'error', issue: '工具不存在或当前账号无权限' }); continue; }

    const pin = (d.nodes || []).find(x => x.flowNodeType === 'pluginInput');
    const need = ((pin && pin.inputs) || [])
      .filter(i => i.key !== 'system_forbid_stream')
      .map(i => ({ key: i.key, required: !!i.required }));
    if (!need.length) continue;

    const have = new Set((n.inputs || []).map(i => i.key));
    const missing = need.filter(x => !have.has(x.key));
    const missingRequired = missing.filter(x => x.required);

    if (have.size === 0 || missing.length === need.length) {
      problems.push({
        node: n.nodeId, tool: d.name, severity: 'error',
        issue: `pluginModule 一个参数都没声明，agent 调用时传参全是空对象，工具会「正常返回空结果」`,
        fix: `给该 pluginModule 补 params：${need.map(x => x.key).join(', ')}`
      });
    } else if (missingRequired.length) {
      problems.push({
        node: n.nodeId, tool: d.name, severity: 'warning',
        issue: `缺少工具需要的必填参数：${missingRequired.map(x => x.key).join(', ')}`,
        fix: `补上这些 key，agent 才能传值`
      });
    }
  }
  return problems;
}

/**
 * 知识库白名单：递归下钻文件夹，把「建在文件夹里的嵌套知识库」也收进来。
 * 三条纪律（每条都对应一次线上误判）：
 *   1. folder 与 dataset 分开收集 —— 混在一个数组里，文件夹 id 就能冒充 datasetId 过检；
 *   2. 单层失败只记录、不炸全树 —— 原先 try 包在递归外层，任一层 403/超时就把 realDs
 *      留在初始值 []，整份工作流的知识库全被判「不存在」，报错还指向 ds list；
 *   3. 深度上限 —— 服务端返回成环时不死循环。
 */
const DATASET_SCAN_MAX_DEPTH = 10;
const isDatasetFolder = t => t === 'folder';

async function scanDatasetWhitelist() {
  const datasets = new Set();
  const folders = new Set();
  const errors = [];
  const collect = async (parentId, depth) => {
    if (depth > DATASET_SCAN_MAX_DEPTH) {
      errors.push({ parentId, reason: `目录深度超过 ${DATASET_SCAN_MAX_DEPTH} 层，停止下钻` });
      return;
    }
    let list;
    try {
      list = (await client.post('/api/core/dataset/list', { parentId, searchKey: '' })) || [];
    } catch (e) {
      errors.push({ parentId, reason: e.message || String(e) });
      return;
    }
    for (const x of list) {
      if (!x || !x._id) continue;
      if (isDatasetFolder(x.type)) { folders.add(x._id); await collect(x._id, depth + 1); }
      else datasets.add(x._id);
    }
  };
  await collect(null, 0);
  return { datasets: [...datasets], folders: [...folders], errors };
}

/**
 * 工作流里的知识库引用 vs 团队白名单。
 * 静态 id 才比对；引用形式/非法值单列；白名单扫描不完整时不做「不存在」判定。
 */
async function verifyDatasetRefs(nodes) {
  const refs = collectDatasetRefs(nodes);
  if (!refs.ids.length) {
    return { ...refs, checked: 0, invalid: [], folderRefs: [], notFound: [], incomplete: false, errors: [] };
  }
  const scan = await scanDatasetWhitelist();
  return { ...refs, ...judgeDatasetRefs({ ids: refs.ids, ...scan }) };
}

/** 把「哪些东西没校验」打成一段人话，避免 agent 把「跳过」读成「通过」 */
function printDatasetRefWarnings(refs) {
  const lines = [];
  if (refs.incomplete) lines.push(`白名单扫描不完整（${refs.errors.length} 处失败），本次不判定 datasetId 是否存在`);
  for (const e of refs.errors || []) lines.push(`  ${e.parentId || 'root'}: ${e.reason}`);
  for (const d of refs.dynamic || []) lines.push(`  ${d.node}: ${d.why}`);
  for (const m of refs.malformed || []) lines.push(`  ${m.node}: datasets 里有非法项 ${JSON.stringify(m.value).slice(0, 80)}`);
  for (const s of refs.suspect || []) lines.push(`  ${s.node}: datasetId "${s.id}" 不是 24 位 ObjectId（占位符没替换？）`);
  if (!lines.length) return;
  console.error('\n⚠️  知识库引用未完全校验：');
  lines.forEach(x => console.error(`   ${x}`));
  console.error('');
}

/** 运行时体检：真跑一次 OpenAPI，返回结构化轨迹（不做 out） */
/**
 * 引用来源摘要：{ 文件名: 命中条数 }。
 * 为什么不是只给数量：召回对不对、有没有越权，取决于「命中了哪几篇」；
 * quoteQA 元素字段见 FastGPT SearchDataResponseQuoteItemSchema（sourceName/collectionId/score）。
 */
function summarizeQuoteSources(quotes, limit = 30) {
  if (!Array.isArray(quotes) || !quotes.length) return undefined;
  const count = new Map();
  for (const q of quotes) {
    const name = q?.sourceName || q?.collectionId;
    if (!name) continue;
    count.set(name, (count.get(name) || 0) + 1);
  }
  if (!count.size) return undefined;
  return [...count.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([name, hits]) => ({ name, hits }));
}

async function runWorkflowOnce({ appId, key, variables, question = 'hello', chatId }) {
  // 影子应用刚 create 完，服务端可能还没就绪，第一次请求会 "fetch failed"（网络层，不是 HTTP 错）。
  // 以前直接把它当失败抛出，导致 wf verify 在「没传 --appId」时永远跑不过 run 步。
  // 这里对网络层错误重试 2 次（共 3 次尝试），HTTP 非 200 不重试、原样返回让上层判。
  const payload = JSON.stringify({
    appId, chatId: chatId || `cli-${Date.now()}`, stream: false, detail: true,
    variables, messages: [{ role: 'user', content: question }]
  });
  let res = null;
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      res = await fetch(`${client.base}/api/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
        body: payload,
      });
      break;
    } catch (e) {
      lastErr = e;
      if (attempt < 2) {
        // 影子应用刚建好时常见：服务端还没就绪。打出来，别让 agent 以为卡死
        process.stderr.write(`· 运行时请求失败（${e.message}），${1500 * (attempt + 1)}ms 后重试 ${attempt + 1}/2\n`);
        await new Promise(r => setTimeout(r, 1500 * (attempt + 1)));
      }
    }
  }
  if (!res) {
    return { ok: false, httpStatus: 0, error: `fetch failed（重试 3 次）：${lastErr?.message || ''}` };
  }
  const raw = await res.text();
  if (!res.ok) return { ok: false, httpStatus: res.status, error: raw.slice(0, 200) };
  const json = JSON.parse(raw);
  const content = json.choices?.[0]?.message?.content ?? '';
  let contract;
  try { contract = JSON.parse(content); } catch { /* 非 JSON 输出 */ }
  const trace = (json.responseData || []).map(n => {
    const flat = JSON.stringify({ body: n.body, headers: n.headers });
    return {
      node: n.nodeId || n.moduleName,
      type: n.moduleType,
      httpCode: n.httpResult?.code,
      total: n.httpResult?.data?.total,
      body: n.body,
      headers: n.headers,
      unresolved: [...new Set([...flat.matchAll(/\{\{[^}]{0,60}\}\}/g)].map(m => m[0]))]
    };
  });
  const unresolved = trace.filter(t => t.unresolved.length);
  // ★ 防假通过：HTTP 200 + 拿不到轨迹/空答案，不等于“跑通了”。
  // 之前只判 unresolved.length === 0，导致「发布版本 0 节点、只跑到开始就结束」→ 空 trace → ok:true。
  // 现在明确要求：① 有节点轨迹（trace 非空）② 有非空回答内容。任一不满足即失败。
  const realTrace = trace.filter(t => !['workflowStart', 'pluginInput'].includes(t.type));
  const emptyRun = realTrace.length === 0 && !content.trim();
  const blankAnswer = !content.trim();
  let ok = unresolved.length === 0;
  let failReason = null;
  if (ok && emptyRun) {
    ok = false;
    failReason = '运行时没有产生任何节点轨迹且回答为空——工作流可能只跑到「开始」就结束（常见于发布版本只有 0~1 个节点）';
  } else if (ok && blankAnswer) {
    ok = false;
    failReason = '运行时回答内容为空（choices[0].message.content 为空串）——流程可能没真正执行到输出节点';
  }
  return {
    ok,
    httpStatus: res.status,
    contentLength: content.length,
    outputIsJson: !!contract,
    ...(failReason ? { error: failReason } : {}),
    traceNodeCount: realTrace.length,
    Status: contract?.Status,
    DataSetDate: contract?.DataSetDate,
    domains: contract?.DomainList?.map(d => ({ name: d.name, terms: d.termlist?.length ?? 0 })),
    Error: contract?.Error?.length ? contract.Error : undefined,
    unresolvedVariables: unresolved,
    trace: trace.filter(t => t.type === 'httpRequest468' || t.body || t.headers)
  };
}


// ---------- 本地状态账本：让 agent 不用自己记「我到哪一步了」 ----------
const STATE_PATH = path.join(HOME, 'state.json');
function readState() {
  try { return JSON.parse(fs.readFileSync(STATE_PATH, 'utf8')); } catch { return {}; }
}
function writeState(patch) {
  try {
    const next = { ...readState(), ...patch, updatedAt: new Date().toISOString() };
    fs.writeFileSync(STATE_PATH, JSON.stringify(next, null, 2), { mode: 0o600 });
  } catch {}
}
/** 本地记一份工具名 -> appId，方便 agent 反查 */
function upsertTool(name, appId) {
  const st = readState();
  const tools = st.tools || {};
  tools[name] = { appId, at: new Date().toISOString() };
  writeState({ tools });
}

function trackShadow(appId, action) {
  const st = readState();
  const list = new Set(st.shadowApps || []);
  if (action === 'add') list.add(appId); else list.delete(appId);
  writeState({ shadowApps: [...list] });
}

// ---------- DSL 构建（wf build / wf validate 共用） ----------
function buildFromDsl(dsl) {
  // 原生导出格式（FastGPT 工作流 JSON 直接导出）：节点本身就有 nodeId/flowNodeType，没有 type。
  // 以前只有 wf lint / wf validate 兼容，wf build 会抛「未知节点类型: undefined」，导致只能手改 JSON。
  const rawNodes = dsl.nodes || [];
  if (!rawNodes.some(n => n.type) && rawNodes.length) {
    const nodes = structuredClone(rawNodes);
    const edges = (dsl.edges || []).map(e => Array.isArray(e) ? edge(e[0], e[1], e[2]) : e);
    const chatConfig = dsl.chatConfig || { variables: [], entryPoints: [] };
    return { nodes, edges, chatConfig, native: true };
  }

  const nodes = [];
  for (const spec of rawNodes) {
    const fn = node[spec.type];
    if (!fn) throw new Error(`未知节点类型: ${spec.type}，可用: ${Object.keys(node).join(', ')}`);
    const { type, ...opts } = spec;
    // 引用简写 "n_start:userChatInput" -> ["n_start","userChatInput"]
    for (const k of Object.keys(opts)) {
      const v = opts[k];
      if (typeof v === 'string' && /^[\w-]+:[\w-]+$/.test(v)) opts[k] = v.split(':');
    }
    if (Array.isArray(opts.datasets)) {
      opts.datasets = opts.datasets.map(x => {
        if (typeof x !== 'string') return x;
        const [id, nm] = x.split(':');
        return { datasetId: id, name: nm || id };
      });
    }
    nodes.push(fn(spec.id, opts));
  }
  const edges = (dsl.edges || []).map(e => Array.isArray(e) ? edge(e[0], e[1], e[2]) : e);
  const chatConfig = dsl.chatConfig || { variables: [], entryPoints: [] };
  return { nodes, edges, chatConfig };
}


// ---------- 第三方知识库（apiDataset）----------
/** flag 名 -> 服务端字段名。FastGPT 的第三方知识库四种服务端互斥 */
const API_SERVER_FLAGS = {
  apiServer:      { baseUrl: 'api-base', authorization: 'api-token', basePath: 'api-base-path' },
  yuqueServer:    { userId: 'yuque-user', token: 'yuque-token', basePath: 'yuque-base-path' },
  feishuServer:   { appId: 'feishu-app-id', appSecret: 'feishu-secret', folderToken: 'feishu-folder' },
  dingtalkServer: { appKey: 'dd-app-key', appSecret: 'dd-app-secret', userId: 'dd-user-id',
                    operatorId: 'dd-operator-id', workspaceId: 'dd-workspace-id', rootNodeId: 'dd-root-node' }
};

/** 从 flags 拼出 ApiDatasetServer。一个都没给时返回 undefined（表示不改） */
function buildApiDatasetServer(f) {
  const built = {};
  for (const [serverKey, map] of Object.entries(API_SERVER_FLAGS)) {
    const obj = {};
    for (const [field, flag] of Object.entries(map)) {
      const v = f[flag];
      if (v !== undefined && v !== true) obj[field] = v;
    }
    if (Object.keys(obj).length) built[serverKey] = obj;
  }
  const keys = Object.keys(built);
  if (keys.length > 1) fail(`第三方知识库只能配一种服务端，当前同时给了：${keys.join(' + ')}`);
  return keys.length ? built : undefined;
}

const DATASET_TYPES = ['folder', 'dataset', 'websiteDataset', 'apiDataset', 'feishu', 'yuque', 'dingtalk', 'externalFile'];

// ---------- 集合（文档）标签：FastGPT v4.17.1+ 商业版 ----------
// 实测契约（cloud.fastgpt.cn，2026-11）：
//   1. tag/create 成功返回【裸字符串 ID】，不是 { _id }；
//   2. tag/batchSetCollectionTags 成功返回 null（无响应体），不能靠返回值判断成败，必须回查；
//   3. 写入是 { tagId, value }（ID+值），listV2/detail 读出来是展平的 { tag, value }（标签名+值），两个方向格式不同。
const COLLECTION_TAG_TYPES = ['string', 'number', 'datetime', 'array'];

/** 拉该库全部标签维度（统一成 tagId/tag/tagType 三个字段，屏蔽 _id） */
async function listCollectionTags(datasetId) {
  let d;
  try {
    d = await client.get(`/api/proApi/core/dataset/tag/getAllTags?datasetId=${datasetId}`);
  } catch (e) {
    // 社区版没有 proApi 路由，返回 HTML 404 —— 这不是 bug，是版本能力问题，得说人话
    if (e.code === 404 || /HTTP 404/.test(e.message || '')) {
      failCli('collection_tag_unavailable', { nextCommand: 'fastgpt doctor' });
    }
    throw e;
  }
  return (d?.list || []).map(t => ({
    tagId: t._id,
    tag: t.tag,
    tagType: t.tagType || 'string',
    ...(t.options?.length ? { options: t.options } : {})
  }));
}

async function createCollectionTag(datasetId, tag, tagType) {
  const result = await client.post('/api/proApi/core/dataset/tag/create', { datasetId, tag, tagType });
  return typeof result === 'string' ? result : (result?._id || result?.tagId || result?.id || null);
}

/** 标签名或 tagId → 维度对象。用户习惯敲名字，接口只认 ID，这里做解析。 */
async function resolveCollectionTag(datasetId, tagOrId) {
  if (!tagOrId) fail('缺少 --tag（标签名或 tagId）');
  const all = await listCollectionTags(datasetId);
  const hit = all.find(t => t.tagId === tagOrId || t.tag === tagOrId);
  if (!hit) {
    fail(`标签不存在：${tagOrId}`, {
      subtype: 'tag_not_found',
      options: all.length ? all.map(t => `${t.tag}（${t.tagType}）`) : ['该库还没有任何标签'],
      nextCommand: all.length
        ? `fastgpt ds tag list ${datasetId}`
        : `fastgpt ds tag create ${datasetId} --tag 文档分类`
    });
  }
  return hit;
}

/** 原始字符串 → 对应 tagType 的值：datetime 转 UTC 毫秒，array 支持逗号分隔或 JSON 数组 */
function coerceTagValue(tagType, raw) {
  if (raw === undefined || raw === null || raw === '') return undefined;
  switch (tagType) {
    case 'number': {
      const n = Number(raw);
      if (!Number.isFinite(n)) fail(`--value 必须是数字，收到：${raw}`);
      return n;
    }
    case 'datetime': {
      const ms = /^\d+$/.test(String(raw)) ? Number(raw) : Date.parse(raw);
      if (!Number.isFinite(ms)) fail(`--value 日期无法解析：${raw}（支持 2026-01-01 / ISO / 毫秒时间戳）`);
      return ms;
    }
    case 'array': {
      if (Array.isArray(raw)) return raw.map(String);
      const s = String(raw).trim();
      if (s.startsWith('[')) {
        try {
          const a = JSON.parse(s);
          if (Array.isArray(a)) return a.map(String);
        } catch {}
      }
      return s.split(',').map(x => x.trim()).filter(Boolean);
    }
    default:
      return String(raw);
  }
}

/** "文档分类=合同审核,保密等级=内部" → [[名, 值], ...] */
function parseTagPairs(raw) {
  return String(raw)
    .split(',')
    .map(s => s.trim())
    .filter(Boolean)
    .map(s => {
      const i = s.indexOf('=');
      return i < 0 ? [s, undefined] : [s.slice(0, i).trim(), s.slice(i + 1).trim()];
    });
}

/** 第三方服务端 flag -> 对应的知识库 type（给了就不用手写 --type） */
const SERVER_TYPE_MAP = {
  apiServer: 'apiDataset', yuqueServer: 'yuque', feishuServer: 'feishu', dingtalkServer: 'dingtalk'
};

const AVATAR_BY_TYPE = {
  folder: 'core/dataset/folderColor',
  dataset: 'core/dataset/commonDatasetColor',
  websiteDataset: 'core/dataset/websiteDatasetColor',
  apiDataset: 'core/dataset/externalDatasetColor',
  feishu: 'core/dataset/feishuDatasetColor',
  yuque: 'core/dataset/yuqueDatasetColor',
  dingtalk: 'core/dataset/dingtalkDatasetColor',
  externalFile: 'core/dataset/externalDatasetColor'
};

const onOff = (v) => {
  if (v === undefined) return undefined;
  const s = String(v).toLowerCase();
  if (['on', 'true', '1', 'yes'].includes(s)) return true;
  if (['off', 'false', '0', 'no'].includes(s)) return false;
  return null;
};

/** 分块/训练参数 -> chunkSettings。一个都没给时返回 undefined */
function buildChunkSettings(f) {
  const s = {};
  if (f['training-type']) s.trainingType = f['training-type'];
  if (f['chunk-size']) s.chunkSize = Number(f['chunk-size']);
  if (f['index-size']) s.indexSize = Number(f['index-size']);
  if (f['chunk-splitter']) s.chunkSplitter = f['chunk-splitter'];
  if (f['split-mode']) s.chunkSplitMode = f['split-mode'];
  if (f['setting-mode']) s.chunkSettingMode = f['setting-mode'];
  if (f['qa-prompt']) s.qaPrompt = f['qa-prompt'];
  for (const [flag, key] of [['auto-indexes', 'autoIndexes'], ['image-index', 'imageIndex'],
                             ['index-prefix-title', 'indexPrefixTitle'], ['enhance-name', 'dataEnhanceCollectionName']]) {
    const v = onOff(f[flag]);
    if (v === null) fail(`--${flag} 只能是 on / off`);
    if (v !== undefined) s[key] = v;
  }
  // 服务端默认 chunkSettingMode=auto，会强行把 chunkSize/indexSize/splitMode 覆盖成系统默认值。
  // 给了任何自定义参数却没写 --setting-mode 时自动补 custom，否则参数会被默默丢掉。
  const customFlags = ['chunk-size', 'index-size', 'chunk-splitter', 'split-mode'];
  if (!f['setting-mode'] && customFlags.some((k) => f[k] !== undefined)) {
    s.chunkSettingMode = 'custom';
  }
  return Object.keys(s).length ? s : undefined;
}

/** 网站知识库的抓取配置 */
function buildWebsiteConfig(f) {
  if (!f['website-url']) return undefined;
  return { url: f['website-url'], selector: f['website-selector'] || 'body' };
}

// ---------- 命令实现 ----------

const commands = {
  // ===== 初始化 =====
  /**
   * 首次使用引导：配置服务地址 + 登录，一次完成。
   * 交互式（TTY）会逐步询问；非 TTY 用 --base/--user/--pass 参数。
   */
  async 'init'(args, f) {
    const rl = process.stdin.isTTY
      ? (await import('node:readline/promises')).createInterface({ input: process.stdin, output: process.stdout })
      : null;
    const ask = async (q, def) => {
      if (!rl) return def;
      const a = (await rl.question(q)).trim();
      return a || def;
    };

    try {
      // 1. 服务地址：--preset > --base > 环境变量 > 已有配置 > 交互选择
      let base = null;

      const presetKey = f.preset ? String(f.preset).toLowerCase() : null;
      if (presetKey) {
        const p = BASE_PRESETS[presetKey];
        if (!p) {
          failCli('base_unknown_preset', {
            options: Object.entries(BASE_PRESETS).map(([k, v]) => ({ preset: k, label: v.label, base: v.base }))
          });
        }
        if (p.base) {
          base = p.base;
          console.error(`✓ 使用预设：${p.label} → ${base}`);
        } else {
          // private 等需要手动输入
          if (f.base) base = String(f.base);
          else if (rl) {
            console.error(`\n${p.label} ${p.hint}`);
            base = await ask('部署地址: ');
          } else {
            failCli('not_configured', {
              message: '商业私有化版本需要显式提供地址',
              hint: '运行 fastgpt init --preset private --base <你的地址> --user <账号> --pass <密码>',
              nextCommand: 'fastgpt init --preset private --base https://your-fastgpt-host',
              options: Object.entries(BASE_PRESETS).map(([k, v]) => ({ preset: k, label: v.label, base: v.base, ...(v.hint ? { hint: v.hint } : {}) }))
            });
          }
        }
      }

      if (!base) base = f.base || process.env.FASTGPT_BASE || getBase();

      // 校验 base 是否真的是 FastGPT 服务端（不是官网/文档站）
      if (base) {
        const norm = String(base).replace(/\/+$/, '');
        const host = (() => { try { return new URL(norm).host.toLowerCase(); } catch { return ''; } })();
        const suggestPreset = WEBSITE_TO_PRESET[host];
        const probeUrl = `${norm}/api/common/system/getInitData`;
        let alive = false;
        let status = 0;
        try {
          const r = await fetch(probeUrl, { signal: AbortSignal.timeout(6000) });
          status = r.status;
          if (r.ok) {
            const t = await r.text();
            try { alive = JSON.parse(t)?.code === 200; } catch {}
          }
        } catch {}

        if (!alive) {
          const e = cliError(suggestPreset ? 'base_looks_like_website' : 'base_unreachable', {
            message: suggestPreset
              ? `${norm} 是 FastGPT 官网/文档站，不是服务端`
              : undefined,
            hint: suggestPreset
              ? undefined
              : `${norm} 上没有 FastGPT API（探测 ${probeUrl} 返回 ${status || '无响应'}）。\n` +
                '\n' +
                '可能的正确地址：\n' +
                '  · 国内 SaaS   https://cloud.fastgpt.cn   (--preset cn)\n' +
                '  · 海外 SaaS   https://cloud.fastgpt.io   (--preset global)\n' +
                '  · 本地部署    http://localhost:3000      (--preset local)\n' +
                '  · 私有化      https://your-host           (--preset private --base <地址>)',
            nextCommand: suggestPreset ? `fastgpt init --preset ${suggestPreset}` : 'fastgpt init --preset cn',
            details: { base: norm, probed: probeUrl, status, suggestedPreset: suggestPreset || null }
          });
          console.error('');
          console.error('❌ ' + e.message);
          console.error('');
          console.error(e.hint);
          console.error('');
          out(e.toEnvelope());
          process.exit(exitCodeFor(e));
        }
      }

      if (!base) {
        if (!rl) {
          failCli('not_configured', {
            options: Object.entries(BASE_PRESETS).map(([k, v]) => ({
              preset: k, label: v.label, base: v.base, ...(v.hint ? { hint: v.hint } : {})
            }))
          });
        }
        // 交互选择部署版本
        console.error('\n未配置 FastGPT 服务地址，请选择部署版本：');
        const keys = Object.keys(BASE_PRESETS);
        keys.forEach((k, i) => {
          const p = BASE_PRESETS[k];
          console.error(`  ${i + 1}) ${p.label.padEnd(14)}${p.base || '（需手动输入地址）'}`);
        });
        console.error('');
        const pick = (await ask(`选择 [1-${keys.length}，默认 1]: `, '1')).trim();
        const idx = parseInt(pick, 10) || 1;
        const chosen = BASE_PRESETS[keys[idx - 1]] || BASE_PRESETS.cn;
        base = chosen.base || await ask('部署地址: ');
      }
      if (!base) fail('服务地址不能为空');
      if (!/^https?:\/\//.test(base)) base = 'https://' + base;
      base = base.replace(/\/$/, '');

      saveConfig({ base });
      console.error(`✓ 已保存服务地址到 ${CONFIG_PATH}`);

      // 2. 登录
      const me = await ensureAuth({ interactive: !!rl, user: f.user, pass: f.pass });

      if (f['no-info']) {
        out({ ok: true, base, config: CONFIG_PATH, user: me.username, team: me.team?.teamName });
        await warmModelCache();
        return;
      }

      // 3. 登录成功后自动展示环境快照（默认人类可读）
      console.error(`\n✓ 已连接 ${base}（${me.username} / ${me.team?.teamName}）`);
      console.error('  正在读取环境信息…\n');
      await commands['info']([], {});
      await warmModelCache();   // 静默预热，供后续 wf build 直接用
    } finally {
      rl?.close();
    }
  },

  /**
   * 环境快照：账号连上后一次性摸清家底。
   * 默认快速版（只拉列表做统计），--deep 才逐个拉应用/知识库详情。
   */
  async 'info'(args, f) {
    const deep = !!f.deep;
    const t0 = Date.now();
    const R = {};   // 各项结果
    const errs = [];

    const safe = async (name, fn) => {
      try { return await fn(); } catch (e) { errs.push({ part: name, error: e.message }); return null; }
    };

    // 并发拉取基础数据
    const [me, plan, members, modelsData, appsData, dsData, keysData] = await Promise.all([
      safe('identity', () => client.get('/api/support/user/account/tokenLogin')),
      safe('plan', () => client.get('/api/support/user/team/plan/getTeamPlanStatus')),
      safe('members', async () => {
        const first = await client.post('/api/proApi/support/user/team/member/list', { teamId: null, searchKey: '', pageNum: 1, pageSize: 100 });
        return first;
      }),
      safe('models', () => client.get('/api/core/ai/model/list')),
      safe('apps', () => client.post('/api/core/app/listV2', { parentId: null, searchKey: '' })),
      safe('datasets', () => client.post('/api/core/dataset/list', { parentId: null, searchKey: '' })),
      safe('apiKeys', () => client.post('/api/support/openapi/list', { appId: null }))
    ]);

    // ---- 身份与权限 ----
    let identity = null, team = null, permissions = null, can = null;
    if (me) {
      const t = me.team || {};
      identity = {
        username: me.username, userId: me._id,
        timezone: me.timezone, language: me.language,
        hasPassword: !!me.hasPassword
      };
      team = { name: t.teamName, teamId: t.teamId, tmbId: t.tmbId, balance: t.balance, status: t.status };
      const p = t.permission || {};
      permissions = Object.fromEntries(
        Object.entries(p).filter(([, v]) => typeof v === 'boolean')
      );
      // 派生：语义化能力判断，agent 直接读 can.xxx，不用记原始字段名
      const b = k => p[k] === true;
      can = {
        read: b('hasReadPer') || b('isOwner'),
        write: b('hasWritePer') || b('isOwner'),
        createApp: b('hasAppCreatePer') || b('hasAppCreateRole') || b('isOwner'),
        createDataset: b('hasDatasetCreatePer') || b('hasDatasetCreateRole') || b('isOwner'),
        createApiKey: b('hasApikeyCreatePer') || b('hasApikeyCreateRole') || b('isOwner'),
        createSkill: b('hasSkillCreatePer') || b('hasSkillCreateRole') || b('isOwner'),
        manageModels: b('hasModelCreatePer') || b('hasModelCreateRole') || b('isOwner'),
        manageMembers: b('hasManagePer') || b('isOwner'),
        isOwner: b('isOwner')
      };
      can.readOnly = !can.write;
    }

    // ---- 套餐 ----
    let planInfo = null;
    if (plan?.standard) {
      const s = plan.standard;
      planInfo = {
        type: s.type, expiredTime: s.expiredTime,
        maxTeamMember: s.maxTeamMember,
        totalPoints: s.totalPoints,
        surplusPoints: s.surplusPoints != null ? Math.round(s.surplusPoints) : null
      };
    }

    // ---- 成员 ----
    let memberInfo = null;
    if (members) {
      const list = members.list || [];
      const byRole = {};
      for (const m of list) { const r = m.role || 'member'; byRole[r] = (byRole[r] || 0) + 1; }
      memberInfo = { total: members.total ?? list.length, byRole };
    }

    // ---- 模型 ----
    let modelInfo = null;
    if (modelsData) {
      const ms = modelsData.models || [];
      const byType = {};
      for (const m of ms) byType[m.type] = (byType[m.type] || 0) + 1;
      modelInfo = { total: ms.length, byType, llmNames: ms.filter(m => m.type === 'llm').map(m => m.name).slice(0, 5) };
    }

    // ---- 应用 ----
    let appInfo = null;
    const appList = appsData?.list || appsData || [];
    if (appsData) {
      const byType = {};
      for (const a of appList) byType[a.type] = (byType[a.type] || 0) + 1;
      appInfo = { total: appList.length, byType };
    }

    // ---- 知识库 ----
    let dsInfo = null;
    const dsList = dsData || [];
    if (dsData) {
      const byType = {}, byVector = {};
      for (const d of dsList) {
        byType[d.type] = (byType[d.type] || 0) + 1;
        const vm = typeof d.vectorModel === 'string' ? d.vectorModel : d.vectorModel?.name;
        if (vm) byVector[vm] = (byVector[vm] || 0) + 1;
      }
      dsInfo = { total: dsList.length, byType, byVectorModel: byVector };
    }

    // ---- API Key ----
    let keyInfo = null;
    if (keysData) keyInfo = { total: (keysData || []).length };

    // ---- 深度扫描 ----
    let deepInfo = null;
    if (deep) {
      const wfApps = appList.filter(a => ['advanced', 'simple', 'chatAgent'].includes(a.type));
      const modelIds = new Set();
      const topologies = [];
      for (const a of wfApps) {
        try {
          const d = await client.get(`/api/core/app/detail?appId=${a._id}`);
          for (const n of d.nodes || []) {
            for (const inp of n.inputs || []) {
              if (inp.key === 'modelId' && typeof inp.value === 'string' && /^[0-9a-f]{24}$/i.test(inp.value)) {
                modelIds.add(inp.value);
              }
            }
          }
          topologies.push({
            appId: a._id, name: a.name, type: a.type,
            nodes: (d.nodes || []).length, edges: (d.edges || []).length,
            published: !!d.publishedVersionId,
            nodeTypes: [...new Set((d.nodes || []).map(n => n.flowNodeType))]
          });
        } catch {}
      }
      const dsDetails = [];
      for (const d of dsList.filter(x => x.type === 'dataset')) {
        try {
          const cols = await client.post('/api/core/dataset/collection/listV2', {
            datasetId: d._id, parentId: null, pageNum: 1, pageSize: 1
          });
          dsDetails.push({ datasetId: d._id, name: d.name, documents: cols.total ?? 0 });
        } catch {}
      }
      deepInfo = { modelIds: [...modelIds], workflows: topologies, datasets: dsDetails };
    }

    const modelIdCount = deepInfo ? deepInfo.modelIds.length : (modelInfo ? '未知（加 --deep 统计）' : 0);
    const ready = !!me && (deep ? deepInfo.modelIds.length > 0 : true);

    const payload = {
      ok: !errs.length,
      base: getBase(),
      elapsed: `${Date.now() - t0}ms`,
      identity, team, permissions, can, plan: planInfo,
      members: memberInfo, models: modelInfo,
      apps: appInfo, datasets: dsInfo, apiKeys: keyInfo,
      ...(deepInfo ? { deep: deepInfo } : {}),
      ready,
      summary: !me
        ? '未登录，无法获取信息'
        : `${memberInfo?.total ?? '?'} 名成员 / ${modelInfo?.total ?? '?'} 个模型 / ${appInfo?.total ?? '?'} 个应用 / ${dsInfo?.total ?? '?'} 个知识库`
            + (planInfo?.surplusPoints != null ? ` / 剩余积分 ${planInfo.surplusPoints}` : '')
            + (deep ? ` / ${deepInfo.modelIds.length} 个可用 modelId` : '')
            + (can?.readOnly ? ' / ⚠ 只读账号' : ''),
      ...(errs.length ? { errors: errs } : {})
    };

    if (f.json) { out(payload); return; }
    if (!me) { out(payload); return; }

    // ---- 人类可读呈现 ----
    const num = n => n == null ? '-' : n.toLocaleString('en-US');
    const pad = (s, w) => {
      // 中文字符占 2 列，做个简单对齐
      const width = [...String(s)].reduce((a, c) => a + (c.charCodeAt(0) > 255 ? 2 : 1), 0);
      return String(s) + ' '.repeat(Math.max(0, w - width));
    };
    const L = [];
    const line = '─'.repeat(46);

    L.push('');
    L.push('  FastGPT 环境');
    L.push('  ' + line);

    L.push(`  ${pad('用户', 10)}${identity.username}`);
    L.push(`  ${pad('团队', 10)}${team.name}`);
    const roleText = can?.isOwner ? '管理员（owner）'
      : can?.manageMembers ? '管理员'
      : can?.write ? '可写成员'
      : '只读成员';
    L.push(`  ${pad('身份', 10)}${roleText}`);

    if (planInfo) {
      const exp = planInfo.expiredTime ? new Date(planInfo.expiredTime).toISOString().slice(0, 10) : '-';
      L.push(`  ${pad('套餐', 10)}${planInfo.type}（到期 ${exp}）`);
      if (planInfo.surplusPoints != null) {
        L.push(`  ${pad('积分', 10)}剩余 ${num(planInfo.surplusPoints)} / 共 ${num(planInfo.totalPoints)}`);
      }
    }
    L.push('');

    L.push('  资源');
    L.push('  ' + line);
    const appTypes = appInfo?.byType || {};
    const wfCount = (appTypes.advanced || 0) + (appTypes.simple || 0) + (appTypes.chatAgent || 0);
    L.push(`  ${pad('工作流', 10)}${wfCount} 个${appTypes.advanced ? `（其中高级编排 ${appTypes.advanced}）` : ''}`);
    const dsTypes = dsInfo?.byType || {};
    L.push(`  ${pad('知识库', 10)}${dsTypes.dataset || 0} 个${dsTypes.folder ? `（另有 ${dsTypes.folder} 个文件夹）` : ''}`);
    if (deepInfo?.datasets?.length) {
      const withDocs = deepInfo.datasets.filter(d => d.documents > 0).length;
      const totalDocs = deepInfo.datasets.reduce((a, d) => a + d.documents, 0);
      L.push(`  ${pad('文档', 10)}${totalDocs} 篇（${withDocs} 个知识库有内容）`);
    }
    L.push(`  ${pad('应用总数', 10)}${appInfo?.total ?? 0} 个（含插件 ${appTypes.plugin || 0}、工具集 ${(appTypes.toolSet || 0) + (appTypes.toolFolder || 0)}）`);
    L.push(`  ${pad('成员', 10)}${memberInfo?.total ?? 0} 人`);
    const llmCount = modelInfo?.byType?.llm || 0;
    L.push(`  ${pad('模型', 10)}${llmCount} 个 LLM${modelInfo?.byType?.embedding ? `，${modelInfo.byType.embedding} 个向量模型` : ''}`);
    if (deepInfo) {
      L.push(`  ${pad('可用模型', 10)}${deepInfo.modelIds.length} 个 modelId 可提取`);
    }
    L.push('');

    L.push('  能力');
    L.push('  ' + line);
    const cap = (ok, text) => L.push(`  ${ok ? '✓' : '✗'} ${text}`);
    cap(can?.write, '创建 / 编辑工作流');
    cap(can?.createDataset, '创建知识库');
    cap(can?.createApiKey, '创建 API Key');
    cap(can?.manageMembers, '管理成员与权限');
    cap(can?.manageModels, '新增模型');
    L.push('');

    if (deepInfo?.workflows?.length) {
      L.push('  工作流明细');
      L.push('  ' + line);
      for (const w of deepInfo.workflows.slice(0, 12)) {
        L.push(`  ${pad(w.name.slice(0, 16), 20)}${w.nodes} 节点 / ${w.edges} 连线 ${w.published ? '已发布' : '草稿'}`);
      }
      if (deepInfo.workflows.length > 12) L.push(`  … 另有 ${deepInfo.workflows.length - 12} 个`);
      L.push('');
    }

    if (deepInfo?.datasets?.length) {
      L.push('  知识库明细');
      L.push('  ' + line);
      for (const d of deepInfo.datasets) {
        L.push(`  ${pad(d.name.slice(0, 16), 20)}${d.documents} 篇文档`);
      }
      L.push('');
    }

    if (!ready) {
      L.push('  ⚠ 环境未就绪，运行 fastgpt doctor 查看原因');
      L.push('');
    }

    console.log(L.join('\n'));
  },

  /**
   * 环境自检：一次性告诉用户/agent 现在能不能干活，缺什么。
   * 目的是把「跑到第三步才发现缺模型」提前到「一进来就知道」。
   */
  async 'doctor'(args, f) {
    const checks = [];
    const add = (name, ok, detail, fix) => checks.push({ check: name, ok, detail, ...(fix ? { fix } : {}) });

    // 1. 配置
    const base = getBase();
    add('服务地址', !!base, base || '未配置',
      base ? null : 'fastgpt init --preset cn|global|local，或 --preset private --base <地址>');

    // 2. 可达性 —— 必须是真的 FastGPT 服务端，不是官网页面
    if (base) {
      const t0 = Date.now();
      const norm = String(base).replace(/\/+$/, '');
      const host = (() => { try { return new URL(norm).host.toLowerCase(); } catch { return ''; } })();
      const isWebsite = !!WEBSITE_TO_PRESET[host];
      try {
        const r = await fetch(norm + '/api/common/system/getInitData', { signal: AbortSignal.timeout(8000) });
        const ms = Date.now() - t0;
        if (!r.ok) {
          add('服务可达', false, `HTTP ${r.status}（${base} 不是 FastGPT 服务端）`,
            isWebsite
              ? `${host} 是官网/文档站。用 fastgpt init --preset ${WEBSITE_TO_PRESET[host]}（${BASE_PRESETS[WEBSITE_TO_PRESET[host]].base}）`
              : `确认地址是否正确，或服务是否启动。SaaS 用 --preset cn / global，自建用 --preset local`);
        } else {
          const text = await r.text();
          let parsed = null;
          try { parsed = JSON.parse(text); } catch {}
          if (parsed?.code === 200) {
            add('服务可达', true, `${ms}ms`, null);
          } else {
            add('服务可达', false, '返回的不是 FastGPT API 响应（可能撞上了前端页面）',
              '检查 base 是否正确：国内 cloud.fastgpt.cn / 海外 cloud.fastgpt.io');
          }
        }
      } catch (e) {
        add('服务可达', false, e.message, '检查 FASTGPT_BASE 与网络');
      }
    } else {
      add('服务可达', false, '跳过（未配置地址）', 'fastgpt init');
    }

    // 3. 登录
    const me = base ? await checkAuth().catch(() => null) : null;
    add('登录状态', !!me, me ? `${me.username} / ${me.team?.teamName}` : '未登录', me ? null : 'fastgpt init');

    // 3.5 商业版 API（proApi）—— 权限相关命令全依赖它
    if (me) {
      let proOk = false, proDetail = '', proFix = null;
      try {
        const r = await fetch(getBase() + '/api/proApi/support/user/team/member/count', {
          headers: { Cookie: client.cookieHeader, 'fastgpt-web-request': 'fastgpt' },
          signal: AbortSignal.timeout(8000)
        });
        const text = await r.text();
        let j = null; try { j = JSON.parse(text); } catch {}
        if (j?.code === 200) {
          proOk = true; proDetail = '可用';
        } else if (/未配置商业版链接|FastGPTProUrl|pro.*url/i.test(text)) {
          proDetail = '未配置商业版（FastGPTProUrl 为空）';
          proFix = '当前是社区版。权限命令不可用：perm dataset/collection/app/member/team/invite ' +
                   '全部走 proApi，只有创建/上传/训练/检索这些 /api/core/* 能用。' +
                   '需要权限功能请升级到商业版并配置 FASTGPT_PRO_URL';
        } else if (r.status === 404) {
          proDetail = 'proApi 路由不存在（HTTP 404）';
          proFix = '当前版本没有商业版接口。权限命令不可用，其余命令正常';
        } else if (j?.code === 401 || j?.code === 403) {
          proDetail = `商业版 API 拒绝（${j?.message || r.status}）`;
          proFix = '检查登录状态；部分商业版功能需要对应套餐';
        } else {
          proDetail = `HTTP ${r.status} ${String(j?.message || '').slice(0, 60)}`;
          proFix = '权限命令可能不可用，其余命令不受影响';
        }
      } catch (e) {
        proDetail = e.message;
        proFix = '网络异常或 proApi 不可达';
      }
      add('商业版 API', proOk, proDetail, proFix);
    } else {
      add('商业版 API', false, '跳过（未登录）', 'fastgpt init');
    }

    // 3.5) API Key —— chat run / wf check-run / wf verify 的运行时验证全靠它。
    //      缺失或用了别的实例的 key，症状是「HTTP 200 + 空回答」，很难反推。
    {
      const k = readApiKey();
      const srcLabel = { account: '账号目录', env: '环境变量 FASTGPT_APP_KEY', flag: '命令行 --key', 'legacy-cwd': '当前目录 .fastgpt/apikey（旧机制）' }[k.source] || '未知';
      add('API Key', !!k.key,
        k.key
          ? `${srcLabel}：${(k.path || apiKeyPath()).replace(process.env.HOME || '', '~')}`
          : `缺失（${apiKeyPath().replace(process.env.HOME || '', '~')}）`,
        k.key
          ? (k.source === 'legacy-cwd' ? '旧机制：建议改到账号目录（fastgpt apikey create），否则换实例会静默用错 key' : null)
          : 'fastgpt apikey create --name cli');
    }

    // 4. 模型可用性（能否拿到 modelId）
    let modelIds = [];
    if (me) {
      try { modelIds = await scanModelIds(); } catch {}
      const scanSrc = lastModelScan?.source === 'cache'
        ? `，缓存于 ${lastModelScan.scannedAt || '未知时间'}（--refresh-model 可重扫）`
        : '（实时扫描）';
      add('可用模型', modelIds.length > 0,
        modelIds.length ? `${modelIds.length} 个可提取的 modelId${scanSrc}` : '没有任何应用配置过模型',
        modelIds.length ? null : '在 WebUI 任意应用中拖入「AI 对话」节点并选模型后保存，再运行 fastgpt model id');
    } else {
      add('可用模型', false, '跳过（未登录）', 'fastgpt init');
    }

    // 5. 知识库
    let dsCount = 0;
    if (me) {
      try {
        const d = await client.post('/api/core/dataset/list', { parentId: null, searchKey: '' });
        dsCount = (d || []).length;
      } catch {}
      add('知识库', true, `${dsCount} 个（知识库问答可选，非必需）`);
    }

    // 6. 应用
    let appCount = 0;
    if (me) {
      try {
        const d = await client.post('/api/core/app/listV2', { parentId: null, searchKey: '' });
        appCount = (d.list || d || []).length;
      } catch {}
      add('应用', true, `${appCount} 个`);
    }

    const blockers = checks.filter(c => !c.ok && c.fix);
    const canWork = !!me && modelIds.length > 0;

    if (f.brief) {
      // 只报结论与阻塞项，省掉通过的明细
      const lines = [
        `ready=${canWork}${blockers.length ? ' blockers=' + blockers.length : ''}`,
        canWork ? '环境就绪，可以建工作流（fastgpt wf build）' : '还不能建工作流',
        ...blockers.map(c => `  ✗ ${c.check}: ${c.detail}  → ${c.fix}`),
      ];
      process.stdout.write(lines.join('\n') + '\n');
      process.exitCode = blockers.length ? 1 : 0;
      return;
    }

    out({
      ok: blockers.length === 0,
      ready: canWork,
      summary: canWork
        ? '环境就绪，可以建工作流（fastgpt wf build）'
        : '还不能建工作流，先解决下面标 ✗ 的项',
      checks,
      ...(blockers.length ? { next: blockers[0].fix } : {}),
      ...(!base ? { presets: Object.entries(BASE_PRESETS).map(([k, v]) => ({ preset: k, label: v.label, base: v.base })) } : {}),
      version: PKG_VERSION
    });
  },

  // ===== DSL schema：给 agent 用的能力清单，不用读源码 =====
  async 'schema'(args, f) {
    const only = args[0];
    const NODE_SCHEMA = {
      start: {
        ctor: "start(id, { x?, y?, name?, withFiles? })",
        fields: { withFiles: "boolean，true 时 start 节点声明文件输入（配合 readFiles 用）" },
        example: { type: "start", id: "n_start", withFiles: false },
        note: "所有工作流必须且只能有一个 start",
      },
      readFiles: {
        ctor: "readFiles(id, { files, name?, x?, y? })",
        fields: { files: "[nodeId, outputId] 引用，通常 REF('n_start','userFiles')" },
        example: { type: "readFiles", id: "n_read", files: ["n_start", "userFiles"] },
        note: "只解析文本类文件；docx/pdf 需 start.withFiles=true",
      },
      chat: {
        ctor: "chat(id, { modelId, prompt?, question?, quoteQA?, history?, name?, x?, y?, responseText?, reasoning?, reasoningEffort? })",
        fields: {
          modelId: "24 位 ObjectId，用 fastgpt model id 提取，不是模型名",
          prompt: "string 或 [nodeId, outputId] 引用",
          question: "同上",
          responseText: "boolean，是否让节点自身输出（有 answerNode 消费时会被构建期自动置 false）",
          reasoning: "boolean，仅 reasoning 模型（如 deepseek-v4.1-flash）有意义",
          reasoningEffort: "'minimal' | 'medium' | 'high'",
        },
        example: { type: "chat", id: "n_ai", modelId: "<24位ObjectId>", prompt: "你是助手", question: ["n_start", "userChatInput"] },
        note: "★ 是否流式由 autoTuneNodeParams 决定：被某个 answerNode 引用→false（不流式）；无 answerNode 消费→true（token 级流式）",
      },
      answer: {
        ctor: "answer(id, { content, name?, x?, y? })",
        fields: { content: "string 或 [nodeId, outputId]；引用 chat 输出可让其非流式" },
        example: { type: "answer", id: "n_answer", content: ["n_ai", "answerText"] },
        note: "多个 answerNode 分属互斥分支时，校验器只告警不报错",
      },
      ifElse: {
        ctor: "ifElse(id, { conditions, name?, x?, y? })",
        fields: {
          conditions: "ifElseList 数组，元素形如 { branchId, condition:'AND'|'OR', list:[{ variable:[nodeId, key], condition:'equalTo', value:'x', valueType:'input'|'reference' }] }",
        },
        example: {
          type: "ifElse", id: "n_if",
          conditions: [{ branchId: "parse", condition: "AND", list: [{ variable: ["VARIABLE_NODE_ID", "type"], condition: "equalTo", value: "parse", valueType: "input" }] }],
        },
        note: "★ ELSE 是内建兜底分支，不用声明，直接 edge(src,dst,'ELSE')；条件 value 必须是字符串（布尔写 \"true\"）",
      },
      classify: { ctor: "classify(id, { modelId, prompt?, question?, branches, name?, x?, y? })", fields: { branches: "分支数组" }, example: { type: "classify", id: "n_cls", modelId: "<id>", branches: [] }, note: "LLM 意图识别分流，与 ifElse（确定性条件）区分" },
      datasetSearch: {
        ctor: "datasetSearch(id, { datasets, question, similarity?, limit?, searchMode?, embeddingWeight?, usingReRank?, rerankModelId?, rerankWeight?, extensionQuery?, extensionModelId?, extensionBg?, authTmbId?, tagFilter?, tagFilterVersion?, questionKey?, name?, x?, y? })",
        fields: {
          datasets: "知识库数组，元素 {datasetId, name}；简写字符串 'id:名字' 也行",
          question: "用户问题引用，如 ['n_start','userChatInput']",
          searchMode: "embedding | fullTextRecall | mixedRecall（默认 embedding）",
          usingReRank: "是否 Rerank（还需 rerankModelId 指向模型 ObjectId）",
          extensionQuery: "是否用 LLM 扩展检索词（还需 extensionModelId）",
          authTmbId: "true = 按触发成员的权限过滤知识库（4.17+，boolean）",
          tagFilter: "标签过滤。三种写法：① 结构化对象 {logic,open,conditions[]}；② 老写法 {tags:{标签名:[值]}}（自动置 version=legacy）；③ JSON 字符串。若要整块由上游输出提供（AI 生成 filter），不要用这个参数，直接改节点：selectedType='reference'、value=['<节点id>','<输出key>']",
          tagFilterVersion: "structured | legacy，一般不用给（按 tagFilter 形状推断）",
          questionKey: "默认 datasetSearchInput（4.18 只认这个；写 userChatInput 提交时会被 strip，检索问题变空）"
        },
        outputsContract: {
          quoteQA: "datasetQuote，接到 chat 节点 quoteQA 或 answer 里用 $n_ds.quoteQA$ 引用"
        },
        warning: "标签过滤是商业版能力：实例 feConfigs.isPlus=false 时服务端静默忽略，不报错",
        example: {
          type: "datasetSearch", id: "n_ds", datasets: ["<dsId>:知识库名"],
          question: ["n_start", "userChatInput"],
          tagFilter: { logic: "AND", open: true, conditions: [{ tag: "用户组", tagType: "string", op: "in", value: ["张三"] }] }
        }
      },
      textConcat: { ctor: "textConcat(id, { texts, name?, x?, y? })", fields: { texts: "数组，元素为 string 或引用" }, example: { type: "textConcat", id: "n_tc", texts: ["前缀", ["n_ai", "answerText"]] } },
      code: {
        ctor: "code(id, { code, language?, name?, inputs?, outputs?, x?, y? })",
        fields: {
          code: "函数体字符串，形如 async function main({ a }) { return { x } }",
          inputs: "动态输入项数组，元素 { key, label?, value: [nodeId, outputId], valueType?, required? }。只能引用，不能写常量（除非用 wf lint --inline-consts 内联）",
          outputs: "输出定义数组，元素 { id, key, type, valueType?, label?, description? }。省略则默认 system_rawResponse(object) + system_error_text(string)"
        },
        outputsContract: {
          required: ['id', 'key', 'type'],
          type: { enum: ['static', 'error', 'hidden', 'source', 'dynamic'], note: '自定义输出固定用 static' },
          valueType: {
            enum: ['string', 'number', 'boolean', 'object', 'arrayString', 'arrayNumber', 'arrayBoolean', 'arrayObject', 'arrayAny', 'any', 'chatHistory', 'datasetQuote', 'dynamic'],
            note: '不填则服务端按 any 处理，但下游引用会失去类型提示'
          },
          optional: ['label', 'description', 'valueDesc', 'defaultValue', 'required'],
          warning: 'type / valueType 写了枚举外的值 → 服务端直接 400 "Data validation error"。id 与 key 都要给且建议同值'
        },
        example: {
          type: "code", id: "n_code", language: "js",
          code: "async function main({ raw }) { return { ok: true, text: String(raw) } }",
          outputs: [
            { id: 'ok', key: 'ok', type: 'static', label: '是否成功', valueType: 'boolean' },
            { id: 'text', key: 'text', type: 'static', label: '文本', valueType: 'string' }
          ]
        },
        note: "code 必须 return 一个对象；返回的 key 才能被下游引用。输出没声明就在 return 里给 → 下游选不到"
      },
      http: { ctor: "http(id, { url, method?, headers?, params?, jsonBody?, formBody?, contentType?, timeout?, name?, x?, y? })", fields: { headers: "字段名是 system_httpHeader（单数）" }, example: { type: "http", id: "n_http", url: "https://example.com", method: "GET" }, note: "body 里变量引用用 {{$nodeId.outputId$}}" },
      pluginInput: { ctor: "pluginInput(id, { params, name?, x?, y? })", fields: { params: "参数定义数组" }, example: { type: "pluginInput", id: "n_in", params: ["a", "b"] } },
      pluginOutput: { ctor: "pluginOutput(id, { from, name?, x?, y? })", fields: { from: "[nodeId, outputId]" }, example: { type: "pluginOutput", id: "n_out", from: ["n_ai", "answerText"] } },
      raw: { ctor: "raw(id, { node })", fields: { node: "完整原生节点对象，逃生舱" }, example: { type: "raw", id: "n_x", node: {} }, note: "CLI 没覆盖的节点类型用这个兜底" },
    };

    if (only) {
      const spec = NODE_SCHEMA[only];
      if (!spec) {
        fail(`未知节点类型：${only}`, {
          hint: 'schema 只接受【节点类型】（start/chat/code/ifElse/…），不接受命令名。看全部节点：fastgpt schema',
          options: Object.keys(NODE_SCHEMA),
          nextCommand: 'fastgpt schema'
        });
        return;
      }
      // 指定节点时只吐这一个节点的规格，不再附整份 DSL 骨架（否则和全量输出长得一样，看不出区别）
      out({
        ok: true, dslVersion: '1.0', nodeType: only, ...spec,
        tips: ['看全部节点类型：fastgpt schema', `要连线/变量写法：fastgpt schema（无参，含 file/edges/variables 契约）`]
      });
      return;
    }

    const pick = NODE_SCHEMA;

    out({
      ok: true,
      dslVersion: '1.0',
      file: {
        required: ['nodes', 'edges'],
        optional: ['appId', 'versionName', 'publish', 'chatConfig'],
        appId: '不填则新建应用；填了则更新该应用',
      },
      nodes: {
        path: 'nodes[]',
        fields: { type: '节点类型', id: '节点唯一 id，连线与变量引用都用它', modelId: 'chat/classify/agent 必填，24 位 ObjectId' },
        note: '其余字段按 type 各自定义，见 nodeTypes',
      },
      edges: {
        path: 'edges[]',
        format: '[source, target] 或 [source, target, branchKey]',
        branchKey: '仅 ifElse/classify 的分支出口需要；内建兜底分支写 "ELSE"',
        example: [['n_start', 'n_ai'], ['n_if', 'n_read', 'parse'], ['n_if', 'n_err', 'ELSE']],
      },
      variables: {
        path: 'chatConfig.variables[]',
        fields: {
          key: '变量名，prompt/question 里用它引用',
          label: '画布上显示的名字',
          type: '★ 声明类型，固定填空串 "input"（不是数据类型！）',
          valueType: '值的类型："string" | "number" | "boolean"',
          required: 'boolean，是否必填',
          description: 'string，给调用方看的说明',
        },
        usage: '在 prompt/question 里引用写 ["VARIABLE_NODE_ID", "<key>"]',
        example: [{ key: 'type', label: '任务类型', type: 'input', valueType: 'string', required: false, description: 'parse/outline/extract/compose' }],
        warning: '写成 { type: "string" } 会 400 "Data validation error" —— type 是声明类型，数据类型放 valueType',
      },
      nodeTypes: pick,
      tips: [
        '离线自检：fastgpt wf lint <file>（不需要登录）',
        '验证再发布：fastgpt wf verify <file>（影子应用跑完即删）',
        'modelId 用 fastgpt model id 提取，不要手写模型名',
        'CLI 没覆盖的节点用 { type: "raw", id, node: <原生对象> }',
        '裸调 API 时的必需 header：Cookie: fastgpt_token=<token>、appId: <appId>、fastgpt-web-request: fastgpt',
        '  ↑ 缺 fastgpt-web-request 会 401，即使 token 有效',
        '精简输出：app list --brief（每行 id<TAB>name<TAB>type）、doctor --brief（只报结论与阻塞项）',
      ],
    });
  },

  // ===== 认证 =====
  async 'auth login'(args, f) {
    const user = f.user || process.env.FASTGPT_USER;
    const pass = f.pass || process.env.FASTGPT_PASS;
    // 无参数时走交互引导（密码 / 扫码）
    if (!user || !pass) {
      if (!process.stdin.isTTY) {
        fail(
          '在非交互环境下需要显式提供凭证。二选一：\n' +
          '  fastgpt auth login --user <账号> --pass <密码>\n' +
          '  fastgpt auth scan        # 打开浏览器扫码（需有图形界面）\n\n' +
          '如果是首次使用，建议先运行：fastgpt init'
        );
      }
      const me = await ensureAuth({ interactive: true });
      out({ ok: true, user: me.username, userId: me._id, team: me.team?.teamName, tmbId: me.team?.tmbId });
      await warmModelCache();   // 静默预热 modelId 缓存
      return;
    }
    const u = await passwordLogin(user, pass);
    out({ ok: true, user: u.username, userId: u._id, team: u.team?.teamName, tmbId: u.team?.tmbId });
    await warmModelCache();
  },

  async 'auth scan'(args, f) {
    // 第二轮：继续未完成的会话
    if (f.wait && f['session-id']) {
      const me = await resumeScan(String(f['session-id']), { timeoutSec: Number(f.timeout) || 240 });
      out({ ok: true, user: me.username, userId: me._id, team: me.team?.teamName, tmbId: me.team?.tmbId });
      await warmModelCache();
      return;
    }
    // 第一轮：--no-wait 立即返回，交给用户操作
    const r = await scanLogin({ timeoutSec: Number(f.timeout) || 240, noWait: !!f['no-wait'] });
    if (r?.noWait) { out({ ok: true, ...r, action_required: 'user' }); return; }
    out({ ok: true, user: r.username, userId: r._id, team: r.team?.teamName, tmbId: r.team?.tmbId });
    await warmModelCache();
  },

  async 'auth whoami'() {
    const me = await checkAuth();
    if (!me) { out({ ok: false, error: '未登录或登录已失效', hint: '执行 fastgpt auth login 或 fastgpt auth scan' }); process.exit(1); }
    out(me);
  },

  async 'auth logout'() { client.clearCookie(); out({ ok: true }); },

  // ===== 多账号（实例 × 凭据）=====
  /** 列出所有账号：名称/域名/版本/登录状态/项目绑定。 */
  async 'account list'() {
    const rows = listAccounts();
    const proj = accountFromProject();
    out({
      ok: true,
      accountsDir: accountsDir(),
      active: activeAccount(),
      current: { name: ACCOUNT.name, source: ACCOUNT.source, home: HOME },
      projectBinding: proj || null,
      accounts: rows,
      note: rows.length ? undefined : '还没有账号。新建：fastgpt account create <名字> --preset cn',
    });
  },

  /** 显示当前生效的账号及来源。 */
  async 'account current'() {
    out({
      ok: true,
      name: ACCOUNT.name,
      source: ACCOUNT.source,   // arg | env | project | active | default
      home: HOME,
      base: getBase() || null,
      projectBinding: accountFromProject() || null,
      hint: ACCOUNT.name
        ? undefined
        : '当前是默认目录（无账号绑定）。cd 进带 .fastgpt/account 的项目，或用 --account <名字> / fastgpt account use <名字>',
    });
  },

  /** 切换全局默认账号。 */
  async 'account use'(args, f) {
    const name = args[0] || f?.account;
    if (!name) fail('用法: fastgpt account use <名字>');
    assertAccountName(name);
    if (!accountExists(name)) fail(`账号 ${name} 不存在（先 fastgpt account create ${name}）。现有：${listAccounts().map(a => a.name).join(', ') || '无'}`);
    setActiveAccount(name);
    out({ ok: true, active: name, note: '已切换全局默认账号。项目目录里的 .fastgpt/account 绑定优先级更高' });
  },

  /** 清除全局默认账号。 */
  async 'account unuse'() {
    clearActiveAccount();
    out({ ok: true, note: '已清除全局默认账号，回退到 ~/.fastgpt' });
  },

  /**
   * 在某个项目目录绑定账号（写 .fastgpt/account）。
   * 这样 cd 进该目录 / agent 在里面跑，CLI 自动用该账号。绑定文件只含名字，可进 git。
   */
  async 'account link'(args, f) {
    const name = args[0] || f?.account;
    if (!name) fail('用法: fastgpt account link <名字> [--dir <目录>]');
    assertAccountName(name);
    if (!accountExists(name)) fail(`账号 ${name} 不存在（先 fastgpt account create ${name}）`);
    const p = linkProject(name, f.dir || process.cwd());
    out({ ok: true, linked: name, file: p, note: '该目录（及子目录）下 agent 调用 CLI 会自动用这个账号' });
  },

  async 'account unlink'(args, f) {
    const ok = unlinkProject(f.dir || process.cwd());
    out({ ok, note: ok ? '已解除当前目录的账号绑定' : '当前目录没有绑定' });
  },

  /**
   * 新建账号目录（仅建壳 + 写 base）。login 置空，指导用户下一步。
   * 创建后可用 --use 设为全局默认，--link 同时绑定到当前目录。
   */
  async 'account create'(args, f) {
    const name = args[0] || f.name;
    if (!name) fail('用法: fastgpt account create <名字> --base <地址> [--use] [--link]');
    assertAccountName(name);
    if (accountExists(name)) fail(`账号 ${name} 已存在，换名字或用 fastgpt account remove ${name}`);

    const preset = f.preset;
    let base = f.base;
    if (!base && preset) base = BASE_PRESETS[preset]?.base;
    if (!base) fail('需要 --base <实例地址> 或 --preset cn|global|local');

    const dir = path.join(accountsDir(), name);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ base: base.replace(/\/$/, '') }, null, 2), { mode: 0o600 });
    if (f.use) setActiveAccount(name);
    let linked = null;
    if (f.link) linked = linkProject(name, process.cwd());

    out({
      ok: true,
      created: name,
      dir,
      base: base.replace(/\/$/, ''),
      linked,
      next: `登录该账号：fastgpt --account ${name} auth scan（或 auth login）`,
    });
  },

  /** 删除账号目录（凭据全清）。 */
  async 'account remove'(args) {
    const name = args[0];
    if (!name) fail('用法: fastgpt account remove <名字>');
    assertAccountName(name);
    if (!accountExists(name)) fail(`账号 ${name} 不存在`);
    if (activeAccount() === name) clearActiveAccount();
    const dir = path.join(accountsDir(), name);
    fs.rmSync(dir, { recursive: true, force: true });
    out({ ok: true, removed: name });
  },

  // ===== 模型 =====
  async 'model list'(args, f) {
    const d = await client.get('/api/core/ai/model/list');
    let ms = d.models;
    if (f.type) ms = ms.filter(m => m.type === f.type);
    out(ms.map(m => ({ name: m.name, provider: m.provider, type: m.type, testMode: m.testMode })));
  },

  /** 工具市场插件列表（含 system 工具市场 + 团队私有工具）。 */
  async 'plugin list'(args, f) {
    const d = await client.get('/api/core/plugin/team/tool/list');
    let list = Array.isArray(d) ? d : (d?.list || []);
    if (f.search) {
      const q = String(f.search).toLowerCase();
      list = list.filter(t => {
        const nm = typeof t.name === 'object' ? (t.name['zh-CN'] || t.name.en) : t.name;
        return (t.id || '').toLowerCase().includes(q) || String(nm || '').toLowerCase().includes(q);
      });
    }
    out(list.map(t => {
      const nm = typeof t.name === 'object' ? (t.name['zh-CN'] || t.name.en) : t.name;
      return { id: t.id, name: nm, source: t.source, isToolSet: !!t.isToolSet, version: t.version };
    }));
  },

  /**
   * 工具/插件详情：吐 inputSchema 推导的 params（可直接喂 node.pluginModule）。
   * 用途：
   *   - 看某个工具市场插件需要什么参数（如 markdown转文件 = markdown/format/filename）
   *   - 自动生成 pluginModule 节点的 { appId, params }
   */
  async 'plugin schema'(args, f) {
    const toolId = f.toolId || args[0];
    if (!toolId) fail('用法: fastgpt plugin schema <toolId> [--version <v>]');
    const q = `toolId=${encodeURIComponent(toolId)}${f.version ? `&version=${encodeURIComponent(f.version)}` : ''}`;
    const d = await client.get(`/api/core/plugin/team/tool/detail?${q}`);
    if (!d || !d.id) fail(`未找到工具 ${toolId}（先 fastgpt plugin list 查 id）`);

    const spec = toolDetailToPluginSpec(d);
    out(withNotice({
      ok: true,
      toolId: spec.toolId,
      version: spec.version,
      name: spec.name,
      isToolSet: spec.isToolSet,
      avatar: spec.avatar,
      note: spec.note,
      params: spec.params.map(p => ({
        key: p.key, label: p.label, valueType: p.valueType,
        required: p.required, enum: p.enum, default: p.default,
        description: p.description,
      })),
      paramsHuman: describeParams(spec.params),
      outputs: spec.outputs,
      hasSecret: !!spec.secretSchema,
      secretSchema: spec.secretSchema || undefined,
      // 直接可用的构造代码片段
      usage: spec.isToolSet
        ? `工具集，需先展开子工具；不直接生成 pluginModule`
        : `node.pluginModule('<节点id>', { appId: '${spec.toolId}', params: ${JSON.stringify(spec.params.map(p => ({ key: p.key, label: p.label, valueType: p.valueType })), null, 0)} })`,
      next: spec.isToolSet
        ? '这是工具集，用 fastgpt help tool 查看如何展开子工具'
        : `用它挂进工作流：${spec.hasSecret ? '注意该工具需鉴权（secretSchema 非空），先在网页端配好密钥' : '无需密钥'}；记得用 selectedTools edge 连到 tools/agent 节点`,
    }));
  },

  /**
   * 从团队已有应用里提取可用的 modelId（ObjectId）。
   * 这是新账号获取 modelId 的唯一自动途径。
   */
  async 'model id'(args, f) {
    const want = f.name;   // 可选：按模型名筛选
    // 走账号级缓存（<HOME>/models.json）：命中则零 HTTP，--refresh 强制重扫
    const found = await scanModelIds({ refresh: !!f.refresh });
    const meta = {
      source: lastModelScan?.source || 'live',
      scannedAt: lastModelScan?.scannedAt || null,
      account: ACCOUNT.name || null,
      base: getBase(),
    };
    if (!found.length) {
      out({
        ok: false,
        error: '当前团队没有任何应用配置过模型，无法自动获取 modelId',
        howToFix: [
          '方式 A（推荐）：在 FastGPT WebUI 里任选一个应用，左侧拖入「AI 对话」节点，',
          '           点击节点里的模型下拉框选中任意模型，保存（Ctrl+S），然后重新运行本命令。',
          '',
          '方式 B：如果团队里已有配置过模型的应用，确认它出现在 fastgpt app list 里。',
          '',
          '完成后运行：fastgpt model id'
        ]
      });
      process.exit(1);
    }

    // 成功拿到 modelId → 解除阻断
    clearBlock();
    const rows = want ? found.filter(x => x.modelId === want) : found;
    out(rows);

    if (!f.brief) {
      console.error('');
      const cost = meta.source === 'cache'
        ? (lastModelScan?.ageMs != null ? `缓存 ${Math.round(lastModelScan.ageMs / 1000)}s 前` : '账号缓存')
        : `实时扫描 ${lastModelScan?.appsScanned ?? '?'} 个应用 / ${lastModelScan?.elapsedMs ?? '?'}ms`;
      console.error(`来源：${cost}`
        + `${meta.scannedAt ? `（${meta.scannedAt}）` : ''}`
        + `｜账号：${meta.account || '默认'}｜实例：${meta.base}`);
      console.error(`缓存位置：${modelCachePath()}（TTL ${modelCacheTtlMs() / 1000}s，--refresh 强制重扫）`);
    }
  },

  /** 清掉本账号的 modelId 缓存（下次用到时重扫） */
  async 'model clear-cache'() {
    const existed = !!readModelCache();
    const removed = clearModelCache();
    out({
      ok: true,
      removed,
      existed,
      path: modelCachePath(),
      account: ACCOUNT.name || null,
      base: getBase(),
      note: removed
        ? '已清掉本账号缓存，下次 model id / wf build 会重新扫描（每个应用一次请求）'
        : '本来就没有缓存',
    });
  },

  // ===== 应用 =====
  async 'app list'(args, f) {
    const d = await client.post('/api/core/app/listV2', { parentId: null, searchKey: f.search || '', type: f.type || undefined });
    const list = (d.list || d).map?.(x => ({ _id: x._id, name: x.name, type: x.type })) || d;
    if (f.brief) {
      // 紧凑：每行 id<TAB>name<TAB>type，省 60%+ 输出体积
      process.stdout.write(list.map(x => `${x._id}\t${x.name}\t${x.type}`).join('\n') + '\n');
      return;
    }
    out(list);
  },

  async 'app create'(args, f) {
    const { name, type = 'advanced' } = f;
    if (!name) fail('需要 --name');
    // 归入文件夹：--parent-id <folderAppId> 或 --folder <folderAppId>（服务端要求父级必须是 folder 类型）
    const parentId = f.parentId || f['parent-id'] || f.folder || null;
    const appId = await client.post('/api/core/app/create', {
      name, type, parentId,
      avatar: f.avatar || 'core/app/type/workflowFill', intro: f.intro || ''
    });
    // 文件夹不是应用：不包含节点、不能对话、不能发布，提示不能复用 appCreated
    const types = new Set(['advanced', 'simple', 'workflow', 'plugin', 'toolSet']);
    out(withNotice(
      { ok: true, appId, type, ...(parentId ? { parentId } : {}) },
      type === 'folder'
        ? Notice.folderCreated(appId)
        : type === 'plugin'
          ? Notice.pluginPublished(appId)
          : types.has(type) ? Notice.appCreated(appId) : null
    ));
  },

  async 'app delete'(args, f) {
    const appId = f.appId || args[0];
    if (!appId) fail('用法: app delete <appId>[,<appId2>...]');
    // 服务端 appId 是 zod 24 位 ObjectId：逗号串会报「Invalid string」，
    // 所以多个 id 只能逐个删（以前拼成 ?appId=a,b 直接 400，多删静默失败）。
    const ids = String(appId).split(',').map(x => x.trim()).filter(Boolean);
    const invalid = ids.filter(x => !/^[0-9a-f]{24}$/i.test(x));
    if (invalid.length) fail(`appId 不是 24 位 ObjectId：${invalid.join(', ')}`, { subtype: 'bad_usage' });
    const deleted = [];
    const failed = [];
    for (const id of ids) {
      try {
        await client.del(`/api/core/app/del?appId=${id}`);
        deleted.push(id);
      } catch (e) {
        failed.push({ appId: id, error: e?.message || String(e) });
      }
    }
    out({
      ok: failed.length === 0,
      deleted,
      ...(failed.length ? { failed } : {}),
      ...(ids.length > 1 ? { note: '多个 appId 逐个删除，失败项见 failed' } : {}),
    });
    if (failed.length) process.exit(1);
  },

  async 'app detail'(args, f) {
    const appId = f.appId || args[0];
    if (!appId) fail('需要 appId');
    const d = await client.get(`/api/core/app/detail?appId=${appId}`);
    out({ appId: d._id, name: d.name, type: d.type, publishedVersionId: d.publishedVersionId,
          nodeCount: (d.nodes || []).length, edgeCount: (d.edges || []).length, nodes: d.nodes, edges: d.edges, chatConfig: d.chatConfig });
  },

  // ===== 分享渠道 =====

  /**
   * 创建分享。type: share(链接) | iframe(嵌入) | apikey(API)
   * 用法: app share create --appId X --name "..." --type share [--qpm 1000] [--anonymous]
   */
  async 'app share create'(args, f) {
    const appId = f.appId || args[0];
    const type = f.type || 'share';
    if (!appId) fail('需要 --appId');
    if (!['share', 'iframe', 'apikey'].includes(type)) fail('--type 只能是 share / iframe / apikey');

    const body = {
      appId, type,
      name: f.name || `${type}-${Date.now()}`,
      showCite: !!f['show-cite'],
      showRunningStatus: !!f['show-status'],
      showFullText: !!f['show-fulltext'],
      canDownloadSource: !!f['can-download'],
      showWholeResponse: true,
      allowAnonymous: f.anonymous !== false && f.anonymous !== 'false',
      limit: {
        QPM: Number(f.qpm) || 1000,
        maxUsagePoints: f.maxUsagePoints !== undefined ? Number(f.maxUsagePoints) : -1
      }
    };
    const shareId = await client.post('/api/support/outLink/create', body);
    const base = client.base;
    const url = type === 'share'
      ? `${base}/chat/share?shareId=${shareId}`
      : type === 'iframe'
        ? `${base}/chat/share?shareId=${shareId}&iframe=true`
        : null;

    // ★ type=apikey 时返回的是 outLink 的 shareId，**不是 OpenAPI Key**。
    // 拿 shareId 当 Bearer 请求 OpenAPI 会 401 unAuthApiKey。两者是不同体系：
    //   · share/iframe → shareId（匿名分享链接）
    //   · apikey → 真正的 OpenAPI key，用 fastgpt apikey create 生成
    if (type === 'apikey') {
      out({
        ok: true, shareId, type, appId, name: body.name,
        warning: '这是分享链接的 shareId，不是 OpenAPI API Key。拿它当 Bearer 请求 /api/v1 会 401 unAuthApiKey',
        nextCommand: 'fastgpt apikey create --name cli',
        hint: '若你要调 OpenAPI（/api/v1/chat/completions），用 fastgpt apikey create 生成真 key；shareId 只能用于浏览器分享链接/iframe',
      });
      return;
    }

    out({ ok: true, shareId, type, url, appId, name: body.name });
  },

  async 'app share list'(args, f) {
    const appId = f.appId || args[0];
    if (!appId) fail('需要 --appId');
    const types = f.type ? [f.type] : ['share', 'iframe', 'apikey'];
    const all = [];
    for (const t of types) {
      const d = await client.get(`/api/support/outLink/list?appId=${appId}&type=${t}`);
      for (const x of d || []) {
        all.push({
          _id: x._id, shareId: x.shareId, type: x.type, name: x.name,
          appId: x.appId, allowAnonymous: x.allowAnonymous,
          qpm: x.limit?.QPM, usagePoints: x.usagePoints,
          url: x.type === 'share' ? `${client.base}/chat/share?shareId=${x.shareId}`
             : x.type === 'iframe' ? `${client.base}/chat/share?shareId=${x.shareId}&iframe=true`
             : null
        });
      }
    }
    out(all);
  },

  async 'app share delete'(args, f) {
    const id = f.id || args[0];
    if (!id) fail('用法: app share delete <_id>');
    await client.del(`/api/support/outLink/delete?id=${id}`);
    out({ ok: true, deleted: id });
  },

  // ===== 工作流 =====
  /**
   * 从 DSL 构建并保存
   * DSL: { appId, versionName?, publish?, modelId, nodes:[{type,id,...}], edges:[[src,tgt,key?]] }
   */
  async 'wf build'(args, f) {
    const file = f.file || args[0];
    if (!file) fail('需要 DSL 文件路径');
    // 阶段进度写 stderr：agent 靠它判断「在跑」而不是「卡死」，不用 sleep 猜
    const prog = createProgress(f.check ? 'wf check' : 'wf build', { enabled: f.quiet ? false : undefined });
    // 默认内联 canEdit 常量：lint 修过的东西 build 不该再拦一次（--no-inline-consts 关闭）
    const wf = loadWorkflow(file, { ...f, 'inline-consts': f['inline-consts'] !== false });
    // appId 可为空：为空时在 dry-run 之后、真实部署前自动新建应用（见下）。
    // 以前这里直接 fail('DSL 需要 appId')，与“不填就新建”的预期不符。
    let appId = wf.raw.appId || f.appId;

    let { nodes, edges, chatConfig } = wf;
    if (wf.fixes.length) {
      console.error('\n🔧 已自动规范化（这些写法服务端能跑，但前端/画布不认）：');
      wf.fixes.forEach(x => {
        console.error(`   ${x.where}: ${x.from} → ${x.to}`);
        console.error(`     ${x.reason}`);
      });
      console.error('');
    }

    // 内在参数自动调整（在 modelId 预检之前，避免给出基于错误参数的结论）
    const tuned = autoTuneNodeParams(nodes);
    if (tuned.length) {
      console.error('\n⚙️  已自动调整节点参数：');
      tuned.forEach(c => {
        const from = c.from === undefined ? '(未设置)' : c.from;
        console.error(`   ${c.node}.${c.param}: ${from} → ${c.to}`);
        console.error(`     ${c.reason}`);
      });
      console.error('');
    }

    // dry-run 和真实部署走同一套校验（都要验证 modelId 真实性）
    if (!f['no-model-hook']) {
      prog('检查 modelId（本实例真实值）');
      nodes = await ensureModelIdHook(nodes, {
        autoFill: !f['no-auto-model'],
        checkExistence: !f['no-model-check'],
        // 默认走缓存（登录时已预热）；--refresh-model 强制实时重扫
        refresh: !!f['refresh-model'],
      });
    }

    const v = validateWorkflow({ nodes, edges, chatConfig });
    if (!v.ok) {
      // hint 必须直接指向「改哪个字段」，不能只说「有 N 项要改」—— agent 不读文档
      const firstManual = (v.issues || []).find(i => i.fix !== 'auto');
      const firstAuto = (v.issues || []).find(i => i.fix === 'auto');
      failCli('workflow_validate_failed', {
        hint: firstManual
          ? `先改 ${firstManual.where || firstManual.code}：${firstManual.message}（这条 lint --fix 修不掉，必须手动改内容）`
          : firstAuto
            ? `跑 fastgpt wf lint <file> --fix fixed.json 可以自动修：${firstAuto.where || firstAuto.code} — ${firstAuto.message}`
            : v.next,
        details: { errors: v.errors, warnings: v.warnings, issues: v.issues,
                   autoFixable: v.issues.filter(i => i.fix === 'auto').length,
                   manualFixRequired: v.issues.filter(i => i.fix !== 'auto').length }
      });
    }

    const toolProblems = await checkToolContracts(nodes);
    const toolErrors = toolProblems.filter(p => p.severity === 'error');
    if (toolErrors.length) {
      out({
        ok: false, error: '工具参数契约不满足',
        hint: toolErrors[0].fix,
        details: { problems: toolProblems },
        next_command: `fastgpt wf build ${file}（补完 params 后重试）`
      });
      process.exit(2);
    }

    const refs = await verifyDatasetRefs(nodes);
    printDatasetRefWarnings(refs);
    // 白名单不完整时一律不下结论：宁可少报，不能把正常的嵌套知识库误判成不存在
    if (!refs.incomplete && refs.folderRefs.length) {
      failCli('dataset_is_folder', {
        message: `datasets 里放的是文件夹 id，不是知识库 id：${refs.folderRefs.join(', ')}`,
        hint: '用 fastgpt ds list --all 找到文件夹里真正的 datasetId',
        details: { folderIds: refs.folderRefs }
      });
    }
    if (!refs.incomplete && refs.notFound.length) {
      failCli('dataset_not_found', {
        message: `引用了当前团队不存在的知识库：${refs.notFound.join(', ')}`,
        hint: '运行 fastgpt ds list --all 查看可用知识库 ID（含文件夹内嵌套库）',
        details: { invalidDatasetIds: refs.notFound }
      });
    }

    // 前置校验明细：dry-run 和真 build 共用同一份，都输出到 JSON。
    // 以前只有 dry-run 有 verified，真 build 时这些校验也做了但结果不落盘，
    // agent 只能「信它做了」。
    const verified = {
      modelId: true,
      datasetIds: refs.incomplete ? 0 : refs.checked,
      datasetScan: refs.incomplete ? 'incomplete' : 'ok',
      uncheckedRefs: refs.dynamic.length + refs.malformed.length,
      ...(refs.incomplete ? { scanErrors: refs.errors } : {})
    };

    if (f['dry-run']) {
      out(withNotice(
        { ok: true, dryRun: true, nodes: nodes.length, edges: edges.length,
          autoFixed: (wf.fixes || []).length ? wf.fixes : undefined,
          warnings: v.warnings, verified },
        Notice.dryRunOnly()
      ));
      return;
    }

    // update 模式（wf update 转调过来）不允许走到「自动新建」分支
    if (f.update && !appId) fail('wf update 需要已有 appId；新建应用请用 fastgpt wf build <file>');

    // 无 appId：真实部署前自动新建应用。
    // 类型推断：DSL 里只有 pluginInput 节点 → plugin；否则 advanced。
    // 名称：DSL 的 name / --name / 文件名。
    let autoCreated = false;
    if (!appId) {
      const isPlugin = nodes.length > 0 && nodes.every(n => n.flowNodeType !== 'workflowStart') && nodes.some(n => n.flowNodeType === 'pluginInput');
      const name = wf.raw.name || f.name || path.basename(file).replace(/\.[^.]+$/, '');
      const type = isPlugin ? 'plugin' : 'advanced';

      // ★ 重复检查并拦截：没有 appId 时先查同名应用。
      //   有同名就报错停下，而不是悄悄新建（堆出一堆同名应用）或悄悄复用
      //   （可能改错了对象）。让人明确选：update 已有，或 --new 新建。
      if (!f.new) {
        try {
          const apps = await client.post('/api/core/app/listV2', { parentId: null, searchKey: name });
          const same = (apps.list || apps || []).filter(a => a.name === name && a.type === type);
          if (same.length) {
            fail(`已存在同名${type === 'plugin' ? '工具' : '应用'}：${name}（${same[0]._id}）`, {
              subtype: 'app_exists',
              hint: same.length > 1
                ? `团队里有 ${same.length} 个同名应用：${same.map(a => a._id).join(', ')}。`
                  + `要改其中一个：fastgpt wf update <appId> ${file}；确实要新建：加 --new`
                : `要更新它：fastgpt wf update ${same[0]._id} ${file}；确实要新建一个同名的：加 --new`,
              nextCommand: `fastgpt wf update ${same[0]._id} ${file}`,
              details: { 同名应用: same.map(a => ({ appId: a._id, name: a.name, type: a.type })) },
            });
          }
        } catch { /* 查不到就正常新建 */ }
      }

      if (!appId) {
        appId = await client.post('/api/core/app/create', {
          name, type, avatar: 'core/app/type/workflowFill', intro: wf.raw.intro || ''
        });
        autoCreated = true;
        console.error(`\n\u2795 未提供 appId，已自动新建${isPlugin ? '工具(plugin)' : '应用(advanced)'}：${appId}（${name}）`);
        console.error(`   后续可直接用这个 appId，或把它写进 DSL 的 "appId" 字段避免重复建。`);
        console.error(`   本次构建失败想清理：fastgpt app delete ${appId}\n`);
      }
    }

    const published = wf.raw.publish !== false;
    // 更新已有应用（--appId 或 DSL 里带 appId）却没给版本名：自动生成中文摘要。
    // agent 习惯用 `wf build --appId` 更新，以前这条路版本名只有时间戳。
    let finalVersionName = wf.raw.versionName || f.m || f.message || f.versionName;
    if (!finalVersionName && !autoCreated) {
      finalVersionName = await autoVersionName(appId, nodes, edges);
      if (!finalVersionName) {
        console.error('\n💡 这是在更新已有应用。用 `-m "改了什么"` 或 `wf update` 可以让版本名带上说明。\n');
      }
    }

    prog('提交工作流', `${nodes.length} 节点 → ${appId}${published ? '（草稿+发布）' : '（仅草稿）'}`);
    const deployed = await deployWorkflow({
      appId, nodes, edges, chatConfig,
      versionName: finalVersionName,
      publish: published,
    });
    prog('提交完成，回读校验通过',
      `轮询 ${deployed.readback?.attempts ?? '?'} 次 / ${deployed.readback?.ms ?? '?'}ms`);

    // 画布校验：部署成功 ≠ 前端能渲染。默认必跑；结构指纹相同则 5 分钟内复用结果
    const fingerprint = await canvasFingerprint(appId, nodes, edges, chatConfig);
    // plugin 应用（工具有 pluginInput）的画布节点名与 advanced 不同，ui-check 要区别对待
    const isPluginApp = nodes.some(n => n.flowNodeType === 'pluginInput');
    const ui = f['no-ui-check']
      ? { ok: true, skipped: '--no-ui-check 显式跳过', verdict: 'skipped' }
      : await (async () => {
          prog('画布渲染校验（起 headless Chrome，通常 2~10s）');
          return checkCanvas(appId, {
            base: getBase(), fingerprint, noCache: f['no-ui-cache'] === false,
            appType: isPluginApp ? 'plugin' : 'advanced',
            progress: (m, extra) => prog(`  画布：${m}`, extra),
          });
        })();
    if (!ui.ok) {
      const offenders = ui.offenders || [];
      const hints = fixHintsFor(offenders);
      failCli('canvas_render_failed', {
        // ★ committed 与 ok 是两个维度：
        //   committed=true  → 节点已经在服务端（wf get 能看到），只是画布有问题
        //   committed=false → 提交本身失败，服务端什么都没变
        //   以前只有 ok 一个字段，容易误判成「整个没提交」然后反复改。
        message: ui.pendingCount > 0
          ? `已提交（${nodes.length} 节点），但画布有 ${ui.pendingCount} 处「待完善」，涉及 ${offenders.length} 个节点`
          : '工作流已部署，但前端画布渲染不出来',
        hint: '已提交成功，不要重复 build。按 details.offenders 里每个节点的 fix 字段逐条改；'
            + '也可以直接跑 fastgpt wf lint <file> --fix fixed.json && fastgpt wf build fixed.json（能自动修的都会修掉）。',
        details: {
          committed: true,
          appId,
          verdict: ui.verdict,
          pendingCount: ui.pendingCount || 0,
          // 每个节点就地带上「怎么修」，agent 不需要自己去映射文案
          offenders: offenders.map(o => ({
            ...o,
            fix: (o.issues || []).map(hintForIssue).filter(Boolean),
          })),
          修复建议: hints,
          errors: ui.errors,
          nodesFound: ui.nodesFound,
          sample: ui.sample,
        },
        nextCommand: hints.length
          ? `fastgpt wf lint <file> --fix fixed.json && fastgpt wf build fixed.json`
          : `fastgpt wf get ${appId} > wf.json   # 对照 SKILL.md「前端不认的写法」逐条核`,
      });
    }

    const payload = { ok: true, appId, ...(f.update ? { updated: true } : {}), ...(autoCreated ? { autoCreated: true, autoCreatedHint: `已自动新建应用 ${appId}，建议写回 DSL 的 "appId" 字段避免下次重复建` } : {}), nodes: nodes.length, edges: edges.length, publish: published,
                      verified,
                      // autoFixed：normalize 在提交前自动修掉的问题（valueType 对齐、parentNodeId、
                      // childrenNodeIdList、loopEndInput、x/y → position）。不输出的话，
                      // 「我明明写错了却没报错」会让人以为检查没生效。
                      autoFixed: (wf.fixes || []).length ? wf.fixes : undefined,
                      warnings: v.warnings, ui };
    out(published ? payload : withNotice(payload, Notice.notPublished()));
  },

  /**
   * 构建上下文包：让 agent 在写 DSL 之前一次性知道「这个环境支持什么、我能用什么」。
   *
   * 为什么需要：schema 是本地静态用法清单、wf nodes 是线上节点枚举，两个命令
   * 各自回答一半。agent 要写 DSL 前得自己拼，还得读源码才知道「哪些节点本地没有
   * 构造器、只能 node.raw() 手拼」。
   *
   * 数据来源：
   *   · 本地构造器（含参数表）—— 来自 lib/nodes.mjs 静态解析
   *   · 线上节点枚举 —— 来自 <HOME>/node-catalog.json（wf nodes 的缓存，600 权限）
   *   · 环境 —— base/账号/登录态
   *
   * --online 会现抓一次（起 Chrome，10~20s）；默认只读缓存。
   */
  async 'context'(args, f) {
    const only = f.node || args[0];
    const catalog = localNodeCatalog();

    // 线上清单：优先缓存；--online 现抓
    let online = null;
    const cachePath = path.join(HOME, 'node-catalog.json');
    if (!f.online) {
      try { online = JSON.parse(fs.readFileSync(cachePath, 'utf8')); } catch { online = null; }
    } else {
      out({ ok: false, error: '请先跑 fastgpt wf nodes 刷新缓存（context 不自己起 Chrome，避免 10~20s 静默等待）', next: 'fastgpt wf nodes' });
      process.exit(1);
    }

    const localTypes = new Set(catalog.map(n => n.flowNodeType));
    const onlineTypes = online?.types || [];
    // 线上有、本地没构造器、也不该有构造器的类型：单独列，不算「缺」
    const DEPRECATED_TYPES = {
      loop: '已废弃：循环体用 loopStart + loopEnd（本 CLI 已有构造器）',
      cfr: '已废弃（源码标 SoonOffline）：查询扩展改用 chat 节点的扩展配置',
      app: '内部别名，实际用 appModule（子应用调用）',
    };
    const missing = onlineTypes.filter(t => !localTypes.has(t) && !DEPRECATED_TYPES[t]);
    const deprecatedTypes = onlineTypes.filter(t => DEPRECATED_TYPES[t]).map(t => ({ type: t, note: DEPRECATED_TYPES[t] }));

    if (only) {
      // 单节点详情：构造器签名 + 参数 + 字段用法（复用 schema 的数据源）
      const hit = catalog.find(n => n.ctor === only || n.flowNodeType === only);
      if (!hit) {
        fail(`没有叫 ${only} 的构造器；可用的见 fastgpt context --brief`, {
          details: { available: catalog.map(n => `${n.ctor}(${n.flowNodeType})`) },
        });
      }
      out({
        ok: true, node: hit, call: `node.${hit.ctor}('<nodeId>', { ... })`,
        detail: `fastgpt schema ${hit.ctor}`,
      });
      return;
    }

    // 只保留「别处拿不到」的三样：
    //   ① 这个实例支持哪些节点（版本差异，本地静态清单看不出来）
    //   ② 哪些节点没有构造器（只能 node.raw() 手拼）
    //   ③ 实例版本
    // 字段细节在 schema、自动修复在 build/lint、命令清单在 help —— 都不在这儿重复。
    const env = { base: getBase() || null, account: ACCOUNT.name || null, systemVersion: online?.systemVersion || null };

    out({
      ok: true,
      env,
      online: onlineTypes.length
        ? { count: onlineTypes.length, scannedAt: online.scannedAt, ...(f.brief ? {} : { types: onlineTypes }) }
        : { count: 0, hint: env.base ? '跑 fastgpt wf nodes 抓一次（写缓存，之后秒回）' : '先 fastgpt init' },
      missingConstructors: missing,
      ...(deprecatedTypes.length ? { deprecatedTypes } : {}),
      next: missing.length
        ? `${missing.length} 种节点没有构造器，只能 node.raw({ node: {...} }) 手拼`
        : `构造器覆盖了线上全部可用节点（${localTypes.size} 种）`,
    });
  },

  /**
   * 更新已有应用（= wf build 但强制带 appId，绝不新建）。
   *
   * 为什么单独给个动词：`wf build <file>` 在文件里没 appId 时会新建应用 ——
   * agent 理解成「更新」，实际每次都在建新的（某团队因此堆了 4 个同名应用）。
   * 版本语义在 FastGPT 里分三层：应用(appId) / 草稿(app.nodes) / 版本(version)。
   * 这个命令只动后两层，应用本身必须已存在。
   */
  async 'wf update'(args, f) {
    const first = f.appId || args[0];
    if (!first || !/^[0-9a-f]{24}$/i.test(first)) {
      fail('用法: wf update <appId> <file>（更新已有应用；新建请用 wf build <file>）', {
        details: { 收到: args, hint: 'appId 是 24 位 ObjectId；不知道是哪个就 fastgpt app list' },
      });
    }
    const appId = first;
    const file = f.file || args[1];
    if (!file) fail(`用法: wf update ${appId} <file>（要更新的 DSL 文件）`);

    // 版本名要说明「改了什么」，不能只有时间戳 —— 版本历史里翻不出来。
    // 对比线上现状与即将提交的内容，生成中文摘要；--name 可覆盖。
    // 像 git commit -m 那样：人写的一句话优先，没写才用自动摘要
    let versionName = f.m || f.message || f.name || f.versionName;
    if (!versionName) {
      try {
        const cur = await client.get(`/api/core/app/detail?appId=${appId}`);
        const next = loadWorkflow(file, { ...f, 'inline-consts': f['inline-consts'] !== false });
        const { summary, details } = summarizeWorkflowChange(
          { nodes: cur.nodes || [], edges: cur.edges || [] },
          { nodes: next.nodes || [], edges: next.edges || [] },
        );
        const d = new Date();
        const p2 = n => String(n).padStart(2, '0');
        versionName = `${summary} ${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`;
        if (details.length) {
          process.stderr.write(`· 本次改动：${details.slice(0, 8).join(' / ')}${details.length > 8 ? ' …' : ''}\n`);
          process.stderr.write(`  想自定义版本名：fastgpt wf update ${appId} <file> -m "一句话说明改了什么"\n`);
        }
      } catch { /* 拿不到现状就用默认时间戳命名 */ }
    }

    return commands['wf build']([file], { ...f, appId, update: true, versionName });
  },

  /**
   * 只校验不落库 —— `wf build --dry-run` 的正式子命令写法。
   *
   * 为什么要有它（而不是只留 --dry-run）：
   *   · 命令表里有个动词，agent 用 `fastgpt help wf` 就能看见「校验」这个动作；
   *     只给 flag 时它得先知道 build 存在、再知道有 --dry-run，多两步。
   *   · 语义上是「检查」，不是「构建时的一个选项」，用动词更不容易误判成已经部署。
   * 实现直接转调 build，避免两份逻辑漂移。
   */
  async 'wf check'(args, f) {
    return commands['wf build'](args, { ...f, check: true, 'dry-run': true });
  },

  /** 纯语法检查：离线，不验证 ID 真实性，不代表可部署 */
  /**
   * 离线体检：规范化 → 校验。
   * --fix <out>      写出规范化结果（可直接喂 wf build）
   * --inline-consts  canEdit 常量内联进代码（内容级修改，默认关）
   */
  async 'wf lint'(args, f) {
    const file = f.file || args[0];
    if (!file) fail('需要 JSON 文件路径');
    const r = lintWorkflow(file, f);

    if (f.fix) {
      fs.writeFileSync(f.fix, JSON.stringify({ nodes: r.nodes, edges: r.edges, chatConfig: r.chatConfig }, null, 2));
    }
    out({
      ok: r.ok,
      lintOnly: true,
      note: '仅语法 + 渲染契约检查，未验证 modelId / datasetId 真实性，不代表可部署',
      nodes: r.nodes.length,
      edges: r.edges.length,
      autoFixed: r.fixes,
      errors: r.errors,
      warnings: r.warnings,
      issues: r.issues,
      autoFixable: r.autoFixable,
      manualFixRequired: r.manualFixRequired,
      ...(r.unresolvedModelIds.length ? { unresolvedModelIds: r.unresolvedModelIds } : {}),
      ...(f.fix ? { fixedFile: f.fix } : {}),
      next: r.ok
        ? (f.fix
            ? `已写出规范化结果 ${f.fix}，可直接 fastgpt wf build ${f.fix}`
            : '语法没问题。部署用 fastgpt wf build <file>；想一次跑完全链路用 fastgpt wf verify')
        : (r.next || '先修正 errors，再运行 fastgpt wf build')
    });
    if (!r.ok) process.exit(2);
  },

  /** wf validate 是 wf lint 的别名（历史命令，保留兼容） */
  async 'wf validate'(args, f) {
    const file = f.file || args[0];
    if (!file) fail('需要 JSON 文件路径');
    const r = lintWorkflow(file, f);
    out({ ok: r.ok, nodeCount: r.nodes.length, edgeCount: r.edges.length,
          errors: r.errors, warnings: r.warnings, issues: r.issues,
          autoFixed: r.fixes, next: r.next });
    if (!r.ok) process.exit(2);
  },

  /**
   * 前后端校验差分：取真实 workflow → 注入已知缺陷 → 本地 validate 与线上画布各判一次 → 报漂移。
   * 用途：平台升级后验证「本地规则还跟不跟得上」；改了 validate.mjs 后做回归。
   */
  async 'wf diffcheck'(args, f) {
    const appId = f.appId || args[0];
    if (!appId) fail('用法: fastgpt wf diffcheck <appId> [--file <本地workflow.json>] [--only id1,id2]');

    // 取底稿：优先 --file，否则从线上 app 读
    let base;
    if (f.file) {
      const d = readJson(f.file);
      base = { nodes: d.nodes || [], edges: d.edges || [], chatConfig: d.chatConfig || {} };
    } else {
      const d = await client.get(`/api/core/app/detail?appId=${appId}`);
      base = { nodes: d.nodes || [], edges: d.edges || [], chatConfig: d.chatConfig || {} };
    }
    if (!base.nodes.length) fail('底稿没有节点，无法做差分（检查 appId 或 --file）');

    const only = f.only ? String(f.only).split(',').map(s => s.trim()).filter(Boolean) : null;
    const defIds = Object.keys(DEFECTS).filter(k => !only || only.includes(k));
    const token = readTokenOrFail();

    const rows = [];
    for (const id of defIds) {
      // 每个缺陷用独立深拷贝，互不干扰
      const wf = structuredClone(base);
      const meta = DEFECTS[id](wf);
      if (!meta) { rows.push({ id, skipped: '底稿不满足注入条件（缺对应节点类型）' }); continue; }
      const local = localJudge(wf);
      let remote;
      try {
        remote = await remoteJudge({ base: getBase(), token, wf });
      } catch (e) {
        remote = { error: String(e.message).slice(0, 160), publishCode: -1, offenders: [], badTexts: [], pendingCount: 0, canvasOk: false };
      }
      const [rec] = reconcile([{ id, desc: meta.desc, localCode: meta.localCode }], local, remote);
      rows.push({
        ...rec,
        local: { ok: local.ok, codes: local.codes, errors: local.errorCount, warnings: local.warningCount },
        remote: {
          publishCode: remote.publishCode,
          rendered: remote.rendered,
          pendingCount: remote.pendingCount,
          badTexts: remote.badTexts,
          offenders: (remote.offenders || []).map(o => ({ nodeId: o.nodeId, title: o.title, issues: o.issues })),
          skipped: remote.skipped,
          note: remote.note,
          error: remote.error,
        },
      });
    }

    const drifts = rows.filter(r => r.drift);
    out(withNotice({
      ok: true,
      appId, file: f.file || null,
      probed: rows.length,
      driftCount: drifts.length,
      summary: {
        local_miss: drifts.filter(r => r.drift === 'local_miss').length,
        local_over: drifts.filter(r => r.drift === 'local_over').length,
      },
      rows,
      next: drifts.length
        ? `有 ${drifts.length} 处漂移：local_miss=本地规则漏（该补 validate.mjs），local_over=本地可能误报（该核规则）`
        : '本地规则与线上画布判定一致，无漂移',
    }));
  },

  async 'wf get'(args, f) {
    const appId = f.appId || args[0];
    const d = await client.get(`/api/core/app/detail?appId=${appId}`);
    const payload = { nodes: d.nodes, edges: d.edges, chatConfig: d.chatConfig };
    if (f.out) { fs.writeFileSync(f.out, JSON.stringify(payload, null, 2)); out({ ok: true, file: f.out }); }
    else out(payload);
  },

  async 'wf publish'(args, f) {
    const appId = f.appId || args[0];
    if (!appId) fail('用法: fastgpt wf publish <appId>');
    const d = await client.get(`/api/core/app/detail?appId=${appId}`);
    await client.post(`/api/core/app/version/publish?appId=${appId}`, {
      nodes: d.nodes, edges: d.edges, chatConfig: d.chatConfig,
      version: d.version || 'v2',   // ★ 必填，缺了整包被丢弃
      isPublish: true, autoSave: true, versionName: f.name || versionStamp()
    });
    // 发布后回读：服务端会静默剔节点/strip 字段，200 不代表存进去了
    const saved = await waitForStoredWorkflow(appId, { expectNodes: (d.nodes || []).length });
    const nodeDelta = saved ? { submitted: (d.nodes || []).length, stored: (saved.nodes || []).length } : undefined;
    const appType = saved?.type || d.type;
    out(withNotice(
      { ok: true, appId, nodeDelta,
        ...(nodeDelta && nodeDelta.submitted !== nodeDelta.stored
          ? { warning: `发布后节点数从 ${nodeDelta.submitted} 变为 ${nodeDelta.stored}（服务端剔除了结构不合法的节点）` }
          : {}) },
      appType === 'plugin' ? Notice.pluginPublished(appId) : Notice.appCreated(appId)
    ));
  },

  /**
   * 提交 vs 落库：服务端 migration 到底改了你什么。
   * 服务端保存时会迁移结构、补默认值、补异常边，这些都不在响应里 —— 只能读回比。
   * 用法：wf diff <appId> <file>
   */
  async 'wf diff'(args, f) {
    const appId = f.appId || args[0];
    const file = f.file || args[1];
    if (!appId) fail('需要 appId');
    if (!file) fail('需要 workflow 文件（DSL 或原生导出 JSON）');

    // 与 build 对齐：loadWorkflow 已做规范化，否则会把「我们会自动修的」误报成服务端改动
    const wf = loadWorkflow(file, f);

    const stored = await client.get(`/api/core/app/detail?appId=${appId}`);
    const diff = diffWorkflow({
      submitted: { nodes: wf.nodes, edges: wf.edges, chatConfig: wf.chatConfig },
      stored: { nodes: stored.nodes || [], edges: stored.edges || [], chatConfig: stored.chatConfig || {} }
    });

    const significant = diff.added.length + diff.removed.length + diff.injected.length + diff.stripped.length + diff.changed.length;
    out(withNotice(
      {
        ok: diff.stripped.length === 0 && diff.removed.length === 0,
        appId,
        file,
        comparedAgainst: 'app.nodes（草稿，UI 实际显示的）',
        verdict: diff.verdict,
        counts: {
          added: diff.added.length,
          removed: diff.removed.length,
          injected: diff.injected.length,
          stripped: diff.stripped.length,
          changed: diff.changed.length,
          whitelisted: diff.whitelistedCount
        },
        added: diff.added,
        removed: diff.removed,
        injected: diff.injected,
        stripped: diff.stripped,
        changed: diff.changed,
        whitelisted: diff.whitelisted,
        next: significant === 0
          ? '提交与落库一致，本地文件可以作为 source of truth'
          : diff.verdict === 'data_loss'
            ? '有字段/节点没落库（被 schema strip 或被 migration 丢弃），后续编辑会丢配置：先合并进本地文件再继续'
            : '服务端做了规范化（非破坏）。落库形态才是真的，二次编辑请基于 wf get 的结果'
      },
      diff.verdict === 'data_loss' ? {
        type: 'data_loss',
        message: '提交的内容有丢失（stripped/removed 非空）',
        hint: '把 stripped/removed 里的项合并回本地文件；落库形态才是 source of truth'
      } : null
    ));
    if (diff.verdict === 'data_loss') process.exit(2);
  },

  /**
   * 一条龙验证：lint → dry-run → 部署 → diff → 运行时 →（可选）UI。
   * 默认在「影子应用」上做，跑完自动删除；--appId 则直接对指定应用跑（会写入）。
   * 任一步失败即停，返回 failedAt + 该步 hint + 已跑完的步骤轨迹。
   */
  async 'wf verify'(args, f) {
    const file = f.file || args[0];
    if (!file) fail('需要 workflow 文件（DSL 或原生导出 JSON）');

    const steps = [];
    const t0 = Date.now();
    const prog = createProgress('wf verify', { enabled: f.quiet ? false : undefined });
    // 每步完成立刻打一行 stderr：verify 全链 10~60s，agent 看不到进度就只能 sleep 猜
    const push = (step, ok, detail = {}) => {
      const rec = { step, ok, ms: Date.now() - t0, ...detail };
      steps.push(rec);
      prog(`${ok ? '✓' : '✗'} ${step}`, detail.verdict || detail.skipped || detail.mode || '');
      return rec;
    };

    // 目标与清理必须先于 stop 定义：process.exit 会跳过 finally，失败路径必须自己清理
    const mode = f.appId ? 'app' : 'shadow';
    let appId = f.appId;
    let shadowCreated = false;
    const cleanupShadow = async () => {
      if (mode !== 'shadow' || f.keep === true || !shadowCreated || !appId) return;
      try { await client.del(`/api/core/app/del?appId=${appId}`); trackShadow(appId, 'remove'); shadowCreated = false; } catch {}
    };
    const stop = async (step, hint, details) => {
      await cleanupShadow();
      out({ ok: false, failedAt: step, file, steps, hint, ...(details ? { details } : {}),
            next: `修掉 ${step} 的问题后重跑 fastgpt wf verify ${file}` });
      process.exit(2);
    };

    // ① 离线体检 + 规范化（默认内联 canEdit 常量）
    const lint = lintWorkflow(file, { ...f, 'inline-consts': f['inline-consts'] !== false });
    push('lint', lint.ok, {
      nodes: lint.nodes.length, edges: lint.edges.length,
      autoFixed: lint.fixes.length, issues: lint.issues.length, manualFixRequired: lint.manualFixRequired
    });
    if (!lint.ok) await stop('lint', lint.next || '先修 lint 的 manual 项', { issues: lint.issues });

    // ② 建影子应用
    if (mode === 'shadow') {
      appId = await client.post('/api/core/app/create', {
        name: f.name || `cli-verify-${Date.now()}`, type: 'advanced',
        avatar: 'core/app/type/workflowFill', intro: ''
      });
      shadowCreated = true;
      trackShadow(appId, 'add');
    }
    push('target', true, { mode, appId });

    try {
      // ③ 校验 + ID 真实性
      let { nodes, edges, chatConfig } = lint;

      // ★ 内在参数自动调整：必须和 wf build 走同一步。
      //   漏了这步，简化 DSL 里没显式写 responseText 的 chat 节点会带着
      //   isResponseAnswerText: null 提交，平台直接回 "Data validation error"。
      const tuned = autoTuneNodeParams(nodes);
      if (tuned.length) {
        push('auto_tune', true, {
          changes: tuned.map(c => `${c.node}.${c.param}: ${c.from === undefined ? '(未设置)' : c.from} → ${c.to}`),
        });
      }

      if (!f['no-model-hook']) {
        nodes = await ensureModelIdHook(nodes, {
          autoFill: !f['no-auto-model'],
          checkExistence: !f['no-model-check'],
          refresh: !!f['refresh-model'],
        });
      }
      const v = validateWorkflow({ nodes, edges, chatConfig });
      if (!v.ok) { push('validate', false, { errors: v.errors }); stop('validate', v.next, { issues: v.issues }); }
      const refs = await verifyDatasetRefs(nodes);
      if (refs.incomplete) {
        // 扫描不完整 = 白名单不可信，此时不能把引用判成不存在（否则网络抖一下就 Deployment 失败）
        push('resource_ids', true, {
          datasetIds: refs.checked,
          skipped: '白名单扫描不完整，已跳过 datasetId 真实性判定',
          errors: refs.errors
        });
      } else if (refs.folderRefs.length) {
        push('resource_ids', false, { folderRefs: refs.folderRefs });
        await stop('resource_ids',
          'datasets 里放的是文件夹 id：用 fastgpt ds list --all 找出里面真正的 datasetId',
          { folderRefs: refs.folderRefs });
      } else if (refs.notFound.length) {
        push('resource_ids', false, { invalid: refs.notFound });
        await stop('resource_ids', 'datasetId 不在当前团队：先 fastgpt ds list --all 确认（含文件夹内嵌套库）',
          { invalidDatasetIds: refs.notFound });
      }
      push('validate', true, { datasetIds: refs.checked, warnings: v.warnings.length,
        ...(refs.dynamic.length + refs.malformed.length ? { uncheckedRefs: refs.dynamic.length + refs.malformed.length } : {}) });

      // ④ 部署
      prog('部署中', `${nodes.length} 节点（草稿+发布+回读）`);
      let deployed = null;
      deployed = await deployWorkflow({ appId, nodes, edges, chatConfig, versionName: f.versionName || 'cli-verify', publish: true });

      // ⑤ 提交 vs 落库
      // 复用 deploy 的回读结果（原来这里又 GET 一次 /app/detail，白等一轮）
      const stored = deployed?.saved || await client.get(`/api/core/app/detail?appId=${appId}`);
      const diff = diffWorkflow({
        submitted: { nodes, edges, chatConfig },
        stored: { nodes: stored.nodes || [], edges: stored.edges || [], chatConfig: stored.chatConfig || {} }
      });
      push('deploy', true, { nodes: nodes.length, edges: edges.length });
      push('diff', diff.verdict !== 'data_loss', {
        verdict: diff.verdict,
        counts: { added: diff.added.length, removed: diff.removed.length, injected: diff.injected.length,
                  stripped: diff.stripped.length, changed: diff.changed.length, whitelisted: diff.whitelistedCount }
      });
      if (diff.verdict === 'data_loss') {
        await stop('diff', '提交的内容有丢失（stripped/removed 非空），先合并回本地文件', { stripped: diff.stripped, removed: diff.removed });
      }

      // ⑥ 运行时（没有 apikey 就跳过，不算失败）
      const keyInfo = readApiKey(f.key, f.keyFile);
      const key = keyInfo.key;
      let variables;
      if (f.variables) { try { variables = JSON.parse(f.variables); } catch { fail('--variables 需要 JSON 字符串'); } }
      if (!key) {
        push('run', true, { skipped: `没有 API Key（${apiKeyPath()}），跳过运行时体检。先 fastgpt apikey create` });
      } else if (mode === 'shadow') {
        // 影子应用 create 出来之后 OpenAPI 侧还没就绪，调用会返回 409（不是 200 也不是网络错）。
        // 影子模式的价值是验证「能不能部署 + 画布能不能渲染」，运行时校验的权威结果
        // 必须打在真实应用上，所以这里明确跳过并告知怎么补跑。
        push('run', true, {
          skipped: '影子应用刚创建，OpenAPI 未就绪（409）；运行时校验请用 --appId <生产应用> 重跑本命令',
        });
      } else {
        prog('运行时体检', `OpenAPI 跑一次 ${appId}`);
        const r = await runWorkflowOnce({ appId, key, variables, question: f.q, chatId: f.chatId });
        push('run', r.ok, {
          httpStatus: r.httpStatus, Status: r.Status, DataSetDate: r.DataSetDate,
          traceNodeCount: r.traceNodeCount, error: r.error,
          domains: r.domains, unresolved: r.unresolvedVariables, trace: r.trace
        });
        if (!r.ok) stop('run', r.error || '运行时不通过：变量没替换或契约异常', r);
      }

      // ⑦ UI 校验：默认内置画布渲染检查；--ui-cmd 可外挂更细的检查
      if (f['ui-cmd']) {
        const { execSync } = await import('node:child_process');
        const cmd = String(f['ui-cmd']).replace(/\{appId\}/g, appId);
        try {
          const stdout = execSync(cmd, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
          push('ui', true, { cmd, tail: String(stdout).trim().slice(-400) });
        } catch (e) {
          push('ui', false, { cmd, exit: e.status });
          await stop('ui', 'UI 校验未通过（前端仍有报错/裸变量/缺芯片）', { tail: String(e.stdout || e.stderr || '').trim().slice(-1500) });
        }
      } else if (f['no-ui-check']) {
        push('ui', true, { skipped: '--no-ui-check 显式跳过' });
      } else {
        prog('画布渲染校验', '起 headless Chrome，通常 2~10s');
        const fp = await canvasFingerprint(appId, nodes, edges, chatConfig);
        const ui = await checkCanvas(appId, {
          base: getBase(), fingerprint: fp,
          progress: (m, extra) => prog(`  画布：${m}`, extra),
        });
        push('ui', ui.ok, { verdict: ui.verdict, nodesFound: ui.nodesFound, errors: ui.errors,
                            skipped: ui.skipped, hint: ui.hint, cached: ui.cached || undefined });
        if (!ui.ok) {
          await stop('ui', '画布渲染不出来（部署成功但前端报错/空白）', {
            nodesFound: ui.nodesFound, errors: ui.errors, sample: ui.sample,
            hint: '对照 SKILL.md「前端不认的写法」；确认 chatConfig.fileSelectConfig 等应用级配置'
          });
        }
      }
    } finally {
      if (mode === 'shadow' && f.keep === true) {
        push('cleanup', true, { appId, kept: true });
      } else if (mode === 'shadow') {
        await cleanupShadow();
        push('cleanup', !shadowCreated, { appId });
      }
    }

    const total = Date.now() - t0;
    out(withNotice({
      ok: true,
      file,
      target: { mode, appId },
      verdict: 'all_passed',
      totalMs: total,
      steps,
      next: mode === 'shadow'
        ? `影子应用验证通过。对生产应用执行：fastgpt wf verify ${file} --appId <appId>`
        : '全链路通过，可以交付'
    }, {
      type: 'verify_passed',
      message: '全链路通过',
      hint: mode === 'shadow' ? '影子应用已删除（--keep 可保留）；生产应用尚未写入' : undefined
    }));
  },

  /**
   * 规则集对齐：本地校验规则是照某一版平台行为写死的，平台升级会漂。
   * 这个命令拉目标实例版本，与内置规则集校准版本比对，让漂移可见。
   * 只能比版本号 —— 要拿到目标实例真实码集必须抓它的前端 chunk（见 --calibrate）。
   */
  async 'wf ruleset'(args, f) {
    let systemVersion;
    let base = client.base;
    try {
      const d = await client.get('/api/common/system/getInitData');
      systemVersion = d?.systemVersion;
    } catch (e) {
      // 未登录也能报出版本（有些实例该接口公开）；真拿不到就标 unknown
    }
    const cmp = compareRuleset({ targetVersion: systemVersion });

    if (f.calibrate) {
      out({ ok: true, base, target: { systemVersion }, compare: cmp, calibrate: calibrateRuleset() });
      return;
    }

    out(withNotice({
      ok: true,
      base,
      target: { systemVersion: systemVersion || 'unknown' },
      compare: cmp,
      localIssueCodes: Object.keys(cmp).length ? undefined : undefined,
      officialCodeSample: DIAGNOSTIC_CODES.slice(0, 6),
      next: cmp.versionMatch
        ? '版本对齐。校验结论可直接参考；平台升级后再跑一次本命令'
        : '版本漂移：跑 fastgpt wf ruleset --calibrate 获取重新校准步骤'
    }, cmp.versionMatch ? null : {
      type: 'ruleset_drift',
      message: `内置规则集按 ${cmp.calibratedWith} 校准，目标实例是 ${cmp.targetVersion}`,
      hint: '版本不一致不代表一定错，但「平台新增的规则我不知道」这类风险会出现；按 --calibrate 的步骤重新校准'
    }));
  },

  /**
   * 节点目录校准：抓线上前端的节点类型枚举，与本地 lib/nodes.mjs 的构造器清单比对。
   * 和 wf ruleset 同一哲学：本地知识是静态快照，让漂移可见，不自动改代码。
   */
  async 'wf nodes'(args, f) {
    const base = getBase() || 'https://cloud.fastgpt.cn';

    // --calibrate：只给步骤，不抓网（无 Chrome 也能用）
    if (f.calibrate) {
      out({ ok: true, target: { base }, local: localNodeCatalog(), calibrate: calibrateNodeCatalog() });
      return;
    }

    // 目标版本（尽力拿，拿不到标 unknown）
    let systemVersion = null;
    try { const d = await client.get('/api/common/system/getInitData'); systemVersion = d?.systemVersion || null; } catch {}

    // 抓线上节点类型：CDP 打开编辑器 → 拉全部 chunk → 提取 FlowNodeTypeEnum.
    const token = readTokenOrFail();
    const tag = 'wf-nodes';
    const page = await launchBrowserEngine({ base, token, tag });
    let online = { types: [], avatars: [] };
    let scanned = 0;
    try {
      if (page.skipped) {
        // 无 Chrome：退化为只报本地清单 + 提示怎么补
        out(withNotice({
          ok: true, base, target: { systemVersion: systemVersion || 'unknown' },
          local: { count: localNodeCatalog().length, nodes: localNodeCatalog() },
          online: null,
          skipped: `无法抓取线上节点清单：${page.skipped}`,
          next: '需要图形界面的 Chrome（或用 FGPT_CHROME 指定）才能抓线上节点枚举；先跑 wf nodes --calibrate 看步骤',
        }));
        return;
      }

      // 关键：空白 /app/detail 只加载壳（~18种节点）；必须用真实 appId 才会加载完整编辑器 bundle（~38种）。
      // 没给 appId 就自动取一个 advanced 应用。
      let appId = f.appId || args[0];
      if (!appId) {
        try {
          const apps = await client.post('/api/core/app/listV2', { parentId: null, searchKey: '' });
          const list = apps.list || apps || [];
          appId = (list.find(a => a.type === 'advanced') || list[0])?._id || null;
        } catch {}
      }
      await page.navigate(appId
        ? `${base.replace(/\/$/, '')}/app/detail?appId=${appId}`
        : `${base.replace(/\/$/, '')}/app/detail`);
      // 等编辑器起来（真实 appId 会懒加载富编辑器 bundle，需多等一下）
      await sleepMs(appId ? 7000 : 6000);

      const urls = await page.eval(`JSON.stringify(performance.getEntriesByType('resource').map(e=>e.name).filter(u=>u.endsWith('.js')))`);
      let list = []; try { list = JSON.parse(urls || '[]'); } catch {}

      const texts = [];
      for (const u of list) {
        try {
          const t = await (await fetch(u)).text();
          texts.push(t); scanned++;
        } catch {}
      }
      online = extractOnlineNodeTypes(texts);
    } finally {
      page.close();
    }

    // 完整性保护：扫描不完整时不下「缺失」结论（否则网络抖一下 / 壳页就把线上节点全判成没有）。
    // 经验阈值：完整编辑器 bundle 有 200+ chunk、能抓到 30+ 种节点类型；
    // 低于此说明只加载了壳（如未登录 / appId 无效 / 应用是 simple 而非 advanced）。
    const INCOMPLETE_NODE_THRESHOLD = 25;
    const incomplete = online.types.length < INCOMPLETE_NODE_THRESHOLD;

    const cmp = compareNodeCatalog({ onlineTypes: online.types, targetVersion: systemVersion });

    // 缓存线上清单：context 命令要秒读「这个实例支持哪些节点」，不能每次起 Chrome。
    // 完整扫描才写（incomplete 的结果会把缺失节点全判成没有）。
    if (!incomplete) {
      try {
        fs.mkdirSync(HOME, { recursive: true, mode: 0o700 });
        fs.writeFileSync(path.join(HOME, 'node-catalog.json'), JSON.stringify({
          base, systemVersion: systemVersion || null,
          scannedAt: new Date().toISOString(),
          scannedChunks: scanned,
          types: online.types, avatars: online.avatars,
        }, null, 2), { mode: 0o600 });
      } catch { /* 缓存失败不影响结果 */ }
    }
    out(withNotice({
      ok: true,
      base,
      target: { systemVersion: systemVersion || 'unknown' },
      appId: f.appId || args[0] || '(auto)',
      scannedChunks: scanned,
      incomplete,
      online: { typeCount: online.types.length, types: online.types, avatarCount: online.avatars.length },
      local: { count: cmp.localCount, nodes: localNodeCatalog() },
      compare: incomplete
        ? { ...cmp, missingLocal: [], extraLocal: [], verdict: 'incomplete',
            note: `只扫到 ${online.types.length} 种节点（< ${INCOMPLETE_NODE_THRESHOLD}），可能只加载了壳（未登录/ appId 无效/ 非 advanced 应用）——本次不判定缺失/多余` }
        : cmp,
      next: incomplete
        ? `扫描不完整（仅 ${online.types.length} 种，完整约 38 种）：换真实 advanced 应用重试 fastgpt wf nodes --appId <advanced应用>，否则不下缺失结论`
        : cmp.missingLocal.length
          ? `线上 ${cmp.missingLocal.length} 种节点本地无构造器（${cmp.missingLocal.slice(0, 8).join(', ')}${cmp.missingLocal.length > 8 ? '…' : ''}）→ 常用的话补进 lib/nodes.mjs；不常用用 node.raw() 手拼`
          : cmp.extraLocal.length
            ? `本地 ${cmp.extraLocal.length} 种节点线上没见到（${cmp.extraLocal.join(', ')}）→ 核实是否改名/删除`
            : '本地构造器覆盖与线上节点枚举一致',
    }, (!incomplete && cmp.verdict === 'drift') || incomplete ? {
      type: incomplete ? 'node_catalog_incomplete' : 'node_catalog_drift',
      message: incomplete
        ? `节点扫描不完整（${online.types.length} 种），已跳过缺失判定`
        : `本地构造器按 ${NODE_CATALOG_CALIBRATED_WITH} 校准，线上枚举 ${online.types.length} 种、本地覆盖 ${cmp.coveredCount} 种`,
      hint: incomplete
        ? '用 --appId 指向一个真实 advanced 应用重试' 
        : 'missingLocal 里的节点只能用 node.raw() 手拼，无构造期保护；需要时补构造器并更新 NODE_CATALOG_CALIBRATED_WITH',
    } : null));
  },

  /**
   * dsl pull：从目标实例自己的前端 chunk 抽取节点模板 + 枚举 → 存版本化快照 → 与旧快照 diff。
   * 这是「自动升级 DSL」的眼睛：平台升级后跑一次，就知道新增/改了哪些节点和字段。
   * 只用目标实例自己的数据（商业版与开源版可能不同，不拿开源做锚点）。
   */
  async 'dsl pull'(args, f) {
    const base = getBase() || 'https://cloud.fastgpt.cn';
    const snapshotPath = f.out || path.join(HOME, 'dsl-snapshot.json');
    const token = readTokenOrFail();

    // 拿实例版本
    let instanceVersion = null;
    try { const d = await client.get('/api/common/system/getInitData'); instanceVersion = d?.systemVersion || null; } catch {}

    // 自动取一个 advanced 应用作跳板（真实 app 才加载完整编辑器 bundle）
    let appId = f.appId || args[0];
    if (!appId) {
      try {
        const apps = await client.post('/api/core/app/listV2', { parentId: null, searchKey: '' });
        const list = apps.list || apps || [];
        appId = (list.find(a => a.type === 'advanced') || list[0])?._id || null;
      } catch {}
    }

    const page = await launchBrowserEngine({ base, token, tag: 'dsl-pull' });
    if (page.skipped) fail(`无法拓取前端 chunk：${page.skipped}（需要 Chrome；可用 FGPT_CHROME 指定）`);

    let chunks = [];
    try {
      await page.navigate(appId ? `${base.replace(/\/$/, '')}/app/detail?appId=${appId}` : `${base.replace(/\/$/, '')}/app/detail`);
      await sleepMs(appId ? 7000 : 6000);
      const urlsRaw = await page.eval(`JSON.stringify(performance.getEntriesByType('resource').map(e=>e.name).filter(u=>u.endsWith('.js')))`);
      let urls = []; try { urls = JSON.parse(urlsRaw || '[]'); } catch {}
      for (const u of urls) { try { chunks.push({ url: u, body: await (await fetch(u)).text() }); } catch {} }
    } finally { page.close(); }

    if (!chunks.length) fail('没拓到任何 chunk（可能未登录或 appId 无效）');
    const snap = buildSnapshot(chunks, { instanceVersion, base });
    if (!snap.nodes.length) fail('chunk 里没解析出节点模板（平台 bundle 结构可能变了，解析器需更新）');

    // 缺口核算：枚举里有、但模板没拓到的节点（懒加载 / 未在首批 bundle）
    const tplTypes = new Set(snap.nodes.map(n => n.flowNodeType));
    const enumTypes = snap.enums.flowNodeType || [];
    const noTemplate = enumTypes.filter(t => !tplTypes.has(t));

    // 读旧快照做 diff
    let prev = null;
    try { prev = JSON.parse(fs.readFileSync(snapshotPath, 'utf8')); } catch {}
    const diff = prev ? diffSnapshot(prev, snap) : null;

    // 写快照（除非 --dry-run）
    if (!f['dry-run']) {
      fs.mkdirSync(path.dirname(snapshotPath), { recursive: true });
      fs.writeFileSync(snapshotPath, JSON.stringify(snap, null, 2));
    }

    out(withNotice({
      ok: true,
      base,
      snapshotFile: f['dry-run'] ? null : snapshotPath,
      pulledFrom: snap.pulledFrom,
      parsedChunkCount: snap.parsedChunkCount,
      nodeCount: snap.nodes.length,
      enums: {
        flowNodeType: snap.enums.flowNodeType.length,
        ioValueType: snap.enums.ioValueType.length,
        inputType: snap.enums.inputType.length,
        templateType: snap.enums.templateType.length,
      },
      baseline: prev ? `已有快照（${prev.pulledFrom}）` : '首次摄取（无旧快照，无 diff）',
      coverage: {
        enumNodeTypes: enumTypes.length,
        withTemplate: tplTypes.size,
        noTemplateCount: noTemplate.length,
        // 这类节点枚举里有、模板未拓到：多为懒加载（首次加该类节点才加载对应 chunk），
        // 用 node.fromType() 构造时若缺模板会报错，需用 raw() 手拼或推动加载
        noTemplate,
      },
      diff: diff || undefined,
      next: !prev
        ? '首次快照已存。以后平台升级再跑 dsl pull 即自动报漂移'
        : diff.drifted
          ? `发现漂移：新增节点 ${diff.addedNodes.length}、变更节点 ${diff.changedNodes.length}、枚举变动 ${Object.keys(diff.enumDrift).length} 组。详看 diff 字段`
          : '节点模板与枚举无漂移',
    }, diff && diff.drifted ? {
      type: 'dsl_drift',
      message: `DSL 快照漂移：新增 ${diff.addedNodes.length} / 变更 ${diff.changedNodes.length} / 删除 ${diff.removedNodes.length}`,
      hint: '新增节点可用 node.fromType() 通用构造；变更字段（改名/改结构）需核对后用 wf migrate 处理存量',
    } : diff && diff.drifted ? null : null));
  },

  /**
   * 下一步该做什么：根据「配置 / 登录 / 目录里的工作流 / 上次状态」推一条可执行命令。
   * 目标：用户或 agent 不用读文档，也不用问人，敲 `fastgpt start` 就知道下一步。
   */
  async 'start'(args, f) {
    const P = PRINCIPLE;  // 每次开工都先看到原则
    const startOut = o => out(withIntents(o));   // 每个出口都带上意图路由
    const st = readState();
    const ctx = { base: getBase() || null, loggedIn: false, workflowFile: null, apikey: false, shadowApps: st.shadowApps || [] };

    // 1) 地址
    if (!ctx.base) {
      startOut({ principle: P, ok: true, next_command: 'fastgpt init --preset cn',
            why: '还没配置 FastGPT 地址。国内 SaaS 用 --preset cn，自建/私有化用 --base <url>',
            context: ctx });
      return;
    }

    // 2) 登录
    try { await client.get('/api/support/user/account/tokenLogin'); ctx.loggedIn = true; } catch {}
    if (!ctx.loggedIn) {
      startOut({ principle: P, ok: true, next_command: 'fastgpt auth login',
            why: `已配置 ${ctx.base}，但当前没有有效登录态`,
            context: ctx });
      return;
    }

    // 3) 目录里的工作流文件
    const files = fs.readdirSync('.').filter(x => x.endsWith('.json') && !x.startsWith('.'));
    for (const x of files) {
      try {
        const d = JSON.parse(fs.readFileSync(x, 'utf8'));
        if (Array.isArray(d.nodes) && d.nodes.length) { ctx.workflowFile = x; break; }
      } catch {}
    }
    ctx.apikey = !!readApiKey().key;
    if (!ctx.workflowFile) {
      startOut({ principle: P, ok: true, next_command: 'fastgpt app list',
            why: '当前目录没有工作流 JSON。若是要改线上已有的，用 wf get <appId> 导出后再处理',
            context: ctx });
      return;
    }

    // 4) 在线体检（离线）→ 决定下一步
    const r = lintWorkflow(ctx.workflowFile, { 'inline-consts': true });
    ctx.lint = { ok: r.ok, autoFixable: r.autoFixable, manualFixRequired: r.manualFixRequired,
                 codes: [...new Set(r.issues.map(i => i.code))] };

    if (r.autoFixable > 0 || r.fixes.length > 0) {
      startOut({ principle: P, ok: true, next_command: `fastgpt wf lint ${ctx.workflowFile} --fix fixed.json --inline-consts`,
            why: `${ctx.workflowFile} 有 ${r.fixes.length + r.autoFixable} 项可以自动修（连线形态/变量写法/常量内联…），先修再验`,
            context: ctx });
      return;
    }
    if (!r.ok) {
      startOut({ principle: P, ok: true, next_command: `fastgpt wf lint ${ctx.workflowFile}`,
            why: `有 ${r.manualFixRequired} 项必须改内容（${ctx.lint.codes.join(', ')}），命令会给出逐条位置`,
            context: ctx });
      return;
    }

    // 5) 能跑一条龙了吗
    if (!ctx.apikey) {
      startOut({ principle: P, ok: true, next_command: 'fastgpt apikey create --name cli',
            why: '结构已就绪。运行时验证需要 OpenAPI key（会写到 ./.fastgpt/apikey）',
            context: ctx });
      return;
    }
    const vars = f.variables ? ` --variables '${f.variables}'` : '';
    startOut({ principle: P, ok: true,
          next_command: `fastgpt wf verify ${ctx.workflowFile}${vars}`,
          why: '结构通过、密钥就绪。verify 会建影子应用跑完整链路（含部署/diff/运行时），跑完自动删除',
          context: { ...ctx, tip: '想连同前端画面一起验：追加 --ui-cmd \'node scripts/check-ui.mjs {appId}\'' },
          ...(ctx.shadowApps.length ? { warn: `有 ${ctx.shadowApps.length} 个影子应用没清掉，跑 fastgpt clean 看清单` } : {}) });
  },

  /**
   * 跨目录搜索应用/工具。
   * app list 只列根目录，工具通常藏在 toolFolder 里 —— 名字搜不到就等于不存在。
   */
  async 'find'(args, f) {
    const kw = (args[0] || f.q || '').trim();
    if (!kw) fail('需要关键词', '用法：fastgpt find <关键词> [--type plugin] [--limit 30]', 'fastgpt find 多维表');
    const wantType = f.type;
    const limit = Number(f.limit) || 30;
    const rows = [];
    const walk = async (parentId, depth) => {
      for (let offset = 0; ; offset += 100) {
        const d = await client.post('/api/core/app/listV2', { parentId, searchKey: '', pageSize: 100, offset });
        const list = d.list || d || [];
        if (!list.length) break;
        for (const a of list) {
          const hitName = new RegExp(kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i').test(a.name);
          const hitType = !wantType || a.type === wantType;
          if (hitName && hitType) rows.push({ _id: a._id, name: a.name, type: a.type, depth });
          if (a.type === 'folder' || a.type === 'toolFolder') await walk(a._id, depth + 1);
        }
        if (list.length < 100) break;
      }
    };
    await walk(null, 0);
    rows.sort((a, b) => a.depth - b.depth);
    const byType = {};
    for (const r of rows) byType[r.type] = (byType[r.type] || 0) + 1;
    out({
      ok: true, keyword: kw, total: rows.length, byType,
      results: rows.slice(0, limit),
      ...(rows.length > limit ? { truncated: `只显示前 ${limit} 条，加 --limit 放宽` } : {}),
      next: rows.length
        ? (rows.find(r => ['plugin', 'toolSet', 'httpToolSet'].includes(r.type))
            ? `看工具输入输出：fastgpt app detail ${rows.find(r => ['plugin','toolSet','httpToolSet'].includes(r.type))._id}`
            : `看详情：fastgpt app detail ${rows[0]._id}`)
        : `没搜到「${kw}」。试更短的关键词，或 fastgpt find "" --type plugin 列出全部工具`
    });
  },

  /**
   * 从工具列表生成 agent 应用。
   * 固化三件必做的事：tools 节点挂载、pluginModule 的 params 声明（否则 agent 传参全空）、
   * selectedTools 边（否则工具挂不上）。
   */
  async 'agent new'(args, f) {
    const name = f.name || args[0];
    if (!name) fail('需要应用名', '用法：fastgpt agent new --name my_agent --tools <appId1>,<appId2> [--prompt "@p.txt"] [--deploy]', 'fastgpt agent new --name a --tools x,y');
    const toolIds = String(f.tools || '').split(',').map(x => x.trim()).filter(Boolean);
    if (!toolIds.length) fail('需要 --tools', '用法：fastgpt agent new --name a --tools <appId1>,<appId2>', 'fastgpt find 多维表');

    // 1) 拉每个工具的元信息：名字 + pluginInput 的 params（决定 pluginModule 要声明哪些参数）
    const tools = [];
    for (const id of toolIds) {
      const d = await client.get(`/api/core/app/detail?appId=${id}`).catch(() => null);
      if (!d) fail(`工具 ${id} 不存在或无权限`, '先 fastgpt find <关键词> 确认 appId', 'fastgpt find');
      const pin = (d.nodes || []).find(x => x.flowNodeType === 'pluginInput');
      const params = ((pin && pin.inputs) || [])
        .filter(i => i.key !== 'system_forbid_stream')
        .map(i => ({ key: i.key, label: i.label || i.key, valueType: i.valueType || 'string', required: !!i.required }));
      // 工具的用途：优先取 pluginInput 里的说明，其次取 intro
      const purpose = params.map(p => `${p.key}${p.required ? '(必填)' : ''}`).join(', ') || '无参数';
      tools.push({ id, name: d.name, intro: d.intro || '', params, purpose });
    }

    // 2) modelId：优先 --model，否则从团队已有应用里提取一个真实的
    let modelId = f.model;
    if (!modelId) {
      const found = await scanModelIds();
      const first = Array.isArray(found) ? found[0] : found;
      modelId = typeof first === 'string' ? first : first?.modelId;
      if (modelId && typeof modelId === 'object') modelId = modelId.modelId;
      if (!modelId) fail('拿不到可用 modelId', '先手动传 --model <24位ObjectId>，或确认团队里有应用配过模型', 'fastgpt model id');
    }

    // 3) prompt：给了就展开，否则按工具清单生成
    let prompt = f.prompt
      ? (String(f.prompt).startsWith('@') ? fs.readFileSync(String(f.prompt).slice(1), 'utf8') : String(f.prompt))
      : [
          `你是「${name}」助手。用户用自然语言提问，你自己决定调哪个工具、传什么参数，不要凭空编数据。`,
          '',
          '## 可用工具',
          ...tools.map((t, i) => `${i + 1}. ${t.name} —— 参数：${t.purpose}${t.intro ? `；${t.intro}` : ''}`),
          '',
          '## 规则',
          '- 只能调用「可用工具」里列出的工具，工具名必须一字不差；**不要发明工具名**（发明会导致 no valid tool calls）。',
          '- 你只做「自然语言 → 工具参数」的翻译；过滤、聚合、计算都在工具里做，不要自己算。',
          '- 参数名必须用工具声明的原样名字。',
          '- 工具返回里带 note/summary 之类的口径信息，要写进回答。',
          '- 先取元数据再取数据（如先看有哪些字段，再查）。',
          '- 用户追问时沿用上一轮的参数，只改变化的部分。',
          '- 有专门出图/渲染的工具时，拿到数据后必须调它，不要把数据直接以表格回复替代。',
          '- 工具返回的可渲染代码块（echarts、mermaid 等）要原样放进最终回复，不要改写或省略。',
          '- 工具返回空结果时先看它返回的 note / matchedRecords，确认真没数据再说「没有」，不要凭感觉。'
        ].join('\n');

    // 4) 组装：start → tools ──selectedTools──→ pluginModule*
    const nodes = [
      { type: 'start', id: 'start' },
      { type: 'toolCall', id: 'tools', name: '工具调用', modelId, prompt, question: ['start', 'userChatInput'], history: Number(f.history) || 10 },
      ...tools.map((t, i) => ({ type: 'pluginModule', id: `tool${i + 1}`, appId: t.id, name: t.name, params: t.params })),
      { type: 'answer', id: 'answer', content: ['tools', 'answerText'] }
    ];
    const edges = [
      ['start', 'tools'],
      ['tools', 'answer'],
      ...tools.map((t, i) => ({
        source: 'tools', sourceHandle: 'selectedTools',
        target: `tool${i + 1}`, targetHandle: 'selectedTools'
      }))
    ];

    const outFile = f.out || `${name}.agent.json`;
    const dsl = { versionName: 'agent-v1', nodes, edges };
    fs.writeFileSync(outFile, JSON.stringify(dsl, null, 2));

    let appId;
    if (f.deploy) {
      appId = await client.post('/api/core/app/create', { name, type: 'advanced', avatar: 'core/app/type/workflowFill', intro: f.intro || '' });
      dsl.appId = appId;
      fs.writeFileSync(outFile, JSON.stringify(dsl, null, 2));
      const lint = lintWorkflow(outFile, {});
      if (!lint.ok) failCli('workflow_validate_failed', { hint: lint.next, details: { errors: lint.errors, issues: lint.issues } });
      const contracts = await checkToolContracts(lint.nodes);
      const errs = contracts.filter(x => x.severity === 'error');
      if (errs.length) failCli('workflow_validate_failed', { hint: errs[0].fix, details: { problems: contracts } });
      await deployWorkflow({ appId, nodes: lint.nodes, edges: lint.edges, chatConfig: lint.chatConfig, versionName: 'agent-v1', publish: true });
    }

    out(withNotice({
      ok: true, name, file: outFile, modelId,
      tools: tools.map(t => ({ appId: t.id, name: t.name, params: t.params.map(p => p.key) })),
      deployed: !!f.deploy, appId,
      next: f.deploy
        ? `试一句：fastgpt chat run --appId ${appId} -q "<用户会问的话>" --detail`
        : `fastgpt wf build ${outFile}（文件里还没有 appId，先 fastgpt app create --name ${name} --type advanced）`
    }, {
      type: 'agent_scaffold',
      message: 'agent 骨架已生成',
      hint: PRINCIPLE.one_liner + '\n（pluginModule 的 params 已按工具真实入参自动填好；缺参数时工具会「正常返回空结果」，wf build 会拦这个）'
    }));
  },

  /**
   * 生成一个工具（plugin 应用）骨架。
   * 把「pluginInput → code → pluginOutput」的接线、main 解构、outputs 声明全部固化，
   * 免去手工踩 main/解构重名/引用路径这几类只在服务端才报的坑。
   */
  async 'tool new'(args, f) {
    const name = f.name || args[0];
    if (!name) fail('需要工具名', '用法：fastgpt tool new --name dt_query --params filters,groupBy [--code body.js] [--deploy]', 'fastgpt tool new --name my_tool');

    const params = String(f.params || '')
      .split(',')
      .map(x => x.trim())
      .filter(Boolean)
      .map(key => ({ key, label: key, valueType: 'string', required: false }));

    // 代码：给了文件就用，否则生成带解构参数的模板
    let body = '';
    if (f.code) {
      body = fs.readFileSync(String(f.code), 'utf8');
    } else {
      const picks = params.map(p => `//   ${p.key} = ${p.key};`).join('\n');
      body = `// 可直接用的入参（已从 inputs 解构）：\n${picks || '//   无参数'}\n// TODO: 你的逻辑\nreturn { ok: true };`;
    }
    // 统一包成 function main({ ... })；已经写好的不重复包
    const code = /function\s+main\s*\(/.test(body)
      ? body
      : `async function main({ ${params.map(p => p.key).join(', ')} }) {\n${body.split('\n').map(l => '  ' + l).join('\n')}\n}`;

    const outFile = f.out || `${name}.tool.json`;
    const dsl = {
      versionName: 'tool-v1',
      nodes: [
        { type: 'pluginInput', id: 'in', name: '输入', params },
        { type: 'code', id: 'run', name: '处理', code, inputs: params.map(p => ({ key: p.key, label: p.label, value: [ 'in', p.key ], valueType: p.valueType, required: false })) },
        { type: 'pluginOutput', id: 'out', name: '输出', from: ['run', 'system_rawResponse'] }
      ],
      edges: [['in', 'run'], ['run', 'out']]
    };

    // 生成即可，不强制部署
    fs.writeFileSync(outFile, JSON.stringify(dsl, null, 2));
    let appId;
    if (f.deploy) {
      appId = await client.post('/api/core/app/create', { name, type: 'plugin', avatar: 'core/app/type/workflowFill', intro: f.intro || '' });
      dsl.appId = appId;
      fs.writeFileSync(outFile, JSON.stringify(dsl, null, 2));
      const lint = lintWorkflow(outFile, {});
      if (!lint.ok) {
        failCli('workflow_validate_failed', { hint: lint.next, details: { errors: lint.errors, issues: lint.issues } });
      }
      await deployWorkflow({ appId, nodes: lint.nodes, edges: lint.edges, chatConfig: lint.chatConfig, versionName: 'tool-v1', publish: true });
      upsertTool(name, appId);
    }

    out(withNotice({
      ok: true, name, file: outFile, params: params.map(p => p.key), deployed: !!f.deploy, appId,
      next: f.deploy
        ? `工具已上线：fastgpt find ${name} 可查；挂到 agent 用 pluginModule + params（见 fastgpt help wf）`
        : `改 ${outFile} 里的 code，然后 fastgpt tool new --name ${name} --deploy --code <改好的.js> 或直接 fastgpt wf build`
    }, {
      type: 'tool_scaffold',
      message: '工具骨架已生成',
      hint: PRINCIPLE.one_liner + '\n（code 必须写成 function main({ 解构参数 })；内部变量不要与参数重名，wf lint 会拦）'
    }));
  },

  /** 清理验证过程留下的空应用/影子应用 */
  async 'clean'(args, f) {
    const list = await client.post('/api/core/app/listV2', { parentId: null, searchKey: '' });
    const apps = (list.list || list);
    const orphanPattern = /^cli-(verify|probe|shadow)-/i;
    const st = readState();
    const tracked = new Set(st.shadowApps || []);
    const candidates = [];
    for (const a of apps) {
      const named = orphanPattern.test(a.name);
      const isTracked = tracked.has(a._id);
      if (!named && !isTracked) continue;
      const d = await client.get(`/api/core/app/detail?appId=${a._id}`).catch(() => ({}));
      candidates.push({ appId: a._id, name: a.name, nodes: (d.nodes || []).length,
                        tracked: isTracked, empty: (d.nodes || []).length === 0 });
    }
    if (f.confirm !== true) {
      out({ ok: true, dryRun: true, count: candidates.length, candidates,
            next: candidates.length ? '确认后加 --confirm 删除' : '没有需要清理的残留' });
      return;
    }
    const deleted = [];
    for (const c of candidates) {
      try { await client.del(`/api/core/app/del?appId=${c.appId}`); deleted.push(c.appId); trackShadow(c.appId, 'remove'); } catch {}
    }
    out({ ok: true, deleted, remaining: candidates.length - deleted.length });
  },

  /** 草稿 / 版本层一致性：判断「我改的东西到底写进哪一层了」 */
  async 'wf versions'(args, f) {
    const appId = f.appId || args[0];
    if (!appId) fail('需要 appId');
    const fp = nodes => {
      const sig = (nodes || []).map(n => `${n.nodeId}:${(n.inputs || []).map(i => i.key).join('|')}`).join('\n');
      let h = 0;
      for (let i = 0; i < sig.length; i++) h = (h * 31 + sig.charCodeAt(i)) | 0;
      return { nodes: (nodes || []).length, hash: (h >>> 0).toString(16) };
    };
    const draft = await client.get(`/api/core/app/detail?appId=${appId}`);
    const latest = await client.get(`/api/core/app/version/latest?appId=${appId}`);
    const list = await client.post('/api/core/app/version/list', { appId, offset: 0, pageSize: f.count || 5 });
    const rows = [
      { layer: 'draft(app.nodes)', id: draft._id, time: draft.updateTime, fp: fp(draft.nodes), publishedVersionId: draft.publishedVersionId },
      { layer: 'version/latest', id: latest._id, name: latest.versionName, fp: fp(latest.nodes) }
    ];
    for (const v of (list.list || list)) {
      const d = await client.get(`/api/core/app/version/detail?appId=${appId}&versionId=${v._id}`).catch(() => ({ nodes: [] }));
      rows.push({ layer: v.isPublish ? 'version(published)' : 'version(draft)', id: v._id, name: v.versionName, time: v.time, fp: fp(d.nodes) });
    }
    const published = rows.find(r => r.layer === 'version(published)');
    out({
      ok: true,
      appId,
      rows,
      consistent: published ? draft && fp(draft.nodes).hash === published.fp.hash : null,
      note: 'OpenAPI 跑发布版本，UI 看草稿。编辑器一打开前端会 autoSave 覆盖草稿，两者不一致时先 publish 再判断。'
    });
  },

  async 'wf check-run'(args, f) {
    const appId = f.appId || args[0];
    if (!appId) fail('需要 appId');
    const keyInfo = readApiKey(f.key, f.keyFile);
    const key = keyInfo.key;
    if (!key) fail('缺少 API Key：先 fastgpt apikey create --name cli，或传 --key');
    let variables;
    if (f.variables) {
      try { variables = JSON.parse(f.variables); } catch { fail('--variables 需要 JSON 字符串'); }
    }

    const prog = createProgress('wf check-run', { enabled: f.quiet ? false : undefined });
    prog('调用 OpenAPI', `appId=${appId}${f.q ? ` q="${String(f.q).slice(0, 20)}"` : ''}`);
    const r = await runWorkflowOnce({ appId, key, variables, question: f.q, chatId: f.chatId });
    prog(`返回 HTTP ${r.httpStatus}`, r.ok ? '通过' : (r.error || '有未替换变量'));
    if (r.httpStatus !== 200) fail(`对话接口返回 ${r.httpStatus}: ${r.error || ''}`);

    const slim = {
      ok: r.ok, appId, httpStatus: r.httpStatus, Status: r.Status, DataSetDate: r.DataSetDate,
      // contentLength / outputIsJson 默认就吐：它们是判断「跑通了没」的最小信号。
      // 以前只在 --verbose 下输出，字段缺失会被 agent 读成 None，误判为丢数据。
      contentLength: r.contentLength,
      outputIsJson: r.outputIsJson,
      domains: r.domains, unresolvedVariables: r.unresolvedVariables,
      ...(f.verbose ? { trace: r.trace } : {})
    };
    out(withNotice(slim, r.ok ? null : {
      type: 'unresolved_variable',
      message: '运行时有变量没被替换，值里残留 {{...}}',
      hint: '检查该节点输入是否引用了未定义/未传值的全局变量；wf lint 能提前发现裸占位'
    }));
    if (!r.ok) process.exit(2);
  },

  // ===== 知识库 =====
  /**
   * 知识库列表。默认只看根级（parentId: null），和 Web 侧边栏一致；
   * --all 递归下钻文件夹 —— 不看这个就会以为「嵌套在文件夹里的库不存在」。
   */
  async 'ds list'(args, f) {
    const searchKey = f.search || '';
    const row = (x, parentId, depth, path) => ({
      _id: x._id, name: x.name, type: x.type, parentId: parentId ?? null,
      ...(f.all || f.tree ? { depth, path: [...path, x.name].join(' / ') } : {}),
      vectorModel: x.vectorModel?.name
    });
    if (!f.all && !f.tree) {
      const d = await client.post('/api/core/dataset/list', { parentId: f.parentId || null, searchKey });
      out((d || []).map(x => row(x, f.parentId || null, 0, [])));
      return;
    }
    const rows = [];
    const walk = async (parentId, depth, path) => {
      if (depth > DATASET_SCAN_MAX_DEPTH) return;
      const list = (await client.post('/api/core/dataset/list', { parentId, searchKey })) || [];
      for (const x of list) {
        const label = [...path, x.name];
        rows.push(row(x, parentId, depth, path));
        if (isDatasetFolder(x.type)) await walk(x._id, depth + 1, label);
      }
    };
    await walk(null, 0, []);
    out({
      total: rows.length,
      datasets: rows.filter(r => !isDatasetFolder(r.type)).length,
      folders: rows.filter(r => isDatasetFolder(r.type)).length,
      nested: rows.filter(r => r.depth > 0).length,   // >0 说明确实存在嵌套
      maxDepth: rows.length ? Math.max(...rows.map(r => r.depth)) : 0,
      list: rows
    });
  },

  /**
   * 建知识库。八种类型全覆盖，第三方类可直接顺手把服务端带上。
   *   ds create --name 产品文档                          # 普通库
   *   ds create --name 目录 --type folder                 # 文件夹
   *   ds create --name 官网 --type websiteDataset --website-url https://x.com --website-selector article
   *   ds create --name 语雀库 --yuque-user u --yuque-token t   # type 自动推导
   */
  async 'ds create'(args, f) {
    if (!f.name) fail('需要 --name');
    const server = buildApiDatasetServer(f);
    // 没显式给 --type 时，根据服务端参数推导第三方类型
    const inferred = server ? SERVER_TYPE_MAP[Object.keys(server)[0]] : undefined;
    const type = f.type || inferred || 'dataset';
    if (!DATASET_TYPES.includes(type)) fail(`--type 只能是 ${DATASET_TYPES.join(' / ')}`);

    const body = {
      parentId: f['parent-id'] || f.parentId || null,
      name: f.name,
      type,
      intro: f.intro || '',
      avatar: f.avatar || AVATAR_BY_TYPE[type] || 'core/dataset/commonDatasetColor'
    };
    if (f['vector-model-id']) body.vectorModelId = f['vector-model-id'];
    if (f['agent-model-id']) body.agentModelId = f['agent-model-id'];
    if (f['vlm-model-id']) body.vlmModelId = f['vlm-model-id'];

    // 第三方服务端：只有四种第三方 type 能用
    const thirdParty = ['apiDataset', 'feishu', 'yuque', 'dingtalk'];
    if (server) {
      if (!thirdParty.includes(type)) fail(`服务端参数只能配 ${thirdParty.join(' / ')} 类型`);
      body.apiDatasetServer = server;
    }

    const id = await client.post('/api/core/dataset/create', body);

    // create 接口不接 websiteConfig / chunkSettings，建完再 udpate 一次
    const patch = {};
    if (type === 'websiteDataset') {
      const websiteConfig = buildWebsiteConfig(f);
      if (!websiteConfig) fail('--type websiteDataset 需要 --website-url（可选 --website-selector）');
      patch.websiteConfig = websiteConfig;
    }
    const chunkSettings = buildChunkSettings(f);
    if (chunkSettings) patch.chunkSettings = chunkSettings;
    if (f['auto-sync'] !== undefined) {
      const v = onOff(f['auto-sync']);
      if (v === null) fail('--auto-sync 只能是 on / off');
      patch.autoSync = v;
    }
    if (Object.keys(patch).length) {
      await client.post('/api/core/dataset/update', { id, ...patch });
    }

    out({
      ok: true, datasetId: id, type,
      avatar: body.avatar,
      ...(server ? { apiDatasetServer: server } : {}),
      ...(patch.websiteConfig ? { websiteConfig: patch.websiteConfig } : {}),
      ...(patch.chunkSettings ? { chunkSettings: patch.chunkSettings } : {}),
      ...(patch.autoSync !== undefined ? { autoSync: patch.autoSync } : {}),
      ...(server && !f['auto-sync'] ? { _notice: '第三方知识库建议开 --auto-sync on，否则新增文件要手动 ds api-sync' } : {})
    });
  },

  /** 改知识库配置：名称/简介/模型/网站/分块/自动同步。只传要改的字段 */
  async 'ds update'(args, f) {
    const datasetId = f.datasetId || args[0];
    if (!datasetId) fail('用法: ds update <datasetId> [--name N] [--intro I] [--avatar A] [--agent-model-id M] [--vlm-model-id M] [--website-url U --website-selector S] [--chunk-size N] [--auto-sync on|off]');
    const body = { id: datasetId };
    if (f.name) body.name = f.name;
    if (f.intro !== undefined) body.intro = f.intro;
    if (f.avatar) body.avatar = f.avatar;
    if (f['agent-model-id']) body.agentModelId = f['agent-model-id'];
    if (f['vlm-model-id'] !== undefined) body.vlmModelId = f['vlm-model-id'];
    const websiteConfig = buildWebsiteConfig(f);
    if (websiteConfig) body.websiteConfig = websiteConfig;
    const chunkSettings = buildChunkSettings(f);
    if (chunkSettings) body.chunkSettings = chunkSettings;
    const sync = onOff(f['auto-sync']);
    if (sync === null) fail('--auto-sync 只能是 on / off');
    if (sync !== undefined) body.autoSync = sync;

    if (Object.keys(body).length === 1) fail('没有要改的字段');
    await client.post('/api/core/dataset/update', body);
    const d = await client.get(`/api/core/dataset/detail?id=${datasetId}`);
    out({
      ok: true, datasetId, name: d.name, type: d.type,
      vectorModel: d.vectorModel?.name, agentModel: d.agentModel?.name,
      websiteConfig: d.websiteConfig || null, autoSync: d.autoSync ?? null,
      chunkSettings: d.chunkSettings || null
    });
  },

  /** 查看/更新第三方知识库的服务端绑定 */
  async 'ds api-config'(args, f) {
    const datasetId = f.datasetId || args[0];
    if (!datasetId) fail('用法: ds api-config <datasetId> [--api-base URL --api-token T | --yuque-user U --yuque-token T | --feishu-app-id A --feishu-secret S --feishu-folder F | --dd-app-key K ...] [--auto-sync on|off]');
    const server = buildApiDatasetServer(f);
    const syncRaw = f['auto-sync'];
    if (!server && syncRaw === undefined) fail('没有要更新的字段：给服务端参数或 --auto-sync on|off');
    const body = { id: datasetId };
    if (server) body.apiDatasetServer = server;
    if (syncRaw !== undefined) {
      const v = String(syncRaw).toLowerCase();
      if (v !== 'on' && v !== 'off') fail('--auto-sync 只能是 on / off');
      body.autoSync = v === 'on';
    }
    await client.post('/api/core/dataset/update', body);
    const d = await client.get(`/api/core/dataset/detail?id=${datasetId}`);
    out({ ok: true, datasetId, name: d.name, type: d.type,
          apiDatasetServer: d.apiDatasetServer, autoSync: d.autoSync });
  },

  /** 只读：看第三方知识库当前绑的是什么服务端 */
  async 'ds api-info'(args, f) {
    const datasetId = f.datasetId || args[0];
    if (!datasetId) fail('用法: ds api-info <datasetId>');
    const d = await client.get(`/api/core/dataset/detail?id=${datasetId}`);
    const kinds = Object.keys(d.apiDatasetServer || {});
    out({ ok: true, datasetId, name: d.name, type: d.type,
          kinds, apiDatasetServer: d.apiDatasetServer || null, autoSync: d.autoSync });
  },

  /** 浏览第三方知识库的文件树（远端实时） */
  async 'ds api-files'(args, f) {
    const datasetId = f.datasetId || args[0];
    if (!datasetId) fail('用法: ds api-files <datasetId> [--search 词] [--parent-id 远端目录ID]');
    const files = await client.post('/api/core/dataset/apiDataset/list', {
      datasetId, searchKey: f.search || '', parentId: f['parent-id'] || undefined
    });
    out({ ok: true, total: Array.isArray(files) ? files.length : 0, files: files || [] });
  },

  /** 把远端单个文件导入成集合（走 apiCollection，服务端会拉远端内容再切分训练） */
  async 'ds api-import'(args, f) {
    const datasetId = f.datasetId || args[0];
    const apiFileId = f['file-id'] || args[1];
    if (!datasetId || !apiFileId) fail('用法: ds api-import <datasetId> --file-id <远端文件ID> [--name 集合名] [--parent-id 本地目录]');
    const d = await client.post('/api/core/dataset/collection/create/apiCollection', {
      datasetId, parentId: f['parent-id'] || null,
      name: f.name || apiFileId, apiFileId
    });
    // 服务端返回的是 V2 计数结构 { successCount, failedCount }，不直接给 collectionId
    out({ ok: true, imported: d?.successCount ?? 1, skippedOrFailed: d?.failedCount ?? 0,
          _notice: '已导入，训练异步执行；用 ds collections 拿 collectionId 后轮询 ds training' });
  },

  /** 递归同步远端目录（apiCollectionV2 批量导入，含子目录） */
  async 'ds api-sync'(args, f) {
    const datasetId = f.datasetId || args[0];
    if (!datasetId) fail('用法: ds api-sync <datasetId> [--parent-id 远端目录ID] [--depth 3]');
    const depth = Number(f.depth) || 3;
    const collected = [];
    async function walk(parentId, level) {
      if (level > depth) return;
      const list = await client.post('/api/core/dataset/apiDataset/list', {
        datasetId, searchKey: '', parentId: parentId || undefined
      });
      for (const item of list || []) {
        collected.push(item);
        if (item.type === 'folder' || item.hasChild) await walk(item.rawId || item.id, level + 1);
      }
    }
    await walk(f['parent-id'], 0);
    if (!collected.length) {
      out({ ok: true, successCount: 0, failedCount: 0, _notice: '远端目录为空，没有可导入的节点' });
      return;
    }
    const r = await client.post('/api/core/dataset/collection/create/apiCollectionV2', {
      datasetId, apiFiles: collected
    });
    out({ ok: true, scanned: collected.length, ...r });
  },

  /** 查自己对某个资源有什么权限（只读/读写/管理） */
  async 'ds permission'(args, f) {
    const id = f.id || args[0];
    if (!id) fail('用法: ds permission <datasetId>');
    // getPermission 返回的字段不完整（只有 read/write），权限对象要从协作者列表拿
    const [detail, clbs] = await Promise.all([
      client.get(`/api/core/dataset/getPermission?id=${id}`).catch(() => null),
      client.get(`/api/proApi/core/dataset/collaborator/list?datasetId=${id}`).catch(() => null)
    ]);
    const me = (clbs?.clbs || []).find(c => c.permission?.isOwner) || (clbs?.clbs || [])[0];
    const p = me?.permission || {};
    out({
      datasetId: id,
      name: detail?.datasetName,
      read: !!p.hasReadPer,
      write: !!p.hasWritePer,
      manage: !!p.hasManagePer,
      isOwner: !!p.isOwner,
      permissionValue: p.permission,
      canSetCollaborator: !!p.hasManagePer,
      collaborators: (clbs?.clbs || []).map(c => ({
        tmbId: c.tmbId, name: c.name, permission: c.permission?.permission
      }))
    });
  },

  async 'ds detail'(args, f) {
    const id = f.id || args[0];
    if (!id) fail('用法: ds detail <datasetId>');
    const d = await client.get(`/api/core/dataset/detail?id=${id}`);
    out({
      _id: d._id, name: d.name, type: d.type, intro: d.intro,
      avatar: d.avatar, parentId: d.parentId ?? null,
      vectorModel: d.vectorModel?.name, agentModel: d.agentModel?.name, vlmModel: d.vlmModel?.name,
      collectionCount: d.collectionCount,
      autoSync: d.autoSync ?? null,
      websiteConfig: d.websiteConfig || null,
      apiDatasetServer: d.apiDatasetServer || null,
      chunkSettings: d.chunkSettings || null
    });
  },

  /** 单集合同步：重拉远端/网页正文，内容变了就重建集合（第三方库和网页库都能用） */
  async 'ds sync'(args, f) {
    const collectionId = f.id || args[0];
    if (!collectionId) fail('用法: ds sync <collectionId>   # 只同步这一个集合，不扫新增文件');
    const r = await client.post('/api/core/dataset/collection/sync', { collectionId });
    out({
      ok: true, collectionId: r?.collectionId || collectionId,
      changed: !!(r?.collectionId && r.collectionId !== collectionId),
      _notice: '单集合同步只比对该集合正文；新增文件要走 ds api-sync（第三方库）或库级自动同步'
    });
  },

  /** 上传本地文件创建文档。默认分块训练 + 全增强 */
  async 'ds add-file'(args, f) {
    const datasetId = f.datasetId || args[0];
    const filePath = f.file || args[1];
    if (!datasetId || !filePath) fail('用法: ds add-file <datasetId> <文件路径>');
    if (!fs.existsSync(filePath)) fail(`文件不存在: ${filePath}`);

    const d = await client.upload('/api/core/dataset/collection/create/localFile', {
      fields: { data: JSON.stringify({
        datasetId, parentId: f.parentId || null,
        trainingType: 'chunk', chunkTriggerType: 'forceChunk',
        chunkSettingMode: 'custom', chunkSplitMode: 'size',
        chunkSize: Number(f.chunkSize) || 2000, indexSize: Number(f.chunkSize) || 2000,
        customPdfParse: true, autoIndexes: true, imageIndex: true,
        dataEnhanceCollectionName: true, indexPrefixTitle: true
      }) },
      file: { name: f.name || path.basename(filePath), buffer: fs.readFileSync(filePath) }
    });
    out(withNotice(
      { ok: true, collectionId: d.collectionId, inserted: d.results?.insertLen },
      Notice.trainingAsync(d.collectionId)
    ));
  },

  /** 纯文本创建文档 */
  async 'ds add-text'(args, f) {
    const datasetId = f.datasetId || args[0];
    const text = f.text || (f.file ? fs.readFileSync(f.file, 'utf8') : null);
    if (!datasetId || !text) fail('用法: ds add-text <datasetId> --name "标题" --text "内容"');
    const d = await client.post('/api/core/dataset/collection/create/text', {
      datasetId, name: f.name || `text-${Date.now()}`, text,
      trainingType: 'chunk', chunkTriggerType: 'forceChunk',
      chunkSettingMode: 'custom', chunkSplitMode: 'size',
      chunkSize: Number(f.chunkSize) || 2000, indexSize: Number(f.chunkSize) || 2000,
      customPdfParse: true, autoIndexes: true, imageIndex: true,
      dataEnhanceCollectionName: true, indexPrefixTitle: true
    });
    out(withNotice(
      { ok: true, collectionId: d.collectionId, inserted: d.results?.insertLen },
      Notice.trainingAsync(d.collectionId)
    ));
  },

  /** 网页链接创建文档 */
  async 'ds add-link'(args, f) {
    const datasetId = f.datasetId || args[0];
    const link = f.url || args[1];
    if (!datasetId || !link) fail('用法: ds add-link <datasetId> <url> [--selector "css"]');
    const d = await client.post('/api/core/dataset/collection/create/link', {
      datasetId, link,
      name: f.name || link,
      selector: f.selector || '',
      trainingType: 'chunk', chunkTriggerType: 'forceChunk',
      chunkSettingMode: 'custom', chunkSplitMode: 'size',
      chunkSize: Number(f.chunkSize) || 2000, indexSize: Number(f.chunkSize) || 2000,
      customPdfParse: true, autoIndexes: true, imageIndex: true,
      dataEnhanceCollectionName: true, indexPrefixTitle: true
    });
    out(withNotice(
      { ok: true, collectionId: d.collectionId, inserted: d.results?.insertLen },
      Notice.trainingAsync(d.collectionId)
    ));
  },

  /** 图片集合：一次传多张图，图片自带向量索引（多模态知识库） */
  async 'ds add-images'(args, f) {
    const datasetId = f.datasetId || args[0];
    const paths = (f.files ? String(f.files).split(',').map(s => s.trim()) : args.slice(1)).filter(Boolean);
    if (!datasetId || !paths.length) fail('用法: ds add-images <datasetId> <图片1> [图片2 ...] [--name 集合名]');
    for (const p of paths) if (!fs.existsSync(p)) fail(`文件不存在: ${p}`);
    const d = await client.uploadMulti('/api/core/dataset/collection/create/images', {
      fields: { data: JSON.stringify({
        datasetId, parentId: f['parent-id'] || null,
        collectionName: f.name || path.basename(paths[0]),
        tags: undefined
      }) },
      files: paths.map(p => ({
        name: path.basename(p),
        buffer: fs.readFileSync(p),
        contentType: /\\.png$/i.test(p) ? 'image/png' : /\\.(jpe?g)$/i.test(p) ? 'image/jpeg' : 'application/octet-stream'
      }))
    });
    out(withNotice({ ok: true, images: paths.length, collectionId: d?.collectionId || d }, Notice.trainingAsync(d?.collectionId)));
  },

  /**
   * 导入 CSV / Excel 表格集合。
   * mode=backup（默认）：完整备份表，表头 q/a/index/metadata
   * mode=template：导入模板，表头结构相同
   */
  async 'ds add-backup'(args, f) {
    const datasetId = f.datasetId || args[0];
    const filePath = f.file || args[1];
    if (!datasetId || !filePath) fail('用法: ds add-backup <datasetId> <file.csv|xlsx> [--mode backup|template] [--parent-id id]');
    if (!fs.existsSync(filePath)) fail(`文件不存在: ${filePath}`);
    const mode = (f.mode || 'backup').toLowerCase();
    if (!['backup', 'template'].includes(mode)) fail('--mode 只能是 backup / template');
    const d = await client.upload('/api/core/dataset/collection/create/' + mode, {
      fields: { data: JSON.stringify({ datasetId, parentId: f['parent-id'] || null, tags: undefined }) },
      file: { name: path.basename(filePath), buffer: fs.readFileSync(filePath) }
    });
    out(withNotice({ ok: true, mode, collectionId: d?.collectionId, inserted: d?.results?.insertLen }, Notice.trainingAsync(d?.collectionId)));
  },

  /** 文档列表 */
  async 'ds collections'(args, f) {
    const datasetId = f.datasetId || args[0];
    if (!datasetId) fail('用法: ds collections <datasetId>');
    const d = await client.post('/api/core/dataset/collection/listV2', {
      datasetId, parentId: f.parentId || f['parent-id'] || null,
      pageNum: Number(f.page) || 1, pageSize: Number(f.size) || 20,
      searchText: f.search || ''
    });
    let list = (d.list || []).map(c => ({
      _id: c._id, name: c.name, type: c.type,
      parentId: c.parentId ?? null,
      ...(c.apiFileId ? { apiFileId: c.apiFileId } : {}),
      ...(c.tags?.length ? { tags: c.tags } : {}),
      trainingType: c.trainingType, fileId: c.fileId,
      createTime: c.createTime
    }));
    if (f.type) list = list.filter(c => c.type === f.type);
    // --tag 文档分类=合同审核[,保密等级=内部]：只写名字则匹配「有这个标签」
    if (f.tag) {
      const want = parseTagPairs(f.tag);
      list = list.filter(c => want.every(w =>
        (c.tags || []).some(t => t.tag === w[0] && (w[1] === undefined || String(t.value) === w[1]))
      ));
    }
    out({
      total: d.total, count: list.length, list,
      ...(f.tag ? { filteredByTag: f.tag, note: '按标签筛选只作用于当前页（total 是整库总数）' } : {})
    });
  },

  // ---------- 集合（文档）标签：商业版功能，v4.17.1+ ----------

  /** 列该库所有标签维度 */
  async 'ds tag list'(args, f) {
    const datasetId = f.datasetId || f['dataset-id'] || args[0];
    if (!datasetId) fail('用法: ds tag list <datasetId>');
    const list = await listCollectionTags(datasetId);
    out({
      datasetId, count: list.length, list,
      ...(list.length ? {} : { hint: `该库还没有标签，先建一个：fastgpt ds tag create ${datasetId} --tag 文档分类` })
    });
  },

  /**
   * 校验标签过滤条件（tagFilter / collectionFilterMatch）。
   *
   * 三类静默失效在这里变成明确报错 —— 它们都不会让服务端返错，只会让前端显示占位
   * 或让检索结果不对：
   *   ① tagType 与标签真实类型不符 → 前端操作符下拉匹配不到（显示「选择条件」）
   *   ② op 不在该 tagType 的操作符表里（含漏掉 $ 前缀）→ 同样选不上
   *   ③ valueMode=input 但 array 标签传了字符串 → 值栏空白
   *
   * 用法：
   *   fastgpt ds tag check <datasetId> --filter '<json>'
   *   fastgpt ds tag check --file wf.json          # 扫文件里所有 datasetSearch 节点
   */
  async 'ds tag check'(args, f) {
    const datasetId = f.datasetId || f['dataset-id'] || args[0];
    let targets = [];

    if (f.file) {
      const src = JSON.parse(fs.readFileSync(f.file, 'utf8'));
      let nodes = src.nodes || [];
      try { nodes = buildFromDsl(src).nodes; } catch { /* 原生导出格式直接用 */ }
      targets = collectTagFilters(nodes).map(t => ({ ...t, source: f.file }));
      if (!targets.length) fail(`${f.file} 里没有带 collectionFilterMatch 的 datasetSearch 节点`);
    } else if (f.filter) {
      targets = [{ nodeId: '(cli)', datasetIds: datasetId ? [datasetId] : [], raw: f.filter }];
    } else {
      fail("用法: ds tag check <datasetId> --filter '<json>' ｜ ds tag check --file <dsl.json>");
    }

    // 在线拉真实标签维度：tagType 对不对只有服务端知道
    const ids = [...new Set([datasetId, ...targets.flatMap(t => t.datasetIds)].filter(Boolean))];
    const tagMap = {};
    for (const id of ids) {
      try { tagMap[id] = await listCollectionTags(id); } catch { tagMap[id] = null; }
    }

    let isPlus = null;
    try { const d = await client.get('/api/common/system/getInitData'); isPlus = d?.feConfigs?.isPlus ?? null; } catch {}

    const checks = targets.map(t => {
      if (t.missing) {
        return {
          node: t.nodeId, datasets: t.datasetIds, version: t.version || 'structured', ok: false,
          issues: [{
            code: 'tag_filter_match_missing',
            where: 'collectionFilterMatch',
            message: '有 collectionFilterVersion 却没有 collectionFilterMatch → 前端显示「选择条件」占位',
            suggest: '补 { logic:"AND", open:false, conditions:[] }',
          }],
        };
      }
      const tags = t.datasetIds?.length
        ? tagMap[t.datasetIds[0]]
        : (datasetId ? tagMap[datasetId] : null);
      const r = validateTagFilter(t.raw, { tags });
      return {
        node: t.nodeId,
        datasets: t.datasetIds,
        version: r.version,
        ok: r.ok,
        issues: r.issues,
        ...(r.suggested ? { suggested: r.suggested } : {}),
      };
    });

    const bad = checks.filter(c => !c.ok);
    out({
      ok: bad.length === 0,
      isPlus,
      ...(isPlus === false ? { warn: '实例 isPlus=false：标签过滤会被服务端静默忽略（配置正确也不生效）' } : {}),
      datasets: Object.fromEntries(Object.entries(tagMap).map(([k, v]) => [k, v ? v.map(t => ({ tag: t.tag, tagType: t.tagType })) : '读取失败'])),
      checks,
      ...(bad.length
        ? { hint: '按 suggested 修正 collectionFilterMatch；tagType 必须等于标签真实类型，op 必须在该类型的表里（见 reference）' }
        : {}),
      reference: { TAG_OPERATORS, fileFields: FIELD_OPERATORS, tagTypes: TAG_TYPES, uiTagTypes: UI_TAG_TYPES },
    });
    if (bad.length) process.exit(2);
  },

  /** 建标签维度（类似建一列） */
  async 'ds tag create'(args, f) {
    const datasetId = f.datasetId || f['dataset-id'] || args[0];
    const tag = f.tag || f.name || args[1];
    if (!datasetId || !tag) fail('用法: ds tag create <datasetId> --tag 标签名 [--type string|number|datetime|array]');
    const tagType = String(f.type || 'string').toLowerCase();
    if (!COLLECTION_TAG_TYPES.includes(tagType)) {
      fail(`--type 只能是 ${COLLECTION_TAG_TYPES.join(' / ')}`, { options: COLLECTION_TAG_TYPES });
    }
    const existing = (await listCollectionTags(datasetId)).find(t => t.tag === tag);
    if (existing && !f.force) {
      out({ ok: true, existed: true, datasetId, ...existing, hint: '标签已存在，直接打值即可：ds tag set' });
      return;
    }
    const r = await client.post('/api/proApi/core/dataset/tag/create', { datasetId, tag, tagType });
    // 实测返回裸字符串 ID；兼容对象形态以防版本差异
    const tagId = typeof r === 'string' ? r : (r?._id || r?.tagId || r?.id);
    out({ ok: true, datasetId, tagId: tagId ?? null, tag, tagType });
  },

  /** 给单个集合（文档）打标签 */
  async 'ds tag set'(args, f) {
    const datasetId = f.datasetId || f['dataset-id'] || args[0];
    const collectionId = f.id || f.collectionId || f['collection-id'] || args[1];
    if (!datasetId || !collectionId) {
      fail('用法: ds tag set <datasetId> <collectionId> --tag 标签名 --value 值\n' +
        '   或: ds tag set <datasetId> <collectionId> --pairs "文档分类=合同审核,保密等级=内部"');
    }
    const pairs = f.pairs ? parseTagPairs(f.pairs) : [[f.tag || args[2], f.value]];
    if (!pairs.length || !pairs[0][0]) fail('缺少 --tag 或 --pairs');

    const tags = [];
    const applied = [];
    for (const [name, raw] of pairs) {
      const t = await resolveCollectionTag(datasetId, name);
      const value = coerceTagValue(t.tagType, raw);
      if (value === undefined) fail(`标签「${t.tag}」缺少 --value（${t.tagType} 类型）`);
      tags.push({ tagId: t.tagId, value });
      applied.push({ tag: t.tag, tagType: t.tagType, value });
    }

    await client.post('/api/proApi/core/dataset/tag/batchSetCollectionTags', {
      datasetId, collectionIds: [collectionId], mode: 'add', tags
    });

    // 接口成功返回 null，回查一次确认真的落库
    const d = await client.get(`/api/core/dataset/collection/detail?id=${collectionId}`).catch(() => null);
    const stored = (d?.collection || d)?.tags ?? null;
    out({
      ok: true, datasetId, collectionId,
      applied,
      stored,
      verified: Array.isArray(stored) && applied.every(a => stored.some(s => s.tag === a.tag))
    });
  },

  /** 批量打标 / 批量移除 */
  async 'ds tag batch'(args, f) {
    const datasetId = f.datasetId || f['dataset-id'] || args[0];
    const ids = String(f.ids || f.id || args[1] || '').split(',').map(s => s.trim()).filter(Boolean);
    if (!datasetId || !ids.length) {
      fail('用法: ds tag batch <datasetId> --ids <id1,id2> [--mode add|remove] --tag 标签名 [--value 值] [--append]');
    }
    const mode = String(f.mode || 'add').toLowerCase();
    if (!['add', 'remove'].includes(mode)) fail('--mode 只能是 add / remove', { options: ['add', 'remove'] });

    const t = await resolveCollectionTag(datasetId, f.tag || args[2]);
    const value = coerceTagValue(t.tagType, f.value);
    if (mode === 'add' && value === undefined) fail(`add 模式必须给 --value（${t.tagType} 类型）`);
    const append = !!f.append && t.tagType === 'array';

    await client.post('/api/proApi/core/dataset/tag/batchSetCollectionTags', {
      datasetId, collectionIds: ids, mode,
      tags: [{ tagId: t.tagId, ...(value !== undefined ? { value } : {}), ...(append ? { append: true } : {}) }]
    });

    out({
      ok: true, datasetId, mode, tag: t.tag, tagType: t.tagType,
      ...(value !== undefined ? { value } : {}),
      ...(append ? { append: true } : {}),
      collectionIds: ids, count: ids.length,
      note: mode === 'remove' && value === undefined
        ? '已移除整个标签（该维度所有值）；给 --value 则只移除指定值'
        : undefined
    });
  },

  /** 训练状态 */
  async 'ds training'(args, f) {
    const collectionId = f.id || args[0];
    if (!collectionId) fail('用法: ds training <collectionId>');
    const d = await client.get(`/api/core/dataset/collection/trainingDetail?collectionId=${collectionId}`);
    const pending = Object.fromEntries(Object.entries(d.queuedCounts || {}).filter(([, v]) => v > 0));
    const errored = Object.fromEntries(Object.entries(d.errorCounts || {}).filter(([, v]) => v > 0));
    out({
      collectionId,
      trainingType: d.trainingType,
      advancedTraining: d.advancedTraining,
      pending,
      errors: errored,
      done: Object.keys(pending).length === 0,
      hint: Object.keys(pending).length ? '还在训练，检索会返回空，请继续轮询' : '训练完成，可以检索'
    });
  },

  /** 重新训练 */
  async 'ds retrain'(args, f) {
    const collectionId = f.id || args[0];
    if (!collectionId) fail('用法: ds retrain <collectionId>');
    await client.post('/api/core/dataset/collection/create/reTrainingCollection', {
      collectionId,
      trainingType: f.mode || 'chunk',
      chunkTriggerType: 'forceChunk'
    });
    out({ ok: true, collectionId });
  },

  /** 查看文档切分后的数据块 */
  async 'ds data'(args, f) {
    const collectionId = f.id || args[0];
    if (!collectionId) fail('用法: ds data <collectionId>');
    const d = await client.post('/api/core/dataset/data/v2/list', {
      collectionId, pageNum: Number(f.page) || 1, pageSize: Number(f.size) || 20
    });
    out({ total: d.total, list: (d.list || []).map(x => ({ _id: x._id, q: x.q?.slice(0, 80), a: x.a?.slice(0, 80) })) });
  },

  /**
   * 批量上传：支持目录递归 / 多文件 / 扩展名过滤 / 并发
   * 用法: ds add-batch <datasetId> <路径...> [--ext pdf,docx] [--concurrency 3]
   */
  async 'ds add-batch'(args, f) {
    const datasetId = f.datasetId || args[0];
    const paths = args.slice(1);
    if (!datasetId || !paths.length) fail('用法: ds add-batch <datasetId> <文件或目录...> [--ext pdf,md]');

    const exts = f.ext ? String(f.ext).split(',').map(e => e.trim().replace(/^\./, '')).filter(Boolean) : null;
    const files = [];
    const walk = p => {
      const st = fs.statSync(p);
      if (st.isDirectory()) {
        for (const name of fs.readdirSync(p)) walk(path.join(p, name));
      } else {
        if (exts && !exts.some(e => p.toLowerCase().endsWith('.' + e.toLowerCase()))) return;
        if (path.basename(p).startsWith('.')) return;
        files.push(p);
      }
    };
    for (const p of paths) {
      if (!fs.existsSync(p)) fail(`路径不存在: ${p}`);
      walk(p);
    }
    if (!files.length) fail('没有匹配到文件');

    const trainingData = JSON.stringify({
      datasetId, parentId: f.parentId || null,
      trainingType: 'chunk', chunkTriggerType: 'forceChunk',
      chunkSettingMode: 'custom', chunkSplitMode: 'size',
      chunkSize: Number(f.chunkSize) || 2000, indexSize: Number(f.chunkSize) || 2000,
      customPdfParse: true, autoIndexes: true, imageIndex: true,
      dataEnhanceCollectionName: true, indexPrefixTitle: true
    });

    const results = [];
    let cursor = 0;
    const conc = Math.max(1, Number(f.concurrency) || 3);

    async function worker() {
      while (cursor < files.length) {
        const filePath = files[cursor++];
        try {
          const d = await client.upload('/api/core/dataset/collection/create/localFile', {
            fields: { data: trainingData },
            file: { name: path.basename(filePath), buffer: fs.readFileSync(filePath) }
          });
          results.push({ file: filePath, ok: true, collectionId: d.collectionId });
          console.error(`  ✓ ${path.basename(filePath)}`);
        } catch (e) {
          results.push({ file: filePath, ok: false, error: e.message });
          console.error(`  ✗ ${path.basename(filePath)}: ${e.message}`);
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(conc, files.length) }, worker));

    const okCount = results.filter(r => r.ok).length;
    out({ ok: okCount === files.length, total: files.length, success: okCount, failed: files.length - okCount, results });
  },

  /** 按目录/清单映射一条龙导入文件并写入逐文档标签。 */
  async 'ds import-tagged'(args, f) {
    const rootPath = args[0];
    const manifestPath = f.manifest;
    if (!rootPath || !manifestPath) {
      fail('用法: ds import-tagged <目录> --manifest <tags.xlsx|csv|json> [--dataset-id <ID> | --routes routes.json] [--manifest-prefix <清单目录>] [--create-missing-tags] [--tag-types <json>] [--state state.json] [--dry-run]');
    }
    const root = path.resolve(rootPath);
    const manifest = path.resolve(manifestPath);
    const explicitDatasetId = f['dataset-id'] === undefined ? undefined : String(f['dataset-id']).trim();
    if (f['dataset-id'] !== undefined && !explicitDatasetId) fail('--dataset-id 必须是非空知识库 ID');
    if (explicitDatasetId && f.routes) fail('--dataset-id 与 --routes 不能同时使用；单库导入请只传 --dataset-id');
    const routesPath = f.routes ? path.resolve(f.routes) : null;
    const routes = routesPath ? loadDatasetRoutes(routesPath) : {};
    const pathColumn = f['path-column'] ? String(f['path-column']) : 'path';
    const datasetColumn = String(f['dataset-column'] ?? 'datasetId').toLowerCase() === 'none' ? null
      : (f['dataset-column'] ? String(f['dataset-column']) : 'datasetId');
    const manifestRecords = await readImportManifest(manifest, {
      pathColumn,
      datasetColumn,
      sheet: f.sheet,
      ignoreColumns: f['ignore-columns'] ? String(f['ignore-columns']).split(',').map(value => value.trim()).filter(Boolean) : []
    });
    let records = selectManifestRecordsForRoot(manifestRecords, root, {
      manifestPrefix: f['manifest-prefix'] ? String(f['manifest-prefix']) : undefined,
      ignorePaths: [manifest, routesPath].filter(Boolean)
    });
    if (explicitDatasetId) records = applyImportDatasetId(records, explicitDatasetId);
    const datasetIds = [...new Set(records.map(record => resolveDatasetId(
      normalizeImportPath(record.routePath || record.path), record.datasetId, routes
    )))];
    // Keep a stable identity for simple imports switched from a one-entry routes file to --dataset-id.
    const identityRoutes = explicitDatasetId ? { [path.basename(root)]: explicitDatasetId } : routes;
    const routesHash = crypto.createHash('sha256').update(JSON.stringify(identityRoutes)).digest('hex');
    const identity = { root, base: getBase(), routesHash };
    const statePath = resolveImportStatePath({
      rootPath: root,
      datasetIds,
      explicitPath: f.state ? path.resolve(f.state) : undefined,
      identity
    });
    const stateRelative = path.relative(root, statePath);
    const stateInsideRoot = stateRelative === '' ||
      (!stateRelative.startsWith(`..${path.sep}`) && stateRelative !== '..' && !path.isAbsolute(stateRelative));
    if (f.state && stateInsideRoot) fail('--state 自定义路径必须放在资料目录之外，避免覆盖待导入文件；默认状态文件由 CLI 管理');
    if (statePath === manifest || statePath === routesPath) fail('--state 不能指向标签清单或路由文件');
    let tagTypes = {};
    if (f['tag-types'] !== undefined) {
      try {
        tagTypes = JSON.parse(String(f['tag-types']));
      } catch {
        fail('--tag-types 必须是 JSON 对象，例如 {"年份":"number"}');
      }
      if (!tagTypes || Array.isArray(tagTypes) || typeof tagTypes !== 'object') {
        fail('--tag-types 必须是 JSON 对象，例如 {"年份":"number"}');
      }
      for (const [tag, tagType] of Object.entries(tagTypes)) {
        if (!COLLECTION_TAG_TYPES.includes(String(tagType).toLowerCase())) {
          fail(`--tag-types 中的标签「${tag}」类型无效：${tagType}，只能是 ${COLLECTION_TAG_TYPES.join(' / ')}`);
        }
        tagTypes[tag] = String(tagType).toLowerCase();
      }
    }
    const schemas = new Map();
    const missingTags = [];
    const createdTags = [];
    for (const datasetId of datasetIds) {
      const definitions = await listCollectionTags(datasetId);
      const schema = new Map(definitions.map(definition => [definition.tag, definition]));
      const names = [...new Set(records
        .filter(record => resolveDatasetId(normalizeImportPath(record.routePath || record.path), record.datasetId, routes) === datasetId)
        .flatMap(record => Object.keys(record.tags || {})))];
      const missing = names.filter(name => !schema.has(name));
      for (const tag of missing) {
        const tagType = String(tagTypes[tag] || 'string').toLowerCase();
        missingTags.push({ datasetId, tag, tagType });
        if (f['create-missing-tags']) {
          // Placeholders allow a full local preflight before any tag-creation API call.
          schema.set(tag, { tagId: `pending:${datasetId}:${tag}`, tag, tagType });
        }
      }
      schemas.set(datasetId, schema);
    }
    const prepareJobs = () => prepareImportJobs({
      rootPath: root,
      records,
      routes,
      schemas,
      arrayDelimiter: f['array-delimiter'] ? String(f['array-delimiter']) : ';',
      ignorePaths: [manifest, routesPath, statePath, `${statePath}.lock`].filter(Boolean)
    });
    let jobs = await prepareJobs();

    if (f['create-missing-tags'] && !f['dry-run'] && missingTags.length) {
      for (const { datasetId, tag, tagType } of missingTags) {
        try {
          await createCollectionTag(datasetId, tag, tagType);
          createdTags.push({ datasetId, tag, tagType });
        } catch (error) {
          // A concurrent run may have created the same tag; reloading decides whether it is safe to continue.
          const refreshed = await listCollectionTags(datasetId);
          const existing = refreshed.find(definition => definition.tag === tag);
          if (!existing) throw new Error(`自动创建标签「${tag}」失败：${error.message}`);
        }
      }
      for (const datasetId of datasetIds) {
        const definitions = await listCollectionTags(datasetId);
        schemas.set(datasetId, new Map(definitions.map(definition => [definition.tag, definition])));
      }
      jobs = await prepareJobs();
    }
    const result = await executeTaggedImport({
      jobs,
      statePath,
      lockPath: path.join(root, '.fastgpt-import.lock'),
      identity,
      dryRun: !!f['dry-run'],
      retryUncertainPath: f['retry-uncertain'] ? String(f['retry-uncertain']).replaceAll('\\', '/') : undefined,
      api: {
        upload: async job => client.upload('/api/core/dataset/collection/create/localFile', {
          fields: { data: JSON.stringify({
            datasetId: job.datasetId,
            parentId: null,
            trainingType: 'chunk',
            chunkTriggerType: 'forceChunk',
            chunkSettingMode: 'custom',
            chunkSplitMode: 'size',
            chunkSize: 2000,
            indexSize: 2000,
            customPdfParse: true,
            autoIndexes: true,
            imageIndex: true,
            dataEnhanceCollectionName: true,
            indexPrefixTitle: true
          }) },
          file: { name: path.basename(job.fullPath), buffer: job.buffer }
        }),
        setTags: ({ datasetId, collectionId, tags }) => client.post('/api/proApi/core/dataset/tag/batchSetCollectionTags', {
          datasetId,
          collectionIds: [collectionId],
          mode: 'add',
          tags: tags.map(({ tagId, value }) => ({ tagId, value }))
        }),
        getTags: async collectionId => {
          const detail = await client.get(`/api/core/dataset/collection/detail?id=${encodeURIComponent(collectionId)}`);
          return (detail?.collection || detail)?.tags || [];
        }
      }
    });
    out({ ...result, ...(f['create-missing-tags'] ? { missingTags, createdTags } : {}) });
    if (!result.ok) process.exitCode = 1;
  },

  /**
   * QA 模式：导入问答对
   * 用法: ds add-qa <datasetId> --file qa.json [--name FAQ]
   *       ds add-qa <datasetId> --q "问题" --a "答案"
   *       ds add-qa <datasetId> --file qa.json --collectionId <已有集合>
   */
  async 'ds add-qa'(args, f) {
    const datasetId = f.datasetId || args[0];
    if (!datasetId) fail('用法: ds add-qa <datasetId> --file qa.json | --q "问" --a "答"');

    // 构造问答对
    let pairs = [];
    if (f.file) {
      const raw = JSON.parse(fs.readFileSync(f.file, 'utf8'));
      pairs = Array.isArray(raw) ? raw : (raw.data || raw.list || []);
    } else if (f.q && f.a !== undefined) {
      pairs = [{ q: f.q, a: f.a }];
    } else {
      fail('需要 --file qa.json 或 --q/--a');
    }
    if (!pairs.length) fail('问答对为空');
    for (const [i, p] of pairs.entries()) {
      if (typeof p.q !== 'string' || !p.q) fail(`第 ${i + 1} 条缺少 q`);
    }

    // 集合：指定或新建 QA 集合
    let collectionId = f.collectionId;
    if (!collectionId) {
      collectionId = await client.post('/api/core/dataset/collection/create', {
        datasetId, name: f.name || `FAQ-${Date.now()}`, type: 'virtual', trainingType: 'qa'
      });
      if (collectionId && typeof collectionId === 'object') collectionId = collectionId.collectionId;
    }

    // 逐条插入（接口不支持批量）
    const inserted = [];
    const failed = [];
    for (const [i, p] of pairs.entries()) {
      try {
        const d = await client.post('/api/core/dataset/data/insertData', {
          collectionId, q: p.q, a: p.a ?? ''
        });
        inserted.push({ q: p.q, dataIds: d?.dataIds });
      } catch (e) {
        failed.push({ q: p.q, error: e.message });
      }
      if ((i + 1) % 10 === 0) console.error(`  已插入 ${i + 1}/${pairs.length}`);
    }

    out({
      ok: failed.length === 0, collectionId,
      total: pairs.length, inserted: inserted.length, failed: failed.length,
      failures: failed.slice(0, 5)
    });
  },

  /** 检索测试：验证知识库能不能召回 */
  async 'ds search'(args, f) {
    const datasetId = f.datasetId || args[0];
    const text = f.text || args[1];
    if (!datasetId || !text) fail('用法: ds search <datasetId> "查询词" [--limit 3] [--similarity 0.2]');
    const d = await client.post('/api/core/dataset/searchTest', {
      datasetId, text,
      limit: Number(f.limit) || 3,
      similarity: Number(f.similarity) || 0.2,
      searchMode: f.mode || 'embedding'
    });
    const total = (d.list || []).length;
    out(withNotice({
      ok: true, duration: d.duration, total,
      list: (d.list || []).map(x => ({
        // score 是数组 [{type,value,index}]，取最高分
        score: Math.max(...(Array.isArray(x.score) ? x.score.map(v => v.value ?? v) : [x.score ?? 0])),
        source: x.sourceName, chunkIndex: x.chunkIndex,
        text: (x.q || '').slice(0, 120)
      }))
    }, total === 0 ? Notice.emptySearch(datasetId) : null));
  },

  /** 删除文档 */
  async 'ds del'(args, f) {
    const collectionId = f.id || args[0];
    if (!collectionId) fail('用法: ds del <collectionId>');
    const ids = String(collectionId).split(',');
    await client.post('/api/core/dataset/collection/delete', { collectionIds: ids });
    out({ ok: true, deleted: ids });
  },

  /** 删除知识库 */
  async 'ds delete'(args, f) {
    const datasetId = f.id || args[0];
    if (!datasetId) fail('用法: ds delete <datasetId>');
    await client.del(`/api/core/dataset/delete?id=${datasetId}`);
    out({ ok: true, deleted: datasetId });
  },

  /** 文档级权限开关（开启后才能用 perm collection） */
  async 'ds perm'(args, f) {
    const datasetId = f.datasetId || args[0];
    const action = f.action || args[1];
    if (!datasetId || !['on', 'off'].includes(action)) fail('用法: ds perm <datasetId> on|off');
    await client.post(`/api/core/dataset/${action === 'on' ? 'enableCollectionPermission' : 'disableCollectionPermission'}`, { datasetId });
    out({ ok: true, datasetId, collectionPermission: action });
  },

  // ===== 权限 =====
  async 'perm dataset'(args, f) {
    const id = f.id || args[0];
    if (f.set) {
      const [tmbId, perm] = String(f.set).split(':');
      if (!tmbId || perm === undefined) fail('--set 格式: tmbId:权限（1管理 2写 4读，相加）');
      const r = await updateCollaborators({
        ...RESOURCES.dataset, id, tmbId, permission: Number(perm)
      });
      out({ ok: true, datasetId: id, tmbId, permission: Number(perm), total: r.count });
    } else {
      const d = await client.get(`/api/proApi/core/dataset/collaborator/list?datasetId=${id}`);
      out((d.clbs || []).map(c => ({ tmbId: c.tmbId, name: c.name, permission: c.permission?.permission,
        read: c.permission?.hasReadPer, write: c.permission?.hasWritePer, manage: c.permission?.hasManagePer,
        isOwner: c.permission?.isOwner })));
    }
  },

  async 'perm collection'(args, f) {
    const id = f.id || args[0];
    if (f.set) {
      const [tmbId, perm] = String(f.set).split(':');
      const r = await updateCollaborators({
        ...RESOURCES.collection, id, tmbId, permission: Number(perm)
      });
      out({ ok: true, collectionId: id, tmbId, permission: Number(perm), total: r.count });
    } else {
      const d = await client.get(`/api/proApi/core/dataset/collection/collaborator/list?collectionId=${id}`);
      out((d.clbs || []).map(c => ({ tmbId: c.tmbId, name: c.name, permission: c.permission?.permission,
        read: c.permission?.hasReadPer, write: c.permission?.hasWritePer, manage: c.permission?.hasManagePer,
        isOwner: c.permission?.isOwner })));
    }
  },

  async 'perm app'(args, f) {
    const id = f.id || args[0];
    if (!id) fail('用法: perm app <appId> [--set tmbId:权限]');
    if (f.set) {
      const [tmbId, perm] = String(f.set).split(':');
      if (!tmbId || perm === undefined) fail('--set 格式: tmbId:权限（权限 1管理 2写 4读，相加）');
      const r = await updateCollaborators({
        ...RESOURCES.app, id, tmbId, permission: Number(perm)
      });
      out({ ok: true, appId: id, tmbId, permission: Number(perm), total: r.count });
      return;
    }
    if (f.del) {
      await client.del(`/api/proApi/core/app/collaborator/delete?appId=${id}&tmbId=${f.del}`);
      out({ ok: true, appId: id, removed: f.del });
      return;
    }
    const d = await client.get(`/api/proApi/core/app/collaborator/list?appId=${id}`);
    out((d.clbs || []).map(c => ({
      tmbId: c.tmbId, name: c.name,
      permission: c.permission?.permission,
      read: c.permission?.hasReadPer, write: c.permission?.hasWritePer, manage: c.permission?.hasManagePer,
      isOwner: c.permission?.isOwner
    })));
  },

  async 'perm member'(args, f) {
    // 写操作
    if (f.del) {
      await client.del(`/api/proApi/support/user/team/member/delete?tmbId=${f.del}`);
      out({ ok: true, removed: f.del });
      return;
    }
    if (f.restore) {
      await client.post('/api/proApi/support/user/team/member/restore', { tmbId: f.restore });
      out({ ok: true, restored: f.restore });
      return;
    }
    if (f.rename) {
      const [tmbId, ...rest] = String(f.rename).split(':');
      await client.put('/api/proApi/support/user/team/member/updateNameByManager', {
        tmbId, name: rest.join(':')
      });
      out({ ok: true, tmbId, name: rest.join(':') });
      return;
    }
    if (f.count) {
      const d = await client.get('/api/proApi/support/user/team/member/count');
      out(d);
      return;
    }
    const d = await client.post('/api/proApi/support/user/team/member/list', {
      teamId: null, searchKey: f.search || '', pageNum: 1, pageSize: Number(f.limit) || 100
    });
    out({
      total: d.total,
      list: (d.list || []).map(m => ({
        tmbId: m.tmbId, userId: m.userId, name: m.memberName, role: m.role, status: m.status
      }))
    });
  },

  /** 团队级协作者权限（整个团队能做什么，不是某个资源的） */
  async 'perm team'(args, f) {
    if (f.set) {
      const [tmbId, perm] = String(f.set).split(':');
      await client.put('/api/proApi/support/user/team/collaborator/updateOne', {
        tmbId, permission: Number(perm)
      });
      out({ ok: true, tmbId, permission: Number(perm) });
      return;
    }
    if (f.del) {
      await client.del(`/api/proApi/support/user/team/collaborator/delete?tmbId=${f.del}`);
      out({ ok: true, removed: f.del });
      return;
    }
    const d = await client.get('/api/proApi/support/user/team/collaborator/list');
    out((d.clbs || []).map(c => ({
      tmbId: c.tmbId, name: c.name, permission: c.permission?.permission,
      read: c.permission?.hasReadPer, write: c.permission?.hasWritePer, manage: c.permission?.hasManagePer,
      isOwner: c.permission?.isOwner
    })));
  },

  /** 邀请链接：团队成员只能通过邀请加入，没有直接 add 接口 */
  async 'perm invite'(args, f) {
    if (f.create) {
      const d = await client.post('/api/proApi/support/user/team/invitationLink/create', {
        description: f.desc || 'cli-created',
        expires: f.expires || '7d',       // 30m | 7d | 1y
        usedTimesLimit: Number(f.limit ?? -1)   // 1 = 一次, -1 = 无限
      });
      out({ ok: true, linkId: d, url: `${client.base}/account/invite?linkId=${d}` });
      return;
    }
    if (f.forbid) {
      await client.put('/api/proApi/support/user/team/invitationLink/forbid', { linkId: f.forbid });
      out({ ok: true, forbidden: f.forbid });
      return;
    }
    const list = await client.get('/api/proApi/support/user/team/invitationLink/list');
    out((list || []).map(x => ({
      linkId: x.linkId, description: x.description, expires: x.expires,
      usedTimesLimit: x.usedTimesLimit, forbidden: x.forbidden,
      used: (x.members || []).length, members: x.members
    })));
  },

  // ===== 运行调试 =====
  async 'chat run'(args, f) {
    // --variables 支持 JSON 字符串或 @file
    function parseVarsArg(v) {
      const raw = String(v).startsWith('@') ? fs.readFileSync(String(v).slice(1), 'utf8') : String(v);
      try { return JSON.parse(raw); } catch (e) {
        fail(`--variables 不是合法 JSON：${e.message}`, {
          hint: '示例：fastgpt chat run <appId> -q "..." --variables \'{"userGroups":"张三"}\''
        });
      }
    }
    const appId = f.appId || args[0];
    const q = f.q || f.question;
    if (!appId || !q) fail('需要 --appId 和 -q "问题"');

    // --file：OpenAPI 不接受文件上传，只收公网 URL（官方文档：「目前不支持上传文件」）。
    // content 可以是数组，元素分文本 / 图片 / 文件三类。
    const urls = String(f.file || f.files || '').split(',').map(s => s.trim()).filter(Boolean);
    const notUrl = urls.filter(u => !/^https?:\/\//i.test(u));
    if (notUrl.length) {
      fail(`--file 只接受公网可访问的 URL，收到本地路径：${notUrl.join(', ')}`, {
        subtype: 'file_url_required',
        hint: 'OpenAPI 不支持直接上传文件。先把文件传到 OSS/对象存储拿 URL；如果是想让工作流解析文档，也可以先 ds add-file 建进知识库',
        nextCommand: `fastgpt ds add-file <datasetId> ${notUrl[0]}`
      });
    }
    const IMG_EXT = /\.(png|jpe?g|gif|webp|bmp)(\?|#|$)/i;
    const content = urls.length
      ? [
          { type: 'text', text: q },
          ...urls.map(url => IMG_EXT.test(url)
            ? { type: 'image_url', image_url: { url } }
            : { type: 'file_url', name: decodeURIComponent(url.split('?')[0].split('/').pop() || 'file'), url })
        ]
      : q;

    const keyInfo = readApiKey(f.key);
    if (!keyInfo.key) {
      failCli('apikey_missing', {
        message: `没有 API Key（${apiKeyPath()}）`,
        details: { path: apiKeyPath(), account: ACCOUNT.name || '(默认)', reason: keyInfo.reason },
      });
    }
    const key = keyInfo.key;
    const res = await fetch(`${client.base}/api/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify({
        appId, chatId: f.chatId || `cli-${Date.now()}`, stream: true, detail: !!f.detail,
        // 全局变量入参：OpenAPI 支持但此前没暴露，导致权限类工作流（userGroups 等）无法测试
        ...(f.variables ? { variables: parseVarsArg(f.variables) } : {}),
        messages: [{ role: 'user', content }]
      })
    });
    if (!res.ok) {
      let body = '';
      try { body = await res.text(); } catch {}
      let detail = {};
      try { detail = JSON.parse(body); } catch {}
      const msg = detail?.message || body.slice(0, 200);
      if (/not.publish|未发布|no.*version|版本不存在/i.test(msg) || res.status === 404) {
        const e = cliError('app_not_published');
        out({ ...e.toEnvelope(), details: { appId, status: res.status, response: msg } });
        process.exit(exitCodeFor(e));
      }
      fail(`对话接口返回 ${res.status}: ${msg}`);
    }
    const text = await res.text();
    // 解析 SSE
    // detail=true 时服务端会推 flowNodeStatus（含 runningTime / nodeResponse）和 flowResponses，
    // 之前只取了 answer，节点轨迹里看不到引用数和耗时 —— 验证权限/召回完全瞎猜。
    let answer = '', trace = [];
    const nodes = [];
    const nodeMap = new Map();
    const upsert = (id, patch) => {
      const k = id || patch.moduleName || patch.name || `n${nodeMap.size}`;
      const cur = nodeMap.get(k) || { nodeId: k };
      nodeMap.set(k, { ...cur, ...patch });
    };
    for (const block of text.split('\n\n')) {
      const m = /^event: (\w+)\ndata: (.+)$/m.exec(block);
      if (!m) continue;
      const [, ev, data] = m;
      if (process.env.FASTGPT_DEBUG_SSE) {
        const lim = ev === 'flowResponses' ? 6000 : 300;
        process.stderr.write(`[sse] ${ev} ${data.slice(0, lim)}\n`);
      }
      try {
        const j = JSON.parse(data);
        if (ev === 'flowNodeStatus') {
          trace.push(`${j.status}:${j.name || j.moduleName}`);
          const ql = j.nodeResponse?.quoteList || j.quoteList;
          upsert(j.nodeId, {
            moduleName: j.moduleName || j.name,
            status: j.status,
            runningTime: j.runningTime,
            totalPoints: j.totalPoints,
            error: j.error || j.nodeResponse?.error,
            quotes: Array.isArray(ql) ? ql.length : undefined,
            // 引用来源文件名：只看数量判断不了「召回对不对 / 有没有越权」，必须给出命中了哪几篇
            sources: summarizeQuoteSources(ql),
            // 搜索节点关键输出：实际拼接进 prompt 的引用条数
            quoteTextLen: j.nodeResponse?.quoteQA != null ? String(j.nodeResponse.quoteQA).length : undefined
          });
        }
        // flowResponses：整包节点结果（含 quoteList），取引用数最可靠
        if (ev === 'flowResponses' && Array.isArray(j)) {
          for (const n of j) {
            upsert(n.nodeId, {
              moduleName: n.moduleName,
              runningTime: n.runningTime,
              error: n.error,
              quotes: Array.isArray(n.quoteList) ? n.quoteList.length : undefined,
              sources: summarizeQuoteSources(n.quoteList)
            });
          }
        }
        if (ev === 'answer' || ev === 'fastAnswer') {
          answer += j.choices?.[0]?.delta?.content || '';
        }
      } catch {}
    }
    const nodeList = [...nodeMap.values()];
    out(withNotice(
      {
        ok: true,
        trace,
        // 节点级明细：耗时 / 引用数 / 报错，验证召回与权限靠这个
        ...(nodeList.length ? { nodes: nodeList } : {}),
        answer
      },
      !answer ? Notice.emptyAnswer(appId) : null
    ));
  },

  // ===== 对话日志（读，不是跑）=====
  //
  // 为什么需要：以前只有 chat run（自己跑一次），看不到「别人/线上跑过什么」——
  // 排查线上问题时只能去 Web 点「对话日志」，agent 完全够不着。
  // 三个接口分工（FastGPT 4.17/4.18）：
  //   POST /api/core/app/logs/list            → 应用下所有会话（不需要 chatId）
  //   POST /api/core/chat/record/getRecords_v2 → 某个会话的消息（需要 chatId）
  //   GET  /api/core/chat/record/getResData    → 单条 AI 回复的节点轨迹（chatId + dataId）
  // 注意 body 传的是 appId（服务端 transformChatAuthTargetInput 只认 appId/skillId，
  // 传 sourceId 会被丢掉并报 appUnExist）；分页走 query 的 pageSize/offset。

  /** 应用对话日志列表：谁在什么时候跑了多少次、有没有报错、花了多少积分 */
  async 'chat logs'(args, f) {
    const appId = f.appId || args[0];
    if (!appId) fail('用法: chat logs <appId> [--days 7] [--size 20] [--page 1] [--search 词] [--error] [--source api,online]');
    const days = Number(f.days ?? 7);
    const size = Math.min(Number(f.size ?? 20), 100);
    const page = Math.max(Number(f.page ?? 1), 1);
    const dateStart = f.from || new Date(Date.now() - days * 86400_000).toISOString();
    const dateEnd = f.to || new Date().toISOString();

    const body = {
      appId, dateStart, dateEnd,
      ...(f.search ? { chatSearch: String(f.search) } : {}),
      ...(f.error ? { errorFilter: 'has_error' } : {}),
      ...(f.feedback ? { feedbackType: f.feedback } : {}),
      ...(f.source ? { sources: String(f.source).split(',').map(x => x.trim()).filter(Boolean) } : {}),
    };
    const prog = createProgress('chat logs', { enabled: f.quiet ? false : undefined });
    const r = await client.post(`/api/core/app/logs/list?pageSize=${size}&offset=${(page - 1) * size}`, body);
    const list = (r.list || []).map(x => ({
      chatId: x.chatId,
      title: x.title,
      source: x.source || x.sourceName,
      messageCount: x.messageCount,
      errorCount: x.errorCount,
      totalPoints: x.totalPoints,
      avgResponseTime: x.averageResponseTime,
      createTime: x.createTime,
      versionName: x.versionName,
      member: x.sourceMember?.name || x.authMember?.name || null,
      ...(x.userBadFeedbackCount ? { badFeedback: x.userBadFeedbackCount } : {}),
    }));
    const result = {
      ok: true, appId, total: r.total, page, size, range: { dateStart, dateEnd }, list,
      ...(list.length ? { next: `看某个会话的消息：fastgpt chat records ${appId} ${list[0].chatId}` } : { hint: '这段时间没有日志，可放宽 --days 或去掉筛选' }),
    };

    // --trace：自动拉「有报错 / 有点踩」的会话，把失败节点归并出来。
    // 以前定位线上报错要 records + trace 手工走一遍，agent 不知道从哪条开始。
    if (f.trace) {
      const limit = Number(f['trace-limit'] ?? 5);
      const targets = pickLogsToTrace(list, { limit });
      const failures = [];
      const byNodeMap = new Map();
      let scanned = 0;
      for (const t of targets) {
        scanned++;
        prog(`拉轨迹 ${scanned}/${targets.length}`, `${t.chatId}（err=${t.errorCount || 0}${t.badFeedback ? ` 踩=${t.badFeedback}` : ''}）`);
        try {
          const rec = await client.post('/api/core/chat/record/getRecords_v2?pageSize=50&offset=0', { appId, chatId: t.chatId });
          const resDataById = {};
          for (const it of rec.list || []) {
            if (it.obj !== 'AI' || !it.dataId) continue;
            try {
              resDataById[it.dataId] = await client.get(`/api/core/chat/record/getResData?appId=${appId}&chatId=${t.chatId}&dataId=${it.dataId}`);
            } catch { resDataById[it.dataId] = []; }
          }
          const got = extractFailures({ records: rec.list || [], resDataById });
          for (const f2 of got.failures) failures.push({ chatId: t.chatId, title: t.title, ...f2 });
          for (const n of got.byNode) {
            const cur = byNodeMap.get(n.nodeId) || { ...n, count: 0 };
            cur.count += n.count;
            byNodeMap.set(n.nodeId, cur);
          }
        } catch (e) {
          failures.push({ chatId: t.chatId, title: t.title, error: `拉轨迹失败：${e.message}` });
        }
      }
      result.trace = {
        scanned: targets.length,
        candidates: list.filter(x => (x.errorCount || 0) > 0 || (x.badFeedback || 0) > 0).length,
        failures,
        byNode: [...byNodeMap.values()].sort((a, b) => b.count - a.count),
        ...(targets.length === 0
          ? { hint: '这段时间没有报错/被踩的会话（--trace 只自动挑这两类）；要看某个具体会话：fastgpt chat trace <appId> <chatId> <dataId>' }
          : {}),
      };
    }

    out(result);
  },

  /** 某个会话的消息列表（用户问 + AI 回复） */
  async 'chat records'(args, f) {
    const appId = f.appId || args[0];
    const chatId = f.chatId || f['chat-id'] || args[1];
    if (!appId || !chatId) fail('用法: chat records <appId> <chatId> [--size 20] [--page 1]');
    const size = Math.min(Number(f.size ?? 20), 100);
    const page = Math.max(Number(f.page ?? 1), 1);
    const r = await client.post(`/api/core/chat/record/getRecords_v2?pageSize=${size}&offset=${(page - 1) * size}`, { appId, chatId });
    const textOf = v => {
      if (Array.isArray(v)) return v.map(x => x?.text?.content).filter(Boolean).join('\n');
      return typeof v === 'string' ? v : '';
    };
    const list = (r.list || []).map(x => ({
      role: x.obj,                     // Human / AI
      dataId: x.dataId,
      time: x.time,
      chars: textOf(x.value).length,
      text: textOf(x.value).slice(0, Number(f.width ?? 200)),
      ...(x.errorMsg ? { error: x.errorMsg } : {}),
    }));
    out({
      ok: true, appId, chatId, total: r.total, page, size, list,
      ...(list.some(x => x.role === 'AI' && x.dataId)
        ? { next: `看某条回复的节点轨迹：fastgpt chat trace ${appId} ${chatId} ${(list.find(x => x.role === 'AI') || {}).dataId}` }
        : {}),
    });
  },

  /** 单条 AI 回复的节点级轨迹（这就是「工作流消息日志」） */
  async 'chat trace'(args, f) {
    const appId = f.appId || args[0];
    const chatId = f.chatId || f['chat-id'] || args[1];
    const dataId = f.dataId || f['data-id'] || args[2];
    if (!appId || !chatId || !dataId) fail('用法: chat trace <appId> <chatId> <dataId> [--verbose]');
    const res = await client.get(`/api/core/chat/record/getResData?appId=${appId}&chatId=${chatId}&dataId=${dataId}`);

    // 节点精简视图。注意 childrenResponses —— 工具调用（tools/agent）的内部节点
    // 全在这层扁平数组里（toolParams / ifElse / httpRequest / datasetSearch…），
    // 以前完全没输出，等于看不到工具内部到底跑了什么。
    const simplifyNode = n => ({
      nodeId: n.nodeId,
      name: n.moduleName || n.nodeId,
      type: n.moduleType,
      runningTime: n.runningTime,
      ...(n.error ? { error: String(n.error).slice(0, 200) } : {}),
      ...(n.total !== undefined ? { total: n.total } : {}),
      ...(Array.isArray(n.quoteList) ? { quotes: n.quoteList.length, sources: summarizeQuoteSources(n.quoteList) } : {}),
      // 工具内部最关键的两样：AI 生成的参数值、模型收尾原因
      ...(n.toolParamsResult ? { toolParamsResult: n.toolParamsResult } : {}),
      ...(n.answerText ? { answerText: String(n.answerText).slice(0, 160) } : {}),
      ...(n.finishReason ? { finishReason: n.finishReason } : {}),
    });

    const rows = (res || []).map(n => {
      const row = simplifyNode(n);
      const kids = Array.isArray(n.childrenResponses) ? n.childrenResponses : null;
      if (kids && kids.length) {
        row.childrenCount = kids.length;
        // 默认只留有意义的子节点（有耗时 / 有错 / 带了 toolParamsResult），
        // 工具循环常产生几十个 0ms 的 ifElse/toolParams，全列出来反而看不清。
        const meaningful = f['all-children'] || f.verbose
          ? kids
          : kids.filter(c => (c.runningTime || 0) >= 0.1 || c.error || c.toolParamsResult || Array.isArray(c.quoteList));
        row.children = meaningful.map(simplifyNode);
        if (meaningful.length < kids.length) row.childrenFiltered = `${kids.length} → ${meaningful.length}（--all-children 看全部）`;
      }
      if (f.verbose) row.response = n;
      return row;
    });
    // 最慢节点要把工具内部子节点也算进去，否则只会看到「工具调用 6.61s」这种粗粒度
    const allRows = rows.flatMap(r => [r, ...(r.children || [])]);
    const slowest = [...allRows]
      .filter(r => typeof r.runningTime === 'number')
      .sort((a, b) => b.runningTime - a.runningTime)[0];
    out({
      ok: true, appId, chatId, dataId, nodeCount: rows.length,
      totalRunningTime: rows.reduce((s, r) => s + (r.runningTime || 0), 0),
      ...(slowest ? { slowest: { node: slowest.nodeId, name: slowest.name, type: slowest.type, runningTime: slowest.runningTime } } : {}),
      nodes: rows,
    });
  },

  /**
   * 查看当前 apikey：从哪读的、属于哪个账号/实例、文件权限。
   * 为什么需要：apikey 缺失/用错实例时，症状是「HTTP 200 + 空回答」，
   * 错误提示根本指不到 key 上。有这条命令就能一眼自证。
   */
  async 'apikey show'() {
    const info = readApiKey();
    const p = info.path || apiKeyPath();
    let mode = null;
    try { mode = (fs.statSync(p).mode & 0o777).toString(8); } catch { /* 文件不存在 */ }
    out({
      ok: !!info.key,
      account: ACCOUNT.name || '(默认目录)',
      base: getBase() || null,
      keyPath: p,
      exists: fs.existsSync(p),
      source: info.source || 'none',       // account | flag | env | legacy-cwd
      ...(info.key
        ? { prefix: `${info.key.slice(0, 12)}…`, length: info.key.length, mode }
        : { hint: `当前账号没有 apikey：fastgpt apikey create --name cli（会写到 ${p}）` }),
      ...(info.source === 'legacy-cwd' ? { warn: '用的是当前目录下的旧 key，它属于哪个实例无从判断 —— 建议改成账号目录里的 key' } : {}),
      ...(info.source === 'env' ? { note: '来自环境变量 FASTGPT_APP_KEY，优先级高于账号目录' } : {}),
    });
  },

  async 'apikey create'(args, f) {
    const key = await client.post('/api/support/openapi/create', { name: f.name || `cli-${Date.now()}` });
    // 写到当前账号的 HOME（~/.fastgpt 或 accounts/<name>），而不是当前工作目录。
    // 之前写 './.fastgpt/apikey' 导致：换目录就找不到、多账号串区、chat run 读不到。
    fs.mkdirSync(HOME, { recursive: true, mode: 0o700 });
    const keyPath = path.join(HOME, 'apikey');
    fs.writeFileSync(keyPath, key, { mode: 0o600 });
    out({
      ok: true,
      apiKey: key,
      savedTo: keyPath,
      note: '这张 key 已写入当前账号目录，chat run / wf verify 会自动读它；其他账号需各自创建',
    });
  },

  /**
   * help 支持三级：无参 → 全局；group → 该组命令；完整命令 → flags/示例/输出判据。
   * agent 的第一反应是 `xxx --help`，所以这一层必须能用。
   */
  async help(args = [], f = {}) {
    // --brief 由分发层的 flags 传进来（parseArgs 会把它从 pos 里摘走）
    const brief = f.brief === true || (args || []).includes('--brief');
    const target = (args || []).filter(a => a !== 'help' && !a.startsWith('--')).join(' ');

    // --brief：只给意图路由（agent 高频调用 help 时省 token）
    if (brief && !target) {
      out({
        intents: INTENT_ROUTES.map(({ intent, cmd }) => ({ intent, cmd })),
        rule: RULE_NO_SOURCE,
        detail: 'fastgpt help <group|命令|关键词>；说明：fastgpt help wf build',
      });
      return;
    }

    // 完整命令（wf build）或组内命令（wf）
    const docKey = Object.keys(COMMAND_DOC).find(k => k === target);
    if (docKey) {
      const d = COMMAND_DOC[docKey];
      out({ usage: d.usage, about: d.about, flags: d.flags, output: d.output, examples: d.examples });
      return;
    }
    // group：列出该组所有命令的 usage + about
    const group = target.split(' ')[0];
    const inGroup = Object.entries(COMMAND_DOC).filter(([k]) => k === group || k.startsWith(group + ' '));
    if (inGroup.length) {
      out({
        group,
        commands: inGroup.map(([k, d]) => ({ command: k, usage: d.usage, about: d.about })),
        next: `看某一条的细节：fastgpt help ${inGroup[0][0]}`
      });
      return;
    }

    // 意图关键词匹配：agent 常写 `fastgpt help 标签过滤` / `help 读线上工作流`
    if (target) {
      const kw = target.toLowerCase();
      const hits = INTENT_ROUTES.filter(r =>
        r.intent.toLowerCase().includes(kw) || r.keys.some(k => k.toLowerCase().includes(kw) || kw.includes(k.toLowerCase())));
      if (hits.length) {
        out({
          matched: target,
          routes: hits.map(({ intent, cmd, note, keys }) => ({ intent, cmd, note, keywords: keys })),
          next: hits.length === 1 ? `直接跑：${hits[0].cmd}` : '挑一条执行；不确定就先 fastgpt start',
        });
        return;
      }
    }


    out({
      // ★ 意图路由放在最前：实测 agent 不会读完 help，但一定会读最前面几个字段。
      //   以前 help 第一个字段是原则，等于把最该被看到的东西埋了。
      intents: INTENT_ROUTES.map(({ intent, cmd, note }) => ({ intent, cmd, note })),
      rule: RULE_NO_SOURCE,
      principle: PRINCIPLE,
      usage: 'fastgpt <group> <cmd> [args] [flags]',
      groups: {
        init: ['首次使用运行：fastgpt init（配置地址 + 登录）'],
        start: ['根据当前环境与目录状态，告诉你下一步该敲哪一条命令'],
        doctor: ['环境自检：检查地址/登录/模型/知识库是否就绪'],
        context: ['本实例支持哪些节点、哪些没有构造器（只能 node.raw 手拼）', 'context --brief  只给数量 + 缺构造器清单', 'context --node <ctor>  单构造器参数表'],
        schema: [
          '输出 DSL 能力清单：节点类型 / 必填字段 / 最小示例（给 agent 用，不用读源码）',
          'schema <节点类型>  只看该节点（如 schema code / schema ifElse）；不接受命令名、不接受 app.create',
          '  └ code 节点还带 outputsContract：type / valueType 的完整枚举，写错会被 lint 和服务端双重拦'
        ],
        info: ['环境快照（人类可读）：用户/团队/配额/资源/能力', 'info --deep  含工作流与知识库明细', 'info --json  输出结构化数据（给 agent）'],
        auth: ['login [--user --pass]（无参数进入交互引导）', 'scan [--no-wait]（打开浏览器扫码）', 'scan --wait --session-id <id>（第二轮确认）', 'whoami', 'logout'],
        model: ['list [--type llm]', 'id [--refresh]  （从已有应用提取 modelId，带账号级缓存）', 'clear-cache  （清掉本账号的 modelId 缓存，下次命令强制重扫）'],
        app: ['list', 'create --name --type [--folder <folderAppId>]', 'detail <appId>', 'share create --appId --name --type share|iframe|apikey', 'share list --appId', 'share delete <_id>'],
        wf: [
          'build <dsl.json|原生导出.json> [--dry-run]   需要登录；构建前自动规范化（含 canEdit 常量内联）',
          'lint <file> [--fix out.json] [--inline-consts]  离线：语法 + 渲染契约检查',
          'validate <json>                同 lint（别名）',
          'update <appId> <file>          更新已有应用（写草稿+发布新版本，绝不新建）',
          'check <file>                   只校验不落库（= build --dry-run）：结构+契约+ID 真实性',
          'verify <file> [--appId] [--ui-cmd]  一条龙：lint→校验→部署→diff→运行时→(UI)，默认影子应用跑完即删',
          'diff <appId> <file>            提交 vs 落库分类对比：服务端 migration 改了/丢了什么',
          'check-run <appId> [-q] [--variables] [--verbose]  运行时体检：抓未替换变量',
          'versions <appId>               草稿 / version/latest / 各版本指纹对比',
          'ruleset [--calibrate]           目标实例版本 vs 内置规则集校准版本',
          'get <appId> [--out f]',
          'publish <appId>'
        ],
        clean: ['clean [--confirm]  清理验证留下的空应用/影子应用'],
        find: ['find <关键词> [--type plugin|toolSet|advanced] [--limit 30]  跨目录搜应用/工具（list 只看根目录）'],
        tool: ['new --name <名字> [--params a,b,c] [--code body.js] [--deploy]  生成工具骨架（pluginInput→code→pluginOutput）'],
        agent: ['list', 'create --name --type', 'new --name <名字> --tools <appId,appId> [--prompt "@p.txt"] [--deploy]  从工具生成 agent'],
        ds: [
          'list [--search 词]',
          'detail <datasetId>                          完整配置（模型/分块/网站/第三方/autoSync）',
          'create --name N [--type 类型] [--parent-id P] [--intro I] [--avatar A]',
          '  └ 类型: folder | dataset(默认) | websiteDataset | apiDataset | feishu | yuque | dingtalk | externalFile',
          '  └ 网站库: --website-url URL --website-selector CSS',
          '  └ 第三方: --api-base URL --api-token T | --yuque-user U --yuque-token T',
          '            --feishu-app-id A --feishu-secret S --feishu-folder F',
          '            --dd-app-key K --dd-app-secret S --dd-user-id U  （给了就自动推 type）',
          '  └ 模型: --vector-model-id / --agent-model-id / --vlm-model-id',
          '  └ 分块: --chunk-size N --index-size N --chunk-splitter S --split-mode M --setting-mode M',
          '            --training-type chunk|qa --auto-indexes on|off --image-index on|off',
          '  └ 其它: --auto-sync on|off',
          'update <datasetId> [--name --intro --avatar --agent-model-id --website-url ...]  同上参数',
          'delete <datasetId>', 'perm <datasetId> on|off   # 开/关文档级权限',
          'permission <datasetId>                     查自己的读写/管理权限',
          '',
          '— 集合（文档）—',
          'collections <datasetId> [--parent-id 目录] [--type apiFile|folder] [--size N] [--search 词]',
          'add-file <id> <file>                       单文件上传（pdf/docx/xlsx/md…）',
          'add-batch <id> <路径...> [--ext pdf,md] [--concurrency 3]   批量递归上传',
          'import-tagged <目录> --manifest tags.xlsx|csv|json [--dataset-id ID | --routes routes.json] [--dry-run]  单库简化或分库导入并写标签',
          'add-text <id> --name 标题 --text 内容',
          'add-link <id> <url> [--selector CSS]       网页链接集合',
          'add-images <id> <图1> [图2...] [--name N]   图片集合（多模态）',
          'add-backup <id> <file.csv|xlsx> [--mode backup|template]   CSV/Excel 表格导入',
          'add-qa <id> --file qa.json [--q --a]        QA 问答对',
          'data <collectionId>                        看切分后的数据块',
          'training <collectionId>                    训练进度（done=true 才可检索）',
          'retrain <collectionId>                     重训（会生成新 collectionId）',
          'sync <collectionId>                        单集合重拉正文（网页/第三方库）',
          'del <collectionId>                         删集合',
          'search <datasetId> "查询词"                 检索召回测试',
          '',
          '— 集合（文档）标签（商业版 v4.17.1+）—',
          'collections <datasetId> [--tag 文档分类=合同审核]   输出已含 tags 字段；--tag 按标签筛当前页',
          'tag list <datasetId>                          列全部标签维度',
          'tag check <datasetId> --filter \'<json>\'        校验标签过滤条件（tagType/op/valueMode 写错会静默失效）',
          'tag check --file wf.json                      扫文件里所有 datasetSearch 节点',
          'tag create <datasetId> --tag 名 [--type string|number|datetime|array]',
          'tag set <datasetId> <collectionId> --tag 名 --value 值   打标（或 --pairs "A=B,C=D"）',
          'tag batch <datasetId> --ids a,b --mode add|remove --tag 名 [--value 值] [--append]',
          '',
          '— 第三方知识库专用 —',
          'api-info <datasetId>                        看绑的服务端',
          'api-config <datasetId> [服务端参数] [--auto-sync on|off]',
          'api-files <datasetId> [--search 词] [--parent-id 远端目录]',
          'api-import <datasetId> --file-id 远端文件ID  导入单个远端文件',
          'api-sync <datasetId> [--depth 3]            库级增量同步（新增/改名/移动/删除）',
        ],
        perm: [
          'dataset <id> [--set tmbId:6]              查/设知识库协作者',
          'collection <id> [--set tmbId:6]           查/设集合协作者',
          'app <id> [--set tmbId:6] [--del tmbId]    查/设/删应用协作者',
          'member [--count] [--search 词]            成员列表',
          'member --del <tmbId>                      移除成员',
          'member --restore <tmbId>                  恢复已移除成员',
          'member --rename tmbId:新名字               改成员名',
          'team [--set tmbId:4] [--del tmbId]        团队级权限',
          'invite                                    列出邀请链接',
          'invite --create [--desc 说明] [--expires 30m|7d|1y] [--limit 1|-1]',
          'invite --forbid <linkId>                  禁用链接',
          '权限值: 1管理 2写 4读，相加。读写=6 只读=4 全权=7'
        ],
        chat: [
          'run --appId -q "问题" [--file <公网URL,...>] [--detail]',
          '  └ --file 只收公网链接（图片→image_url，其它→file_url）；OpenAPI 不支持直接上传文件',
          'logs <appId> [--days 7] [--size 20] [--search 词] [--error] [--source api,online]   应用对话日志列表',
          'records <appId> <chatId> [--size 20]                                        某个会话的消息',
          'trace <appId> <chatId> <dataId> [--verbose]                                 单条回复的节点轨迹（工作流消息日志）'
        ],
        apikey: ['create --name', 'show  看当前用的是哪个 key、从哪读的、属于哪个账号']
      },
      notes: [
        '任何命令加 --help 看 flags / 输出判据 / 示例：fastgpt wf build --help',
        '`fastgpt start` 会根据当前环境告诉你下一步该敲哪一条',
        'modelId 必须是 24 位 ObjectId，用 model list 只能看名字，真实 ID 从已有节点取',
        '保存走 POST /api/core/app/version/publish?appId=，isPublish/false 是草稿',
        'handle 由 edge() 自动生成，不要手写',
        '第三方知识库（apiDataset）= FastGPT 只存索引，文件正文留在外部服务',
        '  └ 自定义 API 服务需实现: POST /v1/file/list, GET /v1/file/detail, GET /v1/file/content, GET /v1/file/read，统一返回 {success,message,data}'
      ]
    });
  },


};

// ---------- 分发 ----------
const argv = process.argv.slice(2);
if (!argv.length) { await commands.help(); process.exit(0); }
const { pos, flags } = parseArgs(argv);
// 支持 1~3 级命令：app share create
const candidates = [
  pos.slice(0, 3).join(' '),
  pos.slice(0, 2).join(' '),
  pos[0]
];
// --help / help 先拦：`fastgpt wf --help` 以前会被当成未知命令
if (pos[0] === 'help' || flags.help === true) {
  await commands.help(pos[0] === 'help' ? pos.slice(1) : pos, flags);
  process.exit(0);
}

const key = candidates.find(k => commands[k]);
const fn = key ? commands[key] : null;
if (!fn) {
  out({
    ok: false,
    error: `未知命令: ${pos.slice(0, 3).join(' ')}`,
    hint: '看全部命令：fastgpt help；看某一组：fastgpt help wf；看某条：fastgpt help wf build',
    next_command: 'fastgpt help'
  });
  process.exit(1);
}
// 已消费的参数层级
const consumed = key.split(' ').length;
// 离线命令：不触网，不需要鉴权
// start 必须离线可用：它的全部价值就是「还没配置/没登录时告诉你下一步」，
// 之前被分发层的 not_configured 提前拦掉，等于第一个入口直接报错。
// context 要离线可用：它的主体是本地构造器清单（离线可得），
// 未配置地址时也应能回答「这个 CLI 能生成哪些节点」。
// apikey show 只读本地文件，不需要登录 —— 恰恰是「还没登录/没 key」时要用的自证命令。
const offlineLocal = pos[0] === 'apikey' && pos[1] === 'show';
const authGroup = pos[0] === 'auth' || pos[0] === 'account' || pos[0] === 'help' || pos[0] === 'start'
  || pos[0] === 'context' || pos[0] === 'init' || pos[0] === 'doctor' || pos[0] === 'info'
  || offlineLocal || !pos[0];
// 只有 lint 是离线的（纯语法检查）。dry-run 必须登录，因为它要验证真实 ID。
const offlineCmds = new Set(['wf lint', 'wf validate']);
const isOffline = offlineCmds.has(key);

// 会被 modelId 阻断影响的命令
const blockedByModelId = new Set(['wf build', 'wf publish', 'app create']);

async function run(handler, handlerArgs, handlerFlags) {
  // 强制停止层：撞过死路就不要再试了
  if (blockedByModelId.has(key)) {
    const block = getBlock();
    if (block?.code === 'model_id_unavailable') {
      out(blockEnvelope(block));
      process.exit(14);
    }
  }
  if (!authGroup && !isOffline) {
    if (!isConfigured()) {
      failCli('not_configured', {
        options: Object.entries(BASE_PRESETS).map(([key, v]) => ({
          preset: key, label: v.label, base: v.base, ...(v.hint ? { hint: v.hint } : {})
        }))
      });
    }
    await ensureAuth();
  }
  return handler(handlerArgs, handlerFlags);
}

try {
  try {
    await run(fn, pos.slice(consumed), flags);
  } catch (e) {
    // 执行中途 401（cookie 过期）→ 引导登录后重试一次
    if (e instanceof FastGPTError && (isAuthError(e) || e.code === 401)) {
      console.error('\n登录态已失效，重新认证…');
      await ensureAuth({ interactive: process.stdin.isTTY });
      await fn(pos.slice(consumed), flags);
    } else throw e;
  }
} catch (e) {
  if (e?.name === 'AbortError') fail('已取消（Ctrl+D）');
  if (isCliError(e)) {
    out(e.toEnvelope());
    process.exit(exitCodeFor(e));
  }
  if (e instanceof FastGPTError) {
    out(e.toEnvelope ? e.toEnvelope() : { ok: false, error: e.message });
    process.exit(exitCodeFor(e));
  }
  fail(e.message);
}
