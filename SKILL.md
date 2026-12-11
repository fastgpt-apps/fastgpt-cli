# fastgpt-cli v2 Agent 协议（<2KB）

> 全 JSON 输出，失败带 `error.hint` 与 `error.next_command`。勿猜参数或翻源码，优先走 4 条离线自省入口。

## 1. 离线自省入口

- `fastgpt status` — 检查账号、登录态、DSL 版本与 `next`
- `fastgpt help [domain]` — 域路由（`env` / `wf` / `kb` / `run` / `iam`）
- `fastgpt describe <cmd>` — 命令/主管道参数 Schema 与 Stage 清单
- `fastgpt schema [nodeType]` — 36 节点字段、引用与示例

## 2. 主管道、工具、分享与目录（支持 `--until`/`--skip`/`--only`）

1. **工作流交付**：`fastgpt wf ship <file|-> [--app <id>|--new|--shadow] [--parent <路径>]`
   - `wf lint` → `wf check [--probe-model]` → `wf push [--verify-draft]` → `wf diff` → `wf test` → `wf ui`
   - **三类工具**：`wf tool ls|inspect|create-mcp|create-http|test`（`toolCall` 挂载用 `["n_tc","n_tool","selectedTools"]`）
   - **分享/引导/目录**：`wf share ls|create|update|rm` / `wf guide ls|add|sync|clear` / `wf mkdir|mv` / `wf schedule` / `wf ver`
2. **知识库**：`fastgpt kb ingest <kbId> <file|dir|url...>`（`plan`→`upload`→`tag`→`wait`）；`kb mkdir|mv` / `kb search --search-mode mixedRecall --tag-filter`
3. **模型与权限**：`env model ls|id [--probe] [--video]` / `env key reuse [acc]` / `iam access [ls] <kb|doc|app> <id> [--copy-from <id>]`

## 3. 运行、免登实测与省 Token

- 已登录运行：`fastgpt run <appId> -q "…" [--vars '{}'] [--file-local ./a.md] [--auto-key] [--trace]`（失败自动并发 `log-check`+`ui-check`）
- 无登录分享测试：`fastgpt run --share <shareId> [--auth-token <tok>] [--vars '{}'] -q "…"`（无 Cookie 实测 `outLink/init` + `v2/chat`）
- 批量与省 Token：`run batch --ids-file ids.txt --parallel 5 --out r.jsonl [--resume]`；`--compact` / `--fields a,b`；遇 `dead_end: true` 停手汇报
