import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash, createHmac } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  qiniuEtagFile,
  uploadTimeoutSec,
  buildUploadPlan,
  uploadFile,
  buildLatestManifest,
  confirmUploadLanded,
} from './qiniu-hmh-release.mjs';

const AK = 'test-ak';
const SK = 'test-sk';
const BUCKET = 'hiredchina-npm-mirror';
const PREFIX = 'packages/hmh-releases';
const KEY = `${PREFIX}/v1.3.0/hmh-1.3.0.tar.gz`;
const LATEST_KEY = `${PREFIX}/latest.json`;

const b64u = (buf) => Buffer.from(buf).toString('base64').replace(/\//g, '_').replace(/\+/g, '-');
const expectedQbox = (host, pathAndQuery) =>
  `QBox ${AK}:${b64u(createHmac('sha1', SK).update(`GET ${pathAndQuery}\nHost: ${host}\n\n`).digest())}`;

function writeTmp(t, data, name = 'hmh-1.3.0.tar.gz') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qiniu-hmh-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, name);
  fs.writeFileSync(file, data);
  return file;
}

function jsonStat(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(text)) });
  res.end(text);
}

async function startFixture(t, { onStat, cdn = {} } = {}) {
  const requests = { stat: [], cdn: [] };
  const server = http.createServer((req, res) => {
    res.on('error', () => {});
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname.startsWith('/stat/')) {
      const raw = url.pathname.slice('/stat/'.length);
      const rec = {
        pathAndQuery: req.url,
        authOk: req.headers.authorization === expectedQbox(req.headers.host, req.url),
        entry: Buffer.from(raw.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'),
      };
      requests.stat.push(rec);
      onStat(req, res, rec);
      return;
    }
    requests.cdn.push({ path: url.pathname, method: req.method });
    const body = cdn[url.pathname];
    if (body === undefined) {
      res.writeHead(404, { 'Content-Length': '0' });
      res.end();
      return;
    }
    const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
    res.writeHead(200, { 'Content-Length': String(buf.length), 'Content-Type': 'application/octet-stream' });
    res.end(req.method === 'HEAD' ? undefined : buf);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections?.();
    server.close();
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  return { origin, requests };
}

function curlTimeout() {
  return Object.assign(new Error('Command failed: curl'), {
    status: 28,
    stderr: 'curl: (28) Operation timed out after 70001 milliseconds with 0 bytes received',
  });
}

function uploadOpts(overrides = {}) {
  return {
    bucket: BUCKET,
    ak: AK,
    sk: SK,
    uploadHosts: ['up.test'],
    connectToMap: {},
    plan: [{ host: 'up.test', via: 'direct' }],
    baseUrl: '',
    log: () => {},
    ...overrides,
  };
}

test('hmh tarball ETag 与七牛 qetag 官方向量一致(≤4MB / >4MB)', (t) => {
  const empty = writeTmp(t, Buffer.alloc(0), 'empty.tgz');
  assert.equal(qiniuEtagFile(empty), 'Fto5o-5ea0sNMlW_75VgGJCv2AcJ');

  const hello = writeTmp(t, Buffer.from('hello'), 'hello.tgz');
  assert.equal(qiniuEtagFile(hello), 'Fqr0xh3cxeii2r7eDztILNmuqUNN');

  const bigSize = 4 * 1024 * 1024 + 1;
  const big = Buffer.alloc(bigSize);
  for (let i = 0; i < bigSize; i++) big[i] = (i * 31 + 7) % 251;
  const bigFile = writeTmp(t, big, 'big.tgz');
  assert.equal(qiniuEtagFile(bigFile), 'lgncbbZdKxcTzCACSLIvsek6wGWP');
});

test('uploadTimeoutSec:下限 70s,按 16KB/s 保守估算,上限 900s', () => {
  assert.equal(uploadTimeoutSec(0), 70);
  assert.equal(uploadTimeoutSec(1024 * 1024), 70);
  assert.equal(uploadTimeoutSec(5 * 1024 * 1024), 320);
  assert.equal(uploadTimeoutSec(10 * 1024 * 1024), 640);
  assert.equal(uploadTimeoutSec(30 * 1024 * 1024), 900);
  assert.equal(uploadTimeoutSec(100 * 1024 * 1024), 900);
});

test('uploadFile 对大文件使用缩放后的 maxTimeSec(10MB→640s,30MB→900s)', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qiniu-hmh-sparse-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const seen = [];
  for (const [name, mb, expected] of [['10mb.tgz', 10, 640], ['30mb.tgz', 30, 900]]) {
    const file = path.join(dir, name);
    const fd = fs.openSync(file, 'w');
    fs.ftruncateSync(fd, mb * 1024 * 1024);
    fs.closeSync(fd);
    await uploadFile(KEY, file, uploadOpts({
      execUpload: (args) => {
        seen.push(args.maxTimeSec);
        return JSON.stringify({ key: args.key, hash: 'ok' });
      },
    }));
    assert.equal(seen[seen.length - 1], expected);
  }
});

test('buildUploadPlan:hmh 三主机 direct×2 → tunnel×2(仅配了映射的主机)', () => {
  const hosts = ['up-z2.qiniup.com', 'up-z0.qiniup.com', 'up.qiniup.com'];
  const map = {
    'up-z2.qiniup.com': '127.0.0.1:18080',
    'up-z0.qiniup.com': '127.0.0.1:18081',
    'up.qiniup.com': '127.0.0.1:18082',
  };
  const plan = buildUploadPlan(hosts, map);
  assert.equal(plan.length, 12);
  assert.deepEqual(plan.slice(0, 4), [
    { host: 'up-z2.qiniup.com', via: 'direct' },
    { host: 'up-z2.qiniup.com', via: 'direct' },
    { host: 'up-z2.qiniup.com', via: 'tunnel' },
    { host: 'up-z2.qiniup.com', via: 'tunnel' },
  ]);
  assert.equal(buildUploadPlan(hosts, {}).length, 6);
});

test('隧道计划把 --connect-to 参数传给 curl(仅 tunnel 轮次)', async (t) => {
  const file = writeTmp(t, Buffer.from('tunnel args payload'));
  const seen = [];
  const res = await uploadFile(KEY, file, uploadOpts({
    uploadHosts: ['up-z2.qiniup.com'],
    connectToMap: { 'up-z2.qiniup.com': '127.0.0.1:18080' },
    plan: buildUploadPlan(['up-z2.qiniup.com'], { 'up-z2.qiniup.com': '127.0.0.1:18080' }),
    execUpload: (args) => {
      seen.push(args);
      if (seen.length < 3) throw curlTimeout();
      return JSON.stringify({ key: args.key, hash: 'ok' });
    },
    confirmLanded: async () => ({ confirmed: false, unavailable: false, reason: '对象不存在' }),
  }));
  assert.deepEqual(res, { key: KEY, hash: 'ok' });
  assert.equal(seen.length, 3);
  assert.deepEqual(seen[0].connectToArgs, []);
  assert.deepEqual(seen[1].connectToArgs, []);
  assert.deepEqual(seen[2].connectToArgs, ['--connect-to', 'up-z2.qiniup.com:443:127.0.0.1:18080']);
});

test('curl 正常成功:返回上传响应且不调用 stat', async (t) => {
  const file = writeTmp(t, Buffer.from('normal upload body'));
  const fx = await startFixture(t, {
    onStat: (req, res) => jsonStat(res, 500, { error: 'stat 不应被调用' }),
  });
  const seen = [];
  const res = await uploadFile(KEY, file, uploadOpts({
    statBaseUrl: fx.origin,
    execUpload: (args) => {
      seen.push(args);
      return JSON.stringify({ key: args.key, hash: 'remote-hash' });
    },
  }));
  assert.deepEqual(res, { key: KEY, hash: 'remote-hash' });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].maxTimeSec, 70);
  assert.equal(fx.requests.stat.length, 0);
});

