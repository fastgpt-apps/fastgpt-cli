/**
 * 账号级 modelId 缓存、4.18 模型目录关联与真实通道探活器（A61 / A68）。
 *
 * - 优先调用 FastGPT 4.18 原生 GET /api/core/ai/model/catalog，一步拿到 24 位 modelId + 名称 + 类型 + 多模态能力
 * - 旧版实例无 /catalog 时自动回退 BFS 扫描团队应用并尝试用 /api/core/ai/model/summary 补齐元信息
 * - 支持通过免落库 POST /api/core/chat/chatTest 实测 LLM 模型上游通道是否可用（捕获 401/下线盲区）
 */
import fs from 'node:fs';
import path from 'node:path';
import { buildFromDsl } from '../dsl/nodes.ts';
import { ensureAccountHome } from './account.ts';
import type { FastGPTClient } from './client.ts';

export const MODEL_ID_RE = /^[0-9a-f]{24}$/i;
const DEFAULT_TTL_MS = 24 * 3600 * 1000;

export interface ModelEntry {
  modelId: string;
  name?: string;
  model?: string;
  type?: string;
  provider?: string;
  isActive?: boolean;
  vision?: boolean;
  video?: boolean;
  audio?: boolean;
  reasoning?: boolean;
  maxContext?: number;
  fromAppId?: string;
  fromAppName?: string;
}

export interface ModelProbeResult {
  modelId: string;
  name?: string;
  type?: string;
  status: 'ok' | 'failed' | 'skipped';
  elapsedMs: number;
  error?: string;
  reason?: string;
}

interface CachePayload {
  base: string;
  scannedAt: string;
  models: ModelEntry[];
}

/** 解析 /api/core/ai/model/catalog 原始响应为统一 ModelEntry 列表 */
export function parseModelCatalogResponse(raw: unknown): ModelEntry[] {
  const root = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
  const nested = root?.data && typeof root.data === 'object' ? (root.data as Record<string, unknown>) : null;
  const arr = Array.isArray(raw)
    ? raw
    : Array.isArray(nested?.models)
      ? nested!.models
      : Array.isArray(root?.models)
        ? root!.models
        : Array.isArray(root?.list)
          ? root!.list
          : [];

  const out: ModelEntry[] = [];
  const seen = new Set<string>();
  for (const item of arr) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const modelId = typeof rec.modelId === 'string' ? rec.modelId.trim() : typeof rec._id === 'string' ? rec._id.trim() : '';
    if (!MODEL_ID_RE.test(modelId) || seen.has(modelId)) continue;
    seen.add(modelId);
    const cfg = (rec.config && typeof rec.config === 'object' ? rec.config : {}) as Record<string, unknown>;
    const type = typeof rec.type === 'string' ? rec.type : undefined;
    const isLlm = type === 'llm';
    out.push({
      modelId,
      ...(typeof rec.name === 'string' ? { name: rec.name } : {}),
      ...(typeof rec.model === 'string' ? { model: rec.model } : {}),
      ...(type ? { type } : {}),
      ...(typeof rec.provider === 'string' ? { provider: rec.provider } : {}),
      ...(typeof rec.isActive === 'boolean' ? { isActive: rec.isActive } : {}),
      ...(isLlm || typeof cfg.vision === 'boolean' ? { vision: Boolean(cfg.vision) } : {}),
      ...(isLlm || typeof cfg.video === 'boolean' ? { video: Boolean(cfg.video) } : {}),
      ...(isLlm || typeof cfg.audio === 'boolean' ? { audio: Boolean(cfg.audio) } : {}),
      ...(typeof cfg.reasoning === 'boolean' ? { reasoning: cfg.reasoning } : {}),
      ...(typeof cfg.maxContext === 'number' ? { maxContext: cfg.maxContext } : {}),
    });
  }
  return out;
}

