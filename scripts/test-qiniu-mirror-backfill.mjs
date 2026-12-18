#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const workflowPath = path.join(ROOT, '.github/workflows/qiniu-mirror-backfill.yml');
const releasePath = path.join(ROOT, '.github/workflows/pnpm-release.yml');
assert(fs.existsSync(workflowPath), 'qiniu-mirror-backfill.yml exists');
const workflow = fs.readFileSync(workflowPath, 'utf8');
const release = fs.readFileSync(releasePath, 'utf8');
const stripped = workflow.split('\n').filter((line) => !line.trim().startsWith('#')).join('\n');

// ---------- triggers ----------
const lines = workflow.split('\n');
const onIndex = lines.findIndex((line) => line === 'on:');
assert(onIndex >= 0, 'workflow has top-level on:');
const triggers = [];
for (let i = onIndex + 1; i < lines.length; i++) {
  const line = lines[i];
  if (line.trim() && !line.startsWith(' ')) break;
  const match = line.match(/^  ([A-Za-z_][A-Za-z0-9_-]*):\s*$/);
  if (match) triggers.push(match[1]);
}
assert.deepEqual(triggers, ['workflow_dispatch'], 'workflow is workflow_dispatch-only');
assert.match(workflow, /^    if: github\.event_name == 'workflow_dispatch'$/m, 'job also guards event_name');
assert.doesNotMatch(stripped, /^  (push|pull_request|release|schedule|workflow_call|workflow_run|repository_dispatch):/m);
console.log('ok - workflow_dispatch is the only trigger');

// ---------- inputs ----------
const inputStart = lines.findIndex((line) => line === '    inputs:');
assert(inputStart >= 0, 'workflow_dispatch inputs exist');
const inputs = {};
let current = null;
for (let i = inputStart + 1; i < lines.length; i++) {
  const line = lines[i];
  if (line.trim() && line.search(/\S/) < 6) break;
  const key = line.match(/^      ([A-Za-z_][A-Za-z0-9_]*):\s*$/);
  if (key) {
    current = key[1];
    inputs[current] = { required: false };
    continue;
  }
  if (!current) continue;
  const dflt = line.match(/^        default: "(.*)"$/);
  if (dflt) inputs[current].default = dflt[1];
  if (/^        required: true$/.test(line)) inputs[current].required = true;
  const type = line.match(/^        type: (\S+)$/);
  if (type) inputs[current].type = type[1];
}
const expectedInputs = {
  repository: { required: true, default: 'hiredchina-com/hunter-mate' },
  ref: { required: true, default: 'main' },
  sha: { required: false, default: '' },
  version: { required: true },
  package_dir: { required: true, default: 'packages/cli' },
  bucket: { required: true, default: 'hiredchina-npm-mirror' },
  key_prefix: { required: true, default: 'packages/hunter-mate-releases' },
  keep: { required: true, default: '3' },
  base_url: { required: true, default: 'https://npm.hiredchina.com' },
};
for (const [name, expected] of Object.entries(expectedInputs)) {
  assert(inputs[name], `input ${name} exists`);
  assert.equal(inputs[name].type, 'string', `input ${name} is string`);
  assert.equal(inputs[name].required, expected.required, `input ${name} required=${expected.required}`);
  assert.equal(inputs[name].default, expected.default, `input ${name} default=${expected.default}`);
}
console.log('ok - workflow_dispatch inputs and defaults match backfill contract');

// ---------- secrets / permissions / no release side effects ----------
const allowedSecrets = ['FACTORY_PAT', 'JP_DEPLOY_SSH_KEY', 'JP_SERVER_HOST_KEY', 'QINIU_ACCESS_KEY', 'QINIU_SECRET_KEY'];
const referencedSecrets = [...new Set([...stripped.matchAll(/secrets\.([A-Z0-9_]+)/g)].map((m) => m[1]))].sort();
assert.deepEqual(referencedSecrets, [...allowedSecrets].sort(), 'only expected non-publish secrets are referenced');
assert.doesNotMatch(stripped, /\bNPM_TOKEN\b/);
assert.match(stripped, /^permissions:\n  contents: read$/m, 'least-privilege read-only permissions');
assert.doesNotMatch(stripped, /^\s+(contents|actions|packages): write$/m, 'no write permissions');
assert.doesNotMatch(stripped, /\becho\b[^\n]*secrets\./i, 'secrets must never be echoed');
assert.doesNotMatch(stripped, /\bset\s+-x\b/, 'shell tracing must stay off');
for (const forbidden of ['npm publish', 'pnpm publish', 'gh release', 'git tag', 'git push', 'dispatches', 'repository_dispatch', 'workflow_run']) {
  assert(!stripped.includes(forbidden), `workflow must not contain ${forbidden}`);
}
console.log('ok - no publish/release side effects, secrets stay unprinted');

