#!/usr/bin/env node
// qiniu-release-mirror.mjs — 发布后把 npm 包 tgz 镜像到七牛 CDN(FID-102)
//
// 用途:CLI 自更新的 CDN 回退通道。hunter-mate CLI(updater.ts CDN_RELEASES_BASE)
// 在 npm registry 不可达时回退到这里读 latest.json + 下载 tgz。
//
// 行为:
//   1. 主包 tgz 二选一:
//      - 优先(带 --pack-spec name@version):从 npm registry 拉【已发布】的 tgz
//        (hmh#58/0.1.17 发布实证:本地 npm pack 源码目录会打出残缺包——
//        files 字段限定 dist/ 而 mirror job 只检出源码不构建,2.4kB 3 文件
//        坏包直接上 CDN latest.json;registry 拉取才保证镜像===用户实际装到
//        的包;发布岗位刚写完元数据,索引有秒级~分钟级延迟,24 次线性退避
//        (5s 起步 30s 封顶,≈11min 预算)重试——0.1.29/0.1.30 实证 60s 不够)
//      - 回退(--pack-spec 省略):npm pack <package_dir> 本地打包(仅当目录
//        已构建时安全)
//   2. 上传到 <bucket>:<key_prefix>/<tgz>(curl 传输层;runner 直连被 IP 级封禁时
//      可经 QINIU_UPLOAD_CONNECT_TO_MAP 走 SSH -L 隧道 relay——见 CONNECT_TO_MAP)。
//      curl 失败/超时不再直接判失败:先查七牛 stat(QBox 签名)核对目标 key 的
//      fsize 与 qiniu etag 是否与本地文件一致,stat 无权限/不可达时回落公开
//      CDN 整包读回比对 sha256;核对确认已落盘即视为上传成功(0.1.47 实证:
//      12×70s 超时但 tgz 实际已在 CDN,误报失败导致 nativeDeps/latest.json/
//      刷新全被跳过)。核对未落盘/不符才继续下一次轮转,计划耗尽仍 throw。
//   3. 镜像原生依赖(FID-116):发布包 dependencies/optionalDependencies 里的包
//      及一层内带 install 脚本的原生传递依赖,npm tarball 传到 <key_prefix>/native/,
//      登记进 latest.json.nativeDeps,供国内安装路径零 registry 下载
//      (版本区间经 `npm view` 解析——registry URL 路径只收精确版本/tag,直接拼
//      range 会 404,0.1.16 发布实证 better-sqlite3@^13.0.3 全跳过)。
//      网络操作全部 5 次退避重试(0.1.17 补发实证 runner 出网抖动裸 fetch failed);
//      【所有】登记 nativeDeps(含可选 keytar)镜像失败=硬失败 exit 1——用户裁定:
//      可选性由运行时降级承担(如 keychain.ts 0o600 文件兜底),镜像层的承诺是
//      "CDN 通道零 registry 安装",差异化降级=通道自打脸,重试后仍失败值得阻断。
//   4. 写并上传 <key_prefix>/latest.json = {version, tgz, publishedAt, nativeDeps?}
//   5. 列出现有主包 *.tgz(native/ 子目录不参与),semver 降序,删除超出 --keep 的旧版本
//      (该 AK/SK 无 rsf/rs 管理权限,已知 401 降级,FID-102;清理靠 keep 上限容忍)
//   6. CDN 刷新 latest.json 与 tgz URL(fusion /v2/tune/refresh;失败 exit 2 打
//      ::warning:: 注解可见;工作流对 rc=2 仅告警,硬失败 rc=1 与 latest.json
//      版本读回不符会让 cdn_mirror 硬门变红)
//
// 退出码:0 全绿;2 有降级(清理 401/刷新失败等通道增强项,latest.json 已写入,
//        工作流仅告警);1 硬失败(主包上传失败 / 任一 nativeDeps 镜像失败——hmh#58 补发实证:
//          better-sqlite3 缺份让所有用户 server 起不来;keytar 缺份让 CDN 通道
//          承诺的"零 registry 安装"破裂,同样是硬失败)。
//
// 用法:
//   node scripts/qiniu-release-mirror.mjs \
//     --dir packages/cli --pack-spec hunter-mate@0.1.17 --version 0.1.17 \
//     --bucket hiredchina --key-prefix hunter-mate-releases \
//     --keep 5 --base-url https://image.hiredchina.com
//
// 环境变量(工厂仓 GitHub Secrets):
//   QINIU_ACCESS_KEY / QINIU_SECRET_KEY
//
// 签名约定(lessons:签名原文与实发头必须在同一处构造):
//   - upload token = ak:urlsafeBase64(HMAC-SHA1(sk, urlsafeB64(policy))):urlsafeB64(policy)
//   - QBox 管理接口 = Authorization: QBox ak:urlsafeB64(HMAC-SHA1(sk, signingStr))
//     signingStr = "{METHOD} {pathAndQuery}\nHost: {host}\n[Content-Type: {ct}\n]\n"
import { createHash, createHmac } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// ---------- args ----------
function arg(name, dflt) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : dflt;
}
const PKG_DIR = arg('dir', 'packages/cli');
const PACK_SPEC = arg('pack-spec', ''); // name@version:从 registry 拉已发布 tgz(默认推荐)
const VERSION = arg('version', '');
const BUCKET = arg('bucket', 'hiredchina');
const KEY_PREFIX = arg('key-prefix', 'hunter-mate-releases').replace(/\/+$/, '');
const KEEP = Math.max(1, parseInt(arg('keep', '5'), 10) || 5);
const BASE_URL = arg('base-url', 'https://image.hiredchina.com').replace(/\/+$/, '');
// 上传主机必须与 bucket 所在区域一致:hiredchina/hcweb-temp-file 都在 z2(华南),默认 up-z2。
// 但 0.1.18 实证 runner→up-z2 路径会被整段掐死(5×60s 全超时,而 2 小时前 0.1.17 同
// 路径正常 = 出口/WAF 按目标域封禁的间歇性行为,非配置错)。upload token 区域无关,
// 任一 up 主机都可收单——故默认走主机 fallback 链,单域被封自动换域;--upload-host
// 显式指定时退回单主机(调试/锁定用途)。
const UPLOAD_HOSTS = arg('upload-host', '')
  ? [arg('upload-host', '')]
  : ['up-z2.qiniup.com', 'up-z0.qiniup.com', 'up.qiniup.com'];