/** 优先拉取 FastGPT 4.18 原生 /api/core/ai/model/catalog（含 24 位 modelId 与多模态能力） */
export async function fetchModelCatalog(client: FastGPTClient): Promise<ModelEntry[] | null> {
  try {
    const raw = await client.get<unknown>('/api/core/ai/model/catalog', { timeoutMs: 15_000, retries: 2 });
    const parsed = parseModelCatalogResponse(raw);
    return parsed.length > 0 ? parsed : null;
  } catch {
    return null;
  }
}

/** 查找可用于免落库 chatTest 探活的宿主应用 ID（绝不修改该应用） */
async function findProbeHostAppId(client: FastGPTClient): Promise<string | null> {
  type AppRow = { _id: string; type?: string };
  const queue: Array<string | null> = [null];
  const visited = new Set<string>();
  while (queue.length > 0) {
    const parentId = queue.shift()!;
    const raw = await client
      .post<AppRow[] | { list?: AppRow[] }>(
        '/api/core/app/listV2',
        { parentId, type: ['folder', 'advanced', 'simple'], pageSize: 50, offset: 0 },
        { retries: 1, timeoutMs: 10_000 },
      )
      .catch(() => null);
    const rows = Array.isArray(raw) ? raw : raw?.list ?? [];
    for (const a of rows) {
      if (!a?._id || visited.has(a._id)) continue;
      visited.add(a._id);
      if (a.type === 'folder') {
        queue.push(a._id);
      } else {
        return a._id;
      }
    }
  }
  return null;
}

