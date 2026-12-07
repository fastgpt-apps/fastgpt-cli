/**
 * 类型感知的严格参数解析器（Zero Silent Drop）。
 *
 * 彻底修复 v1 parseArgs 的全部缺陷：
 * 1. 基于 Zod Schema 精确区分 boolean / string / number / array，布尔 flag 绝不吃位置参数
 * 2. 完整支持 --key=value、--no-flag、短参数映射（如 -q / -m）、"--" 终止符
 * 3. 数组类型 flag 支持重复传入（--set a:6 --set b:4）或逗号分隔
 * 4. 未知 flag 绝不静默忽略，直接报错并给出 Levenshtein 最相近参数建议
 */
import { z, type ZodTypeAny, type ZodObject, type ZodRawShape } from 'zod';
import { cliError, suggestClosest } from './errors.ts';

export type FlagKind = 'boolean' | 'string' | 'number' | 'array';

export interface FlagMeta {
  name: string;
  kind: FlagKind;
  required: boolean;
  defaultValue?: unknown;
  enumValues?: string[];
  description?: string;
  short?: string;
}

export interface GlobalFlags {
  account?: string;
  compact: boolean;
  fields?: string[];
  quiet: boolean;
  help: boolean;
  version: boolean;
  schema: boolean;
  dslVersion?: string;
}

/** 剥离 ZodOptional / ZodDefault / ZodNullable 包装层，识别底层类型 */
function unwrapZod(schema: ZodTypeAny): {
  inner: ZodTypeAny;
  required: boolean;
  defaultValue?: unknown;
  description?: string;
} {
  let cur: ZodTypeAny = schema;
  let required = true;
  let defaultValue: unknown = undefined;
  let description = cur.description;

  while (true) {
    if (cur instanceof z.ZodOptional) {
      required = false;
      cur = cur._def.innerType;
    } else if (cur instanceof z.ZodDefault) {
      required = false;
      defaultValue = cur._def.defaultValue();
      cur = cur._def.innerType;
    } else if (cur instanceof z.ZodNullable) {
      required = false;
      cur = cur._def.innerType;
    } else {
      break;
    }
    if (!description && cur.description) description = cur.description;
  }

  return { inner: cur, required, defaultValue, description };
}

/** 从 ZodObject 提取每个 flag 的元信息（用于严格解析 + 自动生成 describe/help） */
export function extractFlagMeta(
  schema?: ZodObject<ZodRawShape>,
  shortMap: Record<string, string> = {},
): Map<string, FlagMeta> {
  const map = new Map<string, FlagMeta>();
  if (!schema) return map;

  const reverseShort = new Map<string, string>();
  for (const [s, longName] of Object.entries(shortMap)) {
    reverseShort.set(longName, s);
  }

  for (const [name, raw] of Object.entries(schema.shape)) {
    const { inner, required, defaultValue, description } = unwrapZod(raw);
    let kind: FlagKind = 'string';
    let enumValues: string[] | undefined;

    if (inner instanceof z.ZodBoolean) {
      kind = 'boolean';
    } else if (inner instanceof z.ZodNumber) {
      kind = 'number';
    } else if (inner instanceof z.ZodArray) {
      kind = 'array';
    } else if (inner instanceof z.ZodEnum) {
      kind = 'string';
      enumValues = [...inner._def.values];
    }

    map.set(name, {
      name,
      kind,
      required,
      defaultValue,
      enumValues,
      description,
      short: reverseShort.get(name),
    });
  }
  return map;
}

const GLOBAL_VALUE_FLAGS = new Set(['account', 'workspace', 'fields', 'dsl-version']);
const GLOBAL_BOOL_FLAGS = new Set(['compact', 'quiet', 'help', 'version', 'schema']);
const GLOBAL_SHORTS: Record<string, string> = { h: 'help', v: 'version' };

/**
 * 第一阶段：从原始 argv 中提取全局选项，保留剩余命令与命令级参数原样不变。
 */
export function extractGlobalArgs(argv: string[]): { global: GlobalFlags; rest: string[] } {
  const global: GlobalFlags = {
    compact: false,
    quiet: false,
    help: false,
    version: false,
    schema: false,
  };
  const rest: string[] = [];
  let stopFlags = false;

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (stopFlags) {
      rest.push(token);
      continue;
    }
    if (token === '--') {
      stopFlags = true;
      rest.push(token);
      continue;
    }

    // 处理 -h / -v 短全局参数
    if (token.startsWith('-') && !token.startsWith('--') && token.length === 2) {
      const short = token.slice(1);
      const mapped = GLOBAL_SHORTS[short];
      if (mapped === 'help') {
        global.help = true;
        continue;
      }
      if (mapped === 'version') {
        global.version = true;
        continue;
      }
      rest.push(token);
      continue;
    }

    if (token.startsWith('--')) {
      const body = token.slice(2);
      const eqIdx = body.indexOf('=');
      const rawKey = eqIdx >= 0 ? body.slice(0, eqIdx) : body;
      const eqVal = eqIdx >= 0 ? body.slice(eqIdx + 1) : undefined;

      if (GLOBAL_BOOL_FLAGS.has(rawKey)) {
        const val = eqVal === undefined ? true : eqVal !== 'false' && eqVal !== '0';
        (global as unknown as Record<string, unknown>)[rawKey] = val;
        continue;
      }

      if (GLOBAL_VALUE_FLAGS.has(rawKey)) {
        const val = eqVal ?? argv[i + 1];
        if (val === undefined || (eqVal === undefined && val.startsWith('-'))) {
          throw cliError('missing_argument', {
            message: `全局参数 --${rawKey} 缺少取值`,
            hint: `用法示例：--${rawKey} <值>`,
          });
        }
        if (eqVal === undefined) i++;
        if (rawKey === 'account' || rawKey === 'workspace') global.account = val;
        else if (rawKey === 'fields') global.fields = val.split(',').map((s) => s.trim()).filter(Boolean);
        else if (rawKey === 'dsl-version') global.dslVersion = val;
        continue;
      }
    }

    rest.push(token);
  }

  return { global, rest };
}

