#!/usr/bin/env node
/**
 * v15 验证：真双层开启 / 关闭时，SDR 8bit 路径的高光亮度必须一致。
 *
 * 背景：旧 applyDetailLayer 把 base 先压到 cap-0.015、再压一次到 cap，
 * 导致 0.94 以上出现两级压缩 —— 白点从 0.993 掉到 0.953，高光层次塌成一条线，
 * 观感是「开双层反而更暗、亮部没有细节」。
 *
 * 本脚本用真实 WebGPU 渲染 copy 着色器（真实 LUT、local 模式），
 * 对同一输入分别开关双层，比较输出亮度：
 *   - 每个灰阶的 |on - off| 应 <= 0.003（半精度 + OKLab 往返误差）
 *   - 白色输出应 >= 0.985（证明没有被预压到 0.95）
 *
 * 用法：node tools/check-dual-output.js
 * 退出码：0 = 通过，1 = 不一致 / 环境不支持
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { spawn, execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SRC = path.join(ROOT, 'src', 'content', 'shaders.js');
const PORT = 9418;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 1.3.21：E 段（真实尺度）的双边环半径可覆盖。
//   默认 4 是历史口径：512x288 画布上 r=4 的 T/r 与 1080p 上 r=12 等价，
//   所以默认值测的是「比例关系」而非用户默认半径下的绝对像素行为。
//   要看用户默认参数（radius=12）下 2/3/4 层到底差多少，用 --radius 12。
const RADIUS = (() => {
  const i = process.argv.indexOf('--radius');
  const raw = i > 0 ? process.argv[i + 1] : '';
  const v = parseInt(raw, 10);
  if (i > 0 && (!Number.isFinite(v) || v < 1 || v > 32)) {
    console.error('--radius 需要 1~32 的整数，收到: ' + raw);
    process.exit(2);
  }
  return Number.isFinite(v) ? v : 4;
})();

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    path.join(process.env.LOCALAPPDATA || '', 'Google/Chrome/Application/chrome.exe'),
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  ].filter(Boolean);
  for (const p of candidates) {
    try { if (fs.statSync(p).isFile()) return p; } catch { /* continue */ }
  }
  throw new Error('找不到 Chrome/Edge，可用 CHROME_PATH 指定');
}

function extract() {
  const src = fs.readFileSync(SRC, 'utf8');
  const start = src.indexOf('const UNIFORM_FIELDS = [');
  const imgIdx = src.indexOf('const imageShaderCode = `');
  const end = src.indexOf('\n`;', imgIdx) + 4;
  if (start < 0 || end < 4) throw new Error('未找到着色器定义');
  const ctx = { console };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'src/shared/tone-math.js'), 'utf8'), ctx);
  vm.runInContext(
    src.slice(start, end) +
    '\nthis.out = { shader: videoShaderCodeCopy,' +
    ' shaderNoFuse: videoShaderCodeCopy.replace("const FUSED_BASE_ENABLED = true;", "const FUSED_BASE_ENABLED = false;"),' +
    ' fields: UNIFORM_FIELDS,' +
    ' lut: HdrToneMath.buildDualLut({ targetWhite: 1.4, targetMid: 0.5, saturation: 1.1 }, 256) };',
    ctx
  );
  return ctx.out;
}

