#!/usr/bin/env node
/**
 * 每帧 GPU 耗时采集（第 0 步：真机定标数据）。
 *
 * 为什么单独一个工具：tools/perf.js 只测 CPU 侧（computeUniformData 实测
 * 0.17µs/帧，不是瓶颈），而「4K60 余量」这类问题只有 GPU 侧能回答。
 * 这里用真实着色器（extractShader 抽出，含 deband/CAS/双层全路径）在
 * 目标分辨率上逐帧渲染，测 submit → onSubmittedWorkDone 的墙钟耗时。
 *
 * 计时口径的诚实声明：
 *   - WebGPU timestamp-query 在多数桌面驱动上不可用，墙钟受频率/温度影响，
 *     单次波动 >10%。因此每配置跑 160 帧（8 批 × 20 帧，每批只付一次 CPU↔GPU 往返）取中位数与 P90，只做**配置间相对
 *     比较**（deband 开/关的差值），绝对数当量级参考。
 *   - submit→done 含队列等待，测的是 GPU 完成时间 ≈ 管线成本，不是 GPU
 *     busy time 的精确值。CPU 提交开销单独测一行（submit-only）。
 *   - 源纹理左半平缓渐变（触发 deband 全链，worst case）、右半高频（早退），
 *     报告里两个采样数都列出；耗时以渐变区主导，与 worst case 口径一致。
 *
 * 配置矩阵分两组：
 *   A. 定标链（默认档 + 逐项叠加，差值 = 单项成本）：
 *      baseline（仅映射）→ +deband → +CAS → +双层2层（默认）→ 双层4层
 *      → HDR 源路径（deband+CAS，着色器在 hdrSourceMode 分支提前 return，
 *        双层 detail 对 HDR 源不生效 —— 实测因此比 SDR 默认档快）
 *      → renderScale 0.85（默认档，画布 3264×1836）
 *   B. 退让阶梯（全开默认档 → 逐项退让，差值 = 退让收益）：
 *      关 CAS / 关 deband（base 退回 9-tap）/ 关双层 / 2层→1层 /
 *      renderScale 0.85 / HDR 分支的关 CAS、关 deband。
 *      退让表按「每毫秒买到的画质损失」排序，驱动真机降档决策。
 *
 * 用法：
 *   node tools/perf-frames.js                  # 4K + 1080p 全矩阵
 *   node tools/perf-frames.js --res 3840x2160  # 指定分辨率
 *   node tools/perf-frames.js --out report.md # 报告写到文件
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { ROOT, extractShader, runInChrome } = require('./lib/gpu-harness');

// ── 静态采样预算（与 shaders.js 采样点对应，改着色器时同步）────────────
const SAMPLES = {
  baseline: { flat: 2, tex: 2 },      // 中心 1 + LUT 1
  deband: { flat: 34, tex: 10 },     // +四环 32（早退 8）
  cas: { flat: 50, tex: 18 },        // +CAS 16（早退 8）
  dual2: { flat: 50, tex: 18 },       // r=12 融合复用环，0 额外
  dual4: { flat: 66, tex: 34 },       // +3/4 层探针 16
  hdr: { flat: 50, tex: 18 },         // 与 SDR 默认档同 fetch（但无双层）
  scale085: { flat: 50, tex: 18 },     // 像素数 ×0.7225，fetch 数不变
  // 退让阶梯
  ladderCasOff: { flat: 34, tex: 10 },      // = deband 档
  ladderDebandOff: { flat: 10, tex: 26 },   // CAS 早退省 16（平坦），base 9-tap 恒定 8
  ladderDualOff: { flat: 50, tex: 18 },     // = cas 档
  ladderLayers1: { flat: 50, tex: 18 },     // 探针跳过，fetch 同 2 层
  ladderLayers3: { flat: 58, tex: 26 },     // +1 探针 8
  ladderScale085: { flat: 50, tex: 18 },    // 同默认档，画布 ×0.7225
  hdrCasOff: { flat: 34, tex: 10 },        // HDR 分支无 base，= deband 档
  hdrDebandOff: { flat: 2, tex: 18 },       // 仅 CAS（平坦早退省 16）
};

const CONFIGS = [
  // ── A 组：定标链 ──
  { id: 'baseline', label: '仅映射', hdr: false, dual: false, cas: false, deband: false, layers: 0 },
  { id: 'deband', label: '+去色带', hdr: false, dual: false, cas: false, deband: true, layers: 0 },
  { id: 'cas', label: '+CAS 锐化', hdr: false, dual: true, cas: true, deband: true, layers: 0 },
  { id: 'dual2', label: '+双层2层（默认）', hdr: false, dual: true, cas: true, deband: true, layers: 2 },
  { id: 'dual4', label: '双层4层', hdr: false, dual: true, cas: true, deband: true, layers: 4 },
  { id: 'hdr', label: 'HDR 源路径（deband+CAS，无双层）', hdr: true, dual: true, cas: true, deband: true, layers: 2 },
  { id: 'scale085', label: 'renderScale 0.85（默认档）', hdr: false, dual: true, cas: true, deband: true, layers: 2, scale085: true },
  // ── B 组：退让阶梯（基准 = SDR 默认档 dual2 / HDR 档 hdr）──
  { id: 'ladderCasOff', label: '退让：关 CAS', hdr: false, dual: true, cas: false, deband: true, layers: 2 },
  { id: 'ladderDebandOff', label: '退让：关 deband（base 退 9-tap）', hdr: false, dual: true, cas: true, deband: false, layers: 2 },
  { id: 'ladderDualOff', label: '退让：关双层', hdr: false, dual: false, cas: true, deband: true, layers: 2 },
  { id: 'ladderLayers1', label: '退让：2层→1层', hdr: false, dual: true, cas: true, deband: true, layers: 1 },
  { id: 'ladderLayers3', label: '3层（对照）', hdr: false, dual: true, cas: true, deband: true, layers: 3 },
  { id: 'ladderScale085', label: '退让：renderScale 0.85', hdr: false, dual: true, cas: true, deband: true, layers: 2, scale085: true },
  { id: 'hdrCasOff', label: 'HDR 退让：关 CAS', hdr: true, dual: false, cas: false, deband: true, layers: 2 },
  { id: 'hdrDebandOff', label: 'HDR 退让：关 deband', hdr: true, dual: false, cas: true, deband: false, layers: 2 },
].map((c) => ({ ...c, samples: SAMPLES[c.id] }));

function parseArgs() {
  const out = { res: ['3840x2160', '1920x1080'], outFile: null };
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--res' && argv[i + 1]) { out.res = argv[i + 1].split(',').map((s) => s.trim()); i++; }
    else if (argv[i] === '--out' && argv[i + 1]) { out.outFile = argv[i + 1]; i++; }
  }
  return out;
}

// 页面内测量实现。注入参数：extract（shader+fields）、lutB64、resolutions、configs。
const PAGE_RUNNER = `
async function __run(extract, lutB64, resolutions, configs) {
  const { shader, fields } = extract;
  const U = {};
  fields.forEach((n, i) => U[n] = i);

  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('无 WebGPU adapter');
  const device = await adapter.requestDevice();
  // 输出格式固定 bgra8unorm（标准交换链格式）：本工具不挂 canvas，直接渲到
  // 纹理上，着色器只写 @location(0)，与格式无关。
  const ctxFormat = 'bgra8unorm';

  const raw = new Uint16Array(atob(lutB64).split('').map((c) => c.charCodeAt(0)));
  const lutTex = device.createTexture({
    size: [256, 6, 1], format: 'rgba16float',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  device.queue.writeTexture({ texture: lutTex }, raw.buffer,
    { bytesPerRow: 256 * 8, rowsPerImage: 6 }, { width: 256, height: 6 });
  const sampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear' });

  const mod = device.createShaderModule({ code: shader });
  const pipe = device.createRenderPipeline({
    layout: 'auto',
    vertex: { module: mod, entryPoint: 'vertexMain' },
    fragment: { module: mod, entryPoint: 'fragmentMain', targets: [{ format: ctxFormat }] },
    primitive: { topology: 'triangle-list' },
  });
  const bgl = pipe.getBindGroupLayout(0);
  const ub = device.createBuffer({
    size: fields.length * 4,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });

  function makeSourceTexture(w, h) {
    const px = new Uint8Array(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        // 左半平缓渐变（触发 deband 全链），右半高频纹理（触发早退）
        const v = x < w * 0.5 ? x / w : ((x * 7 + y * 13) % 64) / 64;
        px[i] = px[i + 1] = px[i + 2] = Math.round(v * 255);
        px[i + 3] = 255;
      }
    }
    const t = device.createTexture({
      size: [w, h, 1], format: 'bgra8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    device.queue.writeTexture({ texture: t }, px,
      { bytesPerRow: w * 4, rowsPerImage: h }, { width: w, height: h });
    return t;
  }

  function defaults(w, h) {
    const u = new Float32Array(fields.length);
    const set = (k, v) => { u[U[k]] = v; };
    set('exposureMultiplier', 1); set('saturation', 1);
    set('peakBrightness', 10); set('brightnessThreshold', 0.93);
    set('maxBoost', 2); set('shadowThreshold', 0.2); set('shadowCrush', 0.3);
    set('skipSaturation', 0); set('skipBoost', 0); set('skipShadow', 0);
    set('useBT2446a', 1); set('useLUT', 1);
    set('debandThreshold', 0.012); set('debandEnabled', 0);
    set('sharpenEnabled', 0); set('sharpenStrength', 0.5);
    set('outputIsHDR', 0); set('inputTransfer', 0); set('inputBT2020', 0);
    set('hdrSourceMode', 0); set('outputGain', 1);
    set('dualLayerCount', 2); set('dualLayerEnabled', 0);
    set('dualLayerSplit', 0.5); set('dualLayerSoft', 0.15);
    set('dualLayerMode', 1); set('dualLayerRadius', 12); set('dualLayerDetail', 1.1);
    set('highlightCeiling', 4); set('refWhiteNits', 100); set('displayPeakNits', 400);
    set('canvasWidth', w); set('canvasHeight', h);
    set('texelWidth', 1 / w); set('texelHeight', 1 / h);
    set('sourceTexelWidth', 1 / w); set('sourceTexelHeight', 1 / h);
    set('uvScaleX', 1); set('uvScaleY', 1);
    set('uvOffsetX', 0); set('uvOffsetY', 0);
    set('frameSeed', 1); set('outputLinear', 0);
    return u;
  }

  // 输出纹理按分辨率建一次复用 —— 每帧 createTexture 会引入分配抖动，
  // 污染测量（这正是真实渲染器的做法：画布固定尺寸）。
  function makeOutputTexture(w, h) {
    return device.createTexture({
      size: [w, h, 1], format: ctxFormat,
      usage: GPUTextureUsage.RENDER_ATTACHMENT,
    });
  }

  const bindGroupOf = (srcTex, outTex) => device.createBindGroup({
    layout: bgl,
    entries: [
      { binding: 0, resource: srcTex.createView() },
      { binding: 1, resource: sampler },
      { binding: 2, resource: ub },
      { binding: 3, resource: lutTex.createView() },
      { binding: 4, resource: sampler },
    ],
  });

  function renderOnce(bg, outTex, u) {
    const enc = device.createCommandEncoder();
    const pass = enc.beginRenderPass({
      colorAttachments: [{
        view: outTex.createView(),
        loadOp: 'clear', storeOp: 'store',
        clearValue: { r: 0, g: 0, b: 0, a: 0 },
      }],
    });
    pass.setPipeline(pipe);
    pass.setBindGroup(0, bg);
    pass.draw(3);
    pass.end();
    device.queue.writeBuffer(ub, 0, u);
    device.queue.submit([enc.finish()]);
  }

  function stats(ts) {
    const s = Float64Array.from(ts).sort();
    const q = (p) => s[Math.min(s.length - 1, Math.floor(s.length * p))];
    return {
      median: q(0.5), p90: q(0.9), min: s[0], max: s[s.length - 1],
      fps: 1000 / q(0.5),
    };
  }

  const report = { resolutions: [], submitOnlyMs: null };
  for (const res of resolutions) {
    const [baseW, baseH] = res.split('x').map(Number);
    const srcTex = makeSourceTexture(baseW, baseH);
    const outTexCache = new Map();
    const resReport = { w: baseW, h: baseH, configs: [] };
    for (const cfg of configs) {
      // renderScale 0.85：画布缩到 85%，源仍是全尺寸 —— sourceTexel 与
      // uvScale 必须分开给，否则 sampleScaleRatio 会算成 1:1，测不出缩放路径。
      const w = cfg.scale085 ? Math.round(baseW * 0.85) : baseW;
      const h = cfg.scale085 ? Math.round(baseH * 0.85) : baseH;
      const u = defaults(w, h);
      if (cfg.scale085) {
        u[U.sourceTexelWidth] = 1 / baseW;
        u[U.sourceTexelHeight] = 1 / baseH;
        u[U.uvScaleX] = w / baseW;
        u[U.uvScaleY] = h / baseH;
      }
      u[U.debandEnabled] = cfg.deband ? 1 : 0;
      u[U.sharpenEnabled] = cfg.cas ? 1 : 0;
      u[U.dualLayerEnabled] = cfg.dual ? 1 : 0;
      u[U.dualLayerCount] = cfg.layers || 2;
      if (cfg.hdr) {
        u[U.inputTransfer] = 1; u[U.inputBT2020] = 1; u[U.hdrSourceMode] = 1;
      }
      let outTex = outTexCache.get(w + 'x' + h);
      if (!outTex) { outTex = makeOutputTexture(w, h); outTexCache.set(w + 'x' + h, outTex); }
      const bg = bindGroupOf(srcTex, outTex);
      // warmup：着色器编译与首次提交的成本不落进测量窗口
      for (let i = 0; i < 20; i++) renderOnce(bg, outTex, u);
      await device.queue.onSubmittedWorkDone();
      // 批量提交：submit→done 每帧一次的 CPU↔GPU 往返延迟（~2.5ms）会淹没
      // GPU 真实耗时（实测各配置差值 <0.1ms 时全被它吃掉）。每批 20 帧只付一次
      // 往返，摊到 0.1ms/帧以内 —— 8 批 × 20 帧 = 160 帧。
      const ts = [];
      for (let b = 0; b < 8; b++) {
        const t0 = performance.now();
        for (let i = 0; i < 20; i++) renderOnce(bg, outTex, u);
        await device.queue.onSubmittedWorkDone();
        ts.push((performance.now() - t0) / 20);
      }
      resReport.configs.push({ id: cfg.id, label: cfg.label, samples: cfg.samples, ...stats(ts) });
    }
    report.resolutions.push(resReport);
  }

  // CPU 提交开销：只测 queue.submit 的墙钟（不含 GPU 完成等待）。
  // 用小画布隔离 GPU 侧成本 —— 提交路径的开销与分辨率无关。
  const smallSrc = makeSourceTexture(64, 64);
  const smallOut = makeOutputTexture(64, 64);
  const smallBg = bindGroupOf(smallSrc, smallOut);
  const u0 = defaults(64, 64);
  let t0 = performance.now();
  for (let i = 0; i < 100; i++) renderOnce(smallBg, smallOut, u0);
  report.submitOnlyMs = (performance.now() - t0) / 100;
  return report;
}

window.__run = __run;
`;

function fmt(n, digits = 2) {
  return Number(n).toFixed(digits);
}

function formatReport(report) {
  const lines = [];
  lines.push('# 每帧 GPU 耗时采集报告');
  lines.push('');
  lines.push('口径：批量提交（8 批×20 帧摊薄往返延迟），每配置 160 帧取中位数；');
  lines.push('绝对数受频率/温度影响（波动 >10%），**配置间差值**才是结论依据。');
  lines.push('源纹理左半渐变（deband 全链）右半高频（早退），耗时以渐变区主导。');
  lines.push('');
  for (const res of report.resolutions) {
    lines.push('## ' + res.w + '×' + res.h);
    lines.push('');
    lines.push('| 配置 | 中位 ms | P90 ms | min | max | fps | 采样/px(flat/tex) | 相对基线 |');
    lines.push('|------|--------|--------|-----|-----|-----|------------------|---------|');
    const base = res.configs[0];
    for (const c of res.configs) {
      const rel = c.id === 'baseline' ? '—' : ((c.median - base.median) / base.median * 100).toFixed(1) + '%';
      lines.push(
        '| ' + c.label + ' | ' + fmt(c.median) + ' | ' + fmt(c.p90) + ' | ' + fmt(c.min, 1) + ' | ' +
        fmt(c.max, 1) + ' | ' + fmt(c.fps, 0) + ' | ' + c.samples.flat + '/' + c.samples.tex + ' | ' + rel + ' |'
      );
    }
    lines.push('');

    // 退让阶梯：相对全开默认档（SDR=dual2，HDR=hdr）的节省量与画质代价注释
    const full = res.configs.find((c) => c.id === 'dual2') || res.configs.find((c) => c.id === 'hdr');
    if (full) {
      const COST = {
        ladderCasOff: '锐化丢失，线条糊化',
        ladderDebandOff: '色带复发（低码率源明显）',
        ladderDualOff: '局部对比/立体感丢失',
        ladderLayers1: '高频细节层丢失（画面变「平」）',
        ladderLayers3: '（对照）多一档高频',
        ladderScale085: '画布 3264×1836，轻微软边缘',
        hdrCasOff: '锐化丢失，线条糊化',
        hdrDebandOff: '色带复发（低码率源明显）',
      };
      const ladder = res.configs.filter((c) => c.id.startsWith('ladder'));
      if (ladder.length) {
        lines.push('### 退让阶梯（基准 = ' + full.label + ' ' + fmt(full.median) + 'ms）');
        lines.push('');
        lines.push('| 退让项 | 中位 ms | 省 ms | 省 % | 画质代价 |');
        lines.push('|--------|--------|-------|------|----------|');
        for (const c of ladder) {
          const saved = full.median - c.median;
          lines.push(
            '| ' + c.label.replace(/^退让：/, '') + ' | ' + fmt(c.median) + ' | ' +
            fmt(saved, 2) + ' | ' + (saved / full.median * 100).toFixed(1) + '% | ' +
            (COST[c.id] || '') + ' |'
          );
        }
        lines.push('');
      }
      const hdrLadder = res.configs.filter((c) => c.id === 'hdrCasOff' || c.id === 'hdrDebandOff');
      const hdrFull = res.configs.find((c) => c.id === 'hdr');
      if (hdrFull && hdrLadder.length) {
        lines.push('### HDR 分支退让（基准 = ' + hdrFull.label + ' ' + fmt(hdrFull.median) + 'ms）');
        lines.push('');
        lines.push('| 退让项 | 中位 ms | 省 ms | 省 % | 画质代价 |');
        lines.push('|--------|--------|-------|------|----------|');
        for (const c of hdrLadder) {
          const saved = hdrFull.median - c.median;
          lines.push(
            '| ' + c.label.replace(/^HDR 退让：/, '') + ' | ' + fmt(c.median) + ' | ' +
            fmt(saved, 2) + ' | ' + (saved / hdrFull.median * 100).toFixed(1) + '% | ' +
            (COST[c.id] || '') + ' |'
          );
        }
        lines.push('');
      }
    }
  }
  lines.push('CPU 提交开销（submit-only，不含 GPU 等待）：' + fmt(report.submitOnlyMs, 3) + ' ms/帧');
  lines.push('');
  return lines.join('\n');
}

async function main() {
  const args = parseArgs();
  const { shader, fields, lut } = extractShader();
  const html = '<!DOCTYPE html><html><head><meta charset="utf-8"></head><body><script>' +
    'window.__extract = ' + JSON.stringify({ shader, fields }) + ';' +
    "window.__lutB64 = '" + Buffer.from(lut).toString('base64') + "';" +
    '\n' + PAGE_RUNNER + '</script></body></html>';

  const report = await runInChrome(html,
    'window.__run(window.__extract, window.__lutB64, ' +
    JSON.stringify(args.res) + ', ' + JSON.stringify(CONFIGS) + ')');
  const text = formatReport(report);
  console.log(text);
  if (args.outFile) {
    fs.writeFileSync(args.outFile, text, 'utf8');
    console.log('报告已写入 ' + args.outFile);
  } else {
    const p = path.join(ROOT, 'tools', 'perf-frames-last.json');
    fs.writeFileSync(p, JSON.stringify(report, null, 2), 'utf8');
    console.log('原始数据已写入 ' + p);
  }
}

main().catch((e) => { console.error('perf-frames 失败:', e.message); process.exit(1); });
