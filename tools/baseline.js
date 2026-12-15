#!/usr/bin/env node
/**
 * 画质基线：把一组固定场景渲染成图 + 数值指纹，作为后续任何改动的比对面。
 *
 * 为什么需要它：画质链路上叠了四层（deband / CAS / 主 base / 1px 探针），
 * 频段互相咬，改一个常数经常悄悄碰坏另一个。没有基线时只能靠肉眼「感觉」，
 * 而肉眼分不出 2% 的差异 —— 于是一个改动是「变好了」还是「碰坏了别处」永远说不清。
 *
 * 两种用法：
 *   node tools/baseline.js --tag 1.3.22          抓一份基线（出图 + 指纹 + 指针）
 *   node tools/baseline.js --check               与 current.json 指向的基线比对
 *   node tools/baseline.js --check --tag 1.3.21  指定要比的基线
 *   node tools/baseline.js --list                列出场景与档位
 *
 * 产物：
 *   tools/baseline/<tag>/<档位>__<场景>.png     8bit，用来看
 *   tools/baseline/<tag>/<档位>__<场景>.raw16   16bit 定点（×4096），用来比
 *   tools/baseline/<tag>/manifest.json          版本 + 着色器指纹 + 每图统计
 *
 * 为什么另存 raw16 而不是从 PNG 反解：PNG 只有 8bit，HDR 画布档位里 >1.0 的
 * 过冲会被截平，正好是我们要量的那一段。定点 1/4096 比 8bit 细 16 倍，
 * 又比 f32 省一半体积。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { ROOT, extractShader, runInChrome } = require('./lib/gpu-harness');
const { encodePNG } = require('./lib/png');
const { GPU_PAGE_HELPERS } = require('./lib/gpu-page');

const OUT_ROOT = path.join(__dirname, 'baseline');
const Q = 4096;

// ---------------- 场景 / 档位（node 侧定义，源码注入页面执行） ----------------
// 场景是**函数源码字符串**：这段代码最终跑在页面里，node 侧从不执行它，
// 所以写成字符串而不是真的函数（写成函数会让 eslint 报 g / make 未定义）。
// 参数顺序 (x, y, W, H)，W/H 由场景自己声明 —— 扫频要 96 宽才测得到 T=48。
const SCENES = [
  // 六个历史场景各打一个点：
  //   gray-steps   16 级灰阶 —— LUT/软膝/单调性，越界一眼看出
  //   shadow-ramp  0..48 暗部渐变 —— M2 幂采样 LUT 的量化误差全在这里
  //   micro-3px    3px 正弦 —— 1.3.21 固定 1px 探针的作用面
  //   mid-8px      8px 正弦 —— 2 层 0.5r 中频探针的作用面
  //   hud-edge     40/220 硬边 —— detail 的暗带/虚影，最容易被看出「不干净」
  //   sat-bands    六档饱和色 —— OKLab 饱和度与端点钳位
  { id: 'gray-steps', w: 48, h: 48, src: 'function (x, y, W) { return g(Math.round(Math.floor(x / (W / 16)) * 255 / 15)); }' },
  { id: 'shadow-ramp', w: 48, h: 48, src: 'function (x, y, W) { return g(48 * x / (W - 1)); }' },
  { id: 'micro-3px', w: 48, h: 48, src: 'function (x) { return g(128 + 12 * Math.sin(2 * Math.PI * x / 3)); }' },
  { id: 'mid-8px', w: 48, h: 48, src: 'function (x) { return g(150 + 25 * Math.sin(2 * Math.PI * x / 8)); }' },
  { id: 'hud-edge', w: 48, h: 48, src: 'function (x, y, W) { return g(x < W / 2 ? 40 : 220); }' },
  { id: 'sat-bands', w: 48, h: 48, src: 'function (x, y, W) { var C = [[255, 0, 0], [255, 128, 0], [255, 255, 0], [0, 255, 0], [0, 128, 255], [255, 0, 255]]; return C[Math.min(5, Math.floor(x / (W / 6)))]; }' },
  // 1.3.29：暗部大范围渐变（20 码值跨 96px）。8bit 量化在这里必然产生台阶，
  //   是 deband 唯一能测出来的形态 —— 前六个场景的色阶/色带都太平或太陡，
  //   detailMask 不是恒 1 就是恒 0，deband 开着等于没测（实测 5/6 逐位相同）。
  { id: 'band-20', w: 96, h: 48, src: 'function (x, y, W) { return g(20 * x / (W - 1)); }' },
  // 1.3.30：细线 HUD 形态。hud-edge 是单根 40/220 大面积台阶，真实 HUD 是
  //   1~2px 细线、8~140 码值差 —— 前者 detail 的环采样几乎全跨边，后者环里
  //   只有一两根线，是对「细线频段」完全不同的考验。
  //   三种形态竖向分带，`--check` 报的位置坐标能直接反推是哪一带变了：
  //     y 0..15   血条上下沿（2px 亮线 · 200，两组间距 13）
  //     y 16..31  小字块（1px 竖笔 · 150，间隔 4px、高 3px）
  //     y 33..45  对比度阶梯（1px 水平线，差 32/24/16/8 码值，间隔 4px）
  //   为什么带 C 是阶梯而不是单一对比度：applyDetailLayer 的 softClip=0.12 会
  //   把 |d|>0.12（≈30 码值）的差分 tanh 饱和掉 —— 实测把 layer3Gain 从 0.35
  //   降到 0，带 A（差 140）的差异是**逐位 0**，带 C（差 24）才有 1152 个通道
  //   超阈。强边过冲在数学上被软限幅挡住了，真正会过冲的是低对比细线，所以
  //   阶梯要一直降到 8 码值，才能看出「再往下降到哪一档就没反应了」。
  //   为什么是 2px 不是 1px：1px 在 4:2:0 后边缘本就不可还原，容易把采样极限
  //   误判成算法缺陷。1px 的极端情形交给 NOISE_SCENES 的 noise-hud。
  {
    id: 'hud-fine', w: 96, h: 48,
    src: 'function (x, y) { var v = 60;'
      + ' if (y < 16) { if (y === 3 || y === 4 || y === 12 || y === 13) v = 200; }'
      + ' else if (y < 32) { var yy = y - 20; if (yy >= 0 && yy < 3 && x % 4 === 0) v = 150; }'
      + ' else { var k = Math.floor((y - 33) / 4);'
      + '   if (y >= 33 && (y - 33) % 4 === 0) v = 60 + [32, 24, 16, 8][k]; }'
      + ' return g(v); }',
  },
];

const BASE = {
  exposureMultiplier: 1, saturation: 1, peakBrightness: 1.4,
  useBT2446a: 1, useLUT: 1,
  debandEnabled: 1, sharpenEnabled: 1, debandThreshold: 0.02, sharpenStrength: 0.6,
  outputIsHDR: 0, outputGain: 1, outputLinear: 0, highlightCeiling: 1.2,
  canvasWidth: 48, canvasHeight: 48, texelWidth: 1 / 48, texelHeight: 1 / 48,
  sourceTexelWidth: 1 / 48, sourceTexelHeight: 1 / 48,
  uvScaleX: 1, uvScaleY: 1, uvOffsetX: 0, uvOffsetY: 0,
  dualLayerMode: 1, dualLayerRadius: 12, dualLayerDetail: 1.0,
  dualLayerSplit: 0.5, dualLayerSoft: 0.15, dualLayerCount: 2, dualLayerEnabled: 1,
  hdrSourceMode: 0, inputTransfer: 0, inputBT2020: 0,
  refWhiteNits: 220, displayPeakNits: 1000, frameSeed: 0,
};

// 噪声预算判据：ratio 用 off 作分母（历史 ÷d0 的数字偏高，不可混）。
// 每个场景有自己的 {rms, grad} 预算，不能用全局 >2 代替 —— 那会让这条护栏形同虚设。
function exceedsNoiseBudget(rmsRatio, gradRatio, budget) {
  const b = budget || { rms: 2, grad: 2 };
  return (rmsRatio != null && rmsRatio > b.rms) ||
         (gradRatio != null && gradRatio > b.grad);
}

// 四个档位覆盖 B 组改动的全部作用面：
//   sdr-2l / sdr-4l       SDR 源主路径，1.3.21 的探针与 M1/M2 全在这
//   hdrsrc-sdr            HDR 源 + SDR 画布 —— B-1 改的就是这里的软肩
//   hdrsrc-hdr            HDR 源 + HDR 画布 —— B-2 的峰值限幅，唯一有 >1.0 的档
const PROFILES = [
  { id: 'sdr-2l', u: {} },
  { id: 'sdr-4l', u: { dualLayerCount: 4 } },

  { id: 'hdrsrc-sdr', u: { hdrSourceMode: 1, inputTransfer: 1, dualLayerEnabled: 0, debandEnabled: 0, sharpenEnabled: 0 } },
  { id: 'hdrsrc-hdr', u: { hdrSourceMode: 1, inputTransfer: 1, outputIsHDR: 1, dualLayerEnabled: 0, debandEnabled: 0, sharpenEnabled: 0 } },
  // 1.3.29：HDR 源开始执行 deband / CAS，这两档专门测「是否真的生效」。
  //   原 4 档把两个开关显式关掉，等于 P1 之前 HDR 路径没有验证网。
  { id: 'hdrsrc-sdr-db', u: { hdrSourceMode: 1, inputTransfer: 1, dualLayerEnabled: 0, debandEnabled: 1, sharpenEnabled: 0 } },

  { id: 'hdrsrc-hdr-cas', u: { hdrSourceMode: 1, inputTransfer: 1, outputIsHDR: 1, dualLayerEnabled: 0, debandEnabled: 0, sharpenEnabled: 1 } },
];

// ---------------- 页面 ----------------
/** 把着色器 + 场景源码 + 档位拼成一个自包含页面，返回 HTML 字符串。 */
function pageSource(spec) {
  // metric / ghost 只服务 --temporal：漏传会让页面退回 RMS 分支并访问
  // 不存在的 roi（实测报「Cannot read properties of null」）。
  const sceneMeta = spec.scenes.map((s) => ({
    id: s.id, w: s.w, h: s.h,
    roi: s.roi || null, metric: s.metric || null, ghost: s.ghost || null,
  }));
  const sceneFns = spec.scenes.map((s) => '(' + s.src + ')').join(',\n');
  return `<!DOCTYPE html><html><body><pre id="out">pending</pre><script type="module">
const shader = ${JSON.stringify(spec.shader)};
const FIELDS = ${JSON.stringify(spec.fields)};
const LUT = new Uint16Array(${JSON.stringify(Array.from(spec.lut))});
const U = Object.fromEntries(FIELDS.map((n, i) => [n, i]));
const SCENES = ${JSON.stringify(sceneMeta)};
const SCENE_FN = [
${sceneFns}
];
const PROFILES = ${JSON.stringify(spec.profiles)};
const BASE = ${JSON.stringify(spec.base)};
const BAND = ${JSON.stringify(spec.band || null)};
const NOISE = ${JSON.stringify(spec.noise || null)};
const TEMPORAL = ${JSON.stringify(spec.temporal || null)};

/** 去均值 RMS：衡量「颗粒有多重」，对波形形状不敏感。 */
function regionRms(rgb, w, x0, x1, y0, y1) {
  let sum = 0, n = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) { sum += rgb[(y * w + x) * 3]; n++; }
  }
  const mean = sum / n;
  let ss = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) { const d = rgb[(y * w + x) * 3] - mean; ss += d * d; }
  }
  return Math.sqrt(ss / n);
}

/** 相邻像素的最大跳变：块边界与振铃在这一项上最敏感。 */
function regionMaxGrad(rgb, w, x0, x1, y0, y1) {
  let m = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1 - 1; x++) {
      const d = Math.abs(rgb[(y * w + x + 1) * 3] - rgb[(y * w + x) * 3]);
      if (d > m) m = d;
    }
  }
  return m;
}

/**
 * 扫频模式：在页面内直接算，只把 13×8 组数带回去。
 * 为什么不在 Node 侧算：整图 base64 后经 CDP 返回，8 张 96×624 就是 8MB 字符串，
 * 实测会让 Runtime.evaluate 挂死（单半径 4 档 3 秒，双半径 8 档直接不返回）。
 *
 * 同时返回两个量，因为它们回答不同的问题：
 *   基波幅度 —— 某个周期还在不在，但会漏掉「波形被畸变成别的形状」的情况
 *   去均值 RMS —— 总起伏还在不在，对形状不敏感
 * 两者不一致就说明波形变形成非正弦（谐波/反相），那和「纹理被抹掉」是两种病。
 */
function lockStats(rgb, w, y0, y1, T) {
  const periods = Math.max(1, Math.floor(64 / T));
  const span = Math.min(w - 32, periods * T);
  const x0 = Math.round((w - span) / 2);
  let re = 0, im = 0, sum = 0, sum2 = 0, n = 0;
  for (let y = y0; y < y1; y++) {
    for (let i = 0; i < span; i++) {
      const v = rgb[(y * w + x0 + i) * 3];
      const a = (2 * Math.PI * i) / T;
      re += v * Math.cos(a);
      im += v * Math.sin(a);
      sum += v;
      sum2 += v * v;
      n++;
    }
  }
  const mean = sum / n;
  return [(2 / n) * Math.hypot(re, im), Math.sqrt(Math.max(sum2 / n - mean * mean, 0))];
}

function clamp8(v) { v = Math.round(v); return v < 0 ? 0 : (v > 255 ? 255 : v); }
function g(v) { return [v, v, v]; }
// frame 只服务时域实验（--temporal）：场景用第 5 个参数拿到帧号，
// 造帧间随机噪声或平移物体。现有场景都只用到 (x, y, W)，传 0 时行为不变。
function make(fn, w, h, frame) {
  const a = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const c = fn(x, y, w, h, frame || 0);
      const i = (y * w + x) * 4;
      a[i] = clamp8(c[0]); a[i + 1] = clamp8(c[1]); a[i + 2] = clamp8(c[2]); a[i + 3] = 255;
    }
  }
  return a;
}

function b64f32(arr) {
  const u8 = new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
  let s = '';
  const CH = 0x8000;
  for (let i = 0; i < u8.length; i += CH) {
    s += String.fromCharCode.apply(null, u8.subarray(i, Math.min(i + CH, u8.length)));
  }
  return btoa(s);
}

${GPU_PAGE_HELPERS}

window.__render = async function () {
  try {
    if (!navigator.gpu) throw new Error('navigator.gpu 不存在');
    const device = await gpuBoot();
    const gpuErrors = [];
    device.addEventListener('uncapturederror', (e) => gpuErrors.push(e.error.message));

    const bgl = makeSdrLayout(device);
    const layout = device.createPipelineLayout({ bindGroupLayouts: [bgl] });

    device.pushErrorScope('validation');
    const pipe = makeSdrPipeline(device, layout, shader, 'baseline', 'rgba16float');
    const perr = await device.popErrorScope();
    if (perr) throw new Error('pipeline 创建失败: ' + perr.message);

    const lutTex = makeLut(device, LUT);
    const sampler = makeSampler(device);
    const ub = device.createBuffer({ size: FIELDS.length * 4, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    const u = new Float32Array(FIELDS.length);

    // 每个尺寸一套纹理与读回缓冲：历史场景 48×48，扫频 96×48。
    // copyTextureToBuffer 的 bytesPerRow 必须是 256 的倍数，所以向上取整。
    const resCache = new Map();
    function resFor(w, h) {
      const key = w + 'x' + h;
      if (resCache.has(key)) return resCache.get(key);
      const srcTex = device.createTexture({
        size: [w, h, 1], format: 'rgba8unorm',
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      });
      const outTex = device.createTexture({
        size: [w, h, 1], format: 'rgba16float',
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
      });
      // 输出是 rgba16float（每像素 8 字节），行字节数必须是 256 的倍数。
      const rowBytes = Math.ceil((w * 8) / 256) * 256;
      const readBuf = device.createBuffer({
        size: rowBytes * h, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
      });
      const bg = device.createBindGroup({ layout: bgl, entries: [
        { binding: 0, resource: srcTex.createView() },
        { binding: 1, resource: sampler },
        { binding: 2, resource: { buffer: ub } },
        { binding: 3, resource: lutTex.createView() },
        { binding: 4, resource: sampler },
        { binding: 5, resource: lutTex.createView() },
      ] });
      const r = { srcTex, outTex, rowBytes, readBuf, bg };
      resCache.set(key, r);
      return r;
    }

    async function render(over, pixels, w, h) {
      const res = resFor(w, h);
      // 画布/纹素尺寸必须跟着场景走，否则 detail 的半径会按错的像素尺度换算。
      const cfg = Object.assign({}, BASE, over, {
        canvasWidth: w, canvasHeight: h,
        texelWidth: 1 / w, texelHeight: 1 / h,
        sourceTexelWidth: 1 / w, sourceTexelHeight: 1 / h,
      });
      for (const k of Object.keys(cfg)) {
        if (U[k] !== undefined) u[U[k]] = cfg[k];
      }
      device.queue.writeTexture({ texture: res.srcTex }, pixels,
        { bytesPerRow: w * 4, rowsPerImage: h }, { width: w, height: h });
      device.queue.writeBuffer(ub, 0, u);

      const enc = device.createCommandEncoder();
      const pass = enc.beginRenderPass({ colorAttachments: [{
        view: res.outTex.createView(), loadOp: 'clear', storeOp: 'store',
        clearValue: { r: 0, g: 0, b: 0, a: 0 },
      }] });
      pass.setPipeline(pipe);
      pass.setBindGroup(0, res.bg);
      pass.draw(3);
      pass.end();
      enc.copyTextureToBuffer({ texture: res.outTex }, { buffer: res.readBuf, bytesPerRow: res.rowBytes },
        { width: w, height: h, depthOrArrayLayers: 1 });
      device.queue.submit([enc.finish()]);
      await res.readBuf.mapAsync(GPUMapMode.READ);
      const u16 = new Uint16Array(res.readBuf.getMappedRange().slice(0, res.rowBytes * h));
      res.readBuf.unmap();
      const stride = res.rowBytes / 2;
      const rgb = new Float32Array(w * h * 3);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const j = y * stride + x * 4;
          const k = (y * w + x) * 3;
          rgb[k] = half(u16[j]); rgb[k + 1] = half(u16[j + 1]); rgb[k + 2] = half(u16[j + 2]);
        }
      }
      return rgb;
    }

    const out = [];
    for (const p of PROFILES) {
      for (let i = 0; i < SCENES.length; i++) {
        const s = SCENES[i];
        if (TEMPORAL) {
          // 时域实验：同一场景渲染 N 帧（帧号进场景函数），再在页面里做递归平均。
          // 为什么全在页面内算：整图经 CDP 回传会挂死（8MB 字符串），
          // 而这里要 16 帧 × 多个 alpha，回传量会翻几十倍。
          const frames = [];
          for (let f = 0; f < TEMPORAL.frames; f++) {
            frames.push(await render(p.u, make(SCENE_FN[i], s.w, s.h, f), s.w, s.h));
          }
          for (const t of TEMPORAL.variants) {
            const acc = Float32Array.from(frames[0]);
            for (let f = 1; f < frames.length; f++) {
              const cur = frames[f];
              if (t.clamp) {
                // 3×3 邻域 min/max 裁掉 history —— TAA 的 neighborhood clipping。
                // 没有运动矢量时这是唯一能压拖影的手段：运动物体同一位置的历史
                // 来自背景，裁回当前帧邻域范围后就不会被带到前面去。
                for (let y = 0; y < s.h; y++) {
                  for (let x = 0; x < s.w; x++) {
                    let lo = Infinity, hi = -Infinity;
                    for (let dy = -1; dy <= 1; dy++) {
                      const yy = Math.min(s.h - 1, Math.max(0, y + dy));
                      for (let dx = -1; dx <= 1; dx++) {
                        const xx = Math.min(s.w - 1, Math.max(0, x + dx));
                        const v = cur[(yy * s.w + xx) * 3];
                        if (v < lo) lo = v;
                        if (v > hi) hi = v;
                      }
                    }
                    const k = (y * s.w + x) * 3;
                    for (let c = 0; c < 3; c++) {
                      const h = Math.min(hi, Math.max(lo, acc[k + c]));
                      acc[k + c] = h * (1 - t.alpha) + cur[k + c] * t.alpha;
                    }
                  }
                }
              } else {
                const k = 1 - t.alpha;
                for (let j = 0; j < acc.length; j++) acc[j] = acc[j] * k + cur[j] * t.alpha;
              }
            }
            const item = { name: p.id + '__' + s.id, variant: t.id, alpha: t.alpha };
            if (s.metric === 'ghost') {
              // 尾迹 = 运动线身后一段的平均亮度（减去底色）；本体亮度看有没有变淡。
              // acc 是归一化值（0..1），必须 ×255 才能和码值底色相减 ——
              // 直接减 floor 会得到 -59.7 这种明显错误的数。
              const g0 = s.ghost;
              let tail = 0, n = 0;
              for (let y = g0.y0; y < g0.y1; y++) {
                for (let x = g0.cx - g0.len; x <= g0.cx - 2; x++) { tail += acc[(y * s.w + x) * 3]; n++; }
              }
              item.tail = +((tail / n) * 255 - g0.floor).toFixed(2);
              item.body = +(acc[(g0.y0 * s.w + g0.cx) * 3] * 255).toFixed(1);
            } else {
              item.rms = regionRms(acc, s.w, s.roi[0], s.roi[1], s.roi[2], s.roi[3]);
              item.maxGrad = regionMaxGrad(acc, s.w, s.roi[0], s.roi[1], s.roi[2], s.roi[3]);
            }
            out.push(item);
          }
          continue;
        }
        const rgb = await render(p.u, make(SCENE_FN[i], s.w, s.h), s.w, s.h);
        if (NOISE) {
          const roi = s.roi || [16, 80, 16, 80];
          out.push({
            name: p.id + '__' + s.id,
            rms: regionRms(rgb, s.w, roi[0], roi[1], roi[2], roi[3]),
            maxGrad: regionMaxGrad(rgb, s.w, roi[0], roi[1], roi[2], roi[3]),
          });
        } else if (BAND) {
          const st = BAND.ts.map((T, b) => lockStats(rgb, s.w, b * BAND.h + 16, b * BAND.h + 32, T));
          const item = { name: p.id + '__' + s.id, amps: st.map((x) => x[0]), rmss: st.map((x) => x[1]) };
          if (BAND.dump && BAND.dump.profiles.indexOf(p.id) >= 0) {
            const y = BAND.dump.band * BAND.h + 24;
            item.row = Array.from({ length: s.w }, (_, x) => rgb[(y * s.w + x) * 3]);
          }
          out.push(item);
        } else {
          out.push({ name: p.id + '__' + s.id, w: s.w, h: s.h, data: b64f32(rgb) });
        }
      }
    }
    if (gpuErrors.length) throw new Error('GPU 报错: ' + gpuErrors[0]);
    return { files: out, scenes: SCENES.map((s) => s.id), profiles: PROFILES.map((p) => p.id) };
  } catch (e) {
    return { error: e && e.stack ? e.stack : String(e) };
  }
};
</script></body></html>`;
}

