#!/usr/bin/env node
// release-gate 契约自测(F2/F6):
//   ③ 回读预算下限(含 mirror npm pack 重试预算)≥ runbook 记录的 npm 可见延迟(75s+)
//   ④ 上传超时落盘确认(PR #12/#14)在 mirror/hmh 两脚本中固化
//   ⑥ cdn_mirror 硬门:无 job 级 continue-on-error、rc=2 仅告警、rc=1 红、
//      latest.json 版本读回不符即红、finalize 纳入 cdn_mirror 结果并标 failure
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/pnpm-release.yml'), 'utf8');
const mirrorScript = fs.readFileSync(path.join(ROOT, 'scripts/qiniu-release-mirror.mjs'), 'utf8');
const hmhScript = fs.readFileSync(path.join(ROOT, 'scripts/qiniu-hmh-release.mjs'), 'utf8');

function jobBlock(source, name) {
  const marker = `\n  ${name}:\n`;
  const start = source.indexOf(marker);
  assert(start >= 0, `job ${name} exists`);
  const pattern = /\n  [A-Za-z0-9_-]+:\n/g;
  pattern.lastIndex = start + marker.length;
  const next = pattern.exec(source);
  return source.slice(start, next ? next.index : source.length);
}

function stepBlock(source, name) {
  const marker = `      - name: ${name}\n`;
  const start = source.indexOf(marker);
  assert(start >= 0, `step ${name} exists`);
  const next = source.indexOf('\n      - name: ', start + marker.length);
  return source.slice(start, next < 0 ? source.length : next);
}

function stepRun(source, name) {
  const block = stepBlock(source, name);
  const marker = '        run: |\n';
  const start = block.indexOf(marker);
  assert(start >= 0, `step ${name} has a run block`);
  const out = [];
  for (const line of block.slice(start + marker.length).split('\n')) {
    if (line.trim() && !line.startsWith('          ')) break;
    out.push(line.startsWith('          ') ? line.slice(10) : '');
  }
  while (out.length && out[out.length - 1] === '') out.pop();
  return out.join('\n');
}

// ---------- ③ 回读预算下限(含 mirror registry pack 重试) ----------
const RUNBOOK_NPM_VISIBILITY_DELAY_SEC = 75; // release-runbook/SKILL.md: npm 可见延迟可达 75s+
const LEGACY_READBACK_BUDGET_SEC = 60;       // 12-18 run 50242004484: 12×5s 超时

const mirrorAttempts = Number(mirrorScript.match(/const ATTEMPTS = (\d+);/)?.[1]);
assert.ok(mirrorAttempts >= 24, `mirror registry pack attempts >= 24 (got ${mirrorAttempts})`);
assert.match(mirrorScript, /Math\.min\(5000 \* attempt, 30_000\)/, 'mirror pack retry uses linear backoff 5s->30s');
let mirrorBudgetSec = 0;
for (let attempt = 1; attempt <= mirrorAttempts; attempt++) {
  mirrorBudgetSec += Math.min(attempt * 5, 30);
}
assert.ok(mirrorBudgetSec >= RUNBOOK_NPM_VISIBILITY_DELAY_SEC,
  `mirror pack retry budget ${mirrorBudgetSec}s covers runbook visibility delay >= ${RUNBOOK_NPM_VISIBILITY_DELAY_SEC}s`);
assert.ok(mirrorBudgetSec > LEGACY_READBACK_BUDGET_SEC,
  `mirror pack retry budget ${mirrorBudgetSec}s exceeds the legacy 60s budget`);
console.log(`ok - mirror registry pack retry budget ${mirrorBudgetSec}s >= runbook ${RUNBOOK_NPM_VISIBILITY_DELAY_SEC}s`);

