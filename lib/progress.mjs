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
// 长操作的进度输出（写 stderr，不污染 stdout 的 JSON 契约）
//
// 为什么必须有：agent 调用 wf build / verify / check-run 时，这些命令要跑
// 2~60 秒且中途一句话都不打。agent 看不出「在跑」还是「卡死」，只能写出
//   (cmd > /tmp/x.log 2>&1 &) ; sleep 45 ; cat /tmp/x.log
// 这种绕过，既慢又容易误判。每阶段打一行就够它判断进度了。
//
// 约定：
//   · 一律写 stderr，stdout 只有最终 JSON
//   · 只打「耗时可能超过 ~1s」的阶段，不打内部小步骤
//   · FASTGPT_NO_PROGRESS=1 或 --quiet 可关闭（CI/管道场景）

const DISABLED = () => process.env.FASTGPT_NO_PROGRESS === '1';

/**
 * @param {string} [label] 命令名，出现在每行前缀
 * @param {{enabled?:boolean}} [opts]
 * @returns {((msg:string, extra?:string)=>void) & {elapsed:()=>number}}
 */
export function createProgress(label = '', { enabled } = {}) {
  const on = enabled !== undefined ? enabled : !DISABLED();
  const t0 = Date.now();
  const prefix = label ? `${label}: ` : '';
  const emit = (msg, extra) => {
    if (!on) return;
    const ms = Date.now() - t0;
    process.stderr.write(`· ${prefix}${msg} [${ms}ms]${extra ? ` — ${extra}` : ''}\n`);
  };
  emit.elapsed = () => Date.now() - t0;
  emit.enabled = on;
  return emit;
}