/**
 * SSH 隧道映射(env QINIU_UPLOAD_CONNECT_TO_MAP):"host=127.0.0.1:port,..."——
 * runner 直连被 IP 级封禁时(0.1.30 实证 up* 三主机 curl 全 70s 超时),工作流经
 * cloudflared+JP 服务器建 -L 隧道,上传流量借道自有服务器出口;TLS 仍端到端
 * (curl --connect-to 只改 TCP 落点,SNI/证书校验不变)。未配置=直连(本地/旧路径)。
 */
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

/** QBox 管理接口签名;headers 为实际随请求发送的头(键名小写) */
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

/** fetch 全局超时:连接挂起无 reject,withRetry 救不了——0.1.18 镜像 job 实证
 * npm pack 步骤无超时挂死 20+ 分钟(job 级默认 360min 才杀)。所有 fetch 与
 * npm 子进程都必须带超时,把"挂死"变成"可重试的错误"。 */
const FETCH_TIMEOUT = 60_000;

/** 网络抖动重试(fetch failed 是 undici 瞬时错误,0.1.17 补发实证 runner 出网
 * 对部分目标不稳定;重试必须尽量吃掉抖动——残留失败=真问题,直接硬失败) */
async function withRetry(label, fn, attempts = 5) {
  let last = null;
  for (let i = 1; i <= attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      last = err;
      console.log(`⚠ ${label} 第 ${i}/${attempts} 次失败: ${err.message}`);
      if (i < attempts) await new Promise((r) => setTimeout(r, 2000 * i));
    }
  }
  throw last;
}