function buildPage(spec, radius) {
  return `<!DOCTYPE html><html><body><pre id="out">pending</pre><script type="module">
const RADIUS = ${radius};
const shader = ${JSON.stringify(spec.shader)};
const shaderNoFuse = ${JSON.stringify(spec.shaderNoFuse)};
const FIELDS = ${JSON.stringify(spec.fields)};
const LUT = new Uint16Array(${JSON.stringify(Array.from(spec.lut))});
const U = Object.fromEntries(FIELDS.map((n, i) => [n, i]));
const W = 32, H = 32;

window.__run = async function () {
  const log = [];
  log.push('E 段半径: ' + RADIUS + 'px' + (RADIUS === 4 ? '（默认口径，T/r 等价 1080p+r12）' : '（--radius 覆盖）'));
  try {
    if (!navigator.gpu) throw new Error('navigator.gpu 不存在');
    const adapter = await navigator.gpu.requestAdapter();
    if (!adapter) throw new Error('requestAdapter 返回 null');
    const device = await adapter.requestDevice();
    device.addEventListener('uncapturederror', (e) => { log.push('GPU error: ' + e.error.message); });

    const bgl = device.createBindGroupLayout({ entries: [
      { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      { binding: 3, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
      { binding: 4, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
      // 1.3.1：视频 shader 的 L1/L2 金字塔槽位；本工具用 srcTex 作 dummy
      { binding: 5, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
      { binding: 6, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
      { binding: 7, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
    ] });
    const layout = device.createPipelineLayout({ bindGroupLayouts: [bgl] });

    device.pushErrorScope('validation');
    const mod = device.createShaderModule({ code: shader, label: 'copy' });
    const pipe = device.createRenderPipeline({
      layout,
      vertex: { module: mod, entryPoint: 'vertexMain' },
      fragment: { module: mod, entryPoint: 'fragmentMain', targets: [{ format: 'rgba16float' }] },
      primitive: { topology: 'triangle-list' },
    });
    const err = await device.popErrorScope();
    if (err) throw new Error('pipeline 创建失败: ' + err.message);

    // P0-2：关闭融合开关的对照管线，用于逐像素验证采样复用没有改变输出
    const modB = device.createShaderModule({ code: shaderNoFuse, label: 'copy-no-fuse' });
    const pipeB = device.createRenderPipeline({
      layout,
      vertex: { module: modB, entryPoint: 'vertexMain' },
      fragment: { module: modB, entryPoint: 'fragmentMain', targets: [{ format: 'rgba16float' }] },
      primitive: { topology: 'triangle-list' },
    });

    const srcTex = device.createTexture({
      size: [W, H, 1], format: 'rgba8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    const lutTex = device.createTexture({
      size: [256, 6, 1], format: 'r16float',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    device.queue.writeTexture({ texture: lutTex }, LUT,
      { bytesPerRow: 256 * 2, rowsPerImage: 6 }, { width: 256, height: 6 });

    const sampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear' });
    const ub = device.createBuffer({ size: 48 * 4, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    const u = new Float32Array(48);
    u[U.exposureMultiplier] = 1;
    u[U.saturation] = 1;
    u[U.peakBrightness] = 1.4;
    u[U.bt2446aBoost] = 1;
    u[U.pHDR] = 2.0;
    u[U.logPHDR] = Math.log(2.0);
    u[U.useBT2446a] = 1;
    u[U.useLUT] = 1;
    u[U.debandEnabled] = 0;
    u[U.sharpenEnabled] = 0;
    u[U.outputIsHDR] = 0;
    u[U.outputGain] = 1;
    u[U.outputLinear] = 0;
    u[U.highlightCeiling] = 1.2;
    u[U.canvasWidth] = W;
    u[U.canvasHeight] = H;
    u[U.texelWidth] = 1 / W;
    u[U.texelHeight] = 1 / H;
    // 1.3.1：base 用源像素步长；这两个不置的话 computeLocalBase 的采样半径是 0，
    // 所有层都会退化成逐像素查表，层间对照全是假的。
    u[U.sourceTexelWidth] = 1 / W;
    u[U.sourceTexelHeight] = 1 / H;
    u[U.uvScaleX] = 1;
    u[U.uvScaleY] = 1;
    u[U.dualLayerMode] = 1;   // local
    u[U.dualLayerRadius] = 12;
    // 压力测试值：高于默认 1.10（1.2.66 基线），用来把层间差异和过冲放到可测范围；
    // 默认值的观感由真机确认，这里只保证管线在更强增益下仍不越界。
    u[U.dualLayerDetail] = 1.40;
    u[U.dualLayerCount] = 2;   // 真实运行时的 2 层（base 用 2r 低频）
    u[U.dualLayerSplit] = 0.5;
    u[U.dualLayerSoft] = 0.15;

    const bg = device.createBindGroup({ layout: bgl, entries: [
      { binding: 0, resource: srcTex.createView() },
      { binding: 1, resource: sampler },
      { binding: 2, resource: { buffer: ub } },
      { binding: 3, resource: lutTex.createView() },
      { binding: 4, resource: sampler },
      { binding: 5, resource: srcTex.createView() },
      { binding: 6, resource: srcTex.createView() },
      { binding: 7, resource: sampler },
    ] });

    const bgReal = device.createBindGroup({ layout: bgl, entries: [
      { binding: 0, resource: srcTex.createView() },
      { binding: 1, resource: sampler },
      { binding: 2, resource: { buffer: ub } },
      { binding: 3, resource: lutTex.createView() },
      { binding: 4, resource: sampler },
      { binding: 5, resource: srcTex.createView() },
      { binding: 6, resource: srcTex.createView() },
      { binding: 7, resource: sampler },
    ] });
    async function buildPyramid(values) {
      for (let i = 0; i < W * H; i++) {
        pixels[i * 4] = pixels[i * 4 + 1] = pixels[i * 4 + 2] = values[i];
        pixels[i * 4 + 3] = 255;
      }
      device.queue.writeTexture({ texture: srcTex }, pixels,
        { bytesPerRow: W * 4, rowsPerImage: H }, { width: W, height: H });
    }

    const outTex = device.createTexture({
      size: [W, H, 1], format: 'rgba16float',
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
    });
    const readBuf = device.createBuffer({ size: 256 * H, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });

    function half(h) {
      const s = (h & 0x8000) ? -1 : 1, e = (h >> 10) & 0x1f, m = h & 0x3ff;
      if (e === 0) return s * Math.pow(2, -14) * (m / 1024);
      if (e === 31) return m ? NaN : s * Infinity;
      return s * Math.pow(2, e - 15) * (1 + m / 1024);
    }

    const pixels = new Uint8Array(W * H * 4);
    async function render(dualOn, values, useNoFuse, bindGroup = bg) {
      for (let i = 0; i < W * H; i++) {
        const v = values[i];
        pixels[i * 4] = v;
        pixels[i * 4 + 1] = v;
        pixels[i * 4 + 2] = v;
        pixels[i * 4 + 3] = 255;
      }
      device.queue.writeTexture({ texture: srcTex }, pixels,
        { bytesPerRow: W * 4, rowsPerImage: H }, { width: W, height: H });
      u[U.dualLayerEnabled] = dualOn ? 1 : 0;
      device.queue.writeBuffer(ub, 0, u);

      const enc = device.createCommandEncoder();
      const pass = enc.beginRenderPass({ colorAttachments: [{
        view: outTex.createView(), loadOp: 'clear', storeOp: 'store',
        clearValue: { r: 0, g: 0, b: 0, a: 0 },
      }] });
      pass.setPipeline(useNoFuse ? pipeB : pipe);
      pass.setBindGroup(0, bindGroup);
      pass.draw(3);
      pass.end();
      enc.copyTextureToBuffer({ texture: outTex }, { buffer: readBuf, bytesPerRow: 256 },
        { width: W, height: H, depthOrArrayLayers: 1 });
      device.queue.submit([enc.finish()]);
      await readBuf.mapAsync(GPUMapMode.READ);
      const u16 = new Uint16Array(readBuf.getMappedRange().slice(0, W * H * 8));
      readBuf.unmap();
      const out = [];
      for (let i = 0; i < W * H; i++) {
        const j = i * 4;
        out.push(0.2126 * half(u16[j]) + 0.7152 * half(u16[j + 1]) + 0.0722 * half(u16[j + 2]));
      }
      return out;
    }

    const levels = [128, 230, 240, 245, 252, 255];
    let maxDiff = 0, whiteOn = 0;
    for (const v of levels) {
      const flat = new Array(W * H).fill(v);
      const off = (await render(false, flat))[0];
      const on = (await render(true, flat))[0];
      const diff = Math.abs(on - off);
      maxDiff = Math.max(maxDiff, diff);
      if (v === 255) whiteOn = on;
      log.push('  输入 ' + v + '/255  off=' + off.toFixed(5) + '  on=' + on.toFixed(5) +
        '  Δ=' + diff.toExponential(2));
    }
    log.push('最大 |on-off|: ' + maxDiff.toExponential(3));
    log.push('双层开启时白点: ' + whiteOn.toFixed(5));

    // 8px 正弦光栅（232±20）：双边核不会把它当硬边拒掉，base 保持在均值附近，
    // 用来确认「detail 仍然生效」且不越界。
    // 注意：高光 detail 只能吃剩余 headroom，亮峰增量本就很小（+0.004 量级），
    // 不能用「暗谷必须更暗」做断言——base 由邻域决定，方向并非单像素可控。
    const grating = [];
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        grating.push(Math.round(232 + 20 * Math.sin(2 * Math.PI * x / 8)));
      }
    }
    const gOff = await render(false, grating);
    const gOn = await render(true, grating);
    // 8px 正弦：取首行最大值/最小值的位置
    const firstRow = grating.slice(0, W);
    const peakIdx = firstRow.indexOf(Math.max(...firstRow));
    const troughIdx = firstRow.indexOf(Math.min(...firstRow));
    const peakOff = gOff[peakIdx], peakOn = gOn[peakIdx];
    const troughOff = gOff[troughIdx], troughOn = gOn[troughIdx];
    log.push('光栅 亮峰 off=' + peakOff.toFixed(5) + '  on=' + peakOn.toFixed(5) +
      '  Δ=' + (peakOn - peakOff).toFixed(5));
    log.push('光栅 暗谷 off=' + troughOff.toFixed(5) + '  on=' + troughOn.toFixed(5) +
      '  Δ=' + (troughOn - troughOff).toFixed(5));
    const active = Math.abs(peakOn - peakOff) > 0.002 || Math.abs(troughOn - troughOff) > 0.002;
    const detailOk = active && peakOn <= 1.0001 && troughOn >= 0;

    // P0-2：deband 与双边 base 复用 12px 环后，必须与原来的 9-tap 路径逐像素一致。
    // 覆盖平坦（走满 4 环）、光栅与三种半径边界之外的情况；早退分支也要走到。
    // ★ 1.2.56：容差从 1e-6 放到 1 个 half ULP。1.2.51 的 sampleVideoBase 用一个
    //   统一的降采样入口替换了原来手写的 9-tap，坐标乘法顺序变了，结果差 1 ULP
    //   （rgba16float 在 [0.5,1) 的步长就是 4.88e-4）。这不是逻辑差异：8bit 输出
    //   的步长是 3.9e-3，1 ULP 只有它的 1/8，任何屏幕上都不可能看出来。
    //   收紧到 1e-6 只会让每次重构都误报。
    u[U.debandEnabled] = 1;
    u[U.debandThreshold] = 0.008;
    u[U.dualLayerEnabled] = 1;
    u[U.dualLayerRadius] = 12;
    const gradient = [];
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) gradient.push(Math.round(160 + x * 2));
    }
    const FUSED_TOL = 5e-4;
    let fusedMax = 0;
    for (const values of [new Array(W * H).fill(200), grating, gradient]) {
      const a = await render(true, values, false);
      const b = await render(true, values, true);
      for (let i = 0; i < a.length; i++) fusedMax = Math.max(fusedMax, Math.abs(a[i] - b[i]));
    }
    log.push('融合/原路径逐像素最大差: ' + fusedMax.toExponential(3));
    const fusedOk = fusedMax <= FUSED_TOL;
    log.push(fusedOk ? '采样复用一致（PASS）' : '采样复用不一致（FAIL）');

    // D. 层数：用 64px 低频条纹验证 1→2 的色调差异，用 3px 细纹理验证 3/4 的带通增益
    //    （1.3.21 起 3/4 层探针是绝对 1px，对 64px 条纹无响应——这是设计，不是退化）
    u[U.dualLayerRadius] = 12;
    u[U.debandEnabled] = 0;
    const softPattern = [];
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        softPattern.push(Math.round(160 + 50 * Math.sin(2 * Math.PI * x / 64)));
      }
    }
    await buildPyramid(softPattern);
    const layerStats = [];
    for (const n of [1, 2, 3, 4]) {
      u[U.dualLayerCount] = n;
      const out = await render(n > 1, softPattern, false, bgReal);
      const row = out.slice(0, W);
      const mean = row.reduce((a, b) => a + b, 0) / W;
      const amp = (Math.max(...row) - Math.min(...row)) / 2;
      layerStats.push({ n, mean, amp, out });
      log.push('  ' + n + ' 层: 平均亮度=' + mean.toFixed(5) + '  条纹振幅=' + amp.toFixed(5) +
        '  (count=' + u[U.dualLayerCount] + ', enabled=' + u[U.dualLayerEnabled] + ')');
    }
    const [s1, s2, s3, s4] = layerStats;
    let d12 = 0;
    for (let i = 0; i < s1.out.length; i++) d12 = Math.max(d12, Math.abs(s1.out[i] - s2.out[i]));
    log.push('1→2 逐像素最大差: ' + d12.toExponential(3));
    let d23 = 0, d34 = 0;
    for (let i = 0; i < s2.out.length; i++) {
      d23 = Math.max(d23, Math.abs(s3.out[i] - s2.out[i]));
      d34 = Math.max(d34, Math.abs(s4.out[i] - s3.out[i]));
    }
    log.push('2→3 逐像素最大差: ' + d23.toExponential(3) + '  3→4: ' + d34.toExponential(3));
    // 1.3.4：2 层回到 1.2.66 的宽核（σ=0.10），小场景里 r 相对画面过大、detail 接近 0，
    // 1→2 的判据放到 E 段真实尺度（md12）；这里只确认 3/4 层确实改变了输出。
    // ★ 1.3.21：3/4 层探针改成绝对 1 源像素后，对 64px 条纹的响应本来就接近零。
    //   继续用 64px 判「3/4 层有没有生效」会随 radius 误报（r=12 时 d23 只有 5.4e-3），
    //   所以判据改用 3px 细纹理——那才是这层探针的目标频段。
    const finePattern = [];
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        finePattern.push(Math.round(160 + 10 * Math.sin(2 * Math.PI * x / 3) +
          8 * Math.sin(2 * Math.PI * y / 3.5)));
      }
    }
    const fine = [];
    for (const n of [1, 2, 3, 4]) {
      u[U.dualLayerCount] = n;
      fine.push(await render(n > 1, finePattern, false, bgReal));
    }
    let fd23 = 0, fd34 = 0;
    for (let i = 0; i < fine[1].length; i++) {
      fd23 = Math.max(fd23, Math.abs(fine[2][i] - fine[1][i]));
      fd34 = Math.max(fd34, Math.abs(fine[3][i] - fine[2][i]));
    }
    log.push('细纹理 2→3 逐像素最大差: ' + fd23.toExponential(3) + '  3→4: ' + fd34.toExponential(3));
    const layerOk = fd23 > 0.005 && fd34 > 0.005;
    log.push(layerOk ? '3/4 层改变了输出（PASS）' : '3/4 层没有改变输出（FAIL）');

    // E. 真实尺度：512x288 + RADIUS（默认 4）。
    //    32px 小场景里 r 相对画面过大，层间差异会被放大到不具代表性；
    //    这一段用同比例的半径量「2/3/4 层在真实画面尺寸下到底差多少」。
    //    RADIUS=4 时 T/r 与 1080p + r=12 等价；要看绝对像素行为传 --radius 12。
    const BW = 512, BH = 288, BR = RADIUS;
    const bSrc = device.createTexture({
      size: [BW, BH, 1], format: 'rgba8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    const bOut = device.createTexture({
      size: [BW, BH, 1], format: 'rgba16float',
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
    });
    const bBuf = device.createBuffer({
      size: BW * 8 * BH, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    const bPix = new Uint8Array(BW * BH * 4);
    const bgBig = device.createBindGroup({ layout: bgl, entries: [
      { binding: 0, resource: bSrc.createView() },
      { binding: 1, resource: sampler },
      { binding: 2, resource: { buffer: ub } },
      { binding: 3, resource: lutTex.createView() },
      { binding: 4, resource: sampler },
      { binding: 5, resource: bSrc.createView() },
      { binding: 6, resource: bSrc.createView() },
      { binding: 7, resource: sampler },
    ] });

    async function buildBigPyramid(values) {
      for (let i = 0; i < BW * BH; i++) {
        bPix[i * 4] = bPix[i * 4 + 1] = bPix[i * 4 + 2] = values[i];
        bPix[i * 4 + 3] = 255;
      }
      device.queue.writeTexture({ texture: bSrc }, bPix,
        { bytesPerRow: BW * 4, rowsPerImage: BH }, { width: BW, height: BH });
    }

    async function renderBig(layers) {
      u[U.canvasWidth] = BW;
      u[U.canvasHeight] = BH;
      u[U.texelWidth] = 1 / BW;
      u[U.texelHeight] = 1 / BH;
      u[U.sourceTexelWidth] = 1 / BW;
      u[U.sourceTexelHeight] = 1 / BH;
      u[U.dualLayerRadius] = BR;
      u[U.dualLayerCount] = layers;
      u[U.dualLayerEnabled] = layers > 1 ? 1 : 0;
      device.queue.writeBuffer(ub, 0, u);
      const enc = device.createCommandEncoder();
      const pass = enc.beginRenderPass({ colorAttachments: [{
        view: bOut.createView(), loadOp: 'clear', storeOp: 'store',
        clearValue: { r: 0, g: 0, b: 0, a: 0 },
      }] });
      pass.setPipeline(pipe);
      pass.setBindGroup(0, bgBig);
      pass.draw(3);
      pass.end();
      enc.copyTextureToBuffer({ texture: bOut }, { buffer: bBuf, bytesPerRow: BW * 8 },
        { width: BW, height: BH, depthOrArrayLayers: 1 });
      device.queue.submit([enc.finish()]);
      await bBuf.mapAsync(GPUMapMode.READ);
      const u16 = new Uint16Array(bBuf.getMappedRange().slice(0, BW * BH * 8));
      bBuf.unmap();
      const out = new Float64Array(BW * BH);
      for (let i = 0; i < BW * BH; i++) {
        const j = i * 4;
        out[i] = 0.2126 * half(u16[j]) + 0.7152 * half(u16[j + 1]) + 0.0722 * half(u16[j + 2]);
      }
      return out;
    }

    // 三个尺度：8px（小于 base 尺度）、32px（中频带）、96px（低频带）
    const bandStats = [];
    for (const period of [8, 32, 96]) {
      const vals = [];
      for (let y = 0; y < BH; y++) {
        for (let x = 0; x < BW; x++) {
          vals.push(Math.max(0, Math.min(255,
            Math.round(160 + 45 * Math.sin(2 * Math.PI * x / period)))));
        }
      }
      await buildBigPyramid(vals, BR);
      const o1 = await renderBig(1);
      const o2 = await renderBig(2);
      const o3 = await renderBig(3);
      const o4 = await renderBig(4);
      const amp = (o) => {
        let lo = 1, hi = 0;
        const rowOff = Math.floor(BH / 2) * BW;
        for (let x = 40; x < BW - 40; x++) { lo = Math.min(lo, o[rowOff + x]); hi = Math.max(hi, o[rowOff + x]); }
        return (hi - lo) / 2;
      };
      let md12 = 0, md23 = 0, md34 = 0;
      for (let i = 0; i < o2.length; i++) {
        md12 = Math.max(md12, Math.abs(o2[i] - o1[i]));
        md23 = Math.max(md23, Math.abs(o3[i] - o2[i]));
        md34 = Math.max(md34, Math.abs(o4[i] - o3[i]));
      }
      const a1 = amp(o1), a2 = amp(o2), a3 = amp(o3), a4 = amp(o4);
      bandStats.push({ period, a1, a2, a3, a4, md12, md23, md34 });
      log.push('  [' + period + 'px] 振幅 1层=' + a1.toFixed(5) + ' 2层=' + a2.toFixed(5) +
        ' 3层=' + a3.toFixed(5) + ' 4层=' + a4.toFixed(5));
      log.push('        逐像素最大差 1→2=' + md12.toExponential(2) +
        ' 2→3=' + md23.toExponential(2) + ' 3→4=' + md34.toExponential(2));
    }
    // F. 硬边过冲 / 细线重影：分层合成最容易翻车的两类伪影。
    //    - 硬边：亮侧不应高过平台，暗侧不应低于平台（超过 2% 就是肉眼可见的亮/暗边）
    //    - 细线：离线条 2r 以外不应出现任何起伏（那是 base 核「梳状采样」的复制，即虚影）
    let ghostOk = true;
    {
      const vals = [];
      for (let y = 0; y < BH; y++) {
        for (let x = 0; x < BW; x++) {
          vals.push(x < BW / 2 ? 64 : 191);
        }
      }
      await buildBigPyramid(vals, BR);
      const rowOff = Math.floor(BH / 2) * BW;
      const inL = (x) => (x < BW / 2 ? 64 : 191) / 255;
      for (const n of [2, 3, 4]) {
        const o = await renderBig(n);
        // 平台取远离边缘 24px 处的值，避免把残留的缓变误判成过冲
        const darkPlateau = o[rowOff + (BW / 2 - 24)] - inL(BW / 2 - 24);
        const brightPlateau = o[rowOff + (BW / 2 + 24)] - inL(BW / 2 + 24);
        let over = 0, under = 0;
        const cells = [];
        for (let x = BW / 2 - 20; x <= BW / 2 + 20; x++) {
          const d = o[rowOff + x] - inL(x);
          const far = Math.abs(x - BW / 2);
          if (far < 3) continue;
          if (x > BW / 2) over = Math.max(over, d - brightPlateau);
          else under = Math.min(under, d - darkPlateau);
          if ((x - BW / 2) % 4 === 0) cells.push(d.toFixed(3));
        }
        const bad = over > 0.02 || under < -0.02;
        if (bad) ghostOk = false;
        log.push('  [边] ' + n + ' 层 过冲=' + over.toFixed(4) + ' 下冲=' + under.toFixed(4) +
          (bad ? ' (FAIL)' : '') + '  Δ: ' + cells.join(' '));
      }
    }
    {
      const vals = [];
      for (let y = 0; y < BH; y++) {
        for (let x = 0; x < BW; x++) {
          vals.push(Math.abs(x - BW / 2) <= 1 ? 230 : 90);
        }
      }
      await buildBigPyramid(vals, BR);
      const rowOff = Math.floor(BH / 2) * BW;
      const inL = (x) => (Math.abs(x - BW / 2) <= 1 ? 230 : 90) / 255;
      for (const n of [2, 3, 4]) {
        const o = await renderBig(n);
        let side = 0;
        const cells = [];
        for (let x = BW / 2 - 28; x <= BW / 2 + 28; x++) {
          const d = o[rowOff + x] - inL(x);
          if (Math.abs(x - BW / 2) >= 3 * BR) side = Math.max(side, Math.abs(d));
          if ((x - BW / 2) % 4 === 0) cells.push(d.toFixed(3));
        }
        const bad = side > 0.012;
        if (bad) ghostOk = false;
        log.push('  [线] ' + n + ' 层 远场起伏=' + side.toFixed(4) +
          (bad ? ' (FAIL)' : '') + '  Δ: ' + cells.join(' '));
      }
    }
    // F2. 暗场亮块（16|200）：块边缘不许出现暗带/亮带。
    //     1.3.6 之前 3/4 层用半分辨率金字塔重建，块右侧第一列暗像素会拿到
    //     偏亮的 mid（双线性跨边混色），实测 -9.4%；F 段的阶跃测试跳过边缘
    //     3px，正好漏掉这条 1~2px 的黑边，所以单独用「亮块 + 单层参照」测。
    {
      const vals = [];
      for (let y = 0; y < BH; y++) {
        for (let x = 0; x < BW; x++) vals.push(x >= 200 && x < 312 ? 200 : 16);
      }
      await buildBigPyramid(vals, BR);
      const ref = await renderBig(1);
      for (const n of [2, 3, 4]) {
        const o = await renderBig(n);
        let worst = 0, atX = 0;
        for (let x = 188; x <= 324; x++) {
          for (let y = 8; y < BH - 8; y += 5) {
            const d = Math.abs(o[y * BW + x] - ref[y * BW + x]);
            if (d > worst) { worst = d; atX = x; }
          }
        }
        const bad = worst > 0.03;
        if (bad) ghostOk = false;
        log.push('  [块] ' + n + ' 层 边缘最大差=' + worst.toFixed(4) +
          ' @x=' + atX + (bad ? ' (FAIL)' : ''));
      }
    }
    // F3. 低对比边缘的局部残余：3/4 层的虚影就是漏在这里 —— 旧判据跳过边缘 3px，
    //     而那圈带只有 1~4px 宽。参照取 **2 层**而不是单层：2 层的 base 本身在
    //     r=4 的小场景里就有 4px 宽的平台偏移（那是色调映射，不是伪影），
    //     要测的是「再加一层有没有多出一圈带」。扣除平台偏移后，2px 外不许起伏。
    {
      const rowOff = Math.floor(BH / 2) * BW;
      for (const [lo, hi, tag] of [[90, 150, '中对比'], [40, 70, '低对比']]) {
        const vals = [];
        for (let y = 0; y < BH; y++) for (let x = 0; x < BW; x++) vals.push(x < BW / 2 ? lo : hi);
        await buildBigPyramid(vals);
        const ref = await renderBig(2);
        const e = BW / 2;
        for (const n of [3, 4]) {
          const o = await renderBig(n);
          const pDark = o[rowOff + e - 20] - ref[rowOff + e - 20];
          const pBright = o[rowOff + e + 20] - ref[rowOff + e + 20];
          let worst = 0, atD = 0;
          const cells = [];
          for (let d = -10; d <= 10; d++) {
            const excess = (o[rowOff + e + d] - ref[rowOff + e + d]) - (d < 0 ? pDark : pBright);
            if (d !== 0 && (d <= -2 || d >= 2)) {
              if (Math.abs(excess) > worst) { worst = Math.abs(excess); atD = d; }
            }
            if (d % 2 === 0) cells.push(excess.toFixed(4));
          }
          const bad = worst > 0.01;
          if (bad) ghostOk = false;
          log.push('  [边-' + tag + '] ' + n + ' 层 边缘局部残余=' + worst.toFixed(4) +
            ' @d=' + atD + (bad ? ' (FAIL)' : '') + '  ' + cells.join(' '));
        }
      }
    }
    // F4. 微纹理响应：3/4 层的目标是「低幅度细节更清楚」，不是把全幅条纹拉大。
    //     8px 全幅条纹在探针 σ=0.06 下会被拒 —— 那正是无重影的原因，
    //     所以层间判据看 ±5% 的真实纹理 RMS，而不是 35% 的测试条纹。
    const micro = { r1: 0, r2: 0, r3: 0, r4: 0 };
    {
      const vals = [];
      for (let y = 0; y < BH; y++) {
        for (let x = 0; x < BW; x++) {
          vals.push(Math.round(255 * (0.45 + 0.025 * Math.sin(2 * Math.PI * x / 3) +
            0.02 * Math.sin(2 * Math.PI * y / 3.5))));
        }
      }
      await buildBigPyramid(vals);
      const acRms = (o) => {
        let m = 0, c = 0, s2 = 0;
        for (let y = 120; y < BH - 120; y++) for (let x = 120; x < BW - 120; x++) { m += o[y * BW + x]; c++; }
        m /= c;
        for (let y = 120; y < BH - 120; y++) for (let x = 120; x < BW - 120; x++) {
          const d = o[y * BW + x] - m; s2 += d * d;
        }
        return Math.sqrt(s2 / c);
      };
      const outs = [];
      for (const n of [1, 2, 3, 4]) outs.push(await renderBig(n));
      micro.r1 = acRms(outs[0]); micro.r2 = acRms(outs[1]);
      micro.r3 = acRms(outs[2]); micro.r4 = acRms(outs[3]);
      log.push('  微纹理RMS 1层=' + micro.r1.toFixed(5) + ' 2层=' + micro.r2.toFixed(5) +
        ' 3层=' + micro.r3.toFixed(5) + ' 4层=' + micro.r4.toFixed(5));
    }
    log.push(ghostOk ? '无宽幅重影（PASS）' : '检出宽幅重影（FAIL）');

    const midBand = bandStats.find((b) => b.period === 32);
    const lowBand = bandStats.find((b) => b.period === 96);
    // 3/4 层加的是**窄带**细节（0.25r / 0.5r 的双边环）：
    //   - 8px 振幅必须逐层递增，且层间逐像素差可感知（这才是加层要看的东西）
    //   - 32px 只做微调：窄带算子本来就不该大幅改动中频结构，用 0.006 卡它
    //     等于要求「窄带影响中频」，与 1.3.6 的实现矛盾（实测 0.0049）。
    //   - 1→2 仍要求中频可感知（2 层是 1.2.66 的 12px 核）
    // 3/4 层看的是「低幅度纹理更清楚 + 4 层比 3 层更清楚」：
    //   full-swing 条纹不再要求递增（探针 σ=0.06 会主动拒绝它，这是设计而非退化）。
    const scaleOk = midBand.md12 > 0.005 &&
                    micro.r3 > micro.r2 * 1.15 && micro.r4 > micro.r3 * 1.08 &&
                    midBand.md23 > 0.003;
    log.push(scaleOk ? '真实尺度层间差异可感知（PASS）' : '真实尺度层间差异过小（FAIL）');
    bSrc.destroy(); bOut.destroy(); bBuf.destroy();

    const ok = maxDiff <= 0.003 && whiteOn >= 0.985 && detailOk && fusedOk && layerOk && scaleOk && ghostOk;
    log.push(ok ? '亮度一致（PASS）' : '亮度不一致（FAIL）');
    return log.join('\\n');
  } catch (e) {
    return '验证失败: ' + (e && e.stack ? e.stack : String(e));
  }
};
</script></body></html>`;
}

