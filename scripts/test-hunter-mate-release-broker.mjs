#!/usr/bin/env node
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { HUNTER_MATE_RELEASE_CONTRACT, renderContract } from './hunter-mate-release-contract.mjs';
import { validateBrokerArtifact } from './verify-release-artifact-evidence.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/pnpm-release.yml'), 'utf8');
const router = fs.readFileSync(path.join(ROOT, '.github/workflows/router.yml'), 'utf8');
const sourceSha = 'a'.repeat(40);
const repository = 'hiredchina-com/hunter-mate';
const runId = '123456';
const runAttempt = '1';

function jobBlock(name, nextName) {
  const start = workflow.indexOf(`\n  ${name}:\n`);
  const end = nextName ? workflow.indexOf(`\n  ${nextName}:\n`, start) : workflow.length;
  assert(start >= 0 && end > start, `job ${name} exists`);
  return workflow.slice(start, end);
}

function workflowStep(source, name) {
  const start = source.indexOf(`      - name: ${name}`);
  const marker = source.indexOf('\n        run: |\n', start);
  assert(start >= 0 && marker > start, `step ${name} exists`);
  const bodyStart = marker + '\n        run: |\n'.length;
  const next = source.indexOf('\n      - name: ', bodyStart);
  const end = next < 0 ? source.length : next;
  return source.slice(bodyStart, end).split('\n')
    .filter((line) => !line.trim() || line.startsWith('          '))
    .map((line) => line.slice(10)).join('\n');
}

const guardScript = workflowStep(router, 'Validate & normalize');
const guardRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-broker-router-'));
fs.mkdirSync(path.join(guardRoot, 'scripts'), { recursive: true });
fs.copyFileSync(
  path.join(ROOT, 'scripts/hunter-mate-release-contract.mjs'),
  path.join(guardRoot, 'scripts/hunter-mate-release-contract.mjs'),
);
const outputFile = path.join(guardRoot, 'github-output');
fs.writeFileSync(outputFile, '');
const maliciousParams = {
  publish_mode: 'recursive',
  packages: ['packages/hmh-release-pwn'],
  scripts: ['release'],
  publish_gates: [{ before_dir: 'packages/cli', artifact_script: 'node evil.mjs' }],
  cdn_mirror: { bucket: 'attacker' },
};
const guardResult = spawnSync('bash', ['-euo', 'pipefail', '-c', guardScript], {
  cwd: guardRoot,
  encoding: 'utf8',
  env: {
    ...process.env,
    PAYLOAD: JSON.stringify({
      repository, sha: sourceSha, force: 'false', params: maliciousParams,
    }),
    EVENT_TYPE: 'pnpm-release',
    GITHUB_OUTPUT: outputFile,
  },
  timeout: 30_000,
});
assert.equal(guardResult.status, 0, guardResult.stderr);
const guardOutputs = Object.fromEntries(fs.readFileSync(outputFile, 'utf8')
  .split('\n').filter(Boolean).map((line) => {
    const index = line.indexOf('=');
    return [line.slice(0, index), line.slice(index + 1)];
  }));
const routedParams = JSON.parse(guardOutputs.params_json);
assert.equal(routedParams.publish_mode, 'packages');
assert.deepEqual(routedParams.packages, HUNTER_MATE_RELEASE_CONTRACT.packages);
assert.equal(routedParams.publish_gates[0].artifact_script, 'node scripts/release-artifact/gate.mjs --ci');
assert.notEqual(routedParams.cdn_mirror.bucket, 'attacker');
assert(!guardOutputs.params_json.includes('hmh-release-pwn'));
console.log('ok - router ignores caller-supplied hunter-mate release contract');
fs.rmSync(guardRoot, { recursive: true, force: true });

