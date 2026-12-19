#!/usr/bin/env node
/**
 * check-workflow-syntax.mjs — .github/workflows/*.yml 静态检查（PR CI 用，无 secrets）
 *
 * 1) 用 js-yaml 解析每个 workflow（语法错误 / 重复 key 直接失败）
 * 2) 提取所有 job/step 的 run: 块，按 effective shell 判断：
 *    - 非 bash 类（pwsh / powershell / cmd / python）或 Windows runner 的默认 shell → 跳过
 *    - 其余（bash / sh / 默认 Linux-mac shell）→ 用 `bash -n` 做语法检查
 *
 * 用法:
 *   node scripts/check-workflow-syntax.mjs                 # 默认 .github/workflows
 *   node scripts/check-workflow-syntax.mjs <dir|file>...   # 指定目录或文件
 *
 * 退出码: 0 = 全部通过；1 = 存在 YAML/bash 语法错误；2 = 参数错误
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { load } from 'js-yaml';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');
export const DEFAULT_WORKFLOWS_DIR = path.join(REPO_ROOT, '.github', 'workflows');

// GitHub runner 上非 bash 的 shell 关键字（首词匹配）。
const NON_BASH_SHELL_RE = /^(pwsh|powershell|cmd|python)(\b|$)/i;

function shellString(shell) {
  if (shell == null) return null;
  if (typeof shell !== 'string') return String(shell);
  const trimmed = shell.trim();
  return trimmed === '' ? null : trimmed;
}

/**
 * 判断给定 shell 字符串是否需要做 bash -n。
 * null → 调用方已解析为平台默认 shell；动态表达式（${{ ... }}）中若含 pwsh/powershell 则跳过，
 * 其余动态表达式按 bash 处理（宁可检查，不漏检）。
 */
export function isBashCompatibleShell(shell) {
  const s = shellString(shell);
  if (s == null) return true;
  const lower = s.toLowerCase();
  if (lower.includes('${{')) {
    if (/pwsh|powershell/.test(lower)) return false;
    if (/^(cmd|python)\b/.test(lower)) return false;
    return true;
  }
  return !NON_BASH_SHELL_RE.test(lower);
}

function matrixMayTargetWindows(job) {
  const matrix = job && job.strategy && job.strategy.matrix;
  if (!matrix || typeof matrix !== 'object') return false;
  const json = JSON.stringify(matrix);
  return /windows/i.test(json);
}

/** 解析 job 在未显式指定 shell 时的默认 shell（Windows runner 默认 pwsh，其余默认 bash）。 */
export function defaultShellForJob(job) {
  const runsOn = job && job['runs-on'];
  const values = Array.isArray(runsOn) ? runsOn : [runsOn];
  const isWindows =
    values.some((v) => /windows/i.test(String(v ?? ''))) || matrixMayTargetWindows(job);
  return isWindows ? 'pwsh' : null; // null = 默认 bash
}

function getDefaultsShell(scope) {
  if (!scope || typeof scope !== 'object') return null;
  const defaults = scope.defaults;
  if (!defaults || typeof defaults !== 'object') return null;
  const run = defaults.run;
  if (!run || typeof run !== 'object') return null;
  return shellString(run.shell);
}

/**
 * 从已解析的 workflow 文档中提取 run 块。
 * @returns {{jobId: string, stepIndex: number, stepName: string|null, shell: string|null, bashCheck: boolean, run: string}[]}
 */
export function collectRunBlocks(doc) {
  const blocks = [];
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return blocks;
  const workflowShell = getDefaultsShell(doc);
  const jobs = doc.jobs;
  if (!jobs || typeof jobs !== 'object' || Array.isArray(jobs)) return blocks;
  for (const [jobId, job] of Object.entries(jobs)) {
    if (!job || typeof job !== 'object' || Array.isArray(job)) continue;
    const jobShell = getDefaultsShell(job);
    const platformShell = defaultShellForJob(job);
    const steps = Array.isArray(job.steps) ? job.steps : [];
    for (let i = 0; i < steps.length; i++) {
      const step = steps[i];
      if (!step || typeof step !== 'object' || Array.isArray(step)) continue;
      if (!Object.prototype.hasOwnProperty.call(step, 'run')) continue;
      const run = step.run;
      const stepShell = shellString(step.shell);
      const effectiveShell = stepShell ?? jobShell ?? workflowShell ?? platformShell;
      const bashCheck = typeof run === 'string' && isBashCompatibleShell(effectiveShell);
      blocks.push({
        jobId,
        stepIndex: i,
        stepName: typeof step.name === 'string' ? step.name : null,
        shell: effectiveShell,
        bashCheck: bashCheck && typeof run === 'string',
        run: typeof run === 'string' ? run : String(run),
      });
    }
  }
  return blocks;
}