test('curl 超时但 stat fsize+hash 一致 → 判成功并继续后续流程(tarball + latest.json)', async (t) => {
  const data = Buffer.alloc(1024, 7);
  const file = writeTmp(t, data);
  const hash = qiniuEtagFile(file);
  const fx = await startFixture(t, {
    onStat: (req, res) => jsonStat(res, 200, { fsize: data.length, hash }),
  });
  const logs = [];
  let execCalls = 0;
  const res = await uploadFile(KEY, file, uploadOpts({
    statBaseUrl: fx.origin,
    plan: [
      { host: 'up-z2.qiniup.com', via: 'direct' },
      { host: 'up-z0.qiniup.com', via: 'direct' },
    ],
    log: (m) => logs.push(m),
    execUpload: () => { execCalls++; throw curlTimeout(); },
  }));
  assert.equal(execCalls, 1);
  assert.equal(res.confirmedAfterFailure, true);
  assert.equal(res.confirmedBy, 'stat');
  assert.equal(res.hash, hash);
  assert.equal(fx.requests.stat.length, 1);
  assert.equal(fx.requests.stat[0].authOk, true);
  assert.equal(fx.requests.stat[0].entry, `${BUCKET}:${KEY}`);
  assert.ok(logs.some((l) => /curl 超时.*stat 确认已落盘/.test(l)), logs.join('\n'));

  // latest.json 上传同等受保护且 stat key/大小/etag 匹配
  const latest = buildLatestManifest({
    version: '1.3.0',
    key: KEY,
    sha256: 'A'.repeat(64),
    publishedAt: '2026-12-18T08:08:20.000Z',
    notes: 'hmh 1.3.0',
    baseUrl: 'https://npm.hiredchina.com',
  });
  const latestFile = writeTmp(t, JSON.stringify(latest), 'latest.json');
  const latestData = fs.readFileSync(latestFile);
  const latestFx = await startFixture(t, {
    onStat: (req, res, rec) => {
      assert.equal(rec.entry, `${BUCKET}:${LATEST_KEY}`);
      jsonStat(res, 200, { fsize: latestData.length, hash: qiniuEtagFile(latestFile) });
    },
  });
  const latestRes = await uploadFile(LATEST_KEY, latestFile, uploadOpts({
    statBaseUrl: latestFx.origin,
    execUpload: () => { throw curlTimeout(); },
  }));
  assert.equal(latestRes.confirmedAfterFailure, true);
  assert.equal(latestFx.requests.stat[0].entry, `${BUCKET}:${LATEST_KEY}`);
});

