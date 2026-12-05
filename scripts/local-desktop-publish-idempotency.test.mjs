import test from 'node:test';
import assert from 'node:assert/strict';
import { decideIdempotentExit, semverCmp } from './local-desktop-publish-idempotency.mjs';

test('semverCmp 按数字段比较', () => {
  assert.ok(semverCmp('0.3.38', '0.3.37') > 0);
  assert.ok(semverCmp('0.3.9', '0.3.10') < 0);
  assert.equal(semverCmp('0.3.38', '0.3.38'), 0);
  assert.ok(semverCmp('0.4', '0.3.99') > 0);
});

test('无线上版本 → 正常发布', () => {
  assert.deepEqual(decideIdempotentExit({ liveVersion: null, runVersion: '0.3.38' }),
    { action: 'publish', reason: 'no-live-version' });
});

test('线上更旧 → 正常发布', () => {
  assert.equal(decideIdempotentExit({ liveVersion: '0.3.37', runVersion: '0.3.38' }).action, 'publish');
});

test('同版本 + 资产 HEAD 一致 → 幂等早退(不下载不上传)', () => {
  const d = decideIdempotentExit({
    liveVersion: '0.3.38', runVersion: '0.3.38',
    assetCheck: { checked: 3, problems: [] },
  });
  assert.deepEqual(d, { action: 'skip', reason: 'already-live', assetsChecked: 3 });
});

test('同版本但资产大小不符 → 不早退,走完整发布重传修复', () => {
  const d = decideIdempotentExit({
    liveVersion: '0.3.38', runVersion: '0.3.38',
    assetCheck: { checked: 3, problems: ['mac 大小=1 ≠ 清单 2'] },
  });
  assert.equal(d.action, 'publish');
  assert.equal(d.reason, 'asset-check-failed');
  assert.deepEqual(d.problems, ['mac 大小=1 ≠ 清单 2']);
});

test('同版本但缺资产证据 → 不早退', () => {
  assert.equal(decideIdempotentExit({ liveVersion: '0.3.38', runVersion: '0.3.38' }).reason,
    'asset-check-missing');
});

test('线上已更新 → 跳过旧 run', () => {
  const d = decideIdempotentExit({ liveVersion: '0.3.39', runVersion: '0.3.38' });
  assert.deepEqual(d, { action: 'skip', reason: 'superseded', liveVersion: '0.3.39' });
});
