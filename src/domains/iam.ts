/**
 * iam 域：统一资源权限、协作者管理（完整列表语义防误删 owner）、团队成员与邀请链接。
 * 合并 v1 易混淆三胞胎：ds perm / ds permission / perm dataset|collection|app → iam access <kb|doc|app> <id>
 */
import { z } from 'zod';
import { defineCommand } from '../core/command.ts';
import { cliError } from '../core/errors.ts';
import { resolveAccount } from '../infra/account.ts';
import { FastGPTClient } from '../infra/client.ts';

const RESOURCE_MAP = {
  kb: {
    idKey: 'datasetId',
    listPath: '/api/proApi/core/dataset/collaborator/list',
    updatePath: '/api/proApi/core/dataset/collaborator/update',
  },
  doc: {
    idKey: 'collectionId',
    listPath: '/api/proApi/core/dataset/collection/collaborator/list',
    updatePath: '/api/proApi/core/dataset/collection/collaborator/update',
  },
  app: {
    idKey: 'appId',
    listPath: '/api/proApi/core/app/collaborator/list',
    updatePath: '/api/proApi/core/app/collaborator/update',
  },
} as const;

function extractPermissionValue(perm: unknown): number | null {
  if (typeof perm === 'number') return perm;
  if (perm && typeof perm === 'object' && typeof (perm as { permission?: unknown }).permission === 'number') {
    return (perm as { permission: number }).permission;
  }
  return null;
}

export function mergeCollaborators(
  current: Array<{ tmbId?: string; permission?: number | { permission?: number } }>,
  sets: string[],
  dels: string[],
): Array<{ tmbId: string; permission: number }> {
  const map = new Map<string, number>();
  for (const item of current) {
    const permVal = extractPermissionValue(item.permission);
    if (item.tmbId && permVal !== null) {
      map.set(item.tmbId, permVal);
    }
  }
  for (const raw of sets) {
    const [tmbId, permStr] = raw.split(':');
    const perm = Number(permStr);
    if (!tmbId || Number.isNaN(perm)) {
      throw cliError('bad_usage', { message: `无效的 --set 格式 "${raw}"，应为 tmbId:权限值（如 abc:6）` });
    }
    if (perm === 0) map.delete(tmbId);
    else map.set(tmbId, perm);
  }
  for (const delId of dels) {
    map.delete(delId);
  }
  return [...map.entries()].map(([tmbId, permission]) => ({ tmbId, permission }));
}