/** 通过免落库 POST /api/core/chat/chatTest 实测单个对话模型通道可用性（收到首个 answer 立即中断省 token） */
export async function probeSingleModel(
  client: FastGPTClient,
  entry: { modelId: string; name?: string; type?: string },
  opts: { hostAppId?: string | null; timeoutMs?: number } = {},
): Promise<ModelProbeResult> {
  const t0 = Date.now();
  if (entry.type && entry.type !== 'llm') {
    return {
      modelId: entry.modelId,
      ...(entry.name ? { name: entry.name } : {}),
      type: entry.type,
      status: 'skipped',
      elapsedMs: 0,
      reason: `非对话模型（type=${entry.type}），仅校验目录存在性`,
    };
  }
  const hostAppId = opts.hostAppId ?? (await findProbeHostAppId(client));
  if (!hostAppId) {
    return {
      modelId: entry.modelId,
      ...(entry.name ? { name: entry.name } : {}),
      ...(entry.type ? { type: entry.type } : {}),
      status: 'skipped',
      elapsedMs: Date.now() - t0,
      reason: '当前团队无可用应用作为 chatTest 宿主，跳过通道探活',
    };
  }

  const wf = buildFromDsl({
    nodes: [
      { id: 'n_start', type: 'start' },
      {
        id: 'n_chat',
        type: 'chat',
        modelId: entry.modelId,
        prompt: 'Reply OK',
        question: 'n_start:userChatInput',
        maxToken: 8,
      },
    ],
    edges: [['n_start', 'n_chat']],
  });

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs ?? 15_000);
  try {
    const res = await fetch(`${client.requireBase()}/api/core/chat/chatTest`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(client.cookieHeader ? { Cookie: client.cookieHeader } : {}),
      },
      body: JSON.stringify({
        appId: hostAppId,
        appName: 'cli-model-probe',
        nodes: wf.nodes,
        edges: wf.edges,
        chatConfig: {},
        messages: [{ role: 'user', content: 'ping' }],
        variables: {},
        chatId: `cli-probe-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        responseChatItemId: `cli-probe-item-${Date.now().toString(36)}`,
      }),
      signal: ctrl.signal,
    });

    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      return {
        modelId: entry.modelId,
        ...(entry.name ? { name: entry.name } : {}),
        ...(entry.type ? { type: entry.type } : {}),
        status: 'failed',
        elapsedMs: Date.now() - t0,
        error: `HTTP ${res.status}: ${txt.slice(0, 200)}`,
      };
    }

    const ct = res.headers.get('content-type') || '';
    if (ct.includes('application/json')) {
      const j = (await res.json().catch(() => ({}))) as { code?: number; message?: string };
      if (j.code && j.code !== 200) {
        return {
          modelId: entry.modelId,
          ...(entry.name ? { name: entry.name } : {}),
          ...(entry.type ? { type: entry.type } : {}),
          status: 'failed',
          elapsedMs: Date.now() - t0,
          error: j.message || `业务错误 code=${j.code}`,
        };
      }
      return {
        modelId: entry.modelId,
        ...(entry.name ? { name: entry.name } : {}),
        ...(entry.type ? { type: entry.type } : {}),
        status: 'ok',
        elapsedMs: Date.now() - t0,
      };
    }

    // SSE 流式读取：捕获首个 answer 即成功早退，捕获 errorText / error 事件即失败早退
    const reader = res.body?.getReader();
    if (!reader) {
      return {
        modelId: entry.modelId,
        ...(entry.name ? { name: entry.name } : {}),
        ...(entry.type ? { type: entry.type } : {}),
        status: 'failed',
        elapsedMs: Date.now() - t0,
        error: '空响应流',
      };
    }
    const decoder = new TextDecoder();
    let buf = '';
    let curEvent = '';
    let foundError: string | null = null;
    let sawAnswer = false;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) {
          curEvent = '';
          continue;
        }
        if (line.startsWith('event:')) {
          curEvent = line.slice(6).trim();
          continue;
        }
        if (line.startsWith('data:')) {
          const payload = line.slice(5).trim();
          if (payload === '[DONE]') continue;
          if (curEvent === 'answer' || curEvent === 'fastAnswer') {
            let hasContent = false;
            try {
              const parsed = JSON.parse(payload) as {
                choices?: Array<{ delta?: { content?: unknown; reasoning_content?: unknown }; message?: { content?: unknown } }>;
              };
              const c0 = parsed.choices?.[0];
              const txt = c0?.delta?.content ?? c0?.delta?.reasoning_content ?? c0?.message?.content;
              if (typeof txt === 'string' && txt.length > 0) hasContent = true;
            } catch {
              /* ignore non-JSON */
            }
            if (hasContent) {
              sawAnswer = true;
              try {
                ctrl.abort();
              } catch {
                /* ignore */
              }
              return {
                modelId: entry.modelId,
                ...(entry.name ? { name: entry.name } : {}),
                ...(entry.type ? { type: entry.type } : {}),
                status: 'ok',
                elapsedMs: Date.now() - t0,
              };
            }
          }
          if (curEvent === 'error') {
            foundError = payload.slice(0, 260);
            try {
              const parsed = JSON.parse(payload) as { message?: string; error?: string };
              foundError = parsed.message || parsed.error || foundError;
            } catch {
              /* ignore */
            }
            try {
              ctrl.abort();
            } catch {
              /* ignore */
            }
            return {
              modelId: entry.modelId,
              ...(entry.name ? { name: entry.name } : {}),
              ...(entry.type ? { type: entry.type } : {}),
              status: 'failed',
              elapsedMs: Date.now() - t0,
              error: foundError,
            };
          }
          if (curEvent === 'flowNodeResponse') {
            try {
              const parsed = JSON.parse(payload) as {
                nodeId?: string;
                errorText?: string;
                error?: unknown;
                finishReason?: string;
              };
              if (parsed.errorText || parsed.error || parsed.finishReason === 'error') {
                foundError =
                  parsed.errorText ||
                  (typeof parsed.error === 'string' ? parsed.error : JSON.stringify(parsed.error)) ||
                  '模型调用失败 (finishReason=error)';
                try {
                  ctrl.abort();
                } catch {
                  /* ignore */
                }
                return {
                  modelId: entry.modelId,
                  ...(entry.name ? { name: entry.name } : {}),
                  ...(entry.type ? { type: entry.type } : {}),
                  status: 'failed',
                  elapsedMs: Date.now() - t0,
                  error: foundError,
                };
              }
            } catch {
              /* ignore */
            }
          }
        }
      }
    }

    if (sawAnswer) {
      return {
        modelId: entry.modelId,
        ...(entry.name ? { name: entry.name } : {}),
        ...(entry.type ? { type: entry.type } : {}),
        status: 'ok',
        elapsedMs: Date.now() - t0,
      };
    }
    return {
      modelId: entry.modelId,
      ...(entry.name ? { name: entry.name } : {}),
      ...(entry.type ? { type: entry.type } : {}),
      status: 'failed',
      elapsedMs: Date.now() - t0,
      error: foundError || '模型调用未返回任何内容',
    };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return {
      modelId: entry.modelId,
      ...(entry.name ? { name: entry.name } : {}),
      ...(entry.type ? { type: entry.type } : {}),
      status: 'failed',
      elapsedMs: Date.now() - t0,
      error: msg.includes('abort') ? `探测超时（>${Math.round((opts.timeoutMs ?? 15_000) / 1000)}s）` : msg,
    };
  } finally {
    clearTimeout(timer);
  }
}

/** 批量并发探测多个模型通道可用性 */
export async function probeModelsAvailability(
  client: FastGPTClient,
  entries: Array<{ modelId: string; name?: string; type?: string }>,
  opts: { concurrency?: number; timeoutMs?: number; hostAppId?: string | null } = {},
): Promise<ModelProbeResult[]> {
  if (entries.length === 0) return [];
  const hostAppId = opts.hostAppId ?? (await findProbeHostAppId(client));
  const results = new Array<ModelProbeResult>(entries.length);
  let cursor = 0;
  const conc = Math.max(1, Math.min(opts.concurrency ?? 3, entries.length));
  const worker = async () => {
    while (true) {
      const idx = cursor++;
      if (idx >= entries.length) break;
      results[idx] = await probeSingleModel(client, entries[idx]!, {
        hostAppId,
        timeoutMs: opts.timeoutMs,
      });
    }
  };
  await Promise.all(Array.from({ length: conc }, () => worker()));
  return results;
}

export class ModelCatalogStore {
  readonly file: string;

  constructor(private readonly accountHome: string) {
    this.file = path.join(accountHome, 'models.json');
  }

  read(base: string, opts: { refresh?: boolean; ttlMs?: number } = {}): {
    hit: boolean;
    models: ModelEntry[];
    scannedAt?: string;
    ageMs?: number;
  } {
    if (opts.refresh) return { hit: false, models: [] };
    try {
      const payload = JSON.parse(fs.readFileSync(this.file, 'utf8')) as CachePayload;
      if (payload.base !== base || !Array.isArray(payload.models)) {
        return { hit: false, models: [] };
      }
      const ageMs = Date.now() - new Date(payload.scannedAt).getTime();
      if (ageMs > (opts.ttlMs ?? DEFAULT_TTL_MS)) {
        return { hit: false, models: [] };
      }
      return { hit: true, models: payload.models, scannedAt: payload.scannedAt, ageMs };
    } catch {
      return { hit: false, models: [] };
    }
  }

  write(base: string, models: ModelEntry[]): CachePayload {
    ensureAccountHome(this.accountHome);
    const payload: CachePayload = { base, scannedAt: new Date().toISOString(), models };
    fs.writeFileSync(this.file, JSON.stringify(payload, null, 2), { mode: 0o600 });
    return payload;
  }

  clear(): boolean {
    try {
      fs.unlinkSync(this.file);
      return true;
    } catch {
      return false;
    }
  }

  /** 获取当前团队可用 24 位 modelId 目录（4.18 优先直调 /api/core/ai/model/catalog，旧版自动回退扫描团队应用） */
  async scanFromTeam(
    client: FastGPTClient,
    opts: { refresh?: boolean; concurrency?: number } = {},
  ): Promise<{ source: 'cache' | 'catalog' | 'live'; models: ModelEntry[]; scannedAt: string }> {
    const base = client.requireBase();
    const cached = this.read(base, { refresh: opts.refresh });
    // 若缓存命中且已有 name 元数据（A61），直接复用；若为老版本仅含 modelId 的缓存则刷新补齐元数据
    const hasRichMeta = cached.models.some((m) => Boolean(m.name));
    if (cached.hit && cached.models.length > 0 && hasRichMeta) {
      return { source: 'cache', models: cached.models, scannedAt: cached.scannedAt! };
    }

    // 1. 优先拉取 FastGPT 4.18 原生 /api/core/ai/model/catalog（一次请求拿到全部 24 位 modelId + 名称 + 多模态能力）
    const catalogModels = await fetchModelCatalog(client);
    if (catalogModels && catalogModels.length > 0) {
      const active = catalogModels.filter((m) => m.isActive !== false);
      const finalList = active.length > 0 ? active : catalogModels;
      const saved = this.write(base, finalList);
      return { source: 'catalog', models: finalList, scannedAt: saved.scannedAt };
    }

    // 若之前缓存命中但 catalog 不可用（旧版实例），继续复用缓存
    if (cached.hit && cached.models.length > 0) {
      return { source: 'cache', models: cached.models, scannedAt: cached.scannedAt! };
    }

    // 2. 旧版实例回退：BFS 递归扫描团队应用节点，提取所有 24 位 modelId
    type AppEntry = { _id: string; name?: string; type?: string };
    const apps: AppEntry[] = [];
    const visitedFolders = new Set<string>();
    const folderQueue: Array<string | null> = [null];

    while (folderQueue.length > 0 && apps.length < 120) {
      const parentId = folderQueue.shift()!;
      const rawApps = await client.post<AppEntry[] | { list?: AppEntry[] }>(
        '/api/core/app/listV2',
        {
          parentId,
          type: ['folder', 'simple', 'advanced', 'plugin'],
        },
        { retries: 2 },
      );
      const rows = Array.isArray(rawApps) ? rawApps : rawApps?.list ?? [];
      for (const a of rows) {
        if (!a?._id) continue;
        if (a.type === 'folder') {
          if (!visitedFolders.has(a._id)) {
            visitedFolders.add(a._id);
            folderQueue.push(a._id);
          }
        } else {
          apps.push(a);
          if (apps.length >= 120) break;
        }
      }
    }

    const found = new Map<string, ModelEntry>();
    const conc = Math.max(1, opts.concurrency ?? 6);
    const queue = apps.slice(0, 120);

    const worker = async () => {
      while (queue.length > 0) {
        const app = queue.shift();
        if (!app?._id) continue;
        try {
          const detail = await client.get<{
            nodes?: Array<{ inputs?: Array<{ key?: string; value?: unknown }> }>;
            modules?: Array<{ inputs?: Array<{ key?: string; value?: unknown }> }>;
          }>(`/api/core/app/detail?appId=${encodeURIComponent(app._id)}`, { timeoutMs: 10_000 });
          const allNodes = detail?.nodes ?? detail?.modules ?? [];
          for (const node of allNodes) {
            for (const inp of node.inputs ?? []) {
              if ((inp.key === 'model' || inp.key === 'modelId') && typeof inp.value === 'string' && MODEL_ID_RE.test(inp.value)) {
                if (!found.has(inp.value)) {
                  found.set(inp.value, { modelId: inp.value, fromAppId: app._id, fromAppName: app.name });
                }
              }
            }
          }
        } catch {
          /* 单个应用失败不阻断整体扫描 */
        }
      }
    };

    await Promise.all(Array.from({ length: Math.min(conc, queue.length || 1) }, () => worker()));

    // 尝试调用 /api/core/ai/model/summary 补齐名称与类型
    const ids = [...found.keys()];
    if (ids.length > 0) {
      try {
        const sum = await client.post<{ models?: Array<{ modelId?: string; name?: string; type?: string }> }>(
          '/api/core/ai/model/summary',
          { modelIds: ids },
          { timeoutMs: 10_000 },
        );
        for (const item of sum?.models ?? []) {
          if (item?.modelId && found.has(item.modelId)) {
            const cur = found.get(item.modelId)!;
            if (item.name) cur.name = item.name;
            if (item.type) cur.type = item.type;
          }
        }
      } catch {
        /* ignore */
      }
    }

    const models = [...found.values()];
    const saved = this.write(base, models);
    return { source: 'live', models, scannedAt: saved.scannedAt };
  }
}
