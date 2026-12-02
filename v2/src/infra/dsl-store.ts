/**
 * DSL 版本隔离存储与自动更新引擎（账号 × 实例版本二维隔离）。
 *
 * 目录布局：
 *   <accountHome>/dsl/
 *     active.json              # { version: "4.17.3", autoSync: true, updatedAt: "..." }
 *     4.17.3/
 *       snapshot.json          # 节点模板 + FlowNodeType / IOValueType / InputType 枚举 + 诊断码
 *       meta.json              # { version, sourceBase, pulledAt, sha256 }
 *     4.15.2/                  # 历史版本完整保留，支持跨版本 diff 与随时切换
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { ensureAccountHome } from './account.ts';
import { cliError } from '../core/errors.ts';

const VERSION_RE = /^[A-Za-z0-9._-]+$/;

export interface DslSnapshot {
  version: string;
  flowNodeTypes: string[];
  ioValueTypes: string[];
  inputTypes?: string[];
  templates?: Array<Record<string, unknown>>;
  diagnosticCodes?: string[];
}

export interface DslVersionMeta {
  version: string;
  sourceBase?: string;
  pulledAt: string;
  sha256: string;
}

export interface DslActiveState {
  version: string | null;
  autoSync: boolean;
  updatedAt?: string;
}

export interface DslDiffSummary {
  from: string;
  to: string;
  addedNodeTypes: string[];
  removedNodeTypes: string[];
  addedIoTypes: string[];
  removedIoTypes: string[];
}

function assertVersion(ver: string): string {
  if (!ver || ver === '.' || ver === '..' || ver.includes('..') || !VERSION_RE.test(ver)) {
    throw cliError('bad_usage', { message: `非法的 DSL 版本号：${ver}` });
  }
  return ver;
}

export class DslVersionStore {
  private readonly root: string;

  constructor(private readonly accountHome: string) {
    this.root = path.join(accountHome, 'dsl');
  }

  private activeFile(): string {
    return path.join(this.root, 'active.json');
  }

  private versionDir(ver: string): string {
    return path.join(this.root, assertVersion(ver));
  }

  getActiveState(): DslActiveState {
    try {
      const raw = JSON.parse(fs.readFileSync(this.activeFile(), 'utf8')) as Partial<DslActiveState>;
      return {
        version: typeof raw.version === 'string' ? raw.version : null,
        autoSync: raw.autoSync !== false,
        updatedAt: raw.updatedAt,
      };
    } catch {
      return { version: null, autoSync: true };
    }
  }

  setActiveState(patch: Partial<DslActiveState>): DslActiveState {
    ensureAccountHome(this.accountHome);
    fs.mkdirSync(this.root, { recursive: true, mode: 0o700 });
    const next: DslActiveState = {
      ...this.getActiveState(),
      ...patch,
      updatedAt: new Date().toISOString(),
    };
    fs.writeFileSync(this.activeFile(), JSON.stringify(next, null, 2), { mode: 0o600 });
    return next;
  }

  listVersions(): DslVersionMeta[] {
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(this.root, { withFileTypes: true });
    } catch {
      return [];
    }
    const list: DslVersionMeta[] = [];
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const metaPath = path.join(this.root, e.name, 'meta.json');
      try {
        list.push(JSON.parse(fs.readFileSync(metaPath, 'utf8')) as DslVersionMeta);
      } catch {
        list.push({ version: e.name, pulledAt: '', sha256: '' });
      }
    }
    return list.sort((a, b) => a.version.localeCompare(b.version));
  }

  saveSnapshot(snapshot: DslSnapshot, opts: { sourceBase?: string; activate?: boolean } = {}): DslVersionMeta {
    const ver = assertVersion(snapshot.version);
    const dir = this.versionDir(ver);
    ensureAccountHome(this.accountHome);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

    const serialized = JSON.stringify(snapshot, null, 2);
    const sha256 = crypto.createHash('sha256').update(serialized).digest('hex').slice(0, 16);
    const meta: DslVersionMeta = {
      version: ver,
      sourceBase: opts.sourceBase,
      pulledAt: new Date().toISOString(),
      sha256,
    };

    fs.writeFileSync(path.join(dir, 'snapshot.json'), serialized, { mode: 0o600 });
    fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(meta, null, 2), { mode: 0o600 });

    if (opts.activate !== false) {
      this.setActiveState({ version: ver });
    }
    return meta;
  }

  loadSnapshot(version?: string): DslSnapshot | null {
    const targetVer = version ?? this.getActiveState().version;
    if (!targetVer) return null;
    try {
      const raw = fs.readFileSync(path.join(this.versionDir(targetVer), 'snapshot.json'), 'utf8');
      return JSON.parse(raw) as DslSnapshot;
    } catch {
      return null;
    }
  }

  useVersion(ver: string): DslActiveState {
    const valid = assertVersion(ver);
    if (!fs.existsSync(path.join(this.versionDir(valid), 'snapshot.json'))) {
      throw cliError('dsl_version_not_found', {
        message: `本地不存在 DSL 版本 ${valid}`,
        details: { version: valid, available: this.listVersions().map((v) => v.version) },
      });
    }
    return this.setActiveState({ version: valid });
  }

  diffVersions(v1: string, v2: string): DslDiffSummary {
    const s1 = this.loadSnapshot(v1);
    const s2 = this.loadSnapshot(v2);
    if (!s1) throw cliError('dsl_version_not_found', { message: `找不到 DSL 快照版本：${v1}` });
    if (!s2) throw cliError('dsl_version_not_found', { message: `找不到 DSL 快照版本：${v2}` });

    const diffArr = (a: string[], b: string[]) => {
      const sa = new Set(a);
      const sb = new Set(b);
      return {
        added: [...sb].filter((x) => !sa.has(x)).sort(),
        removed: [...sa].filter((x) => !sb.has(x)).sort(),
      };
    };

    const nodes = diffArr(s1.flowNodeTypes ?? [], s2.flowNodeTypes ?? []);
    const ios = diffArr(s1.ioValueTypes ?? [], s2.ioValueTypes ?? []);

    return {
      from: v1,
      to: v2,
      addedNodeTypes: nodes.added,
      removedNodeTypes: nodes.removed,
      addedIoTypes: ios.added,
      removedIoTypes: ios.removed,
    };
  }

  /**
   * 检测远端实例版本漂移：当 remoteVersion !== activeVersion 且开启 autoSync 时触发拉取回调，
   * 保留旧版本目录并自动切换到新版本；拉取失败时优雅降级不阻断主流程。
   */
  async syncIfDrifted(
    remoteVersion: string,
    pullSnapshot: () => Promise<DslSnapshot>,
    sourceBase?: string,
  ): Promise<{
    drifted: boolean;
    synced: boolean;
    from: string | null;
    to: string;
    diff?: DslDiffSummary;
    staleWarning?: string;
  }> {
    const state = this.getActiveState();
    const from = state.version;
    if (!remoteVersion || from === remoteVersion) {
      return { drifted: false, synced: false, from, to: remoteVersion };
    }

    if (!state.autoSync) {
      return {
        drifted: true,
        synced: false,
        from,
        to: remoteVersion,
        staleWarning: `远端版本已升级为 ${remoteVersion}（本地锁定 ${from}，autoSync=off）`,
      };
    }

    // 如果本地已经缓存过该远端版本，直接切换指针即可（零网络开销）
    if (this.loadSnapshot(remoteVersion)) {
      this.useVersion(remoteVersion);
      return {
        drifted: true,
        synced: true,
        from,
        to: remoteVersion,
        ...(from ? { diff: this.diffVersions(from, remoteVersion) } : {}),
      };
    }

    try {
      const snap = await pullSnapshot();
      this.saveSnapshot({ ...snap, version: remoteVersion }, { sourceBase, activate: true });
      return {
        drifted: true,
        synced: true,
        from,
        to: remoteVersion,
        ...(from ? { diff: this.diffVersions(from, remoteVersion) } : {}),
      };
    } catch (e) {
      return {
        drifted: true,
        synced: false,
        from,
        to: remoteVersion,
        staleWarning: `自动同步 ${remoteVersion} DSL 快照失败，已降级使用本地基线：${(e as Error).message}`,
      };
    }
  }
}
