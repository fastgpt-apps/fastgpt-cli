/**
 * 统一错误契约、退出码映射与拼写纠错工具。
 * 所有错误都带 type / subtype / hint / action_required，保证 LLM 无需翻源码即可闭环排错。
 */

export const Category = {
  config: 'config',
  auth: 'auth',
  permission: 'permission',
  validation: 'validation',
  resource: 'resource',
  platform: 'platform',
  network: 'network',
  usage: 'usage',
  internal: 'internal',
} as const;

export type ErrorCategory = (typeof Category)[keyof typeof Category];

export const EXIT_CODES: Record<ErrorCategory, number> = {
  [Category.config]: 10,
  [Category.auth]: 11,
  [Category.permission]: 12,
  [Category.validation]: 2,
  [Category.resource]: 13,
  [Category.platform]: 14,
  [Category.network]: 15,
  [Category.usage]: 1,
  [Category.internal]: 99,
};

export interface ErrorSpec {
  category: ErrorCategory;
  message: string;
  hint?: string;
  nextCommand?: string;
  actionRequired?: 'self' | 'user' | 'none';
  forbidden?: string;
  deadEnd?: boolean;
  mustEndTurn?: boolean;
  resolvedBy?: string;
}

export const BASE_PRESETS = {
  cn: { label: '中国 SaaS 版', base: 'https://cloud.fastgpt.cn' },
  global: { label: '海外 SaaS 版', base: 'https://cloud.fastgpt.io' },
  local: { label: '本地开发', base: 'http://localhost:3000' },
  private: {
    label: '商业私有化',
    base: null as string | null,
    hint: '需要提供部署地址，如 http://192.168.1.10:3000 或 https://fastgpt.yourcompany.com',
  },
} as const;