// ---------- ④ 上传超时落盘确认固化(PR #12/#14) ----------
for (const [label, source] of [['qiniu-release-mirror', mirrorScript], ['qiniu-hmh-release', hmhScript]]) {
  assert.match(source, /export function uploadTimeoutSec/, `${label} exports uploadTimeoutSec`);
  assert.match(source, /export async function confirmUploadLanded/, `${label} exports confirmUploadLanded`);
  assert.match(source, /export async function verifyObjectLanded/, `${label} exports verifyObjectLanded`);
  assert.match(source, /UPLOAD_MAX_TIMEOUT_SEC = 900/, `${label} timeout upper bound 900s`);
  assert.match(source, /UPLOAD_MIN_RATE_BYTES_PER_SEC = 16 \* 1024/, `${label} timeout estimated at 16KB/s`);
  assert.match(source, /confirmedAfterFailure/, `${label} returns confirmedAfterFailure for timeout-then-landed`);
  assert.match(source, /if \(check\.confirmed\)/, `${label} treats landed object as upload success`);
  assert.match(source, /未确认落盘,继续下一次/, `${label} keeps retrying when object is not confirmed landed`);
}
console.log('ok - upload timeout landed-confirmation contract present in mirror and hmh uploaders');

// ---------- ⑥ cdn_mirror 硬门:静态契约 ----------
const cdnJob = jobBlock(workflow, 'cdn_mirror');
const cdnHeader = cdnJob.slice(0, cdnJob.indexOf('\n    steps:\n'));
assert(cdnHeader.length > 0, 'cdn_mirror has a steps section');
assert.equal(/continue-on-error/.test(cdnHeader), false, 'cdn_mirror job is a hard gate: no job-level continue-on-error');
assert.match(cdnHeader, /needs: \[detect, publish, hunter-mate-publish\]/, 'cdn_mirror waits for publish jobs');
assert.match(cdnHeader, /fromJSON\(inputs\.params_json\)\.cdn_mirror != null/, 'cdn_mirror only runs when configured');
assert.match(cdnHeader, /needs\.publish\.result == 'success'/, 'non-hunter-mate mirror waits for publish success');
assert.match(cdnHeader, /needs\.hunter-mate-publish\.result == 'success'/, 'hunter-mate mirror waits for publish success');
const cdnCoe = [...cdnJob.matchAll(/continue-on-error:\s*true/g)];
assert.equal(cdnCoe.length, 1, 'only the tunnel setup step may remain continue-on-error');
const tunnelBlock = stepBlock(cdnJob, 'Setup cloudflared & SSH tunnel to JP (qiniu upload relay)');
assert.match(tunnelBlock, /continue-on-error:\s*true/, 'tunnel setup stays best-effort fallback to direct');
assert.equal((tunnelBlock.match(/continue-on-error:\s*true/g) || []).length, 1);

const mirrorStepBlock = stepBlock(cdnJob, 'npm pack + upload + prune + refresh');
const mirrorStepRun = stepRun(cdnJob, 'npm pack + upload + prune + refresh');
assert.match(mirrorStepBlock, /QINIU_ACCESS_KEY: \$\{\{ secrets\.QINIU_ACCESS_KEY \}\}/);
assert.match(mirrorStepBlock, /QINIU_SECRET_KEY: \$\{\{ secrets\.QINIU_SECRET_KEY \}\}/);
assert.equal(/echo[^\n]*secrets\./i.test(mirrorStepBlock), false, 'secrets must never be echoed');
assert.match(mirrorStepRun, /set -euo pipefail/);
assert.match(mirrorStepRun, /if node qiniu-release-mirror\.mjs \\/);
assert.equal(/^\s*node qiniu-release-mirror\.mjs/m.test(mirrorStepRun), false,
  'mirror script must be invoked via if/else so rc=2 is captured under bash -e');