/**
 * 第二阶段：依据命令自身的 Zod Schema 严格解析位置参数与 flags。
 */
export function parseCommandArgs<T extends ZodRawShape>(
  tokens: string[],
  opts: {
    cmdName: string;
    flagsSchema?: ZodObject<T>;
    shorts?: Record<string, string>;
  },
): { positionals: string[]; flags: z.infer<ZodObject<T>> } {
  const { cmdName, flagsSchema, shorts = {} } = opts;
  const metaMap = extractFlagMeta(flagsSchema, shorts);
  const rawFlags: Record<string, unknown> = {};
  const positionals: string[] = [];
  let stopFlags = false;

  const setFlag = (key: string, val: unknown, kind: FlagKind) => {
    if (kind === 'array') {
      const prev = Array.isArray(rawFlags[key]) ? (rawFlags[key] as string[]) : [];
      const items = typeof val === 'string' ? val.split(',').map((s) => s.trim()).filter(Boolean) : [String(val)];
      rawFlags[key] = [...prev, ...items];
    } else if (kind === 'number') {
      const n = Number(val);
      if (Number.isNaN(n)) {
        throw cliError('bad_usage', {
          message: `参数 --${key} 需要数字，收到 "${val}"`,
          nextCommand: `fastgpt describe ${cmdName}`,
        });
      }
      rawFlags[key] = n;
    } else {
      rawFlags[key] = val;
    }
  };

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (stopFlags) {
      positionals.push(token);
      continue;
    }
    if (token === '--') {
      stopFlags = true;
      continue;
    }
    // 单个 "-" 代表 stdin，作为位置参数
    if (token === '-' || !token.startsWith('-')) {
      positionals.push(token);
      continue;
    }

    // 解析短参或长参
    let key: string;
    let eqVal: string | undefined;
    let negated = false;

    if (token.startsWith('--')) {
      const body = token.slice(2);
      const eqIdx = body.indexOf('=');
      key = eqIdx >= 0 ? body.slice(0, eqIdx) : body;
      eqVal = eqIdx >= 0 ? body.slice(eqIdx + 1) : undefined;

      // 支持 --no-<boolFlag> 语义
      if (key.startsWith('no-') && !metaMap.has(key) && metaMap.get(key.slice(3))?.kind === 'boolean') {
        key = key.slice(3);
        negated = true;
      }
    } else {
      // 短参数 -q / -q=hello / -m
      const body = token.slice(1);
      const eqIdx = body.indexOf('=');
      const shortKey = eqIdx >= 0 ? body.slice(0, eqIdx) : body;
      eqVal = eqIdx >= 0 ? body.slice(eqIdx + 1) : undefined;
      key = shorts[shortKey] ?? shortKey;
    }

    const meta = metaMap.get(key);
    if (!meta) {
      const suggestion = suggestClosest(key, metaMap.keys());
      throw cliError('unknown_flag', {
        message: `命令 "${cmdName}" 不支持参数 --${key}`,
        hint: suggestion
          ? `你是不是想输入 --${suggestion}？运行 fastgpt describe ${cmdName} 查看合法参数`
          : `运行 fastgpt describe ${cmdName} 查看合法参数列表`,
        nextCommand: `fastgpt describe ${cmdName}`,
        details: {
          unknownFlag: key,
          ...(suggestion ? { didYouMean: `--${suggestion}` } : {}),
          allowedFlags: [...metaMap.keys()],
        },
      });
    }

    if (meta.kind === 'boolean') {
      if (negated) {
        setFlag(key, false, 'boolean');
      } else if (eqVal !== undefined) {
        setFlag(key, eqVal !== 'false' && eqVal !== '0', 'boolean');
      } else {
        // 关键：布尔 flag 绝不吞掉后面的位置参数！
        setFlag(key, true, 'boolean');
      }
    } else {
      const val = eqVal ?? tokens[i + 1];
      if (val === undefined) {
        throw cliError('missing_argument', {
          message: `参数 --${key} 缺少取值`,
          nextCommand: `fastgpt describe ${cmdName}`,
        });
      }
      if (eqVal === undefined) i++;
      setFlag(key, val, meta.kind);
    }
  }

  if (!flagsSchema) {
    return { positionals, flags: {} as z.infer<ZodObject<T>> };
  }

  const parsed = flagsSchema.safeParse(rawFlags);
  if (!parsed.success) {
    throw cliError('bad_usage', {
      message: `命令 "${cmdName}" 参数校验失败`,
      hint: `运行 fastgpt describe ${cmdName} 查看参数类型与枚举约束`,
      nextCommand: `fastgpt describe ${cmdName}`,
      zod: parsed.error.issues.map((iss) => ({
        path: iss.path,
        message: iss.message,
      })),
    });
  }

  return { positionals, flags: parsed.data };
}
