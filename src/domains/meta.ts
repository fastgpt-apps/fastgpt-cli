/**
 * 顶层元自省域：help / describe / status。
 * 全部离线或只读安全，确保 Agent 永远无需翻源码即可精准掌握 CLI 能力。
 */
import { z } from 'zod';
import { defineCommand, registry, type DomainName } from '../core/command.ts';
import { buildCommandDescribe, buildDomainHelp, buildRootHelp } from '../core/schema-gen.ts';
import { cliError, CliError, suggestClosest } from '../core/errors.ts';
import { resolveAccount } from '../infra/account.ts';
import { FastGPTClient } from '../infra/client.ts';
import { DslVersionStore } from '../infra/dsl-store.ts';
import { isLoopbackBypassed } from '../infra/net-env.ts';
import { getNodeSchema, listNodeSpecs } from '../dsl/nodes.ts';
import pkg from '../../package.json' with { type: 'json' };

const VALID_DOMAINS = new Set<DomainName>(['meta', 'env', 'wf', 'kb', 'run', 'iam', 'dev']);

export function registerMetaDomain(): void {
  defineCommand({
    name: 'help',
    domain: 'meta',
    summary: '极简意图路由与分域帮助（<1.5KB）',
    offline: true,
    positionals: [{ name: 'target', required: false, desc: '可选：域名（如 wf / kb / env）或命令名' }],
    flags: z.object({
      brief: z.boolean().default(false).describe('精简输出（默认已极简，保留向后兼容）'),
    }),
    examples: ['fastgpt help', 'fastgpt help wf', 'fastgpt help wf ship'],
    run({ positionals }) {
      if (positionals.length === 0) {
        return buildRootHelp(registry, pkg.version);
      }
      const first = positionals[0]!;
      if (positionals.length === 1 && VALID_DOMAINS.has(first as DomainName)) {
        return buildDomainHelp(registry, first as DomainName);
      }
      const matched = registry.match(positionals);
      if (matched) {
        return buildCommandDescribe(matched.cmd);
      }
      const hint = suggestClosest(positionals.join(' '), registry.allNames(true));
      throw cliError('unknown_command', {
        message: `未找到帮助主题：${positionals.join(' ')}`,
        hint: hint ? `你是不是想查：fastgpt describe ${hint}` : '运行 fastgpt help 查看全部域',
        nextCommand: hint ? `fastgpt describe ${hint}` : 'fastgpt help',
      });
    },
  });

  defineCommand({
    name: 'describe',
    domain: 'meta',
    summary: '输出单条命令的精确参数 Schema、示例及管道 Stage 列表',
    offline: true,
    positionals: [{ name: 'command', required: true, variadic: true, desc: '命令名，如 wf ship / env account' }],
    examples: ['fastgpt describe env account', 'fastgpt describe env dsl'],
    run({ positionals }) {
      const matched = registry.match(positionals);
      if (!matched) {
        const joined = positionals.join(' ');
        const suggestion = suggestClosest(joined, registry.allNames(true));
        throw cliError('unknown_command', {
          message: `未知命令：${joined}`,
          hint: suggestion ? `你是不是想查：fastgpt describe ${suggestion}` : '运行 fastgpt help 查看可用命令',
          nextCommand: suggestion ? `fastgpt describe ${suggestion}` : 'fastgpt help',
        });
      }
      return buildCommandDescribe(matched.cmd);
    },
  });

  defineCommand({
    name: 'schema',
    domain: 'meta',
    summary: '离线查询 36 个节点 DSL 能力清单、字段约束与示例（自动叠加当前账号 DSL 版本快照）',
    offline: true,
    positionals: [{ name: 'nodeType', required: false, desc: '节点类型（如 chat / code / datasetSearch），不传则列出全部 36 个节点' }],
    examples: ['fastgpt schema', 'fastgpt schema datasetSearch', 'fastgpt schema code --compact'],
    run({ args, global }) {
      const acc = resolveAccount(global.account);
      const store = new DslVersionStore(acc.home);
      const snapshot = store.loadSnapshot(global.dslVersion);
      const nodeType = args.nodeType as string | undefined;

      if (!nodeType) {
        const nodes = listNodeSpecs(snapshot);
        return {
          ok: true,
          total: nodes.length,
          dslVersion: snapshot?.version ?? 'builtin',
          nodes,
          next: 'fastgpt schema <nodeType> 查看单节点字段、引用与示例',
        };
      }
      return getNodeSchema(nodeType, snapshot);
    },
  });

  defineCommand({
    name: 'status',
    domain: 'meta',
    summary: '环境健康自检与下一步状态机（默认轻量校验会话有效性，支持 --offline / --deep）',
    offline: true,
    aliases: ['meta status'],
    flags: z.object({
      deep: z.boolean().default(false).describe('额外联网拉取实例版本与漂移状态'),
      offline: z.boolean().default(false).describe('纯离线模式：跳过会话有效性联网探测'),
    }),
    examples: ['fastgpt status', 'fastgpt status --deep', 'fastgpt status --offline'],
    async run({ flags, global }) {
      const acc = resolveAccount(global.account);
      const client = new FastGPTClient(acc.home);
      const dsl = new DslVersionStore(acc.home);
      const cfg = client.loadConfig();
      const dslState = dsl.getActiveState();
      const base = client.getBase();
      const hasCookie = Boolean(client.cookieHeader);

      let remoteVersion: string | null = null;
      let loggedIn: boolean | null = hasCookie ? null : false;
      let loginState: 'valid' | 'expired' | 'not_logged_in' | 'unreachable' | 'unchecked' = hasCookie
        ? 'unchecked'
        : 'not_logged_in';
      let probeError: string | undefined;

      // A43：已配置服务地址且存在本地 cookie 时，默认做一次轻量 tokenLogin 探测，防止过期 cookie 仍误报“环境已就绪”
      if (base && hasCookie && !flags.offline) {
        try {
          await client.get('/api/support/user/account/tokenLogin', { timeoutMs: 4000, retries: 0 });
          loggedIn = true;
          loginState = 'valid';
        } catch (e) {
          if (e instanceof CliError && (e.subtype === 'not_logged_in' || e.code === 401)) {
            loggedIn = false;
            loginState = 'expired';
          } else {
            loggedIn = null;
            loginState = 'unreachable';
            probeError = e instanceof Error ? e.message : String(e);
          }
        }
      }

      if (flags.deep && base && !flags.offline) {
        try {
          const initData = await client.get<{ systemVersion?: string }>('/api/common/system/getInitData', {
            auth: false,
            timeoutMs: 5000,
            retries: 0,
          });
          remoteVersion = initData?.systemVersion ?? null;
        } catch {
          remoteVersion = null;
        }
      }

      let nextCommand = 'fastgpt help';
      let why = '环境已就绪';
      if (!base) {
        nextCommand = 'fastgpt env init --preset cn';
        why = '尚未配置 FastGPT 服务地址';
      } else if (!hasCookie) {
        nextCommand = 'fastgpt env login --scan --no-wait';
        why = '尚未登录';
      } else if (loginState === 'expired') {
        nextCommand = 'fastgpt env login --scan --no-wait';
        why = '登录态已失效，请重新登录';
      } else if (loginState === 'unreachable') {
        nextCommand = 'fastgpt status --deep';
        why = '服务不可达或探测超时，无法确认登录态';
      }

      return {
        ok: true,
        version: pkg.version,
        account: { name: acc.name, source: acc.source, home: acc.home },
        service: {
          base: base || null,
          configured: Boolean(base),
          hasCookie,
          loginState,
          ...(loggedIn !== null ? { loggedIn } : {}),
          ...(probeError ? { probeError } : {}),
          configuredVersion: cfg.systemVersion ?? null,
          ...(remoteVersion ? { remoteVersion } : {}),
        },
        dsl: {
          activeVersion: dslState.version,
          autoSync: dslState.autoSync,
          cachedVersions: dsl.listVersions().map((v) => v.version),
          ...(remoteVersion && dslState.version && remoteVersion !== dslState.version ? { drifted: true } : {}),
        },
        network: { loopbackBypassed: isLoopbackBypassed() },
        why,
        next: nextCommand,
      };
    },
  });
}
