import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FEED_NAMES,
  checkFeedVersions,
  expectedManifestEntries,
  feedInfo,
  parseAppcast,
  parseLatestYml,
  verifyManifestText,
  verifyReleaseFeeds,
} from './local-desktop-publish-readback.mjs';

const V = '0.3.39';
const BASE = 'https://cdn.test/packages/huntermate-desktop-releases';

const FILES = {
  winExe: { name: 'HunterMate Setup 0.3.39.exe', size: 476786572, sha512: 'WIN_SHA512==', blockMapSize: 380765 },
  arm64Zip: { name: 'HunterMate-0.3.39-mac-arm64.zip', size: 623775882, sha512: 'ARM_ZIP_SHA512==', blockMapSize: 637356 },
  x64Zip: { name: 'HunterMate-0.3.39-mac-x64.zip', size: 631849973, sha512: 'X64_ZIP_SHA512==', blockMapSize: 645291 },
  arm64Dmg: { name: 'HunterMate-0.3.39-arm64.dmg', size: 561071470, sha512: 'ARM_DMG_SHA512==' },
  x64Dmg: { name: 'HunterMate-0.3.39-x64.dmg', size: 569648819, sha512: 'X64_DMG_SHA512==' },
};

function entry(url, sha, size, blockMapSize) {
  const lines = [`  - url: ${url}`, `    sha512: '${sha}'`, `    size: ${size}`];
  if (blockMapSize != null) lines.push(`    blockMapSize: ${blockMapSize}`);
  return lines.join('\n');
}

function winYml(v = V, files = FILES) {
  return [
    `version: ${v}`,
    'files:',
    entry(`v${v}/${files.winExe.name}`, files.winExe.sha512, files.winExe.size, files.winExe.blockMapSize),
    `path: v${v}/${files.winExe.name}`,
    `sha512: '${files.winExe.sha512}'`,
    "releaseDate: '2026-12-18T10:40:34.000Z'",
    '',
  ].join('\n');
}

function macYml(v = V, files = FILES) {
  return [
    `version: ${v}`,
    'files:',
    entry(`v${v}/${files.arm64Zip.name}`, files.arm64Zip.sha512, files.arm64Zip.size, files.arm64Zip.blockMapSize),
    entry(`v${v}/${files.x64Zip.name}`, files.x64Zip.sha512, files.x64Zip.size, files.x64Zip.blockMapSize),
    entry(`v${v}/${files.arm64Dmg.name}`, files.arm64Dmg.sha512, files.arm64Dmg.size),
    entry(`v${v}/${files.x64Dmg.name}`, files.x64Dmg.sha512, files.x64Dmg.size),
    `path: v${v}/${files.arm64Zip.name}`,
    `sha512: '${files.arm64Zip.sha512}'`,
    "releaseDate: '2026-12-18T10:40:34.000Z'",
    '',
  ].join('\n');
}

function latestJson(v = V) {
  return JSON.stringify({ version: v, publishedAt: '2026-12-18T10:40:34.565Z', assets: {} });
}

function appcastXml(version = V, { signature = 'EdDSA_SIG==' } = {}) {
  const sig = signature ? ` sparkle:edSignature="${signature}"` : '';
  return `<?xml version="1.0" standalone="yes"?>
<rss xmlns:sparkle="http://www.andymatuschak.org/xml-namespaces/sparkle" version="2.0">
    <channel>
        <title>HunterMate</title>
        <item>
            <title>${version}</title>
            <pubDate>Fri, 18 Dec 2026 10:31:28 +0000</pubDate>
            <sparkle:version>${version}</sparkle:version>
            <sparkle:shortVersionString>${version}</sparkle:shortVersionString>
            <enclosure url="https://npm.hiredchina.com/packages/huntermate-desktop-releases/v${version}/HunterMate-${version}-mac-arm64.zip" length="623775882" type="application/octet-stream"${sig}/>
        </item>
    </channel>
</rss>`;
}

function freshFeeds(overrides = {}) {
  return {
    'latest.json': latestJson(),
    'latest.yml': winYml(),
    'latest-mac.yml': macYml(),
    'appcast-arm64.xml': appcastXml(),
    'appcast-x64.xml': appcastXml(),
    ...overrides,
  };
}

function makeFetch({ fresh = freshFeeds(), plain = fresh } = {}) {
  const calls = [];
  const fetchText = async (url) => {
    calls.push(url);
    const u = new URL(url);
    const name = u.pathname.split('/').pop();
    const table = u.search ? fresh : plain;
    if (!(name in table)) throw new Error(`404 ${name}`);
    return table[name];
  };
  return { fetchText, calls };
}

