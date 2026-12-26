#!/usr/bin/env node
/**
 * auto-merge-dev.test.mjs — auto-merge-dev.mjs 的 node:test 测试
 *
 * 全本地:tmp 下建 bare origin + seed 克隆 + fake gh(只记录调用),
 * 通过 FACTORY_AUTOMERGE_CONFIG / FACTORY_CACHE_ROOT / FACTORY_GH 注入。
 * 覆盖:干净合并、已最新幂等、冲突中止 + issue 去重上报、--repo 过滤。
 * @fid FID-117-factory-auto-merge @iter 1
 */
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "auto-merge-dev.mjs"
);
const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
};

function git(cwd, args, { allowFail = false } = {}) {
  const r = spawnSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: GIT_ENV,
  });
  if (r.status !== 0 && !allowFail) {
    throw new Error(`git ${args.join(" ")} rc=${r.status}\n${r.stderr}`);
  }
  return { code: r.status ?? 1, stdout: r.stdout || "", stderr: r.stderr || "" };
}
function commitAll(dir, msg) {
  git(dir, ["add", "-A"]);
  git(dir, ["-c", "user.name=T", "-c", "user.email=t@t", "commit", "-m", msg]);
}
function runScript(env, args = []) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
}

/**
 * 造一个本地"远程仓":bare origin + seed 克隆(main + dev 同点)。
 * 返回 { tmp, origin, seed, env, ghLog, config, github }。
 * fake gh 额外支持 dev-ops 状态门查询：STUB_GH_API_RESPONSE 文件内容 +
 * STUB_GH_API_EXIT 模拟 API 失败。
 */
function makeRemote(t, name = "t-repo", options = {}) {
  const github = options.github !== undefined ? options.github : `acme/${name}`;
  const safeTestName = String(t.name)
    .replace(/[^A-Za-z0-9_-]+/g, "-")
    .slice(0, 48);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `am-${safeTestName}-`));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const origin = path.join(tmp, "origin.git");
  fs.mkdirSync(origin);
  git(tmp, ["init", "--bare", "origin.git"]);

  const seed = path.join(tmp, "seed");
  fs.mkdirSync(seed);
  git(tmp, ["init", "-b", "main", "seed"]);
  fs.writeFileSync(path.join(seed, "a.txt"), "base\n");
  commitAll(seed, "init");
  git(seed, ["remote", "add", "origin", origin]);
  git(seed, ["push", "origin", "main"]);
  git(seed, ["checkout", "-b", "dev"]);
  git(seed, ["push", "origin", "dev"]);

  // fake gh:记录全部调用;issue list 在已有 create 后返回 #1(模拟 issue 已存在)
  const ghLog = path.join(tmp, "gh.log");
  const ghBin = path.join(tmp, "gh");
  fs.writeFileSync(
    ghBin,
    `#!/bin/sh
echo "$*" >> "${ghLog}"
if [ "$1" = "api" ]; then
  if [ "\${STUB_GH_API_EXIT:-0}" != "0" ]; then
    echo "simulated gh api failure" >&2
    exit "\${STUB_GH_API_EXIT:-0}"
  fi
  cat "\${STUB_GH_API_RESPONSE:?}"
  exit 0
fi
if [ "$1" = "issue" ] && [ "$2" = "list" ]; then
  if grep -q "issue create" "${ghLog}" 2>/dev/null; then echo "1"; fi
  exit 0
fi
if [ "$1" = "issue" ] && [ "$2" = "create" ]; then
  echo "https://github.com/acme/t-repo/issues/1"; exit 0
fi
exit 0
`
  );
  fs.chmodSync(ghBin, 0o755);

  const config = path.join(tmp, "repos.json");
  fs.writeFileSync(
    config,
    JSON.stringify([{ name, remote: origin, github }])
  );

  const env = {
    FACTORY_AUTOMERGE_CONFIG: config,
    FACTORY_CACHE_ROOT: path.join(tmp, "cache"),
    FACTORY_LOCAL_POOL: path.join(tmp, "no-such-pool"),
    FACTORY_GH: ghBin,
  };
  return { tmp, origin, seed, env, ghLog, config, github };
}

