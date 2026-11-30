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
// 对话日志的失败归并：把「哪个会话的哪次运行、哪个节点报了什么错」提炼出来
//
// 为什么单独抽：定位线上报错要跨三层（会话列表 → 会话消息 → 单条运行轨迹），
// 纯函数化之后可以不联网就把归并逻辑测干净。
//
// 输入来自两个接口：
//   getRecords_v2 → records: [{ obj: 'Human'|'AI', dataId, time, errorMsg }]
//   getResData    → resDataById: { [dataId]: [{ nodeId, moduleName, moduleType, runningTime, error }] }

/**
 * @param {object} p
 * @param {Array} p.records            会话消息
 * @param {Record<string, Array>} p.resDataById  dataId → 节点轨迹
 * @param {number} [p.limit]           每个会话最多取几条失败消息（默认 10）
 * @returns {{failures:Array, byNode:Array}}
 */
export function extractFailures({ records = [], resDataById = {}, limit = 10 } = {}) {
  const failures = [];
  const byNode = new Map();

  for (const it of records) {
    if (it.obj !== 'AI') continue;
    const nodes = resDataById[it.dataId] || [];
    const failedNodes = nodes
      .filter(n => n.error)
      .map(n => ({
        nodeId: n.nodeId,
        name: n.moduleName || n.nodeId,
        type: n.moduleType || null,
        error: String(n.error).slice(0, 300),
        ...(n.runningTime !== undefined ? { runningTime: n.runningTime } : {}),
      }));

    // 消息级错误（服务端直接写 errorMsg）与节点级错误都算失败；
    // 只有其一也保留 —— 线上常见「流程跑完但某个节点 error 被吞成提示」。
    if (!failedNodes.length && !it.errorMsg) continue;

    failures.push({
      dataId: it.dataId,
      time: it.time,
      error: it.errorMsg ? String(it.errorMsg).slice(0, 300) : (failedNodes[0]?.error || null),
      failedNodes,
    });

    for (const n of failedNodes) {
      const cur = byNode.get(n.nodeId) || { nodeId: n.nodeId, name: n.name, type: n.type, count: 0 };
      cur.count += 1;
      byNode.set(n.nodeId, cur);
    }

    if (failures.length >= limit) break;
  }

  return {
    failures,
    byNode: [...byNode.values()].sort((a, b) => b.count - a.count),
  };
}

/** 会话列表里挑出值得拉轨迹的：有报错、或有踩（人通常只会给不满意的会话点踩） */
export function pickLogsToTrace(list = [], { limit = 5, includeBadFeedback = true } = {}) {
  return list
    .filter(x => (x.errorCount || 0) > 0 || (includeBadFeedback && (x.badFeedback || 0) > 0))
    .slice(0, limit);
}
