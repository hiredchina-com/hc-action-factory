import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { uploadFile } from './qiniu-desktop-release.mjs';
import {
  isImmutableVersionKey,
  shouldSkipExistingUpload,
} from './qiniu-desktop-upload-policy.mjs';

const PREFIX = 'packages/huntermate-desktop-releases';

function tmpFile(t, bytes = Buffer.from('manifest-bytes')) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qiniu-desktop-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'file');
  fs.writeFileSync(file, bytes);
  return file;
}

test('isImmutableVersionKey: 仅 v<ver>/ 路径不可变,根目录清单可变', () => {
  assert.equal(isImmutableVersionKey(`${PREFIX}/v0.3.39/HunterMate-0.3.39-arm64.dmg`, PREFIX), true);
  assert.equal(isImmutableVersionKey(`${PREFIX}/v0.3.39/sub/extra.bin`, PREFIX), true);
  assert.equal(isImmutableVersionKey(`${PREFIX}/latest.yml`, PREFIX), false);
  assert.equal(isImmutableVersionKey(`${PREFIX}/latest-mac.yml`, PREFIX), false);
  assert.equal(isImmutableVersionKey(`${PREFIX}/appcast-arm64.xml`, PREFIX), false);
  assert.equal(isImmutableVersionKey(`${PREFIX}/appcast-x64.xml`, PREFIX), false);
  assert.equal(isImmutableVersionKey(`${PREFIX}/latest.json`, PREFIX), false);
  // 非 v<ver>/ 路径(含其他前缀)同样不放行 size-skip
  assert.equal(isImmutableVersionKey(`${PREFIX}/other/file.exe`, PREFIX), false);
  assert.equal(isImmutableVersionKey('v0.3.39/file.exe', ''), true);
});

test('shouldSkipExistingUpload: 根目录可变清单禁止按大小跳过(P0-1 回归)', () => {
  for (const name of ['latest.yml', 'latest-mac.yml', 'appcast-arm64.xml', 'appcast-x64.xml', 'latest.json']) {
    const key = `${PREFIX}/${name}`;
    // 0.3.39 事故:新清单与旧对象等长(397/934B)
    assert.equal(shouldSkipExistingUpload({
      key, keyPrefix: PREFIX, localSize: 397, remoteSize: 397,
    }), false, name);
  }
  assert.equal(shouldSkipExistingUpload({
    key: `${PREFIX}/v0.3.39/HunterMate-0.3.39-arm64.dmg`, keyPrefix: PREFIX, localSize: 100, remoteSize: 100,
  }), true);
  assert.equal(shouldSkipExistingUpload({
    key: `${PREFIX}/v0.3.39/HunterMate-0.3.39-arm64.dmg`, keyPrefix: PREFIX, localSize: 100, remoteSize: 99,
  }), false);
  assert.equal(shouldSkipExistingUpload({
    key: `${PREFIX}/v0.3.39/HunterMate-0.3.39-arm64.dmg`, keyPrefix: PREFIX, localSize: 100, remoteSize: null,
  }), false);
  assert.equal(shouldSkipExistingUpload({
    key: `${PREFIX}/v0.3.39/HunterMate-0.3.39-arm64.dmg`, keyPrefix: PREFIX, localSize: 100, remoteSize: 100,
    forceOverwrite: true,
  }), false);
});

test('uploadFile: 根目录可变清单等长也不探测远端、无条件上传(P0-1 回归)', async (t) => {
  const data = Buffer.from('x'.repeat(397));
  const file = tmpFile(t, data);
  for (const name of ['latest.yml', 'latest-mac.yml', 'appcast-arm64.xml', 'appcast-x64.xml', 'latest.json']) {
    const key = `${PREFIX}/${name}`;
    const uploads = [];
    const logs = [];
    let probed = 0;
    const res = await uploadFile(key, file, {
      probeRemoteSize: () => { probed += 1; return data.length; },
      uploadImpl: async (k, f) => { uploads.push({ k, f }); return { key: k, hash: 'uploaded' }; },
      log: (m) => logs.push(m),
    });
    assert.deepEqual(res, { key, hash: 'uploaded' }, name);
    assert.equal(probed, 0, `${name} 不应调用 remoteObjectSize(size-skip 禁用)`);
    assert.equal(uploads.length, 1, `${name} 必须上传`);
    assert.equal(uploads[0].f, file);
    assert.ok(logs.some((l) => /无条件覆盖上传/.test(l)), logs.join('\n'));
  }
});

test('uploadFile: v<ver>/ 不可变 key 远端同尺寸仍跳过(保留断点续跑)', async (t) => {
  const file = tmpFile(t, Buffer.alloc(1024, 7));
  const key = `${PREFIX}/v0.3.39/HunterMate-0.3.39-mac-arm64.zip`;
  const logs = [];
  let uploads = 0;
  let probedKey = null;
  const res = await uploadFile(key, file, {
    probeRemoteSize: (k) => { probedKey = k; return 1024; },
    uploadImpl: async () => { uploads += 1; return { key }; },
    log: (m) => logs.push(m),
  });
  assert.deepEqual(res, { skipped: true });
  assert.equal(probedKey, key);
  assert.equal(uploads, 0);
  assert.ok(logs.some((l) => /跳过上传/.test(l)), logs.join('\n'));
});

test('uploadFile: v<ver>/ 不可变 key 尺寸不同或 forceOverwrite → 上传', async (t) => {
  const file = tmpFile(t, Buffer.alloc(2048, 1));
  const key = `${PREFIX}/v0.3.39/HunterMate-0.3.39-mac-arm64.zip`;
  let uploads = 0;
  const res = await uploadFile(key, file, {
    probeRemoteSize: () => 1024,
    uploadImpl: async (k) => { uploads += 1; return { key: k }; },
    log: () => {},
  });
  assert.deepEqual(res, { key });
  assert.equal(uploads, 1);

  let probed = 0;
  const forced = await uploadFile(key, file, {
    forceOverwrite: true,
    probeRemoteSize: () => { probed += 1; return 2048; },
    uploadImpl: async (k) => { uploads += 1; return { key: k, forced: true }; },
    log: () => {},
  });
  assert.deepEqual(forced, { key, forced: true });
  assert.equal(probed, 0);
  assert.equal(uploads, 2);
});
