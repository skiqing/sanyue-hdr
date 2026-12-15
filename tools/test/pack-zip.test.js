'use strict';
// 商店包生成器的行为测试（补 pack.js 0% 函数覆盖）。
//
// 为什么需要：pack.test.js 只校验了导出的 RUNTIME_FILES 常量（清单完整性），
// crc32 / buildZip / checkPopupRefs / main 四个真正干活的函数从未被执行过 ——
// 一旦 ZIP 头写错或 deflate 选错，商店后台拒收时才会暴露。这里直接跑真实函数。
//
// 运行：node --test tools/test/*.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const zlib = require('zlib');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const { crc32, buildZip, checkPopupRefs } = require('../pack.js');

// ==================================================================
// crc32：标准测试向量（ITU V.42 附录 D，"123456789" → 0xCBF43926）
// ==================================================================
test('行为：crc32 命中标准向量（写错一位全错，向量是唯一可信锚点）', () => {
  assert.equal(crc32(Buffer.from('123456789', 'utf8')), 0xCBF43926);
  assert.equal(crc32(Buffer.alloc(0)), 0x00000000, '空输入 → 0');
  // 同一输入两次调用结果一致（无隐藏状态）
  const buf = Buffer.from('hdr-vision');
  assert.equal(crc32(buf), crc32(buf));
});

// ==================================================================
// buildZip：手工解析产出物，逐字段核对
// ==================================================================
function parseZipEntries(buf) {
  assert.equal(buf.readUInt32LE(0), 0x04034b50, '第一个本地头签名');
  const entries = [];
  let off = 0;
  while (off < buf.length - 22 && buf.readUInt32LE(off) !== 0x02014b50) {
    const method = buf.readUInt16LE(off + 8);
    const crc = buf.readUInt32LE(off + 14);
    const compSize = buf.readUInt32LE(off + 18);
    const nameLen = buf.readUInt16LE(off + 26);
    const name = buf.toString('utf8', off + 30, off + 30 + nameLen);
    const data = buf.subarray(off + 30 + nameLen, off + 30 + nameLen + compSize);
    entries.push({ name, method, crc, data });
    off += 30 + nameLen + compSize;
  }
  assert.equal(buf.readUInt32LE(off), 0x02014b50, '中央目录签名');
  const eocdAt = buf.length - 22;
  assert.equal(buf.readUInt32LE(eocdAt), 0x06054b50, 'EOCD 签名');
  assert.equal(buf.readUInt16LE(eocdAt + 8), entries.length, 'EOCD 条目数');
  return entries;
}

test('行为：buildZip 产出可解析的标准 ZIP（签名 / 方法 / CRC / EOCD 齐全）', () => {
  const entries = [
    { name: 'manifest.json', raw: Buffer.from('{"manifest_version":3}') },
    { name: 'icons/icon16.png', raw: Buffer.from([0x89, 0x50, 0x4e, 0x47]) },
  ];
  const zip = buildZip(entries);
  const parsed = parseZipEntries(zip);

  assert.equal(parsed.length, 2, '两个条目都进包');
  const manifest = parsed.find((e) => e.name === 'manifest.json');
  const icon = parsed.find((e) => e.name === 'icons/icon16.png');
  assert.equal(manifest.method, 8, '文本走 deflate（level 9）');
  assert.equal(icon.method, 0, '图片走 store（已是压缩格式，再压白烧 CPU）');
  // deflate 后能解回原文，且 CRC 对得上原始字节（不是压缩后字节）
  assert.equal(zlib.inflateRawSync(manifest.data).toString(), '{"manifest_version":3}');
  assert.equal(icon.data.toString('binary'), Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('binary'));
  assert.equal(manifest.crc, crc32(Buffer.from('{"manifest_version":3}')));
  assert.equal(icon.crc, crc32(Buffer.from([0x89, 0x50, 0x4e, 0x47])));
});