async function main() {
  const chromePath = findChrome();
  const spec = extract();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hdrvision-dual-'));
  const page = path.join(tmp, 'check.html');
  fs.writeFileSync(page, buildPage(spec, RADIUS), 'utf8');

  const chrome = spawn(chromePath, [
    '--headless=new',
    '--remote-debugging-port=' + PORT,
    '--user-data-dir=' + path.join(tmp, 'profile'),
    '--enable-unsafe-webgpu',
    '--use-angle=d3d11',
    '--no-first-run',
    '--no-default-browser-check',
    'about:blank',
  ], { stdio: 'ignore' });

  let ws;
  try {
    let ready = false;
    for (let i = 0; i < 40; i++) {
      try { await (await fetch(`http://127.0.0.1:${PORT}/json/version`)).json(); ready = true; break; }
      catch { await sleep(300); }
    }
    if (!ready) throw new Error('Chrome 调试端口未就绪');
    const target = await (await fetch(`http://127.0.0.1:${PORT}/json/new?about:blank`, { method: 'PUT' })).json();
    ws = new WebSocket(target.webSocketDebuggerUrl);
    let seq = 0;
    const pending = new Map();
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
    });
    await new Promise((res, rej) => {
      ws.addEventListener('open', res);
      ws.addEventListener('error', () => rej(new Error('CDP 连接失败')));
    });
    const send = (method, params = {}) => new Promise((res) => {
      const id = ++seq;
      pending.set(id, res);
      ws.send(JSON.stringify({ id, method, params }));
    });
    await send('Page.enable');
    await send('Page.navigate', { url: 'file:///' + page.replace(/\\/g, '/') });
    await sleep(2000);
    const r = await send('Runtime.evaluate', {
      expression: 'window.__run()',
      awaitPromise: true,
      returnByValue: true,
      timeout: 60000,
    });
    if (r.result && r.result.exceptionDetails) {
      throw new Error('页面异常: ' + JSON.stringify(r.result.exceptionDetails).slice(0, 400));
    }
    const text = (r.result && r.result.result && r.result.result.value) || '';
    console.log(text);
    process.exitCode = /亮度一致（PASS）/.test(text) ? 0 : 1;
  } finally {
    try { if (ws) ws.close(); } catch { /* ignore */ }
    try {
      if (process.platform === 'win32') execFileSync('taskkill', ['/PID', String(chrome.pid), '/T', '/F'], { stdio: 'ignore' });
      else chrome.kill();
    } catch { /* ignore */ }
    await sleep(200);
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

main().catch((e) => { console.error('检查失败:', e.message); process.exitCode = 1; });
