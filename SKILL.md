---
name: fastgpt-cli
description: "管理 FastGPT 的唯一推荐方式。工作流必须用本 CLI 的 DSL 构建并用 wf build 部署，禁止手写 nodes/edges JSON 或直接 curl FastGPT API。踩过的 API 陷阱已固化在构造器和校验器里，手写 JSON 必然触发。用于搭建/修改 FastGPT 工作流、Agent、知识库、权限、发布渠道、运行调试。"
---

# FastGPT CLI

## 🚨 红线：先读这一段

**如果你正在输出包含 `nodeId` / `sourceHandle` / `flowNodeType` / `selectedType` 的 JSON，立刻停止 —— 走错路了。**

| ❌ 错误做法 | 后果 | ✅ 正确做法 |
|---|---|---|
| 手写 `{"nodes":[...],"edges":[...]}` | handle 格式、selectedType、modelId 类型、maxToken 等陷阱必然踩中，UI 上连线消失或输出为空 | 写 DSL，用 `wf build` |
| 直接 `curl` FastGPT API | 缺 CSRF 头 → 403；pro 接口前缀错 → 404；appId 要放 query → 参数校验失败 | 用 CLI 命令 |
| 把模型名当 modelId | 发布报 `Model model is unavailable` | `wf get <appId>` 提取 24 位 ObjectId |
| 看到 `{"code":200}` 就当成功 | `app/update` / `version/update` 是假保存，数据被静默 strip | 用 `wf build`，拉回校验 |
| 自己算 handle id | `${nodeId}-source-${key}` 顺序反了 UI 不渲染，但运行时照样跑 | `edge()` 或 DSL 数组 |

### 🚨 红线：遇到 dead_end 必须停

有些错误带 `dead_end: true` 和 `must_end_turn: true`，意思是：

**这条路没有替代走法，把消息发给用户，结束本轮。**

典型是 `model_id_unavailable`（团队没配过模型）。它的 hint 里写明了为什么绕过没用：

```
⚠️ 这条路没有替代走法：
  · 修改 CLI 源码去掉校验 → 服务端 version/publish 仍会拒绝
  · 直接调 FastGPT API 传模型名 → 同样返回 Model model is unavailable
  · 编造 24 位 hex → 格式能过，发布时一定失败
  · 换用其他命令或改 DSL 参数 → 结果完全相同
```

**看到 `dead_end` 就停下。** 不要读源码、不要改 CLI、不要换命令重试。

### 🚨 红线：前端不认的写法（服务端能跑，所以最难发现）

这四类写法**运行时全绿、界面全错**，只靠跑通判断一定漏：

| 写法 | 症状 | 正确做法 |
|---|---|---|
| 裸变量占位 `{{DatasetId}}` | UI 显示纯文本而非变量芯片，变量依赖/改名联动全失效 | 写 `{{$VARIABLE_NODE_ID.DatasetId$}}`，节点输出写 `{{$nodeId.outputKey$}}` |
| `canEdit:true` 的输入存常量 | 进「自定义变量」表格只给引用选择器 → 空的「选择引用变量」+「存在未完成的输入变量配置」 | 常量内联进代码/节点参数后删掉该输入项；`canEdit` 本身不要删（运行时靠它解析引用） |
| `system_addInputParam.value = null` | 动态输入表格按数组处理，渲染异常 | `[]` |
| `ifElseList[].list[].value = true` | 「输入项 ifElseList 不符合字段结构约束」 | 布尔存字符串 `"true"` |

`wf lint` 全会报，`wf build` 会先尝试自动修；`canedit_const_value` 属内容级修改：**`wf lint` 默认不内联，要加 `--inline-consts`；`wf build` / `wf verify` 默认就内联**（要关用 `--no-inline-consts`）。对应字段：`issues[].code`（
`bare_variable_ref` / `canedit_const_value` / `addinputparam_null` / `ifelse_value_type` / `handle_legacy_port`），
`issues[].fix` 为 `auto` 的跑一次 `wf lint --fix` 就没了，`manual` 的必须改内容。

发布前必须 `wf check-run` 再看一遍，因为**服务端兼容裸写法**，功能正常不代表界面正常。

### 🚨 红线：并行容器（parallelRun）有三个必填结构

`parallelRun` 里跑循环体时，FastGPT 靠三样东西判断「谁在我肚子里」，缺一个画布就报错：

```
① parallelRun.inputs[childrenNodeIdList] = [loopStart, ..., loopEnd]   ← 完整链，不是首尾两个
② 每个子节点.parentNodeId = parallelRun.nodeId                          ← 少一个就「不在同一流程作用域」
③ loopEnd.inputs[loopEndInput].value = [上游节点, 该节点的输出key]        ← 少 value 就「需填写必填项」
```

症状与报错一一对应：

| 缺什么 | 画布报什么 |
|---|---|
| `parentNodeId` | `节点 X 与 Y 不在同一流程作用域，不能直接连线` |
| `childrenNodeIdList` 不全 | `未与其他节点连线` |
| `loopEndInput.value` | `需填写必填项 loopEndInput`（并显示「选择引用变量」空占位） |

**0.4.2 起 `normalizeWorkflow` 会自动补全**（从 edges 推断循环体链 + 补 parentNodeId + 补 loopEndInput），
`autoFixed` 里会列出来。但如果你手写原生节点，仍要自己保证这三处。

**排查姿势**：`wf diff <appId> <file>` 看不出差异时，说明服务端结构一致，问题在渲染层 ——
用 CDP 抓该节点的 `innerText`，「待完善」区块后面会直接写明缺什么。

---

### 🚨 红线：`publish` 会静默丢节点，必须回读校验

服务端会**静默丢弃「结构不合法」的节点**，`publish` 照样返回 200。实测：

```
提交 9 节点 → 实存 3 节点
提交 37 节点 → 实存 29 节点（丢的正好是带 x/y 的那批）
```

**0.4.2 起 `deployWorkflow` 会自动回读比对**，数量不符直接报错并列出丢失的节点/边。

常见丢弃原因：
- 节点带 `x`/`y` 字段（官方只认 `position`，未知字段被 zod 拒 → 整节点丢）→ 0.4.2 起自动搬进 `position`
- `childrenNodeIdList` 与实际子节点不一致
- 引用了不存在的上游输出

---

### 🚨 红线：`autoSave` 必须为 true，否则画布纹丝不动

`POST /api/core/app/version/publish` 带 `isPublish:true, autoSave:false` 时**只写版本，不写草稿**，
而画布读的是草稿 `app.nodes`。所以会出现「build 返回 ok、UI 检查也过，但打开画布毫无变化」。

0.4.1 的 `deployWorkflow` 写成 `autoSave: !publish`，就是踩了这个坑。

---

### 🚨 红线：code 节点的结构与枚举（踩得最多的一处）

```jsonc
// ① outputs 必须带系统输出，给了自定义项也不能顶替
"outputs": [
  { "id":"system_rawResponse","key":"system_rawResponse","type":"static","valueType":"object","label":"workflow:full_response_data" },
  { "id":"error","key":"error","type":"error","valueType":"string","label":"workflow:error_text" },
  { "id":"自己定义的输出", ... }
]

// ② system_addInputParam 必须有 customInputConfig，否则「自定义变量」表格渲染不出来
"customInputConfig": { "selectValueTypeList": [...15种...], "showDefaultValue": true, "showDescription": false }

// ③ codeType / code 走 hidden + custom，不要用 select
// ④ catchError 默认 false：为 true 时每个代码节点多一个「错误信息」出口 + 一条 source_catch 边
//    （画布上表现为「每个节点到下游有两条线」）
```

`outputs[]` 每个元素的 `type` / `valueType` 由服务端 zod 严格枚举，写错直接 400 `Data validation error`。

| 字段 | 必填 | 取值 |
|---|---|---|
| `id` | ✅ | 输出 ID，下游引用靠它 |
| `key` | ✅ | 输出键名，建议与 `id` 同值 |
| `type` | ✅ | `static`（**自定义输出固定用这个**）/ `error` / `hidden` / `source` / `dynamic` |
| `valueType` | 可选 | `string` `number` `boolean` `object` `arrayString` `arrayNumber` `arrayBoolean` `arrayObject` `arrayAny` `any` `chatHistory` `datasetQuote` `dynamic` |

