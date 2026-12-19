// local-desktop-publish-readback.mjs — hmd 桌面发布「5 个更新 feed」读回校验(纯函数)。
//
// 2026-12-18 hmd 0.3.39 事故(复盘 P0-1):根目录可变清单 latest.yml / latest-mac.yml
// 因与旧版等长被上传器 size-skip 静默跳过,而 readback() 只查 latest.json / dev-ops API /
// 三个主二进制,不查 latest.yml / latest-mac.yml / appcast,于是发布脚本绿着报「发布完成」,
// electron-updater(Windows 读 latest.yml、mac 签名路径读 latest-mac.yml)停在 0.3.38。
//
// 本模块补齐读回口径:
//   1. 带 ?ts= cache-buster 拉 5 个 feed(latest.json / latest.yml / latest-mac.yml /
//      appcast-arm64.xml / appcast-x64.xml),断言 version == 目标版本(XML 取 sparkle:version);
//   2. latest.yml / latest-mac.yml 内 url / size / sha512 / blockMapSize 与本地工件一致,
//      且顶层 path / sha512 与 files[0] 一致;
//   3. appcast 的 sparkle:edSignature(EdDSA 签名)在场且非空;
//   4. 再做一次**不带 ?ts= 的普通 GET**(electron-updater 固定取无 query URL),若边缘
//      仍是旧版本 → 上报问题(调用方按失败处理并提示刷新/清除 CDN),不能只靠 cache-buster。
//
// 解析器只覆盖仓库 writeManifests() 生成的 electron-updater generic provider 清单与
// Sparkle generate_appcast 输出形状(均为固定模板),不引入 YAML 依赖。

export const FEED_NAMES = [
  'latest.json',
  'latest.yml',
  'latest-mac.yml',
  'appcast-arm64.xml',
  'appcast-x64.xml',
];

export function stripYamlQuotes(value) {
  const s = String(value ?? '').trim();
  if (s.length >= 2 && ((s.startsWith("'") && s.endsWith("'")) || (s.startsWith('"') && s.endsWith('"')))) {
    return s.slice(1, -1);
  }
  return s;
}

function assignManifestField(target, key, value) {
  if (key === 'url' || key === 'sha512' || key === 'path' || key === 'version' || key === 'releaseDate') {
    target[key] = stripYamlQuotes(value);
  } else if (key === 'size' || key === 'blockMapSize') {
    const n = Number(stripYamlQuotes(value));
    target[key] = Number.isFinite(n) ? n : null;
  }
}

/**
 * 解析 electron-updater latest.yml / latest-mac.yml(仓库固定模板)。
 * @returns {{version:string|null, files:Array<object>, path:string|null, sha512:string|null, releaseDate:string|null}}
 */
export function parseLatestYml(text) {
  const out = { version: null, files: [], path: null, sha512: null, releaseDate: null };
  const lines = String(text ?? '').split(/\r?\n/);
  let inFiles = false;
  let current = null;
  for (const raw of lines) {
    if (!raw.trim() || raw.trim().startsWith('#')) continue;
    const indent = raw.length - raw.trimStart().length;
    const line = raw.trim();
    if (indent === 0) {
      current = null;
      if (line === 'files:') { inFiles = true; continue; }
      inFiles = false;
      const m = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
      if (!m) continue;
      assignManifestField(out, m[1], m[2]);
      continue;
    }
    if (!inFiles) continue;
    if (line.startsWith('- ')) {
      current = {};
      out.files.push(current);
      const rest = line.slice(2).trim();
      if (rest) {
        const m = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(rest);
        if (m) assignManifestField(current, m[1], m[2]);
      }
      continue;
    }
    if (current) {
      const m = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
      if (m) assignManifestField(current, m[1], m[2]);
    }
  }
  return out;
}

function matchTag(text, tag) {
  const m = new RegExp(`<${tag}>\\s*([^<]*?)\\s*</${tag}>`).exec(text);
  return m ? m[1] : null;
}

