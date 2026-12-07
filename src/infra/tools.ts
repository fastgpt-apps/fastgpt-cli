/**
 * 工具集与自定义工具基础设施（FastGPT 4.18）：
 * 统一覆盖三类自定义工具的创建、更新、结构自省、工作流挂载水合与独立单测：
 * 1. 工作流工具（AppType = "plugin"）
 * 2. MCP 工具集（AppType = "toolSet"，toolConfig.mcpToolSet）
 * 3. HTTP 工具集（AppType = "httpToolSet"，toolConfig.httpToolSet）
 */
import fs from 'node:fs';
import { cliError } from '../core/errors.ts';
import type { FastGPTClient } from './client.ts';
import type { FlowNode } from '../dsl/nodes.ts';

export type StoreHeaderSecret = Record<string, { value: string; secret?: string }>;

export interface McpToolItem {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface HttpToolParamSpec {
  key: string;
  type?: string;
  valueType?: string;
  required?: boolean;
  description?: string;
  desc?: string;
  isTool?: boolean;
}

export interface HttpToolItemSpec {
  name: string;
  description?: string;
  desc?: string;
  path: string;
  method?: string;
  params?: HttpToolParamSpec[];
  inputSchema?: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  staticParams?: Array<{ key: string; value: string }>;
  staticHeaders?: Array<{ key: string; value: string }>;
  staticBody?: Record<string, unknown>;
  headerSecret?: StoreHeaderSecret;
}

export interface HttpToolItem {
  name: string;
  description: string;
  path: string;
  method: string;
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown>;
  staticParams?: Array<{ key: string; value: string }>;
  staticHeaders?: Array<{ key: string; value: string }>;
  staticBody?: Record<string, unknown>;
  headerSecret?: StoreHeaderSecret;
}

export interface ToolAppDetail {
  _id?: string;
  name?: string;
  intro?: string;
  type?: string;
  avatar?: string;
  nodes?: FlowNode[];
  modules?: FlowNode[];
}

export interface ParsedToolRef {
  raw: string;
  prefix?: 'mcp' | 'http' | 'personal';
  appId: string;
  toolName?: string;
}

const OBJECT_ID_RE = /^[0-9a-f]{24}$/i;

/**
 * 解析工具引用，兼容 4 种写法：
 * - "<24位appId>"
 * - "<24位appId>/<toolName>"
 * - "mcp-<24位appId>/<toolName>"
 * - "http-<24位appId>/<toolName>"
 */
export function parseToolRef(raw: string): ParsedToolRef {
  const s = raw.trim();
  const prefixed = s.match(/^(mcp|http|personal)-([0-9a-f]{24})(?:\/(.+))?$/i);
  if (prefixed) {
    return {
      raw: s,
      prefix: prefixed[1]!.toLowerCase() as 'mcp' | 'http' | 'personal',
      appId: prefixed[2]!,
      ...(prefixed[3] ? { toolName: prefixed[3] } : {}),
    };
  }
  const slash = s.match(/^([0-9a-f]{24})\/(.+)$/i);
  if (slash) {
    return { raw: s, appId: slash[1]!, toolName: slash[2]! };
  }
  return { raw: s, appId: s };
}

/** 将命令行 --header K=V 数组转换为 FastGPT 4.18 headerSecret 存储格式 */
export function parseHeaderSecretFlags(headers?: string[]): StoreHeaderSecret {
  const out: StoreHeaderSecret = {};
  for (const item of headers ?? []) {
    const idx = item.indexOf('=');
    if (idx <= 0) {
      throw cliError('bad_usage', {
        message: `无效的 --header 参数：${item}（格式应为 Key=Value）`,
        hint: '示例：--header "Authorization=Bearer xxx" 或 --header "X-API-Key=123"',
      });
    }
    const key = item.slice(0, idx).trim();
    const val = item.slice(idx + 1).trim();
    if (/^authorization$/i.test(key) && /^bearer\s+/i.test(val)) {
      out.Bearer = { value: val.replace(/^bearer\s+/i, '').trim(), secret: '' };
    } else if (/^authorization$/i.test(key) && /^basic\s+/i.test(val)) {
      out.Basic = { value: val.replace(/^basic\s+/i, '').trim(), secret: '' };
    } else {
      out[key] = { value: val, secret: '' };
    }
  }
  return out;
}

/** FastGPT valueType → JSON Schema 属性类型映射（与前端 4.18 valueTypeJsonSchemaMap 对齐） */
function valueTypeToJsonSchema(vt?: string): Record<string, unknown> {
  switch (vt) {
    case 'number':
      return { type: 'number' };
    case 'boolean':
      return { type: 'boolean' };
    case 'object':
      return { type: 'object' };
    case 'arrayString':
      return { type: 'array', items: { type: 'string' } };
    case 'arrayNumber':
      return { type: 'array', items: { type: 'number' } };
    case 'arrayBoolean':
      return { type: 'array', items: { type: 'boolean' } };
    case 'arrayObject':
      return { type: 'array', items: { type: 'object' } };
    case 'array':
    case 'arrayAny':
      return { type: 'array', items: { type: 'string' } };
    default:
      return { type: 'string' };
  }
}

/** 将简写 HTTP 工具定义构造为 FastGPT 4.18 httpTools/update 标准工具项 */
export function buildHttpToolItem(spec: HttpToolItemSpec): HttpToolItem {
  const name = String(spec.name ?? '').trim();
  const path = String(spec.path ?? '').trim();
  if (!name) throw cliError('bad_usage', { message: 'HTTP 工具定义缺少 name' });
  if (!path) throw cliError('bad_usage', { message: `HTTP 工具 "${name}" 缺少 path` });

  let inputSchema = spec.inputSchema;
  if (!inputSchema) {
    const properties: Record<string, unknown> = {};
    const required: string[] = [];
    for (const p of spec.params ?? []) {
      const desc = String(p.description ?? p.desc ?? p.key);
      properties[p.key] = {
        ...valueTypeToJsonSchema(p.valueType ?? p.type),
        description: desc,
        'x-tool-description': p.isTool === false ? '' : desc,
      };
      if (p.required !== false) required.push(p.key);
    }
    inputSchema = { type: 'object', properties, required };
  }

  return {
    name,
    description: String(spec.description ?? spec.desc ?? name),
    path,
    method: String(spec.method || 'get').toLowerCase(),
    inputSchema,
    outputSchema: spec.outputSchema ?? { type: 'object', properties: {}, required: [] },
    ...(spec.staticParams?.length ? { staticParams: spec.staticParams } : {}),
    ...(spec.staticHeaders?.length ? { staticHeaders: spec.staticHeaders } : {}),
    ...(spec.staticBody ? { staticBody: spec.staticBody } : {}),
    ...(spec.headerSecret ? { headerSecret: spec.headerSecret } : {}),
  };
}

/**
 * 解析标准 OpenAPI 3.x / Swagger 2.0 对象，提取 baseUrl 与 HTTP 工具列表（与前端 str2OpenApiSchema 对齐）。
 */
export function parseOpenApiToHttpTools(schema: Record<string, unknown>): {
  baseUrl: string;
  toolList: HttpToolItem[];
} {
  let baseUrl = '';
  const servers = schema.servers as Array<{ url?: string }> | undefined;
  if (Array.isArray(servers) && servers[0]?.url) {
    baseUrl = String(servers[0].url).replace(/\/+$/, '');
  } else if (typeof schema.host === 'string' && schema.host) {
    const scheme = Array.isArray(schema.schemes) && schema.schemes[0] ? String(schema.schemes[0]) : 'https';
    const basePath = typeof schema.basePath === 'string' ? schema.basePath : '';
    baseUrl = `${scheme}://${schema.host}${basePath}`.replace(/\/+$/, '');
  }

  const paths = (schema.paths ?? {}) as Record<string, Record<string, Record<string, unknown>>>;
  const toolList: HttpToolItem[] = [];
  const methods = new Set(['get', 'post', 'put', 'delete', 'patch']);

  for (const [p, ops] of Object.entries(paths)) {
    if (!ops || typeof ops !== 'object') continue;
    for (const [m, op] of Object.entries(ops)) {
      const method = m.toLowerCase();
      if (!methods.has(method) || !op || typeof op !== 'object') continue;
      const opId =
        typeof op.operationId === 'string' && op.operationId.trim()
          ? op.operationId.trim()
          : `${method}_${p.replace(/[^a-zA-Z0-9]+/g, '_').replace(/^_|_$/g, '') || 'root'}`;
      const description = String(op.description || op.summary || opId);
      const properties: Record<string, unknown> = {};
      const required: string[] = [];

      // 1. 解析 path / query / header parameters
      const params = Array.isArray(op.parameters) ? (op.parameters as Array<Record<string, unknown>>) : [];
      for (const param of params) {
        if (!param || typeof param.name !== 'string') continue;
        if (param.in === 'header') continue;
        const ps = (param.schema as Record<string, unknown> | undefined) ?? param;
        const desc = String(param.description || ps.description || param.name);
        properties[param.name] = {
          type: typeof ps.type === 'string' ? ps.type : 'string',
          ...(ps.items ? { items: ps.items } : {}),
          ...(ps.enum ? { enum: ps.enum } : {}),
          description: desc,
          'x-tool-description': desc,
        };
        if (param.required === true) required.push(param.name);
      }

      // 2. 解析 OpenAPI 3 requestBody JSON schema
      const reqBody = op.requestBody as Record<string, unknown> | undefined;
      const jsonContent = (reqBody?.content as Record<string, Record<string, unknown>> | undefined)?.['application/json'];
      const bodySchema = jsonContent?.schema as Record<string, unknown> | undefined;
      if (bodySchema?.properties && typeof bodySchema.properties === 'object') {
        const bodyReq = new Set(Array.isArray(bodySchema.required) ? (bodySchema.required as string[]) : []);
        for (const [k, v] of Object.entries(bodySchema.properties as Record<string, Record<string, unknown>>)) {
          const desc = String(v?.description || v?.title || k);
          properties[k] = {
            ...v,
            description: desc,
            'x-tool-description': desc,
          };
          if (bodyReq.has(k) && !required.includes(k)) required.push(k);
        }
      }

      toolList.push({
        name: opId,
        description,
        path: p,
        method,
        inputSchema: { type: 'object', properties, required },
        outputSchema: { type: 'object', properties: {}, required: [] },
      });
    }
  }

  return { baseUrl, toolList };
}

/** 统一抽取应用详情中的工具元信息（工作流工具 / MCP 工具集 / HTTP 工具集） */
export function extractToolSetMeta(detail: ToolAppDetail): {
  appId: string;
  name: string;
  intro: string;
  appType: string;
  kind: 'workflow' | 'mcp' | 'http' | 'other';
  url?: string;
  baseUrl?: string;
  createType?: string;
  hasHeaderSecret?: boolean;
  headerSecret?: StoreHeaderSecret;
  customHeaders?: string;
  apiSchemaStr?: string;
  params?: Array<{ key: string; label?: string; valueType: string; required: boolean; description?: string }>;
  outputs?: Array<{ key: string; label?: string; valueType: string }>;
  tools?: Array<{
    toolId: string;
    name: string;
    description: string;
    method?: string;
    path?: string;
    required: string[];
    inputSchema?: Record<string, unknown>;
    rawTool?: Record<string, unknown>;
  }>;
} {
  const appId = String(detail._id ?? '');
  const name = String(detail.name ?? '');
  const intro = String(detail.intro ?? '');
  const appType = String(detail.type ?? '');
  const nodes = detail.nodes ?? detail.modules ?? [];

  if (appType === 'plugin') {
    const pin = nodes.find((n) => n.flowNodeType === 'pluginInput');
    const pout = nodes.find((n) => n.flowNodeType === 'pluginOutput');
    const rawParams = pin?.inputs?.length ? pin.inputs : pin?.outputs ?? [];
    const params = rawParams
      .filter((p) => p.key)
      .map((p) => ({
        key: String(p.key),
        ...(p.label ? { label: String(p.label) } : {}),
        valueType: String(p.valueType || 'string'),
        required: p.required !== false,
        ...(typeof p.description === 'string' && p.description ? { description: p.description } : {}),
      }));
    const outputs = (pout?.inputs ?? [])
      .filter((o) => o.key)
      .map((o) => ({
        key: String(o.key),
        ...(o.label ? { label: String(o.label) } : {}),
        valueType: String(o.valueType || 'string'),
      }));
    return { appId, name, intro, appType, kind: 'workflow', params, outputs };
  }

  const tsNode = nodes.find((n) => n.flowNodeType === 'toolSet') as Record<string, unknown> | undefined;
  const toolConfig = (tsNode?.toolConfig ?? {}) as Record<string, Record<string, unknown>>;

  if (appType === 'toolSet' || toolConfig.mcpToolSet) {
    const mcp = (toolConfig.mcpToolSet ?? {}) as {
      url?: string;
      headerSecret?: StoreHeaderSecret;
      toolList?: McpToolItem[];
    };
    const tools = (mcp.toolList ?? []).map((t) => ({
      toolId: `mcp-${appId}/${t.name}`,
      name: t.name,
      description: t.description ?? '',
      required: Array.isArray((t.inputSchema as any)?.required) ? ((t.inputSchema as any).required as string[]) : [],
      inputSchema: t.inputSchema,
      rawTool: t as unknown as Record<string, unknown>,
    }));
    return {
      appId,
      name,
      intro,
      appType: appType || 'toolSet',
      kind: 'mcp',
      url: mcp.url ?? '',
      hasHeaderSecret: Boolean(mcp.headerSecret && Object.keys(mcp.headerSecret).length > 0),
      headerSecret: mcp.headerSecret ?? {},
      tools,
    };
  }

  if (appType === 'httpToolSet' || toolConfig.httpToolSet) {
    const http = (toolConfig.httpToolSet ?? {}) as {
      baseUrl?: string;
      createType?: string;
      apiSchemaStr?: string;
      headerSecret?: StoreHeaderSecret;
      customHeaders?: string;
      toolList?: HttpToolItem[];
    };
    const tools = (http.toolList ?? []).map((t) => ({
      toolId: `http-${appId}/${t.name}`,
      name: t.name,
      description: t.description ?? '',
      method: t.method,
      path: t.path,
      required: Array.isArray((t.inputSchema as any)?.required) ? ((t.inputSchema as any).required as string[]) : [],
      inputSchema: t.inputSchema,
      rawTool: t as unknown as Record<string, unknown>,
    }));
    return {
      appId,
      name,
      intro,
      appType: appType || 'httpToolSet',
      kind: 'http',
      baseUrl: http.baseUrl ?? '',
      createType: http.createType,
      apiSchemaStr: http.apiSchemaStr ?? '',
      customHeaders: http.customHeaders ?? '{}',
      hasHeaderSecret: Boolean(http.headerSecret && Object.keys(http.headerSecret).length > 0),
      headerSecret: http.headerSecret ?? {},
      tools,
    };
  }

  return { appId, name, intro, appType, kind: 'other' };
}

/**
 * 调用 FastGPT 4.18 官方预览接口拉取工具/工具集的完整标准挂载节点（含 toolConfig / inputs / outputs）。
 */
export async function fetchToolPreviewNode(
  client: FastGPTClient,
  toolId: string,
): Promise<Record<string, unknown>> {
  return client.get<Record<string, unknown>>(
    `/api/core/app/tool/getPreviewNode?appId=${encodeURIComponent(toolId)}&getLatestVersion=true`,
  );
}

/**
 * 将服务端预览节点水合回 DSL 中的 toolSet / tool 节点（保留用户声明的 nodeId / name / intro / position / 自定义 params）。
 */
export function hydrateToolNodeFromPreview(
  node: FlowNode,
  preview: Record<string, unknown>,
): { node: FlowNode; hydratedFields: string[] } {
  const next = structuredClone(node) as Record<string, unknown>;
  const hydratedFields: string[] = [];

  if (preview.toolConfig && !next.toolConfig) {
    next.toolConfig = structuredClone(preview.toolConfig);
    hydratedFields.push('toolConfig');
  }
  if (typeof preview.avatar === 'string' && preview.avatar) {
    next.avatar = preview.avatar;
  }
  if (typeof preview.flowNodeType === 'string' && !next.flowNodeType) {
    next.flowNodeType = preview.flowNodeType;
  }
  if (typeof preview.showStatus === 'boolean') next.showStatus = preview.showStatus;
  if (typeof preview.version === 'string' && next.version === undefined) next.version = preview.version;
  if (typeof preview.isLatestVersion === 'boolean' && next.isLatestVersion === undefined) {
    next.isLatestVersion = preview.isLatestVersion;
  }
  if (typeof preview.catchError === 'boolean' && next.catchError === undefined) next.catchError = preview.catchError;

  // 若用户在简写 DSL 中未手写 params（inputs 为空），自动继承服务端解析出的完整 agentGenerated inputs
  const curInputs = Array.isArray(next.inputs) ? next.inputs : [];
  const prevInputs = Array.isArray(preview.inputs) ? preview.inputs : [];
  if (curInputs.length === 0 && prevInputs.length > 0) {
    next.inputs = structuredClone(prevInputs);
    hydratedFields.push('inputs');
  }

  // 若用户在简写 DSL 中未手写 outputs（outputs 为空），自动继承服务端标准 outputs（含 system_rawResponse / system_error_text）
  const curOutputs = Array.isArray(next.outputs) ? next.outputs : [];
  const prevOutputs = Array.isArray(preview.outputs) ? preview.outputs : [];
  if (curOutputs.length === 0 && prevOutputs.length > 0) {
    next.outputs = structuredClone(prevOutputs);
    hydratedFields.push('outputs');
  }

  return { node: next as FlowNode, hydratedFields };
}

/** 创建或更新 MCP 工具集（自动从远程 MCP Server 同步 toolList） */
export async function upsertMcpToolSet(
  client: FastGPTClient,
  opts: {
    appId?: string;
    name?: string;
    url?: string;
    headerSecret?: StoreHeaderSecret;
    toolsFile?: string;
    parentId?: string | null;
    intro?: string;
  },
): Promise<{
  appId: string;
  action: 'created' | 'updated';
  url: string;
  toolCount: number;
  tools: Array<{ toolId: string; name: string; description: string }>;
}> {
  let url = opts.url?.trim() || '';
  let headerSecret: StoreHeaderSecret = opts.headerSecret ?? {};
  let existingName = opts.name;

  if (opts.appId) {
    const detail = await client.get<ToolAppDetail>(`/api/core/app/detail?appId=${encodeURIComponent(opts.appId)}`);
    const meta = extractToolSetMeta(detail);
    if (meta.kind !== 'mcp') {
      throw cliError('bad_usage', {
        message: `应用 ${opts.appId} 类型为 "${meta.appType}"，不是 MCP 工具集（toolSet）`,
      });
    }
    if (!url) url = meta.url || '';
    if (Object.keys(headerSecret).length === 0 && meta.headerSecret) {
      headerSecret = meta.headerSecret;
    }
    if (!existingName) existingName = meta.name;
  }

  if (!url) {
    throw cliError('missing_argument', {
      message: '创建或同步 MCP 工具集需要 --url <mcpServerUrl>',
      hint: '示例：fastgpt wf tool create-mcp --name 高德 --url https://.../mcp',
    });
  }

  let toolList: McpToolItem[];
  if (opts.toolsFile) {
    const raw = JSON.parse(fs.readFileSync(opts.toolsFile, 'utf8'));
    toolList = Array.isArray(raw) ? raw : Array.isArray(raw?.toolList) ? raw.toolList : [];
  } else {
    toolList = await client.post<McpToolItem[]>(
      '/api/core/app/mcpTools/getTools',
      { url, headerSecret },
      { timeoutMs: 30_000, retries: 0 },
    );
  }

  let appId = opts.appId;
  let action: 'created' | 'updated';

  if (!appId) {
    const name = existingName?.trim() || `mcp-${Date.now().toString(36)}`;
    appId = await client.post<string>(
      '/api/core/app/mcpTools/create',
      {
        name,
        avatar: 'core/app/type/mcpToolsFill',
        parentId: opts.parentId ?? null,
        url,
        headerSecret,
        toolList,
      },
      { retries: 0 },
    );
    if (opts.intro !== undefined) {
      await client.put(`/api/core/app/update?appId=${encodeURIComponent(appId)}`, { intro: opts.intro }).catch(() => {});
    }
    action = 'created';
  } else {
    await client.put('/api/core/app/mcpTools/update', {
      appId,
      url,
      headerSecret,
      toolList,
    });
    if (opts.name || opts.intro !== undefined) {
      await client
        .put(`/api/core/app/update?appId=${encodeURIComponent(appId)}`, {
          ...(opts.name ? { name: opts.name } : {}),
          ...(opts.intro !== undefined ? { intro: opts.intro } : {}),
        })
        .catch(() => {});
    }
    action = 'updated';
  }

  return {
    appId,
    action,
    url,
    toolCount: toolList.length,
    tools: toolList.map((t) => ({
      toolId: `mcp-${appId}/${t.name}`,
      name: t.name,
      description: t.description ?? '',
    })),
  };
}

/** 创建或更新 HTTP 工具集（支持 manual JSON/单工具定义 与 batch OpenAPI Schema 导入） */
export async function upsertHttpToolSet(
  client: FastGPTClient,
  opts: {
    appId?: string;
    name?: string;
    intro?: string;
    parentId?: string | null;
    baseUrl?: string;
    headerSecret?: StoreHeaderSecret;
    customHeaders?: string;
    schemaUrl?: string;
    schemaFile?: string;
    specFile?: string;
    singleTool?: HttpToolItemSpec;
  },
): Promise<{
  appId: string;
  action: 'created' | 'updated';
  createType: 'manual' | 'batch';
  baseUrl: string;
  toolCount: number;
  tools: Array<{ toolId: string; name: string; method: string; path: string; description: string }>;
}> {
  let createType: 'manual' | 'batch' = 'manual';
  let baseUrl = opts.baseUrl?.trim().replace(/\/+$/, '') || '';
  let apiSchemaStr = '';
  let headerSecret: StoreHeaderSecret = opts.headerSecret ?? {};
  let customHeaders = opts.customHeaders;
  let toolList: HttpToolItem[] = [];
  let name = opts.name;
  let intro = opts.intro;

  if (opts.schemaUrl || opts.schemaFile) {
    createType = 'batch';
    let schemaObj: Record<string, unknown>;
    if (opts.schemaUrl) {
      schemaObj = await client.post<Record<string, unknown>>(
        '/api/core/app/httpTools/getApiSchemaByUrl',
        { url: opts.schemaUrl },
        { timeoutMs: 30_000, retries: 0 },
      );
      apiSchemaStr = JSON.stringify(schemaObj, null, 2);
    } else {
      apiSchemaStr = fs.readFileSync(opts.schemaFile!, 'utf8');
      schemaObj = JSON.parse(apiSchemaStr) as Record<string, unknown>;
    }
    const parsed = parseOpenApiToHttpTools(schemaObj);
    if (!baseUrl) baseUrl = parsed.baseUrl;
    toolList = parsed.toolList;
    if (!name && typeof (schemaObj.info as Record<string, unknown> | undefined)?.title === 'string') {
      name = String((schemaObj.info as Record<string, unknown>).title);
    }
  } else if (opts.specFile) {
    const spec = JSON.parse(fs.readFileSync(opts.specFile, 'utf8')) as {
      name?: string;
      intro?: string;
      baseUrl?: string;
      headerSecret?: StoreHeaderSecret;
      customHeaders?: Record<string, string> | string;
      tools?: HttpToolItemSpec[];
      toolList?: HttpToolItemSpec[];
    };
    if (!name && spec.name) name = spec.name;
    if (intro === undefined && spec.intro) intro = spec.intro;
    if (!baseUrl && spec.baseUrl) baseUrl = spec.baseUrl.replace(/\/+$/, '');
    if (Object.keys(headerSecret).length === 0 && spec.headerSecret) headerSecret = spec.headerSecret;
    if (!customHeaders && spec.customHeaders) {
      customHeaders = typeof spec.customHeaders === 'string' ? spec.customHeaders : JSON.stringify(spec.customHeaders);
    }
    const rawTools = spec.tools ?? spec.toolList ?? [];
    toolList = rawTools.map(buildHttpToolItem);
  } else if (opts.singleTool) {
    toolList = [buildHttpToolItem(opts.singleTool)];
  }

  let appId = opts.appId;
  let action: 'created' | 'updated';

  if (!appId) {
    if (toolList.length === 0 && !baseUrl) {
      throw cliError('missing_argument', {
        message: '创建 HTTP 工具集需要提供 --file <spec.json>、--schema-url / --schema-file，或 --url + --tool-name + --path',
      });
    }
    const appName = name?.trim() || `http-tools-${Date.now().toString(36)}`;
    appId = await client.post<string>(
      '/api/core/app/httpTools/create',
      {
        name: appName,
        avatar: 'core/app/type/httpPluginFill',
        parentId: opts.parentId ?? null,
        createType,
      },
      { retries: 0 },
    );
    action = 'created';
  } else {
    const detail = await client.get<ToolAppDetail>(`/api/core/app/detail?appId=${encodeURIComponent(appId)}`);
    const meta = extractToolSetMeta(detail);
    if (meta.kind !== 'http') {
      throw cliError('bad_usage', {
        message: `应用 ${appId} 类型为 "${meta.appType}"，不是 HTTP 工具集（httpToolSet）`,
      });
    }
    if (!baseUrl) baseUrl = meta.baseUrl || '';
    if (Object.keys(headerSecret).length === 0 && meta.headerSecret) headerSecret = meta.headerSecret;
    if (!customHeaders && meta.customHeaders) customHeaders = meta.customHeaders;
    if (!apiSchemaStr && meta.apiSchemaStr) apiSchemaStr = meta.apiSchemaStr;
    if (meta.createType === 'batch') createType = 'batch';
    // 单工具更新模式：按 name 合并进已有 toolList，不丢弃其它子工具
    if (opts.singleTool && meta.tools?.length) {
      const existing = meta.tools.map((t) => t.rawTool as unknown as HttpToolItem);
      const updated = toolList[0]!;
      const idx = existing.findIndex((x) => x.name === updated.name);
      if (idx >= 0) existing[idx] = updated;
      else existing.push(updated);
      toolList = existing;
    } else if (toolList.length === 0 && meta.tools?.length) {
      toolList = meta.tools.map((t) => t.rawTool as unknown as HttpToolItem);
    }
    action = 'updated';
  }

  // FastGPT 4.18：httpTools/create 只建空壳，必须紧接着调 httpTools/update 写入 baseUrl / toolList / 鉴权
  await client.put('/api/core/app/httpTools/update', {
    appId,
    ...(baseUrl ? { baseUrl } : {}),
    toolList,
    ...(apiSchemaStr ? { apiSchemaStr } : {}),
    headerSecret,
    ...(customHeaders ? { customHeaders } : {}),
  });

  if ((action === 'updated' && opts.name) || intro !== undefined) {
    await client
      .put(`/api/core/app/update?appId=${encodeURIComponent(appId)}`, {
        ...(action === 'updated' && opts.name ? { name: opts.name } : {}),
        ...(intro !== undefined ? { intro } : {}),
      })
      .catch(() => {});
  }

  return {
    appId,
    action,
    createType,
    baseUrl,
    toolCount: toolList.length,
    tools: toolList.map((t) => ({
      toolId: `http-${appId}/${t.name}`,
      name: t.name,
      method: t.method,
      path: t.path,
      description: t.description,
    })),
  };
}

/** 校验单测入参是否满足工具的 required 列表 */
export function validateToolTestParams(
  toolName: string,
  requiredKeys: string[],
  params: Record<string, unknown>,
): void {
  const missing = requiredKeys.filter((k) => params[k] === undefined || params[k] === null);
  if (missing.length > 0) {
    throw cliError('missing_argument', {
      message: `工具 "${toolName}" 缺少必填测试参数：${missing.join(', ')}`,
      hint: `请通过 --params '${JSON.stringify(Object.fromEntries(missing.map((k) => [k, `<${k}>`])))}' 传入`,
      details: { toolName, missingParams: missing, requiredParams: requiredKeys },
    });
  }
}

export function isObjectId(s: string): boolean {
  return OBJECT_ID_RE.test(s);
}