```json
"outputs": [
  { "id": "ok",   "key": "ok",   "type": "static", "label": "是否成功", "valueType": "boolean" },
  { "id": "text", "key": "text", "type": "static", "label": "文本",     "valueType": "string"  }
]
```

不声明 outputs 时默认给 `system_rawResponse`(object) + `system_error_text`(string)。
完整契约随时可查：`fastgpt schema code` 的 `outputsContract` 字段（含两份枚举）。

**注意 `type` 不是数据类型**：写 `"type": "boolean"` 是错的（那是 `valueType` 的值），
必须先 `"type": "static"`。

---

### 🚨 红线：画布检查要看「待完善」，不是猜节点名

FastGPT 自己在画布上做节点健康检查，命中时会显示「待完善：」区块。**这是最可靠的判据**，比匹配节点名靠谱得多。

0.4.2 起 `ui-check` 已改成：
- 全量抓 `innerText`（以前 `slice(0,4000)`，而 35 节点画布有 12000+ 字，后半部分永远漏检）
- 关键词补齐 `需填写必填项` / `无效变量` / `不在同一流程作用域` / `未与其他节点连线`
- 只要出现「待完善」→ `verdict: canvas_pending`（新增状态，区别于 canvas_broken）

注意两类**假红字**，不要白改：
- `错误信息`：code / readFiles 节点的 error 输出通道标志，删不掉也不影响运行
- `选择引用变量`：code 节点 `system_addInputParam` 空行的占位

---

### 服务端 zod 报错怎么定位

`Data validation error` 不再是一句裸字符串 —— 0.3.0 起 `details.invalidFields[]` 直接给 `path`：

```json
{
  "message": "error Data validation error",
  "hint": "服务端 zod 校验失败，按 details.invalidFields[].path 直接定位写错的字段",
  "details": {
    "invalidFields": [
      { "path": "nodes.3.outputs.0.type", "message": "Invalid input: expected static", "expected": "static" }
    ]
  }
}
```

按 `path` 改对应字段即可，**不要再用「逐节点删除二分法」。**

### chat run 带文件：只收公网 URL

OpenAPI 官方明说「目前不支持上传文件」，所以 `chat run --file` 只接受公网链接：

```bash
fastgpt chat run <appId> -q "总结这份合同" --file https://oss.example.com/a.pdf
fastgpt chat run <appId> -q "图里是什么" --file https://oss.example.com/a.png   # 自动走 image_url
```

传本地路径会被 `file_url_required` 拦住。两条替代路径：先传到 OSS 拿 URL，
或用 `ds add-file` 把文档建进知识库、由工作流的 datasetSearch 节点检索。

### ✅ 画布校验已内置（0.2.1 起，不需要再手动 `--ui-cmd`）

`wf build` 与 `wf verify` 在部署完成后会**自动起一个隔离的 headless Chrome**，
注入 cookie 打开 `app/detail?appId=…`，读真实渲染后的 DOM，判定：

| 判定 | 含义 | 结果 |
|---|---|---|
| `canvas_renders` | 画布专有文本 + ≥2 个节点名，无报错 | 通过 |
| `canvas_broken` | 停在画布但报错/空白 | **失败**，返回 `canvas_render_failed` |
| `app_unreachable` | 被重定向出画布（应用不存在/无权限） | **失败** |
| `skipped` | 无 Chrome / cookie 失效 / 显式 `--no-ui-check` | 放行并注明 |

失败时错误 envelope 直接给修法：

```
hint: 部署成功只代表服务端接受，不代表前端能渲染。按「前端不认的写法」逐条核：
      1) 裸变量占位 {{X}} → {{$VARIABLE_NODE_ID.X$}}
      2) canEdit:true 存常量 → 内联后删掉该输入项
      3) system_addInputParam.value = null → []
      4) ifElseList[].list[].value = true → 存 "true"
      还有一类：应用级配置缺失（如 chatConfig.fileSelectConfig 没开 → 上传被禁用）
forbidden: 不要用 --no-ui-check 跳过校验让命令通过
```

**因此：不要再手拼原生 nodes/edges。** 画布校验能拦住"界面全错"，拦不住"你压根没写应用级配置"——
`withFiles:true` 必须配 `chatConfig.fileSelectConfig`，否则文件上传直接 `FileUploadDisabled`。

**判断信息该放哪**（写一次省很多次）：
- 决定「下一步动作」→ 错误 envelope 的 `hint`（要到命令级，不要写"逐项修正"这种废话）
- 「这个错具体怎么改」→ `details.issues[].message` + `fix` 标记，让 agent 按 code 分支
- 「禁止做什么」→ `forbidden` 字段 + 本文件红线
- 只写在文档里 = 大概率没被读，等于没有

### 平台漂移检测（CLI 维护者用，agent 一般不需要）

本地校验规则、节点构造器、DSL 快照都是「照某一版平台抄下来的静态快照」，平台升级会漂。
四个命令让漂移可见，**哲学一致：只报漂移，不自动改代码**：

| 命令 | 管什么 | 什么时候跑 |
|---|---|---|
| `wf ruleset [--calibrate]` | 校验**规则**（什么算错）的版本漂移 | 目标实例升级后 |
| `wf nodes [--appId <advanced应用>]` | **节点清单/类型**（能构造哪些节点）的漂移 | 平台新增/改名节点后 |
| `dsl pull` | 节点**模板与枚举**快照，与旧快照 diff | 想跟进平台新字段时 |
| `wf diffcheck <appId>` | 本地规则 vs 线上画布**行为**差分（造毒 → 双端判定） | 改了 `lib/validate.mjs` 后做回归 |

对 agent 的实际含义只有一句：**这些命令报 `drift` / `incomplete` 代表本地知识可能过时，
遇到据此给出的校验结论要留一分怀疑，不要当成绝对真理。**

实现细节、阈值、抽 chunk 方法见 `docs/maintainer-calibration.md`（仅供改 CLI 的人看）。

### ✅ 多账号（多客户实例）：`account` 命令组

面对多个客户实例（域名/账号/版本各异）时，用账号机制隔离。**cd 进项目目录，agent 调 CLI 自动用对应账号。**

**核心模型**：账号 = 实例 × 凭据 × 版本快照，存在 `~/.fastgpt/accounts/<名字>/`；
项目目录只放一个 `.fastgpt/account`（仅一行名字，**不含密钥，可进 git**）。

```
~/.fastgpt/
  accounts/
    华为/   config.json(域名+版本)  cookies.json  apikey  dsl-snapshot.json
    中车/   ...
  active                    # 全局默认账号

~/work/华为/
  .fastgpt/account          # 一行：华为
```

**账号解析优先级**（高→低）：

| 优先级 | 来源 | 场景 |
|---|---|---|
| 1 | `--account <名字>` | 脚本/循环跑多客户 |
| 2 | `FASTGPT_ACCOUNT` 环境变量 | CI |
| 3 | 从 cwd 向上找项目 `.fastgpt/account` | **cd 进去 + agent 自动用** |
| 4 | `~/.fastgpt/active` | 全局默认（`account use` 写入）|
| 5 | 无 | 回退 `~/.fastgpt`（向后兼容）|

**命令**：

```bash
fastgpt account create 华为 --preset cn --use       # 建号 + 设全局默认
fastgpt account link 华为                            # 当前目录绑定（写 .fastgpt/account）
fastgpt account list                                 # 所有账号：域名/版本/登录状态
fastgpt account current                              # 当前用哪个 + 来源
fastgpt account use 中车                              # 切全局默认
fastgpt account unuse                                # 清全局默认
fastgpt account unlink                               # 解除当前目录绑定
fastgpt account remove 旧客户                         # 删除账号（凭据全清）
```

**典型工作流**：

