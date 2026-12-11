/**
 * 应用侧 & 知识库侧文件夹路径解析、嵌套遍历与类型防呆校验（A38 / A39 / A40 / A41）。
 *
 * FastGPT 4.18 文件夹铁律：
 * 1. 文件夹默认图标必须是静态路径 "/imgs/files/folder.svg"（core/app/type/folder 会 404，不传回退 logo.svg）
 * 2. 知识库 dataset/create 必填 intro（空串 "" 也要显式传）
 * 3. 应用侧分两类目录：
 *    - 普通应用（advanced / simple / chatAgent）与 folder → 只能归入 folder
 *    - 工具类（plugin / toolSet / httpToolSet / httpPlugin / mcpToolSet）与 toolFolder → 只能归入 toolFolder
 *    塞错目录会报 502007 parentFolderTypeMismatch，本模块在发起写请求前直接精准拦截。
 */
import fs from 'node:fs';
import { cliError } from '../core/errors.ts';
import type { FastGPTClient } from './client.ts';
import { isObjectId } from './tools.ts';

export const FOLDER_DEFAULT_AVATAR = '/imgs/files/folder.svg';

export const ALL_APP_LIST_TYPES = [
  'simple',
  'advanced',
  'plugin',
  'toolSet',
  'httpToolSet',
  'httpPlugin',
  'mcpToolSet',
  'folder',
  'toolFolder',
] as const;

export const APP_FOLDER_TYPES = new Set<string>(['folder', 'toolFolder']);
export const TOOL_APP_TYPES = new Set<string>(['plugin', 'toolSet', 'httpToolSet', 'httpPlugin', 'mcpToolSet', 'toolFolder']);

export interface AppPathEntry {
  id: string;
  name: string;
  type: string;
  intro?: string;
  avatar?: string;
  parentId: string | null;
  path: string;
}

export interface KbPathEntry {
  id: string;
  name: string;
  type: string;
  intro?: string;
  avatar?: string;
  parentId: string | null;
  path: string;
}

export interface ResolvedFolder {
  id: string | null;
  path: string;
  type: 'folder' | 'toolFolder' | null;
}

/** 规范化用户输入的目录路径（去掉多余前导/尾部斜杠；'/' / 'root' 表示根目录） */
export function normalizeFolderPathInput(raw: string): string {
  const s = raw.trim();
  if (!s || s === '/' || s.toLowerCase() === 'root') return '/';
  return s.replace(/^\/+|\/+$/g, '').replace(/\/+/g, '/');
}

/** 判断指定应用类型应归属哪类应用文件夹（普通应用 → folder；工具类 → toolFolder） */
export function requiredAppFolderType(appType: string): 'folder' | 'toolFolder' {
  return TOOL_APP_TYPES.has(appType) ? 'toolFolder' : 'folder';
}

/** 校验待移动/新建条目与目标应用文件夹类型是否兼容，不兼容时抛出友好错误而非裸 502007 */
export function assertAppFolderCompatibility(
  itemType: string,
  targetFolder: ResolvedFolder,
  itemLabel?: string,
): void {
  if (!targetFolder.id || !targetFolder.type) return; // 根目录对任意类型均合法
  const expected = requiredAppFolderType(itemType);
  if (targetFolder.type !== expected) {
    const targetName = itemLabel ? `"${itemLabel}"（${itemType}）` : `类型 "${itemType}"`;
    throw cliError('bad_usage', {
      message: `${targetName} 不能归入 "${targetFolder.path}"（类型 ${targetFolder.type}），FastGPT 要求归入 "${expected}" 类型文件夹`,
      hint:
        expected === 'toolFolder'
          ? 'plugin / toolSet / httpToolSet 等工具只能放入 toolFolder；可用 fastgpt wf mkdir <名> --type toolFolder 创建工具文件夹'
          : '普通应用（advanced / simple）只能放入普通 folder；可用 fastgpt wf mkdir <名> --type folder 创建应用文件夹',
      details: {
        itemType,
        expectedFolderType: expected,
        actualFolderType: targetFolder.type,
        targetFolderId: targetFolder.id,
        targetFolderPath: targetFolder.path,
      },
    });
  }
}

/** 检测移动操作是否会把文件夹移入自身或其子目录（防止成环） */
export function assertNoFolderCycle(
  movingId: string,
  targetFolderId: string | null,
  byId: Map<string, { id: string; parentId: string | null; path: string }>,
): void {
  if (!targetFolderId) return;
  let cur: string | null = targetFolderId;
  const seen = new Set<string>();
  while (cur && !seen.has(cur)) {
    if (cur === movingId) {
      throw cliError('bad_usage', {
        message: `不能将文件夹 "${byId.get(movingId)?.path ?? movingId}" 移动到自身或其子目录下`,
      });
    }
    seen.add(cur);
    cur = byId.get(cur)?.parentId ?? null;
  }
}

