'use strict';
/**
 * 构建产物守卫（A-1 / 1.6.6）。
 *
 * 这个仓库历史上最贵的一类事故不是算错，是**产物与源分叉**：
 * 打包脚本在仓库外导致 1.3.29/1.3.30 没包、手改生成物让 build --check 全红、
 * 两套 renderers 并存改了没接线的那套。所以引入「src → dist/build → zip」这条链的
 * 同时，必须把链上每一步都钉住：
 *
 *   1. content.js 必须恰好是 manifest 顺序的拼接（多一个少一个都红）；
 *   2. 合并后**不能**把 popup / service worker 还在用的 shared 文件删掉
 *      （第一次构建就踩了：产物树少了 settings-schema.js，popup 打开空白）；
 *   3. 拼出来的整体必须能解析，且没有重复的顶层声明（合并才可能出现的错误）；
 *   4. 产物目录不许残留旧的多文件内容脚本。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const espree = require('espree');

const ROOT = path.resolve(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const BUILD = path.join(ROOT, 'tools/build.js');
const { buildTree, BUNDLE_NAME } = require('../build.js');

const manifest = JSON.parse(read('manifest.json'));
const CONTENT_INPUTS = manifest.content_scripts[0].js;

/** 在临时目录构建一次，避免测试依赖（或污染）dist/build。 */
function buildToTemp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hdr-build-'));
  return { dir, res: buildTree(dir) };
}

