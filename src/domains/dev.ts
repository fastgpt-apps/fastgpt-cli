/**
 * dev 域（隐藏维护域，不出现在默认 help 首屏，避免污染普通业务 Agent 上下文）。
 */
import { z } from 'zod';
import { defineCommand } from '../core/command.ts';
import { resolveAccount } from '../infra/account.ts';
import { FastGPTClient } from '../infra/client.ts';
import { pullDslSnapshotFromInstance } from '../infra/dsl-puller.ts';
import { DslVersionStore } from '../infra/dsl-store.ts';
import { listNodeSpecs } from '../dsl/nodes.ts';

export function registerDevDomain(): void {
  defineCommand({
    name: 'dev calibrate',
    domain: 'dev',
    hidden: true,
    summary: '维护者工具：拉取目标实例前端节点枚举并与本地 36 节点注册表比对漂移',
    flags: z.object({
      write: z.boolean().default(false).describe('将抽取快照写入当前账号 dsl/<version>/'),
      app: z.string().optional().describe('指定 advanced 应用 appId 以加载完整编辑器 chunk'),
    }),
    async run({ flags, global }) {
      const acc = resolveAccount(global.account);
      const client = new FastGPTClient(acc.home);
      const snap = await pullDslSnapshotFromInstance(client, { appId: flags.app });
      const localTypes = new Set(listNodeSpecs().map((n) => n.flowNodeType));
      const onlineOnly = snap.flowNodeTypes.filter((t) => !localTypes.has(t));
      if (flags.write) {
        new DslVersionStore(acc.home).saveSnapshot(snap, { sourceBase: client.requireBase(), activate: true });
      }
      return {
        ok: true,
        instanceVersion: snap.version,
        onlineNodeCount: snap.flowNodeTypes.length,
        localNodeCount: localTypes.size,
        missingLocalConstructors: onlineOnly,
        saved: flags.write,
      };
    },
  });
}
