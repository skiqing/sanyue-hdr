'use strict';
/**
 * 两条产物路径的一致性护栏：商店包（tools/pack.js → dist/*.zip）
 * 与开发产物（tools/build.js → dist/ 生成物，1.7.0 起引入）。
 *
 * 为什么需要：这两条路径各有自己的"输入清单"——pack.js 用 RUNTIME_FILES，
 * build.js 用 parts 目录拼回生成文件。历史上的事故几乎都在这里：
 *   - 1.3.29 / 1.3.30 根本没有商店包（打包脚本在仓库外，包名还硬编码 1.2.42）
 *   - 1.7.0 手改生成物，build --check 全红，一跑 build 就把改动覆盖掉
 *   - 两套 renderers 并存，改了没接线的那套，商店包毫无变化
 * 所以这里不测"某个函数返回什么"，而是把三条真实产物放在一起比：
 *   源文件  ⟷  商店包条目  ⟷  清单声明
 * 外加 build.js 存在时自动接管"生成物 == 拆分源"的校验。
 *
 * A 层（今天就跑）：真跑一次 pack.js，解包后逐字节比对源文件。
 * B 层（build.js 出现后自动接管）：build --check + 版本不许被某条路径写死。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');

const ROOT = path.resolve(__dirname, '../..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const { RUNTIME_FILES } = require('../pack.js');

const PACK = path.join(ROOT, 'tools/pack.js');
const BUILD = path.join(ROOT, 'tools/build.js');
const { listFiles, DEFAULT_OUT } = require('../build.js');

/**
 * 只属于构建期、不进商店包的目录。新增这类目录必须在此登记 ——
 * 否则「src 下每个文件都必须被某条路径消费」会把它们判成游离文件（见下）。
 * 1.7.0 把 renderers.js 拆成 renderers/*.js、popup 拆成 popup/parts/*，
 * 都是 build 输入而非运行时文件。
 */
const NON_RUNTIME = [
  /^src\/content\/renderers\//,
  /^src\/popup\/parts\//,
];

/** 独立的 CRC32 实现（不引用 pack.js 的那份，避免"用被测代码验证被测代码"）。 */
function crc32(buf) {
  let c = ~0;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (~c) >>> 0;
}

/** 解析 pack.js 写出的 zip（局部文件头连续排布，遇中央目录 magic 停止）。 */
function unzip(buf) {
  const files = new Map();
  let at = 0;
  while (at + 30 <= buf.length && buf.readUInt32LE(at) === 0x04034b50) {
    const method = buf.readUInt16LE(at + 8);
    const crc = buf.readUInt32LE(at + 14);
    const compSize = buf.readUInt32LE(at + 18);
    const rawSize = buf.readUInt32LE(at + 22);
    const nameLen = buf.readUInt16LE(at + 26);
    const extraLen = buf.readUInt16LE(at + 28);
    const name = buf.toString('utf8', at + 30, at + 30 + nameLen);
    const dataAt = at + 30 + nameLen + extraLen;
    const data = buf.subarray(dataAt, dataAt + compSize);
    const raw = method === 8 ? zlib.inflateRawSync(data) : Buffer.from(data);
    assert.equal(raw.length, rawSize, name + ' 解压长度与头部声明不符');
    assert.equal(crc32(raw), crc, name + ' CRC 与头部不符（包会装不上）');
    assert.ok(!files.has(name), name + ' 在包内重复出现');
    files.set(name, raw);
    at = dataAt + compSize;
  }
  assert.ok(files.size > 0, 'zip 里一个条目都没解析出来 —— 头部格式变了');
  return files;
}

