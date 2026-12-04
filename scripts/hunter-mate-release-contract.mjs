#!/usr/bin/env node
/**
 * Server-owned release contract for hunter-mate.
 *
 * The caller (hunter-mate release.yml) may only send repository/sha/run metadata.
 * It cannot choose install commands, build scripts, publish mode, package order,
 * npm access, the artifact gate, or the post-release destinations.
 *
 * This file is part of the publish trust boundary. Changes to it require the same
 * review as the workflow that consumes it, and must never be sourced from the
 * target repository.
 */

export const CONTRACT_VERSION = 1;

export const HUNTER_MATE_RELEASE_CONTRACT = Object.freeze({
  contract_version: CONTRACT_VERSION,
  version_file: 'packages/cli/package.json',
  node: '22',
  pnpm_version: '9',
  install: 'pnpm install --frozen-lockfile',
  scripts: Object.freeze(['lint', 'typecheck', 'test', 'build']),
  verify: [
    'node scripts/check-server-deps-sync.mjs || { echo "✗ server↔CLI 依赖漂移,拒绝发布"; exit 1; }',
    'test -f packages/cli/dist/index.js',
    'test -f packages/shared/dist/index.js',
    "head -1 packages/cli/dist/index.js | grep -q '#!/usr/bin/env node' || { echo \"✗ cli dist 缺 shebang\"; exit 1; }",
    'test -f packages/cli/dist/assets/server/main.mjs || test -f packages/cli/dist/assets/server/main.cjs || test -f packages/cli/dist/assets/server/main.js || { echo "✗ cli dist 缺少 bundled server 资产 (assets/server/main.mjs),请确认 pnpm build 已完整执行 server/extension 构建"; exit 1; }',
    'test -f packages/cli/dist/assets/extension/manifest.json || { echo "✗ cli dist 缺少 bundled extension 资产 (assets/extension/manifest.json),请确认 pnpm build 已完整执行 server/extension 构建"; exit 1; }',
    'echo "✓ dist 完整(cli bin shebang + shared + bundled server/extension assets)"',
  ].join('\n'),
  publish_mode: 'packages',
  packages: Object.freeze(['packages/sync-entities', 'packages/shared', 'packages/cli']),
  artifact_package: 'packages/cli',
  publish_gates: Object.freeze([
    Object.freeze({
      before_dir: 'packages/cli',
      artifact_script: 'node scripts/release-artifact/gate.mjs --ci',
    }),
  ]),
  npm_access: 'public',
  release_name: 'hunter-mate',
  install_cmd: 'npm install -g hunter-mate',
  status_context: 'factory/pnpm-release',
  cdn_mirror: Object.freeze({
    package_dir: 'packages/cli',
    bucket: 'hiredchina-npm-mirror',
    key_prefix: 'packages/hunter-mate-releases',
    keep: 3,
    base_url: 'https://npm.hiredchina.com',
  }),
  notify: Object.freeze({ start: true, finish: 'always' }),
});

export function renderContract() {
  return `${JSON.stringify(HUNTER_MATE_RELEASE_CONTRACT, null, 2)}\n`;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  process.stdout.write(renderContract());
}
