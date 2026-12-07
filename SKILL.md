# fastgpt-cli v2 Agent 使用协议（<2KB 极简版）

> 所有命令输出结构化 JSON（失败返回非零退出码 + `error.hint` + `error.next_command`）。
> 不要猜参数、不要翻源码——任何命令与节点都可通过以下 4 个离线自省入口获取精确契约。

## 1. 必用 4 条元自省入口

- `fastgpt status` — 检查当前账号、登录态、DSL 版本快照与下一步 `next`
- `fastgpt help [domain]` — 极简域路由（`env` / `wf` / `kb` / `run` / `iam`）
- `fastgpt describe <cmd>` — 获取任意命令或主管道的参数 Schema、示例与 Stage 清单
- `fastgpt schema [nodeType]` — 离线获取 36 个工作流节点字段、引用与示例

## 2. 两大主管道（支持 `--until` / `--skip` / `--only` 切片，每步均可独立调用）

1. **工作流交付**：`fastgpt wf ship <file|-> [--app <id> | --shadow]`
   - `wf lint` → `wf check` → `wf push`（支持 `--cron`）→ `wf diff` → `wf test` → `wf ui`
   - 定时执行：`fastgpt wf schedule <appId> [--cron "0 */5 * * *" --tz Asia/Shanghai | --off]`
   - 版本管理：`fastgpt wf ver ls|diff|publish|rollback <appId>`
2. **知识库入库**：`fastgpt kb ingest <kbId> <file|dir|url...>`
   - `kb plan` → `kb upload` → `kb tag`（自动解析 tagId/类型）→ `kb wait`

## 3. 运行、批处理与省 Token

- 单次对话 / 本地文件直传：`fastgpt run <appId> -q "…" [--file-local ./a.md] [--trace]`
- 并发批量执行 + 断点续跑：`fastgpt run batch <appId> --ids-file ids.txt --parallel 5 --out r.jsonl [--resume]`
- 失败分级与节点追踪：`fastgpt run logs <appId> --trace` / `fastgpt run trace <appId> <chatId> [dataId]`
- 省 Token：全局附加 `--compact` 与 `--fields a,b`；遇 `error.dead_end: true` 立即停止重试并汇报 `error.hint`
