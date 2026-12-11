/**
 * env 域（完整版）：
 * - env init     配置服务地址 + 检测官网误填 + 探测实例版本 + 可选登录与 DSL 自动同步
 * - env login    密码登录 / 扫码登录（支持 --no-wait 非阻塞 split-flow + 私有化域名）
 * - env logout   清除当前账号会话
 * - env account  多账号隔离管理（ls | create | use | link | rm）
 * - env key      OpenAPI Key 隔离查看（脱敏防泄露）与创建
 * - env model    模型列表 / 真实 24 位 modelId 扫描缓存 / 清缓存（扫出模型自动解除阻断）
 * - env dsl      按「账号 × 实例版本」隔离的 DSL 快照管理（status | sync | use | diff）
 */
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { z } from 'zod';
import { defineCommand } from '../core/command.ts';
import { BASE_PRESETS, cliError } from '../core/errors.ts';
import {
  accountExists,
  assertAccountName,
  clearActiveAccount,
  ensureAccountHome,
  getAccountsDir,
  getActiveAccount,
  linkProjectAccount,
  listAccounts,
  resolveAccount,
  setActiveAccount,
  unlinkProjectAccount,
} from '../infra/account.ts';
import {
  detectWebsitePreset,
  passwordLogin,
  readSecretFromTty,
  resumeScan,
  scanLogin,
} from '../infra/auth.ts';
import { BlockerStore } from '../infra/blocker.ts';
import { FastGPTClient } from '../infra/client.ts';
import { pullDslSnapshotFromInstance } from '../infra/dsl-puller.ts';
import { DslVersionStore } from '../infra/dsl-store.ts';
import { fetchModelCatalog, ModelCatalogStore, probeModelsAvailability } from '../infra/model-catalog.ts';

function maskSecret(raw: string): string {
  if (raw.length <= 10) return '***';
  return `${raw.slice(0, 8)}...${raw.slice(-4)}`;
}

/** 查找同一 FastGPT 实例（相同 base）下已配置 OpenAPI Key 的其他本地账号（A70） */
export function findSiblingApiKeyAccounts(
  accountHome: string,
  accountName: string | null,
): Array<{ account: string; path: string; masked: string; key: string }> {
  let currentBase = '';
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(accountHome, 'config.json'), 'utf8')) as { base?: string };
    currentBase = typeof cfg.base === 'string' ? cfg.base.trim().replace(/\/+$/, '') : '';
  } catch {
    return [];
  }
  if (!currentBase) return [];

  const out: Array<{ account: string; path: string; masked: string; key: string }> = [];
  for (const acc of listAccounts()) {
    if (acc.name === accountName) continue;
    const otherBase = (acc.base ?? '').trim().replace(/\/+$/, '');
    if (otherBase !== currentBase) continue;
    const keyPath = path.join(acc.path, 'apikey');
    try {
      const key = fs.readFileSync(keyPath, 'utf8').trim();
      if (key) {
        out.push({ account: acc.name, path: keyPath, masked: maskSecret(key), key });
      }
    } catch {
      /* ignore */
    }
  }
  return out;
}

/** 读取当前账号的 OpenAPI Key（有账号绑定绝不回退 cwd，彻底杜绝多账号串区） */
export function resolveApiKey(accountHome: string, accountName: string | null, explicitKey?: string) {
  if (explicitKey) return { key: explicitKey, source: 'flag' as const, path: null };
  if (process.env.FASTGPT_APP_KEY) return { key: process.env.FASTGPT_APP_KEY, source: 'env' as const, path: null };
  const homeKey = path.join(accountHome, 'apikey');
  if (fs.existsSync(homeKey)) {
    const key = fs.readFileSync(homeKey, 'utf8').trim();
    if (key) return { key, source: 'account' as const, path: homeKey };
  }
  if (!accountName) {
    const legacy = '.fastgpt/apikey';
    if (fs.existsSync(legacy)) {
      const key = fs.readFileSync(legacy, 'utf8').trim();
      if (key) return { key, source: 'legacy-cwd' as const, path: legacy };
    }
  }
  return { key: null, source: null, path: homeKey };
}