function remoteSha(origin, ref) {
  return git(origin, ["rev-parse", ref]).stdout.trim();
}

function makeDevOpsRemote(t) {
  return makeRemote(t, "dev-ops", { github: "hiredchina-com/dev-ops" });
}

function pushDevCommit(seed, origin, file = "dev.txt", content = "dev work\n") {
  git(seed, ["checkout", "dev"]);
  fs.writeFileSync(path.join(seed, file), content);
  commitAll(seed, "dev work");
  git(seed, ["push", "origin", "dev"]);
  return remoteSha(origin, "dev");
}

function statusEntry(state, updatedAt, id, context = "factory/dev-ops-ci") {
  return { context, state, updated_at: updatedAt, created_at: updatedAt, id: String(id) };
}

function writeStatusResponse(tmp, payload) {
  const file = path.join(tmp, "status-response.json");
  fs.writeFileSync(
    file,
    typeof payload === "string" ? payload : JSON.stringify(payload)
  );
  return file;
}

test("干净合并:main 落后 dev → 合并提交并推送", (t) => {
  const { origin, seed, env } = makeRemote(t);
  const mainBefore = remoteSha(origin, "main");

  fs.writeFileSync(path.join(seed, "feat.txt"), "new\n");
  commitAll(seed, "dev work");
  git(seed, ["push", "origin", "dev"]);

  const r = runScript(env);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /已合并并推送 main/);

  const mainAfter = remoteSha(origin, "main");
  assert.notEqual(mainAfter, mainBefore);
  // dev 已是 main 祖先(合并语义正确)
  assert.equal(
    git(origin, ["merge-base", "--is-ancestor", "dev", "main"]).code,
    0
  );
});

test("幂等:已最新时跳过,不推不改", (t) => {
  const { origin, seed, env } = makeRemote(t);
  fs.writeFileSync(path.join(seed, "feat.txt"), "new\n");
  commitAll(seed, "dev work");
  git(seed, ["push", "origin", "dev"]);
  assert.equal(runScript(env).status, 0);

  const mainBefore = remoteSha(origin, "main");
  const r = runScript(env);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /已是最新,跳过/);
  assert.equal(remoteSha(origin, "main"), mainBefore);
});

test("冲突:中止合并,main 不动,issue 首跑 create 再跑 comment 去重", (t) => {
  const { origin, seed, env, ghLog } = makeRemote(t);

  // dev 先改 a.txt
  fs.writeFileSync(path.join(seed, "a.txt"), "dev version\n");
  commitAll(seed, "dev change");
  git(seed, ["push", "origin", "dev"]);
  // main 再改同一文件(直接提交 main 模拟 hotfix)
  git(seed, ["checkout", "main"]);
  fs.writeFileSync(path.join(seed, "a.txt"), "main version\n");
  commitAll(seed, "main hotfix");
  git(seed, ["push", "origin", "main"]);
  git(seed, ["checkout", "dev"]);

  const mainBefore = remoteSha(origin, "main");
  const r1 = runScript(env);
  assert.equal(r1.status, 1, "冲突应退出 1");
  assert.equal(remoteSha(origin, "main"), mainBefore, "main 不得被推动");
  let ghCalls = fs.readFileSync(ghLog, "utf8");
  assert.match(ghCalls, /issue create/, "首跑应开 issue");

  const r2 = runScript(env);
  assert.equal(r2.status, 1);
  ghCalls = fs.readFileSync(ghLog, "utf8");
  assert.equal(
    ghCalls.split("\n").filter((l) => l.includes("issue create")).length,
    1,
    "不应重复开 issue"
  );
  assert.match(ghCalls, /issue comment 1 /, "再跑应改为追加评论");
});