// ---------------- 定点 / PNG 转换 ----------------
function decodeF32(b64) {
  const buf = Buffer.from(b64, 'base64');
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const n = buf.byteLength / 4;
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = dv.getFloat32(i * 4, true);
  return out;
}

/**
 * f32 → 16bit 定点。返回 Uint16Array（按元素访问）；
 * 落盘时再套 Buffer.from(x.buffer)。
 * 注意：这里绝不能直接返回 Buffer —— 用 Buffer 下标取到的是字节，
 * 拿 0..255 去比 0..65535 会让「零差异」也报成满屏差异。
 */
function toRaw16(f32) {
  const out = new Uint16Array(f32.length);
  for (let i = 0; i < f32.length; i++) {
    const v = Math.max(0, Math.min(15.999, f32[i]));
    out[i] = Math.round(v * Q);
  }
  return out;
}

function toPNG(w, h, f32) {
  const rgb = Buffer.alloc(w * h * 3);
  for (let i = 0; i < w * h * 3; i++) {
    const v = Math.max(0, Math.min(1, f32[i]));
    rgb[i] = Math.round(v * 255);
  }
  return encodePNG(w, h, rgb);
}

function stats(f32) {
  let mx = -Infinity, sum = 0;
  for (let i = 0; i < f32.length; i++) {
    if (f32[i] > mx) mx = f32[i];
    sum += f32[i];
  }
  return { max: +mx.toFixed(6), mean: +(sum / f32.length).toFixed(6) };
}

