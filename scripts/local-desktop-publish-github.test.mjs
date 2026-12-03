import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createServer, request as httpRequest } from 'node:http';
import { Readable } from 'node:stream';
import { createGithubJson } from './local-desktop-publish-github.mjs';

function requestSequence(steps, calls) {
  return (url, options, callback) => {
    calls.push({ url, options });
    const req = new EventEmitter();
    req.setTimeout = (ms, onTimeout) => {
      req.timeout = { ms, onTimeout };
    };
    req.destroy = (error) => queueMicrotask(() => req.emit('error', error));
    req.end = () => {
      const step = steps.shift();
      assert.ok(step, '请求次数超过预期');
      if (step.timeout) {
        queueMicrotask(() => req.timeout.onTimeout());
        return;
      }
      if (step.error) {
        queueMicrotask(() => req.emit('error', step.error));
        return;
      }
      const res = Readable.from([Buffer.from(step.body ?? '{}')]);
      res.statusCode = step.status ?? 200;
      queueMicrotask(() => callback(res));
    };
    return req;
  };
}

function fixture(steps, overrides = {}) {
  const calls = [];
  const sleeps = [];
  const marker = 'marker-token-never-log';
  let tokenCalls = 0;
  const ghJson = createGithubJson({
    repo: 'hiredchina-com/hc-action-factory',
    tokenProvider: () => {
      tokenCalls += 1;
      return marker;
    },
    requestImpl: requestSequence(steps, calls),
    sleepImpl: async (ms) => { sleeps.push(ms); },
    ...overrides,
  });
  return { ghJson, calls, sleeps, marker, tokenCalls: () => tokenCalls };
}

test('Node HTTPS GET 使用正确 API 路径与请求头', async () => {
  const f = fixture([{ body: '{"workflow_runs":[{"id":42}]}' }]);
  const result = await f.ghJson('actions/runs?per_page=10', 'github actions/runs');
  assert.equal(result.workflow_runs[0].id, 42);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].url, 'https://api.github.com/repos/hiredchina-com/hc-action-factory/actions/runs?per_page=10');
  assert.equal(f.calls[0].options.method, 'GET');
  assert.equal(f.calls[0].options.headers.authorization, `Bearer ${f.marker}`);
  assert.equal(f.tokenCalls(), 1);
});

test('瞬时超时最多重试两次后成功并采用有界退避', async () => {
  const f = fixture([
    { error: Object.assign(new Error('secret transport detail'), { code: 'ETIMEDOUT' }) },
    { error: Object.assign(new Error('secret transport detail'), { code: 'ETIMEDOUT' }) },
    { body: '{"ok":true}' },
  ]);
  assert.deepEqual(await f.ghJson('actions/runs', 'github actions/runs'), { ok: true });
  assert.equal(f.calls.length, 3);
  assert.deepEqual(f.sleeps, [250, 500]);
  assert.equal(f.tokenCalls(), 1);
});

test('持续超时错误只保留安全诊断且不泄露传输正文', async () => {
  const marker = 'marker-token-never-log';
  const f = fixture(Array.from({ length: 3 }, () => ({
    error: Object.assign(new Error(`Bearer ${marker}`), { code: 'ETIMEDOUT' }),
  })));
  await assert.rejects(
    f.ghJson('actions/runs', 'github actions/runs'),
    (error) => {
      assert.match(error.message, /^github actions\/runs 失败\(elapsed=\d+ms,attempts=3,code=ETIMEDOUT\)$/);
      assert.doesNotMatch(error.message, /marker-token-never-log|Bearer/);
      return true;
    },
  );
  assert.equal(f.calls.length, 3);
});

test('HTTP 401 不重试且不泄露响应正文', async () => {
  const f = fixture([{ status: 401, body: '{"message":"marker-token-never-log"}' }]);
  await assert.rejects(
    f.ghJson('actions/runs', 'github actions/runs'),
    (error) => {
      assert.match(error.message, /attempts=1,status=401/);
      assert.doesNotMatch(error.message, /marker-token-never-log/);
      return true;
    },
  );
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.sleeps, []);
});

test('坏 JSON 不泄露响应片段', async () => {
  const f = fixture([{ body: 'not-json-marker-token-never-log' }], { attempts: 1 });
  await assert.rejects(
    f.ghJson('actions/runs', 'github actions/runs'),
    (error) => {
      assert.match(error.message, /attempts=1,code=EBADJSON/);
      assert.doesNotMatch(error.message, /not-json-marker-token-never-log/);
      return true;
    },
  );
});

test('真实超时回调经过统一脱敏错误路径', async () => {
  const f = fixture([{ timeout: true }], { attempts: 1 });
  await assert.rejects(
    f.ghJson('actions/runs', 'github actions/runs'),
    /attempts=1,code=ETIMEDOUT/,
  );
});

test('真实 Node 慢速分块响应也受单次总 deadline 限制', async (t) => {
  let interval;
  const server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    let chunks = 0;
    interval = setInterval(() => {
      res.write(' ');
      chunks += 1;
      if (chunks === 5) {
        clearInterval(interval);
        res.end('{"ok":true}');
      }
    }, 50);
    res.on('close', () => clearInterval(interval));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    clearInterval(interval);
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  const { port } = server.address();
  const f = fixture([], {
    requestImpl: (url, options, callback) => httpRequest(`http://127.0.0.1:${port}/`, options, callback),
    timeoutMs: 120,
    attempts: 1,
  });
  await assert.rejects(
    f.ghJson('actions/runs', 'github actions/runs'),
    /attempts=1,code=ETIMEDOUT/,
  );
});
