'use strict';
/**
 * 2.2.25（P4-A S3'）：deconv v2 内核（f16 + 纹理输出路径的算力优化）。
 *
 * 背景：S0 归因显示旧 deconv 的耗时主要来自每 FMA 一次标量 shared 权重读 +
 * f16→f32 转换 + 运行期二重 tap 循环 + 64 线程小组，而不是算力。v2 改为
 * 1 像素/线程、4 个 tap 编译期展开、权重预宽为 f32 后走全局 vec4 广播读
 * （无 shared / barrier）、WG 16×8；权重由 wgslPackDeconvW 一次性打包。
 *
 * 断言：
 *   - 生成器结构：WG 16×8、绑定布局、4 个展开 tap、累加序与旧内核一致（逐位等价前提）
 *   - 打包器：co0..3 进 vec4#0、co4 进 vec4#1.x、其余填 0
 *   - createRT 接线：f16+direct 走 v2 与打包权重；非 direct / 非 f16 回退旧内核；
 *     deconv 派发网格走 dvX/dvY（16×8），不再遗留 gx(W8) 的旧网格
 *
 * 运行：node --test tools/test/*.test.js
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const test = require('node:test');
const assert = require('node:assert/strict');

const ROOT = path.resolve(__dirname, '..', '..');
const rtSrc = fs.readFileSync(path.join(ROOT, 'src/content/rife-rt.js'), 'utf8');

function rtContext() {
  const ctx = {};
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  // 只抽取两个纯字符串生成器（避免整文件顶层依赖）
  const pick = (name) => {
    const a = rtSrc.indexOf(`function ${name}(`);
    assert.ok(a >= 0, `missing ${name}`);
    // 找到该函数结尾：下一个 '\n}\n'（生成器内部模板字符串里 } 在行首？用括号配平扫描更稳）
    let i = rtSrc.indexOf('{', a), depth = 0, str = null;
    for (; i < rtSrc.length; i++) {
      const ch = rtSrc[i];
      if (str) {
        if (ch === '\\') { i++; continue; }
        if (ch === str) str = null;
        continue;
      }
      if (ch === '`' || ch === "'" || ch === '"') { str = ch; continue; }
      if (ch === '/' && rtSrc[i + 1] === '/') { i = rtSrc.indexOf('\n', i); if (i < 0) break; continue; }
      if (ch === '/' && rtSrc[i + 1] === '*') { i = rtSrc.indexOf('*/', i) + 1; continue; }
      if (ch === '{') depth++;
      else if (ch === '}') { depth--; if (depth === 0) { i++; break; } }
    }
    assert.ok(depth === 0, `unbalanced ${name}`);
    return rtSrc.slice(a, i);
  };
  vm.runInContext(pick('wgslDeconvV2') + '\n' + pick('wgslPackDeconvW') + '\nthis.gen = wgslDeconvV2; this.pack = wgslPackDeconvW;', ctx);
  return ctx;
}

test('2.2.25 行为：wgslDeconvV2 生成 WG 16×8、4 个展开 tap、f32 vec4 全局权重、逐位同序累加', () => {
  const ctx = rtContext();
  const code = ctx.gen(96, 5, 90, 68, 180, 136);
  assert.match(code, /@compute @workgroup_size\(16, 8, 1\)/);
  assert.match(code, /@group\(0\) @binding\(0\) var<storage, read> src: array<f16>;/);
  assert.match(code, /@group\(0\) @binding\(1\) var<storage, read> wgt: array<vec4<f32>>;/);
  assert.match(code, /@group\(0\) @binding\(2\) var<storage, read> bias: array<f32>;/);
  assert.match(code, /@group\(0\) @binding\(3\) var outFlow: texture_storage_2d<rgba16float, write>;/);
  assert.match(code, /@group\(0\) @binding\(4\) var outMask: texture_storage_2d<rgba16float, write>;/);
  assert.ok(!/var<workgroup>|workgroupBarrier/.test(code), 'v2 不再使用 shared / barrier');
  // 4 个 tap 展开：j=0/1 × i=0/1，且 kb 索引与旧内核一致（ky*4+kx）
  for (const [j, i] of [[0, 0], [0, 1], [1, 0], [1, 1]]) {
    assert.ok(code.includes(`let ky = py + ${j * 2};`), `tap ky+${j * 2}`);
    assert.ok(code.includes(`let kx = px + ${i * 2};`), `tap kx+${i * 2}`);
  }
  assert.equal((code.match(/let kb = ky \* 4 \+ kx;/g) || []).length, 4, '4 个展开 tap');
  assert.equal((code.match(/if \(inb && ry >= 0 && iy < 68 && rx >= 0 && ix < 90\)/g) || []).length, 4, '边界条件与旧内核等价');
  // 权重布局 [ci][kb][2 vec4] 的取址
  assert.ok(code.includes('let wi = (ci * 16 + kb) * 2;'));
  assert.ok(code.includes('let wA = wgt[wi]; let wB = wgt[wi + 1];'));
  assert.ok(code.includes('let sv = f32(src[ci * 6120 + iy * 90 + ix]);'), '源索引按 IH*IW/IW 展开');
  // 累加序（每个 tap 内 ci 最内层，a0..a3=vec4#0、a4=vec4#1.x）
  assert.ok(code.includes('a0 += sv * wA.x; a1 += sv * wA.y; a2 += sv * wA.z; a3 += sv * wA.w;'));
  assert.ok(code.includes('a4 += sv * wB.x;'));
  assert.ok(code.includes('for (var ci = 0; ci < 96; ci++) {'));
  assert.ok(code.includes('var a0 = bias[0]; var a1 = bias[1]; var a2 = bias[2]; var a3 = bias[3]; var a4 = bias[4];'),
    '累加器初始化与旧内核一致（bias[c]）');
  assert.ok(code.includes('textureStore(outFlow, vec2<i32>(x, y), vec4<f32>(a0, a1, a2, a3));'));
  assert.ok(code.includes('textureStore(outMask, vec2<i32>(x, y), vec4<f32>(a4, 0.0, 0.0, 0.0));'));
  assert.ok(code.includes('let inb = x < 180 && y < 136;'));
  // 非 5 通道应显式报错，避免静默错排
  assert.throws(() => ctx.gen(96, 4, 90, 68, 180, 136), /CO must be 5/);
});

