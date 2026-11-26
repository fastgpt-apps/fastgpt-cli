// 版本名摘要：把「这次改了什么」写成一句中文，用于 wf update 自动命名版本
//
// 为什么需要：FastGPT 的版本历史里只显示 versionName。以前自动命名是纯时间戳
// （"2026-11-26 15:24:12"），翻历史时完全看不出哪次改了什么。
//
// 命名规则（尽量短，控制在 ~24 字内）：
//   加 2 节点 · 删 1 节点 · 改 5 处参数 · 加 6 过滤条件     11-26 15:40
// 只比较「结构 + 输入值」，不比较坐标/顺序这类噪声。

const short = (s, n = 14) => (s && s.length > n ? `${s.slice(0, n)}…` : s || '');

/** 收集一个节点的输入值快照（跳过纯 UI 字段） */
const INPUT_SKIP = new Set(['x', 'y', 'position', 'selectedType', 'renderTypeList']);

function inputMap(node) {
  const m = new Map();
  for (const i of node.inputs || []) {
    if (!i?.key || INPUT_SKIP.has(i.key)) continue;
    m.set(i.key, JSON.stringify(i.value ?? null));
  }
  return m;
}

/**
 * @param {object} before 线上现状（app detail 的 nodes/edges）
 * @param {object} after  即将提交的 nodes/edges
 * @returns {{summary:string, details:string[]}}
 */
export function summarizeWorkflowChange(before = {}, after = {}) {
  const oldNodes = before.nodes || [];
  const newNodes = after.nodes || [];
  const oldEdges = before.edges || [];
  const newEdges = after.edges || [];

  const oldById = new Map(oldNodes.map(n => [n.nodeId, n]));
  const newById = new Map(newNodes.map(n => [n.nodeId, n]));
  const added = newNodes.filter(n => !oldById.has(n.nodeId));
  const removed = oldNodes.filter(n => !newById.has(n.nodeId));

  const inputsAdded = [];
  const inputsChanged = [];
  for (const n of newNodes) {
    const old = oldById.get(n.nodeId);
    if (!old) continue;
    const o = inputMap(old);
    const c = inputMap(n);
    for (const [k, v] of c) {
      const name = `${short(n.name || n.nodeId, 10)}.${k}`;
      if (!o.has(k)) inputsAdded.push(name);
      else if (o.get(k) !== v) inputsChanged.push(name);
    }
    for (const k of o.keys()) {
      if (!c.has(k)) inputsChanged.push(`${short(n.name || n.nodeId, 10)}.${k}(删)`);
    }
  }

  // 过滤条件条数变化单独算 —— 这类改动最容易「看不出来」
  const countConditions = nodes => nodes.reduce((sum, n) => {
    const f = (n.inputs || []).find(i => i.key === 'collectionFilterMatch')?.value;
    try {
      const v = typeof f === 'string' ? JSON.parse(f) : f;
      return sum + (Array.isArray(v?.conditions) ? v.conditions.length : 0);
    } catch { return sum; }
  }, 0);
  const condDelta = countConditions(newNodes) - countConditions(oldNodes);

  const parts = [];
  if (added.length) parts.push(`加 ${added.length} 节点`);
  if (removed.length) parts.push(`删 ${removed.length} 节点`);
  if (inputsAdded.length) parts.push(`加 ${inputsAdded.length} 参数`);
  if (inputsChanged.length) parts.push(`改 ${inputsChanged.length} 处`);
  if (newEdges.length !== oldEdges.length) parts.push(`${newEdges.length > oldEdges.length ? '加' : '减'} ${Math.abs(newEdges.length - oldEdges.length)} 连线`);
  if (condDelta > 0) parts.push(`加 ${condDelta} 过滤条件`);
  else if (condDelta < 0) parts.push(`减 ${-condDelta} 过滤条件`);

  const details = [
    ...added.map(n => `+ ${n.nodeId}（${n.flowNodeType}）`),
    ...removed.map(n => `- ${n.nodeId}（${n.flowNodeType}）`),
    ...inputsAdded.map(x => `+ 参数 ${x}`),
    ...inputsChanged.map(x => `~ 参数 ${x}`),
  ];

  return { summary: parts.join(' · ') || '内容微调', details };
}
