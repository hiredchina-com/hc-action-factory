#!/usr/bin/env node
// qiniu-desktop-release.mjs — HunterMate 桌面安装包发布到七牛 CDN
//
// 用途:dev-ops 公开下载页(/downloads)的清单源 + electron-updater 自动更新源(2026-11)。
// 与 qiniu-release-mirror.mjs 同签名约定,但上传物是本地构建产物(dmg/exe)而非 npm tgz:
//   1. 上传 v<version>/HunterMate-*.{dmg,exe,zip}(sha256 清单由 pipeline 侧算好传参)
//      + --extra-file(可重复):zip/blockmap 等自动更新载体,同入 v<version>/
//   2. 上传 --root-file(可重复,latest.yml/latest-mac.yml 自动更新清单)→ key-prefix
//      根目录(electron-updater generic provider 固定取 <url>/latest*.yml);
//      清单内 files[].url 是相对路径 v<version>/xxx(与第 1 步目录口径衔接)。
//      根目录可变清单(latest.yml/latest-mac.yml/appcast-*.xml/latest.json)禁止按
//      大小跳过,必须无条件覆盖上传(size-skip 仅对 v<version>/ 下不可变 key 生效,见
//      qiniu-desktop-upload-policy.mjs;2026-12-18 hmd 0.3.39 事故)
//   3. 写并上传 latest.json = {version, publishedAt, notes, assets:{mac,win}}(下载页消费)
//   4. 列出现有 v*/ 主包,semver 降序,删除超出 --keep 的旧版本目录
//   5. CDN 刷新 latest.json + 全部 root-file(fusion;失败 exit 2 打 warning 不阻断)
//
// 顺序铁律(防客户端拿到指向半同步产物的清单):主包/载体 → root-file 清单 → latest.json。
//
// 退出码:0 全绿;2 有降级;1 硬失败(任一上传失败)。
//
// 用法:
//   node scripts/qiniu-desktop-release.mjs \
//     --version 0.1.0 --mac-file dist/HunterMate-0.1.0-arm64.dmg \
//     --win-file "dist/HunterMate Setup 0.1.0.exe" \
//     --bucket hiredchina-npm-mirror --key-prefix packages/huntermate-desktop-releases \
//     --keep 5 --base-url https://npm.hiredchina.com \
//     --mac-sha256 <hex> --win-sha256 <hex> [--notes "…"]
//
// 环境变量(工厂仓 GitHub Secrets):QINIU_ACCESS_KEY / QINIU_SECRET_KEY
// FID-121 教训:runner→七牛上传域间歇被封,走 curl + up 主机 fallback 链。
import { createHmac } from 'node:crypto';
import { remoteContentLength } from './qiniu-object-size.mjs';
import { isImmutableVersionKey, shouldSkipExistingUpload } from './qiniu-desktop-upload-policy.mjs';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function arg(name, dflt) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : dflt;
}
function argsAll(name) {
  const out = [];
  for (let i = 2; i < process.argv.length - 1; i++) {
    if (process.argv[i] === `--${name}`) out.push(process.argv[i + 1]);
  }
  return out;
}

const VERSION = arg('version', '');
const MAC_FILE = arg('mac-file', '');
const MAC_X64_FILE = arg('mac-x64-file', '');
const WIN_FILE = arg('win-file', '');
const MAC_SHA = arg('mac-sha256', '');
const MAC_X64_SHA = arg('mac-x64-sha256', '');
const WIN_SHA = arg('win-sha256', '');
const NOTES = arg('notes', '');
const EXTRA_FILES = argsAll('extra-file');
const ROOT_FILES = argsAll('root-file');
const BUCKET = arg('bucket', 'hiredchina-npm-mirror');
const KEY_PREFIX = arg('key-prefix', 'packages/huntermate-desktop-releases').replace(/\/+$/, '');
const KEEP = Math.max(1, parseInt(arg('keep', '5'), 10) || 5);
const BASE_URL = arg('base-url', 'https://npm.hiredchina.com').replace(/\/+$/, '');
const UPLOAD_HOSTS = ['up-z2.qiniup.com', 'up-z0.qiniup.com', 'up.qiniup.com'];