// ---------------- 主流程 ----------------
function parseArgs(argv) {
  const a = { check: false, list: false, tag: '', heatmap: false, threshold: 1 / 255, band: false, noise: false, temporal: false, radius: '', curve: '' };
  for (let i = 0; i < argv.length; i++) {
    const s = argv[i];
    if (s === '--check') a.check = true;
    else if (s === '--list') a.list = true;
    else if (s === '--heatmap') a.heatmap = true;
    else if (s === '--band') a.band = true;
    else if (s === '--noise') a.noise = true;
    else if (s === '--temporal') a.temporal = true;
    else if (s === '--radius') a.radius = argv[++i] || '';
    else if (s === '--tag') a.tag = argv[++i] || '';
    else if (s === '--threshold') a.threshold = parseFloat(argv[++i]);
    else if (s === '--curve') a.curve = argv[++i] || '';
  }
  return a;
}

function shaderHash(spec) {
  return crypto.createHash('sha256').update(spec.shader).digest('hex').slice(0, 16);
}

async function renderPage(spec) {
  const res = await runInChrome(pageSource(spec), 'window.__render()', { warmupMs: 2000, timeoutMs: 180000 });
  if (!res) throw new Error('页面没有返回值');
  if (res.error) throw new Error('渲染失败: ' + res.error);
  return res;
}

// ---------------- 扫频（A）：detail 的增量频率响应 ----------------
// 测什么：同一个正弦场景，detail 开 / 关两次渲染，比值就是 detail 对**这个周期**
// 的净增益。关掉 detail 的参照里仍有 tone 曲线、饱和度、deband、CAS，比值把它们
// 一起约掉，剩下的就是 detail 链自己的作用。1.0 = 没有作用。
// T=2 被排除：sin(2πx/2) 在整数像素上恒为 0（奈奎斯特退化），测出来是一条平线。
// 真实视频里也不存在稳定的 1px 交替，2px 周期的内容在 4:2:0 采样后本就无法还原。
const BAND_TS = [3, 4, 5, 6, 8, 10, 12, 14, 16, 20, 24, 32, 48];
const BAND_H = 48;   // 每条带的高度；测量区取带内 16~32 行，距带边界 16 行 > r=12 环的跨度