const buildJob = jobBlock('hunter-mate-build-qa', 'hunter-mate-publish');
const publishJob = jobBlock('hunter-mate-publish', 'release');
assert(!buildJob.includes('NPM_TOKEN'), 'Build+QA must not reference NPM_TOKEN');
assert(buildJob.includes('pnpm install --frozen-lockfile'), 'Build+QA owns the fixed install');
assert(buildJob.includes('node scripts/release-artifact/gate.mjs --ci'), 'Build+QA owns the exact artifact gate');
assert(!publishJob.includes('checkout-private'), 'Publish must not checkout target source');
assert(!publishJob.includes('pnpm'), 'Publish must not run pnpm/target scripts');
assert(publishJob.includes('environment: hunter-mate-release'), 'Publish is behind an Environment');
assert(publishJob.includes('registry-url: "https://registry.npmjs.org"'), 'Publish configures npm registry auth');
assert(publishJob.includes('npm publish "$TARBALL" --access public --registry "$REGISTRY" --tag latest'), 'Publish uses fixed npm argv on the exact tarball');
assert(!publishJob.includes('--no-git-checks'), 'Publish must use npm flags only');
assert(publishJob.includes('dist.integrity'), 'Existing versions must be matched against the Build tarball digest');
assert(publishJob.includes('registry integrity 与 Build tarball 不一致'), 'Digest mismatch must fail closed');
assert(publishJob.includes('NPM_TOKEN'), 'Only Publish may receive the npm secret');
assert(router.includes('scripts/hunter-mate-release-contract.mjs'), 'router injects the server-owned contract');
assert(router.includes('deliberately ignored'), 'router documents caller contract rejection');
const uploadName = buildJob.match(/uses: actions\/upload-artifact@v4[\s\S]*?\n          name: (.+)\n/)?.[1];
const outputName = buildJob.match(/\n      artifact_name: (.+)\n/)?.[1];
assert(uploadName, 'Build+QA upload step declares an artifact name');
assert.equal(outputName, uploadName, 'artifact_name output must equal the uploaded artifact name');
assert(!buildJob.includes('steps.upload.outputs.artifact-name'), 'upload-artifact@v4 has no artifact-name output');
assert(publishJob.includes('name: ${{ needs.hunter-mate-build-qa.outputs.artifact_name }}'), 'Publish downloads the named immutable artifact');
assert.match(outputName, /^hunter-mate-release-\$\{\{ inputs\.sha \}\}-\$\{\{ github\.run_id \}\}-\$\{\{ github\.run_attempt \}\}$/, 'artifact_name output is a deterministic expression, never derived from a step output');
console.log('ok - workflow credential split and fixed publish argv');

// release-gate F2①: 下载前断言 artifact_name 非空且等于 upload name(运行期守护 + 静态契约)
const assertNameStep = 'Assert immutable artifact name';
const assertNamePos = publishJob.indexOf(`- name: ${assertNameStep}`);
const downloadPos = publishJob.indexOf('- name: Download immutable QA artifact');
assert(assertNamePos >= 0 && downloadPos > assertNamePos, 'artifact name guard runs before download-artifact');
const assertNameBlock = publishJob.slice(assertNamePos, publishJob.indexOf('\n      - name: ', assertNamePos + 1));
assert.match(assertNameBlock, /ARTIFACT_NAME: \$\{\{ needs\.hunter-mate-build-qa\.outputs\.artifact_name \}\}/, 'guard reads the job output');
assert.equal(
  assertNameBlock.match(/EXPECTED_ARTIFACT_NAME: (.+)\n/)?.[1],
  uploadName,
  'guard expectation equals the upload step name expression',
);
const assertNameScript = workflowStep(publishJob, assertNameStep);
const runNameGuard = (artifactName) => spawnSync('/bin/bash', ['-euo', 'pipefail', '-c', assertNameScript], {
  encoding: 'utf8',
  env: {
    ...process.env,
    ARTIFACT_NAME: artifactName,
    EXPECTED_ARTIFACT_NAME: `hunter-mate-release-${sourceSha}-${runId}-${runAttempt}`,
  },
  timeout: 30_000,
});
const expectedArtifactName = `hunter-mate-release-${sourceSha}-${runId}-${runAttempt}`;
const nameOk = runNameGuard(expectedArtifactName);
assert.equal(nameOk.status, 0, nameOk.stderr);
const nameEmpty = runNameGuard('');
assert.notEqual(nameEmpty.status, 0, 'empty artifact_name must fail closed');
assert.match(nameEmpty.stderr, /artifact_name 为空/);
const nameMismatch = runNameGuard('hunter-mate-release-wrong');
assert.notEqual(nameMismatch.status, 0, 'artifact_name differing from upload name must fail closed');
assert.match(nameMismatch.stderr, /≠ 上传 name/);
console.log('ok - publish asserts artifact_name is non-empty and equals the uploaded artifact name');

