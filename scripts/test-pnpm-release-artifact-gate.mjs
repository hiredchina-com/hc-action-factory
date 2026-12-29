#!/usr/bin/env node
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/pnpm-release.yml'), 'utf8');
function extractStep(name, nextName) {
  const start = workflow.indexOf(`      - name: ${name}`);
  const end = workflow.indexOf(`      - name: ${nextName}`, start);
  assert(start >= 0 && end > start, `workflow step ${name} exists`);
  const block = workflow.slice(start, end);
  const run = block.indexOf('        run: |\n');
  assert(run >= 0);
  return block.slice(run + '        run: |\n'.length).split('\n')
    .filter((line) => !line.trim() || line.startsWith('          '))
    .map((line) => line.slice(10)).join('\n');
}
const perPackage = extractStep('Publish (per-package, skip existing)', 'Post dispatches');
const recursive = extractStep('Publish (recursive)', 'Publish (per-package, skip existing)');
const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-publish-flow-'));
const repo = path.join(fixtureRoot, 'repo');
const bin = path.join(fixtureRoot, 'bin');
const runnerTemp = path.join(fixtureRoot, 'runner-temp');
fs.mkdirSync(path.join(repo, 'packages/cli'), { recursive: true });
fs.mkdirSync(path.join(repo, 'scripts/release-artifact'), { recursive: true });
fs.mkdirSync(bin, { recursive: true });
fs.mkdirSync(path.join(runnerTemp, 'factory-actions'), { recursive: true });
fs.copyFileSync(path.join(ROOT, 'scripts/verify-release-artifact-evidence.mjs'), path.join(runnerTemp, 'factory-actions/verify-release-artifact-evidence.mjs'));
fs.writeFileSync(path.join(repo, 'packages/cli/package.json'), JSON.stringify({ name: 'hunter-mate', version: '9.9.9' }));
const sourceSha = 'a'.repeat(40);
const params = {
  npm_access: 'public', packages: ['packages/cli'],
  publish_gates: [{ before_dir: 'packages/cli', artifact_script: 'node scripts/release-artifact/gate.mjs --ci' }],
};
const mockNpm = `#!/usr/bin/env node
const fs=require('node:fs'); const path=require('node:path');
const root=process.env.FIXTURE_ROOT; const command=process.argv[2];
if(command==='view') {
  if(fs.existsSync(path.join(root,'published.json'))) fs.appendFileSync(path.join(root,'readback.log'),'view\\n');
  if(process.env.REGISTRY_READBACK_FAIL==='1') process.exit(1);
  if(fs.existsSync(path.join(root,'published.json'))) { process.stdout.write('9.9.9\\n'); process.exit(0); }
  process.exit(1);
}
if(command==='pack') {
  const destination=process.argv[process.argv.indexOf('--pack-destination')+1];
  const filename='hunter-mate-9.9.9.tgz';
  fs.writeFileSync(path.join(destination,filename),'exact factory artifact');
  process.stdout.write(JSON.stringify([{filename}]));
  process.exit(0);
}
if(command==='publish') {
  const artifact=process.argv[3];
  fs.writeFileSync(path.join(root,'published.json'),JSON.stringify({artifact,args:process.argv.slice(2)}));
  process.exit(0);
}
process.exit(2);
`;
fs.writeFileSync(path.join(bin, 'npm'), mockNpm, { mode: 0o755 });
fs.writeFileSync(path.join(bin, 'pnpm'), '#!/usr/bin/env bash\necho unexpected-pnpm >> "$FIXTURE_ROOT/pnpm.log"\nexit 2\n', { mode: 0o755 });
fs.writeFileSync(path.join(bin, 'sleep'), '#!/usr/bin/env bash\nexit 0\n', { mode: 0o755 });
fs.writeFileSync(path.join(repo, 'scripts/release-artifact/gate.mjs'), `
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
const file=process.env.RELEASE_ARTIFACT; const bytes=fs.readFileSync(file); const now=Date.now();
const evidence={schema:'harness.artifact-qa/v1',status:'PASS',mode:'ci-smoke',repository:process.env.RELEASE_REPOSITORY,
sourceSha:process.env.RELEASE_SOURCE_SHA,package:{name:'hunter-mate',version:'9.9.9'},
artifact:{filename:path.basename(file),sha256:crypto.createHash('sha256').update(bytes).digest('hex'),bytes:bytes.length},
checks:{cleanInstall:{status:'PASS',packageManager:'npm',lifecycleScripts:'requested'},httpSmoke:{status:'PASS',pageStatus:200,assetsChecked:2},cleanup:{status:'PASS'},schemaInitialization:{status:'PASS',method:'exact-artifact-bundled-server-synchronize'},isolation:{status:'PASS',probation:true,saasBackend:'loopback-fixture',automaticSync:false,serverEnvironment:'minimal-allowlist',unexpectedFixtureRoutes:0,resourceReporting:false,telemetryReporting:false}},startedAt:new Date(now-2000).toISOString(),finishedAt:new Date(now-1000).toISOString(),expiresAt:new Date(now+60000).toISOString()};
if(process.env.TAMPER==='1') evidence.artifact.sha256='0'.repeat(64);
fs.writeFileSync(process.env.RELEASE_ARTIFACT_EVIDENCE,JSON.stringify(evidence));
`);
const env = {
  ...process.env,
  PATH: `${bin}:${process.env.PATH}`,
  FIXTURE_ROOT: fixtureRoot,
  PARAMS: JSON.stringify(params),
  RELEASE_SOURCE_SHA: sourceSha,
  RELEASE_REPOSITORY: 'hiredchina-com/hunter-mate',
  TARGET_REPOSITORY: 'hiredchina-com/hunter-mate',
  NODE_AUTH_TOKEN: 'fixture-only',
  RUNNER_TEMP: runnerTemp,
  GITHUB_OUTPUT: path.join(fixtureRoot, 'github-output'),
};
function run(script, extraEnv = {}) {
  return spawnSync('bash', ['-euo', 'pipefail', '-c', script], { cwd: repo, env: { ...env, ...extraEnv }, encoding: 'utf8', timeout: 30_000 });
}
let result = run(perPackage);
assert.equal(result.status, 0, result.stderr);
const published = JSON.parse(fs.readFileSync(path.join(fixtureRoot, 'published.json'), 'utf8'));
const digest = createHash('sha256').update(fs.readFileSync(published.artifact)).digest('hex');
assert.equal(published.args[0], 'publish');
assert.match(published.artifact, /hunter-mate-9\.9\.9\.tgz$/);
assert.equal(fs.readFileSync(published.artifact, 'utf8'), 'exact factory artifact');
assert(!fs.existsSync(path.join(fixtureRoot, 'pnpm.log')), 'exact tarball path must not invoke pnpm publish');
console.log(`ok - per-package gate publishes the accepted tarball sha256=${digest}`);