/**
 * 解析 Sparkle generate_appcast 生成的 appcast-<arch>.xml。
 * @returns {{version:string|null, shortVersion:string|null, title:string|null, edSignature:string|null, enclosureUrl:string|null}}
 */
export function parseAppcast(xml) {
  const text = String(xml ?? '');
  const enclosureMatch = /<enclosure\b([^>]*)\/?>/i.exec(text);
  const attrs = enclosureMatch ? enclosureMatch[1] : '';
  const sigMatch = /\bsparkle:edSignature\s*=\s*"([^"]*)"/i.exec(attrs)
    || /\bsparkle:edSignature\s*=\s*"([^"]*)"/i.exec(text);
  const urlMatch = /\burl\s*=\s*"([^"]*)"/i.exec(attrs);
  return {
    version: matchTag(text, 'sparkle:version'),
    shortVersion: matchTag(text, 'sparkle:shortVersionString'),
    title: matchTag(text, 'title'),
    edSignature: sigMatch ? sigMatch[1].trim() : null,
    enclosureUrl: urlMatch ? urlMatch[1] : null,
  };
}

/** 单个 feed 文本 → { version, edSignature? }(解析失败返回 error)。 */
export function feedInfo(name, text) {
  if (name.endsWith('.json')) {
    try {
      const parsed = JSON.parse(text);
      return { version: typeof parsed?.version === 'string' ? parsed.version : null };
    } catch {
      return { version: null, error: 'JSON 解析失败' };
    }
  }
  if (name.endsWith('.yml') || name.endsWith('.yaml')) {
    return { version: parseLatestYml(text).version };
  }
  if (name.endsWith('.xml')) {
    const a = parseAppcast(text);
    return { version: a.version, edSignature: a.edSignature };
  }
  return { version: null, error: '未知 feed 类型' };
}

/** 清单期望形状(与 writeManifests() 的 entries 顺序一致)。 */
export function expectedManifestEntries(v, files) {
  const urlOf = (f) => `v${v}/${f.name}`;
  return {
    'latest.yml': [
      { file: files.winExe, withBlockMap: true, url: urlOf(files.winExe) },
    ],
    'latest-mac.yml': [
      { file: files.arm64Zip, withBlockMap: true, url: urlOf(files.arm64Zip) },
      { file: files.x64Zip, withBlockMap: true, url: urlOf(files.x64Zip) },
      { file: files.arm64Dmg, withBlockMap: false, url: urlOf(files.arm64Dmg) },
      { file: files.x64Dmg, withBlockMap: false, url: urlOf(files.x64Dmg) },
    ],
  };
}

function verifyOneManifestFile(label, parsed, expected) {
  const problems = [];
  const { file } = expected;
  if (parsed.url !== expected.url) {
    problems.push(`${label} url=${parsed.url ?? '<缺失>'} ≠ ${expected.url}`);
  }
  if (parsed.sha512 !== file.sha512) {
    problems.push(`${label} sha512 与工件不一致`);
  }
  if (parsed.size !== file.size) {
    problems.push(`${label} size=${parsed.size ?? '<缺失>'} ≠ 工件 ${file.size}`);
  }
  if (expected.withBlockMap && file.blockMapSize != null) {
    if (parsed.blockMapSize !== file.blockMapSize) {
      problems.push(`${label} blockMapSize=${parsed.blockMapSize ?? '<缺失>'} ≠ 工件 ${file.blockMapSize}`);
    }
  } else if (parsed.blockMapSize != null && file.blockMapSize == null) {
    problems.push(`${label} 含 blockMapSize=${parsed.blockMapSize} 但本地无 blockmap 工件`);
  }
  return problems;
}

