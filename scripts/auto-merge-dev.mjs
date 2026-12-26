#!/usr/bin/env node
/**
 * auto-merge-dev.mjs — 工厂侧 dev → main 自动合并(FID-117 SSOT)
 *
 * 背景:GitHub Actions 版 auto-merge(.github/workflows/auto-merge-dev.yml)依赖
 * org runner——2026-09 账单/额度故障 + 2026-09-13 runner 饥饿两次让 dev→main
 * 停摆。本脚本把合并执行迁到工厂(本机),零 runner 依赖:
 *   - 每个仓一个持久缓存克隆(.cache/auto-merge/<name>),与工作区/其他 worktree
 *     完全隔离;上一轮中断/冲突残留自动清理(reset --hard + clean)
 *   - 合并语义与原 GH workflow 一致:checkout -B main origin/main →
 *     merge --no-edit origin/dev → push main;冲突时 abort + 开/追加 gh issue
 *   - **dev-ops 专用状态门**:name=dev-ops 或 github/remote 指向 dev-ops 任一命中
 *     即进入门禁,目标 github 必须精确为 hiredchina-com/dev-ops(错写/缺失 fail
 *     closed 拒绝合并);仅对该目标查询 origin/dev 候选 head 的
 *     factory/dev-ops-ci 最新状态,必须精确 success;
 *     且只允许 main 快进到已测 dev head(main 非 dev 祖先即拒绝,不生成新
 *     merge commit)。其他注册仓保持原行为。查询/API 异常一律 fail closed。
 *   - 单实例锁(mkdir + pid),launchd 轮询重叠时后到者直接退出
 *   - gh CLI 用于冲突上报及 dev-ops 状态查询(本地凭据),合并不依赖 GitHub API
 *
 * 用法:
 *   node scripts/auto-merge-dev.mjs              # 全部注册仓一轮
 *   node scripts/auto-merge-dev.mjs --repo hunter-mate-harness
 *
 * 环境变量(测试/排障用):
 *   FACTORY_AUTOMERGE_CONFIG   注册表 JSON 路径(默认内置 hunter-mate / hunter-mate-harness)
 *   FACTORY_CACHE_ROOT         缓存克隆根目录(默认 <factory>/.cache/auto-merge)
 *   FACTORY_LOCAL_POOL         本地 bare 池路径,存在则首次克隆走本地(默认 hc-hw repos/)
 *   FACTORY_GH                 gh 可执行文件(测试注入 fake)
 *
 * 退出码:0 = 全部已最新/合并成功;1 = 存在冲突或失败(详情见输出)。
 * @fid FID-117-factory-auto-merge @iter 1
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const FACTORY_ROOT = path.resolve(SCRIPT_DIR, "..");

const DEFAULT_REPOS = [
  {
    name: "hunter-mate",
    remote: "git@github.com:hiredchina-com/hunter-mate.git",
    github: "hiredchina-com/hunter-mate",
  },
  {
    name: "hunter-mate-harness",
    remote: "git@github.com:hiredchina-com/hunter-mate-harness.git",
    github: "hiredchina-com/hunter-mate-harness",
  },
  {
    name: "chromepilot",
    remote: "git@github.com:hiredchina-com/chromepilot.git",
    github: "hiredchina-com/chromepilot",
  },
  {
    name: "dev-ops",
    remote: "git@github.com:hiredchina-com/dev-ops.git",
    github: "hiredchina-com/dev-ops",
  },
  {
    name: "job-pages",
    remote: "git@github.com:hiredchina-com/job-pages.git",
    github: "hiredchina-com/job-pages",
  },
  {
    name: "huntermate-desktop",
    remote: "git@github.com:hiredchina-com/huntermate-desktop.git",
    github: "hiredchina-com/huntermate-desktop",
  },
];

const CACHE_ROOT =
  process.env.FACTORY_CACHE_ROOT ||
  path.join(FACTORY_ROOT, ".cache", "auto-merge");
const LOCAL_POOL = process.env.FACTORY_LOCAL_POOL || "/Users/thomas/Projects/hc-hw/repos";
const GH_BIN = process.env.FACTORY_GH || "gh";
const CONFLICT_TITLE = "dev → main auto-merge 冲突(工厂)";
const DEVOPS_GITHUB = "hiredchina-com/dev-ops";
const DEVOPS_CI_CONTEXT = "factory/dev-ops-ci";

// ---- 基础工具 ----
function ts() {
  return new Date().toISOString();
}
function log(msg) {
  console.log(`[${ts()}] ${msg}`);
}
function run(cmd, args, { allowFail = false } = {}) {
  const r = spawnSync(cmd, args, {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (r.error) {
    if (allowFail) return { code: 127, stdout: "", stderr: String(r.error) };
    throw new Error(`${cmd} ${args.join(" ")} → ${r.error.message}`);
  }
  const code = r.status === null ? 1 : r.status;
  const out = {
    code,
    stdout: r.stdout || "",
    stderr: r.stderr || "",
  };
  if (code !== 0 && !allowFail) {
    throw new Error(
      `${cmd} ${args.join(" ")} rc=${code}\n${out.stderr.trim().slice(0, 500)}`
    );
  }
  return out;
}

function loadRepos() {
  const cfgPath = process.env.FACTORY_AUTOMERGE_CONFIG;
  if (cfgPath) {
    return JSON.parse(fs.readFileSync(cfgPath, "utf8"));
  }
  return DEFAULT_REPOS;
}

// ---- 单实例锁(mkdir 原子 + pid 活性检测)----
function acquireLock() {
  fs.mkdirSync(CACHE_ROOT, { recursive: true });
  const lockDir = path.join(CACHE_ROOT, ".lock");
  try {
    fs.mkdirSync(lockDir);
  } catch {
    // 锁已存在:持有者还活着就让位退出;死了就回收
    let holder = null;
    try {
      holder = parseInt(
        fs.readFileSync(path.join(lockDir, "pid"), "utf8").trim(),
        10
      );
    } catch {
      /* pid 文件缺失按死锁处理 */
    }
    if (holder && Number.isFinite(holder)) {
      try {
        process.kill(holder, 0);
        log(`已有实例运行(pid=${holder}),本趟退出`);
        process.exit(0);
      } catch {
        /* 持有者已死 */
      }
    }
    fs.rmSync(lockDir, { recursive: true, force: true });
    fs.mkdirSync(lockDir);
  }
  fs.writeFileSync(path.join(lockDir, "pid"), String(process.pid));
  return () => fs.rmSync(lockDir, { recursive: true, force: true });
}