test('行为：空条目列表也产出合法空 ZIP（边界不炸）', () => {
  const zip = buildZip([]);
  assert.equal(zip.readUInt32LE(0), 0x06054b50, '没有条目时直接就是 EOCD');
  assert.equal(zip.readUInt16LE(4), 0, '条目数 0');
});

// ==================================================================
// checkPopupRefs：缺文件必须抛（装上去弹窗白屏的唯一防线）
// ==================================================================
test('行为：checkPopupRefs 缺引用文件时抛错、齐全时不抛', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hdr-pack-'));
  const popupDir = path.join(tmp, 'src/popup');
  fs.mkdirSync(popupDir, { recursive: true });
  const files = ['manifest.json', 'src/popup/popup.js'];

  // 齐全：本地脚本引用都在清单里
  fs.writeFileSync(path.join(popupDir, 'popup.html'),
    '<script src="popup.js"></script><link href="nope.css" rel="stylesheet">');
  // nope.css 不在 files 里 → 抛，消息点名缺失项
  assert.throws(() => checkPopupRefs(tmp, files),
    /nope\.css -> src\/popup\/nope\.css/, '缺失资源必须点名报错');
  // 补齐后通过
  files.push('src/popup/nope.css');
  fs.writeFileSync(path.join(popupDir, 'nope.css'), '/* css */');
  assert.doesNotThrow(() => checkPopupRefs(tmp, files), '齐全后放行');
  // 远程引用 / data: / 锚点不算本地依赖
  fs.writeFileSync(path.join(popupDir, 'popup.html'),
    '<script src="https://cdn.example/x.js"></script><img href="data:xx">');
  assert.doesNotThrow(() => checkPopupRefs(tmp, files), '远程 / data: 引用跳过');
});

// ==================================================================
// main：端到端跑 CLI（真实 manifest + 真实源码树）
// ==================================================================
test('行为：main 打包当前工作树 —— 产物是合法 ZIP 且含全部运行时文件', () => {
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'hdr-pack-')), 'pkg.zip');
  const pkg = path.join(__dirname, '..', 'pack.js');
  // main 读 process.argv，execFileSync 传参即可触发真实流程
  execFileSync(process.execPath, [pkg, '--out', out], { cwd: ROOT, encoding: 'utf8' });

  assert.ok(fs.existsSync(out), '产物存在');
  const zip = fs.readFileSync(out);
  const parsed = parseZipEntries(zip);
  const required = require('../pack.js').RUNTIME_FILES;
  for (const f of required) {
    assert.ok(parsed.some((e) => e.name === f), `包内缺运行时文件 ${f}`);
  }
  // manifest.json 条目可解回原文
  const manifestEntry = parsed.find((e) => e.name === 'manifest.json');
  assert.equal(zlib.inflateRawSync(manifestEntry.data).toString(),
    fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
  fs.rmSync(path.dirname(out), { recursive: true, force: true });
});

test('行为：main 遇缺失运行时文件时以退出码 1 失败（不产出半成品包）', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hdr-pack-'));
  // 源码目录只有 manifest —— icons 等运行时文件全缺
  fs.writeFileSync(path.join(tmp, 'manifest.json'),
    JSON.stringify({ manifest_version: 3, name: 'x', version: '0.0.1' }));
  const out = path.join(tmp, 'out.zip');
  const pkg = path.join(__dirname, '..', 'pack.js');
  let failed = false;
  try {
    execFileSync(process.execPath, [pkg, '--src', tmp, '--out', out],
      { cwd: ROOT, stdio: 'pipe', encoding: 'utf8' });
  } catch (e) {
    failed = true;
    assert.match(e.stderr, /缺少运行时文件/, '错误消息点名缺失项');
  }
  assert.ok(failed, '缺文件必须失败');
  assert.ok(!fs.existsSync(out), '失败时不产出半成品包');
  fs.rmSync(tmp, { recursive: true, force: true });
});
