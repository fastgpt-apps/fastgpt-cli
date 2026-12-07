/**
 * 账号级 modelId 缓存与团队应用扫描器。
 * 真实 24 位 ObjectId 模型 ID 只能从团队已有应用中提取，按账号 + base 隔离缓存 24h。
 */
import fs from 'node:fs';
import path from 'node:path';
import { ensureAccountHome } from './account.ts';
import type { FastGPTClient } from './client.ts';

export const MODEL_ID_RE = /^[0-9a-f]{24}$/i;
const DEFAULT_TTL_MS = 24 * 3600 * 1000;

export interface ModelEntry {
  modelId: string;
  name?: string;
  fromAppId?: string;
  fromAppName?: string;
}

interface CachePayload {
  base: string;
  scannedAt: string;
  models: ModelEntry[];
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

  /** 扫描团队应用节点，提取所有 24 位 modelId 并写入账号级缓存 */
  async scanFromTeam(
    client: FastGPTClient,
    opts: { refresh?: boolean; concurrency?: number } = {},
  ): Promise<{ source: 'cache' | 'live'; models: ModelEntry[]; scannedAt: string }> {
    const base = client.requireBase();
    const cached = this.read(base, { refresh: opts.refresh });
    if (cached.hit && cached.models.length > 0) {
      return { source: 'cache', models: cached.models, scannedAt: cached.scannedAt! };
    }

    // BFS 递归扫描所有文件夹内的应用，避免模型藏在子文件夹中扫不到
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
    const models = [...found.values()];
    const saved = this.write(base, models);
    return { source: 'live', models, scannedAt: saved.scannedAt };
  }
}
