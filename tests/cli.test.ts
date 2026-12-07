import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';

const ENTRY = path.resolve(import.meta.dir, '../src/index.ts');
const NODE_BIN = path.resolve(import.meta.dir, '../bin/fastgpt.mjs');

async function runBin(args: string[], env: Record<string, string> = {}) {
  const proc = Bun.spawn([process.execPath, ENTRY, ...args], {
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env, ...env },
  });
  const stdout = await new Response(proc.stdout).text();
  const stderr = await new Response(proc.stderr).text();
  const code = await proc.exited;
  return { code, stdout, stderr, json: stdout.trim() ? JSON.parse(stdout) : null };
}

describe('CLI v2 端到端契约测试', () => {
  test('-v 输出版本号且退出码 0', async () => {
    const r = await runBin(['-v']);
    expect(r.code).toBe(0);
    expect(r.json.ok).toBe(true);
    expect(r.json.version).toContain('2.0.0');
  });

  test('-h 输出极简首屏 help (<1.5KB)', async () => {
    const r = await runBin(['-h']);
    expect(r.code).toBe(0);
    expect(r.stdout.length).toBeLessThan(1500);
    expect(Array.isArray(r.json.domains)).toBe(true);
  });

  test('describe env dsl 输出完整参数 Schema', async () => {
    const r = await runBin(['describe', 'env', 'dsl', '--compact']);
    expect(r.code).toBe(0);
    expect(r.stdout.includes('\n  ')).toBe(false); // --compact 单行输出
    expect(r.json.name).toBe('env dsl');
    expect(r.json.flags.some((f: any) => f.flag === '--auto-sync')).toBe(true);
  });

  test('拼错命令名返回建议 next_command 且退出码 1', async () => {
    const r = await runBin(['statuz']);
    expect(r.code).toBe(1);
    expect(r.json.ok).toBe(false);
    expect(r.json.error.subtype).toBe('unknown_command');
    expect(r.json.error.next_command).toContain('status');
  });

  test('Node.js 兼容入口 bin/fastgpt.mjs 可独立运行 -v / help / describe / wf lint', () => {
    if (!fs.existsSync(NODE_BIN)) return;
    const nodeExec = Bun.which('node');
    if (!nodeExec) return;

    const runNode = (args: string[]) => {
      const proc = Bun.spawnSync({ cmd: [nodeExec, NODE_BIN, ...args], stdout: 'pipe', stderr: 'pipe' });
      return { code: proc.exitCode, json: JSON.parse(proc.stdout.toString()) };
    };

    const rVer = runNode(['-v']);
    expect(rVer.code).toBe(0);
    expect(rVer.json.ok).toBe(true);
    expect(rVer.json.runtime).toContain('node ');

    const rHelp = runNode(['help', '--compact']);
    expect(rHelp.code).toBe(0);
    expect(rHelp.json.domains.length).toBe(5);

    const rDesc = runNode(['describe', 'wf', 'schedule', '--compact']);
    expect(rDesc.code).toBe(0);
    expect(rDesc.json.name).toBe('wf schedule');

    const exampleFile = path.resolve(import.meta.dir, '../examples/dsl-basic.json');
    const rLint = runNode(['wf', 'lint', exampleFile, '--compact']);
    expect(rLint.code).toBe(0);
    expect(rLint.json.ok).toBe(true);
  });
});