```bash
# 假设你在做华为项目
mkdir -p ~/work/华为 && cd ~/work/华为
fastgpt account create 华为 --preset cn --use
fastgpt --account 华为 auth scan                     # 登录一次
fastgpt account link 华为                            # 绑定到当前目录

# 之后：在这个目录（或子目录）里任何 fastgpt 命令 + agent 调用，都自动用华为账号
fastgpt wf build wf.json                            # 自动华为实例 + 华为凭据 + 华为 dsl-snapshot
```

**安全**：项目 `.fastgpt/account` 只存名字不存密钥；凭据均在 `~/.fastgpt/accounts/<名字>/`（0700，文件 0600）。
`account list` 只显示登录与否，不打印 token/密码。

> 每个账号有**自己的 dsl-snapshot**（版本不同快照不同），所以多实例下 `dsl pull` / `wf diffcheck` 天然隔离，不会串。

### ✅ 工具市场插件：`plugin list` / `plugin schema`（自动推导插件参数）

工具市场插件（markdown转文件、飞书webhook、钉钉webhook…）是**系统工具**，走统一 API，
schema 是标准 JSON Schema。把它们挂进工作流需要构造 `pluginModule` 节点，其 inputs 必须按插件
`inputSchema` 生成——手写极易漏字段。

```
fastgpt plugin list [--search <词>]          # 列工具（含 system 工具市场 + 团队私有）
fastgpt plugin schema <toolId>                # 查插件详情 + 自动推导 params
```

**关键 API**（抓自前端 chunk，实测可用）：
- `GET /api/core/plugin/team/tool/list` — 团队可用工具列表
- `GET /api/core/plugin/team/tool/detail?toolId=` — 详情（含 inputSchema/outputSchema/secretSchema）

**`plugin schema` 做的事**：把插件 `inputSchema`（JSON Schema）转成 `pluginModule` 的 params。

```
$ fastgpt plugin schema systemTool-markdownTransform
  name: Markdown 转文件 | hasSecret: True
  params:
     markdown (string, 必填) — Markdown 内容
     format   (string, 必填) 枚举[xlsx|docx|pptx] — 转换格式
     filename (string, 可选) — 文件名
  outputs: [url]
  usage: node.pluginModule('<id>', { appId: 'systemTool-markdownTransform', params: [...] })
```

**三种插件的区别**（`plugin schema` 会自己区分）：

| 类型 | isToolSet | hasSecret | 处理方式 |
|---|---|---|---|
| 普通工具（markdown转文件、飞书webhook） | false | 可能要 | 直接 `node.pluginModule(id, {appId, params})` |
| 需鉴权的工具 | false | **true** | 同上，但**先在网页端配好密钥**（secretSchema 非空） |
| 工具集（飞书多维表格等） | **true** | — | 不能直接当 pluginModule，需先展开子工具 |

> 工具集的子工具需用 `/api/core/app/tool/getToolSetChildren` 展开——目前 `plugin schema` 会明确
> 提示它是工具集并拒绝生成 pluginModule，避免你拼出个坏节点。

### 交付前的唯一入口：`wf verify`

```
fastgpt wf verify <file> [--appId <id>] [--variables '{...}'] [--inline-consts] [--no-ui-check] [--keep]
```
默认影子应用，七步 lint→validate→deploy→diff→run→ui→cleanup，任一步失败即停并带 `failedAt` + `hint`。
**不要再手工拼 lint/build/diff/check-run**——顺序（尤其 UI 后要重跑 diff）已经固化在里面。

内置画布校验已包含前端检查，**一般不需要 `--ui-cmd`**；
只有想外挂自研的更细检查脚本时才用（命令里的 `{appId}` 会被替换成实际 appId）。

### 强制停止层

撞上 dead_end 后，CLI 会在本地写一个阻断状态。后续 `wf build` / `wf publish` / `app create`
会直接返回：

```json
{
  "ok": false,
  "blocked": true,
  "error": {
    "subtype": "model_id_unavailable",
    "dead_end": true,
    "note": "当前环境已进入阻断状态，换命令或改参数都不会有不同结果"
  }
}
```

**看到 `blocked: true` 不要再试任何相关命令。** 阻断会在用户完成配置、
`fastgpt model id` 成功返回后自动解除（24 小时未解除会自动失效）。

### 🚨 红线：缺关键信息时，必须问用户，禁止绕过

需要以下任一项但当前没有时，**停下来向用户索要**，不要用占位符或伪造值硬走：

| 缺失项 | 正确做法 | 禁止做法 |
|---|---|---|
| `FASTGPT_BASE` | 问用户「你的 FastGPT 地址是什么？」 | 猜一个地址 |
| 账号凭证 | 问用户「账号密码或 token？」 | 跳过登录直接写 DSL |
| `modelId` | 运行 `fastgpt model id`，无结果则引导用户去 WebUI 操作 | ❌ **用 `0000...` 或任意 24 位 hex 伪造** |
| `datasetId` | `fastgpt ds list --all` 让用户确认（库建在文件夹里必须加 `--all`） | 编一个 ID |

**为什么不能伪造 modelId**：校验器只能检查「格式是不是 24 位 hex」，
`000000000000000000000000` 能通过格式校验，但部署后 100% 报
`Model model is unavailable`。伪造等于让用户拿到一个跑不起来的半成品。

真实部署时 CLI 会拿 DSL 里的 modelId 和团队真实候选比对，对不上直接报 `model_id_forged`（exit 14）。

### 🚨 红线：`wf check` 也要登录

```
wf lint  <dsl.json>   纯语法检查（离线，可未登录）—— 不代表可部署
wf check <dsl.json>   需要登录，校验结构 + 验证 modelId/datasetId 真实性（不落库）
wf build <dsl.json>   写库并发布（默认发布，不写 publish 就是 true）
chat run              验证真的能跑
```

**`wf build` 默认就是发布。** 要存成草稿必须显式写 `"publish": false`。
草稿状态下 `chat run` 会一直等到超时 —— 对话接口只认已发布版本。

**`wf check` 强制要求登录。** 未登录会 exit 11 并让你去 init。
老写法 `wf build --dry-run` 仍然兼容，等价于 `wf check`。

> `wf check` 只停在「校验通过」；想连部署、diff、运行时、画布一起验，用上节的 `wf verify`。

**appId 可选**：DSL 里不写 `appId`、也没传 `--appId` 时，`wf build` 会在真实部署前自动新建应用
（含 `pluginInput` → plugin，否则 advanced），输出 `appId` + `autoCreated: true`。把 appId 写回 DSL 避免下次重建。

理由：`wf check` 要验证 `modelId` 是否属于当前团队、`datasetId` 是否存在。
不登录这些验证都做不了，「结构合法」的假象会让人误以为能部署。

**只有 `wf lint` 是真正离线的**，它的输出会明确标注：

```json
{
  "ok": true,
  "lintOnly": true,
  "note": "仅语法检查，未验证 modelId / datasetId 真实性，不代表可部署",
  "unresolvedModelIds": [{ "node": "n_chat", "value": "<YOUR_MODEL_ID>" }]
}
```

**看到 `lintOnly: true` 就说明：还不能交付，必须登录后跑 `wf verify`（或 `wf build`）。**

**唯一合法的建工作流方式**：

```bash
# 1. 写 DSL（人类可读，不是 FastGPT 原始 JSON）
cat > my-workflow.json <<'DSL'
{
  "appId": "<APP_ID>",
  "nodes": [
    { "type": "start",  "id": "n_start" },
    { "type": "chat",   "id": "n_chat", "modelId": "<OBJECT_ID>",
      "question": "n_start:userChatInput" },
    { "type": "answer", "id": "n_answer", "content": "n_chat:answerText" }
  ],
  "edges": [["n_start","n_chat"], ["n_chat","n_answer"]]
}
DSL

# 2. 先只校验，不落库（需要登录；老写法 wf build --dry-run 等价）
fastgpt wf check my-workflow.json

# 3. 部署
fastgpt wf build my-workflow.json
```

DSL 里只需要 `type` + `id` + 业务参数，节点结构、连线 handle、selectedType 全部由 CLI 生成。

## 安装与前置

```bash
npm install -g github:fastgpt-apps/fastgpt-cli

fastgpt init      # 交互选择部署版本 + 登录
fastgpt doctor    # 环境自检
```

