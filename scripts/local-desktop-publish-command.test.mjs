import test from 'node:test';
import assert from 'node:assert/strict';
import { sh } from './local-desktop-publish-command.mjs';

test('成功调用保持原有 stdout 返回契约', () => {
  const out = sh(process.execPath, ['-e', 'process.stdout.write("ok")'], {
    trace: 'gh api actions/runs/42',
  });
  assert.equal(out, 'ok');
});

test('失败日志只有白名单操作标签,不泄露参数或 stderr', () => {
  const marker = 'marker-token-never-log';
  let error;
  try {
    sh(process.execPath, ['-e', `process.stderr.write(${JSON.stringify(marker)}); process.exit(23)`], {
      trace: 'gh auth token artifact=42 phase=initial',
    });
  } catch (caught) {
    error = caught;
  }
  assert.ok(error);
  assert.match(error.message, /^gh auth token artifact=42 phase=initial 失败\(elapsed=\d+ms,status=23\)$/);
  assert.doesNotMatch(error.message, /marker-token-never-log|Bearer|spawnargs|SAS/);
  assert.equal(error.spawnargs, undefined);
  assert.equal(error.stdout, undefined);
  assert.equal(error.stderr, undefined);
});

test('超时日志保留诊断码和信号,不泄露模拟 SAS 参数', () => {
  const marker = 'https://invalid.example/download?sig=secret-sas';
  let error;
  try {
    sh(process.execPath, ['-e', `setTimeout(() => {}, 5000); void ${JSON.stringify(marker)}`], {
      timeout: 50,
      trace: 'gh api actions/runs/42/artifacts',
    });
  } catch (caught) {
    error = caught;
  }
  assert.ok(error);
  assert.match(error.message, /^gh api actions\/runs\/42\/artifacts 失败\(elapsed=\d+ms,code=ETIMEDOUT,signal=SIGTERM\)$/);
  assert.doesNotMatch(error.message, /secret-sas|invalid\.example|Bearer/);
});
