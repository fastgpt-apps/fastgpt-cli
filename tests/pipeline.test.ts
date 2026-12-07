import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { defineCommand, registry } from '../src/core/command.ts';
import { definePipeline } from '../src/core/pipeline.ts';
import { CliError } from '../src/core/errors.ts';

describe('pipeline: 主管道与派生原子子命令', () => {
  const executed: string[] = [];

  const stageA = defineCommand({
    name: 'demo lint',
    domain: 'dev',
    hidden: true,
    summary: 'stage A',
    offline: true,
    flags: z.object({ strict: z.boolean().default(false) }),
    run({ flags }) {
      executed.push(`lint:${flags.strict}`);
      return { ok: true, step: 'lint' };
    },
  });

  const stageB = defineCommand({
    name: 'demo test',
    domain: 'dev',
    hidden: true,
    summary: 'stage B',
    offline: true,
    flags: z.object({ failTest: z.boolean().default(false) }),
    run({ flags }) {
      executed.push('test');
      if (flags.failTest) throw new CliError('workflow_validate_failed', { message: '断言失败' });
      return { ok: true, step: 'test' };
    },
  });

  const stageC = defineCommand({
    name: 'demo ui',
    domain: 'dev',
    hidden: true,
    summary: 'stage C (failOpen)',
    offline: true,
    run() {
      executed.push('ui');
      throw new Error('无 Chrome');
    },
  });

  const pipe = definePipeline({
    name: 'demo ship',
    domain: 'dev',
    summary: '主管道测试',
    offline: true,
    stages: [
      { id: 'lint', cmd: stageA, required: true },
      { id: 'test', cmd: stageB },
      { id: 'ui', cmd: stageC, failOpen: true },
    ],
  });

  test('主管道按序执行且 failOpen 阶段不阻断主流程', async () => {
    executed.length = 0;
    const res = (await pipe.run({
      args: {},
      positionals: [],
      flags: { strict: true, failTest: false },
      global: { compact: false, quiet: true, help: false, version: false, schema: false },
    })) as any;

    expect(res.ok).toBe(true);
    expect(executed).toEqual(['lint:true', 'test', 'ui']);
    expect(res.stages.ui.skipped).toBe(true);
  });

  test('支持 --until 切片与 --skip 跳过阶段', async () => {
    executed.length = 0;
    const res = (await pipe.run({
      args: {},
      positionals: [],
      flags: { until: 'test', skip: ['lint'], strict: false, failTest: false },
      global: { compact: false, quiet: true, help: false, version: false, schema: false },
    })) as any;

    expect(res.executedStages).toEqual(['test']);
    expect(executed).toEqual(['test']);
  });

  test('阶段失败时短路并返回 failedAt 与独立复现命令', async () => {
    executed.length = 0;
    try {
      await pipe.run({
        args: {},
        positionals: [],
        flags: { strict: false, failTest: true },
        global: { compact: false, quiet: true, help: false, version: false, schema: false },
      });
      expect.unreachable('应当短路抛错');
    } catch (e) {
      expect(e).toBeInstanceOf(CliError);
      const err = e as CliError;
      expect(err.failedAt).toBe('test');
      expect(err.nextCommand).toBe('fastgpt demo test');
    }
  });

  test('派生子命令已注册在全局 registry 中可单独调用', () => {
    expect(registry.get('demo test')).toBeDefined();
    expect(registry.get('demo ship')?.pipelineMeta?.stages.map((s) => s.id)).toEqual(['lint', 'test', 'ui']);
  });
});
