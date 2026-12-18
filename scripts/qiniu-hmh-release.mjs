#!/usr/bin/env node
// qiniu-hmh-release.mjs — hunter-mate-harness(hmh)base 包发布到七牛 CDN
//
// hmd(huntermate-desktop)内置工作区三层物化的 base 层来源。与
// qiniu-desktop-release.mjs 同签名(curl + up 主机 fallback,FID-121 教训内消化),
// 但产物是单 tarball:
//   1. 上传 v<version>/hmh-<version>.tar.gz
//   2. 写并上传 latest.json = {version, url, sha256, publishedAt, notes?}
//      —— hmd 侧 src/main/lib/hmh-cdn.js 的 fetchLatest 契约字段:version/url/sha256
//   3. semver 降序清理超出 --keep 的旧 v*/ 目录
//   4. CDN 刷新 latest.json(失败 exit 2 打 warning 不阻断)
//
// 上传加固(与 qiniu-release-mirror.mjs 已评审实现同构;2026-12-18 hmh 1.3.0
// run 50254028223 实证 runner→七牛上传域被掐,上传卡死 30+ 分钟):
//   - 每主机「直连 2 次 → 隧道 2 次(有映射才排)」轮转;隧道由 workflow 建
//     cloudflared+JP SSH -L 转发后经 QINIU_UPLOAD_CONNECT_TO_MAP 注入,curl
//     --connect-to 只改 TCP 落点,TLS/SNI 端到端不变。
//   - 单次 curl 超时按文件大小 clamp(70, ceil(size/32KB/s), 180)。
//   - curl 失败/超时后先核对是否已落盘:七牛 stat(QBox 签名)核对 fsize+qetag;
//     stat 无权限/网络异常才回落公开 CDN 整包 sha256;仅确认一致才视为成功,
//     未确认/不符继续下一次轮转,计划耗尽仍 throw(不放松)。
//   - 脚本保持自包含(不 import 共享模块):pnpm-release.yml 的 cdn_mirror job
//     经 gh api 只取单文件,共享模块会破坏 mirror 生产路径。
//
// 退出码:0 全绿;2 有降级;1 硬失败。
// 用法:
//   node scripts/qiniu-hmh-release.mjs \
//     --version 1.0.0 --file hmh-1.0.0.tar.gz --sha256 <hex> \
//     --bucket hiredchina-npm-mirror --key-prefix packages/hmh-releases \
//     --keep 10 --base-url https://npm.hiredchina.com [--notes "…"]
import { createHash, createHmac } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function arg(name, dflt) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : dflt;
}

const VERSION = arg('version', '');
const FILE = arg('file', '');
const SHA = arg('sha256', '');
const NOTES = arg('notes', '');
const BUCKET = arg('bucket', 'hiredchina-npm-mirror');
const KEY_PREFIX = arg('key-prefix', 'packages/hmh-releases').replace(/\/+$/, '');
const KEEP = Math.max(1, parseInt(arg('keep', '10'), 10) || 10);
const BASE_URL = arg('base-url', 'https://npm.hiredchina.com').replace(/\/+$/, '');
const UPLOAD_HOSTS = ['up-z2.qiniup.com', 'up-z0.qiniup.com', 'up.qiniup.com'];

/** SSH 隧道映射(env QINIU_UPLOAD_CONNECT_TO_MAP):"host=127.0.0.1:port,..." */
const CONNECT_TO_MAP = Object.fromEntries(
  (process.env.QINIU_UPLOAD_CONNECT_TO_MAP || '')
    .split(',').map((s) => s.trim()).filter(Boolean)
    .map((pair) => pair.split('=').map((s) => s.trim()))
    .filter(([h, t]) => h && t),
);
const connectToArgsFor = (host, map) =>
  map[host] ? ['--connect-to', `${host}:443:${map[host]}`] : [];

const AK = process.env.QINIU_ACCESS_KEY || '';
const SK = process.env.QINIU_SECRET_KEY || '';