/** 解析单条/批量移动 ID 列表（支持位置参数、--ids a,b,c 与 --ids-file ids.txt） */
export function collectTargetIds(opts: { single?: string; ids?: string; idsFile?: string }): string[] {
  const out: string[] = [];
  const push = (s: string) => {
    const t = s.trim();
    if (t && !t.startsWith('#') && !out.includes(t)) out.push(t);
  };
  if (opts.single) push(opts.single);
  if (opts.ids) {
    for (const part of opts.ids.split(/[\s,]+/)) push(part);
  }
  if (opts.idsFile) {
    if (!fs.existsSync(opts.idsFile)) {
      throw cliError('bad_usage', { message: `ID 文件不存在：${opts.idsFile}` });
    }
    for (const line of fs.readFileSync(opts.idsFile, 'utf8').split(/\r?\n/)) {
      push(line);
    }
  }
  return out;
}

/** BFS 全量分页遍历应用与文件夹，返回带完整 path 的扁平列表 */
export async function listAllAppsWithPaths(
  client: FastGPTClient,
  opts?: { types?: readonly string[] },
): Promise<AppPathEntry[]> {
  const queryTypes = [...(opts?.types ?? ALL_APP_LIST_TYPES)];
  type Row = { _id: string; name: string; type: string; intro?: string; avatar?: string; parentId?: string | null };
  const fetchLevel = async (parentId: string | null): Promise<Row[]> => {
    const rows: Row[] = [];
    const pageSize = 100;
    for (let offset = 0; offset < 2000; offset += pageSize) {
      const raw = await client.post<Row[] | { list?: Row[]; total?: number }>(
        '/api/core/app/listV2',
        {
          parentId,
          type: queryTypes,
          pageSize,
          offset,
        },
        { retries: 2 },
      );
      const batch = Array.isArray(raw) ? raw : raw?.list ?? [];
      rows.push(...batch);
      if (batch.length < pageSize) break;
      if (!Array.isArray(raw) && typeof raw?.total === 'number' && rows.length >= raw.total) break;
    }
    return rows;
  };

  const result: AppPathEntry[] = [];
  const queue: Array<{ parentId: string | null; prefix: string }> = [{ parentId: null, prefix: '' }];
  const visited = new Set<string>();
  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const a of await fetchLevel(cur.parentId)) {
      if (!a._id || visited.has(a._id)) continue;
      visited.add(a._id);
      const fullPath = cur.prefix ? `${cur.prefix}/${a.name}` : a.name;
      if (APP_FOLDER_TYPES.has(a.type)) {
        queue.push({ parentId: a._id, prefix: fullPath });
      }
      result.push({
        id: a._id,
        name: a.name,
        type: a.type,
        ...(a.intro ? { intro: a.intro } : {}),
        ...(a.avatar ? { avatar: a.avatar } : {}),
        parentId: a.parentId ?? null,
        path: fullPath,
      });
    }
  }
  return result;
}

/** BFS 全量遍历知识库与文件夹，返回带完整 path 的扁平列表 */
export async function listAllDatasetsWithPaths(client: FastGPTClient): Promise<KbPathEntry[]> {
  type Row = { _id: string; name: string; type: string; intro?: string; avatar?: string; parentId?: string | null };
  const fetchLevel = async (parentId: string | null): Promise<Row[]> => {
    const raw = await client.post<Row[] | { list?: Row[] }>(
      '/api/core/dataset/list',
      { parentId },
      { retries: 2 },
    );
    return Array.isArray(raw) ? raw : raw?.list ?? [];
  };

  const result: KbPathEntry[] = [];
  const queue: Array<{ parentId: string | null; prefix: string }> = [{ parentId: null, prefix: '' }];
  const visited = new Set<string>();
  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const d of await fetchLevel(cur.parentId)) {
      if (!d._id || visited.has(d._id)) continue;
      visited.add(d._id);
      const fullPath = cur.prefix ? `${cur.prefix}/${d.name}` : d.name;
      if (d.type === 'folder') {
        queue.push({ parentId: d._id, prefix: fullPath });
      }
      result.push({
        id: d._id,
        name: d.name,
        type: d.type,
        ...(d.intro ? { intro: d.intro } : {}),
        ...(d.avatar ? { avatar: d.avatar } : {}),
        parentId: d.parentId ?? null,
        path: fullPath,
      });
    }
  }
  return result;
}