// ---- 缓存克隆:首次从本地 bare 池(快)或远端克隆,随后始终对远端 fetch/push ----
function ensureClone(repo) {
  const dir = path.join(CACHE_ROOT, repo.name);
  if (!fs.existsSync(path.join(dir, ".git"))) {
    fs.rmSync(dir, { recursive: true, force: true });
    const local = path.join(LOCAL_POOL, `${repo.name}.git`);
    const src = fs.existsSync(local) ? local : repo.remote;
    log(`${repo.name}: 首次克隆 ← ${src}`);
    run("git", ["clone", src, dir]);
    run("git", ["-C", dir, "remote", "set-url", "origin", repo.remote]);
    run("git", ["-C", dir, "config", "user.name", "factory-automerge[bot]"]);
    run("git", [
      "-C",
      dir,
      "config",
      "user.email",
      "factory-automerge@hiredchina.local",
    ]);
  }
  return dir;
}

// ---- 冲突上报:开/追加 gh issue,失败只告警不影响合并中止语义 ----
function reportConflict(repo) {
  const body =
    `工厂轮询合并失败:\`${repo.name}\` 的 dev 合进 main 存在冲突,已中止。\n\n` +
    `人工处理:\n\`\`\`bash\ngit checkout main && git merge origin/dev\n\`\`\``;
  try {
    const existing = run(
      GH_BIN,
      [
        "issue", "list",
        "--repo", repo.github,
        "--state", "open",
        "--search", `in:title "${CONFLICT_TITLE}"`,
        "--json", "number",
        "--jq", ".[0].number",
      ],
      { allowFail: true }
    ).stdout.trim();
    if (existing) {
      run(GH_BIN, [
        "issue", "comment", existing,
        "--repo", repo.github,
        "--body", body,
      ]);
      log(`${repo.name}: 已在冲突 issue #${existing} 追加评论`);
    } else {
      run(GH_BIN, [
        "issue", "create",
        "--repo", repo.github,
        "--title", CONFLICT_TITLE,
        "--body", body,
      ]);
      log(`${repo.name}: 已新开冲突 issue`);
    }
  } catch (e) {
    log(`${repo.name}: ⚠️ gh issue 上报失败(合并已中止,需人工关注): ${e.message}`);
  }
}

// ---- dev-ops 专用状态门: 只允许快进到已测 dev head ----
// 任一信号指向 dev-ops 都进入门禁；目标必须精确为 hiredchina-com/dev-ops，
// name=dev-ops 但 github 错写/缺失时 fail closed，不得退回普通无门禁合并。
function requiresDevOpsGate(repo) {
  const name = String(repo.name || "").trim().toLowerCase();
  const github = String(repo.github || "").trim().toLowerCase();
  const remote = String(repo.remote || "").trim().toLowerCase();
  return (
    name === "dev-ops" ||
    github === DEVOPS_GITHUB.toLowerCase() ||
    github.endsWith("/dev-ops") ||
    /github\.com[:/][^/\s]+\/dev-ops(?:\.git)?$/.test(remote)
  );
}

