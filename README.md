# fastgpt-cli v2

面向开发者与 AI Agent 的 FastGPT 全链路命令行工具（TypeScript + Bun / Node.js 双运行时）。

- **全 JSON 契约**：所有命令输出结构化 JSON，失败携带 `error.hint` 与 `error.next_command`。
- **主管道派生原子子命令**：两条主管道（`wf ship` / `kb ingest`）支持 `--until` / `--skip` / `--only` 切片，每个阶段都可作为独立命令单步复跑。
- **离线自省**：`help` / `describe <cmd>` / `schema [node]` 全部离线零延迟，覆盖全部 36 种 FastGPT 工作流节点。
- **多实例隔离**：账号凭证、OpenAPI Key、模型缓存与 DSL 版本快照全部按账号独立隔离存储于 `~/.fastgpt/`。

---

## 安装

### 方式 1：Node.js 全局安装（推荐，Node 18+ 开箱即用）

```bash
npm install -g github:fastgpt-apps/fastgpt-cli
fastgpt -v
```

### 方式 2：Bun 编译为本地独立二进制（启动最快、零运行时依赖）

```bash
git clone https://github.com/fastgpt-apps/fastgpt-cli.git
cd fastgpt-cli
bun install
bun run install:local   # 编译并安装到 ~/.local/bin/fastgpt
fastgpt -v
```

> **运行时说明**：常规全部命令（`env` / `wf` / `kb` / `run` / `iam`）同时支持 **Node.js 18+** 与 **Bun**；涉及本地 Chrome 无头浏览器的 `env login --scan` 与 `wf ui` 需要本机安装 Chrome，且推荐使用 **Bun**（或 **Node.js >= 22** 以支持全局 WebSocket）。

---

## 快速上手

```bash
# 1. 初始化服务地址（支持 cn / global / local 预设，或 --base 指定私有化地址）
fastgpt env init --preset cn
# 私有化示例：
fastgpt env init --base http://192.168.1.10:3000 --user root --pass '<password>'

# 2. 登录（支持密码登录、交互登录或 Chrome 扫码）
fastgpt env login --user <账号> --pass <密码>
fastgpt env login --scan

# 3. 查看环境状态与下一步建议
fastgpt status

# 4. 离线自省（查看命令参数与 36 节点 Schema）
fastgpt help
fastgpt describe wf ship
fastgpt schema chat
```

---

## 五大域命令速查

| 域 | 核心命令 | 能力 |
|---|---|---|
| **元自省** | `status` / `help` / `describe` / `schema` | 环境体检、域路由、精确参数 Schema、36 节点契约 |
| **`env`** | `env init` / `login` / `logout` / `account` / `key` / `model` / `dsl` | 多实例账号隔离、OpenAPI Key 创建与同实例复用（`env key reuse`）、24 位 `modelId` 与多模态能力目录（含 `--probe` 通道探活）、DSL 版本快照 |
| **`wf`** | `wf ship`（`lint → check → push → diff → test → ui`） / `wf tool` / `wf share` / `wf guide` / `wf mkdir` / `wf mv` / `wf schedule` / `wf ver` / `wf ls` / `wf get` / `wf rm` | 工作流静态校验与草稿防覆盖、三类工具创建挂载与单测、免登录分享链接（`wf share`）、输入引导词库同步（`wf guide`）、文件夹归档与移动、定时与版本管理 |
| **`kb`** | `kb ingest`（`plan → upload → tag → wait`） / `kb ls` / `kb mkdir` / `kb mv` / `kb get` / `kb create` / `kb update` / `kb doc` / `kb search` / `kb rm` | 文件/目录/图片/表格/URL/文本自动路由入库、按路径管理文件夹与批量移动、标签维度 CRUD 与批量打标、混合召回与标签过滤检索测试（`--search-mode` / `--tag-filter`） |
| **`run`** | `run`（含 `--share` 免登录模式） / `run upload` / `run batch` / `run logs` / `run trace` | OpenAPI 对话、无 Cookie 免登录分享页端到端实测、本地文件免隧道直传、单进程并发批量与断点续跑、日志失败分级与节点轨迹 |
| **`iam`** | `iam access`（含 `ls` 兼容与 `--copy-from`） / `iam member` | 应用/知识库/文档协作者权限读写与一键复制继承、团队成员管理 |

---

## 常用实战示例

### 工作流交付与定时执行