/** 真跑一次商店包，落在临时目录，不污染 dist/。 */
function packOnce() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hdr-pack-paths-'));
  const out = path.join(dir, 'pkg.zip');
  try {
    const stdout = execFileSync(process.execPath, [PACK, '--out', out], {
      cwd: ROOT,
      encoding: 'utf8',
    });
    return { files: unzip(fs.readFileSync(out)), stdout };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * 两产物分叉判定（纯函数，用 fixture 证明它真会红 —— 见文件末尾）。
 * a / b 形如 { label, version, files: Map<name, Buffer|string>, generated: [{name, ok}] }
 */
function pathDivergence(a, b) {
  const out = [];
  if (!b) return out;
  if (a.version !== b.version) {
    out.push('版本不一致：' + a.label + '=' + a.version + ' / ' + b.label + '=' + b.version);
  }
  const onlyA = [...a.files.keys()].filter((k) => !b.files.has(k));
  const onlyB = [...b.files.keys()].filter((k) => !a.files.has(k));
  if (onlyA.length) out.push(a.label + ' 独有：' + onlyA.join(', '));
  if (onlyB.length) out.push(b.label + ' 独有：' + onlyB.join(', '));
  for (const [k, v] of a.files) {
    const w = b.files.get(k);
    if (w === undefined) continue;
    if (!Buffer.from(v).equals(Buffer.from(w))) {
      out.push('同名但内容不同：' + k + '（问题只会在其中一条路径复现）');
    }
  }
  const diverged = (b.generated || []).filter((g) => !g.ok);
  if (diverged.length) {
    out.push(b.label + ' 生成物与拆分源分叉：' + diverged.map((g) => g.name).join(', '));
  }
  return out;
}

// ==================================================================
// A 层：商店包 ⟷ 清单 ⟷ 源文件
// ==================================================================

test('打包路径 行为：商店包条目集合与顺序等于产物树（1.6.6 起打包输入是 dist/build）', () => {
  const { files } = packOnce();
  const fromTree = listFiles(DEFAULT_OUT).sort();
  assert.deepEqual([...files.keys()], fromTree,
    '包内条目与产物树不一致：漏一个装上就白屏，多一个是死重');
  // 内容脚本必须已合并（多文件形态进包 = 构建没生效）
  assert.ok(files.has('content.js'), '包里没有 content.js —— 内容脚本合并没生效');
  const strays = [...files.keys()].filter((f) => f.startsWith('src/content/'));
  assert.deepEqual(strays, [], '包内仍有未合并的内容脚本：' + strays.join(', '));
});

test('打包路径 行为：每次打包前都重建产物树，不吃上一次的残留', () => {
  // 1.6.6 起打包输入是 dist/build。这里要保证的是「进包的东西是刚 build 出来的」，
  // 而不是「等于工作树」—— 后者现在天然不成立（content.js 在树里没有同名文件）。
  const src = read('tools/pack.js');
  assert.match(src, /require\('\.\/build\.js'\)/, '打包脚本必须依赖 build.js，否则可能读陈旧产物');
  assert.match(src, /buildTree\(/, '默认路径必须先调用 buildTree 再打包');
  assert.doesNotMatch(src, /hdr-vision-[^']*\.zip'\s*\)\s*;?\s*$/m, '不该读历史 zip');

  const { files } = packOnce();
  const bad = [];
  for (const [name, bytes] of files) {
    const onDisk = fs.readFileSync(path.join(DEFAULT_OUT, name));
    if (!bytes.equals(onDisk)) bad.push(name);
  }
  assert.deepEqual(bad, [], '包内文件与产物树不一致：说明打的时候树被改过');
});

test('打包路径 行为：条目名是 POSIX 相对路径，不带顶层目录', () => {
  const { files } = packOnce();
  const bad = [...files.keys()].filter((n) =>
    n.includes('\\') || path.isAbsolute(n) || n.startsWith('../') || n.startsWith('./'));
  assert.deepEqual(bad, [],
    '条目名必须是 manifest 里那种相对路径（历史教训：CreateFromDirectory 写反斜杠 + 顶层目录，商店包解不出来）');
  // manifest.json 必须在根，否则 Chrome 认不出这是一个扩展
  assert.ok(files.has('manifest.json'), 'manifest.json 必须在包根');
});

test('打包路径 行为：zip 头声明的版本与 manifest 一致（包名跟版本走，不许硬编码）', () => {
  const { stdout } = packOnce();
  const version = JSON.parse(read('manifest.json')).version;
  assert.match(stdout, new RegExp('版本:\\s*' + version.replace(/\./g, '\\.')),
    '打包脚本报告的版本与 manifest 不符');
  const src = read('tools/pack.js');
  assert.match(src, /'hdr-vision-'\s*\+\s*version/,
    '包名必须由版本号派生（--src 模式下取源 manifest 的 version）');
  assert.doesNotMatch(src, /hdr-vision-\d/,
    '打包脚本里出现了硬编码版本号（1.2.42 那次事故就是这么来的）');
});

test('打包路径：src 下每个文件都被某条路径消费（游离文件 = 改了没接线）', () => {
  const { files } = packOnce();
  const consumed = new Set([...RUNTIME_FILES, ...files.keys()]);
  const loose = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
      const rel = dir + '/' + e.name;
      if (e.isDirectory()) walk(rel);
      else if (!NON_RUNTIME.some((re) => re.test(rel)) && !consumed.has(rel)) loose.push(rel);
    }
  };
  walk('src');
  assert.deepEqual(loose, [],
    '这些 src 文件既不在打包清单里、也不在已登记的构建目录里：\n  ' + loose.join('\n  ') +
    '\n要么加进 RUNTIME_FILES，要么登记到 NON_RUNTIME（1.7.0 的 video-01..05.js 就是这么变成死代码的）');
});

