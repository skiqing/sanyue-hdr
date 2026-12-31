#!/usr/bin/env node
/**
 * HDR 色彩链路 GPU 数值门禁（真实 WebGPU 渲染 videoShaderCodeCopy）。
 *
 * 为什么单独设这条门禁：
 *   输入纹理由用例生成器按 Chrome WebGPU 视频采样的真实预转换域（srgbEncode(M×码值)）写入，
 *   端到端覆盖采样域还原 + PQ/HLG 解码。
 *   既有 shader parity / dual-output 都固定 outputIsHDR=0 且不覆盖 PQ/HLG 映射
 *   细节、HLG 传输函数与 BT.2020 色域映射；baseline 虽含 hdrsrc 档位但只比
 *   历史快照（且 inputBT2020=0、gamutMapping=0）。本门禁直接对「物理公式预期值」
 *   与「色域映射色相不变量」做断言：
 *     1. PQ EOTF 解码精度 + HDR 画布物理峰值软肩（knee=displayPeakNits/refWhite，渐近 2×）
 *     2. SDR 画布 PQ softShoulder(0.8, 0.2) 解析值与灰阶单调性、8bit 防过曝
 *     3. HLG OETF 解码精度，以及与同亮度 PQ 输出的一致性
 *     4. BT.2020 白点中性、纯三原色/高饱和色在线性光域 OKLab 色域压缩下的色相保持
 *        （对比 gamutMapping=0 旧砍负路径的色相偏差，要求显著改善且绝对误差 <4°）
 *     5. SDR 路径 gamutMapping=1（clip）输出线性通道收敛在 [0,1]（含饱和度推出界场景）
 *
 * 用法：node tools/check-hdr-color.js   （npm run check:hdr）
 * 退出码：0 = 全部通过，1 = 任一断言失败 / WebGPU 不可用 / GPU 校验错误
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { GPU_PAGE_HELPERS } = require('./lib/gpu-page');
const { runInChrome } = require('./lib/gpu-harness');

const ROOT = path.resolve(__dirname, '..');
const SRC = path.join(ROOT, 'src', 'content', 'shaders.js');

const REF_WHITE = 220;
const DISPLAY_PEAK = 1000;
const HDR_SDR_KNEE = 0.8;
const HDR_SDR_KNEE_W = 0.2;

function extractShader() {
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
    '\nthis.out = { shader: videoShaderCodeCopy, fields: UNIFORM_FIELDS,' +
    ' lut: Array.from(HdrToneMath.buildDualLut({ targetWhite: 1.4, targetMid: 0.5, saturation: 1.1 }, 256)) };',
    ctx
  );
  return ctx.out;
}

// ---------------- Node 侧参考公式（与 WGSL 常数/公式严格同式） ----------------
function srgbDec(x) { return x <= 0.04045 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4); }
function srgbEnc(x) { return x <= 0.0031308 ? x * 12.92 : 1.055 * Math.pow(Math.max(x, 0), 1 / 2.4) - 0.055; }
function pqEncNits(nits) {
  const m1 = 2610 / 16384, m2 = (2523 / 4096) * 128;
  const c1 = 3424 / 4096, c2 = (2413 / 4096) * 32, c3 = (2392 / 4096) * 32;
  const y = Math.pow(Math.max(nits, 0) / 10000, m1);
  return Math.pow((c1 + c2 * y) / (1 + c3 * y), m2);
}
function hlgEncDisplayNits(nits) {
  // 反解 shader 的 pow(hlgToLinear(x), 1.2) * 1000 = nits
  const e = Math.pow(Math.max(nits, 0) / 1000, 1 / 1.2);
  const a = 0.17883277, b = 1 - 4 * a, c = 0.5 - a * Math.log(4 * a);
  return e <= 1 / 12 ? Math.sqrt(3 * e) : a * Math.log(12 * e - b) + c;
}
function softShoulder(t, knee, width) {
  if (t <= knee) return t;
  const x = (t - knee) / width;
  return knee + width * (x / (1 + x));
}
function displayPeakShoulder(l, pr) {
  pr = Math.max(pr, 1e-3);
  if (l <= pr) return l;
  return pr + (l - pr) / (1 + (l - pr) / pr);
}
function linToOklab(c) {
  const cb = (x) => Math.sign(x) * Math.pow(Math.max(Math.abs(x), 1e-12), 1 / 3);
  const l = cb(0.4122214708 * c[0] + 0.5363325363 * c[1] + 0.0514459929 * c[2]);
  const m = cb(0.2119034982 * c[0] + 0.6806995451 * c[1] + 0.1073969566 * c[2]);
  const s = cb(0.0883024619 * c[0] + 0.2817188376 * c[1] + 0.6299787005 * c[2]);
  return [
    0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s,
  ];
}
// BT.2020 → BT.709 线性矩阵的「行向量」形式（对应 WGSL mat3x3 的三个列向量
// (1.6605,-0.1246,-0.0182), (-0.5876,1.1329,-0.1006), (-0.0728,-0.0083,1.1187) 相乘 m * c）。
// 注意第 2 行末项是 -0.0083、第 3 行中项是 -0.1006，勿把列数组当成行写。
const BT2020_TO_709 = [
  [1.6605, -0.5876, -0.0728],
  [-0.1246, 1.1329, -0.0083],
  [-0.0182, -0.1006, 1.1187],
];
const mul2020 = (c) => BT2020_TO_709.map((r) => r[0] * c[0] + r[1] * c[1] + r[2] * c[2]);
// 对称 sRGB OETF（负半轴走同一幂曲线）——与 WGSL srgbDecodeSignedExt 严格互逆
function srgbEncSigned(x) {
  const a = Math.abs(x);
  const enc = a <= 0.0031308 ? a * 12.92 : 1.055 * Math.pow(a, 1 / 2.4) - 0.055;
  return x < 0 ? -enc : enc;
}
// 模拟 Chrome WebGPU 视频纹理的真实采样值：srgbEncode_signed((BT.2020 ? M_2020to709 : I) × 传输码值RGB)
// 与真机已知尼特无损标定条纹实测一致（texture_external 与 copyExternalImageToTexture 均符合）。
function chromeVideoSampleFromCode(codeRgb, isBT2020) {
  const coded = isBT2020 ? mul2020(codeRgb) : codeRgb.slice();
  return coded.map(srgbEncSigned);
}

function hueErrDeg(linA, linB) {
  const a = linToOklab(linA), b = linToOklab(linB);
  let d = (Math.atan2(a[2], a[1]) - Math.atan2(b[2], b[1])) * 180 / Math.PI;
  while (d > 180) d -= 360;
  while (d < -180) d += 360;
  return Math.abs(d);
}

// ---------------- 页面侧：真实 WGSL 渲染并回读 rgba16float ----------------
function buildPage(spec) {
  const base = {
    exposureMultiplier: 1, saturation: 1, skipSaturation: 0, peakBrightness: 1.4,
    useBT2446a: 1, useLUT: 1, debandEnabled: 0, sharpenEnabled: 0, denoiseEnabled: 0,
    denoiseStrength: 0, frameInterpolation: 0, frameIndex: 0,
    outputIsHDR: 1, outputGain: 1, outputLinear: 0, highlightCeiling: 1.2,
    canvasWidth: 4, canvasHeight: 4, texelWidth: 0.25, texelHeight: 0.25,
    sourceTexelWidth: 0.25, sourceTexelHeight: 0.25, boundTexelWidth: 0, boundTexelHeight: 0,
    uvScaleX: 1, uvScaleY: 1, uvOffsetX: 0, uvOffsetY: 0, scaleAlgorithm: 0,
    dualLayerMode: 1, dualLayerRadius: 12, dualLayerDetail: 1.0, dualLayerSplit: 0.5,
    dualLayerSoft: 0.15, dualLayerCount: 2, dualLayerEnabled: 0,
    hdrSourceMode: 1, inputTransfer: 1, inputBT2020: 0,
    refWhiteNits: 220, displayPeakNits: 1000, gamutMapping: 0,
  };

  // 用例表由 Node 生成，避免页面与断言两处写不同颜色/码值
  const cases = buildCases();

  return `<!DOCTYPE html><html><body><pre id="out">pending</pre><script type="module">
const shader = ${JSON.stringify(spec.shader)};
const FIELDS = ${JSON.stringify(spec.fields)};
const LUT = new Uint16Array(${JSON.stringify(spec.lut)});
const U = Object.fromEntries(FIELDS.map((n, i) => [n, i]));
const BASE = ${JSON.stringify(base)};
const CASES = ${JSON.stringify(cases)};
const W = 4, H = 4, ROW_BYTES = 256;

${GPU_PAGE_HELPERS}

function toHalf(val) {
  const f = new Float32Array(1);
  const u = new Uint32Array(f.buffer);
  f[0] = val;
  const x = u[0];
  const sign = (x >>> 16) & 0x8000;
  const exp = ((x >>> 23) & 0xff) - 127 + 15;
  const mant = x & 0x7fffff;
  if (exp <= 0) { return exp < -10 ? sign : (sign | ((mant | 0x800000) >>> (14 - exp))); }
  if (exp >= 31) return sign | 0x7c00;
  return sign | (exp << 10) | ((mant + 0x1000 + ((mant >>> 13) & 1)) >>> 13);
}

window.__run = async function () {
  const gpuErrors = [];
  try {
    if (!navigator.gpu) throw new Error('navigator.gpu 不存在');
    const device = await gpuBoot();
    device.addEventListener('uncapturederror', (e) => { gpuErrors.push(e.error.message); });

    const bgl = makeSdrLayout(device);
    const layout = device.createPipelineLayout({ bindGroupLayouts: [bgl] });
    device.pushErrorScope('validation');
    const pipe = makeSdrPipeline(device, layout, shader, 'hdr-color', 'rgba16float');
    const err = await device.popErrorScope();
    if (err) throw new Error('pipeline 创建失败: ' + err.message);

    const srcTex = device.createTexture({
      size: [W, H, 1], format: 'rgba16float',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    const prevTex = device.createTexture({
      size: [W, H, 1], format: 'rgba16float',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    const lutTex = makeLut(device, LUT);
    const sampler = makeSampler(device);
    const ub = device.createBuffer({ size: FIELDS.length * 4, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    const u = new Float32Array(FIELDS.length);

    const outTex = device.createTexture({
      size: [W, H, 1], format: 'rgba16float',
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
    });
    const readBuf = device.createBuffer({ size: ROW_BYTES * H, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });

    const bg = device.createBindGroup({ layout: bgl, entries: [
      { binding: 0, resource: srcTex.createView() },
      { binding: 1, resource: sampler },
      { binding: 2, resource: { buffer: ub } },
      { binding: 3, resource: lutTex.createView() },
      { binding: 4, resource: sampler },
      { binding: 5, resource: prevTex.createView() },
    ] });

    const texData = new Uint16Array(W * H * 4);
    const out = {};
    for (const item of CASES) {
      const cfg = Object.assign({}, BASE, item.u || {});
      u.fill(0);
      for (const k of Object.keys(cfg)) {
        if (U[k] !== undefined) u[U[k]] = cfg[k];
      }
      for (let i = 0; i < W * H; i++) {
        texData[i * 4] = toHalf(item.color[0]);
        texData[i * 4 + 1] = toHalf(item.color[1]);
        texData[i * 4 + 2] = toHalf(item.color[2]);
        texData[i * 4 + 3] = toHalf(1);
      }
      device.queue.writeTexture({ texture: srcTex }, texData,
        { bytesPerRow: W * 8, rowsPerImage: H }, { width: W, height: H });
      device.queue.writeBuffer(ub, 0, u);

      const enc = device.createCommandEncoder();
      const pass = enc.beginRenderPass({ colorAttachments: [{
        view: outTex.createView(), loadOp: 'clear', storeOp: 'store',
        clearValue: { r: 0, g: 0, b: 0, a: 1 },
      }] });
      pass.setPipeline(pipe);
      pass.setBindGroup(0, bg);
      pass.draw(3);
      pass.end();
      enc.copyTextureToBuffer({ texture: outTex }, { buffer: readBuf, bytesPerRow: ROW_BYTES },
        { width: W, height: H, depthOrArrayLayers: 1 });
      device.queue.submit([enc.finish()]);
      await readBuf.mapAsync(GPUMapMode.READ);
      const u16 = new Uint16Array(readBuf.getMappedRange().slice(0, ROW_BYTES * H));
      readBuf.unmap();
      const stride = ROW_BYTES / 2;
      let r = 0, g = 0, b = 0;
      for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) {
          const j = y * stride + x * 4;
          r += half(u16[j]); g += half(u16[j + 1]); b += half(u16[j + 2]);
        }
      }
      const n = W * H;
      out[item.key] = [r / n, g / n, b / n];
    }

    srcTex.destroy(); prevTex.destroy(); lutTex.destroy(); ub.destroy(); outTex.destroy(); readBuf.destroy();
    return { ok: true, gpuErrors, results: out };
  } catch (e) {
    return { ok: false, gpuErrors, error: (e && e.stack) ? e.stack : String(e) };
  }
};
</script></body></html>`;
}

function buildCases() {
  const list = [];
  // HDR 源用例统一按 Chrome 视频采样域编码后写入 srcTex（rgba16float 保留负分量），
  // 让门禁端到端验证真实的「采样域还原 → EOTF → 色域映射」链路；SDR 源输入不变。
  const add = (key, u, color) => {
    const uo = u || {};
    const isHdrInput = uo.hdrSourceMode !== 0;
    const c = isHdrInput ? chromeVideoSampleFromCode(color, uo.inputBT2020 === 1) : color;
    list.push({ key, u: uo, color: c });
  };

  // 1. PQ 解码 + HDR 画布（线性比例与物理峰值肩点）
  for (const n of [50, 100, 203, 500, 1000, 4000]) {
    add('pq_hdr_' + n, { outputIsHDR: 1 }, [pqEncNits(n), pqEncNits(n), pqEncNits(n)]);
  }
  // PQ + 新色域映射对灰阶也不得偏移（中性色无超色域）
  add('pq_hdr_203_gamut2', { outputIsHDR: 1, gamutMapping: 2 }, [pqEncNits(203), pqEncNits(203), pqEncNits(203)]);

  // 2. PQ + SDR 画布软肩
  for (const n of [50, 100, 203, 500, 2000]) {
    add('pq_sdr_' + n, { outputIsHDR: 0 }, [pqEncNits(n), pqEncNits(n), pqEncNits(n)]);
  }

  // 3. HLG 解码（与 PQ 同亮度对照）
  for (const n of [50, 203, 600]) {
    const c = hlgEncDisplayNits(n);
    add('hlg_hdr_' + n, { inputTransfer: 2, outputIsHDR: 1 }, [c, c, c]);
    if (!list.some((x) => x.key === 'pq_cmp_' + n)) {
      add('pq_cmp_' + n, { inputTransfer: 1, outputIsHDR: 1 }, [pqEncNits(n), pqEncNits(n), pqEncNits(n)]);
    }
  }

  // 4. BT.2020 色域（PQ 编码的 BT.2020 线性三刺激值；最大通道 400 nits，避免触发肩点）
  const bt2020Colors = [
    ['r', [400, 0, 0]],
    ['g', [0, 400, 0]],
    ['b', [0, 0, 400]],
    ['warm', [400, 40, 20]],
    ['lime', [40, 400, 20]],
    ['cyanblue', [20, 80, 400]],
  ];
  for (const [id, c2020] of bt2020Colors) {
    const pq = c2020.map(pqEncNits);
    for (const gm of [0, 1, 2]) {
      add('bt2020_' + id + '_gm' + gm, { inputBT2020: 1, gamutMapping: gm, outputIsHDR: 1 }, pq);
    }
  }
  // BT.2020 白点中性（D65）
  for (const gm of [0, 2]) {
    add('bt2020_white_gm' + gm, { inputBT2020: 1, gamutMapping: gm, outputIsHDR: 1 },
      [pqEncNits(400), pqEncNits(400), pqEncNits(400)]);
  }

  // 5. SDR 路径色域映射上界 + SDR 软膝
  for (const gm of [0, 1, 2]) {
    add('sdr_sat_gm' + gm, { hdrSourceMode: 0, inputTransfer: 0, outputIsHDR: 0, gamutMapping: gm, saturation: 3.0, skipSaturation: 0 }, [1.0, 0.05, 0.2]);
  }
  for (const lv of [0, 64, 128, 192, 224, 255]) {
    add('sdr_gray_' + lv, { hdrSourceMode: 0, inputTransfer: 0, outputIsHDR: 0, gamutMapping: 0, saturation: 1, skipSaturation: 0 }, [lv / 255, lv / 255, lv / 255]);
  }
  return list;
}

// 纯函数评估（导出便于单测与复核）
function evaluateResults(results) {
  const failures = [];
  const lines = [];
  const check = (cond, msg) => { if (!cond) failures.push(msg); };
  const lumOfOut = (k) => {
    const o = results[k];
    return 0.2126 * srgbDec(o[0]) + 0.7152 * srgbDec(o[1]) + 0.0722 * srgbDec(o[2]);
  };

  // 1. PQ HDR 画布线性还原
  for (const n of [50, 100, 203, 500, 1000]) {
    const o = results['pq_hdr_' + n];
    const lin = [srgbDec(o[0]), srgbDec(o[1]), srgbDec(o[2])];
    const exp = n / REF_WHITE;
    for (let ch = 0; ch < 3; ch++) {
      check(Math.abs(lin[ch] - exp) <= exp * 0.015 + 0.001,
        `PQ ${n}nits ch${ch} 线性=${lin[ch].toFixed(5)} 预期≈${exp.toFixed(5)}`);
    }
    const spread = Math.max(...o) - Math.min(...o);
    check(spread < 0.004, `PQ ${n}nits 灰阶应保持中性，通道差=${spread.toFixed(5)}`);
  }
  // 物理峰值软肩：l > peakRatio 时收敛、渐近 2*peakRatio/refWhite
  {
    const o4k = results['pq_hdr_4000'];
    const lin4k = srgbDec(o4k[0]);
    const pr = DISPLAY_PEAK / REF_WHITE;
    const exp4k = displayPeakShoulder(4000 / REF_WHITE, pr);
    check(Math.abs(lin4k - exp4k) <= exp4k * 0.02 + 0.002,
      `4000nits 物理软肩线性=${lin4k.toFixed(4)} 预期=${exp4k.toFixed(4)}`);
    check(lin4k < 2 * pr, `物理软肩不得超过渐近线 2*peakRatio/refWhite=${(2 * pr).toFixed(3)}`);
    check(lin4k > srgbDec(results['pq_hdr_1000'][0]), '软肩后仍须单调：4000nits > 1000nits');
  }
  lines.push(`PQ→HDR画布：100nits 线性=${srgbDec(results['pq_hdr_100'][0]).toFixed(4)}（预期 ${(100 / REF_WHITE).toFixed(4)}），4000nits 肩点线性=${srgbDec(results['pq_hdr_4000'][0]).toFixed(4)}`);

  // PQ + gamutMapping=2 对中性灰不得偏移
  {
    const a = srgbDec(results['pq_hdr_203'][0]), b = srgbDec(results['pq_hdr_203_gamut2'][0]);
    check(Math.abs(a - b) <= a * 0.01, 'gamutMapping=2 对色域内中性灰应近似零改动');
  }

  // 2. PQ SDR 画布软肩公式核对
  let prevL = -1;
  for (const n of [50, 100, 203, 500, 2000]) {
    const o = results['pq_sdr_' + n];
    const expL = softShoulder(n / REF_WHITE, HDR_SDR_KNEE, HDR_SDR_KNEE_W);
    const outL = srgbDec(Math.max(o[0], 0));
    check(Math.abs(outL - expL) <= expL * 0.02 + 0.0015, `PQ SDR 画布 ${n}nits 软肩线性=${outL.toFixed(5)} 预期=${expL.toFixed(5)}`);
    check(Math.max(...o) <= 1.003 && Math.min(...o) >= -0.002, `PQ SDR 画布 ${n}nits 输出应在 [0,1] 内`);
    check(outL >= prevL - 1e-4, `PQ SDR 软肩单调性在 ${n}nits 处被破坏`);
    prevL = outL;
  }

  // 3. HLG 解码精度 + 与 PQ 一致性
  for (const n of [50, 203, 600]) {
    const h = srgbDec(results['hlg_hdr_' + n][0]);
    const exp = n / REF_WHITE;
    check(Math.abs(h - exp) <= exp * 0.025 + 0.0015, `HLG ${n}nits 线性=${h.toFixed(4)} 预期≈${exp.toFixed(4)}`);
    const p = srgbDec(results['pq_cmp_' + n][0]);
    check(Math.abs(h - p) <= p * 0.01 + 0.001, `同亮度 ${n}nits 下 HLG 与 PQ 输出应一致`);
  }
  lines.push(`HLG→HDR画布：203nits 线性=${srgbDec(results['hlg_hdr_203'][0]).toFixed(4)}（与 PQ 比值 ${(srgbDec(results['hlg_hdr_203'][0]) / srgbDec(results['pq_cmp_203'][0])).toFixed(4)}）`);

  // 4. BT.2020 色域映射：色相保持、非负、clip vs compress 关系
  const btCases = [
    ['r', [400, 0, 0]], ['g', [0, 400, 0]], ['b', [0, 0, 400]],
    ['warm', [400, 40, 20]], ['lime', [40, 400, 20]], ['cyanblue', [20, 80, 400]],
  ];
  const hueSummary = [];
  for (const [id, cNits] of btCases) {
    const refLin = mul2020(cNits.map((v) => v / REF_WHITE));
    const outLin = (gm) => results['bt2020_' + id + '_gm' + gm].map(srgbDec);
    const h0 = hueErrDeg(refLin, outLin(0));
    const h1 = hueErrDeg(refLin, outLin(1));
    const h2 = hueErrDeg(refLin, outLin(2));
    check(h1 < 4.0, `BT.2020 ${id} clip 色域映射色相误差=${h1.toFixed(2)}°（阈值 <4°）`);
    check(h2 < 4.0, `BT.2020 ${id} compress 色域映射色相误差=${h2.toFixed(2)}°（阈值 <4°）`);
    check(h1 < h0 && h2 < h0, `BT.2020 ${id} 色域映射必须比旧砍负路径更保色相（旧 ${h0.toFixed(2)}° → clip ${h1.toFixed(2)}° / comp ${h2.toFixed(2)}°）`);
    for (const gm of [1, 2]) {
      const ol = outLin(gm);
      check(Math.min(...ol) >= -0.003, `BT.2020 ${id} gm=${gm} 不得出现明显负分量`);
    }
    // clip 映射色度不低于 compress 软压缩（compress 膝点后有回缩）
    const chroma = (rgb) => { const l = linToOklab(rgb); return Math.hypot(l[1], l[2]); };
    check(chroma(outLin(1)) >= chroma(outLin(2)) - 0.015,
      `BT.2020 ${id} clip 色度应 ≥ compress 软压缩色度`);
    hueSummary.push(`${id}: 旧 ${h0.toFixed(1)}°→clip ${h1.toFixed(2)}°/comp ${h2.toFixed(2)}°`);
  }
  lines.push('BT.2020 色相误差（参考线性 BT.709）：' + hueSummary.join('；'));

  // BT.2020 白点中性
  for (const gm of [0, 2]) {
    const w = results['bt2020_white_gm' + gm];
    check(Math.max(...w) - Math.min(...w) < 0.012, `BT.2020 D65 白点应保持中性（gm=${gm}，spread=${(Math.max(...w) - Math.min(...w)).toFixed(4)}）`);
  }

  // 5. SDR 路径 gamutMapping=1 上界与默认零差异基线
  {
    const clipLin = results['sdr_sat_gm1'].map(srgbDec);
    check(Math.max(...clipLin) <= 1.01 && Math.min(...clipLin) >= -0.01,
      `SDR gamutMapping=1 后线性通道应在 [0,1]：${clipLin.map((v) => v.toFixed(4)).join(',')}`);
  }
  {
    let last = -1;
    for (const lv of [0, 64, 128, 192, 224, 255]) {
      const o = results['sdr_gray_' + lv];
      const l = lumOfOut('sdr_gray_' + lv);
      check(l >= last - 1e-3, `SDR 软膝灰阶单调性在码值 ${lv} 处破坏`);
      check(Math.max(...o) <= 1.02, `SDR 8bit 防过曝软膝在码值 ${lv} 处超出 1.0`);
      last = l;
    }
  }
  return { pass: failures.length === 0, failures, lines };
}

async function main() {
  const spec = extractShader();
  const res = await runInChrome(buildPage(spec), 'window.__run()', { warmupMs: 1500, timeoutMs: 120000 });
  if (!res || !res.ok) {
    console.error('[HDR 门禁] 运行失败:', res && (res.error || JSON.stringify(res.gpuErrors)));
    process.exitCode = 1;
    return;
  }
  if (res.gpuErrors && res.gpuErrors.length) {
    console.error('[HDR 门禁] GPU 未捕获错误:', res.gpuErrors.slice(0, 5).join(' | '));
    process.exitCode = 1;
    return;
  }
  const r = evaluateResults(res.results);
  console.log('== HDR 色彩链路 GPU 数值门禁 ==');
  for (const l of r.lines) console.log('  ' + l);
  if (!r.pass) {
    for (const f of r.failures) console.error('  FAIL: ' + f);
    console.error(`结论：FAIL（${r.failures.length} 项未过）`);
    process.exitCode = 1;
    return;
  }
  console.log(`结论：PASS（PQ / HLG / 物理峰值软肩 / SDR 软肩 / 线性域 OKLab 色域映射全部达标）`);
}

module.exports = { evaluateResults, extractShader, buildPage, srgbDec, srgbEnc };

if (require.main === module) {
  main().catch((e) => { console.error('[HDR 门禁] 异常:', e); process.exit(1); });
}