function assertDevOpsTarget(repo) {
  if (repo.github !== DEVOPS_GITHUB) {
    gateReject(
      repo,
      `注册表目标必须精确为 ${DEVOPS_GITHUB}（实际 github=${sanitizeState(repo.github)}）`
    );
  }
}

function gateReject(repo, reason) {
  const message = `${repo.name}: ⛔ 自动合并门禁拒绝 (${DEVOPS_CI_CONTEXT}): ${reason}; main 未更新`;
  console.error(`[${ts()}] ${message}`);
  throw new Error(message);
}

function sanitizeState(state) {
  return String(state === undefined || state === null ? "missing" : state)
    .replace(/[^A-Za-z0-9_.-]/g, "?")
    .slice(0, 40);
}

function fetchCommitStatuses(repo, sha) {
  const endpoint = `repos/${repo.github}/commits/${sha}/statuses?per_page=100`;
  const res = run(
    GH_BIN,
    ["api", "--paginate", "--slurp", endpoint],
    { allowFail: true }
  );
  if (res.code !== 0) {
    throw new Error(
      `gh api rc=${res.code}: ${(res.stderr || "").trim().slice(0, 200)}`
    );
  }
  let data;
  try {
    data = JSON.parse(res.stdout);
  } catch {
    throw new Error("gh api 状态响应不是合法 JSON");
  }
  if (!Array.isArray(data)) {
    throw new Error("gh api 状态响应不是数组");
  }
  // gh api --paginate --slurp 输出 [page1, page2, ...]；兼容扁平数组。
  const pages = data.every((item) => Array.isArray(item));
  const statuses = pages ? data.flat() : data;
  if (!statuses.every((item) => item && typeof item === "object" && !Array.isArray(item))) {
    throw new Error("gh api 状态响应条目非法");
  }
  return statuses;
}

function selectLatestStatus(statuses, context) {
  let best = null;
  let bestTime = -Infinity;
  let bestId = -1n;
  let bestIndex = Infinity;
  for (let i = 0; i < statuses.length; i++) {
    const item = statuses[i];
    if (!item || item.context !== context) continue;
    const parsed = Date.parse(item.updated_at || item.created_at || "");
    const time = Number.isFinite(parsed) ? parsed : -Infinity;
    let id = -1n;
    try {
      if (item.id !== undefined && item.id !== null && item.id !== "") {
        id = BigInt(String(item.id));
      }
    } catch {
      /* 非数字 id 仅作并列时间戳的次级排序 */
    }
    const isNewer =
      !best ||
      time > bestTime ||
      (time === bestTime && id > bestId) ||
      (time === bestTime && id === bestId && i < bestIndex);
    if (isNewer) {
      best = item;
      bestTime = time;
      bestId = id;
      bestIndex = i;
    }
  }
  return best;
}

function mergeDevOpsFastForward(repo, dir) {
  assertDevOpsTarget(repo);
  const mainBefore = run("git", ["-C", dir, "rev-parse", "origin/main"]).stdout.trim();
  const devSha = run("git", ["-C", dir, "rev-parse", "origin/dev"]).stdout.trim();
  if (!/^[0-9a-f]{40}$/.test(devSha) || !/^[0-9a-f]{40}$/.test(mainBefore)) {
    gateReject(repo, "候选 dev/main SHA 非法");
  }
  const mainIsAncestor = run(
    "git",
    ["-C", dir, "merge-base", "--is-ancestor", "origin/main", "origin/dev"],
    { allowFail: true }
  ).code;
  if (mainIsAncestor !== 0) {
    gateReject(
      repo,
      "main 不是 dev 的祖先，合并会产生未经 factory/dev-ops-ci 测试的新 merge commit；仅允许快进到已测 dev head"
    );
  }
  let statuses;
  try {
    statuses = fetchCommitStatuses(repo, devSha);
  } catch (e) {
    gateReject(
      repo,
      `无法读取 ${DEVOPS_CI_CONTEXT} 状态（fail closed）: ${e.message.split("\n")[0]}`
    );
  }
  const latest = selectLatestStatus(statuses, DEVOPS_CI_CONTEXT);
  if (!latest) {
    gateReject(repo, `候选提交 ${devSha} 缺少 ${DEVOPS_CI_CONTEXT} 状态`);
  }
  if (latest.state !== "success") {
    gateReject(
      repo,
      `候选提交 ${devSha} 的 ${DEVOPS_CI_CONTEXT} 最新状态=${sanitizeState(latest.state)}，要求精确 success`
    );
  }
  const currentMain = run("git", ["-C", dir, "rev-parse", "main"]).stdout.trim();
  if (currentMain !== mainBefore) {
    gateReject(repo, "本地 main 与 origin/main 不一致，拒绝合并");
  }
  run("git", ["-C", dir, "merge", "--ff-only", "origin/dev"]);
  const mergedSha = run("git", ["-C", dir, "rev-parse", "main"]).stdout.trim();
  if (mergedSha !== devSha) {
    gateReject(repo, `快进结果 ${mergedSha} != 已测 dev head ${devSha}`);
  }
  // dev-ops 不重试 merge/不生成新提交；push 失败直接抛错，下一轮重新 fetch+验状态。
  run("git", ["-C", dir, "push", "origin", "main"]);
  const short = run("git", ["-C", dir, "rev-parse", "--short", "main"]).stdout.trim();
  log(`${repo.name}: ✓ 已合并并推送 main → ${short} (${DEVOPS_CI_CONTEXT}=success @ ${devSha})`);
  return "merged";
}