/**
 * 扫频图：一个画面里按水平带叠 13 种周期。
 * 为什么不用「一个 T 一张图」：112 次渲染要跑十几分钟，而带间距离 48 > r=12 的
 * 采样跨度，中心 16 行不受邻带影响 —— 8 次渲染拿到同一批数据。
 */
function sweepScene() {
  return {
    id: 'sweep',
    w: 96,
    h: BAND_TS.length * BAND_H,
    src: 'function (x, y) { var band = Math.floor(y / ' + BAND_H + '); var T = ' + JSON.stringify(BAND_TS) + '[band];'
      + ' return g(178 + 12 * Math.sin(2 * Math.PI * x / T)); }',
  };
}

function bandSvg(rows, radii, tone) {
  const W = 780, H = 440, L = 64, R = 18, Tp = 62, B = 48;
  const iw = W - L - R, ih = H - Tp - B;
  const ts = BAND_TS;
  const xOf = (t) => L + (Math.log2(t) - Math.log2(3)) / (Math.log2(48) - Math.log2(3)) * iw;
  const yMax = 3.0;          // 实测峰值 2.6，原先的 2.0 会把曲线画到框外
  const yOf = (v) => Tp + ih - Math.min(v, yMax) / yMax * ih;
  const COL = ['#8b949e', '#58a6ff', '#3fb950'];
  let s = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + W + ' ' + H + '" width="' + W + '" height="' + H + '">';
  s += '<rect width="' + W + '" height="' + H + '" fill="#0d1117"/>';

  // 塌陷区：tone < 0.5 的周期，detail 在这里主要在补色调映射压掉的对比度
  const r0 = radii[0];
  for (const t of ts) {
    if (tone[r0][t] != null && tone[r0][t] < 0.5) {
      s += '<rect x="' + (xOf(t) - 7) + '" y="' + Tp + '" width="14" height="' + ih + '" fill="#f85149" opacity="0.10"/>';
    }
  }

  for (let v = 0; v <= yMax; v += 0.5) {
    const w = Math.abs(v - 1) < 1e-9 ? 1.4 : 1;
    s += '<line x1="' + L + '" y1="' + yOf(v) + '" x2="' + (L + iw) + '" y2="' + yOf(v) + '" stroke="' +
      (Math.abs(v - 1) < 1e-9 ? '#f0f6fc' : '#21262d') + '" stroke-width="' + w + '"' +
      (Math.abs(v - 1) < 1e-9 ? ' stroke-dasharray="3 4" opacity=".45"' : '') + '/>';
    s += '<text x="' + (L - 8) + '" y="' + (yOf(v) + 4) + '" fill="#8b949e" font-size="11" text-anchor="end" font-family="monospace">' + v.toFixed(2) + '</text>';
  }
  s += '<text x="' + (L + iw - 4) + '" y="' + (yOf(1) - 5) + '" fill="#8b949e" font-size="10" text-anchor="end" font-family="monospace">1.00 = 滑块无效</text>';

  s += '<line x1="' + xOf(r0) + '" y1="' + Tp + '" x2="' + xOf(r0) + '" y2="' + (Tp + ih) + '" stroke="#f85149" stroke-dasharray="4 3" opacity=".5"/>';
  s += '<text x="' + (xOf(r0) + 5) + '" y="' + (Tp + ih - 6) + '" fill="#f85149" font-size="10" font-family="monospace" opacity=".8">T=r</text>';

  for (const t of ts) {
    s += '<text x="' + xOf(t) + '" y="' + (Tp + ih + 16) + '" fill="#8b949e" font-size="10" text-anchor="middle" font-family="monospace">' + t + '</text>';
  }
  s += '<text x="' + (L + iw / 2) + '" y="' + (H - 10) + '" fill="#8b949e" font-size="11" text-anchor="middle">周期 T（源像素，对数轴）</text>';
  s += '<text x="14" y="' + (Tp + ih / 2) + '" fill="#8b949e" font-size="11" transform="rotate(-90 14 ' + (Tp + ih / 2) + ')" text-anchor="middle">detail 滑块 0.5→1.0 的幅度比</text>';

  const names = ['2 层', '3 层', '4 层'];
  radii.forEach((r, ri) => {
    for (let li = 0; li < 3; li++) {
      const pts = ts.map((t) => {
        const v = rows[r][t][li];
        return v == null ? null : xOf(t).toFixed(1) + ',' + yOf(v).toFixed(1);
      }).filter(Boolean).join(' ');
      s += '<polyline points="' + pts + '" fill="none" stroke="' + COL[li] + '" stroke-width="' + (ri === 0 ? 2 : 1.1) + '" opacity="' + (ri === 0 ? 1 : 0.4) + '" stroke-linejoin="round"/>';
    }
  });

  // 图例放在顶部留白里，横排两行，避开曲线
  let lx = L;
  for (let li = 0; li < 3; li++) {
    s += '<rect x="' + lx + '" y="16" width="16" height="3" fill="' + COL[li] + '"/>';
    s += '<text x="' + (lx + 22) + '" y="21" fill="#c9d1d9" font-size="11.5" font-family="monospace">' + names[li] + '</text>';
    lx += 78;
  }
  lx = L;
  for (let ri = 0; ri < radii.length; ri++) {
    s += '<rect x="' + lx + '" y="36" width="16" height="3" fill="#c9d1d9" opacity="' + (ri === 0 ? 1 : 0.4) + '"/>';
    s += '<text x="' + (lx + 22) + '" y="41" fill="#8b949e" font-size="11" font-family="monospace">r=' + radii[ri] + (ri === 0 ? '（粗）' : '（细）') + '</text>';
    lx += 92;
  }
  s += '<rect x="' + (W - 300) + '" y="14" width="11" height="11" fill="#f85149" opacity="0.18"/>';
  s += '<text x="' + (W - 284) + '" y="23" fill="#8b949e" font-size="10.5" font-family="monospace">红色竖带 = 色调映射先把对比度压掉一半以上的周期</text>';
  s += '</svg>';
  return s;
}