/** A54：兼容 FastGPT 不同版本 /api/core/ai/model/list 返回直接数组或 { models, providers } / { list } 对象包装 */
export function extractModelList(raw: unknown): {
  models: Array<{ model?: string; name?: string; type?: string; provider?: string; [k: string]: unknown }>;
  providerCount?: number;
} {
  if (raw === null || raw === undefined) return { models: [] };
  if (Array.isArray(raw)) {
    return { models: raw as Array<{ model?: string; name?: string; type?: string; provider?: string }> };
  }
  if (typeof raw === 'object') {
    const rec = raw as Record<string, unknown>;
    const providerCount = Array.isArray(rec.providers) ? rec.providers.length : undefined;
    for (const key of ['models', 'list', 'data'] as const) {
      if (Array.isArray(rec[key])) {
        return {
          models: rec[key] as Array<{ model?: string; name?: string; type?: string; provider?: string }>,
          ...(providerCount !== undefined ? { providerCount } : {}),
        };
      }
    }
    throw cliError('api_error', {
      message: '模型列表接口返回了非预期的对象结构（缺少 models/list 数组）',
      details: { keys: Object.keys(rec).slice(0, 20) },
    });
  }
  throw cliError('api_error', {
    message: `模型列表接口返回了非预期类型（${typeof raw}）`,
  });
}

