# 平台漂移检测：实现细节（CLI 维护者用）

> SKILL.md 只保留「有这四个命令、报 drift 要打问号」。本文件是原始实现说明，改 CLI 时看。

### ✅ 节点目录校准：`wf nodes`（节点类型漂移检测）

`lib/nodes.mjs` 里的节点构造函数是「照某一版平台抄下来的静态快照」。平台新增/改名节点后，
CLI 不会自动知道 —— 构造器里没有的节点只能手写原生 JSON，没有任何构造期保护。

```
fastgpt wf nodes [--appId <advanced应用>] [--calibrate]
```

做法：CDP 打开编辑器 → 拉全部前端 chunk → 提取 `FlowNodeTypeEnum.*` → 与本地构造器清单比对：

| 字段 | 含义 | 该怎么办 |
|---|---|---|
| `missingLocal` | 线上有、本地无构造器 | 常用 → 补进 `lib/nodes.mjs`；不常用 → `node.raw()` 手拼 |
| `extraLocal` | 本地有、线上枚举没见到 | 核实是否改名/删除 |
| `incomplete` | 扫描不完整（<25 种） | **不判定缺失**，换真实 advanced 应用重试 |

**关键：必须带 `--appId` 指向一个 advanced 应用。** 空白 `/app/detail` 只加载壳（~18 种节点），
真实应用才会懒加载完整编辑器 bundle（~38 种）。不带时自动取团队第一个 advanced 应用。

**完整性保护**：和 `judgeDatasetRefs` 的 `incomplete` 同一个道理 —— 只扫到壳时下「缺失」结论会把
线上节点全判成不存在。所以抓到的类型数低于阈值（25）时标 `incomplete`、跳过缺失判定。

**和 `wf ruleset` / `wf diffcheck` 的关系**：
- `wf ruleset`：校验**规则**（什么算错）的漂移
- `wf diffcheck`：校验**行为**（本地规则 vs 线上画布）的差分
- `wf nodes`：**节点清单/类型**（能构造哪些节点）的漂移

三者哲学一致：本地知识是静态快照，平台会漂，**让漂移可见，不自动改代码**。

### ✅ 前后端校验差分：`wf diffcheck`（规则漂移检测）
画布校验（ui-check）管「这一次能不能发」；差分（diffcheck）管「本地校验规则还准不准」。
两者共用同一套 headless 引擎（`lib/browser.mjs`），但目的完全不同：

```
fastgpt wf diffcheck <appId> [--file <本地workflow.json>] [--only defect1,defect2]
```

做法：取一份**真实 workflow** → 往副本注入一组「已知缺陷」→ 本地 `validateWorkflow` 判一次、
线上画布（真浏览器渲染）判一次 → 对照报「漂移」。

| 缺陷 id | 注入什么 | 本地该命中 |
|---|---|---|
| `isolated_edge` | 删一条边制造孤立节点 | warning（没有任何入边 / 没有任何连线）|
| `bad_valuetype` | 引用型输入 valueType 改错 | normalize 修，但原样 validate 该提示|
| `dead_ref_in_code` | 代码里埋引用不存在节点 | 无效变量 |
| `ifelse_bool` | ifElse 条件值设 boolean | ifelse_value_type |
| `canedit_const` | canEdit 动态输入塞常量 | canedit_const_value |

输出里每个探测点带 `localHit` / `remoteHit` / `drift`：

- `drift: local_miss` → **本地规则漏**（前端抓到、本地没抓到）→ 该补 `lib/validate.mjs`
- `drift: local_over` → **本地可能误报**（本地抓、前端放行）→ 该核规则是否过严

**什么时候跑**：
1. 目标平台升级后（配合 `wf ruleset` 看版本漂移）——确认本地规则是否失准
2. 改了 `lib/validate.mjs` 后——做回归，防止越改越偏
3. 想知道「某类坑本地到底能不能拦」时——按缺陷单点测 `--only ifelse_bool`

> 差分不经 normalize（会提前把缺陷「修好」，导致误判成本地能抓）。它喂的是原始脏数据，
> 所以能如实反映「本地规则面对真实脏输入时，抓不抓得住」。

### ✅ DSL 自动升级：`dsl pull`（节点模板快照）

这是「自动升级 DSL」的核心。平台升级会新增/改节点、改字段，而 CLI 的构造器是静态的。
`dsl pull` 从**目标实例自己的前端 chunk** 抽取节点模板 + 枚举，存成版本化快照，与旧快照 diff。

```
fastgpt dsl pull [--appId <advanced应用>] [--out <路径>] [--dry-run]
```

**数据来源（只用目标实例自己的，绝不拿开源版做锚点——商业版与开源版可能不同）**：
- 内置节点模板：编辑器 bundle 里的对象字面量（`{id:Enum.xxx, templateType, avatar, inputs, outputs}`）
- 枚举：bundle 里的 `FlowNodeTypeEnum` / `WorkflowIOValueTypeEnum` 等
- 抽屉方法：平衡括号切对象 → 规整 JS 字面量 → 受限 `new Function` 求值（**不是逆向算法，是“抄它自己发的配置”**）

**输出关键字段**：

| 字段 | 含义 |
|---|---|
| `diff.addedNodes` | 平台新增了哪些节点 |
| `diff.changedNodes` | 哪些老节点改了（avatar/templateType/+inputs/-inputs）|
| `diff.enumDrift` | 枚举值变动（如新增一个 valueType）|
| `coverage.noTemplate` | 枚举里有、但模板没拓到的节点（懒加载）|

**互补格局（实测商业版实例）**：

```
13 个高频节点 → 只有手写构造器（workflowStart/chatNode/code/ifElse 等，工作流骨架）
10 个低频节点 → 只有快照模板（toolParams/emptyNode/comment/tool/toolSet…，fromType 补上）
 8 个         → 两边都没（懒加载未触发：formInput/userSelect/loop…）→ 用 raw() 或先用一次该类节点
```

**配合 `node.fromType`**：快照里有模板、但 nodes.mjs 没写构造器的节点，可直接通用构造：

```js
import { loadSnapshot, buildNodeFromTemplate } from './lib/dsl-snapshot.mjs';
const snap = loadSnapshot();
const n = buildNodeFromTemplate(snap, 'toolParams', 'n_tp', {
  name: '工具参数',
  inputs: [{ key: 'commentText', value: 'hello' }],   // 按 key 合并
});
```

**能自动适配什么、不能适配什么（如实标注）**：

| 场景 | 能否自动 |
|---|---|
| 平台**新增**节点 | ✅ `dsl pull` 拉到 → `fromType` 可用 |
| 老节点**加字段** | ✅ 新构造自动带上 |
| 老节点**字段改名/删除** | ⚠️ 能发现（diff），但迁移要人工确认（无自动映射魔法）|
| **已存在的工作流**里的老节点 | ⚠️ 不会变，需 `wf migrate` 处理存量 |

> 局限：节点模板可能懒加载（首次加该类节点才加载对应 chunk），所以快照能拿全“首批 bundle
> 里有的”模板；`coverage.noTemplate` 会如实报缺口。压缩变量名会变，解析靠内容特征而非变量名。

