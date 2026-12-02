'use strict';
/**
 * 商店包的完整性护栏。
 *
 * 为什么需要：build-store-zip 的清单是手写的 20 行，新增一个 src 文件后
 * 很容易忘同步 —— 而少文件在本地完全看不出来（加载的是解压目录），
 * 只有装到浏览器里才会白屏。这里把「manifest / popup.html 引用到的文件」
 * 与「打包清单」做成断言，漏项会直接红灯。
 *
 * 运行：node --test tools/test/*.test.js
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '../..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const { RUNTIME_FILES } = require('../pack.js');

/** manifest 里所有对本仓库文件的引用（含 default_locale 隐含的语言文件）。 */
function manifestRefs() {
  const m = JSON.parse(read('manifest.json'));
  const refs = new Set();
  for (const p of Object.values(m.icons || {})) refs.add(p);
  for (const p of Object.values((m.action && m.action.default_icon) || {})) refs.add(p);
  if (m.action && m.action.default_popup) refs.add(m.action.default_popup);
  if (m.background && m.background.service_worker) refs.add(m.background.service_worker);
  for (const cs of m.content_scripts || []) {
    for (const p of cs.js || []) refs.add(p);
    for (const p of cs.css || []) refs.add(p);
  }
  // default_locale 会让浏览器去找 _locales/<locale>/messages.json，不写进任何字段
  if (m.default_locale) refs.add('_locales/' + m.default_locale + '/messages.json');
  return { manifest: m, refs };
}

test('打包清单覆盖 manifest 全部引用（行为：新增运行时文件忘记入包会红灯）', () => {
  const { refs } = manifestRefs();
  const missing = [...refs].filter((r) => !RUNTIME_FILES.includes(r));
  assert.deepEqual(missing, [], '以下文件被 manifest 引用却不在打包清单里: ' + missing.join(', '));
});

test('打包清单覆盖 popup.html 的本地资源引用', () => {
  const html = read('src/popup/popup.html');
  const missing = [];
  for (const m of html.matchAll(/(?:src|href)="([^"]+)"/g)) {
    const url = m[1];
    if (/^(https?:|data:|#)/.test(url)) continue;
    const resolved = path.normalize(path.join('src/popup', url)).replace(/\\/g, '/');
    if (!RUNTIME_FILES.includes(resolved)) missing.push(url + ' -> ' + resolved);
  }
  assert.deepEqual(missing, [], 'popup.html 引用了未纳入打包清单的资源: ' + missing.join(', '));
});

test('打包清单里的每个文件都真实存在', () => {
  const absent = RUNTIME_FILES.filter((f) => !fs.existsSync(path.join(ROOT, f)));
  assert.deepEqual(absent, [], '清单里有不存在的文件: ' + absent.join(', '));
});

test('打包清单无重复条目（重复会让 zip 里出现同名双份）', () => {
  const dup = RUNTIME_FILES.filter((f, i) => RUNTIME_FILES.indexOf(f) !== i);
  assert.deepEqual(dup, []);
});

test('本地化语言文件与 default_locale 对齐', () => {
  const { manifest } = manifestRefs();
  const locales = fs.readdirSync(path.join(ROOT, '_locales')).sort();
  assert.ok(locales.includes(manifest.default_locale), 'default_locale 必须有对应目录');
  for (const loc of locales) {
    assert.ok(RUNTIME_FILES.includes('_locales/' + loc + '/messages.json'),
      loc + ' 有语言目录但没进打包清单');
  }
});