test('stat 对象不存在 → 按原计划重试,计划耗尽仍失败', async (t) => {
  const file = writeTmp(t, Buffer.from('not uploaded'));
  const fx = await startFixture(t, {
    onStat: (req, res) => jsonStat(res, 612, { error: 'no such file or directory' }),
  });
  const logs = [];
  let execCalls = 0;
  await assert.rejects(
    uploadFile(KEY, file, uploadOpts({
      statBaseUrl: fx.origin,
      plan: [{ host: 'up-z2.qiniup.com', via: 'direct' }, { host: 'up-z2.qiniup.com', via: 'tunnel' }],
      log: (m) => logs.push(m),
      execUpload: () => { execCalls++; throw curlTimeout(); },
    })),
    (err) => err.status === 28,
  );
  assert.equal(execCalls, 2);
  assert.equal(fx.requests.stat.length, 2);
  assert.equal(logs.filter((l) => /未确认落盘/.test(l)).length, 2, logs.join('\n'));
  assert.ok(logs.some((l) => /对象不存在/.test(l)), logs.join('\n'));
});

test('stat fsize 不符 → 重试并最终失败', async (t) => {
  const data = Buffer.from('size mismatch payload');
  const file = writeTmp(t, data);
  const fx = await startFixture(t, {
    onStat: (req, res) => jsonStat(res, 200, { fsize: data.length + 1, hash: qiniuEtagFile(file) }),
  });
  const logs = [];
  let execCalls = 0;
  await assert.rejects(
    uploadFile(KEY, file, uploadOpts({
      statBaseUrl: fx.origin,
      plan: [{ host: 'up-z2.qiniup.com', via: 'direct' }, { host: 'up-z0.qiniup.com', via: 'direct' }],
      log: (m) => logs.push(m),
      execUpload: () => { execCalls++; throw curlTimeout(); },
    })),
    (err) => err.status === 28,
  );
  assert.equal(execCalls, 2);
  assert.equal(fx.requests.stat.length, 2);
  assert.ok(logs.some((l) => /fsize 不符/.test(l)), logs.join('\n'));
});

