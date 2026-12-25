# hc-action-factory

Internal CI infrastructure. 工厂 = 本机执行的 CI 替代层,摆脱 GitHub Actions
runner 依赖(org 账单/额度故障、runner 饥饿都会让 GH 侧 CI 整体停摆)。

## scripts/auto-merge-dev.mjs

dev → main 自动合并的 **SSOT**(原 `.github/workflows/auto-merge-dev.yml`
已从 hunter-mate / hunter-mate-harness 移除)。

- 注册仓:hunter-mate、hunter-mate-harness、chromepilot、dev-ops、job-pages
  (dev → main;FID-117 iter2 起全覆盖)
- 每仓一个持久缓存克隆(`.cache/auto-merge/<name>`),与工作区完全隔离
- 语义与原 GH workflow 一致:`merge --no-edit` + push;冲突时 abort 并
  开/追加 gh issue;已最新跳过;推送竞态自动重试一次
- **dev-ops 专用状态门**:合并/推送前读取 `origin/dev` 候选 head 的
  `factory/dev-ops-ci` 最新状态(同名按最新时间/id),必须精确 `success`;
  且仅允许 main 快进到已测 dev head(main 非 dev 祖先即拒绝,不生成新 merge
  commit);缺少/失败/pending/API 异常均 fail closed 不更新 main。注册表
  `name=dev-ops` 或 `github`/`remote` 指向 dev-ops 任一命中即进入门禁,
  `github` 必须精确 `hiredchina-com/dev-ops`(错写/缺失 fail closed 拒绝)。
  其他注册仓保持原语义
- 退出码:0 = 全部成功/已最新,1 = 存在冲突/失败或状态门拒绝

```bash
node scripts/auto-merge-dev.mjs                       # 全部注册仓一轮
node scripts/auto-merge-dev.mjs --repo hunter-mate    # 单仓
node --test scripts/auto-merge-dev.test.mjs           # 测试(全本地,12 例)
```

## scripts/local-pipeline.mjs

本地 CI/Release 运行器(参数契约与原 dispatcher 发工厂仓的 params 一致):

- **CI**:main 新提交 → install → lint/typecheck/test/build → verify 门禁 →
  记 state(同 sha 跳过);失败开/追加 gh issue,成功回写 commit status;
- **Release**:version_file 版本 > 最新 v* tag → 同 CI 序列 → 逐包 publish
  (拓扑序、skip 已存在)→ GitHub Release/tag → 七牛镜像 → npmmirror 同步;
- **hunter-mate 例外(Structured Release Broker)**:本地 `--repo hunter-mate`
  release 已退役并 fail-closed。hunter-mate 只能走 factory 的
  `hunter-mate-build-qa` → `hunter-mate-publish`:
  - 调用方只能发送 repository/sha/run 元数据,install/build/gate/package/
    publish/access 合同由 `scripts/hunter-mate-release-contract.mjs` 固定;
  - Build+QA 不引用 `NPM_TOKEN`,只上传同 run 的 immutable artifact
    (tarball bytes/SHA-256 + source/run/contract/evidence 身份);
  - Publish 不 checkout/执行目标仓脚本,校验 artifact digest/run/source 和
    服务端合同 digest 后,只对同一 tarball 执行固定 `npm publish`,再读回
    registry 精确版本;
  - 真实 Environment/required reviewers 与 npm token 隔离仍是远端前提,
    本地测试不代替远端配置读回;
- secrets 走本机环境,放工厂 worktree `.env.local`(gitignored):
  `NPM_TOKEN`(必需)、`QINIU_ACCESS_KEY/SECRET`(七牛镜像)、
  `WECOM_WEBHOOK_URL`(企微通知);缺 NPM_TOKEN 时 release 打 BLOCKED
  并开 issue,CI 不受影响;
- 测试:`node --test scripts/local-pipeline.test.mjs`(3 例,全本地)。

```bash
node scripts/local-pipeline.mjs                 # CI+release 一轮(全注册)
node scripts/local-pipeline.mjs --repo hunter-mate --ci-only
node scripts/local-pipeline.mjs --dry-run       # 跑到 publish 前停
```

## scripts/npmmirror-sync.mjs

npm publish 后对 npmmirror 发 on-demand 同步(防其爬虫漏同步导致国内
安装 E404,`@hunter-mate/sync-entities` 9 天漏同步事故):
`node scripts/npmmirror-sync.mjs <pkg> [pkg...]`。已被 local-pipeline
在发布后自动调用。

## scripts/install-automerge-watcher.sh

把合并轮询装成 launchd 守护(两个 job,幂等重装):

```bash
scripts/install-automerge-watcher.sh             # 安装/重装
scripts/install-automerge-watcher.sh --uninstall # 卸载
```

- `com.hiredchina.factory-automerge`:每 180s 合并轮询,
  日志 `~/Library/Logs/factory-automerge.log`;
- `com.hiredchina.factory-pipeline`:每 300s CI/release 轮询,
  日志 `~/Library/Logs/factory-pipeline.log`。

## scripts/qiniu-release-mirror.mjs

hunter-mate 发版七牛镜像:release workflow 把发布产物(tgz + latest.json +
原生依赖 nativeDeps)传到 `image.hiredchina.com/hunter-mate-releases`。

## PR CI（`.github/workflows/pr-ci.yml`）

`pull_request`（及手动 `workflow_dispatch`）触发的工厂仓门禁,不依赖任何
secrets,fork PR 也可运行。两个 required check(需管理员在 branch protection 配置):

- **`pr-ci-workflow-lint`**:actionlint 1.7.12(`-shellcheck=`,关闭 shellcheck
  以免误伤既有风格告警)+ `node scripts/check-workflow-syntax.mjs`(YAML 解析
  全部 `.github/workflows/*.yml`;对非 pwsh/powershell/cmd/python 的 `run:` 块
  做 `bash -n`,Windows runner 默认 shell 视为 pwsh);
- **`pr-ci-script-tests`**:`node scripts/run-script-tests.mjs`(按
  `scripts/*.test.mjs` 与 `scripts/test-*.mjs` 逐个运行全部脚本测试,汇总失败,
  单个失败/超时不掩盖其他测试)。

本地等价验证(需要 Node 22 + `bash` + `pnpm`(local-pipeline 测试会调用);首次先 `npm ci --ignore-scripts`):

```bash
node scripts/check-workflow-syntax.mjs
node scripts/run-script-tests.mjs
# 若本机装了 actionlint:
actionlint -shellcheck= .github/workflows/*.yml
```
