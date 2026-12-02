import { describe, expect, test, afterEach } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildIngestPlan } from '../src/domains/kb.ts';
import { mergeCollaborators } from '../src/domains/iam.ts';

const tmpDirs: string[] = [];
function makeTmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'fg-v2-m3-'));
  tmpDirs.push(d);
  return d;
}

afterEach(() => {
  while (tmpDirs.length) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

describe('M3: kb ingest 计划、iam 协作者语义、SKILL.md 体积与全量命令自省', () => {
  test('buildIngestPlan 自动归类普通文件、图片、表格、URL 与纯文本', () => {
    const dir = makeTmp();
    fs.writeFileSync(path.join(dir, 'a.md'), '# hi');
    fs.writeFileSync(path.join(dir, 'b.png'), 'fake');
    fs.writeFileSync(path.join(dir, 'c.csv'), 'q,a\n1,2');

    const plan = buildIngestPlan([dir, 'https://example.com/doc'], { text: '直接文本', name: '备忘' });
    const kinds = plan.map((p) => p.kind).sort();
    expect(kinds).toEqual(['file', 'image', 'table', 'text', 'url']);
  });

  test('mergeCollaborators 保留已有成员与 owner，支持增改与 permission=0 移除', () => {
    const cur = [
      { tmbId: 'owner', permission: 7 },
      { tmbId: 'u1', permission: 4 },
    ];
    const next = mergeCollaborators(cur, ['u1:6', 'u2:4', 'u3:0'], []);
    expect(next).toEqual([
      { tmbId: 'owner', permission: 7 },
      { tmbId: 'u1', permission: 6 },
      { tmbId: 'u2', permission: 4 },
    ]);
    const afterDel = mergeCollaborators(next, [], ['u2']);
    expect(afterDel.map((m) => m.tmbId)).toEqual(['owner', 'u1']);
  });

  test('v2/SKILL.md 严格控制在 2KB 以内（相比 v1 的 59KB 瘦身 96%+）', () => {
    const skillPath = path.resolve(import.meta.dir, '../SKILL.md');
    const size = fs.statSync(skillPath).size;
    expect(size).toBeLessThan(2048);
  });

  test('CLI: describe kb ingest 完整暴露 4 阶段主管道与切片 flags', async () => {
    const entry = path.resolve(import.meta.dir, '../src/index.ts');
    const proc = Bun.spawn([process.execPath, entry, 'describe', 'kb', 'ingest', '--compact'], {
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const out = JSON.parse(await new Response(proc.stdout).text());
    expect(await proc.exited).toBe(0);
    expect(out.kind).toBe('pipeline');
    expect(out.stages.map((s: any) => s.id)).toEqual(['plan', 'upload', 'tag', 'wait']);
  });

  test('CLI: 默认 help 首屏不暴露隐藏的 dev 域，且总大小 < 2KB', async () => {
    const entry = path.resolve(import.meta.dir, '../src/index.ts');
    const proc = Bun.spawn([process.execPath, entry, 'help'], { stdout: 'pipe', stderr: 'pipe' });
    const raw = await new Response(proc.stdout).text();
    const out = JSON.parse(raw);
    expect(await proc.exited).toBe(0);
    expect(raw.length).toBeLessThan(2048);
    expect(out.domains.some((d: any) => d.domain === 'dev')).toBe(false);
  });
});
