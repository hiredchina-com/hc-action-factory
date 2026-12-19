#!/usr/bin/env node
// local-desktop-publish.mjs — HunterMate 桌面版本机直传发布(2026-11-15 定案)
//
// 背景:工厂 handoff 腿(jp 服务器 ssh 编排,分段拉 GitHub 工件)自 2026-11-14 起
// 稳定死亡——8 分段全部恰死于 13056 字节,3 试 3 败必现,根因未定位且 ssh 调试
// 未获授权。v0.3.11 走本机直传全链实战成功(8 分钟发完 1.7GB,读回全绿)。
// 用户裁定(2026-11-15):发布链改本地,本脚本把当日手工 SOP 固化成可重复工具,
// 工厂砍 handoff 腿;后续任何 green build 不会再因 jp→GitHub 拉取死亡而搁浅。
//
// 链路(与 qiniu-desktop-release.mjs 串接):
//   ①gh api 解析 run 的 5 个工件(arm64 dmg+zip+blockmap / x64 dmg+zip+blockmap /
//     win exe+blockmap / appcast-arm64 / appcast-x64)
//   ②curl -sI 取 archive_download_url 的重定向签名 URL(只用一次,见坑③)
//   ③三主工件并行 curl 整拉(~2.3MB/s 聚合);解压
//   ④实算 sha256/sha512-b64/size/blockMapSize,按线上 live 形状生成
//     latest.yml / latest-mac.yml(electron-updater 清单,根目录)
//   ⑤调 qiniu-desktop-release.mjs 一把梭(顺序铁律在其内部:主包→载体→清单→latest.json)
//   ⑥效应端读回(hard-rule 32):CDN latest.json + dev-ops API 双版本一致 +
//     5 个更新 feed(latest.json/latest.yml/latest-mac.yml/appcast-arm64/x64)版本、
//     清单 url/size/sha512、appcast EdDSA + 普通 GET(无 ?ts=)边缘缓存校验 +
//     二进制读回校验(优先首 4MB Range 逐字节;CDN 冷资源忽略 Range 返回 200
//     整包时先用 Content-MD5 做整包比对,再退整包 sha256,见
//     local-desktop-publish-integrity.mjs)
//   ⑦幂等早退(2026-12-05 hmd 0.3.38 事故):CDN latest.json 版本已等于/新于本
//     run 版本、资产 HEAD 一致且 5 个 feed 版本均为本版本时直接标记 handled,
//     不再下载/上传;watch 重试不再重烧 ~3GB
//
// 用法:
//   node scripts/local-desktop-publish.mjs --run <run-id> [--notes "…"] [--dry-run]
//   node scripts/local-desktop-publish.mjs --watch          # 常驻:自动发布新 green build
//
// 环境:gh CLI 已登录(拉工件签名 URL);QINIU_ACCESS_KEY/QINIU_SECRET_KEY 来自
// 环境变量或工厂仓 .env.local(0600,不进 git)。watch 模式建议 launchd 常驻:
//   scripts/hmd-local-publish-watch.plist(本目录) → ~/Library/LaunchAgents + launchctl load
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sh } from './local-desktop-publish-command.mjs';
import { createGithubJson } from './local-desktop-publish-github.mjs';
import { hashFile, verifyRemoteBinary, remoteObjectSize } from './local-desktop-publish-integrity.mjs';
import { decideIdempotentExit } from './local-desktop-publish-idempotency.mjs';
import { classifyRunJobs } from './local-desktop-publish-watch.mjs';
import { checkFeedVersions, verifyReleaseFeeds } from './local-desktop-publish-readback.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const FACTORY_ROOT = path.resolve(SCRIPT_DIR, '..');
const REPO = 'hiredchina-com/hc-action-factory';
const CDN_BASE = 'https://npm.hiredchina.com';
const KEY_PREFIX = 'packages/huntermate-desktop-releases';
const DEVOPS_API = 'https://dev-ops.hiredchina.com/api/desktop-releases/latest';
const WATCH_STATE = path.join(os.homedir(), '.config/hc-hw/hmd-local-publish/state.json');
const WATCH_INTERVAL_S = 120;

function arg(name, dflt) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : dflt;
}
const RUN_ID = arg('run', '');
const NOTES = arg('notes', '');
const DRY_RUN = process.argv.includes('--dry-run');
const FORCE = process.argv.includes('--force');
const WATCH = process.argv.includes('--watch');

// ── 钥匙:环境变量优先,回落工厂 .env.local(0600 本机配置,不回显)──────────
function loadKeys() {
  if (!process.env.QINIU_ACCESS_KEY || !process.env.QINIU_SECRET_KEY) {
    const envLocal = path.join(FACTORY_ROOT, '.env.local');
    if (fs.existsSync(envLocal)) {
      for (const line of fs.readFileSync(envLocal, 'utf8').split('\n')) {
        const m = line.match(/^([A-Z_]+)=(.*)$/);
        if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
      }
    }
  }
  if (!process.env.QINIU_ACCESS_KEY || !process.env.QINIU_SECRET_KEY) {
    die('缺 QINIU_ACCESS_KEY/QINIU_SECRET_KEY:export 注入或放工厂仓 .env.local(0600)');
  }
}

