#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const workflowPath = path.join(ROOT, '.github/workflows/cu-release.yml');
const workflow = fs.readFileSync(workflowPath, 'utf8');

function extractBlock(source, name) {
  const marker = `      - name: ${name}\n`;
  const start = source.indexOf(marker);
  assert(start >= 0, `step ${name} exists`);
  const next = source.indexOf('\n      - name:', start + marker.length);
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

// ---------- structural: must capture rc via if/else under bash -e ----------
const publish = extractRun(workflow, 'Publish → qiniu CDN');
assert.match(
  publish,
  /if node scripts\/qiniu-cu-release\.mjs \\\n(?:.*\\\n)*.*; then\n\s*rc=0\n\s*else\n\s*rc=\$\?\n\s*fi/,
  'Publish step 必须用 if/else 捕获脚本退出码',
);
assert.equal(
  /^\s*node scripts\/qiniu-cu-release\.mjs/m.test(publish),
  false,
  '不得裸调用 node(会被 bash -e 在 rc=$? 前中止)',
);
assert.match(publish, /if \[ "\$rc" -eq 2 \]; then\s*\n\s*echo "::warning::cu-release 发布成功但有降级项/);
assert.match(publish, /exit "\$rc"/);
console.log('ok - cu-release Publish step structure captures rc via if/else');

// ---------- runtime: bash -e + stub node for rc=0/2/1/7 + missing secrets ----------
const stepDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cu-release-publish-step-'));
try {
  const binDir = path.join(stepDir, 'bin');
  fs.mkdirSync(binDir);
  const stubLog = path.join(stepDir, 'node.log');
  const stubNode = path.join(binDir, 'node');
  fs.writeFileSync(
    stubNode,
    '#!/bin/sh\nprintf \'%s\\n\' "$*" >> "$STUB_LOG"\nexit "$STUB_RC"\n',
  );
  fs.chmodSync(stubNode, 0o755);
  const scriptPath = path.join(stepDir, 'publish.sh');
  fs.writeFileSync(scriptPath, publish + '\n');

  const baseEnv = {
    ...process.env,
    PATH: `${binDir}:${process.env.PATH}`,
    QINIU_ACCESS_KEY: 'test-ak',
    QINIU_SECRET_KEY: 'test-sk',
    RUNNER_TEMP: stepDir,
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
  assert.match(degraded.stdout, /::warning::cu-release 发布成功但有降级项/);

  const failed = runStep(1);
  assert.equal(failed.status, 1, failed.stderr);
  assert.equal(failed.stdout.includes('::warning::'), false);

  const failedOther = runStep(7);
  assert.equal(failedOther.status, 7, failedOther.stderr);

  const calls = fs.readFileSync(stubLog, 'utf8').trim().split('\n');
  assert.equal(calls.length, 4);
  assert.equal(
    calls[0],
    `scripts/qiniu-cu-release.mjs --manifest ${stepDir}/cu-src/manifest.json --bucket hiredchina-npm-mirror --key-prefix packages/cu-releases --keep 3 --base-url https://npm.hiredchina.com`,
  );

  const missingSecrets = runStep(0, { QINIU_ACCESS_KEY: '' });
  assert.equal(missingSecrets.status, 1, '缺 secrets 仍应硬失败');
  assert.match(missingSecrets.stdout, /未配置 QINIU keys/);
  assert.equal(fs.readFileSync(stubLog, 'utf8').trim().split('\n').length, 4, '缺 secrets 不得调用脚本');
} finally {
  fs.rmSync(stepDir, { recursive: true, force: true });
}
console.log('ok - cu-release Publish step captures degraded rc=2 under bash -e (warning + exit 0), other non-zero still fails');