// ---------- 上传落盘核对(0.1.47 实证:curl 超时≠对象未落盘) ----------
// 七牛 stat 返回的 hash = 七牛 ETag(qetag):≤4MB = urlsafeB64(0x16 || sha1(content));
// >4MB = urlsafeB64(0x96 || sha1(concat(sha1(4MB block_i))))。算法经 qiniu/qetag
// 官方参考实现交叉验证(见 qiniu-release-mirror.test.mjs 向量)。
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

/** 单次 curl 上传超时:下限 70s 保持原节奏;按 16KB/s 保守吞吐估算(hm 主包
 *  5.1MB ≈60s、pdfjs-dist 10.3MB >180s 才落盘),上限 900s 防单次押注过久
 *  (原 180s 上限下 10MB+ 大包每次必超时);execFileSync 兜底 +20s 同步。
 *  落盘确认在首次超时后就会命中,不会跑满预算。 */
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

/**
 * 七牛 stat 核对对象是否已落盘且内容一致。
 * 返回 { confirmed, unavailable, reason, ... }:unavailable=true 表示无权威结论
 * (401/403/5xx/网络/响应异常),调用方可回落 CDN 读回;fsize/hash 不符或 404/612
 * 是明确的"未落盘/不符",unavailable=false。
 */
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

/**
 * stat 无权限/不可达时的兜底:HTTPS 从公开 CDN 读回整包,核对大小 + sha256。
 * 只由 confirmUploadLanded 在 stat 无权威结论时调用,避免把权限/网络错误当成功。
 */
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

/** stat 优先;仅在 stat 无权威结论(权限/网络/5xx)时回落 CDN 整包读回。 */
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
  // 传输层实验(0.1.18 实证):undici fetch 上传被 runner→qiniu 全域掐死(3 域×多轮
  // 全 60s 超时,本地同代码秒过)——不能排除 WAF 按 TLS/HTTP 指纹封云 ASN。curl 是
  // 完全不同的 TCP/TLS 栈:curl 通=指纹封锁实锤且已绕过;curl 也挂=IP 级封禁坐实。
  // 0.1.30 补:封禁是间歇性的(net-probe 实证同一 runner 解封时全端点秒开,封禁
  // 窗口 ≥40min),且 SSH 隧道 relay(jp-ssh 出口)与直连同期同死——故每主机按
  // 「直连 2 次 → 隧道 2 次(有映射才排)」轮转,吃满抖动窗口内的解封沿口。
  // 0.1.47 补:curl 70s 超时但对象实际已落盘(CDN 200/sha512 一致),把超时一律
  // 当失败会跳过 nativeDeps/latest.json/刷新;故每次失败先 stat/CDN 读回核对
  // 已落盘即判成功,核对未落盘/不符才继续下一次轮转,全部计划耗尽仍 throw。
  // token 仅存活 1h 且 runner 为临空单租户 VM,argv 短暂可见可接受。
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

async function listTgz() {
  const pathAndQuery = `/list?bucket=${encodeURIComponent(BUCKET)}&prefix=${encodeURIComponent(`${KEY_PREFIX}/`)}&limit=1000`;
  const res = await fetch(`https://rsf.qiniu.com${pathAndQuery}`, {
    headers: { Authorization: qboxSign('GET', pathAndQuery, 'rsf.qiniu.com') },
    signal: AbortSignal.timeout(FETCH_TIMEOUT),
  });
  if (!res.ok) throw new Error(`list 失败: HTTP ${res.status} ${await res.text()}`);
  const data = await res.json();
  const items = data.items || [];
  return items
    .map((it) => it.key)
    // 只统计主包 tgz;native/ 子目录是原生依赖镜像,独立生命周期,不参与主包清理
    .filter((k) => k.endsWith('.tgz') && !k.includes('/native/'))
    .map((k) => {
      const m = k.match(/-(\d+\.\d+\.\d+)\.tgz$/);
      return m ? { key: k, ver: m[1] } : null;
    })
    .filter(Boolean);
}

async function deleteKey(key) {
  const entry = b64u(`${BUCKET}:${key}`);
  const pathAndQuery = `/delete/${entry}`;
  const res = await fetch(`https://rs.qiniu.com${pathAndQuery}`, {
    method: 'POST',
    headers: { Authorization: qboxSign('POST', pathAndQuery, 'rs.qiniu.com') },
    signal: AbortSignal.timeout(FETCH_TIMEOUT),
  });
  if (!res.ok) throw new Error(`delete ${key} 失败: HTTP ${res.status} ${await res.text()}`);
}