export function registerEnvDomain(): void {
  defineCommand({
    name: 'env init',
    domain: 'env',
    summary: '初始化服务地址、探测实例版本并可选登录（自动纠错官网域名）',
    offline: true,
    mutating: true,
    flags: z.object({
      preset: z.enum(['cn', 'global', 'local']).optional().describe('快速预设：cn | global | local'),
      base: z.string().optional().describe('私有化部署服务地址'),
      user: z.string().optional().describe('登录账号（手机号/邮箱）'),
      pass: z.string().optional().describe('登录密码'),
    }),
    examples: [
      'fastgpt env init --preset cn',
      'fastgpt env init --base http://192.168.1.10:3000 --user root --pass ******',
    ],
    async run({ flags, global }) {
      const acc = resolveAccount(global.account);
      const client = new FastGPTClient(acc.home);

      let base = flags.base || (flags.preset ? BASE_PRESETS[flags.preset].base : null);
      if (!base) {
        throw cliError('not_configured', {
          message: '请通过 --preset <cn|global|local> 或 --base <url> 指定服务地址',
          options: Object.entries(BASE_PRESETS).map(([preset, v]) => ({
            preset,
            label: v.label,
            base: v.base,
            ...('hint' in v ? { hint: v.hint } : {}),
          })),
        });
      }

      base = base.replace(/\/$/, '');
      const websitePreset = detectWebsitePreset(base);
      if (websitePreset) {
        const correct = BASE_PRESETS[websitePreset].base;
        throw cliError('base_looks_like_website', {
          message: `${base} 是官网/文档地址，不是 FastGPT 应用服务地址`,
          hint: `请改用 ${correct}，或直接传 --preset ${websitePreset}`,
          nextCommand: `fastgpt env init --preset ${websitePreset}`,
        });
      }

      // 探测远端服务与版本号
      client.saveConfig({ base });
      let systemVersion: string | null = null;
      try {
        const initData = await client.get<{ systemVersion?: string }>('/api/common/system/getInitData', {
          auth: false,
          timeoutMs: 8000,
        });
        systemVersion = initData?.systemVersion ?? null;
        if (systemVersion) client.saveConfig({ systemVersion });
      } catch {
        /* 探测失败不阻断保存，交由后续诊断提示 */
      }

      let loggedInUser: Record<string, unknown> | null = null;
      if (flags.user && flags.pass) {
        loggedInUser = await passwordLogin(client, flags.user, flags.pass);
      }

      // 若探测到版本号，自动检测 DSL 版本漂移并同步
      let dslSync: unknown = null;
      if (systemVersion) {
        const store = new DslVersionStore(acc.home);
        dslSync = await store.syncIfDrifted(systemVersion, () => pullDslSnapshotFromInstance(client), base);
      }

      return {
        ok: true,
        account: acc.name ?? 'default',
        base,
        systemVersion,
        loggedIn: Boolean(loggedInUser || client.cookieHeader),
        ...(loggedInUser ? { user: loggedInUser } : {}),
        ...(dslSync ? { dslSync } : {}),
        next: loggedInUser || client.cookieHeader ? 'fastgpt status' : 'fastgpt env login --scan --no-wait',
      };
    },
  });

  defineCommand({
    name: 'env login',
    domain: 'env',
    summary: '登录 FastGPT（支持密码登录、无回显交互登录、以及 --scan 扫码两段式）',
    offline: true,
    mutating: true,
    flags: z.object({
      user: z.string().optional().describe('账号（手机号/邮箱）'),
      pass: z.string().optional().describe('密码'),
      scan: z.boolean().default(false).describe('使用浏览器扫码登录'),
      'no-wait': z.boolean().default(false).describe('扫码时立即返回 sessionId（专供 Agent 非阻塞）'),
      wait: z.boolean().default(false).describe('继续等待已有扫码会话完成'),
      'session-id': z.string().optional().describe('配合 --wait 使用的扫码会话 ID'),
      timeout: z.number().default(240).describe('扫码超时秒数'),
    }),
    examples: [
      'fastgpt env login --user 13800000000 --pass ******',
      'fastgpt env login --scan --no-wait',
      'fastgpt env login --scan --wait --session-id 9432',
    ],
    async run({ flags, global }) {
      const acc = resolveAccount(global.account);
      const client = new FastGPTClient(acc.home);
      client.requireBase();

      if (flags.wait || flags['session-id']) {
        if (!flags['session-id']) {
          throw cliError('missing_argument', { message: '--wait 需要配合 --session-id <id> 使用' });
        }
        return resumeScan(client, flags['session-id'], { timeoutSec: flags.timeout });
      }

      if (flags.scan) {
        return scanLogin(client, { timeoutSec: flags.timeout, noWait: flags['no-wait'] });
      }

      let user = flags.user;
      let pass = flags.pass;

      if (!user || !pass) {
        if (!process.stdin.isTTY) {
          throw cliError('missing_argument', {
            message: '非交互终端请传 --user 与 --pass，或使用 --scan --no-wait 扫码',
            nextCommand: 'fastgpt env login --scan --no-wait',
          });
        }
        if (!user) {
          const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
          try {
            user = (await rl.question('账号（手机号/邮箱）: ')).trim();
          } finally {
            rl.close();
          }
        }
        if (!pass) {
          pass = (await readSecretFromTty('密码（无回显）: ')).trim();
        }
      }

      if (!user || !pass) {
        throw cliError('missing_argument', { message: '账号或密码不能为空' });
      }

      const loggedUser = await passwordLogin(client, user, pass);
      return {
        ok: true,
        account: acc.name ?? 'default',
        base: client.getBase(),
        user: loggedUser,
        next: 'fastgpt status',
      };
    },
  });

  defineCommand({
    name: 'env logout',
    domain: 'env',
    summary: '清除当前账号的本地登录态（cookies.json）',
    offline: true,
    mutating: true,
    run({ global }) {
      const acc = resolveAccount(global.account);
      const client = new FastGPTClient(acc.home);
      client.clearCookies();
      return { ok: true, account: acc.name ?? 'default', loggedOut: true };
    },
  });

  defineCommand({
    name: 'env account',
    domain: 'env',
    summary: '管理多实例/多客户账号隔离（ls | create | use | link | rm）',
    offline: true,
    positionals: [
      { name: 'action', required: false, desc: 'ls（默认）| create | use | link | rm' },
      { name: 'name', required: false, desc: '账号名称（create/use/link/rm 时必填）' },
    ],
    flags: z.object({
      preset: z.enum(['cn', 'global', 'local']).optional().describe('快速预设服务地址'),
      base: z.string().optional().describe('自定义服务地址（私有化部署）'),
      use: z.boolean().default(false).describe('create 时同时设为全局默认账号'),
      link: z.boolean().default(false).describe('create 时同时绑定当前目录'),
      clear: z.boolean().default(false).describe('use/link 时清除当前绑定'),
      dir: z.string().optional().describe('link 时指定目标项目目录'),
      confirm: z.boolean().default(false).describe('rm 删除账号目录时的确认开关'),
    }),
    examples: [
      'fastgpt env account ls',
      'fastgpt env account create clientA --base http://192.168.1.10:3000 --use',
      'fastgpt env account use --clear',
    ],
    run({ args, flags, global }) {
      const action = (args.action as string | undefined) ?? 'ls';
      const name = args.name as string | undefined;

      if (action === 'ls' || action === 'list') {
        const cur = resolveAccount(global.account);
        return {
          ok: true,
          accountsDir: getAccountsDir(),
          active: getActiveAccount(),
          current: cur,
          accounts: listAccounts(),
        };
      }

      if (action === 'use') {
        if (flags.clear) {
          clearActiveAccount();
          return { ok: true, active: null, message: '已清除全局默认账号' };
        }
        if (!name) throw cliError('missing_argument', { message: '用法：fastgpt env account use <name> | --clear' });
        const valid = assertAccountName(name);
        if (!accountExists(valid)) {
          throw cliError('bad_usage', { message: `账号 "${valid}" 不存在，请先 env account create ${valid}` });
        }
        setActiveAccount(valid);
        return { ok: true, active: valid };
      }

      if (action === 'link') {
        if (flags.clear) {
          const removed = unlinkProjectAccount(flags.dir);
          return { ok: true, unlinked: removed };
        }
        if (!name) throw cliError('missing_argument', { message: '用法：fastgpt env account link <name> | --clear' });
        const valid = assertAccountName(name);
        const file = linkProjectAccount(valid, flags.dir);
        return { ok: true, linked: valid, file };
      }

      if (action === 'create') {
        if (!name) throw cliError('missing_argument', { message: '用法：fastgpt env account create <name> --preset|--base' });
        const valid = assertAccountName(name);
        const base = flags.base || (flags.preset ? BASE_PRESETS[flags.preset].base : null);
        if (!base) {
          throw cliError('missing_argument', { message: '请通过 --preset <cn|global|local> 或 --base <url> 指定服务地址' });
        }
        const home = path.join(getAccountsDir(), valid);
        const client = new FastGPTClient(home);
        client.saveConfig({ base: base.replace(/\/$/, '') });
        if (flags.use) setActiveAccount(valid);
        let linkedFile: string | undefined;
        if (flags.link) linkedFile = linkProjectAccount(valid, flags.dir);
        return {
          ok: true,
          created: valid,
          base: base.replace(/\/$/, ''),
          home,
          active: flags.use ? valid : getActiveAccount(),
          ...(linkedFile ? { linkedFile } : {}),
        };
      }

      if (action === 'rm' || action === 'remove') {
        if (!name) throw cliError('missing_argument', { message: '用法：fastgpt env account rm <name> --confirm' });
        const valid = assertAccountName(name);
        const home = path.join(getAccountsDir(), valid);
        if (!fs.existsSync(home)) {
          throw cliError('bad_usage', { message: `账号 "${valid}" 不存在` });
        }
        if (!flags.confirm) {
          return {
            ok: true,
            dryRun: true,
            wouldDelete: home,
            next: `fastgpt env account rm ${valid} --confirm`,
          };
        }
        fs.rmSync(home, { recursive: true, force: true });
        if (getActiveAccount() === valid) clearActiveAccount();
        return { ok: true, deleted: valid };
      }

      throw cliError('bad_usage', {
        message: `未知操作：env account ${action}`,
        hint: '可用子操作：ls | create | use | link | rm',
      });
    },
  });

  defineCommand({
    name: 'env key',
    domain: 'env',
    summary: '查看当前账号 OpenAPI Key 来源（脱敏）、创建新 Key 或复用同实例账号 Key',
    offline: true,
    positionals: [
      { name: 'action', required: false, desc: 'show（默认）| create | reuse' },
      { name: 'fromAccount', required: false, desc: 'reuse 时指定同实例源账号名（同实例仅 1 个有 Key 账号时可省）' },
    ],
    flags: z.object({
      name: z.string().default('fastgpt-cli').describe('create 时的密钥备注名'),
    }),
    examples: ['fastgpt env key show', 'fastgpt env key create --name ci-runner', 'fastgpt env key reuse int'],
    async run({ args, flags, global }) {
      const acc = resolveAccount(global.account);
      const action = (args.action as string | undefined) ?? 'show';

      if (action === 'show') {
        const info = resolveApiKey(acc.home, acc.name);
        const siblings = !info.key ? findSiblingApiKeyAccounts(acc.home, acc.name) : [];
        return {
          ok: true,
          account: acc.name ?? 'default',
          hasKey: Boolean(info.key),
          source: info.source,
          path: info.path,
          ...(info.key
            ? { masked: maskSecret(info.key) }
            : {
                ...(siblings.length > 0
                  ? {
                      sameBaseKeyAccounts: siblings.map((s) => ({ account: s.account, masked: s.masked })),
                      hint: `同实例账号「${siblings[0]!.account}」已有 OpenAPI Key，可直接复用或新建`,
                      next: `fastgpt env key reuse ${siblings[0]!.account}`,
                    }
                  : { next: 'fastgpt env key create --name cli' }),
              }),
        };
      }

      if (action === 'reuse' || action === 'copy') {
        const siblings = findSiblingApiKeyAccounts(acc.home, acc.name);
        const fromName = typeof args.fromAccount === 'string' && args.fromAccount.trim() ? args.fromAccount.trim() : undefined;
        let picked = fromName ? siblings.find((s) => s.account === fromName) : siblings.length === 1 ? siblings[0] : undefined;
        if (!picked) {
          if (siblings.length === 0) {
            throw cliError('apikey_missing', {
              message: '同实例其他账号均未配置 OpenAPI Key，无法复用',
              hint: '请运行 fastgpt env key create --name cli 为当前账号新建 Key',
              nextCommand: 'fastgpt env key create --name cli',
            });
          }
          throw cliError('bad_usage', {
            message: fromName
              ? `未找到同实例且含 OpenAPI Key 的账号 "${fromName}"`
              : `同实例存在多个含 OpenAPI Key 的账号，请指定源账号名`,
            details: { availableAccounts: siblings.map((s) => ({ account: s.account, masked: s.masked })) },
            nextCommand: `fastgpt env key reuse ${siblings[0]!.account}`,
          });
        }
        ensureAccountHome(acc.home);
        const keyPath = path.join(acc.home, 'apikey');
        fs.writeFileSync(keyPath, picked.key + '\n', { mode: 0o600 });
        return {
          ok: true,
          account: acc.name ?? 'default',
          reusedFrom: picked.account,
          savedTo: keyPath,
          masked: picked.masked,
        };
      }

      if (action === 'create') {
        const client = new FastGPTClient(acc.home);
        const created = await client.post<string | { apiKey?: string }>('/api/support/openapi/create', {
          name: flags.name,
        });
        const key = typeof created === 'string' ? created : created?.apiKey;
        if (!key) throw cliError('api_error', { message: '创建 OpenAPI Key 未返回密钥文本' });
        ensureAccountHome(acc.home);
        const keyPath = path.join(acc.home, 'apikey');
        fs.writeFileSync(keyPath, key + '\n', { mode: 0o600 });
        return {
          ok: true,
          account: acc.name ?? 'default',
          savedTo: keyPath,
          masked: maskSecret(key),
        };
      }

      throw cliError('bad_usage', { message: `未知操作：env key ${action}`, hint: '可用子操作：show | create | reuse' });
    },
  });

  defineCommand({
    name: 'env model',
    domain: 'env',
    summary: '查看实例模型与 24 位 modelId 目录（关联多模态能力，支持 --probe 实测通道可用性）',
    positionals: [{ name: 'action', required: false, desc: 'id（默认）| ls | clear-cache' }],
    flags: z.object({
      type: z.enum(['llm', 'embedding', 'tts', 'stt', 'rerank']).optional().describe('按模型类型过滤'),
      refresh: z.boolean().default(false).describe('id 时忽略缓存实时重扫'),
      name: z.string().optional().describe('按名称或厂商子串过滤'),
      vision: z.boolean().default(false).describe('仅看支持图片理解（vision）的模型'),
      video: z.boolean().default(false).describe('仅看支持视频理解（video）的模型'),
      probe: z.boolean().default(false).describe('A68：对对话模型实时发起免落库通道探活，筛出 401/下线模型'),
    }),
    examples: [
      'fastgpt env model id',
      'fastgpt env model id --probe',
      'fastgpt env model ls --type llm --video',
    ],
    async run({ args, flags, global }) {
      const acc = resolveAccount(global.account);
      const store = new ModelCatalogStore(acc.home);
      const action = (args.action as string | undefined) ?? 'id';

      if (action === 'clear-cache') {
        return { ok: true, account: acc.name ?? 'default', cleared: store.clear(), cachePath: store.file };
      }

      const client = new FastGPTClient(acc.home);

      const filterModels = <T extends { name?: string; model?: string; provider?: string; type?: string; vision?: boolean; video?: boolean; config?: { vision?: boolean; video?: boolean } }>(
        arr: T[],
      ): T[] =>
        arr.filter((m) => {
          if (flags.type && m.type !== flags.type) return false;
          if (flags.vision && !(m.vision === true || m.config?.vision === true)) return false;
          if (flags.video && !(m.video === true || m.config?.video === true)) return false;
          if (
            flags.name &&
            !`${m.name ?? ''} ${m.model ?? ''} ${m.provider ?? ''}`.toLowerCase().includes(flags.name.toLowerCase())
          ) {
            return false;
          }
          return true;
        });

      if (action === 'ls' || action === 'list') {
        // A61：优先直拉 /api/core/ai/model/catalog（一次同时返回 24 位 modelId + 名称 + 多模态能力），旧版回退 model/list
        const catalog = await fetchModelCatalog(client);
        if (catalog && catalog.length > 0) {
          const filtered = filterModels(catalog);
          return {
            ok: true,
            source: 'catalog',
            total: filtered.length,
            hasModelIds: true,
            models: filtered,
          };
        }

        const raw = await client.get<unknown>('/api/core/ai/model/list');
        const { models: list, providerCount } = extractModelList(raw);
        const filtered = filterModels(list);
        return {
          ok: true,
          source: 'list',
          total: filtered.length,
          hasModelIds: false,
          ...(providerCount !== undefined ? { providerCount } : {}),
          hint: '当前实例 /api/core/ai/model/list 不含 24 位 modelId，工作流所需 modelId 请用 fastgpt env model id 查看',
          models: filtered,
        };
      }

      if (action === 'id') {
        const scanned = await store.scanFromTeam(client, { refresh: flags.refresh });
        if (scanned.models.length > 0) {
          // 扫出可用模型自动清除历史 model_id_unavailable 阻断
          const blocker = new BlockerStore(acc.home);
          if (blocker.get()?.code === 'model_id_unavailable') blocker.clear();
        }
        const filtered = filterModels(scanned.models);
        if (flags.probe) {
          const probeResults = await probeModelsAvailability(client, filtered);
          const probeById = new Map(probeResults.map((p) => [p.modelId, p]));
          const enriched = filtered.map((m) => {
            const p = probeById.get(m.modelId);
            return {
              ...m,
              probeStatus: p?.status ?? 'skipped',
              ...(p ? { probeElapsedMs: p.elapsedMs } : {}),
              ...(p?.error ? { probeError: p.error } : {}),
              ...(p?.reason ? { probeReason: p.reason } : {}),
            };
          });
          return {
            ok: true,
            account: acc.name ?? 'default',
            source: scanned.source,
            scannedAt: scanned.scannedAt,
            probed: true,
            count: enriched.length,
            availableCount: probeResults.filter((p) => p.status === 'ok').length,
            failedCount: probeResults.filter((p) => p.status === 'failed').length,
            models: enriched,
          };
        }
        return {
          ok: true,
          account: acc.name ?? 'default',
          source: scanned.source,
          scannedAt: scanned.scannedAt,
          count: filtered.length,
          models: filtered,
        };
      }

      throw cliError('bad_usage', { message: `未知操作：env model ${action}`, hint: '可用子操作：id | ls | clear-cache' });
    },
  });

  defineCommand({
    name: 'env dsl',
    domain: 'env',
    summary: '管理当前账号的 DSL 版本隔离快照（status | sync | use | diff）',
    offline: true,
    positionals: [
      { name: 'action', required: false, desc: 'status（默认）| sync | use | diff' },
      { name: 'v1', required: false, desc: '版本号（use / diff 时传入）' },
      { name: 'v2', required: false, desc: '对比目标版本号（diff 时传入）' },
    ],
    flags: z.object({
      'auto-sync': z.enum(['on', 'off']).optional().describe('开启或关闭实例升级自动同步 DSL 快照'),
      force: z.boolean().default(false).describe('sync 时忽略已缓存版本强制重拉'),
      app: z.string().optional().describe('sync 时指定 advanced 应用 appId 以拉取完整编辑器 bundle'),
    }),
    examples: [
      'fastgpt env dsl status',
      'fastgpt env dsl sync',
      'fastgpt env dsl use 4.17.3',
      'fastgpt env dsl diff 4.15.2 4.17.3',
    ],
    async run({ args, flags, global }) {
      const acc = resolveAccount(global.account);
      const store = new DslVersionStore(acc.home);
      const action = (args.action as string | undefined) ?? 'status';

      if (flags['auto-sync']) {
        store.setActiveState({ autoSync: flags['auto-sync'] === 'on' });
      }

      if (action === 'status') {
        const state = store.getActiveState();
        return {
          ok: true,
          account: acc.name ?? 'default',
          activeVersion: state.version,
          autoSync: state.autoSync,
          updatedAt: state.updatedAt ?? null,
          versions: store.listVersions(),
        };
      }

      if (action === 'sync') {
        const client = new FastGPTClient(acc.home);
        const base = client.requireBase();
        const prevVer = store.getActiveState().version;
        const snap = await pullDslSnapshotFromInstance(client, { appId: flags.app });
        const meta = store.saveSnapshot(snap, { sourceBase: base, activate: true });
        return {
          ok: true,
          account: acc.name ?? 'default',
          version: meta.version,
          sha256: meta.sha256,
          flowNodeTypeCount: snap.flowNodeTypes.length,
          ioValueTypeCount: snap.ioValueTypes.length,
          ...(prevVer && prevVer !== meta.version ? { diff: store.diffVersions(prevVer, meta.version) } : {}),
        };
      }

      if (action === 'use') {
        const ver = args.v1 as string | undefined;
        if (!ver) throw cliError('missing_argument', { message: '用法：fastgpt env dsl use <version>' });
        const next = store.useVersion(ver);
        return { ok: true, account: acc.name ?? 'default', activeVersion: next.version };
      }

      if (action === 'diff') {
        const v1 = args.v1 as string | undefined;
        const v2 = args.v2 as string | undefined;
        if (!v1 || !v2) throw cliError('missing_argument', { message: '用法：fastgpt env dsl diff <v1> <v2>' });
        return { ok: true, ...store.diffVersions(v1, v2) };
      }

      throw cliError('bad_usage', {
        message: `未知操作：env dsl ${action}`,
        hint: '可用子操作：status | sync | use | diff',
      });
    },
  });
}
