# fastgpt-cli v2 Agent 协议（<2KB）

> 全 JSON 输出，失败带 `error.hint` 与 `error.next_command`。勿猜参数或翻源码，优先走 4 条离线自省入口。

## 1. 离线自省入口

- `fastgpt status` — 检查账号、登录态、DSL 版本与 `next`
- `fastgpt help [domain]` — 域路由（`env` / `wf` / `kb` / `run` / `iam`）
- `fastgpt describe <cmd>` — 命令/主管道参数 Schema 与 Stage 清单
- `fastgpt schema [nodeType]` — 36 节点字段、引用与示例

## 2. 两大主管道、工具与目录管理（支持 `--until`/`--skip`/`--only`）

1. **工作流交付**：`fastgpt wf ship <file|-> [--app <id>|--shadow] [--type plugin] [--parent <路径|id>]`
   - `wf lint` → `wf check` → `wf push`（水合 `toolSet`/`tool`，`globalVariable` 自动合入 `chatConfig.variables`）→ `wf diff` → `wf test` → `wf ui`
   - **三类工具**：`wf tool ls|inspect|create-mcp|create-http|test`（`plugin` 挂 `toolCall` 用 `["n_tc","n_tool","selectedTools"]`；单测 `--params '{...}'`）
   - **目录与版本**：`wf mkdir <名> [--type toolFolder] [--parent <路径>]` / `wf mv <id|--ids a,b> --to <路径|id|/>` / `wf schedule` / `wf ver`
2. **知识库入库与目录**：`fastgpt kb ingest <kbId> <file|dir|url...>`（`plan`→`upload`→`tag`→`wait`）；`kb mkdir` / `kb mv --to <路径|id|/>` / `kb create --parent <路径>`

## 3. 运行、静默双诊与省 Token

- 单次运行：`fastgpt run <appId> -q "…" [--vars '{"a":1}'] [--file-local ./a.md] [--trace]`
  - 无返回或报错自动并发静默跑 `log-check` + `ui-check`（`--no-log-check` / `--no-ui-check` 可关）
- 批量与日志：`run batch --ids-file ids.txt --parallel 5 --out r.jsonl [--resume]` / `run logs --trace` / `run trace`
- 省 Token：`--compact` 与 `--fields a,b`；遇 `error.dead_end: true` 立即停手汇报 `error.hint`