/** 对单个脚本跑 `bash -n`（stdin）。返回 { ok, stderr }。 */
export function bashSyntaxCheck(script) {
  const result = spawnSync('bash', ['-n'], { input: script, encoding: 'utf8' });
  if (result.error) {
    return { ok: false, stderr: `无法执行 bash -n: ${result.error.message}` };
  }
  return { ok: result.status === 0, stderr: (result.stderr || '').trim() };
}

/**
 * 检查一份 workflow 源码。
 * @returns {{file: string, errors: string[], checked: number, skipped: number, runBlocks: number}}
 */
export function checkWorkflowSource(source, file = '<memory>') {
  const report = { file, errors: [], checked: 0, skipped: 0, runBlocks: 0 };
  let doc;
  try {
    doc = load(source, { filename: file });
  } catch (err) {
    report.errors.push(`YAML 解析失败: ${err && err.message ? err.message : String(err)}`);
    return report;
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    report.errors.push('YAML 顶层不是 mapping');
    return report;
  }

  for (const block of collectRunBlocks(doc)) {
    report.runBlocks += 1;
    if (!block.bashCheck) {
      report.skipped += 1;
      continue;
    }
    report.checked += 1;
    const res = bashSyntaxCheck(block.run);
    if (!res.ok) {
      const where = `${file}: job "${block.jobId}" steps[${block.stepIndex}]${
        block.stepName ? ` (${block.stepName})` : ''
      } shell=${block.shell ?? '(default bash)'}`;
      const detail = res.stderr ? res.stderr.split('\n').map((l) => `    ${l}`).join('\n') : '';
      report.errors.push(`bash -n 失败 @ ${where}${detail ? `\n${detail}` : ''}`);
    }
  }
  return report;
}

/** 展开 CLI 参数为文件列表（目录 → 其下 *.yml/*.yaml，按名称排序）。 */
export function resolveWorkflowFiles(inputs = [DEFAULT_WORKFLOWS_DIR]) {
  const files = [];
  for (const input of inputs) {
    const resolved = path.resolve(input);
    let stat;
    try {
      stat = fs.statSync(resolved);
    } catch {
      throw new Error(`路径不存在: ${input}`);
    }
    if (stat.isDirectory()) {
      const names = fs
        .readdirSync(resolved)
        .filter((n) => /\.ya?ml$/.test(n))
        .sort();
      for (const name of names) files.push(path.join(resolved, name));
    } else if (stat.isFile()) {
      files.push(resolved);
    }
  }
  return files;
}

/** 检查一组 workflow 文件，返回汇总。 */
export function checkWorkflowFiles(files) {
  const reports = [];
  for (const file of files) {
    const source = fs.readFileSync(file, 'utf8');
    reports.push(checkWorkflowSource(source, path.relative(REPO_ROOT, file) || file));
  }
  return {
    files: files.length,
    checked: reports.reduce((n, r) => n + r.checked, 0),
    skipped: reports.reduce((n, r) => n + r.skipped, 0),
    errors: reports.flatMap((r) => r.errors),
    reports,
  };
}

function main(argv) {
  let files;
  try {
    files = resolveWorkflowFiles(argv.length ? argv : [DEFAULT_WORKFLOWS_DIR]);
  } catch (err) {
    console.error(`错误: ${err.message}`);
    return 2;
  }
  if (files.length === 0) {
    console.error('错误: 未找到任何 workflow 文件');
    return 2;
  }
  const summary = checkWorkflowFiles(files);
  if (summary.errors.length > 0) {
    for (const e of summary.errors) console.error(`✗ ${e}`);
    console.error(
      `\nFAIL: ${files.length} 个 workflow 中检测到 ${summary.errors.length} 个错误（已检查 ${summary.checked} 个 bash run 块，跳过 ${summary.skipped} 个非 bash run 块）`
    );
    return 1;
  }
  console.log(
    `ok - ${files.length} 个 workflow，${summary.checked} 个 bash run 块通过 bash -n，跳过 ${summary.skipped} 个非 bash run 块`
  );
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main(process.argv.slice(2)));
}