// ---------- step helpers ----------
function extractBlock(source, name) {
  const marker = `      - name: ${name}\n`;
  const start = source.indexOf(marker);
  assert(start >= 0, `step ${name} exists`);
  const next = source.indexOf('\n      - name: ', start + marker.length);
  const end = next < 0 ? source.length : next + 1;
  return source.slice(start, end);
}
function extractRun(source, name) {
  const block = extractBlock(source, name);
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

// ---------- checkout / script fetch / node ----------
const checkout = extractBlock(workflow, 'Checkout target repo');
assert.match(checkout, /uses: actions\/checkout@v4/);
assert.match(checkout, /repository: \$\{\{ steps\.validate\.outputs\.repository \}\}/);
assert.match(checkout, /ref: \$\{\{ steps\.validate\.outputs\.ref \}\}/);
assert.match(checkout, /token: \$\{\{ secrets\.FACTORY_PAT \}\}/);
assert.match(checkout, /fetch-depth: "1"/);
assert.match(checkout, /persist-credentials: false/);

const fetchScript = extractRun(workflow, 'Fetch mirror script (content-addressed via gh api)');
assert.equal(fetchScript, extractRun(release, 'Fetch mirror script (content-addressed via gh api)'), 'mirror script fetch matches pnpm-release');
assert.match(fetchScript, /repos\/hiredchina-com\/hc-action-factory\/contents\/scripts\/qiniu-release-mirror\.mjs\?ref=main/);

const setupNode = extractBlock(workflow, 'Setup Node');
assert.match(setupNode, /uses: actions\/setup-node@v4/);
assert.match(setupNode, /node-version: "22"/);
console.log('ok - checkout uses FACTORY_PAT on validated ref; mirror script fetched from main; Node 22');

// ---------- tunnel parity ----------
const tunnelName = 'Setup cloudflared & SSH tunnel to JP (qiniu upload relay)';
const tunnelBackfill = extractRun(workflow, tunnelName);
const tunnelRelease = extractRun(release, tunnelName);
// 唯一允许的差异:循环变量用 `_` 避免 shellcheck SC2034(pnpm-release 未改,保留旧写法)。
const normalizeTunnel = (run) => run.replace('for _ in $(seq 1 30); do', 'for i in $(seq 1 30); do');
assert.equal(normalizeTunnel(tunnelBackfill), tunnelRelease, 'cloudflared + JP SSH tunnel block matches pnpm-release cdn_mirror');
for (const block of [extractBlock(workflow, tunnelName), extractBlock(release, tunnelName)]) {
  assert.match(block, /continue-on-error: true/);
  assert.match(block, /RELAY_HOST: jp-ssh\.hiredchina\.com/);
  assert.match(block, /secrets\.JP_DEPLOY_SSH_KEY/);
  assert.match(block, /secrets\.JP_SERVER_HOST_KEY/);
  assert.match(block, /QINIU_UPLOAD_CONNECT_TO_MAP=up-z2\.qiniup\.com=127\.0\.0\.1:18080,up-z0\.qiniup\.com=127\.0\.0\.1:18081,up\.qiniup\.com=127\.0\.0\.1:18082/);
}
console.log('ok - cloudflared + JP SSH tunnel block is identical to pnpm-release cdn_mirror');

// ---------- mirror invocation parity ----------
const mirrorStep = extractBlock(workflow, 'Mirror published tgz to Qiniu CDN');
assert.match(mirrorStep, /QINIU_ACCESS_KEY: \$\{\{ secrets\.QINIU_ACCESS_KEY \}\}/);
assert.match(mirrorStep, /QINIU_SECRET_KEY: \$\{\{ secrets\.QINIU_SECRET_KEY \}\}/);
assert.match(mirrorStep, /VERSION: \$\{\{ inputs\.version \}\}/);
assert.match(mirrorStep, /PACKAGE_DIR: \$\{\{ inputs\.package_dir \}\}/);
assert.match(mirrorStep, /BUCKET: \$\{\{ inputs\.bucket \}\}/);
assert.match(mirrorStep, /KEY_PREFIX: \$\{\{ inputs\.key_prefix \}\}/);
assert.match(mirrorStep, /KEEP: \$\{\{ inputs\.keep \}\}/);
assert.match(mirrorStep, /BASE_URL: \$\{\{ inputs\.base_url \}\}/);

const mirrorBackfill = extractRun(workflow, 'Mirror published tgz to Qiniu CDN');
const mirrorRelease = extractRun(release, 'npm pack + upload + prune + refresh');
for (const run of [mirrorBackfill, mirrorRelease]) {
  assert.match(run, /DIR=\$\(jq -r '\.package_dir \/\/ "packages\/cli"' <<< "\$MIRROR"\)/);
  assert.match(run, /NAME=\$\(node -p "require\('\.\/\$\{DIR\}\/package\.json'\)\.name"\)/);
}
const mirrorCommand = (run) => {
  const nodeIndex = run.indexOf('node qiniu-release-mirror.mjs');
  assert(nodeIndex >= 0, 'mirror step invokes node qiniu-release-mirror.mjs');
  const start = run.lastIndexOf('\n', nodeIndex) + 1;
  const lines = [];
  for (const raw of run.slice(start).split('\n')) {
    lines.push(raw.trimEnd());
    if (!raw.endsWith('\\')) break;
  }
  lines[0] = lines[0].replace(/^\s*if /, '');
  lines[lines.length - 1] = lines[lines.length - 1].replace(/;\s*then$/, '');
  return lines.join('\n');
};
assert.equal(mirrorCommand(mirrorBackfill), mirrorCommand(mirrorRelease), 'script invocation + parameter mapping matches pnpm-release cdn_mirror');
for (const flag of ['--dir', '--pack-spec', '--version', '--bucket', '--key-prefix', '--keep', '--base-url']) {
  assert(mirrorCommand(mirrorBackfill).includes(`${flag} `), `mirror invocation passes ${flag}`);
}
console.log('ok - qiniu-release-mirror.mjs invocation matches pnpm-release cdn_mirror');

// ---------- input validation script ----------
const validate = extractRun(workflow, 'Validate inputs');
const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qiniu-backfill-validate-'));
let outputCounter = 0;
function runValidate(overrides = {}) {
  const output = path.join(fixtureRoot, `github-output-${++outputCounter}`);
  fs.writeFileSync(output, '');
  const result = spawnSync('bash', ['-euo', 'pipefail', '-c', validate], {
    cwd: fixtureRoot,
    encoding: 'utf8',
    timeout: 30_000,
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      GITHUB_OUTPUT: output,
      INPUT_REPOSITORY: 'hiredchina-com/hunter-mate',
      INPUT_REF: 'main',
      INPUT_SHA: '',
      INPUT_VERSION: '0.1.47',
      INPUT_PACKAGE_DIR: 'packages/cli',
      INPUT_BUCKET: 'hiredchina-npm-mirror',
      INPUT_KEY_PREFIX: 'packages/hunter-mate-releases',
      INPUT_KEEP: '3',
      INPUT_BASE_URL: 'https://npm.hiredchina.com',
      ...overrides,
    },
  });
  const outputs = Object.fromEntries(
    fs.readFileSync(output, 'utf8').split('\n').filter(Boolean).map((line) => {
      const index = line.indexOf('=');
      return [line.slice(0, index), line.slice(index + 1)];
    }),
  );
  return { result, outputs };
}