test('构建 行为：content.js 恰好是 manifest 顺序的拼接（顺序就是加载顺序）', () => {
  const { dir } = buildToTemp();
  try {
    const bundle = fs.readFileSync(path.join(dir, BUNDLE_NAME), 'utf8');
    // 段边界就是构建时写入的 banner，按它切回去与源文件逐段对比
    const segments = [...bundle.matchAll(/^\/\/ ==== (.+?) ====$/gm)].map((m) => ({
      rel: m[1],
      start: m.index + m[0].length + 1,
    }));
    assert.deepEqual(segments.map((s) => s.rel), CONTENT_INPUTS,
      '拼接顺序必须与 manifest 完全一致 —— 顺序就是跨文件全局的建立顺序');

    for (let i = 0; i < segments.length; i++) {
      const from = segments[i].start;
      const to = i + 1 < segments.length
        ? segments[i + 1].start - segments[i + 1].rel.length - 15  // 减去下一个 banner
        : bundle.length;
      const chunk = bundle.slice(from, to).replace(/\s+$/, '');
      const src = read(segments[i].rel).replace(/\s+$/, '');
      assert.equal(chunk, src, segments[i].rel + ' 在 bundle 里被改动过（拼接必须逐字节忠实）');
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('构建 行为：bundle 顶层开启严格模式（10 段合一份不能掉回 sloppy）', () => {
  const { dir } = buildToTemp();
  try {
    const bundle = fs.readFileSync(path.join(dir, BUNDLE_NAME), 'utf8');
    assert.match(bundle.slice(0, 40), /^'use strict';/,
      'bundle 必须以严格模式指令开头 —— 各文件自己的 \'use strict\' 拼接后已不在脚本首位，不再生效');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('构建 行为：合并后的整体能解析，且没有重复的顶层声明', () => {
  const { dir } = buildToTemp();
  try {
    const bundle = fs.readFileSync(path.join(dir, BUNDLE_NAME), 'utf8');
    // 先确认整份能当脚本解析（拼接最容易犯的错就是少个分号/多了括号）
    const ast = espree.parse(bundle, { ecmaVersion: 2022, sourceType: 'script' });
    const seen = new Map();
    const dup = [];
    for (const node of ast.body) {
      const names = [];
      if (node.type === 'FunctionDeclaration' && node.id) names.push(node.id.name);
      if (node.type === 'ClassDeclaration' && node.id) names.push(node.id.name);
      if (node.type === 'VariableDeclaration') {
        for (const d of node.declarations) if (d.id.type === 'Identifier') names.push(d.id.name);
      }
      for (const n of names) {
        if (seen.has(n)) dup.push(n + '（' + seen.get(n) + ' 与后续文件）');
        else seen.set(n, '前面某处');
      }
    }
    assert.deepEqual(dup, [],
      '合并后出现重复的顶层声明：分文件时各在一份 script 里，合成一份就会直接语法错误');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('构建 行为：被 popup / service worker 另外引用的 shared 文件必须留在产物树', () => {
  const { dir, res } = buildToTemp();
  try {
    const files = res.files;
    // 这两个既在内容脚本里、又被 popup.html 的 <script src> 与 SW 的 importScripts 引用
    for (const rel of ['src/shared/settings-schema.js', 'src/shared/tone-math.js']) {
      assert.ok(files.includes(rel),
        rel + ' 被合并进 content.js 后从产物树消失了 —— popup 会白屏（第一次构建就踩过）');
      assert.ok(CONTENT_INPUTS.includes(rel), rel + ' 同时仍是内容脚本的一部分（两份副本是对的）');
    }
    // 产物树里的 popup.html 与其引用必须自洽
    const html = fs.readFileSync(path.join(dir, 'src/popup/popup.html'), 'utf8');
    for (const m of html.matchAll(/(?:src|href)="([^"]+)"/g)) {
      const url = m[1];
      if (/^(https?:|data:|#)/.test(url)) continue;
      const rel = path.normalize(path.join('src/popup', url)).replace(/\\/g, '/');
      assert.ok(files.includes(rel), 'popup.html 引用的 ' + rel + ' 不在产物树里');
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('构建 行为：产物 manifest 只改内容脚本入口，其余字段原样', () => {
  const { dir } = buildToTemp();
  try {
    const built = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
    assert.deepEqual(built.content_scripts[0].js, [BUNDLE_NAME], '内容脚本必须收敛为单一入口');
    assert.equal(built.content_scripts[0].run_at, manifest.content_scripts[0].run_at, 'run_at 被改动了');
    assert.equal(built.content_scripts[0].all_frames, manifest.content_scripts[0].all_frames, 'all_frames 被改动了');
    assert.deepEqual(built.content_scripts[0].matches, manifest.content_scripts[0].matches, 'matches 被改动了');
    assert.equal(built.version, manifest.version, '版本号必须是 manifest 的单向流出');
    assert.equal(built.background.service_worker, manifest.background.service_worker, 'SW 路径不应改变');
    // 除 content_scripts 外整份必须与源 manifest 等价（防止构建悄悄改了别的字段）
    const a = JSON.parse(JSON.stringify(manifest));
    a.content_scripts[0].js = [BUNDLE_NAME];
    assert.deepEqual(built, a, '产物 manifest 与「只替换内容脚本入口」的期望不一致');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('构建 行为：产物树不残留旧的多文件内容脚本（保留的必须被 popup/SW 引用）', () => {
  const { res } = buildToTemp();
  // 不硬编码白名单：settings-schema / tone-math / frame-budget 都属于
  // 「既是内容脚本、又被别的加载器引用」那一类，名单会随功能增长。
  // 这里复算引用闭包 —— 哪天 build 漏删了一个没人引用的文件，这条才抓得住。
  const keep = new Set();
  const html = fs.readFileSync(path.join(ROOT, 'src/popup/popup.html'), 'utf8');
  for (const m of html.matchAll(/(?:src|href)="([^"]+)"/g)) {
    const url = m[1];
    if (/^(https?:|data:|#)/.test(url)) continue;
    keep.add(path.normalize(path.join('src/popup', url)).replace(/\\/g, '/'));
  }
  const sw = fs.readFileSync(path.join(ROOT, 'src/background/service-worker.js'), 'utf8');
  for (const m of sw.matchAll(/importScripts\(\s*'([^']+)'\s*\)/g)) {
    keep.add(path.normalize(path.join('src/background', m[1])).replace(/\\/g, '/'));
  }

  const leftovers = res.files.filter((f) => CONTENT_INPUTS.includes(f) && !keep.has(f));
  assert.deepEqual(leftovers, [],
    '已合并进 content.js、也没有别的加载器引用，却仍留在产物树里：' + leftovers.join(', '));

  // 反向断言：被引用的每一份都必须真的在树里（少一份 = popup 空白 / SW 起不来）
  const missing = [...keep].filter((f) => f.startsWith('src/') && !res.files.includes(f));
  assert.deepEqual(missing, [], '被 popup/SW 引用却不在产物树里：' + missing.join(', '));
});

test('构建 行为：--check 能抓到产物被手改（这是整条链唯一的自查手段）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hdr-buildcheck-'));
  try {
    execFileSync(process.execPath, [BUILD, '--out', dir], { cwd: ROOT, encoding: 'utf8' });
    // 原样：应当通过
    const ok = execFileSync(process.execPath, [BUILD, '--check', '--out', dir], { cwd: ROOT, encoding: 'utf8' });
    assert.match(ok, /一致/);

    // 手改产物里的一个字节 —— 必须红（否则说明 --check 在比对自己刚生成的东西）
    const target = path.join(dir, BUNDLE_NAME);
    fs.writeFileSync(target, fs.readFileSync(target, 'utf8') + '\n// tampered\n');
    let failed = false;
    try {
      execFileSync(process.execPath, [BUILD, '--check', '--out', dir], { cwd: ROOT, encoding: 'utf8', stdio: 'pipe' });
    } catch (e) {
      failed = true;
      assert.match(String(e.stdout) + String(e.stderr), /内容不同/);
    }
    assert.ok(failed, '--check 没抓到被改动的产物树');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
