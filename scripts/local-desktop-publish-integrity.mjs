// local-desktop-publish-integrity.mjs — 发布后二进制效应端读回(hard-rule 32)的
// 统一实现:优先 4MB Range 逐字节比对;CDN 对冷资源忽略 Range 返回 200 整包时
// 退化为整包 sha256 校验(2026-12-05 hmd 0.3.38 事故:七牛边缘冷资源 GET 无视
// Range 回 200 整包 557MB,execFileSync maxBuffer 32MB 直接 ENOBUFS,watch 记为
// failed 并 30min 后重试,而 publishOne 无「版本已在线」早退,重试再下再传 ~3GB)。
//
// 设计约束:
//   - 探测必须先把 HTTP 状态码拿稳(206 才逐字节比对,200 走整包哈希),不能再
//     直接把响应体读进 Node 内存;
//   - 探测请求体落盘而非 buffer,并用 --max-filesize 让「忽略 Range 的 200 整包」
//     在第一跳就被 curl 截断(exit 63),不产生 557MB 下载;
//   - 200 退化路径优先比对响应头 Content-MD5(整包级证据,零额外下载);头缺失或
//     不一致才整包下载 + sha256。两者都是全内容校验,不降低验收强度。
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const RANGE_BYTES = 4 * 1024 * 1024;
const PROBE_TIMEOUT_MS = 60 * 1000;
const FULL_TIMEOUT_MS = 30 * 60 * 1000;
const PROBE_ATTEMPTS = 3;
// --max-filesize 让「忽略 Range 的 200 整包」在第一跳就被 curl 截断。
// 实测退出码因 curl/链路而异(local 回环=63,线上 Cloudflare=56),但 -w 始终已把
// 状态码写到 stdout;只要状态码是 200,响应体就不入账,退出码不影响判定。

