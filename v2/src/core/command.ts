/**
 * defineCommand() 单一事实来源与全局命令注册表。
 *
 * 一次声明同时驱动：
 * 1. 命令路由与严格参数解析
 * 2. 离线/鉴权白名单（offline）与阻断检查（blockedBy）
 * 3. help / describe / --schema 自省输出（100% 零漂移）
 * 4. 未来 MCP Tool Server 映射
 */
import type { ZodObject, ZodRawShape, z } from 'zod';
import type { GlobalFlags } from './args.ts';
import { cliError } from './errors.ts';

export type DomainName = 'meta' | 'env' | 'wf' | 'kb' | 'run' | 'iam' | 'dev';

export interface PositionalDef {
  name: string;
  required?: boolean;
  variadic?: boolean;
  desc: string;
}

export interface CommandContext<TFlags = Record<string, unknown>> {
  args: Record<string, string | string[] | undefined>;
  positionals: string[];
  flags: TFlags;
  global: GlobalFlags;
  /** 若当前命令正作为主管道的一个 Stage 运行，携带管道共享上下文 */
  pipelineState?: Record<string, unknown>;
}

export interface CommandDef<TShape extends ZodRawShape = ZodRawShape> {
  name: string;
  domain: DomainName;
  summary: string;
  offline?: boolean;
  mutating?: boolean;
  hidden?: boolean;
  blockedBy?: string[];
  aliases?: string[];
  positionals?: PositionalDef[];
  flags?: ZodObject<TShape>;
  shorts?: Record<string, string>;
  examples?: string[];
  /** 主管道元信息（由 definePipeline 自动填充） */
  pipelineMeta?: {
    stages: Array<{ id: string; cmdName: string; summary: string; required?: boolean; failOpen?: boolean }>;
  };
  run: (ctx: CommandContext<z.infer<ZodObject<TShape>>>) => Promise<unknown> | unknown;
}

export class CommandRegistry {
  private readonly commands = new Map<string, CommandDef<any>>();
  private readonly aliasMap = new Map<string, string>();

  register<TShape extends ZodRawShape>(def: CommandDef<TShape>): CommandDef<TShape> {
    if (this.commands.has(def.name)) {
      throw new Error(`重复注册命令：${def.name}`);
    }
    this.commands.set(def.name, def);
    for (const alias of def.aliases ?? []) {
      this.aliasMap.set(alias, def.name);
    }
    return def;
  }

  get(name: string): CommandDef<any> | undefined {
    const resolved = this.aliasMap.get(name) ?? name;
    return this.commands.get(resolved);
  }

  list(opts: { includeHidden?: boolean; domain?: DomainName } = {}): CommandDef<any>[] {
    const items = [...this.commands.values()];
    return items.filter((c) => {
      if (!opts.includeHidden && c.hidden) return false;
      if (opts.domain && c.domain !== opts.domain) return false;
      return true;
    });
  }

  /** 按 3 级 → 2 级 → 1 级贪心匹配命令，返回命中的命令与消耗的 token 数 */
  match(tokens: string[]): { cmd: CommandDef<any>; consumed: number } | null {
    for (const depth of [3, 2, 1]) {
      if (tokens.length < depth) continue;
      const key = tokens.slice(0, depth).join(' ');
      const cmd = this.get(key);
      if (cmd) return { cmd, consumed: depth };
    }
    return null;
  }

  allNames(includeHidden = false): string[] {
    return this.list({ includeHidden }).map((c) => c.name);
  }
}

export const registry = new CommandRegistry();

/** 声明并注册一条原子命令 */
export function defineCommand<TShape extends ZodRawShape>(def: CommandDef<TShape>): CommandDef<TShape> {
  return registry.register(def);
}

/** 根据 positionals 定义将位置参数数组绑定为具名对象并校验必填项 */
export function bindPositionals(
  cmd: CommandDef<any>,
  positionals: string[],
): Record<string, string | string[] | undefined> {
  const defs = cmd.positionals ?? [];
  const bound: Record<string, string | string[] | undefined> = {};

  for (let i = 0; i < defs.length; i++) {
    const def = defs[i]!;
    if (def.variadic) {
      const rest = positionals.slice(i);
      if (def.required && rest.length === 0) {
        throw cliError('missing_argument', {
          message: `命令 "${cmd.name}" 缺少必填参数 <${def.name}...>`,
          hint: def.desc,
          nextCommand: `fastgpt describe ${cmd.name}`,
        });
      }
      bound[def.name] = rest;
      break;
    } else {
      const val = positionals[i];
      if (def.required && val === undefined) {
        throw cliError('missing_argument', {
          message: `命令 "${cmd.name}" 缺少必填参数 <${def.name}>`,
          hint: def.desc,
          nextCommand: `fastgpt describe ${cmd.name}`,
        });
      }
      bound[def.name] = val;
    }
  }

  return bound;
}