async function cdnRefresh(urls) {
  // 官方路径 /v2/tune/refresh;主机必须用现行域 fusion.qiniuapi.com——
  // 旧域 fusion.qiniu.com 已 NXDOMAIN(2026-10 本机+GitHub runner 双端实证:
  // 0.1.17 run 仍 fetch failed;rs.qiniu.com/up-z2 正常,仅 fusion 旧域被回收),
  // rs.qiniu.com 系未动。签名 Host 头与 fetch 主机必须同域(签名原文与实发头同构造)。
  const body = JSON.stringify({ urls });
  const pathAndQuery = '/v2/tune/refresh';
  const FUSION_HOST = 'fusion.qiniuapi.com';
  const headers = { 'Content-Type': 'application/json', Authorization: qboxSign('POST', pathAndQuery, FUSION_HOST, { 'content-type': 'application/json' }, body) };
  const res = await fetch(`https://${FUSION_HOST}${pathAndQuery}`, { method: 'POST', headers, body, signal: AbortSignal.timeout(FETCH_TIMEOUT) });
  const text = await res.text();
  if (!res.ok) throw new Error(`CDN refresh 失败: HTTP ${res.status} ${text}`);
  // fusion 业务错误也返回 HTTP 200 + body.code != 200,必须查体
  const data = JSON.parse(text);
  if (data.code !== 200) throw new Error(`CDN refresh 失败: code=${data.code} ${text}`);
  return data;
}

// ---------- 原生依赖镜像(FID-116:bundle 后用户机器只装原生外置模块) ----------
// 把发布包 dependencies + optionalDependencies 里的包(及其一层内带 install
// 脚本的传递依赖,如 better-sqlite3 → node-addon-api)的 npm tarball 一并镜像到
// <key-prefix>/native/,并登记进 latest.json.nativeDeps,供国内安装路径零
// registry 下载。任何一个失败不阻断主包镜像(降级告警,回退走 npm registry)。
async function npmView(name, range, fields) {
  // registry URL 路径(<name>/<version>)只接受精确版本或 dist-tag,semver range 会 404
  // (0.1.16 发布实证 better-sqlite3@^13.0.3 → HTTP 404 全跳过)。版本解析交给 npm:
  const spec = range ? `${name}@${range}` : name;
  let out;
  try {
    out = execFileSync('npm', ['view', spec, '--json', '--fetch-retries=2', ...fields], { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 90_000 }).trim();
  } catch (err) {
    const stderr = String(err.stderr || '').trim().split('\n').pop();
    throw new Error(`npm view ${spec} 失败: ${stderr || err.message}`);
  }
  if (!out) {
    // 无该字段的包 npm 零输出(2026-10-13 @hunter-mate/telemetry 1.3.0 发布实证:
    // 取 uuid 的 dependencies → 空输出炸整条 native 镜像,optional 原生依赖全跳过)。
    // 字段缺失≠不可达:dependencies 查询空输出按 {} 处理;其余字段仍视为失败。
    if (fields.length === 1 && fields[0] === 'dependencies') return { dependencies: {} };
    throw new Error(`npm view ${spec}: 空输出`);
  }
  let d = JSON.parse(out);
  // range 匹配多版本时 npm 输出升序数组(npm view node-addon-api@^8 实证 15 项),
  // 取最后一项 = 最大满足版本(与 npm install 解析一致);单匹配输出裸对象/标量
  if (Array.isArray(d)) d = d[d.length - 1];
  // 单字段时 npm 直接输出该字段的值(可能是对象,如 dependencies 图),统一包一层
  return fields.length === 1 ? { [fields[0]]: d } : d;
}

async function downloadTo(url, dest) {
  await withRetry(`download ${url}`, async () => {
    const res = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    fs.writeFileSync(dest, Buffer.from(await res.arrayBuffer()));
  });
}