/** 错误注册表（v2 统一管理，兼容 v1 全部核心 subtype 并新增严格参数校验码） */
export const ERROR_REGISTRY = {
  // config (10)
  not_configured: {
    category: Category.config,
    message: '尚未配置 FastGPT 服务地址',
    hint: '请先运行 env init 配置部署地址（中国/海外 SaaS 可直接用 --preset）',
    nextCommand: 'fastgpt env init --preset cn',
    actionRequired: 'user',
    forbidden: '不要猜测服务地址；不确定时询问用户',
  },
  base_unknown_preset: {
    category: Category.config,
    message: '未知的预设地址名称',
    hint: '可用预设：cn / global / local，私有化请用 --base <url>',
    nextCommand: 'fastgpt env init --preset cn',
    actionRequired: 'self',
  },
  base_looks_like_website: {
    category: Category.config,
    message: '服务地址看起来是官网或文档站点，而非 FastGPT 应用服务',
    hint: '中国 SaaS 服务地址是 https://cloud.fastgpt.cn，海外版是 https://cloud.fastgpt.io',
    nextCommand: 'fastgpt env init --preset cn',
    actionRequired: 'self',
  },

  // auth (11)
  not_logged_in: {
    category: Category.auth,
    message: '未登录或登录态已失效',
    hint: '请使用密码登录或扫码登录（Agent 扫码请加 --no-wait 避免阻塞）',
    nextCommand: 'fastgpt env login --scan --no-wait',
    actionRequired: 'user',
    forbidden: '不要编造 cookie 或直接跳过登录',
  },
  login_failed: {
    category: Category.auth,
    message: '登录失败，请检查账号或密码',
    hint: '确认凭据后重试，或改用扫码登录',
    nextCommand: 'fastgpt env login --scan',
    actionRequired: 'user',
  },
  apikey_missing: {
    category: Category.auth,
    message: '当前账号未配置 OpenAPI Key',
    hint: '先为当前账号创建或配置 OpenAPI Key',
    nextCommand: 'fastgpt env key create --name cli',
    actionRequired: 'self',
  },
  scan_timeout: {
    category: Category.auth,
    message: '扫码登录超时',
    hint: '请重新扫码或延长 --timeout',
    nextCommand: 'fastgpt env login --scan',
    actionRequired: 'user',
  },
  scan_session_missing: {
    category: Category.auth,
    message: '未找到对应的扫码会话',
    hint: '重新发起一次扫码登录',
    nextCommand: 'fastgpt env login --scan --no-wait',
    actionRequired: 'self',
  },

  // permission (12)
  permission_denied: {
    category: Category.permission,
    message: '权限不足',
    hint: '请确认当前账号拥有目标资源的读写/管理权限',
    actionRequired: 'user',
  },
  collection_tag_unavailable: {
    category: Category.permission,
    message: '当前实例不支持文档标签接口（需商业版 v4.17.1+）',
    hint: '确认实例版本与商业版授权状态',
    actionRequired: 'user',
  },

  // validation (2)
  workflow_validate_failed: {
    category: Category.validation,
    message: '工作流校验未通过',
    hint: '按 details.invalidFields 修复节点或连线后重试',
    actionRequired: 'self',
  },
  node_count_decrease: {
    category: Category.validation,
    message: '本地节点数少于线上现值，已拦截防误覆盖',
    hint: '请先核对 details.removed 节点列表；确认删减覆盖请加 --allow-shrink',
    actionRequired: 'self',
  },
  invalid_account_name: {
    category: Category.validation,
    message: '账号名不合法',
    hint: '账号名仅允许字母、数字、._- 与中文，且不能包含路径穿越段（. / ..）',
    actionRequired: 'self',
  },

  // resource (13)
  app_not_found: {
    category: Category.resource,
    message: '应用不存在或无权访问',
    hint: '用 wf ls --all 确认 appId 是否正确',
    nextCommand: 'fastgpt wf ls --all',
    actionRequired: 'self',
  },
  dataset_not_found: {
    category: Category.resource,
    message: '知识库不存在或无权访问',
    hint: '用 kb ls --all 确认 kbId 是否正确',
    nextCommand: 'fastgpt kb ls --all',
    actionRequired: 'self',
  },
  folder_not_found: {
    category: Category.resource,
    message: '目标文件夹不存在或路径未命中',
    hint: '用 wf ls --all / kb ls --all 查看已有文件夹，或先用 mkdir 创建',
    actionRequired: 'self',
  },
  dsl_version_not_found: {
    category: Category.resource,
    message: '本地不存在指定的 DSL 快照版本',
    hint: '运行 env dsl status 查看已有版本，或 env dsl sync 拉取当前实例快照',
    nextCommand: 'fastgpt env dsl status',
    actionRequired: 'self',
  },
  tag_not_found: {
    category: Category.resource,
    message: '指定的知识库标签维度不存在',
    hint: '运行 fastgpt kb tag ls <kbId> 查看已有标签维度，或先用 kb tag create 创建',
    actionRequired: 'self',
  },
  trace_not_found: {
    category: Category.resource,
    message: '未找到对应的节点执行轨迹',
    hint: '请先运行 fastgpt run trace <appId> <chatId> 获取有效的 AI 消息 dataId',
    actionRequired: 'self',
  },

  // platform (14)
  model_id_unavailable: {
    category: Category.platform,
    message: '当前团队未配置可用模型 ID',
    hint: '改源码或换命令重试均无用，请让用户在 FastGPT 后台配置至少一个模型后重试',
    actionRequired: 'user',
    deadEnd: true,
    mustEndTurn: true,
    forbidden: '禁止编造 24 位假 modelId；禁止改源码绕过校验',
    resolvedBy: '用户在 FastGPT 后台配置模型后运行 fastgpt env model id --refresh',
  },
  api_error: {
    category: Category.platform,
    message: 'FastGPT 服务端返回业务错误',
    hint: '检查请求参数与服务端返回详情',
    actionRequired: 'self',
  },

  // network (15)
  network_error: {
    category: Category.network,
    message: '网络请求失败或超时',
    hint: '检查服务地址、网络连通性及 NO_PROXY 设置',
    nextCommand: 'fastgpt status',
    actionRequired: 'self',
  },

  // usage (1)
  bad_usage: {
    category: Category.usage,
    message: '命令用法错误',
    hint: '运行 fastgpt help 或 fastgpt describe <cmd> 查看精确用法',
    nextCommand: 'fastgpt help',
    actionRequired: 'self',
  },
  ambiguous_push_target: {
    category: Category.usage,
    message: '工作流文件包含顶层 appId，但未指定 --app 或 --new',
    hint: '更新原应用请显式传 --app <appId>，新建独立副本请加 --new（或移除文件顶层 appId）',
    actionRequired: 'self',
  },
  unknown_command: {
    category: Category.usage,
    message: '未知命令',
    hint: '运行 fastgpt help 查看全部正交命令',
    nextCommand: 'fastgpt help',
    actionRequired: 'self',
  },
  unknown_flag: {
    category: Category.usage,
    message: '未知参数',
    hint: '运行 fastgpt describe <cmd> 查看合法参数清单',
    actionRequired: 'self',
  },
  missing_argument: {
    category: Category.usage,
    message: '缺少必填参数',
    hint: '运行 fastgpt describe <cmd> 查看必填位置参数与 flags',
    actionRequired: 'self',
  },
  file_not_found: {
    category: Category.usage,
    message: '指定的文件不存在',
    hint: '检查文件路径是否正确，或使用 "-" 从 stdin 读取',
    actionRequired: 'self',
  },

  // internal (99) — CLI 自身代码异常，绝不伪装成服务端 api_error
  internal_error: {
    category: Category.internal,
    message: 'CLI 内部执行异常',
    hint: '这是 CLI 自身代码异常，并非 FastGPT 服务端错误；请结合 details.stack 反馈维护者',
    actionRequired: 'user',
  },
} as const satisfies Record<string, ErrorSpec>;

