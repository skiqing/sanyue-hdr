#!/usr/bin/env node
/**
 * 打包链的第一段：src/ → dist/build/（唯一的可发布产物树）。
 *
 * 为什么要这一步（A-1 / 1.6.6）：
 * 内容脚本现在是 10 个 classic script，靠 manifest 里的**数组顺序**建立跨文件
 * 全局。这个约定有两类成本：
 *   1. 顺序错一个位置就是 ReferenceError，而本地解压目录能跑、装上去才炸；
 *   2. 每个 frame 都要解析 10 份文件 —— E-1（支持 iframe）落地后这个乘数会更大。
 * 合成一份之后顺序在构建期定死，运行时只剩一次解析。
 *
 * 只合成**内容脚本**，service worker 与 popup 原样透传，理由写在
 * SHOULD_BUNDLE 的注释里 —— 它们各自只有 2~3 个文件、且有更高的改动风险。
 *
 * 产物树是 src/ 的镜像（popup.html 里的 `../shared/xxx.js` 这类相对引用照旧成立），
 * 唯一区别是 content_scripts 的 js 数组被替换成 content.js。
 *
 * 用法：
 *   node tools/build.js                 # 生成 dist/build/
 *   node tools/build.js --check         # 校验 dist/build 与 src/ 是否一致（不同则退出 1）
 *   node tools/build.js --out <目录>     # 生成到别处（测试用）
 *
 * 确定性：不写时间戳、不依赖目录遍历顺序（显式排序），同一份 src 必然产出同一份字节 ——
 * 否则 --check 每天都红，人就会开始无视它。
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const DEFAULT_OUT = path.join(ROOT, 'dist', 'build');

/** 产物树里允许出现的东西：src 全量 + 图标 + 语言包 + manifest。 */
const COPY_TREES = ['src', 'icons', '_locales'];
const TOP_FILES = ['manifest.json'];

/** 合成后内容脚本的入口文件名（放在产物树根，与 manifest 同目录）。 */
const BUNDLE_NAME = 'content.js';

// 为什么只合并内容脚本：
//   - service worker 用 importScripts 加载两份 shared 模块，只在会话启动时发生一次，
//     合并收益趋近于零，而改错会让扩展整体起不来（没有本地可复现的加载路径）；
//   - popup 由 popup.html 按需加载 3 个文件，弹窗打开才发生，同理。
// 内容脚本是唯一「每个页面 × 每个 frame 都付解析成本」的地方，收益与风险比值最高。

function listFiles(dir, base = dir, out = []) {
  for (const name of fs.readdirSync(dir).sort()) {
    const full = path.join(dir, name);
    const stat = fs.statSync(full);
    if (stat.isDirectory()) listFiles(full, base, out);
    else out.push(path.relative(base, full).replace(/\\/g, '/'));
  }
  return out;
}

/** 内容脚本按 manifest 顺序拼接，每段加一条 banner，便于在 DevTools 里定位。 */
function bundleContentScripts(manifest, srcDir) {
  const cs = (manifest.content_scripts || []).find((c) => (c.js || []).length);
  if (!cs) throw new Error('manifest 里没有内容脚本，构建规则需要更新');
  const parts = [];
  for (const rel of cs.js) {
    const file = path.join(srcDir, rel);
    if (!fs.existsSync(file)) throw new Error('内容脚本不存在: ' + rel);
    const body = fs.readFileSync(file, 'utf8');
    // 段边界用不会出现在源码里的固定格式；测试按它核对「谁进了包、顺序对不对」
    parts.push('// ==== ' + rel + ' ====\n' + body.replace(/\s*$/, '') + '\n');
  }
  // ★ 严格模式必须由 bundle 顶层一次性开启。
  //   原来 10 个文件各自以 'use strict' 开头，各自是一份 script，所以都处于严格模式；
  //   拼成一份后，只有第一段的指令还在脚本首位，后面 9 段的 'use strict' 退化成
  //   普通字符串语句 —— 那 9 段会掉回 sloppy 模式（`this` 在普通函数里从 undefined
  //   变 globalThis，隐式全局不再报错）。这类语义漂移不会让测试红，只会让线上行为
  //   悄悄变，所以在拼接前显式补一条。
  return { text: "'use strict';\n\n" + parts.join('\n'), inputs: cs.js.slice() };
}

/**
 * 还被「别的加载器」引用的文件。
 *
 * 关键：shared 下的 settings-schema / tone-math 既是内容脚本、又被 popup.html 的
 * <script src> 和 service worker 的 importScripts 引用。合并进 content.js 之后
 * **不能**把它们从产物树里删掉 —— 第一次构建就踩了这个坑：产物树里少了这两个
 * 文件，popup 一打开就是空白（而本地 src 目录跑得好好的）。
 */
