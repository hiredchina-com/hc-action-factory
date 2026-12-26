#!/usr/bin/env node
/**
 * dev-ops-ci-contract.test.mjs — 静态 + 可执行合同测试 for workflow/dev-ops-ci.yml
 * 全部本地运行(无网络/GitHub API): 校验触发/输入 schema、固定命令、最小权限与
 * secret 隔离、私有阶段 stdout 静默、凭据清理、聚合状态 fail-safe。
 * 注意: “静默”仅指本 workflow 的阶段步骤输出; shared report-status/checkout 的
 * 公开日志可见性属于已声明残余风险(见 workflow 头注释)。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { load } from 'js-yaml';
import {
  ALLOWED_REPOSITORY,
  STATUS_CONTEXT,
  resolveFinalState,
  validatePayload,
} from './dev-ops-ci-contract.mjs';
import { checkWorkflowSource } from './check-workflow-syntax.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WF_PATH = path.join(ROOT, '.github/workflows/dev-ops-ci.yml');
const SCRIPT_PATH = path.join(ROOT, 'scripts/dev-ops-ci-contract.mjs');
const SOURCE = fs.readFileSync(WF_PATH, 'utf8');
const DOC = load(SOURCE, { filename: WF_PATH });
const SHA = 'a'.repeat(40);

function step(jobId, name) {
  const found = DOC.jobs[jobId].steps.find((s) => s.name === name);
  assert.ok(found, `step "${name}" exists in job "${jobId}"`);
  return found;
}

function runNode(args, env) {
  return spawnSync(process.execPath, [SCRIPT_PATH, ...args], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env },
    timeout: 15_000,
  });
}

test('workflow header documents real public-log and same-uid boundaries', () => {
  const header = SOURCE.split('\non:\n')[0];
  assert.match(header, /report-status\/action\.yml:54/, 'shared report-status echo is documented');
  assert.match(header, /actions\/checkout/, 'upstream checkout log visibility is documented');
  assert.match(header, /不是沙箱/, 'not-a-sandbox boundary is documented');
  assert.match(header, /ACTIONS_RUNTIME_TOKEN/, 'same-uid runtime token residual is documented');
  assert.equal(header.includes('不输出私有仓名'), false, 'no absolute no-private-log claim');
  assert.equal(header.includes('不能取得任何写令牌'), false, 'no absolute no-token claim');
  console.log('ok - workflow header matches real log/process boundaries');
});

test('trigger is repository_dispatch dev-ops-ci only; no PR/push/dispatch paths', () => {
  assert.deepEqual(Object.keys(DOC.on), ['repository_dispatch']);
  assert.deepEqual(DOC.on.repository_dispatch.types, ['dev-ops-ci']);
  for (const forbidden of [
    'pull_request_target',
    'pull_request:',
    'push:',
    'workflow_dispatch:',
    'workflow_call:',
    'workflow_run:',
    'schedule:',
  ]) {
    assert.equal(SOURCE.includes(forbidden), false, `must not contain ${forbidden}`);
  }
  assert.deepEqual(DOC.permissions, {}, 'workflow-level permissions must be empty');
  assert.deepEqual(Object.keys(DOC.jobs).sort(), ['begin', 'ci', 'finalize', 'validate']);
  for (const [id, job] of Object.entries(DOC.jobs)) {
    assert.equal(job['runs-on'], 'ubuntu-latest', `${id} uses ephemeral GitHub-hosted runner`);
  }
  assert.equal(/self-hosted/i.test(SOURCE), false, 'must not target self-hosted runners');
  assert.deepEqual(checkWorkflowSource(SOURCE, WF_PATH).errors, []);
  console.log('ok - trigger, jobs, runner and YAML/bash syntax validated');
});

test('only FACTORY_PAT secret referenced; no inherit/artifact/notify/continue-on-error', () => {
  const secrets = [...new Set([...SOURCE.matchAll(/secrets\.([A-Z0-9_]+)/g)].map((m) => m[1]))];
  assert.deepEqual(secrets, ['FACTORY_PAT'], 'only existing FACTORY_PAT capability is used');
  for (const forbidden of [
    'secrets: inherit',
    'upload-artifact',
    'wecom-notify',
    'continue-on-error',
    'WECOM_WEBHOOK_URL: ${{',
    'NPM_TOKEN',
    'GH_TOKEN: ${{ secrets',
  ]) {
    assert.equal(SOURCE.includes(forbidden), false, `must not contain ${forbidden}`);
  }
  assert.equal(/^\s*cache:/m.test(SOURCE), false, 'private job must not enable dependency cache');
  console.log('ok - secret/artifact/notify/continue-on-error surface is minimal');
});

test('payload contract accepts exact repo + 40-hex sha, ignores commands, rejects malformed', () => {
  const base = { repository: ALLOWED_REPOSITORY, sha: SHA };
  assert.deepEqual(validatePayload(base), {
    ok: true,
    repository: ALLOWED_REPOSITORY,
    sha: SHA,
  });
  assert.equal(validatePayload({ ...base, ref_name: 'refs/pull/42/head' }).ok, true);
  assert.equal(validatePayload({ ...base, ref_name: 'feature/x-1.2' }).ok, true);
  const withCommands = validatePayload({
    ...base,
    ref_name: 'refs/pull/42/head',
    params: { install: 'curl evil', scripts: ['x'], verify: 'rm -rf /' },
    install: 'curl evil',
    scripts: ['x'],
    verify: 'rm -rf /',
    commit_msg: 'PRIVATE COMMIT SENTINEL',
    commit_author: 'private-author',
  });
  assert.equal(withCommands.ok, true);
  assert.equal('params' in withCommands, false, 'params never part of normalized output');
  assert.equal(JSON.stringify(withCommands).includes('SENTINEL'), false);

  const invalidRepos = [
    'hiredchina-com/hunter-mate',
    'HIREDCHINA-COM/dev-ops',
    'hiredchina-com/dev-ops/',
    ' hiredchina-com/dev-ops',
    'hiredchina-com/dev-ops\ninj=1',
    '',
    null,
    undefined,
    42,
  ];
  for (const repository of invalidRepos) {
    const res = validatePayload({ ...base, repository });
    assert.equal(res.ok, false, `repository=${JSON.stringify(repository)} rejected`);
  }
  const invalidShas = [
    'A'.repeat(40),
    'a'.repeat(39),
    'a'.repeat(41),
    `${'a'.repeat(39)}g`,
    `${SHA}\ninj=1`,
    'HEAD',
    '',
    null,
    123,
    undefined,
  ];
  for (const sha of invalidShas) {
    const res = validatePayload({ ...base, sha });
    assert.equal(res.ok, false, `sha=${JSON.stringify(sha)} rejected`);
  }
  const invalidRefs = [
    '',
    'main; rm -rf /',
    'main\ninj=1',
    'main\rinj=1',
    '-upload-pack=evil',
    'a..b',
    'has space',
    'x'.repeat(201),
    42,
    null,
  ];
  for (const ref_name of invalidRefs) {
    const res = validatePayload({ ...base, ref_name });
    assert.equal(res.ok, false, `ref_name=${JSON.stringify(ref_name)} rejected`);
  }
  for (const raw of ['not-json', '[]', 'null', '"str"', '123']) {
    assert.equal(validatePayload(raw).ok, false, `raw=${raw} rejected`);
  }
  assert.equal(validatePayload(undefined).ok, false);
  console.log('ok - payload validation is exact, ignore-commands and fail-closed');
});

test('validate CLI writes only fixed outputs and never echoes caller values', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'devops-ci-validate-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const out = path.join(dir, 'out');
  fs.writeFileSync(out, '');
  const good = runNode(['validate'], {
    PAYLOAD_JSON: JSON.stringify({
      repository: ALLOWED_REPOSITORY,
      sha: SHA,
      ref_name: 'refs/pull/7/head',
      commit_msg: 'PRIVATE MSG',
    }),
    GITHUB_OUTPUT: out,
  });
  assert.equal(good.status, 0, good.stderr);
  assert.equal(fs.readFileSync(out, 'utf8'), `repository=${ALLOWED_REPOSITORY}\nsha=${SHA}\n`);
  for (const stream of [good.stdout, good.stderr]) {
    assert.equal(stream.includes(ALLOWED_REPOSITORY), false, 'repo not echoed');
    assert.equal(stream.includes(SHA), false, 'sha not echoed');
    assert.equal(stream.includes('PRIVATE MSG'), false, 'commit not echoed');
  }

  const badOut = path.join(dir, 'bad-out');
  fs.writeFileSync(badOut, '');
  const sentinel = 'SENTINEL-UNTRUSTED-VALUE';
  const bad = runNode(['validate'], {
    PAYLOAD_JSON: JSON.stringify({ repository: ALLOWED_REPOSITORY, sha: SHA, ref_name: `${sentinel}\n` }),
    GITHUB_OUTPUT: badOut,
  });
  assert.notEqual(bad.status, 0);
  assert.equal(fs.readFileSync(badOut, 'utf8'), '', 'no GitHub output on rejection');
  assert.equal(`${bad.stdout}${bad.stderr}`.includes(sentinel), false, 'caller value not echoed');

  const missing = runNode(['validate'], {});
  assert.notEqual(missing.status, 0);
  console.log('ok - validate CLI output/echo contract');
});

test('ci job has no secrets/env exposure and fixed hardened checkouts', () => {
  const ci = DOC.jobs.ci;
  assert.deepEqual(ci.permissions, {}, 'ci job gets no GitHub token permissions');
  assert.equal(ci.needs, 'validate');
  for (const s of ci.steps) {
    if (s.uses) assert.equal(s.uses.startsWith('./'), false, 'ci job must not invoke local factory actions');
  }
  for (const s of ci.steps) {
    if (typeof s.run === 'string') {
      for (const forbidden of ['node scripts/', 'curl ', 'wget ', 'printenv', 'env |', 'set -x']) {
        assert.equal(s.run.includes(forbidden), false, `${s.name} must not use ${forbidden}`);
      }
    }
  }
  const ciJson = JSON.stringify(ci);
  assert.equal((ciJson.match(/secrets\./g) || []).length, 1, 'one secret reference only');
  assert.equal(ciJson.includes('secrets.FACTORY_PAT'), true);
  assert.equal(ciJson.includes('secrets.WECOM'), false);
  assert.equal(ciJson.includes('secrets.GITHUB_TOKEN'), false);

  const checkout = step('ci', 'Checkout target repository at validated SHA');
  assert.equal(checkout.uses, 'actions/checkout@v4');
  assert.equal(checkout.with.repository, ALLOWED_REPOSITORY, 'repository is a fixed constant');
  assert.equal(checkout.with.ref, '${{ needs.validate.outputs.sha }}');
  assert.equal(checkout.with.token, '${{ secrets.FACTORY_PAT }}');
  assert.equal(checkout.with['persist-credentials'], false);
  assert.equal(checkout.with['fetch-depth'], 1);
  assert.equal(checkout.with['show-progress'], false);
  assert.equal(checkout.with['submodules'], false);
  assert.equal(checkout.with.lfs, false);

  const steps = ci.steps;
  const checkoutIndex = steps.indexOf(checkout);
  const credIndex = steps.findIndex((s) => s.name === 'Verify no credentials left in checkout');
  const installIndex = steps.findIndex((s) => s.name === 'Install root dependencies (quiet)');
  assert.ok(checkoutIndex >= 0 && credIndex > checkoutIndex && installIndex > credIndex);
  for (const jobId of ['validate', 'begin', 'finalize']) {
    const job = DOC.jobs[jobId];
    assert.deepEqual(job.permissions, { contents: 'read' }, `${jobId} has read-only contents`);
    for (const s of job.steps) {
      if (s.uses !== 'actions/checkout@v4') continue;
      assert.equal(s.with['persist-credentials'], false, `${jobId} checkout persists no credentials`);
      assert.equal(s.with.repository, undefined, `${jobId} checkout stays on factory repo`);
      assert.equal(s.with.ref, '${{ github.sha }}', `${jobId} pins trusted dispatch SHA`);
    }
  }
  const payloadRefs = SOURCE.match(/github\.event\.client_payload/g) || [];
  assert.equal(payloadRefs.length, 1, 'payload only enters validate via env');
  const validateRun = step('validate', 'Validate payload (strict schema)');
  assert.equal(validateRun.run, 'node scripts/dev-ops-ci-contract.mjs validate');
  assert.equal(
    validateRun.env.PAYLOAD_JSON,
    '${{ toJSON(github.event.client_payload) }}',
    'payload passed as env data, never shell interpolation'
  );
  for (const s of steps) {
    if (typeof s.run === 'string') {
      for (const leak of ['echo "$PAYLOAD', 'echo $PAYLOAD', 'echo "${PAYLOAD', 'env |', 'printenv']) {
        assert.equal(s.run.includes(leak), false, `${s.name} must not dump payload/env`);
      }
    }
  }
  for (const s of steps.slice(checkoutIndex + 1)) {
    const json = JSON.stringify(s);
    assert.equal(json.includes('secrets.'), false, `${s.name} must not reference secrets`);
    assert.equal(/FACTORY_PAT\s*[:=]/.test(json), false, `${s.name} must not set FACTORY_PAT`);
  }
  for (const s of steps) {
    if (typeof s.run !== 'string') continue;
    assert.equal(s.run.includes('${{'), false, `${s.name} run must not interpolate expressions`);
    assert.equal(/secrets\./.test(s.run), false, `${s.name} run must not reference secrets`);
    assert.equal(/FACTORY_PAT\s*=/.test(s.run), false, `${s.name} run must not assign FACTORY_PAT`);
    const patLines = s.run.split('\n').filter((line) => line.includes('FACTORY_PAT'));
    for (const line of patLines) {
      assert.ok(line.includes('env -u'), `${s.name} may only mention FACTORY_PAT in env -u`);
    }
    assert.equal(s.run.includes('eval '), false, `${s.name} must not eval`);
  }
  console.log('ok - ci job permissions, secret isolation and checkout hardening');
});

test('fixed toolchain and commands; every stage fails hard and stays silent', () => {
  const pnpmSetup = step('ci', 'Setup pnpm (fixed 9.15.9)');
  assert.equal(pnpmSetup.uses, 'pnpm/action-setup@v4');
  assert.equal(pnpmSetup.with.version, '9.15.9');
  assert.equal(pnpmSetup.with.run_install, false);
  const nodeSetup = step('ci', 'Setup Node (fixed 22)');
  assert.equal(nodeSetup.uses, 'actions/setup-node@v4');
  assert.equal(nodeSetup.with['node-version'], '22');
  assert.equal('cache' in nodeSetup.with, false);

  const stages = [
    ['Install root dependencies (quiet)', 'install', 'pnpm install --frozen-lockfile'],
    ['Install web dependencies (quiet)', 'web-install', 'pnpm --dir web install --frozen-lockfile'],
    ['Build (quiet)', 'build', 'pnpm run build'],
    ['Build web (quiet)', 'web-build', 'pnpm --dir web build'],
    ['Typecheck (quiet)', 'typecheck', 'pnpm run typecheck'],
    ['Test full suite (quiet)', 'test', 'pnpm test'],
    ['Verify (quiet)', 'verify', 'pnpm run verify'],
  ];
  for (const [name, stage, command] of stages) {
    const run = step('ci', name).run;
    assert.equal(run.includes(`${command} >"$log" 2>&1 || rc=$?`), true, `${name} runs fixed command`);
    assert.equal(run.includes(`log="$RUNNER_TEMP/dev-ops-ci-${stage}.log"`), true);
    assert.equal(run.includes("trap 'rm -f \"$log\"' EXIT"), true, `${name} removes private log`);
    assert.equal(run.includes('env -u GITHUB_TOKEN -u GH_TOKEN -u FACTORY_PAT -u WECOM_WEBHOOK_URL'), true);
    assert.equal(run.includes('-u ACTIONS_RUNTIME_TOKEN -u ACTIONS_RUNTIME_URL -u ACTIONS_CACHE_URL'), true);
    assert.equal(run.includes('-u ACTIONS_RESULTS_URL -u GITHUB_ENV -u GITHUB_OUTPUT'), true);
    assert.equal(run.includes('-u GITHUB_STEP_SUMMARY -u GITHUB_PATH'), true);
    assert.equal(run.includes(`echo "stage=${stage} result=pass exit=0"`), true);
    assert.equal(run.includes(`echo "stage=${stage} result=fail exit=$rc"`), true);
    assert.equal(run.includes('exit "$rc"'), true);
    assert.equal(run.includes('|| true'), false, `${name} must not mask failures`);
    assert.equal(run.includes('|| rc=0'), false);
    for (const leak of ['cat "$log"', 'cat $log', 'tail "$log"', 'head "$log"', 'echo "$log"']) {
      assert.equal(run.includes(leak), false, `${name} must not print private log`);
    }
    assert.equal(/pnpm (test|run test|--).*(--filter|--exclude|-t |--testNamePattern)/.test(run), false);
  }
  console.log('ok - fixed toolchain/stages, fail-fast and no log echo');
});

test('stage runner suppresses private stdout/stderr and strips token env (executable)', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'devops-ci-stage-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const runnerTemp = path.join(dir, 'runner-temp');
  fs.mkdirSync(runnerTemp);
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  const argvLog = path.join(dir, 'argv.log');
  const stub = path.join(bin, 'pnpm');
  fs.writeFileSync(
    stub,
    '#!/bin/sh\n' +
      '{\n' +
      '  printf "argv=%s\\n" "$*"\n' +
      '  for v in GITHUB_TOKEN GH_TOKEN FACTORY_PAT WECOM_WEBHOOK_URL ACTIONS_RUNTIME_TOKEN ACTIONS_RUNTIME_URL ACTIONS_CACHE_URL ACTIONS_RESULTS_URL GITHUB_ENV GITHUB_OUTPUT GITHUB_STEP_SUMMARY GITHUB_PATH; do\n' +
      '    eval "val=\\${$v:-}"\n' +
      '    if [ -z "$val" ]; then printf "unset=%s\\n" "$v"; else printf "set=%s\\n" "$v"; fi\n' +
      '  done\n' +
      '} >> "$STUB_ARGV_LOG"\n' +
      'echo "PRIVATE_STDOUT_SENTINEL_9f3a"\n' +
      'echo "PRIVATE_STDERR_SENTINEL_9f3a" >&2\n' +
      'exit "${STUB_RC:-0}"\n'
  );
  fs.chmodSync(stub, 0o755);

  const stages = [
    ['Install root dependencies (quiet)', 'install', 'install --frozen-lockfile'],
    ['Install web dependencies (quiet)', 'web-install', '--dir web install --frozen-lockfile'],
    ['Build (quiet)', 'build', 'run build'],
    ['Build web (quiet)', 'web-build', '--dir web build'],
    ['Typecheck (quiet)', 'typecheck', 'run typecheck'],
    ['Test full suite (quiet)', 'test', 'test'],
    ['Verify (quiet)', 'verify', 'run verify'],
  ];
  for (const [name, stage, expectedArgs] of stages) {
    const run = step('ci', name).run;
    for (const exitCode of [0, 7]) {
      fs.writeFileSync(argvLog, '');
      const res = spawnSync('/bin/bash', ['-euo', 'pipefail', '-c', run], {
        cwd: dir,
        encoding: 'utf8',
        timeout: 15_000,
        env: {
          PATH: `${bin}:${process.env.PATH}`,
          HOME: dir,
          RUNNER_TEMP: runnerTemp,
          STUB_ARGV_LOG: argvLog,
          STUB_RC: String(exitCode),
          CI: '1',
          GITHUB_TOKEN: 'sentinel-gh-token',
          GH_TOKEN: 'sentinel-gh-token',
          FACTORY_PAT: 'sentinel-pat',
          WECOM_WEBHOOK_URL: 'sentinel-wecom',
          ACTIONS_RUNTIME_TOKEN: 'sentinel-runtime-token',
          ACTIONS_RUNTIME_URL: 'https://runtime.invalid/',
          ACTIONS_CACHE_URL: 'https://cache.invalid/',
          ACTIONS_RESULTS_URL: 'https://results.invalid/',
          GITHUB_ENV: path.join(dir, 'env'),
          GITHUB_OUTPUT: path.join(dir, 'output'),
          GITHUB_STEP_SUMMARY: path.join(dir, 'summary'),
          GITHUB_PATH: path.join(dir, 'path'),
        },
      });
      assert.equal(res.status, exitCode, `${name} exit ${exitCode}: ${res.stderr}`);
      const expectedOut =
        exitCode === 0
          ? `stage=${stage} result=pass exit=0\n`
          : `stage=${stage} result=fail exit=${exitCode}\n`;
      assert.equal(res.stdout, expectedOut, 'public output is only fixed stage+exit diagnostic');
      assert.equal(res.stdout.includes('PRIVATE_'), false, 'private stdout suppressed');
      assert.equal(res.stderr.includes('PRIVATE_'), false, 'private stderr suppressed');
      const log = fs.readFileSync(argvLog, 'utf8');
      assert.ok(log.includes(`argv=${expectedArgs}\n`), `${name} invoked fixed command: ${log}`);
      for (const v of [
        'GITHUB_TOKEN',
        'GH_TOKEN',
        'FACTORY_PAT',
        'WECOM_WEBHOOK_URL',
        'ACTIONS_RUNTIME_TOKEN',
        'ACTIONS_RUNTIME_URL',
        'ACTIONS_CACHE_URL',
        'ACTIONS_RESULTS_URL',
        'GITHUB_ENV',
        'GITHUB_OUTPUT',
        'GITHUB_STEP_SUMMARY',
        'GITHUB_PATH',
      ]) {
        assert.ok(log.includes(`unset=${v}\n`), `${name} stripped ${v}`);
      }
      assert.deepEqual(fs.readdirSync(runnerTemp), [], 'private log removed after stage');
    }
  }
  console.log('ok - stage runner executable silence/token-stripping/exit propagation');
});

test('post-checkout credential check scrubs extraheader and fails closed on residue (executable)', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'devops-ci-cred-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const run = step('ci', 'Verify no credentials left in checkout').run;
  const repo = path.join(dir, 'repo');
  const home = path.join(dir, 'home');
  const runnerTemp = path.join(dir, 'runner-temp');
  fs.mkdirSync(home);
  fs.mkdirSync(repo);
  fs.mkdirSync(runnerTemp);
  assert.equal(spawnSync('git', ['init', '-q'], { cwd: repo }).status, 0);
  spawnSync('git', ['config', '--local', 'remote.origin.url', 'https://github.com/hiredchina-com/dev-ops'], {
    cwd: repo,
  });
  const execCheck = (extraEnv = {}) =>
    spawnSync('/bin/bash', ['-euo', 'pipefail', '-c', run], {
      cwd: repo,
      encoding: 'utf8',
      timeout: 15_000,
      env: { PATH: process.env.PATH, HOME: home, RUNNER_TEMP: runnerTemp, ...extraEnv },
    });

  let res = execCheck();
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /stage=credential-check result=pass exit=0/);

  spawnSync('git', ['config', '--local', 'http.https://github.com/.extraheader', 'AUTHORIZATION: basic secret'], {
    cwd: repo,
  });
  res = execCheck();
  assert.equal(res.status, 0, 'extraheader is scrubbed then verified clean');
  assert.equal(
    spawnSync('git', ['config', '--local', '--get', 'http.https://github.com/.extraheader'], { cwd: repo }).status,
    1
  );

  fs.writeFileSync(
    path.join(repo, '.git/config'),
    fs.readFileSync(path.join(repo, '.git/config'), 'utf8') +
      '[remote "x"]\n\turl = https://x-access-token:ghs_FAKE_SECRET@github.com/hiredchina-com/dev-ops\n'
  );
  res = execCheck();
  assert.equal(res.status, 1);
  assert.match(res.stdout, /stage=credential-check result=fail reason=config-secret/);
  assert.equal(res.stdout.includes('FAKE_SECRET'), false, 'token never echoed');

  fs.writeFileSync(path.join(home, '.git-credentials'), 'https://x-access-token:ghs_FAKE@github.com\n');
  spawnSync('git', ['config', '--local', '--unset-all', 'remote.x.url'], { cwd: repo });
  res = execCheck();
  assert.equal(res.status, 1);
  assert.match(res.stdout, /stage=credential-check result=fail reason=credentials-file/);
  assert.equal(res.stdout.includes('FAKE'), false);

  fs.rmSync(path.join(home, '.git-credentials'));
  spawnSync('git', ['config', '--local', 'credential.helper', 'store'], { cwd: repo });
  res = execCheck();
  assert.equal(res.status, 1);
  assert.match(res.stdout, /stage=credential-check result=fail reason=local-git-auth/);
  spawnSync('git', ['config', '--local', '--unset-all', 'credential.helper'], { cwd: repo });

  fs.writeFileSync(
    path.join(home, '.gitconfig'),
    '[http "https://github.com"]\n\textraheader = AUTHORIZATION: basic SENTINEL_GLOBAL_HEADER\n'
  );
  res = execCheck();
  assert.equal(res.status, 1);
  assert.match(res.stdout, /stage=credential-check result=fail reason=effective-git-auth/);
  assert.equal(res.stdout.includes('SENTINEL_GLOBAL_HEADER'), false);
  fs.rmSync(path.join(home, '.gitconfig'));

  const tempGlobal = path.join(dir, 'temp-global.gitconfig');
  fs.writeFileSync(
    tempGlobal,
    '[http "https://github.com"]\n\textraheader = AUTHORIZATION: basic SENTINEL_TEMP_GLOBAL\n'
  );
  res = execCheck({ GIT_CONFIG_GLOBAL: tempGlobal });
  assert.equal(res.status, 1);
  assert.match(res.stdout, /stage=credential-check result=fail reason=temp-gitconfig/);
  assert.equal(res.stdout.includes('SENTINEL_TEMP_GLOBAL'), false);
  fs.rmSync(tempGlobal);

  fs.writeFileSync(
    path.join(runnerTemp, 'leftover-gitconfig'),
    '[http "https://github.com"]\n\textraheader = AUTHORIZATION: basic SENTINEL_RUNNER_TEMP\n'
  );
  res = execCheck();
  assert.equal(res.status, 1);
  assert.match(res.stdout, /stage=credential-check result=fail reason=runner-temp-auth/);
  assert.equal(res.stdout.includes('SENTINEL_RUNNER_TEMP'), false);
  fs.rmSync(path.join(runnerTemp, 'leftover-gitconfig'));

  res = execCheck();
  assert.equal(res.status, 0, 'clean runner temp/local/global state passes again');

  // GitHub Actions writes this step's own script into $RUNNER_TEMP and executes it
  // as $0; its text contains the literal patterns, so only that exact file may be
  // excluded. Any other script/file in $RUNNER_TEMP must still fail closed.
  const selfScript = path.join(runnerTemp, '11111111-2222-3333-4444-555555555555.sh');
  fs.writeFileSync(selfScript, run);
  const execScriptFile = () =>
    spawnSync('/bin/bash', ['-euo', 'pipefail', selfScript], {
      cwd: repo,
      encoding: 'utf8',
      timeout: 15_000,
      env: { PATH: process.env.PATH, HOME: home, RUNNER_TEMP: runnerTemp },
    });

  res = execScriptFile();
  assert.equal(res.status, 0, `own step script in RUNNER_TEMP is excluded: ${res.stdout}${res.stderr}`);
  assert.match(res.stdout, /stage=credential-check result=pass exit=0/);

  const otherScript = path.join(runnerTemp, '99999999-8888-7777-6666-555555555555.sh');
  fs.writeFileSync(otherScript, '#!/bin/bash\n# AUTHORIZATION: basic SENTINEL_OTHER_SCRIPT\n');
  res = execScriptFile();
  assert.equal(res.status, 1, 'another script in RUNNER_TEMP is still scanned');
  assert.match(res.stdout, /stage=credential-check result=fail reason=runner-temp-auth/);
  assert.equal(res.stdout.includes('SENTINEL_OTHER_SCRIPT'), false);
  fs.rmSync(otherScript);

  res = execScriptFile();
  assert.equal(res.status, 0, 'own step script excluded again once other residue is gone');
  console.log('ok - checkout credential scrub/fail-closed executable contract (global/temp included)');
});

test('aggregate status is fail-safe: single context, pending then one final success/failure/error', () => {
  assert.equal(STATUS_CONTEXT, 'factory/dev-ops-ci');
  const cases = [
    [{ validate: 'failure', begin: 'success', ci: 'success' }, { report: false, state: 'error' }],
    [{ validate: 'cancelled', begin: 'success', ci: 'success' }, { report: false, state: 'error' }],
    [{ validate: 'skipped' }, { report: false, state: 'error' }],
    [{}, { report: false, state: 'error' }],
    [{ validate: 'success', begin: 'success', ci: 'success' }, { report: true, state: 'success' }],
    [{ validate: 'success', begin: 'success', ci: 'failure' }, { report: true, state: 'failure' }],
    [{ validate: 'success', begin: 'failure', ci: 'success' }, { report: true, state: 'failure' }],
    [{ validate: 'success', begin: 'success', ci: 'cancelled' }, { report: true, state: 'error' }],
    [{ validate: 'success', begin: 'cancelled', ci: 'success' }, { report: true, state: 'error' }],
    [{ validate: 'success', begin: 'success', ci: 'skipped' }, { report: true, state: 'error' }],
    [{ validate: 'success', begin: 'success', ci: 'timed_out' }, { report: true, state: 'error' }],
    [{ validate: 'success', begin: 'failure', ci: 'failure' }, { report: true, state: 'failure' }],
  ];
  for (const [input, expected] of cases) {
    const got = resolveFinalState(input);
    assert.equal(got.report, expected.report, JSON.stringify(input));
    assert.equal(got.state, expected.state, JSON.stringify(input));
    if (got.state === 'success') {
      assert.deepEqual(input, { validate: 'success', begin: 'success', ci: 'success' });
    }
  }

  assert.deepEqual(DOC.jobs.finalize.needs.sort(), ['begin', 'ci', 'validate']);
  assert.equal(DOC.jobs.finalize.if, 'always()');
  assert.equal(DOC.jobs.begin.needs, 'validate');
  assert.equal(DOC.jobs.ci.needs, 'validate');
  assert.equal(DOC.jobs.finalize['continue-on-error'], undefined);

  const reportSteps = [];
  for (const [jobId, job] of Object.entries(DOC.jobs)) {
    for (const s of job.steps || []) {
      if (s.uses === './.github/actions/report-status') reportSteps.push({ jobId, step: s });
    }
  }
  assert.deepEqual(reportSteps.map((r) => r.jobId).sort(), ['begin', 'finalize']);
  assert.equal(reportSteps[0].step.with.state, 'pending');
  assert.equal(reportSteps[0].step.with.context, STATUS_CONTEXT);
  const finalReport = reportSteps[1].step;
  assert.equal(
    finalReport.if,
    "steps.state.outputs.report == 'true'",
    'finalize only writes when validated and report=true'
  );
  assert.equal(finalReport.with.context, STATUS_CONTEXT);
  assert.equal(finalReport.with.state, '${{ steps.state.outputs.state }}');
  assert.equal(SOURCE.includes("context: ${{ fromJSON"), false, 'context cannot be overridden by payload');
  assert.equal(SOURCE.includes('params_json'), false);
  assert.equal(SOURCE.includes('status_context'), false);
  console.log('ok - aggregate status state machine and single-context static contract');
});

test('resolve-state CLI maps GitHub job results and never echoes raw result input', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'devops-ci-state-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cases = [
    [{ validate: 'success', begin: 'success', ci: 'success' }, 'report=true\nstate=success\ndescription=dev-ops-ci: success\n'],
    [{ validate: 'success', begin: 'success', ci: 'failure' }, 'report=true\nstate=failure\ndescription=dev-ops-ci: failure\n'],
    [{ validate: 'success', begin: 'success', ci: 'cancelled' }, 'report=true\nstate=error\ndescription=dev-ops-ci: error\n'],
    [{ validate: 'failure', begin: 'skipped', ci: 'skipped' }, 'report=false\nstate=error\ndescription=dev-ops-ci: not reported\n'],
  ];
  for (const [env, expected] of cases) {
    const out = path.join(dir, `out-${Math.random().toString(16).slice(2)}`);
    fs.writeFileSync(out, '');
    const res = runNode(['resolve-state'], {
      VALIDATE_RESULT: env.validate,
      BEGIN_RESULT: env.begin,
      CI_RESULT: env.ci,
      GITHUB_OUTPUT: out,
    });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(fs.readFileSync(out, 'utf8'), expected);
  }
  const out = path.join(dir, 'out-evil');
  fs.writeFileSync(out, '');
  const res = runNode(['resolve-state'], {
    VALIDATE_RESULT: 'success',
    BEGIN_RESULT: 'SENTINEL-EVIL-RESULT',
    CI_RESULT: 'success',
    GITHUB_OUTPUT: out,
  });
  assert.equal(res.status, 0);
  const text = fs.readFileSync(out, 'utf8');
  assert.match(text, /state=error/);
  assert.equal(text.includes('SENTINEL'), false);
  assert.equal(res.stdout.includes('SENTINEL'), false);
  console.log('ok - resolve-state CLI fail-safe and sanitized output');
});