test('stat etag/hash 不符 → 重试并最终失败', async (t) => {
  const data = Buffer.from('hash mismatch payload');
  const file = writeTmp(t, data);
  const fx = await startFixture(t, {
    onStat: (req, res) => jsonStat(res, 200, { fsize: data.length, hash: 'wrong-hash-value' }),
  });
  const logs = [];
  let execCalls = 0;
  await assert.rejects(
    uploadFile(KEY, file, uploadOpts({
      statBaseUrl: fx.origin,
      plan: [{ host: 'up-z2.qiniup.com', via: 'direct' }, { host: 'up-z0.qiniup.com', via: 'direct' }],
      log: (m) => logs.push(m),
      execUpload: () => { execCalls++; throw curlTimeout(); },
    })),
    (err) => err.status === 28,
  );
  assert.equal(execCalls, 2);
  assert.ok(logs.some((l) => /hash 不符/.test(l)), logs.join('\n'));
});

test('stat 401 且无 CDN baseUrl → 不误判成功,重试并最终失败', async (t) => {
  const file = writeTmp(t, Buffer.from('permission denied payload'));
  const fx = await startFixture(t, {
    onStat: (req, res) => jsonStat(res, 401, { error: 'bad token' }),
  });
  const logs = [];
  let execCalls = 0;
  await assert.rejects(
    uploadFile(KEY, file, uploadOpts({
      statBaseUrl: fx.origin,
      baseUrl: '',
      plan: [{ host: 'up-z2.qiniup.com', via: 'direct' }, { host: 'up-z0.qiniup.com', via: 'direct' }],
      log: (m) => logs.push(m),
      execUpload: () => { execCalls++; throw curlTimeout(); },
    })),
    (err) => err.status === 28,
  );
  assert.equal(execCalls, 2);
  assert.equal(fx.requests.stat.length, 2);
  assert.ok(logs.every((l) => !/确认已落盘/.test(l)), logs.join('\n'));
  assert.ok(logs.some((l) => /stat HTTP 401/.test(l)), logs.join('\n'));
});

test('stat 不可用(401)+ 公开 CDN 整包 sha256 一致 → 确认已落盘', async (t) => {
  const data = Buffer.from('cdn verified payload');
  const file = writeTmp(t, data);
  const fx = await startFixture(t, {
    onStat: (req, res) => jsonStat(res, 401, { error: 'bad token' }),
    cdn: { [`/${KEY}`]: data },
  });
  const logs = [];
  let execCalls = 0;
  const res = await uploadFile(KEY, file, uploadOpts({
    statBaseUrl: fx.origin,
    baseUrl: fx.origin,
    plan: [{ host: 'up-z2.qiniup.com', via: 'direct' }],
    log: (m) => logs.push(m),
    execUpload: () => { execCalls++; throw curlTimeout(); },
  }));
  assert.equal(execCalls, 1);
  assert.equal(res.confirmedAfterFailure, true);
  assert.equal(res.confirmedBy, 'cdn-sha256');
  assert.equal(fx.requests.stat.length, 1);
  assert.equal(fx.requests.cdn.length, 1);
  assert.equal(fx.requests.cdn[0].path, `/${KEY}`);
  assert.ok(logs.some((l) => /CDN 读回 sha256 确认已落盘/.test(l)), logs.join('\n'));
});

test('stat 不可用 + CDN 读回内容不符 → 不判成功,重试并最终失败', async (t) => {
  const data = Buffer.from('cdn tampered payload');
  const tampered = Buffer.from(data);
  tampered[0] ^= 1;
  const file = writeTmp(t, data);
  const fx = await startFixture(t, {
    onStat: (req, res) => jsonStat(res, 401, { error: 'bad token' }),
    cdn: { [`/${KEY}`]: tampered },
  });
  const logs = [];
  let execCalls = 0;
  await assert.rejects(
    uploadFile(KEY, file, uploadOpts({
      statBaseUrl: fx.origin,
      baseUrl: fx.origin,
      plan: [{ host: 'up-z2.qiniup.com', via: 'direct' }, { host: 'up-z0.qiniup.com', via: 'direct' }],
      log: (m) => logs.push(m),
      execUpload: () => { execCalls++; throw curlTimeout(); },
    })),
    (err) => err.status === 28,
  );
  assert.equal(execCalls, 2);
  assert.equal(fx.requests.cdn.length, 2);
  assert.ok(logs.every((l) => !/确认已落盘/.test(l)), logs.join('\n'));
  assert.ok(logs.some((l) => /CDN 读回 sha256 不符/.test(l)), logs.join('\n'));
});

