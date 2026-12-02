#!/usr/bin/env bun
/**
 * FastGPT CLI v2 极薄入口（<120 行）。
 * 只负责：注册域 → 全局参数预处理 → 命令路由 → 统一离线/阻断/鉴权门控 → 输出与错误兜底。
 */
import { extractGlobalArgs, parseCommandArgs } from './core/args.ts';
import { bindPositionals, registry } from './core/command.ts';
import { CliError, cliError, suggestClosest } from './core/errors.ts';
import { emitJson } from './core/output.ts';
import { buildCommandDescribe, buildDomainHelp, buildRootHelp } from './core/schema-gen.ts';
import { resolveAccount } from './infra/account.ts';
import { BlockerStore } from './infra/blocker.ts';
import { FastGPTClient } from './infra/client.ts';
import { registerMetaDomain } from './domains/meta.ts';
import { registerEnvDomain } from './domains/env.ts';
import { registerRunDomain } from './domains/run.ts';
import { registerWfDomain } from './domains/wf.ts';
import { registerKbDomain } from './domains/kb.ts';
import { registerIamDomain } from './domains/iam.ts';
import { registerDevDomain } from './domains/dev.ts';
import pkg from '../package.json' with { type: 'json' };

registerMetaDomain();
registerEnvDomain();
registerRunDomain();
registerWfDomain();
registerKbDomain();
registerIamDomain();
registerDevDomain();

export async function runCli(argv: string[]): Promise<number> {
  let compact = false;
  let fields: string[] | undefined;

  try {
    const { global, rest } = extractGlobalArgs(argv);
    compact = global.compact;
    fields = global.fields;

    if (global.version) {
      emitJson({ ok: true, name: pkg.name, version: pkg.version, runtime: `bun ${Bun.version}` }, { compact, fields });
      return 0;
    }

    if (rest.length === 0 || (global.help && rest.length === 0)) {
      emitJson(buildRootHelp(registry, pkg.version), { compact, fields });
      return 0;
    }

    const matched = registry.match(rest);

    if (global.help || global.schema) {
      if (matched) {
        emitJson(buildCommandDescribe(matched.cmd), { compact, fields });
        return 0;
      }
      if (rest.length === 1) {
        const domainCmds = registry.list({ domain: rest[0] as any, includeHidden: rest[0] === 'dev' });
        if (domainCmds.length > 0) {
          emitJson(buildDomainHelp(registry, rest[0] as any), { compact, fields });
          return 0;
        }
      }
      emitJson(buildRootHelp(registry, pkg.version), { compact, fields });
      return 0;
    }

    if (!matched) {
      const attempt = rest.slice(0, 2).join(' ');
      const suggestion = suggestClosest(attempt, registry.allNames(false));
      throw cliError('unknown_command', {
        message: `未知命令：${attempt}`,
        hint: suggestion ? `你是不是想运行：fastgpt ${suggestion}` : '运行 fastgpt help 查看全部正交命令',
        nextCommand: suggestion ? `fastgpt describe ${suggestion}` : 'fastgpt help',
      });
    }

    const { cmd, consumed } = matched;
    const rawCmdTokens = rest.slice(consumed);
    const { positionals, flags } = parseCommandArgs(rawCmdTokens, {
      cmdName: cmd.name,
      flagsSchema: cmd.flags,
      shorts: cmd.shorts,
    });
    const boundArgs = bindPositionals(cmd, positionals);

    // 统一强制停止层检查（由 defineCommand({ blockedBy }) 声明驱动）
    const acc = resolveAccount(global.account);
    if (cmd.blockedBy && cmd.blockedBy.length > 0) {
      const blocker = new BlockerStore(acc.home);
      const activeBlock = blocker.get();
      if (activeBlock && cmd.blockedBy.includes(activeBlock.code)) {
        emitJson(blocker.toEnvelope(activeBlock), { compact });
        return 14;
      }
    }

    // 统一离线/在线鉴权门控（由 defineCommand({ offline }) 声明驱动，不再手写白名单）
    if (!cmd.offline) {
      const client = new FastGPTClient(acc.home);
      client.requireBase();
      if (!client.cookieHeader) {
        throw cliError('not_logged_in');
      }
    }

    const result = await cmd.run({
      args: boundArgs,
      positionals,
      flags,
      global,
    });

    if (result !== undefined) {
      emitJson(result, { compact, fields });
    }
    return 0;
  } catch (err) {
    const cliErr =
      err instanceof CliError
        ? err
        : cliError('api_error', { message: err instanceof Error ? err.message : String(err) });
    emitJson(cliErr.toEnvelope(), { compact });
    return cliErr.exitCode;
  }
}

if (import.meta.main) {
  const code = await runCli(process.argv.slice(2));
  process.exit(code);
}
