/**
 * 轻量并发批处理引擎（供 run batch 及后续批量任务复用）：
 * - 固定并发度 worker pool（避免一次性起数千连接打垮网关）
 * - 单任务指数退避重试
 * - JSONL 增量落盘 + --resume 断点续跑（自动跳过历史 ok:true 的任务 ID）
 */
import fs from 'node:fs';
import path from 'node:path';
import { cliError } from '../core/errors.ts';

export interface BatchTaskInput {
  id: string;
  question: string;
  vars?: Record<string, unknown>;
  files?: string[];
  localFiles?: string[];
  chatId?: string;
}

export interface BatchItemOutcome<T = unknown> {
  id: string;
  ok: boolean;
  attempts: number;
  elapsedMs: number;
  result?: T;
  error?: string;
}

/** 从 --ids-file 或 --input（JSONL / JSON 数组）加载批量任务 */
export function loadBatchTasks(opts: {
  idsFile?: string;
  inputFile?: string;
  varKey?: string;
  defaultQuestion?: string;
  baseVars?: Record<string, unknown>;
}): BatchTaskInput[] {
  const { idsFile, inputFile, varKey, defaultQuestion = '你好', baseVars } = opts;
  if (!idsFile && !inputFile) {
    throw cliError('missing_argument', {
      message: '请通过 --ids-file <file> 或 --input <tasks.jsonl|json> 指定批量输入',
      hint: '示例：fastgpt run batch <appId> --ids-file ids.txt --var-key docId -q "处理文档 {{id}}" --parallel 5',
    });
  }

  const tasks: BatchTaskInput[] = [];

  if (idsFile) {
    if (!fs.existsSync(idsFile)) {
      throw cliError('file_not_found', { message: `IDs 文件不存在：${idsFile}`, details: { path: idsFile } });
    }
    const raw = fs.readFileSync(idsFile, 'utf8').trim();
    let ids: string[] = [];
    if (raw.startsWith('[')) {
      try {
        const arr = JSON.parse(raw);
        if (Array.isArray(arr)) ids = arr.map((x) => String(x).trim()).filter(Boolean);
      } catch {
        /* 按行解析 */
      }
    }
    if (ids.length === 0 && raw) {
      ids = raw
        .split(/\r?\n/)
        .map((l) => l.replace(/#.*$/, '').trim())
        .filter(Boolean);
    }

    for (const id of ids) {
      const vars = { ...(baseVars ?? {}), ...(varKey ? { [varKey]: id } : {}) };
      const question = defaultQuestion.includes('{{id}}')
        ? defaultQuestion.replaceAll('{{id}}', id)
        : varKey
          ? defaultQuestion
          : id;
      tasks.push({
        id,
        question,
        ...(Object.keys(vars).length > 0 ? { vars } : {}),
      });
    }
  }

  if (inputFile) {
    if (!fs.existsSync(inputFile)) {
      throw cliError('file_not_found', { message: `任务输入文件不存在：${inputFile}`, details: { path: inputFile } });
    }
    const raw = fs.readFileSync(inputFile, 'utf8').trim();
    let rows: Array<Record<string, unknown>> = [];
    if (raw.startsWith('[')) {
      try {
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed)) throw new Error('顶层必须为 JSON 数组');
        rows = parsed;
      } catch (e) {
        throw cliError('bad_usage', { message: `解析 JSON 任务文件失败：${(e as Error).message}` });
      }
    } else if (raw) {
      const lines = raw.split(/\r?\n/).filter((l) => l.trim() && !l.trim().startsWith('#'));
      rows = lines.map((line, idx) => {
        try {
          return JSON.parse(line) as Record<string, unknown>;
        } catch (e) {
          throw cliError('bad_usage', {
            message: `JSONL 第 ${idx + 1} 行解析失败：${(e as Error).message}`,
            details: { line: idx + 1, preview: line.slice(0, 120) },
          });
        }
      });
    }

    rows.forEach((row, idx) => {
      const id = String(row.id ?? `row-${idx + 1}`);
      const rowVars = row.vars && typeof row.vars === 'object' ? (row.vars as Record<string, unknown>) : undefined;
      const mergedVars = baseVars || rowVars ? { ...(baseVars ?? {}), ...(rowVars ?? {}) } : undefined;
      tasks.push({
        id,
        question: String(row.question ?? row.q ?? defaultQuestion),
        ...(mergedVars ? { vars: mergedVars } : {}),
        ...(Array.isArray(row.files) ? { files: row.files.map(String) } : {}),
        ...(Array.isArray(row.localFiles) ? { localFiles: row.localFiles.map(String) } : {}),
        ...(typeof row.chatId === 'string' ? { chatId: row.chatId } : {}),
      });
    });
  }

  return tasks;
}

/** 读取已有 JSONL 结果文件中已成功的任务 ID，供 --resume 跳过 */
export function loadCompletedIds(jsonlPath: string): Set<string> {
  const done = new Set<string>();
  if (!fs.existsSync(jsonlPath)) return done;
  const lines = fs.readFileSync(jsonlPath, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line) as { id?: string; ok?: boolean };
      if (row.ok === true && row.id) done.add(String(row.id));
    } catch {
      /* 忽略末尾可能不完整的行 */
    }
  }
  return done;
}

/** 追加一行 JSONL（自动建父目录） */
export function appendJsonl(jsonlPath: string, record: Record<string, unknown>): void {
  fs.mkdirSync(path.dirname(path.resolve(jsonlPath)), { recursive: true });
  fs.appendFileSync(jsonlPath, JSON.stringify(record) + '\n');
}

/** 固定并发池 + 单项指数退避重试执行器 */
export async function runConcurrentBatch<T extends { id: string }, R>(
  items: T[],
  fn: (item: T) => Promise<{ ok: boolean; result?: R; error?: string }>,
  opts: {
    concurrency?: number;
    retries?: number;
    retryBaseMs?: number;
    onItemDone?: (outcome: BatchItemOutcome<R>, doneCount: number, total: number) => void;
  } = {},
): Promise<BatchItemOutcome<R>[]> {
  const conc = Math.max(1, Math.min(20, opts.concurrency ?? 3));
  const maxRetries = Math.max(0, Math.min(5, opts.retries ?? 1));
  const retryBaseMs = opts.retryBaseMs ?? 800;

  const outcomes: BatchItemOutcome<R>[] = new Array(items.length);
  let cursor = 0;
  let completed = 0;

  const worker = async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      const item = items[idx]!;
      const t0 = Date.now();
      let lastErr: string | undefined;
      let res: { ok: boolean; result?: R; error?: string } = { ok: false };
      let attempts = 0;

      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        attempts = attempt + 1;
        try {
          res = await fn(item);
          if (res.ok) break;
          lastErr = res.error || '执行返回 ok=false';
        } catch (e) {
          lastErr = e instanceof Error ? e.message : String(e);
          res = { ok: false, error: lastErr };
        }
        if (attempt < maxRetries) {
          await new Promise((r) => setTimeout(r, retryBaseMs * (attempt + 1)));
        }
      }

      const outcome: BatchItemOutcome<R> = {
        id: item.id,
        ok: res.ok,
        attempts,
        elapsedMs: Date.now() - t0,
        ...(res.result !== undefined ? { result: res.result } : {}),
        ...(!res.ok ? { error: lastErr ?? res.error ?? 'failed' } : {}),
      };
      outcomes[idx] = outcome;
      completed++;
      opts.onItemDone?.(outcome, completed, items.length);
    }
  };

  await Promise.all(Array.from({ length: Math.min(conc, items.length || 1) }, () => worker()));
  return outcomes;
}
