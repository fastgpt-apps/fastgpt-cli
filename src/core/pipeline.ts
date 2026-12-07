/**
 * definePipeline() — 主管道 + 派生原子子命令编排原语。
 *
 * 设计核心：
 * - 一条主管道（如 wf ship / kb ingest）由 N 个标准 defineCommand() 原子 Stage 组成
 * - 每个 Stage 既可以作为主管道的一环有序执行，也可以直接作为独立子命令调用（如 wf test）
 * - 主管道自动获得 --until <stage> / --skip <s1,s2> / --only <s1,s2> 切片能力
 * - 任一 Stage 失败时精准短路，输出 failedAt 与可单独复现该步骤的 next_command
 */
import { z, type ZodObject, type ZodRawShape, type ZodTypeAny } from 'zod';
import {
  defineCommand,
  type CommandContext,
  type CommandDef,
  type DomainName,
  type PositionalDef,
} from './command.ts';
import { CliError, cliError } from './errors.ts';
import { emitProgress } from './output.ts';

export interface PipelineStageDef {
  id: string;
  cmd: CommandDef<any>;
  required?: boolean;
  failOpen?: boolean;
  /** 可选：将主管道的上下文映射为该 Stage 的参数/flags */
  mapInput?: (ctx: CommandContext<any>, state: Record<string, unknown>) => {
    args?: Record<string, string | string[] | undefined>;
    flags?: Record<string, unknown>;
  };
}

export interface PipelineDef<TExtraShape extends ZodRawShape = ZodRawShape> {
  name: string;
  domain: DomainName;
  summary: string;
  offline?: boolean;
  mutating?: boolean;
  aliases?: string[];
  positionals?: PositionalDef[];
  extraFlags?: ZodObject<TExtraShape>;
  shorts?: Record<string, string>;
  examples?: string[];
  stages: PipelineStageDef[];
  /** 主管道结束或异常后的清理回调（例如影子应用清理） */
  finallyCleanup?: (ctx: CommandContext<any>, state: Record<string, unknown>) => Promise<unknown>;
  /** 组装最终管道返回体 */
  formatResult?: (
    stageResults: Record<string, unknown>,
    state: Record<string, unknown>,
    ctx: CommandContext<any>,
  ) => Record<string, unknown>;
}

/** 校验并计算最终要执行的 Stage 列表 */
export function selectPipelineStages(
  stages: PipelineStageDef[],
  slice: { until?: string; skip?: string[]; only?: string[] },
  pipelineName: string,
): PipelineStageDef[] {
  const validIds = new Set(stages.map((s) => s.id));
  const assertId = (id: string, flag: string) => {
    if (!validIds.has(id)) {
      throw cliError('bad_usage', {
        message: `${pipelineName} 的 --${flag} 包含未知阶段 "${id}"`,
        hint: `合法阶段：${[...validIds].join(' → ')}`,
        nextCommand: `fastgpt describe ${pipelineName}`,
      });
    }
  };

  if (slice.until) assertId(slice.until, 'until');
  for (const s of slice.skip ?? []) assertId(s, 'skip');
  for (const s of slice.only ?? []) assertId(s, 'only');

  let selected = [...stages];

  if (slice.only && slice.only.length > 0) {
    const onlySet = new Set(slice.only);
    selected = selected.filter((s) => onlySet.has(s.id));
  }

  if (slice.until) {
    const idx = selected.findIndex((s) => s.id === slice.until);
    if (idx >= 0) selected = selected.slice(0, idx + 1);
  }

  if (slice.skip && slice.skip.length > 0) {
    const skipSet = new Set(slice.skip);
    selected = selected.filter((s) => !skipSet.has(s.id));
  }

  return selected;
}

