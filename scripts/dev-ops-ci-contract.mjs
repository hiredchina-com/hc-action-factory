#!/usr/bin/env node
/**
 * dev-ops-ci-contract.mjs — dev-ops private PR CI 的固定输入/状态合同。
 *
 * 边界:
 * - 只消费 client_payload 的 repository / sha，并可选校验 ref_name(仅当不可信
 *   数据做形状检查,不输出、不拼接进 shell、不用于 checkout)。
 * - payload 里的 params / install / scripts / verify 等字段一律忽略,命令固定
 *   在本仓库 workflow 中。
 * - 最终聚合状态唯一且 fail-safe: validate 未成功绝不写状态; 只有 begin 与 ci
 *   都 success 才 success, 任一 failure 为 failure, 其余(取消/跳过/超时)为 error。
 */
import fs from 'node:fs';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

export const ALLOWED_REPOSITORY = 'hiredchina-com/dev-ops';
export const STATUS_CONTEXT = 'factory/dev-ops-ci';
export const SHA_RE = /^[0-9a-f]{40}$/;
export const REF_NAME_RE = /^[A-Za-z0-9._/-]{1,200}$/;

/**
 * 校验 repository_dispatch client_payload。
 * 错误信息只描述固定规则,不包含调用方提供的值。
 */
export function validatePayload(raw) {
  let payload = raw;
  if (typeof raw === 'string') {
    try {
      payload = JSON.parse(raw);
    } catch {
      return { ok: false, error: 'client_payload must be valid JSON' };
    }
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { ok: false, error: 'client_payload must be an object' };
  }
  if (payload.repository !== ALLOWED_REPOSITORY) {
    return { ok: false, error: `repository must equal ${ALLOWED_REPOSITORY}` };
  }
  if (typeof payload.sha !== 'string' || !SHA_RE.test(payload.sha)) {
    return { ok: false, error: 'sha must be exactly 40 lowercase hex characters' };
  }
  if (payload.ref_name !== undefined) {
    const ref = payload.ref_name;
    if (
      typeof ref !== 'string' ||
      !REF_NAME_RE.test(ref) ||
      ref.includes('..') ||
      ref.startsWith('-')
    ) {
      return { ok: false, error: 'ref_name has invalid shape' };
    }
  }
  return { ok: true, repository: ALLOWED_REPOSITORY, sha: payload.sha };
}

/**
 * 由各 job 结果推导唯一聚合状态。
 * validate 非 success 时 report=false(不向未验证目标写状态)。
 */
export function resolveFinalState({ validate, begin, ci } = {}) {
  if (validate !== 'success') {
    return { report: false, state: 'error', description: 'dev-ops-ci: not reported' };
  }
  if (begin === 'success' && ci === 'success') {
    return { report: true, state: 'success', description: 'dev-ops-ci: success' };
  }
  if (begin === 'failure' || ci === 'failure') {
    return { report: true, state: 'failure', description: 'dev-ops-ci: failure' };
  }
  return { report: true, state: 'error', description: 'dev-ops-ci: error' };
}

function writeOutputs(values, file = process.env.GITHUB_OUTPUT) {
  const text = Object.entries(values)
    .map(([key, value]) => `${key}=${value}`)
    .join('\n');
  if (file) fs.appendFileSync(file, `${text}\n`);
  else process.stdout.write(`${text}\n`);
}

function runValidateCli() {
  const raw = process.env.PAYLOAD_JSON;
  if (typeof raw !== 'string') {
    console.error('✗ dev-ops-ci payload rejected: missing PAYLOAD_JSON');
    return 1;
  }
  const result = validatePayload(raw);
  if (!result.ok) {
    console.error(`✗ dev-ops-ci payload rejected: ${result.error}`);
    return 1;
  }
  writeOutputs({ repository: result.repository, sha: result.sha });
  console.log('dev-ops-ci payload valid');
  return 0;
}

function runResolveStateCli() {
  const result = resolveFinalState({
    validate: process.env.VALIDATE_RESULT,
    begin: process.env.BEGIN_RESULT,
    ci: process.env.CI_RESULT,
  });
  writeOutputs({
    report: String(result.report),
    state: result.state,
    description: result.description,
  });
  console.log(`dev-ops-ci final state: ${result.state} (report=${result.report})`);
  return 0;
}

function main(argv) {
  const command = argv[0];
  if (command === 'validate') return runValidateCli();
  if (command === 'resolve-state') return runResolveStateCli();
  console.error('usage: dev-ops-ci-contract.mjs <validate|resolve-state>');
  return 2;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  process.exit(main(process.argv.slice(2)));
}