function log(msg) { console.log(`[hmd-local-publish] ${msg}`); }
function die(msg) { console.error(`✗ [hmd-local-publish] ${msg}`); process.exit(1); }
function cdnFetchText(url) {
  return sh('curl', ['-fsS', '--max-time', '30', url]);
}
const CHILD_TIMEOUT_MS = 60 * 1000;
let cachedGithubToken = null;
function githubToken(trace = 'gh auth token bootstrap') {
  if (cachedGithubToken) return cachedGithubToken;
  const token = sh('gh', ['auth', 'token'], { trace }).trim();
  if (!token) throw new Error(`${trace} 失败(empty token)`);
  cachedGithubToken = token;
  return cachedGithubToken;
}
const ghJson = createGithubJson({
  repo: REPO,
  tokenProvider: () => githubToken(),
});
function sha256Hex(file) { return hashFile('sha256', file).digest('hex'); }
function sha512B64(file) { return hashFile('sha512', file).digest('base64'); }

// ── 工件下载(坑:签名 URL 每解析一次=一个新 zip 代际,但跨代际字节实测确定;
//    仍遵守「单次下载只解析一次」纪律。curl 直拉可见可控,gh run download 假死)──
function resolveSignedUrl(artifactId, { phase, segment, attempt }) {
  const traceParts = ['gh auth token', `artifact=${artifactId}`, `phase=${phase}`];
  if (segment !== undefined) traceParts.push(`segment=${segment}`);
  if (attempt !== undefined) traceParts.push(`attempt=${attempt}`);
  const token = githubToken(traceParts.join(' '));
  let head;
  for (let headAttempt = 1; headAttempt <= 3; headAttempt += 1) {
    try {
      head = sh('curl', [
        '-sS', '-I', '-H', `Authorization: Bearer ${token}`,
        `https://api.github.com/repos/${REPO}/actions/artifacts/${artifactId}/zip`,
      ], {
        trace: `curl HEAD ${traceParts.slice(1).join(' ')} headAttempt=${headAttempt}`,
      });
      break;
    } catch (error) {
      if (headAttempt === 3) throw error;
    }
  }
  const loc = head.split('\n').find((l) => l.toLowerCase().startsWith('location:'));
  if (!loc) die(`工件 ${artifactId} 未返回重定向(gh token 失效?)`);
  return loc.slice(loc.indexOf(':') + 1).trim();
}

function zipIntact(file) {
  try { execFileSync('unzip', ['-tqq', file], { stdio: 'ignore' }); return true; } catch { return false; }
}
// 单连接 ~0.1MB/s(2026-11-15 晚高峰实测),整文件并行也只 0.3MB/s 聚合;
// 必须分段:SEGMENTS 段 ×N 文件并发。每段独立重试,URL 老化(>480s,SAS ~605s
// 过期见 v0.3.6 定案)或段失败即重解析。段文件攒齐后拼装机。
const SEGMENTS = 16;

function curlRange(url, start, end, dest) {
  return new Promise((resolve, reject) => {
    const p = spawn('curl', ['-fsS', '--max-time', '1800', '-r', `${start}-${end}`, '-o', dest, url],
      { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    p.stderr.on('data', (d) => { err += d; });
    p.on('close', (code) => (code === 0 ? resolve() : reject(new Error(err.split('\n')[0] || `curl exit ${code}`))));
  });
}

async function downloadSegmented(art, signedUrl, destZip, segmentsDir) {
  const total = art.size_in_bytes;
  const bounds = [];
  const step = Math.ceil(total / SEGMENTS);
  for (let i = 0; i < SEGMENTS; i += 1) {
    const start = i * step;
    const end = Math.min(start + step, total) - 1;
    if (start > end) break;
    bounds.push([i, start, end]);
  }
  let url = signedUrl;
  let urlAt = Date.now();
  await Promise.all(bounds.map(async ([i, start, end]) => {
    const part = path.join(segmentsDir, `seg-${i}`);
    const want = end - start + 1;
    for (let attempt = 0; ; attempt += 1) {
      const have = fs.existsSync(part) ? fs.statSync(part).size : 0;
      if (have > want) { fs.rmSync(part); continue; }
      if (have === want) return; // 该段已齐
      if (Date.now() - urlAt > 480_000 || attempt > 0) {
        url = resolveSignedUrl(art.id, { phase: 'retry', segment: i, attempt }); // SAS 老化/段失败 → 重解析(代际字节确定,可续)
        urlAt = Date.now();
      }
      const s = start + have;
      try {
        await curlRange(url, s, end, have ? `${part}.inc` : part);
        if (have) {
          fs.appendFileSync(part, fs.readFileSync(`${part}.inc`));
          fs.rmSync(`${part}.inc`);
        }
        if (fs.statSync(part).size === want) return;
      } catch (e) {
        if (have && fs.existsSync(`${part}.inc`)) {
          fs.appendFileSync(part, fs.readFileSync(`${part}.inc`));
          fs.rmSync(`${part}.inc`);
        }
        if (attempt >= 12) throw new Error(`段 ${i} 重试 13 次仍失败:${e.message}`);
      }
    }
  }));
  // 拼装机
  const fd = fs.openSync(destZip, 'w');
  try {
    for (const [i] of bounds) fs.writeSync(fd, fs.readFileSync(path.join(segmentsDir, `seg-${i}`)));
  } finally { fs.closeSync(fd); }
  fs.rmSync(segmentsDir, { recursive: true, force: true });
  if (fs.statSync(destZip).size !== total) die(`${art.name} 拼装后大小不符:${fs.statSync(destZip).size} ≠ ${total}`);
}

// 小工件(appcast ~1KB)不值得开 16 段并发;直拉一次并做 zip/大小校验。
// 大工件(1GB)仍走分段并发断点续传。
const SMALL_ARTIFACT_BYTES = 8 * 1024 * 1024;

function downloadSmallArtifact(art, destZip) {
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const url = resolveSignedUrl(art.id, { phase: 'small', attempt });
      sh('curl', ['-fsS', '--max-time', '300', '-o', destZip, url], {
        timeout: 120 * 1000,
        trace: `curl artifact ${art.name} small attempt=${attempt}`,
      });
      const size = fs.existsSync(destZip) ? fs.statSync(destZip).size : -1;
      if (size === art.size_in_bytes && zipIntact(destZip)) return;
      fs.rmSync(destZip, { force: true });
      throw new Error(`下载后校验不符(size=${size} 期望=${art.size_in_bytes})`);
    } catch (error) {
      fs.rmSync(destZip, { force: true });
      if (attempt === 3) throw error;
    }
  }
}