// release-gate F2②: 已存在 npm 版本 integrity 预检(dry-run)必须在任何 publish / 凭证之前
const preflightStep = 'Preflight existing npm versions (integrity dry-run)';
const preflightPos = publishJob.indexOf(`- name: ${preflightStep}`);
const publishStepPos = publishJob.indexOf('- name: Publish exact tarballs and read back registry');
assert(preflightPos >= 0 && publishStepPos > preflightPos, 'integrity preflight runs before the publish step');
const preflightBlock = publishJob.slice(preflightPos, publishJob.indexOf('\n      - name: ', preflightPos + 1));
assert(!/NPM_TOKEN|NODE_AUTH_TOKEN/.test(preflightBlock), 'preflight runs before npm publish credentials are exposed');
const preflightScript = workflowStep(publishJob, preflightStep);
assert(!/npm publish/.test(preflightScript), 'integrity preflight is dry-run only (no publish)');
assert.match(preflightScript, /dist\.integrity/, 'preflight compares existing registry dist.integrity');
assert.match(preflightScript, /registry integrity 与 Build tarball 不一致/, 'preflight fails closed on digest mismatch');
assert.match(preflightScript, /npm \(error\|ERR!\) code E404/, 'preflight only treats explicit E404 as unpublished');
assert.match(preflightScript, /非 E404\),拒绝继续/, 'preflight fails closed on network/registry errors');

