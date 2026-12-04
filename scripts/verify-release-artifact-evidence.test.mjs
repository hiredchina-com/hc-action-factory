import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { validateArtifactEvidence } from './verify-release-artifact-evidence.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-evidence-test-'));
const artifactPath = path.join(root, 'candidate.tgz');
const bytes = Buffer.from('exact release artifact');
fs.writeFileSync(artifactPath, bytes);
const sourceSha = 'a'.repeat(40);
const packageJson = { name: 'hunter-mate', version: '9.9.9' };
const valid = {
  schema: 'harness.artifact-qa/v1',
  status: 'PASS',
  mode: 'ci-smoke',
  repository: 'hiredchina-com/hunter-mate',
  sourceSha,
  package: packageJson,
  artifact: { filename: path.basename(artifactPath), sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length },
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
  startedAt: '2026-12-03T00:00:00.000Z',
  finishedAt: '2026-12-03T00:01:00.000Z',
  expiresAt: '2026-12-04T00:01:00.000Z',
};
const base = { evidence: valid, artifactPath, sourceSha, repository: valid.repository, packageJson, now: Date.parse('2026-12-03T12:00:00.000Z') };

test('accepts evidence bound to the exact artifact, source and package', () => {
  const result = validateArtifactEvidence(base);
  assert.equal(result.sha256, valid.artifact.sha256);
});

for (const [name, mutate, pattern] of [
  ['FAIL result', (e) => { e.status = 'FAIL'; }, /PASS/],
  ['source mismatch', (e) => { e.sourceSha = 'b'.repeat(40); }, /source SHA/],
  ['package mismatch', (e) => { e.package.version = '1.0.0'; }, /package/],
  ['digest mismatch', (e) => { e.artifact.sha256 = '0'.repeat(64); }, /digest/],
  ['size mismatch', (e) => { e.artifact.bytes += 1; }, /digest/],
  ['expired evidence', (e) => { e.expiresAt = '2026-12-02T00:00:00.000Z'; }, /expired|order/],
  ['missing start time', (e) => { delete e.startedAt; }, /timestamps/],
  ['missing finish time', (e) => { delete e.finishedAt; }, /timestamps/],
  ['out-of-order times', (e) => { e.startedAt = '2026-12-03T00:02:00.000Z'; }, /order/],
  ['future completion', (e) => { e.finishedAt = '2026-12-03T13:00:00.000Z'; e.expiresAt = '2026-12-04T13:00:00.000Z'; }, /future/],
  ['excessive validity', (e) => { e.expiresAt = '2026-12-05T00:02:00.000Z'; }, /24-hour/],
  ['missing artifact filename', (e) => { delete e.artifact.filename; }, /filename/],
  ['artifact filename mismatch', (e) => { e.artifact.filename = 'other.tgz'; }, /filename/],
  ['missing HTTP PASS', (e) => { e.checks.httpSmoke.status = 'FAIL'; }, /HTTP smoke/],
  ['missing page status', (e) => { delete e.checks.httpSmoke.pageStatus; }, /page|200|static asset/],
  ['zero checked assets', (e) => { e.checks.httpSmoke.assetsChecked = 0; }, /static asset/],
  ['non-npm clean install', (e) => { e.checks.cleanInstall.packageManager = 'unknown'; }, /clean npm install/],
  ['cleanup failure', (e) => { e.checks.cleanup.status = 'FAIL'; }, /cleanup/],
  ['missing schema initialization', (e) => { e.checks.schemaInitialization = null; }, /schema/],
  ['isolation failure', (e) => { e.checks.isolation.status = 'FAIL'; }, /isolation/],
  ['late unexpected fixture route', (e) => { e.checks.isolation.unexpectedFixtureRoutes = 1; }, /unexpected routes/],
]) {
  test(`rejects ${name}`, () => {
    const evidence = structuredClone(valid);
    mutate(evidence);
    assert.throws(() => validateArtifactEvidence({ ...base, evidence }), pattern);
  });
}

test.after(() => fs.rmSync(root, { recursive: true, force: true }));