test('latest.json 契约字段保持不变', () => {
  const m = buildLatestManifest({
    version: '1.3.0',
    key: KEY,
    sha256: 'ABCDEF'.padEnd(64, '0'),
    publishedAt: '2026-12-18T08:08:20.000Z',
    notes: 'fix something',
    baseUrl: 'https://npm.hiredchina.com/',
  });
  assert.deepEqual(m, {
    version: '1.3.0',
    url: `https://npm.hiredchina.com/${KEY}`,
    sha256: 'abcdef'.padEnd(64, '0'),
    publishedAt: '2026-12-18T08:08:20.000Z',
    notes: 'fix something',
  });
  const noNotes = buildLatestManifest({ version: '1.3.0', key: KEY, sha256: 'a'.repeat(64), publishedAt: 'x' });
  assert.equal('notes' in noNotes, false);
  assert.equal(noNotes.url, `https://npm.hiredchina.com/${KEY}`);
});

test('hmh-release workflow:隧道 step 位于 Publish 前,secrets/映射正确,无新增 trigger/发布动作', () => {
  const wfPath = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '.github', 'workflows', 'hmh-release.yml');
  const wf = fs.readFileSync(wfPath, 'utf8');

  // 只有 workflow_call trigger(router 触发),无 push/pull_request/dispatch/schedule
  const onBlock = wf.slice(wf.indexOf('\non:'), wf.indexOf('\njobs:'));
  assert.match(onBlock, /^\s*workflow_call:/m);
  for (const bad of ['push:', 'pull_request:', 'workflow_dispatch:', 'schedule:', 'repository_dispatch:']) {
    assert.equal(onBlock.includes(bad), false, `不应新增 trigger ${bad}`);
  }

  // 隧道 step 关键要素
  const tunnelMarker = 'Setup cloudflared & SSH tunnel to JP (qiniu upload relay)';
  const publishMarker = 'Publish → qiniu CDN';
  const tunnelPos = wf.indexOf(tunnelMarker);
  const publishPos = wf.indexOf(publishMarker);
  assert.ok(tunnelPos > 0 && publishPos > 0);
  assert.ok(tunnelPos < publishPos, '隧道 step 必须在 Publish 之前');
  const tunnelBlock = wf.slice(tunnelPos, publishPos);
  assert.match(tunnelBlock, /continue-on-error:\s*true/);
  assert.match(tunnelBlock, /RELAY_HOST:\s*jp-ssh\.hiredchina\.com/);
  assert.match(tunnelBlock, /\$\{\{\s*secrets\.JP_DEPLOY_SSH_KEY\s*\}\}/);
  assert.match(tunnelBlock, /\$\{\{\s*secrets\.JP_SERVER_HOST_KEY\s*\}\}/);
  assert.match(tunnelBlock, /127\.0\.0\.1:18080:up-z2\.qiniup\.com:443/);
  assert.match(tunnelBlock, /127\.0\.0\.1:18081:up-z0\.qiniup\.com:443/);
  assert.match(tunnelBlock, /127\.0\.0\.1:18082:up\.qiniup\.com:443/);
  assert.match(tunnelBlock, /QINIU_UPLOAD_CONNECT_TO_MAP=up-z2\.qiniup\.com=127\.0\.0\.1:18080,up-z0\.qiniup\.com=127\.0\.0\.1:18081,up\.qiniup\.com=127\.0\.0\.1:18082/);
  assert.match(tunnelBlock, />>\s*"\$GITHUB_ENV"/);
  // 隧道守护:ssh 退出后自动重建,持续整个 job
  assert.match(tunnelBlock, /cat > \/tmp\/qiniu-tunnel\.sh <<'EOF'/);
  assert.match(tunnelBlock, /while true; do/);
  assert.match(tunnelBlock, /-o ExitOnForwardFailure=yes/);
  assert.match(tunnelBlock, /-o ServerAliveInterval=30/);
  assert.match(tunnelBlock, /-o ServerAliveCountMax=3/);
  assert.match(tunnelBlock, /nohup \/tmp\/qiniu-tunnel\.sh >\/dev\/null 2>&1 <\/dev\/null &/);

  // 仅 release job,step 总数保持 5(2 checkout + pack + tunnel + publish)
  const jobsBlock = wf.slice(wf.indexOf('\njobs:'));
  assert.equal((jobsBlock.match(/^  [A-Za-z0-9_-]+:/gm) || []).length, 1);
  assert.equal((jobsBlock.match(/^\s+- (name|uses):/gm) || []).length, 5);
  for (const bad of ['npm publish', 'pnpm publish', 'gh release create', 'docker push']) {
    assert.equal(jobsBlock.includes(bad), false, `不应新增发布动作 ${bad}`);
  }
  // Publish step 仍调用 hmh 发布脚本且参数/退出码处理保持
  const publishBlock = wf.slice(publishPos);
  assert.match(publishBlock, /node factory\/scripts\/qiniu-hmh-release\.mjs/);
  assert.match(publishBlock, /--key-prefix packages\/hmh-releases --keep 10/);
  assert.match(publishBlock, /\[\s*"\$rc"\s*-eq 2\s*\]/);
});