let { result, outputs } = runValidate();
assert.equal(result.status, 0, result.stderr);
assert.deepEqual(Object.keys(outputs).sort(), ['ref', 'repository'], 'valid input writes only expected GITHUB_OUTPUT keys');
assert.equal(outputs.repository, 'hiredchina-com/hunter-mate');
assert.equal(outputs.ref, 'main');
({ result, outputs } = runValidate({ INPUT_SHA: 'a'.repeat(40) }));
assert.equal(result.status, 0, result.stderr);
assert.equal(outputs.ref, 'a'.repeat(40), 'sha overrides ref when provided');
for (const overrides of [
  { INPUT_REF: 'v0.1.47' },
  { INPUT_BASE_URL: 'https://npm.hiredchina.com/' },
  { INPUT_VERSION: '0.1.47-rc.1' },
  { INPUT_PACKAGE_DIR: 'packages/cli' },
]) {
  ({ result } = runValidate(overrides));
  assert.equal(result.status, 0, `${JSON.stringify(overrides)} should pass: ${result.stderr}`);
}

const invalidCases = [
  [{ INPUT_REPOSITORY: 'hiredchina-com' }, /repository/],
  [{ INPUT_REPOSITORY: 'a/b/c' }, /repository/],
  [{ INPUT_REPOSITORY: 'a/b;rm' }, /repository/],
  [{ INPUT_VERSION: 'v0.1.47' }, /version/],
  [{ INPUT_VERSION: '0.1' }, /version/],
  [{ INPUT_VERSION: '0.1.47; touch x' }, /version/],
  [{ INPUT_KEEP: '0' }, /keep/],
  [{ INPUT_KEEP: '101' }, /keep/],
  [{ INPUT_KEEP: 'three' }, /keep/],
  [{ INPUT_PACKAGE_DIR: '../cli' }, /package_dir/],
  [{ INPUT_PACKAGE_DIR: 'packages/../cli' }, /package_dir/],
  [{ INPUT_PACKAGE_DIR: '/packages/cli' }, /package_dir/],
  [{ INPUT_KEY_PREFIX: 'packages/../x' }, /key_prefix/],
  [{ INPUT_KEY_PREFIX: '/packages/x' }, /key_prefix/],
  [{ INPUT_BUCKET: 'bucket name' }, /bucket/],
  [{ INPUT_BASE_URL: 'http://npm.hiredchina.com' }, /base_url/],
  [{ INPUT_BASE_URL: 'https://user@npm.hiredchina.com' }, /base_url/],
  [{ INPUT_BASE_URL: 'https://npm.hiredchina.com/path' }, /base_url/],
  [{ INPUT_REF: '--upload-pack=evil' }, /ref/],
  [{ INPUT_REF: 'v0.1.47..main' }, /ref/],
  [{ INPUT_REF: 'main; rm -rf /' }, /ref/],
  [{ INPUT_SHA: 'xyz' }, /sha/],
  [{ INPUT_SHA: '123456' }, /sha/],
  [{ INPUT_REPOSITORY: 'hiredchina-com/hunter-mate\ninj=1' }, /repository/],
  [{ INPUT_REF: 'main\ninj=1' }, /ref/],
  [{ INPUT_REF: 'main\rinj=1' }, /ref/],
  [{ INPUT_SHA: `${'a'.repeat(40)}\ninj=1` }, /sha/],
  [{ INPUT_VERSION: '0.1.47\ninj=1' }, /version/],
  [{ INPUT_PACKAGE_DIR: 'packages/cli\ninj=1' }, /package_dir/],
  [{ INPUT_BUCKET: 'hiredchina-npm-mirror\ninj=1' }, /bucket/],
  [{ INPUT_KEY_PREFIX: 'packages/hunter-mate-releases\ninj=1' }, /key_prefix/],
  [{ INPUT_KEEP: '3\ninj=1' }, /keep/],
  [{ INPUT_BASE_URL: 'https://npm.hiredchina.com\ninj=1' }, /base_url/],
  [{ INPUT_BASE_URL: 'https://npm.hiredchina.com\rinj=1' }, /base_url/],
];
for (const [overrides, pattern] of invalidCases) {
  const outcome = runValidate(overrides);
  assert.notEqual(outcome.result.status, 0, `${JSON.stringify(overrides)} should fail`);
  assert.match(outcome.result.stderr, pattern, `${JSON.stringify(overrides)} error message`);
  assert.deepEqual(outcome.outputs, {}, `${JSON.stringify(overrides)} must not write GITHUB_OUTPUT`);
}
fs.rmSync(fixtureRoot, { recursive: true, force: true });
console.log('ok - input validation accepts valid backfill inputs and rejects malformed/malicious values');

