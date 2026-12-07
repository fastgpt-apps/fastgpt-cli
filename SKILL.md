# fastgpt-cli v2 Agent 协议（<2KB）

> 全 JSON 输出，失败带 `error.hint` 与 `error.next_command`。勿猜参数或翻源码，优先走 4 条离线自省入口。

## 1. 离线自省入口

- `fastgpt status` — 检查账号、登录态、DSL 版本与下一步 `next`
- `fastgpt help [domain]` — 域路由（`env` / `wf` / `kb` / `run` / `iam`）
- `fastgpt describe <cmd>` — 命令/主管道参数 Schema 与 Stage 清单
- `fastgpt schema [nodeType]` — 36 个节点字段、引用与示例

## 2. 两大主管道与工具管理（支持 `--until` / `--skip` / `--only`）

1. **工作流交付**：`fastgpt wf ship <file|-> [--app <id> | --shadow] [--type plugin --intro "…"]`
   - `wf lint` → `wf check`（验 `modelId` + 工具契约）→ `wf push`（自动水合 `toolSet`/`tool`）→ `wf diff` → `wf test` → `wf ui`
   - **三类工具管理与单测**：`fastgpt wf tool ls|inspect|create-mcp|create-http|test`
     - 工作流工具：`pluginInput→…→pluginOutput` 自动建 `plugin`；挂在 `toolCall` 下用 `["n_tc","n_tool","selectedTools"]` 边
     - MCP / HTTP 工具集：`create-mcp` / `create-http` 创建同步；`wf tool test <id|mcp-id/name|http-id/name> --params '{...}'` 单测
   - 定时 / 版本：`wf schedule <appId> [--cron … | --off]` / `wf ver ls|diff|publish|rollback <appId>`
2. **知识库入库**：`fastgpt kb ingest <kbId> <file|dir|url...>`（`plan` → `upload` → `tag` → `wait`）

## 3. 运行、静默诊断与省 Token

- 单次运行：`fastgpt run <appId> -q "…" [--vars '{"a":1}'] [--file-local ./a.md] [--trace]`
  - 无返回或报错时自动静默跑 `log-check` + `ui-check`（`--no-log-check` / `--no-ui-check` 可关）
- 批量并发：`fastgpt run batch <appId> --ids-file ids.txt --parallel 5 --out r.jsonl [--resume]`
- 日志轨迹：`fastgpt run logs <appId> --trace` / `fastgpt run trace <appId> <chatId> [dataId]`
- 省 Token：`--compact` 与 `--fields a,b`；遇 `error.dead_end: true` 立即停手汇报 `error.hint`