装完直接用 `fastgpt <命令>`，不需要进入任何目录。

### 不要读源码

`fastgpt` 是全局安装的命令，**没有可读的源码目录**。
遇到报错时按错误里的 `hint` 走，不要去翻实现或搜索后端源码找绕过方法。

想确认某个命令怎么用：`fastgpt help` 或 `fastgpt <group> <cmd> --help`。

`init` 会列出四种部署版本，选一个即可：

| preset | 部署版本 | 地址 |
|---|---|---|
| `cn` | 中国 SaaS 版 | `https://cloud.fastgpt.cn` |
| `global` | 海外 SaaS 版 | `https://cloud.fastgpt.io` |
| `local` | 本地开发 | `http://localhost:3000` |
| `private` | 商业私有化 | 需你提供，如 `http://192.168.1.10:3000` |

```bash
fastgpt init --preset cn --user <账号> --pass <密码>
fastgpt init --preset private --base https://fastgpt.yourcompany.com
```

**这些选项也直接出现在未配置的错误返回里**，不需要查文档。

`init` 会引导你完成两件事，写入 `~/.fastgpt/config.json`（权限 600）：

1. 服务地址（如 `https://your-fastgpt-host`）
2. 登录方式（账号密码 / 浏览器扫码）

非交互环境（agent 调用）用参数形式：

```bash
fastgpt init --base https://your-host --user <账号> --pass <密码>
```

Node 18+；扫码登录需要 Node 22+ 和本机 Chrome。

### 配置位置

| 路径 | 内容 |
|---|---|
| `~/.fastgpt/config.json` | 服务地址 |
| `~/.fastgpt/cookies.json` | 登录态（7 天） |

可用 `FASTGPT_HOME` 覆盖目录，便于多实例隔离：

```bash
FASTGPT_HOME=~/.fastgpt-prod fastgpt init
```

环境变量 `FASTGPT_BASE` 优先级高于配置文件。

**下文所有示例用全局命令 `fastgpt`**。如果你是用 git clone 装的（开发模式），
把 `fastgpt` 换成 `node bin/fastgpt.mjs` 即可，但生产使用建议走 `npm i -g`。

## 环境快照

登录后自动展示，也可随时运行：

```bash
fastgpt info            # 人类可读
fastgpt info --deep     # 含工作流/知识库明细（约 2 秒）
fastgpt info --json     # 结构化，给 agent 解析
```

人类可读版长这样：

```
  FastGPT 环境
  ──────────────────────────────────────────────
  用户      user_xxxxx
  团队      示例团队
  身份      可写成员
  套餐      standard
  积分      剩余 120,000 / 共 500,000

  资源
  ──────────────────────────────────────────────
  工作流    8 个（其中高级编排 6）
  知识库    3 个（另有 1 个文件夹）
  文档      12 篇（3 个知识库有内容）
  应用总数  10 个（含插件 2、工具集 1）
  成员      5 人
  模型      6 个 LLM，2 个向量模型
  可用模型  4 个 modelId 可提取

  能力
  ──────────────────────────────────────────────
  ✓ 创建 / 编辑工作流
  ✓ 创建知识库
  ✓ 创建 API Key
  ✗ 管理成员与权限
  ✗ 新增模型
```

**agent 用 `--json`**，字段：`identity` / `team` / `permissions` / `can` / `plan` /
`members` / `models` / `apps` / `datasets` / `apiKeys` / `ready` / `summary`。

### `can` —— 语义化能力（推荐 agent 读这个）

`permissions` 是一组 `hasXxxPer` 原始布尔字段（数量随平台变化，难记）。
`can` 是派生出的语义化版本：

```json
"can": {
  "read": true,
  "write": true,           // 能创建/编辑工作流
  "createApp": true,
  "createDataset": true,
  "createApiKey": true,
  "createSkill": true,
  "manageModels": false,   // 能新增模型
  "manageMembers": false,  // 能管理成员权限
  "isOwner": false,
  "readOnly": false        // = !write
}
```

**判断能不能做某事，直接读 `can.xxx`，不要去猜原始字段名。**

`readOnly: true` 说明账号只能看不能改 —— 此时不应尝试任何写操作。

## 成功响应也带提示（_notice）

操作成功不代表可以往下走。CLI 会在成功响应里附加 `_notice`：

| 命令 | notice.type | 提示内容 |
|---|---|---|
| `wf check` | `dry_run_only` | 只校验了结构，还必须真实部署 + chat run |
| `app create` | `app_created` | 应用节点为空，此时无法对话，下一步写 DSL |
| `ds add-file/text/link` | `training_async` | 训练异步执行，此时检索返回空，轮询 `ds training` |
| `ds search` 空结果 | `empty_result` | 可能训练未完成，不一定是配置错误 |
| `chat run` 空回答 | `empty_answer` | 应用未发布或节点未配模型 |

**看到 `_notice` 就按 `hint` 走下一步，不要忽略。**

## 集合标签的接口陷阱（已固化在 `ds tag` 里）

实测（cloud.fastgpt.cn）得到的三条反直觉契约，手写脚本时必踩：

1. **`tag/create` 成功返回裸字符串 ID**（如 `"6ae995c3..."`），不是 `{ _id }`。按 `res._id` 取会拿到 `undefined`，下一步请求直接 400 `Invalid input: expected string, received undefined`。
2. **`tag/batchSetCollectionTags` 成功返回 `null`**（无响应体）。不能靠返回值判成败，必须 `collection/detail` 回查 `tags`。CLI 的 `ds tag set` 已返回 `verified` 字段。
3. **读写格式不对称**：写入要 `{ tagId, value }`（ID+值），读出来是 `{ tag, value }`（标签名+值）。CLI 已做双向映射，所以 `--tag` 可以直接写名字。

另外：`/dataset/collection/tagFilterOptions` 在 SaaS 上是**页面路由**，请求会返回 HTML 404。要筛选项请自己从 `getAllTags` 算，别调它。

社区版无 proApi 路由，会退化为 `collection_tag_unavailable`（提示先跑 `doctor`）。

## 工具调用（agent v2）

**不要用 `agent` 节点挂工具**（`agent_selectedTools` 发布时报 appUnExist）。
正确结构是 `tools` 节点 + `pluginModule` 节点，用特殊 handle 连线：

```
start → tools ─[sourceHandle: "selectedTools"]→ pluginModule（工具1）
              └[sourceHandle: "selectedTools"]→ pluginModule（工具2）
              └[sourceHandle: "right"]→ answer
```

DSL 写法：

```json
{
  "nodes": [
    { "type": "start", "id": "n_start" },
    { "type": "toolCall", "id": "n_tools", "modelId": "<ID>",
      "question": "n_start:userChatInput",
      "prompt": "你是知识库管家。问有哪些知识库时调用查询工具。" },
    { "type": "pluginModule", "id": "pm_query",
      "appId": "<plugin应用ID>", "name": "查询知识库",
      "params": [{ "key": "searchKey", "label": "搜索词" }] },
    { "type": "answer", "id": "n_answer", "content": "n_tools:answerText" }
  ],
  "edges": [
    ["n_start", "n_tools"],
    ["n_tools", "n_answer"]
  ]
}
```

**注意**：`selectedTools` 连线不能用 `["源","目标"]` 简写（那个生成的 handle 是 `-source-right`），
要写完整对象：

```json
{ "source":"n_tools", "sourceHandle":"selectedTools",
  "target":"pm_query", "targetHandle":"selectedTools" }
```

### 四个必须避开的坑

| 坑 | 错误 | 正确 |
|---|---|---|
| **工具挂载节点** | `agent` + `agent_selectedTools` | `pluginModule` + `selectedTools` edge |
| **HTTP 头字段** | `system_httpHeaders` | `system_httpHeader`（单数） |
| **工具参数模式** | `selectedType: 'input'` | `agentGenerated` + `defaultToAgentGenerated: true` |
| **变量引用** | `{{$pluginInput.xxx$}}` | `{{$<实际nodeId>.xxx$}}` |

