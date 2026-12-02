import { describe, expect, test, afterEach } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { assertAccountName, resolveAccount, listAccounts } from '../src/infra/account.ts';
import { DslVersionStore } from '../src/infra/dsl-store.ts';
import { matchesBaseHost } from '../src/infra/browser.ts';
import { CliError } from '../src/core/errors.ts';

const tmpDirs: string[] = [];
function makeTmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'fg-v2-test-'));
  tmpDirs.push(d);
  return d;
}

afterEach(() => {
  while (tmpDirs.length) {
    const d = tmpDirs.pop()!;
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe('infra: 账号安全隔离 & DSL 版本隔离与自动更新', () => {
  test('账号名禁止路径穿越（.. / . / 斜杠）', () => {
    for (const bad of ['..', '.', '../tmp', 'a/b', 'a\\b', '..hidden']) {
      expect(() => assertAccountName(bad)).toThrow(CliError);
    }
    expect(assertAccountName('client-prod_1')).toBe('client-prod_1');
    expect(assertAccountName('客户A')).toBe('客户A');
  });

  test('resolveAccount 只读不建目录（拼错 --account 不再污染 accounts 列表）', () => {
    const base = makeTmp();
    const prev = process.env.FASTGPT_HOME;
    process.env.FASTGPT_HOME = base;
    try {
      const resolved = resolveAccount('typo-ghost');
      expect(fs.existsSync(resolved.home)).toBe(false);
      expect(listAccounts()).toEqual([]);
    } finally {
      process.env.FASTGPT_HOME = prev;
    }
  });

  test('DSL 按版本隔离存储、diff 对比与漂移自动同步', async () => {
    const home = makeTmp();
    const store = new DslVersionStore(home);

    store.saveSnapshot(
      { version: '4.15.2', flowNodeTypes: ['workflowStart', 'chatNode'], ioValueTypes: ['string'] },
      { sourceBase: 'http://192.168.50.9:3000' },
    );
    expect(store.getActiveState().version).toBe('4.15.2');

    // 模拟远端升级到 4.17.3：自动同步、保留 4.15.2、返回 diff
    const syncRes = await store.syncIfDrifted(
      '4.17.3',
      async () => ({
        version: '4.17.3',
        flowNodeTypes: ['workflowStart', 'chatNode', 'loopRun'],
        ioValueTypes: ['string', 'arrayString'],
      }),
      'http://192.168.50.9:3000',
    );

    expect(syncRes.drifted).toBe(true);
    expect(syncRes.synced).toBe(true);
    expect(syncRes.from).toBe('4.15.2');
    expect(syncRes.to).toBe('4.17.3');
    expect(syncRes.diff?.addedNodeTypes).toEqual(['loopRun']);
    expect(syncRes.diff?.addedIoTypes).toEqual(['arrayString']);

    // 两个版本均隔离保留，可随时切回 4.15.2
    expect(store.listVersions().map((v) => v.version)).toEqual(['4.15.2', '4.17.3']);
    store.useVersion('4.15.2');
    expect(store.loadSnapshot()?.flowNodeTypes).toEqual(['workflowStart', 'chatNode']);
  });

  test('私有化 IP/域名匹配（修复 v1 扫码登录硬编码 fastgpt 缺陷）', () => {
    expect(matchesBaseHost('http://192.168.50.9:3000/login', 'http://192.168.50.9:3000')).toBe(true);
    expect(matchesBaseHost('192.168.50.9', 'http://192.168.50.9:3000')).toBe(true);
    expect(matchesBaseHost('.mycompany.com', 'https://ai.mycompany.com')).toBe(true);
    expect(matchesBaseHost('other.com', 'https://ai.mycompany.com')).toBe(false);
  });
});