/** 声明并注册一条主管道命令（自动复用全部原子 Stage） */
export function definePipeline<TExtraShape extends ZodRawShape>(
  def: PipelineDef<TExtraShape>,
): CommandDef<any> {
  const stageIds = def.stages.map((s) => s.id);

  // 合并所有 Stage 的 flags + 管道切片 flags + 额外 flags
  const mergedShape: ZodRawShape = {
    until: z.string().optional().describe(`执行到指定阶段后停止（可选：${stageIds.join(' | ')}）`),
    skip: z.array(z.string()).optional().describe('跳过指定阶段（逗号分隔或重复传入）'),
    only: z.array(z.string()).optional().describe('仅执行指定阶段（逗号分隔或重复传入）'),
  };

  for (const stage of def.stages) {
    if (stage.cmd.flags) {
      for (const [k, v] of Object.entries(stage.cmd.flags.shape)) {
        if (!(k in mergedShape)) mergedShape[k] = v as ZodTypeAny;
      }
    }
  }
  if (def.extraFlags) {
    Object.assign(mergedShape, def.extraFlags.shape);
  }

  const mergedShorts: Record<string, string> = {};
  for (const stage of def.stages) {
    Object.assign(mergedShorts, stage.cmd.shorts ?? {});
  }
  Object.assign(mergedShorts, def.shorts ?? {});

  return defineCommand({
    name: def.name,
    domain: def.domain,
    summary: def.summary,
    offline: def.offline,
    mutating: def.mutating,
    aliases: def.aliases,
    positionals: def.positionals,
    flags: z.object(mergedShape),
    shorts: mergedShorts,
    examples: def.examples,
    pipelineMeta: {
      stages: def.stages.map((s) => ({
        id: s.id,
        cmdName: s.cmd.name,
        summary: s.cmd.summary,
        required: s.required,
        failOpen: s.failOpen,
      })),
    },
    async run(ctx) {
      const f = ctx.flags as Record<string, unknown>;
      const chosen = selectPipelineStages(
        def.stages,
        {
          until: f.until as string | undefined,
          skip: f.skip as string[] | undefined,
          only: f.only as string[] | undefined,
        },
        def.name,
      );

      const state: Record<string, unknown> = {};
      const stageResults: Record<string, unknown> = {};

      try {
        for (let i = 0; i < chosen.length; i++) {
          const stage = chosen[i]!;
          emitProgress(`[${i + 1}/${chosen.length}] ${stage.cmd.name}…`, ctx.global.quiet);
          const t0 = Date.now();
          const mapped = stage.mapInput ? stage.mapInput(ctx, state) : {};
          const stageCtx: CommandContext<any> = {
            args: mapped.args ?? ctx.args,
            positionals: ctx.positionals,
            flags: mapped.flags ?? ctx.flags,
            global: ctx.global,
            pipelineState: state,
          };

          try {
            const res = await stage.cmd.run(stageCtx);
            stageResults[stage.id] =
              res && typeof res === 'object'
                ? { ...(res as Record<string, unknown>), ms: Date.now() - t0 }
                : { value: res, ms: Date.now() - t0 };
          } catch (err) {
            if (stage.failOpen) {
              stageResults[stage.id] = {
                ok: true,
                skipped: true,
                reason: err instanceof Error ? err.message : String(err),
                ms: Date.now() - t0,
              };
              continue;
            }
            if (err instanceof CliError) {
              throw new CliError(err.subtype, {
                message: err.message,
                hint: err.hint ?? `可单独复现此阶段：fastgpt ${stage.cmd.name}`,
                nextCommand: err.nextCommand ?? `fastgpt ${stage.cmd.name}`,
                actionRequired: err.actionRequired,
                details: { ...(err.details ?? {}), completedStages: Object.keys(stageResults) },
                failedAt: stage.id,
                zod: err.zod,
              });
            }
            throw cliError('internal_error', {
              message: err instanceof Error ? err.message : String(err),
              hint: `阶段 ${stage.id} 触发 CLI 内部异常，可单独排查：fastgpt ${stage.cmd.name}`,
              nextCommand: `fastgpt ${stage.cmd.name}`,
              failedAt: stage.id,
              details: {
                completedStages: Object.keys(stageResults),
                errorName: err instanceof Error ? err.name : typeof err,
                ...(err instanceof Error && err.stack
                  ? { stack: err.stack.split('\n').slice(0, 4).join('\n') }
                  : {}),
              },
            });
          }
        }
      } finally {
        if (def.finallyCleanup) {
          await def.finallyCleanup(ctx, state);
        }
      }

      if (def.formatResult) {
        return def.formatResult(stageResults, state, ctx);
      }

      return {
        ok: true,
        pipeline: def.name,
        executedStages: chosen.map((s) => s.id),
        stages: stageResults,
      };
    },
  });
}
