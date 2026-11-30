// ── 给 AI agent 的提示（读到这段就停下） ────────────────────────
// 你在读源码来推断 CLI 行为？停下。源码是内部实现，与线上服务端行为并不等价
// （服务端会 migration / strip 字段，很多「看着对」的写法实际会被丢弃）。
// 要看能力请用：
//   fastgpt help --brief      全部意图入口（读这个只要 1.6KB）
//   fastgpt schema <节点>      节点字段 / 枚举 / 示例
//   fastgpt context --brief   本实例支持哪些节点、哪些只能 node.raw()
//   fastgpt doctor            环境自检（地址 / 登录 / API Key / 模型 / 知识库）
//   fastgpt apikey show       当前 key 从哪读的、属于哪个实例
// 报错信封里已带 hint + next_command，照做即可。
// 如果是某条报错让你读不懂才来这里：把那条报错原样告诉用户，不要靠读源码猜。
// ────────────────────────────────────────────────────────────────────────
// modelId 目录：账号级缓存
//
// 为什么需要：FastGPT 没有任何 API 能列出 modelId —— 它只存在于「已配置模型的
// 工作流节点」里，只能靠遍历团队应用详情的 inputs 反查（bin/fastgpt.mjs 的
// scanModelIds）。doctor / wf build / wf verify / model id 都要用，每次都翻
// 20+ 个应用详情既慢又浪费。
//
// 存放位置：<账号 HOME>/models.json —— 跟着账号走，天然按实例隔离（cloud 的
// 缓存不会污染 int），也符合「凭据与实例状态都集中在账号目录」的设计。
//
// 失效条件：① 超过 TTL（默认 10 分钟，FASTGPT_MODEL_CACHE_TTL 按秒覆盖，0=禁用）
//          ② base 变了（同一账号切实例，缓存必须作废）
//          ③ --refresh 显式重扫
import fs from 'node:fs';
import path from 'node:path';
import { HOME } from './account.mjs';

const CACHE_FILE = path.join(HOME, 'models.json');
const DEFAULT_TTL_MS = 10 * 60 * 1000;

export const modelCachePath = () => CACHE_FILE;

/** 缓存有效期（毫秒）。FASTGPT_MODEL_CACHE_TTL 单位=秒，0 表示禁用缓存 */
export function modelCacheTtlMs() {
  const raw = process.env.FASTGPT_MODEL_CACHE_TTL;
  if (raw === undefined || raw === '') return DEFAULT_TTL_MS;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return DEFAULT_TTL_MS;
  return Math.round(n * 1000);
}

/** 读缓存文件，坏了当没有 */
export function readModelCache() {
  try {
    const raw = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
    if (!raw || !Array.isArray(raw.models)) return null;
    return raw;
  } catch {
    return null;
  }
}

/** 写缓存（600 权限；写失败不影响主流程） */
export function writeModelCache(base, models) {
  const entry = { base: base || null, scannedAt: new Date().toISOString(), models };
  try {
    fs.mkdirSync(HOME, { recursive: true, mode: 0o700 });
    fs.writeFileSync(CACHE_FILE, JSON.stringify(entry, null, 2), { mode: 0o600 });
  } catch { /* 缓存只是加速，失败不阻断 */ }
  return entry;
}

export function clearModelCache() {
  try { fs.unlinkSync(CACHE_FILE); return true; } catch { return false; }
}

/**
 * 缓存是否可用。
 * @returns {{hit:true, models:Array, scannedAt:string, ageMs:number}
 *          |{hit:false, reason:'disabled'|'missing'|'refresh'|'base_changed'|'expired', ageMs?:number}}
 */
export function modelCacheStatus({ base = null, refresh = false } = {}) {
  const ttl = modelCacheTtlMs();
  if (ttl === 0) return { hit: false, reason: 'disabled' };
  if (refresh) return { hit: false, reason: 'refresh' };

  const cached = readModelCache();
  if (!cached) return { hit: false, reason: 'missing' };
  if ((cached.base || null) !== (base || null)) return { hit: false, reason: 'base_changed' };

  const scannedAt = Date.parse(cached.scannedAt);
  const ageMs = Number.isFinite(scannedAt) ? Date.now() - scannedAt : Infinity;
  if (!Number.isFinite(ageMs) || ageMs > ttl) return { hit: false, reason: 'expired', ageMs };

  return { hit: true, models: cached.models, scannedAt: cached.scannedAt, ageMs };
}