async function runBand(shaderSpec, args, pkg) {
  const radii = String(args.radius || '12,4').split(',').map((s) => parseFloat(s)).filter((v) => v > 0);
  const scenes = [sweepScene()];
  // BAND_DUMP='r4-d0:3' → 额外带回该档位、该周期那一带的中心行像素，用于人工核对
  let dump = null;
  if (process.env.BAND_DUMP) {
    const items = process.env.BAND_DUMP.split(',').map((s) => s.split(':'));
    const band = BAND_TS.indexOf(+items[0][1]);
    if (band < 0) throw new Error('BAND_DUMP 的周期必须是 ' + BAND_TS.join('/'));
    dump = { profiles: items.map((x) => x[0]), band };
  }
  const profiles = [];
  for (const r of radii) {
    // off：双层整条关掉（含「用 base 做色调映射」）—— 用来量整条链的净效果
    // d0 ：双层开着、detail 增益 0 —— 用来隔离 detail 自己的增益
    // 只拿 off 当参照会把局部色调映射的账算进 detail，实测 20~32px 会显示成
    // 「detail 在抑制纹理」（比值 0.92），其实是 base 色调映射压了中频对比度。
    profiles.push({ id: 'r' + r + '-off', u: { dualLayerRadius: r, dualLayerEnabled: 0 } });
    profiles.push({ id: 'r' + r + '-d0', u: { dualLayerRadius: r, dualLayerDetail: 0 } });
    // dh：detail 增益 0.5。d0 在某些周期塌到 1%，拿它当分母会算出 100 倍这种病态值；
    // 用 0.5 与 1.0 的差算「把滑块从 0.5 拉到 1.0 变强多少」，分母始终是正常量级。
    profiles.push({ id: 'r' + r + '-dh', u: { dualLayerRadius: r, dualLayerDetail: 0.5 } });
    profiles.push({ id: 'r' + r + '-l2', u: { dualLayerRadius: r } });
    profiles.push({ id: 'r' + r + '-l3', u: { dualLayerRadius: r, dualLayerCount: 3 } });
    profiles.push({ id: 'r' + r + '-l4', u: { dualLayerRadius: r, dualLayerCount: 4 } });
    // deband 关掉时 base 不走 baseFromRing12 融合路径，改走 computeLocalBase。
    // 两条路径的环几何不同 —— 塌陷点若跟着移动，就证明是采样几何造成的，不是 LUT。
    profiles.push({ id: 'r' + r + '-offn', u: { dualLayerRadius: r, dualLayerEnabled: 0, debandEnabled: 0 } });
    profiles.push({ id: 'r' + r + '-l4n', u: { dualLayerRadius: r, dualLayerCount: 4, debandEnabled: 0 } });
  }
  const spec = Object.assign({}, shaderSpec, {
    scenes, profiles, base: BASE, band: { ts: BAND_TS, h: BAND_H, dump },
  });
  const res = await renderPage(spec);

  // 页面内已算好：amp/rms[档位名][T]
  const amp = {};
  const rms = {};
  for (const f of res.files) {
    const m = f.name.match(/^(.*)__sweep$/);
    const pa = (amp[m[1]] = amp[m[1]] || {});
    const pr = (rms[m[1]] = rms[m[1]] || {});
    BAND_TS.forEach((T, b) => { pa[T] = f.amps[b]; pr[T] = f.rmss[b]; });
  }

  // 三张表回答三个不同的问题：
  //   net  用户感知：关掉双层 → 开 4 层，纹理到底变强还是变弱
  //   rows detail 自己：detail 增益 0 → 满增益，剥离色调映射的影响
  //   tone 色调映射自己：逐像素 luma → base，这一列与 detail 无关
  const net = {};
  const rows = {};
  const tone = {};
  for (const r of radii) {
    net[r] = {};
    rows[r] = {};
    tone[r] = {};
    for (const T of BAND_TS) {
      const d0 = amp['r' + r + '-d0'][T];
      const off = amp['r' + r + '-off'][T];
      net[r][T] = [2, 3, 4].map((L) => (off > 1e-9 ? amp['r' + r + '-l' + L][T] / off : null));
      const half = amp['r' + r + '-dh'][T];
      rows[r][T] = [2, 3, 4].map((L) => {
        const v = amp['r' + r + '-l' + L][T];
        return half > 1e-9 ? v / half : null;
      });
      tone[r][T] = off > 1e-9 ? d0 / off : null;
    }
  }

  const vw = 8;
  if (dump) {
    for (const f of res.files) {
      if (!f.row) continue;
      const mx = Math.max.apply(null, f.row), mn = Math.min.apply(null, f.row);
      console.log('dump ' + f.name + '  T=' + BAND_TS[dump.band] + '  峰谷=' + (mx - mn).toFixed(4) + '  均值=' +
        (f.row.reduce((a, b) => a + b, 0) / f.row.length).toFixed(4));
      console.log('  ' + f.row.map((v) => v.toFixed(3)).join(' '));
    }
    console.log('');
  }
  if (process.env.BAND_DEBUG) {
    for (const kind of ['amp', 'rms']) {
      const src = kind === 'amp' ? amp : rms;
      const keys = Object.keys(src);
      console.log('原始' + (kind === 'amp' ? '基波幅度' : '去均值 RMS') + '（未取比值）');
      console.log('T(px)'.padEnd(vw) + keys.map((k) => k.padEnd(10)).join(''));
      for (const T of BAND_TS) {
        console.log(String(T).padEnd(vw) + keys.map((k) => src[k][T].toFixed(5).padEnd(10)).join(''));
      }
      console.log('');
    }
  }
  const table = (title, get) => {
    console.log('');
    console.log('--- ' + title + ' ---');
    for (const r of radii) {
      console.log(' r=' + r + '   T(px)'.padEnd(vw - 1) + 'T/r'.padEnd(7) + '2 层'.padEnd(9) + '3 层'.padEnd(9) + '4 层');
      for (const T of BAND_TS) {
        const [a2, a3, a4] = get(r, T);
        const fmt = (v) => (v == null ? '-' : v.toFixed(3)).padEnd(9);
        console.log('       ' + String(T).padEnd(vw - 2) + (T / r).toFixed(1).padEnd(7) + fmt(a2) + fmt(a3) + fmt(a4));
      }
    }
  };

  console.log('扫频：双层链的频率响应  版本 ' + pkg.version);
  console.log('场景：96×' + (BAND_TS.length * BAND_H) + '，' + BAND_TS.length + ' 条水平带各一种周期，均值 178 / 正弦幅度 12 码值；');
  console.log('      每条带取中心 y=16..32、x 方向取整数个周期的基波锁相幅度。1.00 = 无作用，<1 = 抑制。');

  table('一、用户感知：关掉双层 → 2/3/4 层', (r, T) => net[r][T]);
  table('二、detail 滑块从 0.5 拉到 1.0，纹理变强多少（1.00 = 没感觉）', (r, T) => rows[r][T]);
  table('三、色调映射自己的传递：逐像素 luma → base（与 detail 无关）', (r, T) => [tone[r][T], tone[r][T], tone[r][T]]);

  console.log('');
  console.log('--- 四、deband 关掉后的净效果（base 改走 computeLocalBase，环几何变了）---');
  for (const r of radii) {
    console.log(' r=' + r + '   T(px)  T/r    deband开   deband关');
    for (const T of BAND_TS) {
      const on = net[r][T][2];
      const offn = amp['r' + r + '-offn'][T];
      const v = offn > 1e-9 ? amp['r' + r + '-l4n'][T] / offn : null;
      console.log('       ' + String(T).padEnd(7) + (T / r).toFixed(1).padEnd(7) +
        (on == null ? '-' : on.toFixed(3)).padEnd(11) + (v == null ? '-' : v.toFixed(3)));
    }
  }

  const crushed = [];
  for (const r of radii) {
    for (const T of BAND_TS) {
      if (tone[r][T] != null && tone[r][T] < 0.5) crushed.push('r=' + r + ' T=' + T + '（' + tone[r][T].toFixed(2) + '）');
    }
  }
  if (crushed.length) {
    console.log('');
    console.log('⚠ 色调映射把这些周期的对比度压掉了一半以上：' + crushed.join('、'));
    console.log('  这些格上 detail 的高增益有一部分只是在补回塌陷，不是在加锐 —— 看第二张表时不要当成锐化能力。');
  }

  const outDir = path.join(OUT_ROOT);
  fs.mkdirSync(outDir, { recursive: true });
  const svgPath = path.join(outDir, 'band.svg');
  fs.writeFileSync(svgPath, bandSvg(rows, radii, tone), 'utf8');
  console.log('');
  console.log('曲线 → ' + path.relative(ROOT, svgPath));
  return rows;
}

// ---------------- 压缩退化（B）：detail 在放大噪声吗 ----------------
// 三个场景都掺了确定性伪随机（同一 seed 每次渲染一致），否则「detail 开/关」
// 两次渲染的噪声不同，比值毫无意义。
//   noise-flat   平坦 128 + ±2 码值噪声 —— 4:2:0 平坦区的颗粒
//   noise-block  8×8 块，块内偏移 + 块边界 +3 —— DCT 块效应
//   noise-ring   40/220 硬边 + 边缘衰减振铃 —— 量化振铃
// 指标：中心区去均值 RMS（颗粒有多重）与相邻像素最大跳变（边界有多硬）。
//
// ★ 1.3.30：比值改用 off（双层全关）当分母，不用 d0。
//   d0 只是「detail 增益 0」，base 色调映射仍然在跑，而 bt2446aByBase 的 base
//   是个低通 —— 实测 noise-ring 的 off ÷ d0 是 RMS ×2.42、梯度 ×1.24，也就是
//   d0 相对「完全不增强」本身就把振铃压掉一半。拿它当分母会把 detail 的账算大：
//   同一批数据 4 层梯度 ÷d0 是 3.34，÷off 是 2.69。
//   真正的叙事是「base 的低通压掉了振铃，detail 又把它吃回去」，分母必须是 off。
//
// budget 是每场景「÷off」的允许上限，按 1.3.29 实测的两档半径取较高者再留 8~12%。
// 今天全部内，任何一格越界都是回归；主动优化（占用下降）后随基线重抓一起下调，
// 否则门会越放越松 —— 上限只降不升。
const NOISE_SCENES = [
  {
    id: 'noise-flat', w: 96, h: 96, budget: { rms: 2.10, grad: 2.00 },
    src: 'function (x, y) { var n = x * 374761393 + y * 668265263;'
      + ' n = (n ^ (n >> 13)) * 1274126177; n = (n ^ (n >> 16)) >>> 0;'
      + ' return g(128 + (n / 4294967295 - 0.5) * 4); }',
  },
  {
    id: 'noise-block', w: 96, h: 96, budget: { rms: 1.50, grad: 1.50 },
    src: 'function (x, y) { var bx = Math.floor(x / 8), by = Math.floor(y / 8);'
      + ' var n = bx * 73856093 + by * 19349663; n = (n ^ (n >> 13)) * 1274126177;'
      + ' n = (n ^ (n >> 16)) >>> 0;'
      + ' var v = 128 + (n / 4294967295 - 0.5) * 6;'
      + ' if (x % 8 === 0 || y % 8 === 0) { v += 3; }'
      + ' return g(v); }',
  },
  {
    // 测量区只取左侧振铃带（x=34..46）：包含硬边的会把 180 码值的阶跃算进 RMS，
    // 振铃那几码值的起伏被淹没，第一版就是这样测出「比值全 1.0」的假结论。
    id: 'noise-ring', w: 96, h: 96, roi: [34, 46, 16, 80], budget: { rms: 1.50, grad: 3.30 },
    src: 'function (x, y) { var d = x - 48; var v = d < 0 ? 40 : 220;'
      + ' var a = Math.abs(d);'
      + ' if (a > 0 && a <= 8) { v += 10 * Math.exp(-a / 2.5) * Math.sin(a * 1.7) * (d < 0 ? -1 : 1); }'
      + ' return g(v); }',
  },
  {
    // 1.3.30：1px 孤立亮线 + 两侧振铃。与 noise-ring 的差别是「大面积台阶 → 孤立
    //   脉冲」：探针半径 1px 时环里只有 1~2 个采样落在线上，base 几乎等于底色，
    //   差分量接近满幅 70 码值（200−60 的一半，因为环里多数点仍在底色上）。
    //   这正是 HUD 血条上沿、文字描边的最坏形态。
    //   测量区避开阶跃本身（x=48 起）：140 码值的跳变会把几码值的振铃淹没，
    //   与 noise-ring 取 [34,46] 是同一个道理。
    //   budget 按实测 2.06/2.25（÷off 是 1.53/1.55）定，不是拍脑袋放宽：
    //   1.3.29 之前这里写的是 warnGrad: 6，实测最大值 2.25 永远够不到 ——
    //   一个永不触发的判据等于假覆盖，退化了也不会有人知道。
    id: 'noise-hud', w: 96, h: 96, roi: [48, 57, 16, 80], budget: { rms: 1.70, grad: 1.75 },
    src: 'function (x, y) { var d = x - 47; var v = 60;'
      + ' if (d === 0) { v = 200; }'
      + ' else if (Math.abs(d) <= 8) { v += 12 * Math.exp(-Math.abs(d) / 2.5) * Math.sin(d * 1.7); }'
      + ' return g(v); }',
  },
];

