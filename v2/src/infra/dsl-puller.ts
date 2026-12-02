/**
 * 从目标 FastGPT 实例自己的前端 JS chunk 抽取 DSL 节点类型与 IO 枚举快照。
 * 只读取目标实例自身下发的前端资源，确保商业版与开源版、不同小版本完全准确隔离。
 */
import type { FastGPTClient } from './client.ts';
import type { DslSnapshot } from './dsl-store.ts';

const ENUM_SIGNATURES: Record<'flowNodeType' | 'ioValueType' | 'inputType', string[]> = {
  flowNodeType: ['workflowStart', 'emptyNode', 'loopStart', 'ifElseNode'],
  ioValueType: ['arrayString', 'chatHistory', 'arrayAny', 'datasetQuote'],
  inputType: ['addInputParam', 'agentGenerated', 'selectLLMModel'],
};

/** 从打包后的 chunk 文本中按签名提取枚举值集合 */
export function extractEnumsFromChunk(chunkText: string): {
  flowNodeTypes: string[];
  ioValueTypes: string[];
  inputTypes: string[];
} {
  const result = {
    flowNodeTypes: new Set<string>(),
    ioValueTypes: new Set<string>(),
    inputTypes: new Set<string>(),
  };

  // 匹配形如 x.workflowStart="workflowStart" 或 x["workflowStart"]="workflowStart"
  const blockRe = /\(\(\w+=\{\}\)[^{;]{0,6000}\)/g;
  const assignRe = /(?:\.([A-Za-z0-9_$]+)|\["([^"]+)"\])\s*=\s*"([A-Za-z0-9_$-]+)"/g;

  let bm: RegExpExecArray | null;
  while ((bm = blockRe.exec(chunkText)) !== null) {
    const block = bm[0];
    const values: string[] = [];
    let am: RegExpExecArray | null;
    assignRe.lastIndex = 0;
    while ((am = assignRe.exec(block)) !== null) {
      if (am[3]) values.push(am[3]);
    }
    if (values.length < 3) continue;
    const valSet = new Set(values);

    for (const [kind, sigs] of Object.entries(ENUM_SIGNATURES) as Array<[keyof typeof ENUM_SIGNATURES, string[]]>) {
      const hitCount = sigs.filter((s) => valSet.has(s)).length;
      if (hitCount >= 2) {
        const target =
          kind === 'flowNodeType'
            ? result.flowNodeTypes
            : kind === 'ioValueType'
              ? result.ioValueTypes
              : result.inputTypes;
        for (const v of values) target.add(v);
      }
    }
  }

  return {
    flowNodeTypes: [...result.flowNodeTypes].sort(),
    ioValueTypes: [...result.ioValueTypes].sort(),
    inputTypes: [...result.inputTypes].sort(),
  };
}

/** 从目标实例拉取系统版本与前端 chunk，构建版本化 DSL 快照 */
export async function pullDslSnapshotFromInstance(client: FastGPTClient): Promise<DslSnapshot> {
  const base = client.requireBase();
  const initData = await client.get<{ systemVersion?: string }>('/api/common/system/getInitData', {
    auth: false,
    timeoutMs: 10_000,
  });
  const version = initData?.systemVersion || 'unknown';

  // 拉取应用列表页或首页 HTML，定位 Next.js / Vite 的 JS chunk
  const htmlRes = await fetch(`${base}/app/list`, {
    headers: client.cookieHeader ? { Cookie: client.cookieHeader } : {},
    signal: AbortSignal.timeout(15_000),
  });
  const html = await htmlRes.text();
  const scriptUrls = [...html.matchAll(/<script[^>]+src="([^"]+\.js)"/g)]
    .map((m) => m[1]!)
    .filter((u) => u.includes('/_next/static/chunks/') || u.includes('/assets/'))
    .slice(0, 25);

  const flowNodeTypes = new Set<string>();
  const ioValueTypes = new Set<string>();
  const inputTypes = new Set<string>();

  for (const rel of scriptUrls) {
    const url = rel.startsWith('http') ? rel : `${base}${rel.startsWith('/') ? '' : '/'}${rel}`;
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(10_000) });
      if (!r.ok) continue;
      const text = await r.text();
      if (!text.includes('workflowStart') && !text.includes('arrayString') && !text.includes('selectLLMModel')) {
        continue;
      }
      const enums = extractEnumsFromChunk(text);
      for (const v of enums.flowNodeTypes) flowNodeTypes.add(v);
      for (const v of enums.ioValueTypes) ioValueTypes.add(v);
      for (const v of enums.inputTypes) inputTypes.add(v);
    } catch {
      /* 单个 chunk 拉取失败忽略 */
    }
  }

  return {
    version,
    flowNodeTypes: [...flowNodeTypes].sort(),
    ioValueTypes: [...ioValueTypes].sort(),
    inputTypes: [...inputTypes].sort(),
  };
}