test("--repo 过滤:只处理指定仓", (t) => {
  const a = makeRemote(t, "repo-a");
  const b = makeRemote(t, "repo-b");
  // 两个仓共用一个 config/cache,用同一 fake gh
  const config = path.join(a.tmp, "repos.json");
  fs.writeFileSync(
    config,
    JSON.stringify([
      { name: "repo-a", remote: a.origin, github: "acme/repo-a" },
      { name: "repo-b", remote: b.origin, github: "acme/repo-b" },
    ])
  );
  const env = {
    ...a.env,
    FACTORY_AUTOMERGE_CONFIG: config,
    FACTORY_CACHE_ROOT: path.join(a.tmp, "cache"),
  };
  for (const s of [a.seed, b.seed]) {
    fs.writeFileSync(path.join(s, "f.txt"), "x\n");
  }
  commitAll(a.seed, "a work");
  git(a.seed, ["push", "origin", "dev"]);
  commitAll(b.seed, "b work");
  git(b.seed, ["push", "origin", "dev"]);

  const mainA = remoteSha(a.origin, "main");
  const mainB = remoteSha(b.origin, "main");
  const r = runScript(env, ["--repo", "repo-a"]);
  assert.equal(r.status, 0, r.stderr);
  assert.notEqual(remoteSha(a.origin, "main"), mainA, "repo-a 应被合并");
  assert.equal(remoteSha(b.origin, "main"), mainB, "repo-b 不得被动");
});

test("dev-ops 门禁: 最新 success 且可快进 → 快进到已测 dev head(无新 merge commit)", (t) => {
  const fx = makeDevOpsRemote(t);
  const devSha = pushDevCommit(fx.seed, fx.origin);
  const statusFile = writeStatusResponse(fx.tmp, [
    [statusEntry("success", "2026-12-25T01:00:00Z", 2)],
  ]);

  const r = runScript({ ...fx.env, STUB_GH_API_RESPONSE: statusFile });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(remoteSha(fx.origin, "main"), devSha, "main 必须精确快进到已测 dev head");
  assert.match(r.stdout, /已合并并推送 main/);
  assert.match(r.stdout, /factory\/dev-ops-ci=success/);
  const ghCalls = fs.readFileSync(fx.ghLog, "utf8");
  assert.match(
    ghCalls,
    new RegExp(
      `api --paginate --slurp repos/hiredchina-com/dev-ops/commits/${devSha}/statuses\\?per_page=100`
    )
  );
});

test("dev-ops 门禁: failure/error/pending/missing/未知状态均拒绝且 main 不动", (t) => {
  const cases = [
    ["failure", [[statusEntry("failure", "2026-12-25T01:00:00Z", 1)]]],
    ["error", [[statusEntry("error", "2026-12-25T01:00:00Z", 1)]]],
    ["pending", [[statusEntry("pending", "2026-12-25T01:00:00Z", 1)]]],
    ["missing", [[]]],
    ["unknown", [[statusEntry("weird-state", "2026-12-25T01:00:00Z", 1)]]],
  ];
  for (const [label, payload] of cases) {
    const fx = makeDevOpsRemote(t);
    pushDevCommit(fx.seed, fx.origin);
    const mainBefore = remoteSha(fx.origin, "main");
    const statusFile = writeStatusResponse(fx.tmp, payload);
    const r = runScript({ ...fx.env, STUB_GH_API_RESPONSE: statusFile });
    assert.equal(r.status, 1, `${label}: ${r.stdout}${r.stderr}`);
    assert.equal(remoteSha(fx.origin, "main"), mainBefore, `${label}: main 不得被更新`);
    const output = `${r.stdout}\n${r.stderr}`;
    assert.match(output, /自动合并门禁拒绝/, label);
    assert.match(output, /factory\/dev-ops-ci/, label);
    const ghCalls = fs.readFileSync(fx.ghLog, "utf8");
    assert.match(ghCalls, /commits\/[0-9a-f]{40}\/statuses\?per_page=100/, label);
    assert.doesNotMatch(ghCalls, /issue create/, `${label}: 门禁拒绝不新增 issue 副作用`);
  }
});