// ---------- degraded exit code 2 under bash -e ----------
// GitHub Actions run step 默认 shell 为 bash -e:直接 `node ...; rc=$?` 会让
// exit 2 在赋值前中止 step,降级处理不可达。用 bash -e + stub node 实跑验证。
assert.match(
  mirrorBackfill,
  /if node qiniu-release-mirror\.mjs \\\n(?:.*\\\n)*.*; then\n\s*rc=0\n\s*else\n\s*rc=\$\?\n\s*fi/,
  'Mirror step 必须用 if/else 捕获脚本退出码',
);
assert.equal(/^\s*node qiniu-release-mirror\.mjs/m.test(mirrorBackfill), false, '不得裸调用 node(会被 -e 提前中止)');
assert.match(mirrorBackfill, /if \[ "\$rc" -eq 2 \]; then\s*\n\s*echo "::warning::/);

const stepDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qiniu-backfill-mirror-step-'));
try {
  const binDir = path.join(stepDir, 'bin');
  fs.mkdirSync(binDir);
  const stubLog = path.join(stepDir, 'node.log');
  const stubNode = path.join(binDir, 'node');
  fs.writeFileSync(
    stubNode,
    '#!/bin/sh\n' +
      'case "$1" in\n' +
      '  -p) printf \'%s\\n\' "@hunter-mate/cli"; exit 0 ;;\n' +
      'esac\n' +
      'printf \'%s\\n\' "$*" >> "$STUB_LOG"\n' +
      'exit "$STUB_RC"\n',
  );
  fs.chmodSync(stubNode, 0o755);
  const scriptPath = path.join(stepDir, 'mirror.sh');
  fs.writeFileSync(scriptPath, mirrorBackfill + '\n');

  const baseEnv = {
    ...process.env,
    PATH: `${binDir}:${process.env.PATH}`,
    QINIU_ACCESS_KEY: 'test-ak',
    QINIU_SECRET_KEY: 'test-sk',
    VERSION: '0.1.48',
    PACKAGE_DIR: 'packages/cli',
    BUCKET: 'hiredchina-npm-mirror',
    KEY_PREFIX: 'packages/hunter-mate-releases',
    KEEP: '3',
    BASE_URL: 'https://npm.hiredchina.com',
    STUB_LOG: stubLog,
  };
  const runStep = (stubRc, envOverrides = {}) => spawnSync('/bin/bash', ['-e', scriptPath], {
    encoding: 'utf8',
    env: { ...baseEnv, STUB_RC: String(stubRc), ...envOverrides },
  });

  const ok = runStep(0);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stdout.includes('::warning::'), false);

  const degraded = runStep(2);
  assert.equal(degraded.status, 0, `rc=2 应判成功: ${degraded.stderr}`);
  assert.match(degraded.stdout, /::warning::qiniu-mirror-backfill 0\.1\.48 镜像完成但有降级项/);

  const failed = runStep(1);
  assert.equal(failed.status, 1, failed.stderr);
  assert.equal(failed.stdout.includes('::warning::'), false);

  const failedOther = runStep(7);
  assert.equal(failedOther.status, 7, failedOther.stderr);

  const calls = fs.readFileSync(stubLog, 'utf8').trim().split('\n');
  assert.equal(calls.length, 4);
  assert.equal(
    calls[0],
    'qiniu-release-mirror.mjs --dir packages/cli --pack-spec @hunter-mate/cli@0.1.48 --version 0.1.48 --bucket hiredchina-npm-mirror --key-prefix packages/hunter-mate-releases --keep 3 --base-url https://npm.hiredchina.com',
  );

  const missingSecrets = runStep(0, { QINIU_SECRET_KEY: '' });
  assert.equal(missingSecrets.status, 1, '缺 secrets 仍应硬失败');
  assert.match(missingSecrets.stderr, /未配置 QINIU_ACCESS_KEY\/QINIU_SECRET_KEY/);
  assert.equal(fs.readFileSync(stubLog, 'utf8').trim().split('\n').length, 4, '缺 secrets 不得调用脚本');
} finally {
  fs.rmSync(stepDir, { recursive: true, force: true });
}
console.log('ok - Mirror step captures degraded rc=2 under bash -e (warning + exit 0), other non-zero still fails');
