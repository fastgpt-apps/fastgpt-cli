/**
 * 统一输出与输入工具：支持 --compact / --fields 字段投影、stdin("-") 读取、stderr 进度输出。
 */
import fs from 'node:fs';
import { cliError } from './errors.ts';

export interface OutputOptions {
  compact?: boolean;
  fields?: string[];
  quiet?: boolean;
}

/** 按 --fields 白名单投影对象或对象数组（保留 ok / _notice / next 元字段） */
export function projectFields(data: unknown, fields?: string[]): unknown {
  if (!fields || fields.length === 0) return data;
  const keep = new Set(fields);
  const metaKeys = new Set(['ok', '_notice', 'next', 'pipeline', 'failedAt', 'total', 'hasMore']);

  const pickObj = (obj: Record<string, unknown>): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
      if (keep.has(k) || metaKeys.has(k)) {
        out[k] = v;
      } else if (Array.isArray(v) && v.every((item) => item && typeof item === 'object')) {
        // 对 list / items / accounts / nodes 等主数组做元素级投影
        out[k] = v.map((item) => pickItem(item as Record<string, unknown>));
      }
    }
    return out;
  };

  const pickItem = (obj: Record<string, unknown>): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const k of keep) {
      if (k in obj) out[k] = obj[k];
    }
    return out;
  };

  if (Array.isArray(data)) {
    return data.map((item) => (item && typeof item === 'object' ? pickItem(item as Record<string, unknown>) : item));
  }
  if (data && typeof data === 'object') {
    return pickObj(data as Record<string, unknown>);
  }
  return data;
}

let pendingStdout: Promise<void> = Promise.resolve();

/** 等待所有异步写入 stdout 的数据彻底排空（防止 macOS 64KB 管道被 process.exit 提前截断，A64） */
export async function flushStdout(): Promise<void> {
  await pendingStdout;
}

/** 输出 JSON 到 stdout（记录排空 Promise，保证大 JSON 通过管道传输不截断） */
export function emitJson(data: unknown, opts: OutputOptions = {}): void {
  const projected = projectFields(data, opts.fields);
  const text = opts.compact ? JSON.stringify(projected) : JSON.stringify(projected, null, 2);
  const payload = text + '\n';
  pendingStdout = pendingStdout.then(
    () =>
      new Promise<void>((resolve) => {
        try {
          process.stdout.write(payload, () => resolve());
        } catch {
          resolve();
        }
      }),
  );
}

/** 输出阶段进度到 stderr（不污染 stdout JSON） */
export function emitProgress(msg: string, quiet = false): void {
  if (quiet) return;
  process.stderr.write(`[fastgpt] ${msg}\n`);
}

/** 读取本地文件或 stdin（传 "-" 时从标准输入读取） */
export function readTextOrStdin(filePath: string): string {
  if (filePath === '-') {
    return fs.readFileSync(0, 'utf8');
  }
  if (!fs.existsSync(filePath)) {
    throw cliError('file_not_found', {
      message: `文件不存在：${filePath}`,
      details: { path: filePath },
    });
  }
  return fs.readFileSync(filePath, 'utf8');
}

export function readJsonOrStdin<T = unknown>(filePath: string): T {
  const raw = readTextOrStdin(filePath);
  try {
    return JSON.parse(raw) as T;
  } catch (e) {
    throw cliError('bad_usage', {
      message: `JSON 解析失败（${filePath}）：${(e as Error).message}`,
      details: { path: filePath },
    });
  }
}
