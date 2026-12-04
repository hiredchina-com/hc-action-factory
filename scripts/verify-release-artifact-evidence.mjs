#!/usr/bin/env node
/** Fail-closed validation performed by the publisher, independently of the gate implementation. */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function requiredEnv(name) {
  const value = process.env[name] || '';
  if (!value) throw new Error(`${name} is required`);
  return value;
}

export function validateArtifactEvidence({ evidence, artifactPath, sourceSha, repository, packageJson, now = Date.now() }) {
  const fail = (message) => { throw new Error(`release artifact evidence rejected: ${message}`); };
  if (evidence.schema !== 'harness.artifact-qa/v1') fail('schema mismatch');
  if (evidence.status !== 'PASS' || evidence.mode !== 'ci-smoke') fail('a complete ci-smoke PASS is required');
  if (evidence.repository !== repository) fail('repository mismatch');
  if (evidence.sourceSha !== sourceSha || !/^[0-9a-f]{40}$/.test(sourceSha)) fail('source SHA mismatch');
  if (evidence.package?.name !== packageJson.name || evidence.package?.version !== packageJson.version) {
    fail('package name/version mismatch');
  }
  if (evidence.checks?.cleanInstall?.status !== 'PASS'
    || evidence.checks?.cleanInstall?.packageManager !== 'npm'
    || evidence.checks?.cleanInstall?.lifecycleScripts !== 'requested'
    || evidence.checks?.httpSmoke?.status !== 'PASS') {
    fail('clean npm install with requested lifecycle scripts and HTTP smoke must both PASS');
  }
  if (evidence.checks.httpSmoke.pageStatus !== 200
    || !Number.isInteger(evidence.checks.httpSmoke.assetsChecked)
    || evidence.checks.httpSmoke.assetsChecked < 1) {
    fail('HTTP smoke must prove /jobs returned 200 and at least one static asset was checked');
  }
  if (evidence.checks?.cleanup?.status !== 'PASS') fail('server, fixture and temporary HOME cleanup must PASS');
  if (evidence.checks?.schemaInitialization?.status !== 'PASS'
    || evidence.checks.schemaInitialization.method !== 'exact-artifact-bundled-server-synchronize') {
    fail('the exact artifact must initialize the empty CI schema before probation smoke');
  }
  const isolation = evidence.checks?.isolation;
  if (isolation?.status !== 'PASS' || isolation.probation !== true
    || isolation.saasBackend !== 'loopback-fixture' || isolation.automaticSync !== false
    || isolation.serverEnvironment !== 'minimal-allowlist' || isolation.unexpectedFixtureRoutes !== 0
    || isolation.resourceReporting !== false || isolation.telemetryReporting !== false) {
    fail('CI probation, minimal environment, loopback isolation and zero unexpected routes are required');
  }
  const startedAt = Date.parse(evidence.startedAt);
  const finishedAt = Date.parse(evidence.finishedAt);
  const expiresAt = Date.parse(evidence.expiresAt);
  if (!Number.isFinite(startedAt) || !Number.isFinite(finishedAt) || !Number.isFinite(expiresAt)) {
    fail('valid startedAt/finishedAt/expiresAt timestamps are required');
  }
  if (startedAt > finishedAt || finishedAt > expiresAt) fail('evidence timestamps are out of order');
  if (startedAt > now || finishedAt > now) fail('evidence completion timestamps cannot be in the future');
  if (expiresAt <= now) fail('evidence is expired');
  if (expiresAt - finishedAt > 24 * 60 * 60 * 1000 + 60_000) fail('evidence validity exceeds the 24-hour release window');
  if (evidence.artifact?.filename !== path.basename(artifactPath)) fail('artifact filename mismatch');
  const bytes = fs.readFileSync(artifactPath);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  if (evidence.artifact?.sha256 !== sha256 || evidence.artifact?.bytes !== bytes.length) fail('artifact digest/size mismatch');
  return { name: packageJson.name, version: packageJson.version, sha256, bytes: bytes.length };
}

