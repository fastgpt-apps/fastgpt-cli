# fastgpt-cli v2 Agent 使用协议（<2KB 极简版）

> 所有命令默认输出结构化 JSON（失败返回非零退出码 + `error.hint` + `error.next_command`）。
> 不要猜测参数、不要翻源码——任何命令与节点都可通过以下 4 个离线自省入口 100% 获取精确契约。

## 1. 必用 4 条元自省入口

- `fastgpt status` — 检查当前账号、登录态、DSL 版本快照并获取下一步 `next`
- `fastgpt help [domain]` — 极简域路由（`env` / `wf` / `kb` / `run` / `iam`）
- `fastgpt describe <cmd>` — 获取任意命令或主管道的精确参数、枚举、示例与 Stage 清单
- `fastgpt schema [nodeType]` — 离线获取 36 个工作流节点字段、引用与示例（自动叠加当前实例版本快照）

## 2. 两大主管道（支持 `--until` / `--skip` / `--only` 切片，且每步均可独立调用）

1. **工作流交付主管道**：`fastgpt wf ship <file|-> [--app <id> | --shadow]`
   - 串联：`wf lint`（离线）→ `wf check`（ID 校验）→ `wf push`（发布）→ `wf diff`（落库核对）→ `wf test`（真跑断言）→ `wf ui`（画布）
   - 独立复测某一步：`fastgpt wf test <appId> -q "测试问题"`；版本回滚：`fastgpt wf ver ls|diff|rollback <appId>`
2. **知识库入库主管道**：`fastgpt kb ingest <kbId> <file|dir|url...>`
   - 串联：`kb plan`（离线预览）→ `kb upload`（自动路由）→ `kb tag`（打标）→ `kb wait`（等训练+召回验证）

## 3. 省 Token 最佳实践

- 全局附加 `--compact`（单行 JSON）与 `--fields a,b`（字段投影）
- `wf get <appId>` 默认去除 UI 坐标噪声，可用管道直连：`fastgpt wf get <id> | ... | fastgpt wf ship - --app <id>`
- 遇 `error.dead_end: true` 立即停止重试并向用户汇报 `error.hint`
