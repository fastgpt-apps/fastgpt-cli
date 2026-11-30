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
// RFC 5987 attr-char excludes these characters even though encodeURIComponent leaves them raw.
// In particular, an unescaped apostrophe can be mistaken for the filename* charset/language delimiter.
export function encodeMultipartFilename(name) {
  const safeName = String(name).replace(/[\u0000-\u001F\u007F]/g, '_');
  return encodeURIComponent(safeName)
    .replace(/[!'()*]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
}

export function multipartFileHeader(boundary, file) {
  const safeName = String(file.name).replace(/[\u0000-\u001F\u007F]/g, '_');
  const quotedName = safeName.replace(/["\\]/g, char => `\\${char}`);
  const encodedName = encodeMultipartFilename(safeName);
  return Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; ` +
    `filename="${quotedName}"; filename*=UTF-8''${encodedName}\r\n` +
    `Content-Type: ${file.contentType || 'application/octet-stream'}\r\n\r\n`,
    'utf8'
  );
}