export function hashFile(algo, file) {
  const h = createHash(algo);
  const fd = fs.openSync(file, 'r');
  const buf = Buffer.alloc(8 * 1024 * 1024);
  try {
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      h.update(buf.subarray(0, n));
    }
  } finally { fs.closeSync(fd); }
  return h;
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function tmpPaths(tmpDir, tag) {
  const stamp = `${tag}-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  return {
    body: path.join(tmpDir, `hmd-range-${stamp}.body`),
    headers: path.join(tmpDir, `hmd-range-${stamp}.hdr`),
  };
}

/** 解析 curl -D 头文件:取最后一个 HTTP 状态块(跨重定向时最后一块才是终态)。 */
export function parseCurlHeaders(text) {
  const blocks = text.split(/\r?\n\r?\n/).filter((b) => /^HTTP\//m.test(b));
  const last = blocks[blocks.length - 1] || '';
  const lines = last.split(/\r?\n/);
  const status = Number((lines[0]?.match(/^HTTP\/[\d.]+\s+(\d{3})/) || [])[1]) || 0;
  const headers = {};
  for (const line of lines.slice(1)) {
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    const name = line.slice(0, idx).trim().toLowerCase();
    if (name) headers[name] = line.slice(idx + 1).trim();
  }
  return { status, headers };
}

/**
 * 探测远端是否支持 Range,并只取回探测窗口的字节(落盘,不占 Node 堆)。
 * 返回 { status, bodyPath, headersPath, contentLength, contentRangeTotal }。
 * - 206:bodyPath 是 0-(probeBytes-1) 的字节;
 * - 200:对端忽略 Range,body 已被 --max-filesize 截断/未落盘,调用方须整包校验。
 */
export function probeRange(url, {
  probeBytes = RANGE_BYTES,
  timeoutMs = PROBE_TIMEOUT_MS,
  tmpDir = os.tmpdir(),
} = {}) {
  const paths = tmpPaths(tmpDir, 'probe');
  let stdout = '';
  try {
    try {
      stdout = execFileSync('curl', [
        '-sS', '--max-time', String(Math.ceil(timeoutMs / 1000)),
        '--max-filesize', String(probeBytes),
        '-r', `0-${probeBytes - 1}`,
        '-D', paths.headers, '-o', paths.body,
        '-w', '%{http_code}', url,
      ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: timeoutMs }).trim();
    } catch (error) {
      // 200 整包被 --max-filesize 截断(local=63 / 线上=56)或读头后超时:状态码已拿到,
      // body 反正不入账,可继续走内容级校验。206 只接受完整退出的探测体(否则可能被截断)。
      stdout = String(error.stdout || '').trim();
      if (Number(stdout) !== 200) throw error;
    }
    const headerText = fs.existsSync(paths.headers) ? fs.readFileSync(paths.headers, 'utf8') : '';
    const { status: headerStatus, headers } = parseCurlHeaders(headerText);
    const status = Number(stdout) || headerStatus;
    if (status !== 200 && status !== 206) {
      throw new Error(`探测 Range 失败:HTTP ${status || '无响应'}`);
    }
    if (status === 200) fs.rmSync(paths.body, { force: true }); // 整包体不入账
    const contentLength = headers['content-length'] ? Number(headers['content-length']) : null;
    const cr = (headers['content-range'] || '').match(/^bytes\s+\d+-\d+\/(\d+)$/);
    return {
      status,
      bodyPath: paths.body,
      headersPath: paths.headers,
      contentLength: Number.isFinite(contentLength) ? contentLength : null,
      contentRangeTotal: cr ? Number(cr[1]) : null,
      contentMd5: headers['content-md5'] || null,
    };
  } catch (error) {
    fs.rmSync(paths.body, { force: true });
    fs.rmSync(paths.headers, { force: true });
    throw error;
  }
}

function compareLocalHead(filePath, want, remote) {
  const local = Buffer.alloc(want);
  const fd = fs.openSync(filePath, 'r');
  let got = 0;
  try { got = fs.readSync(fd, local, 0, want, 0); } finally { fs.closeSync(fd); }
  return remote.length === got && remote.equals(local.subarray(0, got));
}

/**
 * 读回单个远端二进制:
 *  - 206 → 与本地首 probeBytes 逐字节比对(+ Content-Range 总大小);
 *  - 200 → 先比对响应头 Content-MD5(整包 MD5),不可用再整包下载 + sha256。
 * 断言失败抛错(调用方转 die);不静默降级。
 */
export function verifyRemoteBinary({
  url, filePath, label, expectedSha256 = null,
  probeBytes = RANGE_BYTES, tmpDir = os.tmpdir(), log = () => {},
}) {
  const startedAt = Date.now();
  const localSize = fs.statSync(filePath).size;
  let probe = null;
  let lastError = null;
  for (let attempt = 1; attempt <= PROBE_ATTEMPTS; attempt += 1) {
    try { probe = probeRange(url, { probeBytes, tmpDir }); lastError = null; break; } catch (error) {
      lastError = error;
      if (attempt < PROBE_ATTEMPTS) sleepSync(1000 * attempt);
    }
  }
  if (!probe) throw lastError;

  try {
    if (probe.status === 206) {
      if (probe.contentRangeTotal != null && probe.contentRangeTotal !== localSize) {
        throw new Error(`${label} CDN 总大小=${probe.contentRangeTotal} ≠ 本地 ${localSize}(半同步/错包)`);
      }
      const want = Math.min(probeBytes, localSize);
      const remote = fs.readFileSync(probe.bodyPath);
      if (!compareLocalHead(filePath, want, remote)) {
        throw new Error(`${label} 首 ${(want / 1048576).toFixed(0)}MB CDN 与本地逐字节不一致(半同步/错包!)`);
      }
      const sizeLabel = want >= 1048576 ? `${(want / 1048576).toFixed(0)}MB` : `${want}B`;
      log(`✓ 读回:${label} 首 ${sizeLabel} 逐字节一致(Range 206,${Math.round((Date.now() - startedAt) / 1000)}s)`);
      return { method: 'range', verifiedBytes: want, elapsedMs: Date.now() - startedAt };
    }

    // status === 200:七牛/Cloudflare 对冷资源忽略 Range,返回整包。
    // 优先用响应头 Content-MD5(服务端整包 MD5)与本地 MD5 比对——这是整包级
    // 等价证据且无需再下 557MB;头缺失或对不上才退化为整包下载 + sha256。
    if (probe.contentLength != null && probe.contentLength !== localSize) {
      throw new Error(`${label} CDN 对象大小=${probe.contentLength} ≠ 本地 ${localSize}(半同步/错包)`);
    }
    if (probe.contentMd5) {
      const localMd5 = hashFile('md5', filePath).digest('base64');
      if (localMd5 === probe.contentMd5) {
        log(`✓ 读回:${label} 整包 MD5 一致(Content-MD5,HTTP 200 降级路径,${Math.round((Date.now() - startedAt) / 1000)}s)`);
        return { method: 'content-md5', verifiedBytes: localSize, elapsedMs: Date.now() - startedAt };
      }
      log(`⚠ ${label}:CDN Content-MD5 与本地不一致(${probe.contentMd5} ≠ ${localMd5}),回退整包 sha256 复核`);
    }
    log(`⚠ ${label}:CDN 忽略 Range(HTTP 200),退化为整包 sha256 读回(${(localSize / 1048576).toFixed(0)}MB)`);
    const fullPath = path.join(tmpDir, `hmd-full-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    const t0 = Date.now();
    try {
      execFileSync('curl', [
        '-fsS', '--max-time', String(Math.ceil(FULL_TIMEOUT_MS / 1000)), '-o', fullPath, url,
      ], { stdio: ['ignore', 'ignore', 'pipe'], timeout: FULL_TIMEOUT_MS });
      const got = fs.statSync(fullPath).size;
      if (got !== localSize) {
        throw new Error(`${label} 整包读回大小=${got} ≠ 本地 ${localSize}(半同步/错包)`);
      }
      const expected = expectedSha256 || hashFile('sha256', filePath).digest('hex');
      const actual = hashFile('sha256', fullPath).digest('hex');
      if (actual !== expected) {
        throw new Error(`${label} 整包 sha256=${actual.slice(0, 12)}… ≠ 本地 ${expected.slice(0, 12)}…(半同步/错包!)`);
      }
      log(`✓ 读回:${label} 整包 sha256 一致(${(localSize / 1048576).toFixed(0)}MB,${Math.round((Date.now() - t0) / 1000)}s)`);
      return { method: 'full-sha256', verifiedBytes: localSize, elapsedMs: Date.now() - startedAt };
    } finally { fs.rmSync(fullPath, { force: true }); }
  } finally {
    fs.rmSync(probe.bodyPath, { force: true });
    fs.rmSync(probe.headersPath, { force: true });
  }
}

/** HEAD 读回单个 URL 的对象大小(早期幂等早退用的轻量证据);HEAD 不可用返回 null。 */
export function remoteObjectSize(url, { timeoutMs = 20 * 1000 } = {}) {
  // latest.json 里的 win 资产名含空格(curl 会拒绝裸空格 URL),统一走 URL 规范化。
  let target = url;
  try { target = new URL(url).href; } catch { /* 非法 URL 交给 curl 报错 */ }
  try {
    const out = execFileSync('curl', [
      '-sS', '--max-time', String(Math.ceil(timeoutMs / 1000)), '-I', target,
    ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: timeoutMs });
    const { status, headers } = parseCurlHeaders(out);
    if (status !== 200) return null;
    const n = Number(headers['content-length']);
    return Number.isFinite(n) ? n : null;
  } catch { return null; }
}