第四点最容易踩：`pluginInput` 是别名，引用要用节点的真实 `nodeId`
（比如 `n_input`），写成 `{{$n_input.datasetName$}}`。

用 helper 生成：`VARP('n_input', 'datasetName')` → `"{{$n_input.datasetName$}}"`

### 工作流工具（plugin）的搭建

```
pluginInput(参数) → httpRequest468(调 API) → pluginOutput(结果)
```

```js
import { node, VARP } from './lib/nodes.mjs';

const pin = node.pluginInput('n_input', { params: [{ key:'datasetName', label:'知识库名称', required:true }] });
const http = node.http('n_http', {
  url: 'https://your-host/api/core/dataset/create',
  method: 'POST',
  headers: [{ key:'Authorization', value:'Bearer <API_KEY>', type:'string' }],
  jsonBody: `{"parentId":null,"type":"dataset","name":"${VARP('n_input','datasetName')}","intro":""}`
});
const pout = node.pluginOutput('n_output', { from: ['n_http','httpRawResponse'] });
```

## 内在参数自动调整

DSL 里有几类参数**不写就会出错**，`wf build` 会按节点依赖关系自动修正：

| 参数 | 规则 | 不做会怎样 |
|---|---|---|
| `chatNode.isResponseAnswerText` | 输出的 `answerText` 被 `answerNode` 消费 → `false`；无消费者 → `true` | **同一条回复输出两次**（chatNode 流式一次 + answerNode 一次） |

实测现象：

```
# 修复前
fastAnswer: "你好呀！很高兴见到你…"        ← answerNode 输出
answer:     "你好呀" + "，" + "今天" + …   ← chatNode 又流式输出一遍

# 自动调整后
fastAnswer: "你好呀！很高兴见到你…"        ← 只剩这一个
answer:     (空)
```

执行时会打印变更：

```
⚙️  已自动调整节点参数：
   n_chat.isResponseAnswerText: (未设置) → false
     answerText 已被 answerNode 消费，关闭节点自身输出以避免重复回复
```

**取舍**：接了 `answerNode` 会失去流式效果（`answerNode` 走 `fastAnswer` 一次性输出）。
如果要流式，就不要接 `answerNode`，让 `chatNode` 直接输出。

### 重复引用检测

多个 `answerNode` 引用同一个输出时，校验器会判断它们是否互斥：

| 情况 | 判定 | 结果 |
|---|---|---|
| 同一路径上两个 answer 引用同一输出 | 会同时执行 | ❌ ERROR，拒绝部署 |
| 分属同一 classify 的不同分支 | 互斥，一次只走一条 | ⚠️ WARNING，可忽略 |
| 各自引用不同的 chat 输出 | 无冲突 | 通过 |

错误示例：

```
ERROR: 多个 answerNode 引用同一输出 n_chat:answerText（n_a1, n_a2），
这些节点可能同时执行，导致同一条回复输出多次。
请只保留一个，或让它们挂到互斥的分支上
```

判定方法：从每个 answerNode 向上游回溯，收集途经的分支选择
（`sourceHandle` 为 `-source-<key>` 的边）。若两个节点经过同一 classify
下的不同 key，则互斥。

## 错误契约（agent 必读）

所有错误都是结构化 envelope，**`hint` 就是操作指令，`action_required` 决定你该做什么**：

```json
{
  "ok": false,
  "error": {
    "type": "platform",
    "subtype": "model_id_unavailable",
    "message": "当前团队没有任何应用配置过模型，无法提取 modelId",
    "hint": "请让用户完成：1) 打开任意应用 2) 拖入「AI 对话」节点 3) 选模型 4) 保存",
    "next_command": "fastgpt model id",
    "action_required": "user",
    "forbidden": "不要用 000000000000000000000000 或任意编造的 24 位 hex 冒充 modelId"
  }
}
```

**`action_required` 的三种值，决定你的行为**：

| 值 | 含义 | 你该做什么 |
|---|---|---|
| `self` | 你能解决 | 执行 `next_command` |
| `user` | 必须用户操作 | **把 `hint` 原文发给用户，结束本轮**，不要自己想办法绕 |
| `none` | 无法解决 | 上报 |

**`forbidden` 字段是硬性禁止**。看到它就不要尝试该做法，即使那样能让命令"通过"。

### 退出码

| 码 | category | 含义 |
|---|---|---|
| 10 | config | 未配置 |
| 11 | auth | 未登录 |
| 12 | permission | 权限不足 |
| 13 | resource | 资源不存在 |
| 14 | platform | 平台限制 |
| 15 | network | 网络异常 |
| 2 | validation | 校验失败 |
| 1 | usage | 用法错误 |

## 扫码登录：Split-Flow

**不要在单轮里阻塞等待用户扫码** —— 你的中间输出用户看不到。

```bash
# 第一轮：立即返回，不阻塞
fastgpt auth scan --no-wait
# → {"ok":true, "sessionId":"9460", "url":"https://.../login",
#    "hint":"把这条消息发给用户并结束本轮",
#    "nextCommand":"fastgpt auth scan --wait --session-id 9460",
#    "action_required":"user"}

# 结束本轮，等用户回复「扫好了」

# 第二轮：确认
fastgpt auth scan --wait --session-id 9460
```

浏览器在 `--no-wait` 后会保持打开（detached），第二轮能重连。

## agent 标准动作

按这个顺序做，不要跳步：

0. `doctor` —— 先跑这个，确认能不能干活
0.5 `info` —— 看清家底（成员数、工作流数、知识库数、配额、权限）
1. `auth whoami` 确认身份、拿 teamId/tmbId
2. `wf get <任意已有应用>` 提取 `<LLM_MODEL_OBJECT_ID>`（不要猜）
3. `ds list --all` 拿知识库 ID（如果要用 RAG；嵌套在文件夹里的库只有 `--all` 才列得出）
4. 写 DSL 文件
5. `wf lint xxx.json --fix fixed.json` —— 离线先把能自动修的修掉
6. `wf verify fixed.json` —— **影子应用跑全链路验收，通过才算合法**（有 issue 就改 DSL，不要绕过）
7. `wf build fixed.json` 写进目标应用；已有 appId 时也可以 `wf verify fixed.json --appId <id>` 直接对生产验
8. `chat run --appId <id> -q "测试问题" --detail` 验证真的能跑

## 自检清单（交付前必过）

- [ ] 我没有手写任何 `nodeId` / `sourceHandle` / `flowNodeType`
- [ ] `wf lint --fix` 后 issues 清零，或剩下的都是 manual 且我已逐条改完
- [ ] `wf verify` 全链路通过（`verdict: all_passed`），warnings 也看过
- [ ] modelId 是 24 位 hex，不是我猜的模型名
- [ ] 我用 `chat run` 实跑过，`trace` 显示走了预期节点
- [ ] 我拉回 `wf get` 确认节点数、连线数和预期一致

任何一条不满足，说明流程有问题。

## 前置：认证

**首次使用或 cookie 失效（7 天）时会自动引导**，任意命令触发：

```
未登录或登录已失效，请选择登录方式：
  1) 账号密码登录
  2) 打开浏览器扫码（微信/企业微信账号）

```

两种方式也可直接指定：

```bash
# 密码登录
fastgpt auth login --user 138xxxx --pass '明文密码'

# 扫码登录（自动开浏览器 + 抓 httpOnly cookie）
fastgpt auth scan
```

**没有第三条路**。token 是这两种登录方式的结果，不是一种输入。
不要去找 token、不要复用别人的 cookie、不要从浏览器手工复制。

验证：

```bash
fastgpt auth whoami    # 返回 _id / username / team
```

### agent 调用时的行为

非 TTY 环境（脚本/agent）不会卡在交互提示，直接返回带指引的错误：

```json
{
  "ok": false,
  "error": {
    "type": "auth",
    "subtype": "not_logged_in",
    "message": "未登录或登录已失效",
    "hint": "运行 fastgpt init（首次使用），或 fastgpt auth login --user <账号> --pass <密码>，扫码账号用 fastgpt auth scan。",
    "next_command": "fastgpt init",
    "action_required": "user",
    "forbidden": "不要跳过登录直接写 DSL —— 未登录时 modelId 无法校验，产出的一定是跑不起来的半成品"
  }
}
```