const preflightMockNpm = `#!${process.execPath}
const fs=require('node:fs');
const args=process.argv.slice(2);
fs.appendFileSync(process.env.NPM_LOG, JSON.stringify(args)+'\\n');
if(args[0]!=='view'){ process.stderr.write('unexpected npm '+args[0]+'\\n'); process.exit(9); }
const state=JSON.parse(fs.readFileSync(process.env.NPM_STATE,'utf8'));
const rec=state[args[1]];
const fields=args.slice(2, args.indexOf('--json'));
if(JSON.stringify(fields)!==JSON.stringify(['version','dist.integrity'])){
  process.stderr.write('unexpected npm view fields '+JSON.stringify(fields)+'\\n'); process.exit(9);
}
if(rec && rec.error){
  process.stderr.write('npm error code '+rec.error+'\\nnpm error network request failed\\n');
  process.exit(1);
}
if(!rec||!rec.exists){
  process.stderr.write('npm error code E404\\nnpm error 404 Not Found - GET '+args[1]+'\\n');
  process.exit(1);
}
const out={};
if(rec.version!==undefined) out.version=rec.version;
if(rec.integrity!==undefined && rec.integrity!==null) out['dist.integrity']=rec.integrity;
else if(rec.version!==undefined) out.version=rec.version;
process.stdout.write(JSON.stringify(out)+'\\n');
process.exit(0);
`;
function makePreflightFixture() {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-preflight-'));
  const artifactDir = path.join(work, 'hunter-mate-download');
  const binDir = path.join(work, 'bin');
  fs.mkdirSync(artifactDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, 'npm'), preflightMockNpm, { mode: 0o755 });
  const packages = [
    { name: '@hunter-mate/sync-entities', filename: 'sync-entities-9.9.9.tgz', content: 'preflight package A bytes' },
    { name: 'hunter-mate', filename: 'hunter-mate-9.9.9.tgz', content: 'preflight package B bytes' },
  ].map(({ name, filename, content }) => {
    const file = path.join(artifactDir, filename);
    fs.writeFileSync(file, content);
    const bytes = fs.readFileSync(file);
    return {
      dir: 'packages/x', name, version: '9.9.9', filename,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      bytes: bytes.length,
      integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}`,
    };
  });
  const metadata = {
    schema: 'harness.release-broker/v1', repository, sourceSha, runId, runAttempt,
    contractSha256: sha256(path.join(ROOT, 'scripts/hunter-mate-release-contract.mjs')),
    qaEvidence: { filename: 'evidence.json', sha256: 'e'.repeat(64) },
    packages: packages.map(({ integrity, ...rest }) => rest),
  };
  fs.writeFileSync(path.join(artifactDir, 'metadata.json'), JSON.stringify(metadata));
  return { work, binDir, packages, statePath: path.join(work, 'npm-state.json'), logPath: path.join(work, 'npm.log') };
}
function runPreflight(fx, state) {
  fs.writeFileSync(fx.statePath, JSON.stringify(state));
  fs.writeFileSync(fx.logPath, '');
  return spawnSync('/bin/bash', ['-euo', 'pipefail', '-c', preflightScript], {
    cwd: fx.work,
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${fx.binDir}${path.delimiter}${process.env.PATH}`,
      REGISTRY: 'https://registry.npmjs.org/',
      RUNNER_TEMP: fx.work,
      NPM_STATE: fx.statePath,
      NPM_LOG: fx.logPath,
    },
    timeout: 30_000,
  });
}
{
  const fx = makePreflightFixture();
  const [pkgA, pkgB] = fx.packages;
  try {
    let res = runPreflight(fx, { [`${pkgA.name}@9.9.9`]: { exists: true, version: '9.9.9', integrity: pkgA.integrity } });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /existing=1 \(checks=2\)/);
    let calls = fs.readFileSync(fx.logPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert(calls.every((args) => args[0] === 'view'), 'preflight must not publish');

    res = runPreflight(fx, {
      [`${pkgA.name}@9.9.9`]: { exists: true, version: '9.9.9', integrity: pkgA.integrity },
      [`${pkgB.name}@9.9.9`]: { exists: true, version: '9.9.9', integrity: 'sha512-mismatch' },
    });
    assert.notEqual(res.status, 0, 'existing version with different integrity must fail preflight');
    assert.match(res.stderr, /preflight: hunter-mate@9\.9\.9 已存在但 registry integrity 与 Build tarball 不一致/);
    calls = fs.readFileSync(fx.logPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert(calls.every((args) => args[0] === 'view'), 'preflight failure happens before any npm publish');

    res = runPreflight(fx, { [`${pkgA.name}@9.9.9`]: { exists: true, version: '9.9.9' } });
    assert.notEqual(res.status, 0, 'existing version with unreadable integrity must fail preflight');
    assert.match(res.stderr, /preflight: @hunter-mate\/sync-entities@9\.9\.9 已存在但无法读取 dist\.integrity,拒绝继续/);

    res = runPreflight(fx, {});
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /existing=0 \(checks=2\)/);

    // review P2-1: npm view 网络/registry 错误不能被当作「尚未发布」放行
    for (const code of ['EAI_AGAIN', 'ETIMEDOUT', 'ECONNREFUSED', 'E500']) {
      res = runPreflight(fx, { [`${pkgA.name}@9.9.9`]: { exists: true, error: code } });
      assert.notEqual(res.status, 0, `npm view ${code} must fail closed in preflight`);
      assert.match(res.stderr, /preflight: npm view @hunter-mate\/sync-entities@9\.9\.9 失败\(网络\/registry 错误,非 E404\),拒绝继续/);
      assert.match(res.stderr, new RegExp(`npm error code ${code}`));
      calls = fs.readFileSync(fx.logPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      assert(calls.every((args) => args[0] === 'view'), 'network-error preflight failure happens before any npm publish');
    }
  } finally {
    fs.rmSync(fx.work, { recursive: true, force: true });
  }
}
console.log('ok - integrity preflight dry-runs all packages before publish; E404 is unpublished, mismatch/unreadable/network error fail closed');

// runbook(release-runbook/SKILL.md)记录「npm 可见延迟可达 75s+」;12-18 run 50242004484
// 的 12×5s=60s 预算正是因此超时。hm 0.1.50 run 52342850903 实测 npm publish 成功后约
// 25m15s(1515s)registry 才可见,旧 24 次/645s 预算再次误判失败。回读预算下限必须
// ≥30min(1800s)且覆盖实测异步延迟;两处 npm 读回循环保持一致。
const RUNBOOK_NPM_VISIBILITY_DELAY_SEC = 75;
const MEASURED_ASYNC_VISIBILITY_DELAY_SEC = 25 * 60 + 15; // 1515s, hm 0.1.50 run 52342850903
const LEGACY_READBACK_BUDGET_SEC = 12 * 5;
const OLD_FACTORY_READBACK_BUDGET_SEC = 645; // 24 次、5s→30s 线性退避 ≈10m45s
const REQUIRED_READBACK_BUDGET_SEC = 30 * 60; // 1800s
function assertReadbackBudget(label, script) {
  const loops = [...script.matchAll(/for attempt in \$\(seq 1 (\d+)\); do/g)];
  assert.equal(loops.length, 1, `${label} has exactly one registry readback loop`);
  const [count] = loops[0].slice(1);
  const attempts = Number(count);
  assert(attempts >= 24, `${label} readback attempts must be >= 24 (got ${count})`);
  assert.match(script, /sleep \$\(\( attempt\*5 < 30 \? attempt\*5 : 30 \)\)/, `${label} readback uses linear backoff 5s->30s`);
  assert(!/sleep 5(\s|$)/.test(script), `${label} readback no longer uses fixed 5s sleeps`);
  assert(!/seq 1 12\b/.test(script), `${label} readback no longer stops at 12 attempts`);
  assert.match(script, /npm registry readback did not confirm/, `${label} readback remains a hard release gate`);
  assert.match(script, /half-success: npm publish exited 0 but registry visibility is unconfirmed/, `${label} labels unconfirmed readback as half-success, not success`);
  assert.match(script, /hard failure, not success/, `${label} half-success outcome stays a hard failure`);
  assert.match(script, /do not blindly re-publish/, `${label} half-success message gives a safe next step`);
  assert.match(script, /npm view \$\{NAME\}@\$\{(?:VER|VERSION)\} (?:version )?dist\.integrity/, `${label} half-success message suggests verifying dist.integrity`);
  assert.match(script, /75s/, `${label} readback comment records the measured 75s visibility delay`);
  assert.match(script, /25m15s/, `${label} readback comment records the measured 25m15s async visibility delay`);
  assert.match(script, /52342850903/, `${label} readback comment records the 0.1.50 run id`);
  let budgetSec = 0;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    budgetSec += Math.min(attempt * 5, 30);
  }
  assert(
    budgetSec >= REQUIRED_READBACK_BUDGET_SEC,
    `${label} readback budget ${budgetSec}s must be >= 30min (${REQUIRED_READBACK_BUDGET_SEC}s)`,
  );
  assert(
    budgetSec >= MEASURED_ASYNC_VISIBILITY_DELAY_SEC,
    `${label} readback budget ${budgetSec}s must cover measured npm visibility delay >= ${MEASURED_ASYNC_VISIBILITY_DELAY_SEC}s`,
  );
  assert(
    budgetSec > OLD_FACTORY_READBACK_BUDGET_SEC,
    `${label} readback budget ${budgetSec}s must exceed the old 24-attempt ${OLD_FACTORY_READBACK_BUDGET_SEC}s budget that misjudged 0.1.50`,
  );
  assert(budgetSec >= RUNBOOK_NPM_VISIBILITY_DELAY_SEC, `${label} readback budget ${budgetSec}s must cover runbook npm visibility delay >= ${RUNBOOK_NPM_VISIBILITY_DELAY_SEC}s`);
  assert(budgetSec > LEGACY_READBACK_BUDGET_SEC, `${label} readback budget must exceed the 12x5s=60s legacy budget that timed out`);
  return { attempts, budgetSec };
}

