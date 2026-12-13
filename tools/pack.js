#!/usr/bin/env node
/**
 * 生成 Chrome Web Store 上传包：dist/hdr-vision-<version>.zip
 *
 * 为什么要有它：商店包此前由一个放在仓库外的脚本生成，包名还硬编码成 1.2.42，
 * 结果 dist 停在 1.3.28，1.3.29 / 1.3.30 压根没有包 —— 上架依赖一个不在
 * 版本控制里的文件，是发版链上最脆的一环。这里把它收进仓库，包名跟 manifest 走。
 *
 * 用法：
 *   node tools/pack.js                 # 先 build 再打包（唯一发布链：src → dist/build → zip）
 *   node tools/pack.js --src <目录>     # 打一份原始源码树（配合 git archive 补历史版本）
 *   node tools/pack.js --out <文件>     # 指定输出路径
 *
 * 1.6.6（构建路线统一）：默认路径不再直接从 src 打 zip，而是先跑 tools/build.js
 * 生成 dist/build，再从产物树打包。这样「合并内容脚本」只改变打包输入，
 * 不改打包逻辑 —— 两条路径分叉（改了 src 忘了改产物）的可能性被压到一处。
 * --src 保留给历史版本重打包：那些版本的 manifest 还是多文件内容脚本。
 *
 * 原则：只读源码/产物、只写 dist/。打包前强制校验「manifest 引用的文件都在树里」，
 * 少一个就报错退出 —— 商店包缺文件不会在本地暴露，装上去才会白屏。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { buildTree, listFiles, DEFAULT_OUT } = require('./build.js');

const ROOT = path.resolve(__dirname, '..');

// 运行时必需文件：manifest 直接引用 + popup.html 内部引用 + 它们 require 的模块。
// 新增文件后必须同步这里，tools/test/pack.test.js 会校验漏项。
const RUNTIME_FILES = [
  'manifest.json',
  'icons/icon16.png', 'icons/icon32.png', 'icons/icon48.png', 'icons/icon128.png',
  '_locales/zh_CN/messages.json', '_locales/en/messages.json',
  'src/background/service-worker.js',
  'src/shared/settings-schema.js', 'src/shared/tone-math.js', 'src/shared/frame-budget.js',
  'src/content/core.js', 'src/content/shaders.js', 'src/content/utils.js',
  'src/content/tone-lut.js', 'src/content/shared-resources.js',
  'src/content/renderers.js', 'src/content/renderers-image.js',
  'src/content/managers.js', 'src/content/controller.js',
  'src/popup/popup.html', 'src/popup/popup.css', 'src/popup/popup.js',
];

function crc32(buf) {
  let c = ~0;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (~c) >>> 0;
}

/** 标准 ZIP（store 方式存图片，deflate 存文本）—— 商店后台与 chrome 加载都吃这套。 */
function buildZip(entries) {
  const chunks = [];
  const central = [];
  let offset = 0;
  const now = new Date();
  const dosTime = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
  const dosDate = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();

  for (const { name: file, raw } of entries) {
    const name = Buffer.from(file, 'utf8');
    const useDeflate = /\.(js|css|html|json)$/.test(file);
    const data = useDeflate ? zlib.deflateRawSync(raw, { level: 9 }) : raw;
    const method = useDeflate ? 8 : 0;
    const crc = crc32(raw);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    chunks.push(local, name, data);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt16LE(dosTime, 12);
    cd.writeUInt16LE(dosDate, 14);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(data.length, 20);
    cd.writeUInt32LE(raw.length, 24);
    cd.writeUInt16LE(name.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34);
    cd.writeUInt16LE(0, 36);
    cd.writeUInt32LE(0, 38);
    cd.writeUInt32LE(offset, 42);
    central.push(cd, name);

    offset += local.length + name.length + data.length;
  }

  const cdSize = central.reduce((n, b) => n + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cdSize, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);

  return Buffer.concat([...chunks, ...central, end]);
}