```bash
# 一键端到端交付（影子应用试跑并在结束后自动清理）
fastgpt wf ship examples/dsl-basic.json --shadow

# 创建并测试工具工作流（type: plugin，含 pluginInput 自动识别，支持 --vars 验证 pluginOutput）
fastgpt wf ship examples/dsl-plugin.json --vars '{"a":7,"b":6}'

# 三类工具（工作流 / MCP 工具集 / HTTP 工具集）统一管理与独立单测
fastgpt wf tool ls --all
fastgpt wf tool create-mcp --name 高德地图 --url https://.../mcp
fastgpt wf tool create-http --file examples/http-tools.json
fastgpt wf tool inspect <appId>
fastgpt wf tool test <appId|mcp-id/name|http-id/name> --params '{"city":"苏州"}'

# 更新已有应用并同步配置云端定时触发（走 FastGPT 原生 scheduledTriggerConfig）
fastgpt wf push wf.json --app <appId> -m "更新分类提示词" --cron "0 */5 * * *" --cron-tz Asia/Shanghai

# 单独查询 / 修改 / 关闭应用定时配置（不动节点与连线）
fastgpt wf schedule <appId>
fastgpt wf schedule <appId> --cron "0 9 * * 1-5" --tz Asia/Shanghai --prompt "每日巡检"
fastgpt wf schedule <appId> --off

# 创建应用/工具文件夹并直接归档发布或批量移动（支持路径、folderId 与 "/" 根目录，前置拦截类型错配）
fastgpt wf mkdir 生产使用
fastgpt wf mkdir 生产使用-工具 --type toolFolder
fastgpt wf push wf.json --name 合同助手 --parent 生产使用
fastgpt wf mv --ids <id1>,<id2> --to 生产使用
fastgpt wf ls --parent 生产使用

# 导出工作流（默认裁剪 UI 坐标噪声，节省约 55% 上下文）
fastgpt wf get <appId> --out wf.json
```

### 对话执行、本地文件直传与批量处理

```bash
# 本地文件直传 FastGPT 会话存储并执行工作流（无返回或报错时自动静默执行日志节点诊断与画布 ui-check）
fastgpt run <appId> -q "请总结这份文档" --file-local ./doc.md --timeout 300

# 单进程并发批量执行 + 自动重试 + JSONL 断点续跑
fastgpt run batch <appId> --ids-file ids.txt --var-key docId -q "处理文档 {{id}}" --parallel 5 --retry 2 --out res.jsonl
fastgpt run batch <appId> --ids-file ids.txt --var-key docId -q "处理文档 {{id}}" --out res.jsonl --resume

# 线上日志下钻分级（穿透服务端 errorCount 盲区，区分 empty_failed / partial_with_error / ok）
fastgpt run logs <appId> --days 1 --trace
fastgpt run logs <appId> --days 7 --outcome empty_failed

# 查看单次对话的节点与插件子链路执行轨迹
fastgpt run trace <appId> <chatId> [dataId]
```

### 知识库入库与批量打标

```bash
# 自动路由入库 + 打标 + 等训练 + 召回验证
fastgpt kb ingest <kbId> ./docs --ext pdf,md --pairs "文档类型=技术文档,来源=研发" -q "报销流程"

# 从 ID 文件分批补标签（自动解析维度名到 tagId 与 tagType，支持 --dry-run 预览）
fastgpt kb tag set <kbId> --ids-file ids.txt --pairs "文档类型=技术文档,来源=企微" --mode add --dry-run

# 知识库文件夹创建、指定目录建库与批量移动
fastgpt kb mkdir 生产使用
fastgpt kb create --name 合同制度库 --parent 生产使用
fastgpt kb mv --ids <kbId1>,<kbId2> --to 生产使用
```

---

## AI Agent 省 Token 约定

- 给 AI Agent 挂载提示词时，只需引用极简协议文件 [SKILL.md](./SKILL.md)（< 2KB），无需加载源码。
- 所有命令支持全局 `--compact`（单行压缩 JSON）与 `--fields a,b`（字段投影）。
- 架构设计详见 [docs/v2-design.html](./docs/v2-design.html)。

---

## 开发与测试

```bash
bun install              # 安装依赖
bun test                 # 运行全量单元测试
bun run typecheck        # TypeScript 严格类型检查
bun run build:node       # 重新构建 Node.js 兼容入口 bin/fastgpt.mjs
bun run install:local    # 编译并安装本地独立二进制 ~/.local/bin/fastgpt
```

## 版本说明

- **v2.0.0**：全面重构为 TypeScript + Bun/Node 双运行时架构，详见上方命令清单。
- **v1 归档**：旧版 Node.js 0.4.2 代码已完整保留在 Git Tag `v0.4.2-v1`（`git checkout v0.4.2-v1` 可随时查阅）。

## License

[MIT](./LICENSE)
