#!/usr/bin/env node
/**
 * run-script-tests.mjs — 逐个运行仓库全部脚本测试并汇总（PR CI 用，无 secrets）
 *
 * 发现规则（与仓库历史命名一致）：
 *   scripts/*.test.mjs   与   scripts/test-*.mjs
 *
 * 逐个用当前 node 启动（非 node --test 聚合），单个失败/超时不掩盖其他测试；
 * 结束后打印汇总并以非 0 退出码报告失败。
 *
 * 用法:
 *   node scripts/run-script-tests.mjs [--dir <dir>] [--timeout-ms <n>]
 *
 * 退出码: 0 = 全部通过；1 = 存在失败/超时；2 = 参数错误或未发现测试
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');
export const DEFAULT_TESTS_DIR = path.join(REPO_ROOT, 'scripts');
export const DEFAULT_TIMEOUT_MS = 300_000; // 单个测试上限 5 分钟

/** 是否为脚本测试文件（scripts/*.test.mjs 或 scripts/test-*.mjs）。 */
export function isScriptTestFile(name) {
  if (!name.endsWith('.mjs')) return false;
  return name.endsWith('.test.mjs') || name.startsWith('test-');
}

/** 在目录中按名称排序发现测试文件（只取顶层普通文件）。 */
export function discoverScriptTests(dir = DEFAULT_TESTS_DIR) {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && isScriptTestFile(entry.name))
    .map((entry) => entry.name)
    .sort();
}

/**
 * 运行单个测试文件，输出直接继承到当前终端。
 * @returns {{name: string, status: 'pass'|'fail'|'timeout', code: number|null, durationMs: number, reason?: string}}
 */
export function runOneTest(name, dir, timeoutMs) {
  const file = path.join(dir, name);
  const started = Date.now();
  const res = spawnSync(process.execPath, [file], {
    cwd: REPO_ROOT,
    stdio: 'inherit',
    timeout: timeoutMs,
    killSignal: 'SIGKILL',
  });
  const durationMs = Date.now() - started;
  const timedOut = Boolean(res.error && res.error.code === 'ETIMEDOUT');
  if (timedOut) {
    return { name, status: 'timeout', code: null, durationMs, reason: `超时 ${timeoutMs}ms` };
  }
  if (res.error) {
    return { name, status: 'fail', code: null, durationMs, reason: res.error.message };
  }
  if (res.status === 0) {
    return { name, status: 'pass', code: 0, durationMs };
  }
  return {
    name,
    status: 'fail',
    code: res.status,
    durationMs,
    reason: res.signal ? `signal ${res.signal}` : `exit ${res.status}`,
  };
}

function parseArgs(argv) {
  let dir = DEFAULT_TESTS_DIR;
  let timeoutMs = DEFAULT_TIMEOUT_MS;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--dir') {
      const value = argv[++i];
      if (!value) throw new Error('--dir 需要参数');
      dir = path.resolve(value);
    } else if (arg === '--timeout-ms') {
      const value = Number(argv[++i]);
      if (!Number.isFinite(value) || value <= 0) throw new Error('--timeout-ms 需要正整数');
      timeoutMs = value;
    } else {
      throw new Error(`未知参数: ${arg}`);
    }
  }
  return { dir, timeoutMs };
}

function main(argv) {
  let dir;
  let timeoutMs;
  try {
    ({ dir, timeoutMs } = parseArgs(argv));
  } catch (err) {
    console.error(`错误: ${err.message}`);
    return 2;
  }
  let tests;
  try {
    tests = discoverScriptTests(dir);
  } catch (err) {
    console.error(`错误: 无法读取测试目录 ${dir}: ${err.message}`);
    return 2;
  }
  if (tests.length === 0) {
    console.error(`错误: 在 ${dir} 未发现任何脚本测试（*.test.mjs / test-*.mjs）`);
    return 2;
  }

  console.log(`发现 ${tests.length} 个脚本测试（${dir}），逐个运行：`);
  const results = [];
  for (let i = 0; i < tests.length; i++) {
    const name = tests[i];
    console.log(`\n=== [${i + 1}/${tests.length}] ${path.relative(REPO_ROOT, path.join(dir, name))} ===`);
    const result = runOneTest(name, dir, timeoutMs);
    const seconds = (result.durationMs / 1000).toFixed(1);
    if (result.status === 'pass') {
      console.log(`--- PASS ${name} (${seconds}s)`);
    } else {
      console.log(`--- ${result.status.toUpperCase()} ${name} (${result.reason}, ${seconds}s)`);
    }
    results.push(result);
  }

  const failed = results.filter((r) => r.status !== 'pass');
  console.log(
    `\n=== 脚本测试汇总: ${results.length - failed.length} 通过 / ${failed.length} 失败（共 ${results.length}）===`
  );
  if (failed.length > 0) {
    for (const r of failed) {
      console.log(`FAIL ${r.name}: ${r.reason} (${(r.durationMs / 1000).toFixed(1)}s)`);
    }
    return 1;
  }
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main(process.argv.slice(2)));
}
