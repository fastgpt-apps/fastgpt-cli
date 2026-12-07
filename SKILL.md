# fastgpt-cli v2 Agent 协议（<2KB）

> 全 JSON 输出，失败带 `error.hint` 与 `error.next_command`。勿猜参数或翻源码，优先走 4 条离线自省入口。

## 1. 离线自省入口

- `fastgpt status` — 检查账号、登录态、DSL 版本与下一步 `next`
- `fastgpt help [domain]` — 域路由（`env` / `wf` / `kb` / `run` / `iam`）
- `fastgpt describe <cmd>` — 命令与主管道参数 Schema 及 Stage 清单
- `fastgpt schema [nodeType]` — 36 个节点字段、引用与示例

## 2. 两大主管道（支持 `--until` / `--skip` / `--only`）

1. **工作流交付**：`fastgpt wf ship <file|-> [--app <id> | --shadow] [--type plugin --intro "…"]`
   - `wf lint` → `wf check`（含 `pluginModule` 在线入参校验）→ `wf push`（支持 `--cron`/`--type plugin`）→ `wf diff` → `wf test` → `wf ui`
   - 工具工作流：`pluginInput→…→pluginOutput` 自动建为 `plugin`；挂载用 `["n_tc","n_tool","selectedTools"]`；`wf ls --type plugin` 查列表
   - 定时 / 版本：`wf schedule <appId> [--cron … | --off]` / `wf ver ls|diff|publish|rollback <appId>`
2. **知识库入库**：`fastgpt kb ingest <kbId> <file|dir|url...>`
   - `kb plan` → `kb upload` → `kb tag` → `kb wait`

## 3. 运行、静默诊断与省 Token

- 单次对话 / 直传：`fastgpt run <appId> -q "…" [--vars '{"a":1}'] [--file-local ./a.md] [--trace]`
  - 无返回或报错时自动静默跑 `log-check`（筛报错节点）+ `ui-check`（查画布报错），可用 `--no-log-check` / `--no-ui-check` 关闭
- 批量并发：`fastgpt run batch <appId> --ids-file ids.txt --parallel 5 --out r.jsonl [--resume]`
- 日志轨迹：`fastgpt run logs <appId> --trace` / `fastgpt run trace <appId> <chatId> [dataId]`
- 省 Token：`--compact` 与 `--fields a,b`；遇 `error.dead_end: true` 立即停手汇报 `error.hint`