assert.match(mirrorStepRun, /if \[ "\$rc" -eq 2 \]; then\s*\n\s*echo "::warning::cdn_mirror/, 'rc=2 degraded warns but stays green');
assert.match(mirrorStepRun, /elif \[ "\$rc" -ne 0 \]; then\s*\n\s*exit "\$rc"/, 'hard failures fail the job');
assert.match(mirrorStepRun, /未配置 QINIU_ACCESS_KEY\/QINIU_SECRET_KEY Secrets,CDN 镜像硬门失败/, 'missing secrets fail closed');
assert.match(mirrorStepRun, /latest\.json 版本读回/, 'post-upload readback compares latest.json version');
assert.match(mirrorStepRun, /jq -r '\.version \/\/ empty'/, 'readback parses latest.json .version');

const finalizeJob = jobBlock(workflow, 'finalize');
assert.match(finalizeJob, /needs: \[[^\]]*\bcdn_mirror\b[^\]]*\]/, 'finalize waits for cdn_mirror');
assert.match(finalizeJob, /CDN_MIRROR: \$\{\{ needs\.cdn_mirror\.result \}\}/);
const stateScript = stepRun(finalizeJob, 'Resolve final state');
assert.match(stateScript, /"\$CDN_MIRROR" == "failure"/, 'cdn_mirror failure maps to finalize failure');
assert.match(stateScript, /"\$CDN_MIRROR" == "success" \|\| "\$CDN_MIRROR" == "skipped"/, 'success requires mirror success or skipped');
assert.match(finalizeJob, /mirror=\$\{\{ needs\.cdn_mirror\.result \}\}/, 'status description records mirror result');
console.log('ok - cdn_mirror is a hard gate wired into finalize state');

// ---------- ⑥ finalize 状态机运行期验证 ----------
function runState(env) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'finalize-state-'));
  const output = path.join(work, 'github-output');
  fs.writeFileSync(output, '');
  const result = spawnSync('/bin/bash', ['-euo', 'pipefail', '-c', stateScript], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GITHUB_OUTPUT: output,
      TARGET: 'hiredchina-com/hunter-mate',
      DETECT: 'success',
      PUBLISH: 'skipped',
      HM_BUILD: 'success',
      HM_PUBLISH: 'success',
      RELEASE: 'success',
      CDN_MIRROR: 'success',
      ...env,
    },
    timeout: 30_000,
  });
  const outputs = Object.fromEntries(fs.readFileSync(output, 'utf8').split('\n').filter(Boolean).map((line) => {
    const index = line.indexOf('=');
    return [line.slice(0, index), line.slice(index + 1)];
  }));
  fs.rmSync(work, { recursive: true, force: true });
  return { result, outputs };
}
{
  let { result, outputs } = runState({});
  assert.equal(result.status, 0, result.stderr);
  assert.equal(outputs.state, 'success');
  assert.equal(outputs.emoji, '[OK]');

  ({ result, outputs } = runState({ CDN_MIRROR: 'failure' }));
  assert.equal(result.status, 0, result.stderr);
  assert.equal(outputs.state, 'failure', 'hunter-mate mirror failure must fail the release status');
  assert.equal(outputs.emoji, '[FAIL]');

  ({ result, outputs } = runState({ CDN_MIRROR: 'skipped' }));
  assert.equal(outputs.state, 'success', 'mirror skipped (not configured) must stay green');

  ({ result, outputs } = runState({ CDN_MIRROR: 'cancelled' }));
  assert.equal(outputs.state, 'error');
  assert.equal(outputs.emoji, '[CANCEL]');

  ({ result, outputs } = runState({
    TARGET: 'hiredchina-com/chromepilot', HM_BUILD: 'skipped', HM_PUBLISH: 'skipped', PUBLISH: 'success', CDN_MIRROR: 'failure',
  }));
  assert.equal(outputs.state, 'failure', 'non-hunter-mate mirror failure must fail the release status');

  ({ result, outputs } = runState({
    TARGET: 'hiredchina-com/chromepilot', HM_BUILD: 'skipped', HM_PUBLISH: 'skipped', PUBLISH: 'success', CDN_MIRROR: 'success',
  }));
  assert.equal(outputs.state, 'success');

  ({ result, outputs } = runState({
    TARGET: 'hiredchina-com/chromepilot', HM_BUILD: 'skipped', HM_PUBLISH: 'skipped', PUBLISH: 'success', RELEASE: 'skipped', CDN_MIRROR: 'skipped',
  }));
  assert.equal(outputs.state, 'success');
}
console.log('ok - finalize maps cdn_mirror failure to failure while keeping normal releases green');