// ---------- qiniu signing ----------
const b64u = (buf) => Buffer.from(buf).toString('base64').replace(/\//g, '_').replace(/\+/g, '-');
const hmacWith = (sk, data) => createHmac('sha1', sk).update(data).digest();

function qboxSignWith(ak, sk, method, pathAndQuery, host, headers = {}, body = '') {
  let s = `${method.toUpperCase()} ${pathAndQuery}\nHost: ${host}\n`;
  const ct = headers['content-type'];
  if (ct) s += `Content-Type: ${ct}\n`;
  s += '\n';
  if (body && ct) s += body;
  return `QBox ${ak}:${b64u(hmacWith(sk, s))}`;
}

function qboxSign(method, pathAndQuery, host, headers = {}, body = '') {
  return qboxSignWith(AK, SK, method, pathAndQuery, host, headers, body);
}

/** 表单上传 token(insertOnly=0 允许同版本重传覆盖) */
function uploadTokenWith(ak, sk, bucket, key) {
  const policy = JSON.stringify({ scope: `${bucket}:${key}`, deadline: Math.floor(Date.now() / 1000) + 3600, insertOnly: 0 });
  const encoded = b64u(policy);
  return `${ak}:${b64u(hmacWith(sk, encoded))}:${encoded}`;
}

// ---------- 上传落盘核对(与 qiniu-release-mirror.mjs 同构) ----------
const ETAG_BLOCK_SIZE = 4 * 1024 * 1024;
export function qiniuEtagFile(filePath) {
  const size = fs.statSync(filePath).size;
  const blockCount = Math.ceil(size / ETAG_BLOCK_SIZE);
  const fd = fs.openSync(filePath, 'r');
  const buf = Buffer.alloc(1024 * 1024);
  try {
    if (blockCount <= 1) {
      const h = createHash('sha1');
      for (;;) {
        const n = fs.readSync(fd, buf, 0, buf.length, null);
        if (n === 0) break;
        h.update(buf.subarray(0, n));
      }
      return b64u(Buffer.concat([Buffer.from([0x16]), h.digest()]));
    }
    const outer = createHash('sha1');
    for (let i = 0; i < blockCount; i++) {
      const blockHash = createHash('sha1');
      let remaining = Math.min(ETAG_BLOCK_SIZE, size - i * ETAG_BLOCK_SIZE);
      while (remaining > 0) {
        const n = fs.readSync(fd, buf, 0, Math.min(buf.length, remaining), null);
        if (n === 0) break;
        blockHash.update(buf.subarray(0, n));
        remaining -= n;
      }
      outer.update(blockHash.digest());
    }
    return b64u(Buffer.concat([Buffer.from([0x96]), outer.digest()]));
  } finally {
    fs.closeSync(fd);
  }
}

function sha256File(filePath) {
  const h = createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  const buf = Buffer.alloc(1024 * 1024);
  try {
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      h.update(buf.subarray(0, n));
    }
    return h.digest('hex');
  } finally {
    fs.closeSync(fd);
  }
}

const normHash = (h) => String(h || '').trim().replace(/=+$/, '');
const STAT_TIMEOUT_MS = 10_000;
const READBACK_TIMEOUT_MS = 30_000;

const UPLOAD_MIN_TIMEOUT_SEC = 70;
const UPLOAD_MAX_TIMEOUT_SEC = 900;
const UPLOAD_MIN_RATE_BYTES_PER_SEC = 16 * 1024;

/** 单次 curl 上传超时:下限 70s;按 16KB/s 保守吞吐估算(hm 5.1MB 实测 ~60s、
 *  pdfjs-dist 10.3MB 超 180s 才落盘、hmh 1.3.0 全仓 tarball 更大,180s 上限
 *  导致每次 --max-time 180 全超时),上限 900s 防单次押注过久;execFileSync
 *  兜底 +20s 同步(EVIDENCE: run 50259646782)。 */
export function uploadTimeoutSec(fileSize) {
  const size = Number(fileSize) || 0;
  return Math.min(UPLOAD_MAX_TIMEOUT_SEC, Math.max(UPLOAD_MIN_TIMEOUT_SEC, Math.ceil(size / UPLOAD_MIN_RATE_BYTES_PER_SEC)));
}

export function buildUploadPlan(uploadHosts, connectToMap = {}) {
  const plan = [];
  for (const host of uploadHosts) {
    for (let i = 0; i < 2; i++) plan.push({ host, via: 'direct' });
    if (connectToMap[host]) for (let i = 0; i < 2; i++) plan.push({ host, via: 'tunnel' });
  }
  return plan;
}