// ---------------- 时域降噪（C）：收益与拖影代价 ----------------
// 为什么先离线算：真实实现要在管线里加 offscreen + history ping-pong，代价是
// 每帧多两次全屏读写。改之前必须先知道「α 取多少能压到目标、拖影有多长」，
// 否则就是拿架构换一个没量过的数字。
//
// 两个场景回答两个问题：
//   tnoise  帧间随机噪声 —— 时域平均能压掉多少（收益）
//   tghost  3px/帧 平移的 2px 亮线 —— 拖影多长、本体变淡多少（代价）
//
// 变体里的 clamp 是 TAA 的 neighborhood clipping：把 history 裁到当前帧 3×3
// 邻域的 min/max。没有运动矢量时这是唯一能压拖影的手段，也是它与「朴素帧平均」
// 的全部区别 —— 所以两组都要跑，否则会把 clamp 的功劳算到 α 头上。
const TEMPORAL_SCENES = [
  {
    id: 'tflat', w: 96, h: 96, metric: 'region', roi: [24, 72, 24, 72],
    src: 'function (x, y, W, H, f) {'
      + ' var n = x * 374761393 + y * 668265263 + f * 1013904223;'
      + ' n = (n ^ (n >> 13)) * 1274126177; n = (n ^ (n >> 16)) >>> 0;'
      + ' return g(60 + (n / 4294967295 - 0.5) * 4); }',
  },
  {
    // 帧间**随机**振铃：编码器每帧重新量化，伪影位置/幅度都在变。
    // 这是时域降噪理论上最有效的情况。
    id: 'tring-rand', w: 96, h: 96, metric: 'region', roi: [34, 46, 16, 80],
    src: 'function (x, y, W, H, f) {'
      + ' var d = x - 48; var v = d < 0 ? 40 : 220; var a = Math.abs(d);'
      + ' var n = x * 374761393 + y * 668265263 + f * 1013904223;'
      + ' n = (n ^ (n >> 13)) * 1274126177; n = (n ^ (n >> 16)) >>> 0;'
      + ' var j = n / 4294967295 - 0.5;'
      + ' if (a > 0 && a <= 8) { v += 10 * Math.exp(-a / 2.5) * Math.sin(a * 1.7) * (d < 0 ? -1 : 1) * (0.6 + 0.8 * j); }'
      + ' return g(v); }',
  },
  {
    // 帧间**固定**振铃：对照组。静态画面 + 编码器固定量化时就是这个形态，
    // 时域平均对它完全无效 —— 必须测出来，否则会把「振铃随机」当成普遍前提。
    id: 'tring-fix', w: 96, h: 96, metric: 'region', roi: [34, 46, 16, 80],
    src: 'function (x, y, W, H, f) {'
      + ' var d = x - 48; var v = d < 0 ? 40 : 220; var a = Math.abs(d);'
      + ' var n = x * 374761393 + y * 668265263; n = (n ^ (n >> 13)) * 1274126177;'
      + ' n = (n ^ (n >> 16)) >>> 0; var j = n / 4294967295 - 0.5;'
      + ' if (a > 0 && a <= 8) { v += 10 * Math.exp(-a / 2.5) * Math.sin(a * 1.7) * (d < 0 ? -1 : 1) * (0.6 + 0.8 * j); }'
      + ' return g(v); }',
  },
  {
    // cx 是最后一帧（f=15）的线位置：8 + 15×3 = 53。尾迹测 [cx-13, cx-2]。
    id: 'tghost', w: 96, h: 96, metric: 'ghost',
    ghost: { cx: 53, y0: 24, y1: 72, len: 13, floor: 60 },
    src: 'function (x, y, W, H, f) { var cx = 8 + f * 3;'
      + ' return g(Math.abs(x - cx) < 1 ? 200 : 60); }',
  },
];

const TEMPORAL_VARIANTS = [
  { id: 'raw', alpha: 1.0, clamp: false },     // 现状：没有时域，比值分母
  { id: 'a20', alpha: 0.2, clamp: false },     // 朴素帧平均，看拖影有多坏
  { id: 'a20c', alpha: 0.2, clamp: true },
  { id: 'a35c', alpha: 0.35, clamp: true },
  { id: 'a50c', alpha: 0.5, clamp: true },
];

async function runTemporal(shaderSpec, args, pkg) {
  const spec = Object.assign({}, shaderSpec, {
    scenes: TEMPORAL_SCENES,
    profiles: [
      { id: 'sdr-2l', u: {} },
      { id: 'sdr-4l', u: { dualLayerCount: 4 } },
    ],
    base: BASE,
    temporal: { frames: 16, variants: TEMPORAL_VARIANTS },
  });
  const res = await renderPage(spec);

  const M = {};
  for (const f of res.files) {
    // 场景名含连字符（tring-rand），\w 会在这里断掉 —— 用 [\w-]+。
    const m = f.name.match(/^(.+)__(t[\w-]+)$/);
    if (!m) continue;
    (M[m[2]] = M[m[2]] || {})[m[1] + '/' + f.variant] = f;
  }

  console.log('时域降噪：收益与代价   版本 ' + pkg.version);
  console.log('16 帧，α 是当前帧权重；clamp = history 裁到当前帧 3×3 邻域 min/max。');
  console.log('');

  const DESC = {
    tflat: '静态底 60 + 帧间独立噪声 ±2 码值，中心区去均值 RMS',
    'tring-rand': '40/220 硬边 + 帧间随机振铃，左侧振铃带（避开阶跃）—— 时域最有利的情况',
    'tring-fix': '同上但振铃帧间固定 —— 对照组：静态画面 + 固定量化，时域平均对它无效',
    tghost: '2px 亮线 200 在 60 底上，每帧右移 3px',
  };

  for (const sc of TEMPORAL_SCENES) {
    console.log('--- ' + sc.id + ' ---');
    console.log(DESC[sc.id] || '');
    if (sc.metric === 'ghost') {
      console.log('档位'.padEnd(8) + '变体'.padEnd(8) + 'α'.padEnd(7) + '尾迹增量(码值)'.padEnd(15) + '本体(码值)');
      for (const pid of ['sdr-2l', 'sdr-4l']) {
        // 尾迹相对 raw 归一化：tone 曲线会把输入 60 映射到输出约 65，
        // 不减掉这个基线偏移，raw（无时域）也会显示「有 4.9 码值拖影」。
        const raw = M[sc.id][pid + '/raw'];
        for (const v of TEMPORAL_VARIANTS) {
          const f = M[sc.id][pid + '/' + v.id];
          console.log(pid.padEnd(8) + v.id.padEnd(8) + v.alpha.toFixed(2).padEnd(7) +
            (f.tail - raw.tail).toFixed(1).padEnd(15) + f.body.toFixed(0));
        }
      }
      console.log('尾迹增量 0 = 与无时域时一样干净；本体低于 raw 说明运动物体被历史拉淡了。');
    } else {
      console.log('档位'.padEnd(8) + '变体'.padEnd(8) + 'α'.padEnd(7) +
        'RMS(码值)'.padEnd(11) + '相对'.padEnd(8) + '梯度(码值)'.padEnd(12) + '相对');
      for (const pid of ['sdr-2l', 'sdr-4l']) {
        const raw = M[sc.id][pid + '/raw'];
        for (const v of TEMPORAL_VARIANTS) {
          const f = M[sc.id][pid + '/' + v.id];
          const rms = f.rms * 255, grad = (f.maxGrad || 0) * 255;
          console.log(pid.padEnd(8) + v.id.padEnd(8) + v.alpha.toFixed(2).padEnd(7) +
            rms.toFixed(2).padEnd(11) +
            (raw.rms > 1e-9 ? (f.rms / raw.rms).toFixed(2) : '-').padEnd(8) +
            grad.toFixed(2).padEnd(12) +
            (raw.maxGrad > 1e-9 ? (f.maxGrad / raw.maxGrad).toFixed(2) : '-'));
        }
      }
    }
    console.log('');
  }
  console.log('读法：α 越小降噪越强、尾迹越长，clamp 决定拖影能不能被裁掉。');
  console.log('      tring-fix 是分水岭：那一列降不下来，就说明「时域降噪能救 P2」这个前提不成立。');
  return M;
}