test("dev-ops 门禁: 同名状态取最新（时间/id），旧绿旧红混合不误判", (t) => {
  const cases = [
    {
      label: "旧 failure 新 success → 允许",
      expect: 0,
      payload: [
        [
          statusEntry("failure", "2026-12-25T00:00:00Z", 10),
          statusEntry("success", "2026-12-25T01:00:00Z", 11),
        ],
      ],
    },
    {
      label: "旧 success 新 failure → 拒绝",
      expect: 1,
      payload: [
        [
          statusEntry("success", "2026-12-25T00:00:00Z", 10),
          statusEntry("failure", "2026-12-25T01:00:00Z", 11),
        ],
      ],
    },
    {
      label: "跨页旧 success 新 failure → 拒绝",
      expect: 1,
      payload: [
        [statusEntry("success", "2026-12-25T00:00:00Z", 10)],
        [statusEntry("failure", "2026-12-25T01:00:00Z", 11)],
      ],
    },
    {
      label: "同时间戳按更大 id 取 failure → 拒绝",
      expect: 1,
      payload: [
        [
          statusEntry("success", "2026-12-25T01:00:00Z", 10),
          statusEntry("failure", "2026-12-25T01:00:00Z", 12),
        ],
      ],
    },
  ];
  for (const item of cases) {
    const fx = makeDevOpsRemote(t);
    const devSha = pushDevCommit(fx.seed, fx.origin);
    const mainBefore = remoteSha(fx.origin, "main");
    const statusFile = writeStatusResponse(fx.tmp, item.payload);
    const r = runScript({ ...fx.env, STUB_GH_API_RESPONSE: statusFile });
    assert.equal(r.status, item.expect, `${item.label}: ${r.stdout}${r.stderr}`);
    if (item.expect === 0) {
      assert.equal(remoteSha(fx.origin, "main"), devSha, item.label);
    } else {
      assert.equal(remoteSha(fx.origin, "main"), mainBefore, item.label);
      assert.match(`${r.stdout}\n${r.stderr}`, /自动合并门禁拒绝/, item.label);
    }
  }
});

test("dev-ops 门禁: main 有新提交无法快进（即使状态绿）→ 拒绝且不生成 merge commit", (t) => {
  const fx = makeDevOpsRemote(t);
  pushDevCommit(fx.seed, fx.origin);
  git(fx.seed, ["checkout", "main"]);
  fs.writeFileSync(path.join(fx.seed, "hotfix.txt"), "main hotfix\n");
  commitAll(fx.seed, "main hotfix");
  git(fx.seed, ["push", "origin", "main"]);
  git(fx.seed, ["checkout", "dev"]);
  const devSha = remoteSha(fx.origin, "dev");
  const mainBefore = remoteSha(fx.origin, "main");
  const statusFile = writeStatusResponse(fx.tmp, [
    [statusEntry("success", "2026-12-25T01:00:00Z", 2)],
  ]);

  const r = runScript({ ...fx.env, STUB_GH_API_RESPONSE: statusFile });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.equal(remoteSha(fx.origin, "main"), mainBefore, "main 不得被更新");
  assert.notEqual(remoteSha(fx.origin, "main"), devSha);
  assert.match(`${r.stdout}\n${r.stderr}`, /自动合并门禁拒绝/);
  assert.match(`${r.stdout}\n${r.stderr}`, /merge commit|快进/);
});