test('parseLatestYml 解析 electron-updater 清单(含空格 url/引号 sha512/blockMapSize)', () => {
  const parsed = parseLatestYml(winYml());
  assert.equal(parsed.version, V);
  assert.equal(parsed.path, `v${V}/HunterMate Setup 0.3.39.exe`);
  assert.equal(parsed.sha512, 'WIN_SHA512==');
  assert.equal(parsed.files.length, 1);
  assert.deepEqual(parsed.files[0], {
    url: `v${V}/HunterMate Setup 0.3.39.exe`,
    sha512: 'WIN_SHA512==',
    size: 476786572,
    blockMapSize: 380765,
  });

  const mac = parseLatestYml(macYml());
  assert.equal(mac.version, V);
  assert.equal(mac.files.length, 4);
  assert.equal(mac.files[0].blockMapSize, 637356);
  assert.equal(mac.files[2].blockMapSize, undefined);
  assert.equal(mac.path, `v${V}/HunterMate-0.3.39-mac-arm64.zip`);
});

test('parseAppcast 解析 sparkle:version / edSignature / enclosure url', () => {
  const a = parseAppcast(appcastXml());
  assert.equal(a.version, V);
  assert.equal(a.shortVersion, V);
  assert.equal(a.title, 'HunterMate');
  assert.equal(a.edSignature, 'EdDSA_SIG==');
  assert.equal(a.enclosureUrl, `https://npm.hiredchina.com/packages/huntermate-desktop-releases/v${V}/HunterMate-0.3.39-mac-arm64.zip`);
});

test('feedInfo 按 feed 类型取版本(XML 取 sparkle:version)', () => {
  assert.deepEqual(feedInfo('latest.json', latestJson()), { version: V });
  assert.deepEqual(feedInfo('latest.yml', winYml()), { version: V });
  assert.deepEqual(feedInfo('latest-mac.yml', macYml()), { version: V });
  assert.deepEqual(feedInfo('appcast-arm64.xml', appcastXml()), { version: V, edSignature: 'EdDSA_SIG==' });
  assert.equal(feedInfo('latest.json', 'not-json').error, 'JSON 解析失败');
});

test('verifyReleaseFeeds: 5 个 feed 新鲜 + 普通 GET 新鲜 → 无问题,先 ?ts= 后普通 GET', async () => {
  const { fetchText, calls } = makeFetch();
  const report = await verifyReleaseFeeds({
    v: V, files: FILES, baseUrl: BASE, fetchText, now: () => 12345,
  });
  assert.deepEqual(report.problems, []);
  assert.deepEqual(report.versions, {
    'latest.json': V, 'latest.yml': V, 'latest-mac.yml': V,
    'appcast-arm64.xml': V, 'appcast-x64.xml': V,
  });
  assert.equal(calls.length, 10);
  assert.deepEqual(calls.slice(0, 5), FEED_NAMES.map((n) => `${BASE}/${n}?ts=12345`));
  assert.deepEqual(calls.slice(5), FEED_NAMES.map((n) => `${BASE}/${n}`));
});

test('P0-1 回归: latest.yml/latest-mac.yml 停在 0.3.38 → 报版本不符', async () => {
  const stale = freshFeeds({
    'latest.yml': winYml('0.3.38', FILES),
    'latest-mac.yml': macYml('0.3.38', FILES),
  });
  const { fetchText } = makeFetch({ fresh: stale, plain: stale });
  const report = await verifyReleaseFeeds({ v: V, files: FILES, baseUrl: BASE, fetchText });
  assert.ok(report.problems.some((p) => /^latest\.yml version=0\.3\.38 ≠ 0\.3\.39/.test(p)), report.problems.join('\n'));
  assert.ok(report.problems.some((p) => /^latest-mac\.yml version=0\.3\.38 ≠ 0\.3\.39/.test(p)), report.problems.join('\n'));
});

test('普通 GET(无 ?ts=)仍旧 → plainGetProblems 上报(边缘缓存未更新)', async () => {
  const plainStale = freshFeeds({
    'latest.yml': winYml('0.3.38', FILES),
    'latest-mac.yml': macYml('0.3.38', FILES),
  });
  const { fetchText } = makeFetch({ fresh: freshFeeds(), plain: plainStale });
  const report = await verifyReleaseFeeds({ v: V, files: FILES, baseUrl: BASE, fetchText });
  assert.equal(report.plainGetProblems.length, 2, report.plainGetProblems.join('\n'));
  assert.ok(report.plainGetProblems.some((p) => /普通 GET\(无 \?ts=\) latest\.yml version=0\.3\.38/.test(p)));
  assert.ok(report.plainGetProblems.some((p) => /普通 GET\(无 \?ts=\) latest-mac\.yml version=0\.3\.38/.test(p)));
  assert.ok(report.problems.some((p) => p.includes('普通 GET(无 ?ts=)')));
});

