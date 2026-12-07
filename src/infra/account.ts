/**
 * 多账号隔离管理（彻底修复 v1 路径穿越与导入即建目录污染 Bug）。
 *
 * 优先级：--account <name> > FASTGPT_ACCOUNT > <dir>/.fastgpt/account > ~/.fastgpt/active > 默认目录
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { cliError } from '../core/errors.ts';

const ACCOUNT_NAME_RE = /^[A-Za-z0-9_\-\u4e00-\u9fa5][A-Za-z0-9._\-\u4e00-\u9fa5]*$/;

export function getBaseDir(): string {
  return path.resolve(process.env.FASTGPT_HOME || path.join(os.homedir(), '.fastgpt'));
}

export function getAccountsDir(): string {
  return path.join(getBaseDir(), 'accounts');
}

/** 严格校验账号名，禁止 . / .. / 路径分隔符 */
export function assertAccountName(name: string): string {
  if (
    !name ||
    name === '.' ||
    name === '..' ||
    name.includes('..') ||
    name.includes('/') ||
    name.includes('\\') ||
    !ACCOUNT_NAME_RE.test(name)
  ) {
    throw cliError('invalid_account_name', {
      message: `账号名不合法：${name}`,
      details: { name },
    });
  }
  return name;
}

export function accountFromProject(startDir = process.cwd()): { account: string; root: string } | null {
  let dir = path.resolve(startDir);
  while (true) {
    const f = path.join(dir, '.fastgpt', 'account');
    try {
      const name = fs.readFileSync(f, 'utf8').trim();
      if (name) {
        assertAccountName(name);
        return { account: name, root: dir };
      }
    } catch {
      /* 不存在或非法则继续向上查找 */
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

export function getActiveAccount(): string | null {
  try {
    const name = fs.readFileSync(path.join(getBaseDir(), 'active'), 'utf8').trim();
    if (!name) return null;
    return assertAccountName(name);
  } catch {
    return null;
  }
}

export function setActiveAccount(name: string): void {
  const valid = assertAccountName(name);
  fs.mkdirSync(getBaseDir(), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(getBaseDir(), 'active'), valid, { mode: 0o600 });
}

export function clearActiveAccount(): void {
  try {
    fs.unlinkSync(path.join(getBaseDir(), 'active'));
  } catch {
    /* ignore */
  }
}

export function linkProjectAccount(name: string, dir = process.cwd()): string {
  const valid = assertAccountName(name);
  const d = path.join(path.resolve(dir), '.fastgpt');
  fs.mkdirSync(d, { recursive: true });
  const target = path.join(d, 'account');
  fs.writeFileSync(target, valid, { mode: 0o644 });
  return target;
}

export function unlinkProjectAccount(dir = process.cwd()): boolean {
  try {
    fs.unlinkSync(path.join(path.resolve(dir), '.fastgpt', 'account'));
    return true;
  } catch {
    return false;
  }
}

export type AccountSource = 'arg' | 'env' | 'project' | 'active' | 'default';

export interface ResolvedAccount {
  name: string | null;
  source: AccountSource;
  home: string;
}

/**
 * 解析当前生效账号（纯只读操作，绝不自动创建目录）。
 */
export function resolveAccount(explicitName?: string): ResolvedAccount {
  let name: string | null = null;
  let source: AccountSource = 'default';

  if (explicitName) {
    name = assertAccountName(explicitName);
    source = 'arg';
  } else if (process.env.FASTGPT_ACCOUNT) {
    name = assertAccountName(process.env.FASTGPT_ACCOUNT);
    source = 'env';
  } else {
    const proj = accountFromProject();
    if (proj) {
      name = proj.account;
      source = 'project';
    } else {
      const act = getActiveAccount();
      if (act) {
        name = act;
        source = 'active';
      }
    }
  }

  if (!name) {
    return { name: null, source: 'default', home: getBaseDir() };
  }
  return { name, source, home: path.join(getAccountsDir(), name) };
}

/** 延迟创建账号目录：仅在实际写入配置/Cookie/快照时调用 */
export function ensureAccountHome(home: string): void {
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
}

export interface AccountInfo {
  name: string;
  base: string | null;
  systemVersion: string | null;
  hasCookie: boolean;
  path: string;
}

export function listAccounts(): AccountInfo[] {
  const dir = getAccountsDir();
  let entries: fs.Dirent[] = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }

  const out: AccountInfo[] = [];
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const home = path.join(dir, e.name);
    let cfg: Record<string, unknown> = {};
    try {
      cfg = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8')) as Record<string, unknown>;
    } catch {
      /* ignore */
    }
    out.push({
      name: e.name,
      base: typeof cfg.base === 'string' ? cfg.base : null,
      systemVersion:
        typeof cfg.systemVersion === 'string'
          ? cfg.systemVersion
          : typeof cfg.instanceVersion === 'string'
            ? cfg.instanceVersion
            : null,
      hasCookie: fs.existsSync(path.join(home, 'cookies.json')),
      path: home,
    });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

export function accountExists(name: string): boolean {
  const valid = assertAccountName(name);
  return fs.existsSync(path.join(getAccountsDir(), valid));
}
