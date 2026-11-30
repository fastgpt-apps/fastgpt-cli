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
// 代理旁路：必须在任何 fetch 之前生效（导入本模块即执行）。
//
// 为什么需要：Bun 的 fetch 会读 http_proxy / https_proxy / ALL_PROXY，Node 的 undici 不读。
// 这个差异会造成两个「不报错但功能静默失效」的故障：
//   1. 本机 CDP 端口（127.0.0.1:93xx）被代理劫持 → 代理回 502 空响应而不是抛 ECONNREFUSED
//      → browser.mjs 的等端口循环拿到空响应立刻 break → 判定「Chrome 没起来」
//      → launchBrowser 走 fail-open → ui-check / wf diffcheck / wf verify --ui-cmd 静默跳过，假通过
//   2. 私网实例（192.168.x / 10.x）走代理后全 502 → client.req 的错误分类从 network_error
//      变成 api_error，给 agent 的 hint / action 全错
//
// 策略：回环地址永久旁路；私网/内网域名自动旁路；公网域名留给用户环境变量自己决定
// （有些网络必须靠代理才能访问 cloud.fastgpt.io，不能无脑塞进 NO_PROXY）。
import fs from 'node:fs';
import path from 'node:path';
import { HOME } from './account.mjs';

const LOOPBACK = ['127.0.0.1', 'localhost', '::1'];

/** 私网 / 内网域名：这类地址走代理一定是错的 */
const PRIVATE_HOST_RE = /^(10\.|127\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.)|\.(local|internal|lan|localdomain|intra)$/i;

/** 当前配置的服务地址（与 client.getBase 同源：环境变量 > 配置文件） */
function currentBase() {
  if (process.env.FASTGPT_BASE) return process.env.FASTGPT_BASE;
  try {
    return JSON.parse(fs.readFileSync(path.join(HOME, 'config.json'), 'utf8')).base || '';
  } catch {
    return '';
  }
}

/** 当前服务地址的 hostname（去掉端口和 IPv6 方括号），取不到返回 '' */
export function baseHostname() {
  try {
    return new URL(currentBase()).hostname.replace(/^\[|\]$/g, '');
  } catch {
    return '';
  }
}

/**
 * 把该旁路的 host 合并进 NO_PROXY / no_proxy（两种大小写都写，兼容不同运行时）。
 * 幂等，可重复调用；返回最终值。
 */
export function ensureProxyBypass() {
  const hosts = [...LOOPBACK];
  const host = baseHostname();
  if (host && (PRIVATE_HOST_RE.test(host) || host === 'localhost')) hosts.push(host);

  const existing = `${process.env.NO_PROXY || ''},${process.env.no_proxy || ''}`
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);

  const merged = [...new Set([...existing, ...hosts])].join(',');
  process.env.NO_PROXY = merged;
  process.env.no_proxy = merged;
  return merged;
}

/** 回环地址是否在代理旁路里（doctor 自检用） */
export function loopbackBypassed() {
  const list = `${process.env.NO_PROXY || ''},${process.env.no_proxy || ''}`
    .split(',')
    .map(s => s.trim());
  return LOOPBACK.every(h => list.includes(h));
}

ensureProxyBypass();
