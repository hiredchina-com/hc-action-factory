import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash, createHmac } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  qiniuEtagFile,
  uploadTimeoutSec,
  buildUploadPlan,
  uploadFile,
  confirmUploadLanded,
} from './qiniu-release-mirror.mjs';

const AK = 'test-ak';
const SK = 'test-sk';
const BUCKET = 'test-bucket';
const KEY = 'packages/hunter-mate-releases/hunter-mate-0.1.47.tgz';

const b64u = (buf) => Buffer.from(buf).toString('base64').replace(/\//g, '_').replace(/\+/g, '-');
const expectedQbox = (host, pathAndQuery) =>
  `QBox ${AK}:${b64u(createHmac('sha1', SK).update(`GET ${pathAndQuery}\nHost: ${host}\n\n`).digest())}`;

function writeTmp(t, data, name = 'artifact.tgz') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qiniu-mirror-test-'));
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

// 期望向量由 qiniu/qetag 官方 Go 参考实现独立算出
test('七牛 ETag 算法与官方 qetag 一致(≤4MB / >4MB 分块)', (t) => {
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

test('uploadTimeoutSec:小文件 70s 下限,16KB/s 保守估算,大文件 900s 封顶', () => {
  assert.equal(uploadTimeoutSec(0), 70);
  assert.equal(uploadTimeoutSec(1024 * 1024), 70);
  assert.equal(uploadTimeoutSec(5 * 1024 * 1024), 320);
  assert.equal(uploadTimeoutSec(10 * 1024 * 1024), 640);
  assert.equal(uploadTimeoutSec(30 * 1024 * 1024), 900);
  assert.equal(uploadTimeoutSec(100 * 1024 * 1024), 900);
});

test('buildUploadPlan:每主机 direct×2 → tunnel×2(仅配了映射的主机)', () => {
  const plan = buildUploadPlan(['up-z2.test', 'up-z0.test'], { 'up-z2.test': '127.0.0.1:18080' });
  assert.deepEqual(plan, [
    { host: 'up-z2.test', via: 'direct' },
    { host: 'up-z2.test', via: 'direct' },
    { host: 'up-z2.test', via: 'tunnel' },
    { host: 'up-z2.test', via: 'tunnel' },
    { host: 'up-z0.test', via: 'direct' },
    { host: 'up-z0.test', via: 'direct' },
  ]);
});

test('curl 正常成功:返回上传响应且不调用 stat', async (t) => {
  const data = Buffer.from('normal upload body');
  const file = writeTmp(t, data);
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
  assert.equal(seen[0].host, 'up.test');
  assert.equal(seen[0].maxTimeSec, 70);
  assert.equal(fx.requests.stat.length, 0);
});

test('curl 超时但 stat fsize+hash 一致 → 判成功并继续后续流程', async (t) => {
  const data = Buffer.alloc(1024, 7);
  const file = writeTmp(t, data);
  const hash = qiniuEtagFile(file);
  const fx = await startFixture(t, {
    onStat: (req, res) => jsonStat(res, 200, { fsize: data.length, hash }),
  });
  const logs = [];
  let execCalls = 0;
  let continued = false;
  const res = await uploadFile(KEY, file, uploadOpts({
    statBaseUrl: fx.origin,
    plan: [
      { host: 'up-z2.test', via: 'direct' },
      { host: 'up-z0.test', via: 'direct' },
    ],
    log: (m) => logs.push(m),
    execUpload: () => { execCalls++; throw curlTimeout(); },
  }));
  continued = true;
  assert.equal(continued, true);
  assert.equal(execCalls, 1);
  assert.equal(res.confirmedAfterFailure, true);
  assert.equal(res.confirmedBy, 'stat');
  assert.equal(res.hash, hash);
  assert.equal(fx.requests.stat.length, 1);
  assert.equal(fx.requests.stat[0].authOk, true);
  assert.equal(fx.requests.stat[0].entry, `${BUCKET}:${KEY}`);
  assert.ok(logs.some((l) => /curl 超时.*stat 确认已落盘/.test(l)), logs.join('\n'));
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
      plan: [{ host: 'up-z2.test', via: 'direct' }, { host: 'up-z2.test', via: 'tunnel' }],
      log: (m) => logs.push(m),
      execUpload: () => { execCalls++; throw curlTimeout(); },
    })),
    (err) => err.status === 28,
  );
  assert.equal(execCalls, 2);
  assert.equal(fx.requests.stat.length, 2);
  assert.ok(logs.filter((l) => /未确认落盘/.test(l)).length === 2, logs.join('\n'));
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
      plan: [{ host: 'up-z2.test', via: 'direct' }, { host: 'up-z0.test', via: 'direct' }],
      log: (m) => logs.push(m),
      execUpload: () => { execCalls++; throw curlTimeout(); },
    })),
    (err) => err.status === 28,
  );
  assert.equal(execCalls, 2);
  assert.equal(fx.requests.stat.length, 2);
  assert.ok(logs.some((l) => /fsize 不符/.test(l)), logs.join('\n'));
});