const AK = process.env.QINIU_ACCESS_KEY || '';
const SK = process.env.QINIU_SECRET_KEY || '';
// 参数/密钥校验在 main() 里做(import 本模块做单测时不应 process.exit)

// qiniu token 编码:**保留 padding**(2026-11-03 实证修正)。旧实现去 padding,form/mkblk
// 在 policy JSON 长度 mod 3 != 0 时一律 401 bad token(v0.2.0 四轮发布全灭根因;
// v0.1.5 纯属 policy 长度碰巧 mod 3 == 0)。对方 AI 的 verify_qiniu.py(带 padding)与
// 本仓 qiniu-release-mirror/hmh/hmweb 三脚本(均带 padding)全部实证可通。
// v2 分片 init 历史上"留 = 即 400"的说法与本次实证冲突,且该 bucket v2 init 本就恒 401,
// 统一带 padding;若未来 v2 可用且报 illegal base64,再为 init 单独剥离。
const b64u = (buf) => Buffer.from(buf).toString('base64').replace(/\//g, '_').replace(/\+/g, '-');
const hmac = (data) => createHmac('sha1', SK).update(data).digest();

function qboxSign(method, pathAndQuery, host, headers = {}, body = '') {
  let s = `${method.toUpperCase()} ${pathAndQuery}\nHost: ${host}\n`;
  const ct = headers['content-type'];
  if (ct) s += `Content-Type: ${ct}\n`;
  s += '\n';
  if (body && ct) s += body;
  return `QBox ${AK}:${b64u(hmac(s))}`;
}

function uploadToken(key) {
  const policy = JSON.stringify({ scope: `${BUCKET}:${key}`, deadline: Math.floor(Date.now() / 1000) + 3600, insertOnly: 0 });
  const encoded = b64u(policy);
  return `${AK}:${b64u(hmac(encoded))}:${encoded}`;
}

// FID-137 续:封禁窗口内握手可通但单连接被节流到 <0.35MB/s,314MB dmg 单次 POST 永无可能在
// 900s 内跑完(v0.1.5 实证:窗口开放期连探 3h 无一次成功)。改七牛分片上传 v2:
// initParts → 每片独立 PUT(失败按主机轮换,吃满抖动窗口)→ completeParts;
// 单片的重试粒度把"整文件一次押注"拆成几十次小押注,任一片超时不再拖死整文件。
const PART_SIZE = 8 * 1024 * 1024;
const PART_MAX_TIME = '300';
const PART_TIMEOUT = 330_000;

function upCurl(host, args, opts = {}) {
  const tmp = path.join(os.tmpdir(), `qiniu-res-${process.pid}-${Math.random().toString(36).slice(2, 8)}`);
  const maxTime = opts.maxTime || PART_MAX_TIME;
  const hardTimeout = opts.timeout || PART_TIMEOUT;
  try {
    // 诊断优先:失败必须看到 HTTP 状态码+响应体(-f 会吞掉 4xx body,故用 -w 取码)
    const code = execFileSync('curl', ['-sS', '--max-time', maxTime, '-o', tmp, '-w', '%{http_code}', ...args], {
      encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'], timeout: hardTimeout,
    }).trim();
    const body = fs.readFileSync(tmp, 'utf8');
    if (!code.startsWith('2')) throw new Error(`HTTP ${code}: ${body.slice(0, 300) || '<空>'}`);
    return body;
  } finally { fs.rmSync(tmp, { force: true }); }
}

async function withRetry(label, fn, attempts = 5) {
  let last = null;
  for (let i = 1; i <= attempts; i++) {
    try { return await fn(); } catch (err) {
      last = err;
      console.log(`⚠ ${label} 第 ${i}/${attempts} 次失败: ${err.message}`);
      if (i < attempts) await new Promise((r) => setTimeout(r, 2000 * i));
    }
  }
  throw last;
}

/** 单连接 form 上传(保底路径):v0.1.4/0.1.5 实证可用的最后手段;FID-137 节流下靠
 *  长超时 + 跨主机轮询赌快窗,慢但必达。maxTime 2400s(40min):单连接 650MB 在窗口期
 *  ~2MB/s 只需 ~6min,40min 是灾备水位;原 5400s 与 v1/v2 预算叠加单轮次近 3h,
 *  5 次重试远超 job 6h 硬杀(v0.3.2 二轮实证)。 */
async function uploadFileMonolithic(key, filePath) {
  let last = null;
  for (const host of UPLOAD_HOSTS) {
    try {
      return await withRetry(`upload ${key}@${host}`, async () => {
        const out = upCurl(host, [
          '-X', 'POST', `https://${host}`,
          '-F', `token=${uploadToken(key)}`,
          '-F', `key=${key}`,
          '-F', `file=@${filePath}`,
        ], { maxTime: '2400', timeout: 2_460_000 }).trim();
        return JSON.parse(out);
      }, 2);
    } catch (e) { last = e; console.log(`✗ ${host} 上传失败: ${e.message}`); }
  }
  throw last;
}

/** v1 分块上传(mkblk/mkfile):与 form 上传同套 UpToken 认证(FID-137 实证 form 认证
 *  可用,而分片 v2 init 对该 bucket 恒 401 原因未查明)——绕开 v2 认证坑,兼得
 *  分块重试粒度。块 4MB(mkblk 单 POST 上限),多连接并行(节流按单连接计,
 *  QINIU_BLOCK_CONCURRENCY 默认 6,聚合 ~2MB/s 时 650MB ≈ 6min),块 ctx 全部落齐后
 *  mkfile 一次组装。任一 4MB 块失败只重传该块,不拖死整文件。 */
const BLOCK_SIZE = 4 * 1024 * 1024;
// 并发 6→12(2026-11-07 实证调整):七牛节流按单连接计,连接数=聚合带宽的线性杠杆;
// v0.3.2 二轮 6 并发在窗口期实测 ~1.5-2MB/s,12 并发目标翻倍。可用 QINIU_BLOCK_CONCURRENCY 覆盖。
const BLOCK_CONCURRENCY = Math.max(1, parseInt(process.env.QINIU_BLOCK_CONCURRENCY || '12', 10) || 12);
const BLOCK_PART_MAX_TIME = '300';
const BLOCK_PART_TIMEOUT = 330_000;

async function uploadFileV1Blocks(key, filePath) {
  const size = fs.statSync(filePath).size;
  const totalBlocks = Math.max(1, Math.ceil(size / BLOCK_SIZE));
  const ctxs = new Array(totalBlocks).fill(null);
  const fd = fs.openSync(filePath, 'r');
  const b64Key = b64u(Buffer.from(key, 'utf8'));
  // 无进展兜底:整路径 40min 预算(650MB@6 并发聚合 ~2MB/s ≈ 6min,40min=容灾水位),
  // 超时抛错移交 fallback,避免 v0.3.2 实证的单路径 6h 磨死整 job(平台 6h 硬杀)
  const pathDeadline = Date.now() + 40 * 60 * 1000;
  try {
    for (let round = 1; round <= 3 && ctxs.some((c) => !c); round++) {
      let progressed = false;
      for (const host of UPLOAD_HOSTS) {
        try {
          let next = 0;
          const worker = async () => {
            for (;;) {
              if (Date.now() > pathDeadline) throw new Error('v1 分块 40min 预算耗尽');
              const idx = next++;
              if (idx >= totalBlocks) return;
              if (ctxs[idx]) continue;
              const off = idx * BLOCK_SIZE;
              const len = Math.min(BLOCK_SIZE, size - off);
              const buf = Buffer.alloc(len);
              fs.readSync(fd, buf, 0, len, off);
              const tmp = path.join(os.tmpdir(), `qiniu-blk-${process.pid}-${idx}`);
              fs.writeFileSync(tmp, buf);
              try {
                // token 每块现签:v0.3.2 实证整上传共用 1h token,超时后全部 401 死循环
                const out = upCurl(host, [
                  '-X', 'POST', `https://${host}/mkblk/${len}`,
                  '-H', `Authorization: UpToken ${uploadToken(key)}`,
                  '-H', 'Content-Type: application/octet-stream',
                  '--data-binary', `@${tmp}`,
                ], { maxTime: BLOCK_PART_MAX_TIME, timeout: BLOCK_PART_TIMEOUT });
                ctxs[idx] = JSON.parse(out).ctx;
                progressed = true;
                if ((idx + 1) % 10 === 0 || idx + 1 === totalBlocks) console.log(`✓ blk ${idx + 1}/${totalBlocks}`);
              } catch (e) {
                console.log(`⚠ blk ${idx + 1}/${totalBlocks}@${host}: ${e.message}`);
              } finally { fs.rmSync(tmp, { force: true }); }
            }
          };
          await Promise.all(Array.from({ length: Math.min(BLOCK_CONCURRENCY, totalBlocks) }, worker));
          if (ctxs.every(Boolean)) {
            const done = upCurl(host, [
              '-X', 'POST', `https://${host}/mkfile/${size}/key/${b64Key}`,
              '-H', `Authorization: UpToken ${uploadToken(key)}`,
              '-H', 'Content-Type: text/plain',
              '--data-binary', ctxs.join(','),
            ], { maxTime: '120', timeout: 130_000 });
            return JSON.parse(done);
          }
        } catch (e) { console.log(`⚠ ${host} v1 round ${round}: ${e.message}`); }
        if (ctxs.every(Boolean)) break;
      }
      if (!progressed) console.log(`⚠ v1 round ${round} 无进展,退避后重试`);
      if (round < 3) await new Promise((r) => setTimeout(r, Math.min(60_000, 5000 * round)));
    }
    throw new Error(`v1 分块 3 轮仍未完成(${ctxs.filter(Boolean).length}/${totalBlocks} 块)`);
  } finally { fs.closeSync(fd); }
}

/** 断点续跑判据:管理接口 stat 优先;stat 401(本机 IAM 无 list/stat 权限实证)
 *  回落到公开 CDN HEAD。版本 key 不可变,同尺寸即视为同一产物(与 stat 判据一致)。 */
function remoteObjectSize(key) {
  try {
    const st = qboxStat(key);
    if (typeof st.fsize === 'number') return st.fsize;
  } catch { /* 不存在或无管理权限 */ }
  return remoteContentLength(`${BASE_URL}/${key}`);
}

/** 默认上传链: v1 并发块 → v2 分片 → 单连接 form。
 *  路径优先级(2026-11-07 v0.3.2 实证重排):v1 并发块(12 连接聚合,窗口期 ~2MB/s+,650MB≈数min)
 *  → v2 分片(单连接顺序,节流下会磨死,仅作兜底)→ 单连接 form(保底)。
 *  原顺序 v2 优先:v2 顺序片 5min/片 × 100 片 + 共用 1h token 过期 401 死循环,
 *  publish job 6h 硬杀(v0.3.2 首轮发布灭因)。 */
async function uploadWithFallbacks(key, filePath) {
  try {
    return await uploadFileV1Blocks(key, filePath);
  } catch (e) {
    console.log(`⚠ v1 分块不可用(${e.message}),改分片 v2`);
  }
  try {
    return await uploadFileMultipart(key, filePath);
  } catch (e) {
    console.log(`⚠ 分片 v2 不可用(${e.message}),回退单连接 form 上传(慢但保底)`);
    return uploadFileMonolithic(key, filePath);
  }
}

/** 上传一个对象。
 *  断点续跑(v0.3.2 二轮实证)只对 `v<version>/` 下不可变 key 生效:stat(401 回落 CDN HEAD)
 *  报同尺寸即跳过。根目录可变清单(latest.yml / latest-mac.yml / appcast-*.xml / latest.json)
 *  **禁止按大小跳过**——2026-12-18 hmd 0.3.39 事故:新清单与旧版等长(397/934B)被误跳过,
 *  electron-updater 停在 0.3.38。可变清单无条件覆盖上传(uploadToken 的 insertOnly:0 允许覆盖)。
 *  opts(便于单测注入):keyPrefix / forceOverwrite / probeRemoteSize / uploadImpl / log。 */
export async function uploadFile(key, filePath, opts = {}) {
  const {
    keyPrefix = KEY_PREFIX,
    forceOverwrite = false,
    probeRemoteSize = remoteObjectSize,
    uploadImpl = uploadWithFallbacks,
    log = (m) => console.log(m),
  } = opts;
  if (forceOverwrite || !isImmutableVersionKey(key, keyPrefix)) {
    log(forceOverwrite
      ? `↻ ${key} 强制覆盖上传(不按大小跳过)`
      : `↻ ${key} 可变清单(非 v<ver>/ 路径),无条件覆盖上传(不按大小跳过)`);
  } else {
    const localSize = fs.statSync(filePath).size;
    const remoteSize = probeRemoteSize(key);
    if (shouldSkipExistingUpload({ key, keyPrefix, localSize, remoteSize, forceOverwrite })) {
      log(`⏭ ${key} 已存在(尺寸一致 ${remoteSize}),跳过上传`);
      return { skipped: true };
    }
  }
  return uploadImpl(key, filePath);
}

async function uploadFileMultipart(key, filePath) {
  const MULTI_PART_ROUNDS = 2;
  const size = fs.statSync(filePath).size;
  // 对象名编码两种候选(qiniu 文档/SDK 版本间不一致,社区实证并存):
  //   A) encodeURIComponent   B) URLSafeBase64(key)
  // 每轮按序试,任一 init 成功即锁定;一次运行内自适应收敛。
  const encCandidates = [
    encodeURIComponent(key),
    b64u(Buffer.from(key, 'utf8')),
  ];
  let encIdx = 0;
  const totalParts = Math.max(1, Math.ceil(size / PART_SIZE));
  const etags = new Array(totalParts).fill(null);
  let uploadId = null;
  const fd = fs.openSync(filePath, 'r');
  // 同 v1:40min 路径预算,防单路径磨死整 job(v0.3.2 实证)
  const pathDeadline = Date.now() + 40 * 60 * 1000;
  try {
    // 多轮×多主机:同一 uploadId 跨主机续传(片已落服务器的跳过),吃满封禁抖动窗口
    for (let round = 1; round <= MULTI_PART_ROUNDS; round++) {
      let progressed = false;
      for (const host of UPLOAD_HOSTS) {
        // 编码锁定(uploadId 已建)→ 只用锁定值;未锁定 → 逐候选试 init
        const eiList = uploadId ? [encIdx] : encCandidates.map((_, i) => i);
        for (const ei of eiList) {
          const encKey = encCandidates[ei];
          const base = `https://${host}/buckets/${BUCKET}/objects/${encKey}/uploads`;
          try {
            if (!uploadId) {
              // token 每次调用现签:共用 1h token 超时后全部 401 死循环(v0.3.2 实证)
              uploadId = JSON.parse(upCurl(host, ['-X', 'POST', base, '-H', `Authorization: UpToken ${uploadToken(key)}`])).uploadId;
              encIdx = ei;
              console.log(`✓ init uploadId=${uploadId.slice(0, 12)}…(${totalParts} 片, 编码=${ei === 0 ? 'urlenc' : 'b64'})`);
            }
            for (let part = 1; part <= totalParts; part++) {
              if (Date.now() > pathDeadline) throw new Error('v2 分片 40min 预算耗尽');
              if (etags[part - 1]) continue;
              const buf = Buffer.alloc(Math.min(PART_SIZE, size - (part - 1) * PART_SIZE));
              fs.readSync(fd, buf, 0, buf.length, (part - 1) * PART_SIZE);
              const tmp = path.join(os.tmpdir(), `qiniu-part-${process.pid}-${part}`);
              fs.writeFileSync(tmp, buf);
              try {
                // 单片 3 次重试,每次现签 token;节流窗口下单片超时是常态,不再等整轮
                let etag = null;
                for (let attempt = 1; attempt <= 3 && !etag; attempt++) {
                  try {
                    etag = JSON.parse(upCurl(host, [
                      '-X', 'PUT', `${base}/${uploadId}/${part}`,
                      '-H', `Authorization: UpToken ${uploadToken(key)}`,
                      '-H', 'Content-Type: application/octet-stream',
                      '--data-binary', `@${tmp}`,
                    ])).etag;
                  } catch (e) {
                    console.log(`⚠ part ${part}/${totalParts}@${host} 第${attempt}/3 次: ${e.message}`);
                  }
                }
                if (!etag) throw new Error(`part ${part} 3 次重试均失败`);
                etags[part - 1] = etag;
                progressed = true;
                if (part % 5 === 0 || part === totalParts) console.log(`✓ part ${part}/${totalParts}`);
              } catch (e) {
                console.log(`⚠ part ${part}/${totalParts}@${host}: ${e.message}`);
              } finally { fs.rmSync(tmp, { force: true }); }
            }
          if (etags.every(Boolean)) {
            const body = JSON.stringify({ parts: etags.map((etag, i) => ({ partNumber: i + 1, etag })) });
            const done = upCurl(host, [
              '-X', 'POST', `${base}/${uploadId}/complete`,
              '-H', `Authorization: UpToken ${uploadToken(key)}`,
              '-H', 'Content-Type: application/json',
              '--data', body,
            ]);
            return JSON.parse(done);
          }
        } catch (e) { console.log(`⚠ ${host} round ${round}: ${e.message}`); }
        }
      }
      if (!progressed) console.log(`⚠ round ${round} 无进展,退避后重试`);
      if (round < MULTI_PART_ROUNDS) await new Promise((r) => setTimeout(r, Math.min(60_000, 5000 * round)));
    }
    throw new Error(`分片上传 ${MULTI_PART_ROUNDS} 轮仍未完成(${etags.filter(Boolean).length}/${totalParts} 片)`);
  } finally { fs.closeSync(fd); }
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

/** QBox 管理接口:查对象元数据(断点续跑跳过判据);不存在时抛错(调用方按缺失处理) */
function qboxStat(key) {
  const encoded = b64u(Buffer.from(`${BUCKET}:${key}`, 'utf8'));
  const pathAndQuery = `/stat/${encoded}`;
  const auth = qboxSign('GET', pathAndQuery, 'rs.qiniu.com');
  const out = execFileSync('curl', ['-fsS', '--max-time', '30', `https://rs.qiniu.com${pathAndQuery}`,
    '-H', `Authorization: ${auth}`], { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] });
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
  const pa = a.split('.').map((x) => parseInt(x, 10) || 0);
  const pb = b.split('.').map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pb[i] || 0) - (pa[i] || 0);
    if (d) return d;
  }
  return 0;
}

