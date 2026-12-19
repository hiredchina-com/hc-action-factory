import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyRunJobs, isTerminalRun } from './local-desktop-publish-watch.mjs';

const MAC_LEG = { name: 'desktop-build / mac dmg+zip (arm64)', conclusion: 'success' };
const MAC_LEG_X64 = { name: 'desktop-build / mac dmg+zip (x64)', conclusion: 'success' };
const WIN_LEG = { name: 'desktop-build / win nsis (x64)', conclusion: 'success' };
const RESOLVE_JOB = { name: 'desktop-build / resolve params', conclusion: null };

test('jobs 为空 → pending(jobs-not-registered),不标 non-desktop', () => {
  assert.deepEqual(classifyRunJobs({ jobs: [], run: { status: 'in_progress' } }), {
    status: 'pending', reason: 'jobs-not-registered',
  });
});

test('回归 D10: 只有非构建 job 且 run 未终态(in_progress)→ pending,不标 skipped', () => {
  const verdict = classifyRunJobs({
    jobs: [RESOLVE_JOB],
    run: { status: 'in_progress', conclusion: null },
  });
  assert.equal(verdict.status, 'pending');
  assert.equal(verdict.reason, 'legs-not-registered');
  assert.deepEqual(verdict.jobNames, ['desktop-build / resolve params']);
});

test('回归 D10: run queued/waiting/requested 且无构建腿 → 一律 pending', () => {
  for (const status of ['queued', 'waiting', 'requested', 'pending']) {
    const verdict = classifyRunJobs({ jobs: [RESOLVE_JOB], run: { status, conclusion: null } });
    assert.equal(verdict.status, 'pending', `status=${status}`);
  }
});

test('run 缺 status 且无 conclusion → 保守按未终态 pending', () => {
  assert.equal(isTerminalRun({}), false);
  assert.equal(isTerminalRun(null), false);
  const verdict = classifyRunJobs({ jobs: [RESOLVE_JOB], run: null });
  assert.equal(verdict.status, 'pending');
});

test('仅 run 已终态且确无构建腿才标 non-desktop,并带审计字段', () => {
  const verdict = classifyRunJobs({
    jobs: [RESOLVE_JOB],
    run: { status: 'completed', conclusion: 'success' },
  });
  assert.deepEqual(verdict, {
    status: 'non-desktop',
    runStatus: 'completed',
    conclusion: 'success',
    jobNames: ['desktop-build / resolve params'],
  });
});

test('终态判定:completed 或带 conclusion 才算终态', () => {
  assert.equal(isTerminalRun({ status: 'completed', conclusion: 'success' }), true);
  assert.equal(isTerminalRun({ conclusion: 'success' }), true);
  assert.equal(isTerminalRun({ status: 'completed', conclusion: null }), true);
  assert.equal(isTerminalRun({ status: 'in_progress', conclusion: null }), false);
});

test('有构建腿 → desktop,统计成功腿数(非终态也识别为构建 run)', () => {
  assert.deepEqual(classifyRunJobs({
    jobs: [RESOLVE_JOB, MAC_LEG, MAC_LEG_X64, WIN_LEG],
    run: { status: 'in_progress', conclusion: null },
  }), { status: 'desktop', legs: 3, ok: 3 });

  const pending = classifyRunJobs({
    jobs: [MAC_LEG, { ...MAC_LEG_X64, conclusion: 'failure' }, { ...WIN_LEG, conclusion: null }],
    run: { status: 'in_progress', conclusion: null },
  });
  assert.deepEqual(pending, { status: 'desktop', legs: 3, ok: 1 });
});

test('job 名不匹配(如 desktop-ci)不是构建腿', () => {
  const verdict = classifyRunJobs({
    jobs: [{ name: 'desktop-ci / test', conclusion: 'success' }],
    run: { status: 'completed', conclusion: 'success' },
  });
  assert.equal(verdict.status, 'non-desktop');
});