function downloadArtifact(art, destZip) {
  // 断点续传陷阱:存在≠完整(上次被杀留下半截)。unzip -t 验不过就删了重下。
  if (fs.existsSync(destZip) && fs.statSync(destZip).size > 0 && zipIntact(destZip)) {
    log(`  已存在且完整,跳过下载:${path.basename(destZip)}`);
    return Promise.resolve();
  }
  if (fs.existsSync(destZip)) {
    log(`  存在但 zip 不完整(上次中断),删了重下:${path.basename(destZip)}`);
    fs.rmSync(destZip);
  }
  if (art.size_in_bytes <= SMALL_ARTIFACT_BYTES) {
    downloadSmallArtifact(art, destZip);
    log(`  ✓ ${art.name} ${art.size_in_bytes} 字节(小工件直拉)`);
    return Promise.resolve();
  }
  const segmentsDir = `${destZip}.segs`;
  fs.rmSync(segmentsDir, { recursive: true, force: true });
  fs.mkdirSync(segmentsDir, { recursive: true });
  const t0 = Date.now();
  log(`  开始下载 ${art.name} (${(art.size_in_bytes / 1048576).toFixed(0)}MB,${SEGMENTS} 段并行)→ ${path.basename(destZip)}`);
  const signedUrl = resolveSignedUrl(art.id, { phase: 'initial' });
  return downloadSegmented(art, signedUrl, destZip, segmentsDir).then(() => {
    const mb = fs.statSync(destZip).size / 1048576;
    log(`  ✓ ${art.name} ${mb.toFixed(0)}MB in ${((Date.now() - t0) / 1000).toFixed(0)}s (${(mb / ((Date.now() - t0) / 1000)).toFixed(1)}MB/s)`);
  });
}

// ── 清单生成(形状 = 线上 live 0.3.11 实证版,electron-updater generic provider)──
function yamlFileEntry(u, sha, size, blockMapSize) {
  const lines = [`  - url: ${u}`, `    sha512: '${sha}'`, `    size: ${size}`];
  if (blockMapSize != null) lines.push(`    blockMapSize: ${blockMapSize}`);
  return lines.join('\n');
}
function writeManifests(wd, v, files) {
  // latest-mac.yml:files = arm64 zip → x64 zip → arm64 dmg → x64 dmg(与 live 一致)
  const mac = files;
  const macYml = [
    `version: ${v}`,
    'files:',
    yamlFileEntry(`v${v}/${mac.arm64Zip.name}`, mac.arm64Zip.sha512, mac.arm64Zip.size, mac.arm64Zip.blockMapSize),
    yamlFileEntry(`v${v}/${mac.x64Zip.name}`, mac.x64Zip.sha512, mac.x64Zip.size, mac.x64Zip.blockMapSize),
    yamlFileEntry(`v${v}/${mac.arm64Dmg.name}`, mac.arm64Dmg.sha512, mac.arm64Dmg.size),
    yamlFileEntry(`v${v}/${mac.x64Dmg.name}`, mac.x64Dmg.sha512, mac.x64Dmg.size),
    `path: v${v}/${mac.arm64Zip.name}`,
    `sha512: '${mac.arm64Zip.sha512}'`,
    `releaseDate: '${new Date().toISOString()}'`,
    '',
  ].join('\n');
  fs.writeFileSync(path.join(wd, 'latest-mac.yml'), macYml);
  const winYml = [
    `version: ${v}`,
    'files:',
    yamlFileEntry(`v${v}/${files.winExe.name}`, files.winExe.sha512, files.winExe.size, files.winExe.blockMapSize),
    `path: v${v}/${files.winExe.name}`,
    `sha512: '${files.winExe.sha512}'`,
    `releaseDate: '${new Date().toISOString()}'`,
    '',
  ].join('\n');
  fs.writeFileSync(path.join(wd, 'latest.yml'), winYml);
}

