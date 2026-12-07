# 示例工作流 DSL

两个可直接改用的工作流定义。把占位符替换成你自己的真实 ID 后，即可离线校验并一键交付：

```bash
fastgpt wf lint examples/dsl-basic.json              # 离线静态校验
fastgpt wf ship examples/dsl-basic.json --shadow     # 影子应用端到端验证（自动清理）
fastgpt wf push examples/dsl-basic.json --app <id>   # 更新已有应用并发布
```

## `dsl-basic.json`

意图识别分流：

```
流程开始 → 意图识别 ─[知识库问答]→ 知识库搜索 → AI 回复 → 指定回复
                    └[闲聊]      → 闲聊回复   → 闲聊输出
```

需要替换：
- `<YOUR_APP_ID>`：目标应用 ID（新建时可不填或走 `--shadow`）
- `<YOUR_LLM_MODEL_OBJECT_ID>`：24 位模型 ObjectId（运行 `fastgpt env model id` 获取）
- `<YOUR_DATASET_ID>`：知识库 ID（运行 `fastgpt kb ls --all` 获取，含子文件夹）

## `dsl-contract-review.json`

合同审查工作流，用户上传文件后自动解析、审查并输出结构化结果：

```
流程开始(收文件) → 文件解析 → AI 审查+批注 → 内容提取(结构化) → 指定回复
```

需要替换：
- `<YOUR_APP_ID>`
- `<YOUR_LLM_MODEL_OBJECT_ID>`

## `dsl-loop.json`

顺序循环容器最小可运行示例（`loopRun` + `loopRunStart` + 自定义输出 `outputs`），零外部依赖可直接 `--shadow` 试跑：

```bash
fastgpt wf ship examples/dsl-loop.json --shadow --skip ui -q "go"
```

> **循环容器连边铁律**：外层只连 `上游 → 容器 → 下游`，内层只连 `循环起点 → 循环体 [→ loopEnd]`；禁止连 `容器 → 循环起点` 或 `循环体/loopEnd → 容器` 跨作用域闭环边。
> - `loopRun`（顺序循环）：起点用 `loopRunStart`（`currentItem` / `currentIndex` 0-based），**无 `loopEnd`**，通过容器 `outputs` 输出末轮快照给下游。
> - `parallelRun`（并发循环）：起点用 `loopStart`（`loopStartInput` / `loopStartIndex` 1-based），末尾必须接 `loopEnd`，自动汇总 `parallelSuccessResults` / `parallelFullResults` / `parallelStatus`。

## `dsl-plugin.json` 与 `dsl-tool-workflow.json`

工具工作流（`type: "plugin"`）与工具调用节点挂载（`toolCall --selectedTools--> pluginModule`）完整闭环示例：

```bash
# 1. 创建并发布工具工作流（自动识别 pluginInput 为 plugin 类型，--vars 直接测试 pluginOutput）
fastgpt wf ship examples/dsl-plugin.json --vars '{"a":7,"b":6}'

# 2. 查看已有工具工作流 appId（复制后填入 dsl-tool-workflow.json 的 <YOUR_PLUGIN_APP_ID>）
fastgpt wf ls --type plugin

# 3. 交付挂载了该工具的主工作流（wf check 会自动在线校验 pluginModule 必填入参）
fastgpt wf ship examples/dsl-tool-workflow.json --shadow -q "请用工具计算 13 乘以 9"
```

> **工具挂载边铁律**：`toolCall`（`tools`）挂载 `pluginModule` / `toolParams` / `tool` / `toolSet` / `stopTool` 时，简写边必须写三元组 `["n_tc", "n_tool", "selectedTools"]`（原生边 `sourceHandle` 与 `targetHandle` 均为 `"selectedTools"`）。

## `http-tools.json`（MCP / HTTP 工具集管理与三类工具统一单测）

```bash
# 查看全部自定义工具（工作流工具 / MCP 工具集 / HTTP 工具集）
fastgpt wf tool ls --all

# 创建或同步 MCP 工具集（自动从远程拉取 toolList）
fastgpt wf tool create-mcp --name 高德地图 --url https://.../mcp

# 创建 HTTP 工具集（支持手工 JSON / OpenAPI URL / 命令行单工具快捷创建）
fastgpt wf tool create-http --file examples/http-tools.json
fastgpt wf tool create-http --name 业务API --schema-url https://api.example.com/openapi.json

# 查看工具契约与可直接粘贴的挂载 DSL
fastgpt wf tool inspect <appId>

# 三类工具统一单测（自动识别工作流 plugin / MCP toolSet / HTTP httpToolSet）
fastgpt wf tool test <pluginAppId> --params '{"a":7,"b":6}'
fastgpt wf tool test mcp-<mcpAppId>/<toolName> --params '{"city":"苏州"}'
fastgpt wf tool test http-<httpAppId>/<toolName> --params '{"a":7,"b":8}'
```

> 挂载 MCP/HTTP 工具到主工作流时，DSL 只需写 `{ "id": "n_set", "type": "toolSet", "appId": "<id>" }` 或 `{ "id": "n_sub", "type": "tool", "appId": "mcp-<id>/<name>" }`，`wf push` 会自动调用服务端预览接口水合 `toolConfig`、入参和输出。

## 关于 `modelId`

`modelId` 是 24 位十六进制 ObjectId，不是模型名称。获取当前实例真实可用 `modelId`：

```bash
fastgpt env model id
```
