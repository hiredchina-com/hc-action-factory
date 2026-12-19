import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_TESTS_DIR,
  discoverScriptTests,
  isScriptTestFile,
} from './run-script-tests.mjs';

test('isScriptTestFile 匹配仓库两种命名（*.test.mjs / test-*.mjs）且排除非测试', () => {
  assert.equal(isScriptTestFile('foo.test.mjs'), true);
  assert.equal(isScriptTestFile('test-foo.mjs'), true);
  assert.equal(isScriptTestFile('run-script-tests.mjs'), false);
  assert.equal(isScriptTestFile('check-workflow-syntax.mjs'), false);
  assert.equal(isScriptTestFile('foo.test.mjs.bak'), false);
  assert.equal(isScriptTestFile('test-foo.ts'), false);
});

test('discoverScriptTests 发现并排序目录内测试，忽略辅助文件与子目录', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'script-tests-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const name of ['z.test.mjs', 'a.test.mjs', 'test-b.mjs', 'helper.mjs', 'fixture-server.mjs']) {
    fs.writeFileSync(path.join(dir, name), '// noop\n');
  }
  fs.mkdirSync(path.join(dir, 'nested.test.mjs'));
  assert.deepEqual(discoverScriptTests(dir), ['a.test.mjs', 'test-b.mjs', 'z.test.mjs']);
});

test('discoverScriptTests 在仓库 scripts/ 下同时覆盖两种命名', () => {
  const found = discoverScriptTests(DEFAULT_TESTS_DIR);
  assert.ok(found.some((n) => n.endsWith('.test.mjs')), '应包含 *.test.mjs');
  assert.ok(found.some((n) => n.startsWith('test-')), '应包含 test-*.mjs');
  assert.ok(found.includes('check-workflow-syntax.test.mjs'), '应包含本 PR 新增的解析器测试');
});

test('DEFAULT_TESTS_DIR 指向仓库 scripts 目录', () => {
  const expected = path.resolve(path.dirname(fileURLToPath(import.meta.url)));
  assert.equal(DEFAULT_TESTS_DIR, expected);
});