async function runNoise(shaderSpec, args, pkg) {
  const radii = String(args.radius || '12,4').split(',').map((x) => parseFloat(x)).filter((v) => v > 0);
  const profiles = [];
  for (const r of radii) {
    profiles.push({ id: 'r' + r + '-off', u: { dualLayerRadius: r, dualLayerEnabled: 0 } });
    profiles.push({ id: 'r' + r + '-d0', u: { dualLayerRadius: r, dualLayerDetail: 0 } });
    profiles.push({ id: 'r' + r + '-l2', u: { dualLayerRadius: r } });
    profiles.push({ id: 'r' + r + '-l3', u: { dualLayerRadius: r, dualLayerCount: 3 } });
    profiles.push({ id: 'r' + r + '-l4', u: { dualLayerRadius: r, dualLayerCount: 4 } });
  }
  const spec = Object.assign({}, shaderSpec, { scenes: NOISE_SCENES, profiles, base: BASE, noise: { mode: 'region' } });
  const res = await renderPage(spec);

  // ★ D1 诊断：3/4 层的 detailSrc 口径。
  //   `detailSrc` 取 debandOnlyColor（去色带之后），但 cascadeExtraDetail 的探针
  //   邻域仍采样**原始纹理** —— 中心干净、邻域脏，硬边处 deband 改动越大，差分越大。
  //   把 detailSrc 换回 rawColor 再跑一轮，与 3 层现状对比：
  //   若梯度明显下降，说明过冲来自「两侧口径不一致」，不是 detail 增益本身。
  const SRC_EXPR = 'select(color, debandOnlyColor, uniforms.dualLayerCount > 2.5)';
  let rawRes = null;
  if (shaderSpec.shader.includes(SRC_EXPR)) {
    rawRes = await renderPage(Object.assign({}, shaderSpec, {
      shader: shaderSpec.shader.replace(SRC_EXPR, 'color'),
      scenes: NOISE_SCENES,
      profiles: radii.map((r) => ({ id: 'r' + r + '-l3raw', u: { dualLayerRadius: r, dualLayerCount: 3 } })),
      base: BASE,
      noise: { mode: 'region' },
    }));
  }

  const M = {};   // M[档位][场景] = { rms, maxGrad }
  for (const f of res.files.concat(rawRes ? rawRes.files : [])) {
    const m = f.name.match(/^(.*)__(noise-\w+)$/);
    (M[m[1]] = M[m[1]] || {})[m[2]] = { rms: f.rms, maxGrad: f.maxGrad };
  }

  console.log('压缩退化：detail 把噪声放大了多少  版本 ' + pkg.version);
  console.log('场景 96×96，中心区 x/y∈[16,80)；比值以 off（双层全关）为 1.00。');
  console.log('RMS↑ = 颗粒变粗，maxGrad↑ = 块边界/振铃被强化；带 ! 的格子表示超出该场景预算。');
  console.log('「3层raw」= detailSrc 回退到 rawColor 的对照档：用来判断 3/4 层过冲是否来自');
  console.log('  中心（去色带后）与探针邻域（原始纹理）的口径不一致。');
  const warn = [];
  const rawVsCur = [];
  for (const r of radii) {
    console.log('');
    console.log('--- r=' + r + ' ---');
    console.log('场景'.padEnd(16) + '档位'.padEnd(8) + 'RMS'.padEnd(11) + '÷off'.padEnd(9) +
      'maxGrad'.padEnd(11) + '÷off');
    for (const sc of NOISE_SCENES) {
      const d0 = M['r' + r + '-d0'][sc.id];
      const off = M['r' + r + '-off'][sc.id];
      const bud = sc.budget || { rms: 2, grad: 2 };
      const mark = (v, lim) => (v == null ? '-' : v.toFixed(2) + (v > lim ? '!' : ''));
      // 场景名打在各行之前：原先打在之后，读表时「上一场景的最后一行」极易误认成这一场景的。
      // off ÷ d0：base 路径（含低通）相对「完全不增强」压掉了多少振铃。
      // 这个系数就是旧口径虚高的倍数 —— 读 ÷d0 的历史数字时先除以它。
      console.log('  ' + sc.id.padEnd(14) +
        '(d0 基准: RMS ' + d0.rms.toFixed(5) + '  梯度 ' + d0.maxGrad.toFixed(5) +
        '  off÷d0: RMS ×' + (d0.rms > 1e-9 ? (off.rms / d0.rms).toFixed(2) : '-') +
        '  梯度 ×' + (d0.maxGrad > 1e-9 ? (off.maxGrad / d0.maxGrad).toFixed(2) : '-') +
        '  预算 ÷off: RMS ' + bud.rms.toFixed(2) + ' / 梯度 ' + bud.grad.toFixed(2) + ')');
      const row = (id, label) => {
        const v = M['r' + r + '-' + id][sc.id];
        const rr = off.rms > 1e-9 ? v.rms / off.rms : null;
        const rg = off.maxGrad > 1e-9 ? v.maxGrad / off.maxGrad : null;
        if (exceedsNoiseBudget(rr, rg, bud)) {
          if (rr != null && rr > bud.rms) {
            warn.push(sc.id + ' r=' + r + ' ' + label + ' RMS ×' + rr.toFixed(2) + '（预算 ' + bud.rms.toFixed(2) + '）');
          }
          if (rg != null && rg > bud.grad) {
            warn.push(sc.id + ' r=' + r + ' ' + label + ' 梯度 ×' + rg.toFixed(2) + '（预算 ' + bud.grad.toFixed(2) + '）');
          }
        }
        console.log(''.padEnd(16) + label.padEnd(8) + v.rms.toFixed(5).padEnd(11) +
          mark(rr, bud.rms).padEnd(9) + v.maxGrad.toFixed(5).padEnd(11) +
          mark(rg, bud.grad));
      };
      row('off', 'off');
      row('l2', '2 层');
      row('l3', '3 层');
      row('l4', '4 层');
      const rawKey = 'r' + r + '-l3raw';
      if (M[rawKey] && M[rawKey][sc.id]) {
        const v = M[rawKey][sc.id];
        const cur = M['r' + r + '-l3'][sc.id];
        const rr = off.rms > 1e-9 ? v.rms / off.rms : null;
        const rg = off.maxGrad > 1e-9 ? v.maxGrad / off.maxGrad : null;
        // 对照档故意更差（它把 detailSrc 换回了原始纹理），不参与预算判定，也不打 !
        console.log(''.padEnd(16) + '3层raw'.padEnd(8) + v.rms.toFixed(5).padEnd(11) +
          (rr == null ? '-' : rr.toFixed(2)).padEnd(9) + v.maxGrad.toFixed(5).padEnd(11) +
          (rg == null ? '-' : rg.toFixed(2)));
        if (cur && cur.maxGrad > 1e-9) {
          rawVsCur.push(sc.id + ' r=' + r + ' 梯度 ' + (v.maxGrad / cur.maxGrad).toFixed(2) + '×');
        }
      }
    }
  }
  console.log('');
  if (rawVsCur.length) {
    console.log('D1 口径对照（3层raw ÷ 3层现状，梯度）：' + rawVsCur.join('、'));
    console.log('  <0.85 说明过冲主要来自「中心干净 / 邻域脏」的口径不一致；≈1.00 说明在 detail 增益本身。');
  }
  if (warn.length) {
    console.log('⚠ 超出预算 ' + warn.length + ' 项（÷off）：' + warn.join('、'));
    console.log('  预算 = 1.3.29 实测的两档半径较高值 + 8~12%，越界即回归；');
    console.log('  主动优化后随基线重抓一起下调，上限只降不升。');
    console.log('  这些档位在压缩源上会把噪声/块边界一起放大，用户会看到「颗粒跳动」或「块状网格」。');
    // M-漏检：注释里写着「越界即回归」，但只打警告不设退出码，CI 永远绿。
    process.exitCode = 1;
  } else {
    console.log('全部档位的 ÷off 都在预算内（1.3.30 起改以此为准，历史数字是 ÷d0，读数偏高）。');
  }
  return M;
}