function statBMS(fileOrNull) {
  return fileOrNull && fs.existsSync(fileOrNull) ? fs.statSync(fileOrNull).size : null;
}

function globOne(dir, re) {
  const hit = fs.readdirSync(dir).filter((f) => re.test(f));
  if (hit.length !== 1) die(`工件目录 ${dir} 内匹配 ${re} 的文件数=${hit.length}(期望 1):${hit.join(', ')}`);
  return path.join(dir, hit[0]);
}

// ── 版本解析与幂等早退(2026-12-05 hmd 0.3.38 事故)───────────────────
// 版本号不再等三个 1GB 主工件下载完才从 dmg 名解析:appcast 工件仅 ~1KB,
// 先拉它即可拿到版本,用于「CDN 已在线则早退」。dmg 名解析仍保留作交叉校验。
async function resolveRunVersion(artCast, wd, dirCast) {
  const zip = path.join(wd, 'appcast-arm64.zip');
  await downloadArtifact(artCast, zip);
  sh('unzip', ['-o', '-q', zip, '-d', dirCast], { timeout: 60 * 1000, trace: 'unzip appcast-arm64' });
  const xml = fs.readFileSync(globOne(dirCast, /^appcast-.*\.xml$/), 'utf8');
  const m = xml.match(/<sparkle:shortVersionString>\s*([0-9]+\.[0-9]+\.[0-9]+)/)
    || xml.match(/<title>\s*([0-9]+\.[0-9]+\.[0-9]+)\s*<\/title>/);
  if (!m) die('从 appcast 解析版本失败');
  return m[1];
}

function fetchCdnLatest({ attempts = 3 } = {}) {
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return JSON.parse(sh('curl', ['-fsS', '--max-time', '20', `${CDN_BASE}/${KEY_PREFIX}/latest.json?_=${Date.now()}`]));
    } catch {
      if (attempt < attempts) execFileSync('sleep', ['1']);
    }
  }
  return null;
}

// 早退前的最小效应端证据:清单里每个资产在 CDN 上都存在且大小与清单一致,
// 且 5 个更新 feed(cache-buster GET)版本都是目标版本。
// 任一不符(半同步/错包/根目录清单停在旧版)→ 不能早退,继续走完整发布(重传修复)。
// 2026-12-18 hmd 0.3.39 事故:latest.json 已是 0.3.39 但 latest.yml/latest-mac.yml 停在
// 0.3.38;只查 latest.json 会幂等早退,补传永远跑不到。
async function verifyPublishedAssets(latest, v) {
  const entries = Object.entries(latest?.assets || {});
  if (entries.length === 0) return { checked: 0, problems: ['latest.json 无 assets(清单异常)'] };
  const problems = [];
  for (const [kind, asset] of entries) {
    if (!asset?.url) { problems.push(`${kind} 清单缺 url`); continue; }
    const size = remoteObjectSize(asset.url);
    if (size == null) problems.push(`${kind} HEAD 失败`);
    else if (asset.size != null && size !== asset.size) problems.push(`${kind} 大小=${size} ≠ 清单 ${asset.size}`);
  }
  const feeds = await checkFeedVersions({
    v, baseUrl: `${CDN_BASE}/${KEY_PREFIX}`, fetchText: cdnFetchText, cacheBust: true,
  });
  for (const p of feeds.problems) problems.push(`feed ${p}`);
  return { checked: entries.length, problems };
}

