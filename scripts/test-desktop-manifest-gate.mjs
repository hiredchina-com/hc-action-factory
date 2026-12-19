#!/usr/bin/env node
// release-gate F2⑤: 可变清单(latest*.yml / appcast / latest.json 等 root feeds)禁止
// size-skip 的契约断言。脚本侧修复由 T4/T6 负责(qiniu-desktop-upload-policy.mjs +
// local-desktop-publish-readback.mjs);本测试只固化「根目录可变清单必须覆盖上传、
// 5 个 feed 必须读回版本」的边界,防止回归。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isImmutableVersionKey, shouldSkipExistingUpload } from './qiniu-desktop-upload-policy.mjs';
import { uploadFile } from './qiniu-desktop-release.mjs';
import { FEED_NAMES, checkFeedVersions, verifyReleaseFeeds } from './local-desktop-publish-readback.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PREFIX = 'packages/huntermate-desktop-releases';
const ROOT_FEEDS = ['latest.json', 'latest.yml', 'latest-mac.yml', 'appcast-arm64.xml', 'appcast-x64.xml'];

// 1) 策略纯函数:根目录可变清单永不 size-skip;v<ver>/ 不可变 key 保留断点续跑
for (const name of ROOT_FEEDS) {
  const key = `${PREFIX}/${name}`;
  assert.equal(isImmutableVersionKey(key, PREFIX), false, `${name} is a mutable root feed`);
  assert.equal(
    shouldSkipExistingUpload({ key, keyPrefix: PREFIX, localSize: 397, remoteSize: 397 }),
    false,
    `${name} must not size-skip when remote size equals local size (0.3.39 incident: 397/934B)`,
  );
  assert.equal(
    shouldSkipExistingUpload({ key, keyPrefix: PREFIX, localSize: 397, remoteSize: 397, forceOverwrite: true }),
    false,
    `${name} forceOverwrite never skips`,
  );
}
const immutableKey = `${PREFIX}/v0.3.40/HunterMate-0.3.40-arm64.dmg`;
assert.equal(isImmutableVersionKey(immutableKey, PREFIX), true, 'v<ver>/ artifacts stay immutable');
assert.equal(
  shouldSkipExistingUpload({ key: immutableKey, keyPrefix: PREFIX, localSize: 1024, remoteSize: 1024 }),
  true,
  'immutable version key with equal remote size keeps resume-skip',
);
assert.equal(
  shouldSkipExistingUpload({ key: immutableKey, keyPrefix: PREFIX, localSize: 1024, remoteSize: 1023 }),
  false,
);
console.log('ok - mutable root feeds never size-skip; immutable v<ver>/ keys keep resume-skip');

// 2) uploadFile 行为:根目录清单等长也不探测远端、无条件上传
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-manifest-gate-'));
try {
  for (const name of ROOT_FEEDS) {
    const file = path.join(work, name);
    fs.writeFileSync(file, 'x'.repeat(397));
    const key = `${PREFIX}/${name}`;
    let probed = 0;
    let uploads = 0;
    const logs = [];
    const res = await uploadFile(key, file, {
      probeRemoteSize: () => { probed += 1; return 397; },
      uploadImpl: async (k, f) => { uploads += 1; return { key: k, file: f }; },
      log: (m) => logs.push(m),
    });
    assert.deepEqual(res, { key, file }, `${name} must be uploaded`);
    assert.equal(probed, 0, `${name} must not consult remote size for size-skip`);
    assert.equal(uploads, 1, `${name} must be uploaded once`);
    assert.ok(logs.some((l) => /不按大小跳过/.test(l)), logs.join('\n'));
  }
  const big = path.join(work, 'HunterMate-0.3.40-arm64.dmg');
  fs.writeFileSync(big, Buffer.alloc(2048, 3));
  let probes = 0;
  let uploads = 0;
  const skipped = await uploadFile(immutableKey, big, {
    probeRemoteSize: () => { probes += 1; return 2048; },
    uploadImpl: async () => { uploads += 1; return { key: immutableKey }; },
    log: () => {},
  });
  assert.deepEqual(skipped, { skipped: true }, 'immutable artifact with equal remote size skips');
  assert.equal(probes, 1);
  assert.equal(uploads, 0);
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
console.log('ok - uploadFile uploads mutable root feeds unconditionally without remote size probing');

// 3) 读回契约:5 个 feed 全部在册;带 ?ts= 与不带 ?ts= 普通 GET 都要版本 == 目标
assert.deepEqual([...FEED_NAMES].sort(), [...ROOT_FEEDS].sort(), 'readback covers all 5 feeds');
const yml = (version) => `version: ${version}\nfiles: []\npath: v${version}/HunterMate Setup ${version}.exe\n`;
const appcast = (version) => `<rss><channel><item><title>${version}</title><sparkle:version>${version}</sparkle:version>`
  + '<enclosure url="v/x.zip" sparkle:edSignature="eddsa-signature" /></item></channel></rss>';
const feedText = (name, version) => {
  if (name === 'latest.json') return JSON.stringify({ version });
  if (name.endsWith('.yml')) return yml(version);
  return appcast(version);
};
const baseUrl = 'https://npm.hiredchina.com/packages/huntermate-desktop-releases';
{
  const stale = await checkFeedVersions({
    v: '0.3.40',
    baseUrl,
    fetchText: async (url) => {
      const name = ROOT_FEEDS.find((f) => url.includes(`/${f}`));
      return feedText(name, name === 'latest.yml' ? '0.3.39' : '0.3.40');
    },
  });
  assert.match(stale.problems.join('\n'), /latest\.yml version=0\.3\.39 ≠ 0\.3\.40/,
    'stale root feed version must be reported');

  const edgeStale = await verifyReleaseFeeds({
    v: '0.3.40',
    files: undefined,
    baseUrl,
    fetchText: async (url) => {
      const name = ROOT_FEEDS.find((f) => url.includes(`/${f}`));
      const plain = !url.includes('?ts=');
      return feedText(name, plain && name === 'latest-mac.yml' ? '0.3.39' : '0.3.40');
    },
  });
  assert.match(edgeStale.problems.join('\n'), /普通 GET\(无 \?ts=\) latest-mac\.yml version=0\.3\.39 ≠ 0\.3\.40/,
    'plain GET stale edge cache must fail readback');
  assert.equal(edgeStale.versions['latest-mac.yml'], '0.3.40');

  const fresh = await verifyReleaseFeeds({
    v: '0.3.40',
    files: undefined,
    baseUrl,
    fetchText: async (url) => feedText(ROOT_FEEDS.find((f) => url.includes(`/${f}`)), '0.3.40'),
  });
  assert.deepEqual(fresh.problems, [], `all feeds matching must pass: ${fresh.problems.join('; ')}`);
}
const localPublishSource = fs.readFileSync(path.join(ROOT, 'scripts/local-desktop-publish.mjs'), 'utf8');
assert.match(localPublishSource, /verifyReleaseFeeds\(/, 'local-desktop-publish readback wires verifyReleaseFeeds');
assert.match(localPublishSource, /checkFeedVersions\(/, 'idempotent early-exit checks all feed versions');
console.log('ok - desktop readback verifies all 5 feeds with cache-buster and plain GET');