test('清单 url/size/sha512 与工件不一致 → 逐项报错', async () => {
  const bad = freshFeeds({
    'latest.yml': winYml(V, {
      ...FILES,
      winExe: { ...FILES.winExe, sha512: 'OTHER_SHA==', size: 1 },
    }),
  });
  const { fetchText } = makeFetch({ fresh: bad, plain: bad });
  const report = await verifyReleaseFeeds({ v: V, files: FILES, baseUrl: BASE, fetchText });
  const text = report.problems.join('\n');
  assert.match(text, /latest\.yml files\[0\] sha512 与工件不一致/);
  assert.match(text, /latest\.yml files\[0\] size=1 ≠ 工件 476786572/);
  assert.match(text, /latest\.yml 顶层 sha512 与 files\[0\] 不一致/);
});

test('latest-mac.yml 4 个 files 缺项/错序/blockMapSize 不符 → 报错', async () => {
  const broken = macYml().replace('blockMapSize: 637356', 'blockMapSize: 1')
    .replace('  - url: v0.3.39/HunterMate-0.3.39-arm64.dmg', '  - url: v0.3.39/wrong.dmg');
  const problems = verifyManifestText('latest-mac.yml', broken, V, FILES);
  const text = problems.join('\n');
  assert.match(text, /files\[0\] blockMapSize=1 ≠ 工件 637356/);
  assert.match(text, /files\[2\] url=v0\.3\.39\/wrong\.dmg ≠ v0\.3\.39\/HunterMate-0\.3\.39-arm64\.dmg/);

  const tooFew = macYml().split('\n').filter((l) => !l.includes('HunterMate-0.3.39-x64.dmg')).join('\n');
  const fewProblems = verifyManifestText('latest-mac.yml', tooFew, V, FILES);
  assert.ok(fewProblems.some((p) => /files 条数=3 ≠ 期望 4/.test(p)), fewProblems.join('\n'));
});

test('appcast 缺 EdDSA 签名 / sparkle:version 不符 → 报错', async () => {
  const noSig = freshFeeds({ 'appcast-arm64.xml': appcastXml(V, { signature: '' }) });
  const { fetchText } = makeFetch({ fresh: noSig, plain: noSig });
  const report = await verifyReleaseFeeds({ v: V, files: FILES, baseUrl: BASE, fetchText });
  assert.ok(report.problems.some((p) => /appcast-arm64\.xml 缺 EdDSA 签名/.test(p)), report.problems.join('\n'));

  const oldCast = freshFeeds({ 'appcast-x64.xml': appcastXml('0.3.38') });
  const r2 = await verifyReleaseFeeds({
    v: V, files: FILES, baseUrl: BASE,
    fetchText: makeFetch({ fresh: oldCast, plain: oldCast }).fetchText,
  });
  assert.ok(r2.problems.some((p) => /appcast-x64\.xml version=0\.3\.38 ≠ 0\.3\.39/.test(p)), r2.problems.join('\n'));
});

test('expectedManifestEntries 顺序与 writeManifests 一致', () => {
  const expected = expectedManifestEntries(V, FILES);
  assert.deepEqual(expected['latest.yml'].map((e) => e.url), [`v${V}/HunterMate Setup 0.3.39.exe`]);
  assert.deepEqual(expected['latest-mac.yml'].map((e) => e.url), [
    `v${V}/HunterMate-0.3.39-mac-arm64.zip`,
    `v${V}/HunterMate-0.3.39-mac-x64.zip`,
    `v${V}/HunterMate-0.3.39-arm64.dmg`,
    `v${V}/HunterMate-0.3.39-x64.dmg`,
  ]);
});

test('checkFeedVersions: cacheBust 带 ?ts=,普通 GET 不带;GET 失败/版本不符计入 problems', async () => {
  const calls = [];
  const fetchText = async (url) => {
    calls.push(url);
    if (url.includes('appcast-x64')) throw new Error('curl timeout');
    return latestJson('0.3.38');
  };
  const bust = await checkFeedVersions({ v: V, baseUrl: BASE, fetchText, cacheBust: true, now: () => 99 });
  assert.ok(calls.every((u) => u.includes('?ts=99')));
  assert.ok(bust.problems.some((p) => /latest\.json version=0\.3\.38 ≠ 0\.3\.39/.test(p)));
  assert.ok(bust.problems.some((p) => /appcast-x64\.xml GET 失败:curl timeout/.test(p)));

  calls.length = 0;
  await checkFeedVersions({ v: V, baseUrl: BASE, fetchText, cacheBust: false });
  assert.ok(calls.every((u) => !u.includes('?')));
});