async function mirrorNativeDeps(pkgDir, tmp) {
  const pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf-8'));
  const nativeDeps = {};
  const urls = [];

  async function mirrorOne(name, range, optional) {
    try {
      const info = await npmView(name, range, ['version', 'dist']);
      const ver = info.version;
      const tarball = info.dist && info.dist.tarball;
      if (!ver || !tarball) throw new Error('缺 version/dist.tarball');
      const fname = `${name.replace('/', '-').replace('@', '')}-${ver}.tgz`;
      const key = `${KEY_PREFIX}/native/${fname}`;
      const local = path.join(tmp, fname);
      await downloadTo(tarball, local);
      await uploadFile(key, local);
      nativeDeps[name] = { version: ver, tgz: `native/${fname}`, optional: !!optional };
      urls.push(`${BASE_URL}/${key}`);
      console.log(`✓ native mirrored ${name}@${ver} -> ${key}`);
      // 一层递归:该包的 dependencies 里带 install/preinstall 脚本的原生包
      // (一次 npm view 取全 scripts+version+dist,省一次 registry 往返)
      const childDeps = (await npmView(name, ver, ['dependencies'])).dependencies || {};
      for (const [cn, cr] of Object.entries(childDeps)) {
        try {
          const cs = await npmView(cn, cr, ['scripts', 'version', 'dist']);
          const s = cs.scripts || {};
          if (!s.install && !s.preinstall) continue; // 纯 JS 传递依赖,bundle/安装期不需要单独镜像
          if (nativeDeps[cn]) continue;
          const cver = cs.version;
          const ctar = cs.dist && cs.dist.tarball;
          if (!cver || !ctar) throw new Error('缺 version/dist.tarball');
          const cfname = `${cn.replace('/', '-').replace('@', '')}-${cver}.tgz`;
          const ckey = `${KEY_PREFIX}/native/${cfname}`;
          const clocal = path.join(tmp, cfname);
          await downloadTo(ctar, clocal);
          await uploadFile(ckey, clocal);
          nativeDeps[cn] = { version: cver, tgz: `native/${cfname}`, transitive: true };
          urls.push(`${BASE_URL}/${ckey}`);
          console.log(`✓ native mirrored(传递) ${cn}@${cver} -> ${ckey}`);
        } catch (err) {
          throw new Error(`native 传递依赖 ${cn}@${cr} 镜像失败(重试后仍不可达): ${err.message}`);
        }
      }
    } catch (err) {
      // 无软硬之分:凡登记进 latest.json.nativeDeps 的条目缺份,CDN 通道承诺
      // 即破裂(可选依赖的运行时降级不豁免镜像完整性),一律硬失败
      throw new Error(`native ${name}@${range} 镜像失败(重试后仍不可达): ${err.message}`);
    }
  }

  for (const [name, range] of Object.entries(pkg.dependencies || {})) await mirrorOne(name, range, false);
  for (const [name, range] of Object.entries(pkg.optionalDependencies || {})) await mirrorOne(name, range, true);
  return { nativeDeps, urls };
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
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qiniu-mirror-'));
  const degraded = []; // 降级项描述,末尾统一 ::warning:: + exit 2
  try {
    // 1) 主包 tgz:优先 registry 拉已发布件(==用户实际装到的包);无 --pack-spec
    //    时回退本地 npm pack(仅当该目录已构建才安全)
    let out;
    if (PACK_SPEC) {
      // registry 索引传播预算:0.1.29/0.1.30 连续实证 npm 写完元数据到 pack 可拉
      // 超过 60s(12×5s 全耗尽),镜像缺失 latest.json 不刷新。线性退避 5s 起步 30s 封顶,
      // 24 次 ≈ 11min 预算,吃满常规传播延迟;仍失败=真问题,硬失败留痕。
      const ATTEMPTS = 24;
      let lastErr = null;
      for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
        try {
          out = execFileSync('npm', ['pack', PACK_SPEC, '--pack-destination', tmp],
            { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 180_000 })
            .trim().split('\n').pop().trim();
          break;
        } catch (err) {
          lastErr = err;
          const stderr = String(err.stderr || '').trim().split('\n').pop();
          console.log(`registry pack ${PACK_SPEC} 第 ${attempt}/${ATTEMPTS} 次未就绪: ${stderr || err.message}`);
          await new Promise((r) => setTimeout(r, Math.min(5000 * attempt, 30_000)));
        }
      }
      if (!out) throw new Error(`npm pack ${PACK_SPEC} 失败(registry 索引延迟超 11min 预算或发布未成功)`);
    } else {
      out = execFileSync('npm', ['pack', '--pack-destination', tmp], { cwd: PKG_DIR, encoding: 'utf-8', timeout: 180_000 }).trim().split('\n').pop().trim();
    }
    const tgzPath = path.join(tmp, out);
    if (!fs.existsSync(tgzPath)) throw new Error(`npm pack 产物不存在: ${tgzPath}`);
    if (fs.statSync(tgzPath).size < 10 * 1024) throw new Error(`主包 tgz 异常小(${fs.statSync(tgzPath).size}B,疑似源码未构建的残缺包)——拒绝上 CDN`);
    const key = `${KEY_PREFIX}/${out}`;
    console.log(`== pack: ${out} (${(fs.statSync(tgzPath).size / 1024 / 1024).toFixed(1)} MB${PACK_SPEC ? ` ← registry ${PACK_SPEC}` : ' ← local'})`);

    // 2) 上传 tgz
    await uploadFile(key, tgzPath);
    console.log(`✓ uploaded ${BUCKET}:${key}`);

    // 2.5) 原生依赖镜像(FID-116;任一失败降级告警,主包镜像不受影响)
    const { nativeDeps, urls: nativeUrls } = await mirrorNativeDeps(PKG_DIR, tmp);

    // 3) latest.json(tgz 上传成功后才写,避免指向不存在的包)
    const manifest = { version: VERSION, tgz: out, publishedAt: new Date().toISOString() };
    if (Object.keys(nativeDeps).length) manifest.nativeDeps = nativeDeps;
    const manifestPath = path.join(tmp, 'latest.json');
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
    await uploadFile(`${KEY_PREFIX}/latest.json`, manifestPath);
    console.log(`✓ uploaded ${BUCKET}:${KEY_PREFIX}/latest.json = ${JSON.stringify(manifest)}`);

    // 4) 清理:semver 降序,保留最近 KEEP 个(管理接口对该 AK/SK 无权限是已知限制
    //    (FID-102,401 BadToken),降级告警;清理靠 keep 上限容忍)
    try {
      const all = await listTgz();
      all.sort((a, b) => b.ver.localeCompare(a.ver, undefined, { numeric: true }));
      const stale = all.slice(KEEP);
      for (const it of stale) {
        await deleteKey(it.key);
        console.log(`✓ pruned ${it.key} (keep=${KEEP})`);
      }
      if (!stale.length) console.log(`✓ 无需清理(现存 ${all.length} ≤ keep=${KEEP})`);
    } catch (err) {
      console.warn(`⚠ 清理跳过(${err.message})`);
      degraded.push(`旧版本清理未执行(${err.message})`);
    }

    // 5) CDN 刷新(latest.json 覆盖必须刷,否则边缘节点还是旧清单;失败打告警显红)
    try {
      const r = await cdnRefresh([`${BASE_URL}/${key}`, `${BASE_URL}/${KEY_PREFIX}/latest.json`, ...nativeUrls]);
      console.log(`✓ CDN refreshed (requestId=${r.requestId || '?'} surplusDay=${r.surplusDay ?? '?'})`);
    } catch (err) {
      console.warn(`⚠ CDN 刷新失败(可能读到旧 latest.json,${err.message})`);
      degraded.push(`CDN 边缘缓存刷新失败(${err.message})`);
    }
    console.log(`✓ mirror done: ${BASE_URL}/${KEY_PREFIX}/latest.json`);

    if (degraded.length) {
      for (const d of degraded) console.log(`::warning::[qiniu-mirror] ${d}`);
      console.error(`✗ mirror 降级完成:${degraded.length} 项(见上方 ⚠)`);
      process.exit(2);
    }
  } catch (err) {
    console.error(`✗ ${err.message}`);
    process.exit(1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

if (isMainModule()) await main();