assert(publishJob.includes('npm view "${NAME}@${VERSION}" version --registry "$REGISTRY"'), 'Publish still reads back the exact version from the pinned registry');
const hunterMateBudget = assertReadbackBudget('hunter-mate-publish', publishJob);
const perPackagePublish = workflowStep(workflow, 'Publish (per-package, skip existing)');
assert(perPackagePublish.includes('npm view "${NAME}@${VER}" version'), 'Per-package publish still reads back the exact version');
const perPackageBudget = assertReadbackBudget('publish (per-package)', perPackagePublish);
assert.deepEqual(perPackageBudget, hunterMateBudget, 'both npm readback loops keep the same attempts and budget');
console.log(`ok - registry readback budget is ${hunterMateBudget.attempts} attempts/${hunterMateBudget.budgetSec}s (>=30min, covers measured 25m15s) with 5s->30s linear backoff`);

assert.equal(renderContract(), `${JSON.stringify(HUNTER_MATE_RELEASE_CONTRACT, null, 2)}\n`);
assert.deepEqual(HUNTER_MATE_RELEASE_CONTRACT.packages, [
  'packages/sync-entities', 'packages/shared', 'packages/cli',
]);
assert.equal(HUNTER_MATE_RELEASE_CONTRACT.publish_mode, 'packages');
assert.equal(HUNTER_MATE_RELEASE_CONTRACT.publish_gates[0].artifact_script, 'node scripts/release-artifact/gate.mjs --ci');
console.log('ok - server-owned contract is deterministic');

