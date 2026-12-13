'use strict';
/**
 * settings 域测试的公共前导（1.6.5 / T-1）。
 *
 * 为什么要有它：settings.test.js 曾是单文件 7500+ 行，275 条用例全挤在一起，
 * 失败定位要滚很久；想把某一块拆出去，又因为 `S` / `read` / `fnAt` 这些前导
 * 变量定义在文件顶部而只能整块复制。抽成模块后，新拆出来的文件只需一行 require。
 *
 * 注意：这里只搬**无状态**的东西（读取器 / 沙箱 / 锚点工具）。任何会随测试顺序
 * 变化的状态都不该进来 —— 拆文件的边界必须保证用例之间仍然互不影响。
 */
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '../../..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

/** manifest 里按加载顺序列出的内容脚本（不含 shared）。 */
function contentScriptFiles() {
  const manifest = JSON.parse(read('manifest.json'));
  return manifest.content_scripts[0].js;
}

/**
 * M-1（1.6.8）：renderers 按 class 拆成多个文件后，测试仍需要「全文」做正则与
 * 方法体切片。这里按 manifest 的加载顺序拼接 —— 拆分 / 改名 / 调整分块都不会
 * 让断言静默失配（只要文件还挂在 content_scripts 里）。
 *
 * 之所以不保留 `read('src/content/renderers.js')`：拆完之后那个路径只覆盖一半，
 * 而断言不会报错，只会变成「在半个文件里找不到」→ 20 条用例一起红且原因不明。
 */
function rendererSources() {
  const files = contentScriptFiles().filter((f) => /^src\/content\/renderers[\w-]*\.js$/.test(f));
  assert.ok(files.length > 0, 'manifest 里找不到任何 renderers*.js —— 拆分后忘了挂回 manifest？');
  return files.map(read).join('\n');
}

function loadShared() {
  const ctx = { console };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(read('src/shared/tone-math.js'), ctx);
  vm.runInContext(read('src/shared/settings-schema.js'), ctx);
  return ctx;
}

// 抽出 popup.js 里的纯函数在沙箱里真正执行，避免只对文案做字符串匹配。
function loadPopupFn(src, name) {
  const at = src.indexOf(`function ${name}(`);
  if (at < 0) throw new Error(`测试锚点丢失：popup.js 里找不到 ${name}()（改名或挪位都会让这里静默失配）`);
  let depth = 0;
  let end = -1;
  for (let i = src.indexOf('{', at); i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) { end = i + 1; break; }
  }
  if (end < 0) throw new Error(`测试锚点损坏：${name}() 的函数体括号不配对`);
  const ctx = {
    console,
    // bandHint 走 t()/tf()，沙箱里没有 chrome.i18n；按「缺键回退中文」的真实行为补两个桩
    t: (k, f) => (f == null ? '' : f),
    tf: (k, f, vars) => String(f == null ? '' : f)
      .replace(/\{(\w+)\}/g, (m, n) => (vars && vars[n] != null ? String(vars[n]) : m)),
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(src.slice(at, end) + `\nthis.fn = ${name};`, ctx);
  return ctx.fn;
}

/**
 * 源码文本锚点：按函数名取声明位置。
 *
 * 原生 indexOf 找不到时返回 -1，外层 slice(-1) 会切出末尾一个字符，
 * 断言于是在空串上「通过」或抛出与真正原因无关的错误 —— 一次改名就能连锁
 * 20 项失败且看不出根因（1.3.29 抽出 buildDiagRows 时就是这样）。这里改成
 * 找不到立刻指名道姓地失败。
 */
function fnAt(src, name) {
  const needle = '  function ' + name;
  const at = src.indexOf(needle);
  assert.ok(at >= 0, '测试锚点丢失：找不到 ' + name + '()（测试按源码文本定位，改名或挪位都会断）');
  assert.equal(src[at + needle.length], '(',
    '锚点 ' + name + ' 后面不是 "("，可能匹配到了同名前缀的另一个函数');
  return at;
}

module.exports = {
  ROOT,
  read,
  loadShared,
  loadPopupFn,
  fnAt,
  // 常用源码快照：每次 require 只读一遍，各测试文件共享同一份字符串
  S: loadShared().HDRSettings,
  sw: read('src/background/service-worker.js'),
  popup: read('src/popup/popup.js'),
  popupHtml: read('src/popup/popup.html'),
  // 从 manifest 派生：新增内容脚本文件自动纳入，不用改这份清单
  content: contentScriptFiles().filter((f) => f.startsWith('src/content/')).map(read).join('\n'),
  renderersBundle: rendererSources(),
  manifest: JSON.parse(read('manifest.json')),
};
