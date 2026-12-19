// qiniu-desktop-upload-policy.mjs — hmd 桌面发布「按大小跳过」策略(纯函数)。
//
// 2026-12-18 hmd 0.3.39 事故(复盘 P0-1):uploadFile() 的断点续跑启发式
// 「远端对象尺寸 == 本地尺寸即视为已上传 → 跳过」只对 `v<version>/` 下不可变
// 大工件成立;根目录可变清单(latest.yml / latest-mac.yml / appcast-*.xml /
// latest.json)也走同一函数,0.3.39 的新清单字节数恰与 0.3.38 旧对象相等
// (397 / 934)→ 两个清单被静默跳过,electron-updater 永远拿 0.3.38。
//
// 口径:size-skip 仅对 `v<version>/` 下不可变 key 生效;根目录(或任何非
// v<ver>/ 路径)可变清单必须无条件覆盖上传(七牛 uploadToken 用 insertOnly:0,
// 允许覆盖同名 key)。

export function isImmutableVersionKey(key, keyPrefix = '') {
  const k = String(key ?? '');
  const prefix = String(keyPrefix ?? '').replace(/\/+$/, '');
  const rel = prefix && k.startsWith(`${prefix}/`) ? k.slice(prefix.length + 1) : k;
  return /^v[^/]+\/.+/.test(rel);
}

/**
 * @param {{key:string, keyPrefix?:string, localSize?:number|null,
 *          remoteSize?:number|null, forceOverwrite?:boolean}} input
 * @returns {boolean} 是否可安全跳过上传
 */
export function shouldSkipExistingUpload({
  key, keyPrefix = '', localSize, remoteSize, forceOverwrite = false,
}) {
  if (forceOverwrite) return false;
  // 可变清单(非 v<ver>/ 路径)禁止按大小跳过
  if (!isImmutableVersionKey(key, keyPrefix)) return false;
  return remoteSize != null && remoteSize === localSize;
}