// ── 主流程:一次发布 ─────────────────────────────────────────────
async function publishOne(runId, watchNotes, force) {
  log(`═══ 发布 run ${runId} ${DRY_RUN ? '(dry-run,不上传)' : ''} ═══`);
  const run = await ghJson(`actions/runs/${runId}`, `github api actions/runs/${runId}`);
  // 常规只放 green build;--force 例外(handoff 腿时代构建全绿但 run conclusion
  // 含已死的 handoff=failure,抢救历史 run 用,须人工确认工件齐全;watch 模式
  // 传 force 但已由 runHasDesktopBuildJobs 在 job 级把过构建腿)
  if (run.conclusion !== 'success' && !force) die(`run ${runId} conclusion=${run.conclusion},只发布 green build(抢救加 --force)`);
  const arts = (await ghJson(`actions/runs/${runId}/artifacts?per_page=30`, `github api actions/runs/${runId}/artifacts`)).artifacts;
  const pick = (name) => {
    const a = arts.find((x) => x.name === name);
    if (!a) die(`工件缺失:${name}(本次产物 ${arts.map((x) => x.name).join(', ')})`);
    return a;
  };
  const artArm = pick('mac-arm64'), artX64 = pick('mac-x64'), artWin = pick('win-exe');
  const artCastA = pick('appcast-arm64'), artCastX = pick('appcast-x64');

  // 版本号先用 appcast(~1KB)解析,再做幂等早退;三个 1GB 主工件等早退判断之后再下。
  const wd = path.join('/tmp', `hmd-local-release-${runId}`);
  fs.mkdirSync(wd, { recursive: true });
  const dirArm = path.join(wd, 'mac-arm64'), dirX64 = path.join(wd, 'mac-x64'),
    dirWin = path.join(wd, 'win-exe'), dirCastA = path.join(wd, 'appcast-arm64'), dirCastX = path.join(wd, 'appcast-x64');
  for (const d of [dirArm, dirX64, dirWin, dirCastA, dirCastX]) fs.mkdirSync(d, { recursive: true });
  const v = await resolveRunVersion(artCastA, wd, dirCastA);

  // ── 幂等早退(2026-12-05 hmd 0.3.38 事故止损点)────────────────────
  // 上次发布可能「上传成功但读回失败」;watch 30min 后重试时若版本已在线,
  // 绝不能再下 2.6GB + 传 3GB。这里只做轻量效应端证据(HEAD 每个资产大小与
  // 清单一致)后直接标记 handled;dry-run 例外(显式要看完整清单)。
  if (!DRY_RUN) {
    const live = fetchCdnLatest();
    const assetCheck = live?.version === v ? await verifyPublishedAssets(live, v) : null;
    const decision = decideIdempotentExit({ liveVersion: live?.version, runVersion: v, assetCheck });
    if (decision.action === 'skip') {
      if (decision.reason === 'superseded') {
        log(`⏭ 幂等早退:线上 v${decision.liveVersion} 已新于本 run 的 v${v},跳过旧版本发布`);
      } else {
        // electron-updater 取无 query 的固定 URL;边缘普通 GET 必须已是目标版本,
        // 只靠 cache-buster 读源站不算数(2026-12-18 P0-1:边缘缓存 1 年)。
        const edge = await checkFeedVersions({
          v, baseUrl: `${CDN_BASE}/${KEY_PREFIX}`, fetchText: cdnFetchText, cacheBust: false,
        });
        if (edge.problems.length > 0) {
          const err = new Error(`CDN 边缘普通 GET 仍未更新(${edge.problems.join(';')})——需刷新/清除这 5 个 feed URL 后重试`);
          err.phase = 'edge-cache';
          throw err;
        }
        log(`⏭ 幂等早退:CDN latest.json 已是 v${v},${decision.assetsChecked} 个资产 HEAD 大小一致;5 个 feed 普通 GET 均为 v${v};不下载、不上传`);
      }
      fs.rmSync(wd, { recursive: true, force: true });
      return {
        version: v, workdir: wd, files: null, alreadyLive: true,
        ...(decision.liveVersion ? { supersededBy: decision.liveVersion } : {}),
        ...(decision.assetsChecked != null ? { assetsChecked: decision.assetsChecked } : {}),
      };
    }
    if (decision.reason === 'asset-check-failed') {
      log(`⚠ CDN latest.json 已是 v${v},但资产/feed 读回异常(${decision.problems.join(';')})——继续完整发布以重传修复`);
    }
  }

  await Promise.all([
    downloadArtifact(artArm, path.join(wd, 'mac-arm64.zip')),
    downloadArtifact(artX64, path.join(wd, 'mac-x64.zip')),
    downloadArtifact(artWin, path.join(wd, 'win-exe.zip')),
    downloadArtifact(artCastX, path.join(wd, 'appcast-x64.zip')),
  ]);
  for (const [zip, dir] of [[path.join(wd, 'mac-arm64.zip'), dirArm], [path.join(wd, 'mac-x64.zip'), dirX64],
    [path.join(wd, 'win-exe.zip'), dirWin], [path.join(wd, 'appcast-arm64.zip'), dirCastA],
    [path.join(wd, 'appcast-x64.zip'), dirCastX]]) {
    sh('unzip', ['-o', '-q', zip, '-d', dir], {
      timeout: 10 * 60 * 1000,
      trace: `unzip ${path.basename(zip)}`,
    });
  }

  // 交叉校验:appcast 版本必须与 dmg 文件名一致(防工件错配/参数漂移)
  const vFromDmg = (() => {
    const m = path.basename(globOne(dirArm, /\.dmg$/)).match(/-(\d+\.\d+\.\d+)-?/);
    return m ? m[1] : die('从 dmg 文件名解析版本失败');
  })();
  if (vFromDmg !== v) die(`版本交叉校验失败:appcast=${v} ≠ dmg 文件名=${vFromDmg}`);

  const files = {
    arm64Dmg: { path: globOne(dirArm, /-arm64\.dmg$/) },
    arm64Zip: { path: globOne(dirArm, /-mac-arm64\.zip$/) },
    arm64ZipBM: globOne(dirArm, /-mac-arm64\.zip\.blockmap$/),
    x64Dmg: { path: globOne(dirX64, /-x64\.dmg$/) },
    x64Zip: { path: globOne(dirX64, /-mac-x64\.zip$/) },
    x64ZipBM: globOne(dirX64, /-mac-x64\.zip\.blockmap$/),
    winExe: { path: globOne(dirWin, /\.exe$/) },
    winExeBM: globOne(dirWin, /\.exe\.blockmap$/),
  };
  for (const key of ['arm64Dmg', 'arm64Zip', 'x64Dmg', 'x64Zip', 'winExe']) {
    const f = files[key];
    f.name = path.basename(f.path);
    f.size = fs.statSync(f.path).size;
    f.sha256 = sha256Hex(f.path);
    f.sha512 = sha512B64(f.path);
  }
  files.arm64Zip.blockMapSize = statBMS(files.arm64ZipBM);
  files.x64Zip.blockMapSize = statBMS(files.x64ZipBM);
  files.winExe.blockMapSize = statBMS(files.winExeBM);
  writeManifests(wd, v, files);
  log(`✓ 清单生成 latest.yml/latest-mac.yml(version=${v})`);
  log(`  arm64 dmg ${(files.arm64Dmg.size / 1048576).toFixed(0)}MB sha256=${files.arm64Dmg.sha256.slice(0, 12)}…`);
  log(`  x64   dmg ${(files.x64Dmg.size / 1048576).toFixed(0)}MB sha256=${files.x64Dmg.sha256.slice(0, 12)}…`);
  log(`  win   exe ${(files.winExe.size / 1048576).toFixed(0)}MB sha256=${files.winExe.sha256.slice(0, 12)}…`);

  if (DRY_RUN) {
    log('dry-run:止步上传。清单与哈希已落 ' + wd);
    return { version: v, workdir: wd, files };
  }

  // ── 上传(qiniu-desktop-release.mjs:退出 2=已发布但降级,可接受;1=硬失败)──
  const castA = globOne(dirCastA, /^appcast-.*\.xml$/), castX = globOne(dirCastX, /^appcast-.*\.xml$/);
  const args = [
    path.join(SCRIPT_DIR, 'qiniu-desktop-release.mjs'),
    '--version', v,
    '--mac-file', files.arm64Dmg.path,
    '--mac-x64-file', files.x64Dmg.path,
    '--win-file', files.winExe.path,
    '--mac-sha256', files.arm64Dmg.sha256,
    '--mac-x64-sha256', files.x64Dmg.sha256,
    '--win-sha256', files.winExe.sha256,
    '--extra-file', files.arm64Zip.path,
    '--extra-file', files.x64Zip.path,
    '--extra-file', files.arm64ZipBM,
    '--extra-file', files.x64ZipBM,
    '--extra-file', files.winExeBM,
    '--root-file', path.join(wd, 'latest.yml'),
    '--root-file', path.join(wd, 'latest-mac.yml'),
    '--root-file', castA,
    '--root-file', castX,
    '--bucket', 'hiredchina-npm-mirror',
    '--key-prefix', KEY_PREFIX,
    '--keep', '5',
    '--base-url', CDN_BASE,
    '--notes', watchNotes || NOTES || `v${v}`,
  ];
  // 上传给 60 分钟超时(2026-12-03 实测三个主包已用 25 分钟,后续 auto-update ZIP 仍需传输)
  const up = spawnSync(process.execPath, args, { stdio: 'inherit', env: process.env, timeout: 60 * 60 * 1000 });
  if (up.error) die(`七牛上传进程异常:${up.error.message}`);
  if (up.status === 1) die('七牛上传硬失败(见上方日志)');
  if (up.status === 2) log('⚠ 上传完成但有降级(IAM 无 list/fusion 权限,旧版清理/CDN 刷新跳过——已知,不阻断)');

  // ── 效应端读回(hard-rule 32:断言成功必须读回,不看退出码)─────────────────
  try {
    await readback(v, files);
  } catch (error) {
    error.phase = error.phase || 'readback';
    throw error;
  }
  log(`✅ v${v} 发布完成并已读回验证`);
  // 成功即清工件(每版本 ~3.4GB,/tmp 不养闲人);失败保留现场供排查
  fs.rmSync(wd, { recursive: true, force: true });
  log(`  工件已清理:${wd}`);
  return { version: v, workdir: wd, files };
}

