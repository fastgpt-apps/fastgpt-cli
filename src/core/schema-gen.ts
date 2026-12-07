/**
 * 自省文档生成器（100% 从 CommandRegistry 自动派生，零漂移）。
 *
 * - buildRootHelp()     首屏极简路由（<1.2KB，彻底告别 v1 的 13.8KB 巨型 JSON）
 * - buildDomainHelp()   单域精简命令列表
 * - buildCommandDesc()  单条命令精确 JSON Schema（含位置参数、flags 类型/枚举/默认值、管道 Stage 列表）
 */
import { extractFlagMeta } from './args.ts';
import type { CommandDef, CommandRegistry, DomainName } from './command.ts';

const DOMAIN_LABELS: Record<DomainName, string> = {
  meta: '元自省（status / help / describe / schema）',
  env: '环境、账号、认证、密钥、模型与 DSL 版本同步',
  wf: '工作流与应用交付管道（wf ship → lint/check/push/diff/test/ui）',
  kb: '知识库入库管道（kb ingest → plan/upload/tag/wait）与文档管理',
  run: '对话执行与线上日志/节点轨迹追踪',
  iam: '资源协作者、文档权限与团队成员管理',
  dev: '维护者校准工具（隐藏域）',
};

export function buildRootHelp(reg: CommandRegistry, version: string): Record<string, unknown> {
  const visible = reg.list({ includeHidden: false });
  const topLevel: string[] = [];
  const domainSummary: Record<string, string[]> = {};
  for (const cmd of visible) {
    if (cmd.domain === 'meta') {
      topLevel.push(cmd.name);
    } else {
      (domainSummary[cmd.domain] ??= []).push(cmd.name);
    }
  }

  return {
    version,
    usage: 'fastgpt <cmd> [args] [flags]',
    principle: '主管道一键闭环，任意 Stage 均可单独调用；所有参数与节点 Schema 均可离线自省。',
    topLevel: topLevel.join(' | '),
    globalFlags: ['--account <name>', '--compact', '--fields a,b', '--schema', '-h/--help', '-v/--version'],
    domains: Object.entries(domainSummary).map(([domain, cmds]) => ({
      domain,
      about: DOMAIN_LABELS[domain as DomainName] ?? domain,
      commands: cmds.join(' | '),
    })),
    next: 'fastgpt describe <cmd> 查看精确参数 Schema；fastgpt help <domain> 查看单域详情',
  };
}

export function buildDomainHelp(reg: CommandRegistry, domain: DomainName): Record<string, unknown> {
  const cmds = reg.list({ domain, includeHidden: domain === 'dev' });
  return {
    domain,
    about: DOMAIN_LABELS[domain] ?? domain,
    commands: cmds.map((c) => ({
      name: c.name,
      summary: c.summary,
      ...(c.pipelineMeta ? { kind: 'pipeline', stages: c.pipelineMeta.stages.map((s) => s.id) } : {}),
      ...(c.offline ? { offline: true } : {}),
    })),
    next: cmds[0] ? `fastgpt describe ${cmds[0].name}` : 'fastgpt help',
  };
}

export function buildCommandDescribe(cmd: CommandDef<any>): Record<string, unknown> {
  const flagsMeta = [...extractFlagMeta(cmd.flags, cmd.shorts).values()].map((m) => ({
    flag: `--${m.name}`,
    ...(m.short ? { short: `-${m.short}` } : {}),
    type: m.kind,
    required: m.required,
    ...(m.defaultValue !== undefined ? { default: m.defaultValue } : {}),
    ...(m.enumValues ? { enum: m.enumValues } : {}),
    ...(m.description ? { desc: m.description } : {}),
  }));

  return {
    name: cmd.name,
    domain: cmd.domain,
    kind: cmd.pipelineMeta ? 'pipeline' : 'command',
    summary: cmd.summary,
    offline: Boolean(cmd.offline),
    mutating: Boolean(cmd.mutating),
    positionals: (cmd.positionals ?? []).map((p) => ({
      name: p.variadic ? `${p.name}...` : p.name,
      required: Boolean(p.required),
      desc: p.desc,
    })),
    flags: flagsMeta,
    ...(cmd.pipelineMeta
      ? {
          stages: cmd.pipelineMeta.stages,
          sliceFlags: ['--until <stage>', '--skip <s1,s2>', '--only <s1,s2>'],
        }
      : {}),
    ...(cmd.examples?.length ? { examples: cmd.examples } : {}),
  };
}