fs.rmSync(path.join(fixtureRoot, 'published.json'));
const overriddenParams = structuredClone(params);
overriddenParams.publish_gates[0].artifact_script = 'node gate-fixture.cjs';
result = run(perPackage, { PARAMS: JSON.stringify(overriddenParams) });
assert.notEqual(result.status, 0, 'an arbitrary evidence writer must not replace the real gate');
assert.match(result.stderr, /requires the immutable artifact QA command/);
assert(!fs.existsSync(path.join(fixtureRoot, 'published.json')), 'gate override must stop before npm publish');
console.log('ok - arbitrary artifact_script override is rejected before publish');

result = run(perPackage, { TAMPER: '1' });
assert.notEqual(result.status, 0, 'tampered evidence must fail');
assert(!fs.existsSync(path.join(fixtureRoot, 'published.json')), 'tampered evidence must stop before npm publish');
console.log('ok - tampered evidence stops before npm publish');

result = run(recursive);
assert.notEqual(result.status, 0, 'hunter-mate recursive publish must fail');
assert.match(result.stderr, /recursive publish is forbidden/);
assert(!fs.existsSync(path.join(fixtureRoot, 'pnpm.log')), 'recursive guard must stop before pnpm publish');
console.log('ok - hunter-mate recursive publish is rejected');

fs.rmSync(path.join(fixtureRoot, 'readback.log'), { force: true });
result = run(perPackage, { REGISTRY_READBACK_FAIL: '1' });
assert.notEqual(result.status, 0, 'registry readback failure must fail the release');
assert.match(result.stderr, /npm registry readback did not confirm/, JSON.stringify({ status: result.status, error: result.error?.message, stdout: result.stdout, stderr: result.stderr }));
assert.match(result.stderr, /after 72 attempts \(~34m45s budget\)/, 'unconfirmed readback reports the extended budget');
assert.match(result.stderr, /half-success: npm publish exited 0 but registry visibility is unconfirmed/, 'unconfirmed readback is reported as half-success, never as success');
assert.match(result.stderr, /npm view hunter-mate@9\.9\.9 version dist\.integrity/, 'half-success message gives a reproducible verification command');
assert.equal(
  fs.readFileSync(path.join(fixtureRoot, 'readback.log'), 'utf8').trim().split('\n').length,
  72,
  'readback polls the registry the full 72-attempt budget before hard-failing',
);
assert(fs.existsSync(path.join(fixtureRoot, 'published.json')), 'this replay must reach npm publish before readback fails');
console.log('ok - publish exit 0 without registry readback is rejected after 72 attempts (~34m45s) as half-success');
fs.rmSync(fixtureRoot, { recursive: true, force: true });
