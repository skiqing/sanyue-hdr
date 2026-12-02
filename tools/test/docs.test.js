'use strict';
/**
 * README 与仓库事实的一致性护栏。
 *
 * 为什么需要：README 的命令段和工具表是纯手写的索引，加一个 npm script 或
 * 一个 tools 脚本时最容易漏更新 —— 而漏了不会报错，只会让后来的人不知道
 * 这个入口存在。1.3.31 补 pack/verify/baseline/perf 时就发现表里只有四类，
 * 实际有八个。
 *
 * 这里断言的是「README 不许落后于 package.json 与 tools/」，不是措辞：
 * 只查名字出没出现，不管怎么写说明。
 *
 * 运行：node --test tools/test/*.test.js
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '../..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

/** README 里出现过的 npm 调用形式，含 `npm run x` 与 `npm x`（test/lint 这类）。 */
function readmeMentionsScript(readme, name) {
  return readme.includes('npm run ' + name) || readme.includes('npm ' + name);
}

/** 工具表：形如 | `pack.js` | 打商店 zip … | 的行。 */
function tableTools(readme) {
  return [...readme.matchAll(/^\|\s*`([a-z0-9-]+\.js)`\s*\|/gm)].map((m) => m[1]);
}

test('文档 行为：package.json 的每个 npm 脚本都在 README 里出现', () => {
  const pkg = JSON.parse(read('package.json'));
  const readme = read('README.md');
  const missing = Object.keys(pkg.scripts).filter((k) => !readmeMentionsScript(readme, k));
  assert.deepEqual(missing, [],
    '这些脚本没写进 README（新增入口记得同步命令段）: ' + missing.join(', '));
});

test('文档 行为：tools/ 下每个脚本都在 README 的工具表里登记', () => {
  const listed = new Set(tableTools(read('README.md')));
  const tools = fs.readdirSync(path.join(ROOT, 'tools'))
    .filter((f) => f.endsWith('.js'))
    .sort();
  const missing = tools.filter((f) => !listed.has(f));
  assert.deepEqual(missing, [],
    '这些工具没进 README 的工具表: ' + missing.join(', '));
});

test('文档 行为：工具表里登记的脚本都真实存在（不写幽灵脚本）', () => {
  const listed = tableTools(read('README.md'));
  assert.ok(listed.length >= 5, '工具表只解析出 ' + listed.length + ' 行，表格格式可能被改坏了');
  const absent = listed.filter((f) => !fs.existsSync(path.join(ROOT, 'tools', f)));
  assert.deepEqual(absent, [], '工具表里有不存在的脚本: ' + absent.join(', '));
});