async function readback(v, files) {
  const bust = `?_=${Date.now()}`;
  const cdn = JSON.parse(sh('curl', ['-fsS', '--max-time', '30', `${CDN_BASE}/${KEY_PREFIX}/latest.json${bust}`]));
  if (cdn.version !== v) die(`CDN latest.json 版本=${cdn.version} ≠ ${v}(上传未生效?)`);
  const api = JSON.parse(sh('curl', ['-fsS', '--max-time', '30', DEVOPS_API]));
  if (api.version !== v) die(`dev-ops API 版本=${api.version} ≠ ${v}`);
  log(`✓ 读回:CDN latest.json + dev-ops API 均为 v${v}`);
  // 5 个更新 feed(2026-12-18 hmd 0.3.39 事故补齐):
  //   ① 带 ?ts= 拉 latest.json/latest.yml/latest-mac.yml/appcast-arm64/x64:
  //      version == v(XML 取 sparkle:version);latest.yml/latest-mac.yml 的
  //      url/size/sha512/blockMapSize 与本地工件一致;appcast EdDSA 签名在场;
  //   ② 不带 ?ts= 的普通 GET(electron-updater 实际请求)同样 version == v,
  //      否则边缘缓存未更新 → 失败并提示刷新/清除 CDN。
  const feedReport = await verifyReleaseFeeds({
    v, files, baseUrl: `${CDN_BASE}/${KEY_PREFIX}`, fetchText: cdnFetchText,
  });
  if (feedReport.problems.length > 0) {
    for (const p of feedReport.problems) log(`✗ feed 读回:${p}`);
    throw new Error(`feed 读回失败(${feedReport.problems.length} 项):${feedReport.problems[0]}`);
  }
  log(`✓ 读回:5 个 feed(cache-buster)版本/清单/EdDSA 与工件一致,普通 GET 边缘已为 v${v}`);
  // 二进制读回(防清单对、包错/半同步):
  //   206 → 首 4MB 逐字节;200(七牛/CF 冷资源忽略 Range)→ Content-MD5 整包比对,
  //   头不可用再整包 sha256。响应体只落临时文件,不进 Node 堆(2026-12-05 ENOBUFS 修复)。
  const results = [];
  for (const [key, f] of [['mac arm64 dmg', files.arm64Dmg], ['mac x64 dmg', files.x64Dmg], ['win exe', files.winExe]]) {
    const url = `${CDN_BASE}/${KEY_PREFIX}/v${v}/${encodeURIComponent(f.name)}`;
    const result = verifyRemoteBinary({
      url, filePath: f.path, label: key, expectedSha256: f.sha256, log,
    });
    results.push({ key, ...result });
  }
  log(`✓ 二进制读回方式:${results.map((r) => `${r.key}=${r.method}`).join(', ')}`);
  return results;
}