export async function verifyObjectLanded({
  bucket, key, fileSize, etag, ak, sk,
  statBaseUrl = 'https://rs.qiniu.com',
  timeoutMs = STAT_TIMEOUT_MS,
  fetchImpl = fetch,
}) {
  let base;
  let host;
  try {
    const u = new URL(statBaseUrl);
    host = u.host;
    base = u.href.replace(/\/+$/, '');
  } catch (err) {
    return { confirmed: false, unavailable: true, reason: `stat 地址非法: ${err.message}` };
  }
  const entry = b64u(Buffer.from(`${bucket}:${key}`, 'utf8'));
  const pathAndQuery = `/stat/${entry}`;
  const auth = qboxSignWith(ak, sk, 'GET', pathAndQuery, host);
  let res;
  try {
    res = await fetchImpl(`${base}${pathAndQuery}`, {
      headers: { Authorization: auth },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    return { confirmed: false, unavailable: true, reason: `stat 请求失败: ${err.message}` };
  }
  let text;
  try {
    text = await res.text();
  } catch (err) {
    return { confirmed: false, unavailable: true, reason: `stat 读取响应失败: ${err.message}` };
  }
  const snippet = text.trim().slice(0, 200);
  if (!res.ok) {
    if (res.status === 404 || res.status === 612) {
      return { confirmed: false, unavailable: false, reason: `stat HTTP ${res.status}(对象不存在)${snippet ? ` ${snippet}` : ''}` };
    }
    return { confirmed: false, unavailable: true, reason: `stat HTTP ${res.status}${snippet ? ` ${snippet}` : ''}` };
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return { confirmed: false, unavailable: true, reason: `stat 响应非 JSON: ${snippet}` };
  }
  if (typeof data.fsize !== 'number' || typeof data.hash !== 'string' || !data.hash) {
    return { confirmed: false, unavailable: true, reason: `stat 响应缺 fsize/hash: ${snippet}` };
  }
  if (data.fsize !== fileSize) {
    return { confirmed: false, unavailable: false, reason: `stat fsize 不符(远端 ${data.fsize} ≠ 本地 ${fileSize})` };
  }
  if (normHash(data.hash) !== normHash(etag)) {
    return { confirmed: false, unavailable: false, reason: `stat hash 不符(远端 ${data.hash} ≠ 本地 ${etag})` };
  }
  return { confirmed: true, unavailable: false, method: 'stat', fsize: data.fsize, hash: data.hash, reason: 'stat fsize+hash 一致' };
}

export async function verifyViaCdn({
  key, filePath, fileSize, baseUrl,
  timeoutMs = READBACK_TIMEOUT_MS,
  fetchImpl = fetch,
}) {
  if (!baseUrl) {
    return { confirmed: false, unavailable: true, reason: '未配置 base-url,跳过 CDN 读回' };
  }
  const url = `${String(baseUrl).replace(/\/+$/, '')}/${key}?t=${Date.now()}`;
  let res;
  try {
    res = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    return { confirmed: false, unavailable: true, reason: `CDN 读回请求失败: ${err.message}` };
  }
  if (!res.ok) {
    try { await res.body?.cancel?.(); } catch { /* 忽略取消流错误 */ }
    return { confirmed: false, unavailable: true, reason: `CDN 读回 HTTP ${res.status}` };
  }
  let localHash;
  try {
    localHash = sha256File(filePath);
  } catch (err) {
    return { confirmed: false, unavailable: true, reason: `本地 sha256 失败: ${err.message}` };
  }
  const h = createHash('sha256');
  let bytes = 0;
  try {
    if (res.body) {
      for await (const chunk of res.body) {
        h.update(chunk);
        bytes += chunk.length;
      }
    } else {
      const buf = Buffer.from(await res.arrayBuffer());
      h.update(buf);
      bytes += buf.length;
    }
  } catch (err) {
    return { confirmed: false, unavailable: true, reason: `CDN 读回中断: ${err.message}` };
  }
  if (bytes !== fileSize) {
    return { confirmed: false, unavailable: false, reason: `CDN 读回大小不符(远端 ${bytes} ≠ 本地 ${fileSize})` };
  }
  if (h.digest('hex') !== localHash) {
    return { confirmed: false, unavailable: false, reason: 'CDN 读回 sha256 不符' };
  }
  return { confirmed: true, unavailable: false, method: 'cdn-sha256', fsize: bytes, reason: `CDN 读回 ${bytes}B sha256 一致` };
}

export async function confirmUploadLanded({
  bucket, key, filePath, fileSize, etag, ak, sk,
  statBaseUrl = 'https://rs.qiniu.com',
  baseUrl = '',
  statTimeoutMs = STAT_TIMEOUT_MS,
  readbackTimeoutMs = READBACK_TIMEOUT_MS,
  fetchImpl = fetch,
}) {
  const stat = await verifyObjectLanded({ bucket, key, fileSize, etag, ak, sk, statBaseUrl, timeoutMs: statTimeoutMs, fetchImpl });
  if (stat.confirmed) return stat;
  if (!stat.unavailable) return stat;
  if (!baseUrl) return stat;
  const cdn = await verifyViaCdn({ key, filePath, fileSize, baseUrl, timeoutMs: readbackTimeoutMs, fetchImpl });
  if (cdn.confirmed) return cdn;
  return { confirmed: false, unavailable: cdn.unavailable, reason: `${stat.reason}; ${cdn.reason}` };
}

function defaultCurlUpload({ host, via, key, filePath, maxTimeSec, connectToArgs: tunnelArgs, token }) {
  const out = execFileSync('curl', [
    '-fsS', '--max-time', String(maxTimeSec), '-X', 'POST', `https://${host}`,
    ...(via === 'tunnel' ? tunnelArgs : []),
    '-F', `token=${token}`,
    '-F', `key=${key}`,
    '-F', `file=@${filePath}`,
  ], { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'], timeout: (maxTimeSec + 20) * 1000 }).trim();
  return JSON.parse(out);
}

export async function uploadFile(key, filePath, opts = {}) {
  const bucket = opts.bucket ?? BUCKET;
  const ak = opts.ak ?? AK;
  const sk = opts.sk ?? SK;
  const uploadHosts = opts.uploadHosts ?? UPLOAD_HOSTS;
  const connectToMap = opts.connectToMap ?? CONNECT_TO_MAP;
  const statBaseUrl = opts.statBaseUrl ?? 'https://rs.qiniu.com';
  const baseUrl = opts.baseUrl ?? BASE_URL;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const log = opts.log ?? console.log;
  const execUpload = opts.execUpload ?? defaultCurlUpload;
  const plan = opts.plan ?? buildUploadPlan(uploadHosts, connectToMap);
  const localSize = fs.statSync(filePath).size;
  const maxTimeSec = opts.maxTimeSec ?? uploadTimeoutSec(localSize);
  const confirmLanded = opts.confirmLanded ?? ((info) => confirmUploadLanded({
    ...info,
    bucket,
    key,
    filePath,
    ak,
    sk,
    statBaseUrl,
    baseUrl,
    statTimeoutMs: opts.statTimeoutMs,
    readbackTimeoutMs: opts.readbackTimeoutMs,
    fetchImpl,
  }));
  let localMeta = null;
  const meta = () => {
    if (!localMeta) localMeta = { fileSize: fs.statSync(filePath).size, etag: qiniuEtagFile(filePath) };
    return localMeta;
  };
  let last = null;
  for (const { host, via } of plan) {
    const token = uploadTokenWith(ak, sk, bucket, key);
    try {
      const out = await execUpload({
        host,
        via,
        key,
        filePath,
        maxTimeSec,
        connectToArgs: via === 'tunnel' ? connectToArgsFor(host, connectToMap) : [],
        token,
      });
      return typeof out === 'string' ? JSON.parse(out) : out;
    } catch (err) {
      last = err;
      const stderr = String(err.stderr || '').trim().split('\n').pop();
      const detail = stderr || err.message;
      log(`⚠ upload ${key}@${host}(${via}) 失败: ${detail}`);
      let check;
      try {
        check = await confirmLanded(meta());
      } catch (e) {
        check = { confirmed: false, reason: `核对异常: ${e.message}` };
      }
      if (check.confirmed) {
        const timeoutLike = err.status === 28 || err.code === 'ETIMEDOUT' || err.signal === 'SIGTERM' || /timed out|ETIMEDOUT/i.test(detail);
        const how = check.method === 'cdn-sha256' ? 'CDN 读回 sha256 确认已落盘' : 'stat 确认已落盘';
        log(`✓ upload ${key}: ${timeoutLike ? 'curl 超时' : 'curl 失败'}(${detail})但 ${how}(${check.reason})`);
        return { key, hash: check.hash || null, confirmedBy: check.method || 'stat', confirmedAfterFailure: true };
      }
      log(`⚠ upload ${key} 未确认落盘,继续下一次: ${check.reason}`);
    }
  }
  throw last || new Error(`upload ${key}: 无可用上传计划`);
}

/** QBox 管理接口:列目录 */
function qboxList(prefix) {
  const pathAndQuery = `/list?bucket=${BUCKET}&prefix=${encodeURIComponent(prefix)}&limit=200`;
  const auth = qboxSign('POST', pathAndQuery, 'rs.qiniu.com', { 'content-type': 'application/x-www-form-urlencoded' });
  const out = execFileSync('curl', ['-fsS', '--max-time', '30', '-X', 'POST', `https://rs.qiniu.com${pathAndQuery}`,
    '-H', `Authorization: ${auth}`, '-H', 'Content-Type: application/x-www-form-urlencoded'],
    { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] });
  return JSON.parse(out);
}

/** QBox 管理接口:删文件 */
function qboxDelete(key) {
  const auth = qboxSign('POST', '/batch', 'rs.qiniu.com', { 'content-type': 'application/x-www-form-urlencoded' }, `op=/remove/${BUCKET}:${key}`);
  execFileSync('curl', ['-fsS', '--max-time', '30', '-X', 'POST', 'https://rs.qiniu.com/batch',
    '-H', `Authorization: ${auth}`, '-H', 'Content-Type: application/x-www-form-urlencoded',
    '--data', `op=/remove/${BUCKET}:${key}`], { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function fusionRefresh(urls) {
  const body = JSON.stringify({ urls: urls.map((u) => `${BASE_URL}/${u}`) });
  const host = 'fusion.qiniuapi.com';
  const auth = qboxSign('POST', '/v2/tune/refresh', host, { 'content-type': 'application/json' }, body);
  execFileSync('curl', ['-fsS', '--max-time', '30', '-X', 'POST', `https://${host}/v2/tune/refresh`,
    '-H', `Authorization: ${auth}`, '-H', 'Content-Type: application/json', '--data', body],
    { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function semverDesc(a, b) {
  const pa = a.replace(/^v/, '').split('.').map((x) => parseInt(x, 10) || 0);
  const pb = b.replace(/^v/, '').split('.').map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pb[i] || 0) - (pa[i] || 0);
    if (d) return d;
  }
  return 0;
}

/** latest.json 契约(hmd hmh-cdn.js fetchLatest):version/url/sha256 必备,notes 可选 */
export function buildLatestManifest({ version, key, sha256, publishedAt, notes = '', baseUrl = BASE_URL }) {
  return {
    version,
    url: `${String(baseUrl).replace(/\/+$/, '')}/${key}`,
    sha256: String(sha256).toLowerCase(),
    publishedAt,
    ...(notes ? { notes } : {}),
  };
}

// ---------- main ----------
function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
}

async function main() {
  if (!AK || !SK) { console.error('✗ QINIU_ACCESS_KEY/QINIU_SECRET_KEY 未设置'); process.exit(1); }
  if (!VERSION) { console.error('✗ --version 必填'); process.exit(1); }
  if (!FILE || !fs.existsSync(FILE)) { console.error(`✗ --file 不存在: ${FILE}`); process.exit(1); }
  if (!/^[0-9a-f]{64}$/i.test(SHA)) { console.error('✗ --sha256 必须是 64 位 hex'); process.exit(1); }

  const publishedAt = new Date().toISOString();
  const versionDir = `v${VERSION}`;
  const name = path.basename(FILE);
  const key = `${KEY_PREFIX}/${versionDir}/${name}`;

  await uploadFile(key, FILE);
  console.log(`✓ 上传 ${key}(${fs.statSync(FILE).size} 字节)`);

  // latest.json 契约(hmd hmh-cdn.js fetchLatest):version/url/sha256 三字段必备
  const latest = buildLatestManifest({ version: VERSION, key, sha256: SHA, publishedAt, notes: NOTES });
  const latestKey = `${KEY_PREFIX}/latest.json`;
  const tmp = path.join(os.tmpdir(), `hmh-latest-${Date.now()}.json`);
  fs.writeFileSync(tmp, JSON.stringify(latest, null, 2));
  try {
    await uploadFile(latestKey, tmp);
    console.log(`✓ 上传 ${latestKey}`);
  } finally {
    fs.rmSync(tmp, { force: true });
  }

  // 清理旧版本目录(best-effort:无管理权限时 401 降级 exit 2)
  let degraded = false;
  try {
    const listed = qboxList(`${KEY_PREFIX}/`);
    const versions = [...new Set((listed.items || []).map((it) => {
      const m = it.key.slice(KEY_PREFIX.length + 1).match(/^(v[^/]+)\//);
      return m?.[1];
    }).filter(Boolean))].sort(semverDesc);
    for (const old of versions.slice(KEEP)) {
      for (const it of (qboxList(`${KEY_PREFIX}/${old}/`).items || [])) {
        qboxDelete(it.key);
        console.log(`✓ 清理旧版本 ${it.key}`);
      }
    }
  } catch (e) {
    console.log(`⚠ 旧版本清理降级(已知七牛 key 无管理权限 401 场景): ${e.message}`);
    degraded = true;
  }

  try { fusionRefresh([latestKey]); console.log('✓ CDN 刷新 latest.json'); }
  catch (e) { console.log(`⚠ fusion 刷新失败: ${e.message}`); degraded = true; }

  console.log(`✓ hmh release ${VERSION} 发布完成`);
  process.exit(degraded ? 2 : 0);
}

if (isMainModule()) {
  main().catch((e) => { console.error(`✗ 发布硬失败: ${e.message}`); process.exit(1); });
}