// ==================================================================
// B 层：第二条产物路径（tools/build.js）存在时才启用
// ==================================================================

test('打包路径 行为：生成物必须等于拆分源的再生成结果（build.js 存在时）', { skip: !fs.existsSync(BUILD) && 'tools/build.js 尚未引入（1.6.x 只有一条产物路径）' }, () => {
  // 这一步就是 `node tools/build.js --check`：红 = 有人手改了生成物，
  // 此时跑一次 build 会把改动覆盖掉，而商店包带的仍是手改版 —— 两条路径当场分叉。
  // 注意不要在这里顺手跑 `node tools/build.js`（会写 dist/，把工作树弄脏）。
  let out = '';
  try {
    out = execFileSync(process.execPath, [BUILD, '--check'], { cwd: ROOT, encoding: 'utf8' });
  } catch (e) {
    assert.fail('build --check 未通过（生成物与拆分源已分叉）：\n' +
      ((e.stdout || '') + (e.stderr || '') + (e.message || '')).trim());
  }
  assert.ok(!/不一致|mismatch|diff/i.test(out), 'build --check 通过但报告了分叉：\n' + out.trim());
});

test('打包路径：两条脚本的版本号都来自 manifest（不许某一侧写死）', { skip: !fs.existsSync(BUILD) && 'tools/build.js 尚未引入' }, () => {
  const buildSrc = read('tools/build.js');
  assert.doesNotMatch(buildSrc, /["']version["']\s*:\s*["']\d+\.\d+\.\d+/,
    'build.js 自己写死了版本号 —— 两条产物路径会各自漂移');
  // 任一侧出现硬编码版本，都说明"版本从 manifest 单向流出"被打破了
  for (const f of ['tools/pack.js', 'tools/build.js']) {
    const src = read(f);
    const hit = src.match(/hdr-vision-\d+\.\d+/);
    assert.equal(hit, null, f + ' 里出现硬编码版本号 ' + (hit && hit[0]));
  }
});

// ==================================================================
// 守卫自身：用 fixture 证明 pathDivergence 真会红（否则就是个绿灯摆设）
// ==================================================================

const fixtureA = (over) => Object.assign({
  label: '商店包',
  version: '1.6.3',
  files: new Map([
    ['manifest.json', Buffer.from('{"version":"1.6.3"}')],
    ['src/content/renderers.js', Buffer.from('const a = 1;')],
  ]),
  generated: [],
}, over);

test('打包路径 行为：分叉判定——文件集不一致必须报出来', () => {
  const b = fixtureA({ label: 'dist', files: new Map([['manifest.json', Buffer.from('{"version":"1.6.3"}')]]) });
  const out = pathDivergence(fixtureA(), b);
  assert.equal(out.length, 1, '差一个文件没被抓到：' + JSON.stringify(out));
  assert.match(out[0], /独有：src\/content\/renderers\.js/);
});

test('打包路径 行为：分叉判定——同名文件内容不同必须报出来', () => {
  const b = fixtureA({
    label: 'dist',
    files: new Map([
      ['manifest.json', Buffer.from('{"version":"1.6.3"}')],
      ['src/content/renderers.js', Buffer.from('const a = 2;')],
    ]),
  });
  const out = pathDivergence(fixtureA(), b);
  assert.equal(out.length, 1, JSON.stringify(out));
  assert.match(out[0], /同名但内容不同：src\/content\/renderers\.js/);
});

test('打包路径 行为：分叉判定——版本漂移必须报出来', () => {
  const out = pathDivergence(fixtureA(), fixtureA({ label: 'dist', version: '1.7.0' }));
  assert.equal(out.length, 1, JSON.stringify(out));
  assert.match(out[0], /版本不一致：商店包=1\.6\.3 \/ dist=1\.7\.0/);
});

test('打包路径 行为：分叉判定——生成物与拆分源分叉必须报出来', () => {
  const out = pathDivergence(fixtureA(), fixtureA({
    label: 'dist',
    generated: [{ name: 'renderers.js', ok: false }, { name: 'popup.js', ok: true }],
  }));
  assert.equal(out.length, 1, JSON.stringify(out));
  assert.match(out[0], /生成物与拆分源分叉：renderers\.js/);
});

test('打包路径 行为：两产物完全一致时零告警（守卫不会误报）', () => {
  assert.deepEqual(pathDivergence(fixtureA(), fixtureA({ label: 'dist' })), []);
});