test('stat hash 不符 → 重试并最终失败', async (t) => {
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
      plan: [{ host: 'up-z2.test', via: 'direct' }, { host: 'up-z0.test', via: 'direct' }],
      log: (m) => logs.push(m),
      execUpload: () => { execCalls++; throw curlTimeout(); },
    })),
    (err) => err.status === 28,
  );
  assert.equal(execCalls, 2);
  assert.ok(logs.some((l) => /hash 不符/.test(l)), logs.join('\n'));
});

test('stat 401 权限错误不被误判成功 → 重试并最终失败', async (t) => {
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
      plan: [{ host: 'up-z2.test', via: 'direct' }, { host: 'up-z0.test', via: 'direct' }],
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

test('stat 网络错误不被误判成功 → 重试并最终失败', async (t) => {
  const file = writeTmp(t, Buffer.from('network error payload'));
  const fx = await startFixture(t, {
    onStat: (req, res) => jsonStat(res, 200, { fsize: 0, hash: '' }),
  });
  const logs = [];
  let execCalls = 0;
  const fetchImpl = async (url, init) => {
    if (String(url).startsWith(fx.origin)) throw new Error('connect ECONNREFUSED');
    return fetch(url, init);
  };
  await assert.rejects(
    uploadFile(KEY, file, uploadOpts({
      statBaseUrl: fx.origin,
      baseUrl: '',
      fetchImpl,
      plan: [{ host: 'up-z2.test', via: 'direct' }, { host: 'up-z0.test', via: 'direct' }],
      log: (m) => logs.push(m),
      execUpload: () => { execCalls++; throw curlTimeout(); },
    })),
    (err) => err.status === 28,
  );
  assert.equal(execCalls, 2);
  assert.equal(fx.requests.stat.length, 0);
  assert.ok(logs.every((l) => !/确认已落盘/.test(l)), logs.join('\n'));
  assert.ok(logs.some((l) => /stat 请求失败.*ECONNREFUSED/.test(l)), logs.join('\n'));
});

test('stat 401 但公开 CDN 读回整包 sha256 一致 → 确认已落盘', async (t) => {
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
    plan: [{ host: 'up-z2.test', via: 'direct' }],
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

test('stat 401 且 CDN 读回内容不符 → 不判成功,重试并最终失败', async (t) => {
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
      plan: [{ host: 'up-z2.test', via: 'direct' }, { host: 'up-z0.test', via: 'direct' }],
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

test('默认 curl 调用:正常成功解析 JSON;exit 28 超时后仍由 stat 确认落盘', async (t) => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'qiniu-fake-curl-'));
  t.after(() => fs.rmSync(bin, { recursive: true, force: true }));
  const argsFile = path.join(bin, 'args.txt');
  const fakeCurl = path.join(bin, 'curl');
  fs.writeFileSync(fakeCurl, [
    '#!/bin/sh',
    `printf '%s\\n' "$@" > '${argsFile}'`,
    'if [ "${FAKE_CURL_MODE:-ok}" = "timeout" ]; then',
    "  echo 'curl: (28) Operation timed out after 70001 milliseconds with 0 bytes received' >&2",
    '  exit 28',
    'fi',
    "printf '{\"key\":\"fake\",\"hash\":\"ok\"}'",
    '',
  ].join('\n'), { mode: 0o755 });
  const oldPath = process.env.PATH;
  const oldMode = process.env.FAKE_CURL_MODE;
  process.env.PATH = `${bin}${path.delimiter}${oldPath}`;
  t.after(() => {
    process.env.PATH = oldPath;
    if (oldMode === undefined) delete process.env.FAKE_CURL_MODE;
    else process.env.FAKE_CURL_MODE = oldMode;
  });

  const file = writeTmp(t, Buffer.from('default curl success payload'));
  const ok = await uploadFile(KEY, file, uploadOpts({ statBaseUrl: 'http://127.0.0.1:1' }));
  assert.deepEqual(ok, { key: 'fake', hash: 'ok' });
  const args = fs.readFileSync(argsFile, 'utf8').trim().split('\n');
  assert.equal(args[args.indexOf('--max-time') + 1], '70');
  assert.ok(args.includes('-fsS'));
  assert.ok(args.includes('-X') && args.includes('POST') && args.includes('https://up.test'));
  assert.ok(args.some((a) => a.startsWith(`token=${AK}:`)));
  assert.ok(args.includes(`key=${KEY}`));
  assert.ok(args.includes(`file=@${file}`));

  // 大文件按 16KB/s 估算:10MB → --max-time 640
  const bigFile = path.join(bin, 'big-10mb.tgz');
  const fd = fs.openSync(bigFile, 'w');
  fs.ftruncateSync(fd, 10 * 1024 * 1024);
  fs.closeSync(fd);
  await uploadFile(KEY, bigFile, uploadOpts({ statBaseUrl: 'http://127.0.0.1:1' }));
  const bigArgs = fs.readFileSync(argsFile, 'utf8').trim().split('\n');
  assert.equal(bigArgs[bigArgs.indexOf('--max-time') + 1], '640');

  process.env.FAKE_CURL_MODE = 'timeout';
  const data = Buffer.from('default curl timeout payload');
  const file2 = writeTmp(t, data, 'artifact2.tgz');
  const hash = qiniuEtagFile(file2);
  const fx = await startFixture(t, {
    onStat: (req, res) => jsonStat(res, 200, { fsize: data.length, hash }),
  });
  const logs = [];
  const confirmed = await uploadFile(KEY, file2, uploadOpts({
    statBaseUrl: fx.origin,
    plan: [{ host: 'up.test', via: 'direct' }, { host: 'up.test2', via: 'direct' }],
    log: (m) => logs.push(m),
  }));
  assert.equal(confirmed.confirmedAfterFailure, true);
  assert.equal(confirmed.confirmedBy, 'stat');
  assert.ok(logs.some((l) => /curl 超时.*stat 确认已落盘/.test(l)), logs.join('\n'));
});

test('上传成功判据不依赖本地 sha256 误算:独立内容哈希与本地文件一致', (t) => {
  const data = Buffer.from('independent hash check');
  const file = writeTmp(t, data);
  assert.equal(
    qiniuEtagFile(file),
    b64u(Buffer.concat([Buffer.from([0x16]), createHash('sha1').update(data).digest()])),
  );
});

test('confirmUploadLanded:stat 确认一致即成功,不再请求 CDN', async (t) => {
  const data = Buffer.from('stat confirms landed');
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

test('confirmUploadLanded:stat 明确 404 未落盘时不回落 CDN(即使 CDN 可读)', async (t) => {
  const data = Buffer.from('stat says absent');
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

test('confirmUploadLanded:stat 401 无权威结论时回落 CDN sha256 读回', async (t) => {
  const data = Buffer.from('stat unavailable cdn confirms');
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

test('confirmUploadLanded:stat 401 且 CDN 读回失败 → 不确认落盘', async (t) => {
  const data = Buffer.from('stat and cdn both unavailable');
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