/** popup.html 里引用的本地资源必须都在包内，否则装上去弹窗是空白。 */
function checkPopupRefs(src, files) {
  const html = fs.readFileSync(path.join(src, 'src/popup/popup.html'), 'utf8');
  const missing = [];
  for (const ref of html.matchAll(/(?:src|href)="([^"]+)"/g)) {
    const url = ref[1];
    if (/^(https?:|data:|#)/.test(url)) continue;
    const resolved = path.normalize(path.join('src/popup', url)).replace(/\\/g, '/');
    if (!files.includes(resolved)) missing.push(url + ' -> ' + resolved);
  }
  if (missing.length) throw new Error('popup.html 引用了未打包的资源:\n  ' + missing.join('\n  '));
}

/**
 * 产物树校验：manifest 自己声明的每个路径都必须在树里。
 * 这条替代了原来对 RUNTIME_FILES 的核对 —— 因为产物树的清单是 build 生成的，
 * 手写清单会立刻与事实不符（这也正是 1.3.29 缺包的成因）。
 */
function validateTree(dir) {
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  const missing = [];
  const need = (rel) => { if (!fs.existsSync(path.join(dir, rel))) missing.push(rel); };

  for (const p of Object.values(manifest.icons || {})) need(p);
  for (const p of Object.values((manifest.action && manifest.action.default_icon) || {})) need(p);
  if (manifest.action && manifest.action.default_popup) need(manifest.action.default_popup);
  if (manifest.background && manifest.background.service_worker) need(manifest.background.service_worker);
  for (const cs of manifest.content_scripts || []) {
    for (const p of cs.js || []) need(p);
    for (const p of cs.css || []) need(p);
  }
  if (manifest.default_locale) need('_locales/' + manifest.default_locale + '/messages.json');

  // popup.html 的本地引用（相对 popup 目录）也要落在树里，否则弹窗空白
  const popupRel = manifest.action && manifest.action.default_popup;
  if (popupRel) {
    const html = fs.readFileSync(path.join(dir, popupRel), 'utf8');
    for (const m of html.matchAll(/(?:src|href)="([^"]+)"/g)) {
      const url = m[1];
      if (/^(https?:|data:|#)/.test(url)) continue;
      const resolved = path.normalize(path.join(path.dirname(popupRel), url)).replace(/\\/g, '/');
      if (!fs.existsSync(path.join(dir, resolved))) missing.push(popupRel + ' → ' + resolved);
    }
  }
  if (missing.length) throw new Error('产物树缺少被引用的文件:\n  ' + missing.join('\n  '));
  return manifest;
}

function main() {
  const argv = process.argv.slice(2);
  const arg = (name, fallback) => {
    const i = argv.indexOf(name);
    return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
  };

  const srcArg = arg('--src', null);
  let entries;
  let manifest;

  if (srcArg) {
    // 历史版本：直接打一棵原始源码树（那时的 manifest 仍是多文件内容脚本）
    const src = path.resolve(srcArg);
    manifest = JSON.parse(fs.readFileSync(path.join(src, 'manifest.json'), 'utf8'));
    const absent = RUNTIME_FILES.filter((f) => !fs.existsSync(path.join(src, f)));
    if (absent.length) throw new Error('缺少运行时文件:\n  ' + absent.join('\n  '));
    checkPopupRefs(src, RUNTIME_FILES);
    entries = RUNTIME_FILES.map((f) => ({ name: f, raw: fs.readFileSync(path.join(src, f)) }));
  } else {
    // 唯一发布链：src → dist/build → zip
    const tree = buildTree(DEFAULT_OUT);
    manifest = validateTree(tree.dir);
    entries = listFiles(tree.dir).sort().map((f) => ({ name: f, raw: fs.readFileSync(path.join(tree.dir, f)) }));
  }

  const version = arg('--version', manifest.version);
  const out = path.resolve(arg('--out', path.join(ROOT, 'dist', 'hdr-vision-' + version + '.zip')));
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, buildZip(entries));

  const kb = (fs.statSync(out).size / 1024).toFixed(1);
  console.log('版本: ' + version);
  console.log('生成: ' + path.relative(process.cwd(), out) + '（' + entries.length + ' 文件 / ' + kb + ' KB）');
}

if (require.main === module) {
  try {
    main();
  } catch (e) {
    console.error('错误: ' + e.message);
    process.exit(1);
  }
}

module.exports = { RUNTIME_FILES };
