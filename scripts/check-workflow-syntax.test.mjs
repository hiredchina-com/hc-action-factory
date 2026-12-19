import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  bashSyntaxCheck,
  checkWorkflowFiles,
  checkWorkflowSource,
  collectRunBlocks,
  isBashCompatibleShell,
  resolveWorkflowFiles,
} from './check-workflow-syntax.mjs';

function wf(jobsYaml, topLevel = '') {
  return `name: fixture\non: pull_request\n${topLevel}jobs:\n${jobsYaml}`;
}

test('合法 workflow：默认 shell 的 bash run 块通过 bash -n', () => {
  const src = wf(`  test:
    runs-on: ubuntu-latest
    steps:
      - name: ok
        run: |
          set -euo pipefail
          echo "hello" | grep -q hello
`);
  const report = checkWorkflowSource(src, 'ok.yml');
  assert.deepEqual(report.errors, []);
  assert.equal(report.runBlocks, 1);
  assert.equal(report.checked, 1);
  assert.equal(report.skipped, 0);
});

test('bash 语法错误被检出，并定位到 job/step', () => {
  const src = wf(`  broken:
    runs-on: ubuntu-latest
    steps:
      - name: bad step
        run: |
          if [ -f x ]; then
            echo yes
`);
  const report = checkWorkflowSource(src, 'broken.yml');
  assert.equal(report.errors.length, 1);
  assert.match(report.errors[0], /broken/);
  assert.match(report.errors[0], /steps\[0\]/);
  assert.match(report.errors[0], /bad step/);
  assert.match(report.errors[0], /bash -n 失败/);
  assert.equal(report.checked, 1);
});

test('显式 shell: pwsh / powershell / cmd / python 的 run 块被跳过', () => {
  const src = wf(`  win:
    runs-on: ubuntu-latest
    steps:
      - run: Write-Host "if (1) {"
        shell: pwsh
      - run: Write-Host "if (1) {"
        shell: powershell
      - run: echo if (1) {
        shell: cmd
      - run: print("if (1):")
        shell: python
      - run: echo ok
        shell: bash
`);
  const report = checkWorkflowSource(src, 'shells.yml');
  assert.deepEqual(report.errors, []);
  assert.equal(report.runBlocks, 5);
  assert.equal(report.checked, 1);
  assert.equal(report.skipped, 4);
});

test('Windows runner 默认 shell 视为 pwsh；显式 shell: bash 仍检查', () => {
  const src = wf(`  winjob:
    runs-on: windows-latest
    steps:
      - name: default pwsh skipped
        run: Write-Host "if (1) {"
      - name: explicit bash syntax error
        shell: bash
        run: |
          if [ -f x ]; then
            echo yes
`);
  const report = checkWorkflowSource(src, 'windows.yml');
  assert.equal(report.runBlocks, 2);
  assert.equal(report.skipped, 1);
  assert.equal(report.checked, 1);
  assert.equal(report.errors.length, 1);
  assert.match(report.errors[0], /explicit bash syntax error/);
});

test('workflow/job 级 defaults.run.shell: pwsh 生效；step 级 shell: bash 覆盖', () => {
  const topLevel = 'defaults:\n  run:\n    shell: pwsh\n';
  const wfDefault = wf(
    `  a:
    runs-on: ubuntu-latest
    steps:
      - run: Write-Host "if (1) {"
      - run: echo ok
        shell: bash
`,
    topLevel
  );
  const r1 = checkWorkflowSource(wfDefault, 'wf-default.yml');
  assert.deepEqual(r1.errors, []);
  assert.equal(r1.skipped, 1);
  assert.equal(r1.checked, 1);

  const jobDefault = wf(`  b:
    runs-on: ubuntu-latest
    defaults:
      run:
        shell: pwsh
    steps:
      - run: Write-Host "if (1) {"
      - run: |
          if [ -f x ]; then
            echo yes
        shell: bash
`);
  const r2 = checkWorkflowSource(jobDefault, 'job-default.yml');
  assert.equal(r2.skipped, 1);
  assert.equal(r2.checked, 1);
  assert.equal(r2.errors.length, 1);
  assert.match(r2.errors[0], /job "b" steps\[1\]/);
});