// ---------- main ----------
async function main() {
  if (!AK || !SK) { console.error('✗ QINIU_ACCESS_KEY/QINIU_SECRET_KEY 未设置'); process.exit(1); }
  if (!VERSION) { console.error('✗ --version 必填'); process.exit(1); }
  if (!MAC_FILE && !WIN_FILE) { console.error('✗ --mac-file/--win-file 至少其一'); process.exit(1); }
  const publishedAt = new Date().toISOString();
  const versionDir = `v${VERSION}`;
  const assets = {};

  const uploads = [];
  if (MAC_FILE) {
    if (!fs.existsSync(MAC_FILE)) { console.error(`✗ mac 安装包不存在: ${MAC_FILE}`); process.exit(1); }
    uploads.push(['mac', MAC_FILE, path.basename(MAC_FILE), MAC_SHA]);
  }
  if (MAC_X64_FILE) {
    if (!fs.existsSync(MAC_X64_FILE)) { console.error(`✗ mac x64 安装包不存在: ${MAC_X64_FILE}`); process.exit(1); }
    uploads.push(['macX64', MAC_X64_FILE, path.basename(MAC_X64_FILE), MAC_X64_SHA]);
  }
  if (WIN_FILE) {
    if (!fs.existsSync(WIN_FILE)) { console.error(`✗ win 安装包不存在: ${WIN_FILE}`); process.exit(1); }
    uploads.push(['win', WIN_FILE, path.basename(WIN_FILE), WIN_SHA]);
  }

  for (const [kind, file, name, sha] of uploads) {
    const key = `${KEY_PREFIX}/${versionDir}/${name}`;
    const res = await withRetry(`upload ${key}`, () => uploadFile(key, file));
    assets[kind] = {
      url: `${BASE_URL}/${key}`,
      sha256: sha,
      size: fs.statSync(file).size,
    };
    console.log(res?.skipped
      ? `⏭ 跳过 ${key}(远端同尺寸,断点续跑)`
      : `✓ 上传 ${key}(${assets[kind].size} 字节)`);
  }

  // 自动更新载体(zip/blockmap):进 v<version>/,不参与 latest.json 资产形状
  for (const file of EXTRA_FILES) {
    if (!fs.existsSync(file)) { console.error(`✗ extra-file 不存在: ${file}`); process.exit(1); }
    const key = `${KEY_PREFIX}/${versionDir}/${path.basename(file)}`;
    const res = await withRetry(`upload ${key}`, () => uploadFile(key, file));
    console.log(res?.skipped
      ? `⏭ 跳过 ${key}(远端同尺寸,断点续跑)`
      : `✓ 上传 ${key}(${fs.statSync(file).size} 字节)`);
  }

  // 自动更新清单(latest.yml/latest-mac.yml):落 key-prefix 根,最后于所有二进制。
  // 可变清单无条件覆盖上传(uploadFile 内部禁止 size-skip);若仍返回 skipped 视为策略被破坏,硬失败。
  for (const file of ROOT_FILES) {
    if (!fs.existsSync(file)) { console.error(`✗ root-file 不存在: ${file}`); process.exit(1); }
    const key = `${KEY_PREFIX}/${path.basename(file)}`;
    const res = await withRetry(`upload ${key}`, () => uploadFile(key, file));
    if (res?.skipped) throw new Error(`根目录可变清单 ${key} 被跳过上传(违反禁止 size-skip 策略)`);
    console.log(`✓ 覆盖上传 ${key}(${fs.statSync(file).size} 字节)`);
  }

  const latest = { version: VERSION, publishedAt, notes: NOTES || undefined, assets };
  const latestKey = `${KEY_PREFIX}/latest.json`;
  const tmp = path.join(os.tmpdir(), `hmd-latest-${Date.now()}.json`);
  fs.writeFileSync(tmp, JSON.stringify(latest, null, 2));
  const latestRes = await withRetry(`upload ${latestKey}`, () => uploadFile(latestKey, tmp));
  if (latestRes?.skipped) throw new Error(`根目录可变清单 ${latestKey} 被跳过上传(违反禁止 size-skip 策略)`);
  console.log(`✓ 覆盖上传 ${latestKey}(${fs.statSync(tmp).size} 字节)`);

  // 清理旧版本目录(best-effort:AK/SK 无管理权限时 401 降级 exit 2)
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

  try { fusionRefresh([latestKey, ...ROOT_FILES.map((f) => `${KEY_PREFIX}/${path.basename(f)}`)]); console.log('✓ CDN 刷新 latest.json + 更新清单'); }
  catch (e) { console.log(`⚠ fusion 刷新失败: ${e.message}`); degraded = true; }

  console.log(`✓ desktop release ${VERSION} 发布完成(${Object.keys(assets).join('+') || '无产物'})`);
  process.exit(degraded ? 2 : 0);
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
}

if (isMainModule()) {
  main().catch((e) => { console.error(`✗ 发布硬失败: ${e.message}`); process.exit(1); });
}
