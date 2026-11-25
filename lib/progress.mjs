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
