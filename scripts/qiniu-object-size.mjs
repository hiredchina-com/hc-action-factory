// qiniu-object-size.mjs — 公开 CDN 对象大小(HEAD)。
// 用途:重试时判断「同一版本 key 是否已上传」;七牛管理接口 stat 在本机 IAM
// 无权限时恒 401(2026-12-05 实证),必须能回落到公开 CDN,否则失败重试会
// 重复整包上传(hmd 0.3.38 事故 ~3GB)。
import { execFileSync } from 'node:child_process';

/** @returns {number|null} 对象字节数;非 200/无 Content-Length/网络失败返回 null */
export function remoteContentLength(url, { timeoutMs = 30_000 } = {}) {
  // latest.json 里的 win 资产名含空格(curl 拒绝裸空格 URL),统一 URL 规范化。
  let target = url;
  try { target = new URL(url).href; } catch { /* 非法 URL 交给 curl 报错 */ }
  try {
    const out = execFileSync('curl', [
      '-sS', '--max-time', String(Math.max(1, Math.ceil(timeoutMs / 1000))), '-I', target,
    ], { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'], timeout: timeoutMs });
    if (!/^HTTP\/[\d.]+\s+200\b/m.test(out)) return null;
    const m = /^content-length:\s*(\d+)\s*$/im.exec(out);
    return m ? Number(m[1]) : null;
  } catch { return null; }
}