agent 应根据这个提示选择：有密码 → `auth login`；扫码账号 → `auth scan`（会弹出浏览器，需要用户配合）。

执行中途 cookie 过期也会自动触发重新认证并重试一次。

## 核心：三个必知概念

### 1. modelId 是 ObjectId，不是模型名

```bash
fastgpt model list --type llm     # 只能看到名字
```

真实的 `modelId` 形如 `<LLM_MODEL_OBJECT_ID>`（24 位 hex）。获取方式：

```bash
# 从已有应用的节点里取
fastgpt wf get <appId> | grep -o '"modelId"[^,]*'
```

**传模型名会失败**，发布时报 `Model model is unavailable`。

### 2. 连线 handle 不要手写

用 `edge()` 生成的格式永远正确。规则：

```
普通输出  {nodeId}-source-right
分支输出  {nodeId}-source-{branchKey}    ← type 在前，不是 key 在前
普通输入  {nodeId}-target-left
```

常见的错：`n_classify-kb-source-right`（顺序反了，UI 不渲染）。

在 DSL 里只写 `["源节点","目标节点","分支key?"]`，CLI 自动算。

### 3. 引用型输入必须 selectedType=reference

`value` 是 `["nodeId","outputId"]` 数组时，`selectedType` 必须为 `"reference"`，否则 UI 显示空白。

节点构造器（`lib/nodes.mjs`）已自动处理，不要手工拼 inputs。

## 命令速查

不知道敲什么就现查，别在文档里找 —— 命令的真源是 CLI 自己：

```bash
fastgpt help                 # 全部命令分组
fastgpt help wf              # 某组下的子命令
fastgpt help wf build        # 单条命令的 flags / 输出字段 / 示例
fastgpt start                # 我不知道下一步该做什么
```

下面只列高频路径，**完整参数一律以 `--help` 为准**（这里不重复维护第二份）。

```bash
# 认证 / 自检
fastgpt init --preset cn
fastgpt doctor
fastgpt auth scan --no-wait                 # 第一轮；--wait --session-id <id> 第二轮

# 模型（modelId 必须是 24 位 ObjectId，model list 只有名字）
fastgpt model id

# 应用 / 发布渠道
fastgpt app list
fastgpt app create --name "我的工作流" --type advanced
fastgpt app share create --appId <id> --name "对外分享" --type share|iframe|apikey

# 工作流（全链路见「交付前的唯一入口：wf verify」）
fastgpt wf lint <dsl.json> --fix fixed.json    # 离线查 + 自动修
fastgpt wf check <dsl.json>                    # 只校验不落库（= 老写法 build --dry-run）
fastgpt wf verify <dsl.json>                   # 影子应用跑全链路，跑完即删
fastgpt wf build <dsl.json>                    # 写库并发布（默认发布）
fastgpt wf get <appId> --out wf.json           # 导出线上 DSL

# 知识库
fastgpt ds list --all                          # 必须加 --all，否则看不到文件夹内嵌套库
fastgpt ds create --name "知识库名"
fastgpt ds add-file <datasetId> ./doc.pdf
fastgpt ds add-batch <datasetId> ./docs --ext pdf,md   # 批量（递归 + 过滤 + 并发）
fastgpt ds collections <datasetId>             # 文档列表
fastgpt ds training <collectionId>             # done=true 才能检索
fastgpt ds search <datasetId> "查询词"          # 检索召回测试
fastgpt ds perm <datasetId> on                 # 开启文档级权限

# 集合标签（商业版 v4.17.1+）
fastgpt ds tag list <datasetId>
fastgpt ds tag create <datasetId> --tag 文档分类 --type string|number|datetime|array
fastgpt ds tag set <datasetId> <collectionId> --tag 文档分类 --value 合同审核
fastgpt ds tag batch <datasetId> --ids id1,id2 --tag 保密等级 --value 内部 [--append]

# 运行
fastgpt apikey create --name cli
fastgpt chat run --appId <id> -q "问题" --detail
```

### 权限速查

权限值 `1管理 2写 4读`，相加：读写=6、只读=4、全权=7、传 0 移除。

```bash
fastgpt perm dataset <datasetId> --set tmbId:6         # 知识库
fastgpt perm collection <collectionId> --set tmbId:6   # 单个文档（需先 ds perm on）
fastgpt perm app <appId> --set tmbId:6 [--del tmbId]   # 应用
fastgpt perm member [--search 张] [--del|--restore|--rename]   # 团队成员，列表里有 tmbId
fastgpt perm team --set tmbId:4                        # 团队级能力边界
fastgpt perm invite --create --expires 7d --limit -1   # 邀请链接是成员唯一加入方式
```

> ⚠️ collaborators 是「完整列表」语义，不是增量。CLI 已自动先查现状再合并；
> 直接调 API 时只传新成员等于把 admin 删掉，会报 `can_not_edit_admin_permission`。

## 工作流 DSL

> `"publish": true` 是默认行为（不写就是 true）。**只有要存草稿才显式写 false** ——
> 草稿状态下 `chat run` 会一直等到超时，因为对话接口只认已发布版本。

最小可用示例（意图识别 + 知识库问答 + 闲聊双分支）：

```json
{
  "appId": "<APP_ID>",
  "versionName": "v1",
  "publish": true,
  "nodes": [
    { "type": "start", "id": "n_start" },
    { "type": "classify", "id": "n_classify",
      "modelId": "<OBJECT_ID>",
      "prompt": "判断问题属于知识库问答还是闲聊",
      "question": "n_start:userChatInput",
      "branches": [
        { "key": "kb", "label": "知识库问答" },
        { "key": "chat", "label": "闲聊" }
      ] },
    { "type": "datasetSearch", "id": "n_search",
      "datasets": ["<datasetId>:知识库名"],
      "question": "n_start:userChatInput" },
    { "type": "chat", "id": "n_chat",
      "modelId": "<OBJECT_ID>",
      "prompt": "依据知识库回答",
      "question": "n_start:userChatInput",
      "quoteQA": "n_search:quoteQA" },
    { "type": "answer", "id": "n_answer", "content": "n_chat:answerText" },
    { "type": "chat", "id": "n_chat2",
      "modelId": "<OBJECT_ID>", "prompt": "友好闲聊",
      "question": "n_start:userChatInput" },
    { "type": "answer", "id": "n_answer2", "content": "n_chat2:answerText" }
  ],
  "edges": [
    ["n_start", "n_classify"],
    ["n_classify", "n_search", "kb"],
    ["n_search", "n_chat"],
    ["n_chat", "n_answer"],
    ["n_classify", "n_chat2", "chat"],
    ["n_chat2", "n_answer2"]
  ]
}
```

**引用简写**：`"n_start:userChatInput"` 会自动转成 `["n_start","userChatInput"]`。
**知识库简写**：`"ID:名称"` 会自动展开为完整 dataset 对象。

### 内置节点类型清单

`start` `chat` `agent` `classify` `datasetSearch` `answer` `readFiles` `contentExtract`
`ifElse` `textConcat` `http` `code` `toolCall` `pluginInput` `pluginOutput` `pluginModule`
`parallelRun` `loopStart` `loopEnd` `variableUpdate` `raw`

单个节点的完整规格：`fastgpt schema <类型>`（如 `fastgpt schema code`）。

### 不在清单里怎么办 —— 用 `raw`，不要绕开 CLI

如果需要的节点没构造器（如 `userSelect`、平台新出的节点），
用 `raw` 直接传完整节点 JSON。它仍会走校验和保存，不会让你掉进那些坑：

```json
{
  "type": "raw",
  "id": "n_custom",
  "node": {
    "flowNodeType": "userSelect",
    "name": "用户选择",
    "avatar": "core/workflow/template/userSelect",
    "position": { "x": 300, "y": 0 },
    "showSourceHandle": true, "showTargetHandle": true,
    "inputs": [ ... ],
    "outputs": [ ... ]
  }
}
```