function nonContentConsumers(srcDir) {
  const keep = new Set();
  const norm = (base, rel) => path.normalize(path.join(base, rel)).replace(/\\/g, '/');

  const html = fs.readFileSync(path.join(srcDir, 'popup/popup.html'), 'utf8');
  for (const m of html.matchAll(/(?:src|href)="([^"]+)"/g)) {
    const url = m[1];
    if (/^(https?:|data:|#)/.test(url)) continue;
    keep.add(norm('src/popup', url));
  }
  const swRel = 'src/background/service-worker.js';
  const sw = fs.readFileSync(path.join(srcDir, '../' + swRel), 'utf8');
  for (const m of sw.matchAll(/importScripts\(\s*'([^']+)'\s*\)/g)) {
    keep.add(norm('src/background', m[1]));
  }
  return keep;
}

/** 重写 manifest：内容脚本换成单一入口，其余字段原样保留。 */
function rewriteManifest(manifest) {
  const next = JSON.parse(JSON.stringify(manifest));
  for (const cs of next.content_scripts || []) {
    if ((cs.js || []).length) cs.js = [BUNDLE_NAME];
  }
  return next;
}

/**
 * 生成产物树。返回 { dir, files } —— files 是相对产物根的路径列表（已排序）。
 * 不写盘时传 write: false，用于 --check 与测试。
 */
function buildTree(outDir = DEFAULT_OUT, opts = {}) {
  const write = opts.write !== false;
  const srcDir = path.join(ROOT, 'src');
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
  const bundle = bundleContentScripts(manifest, ROOT);

  const out = new Map();  // relPath -> Buffer
  for (const top of TOP_FILES) {
    out.set(top, fs.readFileSync(path.join(ROOT, top)));
  }
  for (const tree of COPY_TREES) {
    const base = path.join(ROOT, tree);
    if (!fs.existsSync(base)) continue;
    for (const rel of listFiles(base)) {
      out.set(tree + '/' + rel, fs.readFileSync(path.join(base, rel)));
    }
  }
  // 覆盖 manifest 与内容脚本
  out.set('manifest.json', Buffer.from(JSON.stringify(rewriteManifest(manifest), null, 2) + '\n'));
  // 原来的多文件内容脚本不再进产物树（已合进 content.js）—— 但被 popup / SW
  // 另外引用的那份必须留着，否则它们的 <script src> / importScripts 会指向空气。
  const keep = nonContentConsumers(srcDir);
  for (const rel of bundle.inputs) {
    if (!keep.has(rel)) out.delete(rel);
  }
  out.set(BUNDLE_NAME, Buffer.from(bundle.text));

  const files = [...out.keys()].sort();
  if (write) {
    fs.rmSync(outDir, { recursive: true, force: true });
    for (const rel of files) {
      const dest = path.join(outDir, rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, out.get(rel));
    }
  }
  return { dir: outDir, files, contents: out, inputs: bundle.inputs, manifest, bundledManifest: rewriteManifest(manifest) };
}

/** --check：把产物树重建到临时目录，与现有 dist/build 逐字节比对。 */
function check(outDir = DEFAULT_OUT) {
  if (!fs.existsSync(outDir)) {
    console.error('没有可校验的产物树（先跑 npm run build）:', path.relative(ROOT, outDir));
    return 2;
  }
  const fresh = buildTree(path.join(outDir, '..', '.build-check'), { write: true });
  const existing = listFiles(outDir);
  const diffs = [];
  for (const rel of fresh.files) {
    if (!existing.includes(rel)) { diffs.push('缺失: ' + rel); continue; }
    const a = fs.readFileSync(path.join(outDir, rel));
    if (!a.equals(fresh.contents.get(rel))) diffs.push('内容不同: ' + rel);
  }
  for (const rel of existing) {
    if (!fresh.files.includes(rel)) diffs.push('多出: ' + rel);
  }
  fs.rmSync(path.join(outDir, '..', '.build-check'), { recursive: true, force: true });

  if (diffs.length) {
    console.error('产物树与 src 不一致（' + diffs.length + ' 处）：');
    for (const d of diffs.slice(0, 20)) console.error('  ' + d);
    console.error('跑 npm run build 重新生成。');
    return 1;
  }
  console.log('产物树与 src 一致：' + fresh.files.length + ' 个文件，内容脚本已合并为 ' + BUNDLE_NAME);
  return 0;
}

function main() {
  const argv = process.argv.slice(2);
  const arg = (name, fallback) => {
    const i = argv.indexOf(name);
    return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
  };
  if (argv.includes('--check')) process.exit(check(arg('--out', DEFAULT_OUT)));

  const dir = path.resolve(arg('--out', DEFAULT_OUT));
  const res = buildTree(dir);
  const bundleBytes = res.contents.get(BUNDLE_NAME).length;
  console.log('版本: ' + res.manifest.version);
  console.log('产物: ' + path.relative(ROOT, dir) + '（' + res.files.length + ' 文件）');
  console.log('合并: ' + res.inputs.length + ' 个内容脚本 → ' + BUNDLE_NAME + '（' + (bundleBytes / 1024).toFixed(1) + ' KB）');
}

module.exports = { buildTree, check, listFiles, BUNDLE_NAME, DEFAULT_OUT, ROOT };

if (require.main === module) main();