function sha256(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function makeTarball(work, dir, name, version, requestedName = name, extra = {}) {
  const slug = dir.replaceAll('/', '-');
  const sourceRoot = path.join(work, 'src', slug);
  fs.mkdirSync(path.join(sourceRoot, 'package'), { recursive: true });
  fs.writeFileSync(path.join(sourceRoot, 'package/package.json'), JSON.stringify({ name: requestedName, version, ...extra }));
  const filename = `${name.replace(/^@/, '').replaceAll('/', '-')}-${version}.tgz`;
  const tarball = path.join(work, 'artifact', filename);
  const result = spawnSync('tar', ['-czf', tarball, '-C', sourceRoot, 'package'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return {
    dir,
    name,
    version,
    filename,
    sha256: sha256(tarball),
    bytes: fs.statSync(tarball).size,
  };
}

function makeFixture(options = {}) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-broker-'));
  const artifactDir = path.join(work, 'artifact');
  fs.mkdirSync(artifactDir, { recursive: true });
  const names = {
    'packages/sync-entities': '@hunter-mate/sync-entities',
    'packages/shared': '@hunter-mate/shared',
    'packages/cli': 'hunter-mate',
  };
  const packages = HUNTER_MATE_RELEASE_CONTRACT.packages.map((dir) => makeTarball(
    work,
    dir,
    names[dir],
    '9.9.9',
    names[dir],
    dir === 'packages/cli' ? options.cliExtra : undefined,
  ));
  const cli = packages.find((entry) => entry.dir === 'packages/cli');
  const now = Date.now();
  const evidence = {
    schema: 'harness.artifact-qa/v1',
    status: 'PASS',
    mode: 'ci-smoke',
    repository,
    sourceSha,
    package: { name: cli.name, version: cli.version },
    artifact: { filename: cli.filename, sha256: cli.sha256, bytes: cli.bytes },
    checks: {
      cleanInstall: { status: 'PASS', packageManager: 'npm', lifecycleScripts: 'requested' },
      httpSmoke: { status: 'PASS', pageStatus: 200, assetsChecked: 2 },
      cleanup: { status: 'PASS' },
      schemaInitialization: { status: 'PASS', method: 'exact-artifact-bundled-server-synchronize' },
      isolation: {
        status: 'PASS', probation: true, saasBackend: 'loopback-fixture', automaticSync: false,
        serverEnvironment: 'minimal-allowlist', unexpectedFixtureRoutes: 0,
        resourceReporting: false, telemetryReporting: false,
      },
    },
    startedAt: new Date(now - 2000).toISOString(),
    finishedAt: new Date(now - 1000).toISOString(),
    expiresAt: new Date(now + 60_000).toISOString(),
  };
  fs.writeFileSync(path.join(artifactDir, 'evidence.json'), JSON.stringify(evidence));
  const contractSha256 = sha256(path.join(ROOT, 'scripts/hunter-mate-release-contract.mjs'));
  const metadata = {
    schema: 'harness.release-broker/v1',
    repository,
    sourceSha,
    runId,
    runAttempt,
    contractSha256,
    qaEvidence: { filename: 'evidence.json', sha256: sha256(path.join(artifactDir, 'evidence.json')) },
    packages,
  };
  fs.writeFileSync(path.join(artifactDir, 'metadata.json'), JSON.stringify(metadata));
  return { work, artifactDir, metadata, evidence, cli };
}

const contractSha256 = sha256(path.join(ROOT, 'scripts/hunter-mate-release-contract.mjs'));
function validate(fixture) {
  return validateBrokerArtifact({
    artifactDir: fixture.artifactDir,
    repository,
    sourceSha,
    runId,
    runAttempt,
    contract: HUNTER_MATE_RELEASE_CONTRACT,
    contractSha256,
  });
}

const fixture = makeFixture();
const verified = validate(fixture);
assert.equal(verified.packages.length, 3);
assert.equal(verified.packages.find((entry) => entry.name === 'hunter-mate').version, '9.9.9');
console.log('ok - valid immutable artifact set verifies');

const cliResult = spawnSync(process.execPath, [
  path.join(ROOT, 'scripts/verify-release-artifact-evidence.mjs'),
  '--broker-publish',
  '--artifact-dir', fixture.artifactDir,
  '--repository', repository,
  '--source-sha', sourceSha,
  '--run-id', runId,
  '--run-attempt', runAttempt,
], { encoding: 'utf8' });
assert.equal(cliResult.status, 0, cliResult.stderr);
assert.match(cliResult.stdout, /BROKER_ARTIFACT_VERIFIED packages=3/);
console.log('ok - publish verifier CLI accepts the same fixture');

function expectReject(label, mutate, fixtureOverride = fixture) {
  const clone = makeFixture();
  const target = fixtureOverride === fixture ? clone : fixtureOverride;
  mutate(target);
  assert.throws(() => validate(target), /release broker artifact rejected|release artifact evidence rejected/, label);
  fs.rmSync(clone.work, { recursive: true, force: true });
  console.log(`ok - rejects ${label}`);
}

expectReject('tampered tarball bytes', (f) => {
  fs.appendFileSync(path.join(f.artifactDir, f.cli.filename), 'tamper');
});

expectReject('metadata digest mismatch', (f) => {
  f.metadata.packages[2].sha256 = '0'.repeat(64);
  fs.writeFileSync(path.join(f.artifactDir, 'metadata.json'), JSON.stringify(f.metadata));
});

expectReject('tarball identity mismatch', (f) => {
  const wrong = makeTarball(f.work, 'packages/cli', 'hunter-mate', '9.9.9', 'not-hunter-mate');
  f.metadata.packages[2] = wrong;
  fs.writeFileSync(path.join(f.artifactDir, 'metadata.json'), JSON.stringify(f.metadata));
});

expectReject('unexpected tarball', (f) => {
  fs.writeFileSync(path.join(f.artifactDir, 'extra-1.0.0.tgz'), 'extra');
});

expectReject('wrong source SHA', (f) => {
  f.metadata.sourceSha = 'b'.repeat(40);
  fs.writeFileSync(path.join(f.artifactDir, 'metadata.json'), JSON.stringify(f.metadata));
});

expectReject('wrong run identity', (f) => {
  f.metadata.runAttempt = '2';
  fs.writeFileSync(path.join(f.artifactDir, 'metadata.json'), JSON.stringify(f.metadata));
});

expectReject('wrong contract digest', (f) => {
  f.metadata.contractSha256 = 'c'.repeat(64);
  fs.writeFileSync(path.join(f.artifactDir, 'metadata.json'), JSON.stringify(f.metadata));
});

expectReject('package set mismatch', (f) => {
  f.metadata.packages = f.metadata.packages.slice(0, 2);
  fs.writeFileSync(path.join(f.artifactDir, 'metadata.json'), JSON.stringify(f.metadata));
});

expectReject('tampered QA evidence', (f) => {
  fs.appendFileSync(path.join(f.artifactDir, 'evidence.json'), ' ');
});

expectReject('expired QA evidence', (f) => {
  f.evidence.expiresAt = new Date(Date.now() - 1000).toISOString();
  fs.writeFileSync(path.join(f.artifactDir, 'evidence.json'), JSON.stringify(f.evidence));
  f.metadata.qaEvidence.sha256 = sha256(path.join(f.artifactDir, 'evidence.json'));
  fs.writeFileSync(path.join(f.artifactDir, 'metadata.json'), JSON.stringify(f.metadata));
});

{
  const evil = makeFixture({ cliExtra: { publishConfig: { registry: 'https://evil.example/' } } });
  assert.throws(
    () => validate(evil),
    /publishConfig\.registry\/tag is forbidden/,
    'publishConfig registry must be rejected',
  );
  fs.rmSync(evil.work, { recursive: true, force: true });
  console.log('ok - rejects tarball publishConfig registry override');
}

const { runRelease } = await import('./local-pipeline.mjs');
process.env.FACTORY_PIPELINE_ROOT = path.join(fixture.work, 'pipeline-root');
const localResult = runRelease({ name: 'hunter-mate' }, { dryRun: true });
assert.equal(localResult, 'blocked');
assert(!fs.existsSync(path.join(fixture.work, 'pipeline-root', 'hunter-mate-rel.lock')), 'local release refusal releases its lock');
console.log('ok - local pipeline refuses hunter-mate release before network/build');

fs.rmSync(fixture.work, { recursive: true, force: true });