`raw` 会自动帮你做的：
- 补 `nodeId` / `position` / `inputs` / `outputs` 默认值
- 检测到 `value` 是 `[nodeId, outputId]` 数组时自动设 `selectedType: "reference"`
- 仍然参与 handle 校验、引用校验、孤立节点检查

**注意**：`raw` 的连线仍要在 `edges` 里手写，但 handle 由 `edge()` 生成，不用自己拼。
分支节点的 `sourceHandle` 写分支 key 即可（如 `["n_custom","n_next","branchKey"]`）。

### 常用节点关键参数

（完整规格一律查 `fastgpt schema <类型>`，这里只列最容易写错的几个）

| type | 说明 | 关键参数 |
|---|---|---|
| `start` | 流程开始 | 无 |
| `chat` | AI 对话 | `modelId`, `prompt`, `question`, `quoteQA?` |
| `classify` | 意图识别 | `modelId`, `branches[{key,label}]`, `question` |
| `datasetSearch` | 知识库搜索 | `datasets[]`, `question` |
| `answer` | 指定回复 | `content`（引用或文本） |
| `ifElse` | 条件判断 | `conditions[]` |
| `textConcat` | 文本拼接 | `texts[]` |
| `http` | HTTP 请求 | `url`, `method` |
| `code` | 代码执行 | `code`, `language` |

## 工作流模式库

### 模式 A：纯知识库问答

```
start → datasetSearch → chat(quoteQA) → answer
```

### 模式 B：意图识别分流

```
start → classify ─[kb]→ datasetSearch → chat → answer
                └[chat]→ chat → answer2
```

### 模式 C：带条件判断

```
start → chat → ifElse ─[true]→ answer
                     └[false]→ answer2
```

## 校验阶段能拦下什么

`wf build` 在写库前自动校验，任一项不通过则退出码 2、不写库。
**下表就是 `issues[].code` 的全部可能值**，报错里看到哪个码就查哪一行：

| code | 查什么 | `fix` |
|---|---|---|
| `handle_format` | sourceHandle 形状错（应为 `{id}-source-<key>`） | auto |
| `handle_branch` | 分支 key 不在上游 classify 节点的 `branches[].key` 里 | **manual** |
| `handle_legacy_port` | 用的是旧版按输出 key 命名的 handle | auto |
| `handle_target` | targetHandle 不对（应为 `{id}-target-left`） | auto |
| `ref_node` | 引用了不存在的节点 | **manual** |
| `ref_output` | 引用了节点上不存在的输出（报错里会列可用值） | **manual** |
| `ref_type_mismatch` | 引用值类型与输入 valueType 不符 | auto |
| `ref_selected_type` | 是引用但 `selectedType` 不是 `reference` | auto |
| `var_undefined` | 引用了 `chatConfig.variables` 里未定义的全局变量 | **manual** |
| `bare_variable_ref` | prompt/code 里写了裸占位 `{{X}}` | auto |
| `bare_variable_undefined` | 裸占位 `{{X}}`，且 variables 里没定义 X | **manual** |
| `canedit_const_value` | `canEdit:true` 的输入存了常量 | **manual**（`--inline-consts` 可自动） |
| `addinputparam_null` | `system_addInputParam.value` 是 null | auto |
| `ifelse_valuetype_enum` | ifElse 的 `valueType` 不是 `input` / `reference` | auto |

`auto` 的跑一次 `wf lint --fix fixed.json` 就没了，`manual` 的必须改内容。

另有两类**不属于 validate**、但 build 会拦的检查：

| 检查 | 时机 | 行为 |
|---|---|---|
| modelId 真实性 | 部署前（需登录） | 格式不是 24 位 hex → 直接报错；格式对但不是本团队的 → `model_id_forged` |
| datasetId 真实性 | 部署前（需登录） | 文件夹 ID 或不存在 → `dataset_is_folder` / `dataset_not_found` |

## 回归测试

```bash
npm test    # 纯离线，不需要登录、不触网
```

覆盖：节点构造器与目录快照一致性、校验规则、错误契约字段、`_notice` 挂载、导入续跑。

改动构造器或校验器后先跑这个。

## 常见错误

| 现象 | 原因 | 处理 |
|---|---|---|
| UI 上节点间没有连线 | handle 格式错 | 用 `edge()` / DSL 数组，不要手写 |
| UI 上变量显示空白 | selectedType 是 textarea | 构造器已处理；手写时设为 reference |
| 发布报 `Model model is unavailable` | modelId 传了模型名 | 改用 24 位 ObjectId |
| 保存返回 200 但拉回是空 | 用了 `app/update` 或 `version/update` | 只有 `version/publish` 能存图形 |
| 两条分支同时执行 | 分支 handle 顺序反了 | `${nodeId}-source-${branchKey}` |
| `403 csrf_invalid` | 缺 CSRF 头 | CLI 已内置 `fastgpt-web-request: fastgpt` |

## 调试

`/api/core/workflow/debug` 在部分环境不返回（长挂），用流式对话代替：

```bash
fastgpt chat run --appId <id> -q "测试问题" --detail
```

输出：

```json
{
  "ok": true,
  "trace": ["running:意图识别", "running:知识库搜索", "running:AI 回复"],
  "answer": "……"
}
```

`trace` 能看出实际走了哪条分支，是验证分支互斥最快的办法。

## 知识库接入流程

```
建库 → 上传（文档/QA）→ 等训练 → 检索验证 → 接进工作流
```

### 批量上传

```bash
fastgpt ds add-batch "$DS" ./docs --ext pdf,md,docx --concurrency 3
```

递归子目录，跳过隐藏文件，`--ext` 过滤扩展名，`--concurrency` 控制并发（默认 3）。

输出汇总：

```json
{ "ok": true, "total": 12, "success": 12, "failed": 0, "results": [...] }
```

中文文件名已正确处理（内部用 RFC 5987 `filename*`，Node 原生 FormData 会乱码）。

### QA 模式

```bash
# 从文件导入（自动创建 QA 集合）
fastgpt ds add-qa "$DS" --file qa.json --name "HR FAQ"

# 单条
fastgpt ds add-qa "$DS" --q "试用期多久？" --a "3 个月"

# 追加到已有集合
fastgpt ds add-qa "$DS" --file more.json --collectionId <id>
```

`qa.json` 格式：

```json
[
  { "q": "试用期多久？", "a": "试用期 3 个月，表现优秀可提前转正。" },
  { "q": "年终奖怎么算？", "a": "按年度绩效系数乘以月薪，次年 1 月发放。" }
]
```

接口只支持逐条插入，CLI 自动循环，每 10 条打一次进度。

```bash
DS=$(fastgpt ds create --name "产品手册" | jq -r .datasetId)
fastgpt ds add-file "$DS" ./manual.pdf

# 训练是异步的，必须等 done=true，否则检索为空
until fastgpt ds training <collectionId> | grep -q '"done": true'; do sleep 5; done

# 验证召回，再进工作流
fastgpt ds search "$DS" "如何退款"
```

**关键：训练没完成时 `ds search` 返回 0 条，容易误判为"检索坏了"。**

`ds training` 输出里 `pending` 会显示卡在哪个队列（`chunk` / `index` / `auto`），`hint` 直接告诉你能否检索：

```json
{ "pending": { "index": 1 }, "done": false, "hint": "还在训练，检索会返回空，请继续轮询" }
```

**特别注意 `index` 队列**：分块完成后索引可能还在排队，此时 `fullTextRecall` 和 `embedding` 都查不到任何东西，要等 `index` 归零。

`ds search` 输出里的 `score` 已从数组 `[{type,value}]` 归一为数字，直接看分数即可。

## 发布渠道

三种 `--type`：

| type | 产出 | 用途 |
|---|---|---|
| `share` | `https://<base>/chat/share?shareId=xxx` | 对外分享链接，匿名可访问 |
| `iframe` | `...&iframe=true` | 嵌进自己网站 |
| `apikey` | 无 URL | 走 API 调用 |

```bash
fastgpt app share create --appId <id> --name "客户答疑" --type share
# → { "shareId": "...", "url": "<your-fastgpt-host>/chat/share?shareId=..." }
```

可选参数：