test('YAML 语法错误 / 重复 key / 非 mapping 顶层被报告', () => {
  const bad = checkWorkflowSource('name: [unclosed\n', 'bad.yml');
  assert.equal(bad.errors.length, 1);
  assert.match(bad.errors[0], /YAML 解析失败/);

  const dup = checkWorkflowSource(
    'name: dup\non: pull_request\njobs:\n  a:\n    runs-on: ubuntu-latest\n  a:\n    runs-on: ubuntu-latest\n',
    'dup.yml'
  );
  assert.equal(dup.errors.length, 1);
  assert.match(dup.errors[0], /YAML 解析失败/);
  assert.match(dup.errors[0], /duplicated mapping key/);

  const scalar = checkWorkflowSource('just-a-string\n', 'scalar.yml');
  assert.equal(scalar.errors.length, 1);
  assert.match(scalar.errors[0], /顶层不是 mapping/);
});

test('run 块内的 GitHub 表达式 ${{ }} 能通过 bash -n', () => {
  const src = wf(`  expr:
    runs-on: ubuntu-latest
    steps:
      - name: use expression
        run: |
          if [ "\${{ github.event_name }}" = "pull_request" ]; then
            echo "PR #\${{ github.event.pull_request.number }}"
          fi
`);
  const report = checkWorkflowSource(src, 'expr.yml');
  assert.deepEqual(report.errors, []);
  assert.equal(report.checked, 1);
});

test('isBashCompatibleShell 判定', () => {
  assert.equal(isBashCompatibleShell(null), true);
  assert.equal(isBashCompatibleShell('bash'), true);
  assert.equal(isBashCompatibleShell('bash -e {0}'), true);
  assert.equal(isBashCompatibleShell('sh'), true);
  assert.equal(isBashCompatibleShell('pwsh'), false);
  assert.equal(isBashCompatibleShell('powershell'), false);
  assert.equal(isBashCompatibleShell('pwsh -command ". {0}"'), false);
  assert.equal(isBashCompatibleShell('cmd'), false);
  assert.equal(isBashCompatibleShell('python'), false);
  assert.equal(isBashCompatibleShell('${{ matrix.shell }}'), true);
  assert.equal(isBashCompatibleShell("${{ matrix.shell == '' && 'pwsh' || 'bash' }}"), false);
});

test('collectRunBlocks 解析 job/step 元信息', () => {
  const src = wf(`  j:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - name: hi
        run: echo hi
        shell: bash
`);
  const blocks = collectRunBlocks({
    name: 'f',
    on: 'pull_request',
    jobs: {
      j: {
        'runs-on': 'ubuntu-latest',
        steps: [{ uses: 'actions/checkout@v4' }, { name: 'hi', run: 'echo hi', shell: 'bash' }],
      },
    },
  });
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].jobId, 'j');
  assert.equal(blocks[0].stepIndex, 1);
  assert.equal(blocks[0].stepName, 'hi');
  assert.equal(blocks[0].shell, 'bash');
  assert.equal(blocks[0].bashCheck, true);
  // 确认 fixture 源码本身可解析出同样数量
  const report = checkWorkflowSource(src, 'meta.yml');
  assert.deepEqual(report.errors, []);
  assert.equal(report.runBlocks, 1);
});

test('bashSyntaxCheck 直接校验脚本', () => {
  assert.equal(bashSyntaxCheck('echo ok').ok, true);
  const bad = bashSyntaxCheck('for f in; do');
  assert.equal(bad.ok, false);
  assert.ok(bad.stderr.length > 0);
});

test('resolveWorkflowFiles 展开目录内 yml/yaml 并排序；不存在路径报错', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-files-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'b.yml'), 'name: b\n');
  fs.writeFileSync(path.join(dir, 'a.yaml'), 'name: a\n');
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'ignore\n');
  const files = resolveWorkflowFiles([dir]);
  assert.deepEqual(files.map((f) => path.basename(f)), ['a.yaml', 'b.yml']);
  assert.throws(() => resolveWorkflowFiles([path.join(dir, 'missing')]), /路径不存在/);
});

test('仓库现有 .github/workflows 全部通过 YAML 解析与 bash -n', () => {
  const files = resolveWorkflowFiles();
  assert.ok(files.length > 0, '应发现 workflow 文件');
  const summary = checkWorkflowFiles(files);
  assert.deepEqual(summary.errors, []);
  assert.ok(summary.checked > 0, '应至少检查一个 bash run 块');
  assert.ok(summary.skipped > 0, '仓库含 pwsh run 块，应计为跳过');
});