// ---------- ⑥ cdn_mirror 步骤运行期验证(bash -e + stub node/curl/sleep) ----------
const stepDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cdn-mirror-step-'));
try {
  const binDir = path.join(stepDir, 'bin');
  fs.mkdirSync(path.join(stepDir, 'packages/cli'), { recursive: true });
  fs.mkdirSync(binDir);
  fs.writeFileSync(path.join(stepDir, 'packages/cli/package.json'), JSON.stringify({ name: '@hunter-mate/cli', version: '0.1.48' }));
  const nodeLog = path.join(stepDir, 'node.log');
  const curlLog = path.join(stepDir, 'curl.log');
  const curlCount = path.join(stepDir, 'curl.count');
  const sleepLog = path.join(stepDir, 'sleep.log');
  fs.writeFileSync(path.join(binDir, 'node'), [
    '#!/bin/sh',
    'if [ "$1" = "-p" ]; then printf \'%s\\n\' "@hunter-mate/cli"; exit 0; fi',
    `printf '%s\\n' "$*" >> "$NODE_LOG"`,
    'exit "$STUB_RC"',
    '',
  ].join('\n'), { mode: 0o755 });
  fs.writeFileSync(path.join(binDir, 'curl'), [
    '#!/bin/sh',
    `printf '%s\\n' "$*" >> "$CURL_LOG"`,
    'n=0; [ -f "$CURL_COUNT_FILE" ] && n=$(cat "$CURL_COUNT_FILE")',
    'n=$((n+1)); printf \'%s\' "$n" > "$CURL_COUNT_FILE"',
    'v="$CURL_VERSION"',
    'if [ -n "${CURL_OLD_VERSION:-}" ] && [ -n "${CURL_SWITCH_AFTER:-}" ] && [ "$n" -le "$CURL_SWITCH_AFTER" ]; then v="$CURL_OLD_VERSION"; fi',
    'printf \'{"version":"%s"}\\n\' "$v"',
    '',
  ].join('\n'), { mode: 0o755 });
  fs.writeFileSync(path.join(binDir, 'sleep'), [
    '#!/bin/sh',
    `printf '%s\\n' "$*" >> "$SLEEP_LOG"`,
    'exit 0',
    '',
  ].join('\n'), { mode: 0o755 });
  const scriptPath = path.join(stepDir, 'mirror-step.sh');
  fs.writeFileSync(scriptPath, `${mirrorStepRun}\n`);
  const mirrorParam = {
    package_dir: 'packages/cli',
    bucket: 'hiredchina-npm-mirror',
    key_prefix: 'packages/hunter-mate-releases',
    keep: 3,
    base_url: 'https://npm.hiredchina.com',
  };
  const baseEnv = {
    ...process.env,
    PATH: `${binDir}${path.delimiter}${process.env.PATH}`,
    QINIU_ACCESS_KEY: 'test-ak',
    QINIU_SECRET_KEY: 'test-sk',
    MIRROR: JSON.stringify(mirrorParam),
    VERSION: '0.1.48',
    NODE_LOG: nodeLog,
    CURL_LOG: curlLog,
    CURL_COUNT_FILE: curlCount,
    SLEEP_LOG: sleepLog,
    CURL_VERSION: '0.1.48',
  };
  const resetLogs = () => {
    for (const file of [nodeLog, curlLog, sleepLog, curlCount]) fs.rmSync(file, { force: true });
  };
  const runStep = (stubRc, envOverrides = {}) => {
    resetLogs();
    return spawnSync('/bin/bash', ['-e', scriptPath], {
      cwd: stepDir,
      encoding: 'utf8',
      env: { ...baseEnv, STUB_RC: String(stubRc), ...envOverrides },
      timeout: 30_000,
    });
  };
  const lines = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean) : []);

  let res = runStep(0);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stdout.includes('::warning::'), false);
  assert.deepEqual(lines(nodeLog), [
    'qiniu-release-mirror.mjs --dir packages/cli --pack-spec @hunter-mate/cli@0.1.48 --version 0.1.48 --bucket hiredchina-npm-mirror --key-prefix packages/hunter-mate-releases --keep 3 --base-url https://npm.hiredchina.com',
  ]);
  assert.equal(lines(curlLog).length, 1, 'latest.json readback runs once on match');
  assert.match(lines(curlLog)[0], /https:\/\/npm\.hiredchina\.com\/packages\/hunter-mate-releases\/latest\.json\?ts=\d+/);
  assert.match(res.stdout, /CDN latest\.json 读回版本=0\.1\.48/);
  assert.equal(lines(sleepLog).length, 0);

  // rc=2(已知降级:清理 401/fusion 刷新失败)仅告警且仍做读回校验
  res = runStep(2);
  assert.equal(res.status, 0, `rc=2 should stay green: ${res.stderr}`);
  assert.match(res.stdout, /::warning::cdn_mirror 0\.1\.48 镜像完成但有降级项/);
  assert.equal(lines(curlLog).length, 1, 'rc=2 still verifies latest.json version');

  // rc=1 硬失败必须红,且不做读回
  res = runStep(1);
  assert.equal(res.status, 1, res.stderr);
  assert.equal(lines(curlLog).length, 0, 'hard mirror failure exits before readback');
  assert.equal(res.stdout.includes('::warning::'), false);

  res = runStep(7);
  assert.equal(res.status, 7, res.stderr);
  assert.equal(lines(curlLog).length, 0);

  // latest.json 版本 ≠ 目标版本 → 硬失败(8 次退避后仍不符)
  res = runStep(0, { CURL_VERSION: '0.1.47' });
  assert.notEqual(res.status, 0, 'stale latest.json must fail the hard gate');
  assert.match(res.stderr, /CDN latest\.json 版本读回='0\.1\.47' ≠ 目标版本 '0\.1\.48'/);
  assert.equal(lines(curlLog).length, 8);
  assert.equal(lines(sleepLog).length, 8);
  assert.deepEqual(lines(sleepLog), ['5', '10', '15', '20', '25', '30', '30', '30']);

  // 传播延迟场景:前两次读到旧版本,第三次读到目标版本 → 成功
  res = runStep(0, { CURL_VERSION: '0.1.48', CURL_OLD_VERSION: '0.1.47', CURL_SWITCH_AFTER: '2' });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(lines(curlLog).length, 3);
  assert.equal(lines(sleepLog).length, 2);

  // 缺 Secrets → 硬门失败,不调用脚本,不泄露任何密钥
  res = runStep(0, { QINIU_SECRET_KEY: '' });
  assert.equal(res.status, 1, 'missing QINIU secrets must fail the hard gate');
  assert.match(res.stderr, /CDN 镜像硬门失败/);
  assert.equal(lines(nodeLog).length, 0, 'missing secrets must not invoke mirror script');
  assert.equal(res.stdout.includes('test-ak') || res.stderr.includes('test-ak'), false);
} finally {
  fs.rmSync(stepDir, { recursive: true, force: true });
}
console.log('ok - cdn_mirror step hard-gates rc=1/stale/missing-secrets, warns on rc=2 and retries readback');

// ---------- ④ mirror/hmh timeout 超时预算边界固化 ----------
const { uploadTimeoutSec: mirrorTimeout } = await import('./qiniu-release-mirror.mjs');
const { uploadTimeoutSec: hmhTimeout } = await import('./qiniu-hmh-release.mjs');
for (const [label, fn] of [['mirror', mirrorTimeout], ['hmh', hmhTimeout]]) {
  assert.equal(fn(0), 70, `${label} minimum timeout 70s`);
  assert.equal(fn(10 * 1024 * 1024), 640, `${label} 10MB timeout 640s (16KB/s)`);
  assert.equal(fn(100 * 1024 * 1024), 900, `${label} timeout capped at 900s`);
}
console.log('ok - mirror and hmh upload timeout budgets lock 16KB/s estimate, 70s floor and 900s cap');
