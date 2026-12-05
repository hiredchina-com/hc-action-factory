// local-desktop-publish-idempotency.mjs — 发布幂等决策(2026-12-05 hmd 0.3.38 事故)。
// publishOne 在拉完 appcast(仅 ~1KB)拿到 run 版本后先过这里:
//   - 线上已是同版本且资产 HEAD 大小与清单一致 → skip(不下载/不上传)
//   - 线上已是更新版本 → skip(旧 run 不再回滚发布)
//   - 线上同版本但资产大小不符 → publish(走完整流程重传修复)
//   - 线上更旧/无 latest.json → publish
// 纯函数,便于单测;副作用(网络/日志/清理)留在调用方。

export function semverCmp(a, b) {
  const pa = String(a).split('.').map((x) => parseInt(x, 10) || 0);
  const pb = String(b).split('.').map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d;
  }
  return 0;
}

/**
 * @param {{liveVersion?: string|null, runVersion: string,
 *          assetCheck?: {checked:number, problems:string[]}|null}} input
 * @returns {{action:'skip'|'publish', reason:string, ...}}
 */
export function decideIdempotentExit({ liveVersion, runVersion, assetCheck = null }) {
  if (!liveVersion) return { action: 'publish', reason: 'no-live-version' };
  const cmp = semverCmp(liveVersion, runVersion);
  if (cmp < 0) return { action: 'publish', reason: 'newer-run' };
  if (cmp > 0) return { action: 'skip', reason: 'superseded', liveVersion };
  if (!assetCheck) return { action: 'publish', reason: 'asset-check-missing' };
  if (assetCheck.problems.length > 0) {
    return { action: 'publish', reason: 'asset-check-failed', problems: assetCheck.problems };
  }
  return { action: 'skip', reason: 'already-live', assetsChecked: assetCheck.checked };
}
