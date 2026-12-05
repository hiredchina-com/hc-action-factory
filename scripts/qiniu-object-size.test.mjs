import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { remoteContentLength } from './qiniu-object-size.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(SCRIPT_DIR, 'local-desktop-publish-integrity.fixture-server.mjs');

function startServer(t) {
  const child = spawn(process.execPath, [FIXTURE], { stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => child.kill('SIGKILL'));
  return new Promise((resolve, reject) => {
    let buf = '';
    const onData = (d) => {
      buf += d;
      const m = /READY (\d+)/.exec(buf);
      if (m) { child.stdout.off('data', onData); resolve(Number(m[1])); }
    };
    child.stdout.on('data', onData);
    child.on('error', reject);
    child.on('exit', (code) => reject(new Error(`fixture server 提前退出 code=${code}`)));
  });
}

test('HEAD 读回对象大小(含空格对象名需 URL 编码)', async (t) => {
  const port = await startServer(t);
  assert.equal(remoteContentLength(`http://127.0.0.1:${port}/files/HunterMate Setup.exe`, { timeoutMs: 5000 }), 1024);
});

test('对象不存在(404)返回 null', async (t) => {
  const port = await startServer(t);
  assert.equal(remoteContentLength(`http://127.0.0.1:${port}/missing`, { timeoutMs: 5000 }), null);
});

test('连接失败返回 null', () => {
  assert.equal(remoteContentLength('http://127.0.0.1:1/never', { timeoutMs: 2000 }), null);
});
