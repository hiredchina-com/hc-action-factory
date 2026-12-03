import https from 'node:https';

const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;

function safeCode(error) {
  const code = String(error?.code || '');
  return /^[A-Z0-9_]+$/.test(code) ? code : null;
}

function requestJson(url, token, { requestImpl, timeoutMs }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let req;
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      callback(value);
    };
    const onTimeout = () => {
      const error = new Error('GitHub 请求超时');
      error.code = 'ETIMEDOUT';
      finish(reject, error);
      req?.destroy(error);
    };
    const deadline = setTimeout(onTimeout, timeoutMs);
    try {
      req = requestImpl(url, {
        method: 'GET',
        headers: {
          accept: 'application/vnd.github+json',
          authorization: `Bearer ${token}`,
          'user-agent': 'hmd-local-publish',
          'x-github-api-version': '2022-11-28',
        },
      }, (res) => {
        if (settled) return;
        const chunks = [];
        let size = 0;
        res.on('data', (chunk) => {
          if (settled) return;
          size += chunk.length;
          if (size > MAX_RESPONSE_BYTES) {
            const error = new Error('GitHub 响应过大');
            error.code = 'ERESPONSESIZE';
            finish(reject, error);
            req.destroy(error);
            return;
          }
          chunks.push(chunk);
        });
        res.on('error', (error) => {
          const safe = new Error('GitHub 响应读取失败');
          const code = safeCode(error);
          if (code) safe.code = code;
          finish(reject, safe);
        });
        res.on('end', () => {
          if (settled) return;
          const status = res.statusCode || 0;
          if (status < 200 || status >= 300) {
            const error = new Error('GitHub HTTP 错误');
            error.httpStatus = status;
            finish(reject, error);
            return;
          }
          try {
            finish(resolve, JSON.parse(Buffer.concat(chunks).toString('utf8')));
          } catch {
            const error = new Error('GitHub JSON 解析失败');
            error.code = 'EBADJSON';
            finish(reject, error);
          }
        });
      });
    } catch (error) {
      finish(reject, error);
      return;
    }
    req.on('error', (error) => {
      const safe = new Error('GitHub 请求失败');
      const code = safeCode(error);
      if (code) safe.code = code;
      finish(reject, safe);
    });
    req.setTimeout(timeoutMs, onTimeout);
    req.end();
  });
}

export function createGithubJson({
  repo,
  tokenProvider,
  requestImpl = https.request,
  timeoutMs = 60_000,
  attempts = 3,
  retryDelayMs = 250,
  sleepImpl = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}) {
  return async function ghJson(apiPath, trace) {
    const token = tokenProvider();
    const suffix = apiPath.startsWith('/repos/')
      ? apiPath
      : `/repos/${repo}/${apiPath.replace(/^\/+/, '')}`;
    const url = `https://api.github.com${suffix}`;
    const startedAt = Date.now();
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      try {
        return await requestJson(url, token, { requestImpl, timeoutMs });
      } catch (error) {
        const retryable = !error.httpStatus || error.httpStatus >= 500;
        if (attempt < attempts && retryable) {
          await sleepImpl(retryDelayMs * attempt);
          continue;
        }
        const details = [`elapsed=${Date.now() - startedAt}ms`, `attempts=${attempt}`];
        const code = safeCode(error);
        if (code) details.push(`code=${code}`);
        if (error.httpStatus != null) details.push(`status=${error.httpStatus}`);
        throw new Error(`${trace} 失败(${details.join(',')})`);
      }
    }
    throw new Error('unreachable');
  };
}