/** 在文件夹列表中按 ID 或路径（优先精确 path，次选唯一同名末端）解析目标文件夹 */
export function matchFolderByIdOrPath<T extends { id: string; name: string; type: string; path: string }>(
  folders: T[],
  rawTarget: string,
  kindLabel: string,
  hintCmd: string,
): ResolvedFolder {
  const norm = normalizeFolderPathInput(rawTarget);
  if (norm === '/') return { id: null, path: '/', type: null };

  if (isObjectId(norm)) {
    const hit = folders.find((f) => f.id === norm);
    if (!hit) {
      throw cliError('folder_not_found', {
        message: `未找到${kindLabel}文件夹 ID："${norm}"`,
        hint: `运行 ${hintCmd} 查看已有文件夹`,
        nextCommand: hintCmd,
      });
    }
    return { id: hit.id, path: hit.path, type: hit.type === 'toolFolder' ? 'toolFolder' : 'folder' };
  }

  // 1. 优先精确匹配完整路径
  const exact = folders.filter((f) => f.path === norm);
  if (exact.length === 1) {
    const f = exact[0]!;
    return { id: f.id, path: f.path, type: f.type === 'toolFolder' ? 'toolFolder' : 'folder' };
  }
  if (exact.length > 1) {
    throw cliError('bad_usage', {
      message: `${kindLabel}文件夹路径 "${norm}" 存在多个重名目录，请改用 24 位 folderId 指定`,
      details: { candidates: exact.map((f) => ({ id: f.id, path: f.path, type: f.type })) },
    });
  }

  // 2. 若不含斜杠，允许按唯一文件夹名匹配（如 "生产使用"）
  if (!norm.includes('/')) {
    const byName = folders.filter((f) => f.name === norm);
    if (byName.length === 1) {
      const f = byName[0]!;
      return { id: f.id, path: f.path, type: f.type === 'toolFolder' ? 'toolFolder' : 'folder' };
    }
    if (byName.length > 1) {
      throw cliError('bad_usage', {
        message: `${kindLabel}文件夹名称 "${norm}" 命中 ${byName.length} 个同名目录，请传完整路径或 folderId`,
        details: { candidates: byName.map((f) => ({ id: f.id, path: f.path, type: f.type })) },
      });
    }
  }

  throw cliError('folder_not_found', {
    message: `未找到${kindLabel}文件夹："${norm}"`,
    hint: `运行 ${hintCmd} 查看已有文件夹，或先用 mkdir 创建`,
    nextCommand: hintCmd,
    details: { availableFolders: folders.slice(0, 20).map((f) => ({ id: f.id, path: f.path, type: f.type })) },
  });
}

/** 解析应用侧目标文件夹（支持 '/'、folderId 或路径），可选传入已有列表避免重复请求 */
export async function resolveAppFolderTarget(
  client: FastGPTClient,
  rawTarget: string,
  opts?: { preloaded?: AppPathEntry[]; expectedFolderType?: 'folder' | 'toolFolder'; itemType?: string; itemLabel?: string },
): Promise<ResolvedFolder> {
  const norm = normalizeFolderPathInput(rawTarget);
  if (norm === '/') return { id: null, path: '/', type: null };
  const all = opts?.preloaded ?? (await listAllAppsWithPaths(client, { types: ['folder', 'toolFolder'] }));
  const folders = all.filter((a) => APP_FOLDER_TYPES.has(a.type));
  const resolved = matchFolderByIdOrPath(folders, norm, '应用', 'fastgpt wf ls --all --type folder');
  if (opts?.itemType) {
    assertAppFolderCompatibility(opts.itemType, resolved, opts.itemLabel);
  } else if (opts?.expectedFolderType && resolved.type && resolved.type !== opts.expectedFolderType) {
    assertAppFolderCompatibility(opts.expectedFolderType, resolved);
  }
  return resolved;
}

/** 解析知识库侧目标文件夹（支持 '/'、folderId 或路径） */
export async function resolveKbFolderTarget(
  client: FastGPTClient,
  rawTarget: string,
  opts?: { preloaded?: KbPathEntry[] },
): Promise<ResolvedFolder> {
  const norm = normalizeFolderPathInput(rawTarget);
  if (norm === '/') return { id: null, path: '/', type: null };
  const all = opts?.preloaded ?? (await listAllDatasetsWithPaths(client));
  const folders = all.filter((d) => d.type === 'folder');
  return matchFolderByIdOrPath(folders, norm, '知识库', 'fastgpt kb ls --all');
}