export type ErrorSubtype = keyof typeof ERROR_REGISTRY;

export interface CliErrorOverrides {
  message?: string;
  hint?: string;
  nextCommand?: string;
  actionRequired?: 'self' | 'user' | 'none';
  forbidden?: string;
  details?: Record<string, unknown>;
  options?: unknown[];
  failedAt?: string;
  zod?: Array<{ path?: (string | number)[]; message: string; expected?: string; received?: string }>;
  code?: number;
  statusText?: string;
}

export class CliError extends Error {
  readonly category: ErrorCategory;
  readonly subtype: ErrorSubtype;
  readonly hint?: string;
  readonly nextCommand?: string;
  readonly actionRequired: 'self' | 'user' | 'none';
  readonly forbidden?: string;
  readonly deadEnd?: boolean;
  readonly mustEndTurn?: boolean;
  readonly resolvedBy?: string;
  readonly details?: Record<string, unknown>;
  readonly options?: unknown[];
  readonly failedAt?: string;
  readonly code?: number;
  readonly statusText?: string;
  readonly zod?: CliErrorOverrides['zod'];

  constructor(subtype: ErrorSubtype, overrides: CliErrorOverrides = {}) {
    const spec: ErrorSpec = ERROR_REGISTRY[subtype];
    const msg = overrides.message ?? spec.message;
    super(msg);
    this.name = 'CliError';
    this.category = spec.category;
    this.subtype = subtype;
    this.hint = overrides.hint ?? spec.hint;
    this.nextCommand = overrides.nextCommand ?? spec.nextCommand;
    this.actionRequired = overrides.actionRequired ?? spec.actionRequired ?? 'self';
    this.forbidden = overrides.forbidden ?? spec.forbidden;
    this.deadEnd = spec.deadEnd;
    this.mustEndTurn = spec.mustEndTurn;
    this.resolvedBy = spec.resolvedBy;
    this.details = overrides.details;
    this.options = overrides.options;
    this.failedAt = overrides.failedAt;
    this.code = overrides.code;
    this.statusText = overrides.statusText;
    this.zod = overrides.zod;
  }

  get exitCode(): number {
    return EXIT_CODES[this.category] ?? 1;
  }

  toEnvelope(): Record<string, unknown> {
    const error: Record<string, unknown> = {
      type: this.category,
      subtype: this.subtype,
      message: this.message,
      action_required: this.actionRequired,
    };
    if (this.hint) error.hint = this.hint;
    if (this.nextCommand) error.next_command = this.nextCommand;
    if (this.forbidden) error.forbidden = this.forbidden;
    if (this.options) error.options = this.options;
    if (this.deadEnd) error.dead_end = true;
    if (this.mustEndTurn) error.must_end_turn = true;
    if (this.resolvedBy) error.resolved_by = this.resolvedBy;

    if (Array.isArray(this.zod) && this.zod.length > 0) {
      error.hint = '服务端 zod 校验失败，按 details.invalidFields[].path 直接定位字段';
      error.details = {
        ...(this.details ?? {}),
        invalidFields: this.zod.map((z) => ({
          path: Array.isArray(z.path) ? z.path.join('.') : String(z.path ?? ''),
          message: z.message,
          ...(z.expected ? { expected: z.expected } : {}),
          ...(z.received ? { received: z.received } : {}),
        })),
      };
    } else if (this.details) {
      error.details = this.details;
    }

    return {
      ok: false,
      ...(this.failedAt ? { failedAt: this.failedAt } : {}),
      error,
    };
  }
}

export function cliError(subtype: ErrorSubtype, overrides?: CliErrorOverrides): CliError {
  return new CliError(subtype, overrides);
}

/** 计算编辑距离，用于未知命令/参数的智能拼写纠错 */
export function levenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  const dp: number[][] = Array.from({ length: m + 1 }, () => Array(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i]![0] = i;
  for (let j = 0; j <= n; j++) dp[0]![j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i]![j] = Math.min(dp[i - 1]![j]! + 1, dp[i]![j - 1]! + 1, dp[i - 1]![j - 1]! + cost);
    }
  }
  return dp[m]![n]!;
}

/** 从候选列表中找出最相近的拼写建议 */
export function suggestClosest(input: string, candidates: Iterable<string>, maxDist = 3): string | null {
  let best: string | null = null;
  let bestDist = maxDist + 1;
  for (const c of candidates) {
    const d = levenshtein(input.toLowerCase(), c.toLowerCase());
    if (d < bestDist) {
      bestDist = d;
      best = c;
    }
  }
  return best;
}
