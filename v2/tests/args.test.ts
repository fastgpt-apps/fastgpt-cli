import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { extractGlobalArgs, parseCommandArgs } from '../src/core/args.ts';
import { CliError } from '../src/core/errors.ts';

describe('args: 类型感知严格解析器', () => {
  const schema = z.object({
    'inline-consts': z.boolean().default(false),
    fix: z.string().optional(),
    set: z.array(z.string()).optional(),
    limit: z.number().default(10),
    mode: z.enum(['fast', 'strict']).default('fast'),
  });

  test('布尔 flag 在位置参数前绝不吃掉位置参数', () => {
    const res = parseCommandArgs(['--inline-consts', 'wf.json'], {
      cmdName: 'wf lint',
      flagsSchema: schema,
    });
    expect(res.positionals).toEqual(['wf.json']);
    expect(res.flags['inline-consts']).toBe(true);
  });

  test('支持 --key=value 与 --no-flag 与 "-" stdin', () => {
    const res = parseCommandArgs(['-', '--fix=/tmp/out.json', '--no-inline-consts', '--limit=25'], {
      cmdName: 'wf lint',
      flagsSchema: schema,
    });
    expect(res.positionals).toEqual(['-']);
    expect(res.flags.fix).toBe('/tmp/out.json');
    expect(res.flags['inline-consts']).toBe(false);
    expect(res.flags.limit).toBe(25);
  });

  test('数组 flag 支持重复传入并合并', () => {
    const res = parseCommandArgs(['--set', 'u1:6', '--set', 'u2:4,u3:7'], {
      cmdName: 'iam access',
      flagsSchema: schema,
    });
    expect(res.flags.set).toEqual(['u1:6', 'u2:4', 'u3:7']);
  });

  test('未知 flag 立即报错并给出 Levenshtein 拼写建议', () => {
    try {
      parseCommandArgs(['--inlien-consts', 'wf.json'], {
        cmdName: 'wf lint',
        flagsSchema: schema,
      });
      expect.unreachable('应当抛错');
    } catch (e) {
      expect(e).toBeInstanceOf(CliError);
      const err = e as CliError;
      expect(err.subtype).toBe('unknown_flag');
      expect(err.details?.didYouMean).toBe('--inline-consts');
    }
  });

  test('全局参数提取支持 -v / -h / --compact / --fields / --account=x', () => {
    const { global, rest } = extractGlobalArgs([
      '--account=cloud',
      '--compact',
      '--fields',
      '_id,name',
      '-v',
      'status',
    ]);
    expect(global.account).toBe('cloud');
    expect(global.compact).toBe(true);
    expect(global.fields).toEqual(['_id', 'name']);
    expect(global.version).toBe(true);
    expect(rest).toEqual(['status']);
  });
});
