import { describe, expect, test, afterEach } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { detectWebsitePreset } from '../src/infra/auth.ts';
import { BlockerStore } from '../src/infra/blocker.ts';
import { ModelCatalogStore } from '../src/infra/model-catalog.ts';
import { extractEnumsFromChunk } from '../src/infra/dsl-puller.ts';
import { resolveApiKey } from '../src/domains/env.ts';

const tmpDirs: string[] = [];
function makeTmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'fg-v2-m1-'));
  tmpDirs.push(d);
  return d;
}

afterEach(() => {
  while (tmpDirs.length) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe('M1: env 认证/阻断/模型缓存/DSL 抽取', () => {
  test('detectWebsitePreset 精准拦截官网/文档域名并给出正确 preset', () => {
    expect(detectWebsitePreset('https://fastgpt.cn')).toBe('cn');
    expect(detectWebsitePreset('https://doc.fastgpt.cn')).toBe('cn');
    expect(detectWebsitePreset('https://fastgpt.io')).toBe('global');
    expect(detectWebsitePreset('https://fastgpt.run')).toBe('global');
    expect(detectWebsitePreset('https://cloud.fastgpt.cn')).toBeNull();
    expect(detectWebsitePreset('http://192.168.1.10:3000')).toBeNull();
  });

  test('BlockerStore 写入、读取、信封包装与清除', () => {
    const home = makeTmp();
    const store = new BlockerStore(home);
    expect(store.get()).toBeNull();

    store.set({
      code: 'model_id_unavailable',
      message: '团队未配置模型',
      hint: '请在后台配置',
      resolvedBy: 'env model id --refresh',
    });
    const rec = store.get();
    expect(rec?.code).toBe('model_id_unavailable');

    const env = store.toEnvelope(rec!) as any;
    expect(env.ok).toBe(false);
    expect(env.blocked).toBe(true);
    expect(env.error.dead_end).toBe(true);

    store.clear();
    expect(store.get()).toBeNull();
  });

  test('ModelCatalogStore 按 base 隔离缓存，切换实例不串区', () => {
    const home = makeTmp();
    const store = new ModelCatalogStore(home);
    store.write('https://cloud.fastgpt.cn', [{ modelId: '67a1b2c3d4e5f60718293a4b', fromAppId: 'app1' }]);

    const hit = store.read('https://cloud.fastgpt.cn');
    expect(hit.hit).toBe(true);
    expect(hit.models.length).toBe(1);

    // 换了 base 必须 miss
    const miss = store.read('http://192.168.1.10:3000');
    expect(miss.hit).toBe(false);

    // refresh=true 必须 miss
    expect(store.read('https://cloud.fastgpt.cn', { refresh: true }).hit).toBe(false);
  });

  test('extractEnumsFromChunk 从混淆前端 chunk 准确抽取三类枚举', () => {
    const fakeChunk = `
      ((a={}).workflowStart="workflowStart",a.emptyNode="emptyNode",a.loopStart="loopStart",a.ifElseNode="ifElseNode",a.chatNode="chatNode");
      ((b={}).arrayString="arrayString",b.chatHistory="chatHistory",b.arrayAny="arrayAny",b.datasetQuote="datasetQuote",b.string="string");
      ((c={}).addInputParam="addInputParam",c.agentGenerated="agentGenerated",c.selectLLMModel="selectLLMModel");
    `;
    const enums = extractEnumsFromChunk(fakeChunk);
    expect(enums.flowNodeTypes).toContain('workflowStart');
    expect(enums.flowNodeTypes).toContain('chatNode');
    expect(enums.ioValueTypes).toContain('datasetQuote');
    expect(enums.inputTypes).toContain('selectLLMModel');
  });

  test('resolveApiKey 在多账号绑定下绝不回退 cwd/.fastgpt/apikey', () => {
    const home = makeTmp();
    const prevEnv = process.env.FASTGPT_APP_KEY;
    delete process.env.FASTGPT_APP_KEY;
    try {
      const noKey = resolveApiKey(home, 'clientA');
      expect(noKey.key).toBeNull();

      fs.writeFileSync(path.join(home, 'apikey'), 'fastgpt-secret-1234567890\n');
      const hasKey = resolveApiKey(home, 'clientA');
      expect(hasKey.source).toBe('account');
      expect(hasKey.key).toBe('fastgpt-secret-1234567890');
    } finally {
      if (prevEnv !== undefined) process.env.FASTGPT_APP_KEY = prevEnv;
    }
  });

  test('CLI: env init --base https://fastgpt.cn 返回 base_looks_like_website (exit 10)', async () => {
    const home = makeTmp();
    const entry = path.resolve(import.meta.dir, '../src/index.ts');
    const proc = Bun.spawn([process.execPath, entry, 'env', 'init', '--base', 'https://fastgpt.cn'], {
      stdout: 'pipe',
      stderr: 'pipe',
      env: { ...process.env, FASTGPT_HOME: home },
    });
    const out = JSON.parse(await new Response(proc.stdout).text());
    const code = await proc.exited;
    expect(code).toBe(10);
    expect(out.ok).toBe(false);
    expect(out.error.subtype).toBe('base_looks_like_website');
    expect(out.error.next_command).toContain('--preset cn');
  });
});
