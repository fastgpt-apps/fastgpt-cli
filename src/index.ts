#!/usr/bin/env bun
/**
 * FastGPT CLI v2 极薄入口（<140 行，同时兼容 Bun 与 Node.js 18+ 运行时）。
 * 只负责：注册域 → 全局参数预处理 → 命令路由 → 统一离线/阻断/鉴权门控 → 输出与错误兜底。
 */
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { extractGlobalArgs, parseCommandArgs } from './core/args.ts';
import { bindPositionals, registry } from './core/command.ts';
import { CliError, cliError, suggestClosest } from './core/errors.ts';
import { emitJson, flushStdout } from './core/output.ts';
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

declare const __BUILD_COMMIT__: string | undefined;
declare const __BUILD_TIME__: string | undefined;

const BUILD_COMMIT = typeof __BUILD_COMMIT__ === 'string' ? __BUILD_COMMIT__ : 'dev';
const BUILD_TIME = typeof __BUILD_TIME__ === 'string' ? __BUILD_TIME__ : null;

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
      emitJson(
        {
          ok: true,
          name: pkg.name,
          version: pkg.version,
          commit: BUILD_COMMIT,
          ...(BUILD_TIME ? { builtAt: BUILD_TIME } : {}),
          runtime: typeof Bun !== 'undefined' ? `bun ${Bun.version}` : `node ${process.version}`,
        },
        { compact, fields },
      );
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
        : cliError('internal_error', {
            message: err instanceof Error ? err.message : String(err),
            details: {
              errorName: err instanceof Error ? err.name : typeof err,
              ...(err instanceof Error && err.stack
                ? { stack: err.stack.split('\n').slice(0, 4).join('\n') }
                : {}),
            },
          });
    emitJson(cliErr.toEnvelope(), { compact });
    return cliErr.exitCode;
  }
}

function isDirectEntry(): boolean {
  if (typeof Bun !== 'undefined' && (import.meta as { main?: boolean }).main) return true;
  const entryArg = process.argv[1];
  if (!entryArg) return false;
  try {
    return fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(entryArg);
  } catch {
    return false;
  }
}

if (isDirectEntry()) {
  const code = await runCli(process.argv.slice(2));
  await flushStdout();
  process.exit(code);
}