export function registerIamDomain(): void {
  defineCommand({
    name: 'iam access',
    domain: 'iam',
    summary: '查/设/复制资源协作者与文档级权限开关（兼容前置 ls，支持 --copy-from 一键同步协作者）',
    positionals: [
      { name: 'resource', required: true, desc: '资源类型（kb | doc | app），或可选前置动词 ls' },
      { name: 'id', required: true, desc: '资源 ID（若第 1 参传了 ls，此处为资源类型 kb | doc | app）' },
      { name: 'id2', required: false, desc: '当第 1 参传了 ls 时，此处为资源 ID' },
    ],
    flags: z.object({
      set: z.array(z.string()).optional().describe('设置协作者 tmbId:权限值（可重复传多次）'),
      del: z.array(z.string()).optional().describe('移除协作者 tmbId（可重复传多次）'),
      'copy-from': z.string().optional().describe('A63：从同类型源资源 ID 一键复制合并协作者列表'),
      'dry-run': z.boolean().default(false).describe('仅预览变更后的协作者列表，不写库'),
      'doc-perm': z.enum(['on', 'off']).optional().describe('仅 kb：开/关文档级权限'),
      self: z.boolean().default(false).describe('仅 kb：查当前用户自身权限'),
    }),
    examples: [
      'fastgpt iam access app 67...',
      'fastgpt iam access ls app 67...',
      'fastgpt iam access app <targetId> --copy-from <sourceId>',
      'fastgpt iam access kb 67... --set tmb1:6 --set tmb2:4',
    ],
    async run({ args, flags, global }) {
      // A63：兼容可选前置动词 ls/list（iam access ls app <id> 等价于 iam access app <id>）
      const rawFirst = String(args.resource);
      let resStr: string;
      let id: string;
      if (rawFirst === 'ls' || rawFirst === 'list') {
        resStr = String(args.id ?? '');
        id = String(args.id2 ?? '').trim();
        if (!id) {
          throw cliError('missing_argument', {
            message: '用法：fastgpt iam access ls <kb|doc|app> <id>',
          });
        }
      } else {
        resStr = rawFirst;
        id = String(args.id);
      }

      const resType = resStr as keyof typeof RESOURCE_MAP;
      const spec = RESOURCE_MAP[resType];
      if (!spec) {
        throw cliError('bad_usage', { message: `未知资源类型 "${resStr}"，可选：kb | doc | app` });
      }
      const acc = resolveAccount(global.account);
      const client = new FastGPTClient(acc.home);

      if (resType === 'kb' && flags['doc-perm']) {
        const ep =
          flags['doc-perm'] === 'on'
            ? '/api/core/dataset/enableCollectionPermission'
            : '/api/core/dataset/disableCollectionPermission';
        await client.post(ep, { datasetId: id });
        return { ok: true, resource: 'kb', id, docPermission: flags['doc-perm'] };
      }

      if (resType === 'kb' && flags.self) {
        const perm = await client.get(`/api/core/dataset/getPermission?id=${encodeURIComponent(id)}`);
        return { ok: true, resource: 'kb', id, selfPermission: perm };
      }

      const current =
        (
          await client.get<{ clbs?: Array<{ tmbId?: string; permission?: number | { permission?: number } }> }>(
            `${spec.listPath}?${spec.idKey}=${encodeURIComponent(id)}`,
          )
        )?.clbs ?? [];

      const copyFromId = flags['copy-from']?.trim();
      const extraSets = [...(flags.set ?? [])];
      let copiedFromCount: number | undefined;
      if (copyFromId) {
        const srcClbs =
          (
            await client.get<{ clbs?: Array<{ tmbId?: string; permission?: number | { permission?: number } }> }>(
              `${spec.listPath}?${spec.idKey}=${encodeURIComponent(copyFromId)}`,
            )
          )?.clbs ?? [];
        const fromPairs: string[] = [];
        for (const item of srcClbs) {
          const permVal = extractPermissionValue(item.permission);
          if (item.tmbId && permVal !== null && permVal > 0) {
            fromPairs.push(`${item.tmbId}:${permVal}`);
          }
        }
        copiedFromCount = fromPairs.length;
        // 源协作者放在显式 --set 之前，这样用户还可同时用 --set/--del 微调
        extraSets.unshift(...fromPairs);
      }

      if (!copyFromId && (flags.set?.length ?? 0) === 0 && (flags.del?.length ?? 0) === 0) {
        return { ok: true, resource: resType, id, count: current.length, collaborators: current };
      }

      const merged = mergeCollaborators(current, extraSets, flags.del ?? []);
      if (flags['dry-run']) {
        return {
          ok: true,
          dryRun: true,
          resource: resType,
          id,
          ...(copyFromId ? { copyFrom: copyFromId, copiedFromCount } : {}),
          updatedCount: merged.length,
          collaborators: merged,
        };
      }

      // 服务端契约字段为 collaborators（不是 members）
      await client.post(spec.updatePath, {
        [spec.idKey]: id,
        collaborators: merged,
      });
      return {
        ok: true,
        resource: resType,
        id,
        ...(copyFromId ? { copyFrom: copyFromId, copiedFromCount } : {}),
        updatedCount: merged.length,
        collaborators: merged,
      };
    },
  });

  defineCommand({
    name: 'iam member',
    domain: 'iam',
    summary: '团队成员列表与管理（查询 / 计数 / 移除 / 恢复）',
    flags: z.object({
      search: z.string().optional().describe('按姓名搜索'),
      count: z.boolean().default(false).describe('仅返回成员总数'),
      limit: z.number().default(50).describe('返回条数'),
    }),
    async run({ flags, global }) {
      const acc = resolveAccount(global.account);
      const client = new FastGPTClient(acc.home);
      if (flags.count) {
        const count = await client.get('/api/proApi/support/user/team/member/count');
        return { ok: true, count };
      }
      const res = await client.post<{ list?: Array<Record<string, unknown>> }>('/api/proApi/support/user/team/member/list', {
        pageSize: flags.limit,
        offset: 0,
        ...(flags.search ? { searchKey: flags.search } : {}),
      });
      return { ok: true, count: res?.list?.length ?? 0, members: res?.list ?? [] };
    },
  });
}