test("dev-ops 门禁: API 失败/异常响应 fail closed 不合并", (t) => {
  const cases = [
    { label: "gh api 非零退出", env: { STUB_GH_API_EXIT: "3" }, payload: "[]" },
    { label: "非 JSON 响应", env: {}, payload: "not-json" },
    { label: "非数组响应", env: {}, payload: '{"state":"success"}' },
  ];
  for (const item of cases) {
    const fx = makeDevOpsRemote(t);
    pushDevCommit(fx.seed, fx.origin);
    const mainBefore = remoteSha(fx.origin, "main");
    const statusFile = writeStatusResponse(fx.tmp, item.payload);
    const r = runScript({
      ...fx.env,
      STUB_GH_API_RESPONSE: statusFile,
      ...item.env,
    });
    assert.equal(r.status, 1, `${item.label}: ${r.stdout}${r.stderr}`);
    assert.equal(remoteSha(fx.origin, "main"), mainBefore, `${item.label}: main 不得更新`);
    assert.match(`${r.stdout}\n${r.stderr}`, /自动合并门禁拒绝/, item.label);
    assert.doesNotMatch(fs.readFileSync(fx.ghLog, "utf8"), /issue create/, item.label);
  }
});

test("非 dev-ops 仓库不触发状态门且不受状态 API 故障影响", (t) => {
  const fx = makeRemote(t, "t-repo");
  const devSha = pushDevCommit(fx.seed, fx.origin);
  const r = runScript({ ...fx.env, STUB_GH_API_EXIT: "9" });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(remoteSha(fx.origin, "main"), devSha);
  assert.equal(fs.existsSync(fx.ghLog), false, "非 dev-ops 不调用 gh status api / issue");
});

test("dev-ops 门禁识别: name=dev-ops 但 github 错写/缺失, 或非精确 dev-ops 目标 → fail closed 拒绝", (t) => {
  const cases = [
    { label: "name=dev-ops + github 错写", name: "dev-ops", github: "acme/not-dev-ops" },
    { label: "name=dev-ops + github 缺失", name: "dev-ops", github: "" },
    { label: "github 指向 dev-ops 但非精确目标", name: "renamed", github: "acme/dev-ops" },
  ];
  for (const item of cases) {
    const fx = makeRemote(t, item.name, { github: item.github });
    pushDevCommit(fx.seed, fx.origin);
    const mainBefore = remoteSha(fx.origin, "main");
    const r = runScript({ ...fx.env, STUB_GH_API_EXIT: "9" });
    assert.equal(r.status, 1, `${item.label}: ${r.stdout}${r.stderr}`);
    assert.equal(remoteSha(fx.origin, "main"), mainBefore, `${item.label}: main 不得更新`);
    const output = `${r.stdout}\n${r.stderr}`;
    assert.match(output, /自动合并门禁拒绝/, item.label);
    assert.match(output, /注册表目标必须精确为 hiredchina-com\/dev-ops/, item.label);
    assert.equal(fs.existsSync(fx.ghLog), false, `${item.label}: 拒绝前不得调用 gh API`);
  }
});

test("dev-ops 门禁识别: name 非 dev-ops 但 github 精确指向 hiredchina-com/dev-ops 仍进入门禁", (t) => {
  const fx = makeRemote(t, "renamed", { github: "hiredchina-com/dev-ops" });
  const devSha = pushDevCommit(fx.seed, fx.origin);
  const mainBefore = remoteSha(fx.origin, "main");
  const statusFile = writeStatusResponse(fx.tmp, [
    [statusEntry("failure", "2026-12-25T01:00:00Z", 1)],
  ]);
  const r = runScript({ ...fx.env, STUB_GH_API_RESPONSE: statusFile });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.equal(remoteSha(fx.origin, "main"), mainBefore);
  assert.notEqual(remoteSha(fx.origin, "main"), devSha);
  assert.match(`${r.stdout}\n${r.stderr}`, /自动合并门禁拒绝/);
  assert.match(
    fs.readFileSync(fx.ghLog, "utf8"),
    new RegExp(`commits/${devSha}/statuses\\?per_page=100`)
  );
});