// ── watch 模式:轮询新 green build,自动发布(可重入:状态文件记已处理 run)──
function loadState() {
  try { return JSON.parse(fs.readFileSync(WATCH_STATE, 'utf8')); } catch { return { handled: {} }; }
}
function saveState(s) {
  fs.mkdirSync(path.dirname(WATCH_STATE), { recursive: true });
  fs.writeFileSync(WATCH_STATE, JSON.stringify(s, null, 2), { mode: 0o600 });
}
// desktop-build 无独立 run(workflow_call 归入 router run,工件也挂在 router run 下),
// 只能靠 job 名识别;旧 handoff 时代的成功构建 run conclusion=failure(含已死 handoff),
// 故只看构建腿 job 成败 + 工件齐全 + 版本未在线,三重护栏,不依赖 run conclusion。
// 2026-12-18 hmd 0.3.39 事故(复盘 D10 / item 43):router run 先有非构建 job
// (resolve params 等)而构建腿尚未注册,旧逻辑把它当 non-desktop 永久 skipped。
// 判定抽到 local-desktop-publish-watch.mjs:未终态且无构建腿 → pending;仅终态且
// 确无构建腿才 non-desktop;skipped 时写日志/告警并留审计字段。
async function runHasDesktopBuildJobs(runId, runInfo) {
  const jobs = (await ghJson(`actions/runs/${runId}/jobs?per_page=50`, `github api actions/runs/${runId}/jobs`)).jobs;
  return classifyRunJobs({ jobs, run: runInfo });
}

// ── 扫描阶段看门狗 + 心跳 ─────────────────────────────────────────
// launchd KeepAlive 只认进程退出、不认挂死(2026-11-18 挂死 2 小时无感知定案),
// 故扫描阶段单轮超 10 分钟即自毁,KeepAlive 拉起新实例实现自愈。
// 注意:看门狗只罩扫描阶段,publishOne(下载+上传,实测可达 35min)不在其内——
// 发布阶段各子调用自有超时,整包上传 spawnSync 另有 30min 超时。
const SCAN_WATCHDOG_MS = 10 * 60 * 1000;
const HEARTBEAT_FILE = path.join(os.homedir(), '.config/hc-hw/hmd-local-publish/heartbeat');
function beat() {
  fs.mkdirSync(path.dirname(HEARTBEAT_FILE), { recursive: true });
  fs.writeFileSync(HEARTBEAT_FILE, new Date().toISOString());
}