// ---- 单仓合并:返回 merged | uptodate | conflict ----
function mergeRepo(repo) {
  const devOpsGate = requiresDevOpsGate(repo);
  if (devOpsGate) {
    assertDevOpsTarget(repo);
  }
  const dir = ensureClone(repo);
  // 清上一轮残留(中断/冲突),保证从 origin 状态确定性出发
  run("git", ["-C", dir, "merge", "--abort"], { allowFail: true });
  run("git", ["-C", dir, "reset", "--hard"], { allowFail: true });
  run("git", ["-C", dir, "clean", "-fdq"], { allowFail: true });
  run("git", ["-C", dir, "fetch", "origin", "main", "dev", "--prune"]);
  run("git", ["-C", dir, "checkout", "-B", "main", "origin/main"]);

  // origin/dev 已是 main 祖先 → 无需合并
  const isAncestor = run(
    "git",
    ["-C", dir, "merge-base", "--is-ancestor", "origin/dev", "main"],
    { allowFail: true }
  ).code;
  if (isAncestor === 0) {
    return "uptodate";
  }

  if (devOpsGate) {
    return mergeDevOpsFastForward(repo, dir);
  }

  try {
    run("git", ["-C", dir, "merge", "--no-edit", "origin/dev"]);
  } catch (e) {
    run("git", ["-C", dir, "merge", "--abort"], { allowFail: true });
    log(`${repo.name}: ✗ 合并冲突,已中止并上报 issue`);
    reportConflict(repo);
    return "conflict";
  }

  const before = run("git", ["-C", dir, "rev-parse", "origin/main"]).stdout.trim();
  const after = run("git", ["-C", dir, "rev-parse", "main"]).stdout.trim();
  if (before === after) {
    return "uptodate"; // merge 实际无变化(防御)
  }

  // 推送,防 main 被他人推进的非快进竞态:重抓重合一趟再推
  try {
    run("git", ["-C", dir, "push", "origin", "main"]);
  } catch (e1) {
    log(`${repo.name}: 首次推送被拒(竞态?),重抓重试一次`);
    run("git", ["-C", dir, "fetch", "origin", "main"]);
    run("git", ["-C", dir, "checkout", "-B", "main", "origin/main"]);
    run("git", ["-C", dir, "merge", "--no-edit", "origin/dev"]);
    run("git", ["-C", dir, "push", "origin", "main"]);
  }
  const short = run("git", ["-C", dir, "rev-parse", "--short", "main"]).stdout.trim();
  log(`${repo.name}: ✓ 已合并并推送 main → ${short}`);
  return "merged";
}

// ---- 入口 ----
function main() {
  const argv = process.argv.slice(2);
  const onlyIdx = argv.indexOf("--repo");
  const only = onlyIdx >= 0 ? argv[onlyIdx + 1] : null;

  let repos = loadRepos();
  if (only) {
    repos = repos.filter((r) => r.name === only);
    if (repos.length === 0) {
      console.error(`--repo ${only} 不在注册表中`);
      process.exit(2);
    }
  }

  const releaseLock = acquireLock();
  try {
    let failures = 0;
    for (const repo of repos) {
      try {
        const status = mergeRepo(repo);
        if (status === "uptodate") {
          log(`${repo.name}: main 已是最新,跳过`);
        } else if (status === "conflict") {
          failures += 1;
        }
      } catch (e) {
        failures += 1;
        log(`${repo.name}: ✗ 失败: ${e.message.split("\n")[0]}`);
      }
    }
    process.exitCode = failures > 0 ? 1 : 0;
  } finally {
    releaseLock();
  }
}

main();