test('2.2.25 行为：wgslPackDeconvW 把 [CI][5][16] 映射为 [ci][kb][2] vec4<f32>', () => {
  const ctx = rtContext();
  const code = ctx.pack(96, 5);
  assert.match(code, /@compute @workgroup_size\(256\)/);
  assert.match(code, /if \(i >= 1536u\) \{ return; \}/, '覆盖 CI*16 个 (ci,kb)');
  assert.match(code, /let ci = i \/ 16u;\s+let kb = i % 16u;\s+let b = ci \* 80u \+ kb;/);
  assert.match(code, /dst\[i \* 2u\] = vec4<f32>\(f32\(src\[b\]\), f32\(src\[b \+ 16u\]\), f32\(src\[b \+ 32u\]\), f32\(src\[b \+ 48u\]\)\);/,
    'co0..3 是权重第 c 个 16-tap 块');
  assert.match(code, /dst\[i \* 2u \+ 1u\] = vec4<f32>\(f32\(src\[b \+ 64u\]\), 0\.0, 0\.0, 0\.0\);/,
    'co4 在第二 vec4.x，其余补 0');
  assert.throws(() => ctx.pack(96, 6), /CO must be 5/);
});

test('2.2.25 源码锚点：createRT 在 f16+direct 走 deconv v2 与打包权重，旧路径保留', () => {
  assert.ok(rtSrc.includes('const deconvV2 = useF16 && direct;'), '仅 f16 + 纹理直连路径启用 v2');
  assert.ok(rtSrc.includes('const pPackDeconv = deconvV2 ? pipe(wgslPackDeconvW(C2, 5)) : null;'), '打包管线只在 v2 下创建');
  assert.ok(rtSrc.includes('const deconvPack = (name) => {'), 'deconvPack 一次性打包权重');
  assert.ok(rtSrc.includes('convDispatch(pPackDeconv, half, packed, C2 * 16);'), '打包通过统一权重转换 encoder');
  assert.ok(rtSrc.includes('convRetire.push(half);'), 'f16 中间权重在打包提交后释放');
  assert.ok(rtSrc.includes('deconvV2 ? deconvPack(\'block0.lastconv.weight\')\n          : convW(\'block0.lastconv.weight\')'),
    'v2 绑定打包 f32 权重；回退路径仍绑 f16 权重');
  assert.ok(rtSrc.includes('? wgslDeconvV2(C2, 5, W16, H16, W8, H8)\n      : wgslDeconv(C2, 5, W16, H16, W8, H8, useF16, direct)'),
    '管线选择：v2 / 旧内核回退');
  // 网格：v2 用 16×8，旧内核 8×8；所有 deconv 派发都必须走 dvX/dvY
  assert.ok(rtSrc.includes('const dvX = deconvV2 ? Math.ceil(W8 / 16) : gx(W8);'));
  assert.ok(rtSrc.includes('const dvY = deconvV2 ? Math.ceil(H8 / 8) : gx(H8);'));
  const dispatchLines = rtSrc.split('\n').filter((l) => l.includes('pDeconv') && l.includes('dispatchWorkgroups'));
  assert.equal(dispatchLines.length, 5, '5 处 deconv 派发（profileT/recordHead×2/run/runMulti；profile 走 stages 数组）');
  for (const l of dispatchLines) {
    assert.ok(l.includes('dispatchWorkgroups(dvX, dvY'), 'deconv 派发必须走 dvX/dvY: ' + l.trim());
  }
  assert.ok(!/pDeconv[\s\S]{0,160}dispatchWorkgroups\(gx\(W8\), gx\(H8\)\)/.test(rtSrc), '不得遗留旧 8×8 派发网格');
});
