import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  RANGE_BYTES, parseCurlHeaders, probeRange, verifyRemoteBinary, remoteObjectSize,
} from './local-desktop-publish-integrity.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(SCRIPT_DIR, 'local-desktop-publish-integrity.fixture-server.mjs');

// 与 fixture-server 相同算法,保证本地文件与远端字节一致
function makePayload(size, seed = 7) {
  const buf = Buffer.alloc(size);
  for (let i = 0; i < size; i += 1) buf[i] = (i * 31 + seed) % 251;
  return buf;
}

function startServer(t) {
  const child = spawn(process.execPath, [FIXTURE], { stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => child.kill('SIGKILL'));
  return new Promise((resolve, reject) => {
    let buf = '';
    const onData = (d) => {
      buf += d;
      const m = /READY (\d+)/.exec(buf);
      if (m) {
        child.stdout.off('data', onData);
        resolve(Number(m[1]));
      }
    };
    child.stdout.on('data', onData);
    child.on('error', reject);
    child.on('exit', (code) => reject(new Error(`fixture server 提前退出 code=${code}`)));
  });
}

function urlFor(port, seed, size, { ignoreRange = false, md5 = '' } = {}) {
  const q = new URLSearchParams();
  if (ignoreRange) q.set('ignore', '1');
  if (md5) q.set('md5', md5);
  const qs = q.toString();
  return `http://127.0.0.1:${port}/data/${seed}/${size}${qs ? `?${qs}` : ''}`;
}

function tmpDirFor(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hmd-integrity-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeLocal(dir, data, name = 'artifact.dmg') {
  const file = path.join(dir, name);
  fs.writeFileSync(file, data);
  return file;
}

test('parseCurlHeaders 取最后一个状态块(跨重定向)', () => {
  const text = [
    'HTTP/1.1 302 Found',
    'Location: /next',
    '',
    'HTTP/1.1 206 Partial Content',
    'Content-Length: 4',
    'Content-Range: bytes 0-3/9',
    '',
  ].join('\r\n');
  assert.deepEqual(parseCurlHeaders(text), {
    status: 206,
    headers: { 'content-length': '4', 'content-range': 'bytes 0-3/9' },
  });
});

test('支持 Range(206):探测只取 4MB 并与本地逐字节一致', async (t) => {
  const tmpDir = tmpDirFor(t);
  const size = RANGE_BYTES + 12345;
  const data = makePayload(size);
  const file = writeLocal(tmpDir, data);
  const port = await startServer(t);
  const res = verifyRemoteBinary({
    url: urlFor(port, 7, size), filePath: file, label: 'test dmg', tmpDir, log: () => {},
  });
  assert.equal(res.method, 'range');
  assert.equal(res.verifiedBytes, RANGE_BYTES);
  assert.deepEqual(fs.readdirSync(tmpDir).filter((f) => f.startsWith('hmd-')), []);
});

test('支持 Range(206):首 4MB 不一致必须报错', async (t) => {
  const tmpDir = tmpDirFor(t);
  const size = RANGE_BYTES + 12345;
  const data = makePayload(size);
  const tampered = Buffer.from(data);
  tampered[100] = (tampered[100] + 1) % 256;
  const file = writeLocal(tmpDir, tampered);
  const port = await startServer(t);
  assert.throws(() => verifyRemoteBinary({
    url: urlFor(port, 7, size), filePath: file, label: 'test dmg', tmpDir, log: () => {},
  }), /逐字节不一致/);
});

test('忽略 Range(200):退化为整包 sha256 校验并通过', async (t) => {
  const tmpDir = tmpDirFor(t);
  const size = RANGE_BYTES + 54321;
  const data = makePayload(size);
  const file = writeLocal(tmpDir, data);
  const port = await startServer(t);
  const res = verifyRemoteBinary({
    url: urlFor(port, 7, size, { ignoreRange: true }), filePath: file, label: 'test dmg', tmpDir, log: () => {},
  });
  assert.equal(res.method, 'full-sha256');
  assert.equal(res.verifiedBytes, size);
  assert.deepEqual(fs.readdirSync(tmpDir).filter((f) => f.startsWith('hmd-')), []);
});

test('忽略 Range(200)+Content-MD5 一致:零额外下载直接通过', async (t) => {
  const tmpDir = tmpDirFor(t);
  const size = 5 * 1024 * 1024;
  const data = makePayload(size);
  const file = writeLocal(tmpDir, data);
  const port = await startServer(t);
  const res = verifyRemoteBinary({
    url: urlFor(port, 7, size, { ignoreRange: true, md5: 'ok' }), filePath: file, label: 'test dmg', tmpDir, log: () => {},
  });
  assert.equal(res.method, 'content-md5');
  assert.equal(res.verifiedBytes, size);
  assert.deepEqual(fs.readdirSync(tmpDir).filter((f) => f.startsWith('hmd-')), []);
});

test('忽略 Range(200)+Content-MD5 不符:回退整包 sha256 并通过', async (t) => {
  const tmpDir = tmpDirFor(t);
  const size = RANGE_BYTES + 1024;
  const data = makePayload(size);
  const file = writeLocal(tmpDir, data);
  const port = await startServer(t);
  const res = verifyRemoteBinary({
    url: urlFor(port, 7, size, { ignoreRange: true, md5: 'bad' }), filePath: file, label: 'test dmg', tmpDir, log: () => {},
  });
  assert.equal(res.method, 'full-sha256');
});

test('忽略 Range(200):整包 sha256 不一致必须报错', async (t) => {
  const tmpDir = tmpDirFor(t);
  const size = RANGE_BYTES + 54321;
  const data = makePayload(size);
  const tampered = Buffer.from(data);
  tampered[size - 1] = (tampered[size - 1] + 1) % 256;
  const file = writeLocal(tmpDir, tampered);
  const port = await startServer(t);
  assert.throws(() => verifyRemoteBinary({
    url: urlFor(port, 7, size, { ignoreRange: true }), filePath: file, label: 'test dmg', tmpDir, log: () => {},
  }), /整包 sha256/);
});

test('忽略 Range(200):对象大小与本地不符时立即报错', async (t) => {
  const tmpDir = tmpDirFor(t);
  const size = RANGE_BYTES + 100;
  const data = makePayload(size);
  const localSmaller = writeLocal(tmpDir, data.subarray(0, size - 1), 'other.dmg');
  const port = await startServer(t);
  assert.throws(() => verifyRemoteBinary({
    url: urlFor(port, 7, size, { ignoreRange: true }), filePath: localSmaller, label: 'test dmg', tmpDir, log: () => {},
  }), /对象大小/);
});

test('probeRange 在 200 整包时被 --max-filesize 截断,不落整包', async (t) => {
  const tmpDir = tmpDirFor(t);
  const size = 6 * 1024 * 1024;
  const port = await startServer(t);
  const probe = probeRange(urlFor(port, 7, size, { ignoreRange: true }), { probeBytes: 64 * 1024, tmpDir });
  assert.equal(probe.status, 200);
  assert.equal(probe.contentLength, size);
  assert.equal(fs.existsSync(probe.bodyPath), false);
  fs.rmSync(probe.headersPath, { force: true });
});

test('remoteObjectSize 读回 HEAD 大小', async (t) => {
  const port = await startServer(t);
  assert.equal(remoteObjectSize(urlFor(port, 7, 1024, { ignoreRange: true }), { timeoutMs: 5000 }), 1024);
});

test('remoteObjectSize 自动编码含空格的 URL(latest.json win 资产形态)', async (t) => {
  const port = await startServer(t);
  assert.equal(remoteObjectSize(`http://127.0.0.1:${port}/files/HunterMate Setup.exe`, { timeoutMs: 5000 }), 1024);
});