function workflowPath() {
  return path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '.github', 'workflows', 'hmh-release.yml');
}

function extractPublishRunScript(wf) {
  const markerPos = wf.indexOf('Publish → qiniu CDN');
  assert.ok(markerPos > 0, '找不到 Publish → qiniu CDN step');
  const after = wf.slice(markerPos);
  const lines = after.split('\n');
  const runLineIdx = lines.findIndex((l) => /^\s+run: \|$/.test(l));
  assert.ok(runLineIdx >= 0, 'Publish step 缺 run: |');
  const runIndent = lines[runLineIdx].match(/^ */)[0].length;
  const contentIndent = runIndent + 2;
  const out = [];
  for (let i = runLineIdx + 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === '') {
      out.push('');
      continue;
    }
    if (line.match(/^ */)[0].length < contentIndent) break;
    out.push(line.slice(contentIndent));
  }
  while (out.length && out[out.length - 1] === '') out.pop();
  return out.join('\n') + '\n';
}

test('hmh-release Publish step:bash -e 下捕获脚本退出码,rc=2 仅告警成功、rc=1 仍失败', (t) => {
  const wf = fs.readFileSync(workflowPath(), 'utf8');
  const script = extractPublishRunScript(wf);

  // 结构锁定:必须是 if node ...; then rc=0; else rc=$?; fi,不能是裸调用后 rc=$?
  assert.match(script, /if node factory\/scripts\/qiniu-hmh-release\.mjs "\$\{ARGS\[@\]\}"; then\s*\n\s*rc=0\s*\n\s*else\s*\n\s*rc=\$\?\s*\n\s*fi/);
  assert.equal(/^\s*node factory\/scripts\/qiniu-hmh-release\.mjs/m.test(script), false, '不得裸调用 node(会被 -e 提前中止)');

  // 实际用 bash -e(模拟 GitHub Actions 默认 shell)+ stub node 运行 step 脚本
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hmh-publish-step-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const binDir = path.join(dir, 'bin');
  fs.mkdirSync(binDir);
  const stubLog = path.join(dir, 'node.log');
  fs.writeFileSync(
    path.join(binDir, 'node'),
    `#!/bin/sh\necho "$*" >> "$STUB_LOG"\nexit "$STUB_RC"\n`,
  );
  fs.chmodSync(path.join(binDir, 'node'), 0o755);
  const scriptPath = path.join(dir, 'publish.sh');
  fs.writeFileSync(scriptPath, script);

  const runStep = (stubRc) => spawnSync('/bin/bash', ['-e', scriptPath], {
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH}`,
      QINIU_ACCESS_KEY: 'test-ak',
      QINIU_SECRET_KEY: 'test-sk',
      VERSION: '1.3.0',
      NOTES: 'notes',
      TARBALL: '/tmp/hmh-1.3.0.tar.gz',
      SHA256: 'a'.repeat(64),
      STUB_RC: String(stubRc),
      STUB_LOG: stubLog,
    },
  });

  const ok = runStep(0);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stdout.includes('::warning::'), false);

  const degraded = runStep(2);
  assert.equal(degraded.status, 0, `rc=2 应判成功: ${degraded.stderr}`);
  assert.match(degraded.stdout, /::warning::hmh release 1\.3\.0 发布成功但有降级项/);

  const failed = runStep(1);
  assert.equal(failed.status, 1, failed.stderr);
  assert.equal(failed.stdout.includes('::warning::'), false);

  const failedOther = runStep(7);
  assert.equal(failedOther.status, 7, failedOther.stderr);

  const calls = fs.readFileSync(stubLog, 'utf8').trim().split('\n');
  assert.equal(calls.length, 4);
  assert.match(calls[0], /^factory\/scripts\/qiniu-hmh-release\.mjs --version 1\.3\.0 /);
});

test('confirmUploadLanded(hmh):stat 确认一致即成功,不再请求 CDN', async (t) => {
  const data = Buffer.from('hmh stat confirms landed');
  const file = writeTmp(t, data);
  const fx = await startFixture(t, {
    onStat: (req, res) => jsonStat(res, 200, { fsize: data.length, hash: qiniuEtagFile(file) }),
    cdn: { [`/${KEY}`]: Buffer.from('should-not-be-fetched') },
  });
  const res = await confirmUploadLanded({
    bucket: BUCKET, key: KEY, filePath: file, fileSize: data.length, etag: qiniuEtagFile(file),
    ak: AK, sk: SK, statBaseUrl: fx.origin, baseUrl: fx.origin,
  });
  assert.equal(res.confirmed, true);
  assert.equal(res.method, 'stat');
  assert.equal(fx.requests.cdn.length, 0);
});

test('confirmUploadLanded(hmh):stat 明确 404 未落盘时不回落 CDN', async (t) => {
  const data = Buffer.from('hmh stat says absent');
  const file = writeTmp(t, data);
  const fx = await startFixture(t, {
    onStat: (req, res) => jsonStat(res, 404, { error: 'no such file or directory' }),
    cdn: { [`/${KEY}`]: data },
  });
  const res = await confirmUploadLanded({
    bucket: BUCKET, key: KEY, filePath: file, fileSize: data.length, etag: qiniuEtagFile(file),
    ak: AK, sk: SK, statBaseUrl: fx.origin, baseUrl: fx.origin,
  });
  assert.equal(res.confirmed, false);
  assert.equal(res.unavailable, false);
  assert.match(res.reason, /stat HTTP 404/);
  assert.equal(fx.requests.cdn.length, 0, 'definitive stat 404 must not fall back to CDN readback');
});

test('confirmUploadLanded(hmh):stat 401 无权威结论时回落 CDN sha256 读回', async (t) => {
  const data = Buffer.from('hmh stat unavailable cdn confirms');
  const file = writeTmp(t, data);
  const fx = await startFixture(t, {
    onStat: (req, res) => jsonStat(res, 401, { error: 'bad token' }),
    cdn: { [`/${KEY}`]: data },
  });
  const res = await confirmUploadLanded({
    bucket: BUCKET, key: KEY, filePath: file, fileSize: data.length, etag: qiniuEtagFile(file),
    ak: AK, sk: SK, statBaseUrl: fx.origin, baseUrl: fx.origin,
  });
  assert.equal(res.confirmed, true);
  assert.equal(res.method, 'cdn-sha256');
  assert.equal(fx.requests.cdn.length, 1);
});

test('confirmUploadLanded(hmh):stat 401 且 CDN 读回失败 → 不确认落盘', async (t) => {
  const data = Buffer.from('hmh stat and cdn both unavailable');
  const file = writeTmp(t, data);
  const fx = await startFixture(t, {
    onStat: (req, res) => jsonStat(res, 401, { error: 'bad token' }),
  });
  const res = await confirmUploadLanded({
    bucket: BUCKET, key: KEY, filePath: file, fileSize: data.length, etag: qiniuEtagFile(file),
    ak: AK, sk: SK, statBaseUrl: fx.origin, baseUrl: fx.origin,
  });
  assert.equal(res.confirmed, false);
  assert.equal(res.unavailable, true);
  assert.match(res.reason, /stat HTTP 401/);
  assert.match(res.reason, /CDN 读回 HTTP 404/);
});
