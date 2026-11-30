// ── 给 AI agent 的提示（读到这段就停下） ────────────────────────
// 你在读源码来推断 CLI 行为？停下。源码是内部实现，与线上服务端行为并不等价
// （服务端会 migration / strip 字段，很多「看着对」的写法实际会被丢弃）。
// 要看能力请用：
//   fastgpt help --brief      全部意图入口（读这个只要 1.6KB）
//   fastgpt schema <节点>      节点字段 / 枚举 / 示例
//   fastgpt context --brief   本实例支持哪些节点、哪些只能 node.raw()
//   fastgpt doctor            环境自检（地址 / 登录 / API Key / 模型 / 知识库）
//   fastgpt apikey show       当前 key 从哪读的、属于哪个实例
// 报错信封里已带 hint + next_command，照做即可。
// 如果是某条报错让你读不懂才来这里：把那条报错原样告诉用户，不要靠读源码猜。
// ────────────────────────────────────────────────────────────────────────
// 提交工作流到 FastGPT 的请求体构造
//
// 为什么单独抽出来：`/api/core/app/version/publish` 的两个开关在服务端是**互斥**的，
// 而 CLI 以前一次调用同时传它们，导致发布从来没真正发生。
//
// 服务端语义（projects/app/src/pages/api/core/app/version/publish.ts）：
//     if (autoSave) {
//       ...只写 isAutoSave 草稿...
//       return;                        ← 直接 return，isPublish 被完全忽略
//     }
//     ...创建发布版（publishedVersionId 指向它）...
//
// 所以：
//   · 画布读的是草稿（app.nodes / isAutoSave 版本）→ 需要一次 autoSave 调用
//   · OpenAPI 运行时读的是发布版（publishedVersionId）→ 需要一次 isPublish 调用
//   · 两个都要，就必须分两次请求，且顺序不能反：
//     先草稿（画布立刻可见），再发布（运行时可读到同一份内容）。
//
// 症状对照：只传 { isPublish: true, autoSave: true } 时
//   → 返回 200、画布变了、`version/latest` 却还是旧版本、OpenAPI 跑的是旧参数。
export function publishRequestBodies({ nodes, edges, chatConfig, version, versionName, publish = true }) {
  const base = { nodes, edges, chatConfig, version, versionName };
  const bodies = [{ ...base, isPublish: false, autoSave: true }];
  if (publish) bodies.push({ ...base, isPublish: true, autoSave: false });
  return bodies;
}