async function watch() {
  loadKeys();
  log(`watch 模式启动:每 ${WATCH_INTERVAL_S}s 扫一次 ${REPO} router runs(desktop-build job 识别)`);
  const pendingLogged = new Set(); // legs 未注册只播报一次/run,防每轮刷屏
  for (;;) {
    const state = loadState();
    let todo = null;                        // 扫描阶段只挑一个待发 run,发布放下半段(不看门狗)
    const wd = setTimeout(() => {
      console.error('[hmd-local-publish] ✗ 扫描阶段单轮超 10 分钟,看门狗自毁(launchd 将拉起新实例)');
      process.exit(1);
    }, SCAN_WATCHDOG_MS);
    wd.unref();
    try {
      const due = (r) => {
        const h = state.handled[r.id];
        if (!h) return true;                       // 未处理
        if (!h.retryAfterMs) return false;         // 已处理/跳过/已发布,不再碰
        return Date.now() - new Date(h.failedAt).getTime() >= h.retryAfterMs; // 冷却到点
      };
      const runs = (await ghJson('actions/runs?per_page=10', 'github api actions/runs')).workflow_runs.filter((r) => due(r));
      for (const r of runs) {
        const verdict = await runHasDesktopBuildJobs(r.id, r);
        if (verdict.status === 'pending') {
          // jobs 未注册 / 构建腿尚未注册且 run 未终态:下轮再看,绝不标 skipped。
          if (verdict.reason === 'legs-not-registered' && !pendingLogged.has(r.id)) {
            pendingLogged.add(r.id);
            log(`⏳ run ${r.id} 尚未注册 desktop-build 构建腿(status=${r.status ?? '?'};已有 jobs=${(verdict.jobNames || []).join(', ')}),保持 pending 不标 skipped,下轮再看`);
          }
          continue;
        }
        if (verdict.status === 'non-desktop') {
          // 仅 run 已终态且确无构建腿才标 non-desktop;写日志 + stderr 告警(launchd err log)+
          // state 审计字段(2026-12-18 误标 skipped 无告警,靠人工查 state.json 才发现)。
          const detail = `run 已终态(status=${verdict.runStatus ?? r.status ?? '?'}, conclusion=${verdict.conclusion ?? r.conclusion ?? '?'})且无 desktop-build 构建腿(jobs=${verdict.jobNames.join(', ') || '<无>'})`;
          log(`⚠ 跳过 run ${r.id}(non-desktop):${detail}`);
          console.error(`⚠ [hmd-local-publish][alert] run ${r.id} 标记 skipped: non-desktop — ${detail}`);
          state.handled[r.id] = {
            skipped: 'non-desktop',
            skippedAt: new Date().toISOString(),
            runStatus: verdict.runStatus ?? r.status ?? null,
            conclusion: verdict.conclusion ?? r.conclusion ?? null,
            jobs: verdict.jobNames,
          };
          saveState(state);
          continue;
        }
        if (verdict.ok !== verdict.legs) continue;   // 构建腿未全绿,等 release-watch 重试救活
        todo = { run: r };                          // 幂等判断下沉到 publishOne(先读 appcast 版本)
        break;                                     // 一次只发一个,发完下轮继续
      }
      if (runs.length === 0) saveState(state);
    } catch (e) {
      log(`⚠ 本轮扫描异常(下轮继续):${e.message}`);
    } finally {
      clearTimeout(wd);
    }
    beat();                                        // 扫描阶段走完(无论有无异常)= 进程活着,刷新心跳
    if (todo) {
      const { run } = todo;
      try {
        const res = await publishOne(run.id, '', true);
        if (res.alreadyLive) {
          if (res.supersededBy) {
            log(`run ${run.id} → v${res.version} 已被线上 v${res.supersededBy} 取代,标记处理(不发布旧版)`);
          } else {
            log(`run ${run.id} → v${res.version} 已在线上,标记处理(幂等早退,不下载不上传)`);
          }
          state.handled[run.id] = {
            version: res.version,
            alreadyLive: true,
            ...(res.supersededBy ? { supersededBy: res.supersededBy } : {}),
            ...(res.assetsChecked != null ? { assetsChecked: res.assetsChecked } : {}),
          };
        } else {
          state.handled[run.id] = { version: res.version, publishedAt: new Date().toISOString() };
        }
      } catch (e) {
        const phase = e.phase || 'unknown';
        log(`❌ run ${run.id} 自动发布失败(phase=${phase}):${e.message}(冷却 30min 后重试)`);
        state.handled[run.id] = {
          failedAt: new Date().toISOString(),
          retryAfterMs: 30 * 60 * 1000,
          phase,
          error: String(e.message).slice(0, 300),
        };
      }
      saveState(state);
    }
    // 清理:只保留最近 20 条 handled 记录,防无限膨胀
    const st = loadState();
    const keys = Object.keys(st.handled);
    if (keys.length > 20) {
      for (const k of keys.slice(0, keys.length - 20)) delete st.handled[k];
      saveState(st);
    }
    execFileSync('sleep', [String(WATCH_INTERVAL_S)]);
  }
}

// ── 入口 ──────────────────────────────────────────────────────
if (WATCH) {
  watch().catch((e) => die(`watch 模式致命异常:${e.message}`));
} else {
  if (!RUN_ID) die('--run <run-id> 或 --watch 二选一');
  loadKeys();
  publishOne(RUN_ID, '', FORCE).catch((e) => die(e.message));
}
