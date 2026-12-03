import { execFileSync } from 'node:child_process';

const CHILD_TIMEOUT_MS = 60 * 1000;

export function sh(cmd, args, opts = {}) {
  const { trace, ...execOpts } = opts;
  const startedAt = Date.now();
  try {
    return execFileSync(cmd, args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: CHILD_TIMEOUT_MS,
      ...execOpts,
    });
  } catch (error) {
    if (!trace) throw error;
    const details = [`elapsed=${Date.now() - startedAt}ms`];
    if (error?.code != null) details.push(`code=${error.code}`);
    if (error?.status != null) details.push(`status=${error.status}`);
    if (error?.signal) details.push(`signal=${error.signal}`);
    // 只保留调用点白名单标签；spawnargs/stdout/stderr 可能含 token 或签名 URL。
    throw new Error(`${trace} 失败(${details.join(',')})`);
  }
}