/** 校验 latest.yml / latest-mac.yml 文本与本地工件(files)一致。 */
export function verifyManifestText(name, text, v, files) {
  const problems = [];
  const parsed = parseLatestYml(text);
  if (parsed.version !== v) {
    problems.push(`${name} version=${parsed.version ?? '<缺失>'} ≠ ${v}`);
  }
  const expectedList = expectedManifestEntries(v, files)[name];
  if (!expectedList) return problems;
  if (parsed.files.length !== expectedList.length) {
    problems.push(`${name} files 条数=${parsed.files.length} ≠ 期望 ${expectedList.length}`);
  }
  for (let i = 0; i < expectedList.length; i += 1) {
    const parsedFile = parsed.files[i];
    const label = `${name} files[${i}]`;
    if (!parsedFile) { problems.push(`${label} 缺失`); continue; }
    problems.push(...verifyOneManifestFile(label, parsedFile, expectedList[i]));
  }
  const first = expectedList[0];
  if (parsed.path !== first.url) {
    problems.push(`${name} path=${parsed.path ?? '<缺失>'} ≠ ${first.url}`);
  }
  if (parsed.sha512 !== first.file.sha512) {
    problems.push(`${name} 顶层 sha512 与 files[0] 不一致`);
  }
  return problems;
}

/**
 * 拉 5 个 feed 并断言 version == v(可选用 ?ts= cache-buster 或普通 GET)。
 * fetchText(url) 由调用方注入(curl / 测试桩),抛错按该 feed 失败计入 problems。
 * @returns {Promise<{problems:string[], versions:Record<string,string>}>}
 */
export async function checkFeedVersions({
  v, baseUrl, fetchText, feedNames = FEED_NAMES, cacheBust = true, now = Date.now,
}) {
  const problems = [];
  const versions = {};
  for (const name of feedNames) {
    const url = cacheBust ? `${baseUrl}/${name}?ts=${now()}` : `${baseUrl}/${name}`;
    let text;
    try {
      text = await fetchText(url);
    } catch (e) {
      problems.push(`${name} GET 失败:${e?.message || e}`);
      continue;
    }
    const info = feedInfo(name, text);
    if (info.error) { problems.push(`${name} 解析失败:${info.error}`); continue; }
    if (info.version == null) { problems.push(`${name} 缺版本字段`); continue; }
    versions[name] = info.version;
    if (info.version !== v) problems.push(`${name} version=${info.version} ≠ ${v}`);
  }
  return { problems, versions };
}

/**
 * 完整 feed 读回:
 *   1) 带 ?ts= 拉 5 个 feed → 版本 == v,yml 清单与工件一致,appcast EdDSA 在场;
 *   2) 不带 ?ts= 普通 GET 5 个 feed → 版本仍 == v(边缘缓存已更新)。
 * @returns {Promise<{problems:string[], versions:Record<string,string>,
 *                    plainVersions:Record<string,string>, plainGetProblems:string[]}>}
 */
export async function verifyReleaseFeeds({
  v, files, baseUrl, fetchText, feedNames = FEED_NAMES, now = Date.now,
}) {
  const problems = [];
  const versions = {};
  for (const name of feedNames) {
    let text;
    try {
      text = await fetchText(`${baseUrl}/${name}?ts=${now()}`);
    } catch (e) {
      problems.push(`带 ts 拉 ${name} 失败:${e?.message || e}`);
      continue;
    }
    const info = feedInfo(name, text);
    if (info.error) { problems.push(`${name} 解析失败:${info.error}`); continue; }
    if (info.version == null) problems.push(`${name} 缺版本字段`);
    else if (info.version !== v) problems.push(`${name} version=${info.version} ≠ ${v}`);
    else versions[name] = info.version;
    if (files && (name === 'latest.yml' || name === 'latest-mac.yml')) {
      problems.push(...verifyManifestText(name, text, v, files));
    }
    if (name.endsWith('.xml') && !info.edSignature) {
      problems.push(`${name} 缺 EdDSA 签名(sparkle:edSignature)`);
    }
  }
  const plain = await checkFeedVersions({
    v, baseUrl, fetchText, feedNames, cacheBust: false, now,
  });
  const plainGetProblems = plain.problems.map((p) => `普通 GET(无 ?ts=) ${p}`);
  return {
    problems: [...problems, ...plainGetProblems],
    versions,
    plainVersions: plain.versions,
    plainGetProblems,
  };
}