| 参数 | 作用 |
|---|---|
| `--qpm 1000` | 每分钟调用上限 |
| `--anonymous` | 允许匿名（默认开） |
| `--show-cite` | 显示引用来源 |
| `--show-status` | 显示节点运行状态 |
| `--show-fulltext` | 显示知识库全文 |
| `--can-download` | 允许下载源文件 |
| `--maxUsagePoints` | 积分上限，-1 不限 |

`--type apikey` 创建后不会给 URL，用于生成独立的 API 访问凭证。

删除要用 `_id`（`app share list` 返回的第一列），不是 `shareId`。

## 权限位

```
manage = 1   管理员
write  = 2   可写
read   = 4   可读

4 = 只读    6 = 读写    5 = 管理+读    7 = 全部
```

`tmbId` 从 `fastgpt perm member` 取，**不是 userId**。

## 环境变量

```
FASTGPT_BASE   服务地址（必填）
FASTGPT_USER   登录账号
FASTGPT_PASS   登录密码
FASTGPT_APP_KEY  应用 API Key（chat run 用）
```

凭证存于 `.fastgpt/cookies.json`，权限 600。

---

## 第三方知识库（apiDataset / API 知识库）

`type=apiDataset` 与普通 `dataset` 是两套东西：

| | dataset | apiDataset |
|---|---|---|
| 文件正文 | 存在 FastGPT | 留在外部服务，`/v1/file/content` 现拉 |
| 建库参数 | `ds create --name` | 必须再绑服务端 |
| 集合类型 | `file` / `virtual` | `apiFile`（带远端 `apiFileId`） |
| 导入入口 | `add-file` 上传 | `api-import` / `api-sync` 按远端 ID 拉 |
| 训练 | 异步，等 `done=true` | 同左，内容变化靠 `retrain` |

### 四种服务端（互斥，只给一种）

```bash
# 自定义 API 服务
fastgpt ds create --name "X" --type apiDataset --api-base https://kb.example.com --api-token TOKEN [--api-base-path /v2]

# 语雀
fastgpt ds create --name "X" --type apiDataset --yuque-user USER --yuque-token TOKEN [--yuque-base-path P]

# 飞书
fastgpt ds create --name "X" --type apiDataset --feishu-app-id A --feishu-secret S --feishu-folder F

# 钉钉
fastgpt ds create --name "X" --type apiDataset --dd-app-key K --dd-app-secret S --dd-user-id U \
  [--dd-operator-id O] [--dd-workspace-id W] [--dd-root-node R]
```

### 全流程

```bash
DS=$(fastgpt ds create --name "API文件知识库" --type apiDataset \
      --api-base https://kb.example.com --api-token TOKEN | jq -r .datasetId)

fastgpt ds api-info  "$DS"                      # 看绑了什么（authorization 服务端脱敏，返回空串属正常）
fastgpt ds api-config "$DS" --auto-sync on      # 开/关自动同步，或换 baseUrl
fastgpt ds api-files "$DS" --search 年报        # 远端文件树
fastgpt ds api-import "$DS" --file-id doc_123   # 单个文件 → 集合
fastgpt ds api-sync  "$DS" --depth 3            # 整个目录树递归导入（幂等，重复跑只补新增）
```

### 自定义 API 服务协议

外部服务必须实现，统一响应 `{success:boolean, message:string, data:any}`，
请求头 `Authorization: Bearer <api-token>`，超时 60s：

| 方法 | 路径 | 入参 | `data` |
|---|---|---|---|
| POST | `/v1/file/list` | `{searchKey?, parentId?}` | `[{id, name, type:'file'\|'folder', parentId, hasChild, updateTime, createTime}]` |
| GET | `/v1/file/detail` | `?id=` | `{id, name, type, parentId, hasChild, updateTime, createTime}` |
| GET | `/v1/file/content` | `?id=` | `{title?, content}` 或 `{title?, previewUrl}`（二选一） |
| GET | `/v1/file/read` | `?id=` | `{url}` |

骨架实现：`examples/api-dataset-server.mjs`

```bash
KB_DIR=./docs KB_TOKEN=TOKEN PORT=18080 node examples/api-dataset-server.mjs
cloudflared tunnel --url http://127.0.0.1:18080
```

### 五个必踩的坑

1. **SaaS 版填 `127.0.0.1` 一定连不上** —— 那是 FastGPT 服务端的回环。要么私有化部署，要么隧道/公网域名。
2. `apiCollection` 返回的是 `{successCount, failedCount}`，**没有 collectionId**，要 `ds collections` 反查。
3. 远端文件改名/内容变化不会自动生效：`api-sync` 只补新增，要更新跑 `ds retrain <collectionId>`。
4. `api-info` 里 `authorization` 显示空串是脱敏，不是丢了；`api-config` 不传 `--api-token` 不会清空已有 token。
5. 报 `Can not find api dataset server` = 库建好了但没绑服务端，或绑的服务端字段不合法（四种只能选一种）。

---

## 知识库类型全表（ds create --type）

| type | 说明 | 必填参数 | avatar |
|---|---|---|---|
| `dataset` | 普通库（默认） | — | commonDatasetColor |
| `folder` | 文件夹，只归类 | — | folderColor |
| `websiteDataset` | 网站同步库 | `--website-url` `--website-selector` | websiteDatasetColor |
| `apiDataset` | 第三方 API 库 | `--api-base --api-token` | externalDatasetColor |
| `feishu` | 飞书知识库 | `--feishu-app-id --feishu-secret --feishu-folder` | feishuDatasetColor |
| `yuque` | 语雀知识库 | `--yuque-user --yuque-token` | yuqueDatasetColor |
| `dingtalk` | 钉钉知识库 | `--dd-app-key --dd-app-secret --dd-user-id` | dingtalkDatasetColor |
| `externalFile` | 外部文件库（旧） | — | externalDatasetColor |

给了第三方服务端参数时 `--type` 可省略，CLI 自动推导（apiServer→apiDataset，yuqueServer→yuque …）。

`POST /core/dataset/create` 不收 `websiteConfig` / `chunkSettings`，CLI 建完会补一次 `POST /core/dataset/update`。

## 分块参数（容易踩坑）

服务端 `computedCollectionChunkSettings()` 里：

```js
if (chunkSettingMode === 'auto') {   // 默认就是这个
  chunkSplitMode = 'paragraph';
  chunkSize = 1000;                  // 强制覆盖
  indexSize = 512;                   // 强制覆盖
  chunkSplitter = undefined;
}
```

**只传 `--chunk-size` 不传 `--setting-mode` → 参数被静默丢弃。** CLI 已自动补 `custom`。

`qaPrompt` 只在 `trainingType=qa` 时保留，其它模式会被 `delete`。

## 集合类型与对应接口

| 集合 | 命令 | 接口 |
|---|---|---|
| 本地文件 | `ds add-file` / `add-batch` | `POST collection/create/localFile`（multipart） |
| 纯文本 | `ds add-text` | `POST collection/create/text` |
| 网页链接 | `ds add-link` | `POST collection/create/link` |
| 图片集 | `ds add-images` | `POST collection/create/images`（多文件 multipart） |
| CSV/Excel | `ds add-backup` | `POST collection/create/backup` / `template` |
| QA 对 | `ds add-qa` | `POST collection/data/pushData` 逐条 |
| 第三方文件 | `ds api-import` / `api-sync` | `POST collection/create/apiCollection[/V2]` |

## 单集合同步 vs 库级同步

```
ds sync <collectionId>   → POST /core/dataset/collection/sync
                           只重拉这一个集合的正文，不扫新增文件

ds api-sync <datasetId>  → 拉完整远端树 + syncPlan 差量
                           新增/改名/移动/删除全覆盖

自动同步                 → BullMQ 每日 scheduler，repeatDuration = 24h
                           autoSync=true 才生效，首次在开启后 24 小时
```

排查“新文件没进来”的顺序：① 远端 `ds api-files` 能不能看到 ② 服务端 `/v1/file/list` 有没有按扩展名过滤 ③ 二进制文件 MIME 对不对（错 MIME → 集合建了但 `errors.parse=1`、数据块 0 条）。