/** 版本号是指针的默认锚点：抓的 tag 与 package.json 一致才移动指针。 */
function updatePointer(tag, capturedAt) {
  const cur = path.join(OUT_ROOT, 'current.json');
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const isCurrent = tag === pkg.version;
  const hasPointer = fs.existsSync(cur);
  if (!isCurrent && hasPointer) {
    const prev = JSON.parse(fs.readFileSync(cur, 'utf8')).tag;
    console.log('未移动基线指针（仍是 ' + prev + '）：' + tag + ' 不是当前版本 ' + pkg.version);
    return false;
  }
  fs.writeFileSync(cur, JSON.stringify({ tag, version: pkg.version, capturedAt }, null, 2) + '\n', 'utf8');
  return true;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  // M-漏检：--threshold abc 解析成 NaN，所有「d > NaN」比较恒 false，
  // check 会输出「全部在阈值内」的假绿。这里必须拦下。
  if (!Number.isFinite(args.threshold) || args.threshold <= 0) {
    throw new Error('--threshold 需要一个 > 0 的有限数，得到: ' + args.threshold);
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  // ★ 阶段 3：--curve 指定烘焙曲线（dual/bt2394/aces），默认 dual（BT.2446a）
  const curveId = ['dual', 'bt2394', 'aces'].includes(args.curve) ? args.curve : 'dual';
  const shaderSpec = extractShader(curveId);

  if (args.list) {
    console.log('版本: ' + pkg.version);
    console.log('档位: ' + PROFILES.map((p) => p.id).join(' / '));
    console.log('场景: ' + SCENES.map((s) => s.id + '(' + s.w + '×' + s.h + ')').join(' / '));
    console.log('  基线张数: ' + PROFILES.length + ' × ' + SCENES.length + ' = ' + PROFILES.length * SCENES.length);
    console.log('噪声场景: ' + NOISE_SCENES.map((s) => {
      const b = s.budget || { rms: 2, grad: 2 };
      return s.id + '(预算 ÷off RMS ' + b.rms.toFixed(2) + ' / 梯度 ' + b.grad.toFixed(2) + ')';
    }).join(' / '));
    console.log('扫频: node tools/baseline.js --band [--radius 12,4]');
    console.log('噪声: node tools/baseline.js --noise [--radius 12,4]');
    console.log('时域: node tools/baseline.js --temporal（16 帧，测降噪收益与拖影代价）');
    console.log('曲线: node tools/baseline.js --tag <名> --curve dual|bt2394|aces');
    return;
  }

  if (args.band) {
    await runBand(shaderSpec, args, pkg);
    return;
  }

  if (args.noise) {
    await runNoise(shaderSpec, args, pkg);
    return;
  }

  if (args.temporal) {
    await runTemporal(shaderSpec, args, pkg);
    return;
  }

  const spec = Object.assign({}, shaderSpec, { scenes: SCENES, profiles: PROFILES, base: BASE });

  const tag = args.tag || (args.check ? '' : pkg.version);
  let dir;
  if (args.check) {
    // 不指定 --tag 时跟随 current.json 指针：这样升版本号不用改脚本，
    // 每次重抓基线会自动把指针指过去。
    let useTag = tag;
    if (!useTag) {
      const cur = path.join(OUT_ROOT, 'current.json');
      if (!fs.existsSync(cur)) throw new Error('没有基线指针：先用 --tag <名字> 抓一份');
      useTag = JSON.parse(fs.readFileSync(cur, 'utf8')).tag;
    }
    dir = path.join(OUT_ROOT, useTag);
  } else {
    dir = path.join(OUT_ROOT, tag);
  }
  const activeTag = path.basename(dir);
  if (args.check && !fs.existsSync(path.join(dir, 'manifest.json'))) {
    throw new Error('基线不存在: ' + dir + '（先用 --tag <名字> 抓一份）');
  }

  const res = await renderPage(spec);
  const hash = shaderHash(spec);

  if (!args.check) {
    fs.mkdirSync(dir, { recursive: true });
    const manifest = {
      version: pkg.version, tag, shaderHash: hash, curve: curveId,
      createdAt: new Date().toISOString(),
      width: res.files[0].w, height: res.files[0].h,
      scenes: res.scenes, profiles: res.profiles, files: {},
    };
    for (const f of res.files) {
      const f32 = decodeF32(f.data);
      fs.writeFileSync(path.join(dir, f.name + '.png'), toPNG(f.w, f.h, f32));
      fs.writeFileSync(path.join(dir, f.name + '.raw16'), Buffer.from(toRaw16(f32).buffer));
      manifest.files[f.name] = stats(f32);
    }
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
    // 指针只在「抓的正是当前版本」时才移动。补抓历史版本（比如回退着色器抓
    // 1.3.17 做归因）不能改指针，否则 --check 会悄悄和错误的基线比对 ——
    // 实测踩过一次：补抓 1.3.19 后 --check 报 6 张超阈，其实是比错了版本。
    const moved = updatePointer(activeTag, manifest.createdAt);
    console.log('已写入基线 ' + activeTag + '（' + res.files.length + ' 张）→ ' + path.relative(ROOT, dir));
    if (moved) console.log('基线指针 → ' + activeTag);
    console.log('着色器指纹: ' + hash + '  版本: ' + pkg.version);
    return;
  }

  // ---- check ----
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  // ★ 阶段 3：曲线一致性校验——check 时烘焙曲线必须与基线 manifest 一致
  if (manifest.curve && manifest.curve !== curveId) {
    throw new Error('曲线不匹配：基线 manifest.curve=' + manifest.curve + '，当前 --curve=' + curveId +
      '（用 --curve ' + manifest.curve + ' 重新 check，或重新抓基线）');
  }
  const heatDir = path.join(OUT_ROOT, '_diff');
  if (args.heatmap) fs.mkdirSync(heatDir, { recursive: true });

  const rows = [];
  let worst = 0, failed = 0;
  for (const f of res.files) {
    const rawPath = path.join(dir, f.name + '.raw16');
    if (!fs.existsSync(rawPath)) { rows.push([f.name, 'MISSING', '-', '-']); failed++; continue; }
    const buf = fs.readFileSync(rawPath);
    const base = new Uint16Array(buf.buffer, buf.byteOffset, buf.byteLength / 2);
    const cur = toRaw16(decodeF32(f.data));
    // M-漏检：长度不等时 base[i] 为 undefined，d=NaN，所有比较恒 false，
    // 超出部分被静默忽略 —— 必须显式报错，不能让 NaN 假绿。
    if (base.length !== cur.length) {
      rows.push([f.name, 'SIZE-MISMATCH', '-', base.length + '≠' + cur.length]);
      failed++;
      continue;
    }
    let maxD = 0, maxIdx = -1, over = 0;
    for (let i = 0; i < cur.length; i++) {
      const d = Math.abs(cur[i] - base[i]) / Q;
      if (d > maxD) { maxD = d; maxIdx = i; }
      if (d > args.threshold) over++;
    }
    const px = maxIdx >= 0 ? Math.floor(maxIdx / 3) : -1;
    const pos = px >= 0 ? '(' + (px % f.w) + ',' + Math.floor(px / f.w) + ')' : '-';
    rows.push([f.name, maxD.toFixed(5), pos, String(over)]);
    if (maxD > worst) worst = maxD;
    if (maxD > args.threshold) failed++;

    if (args.heatmap && maxD > args.threshold) {
      const curF = decodeF32(f.data);
      const baseF = new Float32Array(base.length);
      for (let i = 0; i < base.length; i++) baseF[i] = base[i] / Q;
      const heat = new Float32Array(base.length);
      for (let i = 0; i < heat.length; i++) {
        const d = Math.abs(curF[i] - baseF[i]);
        heat[i] = Math.min(1, d / Math.max(args.threshold * 4, 1e-6));
      }
      fs.writeFileSync(path.join(heatDir, activeTag + '__' + f.name + '.diff.png'), toPNG(f.w, f.h, heat));
    }
  }

  const w0 = Math.max(...rows.map((r) => r[0].length)) + 2;
  console.log('基线 ' + activeTag + '（' + (manifest.version || '?') + '）  vs  当前 ' + pkg.version);
  console.log('着色器指纹: ' + manifest.shaderHash + ' → ' + hash +
    (manifest.shaderHash === hash ? '（源码未变）' : '（源码已变）'));
  console.log('');
  console.log('文件'.padEnd(w0) + '最大差异'.padEnd(12) + '位置'.padEnd(12) + '超阈像素');
  for (const r of rows) {
    console.log(r[0].padEnd(w0) + r[1].padEnd(12) + r[2].padEnd(12) + r[3]);
  }
  console.log('');
  console.log('最大差异 ' + worst.toFixed(5) + '  阈值 ' + args.threshold.toFixed(5) +
    '  超阈文件 ' + failed + '/' + rows.length);
  if (failed > 0) {
    console.log('结论: 有可见差异 —— 逐条确认是「改对了」还是「碰坏了别处」。');
    process.exit(1);
  }
  console.log('结论: 全部在阈值内 —— 改动没有产生可见偏移。');
}

// require 时只导出纯判据，不启动 Chrome（测试要直接验证真实预算函数）。
if (require.main === module) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}

module.exports = { NOISE_SCENES, exceedsNoiseBudget };