function readTarballPackageJson(tarballPath) {
  const maxBytes = 1024 * 1024;
  const raw = execFileSync('tar', ['-xOf', tarballPath, 'package/package.json'], {
    encoding: 'utf8',
    maxBuffer: maxBytes,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (Buffer.byteLength(raw, 'utf8') > maxBytes) throw new Error('tarball package.json exceeds size limit');
  const packageJson = JSON.parse(raw);
  if (packageJson.publishConfig?.registry || packageJson.publishConfig?.tag) {
    throw new Error('tarball publishConfig.registry/tag is forbidden; the broker fixes the publish target');
  }
  return packageJson;
}

export function validateBrokerArtifact({
  artifactDir,
  repository,
  sourceSha,
  runId,
  runAttempt,
  contract,
  contractSha256,
  now = Date.now(),
}) {
  const fail = (message) => { throw new Error(`release broker artifact rejected: ${message}`); };
  if (!contract || !Array.isArray(contract.packages) || typeof contract.artifact_package !== 'string') {
    fail('server-owned contract is required');
  }
  const root = path.resolve(artifactDir);
  const metadataPath = path.join(root, 'metadata.json');
  if (!fs.existsSync(metadataPath)) fail('metadata.json is missing');
  const metadata = JSON.parse(fs.readFileSync(metadataPath, 'utf8'));
  if (metadata.schema !== 'harness.release-broker/v1') fail('schema mismatch');
  if (metadata.repository !== repository) fail('repository mismatch');
  if (!/^[0-9a-f]{40}$/.test(sourceSha) || metadata.sourceSha !== sourceSha) fail('source SHA mismatch');
  if (String(metadata.runId) !== String(runId)) fail('run ID mismatch');
  if (String(metadata.runAttempt) !== String(runAttempt)) fail('run attempt mismatch');
  if (!/^[0-9a-f]{64}$/.test(contractSha256 || '') || metadata.contractSha256 !== contractSha256) {
    fail('contract digest mismatch');
  }
  if (!Array.isArray(metadata.packages) || metadata.packages.length === 0) fail('packages must be non-empty');
  if (!metadata.qaEvidence || metadata.qaEvidence.filename !== 'evidence.json'
    || !/^[0-9a-f]{64}$/.test(metadata.qaEvidence.sha256 || '')) {
    fail('QA evidence identity is missing or malformed');
  }

  const expectedDirs = [...contract.packages];
  const actualDirs = metadata.packages.map((entry) => entry.dir);
  if (actualDirs.length !== expectedDirs.length
    || new Set(actualDirs).size !== actualDirs.length
    || expectedDirs.some((dir) => !actualDirs.includes(dir))) {
    fail('packages do not match the server-owned contract');
  }
  if (!Number.isInteger(metadata.packages.length) || metadata.packages.length < 1) fail('no packages');

  const verified = [];
  for (const entry of metadata.packages) {
    if (!entry || typeof entry !== 'object') fail('malformed package entry');
    if (typeof entry.dir !== 'string' || !expectedDirs.includes(entry.dir)) fail('unexpected package dir');
    if (typeof entry.name !== 'string' || !entry.name) fail('missing package name');
    if (typeof entry.version !== 'string' || !entry.version) fail('missing package version');
    if (typeof entry.filename !== 'string' || entry.filename !== path.basename(entry.filename)
      || entry.filename.includes('/') || entry.filename.includes('\\') || !entry.filename.endsWith('.tgz')) {
      fail(`unsafe artifact filename for ${entry.dir}`);
    }
    if (!/^[0-9a-f]{64}$/.test(entry.sha256 || '')) fail(`invalid sha256 for ${entry.dir}`);
    if (!Number.isInteger(entry.bytes) || entry.bytes < 1) fail(`invalid bytes for ${entry.dir}`);
    const tarballPath = path.join(root, entry.filename);
    if (!fs.existsSync(tarballPath)) fail(`artifact missing for ${entry.dir}`);
    const bytes = fs.readFileSync(tarballPath);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    if (bytes.length !== entry.bytes || sha256 !== entry.sha256) fail(`artifact digest/size mismatch for ${entry.dir}`);
    const packageJson = readTarballPackageJson(tarballPath);
    if (packageJson.name !== entry.name || packageJson.version !== entry.version) {
      fail(`tarball package identity mismatch for ${entry.dir}`);
    }
    verified.push({ ...entry, tarballPath, packageJson });
  }

  const listedTarballs = new Set(verified.map((entry) => entry.filename));
  const unexpectedTarballs = fs.readdirSync(root).filter((name) => name.endsWith('.tgz') && !listedTarballs.has(name));
  if (unexpectedTarballs.length > 0) fail(`unexpected tarballs in artifact: ${unexpectedTarballs.join(', ')}`);

  const evidencePath = path.join(root, metadata.qaEvidence.filename);
  if (!fs.existsSync(evidencePath)) fail('QA evidence file is missing');
  const evidenceBytes = fs.readFileSync(evidencePath);
  const evidenceSha256 = createHash('sha256').update(evidenceBytes).digest('hex');
  if (evidenceSha256 !== metadata.qaEvidence.sha256) fail('QA evidence digest mismatch');
  const evidence = JSON.parse(evidenceBytes.toString('utf8'));

  const artifactPackage = verified.find((entry) => entry.dir === contract.artifact_package);
  if (!artifactPackage) fail(`artifact package ${contract.artifact_package} is missing`);
  validateArtifactEvidence({
    evidence,
    artifactPath: artifactPackage.tarballPath,
    sourceSha,
    repository,
    packageJson: artifactPackage.packageJson,
    now,
  });

  return {
    packages: verified.map(({ name, version, sha256, bytes }) => ({ name, version, sha256, bytes })),
    evidenceSha256,
  };
}

async function main() {
  if (process.argv.includes('--broker-publish')) {
    const value = (name) => {
      const index = process.argv.indexOf(name);
      if (index < 0 || !process.argv[index + 1]) throw new Error(`${name} is required`);
      return process.argv[index + 1];
    };
    const artifactDir = path.resolve(value('--artifact-dir'));
    const contractPath = fileURLToPath(new URL('./hunter-mate-release-contract.mjs', import.meta.url));
    const { HUNTER_MATE_RELEASE_CONTRACT } = await import('./hunter-mate-release-contract.mjs');
    const contractSha256 = createHash('sha256').update(fs.readFileSync(contractPath)).digest('hex');
    const result = validateBrokerArtifact({
      artifactDir,
      repository: value('--repository'),
      sourceSha: value('--source-sha'),
      runId: value('--run-id'),
      runAttempt: value('--run-attempt'),
      contract: HUNTER_MATE_RELEASE_CONTRACT,
      contractSha256,
    });
    console.log(`BROKER_ARTIFACT_VERIFIED packages=${result.packages.length} evidence=${result.evidenceSha256}`);
    return;
  }

  const artifactPath = path.resolve(requiredEnv('RELEASE_ARTIFACT'));
  const evidencePath = path.resolve(requiredEnv('RELEASE_ARTIFACT_EVIDENCE'));
  const packagePath = path.resolve(requiredEnv('RELEASE_PACKAGE_DIR'), 'package.json');
  const result = validateArtifactEvidence({
    evidence: JSON.parse(fs.readFileSync(evidencePath, 'utf8')),
    artifactPath,
    sourceSha: requiredEnv('RELEASE_SOURCE_SHA'),
    repository: requiredEnv('RELEASE_REPOSITORY'),
    packageJson: JSON.parse(fs.readFileSync(packagePath, 'utf8')),
  });
  console.log(`ARTIFACT_EVIDENCE_VERIFIED ${result.name}@${result.version} sha256=${result.sha256} bytes=${result.bytes}`);
}

let invokedAsScript = false;
try {
  invokedAsScript = Boolean(process.argv[1])
    && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
} catch {
  invokedAsScript = false;
}
if (invokedAsScript) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
