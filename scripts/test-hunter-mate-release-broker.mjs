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
console.log('ok - workflow credential split and fixed publish argv');

function assertReadbackBudget(label, script) {
  const loops = [...script.matchAll(/for attempt in \$\(seq 1 (\d+)\); do/g)];
  assert(loops.length >= 1, `${label} has a registry readback loop`);
  for (const [, count] of loops) {
    assert(Number(count) >= 24, `${label} readback attempts must be >= 24 (got ${count})`);
  }
  assert.match(script, /sleep \$\(\( attempt\*5 < 30 \? attempt\*5 : 30 \)\)/, `${label} readback uses linear backoff 5s->30s`);
  assert(!/sleep 5(\s|$)/.test(script), `${label} readback no longer uses fixed 5s sleeps`);
  assert(!/seq 1 12\b/.test(script), `${label} readback no longer stops at 12 attempts`);
  assert.match(script, /npm registry readback did not confirm/, `${label} readback remains a hard release gate`);
}

assert(publishJob.includes('npm view "${NAME}@${VERSION}" version --registry "$REGISTRY"'), 'Publish still reads back the exact version from the pinned registry');
assertReadbackBudget('hunter-mate-publish', publishJob);
const perPackagePublish = workflowStep(workflow, 'Publish (per-package, skip existing)');
assert(perPackagePublish.includes('npm view "${NAME}@${VER}" version'), 'Per-package publish still reads back the exact version');
assertReadbackBudget('publish (per-package)', perPackagePublish);
console.log('ok - registry readback budget is 24+ attempts with 5s->30s linear backoff');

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
